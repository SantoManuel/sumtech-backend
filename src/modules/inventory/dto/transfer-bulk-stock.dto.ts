import { IsNotEmpty, IsUUID, IsInt, Min, IsOptional, IsString, MaxLength } from 'class-validator';

/** Mueve una cantidad de un producto a granel de UN almacén a OTRO (ver InventoryService.transferBulkStock). */
export class TransferBulkStockDto {
  @IsNotEmpty()
  @IsUUID('4')
  productId: string;

  @IsNotEmpty()
  @IsUUID('4')
  fromWarehouseId: string;

  @IsNotEmpty()
  @IsUUID('4')
  toWarehouseId: string;

  @IsNotEmpty()
  @IsInt()
  @Min(1)
  quantity: number;

  @IsOptional()
  @IsString()
  @MaxLength(255)
  notes?: string;
}
