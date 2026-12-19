/**
 * OpenTelemetry bootstrap.
 *
 * This file must run BEFORE NestJS, Express, http or pg are required, so the
 * auto-instrumentations can patch them. That is why it is preloaded with
 * `node -r ./dist/tracing.js dist/main.js` instead of being imported from main.ts.
 *
 * Exporting is configured with the standard OTEL_* environment variables:
 *   OTEL_SERVICE_NAME              service name shown in Jaeger (default: orders-service)
 *   OTEL_EXPORTER_OTLP_ENDPOINT    e.g. http://localhost:4318 (Jaeger / OTel Collector)
 *   OTEL_TRACES_EXPORTER           otlp (default) | console | none
 *   OTEL_TRACES_SAMPLER(_ARG)      e.g. parentbased_traceidratio + 0.1 in production
 *   OTEL_SDK_DISABLED=true         turn tracing off completely
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { ExpressLayerType } from '@opentelemetry/instrumentation-express';
import { diag, DiagConsoleLogger, DiagLogLevel } from '@opentelemetry/api';

if (process.env.OTEL_DIAG_DEBUG === 'true') {
  diag.setLogger(new DiagConsoleLogger(), DiagLogLevel.DEBUG);
}

// Endpoints that are polled constantly add noise and cost but no insight.
const IGNORED_PATHS = ['/metrics', '/health/live', '/health/ready'];

const sdk = new NodeSDK({
  resource: resourceFromAttributes({
    [ATTR_SERVICE_NAME]: process.env.OTEL_SERVICE_NAME ?? 'orders-service',
    [ATTR_SERVICE_VERSION]: process.env.npm_package_version ?? '1.0.0',
    'deployment.environment.name': process.env.NODE_ENV ?? 'development',
  }),
  instrumentations: [
    getNodeAutoInstrumentations({
      '@opentelemetry/instrumentation-http': {
        ignoreIncomingRequestHook: (req) => IGNORED_PATHS.some((p) => req.url?.startsWith(p)),
      },
      // Express middleware layers add a dozen near-empty spans per request.
      // NestJS's own instrumentation already shows the controller and handler.
      '@opentelemetry/instrumentation-express': {
        ignoreLayersType: [ExpressLayerType.MIDDLEWARE, ExpressLayerType.REQUEST_HANDLER],
      },
      // Express 5 routes through the `router` package; its layer spans are noise too.
      '@opentelemetry/instrumentation-router': { enabled: false },
      // File system spans are very noisy and rarely useful.
      '@opentelemetry/instrumentation-fs': { enabled: false },
      '@opentelemetry/instrumentation-dns': { enabled: false },
      '@opentelemetry/instrumentation-net': { enabled: false },
      // We add trace_id/span_id to logs ourselves (see logger.config.ts) so the
      // correlation is explicit in the code and works in tests too.
      '@opentelemetry/instrumentation-pino': { enabled: false },
    }),
  ],
});

sdk.start();

const shutdown = async () => {
  try {
    await sdk.shutdown(); // flush buffered spans before the process exits
  } catch (err) {
    console.error('Error shutting down OpenTelemetry SDK', err);
  }
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
