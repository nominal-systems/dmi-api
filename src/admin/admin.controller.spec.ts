import { Test, TestingModule } from '@nestjs/testing'
import { AdminController } from './admin.controller'
import {
  ProviderConfigurationsService,
} from '../providers/services/provider-configurations.service'
import { IntegrationEngineError, IntegrationsService } from '../integrations/integrations.service'
import { EventSubscriptionService } from '../events/services/event-subscription.service'
import { OrganizationsService } from '../organizations/services/organizations.service'
import { getRepositoryToken } from '@nestjs/typeorm'
import { Integration } from '../integrations/entities/integration.entity'
import { RefsService } from '../refs/refs.service'
import { ProvidersService } from '../providers/services/providers.service'
import { EVENTS_COUNT_CAP, EventsService } from '../events/services/events.service'
import { ConfigService } from '@nestjs/config'
import { ProviderRefService } from '../refs/providerRef.service'
import { ProviderRef } from '../refs/entities/providerRef.entity'
import { Ref } from '../refs/entities/ref.entity'
import { Practice } from '../practices/entities/practice.entity'
import { OrdersService } from '../orders/orders.service'
import { ExternalRequestsQueryDto } from './dtos/external-requests-query.dto'
import { EventsQueryDto, MAX_EVENTS_PAGE_LIMIT } from './dtos/events-query.dto'
import { IntegrationLogQueryDto, MAX_INTEGRATION_LOG_PAGE_LIMIT } from './dtos/integration-log-query.dto'
import { EventsStatsDto } from './dtos/events-stats.dto'
import {
  DEFAULT_ACTIVITY_LOG_RANGE_MS,
  MAX_ACTIVITY_LOG_RANGE_DAYS,
  MAX_EVENTS_STATS_RANGE_DAYS,
  MAX_EVENTS_STATS_RANGE_MS,
} from './admin-utils'
import { PaginationResult } from '../common/classes/pagination-result'
import { ProviderExternalRequests } from '../providers/entities/provider-external-requests.entity'
import {
  ArgumentMetadata,
  BadRequestException,
  ClassSerializerInterceptor,
  NotFoundException,
  ValidationPipe,
} from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { FastifyAdapter, NestFastifyApplication } from '@nestjs/platform-fastify'
import { Response } from 'express'
import { PAGINATION_PAGE_LIMIT } from '../common/constants/pagination.constant'
import {
  InternalEventLoggingService,
} from '../internal-event-logging/internal-event-logging.service'
import { ReportsService } from '../reports/reports.service'
import { RepublishReportDto } from './dtos/republish-report.dto'
import { OidcAuthGuard } from '../common/guards/oidc-auth.guard'
import { AdminJwtAuthGuard } from '../common/guards/admin-jwt-auth.guard'
import { OktaJwtAuthGuard } from '../common/guards/okta-jwt-auth.guard'
import { AdminGuard } from '../common/guards/admin.guard'
import { AdminJwtStrategy } from '../common/auth/admin-jwt.strategy'
import { ProviderConfiguration } from '../providers/entities/provider-configuration.entity'
import { IntegrationStatus } from '../integrations/constants/integration-status.enum'
import { IntegrationActorType, IntegrationLogAction } from '../integrations/constants/integration-log.constants'
import { ActivityLogQueryDto, ActivityLogResult, MAX_ACTIVITY_LOG_PAGE_LIMIT } from './dtos/activity-log-query.dto'
import { AdminPracticesQueryDto } from './dtos/practices-query.dto'
import { Organization } from '../organizations/entities/organization.entity'

describe('AdminController', () => {
  let adminController: AdminController
  const providersServiceMock = {
    findExternalRequests: jest.fn(),
    countExternalRequests: jest.fn(),
  }
  const eventsServiceStatsMock = {
    stats: jest.fn(),
  }

  beforeEach(async () => {
    const refsServiceMock = {
      findMappingDefaultBreed: jest.fn(),
      setMappingDefaultBreed: jest.fn(),
    }
    const module: TestingModule = await Test.createTestingModule({
      controllers: [AdminController],
      providers: [
        {
          provide: ConfigService,
          useValue: {},
        },
        {
          provide: OidcAuthGuard,
          useValue: {},
        },
        {
          provide: AdminJwtAuthGuard,
          useValue: {},
        },
        {
          provide: OktaJwtAuthGuard,
          useValue: {},
        },
        {
          provide: OrganizationsService,
          useValue: {},
        },
        {
          provide: ProviderConfigurationsService,
          useValue: {},
        },
        {
          provide: EventsService,
          useValue: eventsServiceStatsMock,
        },
        {
          provide: EventSubscriptionService,
          useValue: {},
        },
        {
          provide: IntegrationsService,
          useValue: {},
        },
        {
          provide: getRepositoryToken(Integration),
          useValue: {},
        },
        {
          provide: getRepositoryToken(Ref),
          useValue: {},
        },
        {
          provide: getRepositoryToken(ProviderRef),
          useValue: {},
        },
        {
          provide: getRepositoryToken(ProviderConfiguration),
          useValue: {},
        },
        {
          provide: RefsService,
          useValue: refsServiceMock,
        },
        {
          provide: ProvidersService,
          useValue: providersServiceMock,
        },
        {
          provide: ProviderRefService,
          useValue: {},
        },
        {
          provide: getRepositoryToken(Practice),
          useValue: {},
        },
        {
          provide: OrdersService,
          useValue: {},
        },
        {
          provide: InternalEventLoggingService,
          useValue: {},
        },
        {
          provide: ReportsService,
          useValue: {},
        },
      ],
    }).compile()

    adminController = module.get<AdminController>(AdminController)
    ;(adminController as any).refsService = refsServiceMock
  })

  it('should be defined', () => {
    expect(adminController).toBeDefined()
  })

  describe('getExternalRequests()', () => {
    const validationPipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
    const metadata: ArgumentMetadata = { type: 'query', metatype: ExternalRequestsQueryDto }

    beforeEach(() => {
      providersServiceMock.findExternalRequests.mockClear()
      providersServiceMock.countExternalRequests.mockClear()
    })

    it('should validate and transform query parameters correctly', async () => {
      const query: ExternalRequestsQueryDto = {
        providers: ['provider1', 'provider2'],
        status: ['2xx', '4xx'],
        method: ['GET', 'POST'],
        startDate: '2023-01-01',
        endDate: '2023-01-31',
        page: 1,
        limit: 10,
      }

      const expectedOptions = {
        provider: { $in: ['provider1', 'provider2'] },
        $or: [{ status: { $gte: 200, $lte: 299 } }, { status: { $gte: 400, $lte: 499 } }],
        method: { $in: ['GET', 'POST'] },
        createdAt: { $gte: new Date('2023-01-01'), $lte: new Date('2023-01-31') },
      }

      const expectedResult: PaginationResult<ProviderExternalRequests> = {
        total: 2,
        totalCapped: false,
        page: 1,
        limit: 10,
        data: [],
      }

      providersServiceMock.findExternalRequests.mockResolvedValueOnce(expectedResult.data)
      providersServiceMock.countExternalRequests.mockResolvedValueOnce({ total: 2, capped: false })

      const result = await adminController.getExternalRequests(query)

      expect(providersServiceMock.findExternalRequests).toHaveBeenCalledWith(expectedOptions, {
        page: 1,
        limit: 10,
      })
      expect(providersServiceMock.countExternalRequests).toHaveBeenCalledWith(expectedOptions)
      expect(result).toEqual(expectedResult)
    })

    it('should flag a capped total', async () => {
      providersServiceMock.findExternalRequests.mockResolvedValueOnce([])
      providersServiceMock.countExternalRequests.mockResolvedValueOnce({ total: 1000, capped: true })

      const result = await adminController.getExternalRequests({ page: 1, limit: 10 })

      expect(result).toMatchObject({ total: 1000, totalCapped: true })
    })

    it('should never return an unmasked Authorization header', async () => {
      // The real service over stored documents that still hold the header verbatim.
      const storedRequest = (id: string) => ({
        _id: id,
        createdAt: new Date('2026-09-30T10:00:00.000Z'),
        provider: 'provider1',
        status: 200,
        method: 'GET',
        url: 'https://vendor.example.test/api/orders',
        headers: { Accept: 'application/json', Authorization: 'Bearer dummy-bearer' },
      })
      const modelWith = (docs: any[]) => ({
        find: jest.fn().mockResolvedValue(docs),
        countDocuments: jest.fn().mockResolvedValue(docs.length),
      })
      ;(adminController as any).providersService = new ProvidersService(
        undefined as any,
        undefined as any,
        modelWith([storedRequest('v2-id')]) as any,
        modelWith([storedRequest('v3-id')]) as any,
        undefined as any,
        undefined as any,
      )

      const result = await adminController.getExternalRequests({ page: 1, limit: 10 })

      expect(result.total).toEqual(2)
      expect(result.data.map((record) => record.headers)).toEqual([
        { Accept: 'application/json', Authorization: '***' },
        { Accept: 'application/json', Authorization: '***' },
      ])
      expect(JSON.stringify(result)).not.toContain('dummy-bearer')
    })

    it('should throw BadRequestException for invalid query parameters', async () => {
      await expect(validationPipe.transform({ page: '-1' }, metadata)).rejects.toThrow(
        BadRequestException,
      )
      await expect(validationPipe.transform({ page: 'a' }, metadata)).rejects.toThrow(
        BadRequestException,
      )
      await expect(validationPipe.transform({ limit: '-1' }, metadata)).rejects.toThrow(
        BadRequestException,
      )
    })

    it('should use default values if undefined', async () => {
      const transformedQuery = await validationPipe.transform({}, metadata)
      expect(transformedQuery).toBeInstanceOf(ExternalRequestsQueryDto)
      expect(transformedQuery.limit).toBe(PAGINATION_PAGE_LIMIT)
      expect(transformedQuery.page).toBe(1)
      expect(transformedQuery.accessionId).toBeUndefined()
    })

    it('should filter on an accession ID, as typed, uppercased and lowercased, with the other filters', async () => {
      providersServiceMock.findExternalRequests.mockResolvedValueOnce([])
      providersServiceMock.countExternalRequests.mockResolvedValueOnce(0)

      await adminController.getExternalRequests({
        status: ['4xx'],
        accessionId: '10001-Voy-0000000001',
        startDate: '2026-11-01T00:00:00.000Z',
        endDate: '2026-11-01T23:59:59.999Z',
        page: 1,
        limit: 10,
      })

      const expectedOptions = {
        $or: [{ status: { $gte: 400, $lte: 499 } }],
        accessionIds: { $in: ['10001-Voy-0000000001', '10001-VOY-0000000001', '10001-voy-0000000001'] },
        createdAt: {
          $gte: new Date('2026-11-01T00:00:00.000Z'),
          $lte: new Date('2026-11-01T23:59:59.999Z'),
        },
      }
      expect(providersServiceMock.findExternalRequests).toHaveBeenCalledWith(expectedOptions, {
        page: 1,
        limit: 10,
      })
      expect(providersServiceMock.countExternalRequests).toHaveBeenCalledWith(expectedOptions)
    })

    it('should try an accession ID in each case once', async () => {
      providersServiceMock.findExternalRequests.mockResolvedValueOnce([])
      providersServiceMock.countExternalRequests.mockResolvedValueOnce(0)

      await adminController.getExternalRequests({ accessionId: 'req-0000abcd', page: 1, limit: 10 })

      expect(providersServiceMock.findExternalRequests.mock.calls[0][0].accessionIds).toEqual({
        $in: ['req-0000abcd', 'REQ-0000ABCD'],
      })
    })

    it('should try an accession ID once when it has no letters', async () => {
      providersServiceMock.findExternalRequests.mockResolvedValueOnce([])
      providersServiceMock.countExternalRequests.mockResolvedValueOnce(0)

      await adminController.getExternalRequests({ accessionId: '30061234', page: 1, limit: 10 })

      expect(providersServiceMock.findExternalRequests.mock.calls[0][0].accessionIds).toEqual({ $in: ['30061234'] })
    })

    it('should not filter on accession IDs when accessionId is absent', async () => {
      providersServiceMock.findExternalRequests.mockResolvedValueOnce([])
      providersServiceMock.countExternalRequests.mockResolvedValueOnce(0)

      await adminController.getExternalRequests({ page: 1, limit: 10 })

      expect(providersServiceMock.findExternalRequests.mock.calls[0][0]).not.toHaveProperty('accessionIds')
      expect(providersServiceMock.countExternalRequests.mock.calls[0][0]).not.toHaveProperty('accessionIds')
    })

    it('should trim accessionId and treat a blank one as absent', async () => {
      const trimmed = await validationPipe.transform({ accessionId: '  30061234  ' }, metadata)
      expect(trimmed.accessionId).toBe('30061234')

      const blank = await validationPipe.transform({ accessionId: '   ' }, metadata)
      expect(blank.accessionId).toBeUndefined()
    })

    it('should reject a repeated accessionId', async () => {
      await expect(validationPipe.transform({ accessionId: ['a', 'b'] }, metadata)).rejects.toThrow(
        BadRequestException,
      )
    })
  })

  describe('mapping default breed endpoints', () => {
    it('getMappingDefaultBreed should return mapping entry', async () => {
      const mapping = {
          refSpecies: 'HAMSTER',
          providerSpecies: 'RODENT',
          defaultBreed: 'GOLDEN_HAMSTER',
        }
      ;(adminController as any).refsService.findMappingDefaultBreed.mockResolvedValueOnce(mapping)

      const res = await adminController.getMappingDefaultBreed('provider', 'HAMSTER', 'RODENT')
      expect((adminController as any).refsService.findMappingDefaultBreed).toHaveBeenCalledWith(
        'HAMSTER',
        'RODENT',
        'provider',
      )
      expect(res).toBe(mapping)
    })

    it('setMappingDefaultBreed should set mapping and return OK', async () => {
      (adminController as any).providersService.findOneById = jest.fn().mockResolvedValue({ id: 'provider' })
      ;(adminController as any).refsService.setMappingDefaultBreed = jest.fn().mockResolvedValue({})

      const res = await adminController.setMappingDefaultBreed('provider', 'MOUSE', 'RODENT', 'MOUSE')
      expect((adminController as any).refsService.setMappingDefaultBreed).toHaveBeenCalledWith(
        'provider',
        'MOUSE',
        'RODENT',
        'MOUSE',
      )
      expect(res).toEqual({ status: 'OK' })
    })

    it('setMappingDefaultBreed should clear mapping default when breed omitted', async () => {
      (adminController as any).providersService.findOneById = jest.fn().mockResolvedValue({ id: 'provider' })
      ;(adminController as any).refsService.setMappingDefaultBreed = jest.fn().mockResolvedValue({})

      const res = await adminController.setMappingDefaultBreed('provider', 'GUINEA_PIG', 'RODENT')
      expect((adminController as any).refsService.setMappingDefaultBreed).toHaveBeenCalledWith(
        'provider',
        'GUINEA_PIG',
        'RODENT',
        null,
      )
      expect(res).toEqual({ status: 'OK' })
    })
  })

  describe('updateRefMapping()', () => {
    let refsService: any
    let providerRefService: any

    beforeEach(() => {
      refsService = (adminController as any).refsService
      refsService.findOneById = jest.fn().mockResolvedValue({ id: 1 })
      refsService.setMapping = jest.fn().mockResolvedValue({})
      refsService.unsetMapping = jest.fn().mockResolvedValue({})
      providerRefService = (adminController as any).providerRefService
      providerRefService.findOneById = jest.fn()
    })

    it('sets a mapping when a providerRefId is provided', async () => {
      providerRefService.findOneById.mockResolvedValue({ id: 430 })

      const res = await adminController.updateRefMapping('ref-1', { providerRefId: 430 })

      expect(providerRefService.findOneById).toHaveBeenCalledWith(430)
      expect(refsService.setMapping).toHaveBeenCalledWith(1, 430)
      expect(refsService.unsetMapping).not.toHaveBeenCalled()
      expect(res).toEqual({ ok: true })
    })

    it('unsets a mapping when providerRefId is null', async () => {
      const res = await adminController.updateRefMapping('ref-1', {
        providerRefId: null,
        providerId: 'idexx',
      })

      expect(refsService.unsetMapping).toHaveBeenCalledWith(1, 'idexx')
      expect(refsService.setMapping).not.toHaveBeenCalled()
      expect(providerRefService.findOneById).not.toHaveBeenCalled()
      expect(res).toEqual({ ok: true })
    })

    it('throws BadRequest when unsetting without a providerId', async () => {
      await expect(
        adminController.updateRefMapping('ref-1', { providerRefId: null }),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(refsService.unsetMapping).not.toHaveBeenCalled()
    })

    it('throws BadRequest when the ProviderRef does not exist', async () => {
      providerRefService.findOneById.mockResolvedValue(undefined)

      await expect(
        adminController.updateRefMapping('ref-1', { providerRefId: 999 }),
      ).rejects.toBeInstanceOf(BadRequestException)
      expect(refsService.setMapping).not.toHaveBeenCalled()
    })

    it('wraps setMapping errors in a BadRequest', async () => {
      providerRefService.findOneById.mockResolvedValue({ id: 430 })
      refsService.setMapping.mockRejectedValue(new Error('boom'))

      await expect(
        adminController.updateRefMapping('ref-1', { providerRefId: 430 }),
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('getTransactionLogs()', () => {
    const order = { id: 'order-1', createdAt: new Date('2026-10-01T00:00:00Z') }
    let reportsServiceMock: { findReportIdByOrderId: jest.Mock }

    beforeEach(() => {
      reportsServiceMock = { findReportIdByOrderId: jest.fn() }
      ;(adminController as any).reportsService = reportsServiceMock
      ;(adminController as any).ordersService = { findOneByExternalId: jest.fn().mockResolvedValue(order) }
      ;(adminController as any).eventsService = { findAll: jest.fn().mockResolvedValue([]) }
      ;(adminController as any).providersService = { findAllExternalRequests: jest.fn().mockResolvedValue([]) }
      ;(adminController as any).internalEventLoggingService = { findByAccessionIds: jest.fn().mockResolvedValue([]) }
    })

    it('should include the report id in the order entry', async () => {
      reportsServiceMock.findReportIdByOrderId.mockResolvedValue('report-1')

      const logs = await adminController.getTransactionLogs({ accessionId: 'ACC-1' })

      expect(reportsServiceMock.findReportIdByOrderId).toHaveBeenCalledWith('order-1')
      expect(logs[0]).toEqual({ timestamp: order.createdAt, type: 'order', id: 'order-1', data: order, reportId: 'report-1' })
    })

    it('should leave the report id out when the order has no single report', async () => {
      reportsServiceMock.findReportIdByOrderId.mockResolvedValue(undefined)

      const logs = await adminController.getTransactionLogs({ accessionId: 'ACC-1' })

      expect(logs[0]).not.toHaveProperty('reportId')
    })
  })

  describe('republishReport()', () => {
    let reportsServiceMock: { republishReportEvent: jest.Mock }

    beforeEach(() => {
      reportsServiceMock = { republishReportEvent: jest.fn() }
      ;(adminController as any).reportsService = reportsServiceMock
      reportsServiceMock.republishReportEvent.mockResolvedValue({
        event: { _id: 'event-2', seq: 99, type: 'report:updated', createdAt: new Date('2026-10-10T00:00:00Z') },
        deliveries: [
          { subscriptionId: 'subscription-1', status: 'sent' },
          { subscriptionId: 'subscription-2', status: 'too_large', jsonSizeInBytes: 2000000, maxSizeInBytes: 1048576 },
          { subscriptionId: 'subscription-3', status: 'error', error: new Error('connection refused') }
        ]
      })
    })

    it('should explain an error delivery that the SDK retried, from the AggregateError causes', async () => {
      reportsServiceMock.republishReportEvent.mockResolvedValueOnce({
        event: { _id: 'event-2', seq: 99, type: 'report:updated', createdAt: new Date('2026-10-10T00:00:00Z') },
        deliveries: [{
          subscriptionId: 'subscription-1',
          status: 'error',
          error: new (global as any).AggregateError([new Error('connect ECONNREFUSED 127.0.0.1:59999'), new Error('connect ECONNREFUSED 127.0.0.1:59999')])
        }]
      })

      const response = await adminController.republishReport('report-1', {}, undefined)

      expect(response.deliveries).toEqual([
        { subscriptionId: 'subscription-1', status: 'error', message: 'connect ECONNREFUSED 127.0.0.1:59999' }
      ])
    })

    it('should return the new event and the delivery results, exposing only the error message', async () => {
      const response = await adminController.republishReport(
        'report-1',
        { sourceEventId: '64b7f0c2e4b0a1a2b3c4d5e6' },
        { profile: { username: 'jane@example.com' } }
      )

      expect(reportsServiceMock.republishReportEvent).toHaveBeenCalledWith('report-1', {
        sourceEventId: '64b7f0c2e4b0a1a2b3c4d5e6',
        requestedBy: 'jane@example.com'
      })
      expect(response).toEqual({
        eventId: 'event-2',
        seq: 99,
        type: 'report:updated',
        createdAt: new Date('2026-10-10T00:00:00Z'),
        deliveries: [
          { subscriptionId: 'subscription-1', status: 'sent' },
          { subscriptionId: 'subscription-2', status: 'too_large', jsonSizeInBytes: 2000000, maxSizeInBytes: 1048576 },
          { subscriptionId: 'subscription-3', status: 'error', message: 'connection refused' }
        ]
      })
    })

    it.each([
      [{ profile: { username: 'jane@example.com' } }, 'jane@example.com'],
      [{ sub: 'Admin', iat: 1, exp: 2 }, 'Admin'],
      [undefined, 'unknown']
    ])('should identify the requester from %j as %s', async (user, requestedBy) => {
      await adminController.republishReport('report-1', {}, user)

      expect(reportsServiceMock.republishReportEvent).toHaveBeenCalledWith('report-1', { sourceEventId: undefined, requestedBy })
    })
  })

  describe('presented form endpoints', () => {
    const reportId = '3f1c2b9a-7d4e-4a6b-8c5d-2e9f0a1b3c4d'
    const attachmentId = '6d2b4c1e-9a3f-4b5c-8d7e-1f2a3b4c5d6e'
    const pdf = Buffer.from('%PDF-1.4')

    const reportsServiceMock: {
      getPresentedFormForAdmin: jest.Mock
      getPresentedFormAttachmentForAdmin: jest.Mock
    } = {
      getPresentedFormForAdmin: jest.fn(),
      getPresentedFormAttachmentForAdmin: jest.fn(),
    }

    const makeResponse = (): Response => ({ header: jest.fn(), send: jest.fn() } as unknown as Response)

    beforeEach(() => {
      reportsServiceMock.getPresentedFormForAdmin.mockReset()
      reportsServiceMock.getPresentedFormAttachmentForAdmin.mockReset()
      ;(adminController as any).reportsService = reportsServiceMock
    })

    describe('getReportPresentedForm()', () => {
      it('should delegate to the admin read and return the attachments', async () => {
        const attachments = [{ id: attachmentId, contentType: 'application/pdf', uri: 'https://example.com/a.pdf' }]
        reportsServiceMock.getPresentedFormForAdmin.mockResolvedValueOnce(attachments)

        await expect(adminController.getReportPresentedForm(reportId)).resolves.toBe(attachments)
        expect(reportsServiceMock.getPresentedFormForAdmin).toHaveBeenCalledWith(reportId)
      })
    })

    describe('getReportPresentedFormAttachment()', () => {
      it('should send the decoded PDF with the attachment headers', async () => {
        reportsServiceMock.getPresentedFormAttachmentForAdmin.mockResolvedValueOnce({
          id: attachmentId,
          contentType: 'application/pdf',
          data: pdf.toString('base64'),
        })
        const res = makeResponse()

        await adminController.getReportPresentedFormAttachment(res, reportId, attachmentId)

        expect(reportsServiceMock.getPresentedFormAttachmentForAdmin).toHaveBeenCalledWith(reportId, attachmentId)
        expect(res.header).toHaveBeenCalledWith('Content-Disposition', `attachment; filename=${attachmentId}`)
        expect(res.header).toHaveBeenCalledWith('Content-Type', 'application/pdf')
        expect(res.header).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff')
        expect(res.send).toHaveBeenCalledWith(pdf)
      })

      it('should default the content type to application/octet-stream', async () => {
        reportsServiceMock.getPresentedFormAttachmentForAdmin.mockResolvedValueOnce({
          id: attachmentId,
          contentType: null,
          data: pdf.toString('base64'),
        })
        const res = makeResponse()

        await adminController.getReportPresentedFormAttachment(res, reportId, attachmentId)

        expect(res.header).toHaveBeenCalledWith('Content-Type', 'application/octet-stream')
      })

      it('should throw NotFoundException when the attachment has no stored data', async () => {
        reportsServiceMock.getPresentedFormAttachmentForAdmin.mockResolvedValueOnce({
          id: attachmentId,
          contentType: 'application/pdf',
          data: null,
        })

        await expect(
          adminController.getReportPresentedFormAttachment(makeResponse(), reportId, attachmentId)
        ).rejects.toThrow(new NotFoundException(`Attachment '${attachmentId}' has no stored data`))
      })

      it('should throw NotFoundException when the attachment has an empty body', async () => {
        reportsServiceMock.getPresentedFormAttachmentForAdmin.mockResolvedValueOnce({
          id: attachmentId,
          contentType: 'application/pdf',
          data: '',
        })

        await expect(
          adminController.getReportPresentedFormAttachment(makeResponse(), reportId, attachmentId)
        ).rejects.toThrow(new NotFoundException(`Attachment '${attachmentId}' has no stored data`))
      })
    })

    describe('over HTTP', () => {
      let app: NestFastifyApplication

      const providers = (config: Record<string, unknown>): any[] => [
        { provide: ConfigService, useValue: new ConfigService(config) },
        { provide: OrganizationsService, useValue: {} },
        { provide: ProviderConfigurationsService, useValue: {} },
        { provide: EventsService, useValue: { stats: jest.fn() } },
        { provide: EventSubscriptionService, useValue: {} },
        { provide: IntegrationsService, useValue: {} },
        { provide: getRepositoryToken(Integration), useValue: {} },
        { provide: getRepositoryToken(Ref), useValue: {} },
        { provide: getRepositoryToken(ProviderRef), useValue: {} },
        { provide: getRepositoryToken(ProviderConfiguration), useValue: {} },
        { provide: getRepositoryToken(Practice), useValue: {} },
        { provide: RefsService, useValue: {} },
        { provide: ProvidersService, useValue: {} },
        { provide: ProviderRefService, useValue: {} },
        { provide: OrdersService, useValue: {} },
        { provide: InternalEventLoggingService, useValue: {} },
        { provide: ReportsService, useValue: reportsServiceMock },
        OidcAuthGuard,
        AdminJwtAuthGuard,
        OktaJwtAuthGuard,
        AdminJwtStrategy,
      ]

      const createApp = async (): Promise<NestFastifyApplication> => {
        const moduleRef = await Test.createTestingModule({
          controllers: [AdminController],
          providers: providers({ admin: { authStrategy: 'jwt' }, JWT_SECRET_KEY: 'test-secret' }),
        }).compile()
        const nestApp = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
        await nestApp.init()
        await nestApp.getHttpAdapter().getInstance().ready()
        return nestApp
      }

      describe('without an admin session', () => {
        beforeAll(async () => {
          app = await createApp()
        })

        afterAll(async () => {
          await app.close()
        })

        it('should answer 401 for the attachment listing', async () => {
          const response = await app.inject({ method: 'GET', url: `/admin/reports/${reportId}/presentedForm` })

          expect(response.statusCode).toBe(401)
          expect(reportsServiceMock.getPresentedFormForAdmin).not.toHaveBeenCalled()
        })

        it('should answer 401 for an attachment download', async () => {
          const response = await app.inject({
            method: 'GET',
            url: `/admin/reports/${reportId}/presentedForm/${attachmentId}`,
          })

          expect(response.statusCode).toBe(401)
          expect(reportsServiceMock.getPresentedFormAttachmentForAdmin).not.toHaveBeenCalled()
        })
      })

      describe('with an admin session', () => {
        beforeAll(async () => {
          const moduleRef = await Test.createTestingModule({
            controllers: [AdminController],
            providers: providers({ JWT_SECRET_KEY: 'test-secret' }),
          })
            .overrideGuard(AdminGuard)
            .useValue({ canActivate: () => true })
            .compile()
          app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
          await app.init()
          await app.getHttpAdapter().getInstance().ready()
        })

        afterAll(async () => {
          await app.close()
        })

        it('should list the attachments with 200', async () => {
          const attachments = [{ id: attachmentId, contentType: 'application/pdf', uri: 'https://example.com/a.pdf' }]
          reportsServiceMock.getPresentedFormForAdmin.mockResolvedValueOnce(attachments)

          const response = await app.inject({ method: 'GET', url: `/admin/reports/${reportId}/presentedForm` })

          expect(response.statusCode).toBe(200)
          expect(response.json()).toEqual(attachments)
          expect(reportsServiceMock.getPresentedFormForAdmin).toHaveBeenCalledWith(reportId)
        })

        it('should answer 404 when the report or its attachments are not found', async () => {
          reportsServiceMock.getPresentedFormForAdmin.mockRejectedValueOnce(
            new NotFoundException(`Presented form for report '${reportId}' not found`)
          )

          const response = await app.inject({ method: 'GET', url: `/admin/reports/${reportId}/presentedForm` })

          expect(response.statusCode).toBe(404)
        })

        it('should answer 400 for a non-UUID reportId', async () => {
          const response = await app.inject({ method: 'GET', url: '/admin/reports/not-a-uuid/presentedForm' })

          expect(response.statusCode).toBe(400)
          expect(reportsServiceMock.getPresentedFormForAdmin).not.toHaveBeenCalled()
        })

        it('should download the attachment as binary with 200', async () => {
          reportsServiceMock.getPresentedFormAttachmentForAdmin.mockResolvedValueOnce({
            id: attachmentId,
            contentType: 'application/pdf',
            data: pdf.toString('base64'),
          })

          const response = await app.inject({
            method: 'GET',
            url: `/admin/reports/${reportId}/presentedForm/${attachmentId}`,
          })

          expect(response.statusCode).toBe(200)
          expect(response.headers['content-type']).toBe('application/pdf')
          expect(response.headers['content-disposition']).toBe(`attachment; filename=${attachmentId}`)
          expect(response.headers['x-content-type-options']).toBe('nosniff')
          expect(response.rawPayload).toEqual(pdf)
        })

        it('should answer 404 when the attachment is not found', async () => {
          reportsServiceMock.getPresentedFormAttachmentForAdmin.mockRejectedValueOnce(
            new NotFoundException(`Attachment '${attachmentId}' not found in presented form of report '${reportId}'`)
          )

          const response = await app.inject({
            method: 'GET',
            url: `/admin/reports/${reportId}/presentedForm/${attachmentId}`,
          })

          expect(response.statusCode).toBe(404)
        })

        it('should answer 400 for a non-UUID attachmentId', async () => {
          const response = await app.inject({
            method: 'GET',
            url: `/admin/reports/${reportId}/presentedForm/not-a-uuid`,
          })

          expect(response.statusCode).toBe(400)
          expect(reportsServiceMock.getPresentedFormAttachmentForAdmin).not.toHaveBeenCalled()
        })
      })
    })
  })

  describe('RepublishReportDto validation', () => {
    const validationPipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
    const metadata: ArgumentMetadata = { type: 'body', metatype: RepublishReportDto }

    it('should accept an empty body and a missing body', async () => {
      await expect(validationPipe.transform({}, metadata)).resolves.toEqual({})
      await expect(validationPipe.transform(undefined, metadata)).resolves.toEqual({})
    })

    it('should accept a Mongo id as sourceEventId', async () => {
      await expect(validationPipe.transform({ sourceEventId: '64b7f0c2e4b0a1a2b3c4d5e6' }, metadata))
        .resolves.toEqual({ sourceEventId: '64b7f0c2e4b0a1a2b3c4d5e6' })
    })

    it('should reject a sourceEventId that is not a Mongo id', async () => {
      await expect(validationPipe.transform({ sourceEventId: 'not-an-id' }, metadata))
        .rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('getEvents()', () => {
    let eventsServiceMock: { find: jest.Mock, countCapped: jest.Mock }
    let queryBuilderMock: { where: jest.Mock, select: jest.Mock, getMany: jest.Mock }
    let practicesRepositoryMock: { createQueryBuilder: jest.Mock }

    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-01T12:00:00.000Z'))
      eventsServiceMock = {
        find: jest.fn().mockResolvedValue([]),
        countCapped: jest.fn().mockResolvedValue({ total: 0, capped: false }),
      }
      queryBuilderMock = {
        where: jest.fn().mockReturnThis(),
        select: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([]),
      }
      practicesRepositoryMock = {
        createQueryBuilder: jest.fn().mockReturnValue(queryBuilderMock),
      }
      ;(adminController as any).eventsService = eventsServiceMock
      ;(adminController as any).practicesRepository = practicesRepositoryMock
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('defaults to the last 24 hours and returns bounded total metadata', async () => {
      const data = [{ _id: 'e1' }]
      eventsServiceMock.find.mockResolvedValueOnce(data)
      eventsServiceMock.countCapped.mockResolvedValueOnce({ total: 5, capped: false })

      const result = await adminController.getEvents({ page: 1, limit: 1 })

      const expectedQuery = {
        createdAt: {
          $gte: new Date('2026-09-30T12:00:00.000Z'),
          $lte: new Date('2026-10-01T12:00:00.000Z'),
        },
      }
      expect(eventsServiceMock.find).toHaveBeenCalledWith(expectedQuery, { page: 1, limit: 1 })
      expect(eventsServiceMock.countCapped).toHaveBeenCalledWith(expectedQuery)
      expect(result).toEqual({
        total: 5,
        totalCapped: false,
        page: 1,
        limit: 1,
        data,
      })
    })

    it('flags totalCapped when countCapped reports a capped total', async () => {
      eventsServiceMock.find.mockResolvedValueOnce([{ _id: 'e1' }])
      eventsServiceMock.countCapped.mockResolvedValueOnce({ total: 1000, capped: true })

      const result = await adminController.getEvents({ page: 1, limit: 1 })

      expect(result).toMatchObject({ total: 1000, totalCapped: true })
    })

    it.each([
      { label: 'non-empty short first page', data: [{ _id: 'e1' }, { _id: 'e2' }], expectedTotal: 2 },
      { label: 'empty first page', data: [], expectedTotal: 0 },
    ])('skips countCapped on $label when data.length < limit', async ({ data, expectedTotal }) => {
      eventsServiceMock.find.mockResolvedValueOnce(data)

      const result = await adminController.getEvents({ page: 1, limit: 20 })

      expect(eventsServiceMock.countCapped).not.toHaveBeenCalled()
      expect(result).toEqual({
        total: expectedTotal,
        totalCapped: false,
        page: 1,
        limit: 20,
        data,
      })
    })

    it.each([
      { page: 51, limit: 20 },
      { page: 11, limit: 100 },
    ])('rejects deep pagination (page=$page, limit=$limit) at or past EVENTS_COUNT_CAP without querying', async ({ page, limit }) => {
      await expect(
        adminController.getEvents({ search: 'Vet', page, limit }),
      ).rejects.toThrow(new BadRequestException(`Pagination offset must be below ${EVENTS_COUNT_CAP}`))

      expect(practicesRepositoryMock.createQueryBuilder).not.toHaveBeenCalled()
      expect(eventsServiceMock.find).not.toHaveBeenCalled()
      expect(eventsServiceMock.countCapped).not.toHaveBeenCalled()
    })

    it('allows pagination just below EVENTS_COUNT_CAP', async () => {
      eventsServiceMock.find.mockResolvedValueOnce([])
      eventsServiceMock.countCapped.mockResolvedValueOnce({ total: 985, capped: false })

      const result = await adminController.getEvents({ page: 50, limit: 20 })

      expect(eventsServiceMock.find).toHaveBeenCalled()
      expect(eventsServiceMock.countCapped).toHaveBeenCalled()
      expect(result.total).toBe(985)
    })

    it('applies providers, integrations, types, date range, and practice search filters', async () => {
      queryBuilderMock.getMany.mockResolvedValueOnce([{ id: 'practice-1' }, { id: 'practice-2' }])
      eventsServiceMock.find.mockResolvedValueOnce([])
      eventsServiceMock.countCapped.mockResolvedValueOnce({ total: 2, capped: false })

      await adminController.getEvents({
        providers: ['idexx'],
        integrations: ['int-1'],
        types: ['order:created'],
        startDate: '2026-09-20T00:00:00.000Z',
        endDate: '2026-09-25T23:59:59.999Z',
        search: 'Vet',
        page: 2,
        limit: 10,
      })

      const expectedQuery = {
        createdAt: {
          $gte: new Date('2026-09-20T00:00:00.000Z'),
          $lte: new Date('2026-09-25T23:59:59.999Z'),
        },
        providerId: { $in: ['idexx'] },
        integrationId: { $in: ['int-1'] },
        type: { $in: ['order:created'] },
        practiceId: { $in: ['practice-1', 'practice-2'] },
      }
      expect(eventsServiceMock.find).toHaveBeenCalledWith(expectedQuery, { page: 2, limit: 10 })
      expect(eventsServiceMock.countCapped).toHaveBeenCalledWith(expectedQuery)
    })

    it('short-circuits with empty results when search matches no practices', async () => {
      queryBuilderMock.getMany.mockResolvedValueOnce([])

      const result = await adminController.getEvents({ search: 'NonExistent', page: 1, limit: 20 })

      expect(eventsServiceMock.find).not.toHaveBeenCalled()
      expect(eventsServiceMock.countCapped).not.toHaveBeenCalled()
      expect(result).toEqual({
        total: 0,
        totalCapped: false,
        page: 1,
        limit: 20,
        data: [],
      })
    })

    it('rejects ranges wider than 31 days without querying events or practices', async () => {
      await expect(
        adminController.getEvents({
          startDate: '2026-08-01T00:00:00.000Z',
          endDate: '2026-09-15T00:00:00.000Z',
          search: 'Vet',
          page: 1,
          limit: 20,
        }),
      ).rejects.toBeInstanceOf(BadRequestException)

      expect(practicesRepositoryMock.createQueryBuilder).not.toHaveBeenCalled()
      expect(eventsServiceMock.find).not.toHaveBeenCalled()
      expect(eventsServiceMock.countCapped).not.toHaveBeenCalled()
    })

    it('rejects invalid date strings or inverted ranges with BadRequestException', async () => {
      await expect(
        adminController.getEvents({ startDate: 'invalid', page: 1, limit: 20 }),
      ).rejects.toBeInstanceOf(BadRequestException)

      await expect(
        adminController.getEvents({
          startDate: '2026-10-01T00:00:00.000Z',
          endDate: '2026-09-30T00:00:00.000Z',
          page: 1,
          limit: 20,
        }),
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('EventsQueryDto validation', () => {
    const validationPipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
    const metadata: ArgumentMetadata = { type: 'query', metatype: EventsQueryDto }

    it('defaults omitted limit to PAGINATION_PAGE_LIMIT', async () => {
      await expect(validationPipe.transform({}, metadata)).resolves.toMatchObject({
        limit: PAGINATION_PAGE_LIMIT,
        page: 1,
      })
    })

    it('accepts limit up to MAX_EVENTS_PAGE_LIMIT', async () => {
      await expect(validationPipe.transform({ limit: String(MAX_EVENTS_PAGE_LIMIT) }, metadata))
        .resolves.toMatchObject({ limit: MAX_EVENTS_PAGE_LIMIT })
    })

    it('rejects limit above MAX_EVENTS_PAGE_LIMIT with BadRequestException', async () => {
      await expect(validationPipe.transform({ limit: String(MAX_EVENTS_PAGE_LIMIT + 1) }, metadata))
        .rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('getEventsStats()', () => {
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-01T12:00:00.000Z'))
      eventsServiceStatsMock.stats.mockReset()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('defaults to the last 24 hours when startDate and endDate are omitted', async () => {
      const statsResult = [{ type: 'order:created', count: 12 }]
      eventsServiceStatsMock.stats.mockResolvedValueOnce(statsResult)

      const result = await adminController.getEventsStats({
        groupBy: 'type',
        page: 1,
        limit: 10,
      })

      expect(eventsServiceStatsMock.stats).toHaveBeenCalledWith(
        {
          createdAt: {
            $gte: new Date('2026-09-30T12:00:00.000Z'),
            $lte: new Date('2026-10-01T12:00:00.000Z'),
          },
        },
        ['type'],
      )
      expect(result).toEqual(statsResult)
    })

    it('applies explicit range up to MAX_EVENTS_STATS_RANGE_MS, types, and trimmed groupBy fields', async () => {
      const startDate = '2026-09-29T10:00:00.000Z'
      const endDate = new Date(new Date(startDate).getTime() + MAX_EVENTS_STATS_RANGE_MS).toISOString()
      eventsServiceStatsMock.stats.mockResolvedValueOnce([])

      await adminController.getEventsStats({
        startDate,
        endDate,
        types: ['order:created', 'report:updated'],
        groupBy: 'type, providerId',
        page: 1,
        limit: 10,
      })

      expect(eventsServiceStatsMock.stats).toHaveBeenCalledWith(
        {
          createdAt: {
            $gte: new Date(startDate),
            $lte: new Date(endDate),
          },
          type: { $in: ['order:created', 'report:updated'] },
        },
        ['type', 'providerId'],
      )
    })

    it('rejects ranges wider than MAX_EVENTS_STATS_RANGE_MS without querying stats', async () => {
      const startDate = '2026-09-29T10:00:00.000Z'
      const endDate = new Date(new Date(startDate).getTime() + MAX_EVENTS_STATS_RANGE_MS + 1).toISOString()

      await expect(
        adminController.getEventsStats({
          startDate,
          endDate,
          groupBy: 'type',
          page: 1,
          limit: 10,
        }),
      ).rejects.toThrow(new BadRequestException(`Date range cannot exceed ${MAX_EVENTS_STATS_RANGE_DAYS} days`))

      expect(eventsServiceStatsMock.stats).not.toHaveBeenCalled()
    })

    it('accepts literal fall-back DST today and 2-day ranges and rejects a 3-day range', async () => {
      eventsServiceStatsMock.stats.mockResolvedValue([])

      await adminController.getEventsStats({
        startDate: '2026-11-01T05:00:00.000Z',
        endDate: '2026-11-02T05:59:59.999Z',
        groupBy: 'type',
        page: 1,
        limit: 10,
      })

      await adminController.getEventsStats({
        startDate: '2026-11-01T05:00:00.000Z',
        endDate: '2026-11-03T06:00:00.000Z',
        groupBy: 'type',
        page: 1,
        limit: 10,
      })

      expect(eventsServiceStatsMock.stats).toHaveBeenCalledTimes(2)
      eventsServiceStatsMock.stats.mockClear()

      await expect(
        adminController.getEventsStats({
          startDate: '2026-11-01T05:00:00.000Z',
          endDate: '2026-11-04T05:00:00.000Z',
          groupBy: 'type',
          page: 1,
          limit: 10,
        }),
      ).rejects.toThrow(new BadRequestException('Date range cannot exceed 2 days'))

      expect(eventsServiceStatsMock.stats).not.toHaveBeenCalled()
    })

    it.each(['seq', '_id', '$type', 'data.id', 'type, seq'])(
      'rejects disallowed groupBy field (%s) without querying stats',
      async (groupBy) => {
        await expect(
          adminController.getEventsStats({
            groupBy,
            page: 1,
            limit: 10,
          }),
        ).rejects.toBeInstanceOf(BadRequestException)

        expect(eventsServiceStatsMock.stats).not.toHaveBeenCalled()
      },
    )

    it('rejects invalid date strings or inverted ranges without querying stats', async () => {
      await expect(
        adminController.getEventsStats({
          startDate: 'not-a-date',
          groupBy: 'type',
          page: 1,
          limit: 10,
        }),
      ).rejects.toBeInstanceOf(BadRequestException)

      await expect(
        adminController.getEventsStats({
          startDate: '2026-10-01T00:00:00.000Z',
          endDate: '2026-09-30T00:00:00.000Z',
          groupBy: 'type',
          page: 1,
          limit: 10,
        }),
      ).rejects.toBeInstanceOf(BadRequestException)

      expect(eventsServiceStatsMock.stats).not.toHaveBeenCalled()
    })
  })

  describe('EventsStatsDto validation', () => {
    const validationPipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
    const metadata: ArgumentMetadata = { type: 'query', metatype: EventsStatsDto }

    it('accepts valid groupBy, optional dates, and comma-separated types', async () => {
      await expect(
        validationPipe.transform(
          {
            groupBy: 'type,providerId',
            startDate: '2026-10-01T00:00:00.000Z',
            endDate: '2026-10-01T23:59:59.999Z',
            types: 'order:created,report:updated',
          },
          metadata,
        ),
      ).resolves.toMatchObject({
        groupBy: 'type,providerId',
        startDate: '2026-10-01T00:00:00.000Z',
        endDate: '2026-10-01T23:59:59.999Z',
        types: ['order:created', 'report:updated'],
      })
    })

    it('rejects missing groupBy with BadRequestException', async () => {
      await expect(validationPipe.transform({}, metadata)).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('integration start, stop, restart, delete and log (#306)', () => {
    const okta = { profile: { username: 'jane.doe' } }
    const jwt = { sub: 'Admin' }
    const integrationIn = (status: IntegrationStatus): any => ({ id: 'integration-id', status })
    const integrationsServiceMock = {
      findOne: jest.fn(),
      start: jest.fn(),
      stop: jest.fn(),
      restart: jest.fn(),
      doDelete: jest.fn(),
      findLog: jest.fn(),
    }
    const queryBuilder: any = {
      leftJoinAndSelect: jest.fn(() => queryBuilder),
      where: jest.fn(() => queryBuilder),
      withDeleted: jest.fn(() => queryBuilder),
      getOne: jest.fn(),
    }
    const integrationsRepositoryMock = {
      createQueryBuilder: jest.fn(() => queryBuilder),
      exists: jest.fn(),
    }
    const reply = (): any => {
      const res: any = { status: jest.fn(() => res), send: jest.fn(() => res) }
      return res
    }

    beforeEach(() => {
      Object.values(integrationsServiceMock).forEach((mock) => mock.mockReset())
      queryBuilder.getOne.mockReset()
      integrationsRepositoryMock.exists.mockReset()
      ;(adminController as any).integrationsService = integrationsServiceMock
      ;(adminController as any).integrationsRepository = integrationsRepositoryMock
    })

    it.each([
      [okta, 'jane.doe'],
      [jwt, 'Admin'],
    ])('starts, stops and restarts as the admin who asked (%j is %s), and answers as before', async (user, name) => {
      const actor = { type: IntegrationActorType.ADMIN, name }
      integrationsServiceMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.STOPPED))
      const started = reply()
      await adminController.startIntegration(started, 'integration-id', user)
      expect(integrationsServiceMock.start).toHaveBeenCalledWith(integrationIn(IntegrationStatus.STOPPED), actor)
      expect(started.status).toHaveBeenCalledWith(201)
      expect(started.send).toHaveBeenCalledWith({ ok: 'Integration started' })

      queryBuilder.getOne.mockResolvedValue(integrationIn(IntegrationStatus.RUNNING))
      const stopped = reply()
      await adminController.stopIntegration(stopped, 'integration-id', false, user)
      expect(integrationsServiceMock.stop).toHaveBeenCalledWith(integrationIn(IntegrationStatus.RUNNING), actor)
      expect(stopped.send).toHaveBeenCalledWith({ ok: 'Integration stopped' })

      integrationsServiceMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.RUNNING))
      const restarted = reply()
      await adminController.restartIntegration(restarted, 'integration-id', user)
      expect(integrationsServiceMock.restart).toHaveBeenCalledWith(integrationIn(IntegrationStatus.RUNNING), actor)
      expect(restarted.send).toHaveBeenCalledWith({ ok: 'Integration restarted' })

      await adminController.deleteIntegration('integration-id', user)
      expect(integrationsServiceMock.doDelete).toHaveBeenCalledWith(integrationIn(IntegrationStatus.RUNNING), actor)
    })

    it('answers a failed start with its message, as before', async () => {
      integrationsServiceMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.STOPPED))
      integrationsServiceMock.start.mockResolvedValue(
        new IntegrationEngineError('Error starting integration integration-id', 'engine unreachable'),
      )
      const res = reply()

      await adminController.startIntegration(res, 'integration-id', jwt)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.send).toHaveBeenCalledWith({ error: 'Error starting integration integration-id' })
    })

    it('reads the log of an integration, deleted or not, without loading it', async () => {
      const page = { total: 1, page: 2, limit: 5, data: [{ id: 1 }] }
      integrationsRepositoryMock.exists.mockResolvedValue(true)
      integrationsServiceMock.findLog.mockResolvedValue(page)

      await expect(adminController.getIntegrationLog('integration-id', { page: 2, limit: 5 })).resolves.toEqual(page)
      expect(integrationsRepositoryMock.exists).toHaveBeenCalledWith({ where: { id: 'integration-id' }, withDeleted: true })
      expect(integrationsServiceMock.findLog).toHaveBeenCalledWith('integration-id', 2, 5)
    })

    it('answers 404 for the log of an integration that does not exist', async () => {
      integrationsRepositoryMock.exists.mockResolvedValue(false)

      await expect(adminController.getIntegrationLog('missing', { page: 1, limit: 10 })).rejects.toThrow(
        new NotFoundException('The integration was not found'),
      )
      expect(integrationsServiceMock.findLog).not.toHaveBeenCalled()
    })

    it('reads a page of the log from the query string, and refuses one above the cap', async () => {
      const validationPipe = new ValidationPipe({
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
      const metadata: ArgumentMetadata = { type: 'query', metatype: IntegrationLogQueryDto }

      await expect(validationPipe.transform({}, metadata)).resolves.toMatchObject({
        limit: PAGINATION_PAGE_LIMIT,
        page: 1,
      })
      await expect(
        validationPipe.transform({ page: '3', limit: String(MAX_INTEGRATION_LOG_PAGE_LIMIT) }, metadata),
      ).resolves.toMatchObject({ page: 3, limit: MAX_INTEGRATION_LOG_PAGE_LIMIT })
      await expect(
        validationPipe.transform({ limit: String(MAX_INTEGRATION_LOG_PAGE_LIMIT + 1) }, metadata),
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('the activity log and integration update (#435)', () => {
    const okta = { profile: { username: 'jane.doe' } }
    const jwt = { sub: 'Admin' }
    const updateOrganization = { id: 'org-1', name: 'Org One' } as any
    const integrationToUpdate: any = {
      id: 'integration-id',
      providerConfiguration: { id: 'provider-configuration-id', organization: updateOrganization },
    }
    const integrationsServiceMock = {
      findOne: jest.fn(),
      update: jest.fn(),
      findById: jest.fn(),
      findActivityLog: jest.fn(),
    }

    beforeEach(() => {
      Object.values(integrationsServiceMock).forEach((mock) => mock.mockReset())
      ;(adminController as any).integrationsService = integrationsServiceMock
    })

    it.each([
      [okta, 'jane.doe'],
      [jwt, 'Admin'],
    ])('updates an integration as the admin who asked (%j is %s)', async (user, name) => {
      integrationsServiceMock.findOne.mockResolvedValue(integrationToUpdate)
      integrationsServiceMock.findById.mockResolvedValue({ id: 'integration-id' })

      const result = await adminController.updateIntegration(
        'integration-id',
        { integrationOptions: { username: 'user' } },
        user,
      )

      expect(integrationsServiceMock.update).toHaveBeenCalledWith(
        updateOrganization,
        'integration-id',
        { integrationOptions: { username: 'user' } },
        { type: IntegrationActorType.ADMIN, name },
      )
      expect(result).toEqual({ id: 'integration-id' })
    })

    it('reads the last 7 days of the activity log by default', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-01T12:00:00.000Z'))
      try {
        const page = { total: 0, page: 1, limit: PAGINATION_PAGE_LIMIT, data: [] }
        integrationsServiceMock.findActivityLog.mockResolvedValue(page)

        await expect(
          adminController.getActivityLog({ page: 1, limit: PAGINATION_PAGE_LIMIT }),
        ).resolves.toBe(page)

        expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith({
          startDate: new Date(new Date('2026-12-01T12:00:00.000Z').getTime() - DEFAULT_ACTIVITY_LOG_RANGE_MS),
          endDate: new Date('2026-12-01T12:00:00.000Z'),
          page: 1,
          limit: PAGINATION_PAGE_LIMIT,
          practices: undefined,
          organizations: undefined,
          providers: undefined,
          actions: undefined,
          actorTypes: undefined,
          actor: undefined,
          integrationId: undefined,
          result: undefined,
        })
      } finally {
        jest.useRealTimers()
      }
    })

    it('forwards every filter and the bounded range', async () => {
      const page = { total: 1, page: 2, limit: 25, data: [{ id: 1 }] }
      integrationsServiceMock.findActivityLog.mockResolvedValue(page)

      const result = await adminController.getActivityLog({
        startDate: '2026-11-01T00:00:00.000Z',
        endDate: '2026-11-02T00:00:00.000Z',
        page: 2,
        limit: 25,
        practices: ['practice-1'],
        organizations: ['org-1'],
        providers: ['idexx'],
        actions: [IntegrationLogAction.CREATE, IntegrationLogAction.UPDATE],
        actorTypes: [IntegrationActorType.ADMIN],
        actor: 'jane',
        integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
        result: ActivityLogResult.ERROR,
      })

      expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith({
        startDate: new Date('2026-11-01T00:00:00.000Z'),
        endDate: new Date('2026-11-02T00:00:00.000Z'),
        page: 2,
        limit: 25,
        practices: ['practice-1'],
        organizations: ['org-1'],
        providers: ['idexx'],
        actions: [IntegrationLogAction.CREATE, IntegrationLogAction.UPDATE],
        actorTypes: [IntegrationActorType.ADMIN],
        actor: 'jane',
        integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
        result: ActivityLogResult.ERROR,
      })
      expect(result).toBe(page)
    })

    it('rejects a range wider than MAX_ACTIVITY_LOG_RANGE_DAYS without querying', async () => {
      const startDate = '2026-01-01T00:00:00.000Z'
      const endDate = new Date(
        new Date(startDate).getTime() + (MAX_ACTIVITY_LOG_RANGE_DAYS + 1) * 24 * 60 * 60 * 1000,
      ).toISOString()

      await expect(
        adminController.getActivityLog({ startDate, endDate, page: 1, limit: 10 }),
      ).rejects.toBeInstanceOf(BadRequestException)

      expect(integrationsServiceMock.findActivityLog).not.toHaveBeenCalled()
    })

    it('leaves the range unbounded when integrationId is given without dates', async () => {
      const integrationId = '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e'
      const page = { total: 0, page: 1, limit: 10, data: [] }
      integrationsServiceMock.findActivityLog.mockResolvedValue(page)

      await adminController.getActivityLog({ integrationId, page: 1, limit: 10 })

      expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith({
        startDate: undefined,
        endDate: undefined,
        page: 1,
        limit: 10,
        practices: undefined,
        organizations: undefined,
        providers: undefined,
        actions: undefined,
        actorTypes: undefined,
        actor: undefined,
        integrationId,
        result: undefined,
      })
    })

    it('accepts a range wider than MAX_ACTIVITY_LOG_RANGE_DAYS when integrationId is given', async () => {
      const integrationId = '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e'
      const startDate = '2025-12-01T00:00:00.000Z'
      const endDate = '2026-12-01T00:00:00.000Z'
      const page = { total: 0, page: 1, limit: 10, data: [] }
      integrationsServiceMock.findActivityLog.mockResolvedValue(page)

      await expect(
        adminController.getActivityLog({ integrationId, startDate, endDate, page: 1, limit: 10 }),
      ).resolves.toBe(page)

      expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith(
        expect.objectContaining({ startDate: new Date(startDate), endDate: new Date(endDate) }),
      )
    })

    it.each([
      [
        'startDate after endDate',
        { startDate: '2026-12-02T00:00:00.000Z', endDate: '2026-12-01T00:00:00.000Z' },
      ],
      ['an invalid startDate', { startDate: 'not-a-date' }],
      ['an invalid endDate', { endDate: 'not-a-date' }],
    ])('rejects %s even with integrationId', async (_label, dates) => {
      await expect(
        adminController.getActivityLog({
          ...dates,
          integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
          page: 1,
          limit: 10,
        }),
      ).rejects.toBeInstanceOf(BadRequestException)

      expect(integrationsServiceMock.findActivityLog).not.toHaveBeenCalled()
    })
  })

  describe('ActivityLogQueryDto validation', () => {
    const validationPipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
    const metadata: ArgumentMetadata = { type: 'query', metatype: ActivityLogQueryDto }

    it('defaults the page and limit, and leaves the filters unset', async () => {
      const query = await validationPipe.transform({}, metadata)

      expect(query).toBeInstanceOf(ActivityLogQueryDto)
      expect(query).toMatchObject({ page: 1, limit: PAGINATION_PAGE_LIMIT })
      expect(query.practices).toBeUndefined()
      expect(query.organizations).toBeUndefined()
      expect(query.providers).toBeUndefined()
      expect(query.actions).toBeUndefined()
      expect(query.actorTypes).toBeUndefined()
      expect(query.actor).toBeUndefined()
      expect(query.integrationId).toBeUndefined()
      expect(query.result).toBeUndefined()
    })

    it('accepts comma-separated and repeated values, trimming and dropping blanks', async () => {
      const query = await validationPipe.transform(
        {
          practices: 'practice-1, practice-2 ,,',
          organizations: ['org-1', ' org-2 '],
          providers: 'idexx',
          actions: 'create,update',
          actorTypes: 'admin,organization',
          actor: '  jane  ',
          integrationId: ' 0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e ',
          result: 'error',
        },
        metadata,
      )

      expect(query).toMatchObject({
        practices: ['practice-1', 'practice-2'],
        organizations: ['org-1', 'org-2'],
        providers: ['idexx'],
        actions: [IntegrationLogAction.CREATE, IntegrationLogAction.UPDATE],
        actorTypes: [IntegrationActorType.ADMIN, IntegrationActorType.ORGANIZATION],
        actor: 'jane',
        integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
        result: ActivityLogResult.ERROR,
      })
    })

    it('treats blank values as absent', async () => {
      const query = await validationPipe.transform(
        { actor: '   ', integrationId: '', practices: '', result: ' ' },
        metadata,
      )

      expect(query.actor).toBeUndefined()
      expect(query.integrationId).toBeUndefined()
      expect(query.practices).toBeUndefined()
      expect(query.result).toBeUndefined()
    })

    it('accepts limit up to MAX_ACTIVITY_LOG_PAGE_LIMIT', async () => {
      await expect(
        validationPipe.transform({ limit: String(MAX_ACTIVITY_LOG_PAGE_LIMIT) }, metadata),
      ).resolves.toMatchObject({ limit: MAX_ACTIVITY_LOG_PAGE_LIMIT })
    })

    it.each([
      ['a limit above the cap', { limit: String(MAX_ACTIVITY_LOG_PAGE_LIMIT + 1) }],
      ['a non-numeric limit', { limit: 'ten' }],
      ['an unknown action', { actions: 'start,nope' }],
      ['an unknown actor type', { actorTypes: 'robot' }],
      ['an unknown result', { result: 'partial' }],
      ['a non-UUID integrationId', { integrationId: 'not-a-uuid' }],
      ['a non-string actor', { actor: ['a', 'b'] }],
    ])('rejects %s with BadRequestException', async (_label, value) => {
      await expect(validationPipe.transform(value, metadata)).rejects.toBeInstanceOf(BadRequestException)
    })

    it.each([
      ['cache-busting blanks', { limit: '', page: '' }, 10, 1],
      ['whitespace', { limit: '  ', page: '  ' }, 10, 1],
      ['explicit values', { limit: '25', page: '3' }, 25, 3],
      ['numbers', { limit: 25, page: 3 }, 25, 3],
    ])('reads %s as the expected limit and page', async (_label, value, limit, page) => {
      await expect(validationPipe.transform(value, metadata)).resolves.toMatchObject({ limit, page })
    })

    it('accepts a limit of 100 and rejects 101, the cap', async () => {
      await expect(
        validationPipe.transform({ limit: '100' }, metadata),
      ).resolves.toMatchObject({ limit: 100 })
      await expect(
        validationPipe.transform({ limit: '101' }, metadata),
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    it.each([
      ['a fractional limit', { limit: '10.5' }],
      ['a zero limit', { limit: '0' }],
      ['a zero page', { page: '0' }],
      ['a repeated limit', { limit: ['1', '2'] }],
      ['a boolean limit', { limit: true }],
    ])('rejects %s with BadRequestException', async (_label, value) => {
      await expect(validationPipe.transform(value, metadata)).rejects.toBeInstanceOf(BadRequestException)
    })

    it('splits each repeated entry on its commas', async () => {
      await expect(
        validationPipe.transform({ actions: ['create,update', 'delete'] }, metadata),
      ).resolves.toMatchObject({
        actions: [
          IntegrationLogAction.CREATE,
          IntegrationLogAction.UPDATE,
          IntegrationLogAction.DELETE,
        ],
      })
    })

    it('rejects a non-string entry in a repeated filter instead of dropping it', async () => {
      await expect(
        validationPipe.transform({ practices: ['a', 123 as any] }, metadata),
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('getPractices() (#435)', () => {
    const queryBuilderMock = (): any => {
      const builder: any = {}
      const chainable = ['leftJoinAndSelect', 'where', 'andWhere', 'withDeleted', 'orderBy', 'skip', 'take']
      for (const method of chainable) {
        builder[method] = jest.fn(() => builder)
      }
      builder.getManyAndCount = jest.fn().mockResolvedValue([[], 0])
      return builder
    }
    let builder: any

    const practiceOf = (deletedAt: Date | null): Practice => {
      const organization = Object.assign(new Organization(), {
        id: 'org-1',
        name: 'Org One',
        ownerId: 'owner-1',
        testKey: 'test-key',
        prodKey: 'prod-key',
      })
      return Object.assign(new Practice(), {
        id: 'practice-1',
        name: 'Practice One',
        organizationId: 'org-1',
        organization,
        deletedAt,
      })
    }

    beforeEach(() => {
      builder = queryBuilderMock()
      ;(adminController as any).practicesRepository = { createQueryBuilder: jest.fn(() => builder) }
    })

    it('returns only practices with a RUNNING, non-deleted integration by default', async () => {
      await adminController.getPractices({ page: 1, limit: PAGINATION_PAGE_LIMIT })

      expect(builder.leftJoinAndSelect.mock.calls).toEqual([
        ['practice.organization', 'organization'],
        ['practice.integrations', 'integrations'],
        ['integrations.providerConfiguration', 'providerConfiguration'],
      ])
      expect(builder.where).toHaveBeenCalledWith('practice.deletedAt IS NULL')
      expect(builder.andWhere.mock.calls).toEqual([
        ['integrations.deletedAt IS NULL'],
        ['integrations.status = :status', { status: IntegrationStatus.RUNNING }],
      ])
      expect(builder.withDeleted).not.toHaveBeenCalled()
    })

    it('returns stopped, deleted and new practices with includeInactive, without joining the integrations', async () => {
      await adminController.getPractices({ includeInactive: true, page: 1, limit: 10 })

      expect(builder.withDeleted).toHaveBeenCalledTimes(1)
      expect(builder.leftJoinAndSelect.mock.calls).toEqual([['practice.organization', 'organization']])
      expect(builder.where).not.toHaveBeenCalled()
      expect(builder.andWhere).not.toHaveBeenCalled()
    })

    it('filters by ids and search, newest first, a page at a time, with includeInactive too', async () => {
      await adminController.getPractices({
        includeInactive: true,
        ids: ['practice-1', 'practice-2'],
        search: 'Vet',
        page: 3,
        limit: 5,
      })

      expect(builder.andWhere.mock.calls).toEqual([
        ['practice.id IN (:...ids)', { ids: ['practice-1', 'practice-2'] }],
        ['practice.name LIKE :search', { search: '%Vet%' }],
      ])
      expect(builder.orderBy).toHaveBeenCalledWith('practice.createdAt', 'DESC')
      expect(builder.skip).toHaveBeenCalledWith(10)
      expect(builder.take).toHaveBeenCalledWith(5)
      expect(builder.getManyAndCount).toHaveBeenCalledTimes(1)
    })

    it('exposes deletedAt and strips excluded fields with includeInactive', async () => {
      const deletedAt = new Date('2026-11-30T00:00:00.000Z')
      builder.getManyAndCount.mockResolvedValue([[practiceOf(deletedAt), practiceOf(null)], 2])

      const result = await adminController.getPractices({ includeInactive: true, page: 1, limit: 10 })

      const [deleted, active] = result.data as any[]
      expect(deleted.deletedAt).toEqual(deletedAt)
      expect(active.deletedAt).toBeNull()
      for (const practice of [deleted, active]) {
        expect(practice).not.toHaveProperty('organizationId')
        expect(practice.organization).not.toHaveProperty('ownerId')
        expect(practice.organization).not.toHaveProperty('testKey')
        expect(practice.organization).not.toHaveProperty('prodKey')
      }
    })
  })

  describe('AdminPracticesQueryDto validation', () => {
    const validationPipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })
    const metadata: ArgumentMetadata = { type: 'query', metatype: AdminPracticesQueryDto }

    it('leaves includeInactive unset when it is absent or blank', async () => {
      const absent = await validationPipe.transform({}, metadata)

      expect(absent.includeInactive).toBeUndefined()
      expect(absent).toMatchObject({ page: 1, limit: PAGINATION_PAGE_LIMIT })

      const blank = await validationPipe.transform({ includeInactive: '' }, metadata)
      expect(blank.includeInactive).toBeUndefined()
    })

    it.each([
      ['true', true],
      ['false', false],
    ])('reads the raw string %s as %s', async (raw, expected) => {
      await expect(validationPipe.transform({ includeInactive: raw }, metadata)).resolves.toMatchObject({
        includeInactive: expected,
      })
    })

    it('rejects a value that is not a boolean instead of reading it as true', async () => {
      await expect(
        validationPipe.transform({ includeInactive: 'bogus' }, metadata),
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('the activity log over HTTP (#435)', () => {
    const integrationsServiceMock = { findActivityLog: jest.fn() }
    const page = { total: 1, page: 1, limit: 25, data: [] }

    const providers = (): any[] => [
      {
        provide: ConfigService,
        useValue: new ConfigService({ admin: { authStrategy: 'jwt' }, JWT_SECRET_KEY: 'test-secret' }),
      },
      { provide: OrganizationsService, useValue: {} },
      { provide: ProviderConfigurationsService, useValue: {} },
      { provide: EventsService, useValue: { stats: jest.fn() } },
      { provide: EventSubscriptionService, useValue: {} },
      { provide: IntegrationsService, useValue: integrationsServiceMock },
      { provide: getRepositoryToken(Integration), useValue: {} },
      { provide: getRepositoryToken(Ref), useValue: {} },
      { provide: getRepositoryToken(ProviderRef), useValue: {} },
      { provide: getRepositoryToken(ProviderConfiguration), useValue: {} },
      { provide: getRepositoryToken(Practice), useValue: {} },
      { provide: RefsService, useValue: {} },
      { provide: ProvidersService, useValue: {} },
      { provide: ProviderRefService, useValue: {} },
      { provide: OrdersService, useValue: {} },
      { provide: InternalEventLoggingService, useValue: {} },
      { provide: ReportsService, useValue: {} },
      OidcAuthGuard,
      AdminJwtAuthGuard,
      OktaJwtAuthGuard,
      AdminJwtStrategy,
    ]

    const createApp = async (withAdminSession: boolean): Promise<NestFastifyApplication> => {
      const builder = Test.createTestingModule({
        controllers: [AdminController],
        providers: providers(),
      })
      if (withAdminSession) {
        builder.overrideGuard(AdminGuard).useValue({ canActivate: () => true })
      }
      const moduleRef = await builder.compile()
      const nestApp = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
      nestApp.useGlobalPipes(
        new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }),
      )
      await nestApp.init()
      await nestApp.getHttpAdapter().getInstance().ready()
      return nestApp
    }

    beforeEach(() => {
      integrationsServiceMock.findActivityLog.mockReset()
      integrationsServiceMock.findActivityLog.mockResolvedValue(page)
    })

    describe('without an admin session', () => {
      let app: NestFastifyApplication

      beforeAll(async () => {
        app = await createApp(false)
      })

      afterAll(async () => {
        await app.close()
      })

      it('answers 401 through the real AdminGuard', async () => {
        const response = await app.inject({ method: 'GET', url: '/admin/activity-log' })

        expect(response.statusCode).toBe(401)
        expect(integrationsServiceMock.findActivityLog).not.toHaveBeenCalled()
      })
    })

    describe('with an admin session', () => {
      let app: NestFastifyApplication

      beforeAll(async () => {
        app = await createApp(true)
      })

      afterAll(async () => {
        await app.close()
      })

      it('parses the repeated and comma-separated filters through the global ValidationPipe', async () => {
        const response = await app.inject({
          method: 'GET',
          url: '/admin/activity-log?actions=create,update&actorTypes=admin&result=error&limit=25',
        })

        expect(response.statusCode).toBe(200)
        expect(response.json()).toEqual(page)
        expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith({
          startDate: expect.any(Date),
          endDate: expect.any(Date),
          page: 1,
          limit: 25,
          practices: undefined,
          organizations: undefined,
          providers: undefined,
          actions: [IntegrationLogAction.CREATE, IntegrationLogAction.UPDATE],
          actorTypes: [IntegrationActorType.ADMIN],
          actor: undefined,
          integrationId: undefined,
          result: ActivityLogResult.ERROR,
        })
      })

      it('defaults to the last 7 days over HTTP', async () => {
        await app.inject({ method: 'GET', url: '/admin/activity-log' })

        const [filters] = integrationsServiceMock.findActivityLog.mock.calls[0]
        expect(filters.startDate).toBeInstanceOf(Date)
        expect(filters.endDate).toBeInstanceOf(Date)
        expect(filters.endDate.getTime() - filters.startDate.getTime())
          .toBe(7 * 24 * 60 * 60 * 1000)
      })

      it('accepts a literal 31-day range and rejects a 32-day one', async () => {
        const accepted = await app.inject({
          method: 'GET',
          url: '/admin/activity-log?startDate=2026-11-01T00:00:00.000Z&endDate=2026-12-02T00:00:00.000Z',
        })
        expect(accepted.statusCode).toBe(200)

        integrationsServiceMock.findActivityLog.mockClear()

        const rejected = await app.inject({
          method: 'GET',
          url: '/admin/activity-log?startDate=2026-11-01T00:00:00.000Z&endDate=2026-12-03T00:00:00.000Z',
        })
        expect(rejected.statusCode).toBe(400)
        expect(integrationsServiceMock.findActivityLog).not.toHaveBeenCalled()
      })

      it('leaves the range unbounded when integrationId is given without dates', async () => {
        const integrationId = '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e'
        const response = await app.inject({
          method: 'GET',
          url: `/admin/activity-log?integrationId=${integrationId}`,
        })

        expect(response.statusCode).toBe(200)
        expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith(
          expect.objectContaining({ startDate: undefined, endDate: undefined, integrationId }),
        )
      })

      it('accepts a range wider than 31 days with integrationId over HTTP', async () => {
        const integrationId = '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e'
        const response = await app.inject({
          method: 'GET',
          url: `/admin/activity-log?integrationId=${integrationId}&startDate=2025-12-01T00:00:00.000Z&endDate=2026-12-01T00:00:00.000Z`,
        })

        expect(response.statusCode).toBe(200)
        expect(integrationsServiceMock.findActivityLog).toHaveBeenCalledWith(
          expect.objectContaining({
            startDate: new Date('2025-12-01T00:00:00.000Z'),
            endDate: new Date('2026-12-01T00:00:00.000Z'),
            integrationId,
          }),
        )
      })

      it.each([
        ['startDate after endDate', '&startDate=2026-12-02T00:00:00.000Z&endDate=2026-12-01T00:00:00.000Z'],
        ['an invalid startDate', '&startDate=not-a-date'],
        ['an invalid endDate', '&endDate=not-a-date'],
      ])('answers 400 for %s with integrationId', async (_label, dates) => {
        const response = await app.inject({
          method: 'GET',
          url: `/admin/activity-log?integrationId=0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e${dates}`,
        })

        expect(response.statusCode).toBe(400)
        expect(integrationsServiceMock.findActivityLog).not.toHaveBeenCalled()
      })

      it.each([
        ['an unknown action', '?actions=create,nope'],
        ['a limit above the cap', '?limit=101'],
        ['a non-UUID integrationId', '?integrationId=not-a-uuid'],
      ])('answers 400 for %s', async (_label, query) => {
        const response = await app.inject({ method: 'GET', url: `/admin/activity-log${query}` })

        expect(response.statusCode).toBe(400)
        expect(integrationsServiceMock.findActivityLog).not.toHaveBeenCalled()
      })
    })
  })

  describe('getPractices() over HTTP (#435)', () => {
    const deletedAt = new Date('2026-11-30T00:00:00.000Z')
    const practiceOf = (practiceDeletedAt: Date | null): Practice => {
      const organization = Object.assign(new Organization(), {
        id: 'org-1',
        name: 'Org One',
        ownerId: 'owner-1',
        testKey: 'test-key',
        prodKey: 'prod-key',
      })
      return Object.assign(new Practice(), {
        id: 'practice-1',
        name: 'Practice One',
        organizationId: 'org-1',
        organization,
        deletedAt: practiceDeletedAt,
      })
    }
    const builderMock = (practices: Practice[]): any => {
      const builder: any = {}
      const chainable = ['leftJoinAndSelect', 'where', 'andWhere', 'withDeleted', 'orderBy', 'skip', 'take']
      for (const method of chainable) {
        builder[method] = jest.fn(() => builder)
      }
      builder.getManyAndCount = jest.fn().mockResolvedValue([practices, practices.length])
      return builder
    }
    let app: NestFastifyApplication
    let controller: AdminController
    let builder: any

    beforeAll(async () => {
      const moduleRef = await Test.createTestingModule({
        controllers: [AdminController],
        providers: [
          {
            provide: ConfigService,
            useValue: new ConfigService({ admin: { authStrategy: 'jwt' }, JWT_SECRET_KEY: 'test-secret' }),
          },
          { provide: OrganizationsService, useValue: {} },
          { provide: ProviderConfigurationsService, useValue: {} },
          { provide: EventsService, useValue: { stats: jest.fn() } },
          { provide: EventSubscriptionService, useValue: {} },
          { provide: IntegrationsService, useValue: {} },
          { provide: getRepositoryToken(Integration), useValue: {} },
          { provide: getRepositoryToken(Ref), useValue: {} },
          { provide: getRepositoryToken(ProviderRef), useValue: {} },
          { provide: getRepositoryToken(ProviderConfiguration), useValue: {} },
          { provide: getRepositoryToken(Practice), useValue: {} },
          { provide: RefsService, useValue: {} },
          { provide: ProvidersService, useValue: {} },
          { provide: ProviderRefService, useValue: {} },
          { provide: OrdersService, useValue: {} },
          { provide: InternalEventLoggingService, useValue: {} },
          { provide: ReportsService, useValue: {} },
          OidcAuthGuard,
          AdminJwtAuthGuard,
          OktaJwtAuthGuard,
          AdminJwtStrategy,
        ],
      })
        .overrideGuard(AdminGuard)
        .useValue({ canActivate: () => true })
        .compile()
      controller = moduleRef.get(AdminController)
      const nestApp = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter())
      nestApp.useGlobalPipes(
        new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } }),
      )
      nestApp.useGlobalInterceptors(new ClassSerializerInterceptor(nestApp.get(Reflector)))
      await nestApp.init()
      await nestApp.getHttpAdapter().getInstance().ready()
      app = nestApp
    })

    afterAll(async () => {
      await app.close()
    })

    beforeEach(() => {
      builder = builderMock([practiceOf(deletedAt), practiceOf(null)])
      ;(controller as any).practicesRepository = { createQueryBuilder: jest.fn(() => builder) }
    })

    it('serializes deletedAt with includeInactive and strips excluded fields', async () => {
      const response = await app.inject({ method: 'GET', url: '/admin/practices?includeInactive=true' })

      expect(response.statusCode).toBe(200)
      const [deleted, active] = response.json().data
      expect(deleted.deletedAt).toBe(deletedAt.toISOString())
      expect(active.deletedAt).toBeNull()
      for (const practice of [deleted, active]) {
        expect(practice).not.toHaveProperty('organizationId')
        expect(practice.organization).not.toHaveProperty('ownerId')
        expect(practice.organization).not.toHaveProperty('testKey')
        expect(practice.organization).not.toHaveProperty('prodKey')
      }
    })

    it('still omits deletedAt and excluded fields by default', async () => {
      const response = await app.inject({ method: 'GET', url: '/admin/practices' })

      expect(response.statusCode).toBe(200)
      const [practice] = response.json().data
      expect(practice).not.toHaveProperty('deletedAt')
      expect(practice).not.toHaveProperty('organizationId')
      expect(practice.organization).not.toHaveProperty('ownerId')
      expect(practice.organization).not.toHaveProperty('testKey')
      expect(practice.organization).not.toHaveProperty('prodKey')
    })
  })
})
