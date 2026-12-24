import { managementAppGetJobStatus, toaUpdateJobStatus } from './api'
import { brokerOptionsFromEnv, readLocalStatus, runBroker, type BrokerOptions } from './fusion-broker'
import { planFusionJob, type FusionJobRef, type TunnelPlan } from './fusion-plan'
import { legRef, provisionTunnel } from './fusion-provision'
import { TERMINAL_STATES, type LocalStatusResponse } from './fusion-schemas'
import { errorMessage } from './utils'

// Where a backend says one tunnel of a job is. `url` is its provisioning API as the Setup App reaches it.
export type TunnelLocation =
    { state: 'pending' } | { state: 'running'; url: string } | { state: 'exited'; exitCode?: number }

export type TunnelLocator = (job: FusionJobRef, tunnel: TunnelPlan) => Promise<TunnelLocation>

// How a leg ended, in words the Management App may show: a state or a reason, never a tunnel's own text
type LegOutcome = { ok: true } | { ok: false; why: string }

const LOG_SENT_MEMORY_MS = 24 * 3600 * 1000

const legKey = (jobId: string, legId: string) => `${jobId}:${legId}`
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// `startPollMs` is how often a backend is asked where a tunnel is while it starts, which on ECS is an
// AWS call each time.
export type SupervisorOptions = BrokerOptions & { startTimeoutMs: number; startPollMs: number }

// Holds the broker loops, one per leg of every fusion job this enclave is running. It keeps no state
// that cannot be rebuilt: each poll hands it the jobs the Management App lists, and for a leg it is
// not serving it finds the tunnel, provisions it only if it answers as unconfigured, and brokers. A
// restarted Setup App therefore picks every live leg back up without minting it a new identity.
export class FusionSupervisor {
    private readonly serving = new Map<string, Promise<void>>()
    private readonly ended = new Set<string>()
    private readonly logsSent = new Map<string, number>()
    private listed = new Set<string>()

    constructor(private readonly options: () => SupervisorOptions = supervisorOptions) {}

    // Called once per poll with every fusion job the Management App lists for this organization
    reconcile(jobs: FusionJobRef[]): void {
        this.listed = new Set(jobs.map((job) => job.jobId))
        for (const key of this.ended) {
            if (!this.listed.has(key.split(':')[0])) this.ended.delete(key)
        }
        // Kept past the job's own end: ECS shows a stopped task for about an hour after it
        for (const [jobId, sentAt] of this.logsSent) {
            if (Date.now() - sentAt > LOG_SENT_MEMORY_MS) this.logsSent.delete(jobId)
        }
        // The health signal: an operator tells a stalled study from a stopped Setup App by this line
        console.log(JSON.stringify({ event: 'fusion.supervisor', jobs: jobs.length, brokers: this.serving.size }))
    }

    // A job's containers are kept while the Management App lists it: removing them earlier would make
    // the next poll launch the job a second time.
    isListed(jobId: string): boolean {
        return this.listed.has(jobId)
    }

    isServing(jobId: string): boolean {
        return [...this.serving.keys()].some((key) => key.startsWith(`${jobId}:`))
    }

    // A job's log goes up once. Forgotten by a restart, after which it goes up once more.
    needsLogUpload(jobId: string): boolean {
        return !this.logsSent.has(jobId)
    }

    // Whether the log of a research container that ended cleanly goes up now. A source's always does:
    // it is all a source delivers. A destination's is kept by the Management App only once its results
    // are in, and a log ahead of them would be recorded as a failed run, so without them it is not sent.
    async wantsLogUpload(jobId: string, role: unknown): Promise<boolean> {
        if (!this.needsLogUpload(jobId)) return false
        if (role === 'source') return true
        const { status } = await managementAppGetJobStatus(jobId)
        if (status === 'RUN-COMPLETE') return true
        console.log(JSON.stringify({ event: 'fusion.destination-log-skipped', jobId }))
        this.markLogUploaded(jobId)
        return false
    }

    markLogUploaded(jobId: string): void {
        this.logsSent.set(jobId, Date.now())
    }

    brokerCount(): number {
        return this.serving.size
    }

    ensure(job: FusionJobRef, locate: TunnelLocator): void {
        for (const tunnel of planFusionJob(job).tunnels) {
            const key = legKey(job.jobId, tunnel.leg.legId)
            if (this.serving.has(key) || this.ended.has(key)) continue
            const served = this.serveLeg(job, tunnel, locate)
                .catch((error: unknown): LegOutcome => ({ ok: false, why: errorMessage(error) }))
                .then(async (outcome) => {
                    this.serving.delete(key)
                    this.ended.add(key)
                    const event = { event: 'fusion.leg_ended', jobId: job.jobId, legId: tunnel.leg.legId }
                    console.log(JSON.stringify({ ...event, ...outcome }))
                    if (outcome.ok) return
                    await toaUpdateJobStatus(job.jobId, {
                        status: 'JOB-ERRORED',
                        message: `Fusion tunnel for ${tunnel.leg.peerOrgSlug} failed: ${outcome.why}`,
                    })
                })
                .catch((error: unknown) => {
                    console.error(`Failed to report the end of fusion leg ${key}. Cause: ${errorMessage(error)}`)
                })
            this.serving.set(key, served)
        }
    }

    // For tests and a clean shutdown: resolves when no leg is being served
    async idle(): Promise<void> {
        while (this.serving.size > 0) await Promise.all(this.serving.values())
    }

    private async serveLeg(job: FusionJobRef, tunnel: TunnelPlan, locate: TunnelLocator): Promise<LegOutcome> {
        const options = this.options()
        const endpoint = (url: string) => ({ url, provisionToken: tunnel.provisionToken })
        const exited = (exitCode?: number): LegOutcome =>
            exitCode === 0 ? { ok: true } : { ok: false, why: `tunnel exited with code ${exitCode ?? 'unknown'}` }

        // A tunnel takes as long to answer as its container takes to start, which on ECS is minutes
        const deadline = Date.now() + options.startTimeoutMs
        let url: string | undefined
        let status: LocalStatusResponse | undefined
        while (!status) {
            const location = await locate(job, tunnel).catch((): TunnelLocation => ({ state: 'pending' }))
            if (location.state === 'exited') return exited(location.exitCode)
            if (location.state === 'running') {
                url = location.url
                status = await readLocalStatus(endpoint(url), options.requestTimeoutMs).catch(() => undefined)
            }
            if (status) break
            if (Date.now() >= deadline) return { ok: false, why: 'tunnel did not start in time' }
            await sleep(options.startPollMs)
        }
        const target = endpoint(url as string)

        // Configured and live: left as it is, since provisioning again would cost the leg its identity
        if (!status.report && !TERMINAL_STATES.has(status.state)) {
            await provisionTunnel(target, {
                studyId: job.studyId,
                jobId: job.jobId,
                leg: tunnel.leg,
                localApiToken: tunnel.localApiToken,
            })
            console.log(JSON.stringify({ event: 'fusion.provisioned', jobId: job.jobId, legId: tunnel.leg.legId }))
        }

        const end = await runBroker(
            target,
            legRef({ studyId: job.studyId, jobId: job.jobId, leg: tunnel.leg }),
            options,
        )
        if (end.state === 'CLOSED') return { ok: true }
        // Stopped from outside, by this app once the research container was gone or by the platform.
        // The research container's own exit decides the job then.
        if (end.reason === 'shutdown') return { ok: true }
        if (end.state) return { ok: false, why: end.state }
        // Gone without a final report: its exit code is the last thing left to go by
        const location = await locate(job, tunnel).catch((): TunnelLocation => ({ state: 'pending' }))
        return location.state === 'exited' ? exited(location.exitCode) : { ok: false, why: 'tunnel is gone' }
    }
}

const startTimeoutMs = (): number => {
    const raw = process.env.FUSION_TUNNEL_START_TIMEOUT_SECONDS
    if (raw === undefined || raw === '') return 600_000
    if (!/^[1-9]\d*$/.test(raw)) throw new Error('FUSION_TUNNEL_START_TIMEOUT_SECONDS must be a positive integer')
    return Number(raw) * 1000
}

export const supervisorOptions = (): SupervisorOptions => ({
    ...brokerOptionsFromEnv(),
    startTimeoutMs: startTimeoutMs(),
    startPollMs: 5_000,
})

// One per process: the broker loops live as long as the poller does
export const fusionSupervisor = new FusionSupervisor()
