import { BadRequestException, ConflictException, ForbiddenException, forwardRef, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common'
import { InjectRepository } from '@nestjs/typeorm'
import { FindManyOptions, Repository, SelectQueryBuilder } from 'typeorm'
import { Report } from './entities/report.entity'
import { FindOneOfTypeOptions, toFindOneOptions } from '../common/typings/find-one-of-type-options.interface'
import { Order } from '../orders/entities/order.entity'
import {
  Attachment,
  Order as ExternalOrder,
  ProviderResult,
  ProviderTestResultItem,
  ReportStatus
} from '@nominal-systems/dmi-engine-common'
import { EventsService } from '../events/services/events.service'
import { EventNamespace } from '../events/constants/event-namespace.enum'
import { EventType } from '../events/constants/event-type.enum'
import { TestResult } from './entities/test-result.entity'
import { Observation } from './entities/observation.entity'
import { IntegrationsService } from '../integrations/integrations.service'
import { arrayDiff } from '../common/utils/array-diff'
import { describeError } from '../common/utils/describe-error'
import { OrdersService } from '../orders/orders.service'
import { Organization } from '../organizations/entities/organization.entity'
import { resultStatusMapper, testResultStatusMapper } from '../common/utils/result-status.helper'
import { ProviderResultUtils } from '../common/utils/provider-result-utils'
import { isNil, isNullOrEmpty } from '../common/utils/shared.utils'
import { Attachment as AttachmentEntity } from '../common/entities/attachment.entity'
import { ExternalResultEventData } from '../common/typings/internal-event-data.interface'
import { FEATURE_FLAG_PROVIDER, FeatureFlagProvider, TEST_RESULT_MATCH_BY_NAME_FLAG } from '../feature-flags/feature-flag.interface'
import { NamedLockService, orderLockKey } from '../common/services/named-lock.service'
import { Integration } from '../integrations/entities/integration.entity'
import { AddEventDto } from '../events/dto/add-event.dto'
import { REPUBLISH_DELIVERY_OPTIONS, ReportEventType, RepublishReportOptions } from './interfaces/republish.interface'
import { EventDocument } from '../events/entities/event.entity'
import { PublishedEvent } from '../events/interfaces/published-event.interface'
import { matchesStoredValue } from '../common/utils/matches-stored-value'
import { createHash } from 'crypto'

// A delivery merged into the test results and observations of a report (issue #409): what they
// stored before the merge, and the fields the merge writes on them. The merge writes every
// delivered value through assign() or removeInterpretation(), which record the field, so the
// change check compares exactly the fields a delivery writes, with no list of them to keep in step.
export class ResultsMerge {
  // Shallow copies: the merge assigns new values rather than mutating the stored ones, so a
  // shallow copy keeps what is stored
  private readonly stored = new Map<object, Record<string, unknown>>()
  private readonly written = new Map<object, Set<string>>()

  constructor (testResults: TestResult[] = []) {
    for (const testResult of testResults) {
      this.stored.set(testResult, { ...testResult })
      for (const observation of testResult.observations ?? []) {
        this.stored.set(observation, { ...observation })
      }
    }
  }

  assign<T extends object, K extends keyof T & string> (entity: T, field: K, value: T[K]): void {
    entity[field] = value
    this.record(entity, field)
  }

  // The interpretation is the one value the merge deletes when a delivery has none
  removeInterpretation (observation: Observation): void {
    delete observation.interpretation
    this.record(observation, 'interpretation')
  }

  // Whether the merge changed what the entity stores. The fields it wrote are compared once the
  // merge is done, not as each is written: items sharing a code are applied in turn, so a value
  // can pass through another and back.
  isChanged (entity: object): boolean {
    const before = this.stored.get(entity)
    // Not there before the delivery: created by it
    if (before === undefined) return true
    const after = entity as Record<string, unknown>
    // TypeORM does not write a property that is undefined, so only a defined value can change a column
    return [...this.written.get(entity) ?? []].some(field =>
      after[field] !== undefined && !matchesStoredValue(before[field], after[field])
    )
  }

  // Whether the merge deleted a stored interpretation because the delivery has none: the one value
  // it clears on purpose. Other values a delivery omits are assigned undefined, which TypeORM does
  // not write, so they stay as stored and are no change.
  isWithdrawnInterpretation (observation: Observation): boolean {
    const before = this.stored.get(observation)
    return before !== undefined && observation.interpretation === undefined && !isNil(before.interpretation)
  }

  private record (entity: object, field: string): void {
    const fields = this.written.get(entity) ?? new Set<string>()
    fields.add(field)
    this.written.set(entity, fields)
  }
}

// A report PDF as a delivery is compared with the stored one: its content type and the SHA-256
// digest of its data, which MySQL computes for a stored PDF so that none is read to compare
interface PdfDigest {
  contentType: string | null
  dataDigest: string | null
}

function pdfDigest ({ contentType, data }: AttachmentEntity): PdfDigest {
  return { contentType, dataDigest: data == null ? null : createHash('sha256').update(data).digest('hex') }
}

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name)

  constructor (
    @InjectRepository(Report) private readonly reportsRepository: Repository<Report>,
    @InjectRepository(TestResult) private readonly testResultRepository: Repository<TestResult>,
    @Inject(forwardRef(() => OrdersService)) private readonly ordersService: OrdersService,
    @Inject(IntegrationsService) private readonly integrationsService: IntegrationsService,
    @Inject(EventsService) private readonly eventsService: EventsService,
    @Inject(FEATURE_FLAG_PROVIDER) private readonly featureFlags: FeatureFlagProvider,
    @Inject(NamedLockService) private readonly namedLockService: NamedLockService
  ) {
  }

  async findAll (
    options?: FindManyOptions<Report>
  ): Promise<Report[]> {
    return await this.reportsRepository.find(options)
  }

  async findOne (
    args: FindOneOfTypeOptions<Report>
  ): Promise<Report> {
    const report = await this.reportsRepository.findOne(toFindOneOptions(args))

    if (report == null) {
      throw new NotFoundException('Report not found')
    }

    return report
  }

  async getReport (
    id: string,
    organization: Organization
  ): Promise<Report> {
    const report = await this.loadReportForOrganization(
      this.reportsRepository.createQueryBuilder('report')
        .leftJoinAndSelect('report.patient', 'patient')
        .leftJoinAndSelect('report.testResultsSet', 'testResult')
        .leftJoinAndSelect('testResult.observations', 'observation')
        .leftJoinAndSelect('report.presentedFrom', 'presentedFrom')
        .where('report.id = :id', { id })
        .orderBy('testResult.seq', 'ASC')
        .addOrderBy('observation.seq', 'ASC'),
      organization.id
    )

    if (report == null) {
      throw new NotFoundException(`Report '${id}' not found`)
    }

    return report
  }

  private async loadReportForOrganization (
    qb: SelectQueryBuilder<Report>,
    organizationId: string
  ): Promise<Report | null> {
    const { entities, raw } = await qb
      .innerJoin('report.order', 'order')
      .innerJoin('order.integration', 'integration')
      .innerJoin('integration.providerConfiguration', 'providerConfiguration')
      .addSelect('providerConfiguration.organizationId', 'organizationId')
      .getRawAndEntities()

    const report = entities[0]
    if (report != null && raw[0]?.organizationId !== organizationId) {
      throw new ForbiddenException("You don't have access to this resource")
    }

    return report ?? null
  }

  async registerForOrder (
    order: Order
  ): Promise<Report> {
    const report = this.buildRegisteredReport(order)
    return await this.reportsRepository.save(report)
  }

  async findForOrder (
    orderId: string,
    organization: Organization
  ): Promise<Report> {
    const report = await this.loadReportForOrganization(
      this.reportsRepository.createQueryBuilder('report')
        .leftJoinAndSelect('report.patient', 'patient')
        .leftJoinAndSelect('report.testResultsSet', 'testResult')
        .leftJoinAndSelect('testResult.observations', 'observation')
        .where('report.orderId = :orderId', { orderId })
        .orderBy('testResult.seq', 'ASC')
        .addOrderBy('observation.seq', 'ASC'),
      organization.id
    )

    if (report == null) {
      throw new NotFoundException(`Report for order '${orderId}' not found`)
    }

    return report
  }

  /**
   * Handles external results from a provider.
   *
   * Results can either:
   * - create new reports
   * - update existing reports
   * - create new orders (by fetching external orders)
   * - create new orders for orphan results
   * @param integrationId
   * @param results
   */
  async handleExternalResults ({
    integrationId,
    results
  }: ExternalResultEventData): Promise<void> {
    const integration = await this.integrationsService.findById(integrationId)
    const externalOrderIds = [...new Set(
      results
        .filter(result => !isNullOrEmpty(result.orderId) && isNullOrEmpty(result.order))
        .map(result => result.orderId)
    )]
    const orphanResults = results
      .filter(result => isNullOrEmpty(result.orderId) || !isNullOrEmpty(result.order))
    const createdReports: Report[] = []
    const updatedReports: Report[] = []
    const createdOrders: Order[] = []
    // Existing reports a delivery left as they were: a provider redelivering what it sent before
    let unchangedReports = 0

    // Update existing reports with new results
    const existingReports = await this.findReportsByExternalOrderIds(externalOrderIds, integrationId)
    for (const report of existingReports) {
      const resultsForReport = results.filter(result => result.orderId === report.order.externalId)
      const updated = await this.updateReportResults(report, resultsForReport)
      if (updated) {
        updatedReports.push(report)
      } else {
        unchangedReports++
      }
    }

    // Create external orders
    const externalOrders: ExternalOrder[] = []
    const nonExistingReportExternalOrderIds = arrayDiff(externalOrderIds, existingReports.map(report => report.order.externalId))
    const nonExistingReportOrders = await this.ordersService.findOrdersByExternalIds(nonExistingReportExternalOrderIds, integrationId)
    const nonExistingOrderExternalIds = arrayDiff(nonExistingReportExternalOrderIds, nonExistingReportOrders.map(order => order.externalId))
    for (const externalOrderId of nonExistingOrderExternalIds) {
      try {
        // The provider fetch stays outside the lock: it can take seconds of HTTP
        // and must not pin a pool connection while holding the lock.
        const externalOrder = await this.ordersService.getOrderFromProvider(externalOrderId, integration.providerConfiguration, integration.integrationOptions, integration.id)
        if (externalOrder == null) {
          this.logger.warn(`Order from provider not found -> External ID: ${externalOrderId}`)
          continue
        }
        this.logger.debug(`Getting order from provider -> External ID: ${externalOrderId}`)
        // Serialize find-or-create per (integrationId, externalId) so a concurrent
        // external_results/external_orders handler can't insert the same order
        // twice (issue #320).
        const { order, created } = await this.namedLockService.withLock(
          orderLockKey(integrationId, externalOrderId),
          async (manager) => {
            // Re-check under the lock: the order may have been created between
            // the batch lookup above and here.
            let existing: Order | null = null
            try {
              existing = await this.ordersService.findOneByExternalId(externalOrderId, integrationId, manager)
            } catch (error) {
              // Only "not found" means missing: a transient error must skip
              // this order instead of being treated as missing, which would
              // insert a duplicate (issue #320 review).
              if (!(error instanceof NotFoundException)) throw error
              existing = null
            }
            if (existing != null) {
              return { order: existing, created: false }
            }
            return { order: await this.ordersService.createExternalOrder(integrationId, externalOrder, manager), created: true }
          }
        )
        if (created) {
          createdOrders.push(order)
        } else {
          // The order was created concurrently by another handler: skip the
          // ORDER_CREATED event but still create its report below.
          this.logger.debug(`Order for external ID ${externalOrderId} was created concurrently, reusing Order/${order.id}`)
          nonExistingReportOrders.push(order)
        }
        const resultForOrder = results.filter(result => result.orderId === externalOrderId)
        await this.ordersService.updateOrderFromResults(order, resultForOrder[0])
        externalOrders.push(externalOrder)
      } catch (error) {
        // "Not found" is the provider returning no order, handled above: anything here is a failure
        this.logger.error(`Could not fetch or store the order with external ID ${externalOrderId} for its results (${integration.providerConfiguration.providerId}, integration ${integrationId}): ${describeError(error)}`, error instanceof Error ? error.stack : undefined)
      }
    }

    // Create orders for orphan results
    const dummyOrders: Order[] = []
    this.logger.debug(`Orphan results count: ${orphanResults.length}, externalOrderIds: ${JSON.stringify(externalOrderIds)}`)
    for (const orphanResult of orphanResults) {
      const extractedOrder: Order = ProviderResultUtils.extractOrderFromOrphanResult(orphanResult, integrationId)

      // Serialize find-or-create per (integrationId, externalId) so two concurrent
      // handlers can't both miss the lookup and insert the same order twice
      // (issue #320). The loser of the race sees the winner's order and the #307
      // window logic below decides whether to reconcile into it or create a new one.
      const { order, reconciledIntoExisting } = await this.namedLockService.withLock(
        orderLockKey(integrationId, extractedOrder.externalId),
        async (manager) => {
          let order: Order | null
          try {
            order = await this.ordersService.findOneByExternalId(extractedOrder.externalId, integrationId, manager)
          } catch (err) {
            // Only "not found" means missing: a transient error must abort the
            // event instead of being treated as missing, which would insert a
            // spurious new order for the orphan result (issue #320 review).
            if (!(err instanceof NotFoundException)) throw err
            order = null
          }

          this.logger.debug(`Orphan externalId=${extractedOrder.externalId}, existingOrder=${order?.id}, existingPatient=${order?.patient?.name}, extractedPatient=${extractedOrder.patient?.name}, existingClient=${order?.client?.lastName}, extractedClient=${extractedOrder.client?.lastName}`)

          // Reconcile into the existing order only when the patient/client identity
          // matches AND the order's externalId wasn't reused for a different episode
          // beyond the match window (issue #307). Otherwise create a new order so a
          // reused placeholder/pet-name externalId doesn't blend distinct patients.
          if (order != null) {
            const mismatch = !ProviderResultUtils.isMatchingOrder(order, extractedOrder)
            const staleReuse = ProviderResultUtils.isStaleOrphanMatch(order)
            if (mismatch || staleReuse) {
              const reason = mismatch ? 'patient/client mismatch' : 'stale orphan externalId reuse'
              this.logger.warn(`Orphan result externalId ${extractedOrder.externalId} matched order ${order.id} but ${reason}. Creating new order.`)
              order = null
            }
          }

          const reconciledIntoExisting = order != null
          if (order == null) {
            order = await this.ordersService.saveOrder(extractedOrder, manager)
            dummyOrders.push(order)
          }
          return { order, reconciledIntoExisting }
        }
      )
      const patient = order.patient !== null ? order.patient : extractedOrder.patient
      // Reuse only the report that belongs to the order we reconciled into.
      // Resolving the report by externalId here can return a report attached to
      // an order the guard above just refused, filing this result's observations
      // onto another patient's report.
      let report = reconciledIntoExisting
        ? await this.findReportByOrderId(order.id)
        : null
      if (report == null) {
        report = new Report()
        report.order = order
        report.testResultsSet = []
        report.patient = patient
        createdReports.push(report)
        await this.updateReportResults(report, [orphanResult])
      } else {
        report.patient = patient
        if (await this.updateReportResults(report, [orphanResult])) {
          updatedReports.push(report)
        } else {
          unchangedReports++
        }
      }
    }

    // Notify about new orders
    for (const order of [...createdOrders, ...dummyOrders]) {
      await this.eventsService.addEvent({
        namespace: EventNamespace.ORDERS,
        type: EventType.ORDER_CREATED,
        providerId: integration.providerConfiguration.providerId,
        practiceId: integration.practice.id,
        integrationId: integrationId,
        accessionId: order.requisitionId,
        data: {
          practice: integration.practice,
          orderId: order.id,
          order: order
        }
      })
    }

    // Create new reports with unmatched results
    for (const order of [...nonExistingReportOrders, ...createdOrders]) {
      const report = this.buildRegisteredReport(order)
      const resultsForReport = results.filter(result => result.orderId === order.externalId)
      await this.updateReportResults(report, resultsForReport)
      createdReports.push(report)
    }

    // Notify about new reports
    for (const report of createdReports) {
      await this.eventsService.addEvent(this.buildReportEvent(report, integration, EventType.REPORT_CREATED))
    }

    // Notify about updated reports
    for (const report of updatedReports) {
      await this.eventsService.addEvent(this.buildReportEvent(report, integration, EventType.REPORT_UPDATED))
    }

    this.logger.log(`external_results -> Got ${results.length} results from ${integration.providerConfiguration.providerId}: ${createdReports.length} reports created, ${updatedReports.length} reports updated, orders ${[...createdOrders, ...dummyOrders].length} orders created, ${unchangedReports} reports unchanged (integration ${integrationId})`)
  }

  private reportGraphQuery (): SelectQueryBuilder<Report> {
    return this.reportsRepository.createQueryBuilder('report')
      .leftJoinAndSelect('report.order', 'order')
      .leftJoinAndSelect('order.veterinarian', 'veterinarian')
      .leftJoinAndSelect('order.patient', 'patient')
      .leftJoinAndSelect('order.client', 'client')
      .leftJoinAndSelect('client.identifier', 'clientIdentifier')
      .leftJoinAndSelect('veterinarian.identifier', 'veterinarianIdentifier')
      .leftJoinAndSelect('patient.identifier', 'identifier')
      .leftJoinAndSelect('report.testResultsSet', 'testResult')
      .leftJoinAndSelect('report.patient', 'reportPatient')
      .leftJoinAndSelect('reportPatient.identifier', 'reportPatientIdentifier')
      .leftJoinAndSelect('testResult.observations', 'observation')
      .orderBy('testResult.seq', 'ASC')
      .addOrderBy('observation.seq', 'ASC')
  }

  async findReportsByExternalOrderIds (
    externalOrderIds: string[],
    integrationId?: string
  ): Promise<Report[]> {
    if (externalOrderIds.length === 0) return []
    const query = this.reportGraphQuery()
      .where('order.externalId IN (:...externalOrderIds)', { externalOrderIds })
    // Scope by integration when known so a colliding externalId at a different OU
    // can't bind this OU's results onto another OU's report (issue #307).
    if (integrationId != null) {
      query.andWhere('order.integrationId = :integrationId', { integrationId })
    }
    return await query.getMany()
  }

  async findReportByOrderId (orderId: string): Promise<Report | undefined> {
    const reports = await this.reportGraphQuery()
      .where('order.id = :orderId', { orderId })
      .getMany()
    if (reports.length === 1) {
      return reports[0]
    }

    return undefined
  }

  async findReportIdByOrderId (orderId: string): Promise<string | undefined> {
    const reports = await this.reportsRepository.find({ select: { id: true }, where: { orderId } })
    return reports.length === 1 ? reports[0].id : undefined
  }

  async findReportByExternalOrderId (
    externalOrderId: string,
    integrationId?: string
  ): Promise<Report | undefined> {
    const reports = await this.findReportsByExternalOrderIds([externalOrderId], integrationId)
    if (reports.length === 1) {
      return reports[0]
    }

    return undefined
  }

  async updateReportResults (
    report: Report,
    results: ProviderResult[]
  ): Promise<boolean> {
    const providerTestResults = results
      // .filter(result => result.orderId === report.order.externalId)
      .map(result => result.testResults)
      .reduce((a, v) => a.concat(v), [])

    const resultsStatus = Array.from(new Set<string>(results.map(result => result.status)))
    const reportStatus = resultStatusMapper(resultsStatus[0])

    // Report PDF
    const pdfReport = results
      .filter(result => result.pdfReport !== undefined)
      .map(result => result.pdfReport)
      .reduce<any[]>((a, v) => a.concat(v), [])
    let pdfChanged = false
    if (pdfReport.length > 0) {
      // The results flow loads reports without their PDF, so have MySQL digest the stored one
      const storedPdf = report.presentedFrom?.map(pdfDigest) ?? await this.findStoredPdfDigests(report.id)
      this.attachPdfReport(report, pdfReport)
      pdfChanged = !matchesStoredValue(storedPdf, (report.presentedFrom ?? []).map(pdfDigest))
    }

    // Build test results set
    const integrationId = report.order?.integrationId
    const matchByName = this.featureFlags.isEnabled(TEST_RESULT_MATCH_BY_NAME_FLAG, { integrationId })

    // A redelivery matches every test result and observation, so tell an update from it
    // by comparing what is stored before and after the merge (issue #409)
    const merge = new ResultsMerge(report.testResultsSet)
    const createdTestResults: TestResult[] = []
    for (const providerTestResult of providerTestResults) {
      const providerTestResultItemStatus = Array.from(new Set<string>(providerTestResult.items.map(testResult => testResult.status)))
      const testResultStatus = testResultStatusMapper(providerTestResultItemStatus[0])
      if (providerTestResultItemStatus.length > 1) {
        this.logger.warn(`Multiple test result item status for test result '${providerTestResult.code}'`)
      }

      const existingTestResult = matchByName
        ? report.testResultsSet.find(testResult => testResult.code === providerTestResult.code && testResult.name === providerTestResult.name)
        : report.testResultsSet.find(testResult => testResult.code === providerTestResult.code && testResult.seq === providerTestResult.seq)

      if (existingTestResult != null) {
        merge.assign(existingTestResult, 'seq', providerTestResult.seq)
        merge.assign(existingTestResult, 'status', testResultStatus)
        merge.assign(existingTestResult, 'deviceId', providerTestResult.deviceId)
        merge.assign(existingTestResult, 'notes', providerTestResult.notes)
        this.updateTestResultObservations(existingTestResult, providerTestResult.items, merge)
      } else {
        const testResult = new TestResult()
        testResult.seq = providerTestResult.seq
        testResult.code = providerTestResult.code
        testResult.name = providerTestResult.name
        testResult.observations = []
        testResult.status = testResultStatus
        testResult.deviceId = providerTestResult.deviceId
        testResult.notes = providerTestResult.notes
        this.updateTestResultObservations(testResult, providerTestResult.items, merge)
        createdTestResults.push(testResult)
      }
    }

    // TypeORM would not write the deleted interpretation, so write null: withdrawing it is then a
    // change and is stored, and the next delivery without it changes nothing
    const withdrawn = report.testResultsSet
      .flatMap(testResult => testResult.observations ?? [])
      .filter(observation => merge.isWithdrawnInterpretation(observation))
    for (const observation of withdrawn) {
      merge.assign(observation, 'interpretation', null)
    }
    const testResultsChanged = report.testResultsSet.some(testResult =>
      merge.isChanged(testResult) ||
      (testResult.observations ?? []).some(observation => merge.isChanged(observation))
    )
    const updatePerformed = createdTestResults.length > 0 || testResultsChanged || pdfChanged || report.status !== reportStatus
    if (updatePerformed) {
      report.testResultsSet = report.testResultsSet.concat(createdTestResults)
      report.status = resultStatusMapper(reportStatus)
      await this.reportsRepository.save(report)
    }
    // Stored as null, a withdrawn interpretation is left out of the report again, as the merge left it
    for (const observation of withdrawn) {
      delete observation.interpretation
    }

    return updatePerformed
  }

  public updateTestResultObservations (
    testResult: TestResult,
    items: ProviderTestResultItem[],
    merge: ResultsMerge = new ResultsMerge()
  ): void {
    const observationMap: Map<string, Observation> = new Map(
      testResult.observations.map(observation => [observation.code, observation])
    )
    const newObservationCodes = arrayDiff(items.map(item => item.code), Array.from(observationMap.keys()))

    // Update existing observations
    for (const existingObservationCode of observationMap.keys()) {
      const existingObservation = observationMap.get(existingObservationCode)
      const providerItems = items.filter(item => item.code === existingObservationCode)
      if (existingObservation === undefined || providerItems.length === 0) continue
      for (const providerItem of providerItems) {
        this.updateObservationValue(existingObservation, providerItem, merge)
      }
    }

    // Create new observations
    const newObservations: Observation[] = []
    const newObservationCodesSet: Set<string> = new Set()

    for (const newObservationCode of newObservationCodes) {
      if (newObservationCodesSet.has(newObservationCode)) continue

      const filteredItems = items.filter(item => item.code === newObservationCode)

      if (filteredItems.length === 0) continue

      const observation = new Observation()
      for (const item of filteredItems) {
        observation.code = item.code
        observation.name = item.name
        this.updateObservationValue(observation, item, merge)
        newObservationCodesSet.add(observation.code)
      }

      newObservations.push(observation)
    }

    testResult.observations = testResult.observations.concat(newObservations)
  }

  // Every delivered value is written through the merge, so a redelivery can be told from an update
  private updateObservationValue (
    observation: Observation,
    item: ProviderTestResultItem,
    merge: ResultsMerge
  ): void {
    // Seq
    merge.assign(observation, 'seq', item.seq)

    // Status
    merge.assign(observation, 'status', item.status)

    // ValueX
    if (item.valueQuantity != null) {
      merge.assign(observation, 'valueQuantity', item.valueQuantity)
    } else if (item.valueString != null) {
      merge.assign(observation, 'valueString', item.valueString)
    }

    // Units
    if (item.units != null) {
      merge.assign(observation, 'units', item.units)
    }

    // Reference Range
    if (item.referenceRange != null) {
      merge.assign(observation, 'referenceRange', item.referenceRange)
    }

    // Interpretation
    if (isNullOrEmpty(item.interpretation)) {
      merge.removeInterpretation(observation)
    } else {
      merge.assign(observation, 'interpretation', {
        code: item.interpretation?.code,
        text: item.interpretation?.text
      })
    }

    // Notes
    if (item.notes != null) {
      merge.assign(observation, 'notes', item.notes)
    }
  }

  buildReportEvent (
    report: Report,
    integration: Integration,
    type: ReportEventType
  ): AddEventDto {
    // Mutates the given report: PDFs are served by GET /reports/:id/presentedForm, never in events
    delete report.presentedFrom
    return {
      namespace: EventNamespace.REPORTS,
      type,
      providerId: integration.providerConfiguration.providerId,
      practiceId: integration.practice.id,
      integrationId: integration.id,
      accessionId: report.order?.requisitionId,
      data: {
        practice: integration.practice,
        orderId: report.orderId,
        reportId: report.id,
        report: report
      }
    }
  }

  async republishReportEvent (
    reportId: string,
    { sourceEventId, requestedBy }: RepublishReportOptions
  ): Promise<PublishedEvent> {
    if (sourceEventId != null) {
      await this.assertRepublishSourceEvent(reportId, sourceEventId)
    }

    // Always report:updated, the event a lab requeue produces for a report DMI already has
    const type = EventType.REPORT_UPDATED
    const report = await this.reportGraphQuery()
      .where('report.id = :reportId', { reportId })
      .getOne()
    if (report == null) {
      throw new NotFoundException(`Report '${reportId}' not found`)
    }
    // Every order gets an empty report on creation; production never emits one without results
    if (report.testResultsSet.length === 0) {
      throw new ConflictException(`Report '${reportId}' has no results yet`)
    }
    // findById(undefined) would load an arbitrary integration
    if (report.order?.integrationId == null) {
      throw new NotFoundException(`Order for report '${reportId}' not found`)
    }

    const integration = await this.integrationsService.findById(report.order.integrationId)
    if (integration.practice == null) {
      throw new NotFoundException(`Practice for integration '${integration.id}' not found`)
    }

    const event = this.buildReportEvent(report, integration, type)
    event.context = { republish: { sourceEventId: sourceEventId ?? null, requestedAt: new Date() } }
    const published = await this.eventsService.publishEvent(event, REPUBLISH_DELIVERY_OPTIONS)

    const sent = published.deliveries.filter((delivery) => delivery.status === 'sent').length
    const eventId = String((published.event as EventDocument)._id)
    this.logger.log(`Republished report ${reportId} as '${type}' event ${eventId} (seq ${published.event.seq}), requested by ${requestedBy}: ${sent} sent, ${published.deliveries.length - sent} not delivered`)

    return published
  }

  private async assertRepublishSourceEvent (
    reportId: string,
    sourceEventId: string
  ): Promise<void> {
    const source = await this.eventsService.findById(sourceEventId)
    if (source == null) {
      throw new NotFoundException(`Event '${sourceEventId}' not found`)
    }
    if (source.type !== EventType.REPORT_CREATED && source.type !== EventType.REPORT_UPDATED) {
      throw new BadRequestException(`Event '${sourceEventId}' is not a report event`)
    }
    const sourceReportId = (source.data as { reportId?: string } | undefined)?.reportId
    if (sourceReportId == null) {
      throw new BadRequestException(`Event '${sourceEventId}' has no reportId`)
    }
    // ParseUUIDPipe accepts uppercase ids and MySQL matches them case-insensitively
    if (sourceReportId.toLowerCase() !== reportId.toLowerCase()) {
      throw new BadRequestException(`Event '${sourceEventId}' belongs to another report`)
    }
  }

  private buildRegisteredReport (
    order: Order
  ): Report {
    const report = new Report()
    report.orderId = order.id
    report.order = order
    report.patient = order.patient
    report.status = ReportStatus.REGISTERED
    report.testResultsSet = []
    return report
  }

  public attachPdfReport (
    report: Report,
    pdfReport: Attachment[]
  ): void {
    report.presentedFrom = pdfReport.filter((attachment) => {
      return attachment.contentType !== undefined && attachment.data !== undefined
    }).map(attachment => {
      const attachmentEntity = new AttachmentEntity()
      if (attachment.contentType !== undefined && attachment.data !== undefined) {
        attachmentEntity.contentType = attachment.contentType
        attachmentEntity.data = attachment.data
      }
      return attachmentEntity
    })
  }

  // The stored PDFs of a report as their content type and data digest, computed by MySQL so no PDF
  // is transferred, the way the order manifest is compared
  private async findStoredPdfDigests (
    reportId?: string
  ): Promise<PdfDigest[]> {
    // A report that is not stored yet has no PDF
    if (reportId == null) return []
    return await this.reportsRepository.createQueryBuilder('report')
      .innerJoin('report.presentedFrom', 'presentedFrom')
      .select('presentedFrom.contentType', 'contentType')
      .addSelect('SHA2(presentedFrom.data, 256)', 'dataDigest')
      .where('report.id = :reportId', { reportId })
      .getRawMany()
  }

  private printReport (
    report: Report,
    eventType: EventType
  ): void {
    console.log(`Order #${report.order.externalId} [${eventType}]`)
    for (const testResult of report.testResultsSet) {
      // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
      console.log(`  ${testResult.seq}. ${testResult.name}`)
      for (const observation of testResult.observations) {
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        console.log(`    ${observation.seq}. ${observation.name}`)
      }
    }
  }

  async getPresentedForm (
    reportId: string,
    organization: Organization
  ): Promise<AttachmentEntity[]> {
    const report = await this.loadReportForOrganization(
      this.reportsRepository.createQueryBuilder('report')
        .leftJoinAndSelect('report.presentedFrom', 'presentedFrom')
        .where('report.id = :reportId', { reportId }),
      organization.id
    )

    if (report == null) {
      throw new NotFoundException(`Report '${reportId}' not found`)
    }

    if (report.presentedFrom === null || report.presentedFrom === undefined) {
      throw new NotFoundException(`Presented form for report '${reportId}' not found`)
    }

    return report.presentedFrom
  }

  async getPresentedFormAttachment (
    reportId: string,
    attachmentId: string,
    organization: Organization
  ): Promise<AttachmentEntity> {
    const report = await this.loadReportForOrganization(
      this.reportsRepository.createQueryBuilder('report')
        .leftJoinAndSelect('report.presentedFrom', 'presentedFrom')
        .where('report.id = :reportId', { reportId }),
      organization.id
    )

    return this.pickPresentedFormAttachment(report, reportId, attachmentId)
  }

  async getPresentedFormForAdmin (
    reportId: string
  ): Promise<AttachmentEntity[]> {
    // No data: listing every attachment must not load the PDF bodies
    const report = await this.reportsRepository.createQueryBuilder('report')
      .leftJoin('report.presentedFrom', 'presentedFrom')
      .addSelect(['presentedFrom.id', 'presentedFrom.contentType', 'presentedFrom.uri'])
      .where('report.id = :reportId', { reportId })
      .getOne()

    if (report == null) {
      throw new NotFoundException(`Report '${reportId}' not found`)
    }

    // A left join yields [] when the report has no attachments
    if (report.presentedFrom == null || report.presentedFrom.length === 0) {
      throw new NotFoundException(`Presented form for report '${reportId}' not found`)
    }

    return report.presentedFrom
  }

  async getPresentedFormAttachmentForAdmin (
    reportId: string,
    attachmentId: string
  ): Promise<AttachmentEntity> {
    const report = await this.reportsRepository.createQueryBuilder('report')
      .leftJoinAndSelect('report.presentedFrom', 'presentedFrom', 'presentedFrom.id = :attachmentId', { attachmentId })
      .where('report.id = :reportId', { reportId })
      .getOne()

    return this.pickPresentedFormAttachment(report, reportId, attachmentId)
  }

  private pickPresentedFormAttachment (
    report: Report | null,
    reportId: string,
    attachmentId: string
  ): AttachmentEntity {
    if (report == null) {
      throw new NotFoundException(`Report '${reportId}' not found`)
    }

    if (report.presentedFrom == null) {
      throw new NotFoundException(`Presented form for report '${reportId}' not found`)
    }

    // MySQL matches UUIDs case-insensitively; ParseUUIDPipe accepts uppercase ids
    const attachment = report.presentedFrom.find(att => att.id.toLowerCase() === attachmentId.toLowerCase())
    if (attachment == null) {
      throw new NotFoundException(`Attachment '${attachmentId}' not found in presented form of report '${reportId}'`)
    }

    return attachment
  }
}
