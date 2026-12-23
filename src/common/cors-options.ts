import { EXPOSED_HEADERS } from './cors-origin';

export const buildCorsOptions = (origin: string, fileManagerEnabled: boolean) => ({
  origin: (
    requestOrigin: string | undefined,
    callback: (error: Error | null, allowed?: string | false) => void,
  ): void => {
    callback(null, requestOrigin === origin ? origin : false);
  },
  credentials: true,
  exposedHeaders: [...EXPOSED_HEADERS, 'ETag', 'Location', 'Retry-After', 'X-Request-Id'],
  allowedHeaders: fileManagerEnabled
    ? [
        'Content-Type',
        'Authorization',
        'If-None-Match',
        'If-Match',
        'Idempotency-Key',
        'X-MinePanel-File-Name',
        'X-Request-Id',
        'X-Forwarded-For',
      ]
    : [
        'Content-Type',
        'Authorization',
        'If-None-Match',
        'Idempotency-Key',
        'X-MinePanel-File-Name',
        'X-Request-Id',
        'X-Forwarded-For',
      ],
  methods: fileManagerEnabled
    ? ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
    : ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'OPTIONS'],
});
