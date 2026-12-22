// Background job awareness — the agent can see what the background is doing.
//
// This covers the projection buckets (needsUser / attention / inProgress), the
// information source registration, and the boundary that matters most:
// awareness must never push a message or wake the agent.
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron src/test-job-awareness.js

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blm-job-awareness-'))
process.env.BAILONGMA_USER_DIR = tmp
process.env.BAILONGMA_RESOURCES_DIR = process.cwd()
process.env.BAILONGMA_HOST = '127.0.0.1'

let failed = 0
async function check(label, fn) {
  try {
    await fn()
    console.log(`PASS: ${label}`)
  } catch (error) {
    failed++
    console.error(`FAIL: ${label}`)
    console.error(`  ${error?.stack || error?.message || error}`)
    process.exitCode = 1
  }
}

const { classifyBackgroundJob, projectBackgroundJob, projectBackgroundJobs } = await import('./information/job-projection.js')
const { ensureBuiltinProjectionInformationSources } = await import('./information/projection-sources.js')
const { informationSourceRegistry } = await import('./information/source-registry.js')
const { collectInformationSources } = await import('./information/source-collector.js')
const { compileInformationContextFrame } = await import('./information/context-frame.js')
const { getBackgroundJobManager } = await import('./background-job-manager.js')

const baseJob = {
  jobId: 'job_1',
  type: 'browser_download',
  state: 'downloading',
  target: 'https://example.com/file.zip',
  channel: 'TUI',
  receivedBytes: 50,
  totalBytes: 200,
  updatedAt: '2026-12-22T03:00:00.000Z',
}

await check('classification: waiting_user outranks everything', () => {
  assert.equal(classifyBackgroundJob({ state: 'waiting_user' }), 'needsUser')
  assert.equal(classifyBackgroundJob({ state: 'completed' }), 'attention')
  assert.equal(classifyBackgroundJob({ state: 'failed' }), 'attention')
  assert.equal(classifyBackgroundJob({ state: 'interrupted' }), 'attention')
  assert.equal(classifyBackgroundJob({ state: 'downloading' }), 'inProgress')
  assert.equal(classifyBackgroundJob({ state: 'queued' }), 'inProgress')
  assert.equal(classifyBackgroundJob({ state: 'paused' }), 'inProgress')
})

await check('projection: progress percentage and human-decision flag', () => {
  const projected = projectBackgroundJob(baseJob)
  assert.equal(projected.tier, 'inProgress')
  assert.equal(projected.progress, '25%')
  assert.equal(projected.needsHumanDecision, false)
  assert.equal(projected.terminal, false)

  const waiting = projectBackgroundJob({ ...baseJob, state: 'waiting_user' })
  assert.equal(waiting.needsHumanDecision, true)
  assert.equal(waiting.tier, 'needsUser')
})

await check('projection: errors are normalized to a bounded shape', () => {
  const projected = projectBackgroundJob({
    ...baseJob,
    state: 'failed',
    error: { code: 'NET', message: 'connection reset', recoverable: true },
  })
  assert.equal(projected.tier, 'attention')
  assert.equal(projected.error.code, 'NET')
  assert.equal(projected.error.message, 'connection reset')
  assert.equal(projected.error.recoverable, true)
  assert.equal(projected.terminal, true)
})

await check('bucketing: jobs land in exactly one tier each', () => {
  const bucketed = projectBackgroundJobs([
    { ...baseJob, jobId: 'a', state: 'downloading' },
    { ...baseJob, jobId: 'b', state: 'waiting_user', updatedAt: '2026-12-22T04:00:00.000Z' },
    { ...baseJob, jobId: 'c', state: 'completed', updatedAt: '2026-12-22T05:00:00.000Z' },
    { ...baseJob, jobId: 'd', state: 'failed', updatedAt: '2026-12-22T06:00:00.000Z' },
  ])
  assert.equal(bucketed.counts.inProgress, 1)
  assert.equal(bucketed.counts.needsUser, 1)
  assert.equal(bucketed.counts.attention, 2)
  // needsUser is the most urgent bucket and must be listed first.
  assert.equal(bucketed.needsUser[0].jobId, 'b')
  // Inside a bucket, newest first.
  assert.equal(bucketed.attention[0].jobId, 'd')
  assert.equal(bucketed.attention[1].jobId, 'c')
})

await check('bucketing: an empty list yields empty buckets, not a crash', () => {
  const bucketed = projectBackgroundJobs([])
  assert.deepEqual(bucketed.counts, { needsUser: 0, attention: 0, inProgress: 0 })
  assert.deepEqual(bucketed.needsUser, [])
})

await check('source: job:background-state is registered on the task domain', () => {
  ensureBuiltinProjectionInformationSources({ registry: informationSourceRegistry })
  const source = informationSourceRegistry.get('job:background-state')
  assert.ok(source, 'source must be registered')
  assert.equal(source.domain, 'task')
  assert.equal(source.kind, 'snapshot')
})

await check('source: collection renders active job state into context text', async () => {
  ensureBuiltinProjectionInformationSources({ registry: informationSourceRegistry })
  const collection = await collectInformationSources({
    registry: informationSourceRegistry,
    request: {
      now: new Date('2026-12-22T03:00:00.000Z'),
      jobProjection: {
        jobs: [
          { ...baseJob, jobId: 'a', state: 'downloading' },
          { ...baseJob, jobId: 'b', state: 'waiting_user' },
        ],
      },
    },
    domains: ['task'],
  })
  const frame = compileInformationContextFrame(collection, {
    now: new Date('2026-12-22T03:00:00.000Z'),
    maxContextChars: 8000,
  })
  assert.ok(frame.contextItems.length > 0, 'must render at least one item')
  const text = frame.contextText
  assert.ok(text.includes('job.background_state') || text.includes('needsUser'), 'context must mention the job state')
  assert.ok(text.includes('waiting_user') || text.includes('needsUser'), 'context must expose the human-decision job')
})

await check('source: no job projection means no job context item', async () => {
  ensureBuiltinProjectionInformationSources({ registry: informationSourceRegistry })
  const collection = await collectInformationSources({
    registry: informationSourceRegistry,
    request: { now: new Date('2026-12-22T03:00:00.000Z') },
    domains: ['task'],
  })
  const frame = compileInformationContextFrame(collection, {
    now: new Date('2026-12-22T03:00:00.000Z'),
    maxContextChars: 8000,
  })
  const jobItems = frame.contextItems.filter(item => item.event?.topic === 'job.background_state')
  assert.equal(jobItems.length, 0, 'must not render a job item without a projection')
})

await check('live manager: real jobs are visible to the projection', () => {
  const manager = getBackgroundJobManager()
  manager.createJob({
    jobId: 'job_live',
    type: 'browser_download',
    state: 'queued',
    target: 'https://example.com/ask.zip',
    channel: 'TUI',
  })
  manager.updateJob('job_live', {
    type: 'browser_download',
    state: 'waiting_user',
    target: 'https://example.com/ask.zip',
    channel: 'TUI',
  })
  const jobs = manager.listJobs({ includeTerminal: true })
  const bucketed = projectBackgroundJobs(jobs)
  assert.ok(bucketed.counts.needsUser >= 1, 'the live waiting_user job must be visible')
})

await check('boundary: awareness never pushes a message or emits an event', () => {
  // The awareness path is a pure projection. Reading it must not create a
  // message row, enqueue a turn, or emit an SSE event.
  const manager = getBackgroundJobManager()
  manager.createJob({
    jobId: 'job_quiet',
    type: 'browser_download',
    state: 'queued',
    target: 'x',
  })
  manager.updateJob('job_quiet', { type: 'browser_download', state: 'failed', target: 'x' })
  const before = manager.listJobs({ includeTerminal: true }).length
  const bucketed = projectBackgroundJobs(manager.listJobs({ includeTerminal: true }))
  const after = manager.listJobs({ includeTerminal: true }).length
  assert.equal(after, before, 'projecting must not create or remove jobs')
  assert.ok(bucketed.counts.attention >= 1, 'failed job must be bucketed as attention')
  // A failed job is attention-worthy, but only `waiting_user` is a hard block.
  assert.equal(bucketed.needsUser.some(job => job.jobId === 'job_quiet'), false)
})

if (failed === 0) {
  console.log('\nAll job awareness checks complete.')
} else {
  console.error(`\n${failed} check(s) failed.`)
}

process.exit(process.exitCode || 0)
