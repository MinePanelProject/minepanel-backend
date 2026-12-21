# Restore enable gate — final evidence (2026-12-21)

Branch `feat/restore-gate`, base `ec64ee3`, merged on `master` as `ab75b5e`; final
code HEAD `f940adb`. Flags stay off by default:

```text
SERVER_FILESYSTEM_ENABLED=false
SERVER_FILESYSTEM_RESTORE_ENABLED=false
```

Status: **CLOSED — flag-gated** after independent final review PASS. Final
`roadmap.json` marks item 6 `done:true`; flags stay off.

Real-Pi evidence below was produced on `rpi-torino` on 2026-12-21 UTC with a
disposable PostgreSQL 16 and the pinned game image. The final happy path,
crash/restart and failed-proof rollback runs used helper
`ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a` built from
the helper tree later rebased as `86c7142`; final TypeScript HEAD is `f940adb`.
Pre-rebase branch SHAs are noted in the commit table.

## Environment and exact pins

- `/srv/minepanel-quota` loop ext4 with `prjquota`, project `#42`; quota raised
  for the run and restored afterwards.
- Helper image used by the final chain:
  `minepanel-fs-helper@sha256:ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a`
  (earlier diagnostics builds `adb1d35f…`, `f3099c39…`).
- Pinned game image:
  `itzg/minecraft-server:2026.8.2@sha256:efa878ddb49cf5251b2e5f2ad71b08fd2f7236c1f7907433f6697258b31d2ce4`
  (VANILLA 1.21.1).
- Disposable Postgres on `127.0.0.1:15437`, database `minepanel`; harness
  `/home/okazakee/restore-full.mjs` on the Pi.

## Real-Pi chain

| Scenario | Result | Evidence |
|---|---|---|
| Happy path | `SUCCEEDED`/`BOOT_PROVED` | `host-verify code=0`; restore smoke passed with `bootProof=true` |
| Helper down create | `503 BackupHelperUnavailable` | `{"statusCode":503,"error":"BackupHelperUnavailable","message":"Backup helper unavailable","details":{},"requestId":"da8083e4-9ce7-4ec9-b7be-940c69a33d10"}` |
| Crash during `EXTRACTING` | `FAILED/FAILED/1/RESTORE_ABORTED` | original marker intact, workers=0 |
| Crash after exchange | `NEEDS_ROLLBACK` | inode swap and world hashes below |
| Failed host proof → rollback | `202`, `ROLLED_BACK` | exact live/candidate sizes and hashes below |
| Flag-off admission | authenticated `404`, unauth `401` | focused e2e matrix |

### Happy path

```text
RUNNING/EXTRACTING -> STAGED -> START_INTENT -> BOOT_PROVED -> SUCCEEDED
host-verify code=0
restore full smoke passed (... bootProof=true)
helper-down create 503
backup smoke passed (...)
```

### Helper-down create

```text
HTTP 503
{"statusCode":503,"error":"BackupHelperUnavailable","message":"Backup helper unavailable","details":{},"requestId":"da8083e4-9ce7-4ec9-b7be-940c69a33d10"}
```

### Crash during EXTRACTING

A backend restart during `EXTRACTING` used to leave the row stuck anonymous at
`RUNNING/EXTRACTING`. Reconciliation now fails closed.

```text
restore transition RUNNING/EXTRACTING/1/null
CRASH kill failed ... worker ... no such container
CRASH backend restarted
restore transition FAILED/FAILED/1/RESTORE_ABORTED
CRASH EXTRACTING evidence
{"db":{"status":"FAILED","phase":"FAILED","attempts":1,"error_code":"RESTORE_ABORTED"},
 "marker":"restore-marker-original\n","workers":0}
crash EXTRACTING passed (FAILED/FAILED)
```

The live marker stayed unchanged, no worker remained, and no duplicate row was
created.

### Crash after exchange

The original `restore-marker.txt` assertion was a harness bug: the restore
payload is the `world/` tree; non-world files legitimately remain the pre-restore
live copy. The exchange itself is correct.

```text
journal: phase=EXCHANGED
 live_device=1792 live_inode=38
 candidate_device=1792 candidate_inode=239
after crash:
 live dir ino=239  candidate dir ino=38
 live world/level.dat     sha256 500c7488...  (staged original)
 candidate world/level.dat sha256 1a3f58d8... (old live, 14 bytes mutated)
 stage world/level.dat     sha256 500c7488...
 DB: NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/RESTORE_ABORTED, workers=0
```

### Failed host proof → rollback

Proof removed after the host verifier wrote it; backend never accepted it:

```text
RUNNING/EXTRACTING -> STAGED -> EXCHANGE_INTENT -> START_INTENT
BAD_PROOF removed <proofDir>/boot-<restoreId>-1.json
NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/Error (before P2.3)
workers=0
```

After P2.3 the persisted code is `RestoreStateUnavailableError`, not literal
`Error`. The earlier rollback `401` was a harness JWT expiry during the 10-minute
wait, not a product auth defect. With re-login:

```text
POST .../restores/3bf596c6-f709-4f66-9c56-cec92d37ab49/rollback -> 202
{"restoreId":"3bf596c6-f709-4f66-9c56-cec92d37ab49","status":"ROLLED_BACK"}

after:
DB ROLLED_BACK/ROLLED_BACK, error_code=null
live size=14   sha256 1a3f58d8...   (old live level)
candidate size=1503 sha256 0e836306... (restored tree)
workers=0
```

The rejected proof was never accepted or re-consumed; no duplicate row/worker.

## Final real-Docker rerun — chunk 1b (happy path, current HEAD)

Helper rebuilt from the helper tree later rebased as `86c7142`:

```text
minepanel-fs-helper@sha256:ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a
```

The run completed the full happy path:

```text
RUNNING/EXTRACTING -> STAGED -> START_INTENT -> BOOT_PROVED -> SUCCEEDED
START inspect running=false exited pid=0 (startup transient)
START inspect running=true pid=781205 startedAt=2026-12-21T21:30:19.204095298Z
host-verify code=0 out=/proof/boot-3c2ac675-a752-428d-86e2-b3e44e47e940-1.json
PROOF_SHA256 aed772b28960209ac0dfc23fbb0c7eb053219df4ab7a36be9dd3c3b7d297aa3a
restore full smoke passed (3c2ac675-a752-428d-86e2-b3e44e47e940, bootProof=true)
helper-down create 503 {"error":"BackupHelperUnavailable","requestId":"418ce8da-4732-40a2-bd17-9bab0a23d7c5"}
```

Proof content fields:

```text
version=1 deployment_id=restore-gate boot_id=665bd3f6-3b1c-4f93-a4ef-2f802b2dc3e8
restore_id=3c2ac675-a752-428d-86e2-b3e44e47e940
server_id=b7780ddf-be7e-4df3-b364-c8224d2633a3 attempt=1 pid=781205
started_at=2026-12-21T21:30:19.204095298Z pid_start_time=33454139
device=1792 inode=237 sentinel_inode=400 checked_at=1797888620
receipt_sha256=a7127620aaf5426d292976301dcf61829cabefdc624f096935bd91e026968598
```

Real container mounts captured by the watcher:

```text
worker (only two binds):
  /srv/.../backups/v1/<server>/<backup> -> /backups/v1/<server>/<backup>:ro
  /srv/.../stage/.../<server>/<restore> -> /restore-stage/<server>/<restore>:rw
  no stage-root bind
agent (prepare, exchange, inspect, cleanup-sentinel):
  /data:rw
  journal -> /journal:rw
  exact stage slot -> /stage:ro
```

Two P1.2-blocking open paths were found and fixed before this run:
`inspect_stage` no longer requires the container stage root and slot to share a
device when only the exact slot is mounted; `extract_pair` opens the backup pair
as the final mount and archive/manifest beneath it with `NO_XDEV`. The stage
slot write open also uses the final-mount exception.

The earlier `adb1…` run reached `SUCCEEDED` but was excluded because its helper
predated the stage/pair fix commit; this `ed644…` run is on current HEAD and
includes the corrected harness marker assertion. No earlier-helper limitation
remains for the happy path.

## Final real-Docker failed host proof → rollback — current HEAD

Helper:
`minepanel-fs-helper@sha256:ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a`.

The proof was removed after `START_INTENT`; the backend never accepted it:

```text
START inspect running=true pid=809886 startedAt=2026-12-21T21:57:26.08976086Z
BAD_PROOF removed .../proof/boot-89ba9a5b-1f88-4a20-9193-b3db1d0aaa4c-1.json
NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/RestoreStateUnavailableError
workers=0
liveSize=1500 liveHash=8e8f6c43ce7e299fc10b480bf05bb0890046f38e147c17d22f1125f47fcaaaa5
```

No `BOOT_PROVED`/`SUCCEEDED`. Rollback (harness re-authenticated) returned 202:

```text
POST rollback -> 202 {"restoreId":"89ba9a5b-1f88-4a20-9193-b3db1d0aaa4c","status":"ROLLED_BACK"}

after:
DB ROLLED_BACK/ROLLED_BACK, error_code=null
live size=14   hash=1a3f58d83195af958cf13016cc9b516cc2a6ee5ed2cfdc442ddd3828aa7e4979
candidate size=1498 hash=add8403cf1fb7d07ba74fa0161ad1cca894d9d88bf2ec77ff875904bd8649090
workers=0
```

The old live tree is back in live (14-byte mutated level); the restored tree is
in candidate. The proof was never accepted/re-consumed; no duplicate worker or
row.

## Final real-Docker restart at EXCHANGE_INTENT — current HEAD

Helper:
`minepanel-fs-helper@sha256:ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a`.

The restore reached `RUNNING/EXCHANGE_INTENT/1`; the backend was stopped and
restarted there. The journal had already moved to `EXCHANGED`:

```text
journal: phase=EXCHANGED attempt=1
live_device=1792 live_inode=38  candidate_device=1792 candidate_inode=237
live_sentinel=.minepanel-restore-sentinel-304ae7a5-...
candidate_sentinel=.minepanel-restore-sentinel-e59c8519-...
```

Startup orientation therefore selected `NEEDS_ROLLBACK`:

```text
NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/RESTORE_ABORTED
workers=0
live ino=237  candidate ino=38     (exact swap)
live world sha256 c6484b54d4e58682164c2c79359ca3b8468cecacc99dd4e03411df88966746f9
candidate world sha256 1a3f58d83195af958cf13016cc9b516cc2a6ee5ed2cfdc442ddd3828aa7e4979
stage world sha256 c6484b54...
crash EXCHANGE_INTENT passed (NEEDS_ROLLBACK/NEEDS_ROLLBACK)
```

No `SUCCEEDED`; no worker or duplicate row; the original tree is recoverable in
candidate and live is the swapped-in staged world.

The `PREPARED` orientation is covered by the focused startup-reconciliation test
(`EXCHANGE_INTENT` + `PREPARED` receipt → `FAILED`), not by a second real run.
Startup orientation inspects outside any DB transaction, then applies a short
CAS on phase/status/attempts; duplicate read-only inspect across instances is
accepted and documented.

## Final real-Docker crash after exchange — current HEAD

Helper:
`minepanel-fs-helper@sha256:ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a`.

The restore reached `START_INTENT`; the backend was stopped and restarted there.
The startup journal was `EXCHANGED`:

```text
journal: phase=EXCHANGED attempt=1
live_device=1792 live_inode=39  candidate_device=1792 candidate_inode=234
live_sentinel=.minepanel-restore-sentinel-adb1ec39-... 
candidate_sentinel=.minepanel-restore-sentinel-5d19f3c5-...
```

After restart:

```text
DB NEEDS_ROLLBACK/NEEDS_ROLLBACK/1/RESTORE_ABORTED
workers=0
live dir ino=234  candidate dir ino=39       (exact swap)
live world/level.dat     sha256 7a1257af6194afcb3eb43dd12d1fad4de6107c9b266a06d35585474896c57991
candidate world/level.dat sha256 1a3f58d83195af958cf13016cc9b516cc2a6ee5ed2cfdc442ddd3828aa7e4979
stage world/level.dat     sha256 7a1257af6194afcb3eb43dd12d1fad4de6107c9b266a06d35585474896c57991
```

The live tree is the restored staged world, the candidate holds the exact old
live tree (mutated level), the journal says `EXCHANGED`, and the row did not
reach `SUCCEEDED`. No worker remained and no duplicate row was observed.
`crash AFTER_EXCHANGE passed (NEEDS_ROLLBACK/NEEDS_ROLLBACK)`.

## Final real-Docker crash during EXTRACTING — current HEAD

Helper:
`minepanel-fs-helper@sha256:ed6448542826b8b87d64d6f34b201b501ddc0ee32434b45145b90af76ffb162a`.

The restore entered `RUNNING/EXTRACTING`. The harness attempted to kill the
worker, but it had already exited/removed (`no such container`); it then stopped
and restarted the backend at `EXTRACTING`. On restart the row was reconciled:

```text
FAILED/FAILED/1/RESTORE_ABORTED
workers=0
live marker=restore-marker-mutated (unchanged pre-crash live copy)
candidate entries=[]  stage entries=[]  journal=MISSING
crash EXTRACTING passed (FAILED/FAILED)
```

The live server tree was unchanged, no worker remained and no duplicate restore
row was observed. Journal missing is expected before exchange; FAILED/ABORTED is
the designed pre-exchange outcome.

## Test counts (final docs state)

Full unit suite: **87 suites / 1,099 tests PASS** (`bun run test:ci`).
Focused restore specs incl. readiness: **21/21 PASS**. E2E:
`backups.e2e-spec.ts` **17 tests PASS** using the PG16 `TEST_DATABASE_URL`
command with `--runInBand --testTimeout=60000 --forceExit`. Rust helper:
**84 tests PASS** (`cargo test`), fmt/clippy clean.

StartedAt producer invariant: `inspectRestoreContainer` and `inspectContainer`
both copy Docker `State.StartedAt` unchanged; `FS_HOST_VERIFY_STARTED_AT` carries
the same string into the helper, which writes it into `started_at` unchanged.
A fixed fixture asserts byte equality in `docker.service.spec.ts` and
`hostverify.rs`; the final real-Docker run used the same `ed644…` helper.

## Re-review P2.1/P2.2 — startup receipt and ownership

`startupExchangeOutcome` now validates the inspect receipt through
`assertAgentReceipt(receipt,'inspect',['EXCHANGED','PREPARED'],row)` before
mapping; malformed/truncated/invalid receipts become `AMBIGUOUS`, never an
assumed orientation. The inspect agent runs **outside any DB transaction**; the
result is applied in a short transaction with `SELECT ... FOR UPDATE` and CAS on
phase/status/attempts. Duplicate read-only inspect across startup instances is
accepted; only one CAS can win.

Focused tests cover malformed receipt → `AMBIGUOUS`, inspect with no open
transaction, and a bumped-attempt row → no update/audit. Full unit remains
87 suites / 1,099 tests; typecheck/lint/build pass.

## Argus fixes on the branch

| Commit | Change |
|---|---|
| `feacfd0` | P1.1 startup reconciliation by orientation under row lock, DB clock, audit/event (pre-rebase `42fed6b`) |
| `f8d7b3e` | P1.2 exact per-restore stage binds; final-mount-only confinement; NO_XDEV retained (pre-rebase `e2e2a14`) |
| `a6d496e` | P1.3 route guard returns uniform 404 before DTO/param validation (pre-rebase `b77cfc8`) |
| `3783014` | P1.4 restore idempotency replay e2e (pre-rebase `fa8491f`) |
| `6e7bd77` | P2.3/P2.4 typed error names/codes and redacted readiness logs (pre-rebase `d934116`) |
| `a0cebf7` | P2.1 authoritative StartedAt polling and nanosecond canonical comparison (pre-rebase `44efa19`) |
| `86c7142` | exact stage slot + final backup mount helper fixes (pre-rebase `8a02613`) |
| `f940adb` | startup inspect outside transaction; short CAS (pre-rebase `184478a`) |
| `fae62a6` | current-head EXTRACTING crash evidence |
| `1993aaa` | current-head post-exchange crash evidence |
| `ae03a81` | current-head EXCHANGE_INTENT restart evidence |
| `3b8e685` | current-head failed-proof rollback evidence |

Supporting gate commits: `4dedefa` (post-exchange evidence correction), `9419ff4`,
`9cfa8e4`, `a552afb`, `319661f`, `f168197`, `2377beb`, `df8111a`, `31ecb30`,
`e5e05f7`, `7c158b5`.

## Coverage table

| Row | Evidence | State |
|---|---|---|
| Exchange failure | unit `classifies an exchange failure as EXCHANGE_INTENT` | covered |
| Boot / host-proof timeout | unit classification + readiness specs | covered |
| Missing/invalid archive | e2e `BackupArtifactUnavailable` 409 | covered |
| Quota/preflight | `restore-host-proof.spec.ts`; real-Pi 422 evidence | covered |
| Version mismatch | e2e `RestoreUnsupportedProfile` 409 | covered |
| Concurrent restore/start | e2e lifecycle fence + serialization | covered |
| Cross-server IDOR | e2e other-server backup -> 404 | covered |
| Failed proof -> rollback | real-Pi `NEEDS_ROLLBACK` -> 202 `ROLLED_BACK` | covered |
| Worker crash pre/post exchange | real-Pi restart evidence | covered |
| Flag off admission/status/rollback | e2e 401/404/200/404/409 | covered |
| Restore idempotency replay | e2e same key replay, different-backup 409, concurrent one row, cross-server independent | covered |
| Stale/expired proof | host-proof unit validation | covered |

No row is marked covered without a test or real-run reference.

## Flag-off contract

With both flags off:

```text
POST restore (unauthenticated) -> 401 (global JWT guard)
POST restore (ADMIN)           -> 404
GET  restore status            -> 200
GET  unknown restore status    -> 404
POST rollback (PENDING)        -> 409
```

The flag guard runs before DTO/param validation; malformed, missing-key, hidden,
unknown and non-ADMIN authenticated requests all return the same 404 and create
no row/worker/lease. Status and safe rollback remain reachable.

## Residual limitations

- **Multi-instance startup is not owner-approved.** Startup orientation runs
  read-only inspect outside any DB transaction, then applies a short CAS on
  phase/status/attempts; duplicate inspect across instances is possible and
  accepted. It is not a full owner/lease protocol and is not approved for
  multi-instance activation. Single-backend remains the recommended pilot;
  multi-instance requires explicit owner sign-off.
- **422 proof/quota mapping is intentional but coarse.** Admission maps every
  `loadHostProof` failure (missing, unreadable, stale, mismatched) to
  `RestoreInsufficientResourcesError`/422, matching `docs/backups.md`; operators
  cannot distinguish quota from proof absence/IO. A typed split would be an API
  change, not part of this gate.
- **Proof trust boundary is filesystem-based.** The proof is a `0644` JSON in
  the host proof directory, trusted by the backend; checks bind restore/server/
  attempt/pid/start-time/device/inode/sentinel/receipt, but there is no
  cryptographic signature. The directory must remain root/backend-controlled.
- **`error_code` still has a fallback.** Known custom errors persist stable
  names; a genuinely unnamed `Error` persists `RESTORE_EXECUTION_FAILED`.
- **Real-Docker chain is green on the current helper; flag still off.** Happy
  path, EXTRACTING crash, post-exchange/EXCHANGE_INTENT restart, failed-proof
  rollback and flag-off e2e are covered; enablement still requires owner
  decisions.
- **No enablement.** Passing this gate is not permission to turn either flag on;
  owner decisions remain.

## Final state

- Flag off; merged on `master` as `ab75b5e`; CI `50914731959` green.
- Item 6: `CLOSED` flag-gated after independent final review PASS.
- `roadmap.json` item 6 `done:true`; Phase 3 6/15.
