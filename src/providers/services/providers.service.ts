import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit
} from '@nestjs/common'
import { ClientProxy } from '@nestjs/microservices'
import { IntegrationsService } from '../../integrations/integrations.service'
import ieMessageBuilder from '../../common/utils/ieMessageBuilder'
import { ReferenceDataStatus } from '../../common/typings/reference-data-status.interface'
import {
  Breed,
  Device,
  Operation,
  ProviderError,
  ReferenceDataResponse,
  Resource,
  Service,
  Sex,
  Species
} from '@nominal-systems/dmi-engine-common'
import {
  ProviderExternalRequestDocument,
  ProviderExternalRequests
} from '../entities/provider-external-requests.entity'
import {
  buildExternalRequestPartitionKey,
  EXTERNAL_REQUESTS_V3_COLLECTION,
  EXTERNAL_REQUESTS_V3_SHARD_KEY,
  ProviderExternalRequestsV3,
  ProviderExternalRequestV3Document
} from '../entities/provider-external-requests-v3.entity'
import { FilterQuery, Model } from 'mongoose'
import { InjectModel } from '@nestjs/mongoose'
import { ProviderRawDataDto } from '../dtos/provider-raw-data.dto'
import { InjectRepository } from '@nestjs/typeorm'
import { Provider } from '../entities/provider.entity'
import { FindManyOptions, Repository } from 'typeorm'
import { UpdateProviderDto } from '../dtos/update-provider.dto'
import { ProviderOption } from '../entities/provider-option.entity'
import { ProviderOptionDto } from '../dtos/provider-option.dto'
import { nestKeys } from '../../common/utils/nest-keys'
import { redactHeaders, redactObject, redactPayload, redactUrl } from '../../common/utils/redact'
import { PaginationDto } from '../../common/dtos/pagination.dto'
import { isNullOrEmpty, stringifyId } from '../../common/utils/shared.utils'

// Matches the TTL on external_requests_v2 (ttl_ts_30d). Cosmos evaluates it
// against the internal `_ts` (last-modified) timestamp.
const EXTERNAL_REQUESTS_TTL_SECONDS = Number(process.env.EXTERNAL_REQUESTS_TTL_SECONDS ?? 2592000)

// The highest total countExternalRequests reports; above it the total is flagged as capped.
export const EXTERNAL_REQUESTS_COUNT_CAP = 1000

// Masks credentials in a stored external request on the way out, so documents
// written before redaction was added on write are not served verbatim either.
function redactExternalRequest<T> (doc: T): T {
  const redacted: any = { ...doc }
  if (redacted.url !== undefined) {
    redacted.url = redactUrl(redacted.url)
  }
  if (redacted.headers !== undefined) {
    redacted.headers = redactHeaders(redacted.headers)
  }
  if (redacted.body !== undefined) {
    redacted.body = redactObject(redacted.body)
  }
  if (redacted.payload !== undefined) {
    redacted.payload = redactPayload(redacted.payload)
  }
  return redacted
}

@Injectable()
export class ProvidersService implements OnModuleInit {
  private readonly logger = new Logger(ProvidersService.name)
  private readonly practiceIdCache = new Map<string, string>()

  constructor (
    @InjectRepository(Provider)
    private readonly providerRepository: Repository<Provider>,
    private readonly integrationsService: IntegrationsService,
    @InjectModel(ProviderExternalRequests.name) private readonly providerExternalRequestsModel: Model<ProviderExternalRequestDocument>,
    @InjectModel(ProviderExternalRequestsV3.name) private readonly providerExternalRequestsV3Model: Model<ProviderExternalRequestV3Document>,
    @Inject('ACTIVEMQ') private readonly client: ClientProxy,
    @InjectRepository(ProviderOption) private readonly providerOptionRepository: Repository<ProviderOption>
  ) {
  }

  async onModuleInit (): Promise<void> {
    await this.ensureExternalRequestsV3Collection()
  }

  // Cosmos creates unsharded collections implicitly on first write; an
  // unsharded external_requests_v3 would put every document in a single
  // 30 GB-capped partition, silently reintroducing the 1014 storms. Creating
  // it here with an explicit shard key makes that impossible. Idempotent, and
  // a no-op (with a warning) on non-Cosmos MongoDB.
  private async ensureExternalRequestsV3Collection (): Promise<void> {
    const db = this.providerExternalRequestsV3Model.db.db
    try {
      await db.command({
        customAction: 'CreateCollection',
        collection: EXTERNAL_REQUESTS_V3_COLLECTION,
        shardKey: EXTERNAL_REQUESTS_V3_SHARD_KEY
      })
      this.logger.log(`Created sharded collection ${EXTERNAL_REQUESTS_V3_COLLECTION} (shard key: ${EXTERNAL_REQUESTS_V3_SHARD_KEY})`)
    } catch (error) {
      const message: string = error?.message ?? String(error)
      if (message.includes('already exists')) {
        // expected on every boot after the first
      } else {
        this.logger.warn(`Could not ensure sharded collection ${EXTERNAL_REQUESTS_V3_COLLECTION} (non-Cosmos MongoDB?): ${message}`)
      }
    }
    try {
      await db.collection(EXTERNAL_REQUESTS_V3_COLLECTION).createIndex(
        { _ts: 1 },
        { expireAfterSeconds: EXTERNAL_REQUESTS_TTL_SECONDS, name: 'ttl_ts_30d' }
      )
    } catch (error) {
      this.logger.warn(`Could not ensure TTL index on ${EXTERNAL_REQUESTS_V3_COLLECTION}: ${error?.message ?? String(error)}`)
    }
  }

  async findAll (
    options?: FindManyOptions<Provider>
  ): Promise<Provider[]> {
    const providers = await this.providerRepository.find(options)
    for (const provider of providers) {
      provider.integrationOptions = provider.options.filter((option) => option.providerOptionType === 'integration')
      provider.configurationOptions = provider.options.filter((option) => option.providerOptionType === 'configuration')
    }

    return providers
  }

  async findOneById (
    providerId: string
  ): Promise<Provider> {
    const provider = await this.providerRepository.findOne({
      where: { id: providerId },
      relations: ['options', 'labRequisitionParameters']
    })
    if (provider == null) {
      throw new NotFoundException('The provider doesn\'t exist')
    }
    provider.integrationOptions = provider.options.filter((option) => option.providerOptionType === 'integration')
    provider.configurationOptions = provider.options.filter((option) => option.providerOptionType === 'configuration')
    return provider
  }

  async getProviderServices (
    providerId: string,
    integrationId: string
  ): Promise<Service[]> {
    const {
      providerConfiguration: { configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })

    const { labRequisitionParameters } = await this.findOneById(providerId)

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: Resource.Services,
      operation: Operation.List,
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions,
        payload: labRequisitionParameters
      }
    })

    return await this.client.send(messagePattern, message).toPromise()
  }

  async getProviderServiceByCode (
    providerId: string,
    integrationId: string,
    code: string
  ): Promise<Service[]> {
    const {
      providerConfiguration: { configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })

    const { labRequisitionParameters } = await this.findOneById(providerId)

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: Resource.Services,
      operation: Operation.Get,
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions,
        payload: { labRequisitionParameters, code }
      }
    })
    return await this.client.send(messagePattern, message).toPromise()
  }

  async getDevices (
    providerId: string,
    integrationId: string
  ): Promise<Device[]> {
    const {
      providerConfiguration: { providerId: integrationProviderId, configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })
    // An integration of another provider is not found here either: asked of the engine in the path, it would
    // be sent this integration's credentials, and an unknown provider would only time out (#364).
    if (integrationProviderId !== providerId) {
      throw new NotFoundException('The integration was not found')
    }

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: Resource.Devices,
      operation: Operation.List,
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions
      }
    })

    try {
      return await this.client.send(messagePattern, message).toPromise()
    } catch (error) {
      this.logger.error(error)
      throw deviceLookupFailure(error)
    }
  }

  async getDataStatus (
    providerId: string,
    integrationId: string
  ): Promise<ReferenceDataStatus> {
    const {
      providerConfiguration: { configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: 'refs',
      operation: 'version',
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions
      }
    })

    return await this.client.send(messagePattern, message).toPromise()
  }

  async getBreeds (
    providerId: string,
    integrationId: string
  ): Promise<ReferenceDataResponse<Breed>> {
    const {
      providerConfiguration: { configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: 'breeds',
      operation: 'list',
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions
      }
    })

    return await this.client.send(messagePattern, message).toPromise()
  }

  async getSexes (
    providerId: string,
    integrationId: string
  ): Promise<ReferenceDataResponse<Sex>> {
    const {
      providerConfiguration: { configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: 'sexes',
      operation: 'list',
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions
      }
    })

    return await this.client.send(messagePattern, message).toPromise()
  }

  async getSpecies (
    providerId: string,
    integrationId: string
  ): Promise<ReferenceDataResponse<Species>> {
    const {
      providerConfiguration: { configurationOptions },
      integrationOptions
    } = await this.integrationsService.findOne({
      id: integrationId,
      options: {
        relations: ['providerConfiguration']
      }
    })

    const { message, messagePattern } = ieMessageBuilder(providerId, {
      resource: 'species',
      operation: 'list',
      data: {
        integrationId,
        integrationOptions,
        providerConfiguration: configurationOptions
      }
    })

    return await this.client.send(messagePattern, message).toPromise()
  }

  async checkLabRequisitionParameters (
    providerId: string,
    labRequisitionInfo: any
  ): Promise<void> {
    const provider: Provider = await this.findOneById(providerId)
    const { labRequisitionParameters } = provider
    const missingParameters: string[] = []
    const invalidParameters: string[] = []
    const unknownParameters: string[] = []
    for (const parameter of labRequisitionParameters) {
      if (parameter.required && labRequisitionInfo[parameter.name] === undefined) {
        missingParameters.push(parameter.name)
      }
      if (parameter.required && isNullOrEmpty(labRequisitionInfo[parameter.name])) {
        invalidParameters.push(parameter.name)
      }
    }
    for (const key in labRequisitionInfo) {
      if (!labRequisitionParameters.some(parameter => parameter.name === key)) {
        unknownParameters.push(key)
      }
    }
    if (missingParameters.length > 0 || unknownParameters.length > 0 || invalidParameters.length > 0) {
      let errorMessage = ''
      if (missingParameters.length > 0) {
        errorMessage += `The following lab requisition parameters are missing: ${missingParameters.join(', ')}.`
      }
      if (invalidParameters.length > 0) {
        errorMessage += `The following lab requisition parameters are required and can't be null or empty: ${invalidParameters.join(', ')}.`
      }
      if (unknownParameters.length > 0) {
        errorMessage += `The following unknown lab requisition parameters were found: ${unknownParameters.join(', ')}.`
      }
      throw new BadRequestException(errorMessage)
    }
  }

  async createProviderOptions (
    providerId: string,
    providerOptions: ProviderOptionDto[]
  ): Promise<void> {
    const provider = await this.findOneById(providerId)
    if (provider === undefined) {
      throw new BadRequestException(`The provider ${providerId} doesn't exist`)
    }
    for (const providerOption of providerOptions) {
      const existingOption = provider.options.find((option) => option.name === providerOption.name)
      if (existingOption !== undefined) {
        throw new BadRequestException(`The option ${existingOption.name} already exists`)
      }
      const option = this.providerOptionRepository.create({
        ...providerOption,
        provider
      })
      await this.providerOptionRepository.save(option)
    }
  }

  async deleteProviderOption (
    providerId: string,
    providerOptionId: string
  ): Promise<void> {
    const provider = await this.findOneById(providerId)
    if (provider === undefined) {
      throw new BadRequestException(`The provider ${providerId} doesn't exist`)
    }
    const providerOption = provider.options.find((option) => option.id === Number(providerOptionId))
    if (providerOption === undefined) {
      throw new BadRequestException(`The option ${providerOptionId} doesn't exist`)
    }
    await this.providerOptionRepository.delete(providerOptionId)
  }

  async saveProviderRawData (
    data: ProviderRawDataDto
  ): Promise<void> {
    const { body, url, method, provider, status, payload, headers, integrationId } = data

    let accessionIds
    if (data.accessionIds !== undefined) {
      accessionIds = [...new Set(data.accessionIds)]
    }

    const createdAt = new Date()
    const rawData: ProviderExternalRequestsV3 = {
      createdAt,
      provider,
      accessionIds,
      status,
      method,
      // Engines forward whatever their interceptor sees, credentials included
      url: redactUrl(url),
      headers: nestKeys(redactHeaders(headers)),
      body: nestKeys(redactObject(body)), // Nest keys to ensure MongoDB safety
      partitionKey: buildExternalRequestPartitionKey(provider, undefined, createdAt)
    }

    if (integrationId !== undefined) {
      rawData.integrationId = integrationId
      const practiceId = await this.resolvePracticeId(integrationId)
      if (practiceId !== undefined) {
        rawData.practiceId = practiceId
      }
      rawData.partitionKey = buildExternalRequestPartitionKey(provider, practiceId ?? integrationId, createdAt)
    }

    if (payload !== undefined) {
      rawData.payload = redactPayload(payload)
    }

    this.providerExternalRequestsV3Model.create(rawData, (error) => {
      // Any non-null error means the write failed. Do not filter by error.name:
      // the mongoose 6 / driver 4 upgrade renamed server errors from 'MongoError'
      // to 'MongoServerError', so the old check silently dropped every failed
      // write (429 throttling, 413 oversized document, etc.) with no trace.
      if (error != null) {
        this.logger.error(`Could not save external request (${method} ${rawData.url}), saving without the body: ${error.message}`)

        // TODO(gb): implement a better fallback strategy than just removing the body
        delete rawData.body
        this.providerExternalRequestsV3Model.create(rawData, (error) => {
          if (error != null) {
            this.logger.error(`Could not save external request (${method} ${rawData.url}) without the body either: ${error.message}`)
          }
        })
      }
    })
  }

  // The integration → practice relationship is immutable, so resolved pairs
  // are cached for the lifetime of the process.
  private async resolvePracticeId (integrationId: string): Promise<string | undefined> {
    const cached = this.practiceIdCache.get(integrationId)
    if (cached !== undefined) {
      return cached
    }

    try {
      const integration = await this.integrationsService.findOne({
        id: integrationId,
        options: { withDeleted: true }
      })
      this.practiceIdCache.set(integrationId, integration.practiceId)
      return integration.practiceId
    } catch (error) {
      this.logger.warn(`Could not resolve practice for integration ${integrationId}`)
      return undefined
    }
  }

  // external_requests_v2 is being drained by its 30-day TTL after the move to
  // the practice-level-sharded external_requests_v3; reads merge both
  // collections until v2 is empty and the v2 model can be removed.
  async findAllExternalRequests (
    query: FilterQuery<ProviderExternalRequestDocument>
  ): Promise<ProviderExternalRequests[]> {
    const [v3Docs, v2Docs] = await Promise.all([
      this.providerExternalRequestsV3Model.find(query, { __v: 0 }, { lean: true }),
      this.providerExternalRequestsModel.find(query, { __v: 0 }, { lean: true })
    ])
    return [...v3Docs, ...v2Docs].map((doc) => redactExternalRequest(stringifyId(doc)))
  }

  async findExternalRequests (
    query: FilterQuery<ProviderExternalRequestDocument>,
    paginationDto: PaginationDto
  ): Promise<ProviderExternalRequests[]> {
    const { page, limit } = paginationDto
    // Each collection is over-fetched up to the requested page's end, then the
    // merged result is re-sorted and sliced, so pagination stays globally
    // correct while both collections hold data.
    const fetchUpToPageEnd = async (model: Model<any>): Promise<any[]> =>
      await model.find(query, { __v: 0, body: 0, payload: 0 }, {
        limit: page * limit,
        sort: { createdAt: -1 },
        lean: true
      })
    const [v3Docs, v2Docs] = await Promise.all([
      fetchUpToPageEnd(this.providerExternalRequestsV3Model),
      fetchUpToPageEnd(this.providerExternalRequestsModel)
    ])
    const merged = [...v3Docs, ...v2Docs].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )
    const skip = (page - 1) * limit
    return merged.slice(skip, skip + limit).map((doc) => redactExternalRequest(stringifyId(doc)))
  }

  async findExternalRequestById (
    id: string
  ): Promise<ProviderExternalRequestDocument> {
    const doc = await this.providerExternalRequestsV3Model.findById(id, { __v: 0 }, { lean: true }).exec() ??
      await this.providerExternalRequestsModel.findById(id, { __v: 0 }, { lean: true }).exec()
    if (doc === null) {
      throw new NotFoundException(`The external request ${id} doesn't exist`)
    } else {
      return redactExternalRequest(stringifyId(doc))
    }
  }

  async countExternalRequests (
    options: FilterQuery<ProviderExternalRequestDocument>
  ): Promise<{ total: number, capped: boolean }> {
    // An exact count reads every matching request, which over a busy day exhausts the database's
    // throughput (Cosmos 429s). Each collection's count stops one past the cap instead.
    const [v3Count, v2Count] = await Promise.all([
      this.providerExternalRequestsV3Model.countDocuments(options, { limit: EXTERNAL_REQUESTS_COUNT_CAP + 1 }),
      this.providerExternalRequestsModel.countDocuments(options, { limit: EXTERNAL_REQUESTS_COUNT_CAP + 1 })
    ])
    const total = v3Count + v2Count
    return total > EXTERNAL_REQUESTS_COUNT_CAP
      ? { total: EXTERNAL_REQUESTS_COUNT_CAP, capped: true }
      : { total, capped: false }
  }

  async update (
    provider: UpdateProviderDto
  ): Promise<void> {
    await this.providerRepository.save(provider)
  }

  async externalRequestsStats (
    query: FilterQuery<ProviderExternalRequestDocument>
  ): Promise<any> {
    const pipeline = [
      {
        $match: query
      },
      {
        $group: {
          _id: {
            provider: '$provider',
            year: { $year: '$createdAt' },
            month: { $month: '$createdAt' },
            day: { $dayOfMonth: '$createdAt' },
            hour: { $hour: '$createdAt' }
          },
          count: { $sum: 1 }
        }
      },
      {
        $project: {
          _id: 0,
          provider: '$_id.provider',
          month: '$_id.month',
          year: '$_id.year',
          day: '$_id.day',
          hour: '$_id.hour',
          count: 1
        }
      }
    ]
    const [v3Stats, v2Stats] = await Promise.all([
      this.providerExternalRequestsV3Model.aggregate(pipeline),
      this.providerExternalRequestsModel.aggregate(pipeline)
    ])
    const byBucket = new Map<string, any>()
    for (const row of [...v3Stats, ...v2Stats]) {
      const key = `${String(row.provider)}:${String(row.year)}-${String(row.month)}-${String(row.day)}T${String(row.hour)}`
      const existing = byBucket.get(key)
      if (existing === undefined) {
        byBucket.set(key, { ...row })
      } else {
        existing.count += row.count
      }
    }
    return Array.from(byBucket.values())
  }
}

// What a failed device lookup tells the caller (#364). Only the integration lookup before the round trip may
// answer 404: everything past it used to be reported as "not found" too, so an engine that timed out or a
// provider that failed looked like a missing integration, and alerting that counts 5xx saw nothing.
function deviceLookupFailure (error: any): HttpException {
  // TimeoutClientMqtt's 504: raised in this process, so it is an HttpException already.
  if (error instanceof HttpException) {
    return error
  }
  // An engine's reply arrives as parsed JSON, so an Error instance was raised here, before any engine answered:
  // the broker connection, most likely.
  if (error instanceof Error) {
    return new BadGatewayException(`The request to the engine failed: ${error.message}`, { cause: error })
  }
  // The engine reached the provider and the provider failed. One that timed out on the engine stays a timeout.
  if (error?.name === ProviderError.name && error.response != null) {
    const { provider, code, message, error: errors } = error.response
    const listed = (Array.isArray(errors) ? errors : [errors])
      .filter((detail) => detail != null && detail !== '')
      .map((detail) => typeof detail === 'string' ? detail : JSON.stringify(detail))
      .join('; ')
    // An empty error list falls back to the provider's message, as a missing one does: the antech-v6 and wisdom
    // engines send `error: []` when they have nothing to list.
    const details = listed !== '' ? listed : String(message ?? '')
    const description = `The provider ${String(provider)} failed to list devices` +
      (code != null ? ` with status ${String(code)}` : '') +
      (details !== '' ? `: ${details}` : '')
    if (code === HttpStatus.GATEWAY_TIMEOUT) {
      return new GatewayTimeoutException(description, { cause: error })
    }
    if (refusesConfiguration(code)) {
      return new BadRequestException(description, { cause: error })
    }
    return new BadGatewayException(description, { cause: error })
  }
  // An HTTP error the engine chose to send keeps its status.
  if (typeof error?.status === 'number' && error.status >= 400 && error.status < 600) {
    return new HttpException(error.response ?? String(error.message), error.status, { cause: error })
  }
  // Anything else is the engine failing. A handler that throws a plain Error replies with Nest's
  // `{ status: 'error', message: 'Internal server error' }`.
  return new BadGatewayException(
    `The engine failed to list devices: ${String(error?.message ?? 'no reason given')}`,
    { cause: error }
  )
}

// A provider 4xx refuses the integration's own configuration — its credentials (a 401 once a password expires), its
// settings — which the customer has to fix and a retry will not: a 400, as a provider's refusal of `POST /orders` is,
// so it is not counted as an outage. A provider that timed out waiting for the request (408) or is rate limiting (429)
// has refused nothing, and a retry can succeed, so those stay gateway errors with the provider's 5xx.
function refusesConfiguration (code: unknown): boolean {
  return typeof code === 'number' && code >= 400 && code < 500 &&
    code !== HttpStatus.REQUEST_TIMEOUT && code !== HttpStatus.TOO_MANY_REQUESTS
}
