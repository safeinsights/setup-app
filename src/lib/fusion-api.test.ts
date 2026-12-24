import jwt from 'jsonwebtoken'
import { beforeEach, describe, expect, it } from 'vitest'
import {
    BMA_URL,
    JOB_ID,
    ORG_KEY,
    STUDY_ID,
    TUNNEL_URL,
    empty,
    fakeNetwork,
    json,
    peerKey,
    relaySession,
    statusReport,
    useOrgKey,
} from '@/tests/fusion.helpers'
import {
    FUSION_MAX_BODY_BYTES,
    forwardStatusReport,
    fusionRequest,
    getCapsConsumed,
    getPeerKey,
    getRelaySession,
    parseAs,
    publishTunnelKey,
    tunnelRequest,
    type LegRef,
} from './fusion-api'
import { PublishKeyResponseSchema } from './fusion-schemas'

const leg: LegRef = { studyId: STUDY_ID, jobId: JOB_ID, legId: 'leg-a', role: 'source', peerOrgSlug: 'dp-b' }

describe('fusionRequest', () => {
    it('never follows a redirect, always has a timeout, and sends the bearer', async () => {
        const net = fakeNetwork({ 'POST http://host/path': () => json({ ok: true }, 201) })

        const response = await fusionRequest('http://host/path', 'secret-bearer', 'POST', { a: 1 }, 1234)

        expect(response).toEqual({ status: 201, text: '{"ok":true}' })
        const [{ init, headers, body }] = net.calls
        expect(init.redirect).toBe('error')
        expect(init.signal).toBeInstanceOf(AbortSignal)
        expect(headers).toEqual({
            Authorization: 'Bearer secret-bearer',
            Accept: 'application/json',
            'Content-Type': 'application/json',
        })
        expect(body).toEqual({ a: 1 })
    })

    it('sends no body or content type on a read, and reads an empty answer', async () => {
        const net = fakeNetwork({ 'GET http://host/path': () => empty() })

        expect(await fusionRequest('http://host/path', 'bearer', 'GET')).toEqual({ status: 204, text: '' })
        expect(net.calls[0].headers['Content-Type']).toBeUndefined()
        expect(net.calls[0].init.body).toBeUndefined()
    })

    it('stops reading an answer that is too large', async () => {
        fakeNetwork({ 'GET http://host/path': () => new Response('x'.repeat(FUSION_MAX_BODY_BYTES + 1)) })

        await expect(fusionRequest('http://host/path', 'bearer', 'GET')).rejects.toThrow('larger than')
    })
})

describe('parseAs', () => {
    it('refuses an answer that is not JSON', () => {
        expect(() => parseAs(PublishKeyResponseSchema, { status: 502, text: '<html>' })).toThrow(
            'answer with status 502 is not JSON',
        )
    })

    it('names the fields that do not match, never their values', () => {
        const text = JSON.stringify({ generation: 'a-secret-looking-value' })
        expect(() => parseAs(PublishKeyResponseSchema, { status: 200, text })).toThrow(
            'answer does not match the contract at: generation',
        )
        expect(() => parseAs(PublishKeyResponseSchema, { status: 200, text: '7' })).toThrow('at: (root)')
    })
})

describe('tunnelRequest', () => {
    it('presents the provisioning token of that tunnel', async () => {
        const net = fakeNetwork({ [`GET ${TUNNEL_URL}/local/status`]: () => json({}) })

        await tunnelRequest({ url: TUNNEL_URL, provisionToken: 'provision-token' }, 'GET', '/local/status')

        expect(net.calls[0].headers.Authorization).toBe('Bearer provision-token')
    })
})

describe('Management App tunnel routes', () => {
    beforeEach(useOrgKey)

    it('signs each request as the organization, for the audience those routes require', async () => {
        const net = fakeNetwork({ [`GET ${BMA_URL}/tunnel/peer-key`]: () => empty() })

        await getPeerKey(leg)

        const token = net.calls[0].headers.Authorization.replace('Bearer ', '')
        const claims = jwt.verify(token, ORG_KEY.publicKey, { algorithms: ['RS256'], audience: 'safeinsights:bma' })
        expect(claims).toMatchObject({ iss: 'dp-a' })
        expect((claims as jwt.JwtPayload).exp).toBeDefined()
    })

    it('publishes a tunnel key and returns the generation it was given', async () => {
        const net = fakeNetwork({ [`PUT ${BMA_URL}/tunnel/keys`]: () => json({ generation: 3 }, 201) })
        const request = { ...peerKey(), jobId: JOB_ID }

        expect(await publishTunnelKey(request)).toBe(3)
        expect(net.calls[0].body).toEqual(request)
    })

    it('fails when the key is not accepted', async () => {
        fakeNetwork({ [`PUT ${BMA_URL}/tunnel/keys`]: () => json({ error: 'no' }, 403) })

        await expect(publishTunnelKey({ ...peerKey(), jobId: JOB_ID })).rejects.toThrow('returned 403')
    })

    it('fetches a relay session for the leg', async () => {
        const session = relaySession()
        const net = fakeNetwork({ [`GET ${BMA_URL}/tunnel/relay-session`]: () => json(session) })

        expect(await getRelaySession(leg)).toEqual(session)
        expect(Object.fromEntries(net.calls[0].url.searchParams)).toEqual(leg)
    })

    it('fails when no relay session is issued', async () => {
        fakeNetwork({ [`GET ${BMA_URL}/tunnel/relay-session`]: () => json({ error: 'publish first' }, 409) })

        await expect(getRelaySession(leg)).rejects.toThrow('relay-session returned 409')
    })

    it('fetches the peer key once the peer has published', async () => {
        const blob = peerKey(2)
        const net = fakeNetwork({ [`GET ${BMA_URL}/tunnel/peer-key`]: () => empty() })
        expect(await getPeerKey(leg)).toBeUndefined()
        expect(Object.fromEntries(net.calls[0].url.searchParams)).toEqual({ studyId: STUDY_ID, legId: 'leg-a' })

        fakeNetwork({ [`GET ${BMA_URL}/tunnel/peer-key`]: () => json(blob) })
        expect(await getPeerKey(leg)).toEqual(blob)

        fakeNetwork({ [`GET ${BMA_URL}/tunnel/peer-key`]: () => json({}, 403) })
        await expect(getPeerKey(leg)).rejects.toThrow('peer-key returned 403')
    })

    it('fetches what the leg has already spent', async () => {
        const consumed = { rounds: 2, responsePlaintextBytes: 10, queryPlaintextBytes: 5 }
        fakeNetwork({ [`GET ${BMA_URL}/tunnel/consumed`]: () => empty() })
        expect(await getCapsConsumed(leg)).toBeUndefined()

        fakeNetwork({ [`GET ${BMA_URL}/tunnel/consumed`]: () => json(consumed) })
        expect(await getCapsConsumed(leg)).toEqual(consumed)

        fakeNetwork({ [`GET ${BMA_URL}/tunnel/consumed`]: () => json({}, 500) })
        await expect(getCapsConsumed(leg)).rejects.toThrow('consumed returned 500')
    })

    it('forwards a status report unchanged', async () => {
        const report = statusReport()
        const net = fakeNetwork({ [`POST ${BMA_URL}/tunnel/status`]: () => empty() })

        await forwardStatusReport(report)
        expect(net.calls[0].body).toEqual(report)

        fakeNetwork({ [`POST ${BMA_URL}/tunnel/status`]: () => json({}, 403) })
        await expect(forwardStatusReport(report)).rejects.toThrow('status returned 403')
    })
})
