import { Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import type { ArtworkVersion, Prisma } from "@prisma/client";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { randomToken, sha256 } from "../auth/crypto";
import { ProblemException } from "../common/problem";
import { storefrontUrl } from "../common/public-urls";
import { EmailService } from "../email/email.service";
import {
  artworkApproved,
  artworkLink,
  artworkRejected,
  artworkReviewAlert,
  artworkRevision,
} from "../email/order-templates";
import { ProductionService } from "../operations/production.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  CONTENT_TYPES,
  checkFile,
  extensionOf,
  safeFileName,
  typeOfExtension,
  type FileType,
} from "../storage/file-check";
import { StorageService } from "../storage/storage.service";
import { artworkItemInclude, artworkState, isCleared, slotStates } from "./artwork-slots";

const TX = { timeout: 20_000, maxWait: 10_000 };
const LINK_DAYS = 14;
/** The storefront's artwork guidelines ask for 300 dpi at final size. */
const MINIMUM_DPI = 300;

/** Reasons staff can give the customer (AD-ART-02). */
export const REASONS = {
  CUT_LINE_MISSING: "Cut line missing",
  LOW_RESOLUTION: "Low resolution",
  OUTSIDE_SAFE_AREA: "Outside safe area",
  WRONG_SIZE: "Wrong size",
  FONTS_NOT_OUTLINED: "Fonts not outlined",
} as const;
export type ReasonCode = keyof typeof REASONS;

export type Uploader = { kind: "staff"; id: string } | { kind: "customer"; id: string };
export type QueueFilter = "all" | "cdr" | "revision" | "warnings" | "done";
type Checks = { warnings?: { code: string; message: string }[]; failure?: string | null; [k: string]: unknown };

const itemInclude = {
  ...artworkItemInclude,
  order: { include: { user: { select: { name: true } } } },
  job: { select: { id: true, number: true } },
} satisfies Prisma.OrderItemInclude;
type ItemRow = Prisma.OrderItemGetPayload<{ include: typeof itemInclude }>;

const customerOf = (o: { companyName: string | null; contact: unknown }) =>
  o.companyName ?? (o.contact as { name?: string }).name ?? "";
const specText = (snapshot: unknown) =>
  ((snapshot as { options?: { choices: { label: string }[] }[] } | null)?.options ?? [])
    .map((o) => o.choices.map((c) => c.label).join(" + "))
    .filter(Boolean)
    .join(" · ");

/** AD-ART-01/02 · Artwork uploads, checks, review and the customer's private upload page. */
@Injectable()
export class ArtworkService {
  private readonly logger = new Logger("Artwork");

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    private readonly production: ProductionService,
  ) {}

  // ------------------------------------------------------------------ views

  private version(v: ArtworkVersion, people?: Map<string, string | null>) {
    return {
      id: v.id,
      version: v.version,
      status: v.status,
      fileName: v.fileName,
      extension: v.extension,
      sizeBytes: v.sizeBytes,
      detectedType: v.detectedType,
      checks: v.checks as Checks,
      scanStatus: v.scanStatus,
      uploadedByKind: v.uploadedByKind,
      uploadedBy: v.uploadedByKind === "staff" ? (people?.get(v.uploadedById ?? "") ?? "Staff") : "Customer",
      note: v.note,
      submittedAt: v.submittedAt,
      reviewedAt: v.reviewedAt,
      reviewedBy: v.reviewedById ? (people?.get(v.reviewedById) ?? null) : null,
      reasons: v.reasonCodes.map((c) => ({ code: c, label: REASONS[c as ReasonCode] ?? c })),
      reviewMessage: v.reviewMessage,
      openedInEditor: v.openedInEditor,
      hasFile: !!v.storageKey,
    };
  }

  private async names(ids: (string | null)[]) {
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids.filter((i): i is string => !!i) } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  private async item(id: string): Promise<ItemRow> {
    const item = await this.prisma.orderItem.findUnique({ where: { id }, include: itemInclude });
    if (!item) throw new ProblemException(404, "ITEM_NOT_FOUND", "Order item not found");
    return item;
  }

  /** The review queue, longest wait first. */
  async queue(filter: QueueFilter, q?: string) {
    const live = { orderItem: { status: "ACTIVE" as const, order: { status: { not: "CANCELLED" as const } } } };
    const done = filter === "done";
    const rows = await this.prisma.artworkVersion.findMany({
      where: {
        status: done ? { in: ["APPROVED", "REVISION_REQUESTED", "REJECTED"] } : "IN_REVIEW",
        ...(done ? {} : live),
      },
      orderBy: done ? { reviewedAt: "desc" } : { submittedAt: "asc" },
      include: { orderItem: { include: { order: true } } },
      take: done ? 100 : 500,
    });
    const view = rows.map((v) => {
      const warnings = (v.checks as Checks).warnings ?? [];
      return {
        id: v.id,
        order: { id: v.orderItem.order.id, number: v.orderItem.order.orderNumber, onHold: v.orderItem.order.onHold },
        customer: customerOf(v.orderItem.order),
        product: v.orderItem.productName,
        slot: v.slotLabel,
        fileName: v.fileName,
        version: v.version,
        type: v.detectedType,
        warnings,
        cleaned: ((v.checks as { cleaned?: string[] }).cleaned ?? []).length > 0,
        status: v.status,
        submittedAt: v.submittedAt,
        reviewedAt: v.reviewedAt,
      };
    });
    const tests: Record<QueueFilter, (r: (typeof view)[number]) => boolean> = {
      all: () => true,
      done: () => true,
      cdr: (r) => r.type === "cdr",
      revision: (r) => (r.version ?? 1) > 1,
      warnings: (r) => r.warnings.some((w) => w.code !== "MANUAL_REVIEW"),
    };
    const term = q?.trim().toLowerCase();
    const items = view.filter(
      (r) =>
        tests[filter](r) &&
        (!term || [r.order.number, r.customer, r.fileName, r.product].some((t) => t.toLowerCase().includes(term))),
    );
    const waiting = done
      ? await this.prisma.artworkVersion.count({ where: { status: "IN_REVIEW", ...live } })
      : view.length;
    return {
      storageReady: this.storage.ready("artwork"),
      waiting,
      counts: done
        ? null
        : Object.fromEntries(
            (["all", "cdr", "revision", "warnings"] as const).map((f) => [f, view.filter(tests[f]).length]),
          ),
      items,
    };
  }

  /** Active items that still need a file: nothing uploaded, or a change was asked for. */
  async missing() {
    const items = await this.prisma.orderItem.findMany({
      where: {
        status: "ACTIVE",
        job: null,
        order: { status: { in: ["AWAITING_PAYMENT", "PAID", "IN_PRODUCTION"] } },
      },
      include: { ...artworkItemInclude, order: true },
      orderBy: { order: { placedAt: "asc" } },
      take: 300,
    });
    return items.flatMap((item) => {
      const slots = slotStates(item).filter((s) => ["MISSING", "REVISION_REQUESTED", "REJECTED"].includes(s.status));
      if (!slots.length) return [];
      return [
        {
          orderItemId: item.id,
          product: item.productName,
          quantity: item.quantity,
          order: {
            id: item.order.id,
            number: item.order.orderNumber,
            customer: customerOf(item.order),
            paid: !!item.order.paidAt,
            placedAt: item.order.placedAt,
            hasEmail: !!(item.order.contact as { email?: string | null }).email,
          },
          slots: slots.map((s) => ({ key: s.key, label: s.label, status: s.status })),
        },
      ];
    });
  }

  private async itemView(item: ItemRow) {
    const people = await this.names(item.artwork.flatMap((v) => [v.reviewedById, v.uploadedById]));
    return {
      orderItemId: item.id,
      product: item.productName,
      quantity: item.quantity,
      spec: specText(item.specSnapshot),
      status: item.status,
      job: item.job,
      ready: artworkState(item).ready,
      slots: slotStates(item).map((s) => ({ ...s, versions: s.versions.map((v) => this.version(v, people)) })),
    };
  }

  /** Artwork of every item in an order (order page). */
  async forOrder(orderId: string) {
    const items = await this.prisma.orderItem.findMany({
      where: { orderId },
      include: itemInclude,
      orderBy: { id: "asc" },
    });
    const links = await this.prisma.artworkLink.count({
      where: { orderId, revokedAt: null, expiresAt: { gt: new Date() } },
    });
    return {
      storageReady: this.storage.ready("artwork"),
      activeLinks: links,
      items: await Promise.all(items.map((i) => this.itemView(i))),
    };
  }

  private async row(id: string) {
    const v = await this.prisma.artworkVersion.findUnique({ where: { id } });
    if (!v || v.version === null) throw new ProblemException(404, "ARTWORK_NOT_FOUND", "Artwork not found");
    return v;
  }

  async get(id: string) {
    const v = await this.row(id);
    const item = await this.item(v.orderItemId);
    const view = await this.itemView(item);
    const slot = view.slots.find((s) => s.key === v.slotKey);
    const o = item.order;
    const others = view.slots.filter((s) => s.key !== v.slotKey && !isCleared(s.status));
    const payable = ["PAID", "IN_PRODUCTION"].includes(o.status) || (await this.production.canStartUnpaid(o));
    return {
      ...this.version(v, await this.names([v.reviewedById, v.uploadedById])),
      orderItemId: item.id,
      slot: slot
        ? { key: slot.key, label: slot.label, printArea: slot.printArea, bleedMm: slot.bleedMm, safeMm: slot.safeMm }
        : { key: v.slotKey, label: v.slotLabel, printArea: "", bleedMm: null, safeMm: null },
      isLatest: slot?.versions[0]?.id === v.id,
      history: slot?.versions ?? [],
      item: { product: view.product, quantity: view.quantity, spec: view.spec, job: view.job },
      order: {
        id: o.id,
        number: o.orderNumber,
        status: o.status,
        onHold: o.onHold,
        customer: customerOf(o),
        email: (o.contact as { email?: string | null }).email ?? null,
      },
      reasonOptions: Object.entries(REASONS).map(([code, label]) => ({ code, label })),
      /** Whether approving this file can create the production job, and if not, why. */
      job: {
        possible: !item.job && !others.length && !o.onHold && payable && item.status === "ACTIVE",
        blockedBy: item.job
          ? `Job ${item.job.number} already exists`
          : others.length
            ? `Still waiting for ${others.map((s) => s.label).join(", ")}`
            : o.onHold
              ? "The order is on hold"
              : !payable
                ? "The order isn't paid"
                : null,
      },
    };
  }

  // ------------------------------------------------------------------ uploading

  private assertOpen(item: ItemRow, by: Uploader["kind"], slotKey: string) {
    if (item.status !== "ACTIVE" || item.order.status === "CANCELLED")
      throw new ProblemException(409, "ORDER_CLOSED", "This item was cancelled");
    if (item.job)
      throw new ProblemException(
        409,
        "ARTWORK_LOCKED",
        "This item is already in production",
        by === "customer"
          ? "Contact us if something needs to change."
          : `Job ${item.job.number} uses the approved file.`,
      );
    const slot = slotStates(item).find((s) => s.key === slotKey);
    if (!slot) throw new ProblemException(404, "SLOT_NOT_FOUND", "This item doesn't have that artwork slot");
    if (by === "customer" && isCleared(slot.status))
      throw new ProblemException(
        409,
        "ARTWORK_LOCKED",
        "This artwork is already approved",
        "Contact us if you need to change it.",
      );
    return slot;
  }

  /** Step 1: checks the name and size, and gives the browser a link to upload the file to. */
  async startUpload(
    input: { orderItemId: string; slotKey: string; fileName: string; sizeBytes: number; note?: string },
    by: Uploader,
  ) {
    const item = await this.item(input.orderItemId);
    const slot = this.assertOpen(item, by.kind, input.slotKey);
    const extension = extensionOf(input.fileName);
    const type = typeOfExtension(extension);
    if (!type || !slot.acceptedTypes.includes(extension))
      throw new ProblemException(
        422,
        "FILE_TYPE_NOT_ACCEPTED",
        "This file type isn't accepted",
        `Send ${slot.acceptedTypes.map((t) => t.toUpperCase()).join(", ")}.`,
      );
    const maxBytes = slot.maxMb * 1024 * 1024;
    if (input.sizeBytes > maxBytes)
      throw new ProblemException(422, "FILE_TOO_LARGE", `Files can be up to ${slot.maxMb} MB`);
    const id = randomUUID();
    const key = `orders/${item.orderId}/${id}/${safeFileName(input.fileName)}`;
    const upload = await this.storage.uploadTarget("artwork", key, { contentType: CONTENT_TYPES[type], maxBytes });
    await this.prisma.artworkVersion.create({
      data: {
        id,
        orderItemId: item.id,
        slotKey: slot.key,
        slotLabel: slot.label,
        fileName: input.fileName.slice(0, 200),
        extension,
        sizeBytes: input.sizeBytes,
        storageKey: key,
        uploadedByKind: by.kind,
        uploadedById: by.id,
        note: input.note || null,
      },
    });
    return { id, upload };
  }

  /** Step 2: reads the stored file, checks what it really is, and puts it in the review queue. */
  async completeUpload(id: string, by: Uploader, ctx: AuditContext, orderId?: string) {
    const v = await this.prisma.artworkVersion.findUnique({ where: { id }, include: { orderItem: true } });
    if (!v || (orderId && v.orderItem.orderId !== orderId) || v.uploadedByKind !== by.kind)
      throw new ProblemException(404, "UPLOAD_NOT_FOUND", "Upload not found");
    if (v.status !== "UPLOADING") return this.version(v);
    const item = await this.item(v.orderItemId);
    const slot = this.assertOpen(item, by.kind, v.slotKey);
    const key = v.storageKey!;
    const size = await this.storage.size("artwork", key);
    if (size === null)
      throw new ProblemException(409, "UPLOAD_INCOMPLETE", "The file didn't arrive", "Try uploading it again.");
    const allowed = [...new Set(slot.acceptedTypes.map(typeOfExtension).filter((t): t is FileType => !!t))];
    const check =
      size > slot.maxMb * 1024 * 1024
        ? { type: null, failure: `Files can be up to ${slot.maxMb} MB.`, warnings: [] }
        : checkFile(await this.storage.read("artwork", key), v.extension, {
            allowed,
            printArea: slot.printArea,
            minimumDpi: MINIMUM_DPI,
          });
    const { cleanedFile, type, ...checks } = { cleanedFile: undefined, ...check };

    if (check.failure) {
      const failed = await this.prisma.artworkVersion.update({
        where: { id },
        data: {
          status: "CHECK_FAILED",
          sizeBytes: size,
          detectedType: type,
          checks: checks as Prisma.InputJsonValue,
          storageKey: null,
          submittedAt: new Date(),
        },
      });
      await this.discard(key);
      return this.version(failed);
    }
    if (cleanedFile) await this.storage.write("artwork", key, cleanedFile, CONTENT_TYPES.svg);

    const saved = await this.prisma.$transaction(async (tx) => {
      // One upload at a time per item, so version numbers never clash.
      await tx.$queryRaw`SELECT id FROM order_items WHERE id = ${item.id}::uuid FOR UPDATE`;
      const last = await tx.artworkVersion.aggregate({
        where: { orderItemId: item.id, slotKey: v.slotKey },
        _max: { version: true },
      });
      await tx.artworkVersion.updateMany({
        where: { orderItemId: item.id, slotKey: v.slotKey, status: "IN_REVIEW" },
        data: { status: "SUPERSEDED" },
      });
      const claimed = await tx.artworkVersion.updateMany({
        where: { id, status: "UPLOADING" },
        data: {
          status: "IN_REVIEW",
          version: (last._max.version ?? 0) + 1,
          sizeBytes: cleanedFile?.length ?? size,
          detectedType: type,
          checks: checks as Prisma.InputJsonValue,
          submittedAt: new Date(),
        },
      });
      const row = await tx.artworkVersion.findUniqueOrThrow({ where: { id } });
      if (!claimed.count) return row;
      await tx.orderEvent.create({
        data: {
          orderId: item.orderId,
          kind: "artwork.uploaded",
          message: `Artwork received for ${item.productName} (${v.slotLabel}), version ${row.version}`,
          actorKind: by.kind,
          actorId: by.id,
        },
      });
      if (by.kind === "staff")
        await this.audit.record(
          { ...ctx, actorId: by.id },
          "artwork.uploaded",
          { type: "artwork", id },
          { after: { order: item.order.orderNumber, slot: v.slotLabel, version: row.version, file: v.fileName } },
          tx,
        );
      return row;
    }, TX);
    if (by.kind === "customer")
      await this.email.sendToRole("pre-press", {
        ...artworkReviewAlert({
          orderNumber: item.order.orderNumber,
          customer: customerOf(item.order),
          product: item.productName,
          slot: v.slotLabel,
          fileName: v.fileName,
        }),
        from: "noreply",
        idempotencyKey: `artwork-review/${item.order.orderNumber}/${new Date().toISOString().slice(0, 13)}`,
      });
    return this.version(saved);
  }

  private async discard(key: string) {
    await this.storage
      .remove("artwork", key)
      .catch((e: Error) => this.logger.warn(`A rejected upload couldn't be deleted: ${e.message}`));
  }

  /** Records that no file is needed for a slot, e.g. a single-sided print or artwork supplied another way. */
  async waive(actor: StaffContext, orderItemId: string, slotKey: string, reason: string, ctx: AuditContext) {
    const item = await this.item(orderItemId);
    const slot = this.assertOpen(item, "staff", slotKey);
    if (slot.status === "IN_REVIEW")
      throw new ProblemException(409, "REVIEW_FIRST", "A file is waiting for review. Decide on that file first");
    if (isCleared(slot.status)) throw new ProblemException(409, "ALREADY_CLEARED", "This artwork is already cleared");
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.artworkVersion.create({
        data: {
          orderItemId,
          slotKey: slot.key,
          slotLabel: slot.label,
          version: (slot.versions[0]?.version ?? 0) + 1,
          status: "WAIVED",
          fileName: "",
          extension: "",
          sizeBytes: 0,
          uploadedByKind: "staff",
          uploadedById: actor.user.id,
          submittedAt: new Date(),
          reviewedById: actor.user.id,
          reviewedAt: new Date(),
          reviewMessage: reason,
        },
      });
      await tx.orderEvent.create({
        data: {
          orderId: item.orderId,
          kind: "note.artwork_waived",
          message: `No file needed for ${item.productName} (${slot.label}) — ${reason}`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "artwork.waived",
        { type: "artwork", id: row.id },
        { after: { order: item.order.orderNumber, slot: slot.label, reason } },
        tx,
      );
    }, TX);
    return this.itemView(await this.item(orderItemId));
  }

  // ------------------------------------------------------------------ opening files

  async fileUrl(actor: StaffContext, id: string, mode: "download" | "preview", ctx: AuditContext) {
    const v = await this.row(id);
    if (!v.storageKey) throw new ProblemException(404, "FILE_NOT_FOUND", "There's no file for this version");
    // Only photos are shown in the browser. SVG, PDF and CDR are always saved, never opened inline.
    if (mode === "preview" && !["png", "jpg"].includes(v.detectedType ?? ""))
      throw new ProblemException(422, "NO_PREVIEW", "This file type has no preview. Download it instead");
    const url = await this.storage.downloadUrl("artwork", v.storageKey, { download: mode === "download" });
    if (mode === "download")
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "artwork.downloaded",
        { type: "artwork", id },
        { after: { file: v.fileName, scan: v.scanStatus } },
      );
    return { url };
  }

  // ------------------------------------------------------------------ review

  async review(
    actor: StaffContext,
    id: string,
    input: {
      decision: "APPROVE" | "REVISION" | "REJECT";
      reasonCodes?: ReasonCode[];
      message?: string;
      openedInEditor?: boolean;
      notify?: boolean;
      startJob?: { dueOn?: string; station?: string };
    },
    ctx: AuditContext,
  ) {
    if (input.startJob && !actor.permissions.has("production.write"))
      throw new ProblemException(
        403,
        "FORBIDDEN",
        "Your role can't start production jobs",
        "Approve the file without the job; production can start it from their board.",
      );
    const v = await this.row(id);
    if (v.status !== "IN_REVIEW")
      throw new ProblemException(409, "NOT_IN_REVIEW", "This file has already been reviewed or replaced");
    const item = await this.item(v.orderItemId);
    this.assertOpen(item, "staff", v.slotKey);
    const approve = input.decision === "APPROVE";
    const reasons = input.reasonCodes ?? [];
    const message = input.message?.trim() || null;
    if (approve && v.detectedType === "cdr" && !input.openedInEditor)
      throw new ProblemException(
        400,
        "OPEN_IN_CORELDRAW",
        "Open the file in CorelDRAW and tick the box before approving it",
      );
    if (!approve && !reasons.length && (message ?? "").length < 5)
      throw new ProblemException(
        400,
        "REASON_REQUIRED",
        "Choose a reason or write a message so the customer knows why",
      );
    const status = approve ? "APPROVED" : input.decision === "REVISION" ? "REVISION_REQUESTED" : "REJECTED";
    const what = `${item.productName} (${v.slotLabel})`;
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.artworkVersion.updateMany({
        where: { id, status: "IN_REVIEW" },
        data: {
          status,
          reviewedById: actor.user.id,
          reviewedAt: new Date(),
          reasonCodes: approve ? [] : reasons,
          reviewMessage: message,
          openedInEditor: input.openedInEditor ?? false,
        },
      });
      if (!count) throw new ProblemException(409, "NOT_IN_REVIEW", "Someone else has just reviewed this file");
      await tx.orderEvent.create({
        data: {
          orderId: item.orderId,
          kind: `artwork.${status.toLowerCase()}`,
          message: approve
            ? `Artwork approved for ${what}`
            : status === "REVISION_REQUESTED"
              ? `Artwork change requested for ${what}`
              : `Artwork can't be printed for ${what}`,
          actorKind: "staff",
          actorId: actor.user.id,
        },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        `artwork.${status.toLowerCase()}`,
        { type: "artwork", id },
        {
          after: {
            order: item.order.orderNumber,
            slot: v.slotLabel,
            version: v.version,
            reasons,
            message,
            openedInEditor: input.openedInEditor ?? false,
          },
        },
        tx,
      );
    }, TX);

    let job: { id: string; number: string } | null = null;
    let jobProblem: string | null = null;
    if (approve && input.startJob) {
      try {
        const created = await this.production.start(actor, { orderItemId: item.id, ...input.startJob }, ctx);
        job = { id: created.id, number: created.number };
      } catch (e) {
        if (!(e instanceof ProblemException)) throw e;
        jobProblem = (e.getResponse() as { title: string }).title;
      }
    }
    const emailed = input.notify === false ? false : await this.tellCustomer(actor, item, v, status, reasons, message);
    return { ...(await this.get(id)), created: job, jobProblem, emailed };
  }

  private async tellCustomer(
    actor: StaffContext,
    item: ItemRow,
    v: ArtworkVersion,
    status: "APPROVED" | "REVISION_REQUESTED" | "REJECTED",
    reasons: ReasonCode[],
    message: string | null,
  ) {
    const contact = item.order.contact as { name?: string; email?: string | null };
    if (!contact.email) return false;
    const about = {
      name: contact.name ?? "",
      orderNumber: item.order.orderNumber,
      product: item.productName,
      slot: v.slotLabel,
    };
    const send = (email: ReturnType<typeof artworkApproved>) =>
      this.email.send({
        ...email,
        from: "noreply",
        replyToTeam: "support",
        to: contact.email!,
        idempotencyKey: `artwork-${status.toLowerCase()}/${v.id}`,
      });
    if (status === "APPROVED") return send(artworkApproved(about));
    const link = await this.newLink(item.orderId, actor.user.id);
    const details = { ...about, ...link, reasons: reasons.map((r) => REASONS[r]), note: message };
    return send(status === "REVISION_REQUESTED" ? artworkRevision(details) : artworkRejected(details));
  }

  // ------------------------------------------------------------------ the customer's upload page

  private async newLink(orderId: string, staffId: string) {
    const token = randomToken();
    const expiresAt = new Date(Date.now() + LINK_DAYS * 86400_000);
    await this.prisma.artworkLink.create({
      data: { tokenHash: sha256(token), orderId, createdById: staffId, expiresAt },
    });
    return { url: `${storefrontUrl()}/artwork/${token}`, expiresAt };
  }

  /** Creates a private upload link; emails it when asked, otherwise staff share it themselves. */
  async createLink(actor: StaffContext, orderId: string, send: boolean, ctx: AuditContext) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { items: { include: artworkItemInclude } },
    });
    if (!order) throw new ProblemException(404, "NOT_FOUND", "Order not found");
    if (["CANCELLED", "DELIVERED"].includes(order.status))
      throw new ProblemException(409, "ORDER_CLOSED", "This order is closed");
    if (!this.storage.ready("artwork"))
      throw new ProblemException(503, "STORAGE_NOT_READY", "File storage isn't connected yet");
    const contact = order.contact as { name?: string; email?: string | null };
    if (send && !contact.email)
      throw new ProblemException(
        422,
        "NO_EMAIL",
        "This order has no email address. Copy the link and send it yourself",
      );
    const link = await this.newLink(orderId, actor.user.id);
    const items = order.items.filter((i) => i.status === "ACTIVE" && !artworkState(i).ready).map((i) => i.productName);
    const emailed =
      send &&
      (await this.email.send({
        ...artworkLink({ name: contact.name ?? "", orderNumber: order.orderNumber, items, ...link }),
        from: "noreply",
        replyToTeam: "support",
        to: contact.email!,
      }));
    await this.audit.record(
      { ...ctx, actorId: actor.user.id },
      "artwork.link_created",
      { type: "order", id: orderId },
      { after: { order: order.orderNumber, emailed, expiresAt: link.expiresAt } },
    );
    return { ...link, emailed };
  }

  async revokeLinks(actor: StaffContext, orderId: string, ctx: AuditContext) {
    const { count } = await this.prisma.artworkLink.updateMany({
      where: { orderId, revokedAt: null, expiresAt: { gt: new Date() } },
      data: { revokedAt: new Date() },
    });
    await this.audit.record(
      { ...ctx, actorId: actor.user.id },
      "artwork.links_revoked",
      { type: "order", id: orderId },
      { after: { links: count } },
    );
    return { revoked: count };
  }

  private async byToken(token: string) {
    const link = await this.prisma.artworkLink.findUnique({
      where: { tokenHash: sha256(token) },
      include: { order: { select: { id: true, orderNumber: true, status: true, userId: true } } },
    });
    if (!link || link.revokedAt || link.expiresAt < new Date() || link.order.status === "CANCELLED")
      throw new ProblemException(
        404,
        "LINK_INVALID",
        "This upload link has expired or isn't valid",
        "Reply to our email or contact support for a new link.",
      );
    return link;
  }

  /** What the customer sees: their files and decisions only — no prices, address or staff names. */
  async customerPage(token: string) {
    const link = await this.byToken(token);
    const items = await this.prisma.orderItem.findMany({
      where: { orderId: link.order.id, status: "ACTIVE" },
      include: { ...artworkItemInclude, job: { select: { id: true } } },
      orderBy: { id: "asc" },
    });
    return {
      orderNumber: link.order.orderNumber,
      expiresAt: link.expiresAt,
      storageReady: this.storage.ready("artwork"),
      items: items.map((i) => ({
        id: i.id,
        product: i.productName,
        quantity: i.quantity,
        spec: specText(i.specSnapshot),
        slots: slotStates(i).map((s) => {
          const latest = s.versions[0];
          const shown = latest && latest.status !== "WAIVED" ? latest : undefined;
          return {
            key: s.key,
            label: s.label,
            printArea: s.printArea,
            bleedMm: s.bleedMm,
            safeMm: s.safeMm,
            acceptedTypes: s.acceptedTypes,
            maxMb: s.maxMb,
            status: s.status,
            canUpload: !i.job && !isCleared(s.status),
            file: shown ? { name: shown.fileName, version: shown.version, submittedAt: shown.submittedAt } : null,
            warnings: shown ? ((shown.checks as Checks).warnings ?? []).filter((w) => w.code !== "MANUAL_REVIEW") : [],
            reasons: shown?.reasonCodes.map((c) => REASONS[c as ReasonCode] ?? c) ?? [],
            message: shown && ["REVISION_REQUESTED", "REJECTED"].includes(shown.status) ? shown.reviewMessage : null,
          };
        }),
      })),
    };
  }

  async customerStart(
    token: string,
    input: { orderItemId: string; slotKey: string; fileName: string; sizeBytes: number; note?: string },
  ) {
    const link = await this.byToken(token);
    const item = await this.item(input.orderItemId);
    if (item.orderId !== link.order.id) throw new ProblemException(404, "ITEM_NOT_FOUND", "Order item not found");
    // A private link still can't be used to fill the store.
    const recent = await this.prisma.artworkVersion.count({
      where: {
        orderItem: { orderId: link.order.id },
        uploadedByKind: "customer",
        createdAt: { gt: new Date(Date.now() - 3600_000) },
      },
    });
    if (recent >= 30)
      throw new ProblemException(429, "TOO_MANY_UPLOADS", "Too many uploads in the last hour", "Try again later.");
    return this.startUpload(input, { kind: "customer", id: link.order.userId });
  }

  async customerComplete(token: string, uploadId: string) {
    const link = await this.byToken(token);
    const v = await this.completeUpload(uploadId, { kind: "customer", id: link.order.userId }, {}, link.order.id);
    return { status: v.status, version: v.version, checks: { warnings: v.checks.warnings, failure: v.checks.failure } };
  }
}
