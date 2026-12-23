import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Test } from '@nestjs/testing';
import { DRIZZLE } from 'src/db/db.module';
import { PROCESS_OWNERSHIP } from './process-ownership';
import {
  RCON_BOOT_BARRIER_MS,
  RconAdmissionService,
  RconUnorderedReserveDisabledError,
} from './rcon-admission.service';

const ADMISSION_FILE = path.join('servers', 'rcon-admission.service.ts');

const collectSourceFiles = async (dir: string): Promise<string[]> => {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectSourceFiles(full)));
      continue;
    }
    if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) files.push(full);
  }
  return files;
};

describe('legacy unordered reserveSlot confinement', () => {
  it('has no production caller of reserveSlot outside the admission service itself', async () => {
    const root = path.join(process.cwd(), 'src');
    const offenders: string[] = [];
    for (const file of await collectSourceFiles(root)) {
      if (file.endsWith(ADMISSION_FILE)) continue;
      const text = await fs.readFile(file, 'utf8');
      if (text.includes('.reserveSlot(')) offenders.push(path.relative(root, file));
    }
    expect(offenders).toEqual([]);
  });

  it('never enables the legacy path in production source', async () => {
    const root = path.join(process.cwd(), 'src');
    const offenders: string[] = [];
    for (const file of await collectSourceFiles(root)) {
      const text = await fs.readFile(file, 'utf8');
      if (/allowLegacyUnorderedReserve\s*:\s*true/u.test(text)) {
        offenders.push(path.relative(root, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('defaults to false when options are omitted or the DI token is absent', async () => {
    const bare = new RconAdmissionService(undefined);
    expect(() => bare.reserveSlot('server-1', 'console')).toThrow(
      RconUnorderedReserveDisabledError,
    );

    const customOptions = new RconAdmissionService(undefined, {
      now: () => RCON_BOOT_BARRIER_MS,
      bootStartedAt: 0,
    });
    expect(() => customOptions.reserveSlot('server-1', 'console')).toThrow(
      RconUnorderedReserveDisabledError,
    );

    // A custom Nest composition that provides ServersModule dependencies without
    // AppModule.forRoot's RCON_ADMISSION_OPTIONS must still fail closed.
    const moduleRef = await Test.createTestingModule({
      providers: [
        RconAdmissionService,
        { provide: PROCESS_OWNERSHIP, useValue: { canAdmit: () => true, ownerEpoch: 1 } },
        { provide: DRIZZLE, useValue: { select: jest.fn(), transaction: jest.fn() } },
      ],
    }).compile();
    const custom = moduleRef.get(RconAdmissionService);
    expect(() => custom.reserveSlot('server-1', 'console')).toThrow(
      RconUnorderedReserveDisabledError,
    );
    expect(() => custom.reserveSlot('server-1', 'telemetry')).toThrow(
      RconUnorderedReserveDisabledError,
    );
  });

  it('fails closed on reserveSlot when production wiring disables the legacy path', () => {
    const admission = new RconAdmissionService(undefined, {
      now: () => RCON_BOOT_BARRIER_MS,
      bootStartedAt: 0,
      allowLegacyUnorderedReserve: false,
    });
    expect(() => admission.reserveSlot('server-1', 'console')).toThrow(
      'Unordered reserveSlot is disabled in shipped wiring',
    );
    expect(() => admission.reserveSlot('server-1', 'telemetry')).toThrow(
      'Unordered reserveSlot is disabled in shipped wiring',
    );
  });

  it('allows the legacy path only through explicit test opt-in', () => {
    const admission = new RconAdmissionService(undefined, {
      now: () => RCON_BOOT_BARRIER_MS,
      bootStartedAt: 0,
      allowLegacyUnorderedReserve: true,
    });
    const lease = admission.reserveSlot('server-1', 'console');
    expect(lease.lane).toBe('console');
    lease.cancelUnused();
  });
});
