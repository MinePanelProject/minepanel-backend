import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  PANEL_VERSION_FALLBACK,
  parsePanelVersion,
  readPackageVersion,
  resolvePanelVersion,
} from './panel-version';

describe('panel version resolution', () => {
  it('reads the package.json version as the single source', () => {
    const raw = readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8');
    expect(readPackageVersion()).toBe(parsePanelVersion(raw));
    expect(PANEL_VERSION_FALLBACK).toBe(parsePanelVersion(raw));
  });

  it('prefers a non-empty trimmed PANEL_VERSION override', () => {
    expect(resolvePanelVersion(' 2.3.4 ')).toBe('2.3.4');
    expect(resolvePanelVersion('')).toBe(PANEL_VERSION_FALLBACK);
    expect(resolvePanelVersion('   ')).toBe(PANEL_VERSION_FALLBACK);
    expect(resolvePanelVersion(undefined)).toBe(PANEL_VERSION_FALLBACK);
  });

  it('falls back to the package version when the override is not a version string', () => {
    expect(resolvePanelVersion('<script>alert(1)</script>')).toBe(PANEL_VERSION_FALLBACK);
    expect(resolvePanelVersion('x'.repeat(65))).toBe(PANEL_VERSION_FALLBACK);
    expect(resolvePanelVersion('2.0.0-rc.1+build.7')).toBe('2.0.0-rc.1+build.7');
  });

  it('rejects malformed package manifests', () => {
    expect(() => parsePanelVersion('{"version":"1.0"}')).toThrow('Invalid package.json version');
    expect(() => parsePanelVersion('{"version":" 1.0.0"}')).toThrow('Invalid package.json version');
    expect(() => parsePanelVersion('{"name":"x"}')).toThrow('Invalid package.json version');
    expect(() => parsePanelVersion('not-json')).toThrow();
  });
});
