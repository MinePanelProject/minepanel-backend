# Player Management Item 11 B2.1 — producer evidence seam and sealed enrollment

Status: `IMPLEMENTED` (flag-off internal seam; no public route/controller, no capability,
no Swagger/`/api/info` field, no write/journal/migration). Default flags remain
`SERVER_PLAYER_MANAGEMENT_ENABLED=false` and `SERVER_PLAYER_MANAGEMENT_WRITES_ENABLED=false`.
`APPROVED_CAPABILITY_EVIDENCE` remains empty and the normal build embeds an empty frozen
sealed-enrollment input, so production reads remain unsupported with zero exec.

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
   conflicting values reject. Managed-create ENV validation uses the exact allowlist in
   `PLAYER_READ_ENV_ALLOWLIST_V2` (`EULA`, `ENABLE_RCON`, `TYPE`, `VERSION`, `MEMORY`
   required plus `ONLINE_MODE`; optional `MAX_PLAYERS`, `DIFFICULTY`, `MODE`,
   `VIEW_DISTANCE`, `ALLOW_FLIGHT`, `PVP`, `MOTD`, `SEED`), rejecting duplicates, case
   aliases, unreviewed overrides and value-rule violations without retaining raw values.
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
  frozen; `bun run check:sealed-enrollment` verifies the source module and, after a build,
  the compiled `dist/src/player-management/evidence/sealed-enrollment.generated.js` (hashes
  printed, no canary markers). Observed normal artifact hashes: source
  `c16300ce9d9e1e01b7f9ecf0a4fe28953fac8255f681a371023db338155e96ed`, dist
  `8b20b493c6d9736dfa6cbcf05331c864e62502478fe7b4d01f37756fcaedf67c`.
- The registry loader (`src/player-management/evidence/sealed-enrollment.ts`) validates and
  deep-freezes only this generated module's records, binds opaque handles in module-private
  WeakMaps, resolves handles only by identity, drops invalid/ambiguous duplicates, and keeps
  per-enrollment clock high-water/fault latching in memory. Environment, database, Docker
  labels, mounts, workspace files and request input never populate or widen it.
- Reviewed canary overlay procedure (second clean export only, never normal CI):
  1. Review and sanitize one `sealed-enrollment.v1` JSON input containing only the closed
     non-secret fields (including `portableProfile` and precomputed
     `startupEnvelopeDigest`); never include RCON passwords, raw env, tokens or paths.
     Store it outside the repository/context.
  2. Run `bun scripts/generate-sealed-enrollment.mjs --input /abs/path/input.json`. The
     generator refuses CI (`CI=true`), refuses inputs inside the repo/context, validates
     the exact schema/window/profile digest/operations/secret-key exclusions, writes only
     the single tracked module in this clean export, and prints `inputSha256`,
     `moduleSha256` and the expected dist module path. Review both hashes and the emitted
     module; record them with reviewer/operator, source SHA, schema/generator version,
     run/enrollment/profile/evidence revisions and final immutable image digest in the
     restricted release record.
  3. Build that private export and record the final image digest; operators compare the
     embedded module/image hashes before boot. Do not upload canary intermediates to normal
     CI/cache/registry.
- Normal releases/builds run `bun run check:sealed-enrollment` and must show the empty
  frozen source/dist hashes; contamination tests (untracked/stale generated source, dist,
  workspace files, altered stub, env-looking variables) prove nothing enters a normal
  export and flag-on requests remain `unsupported` with zero exec.

## Startup-envelope commitment

`src/player-management/evidence/startup-envelope.ts` implements
`minepanel.player-read-startup.v1`: fixed-order run context plus Docker envelope
(entrypoint/cmd, working directory, user/tty/stdin, exact managed labels, binds/mounts,
network/port mappings, resource limits, restart policy, log type, privilege/capabilities/
security options and exact env key set). Each allowed env value (and any allowed
secret-bearing field) is represented only by HMAC-SHA-256 under a dedicated random 256-bit
per-run key over the canonical JSON array of schema tag, domain, run context, field/key and
exact raw value; the projection is hashed with SHA-256. Wrong/missing key, unexpected
fields or allowlist violations return null. Raw env values/RCON secrets are never returned,
stored in enrollment/evidence, logged or emitted in artifacts; the normal empty build never
reads the key. The canary supervisor supplies the key once via bounded non-TTY stdin at
bootstrap with no echo or mount (outside this increment's runtime wiring; no key path is
enabled in normal builds).

## Clock rule at synchronous edges

Capture samples trusted UTC wall epoch ms and the process monotonic clock once, freezes the
monotonic cut `captureMono + (expiresAt - captureWall)`, and tracks high-water samples per
enrollment in its registry. Every later synchronous check requires both current clocks to be
finite and strictly before their respective expiry cuts (`[approvedAt, expiresAt)` half-open);
equality denies. Observed expiry, clock regression, invalid samples or prior faults latch in
memory so rollback/re-capture cannot revive the enrollment. The same capture is validated at
initial proof, reservation/confirmation, immediately before `exec.start` via
`assertStartAllowed(reservation, credentialExpiry, sealedEnrollment)` and before release;
`assertStartAllowed` compares the exact stored capture identity and validates clock/expiry
synchronously with no await path. Errors carry typed reasons and never enroll via caller,
env or DB.

## Verification

Unit and PostgreSQL e2e tests cover golden v2 digest/drift/exclusions/default-vs-explicit/env
allowlist, mixed/ambiguous/swapped/forged enrollment records, expiry boundary cases (a)-(d)
including zero ExecCreate/ExecStart before start and withheld snapshot after start/reply,
clock regression/invalid samples/latching, startup-envelope commitment determinism and
secret non-leakage, normal-build empty/override/flag-on unsupported/no-exec, and existing B1
Phase 1/2 admission/lifecycle/ownership true-boundary suites on PG16 and PG17.

## Real Vanilla 1.21.1 fixture blocker (2026-12-23)

No raw real-producer capture was promoted and no production enrollment/evidence record was
fabricated. `rpi-torino` has Docker 29.9.3 (aarch64), 7.6 GiB RAM and 174 GiB free space, but
the controlled capture matrix requires a licensed Java 1.21.1 client and a Microsoft account
for authenticated online-mode join/leave cases; neither the client nor account credentials
are available to this session (and credentials must never be automated or shared). Per the
adopted design, the affected online/offline profile rows remain pending rather than
substituted synthetically: `APPROVED_CAPABILITY_EVIDENCE` stays empty, the normal sealed
enrollment module stays empty/frozen, and no public route/capability is exposed. A later
reviewed capture with a scheduled trusted operator/account can populate evidence and emit a
private canary overlay using the procedure above.
