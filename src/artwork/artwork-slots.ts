import type { ArtworkStatus, Prisma } from "@prisma/client";

/** Everything needed to work out where an order item's artwork stands. */
export const artworkItemInclude = {
  product: { include: { artworkSlots: { orderBy: { sort: "asc" } } } },
  artwork: { where: { version: { not: null } }, orderBy: { version: "desc" } },
} satisfies Prisma.OrderItemInclude;
type Item = Prisma.OrderItemGetPayload<{ include: typeof artworkItemInclude }>;

export type Slot = {
  key: string;
  label: string;
  printArea: string;
  bleedMm: string | null;
  safeMm: string | null;
  acceptedTypes: string[];
  maxMb: number;
};
const EVERY_TYPE = ["pdf", "png", "jpg", "jpeg", "svg", "cdr"];

/** The files an item needs: the product's slots, or one general slot for a free-text quotation line. */
export function slotsOf(item: Pick<Item, "product">): Slot[] {
  const slots = item.product?.artworkSlots ?? [];
  if (!slots.length)
    return [
      {
        key: "artwork",
        label: "Artwork",
        printArea: "",
        bleedMm: null,
        safeMm: null,
        acceptedTypes: EVERY_TYPE,
        maxMb: 50,
      },
    ];
  return slots.map((s) => ({
    key: s.key,
    label: s.label,
    printArea: s.printArea,
    bleedMm: s.bleedMm?.toString() ?? null,
    safeMm: s.safeMm?.toString() ?? null,
    acceptedTypes: s.acceptedTypes,
    maxMb: s.maxMb,
  }));
}

export type SlotStatus = ArtworkStatus | "MISSING";
export const isCleared = (status: SlotStatus) => status === "APPROVED" || status === "WAIVED";

/** The newest version decides a slot's state; earlier versions stay read-only. */
export function slotStates(item: Item) {
  return slotsOf(item).map((slot) => {
    const versions = item.artwork.filter((v) => v.slotKey === slot.key);
    return { ...slot, status: (versions[0]?.status ?? "MISSING") as SlotStatus, versions };
  });
}

/** Production gate (functional spec 3.2): every slot has an approved file, or staff marked it as not needed. */
export function artworkState(item: Item) {
  const slots = slotStates(item);
  return {
    ready: slots.every((s) => isCleared(s.status)),
    slots: slots.map((s) => ({ key: s.key, label: s.label, status: s.status })),
  };
}
