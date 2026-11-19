import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, RequireStepUp, Staff, StaffGuard } from "../auth/staff.guard";
import { PaymentsService } from "./payments.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });
const uuid = z.string().uuid();
const text = (min: number, max: number) => z.string().trim().min(min).max(max);

@ApiTags("admin · payments & refunds")
@Controller("admin")
@UseGuards(StaffGuard)
export class AdminPaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Get("payments")
  @RequirePermissions("payments.read")
  @ApiOperation({ summary: "Payments; statuses change only on verified gateway events" })
  list(@Query() query: Record<string, string>) {
    return this.payments.payments(
      z
        .object({
          status: z.enum(["CREATED", "CAPTURED", "FAILED"]).optional(),
          q: z.string().trim().max(60).optional(),
        })
        .parse(query),
    );
  }

  @Get("payments/events")
  @RequirePermissions("payments.read")
  @ApiOperation({ summary: "Gateway webhooks received, including rejected ones" })
  events() {
    return this.payments.events();
  }

  @Get("refunds")
  @RequirePermissions("payments.read")
  refunds(@Query() query: Record<string, string>) {
    return this.payments.refunds(
      z.object({ status: z.enum(["REQUESTED", "APPROVED", "PROCESSED", "REJECTED"]).optional() }).parse(query),
    );
  }

  @Post("refunds")
  @RequirePermissions("refunds.request")
  @ApiOperation({ summary: "Request a refund on a paid order (approved by someone else)" })
  request(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        orderId: uuid,
        amount: z.string().regex(/^\d{1,10}(\.\d{1,2})?$/, 'Enter an amount like "250" or "250.50"'),
        reason: text(5, 300),
      })
      .strict()
      .parse(body);
    return this.payments.request(s, input, ctxOf(req));
  }

  @Get("refunds/:id")
  @RequirePermissions("payments.read")
  refund(@Param("id") id: string) {
    return this.payments.refund(uuid.parse(id));
  }

  @Post("refunds/:id/approve")
  @HttpCode(200)
  @RequirePermissions("refunds.approve")
  @RequireStepUp()
  @ApiOperation({ summary: "Approve (not your own request; asks for the authenticator code)" })
  approve(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.payments.approve(s, uuid.parse(id), ctxOf(req));
  }

  @Post("refunds/:id/reject")
  @HttpCode(200)
  @RequirePermissions("refunds.approve")
  @RequireStepUp()
  reject(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const { reason } = z
      .object({ reason: text(5, 300) })
      .strict()
      .parse(body);
    return this.payments.reject(s, uuid.parse(id), reason, ctxOf(req));
  }

  @Post("refunds/:id/complete")
  @HttpCode(200)
  @RequirePermissions("refunds.approve")
  @RequireStepUp()
  @ApiOperation({ summary: "Record that an approved refund was paid back, with its reference" })
  complete(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({ method: text(2, 60), reference: text(3, 80) })
      .strict()
      .parse(body);
    return this.payments.complete(s, uuid.parse(id), input, ctxOf(req));
  }
}
