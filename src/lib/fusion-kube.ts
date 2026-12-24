import { k8sApiCall } from './api'
import { planFusionJob, researchFusionEnv, tunnelImage, type FusionJobRef, type TunnelPlan } from './fusion-plan'
import type { TunnelLocation } from './fusion-supervisor'
import { createKubernetesJob, getNamespace } from './kube'
import { CONTAINER_TYPES, KubernetesApiError, KubernetesApiJobsResponse, KubernetesPod, LABELS } from './types'
import { errorMessage } from './utils'

// Kubernetes: the tunnels are sidecars in the research pod, one port each, and the research container
// reaches them on localhost. The tokens are kept in a Secret made for the job and referenced from the
// pod, so they never appear in the Job's own spec.

export const fusionSecretName = (jobId: string) => `fusion-${jobId}`
export const tunnelContainerName = (tunnel: TunnelPlan) => `fusion-tunnel-${tunnel.index}`
const provisionKey = (tunnel: TunnelPlan) => `provision-${tunnel.index}`

type Container = { name: string; env: unknown[]; [key: string]: unknown }
type PodSpec = { containers: Container[]; imagePullSecrets: Array<{ name?: string }> }

const fromSecret = (secret: string, name: string, key: string) => ({
    name,
    valueFrom: { secretKeyRef: { name: secret, key } },
})

export function createFusionKubernetesResources(job: FusionJobRef, toaEndpointWithJobId: string) {
    const plan = planFusionJob(job)
    const secretName = fusionSecretName(job.jobId)
    const fusionEnv = researchFusionEnv(plan, (tunnel) => `http://127.0.0.1:${tunnel.port}`)

    const secret = {
        apiVersion: 'v1',
        kind: 'Secret',
        type: 'Opaque',
        metadata: {
            name: secretName,
            namespace: getNamespace(),
            labels: {
                component: CONTAINER_TYPES.FUSION_TUNNEL,
                instance: job.jobId,
                'managed-by': CONTAINER_TYPES.SETUP_APP,
            },
        },
        stringData: {
            ...fusionEnv.secret,
            ...Object.fromEntries(plan.tunnels.map((tunnel) => [provisionKey(tunnel), tunnel.provisionToken])),
        },
    }

    const kubeJob = createKubernetesJob(job.containerLocation, job.jobId, job.title, toaEndpointWithJobId)
    const labels = { [LABELS.FUSION_ROLE]: plan.role }
    Object.assign(kubeJob.metadata.labels, labels)
    Object.assign(kubeJob.spec.template.metadata.labels, labels)

    const podSpec = kubeJob.spec.template.spec as PodSpec
    const [research] = podSpec.containers
    research.env.push(
        ...Object.entries(fusionEnv.plain).map(([name, value]) => ({ name, value })),
        ...Object.keys(fusionEnv.secret).map((name) => fromSecret(secretName, name, name)),
    )
    for (const tunnel of plan.tunnels) {
        podSpec.containers.push({
            name: tunnelContainerName(tunnel),
            image: tunnelImage(),
            ports: [{ containerPort: tunnel.port }],
            env: [
                { name: 'PORT', value: String(tunnel.port) },
                // To the tunnel only, never to the research container
                fromSecret(secretName, 'FUSION_PROVISION_TOKEN', provisionKey(tunnel)),
            ],
            securityContext: { readOnlyRootFilesystem: true, allowPrivilegeEscalation: false },
        })
    }
    if (process.env.FUSION_TUNNEL_PULL_SECRET) {
        podSpec.imagePullSecrets.push({ name: process.env.FUSION_TUNNEL_PULL_SECRET })
    }

    return { secret, kubeJob }
}

const isStatus = (error: unknown, status: number) => error instanceof KubernetesApiError && error.statusCode === status

export async function deleteFusionSecret(jobId: string): Promise<void> {
    try {
        await k8sApiCall(undefined, `secrets/${fusionSecretName(jobId)}`, 'DELETE')
    } catch (error: unknown) {
        if (!isStatus(error, 404)) throw error
    }
}

export async function launchFusionKubernetesJob(job: FusionJobRef, toaEndpointWithJobId: string): Promise<void> {
    const { secret, kubeJob } = createFusionKubernetesResources(job, toaEndpointWithJobId)
    try {
        try {
            await k8sApiCall(undefined, 'secrets', 'POST', secret)
        } catch (error: unknown) {
            // Left by an earlier attempt at this job. The tokens are derived, so it holds the same ones.
            if (!isStatus(error, 409)) throw error
        }
        await k8sApiCall('batch', 'jobs', 'POST', kubeJob)
        console.log(`Successfully deployed fusion job ${job.jobId} with ${secret.metadata.name}`)
    } catch (error: unknown) {
        await deleteFusionSecret(job.jobId).catch(() => undefined)
        const errMsg = `K8s API Call Error: Failed to deploy fusion job ${job.jobId}. Cause: ${errorMessage(error)}`
        console.error(errMsg)
        throw new Error(errMsg, { cause: error })
    }
}

export async function locateKubernetesTunnel(job: FusionJobRef, tunnel: TunnelPlan): Promise<TunnelLocation> {
    const selector = encodeURIComponent(
        `${LABELS.INSTANCE}=${job.jobId},${LABELS.MANAGED_BY}=${CONTAINER_TYPES.SETUP_APP}`,
    )
    const pods = (await k8sApiCall(undefined, `pods?labelSelector=${selector}`, 'GET')) as KubernetesApiJobsResponse
    const [pod] = pods.items as KubernetesPod[]
    const status = pod?.status?.containerStatuses?.find((container) => container.name === tunnelContainerName(tunnel))
    if (!pod || !status) return { state: 'pending' }
    if ('terminated' in status.state) return { state: 'exited', exitCode: status.state['terminated'].exitCode }
    if ('running' in status.state && pod.status?.podIP) {
        return { state: 'running', url: `http://${pod.status.podIP}:${tunnel.port}` }
    }
    return { state: 'pending' }
}
