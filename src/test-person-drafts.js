// Person Agent — Phase 3 tests: confirmation gate, draft tool, confirmation flow,
// Brain UI API routes, and the "drafts never auto-send" boundary.
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron src/test-person-drafts.js

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blm-person-drafts-'))
process.env.BAILONGMA_USER_DIR = tmp
process.env.BAILONGMA_RESOURCES_DIR = process.cwd()
process.env.BAILONGMA_HOST = '127.0.0.1'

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

let closeDBForTest = null
let server = null
const originalPersonAgentEnv = process.env.BAILONGMA_PERSON_AGENT

try {
  const dbModule = await import('./db.js')
  closeDBForTest = dbModule.closeDBForTest
  const {
    execManagePerson,
    execDraftMessage,
  } = await import('./capabilities/tools/person-agent.js')
  const {
    createDraft,
    listPendingDrafts,
    confirmDraft,
    cancelDraft,
  } = await import('./person-agent/drafts.js')
  const { deliverMessage } = await import('./runtime/delivery.js')

  await check('schema: message_drafts table, columns and status constraint exist', () => {
    const db = dbModule.getDB()
    const columns = db.prepare('PRAGMA table_info(message_drafts)').all().map(row => row.name).sort()
    assert.deepEqual(columns, [
      'channel', 'content', 'conversation_id', 'created_at', 'error', 'id',
      'person_id', 'resolved_at', 'status', 'target_id', 'updated_at',
    ])
    const indexes = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_message_drafts_status'",
    ).all()
    assert.equal(indexes.length, 1)
    assert.throws(() => {
      db.prepare(`
        INSERT INTO message_drafts (id, target_id, content, status)
        VALUES ('dr_bad_status', 'ID:000001', 'x', 'draftish')
      `).run()
    }, /CHECK constraint failed/)
  })

  await check('db: drafts insert as pending, list, claim atomically, and resolve', () => {
    const created = dbModule.insertMessageDraft({
      id: 'dr_db_1',
      targetId: 'ID:000002',
      channel: 'TUI',
      content: '仓库层草稿',
    })
    assert.equal(created.status, 'pending')
    assert.equal(created.targetId, 'ID:000002')
    assert.ok(dbModule.listMessageDrafts({ status: 'pending' }).some(row => row.id === 'dr_db_1'))

    assert.equal(dbModule.claimMessageDraftForDelivery('dr_db_1'), true)
    assert.equal(dbModule.getMessageDraft('dr_db_1').status, 'sending')
    assert.equal(dbModule.claimMessageDraftForDelivery('dr_db_1'), false, 'a claimed draft cannot be claimed twice')
    assert.equal(dbModule.cancelMessageDraft('dr_db_1'), null, 'a sending draft cannot be cancelled')

    const sent = dbModule.resolveMessageDraft('dr_db_1', 'sent', { conversationId: 123 })
    assert.equal(sent.status, 'sent')
    assert.equal(sent.conversationId, 123)
    assert.ok(sent.resolvedAt)
    assert.ok(!dbModule.listMessageDrafts({ status: 'pending' }).some(row => row.id === 'dr_db_1'))
  })

  await check('db: invalid channel/status/person are rejected', () => {
    assert.throws(() => dbModule.insertMessageDraft({
      id: 'dr_badchan_1', targetId: 'ID:000002', channel: 'CARRIER_PIGEON', content: 'x',
    }), /channel must be one of/)
    assert.throws(() => dbModule.insertMessageDraft({
      id: 'dr_badperson_1', targetId: 'ID:000002', personId: 'person:missing', content: 'x',
    }), /unknown person/)
    assert.throws(() => dbModule.listMessageDrafts({ status: 'nope' }), /draft status must be one of/)
  })

  await check('db: cancelling a pending draft removes it from the pending queue', () => {
    dbModule.insertMessageDraft({
      id: 'dr_db_cancel', targetId: 'ID:000002', channel: 'TUI', content: '取消我',
    })
    const cancelled = dbModule.cancelMessageDraft('dr_db_cancel')
    assert.equal(cancelled.status, 'cancelled')
    assert.ok(cancelled.resolvedAt)
    assert.equal(dbModule.cancelMessageDraft('dr_db_cancel'), null)
    assert.ok(!dbModule.listMessageDrafts({ status: 'pending' }).some(row => row.id === 'dr_db_cancel'))
  })

  await check('tool: draft_message creates a pending draft without creating any conversation', () => {
    const before = dbModule.getDB().prepare('SELECT COUNT(*) AS c FROM conversations').get().c
    const content = '发往客户的接口文档说明草稿'
    const result = execDraftMessage({ action: 'create', target_id: 'ID:000002', content, channel: 'TUI' })
    assert.match(result, /NOTHING HAS BEEN SENT/)
    const draft = listPendingDrafts().find(row => row.content === content)
    assert.ok(draft, 'pending draft must exist')
    assert.equal(draft.targetId, 'ID:000002')
    assert.equal(draft.channel, 'TUI')
    const after = dbModule.getDB().prepare('SELECT COUNT(*) AS c FROM conversations').get().c
    assert.equal(after, before, 'creating a draft must not insert a conversation row')
    execDraftMessage({ action: 'cancel', draft_id: draft.id })
  })

  await check('tool: draft_message derives target from a person channel binding', () => {
    execManagePerson({
      action: 'upsert',
      person_id: 'person:client',
      display_name: '合成客户',
      kind: 'client',
    })
    const bound = execManagePerson({
      action: 'bind_channel',
      person_id: 'person:client',
      channel: 'WECHAT',
      external_id: 'wechat:clawbot:synthetic-client',
    })
    assert.match(bound, /Bound WECHAT/)
    const result = execDraftMessage({
      action: 'create',
      person_id: 'person:client',
      content: '给合成客户的微信草稿',
    })
    assert.match(result, /NOTHING HAS BEEN SENT/)
    const draft = listPendingDrafts().find(row => row.content === '给合成客户的微信草稿')
    assert.ok(draft)
    assert.equal(draft.targetId, 'wechat:clawbot:synthetic-client')
    assert.equal(draft.channel, 'WECHAT')
    assert.equal(draft.personId, 'person:client')
    assert.equal(draft.personName, '合成客户')
    const listed = execDraftMessage({ action: 'list' })
    assert.match(listed, new RegExp(draft.id))
    assert.match(listed, /合成客户/)
    assert.match(execDraftMessage({ action: 'cancel', draft_id: draft.id }), /Cancelled draft/)
  })

  await check('tool: draft_message validates input and has no confirm/send action', () => {
    assert.match(execDraftMessage({ action: 'create', target_id: 'ID:000002', content: '' }), /Error: content is required/)
    assert.match(execDraftMessage({ action: 'create', content: 'x' }), /Error: target_id is required/)
    assert.match(execDraftMessage({ action: 'create', target_id: 'ID:000002', content: 'x', person_id: 'person:nobody' }), /unknown person/)
    assert.match(execDraftMessage({ action: 'confirm', draft_id: 'dr_whatever' }), /unknown action "confirm"/)
  })

  await check('gate: unconfirmed send to a different target returns confirmation_required and sends nothing', async () => {
    const content = `gate_blocked_${Date.now()}`
    const before = dbModule.getDB().prepare('SELECT COUNT(*) AS c FROM conversations').get().c
    const context = { currentTargetId: 'ID:000001', currentChannel: 'TUI' }
    const first = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, context))
    assert.equal(first.ok, false)
    assert.equal(first.delivered, false)
    assert.equal(first.requires_confirmation, true)
    assert.equal(first.error, 'confirmation_required')
    assert.equal(first.target_id, 'ID:000002')
    assert.match(first.reason, /NOT sent/)
    assert.match(first.reason, /draft_message/)
    const second = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, context))
    assert.equal(second.requires_confirmation, true, 'the gate must not record a delivery failure')
    const after = dbModule.getDB().prepare('SELECT COUNT(*) AS c FROM conversations').get().c
    assert.equal(after, before, 'blocked send must not insert a conversation row')
  })

  await check('gate: sending to the current conversation target is unchanged', async () => {
    const content = `gate_current_${Date.now()}`
    const result = JSON.parse(await deliverMessage({ target_id: 'ID:000001', content, channel: 'TUI' }, {
      currentTargetId: 'ID:000001',
      currentChannel: 'TUI',
    }))
    assert.equal(result.ok, true)
    assert.equal(result.delivered, true)
  })

  await check('gate: confirmedByUser bypasses the gate (existing delivery chain)', async () => {
    const content = `gate_confirmed_${Date.now()}`
    const result = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, {
      currentTargetId: 'ID:000001',
      confirmedByUser: true,
      confirmationDraftId: 'dr_test_confirmed',
    }))
    assert.equal(result.ok, true)
    assert.equal(result.delivered, true)
  })

  await check('gate: BAILONGMA_PERSON_AGENT=off disables the confirmation gate', async () => {
    process.env.BAILONGMA_PERSON_AGENT = 'off'
    try {
      const content = `gate_off_${Date.now()}`
      const result = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, {
        currentTargetId: 'ID:000001',
        currentChannel: 'TUI',
      }))
      assert.equal(result.ok, true)
      assert.equal(result.delivered, true)
    } finally {
      if (originalPersonAgentEnv === undefined) delete process.env.BAILONGMA_PERSON_AGENT
      else process.env.BAILONGMA_PERSON_AGENT = originalPersonAgentEnv
    }
  })

  await check('draft lifecycle: create does not send; confirm delivers once; second confirm is 409', async () => {
    const content = `draft_confirm_${Date.now()}`
    const draft = createDraft({ targetId: 'ID:000002', channel: 'TUI', content })
    const before = dbModule.getDB().prepare('SELECT COUNT(*) AS c FROM conversations').get().c
    assert.equal(dbModule.getMessageDraft(draft.id).status, 'pending')
    assert.equal(dbModule.getDB().prepare('SELECT COUNT(*) AS c FROM conversations').get().c, before)

    const confirmed = await confirmDraft(draft.id)
    assert.equal(confirmed.ok, true)
    assert.equal(confirmed.statusCode, 200)
    assert.equal(confirmed.draft.status, 'sent')
    assert.ok(confirmed.draft.conversationId > 0)
    const row = dbModule.getDB().prepare('SELECT to_id, content FROM conversations WHERE id = ?').get(confirmed.draft.conversationId)
    assert.equal(row.to_id, 'ID:000002')
    assert.equal(row.content, content)

    const again = await confirmDraft(draft.id)
    assert.equal(again.ok, false)
    assert.equal(again.statusCode, 409)
  })

  await check('draft lifecycle: delivery failure marks the draft failed with an error', async () => {
    const draft = createDraft({
      targetId: 'ID:999999',
      channel: 'WECHAT',
      content: `draft_fail_${Date.now()}`,
    })
    const result = await confirmDraft(draft.id)
    assert.equal(result.ok, false)
    assert.equal(result.statusCode, 502)
    assert.equal(result.draft.status, 'failed')
    assert.ok(result.draft.error.length > 0)
    assert.equal(result.draft.conversationId, null)
  })

  await check('draft lifecycle: cancel and unknown ids behave correctly', () => {
    const draft = createDraft({ targetId: 'ID:000002', channel: 'TUI', content: '待取消' })
    const cancelled = cancelDraft(draft.id)
    assert.equal(cancelled.ok, true)
    assert.equal(cancelled.draft.status, 'cancelled')
    assert.equal(cancelDraft(draft.id).statusCode, 409)
    assert.equal(cancelDraft('dr_missing_1').statusCode, 404)
    assert.equal(cancelDraft('').statusCode, 404)
  })

  await check('api: GET /drafts, confirm and cancel routes are wired', async () => {
    const { startAPI } = await import('./api.js')
    server = startAPI(0)
    await once(server, 'listening')
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`

    const draft = createDraft({ targetId: 'ID:000002', channel: 'TUI', content: `api_draft_${Date.now()}` })
    const listRes = await fetch(`${base}/drafts`)
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    assert.equal(listBody.ok, true)
    assert.ok(listBody.drafts.some(row => row.id === draft.id), 'pending draft appears in GET /drafts')

    const confirmRes = await fetch(`${base}/drafts/${draft.id}/confirm`, { method: 'POST' })
    assert.equal(confirmRes.status, 200)
    const confirmBody = await confirmRes.json()
    assert.equal(confirmBody.ok, true)
    assert.equal(confirmBody.draft.status, 'sent')
    assert.ok(confirmBody.draft.conversationId > 0)

    const againRes = await fetch(`${base}/drafts/${draft.id}/confirm`, { method: 'POST' })
    assert.equal(againRes.status, 409)

    const cancelDraftRow = createDraft({ targetId: 'ID:000002', channel: 'TUI', content: 'api cancel' })
    const cancelRes = await fetch(`${base}/drafts/${cancelDraftRow.id}/cancel`, { method: 'POST' })
    assert.equal(cancelRes.status, 200)
    assert.equal((await cancelRes.json()).draft.status, 'cancelled')

    const badStatusRes = await fetch(`${base}/drafts?status=bogus`)
    assert.equal(badStatusRes.status, 400)
  })

  await check('boundaries: draft_message schema/policy/router and no auto-send surface', async () => {
    const { TOOL_SCHEMAS } = await import('./capabilities/builtin-tools.js')
    const schema = TOOL_SCHEMAS.draft_message
    assert.ok(schema, 'draft_message schema must be registered')
    assert.deepEqual(schema.function.parameters.properties.action.enum, ['create', 'list', 'cancel'])
    assert.match(schema.function.description, /NEVER sends anything/)
    assert.match(schema.function.description, /Brain UI/)

    const { evaluateToolPolicy } = await import('./capabilities/tool-policy.js')
    const verdict = evaluateToolPolicy('draft_message', {}, { autonomous: true })
    assert.equal(verdict.allowed, true)
    assert.equal(verdict.risk, 'low')

    const { selectTools } = await import('./memory/tool-router.js')
    assert.ok(selectTools({ isTick: true }).includes('draft_message'))
    assert.ok(selectTools({ messageBody: '帮我起草发给张经理的微信草稿' }).includes('draft_message'))
    assert.ok(!selectTools({ messageBody: '今天天气不错' }).includes('draft_message'))

    const toolSource = fs.readFileSync(path.join(process.cwd(), 'src/capabilities/tools/person-agent.js'), 'utf8')
    assert.doesNotMatch(toolSource, /confirmedByUser/, 'the model-facing tool must not be able to confirm delivery')
    assert.doesNotMatch(toolSource, /deliverMessage/, 'the draft tool must not import or call delivery')
  })

  await check('ui: Brain UI has a pending-drafts tray wired to draft_updated', () => {
    const read = rel => fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    assert.match(read('src/ui/brain-ui/app-shell.js'), /id="draft-tray"/)
    const app = read('src/ui/brain-ui/app.js')
    assert.match(app, /from "\.\/drafts\.js"/)
    assert.match(app, /initDrafts\(\)/)
    assert.match(app, /case "draft_updated"/)
    const draftsUi = read('src/ui/brain-ui/drafts.js')
    assert.match(draftsUi, /textContent/)
    assert.doesNotMatch(draftsUi, /innerHTML/, 'draft content must be rendered as text, not HTML')
    assert.match(read('src/ui/brain-ui/i18n/locales/zh-CN.js'), /"drafts\.confirm"/)
    assert.match(read('src/ui/brain-ui/i18n/locales/en-US.js'), /"drafts\.confirm"/)
  })
} finally {
  if (originalPersonAgentEnv === undefined) delete process.env.BAILONGMA_PERSON_AGENT
  else process.env.BAILONGMA_PERSON_AGENT = originalPersonAgentEnv
  if (server) {
    await new Promise(resolve => server.close(resolve))
  }
  try { closeDBForTest?.() } catch {}
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (failed === 0) console.log('\nAll person draft checks complete.')
else console.log(`\n${failed} check(s) failed.`)
process.exit(process.exitCode || 0)
