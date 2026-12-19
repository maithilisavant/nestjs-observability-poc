import { Module } from '@nestjs/common';
import { JobsModule } from '../jobs/jobs.module';
import { PaymentsModule } from '../payments/payments.module';
import { OrderFulfilmentProcessor } from './order-fulfilment.processor';
import { OrdersController } from './orders.controller';
import {
  InMemoryOrdersRepository,
  ORDERS_REPOSITORY,
  PostgresOrdersRepository,
} from './orders.repository';
import { OrdersService } from './orders.service';

@Module({
  imports: [JobsModule, PaymentsModule],
  controllers: [OrdersController],
  providers: [
    OrdersService,
    OrderFulfilmentProcessor,
    {
      provide: ORDERS_REPOSITORY,
      useFactory: () =>
        process.env.DATABASE_URL
          ? new PostgresOrdersRepository(process.env.DATABASE_URL)
          : new InMemoryOrdersRepository(),
    },
  ],
  exports: [ORDERS_REPOSITORY],
})
export class OrdersModule {}
