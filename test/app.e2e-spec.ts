/**
 * End-to-end tests for the observability behaviour: correlation ids,
 * structured logs, metrics and trace context propagation.
 *
 * The app is started on a real port because the order flow calls the mock
 * payment provider over HTTP, like it would call a real third party.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { Logger } from 'nestjs-pino';
import { Writable } from 'node:stream';
import request from 'supertest';
import { AppModule } from '../src/app.module';

// A minimal OpenTelemetry setup that keeps finished spans in memory.
const spans = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter: spans })] });
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());

// Capture every log line as parsed JSON.
const logs: Record<string, any>[] = [];
const logStream = new Writable({
  write(chunk, _enc, done) {
    for (const line of chunk.toString().split('\n').filter(Boolean)) logs.push(JSON.parse(line));
    done();
  },
});

const waitFor = async (check: () => Promise<boolean> | boolean, timeoutMs = 5000) => {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Condition not met in time');
};

/** Trace id of the orders.create span that created the given order. */
const traceOf = (orderId: string) =>
  spans.getFinishedSpans().find((s) => s.name === 'orders.create' && s.attributes['order.id'] === orderId)?.spanContext()
    .traceId;

describe('orders-service observability', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    process.env.PAYMENT_MOCK_MAX_LATENCY_MS = '5';
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.register({ logStream })] }).compile();
    app = moduleRef.createNestApplication({ bufferLogs: true });
    app.useLogger(app.get(Logger));
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0);
    const port = (app.getHttpServer().address() as { port: number }).port;
    process.env.PAYMENT_API_URL = `http://127.0.0.1:${port}/mock-payments`;
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
    await provider.shutdown();
  });

  beforeEach(() => {
    logs.length = 0;
    spans.reset();
    delete process.env.JOB_FAILURE_RATE;
  });

  describe('correlation ids', () => {
    it('echoes a caller supplied x-request-id', async () => {
      const res = await http.get('/health/live').set('x-request-id', 'abc-123');
      expect(res.headers['x-request-id']).toBe('abc-123');
    });

    it('generates a request id when none is sent', async () => {
      const res = await http.get('/health/live');
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });

    it('replaces a malformed request id instead of logging it', async () => {
      const res = await http.get('/health/live').set('x-request-id', 'bad id <script>');
      expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    });
  });

  describe('order workflow', () => {
    it('creates, charges and fulfils an order in the background', async () => {
      const res = await http
        .post('/orders')
        .set('x-request-id', 'req-happy-path')
        .send({ customerId: 'cust_1', amount: 250 })
        .expect(201);
      expect(res.body).toMatchObject({ status: 'PAID', customerId: 'cust_1', currency: 'INR' });

      await waitFor(async () => (await http.get(`/orders/${res.body.id}`)).body.status === 'FULFILLED');
    });

    it('returns 402 with ids a support engineer can search for when payment is declined', async () => {
      const res = await http
        .post('/orders')
        .set('x-request-id', 'req-declined')
        .send({ customerId: 'cust_2', amount: 50_000 })
        .expect(402);
      expect(res.body).toMatchObject({
        message: 'Payment declined',
        reason: 'amount_over_limit',
        requestId: 'req-declined',
      });
      const order = await http.get(`/orders/${res.body.orderId}`).expect(200);
      expect(order.body.status).toBe('PAYMENT_DECLINED');
    });

    it('returns 503 and marks the order when the payment provider is unreachable', async () => {
      const original = process.env.PAYMENT_API_URL;
      process.env.PAYMENT_API_URL = 'http://127.0.0.1:1/mock-payments';
      try {
        const res = await http.post('/orders').send({ customerId: 'cust_3', amount: 10 }).expect(503);
        const order = await http.get(`/orders/${res.body.orderId}`).expect(200);
        expect(order.body.status).toBe('PAYMENT_FAILED');
        expect(logs.some((l) => l.level === 'error' && l.msg === 'Payment provider call failed')).toBe(true);
      } finally {
        process.env.PAYMENT_API_URL = original;
      }
    });

    it('rejects invalid input with 400', async () => {
      const res = await http.post('/orders').send({ amount: -5 }).expect(400);
      expect(res.body.requestId).toBeDefined();
    });
  });

  describe('structured logs', () => {
    it('writes JSON lines that all carry the requestId, including the background job', async () => {
      const res = await http
        .post('/orders')
        .set('x-request-id', 'req-logs')
        .send({ customerId: 'cust_4', amount: 99 })
        .expect(201);
      await waitFor(() => logs.some((l) => l.msg === 'Job completed' && l.requestId === 'req-logs'));

      const mine = logs.filter((l) => l.requestId === 'req-logs');
      const messages = mine.map((l) => l.msg);
      expect(messages).toEqual(
        expect.arrayContaining(['Order created', 'Payment approved', 'Job enqueued', 'Job started', 'Order fulfilled', 'Job completed']),
      );
      for (const line of mine) {
        expect(line).toMatchObject({ service: 'orders-service', level: expect.any(String), time: expect.any(String) });
      }
      expect(mine.find((l) => l.msg === 'Order created')).toMatchObject({ orderId: res.body.id, customerId: 'cust_4' });
    });

    it('stamps log lines with the trace id of the active span', async () => {
      await http.post('/orders').set('x-request-id', 'req-trace-logs').send({ customerId: 'c', amount: 5 }).expect(201);
      await waitFor(() => logs.some((l) => l.msg === 'Job completed' && l.requestId === 'req-trace-logs'));

      const orderSpan = spans.getFinishedSpans().find((s) => s.name === 'orders.create')!;
      const traceId = orderSpan.spanContext().traceId;
      const created = logs.find((l) => l.msg === 'Order created' && l.requestId === 'req-trace-logs')!;
      const jobDone = logs.find((l) => l.msg === 'Job completed' && l.requestId === 'req-trace-logs')!;
      expect(created.traceId).toBe(traceId);
      expect(jobDone.traceId).toBe(traceId);
    });

    it('never logs the authorization header', async () => {
      await http.post('/orders').set('authorization', 'Bearer secret-token').send({ customerId: 'c', amount: 5 });
      expect(JSON.stringify(logs)).not.toContain('secret-token');
    });
  });

  describe('distributed tracing', () => {
    it('continues the request trace into the background job', async () => {
      const res = await http.post('/orders').send({ customerId: 'cust_5', amount: 42 }).expect(201);
      const spansFor = (name: string) =>
        spans.getFinishedSpans().find((s) => s.name === name && s.spanContext().traceId === traceOf(res.body.id));
      await waitFor(() => !!spansFor('job order.fulfil'));

      const order = spansFor('orders.create')!;
      const payment = spansFor('payments.charge')!;
      const job = spansFor('job order.fulfil')!;

      expect(payment.parentSpanContext?.spanId).toBe(order.spanContext().spanId);
      expect(job.spanContext().traceId).toBe(order.spanContext().traceId);
      expect(job.parentSpanContext?.spanId).toBe(order.spanContext().spanId);
      expect(order.attributes['order.id']).toBeDefined();
      expect(order.events.map((e) => e.name)).toEqual(expect.arrayContaining(['payment.approved', 'job.enqueued']));
    });

    it('marks spans as errors when payment is declined', async () => {
      await http.post('/orders').send({ customerId: 'cust_6', amount: 20_000 }).expect(402);
      const order = spans.getFinishedSpans().find((s) => s.name === 'orders.create')!;
      expect(order.status.code).toBe(2); // SpanStatusCode.ERROR
      expect(order.events.map((e) => e.name)).toContain('payment.declined');
    });

    it('retries a failing job and records each attempt', async () => {
      process.env.JOB_FAILURE_RATE = '1';
      const res = await http.post('/orders').set('x-request-id', 'req-retry').send({ customerId: 'c', amount: 1 }).expect(201);
      await waitFor(() => logs.some((l) => l.msg === 'Job failed permanently' && l.requestId === 'req-retry'));

      // All three attempts belong to the same trace as the request that enqueued them.
      const attempts = spans
        .getFinishedSpans()
        .filter((s) => s.name === 'job order.fulfil' && s.spanContext().traceId === traceOf(res.body.id));
      expect(attempts.map((s) => s.attributes['job.attempt'])).toEqual([1, 2, 3]);
      expect(attempts.every((s) => s.status.code === 2)).toBe(true);
    });
  });

  describe('metrics', () => {
    it('exposes RED metrics with templated routes and business counters', async () => {
      const created = await http.post('/orders').send({ customerId: 'm', amount: 10 }).expect(201);
      await http.get(`/orders/${created.body.id}`).expect(200);
      await waitFor(async () => (await http.get('/metrics')).text.includes('result="success"'));

      const { text } = await http.get('/metrics').expect(200);
      expect(text).toMatch(/http_server_request_duration_seconds_count\{[^}]*route="\/orders\/:id"[^}]*status_code="200"/);
      expect(text).not.toContain(created.body.id); // no ids in labels
      expect(text).toMatch(/orders_created_total\{outcome="paid"/);
      expect(text).toMatch(/payment_provider_request_duration_seconds_count\{[^}]*outcome="approved"/);
      expect(text).toMatch(/background_jobs_processed_total\{job="order.fulfil",result="success"/);
      expect(text).toContain('nodejs_eventloop_lag_seconds');
    });

    it('reports readiness', async () => {
      await http.get('/health/ready').expect(200, { status: 'ok', checks: { database: 'up' } });
    });
  });
});
