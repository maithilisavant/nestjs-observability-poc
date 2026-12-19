import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { trace } from '@opentelemetry/api';
import { JobContext, JobQueueService } from '../jobs/job-queue.service';
import { ORDERS_REPOSITORY, OrdersRepository } from './orders.repository';
import { FULFIL_ORDER_JOB } from './orders.service';

/** Background step: reserve stock, book the courier, mark the order fulfilled. */
@Injectable()
export class OrderFulfilmentProcessor implements OnModuleInit {
  constructor(
    private readonly jobs: JobQueueService,
    @Inject(ORDERS_REPOSITORY) private readonly orders: OrdersRepository,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ orderId: string }>(FULFIL_ORDER_JOB, (payload, ctx) => this.fulfil(payload, ctx));
  }

  private async fulfil({ orderId }: { orderId: string }, ctx: JobContext): Promise<void> {
    trace.getActiveSpan()?.setAttribute('order.id', orderId);
    const failureRate = Number(process.env.JOB_FAILURE_RATE ?? 0);
    if (Math.random() < failureRate) {
      throw new Error('Courier booking API timed out'); // simulated, to show retries in traces and logs
    }
    await new Promise((resolve) => setTimeout(resolve, 50 + Math.random() * 100)); // simulated work
    await this.orders.updateStatus(orderId, 'FULFILLED');
    ctx.logger.info({ orderId }, 'Order fulfilled');
  }
}
