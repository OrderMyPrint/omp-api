import { Injectable, Optional } from "@nestjs/common";
import type { Prisma, ShipmentStatus } from "@prisma/client";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { ProblemException } from "../common/problem";
import { EmailService } from "../email/email.service";
import { orderDelivered } from "../email/order-templates";
import { orderDispatched } from "../email/templates";
import { PrismaService } from "../prisma/prisma.service";

/** Courier progress staff can record once a shipment has left (functional spec 3.6). */
const NEXT: Record<ShipmentStatus, ShipmentStatus[]> = {
  PACKED: [],
  DISPATCHED: ["IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "EXCEPTION", "RETURNED"],
  IN_TRANSIT: ["OUT_FOR_DELIVERY", "DELIVERED", "EXCEPTION", "RETURNED"],
  OUT_FOR_DELIVERY: ["DELIVERED", "EXCEPTION", "RETURNED"],
  EXCEPTION: ["IN_TRANSIT", "OUT_FOR_DELIVERY", "DELIVERED", "RETURNED"],
  DELIVERED: [],
  RETURNED: [],
};
export type Progress = "IN_TRANSIT" | "OUT_FOR_DELIVERY" | "EXCEPTION" | "DELIVERED" | "RETURNED";
const PROGRESS_TEXT: Record<Progress, string> = {
  IN_TRANSIT: "is in transit",
  OUT_FOR_DELIVERY: "is out for delivery",
  EXCEPTION: "has a delivery problem",
  DELIVERED: "delivered",
  RETURNED: "came back to us",
};

const include = {
  order: { select: { id: true, orderNumber: true, contact: true, companyName: true, shippingAddress: true } },
  items: { include: { orderItem: { select: { productName: true, quantity: true } } } },
  events: { orderBy: { at: "desc" } },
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
      nextStatuses: NEXT[s.status],
      events: s.events.map((e) => ({ status: e.status, note: e.note, at: e.at })),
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

  /** What is left to ship: quality-checked quantities not in a shipment. A returned shipment can be packed again. */
  private async remaining(tx: Prisma.TransactionClient | PrismaService, orderId: string) {
    const items = await tx.orderItem.findMany({
      where: { orderId, status: "ACTIVE" },
      include: {
        job: { select: { status: true, number: true } },
        shipmentItems: { where: { shipment: { status: { not: "RETURNED" } } }, select: { quantity: true } },
      },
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
    if (s.status === "DELIVERED" || s.status === "RETURNED")
      throw new ProblemException(409, "SHIPMENT_CLOSED", "A delivered or returned shipment can't be changed");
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
      tx.shipment.findMany({ where: { orderId, status: { not: "RETURNED" } } }),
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
        await tx.shipmentEvent.create({ data: { shipmentId: id, status: "DISPATCHED", actorId: actor.user.id } });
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

  /** Records where a dispatched shipment is. Delivery tells the customer; a problem or return needs a note. */
  async progress(actor: StaffContext, id: string, input: { status: Progress; note?: string }, ctx: AuditContext) {
    const s = await this.prisma.shipment.findUnique({ where: { id }, include: { order: true } });
    if (!s) throw new ProblemException(404, "SHIPMENT_NOT_FOUND", "Shipment not found");
    if (!NEXT[s.status].includes(input.status))
      throw new ProblemException(
        409,
        s.status === "PACKED" ? "NOT_DISPATCHED" : "MOVE_NOT_ALLOWED",
        s.status === "PACKED"
          ? "Dispatch the shipment first"
          : `A shipment that ${PROGRESS_TEXT[s.status as Progress] ?? "was dispatched"} can't be changed to this`,
      );
    const note = input.note?.trim() || null;
    if ((input.status === "EXCEPTION" || input.status === "RETURNED") && (note ?? "").length < 5)
      throw new ProblemException(400, "NOTE_REQUIRED", "Say what happened so the team can follow up");
    await this.prisma.$transaction(
      async (tx) => {
        const { count } = await tx.shipment.updateMany({
          where: { id, status: s.status },
          data: { status: input.status, deliveredAt: input.status === "DELIVERED" ? new Date() : null },
        });
        if (!count) throw new ProblemException(409, "CHANGED", "This shipment has just been updated by someone else");
        await tx.shipmentEvent.create({ data: { shipmentId: id, status: input.status, note, actorId: actor.user.id } });
        await tx.orderEvent.create({
          data: {
            orderId: s.orderId,
            kind: `shipment.${input.status.toLowerCase()}`,
            message: `Shipment ${s.number} ${PROGRESS_TEXT[input.status]}`,
            detail: note ? { note } : undefined,
            actorKind: "staff",
            actorId: actor.user.id,
          },
        });
        await this.syncOrder(tx, s.orderId);
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          `shipment.${input.status.toLowerCase()}`,
          { type: "shipment", id },
          { before: { status: s.status }, after: { status: input.status, note } },
          tx,
        );
      },
      { timeout: 20_000 },
    );
    const contact = s.order.contact as { name?: string; email?: string | null } | null;
    if (input.status === "DELIVERED" && contact?.email)
      await this.email?.send({
        ...orderDelivered({
          name: contact.name ?? "",
          orderNumber: s.order.orderNumber,
          shipmentNumber: s.number,
        }),
        from: "noreply",
        replyToTeam: "support",
        to: contact.email,
        idempotencyKey: `shipment-delivered/${s.number}`,
      });
    return this.get(id);
  }

  deliver(actor: StaffContext, id: string, ctx: AuditContext) {
    return this.progress(actor, id, { status: "DELIVERED" }, ctx);
  }
}
