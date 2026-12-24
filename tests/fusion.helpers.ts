import { generateKeyPairSync, randomBytes } from 'node:crypto'
import { vi } from 'vitest'
import type { FusionJobRef } from '@/lib/fusion-plan'
import type { FusionLeg, LocalStatusResponse, StatusReport } from '@/lib/fusion-schemas'

// Throwaway keys, made when the tests start: nothing here is a real organization's.
const pair = () =>
    generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
export const ORG_KEY = pair()
export const PEER_KEY = pair()

export const BMA_URL = 'https://bma:12345'
export const TUNNEL_URL = 'http://tunnel:3003'
export const STUDY_ID = 'study-1'
export const JOB_ID = '11111111-1111-4111-8111-111111111111'
export const b64 = (bytes = 32) => randomBytes(bytes).toString('base64url')

export const useOrgKey = () => {
    process.env.MANAGEMENT_APP_PRIVATE_KEY = ORG_KEY.privateKey
    process.env.MANAGEMENT_APP_MEMBER_ID = 'dp-a'
}

export const fusionLeg = (overrides: Partial<FusionLeg> = {}): FusionLeg => ({
    legId: 'leg-a',
    role: 'source',
    peerOrgSlug: 'dp-b',
    peerOrgPublicKeyPem: PEER_KEY.publicKey,
    direction: 'dp-a->dp-b',
    caps: { maxRounds: 100 },
    ...overrides,
})

export const fusionJob = (legs: FusionLeg[] = [fusionLeg()], jobId = JOB_ID): FusionJobRef => ({
    jobId,
    studyId: STUDY_ID,
    title: 'Fusion Study',
    containerLocation: 'harbor.example/dp-a/code:tag',
    researcherId: 'researcher-1',
    fusion: { relayEndpoint: 'wss://relay.example/ws', legs },
})

// A hub: one destination job with a leg from each of two sources
export const hubJob = (): FusionJobRef =>
    fusionJob([
        fusionLeg({
            legId: 'leg-a',
            role: 'destination',
            peerOrgSlug: 'dp-a',
            direction: 'dp-a->safeinsights-fusion-hub',
        }),
        fusionLeg({
            legId: 'leg-b',
            role: 'destination',
            peerOrgSlug: 'dp-b',
            direction: 'dp-b->safeinsights-fusion-hub',
        }),
    ])

export const identity = () => ({
    connectionId: '22222222-2222-4222-8222-222222222222',
    publicKey: b64(),
    popKey: b64(),
    fingerprint: b64(),
})

export const relaySession = (relayToken = 'relay-token-1') => ({
    relayEndpoint: 'wss://relay.example/ws',
    relaySessionId: 'rs-1',
    relayToken,
    relayTokenExpiresAt: new Date(Date.now() + 900_000).toISOString(),
    role: 'source',
    direction: 'dp-a->dp-b',
    peerOrgSlug: 'dp-b',
    sessionNonce: b64(),
})

export const peerKey = (generation = 1) => ({
    ...identity(),
    keySignature: b64(64),
    studyId: STUDY_ID,
    jobId: 'peer-job',
    legId: 'leg-a',
    orgSlug: 'dp-b',
    generation,
})

export const statusReport = (overrides: Partial<StatusReport> = {}): StatusReport => ({
    studyId: STUDY_ID,
    jobId: JOB_ID,
    legId: 'leg-a',
    orgSlug: 'dp-a',
    role: 'source',
    connectionId: '22222222-2222-4222-8222-222222222222',
    state: 'CHANNEL_UP',
    relayAdmitted: true,
    ownGeneration: 1,
    framesSent: 0,
    messagesSent: 0,
    messagesAcked: 0,
    messagesReceived: 0,
    roundsCompleted: 0,
    outboxDepth: 0,
    pendingAcks: 0,
    peerKeyRejected: false,
    reason: 'interval',
    reportedAt: new Date(0).toISOString(),
    ...overrides,
})

export const localStatus = (
    report: Partial<StatusReport> | null = {},
    extra: Partial<LocalStatusResponse> = {},
): LocalStatusResponse => {
    const full = report === null ? undefined : statusReport(report)
    return { state: full?.state ?? 'AWAITING_CONFIG', ...(full ? { report: full } : {}), ...extra }
}

export const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
export const empty = (status = 204) => new Response(null, { status })

type Handler = (body: unknown, url: URL) => Response | Promise<Response>
export type Call = { method: string; url: URL; body: unknown; headers: Record<string, string>; init: RequestInit }

// Stands in for everything the fusion code talks to. A route is `METHOD url-without-query`; one with
// no handler fails the test that reached it.
export const fakeNetwork = (routes: Record<string, Handler>) => {
    const calls: Call[] = []
    const fetchMock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input))
        const method = init.method ?? 'GET'
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
        calls.push({ method, url, body, headers: init.headers as Record<string, string>, init })
        const handler = routes[`${method} ${url.origin}${url.pathname}`]
        if (!handler) throw new Error(`no handler for ${method} ${url.origin}${url.pathname}`)
        return handler(body, url)
    })
    global.fetch = fetchMock as unknown as typeof fetch
    const to = (method: string, path: string) =>
        calls.filter((call) => call.method === method && `${call.url.origin}${call.url.pathname}`.endsWith(path))
    return { calls, routes, to }
}
