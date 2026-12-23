import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { AdminInsightsController } from "./insights.controllers";
import { InsightsService } from "./insights.service";
import { WorkspaceService } from "./workspace.service";

/** Overview dashboard, order flow, reports and business settings (AD-DASH, AD-MAP, AD-RPT, AD-SET). */
@Module({
  imports: [AuthModule],
  controllers: [AdminInsightsController],
  providers: [InsightsService, WorkspaceService],
})
export class InsightsModule {}
