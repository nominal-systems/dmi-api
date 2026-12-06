import { IsOptional, IsPositive, Max } from 'class-validator'
import { Transform } from 'class-transformer'
import { PaginationDto } from '../../common/dtos/pagination.dto'
import { PAGINATION_PAGE_LIMIT } from '../../common/constants/pagination.constant'

export const MAX_INTEGRATION_LOG_PAGE_LIMIT = 100

/** A page of an integration's log (#306). The log is kept for as long as the integration, so a page is capped. */
export class IntegrationLogQueryDto extends PaginationDto {
  @IsOptional()
  @IsPositive()
  @Max(MAX_INTEGRATION_LOG_PAGE_LIMIT)
  @Transform(({ value }) => parseInt(value, 10))
  limit: number = PAGINATION_PAGE_LIMIT
}
