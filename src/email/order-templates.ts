/** Order, artwork, refund and invoice emails (docs: functional specification, section 4). */
import { adminUrl, storefrontUrl } from "../common/public-urls";
import {
  button,
  dateText,
  esc,
  facts,
  firstName,
  h1,
  inr,
  layout,
  lineTable,
  linesText,
  linkFallback,
  messageHtml,
  messageText,
  note,
  small,
  textFrame,
  type Line,
  type RenderedEmail,
  type Totals,
} from "./templates";

type Rows = [string, string | null | undefined][];
const CUSTOMER_FOOTER = "You're getting this because you have an order with Order My Print.";
const track = () => `${storefrontUrl()}/track`;

/** One shape for every customer notice: heading, message staff can reword, facts, an optional button. */
function notice(d: {
  tag: string;
  subject: string;
  heading: string;
  preheader: string;
  message: string[];
  vars: Record<string, string>;
  rows?: Rows;
  lines?: { lines: Line[]; totals?: Totals };
  /** Fixed text that staff wording doesn't replace. */
  callout?: { text: string; tone: "info" | "warn" };
  action?: { label: string; url: string; fallback?: boolean };
  closing?: string;
  footer?: string;
}): RenderedEmail {
  const closing = d.closing ?? "Questions? Reply to this email.";
  const rows = (d.rows ?? []).filter(([, v]) => v);
  return {
    tag: d.tag,
    subject: d.subject,
    vars: d.vars,
    html: layout({
      title: d.subject,
      preheader: d.preheader,
      body:
        h1(d.heading) +
        messageHtml(d.message) +
        (d.callout ? note(esc(d.callout.text).replace(/\n/g, "<br>"), d.callout.tone) : "") +
        (rows.length ? facts(rows) : "") +
        (d.lines ? lineTable(d.lines.lines, d.lines.totals) : "") +
        (d.action ? button(d.action.label, d.action.url) : "") +
        (d.action?.fallback ? linkFallback(d.action.url) : "") +
        small(esc(closing)),
      footer: d.footer ?? CUSTOMER_FOOTER,
    }),
    text: textFrame([
      messageText(d.message),
      ...(d.callout ? ["", d.callout.text] : []),
      ...(rows.length ? ["", ...rows.map(([k, v]) => `${k}: ${v}`)] : []),
      ...(d.lines ? ["", linesText(d.lines.lines, d.lines.totals)] : []),
      ...(d.action ? ["", `${d.action.label}: ${d.action.url}`] : []),
      "",
      closing,
    ]),
  };
}

const hi = (name: string) => `Hi ${firstName(name)},`;
const base = (d: { name: string; orderNumber: string }) => ({
  first_name: firstName(d.name),
  order_number: d.orderNumber,
});

export const orderPlaced = (d: { name: string; orderNumber: string; lines: Line[]; totals: Totals }) =>
  notice({
    tag: "order_placed",
    subject: `Order ${d.orderNumber} received — payment pending`,
    heading: "We've got your order",
    preheader: `Total ${inr(d.totals.total)}. Printing starts once it's paid and your artwork is approved.`,
    message: [
      `${hi(d.name)} we've received your order ${d.orderNumber}. It's waiting for payment.`,
      "Printing starts once the order is paid and your artwork is approved.",
    ],
    vars: { ...base(d), total: inr(d.totals.total) },
    lines: { lines: d.lines, totals: d.totals },
    action: { label: "Track your order", url: track() },
  });

export const paymentFailed = (d: { name: string; orderNumber: string; amount: string }) =>
  notice({
    tag: "payment_failed",
    subject: `Payment for order ${d.orderNumber} didn't go through`,
    heading: "Your payment didn't go through",
    preheader: `Order ${d.orderNumber} is still waiting for payment.`,
    message: [
      `${hi(d.name)} your payment for order ${d.orderNumber} failed or was cancelled. The order is saved and still waiting for payment.`,
      "If money left your account, your bank normally returns it. Reply to this email if it doesn't.",
    ],
    vars: { ...base(d), amount: inr(d.amount) },
    rows: [
      ["Order", d.orderNumber],
      ["Amount", inr(d.amount)],
    ],
    action: { label: "Track your order", url: track() },
  });

export const orderCancelled = (d: {
  name: string;
  orderNumber: string;
  items: string[];
  whole: boolean;
  refund: string | null;
}) =>
  notice({
    tag: "order_cancelled",
    subject: d.whole ? `Order ${d.orderNumber} cancelled` : `Items cancelled from order ${d.orderNumber}`,
    heading: d.whole ? "Your order is cancelled" : "Some items were cancelled",
    preheader: d.refund ? `A refund of ${inr(d.refund)} has been requested.` : "No payment had been taken for it.",
    message: [`${hi(d.name)} we've cancelled ${d.whole ? "" : "part of "}your order ${d.orderNumber}.`],
    vars: base(d),
    rows: [
      ["Order", d.orderNumber],
      ["Cancelled", d.items.join("\n")],
      ["Refund requested", d.refund ? inr(d.refund) : null],
    ],
  });

export const artworkLink = (d: { name: string; orderNumber: string; url: string; expiresAt: Date; items: string[] }) =>
  notice({
    tag: "artwork_link",
    subject: `Upload your artwork for order ${d.orderNumber}`,
    heading: "Send us your artwork",
    preheader: "Use your private link to upload your print files.",
    message: [
      `${hi(d.name)} we need your print files for order ${d.orderNumber}. Printing starts once our pre-press team has approved them.`,
    ],
    vars: base(d),
    rows: [
      ["Order", d.orderNumber],
      ["Files needed for", d.items.join("\n")],
      ["Link works until", dateText(d.expiresAt)],
    ],
    action: { label: "Upload artwork", url: d.url, fallback: true },
    closing: "This link is private to your order, so please don't share it. Questions? Reply to this email.",
  });

type ArtworkNotice = { name: string; orderNumber: string; product: string; slot: string };
const artworkVars = (d: ArtworkNotice) => ({ ...base(d), product: d.product, artwork_side: d.slot });
const artworkRows = (d: ArtworkNotice, reasons: string[]): Rows => [
  ["Order", d.orderNumber],
  ["Artwork", `${d.product} — ${d.slot}`],
  ["What to fix", reasons.join("\n") || null],
];

export const artworkRevision = (
  d: ArtworkNotice & { reasons: string[]; note: string | null; url: string; expiresAt: Date },
) =>
  notice({
    tag: "artwork_revision",
    subject: `Your artwork for order ${d.orderNumber} needs a change`,
    heading: "Your artwork needs a change",
    preheader: `${d.product} — ${d.slot}. Upload a new file to keep your order moving.`,
    message: [
      `${hi(d.name)} we checked your artwork for ${d.product} (${d.slot}) and it needs a change before we can print it.`,
      "Upload a corrected file with the button below. Your order waits until it's approved.",
    ],
    vars: artworkVars(d),
    callout: d.note ? { text: d.note, tone: "warn" } : undefined,
    rows: [...artworkRows(d, d.reasons), ["Link works until", dateText(d.expiresAt)]],
    action: { label: "Upload a new file", url: d.url, fallback: true },
  });

export const artworkRejected = (
  d: ArtworkNotice & { reasons: string[]; note: string | null; url: string; expiresAt: Date },
) =>
  notice({
    tag: "artwork_rejected",
    subject: `We can't print the artwork for order ${d.orderNumber}`,
    heading: "We can't print this file",
    preheader: `${d.product} — ${d.slot}. Please send different artwork.`,
    message: [
      `${hi(d.name)} we can't print the file you sent for ${d.product} (${d.slot}).`,
      "Send different artwork with the button below, or reply to this email and we'll help.",
    ],
    vars: artworkVars(d),
    callout: d.note ? { text: d.note, tone: "warn" } : undefined,
    rows: [...artworkRows(d, d.reasons), ["Link works until", dateText(d.expiresAt)]],
    action: { label: "Upload different artwork", url: d.url, fallback: true },
  });

export const artworkApproved = (d: ArtworkNotice) =>
  notice({
    tag: "artwork_approved",
    subject: `Artwork approved for order ${d.orderNumber}`,
    heading: "Your artwork is approved",
    preheader: `${d.product} — ${d.slot} is ready for printing.`,
    message: [
      `${hi(d.name)} our pre-press team has approved your artwork for ${d.product} (${d.slot}).`,
      "The approved file is now locked. If you need a change, reply straight away.",
    ],
    vars: artworkVars(d),
    rows: artworkRows(d, []),
    action: { label: "Track your order", url: track() },
  });

export const productionStarted = (d: { name: string; orderNumber: string; product: string }) =>
  notice({
    tag: "production_started",
    subject: `Order ${d.orderNumber} is in production`,
    heading: "We've started your order",
    preheader: `${d.product} is in production.`,
    message: [`${hi(d.name)} ${d.product} from your order ${d.orderNumber} is now in production.`],
    vars: { ...base(d), product: d.product },
    action: { label: "Track your order", url: track() },
  });

export const orderDelivered = (d: { name: string; orderNumber: string; shipmentNumber: string }) =>
  notice({
    tag: "order_delivered",
    subject: `Order ${d.orderNumber} delivered`,
    heading: "Your order has arrived",
    preheader: `Shipment ${d.shipmentNumber} is marked as delivered.`,
    message: [
      `${hi(d.name)} shipment ${d.shipmentNumber} for your order ${d.orderNumber} is marked as delivered.`,
      "Is something missing or not right? Reply to this email with a photo and we'll look into it.",
    ],
    vars: { ...base(d), shipment_number: d.shipmentNumber },
    closing: "Thank you for printing with us.",
  });

export const refundApproved = (d: { name: string; orderNumber: string; amount: string }) =>
  notice({
    tag: "refund_approved",
    subject: `Refund approved for order ${d.orderNumber}`,
    heading: "Your refund is approved",
    preheader: `${inr(d.amount)} will be paid back.`,
    message: [
      `${hi(d.name)} we've approved a refund of ${inr(d.amount)} for order ${d.orderNumber}. We'll email you again when it's paid.`,
    ],
    vars: { ...base(d), amount: inr(d.amount) },
    rows: [
      ["Order", d.orderNumber],
      ["Amount", inr(d.amount)],
    ],
  });

export const refundProcessed = (d: {
  name: string;
  orderNumber: string;
  amount: string;
  method: string;
  reference: string;
}) =>
  notice({
    tag: "refund_processed",
    subject: `Refund paid for order ${d.orderNumber}`,
    heading: "Your refund has been paid",
    preheader: `${inr(d.amount)} was paid back.`,
    message: [`${hi(d.name)} we've paid back ${inr(d.amount)} for order ${d.orderNumber}.`],
    vars: { ...base(d), amount: inr(d.amount) },
    rows: [
      ["Order", d.orderNumber],
      ["Amount", inr(d.amount)],
      ["Paid by", d.method],
      ["Reference", d.reference],
    ],
    closing: "Your bank may take a little time to show it. Questions? Reply to this email.",
  });

export const quoteReminder = (d: {
  name: string;
  number: string;
  lines: Line[];
  totals: Totals;
  validUntil: string | Date;
}) =>
  notice({
    tag: "quote_reminder",
    subject: `Your quotation ${d.number} is valid until ${dateText(d.validUntil)}`,
    heading: "Your quotation is still open",
    preheader: `Total ${inr(d.totals.total)} including GST.`,
    message: [
      `${hi(d.name)} a reminder that our quotation ${d.number} is valid until ${dateText(d.validUntil)}.`,
      "To go ahead, or to change anything, reply to this email.",
    ],
    vars: {
      first_name: firstName(d.name),
      quote_number: d.number,
      total: inr(d.totals.total),
      valid_until: dateText(d.validUntil),
    },
    lines: { lines: d.lines, totals: d.totals },
    footer: `You're getting this because you asked Order My Print for a quotation (${esc(d.number)}).`,
  });

export const invoiceIssued = (d: {
  name: string;
  orderNumber: string;
  number: string;
  kind: "invoice" | "credit note";
  issuedAt: Date;
  sellerName: string;
  sellerGstin: string;
  buyerGstin: string | null;
  lines: Line[];
  taxes: { taxable: string; cgst: string; sgst: string; igst: string; total: string };
}) =>
  notice({
    tag: "invoice_issued",
    subject: `${d.kind === "invoice" ? "Tax invoice" : "Credit note"} ${d.number} for order ${d.orderNumber}`,
    heading: d.kind === "invoice" ? "Your tax invoice" : "Your credit note",
    preheader: `${d.number} · ${inr(d.taxes.total)}`,
    message: [
      `${hi(d.name)} here is the ${d.kind === "invoice" ? "tax invoice" : "credit note"} for your order ${d.orderNumber}.`,
    ],
    vars: { ...base(d), invoice_number: d.number, total: inr(d.taxes.total) },
    lines: { lines: d.lines },
    rows: [
      [d.kind === "invoice" ? "Invoice number" : "Credit note number", d.number],
      ["Date", dateText(d.issuedAt)],
      ["Seller", `${d.sellerName}\nGSTIN ${d.sellerGstin}`],
      ["Your GSTIN", d.buyerGstin],
      ["Taxable value", inr(d.taxes.taxable)],
      ["CGST", Number(d.taxes.cgst) ? inr(d.taxes.cgst) : null],
      ["SGST", Number(d.taxes.sgst) ? inr(d.taxes.sgst) : null],
      ["IGST", Number(d.taxes.igst) ? inr(d.taxes.igst) : null],
      ["Total", inr(d.taxes.total)],
    ],
    closing: "Need the full document as a PDF? Reply to this email and we'll send it.",
  });

// ------------------------------------------------------------------ staff alerts

export const artworkReviewAlert = (d: {
  orderNumber: string;
  customer: string;
  product: string;
  slot: string;
  fileName: string;
}) =>
  notice({
    tag: "artwork_review_alert",
    subject: `New artwork to review — ${d.orderNumber}`,
    heading: "New artwork to review",
    preheader: `${d.product} — ${d.slot} for ${d.customer}`,
    message: ["A customer sent artwork. Their order can't go to production until it's reviewed."],
    vars: {},
    rows: [
      ["Order", d.orderNumber],
      ["Customer", d.customer],
      ["Artwork", `${d.product} — ${d.slot}`],
      ["File", d.fileName],
    ],
    action: { label: "Open artwork review", url: `${adminUrl()}/artwork` },
    closing: "Files are type-checked but not virus-scanned. Keep your antivirus on when you open them.",
    footer:
      "Sent to pre-press staff when a customer uploads artwork. More uploads in the same hour don't send another.",
  });

export const paymentExceptionAlert = (d: { orderNumber: string; amount: string; reason: string }) =>
  notice({
    tag: "payment_exception_alert",
    subject: `Check a payment on ${d.orderNumber}`,
    heading: "A payment needs checking",
    preheader: d.reason,
    message: [d.reason],
    vars: {},
    rows: [
      ["Order", d.orderNumber],
      ["Amount", inr(d.amount)],
    ],
    action: { label: "Open payments", url: `${adminUrl()}/payments` },
    closing: "Refunds are approved and recorded in Payments.",
    footer: "Sent to finance staff when a payment doesn't match its order.",
  });
