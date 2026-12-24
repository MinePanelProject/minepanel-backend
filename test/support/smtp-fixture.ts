import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';

export type FixtureMode =
  | 'accept'
  | 'tempfail_rcpt'
  | 'reject_rcpt'
  | 'tempfail_data'
  | 'drop_after_data'
  | 'no_starttls'
  | 'greeting_421';

export interface SmtpFixtureOptions {
  implicitTls: boolean;
  mode?: FixtureMode;
  certNames?: string[];
  auth?: { username: string; password: string } | null;
}

export interface SmtpTranscript {
  connections: number;
  ehloCount: number;
  starttls: boolean;
  authMechanism: string | null;
  authOk: boolean | null;
  mailFrom: string[];
  rcptTo: string[];
  dataCount: number;
  message: string | null;
  quit: boolean;
  tlsVersion: string | null;
  sni: string | null;
  plaintextAuthSeen: boolean;
}

export interface SmtpFixture {
  port: number;
  certPem: string;
  transcript(): SmtpTranscript;
  reset(): void;
  close(): Promise<void>;
}

const freshTranscript = (): SmtpTranscript => ({
  connections: 0,
  ehloCount: 0,
  starttls: false,
  authMechanism: null,
  authOk: null,
  mailFrom: [],
  rcptTo: [],
  dataCount: 0,
  message: null,
  quit: false,
  tlsVersion: null,
  sni: null,
  plaintextAuthSeen: false,
});

export const makeSelfSignedCert = (
  names: string[],
): { keyPem: string; certPem: string } => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smtp-fixture-cert-'));
  try {
    const keyPath = path.join(dir, 'key.pem');
    const certPath = path.join(dir, 'cert.pem');
    const san = names.map((name) => `DNS:${name}`).join(',');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-subj',
        `/CN=${names[0] ?? 'relay.test.invalid'}`,
        '-addext',
        `subjectAltName=${san}`,
        '-addext',
        'basicConstraints=critical,CA:TRUE',
      ],
      { stdio: 'pipe' },
    );
    return {
      keyPem: fs.readFileSync(keyPath, 'utf8'),
      certPem: fs.readFileSync(certPath, 'utf8'),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

export const startSmtpFixture = async (options: SmtpFixtureOptions): Promise<SmtpFixture> => {
  const mode = options.mode ?? 'accept';
  const certNames = options.certNames ?? ['relay.test.invalid'];
  const { keyPem, certPem } = makeSelfSignedCert(certNames);
  let transcript = freshTranscript();
  let tlsServer: tls.Server | null = null;

  const session = (initialSocket: net.Socket, initiallySecure: boolean, greet = true): void => {
    transcript.connections += 1;
    let socket: net.Socket = initialSocket;
    let secure = initiallySecure;
    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let loginStage: 'none' | 'user' | 'pass' = 'none';
    let loginUser: string | null = null;

    const send = (line: string): void => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };

    const attach = (target: net.Socket): void => {
      target.on('data', onData);
      target.on('error', () => undefined);
    };

    const upgrade = (): void => {
      socket.removeListener('data', onData);
      buffer = '';
      tlsServer?.emit('connection', socket);
    };

    const authMatches = (user: string | null, pass: string | null): boolean => {
      if (options.auth === null) return false;
      if (options.auth === undefined) return true;
      return user === options.auth.username && pass === options.auth.password;
    };

    const handleLine = (line: string): void => {
      if (loginStage !== 'none') {
        const decoded = Buffer.from(line, 'base64').toString('utf8');
        if (loginStage === 'user') {
          loginUser = decoded;
          loginStage = 'pass';
          send('334 UGFzc3dvcmQ6');
          return;
        }
        loginStage = 'none';
        const ok = authMatches(loginUser, decoded);
        transcript.authOk = ok;
        send(ok ? '235 2.7.0 authenticated' : '535 5.7.8 authentication failed');
        return;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('EHLO')) {
        transcript.ehloCount += 1;
        send('250-relay.test.invalid');
        if (!secure && mode !== 'no_starttls') send('250-STARTTLS');
        send('250 AUTH PLAIN LOGIN');
        return;
      }
      if (upper === 'STARTTLS') {
        if (mode === 'no_starttls' || secure) {
          send('502 5.5.1 starttls unavailable');
          return;
        }
        transcript.starttls = true;
        send('220 2.0.0 go ahead');
        upgrade();
        return;
      }
      if (upper.startsWith('AUTH ')) {
        if (!secure) transcript.plaintextAuthSeen = true;
        const parts = line.split(/\s+/u);
        const mechanism = (parts[1] ?? '').toUpperCase();
        transcript.authMechanism = mechanism;
        if (mechanism === 'PLAIN') {
          const payload = Buffer.from(parts[2] ?? '', 'base64')
            .toString('utf8')
            .split('\u0000');
          const ok = authMatches(payload[1] ?? null, payload[2] ?? null);
          transcript.authOk = ok;
          send(ok ? '235 2.7.0 authenticated' : '535 5.7.8 authentication failed');
          return;
        }
        if (mechanism === 'LOGIN') {
          if (options.auth === null) {
            transcript.authOk = false;
            send('535 5.7.8 authentication not available');
            return;
          }
          loginStage = 'user';
          loginUser = null;
          send('334 VXNlcm5hbWU6');
          return;
        }
        send('504 5.5.4 unimplemented mechanism');
        return;
      }
      if (upper.startsWith('MAIL FROM:')) {
        transcript.mailFrom.push(line.slice(10).trim());
        send('250 2.1.0 ok');
        return;
      }
      if (upper.startsWith('RCPT TO:')) {
        transcript.rcptTo.push(line.slice(8).trim());
        if (mode === 'reject_rcpt') {
          send('550 5.1.1 no such recipient');
          return;
        }
        if (mode === 'tempfail_rcpt') {
          send('451 4.3.0 temporary failure');
          return;
        }
        send('250 2.1.5 ok');
        return;
      }
      if (upper === 'DATA') {
        send('354 end data with <CR><LF>.<CR><LF>');
        inData = true;
        dataLines = [];
        return;
      }
      if (upper === 'QUIT') {
        transcript.quit = true;
        send('221 2.0.0 bye');
        socket.end();
        return;
      }
      if (upper === 'RSET' || upper === 'NOOP') {
        send('250 2.0.0 ok');
        return;
      }
      send('502 5.5.1 unrecognized command');
    };

    function onData(chunk: Buffer): void {
      if (secure && transcript.tlsVersion === null) {
        transcript.tlsVersion = (socket as tls.TLSSocket).getProtocol?.() ?? null;
      }
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\r\n');
      while (index >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            transcript.dataCount += 1;
            transcript.message = dataLines.join('\r\n');
            dataLines = [];
            if (mode === 'drop_after_data') {
              socket.destroy();
              return;
            }
            if (mode === 'tempfail_data') {
              send('451 4.3.0 temporary storage failure');
            } else {
              send('250 2.0.0 queued');
            }
          } else {
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
        } else {
          handleLine(line);
        }
        if (socket.destroyed) return;
        index = buffer.indexOf('\r\n');
      }
    }

    attach(initialSocket);
    if (!greet) return;
    if (mode === 'greeting_421') {
      send('421 4.3.2 service unavailable');
    } else {
      send('220 relay.test.invalid ESMTP ready');
    }
  };

  const secureHandler = (socket: tls.TLSSocket): void => {
    transcript.tlsVersion = socket.getProtocol?.() ?? null;
    // SAFETY: Node exposes the SNI name on server-side TLSSocket.
    const servername = (socket as unknown as { servername?: unknown }).servername;
    transcript.sni = typeof servername === 'string' ? servername : null;
    session(socket, true, options.implicitTls);
  };
  tlsServer = tls.createServer(
    { key: keyPem, cert: certPem, minVersion: 'TLSv1.2' },
    secureHandler,
  );
  tlsServer.on('tlsClientError', () => undefined);
  tlsServer.on('error', () => undefined);

  const server = options.implicitTls
    ? tlsServer
    : net.createServer((socket) => session(socket, false));

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    port,
    certPem,
    transcript: () => ({
      ...transcript,
      mailFrom: [...transcript.mailFrom],
      rcptTo: [...transcript.rcptTo],
    }),
    reset: () => {
      transcript = freshTranscript();
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
};
