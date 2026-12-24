const LOCAL_PART = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/u;
const DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/u;

/**
 * Validates one plain mailbox (no display name, address list, CR/LF or
 * control characters) and returns the canonical lowercase-domain form.
 */
export const normalizeMailbox = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  if (value.length === 0 || value.length > 254) return null;
  if (/[\s\u0000-\u001f\u007f]/u.test(value)) return null;
  const parts = value.split('@');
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
