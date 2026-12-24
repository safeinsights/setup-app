import {
    managementAppGetJobStatus,
    managementAppGetReadyStudiesRequest,
    toaSendLogs,
    toaUpdateJobStatus,
} from '../lib/api'
import {
    deleteECSTaskDefinitions,
    describeECSTasks,
    getAllTaskDefinitionsWithJobId,
    getAllTasksWithJobId,
    getLogsForTask,
    JOB_ID_TAG_KEY,
    FUSION_ROLE_TAG_KEY,
    RESEARCH_CONTAINER_NAME,
    type LogEntry,
} from '../lib/aws'
import { deleteFusionSecret, TUNNEL_CONTAINER_PREFIX } from '../lib/fusion-aws'
import { fusionSupervisor } from '../lib/fusion-supervisor'
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager'
import { ensureValueWithError, filterOrphanTaskDefinitions, toManagementAppTagValue } from '../lib/utils'
import { ECSClient, type Task, TaskStopCode } from '@aws-sdk/client-ecs'
import { ResourceGroupsTaggingAPIClient } from '@aws-sdk/client-resource-groups-tagging-api'
import 'dotenv/config'

// CloudWatch can take a few minutes to make a stopped task's logs readable
export const LOG_DELIVERY_GRACE_MS = 5 * 60 * 1000

// ECS sets stopCode and exitCode while the task is still stopping, before stoppedAt is filled in
function logsMayStillArrive(task: Task): boolean {
    const stoppedAt = task.stoppedAt ?? task.executionStoppedAt ?? task.stoppingAt
    if (stoppedAt === undefined) return task.lastStatus !== 'STOPPED'
    return Date.now() - stoppedAt.getTime() < LOG_DELIVERY_GRACE_MS
}

async function cleanupTaskDefs(
    ecsClient: ECSClient,
    resourceTagClient: ResourceGroupsTaggingAPIClient,
    managementAppTag: string,
) {
    // Garbage collect orphan task definitions
    const bmaResults = await managementAppGetReadyStudiesRequest()
    const taskDefsWithJobId = await getAllTaskDefinitionsWithJobId(resourceTagClient, managementAppTag)
    const orphanTaskDefinitions = filterOrphanTaskDefinitions(bmaResults, taskDefsWithJobId)
    console.log(`Found ${orphanTaskDefinitions.length} orphan task definitions to delete`)
    await deleteECSTaskDefinitions(ecsClient, orphanTaskDefinitions)

    // A fusion job's tokens go with its task definition
    for (const taskDef of taskDefsWithJobId) {
        const isFusion = taskDef.Tags?.some((tag) => tag.Key === FUSION_ROLE_TAG_KEY)
        if (!isFusion || !orphanTaskDefinitions.includes(taskDef.ResourceARN ?? '')) continue
        const jobId = ensureValueWithError(taskDef.Tags?.find((tag) => tag.Key === JOB_ID_TAG_KEY)?.Value)
        await deleteFusionSecret(new SecretsManagerClient(), jobId)
    }
}

// The log of a clean fusion run: all a source delivers, and for a destination it follows the results
async function sendFusionLog(job: Task, jobId: string, role: string): Promise<void> {
    if (!(await fusionSupervisor.wantsLogUpload(jobId, role))) return
    const taskId = ensureValueWithError(job.taskArn?.split('/').at(-1))
    const logs = await getLogsForTask(taskId, jobId)
    if (logs.length === 0 && logsMayStillArrive(job)) {
        console.log(`No logs in CloudWatch yet for fusion job ${jobId}, checking again next poll`)
        return
    }
    await toaSendLogs(jobId, logs)
    fusionSupervisor.markLogUploaded(jobId)
}

export async function checkForAWSErroredJobs(): Promise<void> {
    /**
     * We check for errored jobs exclusively using AWS state since the PUT semantics
     * of updating status via TOA should be idempotent. This reduces load on the BMA
     * while also keeping the logic here extremely simple
     */
    const ecsClient = new ECSClient()
    const taggingClient = new ResourceGroupsTaggingAPIClient()
    const cluster = ensureValueWithError(process.env.ECS_CLUSTER, 'Env var ECS_CLUSTER not found')
    // Only our own enclave's resources are considered; others may share this account
    const managementAppTag = toManagementAppTagValue(
        ensureValueWithError(process.env.MANAGEMENT_APP_BASE_URL, 'Env var MANAGEMENT_APP_BASE_URL not found'),
        ensureValueWithError(process.env.MANAGEMENT_APP_MEMBER_ID, 'Env var MANAGEMENT_APP_MEMBER_ID not found'),
    )

    try {
        await reportErroredTasks(ecsClient, taggingClient, cluster, managementAppTag)
    } catch (error: unknown) {
        // Still tidy up so a failed lookup doesn't leave orphan task definitions behind,
        // but never let a cleanup failure hide the original error
        await cleanupTaskDefs(ecsClient, taggingClient, managementAppTag).catch((cleanupError: unknown) => {
            console.error(`Failed to clean up task definitions. Cause: ${cleanupError}`)
        })
        throw error
    }

    // Tidy AWS environment
    await cleanupTaskDefs(ecsClient, taggingClient, managementAppTag)
}

async function reportErroredTasks(
    ecsClient: ECSClient,
    taggingClient: ResourceGroupsTaggingAPIClient,
    cluster: string,
    managementAppTag: string,
): Promise<void> {
    const tasks = await getAllTasksWithJobId(taggingClient, managementAppTag)

    const taskArns: string[] = []

    tasks.forEach((task) => {
        /* v8 ignore start */
        if (task.ResourceARN !== undefined) {
            /* v8 ignore stop */
            taskArns.push(task.ResourceARN)
        }
    })

    if (taskArns.length == 0) {
        // There are no tasks to look into
        return
    }

    const data = await describeECSTasks(ecsClient, cluster, taskArns)
    for (const job of data.tasks ?? []) {
        try {
            const maybeJobId = job.tags?.find((tag) => tag.key === JOB_ID_TAG_KEY)?.value
            const jobId = ensureValueWithError(maybeJobId, 'Could not find jobId in task tags')

            if (job.stopCode === TaskStopCode.TASK_FAILED_TO_START) {
                // NOTE: While job.stopReason provides useful information for devs / operators,
                // for now we're not passing that through since the AWS generated message may
                // be confusing to users
                await toaUpdateJobStatus(jobId, { status: 'JOB-ERRORED', message: 'Task failed to start' })
            }

            const fusionRole = job.tags?.find((tag) => tag.key === FUSION_ROLE_TAG_KEY)?.value

            if (job.stopCode === TaskStopCode.ESSENTIAL_CONTAINER_EXITED) {
                // We only expect one container in practice today, but the following will
                // set a status error if any container in the task has a non-zero exit code
                for (const container of job.containers ?? []) {
                    // A tunnel is stopped with its task, so its exit code says nothing about the
                    // job. Its broker reports a leg that failed.
                    if (fusionRole && container.name?.startsWith(TUNNEL_CONTAINER_PREFIX)) continue
                    const maybeExitCode = container.exitCode
                    if (maybeExitCode === 0 && fusionRole && container.name === RESEARCH_CONTAINER_NAME) {
                        await sendFusionLog(job, jobId, fusionRole)
                    }
                    if (maybeExitCode !== undefined && maybeExitCode !== 0) {
                        // Prevent sending logs if they have already been sent
                        const response = await managementAppGetJobStatus(jobId)
                        if (response.status === 'JOB-ERRORED') {
                            console.log(
                                `Skipping log send for job ${jobId} as status in BMA is already ${response.status}`,
                            )
                            continue
                        }

                        let logs: LogEntry[] | undefined
                        try {
                            const taskId = ensureValueWithError(job.taskArn?.split('/').at(-1))
                            logs = await getLogsForTask(taskId, jobId)
                        } catch (error: unknown) {
                            console.error(`Failed to get logs for job ${jobId}. Cause: ${error}`)
                        }

                        if (logs?.length === 0 && logsMayStillArrive(job)) {
                            console.log(`No logs in CloudWatch yet for job ${jobId}, checking again next poll`)
                            continue
                        }

                        await toaUpdateJobStatus(jobId, {
                            status: 'JOB-ERRORED',
                            message: 'Task container stopped with non-zero exit code',
                        })

                        if (logs) {
                            try {
                                await toaSendLogs(jobId, logs)
                            } catch (error: unknown) {
                                console.error(`Failed to send logs for job ${jobId}. Cause: ${error}`)
                            }
                        }
                    }
                }
            }
        } catch (error: unknown) {
            console.error(`Failed to process ECS task ${job.taskArn ?? '(unknown ARN)'}. Cause: ${error}`)
        }
    }
}
