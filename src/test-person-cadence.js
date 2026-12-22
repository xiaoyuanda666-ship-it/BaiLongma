// Person Agent — Phase 2 tests: cadence math, due commitments, and the two tools.
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron src/test-person-cadence.js
//
// Scope: Phase 2 only. It asserts that overdue relationships and due promises
// are DETECTED and RECORDED, and that nothing here sends a message. It asserts
// nothing about drafting or delivery — those do not exist yet.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blm-person-cadence-'))
process.env.BAILONGMA_USER_DIR = tmp
process.env.BAILONGMA_RESOURCES_DIR = process.cwd()
// Pin the host timezone so the UTC-vs-local parsing test is deterministic even
// on a UTC machine, where the old bug would otherwise be invisible.
process.env.TZ = 'Asia/Shanghai'

let failed = 0
async function check(label, fn) {
  try {
    await fn()
    console.log(`PASS: ${label}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${label}`)
    console.error(`  ${error?.stack || error?.message || error}`)
    process.exitCode = 1
  }
}

const NOW = Date.parse('2026-12-22T12:00:00.000Z')
const DAY = 24 * 60 * 60 * 1000

let closeDBForTest = null

try {
  // ── Pure time math (no database) ─────────────────────────────────────────
  const {
    assessPersonCadence,
    assessCommitmentDue,
    buildPersonAgentDigest,
    formatPersonAgentDigest,
    DUE_SOON_HOURS,
  } = await import('./person-agent/cadence.js')

  await check('cadence: a person inside their cadence is not overdue', () => {
    const result = assessPersonCadence({
      id: 'person:mother',
      cadenceDays: 7,
      lastInteractedAt: new Date(NOW - 3 * DAY).toISOString(),
    }, { now: NOW })
    assert.equal(result, null)
  })

  await check('cadence: a person past their cadence is reported with day counts', () => {
    const result = assessPersonCadence({
      id: 'person:mother',
      displayName: '合成母亲',
      cadenceDays: 7,
      lastInteractedAt: new Date(NOW - 10 * DAY).toISOString(),
    }, { now: NOW })
    assert.ok(result)
    assert.equal(result.personId, 'person:mother')
    assert.equal(result.cadenceDays, 7)
    assert.equal(result.daysSinceContact, 10)
    assert.equal(result.overdueDays, 3)
    assert.equal(result.suppressedByCooldown, false)
  })

  await check('cadence: cadence 0 means never nudge', () => {
    assert.equal(assessPersonCadence({
      id: 'person:client',
      cadenceDays: 0,
      lastInteractedAt: new Date(NOW - 365 * DAY).toISOString(),
    }, { now: NOW }), null)
  })

  await check('cadence: a person with no interaction history falls back to createdAt', () => {
    const result = assessPersonCadence({
      id: 'person:new',
      cadenceDays: 2,
      lastInteractedAt: null,
      createdAt: new Date(NOW - 5 * DAY).toISOString(),
    }, { now: NOW })
    assert.ok(result)
    assert.equal(result.daysSinceContact, 5)
  })

  await check('cadence: a recent nudge suppresses the report', () => {
    const person = {
      id: 'person:mother',
      cadenceDays: 7,
      lastInteractedAt: new Date(NOW - 10 * DAY).toISOString(),
      lastRemindedAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
    }
    assert.equal(assessPersonCadence(person, { now: NOW }).suppressedByCooldown, true)
    const later = assessPersonCadence(person, { now: NOW + 25 * 60 * 60 * 1000 })
    assert.ok(later)
    assert.equal(later.suppressedByCooldown, false)
  })

  await check('commitment: a deadline in the far future is not due', () => {
    assert.equal(assessCommitmentDue({
      id: 'cm_far',
      dueAt: new Date(NOW + 5 * DAY).toISOString(),
    }, { now: NOW }), null)
  })

  await check('commitment: a deadline inside the soon window is flagged dueSoon', () => {
    const result = assessCommitmentDue({
      id: 'cm_soon',
      dueAt: new Date(NOW + 4 * 60 * 60 * 1000).toISOString(),
    }, { now: NOW })
    assert.ok(result)
    assert.equal(result.dueSoon, true)
    assert.equal(result.overdue, false)
    assert.ok(result.hoursUntilDue <= DUE_SOON_HOURS)
  })

  await check('commitment: a passed deadline is flagged overdue', () => {
    const result = assessCommitmentDue({
      id: 'cm_late',
      dueAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
    }, { now: NOW })
    assert.ok(result)
    assert.equal(result.overdue, true)
    assert.equal(result.dueSoon, false)
  })

  await check('commitment: a promise without a deadline is never due', () => {
    assert.equal(assessCommitmentDue({ id: 'cm_undated', dueAt: null }, { now: NOW }), null)
  })

  await check('commitment: mixed timezone offsets compare correctly', () => {
    // 18:00+08:00 is 10:00Z, i.e. two hours before NOW (12:00Z) — overdue even
    // though it sorts AFTER "2026-12-22T12:00:00.000Z" as a plain string.
    const result = assessCommitmentDue({ id: 'cm_tz', dueAt: '2026-12-22T18:00:00+08:00' }, { now: NOW })
    assert.ok(result)
    assert.equal(result.overdue, true)
  })

  await check('cadence: a zone-less SQLite datetime is read as UTC, not local', () => {
    // persons.created_at defaults to datetime('now') → "2026-12-20 12:00:00"
    // (UTC, no suffix). V8 would otherwise parse it as local time, shifting the
    // cadence boundary by the machine's offset. Assert the absolute result so
    // this cannot pass by accident on a UTC host.
    const sqliteForm = assessPersonCadence({
      id: 'person:sqlite',
      cadenceDays: 1,
      createdAt: '2026-12-20 12:00:00',
    }, { now: NOW })
    assert.ok(sqliteForm)
    // 2 days exactly between 2026-12-20T12:00Z and 2026-12-22T12:00Z.
    assert.equal(sqliteForm.daysSinceContact, 2)
    assert.equal(sqliteForm.overdueHours, 24)

    // The minute-only form that SQLite can produce also parses.
    const minuteForm = assessPersonCadence({
      id: 'person:sqlite-minute',
      cadenceDays: 1,
      createdAt: '2026-12-20 12:00',
    }, { now: NOW })
    assert.ok(minuteForm)
    assert.equal(minuteForm.daysSinceContact, 2)

    // ISO strings with an explicit zone are untouched by the repair.
    const isoForm = assessPersonCadence({
      id: 'person:iso',
      cadenceDays: 1,
      createdAt: '2026-12-20T12:00:00Z',
    }, { now: NOW })
    assert.ok(isoForm)
    assert.equal(isoForm.daysSinceContact, sqliteForm.daysSinceContact)
    assert.equal(isoForm.overdueHours, sqliteForm.overdueHours)
  })

  await check('cadence: sub-day overdue is expressed in hours, not a contradictory day count', () => {
    // 7 days + 1 hour past a 7-day cadence: must not read "overdue by 1 day"
    // while also saying "7 days since contact".
    const person = assessPersonCadence({
      id: 'person:edge',
      cadenceDays: 7,
      lastInteractedAt: new Date(NOW - (7 * DAY + 60 * 60 * 1000)).toISOString(),
    }, { now: NOW })
    assert.ok(person)
    assert.equal(person.daysSinceContact, 7)
    assert.equal(person.overdueDays, 1)
    assert.equal(person.overdueHours, 1)
    const text = formatPersonAgentDigest({ overduePeople: [person], dueCommitments: [] })
    assert.match(text, /overdue by 1 hour/, 'sub-day overdue must render in hours')
  })

  await check('format: a few minutes never renders as "1 hours"', () => {
    const text = formatPersonAgentDigest({
      overduePeople: [{
        personId: 'person:minutes',
        displayName: '合成联系人',
        cadenceDays: 1,
        daysSinceContact: 1,
        overdueDays: 1,
        overdueHours: 0, // 10 minutes, rounded
        lastContactAt: '2026-12-21T12:00:00.000Z',
      }],
      dueCommitments: [{
        id: 'cm_minutes',
        personName: '合成客户',
        text: '回电话',
        overdue: false,
        dueSoon: true,
        dueAt: '2026-12-22T12:10:00.000Z',
        hoursUntilDue: 0.17,
      }],
    })
    assert.match(text, /overdue by 1 hour\b/)
    assert.match(text, /due in 1 hour\b/)
    assert.doesNotMatch(text, /1 hours/)
  })

  await check('digest: due ordering puts overdue promises first, then nearest', () => {
    const digest = buildPersonAgentDigest({
      persons: [],
      commitments: [
        { id: 'cm_later', personId: 'person:a', text: 'later', dueAt: new Date(NOW + 20 * 60 * 60 * 1000).toISOString() },
        { id: 'cm_overdue', personId: 'person:b', text: 'overdue', dueAt: new Date(NOW - 3 * DAY).toISOString() },
        { id: 'cm_soon', personId: 'person:c', text: 'soon', dueAt: new Date(NOW + 2 * 60 * 60 * 1000).toISOString() },
      ],
      now: NOW,
    })
    assert.deepEqual(digest.dueCommitments.map(c => c.id), ['cm_overdue', 'cm_soon', 'cm_later'])
  })

  await check('digest: a pending reminder that mentions the commitment id suppresses it', () => {
    const digest = buildPersonAgentDigest({
      persons: [],
      commitments: [{
        id: 'cm_covered',
        personId: 'person:a',
        text: '送资料',
        dueAt: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
      }],
      pendingReminders: [{ task: '提醒发资料 (cm_covered)' }],
      now: NOW,
    })
    assert.deepEqual(digest.dueCommitments, [])
  })

  await check('digest: coverage matching is token-based, not substring-based', () => {
    const commitment = {
      id: 'cm_ab',
      personId: 'person:a',
      text: '送资料',
      dueAt: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
    }
    const longer = buildPersonAgentDigest({
      persons: [],
      commitments: [commitment],
      // cm_abcdef contains cm_ab as a substring; it must not count as coverage.
      pendingReminders: [{ task: '提醒发资料 (cm_abcdef)' }],
      now: NOW,
    })
    assert.equal(longer.dueCommitments.length, 1)

    const exact = buildPersonAgentDigest({
      persons: [],
      commitments: [commitment],
      pendingReminders: [{ task: '提醒发资料 (cm_ab)' }],
      now: NOW,
    })
    assert.equal(exact.dueCommitments.length, 0)
  })

  await check('digest: a recurring reminder never hides an open promise', () => {
    const digest = buildPersonAgentDigest({
      persons: [],
      commitments: [{
        id: 'cm_recur',
        personId: 'person:a',
        text: '送资料',
        dueAt: new Date(NOW + 2 * 60 * 60 * 1000).toISOString(),
      }],
      pendingReminders: [{ task: '提醒发资料 (cm_recur)', recurrence_type: 'daily' }],
      now: NOW,
    })
    assert.equal(digest.dueCommitments.length, 1, 'a recurring reminder stays pending forever and must not suppress')
  })

  await check('digest: overdue people are sorted by overdue days', () => {
    const digest = buildPersonAgentDigest({
      persons: [
        { id: 'person:a', cadenceDays: 7, lastInteractedAt: new Date(NOW - 9 * DAY).toISOString() },
        { id: 'person:b', cadenceDays: 7, lastInteractedAt: new Date(NOW - 30 * DAY).toISOString() },
        { id: 'person:c', cadenceDays: 7, lastInteractedAt: new Date(NOW - 1 * DAY).toISOString() },
      ],
      now: NOW,
    })
    assert.deepEqual(digest.overduePeople.map(p => p.personId), ['person:b', 'person:a'])
  })

  await check('format: an empty digest renders nothing', () => {
    assert.equal(formatPersonAgentDigest({ overduePeople: [], dueCommitments: [] }), '')
  })

  await check('format: a non-empty digest states that nothing was sent', () => {
    const text = formatPersonAgentDigest({
      overduePeople: [{
        personId: 'person:mother',
        displayName: '合成母亲',
        cadenceDays: 7,
        daysSinceContact: 10,
        overdueDays: 3,
        lastContactAt: '2026-12-12T00:00:00.000Z',
      }],
      dueCommitments: [{
        id: 'cm_late',
        personId: 'person:client',
        personName: '合成客户',
        text: '发季度报表',
        overdue: true,
        dueSoon: false,
        dueAt: '2026-12-20T00:00:00.000Z',
        hoursUntilDue: -48,
      }],
    })
    assert.match(text, /合成母亲/)
    assert.match(text, /合成客户/)
    assert.match(text, /cm_late/)
    assert.match(text, /has been sent to anyone/, 'the digest must state that nothing was sent')
  })

  // ── Tools against a real (temporary) database ────────────────────────────
  const dbModule = await import('./db.js')
  closeDBForTest = dbModule.closeDBForTest
  const { execManagePerson, execLogCommitment } = await import('./capabilities/tools/person-agent.js')
  const { loadPersonAgentDigest } = await import('./person-agent/cadence.js')

  await check('tools: manage_person upsert creates a record', () => {
    const result = execManagePerson({
      action: 'upsert',
      person_id: 'person:mother',
      display_name: '合成母亲',
      kind: 'family',
      relationship: '母亲',
      cadence_days: 7,
    })
    assert.match(result, /Created/)
    const person = dbModule.getPerson('person:mother')
    assert.equal(person.displayName, '合成母亲')
    assert.equal(person.cadenceDays, 7)
    assert.equal(person.kind, 'family')
  })

  await check('tools: manage_person upsert only changes supplied fields', () => {
    execManagePerson({ action: 'upsert', person_id: 'person:mother', cadence_days: 3 })
    const person = dbModule.getPerson('person:mother')
    assert.equal(person.cadenceDays, 3)
    assert.equal(person.displayName, '合成母亲', 'name must survive a cadence-only update')
    assert.equal(person.relationship, '母亲')
  })

  await check('tools: manage_person rejects an invalid id', () => {
    const result = execManagePerson({ action: 'upsert', person_id: 'not a person id' })
    assert.match(result, /Error/)
    assert.equal(dbModule.getPerson('not a person id'), null)
  })

  await check('tools: an unknown kind or status is rejected, never silently coerced', () => {
    const badStatus = execManagePerson({ action: 'upsert', person_id: 'person:mother', status: 'paused' })
    assert.match(badStatus, /status must be one of/)
    assert.equal(dbModule.getPerson('person:mother').status, 'active', 'the record must be untouched')

    // Mute the person, then attempt an invalid status. The muted status must
    // survive: silently falling back to 'active' would re-enable nudges.
    execManagePerson({ action: 'upsert', person_id: 'person:mother', status: 'muted' })
    assert.equal(dbModule.getPerson('person:mother').status, 'muted')
    execManagePerson({ action: 'upsert', person_id: 'person:mother', status: 'paused' })
    assert.equal(dbModule.getPerson('person:mother').status, 'muted')

    const badKind = execManagePerson({ action: 'upsert', person_id: 'person:mother', kind: 'stranger' })
    assert.match(badKind, /kind must be one of/)
    assert.equal(dbModule.getPerson('person:mother').kind, 'family')

    const badList = execManagePerson({ action: 'list', status: 'paused' })
    assert.match(badList, /status must be one of/)

    // A blank string means "not supplied". It must not reset a muted person
    // back to active through the repository's fallback path.
    execManagePerson({ action: 'upsert', person_id: 'person:mother', status: 'muted' })
    execManagePerson({ action: 'upsert', person_id: 'person:mother', status: '' })
    assert.equal(dbModule.getPerson('person:mother').status, 'muted', 'a blank status must not reactivate')
    execManagePerson({ action: 'upsert', person_id: 'person:mother', kind: '' })
    assert.equal(dbModule.getPerson('person:mother').kind, 'family', 'a blank kind must not reset the category')

    // Restore active so later checks (which rely on cadence) still apply.
    execManagePerson({ action: 'upsert', person_id: 'person:mother', status: 'active' })
    assert.equal(dbModule.getPerson('person:mother').status, 'active')
  })

  await check('tools: a half-specified channel binding is rejected', () => {
    const result = execManagePerson({
      action: 'upsert',
      person_id: 'person:mother',
      channel: 'WECHAT',
    })
    assert.match(result, /together/)
  })

  await check('tools: manage_person binds a channel and refuses a missing person', () => {
    const bound = execManagePerson({
      action: 'bind_channel',
      person_id: 'person:mother',
      channel: 'WECHAT',
      external_id: 'wechat:clawbot:synthetic-mother',
    })
    assert.match(bound, /Bound WECHAT/)
    assert.equal(
      dbModule.findPersonByExternalId({ channel: 'WECHAT', externalId: 'wechat:clawbot:synthetic-mother' })?.id,
      'person:mother',
    )
    const missing = execManagePerson({
      action: 'bind_channel',
      person_id: 'person:ghost',
      channel: 'WECHAT',
      external_id: 'wechat:clawbot:synthetic-ghost',
    })
    assert.match(missing, /Error/)
  })

  await check('tools: manage_person list shows the record and its channels', () => {
    const result = execManagePerson({ action: 'list' })
    assert.match(result, /person:mother/)
    assert.match(result, /wechat:clawbot:synthetic-mother/)
  })

  await check('tools: a channel binding is normalized so inbound matching works', () => {
    // The model may pass the raw channel label it sees in conversation context.
    const bound = execManagePerson({
      action: 'bind_channel',
      person_id: 'person:mother',
      channel: 'WECHAT_CLAWBOT',
      external_id: 'wechat:clawbot:synthetic-normalized',
    })
    assert.match(bound, /Bound WECHAT:/, 'the binding must be stored under the normalized channel')
    assert.equal(
      dbModule.findPersonByExternalId({ channel: 'WECHAT', externalId: 'wechat:clawbot:synthetic-normalized' })?.id,
      'person:mother',
    )
    // And the raw label resolves to the same person, because lookup normalizes too.
    assert.equal(
      dbModule.findPersonByExternalId({ channel: 'WECHAT_CLAWBOT', externalId: 'wechat:clawbot:synthetic-normalized' })?.id,
      'person:mother',
    )
  })

  await check('tools: rebinding an identity onto another person is refused without rebind', () => {
    execManagePerson({ action: 'upsert', person_id: 'person:client', display_name: '合成客户', kind: 'client' })
    const stolen = execManagePerson({
      action: 'bind_channel',
      person_id: 'person:client',
      channel: 'WECHAT',
      external_id: 'wechat:clawbot:synthetic-mother',
    })
    assert.match(stolen, /already bound to person:mother/)
    assert.equal(
      dbModule.findPersonByExternalId({ channel: 'WECHAT', externalId: 'wechat:clawbot:synthetic-mother' })?.id,
      'person:mother',
      'the original owner must keep the binding',
    )

    const deliberate = execManagePerson({
      action: 'bind_channel',
      person_id: 'person:client',
      channel: 'WECHAT',
      external_id: 'wechat:clawbot:synthetic-mother',
      rebind: true,
    })
    assert.match(deliberate, /Bound WECHAT/)
    assert.equal(
      dbModule.findPersonByExternalId({ channel: 'WECHAT', externalId: 'wechat:clawbot:synthetic-mother' })?.id,
      'person:client',
    )
    // Move it back so later cadence checks still describe the original state.
    execManagePerson({
      action: 'bind_channel',
      person_id: 'person:mother',
      channel: 'WECHAT',
      external_id: 'wechat:clawbot:synthetic-mother',
      rebind: true,
    })
  })

  await check('tools: log_commitment refuses an unknown person', () => {
    const result = execLogCommitment({ action: 'log', person_id: 'person:ghost', text: '发资料' })
    assert.match(result, /unknown person/)
  })

  await check('tools: log_commitment records a dated promise', () => {
    const dueAt = new Date(NOW + 2 * 60 * 60 * 1000).toISOString()
    const result = execLogCommitment({
      action: 'log',
      person_id: 'person:mother',
      text: '把体检报告发给她',
      due_at: dueAt,
      channel: 'WECHAT',
    })
    assert.match(result, /Recorded promise/)
    const open = dbModule.listOpenPersonCommitments()
    const row = open.find(item => item.text === '把体检报告发给她')
    assert.ok(row, 'the promise must be persisted')
    assert.equal(row.personId, 'person:mother')
    assert.equal(row.dueAt, dueAt)
    assert.match(result, new RegExp(row.id), 'the tool must return the id so it can be cited in a reminder')
  })

  await check('tools: log_commitment rejects a malformed deadline', () => {
    const result = execLogCommitment({
      action: 'log',
      person_id: 'person:mother',
      text: '无期限',
      due_at: 'tomorrow-ish',
    })
    assert.match(result, /ISO 8601/)
    assert.ok(!dbModule.listOpenPersonCommitments().some(row => row.text === '无期限'))
  })

  await check('tools: log_commitment list and close', () => {
    const listed = execLogCommitment({ action: 'list' })
    assert.match(listed, /把体检报告发给她/)
    const target = dbModule.listOpenPersonCommitments().find(row => row.text === '把体检报告发给她')
    const closed = execLogCommitment({ action: 'close', commitment_id: target.id })
    assert.match(closed, /marked done/)
    assert.equal(dbModule.getPersonCommitment(target.id).status, 'done')
    assert.ok(!dbModule.listOpenPersonCommitments().some(row => row.id === target.id))

    const again = execLogCommitment({ action: 'close', commitment_id: target.id })
    assert.match(again, /already done/, 'closing twice must not claim a second successful transition')
  })

  await check('tools: log_commitment cannot close a thread commitment', () => {
    dbModule.getDB().prepare(`
      INSERT INTO threads (id, topic, signature, label, summary, conclusions, status, created_at, last_event_at)
      VALUES ('th_test', '[]', '[]', '合成线索', '', '[]', 'open', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    `).run()
    dbModule.getDB().prepare(`
      INSERT INTO commitments (id, thread_id, text, status, channel, created_at)
      VALUES ('cm_thread_owned', 'th_test', '线索里的承诺', 'open', '', '2026-12-01T00:00:00.000Z')
    `).run()
    const result = execLogCommitment({ action: 'close', commitment_id: 'cm_thread_owned' })
    assert.match(result, /belongs to a thread/)
    assert.equal(dbModule.getPersonCommitment('cm_thread_owned').status, 'open')
  })

  await check('db: loadPersonAgentDigest reads the real tables', () => {
    // Make a promise overdue and the relationship overdue, then read the same
    // digest the heartbeat builds.
    const late = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    const created = execLogCommitment({
      action: 'log',
      person_id: 'person:mother',
      text: '合成过期承诺',
      due_at: late,
    })
    assert.match(created, /Recorded promise/)
    dbModule.markPersonInteraction('person:mother', new Date(Date.now() - 30 * DAY).toISOString())

    const digest = loadPersonAgentDigest()
    assert.ok(digest.overduePeople.some(p => p.personId === 'person:mother'), 'overdue relationship must be reported')
    assert.ok(
      digest.dueCommitments.some(c => c.text === '合成过期承诺'),
      'overdue promise must be reported',
    )
  })

  await check('db: mark_nudged throttles the next report', () => {
    execManagePerson({ action: 'mark_nudged', person_id: 'person:mother' })
    const digest = loadPersonAgentDigest()
    assert.ok(!digest.overduePeople.some(p => p.personId === 'person:mother'))
    const person = dbModule.getPerson('person:mother')
    assert.ok(person.lastRemindedAt, 'last_reminded_at must be set')
  })

  await check('db: touch resets the cadence clock', () => {
    execManagePerson({ action: 'touch', person_id: 'person:mother' })
    const digest = loadPersonAgentDigest()
    assert.ok(!digest.overduePeople.some(p => p.personId === 'person:mother'))
    assert.ok(dbModule.getPerson('person:mother').lastInteractedAt)
  })

  await check('db: a person promise survives a thread-state save and stays out of the thread model', () => {
    // Thread state is saved whole on every turn. The person promise must neither
    // be deleted by that save nor appear in the loaded thread commitments.
    const before = dbModule.listOpenPersonCommitments().map(row => row.id).sort()
    assert.ok(before.length > 0)

    dbModule.saveThreadState({
      threads: [{
        id: 'th_keepalive',
        topic: ['合成'],
        label: '合成线索',
        status: 'open',
        createdAt: '2026-12-01T00:00:00.000Z',
        lastEventAt: '2026-12-01T00:00:00.000Z',
      }],
      foregroundId: 'th_keepalive',
      commitments: [],
    })

    const after = dbModule.listOpenPersonCommitments().map(row => row.id).sort()
    assert.deepEqual(after, before, 'a thread-state save must not delete person promises')

    const loaded = dbModule.loadThreadState()
    assert.ok(loaded, 'thread state must load after a save')
    const leaked = loaded.commitments.filter(c => before.includes(c.id))
    assert.deepEqual(leaked, [], 'person promises must not enter the in-memory thread commitments')
  })

  await check('boundaries: phase 2 exposes no outbound tool', async () => {
    const { TOOL_SCHEMAS } = await import('./capabilities/builtin-tools.js')
    const personTools = Object.keys(TOOL_SCHEMAS).filter(name => name === 'manage_person' || name === 'log_commitment')
    assert.deepEqual(personTools.sort(), ['log_commitment', 'manage_person'])
    // Neither tool may claim to deliver anything: the only sender is send_message.
    for (const name of personTools) {
      const description = TOOL_SCHEMAS[name].function.description
      assert.match(description, /never messages anyone|does not send anything/)
    }

    const { evaluateToolPolicy } = await import('./capabilities/tool-policy.js')
    for (const name of personTools) {
      const verdict = evaluateToolPolicy(name, {}, { autonomous: true })
      assert.equal(verdict.allowed, true, `${name} must stay callable on a heartbeat (it only writes local rows)`)
      assert.equal(verdict.risk, 'medium')
    }
  })

  await check('boundaries: heartbeat exposes the person tools', async () => {
    const { selectTools } = await import('./memory/tool-router.js')
    const tickTools = selectTools({ isTick: true })
    assert.ok(tickTools.includes('manage_person'))
    assert.ok(tickTools.includes('log_commitment'))
    const mundane = selectTools({ messageBody: '今天天气不错' })
    assert.ok(!mundane.includes('log_commitment'), 'unrelated chat must not load person tools')
    const personIntent = selectTools({ messageBody: '我答应过张经理把接口文档发给他' })
    assert.ok(personIntent.includes('log_commitment'))
  })
} finally {
  try { closeDBForTest?.() } catch {}
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (failed === 0) console.log('\nAll person cadence checks complete.')
else console.log(`\n${failed} check(s) failed.`)
process.exit(process.exitCode || 0)