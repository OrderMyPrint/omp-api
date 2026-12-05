import { Injectable } from "@nestjs/common";
import type { Coupon, CouponScope, CouponType, Prisma } from "@prisma/client";
import Decimal from "decimal.js";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { ProblemException } from "../common/problem";
import { PrismaService } from "../prisma/prisma.service";

const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
const money = (d: Decimal.Value) => new D(d).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const fmt = (d: Decimal.Value | Prisma.Decimal | null | undefined) =>
  d === null || d === undefined ? null : new D(d.toString()).toFixed(2);

type Db = Prisma.TransactionClient | PrismaService;

/** One priced cart line, as the coupon sees it. */
export type CouponLine = { productId: string; categoryId: string; subtotal: string; gstRate: string; gst: string };

export type CouponOutcome =
  | { ok: true; coupon: Coupon; code: string; discount: string; lines: { discount: string; gst: string }[] }
  | { ok: false; code: string; message: string };

/** India Standard Time date (YYYY-MM-DD) ↔ the instant the day starts / ends. */
const IST = "+05:30";
export const dayStart = (day: string) => new Date(`${day}T00:00:00.000${IST}`);
export const dayEnd = (day: string) => new Date(`${day}T23:59:59.999${IST}`);
export const istDay = (at: Date | null) =>
  at ? new Date(at.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10) : null;
const rupees = (d: Decimal.Value) => `₹${new D(d).toFixed(2).replace(/\.00$/, "")}`;

export type CouponStatus = "ACTIVE" | "SCHEDULED" | "EXPIRED" | "USED_UP" | "INACTIVE";
export function couponStatus(
  c: Pick<Coupon, "active" | "startsAt" | "endsAt" | "maxUses">,
  uses: number,
  now = new Date(),
) {
  if (!c.active) return "INACTIVE" as const;
  if (c.startsAt && c.startsAt > now) return "SCHEDULED" as const;
  if (c.endsAt && c.endsAt < now) return "EXPIRED" as const;
  if (c.maxUses !== null && uses >= c.maxUses) return "USED_UP" as const;
  return "ACTIVE" as const;
}

/**
 * The discount a coupon gives on these lines. It comes off the pre-tax subtotal of the lines in
 * scope (catalogue doc §4.3), is shared across them in proportion to their subtotals (the last
 * line takes the rounding remainder), and GST is then charged on each line's discounted subtotal
 * at that line's rate, rounded HALF-UP to ₹0.01 like the pricing engine (CA to confirm, D-28).
 */
export function applyCoupon(
  coupon: Pick<Coupon, "type" | "value" | "scope" | "categoryId" | "productId" | "minSubtotal" | "maxDiscount">,
  lines: CouponLine[],
): { ok: true; discount: string; lines: { discount: string; gst: string }[] } | { ok: false; message: string } {
  const subtotal = lines.reduce((s, l) => s.plus(l.subtotal), new D(0));
  if (coupon.minSubtotal && subtotal.lt(coupon.minSubtotal.toString()))
    return {
      ok: false,
      message: `This coupon needs an order of at least ${rupees(coupon.minSubtotal.toString())} before GST`,
    };
  const inScope = lines.map(
    (l) =>
      coupon.scope === "ALL" ||
      (coupon.scope === "CATEGORY" && l.categoryId === coupon.categoryId) ||
      (coupon.scope === "PRODUCT" && l.productId === coupon.productId),
  );
  const eligible = lines.reduce((s, l, i) => (inScope[i] ? s.plus(l.subtotal) : s), new D(0));
  if (eligible.lte(0)) return { ok: false, message: "This coupon doesn't apply to the items in your cart" };

  let discount =
    coupon.type === "PERCENT"
      ? money(eligible.times(coupon.value.toString()).div(100))
      : D.min(new D(coupon.value.toString()), eligible);
  if (coupon.type === "PERCENT" && coupon.maxDiscount) discount = D.min(discount, coupon.maxDiscount.toString());
  discount = money(discount);

  const lastEligible = inScope.lastIndexOf(true);
  let given = new D(0);
  const out = lines.map((l, i) => {
    if (!inScope[i] || discount.isZero()) return { discount: "0.00", gst: new D(l.gst).toFixed(2) };
    const share = i === lastEligible ? discount.minus(given) : money(discount.times(l.subtotal).div(eligible));
    given = given.plus(share);
    const gst = money(new D(l.subtotal).minus(share).times(l.gstRate).div(100));
    return { discount: share.toFixed(2), gst: gst.toFixed(2) };
  });
  return { ok: true, discount: discount.toFixed(2), lines: out };
}

const normalise = (code: string) => code.trim().toUpperCase();

export type CouponInput = {
  code: string;
  type: CouponType;
  value: string;
  scope: CouponScope;
  categoryId?: string | null;
  productId?: string | null;
  minSubtotal?: string | null;
  maxDiscount?: string | null;
  maxUses?: number | null;
  perCustomerLimit?: number | null;
  startsOn?: string | null;
  endsOn?: string | null;
  active: boolean;
  notes?: string | null;
};

/** Coupons (AD-CPN-01/01b): staff management, and the server-side check at cart and checkout. */
@Injectable()
export class CouponsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /** Redemptions that count against limits: orders that weren't cancelled. */
  private counted(extra: Prisma.CouponRedemptionWhereInput = {}): Prisma.CouponRedemptionWhereInput {
    return { ...extra, order: { status: { not: "CANCELLED" } } };
  }

  /**
   * Checks a code against the priced cart lines. `userId` is null for a guest cart: the
   * per-customer limit is then checked at checkout, after sign-in.
   */
  async evaluate(
    rawCode: string,
    lines: CouponLine[],
    userId: string | null,
    db: Db = this.prisma,
  ): Promise<CouponOutcome> {
    const code = normalise(rawCode);
    const coupon = await db.coupon.findUnique({ where: { code } });
    if (!coupon) return { ok: false, code, message: "This coupon code isn't valid" };
    const uses = await db.couponRedemption.count({ where: this.counted({ couponId: coupon.id }) });
    const status = couponStatus(coupon, uses);
    if (status !== "ACTIVE")
      return {
        ok: false,
        code,
        message:
          status === "SCHEDULED"
            ? "This coupon isn't active yet"
            : status === "EXPIRED"
              ? "This coupon has expired"
              : status === "USED_UP"
                ? "This coupon has been fully used"
                : "This coupon code isn't valid",
      };
    if (userId && coupon.perCustomerLimit !== null) {
      const mine = await db.couponRedemption.count({ where: this.counted({ couponId: coupon.id, userId }) });
      if (mine >= coupon.perCustomerLimit) return { ok: false, code, message: "You've already used this coupon" };
    }
    const result = applyCoupon(coupon, lines);
    return result.ok ? { ...result, coupon, code } : { ok: false, code, message: result.message };
  }

  /** Serialises checkouts that use the same coupon so usage limits hold under concurrency. */
  async lock(tx: Prisma.TransactionClient, code: string) {
    await tx.$queryRaw`SELECT id FROM coupons WHERE code = ${normalise(code)} FOR UPDATE`;
  }

  // ---------------------------------------------------------------- admin

  private async usage(ids: string[]) {
    if (!ids.length) return new Map<string, { uses: number; given: string }>();
    const rows = await this.prisma.couponRedemption.groupBy({
      by: ["couponId"],
      where: this.counted({ couponId: { in: ids } }),
      _count: { _all: true },
      _sum: { amount: true },
    });
    return new Map(rows.map((r) => [r.couponId, { uses: r._count._all, given: fmt(r._sum.amount) ?? "0.00" }]));
  }

  private view(
    c: Coupon & { category: { id: string; name: string } | null; product: { id: string; name: string } | null },
    usage: { uses: number; given: string } | undefined,
  ) {
    const uses = usage?.uses ?? 0;
    return {
      id: c.id,
      code: c.code,
      type: c.type,
      value: fmt(c.value)!,
      scope: c.scope,
      category: c.category,
      product: c.product,
      minSubtotal: fmt(c.minSubtotal),
      maxDiscount: fmt(c.maxDiscount),
      maxUses: c.maxUses,
      perCustomerLimit: c.perCustomerLimit,
      startsOn: istDay(c.startsAt),
      endsOn: istDay(c.endsAt),
      active: c.active,
      notes: c.notes,
      status: couponStatus(c, uses),
      uses,
      discountGiven: usage?.given ?? "0.00",
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }

  private readonly include = {
    category: { select: { id: true, name: true } },
    product: { select: { id: true, name: true } },
  } satisfies Prisma.CouponInclude;

  async list() {
    const rows = await this.prisma.coupon.findMany({
      orderBy: { createdAt: "desc" },
      take: 500,
      include: this.include,
    });
    const usage = await this.usage(rows.map((r) => r.id));
    return rows.map((r) => this.view(r, usage.get(r.id)));
  }

  /** Categories and products for the "Applies to" picker. */
  async options() {
    const [categories, products] = await Promise.all([
      this.prisma.category.findMany({ orderBy: [{ sort: "asc" }, { name: "asc" }], select: { id: true, name: true } }),
      this.prisma.product.findMany({
        orderBy: [{ sort: "asc" }, { name: "asc" }],
        select: { id: true, name: true, categoryId: true },
      }),
    ]);
    return { categories, products };
  }

  async get(id: string) {
    const c = await this.prisma.coupon.findUnique({ where: { id }, include: this.include });
    if (!c) throw new ProblemException(404, "COUPON_NOT_FOUND", "Coupon not found");
    const [usage, redemptions] = await Promise.all([
      this.usage([id]),
      this.prisma.couponRedemption.findMany({
        where: { couponId: id },
        orderBy: { createdAt: "desc" },
        take: 50,
        include: {
          order: { select: { id: true, orderNumber: true, status: true } },
          user: { select: { name: true, phoneE164: true } },
        },
      }),
    ]);
    return {
      ...this.view(c, usage.get(id)),
      redemptions: redemptions.map((r) => ({
        id: r.id,
        amount: fmt(r.amount)!,
        at: r.createdAt,
        order: { id: r.order.id, number: r.order.orderNumber, status: r.order.status },
        customer: r.user.name ?? r.user.phoneE164,
      })),
    };
  }

  private async data(
    input: CouponInput,
  ): Promise<Prisma.CouponUncheckedCreateInput & Prisma.CouponUncheckedUpdateInput> {
    const value = new D(input.value);
    if (input.type === "PERCENT" && (value.lte(0) || value.gt(100)))
      throw new ProblemException(422, "VALUE_INVALID", "A percentage must be more than 0 and at most 100");
    if (input.type === "FIXED" && value.lte(0))
      throw new ProblemException(422, "VALUE_INVALID", "Enter a discount amount above ₹0");
    if (input.type === "FIXED" && input.maxDiscount)
      throw new ProblemException(422, "MAX_DISCOUNT_INVALID", "A maximum discount only applies to percentage coupons");
    if (input.startsOn && input.endsOn && input.endsOn < input.startsOn)
      throw new ProblemException(422, "DATES_INVALID", "The end date is before the start date");
    if (input.scope === "CATEGORY") {
      if (!input.categoryId || !(await this.prisma.category.findUnique({ where: { id: input.categoryId } })))
        throw new ProblemException(422, "SCOPE_INVALID", "Choose the category this coupon applies to");
    }
    if (input.scope === "PRODUCT") {
      if (!input.productId || !(await this.prisma.product.findUnique({ where: { id: input.productId } })))
        throw new ProblemException(422, "SCOPE_INVALID", "Choose the product this coupon applies to");
    }
    return {
      code: normalise(input.code),
      type: input.type,
      value: value.toFixed(2),
      scope: input.scope,
      categoryId: input.scope === "CATEGORY" ? input.categoryId! : null,
      productId: input.scope === "PRODUCT" ? input.productId! : null,
      minSubtotal: input.minSubtotal ? new D(input.minSubtotal).toFixed(2) : null,
      maxDiscount: input.type === "PERCENT" && input.maxDiscount ? new D(input.maxDiscount).toFixed(2) : null,
      maxUses: input.maxUses ?? null,
      perCustomerLimit: input.perCustomerLimit ?? null,
      startsAt: input.startsOn ? dayStart(input.startsOn) : null,
      endsAt: input.endsOn ? dayEnd(input.endsOn) : null,
      active: input.active,
      notes: input.notes?.trim() || null,
    } as Prisma.CouponUncheckedCreateInput;
  }

  private async codeFree(code: string, except?: string) {
    const clash = await this.prisma.coupon.findUnique({ where: { code: normalise(code) } });
    if (clash && clash.id !== except)
      throw new ProblemException(409, "CODE_TAKEN", `There's already a coupon with the code ${normalise(code)}`);
  }

  async create(actor: StaffContext, input: CouponInput, ctx: AuditContext) {
    const data = await this.data(input);
    await this.codeFree(input.code);
    const created = await this.prisma.$transaction(async (tx) => {
      const c = await tx.coupon.create({
        data: { ...(data as Prisma.CouponUncheckedCreateInput), createdById: actor.user.id },
      });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "coupon.created",
        { type: "coupon", id: c.id },
        { after: { ...input, code: c.code } },
        tx,
      );
      return c;
    });
    return this.get(created.id);
  }

  async update(actor: StaffContext, id: string, input: CouponInput, ctx: AuditContext) {
    const before = await this.prisma.coupon.findUnique({ where: { id } });
    if (!before) throw new ProblemException(404, "COUPON_NOT_FOUND", "Coupon not found");
    const data = await this.data(input);
    if (data.code !== before.code) {
      const used = await this.prisma.couponRedemption.count({ where: { couponId: id } });
      if (used)
        throw new ProblemException(
          409,
          "CODE_LOCKED",
          "This coupon has been used, so its code can't change",
          "Create a new coupon with the new code instead.",
        );
      await this.codeFree(input.code, id);
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.coupon.update({ where: { id }, data: data as Prisma.CouponUncheckedUpdateInput });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "coupon.updated",
        { type: "coupon", id },
        {
          before: {
            code: before.code,
            type: before.type,
            value: fmt(before.value),
            scope: before.scope,
            active: before.active,
            maxUses: before.maxUses,
            startsOn: istDay(before.startsAt),
            endsOn: istDay(before.endsAt),
          },
          after: input,
        },
        tx,
      );
    });
    return this.get(id);
  }

  /** Deletes a coupon nobody has used; a used coupon can only be switched off, so orders keep their record. */
  async remove(actor: StaffContext, id: string, ctx: AuditContext) {
    const c = await this.prisma.coupon.findUnique({ where: { id } });
    if (!c) throw new ProblemException(404, "COUPON_NOT_FOUND", "Coupon not found");
    const used = await this.prisma.couponRedemption.count({ where: { couponId: id } });
    if (used)
      throw new ProblemException(
        409,
        "COUPON_USED",
        "This coupon has been used on orders, so it can't be deleted",
        "Switch it off instead.",
      );
    await this.prisma.$transaction(async (tx) => {
      await tx.coupon.delete({ where: { id } });
      await this.audit.record(
        { ...ctx, actorId: actor.user.id },
        "coupon.deleted",
        { type: "coupon", id },
        { before: { code: c.code } },
        tx,
      );
    });
    return { removed: true };
  }
}
