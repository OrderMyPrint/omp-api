import { Body, Controller, Get, Header, HttpCode, Post, Put, Query, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, RequireStepUp, Staff, StaffGuard } from "../auth/staff.guard";
import { istDay } from "../commerce/coupons.service";
import { ProblemException } from "../common/problem";
import { InsightsService } from "./insights.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-01");
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable();

/** From/to days for reports; defaults to this month so far (India time). Up to a year at a time. */
function reportRange(query: Record<string, string>) {
  const today = istDay(new Date())!;
  const { from = `${today.slice(0, 7)}-01`, to = today } = z
    .object({ from: day.optional(), to: day.optional() })
    .parse(query);
  if (from > to) throw new ProblemException(422, "RANGE_INVALID", "The start date is after the end date");
  if (Date.parse(to) - Date.parse(from) > 366 * 24 * 3600_000)
    throw new ProblemException(422, "RANGE_TOO_LONG", "Choose a range of a year or less");
  return { from, to };
}

@ApiTags("admin · overview, reports & settings")
@Controller("admin")
@UseGuards(StaffGuard)
export class AdminInsightsController {
  constructor(private readonly insights: InsightsService) {}

  @Get("dashboard")
  @RequirePermissions("dashboard.read")
  @ApiOperation({ summary: "Overview widgets; each one only for staff holding that module's permission" })
  dashboard(@Query() query: Record<string, string>, @Staff() s: StaffContext) {
    const { period = "today" } = z.object({ period: z.enum(["today", "7d", "month"]).optional() }).parse(query);
    return this.insights.dashboard(s, period);
  }

  @Get("order-flow")
  @RequirePermissions("orders.read")
  @ApiOperation({ summary: "Where orders are in the pipeline and which states they are going to (map waits on D-27)" })
  orderFlow(@Query() query: Record<string, string>) {
    const { days = "7", productId } = z
      .object({ days: z.enum(["7", "30", "90"]).optional(), productId: z.string().uuid().optional() })
      .parse(query);
    return this.insights.orderFlow(Number(days), productId);
  }

  @Get("reports")
  @RequirePermissions("reports.read")
  @ApiOperation({ summary: "Revenue, quote acceptance, on-time dispatch and revenue by category for a date range" })
  report(@Query() query: Record<string, string>) {
    const { from, to } = reportRange(query);
    return this.insights.report(from, to);
  }

  @Get("reports/orders.csv")
  @RequirePermissions("reports.read")
  @Header("Content-Type", "text/csv; charset=utf-8")
  @Header("Cache-Control", "no-store")
  @ApiOperation({ summary: "Paid orders in the range as CSV (no customer names or contact details); audited" })
  ordersCsv(@Query() query: Record<string, string>, @Staff() s: StaffContext, @Req() req: Request) {
    const { from, to } = reportRange(query);
    req.res?.setHeader("Content-Disposition", `attachment; filename="paid-orders-${from}-to-${to}.csv"`);
    return this.insights.ordersCsv(s, from, to, ctxOf(req));
  }

  @Get("settings")
  @RequirePermissions("settings.write")
  settings() {
    return this.insights.settings();
  }

  @Put("settings/business")
  @RequirePermissions("settings.write")
  @RequireStepUp()
  @ApiOperation({
    summary: "Business details (legal name, GSTIN, address, grievance officer); asks for the authenticator code",
  })
  saveBusiness(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        legalName: optionalText(200),
        gstin: z
          .string()
          .trim()
          .toUpperCase()
          .transform((v) => v || null)
          .nullable()
          .refine(
            (v) => v === null || /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v),
            "A GSTIN has 15 characters, like 24ABCDE1234F1Z5",
          ),
        registeredAddress: optionalText(500),
        grievanceOfficer: z
          .object({ name: z.string().trim().min(2).max(120), email: z.string().trim().toLowerCase().email().max(200) })
          .nullable(),
      })
      .strict()
      .parse(body);
    return this.insights.saveBusiness(s, input, ctxOf(req));
  }

  @Post("settings/email/test")
  @HttpCode(200)
  @RequirePermissions("settings.write")
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  @ApiOperation({ summary: "Send a test email to yourself (D-07); audited" })
  testEmail(@Staff() s: StaffContext, @Req() req: Request) {
    return this.insights.sendTestEmail(s, ctxOf(req));
  }
}
