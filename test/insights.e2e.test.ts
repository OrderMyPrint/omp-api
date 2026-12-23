import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { istDay } from "../src/commerce/coupons.service";
import { periodRange } from "../src/insights/insights.service";
import { EmailService } from "../src/email/email.service";
import { orderPlaced } from "../src/email/order-templates";
import { createApp } from "../src/setup";
import { nextCode, signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const prisma = new PrismaClient();
let admin: Signed;
let sales: Signed;
let finance: Signed;
let seq = 0;

const send = (s: Signed, method: "post" | "put", url: string, body: object = {}) =>
  s.agent[method](url).set("x-csrf-token", s.csrf).send(body);
const stepUp = (s: Signed) => send(s, "post", "/api/v1/admin/auth/step-up", { code: nextCode(s.secret) }).expect(200);

/** A paid order shipping to `state`, written straight to the database. */
async function paidOrder(state: string, amounts: { subtotal: number; tax: number }, extra: object = {}) {
  seq += 1;
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: "visiting-cards" },
    include: { pricingVersions: { where: { status: "PUBLISHED" } }, category: true },
  });
  const user = await prisma.user.create({
    data: { kind: "CUSTOMER", name: "Insight Buyer", phoneE164: `+9197777${String(10000 + seq).slice(-5)}` },
  });
  const address = { name: "Insight Buyer", line1: "1 Road", city: "City", state, pincode: "380001" };
  const order = await prisma.order.create({
    data: {
      orderNumber: `OMP-INS-${Date.now()}-${seq}`,
      userId: user.id,
      status: "PAID",
      idempotencyKey: `ins-${Date.now()}-${seq}`,
      contact: { name: "Insight Buyer", phone: "+919777700000", email: null },
      billingAddress: address,
      shippingAddress: address,
      placeOfSupplyState: state,
      subtotal: amounts.subtotal,
      taxTotal: amounts.tax,
      grandTotal: amounts.subtotal + amounts.tax,
      paidAt: new Date(),
      ...extra,
      items: {
        create: [
          {
            productId: product.id,
            productName: product.name,
            specSnapshot: {},
            priceSnapshot: {},
            pricingVersionId: product.pricingVersions[0].id,
            quantity: 100,
            unitPrice: amounts.subtotal / 100,
            lineSubtotal: amounts.subtotal,
            gstRate: 18,
            taxAmount: amounts.tax,
            lineTotal: amounts.subtotal + amounts.tax,
          },
        ],
      },
    },
  });
  return { order, category: product.category.name };
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  admin = await signedInStaff(http, prisma, "admin", "admin-insights");
  sales = await signedInStaff(http, prisma, "sales", "sales-insights");
  finance = await signedInStaff(http, prisma, "finance", "finance-insights");
});

afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
});

describe("period ranges (India time)", () => {
  it("today starts at midnight IST; this month at the 1st; previous stretches have the same length", () => {
    const now = new Date("2026-12-06T04:00:00Z"); // 09:30 IST
    const today = periodRange("today", now);
    expect(today.from.toISOString()).toBe("2026-12-05T18:30:00.000Z");
    expect(today.prevTo.getTime() - today.prevFrom.getTime()).toBe(now.getTime() - today.from.getTime());
    const month = periodRange("month", now);
    expect(month.from.toISOString()).toBe("2026-11-30T18:30:00.000Z");
    expect(month.prevFrom.toISOString()).toBe("2026-10-31T18:30:00.000Z");
    const jan = periodRange("month", new Date("2027-01-10T04:00:00Z"));
    expect(jan.prevFrom.toISOString()).toBe("2026-11-30T18:30:00.000Z");
  });
});

describe("overview dashboard (AD-DASH-01)", () => {
  it("counts new orders and shows only the widgets a role may see", async () => {
    const before = (await admin.agent.get("/api/v1/admin/dashboard?period=today").expect(200)).body;
    await paidOrder("Gujarat", { subtotal: 1000, tax: 180 });
    const after = (await admin.agent.get("/api/v1/admin/dashboard?period=today").expect(200)).body;
    expect(after.orders.placed).toBe(before.orders.placed + 1);
    expect(after.orders.destinations.some((d: { state: string }) => d.state === "Gujarat")).toBe(true);
    expect(Number(after.revenue.paidTotal)).toBeCloseTo(Number(before.revenue.paidTotal) + 1180, 2);
    expect(after.production).not.toBeNull();
    expect(after.quotes).not.toBeNull();
    expect(after.payments).not.toBeNull();

    // Sales: orders and quotes, but no revenue, payments or production.
    const forSales = (await sales.agent.get("/api/v1/admin/dashboard").expect(200)).body;
    expect(forSales.orders).not.toBeNull();
    expect(forSales.quotes).not.toBeNull();
    expect(forSales.revenue).toBeNull();
    expect(forSales.payments).toBeNull();
    expect(forSales.production).toBeNull();
  });

  it("rejects an unknown period", async () => {
    await admin.agent.get("/api/v1/admin/dashboard?period=year").expect(400);
  });
});

describe("order flow (AD-MAP-01, without the map until D-27)", () => {
  it("groups active orders by destination state and lists orders on hold", async () => {
    const { order } = await paidOrder(
      "Kerala",
      { subtotal: 500, tax: 90 },
      { onHold: true, holdReason: "Address check" },
    );
    const flow = (await sales.agent.get("/api/v1/admin/order-flow?days=7").expect(200)).body;
    expect(flow.stages.map((s: { key: string }) => s.key)).toEqual([
      "placed",
      "paid",
      "artwork",
      "production",
      "qc",
      "ready",
      "transit",
      "delivered",
    ]);
    const kerala = flow.byState.find((s: { state: string }) => s.state === "Kerala");
    expect(kerala.statuses.PAID).toBeGreaterThanOrEqual(1);
    expect(flow.exceptions.some((e: { orderId: string; reason: string }) => e.orderId === order.id)).toBe(true);
    expect(flow.products.length).toBeGreaterThan(0);
    await sales.agent.get("/api/v1/admin/order-flow?days=5").expect(400);
  });
});

describe("reports (AD-RPT-01)", () => {
  it("adds up paid orders by category and exports CSV without contact details", async () => {
    const today = istDay(new Date())!;
    const url = `/api/v1/admin/reports?from=${today}&to=${today}`;
    const before = (await finance.agent.get(url).expect(200)).body;
    const { order, category } = await paidOrder("Maharashtra", { subtotal: 2000, tax: 360 });
    const after = (await finance.agent.get(url).expect(200)).body;
    expect(after.revenue.paidOrders).toBe(before.revenue.paidOrders + 1);
    expect(Number(after.revenue.itemsExclGst) - Number(before.revenue.itemsExclGst)).toBeCloseTo(2000, 2);
    expect(Number(after.revenue.gst) - Number(before.revenue.gst)).toBeCloseTo(360, 2);
    expect(after.byCategory.some((c: { category: string }) => c.category === category)).toBe(true);

    const csv = await finance.agent.get(`/api/v1/admin/reports/orders.csv?from=${today}&to=${today}`).expect(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.text.split("\r\n")[0]).toContain("Order,Placed (IST)");
    expect(csv.text).toContain(order.orderNumber);
    expect(csv.text).not.toContain("Insight Buyer");
    expect(csv.text).not.toContain("+91");
    const audit = await prisma.auditLog.findFirst({ where: { action: "reports.export", actorId: finance.userId } });
    expect(audit).not.toBeNull();
  });

  it("needs reports.read and a sensible range", async () => {
    await sales.agent.get("/api/v1/admin/reports").expect(403);
    await finance.agent.get("/api/v1/admin/reports?from=2026-12-10&to=2026-12-01").expect(422);
    await finance.agent.get("/api/v1/admin/reports?from=2024-01-01&to=2026-01-01").expect(422);
  });
});

describe("settings (AD-SET-01)", () => {
  const business = {
    legalName: "Test Legal Name Pvt Ltd",
    gstin: "24abcde1234f1z5",
    registeredAddress: "1 Test Road, Ahmedabad",
    grievanceOfficer: { name: "Test Officer", email: "Officer@Example.com" },
  };

  it("saves business details with step-up, normalises the GSTIN and records an audit entry", async () => {
    const empty = (await admin.agent.get("/api/v1/admin/settings").expect(200)).body;
    expect(empty.signIn.otpDigits).toBe(6);
    expect(empty.notifications.decision).toBe("D-25");

    await send(admin, "put", "/api/v1/admin/settings/business", business).expect(403); // no step-up yet
    await stepUp(admin);
    const saved = (await send(admin, "put", "/api/v1/admin/settings/business", business).expect(200)).body;
    expect(saved.business.gstin).toBe("24ABCDE1234F1Z5");
    expect(saved.business.grievanceOfficer.email).toBe("officer@example.com");
    const audit = await prisma.auditLog.findFirst({
      where: { action: "settings.business.update", actorId: admin.userId },
    });
    expect(audit).not.toBeNull();

    const bad = await send(admin, "put", "/api/v1/admin/settings/business", { ...business, gstin: "123" }).expect(400);
    expect(JSON.stringify(bad.body)).toContain("15 characters");

    const cleared = (
      await send(admin, "put", "/api/v1/admin/settings/business", {
        legalName: "",
        gstin: "",
        registeredAddress: "",
        grievanceOfficer: null,
      }).expect(200)
    ).body;
    expect(cleared.business).toEqual({
      legalName: null,
      gstin: null,
      registeredAddress: null,
      grievanceOfficer: null,
      invoicePrefix: null,
      creditNotePrefix: null,
    });
  });

  it("rewords an email with known placeholders only, switches optional ones off, and goes back to the default", async () => {
    const base = "/api/v1/admin/settings/email/templates";
    const settings = (await admin.agent.get("/api/v1/admin/settings").expect(200)).body;
    expect(settings.storage).toMatchObject({ artwork: { ready: true }, virusScan: false });
    expect(settings.email.templates.find((t: { tag: string }) => t.tag === "production_started").enabled).toBe(false);
    await admin.agent.get(`${base}/staff_invite`).expect(404);

    const t = (await admin.agent.get(`${base}/order_placed`).expect(200)).body;
    expect(t.placeholders).toContain("order_number");
    expect(t.default.message).toContain("{first_name}");
    const unknown = await send(admin, "put", `${base}/order_placed`, {
      subject: "Hello {bank_password}",
      message: null,
      enabled: true,
    }).expect(422);
    expect(unknown.body.code).toBe("PLACEHOLDER_UNKNOWN");

    const wording = { subject: "Thanks, order {order_number}", message: "Hi {first_name}\n\n<b>We have it</b>" };
    const preview = (
      await admin.agent.post(`${base}/order_placed/preview`).set("x-csrf-token", admin.csrf).send(wording).expect(200)
    ).body;
    expect(preview.subject).toBe("Thanks, order OMP-EXAMPLE-1");
    expect(preview.html).not.toMatch(/\{[a-z_]+\}/);
    expect(preview.html).toContain("&lt;b&gt;We have it");
    await send(admin, "put", `${base}/order_placed`, { ...wording, enabled: true }).expect(200);

    const mail = app.get(EmailService);
    const message = {
      ...orderPlaced({
        name: "Asha Rao",
        orderNumber: "OMP-T-1",
        lines: [],
        totals: { subtotal: "1.00", tax: "0.00", total: "1.00" },
      }),
      from: "noreply" as const,
      to: "asha@example.com",
    };
    expect(await mail.send(message)).toBe(true);
    expect(mail.outbox.at(-1)).toMatchObject({ subject: "Thanks, order OMP-T-1" });
    expect(mail.outbox.at(-1)!.text).toContain("Hi Asha");

    await send(admin, "put", `${base}/order_placed`, { subject: null, message: null, enabled: false }).expect(200);
    expect(await mail.send(message)).toBe(false);
    const back = await send(admin, "put", `${base}/order_placed`, {
      subject: t.default.subject,
      message: t.default.message,
      enabled: true,
    }).expect(200);
    expect(back.body).toMatchObject({ subject: null, message: null, enabled: true });
    await send(admin, "put", `${base}/artwork_link`, { subject: null, message: null, enabled: false }).expect(422);
  });

  it("finds records and lists waiting work only in modules the person can open", async () => {
    const customer = await prisma.user.create({
      data: { kind: "CUSTOMER", name: "Zubin Searchable", phoneE164: `+9198761${String(Date.now()).slice(-5)}` },
    });
    const found = (await sales.agent.get("/api/v1/admin/search?q=zubin").expect(200)).body;
    expect(found).toEqual([expect.objectContaining({ type: "Customer", path: `/customers?customer=${customer.id}` })]);
    await sales.agent.get("/api/v1/admin/search?q=z").expect(400);
    const prepress = await signedInStaff(http, prisma, "pre-press", "prepress-search");
    expect((await prepress.agent.get("/api/v1/admin/search?q=zubin").expect(200)).body).toEqual([]);

    await prisma.quote.create({
      data: { number: `Q-ALERT-${Date.now()}`, source: "web", contact: { name: "A", phone: "+919876500000" } },
    });
    const alerts = (await sales.agent.get("/api/v1/admin/alerts").expect(200)).body;
    expect(alerts.map((a: { key: string }) => a.key)).toContain("quotes");
    const theirs = (await prepress.agent.get("/api/v1/admin/alerts").expect(200)).body;
    expect(theirs.map((a: { key: string }) => a.key)).not.toContain("quotes");
  });

  it("is only for staff with settings.write", async () => {
    await sales.agent.get("/api/v1/admin/settings").expect(403);
  });
});
