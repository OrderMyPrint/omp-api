import { Injectable } from "@nestjs/common";
import { AuditService, type AuditContext } from "../auth/audit.service";
import type { StaffContext } from "../auth/auth.service";
import { randomToken, sha256 } from "../auth/crypto";
import { PrismaService } from "../prisma/prisma.service";

/**
 * Pre-launch "coming soon" mode for the storefront (Director, 2026-12-13: launch on 15 January 2027).
 * Stored in business_settings under id "launch". Staff can open the real site with a preview link.
 */
export type LaunchSettings = {
  /** Show the coming-soon page to visitors. */
  comingSoon: boolean;
  /** When the countdown ends (ISO, with offset). */
  launchAt: string;
  /** Open the site by itself when the countdown ends. */
  autoLive: boolean;
  headline: string;
  message: string;
  /** Secret in staff preview links (?preview=…); only its hash is public. */
  previewKey: string | null;
};

const ID = "launch";

export const LAUNCH_DEFAULTS: LaunchSettings = {
  comingSoon: true,
  launchAt: "2027-01-15T00:00:00+05:30",
  autoLive: true,
  headline: "We're getting the presses ready",
  message: "Premium & professional printing for individuals, businesses and corporate teams across India.",
  previewKey: null,
};

/** Is the site open to everyone at this moment? */
export function isLive(s: Pick<LaunchSettings, "comingSoon" | "launchAt" | "autoLive">, now = Date.now()) {
  return !s.comingSoon || (s.autoLive && now >= Date.parse(s.launchAt));
}

@Injectable()
export class LaunchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  private async read(): Promise<{ settings: LaunchSettings; updatedAt: Date | null }> {
    const row = await this.prisma.businessSettings.findUnique({ where: { id: ID } });
    return {
      settings: { ...LAUNCH_DEFAULTS, ...((row?.data as Partial<LaunchSettings> | undefined) ?? {}) },
      updatedAt: row?.updatedAt ?? null,
    };
  }

  private async write(settings: LaunchSettings, userId: string | null) {
    await this.prisma.businessSettings.upsert({
      where: { id: ID },
      create: { id: ID, data: settings, updatedById: userId },
      update: { data: settings, updatedById: userId },
    });
  }

  /** What the storefront needs; no secrets. */
  async publicStatus() {
    const { settings: s } = await this.read();
    return {
      live: isLive(s),
      comingSoon: s.comingSoon,
      launchAt: s.launchAt,
      autoLive: s.autoLive,
      headline: s.headline,
      message: s.message,
      previewKeyHash: s.previewKey ? sha256(s.previewKey) : null,
      serverTime: new Date().toISOString(),
    };
  }

  async adminView() {
    let { settings, updatedAt } = await this.read();
    if (!settings.previewKey) {
      // First visit: make a preview key so staff can always look at the real site.
      settings = { ...settings, previewKey: randomToken(24) };
      await this.write(settings, null);
    }
    return { ...settings, live: isLive(settings), updatedAt };
  }

  async save(
    staff: StaffContext,
    input: Pick<LaunchSettings, "comingSoon" | "launchAt" | "autoLive" | "headline" | "message">,
    ctx: Omit<AuditContext, "actorId">,
  ) {
    const { settings: before } = await this.read();
    const after: LaunchSettings = { ...before, ...input };
    await this.write(after, staff.user.id);
    const { previewKey: _a, ...b } = before;
    const { previewKey: _b, ...a } = after;
    await this.audit.record(
      { ...ctx, actorId: staff.user.id },
      "site.launch.update",
      { type: "settings", id: ID },
      {
        before: b,
        after: a,
      },
    );
    return this.adminView();
  }

  /** New preview key: earlier preview links stop working. */
  async rotatePreviewKey(staff: StaffContext, ctx: Omit<AuditContext, "actorId">) {
    const { settings } = await this.read();
    await this.write({ ...settings, previewKey: randomToken(24) }, staff.user.id);
    await this.audit.record({ ...ctx, actorId: staff.user.id }, "site.launch.preview_key_rotated", {
      type: "settings",
      id: ID,
    });
    return this.adminView();
  }
}
