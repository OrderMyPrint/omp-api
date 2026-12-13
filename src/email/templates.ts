/**
 * Email templates (D-07). Each returns a subject, an HTML body built from tables with inline styles
 * (what email apps render reliably) and a plain-text body. Colours, type and the CMYK stripe follow
 * the storefront's tokens. Every value from a person or the database is escaped.
 */
export type RenderedEmail = { tag: string; subject: string; html: string; text: string };

const C = {
  canvas: "#f3f2ee",
  surface: "#ffffff",
  subtle: "#fafaf7",
  border: "#e8e6e0",
  navy: "#102848",
  body: "#2e2d2a",
  muted: "#5f5c55",
  link: "#0e7ca6",
  accentBg: "#fce8f2",
  infoBg: "#e8f6fc",
  warnBg: "#fff4dc",
  warnFg: "#8a5300",
  cyan: "#20a8d8",
  magenta: "#d01478",
  yellow: "#f8e008",
};
const HEAD = `Montserrat, 'Segoe UI', Arial, sans-serif`;
const BODY = `Inter, 'Segoe UI', Arial, sans-serif`;

export function esc(value: unknown) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only http(s) links reach a template; anything else becomes "#". */
function safeUrl(url: string) {
  return /^https?:\/\/[^\s"'<>]+$/i.test(url) ? url : "#";
}

/** The storefront's address: STOREFRONT_URL, else the first allowed browser origin. */
export function storefrontUrl() {
  const explicit = process.env.STOREFRONT_URL?.trim();
  const first = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .find(Boolean);
  return (explicit || first || "http://localhost:3000").replace(/\/+$/, "");
}

export function adminUrl() {
  return (process.env.ADMIN_APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
}

const inr = (amount: string | number) =>
  `₹${Number(amount).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const dateText = (iso: string | Date) =>
  new Date(iso).toLocaleDateString("en-IN", {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "Asia/Kolkata",
  });

const dateTimeText = (iso: string | Date) =>
  new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  });

// ----------------------------------------------------------------- building blocks

const h1 = (text: string) =>
  `<h1 style="margin:0 0 12px;font-family:${HEAD};font-size:22px;line-height:1.3;font-weight:700;color:${C.navy};">${esc(text)}</h1>`;

const p = (html: string, extra = "") =>
  `<p style="margin:0 0 14px;font-family:${BODY};font-size:15px;line-height:1.6;color:${C.body};${extra}">${html}</p>`;

const small = (html: string) =>
  `<p style="margin:0 0 10px;font-family:${BODY};font-size:13px;line-height:1.55;color:${C.muted};">${html}</p>`;

const button = (label: string, url: string) => `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 20px;">
  <tr><td align="center" bgcolor="${C.navy}" style="border-radius:8px;">
    <a href="${esc(safeUrl(url))}" target="_blank" style="display:inline-block;padding:13px 24px;font-family:${HEAD};font-size:15px;font-weight:600;line-height:1;color:#ffffff;text-decoration:none;border-radius:8px;">${esc(label)}</a>
  </td></tr>
</table>`;

const linkFallback = (url: string) => {
  const safe = safeUrl(url);
  return safe === "#"
    ? ""
    : small(
        `If the button doesn't work, copy this link into your browser:<br><a href="${esc(safe)}" style="color:${C.link};word-break:break-all;">${esc(safe)}</a>`,
      );
};

const note = (html: string, tone: "info" | "warn" | "accent" = "info") => {
  const bg = tone === "warn" ? C.warnBg : tone === "accent" ? C.accentBg : C.infoBg;
  const fg = tone === "warn" ? C.warnFg : C.body;
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 18px;">
  <tr><td style="background:${bg};border-radius:8px;padding:12px 14px;font-family:${BODY};font-size:14px;line-height:1.55;color:${fg};">${html}</td></tr>
</table>`;
};

/** Two-column label/value rows. */
const facts = (rows: [string, string | null | undefined][]) => {
  const shown = rows.filter(([, v]) => v !== null && v !== undefined && v !== "");
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 18px;border-top:1px solid ${C.border};">
  ${shown
    .map(
      ([k, v]) => `<tr>
    <td style="padding:9px 12px 9px 0;border-bottom:1px solid ${C.border};font-family:${BODY};font-size:13px;color:${C.muted};width:38%;vertical-align:top;">${esc(k)}</td>
    <td style="padding:9px 0;border-bottom:1px solid ${C.border};font-family:${BODY};font-size:14px;color:${C.body};vertical-align:top;white-space:pre-line;">${esc(v)}</td>
  </tr>`,
    )
    .join("")}
</table>`;
};

export type Line = { description: string; quantity: number | string; amount?: string | null; note?: string | null };
export type Totals = {
  subtotal?: string | null;
  discount?: string | null;
  shipping?: string | null;
  tax?: string | null;
  total: string;
};

const lineTable = (lines: Line[], totals?: Totals) => {
  const priced = lines.some((l) => l.amount);
  const row = (l: Line) => `<tr>
    <td style="padding:10px 8px 10px 0;border-bottom:1px solid ${C.border};font-family:${BODY};font-size:14px;line-height:1.45;color:${C.body};vertical-align:top;">${esc(l.description)}${
      l.note ? `<br><span style="font-size:12px;color:${C.muted};">${esc(l.note)}</span>` : ""
    }</td>
    <td align="right" style="padding:10px 8px;border-bottom:1px solid ${C.border};font-family:${BODY};font-size:14px;color:${C.body};vertical-align:top;white-space:nowrap;">${esc(Number(l.quantity).toLocaleString("en-IN"))}</td>
    ${priced ? `<td align="right" style="padding:10px 0 10px 8px;border-bottom:1px solid ${C.border};font-family:${BODY};font-size:14px;color:${C.body};vertical-align:top;white-space:nowrap;">${l.amount ? esc(inr(l.amount)) : ""}</td>` : ""}
  </tr>`;
  const total = (label: string, value: string | null | undefined, strong = false) =>
    value === null || value === undefined
      ? ""
      : `<tr>
    <td colspan="${priced ? 2 : 1}" align="right" style="padding:6px 8px 6px 0;font-family:${strong ? HEAD : BODY};font-size:${strong ? 15 : 13}px;font-weight:${strong ? 700 : 400};color:${strong ? C.navy : C.muted};">${esc(label)}</td>
    <td align="right" style="padding:6px 0 6px 8px;font-family:${strong ? HEAD : BODY};font-size:${strong ? 15 : 14}px;font-weight:${strong ? 700 : 400};color:${strong ? C.navy : C.body};white-space:nowrap;">${esc(inr(value))}</td>
  </tr>`;
  const th = (label: string, align = "left") =>
    `<th align="${align}" style="padding:0 8px 8px ${align === "left" ? 0 : 8}px;border-bottom:2px solid ${C.navy};font-family:${BODY};font-size:12px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:${C.muted};">${label}</th>`;
  return `
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:6px 0 18px;">
  <tr>${th("Item")}${th("Qty", "right")}${priced ? th("Amount", "right") : ""}</tr>
  ${lines.map(row).join("")}
  ${
    totals && priced
      ? total("Subtotal", totals.subtotal) +
        (totals.discount && Number(totals.discount) > 0 ? total("Discount", `-${totals.discount}`) : "") +
        (totals.shipping !== undefined && totals.shipping !== null ? total("Shipping", totals.shipping) : "") +
        total("GST", totals.tax) +
        total("Total", totals.total, true)
      : ""
  }
</table>`;
};

const linesText = (lines: Line[], totals?: Totals) =>
  [
    ...lines.map(
      (l) =>
        `- ${l.description} × ${l.quantity}${l.amount ? ` — ${inr(l.amount)}` : ""}${l.note ? ` (${l.note})` : ""}`,
    ),
    ...(totals ? ["", `Total: ${inr(totals.total)}${totals.tax ? ` (GST ${inr(totals.tax)})` : ""}`] : []),
  ].join("\n");

/** The shared frame: CMYK stripe, logo, content, footer saying why the email was sent. */
function layout(opts: { title: string; preheader: string; body: string; footer: string }) {
  const site = storefrontUrl();
  const stripe = [C.cyan, C.magenta, C.yellow, C.navy]
    .map(
      (c) => `<td width="25%" height="6" style="height:6px;line-height:6px;font-size:0;background:${c};">&nbsp;</td>`,
    )
    .join("");
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(opts.title)}</title>
</head>
<body style="margin:0;padding:0;background:${C.canvas};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.canvas};">${esc(opts.preheader)}&#8199;&#65279;&#847;&#8199;&#65279;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${C.canvas};">
  <tr><td align="center" style="padding:28px 12px;">
    <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:${C.surface};border:1px solid ${C.border};border-radius:12px;overflow:hidden;">
      <tr><td style="padding:0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${stripe}</tr></table></td></tr>
      <tr><td style="padding:26px 32px 6px;">
        <a href="${esc(site)}" target="_blank" style="text-decoration:none;"><img src="${esc(site)}/images/logo-compact.png" width="98" height="44" alt="Order My Print" style="display:block;border:0;width:98px;height:44px;"></a>
      </td></tr>
      <tr><td style="padding:16px 32px 18px;">${opts.body}</td></tr>
      <tr><td style="padding:18px 32px 22px;background:${C.subtle};border-top:1px solid ${C.border};font-family:${BODY};font-size:12px;line-height:1.6;color:${C.muted};">
        ${opts.footer}<br>
        <a href="${esc(site)}" target="_blank" style="color:${C.muted};text-decoration:underline;">Order My Print</a> · Printing, packaging and merchandise
      </td></tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

const textFrame = (lines: string[]) => [...lines, "", "—", "Order My Print", storefrontUrl()].join("\n");

const firstName = (name: string) => name.trim().split(/\s+/)[0] || "there";

// ----------------------------------------------------------------- staff (noreply@)

export function staffInvite(d: {
  name: string;
  inviterName: string;
  roleName: string;
  url: string;
  expiresAt: string;
}): RenderedEmail {
  const subject = "You're invited to the Order My Print admin";
  return {
    tag: "staff_invite",
    subject,
    html: layout({
      title: subject,
      preheader: `${d.inviterName} added you as ${d.roleName}. Set your password to get started.`,
      body:
        h1(`Welcome, ${firstName(d.name)}`) +
        p(`${esc(d.inviterName)} has invited you to the Order My Print admin as <strong>${esc(d.roleName)}</strong>.`) +
        p(
          "Choose a password, then set up an authenticator app (Google Authenticator, Microsoft Authenticator or similar). You'll need both to sign in.",
        ) +
        button("Choose your password", d.url) +
        note(
          `This link works once and expires on <strong>${esc(dateTimeText(d.expiresAt))}</strong>. Don't forward it.`,
          "warn",
        ) +
        linkFallback(d.url),
      footer:
        "You're getting this because someone at Order My Print invited this address to the admin. If you weren't expecting it, ignore this email.",
    }),
    text: textFrame([
      `Welcome, ${firstName(d.name)}`,
      "",
      `${d.inviterName} has invited you to the Order My Print admin as ${d.roleName}.`,
      "Choose a password, then set up an authenticator app. You'll need both to sign in.",
      "",
      `Choose your password: ${d.url}`,
      "",
      `This link works once and expires on ${dateTimeText(d.expiresAt)}. Don't forward it.`,
    ]),
  };
}

export function staffPasswordReset(d: {
  name: string;
  ownerName: string;
  url: string;
  expiresAt: string;
}): RenderedEmail {
  const subject = "Reset your Order My Print admin password";
  return {
    tag: "staff_password_reset",
    subject,
    html: layout({
      title: subject,
      preheader: `${d.ownerName} reset your admin password. Choose a new one.`,
      body:
        h1("Choose a new password") +
        p(
          `Hi ${esc(firstName(d.name))}, ${esc(d.ownerName)} reset your Order My Print admin password and signed you out everywhere.`,
        ) +
        p("Choose a new password, then set up your authenticator app again.") +
        button("Choose a new password", d.url) +
        note(`This link works once and expires on <strong>${esc(dateTimeText(d.expiresAt))}</strong>.`, "warn") +
        linkFallback(d.url),
      footer:
        "You're getting this because an Owner reset the password for this admin account. If you didn't ask for it, tell an Owner.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      `${d.ownerName} reset your Order My Print admin password and signed you out everywhere.`,
      "Choose a new password, then set up your authenticator app again.",
      "",
      `Choose a new password: ${d.url}`,
      "",
      `This link works once and expires on ${dateTimeText(d.expiresAt)}.`,
    ]),
  };
}

export function staffPasswordChanged(d: { name: string; at: Date; how: "changed" | "reset" }): RenderedEmail {
  const subject = "Your Order My Print admin password was changed";
  const what =
    d.how === "reset"
      ? "was reset with your authenticator code, and every session was signed out"
      : "was changed, and your other sessions were signed out";
  const signIn = `${adminUrl()}/sign-in`;
  return {
    tag: "staff_password_changed",
    subject,
    html: layout({
      title: subject,
      preheader: `Your admin password ${d.how === "reset" ? "was reset" : "was changed"} on ${dateTimeText(d.at)}.`,
      body:
        h1("Your password was changed") +
        p(`Hi ${esc(firstName(d.name))}, the password for your Order My Print admin account ${what}.`) +
        facts([["When", `${dateTimeText(d.at)} (IST)`]]) +
        note(
          "<strong>Wasn't you?</strong> Ask an Owner to reset your password from Staff &amp; roles straight away.",
          "accent",
        ) +
        button("Go to sign-in", signIn),
      footer: "We send this to the account's email whenever its password changes.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      `The password for your Order My Print admin account ${what}.`,
      `When: ${dateTimeText(d.at)} (IST)`,
      "",
      "Wasn't you? Ask an Owner to reset your password from Staff & roles straight away.",
    ]),
  };
}

// ----------------------------------------------------------------- quotations (sales@)

export function quoteRequestReceived(d: {
  name: string;
  number: string;
  lines: Line[];
  needBy?: string | null;
}): RenderedEmail {
  const subject = `We've received your quotation request ${d.number}`;
  return {
    tag: "quote_request_received",
    subject,
    html: layout({
      title: subject,
      preheader: `Reference ${d.number}. Our sales team will reply with prices.`,
      body:
        h1("Thanks — your request is in") +
        p(
          `Hi ${esc(firstName(d.name))}, we've received your quotation request. Our sales team will check the details and reply with prices.`,
        ) +
        facts([
          ["Reference", d.number],
          ["Needed by", d.needBy ? dateText(d.needBy) : null],
        ]) +
        lineTable(d.lines) +
        p("Have artwork, a sample or more details? Just reply to this email and keep the reference in the subject."),
      footer: "You're getting this because you asked for a quotation on the Order My Print website.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      "We've received your quotation request. Our sales team will check the details and reply with prices.",
      "",
      `Reference: ${d.number}`,
      ...(d.needBy ? [`Needed by: ${dateText(d.needBy)}`] : []),
      "",
      linesText(d.lines),
      "",
      "Have artwork or more details? Reply to this email and keep the reference in the subject.",
    ]),
  };
}

export function quoteRequestAlert(d: {
  number: string;
  contact: { name: string; phone: string; email?: string | null };
  companyName?: string | null;
  gstin?: string | null;
  lines: Line[];
  needBy?: string | null;
  notes?: string | null;
}): RenderedEmail {
  const subject = `New quotation request ${d.number} — ${d.contact.name}`;
  const url = `${adminUrl()}/quotations`;
  return {
    tag: "quote_request_alert",
    subject,
    html: layout({
      title: subject,
      preheader: `${d.contact.name}${d.companyName ? `, ${d.companyName}` : ""} · ${d.lines.length} item${d.lines.length === 1 ? "" : "s"}`,
      body:
        h1(`New quotation request ${d.number}`) +
        facts([
          ["Name", d.contact.name],
          ["Mobile", d.contact.phone],
          ["Email", d.contact.email || "Not given"],
          ["Company", d.companyName],
          ["GSTIN", d.gstin],
          ["Needed by", d.needBy ? dateText(d.needBy) : null],
        ]) +
        lineTable(d.lines) +
        (d.notes ? note(`<strong>Notes</strong><br>${esc(d.notes).replace(/\n/g, "<br>")}`) : "") +
        button("Open in admin", url) +
        small(
          d.contact.email
            ? "Reply to this email to answer the customer directly."
            : "No email given: call or WhatsApp the customer.",
        ),
      footer: "Sent to the sales inbox for every quotation request from the website.",
    }),
    text: textFrame([
      `New quotation request ${d.number}`,
      "",
      `Name: ${d.contact.name}`,
      `Mobile: ${d.contact.phone}`,
      `Email: ${d.contact.email || "Not given"}`,
      ...(d.companyName ? [`Company: ${d.companyName}`] : []),
      ...(d.gstin ? [`GSTIN: ${d.gstin}`] : []),
      ...(d.needBy ? [`Needed by: ${dateText(d.needBy)}`] : []),
      "",
      linesText(d.lines),
      ...(d.notes ? ["", `Notes: ${d.notes}`] : []),
      "",
      `Open in admin: ${url}`,
    ]),
  };
}

export function quoteSent(d: {
  name: string;
  number: string;
  revision: number;
  companyName?: string | null;
  lines: Line[];
  totals: Totals;
  validUntil: string | Date;
}): RenderedEmail {
  const subject = `Your quotation ${d.number}${d.revision > 1 ? ` (revision ${d.revision})` : ""} from Order My Print`;
  return {
    tag: "quote_sent",
    subject,
    html: layout({
      title: subject,
      preheader: `Total ${inr(d.totals.total)} including GST · valid until ${dateText(d.validUntil)}`,
      body:
        h1(d.revision > 1 ? "Your updated quotation" : "Your quotation") +
        p(
          `Hi ${esc(firstName(d.name))}, here are our prices for your request${d.companyName ? ` for <strong>${esc(d.companyName)}</strong>` : ""}.`,
        ) +
        facts([
          ["Quotation", d.revision > 1 ? `${d.number} · revision ${d.revision}` : d.number],
          ["Valid until", dateText(d.validUntil)],
        ]) +
        lineTable(d.lines, d.totals) +
        note(
          "To go ahead, or to change quantities or finishes, <strong>reply to this email</strong>. We'll confirm the order and send artwork and payment details.",
        ) +
        small("Prices include GST as shown. Delivery dates are confirmed once artwork is approved."),
      footer: `You're getting this because you asked Order My Print for a quotation (${esc(d.number)}).`,
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      `Here are our prices for your request${d.companyName ? ` for ${d.companyName}` : ""}.`,
      `Quotation: ${d.number}${d.revision > 1 ? ` (revision ${d.revision})` : ""}`,
      `Valid until: ${dateText(d.validUntil)}`,
      "",
      linesText(d.lines, d.totals),
      "",
      "To go ahead, or to change anything, reply to this email.",
    ]),
  };
}

// ----------------------------------------------------------------- orders (noreply@, replies to support@)

export function orderConfirmed(d: {
  name: string;
  orderNumber: string;
  lines: Line[];
  totals: Totals;
  shipTo?: string | null;
}): RenderedEmail {
  const subject = `Order ${d.orderNumber} confirmed — payment received`;
  const track = `${storefrontUrl()}/track`;
  return {
    tag: "order_confirmed",
    subject,
    html: layout({
      title: subject,
      preheader: `We've received ${inr(d.totals.total)}. Next: artwork check, then printing.`,
      body:
        h1("Thank you — your order is confirmed") +
        p(
          `Hi ${esc(firstName(d.name))}, we've received your payment for order <strong>${esc(d.orderNumber)}</strong>.`,
        ) +
        lineTable(d.lines, d.totals) +
        facts([["Delivering to", d.shipTo]]) +
        p(
          "<strong>What happens next:</strong> our pre-press team checks your artwork. If anything needs fixing we'll contact you before printing.",
        ) +
        button("Track your order", track) +
        small(
          `Use order number <strong>${esc(d.orderNumber)}</strong> and your mobile number. Questions? Reply to this email.`,
        ),
      footer: "You're getting this because you placed an order on the Order My Print website.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      `We've received your payment for order ${d.orderNumber}.`,
      "",
      linesText(d.lines, d.totals),
      ...(d.shipTo ? ["", `Delivering to: ${d.shipTo}`] : []),
      "",
      "What happens next: our pre-press team checks your artwork. If anything needs fixing we'll contact you before printing.",
      "",
      `Track your order: ${track} (order ${d.orderNumber} and your mobile number)`,
    ]),
  };
}

export function orderDispatched(d: {
  name: string;
  orderNumber: string;
  shipmentNumber: string;
  carrier: string;
  awb: string;
}): RenderedEmail {
  const subject = `Order ${d.orderNumber} is on its way`;
  const track = `${storefrontUrl()}/track`;
  return {
    tag: "order_dispatched",
    subject,
    html: layout({
      title: subject,
      preheader: `Sent with ${d.carrier}, tracking number ${d.awb}.`,
      body:
        h1("Your order is on its way") +
        p(`Hi ${esc(firstName(d.name))}, your prints have left our workshop.`) +
        facts([
          ["Order", d.orderNumber],
          ["Shipment", d.shipmentNumber],
          ["Courier", d.carrier],
          ["Tracking (AWB)", d.awb],
        ]) +
        button("Track your order", track) +
        small("Use the tracking number on the courier's website for live updates. Questions? Reply to this email."),
      footer: "You're getting this because you placed an order on the Order My Print website.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      "Your prints have left our workshop.",
      `Order: ${d.orderNumber}`,
      `Shipment: ${d.shipmentNumber}`,
      `Courier: ${d.carrier}`,
      `Tracking (AWB): ${d.awb}`,
      "",
      `Track your order: ${track}`,
    ]),
  };
}

// ----------------------------------------------------------------- contact form (support@)

export const CONTACT_TOPICS = {
  order: "An existing order",
  artwork: "Artwork & files",
  pricing: "Pricing & products",
  bulk: "Bulk & corporate",
  other: "Something else",
} as const;
export type ContactTopic = keyof typeof CONTACT_TOPICS;

export function contactReceived(d: { name: string; topic: ContactTopic; message: string }): RenderedEmail {
  const subject = "We've got your message";
  return {
    tag: "contact_received",
    subject,
    html: layout({
      title: subject,
      preheader: "Thanks for writing to Order My Print. We'll reply soon.",
      body:
        h1("Thanks — we've got your message") +
        p(
          `Hi ${esc(firstName(d.name))}, our support team will read it and reply to this email or call you on the number you gave.`,
        ) +
        facts([
          ["About", CONTACT_TOPICS[d.topic]],
          ["Your message", d.message],
        ]) +
        small("Need to add something? Reply to this email."),
      footer: "You're getting this because you sent a message from the Order My Print contact page.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      "Thanks — we've got your message. Our support team will reply to this email or call you on the number you gave.",
      "",
      `About: ${CONTACT_TOPICS[d.topic]}`,
      "Your message:",
      d.message,
    ]),
  };
}

export function contactAlert(d: {
  name: string;
  phone: string;
  email?: string | null;
  topic: ContactTopic;
  message: string;
}): RenderedEmail {
  const subject = `Website message: ${CONTACT_TOPICS[d.topic]} — ${d.name}`;
  return {
    tag: "contact_alert",
    subject,
    html: layout({
      title: subject,
      preheader: d.message.slice(0, 120),
      body:
        h1("New message from the website") +
        facts([
          ["Name", d.name],
          ["Mobile", d.phone],
          ["Email", d.email || "Not given"],
          ["About", CONTACT_TOPICS[d.topic]],
        ]) +
        note(esc(d.message).replace(/\n/g, "<br>")) +
        small(
          d.email
            ? "Reply to this email to answer the customer directly."
            : "No email given: call or WhatsApp the customer.",
        ),
      footer: "Sent to the support inbox for every message from the contact page.",
    }),
    text: textFrame([
      "New message from the website",
      "",
      `Name: ${d.name}`,
      `Mobile: ${d.phone}`,
      `Email: ${d.email || "Not given"}`,
      `About: ${CONTACT_TOPICS[d.topic]}`,
      "",
      d.message,
    ]),
  };
}

// ----------------------------------------------------------------- admin test

export function testEmail(d: { name: string; sender: string; at: Date }): RenderedEmail {
  const subject = "Test email from Order My Print";
  return {
    tag: "test",
    subject,
    html: layout({
      title: subject,
      preheader: "Email sending works.",
      body:
        h1("Email sending works") +
        p(`Hi ${esc(firstName(d.name))}, this test came from <strong>${esc(d.sender)}</strong> through Resend.`) +
        facts([["Sent", `${dateTimeText(d.at)} (IST)`]]) +
        small(
          "If it landed in spam, mark it as not spam and check the domain's SPF, DKIM and DMARC records in Resend.",
        ),
      footer: "You asked for this test from Settings in the Order My Print admin.",
    }),
    text: textFrame([
      `Hi ${firstName(d.name)},`,
      "",
      `Email sending works. This test came from ${d.sender} through Resend.`,
    ]),
  };
}

/** Names shown in admin Settings, in the order customers and staff meet them. */
export const EMAIL_TEMPLATES: { tag: string; name: string; from: "noreply" | "support" | "sales"; to: string }[] = [
  { tag: "quote_request_received", name: "Quotation request received", from: "sales", to: "Customer" },
  { tag: "quote_request_alert", name: "New quotation request", from: "noreply", to: "Sales inbox" },
  { tag: "quote_sent", name: "Quotation sent", from: "sales", to: "Customer" },
  { tag: "order_confirmed", name: "Order confirmed (payment received)", from: "noreply", to: "Customer" },
  { tag: "order_dispatched", name: "Order dispatched", from: "noreply", to: "Customer" },
  { tag: "contact_received", name: "Message received", from: "support", to: "Customer" },
  { tag: "contact_alert", name: "New website message", from: "noreply", to: "Support inbox" },
  { tag: "staff_invite", name: "Staff invitation", from: "noreply", to: "Staff" },
  { tag: "staff_password_reset", name: "Password reset link", from: "noreply", to: "Staff" },
  { tag: "staff_password_changed", name: "Password changed notice", from: "noreply", to: "Staff" },
];
