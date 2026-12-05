import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { applyCoupon, couponStatus, dayEnd, dayStart, istDay, type CouponLine } from "./coupons.service";

const dec = (v: string) => new Prisma.Decimal(v);
const base = {
  type: "PERCENT" as const,
  value: dec("10"),
  scope: "ALL" as const,
  categoryId: null,
  productId: null,
  minSubtotal: null,
  maxDiscount: null,
};
const cards: CouponLine = {
  productId: "p-cards",
  categoryId: "c-stat",
  subtotal: "1400.00",
  gstRate: "18",
  gst: "252.00",
};
const tees: CouponLine = {
  productId: "p-tees",
  categoryId: "c-merch",
  subtotal: "3000.00",
  gstRate: "5",
  gst: "150.00",
};

describe("applyCoupon", () => {
  it("takes a percentage off the pre-tax subtotal and charges GST on what is left", () => {
    const r = applyCoupon(base, [cards]);
    expect(r).toEqual({ ok: true, discount: "140.00", lines: [{ discount: "140.00", gst: "226.80" }] });
  });

  it("shares the discount across lines in proportion, each line keeping its own GST rate", () => {
    const r = applyCoupon({ ...base, type: "FIXED", value: dec("100") }, [cards, tees]);
    if (!r.ok) throw new Error(r.message);
    // 100 × 1400/4400 = 31.82; the last line takes the remainder 68.18.
    expect(r.lines).toEqual([
      { discount: "31.82", gst: "246.27" },
      { discount: "68.18", gst: "146.59" },
    ]);
    expect(r.discount).toBe("100.00");
  });

  it("only discounts the category or product in scope", () => {
    const r = applyCoupon({ ...base, scope: "CATEGORY", categoryId: "c-merch" }, [cards, tees]);
    expect(r).toMatchObject({ ok: true, discount: "300.00" });
    if (r.ok) expect(r.lines[0]).toEqual({ discount: "0.00", gst: "252.00" });
    expect(applyCoupon({ ...base, scope: "PRODUCT", productId: "p-other" }, [cards])).toEqual({
      ok: false,
      message: "This coupon doesn't apply to the items in your cart",
    });
  });

  it("caps percentages, never discounts more than the items cost, and checks the minimum", () => {
    expect(applyCoupon({ ...base, maxDiscount: dec("50") }, [cards])).toMatchObject({ discount: "50.00" });
    expect(applyCoupon({ ...base, type: "FIXED", value: dec("5000") }, [cards])).toMatchObject({
      discount: "1400.00",
      lines: [{ discount: "1400.00", gst: "0.00" }],
    });
    expect(applyCoupon({ ...base, minSubtotal: dec("2000") }, [cards])).toEqual({
      ok: false,
      message: "This coupon needs an order of at least ₹2000 before GST",
    });
  });
});

describe("dates and status", () => {
  it("treats coupon dates as whole days in India time", () => {
    expect(dayStart("2027-01-01").toISOString()).toBe("2026-12-31T18:30:00.000Z");
    expect(dayEnd("2027-01-31").toISOString()).toBe("2027-01-31T18:29:59.999Z");
    expect(istDay(dayEnd("2027-01-31"))).toBe("2027-01-31");
  });

  it("derives the status", () => {
    const now = new Date("2026-11-19T10:00:00Z");
    const c = { active: true, startsAt: null, endsAt: null, maxUses: 2 };
    expect(couponStatus(c, 1, now)).toBe("ACTIVE");
    expect(couponStatus(c, 2, now)).toBe("USED_UP");
    expect(couponStatus({ ...c, active: false }, 0, now)).toBe("INACTIVE");
    expect(couponStatus({ ...c, startsAt: dayStart("2026-11-20") }, 0, now)).toBe("SCHEDULED");
    expect(couponStatus({ ...c, endsAt: dayEnd("2026-11-18") }, 0, now)).toBe("EXPIRED");
  });
});
