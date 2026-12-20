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
const isContentWrite = (path: string, method: string): boolean =>
  method === 'PUT' && /^\/api\/servers\/[^/]+\/files\/content$/u.test(path);

const notFound = (res: Parameters<RequestHandler>[1]): void => {
  res.status(404).setHeader('Cache-Control', 'no-store');
  res.json({ statusCode: 404, error: 'NOT_FOUND', message: 'Not Found' });
};

export const fileWritesIngress =
  (options: { writesEnabled: boolean; fileManagerEnabled: boolean }): RequestHandler =>
  (req, res, next) => {
    const path = normalize(req.path || req.originalUrl);
    if (!isFilesPath(path)) {
      next();
      return;
    }
    if (req.headers['x-http-method-override'] !== undefined) {
      res.status(400).setHeader('Cache-Control', 'no-store');
      res.json({ statusCode: 400, error: 'ValidationError', message: 'Validation failed' });
      return;
    }
    if (!options.writesEnabled) {
      notFound(res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    const ifMatch = req.headers['if-match'];
    const ifNoneMatch = req.headers['if-none-match'];
    const malformed = (value: string | string[] | undefined): boolean =>
      Array.isArray(value) || (value?.includes(',') ?? false);
    if (
      malformed(ifMatch) ||
      malformed(ifNoneMatch) ||
      (ifMatch !== undefined && ifNoneMatch !== undefined)
    ) {
      res.status(400);
      res.json({ statusCode: 400, error: 'ValidationError', message: 'Validation failed' });
      return;
    }
    if (options.fileManagerEnabled) {
      next();
      return;
    }
    const method = req.method.toUpperCase();
    const operationCreate =
      isContentWrite(path, method) && ifNoneMatch === '*' && ifMatch === undefined;
    if (operationCreate || (method === 'GET' && isOperationRead(path))) {
      next();
      return;
    }
    notFound(res);
  };
