import { promises as fs } from 'node:fs';
import path from 'node:path';
import Dockerode from 'dockerode';

const helperImage = process.env.FS_HELPER_IMAGE;
if (!helperImage) throw new Error('FS_HELPER_IMAGE is required');
const quotaRoot = process.env.RESTORE_SMOKE_ROOT ?? '/srv/minepanel-quota/stage';
if (!path.isAbsolute(quotaRoot) || !quotaRoot.startsWith('/srv/minepanel-quota/')) {
  throw new Error('RESTORE_SMOKE_ROOT must be a disposable path under /srv/minepanel-quota');
}
const docker = new Dockerode({ socketPath: process.env.DOCKER_SOCKET ?? '/var/run/docker.sock' });
const root = await fs.mkdtemp(path.join(quotaRoot, 'minepanel-restore-smoke-'));
const serverId = '11111111-1111-4111-8111-111111111111';
const restoreId = '22222222-2222-4222-8222-222222222222';
const attempt = '1';
const dataRoot = path.join(root, 'data');
const journalRoot = path.join(root, 'journal');
const stageRoot = path.join(root, 'stage');
const server = path.join(dataRoot, serverId);
const stageWorld = path.join(stageRoot, serverId, restoreId, 'world');

const cleanup = async () => {
  await fs.rm(root, { recursive: true, force: true });
};

const decode = (buffer) => {
  const chunks = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const stream = buffer[offset];
    if (stream !== 1 && stream !== 2) break;
    const length = buffer.readUInt32BE(offset + 4);
    if (length <= 0 || offset + 8 + length > buffer.length) break;
    chunks.push(buffer.subarray(offset + 8, offset + 8 + length));
    offset += 8 + length;
  }
  return chunks.length === 0 ? buffer.toString('utf8') : Buffer.concat(chunks).toString('utf8');
};
const runAgent = async (verb) => {
  const container = await docker.createContainer({
    name: `minepanel-restore-smoke-${verb}-${process.pid}`,
    Image: helperImage,
    Cmd: ['restore-agent', verb, serverId, restoreId, attempt],
    Env: ['FS_DATA_ROOT=/data', 'FS_RESTORE_JOURNAL_ROOT=/journal', 'FS_RESTORE_STAGE_ROOT=/stage'],
    User: '1000:1000',
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    HostConfig: {
      Binds: [`${dataRoot}:/data:rw`, `${journalRoot}:/journal:rw`, `${stageRoot}:/stage:ro`],
      NetworkMode: 'none',
      CapAdd: [],
      CapDrop: ['ALL'],
      SecurityOpt: ['no-new-privileges'],
      ReadonlyRootfs: true,
      Privileged: false,
      Memory: 256 * 1024 * 1024,
      NanoCpus: 500_000_000,
      PidsLimit: 32,
      AutoRemove: false,
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=16m,mode=1777' },
    },
  });
  await container.start();
  const wait = await container.wait({ condition: 'not-running' });
  const raw = await container.logs({ follow: false, stdout: true, stderr: true });
  const text = Buffer.isBuffer(raw) ? decode(raw) : String(raw);
  await container.remove({ force: false });
  if (wait.StatusCode !== 0) throw new Error(`${verb} exited ${wait.StatusCode}: ${text.slice(0, 200)}`);
  const line = text.split('\n').map((value) => value.trim()).filter((value) => value.startsWith('{')).at(-1);
  if (!line) throw new Error(`${verb} produced no receipt`);
  const receipt = JSON.parse(line);
  if (receipt.verb !== verb && !(verb === 'cleanup-sentinel' && receipt.status === 'CLEANED')) throw new Error(`${verb} receipt mismatch: ${line}`);
  return receipt;
};

try {
  await fs.mkdir(path.join(server, 'world'), { recursive: true });
  await fs.writeFile(path.join(server, 'world/level.dat'), 'old-world');
  await fs.writeFile(path.join(server, 'server.properties'), 'old-props');
  await fs.mkdir(path.join(server, 'world/datapacks'), { recursive: true });
  await fs.writeFile(path.join(server, 'world/datapacks/keep.zip'), 'keep');
  await fs.mkdir(stageWorld, { recursive: true });
  await fs.writeFile(path.join(stageWorld, 'level.dat'), 'new-world');
  await fs.mkdir(journalRoot, { recursive: true });
  await fs.rm(path.join(journalRoot, 'restore'), { recursive: true, force: true });
  const prepared = await runAgent('prepare');
  await fs.access(path.join(journalRoot, 'restore', restoreId, 'journal.json'));
  const candidate = path.join(dataRoot, '.minepanel-ops/restore', restoreId, 'candidate');
  if ((await fs.readFile(path.join(candidate, 'world/level.dat'), 'utf8')) !== 'new-world') throw new Error('prepare did not stage candidate');
  if ((await fs.readFile(path.join(server, prepared.live_sentinel), 'utf8')).length === 0) throw new Error('live sentinel missing');
  const exchanged = await runAgent('exchange');
  if (exchanged.status !== 'SWAPPED') throw new Error('exchange receipt mismatch');
  if ((await fs.readFile(path.join(server, 'world/level.dat'), 'utf8')) !== 'new-world') throw new Error('exchange did not publish candidate');
  if ((await fs.readFile(path.join(candidate, 'world/level.dat'), 'utf8')) !== 'old-world') throw new Error('old tree not retained');
  await runAgent('inspect');
  const rolled = await runAgent('rollback');
  if (rolled.status !== 'ROLLED_BACK') throw new Error('rollback receipt mismatch');
  if ((await fs.readFile(path.join(server, 'world/level.dat'), 'utf8')) !== 'old-world') throw new Error('rollback did not restore old tree');
  await runAgent('cleanup-sentinel');
  console.log('restore-agent real Docker exchange/sentinel/rollback smoke passed');
} finally {
  await cleanup();
}
