import swc from "unplugin-swc";
import { defineConfig } from "vitest/config";

// E2E tests use a separate database: TEST_DATABASE_URL, or the local omp_api_test.
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? `postgresql://${process.env.USER ?? "postgres"}@localhost:5432/omp_api_test`;
const testEnv = {
  DATABASE_URL: testDatabaseUrl,
  DATABASE_URL_UNPOOLED: testDatabaseUrl,
  CORS_ORIGINS: "http://localhost:3000",
  ADMIN_ORIGINS: "http://localhost:5173",
  ADMIN_APP_URL: "http://localhost:5173",
  COOKIE_SECURE: "false",
  THROTTLE_DISABLED: "true",
  // Test-only key (not a secret): 32 zero bytes.
  STAFF_SECRET_KEY: Buffer.alloc(32).toString("base64"),
  // Development stand-ins for the SMS provider (D-25) and payment gateway (D-06).
  SMS_PROVIDER: "console",
  PAYMENT_PROVIDER: "test",
  TEST_PAYMENT_SECRET: "test-only-not-a-secret",
  // Email (D-07): recorded in memory, nothing is sent.
  EMAIL_PROVIDER: "console",
  EMAIL_DOMAIN: "example.test",
  // File storage (D-05): local files instead of Vercel Blob.
  STORAGE_PROVIDER: "local",
  STORAGE_DIR: "uploads/test",
};
Object.assign(process.env, testEnv); // for test/global-setup.ts (runs in this process)

// SWC keeps decorator metadata, which NestJS dependency injection needs in e2e tests.
export default defineConfig({
  plugins: [swc.vite({ module: { type: "es6" } })],
  test: {
    include: ["src/**/*.test.ts", "test/**/*.e2e.test.ts"],
    environment: "node",
    env: testEnv,
    globalSetup: ["test/global-setup.ts"],
    fileParallelism: false,
  },
});
