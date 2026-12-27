#!/usr/bin/env bun
// Host-only operator maintenance command for Item 14 extensions (flag-off).
//
// Verbs: enroll | rebaseline | retire | tombstone | drain. Run from the
// version-matched repository checkout as the host operator (root for custody,
// a separate owner/break-glass database URL for audited DB actions). Never the
// API/runtime database role. No HTTP route, no daemon and no enablement: the
// extension flags stay false and `drain` refuses `WRITES_DISABLED` while the
// effective write path is not installed. See docs/deployment.md and
// docs/extensions.md for the runbook, preconditions and rollback expectations.
import { runExtensionsMaintenanceCli } from '../src/extensions/extensions-maintenance-cli.ts';

const code = await runExtensionsMaintenanceCli(process.argv.slice(2), {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
process.exitCode = code;
