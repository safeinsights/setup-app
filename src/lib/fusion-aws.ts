import { ECSClient, type ContainerDefinition } from '@aws-sdk/client-ecs'
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api'
import {
    CreateSecretCommand,
    DeleteSecretCommand,
    PutSecretValueCommand,
    ResourceExistsException,
    SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager'
import {
    describeECSTasks,
    getTaskResourcesByJobId,
    JOB_ID_TAG_KEY,
    MANAGEMENT_APP_TAG_KEY,
    type TaskDefinitionExtras,
} from './aws'
import { planFusionJob, researchFusionEnv, tunnelImage, type FusionJobRef, type TunnelPlan } from './fusion-plan'
import type { TunnelLocation } from './fusion-supervisor'
import { ensureValueWithError } from './utils'

// ECS: the tunnels are more containers in the job's own task, one port each, and the research
// container reaches them on localhost. The tokens are kept in a Secrets Manager secret made for the
// job and named in the task definition's `secrets`, so ECS injects them and the definition holds none.

export const TUNNEL_CONTAINER_PREFIX = 'FusionTunnel'
export const tunnelContainerName = (tunnel: TunnelPlan) => `${TUNNEL_CONTAINER_PREFIX}${tunnel.index}`
// ECS stops the rest of a task once the research container exits. A tunnel needs this long to close
// its session and hand its last report to the broker; it is the most Fargate allows.
const TUNNEL_STOP_TIMEOUT_S = 120

const provisionKey = (tunnel: TunnelPlan) => `provision-${tunnel.index}`

export const fusionSecretName = (jobId: string) =>
    `${process.env.FUSION_SECRET_PREFIX ?? 'safeinsights/setup-app/fusion/'}${jobId}`

// Creates the job's secret, or replaces its value when an earlier attempt left one. Returns its ARN.
export async function putFusionSecret(
    client: SecretsManagerClient,
    job: FusionJobRef,
    managementAppTag: string,
): Promise<string> {
    const plan = planFusionJob(job)
    const name = fusionSecretName(job.jobId)
    const secretString = JSON.stringify({
        ...researchFusionEnv(plan, () => '').secret,
        ...Object.fromEntries(plan.tunnels.map((tunnel) => [provisionKey(tunnel), tunnel.provisionToken])),
    })
    try {
        const created = await client.send(
            new CreateSecretCommand({
                Name: name,
                SecretString: secretString,
                Tags: [
                    { Key: JOB_ID_TAG_KEY, Value: job.jobId },
                    { Key: MANAGEMENT_APP_TAG_KEY, Value: managementAppTag },
                ],
            }),
        )
        return ensureValueWithError(created.ARN, `Secrets Manager returned no ARN for the tokens of job ${job.jobId}`)
    } catch (error: unknown) {
        if (!(error instanceof ResourceExistsException)) throw error
        const replaced = await client.send(new PutSecretValueCommand({ SecretId: name, SecretString: secretString }))
        return ensureValueWithError(replaced.ARN, `Secrets Manager returned no ARN for the tokens of job ${job.jobId}`)
    }
}

// Answers without an error when the secret is already gone
export async function deleteFusionSecret(client: SecretsManagerClient, jobId: string): Promise<void> {
    await client.send(new DeleteSecretCommand({ SecretId: fusionSecretName(jobId), ForceDeleteWithoutRecovery: true }))
}

// One JSON key of the job's secret, in the form ECS takes for a container secret
const secretKey = (secretArn: string, key: string) => `${secretArn}:${key}::`

export function fusionTaskDefinitionExtras(job: FusionJobRef, secretArn: string): TaskDefinitionExtras {
    const plan = planFusionJob(job)
    const fusionEnv = researchFusionEnv(plan, (tunnel) => `http://127.0.0.1:${tunnel.port}`)
    const image = tunnelImage()
    return {
        environment: Object.entries(fusionEnv.plain).map(([name, value]) => ({ name, value })),
        secrets: Object.keys(fusionEnv.secret).map((name) => ({ name, valueFrom: secretKey(secretArn, name) })),
        containers: plan.tunnels.map((tunnel): ContainerDefinition => ({
            name: tunnelContainerName(tunnel),
            image,
            // The research container's exit decides the task's; a tunnel's own end is its broker's to report
            essential: false,
            readonlyRootFilesystem: true,
            stopTimeout: TUNNEL_STOP_TIMEOUT_S,
            portMappings: [{ containerPort: tunnel.port, protocol: 'tcp' }],
            environment: [{ name: 'PORT', value: String(tunnel.port) }],
            // To the tunnel only, never to the research container
            secrets: [{ name: 'FUSION_PROVISION_TOKEN', valueFrom: secretKey(secretArn, provisionKey(tunnel)) }],
        })),
    }
}

export async function locateEcsTunnel(
    ecsClient: ECSClient,
    taggingClient: ResourceGroupsTaggingAPIClient,
    cluster: string,
    job: FusionJobRef,
    tunnel: TunnelPlan,
): Promise<TunnelLocation> {
    const resources = await getTaskResourcesByJobId(taggingClient, job.jobId)
    const taskArns = resources.flatMap(({ ResourceARN }) => (ResourceARN?.includes(':task/') ? [ResourceARN] : []))
    if (taskArns.length === 0) return { state: 'pending' }

    const { tasks = [] } = await describeECSTasks(ecsClient, cluster, taskArns)
    // A job is launched once, but a stopped task of an earlier attempt can still be listed
    const task = tasks.find(({ lastStatus }) => lastStatus !== 'STOPPED') ?? tasks[0]
    const container = task?.containers?.find(({ name }) => name === tunnelContainerName(tunnel))
    if (!container) return { state: 'pending' }
    if (container.lastStatus === 'STOPPED' || task.lastStatus === 'STOPPED') {
        return { state: 'exited', exitCode: container.exitCode }
    }
    const address = container.networkInterfaces?.[0]?.privateIpv4Address
    if (container.lastStatus === 'RUNNING' && address) {
        return { state: 'running', url: `http://${address}:${tunnel.port}` }
    }
    return { state: 'pending' }
}
