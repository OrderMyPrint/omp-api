import { Injectable } from "@nestjs/common";
import type { Invoice, Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { dayEnd, dayStart, istDay } from "../commerce/coupons.service";
import { toCsv } from "../common/csv";
import { financialYear, stateCode, stateOfCode } from "../common/gst";
import { ProblemException } from "../common/problem";
import { EmailService } from "../email/email.service";
import { invoiceIssued } from "../email/order-templates";
import { PrismaService } from "../prisma/prisma.service";

const TX = { timeout: 20_000, maxWait: 10_000 };
const money = (d: Prisma.Decimal | Decimal | string | number) => new Decimal(d.toString()).toFixed(2);
const sum = (values: Decimal.Value[]) => values.reduce<Decimal>((t, v) => t.plus(v), new Decimal(0));

/** Orders that can be invoiced: paid, or being made on credit terms. */
const BILLABLE = ["PAID", "IN_PRODUCTION", "READY_TO_DISPATCH", "DISPATCHED", "DELIVERED"] as const;
/** Money that came in by mistake and went back was never part of a sale, so it has no credit note. */
const NOT_A_SALE = ["Payment received after cancellation", "Duplicate payment"];

export type InvoiceLine = {
  description: string;
  hsnSac: string | null;
  quantity: number;
  taxable: string;
  gstRate: string;
  cgst: string;
  sgst: string;
  igst: string;
  total: string;
};
type Party = { name: string; gstin: string | null; address: string; state: string; email?: string | null };
type Address = { name?: string; line1?: string; line2?: string; city?: string; state?: string; pincode?: string };

const addressText = (a: Address) =>
  [a.line1, a.line2, [a.city, a.state].filter(Boolean).join(", "), a.pincode].filter(Boolean).join("\n");

/** Splits a line's GST: half each for CGST and SGST inside one state, otherwise IGST. */
export function splitTax(tax: Decimal, intraState: boolean) {
  if (!intraState) return { cgst: "0.00", sgst: "0.00", igst: money(tax) };
  const cgst = tax.div(2).toDecimalPlaces(2, Decimal.ROUND_DOWN);
  return { cgst: money(cgst), sgst: money(tax.minus(cgst)), igst: "0.00" };
}

/** Shares a refund (GST included) over the invoice's GST rates, in proportion to what was charged at each. */
export function creditLines(lines: InvoiceLine[], amount: Decimal, intraState: boolean): InvoiceLine[] {
  const byRate = new Map<string, Decimal>();
  for (const l of lines) byRate.set(l.gstRate, (byRate.get(l.gstRate) ?? new Decimal(0)).plus(l.total));
  const total = sum([...byRate.values()]);
  let left = amount;
  return [...byRate.entries()].map(([gstRate, charged], i, all) => {
    const gross =
      i === all.length - 1 ? left : amount.times(charged).div(total).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    left = left.minus(gross);
    const taxable = gross.div(new Decimal(gstRate).div(100).plus(1)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    const hsn = new Set(lines.filter((l) => l.gstRate === gstRate).map((l) => l.hsnSac));
    return {
      description: `Refund on items at ${Number(gstRate)}% GST`,
      hsnSac: hsn.size === 1 ? [...hsn][0] : null,
      quantity: 1,
      taxable: money(taxable),
      gstRate,
      ...splitTax(gross.minus(taxable), intraState),
      total: money(gross),
    };
  });
}

/**
 * AD-INV-01 · Tax invoices and credit notes. Numbers run without gaps in each financial year
 * (the counter moves in the same transaction as the document) and issued documents never change.
 */
@Injectable()
export class InvoicesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
  ) {}

  private view(i: Invoice & { order?: { orderNumber: string } | null; original?: { number: string } | null }) {
    return {
      id: i.id,
      type: i.type,
      number: i.number,
      financialYear: i.financialYear,
      orderId: i.orderId,
      orderNumber: i.order?.orderNumber ?? null,
      originalNumber: i.original?.number ?? null,
      refundId: i.refundId,
      reason: i.reason,
      seller: i.seller as Party,
      buyer: i.buyer as Party & { shipTo?: string },
      placeOfSupply: i.placeOfSupply,
      placeOfSupplyCode: stateCode(i.placeOfSupply),
      intraState: i.intraState,
      lines: i.lines as InvoiceLine[],
      totals: {
        taxable: money(i.taxableTotal),
        cgst: money(i.cgst),
        sgst: money(i.sgst),
        igst: money(i.igst),
        total: money(i.total),
      },
      issuedAt: i.issuedAt,
    };
  }

  /** The seller and number prefixes from Settings, and what is still missing before invoices can be issued. */
  async setup() {
    const row = await this.prisma.businessSettings.findUnique({ where: { id: "business" } });
    const b = (row?.data ?? {}) as {
      legalName?: string | null;
      gstin?: string | null;
      registeredAddress?: string | null;
      invoicePrefix?: string | null;
      creditNotePrefix?: string | null;
    };
    const missing = [
      !b.legalName && "legal name",
      !b.gstin && "GSTIN",
      !b.registeredAddress && "registered address",
      !b.invoicePrefix && "invoice number prefix",
      !b.creditNotePrefix && "credit note number prefix",
    ].filter((m): m is string => !!m);
    const fy = financialYear(new Date());
    return { business: b, missing, series: b.invoicePrefix ? `${b.invoicePrefix}/${fy}` : null, financialYear: fy };
  }

  private async seller() {
    const { business: b, missing } = await this.setup();
    if (missing.length)
      throw new ProblemException(
        409,
        "INVOICING_NOT_READY",
        "Invoices can't be issued yet",
        `Add the ${missing.join(", ")} in Settings → Business details first.`,
      );
    const state = stateOfCode(b.gstin!.slice(0, 2));
    if (!state) throw new ProblemException(409, "GSTIN_STATE", "The GSTIN in Settings has an unknown state code");
    const party: Party = { name: b.legalName!, gstin: b.gstin!, address: b.registeredAddress!, state };
    return { party, invoicePrefix: b.invoicePrefix!, creditNotePrefix: b.creditNotePrefix! };
  }

  private async nextNumber(tx: Prisma.TransactionClient, prefix: string, fy: string) {
    const key = `invoice:${prefix}:${fy}`;
    const { last } = await tx.counter.upsert({
      where: { key },
      update: { last: { increment: 1 } },
      create: { key, last: 1 },
    });
    // GST Rule 46(b): at most 16 characters.
    return `${prefix}/${fy}/${String(last).padStart(5, "0")}`;
  }

  // ------------------------------------------------------------------ reading

  private where(f: { type?: "INVOICE" | "CREDIT_NOTE"; q?: string; from?: string; to?: string }) {
    const text = f.q ? { contains: f.q, mode: "insensitive" as const } : null;
    return {
      ...(f.type ? { type: f.type } : {}),
      ...(f.from || f.to
        ? { issuedAt: { ...(f.from ? { gte: dayStart(f.from) } : {}), ...(f.to ? { lte: dayEnd(f.to) } : {}) } }
        : {}),
      ...(text
        ? {
            OR: [
              { number: text },
              { order: { orderNumber: text } },
              { buyer: { path: ["name"], string_contains: f.q! } },
              { buyer: { path: ["gstin"], string_contains: f.q!.toUpperCase() } },
            ],
          }
        : {}),
    } satisfies Prisma.InvoiceWhereInput;
  }

  async list(f: { type?: "INVOICE" | "CREDIT_NOTE"; q?: string; from?: string; to?: string; page: number }) {
    const where = this.where(f);
    const pageSize = 50;
    const [rows, total, setup] = await Promise.all([
      this.prisma.invoice.findMany({
        where,
        orderBy: [{ issuedAt: "desc" }, { number: "desc" }],
        skip: (f.page - 1) * pageSize,
        take: pageSize,
        include: { order: { select: { orderNumber: true } }, original: { select: { number: true } } },
      }),
      this.prisma.invoice.count({ where }),
      this.setup(),
    ]);
    return {
      items: rows.map((r) => this.view(r)),
      total,
      page: f.page,
      pageSize,
      missing: setup.missing,
      series: setup.series,
    };
  }

  /** What still needs a document: billable orders without an invoice, and refunds without a credit note. */
  async pending() {
    const [orders, refunds] = await Promise.all([
      this.prisma.order.findMany({
        where: { status: { in: [...BILLABLE] }, invoices: { none: {} } },
        orderBy: { placedAt: "asc" },
        take: 200,
        select: {
          id: true,
          orderNumber: true,
          companyName: true,
          contact: true,
          gstin: true,
          paidAt: true,
          placedAt: true,
          shippingTotal: true,
          items: { where: { status: "ACTIVE" }, select: { lineTotal: true } },
        },
      }),
      this.prisma.refund.findMany({
        where: {
          status: "PROCESSED",
          creditNote: null,
          reason: { notIn: NOT_A_SALE },
          order: { invoices: { some: { type: "INVOICE" } } },
        },
        orderBy: { processedAt: "asc" },
        take: 200,
        include: { order: { include: { invoices: { where: { type: "INVOICE" } } } } },
      }),
    ]);
    return {
      orders: orders.map((o) => ({
        id: o.id,
        number: o.orderNumber,
        buyer: o.companyName ?? (o.contact as { name: string }).name,
        gstin: o.gstin,
        paidAt: o.paidAt,
        placedAt: o.placedAt,
        total: money(sum(o.items.map((i) => i.lineTotal.toString())).plus(o.shippingTotal.toString())),
      })),
      refunds: refunds
        // A refund asked for before the invoice was issued is already left out of that invoice.
        .filter((r) => r.createdAt > r.order.invoices[0].issuedAt)
        .map((r) => ({
          id: r.id,
          orderId: r.orderId,
          orderNumber: r.order.orderNumber,
          invoiceNumber: r.order.invoices[0].number,
          amount: money(r.amount),
          reason: r.reason,
          processedAt: r.processedAt,
        })),
    };
  }

  async get(id: string) {
    const row = await this.prisma.invoice.findUnique({
      where: { id },
      include: { order: { select: { orderNumber: true } }, original: { select: { number: true } } },
    });
    if (!row) throw new ProblemException(404, "INVOICE_NOT_FOUND", "Invoice not found");
    return this.view(row);
  }

  // ------------------------------------------------------------------ issuing

  async issue(actor: StaffContext, orderId: string, ctx: AuditContext) {
    const seller = await this.seller();
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        items: {
          where: { status: "ACTIVE" },
          orderBy: { id: "asc" },
          include: { product: { include: { taxProfile: true } } },
        },
        invoices: { where: { type: "INVOICE" } },
      },
    });
    if (!order) throw new ProblemException(404, "NOT_FOUND", "Order not found");
    if (order.invoices.length)
      throw new ProblemException(409, "INVOICE_EXISTS", `This order already has invoice ${order.invoices[0].number}`);
    if (!(BILLABLE as readonly string[]).includes(order.status))
      throw new ProblemException(
        409,
        "NOT_BILLABLE",
        "This order can't be invoiced yet",
        "An invoice is issued once the order is paid, or in production on credit terms.",
      );
    if (new Decimal(order.shippingTotal.toString()).gt(0))
      throw new ProblemException(
        409,
        "DELIVERY_GST_UNDECIDED",
        "This order has a delivery charge",
        "How GST applies to delivery is still to be confirmed with the accountant (D-28).",
      );
    if (!order.items.length) throw new ProblemException(409, "ORDER_EMPTY", "This order has no active items");
    if (!stateCode(order.placeOfSupplyState))
      throw new ProblemException(422, "STATE_UNKNOWN", `"${order.placeOfSupplyState}" isn't a GST state name`);
    const intraState = stateCode(order.placeOfSupplyState) === seller.party.gstin!.slice(0, 2);
    const lines: InvoiceLine[] = order.items.map((i) => ({
      description: i.productName,
      hsnSac: i.product?.taxProfile.hsnSac ?? null,
      quantity: i.quantity,
      taxable: money(new Decimal(i.lineSubtotal.toString()).minus(i.discountAmount.toString())),
      gstRate: i.gstRate.toFixed(2),
      ...splitTax(new Decimal(i.taxAmount.toString()), intraState),
      total: money(i.lineTotal),
    }));
    const billing = order.billingAddress as Address;
    const shipping = order.shippingAddress as Address;
    const contact = order.contact as { name?: string; email?: string | null };
    const buyer = {
      name: order.companyName ?? billing.name ?? contact.name ?? "",
      gstin: order.gstin,
      address: addressText(billing),
      state: billing.state ?? "",
      email: contact.email ?? null,
      shipTo: [shipping.name, addressText(shipping)].filter(Boolean).join("\n"),
    };
    return this.create(actor, ctx, {
      type: "INVOICE",
      prefix: seller.invoicePrefix,
      orderId,
      seller: seller.party,
      buyer,
      placeOfSupply: order.placeOfSupplyState,
      intraState,
      lines,
    });
  }

  async creditNote(actor: StaffContext, refundId: string, ctx: AuditContext) {
    const seller = await this.seller();
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: {
        creditNote: true,
        order: { include: { invoices: { where: { type: "INVOICE" }, include: { creditNotes: true } } } },
      },
    });
    if (!refund) throw new ProblemException(404, "REFUND_NOT_FOUND", "Refund not found");
    const original = refund.order.invoices[0];
    if (refund.creditNote)
      throw new ProblemException(
        409,
        "CREDIT_NOTE_EXISTS",
        `Credit note ${refund.creditNote.number} covers this refund`,
      );
    if (refund.status !== "PROCESSED")
      throw new ProblemException(409, "REFUND_NOT_PAID", "Record the refund as paid back first");
    if (!original) throw new ProblemException(409, "NO_INVOICE", "This order has no invoice to correct");
    if (NOT_A_SALE.includes(refund.reason) || refund.createdAt <= original.issuedAt)
      throw new ProblemException(409, "NOT_INVOICED", "The refunded amount was never on the invoice");
    const amount = new Decimal(refund.amount.toString());
    const credited = sum(original.creditNotes.map((c) => c.total.toString()));
    if (amount.plus(credited).gt(original.total.toString()))
      throw new ProblemException(
        422,
        "ABOVE_INVOICE",
        "Credit notes can't add up to more than the invoice",
        `Invoice ₹${money(original.total)}, already credited ₹${money(credited)}.`,
      );
    return this.create(actor, ctx, {
      type: "CREDIT_NOTE",
      prefix: seller.creditNotePrefix,
      orderId: refund.orderId,
      originalId: original.id,
      refundId,
      reason: refund.reason,
      seller: original.seller as Party,
      buyer: original.buyer as Party,
      placeOfSupply: original.placeOfSupply,
      intraState: original.intraState,
      lines: creditLines(original.lines as InvoiceLine[], amount, original.intraState),
    });
  }

  private async create(
    actor: StaffContext,
    ctx: AuditContext,
    d: {
      type: "INVOICE" | "CREDIT_NOTE";
      prefix: string;
      orderId: string;
      originalId?: string;
      refundId?: string;
      reason?: string;
      seller: Party;
      buyer: Party;
      placeOfSupply: string;
      intraState: boolean;
      lines: InvoiceLine[];
    },
  ) {
    const { prefix, lines, seller, buyer, ...rest } = d;
    const issuedAt = new Date();
    const fy = financialYear(issuedAt);
    const total = (key: "taxable" | "cgst" | "sgst" | "igst" | "total") => money(sum(lines.map((l) => l[key])));
    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const row = await tx.invoice.create({
          data: {
            ...rest,
            number: await this.nextNumber(tx, prefix, fy),
            financialYear: fy,
            seller: seller as unknown as Prisma.InputJsonValue,
            buyer: buyer as unknown as Prisma.InputJsonValue,
            lines: lines as unknown as Prisma.InputJsonValue,
            taxableTotal: total("taxable"),
            cgst: total("cgst"),
            sgst: total("sgst"),
            igst: total("igst"),
            total: total("total"),
            issuedById: actor.user.id,
            issuedAt,
          },
        });
        const name = d.type === "INVOICE" ? "Tax invoice" : "Credit note";
        await tx.orderEvent.create({
          data: {
            orderId: d.orderId,
            kind: d.type === "INVOICE" ? "invoice.issued" : "credit_note.issued",
            message: `${name} ${row.number} issued — ₹${money(row.total)}`,
            actorKind: "staff",
            actorId: actor.user.id,
          },
        });
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          d.type === "INVOICE" ? "invoice.issued" : "invoice.credit_note_issued",
          { type: "invoice", id: row.id },
          { after: { number: row.number, total: money(row.total), refundId: d.refundId ?? null } },
          tx,
        );
        return row;
      }, TX);
      return this.get(created.id);
    } catch (e) {
      // Two people issued at once: the rolled-back number is reused, so the series keeps no gap.
      if ((e as { code?: string }).code === "P2002")
        throw new ProblemException(409, "INVOICE_EXISTS", "This document has just been issued by someone else");
      throw e;
    }
  }

  async sendToCustomer(actor: StaffContext, id: string, ctx: AuditContext) {
    const doc = await this.get(id);
    const order = await this.prisma.order.findUniqueOrThrow({ where: { id: doc.orderId } });
    const contact = order.contact as { name?: string; email?: string | null };
    if (!contact.email) throw new ProblemException(422, "NO_EMAIL", "This order has no email address");
    const sent = await this.email.send({
      ...invoiceIssued({
        name: contact.name ?? "",
        orderNumber: order.orderNumber,
        number: doc.number,
        kind: doc.type === "INVOICE" ? "invoice" : "credit note",
        issuedAt: doc.issuedAt,
        sellerName: doc.seller.name,
        sellerGstin: doc.seller.gstin!,
        buyerGstin: doc.buyer.gstin,
        lines: doc.lines.map((l) => ({
          description: l.description,
          quantity: l.quantity,
          amount: l.total,
          note: [l.hsnSac && `HSN/SAC ${l.hsnSac}`, `GST ${Number(l.gstRate)}%`].filter(Boolean).join(" · "),
        })),
        taxes: doc.totals,
      }),
      from: "noreply",
      replyToTeam: "support",
      to: contact.email,
    });
    await this.audit.record(
      { ...ctx, actorId: actor.user.id },
      "invoice.emailed",
      { type: "invoice", id },
      { after: { sent } },
    );
    if (!sent)
      throw new ProblemException(502, "EMAIL_FAILED", "The email couldn't be sent", "Check email in Settings.");
    return { sentTo: contact.email };
  }

  /** One row per GST rate per document, for the accountant. Credit notes are negative. */
  async exportCsv(
    actor: StaffContext,
    f: { type?: "INVOICE" | "CREDIT_NOTE"; q?: string; from?: string; to?: string },
    ctx: AuditContext,
  ) {
    const rows = await this.prisma.invoice.findMany({
      where: this.where(f),
      orderBy: [{ issuedAt: "asc" }, { number: "asc" }],
      take: 20_000,
      include: { order: { select: { orderNumber: true } }, original: { select: { number: true } } },
    });
    await this.audit.record({ ...ctx, actorId: actor.user.id }, "invoice.exported", undefined, {
      after: { ...f, documents: rows.length },
    });
    return toCsv([
      [
        "Type",
        "Number",
        "Date (IST)",
        "Order",
        "Against invoice",
        "Buyer",
        "Buyer GSTIN",
        "Place of supply",
        "State code",
        "GST rate %",
        "Taxable value",
        "CGST",
        "SGST",
        "IGST",
        "Total",
      ],
      ...rows.flatMap((row) => {
        const d = this.view(row);
        const signed = (v: Decimal) => money(d.type === "CREDIT_NOTE" ? v.negated() : v);
        return [...new Set(d.lines.map((l) => l.gstRate))].map((rate) => {
          const at = d.lines.filter((l) => l.gstRate === rate);
          return [
            d.type === "INVOICE" ? "Invoice" : "Credit note",
            d.number,
            istDay(d.issuedAt),
            d.orderNumber,
            d.originalNumber,
            d.buyer.name,
            d.buyer.gstin,
            d.placeOfSupply,
            d.placeOfSupplyCode,
            Number(rate),
            ...(["taxable", "cgst", "sgst", "igst", "total"] as const).map((k) => signed(sum(at.map((l) => l[k])))),
          ];
        });
      }),
    ]);
  }
}
