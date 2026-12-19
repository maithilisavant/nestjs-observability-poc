export type OrderStatus = 'PENDING_PAYMENT' | 'PAID' | 'PAYMENT_DECLINED' | 'PAYMENT_FAILED' | 'FULFILLED';

export interface Order {
  id: string;
  customerId: string;
  amount: number;
  currency: string;
  status: OrderStatus;
  paymentId?: string;
  createdAt: string;
  updatedAt: string;
}
