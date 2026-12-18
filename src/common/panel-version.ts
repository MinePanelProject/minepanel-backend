import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

interface PackageManifest {
  version?: string;
}

export const parsePanelVersion = (rawManifest: string): string => {
  // SAFETY: package.json is a local static manifest; version is validated immediately.
  const manifest = JSON.parse(rawManifest) as PackageManifest;
  const version = manifest.version;
  if (
    typeof version !== 'string' ||
    version.length === 0 ||
    version !== version.trim() ||
    !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/u.test(version)
  ) {
    throw new Error('Invalid package.json version');
  }
  return version;
};

const PANEL_VERSION_OVERRIDE_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/u;

export const readPackageVersion = (): string => {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'package.json'),
    path.resolve(__dirname, '..', '..', '..', 'package.json'),
    path.resolve(process.cwd(), 'package.json'),
  ];
  const manifestPath = candidates.find((candidate) => existsSync(candidate));
  if (manifestPath === undefined) {
    throw new Error('package.json not found');
  }
  return parsePanelVersion(readFileSync(manifestPath, 'utf8'));
};

export const PANEL_VERSION_FALLBACK = readPackageVersion();

export const resolvePanelVersion = (configured: string | undefined): string => {
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (PANEL_VERSION_OVERRIDE_PATTERN.test(trimmed)) {
      return trimmed;
    }
  }
  return PANEL_VERSION_FALLBACK;
};
