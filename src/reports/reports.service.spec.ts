import { ReportsService } from './reports.service'
import { Test, TestingModule } from '@nestjs/testing'
import { getRepositoryToken } from '@nestjs/typeorm'
import { Report } from './entities/report.entity'
import { MockUtils } from '../common/test/mock-utils'
import { Repository } from 'typeorm'
import { TestResult } from './entities/test-result.entity'
import { IntegrationsService } from '../integrations/integrations.service'
import { EventsService } from '../events/services/events.service'
import { OrdersService } from '../orders/orders.service'
import { OrderStatus, PimsIdentifiers, ProviderResult, ProviderTestResultItem, ReportStatus, TestResultItemStatus } from '@nominal-systems/dmi-engine-common'
import { reportRepositoryMockFactory } from './test/report.repository.mock'
import { EventNamespace } from '../events/constants/event-namespace.enum'
import { EventType } from '../events/constants/event-type.enum'
import { FileUtils } from '../common/utils/file-utils'
import { Order } from '../orders/entities/order.entity'
import { BadRequestException, ConflictException, ForbiddenException, HttpException, HttpStatus, Logger, NotFoundException } from '@nestjs/common'
import { ExternalResultEventData } from '../common/typings/internal-event-data.interface'
import { TestResultItemInterpretationCode } from '@nominal-systems/dmi-engine-common'
import { FEATURE_FLAG_PROVIDER } from '../feature-flags/feature-flag.interface'
import { NamedLockService } from '../common/services/named-lock.service'
import { Integration } from '../integrations/entities/integration.entity'
import { createHash } from 'crypto'

const repositoryMockFactory: () => MockUtils<Repository<any>> = jest.fn(() => ({
  findOne: jest.fn(entity => entity),
  find: jest.fn(entity => entity),
  save: jest.fn(entity => entity)
}))

describe('ReportsService', () => {
  let reportsService: ReportsService

  let reportsRepositoryMock: Partial<Repository<Report>>
  const ordersServiceMock = {
    findOrdersByExternalIds: jest.fn().mockImplementation((orders) => orders),
    findOneByExternalId: jest.fn().mockImplementation((order) => order),
    getOrderFromProvider: jest.fn().mockImplementation((order) => order),
    createOrderForResult: jest.fn().mockImplementation(() => {
      return {}
    }),
    saveOrder: jest.fn().mockImplementation((order) => order),
    createExternalOrder: jest.fn().mockImplementation((integrationId, order) => order),
    updateOrderFromResults: jest.fn(),
    updateOrderStatusFromResults: jest.fn().mockImplementation((order) => order)
  }
  const integrationsServiceMock = {
    findById: jest.fn().mockImplementation((integrationId) => {
      return {
        id: integrationId,
        providerConfiguration: {
          providerId: integrationId
        },
        practice: {}
      }
    })
  }
  const eventsServiceMock = {
    addEvent: jest.fn(),
    findById: jest.fn(),
    publishEvent: jest.fn()
  }
  const namedLockServiceMock = {
    withLock: jest.fn(async (_key: string, fn: () => Promise<any>) => await fn())
  }

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ReportsService,
        {
          provide: getRepositoryToken(Report),
          useFactory: reportRepositoryMockFactory
        },
        {
          provide: getRepositoryToken(TestResult),
          useFactory: repositoryMockFactory
        },
        {
          provide: OrdersService,
          useValue: ordersServiceMock
        },
        {
          provide: IntegrationsService,
          useValue: integrationsServiceMock
        },
        {
          provide: EventsService,
          useValue: eventsServiceMock
        },
        {
          provide: FEATURE_FLAG_PROVIDER,
          useValue: { isEnabled: jest.fn().mockReturnValue(false) }
        },
        {
          provide: NamedLockService,
          useValue: namedLockServiceMock
        }
      ]
    }).compile()

    reportsService = module.get<ReportsService>(ReportsService)
    reportsRepositoryMock = module.get(getRepositoryToken(Report))
  })
  afterEach(() => {
    jest.clearAllMocks()
  })

  it('should be defined', () => {
    expect(reportsService).toBeDefined()
  })

  describe('updateTestResultObservations()', () => {
    it('should update the test result observations', () => {
      const testResult = new TestResult()
      testResult.observations = []
      const items = [
        {
          code: '281',
          name: 'Hemolysis Index',
          status: TestResultItemStatus.DONE,
          valueString: 'N',
          notes: 'Index of N, 1+, 2+ exhibits no significant effect on chemistry values.'
        },
        {
          code: '804',
          name: 'Total T4',
          status: TestResultItemStatus.PENDING,
          referenceRange: [
            {
              type: 'NORMAL',
              text: '1.0 - 4.0 ug/dL',
              low: 1,
              high: 4
            },
            {
              type: 'CRITICAL',
              low: 0,
              high: 1
            },
            {
              type: 'CRITICAL',
              low: 4,
              high: 9
            }
          ]
        },
        {
          code: 'RBC',
          name: 'RBC',
          status: TestResultItemStatus.DONE,
          valueQuantity: {
            value: 7.05,
            units: 'M/µL'
          },
          referenceRange: [
            {
              type: 'NORMAL',
              text: '5.50 - 8.50 M/µL',
              low: 5.5,
              high: 8.5
            },
            {
              type: 'CRITICAL',
              low: 3.0,
              high: 5.5
            },
            {
              type: 'CRITICAL',
              low: 8.5,
              high: 10.0
            }
          ]
        }
      ]
      reportsService.updateTestResultObservations(testResult, items)
      expect(testResult.observations).toHaveLength(3)
      expect(testResult.observations[0]).toEqual({
        code: '281',
        name: 'Hemolysis Index',
        status: TestResultItemStatus.DONE,
        valueString: 'N',
        notes: 'Index of N, 1+, 2+ exhibits no significant effect on chemistry values.'
      })
      expect(testResult.observations[1]).toEqual({
        code: '804',
        name: 'Total T4',
        status: TestResultItemStatus.PENDING,
        referenceRange: [
          {
            type: 'NORMAL',
            text: '1.0 - 4.0 ug/dL',
            low: 1,
            high: 4
          },
          {
            type: 'CRITICAL',
            low: 0,
            high: 1
          },
          {
            type: 'CRITICAL',
            low: 4,
            high: 9
          }
        ]
      })
      expect(testResult.observations[2]).toEqual({
        code: 'RBC',
        name: 'RBC',
        status: 'DONE',
        valueQuantity: {
          value: 7.05,
          units: 'M/µL'
        },
        referenceRange: [
          {
            type: 'NORMAL',
            text: '5.50 - 8.50 M/µL',
            low: 5.5,
            high: 8.5
          },
          {
            type: 'CRITICAL',
            low: 3.0,
            high: 5.5
          },
          {
            type: 'CRITICAL',
            low: 8.5,
            high: 10.0
          }
        ]
      })
    })
    it('should persist observation-level units for non-numeric results', () => {
      const testResult = new TestResult()
      testResult.observations = []
      const items = [
        {
          code: '51001',
          name: 'ALP',
          status: TestResultItemStatus.DONE,
          valueString: '< 20',
          units: 'U/l',
          referenceRange: [
            {
              type: 'NORMAL',
              text: '0-229',
              low: 0,
              high: 229
            }
          ]
        }
      ]
      reportsService.updateTestResultObservations(testResult, items)
      expect(testResult.observations).toHaveLength(1)
      expect(testResult.observations[0]).toEqual({
        code: '51001',
        name: 'ALP',
        status: TestResultItemStatus.DONE,
        valueString: '< 20',
        units: 'U/l',
        referenceRange: [
          {
            type: 'NORMAL',
            text: '0-229',
            low: 0,
            high: 229
          }
        ]
      })
    })
    it('should update 1 test result with 2 equal items', () => {
      const testResult = new TestResult()
      testResult.observations = []
      const items = [
        {
          code: 'TP',
          name: 'Total Protein',
          status: TestResultItemStatus.DONE,
          valueQuantity: {
            value: 6.4,
            units: 'g/dL'
          },
          referenceRange: [
            {
              type: 'NORMAL',
              low: 5.2,
              high: 8.2,
              text: '5.2 - 8.2 g/dL'
            },
            {
              type: 'CRITICAL',
              low: 1,
              high: 5.2
            },
            {
              type: 'CRITICAL',
              low: 8.2,
              high: 15
            }
          ]
        },
        {
          code: 'TP',
          name: 'Total Protein',
          status: TestResultItemStatus.DONE,
          valueQuantity: {
            value: 10.2,
            units: 'g/dL'
          },
          referenceRange: [
            {
              type: 'NORMAL',
              low: 5.2,
              high: 8.2,
              text: '5.2 - 8.2 g/dL'
            },
            {
              type: 'CRITICAL',
              low: 1,
              high: 5.2
            },
            {
              type: 'CRITICAL',
              low: 8.2,
              high: 15
            }
          ]
        },
        {
          code: 'ALB',
          name: 'Albumin',
          status: TestResultItemStatus.DONE,
          valueQuantity: {
            value: 3.1,
            units: 'g/dL'
          },
          referenceRange: [
            {
              type: 'NORMAL',
              low: 2.3,
              high: 4,
              text: '2.3 - 4.0 g/dL'
            },
            {
              type: 'CRITICAL',
              low: 0.5,
              high: 2.3
            },
            {
              type: 'CRITICAL',
              low: 4,
              high: 4.5
            }
          ]
        },
        {
          code: 'ALB',
          name: 'Albumin',
          status: TestResultItemStatus.DONE,
          valueQuantity: {
            value: 5.3,
            units: 'g/dL'
          },
          referenceRange: [
            {
              type: 'NORMAL',
              low: 2.3,
              high: 4,
              text: '2.3 - 4.0 g/dL'
            },
            {
              type: 'CRITICAL',
              low: 0.5,
              high: 2.3
            },
            {
              type: 'CRITICAL',
              low: 4,
              high: 4.5
            }
          ]
        }
      ]
      reportsService.updateTestResultObservations(testResult, items)
      expect(testResult.observations).toHaveLength(2)
      expect(testResult.observations[0]).toEqual({
        code: 'TP',
        name: 'Total Protein',
        status: 'DONE',
        valueQuantity: {
          value: 10.2,
          units: 'g/dL'
        },
        referenceRange: [
          {
            type: 'NORMAL',
            low: 5.2,
            high: 8.2,
            text: '5.2 - 8.2 g/dL'
          },
          {
            type: 'CRITICAL',
            low: 1,
            high: 5.2
          },
          {
            type: 'CRITICAL',
            low: 8.2,
            high: 15
          }
        ]
      })
      expect(testResult.observations[1]).toEqual({
        code: 'ALB',
        name: 'Albumin',
        status: 'DONE',
        valueQuantity: {
          value: 5.3,
          units: 'g/dL'
        },
        referenceRange: [
          {
            type: 'NORMAL',
            low: 2.3,
            high: 4,
            text: '2.3 - 4.0 g/dL'
          },
          {
            type: 'CRITICAL',
            low: 0.5,
            high: 2.3
          },
          {
            type: 'CRITICAL',
            low: 4,
            high: 4.5
          }
        ]
      })
    })
  })

  // Issue #409: a report as MySQL reads it back. Nullable columns are null, and simple-json
  // columns are parsed in the key order they were written in.
  const storedReport = (): Report => ({
    id: 'report-409',
    orderId: 'order-409',
    status: ReportStatus.FINAL,
    order: { id: 'order-409', externalId: 'ACC-409', integrationId: 'integration-409' },
    patient: { id: 'patient-409', name: 'Rex' },
    testResultsSet: [
      {
        id: 'test-result-1',
        seq: 1,
        code: 'CHEM',
        name: 'Chemistry',
        status: 'COMPLETED',
        deviceId: null,
        notes: null,
        observations: [
          {
            id: 'observation-1',
            seq: 1,
            code: 'GLU',
            name: 'Glucose',
            status: 'DONE',
            valueString: null,
            valueQuantity: { units: 'mg/dL', value: 98.5 },
            units: 'mg/dL',
            interpretation: null,
            referenceRange: [
              { high: 120, low: 70, text: '70 - 120', type: 'NORMAL' },
              { high: 40, low: 0, type: 'CRITICAL' }
            ],
            notes: null,
            createdAt: new Date('2026-01-05T09:30:00.000Z'),
            updatedAt: new Date('2026-01-05T09:30:00.000Z')
          },
          {
            id: 'observation-2',
            seq: 2,
            code: 'ALT',
            name: 'ALT',
            status: 'DONE',
            valueString: null,
            valueQuantity: { units: 'U/L', value: 250 },
            units: 'U/L',
            interpretation: { code: TestResultItemInterpretationCode.HIGH, text: 'High' },
            referenceRange: null,
            notes: 'Repeated',
            createdAt: new Date('2026-01-05T09:30:00.000Z'),
            updatedAt: new Date('2026-01-05T09:30:00.000Z')
          },
          {
            id: 'observation-3',
            seq: 3,
            code: 'COM',
            name: 'Comment',
            status: 'DONE',
            valueString: 'Slight hemolysis',
            valueQuantity: null,
            units: null,
            interpretation: null,
            referenceRange: null,
            notes: null,
            createdAt: new Date('2026-01-05T09:30:00.000Z'),
            updatedAt: new Date('2026-01-05T09:30:00.000Z')
          }
        ]
      }
    ]
  }) as unknown as Report

  // The stored result delivered again, as a provider sends it: keys without a value are left out
  const redelivery = (): ProviderResult[] => [
    {
      id: 'result-409',
      orderId: 'ACC-409',
      status: 'COMPLETED',
      testResults: [
        {
          seq: 1,
          code: 'CHEM',
          name: 'Chemistry',
          items: [
            {
              seq: 1,
              code: 'GLU',
              name: 'Glucose',
              status: TestResultItemStatus.DONE,
              valueQuantity: { value: 98.5, units: 'mg/dL' },
              units: 'mg/dL',
              referenceRange: [
                { type: 'NORMAL', low: 70, high: 120, text: '70 - 120' },
                { type: 'CRITICAL', low: 0, high: 40 }
              ]
            },
            {
              seq: 2,
              code: 'ALT',
              name: 'ALT',
              status: TestResultItemStatus.DONE,
              valueQuantity: { value: 250, units: 'U/L' },
              units: 'U/L',
              interpretation: { code: TestResultItemInterpretationCode.HIGH, text: 'High' },
              notes: 'Repeated'
            },
            {
              seq: 3,
              code: 'COM',
              name: 'Comment',
              status: TestResultItemStatus.DONE,
              valueString: 'Slight hemolysis'
            }
          ]
        }
      ]
    }
  ]

  // A report repository query whose getRawMany() resolves to the given rows
  const rawQueryBuilder = (rows: unknown[]): any => ({
    innerJoin: jest.fn().mockReturnThis(),
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    getRawMany: jest.fn().mockResolvedValue(rows)
  })

  describe('updateReportResults()', () => {
    const report = {
      id: '1',
      orderId: '1',
      status: ReportStatus.REGISTERED,
      patient: {},
      order: {},
      testResultsSet: [],
      createdAt: new Date(),
      updatedAt: new Date()
    } as unknown as Report
    const results: ProviderResult[] = [
      {
        id: 'vcp.RMjAyMzAzMDc3MzI4MjkyNjQ5Mjg',
        orderId: '100077338',
        status: 'PARTIAL',
        testResults: [
          {
            code: 'Hematology',
            name: 'Hematology',
            items: [
              {
                code: '3011',
                name: 'RBC',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 5.39,
                    high: 8.7,
                    text: '5.39 - 8.70 M/uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 1,
                    high: 5.39
                  },
                  {
                    type: 'CRITICAL',
                    low: 8.7,
                    high: 10.2
                  }
                ]
              },
              {
                code: '3013',
                name: 'Hematocrit',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 38.3,
                    high: 56.5,
                    text: '38.3 - 56.5 %'
                  },
                  {
                    type: 'CRITICAL',
                    low: 6,
                    high: 38.3
                  },
                  {
                    type: 'CRITICAL',
                    low: 56.5,
                    high: 66
                  }
                ]
              },
              {
                code: '3012',
                name: 'Hemoglobin',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 13.4,
                    high: 20.7,
                    text: '13.4 - 20.7 g/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 2,
                    high: 13.4
                  },
                  {
                    type: 'CRITICAL',
                    low: 20.7,
                    high: 23.5
                  }
                ]
              },
              {
                code: '3014',
                name: 'MCV',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 59,
                    high: 76,
                    text: '59 - 76 fL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 50,
                    high: 59
                  },
                  {
                    type: 'CRITICAL',
                    low: 76,
                    high: 94
                  }
                ]
              },
              {
                code: '3015',
                name: 'MCH',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 21.9,
                    high: 26.1,
                    text: '21.9 - 26.1 pg'
                  },
                  {
                    type: 'CRITICAL',
                    low: 16,
                    high: 21.9
                  },
                  {
                    type: 'CRITICAL',
                    low: 26.1,
                    high: 31
                  }
                ]
              },
              {
                code: '3016',
                name: 'MCHC',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 32.6,
                    high: 39.2,
                    text: '32.6 - 39.2 g/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 26,
                    high: 32.6
                  },
                  {
                    type: 'CRITICAL',
                    low: 39.2,
                    high: 42.2
                  }
                ]
              },
              {
                code: '313',
                name: '% Reticulocyte',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '318',
                name: 'Reticulocytes',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 10,
                    high: 110,
                    text: '10 - 110 K/uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 10
                  },
                  {
                    type: 'CRITICAL',
                    low: 110,
                    high: 410
                  }
                ]
              },
              {
                code: '7004',
                name: 'Reticulocyte Hemoglobin',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 24.5,
                    high: 31.8,
                    text: '24.5 - 31.8 pg'
                  },
                  {
                    type: 'CRITICAL',
                    low: 10,
                    high: 24.5
                  },
                  {
                    type: 'CRITICAL',
                    low: 31.8,
                    high: 35
                  }
                ]
              },
              {
                code: '3010',
                name: 'WBC',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 4.9,
                    high: 17.6,
                    text: '4.9 - 17.6 K/uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.5,
                    high: 4.9
                  },
                  {
                    type: 'CRITICAL',
                    low: 17.6,
                    high: 90
                  }
                ]
              },
              {
                code: '3018',
                name: '% Neutrophils',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '3020',
                name: '% Lymphocytes',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '3021',
                name: '% Monocytes',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '3022',
                name: '% Eosinophils',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '3023',
                name: '% Basophils',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '30180',
                name: 'Neutrophils',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 2940,
                    high: 12670,
                    text: '2,940 - 12,670 /uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 2940
                  },
                  {
                    type: 'CRITICAL',
                    low: 12670,
                    high: 51000
                  }
                ]
              },
              {
                code: '30200',
                name: 'Lymphocytes',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 1060,
                    high: 4950,
                    text: '1,060 - 4,950 /uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 1060
                  },
                  {
                    type: 'CRITICAL',
                    low: 4950,
                    high: 29000
                  }
                ]
              },
              {
                code: '30210',
                name: 'Monocytes',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 130,
                    high: 1150,
                    text: '130 - 1,150 /uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 130
                  },
                  {
                    type: 'CRITICAL',
                    low: 1150,
                    high: 6600
                  }
                ]
              },
              {
                code: '30220',
                name: 'Eosinophils',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 70,
                    high: 1490,
                    text: '70 - 1,490 /uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 70
                  },
                  {
                    type: 'CRITICAL',
                    low: 1490,
                    high: 5000
                  }
                ]
              },
              {
                code: '30230',
                name: 'Basophils',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0,
                    high: 100,
                    text: '0 - 100 /uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0
                  },
                  {
                    type: 'CRITICAL',
                    low: 100,
                    high: 350
                  }
                ]
              },
              {
                code: '3028',
                name: 'Platelets',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 143,
                    high: 448,
                    text: '143 - 448 K/uL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 143
                  },
                  {
                    type: 'CRITICAL',
                    low: 448,
                    high: 1000
                  }
                ]
              },
              {
                code: '3034',
                name: 'Remarks',
                status: TestResultItemStatus.PENDING
              }
            ]
          },
          {
            code: 'Chemistry',
            name: 'Chemistry',
            items: [
              {
                code: '216',
                name: 'Glucose',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 63,
                    high: 114,
                    text: '63 - 114 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 21,
                    high: 63
                  },
                  {
                    type: 'CRITICAL',
                    low: 114,
                    high: 700
                  }
                ]
              },
              {
                code: '3638',
                name: 'IDEXX SDMA',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0,
                    high: 14,
                    text: '0 - 14 ug/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0
                  },
                  {
                    type: 'CRITICAL',
                    low: 14,
                    high: 35
                  }
                ]
              },
              {
                code: '213',
                name: 'Creatinine',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0.5,
                    high: 1.5,
                    text: '0.5 - 1.5 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0.5
                  },
                  {
                    type: 'CRITICAL',
                    low: 1.5,
                    high: 5
                  }
                ]
              },
              {
                code: '207',
                name: 'BUN',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 9,
                    high: 31,
                    text: '9 - 31 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 9
                  },
                  {
                    type: 'CRITICAL',
                    low: 31,
                    high: 100
                  }
                ]
              },
              {
                code: '232',
                name: 'BUN: Creatinine Ratio',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '221',
                name: 'Phosphorus',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 2.5,
                    high: 6.1,
                    text: '2.5 - 6.1 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.5,
                    high: 2.5
                  },
                  {
                    type: 'CRITICAL',
                    low: 6.1,
                    high: 20
                  }
                ]
              },
              {
                code: '208',
                name: 'Calcium',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 8.4,
                    high: 11.8,
                    text: '8.4 - 11.8 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 2,
                    high: 8.4
                  },
                  {
                    type: 'CRITICAL',
                    low: 11.8,
                    high: 15.5
                  }
                ]
              },
              {
                code: '226',
                name: 'Sodium',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 142,
                    high: 152,
                    text: '142 - 152 mmol/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 115,
                    high: 142
                  },
                  {
                    type: 'CRITICAL',
                    low: 152,
                    high: 165
                  }
                ]
              },
              {
                code: '229',
                name: 'Potassium',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 4,
                    high: 5.4,
                    text: '4.0 - 5.4 mmol/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 2,
                    high: 4
                  },
                  {
                    type: 'CRITICAL',
                    low: 5.4,
                    high: 7.5
                  }
                ]
              },
              {
                code: '270',
                name: 'Na: K Ratio',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 28,
                    high: 37,
                    text: '28 - 37'
                  },
                  {
                    type: 'CRITICAL',
                    low: 18,
                    high: 28
                  },
                  {
                    type: 'CRITICAL',
                    low: 37,
                    high: 45
                  }
                ]
              },
              {
                code: '210',
                name: 'Chloride',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 108,
                    high: 119,
                    text: '108 - 119 mmol/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 50,
                    high: 108
                  },
                  {
                    type: 'CRITICAL',
                    low: 119,
                    high: 145
                  }
                ]
              },
              {
                code: '209',
                name: 'TCO2 (Bicarbonate)',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 13,
                    high: 27,
                    text: '13 - 27 mmol/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 5,
                    high: 13
                  },
                  {
                    type: 'CRITICAL',
                    low: 27,
                    high: 32
                  }
                ]
              },
              {
                code: '246',
                name: 'Anion Gap',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 11,
                    high: 26,
                    text: '11 - 26 mmol/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 8,
                    high: 11
                  },
                  {
                    type: 'CRITICAL',
                    low: 26,
                    high: 40
                  }
                ]
              },
              {
                code: '222',
                name: 'Total Protein',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 5.5,
                    high: 7.5,
                    text: '5.5 - 7.5 g/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 1,
                    high: 5.5
                  },
                  {
                    type: 'CRITICAL',
                    low: 7.5,
                    high: 9.6
                  }
                ]
              },
              {
                code: '200',
                name: 'Albumin',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 2.7,
                    high: 3.9,
                    text: '2.7 - 3.9 g/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.5,
                    high: 2.7
                  },
                  {
                    type: 'CRITICAL',
                    low: 3.9,
                    high: 4.5
                  }
                ]
              },
              {
                code: '234',
                name: 'Globulin',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 2.4,
                    high: 4,
                    text: '2.4 - 4.0 g/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.5,
                    high: 2.4
                  },
                  {
                    type: 'CRITICAL',
                    low: 4,
                    high: 7.2
                  }
                ]
              },
              {
                code: '231',
                name: 'Albumin: Globulin Ratio',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0.7,
                    high: 1.5,
                    text: '0.7 - 1.5'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.1,
                    high: 0.7
                  },
                  {
                    type: 'CRITICAL',
                    low: 1.5,
                    high: 1.6
                  }
                ]
              },
              {
                code: '225',
                name: 'ALT',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 18,
                    high: 121,
                    text: '18 - 121 U/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 18
                  },
                  {
                    type: 'CRITICAL',
                    low: 121,
                    high: 1700
                  }
                ]
              },
              {
                code: '224',
                name: 'AST',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 16,
                    high: 55,
                    text: '16 - 55 U/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 16
                  },
                  {
                    type: 'CRITICAL',
                    low: 55,
                    high: 500
                  }
                ]
              },
              {
                code: '201',
                name: 'ALP',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 5,
                    high: 160,
                    text: '5 - 160 U/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 5
                  },
                  {
                    type: 'CRITICAL',
                    low: 160,
                    high: 6000
                  }
                ]
              },
              {
                code: '214',
                name: 'GGT',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0,
                    high: 13,
                    text: '0 - 13 U/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0
                  },
                  {
                    type: 'CRITICAL',
                    low: 13,
                    high: 200
                  }
                ]
              },
              {
                code: '204',
                name: 'Bilirubin - Total',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0,
                    high: 0.3,
                    text: '0.0 - 0.3 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.3,
                    high: 10
                  }
                ]
              },
              {
                code: '233',
                name: 'Bilirubin - Unconjugated',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0,
                    high: 0.2,
                    text: '0.0 - 0.2 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.2,
                    high: 1.1
                  }
                ]
              },
              {
                code: '205',
                name: 'Bilirubin - Conjugated',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 0,
                    high: 0.1,
                    text: '0.0 - 0.1 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 0
                  },
                  {
                    type: 'CRITICAL',
                    low: 0.1,
                    high: 10
                  }
                ]
              },
              {
                code: '211',
                name: 'Cholesterol',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 131,
                    high: 345,
                    text: '131 - 345 mg/dL'
                  },
                  {
                    type: 'CRITICAL',
                    low: 20,
                    high: 131
                  },
                  {
                    type: 'CRITICAL',
                    low: 345,
                    high: 800
                  }
                ]
              },
              {
                code: '212',
                name: 'Creatine Kinase',
                status: TestResultItemStatus.PENDING,
                referenceRange: [
                  {
                    type: 'NORMAL',
                    low: 10,
                    high: 200,
                    text: '10 - 200 U/L'
                  },
                  {
                    type: 'CRITICAL',
                    low: 0,
                    high: 10
                  },
                  {
                    type: 'CRITICAL',
                    low: 200,
                    high: 2500
                  }
                ]
              },
              {
                code: '281',
                name: 'Hemolysis Index',
                status: TestResultItemStatus.PENDING
              },
              {
                code: '282',
                name: 'Lipemia Index',
                status: TestResultItemStatus.PENDING
              }
            ]
          }
        ]
      }
    ]

    it('should not update a report with no new results', async () => {
      const updated = await reportsService.updateReportResults(report, [])
      expect(updated).toEqual(false)
    })
    it('should save report with results in sequence', async () => {
      const updated = await reportsService.updateReportResults(report, results)
      expect(updated).toEqual(true)
      expect(reportsRepositoryMock.save).toBeCalledWith(expect.objectContaining(
        {
          testResultsSet: [
            expect.objectContaining({
              code: 'Hematology',
              observations: [
                expect.objectContaining({
                  code: '3011',
                  name: 'RBC'
                }),
                expect.objectContaining({
                  code: '3013',
                  name: 'Hematocrit'
                }),
                expect.objectContaining({
                  code: '3012',
                  name: 'Hemoglobin'
                }),
                expect.objectContaining({
                  code: '3014',
                  name: 'MCV'
                }),
                expect.objectContaining({
                  code: '3015',
                  name: 'MCH'
                }),
                expect.objectContaining({
                  code: '3016',
                  name: 'MCHC'
                }),
                expect.objectContaining({
                  code: '313',
                  name: '% Reticulocyte'
                }),
                expect.objectContaining({
                  code: '318',
                  name: 'Reticulocytes'
                }),
                expect.objectContaining({
                  code: '7004',
                  name: 'Reticulocyte Hemoglobin'
                }),
                expect.objectContaining({
                  code: '3010',
                  name: 'WBC'
                }),
                expect.objectContaining({
                  code: '3018',
                  name: '% Neutrophils'
                }),
                expect.objectContaining({
                  code: '3020',
                  name: '% Lymphocytes'
                }),
                expect.objectContaining({
                  code: '3021',
                  name: '% Monocytes'
                }),
                expect.objectContaining({
                  code: '3022',
                  name: '% Eosinophils'
                }),
                expect.objectContaining({
                  code: '3023',
                  name: '% Basophils'
                }),
                expect.objectContaining({
                  code: '30180',
                  name: 'Neutrophils'
                }),
                expect.objectContaining({
                  code: '30200',
                  name: 'Lymphocytes'
                }),
                expect.objectContaining({
                  code: '30210',
                  name: 'Monocytes'
                }),
                expect.objectContaining({
                  code: '30220',
                  name: 'Eosinophils'
                }),
                expect.objectContaining({
                  code: '30230',
                  name: 'Basophils'
                }),
                expect.objectContaining({
                  code: '3028',
                  name: 'Platelets'
                }),
                expect.objectContaining({
                  code: '3034',
                  name: 'Remarks'
                })
              ]
            }),
            expect.objectContaining({
              code: 'Chemistry',
              observations: [
                expect.objectContaining({
                  code: '216',
                  name: 'Glucose'
                }),
                expect.objectContaining({
                  code: '3638',
                  name: 'IDEXX SDMA'
                }),
                expect.objectContaining({
                  code: '213',
                  name: 'Creatinine'
                }),
                expect.objectContaining({
                  code: '207',
                  name: 'BUN'
                }),
                expect.objectContaining({
                  code: '232',
                  name: 'BUN: Creatinine Ratio'
                }),
                expect.objectContaining({
                  code: '221',
                  name: 'Phosphorus'
                }),
                expect.objectContaining({
                  code: '208',
                  name: 'Calcium'
                }),
                expect.objectContaining({
                  code: '226',
                  name: 'Sodium'
                }),
                expect.objectContaining({
                  code: '229',
                  name: 'Potassium'
                }),
                expect.objectContaining({
                  code: '270',
                  name: 'Na: K Ratio'
                }),
                expect.objectContaining({
                  code: '210',
                  name: 'Chloride'
                }),
                expect.objectContaining({
                  code: '209',
                  name: 'TCO2 (Bicarbonate)'
                }),
                expect.objectContaining({
                  code: '246',
                  name: 'Anion Gap'
                }),
                expect.objectContaining({
                  code: '222',
                  name: 'Total Protein'
                }),
                expect.objectContaining({
                  code: '200',
                  name: 'Albumin'
                }),
                expect.objectContaining({
                  code: '234',
                  name: 'Globulin'
                }),
                expect.objectContaining({
                  code: '231',
                  name: 'Albumin: Globulin Ratio'
                }),
                expect.objectContaining({
                  code: '225',
                  name: 'ALT'
                }),
                expect.objectContaining({
                  code: '224',
                  name: 'AST'
                }),
                expect.objectContaining({
                  code: '201',
                  name: 'ALP'
                }),
                expect.objectContaining({
                  code: '214',
                  name: 'GGT'
                }),
                expect.objectContaining({
                  code: '204',
                  name: 'Bilirubin - Total'
                }),
                expect.objectContaining({
                  code: '233',
                  name: 'Bilirubin - Unconjugated'
                }),
                expect.objectContaining({
                  code: '205',
                  name: 'Bilirubin - Conjugated'
                }),
                expect.objectContaining({
                  code: '211',
                  name: 'Cholesterol'
                }),
                expect.objectContaining({
                  code: '212',
                  name: 'Creatine Kinase'
                }),
                expect.objectContaining({
                  code: '281',
                  name: 'Hemolysis Index'
                }),
                expect.objectContaining({
                  code: '282',
                  name: 'Lipemia Index'
                })
              ]
            })
          ]
        })
      )
    })
    it('should update interpretation in observation if result interpretation is present', async () => {
      const report = {
        testResultsSet: [
          {
            seq: 0,
            code: 'A',
            observations: [
              {
                seq: 0,
                code: 'XX'
              }
            ]
          }
        ]
      } as unknown as Report
      const results = [
        {
          status: 'FINAL',
          testResults: [
            {
              seq: 0,
              code: 'A',
              items: [
                {
                  seq: 0,
                  code: 'XX',
                  interpretation: {
                    code: TestResultItemInterpretationCode.LOW,
                    text: 'Low'
                  }
                }
              ]
            }
          ]
        }
      ] as unknown as ProviderResult[]
      const updated = await reportsService.updateReportResults(report, results)
      expect(updated).toEqual(true)
      expect(reportsRepositoryMock.save).toBeCalledWith(expect.objectContaining(
        {
          testResultsSet: [
            expect.objectContaining({
              observations: [
                expect.objectContaining({
                  interpretation: {
                    code: TestResultItemInterpretationCode.LOW,
                    text: 'Low'
                  }
                })
              ]
            })
          ]
        }
      ))
    })
    it('should remove interpretation from observation if result interpretation is null', async () => {
      const report = {
        testResultsSet: [
          {
            seq: 0,
            code: 'A',
            observations: [
              {
                seq: 0,
                code: 'XX',
                interpretation: {
                  code: TestResultItemInterpretationCode.LOW,
                  text: 'Low'
                }
              }
            ]
          }
        ]
      } as unknown as Report
      const results = [
        {
          status: 'FINAL',
          testResults: [
            {
              seq: 0,
              code: 'A',
              items: [
                {
                  seq: 0,
                  code: 'XX'
                }
              ]
            }
          ]
        }
      ] as unknown as ProviderResult[]
      const updated = await reportsService.updateReportResults(report, results)
      expect(updated).toEqual(true)
      expect(reportsRepositoryMock.save).toBeCalledWith(expect.objectContaining(
        {
          testResultsSet: [
            expect.objectContaining({
              observations: [
                expect.not.objectContaining({
                  interpretation: expect.anything()
                })
              ]
            })
          ]
        }
      ))
    })

    describe('redelivery of a stored result (issue #409)', () => {
      it('should neither save nor report an update when the stored result is delivered again', async () => {
        const updated = await reportsService.updateReportResults(storedReport(), redelivery())

        expect(updated).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take reference ranges delivered in another order for a change', async () => {
        const results = redelivery()
        results[0].testResults[0].items[0].referenceRange?.reverse()

        expect(await reportsService.updateReportResults(storedReport(), results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take a code delivered twice for a change when the last delivery of it is stored', async () => {
        // Items sharing a code are applied in turn, so the value passes through 'Pending' and back
        const results = redelivery()
        results[0].testResults[0].items.splice(2, 0, {
          seq: 3,
          code: 'COM',
          name: 'Comment',
          status: TestResultItemStatus.DONE,
          valueString: 'Pending'
        })

        expect(await reportsService.updateReportResults(storedReport(), results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take a reference range without bounds, delivered as NaN, for a change', async () => {
        // A range such as "Negative-Positive" parses to NaN bounds, which simple-json stores as null
        const report = storedReport()
        report.testResultsSet[0].observations[0].referenceRange = [{ type: 'NORMAL', text: 'Negative-Positive', low: null, high: null }] as any
        const results = redelivery()
        results[0].testResults[0].items[0].referenceRange = [{ type: 'NORMAL', text: 'Negative-Positive', low: NaN, high: NaN }]

        expect(await reportsService.updateReportResults(report, results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take a value the merge keeps when a delivery omits it for a change', async () => {
        // An observation keeps its stored value, units, reference range and notes when the delivery has none
        const results = redelivery()
        delete results[0].testResults[0].items[0].valueQuantity
        delete results[0].testResults[0].items[0].units
        delete results[0].testResults[0].items[0].referenceRange
        delete results[0].testResults[0].items[1].notes

        expect(await reportsService.updateReportResults(storedReport(), results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take an omitted observation status for a change, since the column cannot be cleared', async () => {
        const results = redelivery()
        delete (results[0].testResults[0].items[2] as Partial<ProviderTestResultItem>).status

        expect(await reportsService.updateReportResults(storedReport(), results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      // The merge assigns a value a delivery omits as undefined, which TypeORM does not write: the
      // stored value stays, so a provider that omits it on one delivery does not wipe it
      it('should not take omitted test result notes for a change, and not write them', async () => {
        const report = storedReport()
        report.testResultsSet[0].notes = 'Lipemic sample'

        expect(await reportsService.updateReportResults(report, redelivery())).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take an omitted test result device for a change, and not write it', async () => {
        const report = storedReport()
        report.testResultsSet[0].deviceId = 'analyzer-1'

        expect(await reportsService.updateReportResults(report, redelivery())).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take an omitted test result sequence for a change, and not write it', async () => {
        // Matched by code and sequence, a test result delivered without one is a new one, so this
        // needs test results matched by name
        (reportsService as any).featureFlags.isEnabled.mockReturnValueOnce(true)
        const results = redelivery()
        delete results[0].testResults[0].seq

        expect(await reportsService.updateReportResults(storedReport(), results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      it('should not take an omitted observation sequence for a change, and not write it', async () => {
        const results = redelivery()
        delete results[0].testResults[0].items[2].seq

        expect(await reportsService.updateReportResults(storedReport(), results)).toBe(false)
        expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      })

      describe('a delivery that withdraws an interpretation', () => {
        // The values a column had when the report was saved
        const savedValues = (read: (report: Report) => unknown): unknown[] => {
          const saved: unknown[] = []
          const save = reportsRepositoryMock.save as jest.Mock
          save.mockImplementation(async (report: Report) => {
            saved.push(read(report))
            return report
          })
          return saved
        }

        it('should save an interpretation the delivery no longer has as null, once', async () => {
          const saved = savedValues(report => report.testResultsSet[0].observations[1].interpretation)
          const results = redelivery()
          delete results[0].testResults[0].items[1].interpretation
          const report = storedReport()

          expect(await reportsService.updateReportResults(report, results)).toBe(true)
          expect(saved).toEqual([null])
          // Left out of the report afterwards, as the merge leaves it
          expect(report.testResultsSet[0].observations[1]).not.toHaveProperty('interpretation')

          // Delivered again: stored as null, nothing changes
          const cleared = storedReport()
          cleared.testResultsSet[0].observations[1].interpretation = null
          expect(await reportsService.updateReportResults(cleared, results)).toBe(false)
          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
        })
      })

      it.each<[string, (report: Report, results: ProviderResult[]) => void]>([
        ['a changed observation value', (_report, results) => {
          results[0].testResults[0].items[0].valueQuantity = { value: 101.2, units: 'mg/dL' }
        }],
        ['a changed observation interpretation', (_report, results) => {
          results[0].testResults[0].items[1].interpretation = { code: TestResultItemInterpretationCode.CRITICAL_HIGH, text: 'Critical high' }
        }],
        ['a new observation', (_report, results) => {
          results[0].testResults[0].items.push({ seq: 4, code: 'BUN', name: 'BUN', status: TestResultItemStatus.DONE, valueString: '18' })
        }],
        ['a new test result', (_report, results) => {
          results[0].testResults.push({
            seq: 2,
            code: 'HEM',
            name: 'Hematology',
            items: [{ seq: 1, code: 'HCT', name: 'Hematocrit', status: TestResultItemStatus.DONE, valueString: '45' }]
          })
        }],
        ['a changed test result status', (report) => {
          report.testResultsSet[0].status = 'PENDING'
        }],
        ['a changed report status', (_report, results) => {
          results[0].status = 'PARTIAL'
        }],
        ['changed test result notes', (_report, results) => {
          results[0].testResults[0].notes = 'Lipemic sample'
        }],
        ['changed observation notes', (_report, results) => {
          results[0].testResults[0].items[1].notes = 'Repeated twice'
        }],
        // Every other value the merge writes: each is compared because the merge writes it
        ['a changed observation string value', (_report, results) => {
          results[0].testResults[0].items[2].valueString = 'Moderate hemolysis'
        }],
        ['changed observation units', (_report, results) => {
          results[0].testResults[0].items[0].units = 'mmol/L'
        }],
        ['a changed observation reference range', (_report, results) => {
          results[0].testResults[0].items[0].referenceRange = [{ type: 'NORMAL', low: 70, high: 110, text: '70 - 110' }]
        }],
        ['a changed observation status', (_report, results) => {
          results[0].testResults[0].items[2].status = TestResultItemStatus.CANCELLED
        }],
        ['a changed observation sequence', (_report, results) => {
          results[0].testResults[0].items[2].seq = 4
        }],
        ['a changed test result device', (_report, results) => {
          results[0].testResults[0].deviceId = 'analyzer-2'
        }],
        ['a changed test result sequence, with test results matched by name', (_report, results) => {
          // Matched by code and sequence, a test result with another sequence is a new one
          (reportsService as any).featureFlags.isEnabled.mockReturnValueOnce(true)
          results[0].testResults[0].seq = 2
        }]
      ])('should save and report an update for %s', async (_change, change) => {
        const report = storedReport()
        const results = redelivery()
        change(report, results)

        expect(await reportsService.updateReportResults(report, results)).toBe(true)
        expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
      })

      describe('PDF', () => {
        const storedPdf = { id: 'attachment-1', uri: null, contentType: 'application/pdf', data: 'JVBERi0xLjQK' }
        const OTHER_PDF = 'JVBERi0xLjcK'
        const sha256 = (data: string): string => createHash('sha256').update(data).digest('hex')
        // The stored PDF as its query reads it: its content type, and its data as the digest MySQL computes
        const storedPdfRow = (data = storedPdf.data): unknown => ({ contentType: 'application/pdf', dataDigest: sha256(data) })
        const withPdf = (data: string): ProviderResult[] => {
          const results = redelivery()
          results[0].pdfReport = [{ contentType: 'application/pdf', data }]
          return results
        }

        it('should read the stored PDF digest and not take the same PDF delivered again for a change', async () => {
          // The results flow loads reports without their PDF
          const query = rawQueryBuilder([storedPdfRow()])
          ;(reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValueOnce(query)

          expect(await reportsService.updateReportResults(storedReport(), withPdf(storedPdf.data))).toBe(false)
          expect(reportsRepositoryMock.createQueryBuilder).toHaveBeenCalledTimes(1)
          // MySQL digests the stored data, so no PDF is read to compare
          expect(query.addSelect).toHaveBeenCalledWith('SHA2(presentedFrom.data, 256)', 'dataDigest')
          expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
        })

        it('should save and report an update for a PDF whose stored digest differs', async () => {
          (reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValueOnce(rawQueryBuilder([storedPdfRow()]))

          expect(await reportsService.updateReportResults(storedReport(), withPdf(OTHER_PDF))).toBe(true)
          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
        })

        it('should save and report an update for a PDF the report does not have yet', async () => {
          (reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValueOnce(rawQueryBuilder([]))

          expect(await reportsService.updateReportResults(storedReport(), withPdf(storedPdf.data))).toBe(true)
          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
        })

        it('should not take the PDF a loaded report has, delivered again, for a change', async () => {
          const report = storedReport()
          report.presentedFrom = [storedPdf] as unknown as Report['presentedFrom']

          expect(await reportsService.updateReportResults(report, withPdf(storedPdf.data))).toBe(false)
          expect(reportsRepositoryMock.createQueryBuilder).not.toHaveBeenCalled()
          expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
        })

        it('should save and report an update for a changed PDF', async () => {
          const report = storedReport()
          report.presentedFrom = [storedPdf] as unknown as Report['presentedFrom']

          expect(await reportsService.updateReportResults(report, withPdf(OTHER_PDF))).toBe(true)
          expect(reportsRepositoryMock.createQueryBuilder).not.toHaveBeenCalled()
          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
        })
      })
    })
  })

  describe('buildReportEvent()', () => {
    const integration = {
      id: 'integration-1',
      providerConfiguration: { providerId: 'wisdom-panel' },
      practice: { id: 'practice-1' }
    } as unknown as Integration
    const buildReport = (): Report => ({
      id: 'report-1',
      orderId: 'order-1',
      order: { requisitionId: 'REQ-1' },
      presentedFrom: [{ contentType: 'application/pdf', data: 'pdf' }]
    }) as unknown as Report

    it('should build a report:created event without the PDF', () => {
      const report = buildReport()

      expect(reportsService.buildReportEvent(report, integration, EventType.REPORT_CREATED)).toEqual({
        namespace: EventNamespace.REPORTS,
        type: EventType.REPORT_CREATED,
        providerId: 'wisdom-panel',
        practiceId: 'practice-1',
        integrationId: 'integration-1',
        accessionId: 'REQ-1',
        data: { practice: integration.practice, orderId: 'order-1', reportId: 'report-1', report }
      })
      expect(report).not.toHaveProperty('presentedFrom')
    })

    it('should build a report:updated event without the PDF', () => {
      const report = buildReport()

      const event = reportsService.buildReportEvent(report, integration, EventType.REPORT_UPDATED)

      expect(event.type).toBe(EventType.REPORT_UPDATED)
      expect(event.data).toEqual({ practice: integration.practice, orderId: 'order-1', reportId: 'report-1', report })
      expect(report).not.toHaveProperty('presentedFrom')
    })
  })

  describe('republishReportEvent()', () => {
    const buildReport = (): Report => ({
      id: 'report-1',
      orderId: 'order-1',
      status: ReportStatus.PARTIAL,
      order: { id: 'order-1', integrationId: 'integration-1', requisitionId: 'REQ-1', externalId: 'EXT-1' },
      testResultsSet: [{ id: 'test-result-1', seq: 0, code: 'CBC', name: 'Complete Blood Count', observations: [] }],
      presentedFrom: [{ id: 'attachment-1', contentType: 'application/pdf', data: 'pdf' }]
    }) as unknown as Report
    let queryBuilder: Record<string, jest.Mock>

    beforeEach(() => {
      queryBuilder = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(buildReport())
      }
      ;(reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValue(queryBuilder)
      eventsServiceMock.publishEvent.mockImplementation(async (dto) => ({
        event: { ...dto, _id: 'event-2', seq: 99, createdAt: new Date('2026-10-10T00:00:00Z') },
        deliveries: [{ subscriptionId: 'subscription-1', status: 'sent' }]
      }))
    })

    const publishedDto = (): any => eventsServiceMock.publishEvent.mock.calls[0][0]

    it('should republish the current report as report:updated when no source event is given', async () => {
      const published = await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      expect(queryBuilder.where).toHaveBeenCalledWith('report.id = :reportId', { reportId: 'report-1' })
      expect(integrationsServiceMock.findById).toHaveBeenCalledWith('integration-1')
      expect(publishedDto()).toEqual({
        namespace: EventNamespace.REPORTS,
        type: EventType.REPORT_UPDATED,
        providerId: 'integration-1',
        practiceId: undefined,
        integrationId: 'integration-1',
        accessionId: 'REQ-1',
        data: expect.objectContaining({ orderId: 'order-1', reportId: 'report-1' }),
        context: { republish: { sourceEventId: null, requestedAt: expect.any(Date) } }
      })
      expect(published.event.seq).toBe(99)
      expect(published.deliveries).toEqual([{ subscriptionId: 'subscription-1', status: 'sent' }])
    })

    it('should bound the delivery, so an unreachable subscriber cannot hold the request past a proxy timeout', async () => {
      await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      expect(eventsServiceMock.publishEvent).toHaveBeenCalledWith(expect.anything(), {
        retryOptions: { maxRetries: 1, retryDelayInMs: 1000, timeoutInMs: 10000 },
        timeoutInMs: 20000
      })
    })

    it('should load the production update graph and leave the PDF out of report:updated', async () => {
      await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      // The golden test reuses one report object, so only this pins the relations loaded
      expect(queryBuilder.leftJoinAndSelect.mock.calls).toEqual([
        ['report.order', 'order'],
        ['order.veterinarian', 'veterinarian'],
        ['order.patient', 'patient'],
        ['order.client', 'client'],
        ['client.identifier', 'clientIdentifier'],
        ['veterinarian.identifier', 'veterinarianIdentifier'],
        ['patient.identifier', 'identifier'],
        ['report.testResultsSet', 'testResult'],
        ['report.patient', 'reportPatient'],
        ['reportPatient.identifier', 'reportPatientIdentifier'],
        ['testResult.observations', 'observation']
      ])
      expect(queryBuilder.orderBy).toHaveBeenCalledWith('testResult.seq', 'ASC')
      expect(queryBuilder.addOrderBy).toHaveBeenCalledWith('observation.seq', 'ASC')
      expect(queryBuilder.leftJoinAndSelect).not.toHaveBeenCalledWith('order.tests', expect.any(String))
      expect(queryBuilder.leftJoinAndSelect).not.toHaveBeenCalledWith('report.presentedFrom', expect.any(String))
      expect(publishedDto().data.report).not.toHaveProperty('presentedFrom')
    })

    it('should republish a report:created source event as report:updated, without the PDF', async () => {
      eventsServiceMock.findById.mockResolvedValueOnce({ _id: 'event-1', type: EventType.REPORT_CREATED, data: { reportId: 'report-1' } })

      await reportsService.republishReportEvent('report-1', { sourceEventId: 'event-1', requestedBy: 'jane@example.com' })

      expect(eventsServiceMock.findById).toHaveBeenCalledWith('event-1')
      expect(queryBuilder.leftJoinAndSelect).not.toHaveBeenCalledWith('order.tests', expect.any(String))
      expect(queryBuilder.leftJoinAndSelect).not.toHaveBeenCalledWith('report.presentedFrom', expect.any(String))
      expect(publishedDto().type).toBe(EventType.REPORT_UPDATED)
      expect(publishedDto().data.report).not.toHaveProperty('presentedFrom')
      expect(publishedDto().context).toEqual({ republish: { sourceEventId: 'event-1', requestedAt: expect.any(Date) } })
    })

    it('should reject a source event that no longer exists', async () => {
      eventsServiceMock.findById.mockResolvedValueOnce(null)

      await expect(reportsService.republishReportEvent('report-1', { sourceEventId: 'event-1', requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(NotFoundException)
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should reject a source event that is not a report event', async () => {
      eventsServiceMock.findById.mockResolvedValueOnce({ _id: 'event-1', type: EventType.ORDER_CREATED, data: { reportId: 'report-1' } })

      await expect(reportsService.republishReportEvent('report-1', { sourceEventId: 'event-1', requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(BadRequestException)
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should reject a source event of another report', async () => {
      eventsServiceMock.findById.mockResolvedValueOnce({ _id: 'event-1', type: EventType.REPORT_UPDATED, data: { reportId: 'report-2' } })

      await expect(reportsService.republishReportEvent('report-1', { sourceEventId: 'event-1', requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(BadRequestException)
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should reject a report source event without a report id', async () => {
      eventsServiceMock.findById.mockResolvedValueOnce({ _id: 'event-1', type: EventType.REPORT_UPDATED, data: {} })

      await expect(reportsService.republishReportEvent('report-1', { sourceEventId: 'event-1', requestedBy: 'jane@example.com' }))
        .rejects.toThrow(new BadRequestException("Event 'event-1' has no reportId"))
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should accept a source event whose report id differs only in case', async () => {
      const reportId = '3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b'
      eventsServiceMock.findById.mockResolvedValueOnce({ _id: 'event-1', type: EventType.REPORT_CREATED, data: { reportId } })

      await reportsService.republishReportEvent(reportId.toUpperCase(), { sourceEventId: 'event-1', requestedBy: 'jane@example.com' })

      expect(eventsServiceMock.publishEvent).toHaveBeenCalledTimes(1)
    })

    it('should reject a report that does not exist', async () => {
      queryBuilder.getOne.mockResolvedValue(null)

      await expect(reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(NotFoundException)
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should refuse a report with no results yet, like the one every order gets on creation', async () => {
      queryBuilder.getOne.mockResolvedValue({ ...buildReport(), status: ReportStatus.REGISTERED, testResultsSet: [] })

      await expect(reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' }))
        .rejects.toThrow(new ConflictException("Report 'report-1' has no results yet"))
      expect(integrationsServiceMock.findById).not.toHaveBeenCalled()
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should reject a report without an order instead of looking up an undefined integration', async () => {
      queryBuilder.getOne.mockResolvedValue({ ...buildReport(), order: null })

      await expect(reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(NotFoundException)
      expect(integrationsServiceMock.findById).not.toHaveBeenCalled()
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should not persist anything when the integration is gone', async () => {
      integrationsServiceMock.findById.mockRejectedValueOnce(new NotFoundException('The integration was not found'))

      await expect(reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(NotFoundException)
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should not persist anything when the practice is gone', async () => {
      integrationsServiceMock.findById.mockResolvedValueOnce({ id: 'integration-1', providerConfiguration: { providerId: 'idexx' }, practice: null })

      await expect(reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' }))
        .rejects.toBeInstanceOf(NotFoundException)
      expect(eventsServiceMock.publishEvent).not.toHaveBeenCalled()
    })

    it('should republish for an integration that is not running', async () => {
      integrationsServiceMock.findById.mockResolvedValueOnce({ id: 'integration-1', status: 'STOPPED', providerConfiguration: { providerId: 'idexx' }, practice: { id: 'practice-1' } })

      await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      expect(eventsServiceMock.publishEvent).toHaveBeenCalledTimes(1)
    })

    it('should not write the report back to MySQL', async () => {
      await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
      expect(eventsServiceMock.publishEvent).toHaveBeenCalledTimes(1)
    })

    it('should log who republished and the delivery outcome', async () => {
      const logSpy = jest.spyOn((reportsService as any).logger, 'log').mockImplementation(() => {})

      await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      expect(logSpy).toHaveBeenCalledWith(
        "Republished report report-1 as 'report:updated' event event-2 (seq 99), requested by jane@example.com: 1 sent, 0 not delivered"
      )
    })

    // Golden test: the republish builds the same event the results flow emits for that report
    it('should emit the same report:updated event as the results flow, plus the republish context', async () => {
      const report = buildReport()
      jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([report])
      await reportsService.handleExternalResults({
        integrationId: 'integration-1',
        results: [{ orderId: 'EXT-1', status: 'COMPLETED', testResults: [] }]
      } as unknown as ExternalResultEventData)
      const fromResults = eventsServiceMock.addEvent.mock.calls
        .map((call) => call[0])
        .find((event) => event.type === EventType.REPORT_UPDATED)
      queryBuilder.getOne.mockResolvedValue(report)

      await reportsService.republishReportEvent('report-1', { requestedBy: 'jane@example.com' })

      const { context, ...republished } = publishedDto()
      expect(fromResults).toBeDefined()
      expect(republished).toEqual(fromResults)
      expect(context).toEqual({ republish: { sourceEventId: null, requestedAt: expect.any(Date) } })
    })
  })

  describe('findReportIdByOrderId()', () => {
    it("should return the id of the order's single report, selecting only the id", async () => {
      ;(reportsRepositoryMock.find as jest.Mock).mockResolvedValueOnce([{ id: 'report-1' }])

      await expect(reportsService.findReportIdByOrderId('order-1')).resolves.toBe('report-1')
      expect(reportsRepositoryMock.find).toHaveBeenCalledWith({ select: { id: true }, where: { orderId: 'order-1' } })
    })

    it('should return undefined when the order has no report or more than one', async () => {
      ;(reportsRepositoryMock.find as jest.Mock)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'report-1' }, { id: 'report-2' }])

      await expect(reportsService.findReportIdByOrderId('order-1')).resolves.toBeUndefined()
      await expect(reportsService.findReportIdByOrderId('order-1')).resolves.toBeUndefined()
    })
  })

  describe('handleExternalResults()', () => {
    describe('Idexx', () => {
      it('should support drop n run tests, i.e. create orders and reports', async () => {
        const externalResults: ProviderResult[] = FileUtils.loadFile('test/idexx/results-drop-n-run-02.json')
        const expectedOrder = {
          orderId: undefined,
          order: expect.objectContaining({
            integrationId: 'idexx',
            status: OrderStatus.COMPLETED,
            patient: expect.anything(),
            tests: [
              { code: 'fBNP' }
            ]
          })
        }
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(null)
        ordersServiceMock.findOrdersByExternalIds.mockResolvedValueOnce([])
        ordersServiceMock.createOrderForResult.mockResolvedValueOnce({
          integrationId: 'idexx',
          status: 'COMPLETED',
          tests: [{ code: 'fBNP' }]
        })
        await reportsService.handleExternalResults({
          integrationId: 'idexx',
          results: externalResults
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(2)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED,
          integrationId: 'idexx',
          data: expect.objectContaining(expectedOrder)
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
      })
      it('should not duplicate orders/reports for drop n run tests', async () => {
        const externalResults: ProviderResult[] = FileUtils.loadFile('test/idexx/results-drop-n-run-03.json')

        // #1: update report only
        ordersServiceMock.findOneByExternalId.mockReturnValueOnce(null)
        ordersServiceMock.saveOrder.mockResolvedValueOnce({
          externalId: '123'
        })
        await reportsService.handleExternalResults({
          integrationId: 'idexx',
          results: externalResults
        })
        // expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(2)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
        eventsServiceMock.addEvent.mockClear()

        // #2: update report only
        jest.spyOn(ordersServiceMock, 'findOneByExternalId')
          .mockReturnValueOnce({
            id: 'order-1',
            externalId: '20230330_155319_8501',
            integrationId: 'idexx',
            patient: { name: 'Toby', identifier: [] },
            client: { lastName: 'Kastorff' }
          })
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds')
          .mockResolvedValueOnce([])
        jest.spyOn(reportsService, 'findReportByOrderId')
          .mockResolvedValueOnce({
            testResultsSet: []
          } as unknown as Report)
        await reportsService.handleExternalResults({
          integrationId: 'idexx',
          results: externalResults
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED
        }))
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED
        }))
      })
      it('should set patient for reports of new drop n run test results', async () => {
        // Orphan result with non-existing report:
        //   - Order should be created and patient should be set
        //   - Report should be created and patient should be set
        const externalResultsA = FileUtils.loadFile('test/idexx/external_results-02a.json')
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(null)
        await reportsService.handleExternalResults(externalResultsA)

        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              patient: expect.any(Object),
              status: OrderStatus.PARTIAL
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              patient: expect.any(Object),
              status: ReportStatus.PARTIAL
            })
          })
        }))
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_UPDATED
        }))
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED
        }))
        jest.clearAllMocks()
      })
      it('should set patient for reports of updated drop n run test results', async () => {
        // Orphan result with existing report
        //   - Report should be updated and patient should be set
        const externalResultsB = FileUtils.loadFile('test/idexx/external_results-02b.json')
        const existingOrder = {
          id: 'order-hope',
          integrationId: 'e025ab13-d6e6-4602-a935-72c2a8c8718e',
          externalId: '20230619_135522_8720',
          status: 'PARTIAL',
          patient: {
            name: 'Hope'
          },
          client: {
            lastName: 'Larsen'
          }
        } as unknown as Order
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(existingOrder)
        ordersServiceMock.getOrderFromProvider.mockResolvedValueOnce(null)
        jest.spyOn(reportsService, 'findReportByOrderId').mockImplementationOnce(async () => {
          return {
            order: existingOrder,
            testResultsSet: []
          } as unknown as Report
        })
        await reportsService.handleExternalResults(externalResultsB)

        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              patient: expect.any(Object),
              status: ReportStatus.FINAL
            })
          })
        }))
      })
      it('should not merge in-house results for different patients', async () => {
        const externalResults3A = FileUtils.loadFile('test/idexx/external_results-03a.json')
        const externalResults3B = FileUtils.loadFile('test/idexx/external_results-03b.json')

        // #1: create order for patient Baxter, and report with Serology only
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(null)
        await reportsService.handleExternalResults(externalResults3A)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: expect.arrayContaining([
                expect.objectContaining({ code: 'Serology' })
              ])
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: expect.not.arrayContaining([
                expect.objectContaining({ code: 'Chemistry' })
              ])
            })
          })
        }))
        jest.clearAllMocks()

        // #2: update report for patient Baxter (Serology only), create report for Ty (Chemistry only)
        ordersServiceMock.findOneByExternalId
          .mockResolvedValueOnce({
            id: 'order-baxter',
            integrationId: 'e025ab13-d6e6-4602-a935-72c2a8c8718e',
            externalId: '20230722_134823_8836',
            patient: {
              name: 'Baxter'
            },
            client: {
              lastName: 'Bauguess'
            }
          })
          .mockResolvedValueOnce(null)
        jest.spyOn(reportsService, 'findReportByOrderId').mockImplementationOnce(async () => {
          return {
            order: {
              externalId: '20230722_134823_8836',
              status: 'COMPLETED'
            },
            testResultsSet: [
              {
                seq: 1,
                code: 'Serology',
                name: 'Serology',
                observations: [
                  {
                    code: 'HW',
                    name: 'Heartworm Antigen',
                    seq: 1
                  },
                  {
                    code: 'EC-EE',
                    name: 'Ehrlichia spp.',
                    seq: 2
                  },
                  {
                    code: 'Lyme',
                    name: 'Lyme (Borrelia burgdorferi)',
                    seq: 3
                  },
                  {
                    code: 'AP_spp',
                    name: 'Anaplasma spp.',
                    seq: 4
                  }
                ],
                status: 'COMPLETED'
              }
            ],
            status: 'FINAL'
          } as unknown as Report
        })
        await reportsService.handleExternalResults(externalResults3B)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: expect.arrayContaining([
                expect.objectContaining({ code: 'Serology' })
              ])
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: expect.not.arrayContaining([
                expect.objectContaining({ code: 'Chemistry' })
              ])
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: expect.arrayContaining([
                expect.objectContaining({ code: 'Chemistry' })
              ])
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: expect.not.arrayContaining([
                expect.objectContaining({ code: 'Serology' })
              ])
            })
          })
        }))
      })
      it('should not reuse another order\'s report when the identity guard refuses the externalId match', async () => {
        // A reused/typed externalId (e.g. a placeholder requisition id entered on
        // an analyzer) can resolve to an order for a different patient. The guard
        // refuses the order — the report lookup must not sneak the results onto
        // that refused order's report through the shared externalId.
        const externalResultsB = FileUtils.loadFile('test/idexx/external_results-02b.json')
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce({
          id: 'order-other-patient',
          integrationId: 'e025ab13-d6e6-4602-a935-72c2a8c8718e',
          externalId: '20230619_135522_8720',
          patient: { name: 'Tinkerbell' },
          client: { lastName: 'Bolland' }
        } as unknown as Order)
        const byOrderId = jest.spyOn(reportsService, 'findReportByOrderId')
        const byExternalOrderId = jest.spyOn(reportsService, 'findReportByExternalOrderId')
        await reportsService.handleExternalResults(externalResultsB)

        // Fresh order + fresh report; no report lookup that could cross patients
        expect(ordersServiceMock.saveOrder).toHaveBeenCalled()
        expect(byOrderId).not.toHaveBeenCalled()
        expect(byExternalOrderId).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED
        }))
      })
      it('should set veterinarian for reports of test results', async () => {
        // Orphan result with existing report
        //   - Report should be updated and patient should be set
        const externalResultsB = FileUtils.loadFile('test/idexx/external_results-veterinarian.json')
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(null)
        await reportsService.handleExternalResults(externalResultsB)

        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              veterinarian: expect.any(Object),
              status: OrderStatus.COMPLETED
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              patient: expect.any(Object),
              status: ReportStatus.FINAL
            })
          })
        }))
        jest.clearAllMocks()
      })
      it('should handle non-existing orders', async () => {
        const resultBatch: ExternalResultEventData = FileUtils.loadFile('test/idexx/anicura-batchResults.json')
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockImplementation(async () => {
          throw new HttpException('Order not found', HttpStatus.NOT_FOUND)
        })
        expect(async () => {
          await reportsService.handleExternalResults(resultBatch)
          jest.clearAllMocks()
        }).not.toThrow()
      })
      it('should reuse a concurrently created order instead of creating a duplicate (issue #320)', async () => {
        const externalOrder = { externalId: 'EXT-1', status: 'COMPLETED' }
        const existingOrder = { id: 'winner-order', externalId: 'EXT-1' } as unknown as Order
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        ordersServiceMock.findOrdersByExternalIds.mockResolvedValueOnce([])
        ordersServiceMock.getOrderFromProvider.mockResolvedValueOnce(externalOrder)
        // The re-check under the lock finds the order the concurrent handler created
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(existingOrder)

        await reportsService.handleExternalResults({
          integrationId: 'idexx',
          results: [{ id: 'r1', orderId: 'EXT-1', status: 'COMPLETED', testResults: [] }] as unknown as ProviderResult[]
        })

        expect(namedLockServiceMock.withLock).toHaveBeenCalledWith('order:idexx:EXT-1', expect.any(Function))
        expect(ordersServiceMock.createExternalOrder).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          type: EventType.ORDER_CREATED
        }))
        // The result is still filed onto a report for the winner's order
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            orderId: 'winner-order'
          })
        }))
        jest.clearAllMocks()
      })
      it('should not create an order when the re-check under the lock fails transiently (issue #320)', async () => {
        // A transient error during the re-check is NOT "order missing":
        // treating it as such would insert a duplicate of an order that may
        // already exist.
        const externalOrder = { externalId: 'EXT-1', status: 'COMPLETED' }
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        ordersServiceMock.findOrdersByExternalIds.mockResolvedValueOnce([])
        ordersServiceMock.getOrderFromProvider.mockResolvedValueOnce(externalOrder)
        ordersServiceMock.findOneByExternalId.mockRejectedValueOnce(new Error('connection lost'))

        await reportsService.handleExternalResults({
          integrationId: 'idexx',
          results: [{ id: 'r1', orderId: 'EXT-1', status: 'COMPLETED', testResults: [] }] as unknown as ProviderResult[]
        })

        expect(ordersServiceMock.createExternalOrder).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          type: EventType.ORDER_CREATED
        }))
        jest.clearAllMocks()
      })
      it('should propagate transient re-check errors for orphan results instead of creating a spurious order (issue #320)', async () => {
        // A transient error during the orphan re-check under the lock is NOT
        // "order missing": treating it as such would insert a spurious new
        // order for the orphan result.
        const externalResultsA = FileUtils.loadFile('test/idexx/external_results-02a.json')
        ordersServiceMock.findOneByExternalId.mockRejectedValueOnce(new Error('connection lost'))

        await expect(reportsService.handleExternalResults(externalResultsA)).rejects.toThrow('connection lost')

        expect(ordersServiceMock.saveOrder).not.toHaveBeenCalled()
        jest.clearAllMocks()
      })
    })
    // Regression for https://github.com/nominal-systems/dmi-api/issues/412
    // A result's order that dmi-api does not have is fetched from the provider and stored.
    // A failure there must be logged as one, naming the order, not as "not found".
    describe('an order that cannot be fetched or stored (issue #412)', () => {
      const INTEGRATION_ID = 'integration-412'
      const PROVIDER_ID = 'idexx'
      let errorSpy: jest.SpyInstance
      let warnSpy: jest.SpyInstance

      const resultsFor = (orderIds: string[]): ProviderResult[] =>
        orderIds.map(orderId => ({ id: `result-${orderId}`, orderId, status: 'COMPLETED', testResults: [] })) as unknown as ProviderResult[]
      const providerOrder = (externalId: string): any => ({ externalId, status: OrderStatus.COMPLETED })
      const createdExternalIds = (): string[] =>
        ordersServiceMock.createExternalOrder.mock.calls.map(([, externalOrder]) => externalOrder.externalId)

      beforeEach(() => {
        jest.spyOn(integrationsServiceMock, 'findById').mockResolvedValueOnce({
          id: INTEGRATION_ID,
          providerConfiguration: { providerId: PROVIDER_ID },
          practice: { id: 'practice-412' }
        })
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        ordersServiceMock.findOrdersByExternalIds.mockResolvedValueOnce([])
        errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
        warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      })

      afterEach(() => {
        errorSpy.mockRestore()
        warnSpy.mockRestore()
      })

      it('logs an order whose status update fails as an error, and goes on to the next', async () => {
        const deadlock = new Error('Deadlock found when trying to get lock; try restarting transaction')
        ordersServiceMock.getOrderFromProvider
          .mockResolvedValueOnce(providerOrder('EXT-412-1'))
          .mockResolvedValueOnce(providerOrder('EXT-412-2'))
        // Neither is in dmi-api yet when the lock is held
        ordersServiceMock.findOneByExternalId
          .mockRejectedValueOnce(new NotFoundException('The order was not found'))
          .mockRejectedValueOnce(new NotFoundException('The order was not found'))
        ordersServiceMock.updateOrderFromResults.mockRejectedValueOnce(deadlock)

        await reportsService.handleExternalResults({ integrationId: INTEGRATION_ID, results: resultsFor(['EXT-412-1', 'EXT-412-2']) })

        expect(createdExternalIds()).toEqual(['EXT-412-1', 'EXT-412-2'])
        expect(ordersServiceMock.updateOrderFromResults.mock.calls.map(([order]) => order.externalId)).toEqual(['EXT-412-1', 'EXT-412-2'])
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not fetch or store the order with external ID EXT-412-1 for its results (${PROVIDER_ID}, integration ${INTEGRATION_ID}): Deadlock found when trying to get lock; try restarting transaction`,
            deadlock.stack
          ]
        ])
        expect(warnSpy).not.toHaveBeenCalledWith('Order from provider not found -> External ID: EXT-412-1')
      })

      it('logs a failed provider fetch, an engine error that is not an Error, by its message', async () => {
        // An engine's error arrives over MQTT as a plain object
        ordersServiceMock.getOrderFromProvider
          .mockRejectedValueOnce({ status: 'error', message: 'Internal server error' })
          .mockResolvedValueOnce(providerOrder('EXT-412-2'))
        ordersServiceMock.findOneByExternalId.mockRejectedValueOnce(new NotFoundException('The order was not found'))

        await reportsService.handleExternalResults({ integrationId: INTEGRATION_ID, results: resultsFor(['EXT-412-1', 'EXT-412-2']) })

        expect(createdExternalIds()).toEqual(['EXT-412-2'])
        expect(errorSpy.mock.calls).toEqual([
          [
            `Could not fetch or store the order with external ID EXT-412-1 for its results (${PROVIDER_ID}, integration ${INTEGRATION_ID}): Internal server error`,
            undefined
          ]
        ])
        expect(warnSpy).not.toHaveBeenCalledWith('Order from provider not found -> External ID: EXT-412-1')
      })

      it('still logs an order the provider does not return as not found, at warn', async () => {
        ordersServiceMock.getOrderFromProvider.mockResolvedValueOnce(null)

        await reportsService.handleExternalResults({ integrationId: INTEGRATION_ID, results: resultsFor(['EXT-412-1']) })

        expect(createdExternalIds()).toEqual([])
        expect(warnSpy.mock.calls).toEqual([['Order from provider not found -> External ID: EXT-412-1']])
        expect(errorSpy).not.toHaveBeenCalled()
      })
    })
    describe('Antech', () => {
      it('should create orders/reports', async () => {
        const results: ProviderResult[] = FileUtils.loadFile('test/antech/results-01.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        await reportsService.handleExternalResults({
          integrationId: 'antech',
          results: results
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(results.length)
        eventsServiceMock.addEvent.mockReset()
      })
      it('should handle missing results', async () => {
        const resultsMissing01: ProviderResult[] = FileUtils.loadFile('test/antech/missing-01.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        await reportsService.handleExternalResults({
          integrationId: 'antech',
          results: resultsMissing01
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(resultsMissing01.length)
      })
      it('should create order with patient, client and vet names', async () => {
        const unknownResults: ProviderResult[] = FileUtils.loadFile('test/antech/results_unknown_unknown.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        await reportsService.handleExternalResults({
          integrationId: 'antech',
          results: unknownResults
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              integrationId: 'antech',
              status: 'COMPLETED',
              tests: [{ code: '2340' }],
              patient: { name: 'STONE', sex: 'M', species: 'Canine' },
              client: { firstName: 'Manon', lastName: 'Galloway' },
              veterinarian: { lastName: 'Banfield,Staff' }
            })
          })
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED,
          data: expect.objectContaining({
            order: expect.objectContaining({
              integrationId: 'antech',
              status: 'COMPLETED',
              tests: [{ code: '2340' }],
              patient: { name: 'JEFFERY', sex: 'M', species: 'Canine' },
              client: { firstName: 'Emily', lastName: 'Marshall' },
              veterinarian: { lastName: 'Banfield,Staff' }
            })
          })
        }))
      })
      it('should map report with patient correctly', async () => {
        const order: ProviderResult[] = FileUtils.loadFile('test/antech/orders-03-completed.json')
        const results: ProviderResult[] = FileUtils.loadFile('test/antech/results-03.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue(order)
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        await reportsService.handleExternalResults({
          integrationId: 'antech',
          results: results
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              patient: expect.objectContaining({ breed: 'Pomeranian', name: 'ZEUS', sex: 'CM', species: 'Canine' })
            })
          })
        }))
        jest.clearAllMocks()
      })
    })
    describe('Antech-V6', () => {
      it('should correctly handle Thyroid Profile report and order when first received', async () => {
        const order: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_orders_1.json')
        const results1: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_results_1.json')

        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue(order)
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)

        await reportsService.handleExternalResults({
          integrationId: 'antech-v6',
          results: results1
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              testResultsSet: [
                expect.objectContaining({ code: 'SA380', name: 'TSH', status: 'PENDING' }),
                expect.objectContaining({ code: 'SA380', name: 'Free T4 By Equilibrium Dialysis', status: 'PENDING' }),
                expect.objectContaining({ code: 'SA380', name: 'T4', status: 'PENDING' })
              ]
            })
          })
        }))
      })
      it('Should correctly process Thyroid Profile report results when they are received for the second, third and fourth time.', async () => {
        const errors: string[] = []

        const order: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_orders_1.json')
        const results1: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_results_1.json')

        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue(order)
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)

        // First version of the results
        await reportsService.handleExternalResults({
          integrationId: 'antech-v6',
          results: results1
        })

        const eventCall1 = eventsServiceMock.addEvent.mock.calls[0][0]
        const testResultSet1 = eventCall1.data.report.testResultsSet
        const testResultNamespace1 = eventCall1.namespace
        const testResultType1 = eventCall1.type

        expect(testResultNamespace1).toEqual(EventNamespace.REPORTS)
        expect(testResultType1).toEqual(EventType.REPORT_CREATED)

        expect(testResultSet1).toBeDefined()
        expect(testResultSet1.length).toBeGreaterThanOrEqual(3)

        expect(testResultSet1[0].code).toEqual('SA380')
        expect(testResultSet1[0].status).toEqual('PENDING')
        expect(testResultSet1[0].name).toEqual('TSH')

        expect(testResultSet1[1].code).toEqual('SA380')
        expect(testResultSet1[1].name).toEqual('Free T4 By Equilibrium Dialysis')
        expect(testResultSet1[1].status).toEqual('PENDING')

        expect(testResultSet1[2].code).toEqual('SA380')
        expect(testResultSet1[2].name).toEqual('T4')
        expect(testResultSet1[2].status).toEqual('PENDING')

        // Second version of the results
        const results2: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_results_2.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([{
          order: {
            externalId: '7092-VOY-37157652213',
            status: 'SUBMITTED'
          },
          status: 'REGISTERED',
          testResultsSet: [
            {
              seq: 0,
              code: 'SA380',
              name: 'TSH',
              observations: [],
              status: 'PENDING'
            },
            {
              seq: 1,
              code: 'SA380',
              name: 'Free T4 By Equilibrium Dialysis',
              observations: [],
              status: 'PENDING'
            },
            {
              seq: 2,
              code: 'SA380',
              name: 'T4',
              observations: [],
              status: 'PENDING'
            }
          ]
        }] as unknown as Report[])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue([])
        await reportsService.handleExternalResults({
          integrationId: 'antech-v6',
          results: results2
        })

        const eventCall2 = eventsServiceMock.addEvent.mock.calls[1][0]
        const testResultSet2 = eventCall2.data.report.testResultsSet
        const testResultNamespace2 = eventCall2.namespace
        const testResultType2 = eventCall2.type

        expect(testResultNamespace2).toEqual(EventNamespace.REPORTS)
        expect(testResultType2).toEqual(EventType.REPORT_UPDATED)

        expect(testResultSet2).toBeDefined()
        expect(testResultSet2.length).toBeGreaterThanOrEqual(3)

        expect(testResultSet2[0].code).toEqual('SA380')
        try { expect(testResultSet2[0].status).toEqual('COMPLETED') } catch (err) { errors.push(`Expected testResultSet2[0].status to be 'COMPLETED', got ${String(testResultSet2[0]?.status)}`) }

        expect(testResultSet2[0].name).toEqual('TSH')
        expect(testResultSet2[0].observations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              seq: 0,
              code: '4001',
              name: 'TSH',
              status: 'DONE'
            })
          ])
        )

        expect(testResultSet2[1].code).toEqual('SA380')
        expect(testResultSet2[1].name).toEqual('Free T4 By Equilibrium Dialysis')
        expect(testResultSet2[1].status).toEqual('PENDING')

        expect(testResultSet2[2].code).toEqual('SA380')
        expect(testResultSet2[2].name).toEqual('T4')
        expect(testResultSet2[2].status).toEqual('PENDING')

        // Third version of the results
        const results3: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_results_3.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([{
          order: {
            externalId: '7092-VOY-37157652213',
            status: 'SUBMITTED'
          },
          status: 'REGISTERED',
          testResultsSet: [
            {
              seq: 0,
              code: 'SA380',
              name: 'TSH',
              observations: [],
              status: 'PENDING'
            },
            {
              seq: 1,
              code: 'SA380',
              name: 'Free T4 By Equilibrium Dialysis',
              observations: [],
              status: 'PENDING'
            },
            {
              seq: 2,
              code: 'SA380',
              name: 'T4',
              observations: [],
              status: 'PENDING'
            }
          ]
        }] as unknown as Report[])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue([])
        await reportsService.handleExternalResults({
          integrationId: 'antech-v6',
          results: results3
        })

        const eventCall3 = eventsServiceMock.addEvent.mock.calls[2][0]
        const testResultSet3 = eventCall3.data.report.testResultsSet
        const testResultNamespace3 = eventCall3.namespace
        const testResultType3 = eventCall3.type

        expect(testResultNamespace3).toEqual(EventNamespace.REPORTS)
        expect(testResultType3).toEqual(EventType.REPORT_UPDATED)

        expect(testResultSet3).toBeDefined()
        expect(testResultSet3.length).toBeGreaterThanOrEqual(3)

        expect(testResultSet3[0].code).toEqual('SA380')
        expect(testResultSet3[0].status).toEqual('COMPLETED')
        expect(testResultSet3[0].name).toEqual('TSH')
        expect(testResultSet3[0].observations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              seq: 0,
              code: '4001',
              name: 'TSH',
              status: 'DONE'
            })
          ])
        )

        expect(testResultSet3[1].code).toEqual('SA380')
        expect(testResultSet3[1].name).toEqual('Free T4 By Equilibrium Dialysis')
        expect(testResultSet3[1].status).toEqual('PENDING')

        expect(testResultSet3[2].code).toEqual('SA380')
        expect(testResultSet3[2].name).toEqual('T4')
        try { expect(testResultSet3[2].status).toEqual('COMPLETED') } catch (err) { errors.push(`Expected testResultSet3[2].status to be 'COMPLETED', got ${String(testResultSet3[2]?.status)}`) }
        try {
          expect(testResultSet3[2].observations).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                seq: 0,
                code: '4022',
                name: 'T4',
                status: 'DONE'
              })
            ])
          )
        } catch (err) { errors.push(`Expected testResultSet3[2].observations to be..., got ${String(testResultSet3[2]?.observations)}`) }

        // Fourth version of the results
        const results4: ProviderResult[] = FileUtils.loadFile('test/antech-v6/ThyroidResults/thyroid_results_4.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([{
          order: {
            externalId: '7092-VOY-37157652213',
            status: 'SUBMITTED'
          },
          status: 'REGISTERED',
          testResultsSet: [
            {
              seq: 0,
              code: 'SA380',
              name: 'TSH',
              observations: [],
              status: 'PENDING'
            },
            {
              seq: 1,
              code: 'SA380',
              name: 'Free T4 By Equilibrium Dialysis',
              observations: [],
              status: 'PENDING'
            },
            {
              seq: 2,
              code: 'SA380',
              name: 'T4',
              observations: [],
              status: 'PENDING'
            }
          ]
        }] as unknown as Report[])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue([])
        await reportsService.handleExternalResults({
          integrationId: 'antech-v6',
          results: results4
        })

        const eventCall4 = eventsServiceMock.addEvent.mock.calls[3][0]
        const testResultSet4 = eventCall4.data.report.testResultsSet
        const testResultNamespace4 = eventCall4.namespace
        const testResultType4 = eventCall4.type

        expect(testResultNamespace4).toEqual(EventNamespace.REPORTS)
        expect(testResultType4).toEqual(EventType.REPORT_UPDATED)

        expect(testResultSet4).toBeDefined()
        expect(testResultSet4.length).toBeGreaterThanOrEqual(3)

        expect(testResultSet4[0].code).toEqual('SA380')
        expect(testResultSet4[0].status).toEqual('COMPLETED')
        expect(testResultSet4[0].name).toEqual('TSH')
        expect(testResultSet4[0].observations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              seq: 0,
              code: '4001',
              name: 'TSH',
              status: 'DONE'
            })
          ])
        )

        expect(testResultSet4[1].code).toEqual('SA380')
        expect(testResultSet4[1].name).toEqual('Free T4 By Equilibrium Dialysis')

        try { expect(testResultSet4[1].status).toEqual('COMPLETED') } catch (err) { errors.push(`Expected testResultSet4[1].status to be 'COMPLETED', got ${String(testResultSet4[1]?.status)}`) }

        try {
          expect(testResultSet4[1].observations).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                seq: 0,
                code: '6386',
                name: 'Free T4 Equilibrium Dialysis',
                status: 'DONE'
              })
            ])
          )
        } catch (err) { errors.push(`Expected testResultSet4[1].observations to be: , got ${String(testResultSet4[1]?.observations)}`) }

        expect(testResultSet4[2].code).toEqual('SA380')
        expect(testResultSet4[2].name).toEqual('T4')

        try { expect(testResultSet4[2].status).toEqual('COMPLETED') } catch (err) { errors.push(`Expected testResultSet4[2].status to be 'COMPLETED', got ${String(testResultSet4[2]?.status)}`) }

        try {
          expect(testResultSet4[2].observations).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                seq: 0,
                code: '4022',
                name: 'T4',
                status: 'DONE'
              })
            ])
          )
        } catch (err) { errors.push(`Expected testResultSet3[2].observations to be: , got ${String(testResultSet4[2]?.observations)}`) }

        if (errors.length > 0) {
          throw new Error(`Test failed with multiple errors:\n${errors.join('\n')}`)
        }
      })
    })
    describe('Heska', () => {
      it('should correctly match results for an order with a result batch', async () => {
        const results: ProviderResult[] = FileUtils.loadFile('test/heska/heska-results-batch-01.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([])
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue([])
        // The re-check under the find-or-create lock must miss for the order to be created
        jest.spyOn(ordersServiceMock, 'findOneByExternalId').mockResolvedValueOnce(null)
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue({
          externalId: 'DMI-DR94877',
          status: 'COMPLETED'
        } as unknown as Order)
        await reportsService.handleExternalResults({
          integrationId: 'heska',
          results: results
        })

        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(2)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.ORDERS,
          type: EventType.ORDER_CREATED
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
        eventsServiceMock.addEvent.mockReset()
      })
    })
    describe('Zoetis', () => {
      it('should correctly map report with patient on update', async () => {
        const existingReport = {
          id: '3bf510b9-8284-4af0-bd3f-4efc913c8331',
          orderId: 'fcb1e0ec-c005-4778-8a42-e4b9a7e70813',
          status: 'REGISTERED',
          createdAt: '2023-10-26T22:03:37.303Z',
          updatedAt: '2023-10-26T22:03:37.303Z',
          order: {
            id: 'fcb1e0ec-c005-4778-8a42-e4b9a7e70813',
            requisitionId: 'WDYIATM1',
            externalId: 'WDYIATM1',
            integrationId: '9da2c985-6452-40b9-84e1-84c2d3c14037',
            submissionUri: null,
            status: 'SUBMITTED',
            devices: null,
            technician: null,
            notes: null,
            editable: false,
            createdAt: '2023-10-26T22:03:36.461Z',
            updatedAt: '2023-10-26T22:03:37.000Z',
            veterinarian: {
              id: '237ae9b6-9c3c-4329-949f-0a9393904531',
              lastName: 'Anderson',
              firstName: 'Alyssa'
            },
            patient: {
              id: '2e624209-06ef-4ded-bfc9-c56e0971d5fc',
              name: 'Medicalnotes_author_test',
              sex: 'UNKNOWN',
              species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
              breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
              birthdate: '2022-08-15',
              weightMeasurement: null,
              weightUnits: null
            },
            client: {
              id: 'bab9e89c-cd52-4d3e-9301-48486db61c22',
              lastName: 'M',
              firstName: 'Srikanth',
              isStaff: false
            }
          },
          testResultsSet: [],
          patient: {
            id: '2e624209-06ef-4ded-bfc9-c56e0971d5fc',
            name: 'Medicalnotes_author_test',
            sex: 'UNKNOWN',
            species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
            breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
            birthdate: '2022-08-15',
            weightMeasurement: null,
            weightUnits: null
          }
        } as unknown as Report
        const results: ProviderResult[] = FileUtils.loadFile('test/zoetis/results-01.json')
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([existingReport])
        jest.spyOn(ordersServiceMock, 'findOrdersByExternalIds').mockResolvedValue([])
        jest.spyOn(ordersServiceMock, 'getOrderFromProvider').mockResolvedValue(null)
        await reportsService.handleExternalResults({
          integrationId: 'zoetis',
          results: results
        })
        expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED,
          data: expect.objectContaining({
            report: expect.objectContaining({
              patient: {
                id: '2e624209-06ef-4ded-bfc9-c56e0971d5fc',
                name: 'Medicalnotes_author_test',
                sex: 'UNKNOWN',
                species: '36c3cde0-bd6b-11eb-9610-302432eba3e9',
                breed: '1ddc42c3-d7ed-11ea-aa5e-302432eba3ec',
                birthdate: '2022-08-15',
                weightMeasurement: null,
                weightUnits: null
              }
            })
          })
        }))
        eventsServiceMock.addEvent.mockReset()
      })
    })
    describe('Wisdom Panel', () => {
      const externalResult = {
        integrationId: 'wisdom-panel-integration-id',
        results: [
          {
            orderId: 'WP-123',
            status: 'COMPLETED',
            testResults: [],
            pdfReport: [
              {
                contentType: 'application/pdf',
                data: 'baseEncodedPdfData'
              }
            ]
          }
        ]
      } as unknown as ExternalResultEventData
      it('should attach a report PDF for existing reports if present in results', async () => {
        jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([{
          order: {
            externalId: 'WP-123'
          },
          testResultsSet: []
        } as unknown as Report])
        // buildReportEvent strips presentedFrom from the same object after saving
        const savedReports: Report[] = []
        ;(reportsRepositoryMock.save as jest.Mock).mockImplementation(async (report: Report) => {
          savedReports.push(JSON.parse(JSON.stringify(report)))
        })
        await reportsService.handleExternalResults(externalResult)

        // The PDF must be persisted on the report before the event is built
        expect(savedReports).toHaveLength(1)
        expect(savedReports[0].presentedFrom).toEqual([
          expect.objectContaining({
            contentType: 'application/pdf',
            data: 'baseEncodedPdfData'
          })
        ])

        // It should not include the PDF data in the report event
        expect(eventsServiceMock.addEvent).toBeCalledTimes(1)
        expect(eventsServiceMock.addEvent).toBeCalledWith(expect.objectContaining({
          type: EventType.REPORT_UPDATED,
          data: expect.objectContaining({
            report: expect.not.objectContaining({
              presentedFrom: expect.any(Object)
            })
          })
        }))
      })
      it('should attach a report PDF for orphan results', async () => {
        const orphanResultsData = Object.assign({}, externalResult)
        // @ts-expect-error - trying to simulate orphan results
        delete orphanResultsData.results[0].orderId
        // A result with no order information reconciles into nothing: it gets a
        // fresh order and a fresh report rather than reusing one by externalId.
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(null)
        // buildReportEvent strips presentedFrom from the same object after saving
        const savedReports: Report[] = []
        ;(reportsRepositoryMock.save as jest.Mock).mockImplementation(async (report: Report) => {
          savedReports.push(JSON.parse(JSON.stringify(report)))
        })
        await reportsService.handleExternalResults(externalResult)

        // The PDF must be persisted on the report before the event is built
        expect(savedReports).toHaveLength(1)
        expect(savedReports[0].presentedFrom).toEqual([
          expect.objectContaining({
            contentType: 'application/pdf',
            data: 'baseEncodedPdfData'
          })
        ])

        // It should not include the PDF data in the report event
        expect(eventsServiceMock.addEvent).toBeCalledWith(expect.objectContaining({
          type: EventType.REPORT_CREATED,
          data: expect.objectContaining({
            report: expect.not.objectContaining({
              presentedFrom: expect.any(Object)
            })
          })
        }))
      })
    })
    // Regression for https://github.com/nominal-systems/dmi-api/issues/334
    // A provider result that embeds its order takes the orphan-results path.
    // When the caller supplies no pims:patient:id, the engines send the order's
    // internal patient id as the provider's patient id and the provider echoes
    // it back; some result mappers stamp the echo as pims:patient:id, others
    // under their own identifier system. A pims:patient:id on one side only must
    // file the result against the existing order, not mint a new orphan order.
    describe('one-sided pims:patient:id (issue #334)', () => {
      const EXTERNAL_ID = 'ORD-334'
      const INTEGRATION_ID = 'integration-a'
      const ECHOED_PATIENT_ID = '3f1c2b9a-7d4e-4a6b-8c5d-2e9f0a1b3c4d'
      const PIMS_PATIENT_ID = 'PIMS-PATIENT-42'

      interface IdentifierLike { system: string, value: string }

      const buildResult = (patientIdentifier: IdentifierLike[]): ProviderResult => ({
        id: 'result-334',
        orderId: EXTERNAL_ID,
        status: 'COMPLETED',
        order: {
          externalId: EXTERNAL_ID,
          status: OrderStatus.COMPLETED,
          patient: { name: 'Rex', species: 'Canine', sex: 'M', breed: 'Beagle', identifier: patientIdentifier },
          client: { firstName: 'Alice', lastName: 'Anderson', identifier: [] },
          veterinarian: { firstName: 'Dana', lastName: 'Vetson' },
          tests: [],
          editable: false
        },
        testResults: [
          {
            seq: 1,
            code: 'CBC',
            name: 'Complete Blood Count',
            items: [{ seq: 1, code: 'HCT', name: 'Hematocrit', status: 'DONE', valueString: '45' }]
          }
        ]
      }) as unknown as ProviderResult

      // A submitted order: not an orphan, with the report registered for it at submission.
      const buildSubmittedOrder = (patientIdentifier: IdentifierLike[]): Order => ({
        id: 'order-334',
        integrationId: INTEGRATION_ID,
        externalId: EXTERNAL_ID,
        status: OrderStatus.SUBMITTED,
        orphan: false,
        patient: { name: 'Rex', identifier: patientIdentifier },
        client: { lastName: 'Anderson', identifier: [] }
      }) as unknown as Order
      const buildRegisteredReport = (order: Order): Report => ({
        id: 'report-334',
        orderId: order.id,
        order,
        status: ReportStatus.REGISTERED,
        testResultsSet: []
      }) as unknown as Report

      const expectFiledAgainst = (order: Order, byOrderId: jest.SpyInstance): void => {
        // No new order...
        expect(ordersServiceMock.saveOrder).not.toHaveBeenCalled()
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          type: EventType.ORDER_CREATED
        }))
        // ...and the result lands on the existing order's report
        expect(byOrderId).toHaveBeenCalledWith(order.id)
        expect(eventsServiceMock.addEvent).not.toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_CREATED
        }))
        expect(eventsServiceMock.addEvent).toHaveBeenCalledWith(expect.objectContaining({
          namespace: EventNamespace.REPORTS,
          type: EventType.REPORT_UPDATED,
          integrationId: INTEGRATION_ID,
          data: expect.objectContaining({
            orderId: order.id,
            reportId: 'report-334'
          })
        }))
      }

      it('files the result against an order placed without a pims:patient:id when the result carries the echoed id as one', async () => {
        const order = buildSubmittedOrder([])
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(order)
        const byOrderId = jest.spyOn(reportsService, 'findReportByOrderId')
          .mockResolvedValueOnce(buildRegisteredReport(order))

        await reportsService.handleExternalResults({
          integrationId: INTEGRATION_ID,
          results: [buildResult([{ system: PimsIdentifiers.PatientID, value: ECHOED_PATIENT_ID }])]
        })

        expectFiledAgainst(order, byOrderId)
      })
      it('files the result against an order placed with a pims:patient:id when the result echoes it under the provider\'s own system', async () => {
        const order = buildSubmittedOrder([{ system: PimsIdentifiers.PatientID, value: PIMS_PATIENT_ID }])
        ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(order)
        const byOrderId = jest.spyOn(reportsService, 'findReportByOrderId')
          .mockResolvedValueOnce(buildRegisteredReport(order))

        await reportsService.handleExternalResults({
          integrationId: INTEGRATION_ID,
          results: [buildResult([{ system: 'antech:pet:id', value: PIMS_PATIENT_ID }])]
        })

        expectFiledAgainst(order, byOrderId)
      })
    })

    // Regression for https://github.com/nominal-systems/dmi-api/issues/409
    // A provider that delivers a result again, unchanged, must cost no report write and no
    // report:updated event, on both paths that update an existing report.
    describe('redelivery of a stored result (issue #409)', () => {
      const INTEGRATION_ID = 'integration-409'
      const reportUpdatedEvents = (): unknown[] => eventsServiceMock.addEvent.mock.calls
        .filter(([event]) => event.type === EventType.REPORT_UPDATED)

      describe('into the report of the order the result names', () => {
        const deliver = async (report: Report, results: ProviderResult[]): Promise<void> => {
          jest.spyOn(reportsService, 'findReportsByExternalOrderIds').mockResolvedValueOnce([report])
          ordersServiceMock.findOrdersByExternalIds.mockResolvedValueOnce([])
          await reportsService.handleExternalResults({ integrationId: INTEGRATION_ID, results })
        }

        it('should emit no report:updated and log the report as unchanged', async () => {
          const log = jest.spyOn((reportsService as any).logger, 'log')

          await deliver(storedReport(), redelivery())

          expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
          expect(log).toHaveBeenCalledWith(
            `external_results -> Got 1 results from ${INTEGRATION_ID}: 0 reports created, 0 reports updated, orders 0 orders created, 1 reports unchanged (integration ${INTEGRATION_ID})`
          )
        })

        it('should emit one report:updated when the delivery changes the report', async () => {
          const results = redelivery()
          results[0].testResults[0].items[0].valueQuantity = { value: 101.2, units: 'mg/dL' }

          await deliver(storedReport(), results)

          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
          expect(reportUpdatedEvents()).toHaveLength(1)
        })

        it('should emit no report:updated for a reference range without bounds, delivered as NaN', async () => {
          const report = storedReport()
          report.testResultsSet[0].observations[0].referenceRange = [{ type: 'NORMAL', text: 'Negative-Positive', low: null, high: null }] as any
          const results = redelivery()
          results[0].testResults[0].items[0].referenceRange = [{ type: 'NORMAL', text: 'Negative-Positive', low: NaN, high: NaN }]

          await deliver(report, results)

          expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
        })

        it('should emit one report:updated for a withdrawn interpretation, without it, and none when that is delivered again', async () => {
          const results = redelivery()
          delete results[0].testResults[0].items[1].interpretation

          await deliver(storedReport(), results)

          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
          const [[event]] = eventsServiceMock.addEvent.mock.calls
          expect(event.type).toBe(EventType.REPORT_UPDATED)
          expect(event.data.report.testResultsSet[0].observations[1]).not.toHaveProperty('interpretation')

          // The report as stored now: the interpretation is null
          const cleared = storedReport()
          cleared.testResultsSet[0].observations[1].interpretation = null
          await deliver(cleared, results)

          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
        })
      })

      describe('into the existing order a result that carries its order is reconciled with', () => {
        // The order the result's embedded order matches: same integration, patient and client
        const existingOrder = (): Order => ({
          id: 'order-409',
          integrationId: INTEGRATION_ID,
          externalId: 'ACC-409',
          status: OrderStatus.COMPLETED,
          orphan: false,
          patient: { id: 'patient-409', name: 'Rex', identifier: [] },
          client: { lastName: 'Anderson', identifier: [] }
        }) as unknown as Order
        const withOrder = (results: ProviderResult[]): ProviderResult[] => results.map(result => ({
          ...result,
          order: {
            externalId: 'ACC-409',
            status: OrderStatus.COMPLETED,
            patient: { name: 'Rex', species: 'Canine', sex: 'M' },
            client: { firstName: 'Alice', lastName: 'Anderson' },
            veterinarian: { lastName: 'Vetson' },
            tests: [{ code: 'CHEM' }]
          }
        })) as unknown as ProviderResult[]
        const deliver = async (report: Report, results: ProviderResult[]): Promise<void> => {
          ordersServiceMock.findOneByExternalId.mockResolvedValueOnce(existingOrder())
          ordersServiceMock.findOrdersByExternalIds.mockResolvedValueOnce([])
          jest.spyOn(reportsService, 'findReportByOrderId').mockResolvedValueOnce(report)
          await reportsService.handleExternalResults({ integrationId: INTEGRATION_ID, results: withOrder(results) })
        }

        it('should emit no report:updated and log the report as unchanged', async () => {
          const log = jest.spyOn((reportsService as any).logger, 'log')

          await deliver(storedReport(), redelivery())

          expect(ordersServiceMock.saveOrder).not.toHaveBeenCalled()
          expect(reportsRepositoryMock.save).not.toHaveBeenCalled()
          expect(eventsServiceMock.addEvent).not.toHaveBeenCalled()
          expect(log).toHaveBeenCalledWith(expect.stringMatching(/: 0 reports created, 0 reports updated, .*, 1 reports unchanged \(integration integration-409\)$/))
        })

        it('should emit one report:updated when the delivery changes the report', async () => {
          const results = redelivery()
          results[0].testResults[0].items.push({ seq: 4, code: 'BUN', name: 'BUN', status: TestResultItemStatus.DONE, valueString: '18' })

          await deliver(storedReport(), results)

          expect(reportsRepositoryMock.save).toHaveBeenCalledTimes(1)
          expect(eventsServiceMock.addEvent).toHaveBeenCalledTimes(1)
          expect(reportUpdatedEvents()).toHaveLength(1)
        })
      })
    })
  })

  describe('integration-scoped report lookups (issue #307)', () => {
    const makeQbSpy = (): any => {
      const qb: any = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([])
      }
      ;(reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValue(qb)
      return qb
    }

    it('scopes the report query by integrationId when provided', async () => {
      const qb = makeQbSpy()
      await reportsService.findReportsByExternalOrderIds(['1'], 'integration-A')
      expect(qb.andWhere).toHaveBeenCalledWith(
        'order.integrationId = :integrationId',
        { integrationId: 'integration-A' }
      )
    })

    it('does NOT scope by integration when integrationId is omitted (back-compat for admin lookups)', async () => {
      const qb = makeQbSpy()
      await reportsService.findReportsByExternalOrderIds(['1'])
      expect(qb.andWhere).not.toHaveBeenCalled()
    })

    it('findReportByExternalOrderId forwards integrationId to the scoped lookup', async () => {
      const spy = jest
        .spyOn(reportsService, 'findReportsByExternalOrderIds')
        .mockResolvedValueOnce([])
      await reportsService.findReportByExternalOrderId('1', 'integration-A')
      expect(spy).toHaveBeenCalledWith(['1'], 'integration-A')
    })
  })

  describe('organization-scoped report reads', () => {
    const organization = { id: 'org-1' } as any

    const makeQbSpy = (result: { entities: unknown[], raw: unknown[] }): any => {
      const qb: any = {
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        innerJoin: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getRawAndEntities: jest.fn().mockResolvedValue(result)
      }
      ;(reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValue(qb)
      return qb
    }

    const found = (organizationId: string, report: unknown): { entities: unknown[], raw: unknown[] } => ({
      entities: [report],
      raw: [{ organizationId }]
    })

    describe('getReport()', () => {
      it('throws NotFoundException when the report does not exist', async () => {
        makeQbSpy({ entities: [], raw: [] })
        await expect(reportsService.getReport('report-1', organization)).rejects.toThrow(NotFoundException)
      })

      it('throws ForbiddenException when the report belongs to another organization', async () => {
        makeQbSpy(found('org-2', { id: 'report-1' }))
        await expect(reportsService.getReport('report-1', organization)).rejects.toThrow(ForbiddenException)
      })

      it('returns the report when it belongs to the organization', async () => {
        const report = { id: 'report-1' }
        makeQbSpy(found('org-1', report))
        await expect(reportsService.getReport('report-1', organization)).resolves.toBe(report)
      })
    })

    describe('getPresentedForm()', () => {
      it('throws ForbiddenException when the report belongs to another organization', async () => {
        makeQbSpy(found('org-2', { id: 'report-1', presentedFrom: [] }))
        await expect(reportsService.getPresentedForm('report-1', organization)).rejects.toThrow(ForbiddenException)
      })

      it('returns the presented form when the report belongs to the organization', async () => {
        const presentedFrom = [{ id: 'attachment-1' }]
        makeQbSpy(found('org-1', { id: 'report-1', presentedFrom }))
        await expect(reportsService.getPresentedForm('report-1', organization)).resolves.toBe(presentedFrom)
      })
    })

    describe('getPresentedFormAttachment()', () => {
      it('throws ForbiddenException when the report belongs to another organization', async () => {
        makeQbSpy(found('org-2', { id: 'report-1', presentedFrom: [{ id: 'attachment-1' }] }))
        await expect(
          reportsService.getPresentedFormAttachment('report-1', 'attachment-1', organization)
        ).rejects.toThrow(ForbiddenException)
      })

      it('returns the matching attachment when the report belongs to the organization', async () => {
        const attachment = { id: 'attachment-1' }
        makeQbSpy(found('org-1', { id: 'report-1', presentedFrom: [attachment] }))
        await expect(
          reportsService.getPresentedFormAttachment('report-1', 'attachment-1', organization)
        ).resolves.toBe(attachment)
      })
    })

    describe('findForOrder()', () => {
      it('throws NotFoundException when no report exists for the order', async () => {
        makeQbSpy({ entities: [], raw: [] })
        await expect(reportsService.findForOrder('order-1', organization)).rejects.toThrow(
          new NotFoundException("Report for order 'order-1' not found")
        )
      })

      it('throws ForbiddenException when the order belongs to another organization', async () => {
        makeQbSpy(found('org-2', { id: 'report-1' }))
        await expect(reportsService.findForOrder('order-1', organization)).rejects.toThrow(ForbiddenException)
      })

      it('returns the report when the order belongs to the organization', async () => {
        const report = { id: 'report-1' }
        makeQbSpy(found('org-1', report))
        await expect(reportsService.findForOrder('order-1', organization)).resolves.toBe(report)
      })
    })
  })

  describe('admin presented form reads', () => {
    const makeAdminQbSpy = (report: unknown): any => {
      const qb: any = {
        leftJoin: jest.fn().mockReturnThis(),
        leftJoinAndSelect: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getOne: jest.fn().mockResolvedValue(report)
      }
      ;(reportsRepositoryMock.createQueryBuilder as jest.Mock).mockReturnValue(qb)
      return qb
    }

    describe('getPresentedFormForAdmin()', () => {
      it('returns the attachments of any organization without loading their data', async () => {
        const presentedFrom = [{ id: 'attachment-1', contentType: 'application/pdf', uri: 'https://example.com/a.pdf' }]
        const qb = makeAdminQbSpy({ id: 'report-1', presentedFrom })

        await expect(reportsService.getPresentedFormForAdmin('report-1')).resolves.toBe(presentedFrom)
        expect(qb.leftJoin).toHaveBeenCalledWith('report.presentedFrom', 'presentedFrom')
        expect(qb.addSelect).toHaveBeenCalledWith(['presentedFrom.id', 'presentedFrom.contentType', 'presentedFrom.uri'])
        expect(qb.leftJoinAndSelect).not.toHaveBeenCalled()
        expect(qb.where).toHaveBeenCalledWith('report.id = :reportId', { reportId: 'report-1' })
      })

      it('throws NotFoundException when the report does not exist', async () => {
        makeAdminQbSpy(null)

        await expect(reportsService.getPresentedFormForAdmin('report-1')).rejects.toThrow(
          new NotFoundException("Report 'report-1' not found")
        )
      })

      it('throws NotFoundException when the report has no attachments', async () => {
        makeAdminQbSpy({ id: 'report-1', presentedFrom: [] })

        await expect(reportsService.getPresentedFormForAdmin('report-1')).rejects.toThrow(
          new NotFoundException("Presented form for report 'report-1' not found")
        )
      })
    })

    describe('getPresentedFormAttachmentForAdmin()', () => {
      const attachmentId = '3f1c2b9a-7d4e-4a6b-8c5d-2e9f0a1b3c4d'

      it('returns the matching attachment, matching the UUID case-insensitively', async () => {
        const attachment = { id: attachmentId.toUpperCase(), data: 'pdf' }
        const qb = makeAdminQbSpy({ id: 'report-1', presentedFrom: [attachment] })

        await expect(
          reportsService.getPresentedFormAttachmentForAdmin('report-1', attachmentId)
        ).resolves.toBe(attachment)
        expect(qb.leftJoinAndSelect).toHaveBeenCalledWith(
          'report.presentedFrom',
          'presentedFrom',
          'presentedFrom.id = :attachmentId',
          { attachmentId }
        )
        expect(qb.where).toHaveBeenCalledWith('report.id = :reportId', { reportId: 'report-1' })
      })

      it('throws NotFoundException when the report does not exist', async () => {
        makeAdminQbSpy(null)

        await expect(
          reportsService.getPresentedFormAttachmentForAdmin('report-1', attachmentId)
        ).rejects.toThrow(new NotFoundException("Report 'report-1' not found"))
      })

      it('throws NotFoundException when the presented form does not exist', async () => {
        makeAdminQbSpy({ id: 'report-1', presentedFrom: null })

        await expect(
          reportsService.getPresentedFormAttachmentForAdmin('report-1', attachmentId)
        ).rejects.toThrow(new NotFoundException("Presented form for report 'report-1' not found"))
      })

      it('throws NotFoundException when the attachment is not in the presented form', async () => {
        makeAdminQbSpy({ id: 'report-1', presentedFrom: [{ id: 'another-attachment' }] })

        await expect(
          reportsService.getPresentedFormAttachmentForAdmin('report-1', attachmentId)
        ).rejects.toThrow(
          new NotFoundException(`Attachment '${attachmentId}' not found in presented form of report 'report-1'`)
        )
      })
    })
  })
})
