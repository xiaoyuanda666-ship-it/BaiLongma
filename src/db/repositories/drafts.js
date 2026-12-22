// Outbound message drafts (Person Agent Phase 3).
//
// A draft is a local record of text the agent wants to send later. Nothing in
// this module calls the delivery layer: rows are created `pending`, claimed for
// delivery by a single atomic update, and resolved only by the runtime module
// that calls `deliverMessage` with an explicit user-confirmation context.

import { getDB } from '../connection.js'
import { normalizeConversationPartyId } from '../utils.js'
import { DRAFT_STATUSES } from '../person-schema.js'
import { normalizeChannel, PUBLIC_CHANNELS } from '../../runtime/channel.js'

const DRAFT_ID_RE = /^dr_[a-z0-9]+_[a-z0-9]+$/i

export function isValidDraftId(id = '') {
  return DRAFT_ID_RE.test(String(id || '').trim())
}

function normalizeDraftChannel(channel) {
  const raw = String(channel == null ? '' : channel).trim()
  if (!raw || raw.toUpperCase() === 'AUTO') return ''
  const normalized = normalizeChannel(raw)
  if (!PUBLIC_CHANNELS.includes(normalized)) {
    throw new Error(`channel must be one of ${PUBLIC_CHANNELS.join(', ')}`)
  }
  return normalized
}

function normalizeDraftStatus(status, fallback = 'pending') {
  if (status == null || String(status).trim() === '') return fallback
  const value = String(status).trim().toLowerCase()
  if (!DRAFT_STATUSES.includes(value)) {
    throw new Error(`draft status must be one of ${DRAFT_STATUSES.join(', ')}`)
  }
  return value
}

function rowToDraft(row) {
  if (!row) return null
  return {
    id: row.id,
    targetId: row.target_id,
    personId: row.person_id || null,
    personName: row.person_name || '',
    channel: row.channel || '',
    content: row.content || '',
    status: row.status || 'pending',
    error: row.error || '',
    conversationId: row.conversation_id == null ? null : Number(row.conversation_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at || null,
  }
}

const DRAFT_SELECT = `
  SELECT d.*, p.display_name AS person_name
  FROM message_drafts d
  LEFT JOIN persons p ON p.id = d.person_id
`

function newDraftId() {
  return `dr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Inserts a pending draft. Does not send or schedule anything.
 */
export function insertMessageDraft({
  id,
  targetId,
  personId = null,
  channel = '',
  content,
  createdAt = new Date().toISOString(),
} = {}) {
  const target = normalizeConversationPartyId(String(targetId || '').trim())
  if (!target) throw new Error('targetId is required')
  const body = String(content == null ? '' : content).trim()
  if (!body) throw new Error('content is required')
  const person = String(personId || '').trim()
  if (person && !getDB().prepare('SELECT 1 AS ok FROM persons WHERE id = ?').get(person)) {
    throw new Error(`unknown person "${person}"`)
  }
  const draftId = String(id || newDraftId()).trim()
  if (!isValidDraftId(draftId)) {
    throw new Error('draft id must look like "dr_<time>_<random>"')
  }
  const channelName = normalizeDraftChannel(channel)
  getDB().prepare(`
    INSERT INTO message_drafts (id, target_id, person_id, channel, content, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
  `).run(draftId, target, person || null, channelName, body, createdAt, createdAt)
  return getMessageDraft(draftId)
}

export function getMessageDraft(id = '') {
  const draftId = String(id || '').trim()
  if (!draftId) return null
  return rowToDraft(getDB().prepare(`${DRAFT_SELECT} WHERE d.id = ?`).get(draftId))
}

export function listMessageDrafts({ status = 'pending', limit = 50 } = {}) {
  const wanted = normalizeDraftStatus(status)
  const capped = Math.max(1, Math.min(200, Number(limit) || 50))
  const rows = getDB().prepare(`
    ${DRAFT_SELECT}
    WHERE d.status = ?
    ORDER BY d.created_at ASC, d.id ASC
    LIMIT ?
  `).all(wanted, capped)
  return rows.map(rowToDraft)
}

/**
 * Atomically moves a pending draft into `sending`. Returns true only for the
 * caller that won the claim, so two confirm clicks cannot both deliver.
 */
export function claimMessageDraftForDelivery(id = '', at = new Date().toISOString()) {
  return getDB().prepare(`
    UPDATE message_drafts
    SET status = 'sending', updated_at = ?
    WHERE id = ? AND status = 'pending'
  `).run(String(at), String(id || '').trim()).changes > 0
}

/**
 * Resolves a claimed draft as `sent` or `failed`. Returns the updated draft.
 */
export function resolveMessageDraft(
  id = '',
  status,
  { error = '', conversationId = null, at = new Date().toISOString() } = {},
) {
  const wanted = normalizeDraftStatus(status, '')
  if (wanted !== 'sent' && wanted !== 'failed') {
    throw new Error('a claimed draft can only be resolved as sent or failed')
  }
  const draftId = String(id || '').trim()
  getDB().prepare(`
    UPDATE message_drafts
    SET status = ?, error = ?, conversation_id = ?, resolved_at = ?, updated_at = ?
    WHERE id = ? AND status = 'sending'
  `).run(wanted, String(error || '').slice(0, 1200), conversationId ?? null, String(at), String(at), draftId)
  return getMessageDraft(draftId)
}

/**
 * Cancels a pending draft. A draft already claimed for sending is not touched.
 */
export function cancelMessageDraft(id = '', at = new Date().toISOString()) {
  const draftId = String(id || '').trim()
  const changed = getDB().prepare(`
    UPDATE message_drafts
    SET status = 'cancelled', resolved_at = ?, updated_at = ?
    WHERE id = ? AND status = 'pending'
  `).run(String(at), String(at), draftId).changes > 0
  return changed ? getMessageDraft(draftId) : null
}
