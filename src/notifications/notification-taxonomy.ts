import type { EventMetadata } from 'src/db/schema';

export interface SourceEventInput {
  id: string;
  seq: number;
  occurredAt: Date;
  type: string;
  targetType: string;
  targetId: string | null;
  payload: EventMetadata;
}

export const NOTIFICATION_TOPICS = [
  'SERVER_LIFECYCLE',
  'BACKUP_RESTORE',
  'SCHEDULER_OUTCOMES',
  'ACCOUNT_SECURITY',
] as const;

export type NotificationTopic = (typeof NOTIFICATION_TOPICS)[number];

export interface ProjectedNotification {
  topic: NotificationTopic;
  kind: string;
  outcome: string;
  serverId: string | null;
  userId: string | null;
  occurredAt: Date;
  coalesceKey: string | null;
  coalesceUntil: Date | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const TERMINAL_SERVER = new Set(['RUNNING', 'STOPPED', 'ERROR']);
const TERMINAL_BACKUP = new Set(['SUCCEEDED', 'FAILED', 'AMBIGUOUS']);
const TERMINAL_RESTORE = new Set([
  'SUCCEEDED',
  'FAILED',
  'AMBIGUOUS',
  'NEEDS_ROLLBACK',
  'ROLLED_BACK',
]);
const TERMINAL_RUN = new Set(['SUCCEEDED', 'FAILED']);
const CHANGED_RUN = new Set(['FAILED', 'SKIPPED', 'CANCELLED']);

const str = (payload: EventMetadata, key: string): string | null => {
  const value = payload[key];
  return value === undefined || value === null ? null : String(value);
};

const serverTarget = (event: SourceEventInput): string | null =>
  event.targetType === 'server' && event.targetId !== null && UUID.test(event.targetId)
    ? event.targetId
    : null;

const bucket = (at: Date, ms: number): string => String(Math.floor(at.getTime() / ms));

export const mapSystemEvent = (event: SourceEventInput): ProjectedNotification | null => {
  const payload = event.payload;
  const occurredAt = event.occurredAt;
  switch (event.type) {
    case 'server.status.changed': {
      const to = str(payload, 'to');
      const serverId = serverTarget(event);
      if (serverId === null || to === null || !TERMINAL_SERVER.has(to)) return null;
      if (str(payload, 'from') === to) return null;
      return {
        topic: 'SERVER_LIFECYCLE',
        kind: `status.${to.toLowerCase()}`,
        outcome: to,
        serverId,
        userId: null,
        occurredAt,
        coalesceKey: `lifecycle:${serverId}:${to}:${bucket(occurredAt, 5 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 5 * 60_000),
      };
    }
    case 'server.backup.status.changed': {
      const to = str(payload, 'to');
      const serverId = serverTarget(event);
      if (serverId === null || to === null || !TERMINAL_BACKUP.has(to)) return null;
      if (str(payload, 'backupId') === null) return null;
      return {
        topic: 'BACKUP_RESTORE',
        kind: 'backup.status',
        outcome: to,
        serverId,
        userId: null,
        occurredAt,
        coalesceKey: `backup:${String(payload.backupId ?? 'missing')}:${to}:${bucket(occurredAt, 60 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 60 * 60_000),
      };
    }
    case 'server.backup.restore.status.changed': {
      const to = str(payload, 'to');
      const serverId = serverTarget(event);
      if (serverId === null || to === null || !TERMINAL_RESTORE.has(to)) return null;
      if (str(payload, 'restoreId') === null) return null;
      return {
        topic: 'BACKUP_RESTORE',
        kind: 'restore.status',
        outcome: to,
        serverId,
        userId: null,
        occurredAt,
        coalesceKey: `restore:${String(payload.restoreId ?? 'missing')}:${to}:${bucket(occurredAt, 60 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 60 * 60_000),
      };
    }
    case 'scheduler.run.finished': {
      const to = str(payload, 'to');
      if (event.targetType !== 'scheduler_run' || event.targetId === null) return null;
      if (to === null || !TERMINAL_RUN.has(to)) return null;
      return {
        topic: 'SCHEDULER_OUTCOMES',
        kind: 'run.finished',
        outcome: to,
        serverId: null,
        userId: null,
        occurredAt,
        coalesceKey: `scheduler:${event.targetId}:${to}:${bucket(occurredAt, 60 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 60 * 60_000),
      };
    }
    case 'scheduler.run.changed': {
      const to = str(payload, 'to');
      if (event.targetType !== 'scheduler_run' || event.targetId === null) return null;
      if (to === null || !CHANGED_RUN.has(to)) return null;
      return {
        topic: 'SCHEDULER_OUTCOMES',
        kind: 'run.changed',
        outcome: to,
        serverId: null,
        userId: null,
        occurredAt,
        coalesceKey: `scheduler:${event.targetId}:${to}:${bucket(occurredAt, 60 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 60 * 60_000),
      };
    }
    case 'user.two_factor.changed': {
      if (event.targetType !== 'user' || event.targetId === null) return null;
      if (payload.enabled !== false) return null;
      return {
        topic: 'ACCOUNT_SECURITY',
        kind: 'two_factor.disabled',
        outcome: 'DISABLED',
        serverId: null,
        userId: event.targetId,
        occurredAt,
        coalesceKey: `security:${event.targetId}:two_factor:${bucket(occurredAt, 15 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 15 * 60_000),
      };
    }
    case 'auth.session.revoked': {
      if (event.targetType !== 'user' || event.targetId === null) return null;
      const scope = str(payload, 'scope');
      if (scope !== 'admin_password_reset' && scope !== 'password_change') return null;
      return {
        topic: 'ACCOUNT_SECURITY',
        kind: 'session.revoked',
        outcome: scope === 'admin_password_reset' ? 'ADMIN_RESET' : 'PASSWORD_CHANGED',
        serverId: null,
        userId: event.targetId,
        occurredAt,
        coalesceKey: `security:${event.targetId}:session:${bucket(occurredAt, 15 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 15 * 60_000),
      };
    }
    case 'user.role.changed': {
      if (event.targetType !== 'user' || event.targetId === null) return null;
      if (str(payload, 'from') === null || str(payload, 'to') === null) return null;
      if (str(payload, 'from') === str(payload, 'to')) return null;
      return {
        topic: 'ACCOUNT_SECURITY',
        kind: 'role.changed',
        outcome: 'CHANGED',
        serverId: null,
        userId: event.targetId,
        occurredAt,
        coalesceKey: `security:${event.targetId}:role:${bucket(occurredAt, 15 * 60_000)}`,
        coalesceUntil: new Date(occurredAt.getTime() + 15 * 60_000),
      };
    }
    default:
      return null;
  }
};
