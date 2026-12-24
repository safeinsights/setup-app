import { createPublicKey, verify } from 'node:crypto'
import { beforeEach, describe, expect, it } from 'vitest'
import { ORG_KEY, PEER_KEY, useOrgKey } from '@/tests/fusion.helpers'
import { deriveTunnelToken, keyBlobSignaturePayload, signKeyBlob } from './fusion-keys'

const input = {
    studyId: 'study',
    jobId: 'job',
    legId: 'leg',
    connectionId: 'conn',
    publicKey: Buffer.alloc(32, 1),
    popKey: Buffer.alloc(32, 2),
}

describe('key blob signature', () => {
    beforeEach(useOrgKey)

    it('lays the payload out as the tunnel does', () => {
        const payload = keyBlobSignaturePayload(input)
        const prefixed = (value: string) => Buffer.concat([Buffer.from([0, value.length]), Buffer.from(value)])
        expect(payload).toEqual(
            Buffer.concat([
                Buffer.from('SI-FUSION-TUNNEL-KEY-v1'),
                prefixed('study'),
                prefixed('job'),
                prefixed('leg'),
                prefixed('conn'),
                input.publicKey,
                input.popKey,
            ]),
        )
    })

    it('refuses a field too long for its length prefix', () => {
        expect(() => keyBlobSignaturePayload({ ...input, studyId: 'x'.repeat(0x10000) })).toThrow(RangeError)
    })

    it('signs with the organization key, so the peer can verify against the pinned public half', () => {
        const signature = Buffer.from(signKeyBlob(input), 'base64url')
        const payload = keyBlobSignaturePayload(input)
        expect(verify('sha256', payload, createPublicKey(ORG_KEY.publicKey), signature)).toBe(true)
        expect(verify('sha256', payload, createPublicKey(PEER_KEY.publicKey), signature)).toBe(false)
    })

    it('fails without the organization key', () => {
        delete process.env.MANAGEMENT_APP_PRIVATE_KEY
        expect(() => signKeyBlob(input)).toThrow('MANAGEMENT_APP_PRIVATE_KEY not set')
    })
})

describe('deriveTunnelToken', () => {
    beforeEach(useOrgKey)

    it('gives the same token again, which is what lets a restarted Setup App resume', () => {
        expect(deriveTunnelToken('provision', 'job', 'leg')).toBe(deriveTunnelToken('provision', 'job', 'leg'))
    })

    it('gives every tunnel and purpose its own token', () => {
        const tokens = [
            deriveTunnelToken('provision', 'job', 'leg'),
            deriveTunnelToken('local-api', 'job', 'leg'),
            deriveTunnelToken('provision', 'job', 'leg-2'),
            deriveTunnelToken('provision', 'job-2', 'leg'),
            // The same characters split differently between the two ids
            deriveTunnelToken('provision', 'jobl', 'eg'),
        ]
        expect(new Set(tokens).size).toBe(tokens.length)
        for (const token of tokens) expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    })

    it('depends on the organization key', () => {
        const mine = deriveTunnelToken('provision', 'job', 'leg')
        process.env.MANAGEMENT_APP_PRIVATE_KEY = PEER_KEY.privateKey
        expect(deriveTunnelToken('provision', 'job', 'leg')).not.toBe(mine)
    })
})
