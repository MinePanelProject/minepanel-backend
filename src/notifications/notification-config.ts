import fs from 'node:fs';
import net from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { hasForbiddenControl, normalizeMailbox } from './email-address';

export const NOTIFICATIONS_ENABLED_ENV = 'SERVER_NOTIFICATIONS_ENABLED';
export const NOTIFICATIONS_SMTP_ENABLED_ENV = 'SERVER_NOTIFICATIONS_SMTP_ENABLED';
export const NOTIFICATIONS_WEBHOOK_ENABLED_ENV = 'SERVER_NOTIFICATIONS_WEBHOOK_ENABLED';
export const SMTP_HOST_ENV = 'NOTIFICATIONS_SMTP_HOST';
export const SMTP_PORT_ENV = 'NOTIFICATIONS_SMTP_PORT';
export const SMTP_FROM_ENV = 'NOTIFICATIONS_SMTP_FROM';
export const SMTP_ALLOWED_IPS_ENV = 'NOTIFICATIONS_SMTP_ALLOWED_IPS';
export const SMTP_USERNAME_ENV = 'NOTIFICATIONS_SMTP_USERNAME';
export const SMTP_PASSWORD_FILE_ENV = 'NOTIFICATIONS_SMTP_PASSWORD_FILE';
export const SMTP_CA_FILE_ENV = 'NOTIFICATIONS_SMTP_CA_FILE';
export const SMTP_REVISION_ENV = 'NOTIFICATIONS_SMTP_CONFIG_REVISION';
export const PUBLIC_URL_ENV = 'NOTIFICATIONS_PUBLIC_URL';
export const WEBHOOK_BINDINGS_FILE_ENV = 'NOTIFICATIONS_WEBHOOK_BINDINGS_FILE';
export const WEBHOOK_REVISION_ENV = 'NOTIFICATIONS_WEBHOOK_CONFIG_REVISION';

export interface IpRange {
  address: string;
  prefix: number;
  family: 4 | 6;
}

export interface SmtpRelayConfig {
  host: string;
  port: number;
  implicitTls: boolean;
  from: string;
  username: string | null;
  password: string | null;
  caPem: string | null;
  allowedIps: IpRange[];
  revision: string;
  preferencesUrl: string;
}

export interface WebhookBindingConfig {
  id: string;
  userId: string;
  host: string;
  path: string;
  allowedIps: IpRange[];
  secret: string;
  keyId: string;
  caPem: string | null;
}

export interface WebhookSettings {
  revision: string;
  bindings: WebhookBindingConfig[];
}

export interface NotificationsConfig {
  enabled: boolean;
  invalidFlag: boolean;
  smtpEnabled: boolean;
  smtpInvalidFlag: boolean;
  email: boolean;
  smtp: SmtpRelayConfig | null;
  webhookEnabled: boolean;
  webhookInvalidFlag: boolean;
  webhook: boolean;
  webhookConfig: WebhookSettings | null;
  warnings: string[];
}

export const parseNotificationsFlag = (value: string | undefined) => {
  if (value === 'true') return { enabled: true, invalid: false };
  if (value === 'false' || value === undefined) return { enabled: false, invalid: false };
  return { enabled: false, invalid: true };
};

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const REVISION = /^[A-Za-z0-9._-]{1,64}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const WEBHOOK_BINDING_ID = /^[a-z0-9][a-z0-9_-]{0,31}$/u;
const WEBHOOK_KEY_ID = /^[A-Za-z0-9._-]{1,32}$/u;
const WEBHOOK_PATH = /^(?:\/(?:[A-Za-z0-9._~-]+))*\/?$/u;

const isSafeUsername = (value: string): boolean =>
  value.length >= 1 && value.length <= 255 && !hasForbiddenControl(value) && !/\s/u.test(value);

export const isCanonicalHostname = (value: string): boolean => {
  if (value.length === 0 || value.length > 253) return false;
  if (value !== value.trim()) return false;
  if (net.isIP(value) !== 0) return false;
  const labels = value.toLowerCase().split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => HOSTNAME_LABEL.test(label))) return false;
  return !/^[0-9]+$/u.test(labels.at(-1) ?? '');
};

const ipv4ToInt = (address: string): number | null => {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
};

const IPV4_BLOCKED: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const ipv4InRange = (value: number, base: string, prefix: number): boolean => {
  const baseValue = ipv4ToInt(base);
  if (baseValue === null) return false;
  if (prefix === 0) return true;
  const mask = prefix === 32 ? 0xffffffff : (~((1 << (32 - prefix)) - 1) & 0xffffffff) >>> 0;
  return (value & mask) >>> 0 === (baseValue & mask) >>> 0;
};

/** Globally routable unicast IPv4 only; blocks private, loopback, link-local/metadata, CGNAT, documentation, multicast and reserved ranges. */
export const isPublicIpv4 = (address: string): boolean => {
  const value = ipv4ToInt(address);
  if (value === null) return false;
  for (const [base, prefix] of IPV4_BLOCKED) {
    if (ipv4InRange(value, base, prefix)) return false;
  }
  return true;
};

const parseIpv6 = (address: string): number[] | null => {
  if (!address.includes(':')) return null;
  const lower = address.toLowerCase();
  const [headRaw, tailRaw, extra] = lower.split('::');
  if (extra !== undefined) return null;
  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const groups = side.split(':');
    const out: number[] = [];
    for (const [index, group] of groups.entries()) {
      if (group.includes('.')) {
        if (index !== groups.length - 1) return null;
        const v4 = ipv4ToInt(group);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/u.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  if (tailRaw === undefined) {
    const groups = parseSide(headRaw ?? '');
    return groups !== null && groups.length === 8 ? groups : null;
  }
  const head = parseSide(headRaw ?? '');
  const tail = parseSide(tailRaw);
  if (head === null || tail === null) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
};

/** Globally routable unicast IPv6 only; blocks loopback, ULA, link-local, documentation, transition, multicast and IPv4-mapped forms. */
export const isPublicIpv6 = (address: string): boolean => {
  const groups = parseIpv6(address);
  if (groups === null) return false;
  const [g0 = 0, g1 = 0] = groups;
  if (groups.every((group) => group === 0)) return false;
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return false;
  if ((g0 & 0xffc0) === 0xfe80) return false;
  if ((g0 & 0xfe00) === 0xfc00) return false;
  if ((g0 & 0xff00) === 0xff00) return false;
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false;
  if (g0 === 0x2001 && g1 === 0x0000) return false;
  if (g0 === 0x2002) return false;
  if (g0 === 0x0064 && g1 === 0xff9b) return false;
  if (g0 === 0x0100 && g1 === 0) return false;
  if (g0 === 0 && g1 === 0) return false;
  const isMapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMapped) return false;
  return true;
};

export const isPublicIp = (address: string): boolean => {
  const family = net.isIP(address);
  if (family === 4) return isPublicIpv4(address);
  if (family === 6) return isPublicIpv6(address);
  return false;
};

export const parseIpRange = (raw: string): IpRange | null => {
  const value = raw.trim();
  if (value.length === 0) return null;
  const [addressRaw, prefixRaw] = value.split('/');
  const address = (addressRaw ?? '').trim();
  const family = net.isIP(address);
  if (family !== 4 && family !== 6) return null;
  if (!isPublicIp(address)) return null;
  let prefix = family === 4 ? 32 : 128;
  if (prefixRaw !== undefined) {
    if (!/^\d{1,3}$/u.test(prefixRaw)) return null;
    prefix = Number(prefixRaw);
    // Narrow relay allowlists only: at most a /24 IPv4 or /64 IPv6 block.
    const minPrefix = family === 4 ? 24 : 64;
    if (prefix < minPrefix || prefix > (family === 4 ? 32 : 128)) return null;
  }
  return { address: address.toLowerCase(), prefix, family };
};

export const parseAllowedIps = (raw: string): IpRange[] | null => {
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0 || entries.length > 16) return null;
  const out: IpRange[] = [];
  for (const entry of entries) {
    const range = parseIpRange(entry);
    if (range === null) return null;
    out.push(range);
  }
  return out;
};

const currentProcessUid = (): number | null => process.getuid?.() ?? null;

const readPrivateFile = (
  filePath: string,
  maxBytes: number,
): { value: string } | { error: string } => {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return { error: 'file is not readable' };
  }
  if (!stat.isFile()) return { error: 'file is not a regular file' };
  if ((stat.mode & 0o077) !== 0) return { error: 'file permissions are too broad' };
  const uid = currentProcessUid();
  if (uid !== null && stat.uid !== uid)
    return { error: 'file owner does not match the backend user' };
  try {
    const content = fs.readFileSync(filePath, 'utf8').replace(/\r?\n$/u, '');
    if (content.length === 0 || content.length > maxBytes)
      return { error: 'file content is invalid' };
    return { value: content };
  } catch {
    return { error: 'file is not readable' };
  }
};

const readSecretFile = (filePath: string): { value: string } | { error: string } => {
  const file = readPrivateFile(filePath, 1024);
  if ('error' in file) return file;
  if (hasForbiddenControl(file.value)) return { error: 'file content is invalid' };
  return file;
};

const parsePublicUrl = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
  return parsed.origin;
};

const parseSmtpConfig = (
  configService: ConfigService,
  warnings: string[],
): SmtpRelayConfig | null => {
  const rawHost = configService.get<string>(SMTP_HOST_ENV)?.trim() ?? '';
  if (!isCanonicalHostname(rawHost)) {
    warnings.push('notification SMTP host is not a canonical public DNS name; email disabled');
    return null;
  }
  const rawPort = configService.get<string>(SMTP_PORT_ENV)?.trim() ?? '465';
  if (rawPort !== '465' && rawPort !== '587') {
    warnings.push('notification SMTP port must be 465 or 587; email disabled');
    return null;
  }
  const from = normalizeMailbox(configService.get<string>(SMTP_FROM_ENV)?.trim());
  if (from === null) {
    warnings.push('notification SMTP sender is not a plain mailbox; email disabled');
    return null;
  }
  const allowedIps = parseAllowedIps(configService.get<string>(SMTP_ALLOWED_IPS_ENV) ?? '');
  if (allowedIps === null) {
    warnings.push(
      'notification SMTP allowed relay IPs are missing or not public unicast; email disabled',
    );
    return null;
  }
  const usernameRaw = configService.get<string>(SMTP_USERNAME_ENV)?.trim() ?? '';
  const passwordFile = configService.get<string>(SMTP_PASSWORD_FILE_ENV)?.trim() ?? '';
  let username: string | null = null;
  let password: string | null = null;
  if (usernameRaw !== '' || passwordFile !== '') {
    if (usernameRaw === '' || passwordFile === '' || !isSafeUsername(usernameRaw)) {
      warnings.push('notification SMTP credentials are incomplete; email disabled');
      return null;
    }
    const secret = readSecretFile(passwordFile);
    if ('error' in secret) {
      warnings.push(`notification SMTP credential ${secret.error}; email disabled`);
      return null;
    }
    username = usernameRaw;
    password = secret.value;
  }
  const caFile = configService.get<string>(SMTP_CA_FILE_ENV)?.trim() ?? '';
  let caPem: string | null = null;
  if (caFile !== '') {
    const ca = readPrivateFile(caFile, 65_536);
    if ('error' in ca) {
      warnings.push(`notification SMTP CA ${ca.error}; email disabled`);
      return null;
    }
    if (!ca.value.includes('-----BEGIN CERTIFICATE-----')) {
      warnings.push('notification SMTP CA file is invalid; email disabled');
      return null;
    }
    caPem = ca.value;
  }
  const revision = configService.get<string>(SMTP_REVISION_ENV)?.trim() ?? '';
  if (!REVISION.test(revision)) {
    warnings.push('notification SMTP config revision is invalid; email disabled');
    return null;
  }
  const publicUrl = parsePublicUrl(configService.get<string>(PUBLIC_URL_ENV));
  if (publicUrl === null) {
    warnings.push('notification public URL must be a bare https origin; email disabled');
    return null;
  }
  return {
    host: rawHost.toLowerCase(),
    port: Number(rawPort),
    implicitTls: rawPort === '465',
    from,
    username,
    password,
    caPem,
    allowedIps,
    revision,
    preferencesUrl: `${publicUrl}/notifications/preferences`,
  };
};

const WEBHOOK_BINDING_SCHEMA = z
  .object({
    id: z.string(),
    userId: z.string(),
    url: z.string(),
    allowedIps: z.union([z.string(), z.array(z.string())]),
    secretFile: z.string(),
    keyId: z.string(),
    caFile: z.string().optional(),
  })
  .strict();

const isSafeWebhookPath = (pathname: string): boolean => {
  if (!WEBHOOK_PATH.test(pathname)) return false;
  return pathname
    .split('/')
    .slice(1)
    .every((segment) => segment !== '.' && segment !== '..' && !segment.includes('%'));
};

const parseWebhookUrl = (raw: string): { host: string; path: string } | null => {
  if (/\/\.{1,2}(?:\/|$|\?|#)/u.test(raw)) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  if (parsed.port !== '' && parsed.port !== '443') return null;
  const host = parsed.hostname.toLowerCase();
  if (!isCanonicalHostname(host)) return null;
  if (!isSafeWebhookPath(parsed.pathname)) return null;
  return { host, path: parsed.pathname };
};

const isSafeHmacSecret = (value: string): boolean =>
  value.length >= 32 && value.length <= 512 && !hasForbiddenControl(value) && !/\s/u.test(value);

const parseWebhookConfig = (
  configService: ConfigService,
  warnings: string[],
): WebhookSettings | null => {
  const warn = (message: string): null => {
    warnings.push(`notification webhook ${message}; webhook disabled`);
    return null;
  };
  const revision = configService.get<string>(WEBHOOK_REVISION_ENV)?.trim() ?? '';
  if (!REVISION.test(revision)) return warn('config revision is invalid');
  const filePath = configService.get<string>(WEBHOOK_BINDINGS_FILE_ENV)?.trim() ?? '';
  if (filePath === '') return warn('bindings file is not configured');
  const file = readPrivateFile(filePath, 65_536);
  if ('error' in file) return warn(`bindings file ${file.error}`);
  let raw: unknown;
  try {
    raw = JSON.parse(file.value);
  } catch {
    return warn('bindings file is not valid JSON');
  }
  const parsed = z.array(WEBHOOK_BINDING_SCHEMA).min(1).max(8).safeParse(raw);
  if (!parsed.success) return warn('bindings file is invalid');
  const bindings: WebhookBindingConfig[] = [];
  const ids = new Set<string>();
  const users = new Set<string>();
  const destinations = new Set<string>();
  for (const entry of parsed.data) {
    if (
      !WEBHOOK_BINDING_ID.test(entry.id) ||
      !UUID_PATTERN.test(entry.userId) ||
      !WEBHOOK_KEY_ID.test(entry.keyId) ||
      ids.has(entry.id) ||
      users.has(entry.userId)
    ) {
      return warn('bindings file has invalid or duplicate assignments');
    }
    const url = parseWebhookUrl(entry.url);
    if (url === null) return warn('binding destination is not an allowed public HTTPS URL');
    const destination = `${url.host}${url.path}`;
    if (destinations.has(destination)) return warn('bindings file has duplicate destinations');
    const allowedRaw = Array.isArray(entry.allowedIps)
      ? entry.allowedIps.join(',')
      : entry.allowedIps;
    const allowedIps = parseAllowedIps(allowedRaw);
    if (allowedIps === null) {
      return warn('binding allowed IPs are missing or not public unicast');
    }
    const secret = readSecretFile(entry.secretFile);
    if ('error' in secret) return warn(`binding secret ${secret.error}`);
    if (!isSafeHmacSecret(secret.value)) return warn('binding HMAC secret is invalid');
    let caPem: string | null = null;
    if (entry.caFile !== undefined && entry.caFile.trim() !== '') {
      const ca = readPrivateFile(entry.caFile.trim(), 65_536);
      if ('error' in ca) return warn(`binding CA ${ca.error}`);
      if (!ca.value.includes('-----BEGIN CERTIFICATE-----')) {
        return warn('binding CA file is invalid');
      }
      caPem = ca.value;
    }
    ids.add(entry.id);
    users.add(entry.userId);
    destinations.add(destination);
    bindings.push({
      id: entry.id,
      userId: entry.userId,
      host: url.host,
      path: url.path,
      allowedIps,
      secret: secret.value,
      keyId: entry.keyId,
      caPem,
    });
  }
  return { revision, bindings };
};

export const webhookBindingFor = (
  config: WebhookSettings | null,
  userId: string,
): WebhookBindingConfig | null =>
  config?.bindings.find((binding) => binding.userId === userId) ?? null;

export const readNotificationsConfig = (configService: ConfigService): NotificationsConfig => {
  const flag = parseNotificationsFlag(configService.get<string>(NOTIFICATIONS_ENABLED_ENV));
  const smtpFlag = parseNotificationsFlag(
    configService.get<string>(NOTIFICATIONS_SMTP_ENABLED_ENV),
  );
  const webhookFlag = parseNotificationsFlag(
    configService.get<string>(NOTIFICATIONS_WEBHOOK_ENABLED_ENV),
  );
  const warnings: string[] = [];
  let smtp: SmtpRelayConfig | null = null;
  let webhookConfig: WebhookSettings | null = null;
  if (flag.enabled && smtpFlag.enabled) {
    smtp = parseSmtpConfig(configService, warnings);
  } else if (smtpFlag.enabled && !flag.enabled) {
    warnings.push('email notifications require the main notifications feature flag');
  }
  if (flag.enabled && webhookFlag.enabled) {
    webhookConfig = parseWebhookConfig(configService, warnings);
  } else if (webhookFlag.enabled && !flag.enabled) {
    warnings.push('webhook notifications require the main notifications feature flag');
  }
  return {
    enabled: flag.enabled,
    invalidFlag: flag.invalid,
    smtpEnabled: smtpFlag.enabled,
    smtpInvalidFlag: smtpFlag.invalid,
    email: flag.enabled && smtpFlag.enabled && smtp !== null,
    smtp,
    webhookEnabled: webhookFlag.enabled,
    webhookInvalidFlag: webhookFlag.invalid,
    webhook: flag.enabled && webhookFlag.enabled && webhookConfig !== null,
    webhookConfig,
    warnings,
  };
};
