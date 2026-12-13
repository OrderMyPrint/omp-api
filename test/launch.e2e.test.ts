import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sha256 } from "../src/auth/crypto";
import { isLive } from "../src/launch/launch.service";
import { createApp } from "../src/setup";
import { nextCode, signedInStaff, type Signed } from "./helpers";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
const prisma = new PrismaClient();
let owner: Signed;
let sales: Signed;

const send = (s: Signed, method: "post" | "put", url: string, body: object = {}) =>
  s.agent[method](url).set("x-csrf-token", s.csrf).send(body);

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  await prisma.businessSettings.deleteMany({ where: { id: "launch" } });
  owner = await signedInStaff(http, prisma, "owner", "launch-owner");
  sales = await signedInStaff(http, prisma, "sales", "launch-sales");
});

afterAll(async () => {
  await prisma.businessSettings.deleteMany({ where: { id: "launch" } });
  await app.close();
  await prisma.$disconnect();
});

describe("coming-soon mode", () => {
  it("decides live from the switch, the time and auto-live", () => {
    const at = "2027-01-15T00:00:00+05:30";
    const before = Date.parse(at) - 1;
    const after = Date.parse(at) + 1;
    expect(isLive({ comingSoon: true, launchAt: at, autoLive: true }, before)).toBe(false);
    expect(isLive({ comingSoon: true, launchAt: at, autoLive: true }, after)).toBe(true);
    expect(isLive({ comingSoon: true, launchAt: at, autoLive: false }, after)).toBe(false);
    expect(isLive({ comingSoon: false, launchAt: at, autoLive: false }, before)).toBe(true);
  });

  it("starts in coming-soon mode until 15 January 2027 with no secrets in public", async () => {
    const res = await request(http).get("/api/v1/site/launch").expect(200);
    expect(res.body).toMatchObject({ comingSoon: true, autoLive: true, launchAt: "2027-01-15T00:00:00+05:30" });
    expect(res.body.live).toBe(Date.now() >= Date.parse("2027-01-15T00:00:00+05:30"));
    expect(JSON.stringify(res.body)).not.toContain('previewKey"');
    expect(res.headers["cache-control"]).toContain("max-age=10");
  });

  it("lets settings staff change it with a fresh code, and audits it", async () => {
    await request(http).get("/api/v1/admin/settings/launch").expect(401);
    await sales.agent.get("/api/v1/admin/settings/launch").expect(403);
    const view = (await owner.agent.get("/api/v1/admin/settings/launch").expect(200)).body;
    expect(view.previewKey).toMatch(/^[\w-]{20,}$/);
    const pub = (await request(http).get("/api/v1/site/launch").expect(200)).body;
    expect(pub.previewKeyHash).toBe(sha256(view.previewKey));

    const body = {
      comingSoon: true,
      launchAt: "2027-01-20T10:00:00+05:30",
      autoLive: false,
      headline: "Nearly there",
      message: "Opening soon.",
    };
    const needsCode = await send(owner, "put", "/api/v1/admin/settings/launch", body);
    expect(needsCode.status).toBe(403);
    expect(needsCode.body.code).toBe("STEP_UP_REQUIRED");
    await send(owner, "post", "/api/v1/admin/auth/step-up", { code: nextCode(owner.secret) }).expect(200);
    await send(owner, "put", "/api/v1/admin/settings/launch", { ...body, launchAt: "soon" }).expect(400);
    const saved = (await send(owner, "put", "/api/v1/admin/settings/launch", body).expect(200)).body;
    expect(saved).toMatchObject({ ...body, live: false, previewKey: view.previewKey });
    expect((await request(http).get("/api/v1/site/launch")).body).toMatchObject({
      headline: "Nearly there",
      live: false,
    });

    // "Go live now"
    await send(owner, "put", "/api/v1/admin/settings/launch", { ...body, comingSoon: false }).expect(200);
    expect((await request(http).get("/api/v1/site/launch")).body.live).toBe(true);
    const audit = await prisma.auditLog.findFirst({
      where: { action: "site.launch.update", actorId: owner.userId },
      orderBy: { at: "desc" },
    });
    expect(JSON.stringify(audit)).not.toContain(view.previewKey);

    const rotated = (await send(owner, "post", "/api/v1/admin/settings/launch/preview-key").expect(200)).body;
    expect(rotated.previewKey).not.toBe(view.previewKey);
  });
});
