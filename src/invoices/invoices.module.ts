import { Body, Controller, Get, Header, HttpCode, Module, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import { AuthModule } from "../auth/auth.module";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, Staff, StaffGuard } from "../auth/staff.guard";
import { InvoicesService } from "./invoices.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });
const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01");
const filters = z.object({
  type: z.enum(["INVOICE", "CREDIT_NOTE"]).optional(),
  q: z.string().trim().max(80).optional(),
  from: day.optional(),
  to: day.optional(),
});

@ApiTags("admin · invoices & credit notes")
@Controller("admin/invoices")
@UseGuards(StaffGuard)
export class AdminInvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  @RequirePermissions("invoices.read")
  list(@Query() query: Record<string, string>) {
    const input = filters.extend({ page: z.coerce.number().int().min(1).max(10_000).default(1) }).parse(query);
    return this.invoices.list(input);
  }

  @Get("pending")
  @RequirePermissions("invoices.read")
  @ApiOperation({ summary: "Orders without an invoice, and paid refunds without a credit note" })
  pending() {
    return this.invoices.pending();
  }

  @Get("export.csv")
  @RequirePermissions("invoices.read")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Cache-Control", "no-store")
  @Header("Content-Disposition", 'attachment; filename="invoices.csv"')
  @ApiOperation({ summary: "For the accountant: one row per GST rate per document; audited" })
  export(@Query() query: Record<string, string>, @Staff() s: StaffContext, @Req() req: Request) {
    return this.invoices.exportCsv(s, filters.parse(query), ctxOf(req));
  }

  @Post()
  @RequirePermissions("invoices.issue")
  @ApiOperation({ summary: "Issue the tax invoice for an order. It can't be changed afterwards" })
  issue(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const { orderId } = z.object({ orderId: uuid }).strict().parse(body);
    return this.invoices.issue(s, orderId, ctxOf(req));
  }

  @Post("credit-notes")
  @RequirePermissions("invoices.issue")
  @ApiOperation({ summary: "Issue the credit note for a refund that was paid back" })
  credit(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const { refundId } = z.object({ refundId: uuid }).strict().parse(body);
    return this.invoices.creditNote(s, refundId, ctxOf(req));
  }

  @Get(":id")
  @RequirePermissions("invoices.read")
  one(@Param("id") id: string) {
    return this.invoices.get(uuid.parse(id));
  }

  @Post(":id/email")
  @HttpCode(200)
  @RequirePermissions("invoices.issue")
  email(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.invoices.sendToCustomer(s, uuid.parse(id), ctxOf(req));
  }
}

@Module({ imports: [AuthModule], controllers: [AdminInvoicesController], providers: [InvoicesService] })
export class InvoicesModule {}
