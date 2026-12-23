import { Injectable } from "@nestjs/common";
import type { StaffContext } from "../auth/auth.service";
import { dayStart, istDay } from "../commerce/coupons.service";
import { PrismaService } from "../prisma/prisma.service";

const DAY = 24 * 3600_000;
export type Hit = { type: string; id: string; title: string; detail: string; path: string };
export type Alert = { key: string; path: string; title: string; count: number; oldestAt: Date | null; urgent: boolean };

/** The top bar: search across modules, and what is waiting for this person. */
@Injectable()
export class WorkspaceService {
  constructor(private readonly prisma: PrismaService) {}

  /** Finds records by number, name, phone or tracking number, only in modules the person can open. */
  async search(s: StaffContext, q: string): Promise<Hit[]> {
    const can = (key: string) => s.permissions.has(key);
    const text = { contains: q, mode: "insensitive" as const };
    const digits = q.replace(/\D/g, "");
    const phone = digits.length >= 4 ? { contains: digits } : null;
    const take = 5;
    const name = (o: { companyName: string | null; contact: unknown }) =>
      o.companyName ?? (o.contact as { name?: string }).name ?? "";
    const groups = await Promise.all([
      can("orders.read")
        ? this.prisma.order
            .findMany({
              where: {
                OR: [
                  { orderNumber: text },
                  { companyName: text },
                  { user: { name: text } },
                  ...(phone ? [{ user: { phoneE164: phone } }] : []),
                ],
              },
              orderBy: { placedAt: "desc" },
              take,
            })
            .then((rows) =>
              rows.map((o) => ({
                type: "Order",
                id: o.id,
                title: o.orderNumber,
                detail: name(o),
                path: `/orders?order=${o.id}`,
              })),
            )
        : [],
      can("quotes.read")
        ? this.prisma.quote
            .findMany({
              where: {
                OR: [{ number: text }, { companyName: text }, { contact: { path: ["name"], string_contains: q } }],
              },
              orderBy: { createdAt: "desc" },
              take,
            })
            .then((rows) =>
              rows.map((r) => ({
                type: "Quotation",
                id: r.id,
                title: r.number,
                detail: name(r),
                path: `/quotations?quote=${r.id}`,
              })),
            )
        : [],
      can("customers.read")
        ? this.prisma.user
            .findMany({
              where: {
                kind: "CUSTOMER",
                OR: [{ name: text }, { email: text }, ...(phone ? [{ phoneE164: phone }] : [])],
              },
              orderBy: { createdAt: "desc" },
              take,
            })
            .then((rows) =>
              rows.map((u) => ({
                type: "Customer",
                id: u.id,
                title: u.name ?? "Customer",
                detail: u.phoneE164 ?? u.email ?? "",
                path: `/customers?customer=${u.id}`,
              })),
            )
        : [],
      can("customers.read")
        ? this.prisma.company.findMany({ where: { OR: [{ name: text }, { gstin: text }] }, take }).then((rows) =>
            rows.map((c) => ({
              type: "Company",
              id: c.id,
              title: c.name,
              detail: c.gstin ?? "",
              path: `/customers?company=${c.id}`,
            })),
          )
        : [],
      can("production.read")
        ? this.prisma.productionJob
            .findMany({
              where: { OR: [{ number: text }] },
              include: { orderItem: { select: { productName: true } }, order: { select: { orderNumber: true } } },
              take,
            })
            .then((rows) =>
              rows.map((j) => ({
                type: "Job",
                id: j.id,
                title: j.number,
                detail: `${j.orderItem.productName} · ${j.order.orderNumber}`,
                path: "/production",
              })),
            )
        : [],
      can("shipments.read")
        ? this.prisma.shipment
            .findMany({
              where: { OR: [{ number: text }, { awb: text }] },
              include: { order: { select: { orderNumber: true } } },
              take,
            })
            .then((rows) =>
              rows.map((x) => ({
                type: "Shipment",
                id: x.id,
                title: x.number,
                detail: [x.order.orderNumber, x.awb].filter(Boolean).join(" · "),
                path: `/shipments?shipment=${x.id}`,
              })),
            )
        : [],
      can("invoices.read")
        ? this.prisma.invoice
            .findMany({ where: { number: text }, include: { order: { select: { orderNumber: true } } }, take })
            .then((rows) =>
              rows.map((i) => ({
                type: i.type === "INVOICE" ? "Invoice" : "Credit note",
                id: i.id,
                title: i.number,
                detail: i.order.orderNumber,
                path: `/invoices?invoice=${i.id}`,
              })),
            )
        : [],
      can("catalogue.read")
        ? this.prisma.product
            .findMany({ where: { OR: [{ name: text }, { slug: text }] }, orderBy: { sort: "asc" }, take })
            .then((rows) =>
              rows.map((p) => ({
                type: "Product",
                id: p.id,
                title: p.name,
                detail: p.isVisible ? "On the website" : "Hidden",
                path: `/catalogue?product=${p.id}`,
              })),
            )
        : [],
    ]);
    return groups.flat();
  }

  /**
   * Work waiting right now, worked out from the records themselves: an item disappears
   * when the work is done, so nothing has to be marked as read.
   */
  async alerts(s: StaffContext, now = new Date()): Promise<Alert[]> {
    const can = (key: string) => s.permissions.has(key);
    const today = dayStart(istDay(now)!);
    const out: Alert[] = [];
    const add = (a: Omit<Alert, "urgent"> & { urgent?: boolean }) => {
      if (a.count > 0) out.push({ urgent: false, ...a });
    };
    const old = (at: Date | null | undefined, hours: number) => !!at && now.getTime() - at.getTime() > hours * 3600_000;
    const tasks: Promise<void>[] = [];
    if (can("artwork.read"))
      tasks.push(
        this.prisma.artworkVersion
          .aggregate({
            where: { status: "IN_REVIEW", orderItem: { status: "ACTIVE" } },
            _count: { _all: true },
            _min: { submittedAt: true },
          })
          .then((r) =>
            add({
              key: "artwork",
              path: "/artwork",
              title: "Artwork files to review",
              count: r._count._all,
              oldestAt: r._min.submittedAt,
              urgent: old(r._min.submittedAt, 24),
            }),
          ),
      );
    if (can("quotes.read"))
      tasks.push(
        this.prisma.quote
          .aggregate({
            where: { status: { in: ["REQUESTED", "UNDER_REVIEW", "CLARIFICATION"] } },
            _count: { _all: true },
            _min: { createdAt: true },
          })
          .then((r) =>
            add({
              key: "quotes",
              path: "/quotations",
              title: "Quotations to answer",
              count: r._count._all,
              oldestAt: r._min.createdAt,
              urgent: old(r._min.createdAt, 24),
            }),
          ),
        this.prisma.quote.count({ where: { status: "ACCEPTED" } }).then((count) =>
          add({
            key: "quotes-accepted",
            path: "/quotations",
            title: "Accepted quotations to turn into orders",
            count,
            oldestAt: null,
          }),
        ),
      );
    if (can("payments.read"))
      tasks.push(
        this.prisma.payment
          .count({ where: { status: "FAILED", failedAt: { gte: new Date(now.getTime() - DAY) } } })
          .then((count) =>
            add({
              key: "payments-failed",
              path: "/payments",
              title: "Payments failed in the last day",
              count,
              oldestAt: null,
            }),
          ),
        ...(["REQUESTED", "APPROVED"] as const).map((status) =>
          this.prisma.refund
            .aggregate({ where: { status }, _count: { _all: true }, _min: { createdAt: true } })
            .then((r) =>
              add({
                key: `refunds-${status.toLowerCase()}`,
                path: "/payments",
                title: status === "REQUESTED" ? "Refunds to approve" : "Approved refunds to pay back",
                count: r._count._all,
                oldestAt: r._min.createdAt,
                urgent: old(r._min.createdAt, 48),
              }),
            ),
        ),
      );
    if (can("production.read"))
      tasks.push(
        this.prisma.productionJob.count({ where: { status: { not: "DONE" }, dueOn: { lt: today } } }).then((count) =>
          add({
            key: "jobs-overdue",
            path: "/production",
            title: "Jobs past their due date",
            count,
            oldestAt: null,
            urgent: true,
          }),
        ),
      );
    if (can("production.read"))
      tasks.push(
        this.prisma.productionJob
          .count({ where: { status: "QUALITY_CHECK" } })
          .then((count) =>
            add({ key: "qc", path: "/qc", title: "Jobs waiting for a quality check", count, oldestAt: null }),
          ),
      );
    if (can("shipments.read"))
      tasks.push(
        this.prisma.shipment.count({ where: { status: "EXCEPTION" } }).then((count) =>
          add({
            key: "shipment-problems",
            path: "/shipments",
            title: "Deliveries with a problem",
            count,
            oldestAt: null,
            urgent: true,
          }),
        ),
        this.prisma.order
          .count({ where: { status: "READY_TO_DISPATCH" } })
          .then((count) =>
            add({ key: "ready", path: "/shipments", title: "Orders ready to dispatch", count, oldestAt: null }),
          ),
      );
    if (can("orders.read"))
      tasks.push(
        this.prisma.order
          .count({
            where: { onHold: true, holdReviewOn: { lte: today }, status: { notIn: ["CANCELLED", "DELIVERED"] } },
          })
          .then((count) =>
            add({
              key: "holds",
              path: "/orders",
              title: "Orders on hold that are due a review",
              count,
              oldestAt: null,
            }),
          ),
      );
    await Promise.all(tasks);
    return out.sort((a, b) => Number(b.urgent) - Number(a.urgent) || b.count - a.count);
  }
}
