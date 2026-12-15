import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { ClientProxy } from '@nestjs/microservices'
import { InjectRepository } from '@nestjs/typeorm'
import { FindManyOptions, In, Repository } from 'typeorm'
import { FindOneOfTypeOptions, toFindOneOptions } from '../common/typings/find-one-of-type-options.interface'
import { encrypt } from '../common/utils/crypto.utils'
import ieMessageBuilder from '../common/utils/ieMessageBuilder'
import { Organization } from '../organizations/entities/organization.entity'
import { CreateIntegrationDto } from './dtos/create-integration.dto'
import { Integration } from './entities/integration.entity'
import { ProviderConfiguration } from '../providers/entities/provider-configuration.entity'
import * as createValidator from 'is-my-json-valid'
import { IntegrationTestResponse, Operation, Resource } from '@nominal-systems/dmi-engine-common'
import { IntegrationStatus } from './constants/integration-status.enum'
import { Provider } from '../providers/entities/provider.entity'
import { Practice } from '../practices/entities/practice.entity'
import { describeError } from '../common/utils/describe-error'
import { PaginationResult } from '../common/classes/pagination-result'
import { IntegrationLogEntry } from './entities/integration-log-entry.entity'
import {
  IntegrationActor,
  IntegrationActorType,
  IntegrationLogAction,
  organizationActor,
  SYSTEM_ACTOR,
} from './constants/integration-log.constants'
import { ActivityLogEntry, ActivityLogResult } from './interfaces/activity-log-entry.interface'

const DEFAULT_RESTART_CONCURRENCY = 5
const DEFAULT_RESTART_ATTEMPTS = 3
const DEFAULT_RESTART_BACKOFF_MS = 1000

/**
 * The statuses an organization's API key may start an integration from (#424). NEW is an integration created
 * through `POST /integrations`, which does not start it; its organization may start it, so the PIMS can switch on
 * the integrations it creates. The rule stays this one list: taking NEW out of it would limit start to integrations
 * that have run before. Start would then refuse a NEW integration, and so would restart, which would otherwise stop
 * it and leave it STOPPED. READY and ERROR, which nothing writes today, cannot be started with an organization key;
 * stop stops them, as the admin stop does.
 */
export const ORGANIZATION_STARTABLE_STATUSES: readonly string[] = [
  IntegrationStatus.NEW,
  IntegrationStatus.STOPPED,
]

/** What an organization's start or stop answers when it succeeds, in the shape the admin routes use. */
export interface IntegrationActionAnswer {
  ok: string
}

/**
 * A failed start or stop. The message is what the routes answer, as before; the reason is the engine round trip's
 * own error, which the integration's log records with it (#306).
 */
export class IntegrationEngineError extends Error {
  constructor (message: string, readonly reason: string) {
    super(message)
    this.name = IntegrationEngineError.name
  }
}

export interface EnsureStatusOptions {
  /** Statuses to restart. Defaults to RUNNING only. */
  statuses?: IntegrationStatus[]
  /** Restrict to these providers (e.g. `idexx`), by provider id. */
  providerIds?: string[]
  /** Restrict to these integration ids. */
  integrationIds?: string[]
  concurrency?: number
  attempts?: number
  backoffMs?: number
  /** Log what would be restarted without touching the engines or the database. */
  dryRun?: boolean
}

export interface EnsureStatusFailure {
  integrationId: string
  providerId: string
  error: string
}

export interface EnsureStatusSummary {
  total: number
  restarted: number
  failures: EnsureStatusFailure[]
  dryRun: boolean
}

/** The filters of the global activity log (#435). */
export interface ActivityLogFilters {
  startDate?: Date
  endDate?: Date
  page: number
  limit: number
  practices?: string[]
  organizations?: string[]
  providers?: string[]
  actions?: IntegrationLogAction[]
  actorTypes?: IntegrationActorType[]
  actor?: string
  integrationId?: string
  result?: ActivityLogResult
}

@Injectable()
export class IntegrationsService {
  private readonly logger = new Logger(IntegrationsService.name)
  private readonly secretKey: string

  constructor(
    private readonly configService: ConfigService,
    @InjectRepository(Integration)
    private readonly integrationsRepository: Repository<Integration>,
    @InjectRepository(ProviderConfiguration)
    private readonly providerConfigurationRepository: Repository<ProviderConfiguration>,
    @InjectRepository(Provider)
    private readonly providerRepository: Repository<Provider>,
    @InjectRepository(Practice)
    private readonly practiceRepository: Repository<Practice>,
    @InjectRepository(IntegrationLogEntry)
    private readonly integrationLogRepository: Repository<IntegrationLogEntry>,
    @Inject('ACTIVEMQ') private readonly client: ClientProxy,
  ) {
    this.secretKey = this.configService.get('secretKey') ?? ''
  }

  async findAll(options?: FindManyOptions<Integration>): Promise<Integration[]> {
    return await this.integrationsRepository.find(options)
  }

  async findOne(args: FindOneOfTypeOptions<Integration>): Promise<Integration> {
    const integration = await this.integrationsRepository.findOne(toFindOneOptions(args))

    if (integration == null) {
      throw new NotFoundException('The integration was not found')
    }

    return integration
  }

  async findById(integrationId: string): Promise<Integration> {
    return await this.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'practice.identifier', 'providerConfiguration'],
      },
    })
  }

  async create(
    organization: Organization,
    createIntegrationDto: CreateIntegrationDto,
  ): Promise<Integration> {
    const ownedProviderConfiguration = await this.providerConfigurationRepository.findOne({
      where: {
        id: createIntegrationDto.providerConfigurationId,
        organizationId: organization.id,
      },
    })
    const ownedPractice = await this.practiceRepository.findOne({
      where: {
        id: createIntegrationDto.practiceId,
        organizationId: organization.id,
      },
    })
    if (ownedProviderConfiguration == null || ownedPractice == null) {
      throw new NotFoundException('The practice or providerConfiguration was not found')
    }

    try {
      await this.validateIntegrationOptions(createIntegrationDto)

      createIntegrationDto.integrationOptions = encrypt(
        createIntegrationDto.integrationOptions,
        this.secretKey,
      )

      const newIntegration = this.integrationsRepository.create({
        ...createIntegrationDto,
      })

      const integration = await this.integrationsRepository.save(newIntegration)
      this.logger.log(`Created Integration: [${integration.id}]`)
      await this.record(integration.id, IntegrationLogAction.CREATE, organizationActor(organization), undefined)

      return newIntegration
    } catch (error) {
      if (error.code === 'ER_NO_REFERENCED_ROW_2') {
        throw new NotFoundException('The practice or providerConfiguration was not found')
      }

      throw error
    }
  }

  async update(
    organization: Organization,
    integrationId: string,
    integrationUpdate: Pick<CreateIntegrationDto, 'integrationOptions'>,
    actor: IntegrationActor,
  ): Promise<any> {
    const integration = await this.findOne({
      options: {
        where: {
          id: integrationId as any,
          providerConfiguration: { organizationId: organization.id },
        },
        relations: ['providerConfiguration', 'practice'],
      },
    })

    const newIntegrationOptions = integrationUpdate.integrationOptions
    const updatedIntegration = {
      practiceId: integration.practiceId,
      integrationOptions: newIntegrationOptions,
      providerConfigurationId: integration.providerConfigurationId,
    }
    await this.validateIntegrationOptions(updatedIntegration)

    integrationUpdate.integrationOptions = encrypt(
      integrationUpdate.integrationOptions,
      this.secretKey,
    )

    await this.integrationsRepository.update({ id: integrationId }, { ...integrationUpdate })

    this.logger.log(`Updated Integration: [${integration.id}]`)
    let updateJobsError: unknown
    if (integration.status === IntegrationStatus.RUNNING) {
      try {
        await this.updateJobs(integrationId, integration.providerConfiguration, newIntegrationOptions)
      } catch (error) {
        updateJobsError = error
      }
    } else {
      this.logger.log(
        `Skipping jobs update for integration ${integration.id} because status is ${integration.status}`,
      )
    }
    await this.record(integration.id, IntegrationLogAction.UPDATE, actor, updateJobsError)
    if (updateJobsError !== undefined) {
      throw updateJobsError
    }

    return await this.findOne({ id: integrationId })
  }

  /** Stops the integration and, if it was running, starts it again: one entry in its log. */
  async restart(integration: Integration, actor: IntegrationActor): Promise<Error | undefined> {
    return await this.recorded(integration, IntegrationLogAction.RESTART, actor, async () => {
      return await this.stopThenStart(integration)
    })
  }

  private async stopThenStart(integration: Integration): Promise<Error | undefined> {
    const previousStatus = integration.status
    const responseStop = await this.doStop(integration)
    if (responseStop?.message !== undefined) {
      return responseStop
    }

    if (previousStatus !== IntegrationStatus.RUNNING) {
      return
    }

    const responseStart = await this.doStart(
      integration.id,
      integration.providerConfiguration,
      integration.integrationOptions,
    )

    if (responseStart?.message !== undefined) {
      // doStop() already persisted STOPPED. Restore the previous status so a re-run picks the
      // integration up again: a RUNNING row whose jobs are missing is exactly what a restart pass
      // is meant to repair, whereas a STOPPED row would be skipped from here on.
      await this.integrationsRepository.update(integration.id, { status: previousStatus })
      this.logger.warn(
        `Failed to start integration ${integration.id}, restored status to ${previousStatus}`,
      )
      return responseStart
    }
  }

  async restartById(
    organization: Organization,
    integrationId: string,
  ): Promise<Error | undefined> {
    const integration = await this.findOwned(organization, integrationId)
    // A restart stops the integration first, which leaves a NEW one STOPPED, a status start takes. So an organization
    // that may not start a NEW integration may not restart one either.
    if (
      integration.status === IntegrationStatus.NEW &&
      !ORGANIZATION_STARTABLE_STATUSES.includes(IntegrationStatus.NEW)
    ) {
      throw new ConflictException(
        `Integration ${integration.id} is NEW and cannot be restarted with an organization key`,
      )
    }
    return await this.restart(integration, organizationActor(organization))
  }

  /**
   * Starts one of the organization's integrations (#424). One that is running already is left alone, and the
   * engine is not asked. A status outside ORGANIZATION_STARTABLE_STATUSES is refused with a 409, and an engine
   * that fails with a 502; either way the status is unchanged.
   */
  async startById(
    organization: Organization,
    integrationId: string,
  ): Promise<IntegrationActionAnswer> {
    const integration = await this.findOwned(organization, integrationId)
    if (integration.status === IntegrationStatus.RUNNING) {
      return { ok: 'Integration is already running' }
    }
    if (!ORGANIZATION_STARTABLE_STATUSES.includes(integration.status)) {
      throw new ConflictException(
        `Integration ${integration.id} is ${integration.status} and cannot be started with an organization key`,
      )
    }

    const error = await this.start(integration, organizationActor(organization))
    if (error !== undefined) {
      throw new BadGatewayException(error.message)
    }
    return { ok: 'Integration started' }
  }

  /**
   * Stops one of the organization's integrations (#424). One that is stopped already, or has never been started,
   * is left alone, and the engine is not asked. A NEW one stays NEW, so stopping it cannot make it count as one
   * that has run (ORGANIZATION_STARTABLE_STATUSES). An engine that fails is a 502, and the status is unchanged.
   */
  async stopById(
    organization: Organization,
    integrationId: string,
  ): Promise<IntegrationActionAnswer> {
    const integration = await this.findOwned(organization, integrationId)
    if (integration.status === IntegrationStatus.STOPPED) {
      return { ok: 'Integration is already stopped' }
    }
    if (integration.status === IntegrationStatus.NEW) {
      return { ok: 'Integration has not been started' }
    }

    const error = await this.stop(integration, organizationActor(organization))
    if (error !== undefined) {
      throw new BadGatewayException(error.message)
    }
    return { ok: 'Integration stopped' }
  }

  /** One of the organization's integrations, or a 404: another organization's is not found either. */
  private async findOwned(organization: Organization, integrationId: string): Promise<Integration> {
    return await this.findOne({
      options: {
        where: {
          id: integrationId as any,
          providerConfiguration: { organizationId: organization.id },
        },
        relations: ['practice', 'providerConfiguration'],
      },
    })
  }

  async delete(organization: Organization, integrationId: string): Promise<void> {
    // Find the integration
    const integration = await this.findOne({
      options: {
        where: {
          id: integrationId as any,
          providerConfiguration: { organizationId: organization.id },
        },
        relations: ['providerConfiguration'],
      },
    })

    if (integration.deletedAt != null) {
      this.logger.log(`Integration ${integration.id} is already deleted`)
      return
    }

    await this.doDelete(integration, organizationActor(organization))
  }

  /**
   * Restarts integrations so the engines re-register their repeatable polling jobs.
   *
   * Repeatable jobs live only in Redis and nothing re-creates them, so any Redis data loss (a
   * cutover to a new instance, an eviction, a flush) leaves the integrations RUNNING in the
   * database with no polling happening. This is the reconciliation pass for that state: it is
   * idempotent and safe to re-run, since restarting an integration whose jobs already exist just
   * replaces them.
   */
  async ensureStatusAll(options: EnsureStatusOptions = {}): Promise<EnsureStatusSummary> {
    const statuses = options.statuses ?? [IntegrationStatus.RUNNING]
    const concurrency = Math.max(1, options.concurrency ?? DEFAULT_RESTART_CONCURRENCY)
    const attempts = Math.max(1, options.attempts ?? DEFAULT_RESTART_ATTEMPTS)
    const backoffMs = Math.max(0, options.backoffMs ?? DEFAULT_RESTART_BACKOFF_MS)

    const integrations = this.filterIntegrations(
      await this.findAll({
        where: { status: In(statuses) },
        relations: ['providerConfiguration'],
      }),
      options,
    )

    const statusCounts = integrations.reduce<Record<string, number>>((counts, integration) => {
      counts[integration.status] = (counts[integration.status] ?? 0) + 1
      return counts
    }, {})

    this.logger.log(
      `Found ${integrations.length} integration(s) to restart: ${
        Object.entries(statusCounts)
          .map(([status, count]) => `${count} ${status}`)
          .join(', ') || 'none'
      }`,
    )

    if (options.dryRun === true) {
      for (const integration of integrations) {
        this.logger.log(
          `[dry-run] Would restart integration ${integration.id} (provider ${integration.providerConfiguration.providerId}, status ${integration.status})`,
        )
      }
      return { total: integrations.length, restarted: 0, failures: [], dryRun: true }
    }

    const failures: EnsureStatusFailure[] = []
    let restarted = 0
    let cursor = 0

    const worker = async (): Promise<void> => {
      while (cursor < integrations.length) {
        const integration = integrations[cursor++]
        const error = await this.restartWithRetry(integration, attempts, backoffMs)
        if (error === undefined) {
          restarted++
          this.logger.log(
            `Successfully restarted integration ${integration.id} (${
              restarted + failures.length
            }/${integrations.length})`,
          )
        } else {
          failures.push({
            integrationId: integration.id,
            providerId: integration.providerConfiguration.providerId,
            error: error.message,
          })
          this.logger.error(
            `Error restarting integration ${integration.id}: ${error.message} (${
              restarted + failures.length
            }/${integrations.length})`,
          )
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, integrations.length) }, async () => await worker()),
    )

    this.logger.log(
      `Finished restarting integrations: ${restarted} succeeded, ${failures.length} failed`,
    )

    return { total: integrations.length, restarted, failures, dryRun: false }
  }

  private filterIntegrations(
    integrations: Integration[],
    options: EnsureStatusOptions,
  ): Integration[] {
    const { providerIds, integrationIds } = options
    return integrations.filter((integration) => {
      if (
        providerIds !== undefined &&
        providerIds.length > 0 &&
        !providerIds.includes(integration.providerConfiguration.providerId)
      ) {
        return false
      }
      if (
        integrationIds !== undefined &&
        integrationIds.length > 0 &&
        !integrationIds.includes(integration.id)
      ) {
        return false
      }
      return true
    })
  }

  private async restartWithRetry(
    integration: Integration,
    attempts: number,
    backoffMs: number,
  ): Promise<Error | undefined> {
    let lastError: Error | undefined

    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        lastError = await this.restart(integration, SYSTEM_ACTOR)
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e))
      }

      if (lastError === undefined) {
        return undefined
      }

      if (attempt < attempts) {
        const delay = backoffMs * Math.pow(2, attempt - 1)
        this.logger.warn(
          `Attempt ${attempt}/${attempts} to restart integration ${integration.id} failed (${lastError.message}), retrying in ${delay}ms`,
        )
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }

    return lastError
  }

  /**
   * Stops and soft-deletes the integration. The delete goes ahead when the stop fails, as it always has; the log
   * entry then carries the stop's error, since the engine may still be polling for it.
   */
  async doDelete(integration: Integration, actor: IntegrationActor): Promise<void> {
    await this.recorded(integration, IntegrationLogAction.DELETE, actor, async () => {
      const stopError = await this.doStop(integration)
      await this.integrationsRepository.softDelete(integration.id)
      this.logger.log(`Deleted Integration: ${integration.id}`)
      return stopError
    })
  }

  /** Asks the engine to schedule the integration's jobs and marks it RUNNING: one entry in its log. */
  async start(integration: Integration, actor: IntegrationActor): Promise<Error | undefined> {
    return await this.recorded(integration, IntegrationLogAction.START, actor, async () => {
      return await this.doStart(
        integration.id,
        integration.providerConfiguration,
        integration.integrationOptions,
      )
    })
  }

  /** Asks the engine to remove the integration's jobs and marks it STOPPED: one entry in its log. */
  async stop(integration: Integration, actor: IntegrationActor): Promise<Error | undefined> {
    return await this.recorded(integration, IntegrationLogAction.STOP, actor, async () => {
      return await this.doStop(integration)
    })
  }

  /**
   * Records the delete of integrations that were soft-deleted elsewhere: with their provider configuration, which
   * deletes them without this service and without stopping them (#306). A running one's entry says so, as the entry
   * of a delete whose stop failed does: the engine may still be polling for it.
   */
  async recordDeletes(integrations: Integration[], actor: IntegrationActor): Promise<void> {
    for (const integration of integrations) {
      const notStopped =
        integration.status === IntegrationStatus.RUNNING
          ? new Error(
              `Integration ${integration.id} was RUNNING and was not stopped: the engine may still be polling for it`,
            )
          : undefined
      await this.record(integration.id, IntegrationLogAction.DELETE, actor, notStopped)
    }
  }

  /** The integration's log, newest first (#306). */
  async findLog(
    integrationId: string,
    page: number,
    limit: number,
  ): Promise<PaginationResult<IntegrationLogEntry>> {
    const [data, total] = await this.integrationLogRepository.findAndCount({
      where: { integrationId },
      order: { createdAt: 'DESC', id: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    })
    return { total, page, limit, data }
  }

  /**
   * The global activity log (#435): every integration's entries, newest first, with the integration's practice and
   * organization, deleted integrations included.
   */
  async findActivityLog (filters: ActivityLogFilters): Promise<PaginationResult<ActivityLogEntry>> {
    const { page, limit } = filters
    const skip = (page - 1) * limit

    // withDeleted() before the joins, so a deleted integration's entry keeps its context
    const queryBuilder = this.integrationLogRepository
      .createQueryBuilder('entry')
      .withDeleted()
      .leftJoin('entry.integration', 'integration')
      .leftJoin('integration.practice', 'practice')
      .leftJoin('practice.organization', 'organization')
      .leftJoin('integration.providerConfiguration', 'providerConfiguration')

    if (filters.startDate !== undefined && filters.endDate !== undefined) {
      queryBuilder.where('entry.createdAt >= :startDate AND entry.createdAt <= :endDate', {
        startDate: filters.startDate,
        endDate: filters.endDate,
      })
    } else if (filters.startDate !== undefined) {
      queryBuilder.where('entry.createdAt >= :startDate', { startDate: filters.startDate })
    } else if (filters.endDate !== undefined) {
      queryBuilder.where('entry.createdAt <= :endDate', { endDate: filters.endDate })
    }

    // Empty filters never reach IN (): MySQL rejects it, and nothing is being filtered out
    if (filters.practices !== undefined && filters.practices.length > 0) {
      queryBuilder.andWhere('practice.id IN (:...practices)', { practices: filters.practices })
    }
    if (filters.organizations !== undefined && filters.organizations.length > 0) {
      queryBuilder.andWhere('organization.id IN (:...organizations)', {
        organizations: filters.organizations,
      })
    }
    if (filters.providers !== undefined && filters.providers.length > 0) {
      queryBuilder.andWhere('providerConfiguration.providerId IN (:...providers)', {
        providers: filters.providers,
      })
    }
    if (filters.actions !== undefined && filters.actions.length > 0) {
      queryBuilder.andWhere('entry.action IN (:...actions)', { actions: filters.actions })
    }
    if (filters.actorTypes !== undefined && filters.actorTypes.length > 0) {
      queryBuilder.andWhere('entry.actorType IN (:...actorTypes)', { actorTypes: filters.actorTypes })
    }
    if (filters.actor !== undefined) {
      queryBuilder.andWhere("entry.actor LIKE :actor ESCAPE '!'", { actor: `%${escapeLike(filters.actor)}%` })
    }
    if (filters.integrationId !== undefined) {
      queryBuilder.andWhere('entry.integrationId = :integrationId', { integrationId: filters.integrationId })
    }
    if (filters.result === ActivityLogResult.OK) {
      queryBuilder.andWhere('entry.error IS NULL')
    }
    if (filters.result === ActivityLogResult.ERROR) {
      queryBuilder.andWhere('entry.error IS NOT NULL')
    }

    // getCount(), not getManyAndCount(): hydrating the integration would decrypt its options (@AfterLoad)
    const total = await queryBuilder.getCount()
    if (total === 0 || skip >= total) {
      return { total, page, limit, data: [] }
    }

    const rows = await queryBuilder
      .select('entry.id', 'id')
      .addSelect('entry.createdAt', 'createdAt')
      .addSelect('entry.integrationId', 'integrationId')
      .addSelect('entry.action', 'action')
      .addSelect('entry.actorType', 'actorType')
      .addSelect('entry.actor', 'actor')
      .addSelect('entry.error', 'error')
      .addSelect('integration.deletedAt', 'integrationDeletedAt')
      .addSelect('practice.id', 'practiceId')
      .addSelect('practice.name', 'practiceName')
      .addSelect('organization.id', 'organizationId')
      .addSelect('organization.name', 'organizationName')
      .addSelect('providerConfiguration.providerId', 'providerId')
      .orderBy('entry.createdAt', 'DESC')
      .addOrderBy('entry.id', 'DESC')
      .offset(skip)
      .limit(limit)
      .getRawMany()

    const data: ActivityLogEntry[] = rows.map((row) => ({
      id: Number(row.id),
      createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(row.createdAt),
      resourceType: 'integration',
      resourceId: row.integrationId,
      action: row.action,
      actorType: row.actorType,
      actor: row.actor,
      error: row.error ?? null,
      context: {
        organization:
          row.organizationId != null
            ? { id: row.organizationId, name: row.organizationName }
            : null,
        practice:
          row.practiceId != null ? { id: row.practiceId, name: row.practiceName } : null,
        providerId: row.providerId ?? null,
        deleted: row.integrationDeletedAt != null,
      },
    }))
    return { total, page, limit, data }
  }

  /**
   * Runs one action on the integration and records it in the integration's log, whether it succeeded, failed or
   * threw. A log entry that cannot be written is logged and does not fail the action, which has happened.
   */
  private async recorded(
    integration: Integration,
    action: IntegrationLogAction,
    actor: IntegrationActor,
    run: () => Promise<Error | undefined>,
  ): Promise<Error | undefined> {
    let error: unknown
    try {
      error = await run()
      return error as Error | undefined
    } catch (thrown) {
      error = thrown
      throw thrown
    } finally {
      await this.record(integration.id, action, actor, error)
    }
  }

  private async record(
    integrationId: string,
    action: IntegrationLogAction,
    actor: IntegrationActor,
    error: unknown,
  ): Promise<void> {
    try {
      await this.integrationLogRepository.insert({
        integrationId,
        action,
        actorType: actor.type,
        actor: clamp(actor.name, LOG_ACTOR_MAX_LENGTH),
        error: error === undefined ? null : clamp(describeLoggedError(error), LOG_ERROR_MAX_LENGTH),
      })
    } catch (e) {
      this.logger.error(
        `Failed to record the ${action} of integration ${integrationId} by ${actor.type} ${actor.name}: ${describeError(e)}`,
      )
    }
  }

  /** The bare engine call, unrecorded: callers go through stop, restart or doDelete, which record it. */
  private async doStop(integration: Integration): Promise<Error | undefined> {
    try {
      // Notify engine to remove jobs
      const { message, messagePattern } = ieMessageBuilder(
        integration.providerConfiguration.providerId,
        {
          resource: Resource.Integration,
          operation: Operation.Remove,
          data: {
            integrationId: integration.id,
            payload: {
              integrationId: integration.id,
            },
          },
        },
      )

      await this.client.send(messagePattern, message).toPromise()
      await this.integrationsRepository.update(integration.id, {
        status: IntegrationStatus.STOPPED,
      })
    } catch (e) {
      const error = new IntegrationEngineError(`Error stopping integration ${integration.id}`, describeError(e))
      this.logger.warn(`${error.message}: ${error.reason}`)
      return error
    }
  }

  /** The bare engine call, unrecorded: callers go through start or restart, which record it. */
  private async doStart(
    integrationId: string,
    providerConfiguration,
    integrationOptions,
  ): Promise<Error | undefined> {
    try {
      // Notify engine to add jobs
      const { message, messagePattern } = ieMessageBuilder(providerConfiguration.providerId, {
        resource: Resource.Integration,
        operation: Operation.Create,
        data: {
          integrationId,
          integrationOptions: integrationOptions,
          providerConfiguration: providerConfiguration.configurationOptions,
          payload: {
            integrationId,
          },
        },
      })
      await this.client.send(messagePattern, message).toPromise()
      await this.integrationsRepository.update(integrationId, { status: IntegrationStatus.RUNNING })
    } catch (e) {
      const error = new IntegrationEngineError(`Error starting integration ${integrationId}`, describeError(e))
      this.logger.warn(`${error.message}: ${error.reason}`)
      return error
    }
  }

  async updateJobs(
    integrationId: string,
    providerConfiguration: any,
    integrationOptions: any,
  ): Promise<void> {
    // Notify engine to update jobs
    const { message, messagePattern } = ieMessageBuilder(providerConfiguration.providerId, {
      resource: Resource.Integration,
      operation: Operation.Update,
      data: {
        integrationId,
        integrationOptions: integrationOptions,
        providerConfiguration: providerConfiguration.configurationOptions,
        payload: {
          integrationId,
        },
      },
    })
    this.client.emit(messagePattern, message)
    this.logger.log(`Updated integration ${integrationId}`)
  }

  async test(integration: Integration): Promise<IntegrationTestResponse> {
    const { message, messagePattern } = ieMessageBuilder(
      integration.providerConfiguration.providerId,
      {
        resource: Resource.Integration,
        operation: Operation.Test,
        data: {
          integrationId: integration.id,
          integrationOptions: integration.integrationOptions,
          providerConfiguration: integration.providerConfiguration.configurationOptions,
          payload: null,
        },
      },
    )
    return await this.client.send(messagePattern, message).toPromise()
  }

  private async validateIntegrationOptions(
    createIntegrationDto: CreateIntegrationDto,
  ): Promise<void> {
    const providerConfiguration = await this.providerConfigurationRepository.findOne({
      where: { id: createIntegrationDto.providerConfigurationId },
    })
    const provider = await this.providerRepository.findOne({
      where: { id: providerConfiguration?.providerId },
      relations: ['options'],
    })
    if (provider == null) {
      throw new BadRequestException("The provider doesn't exist")
    }
    provider.integrationOptions = provider.options.filter(
      (option) => option.providerOptionType === 'integration',
    )
    provider.configurationOptions = provider.options.filter(
      (option) => option.providerOptionType === 'configuration',
    )

    const validatorOptions = {
      required: true,
      type: 'object',
      properties: {},
    }

    for (const option of provider.integrationOptions) {
      validatorOptions.properties[option.name] = {
        type: option.type,
        required: option.required,
      }
    }

    const providerValidator = createValidator(validatorOptions as any)

    if (!providerValidator(createIntegrationDto.integrationOptions)) {
      throw new BadRequestException('Invalid integration options')
    }

    for (const option of provider.integrationOptions) {
      if (option.type === 'string') {
        const value = (createIntegrationDto.integrationOptions as any)[option.name]
        if (typeof value === 'string' && value.trim() !== value) {
          throw new BadRequestException('Invalid integration options')
        }
      }
    }
  }
}

// The log's columns: `actor` is a varchar(255), and `error` a text that an engine's answer could overflow. A value
// too long for its column would fail the insert, and with it the entry.
export const LOG_ACTOR_MAX_LENGTH = 255
export const LOG_ERROR_MAX_LENGTH = 4000
const TRUNCATED = ' … [truncated]'

function clamp (text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - TRUNCATED.length)}${TRUNCATED}`
}

// What an integration's log says about a failure: the message, and the engine's reason when there is one
function describeLoggedError (error: unknown): string {
  if (error instanceof IntegrationEngineError) {
    return `${error.message}: ${error.reason}`
  }
  return describeError(error)
}

// A LIKE term with its own wildcards escaped, for the ESCAPE '!' of findActivityLog
function escapeLike (text: string): string {
  return text.replace(/[!%_]/g, (char) => `!${char}`)
}
