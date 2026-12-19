import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { Order, OrderStatus } from './order.model';

export const ORDERS_REPOSITORY = Symbol('ORDERS_REPOSITORY');

export interface OrdersRepository {
  insert(data: Pick<Order, 'customerId' | 'amount' | 'currency'>): Promise<Order>;
  findById(id: string): Promise<Order | undefined>;
  updateStatus(id: string, status: OrderStatus, paymentId?: string): Promise<Order>;
  ping(): Promise<void>;
}

/** Used when DATABASE_URL is not set: zero setup for local runs and tests. */
export class InMemoryOrdersRepository implements OrdersRepository {
  private readonly orders = new Map<string, Order>();

  async insert(data: Pick<Order, 'customerId' | 'amount' | 'currency'>): Promise<Order> {
    const now = new Date().toISOString();
    const order: Order = { id: randomUUID(), ...data, status: 'PENDING_PAYMENT', createdAt: now, updatedAt: now };
    this.orders.set(order.id, order);
    return { ...order };
  }

  async findById(id: string): Promise<Order | undefined> {
    const order = this.orders.get(id);
    return order ? { ...order } : undefined;
  }

  async updateStatus(id: string, status: OrderStatus, paymentId?: string): Promise<Order> {
    const order = this.orders.get(id);
    if (!order) throw new Error(`Order ${id} not found`);
    Object.assign(order, { status, updatedAt: new Date().toISOString() }, paymentId ? { paymentId } : {});
    return { ...order };
  }

  async ping(): Promise<void> {}
}

/**
 * Postgres implementation. Every query shows up as a child span in the trace
 * automatically (instrumentation-pg), with the SQL statement as an attribute.
 */
export class PostgresOrdersRepository implements OrdersRepository, OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PostgresOrdersRepository.name);
  private readonly pool: Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 10 });
  }

  async onModuleInit(): Promise<void> {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS orders (
        id          uuid PRIMARY KEY,
        customer_id text NOT NULL,
        amount      numeric(12, 2) NOT NULL,
        currency    text NOT NULL,
        status      text NOT NULL,
        payment_id  text,
        created_at  timestamptz NOT NULL DEFAULT now(),
        updated_at  timestamptz NOT NULL DEFAULT now()
      )`);
    this.logger.log('Orders table ready');
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async insert(data: Pick<Order, 'customerId' | 'amount' | 'currency'>): Promise<Order> {
    const { rows } = await this.pool.query(
      `INSERT INTO orders (id, customer_id, amount, currency, status)
       VALUES ($1, $2, $3, $4, 'PENDING_PAYMENT') RETURNING *`,
      [randomUUID(), data.customerId, data.amount, data.currency],
    );
    return toOrder(rows[0]);
  }

  async findById(id: string): Promise<Order | undefined> {
    const { rows } = await this.pool.query('SELECT * FROM orders WHERE id = $1', [id]);
    return rows[0] ? toOrder(rows[0]) : undefined;
  }

  async updateStatus(id: string, status: OrderStatus, paymentId?: string): Promise<Order> {
    const { rows } = await this.pool.query(
      `UPDATE orders SET status = $2, payment_id = COALESCE($3, payment_id), updated_at = now()
       WHERE id = $1 RETURNING *`,
      [id, status, paymentId ?? null],
    );
    if (!rows[0]) throw new Error(`Order ${id} not found`);
    return toOrder(rows[0]);
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }
}

function toOrder(row: Record<string, unknown>): Order {
  return {
    id: row.id as string,
    customerId: row.customer_id as string,
    amount: Number(row.amount),
    currency: row.currency as string,
    status: row.status as OrderStatus,
    paymentId: (row.payment_id as string | null) ?? undefined,
    createdAt: new Date(row.created_at as string).toISOString(),
    updatedAt: new Date(row.updated_at as string).toISOString(),
  };
}
