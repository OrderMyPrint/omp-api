import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { AdminPaymentsController } from "./finance.controllers";
import { PaymentsService } from "./payments.service";

/** Payments and refund approval (AD-PAY). */
@Module({ imports: [AuthModule], controllers: [AdminPaymentsController], providers: [PaymentsService] })
export class FinanceModule {}
