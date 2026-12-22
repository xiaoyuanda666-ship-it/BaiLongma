// End-to-end check: does the background job state actually reach the prompt?
//
// Run: ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron src/test-job-awareness-e2e.js

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'blm-job-e2e-'))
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

const { getBackgroundJobManager } = await import('./background-job-manager.js')
const { ensureBuiltinProjectionInformationSources } = await import('./information/projection-sources.js')
const { ensureBuiltinRuntimeInformationSources } = await import('./information/runtime-sources.js')
const { informationSourceRegistry } = await import('./information/source-registry.js')
const { collectInformationSources } = await import('./information/source-collector.js')
const { compileInformationContextFrame } = await import('./information/context-frame.js')
const { applyInformationSourceRender, renderInformationSourceContext } = await import('./information/source-renderer.js')

// The job manager is a process singleton; put a job in it the way the real
// download runner would.
const manager = getBackgroundJobManager()
manager.createJob({
  jobId: 'job_e2e_wait',
  type: 'browser_download',
  state: 'queued',
  target: 'https://example.com/invoice.pdf',
  channel: 'TUI',
})
manager.updateJob('job_e2e_wait', { state: 'waiting_user' })

await check('render: the task domain renders the waiting_user job', async () => {
  ensureBuiltinRuntimeInformationSources({ registry: informationSourceRegistry })
  ensureBuiltinProjectionInformationSources({ registry: informationSourceRegistry })

  const request = {
    now: new Date(),
    jobProjection: { jobs: manager.listJobs({ includeTerminal: true }) },
    taskProjection: { task: '', steps: [] },
  }

  const collection = await collectInformationSources({
    registry: informationSourceRegistry,
    request,
    domains: ['task'],
  })
  const frame = compileInformationContextFrame(
    { candidates: collection.candidates },
    { now: new Date(), maxContextChars: 8000 },
  )
  const jobItems = frame.contextItems.filter(item => item.event?.topic === 'job.background_state')
  assert.equal(jobItems.length, 1, 'exactly one job state item')
  const payload = jobItems[0].event.payload
  assert.equal(payload.active, true)
  assert.equal(payload.counts.needsUser, 1)
  assert.equal(payload.needsUser[0].state, 'waiting_user')
  assert.equal(payload.needsUser[0].needsHumanDecision, true)
  assert.ok(frame.contextText.includes('waiting_user'), 'context text must name the waiting state')
  console.log('    --- rendered context text ---')
  console.log(frame.contextText.split('\n').map(line => `    ${line}`).join('\n'))
})

await check('render: the domain gate keeps job context out when task domain is off', async () => {
  const result = await renderInformationSourceContext({
    registry: informationSourceRegistry,
    request: {
      now: new Date(),
      jobProjection: { jobs: manager.listJobs({ includeTerminal: true }) },
      taskProjection: { task: '', steps: [] },
    },
    domains: ['runtime'],
    legacyComponents: [],
  })
  assert.equal(result.rendered, true, 'runtime domain still renders')
  assert.ok(!result.contextText.includes('waiting_user'), 'job state must not leak into the runtime domain')
})

await check('render: applyInformationSourceRender passes the job context through', async () => {
  const rendered = await renderInformationSourceContext({
    registry: informationSourceRegistry,
    request: {
      now: new Date(),
      jobProjection: { jobs: manager.listJobs({ includeTerminal: true }) },
      taskProjection: { task: '', steps: [] },
    },
    domains: ['task'],
    legacyComponents: [],
  })
  assert.equal(rendered.rendered, true)
  const applied = applyInformationSourceRender(
    { components: {}, contextArgs: {}, informationContextText: '' },
    rendered,
  )
  assert.ok(applied.informationContextText.includes('waiting_user'), 'applied context must carry the job state')
})

if (failed === 0) {
  console.log('\nAll job awareness e2e checks complete.')
} else {
  console.error(`\n${failed} check(s) failed.`)
}

process.exit(process.exitCode || 0)
