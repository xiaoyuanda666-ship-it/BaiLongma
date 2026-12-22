import { listMessageDrafts } from '../../db.js'
import { confirmDraft, cancelDraft } from '../../person-agent/drafts.js'
import { jsonResponse } from '../utils.js'

function decodeDraftId(raw) {
  try {
    return decodeURIComponent(String(raw || '')).trim()
  } catch {
    return ''
  }
}

export async function handleDraftRoutes(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/drafts') {
    const status = url.searchParams.get('status') || 'pending'
    const limit = Number(url.searchParams.get('limit')) || 50
    try {
      const drafts = listMessageDrafts({ status, limit })
      jsonResponse(res, 200, { ok: true, drafts })
    } catch (error) {
      jsonResponse(res, 400, { ok: false, error: error.message, drafts: [] })
    }
    return true
  }

  const match = /^\/drafts\/([^/]+)\/(confirm|cancel)$/.exec(url.pathname)
  if (req.method === 'POST' && match) {
    const draftId = decodeDraftId(match[1])
    if (!draftId) {
      jsonResponse(res, 400, { ok: false, error: 'invalid draft id' })
      return true
    }
    const action = match[2]
    const result = action === 'confirm'
      ? await confirmDraft(draftId)
      : cancelDraft(draftId)
    jsonResponse(res, result.statusCode || (result.ok ? 200 : 400), {
      ...result,
      error: result.ok ? undefined : result.error,
    })
    return true
  }

  return false
}
