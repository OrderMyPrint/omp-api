import { Injectable, Logger, Optional } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { isProductionDeployment } from "../providers/providers";
import { applyWording, templateInfo } from "./registry";
import type { RenderedEmail } from "./templates";

/**
 * Transactional email (D-07: Resend, added through the Vercel integration, free plan).
 *
 * Three senders on one verified domain: noreply@ (account and order notices), support@ (help)
 * and sales@ (quotations). Messages for the team go to the support@ and sales@ inboxes.
 *
 * Settings, all optional except the key:
 * - RESEND_API_KEY: set by the Resend integration on Vercel.
 * - EMAIL_DOMAIN: the domain verified in Resend. When unset, the API asks Resend for its verified domain.
 * - EMAIL_FROM_NAME: display name, default "Order My Print".
 * - EMAIL_SUPPORT_INBOX / EMAIL_SALES_INBOX: where team notices go, default support@ / sales@ the domain.
 * - EMAIL_PROVIDER: "resend" (default with a key), "console" (development: logs only) or "off".
 *
 * Sending never fails the request that triggered it: a failure is logged without addresses.
 */
export type Sender = "noreply" | "support" | "sales";

export type EmailMessage = RenderedEmail & {
  from: Sender;
  to: string;
  replyTo?: string;
  /** Replies go to this team's address (support@ or sales@) when replyTo isn't given. */
  replyToTeam?: "support" | "sales";
  /** Resend de-duplicates messages with the same key for 24 hours (webhook retries, double clicks). */
  idempotencyKey?: string;
};

export type EmailStatus = {
  provider: "resend" | "console" | null;
  ready: boolean;
  domain: string | null;
  /** Why email is not ready, in plain words. */
  problem: string | null;
  senders: Record<Sender, string> | null;
  inboxes: { support: string; sales: string } | null;
};

type Delivered = { ok: true } | { ok: false; reason: string };

const RESEND = "https://api.resend.com";
const EMAIL_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const DOMAIN_RE = /^(?=.{3,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

@Injectable()
export class EmailService {
  private readonly logger = new Logger("Email");
  private readonly key = process.env.RESEND_API_KEY?.trim() || "";
  private readonly provider: "resend" | "console" | null;
  private readonly configError: string | null;
  private domain: string | null = null;
  private lookup: Promise<string | null> | null = null;
  private lookupProblem: string | null = null;
  /** Console provider only: what would have been sent, newest last (tests read this). */
  readonly outbox: (EmailMessage & { fromAddress: string })[] = [];

  constructor(@Optional() private readonly prisma?: PrismaService) {
    const choice = (process.env.EMAIL_PROVIDER ?? "").trim().toLowerCase();
    const domain = (process.env.EMAIL_DOMAIN ?? "").trim().toLowerCase();
    this.configError = null;
    if (choice === "off") this.provider = null;
    else if (choice === "console") {
      this.provider = isProductionDeployment() ? null : "console";
      if (!this.provider) this.configError = "EMAIL_PROVIDER=console is ignored on the live site";
    } else if (this.key) this.provider = "resend";
    else {
      this.provider = null;
      this.configError = "RESEND_API_KEY is not set on the API project";
    }
    if (domain) {
      if (DOMAIN_RE.test(domain)) this.domain = domain;
      else this.configError = "EMAIL_DOMAIN is not a valid domain name";
    } else if (this.provider === "console") this.domain = "example.test";
  }

  get providerName() {
    return this.provider ?? "off";
  }

  /** The verified sending domain: EMAIL_DOMAIN, or the one verified domain in the Resend account. */
  private async resolveDomain(): Promise<string | null> {
    if (this.domain) return this.domain;
    if (this.provider !== "resend") return null;
    this.lookup ??= (async () => {
      try {
        const res = await fetch(`${RESEND}/domains`, {
          headers: { authorization: `Bearer ${this.key}` },
          signal: AbortSignal.timeout(8000),
        });
        if (!res.ok) {
          this.lookupProblem =
            res.status === 401 || res.status === 403
              ? "The Resend key can only send, so it can't look up the domain. Set EMAIL_DOMAIN on the API project"
              : `Resend didn't list its domains (HTTP ${res.status})`;
          return null;
        }
        const body = (await res.json()) as { data?: { name?: string; status?: string }[] };
        const verified = (body.data ?? []).filter((d) => d.status === "verified" && d.name && DOMAIN_RE.test(d.name));
        if (!verified.length) {
          this.lookupProblem = "No verified domain in Resend yet. Add your domain in Resend and its DNS records";
          return null;
        }
        if (verified.length > 1)
          this.logger.warn(
            `Resend has ${verified.length} verified domains; using ${verified[0].name}. Set EMAIL_DOMAIN to choose.`,
          );
        this.lookupProblem = null;
        return verified[0].name!.toLowerCase();
      } catch {
        this.lookupProblem = "Couldn't reach Resend";
        return null;
      } finally {
        // Retry the lookup on the next send if it failed.
        setTimeout(() => {
          if (!this.domain) this.lookup = null;
        }, 60_000).unref?.();
      }
    })();
    const found = await this.lookup;
    if (found) this.domain = found;
    return found;
  }

  private addresses(domain: string) {
    const name = (process.env.EMAIL_FROM_NAME ?? "Order My Print").replace(/[<>"\r\n]/g, "").trim() || "Order My Print";
    const inbox = (value: string | undefined, fallback: string) =>
      value && EMAIL_RE.test(value.trim()) ? value.trim() : fallback;
    return {
      senders: {
        noreply: `${name} <noreply@${domain}>`,
        support: `${name} Support <support@${domain}>`,
        sales: `${name} Sales <sales@${domain}>`,
      } satisfies Record<Sender, string>,
      replyTo: { noreply: undefined, support: `support@${domain}`, sales: `sales@${domain}` } as Record<
        Sender,
        string | undefined
      >,
      inboxes: {
        support: inbox(process.env.EMAIL_SUPPORT_INBOX, `support@${domain}`),
        sales: inbox(process.env.EMAIL_SALES_INBOX, `sales@${domain}`),
      },
    };
  }

  async status(): Promise<EmailStatus> {
    const domain = this.configError ? null : await this.resolveDomain();
    const a = domain ? this.addresses(domain) : null;
    return {
      provider: this.provider,
      ready: Boolean(this.provider && domain && !this.configError),
      domain,
      problem: this.configError ?? (domain ? null : (this.lookupProblem ?? "Email is turned off")),
      senders: a?.senders ?? null,
      inboxes: a?.inboxes ?? null,
    };
  }

  /** The team inbox for support or sales notices, or null when email isn't ready. */
  async inbox(which: "support" | "sales") {
    const domain = this.configError ? null : await this.resolveDomain();
    return domain ? this.addresses(domain).inboxes[which] : null;
  }

  /** Sends a notice to each active staff member with this role (pre-press, finance…). */
  async sendToRole(role: string, message: Omit<EmailMessage, "to">) {
    const staff = await this.prisma?.user.findMany({
      where: { kind: "STAFF", staffStatus: "ACTIVE", email: { not: null }, role: { key: role } },
      select: { id: true, email: true },
      take: 20,
    });
    await Promise.all(
      (staff ?? []).map((s) =>
        this.send({
          ...message,
          to: s.email!,
          idempotencyKey: message.idempotencyKey && `${message.idempotencyKey}/${s.id}`,
        }),
      ),
    );
  }

  /** Sends one email. Resolves true when the provider accepted it; never throws. */
  async send(message: EmailMessage): Promise<boolean> {
    const info = templateInfo(message.tag);
    const saved = info?.sample
      ? await this.prisma?.emailTemplate.findUnique({ where: { tag: message.tag } }).catch(() => null)
      : null;
    if (info?.optional && !(saved?.enabled ?? !info.offByDefault)) return false; // switched off in Settings
    const result = await this.deliver({ ...message, ...applyWording(message, saved) });
    if (!result.ok) this.logger.warn(`"${message.tag}" email not sent: ${result.reason}`);
    return result.ok;
  }

  private async deliver(m: EmailMessage): Promise<Delivered> {
    if (!this.provider || this.configError) return { ok: false, reason: this.configError ?? "email is off" };
    if (!EMAIL_RE.test(m.to)) return { ok: false, reason: "recipient address is not valid" };
    if (m.replyTo && !EMAIL_RE.test(m.replyTo)) return { ok: false, reason: "reply-to address is not valid" };
    const domain = await this.resolveDomain();
    if (!domain) return { ok: false, reason: this.lookupProblem ?? "no sending domain" };
    const a = this.addresses(domain);
    const replyTo = m.replyTo ?? a.replyTo[m.replyToTeam ?? m.from];

    if (this.provider === "console") {
      this.outbox.push({ ...m, replyTo, fromAddress: a.senders[m.from] });
      this.logger.log(`"${m.tag}" email from ${m.from}@ (development stand-in — nothing sent)`);
      return { ok: true };
    }

    try {
      const res = await fetch(`${RESEND}/emails`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.key}`,
          "content-type": "application/json",
          ...(m.idempotencyKey ? { "idempotency-key": m.idempotencyKey.slice(0, 256) } : {}),
        },
        signal: AbortSignal.timeout(8000),
        body: JSON.stringify({
          from: a.senders[m.from],
          to: [m.to],
          ...(replyTo ? { reply_to: replyTo } : {}),
          subject: m.subject,
          html: m.html,
          text: m.text,
          tags: [{ name: "template", value: m.tag }],
        }),
      });
      if (res.ok) return { ok: true };
      const body = (await res.json().catch(() => ({}))) as { name?: string; message?: string };
      return { ok: false, reason: `Resend answered ${res.status}${body.name ? ` (${body.name})` : ""}` };
    } catch (e) {
      return {
        ok: false,
        reason: e instanceof Error && e.name === "TimeoutError" ? "Resend timed out" : "Resend unreachable",
      };
    }
  }
}
