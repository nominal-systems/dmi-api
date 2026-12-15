import { IntegrationActorType, IntegrationLogAction } from '../constants/integration-log.constants'

/** Whether the entry's action succeeded. A domain value: the activity log's API reads it, and so does the service. */
export enum ActivityLogResult {
  OK = 'ok',
  ERROR = 'error',
}

export type ActivityLogResourceType = 'integration'

export interface ActivityLogNamedRef {
  id: string
  name: string
}

export interface ActivityLogIntegrationContext {
  organization: ActivityLogNamedRef | null
  practice: ActivityLogNamedRef | null
  providerId: string | null
  deleted: boolean
}

export interface ActivityLogEntry {
  id: number
  createdAt: Date
  resourceType: ActivityLogResourceType
  resourceId: string
  action: IntegrationLogAction
  actorType: IntegrationActorType
  actor: string
  error: string | null
  context: ActivityLogIntegrationContext
}
