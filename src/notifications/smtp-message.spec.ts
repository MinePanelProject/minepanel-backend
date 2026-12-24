import {
  SMTP_MESSAGE_MAX_BYTES,
  buildNotificationMessage,
  buildVerificationMessage,
} from './smtp-message';

describe('fixed SMTP message rendering', () => {
  const base = {
    deliveryId: 'b6f1c9c2-2a1f-4b73-8a7e-0c5b1d0a9c11',
    from: 'notify@example.com',
    to: 'user@example.com',
    preferencesUrl: 'https://panel.example.com/notifications/preferences',
  };

  it('renders a bounded fixed plain-text notification without server or actor data', () => {
    const message = buildNotificationMessage({
      ...base,
      topic: 'SERVER_LIFECYCLE',
      outcome: 'RUNNING',
      occurredAt: new Date('2026-12-24T10:00:00Z'),
    }).toString('utf8');
    expect(message).toContain('From: <notify@example.com>');
    expect(message).toContain('To: <user@example.com>');
    expect(message).toContain('Subject: MinePanel server status update');
    expect(message).toContain(`Message-ID: <${base.deliveryId}@example.com>`);
    expect(message).toContain('started and is running');
    expect(message).toContain('https://panel.example.com/notifications/preferences');
    expect(message).toContain('Content-Type: text/plain; charset=utf-8');
    expect(Buffer.byteLength(message, 'utf8')).toBeLessThanOrEqual(SMTP_MESSAGE_MAX_BYTES);
    expect(message.split('\r\n\r\n')[1]).not.toMatch(/[^\r\n]+@|server-?id|AccessToken/iu);
  });

  it('falls back to generic copy for unknown topics or outcomes', () => {
    const message = buildNotificationMessage({
      ...base,
      topic: 'UNKNOWN_TOPIC',
      outcome: 'SOMETHING_ELSE',
      occurredAt: new Date('2026-12-24T10:00:00Z'),
    }).toString('utf8');
    expect(message).toContain('Subject: MinePanel notification');
    expect(message).not.toContain('UNKNOWN_TOPIC');
    expect(message).not.toContain('SOMETHING_ELSE');
  });

  it('includes the one-time code only in the verification body', () => {
    const message = buildVerificationMessage({
      ...base,
      code: 'ABCD-EFGH-JKLM',
      expiresMinutes: 15,
      now: new Date('2026-12-24T10:00:00Z'),
    }).toString('utf8');
    const splitAt = message.indexOf('\r\n\r\n');
    const headers = message.slice(0, splitAt);
    const body = message.slice(splitAt + 4);
    expect(headers).toContain('Subject: MinePanel email verification code');
    expect(headers).not.toContain('ABCD-EFGH-JKLM');
    expect(body).toContain('ABCD-EFGH-JKLM');
    expect(body).toContain('valid for 15 minutes');
    expect(body).not.toMatch(/token=|access_token/u);
  });

  it('rejects CR/LF injection through delivery and address fields', () => {
    expect(() =>
      buildNotificationMessage({
        ...base,
        to: 'user@example.com\r\nBcc: x@example.com',
        topic: 'SERVER_LIFECYCLE',
        outcome: 'RUNNING',
        occurredAt: new Date(),
      }),
    ).toThrow();
    expect(() =>
      buildVerificationMessage({
        ...base,
        deliveryId: 'id\r\nX-Injected: 1',
        code: 'ABCD-EFGH-JKLM',
        expiresMinutes: 15,
        now: new Date(),
      }),
    ).toThrow();
  });
});
