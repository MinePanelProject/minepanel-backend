/* eslint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import {
  ConflictException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { sql } from 'drizzle-orm';
import {
  type FenceTx,
  hasActiveExtensionOperation,
  hasExtensionEnrollment,
} from 'src/servers/lifecycle-fence';
import {
  EXTENSIONS_BOOT_SNAPSHOT,
  type ExtensionsBootSnapshot,
  resolveExtensionsBootSnapshot,
} from './extensions.config';
import { ExtensionDomainError } from './extensions.errors';
import {
  type ExtensionCustodyResult,
  type ExtensionHostRecord,
  ExtensionsControlStore,
} from './extensions-control';

const unavailable = (): ServiceUnavailableException =>
  new ServiceUnavailableException({
    error: 'ExtensionUnavailable',
    message: 'Extension state unavailable',
  });

const quarantined = (): ConflictException =>
  new ConflictException({
    error: 'ExtensionQuarantined',
    message: 'Extension target is quarantined',
  });

const busy = (): ConflictException =>
  new ConflictException({
    error: 'ExtensionBusy',
    message: 'An extension operation is active for this server',
  });

export type ExtensionCustodyView =
  | { readonly kind: 'unconfigured' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'unenrolled' }
  | { readonly kind: 'quarantined' }
  | {
      readonly kind: 'enrolled';
      readonly state: ExtensionHostRecord['state'];
      readonly hold: boolean;
      readonly record: ExtensionHostRecord;
    };

const sameProfile = (
  a: ExtensionHostRecord['profile'],
  b: ExtensionHostRecord['profile'],
): boolean =>
  a.provider === b.provider &&
  a.minecraftVersion === b.minecraftVersion &&
  a.loaderVersion === b.loaderVersion &&
  a.jvmVersion === b.jvmVersion &&
  a.image === b.image &&
  a.platform === b.platform;

const sameBind = (
  a: { readonly device: string; readonly inode: string },
  b: { readonly device: string; readonly inode: string },
): boolean => a.device === b.device && a.inode === b.inode;

const sameHostRecord = (a: ExtensionHostRecord, b: ExtensionHostRecord): boolean =>
  a.installationId === b.installationId &&
  a.serverId === b.serverId &&
  a.enrollmentId === b.enrollmentId &&
  a.state === b.state &&
  a.recoveryHold === b.recoveryHold &&
  a.bindingGeneration === b.bindingGeneration &&
  a.attestedAt === b.attestedAt &&
  sameProfile(a.profile, b.profile) &&
  a.containerId === b.containerId &&
  sameBind(a.dataBind, b.dataBind) &&
  sameBind(a.loaderBind, b.loaderBind);

@Injectable()
export class ExtensionsFenceService {
  private readonly boot: ExtensionsBootSnapshot;
  private readonly control: ExtensionsControlStore;

  constructor(
    configService: ConfigService,
    @Optional()
    @Inject(EXTENSIONS_BOOT_SNAPSHOT)
    boot?: ExtensionsBootSnapshot,
  ) {
    this.boot = boot ?? resolveExtensionsBootSnapshot(configService);
    const installationIdRaw = configService.get<string>('FS_DEPLOYMENT_ID');
    const installationId =
      typeof installationIdRaw === 'string' &&
      installationIdRaw.length > 0 &&
      installationIdRaw === installationIdRaw.trim()
        ? installationIdRaw
        : null;
    this.control = new ExtensionsControlStore(this.boot.controlDir, { installationId });
  }

  async custody(serverId: string): Promise<ExtensionCustodyView> {
    if (!this.control.configured) return { kind: 'unconfigured' };
    let result: ExtensionCustodyResult;
    try {
      result = await this.control.loadEnrollment(serverId);
    } catch (error) {
      if (error instanceof ExtensionDomainError) {
        if (error.code === 'ExtensionQuarantined') return { kind: 'quarantined' };
        return { kind: 'unavailable' };
      }
      return { kind: 'unavailable' };
    }
    if (result.kind === 'unconfigured') return { kind: 'unconfigured' };
    if (result.kind === 'unavailable') return { kind: 'unavailable' };
    if (result.kind === 'unenrolled') return { kind: 'unenrolled' };
    return {
      kind: 'enrolled',
      state: result.record.state,
      hold: result.record.recoveryHold,
      record: result.record,
    };
  }

  private throwCustody(custody: ExtensionCustodyView): void {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
  }

  /**
   * Bounded fail-closed revalidation immediately before an external effect.
   * The outside-transaction custody read is compared with a fresh read; no
   * filesystem or Docker I/O runs under SQL locks. A changed, missing or
   * malformed control record refuses before the side effect. The residual
   * gap between this read and the effect call is bounded by the operator
   * rotation protocol (design §§2.1, 3).
   */
  async revalidateCustody(
    serverId: string,
    expected: ExtensionCustodyView,
  ): Promise<ExtensionCustodyView> {
    const current = await this.custody(serverId);
    if (current.kind === 'unavailable' || current.kind === 'quarantined') {
      this.throwCustody(current);
    }
    if (current.kind === 'enrolled' && expected.kind === 'enrolled') {
      if (sameHostRecord(current.record, expected.record)) return current;
      throw quarantined();
    }
    if (current.kind !== expected.kind) throw quarantined();
    return current;
  }

  async assertStartCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled') {
      if (custody.record.state !== 'active' || custody.record.recoveryHold) {
        throw quarantined();
      }
    }
    return custody;
  }

  async assertStartInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (custody.kind === 'enrolled') {
      if (!enrolled) throw quarantined();
      if (custody.record.state !== 'active' || custody.record.recoveryHold) {
        throw quarantined();
      }
      // Gate A has no prestart verifier; an enrolled target stays fail-closed
      // until Gate B installs the stopped-tree prestart check.
      throw unavailable();
    }
    if (enrolled) throw quarantined();
  }

  async assertRestoreCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled') throw quarantined();
    return custody;
  }

  async assertRestoreInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (custody.kind === 'enrolled') throw quarantined();
    if (enrolled) throw quarantined();
  }

  async assertBackupCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (
      custody.kind === 'enrolled' &&
      (custody.record.state !== 'active' || custody.record.recoveryHold)
    ) {
      throw quarantined();
    }
    return custody;
  }

  async assertBackupInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (custody.kind === 'enrolled') {
      if (!enrolled) throw quarantined();
      if (custody.record.state !== 'active' || custody.record.recoveryHold) {
        throw quarantined();
      }
      return;
    }
    if (enrolled) throw quarantined();
  }

  async assertDeleteCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled') {
      if (custody.record.state !== 'retired' || custody.record.recoveryHold) {
        throw quarantined();
      }
    }
    return custody;
  }

  async assertDeleteInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
    if (await hasExtensionEnrollment(tx, serverId)) throw quarantined();
    if (await hasActiveExtensionOperation(tx, serverId)) throw quarantined();
    const live = await tx.execute<{ present: number }>(sql`
      SELECT 1 AS present
      WHERE EXISTS (SELECT 1 FROM server_extension_sets WHERE server_id = ${serverId})
         OR EXISTS (SELECT 1 FROM server_extensions WHERE server_id = ${serverId})
      LIMIT 1
    `);
    if ((live?.length ?? 0) > 0) throw quarantined();
    if (custody.kind !== 'enrolled') return;
    const record = custody.record;
    if (record.state !== 'retired' || record.recoveryHold) throw quarantined();
    const rows = await tx.execute<{ outcome: string; metadata: unknown }>(sql`
      SELECT outcome, metadata
      FROM audit_log
      WHERE action = 'server.extension.resolve'
        AND metadata->>'kind' = 'retire'
        AND target_id = ${serverId}
      ORDER BY seq DESC
      LIMIT 1
    `);
    const evidence = rows?.[0];
    if (evidence === undefined || evidence.outcome !== 'SUCCESS') throw quarantined();
    if (!this.matchesRetireEvidence(evidence.metadata, record)) throw quarantined();
  }

  private matchesRetireEvidence(raw: unknown, record: ExtensionHostRecord): boolean {
    if (typeof raw !== 'object' || raw === null) return false;
    // SAFETY: the audit_log metadata column is jsonb constrained by CHECK to an
    // object; each named field is compared by identity against the tombstone.
    const metadata = raw as {
      readonly serverId?: unknown;
      readonly installationId?: unknown;
      readonly enrollmentId?: unknown;
      readonly bindingGeneration?: unknown;
      readonly containerId?: unknown;
      readonly profile?: unknown;
    };
    return (
      metadata.serverId === record.serverId &&
      metadata.installationId === record.installationId &&
      metadata.enrollmentId === record.enrollmentId &&
      metadata.bindingGeneration === record.bindingGeneration &&
      metadata.containerId === record.containerId &&
      metadata.profile === record.profile.provider
    );
  }

  async assertFileCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled') throw quarantined();
    return custody;
  }

  async assertFileInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
    if (custody.kind === 'enrolled') throw quarantined();
    if (await hasExtensionEnrollment(tx, serverId)) throw quarantined();
    if (await hasActiveExtensionOperation(tx, serverId)) throw busy();
  }

  async assertFileEnrollmentInTx(tx: FenceTx, serverId: string): Promise<void> {
    if (await hasExtensionEnrollment(tx, serverId)) throw quarantined();
    if (await hasActiveExtensionOperation(tx, serverId)) throw busy();
  }
}
