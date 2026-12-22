// Person Agent Phase 4 — message retractions.
//
// Retraction is recorded separately from conversations/outbound_audit so the
// original message and delivery evidence stay intact. `status='local_only'`
// means the message is hidden/marked locally while the external platform could
// not recall it; the UI surfaces that distinction explicitly.

import { getDB } from '../connection.js'
import { RETRACTION_SCOPES, RETRACTION_STATUSES } from '../person-schema.js'

function normalizeScope(scope, fallback = 'local') {
  if (scope == null || String(scope).trim() === '') return fallback
  const value = String(scope).trim().toLowerCase()
  if (!RETRACTION_SCOPES.includes(value)) {
    throw new Error(`retraction scope must be one of ${RETRACTION_SCOPES.join(', ')}`)
  }
  return value
}

function normalizeStatus(status, fallback = 'retracted') {
  if (status == null || String(status).trim() === '') return fallback
  const value = String(status).trim().toLowerCase()
  if (!RETRACTION_STATUSES.includes(value)) {
    throw new Error(`retraction status must be one of ${RETRACTION_STATUSES.join(', ')}`)
  }
  return value
}

function rowToRetraction(row) {
  if (!row) return null
  return {
    id: Number(row.id),
    conversationId: Number(row.conversation_id),
    auditId: row.audit_id == null ? null : Number(row.audit_id),
    targetId: row.target_id || '',
    channel: row.channel || '',
    scope: row.scope || 'local',
    status: row.status || 'retracted',
    localOnly: (row.status || 'retracted') === 'local_only',
    error: row.error || '',
    reason: row.reason || '',
    requestedBy: row.requested_by || 'user',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function insertMessageRetraction({
  conversationId,
  auditId = null,
  targetId = '',
  channel = '',
  scope = 'local',
  status = 'retracted',
  error = '',
  reason = '',
  requestedBy = 'user',
  at = new Date().toISOString(),
} = {}) {
  const id = Number(conversationId)
  if (!Number.isInteger(id) || id <= 0) throw new Error('conversationId must be a positive integer')
  getDB().prepare(`
    INSERT INTO message_retractions (
      conversation_id, audit_id, target_id, channel, scope, status,
      error, reason, requested_by, created_at, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    auditId ? Number(auditId) : null,
    String(targetId || ''),
    String(channel || ''),
    normalizeScope(scope),
    normalizeStatus(status),
    String(error || '').slice(0, 1200),
    String(reason || '').slice(0, 500),
    String(requestedBy || 'user').slice(0, 80),
    String(at),
    String(at),
  )
  return getMessageRetraction(id)
}

export function getMessageRetraction(conversationId) {
  const id = Number(conversationId)
  if (!Number.isInteger(id) || id <= 0) return null
  return rowToRetraction(getDB().prepare(`
    SELECT * FROM message_retractions WHERE conversation_id = ?
  `).get(id))
}

export function listMessageRetractions({ limit = 100 } = {}) {
  const capped = Math.max(1, Math.min(500, Number(limit) || 100))
  return getDB().prepare(`
    SELECT * FROM message_retractions
    ORDER BY id DESC
    LIMIT ?
  `).all(capped).map(rowToRetraction)
}

export function getMessageRetractionsByConversationIds(conversationIds = []) {
  const ids = (Array.isArray(conversationIds) ? conversationIds : [])
    .map(Number)
    .filter(id => Number.isInteger(id) && id > 0)
  const map = new Map()
  if (!ids.length) return map
  const placeholders = ids.map(() => '?').join(', ')
  const rows = getDB().prepare(`
    SELECT * FROM message_retractions WHERE conversation_id IN (${placeholders})
  `).all(...ids)
  for (const row of rows) {
    const retraction = rowToRetraction(row)
    map.set(retraction.conversationId, retraction)
  }
  return map
}
