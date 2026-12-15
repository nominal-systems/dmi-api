import {
  BadRequestException,
  Body,
  Controller,
  DefaultValuePipe,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  NotFoundException,
  Param,
  ParseBoolPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common'
import { Response } from 'express'
import { ProviderConfiguration } from '../providers/entities/provider-configuration.entity'
import {
  ProviderConfigurationsService,
} from '../providers/services/provider-configurations.service'
import { Integration } from '../integrations/entities/integration.entity'
import { IntegrationsService } from '../integrations/integrations.service'
import { IntegrationLogEntry } from '../integrations/entities/integration-log-entry.entity'
import { adminActor } from '../integrations/constants/integration-log.constants'
import { EventSubscriptionService } from '../events/services/event-subscription.service'
import { EventSubscription } from '../events/entities/event-subscription.entity'
import { OrganizationsService } from '../organizations/services/organizations.service'
import { Organization } from '../organizations/entities/organization.entity'
import { IntegrationStatus } from '../integrations/constants/integration-status.enum'
import { InjectRepository } from '@nestjs/typeorm'
import { Repository } from 'typeorm'
import { CreateIntegrationDto } from '../integrations/dtos/create-integration.dto'
import { ReferenceDataQueryParams } from '../providers/dtos/reference-data-queryparams.dto'
import { RefsService } from '../refs/refs.service'
import { ProviderOptionDto } from '../providers/dtos/provider-option.dto'
import { ProvidersService } from '../providers/services/providers.service'
import { EVENTS_COUNT_CAP, EventsService } from '../events/services/events.service'
import { Event, EventDocument } from '../events/entities/event.entity'
import { Ref } from '../refs/entities/ref.entity'
import { Provider } from '../providers/entities/provider.entity'
import { ProviderRef } from '../refs/entities/providerRef.entity'
import { ProviderRefService } from '../refs/providerRef.service'
import {
  ProviderExternalRequestDocument,
  ProviderExternalRequests,
} from '../providers/entities/provider-external-requests.entity'
import { FilterQuery } from 'mongoose'
import { PaginationResult } from '../common/classes/pagination-result'
import { PaginationDto } from '../common/dtos/pagination.dto'
import { PAGINATION_PAGE_LIMIT } from '../common/constants/pagination.constant'
import {
  DEFAULT_ACTIVITY_LOG_RANGE_MS,
  getRequestedBy,
  getStatusRanges,
  MAX_ACTIVITY_LOG_RANGE_DAYS,
  MAX_EVENTS_STATS_RANGE_DAYS,
  resolveBoundedDateRange,
  resolveOptionalDateRange,
  toDeliveryResponse,
} from './admin-utils'
import { IntegrationsSearch } from '../providers/dtos/integrations-search.dto'
import { Practice } from '../practices/entities/practice.entity'
import { TransactionLogsDto } from '../common/dtos/transaction-logs.dto'
import { OrdersService } from '../orders/orders.service'
import { ReportsService } from '../reports/reports.service'
import { TransactionLog } from './interfaces/transaction-log.interface'
import { User } from '../common/decorators/user.decorator'
import { RepublishReportDto } from './dtos/republish-report.dto'
import { RepublishReportResponse } from './interfaces/republish-report-response.interface'
import { IntegrationTestResponse } from '@nominal-systems/dmi-engine-common'
import { ExternalRequestsQueryDto } from './dtos/external-requests-query.dto'
import { ExternalRequestsStatsDto } from './dtos/external-requests-stats.dto'
import { EventsQueryDto } from './dtos/events-query.dto'
import { IntegrationLogQueryDto } from './dtos/integration-log-query.dto'
import { ActivityLogQueryDto } from './dtos/activity-log-query.dto'
import { ActivityLogEntry } from '../integrations/interfaces/activity-log-entry.interface'
import { EventsStatsDto } from './dtos/events-stats.dto'
import { UpdateRefMappingDto } from '../refs/dtos/update-ref-mapping.dto'
import { AdminPracticesQueryDto } from './dtos/practices-query.dto'
import { OrdersStatsDto } from './dtos/orders-stats.dto'
import {
  InternalEventLoggingService,
} from '../internal-event-logging/internal-event-logging.service'
import { AdminGuard } from '../common/guards/admin.guard'
import { Attachment } from '../common/entities/attachment.entity'
import { instanceToPlain } from 'class-transformer'

const ALLOWED_EVENTS_STATS_GROUP_BY = new Set([
  'type',
  'providerId',
  'practiceId',
  'integrationId',
  'namespace',
  'createdAt',
])

@Controller('admin')
@UseGuards(AdminGuard)
export class AdminController {
  private readonly logger = new Logger(AdminController.name)

  constructor (
    private readonly organizationsService: OrganizationsService,
    private readonly providerConfigurationsService: ProviderConfigurationsService,
    private readonly eventsService: EventsService,
    private readonly eventSubscriptionsService: EventSubscriptionService,
    private readonly integrationsService: IntegrationsService,
    @InjectRepository(ProviderConfiguration) private readonly providerConfigurationsRepository: Repository<ProviderConfiguration>,
    @InjectRepository(Integration) private readonly integrationsRepository: Repository<Integration>,
    @InjectRepository(Ref) private readonly refsRepository: Repository<Ref>,
    @InjectRepository(ProviderRef) private readonly providerRefsRepository: Repository<ProviderRef>,
    private readonly refsService: RefsService,
    private readonly providersService: ProvidersService,
    private readonly providerRefService: ProviderRefService,
    @InjectRepository(Practice) private readonly practicesRepository: Repository<Practice>,
    private readonly ordersService: OrdersService,
    private readonly internalEventLoggingService: InternalEventLoggingService,
    private readonly reportsService: ReportsService,
  ) {
  }

  @Get('organizations')
  async getOrganizations (): Promise<Organization[]> {
    return await this.organizationsService.findAll()
  }

  @Get('providerConfigurations')
  async getProviderConfigurations (
    @Query() params: PaginationDto,
  ): Promise<PaginationResult<ProviderConfiguration>> {
    const take = params.limit !== undefined ? params.limit : PAGINATION_PAGE_LIMIT
    const skip = (params.page - 1) * take

    const queryBuilder = this.providerConfigurationsRepository
      .createQueryBuilder('providerConfiguration')
      .leftJoinAndSelect('providerConfiguration.organization', 'organization')
      .orderBy('providerConfiguration.providerId', 'ASC')
      .skip(skip)
      .take(take)

    const [data, total] = await queryBuilder.getManyAndCount()

    return {
      total,
      page: params.page,
      limit: params.limit,
      data,
    }
  }

  @Get('providerConfigurations/:id')
  async getProviderConfiguration (
    @Param('id') providerConfigurationId: string,
  ): Promise<ProviderConfiguration> {
    return await this.providerConfigurationsService.findOne({
      id: providerConfigurationId,
      options: {
        relations: ['integrations'],
      },
    })
  }

  @Put('providerConfigurations/:id')
  async updateProviderConfigurations (
    @Param('id') providerConfigurationId: string,
    @Body() updatedProviderConfiguration: any,
  ): Promise<ProviderConfiguration> {
    const providerConfiguration = await this.providerConfigurationsService.findOne({
      id: providerConfigurationId,
      options: { relations: ['organization'] },
    })

    if (providerConfiguration == null) {
      throw new Error('Integration not found')
    }

    await this.providerConfigurationsService.update(
      providerConfiguration.organization,
      providerConfiguration.providerId,
      providerConfigurationId,
      updatedProviderConfiguration,
    )

    return await this.providerConfigurationsService.findOne({ id: providerConfigurationId })
  }

  @Get('event-subscriptions')
  async getEventSubscriptions (): Promise<EventSubscription[]> {
    return await this.eventSubscriptionsService.findAll()
  }

  @Get('events')
  async getEvents (@Query() query: EventsQueryDto): Promise<PaginationResult<Event>> {
    const { start, end } = resolveBoundedDateRange(query.startDate, query.endDate)
    const { page, limit } = query
    if ((page - 1) * limit >= EVENTS_COUNT_CAP) {
      throw new BadRequestException(`Pagination offset must be below ${EVENTS_COUNT_CAP}`)
    }
    const options: FilterQuery<EventDocument> = {
      createdAt: { $gte: start, $lte: end },
    }
    if (query.providers !== undefined) {
      options.providerId = { $in: query.providers }
    }
    if (query.integrations !== undefined) {
      options.integrationId = { $in: query.integrations }
    }
    if (query.types !== undefined) {
      options.type = { $in: query.types }
    }
    if (query.search !== undefined) {
      const matchingPractices = await this.practicesRepository
        .createQueryBuilder('practice')
        .where('practice.name LIKE :search', { search: `%${query.search}%` })
        .select('practice.id')
        .getMany()
      if (matchingPractices.length === 0) {
        return { total: 0, totalCapped: false, page, limit, data: [] }
      }
      options.practiceId = { $in: matchingPractices.map((p) => p.id) }
    }

    const data = await this.eventsService.find(options, { page, limit })
    // A short first page already gives the exact total, skipping the count query for selective filters.
    const { total, capped } = page === 1 && data.length < limit
      ? { total: data.length, capped: false }
      : await this.eventsService.countCapped(options)

    return {
      total,
      totalCapped: capped,
      page,
      limit,
      data,
    }
  }

  @Get('events/stats')
  async getEventsStats (@Query() query: EventsStatsDto): Promise<any> {
    // Always bound createdAt so the $match stage limits the events_v2 aggregation to a narrow time window.
    const { start, end } = resolveBoundedDateRange(
      query.startDate,
      query.endDate,
      new Date(),
      MAX_EVENTS_STATS_RANGE_DAYS,
    )
    const options: FilterQuery<EventDocument> = {
      createdAt: { $gte: start, $lte: end },
    }

    if (query.types !== undefined) {
      options.type = { $in: query.types }
    }

    let groupBy: string[] = []
    if (query.groupBy !== undefined) {
      groupBy = query.groupBy.split(',').map((field) => field.trim()).filter(Boolean)
      const invalidGroupBy = groupBy.filter((field) => !ALLOWED_EVENTS_STATS_GROUP_BY.has(field))
      if (invalidGroupBy.length > 0) {
        throw new BadRequestException(`Invalid groupBy field(s): ${invalidGroupBy.join(', ')}`)
      }
    }

    return await this.eventsService.stats(options, groupBy)
  }

  @Get('events/:id')
  async getEvent (@Param('id') eventId: string): Promise<Event> {
    return await this.eventsService.findById(eventId)
  }

  @Get('integrations')
  async getIntegrations (
    @Query() params: IntegrationsSearch,
  ): Promise<PaginationResult<Integration>> {
    const take = params.limit !== undefined ? params.limit : PAGINATION_PAGE_LIMIT
    const skip = (params.page - 1) * take

    const queryBuilder = this.integrationsRepository
      .createQueryBuilder('integration')
      .leftJoinAndSelect('integration.practice', 'practice')
      .leftJoinAndSelect('integration.providerConfiguration', 'providerConfiguration')
      .leftJoinAndSelect('practice.organization', 'organization')
      .orderBy('integration.status', 'ASC')
      .skip(skip)
      .take(take)

    if (params.providers !== undefined) {
      queryBuilder.andWhere('providerConfiguration.providerId IN (:...providers)', {
        providers: params.providers.split(','),
      })
    }

    if (params.providerConfigurations !== undefined) {
      queryBuilder.andWhere('integration.providerConfiguration.id = :providerConfigurationId', {
        providerConfigurationId: params.providerConfigurations,
      })
    }

    if (params.organizations !== undefined) {
      queryBuilder.andWhere('organization.id IN (:...organizations)', {
        organizations: params.organizations.split(','),
      })
    }

    if (params.statuses !== undefined) {
      queryBuilder.andWhere('integration.status IN (:...status)', {
        status: params.statuses.split(','),
      })
    }

    if (params.practices !== undefined) {
      queryBuilder.andWhere('integration.practice IN (:...practice)', {
        practice: params.practices.split(','),
      })
    }

    if (params.search !== undefined) {
      queryBuilder.andWhere('practice.name LIKE :search', {
        search: `%${params.search}%`,
      })
    }

    const [data, total] = await queryBuilder.getManyAndCount()

    return {
      total,
      page: params.page,
      limit: params.limit,
      data,
    }
  }

  @Get('integrations/:id')
  async getIntegration (@Param('id') integrationId: string): Promise<Integration> {
    return await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'practice.organization', 'providerConfiguration'],
      },
    })
  }

  /** Who started, stopped, restarted or deleted the integration, and when, newest first (#306). */
  @Get('integrations/:id/log')
  async getIntegrationLog (
    @Param('id') integrationId: string,
    @Query() params: IntegrationLogQueryDto,
  ): Promise<PaginationResult<IntegrationLogEntry>> {
    // exists, not findOne: loading the integration would decrypt its options (@AfterLoad), which the log does not
    // need, and which would fail the read for an integration whose options cannot be decrypted
    const integrationExists = await this.integrationsRepository.exists({
      where: { id: integrationId },
      withDeleted: true,
    })
    if (!integrationExists) {
      throw new NotFoundException('The integration was not found')
    }
    return await this.integrationsService.findLog(integrationId, params.page, params.limit)
  }

  /** Every integration's log, newest first, across integrations deleted or not, with its context (#435). */
  @Get('activity-log')
  async getActivityLog (
    @Query() query: ActivityLogQueryDto,
  ): Promise<PaginationResult<ActivityLogEntry>> {
    const { start, end } = query.integrationId !== undefined
      ? resolveOptionalDateRange(query.startDate, query.endDate)
      : resolveBoundedDateRange(
          query.startDate,
          query.endDate,
          new Date(),
          MAX_ACTIVITY_LOG_RANGE_DAYS,
          DEFAULT_ACTIVITY_LOG_RANGE_MS,
        )
    return await this.integrationsService.findActivityLog({
      startDate: start,
      endDate: end,
      page: query.page,
      limit: query.limit,
      practices: query.practices,
      organizations: query.organizations,
      providers: query.providers,
      actions: query.actions,
      actorTypes: query.actorTypes,
      actor: query.actor,
      integrationId: query.integrationId,
      result: query.result,
    })
  }

  @Delete('integrations/:id')
  async deleteIntegration (@Param('id') integrationId: string, @User() user: any): Promise<void> {
    const integration = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'providerConfiguration'],
      },
    })

    if (integration == null) {
      throw new Error('Integration not found')
    }

    await this.integrationsService.doDelete(integration, adminActor(getRequestedBy(user)))
  }

  @Patch('integrations/:id')
  async updateIntegration (
    @Param('id') integrationId: string,
    @Body() updateIntegration: Pick<CreateIntegrationDto, 'integrationOptions'>,
    @User() user: any,
  ): Promise<Integration> {
    const integration = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'providerConfiguration', 'providerConfiguration.organization'],
      },
    })

    if (integration == null) {
      throw new Error('Integration not found')
    }

    await this.integrationsService.update(
      integration.providerConfiguration.organization,
      integrationId,
      updateIntegration,
      adminActor(getRequestedBy(user)),
    )

    return await this.integrationsService.findById(integrationId)
  }

  @Post('integrations/:id/stop')
  async stopIntegration (
    @Res() res: Response,
    @Param('id') integrationId: string,
    @Query('force', new DefaultValuePipe(false), ParseBoolPipe) force: boolean,
    @User() user: any,
  ): Promise<void> {
    const queryBuilder = this.integrationsRepository
      .createQueryBuilder('integration')
      .leftJoinAndSelect('integration.practice', 'practice')
      .leftJoinAndSelect('integration.providerConfiguration', 'providerConfiguration')
      .where('integration.id = :id', { id: integrationId })

    if (force) {
      queryBuilder.withDeleted()
    }

    const integration = await queryBuilder.getOne()

    if (integration === null) {
      throw new NotFoundException('Integration not found')
    }

    if (integration.status === IntegrationStatus.STOPPED) {
      res.status(201).send({ ok: 'Integration is already stopped' })
    } else {
      const response = await this.integrationsService.stop(integration, adminActor(getRequestedBy(user)))
      if (response?.message === undefined) {
        res.status(201).send({ ok: 'Integration stopped' })
      } else {
        res.status(500).send({ error: response.message })
      }
    }
  }

  @Post('integrations/:id/start')
  async startIntegration (
    @Res() res: Response,
    @Param('id') integrationId: string,
    @User() user: any,
  ): Promise<void> {
    const integration = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'providerConfiguration'],
      },
    })

    if (integration.status === IntegrationStatus.RUNNING) {
      res.status(201).send({ ok: 'Integration is already running' })
    } else {
      const response = await this.integrationsService.start(integration, adminActor(getRequestedBy(user)))
      if (response?.message === undefined) {
        res.status(201).send({ ok: 'Integration started' })
      } else {
        res.status(400).send({ error: response.message })
      }
    }
  }

  @Post('integrations/:id/restart')
  async restartIntegration (
    @Res() res: Response,
    @Param('id') integrationId: string,
    @User() user: any,
  ): Promise<void> {
    const integration = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'providerConfiguration'],
      },
    })
    const response = await this.integrationsService.restart(integration, adminActor(getRequestedBy(user)))
    if (response?.message === undefined) {
      res.status(201).send({ ok: 'Integration restarted' })
    } else {
      res.status(400).send({ error: response.message })
    }
  }

  @Post('integrations/:id/test')
  async testIntegration (@Res() res: Response, @Param('id') integrationId: string): Promise<void> {
    const integration = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['practice', 'providerConfiguration'],
      },
    })

    const response: IntegrationTestResponse = await this.integrationsService.test(integration)

    if (response.success) {
      res.status(200).send({ ok: 'Authentication successful' })
    } else {
      res.status(400).send({ error: response.message })
    }

    res.status(response?.success ? 200 : 400).send(response)
  }

  @Get('refs/:type')
  async getRefs (
    @Param('type') type: 'sexes' | 'species' | 'breeds',
    @Query() params: PaginationDto & { search: string },
  ): Promise<PaginationResult<Ref>> {
    const take = params.limit !== undefined ? params.limit : PAGINATION_PAGE_LIMIT
    const skip = (params.page - 1) * take

    const queryBuilder = this.refsRepository
      .createQueryBuilder('ref')
      .leftJoinAndSelect('ref.providerRef', 'providerRef')
      .leftJoinAndSelect('ref.speciesEntity', 'species')
      .leftJoinAndSelect('providerRef.provider', 'provider')
      .where('ref.type = :type', { type })
      .orderBy('ref.name', 'ASC')
      .skip(skip)
      .take(take)

    if (params.search !== undefined) {
      queryBuilder.andWhere('ref.name LIKE :search', { search: `%${params.search}%` })
    }

    const [data, total] = await queryBuilder.getManyAndCount()

    // TODO(gb): 'page' and 'limit' are returning as strings, should be numbers
    return {
      total,
      page: params.page,
      limit: params.limit,
      data,
    }
  }

  @Post('refs/sync/:providerId')
  async sync (
    @Param('providerId') providerId: string,
    @Query() { integrationId }: ReferenceDataQueryParams,
  ): Promise<void> {
    const provider = await this.providersService.findOneById(providerId)

    if (provider === undefined) {
      throw new BadRequestException(`The provider ${providerId} doesn't exist`)
    }
    try {
      await this.refsService.syncSpecies(provider, integrationId)
      await this.refsService.syncBreeds(provider, integrationId)
      await this.refsService.syncSexes(provider, integrationId)
    } catch (error) {
      throw new BadRequestException(error.message)
    }
  }

  @Post('refs/sync/:providerId/:type')
  async syncType (
    @Param('providerId') providerId: string,
    @Param('type') type: string,
    @Query() { integrationId }: ReferenceDataQueryParams,
  ): Promise<any> {
    const provider = await this.providersService.findOneById(providerId)

    if (provider === undefined) {
      throw new BadRequestException(`The provider ${providerId} doesn't exist`)
    }
    try {
      switch (type) {
        case 'species':
          await this.refsService.syncSpecies(provider, integrationId)
          break
        case 'breeds':
          await this.refsService.syncBreeds(provider, integrationId)
          break
        case 'sexes':
          await this.refsService.syncSexes(provider, integrationId)
          break
        default:
          throw new BadRequestException('Invalid type')
      }
    } catch (error) {
      throw new BadRequestException(error.message)
    }

    return { status: 'OK' }
  }

  @Post('refs/:id/mapping')
  async updateRefMapping (
    @Param('id') refId: string,
    @Body() mapping: UpdateRefMappingDto,
  ): Promise<any> {
    // Find Ref
    const ref = await this.refsService.findOneById(refId)
    if (ref === undefined) {
      throw new BadRequestException(`The Ref ${refId} doesn't exist`)
    }

    // If providerRefId is null, unset mapping for the specified provider
    if (mapping.providerRefId === null || mapping.providerRefId === undefined) {
      if (mapping.providerId === undefined || mapping.providerId === null) {
        throw new BadRequestException('providerId is required to unset a mapping')
      }

      try {
        await this.refsService.unsetMapping(ref.id, mapping.providerId)
        return { ok: true }
      } catch (error) {
        throw new BadRequestException(error.message)
      }
    }

    // Otherwise, set mapping to the provided ProviderRef
    // Find ProviderRef
    const providerRef = await this.providerRefService.findOneById(mapping.providerRefId)
    if (providerRef === undefined) {
      throw new BadRequestException(`The ProviderRef ${mapping.providerRefId} doesn't exist`)
    }

    // Update mapping
    try {
      await this.refsService.setMapping(ref.id, providerRef.id)
      return { ok: true }
    } catch (error) {
      throw new BadRequestException(error.message)
    }
  }

  @Get('providers')
  async getProviders (): Promise<Provider[]> {
    return await this.providersService.findAll({
      relations: ['options'],
    })
  }

  @Get('providers/:providerId')
  async getProvider (@Param('providerId') providerId: string): Promise<Provider> {
    return await this.providersService.findOneById(providerId)
  }

  @Get('providers/:providerId/integrations')
  async getProviderIntegrations (@Param('providerId') providerId: string): Promise<Integration[]> {
    const queryBuilder = this.integrationsRepository
      .createQueryBuilder('integration')
      .leftJoinAndSelect('integration.providerConfiguration', 'providerConfiguration')
      .where('providerConfiguration.providerId = :providerId', { providerId })
      .andWhere('integration.deletedAt IS NULL')
      .andWhere('integration.status = :status', { status: IntegrationStatus.RUNNING })
      .orderBy('integration.createdAt', 'ASC')

    return await queryBuilder.getMany()
  }

  @Get('providers/:providerId/refs/:type')
  async getProviderRefs (
    @Param('providerId') providerId: string,
    @Param('type') type: 'species' | 'breed' | 'sex',
    @Query() params: PaginationDto & { search?: string; species?: string },
  ): Promise<PaginationResult<ProviderRef>> {
    const take = params.limit !== undefined ? params.limit : PAGINATION_PAGE_LIMIT
    const skip = (params.page - 1) * take

    const queryBuilder = this.providerRefsRepository
      .createQueryBuilder('providerRef')
      .leftJoinAndSelect('providerRef.provider', 'provider')
      .where('providerRef.type = :type', { type })
      .orderBy('providerRef.name', 'ASC')
      .andWhere('provider.id = :providerId', { providerId })

    if (params.species !== undefined) {
      queryBuilder.andWhere('providerRef.species = :species', { species: params.species })
    }

    if (params.search !== undefined) {
      queryBuilder.andWhere('providerRef.name LIKE :search', { search: `%${params.search}%` })
    }

    queryBuilder.skip(skip).take(take)

    const [data, total] = await queryBuilder.getManyAndCount()

    return {
      total,
      page: params.page,
      limit: params.limit,
      data,
    }
  }

  @Get('providers/:providerId/defaultBreed')
  async getDefaultBreeds (
    @Param('providerId') providerId: string,
    @Query('speciesCodes') speciesCodes: string,
  ): Promise<ProviderRef[]> {
    const codes = speciesCodes.split(',')
    return await this.providerRefService.findDefaultBreeds(providerId, codes)
  }

  @Put('providers/:providerId/defaultBreed')
  async setDefaultBreed (
    @Param('providerId') providerId: string,
    @Query('species') species: string,
    @Query('breed') breed: string,
  ): Promise<any> {
    const provider = await this.providersService.findOneById(providerId)

    if (provider === undefined) {
      throw new BadRequestException(`The provider ${providerId} doesn't exist`)
    }
    try {
      await this.refsService.setDefaultBreed(providerId, species, breed)
    } catch (error) {
      throw new BadRequestException(error.message)
    }

    return { status: 'OK' }
  }

  @Get('providers/:providerId/mappingDefaultBreed')
  async getMappingDefaultBreed (
    @Param('providerId') providerId: string,
    @Query('refSpecies') refSpecies: string,
    @Query('providerSpecies') providerSpecies: string,
  ): Promise<any> {
    try {
      return await this.refsService.findMappingDefaultBreed(refSpecies, providerSpecies, providerId)
    } catch (error) {
      throw new BadRequestException(error.message)
    }
  }

  @Put('providers/:providerId/mappingDefaultBreed')
  async setMappingDefaultBreed (
    @Param('providerId') providerId: string,
    @Query('refSpecies') refSpecies: string,
    @Query('providerSpecies') providerSpecies: string,
    @Query('breed') breed?: string,
  ): Promise<any> {
    const provider = await this.providersService.findOneById(providerId)

    if (provider === undefined) {
      throw new BadRequestException(`The provider ${providerId} doesn't exist`)
    }
    try {
      // If breed is an empty string or not provided, clear the mapping-level default
      const normalizedBreed = breed !== undefined && breed.trim() !== '' ? breed : null
      await this.refsService.setMappingDefaultBreed(providerId, refSpecies, providerSpecies, normalizedBreed)
    } catch (error) {
      throw new BadRequestException(error.message)
    }

    return { status: 'OK' }
  }

  @Post('providers/:providerId/options/create')
  @HttpCode(HttpStatus.CREATED)
  async createProviderOptions (
    @Param('providerId') providerId: string,
    @Body() providerOptions: ProviderOptionDto[],
  ): Promise<void> {
    return await this.providersService.createProviderOptions(providerId, providerOptions)
  }

  @Delete('/providers/:providerId/options/:providerOptionId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async deleteProviderOption (
    @Param('providerId') providerId: string,
    @Param('providerOptionId') providerOptionId: string,
  ): Promise<void> {
    return await this.providersService.deleteProviderOption(providerId, providerOptionId)
  }

  @Get('/external-requests')
  async getExternalRequests (
    @Query() query: ExternalRequestsQueryDto,
  ): Promise<PaginationResult<ProviderExternalRequests>> {
    // Build query options
    const options: FilterQuery<ProviderExternalRequestDocument> = {}
    if (query.providers !== undefined) {
      options.provider = { $in: query.providers }
    }
    if (query.status !== undefined) {
      options.$or = getStatusRanges(query.status).map((status) => ({
        status: { $gte: status[0], $lte: status[1] },
      }))
    }
    if (query.method !== undefined) {
      options.method = { $in: query.method }
    }
    if (query.integrationId !== undefined) {
      options.integrationId = { $in: query.integrationId }
    }
    if (query.practiceId !== undefined) {
      options.practiceId = { $in: query.practiceId }
    }
    if (query.accessionId !== undefined) {
      // Exact matches, so the accessionIds index applies. The ID is also tried uppercased and lowercased:
      // one order's requests can store it in different cases (Antech keeps the PIMS's case on the order
      // it was sent, and the lab's uppercase on its results), and people type it either way.
      const id = query.accessionId
      options.accessionIds = { $in: [...new Set([id, id.toUpperCase(), id.toLowerCase()])] }
    }

    if (query.startDate !== undefined) {
      options.createdAt = { $gte: new Date(query.startDate) }
    }
    if (query.endDate !== undefined) {
      options.createdAt = { ...options.createdAt, $lte: new Date(query.endDate) }
    }

    const { page, limit } = query
    const data = await this.providersService.findExternalRequests(options, { page, limit })
    const { total, capped } = await this.providersService.countExternalRequests(options)
    return {
      total,
      totalCapped: capped,
      page,
      limit,
      data,
    }
  }

  @Get('/external-requests/stats')
  async getExternalRequestsStats (@Query() query: ExternalRequestsStatsDto): Promise<any> {
    const options: FilterQuery<ProviderExternalRequestDocument> = {}
    if (query.startDate !== undefined) {
      options.createdAt = { $gte: new Date(query.startDate) }
    }
    if (query.endDate !== undefined) {
      options.createdAt = { ...options.createdAt, $lte: new Date(query.endDate) }
    }
    if (query.integrationId !== undefined) {
      options.integrationId = { $in: query.integrationId }
    }
    if (query.practiceId !== undefined) {
      options.practiceId = { $in: query.practiceId }
    }
    options.status = {
      $gte: 400,
      $lte: 599,
    }

    return await this.providersService.externalRequestsStats(options)
  }

  @Get('/external-requests/:id')
  async getExternalRequest (@Param('id') id: string): Promise<ProviderExternalRequests> {
    return await this.providersService.findExternalRequestById(id)
  }

  @Get('/practices')
  async getPractices (
    @Query() query: AdminPracticesQueryDto,
  ): Promise<PaginationResult<Practice | Record<string, unknown>>> {
    const take = query.limit !== undefined ? query.limit : PAGINATION_PAGE_LIMIT
    const skip = query.page !== undefined ? (query.page - 1) * take : 0

    const queryBuilder = this.practicesRepository
      .createQueryBuilder('practice')
      .leftJoinAndSelect('practice.organization', 'organization')

    if (query.includeInactive === true) {
      // Every practice, stopped or deleted, without the integrations: joining them would decrypt their options
      queryBuilder.withDeleted()
    } else {
      queryBuilder
        .leftJoinAndSelect('practice.integrations', 'integrations')
        .leftJoinAndSelect('integrations.providerConfiguration', 'providerConfiguration')
        .where('practice.deletedAt IS NULL')
        .andWhere('integrations.deletedAt IS NULL')
        .andWhere('integrations.status = :status', { status: IntegrationStatus.RUNNING })
    }

    if (query.ids !== undefined) {
      queryBuilder.andWhere('practice.id IN (:...ids)', { ids: query.ids })
    }

    if (query.search !== undefined) {
      queryBuilder.andWhere('practice.name LIKE :search', { search: `%${query.search}%` })
    }

    queryBuilder.orderBy('practice.createdAt', 'DESC').skip(skip).take(take)

    const [data, total] = await queryBuilder.getManyAndCount()

    const serialized = query.includeInactive === true
      ? data.map((practice) => ({
          ...instanceToPlain(practice),
          deletedAt: practice.deletedAt ?? null,
        }))
      : data

    return {
      total,
      page: query.page,
      limit: query.limit,
      data: serialized,
    }
  }

  @Get('transaction-logs')
  async getTransactionLogs (@Query() query: TransactionLogsDto): Promise<TransactionLog[]> {
    const logs: TransactionLog[] = []
    if (query.accessionId === undefined) {
      throw new BadRequestException('Missing accessionId')
    }

    // Find order
    const order = await this.ordersService.findOneByExternalId(query.accessionId)
    if (order === undefined) {
      throw new NotFoundException(`Order with accessionId ${query.accessionId} not found`)
    }
    const reportId = await this.reportsService.findReportIdByOrderId(order.id)
    logs.push({
      timestamp: order.createdAt,
      type: 'order',
      id: order.id,
      data: order,
      ...(reportId != null && { reportId }),
    })

    // Find Events
    const events: Event[] = await this.eventsService.findAll({
      accessionId: query.accessionId,
    })
    events.forEach((event) => {
      logs.push({
        timestamp: event.createdAt,
        type: 'event',
        id: (event as EventDocument)._id,
        data: event,
      })
    })

    // Find External Requests
    const externalRequests: ProviderExternalRequests[] =
      await this.providersService.findAllExternalRequests({
        accessionIds: query.accessionId,
      })
    externalRequests.forEach((externalRequest) => {
      logs.push({
        timestamp: externalRequest.createdAt,
        type: 'external-request',
        id: (externalRequest as ProviderExternalRequestDocument)._id,
        data: externalRequest,
      })
    })

    // Find Internal Events
    const internalEvents = await this.internalEventLoggingService.findByAccessionIds([
      query.accessionId,
    ])
    internalEvents.forEach((internalEvent) => {
      logs.push({
        timestamp: internalEvent.createdAt,
        type: 'internal-event',
        id: internalEvent._id,
        data: internalEvent,
      })
    })

    return logs.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())
  }

  @Post('reports/:reportId/republish')
  async republishReport (
    @Param('reportId', ParseUUIDPipe) reportId: string,
    @Body() body: RepublishReportDto,
    @User() user: any,
  ): Promise<RepublishReportResponse> {
    const { event, deliveries } = await this.reportsService.republishReportEvent(reportId, {
      sourceEventId: body.sourceEventId,
      requestedBy: getRequestedBy(user),
    })
    return {
      eventId: String((event as EventDocument)._id),
      seq: event.seq,
      type: event.type,
      createdAt: event.createdAt,
      deliveries: deliveries.map(toDeliveryResponse),
    }
  }

  @Get('reports/:reportId/presentedForm')
  async getReportPresentedForm (
    @Param('reportId', ParseUUIDPipe) reportId: string,
  ): Promise<Attachment[]> {
    return await this.reportsService.getPresentedFormForAdmin(reportId)
  }

  @Get('reports/:reportId/presentedForm/:attachmentId')
  async getReportPresentedFormAttachment (
    @Res() res: Response,
    @Param('reportId', ParseUUIDPipe) reportId: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
  ): Promise<void> {
    const attachment = await this.reportsService.getPresentedFormAttachmentForAdmin(reportId, attachmentId)

    if (attachment.data == null || attachment.data === '') {
      throw new NotFoundException(`Attachment '${attachmentId}' has no stored data`)
    }

    const contentType = attachment.contentType == null ? 'application/octet-stream' : attachment.contentType
    const data = Buffer.from(attachment.data, 'base64')
    res.header('Content-Disposition', `attachment; filename=${attachment.id}`)
    res.header('Content-Type', contentType)
    res.header('X-Content-Type-Options', 'nosniff')
    res.send(data)
  }

  @Get('orders/stats')
  async getOrdersStats (@Query() query: OrdersStatsDto): Promise<any> {
    if (query.startDate === undefined || query.endDate === undefined) {
      throw new BadRequestException('Missing startDate or endDate')
    }

    const startDate = new Date(query.startDate)
    const endDate = new Date(query.endDate)

    switch (query.stat) {
      case 'countByProvider':
        return await this.ordersService.countByProvider(startDate, endDate)
      default:
        throw new BadRequestException(`Unknown stat '${String(query.stat)}'`)
    }
  }
}
