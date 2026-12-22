import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    BMA_URL,
    JOB_ID,
    STUDY_ID,
    TUNNEL_URL,
    empty,
    fakeNetwork,
    json,
    localStatus,
    peerKey,
    relaySession,
    useOrgKey,
} from '@/tests/fusion.helpers'
import type { LegRef } from './fusion-api'
import { BROKER_DEFAULTS, brokerOptionsFromEnv, readLocalStatus, runBroker, type BrokerEnd } from './fusion-broker'
import type { LocalStatusResponse } from './fusion-schemas'

const tunnel = { url: TUNNEL_URL, provisionToken: 'provision-token-0123456789' }
const leg: LegRef = { studyId: STUDY_ID, jobId: JOB_ID, legId: 'leg-a', role: 'source', peerOrgSlug: 'dp-b' }
const POLL = 10
const options = {
    pollMs: POLL,
    statusIntervalMs: 1_000,
    tokenRefreshLeadMs: 120_000,
    maxUnreachablePolls: 3,
    refusalRetryMaxMs: 40,
    requestTimeoutMs: 100,
}

type Read = LocalStatusResponse | 'down' | Response
// Answers GET /local/status with each entry in turn, then keeps repeating the last
const reads = (...script: Read[]) => {
    let next = 0
    return () => {
        const read = script[Math.min(next++, script.length - 1)]
        if (read === 'down') throw new Error('connect ECONNREFUSED')
        return read instanceof Response ? read.clone() : json(read)
    }
}

const STATUS = `GET ${TUNNEL_URL}/local/status`
const ACK = `POST ${TUNNEL_URL}/local/status/ack`
const PEER_KEY_IN = `POST ${TUNNEL_URL}/local/peer-key`
const TOKEN_IN = `POST ${TUNNEL_URL}/local/relay-token`
const BMA_STATUS = `POST ${BMA_URL}/tunnel/status`
const BMA_PEER_KEY = `GET ${BMA_URL}/tunnel/peer-key`
const BMA_SESSION = `GET ${BMA_URL}/tunnel/relay-session`

const acked = (acknowledged = true) => json({ state: 'CHANNEL_UP', acknowledged })
const up = (extra: Partial<LocalStatusResponse> = {}) => localStatus({}, extra)
const flagged = (seq: number, report: Parameters<typeof localStatus>[0] = { reason: 'transition' }) =>
    localStatus(report, { reportSeq: seq })
const closed = (seq: number) =>
    flagged(seq, {
        state: 'CLOSED',
        reason: 'terminal',
        terminal: { code: 'STUDY_COMPLETE', reason: 'free text the tunnel wrote' },
    })

describe('runBroker', () => {
    let log: ReturnType<typeof vi.spyOn>
    let ended: BrokerEnd | undefined

    beforeEach(() => {
        useOrgKey()
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        log = vi.spyOn(console, 'log').mockImplementation(() => {})
        ended = undefined
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    const start = (routes: Parameters<typeof fakeNetwork>[0]) => {
        const net = fakeNetwork({ [BMA_STATUS]: () => empty(), [ACK]: () => acked(), ...routes })
        void runBroker(tunnel, leg, options).then((end) => {
            ended = end
        })
        return net
    }
    const polls = (count: number) => vi.advanceTimersByTimeAsync(count * POLL)
    const events = () => log.mock.calls.map((call: unknown[]) => JSON.parse(String(call[0])).event)

    it('forwards a flagged report at once, acknowledges it, and ends once the final one is acknowledged', async () => {
        const net = start({ [STATUS]: reads(flagged(1), flagged(1), closed(2)) })

        await polls(1)
        expect(net.to('POST', '/tunnel/status').map((call) => (call.body as { reason: string }).reason)).toEqual([
            'transition',
        ])
        expect(net.to('POST', '/local/status/ack')[0].body).toEqual({ reportSeq: 1 })
        expect(ended).toBeUndefined()

        await polls(2)
        // The flag came back before its acknowledgement landed and was not forwarded a second time
        expect(net.to('POST', '/tunnel/status')).toHaveLength(2)
        expect(net.to('POST', '/local/status/ack').at(-1)?.body).toEqual({ reportSeq: 2 })
        expect(ended).toEqual({ reason: 'terminal', state: 'CLOSED' })

        // A settled channel with no flag raised asks the Management App for nothing else
        expect(net.to('GET', '/tunnel/peer-key')).toHaveLength(0)
        expect(net.to('GET', '/tunnel/relay-session')).toHaveLength(0)
        // Nothing the tunnel wrote as free text reaches the Setup App's log
        expect(JSON.stringify(log.mock.calls)).not.toContain('free text')
    })

    it('forwards an unflagged report on the reporting interval only', async () => {
        const net = start({ [STATUS]: reads(up()) })

        await polls(5)
        expect(net.to('POST', '/tunnel/status')).toHaveLength(1)
        expect(net.to('POST', '/local/status/ack')).toHaveLength(0)

        await vi.advanceTimersByTimeAsync(options.statusIntervalMs)
        expect(net.to('POST', '/tunnel/status')).toHaveLength(2)
    })

    it('waits for a tunnel that is not configured yet', async () => {
        const net = start({ [STATUS]: reads(localStatus(null), up()) })

        await polls(1)
        expect(net.to('POST', '/tunnel/status')).toHaveLength(1)
        expect(ended).toBeUndefined()
    })

    it('delivers the peer key once it is published and does not offer the same blob again', async () => {
        const blob = peerKey(1)
        let published = false
        const waiting = localStatus({ state: 'CONFIGURED' })
        const verified = localStatus({ state: 'PEER_KEY_VERIFIED', peerGeneration: 1 })
        const net = start({
            [STATUS]: reads(waiting, waiting, verified),
            [BMA_PEER_KEY]: () => (published ? json(blob) : empty()),
            [PEER_KEY_IN]: () => json({ state: 'PEER_KEY_VERIFIED', accepted: true, generation: 1 }),
        })

        await polls(0)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(0)

        published = true
        await polls(1)
        expect(net.to('POST', '/local/peer-key').map((call) => call.body)).toEqual([blob])
        expect(events()).toContain('fusion.peer_key_delivered')

        // Until the channel is up the directory is still watched, but the blob the tunnel holds is not re-sent
        await polls(5)
        expect(net.to('GET', '/tunnel/peer-key').length).toBeGreaterThan(3)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(1)
    })

    it('offers the key again when the tunnel no longer holds it', async () => {
        const net = start({
            [STATUS]: reads(localStatus({ state: 'CONFIGURED' })),
            [BMA_PEER_KEY]: () => json(peerKey(1)),
            [PEER_KEY_IN]: () => json({ state: 'PEER_KEY_VERIFIED', accepted: true, generation: 1 }),
        })

        // Each identical blob is a new one here (fresh random keys), so every poll delivers
        await polls(2)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(3)
    })

    it('never re-offers a blob that failed verification, but offers a different one', async () => {
        let blob = peerKey(1)
        const net = start({
            [STATUS]: reads(localStatus({ state: 'CONFIGURED' })),
            [BMA_PEER_KEY]: () => json(blob),
            [PEER_KEY_IN]: (body) =>
                (body as { generation: number }).generation === 1 ? json({ error: 'bad signature' }, 422) : json({}),
        })

        await polls(20)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(1)
        expect(events()).toContain('fusion.peer_key_refused')

        blob = peerKey(2)
        await polls(1)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(2)
    })

    it('retries a key the tunnel refuses for now, with back-off, and re-delivers one it has since lost', async () => {
        const blob = peerKey(1)
        let accept = false
        const net = start({
            [STATUS]: reads(localStatus({ state: 'CONFIGURED' })),
            [BMA_PEER_KEY]: () => json(blob),
            [PEER_KEY_IN]: () => (accept ? json({}) : json({ reason: 'relay has not shown this key' }, 409)),
        })

        // Tries at 0, then after 20, then after 40 (the ceiling): not once per poll
        await polls(9)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(3)

        // Accepted, yet the tunnel reports no peer generation: it was displaced, so it is offered again
        accept = true
        await polls(8)
        const delivered = net.to('POST', '/local/peer-key').length
        expect(delivered).toBeGreaterThan(3)
        await polls(8)
        expect(net.to('POST', '/local/peer-key').length).toBeGreaterThan(delivered)
    })

    it('fetches the peer key when a running tunnel raises the flag, and carries on when that fails', async () => {
        let fail = true
        const net = start({
            [STATUS]: reads(up({ awaitingPeerGeneration: 2 })),
            [BMA_PEER_KEY]: () => (fail ? json({}, 500) : json(peerKey(2))),
            [PEER_KEY_IN]: () => json({}),
        })

        await polls(1)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(0)
        expect(events()).toContain('fusion.broker_request_failed')

        fail = false
        await polls(1)
        expect(net.to('POST', '/local/peer-key')).toHaveLength(1)
    })

    it('replaces the relay token ahead of its expiry', async () => {
        const soon = new Date(Date.now() + 60_000).toISOString()
        const later = new Date(Date.now() + 900_000).toISOString()
        const net = start({
            [STATUS]: reads(
                up({ relayTokenExpiresAt: later }),
                up({ relayTokenExpiresAt: soon }),
                up({ relayTokenExpiresAt: later }),
            ),
            [BMA_SESSION]: () => json(relaySession('relay-token-2')),
            [TOKEN_IN]: () => json({ relayTokenExpiresAt: later }),
        })

        await polls(0)
        expect(net.to('GET', '/tunnel/relay-session')).toHaveLength(0)

        await polls(3)
        expect(net.to('POST', '/local/relay-token').map((call) => call.body)).toEqual([{ relayToken: 'relay-token-2' }])
        expect(events()).toContain('fusion.relay_token_delivered')
    })

    it('replaces a token the relay refused at once, and backs off while the tunnel refuses the replacement', async () => {
        let accept = false
        const net = start({
            [STATUS]: reads(
                up({ relayTokenRefused: true, relayTokenExpiresAt: new Date(Date.now() + 900_000).toISOString() }),
            ),
            [BMA_SESSION]: () => json(relaySession()),
            [TOKEN_IN]: () => (accept ? json({}) : json({ reason: 'stale' }, 409)),
        })

        // Each try mints a session at the Management App, so: at 0, after 20, after 40, not every poll
        await polls(9)
        expect(net.to('GET', '/tunnel/relay-session')).toHaveLength(3)
        expect(events()).toContain('fusion.relay_token_refused')

        accept = true
        await polls(5)
        expect(events()).toContain('fusion.relay_token_delivered')
    })

    it('keeps a flagged report until it is forwarded, and acknowledges only then', async () => {
        let reachable = false
        const net = start({
            // The flag is offered once; later reads are unflagged and must not displace it
            [STATUS]: reads(flagged(1), up()),
            [BMA_STATUS]: () => (reachable ? empty() : json({}, 503)),
        })

        await polls(4)
        expect(net.to('POST', '/tunnel/status').length).toBeGreaterThanOrEqual(5)
        expect(net.to('POST', '/local/status/ack')).toHaveLength(0)

        reachable = true
        await polls(1)
        expect(net.to('POST', '/tunnel/status').at(-1)?.body).toMatchObject({ reason: 'transition' })
        expect(net.to('POST', '/local/status/ack').map((call) => call.body)).toEqual([{ reportSeq: 1 }])
    })

    it('retries an acknowledgement the tunnel did not take', async () => {
        let ackWorks = false
        const net = start({
            [STATUS]: reads(closed(1)),
            [ACK]: () => (ackWorks ? acked() : json({}, 500)),
        })

        await polls(3)
        expect(ended).toBeUndefined()
        // Forwarded once: the same flag coming back is not news
        expect(net.to('POST', '/tunnel/status')).toHaveLength(1)

        ackWorks = true
        await polls(1)
        expect(ended).toEqual({ reason: 'terminal', state: 'CLOSED' })
    })

    it('collects the newer final report when the acknowledged one was overtaken', async () => {
        const shutdown = (seq: number) => flagged(seq, { reason: 'shutdown' })
        let first = true
        const net = start({
            [STATUS]: reads(shutdown(1), shutdown(2)),
            [ACK]: () => {
                const answer = acked(!first)
                first = false
                return answer
            },
        })

        await polls(0)
        expect(ended).toBeUndefined()

        await polls(1)
        expect(net.to('POST', '/local/status/ack').map((call) => call.body)).toEqual([
            { reportSeq: 1 },
            { reportSeq: 2 },
        ])
        expect(ended).toEqual({ reason: 'shutdown', state: 'CHANNEL_UP' })
    })

    it('ends when the tunnel stays unreachable', async () => {
        start({ [STATUS]: reads(up(), 'down') })

        await polls(2)
        expect(ended).toBeUndefined()
        await polls(1)
        expect(ended).toEqual({ reason: 'tunnel_gone' })
        expect(events()).toContain('fusion.broker_ended')
    })

    it('treats an answer it cannot trust as no answer', async () => {
        const oversized = new Response(JSON.stringify({ ...up(), padding: 'x'.repeat(70_000) }))
        const unknownField = json({ ...up(), note: 'a field the contract does not have' })
        const net = start({ [STATUS]: reads(json({}, 500), oversized, unknownField) })

        await polls(3)
        expect(ended).toEqual({ reason: 'tunnel_gone' })
        expect(net.to('POST', '/tunnel/status')).toHaveLength(0)
        expect(net.to('GET', '/local/status')).toHaveLength(3)
    })

    it('ends when a fresh, unconfigured tunnel answers in place of the one it served', async () => {
        const net = start({ [STATUS]: reads(up(), localStatus(null)) })

        await polls(1)
        expect(ended).toEqual({ reason: 'tunnel_gone' })
        expect(net.to('POST', '/local/status/ack')).toHaveLength(0)
    })

    it('keeps offering the last report of a tunnel that is gone, for as long again', async () => {
        const net = start({ [STATUS]: reads(flagged(1), 'down'), [BMA_STATUS]: () => json({}, 503) })

        // Three polls to call it gone, then three more for its report
        await polls(4)
        expect(ended).toBeUndefined()
        await polls(1)
        expect(ended).toEqual({ reason: 'tunnel_gone' })
        expect(net.to('POST', '/tunnel/status')).toHaveLength(6)
    })

    it('delivers a final report after the tunnel is gone and needs no acknowledgement then', async () => {
        let reachable = false
        const net = start({
            [STATUS]: reads(closed(1), 'down'),
            [BMA_STATUS]: () => (reachable ? empty() : json({}, 503)),
        })

        await polls(1)
        reachable = true
        await polls(1)
        expect(ended).toEqual({ reason: 'terminal', state: 'CLOSED' })
        expect(net.to('POST', '/local/status/ack')).toHaveLength(0)
    })
})

describe('readLocalStatus', () => {
    it('parses a status that fits the contract', async () => {
        fakeNetwork({ [STATUS]: () => json(up()) })
        expect((await readLocalStatus(tunnel)).state).toBe('CHANNEL_UP')
    })
})

describe('brokerOptionsFromEnv', () => {
    it('uses the reference values unless told otherwise', () => {
        expect(brokerOptionsFromEnv()).toEqual(BROKER_DEFAULTS)
        // The poll plus the slowest Management App call must fit the tunnel's 30 s wait for its last acknowledgement
        expect(BROKER_DEFAULTS.pollMs + BROKER_DEFAULTS.requestTimeoutMs * 3).toBeLessThan(30_000)
    })

    it('reads its three settings from the environment', () => {
        process.env.FUSION_BROKER_POLL_MS = '500'
        process.env.FUSION_BROKER_STATUS_INTERVAL_MS = '15000'
        process.env.FUSION_BROKER_TOKEN_REFRESH_LEAD_MS = ''
        expect(brokerOptionsFromEnv()).toMatchObject({
            pollMs: 500,
            statusIntervalMs: 15000,
            tokenRefreshLeadMs: 120000,
        })
    })

    it('refuses a setting that is not a positive integer', () => {
        process.env.FUSION_BROKER_POLL_MS = '0'
        expect(() => brokerOptionsFromEnv()).toThrow('FUSION_BROKER_POLL_MS must be a positive integer')
    })
})
