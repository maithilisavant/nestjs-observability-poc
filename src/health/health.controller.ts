import { Controller, Get, Inject, ServiceUnavailableException } from '@nestjs/common';
import { ORDERS_REPOSITORY, OrdersRepository } from '../orders/orders.repository';

@Controller('health')
export class HealthController {
  constructor(@Inject(ORDERS_REPOSITORY) private readonly orders: OrdersRepository) {}

  /** Liveness: the process is up. Kubernetes restarts the pod if this fails. */
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: dependencies are reachable. Traffic is withheld if this fails. */
  @Get('ready')
  async ready() {
    try {
      await this.orders.ping();
      return { status: 'ok', checks: { database: 'up' } };
    } catch {
      throw new ServiceUnavailableException({ status: 'error', checks: { database: 'down' } });
    }
  }
}
