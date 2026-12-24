import { dockerApiCall, dockerGetContainerLogs, toaSendLogs } from './api'
import { createContainerObject, pullContainer } from './docker'
import { orgSlug } from './fusion-api'
import { planFusionJob, researchFusionEnv, tunnelImage, type FusionJobRef, type TunnelPlan } from './fusion-plan'
import { fusionSupervisor, type FusionSupervisor, type TunnelLocation } from './fusion-supervisor'
import {
    CONTAINER_TYPES,
    DockerApiContainerResponse,
    DockerApiContainersResponse,
    DockerApiError,
    LABELS,
} from './types'
import { errorMessage, sanitize } from './utils'

// Docker: each job gets a network of its own, closed to the outside, joining its tunnels, its
// research container and this Setup App. A tunnel is also put on the operator's egress network, the
// one path to the relay; the research container keeps the network it has always had for the Trusted
// Output App. Docker has no secrets outside swarm mode, so the tokens are plain environment here.

const TUNNEL_PORT = 3003
// How long a tunnel may outlive a research container that exited cleanly before it is stopped
const TUNNEL_STOP_GRACE_MS = 120_000
// Longer than the tunnel's own wait for its last report to be collected
const TUNNEL_STOP_TIMEOUT_S = 40

export const jobNetworkName = (jobId: string) => `fusion-${jobId}`
export const tunnelContainerName = (jobId: string, tunnel: TunnelPlan) => `fusion-tunnel-${jobId}-${tunnel.index}`

const egressNetwork = () => process.env.FUSION_TUNNEL_EGRESS_NETWORK || 'bridge'
// A container's hostname is its id unless it was given another, which is what Docker resolves here
const ownContainer = () => process.env.SETUP_APP_CONTAINER || process.env.HOSTNAME

// The registry an image reference names: its first part when that is a host, Docker Hub otherwise
export const registryOf = (image: string): string => {
    const [first, ...rest] = image.split('/')
    return rest.length > 0 && (first.includes('.') || first.includes(':') || first === 'localhost')
        ? first
        : 'docker.io'
}

const isStatus = (error: unknown, ...statuses: number[]) =>
    error instanceof DockerApiError && statuses.includes(error.statusCode)

const fusionLabels = (job: FusionJobRef, component: CONTAINER_TYPES, role: string) => ({
    app: `${component}-${job.jobId}`,
    component,
    'part-of': sanitize(job.title.toLowerCase()),
    instance: job.jobId,
    'managed-by': CONTAINER_TYPES.SETUP_APP,
    [LABELS.FUSION_ROLE]: role,
    [LABELS.FUSION_ENCLAVE]: orgSlug(),
})

// Joining a network this Setup App is already on answers 403, which a restart makes the usual case
const joinJobNetwork = async (jobId: string): Promise<void> => {
    const container = ownContainer()
    if (!container) throw new Error('Set SETUP_APP_CONTAINER: fusion on Docker needs the Setup App in a container')
    try {
        await dockerApiCall('POST', `networks/${jobNetworkName(jobId)}/connect`, { Container: container })
    } catch (error: unknown) {
        if (!isStatus(error, 403)) throw error
    }
}

const createAndStart = async (name: string, container: unknown): Promise<void> => {
    const created = await dockerApiCall('POST', `containers/create?name=${name}`, container)
    if (!('Id' in created) || !created.Id) throw new Error(`Docker did not create ${name}`)
    await dockerApiCall('POST', `containers/${created.Id}/start`)
}

export const launchFusionStudy = async (job: FusionJobRef, toaEndpointWithJobId: string): Promise<void> => {
    const plan = planFusionJob(job)
    const network = jobNetworkName(job.jobId)
    const image = tunnelImage()
    try {
        await dockerApiCall('POST', 'networks/create', {
            Name: network,
            Internal: true,
            Labels: { instance: job.jobId, 'managed-by': CONTAINER_TYPES.SETUP_APP },
        })
        await joinJobNetwork(job.jobId)

        // The daemon forwards DOCKER_REGISTRY_AUTH to whichever registry an image names. That credential
        // is the study registry's, so the tunnel image is pulled only from that same registry, and one
        // kept anywhere else has to be on the daemon already.
        if (registryOf(image) === registryOf(job.containerLocation)) await pullContainer(image)
        for (const tunnel of plan.tunnels) {
            await createAndStart(tunnelContainerName(job.jobId, tunnel), {
                Image: image,
                Labels: {
                    ...fusionLabels(job, CONTAINER_TYPES.FUSION_TUNNEL, plan.role),
                    [LABELS.FUSION_LEG]: tunnel.leg.legId,
                },
                // The provisioning token goes to the tunnel only, never to the research container
                Env: [`PORT=${TUNNEL_PORT}`, `FUSION_PROVISION_TOKEN=${tunnel.provisionToken}`],
                HostConfig: { NetworkMode: egressNetwork(), ReadonlyRootfs: true },
                NetworkingConfig: { EndpointsConfig: { [egressNetwork()]: {}, [network]: {} } },
            })
        }

        const researchNetwork = process.env.RESEARCH_CONTAINER_NETWORK
        const research = createContainerObject(
            job.containerLocation,
            job.jobId,
            job.title,
            toaEndpointWithJobId,
            researchNetwork ?? network,
        )
        const fusionEnv = researchFusionEnv(
            plan,
            (tunnel) => `http://${tunnelContainerName(job.jobId, tunnel)}:${TUNNEL_PORT}`,
        )
        await pullContainer(job.containerLocation)
        await createAndStart(`rc-${job.jobId}`, {
            ...research,
            Labels: { ...research.Labels, [LABELS.FUSION_ROLE]: plan.role, [LABELS.FUSION_ENCLAVE]: orgSlug() },
            Env: [
                ...research.Env,
                ...Object.entries({ ...fusionEnv.plain, ...fusionEnv.secret }).map(
                    ([name, value]) => `${name}=${value}`,
                ),
            ],
            NetworkingConfig: {
                EndpointsConfig: { [network]: {}, ...(researchNetwork ? { [researchNetwork]: {} } : {}) },
            },
        })
        console.log(`Successfully deployed fusion job ${job.jobId} with ${plan.tunnels.length} tunnel(s)`)
    } catch (error: unknown) {
        const errMsg = `Docker API Call Error: Failed to deploy fusion job ${job.jobId}. Cause: ${errorMessage(error)}`
        console.error(errMsg)
        throw new Error(errMsg, { cause: error })
    }
}

export const locateDockerTunnel = async (job: FusionJobRef, tunnel: TunnelPlan): Promise<TunnelLocation> => {
    const name = tunnelContainerName(job.jobId, tunnel)
    let container: DockerApiContainerResponse
    try {
        container = (await dockerApiCall('GET', `containers/${name}/json`)) as DockerApiContainerResponse
    } catch (error: unknown) {
        // Removed with the rest of the job: there is nothing left to broker
        if (isStatus(error, 404)) return { state: 'exited' }
        throw error
    }
    if (container.State.Running) {
        // A Setup App that was replaced is no longer on the job's network
        await joinJobNetwork(job.jobId)
        return { state: 'running', url: `http://${name}:${TUNNEL_PORT}` }
    }
    if (container.State.Status === 'exited' || container.State.Status === 'dead') {
        return { state: 'exited', exitCode: container.State.ExitCode }
    }
    return { state: 'pending' }
}

const isManaged = (container: DockerApiContainersResponse, component: CONTAINER_TYPES) =>
    container.Labels?.component === component && container.Labels?.['managed-by'] === CONTAINER_TYPES.SETUP_APP

export const isFusionContainer = (container: DockerApiContainersResponse) =>
    container.Labels?.[LABELS.FUSION_ROLE] !== undefined

// Several Setup Apps can share one Docker daemon, each seeing the containers of all of them. A fusion
// job belongs to the organization that launched it, and only that one may report on it or remove it.
export const isForeignFusionContainer = (container: DockerApiContainersResponse) =>
    isFusionContainer(container) && container.Labels[LABELS.FUSION_ENCLAVE] !== process.env.MANAGEMENT_APP_MEMBER_ID

const remove = async (id: string): Promise<void> => {
    try {
        await dockerApiCall('DELETE', `containers/${id}`)
    } catch (error: unknown) {
        if (!isStatus(error, 404)) throw error
    }
}

const removeJobNetwork = async (jobId: string): Promise<void> => {
    const network = jobNetworkName(jobId)
    try {
        await dockerApiCall('POST', `networks/${network}/disconnect`, { Container: ownContainer(), Force: true })
    } catch (error: unknown) {
        console.log(`Could not leave network ${network}: ${errorMessage(error)}`)
    }
    try {
        await dockerApiCall('DELETE', `networks/${network}`)
    } catch (error: unknown) {
        if (!isStatus(error, 404)) throw error
    }
}

const stopTunnels = async (tunnels: DockerApiContainersResponse[]): Promise<void> => {
    for (const tunnel of tunnels.filter((container) => container.State === 'running')) {
        console.log(`Stopping fusion tunnel ${tunnel.Id}: its research container is gone`)
        // SIGTERM: the tunnel holds out a last report for its broker before it exits
        await dockerApiCall('POST', `containers/${tunnel.Id}/stop?t=${TUNNEL_STOP_TIMEOUT_S}`)
    }
}

// A fusion job is taken down as a whole. Its research container is not removed the moment it exits
// cleanly, as an ordinary one is: the tunnels still have a session to close and a last report to hand
// over, and while the Management App lists the job a missing container would have it launched again.
const cleanupFusionJob = async (
    jobId: string,
    containers: DockerApiContainersResponse[],
    supervisor: FusionSupervisor,
): Promise<void> => {
    const tunnels = containers.filter((container) => isManaged(container, CONTAINER_TYPES.FUSION_TUNNEL))
    const research = containers.find((container) => isManaged(container, CONTAINER_TYPES.RESEARCH_CONTAINER))

    if (research) {
        if (research.State !== 'exited') return
        const inspected = (await dockerApiCall('GET', `containers/${research.Id}/json`)) as DockerApiContainerResponse
        // A failed one is reported and removed by the errored-jobs check; the tunnels follow then
        if (inspected.State.ExitCode !== 0) return

        // Once, and while the run is still open: a source's log is all it delivers, a destination's
        // follows its results.
        if (await supervisor.wantsLogUpload(jobId, research.Labels[LABELS.FUSION_ROLE])) {
            await toaSendLogs(jobId, await dockerGetContainerLogs(research.Id))
            supervisor.markLogUploaded(jobId)
        }
        if (Date.now() - Date.parse(inspected.State.FinishedAt) > TUNNEL_STOP_GRACE_MS) await stopTunnels(tunnels)
    } else {
        await stopTunnels(tunnels)
    }

    const isRunning = tunnels.some((container) => container.State !== 'exited' && container.State !== 'dead')
    if (isRunning || supervisor.isServing(jobId) || supervisor.isListed(jobId)) return

    console.log(`Removing the containers and network of fusion job ${jobId}`)
    for (const container of [...tunnels, ...(research ? [research] : [])]) await remove(container.Id)
    await removeJobNetwork(jobId)
}

export const cleanupFusionJobs = async (
    containers: DockerApiContainersResponse[],
    supervisor: FusionSupervisor = fusionSupervisor,
): Promise<void> => {
    const byJob = new Map<string, DockerApiContainersResponse[]>()
    for (const container of containers.filter(isFusionContainer)) {
        if (isForeignFusionContainer(container)) continue
        const jobId = String(container.Labels.instance)
        byJob.set(jobId, [...(byJob.get(jobId) ?? []), container])
    }
    for (const [jobId, jobContainers] of byJob) {
        try {
            await cleanupFusionJob(jobId, jobContainers, supervisor)
        } catch (error: unknown) {
            console.error(`Failed to clean up fusion job ${jobId}. Cause: ${errorMessage(error)}`)
        }
    }
}
