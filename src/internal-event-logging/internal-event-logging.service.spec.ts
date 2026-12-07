import { Logger } from '@nestjs/common'
import { createHash } from 'crypto'
import { InternalEventLoggingService } from './internal-event-logging.service'

describe('InternalEventLoggingService', () => {
  let service: InternalEventLoggingService
  let eventLogModel: jest.Mock
  let save: jest.Mock

  const digest = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex')

  const storedPayload = (): any => eventLogModel.mock.calls[eventLogModel.mock.calls.length - 1][0].payload

  beforeEach(() => {
    save = jest.fn().mockResolvedValue(undefined)
    eventLogModel = jest.fn().mockImplementation((doc: any) => ({ ...doc, save }))
    service = new InternalEventLoggingService(eventLogModel as any)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('logEvent()', () => {
    const pdfData = 'JVBERi0xLjQKJcfsj6IK'

    const buildPayload = (): any => ({
      results: [{
        id: 'result-1',
        pdfReport: [{
          id: 'attachment-1',
          contentType: 'application/pdf',
          uri: 'https://example.com/report.pdf',
          data: pdfData,
        }],
        order: {
          id: 'order-1',
          manifest: { contentType: 'application/pdf', data: pdfData },
        },
      }],
    })

    it('should redact a pdfReport body with its byte length and digest, keeping the other fields', async () => {
      await service.logEvent('pattern', buildPayload())

      const attachment = storedPayload().results[0].pdfReport[0]
      expect(attachment).toEqual({
        id: 'attachment-1',
        contentType: 'application/pdf',
        uri: 'https://example.com/report.pdf',
        data: {
          redacted: true,
          byteLength: Buffer.byteLength(pdfData, 'utf8'),
          sha256: digest(pdfData),
        },
      })
    })

    it('should not mutate the payload it was given', async () => {
      const payload = buildPayload()

      await service.logEvent('pattern', payload)

      expect(payload.results[0].pdfReport[0].data).toBe(pdfData)
      expect(payload.results[0].pdfReport[0].data).not.toHaveProperty('redacted')
    })

    it('should snapshot the payload before yielding to the save promise', async () => {
      const payload = buildPayload()

      const pending = service.logEvent('pattern', payload)
      payload.results[0].pdfReport[0].data = 'mutated-by-handler'
      payload.results[0].id = 'mutated-result-id'
      await pending

      expect(storedPayload().results[0].id).toBe('result-1')
      expect(storedPayload().results[0].pdfReport[0].data).toEqual({
        redacted: true,
        byteLength: Buffer.byteLength(pdfData, 'utf8'),
        sha256: digest(pdfData),
      })
    })

    it('should redact an order manifest body', async () => {
      const payload = { orders: [{ id: 'order-1', manifest: { contentType: 'application/pdf', data: pdfData } }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().orders[0].manifest.data).toEqual({
        redacted: true,
        byteLength: Buffer.byteLength(pdfData, 'utf8'),
        sha256: digest(pdfData),
      })
      expect(storedPayload().orders[0].manifest.contentType).toBe('application/pdf')
    })

    it('should redact a data-only manifest body', async () => {
      const payload = { orders: [{ manifest: { data: pdfData } }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().orders[0].manifest.data).toEqual({
        redacted: true,
        byteLength: Buffer.byteLength(pdfData, 'utf8'),
        sha256: digest(pdfData),
      })
    })

    it('should redact a manifest nested in a result order', async () => {
      const payload = { results: [{ order: { manifest: { contentType: 'application/pdf', data: pdfData } } }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().results[0].order.manifest.data).toEqual({
        redacted: true,
        byteLength: Buffer.byteLength(pdfData, 'utf8'),
        sha256: digest(pdfData),
      })
    })

    it('should redact an attachment identified only by its uri', async () => {
      const payload = { results: [{ attachments: [{ uri: 'https://example.com/a.pdf', data: pdfData }] }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().results[0].attachments[0].data).toEqual({
        redacted: true,
        byteLength: Buffer.byteLength(pdfData, 'utf8'),
        sha256: digest(pdfData),
      })
    })

    it('should redact a pdfReport entry that only carries data', async () => {
      const payload = { pdfReport: [{ data: pdfData }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().pdfReport[0].data).toEqual({
        redacted: true,
        byteLength: Buffer.byteLength(pdfData, 'utf8'),
        sha256: digest(pdfData),
      })
    })

    it('should redact Buffer data', async () => {
      const data = Buffer.from('%PDF-1.4')
      const payload = { pdfReport: [{ contentType: 'application/pdf', data }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().pdfReport[0].data).toEqual({
        redacted: true,
        byteLength: data.byteLength,
        sha256: digest(data),
      })
    })

    it('should redact an empty string body', async () => {
      const payload = { pdfReport: [{ contentType: 'application/pdf', data: '' }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().pdfReport[0].data).toEqual({
        redacted: true,
        byteLength: 0,
        sha256: digest(''),
      })
    })

    it('should leave null and undefined data alone', async () => {
      const payload = { attachments: [{ contentType: 'application/pdf', data: null }, { contentType: 'application/pdf', data: undefined }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().attachments[0].data).toBeNull()
      expect(storedPayload().attachments[1].data).toBeUndefined()
    })

    it('should not redact data on an object that is not an attachment', async () => {
      const payload = { metadata: { data: 'foo' } }

      await service.logEvent('pattern', payload)

      expect(storedPayload().metadata.data).toBe('foo')
    })

    it('should keep an already redacted body unchanged', async () => {
      const redacted = { redacted: true, byteLength: 3, sha256: 'abc' }
      const payload = { pdfReport: [{ contentType: 'application/pdf', data: redacted }] }

      await service.logEvent('pattern', payload)

      expect(storedPayload().pdfReport[0].data).toEqual(redacted)
    })

    it('should accept null and undefined payloads', async () => {
      await expect(service.logEvent('pattern', null)).resolves.toBeUndefined()
      expect(storedPayload()).toBeNull()

      await expect(service.logEvent('pattern', undefined)).resolves.toBeUndefined()
      expect(storedPayload()).toBeUndefined()
    })

    it('should keep Date values', async () => {
      const createdAt = new Date('2026-10-10T00:00:00Z')
      const payload = { createdAt }

      await service.logEvent('pattern', payload)

      expect(storedPayload().createdAt).toBe(createdAt)
    })

    it('should not throw on a circular payload', async () => {
      const payload: any = { results: [] }
      payload.self = payload

      await expect(service.logEvent('pattern', payload)).resolves.toBeUndefined()
      expect(storedPayload().self).toBe('[Circular]')
    })

    it('should log a save failure without rethrowing', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation()
      save.mockRejectedValueOnce(new Error('mongo is down'))

      await expect(service.logEvent('pattern', buildPayload())).resolves.toBeUndefined()
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to log event payload: mongo is down',
        expect.any(String),
      )
    })
  })
})
