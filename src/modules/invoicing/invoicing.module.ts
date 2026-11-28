import { Module } from '@nestjs/common';
import { TenantTypeOrmModule } from '../../common/tenancy/tenant-typeorm.module';
import { JwtModule } from '@nestjs/jwt';
import { InvoicingService } from './invoicing.service';
import { InvoicingController } from './invoicing.controller';
import { InvoiceEntity } from './entities/invoice.entity';
import { EcfSequenceEntity } from './entities/ecf-sequence.entity';
import { SaleEntity } from '../pos/entities/sale.entity';
import { TicketEntity } from '../tickets/entities/ticket.entity';
import { ProductEntity } from '../inventory/entities/product.entity';
import { SerialNumberEntity } from '../inventory/entities/serial-number.entity';
import { ClientEntity } from '../clients/entities/client.entity';
import { ContractEntity } from '../clients/entities/contract.entity';
import { PlanEntity } from '../plans/entities/plan.entity';
import { DgiiModule } from './dgii/dgii.module';
import { DgiiContingencyRecoveryService } from './dgii/dgii-contingency-recovery.service';
import { UsersModule } from '../users/users.module';
import { PrintingModule } from '../printing/printing.module';
import { CompanyModule } from '../company/company.module';
import { StorageModule } from '../storage/storage.module';

@Module({
  imports: [
    TenantTypeOrmModule.forFeature([
      InvoiceEntity,
      EcfSequenceEntity,
      SaleEntity,
      TicketEntity,
      ProductEntity,
      SerialNumberEntity,
      ClientEntity,
      ContractEntity,
      PlanEntity,
    ]),
    DgiiModule,
    UsersModule,
    PrintingModule,
    CompanyModule,
    StorageModule,
    JwtModule.register({}),
  ],
  controllers: [InvoicingController],
  providers: [InvoicingService, DgiiContingencyRecoveryService],
  exports: [InvoicingService, DgiiModule],
})
export class InvoicingModule {}
