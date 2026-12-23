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
const isContentPath = (path: string): boolean =>
  /^\/api\/servers\/[^/]+\/files\/content$/u.test(path);
const isEntriesPath = (path: string): boolean =>
  /^\/api\/servers\/[^/]+\/files\/entries$/u.test(path);
const isEntryPath = (path: string): boolean => /^\/api\/servers\/[^/]+\/files\/entry$/u.test(path);

const notFound = (res: Parameters<RequestHandler>[1]): void => {
  res.status(404).setHeader('Cache-Control', 'no-store');
  res.end();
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
      res.end();
      return;
    }
    if (!options.writesEnabled) {
      notFound(res);
      return;
    }
    res.setHeader('Cache-Control', 'no-store, private');
    const method = req.method.toUpperCase();
    if (method === 'OPTIONS') {
      const requested = String(req.headers['access-control-request-method'] ?? '').toUpperCase();
      const allowed = options.fileManagerEnabled
        ? (requested === 'GET' &&
            (isEntriesPath(path) ||
              isEntryPath(path) ||
              isContentPath(path) ||
              isOperationRead(path))) ||
          (requested === 'PUT' && isContentPath(path)) ||
          (requested === 'DELETE' && isEntryPath(path))
        : (requested === 'PUT' &&
            isContentPath(path) &&
            req.headers['if-match'] === undefined &&
            !String(req.headers['access-control-request-headers'] ?? '')
              .toLowerCase()
              .split(',')
              .map((header) => header.trim())
              .includes('if-match')) ||
          (requested === 'GET' && isOperationRead(path));
      if (allowed) {
        next();
        return;
      }
      notFound(res);
      return;
    }
    if (options.fileManagerEnabled) {
      if (method === 'DELETE' && isEntryPath(path)) {
        // SAFETY: Express attaches originalUrl to the request at runtime.
        const rawUrl = String((req as { originalUrl?: string }).originalUrl ?? req.url);
        const hasQuery = path.includes('?') || rawUrl.includes('?');
        const length = req.headers['content-length'];
        const hasBodySignal =
          req.headers['transfer-encoding'] !== undefined ||
          req.headers['content-type'] !== undefined ||
          req.headers['content-encoding'] !== undefined ||
          (length !== undefined && length !== '0');
        if (hasQuery || hasBodySignal) {
          res.writeHead(400, { 'cache-control': 'no-store' });
          res.end();
          return;
        }
      }
      const allowed =
        (method === 'GET' &&
          (isEntriesPath(path) ||
            isEntryPath(path) ||
            isContentPath(path) ||
            isOperationRead(path))) ||
        (method === 'PUT' && isContentPath(path)) ||
        (method === 'DELETE' && isEntryPath(path));
      if (allowed) {
        next();
        return;
      }
      notFound(res);
      return;
    }
    const operationCreate =
      method === 'PUT' && isContentPath(path) && req.headers['if-match'] === undefined;
    if (operationCreate || (method === 'GET' && isOperationRead(path))) {
      next();
      return;
    }
    notFound(res);
  };
