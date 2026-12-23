import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Req, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, Staff, StaffGuard } from "../auth/staff.guard";
import { ProductionService } from "./production.service";
import { ShipmentsService } from "./shipments.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });
const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const short = (max: number) => z.string().trim().max(max);
const jobStatus = z.enum(["QUEUED", "PRINTING", "FINISHING", "QUALITY_CHECK", "DONE"]);

@ApiTags("admin · production & quality control")
@Controller("admin/production")
@UseGuards(StaffGuard)
export class AdminProductionController {
  constructor(private readonly production: ProductionService) {}

  @Get()
  @RequirePermissions("production.read")
  @ApiOperation({ summary: "Production board: items that can start, and jobs by stage" })
  board() {
    return this.production.board();
  }

  @Get("qc")
  @RequirePermissions("production.read")
  qcQueue() {
    return this.production.qcQueue();
  }

  @Post("jobs")
  @RequirePermissions("production.write")
  @ApiOperation({ summary: "Start a job for a paid (or credit-approved) order item" })
  start(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        orderItemId: uuid,
        /** No longer used: artwork is approved in Artwork review. Accepted so an open admin tab keeps working. */
        artworkChecked: z.boolean().optional(),
        artworkNote: short(500).optional(),
        dueOn: day.optional(),
        station: short(60).optional(),
      })
      .strict()
      .parse(body);
    return this.production.start(s, input, ctxOf(req));
  }

  @Get("jobs/:id")
  @RequirePermissions("production.read")
  job(@Param("id") id: string) {
    return this.production.job(uuid.parse(id));
  }

  @Post("jobs/:id/move")
  @HttpCode(200)
  @RequirePermissions("production.write")
  move(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({ status: jobStatus, station: short(60).nullable().optional() })
      .strict()
      .parse(body);
    return this.production.move(s, uuid.parse(id), input, ctxOf(req));
  }

  @Post("jobs/:id/qc")
  @HttpCode(200)
  @RequirePermissions("qc.write")
  @ApiOperation({ summary: "Pass (job done) or fail (back to printing, with a note)" })
  qc(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        result: z.enum(["PASS", "FAIL"]),
        checklist: z.record(z.string().max(120), z.boolean()),
        notes: short(1000).optional(),
      })
      .strict()
      .parse(body);
    return this.production.qc(s, uuid.parse(id), input, ctxOf(req));
  }
}

@ApiTags("admin · shipments")
@Controller("admin/shipments")
@UseGuards(StaffGuard)
export class AdminShipmentsController {
  constructor(private readonly shipments: ShipmentsService) {}

  @Get()
  @RequirePermissions("shipments.read")
  list() {
    return this.shipments.list();
  }

  @Get("ready")
  @RequirePermissions("shipments.read")
  @ApiOperation({ summary: "Orders with quality-checked items that aren't shipped yet" })
  ready() {
    return this.shipments.ready();
  }

  @Post()
  @RequirePermissions("shipments.write")
  @ApiOperation({ summary: "Pack a shipment for all or part of an order" })
  create(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        orderId: uuid,
        items: z
          .array(z.object({ orderItemId: uuid, quantity: z.number().int().min(1).max(10_000_000) }).strict())
          .min(1)
          .max(50),
        carrier: short(60).optional(),
        awb: short(60).optional(),
        trackingUrl: z.string().trim().url().max(300).startsWith("https://").optional(),
        notes: short(500).optional(),
      })
      .strict()
      .parse(body);
    return this.shipments.create(s, input, ctxOf(req));
  }

  @Get(":id")
  @RequirePermissions("shipments.read")
  one(@Param("id") id: string) {
    return this.shipments.get(uuid.parse(id));
  }

  @Patch(":id")
  @RequirePermissions("shipments.write")
  update(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        carrier: short(60).nullable().optional(),
        awb: short(60).nullable().optional(),
        trackingUrl: z.string().trim().url().max(300).startsWith("https://").nullable().optional(),
        notes: short(500).nullable().optional(),
      })
      .strict()
      .parse(body);
    return this.shipments.update(s, uuid.parse(id), input, ctxOf(req));
  }

  @Delete(":id")
  @RequirePermissions("shipments.write")
  remove(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.shipments.remove(s, uuid.parse(id), ctxOf(req));
  }

  @Post(":id/dispatch")
  @HttpCode(200)
  @RequirePermissions("shipments.write")
  dispatch(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.shipments.dispatch(s, uuid.parse(id), ctxOf(req));
  }

  @Post(":id/progress")
  @HttpCode(200)
  @RequirePermissions("shipments.write")
  @ApiOperation({ summary: "Record courier progress: in transit, out for delivery, problem, delivered or returned" })
  progress(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        status: z.enum(["IN_TRANSIT", "OUT_FOR_DELIVERY", "EXCEPTION", "DELIVERED", "RETURNED"]),
        note: short(500).optional(),
      })
      .strict()
      .parse(body);
    return this.shipments.progress(s, uuid.parse(id), input, ctxOf(req));
  }

  @Post(":id/deliver")
  @HttpCode(200)
  @RequirePermissions("shipments.write")
  deliver(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.shipments.deliver(s, uuid.parse(id), ctxOf(req));
  }
}
