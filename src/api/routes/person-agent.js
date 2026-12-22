// Person Agent Phase 4 API routes: auto-send switch, explicit send grants,
// outbound audit trail, and message retraction.

import { getPersonAgentAutoSendConfig, setPersonAgentAutoSendConfig } from '../../config.js'
import {
  createSendGrant,
  listSendGrants,
  revokeSendGrant,
  listOutboundAudits,
  listMessageRetractions,
} from '../../db.js'
import { retractOutboundMessage } from '../../person-agent/retraction.js'
import { emitEvent } from '../../events.js'
import { jsonResponse, readJsonBody } from '../utils.js'

function checkLocalOrToken(req, res, url, requireLocalOrToken) {
  if (typeof requireLocalOrToken === 'function') return requireLocalOrToken(req, res, url)
  jsonResponse(res, 403, { ok: false, error: 'forbidden' })
  return false
}

function decodeSegment(raw) {
  try {
    return decodeURIComponent(String(raw || '')).trim()
  } catch {
    return ''
  }
}

function errorStatus(err, fallback = 400) {
  return err?.statusCode === 413 ? 413 : fallback
}

export async function handlePersonAgentRoutes(req, res, url, { requireLocalOrToken } = {}) {
  const path = url.pathname

  if (req.method === 'GET' && path === '/person-agent/auto-send') {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    const status = url.searchParams.get('status') || null
    let grants
    try {
      grants = listSendGrants({ status })
    } catch (error) {
      jsonResponse(res, 400, { ok: false, error: error.message })
      return true
    }
    jsonResponse(res, 200, {
      ok: true,
      autoSend: getPersonAgentAutoSendConfig(),
      grants,
    })
    return true
  }

  if (req.method === 'POST' && path === '/person-agent/auto-send') {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    try {
      const body = await readJsonBody(req)
      const enabled = body.enabled ?? body.autoSend?.enabled ?? body.personAgent?.autoSend?.enabled
      const autoSend = setPersonAgentAutoSendConfig({ enabled })
      emitEvent('person_agent_auto_send_updated', { autoSend })
      jsonResponse(res, 200, { ok: true, autoSend })
    } catch (err) {
      jsonResponse(res, errorStatus(err), { ok: false, error: err.message })
    }
    return true
  }

  if (req.method === 'GET' && path === '/send-grants') {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    try {
      const grants = listSendGrants({
        personId: url.searchParams.get('person_id') || null,
        status: url.searchParams.get('status') || null,
        limit: Number(url.searchParams.get('limit')) || 100,
      })
      jsonResponse(res, 200, { ok: true, grants })
    } catch (error) {
      jsonResponse(res, 400, { ok: false, error: error.message, grants: [] })
    }
    return true
  }

  if (req.method === 'POST' && path === '/send-grants') {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    try {
      const body = await readJsonBody(req)
      const grant = createSendGrant({
        personId: body.person_id ?? body.personId,
        channel: body.channel,
        externalId: body.external_id ?? body.externalId ?? body.target_id ?? body.targetId ?? '',
        note: body.note ?? '',
      })
      emitEvent('send_grant_updated', { change: 'created', grant })
      jsonResponse(res, 200, { ok: true, grant })
    } catch (err) {
      jsonResponse(res, errorStatus(err), { ok: false, error: err.message })
    }
    return true
  }

  const revokeMatch = /^\/send-grants\/([^/]+)\/revoke$/.exec(path)
  if (req.method === 'POST' && revokeMatch) {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    const id = decodeSegment(revokeMatch[1])
    if (!id) {
      jsonResponse(res, 400, { ok: false, error: 'invalid grant id' })
      return true
    }
    const grant = revokeSendGrant(id)
    if (!grant) {
      jsonResponse(res, 404, { ok: false, error: `Unknown send grant "${id}".` })
      return true
    }
    emitEvent('send_grant_updated', { change: 'revoked', grant })
    jsonResponse(res, 200, { ok: true, grant })
    return true
  }

  if (req.method === 'GET' && path === '/outbound-audit') {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    try {
      const audits = listOutboundAudits({
        limit: Number(url.searchParams.get('limit')) || 100,
        conversationId: url.searchParams.get('conversation_id') ?? url.searchParams.get('conversationId'),
        targetId: url.searchParams.get('target_id') || null,
        mode: url.searchParams.get('mode') || null,
        status: url.searchParams.get('status') || null,
      })
      jsonResponse(res, 200, { ok: true, audits })
    } catch (error) {
      jsonResponse(res, 400, { ok: false, error: error.message, audits: [] })
    }
    return true
  }

  if (req.method === 'GET' && path === '/message-retractions') {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    try {
      const retractions = listMessageRetractions({
        limit: Number(url.searchParams.get('limit')) || 100,
      })
      jsonResponse(res, 200, { ok: true, retractions })
    } catch (error) {
      jsonResponse(res, 400, { ok: false, error: error.message, retractions: [] })
    }
    return true
  }

  const retractMatch = /^\/messages\/([^/]+)\/retract$/.exec(path)
  if (req.method === 'POST' && retractMatch) {
    if (!checkLocalOrToken(req, res, url, requireLocalOrToken)) return true
    const id = decodeSegment(retractMatch[1])
    try {
      const body = await readJsonBody(req)
      const result = await retractOutboundMessage(id, {
        reason: body.reason ?? body.note ?? '',
        requestedBy: 'user',
      })
      jsonResponse(res, result.statusCode || (result.ok ? 200 : 400), {
        ...result,
        local_only: result.localOnly === true,
        ...(result.ok ? {} : { error: result.error }),
      })
    } catch (err) {
      jsonResponse(res, errorStatus(err, 400), { ok: false, error: err.message })
    }
    return true
  }

  return false
}
