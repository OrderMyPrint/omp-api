import { Controller, Get, Param, Put, Query, Req, Res } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import type { Request, Response } from "express";
import { z } from "zod";
import { ProblemException } from "../common/problem";
import { StorageService } from "./storage.service";

const bucketOf = (v: string) => z.enum(["artwork", "media"]).parse(v);
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp" };

/** Development and tests only: stands in for the Vercel Blob upload and download addresses. */
@ApiExcludeController()
@Controller("storage/local/:bucket")
export class LocalStorageController {
  constructor(private readonly storage: StorageService) {}

  private check(bucket: "artwork" | "media", q: Record<string, string>, ops: string[]) {
    if (!this.storage.isLocal) throw new ProblemException(404, "NOT_FOUND", "Not found");
    const ok = ops.includes(q.op) && typeof q.key === "string" && this.storage.verifyLocal(bucket, q);
    if (!ok) throw new ProblemException(403, "LINK_INVALID", "This link has expired or isn't valid");
    return ok;
  }

  @Put()
  async upload(@Param("bucket") b: string, @Query() q: Record<string, string>, @Req() req: Request) {
    const bucket = bucketOf(b);
    const { maxBytes } = this.check(bucket, q, ["put"]);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
      size += chunk.length;
      if (size > maxBytes) throw new ProblemException(413, "FILE_TOO_LARGE", "This file is too large");
      chunks.push(chunk);
    }
    await this.storage.write(bucket, q.key, Buffer.concat(chunks), "");
    return { ok: true };
  }

  @Get()
  async file(@Param("bucket") b: string, @Query() q: Record<string, string>, @Res() res: Response) {
    const bucket = bucketOf(b);
    this.check(bucket, q, ["view", "download"]);
    const name = q.key.split("/").pop()!;
    const type = TYPES[name.split(".").pop()!.toLowerCase()];
    // Only photos open in the browser; everything else, SVG included, is saved.
    res.setHeader("Content-Type", type ?? "application/octet-stream");
    res.setHeader("Content-Disposition", `${q.op === "view" && type ? "inline" : "attachment"}; filename="${name}"`);
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.send(await this.storage.read(bucket, q.key));
  }
}
