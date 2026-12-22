// Person Agent Phase 4 — explicit send grants (person + channel).
//
// A grant is created only through an explicit user action and is honored only
// for autonomous turns while the global auto-send switch is on. At delivery
// time the grant must still match an active person and the underlying
// person_channels binding; a rebound or archived person silently loses the
// grant's effect without deleting the audit history.

import { getDB } from '../connection.js'
import { normalizeChannel, PUBLIC_CHANNELS } from '../../runtime/channel.js'
import { GRANT_STATUSES } from '../person-schema.js'

const GRANT_ID_RE = /^sg_[a-z0-9]+_[a-z0-9]+$/i

export function isValidSendGrantId(id = '') {
  return GRANT_ID_RE.test(String(id || '').trim())
}

function newGrantId() {
  return `sg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function normalizeGrantChannel(channel) {
  const raw = String(channel == null ? '' : channel).trim()
  if (!raw) throw new Error('channel is required')
  const normalized = normalizeChannel(raw)
  if (normalized === 'AUTO' || !PUBLIC_CHANNELS.includes(normalized)) {
    throw new Error(`channel must be one of ${PUBLIC_CHANNELS.filter(value => value !== 'AUTO').join(', ')}`)
  }
  return normalized
}

function normalizeGrantStatus(status, fallback = 'active') {
  if (status == null || String(status).trim() === '') return fallback
  const value = String(status).trim().toLowerCase()
  if (!GRANT_STATUSES.includes(value)) {
    throw new Error(`grant status must be one of ${GRANT_STATUSES.join(', ')}`)
  }
  return value
}

function rowToGrant(row) {
  if (!row) return null
  return {
    id: row.id,
    personId: row.person_id,
    personName: row.person_name || '',
    personStatus: row.person_status || '',
    channel: row.channel,
    targetId: row.target_id,
    note: row.note || '',
    status: row.status || 'active',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revokedAt: row.revoked_at || null,
  }
}

const GRANT_SELECT = `
  SELECT g.*, p.display_name AS person_name, p.status AS person_status
  FROM send_grants g
  JOIN persons p ON p.id = g.person_id
`

/**
 * Creates an explicit active grant for a person's channel binding. Repeating
 * the same active grant is idempotent and returns the existing row.
 */
export function createSendGrant({
  id,
  personId,
  channel,
  externalId = '',
  note = '',
  createdAt = new Date().toISOString(),
} = {}) {
  const person = String(personId || '').trim()
  if (!person) throw new Error('personId is required')
  const channelName = normalizeGrantChannel(channel)
  const db = getDB()
  const personRow = db.prepare('SELECT id, status FROM persons WHERE id = ?').get(person)
  if (!personRow) throw new Error(`unknown person "${person}"`)
  if (personRow.status !== 'active') {
    throw new Error(`person "${person}" is ${personRow.status}; only active people can be granted auto-send`)
  }

  const bindings = db.prepare(`
    SELECT external_id FROM person_channels
    WHERE person_id = ? AND channel = ?
    ORDER BY external_id ASC
  `).all(person, channelName)
  const requestedTarget = String(externalId || '').trim()
  let targetId = requestedTarget
  if (targetId) {
    if (!bindings.some(row => row.external_id === targetId)) {
      throw new Error(`person "${person}" has no ${channelName} binding for "${targetId}"`)
    }
  } else if (bindings.length === 1) {
    targetId = bindings[0].external_id
  } else if (bindings.length === 0) {
    throw new Error(`person "${person}" has no ${channelName} channel binding`)
  } else {
    throw new Error(`person "${person}" has multiple ${channelName} bindings; specify external_id`)
  }

  const existing = db.prepare(`
    SELECT id FROM send_grants
    WHERE person_id = ? AND channel = ? AND target_id = ? AND status = 'active'
  `).get(person, channelName, targetId)
  if (existing) return getSendGrant(existing.id)

  const grantId = String(id || newGrantId()).trim()
  if (!isValidSendGrantId(grantId)) {
    throw new Error('grant id must look like "sg_<time>_<random>"')
  }
  db.prepare(`
    INSERT INTO send_grants (id, person_id, channel, target_id, note, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'active', ?, ?)
  `).run(grantId, person, channelName, targetId, String(note || '').slice(0, 500), String(createdAt), String(createdAt))
  return getSendGrant(grantId)
}

export function getSendGrant(id = '') {
  const grantId = String(id || '').trim()
  if (!grantId) return null
  return rowToGrant(getDB().prepare(`${GRANT_SELECT} WHERE g.id = ?`).get(grantId))
}

export function listSendGrants({ personId = null, status = null, limit = 100 } = {}) {
  const clauses = []
  const params = []
  if (personId) {
    clauses.push('g.person_id = ?')
    params.push(String(personId).trim())
  }
  if (status != null && String(status).trim() !== '') {
    clauses.push('g.status = ?')
    params.push(normalizeGrantStatus(status))
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const capped = Math.max(1, Math.min(500, Number(limit) || 100))
  const rows = getDB().prepare(`
    ${GRANT_SELECT}
    ${where}
    ORDER BY CASE g.status WHEN 'active' THEN 0 ELSE 1 END, g.created_at DESC, g.id DESC
    LIMIT ?
  `).all(...params, capped)
  return rows.map(rowToGrant)
}

/** Soft-revokes a grant. Unknown ids return null; repeated revokes are idempotent. */
export function revokeSendGrant(id = '', at = new Date().toISOString()) {
  const grantId = String(id || '').trim()
  const existing = getSendGrant(grantId)
  if (!existing) return null
  if (existing.status !== 'revoked') {
    getDB().prepare(`
      UPDATE send_grants
      SET status = 'revoked', revoked_at = ?, updated_at = ?
      WHERE id = ? AND status = 'active'
    `).run(String(at), String(at), grantId)
  }
  return getSendGrant(grantId)
}

/**
 * Finds an active grant that still matches a live binding for a delivery
 * target. `targetIds` may contain the canonical recipient id and the resolved
 * external target id. `channel` must be a public channel (AUTO/empty matches
 * any channel, but callers should resolve the effective channel first).
 */
export function findActiveSendGrantForDelivery({ targetIds = [], channel = '' } = {}) {
  const ids = [...new Set(
    (Array.isArray(targetIds) ? targetIds : [targetIds])
      .map(value => String(value || '').trim())
      .filter(Boolean)
  )]
  if (!ids.length) return null
  const rawChannel = String(channel || '').trim()
  let channelName = ''
  if (rawChannel && rawChannel.toUpperCase() !== 'AUTO') {
    try {
      channelName = normalizeGrantChannel(rawChannel)
    } catch {
      return null
    }
  }
  const placeholders = ids.map(() => '?').join(', ')
  const row = getDB().prepare(`
    ${GRANT_SELECT}
    WHERE g.status = 'active'
      AND p.status = 'active'
      AND g.target_id IN (${placeholders})
      AND (? = '' OR g.channel = ?)
      AND EXISTS (
        SELECT 1 FROM person_channels c
        WHERE c.person_id = g.person_id
          AND c.channel = g.channel
          AND c.external_id = g.target_id
      )
    ORDER BY g.created_at ASC, g.id ASC
    LIMIT 1
  `).get(...ids, channelName, channelName)
  return rowToGrant(row)
}
