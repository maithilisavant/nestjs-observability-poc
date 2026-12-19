import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus } from '@nestjs/common';
import { SpanStatusCode, trace } from '@opentelemetry/api';
import type { Request, Response } from 'express';
import { PinoLogger, InjectPinoLogger } from 'nestjs-pino';

/**
 * One place where every error is turned into a response. It:
 *  - logs unexpected errors (bugs) with their stack; handled HTTP errors are already
 *    in the access log at warn (4xx) or error (5xx) level,
 *  - marks the active span as failed so the trace shows red in Jaeger,
 *  - returns the requestId and traceId so a user report can be tied to the exact trace.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  constructor(@InjectPinoLogger(AllExceptionsFilter.name) private readonly logger: PinoLogger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const req = ctx.getRequest<Request & { id?: string }>();
    const res = ctx.getResponse<Response>();

    const isHttp = exception instanceof HttpException;
    const status = isHttp ? exception.getStatus() : HttpStatus.INTERNAL_SERVER_ERROR;
    const body = isHttp ? exception.getResponse() : 'Internal server error';
    const details = typeof body === 'string' ? { message: body } : (body as Record<string, unknown>);
    const { statusCode: _ignored, error: _error, ...fields } = details;
    const message = fields.message;

    const span = trace.getActiveSpan();
    if (!isHttp) {
      // A bug, not a handled outcome: keep the stack trace.
      this.logger.error({ err: exception }, 'Unhandled error while processing request');
      span?.recordException(exception as Error);
    }
    if (status >= 500) {
      span?.setStatus({ code: SpanStatusCode.ERROR, message: String(message) });
    }

    res.status(status).json({
      statusCode: status,
      ...fields,
      requestId: req.id,
      traceId: span?.spanContext().traceId,
    });
  }
}
