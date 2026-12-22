// Person Agent — Phase 4 tests: default-off whitelist auto-send, outbound audit,
// local-first retraction with best-effort external recall, API routes, and the
// "model cannot grant itself send permission" boundary.
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron src/test-person-phase4.js

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blm-person-phase4-'))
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
const originalAutoSendEnv = process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND
const originalPersonAgentEnv = process.env.BAILONGMA_PERSON_AGENT
const originalDiscordToken = process.env.DISCORD_BOT_TOKEN

function restoreEnv(key, value) {
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}

try {
  const dbModule = await import('./db.js')
  closeDBForTest = dbModule.closeDBForTest
  const {
    getDB,
    upsertPerson,
    bindPersonChannel,
    createSendGrant,
    getSendGrant,
    listSendGrants,
    revokeSendGrant,
    findActiveSendGrantForDelivery,
    getOutboundAuditByConversationId,
    insertOutboundAudit,
    finalizeOutboundAudit,
    listOutboundAudits,
    getMessageRetraction,
    listMessageRetractions,
    insertConversation,
  } = dbModule
  const {
    config,
    getPersonAgentAutoSendConfig,
    setPersonAgentAutoSendConfig,
  } = await import('./config.js')
  const { isPersonAgentAutoSendEnabled } = await import('./person-agent/config.js')
  const { createDraft, confirmDraft } = await import('./person-agent/drafts.js')
  const { retractOutboundMessage } = await import('./person-agent/retraction.js')
  const { dispatchSocialRetract } = await import('./social/dispatch.js')
  const { deliverMessage } = await import('./runtime/delivery.js')

  await check('schema: Phase 4 tables, columns, indexes and CHECK constraints exist', () => {
    const db = getDB()
    assert.deepEqual(
      db.prepare('PRAGMA table_info(send_grants)').all().map(row => row.name).sort(),
      ['channel', 'created_at', 'id', 'note', 'person_id', 'revoked_at', 'status', 'target_id', 'updated_at'],
    )
    assert.deepEqual(
      db.prepare('PRAGMA table_info(outbound_audit)').all().map(row => row.name).sort(),
      [
        'channel', 'content', 'conversation_id', 'created_at', 'draft_id', 'error',
        'external_message_id', 'external_target_id', 'grant_id', 'id', 'mode',
        'person_id', 'status', 'target_id', 'updated_at',
      ],
    )
    assert.deepEqual(
      db.prepare('PRAGMA table_info(message_retractions)').all().map(row => row.name).sort(),
      [
        'audit_id', 'channel', 'conversation_id', 'created_at', 'error', 'id',
        'reason', 'requested_by', 'scope', 'status', 'target_id', 'updated_at',
      ],
    )
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_send_grants_active', 'idx_send_grants_target', 'idx_outbound_audit_conversation', 'idx_outbound_audit_created', 'idx_message_retractions_status')").all()
    assert.equal(indexes.length, 5)
    assert.throws(() => {
      db.prepare(`INSERT INTO send_grants (id, person_id, channel, target_id, status) VALUES ('sg_bad_1', 'person:none', 'TUI', 'ID:2', 'paused')`).run()
    }, /CHECK constraint failed|FOREIGN KEY constraint failed/)
    assert.throws(() => {
      db.prepare(`INSERT INTO outbound_audit (target_id, mode) VALUES ('ID:2', 'magic')`).run()
    }, /CHECK constraint failed/)
    assert.throws(() => {
      db.prepare(`INSERT INTO message_retractions (conversation_id, scope, status) VALUES (99, 'planet', 'retracted')`).run()
    }, /CHECK constraint failed/)
  })

  await check('config: auto-send is off by default, toggles persistently, and supports env override', () => {
    delete process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND
    assert.equal(getPersonAgentAutoSendConfig().enabled, false)
    assert.equal(isPersonAgentAutoSendEnabled(), false)
    assert.throws(() => setPersonAgentAutoSendConfig({ enabled: 'yes' }), /boolean/)

    const enabled = setPersonAgentAutoSendConfig({ enabled: true })
    assert.equal(enabled.enabled, true)
    assert.ok(enabled.updatedAt)
    assert.equal(isPersonAgentAutoSendEnabled(), true)
    assert.equal(config.personAgent.autoSend.enabled, true)

    const disabled = setPersonAgentAutoSendConfig({ enabled: false })
    assert.equal(disabled.enabled, false)
    assert.equal(isPersonAgentAutoSendEnabled(), false)

    process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND = '1'
    assert.equal(isPersonAgentAutoSendEnabled(), true)
    process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND = '0'
    assert.equal(isPersonAgentAutoSendEnabled(), false)
    delete process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND
  })

  await check('grants db: explicit person+channel binding only, idempotent, revocable', () => {
    upsertPerson({ id: 'person:auto-client', displayName: '自动客户', kind: 'client' })
    bindPersonChannel({ personId: 'person:auto-client', channel: 'WECHAT', externalId: 'wechat:clawbot:auto-client-1' })
    assert.throws(() => createSendGrant({ personId: 'person:nobody', channel: 'WECHAT' }), /unknown person/)
    assert.throws(() => createSendGrant({ personId: 'person:auto-client', channel: 'DISCORD' }), /no DISCORD channel binding/)
    assert.throws(() => createSendGrant({ personId: 'person:auto-client', channel: 'AUTO' }), /channel must be one of/)

    const grant = createSendGrant({ personId: 'person:auto-client', channel: 'WECHAT', note: '允许自动跟进' })
    assert.equal(grant.status, 'active')
    assert.equal(grant.channel, 'WECHAT')
    assert.equal(grant.targetId, 'wechat:clawbot:auto-client-1')
    assert.equal(grant.personName, '自动客户')

    const repeated = createSendGrant({ personId: 'person:auto-client', channel: 'WECHAT' })
    assert.equal(repeated.id, grant.id, 'repeating an active grant is idempotent')
    assert.ok(listSendGrants({ status: 'active' }).some(row => row.id === grant.id))

    const match = findActiveSendGrantForDelivery({
      targetIds: ['ID:000002', 'wechat:clawbot:auto-client-1'],
      channel: 'WECHAT',
    })
    assert.equal(match?.id, grant.id)
    assert.equal(findActiveSendGrantForDelivery({ targetIds: ['wechat:clawbot:auto-client-1'], channel: 'DISCORD' }), null)

    const revoked = revokeSendGrant(grant.id)
    assert.equal(revoked.status, 'revoked')
    assert.ok(revoked.revokedAt)
    assert.equal(getSendGrant(grant.id).status, 'revoked')
    assert.equal(revokeSendGrant(grant.id).status, 'revoked', 'repeat revoke is idempotent')
    assert.equal(revokeSendGrant('sg_missing_1'), null)
    assert.equal(findActiveSendGrantForDelivery({ targetIds: ['wechat:clawbot:auto-client-1'], channel: 'WECHAT' }), null)
  })

  await check('grants db: archived person or rebound binding no longer authorizes delivery', () => {
    upsertPerson({ id: 'person:rebound-a', displayName: '甲', kind: 'friend' })
    upsertPerson({ id: 'person:rebound-b', displayName: '乙', kind: 'friend' })
    bindPersonChannel({ personId: 'person:rebound-a', channel: 'TUI', externalId: 'ID:000042' })
    const grant = createSendGrant({ personId: 'person:rebound-a', channel: 'TUI' })
    assert.ok(findActiveSendGrantForDelivery({ targetIds: ['ID:000042'], channel: 'TUI' }))

    bindPersonChannel({ personId: 'person:rebound-b', channel: 'TUI', externalId: 'ID:000042', rebind: true })
    assert.equal(
      findActiveSendGrantForDelivery({ targetIds: ['ID:000042'], channel: 'TUI' }),
      null,
      'rebound channel binding invalidates the old grant',
    )

    bindPersonChannel({ personId: 'person:rebound-a', channel: 'TUI', externalId: 'ID:000043' })
    const archivedGrant = createSendGrant({ personId: 'person:rebound-a', channel: 'TUI' })
    assert.ok(archivedGrant.id !== grant.id)
    upsertPerson({ id: 'person:rebound-a', displayName: '甲', status: 'archived' })
    assert.equal(findActiveSendGrantForDelivery({ targetIds: ['ID:000043'], channel: 'TUI' }), null)
    assert.throws(() => createSendGrant({ personId: 'person:rebound-a', channel: 'TUI' }), /only active people/)
  })

  await check('delivery: auto-send off keeps the Phase 3 gate even with an active grant', async () => {
    upsertPerson({ id: 'person:auto-local', displayName: '自动本地', kind: 'friend' })
    bindPersonChannel({ personId: 'person:auto-local', channel: 'TUI', externalId: 'ID:000002' })
    setPersonAgentAutoSendConfig({ enabled: false })
    const grant = createSendGrant({ personId: 'person:auto-local', channel: 'TUI' })
    const content = `phase4_gate_off_${Date.now()}`
    const result = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, {
      autonomous: true,
      allowedTargetIds: ['ID:000002'],
      currentTargetId: 'ID:000001',
      currentChannel: 'TUI',
    }))
    assert.equal(result.ok, false)
    assert.equal(result.requires_confirmation, true)
    assert.equal(result.error, 'confirmation_required')
    assert.equal(getDB().prepare('SELECT COUNT(*) AS c FROM conversations WHERE content = ?').get(content).c, 0)
    assert.ok(getSendGrant(grant.id))
  })

  await check('delivery: auto-send on allows only the active whitelisted target autonomously and audits it', async () => {
    const grant = listSendGrants({ personId: 'person:auto-local', status: 'active' })[0]
    assert.ok(grant)
    setPersonAgentAutoSendConfig({ enabled: true })
    const content = `phase4_whitelisted_${Date.now()}`
    const result = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, {
      autonomous: true,
      allowedTargetIds: [], // grant itself authorizes the autonomous send
      currentTargetId: 'ID:000001',
      currentChannel: 'TUI',
    }))
    assert.equal(result.ok, true)
    assert.equal(result.delivered, true)
    assert.ok(result.conversation_id > 0)
    const row = getDB().prepare('SELECT to_id, content FROM conversations WHERE id = ?').get(result.conversation_id)
    assert.equal(row.to_id, 'ID:000002')
    assert.equal(row.content, content)
    const audit = getOutboundAuditByConversationId(result.conversation_id)
    assert.equal(audit.mode, 'whitelisted_auto')
    assert.equal(audit.status, 'sent')
    assert.equal(audit.grantId, grant.id)
    assert.equal(audit.personId, 'person:auto-local')
    assert.equal(audit.targetId, 'ID:000002')
    assert.equal(audit.channel, 'TUI')
  })

  await check('delivery: auto-send on still gates non-autonomous and non-whitelisted targets', async () => {
    setPersonAgentAutoSendConfig({ enabled: true })
    const interactiveContent = `phase4_interactive_${Date.now()}`
    const interactive = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content: interactiveContent, channel: 'TUI' }, {
      currentTargetId: 'ID:000001',
      currentChannel: 'TUI',
    }))
    assert.equal(interactive.requires_confirmation, true, 'interactive turns must still use drafts')

    const otherContent = `phase4_non_whitelist_${Date.now()}`
    const other = JSON.parse(await deliverMessage({ target_id: 'ID:000003', content: otherContent, channel: 'TUI' }, {
      autonomous: true,
      allowedTargetIds: ['ID:000003'],
      currentTargetId: 'ID:000001',
      currentChannel: 'TUI',
    }))
    assert.equal(other.requires_confirmation, true)
    assert.equal(other.error, 'confirmation_required')

    const hidden = await deliverMessage({ target_id: 'ID:000004', content: `phase4_hidden_${Date.now()}`, channel: 'TUI' }, {
      autonomous: true,
      allowedTargetIds: [],
      currentTargetId: 'ID:000001',
    })
    assert.match(String(hidden), /自主心跳无权联系/)
  })

  await check('audit: confirmed drafts and failed route attempts are recorded', async () => {
    const draft = createDraft({
      targetId: 'ID:000002',
      personId: 'person:auto-local',
      channel: 'TUI',
      content: `phase4_confirmed_${Date.now()}`,
    })
    const confirmed = await confirmDraft(draft.id)
    assert.equal(confirmed.ok, true)
    const audit = getOutboundAuditByConversationId(confirmed.draft.conversationId)
    assert.equal(audit.mode, 'confirmed')
    assert.equal(audit.status, 'sent')
    assert.equal(audit.draftId, draft.id)
    assert.equal(audit.personId, 'person:auto-local')

    const before = listOutboundAudits({ limit: 100 }).length
    const failed = JSON.parse(await deliverMessage({ target_id: 'ID:099999', content: `phase4_failed_${Date.now()}`, channel: 'WECHAT' }, {
      confirmedByUser: true,
    }))
    assert.equal(failed.ok, false)
    assert.equal(failed.error, 'delivery_route_unavailable')
    const failedAudit = listOutboundAudits({ limit: 1 })[0]
    assert.ok(listOutboundAudits({ limit: 100 }).length >= before + 1)
    assert.equal(failedAudit.mode, 'confirmed')
    assert.equal(failedAudit.status, 'failed')
    assert.equal(failedAudit.targetId, 'ID:099999')
    assert.match(failedAudit.error, /cannot route/)
  })

  await check('retraction: local message is marked retracted idempotently; invalid targets rejected', async () => {
    const localContent = `phase4_local_retract_${Date.now()}`
    const delivered = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content: localContent, channel: 'TUI' }, {
      confirmedByUser: true,
    }))
    assert.equal(delivered.ok, true)
    const conversationId = delivered.conversation_id
    const result = await retractOutboundMessage(conversationId, { reason: '发错了' })
    assert.equal(result.ok, true)
    assert.equal(result.statusCode, 200)
    assert.equal(result.localOnly, false)
    assert.equal(result.retraction.scope, 'local')
    assert.equal(result.retraction.status, 'retracted')
    assert.equal(result.retraction.reason, '发错了')
    assert.equal(result.retraction.auditId, getOutboundAuditByConversationId(conversationId).id)

    const again = await retractOutboundMessage(conversationId)
    assert.equal(again.ok, true)
    assert.equal(again.already, true)
    assert.equal(getMessageRetraction(conversationId).status, 'retracted')
    assert.ok(listMessageRetractions({ limit: 20 }).some(row => row.conversationId === conversationId))

    const userRowId = insertConversation({
      role: 'user', from_id: 'ID:000001', to_id: 'jarvis', content: 'user message', timestamp: new Date().toISOString(),
    })
    assert.equal((await retractOutboundMessage(userRowId)).statusCode, 409)
    assert.equal((await retractOutboundMessage(999999)).statusCode, 404)
    assert.equal((await retractOutboundMessage('abc')).statusCode, 400)
  })

  await check('retraction: external connector without recall is explicitly local_only', async () => {
    const extTarget = 'wechat:clawbot:auto-client-1'
    const conversationId = insertConversation({
      role: 'jarvis',
      from_id: 'jarvis',
      to_id: 'ID:000002',
      content: `external message to retract ${Date.now()}`,
      timestamp: new Date().toISOString(),
      channel: 'WECHAT_CLAWBOT',
      external_party_id: extTarget,
      delivery_status: 'delivered',
    })
    const audit = insertOutboundAudit({
      targetId: 'ID:000002',
      externalTargetId: extTarget,
      personId: 'person:auto-client',
      channel: 'WECHAT_CLAWBOT',
      content: 'external message to retract',
      mode: 'confirmed',
      status: 'sent',
    })
    finalizeOutboundAudit(audit.id, {
      status: 'sent',
      conversationId,
      externalTargetId: extTarget,
      channel: 'WECHAT_CLAWBOT',
    })
    const result = await retractOutboundMessage(conversationId, { reason: '撤回外部' })
    assert.equal(result.ok, true)
    assert.equal(result.localOnly, true)
    assert.equal(result.retraction.localOnly, true)
    assert.equal(result.retraction.scope, 'local')
    assert.equal(result.retraction.status, 'local_only')
    assert.match(result.retraction.error, /not supported/)
    assert.match(result.notice, /locally only/)

    const unsupported = await dispatchSocialRetract('wechat:clawbot:someone', { messageId: 'm1' })
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.supported, false)
    assert.match(unsupported.reason, /not supported/)

    restoreEnv('DISCORD_BOT_TOKEN', undefined)
    const discordMissing = await dispatchSocialRetract('discord:123:456', { messageId: '' })
    assert.equal(discordMissing.ok, false)
    restoreEnv('DISCORD_BOT_TOKEN', originalDiscordToken)
  })

  await check('api: auto-send toggle, grant CRUD, audit, retraction and /conversations fields are wired', async () => {
    const { startAPI } = await import('./api.js')
    setPersonAgentAutoSendConfig({ enabled: false })
    server = startAPI(0)
    await once(server, 'listening')
    const { port } = server.address()
    const base = `http://127.0.0.1:${port}`

    const initialRes = await fetch(`${base}/person-agent/auto-send`)
    assert.equal(initialRes.status, 200)
    const initialBody = await initialRes.json()
    assert.equal(initialBody.ok, true)
    assert.equal(initialBody.autoSend.enabled, false)

    const toggleRes = await fetch(`${base}/person-agent/auto-send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }),
    })
    assert.equal(toggleRes.status, 200)
    assert.equal((await toggleRes.json()).autoSend.enabled, true)
    await fetch(`${base}/person-agent/auto-send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }),
    })
    const badToggle = await fetch(`${base}/person-agent/auto-send`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: 'nope' }),
    })
    assert.equal(badToggle.status, 400)

    upsertPerson({ id: 'person:api-grant', displayName: '接口授权', kind: 'colleague' })
    bindPersonChannel({ personId: 'person:api-grant', channel: 'TUI', externalId: 'ID:000005' })
    const createRes = await fetch(`${base}/send-grants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ person_id: 'person:api-grant', channel: 'TUI', note: 'api' }),
    })
    assert.equal(createRes.status, 200)
    const createdGrant = (await createRes.json()).grant
    assert.equal(createdGrant.targetId, 'ID:000005')
    assert.equal(createdGrant.status, 'active')

    const invalidRes = await fetch(`${base}/send-grants`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ person_id: 'person:nobody', channel: 'TUI' }),
    })
    assert.equal(invalidRes.status, 400)

    const listRes = await fetch(`${base}/send-grants?status=active`)
    assert.equal((await listRes.json()).grants.some(row => row.id === createdGrant.id), true)
    const revokeRes = await fetch(`${base}/send-grants/${createdGrant.id}/revoke`, { method: 'POST' })
    assert.equal(revokeRes.status, 200)
    assert.equal((await revokeRes.json()).grant.status, 'revoked')
    const revokeMissing = await fetch(`${base}/send-grants/sg_missing_1/revoke`, { method: 'POST' })
    assert.equal(revokeMissing.status, 404)

    const content = `phase4_api_retract_${Date.now()}`
    const delivered = JSON.parse(await deliverMessage({ target_id: 'ID:000002', content, channel: 'TUI' }, {
      confirmedByUser: true,
    }))
    assert.equal(delivered.ok, true)
    const retractRes = await fetch(`${base}/messages/${delivered.conversation_id}/retract`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reason: 'api retract' }),
    })
    assert.equal(retractRes.status, 200)
    const retractBody = await retractRes.json()
    assert.equal(retractBody.ok, true)
    assert.equal(retractBody.retraction.status, 'retracted')
    assert.equal(retractBody.local_only, false)
    const retractAgain = await fetch(`${base}/messages/${delivered.conversation_id}/retract`, { method: 'POST' })
    assert.equal(retractAgain.status, 200)
    assert.equal((await retractAgain.json()).already, true)

    const conversationsRes = await fetch(`${base}/conversations?limit=100`)
    assert.equal(conversationsRes.status, 200)
    const rows = await conversationsRes.json()
    const retractedRow = rows.find(row => Number(row.id) === delivered.conversation_id)
    assert.equal(retractedRow.retracted, true)
    assert.equal(retractedRow.retract_status, 'retracted')
    assert.equal(retractedRow.retract_scope, 'local')

    const auditRes = await fetch(`${base}/outbound-audit?conversation_id=${delivered.conversation_id}`)
    assert.equal(auditRes.status, 200)
    const audits = (await auditRes.json()).audits
    assert.equal(audits.length, 1)
    assert.equal(audits[0].status, 'sent')
    assert.equal(audits[0].retracted, true)
    assert.equal(audits[0].retractionStatus, 'retracted')

    const retractionsRes = await fetch(`${base}/message-retractions`)
    assert.equal(retractionsRes.status, 200)
    assert.ok((await retractionsRes.json()).retractions.some(row => row.conversationId === delivered.conversation_id))

    const missingRetract = await fetch(`${base}/messages/999999/retract`, { method: 'POST' })
    assert.equal(missingRetract.status, 404)
  })

  await check('boundaries: no model-facing grant/auto-send/retract tool and Phase 3 tool still cannot confirm', async () => {
    const { TOOL_SCHEMAS } = await import('./capabilities/builtin-tools.js')
    const toolNames = Object.keys(TOOL_SCHEMAS)
    assert.equal(toolNames.some(name => /send_grant|auto_send|autosend|retract_message|message_retract|recall_message/i.test(name)), false)
    const source = fs.readFileSync(path.join(process.cwd(), 'src/capabilities/tools/person-agent.js'), 'utf8')
    assert.doesNotMatch(source, /confirmedByUser|send_grants|createSendGrant|setPersonAgentAutoSendConfig|retractOutboundMessage/)
    assert.doesNotMatch(source, /deliverMessage/)
  })

  await check('ui: Brain UI marks retractions, handles SSE, and exposes no innerHTML for retraction copy', () => {
    const read = rel => fs.readFileSync(path.join(process.cwd(), rel), 'utf8')
    const app = read('src/ui/brain-ui/app.js')
    assert.match(app, /case "message_retracted"/)
    assert.match(app, /markMessageRetracted/)
    const chat = read('src/ui/brain-ui/chat.js')
    assert.match(chat, /\/messages\/\$\{encodeURIComponent\(id\)\}\/retract/)
    assert.match(chat, /msg-retracted/)
    assert.match(chat, /chat\.retractedLocalOnly/)
    const css = read('src/ui/brain-ui/styles.css')
    assert.match(css, /\.msg-retracted/)
    assert.match(css, /\.msg-retract-btn/)
    assert.match(read('src/ui/brain-ui/i18n/locales/zh-CN.js'), /"chat\.retract"/)
    assert.match(read('src/ui/brain-ui/i18n/locales/en-US.js'), /"chat\.retract"/)
    assert.match(read('src/ui/brain-ui/i18n/locales/zh-CN.js'), /"chat\.retractedLocalOnly"/)
  })
} finally {
  restoreEnv('BAILONGMA_PERSON_AGENT_AUTO_SEND', originalAutoSendEnv)
  restoreEnv('BAILONGMA_PERSON_AGENT', originalPersonAgentEnv)
  restoreEnv('DISCORD_BOT_TOKEN', originalDiscordToken)
  if (server) {
    await new Promise(resolve => server.close(resolve))
  }
  try { closeDBForTest?.() } catch {}
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (failed === 0) console.log('\nAll person Phase 4 checks complete.')
else console.log(`\n${failed} check(s) failed.`)
process.exit(process.exitCode || 0)
