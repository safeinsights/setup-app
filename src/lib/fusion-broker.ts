import {
    forwardStatusReport,
    getPeerKey,
    getRelaySession,
    parseAs,
    tunnelRequest,
    type LegRef,
    type TunnelEndpoint,
} from './fusion-api'
import {
    LocalStatusResponseSchema,
    StatusAckResponseSchema,
    TERMINAL_STATES,
    type LocalStatusResponse,
    type StatusReport,
    type TunnelState,
} from './fusion-schemas'
import { errorMessage } from './utils'

// A tunnel reaches nothing but the relay, so for as long as its leg runs the Setup App does three
// things for it with the Management App: hands it the peer's key, replaces its relay token, and
// forwards its status. One loop per tunnel, on a tight enclave-local poll that makes no outside call
// unless the tunnel's answer asks for one. Ported from fusion-tunnel-app testing/fake-setup-app.ts.

export type BrokerOptions = {
    // Enclave-local poll of GET /local/status; also the cadence of every retry
    pollMs: number
    // Forward an unflagged report this often. Flagged ones go at once.
    statusIntervalMs: number
    // Fetch a replacement relay token this long before the current one expires
    tokenRefreshLeadMs: number
    // Give up once the tunnel has been unreachable for this many consecutive polls
    maxUnreachablePolls: number
    // Longest wait between deliveries the tunnel keeps refusing, doubling from pollMs
    refusalRetryMaxMs: number
    requestTimeoutMs: number
}

// The poll plus the slowest Management App call has to stay under the tunnel's 30 s wait for its
// final report to be acknowledged.
export const BROKER_DEFAULTS: BrokerOptions = Object.freeze({
    pollMs: 1_000,
    statusIntervalMs: 60_000,
    tokenRefreshLeadMs: 120_000,
    maxUnreachablePolls: 10,
    refusalRetryMaxMs: 60_000,
    requestTimeoutMs: 5_000,
})

const positiveIntEnv = (name: string, fallback: number): number => {
    const raw = process.env[name]
    if (raw === undefined || raw === '') return fallback
    if (!/^[1-9]\d*$/.test(raw)) throw new Error(`${name} must be a positive integer`)
    return Number(raw)
}

export const brokerOptionsFromEnv = (): BrokerOptions => ({
    ...BROKER_DEFAULTS,
    pollMs: positiveIntEnv('FUSION_BROKER_POLL_MS', BROKER_DEFAULTS.pollMs),
    statusIntervalMs: positiveIntEnv('FUSION_BROKER_STATUS_INTERVAL_MS', BROKER_DEFAULTS.statusIntervalMs),
    tokenRefreshLeadMs: positiveIntEnv('FUSION_BROKER_TOKEN_REFRESH_LEAD_MS', BROKER_DEFAULTS.tokenRefreshLeadMs),
})

export type BrokerEnd = { reason: 'terminal' | 'shutdown' | 'tunnel_gone'; state?: TunnelState }

// Identifiers, states and counts only: nothing a tunnel wrote as free text is ever logged
const logEvent = (event: string, leg: LegRef, fields: Record<string, unknown> = {}) =>
    console.log(JSON.stringify({ event, jobId: leg.jobId, legId: leg.legId, ...fields }))

export const readLocalStatus = async (tunnel: TunnelEndpoint, timeoutMs?: number): Promise<LocalStatusResponse> => {
    const response = await tunnelRequest(tunnel, 'GET', '/local/status', undefined, timeoutMs)
    if (response.status !== 200) throw new Error(`local status returned ${response.status}`)
    return parseAs(LocalStatusResponseSchema, response)
}

// Resolves when the final report has been forwarded and acknowledged, or the tunnel is gone or was
// replaced. Nothing else stops it: a leg that is running always has a broker.
export const runBroker = (
    tunnel: TunnelEndpoint,
    leg: LegRef,
    options: BrokerOptions = BROKER_DEFAULTS,
): Promise<BrokerEnd> => {
    const local = (method: string, path: string, body?: unknown) =>
        tunnelRequest(tunnel, method, path, body, options.requestTimeoutMs)

    let finish!: (end: BrokerEnd) => void
    const done = new Promise<BrokerEnd>((resolve) => {
        finish = resolve
    })
    const end = (result: BrokerEnd) => {
        logEvent('fusion.broker_ended', leg, result)
        finish(result)
    }

    // The blob last handed to the tunnel and how that went. Compared whole, never by generation: the
    // number is unsigned, so trusting it would let one bad answer block every genuine key after it.
    let offered: { blob: string; status: number; tries: number; retryAt: number } | undefined
    let unreachable = 0
    let lastForwardAt = 0
    // Whether this tunnel has ever answered as configured; one that stops doing so was replaced
    let sawConfigured = false
    let replaced = false
    // Polls spent retrying a last report after the tunnel went away
    let orphanedPolls = 0
    // A flagged report not yet forwarded. Kept across polls, and after the tunnel is gone.
    let unsent: { report: StatusReport; seq?: number } | undefined
    // The flag last forwarded: the tunnel offers it again until the acknowledgement lands
    let forwardedSeq: number | undefined
    let unacked: number | undefined
    // The final report is forwarded; what is left is to acknowledge it, which lets the tunnel exit
    let ending: BrokerEnd | undefined
    // A refused relay token is not retried every poll: each try mints a session at the Management App
    let tokenRefusals = 0
    let tokenRetryAt = 0

    const backoff = (tries: number) => Math.min(options.pollMs * 2 ** tries, options.refusalRetryMaxMs)

    const brokerPeerKey = async (status: LocalStatusResponse): Promise<void> => {
        // Until the channel is up the peer may re-provision without the tunnel hearing of it, so keep
        // watching the directory; afterwards only when the tunnel raises the flag.
        const settled = status.state === 'CHANNEL_UP' || status.state === 'CLOSING'
        if (status.awaitingPeerGeneration === undefined && settled) return
        const blob = await getPeerKey(leg, options.requestTimeoutMs)
        if (!blob) return
        const key = JSON.stringify(blob)
        if (offered?.blob === key) {
            // Failed verification: the same bytes will fail again. Only a different blob is worth offering.
            if (offered.status === 422 || offered.status === 400) return
            if (offered.status === 200 && status.report?.peerGeneration === blob.generation) return
            // Refused for a reason that can pass, or since displaced in the tunnel by another key
            if (Date.now() < offered.retryAt) return
        }
        const delivered = await local('POST', '/local/peer-key', blob)
        const tries = offered?.blob === key ? offered.tries + 1 : 1
        offered = { blob: key, status: delivered.status, tries, retryAt: Date.now() + backoff(tries) }
        logEvent(delivered.status === 200 ? 'fusion.peer_key_delivered' : 'fusion.peer_key_refused', leg, {
            generation: blob.generation,
            status: delivered.status,
        })
    }

    const brokerRelayToken = async (status: LocalStatusResponse): Promise<void> => {
        // The relay refused the token the tunnel holds: replace it now, whatever its expiry claims
        if (!status.relayTokenRefused) {
            if (!status.relayTokenExpiresAt) return
            if (Date.parse(status.relayTokenExpiresAt) - options.tokenRefreshLeadMs > Date.now()) return
        }
        if (Date.now() < tokenRetryAt) return
        const session = await getRelaySession(leg, options.requestTimeoutMs)
        const delivered = await local('POST', '/local/relay-token', { relayToken: session.relayToken })
        if (delivered.status !== 200) {
            tokenRetryAt = Date.now() + backoff(++tokenRefusals)
            logEvent('fusion.relay_token_refused', leg, { status: delivered.status })
            return
        }
        tokenRefusals = 0
        logEvent('fusion.relay_token_delivered', leg, { expiresAt: session.relayTokenExpiresAt })
    }

    const forward = async (report: StatusReport): Promise<void> => {
        await forwardStatusReport(report, options.requestTimeoutMs)
        lastForwardAt = Date.now()
        logEvent('fusion.status_forwarded', leg, { state: report.state, reason: report.reason })
    }

    const acknowledge = async (): Promise<void> => {
        if (unacked === undefined) return
        const response = await local('POST', '/local/status/ack', { reportSeq: unacked })
        if (response.status !== 200) throw new Error(`status ack returned ${response.status}`)
        const { acknowledged } = parseAs(StatusAckResponseSchema, response)
        unacked = undefined
        // Overtaken on its way to the Management App, by the end of the leg or by more cap spend: the
        // tunnel has a newer final report, and the next poll collects it.
        if (!acknowledged) ending = undefined
    }

    const attempt = async (step: string, fn: () => Promise<void>): Promise<void> => {
        try {
            await fn()
        } catch (error) {
            logEvent('fusion.broker_request_failed', leg, { step, error: errorMessage(error) })
        }
    }

    const tick = async (): Promise<void> => {
        let status: LocalStatusResponse | undefined
        try {
            status = await readLocalStatus(tunnel, options.requestTimeoutMs)
            unreachable = 0
        } catch (error) {
            unreachable++
            logEvent('fusion.broker_request_failed', leg, { step: 'local-status', error: errorMessage(error) })
        }
        // The tunnel this broker was serving is gone and a fresh, unconfigured one answers in its place
        if (sawConfigured && status !== undefined && !status.report) replaced = true
        const report = status?.report
        if (status && report && !replaced) {
            sawConfigured = true
            if (!TERMINAL_STATES.has(status.state)) {
                await attempt('peer-key', () => brokerPeerKey(status))
                await attempt('relay-token', () => brokerRelayToken(status))
            }
            // A flag already forwarded keeps coming back until the acknowledgement lands; it is not
            // news. A fresher flagged report replaces an unsent one; an unflagged read never does.
            const flagged = report.reason !== 'interval' && status.reportSeq !== forwardedSeq
            if (flagged) unsent = { report, seq: status.reportSeq }
            else if (!unsent && Date.now() - lastForwardAt >= options.statusIntervalMs) {
                await attempt('status', () => forward(report))
            }
        }
        // Every poll, whatever the read did: the tunnel may be gone and this its last report
        if (unsent) {
            const sending = unsent
            let sent = false
            await attempt('status', async () => {
                await forward(sending.report)
                sent = true
            })
            if (sent) {
                unsent = undefined
                forwardedSeq = sending.seq
                unacked = sending.seq
                const { terminal, reason, state } = sending.report
                if (terminal) ending = { reason: 'terminal', state }
                else if (reason === 'shutdown') ending = { reason: 'shutdown', state }
            }
        }
        const reachable = !!status?.report && !replaced
        if (ending) {
            // The tunnel holds its exit for this acknowledgement; one already gone needs none
            if (reachable) await attempt('status-ack', acknowledge)
            else unacked = undefined
            if (ending && unacked === undefined) return end(ending)
        }
        if (replaced || unreachable >= options.maxUnreachablePolls) {
            // Its last flagged report outlives the tunnel: keep offering it for as long again
            if (!unsent || ++orphanedPolls >= options.maxUnreachablePolls) return end({ reason: 'tunnel_gone' })
        }
        if (!ending && reachable) await attempt('status-ack', acknowledge)
        setTimeout(() => void tick(), options.pollMs)
    }
    void tick()

    return done
}
