import type { RequestHandler } from 'express';
import { PLAYER_TELEMETRY_ENABLED_ENV, parsePlayerTelemetryFlag } from './player-telemetry.config';

const PLAYER_PATH = /^\/api\/servers\/[^/]+\/players(?:\/|$)/u;

/**
 * Installed before Nest's body parser in main.ts. Off must be a uniform,
 * no-store 404 for the whole feature subtree, including malformed bodies and
 * anonymous/malformed requests, with no authentication or DB work.
 */
export const playerTelemetryIngress =
  (enabled?: boolean): RequestHandler =>
  (req, res, next) => {
    const active =
      enabled ?? parsePlayerTelemetryFlag(process.env[PLAYER_TELEMETRY_ENABLED_ENV]).enabled;
    if (active) {
      next();
      return;
    }
    if (!PLAYER_PATH.test(req.path) && !PLAYER_PATH.test(req.originalUrl.split('?')[0] ?? '')) {
      next();
      return;
    }
    res.status(404).setHeader('Cache-Control', 'no-store');
    res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
  };
