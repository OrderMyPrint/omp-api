import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import request from "supertest";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmailService } from "../src/email/email.service";
import { createApp } from "../src/setup";
import { pathOf, signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const prisma = new PrismaClient();
let prepress: Signed;
let owner: Signed;
let sales: Signed;
let editor: Signed;
let seq = 0;

const send = (s: Signed, method: "post" | "patch" | "delete" | "put", url: string, body: object = {}) =>
  s.agent[method](url).set("x-csrf-token", s.csrf).send(body);
const outbox = () => app.get(EmailService).outbox;

/** A real PNG header with the given pixel size and one line of data. */
function png(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(Buffer.alloc(16))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function paidOrder(status: "PAID" | "AWAITING_PAYMENT" = "PAID") {
  seq += 1;
  const product = await prisma.product.findUniqueOrThrow({
    where: { slug: "visiting-cards" },
    include: { pricingVersions: { where: { status: "PUBLISHED" } }, artworkSlots: { orderBy: { sort: "asc" } } },
  });
  const address = { name: "Art Buyer", line1: "1 Test Road", city: "Ahmedabad", state: "Gujarat", pincode: "380001" };
  const user = await prisma.user.create({
    data: { kind: "CUSTOMER", name: "Art Buyer", phoneE164: `+9198764${String(10000 + seq).slice(-5)}` },
  });
  const order = await prisma.order.create({
    data: {
      orderNumber: `OMP-ART-${Date.now()}-${seq}`,
      userId: user.id,
      status,
      idempotencyKey: `art-${Date.now()}-${seq}`,
      contact: { name: "Art Buyer", phone: "+919876400000", email: "art.buyer@example.com" },
      billingAddress: address,
      shippingAddress: address,
      placeOfSupplyState: "Gujarat",
      subtotal: 100,
      taxTotal: 18,
      grandTotal: 118,
      paidAt: status === "PAID" ? new Date() : null,
      items: {
        create: {
          productId: product.id,
          productName: product.name,
          specSnapshot: { options: [] },
          priceSnapshot: {},
          pricingVersionId: product.pricingVersions[0].id,
          quantity: 100,
          unitPrice: 1,
          lineSubtotal: 100,
          gstRate: 18,
          taxAmount: 18,
          lineTotal: 118,
        },
      },
    },
    include: { items: true },
  });
  return { order, item: order.items[0], slots: product.artworkSlots.map((s) => s.key) };
}

const putFile = (upload: { url: string; headers: Record<string, string> }, body: Buffer) =>
  request(http).put(pathOf(upload.url)).set(upload.headers).send(body);

async function staffUpload(orderItemId: string, slotKey: string, fileName: string, body: Buffer) {
  const started = await send(prepress, "post", "/api/v1/admin/artwork/uploads", {
    orderItemId,
    slotKey,
    fileName,
    sizeBytes: body.length,
  }).expect(201);
  await putFile(started.body.upload, body).expect(200);
  return (await send(prepress, "post", `/api/v1/admin/artwork/uploads/${started.body.id}/complete`).expect(200)).body;
}

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  prepress = await signedInStaff(http, prisma, "pre-press", "prepress-art");
  owner = await signedInStaff(http, prisma, "owner", "owner-art");
  sales = await signedInStaff(http, prisma, "sales", "sales-art");
  editor = await signedInStaff(http, prisma, "content-editor", "editor-art");
});
afterAll(async () => {
  await app?.close();
  await prisma.$disconnect();
});

describe("artwork review", () => {
  it("checks what a file really is before it reaches the queue", async () => {
    const { item, slots } = await paidOrder();
    await sales.agent.get("/api/v1/admin/artwork").expect(403);
    const bad = await send(prepress, "post", "/api/v1/admin/artwork/uploads", {
      orderItemId: item.id,
      slotKey: slots[0],
      fileName: "setup.exe",
      sizeBytes: 10,
    }).expect(422);
    expect(bad.body.code).toBe("FILE_TYPE_NOT_ACCEPTED");

    const fake = await staffUpload(item.id, slots[0], "front.png", Buffer.from("this is not an image at all"));
    expect(fake).toMatchObject({ status: "CHECK_FAILED", version: null, hasFile: false });
    expect(fake.checks.failure).toBeTruthy();

    const small = await staffUpload(item.id, slots[0], "front.png", png(200, 130));
    expect(small).toMatchObject({ status: "IN_REVIEW", version: 1, detectedType: "png", scanStatus: "NOT_SCANNED" });
    expect(small.checks.warnings.map((w: { code: string }) => w.code)).toContain("LOW_RESOLUTION");

    const queue = (await prepress.agent.get("/api/v1/admin/artwork?filter=warnings").expect(200)).body;
    expect(queue.items.map((i: { id: string }) => i.id)).toContain(small.id);
    const missing = (await prepress.agent.get("/api/v1/admin/artwork/missing").expect(200)).body;
    expect(missing.find((m: { orderItemId: string }) => m.orderItemId === item.id).slots).toHaveLength(
      slots.length - 1,
    );
  });

  it("asks for a change, takes the customer's new file through the private link, then approves and starts the job", async () => {
    const { order, item, slots } = await paidOrder();
    const v1 = await staffUpload(item.id, slots[0], "front.png", png(200, 130));
    await send(prepress, "post", `/api/v1/admin/artwork/${v1.id}/review`, { decision: "REVISION" }).expect(400);
    const asked = await send(prepress, "post", `/api/v1/admin/artwork/${v1.id}/review`, {
      decision: "REVISION",
      reasonCodes: ["LOW_RESOLUTION"],
      message: "Please send a 300 dpi file",
    }).expect(200);
    expect(asked.body).toMatchObject({ status: "REVISION_REQUESTED", emailed: true });
    const email = outbox()
      .filter((m) => m.tag === "artwork_revision")
      .at(-1)!;
    expect(email.to).toBe("art.buyer@example.com");
    const token = /\/artwork\/([A-Za-z0-9_-]{43})/.exec(email.text)![1];

    const page = (await request(http).get(`/api/v1/artwork/links/${token}`).expect(200)).body;
    expect(page.orderNumber).toBe(order.orderNumber);
    expect(JSON.stringify(page)).not.toMatch(/380001|9876400000|prepress/i);
    const slot = page.items[0].slots.find((s: { key: string }) => s.key === slots[0]);
    expect(slot).toMatchObject({ canUpload: true, reasons: ["Low resolution"], message: "Please send a 300 dpi file" });

    // The link only opens its own order.
    const other = await paidOrder();
    const file = png(2200, 1400);
    const input = { slotKey: slots[0], fileName: "front v2.png", sizeBytes: file.length };
    await request(http)
      .post(`/api/v1/artwork/links/${token}/uploads`)
      .send({ ...input, orderItemId: other.item.id })
      .expect(404);
    const started = await request(http)
      .post(`/api/v1/artwork/links/${token}/uploads`)
      .send({ ...input, orderItemId: item.id })
      .expect(201);
    await putFile(started.body.upload, file).expect(200);
    const done = await request(http)
      .post(`/api/v1/artwork/links/${token}/uploads/${started.body.id}/complete`)
      .expect(200);
    expect(done.body).toMatchObject({ status: "IN_REVIEW", version: 2 });
    expect(outbox().some((m) => m.tag === "artwork_review_alert" && m.to === prepress.email)).toBe(true);

    for (const key of slots.slice(1))
      await send(prepress, "post", `/api/v1/admin/artwork/items/${item.id}/slots/${key}/waive`, {
        reason: "Single-sided print",
      }).expect(200);

    const v2 = (await prepress.agent.get(`/api/v1/admin/artwork/${started.body.id}`).expect(200)).body;
    expect(v2.job.possible).toBe(true);
    expect(v2.history).toHaveLength(2);
    const approved = await send(owner, "post", `/api/v1/admin/artwork/${v2.id}/review`, {
      decision: "APPROVE",
      startJob: { dueOn: "2027-01-20" },
    }).expect(200);
    expect(approved.body.status).toBe("APPROVED");
    expect(approved.body.created.number).toMatch(/^J-\d{4}$/);
    expect(approved.body.jobProblem).toBeNull();
    expect(outbox().some((m) => m.tag === "artwork_approved")).toBe(true);
    await send(prepress, "post", `/api/v1/admin/artwork/${v2.id}/review`, { decision: "APPROVE" }).expect(409);

    // In production the files are locked for everyone.
    await request(http)
      .post(`/api/v1/artwork/links/${token}/uploads`)
      .send({ ...input, orderItemId: item.id })
      .expect(409);
    await send(prepress, "post", "/api/v1/admin/artwork/uploads", { ...input, orderItemId: item.id }).expect(409);

    // Approving once more than one person: links can be stopped.
    await send(prepress, "delete", `/api/v1/admin/artwork/orders/${order.id}/link`).expect(200);
    await request(http).get(`/api/v1/artwork/links/${token}`).expect(404);
  });

  it("keeps the approval when the job can't start, and only lets production staff start jobs", async () => {
    const { item, slots } = await paidOrder("AWAITING_PAYMENT");
    for (const key of slots.slice(1))
      await send(prepress, "post", `/api/v1/admin/artwork/items/${item.id}/slots/${key}/waive`, {
        reason: "Single-sided print",
      }).expect(200);
    const v = await staffUpload(item.id, slots[0], "front.png", png(2200, 1400));
    const res = await send(owner, "post", `/api/v1/admin/artwork/${v.id}/review`, {
      decision: "APPROVE",
      startJob: {},
      notify: false,
    }).expect(200);
    expect(res.body).toMatchObject({ status: "APPROVED", created: null, emailed: false });
    expect(res.body.jobProblem).toContain("paid");

    const paid = await paidOrder();
    const w = await staffUpload(paid.item.id, paid.slots[0], "front.png", png(2200, 1400));
    await send(prepress, "post", `/api/v1/admin/artwork/${w.id}/review`, {
      decision: "APPROVE",
      startJob: {},
    }).expect(403);
  });

  it("opens CDR only after a manual check, cleans SVG, and signs downloads", async () => {
    const { item, slots } = await paidOrder();
    const riff = Buffer.alloc(64);
    riff.write("RIFF", 0);
    riff.write("CDRX", 8);
    const cdr = await staffUpload(item.id, slots[0], "card.cdr", riff);
    expect(cdr.detectedType).toBe("cdr");
    const blocked = await send(prepress, "post", `/api/v1/admin/artwork/${cdr.id}/review`, {
      decision: "APPROVE",
    }).expect(400);
    expect(blocked.body.code).toBe("OPEN_IN_CORELDRAW");
    await send(prepress, "post", `/api/v1/admin/artwork/${cdr.id}/review`, {
      decision: "APPROVE",
      openedInEditor: true,
    }).expect(200);

    const svg = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="91mm" height="61mm" viewBox="0 0 91 61"><script>alert(1)</script><rect width="9" height="9" onclick="x()"/></svg>',
    );
    const v = await staffUpload(item.id, slots[1], "back.svg", svg);
    expect(v.status).toBe("IN_REVIEW");
    await send(prepress, "post", `/api/v1/admin/artwork/${v.id}/file`, { mode: "preview" }).expect(422);
    const { url } = (
      await send(prepress, "post", `/api/v1/admin/artwork/${v.id}/file`, { mode: "download" }).expect(200)
    ).body;
    const file = await request(http).get(pathOf(url)).buffer(true).expect(200);
    expect(file.headers["content-disposition"]).toContain("attachment");
    const text = file.text ?? (file.body as Buffer).toString("utf8");
    expect(text).toContain("<rect");
    expect(text).not.toMatch(/script|onclick/);
    await request(http)
      .get(pathOf(url.replace(/sig=[^&]+/, "sig=wrong")))
      .expect(403);
    expect(await prisma.auditLog.count({ where: { action: "artwork.downloaded", targetId: v.id } })).toBe(1);
  });
});

describe("website image uploads", () => {
  it("adds a checked image, refuses other files, and protects images a product uses", async () => {
    const upload = async (fileName: string, body: Buffer) => {
      const started = await send(editor, "post", "/api/v1/admin/content/media/uploads", {
        fileName,
        sizeBytes: body.length,
      }).expect(201);
      await putFile(started.body.upload, body).expect(200);
      return send(editor, "post", "/api/v1/admin/content/media/uploads/complete", {
        key: started.body.key,
        fileName,
        alt: "Example",
      });
    };
    await send(editor, "post", "/api/v1/admin/content/media/uploads", {
      fileName: "logo.svg",
      sizeBytes: 100,
    }).expect(422);
    expect((await upload("fake.png", Buffer.from("<html></html>"))).status).toBe(422);
    const image = await upload("hero.png", png(1200, 800));
    expect(image.status).toBe(201);
    expect(image.body).toMatchObject({ width: 1200, height: 800, mimeType: "image/png" });
    await request(http).get(pathOf(image.body.url)).expect(200);

    const product = await prisma.product.findUniqueOrThrow({ where: { slug: "visiting-cards" } });
    await send(editor, "patch", `/api/v1/admin/catalogue/products/${product.id}`, {
      imageUrl: image.body.url,
    }).expect(200);
    const used = await send(editor, "delete", `/api/v1/admin/content/media/${image.body.id}`).expect(409);
    expect(used.body.detail).toContain(product.name);
    await send(editor, "patch", `/api/v1/admin/catalogue/products/${product.id}`, {
      imageUrl: product.imageUrl,
    }).expect(200);
    await send(editor, "delete", `/api/v1/admin/content/media/${image.body.id}`).expect(200);
    await request(http).get(pathOf(image.body.url)).expect(404);
  });
});
