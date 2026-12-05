import { Body, Controller, Delete, Get, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, Staff, StaffGuard } from "../auth/staff.guard";
import { CouponsService } from "./coupons.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });
const uuid = z.string().uuid();
const amount = z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Enter an amount like "500" or "99.50"');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use a date like 2026-12-31");
const limit = z.number().int().min(1).max(1_000_000);
const coupon = z
  .object({
    code: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z0-9-]{3,30}$/, "Use 3–30 letters, digits or hyphens"),
    type: z.enum(["PERCENT", "FIXED"]),
    value: amount,
    scope: z.enum(["ALL", "CATEGORY", "PRODUCT"]),
    categoryId: uuid.nullish(),
    productId: uuid.nullish(),
    minSubtotal: amount.nullish(),
    maxDiscount: amount.nullish(),
    maxUses: limit.nullish(),
    perCustomerLimit: limit.nullish(),
    startsOn: day.nullish(),
    endsOn: day.nullish(),
    active: z.boolean(),
    notes: z.string().trim().max(500).nullish(),
  })
  .strict();

/** AD-CPN-01/01b · Coupons. */
@ApiTags("admin · coupons")
@Controller("admin/coupons")
@UseGuards(StaffGuard)
export class AdminCouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Get()
  @RequirePermissions("coupons.read")
  @ApiOperation({ summary: "All coupons with uses (orders that weren't cancelled) and status" })
  list() {
    return this.coupons.list();
  }

  @Get("options")
  @RequirePermissions("coupons.read")
  options() {
    return this.coupons.options();
  }

  @Get(":id")
  @RequirePermissions("coupons.read")
  get(@Param("id") id: string) {
    return this.coupons.get(uuid.parse(id));
  }

  @Post()
  @RequirePermissions("coupons.write")
  create(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    return this.coupons.create(s, coupon.parse(body), ctxOf(req));
  }

  @Put(":id")
  @RequirePermissions("coupons.write")
  update(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    return this.coupons.update(s, uuid.parse(id), coupon.parse(body), ctxOf(req));
  }

  @Delete(":id")
  @RequirePermissions("coupons.write")
  @ApiOperation({ summary: "Delete a coupon that has never been used (otherwise switch it off)" })
  remove(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.coupons.remove(s, uuid.parse(id), ctxOf(req));
  }
}
