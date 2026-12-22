// Person roster reads/writes. Phase 2 keeps this repository narrow on purpose:
// it stores people and their channel bindings, and nothing about messaging.
// Outbound behaviour stays out of scope until Phase 3.

import { getDB } from '../connection.js'
import { PERSON_KINDS, PERSON_STATUSES } from '../person-schema.js'
import { normalizeChannel } from '../../runtime/channel.js'

const PERSON_ID_RE = /^person:[a-z0-9][a-z0-9._-]{0,79}$/i

export function isValidPersonId(id = '') {
  return PERSON_ID_RE.test(String(id || '').trim())
}

// Unknown values are rejected rather than coerced. Coercing would silently
// turn `status: 'paused'` into `active`, which re-enables nudges for a person
// the user had muted — a wrong write that looks like a success.
function normalizeKind(kind, fallback = 'contact') {
  if (kind == null || String(kind).trim() === '') return fallback
  const value = String(kind).trim().toLowerCase()
  if (!PERSON_KINDS.includes(value)) {
    throw new Error(`kind must be one of ${PERSON_KINDS.join(', ')}`)
  }
  return value
}

function normalizeStatus(status, fallback = 'active') {
  if (status == null || String(status).trim() === '') return fallback
  const value = String(status).trim().toLowerCase()
  if (!PERSON_STATUSES.includes(value)) {
    throw new Error(`status must be one of ${PERSON_STATUSES.join(', ')}`)
  }
  return value
}

function rowToPerson(row) {
  if (!row) return null
  return {
    id: row.id,
    displayName: row.display_name || '',
    kind: row.kind || 'contact',
    relationship: row.relationship || '',
    cadenceDays: Number(row.cadence_days) || 0,
    notes: row.notes || '',
    status: row.status || 'active',
    lastInteractedAt: row.last_interacted_at || null,
    lastRemindedAt: row.last_reminded_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * Creates or updates one person. Idempotent by id, so the same call can be
 * retried. Returns the stored row.
 */
export function upsertPerson({
  id,
  displayName = '',
  kind = 'contact',
  relationship = '',
  cadenceDays = 0,
  notes = '',
  status = 'active',
} = {}) {
  const personId = String(id || '').trim()
  if (!isValidPersonId(personId)) {
    throw new Error('person id must look like "person:<slug>" using letters, digits, dot, dash or underscore')
  }
  const cadence = Number(cadenceDays)
  if (!Number.isFinite(cadence) || cadence < 0) {
    throw new Error('cadenceDays must be a non-negative number')
  }
  const db = getDB()
  db.prepare(`
    INSERT INTO persons (id, display_name, kind, relationship, cadence_days, notes, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name,
      kind         = excluded.kind,
      relationship = excluded.relationship,
      cadence_days = excluded.cadence_days,
      notes        = excluded.notes,
      status       = excluded.status,
      updated_at   = datetime('now')
  `).run(
    personId,
    String(displayName || '').trim(),
    normalizeKind(kind),
    String(relationship || '').trim(),
    Math.round(cadence),
    String(notes || ''),
    normalizeStatus(status),
  )
  return getPerson(personId)
}

export function getPerson(id = '') {
  const personId = String(id || '').trim()
  if (!personId) return null
  const row = getDB().prepare('SELECT * FROM persons WHERE id = ?').get(personId)
  return rowToPerson(row)
}

export function listPersons({ status = null, kind = null, limit = 100 } = {}) {
  const clauses = []
  const params = []
  if (status) {
    clauses.push('status = ?')
    params.push(normalizeStatus(status))
  }
  if (kind) {
    clauses.push('kind = ?')
    params.push(normalizeKind(kind))
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const capped = Math.max(1, Math.min(500, Number(limit) || 100))
  const rows = getDB().prepare(`
    SELECT * FROM persons ${where}
    ORDER BY display_name ASC
    LIMIT ?
  `).all(...params, capped)
  return rows.map(rowToPerson)
}

/**
 * Binds one channel identity to a person.
 *
 * The channel is stored normalized (WECHAT_CLAWBOT -> WECHAT, API -> TUI)
 * because inbound lookup normalizes before comparing; storing the raw label
 * would make the binding unreachable. A rebind onto a different person is
 * rejected unless `rebind: true` is passed, since a silent steal would credit
 * the wrong person's cadence clock from then on.
 */
export function bindPersonChannel({
  personId,
  channel,
  externalId,
  label = '',
  verifiedAt = null,
  rebind = false,
} = {}) {
  const person = String(personId || '').trim()
  const channelName = normalizeChannel(String(channel || '').trim() || 'TUI')
  const external = String(externalId || '').trim()
  if (!person) throw new Error('personId is required')
  if (!String(channel || '').trim()) throw new Error('channel is required')
  if (!external) throw new Error('externalId is required')
  if (!getPerson(person)) throw new Error(`unknown person "${person}"`)

  const existing = getDB().prepare(`
    SELECT person_id FROM person_channels WHERE channel = ? AND external_id = ?
  `).get(channelName, external)
  if (existing && existing.person_id !== person && !rebind) {
    throw new Error(
      `${channelName}:${external} is already bound to ${existing.person_id}; pass rebind=true to move it`,
    )
  }

  getDB().prepare(`
    INSERT INTO person_channels (person_id, channel, external_id, label, verified_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(channel, external_id) DO UPDATE SET
      person_id   = excluded.person_id,
      label       = excluded.label,
      verified_at = excluded.verified_at
  `).run(person, channelName, external, String(label || ''), verifiedAt || null)
  return { personId: person, channel: channelName, externalId: external }
}

export function listPersonChannels(personId = '') {
  const rows = getDB().prepare(`
    SELECT channel, external_id, label, verified_at
    FROM person_channels
    WHERE person_id = ?
    ORDER BY channel ASC
  `).all(String(personId || '').trim())
  return rows.map(row => ({
    channel: row.channel,
    externalId: row.external_id,
    label: row.label || '',
    verifiedAt: row.verified_at || null,
  }))
}

/** Resolves a raw channel identity (for example wechat:clawbot:abc) to a person. */
export function findPersonByExternalId({ channel, externalId } = {}) {
  const channelName = normalizeChannel(String(channel || '').trim() || 'TUI')
  const external = String(externalId || '').trim()
  if (!external) return null
  const row = getDB().prepare(`
    SELECT p.* FROM person_channels c
    JOIN persons p ON p.id = c.person_id
    WHERE c.channel = ? AND c.external_id = ?
  `).get(channelName, external)
  return rowToPerson(row)
}

export function markPersonInteraction(personId = '', at = new Date().toISOString()) {
  const person = String(personId || '').trim()
  if (!person) return 0
  return getDB().prepare(`
    UPDATE persons SET last_interacted_at = ?, updated_at = ? WHERE id = ?
  `).run(String(at), String(at), person).changes
}

export function markPersonReminded(personId = '', at = new Date().toISOString()) {
  const person = String(personId || '').trim()
  if (!person) return 0
  return getDB().prepare(`
    UPDATE persons SET last_reminded_at = ?, updated_at = ? WHERE id = ?
  `).run(String(at), String(at), person).changes
}

// ── Phase 2 read paths ───────────────────────────────────────────────────────
// Both return plain rows in camelCase. Time filtering happens in the caller
// (src/person-agent/cadence.js) with Date.parse, because due_at values written
// by different paths can carry different UTC offsets and must not be compared
// as strings.

/** Active people who asked to be kept in touch on a cadence. */
export function listPersonsWithCadence() {
  const rows = getDB().prepare(`
    SELECT * FROM persons
    WHERE status = 'active' AND cadence_days > 0
    ORDER BY cadence_days ASC
  `).all()
  return rows.map(rowToPerson)
}

/**
 * Open commitments that belong to a person and carry a deadline. Commitments
 * without due_at are returned too, so a caller can show them without dates.
 */
export function listOpenPersonCommitments() {
  const rows = getDB().prepare(`
    SELECT c.id, c.person_id, c.text, c.due_at, c.created_at, c.channel, p.display_name
    FROM commitments c
    JOIN persons p ON p.id = c.person_id
    WHERE c.status = 'open' AND c.person_id IS NOT NULL AND c.person_id <> ''
    ORDER BY c.created_at ASC
  `).all()
  return rows.map(row => ({
    id: row.id,
    personId: row.person_id,
    personName: row.display_name || '',
    text: row.text || '',
    dueAt: row.due_at || null,
    createdAt: row.created_at,
    channel: row.channel || '',
  }))
}

/**
 * Records a promise bound to a person. `thread_id` is set to the person id
 * rather than a real thread: loadThreadState/saveThreadState only upsert the
 * commitments they know about and never delete others, so a standalone promise
 * row survives a thread-state save. It also cannot collide with a real thread
 * id, which always starts with `th_`.
 */
export function insertPersonCommitment({
  id,
  personId,
  text,
  dueAt = null,
  channel = '',
  createdAt = new Date().toISOString(),
} = {}) {
  const person = String(personId || '').trim()
  const body = String(text || '').trim()
  if (!person) throw new Error('personId is required')
  if (!body) throw new Error('text is required')
  if (!getPerson(person)) throw new Error(`unknown person "${person}"`)
  const commitmentId = String(id || `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`)
  const channelName = channel ? normalizeChannel(String(channel).trim()) : ''
  getDB().prepare(`
    INSERT INTO commitments (id, thread_id, text, status, channel, created_at, person_id, due_at)
    VALUES (?, ?, ?, 'open', ?, ?, ?, ?)
  `).run(commitmentId, person, body, channelName, String(createdAt), person, dueAt || null)
  return getPersonCommitment(commitmentId)
}

/** Reads one commitment. Returns thread commitments too when they exist. */
export function getPersonCommitment(id = '') {
  const row = getDB().prepare(`
    SELECT c.id, c.person_id, c.text, c.due_at, c.created_at, c.channel, c.status, c.closed_at, p.display_name
    FROM commitments c
    LEFT JOIN persons p ON p.id = c.person_id
    WHERE c.id = ?
  `).get(String(id || '').trim())
  if (!row) return null
  return {
    id: row.id,
    personId: row.person_id || null,
    personName: row.display_name || '',
    text: row.text || '',
    status: row.status || 'open',
    channel: row.channel || '',
    dueAt: row.due_at || null,
    createdAt: row.created_at,
    closedAt: row.closed_at || null,
  }
}

/**
 * Closes a person-bound promise. Thread commitments (person_id IS NULL) are
 * refused: they belong to the thread model and are closed by closeCommitment,
 * not by the person tool. Returns { commitment, changed } so the tool can tell
 * "closed now" apart from "was already closed".
 */
export function closePersonCommitment(id = '', status = 'done') {
  const target = getPersonCommitment(id)
  if (!target) return null
  if (!target.personId) {
    throw new Error(`commitment "${target.id}" belongs to a thread, not a person; close it from the thread it belongs to`)
  }
  if (target.status !== 'open') return { commitment: target, changed: false }
  getDB().prepare(`
    UPDATE commitments SET status = ?, closed_at = ? WHERE id = ? AND status = 'open'
  `).run(status, new Date().toISOString(), String(id).trim())
  return { commitment: getPersonCommitment(id), changed: true }
}