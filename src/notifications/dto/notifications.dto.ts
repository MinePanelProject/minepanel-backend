import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  MaxLength,
  ValidateNested,
} from 'class-validator';

export class ListNotificationsQueryDto {
  @IsOptional()
  @Type(() => Number)
  limit?: number;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  cursor?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  unread?: string;
}

export class MarkReadDto {
  @IsIn([true])
  read!: boolean;
}

export class NotificationRuleDto {
  @IsIn(['SERVER_LIFECYCLE', 'BACKUP_RESTORE', 'SCHEDULER_OUTCOMES', 'ACCOUNT_SECURITY'])
  topic!: string;

  @IsOptional()
  @IsUUID('4')
  serverId?: string;

  @IsBoolean()
  inApp!: boolean;

  @IsOptional()
  @IsBoolean()
  email?: boolean;

  @IsOptional()
  @IsBoolean()
  webhook?: boolean;
}

export class PutPreferencesDto {
  @IsBoolean()
  inAppEnabled!: boolean;

  @IsOptional()
  @IsBoolean()
  emailEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  webhookEnabled?: boolean;

  @IsArray()
  @ArrayMaxSize(16)
  @ValidateNested({ each: true })
  @Type(() => NotificationRuleDto)
  rules!: NotificationRuleDto[];
}

export class UnsubscribeDto {
  @IsIn(['inApp', 'email', 'webhook', 'all'])
  channel!: string;
}

export class EmailVerificationConfirmDto {
  @IsString()
  @Length(8, 32)
  @Matches(/^[A-Za-z0-9-]+$/u)
  code!: string;
}
