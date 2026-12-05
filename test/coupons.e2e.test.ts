import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import Decimal from "decimal.js";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ConsoleSms, SMS_SENDER } from "../src/providers/providers";
import { createApp } from "../src/setup";
import { nextCode, signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
let sms: ConsoleSms;
const prisma = new PrismaClient();
let owner: Signed;
let sales: Signed;
type Agent = ReturnType<typeof request.agent>;

const phone = () => `9${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const tag = () => Math.random().toString(36).slice(2, 7).toUpperCase();
const address = { name: "Test Buyer", line1: "12 Test Street", city: "Ahmedabad", state: "Gujarat", pincode: "380001" };
const shift = (days: number) => new Date(Date.now() + 5.5 * 3600_000 + days * 86_400_000).toISOString().slice(0, 10);

async function signIn(agent: Agent, mobile: string) {
  await agent.post("/api/v1/auth/otp/request").send({ phone: mobile }).expect(200);
  const code = sms.lastCode(`+91${mobile}`)!;
  const res = await agent.post("/api/v1/auth/otp/verify").send({ phone: mobile, code }).expect(200);
  return res.body.csrfToken as string;
}

async function defaults(slug: string) {
  const product = (await request(http).get(`/api/v1/catalogue/products/${slug}`).expect(200)).body;
  const selections = Object.fromEntries(
    product.optionGroups.map((g: { key: string; kind: string; defaults: string[] }) => [
      g.key,
      g.kind === "MULTISELECT" ? g.defaults : g.defaults[0],
    ]),
  );
  return { productSlug: slug, selections, quantity: product.quantity.minimum as number };
}

const coupon = (over: Record<string, unknown> = {}) => ({
  code: `T${tag()}`,
  type: "PERCENT",
  value: "10",
  scope: "ALL",
  active: true,
  ...over,
});

function create(body: Record<string, unknown>) {
  return owner.agent.post("/api/v1/admin/coupons").set("x-csrf-token", owner.csrf).send(body);
}

async function customerWithCart(slugs = ["visiting-cards"]) {
  const agent = request.agent(http);
  const csrf = await signIn(agent, phone());
  for (const s of slugs) {
    const item = await defaults(s);
    await agent.post("/api/v1/cart/items").set("x-csrf-token", csrf).send(item).expect(201);
  }
  return { agent, csrf };
}

const place = (c: { agent: Agent; csrf: string }, expectedTotal: string, key = `k-${tag()}-${tag()}`) =>
  c.agent
    .post("/api/v1/checkout/orders")
    .set("x-csrf-token", c.csrf)
    .set("idempotency-key", key)
    .send({ name: "Coupon Buyer", billingAddress: address, acceptTerms: true, expectedTotal });

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  sms = app.get(SMS_SENDER);
  owner = await signedInStaff(http, prisma, "owner", "owner-coupons");
  sales = await signedInStaff(http, prisma, "sales", "sales-coupons");
});

afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
});

describe("coupon administration", () => {
  it("validates, refuses duplicates and is limited to coupon permissions", async () => {
    await sales.agent.get("/api/v1/admin/coupons").expect(403);
    expect((await create(coupon({ value: "120" })).expect(422)).body.code).toBe("VALUE_INVALID");
    expect((await create(coupon({ scope: "CATEGORY" })).expect(422)).body.code).toBe("SCOPE_INVALID");
    expect((await create(coupon({ type: "FIXED", maxDiscount: "10" })).expect(422)).body.code).toBe(
      "MAX_DISCOUNT_INVALID",
    );
    expect((await create(coupon({ startsOn: shift(3), endsOn: shift(1) })).expect(422)).body.code).toBe(
      "DATES_INVALID",
    );
    await create(coupon({ code: "no spaces" })).expect(400);
    const code = `DUP${tag()}`;
    const made = await create(coupon({ code: code.toLowerCase(), maxUses: 500 })).expect(201);
    expect(made.body).toMatchObject({ code, status: "ACTIVE", uses: 0, maxUses: 500, value: "10.00" });
    expect((await create(coupon({ code })).expect(409)).body.code).toBe("CODE_TAKEN");

    const later = await create(coupon({ startsOn: shift(5), endsOn: shift(10) })).expect(201);
    expect(later.body).toMatchObject({ status: "SCHEDULED", startsOn: shift(5), endsOn: shift(10) });
    const list = await owner.agent.get("/api/v1/admin/coupons").expect(200);
    expect(list.body.map((c: { code: string }) => c.code)).toContain(code);
    const options = await owner.agent.get("/api/v1/admin/coupons/options").expect(200);
    expect(options.body.categories.length).toBeGreaterThan(0);
    await owner.agent.delete(`/api/v1/admin/coupons/${later.body.id}`).set("x-csrf-token", owner.csrf).expect(200);
    expect(await prisma.auditLog.count({ where: { targetId: later.body.id } })).toBe(2);
  });
});

describe("coupons at cart and checkout", () => {
  it("applies a code on the server, discounts before GST and records the redemption", async () => {
    const made = (await create(coupon({ maxUses: 1, perCustomerLimit: 1, minSubtotal: "1" })).expect(201)).body;
    const item = await defaults("visiting-cards");
    const guest = request.agent(http);
    await guest.post("/api/v1/cart/items").send(item).expect(201);
    const bad = await guest.post("/api/v1/cart/coupon").send({ code: "NOPE-123" }).expect(422);
    expect(bad.body).toMatchObject({ code: "COUPON_INVALID", title: "This coupon code isn't valid" });

    const before = (await guest.get("/api/v1/cart").expect(200)).body;
    const applied = await guest.post("/api/v1/cart/coupon").send({ code: made.code.toLowerCase() }).expect(200);
    const sub = new Decimal(before.subtotal);
    const discount = sub.times(0.1).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    expect(applied.body.coupon).toMatchObject({ code: made.code, valid: true, discount: discount.toFixed(2) });
    expect(applied.body.discount).toBe(discount.toFixed(2));
    expect(new Decimal(applied.body.gst).lt(before.gst)).toBe(true);
    expect(applied.body.total).toBe(sub.minus(discount).plus(applied.body.gst).toFixed(2));

    // The coupon comes along when the guest signs in, and the order carries it.
    const csrf = await signIn(guest, phone());
    const cart = (await guest.get("/api/v1/cart").expect(200)).body;
    expect(cart.coupon).toMatchObject({ code: made.code, valid: true });
    const placed = await place({ agent: guest, csrf }, cart.total).expect(201);
    expect(placed.body.couponCode).toBe(made.code);
    expect(placed.body.totals).toMatchObject({ discount: discount.toFixed(2), total: cart.total });
    const items = placed.body.items as { discount: string; lineTotal: string }[];
    expect(items.reduce((s, i) => s.plus(i.discount), new Decimal(0)).toFixed(2)).toBe(discount.toFixed(2));
    expect(items.reduce((s, i) => s.plus(i.lineTotal), new Decimal(0)).toFixed(2)).toBe(cart.total);
    expect((await guest.get("/api/v1/cart").expect(200)).body.coupon).toBeNull();

    // Fully used now: another customer is refused, and staff can't delete it or change its code.
    const other = await customerWithCart();
    const used = await other.agent
      .post("/api/v1/cart/coupon")
      .set("x-csrf-token", other.csrf)
      .send({ code: made.code });
    expect(used.status).toBe(422);
    expect(used.body.title).toBe("This coupon has been fully used");
    const detail = (await owner.agent.get(`/api/v1/admin/coupons/${made.id}`).expect(200)).body;
    expect(detail).toMatchObject({ uses: 1, status: "USED_UP", discountGiven: discount.toFixed(2) });
    expect(detail.redemptions[0].order.number).toBe(placed.body.orderNumber);
    await owner.agent.delete(`/api/v1/admin/coupons/${made.id}`).set("x-csrf-token", owner.csrf).expect(409);
    const renamed = await owner.agent
      .put(`/api/v1/admin/coupons/${made.id}`)
      .set("x-csrf-token", owner.csrf)
      .send(coupon({ code: `R${tag()}`, maxUses: 1 }))
      .expect(409);
    expect(renamed.body.code).toBe("CODE_LOCKED");

    // Cancelling the order gives the use back.
    await owner.agent
      .post("/api/v1/admin/auth/step-up")
      .set("x-csrf-token", owner.csrf)
      .send({ code: nextCode(owner.secret) })
      .expect(200);
    await owner.agent
      .post(`/api/v1/admin/orders/${placed.body.id}/cancel`)
      .set("x-csrf-token", owner.csrf)
      .send({ reason: "Customer asked" })
      .expect(200);
    expect((await owner.agent.get(`/api/v1/admin/coupons/${made.id}`).expect(200)).body).toMatchObject({
      uses: 0,
      status: "ACTIVE",
    });
  });

  it("limits a product coupon to that product, and refuses a coupon that expired after review", async () => {
    const letter = await prisma.product.findUniqueOrThrow({ where: { slug: "letter-pads" } });
    const made = (
      await create(coupon({ type: "FIXED", value: "50", scope: "PRODUCT", productId: letter.id })).expect(201)
    ).body;
    const c = await customerWithCart(["visiting-cards", "letter-pads"]);
    const cart = (
      await c.agent.post("/api/v1/cart/coupon").set("x-csrf-token", c.csrf).send({ code: made.code }).expect(200)
    ).body;
    expect(cart.discount).toBe("50.00");
    expect(cart.items.map((i: { discount: string }) => i.discount)).toEqual(["0.00", "50.00"]);

    // Staff end the coupon before the customer pays: the reviewed total no longer holds.
    await owner.agent
      .put(`/api/v1/admin/coupons/${made.id}`)
      .set("x-csrf-token", owner.csrf)
      .send(
        coupon({
          code: made.code,
          type: "FIXED",
          value: "50",
          scope: "PRODUCT",
          productId: letter.id,
          endsOn: shift(-1),
        }),
      )
      .expect(200);
    const stale = await place(c, cart.total).expect(409);
    expect(stale.body).toMatchObject({ code: "PRICE_CHANGED", discount: "0.00" });
    expect(stale.body.detail).toContain("This coupon has expired");
    const now = (await c.agent.get("/api/v1/cart").expect(200)).body;
    expect(now.coupon).toMatchObject({ valid: false, message: "This coupon has expired" });
    const placed = await place(c, now.total).expect(201);
    expect(placed.body.couponCode).toBeNull();
  });
});
