import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { AdminProductionController, AdminShipmentsController } from "./operations.controllers";
import { ProductionService } from "./production.service";
import { ShipmentsService } from "./shipments.service";

/** Production jobs, quality control and shipments (AD-PRD, AD-QC, AD-SHP). */
@Module({
  imports: [AuthModule],
  controllers: [AdminProductionController, AdminShipmentsController],
  providers: [ProductionService, ShipmentsService],
  exports: [ProductionService],
})
export class OperationsModule {}
