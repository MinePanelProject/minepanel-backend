// Node-side fixture host for the Bun SMTP STARTTLS check. Bun 1.3.14 cannot
// complete server-side STARTTLS wrapping via node:tls, so this helper runs the
// existing real-socket fixture under Node while the production transport runs
// under Bun. Line-delimited JSON on stdin/stdout.
import readline from 'node:readline';
import { startSmtpFixture } from '../test/support/smtp-fixture.ts';

let fixture = null;
const rl = readline.createInterface({ input: process.stdin });
const reply = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

rl.on('line', async (line) => {
  try {
    const command = JSON.parse(line);
    if (command.action === 'start') {
      fixture = await startSmtpFixture(command.options);
      reply({ ok: true, port: fixture.port, certPem: fixture.certPem });
      return;
    }
    if (command.action === 'reset' && fixture !== null) {
      fixture.reset();
      reply({ ok: true });
      return;
    }
    if (command.action === 'transcript' && fixture !== null) {
      reply({ ok: true, transcript: fixture.transcript() });
      return;
    }
    if (command.action === 'close') {
      if (fixture !== null) await fixture.close();
      reply({ ok: true });
      process.exit(0);
    }
    reply({ ok: false, error: 'unknown_command' });
  } catch (error) {
    reply({ ok: false, error: error instanceof Error ? error.message : String(error) });
  }
});
