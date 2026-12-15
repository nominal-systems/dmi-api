import { IntersectionType } from '@nestjs/mapped-types'
import { Transform } from 'class-transformer'
import { IsBoolean, IsOptional } from 'class-validator'
import { PaginationDto } from '../../common/dtos/pagination.dto'
import { PracticesQueryDto } from '../../practices/dto/practice-search-query-params.dto'

export class AdminPracticesQueryDto extends IntersectionType(
  PracticesQueryDto,
  PaginationDto,
) {
  // Read from the raw query object: enableImplicitConversion turns 'false' and 'bogus' into true before @Transform
  // sees `value`
  @IsOptional()
  @Transform(({ obj, key }) => {
    const raw = obj?.[key]
    if (raw === undefined || raw === '') return undefined
    if (raw === true || raw === 'true') return true
    if (raw === false || raw === 'false') return false
    return raw
  })
  @IsBoolean()
  includeInactive?: boolean
}
