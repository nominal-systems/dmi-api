import { OrdersService } from './orders.service'
import { Test, TestingModule } from '@nestjs/testing'
import { ConfigService } from '@nestjs/config'
import { getRepositoryToken } from '@nestjs/typeorm'
import { Order } from './entities/order.entity'
import { MockUtils } from '../common/test/mock-utils'
import { QueryFailedError, Repository } from 'typeorm'
import { ReportsService } from '../reports/reports.service'
import { IntegrationsService } from '../integrations/integrations.service'
import { EventsService } from '../events/services/events.service'
import {
  FileUtils,
  OrderStatus,
  PimsIdentifiers,
  ProviderError,
  ProviderResult,
  ResultStatus,
} from '@nominal-systems/dmi-engine-common'
import * as fs from 'fs'
import * as path from 'path'
import { EventNamespace } from '../events/constants/event-namespace.enum'
import { EventType } from '../events/constants/event-type.enum'
import { RefsService } from '../refs/refs.service'
import {
  CreateOrderDto,
  CreateOrderDtoClient,
  CreateOrderDtoPatient,
} from './dtos/create-order.dto'
import {
  ConflictException,
  ForbiddenException,
  HttpException,
  Logger,
  NotFoundException,
} from '@nestjs/common'
import { CANCELLATION_NOT_SUPPORTED } from './cancellation-not-supported'
import { v4 as uuidv4 } from 'uuid'
import { Patient } from './entities/patient.entity'
import { ProvidersService } from '../providers/services/providers.service'
import { ExternalOrdersEventData } from '../common/typings/internal-event-data.interface'
import { NamedLockService } from '../common/services/named-lock.service'
import { In } from 'typeorm'
import { createHash } from 'crypto'

// A query whose getRawMany() resolves to the given rows, and getRawOne() to the first
const rawQueryBuilder = (rows: unknown[]): unknown => ({
  innerJoin: jest.fn().mockReturnThis(),
  select: jest.fn().mockReturnThis(),
  addSelect: jest.fn().mockReturnThis(),
  where: jest.fn().mockReturnThis(),
  getRawMany: jest.fn().mockResolvedValue(rows),
  getRawOne: jest.fn().mockResolvedValue(rows[0]),
})

export const repositoryMockFactory: () => MockUtils<Repository<any>> = jest.fn(() => ({
  find: jest.fn((entity) => entity),
  findOne: jest.fn((entity) => entity),
  create: jest.fn((entity) => entity),
  save: jest.fn((entity) => entity),
  createQueryBuilder: jest.fn(() => rawQueryBuilder([])),
}))

describe('OrdersService', () => {
  let ordersService: OrdersService

  const configServiceMock = {
    get: jest.fn(),
  }
  const reportsServiceMock = {
    registerForOrder: jest.fn(),
    findForOrder: jest.fn(),
  }
  const integrationsServiceMock = {
    findById: jest.fn().mockImplementation((integrationId) => {
      return {
        id: integrationId,
        providerConfiguration: {
          providerId: integrationId,
        },
        practice: {},
      }
    }),
    findOne: jest.fn().mockImplementation((integrationId) => {
      return {
        id: integrationId,
        providerConfiguration: {
          providerId: integrationId,
          organizationId: 'org-1',
        },
        practice: {},
      }
    }),
  }
  const refsServiceMock = {
    mapPatientReferences: jest.fn(),
    findOneByCodeAndProvider: jest.fn(),
  }
  let ordersRepositoryMock: Partial<Repository<Order>>
  const eventsServiceMock = {
    addEvent: jest.fn(),
  }
  const clientMock = {
    send: jest.fn(),
  }
  const customPromise = {
    toPromise: jest.fn(),
  }

  const providerServiceMock = {
    checkLabRequisitionParameters: jest.fn(),
  }

  const namedLockServiceMock = {
    withLock: jest.fn(async (_key: string, fn: () => Promise<any>) => await fn()),
  }

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OrdersService,
        {
          provide: ConfigService,
          useValue: configServiceMock,
        },
        {
          provide: getRepositoryToken(Order),
          useFactory: repositoryMockFactory,
        },
        {
          provide: getRepositoryToken(Test),
          useFactory: repositoryMockFactory,
        },
        {
          provide: ReportsService,
          useValue: reportsServiceMock,
        },
        {
          provide: IntegrationsService,
          useValue: integrationsServiceMock,
        },
        {
          provide: RefsService,
          useValue: refsServiceMock,
        },
        {
          provide: EventsService,
          useValue: eventsServiceMock,
        },
        {
          provide: ProvidersService,
          useValue: providerServiceMock,
        },
        {
          provide: NamedLockService,
          useValue: namedLockServiceMock,
        },
        {
          provide: 'ACTIVEMQ',
          useValue: clientMock,
        },
      ],
    }).compile()

    ordersService = module.get<OrdersService>(OrdersService)
    ordersRepositoryMock = module.get(getRepositoryToken(Order))
    jest.clearAllMocks()
  })

  it('should be defined', () => {
    expect(ordersService).toBeDefined()
  })

  describe('createOrder()', () => {
    const organization = { id: 'org-1' } as any

    it('rejects an integration that belongs to another organization', async () => {
      jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
        providerConfiguration: { providerId: 'idexx', organizationId: 'other-org', configurationOptions: {} },
        practice: {},
      })
      await expect(
        ordersService.createOrder(organization, { integrationId: 'idexx' } as CreateOrderDto),
      ).rejects.toThrow(ForbiddenException)
      expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
    })

    it('should save ref mappings, but send provider ref mappings', async () => {
      const DMI_SEX = 'a6de9d9e-e3b9-4cc5-bfb4-68e33a8684ba'
      const DMI_SPECIES = '36c3cde0-bd6b-11eb-9610-302432eba3e9'
      const DMI_BREED = '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec'
      const PROVIDER_SEX = 'M'
      const PROVIDER_SPECIES = '41'
      const PROVIDER_BREED = '163'
      jest.spyOn(ordersRepositoryMock, 'save').mockImplementation(async (order) => {
        return {
          id: uuidv4(),
          ...order,
          patient: {
            id: uuidv4(),
            ...order.patient,
          },
        } as Order
      })
      jest
        .spyOn(refsServiceMock, 'mapPatientReferences')
        .mockImplementationOnce(async (order, providerPatient) => {
          providerPatient.sex = PROVIDER_SEX
          providerPatient.species = PROVIDER_SPECIES
          providerPatient.breed = PROVIDER_BREED

          return {
            ...providerPatient,
            sex: DMI_SEX,
            species: DMI_SPECIES,
            breed: DMI_BREED,
          } as unknown as Patient
        })
      jest.spyOn(clientMock, 'send').mockReturnValue({
        toPromise: jest.fn().mockResolvedValueOnce({
          requisitionId: '',
          externalId: '',
          status: 'SUBMITTED',
        }),
      })
      jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })
      const createOrderDto: CreateOrderDto = {
        integrationId: '4b411845-2ed6-48d9-b513-5e95401adc0a',
        patient: {
          name: 'Testpet_0901',
          identifier: [
            {
              system: 'pims:interal-id',
              value: 'f9b01391-12da-47f4-b4a0-461f4fe86dc3',
            },
          ],
          sex: DMI_SEX,
          species: PROVIDER_SPECIES,
          breed: PROVIDER_BREED,
          birthdate: '2022-09-01',
        } as unknown as CreateOrderDtoPatient,
        client: {
          firstName: 'Srikanth',
          lastName: 'M',
          identifier: [
            {
              system: 'foo',
              value: 'bar',
            },
          ],
        } as unknown as CreateOrderDtoClient,
        veterinarian: {
          firstName: 'John',
          lastName: 'Doe',
        } as unknown as CreateOrderDtoClient,
        testCodes: [{ code: 'CAC655S' }],
        technician: 'Dr. Doolittle',
        notes: 'This is a note.',
      }
      const createdOrder = await ordersService.createOrder(organization, createOrderDto)
      expect(createdOrder.patient).toEqual(
        expect.objectContaining({
          sex: DMI_SEX,
          species: DMI_SPECIES,
          breed: DMI_BREED,
        }),
      )
      expect(clientMock.send).toBeCalledWith(
        expect.any(String),
        expect.objectContaining({
          data: expect.objectContaining({
            payload: expect.objectContaining({
              patient: expect.objectContaining({
                sex: PROVIDER_SEX,
                species: PROVIDER_SPECIES,
                breed: PROVIDER_BREED,
              }),
            }),
          }),
        }),
      )
    })
    describe('IDEXX', () => {
      const exampleOrder = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'orders', 'order.json'), 'utf8'),
      )
      it('should create order and map ref correctly', async () => {
        const orderDto = {
          integrationId: 'idexx',
          ...exampleOrder,
        } as CreateOrderDto
        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: {
            providerId: 'idexx',
            organizationId: 'org-1',
            configurationOptions: { url: 'https://test.com' },
          },
          practice: {},
        })
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Medicalnotes_author_test',
          birthdate: '2022-08-15',
          sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
          species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
          breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
        })
        jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
        customPromise.toPromise.mockResolvedValueOnce({ status: 'COMPLETED' })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })
        const order = await ordersService.createOrder(organization, orderDto)
        expect(order).toEqual(
          expect.objectContaining({
            integrationId: 'idexx',
            patient: {
              birthdate: '2022-08-15',
              breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
              name: 'Medicalnotes_author_test',
              sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
              species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
            },
          }),
        )
        eventsServiceMock.addEvent.mockClear()
      })
      it('should throw an HttpException with a specific error message', async () => {
        const orderDto = {
          integrationId: 'idexx',
          sex: 'UNKN',
          ...exampleOrder,
        } as CreateOrderDto
        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: {
            providerId: 'idexx',
            organizationId: 'org-1',
            configurationOptions: { url: 'https://test.com' },
          },
          practice: {},
        })
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Medicalnotes_author_test',
          birthdate: '2022-08-15',
          sex: 'UNKN',
          species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
          breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
        })
        try {
          jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
          customPromise.toPromise.mockRejectedValueOnce({
            response: [
              {
                provider: 'idexx',
                message: 'Invalid order, see data for field level details',
                code: 400,
                error: 'INVALID_ORDER',
              },
              {
                provider: 'idexx',
                message: 'Patient reproductive category is invalid',
                code: 400,
                error: 'INVALID_PATIENT_GENDER',
              },
            ],
            status: 400,
          })
          jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })
          await ordersService.createOrder(organization, orderDto)
        } catch (error) {
          expect(error).toBeInstanceOf(HttpException)
          expect(error.getStatus()).toBe(400)
          expect(error.response).toEqual([
            {
              provider: 'idexx',
              message: 'Invalid order, see data for field level details',
              code: 400,
              error: 'INVALID_ORDER',
            },
            {
              provider: 'idexx',
              message: 'Patient reproductive category is invalid',
              code: 400,
              error: 'INVALID_PATIENT_GENDER',
            },
          ])
        }
      })
    })
    describe('Antech', () => {
      const exampleOrder = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'orders', 'order.json'), 'utf8'),
      )
      it('should create order and map ref correctly', async () => {
        const orderDto = {
          integrationId: 'antech',
          ...exampleOrder,
        } as CreateOrderDto
        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: {
            providerId: 'antech',
            organizationId: 'org-1',
            configurationOptions: { url: 'https://test.com' },
          },
          practice: {},
        })
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Medicalnotes_author_test',
          birthdate: '2022-08-15',
          sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
          species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
          breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
        })
        jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
        customPromise.toPromise.mockResolvedValueOnce({ status: 'COMPLETED' })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })
        const order = await ordersService.createOrder(organization, orderDto)
        expect(order).toEqual(
          expect.objectContaining({
            integrationId: 'antech',
            patient: {
              birthdate: '2022-08-15',
              breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
              name: 'Medicalnotes_author_test',
              sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
              species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
            },
          }),
        )
        eventsServiceMock.addEvent.mockClear()
      })
      it('should throw an HttpException with a specific error message', async () => {
        const orderDto = {
          integrationId: 'antech',
          sex: 'UNKN',
          ...exampleOrder,
        } as CreateOrderDto
        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: {
            providerId: 'antech',
            organizationId: 'org-1',
            configurationOptions: { url: 'https://test.com' },
          },
          practice: {},
        })
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Medicalnotes_author_test',
          birthdate: '2022-08-15',
          sex: 'UNKN',
          species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
          breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
        })
        try {
          jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
          customPromise.toPromise.mockRejectedValueOnce({
            name: 'ProviderError',
            response: {
              provider: 'antech',
              code: 400,
              message: 'The request is invalid.',
              error: {
                'order.PetSex': ['The PetSex cannot be longer than 2 characters.'],
                request: ['Order Code invalid 1 please confirm you sent a valid Order code '],
              },
            },
          })
          jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })
          await ordersService.createOrder(organization, orderDto)
        } catch (error) {
          expect(error.name).toEqual(ProviderError.name)
          expect(error.response.error).toEqual(
            expect.objectContaining({
              'order.PetSex': ['The PetSex cannot be longer than 2 characters.'],
              request: ['Order Code invalid 1 please confirm you sent a valid Order code '],
            }),
          )
        }
      })
    })
    describe('Zoetis', () => {
      const exampleOrder = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'orders', 'order.json'), 'utf8'),
      )
      it('should create order and map ref correctly even though sex and breed does not exists', async () => {
        const orderDto = {
          integrationId: 'zoetis',
          ...exampleOrder,
        } as CreateOrderDto
        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: {
            providerId: 'zoetis',
            organizationId: 'org-1',
            configurationOptions: { url: 'https://test.com' },
          },
          practice: {},
        })
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Medicalnotes_author_test',
          birthdate: '2022-08-15',
          sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
          species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
          breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
        })
        jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
        customPromise.toPromise.mockResolvedValueOnce({ status: 'COMPLETED' })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })
        const order = await ordersService.createOrder(organization, orderDto)
        expect(order).toEqual(
          expect.objectContaining({
            integrationId: 'zoetis',
            patient: {
              birthdate: '2022-08-15',
              breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
              name: 'Medicalnotes_author_test',
              sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
              species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
            },
          }),
        )
        eventsServiceMock.addEvent.mockClear()
      })
    })
    describe('Patient extraction', () => {
      it('uses patient fields from CreateOrderDto in provider payload', async () => {
        const dtoPatient = {
          name: 'Buddy',
          sex: 'M',
          species: '41',
          breed: '163',
          birthdate: '2018-01-20',
        } as unknown as CreateOrderDtoPatient

        const orderDto: CreateOrderDto = {
          integrationId: 'idexx',
          patient: dtoPatient,
          client: { firstName: 'Amy', lastName: 'W' } as unknown as CreateOrderDtoClient,
          veterinarian: { firstName: 'Dr', lastName: 'Who' } as unknown as CreateOrderDtoClient,
          testCodes: [{ code: 'T100' }],
        }

        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: { providerId: 'idexx', organizationId: 'org-1', configurationOptions: {} },
          practice: {},
        })

        // Return a mapped patient (DMI-coded) that differs from DTO values
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Buddy',
          birthdate: '2018-01-20',
          sex: 'DMI_SEX_ID',
          species: 'DMI_SPECIES_ID',
          breed: 'DMI_BREED_ID',
        })

        const sendSpy = jest.spyOn(clientMock, 'send').mockReturnValue({
          toPromise: jest.fn().mockResolvedValueOnce({ status: 'SUBMITTED' }),
        })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })

        await ordersService.createOrder(organization, orderDto)

        expect(sendSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            data: expect.objectContaining({
              payload: expect.objectContaining({
                patient: expect.objectContaining({
                  // Must use the DTO (provider) values, not DMI-coded values
                  sex: dtoPatient.sex,
                  species: dtoPatient.species,
                  breed: dtoPatient.breed,
                }),
              }),
            }),
          }),
        )
      })
      it('passes the DTO patient as providerPatient to mapPatientReferences', async () => {
        const dtoPatient = {
          name: 'Rex',
          sex: 'F',
          species: 'CANINE',
          breed: 'LAB',
        } as unknown as CreateOrderDtoPatient

        const orderDto: CreateOrderDto = {
          integrationId: 'antech',
          patient: dtoPatient,
          client: { firstName: 'A', lastName: 'B' } as unknown as CreateOrderDtoClient,
          veterinarian: { firstName: 'C', lastName: 'D' } as unknown as CreateOrderDtoClient,
          testCodes: [{ code: 'X' }],
        }

        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: { providerId: 'antech', organizationId: 'org-1', configurationOptions: {} },
          practice: {},
        })
        const mapSpy = jest
          .spyOn(refsServiceMock, 'mapPatientReferences')
          .mockResolvedValueOnce({ ...dtoPatient })

        jest.spyOn(clientMock, 'send').mockReturnValue({
          toPromise: jest.fn().mockResolvedValueOnce({ status: 'COMPLETED' }),
        })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })

        await ordersService.createOrder(organization, orderDto)

        // second arg is providerPatient; should equal the DTO patient object
        expect(mapSpy).toHaveBeenCalledWith(expect.any(Object), dtoPatient, 'antech')
      })
      it('does not leak mapped breed into provider payload when DTO breed is undefined', async () => {
        const dtoPatient = {
          name: 'Spot',
          sex: 'U',
          species: 'FELINE',
          // breed intentionally omitted
        } as unknown as CreateOrderDtoPatient

        const orderDto: CreateOrderDto = {
          integrationId: 'zoetis',
          patient: dtoPatient,
          client: { firstName: 'Cat', lastName: 'Owner' } as unknown as CreateOrderDtoClient,
          veterinarian: { firstName: 'Vet', lastName: 'One' } as unknown as CreateOrderDtoClient,
          testCodes: [{ code: 'ABC' }],
        }

        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: { providerId: 'zoetis', organizationId: 'org-1', configurationOptions: {} },
          practice: {},
        })

        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          ...dtoPatient,
          // mapped DMI breed should not end up in provider payload if DTO breed was undefined
          breed: 'DMI_BREED_ID',
        })

        const toPromise = jest.fn().mockResolvedValueOnce({ status: 'COMPLETED' })
        const sendSpy = jest.spyOn(clientMock, 'send').mockReturnValue({ toPromise })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })

        await ordersService.createOrder(organization, orderDto)

        expect(sendSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            data: expect.objectContaining({
              payload: expect.objectContaining({
                patient: expect.objectContaining({
                  sex: dtoPatient.sex,
                  species: dtoPatient.species,
                  breed: undefined,
                }),
              }),
            }),
          }),
        )
      })
      it('includes patient identifiers from DTO in provider payload', async () => {
        const identifiers = [
          { system: 'pims:internal-id', value: '12345' },
          { system: 'microchip', value: '999' },
        ]

        const dtoPatient = {
          name: 'Nala',
          sex: 'F',
          species: 'FELINE',
          breed: 'Siamese',
          identifier: identifiers,
        } as unknown as CreateOrderDtoPatient

        const orderDto: CreateOrderDto = {
          integrationId: 'idexx',
          patient: dtoPatient,
          client: { firstName: 'Owner', lastName: 'One' } as unknown as CreateOrderDtoClient,
          veterinarian: { firstName: 'Vet', lastName: 'Two' } as unknown as CreateOrderDtoClient,
          testCodes: [{ code: 'TTT' }],
        }

        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          providerConfiguration: { providerId: 'idexx', organizationId: 'org-1', configurationOptions: {} },
          practice: {},
        })

        // Map refs and ALTER identifiers so the test detects if
        // provider payload incorrectly uses mapped identifiers instead of DTO ones
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          ...dtoPatient,
          sex: 'DMI_SEX_ID',
          species: 'DMI_SPECIES_ID',
          breed: 'DMI_BREED_ID',
        })

        const toPromise = jest.fn().mockResolvedValueOnce({ status: 'SUBMITTED' })
        const sendSpy = jest.spyOn(clientMock, 'send').mockReturnValue({ toPromise })
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: '1' })

        await ordersService.createOrder(organization, orderDto)

        expect(sendSpy).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({
            data: expect.objectContaining({
              payload: expect.objectContaining({
                patient: expect.objectContaining({
                  identifier: identifiers,
                }),
              }),
            }),
          }),
        )
      })
    })
    describe('when an event cannot be recorded', () => {
      const exampleOrder = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'orders', 'order.json'), 'utf8'),
      )
      const ORDER_ID = 'order-371'
      const REQUISITION_ID = 'REQ-371'
      // A Cosmos DB 429 as the driver surfaces it, after EventsService has given up retrying
      const throttledError = (): Error =>
        Object.assign(
          new Error(
            "Error=16500, RetryAfterMs=14, Details='Response status code does not indicate success: TooManyRequests (429); Substatus: 3200'",
          ),
          { name: 'MongoServerError', code: 16500 },
        )
      const providerErrors = [
        {
          provider: 'idexx',
          message: 'Invalid order, see data for field level details',
          code: 400,
          error: 'INVALID_ORDER',
        },
      ]

      let savedStatuses: string[]
      let errorSpy: jest.SpyInstance

      const placeOrder = async (): Promise<Order> =>
        await ordersService.createOrder(organization, {
          integrationId: 'integration-idexx',
          requisitionId: REQUISITION_ID,
          ...exampleOrder,
        } as CreateOrderDto)
      const recordedTypes = (): string[] =>
        eventsServiceMock.addEvent.mock.calls.map(([event]) => event.type)
      const errorMessages = (): string[] => errorSpy.mock.calls.map(([message]) => message)

      beforeEach(() => {
        savedStatuses = []
        jest.spyOn(ordersRepositoryMock, 'save').mockImplementation((async (order: Order) => {
          order.id = ORDER_ID
          savedStatuses.push(order.status)
          return order
        }) as any)
        jest.spyOn(integrationsServiceMock, 'findOne').mockResolvedValueOnce({
          id: 'integration-idexx',
          providerConfiguration: {
            providerId: 'idexx',
            organizationId: 'org-1',
            configurationOptions: { url: 'https://test.com' },
          },
          practice: { id: 'practice-1' },
        })
        jest.spyOn(refsServiceMock, 'mapPatientReferences').mockResolvedValueOnce({
          name: 'Medicalnotes_author_test',
          birthdate: '2022-08-15',
          sex: 'bc93eac2-886a-47da-89b7-30e8e2d83e75',
          species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
          breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
        })
        jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
        jest.spyOn(reportsServiceMock, 'registerForOrder').mockReturnValue({ id: 'report-1' })
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      })

      afterEach(() => {
        errorSpy.mockRestore()
        // clearAllMocks() keeps implementations and queued once-values: reset the two mocks these
        // tests program, so a standing rejection cannot leak into the tests that follow
        eventsServiceMock.addEvent.mockReset()
        customPromise.toPromise.mockReset()
      })

      it('still sends the order to the provider when order:created cannot be stored', async () => {
        eventsServiceMock.addEvent.mockRejectedValueOnce(throttledError())
        customPromise.toPromise.mockResolvedValueOnce({ status: OrderStatus.SUBMITTED })

        const order = await placeOrder()

        expect(order.status).toBe(OrderStatus.SUBMITTED)
        expect(clientMock.send).toHaveBeenCalledTimes(1)
        expect(reportsServiceMock.registerForOrder).toHaveBeenCalledTimes(1)
        expect(savedStatuses).toEqual([OrderStatus.ACCEPTED, OrderStatus.SUBMITTED])
        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(3)
        expect(recordedTypes()).toEqual([
          EventType.ORDER_CREATED,
          EventType.ORDER_UPDATED,
          EventType.REPORT_CREATED,
        ])
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            `Could not record or deliver the '${EventType.ORDER_CREATED}' event for order ${ORDER_ID} (accession ${REQUISITION_ID}, integration integration-idexx), still throttled after retries: Error=16500`,
          ),
          expect.any(String),
        )
      })

      it('still sends the order to the provider when order:created fails with an unexpected error', async () => {
        eventsServiceMock.addEvent.mockRejectedValueOnce(new Error('validation failed'))
        customPromise.toPromise.mockResolvedValueOnce({ status: OrderStatus.SUBMITTED })

        const order = await placeOrder()

        expect(order.status).toBe(OrderStatus.SUBMITTED)
        expect(clientMock.send).toHaveBeenCalledTimes(1)
        expect(savedStatuses).toEqual([OrderStatus.ACCEPTED, OrderStatus.SUBMITTED])
        expect(recordedTypes()).toEqual([
          EventType.ORDER_CREATED,
          EventType.ORDER_UPDATED,
          EventType.REPORT_CREATED,
        ])
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy).toHaveBeenCalledWith(
          `Could not record or deliver the '${EventType.ORDER_CREATED}' event for order ${ORDER_ID} (accession ${REQUISITION_ID}, integration integration-idexx), unexpected error: validation failed`,
          expect.any(String),
        )
      })

      it('still places the order when no event can be stored', async () => {
        eventsServiceMock.addEvent.mockRejectedValue(throttledError())
        customPromise.toPromise.mockResolvedValueOnce({ status: OrderStatus.SUBMITTED })

        const order = await placeOrder()

        expect(order.status).toBe(OrderStatus.SUBMITTED)
        expect(clientMock.send).toHaveBeenCalledTimes(1)
        expect(reportsServiceMock.registerForOrder).toHaveBeenCalledTimes(1)
        expect(savedStatuses).toEqual([OrderStatus.ACCEPTED, OrderStatus.SUBMITTED])
        expect(recordedTypes()).toEqual([
          EventType.ORDER_CREATED,
          EventType.ORDER_UPDATED,
          EventType.REPORT_CREATED,
        ])
        expect(errorMessages()).toEqual([
          expect.stringContaining(`'${EventType.ORDER_CREATED}' event for order ${ORDER_ID}`),
          expect.stringContaining(`'${EventType.ORDER_UPDATED}' event for order ${ORDER_ID}`),
          expect.stringContaining(`'${EventType.REPORT_CREATED}' event for order ${ORDER_ID}`),
        ])
      })

      it("answers with the provider's error, not a 500, when the order:updated event after an engine failure cannot be stored", async () => {
        eventsServiceMock.addEvent.mockRejectedValue(throttledError())
        customPromise.toPromise.mockRejectedValueOnce({ response: providerErrors, status: 400 })

        const error = await placeOrder().catch((e) => e)

        expect(error).toBeInstanceOf(HttpException)
        expect(error.getStatus()).toBe(400)
        expect(error.getResponse()).toEqual(providerErrors)
        expect(savedStatuses).toEqual([OrderStatus.ACCEPTED, OrderStatus.ERROR])
        expect(clientMock.send).toHaveBeenCalledTimes(1)
        expect(recordedTypes()).toEqual([EventType.ORDER_CREATED, EventType.ORDER_UPDATED])
        expect(reportsServiceMock.registerForOrder).not.toHaveBeenCalled()
        expect(errorMessages()).toContainEqual(
          expect.stringContaining(`'${EventType.ORDER_UPDATED}' event for order ${ORDER_ID}`),
        )
      })

      it("keeps the provider's own ProviderError, not a 500, when the order:updated event after a refused order cannot be stored", async () => {
        eventsServiceMock.addEvent.mockRejectedValue(throttledError())
        customPromise.toPromise.mockRejectedValueOnce({
          name: 'ProviderError',
          response: { provider: 'idexx', code: 400, message: 'The request is invalid.', error: providerErrors },
        })

        const error = await placeOrder().catch((e) => e)

        expect(error.name).toEqual(ProviderError.name)
        expect(error.response.message).toBe('Error while trying to place an order with idexx')
        expect(error.response.error).toEqual(providerErrors)
        expect(savedStatuses).toEqual([OrderStatus.ACCEPTED, OrderStatus.ERROR])
        expect(clientMock.send).toHaveBeenCalledTimes(1)
        expect(recordedTypes()).toEqual([EventType.ORDER_CREATED, EventType.ORDER_UPDATED])
        expect(reportsServiceMock.registerForOrder).not.toHaveBeenCalled()
        expect(errorMessages()).toContainEqual(
          expect.stringContaining(`'${EventType.ORDER_UPDATED}' event for order ${ORDER_ID}`),
        )
      })

      it('records order:created, order:updated and report:created, in that order, when every event is stored', async () => {
        eventsServiceMock.addEvent.mockResolvedValue(undefined)
        customPromise.toPromise.mockResolvedValueOnce({ status: OrderStatus.SUBMITTED })

        const order = await placeOrder()

        expect(order).toEqual(
          expect.objectContaining({ id: ORDER_ID, status: OrderStatus.SUBMITTED }),
        )
        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(3)
        const base = {
          providerId: 'idexx',
          practiceId: 'practice-1',
          integrationId: 'integration-idexx',
          accessionId: REQUISITION_ID,
        }
        const practice = { id: 'practice-1' }
        expect(eventsServiceMock.addEvent).toHaveBeenNthCalledWith(1, {
          ...base,
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED,
          data: { practice, orderId: ORDER_ID, order },
        })
        expect(eventsServiceMock.addEvent).toHaveBeenNthCalledWith(2, {
          ...base,
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_UPDATED,
          data: { practice, orderId: ORDER_ID, status: OrderStatus.SUBMITTED, order },
        })
        expect(eventsServiceMock.addEvent).toHaveBeenNthCalledWith(3, {
          ...base,
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: { practice, orderId: ORDER_ID, reportId: 'report-1', report: { id: 'report-1' } },
        })
        expect(errorSpy).not.toHaveBeenCalled()
      })
    })
  })

  // A provider that cannot cancel is answered 409 with a token the caller can act on (#304)
  describe('cancelling', () => {
    // An engine's error reply arrives as parsed JSON, not as the class it was thrown as.
    const overTheWire = (error: unknown): any => JSON.parse(JSON.stringify(error))
    // What the antech-v6 engine answers both cancel routes with, before any request to Antech
    const notImplemented = (message: string): any =>
      overTheWire(
        new ProviderError({
          provider: 'antech-v6',
          code: 501,
          message,
          error: ['Not Implemented'],
        }),
      )
    const ORGANIZATION = { id: 'org-1' } as any
    const storedOrder = (): any => ({
      id: 'order-1',
      externalId: 'ext-1',
      requisitionId: 'req-1',
      status: OrderStatus.SUBMITTED,
      tests: [{ code: 'T1' }, { code: 'T2' }],
      integration: {
        id: 'integration-1',
        practice: { id: 'practice-1' },
        integrationOptions: {},
        providerConfiguration: {
          organizationId: 'org-1',
          providerId: 'antech-v6',
          configurationOptions: {},
        },
      },
    })
    const failure = async (attempt: Promise<unknown>): Promise<any> =>
      await attempt.then(
        () => {
          throw new Error('expected the cancel to fail')
        },
        (error) => error,
      )
    let order: any
    let warnSpy: jest.SpyInstance

    beforeEach(() => {
      order = storedOrder()
      jest.spyOn(ordersService, 'findOne').mockResolvedValue(order)
      jest.spyOn(clientMock, 'send').mockReturnValue(customPromise)
      warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    })

    afterEach(() => {
      warnSpy.mockRestore()
    })

    describe('cancelOrder()', () => {
      it('answers 409 with CANCELLATION_NOT_SUPPORTED, naming the provider, when the provider cannot cancel', async () => {
        customPromise.toPromise.mockRejectedValueOnce(
          notImplemented('Antech V6 API does not support cancelling orders.'),
        )

        const error = await failure(ordersService.cancelOrder(ORGANIZATION, 'order-1'))

        expect(error).toBeInstanceOf(ConflictException)
        expect(error.getStatus()).toEqual(409)
        expect(error.message).toEqual(
          'The provider antech-v6 does not support cancelling orders. The order was not cancelled.',
        )
        expect(error.getResponse().message).toEqual([CANCELLATION_NOT_SUPPORTED])
        expect(error.cause).toEqual(
          expect.objectContaining({
            name: 'ProviderError',
            response: expect.objectContaining({ code: 501 }),
          }),
        )
      })

      it('leaves the order as it was, and emits nothing, when the provider cannot cancel', async () => {
        customPromise.toPromise.mockRejectedValueOnce(
          notImplemented('Antech V6 API does not support cancelling orders.'),
        )

        await failure(ordersService.cancelOrder(ORGANIZATION, 'order-1'))

        expect(order.status).toEqual(OrderStatus.SUBMITTED)
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
      })

      it("logs the provider's own words with the order", async () => {
        customPromise.toPromise.mockRejectedValueOnce(
          notImplemented('Antech V6 API does not support cancelling orders.'),
        )

        await failure(ordersService.cancelOrder(ORGANIZATION, 'order-1'))

        expect(warnSpy).toHaveBeenCalledWith(
          `The provider 'antech-v6' cannot cancel order order-1 (accession req-1): "Antech V6 API does not support cancelling orders."`,
        )
      })

      it('throws any other provider error as it came', async () => {
        const providerError = overTheWire(
          new ProviderError({
            provider: 'idexx',
            code: 500,
            message: 'Internal Server Error',
            error: ['A request to /api/v1/orders/ext-1 failed with 500 status code.'],
          }),
        )
        customPromise.toPromise.mockRejectedValueOnce(providerError)

        const error = await failure(ordersService.cancelOrder(ORGANIZATION, 'order-1'))

        expect(error).toBe(providerError)
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('throws a 501 that is not a ProviderError as it came', async () => {
        const engineError = {
          status: 501,
          message: 'Not Implemented',
          response: { message: 'Not Implemented' },
        }
        customPromise.toPromise.mockRejectedValueOnce(engineError)

        const error = await failure(ordersService.cancelOrder(ORGANIZATION, 'order-1'))

        expect(error).toBe(engineError)
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
      })

      // The code alone is not the provider's refusal: only a ProviderError says it was the provider that answered
      it('throws a 501 that carries the code but is not a ProviderError as it came', async () => {
        const engineError = {
          name: 'HttpException',
          status: 501,
          message: 'Not Implemented',
          response: { code: 501, message: 'Not Implemented' },
        }
        customPromise.toPromise.mockRejectedValueOnce(engineError)

        const error = await failure(ordersService.cancelOrder(ORGANIZATION, 'order-1'))

        expect(error).toBe(engineError)
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
      })

      it("refuses another organization's order with 403, before anything is sent to the provider", async () => {
        const error = await failure(ordersService.cancelOrder({ id: 'org-2' } as any, 'order-1'))

        expect(error).toBeInstanceOf(ForbiddenException)
        expect(clientMock.send).not.toHaveBeenCalled()
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('marks the order CANCELLED and emits order:updated when the provider cancels', async () => {
        customPromise.toPromise.mockResolvedValueOnce(undefined)

        await ordersService.cancelOrder(ORGANIZATION, 'order-1')

        expect(ordersRepositoryMock.save).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'order-1', status: OrderStatus.CANCELLED }),
        )
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EventType.ORDER_UPDATED,
            data: expect.objectContaining({ orderId: 'order-1', status: OrderStatus.CANCELLED }),
          }),
        )
      })
    })

    describe('cancelOrderTests()', () => {
      const cancel = async (): Promise<void> =>
        await ordersService.cancelOrderTests({
          orderId: 'order-1',
          tests: [{ code: 'T2' } as any],
          organizationId: 'org-1',
        })

      it('answers 409 with CANCELLATION_NOT_SUPPORTED, naming the provider, when the provider cannot cancel', async () => {
        customPromise.toPromise.mockRejectedValueOnce(
          notImplemented('Antech V6 API does not support cancelling individual tests.'),
        )

        const error = await failure(cancel())

        expect(error).toBeInstanceOf(ConflictException)
        expect(error.getStatus()).toEqual(409)
        expect(error.message).toEqual(
          'The provider antech-v6 does not support cancelling individual tests. The test was not cancelled.',
        )
        expect(error.getResponse().message).toEqual([CANCELLATION_NOT_SUPPORTED])
      })

      it('leaves the order as it was when the provider cannot cancel', async () => {
        customPromise.toPromise.mockRejectedValueOnce(
          notImplemented('Antech V6 API does not support cancelling individual tests.'),
        )

        await failure(cancel())

        expect(order.tests).toEqual([{ code: 'T1' }, { code: 'T2' }])
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
      })

      it("logs the provider's own words with the order", async () => {
        customPromise.toPromise.mockRejectedValueOnce(
          notImplemented('Antech V6 API does not support cancelling individual tests.'),
        )

        await failure(cancel())

        expect(warnSpy).toHaveBeenCalledWith(
          `The provider 'antech-v6' cannot cancel a test on order order-1 (accession req-1): "Antech V6 API does not support cancelling individual tests."`,
        )
      })

      it('throws any other provider error as it came', async () => {
        const providerError = overTheWire(
          new ProviderError({
            provider: 'zoetis',
            code: 404,
            message: 'Not Found',
            error: ['A request to /orders/ext-1/tests/T2 failed with 404 status code.'],
          }),
        )
        customPromise.toPromise.mockRejectedValueOnce(providerError)

        const error = await failure(cancel())

        expect(error).toBe(providerError)
        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
      })

      it("looks the order up in the caller's organization, and sends nothing when it is not there (404)", async () => {
        jest
          .spyOn(ordersService, 'findOne')
          .mockRejectedValueOnce(new NotFoundException('The order was not found'))

        const error = await failure(cancel())

        expect(error).toBeInstanceOf(NotFoundException)
        expect(ordersService.findOne).toHaveBeenCalledWith(
          expect.objectContaining({
            options: expect.objectContaining({
              where: {
                id: 'order-1',
                integration: { providerConfiguration: { organizationId: 'org-1' } },
              },
            }),
          }),
        )
        expect(clientMock.send).not.toHaveBeenCalled()
      })

      it('saves the order when the provider cancels', async () => {
        customPromise.toPromise.mockResolvedValueOnce(undefined)

        await cancel()

        expect(ordersRepositoryMock.save).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('handleExternalOrders()', () => {
    it('should update order in error status', async () => {
      const externalOrders: ExternalOrdersEventData = FileUtils.loadFile(
        'test/external_orders/external_orders-in_error.json',
      )
      jest.spyOn(ordersService, 'findOrdersByExternalIds').mockResolvedValueOnce([
        {
          externalId: externalOrders.orders[0].externalId,
          status: 'SUBMITTED',
        } as unknown as Order,
      ])
      await ordersService.handleExternalOrders(externalOrders)

      expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EventType.ORDER_UPDATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              status: 'ERROR',
              notes: externalOrders.orders[0].notes,
            }),
          }),
        }),
      )
    })
    it('should handle multiple orders in error status', async () => {
      const externalOrders: ExternalOrdersEventData = FileUtils.loadFile(
        'test/external_orders/external_orders-multiple_in_error.json.json',
      )
      jest.spyOn(ordersService, 'findOrdersByExternalIds').mockResolvedValueOnce([
        {
          externalId: externalOrders.orders[0].externalId,
          status: 'SUBMITTED',
        },
        {
          externalId: externalOrders.orders[1].externalId,
          status: 'SUBMITTED',
        },
        {
          externalId: externalOrders.orders[2].externalId,
          status: 'SUBMITTED',
        },
        {
          externalId: externalOrders.orders[3].externalId,
          status: 'SUBMITTED',
        },
      ] as Order[])
      await ordersService.handleExternalOrders(externalOrders)
      expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(externalOrders.orders.length)
      expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EventType.ORDER_UPDATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              status: 'ERROR',
              notes: externalOrders.orders[0].notes,
            }),
          }),
        }),
      )
      expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: EventType.ORDER_UPDATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              status: 'ERROR',
              notes: externalOrders.orders[1].notes,
            }),
          }),
        }),
      )
    })
    describe('Antech', () => {
      const initialOrders = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', 'test', 'antech', 'orders-01.json'),
          'utf8',
        ),
      )
      const updatedOrders = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', 'test', 'antech', 'orders-02.json'),
          'utf8',
        ),
      )

      it('should create/update Antech orders', async () => {
        // 1. Create new orders
        // Setup: do not find existing orders, create new ones
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue(null)
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.create.mockImplementation((item) => Object.assign(new Order(), item))
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (entities) => entities)

        await ordersService.handleExternalOrders({
          integrationId: '1',
          orders: JSON.parse(JSON.stringify(initialOrders)),
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(initialOrders.length)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_CREATED,
          }),
        )
        eventsServiceMock.addEvent.mockClear()

        // 2. Update existing orders
        // Setup: find existing orders, update them
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce(initialOrders)

        await ordersService.handleExternalOrders({
          integrationId: '1',
          orders: JSON.parse(JSON.stringify(updatedOrders)),
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(updatedOrders.length)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
          }),
        )
        eventsServiceMock.addEvent.mockClear()

        // 3. Should not update orders if with no new data
        // Setup: find existing orders, skip update
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce(updatedOrders)

        await ordersService.handleExternalOrders({
          integrationId: '1',
          orders: JSON.parse(JSON.stringify(initialOrders)),
        })

        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
      })
    })

    describe('manifest handling', () => {
      const orderWithManifest = [
        {
          externalId: '125603216',
          status: 'SUBMITTED',
          tests: [{ code: 'T805' }],
          manifest: { uri: 'https://example.com/manifest' },
          submissionUri: 'https://example.com/order',
          editable: false,
        },
      ]

      it('should attach manifest to new orders', async () => {
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue(null)
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.create.mockImplementation((item) => Object.assign(new Order(), item))
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (entities) => entities)

        await ordersService.handleExternalOrders({
          integrationId: '1',
          orders: JSON.parse(JSON.stringify(orderWithManifest)),
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EventType.ORDER_CREATED,
            data: expect.objectContaining({
              order: expect.objectContaining({
                manifest: { uri: expect.any(String) },
              }),
            }),
          }),
        )
      })

      it('should attach manifest when updating existing orders', async () => {
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([
          {
            externalId: orderWithManifest[0].externalId,
            status: 'SUBMITTED',
          } as Order,
        ])
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (entities) => entities)

        await ordersService.handleExternalOrders({
          integrationId: '1',
          orders: JSON.parse(JSON.stringify(orderWithManifest)),
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EventType.ORDER_UPDATED,
            data: expect.objectContaining({
              order: expect.objectContaining({
                manifest: { uri: expect.any(String) },
              }),
            }),
          }),
        )
      })

      it('should not attach manifest if none provided', async () => {
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue(null)
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.create.mockImplementation((item) => Object.assign(new Order(), item))
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (entities) => entities)

        const orderWithoutManifest = [
          {
            externalId: '999',
            status: 'SUBMITTED',
            tests: [],
          },
        ]

        await ordersService.handleExternalOrders({
          integrationId: '1',
          orders: JSON.parse(JSON.stringify(orderWithoutManifest)),
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EventType.ORDER_CREATED,
            data: expect.objectContaining({
              order: expect.not.objectContaining({
                manifest: expect.anything(),
              }),
            }),
          }),
        )
      })

      // Regression for https://github.com/nominal-systems/dmi-api/issues/409
      // A provider that delivers an order again with the manifest it already has must cost no
      // order write (which would store the PDF again) and no order:updated event. A provider may
      // render the same order form anew on every fetch, so with a uri the data is not compared.
      describe('redelivery of a stored order (issue #409)', () => {
        const URI = 'https://lab.example/LabOrders/TRF/ACC-409'
        const FORM = 'JVBERi0xLjQKJcfsj6IK'
        // The same order form, fetched and rendered again
        const FORM_RENDERED_AGAIN = 'JVBERi0xLjQKJeLjz9MK'
        const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex')
        // The stored manifest as the manifest queries read it: its uri and content type, and its
        // data as the digest MySQL computes
        const storedManifestRow = (
          orderId: string,
          { uri = URI, data = FORM }: { uri?: string | null; data?: string } = {},
        ): unknown => ({ orderId, uri, contentType: 'application/pdf', dataDigest: sha256(data) })
        const manifest = ({
          uri = URI,
          data = FORM,
          contentType = 'application/pdf',
        }: { uri?: string | null; data?: string; contentType?: string } = {}): unknown => ({
          contentType,
          data,
          ...(uri != null ? { uri } : {}),
        })
        const storedOrder = (id: string, externalId: string, status: OrderStatus): Order =>
          ({
            id,
            externalId,
            status,
            notes: null,
            patient: { id: `patient-${id}`, name: 'Rex', identifier: [] },
            client: { id: `client-${id}`, lastName: 'Anderson', identifier: [] },
            veterinarian: { id: `veterinarian-${id}`, lastName: 'Vetson' },
            tests: [{ code: 'T805' }],
          }) as unknown as Order
        const delivered = (externalId: string, status: OrderStatus, withManifest: unknown): unknown => ({
          externalId,
          status,
          patient: { name: 'Rex', sex: 'M', species: 'Canine' },
          client: { firstName: 'Alice', lastName: 'Anderson' },
          veterinarian: { lastName: 'Vetson' },
          tests: [{ code: 'T805' }],
          manifest: withManifest,
        })
        const deliver = async (
          stored: Order[],
          storedManifests: unknown[],
          externalOrders: unknown[],
        ): Promise<void> => {
          jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce(stored)
          jest
            .spyOn(ordersRepositoryMock, 'createQueryBuilder')
            .mockImplementation(() => rawQueryBuilder(storedManifests) as any)
          await ordersService.handleExternalOrders({
            integrationId: 'integration-409',
            orders: externalOrders as ExternalOrdersEventData['orders'],
          })
        }
        const expectOneOrderUpdated = (withManifest: unknown): void => {
          expect(ordersRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              type: EventType.ORDER_UPDATED,
              data: expect.objectContaining({
                order: expect.objectContaining({ manifest: withManifest }),
              }),
            }),
          )
        }

        it('should neither save nor emit order:updated for the order form it has, rendered anew', async () => {
          const log = jest.spyOn((ordersService as any).logger, 'log')

          await deliver(
            [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
            [storedManifestRow('order-1')],
            [delivered('ACC-409', OrderStatus.SUBMITTED, manifest({ data: FORM_RENDERED_AGAIN }))],
          )

          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
          // The uri decides: the stored data is not read
          expect(ordersRepositoryMock.createQueryBuilder).toHaveBeenCalledTimes(1)
          expect(log).toHaveBeenCalledWith(
            'Got 1 external orders: 0 created, 0 updated, 1 orders unchanged (integration integration-409)',
          )
        })

        it('should save and emit one order:updated for a manifest the order does not have', async () => {
          await deliver(
            [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
            [],
            [delivered('ACC-409', OrderStatus.SUBMITTED, manifest())],
          )

          expectOneOrderUpdated(manifest())
        })

        it('should save and emit one order:updated for a manifest with another uri', async () => {
          const otherForm = manifest({ uri: 'https://lab.example/LabOrders/TRF/ACC-409-2' })

          await deliver(
            [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
            [storedManifestRow('order-1')],
            [delivered('ACC-409', OrderStatus.SUBMITTED, otherForm)],
          )

          expectOneOrderUpdated(otherForm)
        })

        it('should save and emit one order:updated for a manifest with another content type', async () => {
          const otherType = manifest({ contentType: 'image/png' })

          await deliver(
            [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
            [storedManifestRow('order-1')],
            [delivered('ACC-409', OrderStatus.SUBMITTED, otherType)],
          )

          expectOneOrderUpdated(otherType)
        })

        it('should neither save nor emit order:updated for a manifest without a uri and with the data stored', async () => {
          await deliver(
            [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
            [storedManifestRow('order-1', { uri: null })],
            [delivered('ACC-409', OrderStatus.SUBMITTED, manifest({ uri: null }))],
          )

          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
          // Without a uri the data decides: its stored digest is read
          expect(ordersRepositoryMock.createQueryBuilder).toHaveBeenCalledTimes(2)
        })

        it('should save and emit one order:updated for a manifest without a uri whose data differs', async () => {
          const otherData = manifest({ uri: null, data: FORM_RENDERED_AGAIN })

          await deliver(
            [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
            [storedManifestRow('order-1', { uri: null })],
            [delivered('ACC-409', OrderStatus.SUBMITTED, otherData)],
          )

          expectOneOrderUpdated(otherData)
        })

        it('should emit one order:updated, for the status change, when both are delivered with the order form they have', async () => {
          const log = jest.spyOn((ordersService as any).logger, 'log')

          await deliver(
            [
              storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED),
              storedOrder('order-2', 'ACC-410', OrderStatus.SUBMITTED),
            ],
            [storedManifestRow('order-1'), storedManifestRow('order-2')],
            [
              delivered('ACC-409', OrderStatus.COMPLETED, manifest({ data: FORM_RENDERED_AGAIN })),
              delivered('ACC-410', OrderStatus.SUBMITTED, manifest({ data: FORM_RENDERED_AGAIN })),
            ],
          )

          expect(ordersRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              type: EventType.ORDER_UPDATED,
              data: expect.objectContaining({ orderId: 'order-1', status: OrderStatus.COMPLETED }),
            }),
          )
          expect(log).toHaveBeenCalledWith(
            'Got 2 external orders: 0 created, 1 updated, 1 orders unchanged (integration-409, integration integration-409)',
          )
        })
      })
    })

    // Notes alone are no update: updateOrder writes them, and they are saved with another change
    describe('an order delivered with other notes (issue #409)', () => {
      const storedOrder = (id: string, externalId: string, status: OrderStatus): Order =>
        ({
          id,
          externalId,
          status,
          notes: null,
          patient: { id: `patient-${id}`, name: 'Rex', identifier: [] },
          client: { id: `client-${id}`, lastName: 'Anderson', identifier: [] },
          veterinarian: { id: `veterinarian-${id}`, lastName: 'Vetson' },
          tests: [{ code: 'T805' }],
        }) as unknown as Order
      const delivered = (externalId: string, status: OrderStatus, notes: string): unknown => ({
        externalId,
        status,
        patient: { name: 'Rex', sex: 'M', species: 'Canine' },
        client: { firstName: 'Alice', lastName: 'Anderson' },
        veterinarian: { lastName: 'Vetson' },
        tests: [{ code: 'T805' }],
        notes,
      })
      const deliver = async (stored: Order[], externalOrders: unknown[]): Promise<void> => {
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce(stored)
        await ordersService.handleExternalOrders({
          integrationId: 'integration-409',
          orders: externalOrders as ExternalOrdersEventData['orders'],
        })
      }

      it('should neither save nor emit order:updated for an order that differs only in its notes', async () => {
        await deliver(
          [storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED)],
          [delivered('ACC-409', OrderStatus.SUBMITTED, '')],
        )

        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
      })

      it('should save the notes with a status change, and only for the order that changed', async () => {
        const saved: unknown[] = []
        jest.spyOn(ordersRepositoryMock, 'save').mockImplementation(async (order: any) => {
          saved.push({ id: order.id, notes: order.notes })
          return order
        })

        await deliver(
          [
            storedOrder('order-1', 'ACC-409', OrderStatus.SUBMITTED),
            storedOrder('order-2', 'ACC-410', OrderStatus.SUBMITTED),
          ],
          [
            delivered('ACC-409', OrderStatus.SUBMITTED, 'Collected after fasting'),
            delivered('ACC-410', OrderStatus.COMPLETED, 'Repeat sample'),
          ],
        )

        expect(saved).toEqual([{ id: 'order-2', notes: 'Repeat sample' }])
        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            type: EventType.ORDER_UPDATED,
            data: expect.objectContaining({ orderId: 'order-2' }),
          }),
        )
      })
    })

    describe('concurrent creation (issue #320)', () => {
      it('should serialize order creation with a named lock per (integrationId, externalId)', async () => {
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue(null)
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.create.mockImplementation((item) => Object.assign(new Order(), item))
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (entities) => entities)

        await ordersService.handleExternalOrders({
          integrationId: 'integration-1',
          orders: [{ externalId: '123', status: 'SUBMITTED', tests: [] }] as any,
        })

        expect(namedLockServiceMock.withLock).toHaveBeenCalledWith(
          'order:integration-1:123',
          expect.any(Function),
        )
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({ type: EventType.ORDER_CREATED }),
        )
      })

      it('should not create a duplicate order when it was created concurrently', async () => {
        // Batch lookup misses the order, but the re-check under the lock finds it:
        // another handler created it while this one was waiting for the lock.
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue({
          id: 'winner-order',
          externalId: '123',
        } as Order)

        await ordersService.handleExternalOrders({
          integrationId: 'integration-1',
          orders: [{ externalId: '123', status: 'SUBMITTED', tests: [] }] as any,
        })

        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
      })

      it('should leave the order out, not treat it as missing, when its re-check fails with a transient error', async () => {
        // A transient error during the re-check under the lock is NOT "order
        // missing": proceeding would insert a duplicate of an order that may
        // already exist (issue #320 review). The order is logged and left out
        // instead, like any order that cannot be saved (issue #411).
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockRejectedValueOnce(new Error('connection lost'))
        const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)

        try {
          await ordersService.handleExternalOrders({
            integrationId: 'integration-1',
            orders: [{ externalId: '123', status: 'SUBMITTED', tests: [] }] as any,
          })

          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
          expect(errorSpy).toHaveBeenCalledWith(
            expect.stringMatching(/^Could not create order 123 .*: connection lost$/),
            expect.any(String),
          )
        } finally {
          errorSpy.mockRestore()
        }
      })
    })

    describe('one order that cannot be saved (issue #411)', () => {
      const INTEGRATION_ID = 'integration-1'
      const PROVIDER_ID = 'wisdom-panel'
      const practice = { id: 'practice-1' }
      // What MySQL answers for a client without a last name, as TypeORM surfaces it
      const nullLastName = (): QueryFailedError =>
        new QueryFailedError('INSERT INTO `client` ...', [], new Error("Column 'lastName' cannot be null"))

      const defaultFindById = integrationsServiceMock.findById.getMockImplementation()
      let errorSpy: jest.SpyInstance
      let logSpy: jest.SpyInstance
      let debugSpy: jest.SpyInstance

      const externalOrder = (externalId: string, status = 'SUBMITTED'): any => ({
        externalId,
        status,
        patient: { name: `Pet ${externalId}`, sex: 'female', species: 'cat' },
        client: { firstName: 'Sam', lastName: 'Poe' },
        tests: [{ code: 'KIT' }],
        veterinarian: { firstName: 'Kim Vet' },
      })
      // An order dmi already holds, SUBMITTED, so an external COMPLETED is an update
      const existingOrder = (externalId: string): Order =>
        ({
          id: `order-${externalId}`,
          externalId,
          status: 'SUBMITTED',
          patient: { name: `Pet ${externalId}` },
          client: { lastName: 'Poe' },
          veterinarian: { firstName: 'Kim Vet' },
          tests: [{ code: 'KIT' }],
        }) as unknown as Order
      const handle = async (orders: any[]): Promise<void> =>
        await ordersService.handleExternalOrders({ integrationId: INTEGRATION_ID, orders })

      // Every save gives the order an id, except for the orders named, whose save fails
      const failSavesOf = (...externalIds: string[]): void => {
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (order: Order) => {
          if (externalIds.includes(order.externalId)) throw nullLastName()
          return Object.assign(order, { id: order.id ?? `order-${order.externalId}` })
        })
      }
      const savedExternalIds = (): string[] =>
        (ordersRepositoryMock.save as jest.Mock).mock.calls.map(([order]) => order.externalId)
      const events = (): Array<{ type: string, orderId: string }> =>
        eventsServiceMock.addEvent.mock.calls.map(([event]) => ({ type: event.type, orderId: event.data.orderId }))
      const errorMessages = (): string[] => errorSpy.mock.calls.map(([message]) => message)
      const summaries = (): string[] =>
        logSpy.mock.calls.map(([message]) => message).filter((message) => String(message).startsWith('Got '))
      const debugSummaries = (): string[] =>
        debugSpy.mock.calls.map(([message]) => message).filter((message) => String(message).startsWith('Got '))

      beforeEach(() => {
        integrationsServiceMock.findById.mockImplementation(async (id: string) => ({
          id,
          providerConfiguration: { providerId: PROVIDER_ID },
          practice,
        }))
        jest.spyOn(ordersRepositoryMock, 'find').mockResolvedValueOnce([])
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue(null)
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.create.mockImplementation((item) => Object.assign(new Order(), item))
        failSavesOf()
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
        logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
        debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
      })

      afterEach(() => {
        errorSpy.mockRestore()
        logSpy.mockRestore()
        debugSpy.mockRestore()
        integrationsServiceMock.findById.mockImplementation(defaultFindById)
        // clearAllMocks() keeps implementations: drop the ones these tests program
        eventsServiceMock.addEvent.mockReset()
      })

      it('creates and announces the orders before and after a new order whose save fails, and logs that one', async () => {
        failSavesOf('B')

        await handle([externalOrder('A'), externalOrder('B'), externalOrder('C')])

        expect(savedExternalIds()).toEqual(['A', 'B', 'C'])
        expect(events()).toEqual([
          { type: EventType.ORDER_CREATED, orderId: 'order-A' },
          { type: EventType.ORDER_CREATED, orderId: 'order-C' },
        ])
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy).toHaveBeenCalledWith(
          `Could not create order B from ${PROVIDER_ID} (integration ${INTEGRATION_ID}), left it out of the batch: Column 'lastName' cannot be null`,
          expect.stringContaining("Column 'lastName' cannot be null"),
        )
        expect(summaries()).toEqual(['Got 3 external orders: 2 created, 0 updated, 0 orders unchanged, 1 failed (wisdom-panel, integration integration-1)'])
      })

      it('saves and announces the other updates when one update cannot be saved, and logs that one', async () => {
        ;(ordersRepositoryMock.find as jest.Mock)
          .mockReset()
          .mockResolvedValueOnce([existingOrder('X'), existingOrder('Y'), existingOrder('Z')])
        failSavesOf('Y')

        await handle([externalOrder('X', 'COMPLETED'), externalOrder('Y', 'COMPLETED'), externalOrder('Z', 'COMPLETED')])

        expect(savedExternalIds()).toEqual(['X', 'Y', 'Z'])
        expect(events()).toEqual([
          { type: EventType.ORDER_UPDATED, orderId: 'order-X' },
          { type: EventType.ORDER_UPDATED, orderId: 'order-Z' },
        ])
        expect(eventsServiceMock.addEvent.mock.calls.map(([event]) => event.data.status)).toEqual([
          'COMPLETED',
          'COMPLETED',
        ])
        expect(errorSpy).toHaveBeenCalledTimes(1)
        expect(errorSpy).toHaveBeenCalledWith(
          `Could not update order Y from ${PROVIDER_ID} (integration ${INTEGRATION_ID}), left it out of the batch: Column 'lastName' cannot be null`,
          expect.stringContaining("Column 'lastName' cannot be null"),
        )
        expect(summaries()).toEqual(['Got 3 external orders: 0 created, 2 updated, 0 orders unchanged, 1 failed (wisdom-panel, integration integration-1)'])
      })

      it('logs every order and counts them all when no order of the batch can be saved', async () => {
        ;(ordersRepositoryMock.find as jest.Mock).mockReset().mockResolvedValueOnce([existingOrder('X')])
        failSavesOf('A', 'X')

        await handle([externalOrder('A'), externalOrder('X', 'COMPLETED')])

        expect(savedExternalIds()).toEqual(['A', 'X'])
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
        expect(errorMessages()).toEqual([
          expect.stringMatching(/^Could not create order A from wisdom-panel /),
          expect.stringMatching(/^Could not update order X from wisdom-panel /),
        ])
        expect(summaries()).toEqual(['Got 2 external orders: 0 created, 0 updated, 0 orders unchanged, 2 failed (wisdom-panel, integration integration-1)'])
      })

      it('names the cause when what a save throws is not an Error, and goes on with the batch', async () => {
        // @ts-expect-error: compiler type error
        ordersRepositoryMock.save.mockImplementation(async (order: Order) => {
          if (order.externalId === 'B') throw 'deadlock found when trying to get lock'
          if (order.externalId === 'C') throw null
          return Object.assign(order, { id: `order-${order.externalId}` })
        })

        await handle([externalOrder('A'), externalOrder('B'), externalOrder('C'), externalOrder('D')])

        expect(events()).toEqual([
          { type: EventType.ORDER_CREATED, orderId: 'order-A' },
          { type: EventType.ORDER_CREATED, orderId: 'order-D' },
        ])
        // The cause is in the line; there is no stack to pass
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not create order B from ${PROVIDER_ID} (integration ${INTEGRATION_ID}), left it out of the batch: deadlock found when trying to get lock`,
            undefined,
          ],
          [
            `Could not create order C from ${PROVIDER_ID} (integration ${INTEGRATION_ID}), left it out of the batch: null`,
            undefined,
          ],
        ])
        expect(summaries()).toEqual(['Got 4 external orders: 2 created, 0 updated, 0 orders unchanged, 2 failed (wisdom-panel, integration integration-1)'])
      })

      it('logs the summary at debug, as before, for a batch whose new orders were all created concurrently', async () => {
        // The batch lookup misses both orders, and the re-check under each lock finds it: another
        // handler created them meanwhile, so this batch changes nothing
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValue({ id: 'winner', externalId: 'A' } as Order)

        await handle([externalOrder('A'), externalOrder('B')])

        expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
        expect(errorSpy).not.toHaveBeenCalled()
        expect(summaries()).toEqual([])
        expect(debugSummaries()).toEqual(['Got 2 external orders: 0 created, 0 updated, 0 orders unchanged (wisdom-panel, integration integration-1)'])
      })

      it('leaves out, and never inserts, an order whose re-check fails with a transient error, and creates the rest (issue #320)', async () => {
        // Only "not found" means missing: an order whose re-check under the lock fails for another
        // reason may exist already, so inserting it could duplicate it
        jest.spyOn(ordersService, 'findOneByExternalId').mockImplementation(async (externalId: string) => {
          if (externalId === 'B') throw new Error('connection lost')
          throw new NotFoundException('The order was not found')
        })

        await handle([externalOrder('A'), externalOrder('B'), externalOrder('C')])

        expect(savedExternalIds()).toEqual(['A', 'C'])
        expect(events()).toEqual([
          { type: EventType.ORDER_CREATED, orderId: 'order-A' },
          { type: EventType.ORDER_CREATED, orderId: 'order-C' },
        ])
        expect(errorMessages()).toEqual([
          `Could not create order B from ${PROVIDER_ID} (integration ${INTEGRATION_ID}), left it out of the batch: connection lost`,
        ])
        expect(summaries()).toEqual(['Got 3 external orders: 2 created, 0 updated, 0 orders unchanged, 1 failed (wisdom-panel, integration integration-1)'])
      })

      it('goes on with the batch when the order:created or order:updated event of a saved order cannot be recorded', async () => {
        ;(ordersRepositoryMock.find as jest.Mock)
          .mockReset()
          .mockResolvedValueOnce([existingOrder('X'), existingOrder('Y')])
        eventsServiceMock.addEvent.mockImplementation(async (event) => {
          const refused =
            (event.type === EventType.ORDER_CREATED && event.data.orderId === 'order-A') ||
            (event.type === EventType.ORDER_UPDATED && event.data.orderId === 'order-X')
          if (refused) throw new Error('event store unavailable')
        })

        await handle([
          externalOrder('A'),
          externalOrder('B'),
          externalOrder('X', 'COMPLETED'),
          externalOrder('Y', 'COMPLETED'),
        ])

        // Every order is saved, and every event is attempted
        expect(savedExternalIds()).toEqual(['A', 'B', 'X', 'Y'])
        expect(events()).toEqual([
          { type: EventType.ORDER_CREATED, orderId: 'order-A' },
          { type: EventType.ORDER_CREATED, orderId: 'order-B' },
          { type: EventType.ORDER_UPDATED, orderId: 'order-X' },
          { type: EventType.ORDER_UPDATED, orderId: 'order-Y' },
        ])
        expect(errorMessages()).toEqual([
          expect.stringMatching(/^Could not record or deliver the 'order:created' event for order order-A .*: event store unavailable$/),
          expect.stringMatching(/^Could not record or deliver the 'order:updated' event for order order-X .*: event store unavailable$/),
        ])
        // The orders were saved: an event that could not be recorded fails no order
        expect(summaries()).toEqual(['Got 4 external orders: 2 created, 2 updated, 0 orders unchanged (wisdom-panel, integration integration-1)'])
      })

      it('changes nothing for a batch in which every order is saved: the same events and the same summary line', async () => {
        ;(ordersRepositoryMock.find as jest.Mock).mockReset().mockResolvedValueOnce([existingOrder('X')])

        await handle([externalOrder('A'), externalOrder('B'), externalOrder('X', 'COMPLETED')])

        const event = (type: EventType, orderId: string, extra: Record<string, unknown> = {}): unknown => ({
          namespace: EventNamespace.ORDERS,
          type,
          providerId: PROVIDER_ID,
          practiceId: practice.id,
          integrationId: INTEGRATION_ID,
          accessionId: undefined,
          data: { practice, orderId, ...extra, order: expect.objectContaining({ id: orderId }) },
        })
        expect(eventsServiceMock.addEvent.mock.calls.map(([dto]) => dto)).toEqual([
          event(EventType.ORDER_CREATED, 'order-A'),
          event(EventType.ORDER_CREATED, 'order-B'),
          event(EventType.ORDER_UPDATED, 'order-X', { status: 'COMPLETED' }),
        ])
        expect(savedExternalIds()).toEqual(['A', 'B', 'X'])
        expect(integrationsServiceMock.findById).toHaveBeenCalledTimes(1)
        expect(errorSpy).not.toHaveBeenCalled()
        expect(summaries()).toEqual(['Got 3 external orders: 2 created, 1 updated, 0 orders unchanged (wisdom-panel, integration integration-1)'])
      })
    })
  })

  describe('findOrdersByExternalIds()', () => {
    it('should scope the lookup by integration when known (issue #320)', async () => {
      await ordersService.findOrdersByExternalIds(['A-1'], 'integration-1')

      expect(ordersRepositoryMock.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: [
            { externalId: In(['A-1']), integrationId: 'integration-1' },
            { requisitionId: In(['A-1']), integrationId: 'integration-1' },
          ],
        }),
      )
    })

    it('should keep the global lookup when no integration is given', async () => {
      await ordersService.findOrdersByExternalIds(['A-1'])

      expect(ordersRepositoryMock.find).toHaveBeenCalledWith(
        expect.objectContaining({
          where: [{ externalId: In(['A-1']) }, { requisitionId: In(['A-1']) }],
        }),
      )
    })
  })

  describe('handleExternalOrderResults()', () => {
    describe('IDEXX', () => {
      const results01: ProviderResult[] = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', 'test', 'idexx', 'results-01.json'),
          'utf8',
        ),
      )
      const resultsDropNRun01: ProviderResult[] = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', 'test', 'idexx', 'results-drop-n-run-02.json'),
          'utf8',
        ),
      )

      it('should handle results for orphan orders', async () => {
        await ordersService.handleExternalOrderResults({
          integrationId: 'idexx',
          results: results01,
        })
      })
      it('should skip order results with no order ID', async () => {
        await ordersService.handleExternalOrderResults({
          integrationId: 'idexx',
          results: resultsDropNRun01,
        })
        expect(ordersRepositoryMock.findOne).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
      })
    })
    describe('Antech', () => {
      const order = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', 'test', 'antech', 'orders-03.json'),
          'utf8',
        ),
      )
      const result = JSON.parse(
        fs.readFileSync(
          path.join(__dirname, '..', '..', 'test', 'antech', 'results-03.json'),
          'utf8',
        ),
      )
      it('should update order with result order info', async () => {
        jest.spyOn(ordersRepositoryMock, 'findOne').mockResolvedValueOnce(order[0])
        await ordersService.handleExternalOrderResults({
          integrationId: 'idexx',
          results: result,
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
            data: expect.objectContaining({
              order: expect.objectContaining({
                client: {
                  firstName: 'Graciela',
                  lastName: 'Romero',
                },
                editable: false,
                externalId: '125603216',
                manifest: {
                  uri: 'https://URL/LabOrders/PDFPIMS?accessToken=1234567890&ClinicAccessionID=125603216&IsView=1',
                },
                patient: {
                  breed: 'Pomeranian',
                  name: 'ZEUS',
                  sex: 'CM',
                  species: 'Canine',
                },
                status: 'COMPLETED',
                submissionUri:
                  'https://URL/views/order.html?accessToken=1234567890&ClinicAccessionID=125603216',
                tests: [
                  {
                    code: 'T805',
                  },
                ],
                veterinarian: {
                  firstName: 'Banfield',
                  lastName: 'Staff',
                },
              }),
            }),
          }),
        )
      })
    })

    // Regression for https://github.com/nominal-systems/dmi-api/issues/412
    // Each order in a batch is handled on its own: an order that cannot be updated must not
    // stop the others, and must leave an error line that names it instead of vanishing.
    describe('an order that cannot be updated (issue #412)', () => {
      const INTEGRATION_ID = 'integration-412'
      const PROVIDER_ID = 'antech-v6'

      let stored: Map<string, Order>
      let errorSpy: jest.SpyInstance
      let logSpy: jest.SpyInstance
      let debugSpy: jest.SpyInstance
      let warnSpy: jest.SpyInstance

      // A database error as TypeORM surfaces it: the driver's error wrapped, its fields copied
      const queryFailed = (message: string, fields: Record<string, unknown>): QueryFailedError =>
        new QueryFailedError('SELECT 1', [], Object.assign(new Error(message), fields))

      const completedResult = (orderId: string): ProviderResult =>
        ({
          id: `result-${orderId}`,
          orderId,
          status: ResultStatus.COMPLETED,
          testResults: [],
        }) as unknown as ProviderResult

      // Submitted orders, found by external ID the way findOneByExternalId asks for them
      const findStored = async (options: any): Promise<Order | null> =>
        stored.get(options.where[0].externalId) ?? null
      const storeOrders = (externalIds: string[]): void => {
        stored = new Map(
          externalIds.map((externalId) => [
            externalId,
            {
              id: `order-${externalId}`,
              integrationId: INTEGRATION_ID,
              externalId,
              status: OrderStatus.SUBMITTED,
            } as unknown as Order,
          ]),
        )
        jest.spyOn(ordersRepositoryMock, 'findOne').mockImplementation(findStored as any)
      }

      // The save of one order fails with the value given; the others are saved
      const failSaveOf = (externalId: string, thrown: unknown): jest.SpyInstance =>
        jest.spyOn(ordersRepositoryMock, 'save').mockImplementation((async (order: Order) => {
          if (order.externalId === externalId) return await Promise.reject(thrown)
          return order
        }) as any)

      const handleResults = async (orderIds: string[]): Promise<void> =>
        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_ID,
          results: orderIds.map(completedResult),
        })

      const updatedEvents = (): Array<{ orderId: string; status: string }> =>
        eventsServiceMock.addEvent.mock.calls
          .map(([event]) => event)
          .filter((event) => event.type === EventType.ORDER_UPDATED)
          .map((event) => ({ orderId: event.data.orderId, status: event.data.status }))

      beforeEach(() => {
        jest.spyOn(integrationsServiceMock, 'findById').mockResolvedValueOnce({
          id: INTEGRATION_ID,
          providerConfiguration: { providerId: PROVIDER_ID },
          practice: { id: 'practice-412' },
        })
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
        logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
        debugSpy = jest.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined)
        warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      })

      afterEach(() => {
        errorSpy.mockRestore()
        logSpy.mockRestore()
        debugSpy.mockRestore()
        warnSpy.mockRestore()
      })

      it('logs an order whose save fails, and still updates and announces the rest of the batch', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])
        const deadlock = queryFailed('Deadlock found when trying to get lock; try restarting transaction', {
          code: 'ER_LOCK_DEADLOCK',
          errno: 1213,
        })
        const saveSpy = failSaveOf('ORD-412-2', deadlock)

        await handleResults(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])

        // Every order was tried, the one after the failure included...
        expect(saveSpy.mock.calls.map(([order]) => order.externalId)).toEqual([
          'ORD-412-1',
          'ORD-412-2',
          'ORD-412-3',
        ])
        // ...the other two were updated and announced...
        expect(updatedEvents()).toEqual([
          { orderId: 'order-ORD-412-1', status: OrderStatus.COMPLETED },
          { orderId: 'order-ORD-412-3', status: OrderStatus.COMPLETED },
        ])
        // ...and the failed one is logged with what identifies it, the error and its stack
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not update the order with external ID ORD-412-2 (order order-ORD-412-2) from its result (${PROVIDER_ID}, integration ${INTEGRATION_ID}): Deadlock found when trying to get lock; try restarting transaction`,
            deadlock.stack,
          ],
        ])
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 3 results from ${PROVIDER_ID}: 2 orders updated, 0 orders unchanged, 1 orders failed (integration integration-412)`],
        ])
      })

      it('logs and counts an order whose lookup fails for a reason other than not found', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-2'])
        const connectionLost = queryFailed('Connection lost: The server closed the connection.', {
          code: 'PROTOCOL_CONNECTION_LOST',
          fatal: true,
        })
        jest.spyOn(ordersRepositoryMock, 'findOne').mockImplementation((async (options: any) => {
          if (options.where[0].externalId === 'ORD-412-1') throw connectionLost
          return await findStored(options)
        }) as any)

        await handleResults(['ORD-412-1', 'ORD-412-2'])

        expect(updatedEvents()).toEqual([{ orderId: 'order-ORD-412-2', status: OrderStatus.COMPLETED }])
        expect(debugSpy).not.toHaveBeenCalledWith("Order ORD-412-1 doesn't exist in the system")
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not update the order with external ID ORD-412-1 from its result (${PROVIDER_ID}, integration ${INTEGRATION_ID}): Connection lost: The server closed the connection.`,
            connectionLost.stack,
          ],
        ])
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 2 results from ${PROVIDER_ID}: 1 orders updated, 0 orders unchanged, 1 orders failed (integration integration-412)`],
        ])
      })

      it('logs and counts an error from the save that carries a 404 status, not as "doesn\'t exist"', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-2'])
        // Only the lookup's NotFoundException means the order is missing
        const statusNotFound = Object.assign(new Error('Request failed with status code 404'), { status: 404 })
        failSaveOf('ORD-412-1', statusNotFound)

        await handleResults(['ORD-412-1', 'ORD-412-2'])

        expect(updatedEvents()).toEqual([{ orderId: 'order-ORD-412-2', status: OrderStatus.COMPLETED }])
        expect(debugSpy).not.toHaveBeenCalledWith("Order ORD-412-1 doesn't exist in the system")
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not update the order with external ID ORD-412-1 (order order-ORD-412-1) from its result (${PROVIDER_ID}, integration ${INTEGRATION_ID}): Request failed with status code 404`,
            statusNotFound.stack,
          ],
        ])
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 2 results from ${PROVIDER_ID}: 1 orders updated, 0 orders unchanged, 1 orders failed (integration integration-412)`],
        ])
      })

      it('logs a thrown string as the message, without a stack', async () => {
        storeOrders(['ORD-412-1'])
        failSaveOf('ORD-412-1', 'save refused')

        await handleResults(['ORD-412-1'])

        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not update the order with external ID ORD-412-1 (order order-ORD-412-1) from its result (${PROVIDER_ID}, integration ${INTEGRATION_ID}): save refused`,
            undefined,
          ],
        ])
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 1 results from ${PROVIDER_ID}: 0 orders updated, 0 orders unchanged, 1 orders failed (integration integration-412)`],
        ])
      })

      it('goes on past a thrown null in the middle of a batch, and updates and announces the rest', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])
        failSaveOf('ORD-412-2', null)

        await handleResults(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])

        expect(updatedEvents()).toEqual([
          { orderId: 'order-ORD-412-1', status: OrderStatus.COMPLETED },
          { orderId: 'order-ORD-412-3', status: OrderStatus.COMPLETED },
        ])
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not update the order with external ID ORD-412-2 (order order-ORD-412-2) from its result (${PROVIDER_ID}, integration ${INTEGRATION_ID}): null`,
            undefined,
          ],
        ])
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 3 results from ${PROVIDER_ID}: 2 orders updated, 0 orders unchanged, 1 orders failed (integration integration-412)`],
        ])
      })

      it('logs a result the identity guard refuses as a warning, neither as an error nor as failed', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-2'])
        // The stored order is another patient's than the one the result names
        Object.assign(stored.get('ORD-412-2') as Order, {
          patient: { name: 'Whiskers', identifier: [] },
          client: { lastName: 'Brown', identifier: [] },
        })
        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_ID,
          results: [
            completedResult('ORD-412-1'),
            {
              ...completedResult('ORD-412-2'),
              order: {
                externalId: 'ORD-412-2',
                status: OrderStatus.COMPLETED,
                patient: { name: 'Rex', identifier: [] },
                client: { lastName: 'Anderson', identifier: [] },
              },
            } as unknown as ProviderResult,
          ],
        })

        expect(warnSpy.mock.calls).toEqual([
          ['Skipping order update for order-ORD-412-2: patient/client mismatch (externalId=ORD-412-2)'],
        ])
        expect(updatedEvents()).toEqual([{ orderId: 'order-ORD-412-1', status: OrderStatus.COMPLETED }])
        expect(errorSpy).not.toHaveBeenCalled()
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 2 results from ${PROVIDER_ID}: 1 orders updated, 0 orders unchanged (integration integration-412)`],
        ])
      })

      it('logs an order that does not exist at debug, and neither as an error nor as failed', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-3'])

        await handleResults(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])

        expect(updatedEvents()).toEqual([
          { orderId: 'order-ORD-412-1', status: OrderStatus.COMPLETED },
          { orderId: 'order-ORD-412-3', status: OrderStatus.COMPLETED },
        ])
        expect(debugSpy).toHaveBeenCalledWith("Order ORD-412-2 doesn't exist in the system")
        expect(errorSpy).not.toHaveBeenCalled()
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 3 results from ${PROVIDER_ID}: 2 orders updated, 0 orders unchanged (integration integration-412)`],
        ])
      })

      it('keeps the summary line as it was when every order is updated', async () => {
        storeOrders(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])

        await handleResults(['ORD-412-1', 'ORD-412-2', 'ORD-412-3'])

        expect(updatedEvents()).toHaveLength(3)
        expect(errorSpy).not.toHaveBeenCalled()
        expect(logSpy.mock.calls).toEqual([
          [`external_order_results -> Got 3 results from ${PROVIDER_ID}: 3 orders updated, 0 orders unchanged (integration integration-412)`],
        ])
      })
    })

    // Regression for https://github.com/nominal-systems/dmi-api/issues/307
    // User-typed externalIds ("1", "1234", "jax", ...) collide across OUs.
    // findOneByExternalId matches by externalId globally, so a result for one
    // patient could resolve to a different patient's order at another OU and
    // emit a wrong-patient ORDER_UPDATED. The patient/client guard added in
    // PR #286 must skip the update when the resolved order does not match the
    // incoming result's integration/patient/client identity.
    describe('cross-OU externalId collision (issue #307)', () => {
      // Two orders at different OUs share the same user-typed externalId.
      // The incoming result legitimately belongs to integration A's patient.
      const SHARED_EXTERNAL_ID = '1'
      const INTEGRATION_A = 'integration-a'
      const INTEGRATION_B = 'integration-b'

      const buildIncomingResultForA = (): ProviderResult =>
        ({
          id: 'result-a',
          orderId: SHARED_EXTERNAL_ID,
          status: ResultStatus.COMPLETED,
          order: {
            externalId: SHARED_EXTERNAL_ID,
            status: OrderStatus.COMPLETED,
            patient: {
              name: 'Rex',
              species: 'Canine',
              sex: 'M',
              breed: 'Beagle',
              identifier: [],
            },
            client: { firstName: 'Alice', lastName: 'Anderson', identifier: [] },
            veterinarian: { firstName: 'Dana', lastName: 'Vetson' },
            tests: [],
            editable: false,
          },
          testResults: [
            {
              seq: 1,
              code: 'CBC',
              name: 'Complete Blood Count',
              items: [
                { seq: 1, code: 'HCT', name: 'Hematocrit', status: 'DONE', valueString: '45' },
              ],
            },
          ],
        }) as unknown as ProviderResult

      const buildExistingOrder = (
        integrationId: string,
        patientName: string,
        clientLastName: string,
      ): Order =>
        ({
          id: `order-${integrationId}`,
          integrationId,
          externalId: SHARED_EXTERNAL_ID,
          status: OrderStatus.SUBMITTED,
          patient: { name: patientName, identifier: [] },
          client: { lastName: clientLastName, identifier: [] },
        }) as unknown as Order

      it('does not update a colliding order belonging to a different OU/patient', async () => {
        // The global externalId lookup resolves to integration B's order, but
        // the incoming result carries integration A's patient identity.
        const orderB = buildExistingOrder(INTEGRATION_B, 'Whiskers', 'Brown')
        const statusBefore = orderB.status
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(orderB)
        const updateSpy = jest
          .spyOn(ordersService, 'updateOrderFromResults')
          .mockResolvedValue(false)

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_A,
          results: [buildIncomingResultForA()],
        })

        // B's order must be left untouched...
        expect(updateSpy).not.toHaveBeenCalled()
        expect(orderB.status).toBe(statusBefore)
        // ...and no wrong-patient ORDER_UPDATED event may be emitted.
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
          }),
        )
      })

      it('updates the matching order at the correct OU', async () => {
        // The global externalId lookup resolves to integration A's own order,
        // which matches the incoming result's patient/client identity.
        const orderA = buildExistingOrder(INTEGRATION_A, 'Rex', 'Anderson')
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(orderA)
        const updateSpy = jest
          .spyOn(ordersService, 'updateOrderFromResults')
          .mockResolvedValue(true)

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_A,
          results: [buildIncomingResultForA()],
        })

        // A's order is the one updated...
        expect(updateSpy).toHaveBeenCalledTimes(1)
        expect(updateSpy).toHaveBeenCalledWith(
          orderA,
          expect.objectContaining({ orderId: SHARED_EXTERNAL_ID }),
        )
        // ...and a correctly-scoped ORDER_UPDATED event is emitted for it.
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
            integrationId: INTEGRATION_A,
            data: expect.objectContaining({
              orderId: orderA.id,
              order: orderA,
            }),
          }),
        )
      })

      it('skips update for a stale same-OU orphan externalId reuse (pet-name-as-ID)', async () => {
        // Same OU and the patient/client coincide (the ID is the pet name), but
        // the existing orphan order was last touched outside the match window —
        // i.e. a different episode reusing the same externalId.
        const orderA = buildExistingOrder(INTEGRATION_A, 'Rex', 'Anderson')
        orderA.orphan = true // created from an orphan result
        orderA.updatedAt = new Date(Date.now() - 120 * 60_000)
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(orderA)
        const updateSpy = jest
          .spyOn(ordersService, 'updateOrderFromResults')
          .mockResolvedValue(true)

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_A,
          results: [buildIncomingResultForA()],
        })

        expect(updateSpy).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
          }),
        )
      })

      it('updates a recent same-OU orphan match within the window', async () => {
        const orderA = buildExistingOrder(INTEGRATION_A, 'Rex', 'Anderson')
        orderA.orphan = true // created from an orphan result
        orderA.updatedAt = new Date() // within the match window
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(orderA)
        const updateSpy = jest
          .spyOn(ordersService, 'updateOrderFromResults')
          .mockResolvedValue(true)

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_A,
          results: [buildIncomingResultForA()],
        })

        expect(updateSpy).toHaveBeenCalledTimes(1)
      })

      it('still updates a legitimate provider-fetched order (orphan=false) even when a day old', async () => {
        // #307 review #1: provider-fetched orders never set requisitionId; they
        // must NOT be treated as stale orphans, so slow lab results that arrive
        // hours/days later still reconcile to them.
        const orderA = buildExistingOrder(INTEGRATION_A, 'Rex', 'Anderson')
        orderA.orphan = false // provider-fetched / submitted — not an orphan
        orderA.updatedAt = new Date(Date.now() - 24 * 60 * 60_000)
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(orderA)
        const updateSpy = jest
          .spyOn(ordersService, 'updateOrderFromResults')
          .mockResolvedValue(true)

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_A,
          results: [buildIncomingResultForA()],
        })

        expect(updateSpy).toHaveBeenCalledTimes(1)
      })
    })

    // Regression for https://github.com/nominal-systems/dmi-api/issues/334
    // When the caller supplies no pims:patient:id, the engines send the order's
    // internal patient id as the provider's patient id and the provider echoes
    // it back; some result mappers stamp the echo as pims:patient:id, others
    // under their own identifier system. A pims:patient:id on one side only must
    // not keep a submitted order from advancing; two differing ids still must.
    describe('one-sided pims:patient:id (issue #334)', () => {
      const EXTERNAL_ID = 'ORD-334'
      const INTEGRATION_ID = 'integration-a'
      const ECHOED_PATIENT_ID = '3f1c2b9a-7d4e-4a6b-8c5d-2e9f0a1b3c4d'
      const PIMS_PATIENT_ID = 'PIMS-PATIENT-42'

      type IdentifierLike = { system: string; value: string }
      const pimsPatientId = (value: string): IdentifierLike[] => [
        { system: PimsIdentifiers.PatientID, value },
      ]

      const buildIncomingResult = (patientIdentifier: IdentifierLike[]): ProviderResult =>
        ({
          id: 'result-334',
          orderId: EXTERNAL_ID,
          status: ResultStatus.COMPLETED,
          order: {
            externalId: EXTERNAL_ID,
            status: OrderStatus.COMPLETED,
            patient: {
              name: 'Rex',
              species: 'Canine',
              sex: 'M',
              breed: 'Beagle',
              identifier: patientIdentifier,
            },
            client: { firstName: 'Alice', lastName: 'Anderson', identifier: [] },
            veterinarian: { firstName: 'Dana', lastName: 'Vetson' },
            tests: [],
            editable: false,
          },
          testResults: [
            {
              seq: 1,
              code: 'CBC',
              name: 'Complete Blood Count',
              items: [
                { seq: 1, code: 'HCT', name: 'Hematocrit', status: 'DONE', valueString: '45' },
              ],
            },
          ],
        }) as unknown as ProviderResult

      // A submitted order: not an orphan, correlated by its provider order id.
      const buildSubmittedOrder = (patientIdentifier: IdentifierLike[]): Order =>
        ({
          id: 'order-334',
          integrationId: INTEGRATION_ID,
          externalId: EXTERNAL_ID,
          status: OrderStatus.SUBMITTED,
          orphan: false,
          patient: { name: 'Rex', identifier: patientIdentifier },
          client: { lastName: 'Anderson', identifier: [] },
        }) as unknown as Order

      it('advances an order placed without a pims:patient:id when the result carries the echoed id as one', async () => {
        const order = buildSubmittedOrder([])
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(order)
        const updateSpy = jest.spyOn(ordersService, 'updateOrderFromResults')

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_ID,
          results: [buildIncomingResult(pimsPatientId(ECHOED_PATIENT_ID))],
        })

        expect(updateSpy).toHaveBeenCalledTimes(1)
        expect(updateSpy).toHaveBeenCalledWith(
          order,
          expect.objectContaining({ orderId: EXTERNAL_ID }),
        )
        expect(order.status).toBe(OrderStatus.COMPLETED)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
            integrationId: INTEGRATION_ID,
            data: expect.objectContaining({
              orderId: order.id,
              status: OrderStatus.COMPLETED,
            }),
          }),
        )
      })

      it('advances an order placed with a pims:patient:id when the result echoes it under the provider\'s own system', async () => {
        const order = buildSubmittedOrder(pimsPatientId(PIMS_PATIENT_ID))
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(order)
        const updateSpy = jest.spyOn(ordersService, 'updateOrderFromResults')

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_ID,
          results: [buildIncomingResult([{ system: 'antech:pet:id', value: PIMS_PATIENT_ID }])],
        })

        expect(updateSpy).toHaveBeenCalledTimes(1)
        expect(updateSpy).toHaveBeenCalledWith(
          order,
          expect.objectContaining({ orderId: EXTERNAL_ID }),
        )
        expect(order.status).toBe(OrderStatus.COMPLETED)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
            integrationId: INTEGRATION_ID,
            data: expect.objectContaining({
              orderId: order.id,
              status: OrderStatus.COMPLETED,
            }),
          }),
        )
      })

      it('still skips the update when both sides carry a pims:patient:id and they differ', async () => {
        const order = buildSubmittedOrder(pimsPatientId(PIMS_PATIENT_ID))
        jest.spyOn(ordersService, 'findOneByExternalId').mockResolvedValueOnce(order)
        const updateSpy = jest.spyOn(ordersService, 'updateOrderFromResults')

        await ordersService.handleExternalOrderResults({
          integrationId: INTEGRATION_ID,
          results: [buildIncomingResult(pimsPatientId(ECHOED_PATIENT_ID))],
        })

        expect(updateSpy).not.toHaveBeenCalled()
        expect(order.status).toBe(OrderStatus.SUBMITTED)
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(
          expect.objectContaining({
            namespace: EventNamespace.ORDERS,
            type: EventType.ORDER_UPDATED,
          }),
        )
      })
    })

    // Regression for https://github.com/nominal-systems/dmi-api/issues/409
    // A provider that delivers a result again, unchanged, must cost no order write and no
    // order:updated event.
    describe('redelivery of a stored result (issue #409)', () => {
      const INTEGRATION_ID = 'integration-409'

      const storedOrder = (status: OrderStatus): Order =>
        ({
          id: 'order-409',
          integrationId: INTEGRATION_ID,
          externalId: 'ACC-409',
          status,
          orphan: false,
          notes: null,
          patient: { id: 'patient-409', name: 'Rex', identifier: [] },
          client: { id: 'client-409', lastName: 'Anderson', identifier: [] },
          veterinarian: { id: 'veterinarian-409', lastName: 'Vetson' },
          tests: [{ code: 'CHEM' }, { code: 'HEM' }],
        }) as unknown as Order

      // A result that embeds its order, the stored tests listed once per test result
      const result = (status: string, orderStatus: OrderStatus): ProviderResult =>
        ({
          id: 'result-409',
          orderId: 'ACC-409',
          status,
          order: {
            externalId: 'ACC-409',
            status: orderStatus,
            patient: { name: 'Rex', species: 'Canine', sex: 'M' },
            client: { firstName: 'Alice', lastName: 'Anderson' },
            veterinarian: { lastName: 'Vetson' },
            tests: [{ code: 'CHEM' }, { code: 'HEM' }, { code: 'CHEM' }],
          },
          testResults: [],
        }) as unknown as ProviderResult

      describe('updateOrderFromResults()', () => {
        it('should neither save nor report an update when the result changes nothing', async () => {
          const order = storedOrder(OrderStatus.COMPLETED)

          const updated = await ordersService.updateOrderFromResults(
            order,
            result(ResultStatus.COMPLETED, OrderStatus.COMPLETED),
          )

          expect(updated).toBe(false)
          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        })

        it('should neither save nor report an update for a result without an order that changes nothing', async () => {
          const order = storedOrder(OrderStatus.COMPLETED)
          const { order: _order, ...withoutOrder } = result(
            ResultStatus.COMPLETED,
            OrderStatus.COMPLETED,
          )

          expect(await ordersService.updateOrderFromResults(order, withoutOrder)).toBe(false)
          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        })

        it('should not take a CANCELLED order delivered as CANCELLED again for a change', async () => {
          const order = storedOrder(OrderStatus.CANCELLED)

          expect(
            await ordersService.updateOrderFromResults(
              order,
              result(ResultStatus.CANCELLED, OrderStatus.CANCELLED),
            ),
          ).toBe(false)
          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        })

        it("should not take a status the result's order moves back from for a change", async () => {
          // The result's status sets PARTIAL first, then its order sets COMPLETED again
          const order = storedOrder(OrderStatus.COMPLETED)

          expect(
            await ordersService.updateOrderFromResults(
              order,
              result(ResultStatus.PARTIAL, OrderStatus.COMPLETED),
            ),
          ).toBe(false)
          expect(order.status).toBe(OrderStatus.COMPLETED)
          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        })

        it('should save and report an update for a status change', async () => {
          const order = storedOrder(OrderStatus.SUBMITTED)

          expect(
            await ordersService.updateOrderFromResults(
              order,
              result(ResultStatus.COMPLETED, OrderStatus.COMPLETED),
            ),
          ).toBe(true)
          expect(order.status).toBe(OrderStatus.COMPLETED)
          expect(ordersRepositoryMock.save).toHaveBeenCalledTimes(1)
        })

        it('should save and report an update for a test the order does not have yet', async () => {
          const order = storedOrder(OrderStatus.COMPLETED)
          const withNewTest = result(ResultStatus.COMPLETED, OrderStatus.COMPLETED)
          withNewTest.order?.tests.push({ code: 'UA' })

          expect(await ordersService.updateOrderFromResults(order, withNewTest)).toBe(true)
          expect(ordersRepositoryMock.save).toHaveBeenCalledTimes(1)
        })

        it('should neither save nor report an update for a result whose order differs only in its notes', async () => {
          const order = storedOrder(OrderStatus.COMPLETED)
          const withNotes = result(ResultStatus.COMPLETED, OrderStatus.COMPLETED)
          // The stored tests exactly, so only the notes differ
          if (withNotes.order != null) {
            withNotes.order.tests = [{ code: 'CHEM' }, { code: 'HEM' }]
            withNotes.order.notes = 'Collected after fasting'
          }

          expect(await ordersService.updateOrderFromResults(order, withNotes)).toBe(false)
          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
        })
      })

      describe('handleExternalOrderResults()', () => {
        it('should emit no order:updated and log the order as unchanged', async () => {
          jest
            .spyOn(ordersService, 'findOneByExternalId')
            .mockResolvedValueOnce(storedOrder(OrderStatus.COMPLETED))
          const log = jest.spyOn((ordersService as any).logger, 'log')

          await ordersService.handleExternalOrderResults({
            integrationId: INTEGRATION_ID,
            results: [result(ResultStatus.COMPLETED, OrderStatus.COMPLETED)],
          })

          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
          expect(log).toHaveBeenCalledWith(
            `external_order_results -> Got 1 results from ${INTEGRATION_ID}: 0 orders updated, 1 orders unchanged (integration ${INTEGRATION_ID})`,
          )
        })

        it('should emit one order:updated for a status change', async () => {
          jest
            .spyOn(ordersService, 'findOneByExternalId')
            .mockResolvedValueOnce(storedOrder(OrderStatus.SUBMITTED))

          await ordersService.handleExternalOrderResults({
            integrationId: INTEGRATION_ID,
            results: [result(ResultStatus.COMPLETED, OrderStatus.COMPLETED)],
          })

          expect(ordersRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(
            expect.objectContaining({
              namespace: EventNamespace.ORDERS,
              type: EventType.ORDER_UPDATED,
              data: expect.objectContaining({ status: OrderStatus.COMPLETED }),
            }),
          )
        })

        it('should emit no order:updated for a result whose order differs only in its notes', async () => {
          jest
            .spyOn(ordersService, 'findOneByExternalId')
            .mockResolvedValueOnce(storedOrder(OrderStatus.COMPLETED))
          const withNotes = result(ResultStatus.COMPLETED, OrderStatus.COMPLETED)
          // The stored tests exactly, so only the notes differ
          if (withNotes.order != null) {
            withNotes.order.tests = [{ code: 'CHEM' }, { code: 'HEM' }]
            withNotes.order.notes = 'Collected after fasting'
          }

          await ordersService.handleExternalOrderResults({
            integrationId: INTEGRATION_ID,
            results: [withNotes],
          })

          expect(ordersRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
        })
      })
    })
  })

  describe('getOrderReport()', () => {
    it('forwards the order id and organization to ReportsService.findForOrder', async () => {
      const organization = { id: 'org-1' } as any
      const report = { id: 'report-1' } as any
      reportsServiceMock.findForOrder.mockResolvedValueOnce(report)

      await expect(ordersService.getOrderReport(organization, 'order-1')).resolves.toBe(report)
      expect(reportsServiceMock.findForOrder).toHaveBeenCalledWith('order-1', organization)
    })
  })
})
