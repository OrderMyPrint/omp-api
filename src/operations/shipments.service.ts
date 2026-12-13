import { Injectable, Optional } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { ProblemException } from "../common/problem";
import { EmailService } from "../email/email.service";
import { orderDispatched } from "../email/templates";
import { PrismaService } from "../prisma/prisma.service";

const include = {
  order: { select: { id: true, orderNumber: true, contact: true, companyName: true, shippingAddress: true } },
  items: { include: { orderItem: { select: { productName: true, quantity: true } } } },
} satisfies Prisma.ShipmentInclude;
type Row = Prisma.ShipmentGetPayload<{ include: typeof include }>;

/** AD-SHP-01/02 · Shipments. Courier and AWB are entered by hand in Release 1 (D-06b). */
@Injectable()
export class ShipmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly email?: EmailService,
  ) {}

  private view(s: Row) {
    return {
      id: s.id,
      number: s.number,
      status: s.status,
      carrier: s.carrier,
      awb: s.awb,
      trackingUrl: s.trackingUrl,
      notes: s.notes,
      createdAt: s.createdAt,
      dispatchedAt: s.dispatchedAt,
      deliveredAt: s.deliveredAt,
      order: {
        id: s.order.id,
        number: s.order.orderNumber,
        customer: s.order.companyName ?? (s.order.contact as { name: string }).name,
        shippingAddress: s.order.shippingAddress,
      },
      items: s.items.map((i) => ({
        orderItemId: i.orderItemId,
        product: i.orderItem.productName,
        quantity: i.quantity,
        ordered: i.orderItem.quantity,
      })),
    };
  }

  async list() {
    const rows = await this.prisma.shipment.findMany({ orderBy: { createdAt: "desc" }, take: 300, include });
    const carriers = await this.prisma.shipment.findMany({
      where: { carrier: { not: null } },
      distinct: ["carrier"],
      select: { carrier: true },
      take: 50,
    });
    return { shipments: rows.map((s) => this.view(s)), carriers: carriers.map((c) => c.carrier!) };
  }

  /** What is left to ship for an order: quality-checked quantities not yet in a shipment. */
  private async remaining(tx: Prisma.TransactionClient | PrismaService, orderId: string) {
    const items = await tx.orderItem.findMany({
      where: { orderId, status: "ACTIVE" },
      include: { job: { select: { status: true, number: true } }, shipmentItems: { select: { quantity: true } } },
      orderBy: { id: "asc" },
    });
    return items.map((i) => {
      const shipped = i.shipmentItems.reduce((sum, s) => sum + s.quantity, 0);
      return {
        orderItemId: i.id,
        product: i.productName,
        ordered: i.quantity,
        shipped,
        done: i.job?.status === "DONE",
        job: i.job?.number ?? null,
        /** Ready to pack now. */
        available: i.job?.status === "DONE" ? i.quantity - shipped : 0,
      };
    });
  }

  /** Orders with something that has passed quality control and isn't shipped yet. */
  async ready() {
    const orders = await this.prisma.order.findMany({
      where: {
        status: { in: ["IN_PRODUCTION", "READY_TO_DISPATCH", "DISPATCHED"] },
        jobs: { some: { status: "DONE" } },
      },
      orderBy: { placedAt: "asc" },
      take: 200,
    });
    const out = [];
    for (const o of orders) {
      const items = await this.remaining(this.prisma, o.id);
      if (items.some((i) => i.available > 0))
        out.push({
          id: o.id,
          number: o.orderNumber,
          onHold: o.onHold,
          customer: o.companyName ?? (o.contact as { name: string }).name,
          shippingAddress: o.shippingAddress,
          items,
        });
    }
    return out;
  }

  async get(id: string) {
    const s = await this.prisma.shipment.findUnique({ where: { id }, include });
    if (!s) throw new ProblemException(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    return this.view(s);
  }

  async create(
    actor: StaffContext,
    input: {
      orderId: string;
      items: { orderItemId: string; quantity: number }[];
      carrier?: string;
      awb?: string;
      trackingUrl?: string;
      notes?: string;
    },
    ctx: AuditContext,
  ) {
    const order = await this.prisma.order.findUnique({ where: { id: input.orderId } });
    if (!order) throw new ProblemException(404, "ORDER_NOT_FOUND", "Order not found");
    if (order.status === "CANCELLED") throw new ProblemException(409, "ORDER_CANCELLED", "This order was cancelled");
    if (order.onHold) throw new ProblemException(409, "ORDER_ON_HOLD", "This order is on hold. Release it first");
    const shipment = await this.prisma.$transaction(
      async (tx) => {
        const left = await this.remaining(tx, order.id);
        for (const line of input.items) {
          const item = left.find((l) => l.orderItemId === line.orderItemId);
          if (!item) throw new ProblemException(422, "ITEM_INVALID", "An item isn't an active item of this order");
          if (!item.done)
            throw new ProblemException(422, "ITEM_NOT_READY", `${item.product} hasn't passed quality control yet`);
          if (line.quantity > item.available)
            throw new ProblemException(
              422,
              "QUANTITY_TOO_HIGH",
              `Only ${item.available} of ${item.product} left to ship`,
            );
        }
        const seq = await tx.counter.upsert({
          where: { key: "shipment" },
          update: { last: { increment: 1 } },
          create: { key: "shipment", last: 1 },
        });
        const created = await tx.shipment.create({
          data: {
            number: `SH-${String(seq.last).padStart(4, "0")}`,
            orderId: order.id,
            carrier: input.carrier || null,
            awb: input.awb || null,
            trackingUrl: input.trackingUrl || null,
            notes: input.notes || null,
            createdById: actor.user.id,
            items: { create: input.items.map((i) => ({ orderItemId: i.orderItemId, quantity: i.quantity })) },
          },
        });
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            kind: "shipment.created",
            message: `Shipment ${created.number} packed`,
            actorKind: "staff",
            actorId: actor.user.id,
          },
        });
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          "shipment.created",
          { type: "shipment", id: created.id },
          { after: { number: created.number, order: order.orderNumber, items: input.items } },
          tx,
        );
        return created;
      },
      { timeout: 20_000 },
    );
    return this.get(shipment.id);
  }

  async update(
    actor: StaffContext,
    id: string,
    input: { carrier?: string | null; awb?: string | null; trackingUrl?: string | null; notes?: string | null },
    ctx: AuditContext,
  ) {
    const s = await this.prisma.shipment.findUnique({ where: { id } });
    if (!s) throw new ProblemException(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    if (s.status === "DELIVERED")
      throw new ProblemException(409, "SHIPMENT_CLOSED", "A delivered shipment can't be changed");
    await this.prisma.shipment.update({ where: { id }, data: input });
    await this.audit.record(
      { ...ctx, actorId: actor.user.id },
      "shipment.updated",
      { type: "shipment", id },
      { before: { carrier: s.carrier, awb: s.awb }, after: input },
    );
    return this.get(id);
  }

  /** Removes a packed shipment that hasn't left yet, so its items can be packed again. */
  async remove(actor: StaffContext, id: string, ctx: AuditContext) {
    const s = await this.prisma.shipment.findUnique({ where: { id } });
    if (!s) throw new ProblemException(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    if (s.status !== "PACKED")
      throw new ProblemException(409, "ALREADY_DISPATCHED", "A dispatched shipment can't be removed");
    await this.prisma.$transaction(async (tx) => {
      await tx.shipment.delete({ where: { id } });
      await tx.orderEvent.create({
        data: {
          orderId: s.orderId,
          kind: "shipment.removed",
          message: `Shipment ${s.number} removed before dispatch`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "shipment.removed",
        { type: "shipment", id },
        undefined,
        tx,
      );
    });
    return { removed: true };
  }

  /** Order status follows its shipments: dispatched / delivered once everything ordered has gone / arrived. */
  private async syncOrder(tx: Prisma.TransactionClient, orderId: string) {
    const [order, left, shipments] = await Promise.all([
      tx.order.findUniqueOrThrow({ where: { id: orderId } }),
      this.remaining(tx, orderId),
      tx.shipment.findMany({ where: { orderId } }),
    ]);
    const allPacked = left.length > 0 && left.every((i) => i.shipped >= i.ordered);
    if (!allPacked || !shipments.length) return;
    const next = shipments.every((s) => s.status === "DELIVERED")
      ? "DELIVERED"
      : shipments.every((s) => s.status !== "PACKED")
        ? "DISPATCHED"
        : null;
    if (next && next !== order.status && order.status !== "CANCELLED") {
      await tx.order.update({ where: { id: orderId }, data: { status: next } });
      await tx.orderEvent.create({
        data: {
          orderId,
          kind: `order.${next.toLowerCase()}`,
          message: next === "DELIVERED" ? "Order delivered" : "Order dispatched",
          actorKind: "system",
        },
      });
    }
  }

  async dispatch(actor: StaffContext, id: string, ctx: AuditContext) {
    const s = await this.prisma.shipment.findUnique({ where: { id }, include: { order: true } });
    if (!s) throw new ProblemException(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    if (s.status !== "PACKED") throw new ProblemException(409, "ALREADY_DISPATCHED", "This shipment has already left");
    if (s.order.onHold) throw new ProblemException(409, "ORDER_ON_HOLD", "This order is on hold. Release it first");
    if (s.order.status === "CANCELLED") throw new ProblemException(409, "ORDER_CANCELLED", "This order was cancelled");
    if (!s.carrier?.trim() || !s.awb?.trim())
      throw new ProblemException(400, "AWB_REQUIRED", "Enter the courier and the AWB / tracking number first");
    await this.prisma.$transaction(
      async (tx) => {
        await tx.shipment.update({ where: { id }, data: { status: "DISPATCHED", dispatchedAt: new Date() } });
        await tx.orderEvent.create({
          data: {
            orderId: s.orderId,
            kind: "shipment.dispatched",
            message: `Shipment ${s.number} dispatched with ${s.carrier} · AWB ${s.awb}`,
            actorKind: "staff",
            actorId: actor.user.id,
          },
        });
        await this.syncOrder(tx, s.orderId);
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          "shipment.dispatched",
          { type: "shipment", id },
          { after: { carrier: s.carrier, awb: s.awb } },
          tx,
        );
      },
      { timeout: 20_000 },
    );
    const contact = s.order.contact as { name?: string; email?: string | null } | null;
    if (contact?.email)
      await this.email?.send({
        ...orderDispatched({
          name: contact.name ?? "",
          orderNumber: s.order.orderNumber,
          shipmentNumber: s.number,
          carrier: s.carrier!.trim(),
          awb: s.awb!.trim(),
        }),
        from: "noreply",
        replyToTeam: "support",
        to: contact.email,
        idempotencyKey: `shipment-dispatched/${s.number}`,
      });
    return this.get(id);
  }

  async deliver(actor: StaffContext, id: string, ctx: AuditContext) {
    const s = await this.prisma.shipment.findUnique({ where: { id } });
    if (!s) throw new ProblemException(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    if (s.status !== "DISPATCHED")
      throw new ProblemException(409, "NOT_DISPATCHED", "Only a dispatched shipment can be marked delivered");
    await this.prisma.$transaction(
      async (tx) => {
        await tx.shipment.update({ where: { id }, data: { status: "DELIVERED", deliveredAt: new Date() } });
        await tx.orderEvent.create({
          data: {
            orderId: s.orderId,
            kind: "shipment.delivered",
            message: `Shipment ${s.number} delivered`,
            actorKind: "staff",
            actorId: actor.user.id,
          },
        });
        await this.syncOrder(tx, s.orderId);
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          "shipment.delivered",
          { type: "shipment", id },
          undefined,
          tx,
        );
      },
      { timeout: 20_000 },
    );
    return this.get(id);
  }
}
