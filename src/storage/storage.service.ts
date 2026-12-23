import { Injectable } from "@nestjs/common";
import { createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { del, get, head, issueSignedToken, presignUrl, put } from "@vercel/blob";
import { safeEqual } from "../auth/crypto";
import { ProblemException } from "../common/problem";
import { isProductionDeployment } from "../providers/providers";

/**
 * File storage (D-05: Vercel Blob). Two stores: `artwork` is private (customer files, opened only
 * through short-lived signed links), `media` is public (website images).
 *
 * Browsers upload straight to the store with a signed link, because a Vercel Function can't
 * receive more than 4.5 MB. Settings:
 * - ARTWORK_BLOB_STORE_ID / MEDIA_BLOB_STORE_ID: set when each store is connected to this project;
 *   the project's own identity (OIDC) signs in. A *_READ_WRITE_TOKEN is used instead when present.
 * - STORAGE_PROVIDER=local: development and tests — files go to STORAGE_DIR (default ./uploads).
 */
export type Bucket = "artwork" | "media";
export type UploadTarget = { url: string; method: "PUT"; headers: Record<string, string>; expiresAt: string };

const UPLOAD_TTL = 60 * 60_000;
export const DOWNLOAD_TTL = 10 * 60_000;

type Credentials = { storeId: string } | { token: string };
const env = (...names: string[]) => names.map((n) => process.env[n]?.trim()).find(Boolean);

function credentials(bucket: Bucket): Credentials | null {
  const p = bucket.toUpperCase();
  const token = env(`${p}_READ_WRITE_TOKEN`, `${p}_BLOB_READ_WRITE_TOKEN`);
  if (token) return { token };
  const storeId = env(`${p}_BLOB_STORE_ID`, `${p}_STORE_ID`);
  return storeId ? { storeId } : null;
}

@Injectable()
export class StorageService {
  private readonly local = process.env.STORAGE_PROVIDER === "local" && !isProductionDeployment();
  private readonly dir = resolve(process.env.STORAGE_DIR ?? "uploads");
  /** Local links only: valid for this process. */
  private readonly secret = randomBytes(32);

  provider(bucket: Bucket): "vercel-blob" | "local" | null {
    if (this.local) return "local";
    return credentials(bucket) ? "vercel-blob" : null;
  }

  ready(bucket: Bucket) {
    return this.provider(bucket) !== null;
  }

  private blob(bucket: Bucket): Credentials {
    const c = credentials(bucket);
    if (!c)
      throw new ProblemException(
        503,
        "STORAGE_NOT_READY",
        "File storage isn't connected yet",
        `Connect the ${bucket} store to the API project on Vercel.`,
      );
    return c;
  }

  private access(bucket: Bucket) {
    return bucket === "artwork" ? ("private" as const) : ("public" as const);
  }

  /** A link the browser can PUT one file to. The store enforces the size and content type. */
  async uploadTarget(
    bucket: Bucket,
    key: string,
    opts: { contentType: string; maxBytes: number },
  ): Promise<UploadTarget> {
    const until = Date.now() + UPLOAD_TTL;
    const expiresAt = new Date(until).toISOString();
    if (this.local)
      return {
        url: this.localUrl(bucket, key, "put", until, opts.maxBytes),
        method: "PUT",
        headers: { "content-type": opts.contentType },
        expiresAt,
      };
    const limits = { allowedContentTypes: [opts.contentType], maximumSizeInBytes: opts.maxBytes, validUntil: until };
    const token = await issueSignedToken({ ...this.blob(bucket), pathname: key, operations: ["put"], ...limits });
    const { presignedUrl } = await presignUrl(token, {
      operation: "put",
      pathname: key,
      access: this.access(bucket),
      ...limits,
    });
    return {
      url: presignedUrl,
      method: "PUT",
      headers: { "x-vercel-blob-access": this.access(bucket), "x-content-type": opts.contentType },
      expiresAt,
    };
  }

  /** A short-lived link to a private file; `download` makes the browser save it instead of opening it. */
  async downloadUrl(bucket: Bucket, key: string, opts: { download: boolean }) {
    const until = Date.now() + DOWNLOAD_TTL;
    if (this.local) return this.localUrl(bucket, key, opts.download ? "download" : "view", until);
    const token = await issueSignedToken({
      ...this.blob(bucket),
      pathname: key,
      operations: ["get"],
      validUntil: until,
    });
    const { presignedUrl } = await presignUrl(token, {
      operation: "get",
      pathname: key,
      access: this.access(bucket),
      validUntil: until,
    });
    if (!opts.download) return presignedUrl;
    const url = new URL(presignedUrl);
    url.searchParams.set("download", "1");
    return url.toString();
  }

  /** The stored size, or null when nothing was uploaded. */
  async size(bucket: Bucket, key: string): Promise<number | null> {
    if (this.local)
      return stat(this.path(bucket, key)).then(
        (s) => s.size,
        () => null,
      );
    try {
      return (await head(key, this.blob(bucket))).size;
    } catch (e) {
      if ((e as Error).name === "BlobNotFoundError" || /does not exist/i.test((e as Error).message)) return null;
      throw e;
    }
  }

  async read(bucket: Bucket, key: string): Promise<Buffer> {
    if (this.local)
      return readFile(this.path(bucket, key)).catch(() => {
        throw new ProblemException(404, "FILE_NOT_FOUND", "The file isn't there");
      });
    const res = await get(key, { access: this.access(bucket), useCache: false, ...this.blob(bucket) });
    if (!res || res.statusCode !== 200) throw new ProblemException(404, "FILE_NOT_FOUND", "The file isn't there");
    return Buffer.from(await new Response(res.stream).arrayBuffer());
  }

  /** Replaces a file (used to store the cleaned SVG). Returns its address. */
  async write(bucket: Bucket, key: string, body: Buffer, contentType: string) {
    if (this.local) {
      const path = this.path(bucket, key);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, body);
      return;
    }
    await put(key, body, { access: this.access(bucket), allowOverwrite: true, contentType, ...this.blob(bucket) });
  }

  /** Deletes a file; a missing file is fine. */
  async remove(bucket: Bucket, key: string) {
    if (this.local) return rm(this.path(bucket, key), { force: true });
    await del(key, this.blob(bucket));
  }

  /** The permanent address of a website image. */
  async publicUrl(key: string) {
    if (this.local) return this.localUrl("media", key, "view", 0);
    return (await head(key, this.blob("media"))).url;
  }

  // ------------------------------------------------------------ local stand-in

  path(bucket: Bucket, key: string) {
    const root = resolve(this.dir, bucket);
    const path = resolve(root, key);
    if (!path.startsWith(root + sep)) throw new ProblemException(400, "KEY_INVALID", "Not a valid file key");
    return path;
  }

  get isLocal() {
    return this.local;
  }

  private sign(parts: (string | number)[]) {
    return createHmac("sha256", this.secret).update(parts.join("\n")).digest("base64url");
  }

  private localUrl(bucket: Bucket, key: string, op: "put" | "view" | "download", until: number, maxBytes = 0) {
    const base = (process.env.API_PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 4000}`).replace(/\/+$/, "");
    const q = new URLSearchParams({ key, op });
    // Website images are public, so their address carries no signature or expiry.
    if (!(bucket === "media" && op === "view")) {
      q.set("until", String(until));
      q.set("max", String(maxBytes));
      q.set("sig", this.sign([bucket, key, op, until, maxBytes]));
    }
    return `${base}/api/v1/storage/local/${bucket}?${q.toString()}`;
  }

  /** Checks a local link; returns the size limit for uploads. */
  verifyLocal(bucket: Bucket, q: Record<string, string>) {
    const until = Number(q.until);
    if (!this.local) return null;
    if (bucket === "media" && q.op === "view") return { maxBytes: 0 };
    if (!(until > Date.now())) return null;
    return safeEqual(q.sig ?? "", this.sign([bucket, q.key, q.op, until, Number(q.max)]))
      ? { maxBytes: Number(q.max) }
      : null;
  }
}
