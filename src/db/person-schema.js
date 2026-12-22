// Person Agent schema.
//
// Phase 1 tables and ownership columns were additive and inert at the time they
// were introduced. Phase 3 adds `message_drafts`: a local, user-confirmed queue
// for outbound text. Creating a draft never sends anything; only an explicit
// confirmation moves it into the existing send_message delivery chain.
// Phase 4 adds explicit send grants, an outbound audit trail, and retractions.
// Table names intentionally avoid the `person` prefix so existing schema checks
// for the Phase 1 tables remain stable.
//
// Scope (see docs/person-agent-plan.md §4):
//   persons             — people the user actually has a relationship with
//   person_channels     — channel bindings for one of those people
//   memories.person_id / commitments.person_id / threads.person_id
//   message_drafts      — drafts waiting for user confirmation (Phase 3)
//   send_grants         — explicit person+channel grants for autonomous sends (Phase 4)
//   outbound_audit      — every post-gate delivery attempt and its outcome (Phase 4)
//   message_retractions — local/external retraction records (Phase 4)
//
// Every migration here is guarded and idempotent so running it on an existing
// database must not destroy or rewrite any row.

const PERSON_KINDS = ['self', 'family', 'friend', 'colleague', 'client', 'contact']
const PERSON_STATUSES = ['active', 'muted', 'archived']
const DRAFT_STATUSES = ['pending', 'sending', 'sent', 'failed', 'cancelled']
const GRANT_STATUSES = ['active', 'revoked']
const AUDIT_MODES = ['interactive', 'confirmed', 'whitelisted_auto']
const AUDIT_STATUSES = ['pending', 'sent', 'failed', 'skipped']
const RETRACTION_SCOPES = ['local', 'external']
const RETRACTION_STATUSES = ['retracted', 'local_only']

/**
 * Column names of a table, or an empty set when the table does not exist yet.
 * @param {import('better-sqlite3').Database} db
 * @param {string} table
 * @returns {Set<string>}
 */
function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name))
  } catch {
    return new Set()
  }
}

/**
 * Adds a nullable column only when the table exists and the column is absent.
 * A missing table means this ran before the base schema; skip silently.
 * @param {import('better-sqlite3').Database} db
 * @param {string} table
 * @param {string} column
 */
function addNullableColumn(db, table, column) {
  const columns = tableColumns(db, table)
  if (columns.size === 0 || columns.has(column)) return
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
}

/**
 * Creates the Person Agent tables and adds person ownership to existing tables.
 * Safe to call on every startup and on a fresh database.
 * @param {import('better-sqlite3').Database} db
 */
export function initializePersonSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS persons (
      id            TEXT PRIMARY KEY,
      display_name  TEXT NOT NULL DEFAULT '',
      kind          TEXT NOT NULL DEFAULT 'contact'
                    CHECK (kind IN (${PERSON_KINDS.map(kind => `'${kind}'`).join(', ')})),
      relationship  TEXT NOT NULL DEFAULT '',
      cadence_days  INTEGER NOT NULL DEFAULT 0
                    CHECK (cadence_days >= 0),
      notes         TEXT NOT NULL DEFAULT '',
      status        TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN (${PERSON_STATUSES.map(status => `'${status}'`).join(', ')})),
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_persons_status ON persons(status);
    CREATE INDEX IF NOT EXISTS idx_persons_kind   ON persons(kind, status);
  `)

  // person_channels keeps the same (channel, external_id) uniqueness rule as
  // user_identities: one channel identity cannot belong to two people. The
  // foreign key is enforced because better-sqlite3 enables PRAGMA foreign_keys
  // by default, so a channel binding cannot reference a missing person.
  db.exec(`
    CREATE TABLE IF NOT EXISTS person_channels (
      person_id    TEXT NOT NULL REFERENCES persons(id),
      channel      TEXT NOT NULL,
      external_id  TEXT NOT NULL,
      label        TEXT NOT NULL DEFAULT '',
      verified_at  TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (channel, external_id)
    );

    CREATE INDEX IF NOT EXISTS idx_person_channels_person ON person_channels(person_id);
  `)

  // Phase 3: outbound drafts wait here until the user confirms them in the
  // Brain UI. A row in this table is never proof of delivery — only the
  // existing delivery path can mutate a draft to `sent`.
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_drafts (
      id              TEXT PRIMARY KEY,
      target_id       TEXT NOT NULL,
      person_id       TEXT,
      channel         TEXT NOT NULL DEFAULT '',
      content         TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'pending'
                      CHECK (status IN (${DRAFT_STATUSES.map(status => `'${status}'`).join(', ')})),
      error           TEXT NOT NULL DEFAULT '',
      conversation_id INTEGER,
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at     TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_message_drafts_status ON message_drafts(status, created_at);
  `)

  // Phase 4: an explicit user grant binds one person and one channel binding to
  // autonomous sending. The grant is only honored while the person is active
  // and the underlying person_channels binding still exists (checked at send
  // time). Revocation is soft so the audit trail stays readable.
  db.exec(`
    CREATE TABLE IF NOT EXISTS send_grants (
      id          TEXT PRIMARY KEY,
      person_id   TEXT NOT NULL REFERENCES persons(id),
      channel     TEXT NOT NULL,
      target_id   TEXT NOT NULL,
      note        TEXT NOT NULL DEFAULT '',
      status      TEXT NOT NULL DEFAULT 'active'
                  CHECK (status IN (${GRANT_STATUSES.map(status => `'${status}'`).join(', ')})),
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
      revoked_at  TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_send_grants_active
      ON send_grants(person_id, channel, target_id)
      WHERE status = 'active';
    CREATE INDEX IF NOT EXISTS idx_send_grants_target ON send_grants(target_id, channel, status);
    CREATE INDEX IF NOT EXISTS idx_send_grants_person ON send_grants(person_id, status);
  `)

  // Phase 4: every delivery attempt that passes the confirmation/whitelist
  // gates gets one audit row. `conversation_id` may stay NULL on early
  // failures; `mode` records how the send was authorized.
  db.exec(`
    CREATE TABLE IF NOT EXISTS outbound_audit (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id     INTEGER,
      target_id           TEXT NOT NULL,
      external_target_id  TEXT NOT NULL DEFAULT '',
      person_id           TEXT,
      channel             TEXT NOT NULL DEFAULT '',
      content             TEXT NOT NULL DEFAULT '',
      mode                TEXT NOT NULL DEFAULT 'interactive'
                          CHECK (mode IN (${AUDIT_MODES.map(mode => `'${mode}'`).join(', ')})),
      grant_id            TEXT,
      draft_id            TEXT,
      status              TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN (${AUDIT_STATUSES.map(status => `'${status}'`).join(', ')})),
      error               TEXT NOT NULL DEFAULT '',
      external_message_id TEXT NOT NULL DEFAULT '',
      created_at          TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_outbound_audit_conversation ON outbound_audit(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_outbound_audit_created ON outbound_audit(created_at);
    CREATE INDEX IF NOT EXISTS idx_outbound_audit_target ON outbound_audit(target_id, created_at);
  `)

  // Phase 4: retraction is a separate record so the original conversation row
  // and outbound audit remain intact. `scope='external'` means a best-effort
  // platform recall succeeded; `status='local_only'` tells the UI the message
  // is hidden locally while the external platform could not recall it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS message_retractions (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id INTEGER NOT NULL UNIQUE,
      audit_id        INTEGER,
      target_id       TEXT NOT NULL DEFAULT '',
      channel         TEXT NOT NULL DEFAULT '',
      scope           TEXT NOT NULL DEFAULT 'local'
                      CHECK (scope IN (${RETRACTION_SCOPES.map(scope => `'${scope}'`).join(', ')})),
      status          TEXT NOT NULL DEFAULT 'retracted'
                      CHECK (status IN (${RETRACTION_STATUSES.map(status => `'${status}'`).join(', ')})),
      error           TEXT NOT NULL DEFAULT '',
      reason          TEXT NOT NULL DEFAULT '',
      requested_by    TEXT NOT NULL DEFAULT 'user',
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_message_retractions_status ON message_retractions(status, created_at);
  `)

  // person_id is nullable on purpose:
  //   NULL      = global self memory, visible in every turn
  //   person:X  = relationship memory, visible only while person X is present
  addNullableColumn(db, 'memories', 'person_id')
  addNullableColumn(db, 'commitments', 'person_id')
  addNullableColumn(db, 'threads', 'person_id')

  // Phase 2: a commitment needs an optional due time before "the promise is
  // due" can mean anything. Nullable, because many promises have no deadline.
  addNullableColumn(db, 'commitments', 'due_at')

  // Phase 2: relationship cadence state. last_interacted_at is maintained on
  // interaction; last_reminded_at throttles nudges so one overdue person cannot
  // produce a reminder on every heartbeat.
  addNullableColumn(db, 'persons', 'last_interacted_at')
  addNullableColumn(db, 'persons', 'last_reminded_at')

  // Indexes must be skipped when the base table is absent, otherwise SQLite
  // raises "no such table" and the whole startup migration fails.
  const createIndex = (table, sql) => {
    if (tableColumns(db, table).size === 0) return
    db.exec(sql)
  }
  createIndex('memories', 'CREATE INDEX IF NOT EXISTS idx_memories_person ON memories(person_id, timestamp)')
  createIndex('commitments', 'CREATE INDEX IF NOT EXISTS idx_commitments_person ON commitments(person_id, status)')
  createIndex('commitments', 'CREATE INDEX IF NOT EXISTS idx_commitments_due ON commitments(status, due_at)')
  createIndex('threads', 'CREATE INDEX IF NOT EXISTS idx_threads_person ON threads(person_id, status)')
}

export {
  PERSON_KINDS,
  PERSON_STATUSES,
  DRAFT_STATUSES,
  GRANT_STATUSES,
  AUDIT_MODES,
  AUDIT_STATUSES,
  RETRACTION_SCOPES,
  RETRACTION_STATUSES,
}