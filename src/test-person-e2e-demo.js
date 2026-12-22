// Person Agent — 端到端真实链路验证（隔离 user dir，不触碰真实数据库）
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron src/test-person-e2e-demo.js

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blm-person-e2e-'))
process.env.BAILONGMA_USER_DIR = tmp
process.env.BAILONGMA_RESOURCES_DIR = process.cwd()
process.env.BAILONGMA_HOST = '127.0.0.1'
delete process.env.BAILONGMA_PERSON_AGENT
delete process.env.BAILONGMA_PERSON_AGENT_AUTO_SEND

const b = (s) => `\u001b[1m${s}\u001b[0m`
const dim = (s) => `\u001b[2m${s}\u001b[0m`
const grn = (s) => `\u001b[32m${s}\u001b[0m`
const ylw = (s) => `\u001b[33m${s}\u001b[0m`
const red = (s) => `\u001b[31m${s}\u001b[0m`

function step(n, title) {
  console.log(`\n${b(`── 步骤 ${n} ──`)} ${b(title)}`)
}
function out(label, value) {
  console.log(`${dim(label.padEnd(16))} ${value}`)
}

const { executeTool } = await import('./capabilities/executor.js')
const dbMod = await import('./db.js')
const { loadPersonAgentDigest } = await import('./person-agent/cadence.js')
const { confirmDraft } = await import('./person-agent/drafts.js')
const { deliverMessage } = await import('./runtime/delivery.js')
const { retractOutboundMessage } = await import('./person-agent/retraction.js')
const { closeDBForTest, getDB } = dbMod

try {
  // ── 1. 建档 ────────────────────────────────────────────────
  step(1, 'manage_person（建关系档案）')
  const r1 = await executeTool('manage_person', {
    action: 'upsert',
    person_id: 'person:zhang',
    display_name: '张经理',
    kind: 'client',
    relationship: '主要客户，只看季度报表',
    cadence_days: 7,
    notes: '杭州，周一最忙',
  }, {})
  out('结果', String(r1).slice(0, 240))

  const r2 = await executeTool('manage_person', {
    action: 'upsert',
    person_id: 'person:mom',
    display_name: '妈妈',
    kind: 'family',
    relationship: '母亲，住杭州',
    cadence_days: 3,
  }, {})
  out('第二个', String(r2).slice(0, 240))

  // ── 2. 绑渠道 ──────────────────────────────────────────────
  step(2, 'manage_person bind_channel（把 TUI 身份挂上去，安全目标）')
  const r3 = await executeTool('manage_person', {
    action: 'bind_channel',
    person_id: 'person:zhang',
    channel: 'TUI',
    external_id: 'ID:000002',
    channel_label: '终端',
  }, {})
  out('结果', String(r3).slice(0, 240))

  // ── 3. 记录承诺 ────────────────────────────────────────────
  step(3, 'log_commitment（记一个明天到期的承诺）')
  const due = new Date(Date.now() + 24 * 3600 * 1000).toISOString()
  const r4 = await executeTool('log_commitment', {
    action: 'log',
    person_id: 'person:zhang',
    text: '把接口文档发给他',
    due_at: due,
    channel: 'TUI',
  }, {})
  out('结果', String(r4).slice(0, 300))
  out('截止时间', due)

  // ── 4. 看关系摘要 ──────────────────────────────────────────
  step(4, 'cadence 摘要（心跳轮注入提示词的内容）')
  const digest = loadPersonAgentDigest()
  const digestText = JSON.stringify(digest, null, 2)
  console.log(dim(digestText.slice(0, 900)))

  // ── 5. 建草稿（关键：能建，但不会发）──────────────────────
  step(5, 'draft_message create（只落本地，不发）')
  const r5 = await executeTool('draft_message', {
    action: 'create',
    person_id: 'person:zhang',
    content: '张经理，接口文档整理好了，明天发您。',
  }, {})
  out('结果', String(r5).slice(0, 400))

  const drafts = dbMod.listMessageDrafts({ status: 'pending', limit: 10 })
  out('草稿表', `${drafts.length} 行, status=${drafts[0]?.status}, target=${drafts[0]?.targetId}, channel=${drafts[0]?.channel}`)
  const convBefore = getDB().prepare('SELECT COUNT(*) c FROM conversations').get().c
  out('会话表', `${convBefore} 行 ${grn('（草稿没有写会话，符合预期）')}`)

  // ── 6. 模型直接发跨会话 → 应该被门拦住 ────────────────────
  step(6, 'send_message 直接发给张经理（不是当前会话对象）')
  const blocked = await deliverMessage({
    target_id: 'ID:000002',
    content: '这条应该被拦下来',
    channel: 'TUI',
  }, { currentTargetId: 'ID:000001' })
  const blockedObj = typeof blocked === 'string' ? JSON.parse(blocked) : blocked
  out('是否发出', blockedObj.delivered === false ? grn('没有发出 ✓') : red('发出去了 ✗'))
  out('错误码', ylw(blockedObj.error))
  out('reason', dim(String(blockedObj.reason).slice(0, 150)))

  // ── 7. 用户确认草稿 → 真正投递 ────────────────────────────
  step(7, '用户确认草稿（等价于 Brain UI 点「确认发送」）')
  const confirmed = await confirmDraft(drafts[0].id)
  out('确认结果', confirmed.ok ? grn('成功') : red(`失败: ${confirmed.error}`))
  out('草稿状态', confirmed.draft?.status)
  const convAfter = getDB().prepare('SELECT COUNT(*) c FROM conversations').get().c
  out('会话表', `${convAfter} 行`)

  // ── 8. 审计 ────────────────────────────────────────────────
  step(8, 'outbound_audit（每次过门投递都留痕）')
  const audits = getDB().prepare('SELECT id, target_id, channel, mode, status, grant_id, draft_id FROM outbound_audit').all()
  console.log(dim(JSON.stringify(audits, null, 2)))

  // ── 9. 重复确认同一草稿 → 应该拒绝 ────────────────────────
  step(9, '重复确认同一草稿（防重复发送）')
  const again = await confirmDraft(drafts[0].id)
  out('结果', again.ok ? red('又被发了一次 ✗') : grn(`拒绝 ✓ (${again.statusCode}) ${again.error}`))

  // ── 10. 撤回 ───────────────────────────────────────────────
  step(10, 'retractOutboundMessage（撤回刚发的消息）')
  const convId = confirmed.draft?.conversationId
  out('会话 ID', convId)
  const ret = await retractOutboundMessage(convId, { reason: 'e2e 验证' })
  out('撤回结果', ret.ok ? grn('成功') : ylw(`未完全成功: ${ret.error || ''}`))
  out('scope', ret.retraction?.scope)
  out('localOnly', String(ret.retraction?.localOnly))
  const convStill = getDB().prepare('SELECT COUNT(*) c FROM conversations WHERE id = ?').get(convId).c
  out('原始会话行', convStill === 1 ? grn('仍在（撤回不删记录）✓') : red('被删了 ✗'))

  // ── 11. 最终表状态 ────────────────────────────────────────
  step(11, '各表最终行数')
  for (const t of ['persons', 'person_channels', 'message_drafts', 'send_grants', 'outbound_audit', 'message_retractions']) {
    const c = getDB().prepare(`SELECT COUNT(*) c FROM ${t}`).get().c
    out(t, `${c} 行`)
  }

  console.log(`\n${grn(b('端到端验证完成'))} ${dim('（数据在临时目录：' + tmp + '）')}`)
} catch (error) {
  console.error(red('\n验证失败:'), error?.stack || error)
  process.exitCode = 1
} finally {
  try { closeDBForTest() } catch {}
}
// ── 12. 授权白名单自动发（Phase 4 核心）────────────────────
{
  const { setPersonAgentAutoSendConfig, getPersonAgentAutoSendConfig } = await import('./config.js')
  const grants = await import('./db/repositories/send-grants.js')

  console.log(`\n\u001b[1m── 步骤 12 ──\u001b[0m \u001b[1m授权白名单 + 自动发总开关\u001b[0m`)
  const before = getPersonAgentAutoSendConfig()
  out('总开关(改前)', String(before.enabled))

  // 12a. 开关没开、只建授权 → 自主轮仍应被拦
  const g = grants.createSendGrant({ personId: 'person:zhang', channel: 'TUI', externalId: 'ID:000002' })
  out('新建授权', `${g.id} person=${g.personId} channel=${g.channel} external=${g.externalId}`)

  const blockedAuto = await deliverMessage(
    { target_id: 'ID:000002', content: '自动发测试-开关未开', channel: 'TUI' },
    { autonomous: true, allowedTargetIds: [] }
  )
  const ba = typeof blockedAuto === 'string' ? blockedAuto : JSON.stringify(blockedAuto)
  out('开关未开·自主轮', ba.includes('无权联系') ? grn('被拦 ✓') : red('未被拦 ✗') + ' ' + ba.slice(0, 100))

  // 12b. 打开总开关 → 自主轮应放行并记 whitelisted_auto
  setPersonAgentAutoSendConfig({ enabled: true })
  out('总开关(改后)', String(getPersonAgentAutoSendConfig().enabled))

  const autoOk = await deliverMessage(
    { target_id: 'ID:000002', content: '自动发测试-白名单放行', channel: 'TUI' },
    { autonomous: true, allowedTargetIds: [] }
  )
  const ao = typeof autoOk === 'string' ? JSON.parse(autoOk) : autoOk
  out('开关开启·自主轮', ao.delivered === true ? grn('已放行 ✓') : red('仍被拦 ✗') + ' ' + JSON.stringify(ao).slice(0, 120))

  // 12c. 交互式发送 → 即使白名单存在也必须走确认门
  const interactive = await deliverMessage(
    { target_id: 'ID:000002', content: '交互式测试-应当被拦', channel: 'TUI' },
    { currentTargetId: 'ID:000001' }
  )
  const io = typeof interactive === 'string' ? JSON.parse(interactive) : interactive
  out('交互式·有白名单', io.error === 'confirmation_required' ? grn('仍被确认门拦 ✓') : red('被白名单放行 ✗'))

  const audits = getDB().prepare('SELECT mode, status, grant_id FROM outbound_audit ORDER BY id').all()
  out('审计 mode 序列', audits.map(a => `${a.mode}/${a.status}`).join(', '))

  setPersonAgentAutoSendConfig({ enabled: false })
  out('总开关(已复位)', String(getPersonAgentAutoSendConfig().enabled))
}
