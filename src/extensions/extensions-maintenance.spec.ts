/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { SUPPORTED_EXTENSION_PROFILES } from './extensions.profiles';
import type { ExtensionHostRecord, ExtensionProfilePin } from './extensions-control';
import {
  EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV,
  type ExtensionsMaintenanceEnvSource,
  ExtensionsMaintenanceError,
  type ExtensionsMaintenanceRefusal,
  extensionsMaintenanceExitCode,
  extensionsMaintenanceResolveMetadata,
  extensionsMaintenanceSetRevision,
  extensionsMaintenanceUsage,
  parseExtensionsMaintenanceArgs,
  readExtensionsMaintenanceHostRecord,
  resolveExtensionsMaintenanceBoot,
  resolveExtensionsMaintenanceEnv,
  scanExtensionsMaintenanceLoaderDir,
  statExtensionsMaintenanceDir,
  verifyExtensionsMaintenanceLiveJar,
  writeExtensionsMaintenanceHostRecord,
} from './extensions-maintenance';
import {
  dockerServiceContainerProbe,
  type ExtensionsMaintenanceCliIo,
  runExtensionsMaintenanceCli,
} from './extensions-maintenance-cli';
import {
  type ExtensionsMaintenanceDrainResult,
  type ExtensionsMaintenanceTargetResult,
} from './extensions-maintenance-runner';

const SERVER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';
const BACKUP_ID = '55555555-5555-4555-8555-555555555555';
const CONTAINER_ID = 'a'.repeat(64);
const INSTALLATION_ID = 'maintenance-test-installation';
const TICKET = 'OPS-2026-0001';

const PAPER_PROFILE: ExtensionProfilePin = SUPPORTED_EXTENSION_PROFILES.paper;
const sha = (value: string): string =>
  crypto.createHash('sha256').update(value, 'utf8').digest('hex');

const envOf = (
  overrides: Readonly<Record<string, string | undefined>> = {},
): ExtensionsMaintenanceEnvSource => ({
  get: (key: string): string | undefined => overrides[key],
});

const baseEnv = (overrides: Readonly<Record<string, string | undefined>> = {}) => ({
  [EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV]: `postgresql://owner:pw-sentinel-9f2@127.0.0.1:5432/db`,
  FS_DEPLOYMENT_ID: INSTALLATION_ID,
  SERVER_EXTENSIONS_CONTROL_DIR: '/var/lib/minepanel/extensions-v1/control',
  SERVER_EXTENSIONS_STATE_DIR: '/var/lib/minepanel/extensions-v1/state',
  MC_DATA_BIND_SOURCE: '/srv/mc-data',
  ...overrides,
});

const hostRecord = (overrides: Partial<ExtensionHostRecord> = {}): ExtensionHostRecord => ({
  version: 1,
  installationId: INSTALLATION_ID,
  serverId: SERVER_ID,
  enrollmentId: ENROLLMENT_ID,
  state: 'active',
  recoveryHold: true,
  bindingGeneration: 'gen-1',
  attestedAt: '2026-12-27T10:00:00.000Z',
  profile: PAPER_PROFILE,
  containerId: CONTAINER_ID,
  dataBind: { device: '10', inode: '20' },
  loaderBind: { device: '10', inode: '21' },
  ...overrides,
});

interface ControlFixture {
  readonly parent: string;
  readonly controlDir: string;
  readonly enrollmentsDir: string;
}

const createControlFixture = async (overrides: { mode?: number } = {}) => {
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'extensions-maintenance-unit-'));
  const controlDir = path.join(parent, 'control');
  const enrollmentsDir = path.join(controlDir, 'enrollments');
  await fs.mkdir(enrollmentsDir, { recursive: true, mode: 0o750 });
  await fs.chmod(controlDir, overrides.mode ?? 0o750);
  await fs.chmod(enrollmentsDir, 0o750);
  await fs.writeFile(
    path.join(controlDir, 'deployment.json'),
    `${JSON.stringify({ version: 1, installationId: INSTALLATION_ID })}\n`,
    { mode: 0o440 },
  );
  await fs.chmod(path.join(controlDir, 'deployment.json'), 0o440);
  const fixture: ControlFixture = { parent, controlDir, enrollmentsDir };
  return fixture;
};

const currentUid = (): number => process.getuid?.() ?? 0;

describe('extensions maintenance command parsing', () => {
  it('parses every verb and its exact flags', () => {
    expect(
      parseExtensionsMaintenanceArgs(['enroll', '--server', SERVER_ID, '--ticket', TICKET]),
    ).toEqual({
      kind: 'command',
      command: { verb: 'enroll', serverId: SERVER_ID, ticket: TICKET },
    });
    expect(
      parseExtensionsMaintenanceArgs(['rebaseline', '--server', SERVER_ID, '--ticket', TICKET]),
    ).toEqual({
      kind: 'command',
      command: { verb: 'rebaseline', serverId: SERVER_ID, ticket: TICKET },
    });
    expect(
      parseExtensionsMaintenanceArgs(['tombstone', '--server', SERVER_ID, '--ticket', TICKET]),
    ).toEqual({
      kind: 'command',
      command: { verb: 'tombstone', serverId: SERVER_ID, ticket: TICKET },
    });
    expect(
      parseExtensionsMaintenanceArgs([
        'retire',
        '--server',
        SERVER_ID,
        '--ticket',
        TICKET,
        '--backup-id',
        BACKUP_ID,
        '--custody-dir',
        '/var/lib/minepanel/extensions-v1/retired',
      ]),
    ).toEqual({
      kind: 'command',
      command: {
        verb: 'retire',
        serverId: SERVER_ID,
        ticket: TICKET,
        backupId: BACKUP_ID,
        custodyDir: '/var/lib/minepanel/extensions-v1/retired',
      },
    });
    expect(parseExtensionsMaintenanceArgs(['drain'])).toEqual({
      kind: 'command',
      command: { verb: 'drain', limit: 4 },
    });
    expect(parseExtensionsMaintenanceArgs(['drain', '--limit', '16'])).toEqual({
      kind: 'command',
      command: { verb: 'drain', limit: 16 },
    });
    expect(parseExtensionsMaintenanceArgs(['--help'])).toEqual({ kind: 'help' });
  });

  it('refuses malformed argv with a usage reason', () => {
    const cases: Array<[string[], string]> = [
      [[], 'unknown_verb'],
      [['install'], 'unknown_verb'],
      [['enroll'], 'invalid_server'],
      [['enroll', '--server', SERVER_ID], 'invalid_ticket'],
      [['enroll', '--server', 'not-a-uuid', '--ticket', TICKET], 'invalid_server'],
      [['enroll', '--server', SERVER_ID, '--ticket', 'bad ticket'], 'invalid_ticket'],
      [['enroll', '--server', SERVER_ID, '--ticket', TICKET, 'extra'], 'invalid_flags'],
      [
        ['enroll', '--server', SERVER_ID, '--server', SERVER_ID, '--ticket', TICKET],
        'invalid_flags',
      ],
      [
        ['enroll', '--server', SERVER_ID, '--ticket', TICKET, '--backup-id', BACKUP_ID],
        'invalid_flags',
      ],
      [['enroll', '--server', SERVER_ID, '--ticket', TICKET, '--limit', '2'], 'invalid_flags'],
      [['retire', '--server', SERVER_ID, '--ticket', TICKET], 'invalid_backup_id'],
      [
        ['retire', '--server', SERVER_ID, '--ticket', TICKET, '--backup-id', BACKUP_ID],
        'invalid_custody_dir',
      ],
      [
        [
          'retire',
          '--server',
          SERVER_ID,
          '--ticket',
          TICKET,
          '--backup-id',
          BACKUP_ID,
          '--custody-dir',
          'relative/dir',
        ],
        'invalid_custody_dir',
      ],
      [['drain', '--limit', '0'], 'invalid_limit'],
      [['drain', '--limit', '17'], 'invalid_limit'],
      [['drain', '--limit', 'x'], 'invalid_limit'],
      [['drain', '--server', SERVER_ID], 'invalid_flags'],
      [['tombstone', '--server', SERVER_ID, '--ticket', TICKET, '--limit', '3'], 'invalid_flags'],
      [['enroll', '--server'], 'invalid_flags'],
    ];
    for (const [argv, reason] of cases) {
      expect(parseExtensionsMaintenanceArgs(argv)).toEqual({ kind: 'usage', reason });
    }
  });

  it('maps refusals to the documented exit codes', () => {
    expect(extensionsMaintenanceExitCode('USAGE')).toBe(2);
    expect(extensionsMaintenanceExitCode('WRITES_DISABLED')).toBe(4);
    expect(extensionsMaintenanceExitCode('CUSTODY_NOT_ROOT')).toBe(5);
    expect(extensionsMaintenanceExitCode('CUSTODY_UNAVAILABLE')).toBe(5);
    expect(extensionsMaintenanceExitCode('DATABASE_UNAVAILABLE')).toBe(5);
    expect(extensionsMaintenanceExitCode('IO_FAILED')).toBe(5);
    expect(extensionsMaintenanceExitCode('CUSTODY_MISMATCH')).toBe(3);
    expect(extensionsMaintenanceExitCode('ALREADY_ENROLLED')).toBe(3);
    expect(extensionsMaintenanceExitCode('OPERATION_ACTIVE')).toBe(3);
    expect(extensionsMaintenanceExitCode('BACKUP_REQUIRED')).toBe(3);
    expect(extensionsMaintenanceExitCode('TOMBSTONE_PRESENT')).toBe(3);
    expect(extensionsMaintenanceExitCode('RETIREMENT_REQUIRED')).toBe(3);
  });
});

describe('extensions maintenance environment', () => {
  it('resolves the maintenance environment and keeps writes off by default', () => {
    const env = resolveExtensionsMaintenanceEnv(envOf(baseEnv()));
    expect(env.databaseUrl).toContain('127.0.0.1:5432');
    expect(env.installationId).toBe(INSTALLATION_ID);
    expect(env.controlDir).toBe('/var/lib/minepanel/extensions-v1/control');
    expect(env.stateDir).toBe('/var/lib/minepanel/extensions-v1/state');
    expect(env.bindSource).toBe('/srv/mc-data');
    expect(env.boot.enabled).toBe(false);
    expect(env.boot.writesEnabled).toBe(false);
  });

  it('falls back to MC_DATA_PATH and refuses missing/invalid values without echoing them', () => {
    const withMcDataPath = { ...baseEnv(), MC_DATA_BIND_SOURCE: undefined };
    expect(
      resolveExtensionsMaintenanceEnv(
        envOf({ ...withMcDataPath, MC_DATA_PATH: '/srv/mc-data-alt' }),
      ).bindSource,
    ).toBe('/srv/mc-data-alt');
    const refusals: Array<[Record<string, string | undefined>, ExtensionsMaintenanceRefusal]> = [
      [{ ...baseEnv(), [EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV]: undefined }, 'CONFIG_REQUIRED'],
      [
        { ...baseEnv(), [EXTENSIONS_MAINTENANCE_DATABASE_URL_ENV]: 'mysql://x:pw@host/db' },
        'CONFIG_INVALID',
      ],
      [{ ...baseEnv(), FS_DEPLOYMENT_ID: undefined }, 'CONFIG_REQUIRED'],
      [{ ...baseEnv(), FS_DEPLOYMENT_ID: 'has space' }, 'CONFIG_INVALID'],
      [{ ...baseEnv(), SERVER_EXTENSIONS_CONTROL_DIR: 'relative/path' }, 'CONFIG_INVALID'],
      [{ ...baseEnv(), SERVER_EXTENSIONS_CONTROL_DIR: '/control/../escape' }, 'CONFIG_INVALID'],
      [{ ...baseEnv(), SERVER_EXTENSIONS_STATE_DIR: undefined }, 'CONFIG_REQUIRED'],
      [{ ...baseEnv(), MC_DATA_BIND_SOURCE: '/data/../escape' }, 'CONFIG_INVALID'],
    ];
    for (const [raw, refusal] of refusals) {
      let caught: ExtensionsMaintenanceError | null = null;
      try {
        resolveExtensionsMaintenanceEnv(envOf(raw));
      } catch (error) {
        if (error instanceof ExtensionsMaintenanceError) caught = error;
      }
      expect(caught?.refusal).toBe(refusal);
      expect(JSON.stringify(caught?.message)).not.toContain('pw-sentinel-9f2');
    }
  });

  it('never enables writes while the write path is uninstalled', () => {
    const boot = resolveExtensionsMaintenanceBoot(
      envOf({
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
        SERVER_EXTENSIONS_CONTROL_DIR: '/var/lib/minepanel/extensions-v1/control',
      }),
    );
    expect(boot.enabled).toBe(true);
    expect(boot.writesRequested).toBe(true);
    expect(boot.writesEnabled).toBe(false);
    expect(boot.warnings.length).toBeGreaterThan(0);
  });
});

describe('extensions maintenance CLI', () => {
  interface CapturedIo {
    readonly out: string[];
    readonly err: string[];
  }
  interface CapturedRunner {
    readonly io: ExtensionsMaintenanceCliIo;
    readonly captured: CapturedIo;
  }
  const capture = (): CapturedRunner => {
    const captured: CapturedIo = { out: [], err: [] };
    const io: ExtensionsMaintenanceCliIo = {
      out: (line) => captured.out.push(line),
      err: (line) => captured.err.push(line),
    };
    return { io, captured };
  };
  const drainSuccess: ExtensionsMaintenanceDrainResult = {
    ok: true,
    verb: 'drain',
    examined: 0,
    succeeded: 0,
    failed: 0,
    ambiguous: 0,
    refused: 0,
    remaining: 0,
    watchdog: { examined: 0, failed: 0, ambiguous: 0 },
    results: [],
  };
  const targetSuccess: ExtensionsMaintenanceTargetResult = {
    ok: true,
    verb: 'enroll',
    serverId: SERVER_ID,
    enrollmentId: ENROLLMENT_ID,
    state: 'active',
  };

  it('prints usage on --help and refuses malformed argv with exit 2', async () => {
    const help = capture();
    expect(await runExtensionsMaintenanceCli(['--help'], help.io, { env: {} })).toBe(0);
    expect(help.captured.out[0]).toBe(extensionsMaintenanceUsage());
    const bad = capture();
    expect(await runExtensionsMaintenanceCli(['install'], bad.io, { env: {} })).toBe(2);
    expect(JSON.parse(bad.captured.err[0] ?? '{}')).toEqual({
      ok: false,
      refusal: 'USAGE',
      reason: 'unknown_verb',
    });
    expect(bad.captured.out).toEqual([]);
  });

  it('refuses drain with WRITES_DISABLED (exit 4) while the write path is not installed', async () => {
    const runDrain = jest.fn(async () => drainSuccess);
    const { io, captured } = capture();
    const code = await runExtensionsMaintenanceCli(['drain'], io, {
      env: baseEnv({
        SERVER_EXTENSIONS_ENABLED: 'true',
        SERVER_EXTENSIONS_WRITES_ENABLED: 'true',
      }),
      runDrain,
    });
    expect(code).toBe(4);
    expect(runDrain).not.toHaveBeenCalled();
    expect(JSON.parse(captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'drain',
      refusal: 'WRITES_DISABLED',
    });
    expect(captured.out).toEqual([]);
  });

  it('runs the drain with a write-enabled boot snapshot and prints only bounded fields', async () => {
    const runDrain = jest.fn(async () => drainSuccess);
    const { io, captured } = capture();
    const code = await runExtensionsMaintenanceCli(['drain', '--limit', '3'], io, {
      env: baseEnv(),
      resolveBoot: () => ({
        enabled: true,
        writesRequested: true,
        writesEnabled: true,
        controlDir: '/var/lib/minepanel/extensions-v1/control',
        warnings: [],
      }),
      runDrain,
    });
    expect(code).toBe(0);
    expect(runDrain).toHaveBeenCalledWith({ verb: 'drain', limit: 3 }, expect.anything());
    const output = JSON.parse(captured.out[0] ?? '{}');
    expect(output).toMatchObject({ ok: true, verb: 'drain', examined: 0 });
    expect(JSON.stringify(output)).not.toMatch(/sha256|digest|bytes|path/i);
  });

  it('refuses missing configuration before any target runtime call', async () => {
    const runTarget = jest.fn(async () => targetSuccess);
    const { io, captured } = capture();
    const code = await runExtensionsMaintenanceCli(
      ['enroll', '--server', SERVER_ID, '--ticket', TICKET],
      io,
      { env: {}, runTarget },
    );
    expect(code).toBe(3);
    expect(runTarget).not.toHaveBeenCalled();
    expect(JSON.parse(captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'enroll',
      refusal: 'CONFIG_REQUIRED',
    });
  });

  it('maps typed runtime refusals to their exit codes and never prints env secrets', async () => {
    const { io, captured } = capture();
    const code = await runExtensionsMaintenanceCli(
      ['enroll', '--server', SERVER_ID, '--ticket', TICKET],
      io,
      {
        env: baseEnv(),
        euid: 1000,
        expectedUid: 0,
        runTarget: async () => {
          throw new ExtensionsMaintenanceError('CUSTODY_NOT_ROOT');
        },
      },
    );
    expect(code).toBe(5);
    expect(JSON.parse(captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'enroll',
      refusal: 'CUSTODY_NOT_ROOT',
    });
    expect(captured.err.join('\n')).not.toContain('pw-sentinel-9f2');
    expect(captured.err.join('\n')).not.toContain('/var/lib/minepanel');
  });

  it('prints the target result on success and maps unexpected errors to UNKNOWN', async () => {
    const ok = capture();
    const runTarget = jest.fn(async () => targetSuccess);
    expect(
      await runExtensionsMaintenanceCli(
        ['enroll', '--server', SERVER_ID, '--ticket', TICKET],
        ok.io,
        { env: baseEnv(), runTarget },
      ),
    ).toBe(0);
    expect(JSON.parse(ok.captured.out[0] ?? '{}')).toEqual(targetSuccess);
    const unknown = capture();
    const code = await runExtensionsMaintenanceCli(
      ['tombstone', '--server', SERVER_ID, '--ticket', TICKET],
      unknown.io,
      {
        env: baseEnv(),
        runTarget: async () => {
          throw new Error('boom');
        },
      },
    );
    expect(code).toBe(5);
    expect(JSON.parse(unknown.captured.err[0] ?? '{}')).toEqual({
      ok: false,
      verb: 'tombstone',
      refusal: 'UNKNOWN',
    });
  });
});

describe('extensions maintenance host custody files', () => {
  let fixtures: string[] = [];

  afterEach(async () => {
    for (const dir of fixtures) {
      await fs.chmod(dir, 0o750).catch(() => undefined);
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    fixtures = [];
  });

  it('writes the host record atomically with mode 0440 and replaces it cleanly', async () => {
    const fixture = await createControlFixture();
    fixtures.push(fixture.parent);
    const uid = currentUid();
    const record = hostRecord();
    await writeExtensionsMaintenanceHostRecord({
      controlDir: fixture.controlDir,
      expectedUid: uid,
      record,
    });
    const leaf = path.join(fixture.enrollmentsDir, `${SERVER_ID}.json`);
    const stats = await fs.stat(leaf);
    expect(stats.mode & 0o777).toBe(0o440);
    expect(JSON.parse(await fs.readFile(leaf, 'utf8'))).toEqual(record);
    expect(
      (await fs.readdir(fixture.enrollmentsDir)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
    const next = hostRecord({ recoveryHold: false, attestedAt: '2026-12-27T11:00:00.000Z' });
    await writeExtensionsMaintenanceHostRecord({
      controlDir: fixture.controlDir,
      expectedUid: uid,
      record: next,
    });
    expect(JSON.parse(await fs.readFile(leaf, 'utf8'))).toEqual(next);
    const read = await readExtensionsMaintenanceHostRecord({
      controlDir: fixture.controlDir,
      installationId: INSTALLATION_ID,
      expectedUid: uid,
      serverId: SERVER_ID,
    });
    expect(read).toEqual({ kind: 'record', record: next });
  });

  it('refuses a wrong uid, wrong mode, missing enrollments dir or malformed record', async () => {
    const fixture = await createControlFixture();
    fixtures.push(fixture.parent);
    const uid = currentUid();
    // SAFETY: deliberately malformed host record to exercise the writer boundary.
    const malformed = { ...hostRecord(), state: 'unknown' } as never;
    const cases: Array<() => Promise<void>> = [
      () =>
        writeExtensionsMaintenanceHostRecord({
          controlDir: fixture.controlDir,
          expectedUid: uid + 1,
          record: hostRecord(),
        }),
      () =>
        writeExtensionsMaintenanceHostRecord({
          controlDir: fixture.controlDir,
          expectedUid: uid,
          record: malformed,
        }),
    ];
    for (const run of cases) {
      await expect(run()).rejects.toMatchObject({ refusal: expect.any(String) });
    }
    await fs.chmod(fixture.controlDir, 0o755);
    await expect(
      writeExtensionsMaintenanceHostRecord({
        controlDir: fixture.controlDir,
        expectedUid: uid,
        record: hostRecord(),
      }),
    ).rejects.toMatchObject({ refusal: 'CUSTODY_UNAVAILABLE' });
    await fs.chmod(fixture.controlDir, 0o750);
    await fs.rm(fixture.enrollmentsDir, { recursive: true, force: true });
    await expect(
      writeExtensionsMaintenanceHostRecord({
        controlDir: fixture.controlDir,
        expectedUid: uid,
        record: hostRecord(),
      }),
    ).rejects.toMatchObject({ refusal: 'CUSTODY_UNAVAILABLE' });
  });

  it('reports absent, mismatched and unavailable host records', async () => {
    const fixture = await createControlFixture();
    fixtures.push(fixture.parent);
    const uid = currentUid();
    const base = {
      controlDir: fixture.controlDir,
      installationId: INSTALLATION_ID,
      expectedUid: uid,
      serverId: SERVER_ID,
    };
    expect(await readExtensionsMaintenanceHostRecord(base)).toEqual({ kind: 'absent' });
    await fs.writeFile(
      path.join(fixture.enrollmentsDir, `${SERVER_ID}.json`),
      `${JSON.stringify({ version: 1, serverId: SERVER_ID })}\n`,
      { mode: 0o440 },
    );
    await fs.chmod(path.join(fixture.enrollmentsDir, `${SERVER_ID}.json`), 0o440);
    expect(await readExtensionsMaintenanceHostRecord(base)).toEqual({ kind: 'mismatch' });
    await fs.chmod(path.join(fixture.controlDir, 'deployment.json'), 0o600);
    expect(await readExtensionsMaintenanceHostRecord(base)).toEqual({ kind: 'unavailable' });
  });
});

describe('extensions maintenance loader inspection', () => {
  let parent: string;
  beforeEach(async () => {
    parent = await fs.mkdtemp(path.join(os.tmpdir(), 'extensions-maintenance-loader-'));
    await fs.chmod(parent, 0o750);
  });
  afterEach(async () => {
    await fs.rm(parent, { recursive: true, force: true }).catch(() => undefined);
  });

  it('scans bounded entries without following links and flags managed leaves', async () => {
    const loader = path.join(parent, 'plugins');
    expect(await scanExtensionsMaintenanceLoaderDir(loader)).toEqual({ kind: 'missing' });
    await fs.mkdir(loader);
    expect(await scanExtensionsMaintenanceLoaderDir(loader)).toEqual({ kind: 'ok', entries: [] });
    const packageId = '33333333-3333-4333-8333-333333333333';
    await fs.writeFile(path.join(loader, `mp-${packageId}.jar`), 'jar-bytes', { mode: 0o400 });
    await fs.chmod(path.join(loader, `mp-${packageId}.jar`), 0o400);
    await fs.writeFile(path.join(loader, 'other.txt'), 'x', { mode: 0o600 });
    await fs.symlink('/etc/passwd', path.join(loader, 'link'));
    const scan = await scanExtensionsMaintenanceLoaderDir(loader);
    expect(scan.kind).toBe('ok');
    if (scan.kind !== 'ok') return;
    const managed = scan.entries.find((entry) => entry.name === `mp-${packageId}.jar`);
    const link = scan.entries.find((entry) => entry.name === 'link');
    expect(managed).toMatchObject({
      regular: true,
      oneLink: true,
      executable: false,
      packageId,
    });
    expect(link?.regular).toBe(false);
    expect(await statExtensionsMaintenanceDir(loader)).toMatchObject({ kind: 'ok' });
    expect(await statExtensionsMaintenanceDir(path.join(parent, 'missing'))).toEqual({
      kind: 'missing',
    });
  });

  it('verifies a live managed jar by digest and size and refuses unsafe entries', async () => {
    const loader = path.join(parent, 'plugins');
    await fs.mkdir(loader);
    const bytes = Buffer.from('managed-extension-bytes', 'utf8');
    const digest = sha('managed-extension-bytes');
    const leaf = path.join(loader, `mp-${'33333333-3333-4333-8333-333333333333'}.jar`);
    await fs.writeFile(leaf, bytes, { mode: 0o400 });
    await fs.chmod(leaf, 0o400);
    const base = {
      loaderDir: loader,
      entryName: path.basename(leaf),
      sha256: digest,
      sizeBytes: bytes.length,
    };
    expect(await verifyExtensionsMaintenanceLiveJar(base)).toBe(true);
    expect(await verifyExtensionsMaintenanceLiveJar({ ...base, sha256: sha('other') })).toBe(false);
    expect(await verifyExtensionsMaintenanceLiveJar({ ...base, sizeBytes: bytes.length + 1 })).toBe(
      false,
    );
    await fs.chmod(leaf, 0o500);
    expect(await verifyExtensionsMaintenanceLiveJar(base)).toBe(false);
  });

  it('derives a deterministic set revision bound to enrollment, binding and inventory', () => {
    const items = [
      {
        packageId: '33333333-3333-4333-8333-333333333333',
        releaseId: '55555555-5555-4555-8555-555555555555',
        digest: sha('a'),
        sizeBytes: 10,
        state: 'enabled',
        liveLeaf: 'mp-33333333-3333-4333-8333-333333333333.jar',
      },
    ];
    const base = {
      enrollmentId: ENROLLMENT_ID,
      bindingGeneration: 'gen-1',
      profile: 'paper',
      items,
    };
    const revision = extensionsMaintenanceSetRevision(base);
    expect(revision).toMatch(/^[0-9a-f]{64}$/u);
    expect(extensionsMaintenanceSetRevision({ ...base, items: [...items] })).toBe(revision);
    expect(extensionsMaintenanceSetRevision({ ...base, bindingGeneration: 'gen-2' })).not.toBe(
      revision,
    );
    expect(extensionsMaintenanceSetRevision({ ...base, items: [] })).not.toBe(revision);
  });

  it('builds retirement audit metadata with the tombstone identity fields', () => {
    const metadata = extensionsMaintenanceResolveMetadata({
      kind: 'retire',
      phase: 'hold',
      ticket: TICKET,
      record: hostRecord(),
      backupId: BACKUP_ID,
    });
    expect(metadata).toEqual({
      kind: 'retire',
      phase: 'hold',
      ticket: TICKET,
      serverId: SERVER_ID,
      installationId: INSTALLATION_ID,
      enrollmentId: ENROLLMENT_ID,
      bindingGeneration: 'gen-1',
      containerId: CONTAINER_ID,
      profile: 'paper',
      backupId: BACKUP_ID,
    });
  });
});

describe('extensions maintenance docker probe adapter', () => {
  const run = {
    id: CONTAINER_ID,
    managedLabel: 'true',
    serverIdLabel: SERVER_ID,
    status: 'exited',
    running: false,
    paused: false,
    restarting: false,
    dead: false,
    pid: 0,
    restartPolicyName: 'no',
    startedAt: '2026-12-27T09:00:00Z',
    finishedAt: '2026-12-27T09:30:00Z',
  };
  it('maps inspect results to ok/not_found/unavailable', async () => {
    const okProbe = dockerServiceContainerProbe({
      inspectContainerRunEvidence: async () => run,
    });
    expect(await okProbe.inspectRun(CONTAINER_ID)).toEqual({ kind: 'ok', run });
    const missingProbe = dockerServiceContainerProbe({
      inspectContainerRunEvidence: async () => {
        throw new NotFoundException('not found');
      },
    });
    expect(await missingProbe.inspectRun(CONTAINER_ID)).toEqual({ kind: 'not_found' });
    const downProbe = dockerServiceContainerProbe({
      inspectContainerRunEvidence: async () => {
        throw new Error('daemon down');
      },
    });
    expect(await downProbe.inspectRun(CONTAINER_ID)).toEqual({ kind: 'unavailable' });
  });
});
