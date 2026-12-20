import type { RequestHandler } from 'express';
import { parseSchedulerFlag, SCHEDULER_ENABLED_ENV } from './scheduler.config';

const SCHEDULER_PATH = /^\/api\/servers\/[^/]+\/schedules(?:\/|$)/u;

export const schedulerIngress =
  (enabled?: boolean): RequestHandler =>
  (req, res, next) => {
    const active = enabled ?? parseSchedulerFlag(process.env[SCHEDULER_ENABLED_ENV]).enabled;
    if (active) return next();
    const path = req.path || req.originalUrl.split('?')[0] || '';
    if (!SCHEDULER_PATH.test(path)) return next();
    res.status(404).setHeader('Cache-Control', 'no-store');
    res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
  };
