// Person Agent tools — Phase 2/3.
//
// Tools:
//   manage_person   — create/update a relationship record, bind a channel
//   log_commitment  — record "I promised this to that person", optionally dated
//   draft_message   — queue a local draft for the user's confirmation area
//
// None of them sends anything. The Phase 1 boundary (只提醒、不代发) and Phase 3
// confirmation boundary hold here: delivery happens only when the user confirms
// a draft in the Brain UI, through the existing send_message chain.

import {
  upsertPerson,
  getPerson,
  listPersons,
  bindPersonChannel,
  listPersonChannels,
  findPersonByExternalId,
  insertPersonCommitment,
  getPersonCommitment,
  closePersonCommitment,
  listOpenPersonCommitments,
  markPersonReminded,
  markPersonInteraction,
} from '../../db.js'
import { PERSON_KINDS, PERSON_STATUSES } from '../../db/person-schema.js'
import { normalizeChannel } from '../../runtime/channel.js'
import { createDraft, listPendingDrafts, cancelDraft } from '../../person-agent/drafts.js'

// Filter values for list: absent means "no filter"; a supplied but unknown value
// is an error, so a typo cannot quietly return the wrong subset.
function normalizedKind(kind) {
  if (kind == null || String(kind).trim() === '') return null
  const value = String(kind).trim().toLowerCase()
  if (!PERSON_KINDS.includes(value)) {
    throw new Error(`kind must be one of ${PERSON_KINDS.join(', ')}`)
  }
  return value
}

function normalizedStatus(status) {
  if (status == null || String(status).trim() === '') return null
  const value = String(status).trim().toLowerCase()
  if (!PERSON_STATUSES.includes(value)) {
    throw new Error(`status must be one of ${PERSON_STATUSES.join(', ')}`)
  }
  return value
}

// A blank string from the model means "field not supplied", not "set to empty".
function blankToUndefined(value) {
  if (value == null) return undefined
  return String(value).trim() === '' ? undefined : value
}

function parseDueAt(value) {
  if (value == null || value === '') return null
  const text = String(value).trim()
  const parsed = new Date(text)
  if (Number.isNaN(parsed.getTime())) {
    throw new Error('due_at must be a valid ISO 8601 absolute time, for example 2026-04-21T09:00:00+08:00')
  }
  return parsed.toISOString()
}

function describePerson(person) {
  const channels = listPersonChannels(person.id)
    .map(channel => `${channel.channel}:${channel.externalId}`)
    .join(', ')
  const cadence = person.cadenceDays > 0 ? `${person.cadenceDays} day(s)` : 'none'
  return [
    `${person.id} — ${person.displayName || '(no name)'} [${person.kind}/${person.status}]`,
    `relationship: ${person.relationship || '(empty)'}`,
    `cadence: ${cadence}`,
    `channels: ${channels || '(none)'}`,
    `last interaction: ${person.lastInteractedAt || 'never recorded'}`,
  ].join(' | ')
}

export function execManagePerson(args = {}) {
  const action = String(args.action || 'list').trim().toLowerCase()

  if (action === 'list') {
    let status = null
    let kind = null
    try {
      status = normalizedStatus(args.status)
      kind = normalizedKind(args.kind)
    } catch (error) {
      return `Error: ${error.message}`
    }
    const people = listPersons({ status, kind, limit: args.limit || 100 })
    if (people.length === 0) return 'No relationship records yet.'
    return `Known people (${people.length}):\n` + people.map(describePerson).join('\n')
  }

  if (action === 'get') {
    const person = getPerson(args.person_id || args.id)
    if (!person) return `Unknown person "${args.person_id || args.id || ''}".`
    return describePerson(person)
  }

  if (action === 'upsert') {
    const id = String(args.person_id || args.id || '').trim()
    if (!id) return 'Error: person_id is required, for example "person:mother".'
    // A half-specified binding is a mistake, not an instruction to skip it.
    if (Boolean(args.channel) !== Boolean(args.external_id)) {
      return 'Error: channel and external_id must be supplied together.'
    }
    const existing = getPerson(id)
    // Update semantics: only overwrite the fields the caller supplied. A model
    // that says "set her cadence to 7" must not blank out her name.
    //
    // For the enum fields, a blank string counts as "not supplied": the
    // repository treats blanks as fallbacks, so passing `status: ''` through
    // would silently rewrite a muted person to active.
    const kind = blankToUndefined(args.kind) ?? existing?.kind ?? 'contact'
    const status = blankToUndefined(args.status) ?? existing?.status ?? 'active'
    let person
    try {
      person = upsertPerson({
        id,
        displayName: args.display_name ?? existing?.displayName ?? '',
        kind,
        relationship: args.relationship ?? existing?.relationship ?? '',
        cadenceDays: args.cadence_days ?? existing?.cadenceDays ?? 0,
        notes: args.notes ?? existing?.notes ?? '',
        status,
      })
    } catch (error) {
      return `Error: ${error.message}`
    }
    if (args.channel && args.external_id) {
      try {
        bindPersonChannel({
          personId: person.id,
          channel: args.channel,
          externalId: args.external_id,
          label: args.channel_label || '',
          rebind: args.rebind === true,
        })
      } catch (error) {
        return `Error: person saved, but channel binding failed: ${error.message}`
      }
      person = getPerson(person.id)
    }
    return `${existing ? 'Updated' : 'Created'} ${describePerson(person)}`
  }

  if (action === 'bind_channel') {
    const personId = args.person_id || args.id
    if (!personId) return 'Error: person_id is required.'
    if (!args.channel || !args.external_id) return 'Error: channel and external_id are required.'
    let bound
    try {
      bound = bindPersonChannel({
        personId,
        channel: args.channel,
        externalId: args.external_id,
        label: args.channel_label || '',
        rebind: args.rebind === true,
      })
    } catch (error) {
      return `Error: ${error.message}`
    }
    return `Bound ${bound.channel}:${bound.externalId} to ${bound.personId}.`
  }

  // Called after real contact happened (the user said they spoke to someone).
  // It only resets the cadence clock.
  if (action === 'touch') {
    const personId = args.person_id || args.id
    if (!personId) return 'Error: person_id is required.'
    const changed = markPersonInteraction(personId)
    if (!changed) return `Unknown person "${personId}".`
    return `Recorded contact with ${personId} at ${new Date().toISOString()}.`
  }

  // Called after the user was actually told about an overdue relationship.
  // Throttles the cadence report so the next heartbeats do not repeat it.
  if (action === 'mark_nudged') {
    const personId = args.person_id || args.id
    if (!personId) return 'Error: person_id is required.'
    const changed = markPersonReminded(personId)
    if (!changed) return `Unknown person "${personId}".`
    return `Recorded that the user was reminded about ${personId}. Further cadence reports for this person wait one day.`
  }

  return `Error: unknown action "${action}". Use list, get, upsert, bind_channel, touch, or mark_nudged.`
}

export function execLogCommitment(args = {}) {
  const action = String(args.action || 'log').trim().toLowerCase()

  if (action === 'list') {
    const rows = listOpenPersonCommitments()
    if (rows.length === 0) return 'No open promises to any person.'
    return 'Open promises:\n' + rows.map(row =>
      `- ${row.id} → ${row.personName || row.personId}: "${row.text}"`
      + `${row.dueAt ? `, due ${row.dueAt}` : ', no deadline'}`,
    ).join('\n')
  }

  if (action === 'close') {
    const id = String(args.commitment_id || args.id || '').trim()
    if (!id) return 'Error: commitment_id is required to close a promise.'
    let result
    try {
      result = closePersonCommitment(id, args.status === 'cancelled' ? 'cancelled' : 'done')
    } catch (error) {
      return `Error: ${error.message}`
    }
    if (!result) return `Unknown commitment "${id}".`
    const { commitment, changed } = result
    if (!changed) {
      return `Commitment ${commitment.id} was already ${commitment.status} (${commitment.personName || commitment.personId}: "${commitment.text}"); nothing changed.`
    }
    return `Commitment ${commitment.id} marked ${commitment.status} (${commitment.personName || commitment.personId}: "${commitment.text}").`
  }

  if (action !== 'log') return `Error: unknown action "${action}". Use log, list, or close.`

  const personId = String(args.person_id || '').trim()
  if (!personId) return 'Error: person_id is required. Use manage_person to create the person first if needed.'
  if (!getPerson(personId)) {
    return `Error: unknown person "${personId}". Create them with manage_person(action="upsert") first — a promise must belong to a real relationship record.`
  }
  const text = String(args.text || '').trim()
  if (!text) return 'Error: text is required, and should say what you promised in plain words.'

  let dueAt = null
  try {
    dueAt = parseDueAt(args.due_at)
  } catch (error) {
    return `Error: ${error.message}`
  }

  const commitment = insertPersonCommitment({
    personId,
    text,
    dueAt,
    channel: args.channel || '',
  })
  const reminderHint = dueAt
    ? ` If the user should be reminded before then, create a reminder with manage_reminder and include ${commitment.id} in its task text so the heartbeat check recognises it as covered.`
    : ''
  return `Recorded promise ${commitment.id} to ${commitment.personName || personId}: "${commitment.text}"`
    + `${dueAt ? `, due ${commitment.dueAt}` : ' (no deadline)'}.${reminderHint}`
}

function describeDraft(draft) {
  const recipient = draft.personName
    ? `${draft.personName} (${draft.targetId})`
    : draft.targetId
  return `- ${draft.id} → ${recipient} [${draft.channel || 'AUTO'}]: "${draft.content}"`
}

export function execDraftMessage(args = {}) {
  const action = String(args.action || 'create').trim().toLowerCase()

  if (action === 'list') {
    const drafts = listPendingDrafts({ limit: args.limit || 50 })
    if (drafts.length === 0) return 'No pending message drafts. Nothing has been sent.'
    return `Pending drafts (${drafts.length}) — waiting for user confirmation in the Brain UI:\n`
      + drafts.map(describeDraft).join('\n')
  }

  if (action === 'cancel') {
    const draftId = String(args.draft_id || args.id || '').trim()
    if (!draftId) return 'Error: draft_id is required to cancel a draft.'
    const result = cancelDraft(draftId)
    if (!result.ok) return `Error: ${result.error}`
    return `Cancelled draft ${result.draft.id}. Nothing was sent.`
  }

  if (action !== 'create') {
    return `Error: unknown action "${action}". Use create, list, or cancel. Drafts are sent only when the user confirms them in the Brain UI.`
  }

  const content = String(args.content || '').trim()
  if (!content) return 'Error: content is required, and should contain the message text to draft.'

  let personId = String(args.person_id || '').trim()
  if (personId && !getPerson(personId)) {
    return `Error: unknown person "${personId}". Create them with manage_person(action="upsert") first.`
  }
  const rawChannel = String(args.channel || '').trim()
  const wantedChannel = rawChannel && rawChannel.toUpperCase() !== 'AUTO'
    ? normalizeChannel(rawChannel)
    : ''

  let targetId = String(args.target_id || '').trim()
  let channel = rawChannel
  if (!targetId) {
    if (!personId) {
      return 'Error: target_id is required (or pass person_id that has a bound channel).'
    }
    const bindings = listPersonChannels(personId)
    const candidates = wantedChannel
      ? bindings.filter(binding => binding.channel === wantedChannel)
      : bindings
    if (candidates.length === 0) {
      return `Error: ${personId} has no bound channel${wantedChannel ? ` on ${wantedChannel}` : ''}. Bind one with manage_person(action="bind_channel") first, or pass target_id explicitly.`
    }
    if (candidates.length > 1) {
      const listed = candidates.map(binding => `${binding.channel}:${binding.externalId}`).join(', ')
      return `Error: ${personId} has several channel bindings (${listed}). Pass channel or target_id to choose one.`
    }
    targetId = candidates[0].externalId
    if (!channel || channel.toUpperCase() === 'AUTO') channel = candidates[0].channel
  } else if (!personId && wantedChannel) {
    const bound = findPersonByExternalId({ channel: wantedChannel, externalId: targetId })
    if (bound) personId = bound.id
  }

  let draft
  try {
    draft = createDraft({ targetId, personId: personId || null, channel, content })
  } catch (error) {
    return `Error: ${error.message}`
  }

  return `Saved draft ${draft.id} for ${draft.personName ? `${draft.personName} (${draft.targetId})` : draft.targetId}`
    + ` on ${draft.channel || 'AUTO'}: "${draft.content}".\n`
    + 'NOTHING HAS BEEN SENT. The user must confirm this draft in the Brain UI pending-confirmation area before it is delivered through the existing send_message chain.'
}

/** Test helper: a commitment row regardless of status. */
export function describeCommitment(id) {
  return getPersonCommitment(id)
}