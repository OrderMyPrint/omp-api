import { Injectable, Optional } from "@nestjs/common";
import Decimal from "decimal.js";
import type { PaymentStatus, Prisma, RefundStatus } from "@prisma/client";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { ProblemException } from "../common/problem";
import { EmailService } from "../email/email.service";
import { refundApproved, refundProcessed } from "../email/order-templates";
import type { RenderedEmail } from "../email/templates";
import { PrismaService } from "../prisma/prisma.service";

const money = (d: Prisma.Decimal | Decimal | string | number) => new Decimal(d.toString()).toFixed(2);
const TX = { timeout: 20_000 };
/** Refunds that still count against what can be refunded. */
const OPEN_OR_DONE: RefundStatus[] = ["REQUESTED", "APPROVED", "PROCESSED"];

const refundInclude = {
  order: { select: { id: true, orderNumber: true, contact: true, companyName: true, status: true } },
  payment: { select: { id: true, provider: true, providerRef: true, amount: true, method: true, capturedAt: true } },
} satisfies Prisma.RefundInclude;
type RefundRow = Prisma.RefundGetPayload<{ include: typeof refundInclude }>;

/** AD-PAY-01 / 02 / 02b · Payments and refund approval. */
@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly email?: EmailService,
  ) {}

  private async tell(order: { contact: unknown }, key: string, email: (name: string) => RenderedEmail) {
    const contact = order.contact as { name?: string; email?: string | null };
    if (contact.email)
      await this.email?.send({
        ...email(contact.name ?? ""),
        from: "noreply",
        replyToTeam: "support",
        to: contact.email,
        idempotencyKey: key,
      });
  }

  private async names(ids: (string | null | undefined)[]) {
    const unique = [...new Set(ids.filter((id): id is string => !!id))];
    const rows = unique.length
      ? await this.prisma.user.findMany({ where: { id: { in: unique } }, select: { id: true, name: true } })
      : [];
    return new Map(rows.map((r) => [r.id, r.name]));
  }

  // ------------------------------------------------------------ payments

  async payments(filter: { status?: PaymentStatus; q?: string }) {
    const q = filter.q?.trim();
    const rows = await this.prisma.payment.findMany({
      where: {
        ...(filter.status ? { status: filter.status } : {}),
        ...(q
          ? {
              OR: [
                { providerRef: { contains: q, mode: "insensitive" } },
                { order: { orderNumber: { contains: q, mode: "insensitive" } } },
              ],
            }
          : {}),
      },
      orderBy: { createdAt: "desc" },
      take: 300,
      include: {
        order: { select: { id: true, orderNumber: true, contact: true, companyName: true } },
        refunds: { select: { status: true, amount: true } },
      },
    });
    const events = await this.prisma.paymentEvent.findMany({
      where: { providerRef: { in: rows.map((r) => r.providerRef) } },
      orderBy: { receivedAt: "desc" },
    });
    return rows.map((p) => {
      const last = events.find((e) => e.providerRef === p.providerRef && e.provider === p.provider);
      const refunded = p.refunds
        .filter((r) => r.status === "PROCESSED")
        .reduce((s, r) => s.plus(r.amount.toString()), new Decimal(0));
      return {
        id: p.id,
        provider: p.provider,
        providerRef: p.providerRef,
        amount: money(p.amount),
        status: p.status,
        method: p.method,
        createdAt: p.createdAt,
        capturedAt: p.capturedAt,
        failedAt: p.failedAt,
        refunded: money(refunded),
        refundPending: p.refunds.some((r) => r.status === "REQUESTED" || r.status === "APPROVED"),
        lastEvent: last
          ? { kind: last.kind, verified: last.verified, outcome: last.outcome, receivedAt: last.receivedAt }
          : null,
        order: {
          id: p.order.id,
          number: p.order.orderNumber,
          customer: p.order.companyName ?? (p.order.contact as { name: string }).name,
        },
      };
    });
  }

  /** Every webhook the API received, including rejected (unsigned or wrongly signed) ones. */
  async events() {
    const rows = await this.prisma.paymentEvent.findMany({ orderBy: { receivedAt: "desc" }, take: 200 });
    return rows.map((e) => ({
      id: e.id,
      provider: e.provider,
      kind: e.kind,
      providerRef: e.providerRef,
      amount: e.amount ? money(e.amount) : null,
      verified: e.verified,
      outcome: e.outcome,
      receivedAt: e.receivedAt,
    }));
  }

  // ------------------------------------------------------------ refunds

  private async refundView(r: RefundRow, names?: Map<string, string>) {
    const n = names ?? (await this.names([r.requestedById, r.approvedById, r.rejectedById, r.processedById]));
    const captured = await this.prisma.payment.findMany({ where: { orderId: r.orderId, status: "CAPTURED" } });
    const paid = captured.reduce((s, p) => s.plus(p.amount.toString()), new Decimal(0));
    return {
      id: r.id,
      amount: money(r.amount),
      reason: r.reason,
      status: r.status,
      createdAt: r.createdAt,
      requestedBy: r.requestedById ? { id: r.requestedById, name: n.get(r.requestedById) ?? "Staff" } : null,
      approvedBy: r.approvedById ? (n.get(r.approvedById) ?? "Staff") : null,
      approvedAt: r.approvedAt,
      rejectedBy: r.rejectedById ? (n.get(r.rejectedById) ?? "Staff") : null,
      rejectedAt: r.rejectedAt,
      rejectReason: r.rejectReason,
      processedBy: r.processedById ? (n.get(r.processedById) ?? "Staff") : null,
      processedAt: r.processedAt,
      method: r.method,
      reference: r.reference,
      paid: money(paid),
      full: new Decimal(r.amount.toString()).equals(paid),
      payment: r.payment
        ? {
            provider: r.payment.provider,
            providerRef: r.payment.providerRef,
            amount: money(r.payment.amount),
            method: r.payment.method,
            capturedAt: r.payment.capturedAt,
          }
        : null,
      order: {
        id: r.order.id,
        number: r.order.orderNumber,
        status: r.order.status,
        customer: r.order.companyName ?? (r.order.contact as { name: string }).name,
      },
    };
  }

  async refunds(filter: { status?: RefundStatus }) {
    const rows = await this.prisma.refund.findMany({
      where: filter.status ? { status: filter.status } : {},
      orderBy: { createdAt: "desc" },
      take: 300,
      include: refundInclude,
    });
    const names = await this.names(
      rows.flatMap((r) => [r.requestedById, r.approvedById, r.rejectedById, r.processedById]),
    );
    return Promise.all(rows.map((r) => this.refundView(r, names)));
  }

  async refund(id: string) {
    const r = await this.prisma.refund.findUnique({ where: { id }, include: refundInclude });
    if (!r) throw new ProblemException(404, "REFUND_NOT_FOUND", "Refund not found");
    return this.refundView(r);
  }

  /** What is still refundable on an order: captured money minus refunds in progress or done. */
  private async refundable(tx: Prisma.TransactionClient | PrismaService, orderId: string, exceptId?: string) {
    const [captured, refunds] = await Promise.all([
      tx.payment.findMany({ where: { orderId, status: "CAPTURED" }, orderBy: { capturedAt: "asc" } }),
      tx.refund.findMany({
        where: { orderId, status: { in: OPEN_OR_DONE }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      }),
    ]);
    const paid = captured.reduce((s, p) => s.plus(p.amount.toString()), new Decimal(0));
    const taken = refunds.reduce((s, r) => s.plus(r.amount.toString()), new Decimal(0));
    return { left: paid.minus(taken), payment: captured[0] ?? null };
  }

  /** A refund requested by staff (e.g. a reprint was not possible, or goodwill). Needs approval by someone else. */
  async request(actor: StaffContext, input: { orderId: string; amount: string; reason: string }, ctx: AuditContext) {
    const order = await this.prisma.order.findUnique({ where: { id: input.orderId } });
    if (!order) throw new ProblemException(404, "ORDER_NOT_FOUND", "Order not found");
    const amount = new Decimal(input.amount);
    if (amount.lte(0)) throw new ProblemException(400, "AMOUNT_INVALID", "Enter an amount above zero");
    const refund = await this.prisma.$transaction(async (tx) => {
      const { left, payment } = await this.refundable(tx, order.id);
      if (!payment) throw new ProblemException(409, "NOTHING_PAID", "This order has no captured payment to refund");
      if (amount.gt(left))
        throw new ProblemException(
          422,
          "AMOUNT_TOO_HIGH",
          `At most ₹${money(left)} can still be refunded on this order`,
        );
      const created = await tx.refund.create({
        data: {
          orderId: order.id,
          paymentId: payment.id,
          amount: amount.toFixed(2),
          reason: input.reason,
          requestedById: actor.user.id,
        },
      });
      await tx.orderEvent.create({
        data: {
          orderId: order.id,
          kind: "refund.requested",
          message: `Refund of ₹${amount.toFixed(2)} requested — ${input.reason}`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "refund.requested",
        { type: "refund", id: created.id },
        { after: { order: order.orderNumber, amount: amount.toFixed(2), reason: input.reason } },
        tx,
      );
      return created;
    }, TX);
    return this.refund(refund.id);
  }

  private async pending(id: string, actor: StaffContext) {
    const r = await this.prisma.refund.findUnique({ where: { id }, include: { order: true } });
    if (!r) throw new ProblemException(404, "REFUND_NOT_FOUND", "Refund not found");
    if (r.status !== "REQUESTED")
      throw new ProblemException(409, "REFUND_DECIDED", `This refund is already ${r.status.toLowerCase()}`);
    if (r.requestedById === actor.user.id)
      throw new ProblemException(
        403,
        "OWN_REFUND",
        "You can't decide a refund you requested",
        "Another person with refund approval must approve or reject it.",
      );
    return r;
  }

  async approve(actor: StaffContext, id: string, ctx: AuditContext) {
    const r = await this.pending(id, actor);
    await this.prisma.$transaction(async (tx) => {
      const { left } = await this.refundable(tx, r.orderId, r.id);
      if (new Decimal(r.amount.toString()).gt(left))
        throw new ProblemException(422, "AMOUNT_TOO_HIGH", `Only ₹${money(left)} can still be refunded on this order`);
      await tx.refund.update({
        where: { id },
        data: { status: "APPROVED", approvedById: actor.user.id, approvedAt: new Date() },
      });
      await tx.orderEvent.create({
        data: {
          orderId: r.orderId,
          kind: "refund.approved",
          message: `Refund of ₹${money(r.amount)} approved — waiting to be paid back`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "refund.approved",
        { type: "refund", id },
        { after: { amount: money(r.amount), order: r.order.orderNumber } },
        tx,
      );
    }, TX);
    await this.tell(r.order, `refund-approved/${id}`, (name) =>
      refundApproved({ name, orderNumber: r.order.orderNumber, amount: money(r.amount) }),
    );
    return this.refund(id);
  }

  async reject(actor: StaffContext, id: string, reason: string, ctx: AuditContext) {
    const r = await this.pending(id, actor);
    await this.prisma.$transaction(async (tx) => {
      await tx.refund.update({
        where: { id },
        data: { status: "REJECTED", rejectedById: actor.user.id, rejectedAt: new Date(), rejectReason: reason },
      });
      await tx.orderEvent.create({
        data: {
          orderId: r.orderId,
          kind: "refund.rejected",
          message: `Refund of ₹${money(r.amount)} rejected — ${reason}`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "refund.rejected",
        { type: "refund", id },
        { after: { amount: money(r.amount), reason } },
        tx,
      );
    }, TX);
    return this.refund(id);
  }

  /**
   * Records that the money has gone back. With no gateway connected yet (D-06) the refund is made
   * in the gateway dashboard or by bank transfer, and its reference is recorded here.
   */
  async complete(actor: StaffContext, id: string, input: { method: string; reference: string }, ctx: AuditContext) {
    const r = await this.prisma.refund.findUnique({ where: { id }, include: { order: true } });
    if (!r) throw new ProblemException(404, "REFUND_NOT_FOUND", "Refund not found");
    if (r.status !== "APPROVED")
      throw new ProblemException(409, "REFUND_NOT_APPROVED", "Only an approved refund can be marked as paid back");
    await this.prisma.$transaction(async (tx) => {
      await tx.refund.update({
        where: { id },
        data: {
          status: "PROCESSED",
          processedById: actor.user.id,
          processedAt: new Date(),
          method: input.method,
          reference: input.reference,
        },
      });
      await tx.orderEvent.create({
        data: {
          orderId: r.orderId,
          kind: "refund.processed",
          message: `Refund of ₹${money(r.amount)} paid back (${input.method} · ${input.reference})`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "refund.processed",
        { type: "refund", id },
        { after: { amount: money(r.amount), method: input.method, reference: input.reference } },
        tx,
      );
    }, TX);
    await this.tell(r.order, `refund-processed/${id}`, (name) =>
      refundProcessed({ name, orderNumber: r.order.orderNumber, amount: money(r.amount), ...input }),
    );
    return this.refund(id);
  }
}
