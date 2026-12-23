import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { Throttle } from "@nestjs/throttler";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import type { Request } from "express";
import { z } from "zod";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, Staff, StaffGuard } from "../auth/staff.guard";
import { ArtworkService, REASONS, type ReasonCode } from "./artwork.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });
const uuid = z.string().uuid();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const uploadInput = z
  .object({
    orderItemId: uuid,
    slotKey: z.string().min(1).max(80),
    fileName: z.string().trim().min(3).max(200),
    sizeBytes: z.number().int().positive().max(1_000_000_000),
    note: z.string().trim().max(500).optional(),
  })
  .strict();
const tokenOf = (v: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9_-]{43}$/, "Not a valid link")
    .parse(v);

@ApiTags("admin · artwork review")
@Controller("admin/artwork")
@UseGuards(StaffGuard)
export class AdminArtworkController {
  constructor(private readonly artwork: ArtworkService) {}

  @Get()
  @RequirePermissions("artwork.read")
  @ApiOperation({ summary: "Files waiting for review, longest wait first" })
  queue(@Query() query: Record<string, string>) {
    const { filter = "all", q } = z
      .object({
        filter: z.enum(["all", "cdr", "revision", "warnings", "done"]).optional(),
        q: z.string().trim().max(80).optional(),
      })
      .parse(query);
    return this.artwork.queue(filter, q);
  }

  @Get("missing")
  @RequirePermissions("artwork.read")
  @ApiOperation({ summary: "Order items still waiting for a file from the customer" })
  missing() {
    return this.artwork.missing();
  }

  @Get("orders/:orderId")
  @RequirePermissions("orders.read")
  forOrder(@Param("orderId") id: string) {
    return this.artwork.forOrder(uuid.parse(id));
  }

  @Post("orders/:orderId/link")
  @HttpCode(200)
  @RequirePermissions("artwork.review")
  @ApiOperation({ summary: "Create the customer's private upload link; optionally email it" })
  link(@Param("orderId") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const { send } = z.object({ send: z.boolean() }).strict().parse(body);
    return this.artwork.createLink(s, uuid.parse(id), send, ctxOf(req));
  }

  @Delete("orders/:orderId/link")
  @RequirePermissions("artwork.review")
  @ApiOperation({ summary: "Stop every upload link of this order from working" })
  revoke(@Param("orderId") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.artwork.revokeLinks(s, uuid.parse(id), ctxOf(req));
  }

  @Post("uploads")
  @RequirePermissions("artwork.review")
  @ApiOperation({ summary: "Start an upload for a customer: returns a signed link to PUT the file to" })
  start(@Body() body: unknown, @Staff() s: StaffContext) {
    return this.artwork.startUpload(uploadInput.parse(body), { kind: "staff", id: s.user.id });
  }

  @Post("uploads/:id/complete")
  @HttpCode(200)
  @RequirePermissions("artwork.review")
  @ApiOperation({ summary: "Check the stored file and add it to the review queue" })
  complete(@Param("id") id: string, @Staff() s: StaffContext, @Req() req: Request) {
    return this.artwork.completeUpload(uuid.parse(id), { kind: "staff", id: s.user.id }, ctxOf(req));
  }

  @Post("items/:itemId/slots/:slotKey/waive")
  @HttpCode(200)
  @RequirePermissions("artwork.review")
  @ApiOperation({ summary: "Record that no file is needed for this slot (reason required)" })
  waive(
    @Param("itemId") itemId: string,
    @Param("slotKey") slotKey: string,
    @Body() body: unknown,
    @Staff() s: StaffContext,
    @Req() req: Request,
  ) {
    const { reason } = z
      .object({ reason: z.string().trim().min(5).max(300) })
      .strict()
      .parse(body);
    return this.artwork.waive(s, uuid.parse(itemId), slotKey, reason, ctxOf(req));
  }

  @Get(":id")
  @RequirePermissions("artwork.read")
  one(@Param("id") id: string) {
    return this.artwork.get(uuid.parse(id));
  }

  @Post(":id/file")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  @RequirePermissions("artwork.read")
  @ApiOperation({ summary: "A link to the file that works for 10 minutes. Downloads are audited" })
  file(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const { mode } = z
      .object({ mode: z.enum(["download", "preview"]) })
      .strict()
      .parse(body);
    return this.artwork.fileUrl(s, uuid.parse(id), mode, ctxOf(req));
  }

  @Post(":id/review")
  @HttpCode(200)
  @RequirePermissions("artwork.review")
  @ApiOperation({ summary: "Approve (and optionally create the job), ask for a change, or reject" })
  review(@Param("id") id: string, @Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        decision: z.enum(["APPROVE", "REVISION", "REJECT"]),
        reasonCodes: z
          .array(z.enum(Object.keys(REASONS) as [ReasonCode, ...ReasonCode[]]))
          .max(5)
          .optional(),
        message: z.string().trim().max(1000).optional(),
        openedInEditor: z.boolean().optional(),
        notify: z.boolean().optional(),
        startJob: z
          .object({ dueOn: day.optional(), station: z.string().trim().max(60).optional() })
          .strict()
          .optional(),
      })
      .strict()
      .parse(body);
    return this.artwork.review(s, uuid.parse(id), input, ctxOf(req));
  }
}

/** The customer's private upload page (storefront /artwork/…). The token in the address is the only key. */
@ApiTags("artwork upload")
@Controller("artwork/links/:token")
@Throttle({ default: { limit: 60, ttl: 60_000 } })
export class ArtworkLinksController {
  constructor(private readonly artwork: ArtworkService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  page(@Param("token") token: string) {
    return this.artwork.customerPage(tokenOf(token));
  }

  @Post("uploads")
  start(@Param("token") token: string, @Body() body: unknown) {
    return this.artwork.customerStart(tokenOf(token), uploadInput.parse(body));
  }

  @Post("uploads/:id/complete")
  @HttpCode(200)
  complete(@Param("token") token: string, @Param("id") id: string) {
    return this.artwork.customerComplete(tokenOf(token), uuid.parse(id));
  }
}
