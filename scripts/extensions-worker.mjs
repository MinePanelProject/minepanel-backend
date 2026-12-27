#!/usr/bin/env bun
// Host-only long-lived worker process for Item 14 extensions (flag-off).
//
// Runs a bounded loop of the durable drain + watchdog pass using the same
// operator environment and write-path gate as `extensions-maintenance drain`.
// Single-instance through a PostgreSQL session advisory lock; SIGTERM/SIGINT
// stop after the in-flight pass settles. It refuses `WRITES_DISABLED` while
// the effective extension write path is not installed; the extension flags
// stay false and no HTTP route or enablement is added here. See
// docs/deployment.md (systemd unit) and docs/extensions.md for the runbook.
import { runExtensionsWorkerCli } from '../src/extensions/extensions-worker-cli.ts';

const code = await runExtensionsWorkerCli(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
process.exitCode = code;
