import type { INestApplication } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import helmet from "helmet";
import { liveStorefrontOrigins } from "./common/public-urls";
import { AppModule } from "./app.module";
import { ProblemFilter } from "./common/problem";
import { DOCS_CDN_ORIGIN, mountDocs } from "./docs";
import { isProductionDeployment } from "./providers/providers";

export const API_PREFIX = "api/v1";

/** Browser origins allowed to call the API, from CORS_ORIGINS (comma-separated). */
export function allowedOrigins(value = process.env.CORS_ORIGINS ?? ""): string[] {
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => /^https?:\/\/[^\s/]+$/.test(origin));
}

/** Applies the same configuration in production, on Vercel and in tests. */
export function configureApp(app: INestApplication): INestApplication {
  const express = app as NestExpressApplication;
  express.disable("x-powered-by");
  express.set("trust proxy", 1); // behind Vercel's proxy: real client IP for rate limiting
  express.useBodyParser("json", { limit: "100kb" });
  app.use(
    helmet({
      contentSecurityPolicy: {
        // The API returns JSON; the only HTML is the docs page, whose scripts come from one pinned CDN with SRI.
        directives: {
          "script-src": ["'self'", DOCS_CDN_ORIGIN],
          "style-src": ["'self'", DOCS_CDN_ORIGIN, "'unsafe-inline'"],
        },
      },
    }),
  );
  // Storefront origins may call public endpoints without credentials; only admin
  // origins may send the staff session cookie (credentials) to /admin routes.
  const storefront = new Set([...allowedOrigins(), ...liveStorefrontOrigins()]);
  const admin = new Set(allowedOrigins(process.env.ADMIN_ORIGINS ?? ""));
  // Development only: uploads go to the API's local file store instead of Vercel Blob.
  const localPut = process.env.STORAGE_PROVIDER === "local" && !isProductionDeployment() ? ["PUT"] : [];
  app.enableCors((req: { headers: { origin?: string } }, cb: (err: Error | null, options: object) => void) => {
    const origin = req.headers.origin ?? "";
    if (admin.has(origin))
      return cb(null, {
        origin: true,
        credentials: true,
        methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
        allowedHeaders: ["content-type", "x-csrf-token"],
        maxAge: 600,
      });
    if (storefront.has(origin))
      return cb(null, { origin: true, credentials: false, methods: ["GET", "POST", ...localPut], maxAge: 600 });
    return cb(null, { origin: false });
  });
  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalFilters(new ProblemFilter());

  const config = new DocumentBuilder()
    .setTitle("Order My Print API")
    .setDescription("Catalogue and server-authoritative pricing. Money values are decimal strings in INR.")
    .setVersion("0.1.0")
    .build();
  SwaggerModule.setup(`${API_PREFIX}/docs`, app, SwaggerModule.createDocument(app, config), {
    ui: false, // served by mountDocs from a pinned CDN copy (works inside a Vercel Function)
    jsonDocumentUrl: `${API_PREFIX}/openapi.json`,
  });
  mountDocs(app, API_PREFIX);
  return app;
}

export async function createApp(): Promise<INestApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { bufferLogs: false });
  return configureApp(app);
}
