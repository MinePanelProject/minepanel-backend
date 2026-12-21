import type { ConfigService } from '@nestjs/config';

export const SCHEDULER_BACKUP_ENABLED_ENV = 'SERVER_SCHEDULER_BACKUP_ENABLED';

export type SchedulerTaskType = 'SERVER_CHECK' | 'SERVER_BACKUP';

export interface TaskDefinition {
  type: SchedulerTaskType;
  version: number;
  minimumIntervalMinutes: number;
  maximumIntervalMinutes: number;
}

const CHECK_TASK: TaskDefinition = {
  type: 'SERVER_CHECK',
  version: 1,
  minimumIntervalMinutes: 60,
  maximumIntervalMinutes: 10_080,
};

const BACKUP_TASK: TaskDefinition = {
  type: 'SERVER_BACKUP',
  version: 1,
  minimumIntervalMinutes: 1_440,
  maximumIntervalMinutes: 10_080,
};

export const taskDefinition = (type: string, version: number): TaskDefinition | null => {
  if (version !== 1) return null;
  if (type === CHECK_TASK.type) return CHECK_TASK;
  if (type === BACKUP_TASK.type) return BACKUP_TASK;
  return null;
};

export const parseBackupFlag = (value: string | undefined): boolean => value === 'true';

export const backupAdmissionEnabled = (configService: ConfigService): boolean =>
  parseBackupFlag(configService.get<string>(SCHEDULER_BACKUP_ENABLED_ENV)) &&
  configService.get<string>('SERVER_SCHEDULER_ENABLED') === 'true' &&
  configService.get<string>('SERVER_FILESYSTEM_ENABLED') === 'true';
