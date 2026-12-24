import { createPublicKey, verify } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import {
    BMA_URL,
    JOB_ID,
    ORG_KEY,
    STUDY_ID,
    TUNNEL_URL,
    empty,
    fakeNetwork,
    fusionLeg,
    identity,
    json,
    relaySession,
    useOrgKey,
} from '@/tests/fusion.helpers'
import { keyBlobSignaturePayload } from './fusion-keys'
import { provisionTunnel } from './fusion-provision'
import { ConfigurationBundleSchema } from './fusion-schemas'

const tunnel = { url: TUNNEL_URL, provisionToken: 'provision-token-0123456789' }
const localApiToken = 'local-api-token-0123456789'

describe('provisionTunnel', () => {
    beforeEach(useOrgKey)

    const world = (overrides: Parameters<typeof fakeNetwork>[0] = {}) => {
        const id = identity()
        const session = relaySession()
        const net = fakeNetwork({
            [`GET ${TUNNEL_URL}/local/identity`]: () => json(id),
            [`PUT ${BMA_URL}/tunnel/keys`]: () => json({ generation: 4 }, 201),
            [`GET ${BMA_URL}/tunnel/relay-session`]: () => json(session),
            [`GET ${BMA_URL}/tunnel/consumed`]: () => empty(),
            [`POST ${TUNNEL_URL}/local/configure`]: () => json({ state: 'CONFIGURED', configured: true }),
            ...overrides,
        })
        return { id, session, net }
    }

    it('publishes the signed key, then hands the tunnel a bundle that fits its contract', async () => {
        const { id, session, net } = world()
        const leg = fusionLeg()

        await provisionTunnel(tunnel, { studyId: STUDY_ID, jobId: JOB_ID, leg, localApiToken })

        expect(net.calls.map((call) => `${call.method} ${call.url.pathname}`)).toEqual([
            'GET /local/identity',
            'PUT /tunnel/keys',
            'GET /tunnel/relay-session',
            'GET /tunnel/consumed',
            'POST /local/configure',
        ])

        const published = net.to('PUT', '/tunnel/keys')[0].body as Record<string, string>
        expect(published).toMatchObject({ studyId: STUDY_ID, jobId: JOB_ID, legId: 'leg-a', ...id })
        const payload = keyBlobSignaturePayload({
            studyId: STUDY_ID,
            jobId: JOB_ID,
            legId: 'leg-a',
            connectionId: id.connectionId,
            publicKey: Buffer.from(id.publicKey, 'base64url'),
            popKey: Buffer.from(id.popKey, 'base64url'),
        })
        const signature = Buffer.from(published.keySignature, 'base64url')
        expect(verify('sha256', payload, createPublicKey(ORG_KEY.publicKey), signature)).toBe(true)

        const configure = net.to('POST', '/local/configure')[0]
        expect(configure.headers.Authorization).toBe(`Bearer ${tunnel.provisionToken}`)
        expect(ConfigurationBundleSchema.safeParse(configure.body).success).toBe(true)
        expect(configure.body).toEqual({
            studyId: STUDY_ID,
            jobId: JOB_ID,
            legId: 'leg-a',
            role: 'source',
            direction: session.direction,
            orgSlug: 'dp-a',
            peerOrgSlug: 'dp-b',
            keyGeneration: 4,
            relay: { endpoint: session.relayEndpoint, sessionId: session.relaySessionId, token: session.relayToken },
            sessionNonce: session.sessionNonce,
            // The key pinned when the study was approved, never one fetched now
            peerOrgPublicKey: leg.peerOrgPublicKeyPem,
            localApiToken,
            caps: { maxRounds: 100 },
        })
    })

    it('passes on what the leg already spent, and the guards and operations of the approved study', async () => {
        const consumed = { rounds: 3, responsePlaintextBytes: 100, queryPlaintextBytes: 50 }
        const { net } = world({ [`GET ${BMA_URL}/tunnel/consumed`]: () => json(consumed) })
        const leg = fusionLeg({
            guards: { minGroupSize: 10 },
            operations: [{ name: 'counts', cardinality: 'aggregate' }],
        })

        await provisionTunnel(tunnel, { studyId: STUDY_ID, jobId: JOB_ID, leg, localApiToken })

        expect(net.to('POST', '/local/configure')[0].body).toMatchObject({
            capsConsumed: consumed,
            guards: { minGroupSize: 10 },
            operations: [{ name: 'counts', cardinality: 'aggregate' }],
        })
    })

    it('fails when the tunnel does not give its identity', async () => {
        const { net } = world({ [`GET ${TUNNEL_URL}/local/identity`]: () => json({}, 401) })

        await expect(
            provisionTunnel(tunnel, { studyId: STUDY_ID, jobId: JOB_ID, leg: fusionLeg(), localApiToken }),
        ).rejects.toThrow('tunnel identity returned 401')
        expect(net.calls).toHaveLength(1)
    })

    it('fails when the tunnel already holds another configuration', async () => {
        world({ [`POST ${TUNNEL_URL}/local/configure`]: () => json({}, 409) })

        await expect(
            provisionTunnel(tunnel, { studyId: STUDY_ID, jobId: JOB_ID, leg: fusionLeg(), localApiToken }),
        ).rejects.toThrow('tunnel configure returned 409')
    })
})
