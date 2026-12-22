import { HttpException } from '@nestjs/common';
import {
  FileExistsConflictError,
  FilePreconditionRequiredError,
  FileUnsupportedMediaError,
  validateFileName,
} from './file-create.service';
import { FileWritesEnabledGuard } from './file-writes-enabled.guard';
import { mapError } from './files.controller';

const configFor = (values: Record<string, string>) =>
  // SAFETY: ConfigService is a narrow get(key) lookup for this guard test.
  ({ get: (key: string) => values[key] }) as never;

describe('files create B2 guards', () => {
  it('accepts only canonical lower-case txt/json names', () => {
    expect(validateFileName('notes.txt')).toBe(true);
    expect(validateFileName('a-b_c.json')).toBe(true);
    for (const name of ['../a.txt', 'A.txt', 'a.sh', '.txt', 'a/b.txt', 'a..txt', 'a.txt/']) {
      expect(validateFileName(name)).toBe(false);
    }
  });

  it('returns not found when writes are off or the base flag is off', () => {
    expect(() =>
      new FileWritesEnabledGuard(
        configFor({
          SERVER_FILESYSTEM_ENABLED: 'false',
          SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        }),
      ).canActivate(),
    ).toThrow();
    expect(() =>
      new FileWritesEnabledGuard(
        configFor({
          SERVER_FILESYSTEM_ENABLED: 'true',
          SERVER_FILESYSTEM_WRITES_ENABLED: 'false',
        }),
      ).canActivate(),
    ).toThrow();
  });

  it('allows writes-enabled manager-off ingress', () => {
    expect(
      new FileWritesEnabledGuard(
        configFor({
          SERVER_FILESYSTEM_ENABLED: 'true',
          SERVER_FILESYSTEM_WRITES_ENABLED: 'true',
        }),
      ).canActivate(),
    ).toBe(true);
  });

  it('maps preconditions and media to design statuses', () => {
    // SAFETY: mapError always returns a Nest HttpException for these domain errors.
    expect((mapError(new FilePreconditionRequiredError()) as HttpException).getStatus()).toBe(428);
    // SAFETY: mapError always returns a Nest HttpException for these domain errors.
    expect((mapError(new FileUnsupportedMediaError()) as HttpException).getStatus()).toBe(415);
    // SAFETY: mapError always returns a Nest HttpException for these domain errors.
    expect((mapError(new FileExistsConflictError()) as HttpException).getStatus()).toBe(412);
  });
});
