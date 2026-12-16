import { afterEach, describe, expect, it } from "vitest";
import { adminUrl, liveStorefrontOrigins, storefrontUrl } from "./public-urls";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
});

describe("public link addresses", () => {
  it("uses the custom domains on the live site instead of vercel.app addresses", () => {
    process.env.VERCEL_ENV = "production";
    process.env.ADMIN_APP_URL = "https://omp-admin-two.vercel.app/";
    process.env.STOREFRONT_URL = "";
    process.env.CORS_ORIGINS = "https://omp-storefront.vercel.app";
    expect(adminUrl()).toBe("https://admin.ordermyprint.in");
    expect(storefrontUrl()).toBe("https://www.ordermyprint.in");
  });

  it("keeps any other address that is set", () => {
    process.env.VERCEL_ENV = "production";
    process.env.ADMIN_APP_URL = "https://staff.example.in";
    process.env.STOREFRONT_URL = "https://shop.example.in/";
    expect(adminUrl()).toBe("https://staff.example.in");
    expect(storefrontUrl()).toBe("https://shop.example.in");
  });

  it("uses the configured or local addresses outside the live site", () => {
    delete process.env.VERCEL_ENV;
    process.env.ADMIN_APP_URL = "https://omp-admin-two.vercel.app";
    delete process.env.STOREFRONT_URL;
    process.env.CORS_ORIGINS = "";
    expect(adminUrl()).toBe("https://omp-admin-two.vercel.app");
    expect(storefrontUrl()).toBe("http://localhost:3000");
  });

  it("allows the live storefront domains to call the API only on the live site", () => {
    process.env.VERCEL_ENV = "production";
    expect(liveStorefrontOrigins()).toEqual(["https://www.ordermyprint.in", "https://ordermyprint.in"]);
    process.env.VERCEL_ENV = "preview";
    expect(liveStorefrontOrigins()).toEqual([]);
  });
});
