// Person Agent Phase 1 data model tests.
//
// Run: node src/test-person-schema.js
//
// Scope: schema only. These tests prove the tables and nullable ownership
// columns exist, are idempotent, enforce their declared constraints, and do not
// disturb pre-existing rows. They intentionally assert nothing about retrieval,
// identity resolution or tools — none of that exists in Phase 1.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { initializePersonSchema, PERSON_KINDS, PERSON_STATUSES } from './db/person-schema.js'
import { initializeSchema } from './db/schema.js'

let failed = 0
function check(label, fn) {
  try {
    fn()
    console.log(`PASS: ${label}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${label}`)
    console.error(`  ${error?.message || error}`)
    process.exitCode = 1
  }
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bailongma-person-schema-'))
const resolvedTempRoot = path.resolve(tempRoot)
assert.ok(
  resolvedTempRoot.startsWith(`${path.resolve(os.tmpdir())}${path.sep}`),
  `Refusing to use unsafe temp path: ${resolvedTempRoot}`,
)

const open = name => new Database(path.join(resolvedTempRoot, name))
const tableNames = db => db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
).all().map(row => row.name)
const columnNames = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)
const indexNames = db => db.prepare(
  "SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name",
).all().map(row => row.name)

try {
  // ── Fresh database ────────────────────────────────────────────────────────
  {
    const db = open('fresh.db')
    try {
      initializePersonSchema(db)

      const tables = tableNames(db)
      check('fresh: persons table is created', () => {
        assert.ok(tables.includes('persons'))
      })
      check('fresh: person_channels table is created', () => {
        assert.ok(tables.includes('person_channels'))
      })
      check('fresh: base tables are not created by the person schema', () => {
        assert.ok(!tables.includes('memories'), 'person schema must not fabricate base tables')
      })
      check('fresh: ownership columns are skipped when base tables are absent', () => {
        assert.equal(columnNames(db, 'memories').length, 0)
      })

      check('fresh: persons has the planned columns', () => {
        assert.deepEqual(columnNames(db, 'persons').sort(), [
          'cadence_days', 'created_at', 'display_name', 'id',
          'kind', 'last_interacted_at', 'last_reminded_at', 'notes',
          'relationship', 'status', 'updated_at',
        ])
      })
      check('fresh: the due_at column is not fabricated for a missing commitments table', () => {
        assert.ok(!tableNames(db).includes('commitments'))
        assert.ok(!indexNames(db).includes('idx_commitments_due'))
      })
      check('fresh: person_channels has the planned columns', () => {
        assert.deepEqual(columnNames(db, 'person_channels').sort(), [
          'channel', 'created_at', 'external_id', 'label', 'person_id', 'verified_at',
        ])
      })
      check('fresh: supporting indexes exist', () => {
        const indexes = indexNames(db)
        for (const name of [
          'idx_persons_status', 'idx_persons_kind', 'idx_person_channels_person',
        ]) assert.ok(indexes.includes(name), `missing index ${name}`)
      })
    } finally {
      db.close()
    }
  }

  // ── Idempotency ───────────────────────────────────────────────────────────
  {
    const db = open('idempotent.db')
    try {
      initializePersonSchema(db)
      db.prepare(`
        INSERT INTO persons (id, display_name, kind, relationship, cadence_days, notes, status)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run('person:alpha', '合成联系人甲', 'family', '家人', 7, '', 'active')

      check('idempotent: schema can run repeatedly without error', () => {
        initializePersonSchema(db)
        initializePersonSchema(db)
      })
      check('idempotent: repeated runs preserve existing rows', () => {
        const rows = db.prepare('SELECT id, display_name, cadence_days FROM persons').all()
        assert.equal(rows.length, 1)
        assert.equal(rows[0].id, 'person:alpha')
        assert.equal(rows[0].cadence_days, 7)
      })
    } finally {
      db.close()
    }
  }

  // ── Constraints ───────────────────────────────────────────────────────────
  {
    const db = open('constraints.db')
    try {
      initializePersonSchema(db)
      const insertPerson = db.prepare(`
        INSERT INTO persons (id, display_name, kind, status, cadence_days)
        VALUES (?, ?, ?, ?, ?)
      `)

      check('constraints: declared kinds are accepted', () => {
        for (const kind of PERSON_KINDS) {
          insertPerson.run(`person:kind-${kind}`, `合成 ${kind}`, kind, 'active', 0)
        }
        assert.equal(db.prepare('SELECT COUNT(*) AS c FROM persons').get().c, PERSON_KINDS.length)
      })
      check('constraints: unknown kind is rejected', () => {
        assert.throws(
          () => insertPerson.run('person:bad-kind', '合成', 'stranger', 'active', 0),
          /CHECK constraint failed/,
        )
      })
      check('constraints: unknown status is rejected', () => {
        assert.throws(
          () => insertPerson.run('person:bad-status', '合成', 'contact', 'paused', 0),
          /CHECK constraint failed/,
        )
      })
      check('constraints: negative cadence is rejected', () => {
        assert.throws(
          () => insertPerson.run('person:bad-cadence', '合成', 'contact', 'active', -1),
          /CHECK constraint failed/,
        )
      })
      check('constraints: declared statuses are accepted', () => {
        for (const status of PERSON_STATUSES) {
          insertPerson.run(`person:status-${status}`, `合成 ${status}`, 'contact', status, 0)
        }
      })
      check('constraints: duplicate person id is rejected', () => {
        insertPerson.run('person:alpha', '合成甲', 'contact', 'active', 0)
        assert.throws(
          () => insertPerson.run('person:alpha', '重复', 'contact', 'active', 0),
          /UNIQUE constraint failed/,
        )
      })
    } finally {
      db.close()
    }
  }

  // ── Channel binding uniqueness ────────────────────────────────────────────
  {
    const db = open('channels.db')
    try {
      initializePersonSchema(db)
      db.prepare(`INSERT INTO persons (id, display_name) VALUES (?, ?)`).run('person:alpha', '合成甲')
      db.prepare(`INSERT INTO persons (id, display_name) VALUES (?, ?)`).run('person:beta', '合成乙')
      const bind = db.prepare(`
        INSERT INTO person_channels (person_id, channel, external_id, label)
        VALUES (?, ?, ?, ?)
      `)

      check('channels: one identity binds to one person', () => {
        bind.run('person:alpha', 'WECHAT', 'wechat:clawbot:synthetic-alpha', '微信')
        assert.equal(db.prepare('SELECT COUNT(*) AS c FROM person_channels').get().c, 1)
      })
      check('channels: the same external id cannot bind twice', () => {
        assert.throws(
          () => bind.run('person:beta', 'WECHAT', 'wechat:clawbot:synthetic-alpha', '微信'),
          /UNIQUE constraint failed/,
        )
      })
      check('channels: the same external id is allowed on a different channel', () => {
        bind.run('person:alpha', 'DISCORD', 'wechat:clawbot:synthetic-alpha', '合成')
        assert.equal(db.prepare('SELECT COUNT(*) AS c FROM person_channels').get().c, 2)
      })
      check('channels: one person can hold several channels', () => {
        bind.run('person:alpha', 'FEISHU', 'feishu:synthetic-alpha', '飞书')
        const rows = db.prepare(
          'SELECT channel FROM person_channels WHERE person_id = ? ORDER BY channel',
        ).all('person:alpha')
        assert.deepEqual(rows.map(row => row.channel), ['DISCORD', 'FEISHU', 'WECHAT'])
      })
      // better-sqlite3 enables PRAGMA foreign_keys by default, so the declared
      // reference is real: a channel cannot be bound to a person that was never
      // created. Phase 2 write paths can rely on this instead of re-checking.
      check('channels: a binding to a missing person is rejected', () => {
        assert.throws(
          () => bind.run('person:does-not-exist', 'WECHAT', 'wechat:clawbot:synthetic-orphan', '孤儿'),
          /FOREIGN KEY constraint failed/,
        )
        assert.equal(
          db.prepare('SELECT COUNT(*) AS c FROM person_channels WHERE external_id = ?')
            .get('wechat:clawbot:synthetic-orphan').c,
          0,
          'no orphan binding may be persisted',
        )
      })
    } finally {
      db.close()
    }
  }

  // ── Ownership columns on an existing database ─────────────────────────────
  {
    const db = open('existing.db')
    try {
      // Simulate a database created before Person Agent existed.
      db.exec(`
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          content TEXT NOT NULL,
          detail TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );
        CREATE TABLE commitments (
          id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open', channel TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, closed_at TEXT
        );
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
          created_at TEXT NOT NULL, last_event_at TEXT NOT NULL
        );
        CREATE TABLE unrelated (id INTEGER PRIMARY KEY, value TEXT NOT NULL);
      `)
      db.prepare(`
        INSERT INTO memories (event_type, content, detail, timestamp)
        VALUES (?, ?, ?, ?)
      `).run('fact', '历史记忆', '历史详情', '2026-01-01T00:00:00.000Z')
      db.prepare(`INSERT INTO unrelated (value) VALUES (?)`).run('untouched')
      const before = db.prepare('SELECT * FROM memories').all()

      initializePersonSchema(db)

      check('existing: person_id is added to memories as nullable', () => {
        const columns = columnNames(db, 'memories')
        assert.ok(columns.includes('person_id'))
        const notNull = db.prepare('PRAGMA table_info(memories)').all()
          .find(row => row.name === 'person_id').notnull
        assert.equal(notNull, 0, 'person_id must be nullable so historical rows stay global')
      })
      check('existing: person_id is added to commitments and threads', () => {
        assert.ok(columnNames(db, 'commitments').includes('person_id'))
        assert.ok(columnNames(db, 'threads').includes('person_id'))
      })
      check('existing: historical memory rows are preserved and remain global', () => {
        const after = db.prepare('SELECT * FROM memories').all()
        assert.equal(after.length, before.length)
        assert.equal(after[0].content, '历史记忆')
        assert.equal(after[0].person_id, null)
      })
      check('existing: unrelated tables are not altered', () => {
        const columns = columnNames(db, 'unrelated')
        assert.deepEqual(columns, ['id', 'value'])
        assert.equal(db.prepare('SELECT value FROM unrelated').get().value, 'untouched')
      })
      check('existing: ownership indexes are created', () => {
        const indexes = indexNames(db)
        for (const name of ['idx_memories_person', 'idx_commitments_person', 'idx_threads_person']) {
          assert.ok(indexes.includes(name), `missing index ${name}`)
        }
      })
      check('existing: phase 2 columns are added to an existing database', () => {
        assert.ok(columnNames(db, 'commitments').includes('due_at'))
        assert.ok(columnNames(db, 'persons').includes('last_interacted_at'))
        assert.ok(columnNames(db, 'persons').includes('last_reminded_at'))
        const dueAt = db.prepare('PRAGMA table_info(commitments)').all()
          .find(row => row.name === 'due_at')
        assert.equal(dueAt.notnull, 0, 'due_at must be nullable: many promises have no deadline')
      })
      check('existing: due_at migration preserves historical commitments', () => {
        db.prepare(`
          INSERT INTO commitments (id, thread_id, text, status, channel, created_at)
          VALUES ('cmt:legacy', 'thread:legacy', '历史承诺', 'open', '', '2026-01-01T00:00:00.000Z')
        `).run()
        const row = db.prepare(`SELECT text, due_at FROM commitments WHERE id = 'cmt:legacy'`).get()
        assert.equal(row.text, '历史承诺')
        assert.equal(row.due_at, null)
      })
      check('existing: the due index is created once commitments exists', () => {
        assert.ok(indexNames(db).includes('idx_commitments_due'))
      })
      check('existing: rerunning does not duplicate or fail', () => {
        initializePersonSchema(db)
        assert.equal(columnNames(db, 'memories').filter(c => c === 'person_id').length, 1)
        assert.equal(columnNames(db, 'persons').filter(c => c === 'last_interacted_at').length, 1)
        assert.equal(columnNames(db, 'commitments').filter(c => c === 'due_at').length, 1)
        assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, before.length)
      })
    } finally {
      db.close()
    }
  }

  // ── Integration through the real application schema entry point ───────────
  // Guards the two-line wiring in src/db/schema.js. If that call is removed or
  // moved before memories/commitments/threads exist, this block fails.
  {
    const db = open('app-init.db')
    try {
      initializeSchema(db)

      check('integration: initializeSchema creates the person tables', () => {
        const tables = tableNames(db)
        assert.ok(tables.includes('persons'))
        assert.ok(tables.includes('person_channels'))
      })
      check('integration: initializeSchema adds person_id to the real tables', () => {
        for (const table of ['memories', 'commitments', 'threads']) {
          assert.ok(
            columnNames(db, table).includes('person_id'),
            `${table} missing person_id after full application init`,
          )
        }
      })
      check('integration: real tables are reachable and row counts are zero on a fresh db', () => {
        for (const table of ['memories', 'commitments', 'threads', 'persons', 'person_channels']) {
          assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c, 0)
        }
      })
      check('integration: a memory written without an owner stays global', () => {
        db.prepare(`
          INSERT INTO memories (event_type, content, detail, timestamp)
          VALUES ('fact', '集成测试记忆', '集成测试详情', '2026-12-01T00:00:00.000Z')
        `).run()
        const row = db.prepare('SELECT person_id FROM memories').get()
        assert.equal(row.person_id, null)
      })
      check('integration: full application init can run twice', () => {
        const before = db.prepare('SELECT COUNT(*) AS c FROM memories').get().c
        initializeSchema(db)
        assert.equal(db.prepare('SELECT COUNT(*) AS c FROM memories').get().c, before)
      })
    } finally {
      db.close()
    }
  }

  // ── Phase 1 acceptance scenario ───────────────────────────────────────────
  // docs/person-agent-plan.md §8: three regular contacts, each with their own
  // preferences and open commitments. If this needs a fifth table, the model
  // is wrong and the plan says to go back and fix §4.
  {
    const db = open('scenario.db')
    try {
      db.exec(`
        CREATE TABLE memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_type TEXT NOT NULL,
          content TEXT NOT NULL,
          detail TEXT NOT NULL,
          timestamp TEXT NOT NULL
        );
        CREATE TABLE commitments (
          id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open', channel TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL, closed_at TEXT
        );
        CREATE TABLE threads (
          id TEXT PRIMARY KEY, label TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open',
          created_at TEXT NOT NULL, last_event_at TEXT NOT NULL
        );
      `)
      initializePersonSchema(db)

      const people = [
        { id: 'person:mother', name: '合成母亲', kind: 'family', cadence: 3, channel: 'WECHAT', external: 'wechat:clawbot:synthetic-mother' },
        { id: 'person:colleague', name: '合成同事', kind: 'colleague', cadence: 7, channel: 'FEISHU', external: 'feishu:synthetic-colleague' },
        { id: 'person:client', name: '合成客户', kind: 'client', cadence: 14, channel: 'WECHAT', external: 'wechat:clawbot:synthetic-client' },
      ]
      const insertPerson = db.prepare(`
        INSERT INTO persons (id, display_name, kind, relationship, cadence_days, status)
        VALUES (?, ?, ?, ?, ?, 'active')
      `)
      const insertChannel = db.prepare(`
        INSERT INTO person_channels (person_id, channel, external_id, label) VALUES (?, ?, ?, ?)
      `)
      const insertMemory = db.prepare(`
        INSERT INTO memories (event_type, content, detail, timestamp, person_id)
        VALUES ('preference', ?, ?, '2026-12-01T00:00:00.000Z', ?)
      `)
      const insertCommitment = db.prepare(`
        INSERT INTO commitments (id, thread_id, text, status, channel, created_at, person_id)
        VALUES (?, ?, ?, 'open', ?, '2026-12-01T00:00:00.000Z', ?)
      `)

      for (const person of people) {
        insertPerson.run(person.id, person.name, person.kind, `合成关系：${person.kind}`, person.cadence)
        insertChannel.run(person.id, person.channel, person.external, person.channel)
      }

      insertMemory.run('母亲偏好清淡饮食', '家庭聚餐时避免辛辣', 'person:mother')
      insertMemory.run('同事周三下午有例会', '不要在周三下午安排评审', 'person:colleague')
      insertMemory.run('客户只看季度报表', '发送月度数据会被忽略', 'person:client')
      insertMemory.run('用户偏好简洁回复', '全局自我记忆', null)

      insertCommitment.run('cmt:mother', 'thread:family', '答应周末回家吃饭', 'WECHAT', 'person:mother')
      insertCommitment.run('cmt:colleague', 'thread:work', '答应整理接口文档', 'FEISHU', 'person:colleague')

      check('scenario: three contacts keep separate channel bindings', () => {
        const rows = db.prepare(`
          SELECT p.display_name, c.channel FROM persons p
          JOIN person_channels c ON c.person_id = p.id
          ORDER BY p.display_name
        `).all()
        assert.equal(rows.length, 3)
        assert.deepEqual(rows.map(row => row.channel).sort(), ['FEISHU', 'WECHAT', 'WECHAT'])
      })
      check('scenario: a relationship query sees only that person plus global memory', () => {
        const rows = db.prepare(`
          SELECT content FROM memories
          WHERE person_id IS NULL OR person_id = ?
          ORDER BY id
        `).all('person:colleague')
        assert.deepEqual(rows.map(row => row.content), ['同事周三下午有例会', '用户偏好简洁回复'])
      })
      check('scenario: another person does not leak into the query', () => {
        const rows = db.prepare(`
          SELECT content FROM memories
          WHERE person_id IS NULL OR person_id = ?
        `).all('person:client')
        assert.ok(!rows.some(row => row.content.includes('母亲')))
        assert.ok(!rows.some(row => row.content.includes('例会')))
      })
      check('scenario: open commitments are tracked per person', () => {
        const rows = db.prepare(`
          SELECT person_id, text FROM commitments WHERE status = 'open' ORDER BY person_id
        `).all()
        assert.deepEqual(rows.map(row => row.person_id), ['person:colleague', 'person:mother'])
      })
      check('scenario: cadence is stored per person for later reminders', () => {
        const rows = db.prepare('SELECT id, cadence_days FROM persons ORDER BY cadence_days').all()
        assert.deepEqual(rows.map(row => row.cadence_days), [3, 7, 14])
      })
      check('scenario: the model needs no fifth table', () => {
        const tables = tableNames(db)
        const personTables = tables.filter(name => name.startsWith('person'))
        assert.deepEqual(personTables.sort(), ['person_channels', 'persons'])
      })
    } finally {
      db.close()
    }
  }
} finally {
  fs.rmSync(resolvedTempRoot, { recursive: true, force: true })
}

if (failed === 0) console.log('\nAll person schema checks complete.')
else console.log(`\n${failed} check(s) failed.`)
process.exit(process.exitCode || 0)