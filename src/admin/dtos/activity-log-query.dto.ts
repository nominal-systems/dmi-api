import { Transform } from 'class-transformer'
import { IsArray, IsEnum, IsInt, IsOptional, IsPositive, IsString, IsUUID, Max } from 'class-validator'
import { PAGINATION_PAGE_LIMIT } from '../../common/constants/pagination.constant'
import { IntegrationActorType, IntegrationLogAction } from '../../integrations/constants/integration-log.constants'
import { ActivityLogResult } from '../../integrations/interfaces/activity-log-entry.interface'
import { DateRangeDto } from './date-range.dto'

export const MAX_ACTIVITY_LOG_PAGE_LIMIT = 100

export { ActivityLogResult }

// A comma-separated value or a repeated one; a non-string is left for @IsArray and @IsString to reject
function toStringArray (value: unknown): unknown {
  const values = typeof value === 'string' ? value.split(',') : value
  if (!Array.isArray(values)) return value
  if (!values.every((entry) => typeof entry === 'string')) return value
  const entries = values
    .flatMap((entry) => entry.split(','))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
  return entries.length > 0 ? entries : undefined
}

// Blank falls back to the default, and a number is kept; anything else is left for @IsInt to reject. Read from the
// raw query object: enableImplicitConversion turns `''` into 0 and `'bogus'` into NaN before @Transform sees `value`.
function toPositiveInt (
  obj: Record<string, unknown> | undefined,
  key: string,
  fallback: number,
): unknown {
  const raw = obj?.[key]
  if (raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return fallback
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string') return Number(raw.trim())
  return raw
}

// An empty value is absent; a non-string is left for @IsString or @IsUUID to reject
function toTrimmedString (value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** A page of the global activity log (#435): every integration's entries, filtered across resources. */
export class ActivityLogQueryDto extends DateRangeDto {
  @IsOptional()
  @IsInt()
  @IsPositive()
  @Max(MAX_ACTIVITY_LOG_PAGE_LIMIT)
  @Transform(({ obj, key }) => toPositiveInt(obj, key, PAGINATION_PAGE_LIMIT))
  limit: number = PAGINATION_PAGE_LIMIT

  @IsOptional()
  @IsInt()
  @IsPositive()
  @Transform(({ obj, key }) => toPositiveInt(obj, key, 1))
  page: number = 1

  @IsOptional()
  @Transform(({ value }) => toStringArray(value))
  @IsArray()
  @IsString({ each: true })
  practices?: string[]

  @IsOptional()
  @Transform(({ value }) => toStringArray(value))
  @IsArray()
  @IsString({ each: true })
  organizations?: string[]

  @IsOptional()
  @Transform(({ value }) => toStringArray(value))
  @IsArray()
  @IsString({ each: true })
  providers?: string[]

  @IsOptional()
  @Transform(({ value }) => toStringArray(value))
  @IsArray()
  @IsEnum(IntegrationLogAction, { each: true })
  actions?: IntegrationLogAction[]

  @IsOptional()
  @Transform(({ value }) => toStringArray(value))
  @IsArray()
  @IsEnum(IntegrationActorType, { each: true })
  actorTypes?: IntegrationActorType[]

  @IsOptional()
  @Transform(({ value }) => toTrimmedString(value))
  @IsString()
  actor?: string

  @IsOptional()
  @Transform(({ value }) => toTrimmedString(value))
  @IsUUID()
  integrationId?: string

  @IsOptional()
  @Transform(({ value }) => toTrimmedString(value))
  @IsEnum(ActivityLogResult)
  result?: ActivityLogResult
}
