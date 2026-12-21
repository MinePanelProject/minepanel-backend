import { ConfigService } from '@nestjs/config';
import { backupAdmissionEnabled, parseBackupFlag, taskDefinition } from './scheduler-task-registry';

describe('scheduler task registry', () => {
  it('registers only version 1 check and backup with distinct intervals', () => {
    expect(taskDefinition('SERVER_CHECK', 1)?.minimumIntervalMinutes).toBe(60);
    expect(taskDefinition('SERVER_BACKUP', 1)?.minimumIntervalMinutes).toBe(1440);
    expect(taskDefinition('SERVER_BACKUP', 2)).toBeNull();
    expect(taskDefinition('SERVER_RESTART', 1)).toBeNull();
  });

  it('requires exact true and the full chained environment', () => {
    expect(parseBackupFlag('true')).toBe(true);
    expect(parseBackupFlag('1')).toBe(false);
    expect(
      backupAdmissionEnabled(
        new ConfigService({
          SERVER_SCHEDULER_BACKUP_ENABLED: 'true',
          SERVER_SCHEDULER_ENABLED: 'false',
          SERVER_FILESYSTEM_ENABLED: 'true',
        }),
      ),
    ).toBe(false);
    expect(
      backupAdmissionEnabled(
        new ConfigService({
          SERVER_SCHEDULER_BACKUP_ENABLED: 'true',
          SERVER_SCHEDULER_ENABLED: 'true',
          SERVER_FILESYSTEM_ENABLED: 'true',
        }),
      ),
    ).toBe(true);
  });
});
