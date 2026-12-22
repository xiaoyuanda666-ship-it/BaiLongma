// Person Agent Phase 3 — draft lifecycle.
//
// `createDraft` only writes a pending row. `confirmDraft` is the only place
// that moves a draft into the existing `deliverMessage` path, and it does so
// with an explicit user-confirmation context. `cancelDraft` closes a pending
// draft without touching the delivery layer.

import {
  insertMessageDraft,
  getMessageDraft,
  listMessageDrafts,
  claimMessageDraftForDelivery,
  resolveMessageDraft,
  cancelMessageDraft,
} from '../db.js'
import { deliverMessage } from '../runtime/delivery.js'
import { emitEvent } from '../runtime/events.js'
import { sanitizeAssistantReplyForDelivery } from '../runtime/markers.js'

function emitDraftUpdated(draft, change) {
  if (!draft) return
  try {
    emitEvent('draft_updated', { change, draft })
  } catch {
    // Event delivery is best-effort; the persisted row is the source of truth.
  }
}

function sanitizeDraftContent(content) {
  return sanitizeAssistantReplyForDelivery(String(content == null ? '' : content)).trim()
}

export function createDraft({ targetId, personId = null, channel = '', content } = {}) {
  const draft = insertMessageDraft({
    targetId,
    personId,
    channel,
    content: sanitizeDraftContent(content),
  })
  emitDraftUpdated(draft, 'created')
  return draft
}

export function listPendingDrafts({ limit = 50 } = {}) {
  return listMessageDrafts({ status: 'pending', limit })
}

function parseDeliveryResult(raw) {
  if (raw && typeof raw === 'object') return raw
  const text = String(raw == null ? '' : raw)
  try {
    return JSON.parse(text)
  } catch {
    return { ok: false, delivered: false, error: 'delivery_failed', reason: text }
  }
}

/**
 * Confirms and delivers one pending draft. Returns `{ ok, statusCode, draft,
 * delivery, error }`; never throws for ordinary validation/race failures.
 */
export async function confirmDraft(id = '') {
  const draftId = String(id || '').trim()
  const existing = getMessageDraft(draftId)
  if (!existing) {
    return { ok: false, statusCode: 404, error: `Unknown draft "${draftId}".`, draft: null }
  }
  if (existing.status !== 'pending' || !claimMessageDraftForDelivery(draftId)) {
    const current = getMessageDraft(draftId)
    return {
      ok: false,
      statusCode: 409,
      error: `Draft ${draftId} is already ${current?.status || existing.status} and cannot be confirmed again.`,
      draft: current,
    }
  }

  let delivery
  try {
    delivery = parseDeliveryResult(await deliverMessage({
      target_id: existing.targetId,
      content: existing.content,
      channel: existing.channel || 'AUTO',
    }, {
      confirmedByUser: true,
      confirmationDraftId: draftId,
      personId: existing.personId || null,
      source: 'draft-confirm',
    }))
  } catch (error) {
    delivery = { ok: false, delivered: false, error: 'delivery_failed', reason: error?.message || String(error) }
  }

  const delivered = delivery?.ok === true && delivery?.delivered === true
  if (delivered) {
    const draft = resolveMessageDraft(draftId, 'sent', {
      conversationId: delivery.conversation_id ?? null,
    })
    emitDraftUpdated(draft, 'sent')
    return { ok: true, statusCode: 200, draft, delivery }
  }

  const reason = String(delivery?.reason || delivery?.error || 'Delivery failed.').slice(0, 1200)
  const draft = resolveMessageDraft(draftId, 'failed', { error: reason })
  emitDraftUpdated(draft, 'failed')
  return { ok: false, statusCode: 502, error: reason, draft, delivery }
}

export function cancelDraft(id = '') {
  const draftId = String(id || '').trim()
  const existing = getMessageDraft(draftId)
  if (!existing) {
    return { ok: false, statusCode: 404, error: `Unknown draft "${draftId}".`, draft: null }
  }
  if (existing.status !== 'pending') {
    return {
      ok: false,
      statusCode: 409,
      error: `Draft ${draftId} is already ${existing.status} and cannot be cancelled.`,
      draft: existing,
    }
  }
  const draft = cancelMessageDraft(draftId)
  if (!draft) {
    const current = getMessageDraft(draftId)
    return {
      ok: false,
      statusCode: 409,
      error: `Draft ${draftId} changed while cancelling.`,
      draft: current,
    }
  }
  emitDraftUpdated(draft, 'cancelled')
  return { ok: true, statusCode: 200, draft }
}
