import type { FusionJob } from './fusion-schemas'

export type ManagementAppJob = {
    jobId: string
    title: string
    containerLocation: string
    researcherId: string
    studyId?: string
    // Only on a job of a fusion study, and only when the poll asked for those
    fusion?: FusionJob
}

export type ManagementAppGetReadyStudiesResponse = {
    jobs: ManagementAppJob[]
}

export type KubernetesPod = {
    metadata: {
        name: string
        namespace: string
        labels: {
            [key: string]: string | number
        }
    }
    status?: {
        podIP?: string
        containerStatuses?: [
            {
                name?: string
                ready: boolean
                started: boolean
                state: {
                    [key: string]: {
                        exitCode: number
                        reason: string
                    }
                }
            },
        ]
    }
}

export type KubernetesJob = {
    metadata: {
        name: string
        namespace: string
        labels: {
            [key: string]: string | number
        }
    }
    spec: {
        selector: {
            matchLabels: {
                [key: string]: string | number
            }
        }
        template: {
            spec: {
                containers: [{ name: string }]
            }
        }
    }
    status: {
        conditions: [
            {
                type: string
                status: string
            },
        ]
    }
}

export type KubernetesApiJobsResponse = {
    status?: string
    items: KubernetesJob[] | KubernetesPod[]
}

export type KubernetesApiResponse = KubernetesApiJobsResponse | KubernetesJob | KubernetesPod

export class KubernetesApiError extends Error {
    constructor(
        readonly statusCode: number,
        readonly body: unknown,
    ) {
        super(`K8s API responded ${statusCode}: ${JSON.stringify(body)}`)
        this.name = 'KubernetesApiError'
    }
}

// Docker answers a failed call with a body like {"message": "No such container: ..."}
export class DockerApiError extends Error {
    constructor(
        readonly statusCode: number,
        message: string,
    ) {
        super(message)
        this.name = 'DockerApiError'
    }
}

export type DockerApiResponse =
    | Error
    | DockerApiSuccessResponse
    | DockerApiContainersResponse
    | DockerApiContainersResponse[]
    | DockerApiImageResponse
    | DockerApiContainerResponse

export type DockerApiSuccessResponse = {
    Id?: string
}

export type DockerApiContainerResponse = {
    Id: string
    Image: string
    State: {
        Status: string
        Running: boolean
        Paused: boolean
        Restarting: boolean
        OOMKilled: boolean
        Dead: boolean
        Error: string
        StartedAt: string
        FinishedAt: string
        ExitCode?: number
    }
}

export type DockerApiContainersResponse = {
    Id: string
    Image: string
    Names: string[]
    ImageID: string
    Command: string
    Labels: { [key: string]: string | number }
    State: string
    Status: string
}

export type DockerApiImageResponse = {
    status: string
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isManagementAppJob(data: any): data is ManagementAppJob {
    return (
        typeof data === 'object' &&
        data !== null &&
        typeof data.jobId === 'string' &&
        typeof data.title === 'string' &&
        typeof data.containerLocation === 'string'
    )
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isManagementAppGetReadyStudiesResponse(data: any): data is ManagementAppGetReadyStudiesResponse {
    return typeof data === 'object' && data !== null && Array.isArray(data.jobs) && data.jobs.every(isManagementAppJob)
}

export enum CONTAINER_TYPES {
    SETUP_APP = 'setup-app',
    RESEARCH_CONTAINER = 'research-container',
    FUSION_TUNNEL = 'fusion-tunnel',
}

export enum LABELS {
    MANAGED_BY = 'managed-by',
    COMPONENT = 'component',
    INSTANCE = 'instance',
    JOB_NAME = 'job-name',
    FUSION_ROLE = 'fusion-role',
    FUSION_LEG = 'fusion-leg',
    FUSION_ENCLAVE = 'fusion-enclave',
}
