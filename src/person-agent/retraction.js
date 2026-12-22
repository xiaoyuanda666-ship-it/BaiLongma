// Person Agent Phase 4 — local retraction with best-effort external recall.
//
// A retraction never deletes the conversation row or its delivery audit. It
// writes a `message_retractions` record and emits `message_retracted` so the
// Brain UI can hide/mark the bubble. If the external platform connector cannot
// recall the message, the result is explicitly marked `local_only`.

import {
  getDB,
  getMessageRetraction,
  getOutboundAuditByConversationId,
  insertMessageRetraction,
} from '../db.js'
import { dispatchSocialRetract } from '../social/dispatch.js'
import { emitEvent } from '../runtime/events.js'

function parseConversationId(value) {
  const raw = String(value ?? '').trim()
  if (!/^[1-9]\d*$/.test(raw)) return null
  return Number(raw)
}

function emitMessageRetracted(retraction) {
  if (!retraction) return
  try {
    emitEvent('message_retracted', {
      conversation_id: retraction.conversationId,
      conversationId: retraction.conversationId,
      target_id: retraction.targetId,
      channel: retraction.channel,
      scope: retraction.scope,
      status: retraction.status,
      local_only: retraction.localOnly,
      localOnly: retraction.localOnly,
      error: retraction.error,
      reason: retraction.reason,
      retracted_at: retraction.createdAt,
    })
  } catch {
    // The persisted retraction row is the source of truth.
  }
}

export async function retractOutboundMessage(conversationId, {
  reason = '',
  requestedBy = 'user',
} = {}) {
  const id = parseConversationId(conversationId)
  if (!id) {
    return { ok: false, statusCode: 400, error: 'conversation id must be a positive integer', retraction: null }
  }

  const existing = getMessageRetraction(id)
  if (existing) {
    return {
      ok: true,
      statusCode: 200,
      already: true,
      retraction: existing,
      localOnly: existing.localOnly,
    }
  }

  const row = getDB().prepare(`
    SELECT id, role, from_id, to_id, channel, external_party_id, content, delivery_status
    FROM conversations
    WHERE id = ?
  `).get(id)
  if (!row) {
    return { ok: false, statusCode: 404, error: `Unknown message "${id}".`, retraction: null }
  }
  if (row.role !== 'jarvis' || row.from_id !== 'jarvis') {
    return { ok: false, statusCode: 409, error: 'Only outbound jarvis messages can be retracted.', retraction: null }
  }

  const audit = getOutboundAuditByConversationId(id)
  const targetId = String(row.to_id || audit?.targetId || '')
  const channel = String(audit?.channel || row.channel || '')
  const externalTargetId = String(audit?.externalTargetId || row.external_party_id || '').trim()

  let scope = 'local'
  let status = 'retracted'
  let error = ''

  if (externalTargetId) {
    try {
      const result = await dispatchSocialRetract(externalTargetId, {
        messageId: audit?.externalMessageId || '',
      })
      if (result?.ok === true) {
        scope = 'external'
        status = 'retracted'
      } else {
        scope = 'local'
        status = 'local_only'
        error = String(result?.reason || result?.error || 'external platform did not recall the message').slice(0, 1200)
      }
    } catch (err) {
      scope = 'local'
      status = 'local_only'
      error = `external recall failed: ${err?.message || String(err)}`.slice(0, 1200)
    }
  }

  let retraction
  try {
    retraction = insertMessageRetraction({
      conversationId: id,
      auditId: audit?.id || null,
      targetId,
      channel,
      scope,
      status,
      error,
      reason: String(reason || '').slice(0, 500),
      requestedBy,
    })
  } catch (err) {
    const raced = getMessageRetraction(id)
    if (raced) {
      return { ok: true, statusCode: 200, already: true, retraction: raced, localOnly: raced.localOnly }
    }
    throw err
  }

  emitMessageRetracted(retraction)
  return {
    ok: true,
    statusCode: 200,
    already: false,
    retraction,
    localOnly: retraction.localOnly,
    ...(retraction.localOnly
      ? { notice: 'External platform recall was unavailable or failed; the message has been hidden/marked locally only.', error }
      : {}),
  }
}
