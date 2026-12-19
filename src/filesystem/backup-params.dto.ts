import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, IsUUID, Max, Min } from 'class-validator';

export class EmptyBackupBodyDto {}

export class BackupServerParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  @IsString()
  serverId!: string;
}

export class BackupParamDto extends BackupServerParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  @IsString()
  backupId!: string;
}

export class ListBackupsQueryDto {
  @ApiProperty({ required: false, minimum: 1, maximum: 100, default: 20 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  @IsOptional()
  limit = 20;

  @ApiProperty({ required: false, minimum: 0, maximum: 10000, default: 0 })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10000)
  @IsOptional()
  offset = 0;
}

export class RestoreParamDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  @IsString()
  serverId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID('4')
  @IsString()
  restoreId!: string;
}

export class EmptyRestoreBodyDto {}
