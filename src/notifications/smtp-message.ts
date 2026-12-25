import { hasForbiddenControl } from './email-address';

export const SMTP_MESSAGE_MAX_BYTES = 4096;

const CRLF = '\r\n';

const OUTCOME_TEXT = {
  RUNNING: 'started and is running',
  STOPPED: 'stopped',
  ERROR: 'entered an error state',
  SUCCEEDED: 'completed successfully',
  FAILED: 'failed',
  AMBIGUOUS: 'ended with an uncertain result',
  NEEDS_ROLLBACK: 'requires a rollback',
  ROLLED_BACK: 'was rolled back',
  SKIPPED: 'was skipped',
  CANCELLED: 'was cancelled',
  DISABLED: 'was disabled',
  ADMIN_RESET: 'was reset by an administrator',
  PASSWORD_CHANGED: 'was changed',
  CHANGED: 'changed',
} satisfies Record<string, string>;

const TOPIC_SUBJECT = {
  SERVER_LIFECYCLE: 'MinePanel server status update',
  BACKUP_RESTORE: 'MinePanel backup or restore update',
  SCHEDULER_OUTCOMES: 'MinePanel scheduled task update',
  ACCOUNT_SECURITY: 'MinePanel account security notice',
} satisfies Record<string, string>;

const TOPIC_INTRO = {
  SERVER_LIFECYCLE: 'A server you subscribed to reported a status change',
  BACKUP_RESTORE: 'A backup or restore you subscribed to reported an update',
  SCHEDULER_OUTCOMES: 'A scheduled task you subscribed to reported an outcome',
  ACCOUNT_SECURITY: 'Your account reported a security change',
} satisfies Record<string, string>;

const lookupText = <T extends Record<string, string>>(
  table: T,
  key: string,
  fallback: string,
): string => (Object.hasOwn(table, key) ? table[key] : fallback);

const FOOTER =
  'You receive this email because you enabled email notifications in MinePanel. ' +
  'Open your notification preferences to review or turn them off.';

export const assertSingleLine = (value: string, label: string): string => {
  if (value.length === 0 || hasForbiddenControl(value)) {
    throw new Error(`invalid ${label}`);
  }
  return value;
};

const dateHeader = (at: Date): string => at.toUTCString();

const assemble = (
  deliveryId: string,
  from: string,
  to: string,
  subject: string,
  date: Date,
  fromDomain: string,
  bodyLines: string[],
): Buffer => {
  const messageId = `<${deliveryId}@${fromDomain}>`;
  const body = bodyLines.join(CRLF);
  const headers = [
    `From: <${from}>`,
    `To: <${to}>`,
    `Subject: ${subject}`,
    `Date: ${dateHeader(date)}`,
    `Message-ID: ${messageId}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    'Auto-Submitted: auto-generated',
  ];
  const raw = `${headers.join(CRLF)}${CRLF}${CRLF}${body}${CRLF}`;
  const bytes = Buffer.from(raw, 'utf8');
  if (bytes.length > SMTP_MESSAGE_MAX_BYTES) throw new Error('smtp message exceeds size bound');
  return bytes;
};

const fromDomain = (from: string): string => from.slice(from.indexOf('@') + 1);

export interface NotificationMessageInput {
  deliveryId: string;
  from: string;
  to: string;
  topic: string;
  outcome: string;
  occurredAt: Date;
  preferencesUrl: string;
}

export const buildNotificationMessage = (input: NotificationMessageInput): Buffer => {
  const knownTopic = Object.hasOwn(TOPIC_SUBJECT, input.topic);
  const topic = knownTopic ? input.topic : '';
  const subject = lookupText(TOPIC_SUBJECT, topic, 'MinePanel notification');
  const intro = lookupText(TOPIC_INTRO, topic, 'A subscribed resource reported an update');
  const outcomeText = lookupText(
    OUTCOME_TEXT,
    input.outcome,
    'changed to an unrecognised but bounded state',
  );
  const lines = [
    'Hello,',
    '',
    `${intro}: ${outcomeText}.`,
    '',
    'Open MinePanel to view the details in your notification inbox:',
    input.preferencesUrl,
    '',
    FOOTER,
  ];
  return assemble(
    assertSingleLine(input.deliveryId, 'delivery id'),
    assertSingleLine(input.from, 'sender'),
    assertSingleLine(input.to, 'recipient'),
    subject,
    input.occurredAt,
    fromDomain(input.from),
    lines,
  );
};

export interface VerificationMessageInput {
  deliveryId: string;
  from: string;
  to: string;
  code: string;
  expiresMinutes: number;
  preferencesUrl: string;
  now: Date;
}

export const buildVerificationMessage = (input: VerificationMessageInput): Buffer => {
  const lines = [
    'Hello,',
    '',
    'Use this one-time code to verify your email address for MinePanel notifications:',
    '',
    input.code,
    '',
    `The code is valid for ${input.expiresMinutes} minutes and can be used once.`,
    'If you did not request it, you can ignore this message.',
    '',
    'Manage your notification preferences in MinePanel:',
    input.preferencesUrl,
  ];
  return assemble(
    assertSingleLine(input.deliveryId, 'delivery id'),
    assertSingleLine(input.from, 'sender'),
    assertSingleLine(input.to, 'recipient'),
    'MinePanel email verification code',
    input.now,
    fromDomain(input.from),
    lines,
  );
};
