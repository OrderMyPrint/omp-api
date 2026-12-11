/**
 * Owner account recovery (there is no "forgot password" in the admin yet).
 *
 *   npm run admin:reset-owner                              # lists the Owner accounts
 *   npm run admin:reset-owner -- --email owner@company.com # issues a recovery link
 *
 * Run on a trusted machine with DATABASE_URL pointing at the live database. It clears the Owner's password and
 * authenticator, signs out every session, and prints a one-time link (valid 7 days). The Owner opens it, chooses a
 * new password and scans a new authenticator QR code — no password ever passes through this script. Until the link
 * is used the account cannot sign in. Recorded in the audit log as staff.owner_recovery.
 */
import { PrismaClient } from "@prisma/client";
import { randomBytes, createHash } from "node:crypto";
import { OWNER_ROLE_KEY } from "../src/auth/permissions";

const prisma = new PrismaClient();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

async function main() {
  const owner = await prisma.role.findUnique({ where: { key: OWNER_ROLE_KEY } });
  if (!owner) throw new Error("Owner role missing — run `npm run db:seed` first.");
  const owners = await prisma.user.findMany({
    where: { kind: "STAFF", roleId: owner.id, staffStatus: { in: ["ACTIVE", "INVITED"] } },
    select: { id: true, email: true, name: true, staffStatus: true },
    orderBy: { createdAt: "asc" },
  });

  const email = arg("email")?.trim().toLowerCase();
  if (!email) {
    if (!owners.length) {
      console.log('No Owner accounts. Create one with: npm run admin:create-owner -- --email … --name "…"');
      return;
    }
    console.log("Owner accounts:");
    for (const o of owners)
      console.log(`  ${o.email}  (${o.name ?? "no name"}, ${(o.staffStatus ?? "").toLowerCase()})`);
    console.log("\nTo recover one: npm run admin:reset-owner -- --email <one of the emails above>");
    return;
  }

  const user = owners.find((o) => o.email === email);
  if (!user) throw new Error("That email is not an Owner account. Run without --email to list Owners.");

  const token = randomBytes(32).toString("base64url");
  const ttl = 7 * 24 * 60 * 60 * 1000;
  const now = new Date();
  await prisma.$transaction([
    prisma.user.update({
      where: { id: user.id },
      data: {
        staffStatus: "INVITED",
        passwordHash: null,
        totpSecretEnc: null,
        totpEnabledAt: null,
        totpLastStep: null,
        failedLogins: 0,
        lockedUntil: null,
      },
    }),
    prisma.staffSession.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: now } }),
    prisma.staffInvitation.updateMany({ where: { userId: user.id, acceptedAt: null }, data: { expiresAt: now } }),
    prisma.staffInvitation.create({
      data: {
        tokenHash: createHash("sha256").update(token).digest("hex"),
        userId: user.id,
        expiresAt: new Date(now.getTime() + ttl),
      },
    }),
    prisma.auditLog.create({
      data: {
        actorKind: "system",
        action: "staff.owner_recovery",
        targetType: "user",
        targetId: user.id,
        after: { email },
      },
    }),
  ]);

  const base = (process.env.ADMIN_APP_URL ?? "http://localhost:5173").replace(/\/+$/, "");
  console.log(
    `Recovery link for ${email} (valid 7 days, single use — anyone with it can take over this account):\n` +
      `${base}/accept-invite#token=${token}`,
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
