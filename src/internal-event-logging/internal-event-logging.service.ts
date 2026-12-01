import { Injectable, Logger } from '@nestjs/common'
import { InjectModel } from '@nestjs/mongoose'
import { Model } from 'mongoose'
import { createHash } from 'crypto'
import { EventLogDocument, InternalEvent } from './schemas/internal-event.schema'

// Keys whose entries carry an attachment body, even when the body has no content type or URI
const ATTACHMENT_KEYS = new Set(['pdfReport', 'manifest', 'presentedFrom', 'presentedForm'])

/**
 * Return a copy of the value with every attachment body replaced by its size and digest.
 * Never mutates the given value: the interceptor keeps using the live payload.
 */
export function redactAttachmentBodies (value: unknown): unknown {
  return redactNode(value, undefined, new Set<object>())
}

function redactNode (node: unknown, parentKey: string | undefined, ancestors: Set<object>): unknown {
  if (node === null || typeof node !== 'object') return node
  if (node instanceof Date || node instanceof RegExp || Buffer.isBuffer(node)) return node
  if (ancestors.has(node)) return '[Circular]'

  ancestors.add(node)
  try {
    if (Array.isArray(node)) {
      // The key of the array field applies to its items, e.g. pdfReport[] entries
      return node.map(item => redactNode(item, parentKey, ancestors))
    }

    const source = node as Record<string, unknown>
    const rawData = source.data
    const isAttachment = (typeof rawData === 'string' || Buffer.isBuffer(rawData)) && (
      'contentType' in source ||
      'uri' in source ||
      (parentKey !== undefined && ATTACHMENT_KEYS.has(parentKey))
    )

    const copy: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(source)) {
      if (key === 'data' && isAttachment) {
        copy.data = {
          redacted: true,
          // Match MySQL OCTET_LENGTH(data) and SHA2(data, 256) without decoding base64
          byteLength: Buffer.isBuffer(rawData) ? rawData.byteLength : Buffer.byteLength(rawData as string, 'utf8'),
          sha256: createHash('sha256').update(rawData).digest('hex'),
        }
      } else {
        copy[key] = redactNode(child, key, ancestors)
      }
    }
    return copy
  } finally {
    ancestors.delete(node)
  }
}

@Injectable()
export class InternalEventLoggingService {
  private readonly logger = new Logger(InternalEventLoggingService.name)

  constructor (
    @InjectModel(InternalEvent.name)
    private readonly eventLogModel: Model<EventLogDocument>
  ) {
  }

  /**
   * Find event logs by accession IDs
   */
  async findByAccessionIds (accessionIds: string[]): Promise<EventLogDocument[]> {
    try {
      return await this.eventLogModel.find({ accessionIds: { $in: accessionIds } }).exec()
    } catch (error) {
      this.logger.error(`Failed to find event logs by accession IDs: ${error.message}`, error.stack)
      throw error
    }
  }

  /**
   * Asynchronously log an event payload to MongoDB
   * This is designed to be "fire and forget" so we don't block the event handler
   */
  async logEvent (
    pattern: string,
    payload: any,
    accessionIds?: string[],
    handlerName?: string,
    methodName?: string
  ): Promise<void> {
    try {
      const eventLog = new this.eventLogModel({
        pattern,
        payload: redactAttachmentBodies(payload),
        accessionIds,
        handlerName,
        methodName
      })

      await eventLog.save()
    } catch (error) {
      // Log the error but don't rethrow - we don't want to affect the main flow
      this.logger.error(
        `Failed to log event payload: ${error.message}`,
        error.stack
      )
    }
  }
}
