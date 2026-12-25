#!/usr/bin/env bun
// Production-runtime (Bun) fake-peer TLS proof for the HTTPS webhook transport.
// Uses real local TLS sockets via test/support/https-fixture.ts; no network
// beyond loopback, no real receiver credentials.
import assert from 'node:assert/strict';
import net from 'node:net';
import { sendWebhook } from '../src/notifications/https-transport.ts';
import {
  buildWebhookBody,
  buildWebhookHeaders,
  verifyWebhookSignature,
} from '../src/notifications/webhook-message.ts';
import { startHttpsFixture } from '../test/support/https-fixture.ts';

const LOOPBACK = [{ address: '127.0.0.1', prefix: 32, family: 4 }];
const SECRET = 'bun-fake-peer-hmac-secret-0123456789abcdef0123456789';
const DELIVERY_ID = '33333333-3333-4333-8333-333333333333';
const BODY = buildWebhookBody({
  deliveryId: DELIVERY_ID,
  topic: 'SERVER_LIFECYCLE',
  kind: 'status.running',
  outcome: 'RUNNING',
  occurredAt: new Date('2026-12-25T00:00:00.000Z'),
  serverId: '44444444-4444-4444-8444-444444444444',
});
assert.ok(BODY !== null);
const TIMESTAMP = 1_798_000_000;
const HEADERS = buildWebhookHeaders({
  secret: SECRET,
  timestamp: TIMESTAMP,
  deliveryId: DELIVERY_ID,
  keyId: 'key-1',
  body: BODY,
});

const request = (fixture, overrides = {}) => ({
  host: 'hooks.test.invalid',
  path: '/hook/minepanel',
  allowedIps: LOOPBACK,
  caPem: fixture.certPem,
  body: BODY,
  headers: HEADERS,
  port: fixture.port,
  deadlineMs: 4000,
  resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
  ...overrides,
});

const cases = [];
const record = (name, details) => {
  cases.push({ name, ...details });
  console.log(JSON.stringify({ case: name, ok: true, ...details }));
};

const withFixture = async (options, fn) => {
  const fixture = await startHttpsFixture(options);
  try {
    await fn(fixture);
  } finally {
    await fixture.close();
  }
};

const run = async () => {
  await withFixture({}, async (fixture) => {
    const outcome = await sendWebhook(request(fixture));
    assert.deepEqual(outcome, { status: 'DELIVERED' });
    const transcript = fixture.transcript();
    assert.equal(transcript.requests, 1);
    assert.equal(transcript.methods[0], 'POST');
    assert.equal(transcript.paths[0], '/hook/minepanel');
    assert.equal(transcript.sni, 'hooks.test.invalid');
    assert.match(transcript.tlsVersion ?? '', /^TLSv1\.[23]$/u);
    const sent = transcript.headers[0] ?? {};
    assert.equal(sent['content-type'], 'application/json; charset=utf-8');
    assert.equal(sent['content-length'], String(BODY.length));
    assert.equal(sent['idempotency-key'], DELIVERY_ID);
    assert.equal(sent['x-minepanel-delivery-id'], DELIVERY_ID);
    assert.equal(sent['x-minepanel-timestamp'], String(TIMESTAMP));
    assert.equal(sent['x-minepanel-key-id'], 'key-1');
    const signature = (sent['x-minepanel-signature'] ?? '').replace(/^v1=/u, '');
    assert.equal(
      verifyWebhookSignature(
        {
          secret: SECRET,
          timestamp: TIMESTAMP,
          deliveryId: DELIVERY_ID,
          keyId: 'key-1',
          body: Buffer.from(transcript.bodies[0] ?? '', 'utf8'),
        },
        signature,
      ),
      true,
    );
    assert.equal(
      verifyWebhookSignature(
        {
          secret: `${SECRET}-wrong`,
          timestamp: TIMESTAMP,
          deliveryId: DELIVERY_ID,
          keyId: 'key-1',
          body: Buffer.from(transcript.bodies[0] ?? '', 'utf8'),
        },
        signature,
      ),
      false,
    );
    assert.equal(transcript.bodies[0], BODY.toString('utf8'));
    record('pinned_tls_hmac_signature_exact_body_headers', {
      tlsVersion: transcript.tlsVersion,
      sni: transcript.sni,
      bodyBytes: BODY.length,
    });
  });

  await withFixture({ certNames: ['other.test.invalid'] }, async (fixture) => {
    const outcome = await sendWebhook(request(fixture));
    assert.deepEqual(outcome, { status: 'FAILED', reason: 'tls_certificate' });
    assert.equal(fixture.transcript().requests, 0);
    record('certificate_name_failure_before_request', { requests: 0 });
  });

  await withFixture({}, async (fixture) => {
    const mixed = await sendWebhook(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
        resolveHost: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    );
    assert.deepEqual(mixed, { status: 'FAILED', reason: 'address_not_approved' });
    const unlisted = await sendWebhook(
      request(fixture, {
        allowedIps: [{ address: '8.8.8.8', prefix: 32, family: 4 }],
      }),
    );
    assert.deepEqual(unlisted, { status: 'FAILED', reason: 'address_not_approved' });
    assert.equal(fixture.transcript().connections, 0);
    record('mixed_or_unlisted_dns_never_dials', { connections: 0 });
  });

  await withFixture({ mode: 'redirect' }, async (fixture) => {
    const outcome = await sendWebhook(request(fixture));
    assert.deepEqual(outcome, { status: 'FAILED', reason: 'redirect_rejected' });
    assert.equal(fixture.transcript().requests, 1);
    record('redirect_not_followed', { requests: 1 });
  });

  await withFixture({ mode: 'status', status: 400 }, async (fixture) => {
    assert.deepEqual(await sendWebhook(request(fixture)), {
      status: 'FAILED',
      reason: 'http_rejected',
    });
    record('http_4xx_is_terminal_failed', {});
  });

  await withFixture({ mode: 'status', status: 500 }, async (fixture) => {
    assert.deepEqual(await sendWebhook(request(fixture)), {
      status: 'UNKNOWN',
      reason: 'http_server_error',
    });
    record('http_5xx_is_unknown_no_retry', {});
  });

  await withFixture({ mode: 'drop_after_request' }, async (fixture) => {
    assert.deepEqual(await sendWebhook(request(fixture)), {
      status: 'UNKNOWN',
      reason: 'response_ambiguous',
    });
    assert.equal(fixture.transcript().requests, 1);
    record('drop_after_request_is_unknown', { requests: 1 });
  });

  await withFixture({ mode: 'silent' }, async (fixture) => {
    const outcome = await sendWebhook(request(fixture, { deadlineMs: 250 }));
    assert.deepEqual(outcome, { status: 'UNKNOWN', reason: 'deadline' });
    assert.equal(fixture.transcript().requests, 1);
    record('timeout_after_request_is_unknown_and_socket_closed', { requests: 1 });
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
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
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
    const outcome = await sendWebhook({
      host: 'hooks.test.invalid',
      path: '/hook',
      allowedIps: LOOPBACK,
      caPem: null,
      body: BODY,
      headers: HEADERS,
      port: deadlineServer.port,
      deadlineMs: 250,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    assert.deepEqual(outcome, { status: 'RETRY', reason: 'deadline' });
    await waitClosed(deadlineServer);
    assert.equal(deadlineServer.closed(), 1);
    record('deadline_during_tls_handshake_destroys_socket_and_is_pre_effect', {
      serverSocketsClosed: deadlineServer.closed(),
    });
  } finally {
    await deadlineServer.close();
  }

  const abortServer = await silentServer();
  try {
    const controller = new AbortController();
    const pending = sendWebhook({
      host: 'hooks.test.invalid',
      path: '/hook',
      allowedIps: LOOPBACK,
      caPem: null,
      body: BODY,
      headers: HEADERS,
      port: abortServer.port,
      deadlineMs: 5000,
      signal: controller.signal,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    setTimeout(() => controller.abort(), 100);
    assert.deepEqual(await pending, { status: 'RETRY', reason: 'aborted' });
    await waitClosed(abortServer);
    assert.equal(abortServer.closed(), 1);
    record('abort_during_tls_handshake_destroys_socket_and_is_pre_effect', {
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
