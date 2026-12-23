import { Injectable } from "@nestjs/common";
import { Decimal as D } from "decimal.js";
import type { Prisma } from "@prisma/client";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { dayEnd, dayStart, istDay } from "../commerce/coupons.service";
import { OTP_LOCK_MS, OTP_MAX_ATTEMPTS, OTP_RESEND_MS, OTP_TTL_MS } from "../commerce/customer-auth";
import { EmailService } from "../email/email.service";
import {
  EMAIL_TEMPLATES,
  applyWording,
  defaultWording,
  placeholders,
  templateInfo,
  withExamples,
} from "../email/registry";
import { testEmail } from "../email/templates";
import { ProblemException } from "../common/problem";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";

const DAY = 24 * 3600_000;
const money = (v: D.Value) => new D(v).toFixed(2);
const sum = (values: (Prisma.Decimal | D | number | null)[]) =>
  values.reduce<D>((total, v) => total.plus(v === null ? 0 : v.toString()), new D(0));
const stateOf = (address: unknown) => {
  const state = (address as { state?: unknown } | null)?.state;
  return typeof state === "string" && state.trim() ? state.trim() : "Not given";
};

/** Order states still moving through the business (not delivered, not cancelled). */
const ACTIVE_ORDER = ["AWAITING_PAYMENT", "PAID", "IN_PRODUCTION", "READY_TO_DISPATCH", "DISPATCHED"] as const;
const ON_THE_WAY = ["DISPATCHED", "IN_TRANSIT", "OUT_FOR_DELIVERY", "EXCEPTION"] as const;
const OPEN_JOB = ["QUEUED", "PRINTING", "FINISHING", "QUALITY_CHECK"] as const;

export type Period = "today" | "7d" | "month";

/** The period asked for and the same stretch just before it (India time). */
export function periodRange(period: Period, now = new Date()) {
  const today = istDay(now)!;
  if (period === "today") {
    const from = dayStart(today);
    return { from, to: now, prevFrom: new Date(from.getTime() - DAY), prevTo: new Date(now.getTime() - DAY) };
  }
  if (period === "7d") {
    const from = new Date(now.getTime() - 7 * DAY);
    return { from, to: now, prevFrom: new Date(from.getTime() - 7 * DAY), prevTo: from };
  }
  const from = dayStart(`${today.slice(0, 7)}-01`);
  const [y, m] = today.split("-").map(Number);
  const prevMonth = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, "0")}`;
  const prevFrom = dayStart(`${prevMonth}-01`);
  return { from, to: now, prevFrom, prevTo: new Date(prevFrom.getTime() + (now.getTime() - from.getTime())) };
}

export type BusinessDetails = {
  legalName: string | null;
  gstin: string | null;
  registeredAddress: string | null;
  grievanceOfficer: { name: string; email: string } | null;
  /** Invoice and credit note numbers start with these, e.g. INV/26-27/00001. */
  invoicePrefix: string | null;
  creditNotePrefix: string | null;
};
const EMPTY_BUSINESS: BusinessDetails = {
  legalName: null,
  gstin: null,
  registeredAddress: null,
  grievanceOfficer: null,
  invoicePrefix: null,
  creditNotePrefix: null,
};

/** Messages customers would get by SMS once a provider is chosen (D-25). Emails go out already. */
const SMS_MESSAGES = ["OTP sign-in", "Order placed", "Artwork revision requested", "Quote sent", "Dispatched"];

/** AD-DASH-01 · Overview, AD-RPT-01 · Reports, AD-MAP-01 · Order flow, AD-SET-01 · Settings. Read-only except settings. */
@Injectable()
export class InsightsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly storage: StorageService,
  ) {}

  // ------------------------------------------------------------------ dashboard

  /** Each widget appears only if the person holds the permission for its module. */
  async dashboard(s: StaffContext, period: Period, now = new Date()) {
    const can = (key: string) => s.permissions.has(key);
    const range = periodRange(period, now);
    const today = istDay(now)!;
    const [orders, artwork, production, quotes, payments, revenue] = await Promise.all([
      can("orders.read") ? this.orderWidgets(range) : null,
      can("artwork.read") ? this.artworkWidgets() : null,
      can("production.read") ? this.productionWidgets(today) : null,
      can("quotes.read") ? this.quoteWidgets(now) : null,
      can("payments.read") ? this.paymentWidgets(now) : null,
      can("reports.read") ? this.revenueToDate(now) : null,
    ]);
    return {
      period,
      from: range.from,
      to: range.to,
      generatedAt: now,
      orders,
      artwork,
      production,
      quotes,
      payments,
      revenue,
    };
  }

  private async orderWidgets(range: ReturnType<typeof periodRange>) {
    const [placed, previous, byStatus, onHold, oldestUnpaid, active] = await Promise.all([
      this.prisma.order.count({ where: { placedAt: { gte: range.from, lte: range.to } } }),
      this.prisma.order.count({ where: { placedAt: { gte: range.prevFrom, lte: range.prevTo } } }),
      this.prisma.order.groupBy({
        by: ["status"],
        where: { status: { in: [...ACTIVE_ORDER] } },
        _count: { _all: true },
      }),
      this.prisma.order.count({ where: { onHold: true, status: { in: [...ACTIVE_ORDER] } } }),
      this.prisma.order.findFirst({
        where: { status: "AWAITING_PAYMENT" },
        orderBy: { placedAt: "asc" },
        select: { placedAt: true },
      }),
      this.prisma.order.findMany({
        where: { status: { in: [...ACTIVE_ORDER] } },
        select: { shippingAddress: true },
        take: 5000,
      }),
    ]);
    const count = (status: string) => byStatus.find((r) => r.status === status)?._count._all ?? 0;
    return {
      placed,
      previous,
      awaitingPayment: count("AWAITING_PAYMENT"),
      oldestUnpaidAt: oldestUnpaid?.placedAt ?? null,
      byStatus: ACTIVE_ORDER.map((status) => ({ status, count: count(status) })),
      onHold,
      destinations: this.byState(active.map((o) => o.shippingAddress)).slice(0, 5),
    };
  }

  private async artworkWidgets() {
    const inReview = { status: "IN_REVIEW", orderItem: { status: "ACTIVE" } } as const;
    const [waiting, oldest, changes] = await Promise.all([
      this.prisma.artworkVersion.count({ where: inReview }),
      this.prisma.artworkVersion.findMany({
        where: inReview,
        orderBy: { submittedAt: "asc" },
        take: 5,
        include: { orderItem: { include: { order: { select: { orderNumber: true } } } } },
      }),
      this.prisma.artworkVersion.count({ where: { ...inReview, version: { gt: 1 } } }),
    ]);
    return {
      waiting,
      revisions: changes,
      oldestAt: oldest[0]?.submittedAt ?? null,
      oldest: oldest.map((v) => ({
        id: v.id,
        fileName: v.fileName,
        orderNumber: v.orderItem.order.orderNumber,
        product: v.orderItem.productName,
        submittedAt: v.submittedAt,
      })),
    };
  }

  private async productionWidgets(today: string) {
    const [dueToday, overdue, byStatus] = await Promise.all([
      this.prisma.productionJob.count({ where: { status: { in: [...OPEN_JOB] }, dueOn: dayStart(today) } }),
      this.prisma.productionJob.count({ where: { status: { in: [...OPEN_JOB] }, dueOn: { lt: dayStart(today) } } }),
      this.prisma.productionJob.groupBy({
        by: ["status"],
        where: { status: { in: [...OPEN_JOB] } },
        _count: { _all: true },
      }),
    ]);
    return {
      dueToday,
      overdue,
      byStatus: OPEN_JOB.map((status) => ({
        status,
        count: byStatus.find((r) => r.status === status)?._count._all ?? 0,
      })),
    };
  }

  private async quoteWidgets(now: Date) {
    const [groups, acceptedRecently, oldest] = await Promise.all([
      this.prisma.quote.groupBy({
        by: ["status"],
        where: { status: { in: ["REQUESTED", "UNDER_REVIEW", "CLARIFICATION", "SENT"] } },
        _count: { _all: true },
      }),
      this.prisma.quote.count({
        where: { status: "ACCEPTED", decidedAt: { gte: new Date(now.getTime() - 30 * DAY) } },
      }),
      this.prisma.quote.findFirst({
        where: { status: { in: ["REQUESTED", "UNDER_REVIEW", "CLARIFICATION"] } },
        orderBy: { createdAt: "asc" },
        select: { createdAt: true },
      }),
    ]);
    const count = (status: string) => groups.find((g) => g.status === status)?._count._all ?? 0;
    return {
      requested: count("REQUESTED"),
      underReview: count("UNDER_REVIEW") + count("CLARIFICATION"),
      sent: count("SENT"),
      accepted30d: acceptedRecently,
      toAction: count("REQUESTED") + count("UNDER_REVIEW") + count("CLARIFICATION"),
      oldestToActionAt: oldest?.createdAt ?? null,
    };
  }

  /** Payments still waiting on the gateway after 15 minutes, recent failures and refunds waiting on staff. */
  private async paymentWidgets(now: Date) {
    const select = { id: true, amount: true, status: true, createdAt: true, failedAt: true, provider: true } as const;
    const order = { select: { id: true, orderNumber: true } } as const;
    const [pending, failed, refundsToApprove, refundsToPay] = await Promise.all([
      this.prisma.payment.findMany({
        where: { status: "CREATED", createdAt: { lt: new Date(now.getTime() - 15 * 60_000) } },
        orderBy: { createdAt: "asc" },
        take: 5,
        select: { ...select, order },
      }),
      this.prisma.payment.findMany({
        where: { status: "FAILED", failedAt: { gte: new Date(now.getTime() - 7 * DAY) } },
        orderBy: { failedAt: "desc" },
        take: 5,
        select: { ...select, order },
      }),
      this.prisma.refund.count({ where: { status: "REQUESTED" } }),
      this.prisma.refund.count({ where: { status: "APPROVED" } }),
    ]);
    const view = (p: (typeof pending)[number]) => ({
      id: p.id,
      orderId: p.order.id,
      orderNumber: p.order.orderNumber,
      amount: money(p.amount),
      status: p.status,
      since: p.failedAt ?? p.createdAt,
    });
    return { attention: [...pending, ...failed].slice(0, 5).map(view), refundsToApprove, refundsToPay };
  }

  private async revenueToDate(now: Date) {
    const { from } = periodRange("month", now);
    const [paid, refunds] = await Promise.all([
      this.prisma.order.aggregate({
        where: { paidAt: { gte: from, lte: now } },
        _sum: { grandTotal: true },
        _count: { _all: true },
      }),
      this.prisma.refund.aggregate({
        where: { status: "PROCESSED", processedAt: { gte: from, lte: now } },
        _sum: { amount: true },
      }),
    ]);
    return {
      month: istDay(now)!.slice(0, 7),
      paidOrders: paid._count._all,
      paidTotal: money(paid._sum.grandTotal ?? 0),
      refunded: money(refunds._sum.amount ?? 0),
    };
  }

  private byState(addresses: unknown[]) {
    const counts = new Map<string, number>();
    for (const a of addresses) counts.set(stateOf(a), (counts.get(stateOf(a)) ?? 0) + 1);
    return [...counts.entries()]
      .map(([state, count]) => ({ state, count }))
      .sort((a, b) => b.count - a.count || a.state.localeCompare(b.state));
  }

  // ------------------------------------------------------------------ order flow (AD-MAP-01 without the map, D-27)

  async orderFlow(days: number, productId: string | undefined, now = new Date()) {
    const from = new Date(now.getTime() - days * DAY);
    const today = dayStart(istDay(now)!);
    const product: Prisma.OrderWhereInput = productId ? { items: { some: { productId, status: "ACTIVE" } } } : {};
    const job: Prisma.ProductionJobWhereInput = productId ? { orderItem: { productId } } : {};
    const [placed, paid, artwork, jobs, overdue, ready, inTransit, delivered, active, held, problems, products] =
      await Promise.all([
        this.prisma.order.count({ where: { ...product, placedAt: { gte: from } } }),
        this.prisma.order.count({ where: { ...product, paidAt: { gte: from } } }),
        this.prisma.artworkVersion.count({
          where: { status: "IN_REVIEW", orderItem: { status: "ACTIVE", ...(productId ? { productId } : {}) } },
        }),
        this.prisma.productionJob.groupBy({
          by: ["status"],
          where: { ...job, status: { in: [...OPEN_JOB] } },
          _count: { _all: true },
        }),
        this.prisma.productionJob.count({ where: { ...job, status: { in: [...OPEN_JOB] }, dueOn: { lt: today } } }),
        this.prisma.order.count({ where: { ...product, status: "READY_TO_DISPATCH" } }),
        this.prisma.shipment.count({
          where: { status: { in: [...ON_THE_WAY] }, ...(productId ? { order: product } : {}) },
        }),
        this.prisma.shipment.count({
          where: { status: "DELIVERED", deliveredAt: { gte: from }, ...(productId ? { order: product } : {}) },
        }),
        this.prisma.order.findMany({
          where: { ...product, status: { in: [...ACTIVE_ORDER] } },
          select: { shippingAddress: true, status: true },
          take: 5000,
        }),
        this.prisma.order.findMany({
          where: { ...product, onHold: true, status: { in: [...ACTIVE_ORDER] } },
          orderBy: { placedAt: "asc" },
          take: 20,
          select: { id: true, orderNumber: true, holdReason: true, holdReviewOn: true, shippingAddress: true },
        }),
        this.prisma.shipment.findMany({
          where: { status: "EXCEPTION", ...(productId ? { order: product } : {}) },
          take: 20,
          include: {
            order: { select: { id: true, orderNumber: true, shippingAddress: true } },
            events: { where: { status: "EXCEPTION" }, orderBy: { at: "desc" }, take: 1 },
          },
        }),
        this.prisma.product.findMany({ orderBy: [{ sort: "asc" }, { name: "asc" }], select: { id: true, name: true } }),
      ]);
    const jobCount = (...statuses: string[]) =>
      jobs.filter((j) => statuses.includes(j.status)).reduce((n, j) => n + j._count._all, 0);
    const states = new Map<string, Record<string, number>>();
    for (const o of active) {
      const state = stateOf(o.shippingAddress);
      const row = states.get(state) ?? {};
      row[o.status] = (row[o.status] ?? 0) + 1;
      states.set(state, row);
    }
    return {
      days,
      productId: productId ?? null,
      products,
      stages: [
        { key: "placed", label: `Placed (${days} days)`, count: placed },
        { key: "paid", label: `Paid (${days} days)`, count: paid },
        { key: "artwork", label: "Artwork to review", count: artwork },
        { key: "production", label: "In production", count: jobCount("QUEUED", "PRINTING", "FINISHING"), overdue },
        { key: "qc", label: "Quality check", count: jobCount("QUALITY_CHECK") },
        { key: "ready", label: "Ready to dispatch", count: ready },
        { key: "transit", label: "In transit", count: inTransit },
        { key: "delivered", label: `Delivered (${days} days)`, count: delivered },
      ],
      byState: [...states.entries()]
        .map(([state, statuses]) => ({
          state,
          total: Object.values(statuses).reduce((a, b) => a + b, 0),
          statuses,
        }))
        .sort((a, b) => b.total - a.total || a.state.localeCompare(b.state)),
      exceptions: held.map((o) => ({
        orderId: o.id,
        orderNumber: o.orderNumber,
        reason: o.holdReason,
        reviewOn: o.holdReviewOn,
        state: stateOf(o.shippingAddress),
      })),
      deliveryProblems: problems.map((x) => ({
        shipmentId: x.id,
        number: x.number,
        orderId: x.order.id,
        orderNumber: x.order.orderNumber,
        note: x.events[0]?.note ?? null,
        since: x.events[0]?.at ?? null,
        state: stateOf(x.order.shippingAddress),
      })),
    };
  }

  // ------------------------------------------------------------------ reports (AD-RPT-01)

  private paidIn(fromDay: string, toDay: string): Prisma.OrderWhereInput {
    return { paidAt: { gte: dayStart(fromDay), lte: dayEnd(toDay) } };
  }

  async report(fromDay: string, toDay: string) {
    const from = dayStart(fromDay);
    const to = dayEnd(toDay);
    const [orders, refunds, quotes, reviews, jobsDone, shipments] = await Promise.all([
      this.prisma.order.findMany({
        where: this.paidIn(fromDay, toDay),
        select: {
          subtotal: true,
          discountTotal: true,
          taxTotal: true,
          shippingTotal: true,
          grandTotal: true,
          items: {
            where: { status: "ACTIVE" },
            select: {
              lineSubtotal: true,
              discountAmount: true,
              product: { select: { category: { select: { name: true } } } },
            },
          },
        },
      }),
      this.prisma.refund.aggregate({
        where: { status: "PROCESSED", processedAt: { gte: from, lte: to } },
        _sum: { amount: true },
      }),
      this.prisma.quote.groupBy({
        by: ["status"],
        where: { status: { in: ["ACCEPTED", "CONVERTED", "DECLINED"] }, decidedAt: { gte: from, lte: to } },
        _count: { _all: true },
      }),
      this.prisma.artworkVersion.findMany({
        where: { status: { in: ["APPROVED", "REVISION_REQUESTED", "REJECTED"] }, reviewedAt: { gte: from, lte: to } },
        select: { version: true, status: true, submittedAt: true, reviewedAt: true },
      }),
      this.prisma.productionJob.findMany({
        where: { status: "DONE", qcPassedAt: { gte: from, lte: to } },
        select: { dueOn: true, qcPassedAt: true, qcFailCount: true },
      }),
      this.prisma.shipment.findMany({
        where: { dispatchedAt: { gte: from, lte: to } },
        select: {
          dispatchedAt: true,
          items: { select: { orderItem: { select: { job: { select: { dueOn: true } } } } } },
        },
      }),
    ]);

    const byCategory = new Map<string, D>();
    for (const o of orders)
      for (const i of o.items) {
        const name = i.product?.category.name ?? "Quotation items";
        byCategory.set(
          name,
          (byCategory.get(name) ?? new D(0)).plus(new D(i.lineSubtotal.toString()).minus(i.discountAmount.toString())),
        );
      }
    const itemsTotal = sum([...byCategory.values()]);

    const accepted = quotes.filter((q) => q.status !== "DECLINED").reduce((n, q) => n + q._count._all, 0);
    const declined = quotes.find((q) => q.status === "DECLINED")?._count._all ?? 0;

    // On time: dispatched on or before the latest due date of the jobs in the consignment.
    let withDue = 0;
    let onTime = 0;
    for (const s of shipments) {
      const due = s.items.map((i) => i.orderItem.job?.dueOn).filter((d): d is Date => !!d);
      if (!due.length) continue;
      withDue += 1;
      const latest = due
        .reduce((a, b) => (a > b ? a : b))
        .toISOString()
        .slice(0, 10);
      if (istDay(s.dispatchedAt)! <= latest) onTime += 1;
    }

    // First pass: files approved on their first version, out of every first version reviewed.
    const first = reviews.filter((r) => r.version === 1);
    const firstApproved = first.filter((r) => r.status === "APPROVED").length;
    const hours = reviews
      .filter((r) => r.submittedAt && r.reviewedAt)
      .map((r) => (r.reviewedAt!.getTime() - r.submittedAt!.getTime()) / 3600_000)
      .sort((a, b) => a - b);
    const middle = hours.length ? (hours[(hours.length - 1) >> 1] + hours[hours.length >> 1]) / 2 : null;
    const jobsWithDue = jobsDone.filter((j) => j.dueOn);
    const jobsOnTime = jobsWithDue.filter((j) => istDay(j.qcPassedAt)! <= j.dueOn!.toISOString().slice(0, 10)).length;
    const passedFirst = jobsDone.filter((j) => j.qcFailCount === 0).length;
    const percent = (part: number, whole: number) => (whole ? Math.round((part / whole) * 100) : null);

    const paidTotal = sum(orders.map((o) => o.grandTotal));
    const refunded = new D(refunds._sum.amount?.toString() ?? 0);
    return {
      from: fromDay,
      to: toDay,
      revenue: {
        paidOrders: orders.length,
        itemsExclGst: money(sum(orders.map((o) => new D(o.subtotal.toString()).minus(o.discountTotal.toString())))),
        gst: money(sum(orders.map((o) => o.taxTotal))),
        delivery: money(sum(orders.map((o) => o.shippingTotal))),
        paidTotal: money(paidTotal),
        refunded: money(refunded),
        net: money(paidTotal.minus(refunded)),
      },
      quotes: {
        accepted,
        declined,
        rate: accepted + declined ? Math.round((accepted / (accepted + declined)) * 100) : null,
      },
      artwork: {
        reviewed: reviews.length,
        firstVersions: first.length,
        firstApproved,
        firstPassRate: percent(firstApproved, first.length),
        /** Median hours from upload to decision. */
        medianHours: middle === null ? null : Math.round(middle * 10) / 10,
      },
      production: {
        finished: jobsDone.length,
        withDueDate: jobsWithDue.length,
        onTime: jobsOnTime,
        rate: percent(jobsOnTime, jobsWithDue.length),
        firstPassRate: percent(passedFirst, jobsDone.length),
      },
      dispatch: {
        shipments: shipments.length,
        withDueDate: withDue,
        onTime,
        rate: withDue ? Math.round((onTime / withDue) * 100) : null,
      },
      byCategory: [...byCategory.entries()]
        .map(([category, amount]) => ({
          category,
          amount: money(amount),
          share: itemsTotal.isZero() ? 0 : Math.round(amount.div(itemsTotal).times(1000).toNumber()) / 10,
        }))
        .sort((a, b) => Number(b.amount) - Number(a.amount)),
    };
  }

  /** Paid orders in the range as CSV — money and place of supply only, no names or contact details. */
  async ordersCsv(s: StaffContext, fromDay: string, toDay: string, ctx: Omit<AuditContext, "actorId">) {
    const rows = await this.prisma.order.findMany({
      where: this.paidIn(fromDay, toDay),
      orderBy: { paidAt: "asc" },
      select: {
        orderNumber: true,
        placedAt: true,
        paidAt: true,
        status: true,
        placeOfSupplyState: true,
        subtotal: true,
        discountTotal: true,
        taxTotal: true,
        shippingTotal: true,
        grandTotal: true,
        couponCode: true,
      },
    });
    await this.audit.record({ ...ctx, actorId: s.user.id }, "reports.export", undefined, {
      after: { report: "paid-orders", from: fromDay, to: toDay, rows: rows.length },
    });
    const cell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const lines = [
      [
        "Order",
        "Placed (IST)",
        "Paid (IST)",
        "Status",
        "Place of supply",
        "Items (excl. GST)",
        "Discount",
        "GST",
        "Delivery",
        "Total",
        "Coupon",
      ],
      ...rows.map((o) => [
        o.orderNumber,
        istDay(o.placedAt)!,
        istDay(o.paidAt) ?? "",
        o.status,
        o.placeOfSupplyState,
        money(o.subtotal),
        money(o.discountTotal),
        money(o.taxTotal),
        money(o.shippingTotal),
        money(o.grandTotal),
        o.couponCode ?? "",
      ]),
    ];
    return lines.map((l) => l.map(cell).join(",")).join("\r\n") + "\r\n";
  }

  // ------------------------------------------------------------------ settings (AD-SET-01)

  async settings() {
    const row = await this.prisma.businessSettings.findUnique({ where: { id: "business" } });
    return {
      business: { ...EMPTY_BUSINESS, ...((row?.data as Partial<BusinessDetails> | undefined) ?? {}) },
      updatedAt: row?.updatedAt ?? null,
      // Fixed in the API today; shown so staff can see the rules customers meet.
      signIn: {
        smsProvider: null as string | null,
        smsDecision: "D-25",
        otpDigits: 6,
        otpValidityMinutes: OTP_TTL_MS / 60_000,
        resendSeconds: OTP_RESEND_MS / 1000,
        maxAttempts: OTP_MAX_ATTEMPTS,
        lockMinutes: OTP_LOCK_MS / 60_000,
      },
      storage: {
        artwork: { provider: this.storage.provider("artwork"), ready: this.storage.ready("artwork") },
        media: { provider: this.storage.provider("media"), ready: this.storage.ready("media") },
        /** D-29: real type, size and SVG clean-up are checked; a virus scanner comes later. */
        virusScan: false,
      },
      notifications: { decision: "D-25", templates: SMS_MESSAGES },
      email: { ...(await this.email.status()), templates: await this.emailTemplates() },
    };
  }

  // ------------------------------------------------------------------ email wording

  private async emailTemplates() {
    const saved = new Map((await this.prisma.emailTemplate.findMany()).map((t) => [t.tag, t]));
    return EMAIL_TEMPLATES.map((t) => {
      const row = saved.get(t.tag);
      return {
        tag: t.tag,
        name: t.name,
        from: t.from,
        to: t.to,
        editable: !!t.sample,
        optional: !!t.optional,
        enabled: !t.optional || (row?.enabled ?? !t.offByDefault),
        changed: !!(row?.subject || row?.message),
      };
    });
  }

  private template(tag: string) {
    const info = templateInfo(tag);
    if (!info?.sample) throw new ProblemException(404, "TEMPLATE_NOT_FOUND", "This email can't be edited");
    return { info, sample: info.sample() };
  }

  async emailTemplate(tag: string) {
    const { info, sample } = this.template(tag);
    const row = await this.prisma.emailTemplate.findUnique({ where: { tag } });
    return {
      tag,
      name: info.name,
      from: info.from,
      optional: !!info.optional,
      enabled: !info.optional || (row?.enabled ?? !info.offByDefault),
      subject: row?.subject ?? null,
      message: row?.message ?? null,
      default: defaultWording(sample),
      /** Values staff may use in the wording. */
      placeholders: Object.keys(sample.vars ?? {}),
      updatedAt: row?.updatedAt ?? null,
    };
  }

  private checkWording(tag: string, w: { subject: string | null; message: string | null }) {
    const { sample } = this.template(tag);
    const known = Object.keys(sample.vars ?? {});
    const unknown = placeholders(`${w.subject ?? ""} ${w.message ?? ""}`).filter((p) => !known.includes(p));
    if (unknown.length)
      throw new ProblemException(
        422,
        "PLACEHOLDER_UNKNOWN",
        `This email has no value for ${unknown.map((u) => `{${u}}`).join(", ")}`,
        known.length ? `You can use ${known.map((k) => `{${k}}`).join(", ")}.` : undefined,
      );
    return sample;
  }

  /** The finished email with example values, exactly as it would look in an inbox. */
  previewEmailTemplate(tag: string, wording: { subject: string | null; message: string | null }) {
    const { subject, html, text } = applyWording(this.checkWording(tag, wording), wording);
    return { subject: withExamples(subject), html: withExamples(html), text: withExamples(text) };
  }

  async saveEmailTemplate(
    s: StaffContext,
    tag: string,
    input: { subject: string | null; message: string | null; enabled: boolean },
    ctx: Omit<AuditContext, "actorId">,
  ) {
    this.checkWording(tag, input);
    const before = await this.emailTemplate(tag);
    if (!before.optional && !input.enabled)
      throw new ProblemException(
        422,
        "TEMPLATE_REQUIRED",
        "Staff send this email themselves, so it can't be turned off",
      );
    // Wording equal to the built-in text is stored as "no change", so later improvements still reach it.
    const own = (v: string | null, standard: string) => (v && v !== standard ? v : null);
    const data = {
      subject: own(input.subject, before.default.subject),
      message: own(input.message, before.default.message),
      enabled: input.enabled,
      updatedById: s.user.id,
    };
    await this.prisma.$transaction(async (tx) => {
      await tx.emailTemplate.upsert({ where: { tag }, create: { tag, ...data }, update: data });
      await this.audit.record(
        { ...ctx, actorId: s.user.id },
        "settings.email.template_updated",
        { type: "settings", id: `email:${tag}` },
        {
          before: { subject: before.subject, message: before.message, enabled: before.enabled },
          after: { subject: data.subject, message: data.message, enabled: data.enabled },
        },
        tx,
      );
    });
    return this.emailTemplate(tag);
  }

  /** Sends a test email to the signed-in staff member (D-07). */
  async sendTestEmail(s: StaffContext, ctx: Omit<AuditContext, "actorId">) {
    const status = await this.email.status();
    if (!status.ready || !status.senders)
      throw new ProblemException(409, "EMAIL_NOT_READY", "Email isn't set up yet", status.problem ?? undefined);
    if (!s.user.email) throw new ProblemException(400, "NO_EMAIL", "Your account has no email address");
    const sent = await this.email.send({
      ...testEmail({ name: s.user.name ?? "", sender: status.senders.noreply, at: new Date() }),
      from: "noreply",
      to: s.user.email,
    });
    await this.audit.record(
      { ...ctx, actorId: s.user.id },
      "settings.email.test",
      { type: "settings", id: "email" },
      {
        after: { sent },
      },
    );
    if (!sent)
      throw new ProblemException(
        502,
        "EMAIL_FAILED",
        "Resend didn't accept the test email",
        "Check the API logs on Vercel for the reason.",
      );
    return { sentTo: s.user.email };
  }

  async saveBusiness(
    s: StaffContext,
    changes: Omit<BusinessDetails, "invoicePrefix" | "creditNotePrefix"> & {
      invoicePrefix?: string | null;
      creditNotePrefix?: string | null;
    },
    ctx: Omit<AuditContext, "actorId">,
  ) {
    const before = (await this.settings()).business;
    const input: BusinessDetails = {
      ...changes,
      invoicePrefix: changes.invoicePrefix === undefined ? before.invoicePrefix : changes.invoicePrefix,
      creditNotePrefix: changes.creditNotePrefix === undefined ? before.creditNotePrefix : changes.creditNotePrefix,
    };
    if (input.invoicePrefix && input.invoicePrefix === input.creditNotePrefix)
      throw new ProblemException(422, "PREFIX_SAME", "Invoices and credit notes need different prefixes");
    await this.prisma.$transaction(async (tx) => {
      await tx.businessSettings.upsert({
        where: { id: "business" },
        create: { id: "business", data: input, updatedById: s.user.id },
        update: { data: input, updatedById: s.user.id },
      });
      await this.audit.record(
        { ...ctx, actorId: s.user.id },
        "settings.business.update",
        { type: "settings", id: "business" },
        { before, after: input },
        tx,
      );
    });
    return this.settings();
  }
}
