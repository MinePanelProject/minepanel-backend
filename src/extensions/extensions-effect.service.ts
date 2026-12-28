/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import { ExtensionDomainError } from './extensions.errors';
import { evaluateExtensionResourceBudget } from './extensions.resources';
import { type ExtensionAuthorizedCaller, ExtensionsService } from './extensions.service';
import type { ExtensionCatalogRelease } from './extensions-control';
import type {
  ExtensionCustodyFingerprint,
  ExtensionCustodyRefusal,
  ExtensionCustodyResult,
} from './extensions-custody';
import { parseExtensionCustodyRoot } from './extensions-custody';
import { ExtensionsCustodyService } from './extensions-custody.service';
import {
  dispatchRefusalForTransition,
  dispatchRefusalReason,
  type ExtensionDispatchRefusal,
  type ExtensionEffectInspectionProof,
} from './extensions-dispatch';
import {
  type ExtensionInspectorReceipt,
  type ExtensionInspectorRefusal,
  type ExtensionInspectorTarget,
  extensionInspectorReceiptSha256,
  extensionInspectorSlotPath,
  SERVER_EXTENSIONS_STATE_DIR_ENV,
} from './extensions-inspector';
import { ExtensionsInspectorService } from './extensions-inspector.service';
import type {
  ExtensionOperationReason,
  ExtensionOperationState,
} from './extensions-operation-state';
import {
  extensionLiveLeaf,
  extensionPrestartLoaderDir,
  parseExtensionPrestartBindSource,
} from './extensions-prestart';
import { ExtensionsPrestartService } from './extensions-prestart.service';
import { ExtensionsStorageProbeService } from './extensions-storage-probe.service';
import {
  EXTENSION_ACTIONS,
  type ExtensionAction,
  type ExtensionSlotSnapshot,
  type ExtensionTransitionInput,
  evaluateExtensionTransition,
} from './extensions-transitions';
import {
  type ExtensionLiveBoundaryExpectation,
  ExtensionsWorkerService,
  type ExtensionWorkerLease,
} from './extensions-worker.service';

interface MutableEffectTransitionInput {
  readonly action: ExtensionTransitionInput['action'];
  readonly serverId: string;
  readonly profile: ExtensionTransitionInput['profile'];
  readonly packageId: string;
  readonly items: ExtensionTransitionInput['items'];
  readonly approvedReleases: ExtensionTransitionInput['approvedReleases'];
  releaseId?: string;
  backupId?: string;
  backupReceiptSha256?: string;
}

/**
 * Where the effect pass stopped. `claim`, `recheck`, `quota`, `stage`,
 * `intent` and `effect_start` are pre-effect; `effect` and `verify` are post
 * `RUNNING`; `settle` is the terminal CAS.
 */
export type ExtensionEffectStage =
  | 'claim'
  | 'recheck'
  | 'quota'
  | 'stage'
  | 'inspect'
  | 'intent'
  | 'effect_start'
  | 'boundary'
  | 'effect'
  | 'verify'
  | 'settle';

export type ExtensionEffectResult =
  | {
      readonly ok: true;
      readonly operationId: string;
      readonly state: 'SUCCEEDED';
      readonly revision: string;
      readonly entries: number;
    }
  | {
      readonly ok: false;
      readonly operationId: string;
      readonly stage: ExtensionEffectStage;
      readonly refusal: string;
      /** Operation state after settlement, when one was reached. */
      readonly state: ExtensionOperationState | null;
    };

interface EffectOperationRow extends Record<string, unknown> {
  readonly action: string;
  readonly packageId: string | null;
  readonly releaseId: string | null;
  readonly backupId: string | null;
  readonly d8ReceiptSha256: string | null;
  readonly d8ReceiptJson: string | null;
}

interface EffectCounterRow extends Record<string, unknown> {
  readonly enrolledServers: number;
  readonly activeWorkers: number;
}

/** Custody refusals that prove the live tree was not mutated. */
const PROVED_NO_CHANGE_EFFECT_REFUSALS = [
  'WRITES_DISABLED',
  'INVALID_REQUEST',
  'OPERATION_NOT_FOUND',
  'OPERATION_STALE',
  'HOST_CUSTODY',
  'AUTHORITY_LOST',
  'APPROVAL_REQUIRED',
  'CATALOG_STALE',
  'CATALOG_UNAVAILABLE',
  'CUSTODY_DIRS_UNAVAILABLE',
  'DB_UNAVAILABLE',
  'HELPER_UNAVAILABLE',
  'CONTAINER_CREATE_FAILED',
  'DIGEST_MISMATCH',
  'CUSTODY_UNSAFE',
  'SLOT_EXISTS',
  'SLOT_MISSING',
  'JOURNAL_REFUSED',
  'LIVE_TREE_REFUSED',
  'INSUFFICIENT_RESOURCES',
  'CUSTODY_IO_FAILED',
  'HOST_DRAIN',
  'LEASE_EXPIRED',
  'TARGET_CHANGED',
  'TARGET_BUSY',
  'WORKER_LANE',
  'PROBE_UNAVAILABLE',
  'BACKUP_REQUIRED',
  'PRE_START_IDENTITY_MISMATCH',
] as const;

/** Custody refusals whose outcome cannot be proved (helper ran or may have). */
const UNCERTAIN_EFFECT_REFUSALS = [
  'CONTAINER_FAILED',
  'CONTAINER_TIMEOUT',
  'CONTAINER_IDENTITY_MISMATCH',
  'RECEIPT_INVALID',
  'RECEIPT_MISMATCH',
  'EFFECT_UNCERTAIN',
] as const;

const isProvedNoChangeEffectRefusal = (refusal: ExtensionCustodyRefusal): boolean =>
  PROVED_NO_CHANGE_EFFECT_REFUSALS.some((candidate) => candidate === refusal);

const isUncertainEffectRefusal = (refusal: ExtensionCustodyRefusal): boolean =>
  UNCERTAIN_EFFECT_REFUSALS.some((candidate) => candidate === refusal);

/**
 * Gate B worker effect dispatch (flag-off, service level; design §3).
 *
 * One call executes one admitted operation end to end:
 * claim -> dispatch recheck -> effect-time quota budget -> STAGED + custody
 * stage -> PUBLISH_INTENT + journal intent -> fresh live refresh-row/custody/
 * approval recheck -> RUNNING with the 250 ms freshness boundary -> helper
 * `custody publish` -> post-effect prestart rehash of the live tree ->
 * terminal SUCCEEDED + inventory projection + audit/event in one transaction.
 *
 * Every refusal proves or fences the exact scope: pre-effect refusals settle
 * FAILED with a stable reason and zero filesystem effect; uncertain helper
 * outcomes and failed post-effect verification fence AMBIGUOUS with no
 * projection. There is no retry of an effect and no bypass of the prestart
 * verifier for Docker start. Unreachable while the boot flags are off.
 */
@Injectable()
export class ExtensionsEffectService {
  private readonly logger = new Logger('ExtensionsEffect');
  private readonly boot: ExtensionsBootSnapshot;

  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly worker: ExtensionsWorkerService,
    private readonly extensions: ExtensionsService,
    private readonly custody: ExtensionsCustodyService,
    private readonly inspector: ExtensionsInspectorService,
    private readonly prestart: ExtensionsPrestartService,
    private readonly storageProbe: ExtensionsStorageProbeService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
  }

  async executeOperation(operationId: string): Promise<ExtensionEffectResult> {
    const fail = (
      stage: ExtensionEffectStage,
      refusal: string,
      state: ExtensionOperationState | null,
    ): ExtensionEffectResult => ({ ok: false, operationId, stage, refusal, state });
    if (!this.boot.writesEnabled) return fail('claim', 'WRITES_DISABLED', null);

    const claimed = await this.worker.claim(operationId);
    if (!claimed.ok) return fail('claim', claimed.refusal, null);
    const lease = claimed.lease;

    // 1) Dispatch-time recheck (design §2.1/§3), before any stage mutation.
    const first = await this.worker.recheckDispatch(lease);
    if (!first.ok) {
      const settled = await this.settlePreEffect(lease, first.refusal);
      return fail('recheck', first.refusal, settled);
    }

    // 2) Effect-time context and budget (design §4 ceilings).
    let caller: ExtensionAuthorizedCaller;
    let context: Awaited<ReturnType<ExtensionsService['resolveMutationContext']>>;
    try {
      caller = await this.extensions.authorizeAdminCaller(lease.serverId, lease.actorId);
      if (caller.status !== 'STOPPED') {
        const settled = await this.settlePreEffect(lease, 'TARGET_BUSY');
        return fail('recheck', 'TARGET_BUSY', settled);
      }
      context = await this.extensions.resolveMutationContext(lease.serverId, caller);
    } catch (error) {
      const refusal = this.contextRefusal(error);
      const settled = await this.settlePreEffect(lease, refusal);
      return fail('recheck', refusal, settled);
    }

    const operation = await this.readOperation(operationId);
    if (operation === null) {
      const settled = await this.settlePreEffect(lease, 'TARGET_CHANGED');
      return fail('recheck', 'TARGET_CHANGED', settled);
    }
    if (
      !EXTENSION_ACTIONS.some((candidate) => candidate === operation.action) ||
      operation.packageId === null
    ) {
      const settled = await this.settlePreEffect(lease, 'TARGET_CHANGED');
      return fail('recheck', 'TARGET_CHANGED', settled);
    }
    // SAFETY: the membership guard above constrains the persisted action
    // column to the schema CHECK's six canonical actions.
    const action = operation.action as ExtensionAction;
    const transitionInput: MutableEffectTransitionInput = {
      action,
      serverId: lease.serverId,
      profile: context.profile,
      packageId: operation.packageId,
      items: context.items,
      approvedReleases: context.catalogReleases,
    };
    if (operation.releaseId !== null) transitionInput.releaseId = operation.releaseId;
    if (operation.backupId !== null) transitionInput.backupId = operation.backupId;
    if (operation.d8ReceiptSha256 !== null && action !== 'rollback') {
      transitionInput.backupReceiptSha256 = operation.d8ReceiptSha256;
    }
    const transition = evaluateExtensionTransition(transitionInput);
    if (!transition.ok) {
      const refusal = dispatchRefusalForTransition(transition.reasons);
      const settled = await this.settlePreEffect(lease, refusal);
      return fail('recheck', refusal, settled);
    }
    const nextSlot = transition.nextSlot;
    const nextItems = applySlotSnapshot(context.items, nextSlot);
    const nextRelease = this.findRelease(
      context.catalogReleases,
      nextSlot.packageId,
      nextSlot.releaseId,
    );
    if (nextRelease === undefined) {
      const settled = await this.settlePreEffect(lease, 'APPROVAL_REQUIRED');
      return fail('recheck', 'APPROVAL_REQUIRED', settled);
    }
    const currentSlot = context.items.find((item) => item.packageId === nextSlot.packageId);
    const previous = this.previousFingerprint(currentSlot, context.catalogReleases);
    if (previous === 'unapproved') {
      const settled = await this.settlePreEffect(lease, 'APPROVAL_REQUIRED');
      return fail('recheck', 'APPROVAL_REQUIRED', settled);
    }
    const expected = expectedEnabledItems(
      nextItems,
      context.catalogReleases,
      nextSlot.packageId,
      nextRelease,
    );
    if (expected === null) {
      const settled = await this.settlePreEffect(lease, 'APPROVAL_REQUIRED');
      return fail('recheck', 'APPROVAL_REQUIRED', settled);
    }
    if (nextSlot.predecessorReleaseId !== null && nextSlot.predecessorReceiptSha256 === null) {
      const settled = await this.settlePreEffect(lease, 'BACKUP_REQUIRED');
      return fail('recheck', 'BACKUP_REQUIRED', settled);
    }

    const budget = await this.checkQuotaBudget(
      lease,
      nextItems,
      nextRelease.bytes,
      context.provider,
    );
    if (budget !== null) {
      const settled = await this.failPreEffectLease(lease, budget);
      return fail('quota', budget, settled);
    }

    // 3) STAGED + host custody staging. Install/update intake the approved
    //    inbox bytes into the sealed store; rollback verifies the already
    //    sealed checkpoint leaf (no inbox source needed) and journals the
    //    staged phase; enable/disable/remove only journal the existing slot.
    const staged = await this.worker.advance(lease, 'STAGED');
    if (!staged.ok) {
      return fail('stage', staged.refusal, await this.readState(operationId));
    }
    const stagedLease = staged.nextLease;
    const stageCustody = await this.stageHostCustody({
      operationId,
      action,
      releaseId: nextSlot.releaseId,
      lease: stagedLease,
      expected: {
        catalogSha256: context.catalogSha256,
        inventoryRevision: context.inventoryRevision,
      },
    });
    if (!stageCustody.ok) {
      const reason = custodyFailureReason(stageCustody.refusal);
      const settled = await this.failPreEffectLease(stagedLease, reason);
      return fail('stage', stageCustody.refusal, settled);
    }

    // 3b) Mandatory networkless inspector gate on the verified sealed bytes.
    //     Every path that publishes (install, update, rollback of a stored
    //     leaf, enable, and the quarantine-only disable/remove) must pass
    //     here between custody intake and any durable intent/publication; a
    //     refusal settles FAILED pre-effect with zero helper publish,
    //     live-tree change or inventory projection.
    const inspected = await this.runInspectorGate({
      operationId,
      serverId: lease.serverId,
      packageId: nextSlot.packageId,
      release: nextRelease,
    });
    if (!inspected.ok) {
      const settled =
        inspected.reason === null
          ? await this.readState(operationId)
          : await this.failPreEffectLease(stagedLease, inspected.reason);
      return fail('inspect', inspected.refusal, settled);
    }

    // 4) Durable PUBLISH_INTENT (audited intent before any effect) + journal.
    const intent = await this.worker.advance(stagedLease, 'PUBLISH_INTENT');
    if (!intent.ok) {
      return fail('intent', intent.refusal, await this.readState(operationId));
    }
    const intentLease = intent.nextLease;
    const intentJournal = await this.custody.run({
      operationId,
      verb: 'journal',
      phase: 'PUBLISH_INTENT',
      releaseId: nextSlot.releaseId,
      gate: this.liveGate(intentLease, {
        catalogSha256: context.catalogSha256,
        inventoryRevision: context.inventoryRevision,
      }),
    });
    if (!intentJournal.ok) {
      const reason = custodyFailureReason(intentJournal.refusal);
      const settled = await this.failPreEffectLease(intentLease, reason);
      return fail('intent', intentJournal.refusal, settled);
    }

    // 5) Live refresh-row recheck and 250 ms freshness at the real effect
    //    start: the recheck runs after the durable intent, and the RUNNING
    //    transition immediately re-validates the evidence age against `now`.
    const effectStart = await this.worker.recheckDispatch(intentLease);
    if (!effectStart.ok) {
      const reason = dispatchRefusalReason(effectStart.refusal);
      if (reason === null) {
        return fail('effect_start', effectStart.refusal, await this.readState(operationId));
      }
      const settled = await this.worker.refuseEffect(intentLease, reason);
      return fail(
        'effect_start',
        effectStart.refusal,
        settled.ok ? 'FAILED' : await this.readState(operationId),
      );
    }
    const running = await this.worker.advance(intentLease, 'RUNNING', effectStart.evidence);
    if (!running.ok) {
      const reason =
        running.refusal === 'CATALOG_STALE'
          ? 'CATALOG_STALE'
          : running.refusal === 'OPERATION_STALE' || running.refusal === 'LEASE_EXPIRED'
            ? null
            : 'TARGET_CHANGED';
      if (reason === null) {
        return fail('effect_start', running.refusal, await this.readState(operationId));
      }
      const settled = await this.worker.refuseEffect(intentLease, reason);
      return fail(
        'effect_start',
        running.refusal,
        settled.ok ? 'FAILED' : await this.readState(operationId),
      );
    }
    const runningLease = running.nextLease;

    // 5b) Effect-boundary authorization gate (design §3 dispatch, the last
    //     gate before the Docker effect): after the RUNNING transition, in a
    //     fresh non-transactional pass, the dispatch authorization record
    //     must still be within the 250 ms window, the live refresh-session
    //     row must still be valid and the DB-fresh authority/target/approval
    //     must match. A delayed dispatch or a revoked session refuses here
    //     with a typed reason and zero publish helper call.
    const boundary = await this.worker.verifyEffectBoundary(runningLease, effectStart.evidence, {
      catalogSha256: effectStart.evidence.catalogSha256,
      inventoryRevision: effectStart.evidence.inventoryRevision,
    });
    if (!boundary.ok) {
      const reason = dispatchRefusalReason(boundary.refusal);
      if (reason === null) {
        return fail('boundary', boundary.refusal, await this.readState(operationId));
      }
      const settled = await this.worker.refuseEffect(runningLease, reason);
      return fail(
        'boundary',
        boundary.refusal,
        settled.ok ? 'FAILED' : await this.readState(operationId),
      );
    }

    // 6) Effect: helper custody publish/rollback (single rename/exchange).
    //    The publish boundary re-verifies the inspection proof, the
    //    authorization binding, the live refresh-session row and the 250 ms
    //    freshness window immediately before it creates the helper container.
    const publish = await this.custody.runPublish({
      operationId,
      authorization: boundary.authorization,
      inspection: inspectionProof({
        receipt: inspected.receipt,
        packageId: nextSlot.packageId,
        releaseId: nextRelease.releaseId,
        catalogSha256: context.catalogSha256,
        attempts: boundary.authorization.attempts,
        incarnation: boundary.authorization.incarnation,
      }),
      inspectionReceipt: inspected.receipt,
      reauthorize: () =>
        this.worker.verifyLiveBoundary(runningLease, {
          catalogSha256: effectStart.evidence.catalogSha256,
          inventoryRevision: effectStart.evidence.inventoryRevision,
        }),
    });
    if (!publish.ok) {
      if (isUncertainEffectRefusal(publish.refusal)) {
        const fenced = await this.worker.fenceAmbiguous(runningLease, 'EFFECT_UNCERTAIN');
        return fail(
          'effect',
          publish.refusal,
          fenced.ok ? 'AMBIGUOUS' : await this.readState(operationId),
        );
      }
      if (isProvedNoChangeEffectRefusal(publish.refusal)) {
        const reason = custodyFailureReason(publish.refusal);
        const settled = await this.worker.refuseEffect(runningLease, reason);
        return fail(
          'effect',
          publish.refusal,
          settled.ok ? 'FAILED' : await this.readState(operationId),
        );
      }
      const fenced = await this.worker.fenceAmbiguous(runningLease, 'EFFECT_UNCERTAIN');
      return fail(
        'effect',
        publish.refusal,
        fenced.ok ? 'AMBIGUOUS' : await this.readState(operationId),
      );
    }

    // 7) Post-effect verification: rehash the live tree through the prestart
    //    scan against the proposed terminal enabled set.
    let scan: Awaited<ReturnType<ExtensionsPrestartService['scanEffectTree']>>;
    try {
      scan = await this.prestart.scanEffectTree({
        serverId: lease.serverId,
        enrollmentId: context.enrollmentId,
        containerId: context.targetContainerId,
        expected,
      });
    } catch {
      this.logger.warn('post-effect live tree verification refused');
      const fenced = await this.worker.fenceAmbiguous(runningLease, 'EFFECT_UNCERTAIN');
      return fail(
        'verify',
        'POST_VERIFY_REFUSED',
        fenced.ok ? 'AMBIGUOUS' : await this.readState(operationId),
      );
    }
    if (scan.entries !== expected.length) {
      const fenced = await this.worker.fenceAmbiguous(runningLease, 'EFFECT_UNCERTAIN');
      return fail(
        'verify',
        'INVENTORY_MISMATCH',
        fenced.ok ? 'AMBIGUOUS' : await this.readState(operationId),
      );
    }

    // 8) Terminal settlement: SUCCEEDED + inventory projection + audit/event.
    const predecessorReceiptJson =
      nextSlot.predecessorReleaseId !== null &&
      nextSlot.predecessorReceiptSha256 !== null &&
      operation.d8ReceiptSha256 === nextSlot.predecessorReceiptSha256
        ? operation.d8ReceiptJson
        : null;
    const completed = await this.worker.completeEffect(runningLease, {
      slot: nextSlot,
      digest: nextRelease.sha256,
      sizeBytes: nextRelease.bytes,
      predecessorReceiptJson,
    });
    if (!completed.ok) {
      return fail('settle', completed.refusal, await this.readState(operationId));
    }
    return {
      ok: true,
      operationId,
      state: 'SUCCEEDED',
      revision: completed.revision,
      entries: scan.entries,
    };
  }

  /**
   * Stage-phase host custody step. Install/update intake the approved inbox
   * bytes into the sealed off-tree store; rollback verifies the sealed
   * checkpoint leaf and journals the staged phase without touching the inbox;
   * enable/disable/remove only journal the existing slot.
   */
  private async stageHostCustody(input: {
    readonly operationId: string;
    readonly action: ExtensionAction;
    readonly releaseId: string;
    readonly lease: ExtensionWorkerLease;
    readonly expected: ExtensionLiveBoundaryExpectation;
  }): Promise<ExtensionCustodyResult> {
    const base = {
      operationId: input.operationId,
      phase: 'STAGED' as const,
      releaseId: input.releaseId,
      gate: this.liveGate(input.lease, input.expected),
    };
    if (input.action === 'install' || input.action === 'update') {
      return this.custody.run({ ...base, verb: 'intake' });
    }
    if (input.action === 'rollback') {
      const verified = await this.custody.run({ ...base, verb: 'verify' });
      if (!verified.ok) return verified;
      return this.custody.run({ ...base, verb: 'journal' });
    }
    return this.custody.run({ ...base, verb: 'journal' });
  }

  /**
   * Live lease/authority/session/access/catalog gate re-checked immediately
   * before each mutating custody helper is started.
   */
  private liveGate(
    lease: ExtensionWorkerLease,
    expected: ExtensionLiveBoundaryExpectation,
  ): () => Promise<
    { readonly ok: true } | { readonly ok: false; readonly refusal: ExtensionDispatchRefusal }
  > {
    return async () => {
      const result = await this.worker.verifyLiveBoundary(lease, expected);
      return result.ok ? { ok: true } : { ok: false, refusal: result.refusal };
    };
  }

  /**
   * Mandatory networkless inspector gate (design §2 "Intake and parser").
   * Runs the existing `ExtensionsInspectorService` on the exact sealed store
   * leaf of the approved release (rehashed by the runner, bounded receipt
   * bound to operation/server/slot digest/length and the catalog descriptor
   * expectation). No artifact descriptor is ever returned or audited here.
   */
  private async runInspectorGate(input: {
    readonly operationId: string;
    readonly serverId: string;
    readonly packageId: string;
    readonly release: ExtensionCatalogRelease;
  }): Promise<
    | { readonly ok: true; readonly receipt: ExtensionInspectorReceipt }
    | {
        readonly ok: false;
        readonly refusal: ExtensionInspectorRefusal;
        readonly reason: ExtensionOperationReason | null;
      }
  > {
    const stateRoot = parseExtensionCustodyRoot(
      this.configService.get<string>(SERVER_EXTENSIONS_STATE_DIR_ENV),
    );
    const slotPath =
      stateRoot === null
        ? null
        : extensionInspectorSlotPath({
            stateRoot,
            serverId: input.serverId,
            packageId: input.packageId,
            sha256: input.release.sha256,
          });
    if (slotPath === null) {
      return { ok: false, refusal: 'SLOT_UNAVAILABLE', reason: 'INSPECTOR_UNAVAILABLE' };
    }
    const target: ExtensionInspectorTarget = {
      serverId: input.serverId,
      operationId: input.operationId,
      packageId: input.packageId,
      profile: input.release.profile,
      slotPath,
      slotBytes: input.release.bytes,
      slotSha256: input.release.sha256,
    };
    let result: Awaited<ReturnType<ExtensionsInspectorService['inspectSealedSlot']>>;
    try {
      result = await this.inspector.inspectSealedSlot({
        target,
        expectation: {
          version: input.release.version,
          loaderIds: input.release.loaderIds,
          requires: input.release.requires,
          conflicts: input.release.conflicts,
        },
      });
    } catch {
      this.logger.warn('artifact inspector gate failed unexpectedly');
      return { ok: false, refusal: 'INSPECTOR_UNAVAILABLE', reason: 'INSPECTOR_UNAVAILABLE' };
    }
    if (result.ok) return { ok: true, receipt: result.receipt };
    return {
      ok: false,
      refusal: result.refusal,
      reason: inspectorGateReason(result.refusal),
    };
  }

  private async readOperation(operationId: string): Promise<EffectOperationRow | null> {
    try {
      const rows = await this.db.execute<EffectOperationRow>(sql`
        SELECT action, package_id::text AS "packageId", release_id::text AS "releaseId",
               backup_id::text AS "backupId", d8_receipt_sha256 AS "d8ReceiptSha256",
               d8_receipt::text AS "d8ReceiptJson"
        FROM server_extension_operations
        WHERE id = ${operationId}
        LIMIT 1
      `);
      return rows[0] ?? null;
    } catch {
      return null;
    }
  }

  private async readState(operationId: string): Promise<ExtensionOperationState | null> {
    try {
      const rows = await this.db.execute<{ state: ExtensionOperationState }>(sql`
        SELECT state FROM server_extension_operations WHERE id = ${operationId} LIMIT 1
      `);
      return rows[0]?.state ?? null;
    } catch {
      return null;
    }
  }

  private findRelease(
    releases: readonly ExtensionCatalogRelease[],
    packageId: string,
    releaseId: string,
  ): ExtensionCatalogRelease | undefined {
    return releases.find(
      (release) => release.releaseId === releaseId && release.packageId === packageId,
    );
  }

  private previousFingerprint(
    slot: ExtensionSlotSnapshot | undefined,
    releases: readonly ExtensionCatalogRelease[],
  ): ExtensionCustodyFingerprint | null | 'unapproved' {
    if (slot === undefined || slot.state !== 'enabled') return null;
    const release = this.findRelease(releases, slot.packageId, slot.releaseId);
    if (release === undefined) return 'unapproved';
    return {
      leaf: extensionLiveLeaf(slot.packageId),
      inode: '0',
      device: '0',
      bytes: release.bytes,
      sha256: release.sha256,
    };
  }

  private loaderDirHost(serverId: string, provider: 'paper' | 'fabric'): string {
    const rawBindSource =
      this.configService.get<string>('MC_DATA_BIND_SOURCE') ??
      this.configService.get<string>('MC_DATA_PATH') ??
      '/mc-data';
    const bindSource = parseExtensionPrestartBindSource(rawBindSource) ?? '/mc-data';
    return extensionPrestartLoaderDir({ bindSource, serverId, provider });
  }

  /**
   * Effect-time resource budget (design §4). The DB-countable ceilings
   * (enrolled servers, slots, active JARs, the 32 MiB JAR cap and the host
   * worker lane) are checked together with measured storage counters: the
   * bounded read-only `storage-probe` helper reports the host free bytes and
   * free inodes of the extension state filesystem and the used bytes/inodes of
   * the per-server project (private store plus loader tree), and the shared
   * floor rule applies the host floor and the 512 MiB / 4,096 inode project
   * quota with the 16 MiB / 64 inode evidence reserve. Counters are never
   * passed at the floor: a probe that cannot measure refuses
   * `PROBE_UNAVAILABLE` pre-effect (never an "assume ok"). Artifact-expanded,
   * entry, ZIP and descriptor caps are enforced at inspection/intake; the
   * measured top-level loader entries are checked against the ≤256 ceiling
   * here and the live tree is scanned again by the prestart verifier.
   */
  private async checkQuotaBudget(
    lease: ExtensionWorkerLease,
    nextItems: readonly ExtensionSlotSnapshot[],
    jarBytes: number,
    provider: 'paper' | 'fabric',
  ): Promise<ExtensionOperationReason | null> {
    let counters: EffectCounterRow | undefined;
    try {
      const rows = await this.db.execute<EffectCounterRow>(sql`
        SELECT
          (SELECT count(*)::int FROM server_extension_enrollments) AS "enrolledServers",
          (SELECT count(*)::int FROM server_extension_operations
           WHERE worker_slot_key = (
             SELECT worker_slot_key FROM server_extension_operations WHERE id = ${lease.operationId}
           )
             AND id <> ${lease.operationId}
             AND state IN ('ADMITTED','STAGED','PUBLISH_INTENT','RUNNING','AMBIGUOUS')
          ) AS "activeWorkers"
      `);
      counters = rows[0];
    } catch {
      return 'CATALOG_UNAVAILABLE';
    }
    const probe = await this.storageProbe.check({
      serverId: lease.serverId,
      operationId: lease.operationId,
      provider,
    });
    if (!probe.ok) {
      if (probe.reason === 'INSUFFICIENT_RESOURCES') return 'INSUFFICIENT_RESOURCES';
      return 'PROBE_UNAVAILABLE';
    }
    const enabled = nextItems.filter((item) => item.state === 'enabled').length;
    const decision = evaluateExtensionResourceBudget({
      enrolledServers: Number(counters?.enrolledServers ?? 0),
      slots: nextItems.length,
      activeJars: enabled,
      loaderEntries: probe.loaderEntries,
      jarBytes,
      expandedBytes: 0,
      largestEntryBytes: 0,
      zipEntries: 0,
      descriptorBytes: 0,
      projectUsedBytes: probe.counters.projectUsedBytes,
      projectUsedInodes: probe.counters.projectUsedInodes,
      hostFreeBytes: probe.counters.hostFreeBytes,
      hostFreeInodes: probe.counters.hostFreeInodes,
      activeWorkers: Number(counters?.activeWorkers ?? 0),
      admittedOperationsToday: 0,
    });
    if (decision.ok) return null;
    if (decision.reasons.includes('WORKER_LANE')) return 'WORKER_LANE';
    return 'INSUFFICIENT_RESOURCES';
  }

  private async failPreEffectLease(
    lease: ExtensionWorkerLease,
    reason: ExtensionOperationReason,
  ): Promise<ExtensionOperationState | null> {
    const settled = await this.worker.failPreEffect(lease, reason);
    return settled.ok ? 'FAILED' : await this.readState(lease.operationId);
  }

  private async settlePreEffect(
    lease: ExtensionWorkerLease,
    refusal: ExtensionDispatchRefusal,
  ): Promise<ExtensionOperationState | null> {
    const reason = dispatchRefusalReason(refusal);
    if (reason === null) return await this.readState(lease.operationId);
    return await this.failPreEffectLease(lease, reason);
  }

  private contextRefusal(error: unknown): ExtensionDispatchRefusal {
    if (error instanceof ExtensionDomainError) {
      if (error.code === 'ExtensionRevisionStale') return 'CATALOG_STALE';
      if (error.code === 'ExtensionQuarantined') return 'HOST_CUSTODY';
      if (error.code === 'ExtensionApprovalRequired') return 'APPROVAL_REQUIRED';
      if (error.code === 'ExtensionBusy') return 'TARGET_BUSY';
      if (error.code === 'InsufficientResources') return 'INSUFFICIENT_RESOURCES';
      if (error.code === 'ExtensionTargetChanged') return 'TARGET_CHANGED';
      if (error.code === 'ExtensionProfileUnsupported') return 'TARGET_CHANGED';
    }
    if (error instanceof ExtensionDomainError && error.code === 'ExtensionUnavailable') {
      return 'CATALOG_UNAVAILABLE';
    }
    return 'CATALOG_UNAVAILABLE';
  }
}

const applySlotSnapshot = (
  items: readonly ExtensionSlotSnapshot[],
  nextSlot: ExtensionSlotSnapshot,
): ExtensionSlotSnapshot[] => {
  const next: ExtensionSlotSnapshot[] = [];
  let replaced = false;
  for (const item of items) {
    if (item.packageId === nextSlot.packageId) {
      next.push(nextSlot);
      replaced = true;
    } else {
      next.push(item);
    }
  }
  if (!replaced) next.push(nextSlot);
  return next;
};

/**
 * Builds the prestart expected list for the proposed terminal enabled set.
 * Every enabled member must still be approved with matching digest/bytes.
 */
const expectedEnabledItems = (
  nextItems: readonly ExtensionSlotSnapshot[],
  releases: readonly ExtensionCatalogRelease[],
  effectedPackageId: string,
  effectedRelease: ExtensionCatalogRelease,
): { leaf: string; sha256: string; bytes: number }[] | null => {
  const expected: { leaf: string; sha256: string; bytes: number }[] = [];
  const seen = new Set<string>();
  for (const item of nextItems) {
    if (item.state !== 'enabled') continue;
    const release =
      item.packageId === effectedPackageId && item.releaseId === effectedRelease.releaseId
        ? effectedRelease
        : releases.find(
            (candidate) =>
              candidate.releaseId === item.releaseId && candidate.packageId === item.packageId,
          );
    if (release === undefined) return null;
    const leaf = extensionLiveLeaf(item.packageId);
    if (seen.has(leaf)) return null;
    seen.add(leaf);
    expected.push({ leaf, sha256: release.sha256, bytes: release.bytes });
  }
  return expected;
};

/**
 * Maps an inspector-gate refusal to the bounded terminal operation reason. An
 * artifact rejection is its own code; every other fail-closed inspector
 * refusal (missing/unstable sealed slot, helper/container/identity/receipt
 * failure) is `INSPECTOR_UNAVAILABLE`, and `WRITES_DISABLED` cannot settle.
 */
const inspectorGateReason = (
  refusal: ExtensionInspectorRefusal,
): ExtensionOperationReason | null => {
  if (refusal === 'WRITES_DISABLED') return null;
  if (refusal === 'ARTIFACT_REJECTED') return 'ARTIFACT_REJECTED';
  if (refusal === 'INVALID_REQUEST') return 'TARGET_CHANGED';
  return 'INSPECTOR_UNAVAILABLE';
};

/** Bounded inspection proof handed to the publish boundary (no descriptor). */
const inspectionProof = (input: {
  readonly receipt: ExtensionInspectorReceipt;
  readonly packageId: string;
  readonly releaseId: string;
  readonly catalogSha256: string;
  readonly attempts: number;
  readonly incarnation: string;
}): ExtensionEffectInspectionProof => ({
  operationId: input.receipt.operationId,
  serverId: input.receipt.serverId,
  attempts: input.attempts,
  incarnation: input.incarnation,
  packageId: input.packageId,
  releaseId: input.releaseId,
  policy: input.receipt.policy,
  catalogSha256: input.catalogSha256,
  slotSha256: input.receipt.slotSha256,
  slotBytes: input.receipt.slotBytes,
  profile: input.receipt.profile,
  receiptSha256: extensionInspectorReceiptSha256(input.receipt),
});

/** Maps a custody refusal to the bounded operation reason recorded pre-effect. */
const custodyFailureReason = (refusal: ExtensionCustodyRefusal): ExtensionOperationReason => {
  if (refusal === 'INSUFFICIENT_RESOURCES') return 'INSUFFICIENT_RESOURCES';
  if (refusal === 'HOST_CUSTODY') return 'HOST_CUSTODY';
  if (refusal === 'AUTHORITY_LOST') return 'AUTHORITY_LOST';
  if (refusal === 'APPROVAL_REQUIRED') return 'APPROVAL_REQUIRED';
  if (refusal === 'CATALOG_STALE') return 'CATALOG_STALE';
  if (refusal === 'HOST_DRAIN') return 'HOST_DRAIN';
  if (refusal === 'LEASE_EXPIRED') return 'LEASE_EXPIRED';
  if (refusal === 'TARGET_CHANGED') return 'TARGET_CHANGED';
  if (refusal === 'TARGET_BUSY') return 'TARGET_BUSY';
  if (refusal === 'WORKER_LANE') return 'WORKER_LANE';
  if (refusal === 'PROBE_UNAVAILABLE') return 'PROBE_UNAVAILABLE';
  if (refusal === 'BACKUP_REQUIRED') return 'BACKUP_REQUIRED';
  if (
    refusal === 'CATALOG_UNAVAILABLE' ||
    refusal === 'DB_UNAVAILABLE' ||
    refusal === 'HELPER_UNAVAILABLE' ||
    refusal === 'CUSTODY_DIRS_UNAVAILABLE'
  ) {
    return 'CATALOG_UNAVAILABLE';
  }
  return 'HOST_CUSTODY';
};
