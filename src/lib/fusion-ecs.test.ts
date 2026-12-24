// The fusion paths of the ECS backend: the task definition, the launch and the errored-jobs check.
import { ECSClient, LogDriver, RegisterTaskDefinitionCommand, TaskStopCode, type Task } from '@aws-sdk/client-ecs'
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { mockClient } from 'aws-sdk-client-mock'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { JOB_ID, fusionJob, hubJob, useOrgKey } from '@/tests/fusion.helpers'
import * as api from './api'
import * as aws from './aws'
import { checkForAWSErroredJobs } from './aws-check-jobs'
import { runAWSStudies } from './aws-run-studies'
import { deleteFusionSecret, fusionTaskDefinitionExtras, locateEcsTunnel, putFusionSecret } from './fusion-aws'
import { fusionSupervisor } from './fusion-supervisor'

vi.mock('./api')
vi.mock('./aws', async (original) => {
    const actual = await original<typeof import('./aws')>()
    return {
        ...actual,
        getECSTaskDefinition: vi.fn(),
        registerECSTaskDefinition: vi.fn(actual.registerECSTaskDefinition),
        runECSFargateTask: vi.fn(),
        getAllTasksWithJobId: vi.fn(),
        getAllTaskDefinitionsWithJobId: vi.fn(),
        deleteECSTaskDefinitions: vi.fn(),
        describeECSTasks: vi.fn(),
        getLogsForTask: vi.fn(),
    }
})
vi.mock('./fusion-aws', async (original) => ({
    ...(await original<typeof import('./fusion-aws')>()),
    putFusionSecret: vi.fn(),
    deleteFusionSecret: vi.fn(),
    locateEcsTunnel: vi.fn(),
}))

const ecs = mockClient(ECSClient)
const ARN = 'arn:aws:secretsmanager:us-east-1:000000000000:secret:fusion-abc'
const TAG = 'https://bma:12345=dp-a'

const logConfiguration = () => ({ logDriver: LogDriver.AWSLOGS, options: { 'awslogs-stream-prefix': 'default' } })
const baseTaskDefinition = () => ({
    family: 'base',
    containerDefinitions: [
        { name: 'Proxy', image: 'registry/proxy:1', logConfiguration: logConfiguration() },
        { name: 'NoLogs', image: 'registry/quiet:1' },
        {
            name: 'ResearchContainer',
            image: 'placeholder',
            environment: [{ name: 'foo', value: 'bar' }],
            secrets: [{ name: 'EXISTING', valueFrom: 'arn:existing' }],
            logConfiguration: logConfiguration(),
        },
    ],
})
const register = (definition: unknown, extras?: aws.TaskDefinitionExtras) =>
    aws.registerECSTaskDefinition(
        new ECSClient(),
        definition as never,
        'family',
        'https://toa/api/job/1',
        'harbor.example/code:tag',
        'job-prefix',
        'researcher',
        [],
        ...(extras ? [extras] : []),
    )
const registered = () => ecs.commandCalls(RegisterTaskDefinitionCommand)[0].args[0].input.containerDefinitions ?? []

describe('registerECSTaskDefinition', () => {
    beforeEach(() => {
        useOrgKey()
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        ecs.reset()
        ecs.on(RegisterTaskDefinitionCommand).resolves({})
        vi.spyOn(console, 'log').mockImplementation(() => {})
    })

    it('puts the study image on the research container only: every other container keeps its own', async () => {
        await register(baseTaskDefinition())

        const [proxy, quiet, research] = registered()
        expect(proxy).toEqual({
            name: 'Proxy',
            image: 'registry/proxy:1',
            logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-stream-prefix': 'job-prefix' } },
        })
        expect(quiet).toEqual({ name: 'NoLogs', image: 'registry/quiet:1' })
        expect(research.image).toBe('harbor.example/code:tag')
        expect(research.environment).toEqual([
            { name: 'foo', value: 'bar' },
            { name: 'TRUSTED_OUTPUT_ENDPOINT', value: 'https://toa/api/job/1' },
            { name: 'RESEARCHER_ID', value: 'researcher' },
        ])
        expect(research.secrets).toEqual([{ name: 'EXISTING', valueFrom: 'arn:existing' }])
    })

    it('refuses a base definition in which it cannot tell the research container', async () => {
        const definition = baseTaskDefinition()
        definition.containerDefinitions[2].name = 'Study'

        await expect(register(definition)).rejects.toThrow('name one ResearchContainer')
    })

    it('adds the tunnels of a fusion job beside the research container', async () => {
        await register(baseTaskDefinition(), fusionTaskDefinitionExtras(hubJob(), ARN))

        const containers = registered()
        expect(containers.map((container) => [container.name, container.image])).toEqual([
            ['Proxy', 'registry/proxy:1'],
            ['NoLogs', 'registry/quiet:1'],
            ['ResearchContainer', 'harbor.example/code:tag'],
            ['FusionTunnel0', 'registry/tunnel:1'],
            ['FusionTunnel1', 'registry/tunnel:1'],
        ])
        const research = containers[2]
        expect(research.environment?.map((entry) => entry.name)).toEqual([
            'foo',
            'TRUSTED_OUTPUT_ENDPOINT',
            'RESEARCHER_ID',
            'FUSION_ROLE',
            'FUSION_TUNNEL_ENDPOINTS',
        ])
        expect(research.secrets).toEqual([
            { name: 'EXISTING', valueFrom: 'arn:existing' },
            { name: 'FUSION_TUNNEL_TOKENS', valueFrom: `${ARN}:FUSION_TUNNEL_TOKENS::` },
        ])
        // A tunnel logs where the research container does, and is told nothing about the study
        expect(containers[3].logConfiguration).toEqual(research.logConfiguration)
        expect(containers[3].environment).toEqual([{ name: 'PORT', value: '3003' }])
    })

    it('adds the tunnel to a base definition whose research container has no secrets', async () => {
        const [, , research] = baseTaskDefinition().containerDefinitions
        const { secrets: _none, ...container } = research

        await register({ containerDefinitions: [container] }, fusionTaskDefinitionExtras(fusionJob(), ARN))

        expect(registered()[0].secrets).toEqual([
            { name: 'FUSION_TUNNEL_TOKEN', valueFrom: `${ARN}:FUSION_TUNNEL_TOKEN::` },
        ])
        expect(registered()).toHaveLength(2)
    })

    it('registers a definition that lists no containers as it did before', async () => {
        await register({ family: 'base' })

        expect(ecs.commandCalls(RegisterTaskDefinitionCommand)[0].args[0].input.containerDefinitions).toBeUndefined()
    })
})

describe('runAWSStudies with fusion jobs', () => {
    const ordinary = { jobId: 'ordinary', title: 'Ordinary', containerLocation: 'image', researcherId: 'r' }

    beforeEach(() => {
        useOrgKey()
        process.env.FUSION_TUNNEL_IMAGE = 'registry/tunnel:1'
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(aws.getAllTasksWithJobId).mockResolvedValue([])
        vi.mocked(aws.getAllTaskDefinitionsWithJobId).mockResolvedValue([])
        vi.mocked(aws.getECSTaskDefinition).mockResolvedValue({ $metadata: {}, taskDefinition: { family: 'base' } })
        vi.mocked(aws.registerECSTaskDefinition).mockResolvedValue({ $metadata: {}, taskDefinition: { family: 'new' } })
        vi.mocked(putFusionSecret).mockResolvedValue(ARN)
        vi.spyOn(fusionSupervisor, 'reconcile').mockImplementation(() => {})
        vi.spyOn(fusionSupervisor, 'ensure').mockImplementation(() => {})
    })

    it('launches a fusion job with its secret, its tunnels and a tag naming its role', async () => {
        const job = fusionJob()
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [ordinary, job] })

        await runAWSStudies({ ignoreAWSJobs: false })

        const [plain, fusion] = vi.mocked(aws.registerECSTaskDefinition).mock.calls
        // An ordinary job is registered with the arguments it always had
        expect(plain).toHaveLength(8)
        expect(plain[7]).not.toContainEqual({ key: 'fusionRole', value: 'source' })

        expect(putFusionSecret).toHaveBeenCalledExactlyOnceWith(expect.any(SecretsManagerClient), job, TAG)
        expect(fusion[7]).toContainEqual({ key: 'fusionRole', value: 'source' })
        expect(fusion[8]).toEqual(fusionTaskDefinitionExtras(job, ARN))
        expect(api.toaUpdateJobStatus).toHaveBeenCalledWith(JOB_ID, { status: 'JOB-PROVISIONING' })
    })

    it('brokers every listed fusion job, launched this poll or long ago', async () => {
        const job = fusionJob()
        // Already in AWS, so not launched again
        vi.mocked(aws.getAllTaskDefinitionsWithJobId).mockResolvedValue([
            { ResourceARN: 'task-def', Tags: [{ Key: 'jobId', Value: JOB_ID }] },
        ])
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [ordinary, job] })

        await runAWSStudies({ ignoreAWSJobs: false })

        expect(putFusionSecret).not.toHaveBeenCalled()
        expect(fusionSupervisor.reconcile).toHaveBeenCalledWith([job])
        expect(fusionSupervisor.ensure).toHaveBeenCalledExactlyOnceWith(job, expect.any(Function))

        const [, locate] = vi.mocked(fusionSupervisor.ensure).mock.calls[0]
        const tunnel = { index: 0 } as never
        await locate(job, tunnel)
        expect(locateEcsTunnel).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            'MOCK_ECS_CLUSTER',
            job,
            tunnel,
        )
    })

    it('does not broker a fusion job whose launch just failed', async () => {
        vi.mocked(putFusionSecret).mockRejectedValue(new Error('AccessDenied'))
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [fusionJob()] })

        await runAWSStudies({ ignoreAWSJobs: false })

        expect(api.toaUpdateJobStatus).toHaveBeenCalledWith(JOB_ID, {
            status: 'JOB-ERRORED',
            message: 'Failed to launch job',
        })
        expect(fusionSupervisor.ensure).not.toHaveBeenCalled()
        expect(aws.runECSFargateTask).not.toHaveBeenCalled()
    })

    it('leaves the supervisor alone when this enclave runs no fusion jobs', async () => {
        delete process.env.FUSION_TUNNEL_IMAGE
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [ordinary] })

        await runAWSStudies({ ignoreAWSJobs: false })

        expect(fusionSupervisor.reconcile).not.toHaveBeenCalled()
    })
})

describe('checkForAWSErroredJobs with fusion jobs', () => {
    const TASK_ARN = 'arn:aws:ecs:us-east-1:000000000000:task/cluster/task-1'
    const logs = [{ timestamp: 1, message: 'served two rounds' }]
    const task = (role: string, containers: Task['containers'], more: Partial<Task> = {}): Task => ({
        taskArn: TASK_ARN,
        lastStatus: 'STOPPED',
        stopCode: TaskStopCode.ESSENTIAL_CONTAINER_EXITED,
        stoppedAt: new Date(Date.now() - 3600_000),
        tags: [
            { key: 'jobId', value: JOB_ID },
            { key: 'fusionRole', value: role },
        ],
        containers,
        ...more,
    })
    const stopped = (...tasks: Task[]) => {
        vi.mocked(aws.getAllTasksWithJobId).mockResolvedValue([{ ResourceARN: TASK_ARN }])
        vi.mocked(aws.describeECSTasks).mockResolvedValue({ $metadata: {}, tasks })
    }

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {})
        vi.spyOn(console, 'error').mockImplementation(() => {})
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({ jobs: [] })
        vi.mocked(aws.getAllTaskDefinitionsWithJobId).mockResolvedValue([])
        vi.mocked(aws.getLogsForTask).mockResolvedValue(logs)
        vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'JOB-RUNNING' } as never)
        vi.spyOn(fusionSupervisor, 'needsLogUpload').mockReturnValue(true)
        vi.spyOn(fusionSupervisor, 'markLogUploaded').mockImplementation(() => {})
    })

    it('sends the log of a source that finished cleanly, and ignores how its tunnel was stopped', async () => {
        stopped(
            task('source', [
                { name: 'FusionTunnel0', exitCode: 143 },
                { name: 'ResearchContainer', exitCode: 0 },
            ]),
        )

        await checkForAWSErroredJobs()

        expect(aws.getLogsForTask).toHaveBeenCalledWith('task-1', JOB_ID)
        expect(api.toaSendLogs).toHaveBeenCalledExactlyOnceWith(JOB_ID, logs)
        expect(fusionSupervisor.markLogUploaded).toHaveBeenCalledWith(JOB_ID)
        expect(api.toaUpdateJobStatus).not.toHaveBeenCalled()
    })

    it('sends the log of a destination that finished cleanly only once its results are in', async () => {
        stopped(task('destination', [{ name: 'ResearchContainer', exitCode: 0 }]))
        await checkForAWSErroredJobs()
        expect(api.toaSendLogs).not.toHaveBeenCalled()

        vi.mocked(api.managementAppGetJobStatus).mockResolvedValue({ status: 'RUN-COMPLETE' } as never)
        await checkForAWSErroredJobs()
        expect(api.toaSendLogs).toHaveBeenCalledExactlyOnceWith(JOB_ID, logs)
    })

    it('sends that log once', async () => {
        vi.mocked(fusionSupervisor.needsLogUpload).mockReturnValue(false)
        stopped(task('source', [{ name: 'ResearchContainer', exitCode: 0 }]))

        await checkForAWSErroredJobs()

        expect(api.toaSendLogs).not.toHaveBeenCalled()
    })

    it('waits a poll for logs CloudWatch has not delivered yet', async () => {
        vi.mocked(aws.getLogsForTask).mockResolvedValue([])
        stopped(task('source', [{ name: 'ResearchContainer', exitCode: 0 }], { stoppedAt: new Date() }))

        await checkForAWSErroredJobs()

        expect(api.toaSendLogs).not.toHaveBeenCalled()
        expect(fusionSupervisor.markLogUploaded).not.toHaveBeenCalled()
    })

    it('uploads no log for a destination that finished cleanly: its outputs are its delivery', async () => {
        stopped(task('destination', [{ name: 'ResearchContainer', exitCode: 0 }]))

        await checkForAWSErroredJobs()

        expect(api.toaSendLogs).not.toHaveBeenCalled()
    })

    it('still reports a fusion research container that failed', async () => {
        stopped(
            task('destination', [
                { name: 'FusionTunnel0', exitCode: 1 },
                { name: 'ResearchContainer', exitCode: 3 },
            ]),
        )

        await checkForAWSErroredJobs()

        expect(api.toaUpdateJobStatus).toHaveBeenCalledExactlyOnceWith(JOB_ID, {
            status: 'JOB-ERRORED',
            message: 'Task container stopped with non-zero exit code',
        })
        expect(api.toaSendLogs).toHaveBeenCalledExactlyOnceWith(JOB_ID, logs)
    })

    it('deletes the secret of a fusion job together with its orphaned task definition', async () => {
        vi.mocked(aws.getAllTasksWithJobId).mockResolvedValue([])
        vi.mocked(aws.getAllTaskDefinitionsWithJobId).mockResolvedValue([
            {
                ResourceARN: 'fusion-def',
                Tags: [
                    { Key: 'jobId', Value: JOB_ID },
                    { Key: 'fusionRole', Value: 'source' },
                ],
            },
            { ResourceARN: 'ordinary-def', Tags: [{ Key: 'jobId', Value: 'ordinary' }] },
            {
                Tags: [
                    { Key: 'jobId', Value: 'listed' },
                    { Key: 'fusionRole', Value: 'source' },
                ],
            },
        ])
        vi.mocked(api.managementAppGetReadyStudiesRequest).mockResolvedValue({
            jobs: [{ jobId: 'listed', title: 't', containerLocation: 'c', researcherId: 'r' }],
        })

        await checkForAWSErroredJobs()

        expect(deleteFusionSecret).toHaveBeenCalledExactlyOnceWith(expect.any(SecretsManagerClient), JOB_ID)
    })
})
