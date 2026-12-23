import * as o from "./order-templates";
import {
  MESSAGE,
  contactReceived,
  esc,
  messageHtml,
  orderConfirmed,
  orderDispatched,
  quoteRequestReceived,
  quoteSent,
  type RenderedEmail,
} from "./templates";

export type EmailTemplateInfo = {
  tag: string;
  name: string;
  from: "noreply" | "support" | "sales";
  to: string;
  /** Customer emails can be reworded in Settings; this renders one with placeholders for values. */
  sample?: () => RenderedEmail;
  /** Automatic emails can be switched off. Emails staff send on purpose can't. */
  optional?: boolean;
  /** Off until staff switch it on. */
  offByDefault?: boolean;
};

/** What the preview in Settings shows in place of each value. */
const EXAMPLES: Record<string, string> = {
  first_name: "Asha",
  order_number: "OMP-EXAMPLE-1",
  quote_number: "Q-EXAMPLE-1",
  product: "Example product",
  artwork_side: "Front",
};
export const withExamples = (text: string) =>
  text.replace(/\{([a-z_]+)\}/g, (_, key: string) => EXAMPLES[key] ?? `Example ${key.replace(/_/g, " ")}`);

const name = "{first_name}";
const orderNumber = "{order_number}";
const lines = [{ description: "Example product", quantity: 100, amount: "1000.00" }];
const totals = { subtotal: "1000.00", discount: "0.00", shipping: "0.00", tax: "180.00", total: "1180.00" };
const soon = () => new Date(Date.now() + 14 * 86400_000);
const url = "https://www.ordermyprint.in/";
const art = { name, orderNumber, product: "{product}", slot: "{artwork_side}" };

/** Every email the shop sends, in the order customers and staff meet them (shown in Settings). */
export const EMAIL_TEMPLATES: EmailTemplateInfo[] = [
  {
    tag: "quote_request_received",
    name: "Quotation request received",
    from: "sales",
    to: "Customer",
    optional: true,
    sample: () => quoteRequestReceived({ name, number: "{quote_number}", lines }),
  },
  {
    tag: "quote_sent",
    name: "Quotation sent",
    from: "sales",
    to: "Customer",
    sample: () => quoteSent({ name, number: "{quote_number}", revision: 1, lines, totals, validUntil: soon() }),
  },
  {
    tag: "quote_reminder",
    name: "Quotation reminder",
    from: "sales",
    to: "Customer",
    sample: () => o.quoteReminder({ name, number: "{quote_number}", lines, totals, validUntil: soon() }),
  },
  {
    tag: "order_placed",
    name: "Order placed (payment pending)",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () => o.orderPlaced({ name, orderNumber, lines, totals }),
  },
  {
    tag: "order_confirmed",
    name: "Order confirmed (payment received)",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () => orderConfirmed({ name, orderNumber, lines, totals }),
  },
  {
    tag: "payment_failed",
    name: "Payment failed",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () => o.paymentFailed({ name, orderNumber, amount: "1180.00" }),
  },
  {
    tag: "artwork_link",
    name: "Artwork upload link",
    from: "noreply",
    to: "Customer",
    sample: () => o.artworkLink({ name, orderNumber, url, expiresAt: soon(), items: ["Example product"] }),
  },
  {
    tag: "artwork_revision",
    name: "Artwork needs a change",
    from: "noreply",
    to: "Customer",
    sample: () => o.artworkRevision({ ...art, reasons: ["Low resolution"], note: null, url, expiresAt: soon() }),
  },
  {
    tag: "artwork_rejected",
    name: "Artwork can't be printed",
    from: "noreply",
    to: "Customer",
    sample: () => o.artworkRejected({ ...art, reasons: ["Wrong size"], note: null, url, expiresAt: soon() }),
  },
  {
    tag: "artwork_approved",
    name: "Artwork approved",
    from: "noreply",
    to: "Customer",
    sample: () => o.artworkApproved(art),
  },
  {
    tag: "production_started",
    name: "Production started",
    from: "noreply",
    to: "Customer",
    optional: true,
    offByDefault: true,
    sample: () => o.productionStarted({ name, orderNumber, product: "{product}" }),
  },
  {
    tag: "order_dispatched",
    name: "Order dispatched",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () =>
      orderDispatched({
        name,
        orderNumber,
        shipmentNumber: "SH-0001",
        carrier: "{courier}",
        awb: "{tracking_number}",
      }),
  },
  {
    tag: "order_delivered",
    name: "Order delivered",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () => o.orderDelivered({ name, orderNumber, shipmentNumber: "{shipment_number}" }),
  },
  {
    tag: "order_cancelled",
    name: "Order or items cancelled",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () => o.orderCancelled({ name, orderNumber, items: ["Example product"], whole: true, refund: "1180.00" }),
  },
  {
    tag: "refund_approved",
    name: "Refund approved",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () => o.refundApproved({ name, orderNumber, amount: "1180.00" }),
  },
  {
    tag: "refund_processed",
    name: "Refund paid",
    from: "noreply",
    to: "Customer",
    optional: true,
    sample: () =>
      o.refundProcessed({ name, orderNumber, amount: "1180.00", method: "Bank transfer", reference: "EXAMPLE" }),
  },
  {
    tag: "invoice_issued",
    name: "Tax invoice or credit note",
    from: "noreply",
    to: "Customer",
    sample: () =>
      o.invoiceIssued({
        name,
        orderNumber,
        number: "{invoice_number}",
        kind: "invoice",
        issuedAt: new Date(),
        sellerName: "Example seller",
        sellerGstin: "EXAMPLE",
        buyerGstin: null,
        lines,
        taxes: { taxable: "1000.00", cgst: "90.00", sgst: "90.00", igst: "0.00", total: "1180.00" },
      }),
  },
  {
    tag: "contact_received",
    name: "Message received",
    from: "support",
    to: "Customer",
    optional: true,
    sample: () => contactReceived({ name, topic: "other", message: "Example message" }),
  },
  { tag: "quote_request_alert", name: "New quotation request", from: "noreply", to: "Sales inbox" },
  { tag: "contact_alert", name: "New website message", from: "noreply", to: "Support inbox" },
  { tag: "artwork_review_alert", name: "New artwork to review", from: "noreply", to: "Pre-press staff" },
  { tag: "payment_exception_alert", name: "Payment needs checking", from: "noreply", to: "Finance staff" },
  { tag: "staff_invite", name: "Staff invitation", from: "noreply", to: "Staff" },
  { tag: "staff_password_reset", name: "Password reset link", from: "noreply", to: "Staff" },
  { tag: "staff_password_changed", name: "Password changed notice", from: "noreply", to: "Staff" },
];

export const templateInfo = (tag: string) => EMAIL_TEMPLATES.find((t) => t.tag === tag);

export type Wording = { subject: string | null; message: string | null };

const PLACEHOLDER = /\{([a-z_]+)\}/g;
export const placeholders = (text: string) => [...new Set([...text.matchAll(PLACEHOLDER)].map((m) => m[1]))];
const fill = (text: string, vars: Record<string, string>) =>
  text.replace(PLACEHOLDER, (whole, key: string) => vars[key] ?? whole);

/** The built-in subject and message, with {placeholders} where values go. */
export function defaultWording(sample: RenderedEmail) {
  const [open, close] = MESSAGE.text;
  const text = sample.text;
  // Values that have no placeholder of their own in the sample (dates, totals) read as examples.
  return { subject: sample.subject, message: text.slice(text.indexOf(open) + 1, text.indexOf(close)) };
}

/** Puts staff wording into a rendered email and drops the markers around the message. */
export function applyWording(email: RenderedEmail, wording?: Wording | null): RenderedEmail {
  let { subject, html, text } = email;
  const vars = email.vars ?? {};
  if (wording?.subject) {
    const next = fill(wording.subject, vars).replace(/[\r\n]+/g, " ");
    html = html.replace(`<title>${esc(subject)}</title>`, () => `<title>${esc(next)}</title>`);
    subject = next;
  }
  if (wording?.message) {
    const message = fill(wording.message, vars);
    const between = (s: string, [open, close]: readonly [string, string], middle: string) => {
      const from = s.indexOf(open);
      const to = s.indexOf(close);
      return from < 0 || to < 0 ? s : s.slice(0, from) + middle + s.slice(to + close.length);
    };
    html = between(html, MESSAGE.html, messageHtml(message.split(/\n{2,}/)));
    text = between(text, MESSAGE.text, message);
  }
  const strip = (s: string, marks: readonly string[]) => marks.reduce((v, m) => v.split(m).join(""), s);
  return { ...email, subject, html: strip(html, MESSAGE.html), text: strip(text, MESSAGE.text) };
}
