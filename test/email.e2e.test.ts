import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EmailService } from "../src/email/email.service";
import { EMAIL_TEMPLATES, applyWording, defaultWording, placeholders } from "../src/email/registry";
import { MESSAGE } from "../src/email/templates";
import * as T from "../src/email/templates";
import { createApp } from "../src/setup";

let app: INestApplication;
let http: ReturnType<INestApplication["getHttpServer"]>;
let email: EmailService;

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = app.getHttpServer();
  email = app.get(EmailService);
});

afterAll(async () => {
  await app.close();
});

const since = (n: number) => email.outbox.slice(n);

describe("email (D-07)", () => {
  it("reports the provider on /health and is ready with a domain", async () => {
    const res = await request(http).get("/api/v1/health").expect(200);
    expect(res.body.email).toBe("console");
    const status = await email.status();
    expect(status).toMatchObject({
      ready: true,
      domain: "example.test",
      senders: {
        noreply: "Order My Print <noreply@example.test>",
        support: "Order My Print Support <support@example.test>",
        sales: "Order My Print Sales <sales@example.test>",
      },
      inboxes: { support: "support@example.test", sales: "sales@example.test" },
    });
  });

  it("emails contact-form messages to support and thanks the customer", async () => {
    const n = email.outbox.length;
    const message = "Can you print 500 brochures on 300 gsm by Friday?";
    await request(http)
      .post("/api/v1/contact")
      .send({ name: "Asha <b>Patel</b>", phone: "9876543210", email: "asha@example.com", topic: "pricing", message })
      .expect(202);
    const [alert, thanks] = since(n);
    expect(alert).toMatchObject({
      tag: "contact_alert",
      from: "noreply",
      to: "support@example.test",
      replyTo: "asha@example.com",
    });
    expect(alert.text).toContain("+919876543210");
    expect(alert.html).not.toContain("<b>Patel</b>");
    expect(alert.html).toContain("&lt;b&gt;Patel&lt;/b&gt;");
    expect(thanks).toMatchObject({
      tag: "contact_received",
      from: "support",
      to: "asha@example.com",
      replyTo: "support@example.test",
    });
  });

  it("drops bot submissions quietly and rejects bad input", async () => {
    const n = email.outbox.length;
    const ok = { name: "Bot", phone: "9876543210", topic: "other", message: "Buy cheap followers now!!" };
    await request(http)
      .post("/api/v1/contact")
      .send({ ...ok, website: "http://spam.example" })
      .expect(202);
    expect(since(n)).toHaveLength(0);
    await request(http)
      .post("/api/v1/contact")
      .send({ ...ok, phone: "12345" })
      .expect(400);
    await request(http)
      .post("/api/v1/contact")
      .send({ ...ok, message: "hi" })
      .expect(400);
    // No email given: only the support inbox hears about it.
    await request(http)
      .post("/api/v1/contact")
      .send({ ...ok, name: "Ravi" })
      .expect(202);
    expect(since(n).map((m) => m.tag)).toEqual(["contact_alert"]);
  });

  it("emails quotation requests to sales and confirms to the customer", async () => {
    const n = email.outbox.length;
    const res = await request(http)
      .post("/api/v1/quotes/requests")
      .send({
        contact: { name: "Meera Shah", phone: "9876501234", email: "meera@example.com" },
        companyName: "Shah Traders",
        items: [{ productSlug: "other", quantity: 250, notes: "Gift boxes" }],
      })
      .expect(201);
    const mails = since(n);
    const alert = mails.find((m) => m.tag === "quote_request_alert")!;
    const received = mails.find((m) => m.tag === "quote_request_received")!;
    expect(alert).toMatchObject({ to: "sales@example.test", replyTo: "meera@example.com" });
    expect(alert.subject).toContain(res.body.number);
    expect(received).toMatchObject({ from: "sales", to: "meera@example.com", replyTo: "sales@example.test" });
    expect(received.html).toContain("Gift boxes");
  });

  it("renders every template with a subject, HTML and plain text", () => {
    const at = new Date("2026-12-12T10:00:00Z");
    const lines = [{ description: "Visiting Cards · 350 gsm", quantity: 1000, amount: "1180.00" }];
    const totals = { subtotal: "1000.00", tax: "180.00", total: "1180.00" };
    const all = [
      T.staffInvite({
        name: "A B",
        inviterName: "Owner",
        roleName: "Sales",
        url: "https://x.test/a#token=1",
        expiresAt: at.toISOString(),
      }),
      T.staffPasswordReset({ name: "A", ownerName: "O", url: "https://x.test/a", expiresAt: at.toISOString() }),
      T.staffPasswordChanged({ name: "A", at, how: "changed" }),
      T.quoteRequestReceived({ name: "A", number: "Q-1", lines }),
      T.quoteRequestAlert({ number: "Q-1", contact: { name: "A", phone: "+91" }, lines }),
      T.quoteSent({ name: "A", number: "Q-1", revision: 2, lines, totals, validUntil: at }),
      T.orderConfirmed({ name: "A", orderNumber: "OMP-1", lines, totals }),
      T.orderDispatched({ name: "A", orderNumber: "OMP-1", shipmentNumber: "S-1", carrier: "Delhivery", awb: "123" }),
      T.contactReceived({ name: "A", topic: "order", message: "Hello there team" }),
      T.contactAlert({ name: "A", phone: "+91", topic: "order", message: "Hello there team" }),
      T.testEmail({ name: "A", sender: "noreply@x.test", at }),
    ];
    for (const m of all) {
      expect(m.subject.length).toBeGreaterThan(5);
      expect(m.html).toMatch(/^<!DOCTYPE html>/);
      expect(m.html).toContain("/images/logo-compact.png");
      expect(m.text.length).toBeGreaterThan(20);
    }
    expect(new Set(all.map((m) => m.tag)).size).toBe(all.length);
    expect(all[5].html).toContain("₹1,180.00");
    // Only http(s) links are used.
    expect(
      T.staffInvite({
        name: "A",
        inviterName: "O",
        roleName: "R",
        url: "javascript:alert(1)",
        expiresAt: at.toISOString(),
      }).html,
    ).not.toContain("javascript:");
  });

  it("renders every editable email with its placeholders and no leftover markers", () => {
    for (const t of EMAIL_TEMPLATES.filter((x) => x.sample)) {
      const sample = t.sample!();
      expect(sample.tag).toBe(t.tag);
      const wording = defaultWording(sample);
      expect(wording.message.length).toBeGreaterThan(10);
      const known = Object.keys(sample.vars ?? {});
      expect(placeholders(`${wording.subject} ${wording.message}`).filter((p) => !known.includes(p))).toEqual([]);
      const sent = applyWording(sample, null);
      for (const mark of [...MESSAGE.html, ...MESSAGE.text]) {
        expect(sent.html).not.toContain(mark);
        expect(sent.text).not.toContain(mark);
      }
    }
    expect(new Set(EMAIL_TEMPLATES.map((t) => t.tag)).size).toBe(EMAIL_TEMPLATES.length);
  });
});
