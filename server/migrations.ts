import type Database from 'better-sqlite3'

export type Migration = {
  /** Strictly increasing, starting at 1. Stored in SQLite's `user_version` once applied. */
  version: number
  name: string
  up: (db: Database.Database) => void
}

/**
 * Schema migrations, applied automatically at startup (see migrate.ts), in order, each in its
 * own transaction. To change the schema, APPEND a migration with the next version number.
 *
 * Rules:
 * - Never edit or reorder a migration that has shipped; add a new one instead.
 * - Keep `up` self-contained. Don't import app code, and don't read anything that changes.
 * - Foreign keys are OFF while a migration runs (so tables can be rebuilt) and checked with
 *   `PRAGMA foreign_key_check` before it commits; a violation rolls the migration back.
 * - If `up` throws, the migration is rolled back and the app refuses to start rather than
 *   run on a half-migrated database. Before pending migrations run on an existing database,
 *   a copy is saved to data/backups/.
 * - SQLite can ADD a column, but a column's type, constraints or default can't be changed in
 *   place: create the new table, copy the rows, drop the old one, rename the new one.
 */
function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column)
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'baseline schema',
    // Every database from before versioned migrations has user_version 0, whatever shape it is
    // in, so this is idempotent: it creates what's missing and adds columns that older
    // databases lack, leaving existing data alone.
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL UNIQUE COLLATE NOCASE,
          pass_hash TEXT,
          role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
          invite_token_hash TEXT,
          invited_at INTEGER,
          activated_at INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS checklists (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          icon TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS checklist_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          checked INTEGER NOT NULL DEFAULT 0,
          position INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        -- checklist_id NULL means "every list the owner has, now and in future".
        -- A list-specific row overrides the all-lists row for that list.
        CREATE TABLE IF NOT EXISTS checklist_shares (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          grantee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          checklist_id INTEGER REFERENCES checklists(id) ON DELETE CASCADE,
          permission TEXT NOT NULL CHECK (permission IN ('view', 'edit')),
          -- 'shared': the grantee runs the list with their own checks. 'collaborative': the
          -- grantee joins the owner's single live run (checks on checklist_items are common).
          mode TEXT NOT NULL DEFAULT 'collaborative' CHECK (mode IN ('shared', 'collaborative')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK (owner_id <> grantee_id)
        );

        -- One row per completed run, written when a list with checked items is reset.
        -- title and the item snapshot are frozen so history survives later edits.
        CREATE TABLE IF NOT EXISTS checklist_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
          title TEXT NOT NULL,
          started_at TEXT,
          completed_at TEXT NOT NULL DEFAULT (datetime('now')),
          total_items INTEGER NOT NULL,
          checked_items INTEGER NOT NULL,
          -- 1 for a run done on a user's own checks (shared mode); only that user sees it.
          personal INTEGER NOT NULL DEFAULT 0
        );

        -- A user's own checks on a list shared in 'shared' mode. Presence of a row = checked.
        CREATE TABLE IF NOT EXISTS item_checks (
          item_id INTEGER NOT NULL REFERENCES checklist_items(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          PRIMARY KEY (item_id, user_id)
        );

        -- Start time of a user's current personal run, for duration (cf. checklists.run_started_at).
        CREATE TABLE IF NOT EXISTS personal_run_starts (
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          started_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (checklist_id, user_id)
        );

        CREATE TABLE IF NOT EXISTS checklist_run_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id INTEGER NOT NULL REFERENCES checklist_runs(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          checked INTEGER NOT NULL,
          position INTEGER NOT NULL
        );

        -- Instance-wide admin settings. A missing key means the setting's default.
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `)

      // Columns added over time to tables that older databases already have. Existing shares
      // keep their old behavior, where everyone sees the same checks, hence 'collaborative'.
      const columns: Array<[table: string, column: string, definition: string]> = [
        ['users', 'role', `TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user'))`],
        ['users', 'invite_token_hash', 'TEXT'],
        ['users', 'invited_at', 'INTEGER'],
        ['users', 'activated_at', 'INTEGER'],
        ['checklists', 'icon', 'TEXT'],
        // Set when the first item is checked after a reset, so a run's duration can be measured.
        ['checklists', 'run_started_at', 'TEXT'],
        ['checklist_shares', 'mode', `TEXT NOT NULL DEFAULT 'collaborative' CHECK (mode IN ('shared', 'collaborative'))`],
        ['checklist_runs', 'personal', 'INTEGER NOT NULL DEFAULT 0']
      ]
      for (const [table, column, definition] of columns) {
        if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
      }

      // Indexes last, since some cover columns that were only just added above.
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
        CREATE INDEX IF NOT EXISTS idx_users_invite ON users(invite_token_hash);
        CREATE INDEX IF NOT EXISTS idx_checklists_user ON checklists(user_id);
        CREATE INDEX IF NOT EXISTS idx_checklist_items_checklist ON checklist_items(checklist_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_checklist_shares_unique
          ON checklist_shares(owner_id, grantee_id, COALESCE(checklist_id, 0));
        CREATE INDEX IF NOT EXISTS idx_checklist_shares_grantee ON checklist_shares(grantee_id);
        CREATE INDEX IF NOT EXISTS idx_checklist_runs_checklist ON checklist_runs(checklist_id, completed_at);
        CREATE INDEX IF NOT EXISTS idx_checklist_run_items_run ON checklist_run_items(run_id);
      `)
    }
  },
  {
    version: 2,
    name: 'users.pass_hash nullable (pending invitations have no password yet)',
    // Databases created by the very first schema declared pass_hash NOT NULL, which makes
    // inviting anyone fail. SQLite can't relax a constraint in place, so rebuild the table.
    up(db) {
      const passHash = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string; notnull: number }>).find((c) => c.name === 'pass_hash')
      if (!passHash?.notnull) return
      db.exec(`
        CREATE TABLE users_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT NOT NULL UNIQUE COLLATE NOCASE,
          pass_hash TEXT,
          role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('admin', 'user')),
          invite_token_hash TEXT,
          invited_at INTEGER,
          activated_at INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO users_new (id, email, pass_hash, role, invite_token_hash, invited_at, activated_at, created_at)
          SELECT id, email, pass_hash, role, invite_token_hash, invited_at, activated_at, created_at FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
        CREATE INDEX idx_users_invite ON users(invite_token_hash);
      `)
    }
  },
  {
    version: 3,
    name: 'user display name and avatar',
    up(db) {
      db.exec(`
        ALTER TABLE users ADD COLUMN display_name TEXT;
        ALTER TABLE users ADD COLUMN avatar TEXT;
      `)
    }
  },
  {
    version: 4,
    name: 'live run members (per-run collaboration on shared lists)',
    // Someone with a 'shared'-mode share runs the list on their own. The owner can invite them
    // into one live run of it: a row here is the invitation, joined_at is set once they accept,
    // and the rows go when that run ends (reset) or the owner ends it.
    up(db) {
      db.exec(`
        CREATE TABLE live_run_members (
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          invited_at TEXT NOT NULL DEFAULT (datetime('now')),
          joined_at TEXT,
          PRIMARY KEY (checklist_id, user_id)
        );
        CREATE INDEX idx_live_run_members_user ON live_run_members(user_id);
      `)
    }
  },
  {
    version: 5,
    name: 'live run requests (a shared-mode person asks to run together)',
    // requested = 1 marks a row the person created by asking the owner to run together; it is
    // accepted by the owner. requested = 0 is an owner's invitation, accepted by the invitee.
    up(db) {
      db.exec(`ALTER TABLE live_run_members ADD COLUMN requested INTEGER NOT NULL DEFAULT 0;`)
    }
  },
  {
    version: 6,
    name: 'drop share-all (checklist_id NOT NULL; all-lists shares expand to the owner\'s lists)',
    // "Share all lists" is gone. Everyone who had one keeps access to the lists that existed
    // when it was granted — each all-lists row becomes one row per list the owner had — but
    // lists created later are no longer shared automatically. checklist_id is NOT NULL now,
    // so the table can't hold an all-lists row again; SQLite can't change a column's
    // constraints in place, so the table is rebuilt (see the rules at the top).
    up(db) {
      db.exec(`
        -- Free the index names first: they are global, and the unique one must exist on the
        -- new table before the expansion runs, so INSERT OR IGNORE can skip the pairs that
        -- already have a list-specific share.
        DROP INDEX IF EXISTS idx_checklist_shares_unique;
        DROP INDEX IF EXISTS idx_checklist_shares_grantee;

        CREATE TABLE checklist_shares_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          grantee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          permission TEXT NOT NULL CHECK (permission IN ('view', 'edit')),
          mode TEXT NOT NULL DEFAULT 'collaborative' CHECK (mode IN ('shared', 'collaborative')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK (owner_id <> grantee_id)
        );
        CREATE UNIQUE INDEX idx_checklist_shares_unique ON checklist_shares_new(owner_id, grantee_id, checklist_id);
        CREATE INDEX idx_checklist_shares_grantee ON checklist_shares_new(grantee_id);

        -- Keep the list-specific rows as they are.
        INSERT INTO checklist_shares_new (id, owner_id, grantee_id, checklist_id, permission, mode, created_at)
          SELECT id, owner_id, grantee_id, checklist_id, permission, mode, created_at
            FROM checklist_shares
           WHERE checklist_id IS NOT NULL;

        -- Expand each all-lists share over the owner's lists. A share already on one of those
        -- lists wins (it overrode the all-lists one), so those expansions are skipped.
        INSERT OR IGNORE INTO checklist_shares_new (owner_id, grantee_id, checklist_id, permission, mode, created_at)
          SELECT s.owner_id, s.grantee_id, c.id, s.permission, s.mode, s.created_at
            FROM checklist_shares s
            JOIN checklists c ON c.user_id = s.owner_id
           WHERE s.checklist_id IS NULL;

        DROP TABLE checklist_shares;
        ALTER TABLE checklist_shares_new RENAME TO checklist_shares;
      `)
    }
  },
  {
    version: 7,
    name: 'shares grant full item access; collaboration moves to the live run',
    // 'view' vs 'edit' and 'shared' vs 'collaborative' are gone: a share now means one thing -
    // this person can run this list and change it. Who works in the owner's run is decided per
    // run by the live-run roster, so each collaborative grant becomes a member of that list's
    // run first (nobody drops out of a run they were in), and ever_joined records that they
    // took part so their past runs stay visible in history. SQLite can't drop constrained
    // columns in place, so checklist_shares is rebuilt (see the rules at the top).
    up(db) {
      db.exec(`
        ALTER TABLE live_run_members ADD COLUMN ever_joined INTEGER NOT NULL DEFAULT 0;

        -- Anyone already in a run keeps that standing, however they got there.
        UPDATE live_run_members SET ever_joined = 1 WHERE joined_at IS NOT NULL;

        -- Collaborative shares become roster members of the list, in the run, having joined.
        INSERT OR IGNORE INTO live_run_members (checklist_id, user_id, joined_at, ever_joined)
          SELECT s.checklist_id, s.grantee_id, datetime('now'), 1
            FROM checklist_shares s
           WHERE s.mode = 'collaborative';

        DROP INDEX IF EXISTS idx_checklist_shares_unique;
        DROP INDEX IF EXISTS idx_checklist_shares_grantee;

        CREATE TABLE checklist_shares_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          grantee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          CHECK (owner_id <> grantee_id)
        );
        CREATE UNIQUE INDEX idx_checklist_shares_unique ON checklist_shares_new(owner_id, grantee_id, checklist_id);
        CREATE INDEX idx_checklist_shares_grantee ON checklist_shares_new(grantee_id);

        INSERT INTO checklist_shares_new (id, owner_id, grantee_id, checklist_id, created_at)
          SELECT id, owner_id, grantee_id, checklist_id, created_at FROM checklist_shares;

        DROP TABLE checklist_shares;
        ALTER TABLE checklist_shares_new RENAME TO checklist_shares;
      `)
    }
  },
  {
    version: 8,
    name: 'runs record who took part in them',
    // History shows the runs a person took part in. The roster only describes the current and
    // future runs, so a finished run keeps its participants: leaving a run, the roster or the
    // share never rewrites past history, and runs recorded after someone left stay out of it.
    up(db) {
      db.exec(`
        CREATE TABLE checklist_run_members (
          run_id INTEGER NOT NULL REFERENCES checklist_runs(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          PRIMARY KEY (run_id, user_id)
        );
        CREATE INDEX idx_checklist_run_members_user ON checklist_run_members(user_id);

        -- Runs recorded before this existed: credit the owner and everyone who had taken part.
        INSERT OR IGNORE INTO checklist_run_members (run_id, user_id)
          SELECT r.id, c.user_id
            FROM checklist_runs r JOIN checklists c ON c.id = r.checklist_id
           WHERE r.personal = 0;
        INSERT OR IGNORE INTO checklist_run_members (run_id, user_id)
          SELECT r.id, m.user_id
            FROM checklist_runs r
            JOIN live_run_members m ON m.checklist_id = r.checklist_id AND m.ever_joined = 1
           WHERE r.personal = 0;

        ALTER TABLE live_run_members DROP COLUMN ever_joined;
      `)
    }
  },
  {
    version: 9,
    name: 'one check store: common checks become the owner’s item_checks rows',
    // Common checks lived in checklist_items.checked and personal checks in item_checks;
    // every read/write/reset branched on scope. There is one store now: a common run is
    // the owner's item_checks rows, a personal run is the grantee's. Run starts likewise
    // unify into run_starts (the old personal_run_starts), keyed by whoever's checks they
    // time — the owner for a common run, the grantee for a personal one. Backfill first,
    // then rebuild checklist_items without `checked` (SQLite can't drop a column's
    // constraint in place) and drop checklists.run_started_at.
    up(db) {
      // personal_run_starts already has the unified shape; only the name was personal.
      db.exec('ALTER TABLE personal_run_starts RENAME TO run_starts')
      db.exec(`
        -- Common checks become the owner's item_checks rows.
        INSERT OR IGNORE INTO item_checks (item_id, user_id)
          SELECT ci.id, c.user_id
            FROM checklist_items ci JOIN checklists c ON c.id = ci.checklist_id
           WHERE ci.checked = 1;

        -- The old per-list run start becomes the owner's run start.
        INSERT OR IGNORE INTO run_starts (checklist_id, user_id, started_at)
          SELECT id, user_id, run_started_at FROM checklists WHERE run_started_at IS NOT NULL;
      `)

      db.exec(`
        CREATE TABLE checklist_items_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          checklist_id INTEGER NOT NULL REFERENCES checklists(id) ON DELETE CASCADE,
          text TEXT NOT NULL,
          position INTEGER NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO checklist_items_new (id, checklist_id, text, position, created_at)
          SELECT id, checklist_id, text, position, created_at FROM checklist_items;
        DROP TABLE checklist_items;
        ALTER TABLE checklist_items_new RENAME TO checklist_items;
        CREATE INDEX idx_checklist_items_checklist ON checklist_items(checklist_id);
        ALTER TABLE checklists DROP COLUMN run_started_at;
      `)
    }
  }
]
