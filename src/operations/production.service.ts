import { Injectable, Optional } from "@nestjs/common";
import type { JobStatus, Prisma } from "@prisma/client";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { artworkItemInclude, artworkState } from "../artwork/artwork-slots";
import { ProblemException } from "../common/problem";
import { EmailService } from "../email/email.service";
import { productionStarted } from "../email/order-templates";
import { PrismaService } from "../prisma/prisma.service";

/** Forward and one-step-back moves on the production board. QC decides the way out of QUALITY_CHECK. */
const MOVES: Record<JobStatus, JobStatus[]> = {
  QUEUED: ["PRINTING"],
  PRINTING: ["FINISHING", "QUEUED"],
  FINISHING: ["QUALITY_CHECK", "PRINTING"],
  QUALITY_CHECK: ["FINISHING"],
  DONE: [],
};

/**
 * Default quality checklist. It is generic on purpose: the business hasn't supplied
 * per-product checklists yet. Every point must be ticked to pass.
 */
export const QC_CHECKLIST = [
  { key: "quantity", label: "Quantity matches the order" },
  { key: "spec", label: "Size, material and options match the order" },
  { key: "print", label: "Print quality: colour, position and no smudges, cracks or misregistration" },
  { key: "finish", label: "Finishing and cutting are clean" },
  { key: "packing", label: "Packed and labelled with the order number" },
] as const;

const jobInclude = {
  order: { select: { id: true, orderNumber: true, onHold: true, status: true, contact: true, companyName: true } },
  orderItem: {
    select: {
      id: true,
      productName: true,
      quantity: true,
      specSnapshot: true,
      status: true,
      product: { select: { qcChecklist: true } },
    },
  },
} satisfies Prisma.ProductionJobInclude;
type JobRow = Prisma.ProductionJobGetPayload<{ include: typeof jobInclude }>;

type Spec = { options?: { label: string; choices: { label: string }[] }[]; sizes?: Record<string, number> | null };
const specText = (snapshot: unknown) => {
  const spec = (snapshot ?? {}) as Spec;
  const options = (spec.options ?? []).map((o) => o.choices.map((c) => c.label).join(" + ")).filter(Boolean);
  const sizes = spec.sizes ? Object.entries(spec.sizes).map(([k, v]) => `${k}:${v}`) : [];
  return [...options, ...(sizes.length ? [sizes.join(" ")] : [])].join(" · ");
};

/** The standard points plus the product's own (set on the product in the catalogue). */
const checksOf = (j: JobRow): { key: string; label: string }[] => [
  ...QC_CHECKLIST,
  ...(j.orderItem.product?.qcChecklist ?? []).map((label) => ({ key: label, label })),
];

/** AD-PRD-01/02, AD-QC-01 · Production jobs and quality control. */
@Injectable()
export class ProductionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly email?: EmailService,
  ) {}

  private view(j: JobRow) {
    return {
      id: j.id,
      number: j.number,
      status: j.status,
      station: j.station,
      dueOn: j.dueOn,
      onCredit: j.onCredit,
      artworkNote: j.artworkNote,
      qcFailCount: j.qcFailCount,
      qcNotes: j.qcNotes,
      qcChecklist: j.qcChecklist,
      checks: checksOf(j),
      qcPassedAt: j.qcPassedAt,
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
      nextStatuses: j.order.onHold ? [] : MOVES[j.status],
      product: j.orderItem.productName,
      quantity: j.orderItem.quantity,
      spec: specText(j.orderItem.specSnapshot),
      order: {
        id: j.order.id,
        number: j.order.orderNumber,
        onHold: j.order.onHold,
        customer: j.order.companyName ?? (j.order.contact as { name: string }).name,
      },
    };
  }

  /** Does the customer belong to a company with approved credit terms? */
  private async hasCredit(userId: string) {
    return (await this.prisma.companyMember.count({ where: { userId, company: { creditEnabled: true } } })) > 0;
  }

  /** An unpaid order can start only for a customer whose company has approved credit terms. */
  async canStartUnpaid(order: { status: string; userId: string }) {
    return order.status === "AWAITING_PAYMENT" && (await this.hasCredit(order.userId));
  }

  /** The board: order items that can start, and every job that isn't long finished. */
  async board() {
    const [jobs, candidates] = await Promise.all([
      this.prisma.productionJob.findMany({
        where: {
          OR: [{ status: { not: "DONE" } }, { updatedAt: { gt: new Date(Date.now() - 14 * 86400_000) } }],
        },
        orderBy: [{ dueOn: { sort: "asc", nulls: "last" } }, { createdAt: "asc" }],
        include: jobInclude,
        take: 500,
      }),
      this.prisma.orderItem.findMany({
        where: {
          status: "ACTIVE",
          job: null,
          order: { status: { in: ["PAID", "IN_PRODUCTION", "AWAITING_PAYMENT"] } },
        },
        orderBy: { order: { placedAt: "asc" } },
        include: { ...artworkItemInclude, order: true },
        take: 300,
      }),
    ]);
    const startable = [];
    for (const item of candidates) {
      const unpaid = item.order.status === "AWAITING_PAYMENT";
      // Unpaid orders only wait here when the customer's company has approved credit terms.
      if (unpaid && !(await this.hasCredit(item.order.userId))) continue;
      startable.push({
        orderItemId: item.id,
        product: item.productName,
        quantity: item.quantity,
        spec: specText(item.specSnapshot),
        onCredit: unpaid,
        artwork: artworkState(item),
        order: {
          id: item.order.id,
          number: item.order.orderNumber,
          onHold: item.order.onHold,
          customer: item.order.companyName ?? (item.order.contact as { name: string }).name,
          paidAt: item.order.paidAt,
        },
      });
    }
    return { startable, jobs: jobs.map((j) => this.view(j)), checklist: QC_CHECKLIST };
  }

  async job(id: string) {
    const j = await this.prisma.productionJob.findUnique({ where: { id }, include: jobInclude });
    if (!j) throw new ProblemException(404, "JOB_NOT_FOUND", "Job not found");
    return this.view(j);
  }

  /**
   * Starts a job for one order item. Gates: the order is paid (or its company has credit
   * terms), isn't on hold or cancelled, and every artwork slot has an approved file.
   */
  async start(
    actor: StaffContext,
    input: { orderItemId: string; artworkNote?: string; dueOn?: string; station?: string },
    ctx: AuditContext,
  ) {
    const item = await this.prisma.orderItem.findUnique({
      where: { id: input.orderItemId },
      include: { ...artworkItemInclude, order: true, job: true },
    });
    if (!item) throw new ProblemException(404, "ITEM_NOT_FOUND", "Order item not found");
    if (item.job) throw new ProblemException(409, "JOB_EXISTS", `This item already has job ${item.job.number}`);
    if (item.status !== "ACTIVE") throw new ProblemException(409, "ITEM_CANCELLED", "This item was cancelled");
    const { order } = item;
    if (order.onHold) throw new ProblemException(409, "ORDER_ON_HOLD", "This order is on hold. Release it first");
    const unpaid = order.status === "AWAITING_PAYMENT";
    if (unpaid && !(await this.hasCredit(order.userId)))
      throw new ProblemException(
        409,
        "PAYMENT_REQUIRED",
        "This order isn't paid",
        "Production starts after payment, unless the customer's company has approved credit terms.",
      );
    if (!unpaid && order.status !== "PAID" && order.status !== "IN_PRODUCTION")
      throw new ProblemException(
        409,
        "ORDER_NOT_READY",
        `A ${order.status.toLowerCase()} order can't start production`,
      );
    const artwork = artworkState(item);
    if (!artwork.ready)
      throw new ProblemException(
        409,
        "ARTWORK_NOT_APPROVED",
        "The artwork isn't approved yet",
        `Waiting for: ${artwork.slots
          .filter((x) => x.status !== "APPROVED" && x.status !== "WAIVED")
          .map((x) => x.label)
          .join(", ")}. Approve the files in Artwork review, or mark them as not needed.`,
      );
    const job = await this.prisma.$transaction(
      async (tx) => {
        const seq = await tx.counter.upsert({
          where: { key: "job" },
          update: { last: { increment: 1 } },
          create: { key: "job", last: 1 },
        });
        const created = await tx.productionJob.create({
          data: {
            number: `J-${String(seq.last).padStart(4, "0")}`,
            orderId: order.id,
            orderItemId: item.id,
            station: input.station || null,
            dueOn: input.dueOn ? new Date(input.dueOn) : null,
            artworkNote: input.artworkNote || null,
            startedById: actor.user.id,
            onCredit: unpaid,
          },
        });
        if (order.status !== "IN_PRODUCTION")
          await tx.order.update({ where: { id: order.id }, data: { status: "IN_PRODUCTION" } });
        await tx.orderEvent.create({
          data: {
            orderId: order.id,
            kind: "production.started",
            message: `Job ${created.number} started for ${item.productName}${unpaid ? " (on credit terms)" : ""}`,
            actorKind: "staff",
            actorId: actor.user.id,
          },
        });
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          "production.job_started",
          { type: "job", id: created.id },
          {
            after: {
              number: created.number,
              order: order.orderNumber,
              onCredit: unpaid,
              artworkNote: input.artworkNote,
            },
          },
          tx,
        );
        return created;
      },
      { timeout: 20_000 },
    );
    const contact = order.contact as { name?: string; email?: string | null };
    if (contact.email)
      await this.email?.send({
        ...productionStarted({
          name: contact.name ?? "",
          orderNumber: order.orderNumber,
          product: item.productName,
        }),
        from: "noreply",
        replyToTeam: "support",
        to: contact.email,
        idempotencyKey: `production-started/${job.id}`,
      });
    return this.job(job.id);
  }

  private async movable(id: string) {
    const j = await this.prisma.productionJob.findUnique({ where: { id }, include: jobInclude });
    if (!j) throw new ProblemException(404, "JOB_NOT_FOUND", "Job not found");
    if (j.order.onHold)
      throw new ProblemException(
        409,
        "ORDER_ON_HOLD",
        "This order is on hold. Production is paused until it's released",
      );
    return j;
  }

  async move(
    actor: StaffContext,
    id: string,
    input: { status: JobStatus; station?: string | null },
    ctx: AuditContext,
  ) {
    const j = await this.movable(id);
    if (input.status !== j.status && !MOVES[j.status].includes(input.status))
      throw new ProblemException(
        409,
        "MOVE_NOT_ALLOWED",
        j.status === "QUALITY_CHECK"
          ? "Quality control decides whether this job passes"
          : `A job in ${j.status.toLowerCase()} can't move to ${input.status.toLowerCase().replace("_", " ")}`,
      );
    await this.prisma.productionJob.update({
      where: { id },
      data: { status: input.status, station: input.station === undefined ? undefined : input.station || null },
    });
    await this.audit.record(
      { ...ctx, actorId: actor.user.id },
      "production.job_moved",
      { type: "job", id },
      { before: { status: j.status, station: j.station }, after: input },
    );
    return this.job(id);
  }

  /** Jobs waiting for a quality check. */
  async qcQueue() {
    const jobs = await this.prisma.productionJob.findMany({
      where: { status: "QUALITY_CHECK" },
      orderBy: { updatedAt: "asc" },
      include: jobInclude,
    });
    return { jobs: jobs.map((j) => this.view(j)), checklist: QC_CHECKLIST };
  }

  /**
   * Pass → the job is done; when every active item of the order is done the order is ready to dispatch.
   * Fail → back to printing with a note (AD-QC-01b).
   */
  async qc(
    actor: StaffContext,
    id: string,
    input: { result: "PASS" | "FAIL"; checklist: Record<string, boolean>; notes?: string },
    ctx: AuditContext,
  ) {
    const j = await this.movable(id);
    if (j.status !== "QUALITY_CHECK")
      throw new ProblemException(409, "NOT_IN_QC", "This job isn't waiting for a quality check");
    const checklist = Object.fromEntries(checksOf(j).map((c) => [c.key, input.checklist[c.key] === true]));
    if (input.result === "PASS" && Object.values(checklist).some((v) => !v))
      throw new ProblemException(400, "CHECKLIST_INCOMPLETE", "Tick every point to pass, or fail the job with a note");
    if (input.result === "FAIL" && (input.notes ?? "").trim().length < 5)
      throw new ProblemException(400, "NOTES_REQUIRED", "Say what went wrong so production can fix it");
    await this.prisma.$transaction(
      async (tx) => {
        const pass = input.result === "PASS";
        await tx.productionJob.update({
          where: { id },
          data: {
            status: pass ? "DONE" : "PRINTING",
            qcChecklist: checklist,
            qcNotes: input.notes?.trim() || null,
            qcFailCount: pass ? undefined : { increment: 1 },
            qcPassedById: pass ? actor.user.id : null,
            qcPassedAt: pass ? new Date() : null,
          },
        });
        await tx.orderEvent.create({
          data: {
            orderId: j.order.id,
            kind: pass ? "qc.passed" : "qc.failed",
            message: pass
              ? `Job ${j.number} passed quality control`
              : `Job ${j.number} failed quality control — sent back to printing`,
            actorKind: "staff",
            actorId: actor.user.id,
            detail: input.notes ? { notes: input.notes } : undefined,
          },
        });
        if (pass) {
          const remaining = await tx.orderItem.count({
            where: { orderId: j.order.id, status: "ACTIVE", OR: [{ job: null }, { job: { status: { not: "DONE" } } }] },
          });
          if (remaining === 0 && j.order.status === "IN_PRODUCTION") {
            await tx.order.update({ where: { id: j.order.id }, data: { status: "READY_TO_DISPATCH" } });
            await tx.orderEvent.create({
              data: {
                orderId: j.order.id,
                kind: "order.ready_to_dispatch",
                message: "All items passed quality control — ready to dispatch",
                actorKind: "system",
              },
            });
          }
        }
        await this.audit.record(
          { ...ctx, actorId: actor.user.id },
          pass ? "qc.passed" : "qc.failed",
          { type: "job", id },
          { after: { checklist, notes: input.notes ?? null } },
          tx,
        );
      },
      { timeout: 20_000 },
    );
    return this.job(id);
  }
}
