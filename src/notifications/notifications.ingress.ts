import type { RequestHandler } from 'express';

const normalize = (value: string): string => {
  let path = value.split('?')[0] ?? '';
  try {
    path = decodeURIComponent(path);
  } catch {
    // Invalid escapes fall through to the normal 404.
  }
  return path.toLowerCase().replace(/\/+/gu, '/');
};

const isNotificationsPath = (path: string): boolean =>
  path === '/api/notifications' || path.startsWith('/api/notifications/');

const isEmailSurface = (path: string): boolean =>
  path === '/api/notifications/email' || path.startsWith('/api/notifications/email/');

export const notificationsIngress =
  (enabled: boolean, emailEnabled = false): RequestHandler =>
  (req, res, next) => {
    const path = normalize(req.path || req.originalUrl);
    if (!isNotificationsPath(path)) {
      next();
      return;
    }
    if (enabled) {
      res.setHeader('Cache-Control', 'no-store');
      if (!emailEnabled && isEmailSurface(path)) {
        res.status(404);
        res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
        return;
      }
      next();
      return;
    }
    res.status(404).setHeader('Cache-Control', 'no-store');
    res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
  };
