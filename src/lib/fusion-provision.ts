import {
    getCapsConsumed,
    getRelaySession,
    orgSlug,
    parseAs,
    publishTunnelKey,
    tunnelRequest,
    type LegRef,
    type TunnelEndpoint,
} from './fusion-api'
import { signKeyBlob } from './fusion-keys'
import { IdentityResponseSchema, type ConfigurationBundle, type FusionLeg } from './fusion-schemas'

export type ProvisionRequest = {
    studyId: string
    jobId: string
    leg: FusionLeg
    localApiToken: string
}

export const legRef = ({ studyId, jobId, leg }: Pick<ProvisionRequest, 'studyId' | 'jobId' | 'leg'>): LegRef => ({
    studyId,
    jobId,
    legId: leg.legId,
    role: leg.role,
    peerOrgSlug: leg.peerOrgSlug,
})

// Every organization-authenticated step a tunnel needs before it can dial the relay, in the order of
// the architecture's section 4.4: read its fresh keys, sign and publish them, fetch the relay session,
// and hand over the bundle with the peer key pinned when the study was approved. The counters the leg
// has already spent are seeded from the Management App, so a replaced tunnel keeps the same caps.
export const provisionTunnel = async (tunnel: TunnelEndpoint, request: ProvisionRequest): Promise<void> => {
    const ref = legRef(request)

    const identityResponse = await tunnelRequest(tunnel, 'GET', '/local/identity')
    if (identityResponse.status !== 200) throw new Error(`tunnel identity returned ${identityResponse.status}`)
    const identity = parseAs(IdentityResponseSchema, identityResponse)

    const keySignature = signKeyBlob({
        studyId: ref.studyId,
        jobId: ref.jobId,
        legId: ref.legId,
        connectionId: identity.connectionId,
        publicKey: Buffer.from(identity.publicKey, 'base64url'),
        popKey: Buffer.from(identity.popKey, 'base64url'),
    })
    const keyGeneration = await publishTunnelKey({
        studyId: ref.studyId,
        jobId: ref.jobId,
        legId: ref.legId,
        ...identity,
        keySignature,
    })

    const session = await getRelaySession(ref)
    const capsConsumed = await getCapsConsumed(ref)

    const { leg } = request
    const bundle: ConfigurationBundle = {
        studyId: ref.studyId,
        jobId: ref.jobId,
        legId: ref.legId,
        role: leg.role,
        direction: session.direction,
        orgSlug: orgSlug(),
        peerOrgSlug: leg.peerOrgSlug,
        keyGeneration,
        relay: { endpoint: session.relayEndpoint, sessionId: session.relaySessionId, token: session.relayToken },
        sessionNonce: session.sessionNonce,
        peerOrgPublicKey: leg.peerOrgPublicKeyPem,
        localApiToken: request.localApiToken,
        caps: leg.caps,
        ...(capsConsumed ? { capsConsumed } : {}),
        ...(leg.guards ? { guards: leg.guards } : {}),
        ...(leg.operations ? { operations: leg.operations } : {}),
    }
    const configured = await tunnelRequest(tunnel, 'POST', '/local/configure', bundle)
    if (configured.status !== 200) throw new Error(`tunnel configure returned ${configured.status}`)
}
