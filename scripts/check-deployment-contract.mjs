import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(process.argv[2] ?? process.env.MINEPANEL_CONTRACT_ROOT ?? resolve(import.meta.dirname, '..'));
const read = (relativePath) => readFileSync(resolve(root, relativePath), 'utf8');
const required = (value, needle, label) => {
  if (!value.includes(needle)) throw new Error(`${label}: missing ${needle}`);
};
const forbidden = (value, needle, label) => {
  if (value.includes(needle)) throw new Error(`${label}: unexpected ${needle}`);
};

const workflow = read('.github/workflows/ci.yml');
required(workflow, 'type=raw,value=edge,enable=${{ github.ref == \'refs/heads/master\' }}', 'workflow');
required(workflow, 'type=sha,prefix=sha-,format=long', 'workflow');
required(workflow, 'type=semver,pattern={{version}},enable=${{ startsWith(github.ref, \'refs/tags/v\') }}', 'workflow');
required(workflow, 'type=semver,pattern={{major}}.{{minor}},enable=${{ startsWith(github.ref, \'refs/tags/v\') }}', 'workflow');
required(workflow, 'type=semver,pattern={{major}},enable=${{ startsWith(github.ref, \'refs/tags/v\') }}', 'workflow');
required(workflow, 'type=raw,value=latest,enable=${{ startsWith(github.ref, \'refs/tags/v\') }}', 'workflow');
forbidden(workflow, 'type=raw,value=latest,enable=${{ github.ref == \'refs/heads/master\' }}', 'workflow');
required(workflow, 'needs: [changes, test, rust, migration, e2e, image, dockerfile-build, trusted-lifecycle]', 'publish gate');
forbidden(workflow, 'needs: [test, migration, e2e, image]', 'trusted lifecycle serialized gate');
required(workflow, 'trusted-lifecycle:\n    runs-on: ubuntu-latest\n    timeout-minutes: 45\n    needs: [changes, test, migration]', 'trusted lifecycle gate');
forbidden(workflow, 'needs: [test, rust, migration, e2e, image, trusted-lifecycle]', 'publish gate missing dockerfile-build');
required(workflow, 'trusted-lifecycle:', 'trusted lifecycle job');
required(workflow, 'Run trusted real-Docker lifecycle', 'trusted lifecycle');
required(workflow, 'Run trusted stopped-server backup smoke', 'trusted backup smoke');
// Release ordering: trusted publish smoke -> per-platform digest builds ->
// manifest merge. No GHCR write happens before the trusted smoke passes.
required(workflow, 'needs: [changes, publish]', 'publish image build gate');
required(workflow, 'needs: [changes, publish-images]', 'publish manifest gate');
required(workflow, 'Rust format, clippy and unit tests', 'rust gate');
required(workflow, 'provenance: mode=max', 'publish provenance');
required(workflow, 'sbom: true', 'publish SBOM');
forbidden(workflow, 'platforms: linux/amd64,linux/arm64', 'single-run emulated multi-arch build');
required(workflow, 'platforms: linux/${{ matrix.platform }}', 'publish per-platform build platform');
required(workflow, 'docker run -d --name minepanel-release-smoke', 'trusted smoke');
required(workflow, 'filesystem helper digest:', 'helper digest evidence');
required(workflow, 'file: ./fs-helper/Dockerfile', 'helper image build');

// Cache scopes are per platform: the single-platform CI jobs own the amd64
// scopes and the publish matrix owns one scope per platform, so no job writes a
// scope another platform's layers live in. A shared scope let amd64-only jobs
// replace the index and drop the arm64 layers publish needed.
const allowedCacheScopes = new Set([
  'backend-amd64',
  'fs-helper-amd64',
  'backend-${{ matrix.platform }}',
  'fs-helper-${{ matrix.platform }}',
]);
const cacheWriters = [];
for (const line of workflow.split('\n')) {
  const entry = /^\s*(cache-from|cache-to):\s*(.+?)\s*$/u.exec(line);
  if (!entry) continue;
  const [, kind, value] = entry;
  const scoped = /^type=gha,scope=(.+?)(?:,mode=(\w+))?$/u.exec(value);
  if (!scoped) throw new Error(`workflow: unscoped or malformed GHA cache entry: ${value}`);
  const [, scope, mode] = scoped;
  if (!allowedCacheScopes.has(scope)) throw new Error(`workflow: unexpected cache scope ${scope}`);
  if (kind === 'cache-to' && mode !== 'max') throw new Error(`workflow: cache write without mode=max: ${value}`);
  if (kind === 'cache-to') cacheWriters.push(scope);
}
if (cacheWriters.length === 0) throw new Error('workflow: missing cache writes');
if (new Set(cacheWriters).size !== cacheWriters.length) {
  throw new Error(`workflow: duplicate cache writer scope: ${cacheWriters.join(', ')}`);
}

const workflowLines = workflow.split('\n');
const jobBlock = (name) => {
  const start = workflowLines.findIndex((line) => line === `  ${name}:`);
  if (start === -1) throw new Error(`workflow: missing job ${name}`);
  let end = workflowLines.length;
  for (let i = start + 1; i < workflowLines.length; i += 1) {
    if (/^  [a-z][a-z0-9-]*:$/u.test(workflowLines[i])) {
      end = i;
      break;
    }
  }
  return workflowLines.slice(start, end).join('\n');
};

// PR runs supersede each other; master/tag runs serialize so a newer push can
// never cancel a publish/trusted-lifecycle run mid-flight.
forbidden(workflow, 'cancel-in-progress: true', 'workflow concurrency');
required(
  workflow,
  "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
  'workflow concurrency',
);

// Docs-only events are classified instead of filtered out by the workflow, so
// documentation/README/Caddyfile contract inputs still get validated.
forbidden(workflow, 'paths-ignore', 'workflow path filter');
required(workflow, 'echo "docs=$docs" >> "$GITHUB_OUTPUT"', 'classifier docs output');
const docsContract = jobBlock('docs-contract');
required(docsContract, 'needs: [changes]', 'docs-contract gate');
required(docsContract, "if: ${{ success() && needs.changes.outputs.docs == 'true' }}", 'docs-contract gate');
required(docsContract, 'bun run check:scripts', 'docs-contract scripts check');
required(docsContract, 'bun run check:deployment', 'docs-contract deployment check');

// PR-built untrusted images run on the default bridge network (reaching the
// runner-published service PostgreSQL through host-gateway) without any Docker
// socket mount. Only the trusted push-only publish smoke keeps host networking.
for (const prJob of ['image', 'dockerfile-build']) {
  const block = jobBlock(prJob);
  forbidden(block, '--network host', `${prJob} PR smoke host network`);
  required(block, '--add-host=host.docker.internal:host-gateway', `${prJob} bridge gateway`);
  forbidden(block, '-v /var/run/docker.sock', `${prJob} Docker socket mount`);
  forbidden(block, '--volume /var/run/docker.sock', `${prJob} Docker socket mount`);
}
required(jobBlock('publish'), '--network host', 'publish trusted smoke host network');

// Cache ownership and release topology. The single-platform CI jobs own the
// amd64 scopes; the publish matrix builds each platform on its native runner
// and owns one scope per platform; publish-manifest merges the digests.
const imageJob = jobBlock('image');
required(imageJob, 'cache-from: type=gha,scope=backend-amd64', 'amd64 backend cache read');
required(imageJob, 'cache-to: type=gha,scope=backend-amd64,mode=max', 'amd64 backend cache owner');
required(imageJob, 'cache-from: type=gha,scope=fs-helper-amd64', 'amd64 helper cache read');
required(imageJob, 'cache-to: type=gha,scope=fs-helper-amd64,mode=max', 'amd64 helper cache owner');
forbidden(jobBlock('dockerfile-build'), 'cache-to:', 'dockerfile-build duplicate cache write');
required(jobBlock('dockerfile-build'), 'cache-from: type=gha,scope=backend-amd64', 'dockerfile-build cache read');
forbidden(jobBlock('publish'), 'cache-to:', 'publish smoke cache write');
required(jobBlock('publish'), 'cache-from: type=gha,scope=backend-amd64', 'publish smoke cache read');
forbidden(jobBlock('publish'), 'setup-qemu-action', 'publish emulated build');

const publishImages = jobBlock('publish-images');
required(publishImages, '- platform: amd64', 'publish amd64 matrix leg');
required(publishImages, 'runner: ubuntu-latest', 'publish amd64 runner');
required(publishImages, '- platform: arm64', 'publish arm64 matrix leg');
required(publishImages, 'runner: ubuntu-24.04-arm', 'publish native arm64 runner');
required(publishImages, 'runs-on: ${{ matrix.runner }}', 'publish matrix runner');
required(publishImages, 'platforms: linux/${{ matrix.platform }}', 'publish per-platform platform');
required(publishImages, 'push-by-digest=true', 'publish per-platform digest push');
required(publishImages, 'provenance: mode=max', 'publish image provenance');
required(publishImages, 'sbom: true', 'publish image SBOM');
required(publishImages, 'cache-from: type=gha,scope=backend-${{ matrix.platform }}', 'publish backend cache read');
required(publishImages, 'cache-to: type=gha,scope=backend-${{ matrix.platform }},mode=max', 'publish backend cache write');
required(publishImages, 'cache-from: type=gha,scope=fs-helper-${{ matrix.platform }}', 'publish helper cache read');
required(publishImages, 'cache-to: type=gha,scope=fs-helper-${{ matrix.platform }},mode=max', 'publish helper cache write');
required(publishImages, 'file: ./fs-helper/Dockerfile', 'publish helper build');
required(publishImages, 'if-no-files-found: error', 'publish digest artifact');
forbidden(publishImages, 'setup-qemu-action', 'publish emulated build');
forbidden(publishImages, '--network host', 'publish image build host network');
forbidden(publishImages, 'docker.sock', 'publish image build Docker socket');
required(publishImages, 'packages: write', 'publish image build registry write');

const publishManifest = jobBlock('publish-manifest');
required(publishManifest, 'docker buildx imagetools create', 'publish manifest merge');
required(publishManifest, 'for platform in linux/amd64 linux/arm64', 'publish dual-arch verification');
required(publishManifest, 'attestation-manifest', 'publish attestation verification');
required(publishManifest, 'filesystem helper digest:', 'helper digest evidence');
required(publishManifest, 'packages: write', 'publish manifest registry write');
forbidden(publishManifest, 'docker.sock', 'publish manifest Docker socket');

// Only the jobs that push to GHCR hold packages: write.
for (const readOnlyJob of ['image', 'dockerfile-build', 'publish', 'docs-contract']) {
  forbidden(jobBlock(readOnlyJob), 'packages: write', `${readOnlyJob} registry write permission`);
}

const compose = read('docker-compose.yml');
required(compose, 'image: ${MINEPANEL_IMAGE:-ghcr.io/minepanelproject/minepanel-backend:latest}', 'compose image');
required(compose, 'pull_policy: missing', 'compose pull policy');
required(compose, 'MINECRAFT_IMAGE:?Set MINECRAFT_IMAGE', 'minecraft image override');
required(compose, 'SERVER_PLAYER_TELEMETRY_ENABLED: ${SERVER_PLAYER_TELEMETRY_ENABLED:-false}', 'player telemetry flag passthrough');
required(compose, 'SERVER_EXTENSIONS_ENABLED: ${SERVER_EXTENSIONS_ENABLED:-false}', 'extensions master flag-off default');
required(compose, 'SERVER_EXTENSIONS_WRITES_ENABLED: ${SERVER_EXTENSIONS_WRITES_ENABLED:-false}', 'extensions writes flag-off default');
required(compose, 'SERVER_EXTENSIONS_CONTROL_DIR: ${SERVER_EXTENSIONS_CONTROL_DIR:-}', 'extensions control dir passthrough');
required(compose, 'SERVER_EXTENSIONS_STATE_DIR: ${SERVER_EXTENSIONS_STATE_DIR:-}', 'extensions state dir passthrough');
required(compose, 'SERVER_EXTENSIONS_INBOX_DIR: ${SERVER_EXTENSIONS_INBOX_DIR:-}', 'extensions inbox dir passthrough');
required(compose, 'EXTENSIONS_INSPECTOR_IMAGE: ${EXTENSIONS_INSPECTOR_IMAGE:-}', 'extensions inspector image passthrough');
forbidden(compose, 'extensions-v1', 'base compose extension custody mount');
required(compose, 'SERVER_NOTIFICATIONS_ENABLED: ${SERVER_NOTIFICATIONS_ENABLED:-false}', 'notifications flag passthrough');
required(compose, 'SERVER_NOTIFICATIONS_SMTP_ENABLED: ${SERVER_NOTIFICATIONS_SMTP_ENABLED:-false}', 'notifications SMTP flag passthrough');
required(compose, 'SERVER_NOTIFICATIONS_WEBHOOK_ENABLED: ${SERVER_NOTIFICATIONS_WEBHOOK_ENABLED:-false}', 'notifications webhook flag passthrough');
required(compose, 'NOTIFICATIONS_SMTP_PASSWORD_FILE: ${NOTIFICATIONS_SMTP_PASSWORD_FILE:-}', 'notifications SMTP secret-file passthrough');
required(compose, 'NOTIFICATIONS_WEBHOOK_BINDINGS_FILE: ${NOTIFICATIONS_WEBHOOK_BINDINGS_FILE:-}', 'notifications webhook bindings-file passthrough');
required(compose, 'NOTIFICATIONS_WEBHOOK_CONFIG_REVISION: ${NOTIFICATIONS_WEBHOOK_CONFIG_REVISION:-}', 'notifications webhook revision passthrough');
forbidden(compose, 'NOTIFICATIONS_SMTP_PASSWORD:', 'notifications SMTP raw password');
forbidden(compose, 'NOTIFICATIONS_WEBHOOK_SECRET:', 'notifications webhook raw secret');
required(compose, 'MINEPANEL_IMAGE', 'compose override');
required(compose, 'cap_drop:', 'compose cap_drop');
required(compose, 'read_only: true', 'compose read_only');
required(compose, 'tmpfs:', 'compose tmpfs');
required(compose, 'group_add:', 'compose docker group_add');
forbidden(compose, 'user: root', 'compose root user');

const overlay = read('docker-compose.backups.yml');
// Base install stays helper-free and flag-off.
forbidden(compose, 'fs-helper', 'base compose helper');
forbidden(compose, 'SERVER_FILESYSTEM_ENABLED', 'base compose filesystem flag');
forbidden(compose, 'FS_HELPER_', 'base compose helper env');
// Opt-in helper model.
required(overlay, 'fs-helper:', 'backup overlay helper service');
required(overlay, 'internal: true', 'backup overlay internal network');
required(overlay, 'image: ${FS_HELPER_IMAGE:?Set FS_HELPER_IMAGE', 'backup overlay pinned helper image');
required(overlay, 'user: "1000:1000"', 'backup overlay helper user');
required(overlay, 'read_only: true', 'backup overlay helper read-only rootfs');
required(overlay, 'cap_drop:', 'backup overlay helper cap drop');
required(overlay, 'no-new-privileges:true', 'backup overlay helper no-new-privileges');
required(overlay, 'FS_DATA_ROOT: /data', 'backup overlay helper data root');
required(overlay, 'FS_BACKUP_ROOT: /backups', 'backup overlay helper backup root');
required(overlay, 'FS_BACKUP_QUOTA_BYTES:', 'backup overlay helper quota');
required(overlay, 'MC_DATA_PATH_HOST:?}:/data:ro', 'backup overlay data mount ro');
required(overlay, ':/backups:rw', 'backup overlay backups mount rw');
required(overlay, ':/run/secrets/fs-helper-token:ro', 'backup overlay token mount ro');
required(overlay, 'FS_HELPER_TOKEN_FILE: /run/secrets/fs-helper-token', 'backup overlay token path');
required(overlay, 'SERVER_FILESYSTEM_ENABLED: ${SERVER_FILESYSTEM_ENABLED:-false}', 'backup overlay flag-off default');
required(overlay, 'FS_HELPER_URL: http://fs-helper:8091', 'backup overlay helper URL');
required(overlay, 'condition: service_started', 'backup overlay helper dependency');
forbidden(overlay, 'ports:', 'backup overlay helper ports');
required(overlay, 'FS_PROBE_ROOT: /probe', 'backup overlay probe root');
required(overlay, ':/probe:rw', 'backup overlay probe mount rw');
required(overlay, 'healthcheck:', 'backup overlay helper healthcheck');
required(overlay, 'test: ["CMD", "/fs-helper", "healthcheck"]', 'backup overlay helper healthcheck command');
required(overlay, 'fsbackup:', 'backup overlay network');
required(overlay, 'networks:\n      - fsbackup', 'backup overlay helper network membership');
forbidden(overlay, 'ports:', 'backup overlay published ports');
forbidden(overlay, 'privileged:', 'backup overlay privileged');
forbidden(overlay, 'FS_HELPER_SECRET_FILE: /run/secrets/fs_helper_token', 'backup overlay wrong token path');

const helperBlock = overlay.split('\n  fs-helper:\n')[1]?.split('\nnetworks:')[0] ?? '';
required(helperBlock, 'networks:\n      - fsbackup', 'helper only on fsbackup');
forbidden(helperBlock, '- app', 'helper app network');
forbidden(helperBlock, 'ports:', 'helper published port');
forbidden(helperBlock, 'privileged:', 'helper privileged');


const dockerfile = read('Dockerfile');
required(dockerfile, 'addgroup -g 10001', 'dockerfile non-root group');
required(dockerfile, 'adduser -u 10001', 'dockerfile non-root user');
required(dockerfile, 'USER 10001:10001', 'dockerfile non-root runtime');
required(dockerfile, 'HOME=/tmp', 'dockerfile tmpfs home');

required(workflow, '--cap-drop ALL', 'workflow cap-drop');
required(workflow, '--read-only', 'workflow read-only');
required(workflow, '--tmpfs /tmp:', 'workflow tmpfs');
required(workflow, '--group-add', 'workflow docker group-add');

for (const relativePath of ['README.md', 'docs/deployment.md']) {
  const docs = read(relativePath);
  required(docs, 'raw.githubusercontent.com/MinePanelProject/minepanel-backend', `${relativePath} asset URLs`);
  required(docs, 'edge', `${relativePath} edge channel`);
  required(docs, 'stable', `${relativePath} stable channel`);
  required(docs, 'docker compose pull', `${relativePath} update command`);
  required(docs, 'pull_policy: missing', `${relativePath} pull policy explanation`);
}

// Canonical Minecraft account-linking proxy log-redaction contract (Item 12).
// Stock Caddyfile writes no HTTP access log; the named hardened variant must
// delete callback query values, Location (#receipt=), Set-Cookie and
// Cookie/Authorization headers, and the docs must state the exact rule.
const caddy = read('Caddyfile');
required(caddy, 'reverse_proxy nestjs:3000', 'stock Caddyfile proxy');
forbidden(caddy, 'log {', 'stock Caddyfile access log');
if (/\blog\b/u.test(caddy)) throw new Error('stock Caddyfile: unexpected log directive');

required(compose, './Caddyfile:/etc/caddy/Caddyfile:ro', 'compose stock Caddyfile mount');
forbidden(compose, 'Caddyfile.logging', 'compose hardened logging variant opt-in');

const hardenedCaddy = read('Caddyfile.logging');
required(hardenedCaddy, 'reverse_proxy nestjs:3000', 'hardened Caddyfile proxy');
required(hardenedCaddy, 'format filter', 'hardened Caddyfile filter format');
required(hardenedCaddy, 'wrap json', 'hardened Caddyfile json wrap');
required(hardenedCaddy, 'request>uri query {', 'hardened Caddyfile query filter');
for (const field of ['state', 'code', 'error', 'error_description', 'iss']) {
  required(hardenedCaddy, `delete ${field}`, `hardened Caddyfile query delete ${field}`);
}
required(hardenedCaddy, 'request>headers delete', 'hardened Caddyfile request headers delete');
required(hardenedCaddy, 'resp_headers>Location delete', 'hardened Caddyfile Location delete');
required(hardenedCaddy, 'resp_headers>Set-Cookie delete', 'hardened Caddyfile Set-Cookie delete');
required(hardenedCaddy, '#receipt=', 'hardened Caddyfile receipt rationale');

const deploymentDocs = read('docs/deployment.md');
required(deploymentDocs, '### Access logging and redaction (canonical requirement)', 'deployment docs redaction section');
required(deploymentDocs, 'Caddyfile.logging', 'deployment docs hardened variant');
required(deploymentDocs, 'state`, `code`, `error`, `error_description`, `iss', 'deployment docs query fields');
required(deploymentDocs, 'response `Location` header (it carries `#receipt=`)', 'deployment docs Location rule');
required(deploymentDocs, 'response `Set-Cookie` header and all raw request headers', 'deployment docs header rule');
required(deploymentDocs, '`Cookie`, `Authorization` and', 'deployment docs header coverage');
required(deploymentDocs, 'X-Setup-Token', 'deployment docs setup token header');
required(deploymentDocs, 'must not log raw callback query strings, raw request headers or raw response headers', 'deployment docs no raw logging');
for (const field of ['state', 'code', 'error', 'error_description', 'iss']) {
  required(deploymentDocs, `delete ${field}`, `deployment docs example delete ${field}`);
}
required(deploymentDocs, 'request>headers delete', 'deployment docs example header delete');
required(deploymentDocs, 'resp_headers>Location delete', 'deployment docs example Location delete');
required(deploymentDocs, 'resp_headers>Set-Cookie delete', 'deployment docs example Set-Cookie delete');

const linkingDocs = read('docs/minecraft-account-linking.md');
required(linkingDocs, 'Caddy/proxy log redaction (canonical rule', 'linking docs redaction rule');
required(linkingDocs, 'Caddyfile.logging', 'linking docs hardened variant');
required(linkingDocs, 'state`, `code`, `error`, `error_description`, `iss', 'linking docs query fields');
required(linkingDocs, 'response `Location`', 'linking docs Location rule');
required(linkingDocs, '`Set-Cookie`', 'linking docs Set-Cookie rule');
required(linkingDocs, 'request>headers delete', 'linking docs request headers rule');
required(linkingDocs, 'X-Setup-Token', 'linking docs setup token header');

process.stdout.write('deployment/release contract ok\n');
