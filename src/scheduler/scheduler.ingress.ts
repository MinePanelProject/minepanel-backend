import type { RequestHandler } from 'express';
import { parseSchedulerFlag, SCHEDULER_ENABLED_ENV } from './scheduler.config';

const normalize = (value: string): string => {
  let path = value.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // An invalid escape is handled by the normal 404 path below.
  }
  return path.toLowerCase().replace(/\/+/gu, '/');
};

export const schedulerIngress =
  (enabled?: boolean): RequestHandler =>
  (req, res, next) => {
    const active = enabled ?? parseSchedulerFlag(process.env[SCHEDULER_ENABLED_ENV]).enabled;
    if (active) return next();
    const path = normalize(req.path || req.originalUrl);
    if (!/^\/api\/servers\/[^/]+\/schedules(?:\/|$)/u.test(path)) return next();
    res.status(404).setHeader('Cache-Control', 'no-store');
    res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
  };
