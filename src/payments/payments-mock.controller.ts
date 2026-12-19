import { Body, Controller, HttpCode, HttpException, HttpStatus, Post } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';

/**
 * Stand-in for a third-party payment provider so the POC runs with no
 * accounts or keys. It is reached over real HTTP, so the trace shows a
 * genuine client -> server hop with context propagation.
 *
 * Behaviour (to make interesting traces):
 *  - amount > 10000           -> 402 declined (deterministic)
 *  - PAYMENT_MOCK_FAILURE_RATE -> share of calls that fail with 503
 *  - PAYMENT_MOCK_MAX_LATENCY_MS -> random latency up to this value
 */
@Controller('mock-payments')
export class PaymentsMockController {
  constructor(@InjectPinoLogger('PaymentProviderMock') private readonly logger: PinoLogger) {}

  @Post('charges')
  @HttpCode(201)
  async charge(@Body() body: { orderId: string; amount: number; currency: string }) {
    const maxLatency = Number(process.env.PAYMENT_MOCK_MAX_LATENCY_MS ?? 150);
    await new Promise((resolve) => setTimeout(resolve, Math.random() * maxLatency));

    if (Math.random() < Number(process.env.PAYMENT_MOCK_FAILURE_RATE ?? 0)) {
      this.logger.error({ orderId: body.orderId }, 'Provider internal error (simulated)');
      throw new HttpException({ message: 'Provider unavailable' }, HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (body.amount > 10_000) {
      this.logger.warn({ orderId: body.orderId }, 'Charge declined: amount over limit');
      throw new HttpException({ reason: 'amount_over_limit' }, HttpStatus.PAYMENT_REQUIRED);
    }
    const paymentId = `pay_${randomUUID().slice(0, 8)}`;
    this.logger.info({ orderId: body.orderId, paymentId }, 'Charge approved');
    return { paymentId, status: 'approved' };
  }
}
