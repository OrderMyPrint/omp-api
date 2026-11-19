import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/setup";
import { nextCode, signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const prisma = new PrismaClient();
let finance: Signed;
let finance2: Signed;
let admin: Signed;
let sales: Signed;
let seq = 0;

const send = (s: Signed, method: "post", url: string, body: object = {}) =>
  s.agent[method](url).set("x-csrf-token", s.csrf).send(body);
const stepUp = (s: Signed) => send(s, "post", "/api/v1/admin/auth/step-up", { code: nextCode(s.secret) }).expect(200);
const address = { name: "Pay Buyer", line1: "1 Test Road", city: "Pune", state: "Maharashtra", pincode: "411001" };

/** A paid order (₹1,180.00 captured) written straight to the database. */
async function paidOrder() {
  seq += 1;
  const user = await prisma.user.create({
    data: { kind: "CUSTOMER", name: "Pay Buyer", phoneE164: `+9198766${String(10000 + seq).slice(-5)}` },
  });
  return prisma.order.create({
    data: {
      orderNumber: `OMP-PAY-${Date.now()}-${seq}`,
      userId: user.id,
      status: "PAID",
      idempotencyKey: `pay-${Date.now()}-${seq}`,
      contact: { name: "Pay Buyer", phone: user.phoneE164, email: null },
      billingAddress: address,
      shippingAddress: address,
      placeOfSupplyState: "Maharashtra",
      subtotal: 1000,
      taxTotal: 180,
      grandTotal: 1180,
      paidAt: new Date(),
      payments: {
        create: {
          provider: "test",
          providerRef: `testpay_fin_${Date.now()}_${seq}`,
          amount: 1180,
          status: "CAPTURED",
          capturedAt: new Date(),
          method: "test",
        },
      },
    },
  });
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  finance = await signedInStaff(http, prisma, "finance", "finance-a");
  finance2 = await signedInStaff(http, prisma, "finance", "finance-b");
  admin = await signedInStaff(http, prisma, "admin", "admin-pay");
  sales = await signedInStaff(http, prisma, "sales", "sales-pay");
});

afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
});

describe("payments (AD-PAY-01)", () => {
  it("lists payments with their last gateway event, for finance only", async () => {
    const order = await paidOrder();
    await sales.agent.get("/api/v1/admin/payments").expect(403);
    const list = (await finance.agent.get("/api/v1/admin/payments?status=CAPTURED").expect(200)).body;
    const row = list.find((p: { order: { id: string } }) => p.order.id === order.id);
    expect(row).toMatchObject({ amount: "1180.00", status: "CAPTURED", refunded: "0.00", refundPending: false });
    await finance.agent.get("/api/v1/admin/payments/events").expect(200);
  });
});

describe("refunds (AD-PAY-02 / 02b)", () => {
  it("requests a refund up to what was paid, and someone else approves it with a fresh code", async () => {
    const order = await paidOrder();
    await send(sales, "post", "/api/v1/admin/refunds", { orderId: order.id, amount: "100", reason: "Goodwill" }).expect(
      403,
    );
    const tooMuch = await send(finance, "post", "/api/v1/admin/refunds", {
      orderId: order.id,
      amount: "1180.01",
      reason: "Too much",
    }).expect(422);
    expect(tooMuch.body.code).toBe("AMOUNT_TOO_HIGH");
    const refund = (
      await send(finance, "post", "/api/v1/admin/refunds", {
        orderId: order.id,
        amount: "1000",
        reason: "Reprint not possible",
      }).expect(201)
    ).body;
    expect(refund).toMatchObject({ status: "REQUESTED", amount: "1000.00", paid: "1180.00", full: false });
    // Only ₹180 is left to refund while this one is open.
    await send(finance2, "post", "/api/v1/admin/refunds", {
      orderId: order.id,
      amount: "200",
      reason: "Second",
    }).expect(422);

    // The requester can't decide their own refund; Admin has no approval right; a fresh code is needed.
    await stepUp(finance);
    const own = await send(finance, "post", `/api/v1/admin/refunds/${refund.id}/approve`).expect(403);
    expect(own.body.code).toBe("OWN_REFUND");
    await send(admin, "post", `/api/v1/admin/refunds/${refund.id}/approve`).expect(403);
    const noCode = await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/approve`).expect(403);
    expect(noCode.body.code).toBe("STEP_UP_REQUIRED");
    await stepUp(finance2);
    const approved = await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/approve`).expect(200);
    expect(approved.body).toMatchObject({ status: "APPROVED", approvedBy: "finance-b" });
    await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/approve`).expect(409);

    const order1 = (await finance.agent.get(`/api/v1/admin/orders/${order.id}`).expect(200)).body;
    expect(order1.payment).toBe("REFUND_REQUESTED");

    await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/complete`, { method: "Bank transfer" }).expect(
      400,
    );
    const done = await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/complete`, {
      method: "Bank transfer",
      reference: "UTR TEST 0001",
    }).expect(200);
    expect(done.body).toMatchObject({ status: "PROCESSED", reference: "UTR TEST 0001", processedBy: "finance-b" });
    const order2 = (await finance.agent.get(`/api/v1/admin/orders/${order.id}`).expect(200)).body;
    expect(order2.payment).toBe("REFUNDED");
    const actions = (await prisma.auditLog.findMany({ where: { targetId: refund.id } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["refund.requested", "refund.approved", "refund.processed"]));
  });

  it("rejects with a reason, which frees the amount again", async () => {
    const order = await paidOrder();
    const refund = (
      await send(finance, "post", "/api/v1/admin/refunds", {
        orderId: order.id,
        amount: "1180",
        reason: "Customer asked",
      }).expect(201)
    ).body;
    // finance-b's step-up from the previous test is still fresh (5 minutes); a code can't be reused.
    await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/reject`, { reason: "no" }).expect(400);
    const rejected = await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/reject`, {
      reason: "Order was delivered as approved",
    }).expect(200);
    expect(rejected.body).toMatchObject({ status: "REJECTED", rejectReason: "Order was delivered as approved" });
    await send(finance2, "post", `/api/v1/admin/refunds/${refund.id}/complete`, {
      method: "Bank transfer",
      reference: "UTR X",
    }).expect(409);
    const order1 = (await finance.agent.get(`/api/v1/admin/orders/${order.id}`).expect(200)).body;
    expect(order1.payment).toBe("PAID");
    await send(finance, "post", "/api/v1/admin/refunds", {
      orderId: order.id,
      amount: "1180",
      reason: "Asked again",
    }).expect(201);
    const list = (await finance.agent.get("/api/v1/admin/refunds?status=REQUESTED").expect(200)).body;
    expect(list.some((r: { order: { id: string } }) => r.order.id === order.id)).toBe(true);
  });
});
