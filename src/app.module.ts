import { Module } from "@nestjs/common";
import { APP_GUARD } from "@nestjs/core";
import { ThrottlerGuard, ThrottlerModule } from "@nestjs/throttler";
import { ArtworkModule } from "./artwork/artwork.module";
import { AuthModule } from "./auth/auth.module";
import { CatalogueModule } from "./catalogue/catalogue.module";
import { CommerceModule } from "./commerce/commerce.module";
import { ContentModule } from "./content/content.module";
import { EmailModule } from "./email/email.module";
import { FinanceModule } from "./finance/finance.module";
import { HealthController } from "./health/health.controller";
import { InsightsModule } from "./insights/insights.module";
import { InvoicesModule } from "./invoices/invoices.module";
import { LaunchModule } from "./launch/launch.module";
import { OperationsModule } from "./operations/operations.module";
import { PricingModule } from "./pricing/pricing.module";
import { PrismaModule } from "./prisma/prisma.module";
import { SalesModule } from "./sales/sales.module";
import { StorageModule } from "./storage/storage.module";

@Module({
  imports: [
    CommerceModule,
    // Per-instance rate limit. On Vercel each function instance counts separately,
    // so this is a first line of defence; the Vercel Firewall adds platform-wide limits.
    ThrottlerModule.forRoot({
      throttlers: [{ name: "default", ttl: 60_000, limit: 300 }],
      // Only the e2e suite sets this; it signs in many times from one address.
      skipIf: () => process.env.THROTTLE_DISABLED === "true",
    }),
    PrismaModule,
    EmailModule,
    StorageModule,
    CatalogueModule,
    PricingModule,
    AuthModule,
    ContentModule,
    SalesModule,
    OperationsModule,
    ArtworkModule,
    FinanceModule,
    InvoicesModule,
    InsightsModule,
    LaunchModule,
  ],
  controllers: [HealthController],
  providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
})
export class AppModule {}
