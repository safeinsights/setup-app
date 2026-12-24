import { ECSClient } from '@aws-sdk/client-ecs'
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api'
import {
    CreateSecretCommand,
    DeleteSecretCommand,
    PutSecretValueCommand,
    ResourceExistsException,
    SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { JOB_ID, fusionJob, hubJob, useOrgKey } from '@/tests/fusion.helpers'
import { describeECSTasks, getTaskResourcesByJobId } from './aws'
import {
    deleteFusionSecret,
    fusionSecretName,
    fusionTaskDefinitionExtras,
    locateEcsTunnel,
    putFusionSecret,
} from './fusion-aws'
import { planFusionJob } from './fusion-plan'

vi.mock('./aws', async (original) => ({
    ...(await original<typeof import('./aws')>()),
    describeECSTasks: vi.fn(),
    getTaskResourcesByJobId: vi.fn(),
}))

const secrets = mockClient(SecretsManagerClient)
const ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:fusion-abc'

describe('fusion on ECS', () => {
    beforeEach(() => {
        useOrgKey()
        secrets.reset()
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        delete process.env.FUSION_SECRET_PREFIX
    })

    describe('the secret of a job', () => {
        it('is named after the job, under a prefix the operator can change', () => {
            expect(fusionSecretName(JOB_ID)).toBe(`safeinsights/setup-app/fusion/${JOB_ID}`)
            process.env.FUSION_SECRET_PREFIX = 'enclave-a/'
            expect(fusionSecretName(JOB_ID)).toBe(`enclave-a/${JOB_ID}`)
        })

        it('holds the tokens of every tunnel and of the research container, tagged like the task', async () => {
            const job = hubJob()
            const plan = planFusionJob(job)
            secrets.on(CreateSecretCommand).resolves({ ARN })

            expect(await putFusionSecret(new SecretsManagerClient(), job, 'https://bma=dp-a')).toBe(ARN)

            const input = secrets.commandCalls(CreateSecretCommand)[0].args[0].input
            expect(input.Name).toBe(`safeinsights/setup-app/fusion/${JOB_ID}`)
            expect(input.Tags).toEqual([
                { Key: 'jobId', Value: JOB_ID },
                { Key: 'managementApp', Value: 'https://bma=dp-a' },
            ])
            const stored = JSON.parse(String(input.SecretString))
            expect(Object.keys(stored).sort()).toEqual(['FUSION_TUNNEL_TOKENS', 'provision-0', 'provision-1'])
            expect(stored['provision-1']).toBe(plan.tunnels[1].provisionToken)
            expect(JSON.parse(stored.FUSION_TUNNEL_TOKENS)).toEqual({
                'dp-a': plan.tunnels[0].localApiToken,
                'dp-b': plan.tunnels[1].localApiToken,
            })
        })

        it('replaces the value of a secret an earlier attempt left behind', async () => {
            secrets.on(CreateSecretCommand).rejects(new ResourceExistsException({ message: 'exists', $metadata: {} }))
            secrets.on(PutSecretValueCommand).resolves({ ARN })

            expect(await putFusionSecret(new SecretsManagerClient(), fusionJob(), 'tag')).toBe(ARN)
            expect(secrets.commandCalls(PutSecretValueCommand)[0].args[0].input.SecretId).toBe(fusionSecretName(JOB_ID))
        })

        it('fails on any other error', async () => {
            secrets.on(CreateSecretCommand).rejects(new Error('AccessDenied'))

            await expect(putFusionSecret(new SecretsManagerClient(), fusionJob(), 'tag')).rejects.toThrow(
                'AccessDenied',
            )
        })

        it('is deleted outright with the job', async () => {
            secrets.on(DeleteSecretCommand).resolves({})

            await deleteFusionSecret(new SecretsManagerClient(), JOB_ID)

            expect(secrets.commandCalls(DeleteSecretCommand)[0].args[0].input).toEqual({
                SecretId: fusionSecretName(JOB_ID),
                ForceDeleteWithoutRecovery: true,
            })
        })
    })

    describe('fusionTaskDefinitionExtras', () => {
        it('adds one tunnel container and points the research container at it', () => {
            const job = fusionJob()
            const [tunnel] = planFusionJob(job).tunnels

            const extras = fusionTaskDefinitionExtras(job, ARN)

            expect(extras.environment).toEqual([
                { name: 'FUSION_ROLE', value: 'source' },
                { name: 'FUSION_TUNNEL_ENDPOINT', value: 'http://127.0.0.1:3003' },
            ])
            expect(extras.secrets).toEqual([{ name: 'FUSION_TUNNEL_TOKEN', valueFrom: `${ARN}:FUSION_TUNNEL_TOKEN::` }])
            expect(extras.containers).toEqual([
                {
                    name: 'FusionTunnel0',
                    image: 'registry/tunnel:1',
                    essential: false,
                    readonlyRootFilesystem: true,
                    stopTimeout: 120,
                    portMappings: [{ containerPort: 3003, protocol: 'tcp' }],
                    environment: [{ name: 'PORT', value: '3003' }],
                    secrets: [{ name: 'FUSION_PROVISION_TOKEN', valueFrom: `${ARN}:provision-0::` }],
                },
            ])
            // No token is written into the task definition itself
            const text = JSON.stringify(extras)
            expect(text).not.toContain(tunnel.provisionToken)
            expect(text).not.toContain(tunnel.localApiToken)
        })

        it('adds a tunnel container per leg for a hub, each on its own port', () => {
            const extras = fusionTaskDefinitionExtras(hubJob(), ARN)

            expect(extras.containers.map(({ name, portMappings }) => [name, portMappings?.[0].containerPort])).toEqual([
                ['FusionTunnel0', 3003],
                ['FusionTunnel1', 3004],
            ])
            expect(extras.secrets).toEqual([
                { name: 'FUSION_TUNNEL_TOKENS', valueFrom: `${ARN}:FUSION_TUNNEL_TOKENS::` },
            ])
            expect(JSON.parse(String(extras.environment[1].value))).toEqual({
                'dp-a': 'http://127.0.0.1:3003',
                'dp-b': 'http://127.0.0.1:3004',
            })
        })
    })

    describe('locateEcsTunnel', () => {
        const job = hubJob()
        const ecs = new ECSClient()
        const tagging = new ResourceGroupsTaggingAPIClient()
        const second = () => planFusionJob(job).tunnels[1]
        const TASK = 'arn:aws:ecs:us-east-1:000000000000:task/cluster/abc'
        const locate = () => locateEcsTunnel(ecs, tagging, 'cluster', job, second())

        const tasks = (...list: Array<Record<string, unknown>>) => {
            vi.mocked(getTaskResourcesByJobId).mockResolvedValue([
                { ResourceARN: TASK },
                { ResourceARN: 'arn:aws:ecs:us-east-1:000000000000:task-definition/family:1' },
                {},
            ])
            vi.mocked(describeECSTasks).mockResolvedValue({ $metadata: {}, tasks: list })
        }
        const tunnel = (lastStatus: string, more: Record<string, unknown> = {}) => ({
            name: 'FusionTunnel1',
            lastStatus,
            networkInterfaces: [{ privateIpv4Address: '10.0.0.7' }],
            ...more,
        })

        it('waits until the job has a task', async () => {
            vi.mocked(getTaskResourcesByJobId).mockResolvedValue([
                { ResourceARN: 'arn:aws:ecs:r:a:task-definition/f:1' },
            ])

            expect(await locate()).toEqual({ state: 'pending' })
            expect(describeECSTasks).not.toHaveBeenCalled()
        })

        it('gives the task address and the port of that leg once the tunnel runs', async () => {
            tasks({ lastStatus: 'RUNNING', containers: [tunnel('RUNNING')] })

            expect(await locate()).toEqual({ state: 'running', url: 'http://10.0.0.7:3004' })
            expect(describeECSTasks).toHaveBeenCalledWith(ecs, 'cluster', [TASK])
        })

        it('prefers the task that is not stopped', async () => {
            tasks(
                { lastStatus: 'STOPPED', containers: [tunnel('STOPPED', { exitCode: 1 })] },
                { lastStatus: 'RUNNING', containers: [tunnel('RUNNING')] },
            )

            expect(await locate()).toMatchObject({ state: 'running' })
        })

        it('gives the exit code of a tunnel that stopped, or whose task did', async () => {
            tasks({ lastStatus: 'RUNNING', containers: [tunnel('STOPPED', { exitCode: 2 })] })
            expect(await locate()).toEqual({ state: 'exited', exitCode: 2 })

            tasks({ lastStatus: 'STOPPED', containers: [tunnel('RUNNING', { exitCode: 0 })] })
            expect(await locate()).toEqual({ state: 'exited', exitCode: 0 })
        })

        it.each([
            ['the task is not described yet', []],
            ['the task lists no containers yet', [{ lastStatus: 'PROVISIONING' }]],
            ['the tunnel is still starting', [{ lastStatus: 'PENDING', containers: [tunnel('PENDING')] }]],
            [
                'the tunnel has no address yet',
                [{ lastStatus: 'RUNNING', containers: [tunnel('RUNNING', { networkInterfaces: [] })] }],
            ],
            [
                'the tunnel has no network interface yet',
                [{ lastStatus: 'RUNNING', containers: [tunnel('RUNNING', { networkInterfaces: undefined })] }],
            ],
        ])('waits while %s', async (_, list) => {
            tasks(...list)

            expect(await locate()).toEqual({ state: 'pending' })
        })

        it('waits when ECS answers with no task list', async () => {
            vi.mocked(getTaskResourcesByJobId).mockResolvedValue([{ ResourceARN: TASK }])
            vi.mocked(describeECSTasks).mockResolvedValue({ $metadata: {} })

            expect(await locate()).toEqual({ state: 'pending' })
        })
    })
})
