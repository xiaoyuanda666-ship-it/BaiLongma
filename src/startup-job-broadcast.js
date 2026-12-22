// Startup catch-up for jobs that already needed a human before this process started.
//
// The live path (browser-download-task-runner) broadcasts the moment a job enters
// `waiting_user`. That transition is invisible across a restart: the state was
// written by the previous process, and `recoverInterruptedJobs()` deliberately
// leaves `waiting_user` alone because it is not a crashed state. Without this
// catch-up the agent learns about the blocked job only when the user happens to ask.
//
// Scope is deliberately narrow:
//   - only `waiting_user` — a hard block on the job. `attention` (completed /
//     failed / interrupted) would need a real de-duplication policy before it is
//     safe to announce, because the user may already have seen it.
//   - only `browser_download`, the single job type that exists today. The signal
//     text in the notifier is download-specific, so broadcasting another type
//     through it would describe the job wrongly.
//
// De-duplication is not re-implemented here: the job manager persists
// `notifiedEvents` in its snapshot, so a job the live path already announced
// (including in a previous process) is skipped by `claimImportantNotification`.

const CATCH_UP_STATES = new Set(['waiting_user'])
const SUPPORTED_TYPES = new Set(['browser_download'])

/**
 * Announces every job that is blocked on a human decision right now.
 * Never throws: a single failed notification must not abort startup.
 *
 * @param {object} options
 * @param {object} options.jobManager - background job manager
 * @param {(job: object, importantType: string, extra: object) => boolean} options.notifyFn
 * @returns {{ broadcast: string[], skipped: string[] }}
 */
export function broadcastWaitingUserJobsOnStartup({ jobManager, notifyFn } = {}) {
  const result = { broadcast: [], skipped: [] }
  if (!jobManager || typeof notifyFn !== 'function') return result

  let jobs = []
  try {
    jobs = jobManager.listJobs({ includeTerminal: false }) || []
  } catch (error) {
    console.warn('[startup-job-broadcast] could not list jobs:', error?.message || error)
    return result
  }

  for (const job of jobs) {
    if (!job?.jobId) continue
    const state = String(job.state || '').toLowerCase()
    if (!CATCH_UP_STATES.has(state)) continue
    if (!SUPPORTED_TYPES.has(String(job.type || '').toLowerCase())) {
      result.skipped.push(job.jobId)
      continue
    }
    try {
      // `id` and `attempt` are what the notifier folds into its dedupe key.
      // Passing the same values the live path would have used is what keeps a
      // previously announced job from being announced a second time.
      const event = {
        state,
        id: job.downloadId || job.jobId,
        attempt: job.attempt,
        timestamp: job.updatedAt,
      }
      if (notifyFn(job, 'needs_user', { event })) result.broadcast.push(job.jobId)
      else result.skipped.push(job.jobId)
    } catch (error) {
      console.warn('[startup-job-broadcast] failed to announce job:', job.jobId, error?.message || error)
      result.skipped.push(job.jobId)
    }
  }
  return result
}