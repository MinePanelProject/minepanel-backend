import { Injectable, type NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';

@Injectable()
export class PlayerTelemetryHeadersMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    if (/\/servers\/[^/]+\/players(?:\/|$)/u.test(req.path)) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  }
}
