import {
  ActivityLogFilters,
  IntegrationsService,
  LOG_ACTOR_MAX_LENGTH,
  LOG_ERROR_MAX_LENGTH,
  ORGANIZATION_STARTABLE_STATUSES,
} from './integrations.service'
import { Test, TestingModule } from '@nestjs/testing'
import { ConfigService } from '@nestjs/config'
import { Integration } from './entities/integration.entity'
import { getRepositoryToken } from '@nestjs/typeorm'
import { Organization } from '../organizations/entities/organization.entity'
import { ProviderConfiguration } from '../providers/entities/provider-configuration.entity'
import { Provider } from '../providers/entities/provider.entity'
import { IntegrationStatus } from './constants/integration-status.enum'
import { BadGatewayException, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import { Observable, of } from 'rxjs'
import { Practice } from '../practices/entities/practice.entity'
import { IntegrationLogEntry } from './entities/integration-log-entry.entity'
import {
  IntegrationActorType,
  IntegrationLogAction,
  SYSTEM_ACTOR,
  adminActor,
  organizationActor,
} from './constants/integration-log.constants'
import { ActivityLogResult } from './interfaces/activity-log-entry.interface'

const organization = { id: 'org-1', name: 'Org One' } as Organization
const admin = adminActor('jane.doe')

describe('IntegrationsService', () => {
  let integrationsService: IntegrationsService

  const configServiceMock = {
    get: jest.fn((key) => {
      switch (key) {
        case 'secretKey':
          return 'AAABBBCCCDDDEEEFFFGGGHHHIIIJJJKK'
        default:
          return undefined
      }
    }),
  }
  const integrationRepositoryMock = {
    find: jest.fn(),
    findOne: jest.fn((obj) => obj),
    softDelete: jest.fn(),
    update: jest.fn(),
    create: jest.fn((obj) => {
      return {
        ...obj,
        status: IntegrationStatus.NEW,
      }
    }),
    save: jest.fn((obj) => obj),
  }
  const providerConfigurationRepositoryMock = {
    findOne: jest.fn((id) => {
      return {
        id,
        providerId: 'providerId',
        provider: {
          id: 'providerId',
        },
      }
    }),
  }
  const clientProxyMock = {
    send: jest.fn(),
    emit: jest.fn(),
  }
  const providersRepositoryMock = {
    findOne: jest.fn((id) => {
      return {
        id,
        options: [],
      }
    }),
  }
  const practiceRepositoryMock = {
    findOne: jest.fn(() => ({ id: 'practiceId', organizationId: 'org-1' })),
  }
  const integrationLogRepositoryMock = {
    insert: jest.fn(),
    findAndCount: jest.fn(),
    createQueryBuilder: jest.fn(),
  }

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IntegrationsService,
        {
          provide: ConfigService,
          useValue: configServiceMock,
        },
        {
          provide: getRepositoryToken(Integration),
          useValue: integrationRepositoryMock,
        },
        {
          provide: getRepositoryToken(ProviderConfiguration),
          useValue: providerConfigurationRepositoryMock,
        },
        {
          provide: getRepositoryToken(Provider),
          useValue: providersRepositoryMock,
        },
        {
          provide: getRepositoryToken(Practice),
          useValue: practiceRepositoryMock,
        },
        {
          provide: getRepositoryToken(IntegrationLogEntry),
          useValue: integrationLogRepositoryMock,
        },
        {
          provide: 'ACTIVEMQ',
          useValue: clientProxyMock,
        },
      ],
    }).compile()

    integrationsService = module.get<IntegrationsService>(IntegrationsService)
  })

  it('should be defined', () => {
    expect(integrationsService).toBeDefined()
  })

  describe('delete()', () => {
    const integrationA = {
      id: 'integrationA',
      providerConfiguration: {
        id: 'providerConfigurationA',
      },
    }
    const integrationB = {
      id: 'integrationB',
      deletedAt: new Date(),
      providerConfiguration: {
        id: 'providerConfigurationA',
      },
    }

    it('should delete an integration', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue(integrationA)
      await integrationsService.delete(organization, integrationA.id)
      expect(clientProxyMock.send).toHaveBeenCalled()
      expect(integrationRepositoryMock.softDelete).toHaveBeenCalledWith(integrationA.id)
      integrationRepositoryMock.softDelete.mockClear()
      clientProxyMock.send.mockClear()
    })

    it('should not delete a deleted integration', async () => {
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationB)
      await integrationsService.delete(organization, integrationA.id)
      expect(clientProxyMock.send).toHaveBeenCalledTimes(0)
      expect(integrationRepositoryMock.softDelete).toHaveBeenCalledTimes(0)
      integrationRepositoryMock.softDelete.mockClear()
      clientProxyMock.send.mockClear()
    })

    it('should return a 404 if the integration does not exist', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue(undefined)
      await expect(integrationsService.delete(organization, integrationA.id)).rejects.toThrowError()
    })
  })

  describe('create()', () => {
    it('should create an integration in NEW state and do not start it', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue({ undefined })
      const integration = await integrationsService.create(organization, {
        practiceId: 'practiceId',
        providerConfigurationId: 'providerConfigurationId',
        integrationOptions: {},
      })
      expect(integration.status).toBe(IntegrationStatus.NEW)
    })

    it('rejects a practice or provider configuration owned by another organization', async () => {
      ;(practiceRepositoryMock.findOne as jest.Mock).mockResolvedValueOnce(null)
      integrationRepositoryMock.save.mockClear()

      await expect(
        integrationsService.create(organization, {
          practiceId: 'someone-elses-practice',
          providerConfigurationId: 'providerConfigurationId',
          integrationOptions: {},
        }),
      ).rejects.toThrow(NotFoundException)
      expect(integrationRepositoryMock.save).not.toHaveBeenCalled()
    })

    it('should reject integration options with leading or trailing whitespace', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue({
        id: 'providerConfigurationId',
        providerId: 'providerId',
        provider: { id: 'providerId' },
      })
      ;(providersRepositoryMock.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'providerId',
        options: [
          {
            name: 'apiKey',
            type: 'string',
            required: true,
            providerOptionType: 'integration',
          },
        ],
      })

      await expect(
        integrationsService.create(organization, {
          practiceId: 'practiceId',
          providerConfigurationId: 'providerConfigurationId',
          integrationOptions: { apiKey: ' secret ' },
        }),
      ).rejects.toThrow(BadRequestException)
    })

    it('records a create by the organization, without its options (#435)', async () => {
      integrationLogRepositoryMock.insert.mockClear()
      integrationRepositoryMock.save.mockImplementationOnce((obj) => ({ ...obj, id: 'integration-id' }))

      const integration = await integrationsService.create(organization, {
        practiceId: 'practiceId',
        providerConfigurationId: 'providerConfigurationId',
        integrationOptions: { username: 'clinic', password: 'secret' },
      })

      expect(integration.status).toBe(IntegrationStatus.NEW)
      expect(integrationLogRepositoryMock.insert).toHaveBeenCalledWith({
        integrationId: 'integration-id',
        action: IntegrationLogAction.CREATE,
        actorType: IntegrationActorType.ORGANIZATION,
        actor: 'Org One',
        error: null,
      })
      expect(JSON.stringify(integrationLogRepositoryMock.insert.mock.calls)).not.toContain('secret')
    })

    it('does not fail the create when its entry cannot be written', async () => {
      integrationRepositoryMock.save.mockImplementationOnce((obj) => ({ ...obj, id: 'integration-id' }))
      integrationLogRepositoryMock.insert.mockRejectedValueOnce(new Error('table missing'))

      const integration = await integrationsService.create(organization, {
        practiceId: 'practiceId',
        providerConfigurationId: 'providerConfigurationId',
        integrationOptions: {},
      })

      expect(integration.status).toBe(IntegrationStatus.NEW)
      expect(integrationRepositoryMock.save).toHaveBeenCalled()
    })

    it('records nothing when the validation or the save fails', async () => {
      integrationLogRepositoryMock.insert.mockClear()
      integrationRepositoryMock.save.mockClear()
      ;(providersRepositoryMock.findOne as jest.Mock).mockResolvedValueOnce({
        id: 'providerId',
        options: [
          { name: 'apiKey', type: 'string', required: true, providerOptionType: 'integration' },
        ],
      })

      await expect(
        integrationsService.create(organization, {
          practiceId: 'practiceId',
          providerConfigurationId: 'providerConfigurationId',
          integrationOptions: {},
        }),
      ).rejects.toThrow(BadRequestException)
      expect(integrationRepositoryMock.save).not.toHaveBeenCalled()
      expect(integrationLogRepositoryMock.insert).not.toHaveBeenCalled()

      integrationRepositoryMock.save.mockRejectedValueOnce(new Error('duplicate entry'))

      await expect(
        integrationsService.create(organization, {
          practiceId: 'practiceId',
          providerConfigurationId: 'providerConfigurationId',
          integrationOptions: {},
        }),
      ).rejects.toThrow('duplicate entry')
      expect(integrationLogRepositoryMock.insert).not.toHaveBeenCalled()
    })
  })

  describe('update()', () => {
    const baseIntegration = {
      id: 'integration-id',
      practiceId: 'practice-id',
      providerConfigurationId: 'provider-configuration-id',
      providerConfiguration: {
        id: 'provider-configuration-id',
        providerId: 'idexx',
        configurationOptions: {},
      },
      integrationOptions: {},
    }

    beforeEach(() => {
      integrationRepositoryMock.update.mockClear()
      clientProxyMock.emit.mockClear()
    })

    it('rejects an integration owned by another organization', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue(undefined)

      await expect(
        integrationsService.update(
          organization,
          baseIntegration.id,
          { integrationOptions: { username: 'user', password: 'pass' } },
          organizationActor(organization),
        ),
      ).rejects.toThrow(NotFoundException)
      expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
    })

    it('should not update jobs when integration is NEW', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue({
        ...baseIntegration,
        status: IntegrationStatus.NEW,
      })

      await integrationsService.update(
        organization,
        baseIntegration.id,
        { integrationOptions: { username: 'user', password: 'pass' } },
        organizationActor(organization),
      )

      expect(clientProxyMock.emit).not.toHaveBeenCalled()
    })

    it('should not update jobs when integration is STOPPED', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue({
        ...baseIntegration,
        status: IntegrationStatus.STOPPED,
      })

      await integrationsService.update(
        organization,
        baseIntegration.id,
        { integrationOptions: { username: 'user', password: 'pass' } },
        organizationActor(organization),
      )

      expect(clientProxyMock.emit).not.toHaveBeenCalled()
    })

    it('should update jobs when integration is RUNNING', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue({
        ...baseIntegration,
        status: IntegrationStatus.RUNNING,
      })

      await integrationsService.update(
        organization,
        baseIntegration.id,
        { integrationOptions: { username: 'user', password: 'pass' } },
        organizationActor(organization),
      )

      expect(clientProxyMock.emit).toHaveBeenCalledTimes(1)
    })

    describe('logging the update (#435)', () => {
      beforeEach(() => {
        integrationLogRepositoryMock.insert.mockClear()
      })

      it.each([
        ['the organization', organizationActor(organization), IntegrationActorType.ORGANIZATION, 'Org One'],
        ['the admin', admin, IntegrationActorType.ADMIN, 'jane.doe'],
      ])('records an update by %s', async (_label, actor, actorType, name) => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.STOPPED,
        })

        await integrationsService.update(
          organization,
          baseIntegration.id,
          { integrationOptions: { username: 'user' } },
          actor,
        )

        expect(integrationLogRepositoryMock.insert).toHaveBeenCalledWith({
          integrationId: 'integration-id',
          action: IntegrationLogAction.UPDATE,
          actorType,
          actor: name,
          error: null,
        })
      })

      it('records the error of a failed jobs update and rethrows it', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.RUNNING,
        })
        clientProxyMock.emit.mockImplementationOnce(() => {
          throw new Error('engine unreachable')
        })

        await expect(
          integrationsService.update(
            organization,
            baseIntegration.id,
            { integrationOptions: { username: 'user' } },
            admin,
          ),
        ).rejects.toThrow('engine unreachable')

        expect(integrationLogRepositoryMock.insert).toHaveBeenCalledWith({
          integrationId: 'integration-id',
          action: IntegrationLogAction.UPDATE,
          actorType: IntegrationActorType.ADMIN,
          actor: 'jane.doe',
          error: 'engine unreachable',
        })
      })

      it('resolves without waiting for a never-ending broker emit on jobs update', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.RUNNING,
        })
        clientProxyMock.emit.mockReturnValueOnce(new Observable(() => {}))

        await expect(
          integrationsService.update(
            organization,
            baseIntegration.id,
            { integrationOptions: { username: 'user' } },
            admin,
          ),
        ).resolves.toBeDefined()

        expect(clientProxyMock.emit).toHaveBeenCalledTimes(1)
        expect(integrationLogRepositoryMock.insert).toHaveBeenCalledWith({
          integrationId: 'integration-id',
          action: IntegrationLogAction.UPDATE,
          actorType: IntegrationActorType.ADMIN,
          actor: 'jane.doe',
          error: null,
        })
      })

      it('records a successful jobs update of a RUNNING integration with no error', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.RUNNING,
        })
        clientProxyMock.emit.mockReturnValueOnce(of(undefined))

        await integrationsService.update(
          organization,
          baseIntegration.id,
          { integrationOptions: { username: 'user' } },
          admin,
        )

        expect(clientProxyMock.emit).toHaveBeenCalledTimes(1)
        expect(integrationLogRepositoryMock.insert).toHaveBeenCalledWith({
          integrationId: 'integration-id',
          action: IntegrationLogAction.UPDATE,
          actorType: IntegrationActorType.ADMIN,
          actor: 'jane.doe',
          error: null,
        })
      })

      it('succeeds when its entry cannot be written', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.STOPPED,
        })
        integrationLogRepositoryMock.insert.mockRejectedValueOnce(new Error('table missing'))

        await expect(
          integrationsService.update(
            organization,
            baseIntegration.id,
            { integrationOptions: { username: 'user' } },
            admin,
          ),
        ).resolves.toEqual(expect.objectContaining({ id: 'integration-id' }))
        expect(integrationRepositoryMock.update).toHaveBeenCalled()
      })

      it('records nothing when validation fails', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.STOPPED,
        })
        ;(providersRepositoryMock.findOne as jest.Mock).mockResolvedValueOnce({
          id: 'providerId',
          options: [
            {
              name: 'apiKey',
              type: 'string',
              required: true,
              providerOptionType: 'integration',
            },
          ],
        })

        await expect(
          integrationsService.update(
            organization,
            baseIntegration.id,
            { integrationOptions: {} },
            admin,
          ),
        ).rejects.toThrow(BadRequestException)

        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
        expect(integrationLogRepositoryMock.insert).not.toHaveBeenCalled()
      })

      it('never writes the integration options to the log', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue({
          ...baseIntegration,
          status: IntegrationStatus.STOPPED,
        })

        await integrationsService.update(
          organization,
          baseIntegration.id,
          { integrationOptions: { username: 'user', password: 'secret' } },
          admin,
        )

        expect(JSON.stringify(integrationLogRepositoryMock.insert.mock.calls)).not.toContain('secret')
      })
    })
  })

  describe('restart()', () => {
    const runningIntegration = {
      id: 'integration-id',
      status: IntegrationStatus.RUNNING,
      providerConfiguration: {
        id: 'provider-configuration-id',
        providerId: 'idexx',
        configurationOptions: {},
      },
      integrationOptions: {},
    } as any

    const resolves = (): any => ({ toPromise: async () => ({}) })
    const rejects = (): any => ({
      toPromise: async () => {
        throw new Error('engine unreachable')
      },
    })

    beforeEach(() => {
      integrationRepositoryMock.update.mockClear()
      clientProxyMock.send.mockReset()
    })

    it('should stop and start a RUNNING integration', async () => {
      clientProxyMock.send.mockImplementation(resolves)

      const response = await integrationsService.restart({ ...runningIntegration }, admin)

      expect(response).toBeUndefined()
      expect(clientProxyMock.send).toHaveBeenCalledTimes(2)
      expect(integrationRepositoryMock.update).toHaveBeenLastCalledWith('integration-id', {
        status: IntegrationStatus.RUNNING,
      })
    })

    it('should not start an integration that was not RUNNING', async () => {
      clientProxyMock.send.mockImplementation(resolves)

      const response = await integrationsService.restart({
        ...runningIntegration,
        status: IntegrationStatus.STOPPED,
      }, admin)

      expect(response).toBeUndefined()
      expect(clientProxyMock.send).toHaveBeenCalledTimes(1)
    })

    it('should restore the previous status when starting fails, so a re-run retries it', async () => {
      clientProxyMock.send.mockImplementationOnce(resolves).mockImplementationOnce(rejects)

      const response = await integrationsService.restart({ ...runningIntegration }, admin)

      expect(response?.message).toContain('Error starting integration')
      // doStop() persisted STOPPED, the failed start must not leave it there
      expect(integrationRepositoryMock.update).toHaveBeenNthCalledWith(1, 'integration-id', {
        status: IntegrationStatus.STOPPED,
      })
      expect(integrationRepositoryMock.update).toHaveBeenLastCalledWith('integration-id', {
        status: IntegrationStatus.RUNNING,
      })
    })

    it('should return the stop error without starting', async () => {
      clientProxyMock.send.mockImplementation(rejects)

      const response = await integrationsService.restart({ ...runningIntegration }, admin)

      expect(response?.message).toContain('Error stopping integration')
      expect(clientProxyMock.send).toHaveBeenCalledTimes(1)
    })
  })

  describe('restartById()', () => {
    const runningIntegration = {
      id: 'integration-id',
      status: IntegrationStatus.RUNNING,
      providerConfiguration: {
        id: 'provider-configuration-id',
        providerId: 'idexx',
        configurationOptions: {},
      },
      integrationOptions: {},
    } as any

    beforeEach(() => {
      clientProxyMock.send.mockReset()
    })

    it('rejects an integration owned by another organization', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue(undefined)

      await expect(integrationsService.restartById(organization, 'integration-id')).rejects.toThrow(
        NotFoundException,
      )
      expect(clientProxyMock.send).not.toHaveBeenCalled()
    })

    it('restarts an integration owned by the organization', async () => {
      integrationRepositoryMock.findOne.mockResolvedValue({ ...runningIntegration })
      clientProxyMock.send.mockImplementation(() => ({ toPromise: async () => ({}) }))

      const response = await integrationsService.restartById(organization, 'integration-id')

      expect(response).toBeUndefined()
      expect(clientProxyMock.send).toHaveBeenCalledTimes(2)
    })
  })

  describe('startById() and stopById()', () => {
    const integrationIn = (status: IntegrationStatus): any => ({
      id: 'integration-id',
      status,
      providerConfiguration: {
        id: 'provider-configuration-id',
        providerId: 'idexx',
        configurationOptions: { url: 'https://idexx.example' },
      },
      integrationOptions: { username: 'clinic' },
    })
    const resolves = (): any => ({ toPromise: async () => ({}) })
    const rejects = (): any => ({
      toPromise: async () => {
        throw new Error('engine unreachable')
      },
    })
    const ownedLookup = {
      where: {
        id: 'integration-id',
        providerConfiguration: { organizationId: 'org-1' },
      },
      relations: ['practice', 'providerConfiguration'],
    }

    beforeEach(() => {
      integrationRepositoryMock.findOne.mockReset()
      integrationRepositoryMock.update.mockClear()
      clientProxyMock.send.mockReset()
      clientProxyMock.send.mockImplementation(resolves)
    })

    describe('startById()', () => {
      it.each([IntegrationStatus.NEW, IntegrationStatus.STOPPED])(
        'starts a %s integration: the engine gets the create message, and the status becomes RUNNING',
        async (status) => {
          integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(status))

          const answer = await integrationsService.startById(organization, 'integration-id')

          expect(answer).toEqual({ ok: 'Integration started' })
          expect(clientProxyMock.send).toHaveBeenCalledTimes(1)
          expect(clientProxyMock.send).toHaveBeenCalledWith(
            'idexx/integration/create',
            expect.objectContaining({
              data: expect.objectContaining({
                integrationId: 'integration-id',
                integrationOptions: { username: 'clinic' },
                providerConfiguration: { url: 'https://idexx.example' },
              }),
            }),
          )
          expect(integrationRepositoryMock.update).toHaveBeenCalledWith('integration-id', {
            status: IntegrationStatus.RUNNING,
          })
        },
      )

      it("looks the integration up within the caller's organization", async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.STOPPED))

        await integrationsService.startById(organization, 'integration-id')

        expect(integrationRepositoryMock.findOne).toHaveBeenCalledWith(ownedLookup)
      })

      it('refuses an integration owned by another organization, and changes nothing', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(undefined)

        await expect(integrationsService.startById(organization, 'integration-id')).rejects.toThrow(
          NotFoundException,
        )
        expect(clientProxyMock.send).not.toHaveBeenCalled()
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })

      it('answers a RUNNING integration without asking the engine', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.RUNNING))

        const answer = await integrationsService.startById(organization, 'integration-id')

        expect(answer).toEqual({ ok: 'Integration is already running' })
        expect(clientProxyMock.send).not.toHaveBeenCalled()
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })

      it.each([IntegrationStatus.READY, IntegrationStatus.ERROR])(
        'refuses a %s integration with a 409, outside the statuses an organization may start from',
        async (status) => {
          integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(status))

          await expect(integrationsService.startById(organization, 'integration-id')).rejects.toThrow(
            new ConflictException(
              `Integration integration-id is ${status} and cannot be started with an organization key`,
            ),
          )
          expect(clientProxyMock.send).not.toHaveBeenCalled()
          expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
        },
      )

      it('answers an engine failure with a 502 and leaves the status as it was', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.STOPPED))
        clientProxyMock.send.mockImplementation(rejects)

        await expect(integrationsService.startById(organization, 'integration-id')).rejects.toThrow(
          new BadGatewayException('Error starting integration integration-id'),
        )
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })
    })

    describe('stopById()', () => {
      it('stops a RUNNING integration: the engine gets the remove message, and the status becomes STOPPED', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.RUNNING))

        const answer = await integrationsService.stopById(organization, 'integration-id')

        expect(answer).toEqual({ ok: 'Integration stopped' })
        expect(clientProxyMock.send).toHaveBeenCalledTimes(1)
        expect(clientProxyMock.send).toHaveBeenCalledWith(
          'idexx/integration/remove',
          expect.objectContaining({
            data: expect.objectContaining({ integrationId: 'integration-id' }),
          }),
        )
        expect(integrationRepositoryMock.update).toHaveBeenCalledWith('integration-id', {
          status: IntegrationStatus.STOPPED,
        })
      })

      it("looks the integration up within the caller's organization", async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.RUNNING))

        await integrationsService.stopById(organization, 'integration-id')

        expect(integrationRepositoryMock.findOne).toHaveBeenCalledWith(ownedLookup)
      })

      it('refuses an integration owned by another organization, and changes nothing', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(undefined)

        await expect(integrationsService.stopById(organization, 'integration-id')).rejects.toThrow(
          NotFoundException,
        )
        expect(clientProxyMock.send).not.toHaveBeenCalled()
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })

      it('answers a STOPPED integration without asking the engine', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.STOPPED))

        const answer = await integrationsService.stopById(organization, 'integration-id')

        expect(answer).toEqual({ ok: 'Integration is already stopped' })
        expect(clientProxyMock.send).not.toHaveBeenCalled()
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })

      it('leaves a NEW integration NEW, without asking the engine', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.NEW))

        const answer = await integrationsService.stopById(organization, 'integration-id')

        expect(answer).toEqual({ ok: 'Integration has not been started' })
        expect(clientProxyMock.send).not.toHaveBeenCalled()
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })

      it('answers an engine failure with a 502 and leaves the status as it was', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.RUNNING))
        clientProxyMock.send.mockImplementation(rejects)

        await expect(integrationsService.stopById(organization, 'integration-id')).rejects.toThrow(
          new BadGatewayException('Error stopping integration integration-id'),
        )
        expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
      })

      it.each([IntegrationStatus.READY, IntegrationStatus.ERROR])(
        'stops a %s integration, as the admin stop does',
        async (status) => {
          integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(status))

          const answer = await integrationsService.stopById(organization, 'integration-id')

          expect(answer).toEqual({ ok: 'Integration stopped' })
          expect(clientProxyMock.send).toHaveBeenCalledWith('idexx/integration/remove', expect.anything())
          expect(integrationRepositoryMock.update).toHaveBeenCalledWith('integration-id', {
            status: IntegrationStatus.STOPPED,
          })
        },
      )
    })

    /* An organization may start a NEW integration. Limiting start to integrations that have run before stays one
     * change: taking NEW out of ORGANIZATION_STARTABLE_STATUSES. Restart has to follow it, or a restart would stop
     * the NEW integration, leave it STOPPED, and let start take it. */
    describe('the NEW rule is one list', () => {
      it('while NEW is in it, a restart of a NEW integration stops it, as it always has', async () => {
        integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.NEW))

        await expect(integrationsService.restartById(organization, 'integration-id')).resolves.toBeUndefined()
        expect(clientProxyMock.send).toHaveBeenCalledWith('idexx/integration/remove', expect.anything())
        expect(integrationRepositoryMock.update).toHaveBeenCalledWith('integration-id', {
          status: IntegrationStatus.STOPPED,
        })
      })

      it('taken out of it, NEW can neither be started nor restarted, and nothing is sent', async () => {
        const list = ORGANIZATION_STARTABLE_STATUSES as string[]
        list.splice(list.indexOf(IntegrationStatus.NEW), 1)
        try {
          integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.NEW))

          await expect(integrationsService.startById(organization, 'integration-id')).rejects.toThrow(
            new ConflictException(
              'Integration integration-id is NEW and cannot be started with an organization key',
            ),
          )
          await expect(integrationsService.restartById(organization, 'integration-id')).rejects.toThrow(
            new ConflictException(
              'Integration integration-id is NEW and cannot be restarted with an organization key',
            ),
          )
          expect(clientProxyMock.send).not.toHaveBeenCalled()
          expect(integrationRepositoryMock.update).not.toHaveBeenCalled()

          integrationRepositoryMock.findOne.mockResolvedValue(integrationIn(IntegrationStatus.STOPPED))
          await expect(integrationsService.startById(organization, 'integration-id')).resolves.toEqual({
            ok: 'Integration started',
          })
        } finally {
          list.unshift(IntegrationStatus.NEW)
        }
      })
    })
  })

  describe('the integration log (#306)', () => {
    const integrationIn = (status: IntegrationStatus): any => ({
      id: 'integration-id',
      status,
      providerConfiguration: {
        id: 'provider-configuration-id',
        providerId: 'idexx',
        configurationOptions: {},
      },
      integrationOptions: {},
    })
    const resolves = (): any => ({ toPromise: async () => ({}) })
    const rejects = (message: string) => (): any => ({
      toPromise: async () => {
        throw new Error(message)
      },
    })
    const entry = (action: IntegrationLogAction, actorType: IntegrationActorType, actor: string, error: string | null = null): any => ({
      integrationId: 'integration-id',
      action,
      actorType,
      actor,
      error,
    })
    const entries = (): any[] => integrationLogRepositoryMock.insert.mock.calls.map(([row]) => row)

    beforeEach(() => {
      integrationRepositoryMock.findOne.mockReset()
      integrationRepositoryMock.update.mockClear()
      integrationRepositoryMock.find.mockReset()
      integrationLogRepositoryMock.insert.mockReset()
      integrationLogRepositoryMock.findAndCount.mockReset()
      clientProxyMock.send.mockReset()
      clientProxyMock.send.mockImplementation(resolves)
    })

    it('records a start and a stop with their actor', async () => {
      await integrationsService.start(integrationIn(IntegrationStatus.STOPPED), admin)
      await integrationsService.stop(integrationIn(IntegrationStatus.RUNNING), admin)

      expect(entries()).toEqual([
        entry(IntegrationLogAction.START, IntegrationActorType.ADMIN, 'jane.doe'),
        entry(IntegrationLogAction.STOP, IntegrationActorType.ADMIN, 'jane.doe'),
      ])
    })

    it("records a failed start with the engine's reason, and answers with the message it always had", async () => {
      clientProxyMock.send.mockImplementation(rejects('The engine did not respond in time'))

      const error = await integrationsService.start(integrationIn(IntegrationStatus.STOPPED), admin)

      expect(error?.message).toBe('Error starting integration integration-id')
      expect(entries()).toEqual([
        entry(
          IntegrationLogAction.START,
          IntegrationActorType.ADMIN,
          'jane.doe',
          'Error starting integration integration-id: The engine did not respond in time',
        ),
      ])
    })

    it('records a restart as one entry, with the error of the half that failed', async () => {
      clientProxyMock.send.mockImplementationOnce(resolves).mockImplementationOnce(rejects('engine unreachable'))

      await integrationsService.restart(integrationIn(IntegrationStatus.RUNNING), admin)

      expect(entries()).toEqual([
        entry(
          IntegrationLogAction.RESTART,
          IntegrationActorType.ADMIN,
          'jane.doe',
          'Error starting integration integration-id: engine unreachable',
        ),
      ])
    })

    it('records a delete, with the error of a stop that failed, and deletes all the same', async () => {
      clientProxyMock.send.mockImplementation(rejects('engine unreachable'))

      await integrationsService.doDelete(integrationIn(IntegrationStatus.RUNNING), admin)

      expect(integrationRepositoryMock.softDelete).toHaveBeenCalledWith('integration-id')
      expect(entries()).toEqual([
        entry(
          IntegrationLogAction.DELETE,
          IntegrationActorType.ADMIN,
          'jane.doe',
          'Error stopping integration integration-id: engine unreachable',
        ),
      ])
    })

    it('records an action that throws, and throws on', async () => {
      integrationRepositoryMock.softDelete.mockRejectedValueOnce(new Error('connection lost'))

      await expect(integrationsService.doDelete(integrationIn(IntegrationStatus.RUNNING), admin)).rejects.toThrow(
        'connection lost',
      )
      expect(entries()).toEqual([
        entry(IntegrationLogAction.DELETE, IntegrationActorType.ADMIN, 'jane.doe', 'connection lost'),
      ])
    })

    it('does not fail an action whose entry cannot be written', async () => {
      integrationLogRepositoryMock.insert.mockRejectedValueOnce(new Error('table missing'))

      const error = await integrationsService.start(integrationIn(IntegrationStatus.STOPPED), admin)

      expect(error).toBeUndefined()
      expect(integrationRepositoryMock.update).toHaveBeenCalledWith('integration-id', {
        status: IntegrationStatus.RUNNING,
      })
    })

    it("records the organization as the actor of the organization's start, stop, restart and delete", async () => {
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.NEW))
      await integrationsService.startById(organization, 'integration-id')
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.RUNNING))
      await integrationsService.stopById(organization, 'integration-id')
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.RUNNING))
      await integrationsService.restartById(organization, 'integration-id')
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.RUNNING))
      await integrationsService.delete(organization, 'integration-id')

      expect(entries()).toEqual([
        entry(IntegrationLogAction.START, IntegrationActorType.ORGANIZATION, 'Org One'),
        entry(IntegrationLogAction.STOP, IntegrationActorType.ORGANIZATION, 'Org One'),
        entry(IntegrationLogAction.RESTART, IntegrationActorType.ORGANIZATION, 'Org One'),
        entry(IntegrationLogAction.DELETE, IntegrationActorType.ORGANIZATION, 'Org One'),
      ])
    })

    it('records nothing when nothing is asked of the engine', async () => {
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.RUNNING))
      await integrationsService.startById(organization, 'integration-id')
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.STOPPED))
      await integrationsService.stopById(organization, 'integration-id')
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.NEW))
      await integrationsService.stopById(organization, 'integration-id')
      integrationRepositoryMock.findOne.mockResolvedValueOnce(integrationIn(IntegrationStatus.READY))
      await expect(integrationsService.startById(organization, 'integration-id')).rejects.toThrow(ConflictException)

      expect(integrationLogRepositoryMock.insert).not.toHaveBeenCalled()
    })

    it("records the status job's restarts as the system's, one entry per attempt", async () => {
      integrationRepositoryMock.find.mockResolvedValue([integrationIn(IntegrationStatus.RUNNING)])
      clientProxyMock.send.mockImplementationOnce(rejects('engine unreachable')).mockImplementation(resolves)

      await integrationsService.ensureStatusAll({ attempts: 2, backoffMs: 0 })

      expect(SYSTEM_ACTOR).toEqual({ type: IntegrationActorType.SYSTEM, name: 'system' })
      expect(entries()).toEqual([
        entry(
          IntegrationLogAction.RESTART,
          IntegrationActorType.SYSTEM,
          'system',
          'Error stopping integration integration-id: engine unreachable',
        ),
        entry(IntegrationLogAction.RESTART, IntegrationActorType.SYSTEM, 'system'),
      ])
    })

    it('records the deletes of integrations deleted with their provider configuration, and says a running one was not stopped', async () => {
      await integrationsService.recordDeletes(
        [
          { id: 'a', status: IntegrationStatus.STOPPED },
          { id: 'b', status: IntegrationStatus.RUNNING },
        ] as any,
        organizationActor(organization),
      )

      expect(entries()).toEqual([
        { ...entry(IntegrationLogAction.DELETE, IntegrationActorType.ORGANIZATION, 'Org One'), integrationId: 'a' },
        {
          ...entry(
            IntegrationLogAction.DELETE,
            IntegrationActorType.ORGANIZATION,
            'Org One',
            'Integration b was RUNNING and was not stopped: the engine may still be polling for it',
          ),
          integrationId: 'b',
        },
      ])
      expect(clientProxyMock.send).not.toHaveBeenCalled()
    })

    it('cuts an error or an actor too long for its column, so that the entry is still written', async () => {
      clientProxyMock.send.mockImplementation(rejects('x'.repeat(70_000)))

      await integrationsService.start(integrationIn(IntegrationStatus.STOPPED), adminActor('a'.repeat(300)))

      const [row] = entries()
      expect({ actor: row.actor.length, error: row.error.length }).toEqual({
        actor: LOG_ACTOR_MAX_LENGTH,
        error: LOG_ERROR_MAX_LENGTH,
      })
      expect(row.error.startsWith('Error starting integration integration-id: xxx')).toBe(true)
      expect(row.error.endsWith(' … [truncated]')).toBe(true)
    })

    it("logs the engine's reason for a start or stop that failed, beside the entry", async () => {
      const warn = jest.spyOn((integrationsService as any).logger, 'warn').mockImplementation(() => undefined)
      clientProxyMock.send.mockImplementation(rejects('engine unreachable'))

      await integrationsService.start(integrationIn(IntegrationStatus.STOPPED), admin)
      await integrationsService.stop(integrationIn(IntegrationStatus.RUNNING), admin)

      expect(warn.mock.calls.map(([message]) => message)).toEqual([
        'Error starting integration integration-id: engine unreachable',
        'Error stopping integration integration-id: engine unreachable',
      ])
      warn.mockRestore()
    })

    it('reads the log newest first, a page at a time', async () => {
      integrationLogRepositoryMock.findAndCount.mockResolvedValue([[{ id: 3 }, { id: 2 }], 7])

      const page = await integrationsService.findLog('integration-id', 2, 2)

      expect(integrationLogRepositoryMock.findAndCount).toHaveBeenCalledWith({
        where: { integrationId: 'integration-id' },
        order: { createdAt: 'DESC', id: 'DESC' },
        skip: 2,
        take: 2,
      })
      expect(page).toEqual({ total: 7, page: 2, limit: 2, data: [{ id: 3 }, { id: 2 }] })
    })
  })

  describe('findActivityLog() (#435)', () => {
    const rawRow = (overrides: any = {}): any => ({
      id: '3',
      createdAt: '2026-12-01T10:00:00.000Z',
      integrationId: 'integration-id',
      action: IntegrationLogAction.CREATE,
      actorType: IntegrationActorType.ORGANIZATION,
      actor: 'Org One',
      error: null,
      integrationDeletedAt: null,
      practiceId: 'practice-id',
      practiceName: 'Practice One',
      organizationId: 'org-1',
      organizationName: 'Org One',
      providerId: 'idexx',
      ...overrides,
    })
    const filtersOf = (overrides: Partial<ActivityLogFilters> = {}): ActivityLogFilters => ({
      startDate: new Date('2026-11-01T00:00:00.000Z'),
      endDate: new Date('2026-12-01T00:00:00.000Z'),
      page: 1,
      limit: 10,
      ...overrides,
    })
    let queryBuilder: any

    beforeEach(() => {
      queryBuilder = {
        withDeleted: jest.fn(() => queryBuilder),
        leftJoin: jest.fn(() => queryBuilder),
        where: jest.fn(() => queryBuilder),
        andWhere: jest.fn(() => queryBuilder),
        getCount: jest.fn().mockResolvedValue(1),
        select: jest.fn(() => queryBuilder),
        addSelect: jest.fn(() => queryBuilder),
        orderBy: jest.fn(() => queryBuilder),
        addOrderBy: jest.fn(() => queryBuilder),
        offset: jest.fn(() => queryBuilder),
        limit: jest.fn(() => queryBuilder),
        getRawMany: jest.fn().mockResolvedValue([rawRow()]),
      }
      integrationLogRepositoryMock.createQueryBuilder.mockReset()
      integrationLogRepositoryMock.createQueryBuilder.mockImplementation(() => queryBuilder)
    })

    it('reads across integrations, deleted or not, within the dates, newest first', async () => {
      const filters = filtersOf()

      await integrationsService.findActivityLog(filters)

      expect(integrationLogRepositoryMock.createQueryBuilder).toHaveBeenCalledWith('entry')
      expect(queryBuilder.withDeleted).toHaveBeenCalledTimes(1)
      expect(queryBuilder.withDeleted.mock.invocationCallOrder[0]).toBeLessThan(
        queryBuilder.leftJoin.mock.invocationCallOrder[0],
      )
      expect(queryBuilder.leftJoin.mock.calls).toEqual([
        ['entry.integration', 'integration'],
        ['integration.practice', 'practice'],
        ['practice.organization', 'organization'],
        ['integration.providerConfiguration', 'providerConfiguration'],
      ])
      expect(queryBuilder.where).toHaveBeenCalledWith(
        'entry.createdAt >= :startDate AND entry.createdAt <= :endDate',
        { startDate: filters.startDate, endDate: filters.endDate },
      )
      expect(queryBuilder.andWhere).not.toHaveBeenCalled()
      expect(queryBuilder.orderBy).toHaveBeenCalledWith('entry.createdAt', 'DESC')
      expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('entry.id', 'DESC')
      expect(queryBuilder.offset).toHaveBeenCalledWith(0)
      expect(queryBuilder.limit).toHaveBeenCalledWith(10)
      expect(queryBuilder.getRawMany).toHaveBeenCalledTimes(1)
    })

    it('leaves the dates unbounded when omitted with an integrationId', async () => {
      await integrationsService.findActivityLog(
        filtersOf({
          startDate: undefined,
          endDate: undefined,
          integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
        }),
      )

      expect(queryBuilder.where).not.toHaveBeenCalled()
      expect(queryBuilder.andWhere).toHaveBeenCalledWith('entry.integrationId = :integrationId', {
        integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
      })
    })

    it('filters only from startDate when endDate is omitted', async () => {
      const startDate = new Date('2026-11-01T00:00:00.000Z')

      await integrationsService.findActivityLog(
        filtersOf({ startDate, endDate: undefined }),
      )

      expect(queryBuilder.where).toHaveBeenCalledWith('entry.createdAt >= :startDate', { startDate })
    })

    it('filters only up to endDate when startDate is omitted', async () => {
      const endDate = new Date('2026-12-01T00:00:00.000Z')

      await integrationsService.findActivityLog(
        filtersOf({ startDate: undefined, endDate }),
      )

      expect(queryBuilder.where).toHaveBeenCalledWith('entry.createdAt <= :endDate', { endDate })
    })

    it('selects only the columns the page reads, never the ones that decrypt', async () => {
      await integrationsService.findActivityLog(filtersOf())

      expect(queryBuilder.select.mock.calls).toEqual([['entry.id', 'id']])
      expect(queryBuilder.addSelect.mock.calls).toEqual([
        ['entry.createdAt', 'createdAt'],
        ['entry.integrationId', 'integrationId'],
        ['entry.action', 'action'],
        ['entry.actorType', 'actorType'],
        ['entry.actor', 'actor'],
        ['entry.error', 'error'],
        ['integration.deletedAt', 'integrationDeletedAt'],
        ['practice.id', 'practiceId'],
        ['practice.name', 'practiceName'],
        ['organization.id', 'organizationId'],
        ['organization.name', 'organizationName'],
        ['providerConfiguration.providerId', 'providerId'],
      ])
      const selects = JSON.stringify([
        ...queryBuilder.select.mock.calls,
        ...queryBuilder.addSelect.mock.calls,
      ])
      expect(selects).not.toContain('integration.integrationOptions')
      expect(selects).not.toContain('providerConfiguration.configurationOptions')
    })

    it('maps a live and a deleted integration to their context, without their options', async () => {
      queryBuilder.getCount.mockResolvedValue(2)
      queryBuilder.getRawMany.mockResolvedValue([
        rawRow(),
        rawRow({
          id: '1',
          createdAt: new Date('2026-11-30T10:00:00.000Z'),
          integrationDeletedAt: new Date('2026-11-30T11:00:00.000Z'),
          practiceId: null,
          practiceName: null,
          organizationId: null,
          organizationName: null,
          providerId: null,
          actorType: IntegrationActorType.ADMIN,
          actor: 'jane.doe',
          action: IntegrationLogAction.DELETE,
          error: 'engine unreachable',
        }),
      ])

      const page = await integrationsService.findActivityLog(filtersOf())

      expect(page.total).toBe(2)
      expect(page.data[0]).toEqual({
        id: 3,
        createdAt: new Date('2026-12-01T10:00:00.000Z'),
        resourceType: 'integration',
        resourceId: 'integration-id',
        action: IntegrationLogAction.CREATE,
        actorType: IntegrationActorType.ORGANIZATION,
        actor: 'Org One',
        error: null,
        context: {
          organization: { id: 'org-1', name: 'Org One' },
          practice: { id: 'practice-id', name: 'Practice One' },
          providerId: 'idexx',
          deleted: false,
        },
      })
      expect(page.data[1]).toEqual({
        id: 1,
        createdAt: new Date('2026-11-30T10:00:00.000Z'),
        resourceType: 'integration',
        resourceId: 'integration-id',
        action: IntegrationLogAction.DELETE,
        actorType: IntegrationActorType.ADMIN,
        actor: 'jane.doe',
        error: 'engine unreachable',
        context: { organization: null, practice: null, providerId: null, deleted: true },
      })
    })

    it('applies the practices, organizations, providers, actions, actorTypes, actor and integrationId filters', async () => {
      await integrationsService.findActivityLog(
        filtersOf({
          practices: ['p1', 'p2'],
          organizations: ['o1'],
          providers: ['idexx'],
          actions: [IntegrationLogAction.CREATE, IntegrationLogAction.UPDATE],
          actorTypes: [IntegrationActorType.ADMIN, IntegrationActorType.ORGANIZATION],
          actor: 'jane',
          integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e',
        }),
      )

      expect(queryBuilder.andWhere.mock.calls).toEqual([
        ['practice.id IN (:...practices)', { practices: ['p1', 'p2'] }],
        ['organization.id IN (:...organizations)', { organizations: ['o1'] }],
        ['providerConfiguration.providerId IN (:...providers)', { providers: ['idexx'] }],
        ['entry.action IN (:...actions)', { actions: [IntegrationLogAction.CREATE, IntegrationLogAction.UPDATE] }],
        [
          'entry.actorType IN (:...actorTypes)',
          { actorTypes: [IntegrationActorType.ADMIN, IntegrationActorType.ORGANIZATION] },
        ],
        ["entry.actor LIKE :actor ESCAPE '!'", { actor: '%jane%' }],
        ['entry.integrationId = :integrationId', { integrationId: '0b3f8a3e-3c31-4d1a-9a2b-9a7c2b3c4d5e' }],
      ])
    })

    it('skips empty filters, so no IN () is built', async () => {
      await integrationsService.findActivityLog(
        filtersOf({
          practices: [],
          organizations: [],
          providers: [],
          actions: [],
          actorTypes: [],
        }),
      )

      expect(queryBuilder.andWhere).not.toHaveBeenCalled()
    })

    it.each([
      [ActivityLogResult.OK, 'entry.error IS NULL'],
      [ActivityLogResult.ERROR, 'entry.error IS NOT NULL'],
    ])('filters the %s result', async (result, condition) => {
      await integrationsService.findActivityLog(filtersOf({ result }))

      expect(queryBuilder.andWhere).toHaveBeenCalledWith(condition)
    })

    it("escapes the actor's own LIKE wildcards", async () => {
      await integrationsService.findActivityLog(filtersOf({ actor: '50%_off!' }))

      expect(queryBuilder.andWhere).toHaveBeenCalledWith("entry.actor LIKE :actor ESCAPE '!'", {
        actor: '%50!%!_off!!%',
      })
    })

    it('propagates a failure to count the entries', async () => {
      queryBuilder.getCount.mockRejectedValueOnce(new Error('connection lost'))

      await expect(integrationsService.findActivityLog(filtersOf())).rejects.toThrow('connection lost')
      expect(queryBuilder.getRawMany).not.toHaveBeenCalled()
    })

    it('propagates a failure to read the rows', async () => {
      queryBuilder.getRawMany.mockRejectedValueOnce(new Error('connection lost'))

      await expect(integrationsService.findActivityLog(filtersOf())).rejects.toThrow('connection lost')
    })

    it('does not read the rows when nothing matches', async () => {
      queryBuilder.getCount.mockResolvedValue(0)

      const page = await integrationsService.findActivityLog(filtersOf())

      expect(page).toEqual({ total: 0, page: 1, limit: 10, data: [] })
      expect(queryBuilder.getRawMany).not.toHaveBeenCalled()
    })

    it('does not read the rows when the page is past the total', async () => {
      queryBuilder.getCount.mockResolvedValue(15)

      const page = await integrationsService.findActivityLog(filtersOf({ page: 3, limit: 10 }))

      expect(page).toEqual({ total: 15, page: 3, limit: 10, data: [] })
      expect(queryBuilder.getRawMany).not.toHaveBeenCalled()
    })
  })

  describe('ensureStatusAll()', () => {
    const integrationOf = (id: string, providerId: string, status = IntegrationStatus.RUNNING): any => ({
      id,
      status,
      providerConfiguration: { id: `${id}-config`, providerId, configurationOptions: {} },
      integrationOptions: {},
    })

    beforeEach(() => {
      integrationRepositoryMock.find.mockReset()
      integrationRepositoryMock.update.mockClear()
      clientProxyMock.send.mockReset()
      clientProxyMock.send.mockImplementation(() => ({ toPromise: async () => ({}) }))
    })

    it('should only restart RUNNING integrations by default', async () => {
      integrationRepositoryMock.find.mockResolvedValue([integrationOf('a', 'idexx')])

      const summary = await integrationsService.ensureStatusAll()

      expect(integrationRepositoryMock.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { status: expect.objectContaining({ _value: [IntegrationStatus.RUNNING] }) },
        }),
      )
      expect(summary).toEqual({ total: 1, restarted: 1, failures: [], dryRun: false })
    })

    it('should restrict to the requested providers and integrations', async () => {
      integrationRepositoryMock.find.mockResolvedValue([
        integrationOf('a', 'idexx'),
        integrationOf('b', 'zoetis'),
        integrationOf('c', 'idexx'),
      ])

      const summary = await integrationsService.ensureStatusAll({
        providerIds: ['idexx'],
        integrationIds: ['c'],
      })

      expect(summary.total).toBe(1)
      expect(summary.restarted).toBe(1)
      expect(clientProxyMock.send).toHaveBeenCalledTimes(2)
    })

    it('should change nothing on a dry run', async () => {
      integrationRepositoryMock.find.mockResolvedValue([
        integrationOf('a', 'idexx'),
        integrationOf('b', 'zoetis'),
      ])

      const summary = await integrationsService.ensureStatusAll({ dryRun: true })

      expect(summary).toEqual({ total: 2, restarted: 0, failures: [], dryRun: true })
      expect(clientProxyMock.send).not.toHaveBeenCalled()
      expect(integrationRepositoryMock.update).not.toHaveBeenCalled()
    })

    it('should retry a failing integration and report it without stopping the run', async () => {
      integrationRepositoryMock.find.mockResolvedValue([
        integrationOf('a', 'idexx'),
        integrationOf('b', 'zoetis'),
      ])
      clientProxyMock.send.mockImplementation((pattern: string) => ({
        toPromise: async () => {
          if (pattern.startsWith('zoetis')) {
            throw new Error('engine unreachable')
          }
          return {}
        },
      }))

      const summary = await integrationsService.ensureStatusAll({
        concurrency: 1,
        attempts: 2,
        backoffMs: 0,
      })

      expect(summary.total).toBe(2)
      expect(summary.restarted).toBe(1)
      expect(summary.failures).toEqual([
        { integrationId: 'b', providerId: 'zoetis', error: 'Error stopping integration b' },
      ])
      // 2 sends for the integration that worked, 1 per attempt for the one that did not
      expect(clientProxyMock.send).toHaveBeenCalledTimes(4)
    })
  })
})
