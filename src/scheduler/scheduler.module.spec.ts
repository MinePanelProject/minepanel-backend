import { readFileSync } from 'node:fs';
import path from 'node:path';

describe('SchedulerModule feature isolation', () => {
  it('does not import Docker/Filesystem modules or provide backup service in core module', () => {
    const source = readFileSync(path.join(__dirname, 'scheduler.module.ts'), 'utf8');
    expect(source).not.toContain('DockerModule');
    expect(source).not.toContain('FilesystemModule');
    expect(source).not.toContain('SchedulerBackupService');
  });
});
