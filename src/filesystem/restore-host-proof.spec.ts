import type { FilesystemConfig } from './filesystem-config';
import { type HostProof, validateHostProof } from './restore-host-proof';

const restoreId = '33333333-3333-4333-8333-333333333333';
const serverId = '11111111-1111-4111-8111-111111111111';
const backupId = '22222222-2222-4222-8222-222222222222';
const now = Date.now();

const config: FilesystemConfig = {
  enabled: true,
  invalidFlag: false,
  restoreEnabled: true,
  restoreInvalidFlag: false,
  writesEnabled: false,
  writesInvalidFlag: false,
  fileManagerEnabled: false,
  fileManagerInvalidFlag: false,
  helperUrl: null,
  tokenFile: null,
  fsFilesHelperUrl: null,
  fsFilesHelperTokenFile: null,
  quotaBytes: null,
  backupPathHost: '/srv/backups',
  restoreStagePathHost: '/srv/stage',
  dataPathHost: '/srv/data',
  dataBindSource: '/srv/data',
  hostProofDir: '/srv/proof',
  restoreStageRoot: '/restore-stage',
  workerImage: null,
  deploymentId: null,
  bootId: null,
};

const proof = () => ({
  version: 1,
  deploymentId: 'deployment-1',
  bootId: 'boot-1',
  issuedAt: new Date(now - 60_000).toISOString(),
  expiresAt: new Date(now + 10 * 60_000).toISOString(),
  restoreId,
  serverId,
  backupId,
  backupManifestSha256: 'b'.repeat(64),
  backupArchiveSha256: 'a'.repeat(64),
  backupArchiveBytes: 6,
  roots: { backup: '/srv/backups', stage: '/srv/stage', data: '/srv/data' },
  stageSlot: {
    path: `/srv/stage/${serverId}/${restoreId}`,
    device: '1',
    inode: '2',
    empty: true,
  },
  mounts: [
    {
      source: `/srv/backups/v1/${serverId}/${backupId}`,
      destination: `/backups/v1/${serverId}/${backupId}`,
      mode: 'ro',
      device: '1',
      inode: '2',
    },
    {
      source: `/srv/stage/${serverId}/${restoreId}`,
      destination: `/restore-stage/${serverId}/${restoreId}`,
      mode: 'rw',
      device: '1',
      inode: '3',
    },
    { source: '/srv/data', destination: '/data', mode: 'rw', device: '1', inode: '4' },
  ],
  quota: { bytes: 1000, inodes: 100, headroomBytes: 500, headroomInodes: 50 },
  uidGid: [1000, 1000],
  writeSearch: true,
  probes: { openat2: true, exchange: true },
  imageDigest: `minepanel/helper@sha256:${'c'.repeat(64)}`,
});

const expected = {
  serverId,
  backupId,
  backupManifestSha256: 'b'.repeat(64),
  backupArchiveSha256: 'a'.repeat(64),
  backupArchiveBytes: 6,
};

const parseProof = (value: unknown, cfg = config, at = now): HostProof => {
  // SAFETY: test fixtures intentionally exercise invalid shapes through the parser under test.
  const raw = value as never;
  return validateHostProof(raw, cfg, expected, at);
};

describe('restore host proof', () => {
  it('accepts a fresh exact proof', () => {
    expect(() => parseProof(proof())).not.toThrow();
  });

  it('rejects stale and mismatched receipts', () => {
    const stale = { ...proof(), issuedAt: new Date(now - 16 * 60_000).toISOString() };
    expect(() => parseProof(stale)).toThrow(/stale/u);
    const mismatch = { ...proof(), backupArchiveSha256: '0'.repeat(64) };
    expect(() => parseProof(mismatch)).toThrow(/receipt mismatch/u);
  });

  it('rejects traversal, wrong mounts, wrong roots and failed host checks', () => {
    const traversal = {
      ...proof(),
      stageSlot: { ...proof().stageSlot, path: `/srv/stage/${serverId}/../../evil` },
    };
    expect(() => parseProof(traversal)).toThrow();
    const wrongMount = {
      ...proof(),
      mounts: proof().mounts.map((mount, index) =>
        index === 1 ? { ...mount, mode: 'ro' as const } : mount,
      ),
    };
    expect(() => parseProof(wrongMount)).toThrow(/mount/u);
    const wrongRoot = { ...proof(), roots: { ...proof().roots, data: '/srv/other' } };
    expect(() => parseProof(wrongRoot)).toThrow(/root mismatch/u);
    const failedWrite = { ...proof(), writeSearch: false };
    expect(() => parseProof(failedWrite)).toThrow();
    expect(() => parseProof(proof(), { ...config, dataBindSource: '/srv/other' })).toThrow(
      /MC_DATA_BIND_SOURCE/u,
    );
    const noQuota = { ...proof(), quota: { ...proof().quota, bytes: 0 } };
    expect(() => parseProof(noQuota)).toThrow();
  });
});
