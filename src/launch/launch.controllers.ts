import { Body, Controller, Get, Header, HttpCode, Post, Put, Req, UseGuards } from "@nestjs/common";
import { ApiOperation, ApiTags } from "@nestjs/swagger";
import { SkipThrottle } from "@nestjs/throttler";
import type { Request } from "express";
import { z } from "zod";
import type { StaffContext } from "../auth/auth.service";
import { clientIp, userAgent } from "../auth/session";
import { RequirePermissions, RequireStepUp, Staff, StaffGuard } from "../auth/staff.guard";
import { LaunchService } from "./launch.service";

const ctxOf = (req: Request) => ({ ip: clientIp(req), userAgent: userAgent(req) });

/** Read by the storefront on every page request (cached briefly), so it isn't rate limited. */
@ApiTags("site")
@Controller("site")
export class SiteLaunchController {
  constructor(private readonly launch: LaunchService) {}

  @Get("launch")
  @SkipThrottle()
  @Header("Cache-Control", "public, max-age=10, s-maxage=10")
  @ApiOperation({ summary: "Coming-soon status and launch time for the storefront" })
  status() {
    return this.launch.publicStatus();
  }
}

@ApiTags("admin · overview, reports & settings")
@Controller("admin/settings/launch")
@UseGuards(StaffGuard)
export class AdminLaunchController {
  constructor(private readonly launch: LaunchService) {}

  @Get()
  @RequirePermissions("settings.write")
  get() {
    return this.launch.adminView();
  }

  @Put()
  @RequirePermissions("settings.write")
  @RequireStepUp()
  @ApiOperation({ summary: "Coming-soon mode, launch time and wording; asks for the authenticator code; audited" })
  save(@Body() body: unknown, @Staff() s: StaffContext, @Req() req: Request) {
    const input = z
      .object({
        comingSoon: z.boolean(),
        launchAt: z
          .string()
          .datetime({ offset: true })
          .refine((v) => {
            const year = new Date(v).getUTCFullYear();
            return year >= 2024 && year <= 2100;
          }, "Choose a real date"),
        autoLive: z.boolean(),
        headline: z.string().trim().min(3).max(120),
        message: z.string().trim().max(400),
      })
      .strict()
      .parse(body);
    return this.launch.save(s, input, ctxOf(req));
  }

  @Post("preview-key")
  @HttpCode(200)
  @RequirePermissions("settings.write")
  @RequireStepUp()
  @ApiOperation({ summary: "New staff preview link; old links stop working; audited" })
  rotate(@Staff() s: StaffContext, @Req() req: Request) {
    return this.launch.rotatePreviewKey(s, ctxOf(req));
  }
}
