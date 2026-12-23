import { promises as fs } from 'node:fs';
import path from 'node:path';
import { RCON_BOOT_BARRIER_MS, RconAdmissionService } from './rcon-admission.service';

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
});
