import {
    ECSClient,
    DescribeTaskDefinitionCommand,
    DescribeTaskDefinitionCommandOutput,
    TaskDefinition,
    RegisterTaskDefinitionCommandOutput,
    Tag,
    RegisterTaskDefinitionCommand,
    RunTaskCommandOutput,
    RunTaskCommandInput,
    LaunchType,
    RunTaskCommand,
    DeleteTaskDefinitionsCommand,
    DeregisterTaskDefinitionCommand,
    TaskDefinitionStatus,
    DescribeTasksCommand,
    DescribeTasksCommandOutput,
    type ContainerDefinition,
    type KeyValuePair,
    type Secret,
} from '@aws-sdk/client-ecs'
import { CloudWatchLogsClient, paginateFilterLogEvents } from '@aws-sdk/client-cloudwatch-logs'
import {
    GetResourcesCommandInput,
    paginateGetResources,
    ResourceGroupsTaggingAPIClient,
    ResourceTagMapping,
    TagFilter,
} from '@aws-sdk/client-resource-groups-tagging-api'
import { ensureValueWithError } from './utils'

export const JOB_ID_TAG_KEY = 'jobId'
export const TITLE_TAG_KEY = 'title'
export const RESEARCHER_ID_TAG_KEY = 'researcherId'
export const MANAGEMENT_APP_TAG_KEY = 'managementApp'
export const FUSION_ROLE_TAG_KEY = 'fusionRole'
export const RESEARCH_CONTAINER_NAME = 'ResearchContainer'

export type LogEntry = {
    timestamp: number
    message: string
}

export async function getECSTaskDefinition(
    client: ECSClient,
    taskDefinitionFamily: string,
): Promise<DescribeTaskDefinitionCommandOutput> {
    console.log(`AWS: START: Getting task definition ${taskDefinitionFamily} from ECS ...`)
    const command = new DescribeTaskDefinitionCommand({
        taskDefinition: taskDefinitionFamily,
    })

    const result = await client.send(command)
    console.log(`AWS:   END: DescribeTaskDefinitionCommand finished with ${result.taskDefinition?.family}`)
    return result
}

// What a fusion job adds to its task: more environment and secrets for the research container, and
// one more container per tunnel.
export type TaskDefinitionExtras = {
    environment: KeyValuePair[]
    secrets: Secret[]
    containers: ContainerDefinition[]
}

// The one container that runs the researcher's code. Every other container of the base task
// definition is a sidecar and keeps its own image.
function findResearchContainer(containers: ContainerDefinition[]): ContainerDefinition | undefined {
    const named = containers.find((container) => container.name === RESEARCH_CONTAINER_NAME)
    if (named || containers.length <= 1) return named ?? containers[0]
    throw new Error(
        `Cannot tell which of ${containers.length} containers runs the study: name one ${RESEARCH_CONTAINER_NAME}`,
    )
}

export async function registerECSTaskDefinition(
    client: ECSClient,
    baseTaskDefinition: TaskDefinition,
    familyName: string,
    toaEndpointWithJobId: string,
    imageLocation: string,
    logStreamPrefix: string,
    researcherId: string,
    tags: Tag[],
    extras?: TaskDefinitionExtras,
): Promise<RegisterTaskDefinitionCommandOutput> {
    // Create a derived task definition using the base
    // The following defines a new family versus versioning the base family

    const baseContainers = baseTaskDefinition.containerDefinitions
    const researchContainer = findResearchContainer(baseContainers ?? [])

    const containerDefinition = baseContainers?.map((container) => {
        if (container !== researchContainer) {
            // A sidecar: its logs join the job's streams, and nothing else about it changes
            if (container.logConfiguration?.options) {
                container.logConfiguration.options['awslogs-stream-prefix'] = logStreamPrefix
            }
            return container
        }

        const environment = ensureValueWithError(container.environment, `No environment found on ${container}`)
        const logConfiguration = ensureValueWithError(
            container.logConfiguration,
            `No log configuration found on ${container}`,
        )

        logConfiguration.options ??= {}
        logConfiguration.options['awslogs-stream-prefix'] = logStreamPrefix

        environment.push({
            name: 'TRUSTED_OUTPUT_ENDPOINT',
            value: toaEndpointWithJobId,
        })
        environment.push({
            name: 'RESEARCHER_ID',
            value: researcherId,
        })
        if (!extras) {
            return {
                ...container,
                environment,
                logConfiguration,
                image: imageLocation,
            }
        }
        environment.push(...extras.environment)
        return {
            ...container,
            environment,
            secrets: [...(container.secrets ?? []), ...extras.secrets],
            logConfiguration,
            image: imageLocation,
        }
    })
    // Added containers log where the research container does, each under its own name
    for (const container of extras?.containers ?? []) {
        containerDefinition?.push({ logConfiguration: researchContainer?.logConfiguration, ...container })
    }

    console.log('AWS: START: Registering task definition ...')

    const command = new RegisterTaskDefinitionCommand({
        family: familyName,
        containerDefinitions: containerDefinition,
        taskRoleArn: baseTaskDefinition.taskRoleArn,
        executionRoleArn: baseTaskDefinition.executionRoleArn,
        networkMode: baseTaskDefinition.networkMode,
        cpu: baseTaskDefinition.cpu,
        memory: baseTaskDefinition.memory,
        requiresCompatibilities: baseTaskDefinition.requiresCompatibilities,
        volumes: baseTaskDefinition.volumes,
        tags: tags,
    })
    const result = await client.send(command)
    /* v8 ignore next 1 */
    console.log(`AWS:   END: RegisterTaskDefinitionCommand finished with ${result.taskDefinition?.family}.`)
    return result
}

export async function deleteECSTaskDefinitions(client: ECSClient, taskDefinitions: string[]): Promise<void> {
    for (const task of taskDefinitions) {
        // Query task definition status to determine appropriate actions
        const taskDefinitionDetails = await getECSTaskDefinition(client, task)

        // If the task definition is currently ACTIVE, we must deregister
        if (taskDefinitionDetails.taskDefinition?.status === TaskDefinitionStatus.ACTIVE) {
            const deregisterCommand = new DeregisterTaskDefinitionCommand({
                taskDefinition: task,
            })
            console.log(`AWS: START: Deregistering task definition ${task}...`)
            await client.send(deregisterCommand)
            console.log('AWS:   END: DegregisterTaskDefinitionCommand finished')
        }

        // If the task definition is not DELETE_IN_PROGRESS, we request a deletion
        if (taskDefinitionDetails.taskDefinition?.status !== TaskDefinitionStatus.DELETE_IN_PROGRESS) {
            const deleteCommand = new DeleteTaskDefinitionsCommand({
                taskDefinitions: [task],
            })
            console.log(`AWS: START: Deleting task definition ${task} ...`)
            await client.send(deleteCommand)
            console.log('AWS:   END: DeleteTaskDefinitionsCommand finished')
        }
    }
}

export async function runECSFargateTask(
    client: ECSClient,
    cluster: string,
    taskFamilyName: string,
    subnets: string[],
    securityGroups: string[],
    tags: Tag[],
): Promise<RunTaskCommandOutput> {
    const jobTaskInput: RunTaskCommandInput = {
        taskDefinition: taskFamilyName,
        cluster: cluster,
        launchType: LaunchType.FARGATE,
        networkConfiguration: {
            awsvpcConfiguration: {
                subnets: subnets,
                securityGroups: securityGroups,
            },
        },
        tags: tags,
    }
    const command = new RunTaskCommand(jobTaskInput)
    console.log('AWS: START: Prompting an ECS task to run ...')
    const result = await client.send(command)
    /* v8 ignore start */
    console.log(
        `AWS:   END: RunTaskCommand finished for tasks`,
        result.tasks?.map((task) => task.taskArn),
    )
    /* v8 ignore stop */
    return result
}

export async function describeECSTasks(
    client: ECSClient,
    cluster: string,
    tasks: string[],
): Promise<DescribeTasksCommandOutput> {
    console.log('AWS: START: Calling ECS DescribeTasks ...')

    // DescribeTasks accepts at most 100 ARNs per call (hard AWS limit); larger lists
    // must be chunked or the call throws InvalidParameterException.
    const maxArnsPerCall = 100
    const mergedTasks: NonNullable<DescribeTasksCommandOutput['tasks']> = []
    const mergedFailures: NonNullable<DescribeTasksCommandOutput['failures']> = []
    let metadata: DescribeTasksCommandOutput['$metadata'] = {}

    for (let i = 0; i < tasks.length; i += maxArnsPerCall) {
        const chunk = tasks.slice(i, i + maxArnsPerCall)
        const command = new DescribeTasksCommand({ cluster, tasks: chunk, include: ['TAGS'] })
        const result = await client.send(command)
        mergedTasks.push(...(result.tasks ?? []))
        mergedFailures.push(...(result.failures ?? []))
        metadata = result.$metadata ?? metadata
    }

    console.log('AWS:   END: DescribeTasks finished')

    return { $metadata: metadata, tasks: mergedTasks, failures: mergedFailures }
}

async function getResourceCommandWrapper(
    tagFilters: TagFilter[],
    resourceTypeFilters: string[],
    client: ResourceGroupsTaggingAPIClient,
    logMessage: string,
): Promise<ResourceTagMapping[]> {
    const accumulatedResources: ResourceTagMapping[] = []

    const input: GetResourcesCommandInput = {
        TagFilters: tagFilters,
        ResourceTypeFilters: resourceTypeFilters,
    }

    console.log(`AWS: START: ${logMessage}`)
    for await (const page of paginateGetResources({ client }, input)) {
        page.ResourceTagMappingList = ensureValueWithError(page.ResourceTagMappingList)
        accumulatedResources.push(...page.ResourceTagMappingList)
    }
    console.log(`AWS:   END: GetResourcesCommand finished with list`, accumulatedResources)

    return accumulatedResources
}

export async function getTaskResourcesByJobId(
    client: ResourceGroupsTaggingAPIClient,
    jobId: string,
): Promise<ResourceTagMapping[]> {
    const tagFilters = [
        {
            Key: JOB_ID_TAG_KEY,
            Values: [jobId],
        },
    ]
    const resourceTypeFilters = ['ecs:task', 'ecs:task-definition']
    const logMessage = `Getting task resources with job id ${jobId} ...`

    return await getResourceCommandWrapper(tagFilters, resourceTypeFilters, client, logMessage)
}

export async function getAllTaskDefinitionsWithJobId(
    client: ResourceGroupsTaggingAPIClient,
    managementAppTag: string,
): Promise<ResourceTagMapping[]> {
    // Filter on managementAppTag since enclaves can be in the same account
    const tagFilters = [
        {
            Key: JOB_ID_TAG_KEY,
        },
        {
            Key: MANAGEMENT_APP_TAG_KEY,
            Values: [managementAppTag],
        },
    ]
    const resourceTypeFilters = ['ecs:task-definition']
    const logMessage = `Getting all task definitions with jobId for management app ${managementAppTag} ...`
    return await getResourceCommandWrapper(tagFilters, resourceTypeFilters, client, logMessage)
}

export async function getAllTasksWithJobId(
    client: ResourceGroupsTaggingAPIClient,
    managementAppTag: string,
): Promise<ResourceTagMapping[]> {
    const tagFilters = [
        {
            Key: JOB_ID_TAG_KEY,
        },
        {
            Key: MANAGEMENT_APP_TAG_KEY,
            Values: [managementAppTag],
        },
    ]
    const resourceTypeFilters = ['ecs:task']
    const logMessage = `Getting all tasks with jobId for management app ${managementAppTag} ...`
    return await getResourceCommandWrapper(tagFilters, resourceTypeFilters, client, logMessage)
}

export async function getLogsForTask(taskId: string, jobId: string): Promise<LogEntry[]> {
    const logsClient = new CloudWatchLogsClient({})
    const ecsClient = new ECSClient()

    const baseTaskDefinitionFamily = ensureValueWithError(
        process.env.BASE_TASK_DEFINITION_FAMILY,
        'Env var BASE_TASK_DEFINITION_FAMILY not found',
    )
    const taskDefData = await getECSTaskDefinition(ecsClient, baseTaskDefinitionFamily)
    const logConfiguration = taskDefData.taskDefinition?.containerDefinitions?.find(
        (container) => container.name === RESEARCH_CONTAINER_NAME,
    )?.logConfiguration
    ensureValueWithError(logConfiguration, `Could not find log configuration for task ${taskId}`)
    console.log(`Found log configuration`, logConfiguration)

    const logGroupName = ensureValueWithError(logConfiguration?.options?.['awslogs-group'])
    const logStreamPrefix = jobId

    // Get the log events for the task
    const events: LogEntry[] = []
    console.log(`AWS: START: Getting log events for task ${taskId} ...`)
    const paginatedLogEvents = paginateFilterLogEvents(
        { client: logsClient },
        {
            logGroupIdentifier: logGroupName,
            logStreamNames: [`${logStreamPrefix}/ResearchContainer/${taskId}`],
        },
    )
    for await (const page of paginatedLogEvents) {
        page.events?.map((event) => {
            events.push({
                timestamp: ensureValueWithError(event.timestamp),
                message: ensureValueWithError(event.message),
            })
        })
    }

    console.log(`AWS:   END: paginateFilterLogEvents finished with ${events.length} log events for task ${taskId}`)

    return events
}
