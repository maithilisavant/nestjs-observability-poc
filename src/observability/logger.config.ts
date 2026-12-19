import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { trace } from '@opentelemetry/api';
import type { Params } from 'nestjs-pino';
import type { DestinationStream } from 'pino';

export const REQUEST_ID_HEADER = 'x-request-id';

// Accept a caller-supplied request id only if it looks sane, so a client
// cannot inject huge or malformed values into every log line.
const SAFE_REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

const QUIET_PATHS = ['/metrics', '/health/live', '/health/ready'];

/** The trace and span ids of whatever span is active when a line is logged. */
export function traceFields(): Record<string, string> {
  const span = trace.getActiveSpan();
  if (!span) return {};
  const { traceId, spanId, traceFlags } = span.spanContext();
  if (!trace.isSpanContextValid(span.spanContext())) return {};
  return { traceId, spanId, traceSampled: String((traceFlags & 1) === 1) };
}

export function buildLoggerParams(stream?: DestinationStream): Params {
  const pretty = process.env.LOG_PRETTY === 'true';
  return {
    renameContext: 'context',
    pinoHttp: {
      level: process.env.LOG_LEVEL ?? 'info',
      // Static fields on every line, so logs from many services can be told apart.
      base: {
        service: process.env.OTEL_SERVICE_NAME ?? 'orders-service',
        env: process.env.NODE_ENV ?? 'development',
      },
      timestamp: () => `,"time":"${new Date().toISOString()}"`,
      formatters: { level: (label: string) => ({ level: label }) },
      // Every line logged while a span is active carries its trace id, which is
      // what lets you jump from a log line to the full trace in Jaeger.
      mixin: traceFields,

      // Correlation id: reuse the caller's x-request-id or mint one, and echo
      // it back so support can ask a client for it.
      genReqId: (req: IncomingMessage, res: ServerResponse) => {
        const incoming = req.headers[REQUEST_ID_HEADER];
        const id =
          typeof incoming === 'string' && SAFE_REQUEST_ID.test(incoming) ? incoming : randomUUID();
        res.setHeader(REQUEST_ID_HEADER, id);
        return id;
      },
      // Added to every log line written during the request, not just the access log.
      customProps: (req: IncomingMessage) => ({ requestId: (req as IncomingMessage & { id: string }).id }),

      // Never let secrets reach the log pipeline.
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]', '*.cardNumber'],
        censor: '[REDACTED]',
      },
      serializers: {
        req: (req: { method: string; url: string; headers: Record<string, string> }) => ({
          method: req.method,
          url: req.url,
          userAgent: req.headers?.['user-agent'],
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      autoLogging: { ignore: (req: IncomingMessage) => QUIET_PATHS.some((p) => req.url?.startsWith(p)) },
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
      customSuccessMessage: (req, res, responseTime) =>
        `${req.method} ${req.url} ${res.statusCode} ${Math.round(responseTime)}ms`,
      customErrorMessage: (req, res) => `${req.method} ${req.url} failed with ${res.statusCode}`,
      ...(pretty ? { transport: { target: 'pino-pretty', options: { singleLine: true } } } : {}),
      ...(stream ? { stream } : {}),
    },
  };
}
