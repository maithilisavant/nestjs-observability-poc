import { Module } from '@nestjs/common';
import { PaymentClient } from './payment.client';
import { PaymentsMockController } from './payments-mock.controller';

@Module({
  controllers: [PaymentsMockController],
  providers: [PaymentClient],
  exports: [PaymentClient],
})
export class PaymentsModule {}
