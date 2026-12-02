import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as checkJobs from '../lib/check-jobs'
import * as runStudiesModule from '../lib/run-studies'

vi.mock('../lib/check-jobs')
vi.mock('../lib/run-studies')

describe('poll', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        vi.resetModules()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('polls each cycle on its own configured interval', async () => {
        process.env.POLL_STUDIES_INTERVAL_SECONDS = '5'
        process.env.POLL_ERRORED_JOBS_INTERVAL_SECONDS = '7'

        await import('./poll')

        expect(runStudiesModule.runStudies).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(5000)
        expect(runStudiesModule.runStudies).toHaveBeenCalledWith({ ignoreAWSJobs: false })
        expect(checkJobs.checkForErroredJobs).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(2000)
        expect(checkJobs.checkForErroredJobs).toHaveBeenCalledOnce()
    })

    it('falls back to the default intervals', async () => {
        delete process.env.POLL_STUDIES_INTERVAL_SECONDS
        delete process.env.POLL_ERRORED_JOBS_INTERVAL_SECONDS

        await import('./poll')

        await vi.advanceTimersByTimeAsync(30_000)
        expect(runStudiesModule.runStudies).toHaveBeenCalledOnce()
        expect(checkJobs.checkForErroredJobs).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(30_000)
        expect(checkJobs.checkForErroredJobs).toHaveBeenCalledOnce()
    })

    describe.each(['POLL_STUDIES_INTERVAL_SECONDS', 'POLL_ERRORED_JOBS_INTERVAL_SECONDS'])('%s', (name) => {
        it.each(['', ' 5', '05', 'abc', '5s', '0', '-5', '1.5', '2147484'])('fails at startup on %j', async (value) => {
            process.env[name] = value

            await expect(import('./poll')).rejects.toThrow(`${name} must be a positive integer of at most 2147483`)
        })
    })

    it('accepts the largest interval the timer can hold', async () => {
        process.env.POLL_STUDIES_INTERVAL_SECONDS = '2147483'
        process.env.POLL_ERRORED_JOBS_INTERVAL_SECONDS = '2147483'

        await import('./poll')

        await vi.advanceTimersByTimeAsync(2147483000 - 1)
        expect(runStudiesModule.runStudies).not.toHaveBeenCalled()
        expect(checkJobs.checkForErroredJobs).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1)
        expect(runStudiesModule.runStudies).toHaveBeenCalledOnce()
        expect(checkJobs.checkForErroredJobs).toHaveBeenCalledOnce()
    })

    it('keeps polling after a cycle rejects', async () => {
        process.env.POLL_STUDIES_INTERVAL_SECONDS = '5'
        vi.mocked(runStudiesModule.runStudies).mockRejectedValue(new Error('BMA unreachable'))

        await import('./poll')

        await vi.advanceTimersByTimeAsync(5000)
        await vi.advanceTimersByTimeAsync(5000)

        expect(runStudiesModule.runStudies).toHaveBeenCalledTimes(2)
    })

    it('fails at startup on an invalid research Job config', async () => {
        process.env.DEPLOYMENT_ENVIRONMENT = 'KUBERNETES'
        process.env.RESEARCH_CONTAINER_RESOURCES = 'not json'

        await expect(import('./poll')).rejects.toThrow('RESEARCH_CONTAINER_RESOURCES is not valid JSON')
    })
})
