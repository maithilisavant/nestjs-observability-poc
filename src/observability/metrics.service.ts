import { Injectable } from '@nestjs/common';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';

/**
 * All Prometheus metrics for the service live here, so names, labels and
 * buckets are defined once. Labels are kept low-cardinality on purpose:
 * route templates ("/orders/:id"), never raw URLs or ids.
 */
@Injectable()
export class MetricsService {
  readonly registry = new Registry();

  readonly httpRequestDuration = new Histogram({
    name: 'http_server_request_duration_seconds',
    help: 'Duration of HTTP requests handled by the service',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly ordersCreated = new Counter({
    name: 'orders_created_total',
    help: 'Orders accepted by the API, by payment outcome',
    labelNames: ['outcome'] as const,
    registers: [this.registry],
  });

  readonly paymentRequestDuration = new Histogram({
    name: 'payment_provider_request_duration_seconds',
    help: 'Latency of calls to the external payment provider',
    labelNames: ['outcome'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
    registers: [this.registry],
  });

  readonly jobsProcessed = new Counter({
    name: 'background_jobs_processed_total',
    help: 'Background jobs processed, by job name and result',
    labelNames: ['job', 'result'] as const,
    registers: [this.registry],
  });

  readonly jobDuration = new Histogram({
    name: 'background_job_duration_seconds',
    help: 'How long background jobs take to run',
    labelNames: ['job'] as const,
    buckets: [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
    registers: [this.registry],
  });

  readonly jobQueueWait = new Histogram({
    name: 'background_job_queue_wait_seconds',
    help: 'Time a job waited in the queue before a worker picked it up',
    labelNames: ['job'] as const,
    buckets: [0.001, 0.01, 0.05, 0.1, 0.5, 1, 5],
    registers: [this.registry],
  });

  readonly jobQueueDepth = new Gauge({
    name: 'background_job_queue_depth',
    help: 'Jobs waiting to be processed',
    registers: [this.registry],
  });

  constructor() {
    this.registry.setDefaultLabels({ service: process.env.OTEL_SERVICE_NAME ?? 'orders-service' });
    // CPU, memory, event-loop lag, GC and handle counts for the Node process.
    collectDefaultMetrics({ register: this.registry });
  }
}
