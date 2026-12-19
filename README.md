# NestJS observability proof of concept

A small NestJS service that shows how to make a real workflow observable in production with
**structured logs, correlation ids, Prometheus metrics and OpenTelemetry distributed tracing**.

The workflow is the shape most backend features have:

```
POST /orders ──> Postgres insert ──> external payment API ──> Postgres update ──> background job
                                                                                  (fulfil order)
```

Each step shows up in one trace, every log line carries the same `requestId` and `traceId`
(including the background job, after the HTTP response has been sent), and every step has
metrics you can graph and alert on.

## What it demonstrates

| Signal | How | Where to look |
| --- | --- | --- |
| Structured logs | `nestjs-pino`, one JSON object per line, ISO time, `level` as text, `service` and `env` on every line | stdout |
| Correlation id | `x-request-id` reused if the caller sends a valid one, otherwise generated; echoed in the response; forwarded to the payment API; carried into background jobs | `src/observability/logger.config.ts` |
| Log ↔ trace link | a pino `mixin` adds `traceId` and `spanId` of the active span to every line | `traceFields()` in `logger.config.ts` |
| Distributed tracing | OpenTelemetry Node SDK with auto-instrumentation (HTTP, NestJS, `pg`, `fetch`) plus hand-written business spans | `src/tracing.ts`, `orders.service.ts` |
| Context propagation across async work | trace context injected into job data on enqueue, extracted on process | `src/jobs/job-queue.service.ts` |
| Metrics (RED + business) | `prom-client`: request duration histogram by templated route, orders by outcome, payment latency, job results, queue wait and depth, Node runtime metrics | `GET /metrics`, `src/observability/metrics.service.ts` |
| Error handling | one exception filter that marks the span as failed, logs bugs with a stack, and returns `requestId` + `traceId` to the client | `src/observability/all-exceptions.filter.ts` |
| Health checks | separate liveness and readiness (readiness checks the database) | `GET /health/live`, `GET /health/ready` |
| Alerting | example Prometheus alert rules based on user impact | `docker/prometheus/alerts.yml` |
| Dashboards | provisioned Grafana dashboard | `docker/grafana/dashboards/orders-service.json` |

## Quick start

### Option 1: full stack with Docker (recommended)

```bash
docker compose up --build
npm run traffic          # sends 50 mixed orders (needs bash and curl)
```

| Tool | URL |
| --- | --- |
| API | http://localhost:3000 |
| Jaeger (traces) | http://localhost:16686, service `orders-service` |
| Prometheus | http://localhost:9090 |
| Grafana | http://localhost:3001, dashboard "Orders service" |

The compose file turns on a 5% payment provider failure rate and a 10% job failure rate, so you
will see failed spans, retries and error logs without doing anything special.

### Option 2: just Node (no database, traces printed to the console)

Requires Node.js 20+.

```bash
npm install
npm run build
OTEL_TRACES_EXPORTER=console LOG_PRETTY=true npm start
```

Without `DATABASE_URL` the service uses an in-memory store. Set `DATABASE_URL` to use Postgres;
the `orders` table is created on start-up.

### Try it

```bash
# Happy path: paid now, fulfilled a moment later by the background job
curl -s -X POST localhost:3000/orders \
  -H 'content-type: application/json' -H 'x-request-id: demo-1' \
  -d '{"customerId":"cust_42","amount":499.5}'

# Declined by the payment provider (amount over 10000)
curl -s -X POST localhost:3000/orders -H 'content-type: application/json' \
  -d '{"customerId":"cust_42","amount":25000}'
# {"statusCode":402,"message":"Payment declined","orderId":"…","reason":"amount_over_limit",
#  "requestId":"fb8c7e31-…","traceId":"d68b0056ed4802ecf7cafbc1d5914ec7"}

curl -s localhost:3000/orders/<id>
curl -s localhost:3000/metrics
```

The `traceId` in an error response can be pasted straight into Jaeger's search box, and the
`requestId` into your log search. That is the whole point: a user report turns into the exact
trace and log lines in seconds.

## What you will see

### One trace for the whole workflow

This is a real trace from the service running against Postgres (span durations in ms):

```
POST /orders                              207.2
  OrdersController.create                 198.5
    orders.create                         194.7   ← business span: order.id, amount, events
      pg.query:INSERT orders                2.8
      payments.charge                     186.8   ← business span: payment.outcome
        POST                              162.3   ← outgoing fetch, adds `traceparent`
          POST /mock-payments/charges     149.7   ← the "external" service, same trace
            PaymentsMockController.charge 147.2
      pg.query:UPDATE orders                1.6
      job order.fulfil                     58.1   ← runs after the response, still in the trace
        pg.query:UPDATE orders              1.8
```

Without the context propagation in `JobQueueService`, `job order.fulfil` would start a new,
unrelated trace and you could no longer answer "what happened to the order from request X?".

### Logs that join up

Every line written while handling a request, by any class, carries `requestId`; once the order
exists, `orderId` is bound too. The background job's lines carry the same `requestId` and
`traceId` (shortened here):

```json
{"level":"info","time":"2026-12-19T05:43:09.677Z","service":"orders-service","env":"development","requestId":"demo-123","orderId":"a4e320e8-…","traceId":"809cb0a5e7b6…","spanId":"d08cda1f8a6c9f19","context":"OrdersService","customerId":"cust_42","amount":499.5,"currency":"INR","msg":"Order created"}
{"level":"info","time":"2026-12-19T05:43:09.738Z","service":"orders-service","env":"development","requestId":"demo-123","traceId":"809cb0a5e7b6…","context":"PaymentProviderMock","paymentId":"pay_1bfee992","msg":"Charge approved"}
{"level":"info","time":"2026-12-19T05:43:09.749Z","service":"orders-service","env":"development","requestId":"demo-123","traceId":"809cb0a5e7b6…","res":{"statusCode":201},"responseTime":77,"msg":"POST /orders 201 77ms"}
{"level":"info","time":"2026-12-19T05:43:09.893Z","service":"orders-service","env":"development","jobId":"47a7ffaa-…","job":"order.fulfil","attempt":1,"requestId":"demo-123","traceId":"809cb0a5e7b6…","durationMs":135,"msg":"Job completed"}
```

### Metrics

```
http_server_request_duration_seconds_count{method="GET",route="/orders/:id",status_code="200"} 1
orders_created_total{outcome="paid"} 10
orders_created_total{outcome="payment_failed"} 6
payment_provider_request_duration_seconds_count{outcome="approved"} 10
background_jobs_processed_total{job="order.fulfil",result="success"} 10
background_job_queue_depth 0
nodejs_eventloop_lag_p99_seconds 0.011
```

## Design decisions worth copying

1. **Tracing starts before Nest.** `dist/tracing.js` is preloaded with `node -r`, because
   auto-instrumentation can only patch `http`, `express` and `pg` if it loads first. Importing it
   from `main.ts` is the most common reason "tracing doesn't work".
2. **Noise is switched off on purpose.** Express/router middleware spans, `fs`, `dns` and `net`
   spans are disabled, and `/metrics` and `/health/*` are neither traced nor access-logged. A trace
   you can read beats a trace with 40 empty spans.
3. **Metric labels stay low-cardinality.** Routes are recorded as templates (`/orders/:id`), never
   raw URLs, and no ids appear in labels. Ids belong in logs and traces. The test suite checks this.
4. **The request id is validated.** A caller-supplied `x-request-id` is only accepted if it
   matches `[A-Za-z0-9._-]{1,128}`, so clients can't inject garbage into every log line.
5. **Secrets are redacted at the logger.** `authorization`, cookies and `cardNumber` fields are
   replaced with `[REDACTED]`, and the request serializer only keeps method, URL and user agent.
6. **Expected failures and bugs are treated differently.** A declined payment is a handled outcome
   (402, `warn`, span event). An unreachable provider is a 503 with the span marked as an error. Only
   unexpected exceptions get logged with a stack trace.
7. **Business context lives on spans.** `orders.create` carries `order.id`, amount and currency,
   plus `payment.approved` / `payment.declined` / `job.enqueued` events, so you can search traces by
   what the business cares about.
8. **Background jobs are first-class.** Each attempt is a `CONSUMER` span under the request that
   enqueued it, with retries and exponential backoff, and metrics for duration, results, time spent
   waiting in the queue, and queue depth. The same pattern works with BullMQ, SQS or Kafka: put the
   `traceparent` carrier in the message, extract it in the worker.
9. **Configuration uses the standard `OTEL_*` variables**, so switching from Jaeger to an
   OpenTelemetry Collector, Grafana Tempo, Datadog or Honeycomb is a config change, not a code change.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `LOG_LEVEL` | `info` | pino log level |
| `LOG_PRETTY` | `false` | human readable logs for local development |
| `OTEL_SERVICE_NAME` | `orders-service` | service name in traces, logs and metrics |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://localhost:4318` | where traces are sent (OTLP over HTTP) |
| `OTEL_TRACES_EXPORTER` | `otlp` | `otlp`, `console` or `none` |
| `OTEL_TRACES_SAMPLER` / `_ARG` | always on | e.g. `parentbased_traceidratio` and `0.1` in production |
| `DATABASE_URL` | unset | Postgres connection string; in-memory store when unset |
| `PAYMENT_API_URL` | built-in mock | base URL of the payment provider |
| `PAYMENT_TIMEOUT_MS` | `2000` | timeout for payment calls |
| `PAYMENT_MOCK_MAX_LATENCY_MS` | `150` | random latency of the mock provider |
| `PAYMENT_MOCK_FAILURE_RATE` | `0` | share of mock charges that fail with 503 |
| `JOB_FAILURE_RATE` | `0` | share of fulfilment attempts that fail, to see retries |

See `.env.example`.

## Tests

```bash
npm test
```

15 end-to-end tests start the app on a random port and check the observability behaviour itself,
not just the business logic:

- `x-request-id` is echoed, generated when missing, and replaced when malformed
- every log line of a request, including the background job's, carries the same `requestId`
- log lines carry the `traceId` of the active span
- the payment span is a child of `orders.create`, and the job span continues the same trace
- declined payments mark the span as an error and add a `payment.declined` event
- a failing job is retried three times, all attempts in the request's trace
- `/metrics` uses templated routes, contains no order ids, and exposes business and runtime metrics
- an unreachable payment provider returns 503, marks the order and logs an error
- the `authorization` header never reaches the logs

## Project layout

```
src/
  tracing.ts                       OpenTelemetry SDK bootstrap (preloaded)
  main.ts                          Nest bootstrap with the pino logger
  app.module.ts
  observability/
    logger.config.ts               pino-http config: request id, trace ids, redaction
    metrics.service.ts             all Prometheus metrics in one place
    http-metrics.middleware.ts     request duration by templated route
    metrics.controller.ts          GET /metrics
    all-exceptions.filter.ts       error responses with requestId and traceId
    tracer.ts
  orders/                          controller, service, repository (Postgres or in-memory), job processor
  payments/                        payment client and a mock provider reached over HTTP
  jobs/job-queue.service.ts        in-process queue with trace context propagation and retries
  health/                          liveness and readiness
docker/                            Prometheus config and alerts, Grafana datasource and dashboard
scripts/generate-traffic.sh        sends sample traffic
test/app.e2e-spec.ts
```

## Taking it to production

- Send traces to an OpenTelemetry Collector rather than straight to a backend, so sampling,
  batching and routing are handled outside the app.
- Use parent-based ratio sampling (for example 10%) and consider tail sampling in the Collector to
  keep every error trace.
- Keep `/metrics` off the public ingress.
- Replace the in-process queue with BullMQ or a managed queue; keep the inject/extract pattern.
- Ship logs to a store that indexes `requestId`, `traceId` and `orderId`.
- Alert on symptoms users feel (error rate, latency, stuck orders), not on CPU.
