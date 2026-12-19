import type { EventActor } from 'src/common/event-record';

/**
 * Centralized audit action, target-type and system-event vocabulary.
 * Every value must match EVENT_CODE_PATTERN (lowercase machine code).
 */
export const AUDIT_ACTIONS = {
  setupAdminBootstrap: 'setup.admin.bootstrap',
  authRegister: 'auth.register',
  authLogin: 'auth.login',
  authLoginTwoFactor: 'auth.login.two_factor',
  authOAuthLogin: 'auth.oauth.login',
  authOAuthLink: 'auth.oauth.link',
  authLogout: 'auth.logout',
  authLogoutAll: 'auth.logout.all',
  authSessionRevoke: 'auth.session.revoke',
  authProfileUpdate: 'auth.profile.update',
  authPasswordUpdate: 'auth.password.update',
  authTwoFactorSetup: 'auth.2fa.setup',
  authTwoFactorConfirm: 'auth.2fa.confirm',
  authTwoFactorDisable: 'auth.2fa.disable',
  adminUserStatusUpdate: 'admin.user.status.update',
  adminUserRoleUpdate: 'admin.user.role.update',
  adminPasswordReset: 'admin.user.password.reset',
  adminTwoFactorRemove: 'admin.user.2fa.remove',
  adminPermissionGrant: 'admin.mod_permission.grant',
  adminPermissionRevoke: 'admin.mod_permission.revoke',
  serverCreate: 'server.create',
  serverStart: 'server.start',
  serverStop: 'server.stop',
  serverRestart: 'server.restart',
  serverDelete: 'server.delete',
  serverConsoleDispatch: 'server.console.dispatch',
  serverConsoleExecute: 'server.console.execute',
  serverConsoleStreamStarted: 'server.console.stream.started',
  serverConsoleStreamStopped: 'server.console.stream.stopped',
  serverFsDispatch: 'server.fs.dispatch',
  serverBackupCreate: 'server.backup.create',
  serverBackupDownloadStarted: 'server.backup.download.started',
  serverBackupDownloadFinished: 'server.backup.download.finished',
  serverBackupArtifactQuarantined: 'server.backup.artifact.quarantined',
  serverBackupRestore: 'server.backup.restore',
  serverBackupRestoreRollback: 'server.backup.restore.rollback',
  serverBackupRestoreApproveStart: 'server.backup.restore.approve_start',
  serverReconcile: 'server.reconcile',
  serverCreateCompensate: 'server.create.compensate',
  serverLifecycleTransition: 'server.lifecycle.transition',
  serverAccessRequest: 'server.access.request',
  serverAccessApprove: 'server.access.approve',
  serverAccessRevoke: 'server.access.revoke',
} as const;

export const AUDIT_TARGET_TYPES = {
  setup: 'setup',
  user: 'user',
  session: 'session',
  modPermission: 'mod_permission',
  server: 'server',
  serverAccess: 'server_access',
} as const;

export const SYSTEM_EVENT_TYPES = {
  setupCompleted: 'setup.completed',
  userRegistered: 'user.registered',
  userStatusChanged: 'user.status.changed',
  userRoleChanged: 'user.role.changed',
  userTwoFactorChanged: 'user.two_factor.changed',
  modPermissionGranted: 'mod.permission.granted',
  modPermissionRevoked: 'mod.permission.revoked',
  serverStatusChanged: 'server.status.changed',
  serverConsoleCompleted: 'server.console.completed',
  serverDeleted: 'server.deleted',
  serverAccessRequested: 'server.access.requested',
  serverAccessApproved: 'server.access.approved',
  serverAccessRevoked: 'server.access.revoked',
  authSessionRevoked: 'auth.session.revoked',
  serverBackupStatusChanged: 'server.backup.status.changed',
  serverBackupRestoreStatusChanged: 'server.backup.restore.status.changed',
} as const;

export const userActor = (userId: string): EventActor => ({ type: 'USER', id: userId });

export const serverAccessTargetId = (serverId: string, userId: string): string =>
  `${serverId}:${userId}`;
