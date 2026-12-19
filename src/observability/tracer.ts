import { trace } from '@opentelemetry/api';

/** Tracer for spans we create by hand around business steps. */
export const tracer = trace.getTracer('orders-service');
