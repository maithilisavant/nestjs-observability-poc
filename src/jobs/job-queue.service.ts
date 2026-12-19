import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { context, propagation, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { randomUUID } from 'node:crypto';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import type { Logger as Pino } from 'pino';
import { tracer } from '../observability/tracer';
import { MetricsService } from '../observability/metrics.service';

export interface JobContext {
  jobId: string;
  attempt: number;
  /** Logger already bound to jobId, job name and the originating requestId. */
  logger: Pino;
}

type Handler<T> = (payload: T, ctx: JobContext) => Promise<void>;

interface QueuedJob {
  id: string;
  name: string;
  payload: unknown;
  requestId?: string;
  /** W3C trace context (traceparent/tracestate) captured when the job was enqueued. */
  traceCarrier: Record<string, string>;
  enqueuedAt: number;
  attempt: number;
  runAfter: number;
}

const MAX_ATTEMPTS = 3;

/**
 * A deliberately small in-process queue. The point is the observability
 * pattern, which is the same with BullMQ, SQS or Kafka:
 *
 *  1. On enqueue, inject the active trace context into the job data.
 *  2. On process, extract it and start a CONSUMER span under it.
 *  3. Bind requestId/jobId into the job's logger.
 *  4. Count, time and measure queue wait for every job.
 *
 * Without step 1 the background work starts a brand-new, unrelated trace and
 * you can no longer follow a request end to end.
 */
@Injectable()
export class JobQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly queue: QueuedJob[] = [];
  private readonly handlers = new Map<string, Handler<unknown>>();
  private timer?: NodeJS.Timeout;
  private busy = false;

  constructor(
    private readonly metrics: MetricsService,
    @InjectPinoLogger(JobQueueService.name) private readonly logger: PinoLogger,
  ) {}

  register<T>(name: string, handler: Handler<T>): void {
    this.handlers.set(name, handler as Handler<unknown>);
  }

  enqueue(name: string, payload: unknown, requestId?: string): string {
    const traceCarrier: Record<string, string> = {};
    propagation.inject(context.active(), traceCarrier);
    const job: QueuedJob = {
      id: randomUUID(),
      name,
      payload,
      requestId,
      traceCarrier,
      enqueuedAt: Date.now(),
      attempt: 1,
      runAfter: Date.now(),
    };
    this.queue.push(job);
    this.metrics.jobQueueDepth.set(this.queue.length);
    trace.getActiveSpan()?.addEvent('job.enqueued', { 'job.id': job.id, 'job.name': name });
    this.logger.info({ jobId: job.id, job: name }, 'Job enqueued');
    return job.id;
  }

  onModuleInit(): void {
    this.timer = setInterval(() => void this.tick(), 25);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /** Number of jobs still waiting (used by tests and readiness). */
  get pending(): number {
    return this.queue.length;
  }

  private async tick(): Promise<void> {
    if (this.busy) return;
    const index = this.queue.findIndex((j) => j.runAfter <= Date.now());
    if (index === -1) return;
    const [job] = this.queue.splice(index, 1);
    this.metrics.jobQueueDepth.set(this.queue.length);
    this.busy = true;
    try {
      await this.process(job);
    } finally {
      this.busy = false;
    }
  }

  private process(job: QueuedJob): Promise<void> {
    // Continue the trace that enqueued the job. Running inside the extracted
    // context also detaches us from whatever context the timer callback had.
    const parentContext = propagation.extract(ROOT_CONTEXT, job.traceCarrier);

    return tracer.startActiveSpan(
      `job ${job.name}`,
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          'messaging.system': 'in-process',
          'messaging.operation.type': 'process',
          'messaging.destination.name': job.name,
          'messaging.message.id': job.id,
          'job.attempt': job.attempt,
        },
      },
      parentContext,
      async (span) => {
        const log = this.logger.logger.child({
          jobId: job.id,
          job: job.name,
          attempt: job.attempt,
          requestId: job.requestId,
        });
        const handler = this.handlers.get(job.name);
        const waitSeconds = (Date.now() - job.enqueuedAt) / 1000;
        if (job.attempt === 1) this.metrics.jobQueueWait.observe({ job: job.name }, waitSeconds);
        const stopTimer = this.metrics.jobDuration.startTimer({ job: job.name });

        try {
          if (!handler) throw new Error(`No handler registered for job "${job.name}"`);
          log.info('Job started');
          await handler(job.payload, { jobId: job.id, attempt: job.attempt, logger: log });
          this.metrics.jobsProcessed.inc({ job: job.name, result: 'success' });
          log.info({ durationMs: Math.round(stopTimer() * 1000) }, 'Job completed');
        } catch (err) {
          stopTimer();
          span.recordException(err as Error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
          if (job.attempt < MAX_ATTEMPTS) {
            const delayMs = 100 * 2 ** job.attempt; // exponential backoff
            this.metrics.jobsProcessed.inc({ job: job.name, result: 'retry' });
            log.warn({ err, retryInMs: delayMs }, 'Job failed, will retry');
            this.queue.push({ ...job, attempt: job.attempt + 1, runAfter: Date.now() + delayMs });
            this.metrics.jobQueueDepth.set(this.queue.length);
          } else {
            this.metrics.jobsProcessed.inc({ job: job.name, result: 'failed' });
            log.error({ err }, 'Job failed permanently');
          }
        } finally {
          span.end();
        }
      },
    );
  }
}
