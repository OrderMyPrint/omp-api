/**
 * Addresses used in links we send people (invitations, emails).
 * On the live site (VERCEL_ENV=production) the custom domains are used: a *.vercel.app address in
 * ADMIN_APP_URL / STOREFRONT_URL / CORS_ORIGINS is only a fallback. Any other value set there wins,
 * so the domains can still be changed without a code change.
 */
export const LIVE_DOMAINS = {
  storefront: "https://www.ordermyprint.in",
  admin: "https://admin.ordermyprint.in",
} as const;

const trim = (url: string) => url.trim().replace(/\/+$/, "");
const isVercelApp = (url: string) => {
  try {
    return new URL(url).hostname.endsWith(".vercel.app");
  } catch {
    return false;
  }
};

function pick(configured: string | undefined, live: string, local: string) {
  const value = configured ? trim(configured) : "";
  if (process.env.VERCEL_ENV === "production" && (!value || isVercelApp(value))) return live;
  return value || local;
}

/** The admin app, e.g. for invitation and sign-in links. */
export function adminUrl() {
  return pick(process.env.ADMIN_APP_URL, LIVE_DOMAINS.admin, "http://localhost:5173");
}

/** The storefront: STOREFRONT_URL, else the first allowed browser origin. */
export function storefrontUrl() {
  const first = (process.env.CORS_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim())
    .find(Boolean);
  return pick(process.env.STOREFRONT_URL?.trim() || first, LIVE_DOMAINS.storefront, "http://localhost:3000");
}

/** Browser origins of the live storefront (apex and www), allowed to call public API routes. */
export function liveStorefrontOrigins(): string[] {
  if (process.env.VERCEL_ENV !== "production") return [];
  const www = LIVE_DOMAINS.storefront;
  return [www, www.replace("://www.", "://")];
}
