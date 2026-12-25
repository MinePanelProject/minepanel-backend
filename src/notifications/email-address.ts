import { z } from 'zod';

const MAILBOX_INPUT = z.string();
const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/u;
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;

export const hasForbiddenControl = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
};

/**
 * Validates one plain mailbox (no display name, address list, CR/LF or
 * control characters) and returns the canonical lowercase-domain form.
 */
export const normalizeMailbox = (value: string | null | undefined): string | null => {
  const parsed = MAILBOX_INPUT.safeParse(value);
  if (!parsed.success) return null;
  const mailbox = parsed.data;
  if (mailbox.length === 0 || mailbox.length > 254) return null;
  if (hasForbiddenControl(mailbox) || /\s/u.test(mailbox)) return null;
  const parts = mailbox.split('@');
  if (parts.length !== 2) return null;
  const [local, domain] = parts;
  if (local === undefined || domain === undefined) return null;
  if (local.length === 0 || local.length > 64) return null;
  if (!LOCAL_PART.test(local)) return null;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
  const labels = domain.toLowerCase().split('.');
  if (labels.length < 2) return null;
  for (const label of labels) {
    if (!DOMAIN_LABEL.test(label)) return null;
  }
  const tld = labels.at(-1) ?? '';
  if (tld.length < 2 || /^[0-9]+$/u.test(tld)) return null;
  return `${local}@${labels.join('.')}`;
};
