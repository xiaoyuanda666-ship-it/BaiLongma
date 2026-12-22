// Person Agent — Phase 2 cadence judgment.
//
// This module answers two questions and nothing more:
//   1. Which people have gone longer than their own cadence since the last
//      recorded interaction?
//   2. Which promises to a person are due or past due?
//
// It never sends anything. The heartbeat decides whether a finding is worth
// acting on; the only outbound path that exists is `send_message`, which is
// still gated by the runtime allowlist. Phase 2 output is context, not action.
//
// Design notes:
//   - Pure time math lives in `assessPersonCadence` / `assessCommitmentDue` so
//     it is testable without a database.
//   - `loadPersonAgentDigest` is the only function that touches SQLite.
//   - Timestamps are compared after Date.parse, never as strings: due_at may be
//     written as "…Z" or with a "+08:00" offset, and those do not sort lexically.

import {
  listPersonsWithCadence,
  listOpenPersonCommitments,
} from '../db/repositories/persons.js'
import { listPendingReminders } from '../db/repositories/reminders.js'

const MS_PER_DAY = 24 * 60 * 60 * 1000

// One nudge per person per day. Without this, every heartbeat would re-report
// the same overdue relationship and the model would be pushed to nag.
export const DEFAULT_NUDGE_COOLDOWN_HOURS = 24

// A promise counts as "due soon" inside this window so a reminder can land
// before the deadline rather than after it.
export const DUE_SOON_HOURS = 24

// SQLite's datetime('now') default produces "YYYY-MM-DD HH:MM:SS" in UTC with
// no zone suffix, and V8 parses that form as LOCAL time. Appending 'Z' keeps
// the value in the zone it was actually written in. Every other column here is
// written as an ISO string with an explicit zone, so only this one shape needs
// the repair.
const ZONELESS_SQLITE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/

function parseTime(value) {
  if (!value) return NaN
  const text = String(value).trim()
  const normalized = ZONELESS_SQLITE_DATETIME.test(text) ? `${text.replace(' ', 'T')}Z` : text
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : NaN
}

/**
 * @param {{ id: string, displayName?: string, cadenceDays?: number,
 *           lastInteractedAt?: string|null, lastRemindedAt?: string|null,
 *           createdAt?: string|null }} person
 * @param {{ now?: number, cooldownHours?: number }} [options]
 * @returns {null | {
 *   personId: string, displayName: string, cadenceDays: number,
 *   lastContactAt: string|null, daysSinceContact: number,
 *   overdueDays: number, suppressedByCooldown: boolean
 * }}
 *   null when the person has no cadence or is not yet overdue.
 */
export function assessPersonCadence(person, {
  now = Date.now(),
  cooldownHours = DEFAULT_NUDGE_COOLDOWN_HOURS,
} = {}) {
  if (!person?.id) return null
  const cadenceDays = Number(person.cadenceDays) || 0
  if (cadenceDays <= 0) return null

  // Fall back to createdAt so a brand-new person is not immediately "overdue"
  // with no baseline at all.
  const lastContactMs = parseTime(person.lastInteractedAt) || parseTime(person.createdAt)
  if (!Number.isFinite(lastContactMs)) return null

  const elapsedMs = now - lastContactMs
  const overdueMs = elapsedMs - cadenceDays * MS_PER_DAY
  if (overdueMs <= 0) return null

  const remindedMs = parseTime(person.lastRemindedAt)
  const suppressedByCooldown = Number.isFinite(remindedMs)
    && now - remindedMs < cooldownHours * 60 * 60 * 1000

  return {
    personId: person.id,
    displayName: person.displayName || person.id,
    cadenceDays,
    lastContactAt: person.lastInteractedAt || person.createdAt || null,
    daysSinceContact: Math.floor(elapsedMs / MS_PER_DAY),
    // Rounded up: 7 days + 1 hour overdue is "2 days overdue", never a
    // self-contradictory "7 days since contact, overdue by 1 day" for a
    // 7-day cadence. Sub-day overdue therefore reads as 1.
    overdueDays: Math.max(1, Math.ceil(overdueMs / MS_PER_DAY)),
    overdueHours: Math.round(overdueMs / (60 * 60 * 1000)),
    suppressedByCooldown,
  }
}

/**
 * @param {{ id: string, dueAt?: string|null, text?: string }} commitment
 * @param {{ now?: number }} [options]
 * @returns {null | { id: string, overdue: boolean, dueSoon: boolean, dueAt: string, hoursUntilDue: number }}
 *   null when the commitment has no deadline or is not near it.
 */
export function assessCommitmentDue(commitment, { now = Date.now() } = {}) {
  if (!commitment?.id) return null
  const dueMs = parseTime(commitment.dueAt)
  if (!Number.isFinite(dueMs)) return null
  const hoursUntilDue = (dueMs - now) / (60 * 60 * 1000)
  const overdue = hoursUntilDue <= 0
  const dueSoon = !overdue && hoursUntilDue <= DUE_SOON_HOURS
  if (!overdue && !dueSoon) return null
  return {
    id: commitment.id,
    overdue,
    dueSoon,
    dueAt: commitment.dueAt,
    hoursUntilDue: Math.round(hoursUntilDue * 10) / 10,
  }
}

// A commitment counts as already covered when a one-off pending reminder's task
// names its id as a delimited token (`cm_abc` inside "提醒 (cm_abc)" but not a
// prefix of `cm_abcdef`). Two deliberate limits:
//   - Recurring reminders are ignored: they stay pending forever and would hide
//     an unfulfilled promise from every future digest.
//   - Only the nearest N pending reminders are consulted (the caller passes a
//     bounded list), so an old covering reminder can fall out of range and the
//     promise reappears. Re-reporting is the safe direction.
function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function pendingReminderCovers(reminders, commitmentId) {
  if (!commitmentId) return false
  // Ids look like cm_<base36>_<base36>; require no id character on either side.
  const pattern = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(commitmentId)}(?![A-Za-z0-9_])`)
  return reminders.some(reminder =>
    !reminder?.recurrence_type && pattern.test(String(reminder?.task || '')),
  )
}

/**
 * Builds the heartbeat digest. Pure with respect to storage: everything it
 * needs is passed in, so it can be tested with synthetic rows.
 *
 * @param {{
 *   persons?: Array<object>, commitments?: Array<object>,
 *   pendingReminders?: Array<{ task?: string }>,
 *   now?: number, cooldownHours?: number
 * }} input
 */
export function buildPersonAgentDigest({
  persons = [],
  commitments = [],
  pendingReminders = [],
  now = Date.now(),
  cooldownHours = DEFAULT_NUDGE_COOLDOWN_HOURS,
} = {}) {
  const overduePeople = []
  for (const person of persons) {
    const assessment = assessPersonCadence(person, { now, cooldownHours })
    if (!assessment || assessment.suppressedByCooldown) continue
    overduePeople.push(assessment)
  }
  overduePeople.sort((a, b) => b.overdueDays - a.overdueDays)

  const dueCommitments = []
  for (const commitment of commitments) {
    const assessment = assessCommitmentDue(commitment, { now })
    if (!assessment) continue
    if (pendingReminderCovers(pendingReminders, commitment.id)) continue
    dueCommitments.push({
      ...assessment,
      personId: commitment.personId || null,
      personName: commitment.personName || commitment.personId || '',
      text: commitment.text || '',
    })
  }
  dueCommitments.sort((a, b) => {
    if (a.overdue !== b.overdue) return a.overdue ? -1 : 1
    return a.hoursUntilDue - b.hoursUntilDue
  })

  return { overduePeople, dueCommitments }
}

/** Reads the three tables and returns the digest for the current heartbeat. */
export function loadPersonAgentDigest({
  now = Date.now(),
  cooldownHours = DEFAULT_NUDGE_COOLDOWN_HOURS,
} = {}) {
  return buildPersonAgentDigest({
    persons: listPersonsWithCadence(),
    commitments: listOpenPersonCommitments(),
    pendingReminders: listPendingReminders(100),
    now,
    cooldownHours,
  })
}

function formatDays(value) {
  return `${value} day${value === 1 ? '' : 's'}`
}

// Sub-day windows read better in hours; anything a day or more in days.
// Pluralize from the same rounded value that is displayed, so "10 minutes"
// never renders as "1 hours".
function formatDuration(hours) {
  const abs = Math.abs(hours)
  if (abs < 24) {
    const value = Math.max(1, Math.round(abs))
    return `${value} hour${value === 1 ? '' : 's'}`
  }
  return formatDays(Math.round(abs / 24))
}

/**
 * Renders the digest as tick context. Returns '' when nothing is due, so the
 * heartbeat prompt is unchanged for users who never set a cadence.
 *
 * Wording is deliberately descriptive: it reports state and leaves the
 * decision (speak / stay silent / schedule a reminder) to the model.
 */
export function formatPersonAgentDigest(digest) {
  const people = digest?.overduePeople || []
  const commitments = digest?.dueCommitments || []
  if (people.length === 0 && commitments.length === 0) return ''

  const lines = ['Person cadence state (context, not an instruction to message anyone):']
  if (people.length > 0) {
    lines.push('Relationships past their own contact cadence:')
    for (const person of people) {
      const since = person.lastContactAt
        ? `Last contact ${person.lastContactAt}`
        : 'Last contact unknown'
      lines.push(
        `- ${person.displayName} (${person.personId}): cadence ${formatDays(person.cadenceDays)},`
        + ` overdue by ${formatDuration(person.overdueHours ?? person.overdueDays * 24)}`
        + ` (${formatDays(person.daysSinceContact)} since the last recorded interaction). ${since}.`,
      )
    }
  }
  if (commitments.length > 0) {
    lines.push('Promises to a person that need attention:')
    for (const commitment of commitments) {
      const state = commitment.overdue
        ? `overdue by ${formatDuration(commitment.hoursUntilDue)}`
        : `due in ${formatDuration(commitment.hoursUntilDue)}`
      lines.push(
        `- ${commitment.personName}: "${commitment.text}" (${commitment.id}) is ${state} — due ${commitment.dueAt}.`,
      )
    }
  }
  lines.push(
    'Nothing here has been sent to anyone. Acting on a relationship cadence means at most telling the user; a promise can become a reminder through the existing reminder tool. Outbound messages still require the user.',
  )
  return lines.join('\n')
}