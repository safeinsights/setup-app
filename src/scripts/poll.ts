import { checkForErroredJobs } from '../lib/check-jobs'
import { runStudies } from '../lib/run-studies'
import { createResilientCycle } from '../lib/poller'
import { getResearchJobConfig } from '../lib/kube'

if (process.env.DEPLOYMENT_ENVIRONMENT === 'KUBERNETES') {
    getResearchJobConfig()
}

// setInterval delays above 2^31-1 ms overflow and fire after 1 ms instead
const MAX_INTERVAL_SECONDS = Math.floor(2147483647 / 1000)

function intervalSeconds(name: string, defaultSeconds: number): number {
    const value = process.env[name]
    if (value === undefined) return defaultSeconds
    if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_INTERVAL_SECONDS) {
        throw new Error(`${name} must be a positive integer of at most ${MAX_INTERVAL_SECONDS}`)
    }
    return Number(value)
}

const pollStudiesInterval = intervalSeconds('POLL_STUDIES_INTERVAL_SECONDS', 30)
const pollForErroredJobsInterval = intervalSeconds('POLL_ERRORED_JOBS_INTERVAL_SECONDS', 60)

console.log('Polling interval for studies:', pollStudiesInterval)
console.log('Polling interval for failed jobs:', pollForErroredJobsInterval)

const pollStudies = createResilientCycle('runStudies', async () => {
    console.log(`Polling management app at ${new Date()}`)
    await runStudies({ ignoreAWSJobs: false })
})

const pollForErroredJobs = createResilientCycle('checkForErroredJobs', async () => {
    console.log(`Polling for errored jobs at ${new Date()}`)
    await checkForErroredJobs()
})

// Poll for studies every 30 seconds by default
setInterval(pollStudies, pollStudiesInterval * 1000)

// Poll for errored tasks every 60 seconds by default
setInterval(pollForErroredJobs, pollForErroredJobsInterval * 1000)
