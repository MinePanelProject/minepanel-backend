#!/usr/bin/env bun
// Production-runtime (Bun) fake-peer TLS proof for the SMTP transport adapter.
// Uses real local TCP/TLS sockets via test/support/smtp-fixture.ts; no network
// beyond loopback and no real relay credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startSmtpFixture } from '../test/support/smtp-fixture.ts';
import { sendSmtp } from '../src/notifications/smtp-transport.ts';

const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 }];
const MESSAGE = Buffer.from(
  [
    'From: <notify@example.com>',
    'To: <user@example.com>',
    'Subject: MinePanel test',
    'Message-ID: <delivery-1@example.com>',
    '',
    'Hello,',
    '.leading dot line',
    'bye',
    '',
  ].join('\r\n'),
  'utf8',
);
const EXPECTED_MESSAGE = MESSAGE.toString('utf8').replace(/\r\n$/u, '');

const request = (fixture, overrides = {}) => ({
  host: 'relay.test.invalid',
  port: fixture.port,
  implicitTls: true,
  allowedIps: LOOPBACK,
  from: 'notify@example.com',
  to: 'user@example.com',
  username: 'relay-user',
  password: 'relay-pass',
  caPem: fixture.certPem,
  message: MESSAGE,
  deadlineMs: 4000,
  resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
  ...overrides,
});

const cases = [];
const record = (name, details) => {
  cases.push({ name, ok: true, ...details });
  console.log(JSON.stringify({ case: name, ok: true, ...details }));
};

const withFixture = async (options, fn) => {
  const fixture = await startSmtpFixture(options);
  try {
    await fn({
      port: fixture.port,
      certPem: fixture.certPem,
      transcript: async () => fixture.transcript(),
      close: () => fixture.close(),
    });
  } finally {
    await fixture.close();
  }
};

// Bun 1.3.14 cannot wrap an accepted server socket for STARTTLS via node:tls;
// host the fixture under Node while the production transport stays on Bun.
const startNodePeerFixture = async (options) => {
  const child = spawn(
    'node',
    [
      '--experimental-strip-types',
      '--no-warnings',
      fileURLToPath(new URL('./smtp-fixture-node-peer.mjs', import.meta.url)),
    ],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const pending = [];
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const resolve = pending.shift();
    if (resolve !== undefined) resolve(JSON.parse(line));
  });
  const send = (command) =>
    new Promise((resolve) => {
      pending.push(resolve);
      child.stdin.write(`${JSON.stringify(command)}\n`);
    });
  const started = await send({ action: 'start', options });
  if (!started.ok) throw new Error(started.error ?? 'fixture_start_failed');
  return {
    port: started.port,
    certPem: started.certPem,
    transcript: async () => {
      const response = await send({ action: 'transcript' });
      if (!response.ok) throw new Error(response.error ?? 'transcript_failed');
      return response.transcript;
    },
    close: async () => {
      await send({ action: 'close' });
      child.kill();
    },
  };
};

const withNodeFixture = async (options, fn) => {
  const fixture = await startNodePeerFixture(options);
  try {
    await fn(fixture);
  } finally {
    await fixture.close();
  }
};

const run = async () => {
  await withFixture(
    { implicitTls: true, auth: { username: 'relay-user', password: 'relay-pass' } },
    async (fixture) => {
      const outcome = await sendSmtp(request(fixture));
      assert.deepEqual(outcome, { status: 'DELIVERED' });
      const transcript = await fixture.transcript();
      assert.equal(transcript.sni, 'relay.test.invalid');
      assert.match(transcript.tlsVersion ?? '', /^TLSv1\.[23]$/u);
      assert.equal(transcript.authMechanism, 'PLAIN');
      assert.equal(transcript.authOk, true);
      assert.equal(transcript.plaintextAuthSeen, false);
      assert.deepEqual(transcript.mailFrom, ['<notify@example.com>']);
      assert.deepEqual(transcript.rcptTo, ['<user@example.com>']);
      assert.equal(transcript.dataCount, 1);
      assert.equal(transcript.message, EXPECTED_MESSAGE);
      record('implicit_tls_direct_ip_sni_one_rcpt_exact_dotted_payload', {
        tlsVersion: transcript.tlsVersion,
        sni: transcript.sni,
        rcptTo: transcript.rcptTo.length,
        dataCount: transcript.dataCount,
      });
    },
  );

  await withNodeFixture(
    { implicitTls: false, auth: { username: 'relay-user', password: 'relay-pass' } },
    async (fixture) => {
      const outcome = await sendSmtp(request(fixture, { implicitTls: false }));
      assert.deepEqual(outcome, { status: 'DELIVERED' });
      const transcript = await fixture.transcript();
      assert.equal(transcript.starttls, true);
      assert.equal(transcript.plaintextAuthSeen, false);
      assert.equal(transcript.authOk, true);
      assert.match(transcript.tlsVersion ?? '', /^TLSv1\.[23]$/u);
      assert.equal(transcript.dataCount, 1);
      assert.equal(transcript.rcptTo.length, 1);
      record('mandatory_starttls_before_auth', {
        starttls: transcript.starttls,
        tlsVersion: transcript.tlsVersion,
      });
    },
  );

  await withFixture({ implicitTls: true, certNames: ['other.test.invalid'] }, async (fixture) => {
    const outcome = await sendSmtp(request(fixture));
    assert.deepEqual(outcome, { status: 'FAILED', reason: 'tls_certificate' });
    const transcript = await fixture.transcript();
    assert.equal(transcript.authMechanism, null);
    assert.equal(transcript.plaintextAuthSeen, false);
    assert.deepEqual(transcript.mailFrom, []);
    assert.deepEqual(transcript.rcptTo, []);
    record('peer_name_failure_before_auth', { outcome: outcome.reason });
  });

  await withFixture({ implicitTls: true }, async (fixture) => {
    const mixed = await sendSmtp(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
        resolveHost: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    );
    assert.deepEqual(mixed, { status: 'FAILED', reason: 'relay_not_approved' });
    const unlisted = await sendSmtp(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
        resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      }),
    );
    assert.deepEqual(unlisted, { status: 'FAILED', reason: 'relay_not_approved' });
    const unresolved = await sendSmtp(
      request(fixture, {
        resolveHost: async () => {
          throw new Error('nxdomain');
        },
      }),
    );
    assert.deepEqual(unresolved, { status: 'RETRY', reason: 'dns_unresolved' });
    assert.equal((await fixture.transcript()).connections, 0);
    record('mixed_or_unlisted_dns_never_dials', { connections: 0 });
  });

  await withFixture({ implicitTls: true, mode: 'tempfail_data' }, async (fixture) => {
    const outcome = await sendSmtp(request(fixture));
    assert.deepEqual(outcome, { status: 'RETRY', reason: 'data_transient' });
    assert.equal((await fixture.transcript()).dataCount, 1);
    record('four_xx_after_data_is_retry', { outcome: outcome.reason });
  });

  await withFixture({ implicitTls: true, mode: 'drop_after_data' }, async (fixture) => {
    const outcome = await sendSmtp(request(fixture));
    assert.deepEqual(outcome, { status: 'UNKNOWN', reason: 'data_ambiguous' });
    assert.equal((await fixture.transcript()).dataCount, 1);
    record('drop_after_data_is_unknown', { outcome: outcome.reason });
  });

  const silentServer = async () => {
    const sockets = new Set();
    let closed = 0;
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => {
        sockets.delete(socket);
        closed += 1;
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    return {
      port,
      closed: () => closed,
      close: async () => {
        for (const socket of sockets) socket.destroy();
        await new Promise((resolve) => server.close(resolve));
      },
    };
  };
  const waitClosed = async (server, timeoutMs = 1500) => {
    const deadline = Date.now() + timeoutMs;
    while (server.closed() === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };

  const deadlineServer = await silentServer();
  try {
    const outcome = await sendSmtp({
      host: 'relay.test.invalid',
      port: deadlineServer.port,
      implicitTls: true,
      allowedIps: LOOPBACK,
      from: 'notify@example.com',
      to: 'user@example.com',
      username: null,
      password: null,
      caPem: null,
      message: MESSAGE,
      deadlineMs: 250,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    assert.deepEqual(outcome, { status: 'RETRY', reason: 'deadline' });
    await waitClosed(deadlineServer);
    assert.equal(deadlineServer.closed(), 1);
    record('deadline_during_tls_handshake_destroys_socket', {
      outcome: outcome.reason,
      serverSocketsClosed: deadlineServer.closed(),
    });
  } finally {
    await deadlineServer.close();
  }

  const abortServer = await silentServer();
  try {
    const controller = new AbortController();
    const pending = sendSmtp({
      host: 'relay.test.invalid',
      port: abortServer.port,
      implicitTls: true,
      allowedIps: LOOPBACK,
      from: 'notify@example.com',
      to: 'user@example.com',
      username: null,
      password: null,
      caPem: null,
      message: MESSAGE,
      deadlineMs: 5000,
      signal: controller.signal,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    setTimeout(() => controller.abort(), 100);
    const outcome = await pending;
    assert.deepEqual(outcome, { status: 'RETRY', reason: 'aborted' });
    await waitClosed(abortServer);
    assert.equal(abortServer.closed(), 1);
    record('abort_during_tls_handshake_destroys_socket', {
      outcome: outcome.reason,
      serverSocketsClosed: abortServer.closed(),
    });
  } finally {
    await abortServer.close();
  }

  console.log(
    JSON.stringify({
      ok: true,
      runtime: `bun ${Bun.version}`,
      caseCount: cases.length,
      cases: cases.map((entry) => entry.name),
    }),
  );
};

try {
  await run();
} catch (error) {
  console.error(
    JSON.stringify({
      ok: false,
      runtime: `bun ${Bun.version}`,
      error: error instanceof Error ? error.message : String(error),
    }),
  );
  process.exitCode = 1;
}
