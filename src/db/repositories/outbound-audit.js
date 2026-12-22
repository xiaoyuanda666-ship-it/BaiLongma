// Person Agent Phase 4 — outbound delivery audit trail.
//
// One row is inserted after a delivery clears the confirmation/whitelist gates
// and updated with the terminal outcome (sent, failed, skipped). The audit is
// best-effort for delivery correctness: a logging failure must not turn a
// delivered message into an error, so callers guard these calls.

import { getDB } from '../connection.js'
import { AUDIT_MODES, AUDIT_STATUSES } from '../person-schema.js'

function normalizeMode(mode, fallback = 'interactive') {
  if (mode == null || String(mode).trim() === '') return fallback
  const value = String(mode).trim().toLowerCase()
  if (!AUDIT_MODES.includes(value)) {
    throw new Error(`audit mode must be one of ${AUDIT_MODES.join(', ')}`)
  }
  return value
}

function normalizeAuditStatus(status, fallback = 'pending') {
  if (status == null || String(status).trim() === '') return fallback
  const value = String(status).trim().toLowerCase()
  if (!AUDIT_STATUSES.includes(value)) {
    throw new Error(`audit status must be one of ${AUDIT_STATUSES.join(', ')}`)
  }
  return value
}

function rowToAudit(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    conversationId: row.conversation_id == null ? null : Number(row.conversation_id),
    targetId: row.target_id || '',
    externalTargetId: row.external_target_id || '',
    personId: row.person_id || null,
    channel: row.channel || '',
    content: row.content || '',
    mode: row.mode || 'interactive',
    grantId: row.grant_id || null,
    draftId: row.draft_id || null,
    status: row.status || 'pending',
    error: row.error || '',
    externalMessageId: row.external_message_id || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    retracted: row.retraction_id != null,
    retractionStatus: row.retraction_status || '',
    retractionScope: row.retraction_scope || '',
  }
}

const AUDIT_SELECT = `
  SELECT a.*, r.id AS retraction_id, r.status AS retraction_status, r.scope AS retraction_scope
  FROM outbound_audit a
  LEFT JOIN message_retractions r ON r.conversation_id = a.conversation_id
`

export function insertOutboundAudit({
  targetId,
  externalTargetId = '',
  personId = null,
  channel = '',
  content = '',
  mode = 'interactive',
  grantId = null,
  draftId = null,
  status = 'pending',
  createdAt = new Date().toISOString(),
} = {}) {
  const target = String(targetId || '').trim()
  if (!target) throw new Error('targetId is required')
  const info = getDB().prepare(`
    INSERT INTO outbound_audit (
      target_id, external_target_id, person_id, channel, content,
      mode, grant_id, draft_id, status, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    target,
    String(externalTargetId || ''),
    personId ? String(personId) : null,
    String(channel || ''),
    String(content || '').slice(0, 8000),
    normalizeMode(mode),
    grantId ? String(grantId) : null,
    draftId ? String(draftId) : null,
    normalizeAuditStatus(status),
    String(createdAt),
    String(createdAt),
  )
  return getOutboundAudit(Number(info.lastInsertRowid))
}

export function getOutboundAudit(id) {
  const auditId = Number(id)
  if (!Number.isInteger(auditId) || auditId <= 0) return null
  return rowToAudit(getDB().prepare(`${AUDIT_SELECT} WHERE a.id = ?`).get(auditId))
}

export function getOutboundAuditByConversationId(conversationId) {
  const id = Number(conversationId)
  if (!Number.isInteger(id) || id <= 0) return null
  return rowToAudit(getDB().prepare(`${AUDIT_SELECT} WHERE a.conversation_id = ? ORDER BY a.id DESC LIMIT 1`).get(id))
}

export function finalizeOutboundAudit(id, {
  status,
  conversationId = null,
  externalTargetId = '',
  externalMessageId = '',
  channel = '',
  error = '',
  at = new Date().toISOString(),
} = {}) {
  const auditId = Number(id)
  if (!Number.isInteger(auditId) || auditId <= 0) return null
  const nextStatus = normalizeAuditStatus(status, '')
  if (!nextStatus || nextStatus === 'pending') {
    throw new Error('finalizeOutboundAudit requires sent, failed, or skipped')
  }
  const current = getDB().prepare('SELECT * FROM outbound_audit WHERE id = ?').get(auditId)
  if (!current) return null
  getDB().prepare(`
    UPDATE outbound_audit
    SET status = ?,
        conversation_id = ?,
        external_target_id = ?,
        external_message_id = ?,
        channel = ?,
        error = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    nextStatus,
    conversationId == null ? current.conversation_id : conversationId,
    externalTargetId ? String(externalTargetId) : current.external_target_id,
    externalMessageId ? String(externalMessageId).slice(0, 500) : current.external_message_id,
    channel ? String(channel) : current.channel,
    String(error || '').slice(0, 1200),
    String(at),
    auditId,
  )
  return getOutboundAudit(auditId)
}

export function listOutboundAudits({
  limit = 100,
  conversationId = null,
  targetId = null,
  mode = null,
  status = null,
} = {}) {
  const clauses = []
  const params = []
  if (conversationId != null && Number.isInteger(Number(conversationId))) {
    clauses.push('a.conversation_id = ?')
    params.push(Number(conversationId))
  }
  if (targetId) {
    clauses.push('a.target_id = ?')
    params.push(String(targetId).trim())
  }
  if (mode) {
    clauses.push('a.mode = ?')
    params.push(normalizeMode(mode))
  }
  if (status) {
    clauses.push('a.status = ?')
    params.push(normalizeAuditStatus(status))
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const capped = Math.max(1, Math.min(500, Number(limit) || 100))
  return getDB().prepare(`
    ${AUDIT_SELECT}
    ${where}
    ORDER BY a.id DESC
    LIMIT ?
  `).all(...params, capped).map(rowToAudit)
}
