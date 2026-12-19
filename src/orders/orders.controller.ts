import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { CreateOrderDto } from './create-order.dto';
import { Order } from './order.model';
import { OrdersService } from './orders.service';

@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Post()
  create(@Body() dto: CreateOrderDto, @Req() req: Request & { id: string }): Promise<Order> {
    return this.orders.createOrder(dto, req.id);
  }

  @Get(':id')
  get(@Param('id', new ParseUUIDPipe()) id: string): Promise<Order> {
    return this.orders.getOrder(id);
  }
}
