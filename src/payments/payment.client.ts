import { Injectable } from '@nestjs/common';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { tracer } from '../observability/tracer';
import { MetricsService } from '../observability/metrics.service';
import { REQUEST_ID_HEADER } from '../observability/logger.config';

export interface ChargeRequest {
  orderId: string;
  amount: number;
  currency: string;
}

export interface ChargeResult {
  outcome: 'approved' | 'declined' | 'provider_error';
  paymentId?: string;
  reason?: string;
}

/**
 * Calls the external payment provider. The outgoing fetch is instrumented
 * automatically, which adds a `traceparent` header so the provider's spans
 * join our trace. We also forward x-request-id so both sides log the same id.
 */
@Injectable()
export class PaymentClient {
  constructor(
    private readonly metrics: MetricsService,
    @InjectPinoLogger(PaymentClient.name) private readonly logger: PinoLogger,
  ) {}

  private get baseUrl(): string {
    return process.env.PAYMENT_API_URL ?? `http://localhost:${process.env.PORT ?? 3000}/mock-payments`;
  }

  charge(request: ChargeRequest, requestId: string): Promise<ChargeResult> {
    return tracer.startActiveSpan(
      'payments.charge',
      { kind: SpanKind.INTERNAL, attributes: { 'order.id': request.orderId, 'peer.service': 'payment-provider' } },
      async (span) => {
        const stopTimer = this.metrics.paymentRequestDuration.startTimer();
        let result: ChargeResult;
        try {
          const res = await fetch(`${this.baseUrl}/charges`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', [REQUEST_ID_HEADER]: requestId },
            body: JSON.stringify(request),
            signal: AbortSignal.timeout(Number(process.env.PAYMENT_TIMEOUT_MS ?? 2000)),
          });
          const body = (await res.json().catch(() => ({}))) as { paymentId?: string; reason?: string };
          if (res.ok) {
            result = { outcome: 'approved', paymentId: body.paymentId };
          } else if (res.status === 402) {
            result = { outcome: 'declined', reason: body.reason };
          } else {
            result = { outcome: 'provider_error', reason: `HTTP ${res.status}` };
          }
        } catch (err) {
          // Timeouts and connection errors: the provider is unreachable.
          span.recordException(err as Error);
          result = { outcome: 'provider_error', reason: (err as Error).name };
        }

        stopTimer({ outcome: result.outcome });
        span.setAttribute('payment.outcome', result.outcome);
        if (result.outcome === 'provider_error') {
          span.setStatus({ code: SpanStatusCode.ERROR, message: result.reason });
          this.logger.error({ reason: result.reason }, 'Payment provider call failed');
        } else {
          this.logger.info({ outcome: result.outcome }, 'Payment provider responded');
        }
        span.end();
        return result;
      },
    );
  }
}
