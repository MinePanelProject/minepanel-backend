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
import { type ExtensionCustodyResult, ExtensionsControlStore } from './extensions-control';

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
      readonly state: 'active' | 'retiring' | 'retired';
      readonly hold: boolean;
    };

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
    };
  }

  private throwCustody(custody: ExtensionCustodyView): void {
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
  }

  async assertStartCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled') {
      if (custody.state !== 'active' || custody.hold) throw quarantined();
    }
    return custody;
  }

  async assertStartInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (custody.kind === 'unconfigured' || custody.kind === 'unenrolled') {
      if (enrolled) throw quarantined();
      return;
    }
    if (custody.kind === 'enrolled') {
      if (!enrolled) throw quarantined();
      // Gate A has no prestart verifier; an enrolled target stays fail-closed
      // until Gate B installs the stopped-tree prestart check.
      throw unavailable();
    }
    this.throwCustody(custody);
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
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (custody.kind === 'enrolled' || custody.kind === 'quarantined') {
      throw quarantined();
    }
    if (custody.kind === 'unavailable') throw unavailable();
    if (enrolled) throw quarantined();
  }

  async assertBackupCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled' && (custody.state !== 'active' || custody.hold)) {
      throw quarantined();
    }
    return custody;
  }

  async assertBackupInTx(
    tx: FenceTx,
    serverId: string,
    custody: ExtensionCustodyView,
  ): Promise<void> {
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (custody.kind === 'enrolled') {
      if (!enrolled) throw quarantined();
      return;
    }
    if (custody.kind === 'unavailable') throw unavailable();
    if (custody.kind === 'quarantined') throw quarantined();
    if (enrolled) throw quarantined();
  }

  async assertDeleteCustody(serverId: string): Promise<ExtensionCustodyView> {
    const custody = await this.custody(serverId);
    this.throwCustody(custody);
    if (custody.kind === 'enrolled' && custody.state !== 'retired') {
      throw quarantined();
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
    const enrolled = await hasExtensionEnrollment(tx, serverId);
    if (enrolled) throw quarantined();
    if (custody.kind === 'enrolled' && custody.state === 'retired') {
      const audit = await tx.execute<{ present: number }>(sql`
        SELECT 1 AS present FROM audit_log
        WHERE action = 'server.extension.resolve'
          AND target_id = ${serverId}
          AND metadata->>'kind' = 'retire'
        LIMIT 1
      `);
      if ((audit?.length ?? 0) === 0) throw quarantined();
    }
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
