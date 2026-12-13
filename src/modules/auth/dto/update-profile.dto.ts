import { ApiPropertyOptional } from '@nestjs/swagger'
import { IsOptional, IsString, MaxLength } from 'class-validator'

export class UpdateProfileDto {
  @ApiPropertyOptional({ example: 'Sujoy Das', description: 'Display name (empty string clears it)' })
  @IsOptional()
  @IsString()
  @MaxLength(80)
  name?: string
}
