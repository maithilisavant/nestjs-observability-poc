import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { MetricsService } from './metrics.service';

/**
 * Records request duration for every HTTP request, including 404s and errors.
 * The route label uses Express's matched route template ("/orders/:id") so the
 * number of time series stays bounded no matter how many orders exist.
 */
@Injectable()
export class HttpMetricsMiddleware implements NestMiddleware {
  constructor(private readonly metrics: MetricsService) {}

  use(req: Request, res: Response, next: NextFunction): void {
    if (req.originalUrl.startsWith('/metrics')) return next();
    const stopTimer = this.metrics.httpRequestDuration.startTimer({ method: req.method });
    res.on('finish', () => {
      const route = req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
      stopTimer({ route, status_code: String(res.statusCode) });
    });
    next();
  }
}
