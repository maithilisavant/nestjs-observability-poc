import { HttpException, HttpStatus, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { SpanStatusCode } from '@opentelemetry/api';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { tracer } from '../observability/tracer';
import { MetricsService } from '../observability/metrics.service';
import { JobQueueService } from '../jobs/job-queue.service';
import { PaymentClient } from '../payments/payment.client';
import { CreateOrderDto } from './create-order.dto';
import { Order } from './order.model';
import { ORDERS_REPOSITORY, OrdersRepository } from './orders.repository';

export const FULFIL_ORDER_JOB = 'order.fulfil';

@Injectable()
export class OrdersService {
  constructor(
    @Inject(ORDERS_REPOSITORY) private readonly orders: OrdersRepository,
    private readonly payments: PaymentClient,
    private readonly jobs: JobQueueService,
    private readonly metrics: MetricsService,
    @InjectPinoLogger(OrdersService.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * The workflow this POC makes observable:
   *   API -> database insert -> external payment call -> background fulfilment job
   * Each step is a span in one trace, and each log line carries the same
   * requestId and traceId.
   */
  createOrder(dto: CreateOrderDto, requestId: string): Promise<Order> {
    return tracer.startActiveSpan('orders.create', async (span) => {
      span.setAttributes({
        'order.customer_id': dto.customerId,
        'order.amount': dto.amount,
        'order.currency': dto.currency,
      });
      try {
        const order = await this.orders.insert(dto);
        span.setAttribute('order.id', order.id);
        this.logger.assign({ orderId: order.id }); // every later line in this request carries orderId
        this.logger.info({ customerId: dto.customerId, amount: dto.amount, currency: dto.currency }, 'Order created');

        const payment = await this.payments.charge(
          { orderId: order.id, amount: order.amount, currency: order.currency },
          requestId,
        );

        if (payment.outcome === 'provider_error') {
          await this.orders.updateStatus(order.id, 'PAYMENT_FAILED');
          this.metrics.ordersCreated.inc({ outcome: 'payment_failed' });
          throw new HttpException(
            { message: 'Payment provider unavailable, please retry', orderId: order.id },
            HttpStatus.SERVICE_UNAVAILABLE,
          );
        }

        if (payment.outcome === 'declined') {
          await this.orders.updateStatus(order.id, 'PAYMENT_DECLINED');
          this.metrics.ordersCreated.inc({ outcome: 'declined' });
          span.addEvent('payment.declined', { 'payment.reason': payment.reason ?? 'unknown' });
          this.logger.warn({ reason: payment.reason }, 'Payment declined');
          throw new HttpException(
            { message: 'Payment declined', orderId: order.id, reason: payment.reason },
            HttpStatus.PAYMENT_REQUIRED,
          );
        }

        const paid = await this.orders.updateStatus(order.id, 'PAID', payment.paymentId);
        span.addEvent('payment.approved', { 'payment.id': payment.paymentId ?? '' });
        this.logger.info({ paymentId: payment.paymentId }, 'Payment approved');

        // Hand off slow work. The job carries the trace context and the requestId,
        // so its spans and logs join this request's trace.
        const jobId = this.jobs.enqueue(FULFIL_ORDER_JOB, { orderId: order.id }, requestId);
        span.setAttribute('job.id', jobId);

        this.metrics.ordersCreated.inc({ outcome: 'paid' });
        return paid;
      } catch (err) {
        const status = err instanceof HttpException ? err.getStatus() : 500;
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        if (status >= 500) span.recordException(err as Error);
        throw err;
      } finally {
        span.end();
      }
    });
  }

  async getOrder(id: string): Promise<Order> {
    const order = await this.orders.findById(id);
    if (!order) throw new NotFoundException({ message: 'Order not found', orderId: id });
    return order;
  }
}
