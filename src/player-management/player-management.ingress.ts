import type { RequestHandler } from 'express';
import {
  PLAYER_MANAGEMENT_ENABLED_ENV,
  parsePlayerManagementFlag,
} from './player-management.config';

const PLAYER_MANAGEMENT_SUBTREE = /^\/api\/servers\/[^/]+\/player-management(?:\/.*)?$/u;

/** Same normalization as the other feature ingresses: query-off, decode, lower, collapse. */
const normalize = (value: string): string => {
  let path = value.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // Invalid escapes stay raw; the canonical matcher still bounds the subtree.
  }
  return path.toLowerCase().replace(/\/+/gu, '/');
};

/**
 * Pure canonical matcher for the dedicated Player Management subtree. Neighbor
 * routes (`/players/summary`, console, scheduler, `player-management-x`) never
 * match. Returns the normalized path or null when it is outside the subtree.
 */
export const normalizePlayerManagementPath = (rawPath: string): string | null => {
  const path = normalize(rawPath);
  return PLAYER_MANAGEMENT_SUBTREE.test(path) ? path : null;
};

export const isPlayerManagementSubtree = (rawPath: string): boolean =>
  normalizePlayerManagementPath(rawPath) !== null;

/**
 * Installed before Nest's body parser in main.ts, like the telemetry ingress.
 * Off is a uniform bodyless no-store 404 for the whole dedicated subtree,
 * including preflight, unknown methods, malformed bodies and invalid/encoded
 * IDs, before authentication, DB or Docker side effects. B1 registers no
 * Player Management route or controller behind it.
 */
export const playerManagementIngress =
  (enabled?: boolean): RequestHandler =>
  (req, res, next) => {
    const active =
      enabled ??
      parsePlayerManagementFlag(
        PLAYER_MANAGEMENT_ENABLED_ENV,
        process.env[PLAYER_MANAGEMENT_ENABLED_ENV],
      ).value;
    if (active) {
      next();
      return;
    }
    const pathMatched = isPlayerManagementSubtree(req.path);
    const urlMatched = isPlayerManagementSubtree(req.originalUrl.split('?')[0] ?? '');
    if (!pathMatched && !urlMatched) {
      next();
      return;
    }
    res.status(404);
    res.setHeader('Cache-Control', 'no-store');
    res.end();
  };
