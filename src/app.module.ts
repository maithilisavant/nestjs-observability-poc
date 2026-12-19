import { DynamicModule, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import type { DestinationStream } from 'pino';
import { APP_FILTER } from '@nestjs/core';
import { LoggerModule } from 'nestjs-pino';
import { buildLoggerParams } from './observability/logger.config';
import { ObservabilityModule } from './observability/observability.module';
import { HttpMetricsMiddleware } from './observability/http-metrics.middleware';
import { AllExceptionsFilter } from './observability/all-exceptions.filter';
import { OrdersModule } from './orders/orders.module';
import { PaymentsModule } from './payments/payments.module';
import { HealthModule } from './health/health.module';

export interface AppOptions {
  /** Where logs go. Defaults to stdout; tests pass a stream to inspect them. */
  logStream?: DestinationStream;
}

@Module({})
export class AppModule implements NestModule {
  static register(options: AppOptions = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot(buildLoggerParams(options.logStream)),
        ObservabilityModule,
        PaymentsModule,
        OrdersModule,
        HealthModule,
      ],
      providers: [{ provide: APP_FILTER, useClass: AllExceptionsFilter }],
    };
  }

  configure(consumer: MiddlewareConsumer) {
    consumer.apply(HttpMetricsMiddleware).forRoutes('*');
  }
}
