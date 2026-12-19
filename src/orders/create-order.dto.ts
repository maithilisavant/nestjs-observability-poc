import { IsIn, IsNumber, IsOptional, IsPositive, IsString, Length } from 'class-validator';

export class CreateOrderDto {
  @IsString()
  @Length(1, 64)
  customerId: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  amount: number;

  @IsOptional()
  @IsIn(['INR', 'USD', 'EUR'])
  currency: string = 'INR';
}
