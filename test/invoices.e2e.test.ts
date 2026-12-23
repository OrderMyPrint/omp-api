import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import Decimal from "decimal.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { financialYear, stateCode } from "../src/common/gst";
import { toCsv } from "../src/common/csv";
import { EmailService } from "../src/email/email.service";
import { creditLines, splitTax, type InvoiceLine } from "../src/invoices/invoices.service";
import { createApp } from "../src/setup";
import { signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const prisma = new PrismaClient();
let finance: Signed;
let sales: Signed;
let seq = 0;

const send = (s: Signed, url: string, body: object = {}) => s.agent.post(url).set("x-csrf-token", s.csrf).send(body);
const issue = (orderId: string) => send(finance, "/api/v1/admin/invoices", { orderId });

/** A paid order: ₹1,000 at 18% and ₹500 at 5%, so ₹1,705.00 in all. */
async function order(state: string, over: { status?: "PAID" | "AWAITING_PAYMENT"; shippingTotal?: number } = {}) {
  seq += 1;
  const address = { name: "Bill Buyer", line1: "1 Test Road", city: "City", state, pincode: "380001" };
  const user = await prisma.user.create({
    data: { kind: "CUSTOMER", name: "Bill Buyer", phoneE164: `+9198763${String(10000 + seq).slice(-5)}` },
  });
  const line = (name: string, taxable: number, rate: number) => ({
    productName: name,
    specSnapshot: {},
    priceSnapshot: {},
    quantity: 10,
    unitPrice: taxable / 10,
    lineSubtotal: taxable,
    gstRate: rate,
    taxAmount: (taxable * rate) / 100,
    lineTotal: taxable + (taxable * rate) / 100,
  });
  return prisma.order.create({
    data: {
      orderNumber: `OMP-INV-${Date.now()}-${seq}`,
      userId: user.id,
      status: over.status ?? "PAID",
      idempotencyKey: `inv-${Date.now()}-${seq}`,
      contact: { name: "Bill Buyer", phone: user.phoneE164, email: "bill@example.com" },
      billingAddress: address,
      shippingAddress: address,
      placeOfSupplyState: state,
      companyName: "Test Buyer LLP",
      gstin: "24ABCDE1234F1Z5",
      subtotal: 1500,
      taxTotal: 205,
      shippingTotal: over.shippingTotal ?? 0,
      grandTotal: 1705,
      paidAt: new Date(),
      items: { create: [line("Cards", 1000, 18), line("Books", 500, 5)] },
    },
  });
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  finance = await signedInStaff(http, prisma, "finance", "finance-inv");
  sales = await signedInStaff(http, prisma, "sales", "sales-inv");
  await prisma.businessSettings.deleteMany();
});
afterAll(async () => {
  await prisma.businessSettings.deleteMany();
  await app?.close();
  await prisma.$disconnect();
});

describe("GST helpers", () => {
  it("knows the financial year in India time and the state codes", () => {
    expect(financialYear(new Date("2027-03-31T18:29:00Z"))).toBe("26-27");
    expect(financialYear(new Date("2027-03-31T18:31:00Z"))).toBe("27-28");
    expect(stateCode("gujarat")).toBe("24");
    expect(stateCode("Jammu & Kashmir")).toBe("01");
    expect(stateCode("Atlantis")).toBeNull();
  });
  it("splits tax without losing a paisa", () => {
    expect(splitTax(new Decimal("90.01"), true)).toEqual({ cgst: "45.00", sgst: "45.01", igst: "0.00" });
    expect(splitTax(new Decimal("90.01"), false)).toEqual({ cgst: "0.00", sgst: "0.00", igst: "90.01" });
  });
  it("spreads a refund over the invoice's GST rates and adds up exactly", () => {
    const l = (gstRate: string, total: string) => ({ gstRate, total, hsnSac: null }) as InvoiceLine;
    const parts = creditLines([l("18.00", "1180.00"), l("5.00", "525.00")], new Decimal("333.33"), true);
    const add = (k: "taxable" | "cgst" | "sgst" | "total") =>
      parts.reduce((t, p) => t.plus(p[k]), new Decimal(0)).toFixed(2);
    expect(add("total")).toBe("333.33");
    expect(new Decimal(add("taxable")).plus(add("cgst")).plus(add("sgst")).toFixed(2)).toBe("333.33");
  });
  it("neutralises spreadsheet formulas but keeps negative amounts", () => {
    expect(toCsv([["=1+1", "-12.50", '"x"']])).toBe('"\'=1+1","-12.50","""x"""\r\n');
  });
});

describe("invoices (AD-INV-01)", () => {
  it("needs the business details first", async () => {
    const o = await order("Gujarat");
    const blocked = await issue(o.id).expect(409);
    expect(blocked.body.code).toBe("INVOICING_NOT_READY");
    await prisma.businessSettings.create({
      data: {
        id: "business",
        data: {
          legalName: "Test Seller Pvt Ltd",
          gstin: "24AAAAA0000A1Z5",
          registeredAddress: "1 Seller Road, Ahmedabad",
          grievanceOfficer: null,
          invoicePrefix: "INV",
          creditNotePrefix: "CN",
        },
      },
    });
    await sales.agent.get("/api/v1/admin/invoices").expect(403);
    await send(sales, "/api/v1/admin/invoices", { orderId: o.id }).expect(403);
  });

  it("issues CGST + SGST inside the seller's state and IGST outside it, numbered without gaps", async () => {
    const [local, far] = [await order("Gujarat"), await order("Maharashtra")];
    const pending = (await finance.agent.get("/api/v1/admin/invoices/pending").expect(200)).body;
    expect(pending.orders.map((p: { id: string }) => p.id)).toEqual(expect.arrayContaining([local.id, far.id]));
    // Two clicks at once give one invoice.
    const both = await Promise.all([issue(local.id), issue(local.id)]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const a = both.find((r) => r.status === 201)!.body;
    const b = (await issue(far.id).expect(201)).body;
    expect(a.number).toMatch(/^INV\/\d{2}-\d{2}\/\d{5}$/);
    expect(a.number.length).toBeLessThanOrEqual(16);
    expect(Number(b.number.slice(-5))).toBe(Number(a.number.slice(-5)) + 1);
    expect(a.totals).toEqual({ taxable: "1500.00", cgst: "102.50", sgst: "102.50", igst: "0.00", total: "1705.00" });
    expect(b.totals).toMatchObject({ cgst: "0.00", igst: "205.00", total: "1705.00" });
    expect(a.buyer).toMatchObject({ name: "Test Buyer LLP", gstin: "24ABCDE1234F1Z5" });

    // Issued documents can't be changed, even directly in the database.
    await expect(prisma.invoice.update({ where: { id: a.id }, data: { total: 1 } })).rejects.toThrow();
    await expect(prisma.invoice.delete({ where: { id: a.id } })).rejects.toThrow();

    await send(finance, `/api/v1/admin/invoices/${a.id}/email`).expect(200);
    expect(app.get(EmailService).outbox.at(-1)).toMatchObject({ tag: "invoice_issued", to: "bill@example.com" });
  });

  it("refuses unpaid orders and orders with a delivery charge", async () => {
    const unpaid = await order("Gujarat", { status: "AWAITING_PAYMENT" });
    expect((await issue(unpaid.id).expect(409)).body.code).toBe("NOT_BILLABLE");
    const shipped = await order("Gujarat", { shippingTotal: 100 });
    expect((await issue(shipped.id).expect(409)).body.code).toBe("DELIVERY_GST_UNDECIDED");
  });

  it("issues one credit note per paid refund and exports both for the accountant", async () => {
    const o = await order("Gujarat");
    const invoice = (await issue(o.id).expect(201)).body;
    const refund = (status: "PROCESSED" | "APPROVED", amount: number) =>
      prisma.refund.create({
        data: { orderId: o.id, amount, reason: "Damaged in transit", status, processedAt: new Date() },
      });
    const waiting = await refund("APPROVED", 10);
    await send(finance, "/api/v1/admin/invoices/credit-notes", { refundId: waiting.id }).expect(409);
    const paid = await refund("PROCESSED", 705);
    const pending = (await finance.agent.get("/api/v1/admin/invoices/pending").expect(200)).body;
    expect(pending.refunds.map((r: { id: string }) => r.id)).toEqual([paid.id]);
    const note = (await send(finance, "/api/v1/admin/invoices/credit-notes", { refundId: paid.id }).expect(201)).body;
    expect(note).toMatchObject({ type: "CREDIT_NOTE", originalNumber: invoice.number });
    expect(note.number).toMatch(/^CN\//);
    expect(note.totals.total).toBe("705.00");
    await send(finance, "/api/v1/admin/invoices/credit-notes", { refundId: paid.id }).expect(409);
    const tooMuch = await refund("PROCESSED", 1500);
    expect(
      (await send(finance, "/api/v1/admin/invoices/credit-notes", { refundId: tooMuch.id }).expect(422)).body.code,
    ).toBe("ABOVE_INVOICE");

    const csv = await finance.agent.get(`/api/v1/admin/invoices/export.csv?q=${o.orderNumber}`).expect(200);
    const rows = csv.text.trim().split("\r\n");
    expect(rows).toHaveLength(1 + 2 + 2); // heading, invoice at two rates, credit note at two rates
    expect(rows.filter((r) => r.startsWith('"Credit note"')).every((r) => /"-\d/.test(r))).toBe(true);
    const list = (await finance.agent.get("/api/v1/admin/invoices?type=CREDIT_NOTE").expect(200)).body;
    expect(list.items[0].number).toBe(note.number);
  });
});
