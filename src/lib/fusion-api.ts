import jwt from 'jsonwebtoken'
import { z } from 'zod'
import {
    CapsConsumedSchema,
    PeerKeyResponseSchema,
    PublishKeyResponseSchema,
    RelaySessionResponseSchema,
    type CapsConsumed,
    type PeerKeyResponse,
    type RelaySessionResponse,
    type Role,
    type StatusReport,
} from './fusion-schemas'
import { ensureValueWithError } from './utils'

// Every request the fusion code makes goes through here: to the Management App's /tunnel/* routes
// and to a tunnel's enclave-local provisioning API. Each one has a timeout, because the broker's
// steps run one after another and a hung call would stall the rest; none follows a redirect, because
// the bearer would go with it; and no answer is read past a fixed size, because a tunnel parses its
// peer's traffic and is the least trusted thing the Setup App talks to.

export const FUSION_REQUEST_TIMEOUT_MS = 5_000
export const FUSION_MAX_BODY_BYTES = 64 * 1024

export type FusionResponse = { status: number; text: string }

const readCapped = async (response: Response): Promise<string> => {
    if (!response.body) return ''
    const reader = response.body.getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > FUSION_MAX_BODY_BYTES) {
            // Not awaited: a body that is being read elsewhere too never finishes cancelling
            /* v8 ignore next */
            void reader.cancel().catch(() => undefined)
            throw new Error(`response is larger than ${FUSION_MAX_BODY_BYTES} bytes`)
        }
        chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8')
}

export const fusionRequest = async (
    url: string,
    bearer: string,
    method: string,
    body?: unknown,
    timeoutMs: number = FUSION_REQUEST_TIMEOUT_MS,
): Promise<FusionResponse> => {
    const response = await fetch(url, {
        method,
        headers: {
            Authorization: `Bearer ${bearer}`,
            Accept: 'application/json',
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
    })
    return { status: response.status, text: await readCapped(response) }
}

// Throws on anything that is not JSON of the expected shape; the message names fields, never values.
export const parseAs = <T extends z.ZodType>(schema: T, response: FusionResponse): z.infer<T> => {
    let json: unknown
    try {
        json = JSON.parse(response.text)
    } catch {
        throw new Error(`answer with status ${response.status} is not JSON`)
    }
    const parsed = schema.safeParse(json)
    if (!parsed.success) {
        const fields = parsed.error.issues.map((issue) => issue.path.join('.') || '(root)')
        throw new Error(`answer does not match the contract at: ${[...new Set(fields)].join(', ')}`)
    }
    return parsed.data
}

// ---- a tunnel's provisioning API --------------------------------------------------------------

export type TunnelEndpoint = { url: string; provisionToken: string }

export const tunnelRequest = (
    tunnel: TunnelEndpoint,
    method: string,
    path: string,
    body?: unknown,
    timeoutMs?: number,
): Promise<FusionResponse> => fusionRequest(`${tunnel.url}${path}`, tunnel.provisionToken, method, body, timeoutMs)

// ---- the Management App's /tunnel/* routes ----------------------------------------------------

const FUSION_API_AUDIENCE = 'safeinsights:bma'

export const orgSlug = (): string =>
    ensureValueWithError(process.env.MANAGEMENT_APP_MEMBER_ID, 'MANAGEMENT_APP_MEMBER_ID not set')

// These routes require an audience and an expiry, which the ordinary job routes do not
const fusionToken = (): string =>
    jwt.sign(
        { iss: orgSlug(), aud: FUSION_API_AUDIENCE },
        ensureValueWithError(process.env.MANAGEMENT_APP_PRIVATE_KEY, 'MANAGEMENT_APP_PRIVATE_KEY not set'),
        { algorithm: 'RS256', expiresIn: 60 },
    )

const managementAppRequest = (method: string, path: string, body?: unknown, timeoutMs?: number) =>
    fusionRequest(`${process.env.MANAGEMENT_APP_BASE_URL}${path}`, fusionToken(), method, body, timeoutMs)

export type LegRef = { studyId: string; jobId: string; legId: string; role: Role; peerOrgSlug: string }

export type PublishKeyRequest = {
    studyId: string
    jobId: string
    legId: string
    connectionId: string
    publicKey: string
    popKey: string
    fingerprint: string
    keySignature: string
}

export const publishTunnelKey = async (request: PublishKeyRequest, timeoutMs?: number): Promise<number> => {
    const response = await managementAppRequest('PUT', '/tunnel/keys', request, timeoutMs)
    if (response.status !== 201) throw new Error(`publishing the tunnel key returned ${response.status}`)
    return parseAs(PublishKeyResponseSchema, response).generation
}

export const getRelaySession = async (leg: LegRef, timeoutMs?: number): Promise<RelaySessionResponse> => {
    const query = new URLSearchParams({
        studyId: leg.studyId,
        jobId: leg.jobId,
        legId: leg.legId,
        role: leg.role,
        peerOrgSlug: leg.peerOrgSlug,
    })
    const response = await managementAppRequest('GET', `/tunnel/relay-session?${query}`, undefined, timeoutMs)
    if (response.status !== 200) throw new Error(`relay-session returned ${response.status}`)
    return parseAs(RelaySessionResponseSchema, response)
}

// Undefined until the peer has published
export const getPeerKey = async (leg: LegRef, timeoutMs?: number): Promise<PeerKeyResponse | undefined> => {
    const query = new URLSearchParams({ studyId: leg.studyId, legId: leg.legId })
    const response = await managementAppRequest('GET', `/tunnel/peer-key?${query}`, undefined, timeoutMs)
    if (response.status === 204) return undefined
    if (response.status !== 200) throw new Error(`peer-key returned ${response.status}`)
    return parseAs(PeerKeyResponseSchema, response)
}

// Undefined when the leg has spent nothing yet
export const getCapsConsumed = async (leg: LegRef, timeoutMs?: number): Promise<CapsConsumed | undefined> => {
    const query = new URLSearchParams({ studyId: leg.studyId, legId: leg.legId })
    const response = await managementAppRequest('GET', `/tunnel/consumed?${query}`, undefined, timeoutMs)
    if (response.status === 204) return undefined
    if (response.status !== 200) throw new Error(`consumed returned ${response.status}`)
    return parseAs(CapsConsumedSchema, response)
}

export const forwardStatusReport = async (report: StatusReport, timeoutMs?: number): Promise<void> => {
    const response = await managementAppRequest('POST', '/tunnel/status', report, timeoutMs)
    if (response.status >= 300) throw new Error(`status returned ${response.status}`)
}
