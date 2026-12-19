import crypto from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { and, eq } from 'drizzle-orm';
import { AuditService } from 'src/audit/audit.service';
import { AUDIT_ACTIONS, AUDIT_TARGET_TYPES, userActor } from 'src/audit/audit-actions';
import { RefreshSessionVerifier } from 'src/auth/refresh-session-verifier';
import { DRIZZLE, type DrizzleDB } from 'src/db/db.module';
import { serverBackups, users } from 'src/db/schema';
import { ConsoleStreamStateUnavailableError } from 'src/realtime/realtime.errors';
import type { ServerPrincipal } from 'src/servers/server-access';
import { ServersService } from 'src/servers/servers.service';
import {
  BackupArtifactUnavailableError,
  BackupForbiddenError,
  BackupHelperUnavailableError,
  BackupNotFoundError,
  BackupNotReadyError,
  BackupStateUnavailableError,
  DownloadSessionExpiringError,
  DownloadSessionInvalidError,
} from './backup.errors';
import { readFilesystemConfig } from './filesystem-config';
import { HelperClient } from './helper-client';

const REFRESH_FLOOR_MS = 60_000;
const TRANSFER_MAX_MS = 30 * 60 * 1000;

export type DownloadVerifying = { kind: 'verifying' };

export type DownloadStream = {
  kind: 'stream';
  body: NodeWebReadableStream;
  contentLength: number;
  archiveSha256: string;
  transferId: string;
  principal: ServerPrincipal;
  serverId: string;
  backupId: string;
  refreshToken: string;
  refreshRowId: string;
  refreshExp: number;
  startedAt: number;
  abort: () => void;
};

export type DownloadStart = DownloadVerifying | DownloadStream;

type DownloadRow = typeof serverBackups.$inferSelect;
type CompleteDownloadRow = DownloadRow & {
  status: 'SUCCEEDED';
  archiveBytes: number;
  archiveSha256: string;
  manifestSha256: string;
  entryCount: number;
  sourceBytes: number;
  largestFileBytes: number;
};

type NodeWebReadableStream = import('node:stream/web').ReadableStream<Uint8Array>;

const toNodeWebStream = (stream: ReadableStream<Uint8Array>): NodeWebReadableStream => {
  // SAFETY: response.body is the Node fetch WHATWG stream consumed by Readable.fromWeb; both are the same implementation.
  return stream as NodeWebReadableStream;
};

const isArtifactComplete = (row: DownloadRow): row is CompleteDownloadRow =>
  row.status === 'SUCCEEDED' &&
  row.archiveBytes !== null &&
  row.archiveSha256 !== null &&
  row.manifestSha256 !== null &&
  row.entryCount !== null &&
  row.sourceBytes !== null &&
  row.largestFileBytes !== null;

@Injectable()
export class BackupsDownloadService {
  constructor(
    @Inject(DRIZZLE) private readonly db: DrizzleDB,
    private readonly configService: ConfigService,
    private readonly serversService: ServersService,
    private readonly helperClient: HelperClient,
    private readonly refreshVerifier: RefreshSessionVerifier,
    private readonly audit: AuditService,
  ) {}

  async start(
    principal: ServerPrincipal,
    serverId: string,
    backupId: string,
    refreshToken: string | undefined,
  ): Promise<DownloadStart> {
    const row = await this.loadAuthorized(principal, serverId, backupId);
    const session = await this.verifySession(refreshToken, principal.id);
    if (session.refreshExp - Date.now() < REFRESH_FLOOR_MS) {
      await this.finishedAudit(
        principal.id,
        serverId,
        backupId,
        crypto.randomUUID(),
        0,
        'PREAUTH_TOKEN_EXPIRED',
        'FAILURE',
      );
      throw new DownloadSessionExpiringError();
    }

    const verify = await this.helperClient.verifyArtifact(serverId, backupId, {
      archiveBytes: row.archiveBytes,
      archiveSha256: row.archiveSha256,
      manifestSha256: row.manifestSha256,
      minecraftVersion: row.minecraftVersionAtClaim,
      sourceBytes: row.sourceBytes,
      largestFileBytes: row.largestFileBytes,
      entries: row.entryCount,
    });
    if (verify === 'VERIFYING') return { kind: 'verifying' };
    if (verify === 'NOT_FOUND' || verify === 'CONFLICT') {
      throw new BackupArtifactUnavailableError();
    }

    const transferId = crypto.randomUUID();
    try {
      await this.audit.record({
        actor: userActor(principal.id),
        action: AUDIT_ACTIONS.serverBackupDownloadStarted,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: serverId,
        outcome: 'SUCCESS',
        metadata: { backupId, transferId },
      });
    } catch {
      throw new BackupStateUnavailableError();
    }

    let helperResponse: Awaited<ReturnType<HelperClient['openArchive']>>;
    try {
      helperResponse = await this.helperClient.openArchive(serverId, backupId, row.manifestSha256);
    } catch {
      await this.finishedAudit(
        principal.id,
        serverId,
        backupId,
        transferId,
        0,
        'HELPER_FAILURE',
        'FAILURE',
      );
      throw new BackupHelperUnavailableError();
    }
    const response = helperResponse.response;
    if (response.status === 404 || response.status === 409) {
      helperResponse.abort();
      await this.finishedAudit(
        principal.id,
        serverId,
        backupId,
        transferId,
        0,
        'HELPER_FAILURE',
        'FAILURE',
      );
      throw new BackupArtifactUnavailableError();
    }
    if (!response.ok || response.body === null) {
      helperResponse.abort();
      await this.finishedAudit(
        principal.id,
        serverId,
        backupId,
        transferId,
        0,
        'HELPER_FAILURE',
        'FAILURE',
      );
      throw new BackupHelperUnavailableError();
    }
    const contentLengthHeader = response.headers.get('content-length');
    const archiveSha256 = response.headers.get('x-archive-sha256');
    if (contentLengthHeader !== String(row.archiveBytes) || archiveSha256 !== row.archiveSha256) {
      helperResponse.abort();
      await response.body.cancel().catch(() => undefined);
      await this.finishedAudit(
        principal.id,
        serverId,
        backupId,
        transferId,
        0,
        'HELPER_FAILURE',
        'FAILURE',
      );
      throw new BackupArtifactUnavailableError();
    }
    return {
      kind: 'stream',
      body: toNodeWebStream(response.body),
      contentLength: row.archiveBytes,
      archiveSha256,
      transferId,
      principal,
      serverId,
      backupId,
      refreshToken: session.refreshToken,
      refreshRowId: session.refreshRowId,
      refreshExp: session.refreshExp,
      startedAt: Date.now(),
      abort: helperResponse.abort,
    };
  }

  async recheck(
    stream: DownloadStream,
  ): Promise<'OK' | 'TOKEN_EXPIRED' | 'SESSION_REVOKED' | 'STATE_UNAVAILABLE'> {
    if (Date.now() >= Math.min(stream.refreshExp, stream.startedAt + TRANSFER_MAX_MS)) {
      return 'TOKEN_EXPIRED';
    }
    try {
      const session = await this.refreshVerifier.verify(stream.refreshToken, stream.principal.id);
      if (session.refreshRowId !== stream.refreshRowId || session.refreshExp < Date.now()) {
        return 'SESSION_REVOKED';
      }
    } catch (error) {
      if (error instanceof ConsoleStreamStateUnavailableError) return 'STATE_UNAVAILABLE';
      return 'SESSION_REVOKED';
    }
    try {
      await this.loadAuthorized(stream.principal, stream.serverId, stream.backupId);
    } catch (error) {
      if (error instanceof BackupStateUnavailableError) return 'STATE_UNAVAILABLE';
      return 'SESSION_REVOKED';
    }
    return 'OK';
  }

  async finish(
    stream: DownloadStream,
    bytes: number,
    reason: 'SUCCESS' | 'ABORTED' | 'SESSION_REVOKED' | 'TOKEN_EXPIRED' | 'HELPER_FAILURE',
  ): Promise<void> {
    await this.finishedAudit(
      stream.principal.id,
      stream.serverId,
      stream.backupId,
      stream.transferId,
      bytes,
      reason,
      reason === 'SUCCESS' ? 'SUCCESS' : 'FAILURE',
    );
  }

  async authorize(principal: ServerPrincipal, serverId: string, backupId: string): Promise<void> {
    await this.loadAuthorized(principal, serverId, backupId);
  }

  private async loadAuthorized(
    principal: ServerPrincipal,
    serverId: string,
    backupId: string,
  ): Promise<CompleteDownloadRow> {
    const config = readFilesystemConfig(this.configService);
    if (!config.enabled) throw new BackupNotFoundError();
    const server = await this.serversService.findVisibleServerForConsole(serverId, principal);
    if (server === null) throw new BackupNotFoundError();
    await this.assertFreshAdmin(principal.id);
    const [row] = await this.db
      .select()
      .from(serverBackups)
      .where(and(eq(serverBackups.serverId, serverId), eq(serverBackups.id, backupId)))
      .limit(1);
    if (row === undefined) throw new BackupNotFoundError();
    if (!isArtifactComplete(row)) throw new BackupNotReadyError();
    return row;
  }

  private async assertFreshAdmin(userId: string): Promise<void> {
    let row: { role: string; status: string; mustChangePassword: boolean } | undefined;
    try {
      [row] = await this.db
        .select({
          role: users.role,
          status: users.status,
          mustChangePassword: users.mustChangePassword,
        })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
    } catch {
      throw new BackupStateUnavailableError();
    }
    if (
      row === undefined ||
      row.role !== 'ADMIN' ||
      row.status !== 'ACTIVE' ||
      row.mustChangePassword
    ) {
      throw new BackupForbiddenError();
    }
  }

  private async verifySession(
    refreshToken: string | undefined,
    userId: string,
  ): Promise<{ refreshToken: string; refreshRowId: string; refreshExp: number }> {
    try {
      const session = await this.refreshVerifier.verify(refreshToken, userId);
      return { refreshToken: refreshToken ?? '', ...session };
    } catch (error) {
      if (error instanceof ConsoleStreamStateUnavailableError) {
        throw new BackupStateUnavailableError();
      }
      throw new DownloadSessionInvalidError();
    }
  }

  private async finishedAudit(
    actorId: string,
    serverId: string,
    backupId: string,
    transferId: string,
    bytes: number,
    reason: string,
    outcome: 'SUCCESS' | 'FAILURE',
  ): Promise<void> {
    try {
      await this.audit.record({
        actor: userActor(actorId),
        action: AUDIT_ACTIONS.serverBackupDownloadFinished,
        targetType: AUDIT_TARGET_TYPES.server,
        targetId: serverId,
        outcome,
        metadata: { backupId, transferId, bytes, reason },
      });
    } catch {
      Logger.warn('Backup download completion audit failed', 'BackupsDownloadService');
    }
  }
}
