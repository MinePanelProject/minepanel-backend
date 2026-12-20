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

const isFilesPath = (path: string): boolean => /^\/api\/servers\/[^/]+\/files(?:\/|$)/u.test(path);
const isOperationRead = (path: string): boolean =>
  /^\/api\/servers\/[^/]+\/files\/operations\/[^/]+$/u.test(path);
const isWriteContent = (path: string, method: string): boolean =>
  method === 'PUT' && /^\/api\/servers\/[^/]+\/files\/content$/u.test(path);

export const fileWritesIngress =
  (options: { writesEnabled: boolean; fileManagerEnabled: boolean }): RequestHandler =>
  (req, res, next) => {
    if (req.headers['x-http-method-override'] !== undefined) {
      res.status(400).setHeader('Cache-Control', 'no-store');
      res.json({ statusCode: 400, error: 'ValidationError', message: 'Validation failed' });
      return;
    }
    const path = normalize(req.path || req.originalUrl);
    if (!isFilesPath(path)) {
      next();
      return;
    }
    const method = req.method.toUpperCase();
    const allowedWrites =
      options.writesEnabled &&
      (isWriteContent(path, method) || (method === 'GET' && isOperationRead(path)));
    const allowedManager = options.fileManagerEnabled;
    if (!options.writesEnabled || (!allowedWrites && !allowedManager)) {
      res.status(404).setHeader('Cache-Control', 'no-store');
      res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
      return;
    }
    next();
  };
