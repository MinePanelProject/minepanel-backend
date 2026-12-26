# Player Management Item 11 B2.1 — producer evidence seam and sealed enrollment

Status: B2.1 internal evidence seam complete (flag-off; private seam only).
Verified code `2e00d01a6f3504de2fb4753bfcee6224ceac37ca`; reviewed real-producer
evidence promoted in `999296103ca25bdd3b21fd412d9eacc5fdb8bed1`. Argus independent final review and
rerun PASS (0 blocking / 0 major / 0 minor; report
`workspaces/argus/minepanel-item11-B2.1-final-review-20261224.md`).
`APPROVED_CAPABILITY_EVIDENCE` now holds exactly the four reviewed Vanilla 1.21.1
records (online/offline x whitelist disabled/enabled; `roster.list` and
`whitelist.list`), and `matchApprovedEvidence` recognizes those exact profiles for this
private seam. `CAPABILITY_REGISTRY` remains public provisional/synthetic: no capability
is advertised or executable, and default flags remain
`SERVER_PLAYER_MANAGEMENT_ENABLED=false` and
`SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`. The tracked normal sealed-enrollment
module remains empty/frozen with zero handles and unchanged build/check gate hashes;
production wiring stays unsupported with zero inspect/exec. No public route/controller,
capability, Swagger/`/api/info` field, B2.2, write/journal/migration or flag enablement
is included. B2.1 is merged into `master` at `1a9bdc8` (promotion
`9992961`); the merge does not authorize public enablement.

## Trust model and cross-checks

Two independent checks are required; absence of either is denial:

1. Reviewed portable read-profile evidence: SHA-256 of the canonical UTF-8 JSON array
   `minepanel.player-read-profile.v2` followed by the 17 enumerated fields in
   `src/player-management/player-read-profile.ts`: provider, gameVersion, platform,
   onlineMode, whiteList, enforceWhitelist, producerLocale, launcherLocale, enableRcon,
   rconClientHost, rconClientPort, rconExposure, launchPolicy, extensionsPolicy, namePolicy,
   whitelistSourcePolicy, overridePolicy. Evidence records require `evidenceVersion: 2`
   plus `profileSchema: "minepanel.player-read-profile.v2"`; v1 labels or mixed
   v2-digest/v1-version records are rejected before proof matching. Excluded fields
   (server/container/player identity, paths, allocated game port, display/strings,
   timestamps, membership, secrets/commitments) are never part of this digest.
   Default normalization is limited to explicitly verified defaults; explicit absent or
   conflicting values reject. Managed-create ENV validation uses the exact reviewed
   allowlist in `PLAYER_READ_ENV_ALLOWLIST_V2`: the pinned image baseline
   `PLAYER_READ_IMAGE_BASELINE_ENV_V2` (`GID=1000`, `JAVA_HOME=/opt/java/openjdk`,
   `JAVA_VERSION=jdk-25.0.4+7`, `LANG=en_US.UTF-8`, `LANGUAGE=en_US:en`,
   `LC_ALL=en_US.UTF-8`,
   `PATH=/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/bin`,
   `UID=1000`) plus exact managed-create keys (`EULA`, `ENABLE_RCON`, `TYPE`, `VERSION`,
   `MEMORY`, `ONLINE_MODE` required; `MAX_PLAYERS`, `DIFFICULTY`, `MODE`,
   `VIEW_DISTANCE`, `ALLOW_FLIGHT`, `PVP`, `MOTD`, `SEED` optional with shipped rules).
   Missing baseline keys, drift of any baseline value, duplicates, case aliases,
   unreviewed overrides and value-rule violations reject without retaining raw values.
   Non-TTY `rcon-cli` reply grammar v2 requires one final LF terminator and rejects
   missing/CRLF/extra-line/ANSI/control/BOM bytes, invalid UTF-8 and oversized cores;
   the 4 KiB core and 64 KiB raw bounds remain.
2. Reviewed per-run sealed enrollment (`minepanel.sealed-enrollment.v1`): immutable
   enrollment ID/revision, UTC integer epoch-ms `[approvedAt, expiresAt)` window (maximum
   24 h), full server UUID/container ID, canonical nanosecond `StartedAt`, daemon image ID,
   B1 runtime effective-config digest, v2 portable profile digest/revision, startup-envelope
   digest, artifact runtime identity, provider/game version/platform/mode, exact
   operation-to-evidence revisions and the canonical portable profile object. Secret-bearing
   fields never enter the enrollment; only the non-secret startup-envelope commitment is
   stored.

At proof/start/release the service requires `runtime.effectiveConfigDigest` to equal the
sealed enrollment's B1 runtime digest, while `profile.proof.configDigest` equals both the
enrollment's v2 portable digest and the independently approved portable record digest, and
the startup-envelope digest equals the same enrollment. Missing, mixed, copied-metadata,
foreign-handle, expired or clock-regressed bindings fail closed as typed
`unsupported`, `enrollment_mismatch`, `enrollment_expired` or `enrollment_clock_untrusted`.
All existing B1 run/artifact/config/mode/revision/bind-source/DB/receipt/slot rules remain.

## Sealed enrollment build seam

- Tracked normal module: `src/player-management/evidence/sealed-enrollment.generated.ts`
  exports the fixed schema tag and `Object.freeze([])`. Normal builds must keep it empty and
  frozen. `bun run check:sealed-enrollment` is now exact and wired into `bun run build`
  (with `--require-dist`), `bun run lint:ci`, `bun run test:ci` and the GitHub CI workflow:
  it compares the source and dist files against the recorded SHA-256 values below (no
  substring/regex gate), dynamically loads both modules and asserts exactly the two
  expected exports with an empty frozen array, loads the application registry and asserts
  it is empty/frozen with no handles and no production factory export, and rejects a
  working-tree modified/untracked generated source or untracked `sealed-enrollment*`
  canary/stale file. Recorded normal artifact hashes: source
  `c16300ce9d9e1e01b7f9ecf0a4fe28953fac8255f681a371023db338155e96ed`, dist
  `8b20b493c6d9736dfa6cbcf05331c864e62502478fe7b4d01f37756fcaedf67c`. Contamination tests
  cover altered stub, nonempty export, extra export, stale/missing/nonempty dist,
  untracked canary source, untracked/modified working-tree source, production factory
  export and nonempty loaded registry.
- Official Docker image builds (`docker build -f Dockerfile .`) use `bun run build:docker`:
  the build stage has no `git` and `.dockerignore` excludes `.git`, so the explicit
  `--docker-build-context` mode runs the same exact source/dist SHA-256 checks, loaded
  export/registry assertions and fails closed on any stray `sealed-enrollment*` entry in the
  copied context (excluding `node_modules`/`.git`). It refuses `.git` metadata or any path
  inside a git working tree, so normal local/CI `bun run build`, `bun run check:sealed-enrollment`,
  `bun run lint:ci` and `bun run test:ci` keep the strict git working-tree gate; the `test`
  CI job runs that strict gate and a dedicated `dockerfile-build` job runs stock
  `docker build -f Dockerfile .` plus container smoke. Tradeoff: the Docker context cannot
  prove full working-tree cleanliness for paths excluded by `.dockerignore` (tests/docs or
  untracked ignored files); CI's strict checkout gate covers that before images publish.
- The registry loader (`src/player-management/evidence/sealed-enrollment.ts`) validates and
  deep-freezes only this generated module's records, mints opaque handles and capture
  tokens bound to private WeakMaps owned by that single registry instance (no module-global
  handle lookup), resolves handles/captures only by exact object identity in the same
  registry, drops invalid/ambiguous duplicates, and keeps per-enrollment clock
  high-water/fault latching in memory. Capture validation and admission are bound to the
  application registry that minted the capture; copied captures, foreign-registry
  captures and fabricated handles fail closed. Production exports no registry factory
  under any name; the test-only registry helper lives in
  `test/support/enrollment-registry-fixture.ts` (outside the production build), reloads the
  loader in isolation with a mocked generated input module and uses the test-mode-only
  shared per-registry state lookup. The seal gate asserts the loaded production module's
  exact closed export surface, rejects any factory-like/unexpected export and proves the
  loaded registry remains empty with zero handles. Environment, database, Docker labels,
  mounts, workspace files and request input never populate or widen the registry.
- Reviewed canary overlay procedure (second clean export only, never normal CI):
  1. Review and sanitize one `sealed-enrollment.v1` JSON input containing only the closed
     non-secret fields (including `portableProfile` and precomputed
     `startupEnvelopeDigest`); never include RCON passwords, raw env, tokens or paths.
     Store it outside the repository/context.
  2. Run `bun scripts/generate-sealed-enrollment.mjs --input /abs/path/input.json`. The
     generator refuses CI (`CI` normalized true/1, case-insensitive), refuses inputs inside
     the repository/context using lexical + realpath parent/segment containment (including
     in-repo names starting with `..` and symlinks), validates the exact schema/window/
     profile digest/operations/secret-key exclusions, writes only the single tracked module
     in this clean export, and prints `inputSha256`, `moduleSha256` and the expected dist
     module path. Review both hashes and the emitted module; record them with
     reviewer/operator, source SHA, schema/generator version, run/enrollment/profile/evidence
     revisions and final immutable image digest in the restricted release record.
  3. Build that private export and record the final image digest; operators compare the
     embedded module/image hashes before boot. Do not upload canary intermediates to normal
     CI/cache/registry.
- Normal releases/builds run `bun run check:sealed-enrollment` (build hook uses
  `--require-dist`) and must show the recorded empty frozen source/dist hashes and empty
  loaded registry; contamination tests (untracked/stale generated source, dist, workspace
  files, altered stub, nonempty/extra export, env-looking variables) prove nothing enters
  a normal export and flag-on requests remain `unsupported` with zero inspect/exec.
- Review record: restricted release evidence records reviewer/operator, git source SHA,
  schema/generator version, the recorded normal source/dist SHA-256 values and gate output
  proving the loaded exports are exactly the two expected empty/frozen exports and the
  loaded registry is empty, plus the final immutable image digest. A private canary record
  additionally records the reviewed input hash, generated module hash,
  run/enrollment/profile/evidence revisions and window, and image digest; operators compare
  the embedded module/image hashes before boot.

## Startup-envelope commitment

`src/player-management/evidence/startup-envelope.ts` implements
`minepanel.player-read-startup.v1`: fixed-order run context plus the complete Docker
envelope (entrypoint/cmd, working directory, user/tty/stdin, exact managed labels,
binds/mounts, network/port mappings, resource limits, restart policy, log type,
privilege/capabilities/security options and the full HostConfig execution contract).
Raw labels must be exactly the 9 immutable pinned-image `org.opencontainers.image.*`
label key/values plus `minepanel.managed=true` and `minepanel.server-id`; missing, extra
or changed labels reject, and only the two managed labels enter the envelope projection.
Docker 29.9.3 / API 1.56 reports a writable bind from `HostConfig.Binds` with
`Mode: ""` and `RW: true`; the runtime target and startup envelope accept that observed
form and the explicit fixture `Mode: "rw"`, canonicalize both to `rw` in tuples/digests,
and reject read-only or other modes. `Config.Env` must satisfy the reviewed pinned-image
baseline plus managed-create allowlist above; each allowed env value is committed by
keyed HMAC.
The typed execution projection and HMAC commitment cover every observed Docker 29
HostConfig field: exact allowlist of the real inspected baseline with `Runtime` (`runc`),
`PidMode`/`IpcMode`/`UTSMode`/`UsernsMode`/`CgroupnsMode`/`CgroupParent`, `Init`,
`ReadonlyRootfs`, devices/device-requests/device-cgroup-rules, group-add/extra-hosts,
DNS/DNS-options/DNS-search, ulimits, sysctls, OOM settings, masked/readonly paths, tmpfs,
storage-opt, annotations, console size, all CPU/memory/block-I/O limit fields, shm size,
log-config options and restart retry count normalized or rejected as non-default; any
unexpected or missing HostConfig/Config field, unknown mount/volume/port shape or
exec-affecting override returns null instead of being ignored. Each allowed env value
(and any allowed secret-bearing field) is represented only by HMAC-SHA-256 under a
dedicated random 256-bit per-run key over the canonical JSON array of schema tag, domain,
run context, field/key and exact raw value; the projection is hashed with SHA-256.
Wrong/missing key, unexpected fields or allowlist violations return null. Raw env
values/RCON secrets are never returned, stored in enrollment/evidence, logged or emitted
in artifacts.

The commitment is live in the production boundary: `DockerPlayerReadProofSource` requires
the bootstrapped key and calls `DockerService.inspectPlayerReadRuntime`, which inspects the
managed container once, evaluates the B1 runtime tuple, strictly projects the player-only
startup envelope from the same raw inspect in memory (`projectStartupEnvelopeV1`),
recomputes the keyed HMAC/SHA-256 commitment and compares it to the sealed enrollment
digest. Changed env secret, changed envelope field, wrong key or run/context drift fails
closed before any ExecCreate/ExecStart; missing key or invalid projection fails unsupported.
The private canary supervisor supplies the key once via bounded non-TTY stdin at bootstrap
(`StdinStartupEnvelopeKeyProvider`, 64-hex key, size/time bounded, one-shot, discarded on
teardown/reject) with no echo/tracing/mount/env/DB/runtime override. Normal empty builds
never read the key input and never inspect Docker for proof (unsupported with zero
inspect/exec). A canary runtime bootstrap hook (`onApplicationBootstrap`) loads the key only
when a sealed enrollment is present; this is internal scaffolding pending B2.2 module wiring
and the real capture.

## Clock rule at synchronous edges

Capture samples trusted UTC wall epoch ms and the process monotonic clock once, freezes the
monotonic cut `captureMono + (expiresAt - captureWall)`, and tracks high-water samples per
enrollment in its registry. Every later synchronous check requires both current clocks to be
finite and strictly before their respective expiry cuts (`[approvedAt, expiresAt)` half-open);
equality denies. Observed expiry, clock regression, invalid samples or prior faults latch in
memory so rollback/re-capture cannot revive the enrollment. The same capture is validated at
initial proof, reservation/confirmation, immediately before `exec.start` via
`assertStartAllowed(reservation, credentialExpiry, sealedEnrollment)` and at the synchronous
release boundary; `assertStartAllowed` compares the exact stored capture identity and
validates registry membership plus clock/expiry synchronously with no await path. Errors
carry typed reasons and never enroll via caller, env or DB.

Release no longer returns a snapshot across an awaited service boundary:
`executePlayerRead` requires a trusted synchronous `release` sink (and refuses missing/invalid
sinks before work). Inside the held ticket it prepares and size-checks the exact allowlisted
JSON response body (≤4096 UTF-8 bytes, no internal `type`), performs the post-reply policy
and proof recheck, then in one synchronous stack immediately before invoking the sink
re-validates the same registry-bound capture (expiry/revision) against both trusted clocks.
Any expiry/clock fault at that boundary denies typed with zero sink output. The sink receives
only the frozen prepared response while the ticket is still held; B1 receipt settlement still
runs on success, sink failure, unknown hold and all denials. There is no public route or
controller in B2.1.

## Verification

Unit and PostgreSQL e2e tests cover golden v2 digest/drift/exclusions/default-vs-explicit/env
allowlist including one-field drift and missing/duplicate/case-alias rejection for every
pinned-image baseline env key, mixed/ambiguous/swapped/forged/foreign-registry/copied captures and fabricated
handles, expiry boundary cases (a)-(d) including zero ExecCreate/ExecStart before start,
withheld snapshot after start/reply and expiry exactly between the post-reply check and the
synchronous release sink, clock regression/invalid samples/latching, synchronous release
ordering and sink-failure/unknown-hold settlement, startup-envelope projection from a
full real Docker 29 inspect baseline (pinned image labels/env, observed empty bind Mode,
one-field drift for every runtime/namespace/device/network/exec/label/baseline-env
prerequisite), HMAC commitment determinism/secret/non-leakage,
one-shot bootstrap key
provider (empty build no read, TTY/missing/malformed/oversized/timeout rejection), the real
production boundary (DockerService + proof adapter + key provider) for correct/wrong/missing
key and changed secret/field/run with zero exec, normal-build empty/override/flag-on
unsupported/no-inspect/no-exec, exact seal-gate hash/loaded-value/working-tree contamination
tests with multiple factory-like export names and exact production export surface,
generator CI/containment tests, and existing B1 Phase 1/2 admission/lifecycle/
ownership true-boundary suites on PG16 and PG17.

## B2.1 closure record (2026-12-24)

- Real capture and review: the licensed Vanilla 1.21.1 producer matrix was captured on
  `rpi-torino` at verified code `2e00d01a6f3504de2fb4753bfcee6224ceac37ca`, with Argus
  independent final review and rerun PASS (0 blocking / 0 major / 0 minor; report
  `workspaces/argus/minepanel-item11-B2.1-final-review-20261224.md`). Matrix 4/4 rows,
  50/50 assertions, 36/36 exec captures accepted, 4/4 service lane complete, bounds 2/2
  (`bounds-128` accepted, `bounds-129` rejected), blockers `[]`.
- Promoted evidence: `APPROVED_CAPABILITY_EVIDENCE` in `999296103ca25bdd3b21fd412d9eacc5fdb8bed1` contains
  exactly four deeply frozen `ApprovedCapabilityRecord` objects for provider VANILLA,
  version `1.21.1`, level `PILOT_VERIFIED`, operations `roster.list` and `whitelist.list`,
  source `REAL_PRODUCER_FIXTURE`, exact per-profile proof fingerprints covering
  online/offline x whitelist disabled/enabled. No synthetic record was added, no
  operation was broadened, and `matchApprovedEvidence` recognizes exactly these reviewed
  profiles for the private seam. `CAPABILITY_REGISTRY` remains public
  provisional/synthetic; no capability becomes advertised/executable.
- Scope floor: flags remain off (`SERVER_PLAYER_MANAGEMENT_ENABLED=false`,
  `SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`), the normal tracked sealed-enrollment
  module remains empty/frozen with 0 handles and its recorded source/dist hashes unchanged,
  and no public route/controller/capability/Swagger/`/api/info` field, B2.2, write/journal,
  migration or flag enablement is included. Item 11 remains `IMPLEMENTED`, not publicly
  verified; B2.1 is merged into `master` at `1a9bdc8`, and the merge does not enable any
  public capability.
- Gates on `999296103ca25bdd3b21fd412d9eacc5fdb8bed1`: `bun run typecheck`,
  `bun run lint:ci` (including `check:sealed-enrollment`), `bun run build`,
  `bun run check:sealed-enrollment` and `bun run test:ci` (109 suites / 1,429 tests) passed;
  focused `player-management.e2e-spec.ts` + `player-management-read.e2e-spec.ts` passed on
  PG16 and PG17 (21/21 each).

### Accepted memory-limit operational caveat

`HostConfig.Memory=0` is the real observed value on `rpi-torino` because its kernel
cmdline contains `cgroup_disable=memory`; the requested 1024 MB limit was not applied.
The evidence records and bound digests keep the observed `0` truthfully, the seam accepts
the non-negative observed value without fabrication, and no boot/kernel change or fake
value was made. The owner accepted this as a documented operational caveat for this
flag-off B2.1 seam only: no 1024 MB limit is claimed or enforced. Any future enablement or
another host that requires memory-limit enforcement needs its own verified capture,
because the observed runtime/effective config participates in the enrollment/config
digests.

## Real capture seam verification (2026-12-24)

Code seam fixes committed at `798f12b2ccefcd60f1199f00bd9da0969bba0c8c` (merged
into `master` via `1a9bdc8`) were verified against the pinned image `itzg/minecraft-server:2026.8.2`
(`sha256:efa878...b31d2ce4`) on Docker 29.9.3 / API 1.56 (linux/arm64), Java
`jdk-25.0.4+7`, real headless PrismLauncher 12.0.0 Vanilla 1.21.1 client and
disposable PG16 authorities. Verified producer facts: `Mounts[0].Mode == ""` with
`RW == true` for the writable `/data` bind (canonicalized to `rw`, explicit `rw`
fixture form remains accepted); container labels are exactly the 9 immutable
`org.opencontainers.image.*` labels (`authors`, `created`, `description`, `licenses`,
`revision f61f7219...`, `source`, `title`, `url`, `version 2026.8.2`) plus
`minepanel.managed=true` and `minepanel.server-id`; flattened `Config.Env` is the 8
reviewed baseline keys (`GID=1000`, `JAVA_HOME=/opt/java/openjdk`,
`JAVA_VERSION=jdk-25.0.4+7`, `LANG=en_US.UTF-8`, `LANGUAGE=en_US:en`,
`LC_ALL=en_US.UTF-8`, `PATH=/opt/java/openjdk/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/bin`,
`UID=1000`) plus the managed-create keys. Non-TTY `rcon-cli` reply grammar v2 ends
with one LF and no ANSI wrapper; captured zero-name hex are roster
`5468657265206172652030206f662061206d6178206f6620323020706c6179657273206f6e6c696e653a200a`
and whitelist-empty
`546865726520617265206e6f2077686974656c697374656420706c61796572730a`.

Matrix outcome (`workspaces/hephaestus/b2.1-real-capture-20261224-fixed/`):
`online-wloff`, `online-wlon`, `offline-wloff`, `offline-wlon` all native PASS
(50/50 assertions, 4/4 real join events, 2/2 native whitelist refusals), shipped
parser accepted 4/4 rows, `runtimeConfigDigest` and `startupEnvelopeDigest` computed
for every row, and the shipped service lane completed 4/4 with a real per-row
private canary enrollment (each canary overlay built outside the repo from a
reviewed candidate input; 4 candidate inputs and `ApprovedCapabilityRecord` data in
`candidate-enrollment/` and `candidate-approved-capability.json`). The tracked
normal sealed-enrollment module remains empty/frozen (0 handles). The four reviewed
records were promoted into `APPROVED_CAPABILITY_EVIDENCE` in
`999296103ca25bdd3b21fd412d9eacc5fdb8bed1` (private seam only; public registry unchanged; flags off;
no public route/capability/B2.2). The `bounds-128`/`bounds-129` stopped-seeded rows were
then run and passed 2/2 (128 accepted, 129 rejected without prefix fallback); the
sanitized artifact copy now carries the updated 4-row `matrix-report.json` (bounds 2/2,
blockers `[]`, sole caveat `daemon_memory_limit_not_applied`), `provenance.json`, both
bounds evidence files and `run-bounds.log`/`run-final-matrix.log`. Argus's independent
rerun matched 4/4 matrix rows, 2/2 bounds, 50/50 assertions, 36/36 accepted exec captures
and 4/4 service lane; the memory caveat is accepted for flag-off B2.1 with the
future-enablement capture requirement recorded above.
