#!/usr/bin/env bun

// Normal CI/release build gate for the sealed-enrollment build seam (B2.1).
// The tracked generated module and its compiled dist module must both be the
// empty frozen placeholder; no canary enrollment may enter a normal artifact.

import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const sourcePath = path.join(
  root,
  'src/player-management/evidence/sealed-enrollment.generated.ts',
);
const distPath = path.join(
  root,
  'dist/src/player-management/evidence/sealed-enrollment.generated.js',
);

const FORBIDDEN = [
  'enrollmentId',
  'enrollmentRevision',
  'approvedAtEpochMs',
  'expiresAtEpochMs',
  'profileConfigDigest',
  'startupEnvelopeDigest',
  'portableProfile',
];

const checkFile = (filePath, kind) => {
  if (!existsSync(filePath)) {
    if (kind === 'dist') return null;
    throw new Error(`missing sealed-enrollment source module: ${filePath}`);
  }
  const content = readFileSync(filePath, 'utf8');
  if (!content.includes("minepanel.sealed-enrollment.generated.v1")) {
    throw new Error(`${kind} sealed-enrollment module has wrong schema tag`);
  }
  if (!/SEALED_ENROLLMENT_INPUTS[^=]*=\s*(?:Object\.freeze\()?\[/.test(content)) {
    throw new Error(`${kind} sealed-enrollment module does not export the inputs array`);
  }
  if (!/Object\.freeze\(\[\]\)/.test(content) && kind === 'source') {
    throw new Error('normal source sealed-enrollment module must be Object.freeze([])');
  }
  if (kind === 'dist' && !/Object\.freeze\(\[\]\)/.test(content)) {
    throw new Error('normal dist sealed-enrollment module must contain Object.freeze([])');
  }
  for (const marker of FORBIDDEN) {
    if (content.includes(marker)) {
      throw new Error(`${kind} sealed-enrollment module contains canary marker: ${marker}`);
    }
  }
  return {
    path: filePath,
    sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
  };
};

const source = checkFile(sourcePath, 'source');
const dist = checkFile(distPath, 'dist');
if (source !== null) {
  process.stdout.write(`sealed-enrollment source ok sha256=${source.sha256}\n`);
}
if (dist !== null) {
  process.stdout.write(`sealed-enrollment dist ok sha256=${dist.sha256}\n`);
} else {
  process.stdout.write('sealed-enrollment dist module not built yet\n');
}
process.stdout.write('normal sealed-enrollment build gate satisfied\n');
