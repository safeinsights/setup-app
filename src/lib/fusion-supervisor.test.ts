import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TUNNEL_URL, fusionJob, hubJob, localStatus, useOrgKey } from '@/tests/fusion.helpers'
import { managementAppGetJobStatus, toaUpdateJobStatus } from './api'
import { BROKER_DEFAULTS, readLocalStatus, runBroker, type BrokerEnd } from './fusion-broker'
import { provisionTunnel } from './fusion-provision'
import { FusionSupervisor, supervisorOptions, type TunnelLocation } from './fusion-supervisor'

vi.mock('./api', () => ({ managementAppGetJobStatus: vi.fn(), toaUpdateJobStatus: vi.fn() }))
vi.mock('./fusion-broker', async (original) => ({
    ...(await original<typeof import('./fusion-broker')>()),
    readLocalStatus: vi.fn(),
    runBroker: vi.fn(),
}))
vi.mock('./fusion-provision', async (original) => ({
    ...(await original<typeof import('./fusion-provision')>()),
    provisionTunnel: vi.fn(),
}))

const options = () => ({ ...BROKER_DEFAULTS, pollMs: 1, requestTimeoutMs: 50, startTimeoutMs: 40, startPollMs: 1 })
const running: TunnelLocation = { state: 'running', url: TUNNEL_URL }
const unconfigured = localStatus(null)
const configured = localStatus({})

describe('FusionSupervisor', () => {
    let supervisor: FusionSupervisor
    let brokerEnds: Array<(end: BrokerEnd) => void>

    beforeEach(() => {
        useOrgKey()
        vi.spyOn(console, 'log').mockImplementation(() => {})
        supervisor = new FusionSupervisor(options)
        brokerEnds = []
        vi.mocked(runBroker).mockImplementation(() => new Promise((resolve) => brokerEnds.push(resolve)))
        vi.mocked(readLocalStatus).mockResolvedValue(unconfigured)
        vi.mocked(provisionTunnel).mockResolvedValue()
        vi.mocked(toaUpdateJobStatus).mockResolvedValue({ success: true })
    })

    const settle = () => new Promise((resolve) => setTimeout(resolve, 10))
    const endBrokers = async (end: BrokerEnd) => {
        brokerEnds.forEach((finish) => finish(end))
        await supervisor.idle()
    }

    it('provisions an unconfigured tunnel with its own tokens, then brokers the leg', async () => {
        const job = fusionJob()
        const locate = vi.fn().mockResolvedValue(running)

        supervisor.ensure(job, locate)
        await settle()

        const [endpoint, request] = vi.mocked(provisionTunnel).mock.calls[0]
        expect(endpoint.url).toBe(TUNNEL_URL)
        expect(request).toMatchObject({ studyId: job.studyId, jobId: job.jobId, leg: job.fusion.legs[0] })
        expect(request.localApiToken).not.toBe(endpoint.provisionToken)
        expect(vi.mocked(runBroker).mock.calls[0][0]).toEqual(endpoint)
        expect(vi.mocked(runBroker).mock.calls[0][1]).toMatchObject({
            legId: 'leg-a',
            role: 'source',
            peerOrgSlug: 'dp-b',
        })
        expect(supervisor.brokerCount()).toBe(1)
        expect(supervisor.isServing(job.jobId)).toBe(true)
        expect(supervisor.isServing('another-job')).toBe(false)

        await endBrokers({ reason: 'terminal', state: 'CLOSED' })
        expect(supervisor.brokerCount()).toBe(0)
        expect(toaUpdateJobStatus).not.toHaveBeenCalled()
    })

    it('runs one broker per leg of a hub, each against its own tunnel', async () => {
        supervisor.ensure(hubJob(), vi.fn().mockResolvedValue(running))
        await settle()

        expect(supervisor.brokerCount()).toBe(2)
        const tokens = vi.mocked(runBroker).mock.calls.map(([endpoint]) => endpoint.provisionToken)
        expect(new Set(tokens).size).toBe(2)
        expect(vi.mocked(runBroker).mock.calls.map(([, leg]) => leg.peerOrgSlug)).toEqual(['dp-a', 'dp-b'])
        await endBrokers({ reason: 'terminal', state: 'CLOSED' })
    })

    it('serves a leg once, however often it is asked, and not again after it ended', async () => {
        const job = fusionJob()
        const locate = vi.fn().mockResolvedValue(running)

        supervisor.ensure(job, locate)
        supervisor.ensure(job, locate)
        await settle()
        expect(runBroker).toHaveBeenCalledOnce()

        await endBrokers({ reason: 'terminal', state: 'CLOSED' })
        supervisor.ensure(job, locate)
        await settle()
        expect(runBroker).toHaveBeenCalledOnce()
    })

    it('picks a configured tunnel back up without provisioning it again', async () => {
        vi.mocked(readLocalStatus).mockResolvedValue(configured)

        supervisor.ensure(fusionJob(), vi.fn().mockResolvedValue(running))
        await settle()

        expect(provisionTunnel).not.toHaveBeenCalled()
        expect(runBroker).toHaveBeenCalledOnce()
        await endBrokers({ reason: 'shutdown', state: 'CHANNEL_UP' })
        expect(toaUpdateJobStatus).not.toHaveBeenCalled()
    })

    it('does not provision a tunnel that has already ended, and lets the broker collect its last report', async () => {
        vi.mocked(readLocalStatus).mockResolvedValue({ state: 'ERRORED' })

        supervisor.ensure(fusionJob(), vi.fn().mockResolvedValue(running))
        await settle()

        expect(provisionTunnel).not.toHaveBeenCalled()
        await endBrokers({ reason: 'tunnel_gone' })
    })

    it('waits for a tunnel that is still starting', async () => {
        const locate = vi
            .fn()
            .mockResolvedValueOnce({ state: 'pending' })
            .mockRejectedValueOnce(new Error('backend hiccup'))
            .mockResolvedValue(running)
        vi.mocked(readLocalStatus).mockRejectedValueOnce(new Error('not listening yet')).mockResolvedValue(unconfigured)

        supervisor.ensure(fusionJob(), locate)
        await settle()

        expect(locate.mock.calls.length).toBeGreaterThanOrEqual(4)
        expect(provisionTunnel).toHaveBeenCalledOnce()
        await endBrokers({ reason: 'terminal', state: 'CLOSED' })
    })

    it('reports the job as errored when a tunnel never starts', async () => {
        const job = fusionJob()

        supervisor.ensure(job, vi.fn().mockResolvedValue({ state: 'pending' }))
        await supervisor.idle()

        expect(toaUpdateJobStatus).toHaveBeenCalledWith(job.jobId, {
            status: 'JOB-ERRORED',
            message: 'Fusion tunnel for dp-b failed: tunnel did not start in time',
        })
        expect(runBroker).not.toHaveBeenCalled()
    })

    it('reports the job as errored when provisioning fails', async () => {
        vi.mocked(provisionTunnel).mockRejectedValue(new Error('tunnel configure returned 409'))

        supervisor.ensure(fusionJob(), vi.fn().mockResolvedValue(running))
        await supervisor.idle()

        expect(vi.mocked(toaUpdateJobStatus).mock.calls[0][1]).toEqual({
            status: 'JOB-ERRORED',
            message: 'Fusion tunnel for dp-b failed: tunnel configure returned 409',
        })
    })

    it.each([
        ['ERRORED', { reason: 'terminal', state: 'ERRORED' }],
        ['LIMIT_EXCEEDED', { reason: 'terminal', state: 'LIMIT_EXCEEDED' }],
    ] as const)('reports the job as errored when a leg ends %s', async (why, end) => {
        supervisor.ensure(fusionJob(), vi.fn().mockResolvedValue(running))
        await settle()
        await endBrokers(end)

        expect(vi.mocked(toaUpdateJobStatus).mock.calls[0][1]).toEqual({
            status: 'JOB-ERRORED',
            message: `Fusion tunnel for dp-b failed: ${why}`,
        })
    })

    it.each([
        [{ state: 'exited', exitCode: 0 }, undefined],
        [{ state: 'exited', exitCode: 1 }, 'tunnel exited with code 1'],
        [{ state: 'exited' }, 'tunnel exited with code unknown'],
        [{ state: 'pending' }, 'tunnel is gone'],
    ] as const)('goes by the exit of a tunnel that left no final report: %j', async (after, why) => {
        const locate = vi.fn().mockResolvedValueOnce(running).mockResolvedValue(after)

        supervisor.ensure(fusionJob(), locate)
        await settle()
        await endBrokers({ reason: 'tunnel_gone' })

        if (why === undefined) expect(toaUpdateJobStatus).not.toHaveBeenCalled()
        else
            expect(vi.mocked(toaUpdateJobStatus).mock.calls[0][1]).toMatchObject({
                message: expect.stringContaining(why),
            })
    })

    it('calls a vanished tunnel gone when the backend cannot say what became of it', async () => {
        const locate = vi.fn().mockResolvedValueOnce(running).mockRejectedValue(new Error('backend down'))

        supervisor.ensure(fusionJob(), locate)
        await settle()
        await endBrokers({ reason: 'tunnel_gone' })

        expect(vi.mocked(toaUpdateJobStatus).mock.calls[0][1]).toMatchObject({
            message: 'Fusion tunnel for dp-b failed: tunnel is gone',
        })
    })

    it('finds a tunnel that already exited cleanly and brokers nothing', async () => {
        supervisor.ensure(fusionJob(), vi.fn().mockResolvedValue({ state: 'exited', exitCode: 0 }))
        await supervisor.idle()

        expect(runBroker).not.toHaveBeenCalled()
        expect(toaUpdateJobStatus).not.toHaveBeenCalled()
    })

    it('keeps going when the failure cannot be reported', async () => {
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(toaUpdateJobStatus).mockRejectedValue(new Error('TOA is down'))

        supervisor.ensure(fusionJob(), vi.fn().mockResolvedValue({ state: 'exited', exitCode: 2 }))
        await supervisor.idle()

        expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('TOA is down'))
        expect(supervisor.brokerCount()).toBe(0)
    })

    it('remembers which jobs are listed, forgets ended legs of the others, and logs its health', async () => {
        const log = vi.mocked(console.log)
        const job = fusionJob()
        supervisor.reconcile([job])
        expect(supervisor.isListed(job.jobId)).toBe(true)
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual({
            event: 'fusion.supervisor',
            jobs: 1,
            brokers: 0,
        })

        const locate = vi.fn().mockResolvedValue({ state: 'exited', exitCode: 0 })
        supervisor.ensure(job, locate)
        await supervisor.idle()

        // Still listed: the ended leg is not served again
        supervisor.reconcile([job])
        supervisor.ensure(job, locate)
        expect(locate).toHaveBeenCalledOnce()

        // Delisted, then listed again as a new run would be: served afresh
        supervisor.reconcile([])
        expect(supervisor.isListed(job.jobId)).toBe(false)
        supervisor.ensure(job, locate)
        await supervisor.idle()
        expect(locate).toHaveBeenCalledTimes(2)
    })

    it('wants a source log without asking, and a destination log only once its results are in', async () => {
        vi.mocked(managementAppGetJobStatus).mockReset()
        expect(await supervisor.wantsLogUpload('source-job', 'source')).toBe(true)
        expect(managementAppGetJobStatus).not.toHaveBeenCalled()

        vi.mocked(managementAppGetJobStatus).mockResolvedValue({ status: 'RUN-COMPLETE' })
        expect(await supervisor.wantsLogUpload('done', 'destination')).toBe(true)
        expect(supervisor.needsLogUpload('done')).toBe(true)

        // Without results the log would be recorded as a failure, so it is given up, and not asked about again
        vi.mocked(managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' })
        expect(await supervisor.wantsLogUpload('empty', 'destination')).toBe(false)
        expect(await supervisor.wantsLogUpload('empty', 'destination')).toBe(false)
        expect(managementAppGetJobStatus).toHaveBeenCalledTimes(2)

        supervisor.markLogUploaded('source-job')
        expect(await supervisor.wantsLogUpload('source-job', 'source')).toBe(false)
    })

    it('asks again next time when the status of a destination cannot be read', async () => {
        vi.mocked(managementAppGetJobStatus).mockRejectedValue(new Error('BMA unavailable'))
        await expect(supervisor.wantsLogUpload('job', 'destination')).rejects.toThrow('BMA unavailable')
        expect(supervisor.needsLogUpload('job')).toBe(true)
    })

    it('sends a log once, and remembers that for a day', () => {
        vi.useFakeTimers()
        try {
            expect(supervisor.needsLogUpload('job')).toBe(true)
            supervisor.markLogUploaded('job')
            expect(supervisor.needsLogUpload('job')).toBe(false)

            vi.advanceTimersByTime(23 * 3600 * 1000)
            supervisor.reconcile([])
            expect(supervisor.needsLogUpload('job')).toBe(false)

            vi.advanceTimersByTime(2 * 3600 * 1000)
            supervisor.reconcile([])
            expect(supervisor.needsLogUpload('job')).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })
})

describe('supervisorOptions', () => {
    it('gives a tunnel ten minutes to start unless told otherwise', () => {
        expect(supervisorOptions()).toMatchObject({ ...BROKER_DEFAULTS, startTimeoutMs: 600_000, startPollMs: 5_000 })

        process.env.FUSION_TUNNEL_START_TIMEOUT_SECONDS = '90'
        expect(supervisorOptions().startTimeoutMs).toBe(90_000)

        process.env.FUSION_TUNNEL_START_TIMEOUT_SECONDS = ''
        expect(supervisorOptions().startTimeoutMs).toBe(600_000)

        process.env.FUSION_TUNNEL_START_TIMEOUT_SECONDS = 'soon'
        expect(() => supervisorOptions()).toThrow('must be a positive integer')
    })
})
