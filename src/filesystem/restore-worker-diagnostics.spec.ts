import { RestoreWorkerExitError } from './backup.errors';
import { parseRestoreBind, sanitizeRestoreContainerLog } from './restore-execution.service';

describe('restore worker diagnostics', () => {
  it('parses a bind with source, destination and read-only mode', () => {
    expect(parseRestoreBind('/host/backups/v1/a:/backups/v1/a:ro')).toEqual({
      source: '/host/backups/v1/a',
      destination: '/backups/v1/a',
      rw: false,
    });
    expect(parseRestoreBind('/host/stage/a:/restore-stage/a:rw')).toEqual({
      source: '/host/stage/a',
      destination: '/restore-stage/a',
      rw: true,
    });
  });

  it('redacts ids and bearer values while retaining the failure tail', () => {
    const detail = sanitizeRestoreContainerLog(
      'extract failed for 11111111-1111-4111-8111-111111111111\nAuthorization: Bearer abc.def-123\nstage quota EXCEEDED',
    );
    expect(detail).not.toContain('11111111-1111-4111-8111-111111111111');
    expect(detail).not.toContain('abc.def-123');
    expect(detail).toContain('<id>');
    expect(detail).toContain('stage quota EXCEEDED');
  });

  it('surfaces a bounded worker exit code', () => {
    const error = new RestoreWorkerExitError(17, 'extract stderr tail');
    expect(error.name).toBe('RESTORE_WORKER_EXIT_17');
    expect(error.message).toContain('exit 17');
    expect(error.detail).toContain('extract stderr tail');
  });
});
