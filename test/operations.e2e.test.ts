import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/setup";
import { clearArtwork, signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const prisma = new PrismaClient();
let production: Signed;
let sales: Signed;
let seq = 0;

const send = (s: Signed, method: "post" | "patch" | "delete", url: string, body: object = {}) =>
  s.agent[method](url).set("x-csrf-token", s.csrf).send(body);
const address = { name: "Ops Buyer", line1: "1 Test Road", city: "Ahmedabad", state: "Gujarat", pincode: "380001" };

/** An order with `quantities.length` items, written straight to the database. */
async function order(
  status: "PAID" | "AWAITING_PAYMENT",
  quantities: number[],
  userId?: string,
  artworkCleared = true,
) {
  seq += 1;
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: "visiting-cards" },
    include: { pricingVersions: { where: { status: "PUBLISHED" } } },
  });
  const user =
    userId ??
    (
      await prisma.user.create({
        data: { kind: "CUSTOMER", name: "Ops Buyer", phoneE164: `+9198765${String(10000 + seq).slice(-5)}` },
      })
    ).id;
  const created = await prisma.order.create({
    data: {
      orderNumber: `OMP-TEST-${Date.now()}-${seq}`,
      userId: user,
      status,
      idempotencyKey: `ops-${Date.now()}-${seq}`,
      contact: { name: "Ops Buyer", phone: "+919876500000", email: null },
      billingAddress: address,
      shippingAddress: address,
      placeOfSupplyState: "Gujarat",
      subtotal: 100,
      taxTotal: 18,
      grandTotal: 118,
      paidAt: status === "PAID" ? new Date() : null,
      items: {
        create: quantities.map((quantity) => ({
          productId: product.id,
          productName: product.name,
          specSnapshot: { options: [{ label: "Paper", choices: [{ label: "Premium Matte 350 GSM" }] }] },
          priceSnapshot: {},
          pricingVersionId: product.pricingVersions[0].id,
          quantity,
          unitPrice: 1,
          lineSubtotal: quantity,
          gstRate: 18,
          taxAmount: 0,
          lineTotal: quantity,
        })),
      },
    },
    include: { items: { orderBy: { id: "asc" } } },
  });
  if (artworkCleared) await clearArtwork(prisma, created.id);
  return created;
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  production = await signedInStaff(http, prisma, "production", "production-ops");
  sales = await signedInStaff(http, prisma, "sales", "sales-ops");
});

afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
});

const startJob = (orderItemId: string, extra: object = {}) =>
  send(production, "post", "/api/v1/admin/production/jobs", { orderItemId, ...extra });
const allTicked = async () => {
  const { checklist } = (await production.agent.get("/api/v1/admin/production/qc").expect(200)).body;
  return Object.fromEntries(checklist.map((c: { key: string }) => [c.key, true]));
};
/** Moves a job to quality check and passes it. */
async function finish(jobId: string) {
  for (const status of ["PRINTING", "FINISHING", "QUALITY_CHECK"])
    await send(production, "post", `/api/v1/admin/production/jobs/${jobId}/move`, { status }).expect(200);
  await send(production, "post", `/api/v1/admin/production/jobs/${jobId}/qc`, {
    result: "PASS",
    checklist: await allTicked(),
  }).expect(200);
}

describe("production & quality control (AD-PRD-01, AD-QC-01)", () => {
  it("starts jobs only for paid orders, with the artwork confirmed", async () => {
    await sales.agent.get("/api/v1/admin/production").expect(403);
    const paid = await order("PAID", [500]);
    const unpaid = await order("AWAITING_PAYMENT", [500]);
    const board = (await production.agent.get("/api/v1/admin/production").expect(200)).body;
    const ids = board.startable.map((s: { orderItemId: string }) => s.orderItemId);
    expect(ids).toContain(paid.items[0].id);
    expect(ids).not.toContain(unpaid.items[0].id);

    const blocked = await startJob(unpaid.items[0].id).expect(409);
    expect(blocked.body.code).toBe("PAYMENT_REQUIRED");
    // Without approved artwork the item is listed but can't start, whatever the request claims.
    const noFiles = await order("PAID", [500], undefined, false);
    const listed = (await production.agent.get("/api/v1/admin/production").expect(200)).body.startable.find(
      (x: { orderItemId: string }) => x.orderItemId === noFiles.items[0].id,
    );
    expect(listed.artwork.ready).toBe(false);
    const gate = await startJob(noFiles.items[0].id, { artworkChecked: true }).expect(409);
    expect(gate.body.code).toBe("ARTWORK_NOT_APPROVED");
    const job = await startJob(paid.items[0].id, { artworkNote: "Checked on email", station: "Press 1" }).expect(201);
    expect(job.body).toMatchObject({ status: "QUEUED", station: "Press 1", onCredit: false, quantity: 500 });
    expect(job.body.number).toMatch(/^J-\d{4}$/);
    expect(job.body.spec).toContain("Premium Matte 350 GSM");
    await startJob(paid.items[0].id).expect(409);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: paid.id } })).status).toBe("IN_PRODUCTION");
  });

  it("lets an unpaid order start when the customer's company has credit terms", async () => {
    const unpaid = await order("AWAITING_PAYMENT", [250]);
    const company = await prisma.company.create({
      data: { name: `Credit Co ${Date.now()}`, creditEnabled: true, creditTermsDays: 30 },
    });
    await prisma.companyMember.create({ data: { companyId: company.id, userId: unpaid.userId } });
    const job = await startJob(unpaid.items[0].id).expect(201);
    expect(job.body.onCredit).toBe(true);
  });

  it("moves a job through the stages; only quality control can pass it", async () => {
    const o = await order("PAID", [100, 200]);
    const [a, b] = await Promise.all(o.items.map(async (i) => (await startJob(i.id).expect(201)).body));
    const move = (id: string, status: string) =>
      send(production, "post", `/api/v1/admin/production/jobs/${id}/move`, { status });
    await move(a.id, "FINISHING").expect(409); // can't skip printing
    await move(a.id, "PRINTING").expect(200);
    await move(a.id, "FINISHING").expect(200);
    await move(a.id, "DONE").expect(409);
    await move(a.id, "QUALITY_CHECK").expect(200);
    await move(a.id, "DONE").expect(409);
    const queue = (await production.agent.get("/api/v1/admin/production/qc").expect(200)).body;
    expect(queue.jobs.map((j: { id: string }) => j.id)).toContain(a.id);

    const ticks = await allTicked();
    const qc = (body: object) => send(production, "post", `/api/v1/admin/production/jobs/${a.id}/qc`, body);
    await send(sales, "post", `/api/v1/admin/production/jobs/${a.id}/qc`, { result: "PASS", checklist: ticks }).expect(
      403,
    );
    await qc({ result: "PASS", checklist: { ...ticks, print: false } }).expect(400);
    await qc({ result: "FAIL", checklist: ticks }).expect(400); // a note is needed
    const failed = await qc({
      result: "FAIL",
      checklist: { ...ticks, print: false },
      notes: "Ink smudge on 20 cards",
    }).expect(200);
    expect(failed.body).toMatchObject({ status: "PRINTING", qcFailCount: 1, qcNotes: "Ink smudge on 20 cards" });

    await move(a.id, "FINISHING").expect(200);
    await move(a.id, "QUALITY_CHECK").expect(200);
    const passed = await qc({ result: "PASS", checklist: ticks }).expect(200);
    expect(passed.body.status).toBe("DONE");
    // The second item isn't done yet, so the order stays in production.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("IN_PRODUCTION");
    await finish(b.id);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("READY_TO_DISPATCH");
    const kinds = (await prisma.orderEvent.findMany({ where: { orderId: o.id } })).map((e) => e.kind);
    expect(kinds).toEqual(
      expect.arrayContaining(["production.started", "qc.failed", "qc.passed", "order.ready_to_dispatch"]),
    );
  });

  it("pauses production while the order is on hold", async () => {
    const o = await order("PAID", [100]);
    const job = (await startJob(o.items[0].id).expect(201)).body;
    await prisma.order.update({ where: { id: o.id }, data: { onHold: true } });
    const res = await send(production, "post", `/api/v1/admin/production/jobs/${job.id}/move`, {
      status: "PRINTING",
    }).expect(409);
    expect(res.body.code).toBe("ORDER_ON_HOLD");
  });
});

describe("shipments (AD-SHP-01/02)", () => {
  it("ships an order in parts and moves it to dispatched and delivered", async () => {
    const o = await order("PAID", [1000, 300]);
    const a = o.items.find((i) => i.quantity === 1000)!;
    const b = o.items.find((i) => i.quantity === 300)!;
    const jobA = (await startJob(a.id).expect(201)).body;
    const jobB = (await startJob(b.id).expect(201)).body;
    await finish(jobA.id);

    const ready = (await production.agent.get("/api/v1/admin/shipments/ready").expect(200)).body;
    const row = ready.find((r: { id: string }) => r.id === o.id);
    const available = Object.fromEntries(
      row.items.map((i: { orderItemId: string; available: number }) => [i.orderItemId, i.available]),
    );
    expect(available).toEqual({ [a.id]: 1000, [b.id]: 0 });

    const create = (items: object[], extra: object = {}) =>
      send(production, "post", "/api/v1/admin/shipments", { orderId: o.id, items, ...extra });
    await create([{ orderItemId: b.id, quantity: 300 }]).expect(422); // not through QC yet
    await create([{ orderItemId: a.id, quantity: 1001 }]).expect(422);
    const first = (await create([{ orderItemId: a.id, quantity: 600 }]).expect(201)).body;
    expect(first).toMatchObject({ status: "PACKED" });
    expect(first.number).toMatch(/^SH-\d{4}$/);
    await create([{ orderItemId: a.id, quantity: 401 }]).expect(422); // only 400 left

    const noAwb = await send(production, "post", `/api/v1/admin/shipments/${first.id}/dispatch`).expect(400);
    expect(noAwb.body.code).toBe("AWB_REQUIRED");
    await send(production, "patch", `/api/v1/admin/shipments/${first.id}`, {
      carrier: "Test Courier",
      awb: "TEST123456",
    }).expect(200);
    await send(production, "post", `/api/v1/admin/shipments/${first.id}/dispatch`).expect(200);
    await send(production, "delete", `/api/v1/admin/shipments/${first.id}`).expect(409);
    // Part of the order is still to ship, so the order isn't "dispatched" yet.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("IN_PRODUCTION");

    await finish(jobB.id);
    const second = (
      await create(
        [
          { orderItemId: a.id, quantity: 400 },
          { orderItemId: b.id, quantity: 300 },
        ],
        { carrier: "Test Courier", awb: "TEST654321" },
      ).expect(201)
    ).body;
    await send(production, "post", `/api/v1/admin/shipments/${second.id}/dispatch`).expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("DISPATCHED");
    await send(production, "post", `/api/v1/admin/shipments/${first.id}/deliver`).expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("DISPATCHED");
    await send(production, "post", `/api/v1/admin/shipments/${second.id}/deliver`).expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("DELIVERED");

    const list = (await production.agent.get("/api/v1/admin/shipments").expect(200)).body;
    expect(list.carriers).toContain("Test Courier");
    expect(list.shipments.filter((s: { order: { id: string } }) => s.order.id === o.id)).toHaveLength(2);
  });

  it("removes a packed shipment so its items can be packed again", async () => {
    const o = await order("PAID", [50]);
    const job = (await startJob(o.items[0].id).expect(201)).body;
    await finish(job.id);
    const body = { orderId: o.id, items: [{ orderItemId: o.items[0].id, quantity: 50 }] };
    const s = (await send(production, "post", "/api/v1/admin/shipments", body).expect(201)).body;
    await send(production, "post", "/api/v1/admin/shipments", body).expect(422);
    await send(production, "delete", `/api/v1/admin/shipments/${s.id}`).expect(200);
    await send(production, "post", "/api/v1/admin/shipments", body).expect(201);
  });

  it("records courier progress, needs a note for problems, and lets a returned parcel be packed again", async () => {
    const o = await order("PAID", [50]);
    await finish((await startJob(o.items[0].id).expect(201)).body.id);
    const body = {
      orderId: o.id,
      carrier: "Test Courier",
      awb: "TEST-1",
      items: [{ orderItemId: o.items[0].id, quantity: 50 }],
    };
    const s = (await send(production, "post", "/api/v1/admin/shipments", body).expect(201)).body;
    const progress = (status: string, note?: string) =>
      send(production, "post", `/api/v1/admin/shipments/${s.id}/progress`, { status, ...(note ? { note } : {}) });
    await progress("IN_TRANSIT").expect(409);
    await send(production, "post", `/api/v1/admin/shipments/${s.id}/dispatch`).expect(200);
    await progress("IN_TRANSIT").expect(200);
    await progress("EXCEPTION").expect(400);
    const problem = await progress("EXCEPTION", "Address not found").expect(200);
    expect(problem.body.events[0]).toMatchObject({ status: "EXCEPTION", note: "Address not found" });
    await progress("RETURNED", "Sent back by the courier").expect(200);
    await progress("DELIVERED").expect(409);
    const again = await send(production, "post", "/api/v1/admin/shipments", { ...body, awb: "TEST-2" }).expect(201);
    await send(production, "post", `/api/v1/admin/shipments/${again.body.id}/dispatch`).expect(200);
    await send(production, "post", `/api/v1/admin/shipments/${again.body.id}/deliver`).expect(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe("DELIVERED");
  });

  it("adds the product's own quality checks to the standard list", async () => {
    const o = await order("PAID", [10]);
    const id = o.items[0].productId!;
    await prisma.product.update({ where: { id }, data: { qcChecklist: ["Corners are square"] } });
    try {
      const job = (await startJob(o.items[0].id).expect(201)).body;
      expect(job.checks.at(-1)).toEqual({ key: "Corners are square", label: "Corners are square" });
      for (const status of ["PRINTING", "FINISHING", "QUALITY_CHECK"])
        await send(production, "post", `/api/v1/admin/production/jobs/${job.id}/move`, { status }).expect(200);
      const url = `/api/v1/admin/production/jobs/${job.id}/qc`;
      const standard = await allTicked();
      await send(production, "post", url, { result: "PASS", checklist: standard }).expect(400);
      await send(production, "post", url, {
        result: "PASS",
        checklist: { ...standard, "Corners are square": true },
      }).expect(200);
    } finally {
      await prisma.product.update({ where: { id }, data: { qcChecklist: [] } });
    }
  });
});
