// Background job state projection.
//
// Purpose: let the agent know what is running in the background without
// interrupting the user. This is a READ-ONLY awareness channel: it never
// pushes a message, never wakes the agent, and never changes job state.
//
// The shape deliberately separates three concerns so the model can tell
// "needs a human" apart from "just slow":
//   - needsUser  : the job cannot continue without a human decision
//   - attention  : the job finished or failed and the user likely wants to know
//   - inProgress : the job is running; visible but not worth interrupting for
//
// Only `needsUser` and `attention` are candidates for a future proactive
// broadcast. `inProgress` is context only, so the agent can answer
// "what is it doing?" without a heartbeat ever raising its voice.

const ATTENTION_STATES = new Set(['completed', 'failed', 'interrupted', 'cancelled'])
const NEEDS_USER_STATES = new Set(['waiting_user'])
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled'])
const PROGRESS_STATES = new Set(['queued', 'navigating', 'downloading', 'paused'])

function cleanText(value) {
  return String(value || '').trim()
}

function normalizeError(error) {
  if (!error) return null
  if (typeof error === 'string') return { message: cleanText(error) }
  if (typeof error !== 'object') return { message: cleanText(error) }
  return {
    code: cleanText(error.code) || 'BACKGROUND_JOB_ERROR',
    message: cleanText(error.message) || cleanText(error.error) || 'background job error',
    recoverable: error.recoverable === true,
  }
}

/**
 * Buckets one job into the three awareness tiers.
 * @param {object} job
 * @returns {'needsUser'|'attention'|'inProgress'|'idle'}
 */
export function classifyBackgroundJob(job = {}) {
  const state = cleanText(job.state).toLowerCase()
  if (NEEDS_USER_STATES.has(state)) return 'needsUser'
  if (ATTENTION_STATES.has(state)) return 'attention'
  if (PROGRESS_STATES.has(state)) return 'inProgress'
  return 'idle'
}

function jobTitle(job = {}) {
  return cleanText(job.target) || cleanText(job.type) || 'background job'
}

function progressHint(job = {}) {
  const state = cleanText(job.state).toLowerCase()
  if (state === 'downloading') {
    const received = Number(job.receivedBytes)
    const total = Number(job.totalBytes)
    if (Number.isFinite(received) && Number.isFinite(total) && total > 0) {
      const percent = Math.min(100, Math.max(0, Math.round((received / total) * 100)))
      return `${percent}%`
    }
  }
  if (state === 'paused') return 'paused'
  if (state === 'queued') return 'queued'
  return ''
}

/**
 * Reduces one job to the fields the model actually needs.
 * @param {object} job
 */
export function projectBackgroundJob(job = {}) {
  const tier = classifyBackgroundJob(job)
  const error = normalizeError(job.error)
  const availableActions = Array.isArray(job.availableActions)
    ? job.availableActions.map(cleanText).filter(Boolean)
    : []
  return {
    jobId: cleanText(job.jobId),
    type: cleanText(job.type) || 'background_job',
    state: cleanText(job.state) || 'unknown',
    tier,
    title: jobTitle(job),
    progress: progressHint(job),
    target: cleanText(job.target),
    channel: cleanText(job.channel),
    error,
    availableActions,
    canRetry: job.canRetry === true,
    canResume: job.canResume === true,
    needsHumanDecision: tier === 'needsUser',
    terminal: TERMINAL_STATES.has(cleanText(job.state).toLowerCase()),
    updatedAt: cleanText(job.updatedAt),
  }
}

/**
 * Buckets a list of jobs into the three awareness tiers, newest first inside
 * each bucket. Terminal jobs are kept but sorted last inside `attention`, so
 * a long-finished job never outranks a fresh failure.
 * @param {object[]} jobs
 */
export function projectBackgroundJobs(jobs = []) {
  const list = (Array.isArray(jobs) ? jobs : []).map(projectBackgroundJob)
  const byTier = { needsUser: [], attention: [], inProgress: [] }
  for (const job of list) {
    if (job.tier === 'needsUser') byTier.needsUser.push(job)
    else if (job.tier === 'attention') byTier.attention.push(job)
    else if (job.tier === 'inProgress') byTier.inProgress.push(job)
  }
  const byRecency = (left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''))
  byTier.needsUser.sort(byRecency)
  byTier.attention.sort(byRecency)
  byTier.inProgress.sort(byRecency)
  return {
    needsUser: byTier.needsUser,
    attention: byTier.attention,
    inProgress: byTier.inProgress,
    counts: {
      needsUser: byTier.needsUser.length,
      attention: byTier.attention.length,
      inProgress: byTier.inProgress.length,
    },
  }
}
