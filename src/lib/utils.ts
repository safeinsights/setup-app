import { ResourceTagMapping } from '@aws-sdk/client-resource-groups-tagging-api'
import fs from 'fs'
import { JOB_ID_TAG_KEY } from './aws'
import { ManagementAppGetReadyStudiesResponse } from './types'

const getJobIdFromResourceTagMapping = (resource: ResourceTagMapping): string | undefined => {
    return resource.Tags?.find((tag) => tag.Key === JOB_ID_TAG_KEY)?.Value
}

export const filterManagementAppJobs = (
    managementAppResponse: ManagementAppGetReadyStudiesResponse,
    existingAwsTasks?: ResourceTagMapping[],
    existingAwsTaskDefs?: ResourceTagMapping[],
): ManagementAppGetReadyStudiesResponse => {
    const taskJobIdArray: string[] =
        existingAwsTasks?.map((resource) => ensureValueWithError(getJobIdFromResourceTagMapping(resource))) || []
    const taskDefJobIdArray: string[] =
        existingAwsTaskDefs?.map((resource) => ensureValueWithError(getJobIdFromResourceTagMapping(resource))) || []

    return {
        jobs: managementAppResponse.jobs.filter((job) => {
            return !taskJobIdArray.includes(job.jobId) && !taskDefJobIdArray.includes(job.jobId)
        }),
    }
}

export const filterOrphanTaskDefinitions = (
    managementAppResponse: ManagementAppGetReadyStudiesResponse,
    taskDefinitionResources: ResourceTagMapping[],
): string[] => {
    const managementAppJobIds = managementAppResponse.jobs.map((job) => job.jobId)
    const orphanTaskDefinitions: string[] = []

    // If there are task definitions with job IDs that were not returned by
    // the BMA, they must be for orphan tasks that were already run.
    taskDefinitionResources.forEach((item) => {
        const jobId = getJobIdFromResourceTagMapping(item)
        if (jobId !== undefined && !managementAppJobIds.includes(jobId) && item.ResourceARN !== undefined) {
            orphanTaskDefinitions.push(item.ResourceARN)
        }
    })

    return orphanTaskDefinitions
}

// Derives an AWS tag value from the management app URL and member id.
// The `=` keeps it obvious that this is not a URL, so it is never used to build a request
// Remove trailing slash and invalid tag characters
export const toManagementAppTagValue = (baseUrl: string, memberId: string): string => {
    return `${baseUrl.replace(/\/+$/, '')}=${memberId}`.replace(/[^\w +=.:/@-]/g, '_')
}

// Setup-app env vars named in RESEARCH_CONTAINER_ENV (comma-separated), to copy into each research container.
// Unset names are skipped so a stale list cannot inject empty values. TRUSTED_OUTPUT_ENDPOINT is never
// forwarded: setup-app sets it per job, and a copy of its own value would point every job at the same one.
export const researchContainerEnv = (): Array<{ name: string; value: string }> => {
    const names = (process.env.RESEARCH_CONTAINER_ENV ?? '')
        .split(',')
        .map((name) => name.trim())
        .filter((name) => name && name !== 'TRUSTED_OUTPUT_ENDPOINT')
    return [...new Set(names)].flatMap((name) => {
        const value = process.env[name]
        return value ? [{ name, value }] : []
    })
}

// returns given value with type certainty, or errors if value is null or undefined
export const ensureValueWithError = <T>(value: T | null | undefined, message?: string): T => {
    if (value === null || value === undefined) {
        throw new Error(message || `${value} value`)
    }
    return value
}

// For logs: a template string prints a non-Error object as [object Object]
export const errorMessage = (error: unknown): string => {
    if (error instanceof Error) return error.message
    if (typeof error === 'string') return error
    return JSON.stringify(error)
}

// Connecting to a Unix socket needs write permission, not just read
export const hasReadWritePermissions = (filePath: string): boolean => {
    try {
        fs.accessSync(filePath, fs.constants.R_OK | fs.constants.W_OK)
        return true
    } catch {
        return false
    }
}

export const sanitize = (input: string): string => {
    // \w is [A-Za-z0-9_], so anything NOT in that set is a “special” char.
    // The `g` flag ensures we replace every occurrence.
    const underscored = input.replace(/[^\w]/g, '_')
    // collapse multiple underscores into a single one
    return underscored.replace(/_+/g, '_')
}
