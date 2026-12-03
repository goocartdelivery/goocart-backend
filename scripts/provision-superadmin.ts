import "dotenv/config";
import mongoose from "mongoose";
import { connectDb, disconnectDb } from "../src/lib/db.js";
import { hashPassword } from "../src/lib/auth.js";
import { User } from "../src/models.js";

/**
 * Upserts a SUPER_ADMIN for the Goocart Admin console.
 *
 * Default email matches ADMIN_USER_EMAILS in .env so login also promotes via
 * defaultRoleForEmail. Override with SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD.
 *
 *   npx tsx scripts/provision-superadmin.ts
 */

const EMAIL = (process.env.SUPERADMIN_EMAIL ?? "admin@goocart.com").trim().toLowerCase();
const PASSWORD = process.env.SUPERADMIN_PASSWORD ?? "GoocartAdmin@123";
const NAME = process.env.SUPERADMIN_NAME ?? "Goocart Super Admin";

async function main(): Promise<void> {
  if (PASSWORD.length < 8) {
    throw new Error("SUPERADMIN_PASSWORD must be at least 8 characters.");
  }
  if (!EMAIL.includes("@")) {
    throw new Error("SUPERADMIN_EMAIL looks invalid.");
  }

  await connectDb();
  console.log("connected, db:", mongoose.connection.name);

  const passwordHash = await hashPassword(PASSWORD);
  const existing = await User.findOne({ email: EMAIL });

  if (existing) {
    existing.name = NAME;
    existing.role = "SUPER_ADMIN";
    existing.status = "ACTIVE";
    existing.passwordHash = passwordHash;
    await existing.save();
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: "updated",
          user: {
            id: String(existing._id),
            email: existing.email,
            name: existing.name,
            role: existing.role,
            status: existing.status,
          },
          login: { email: EMAIL, password: PASSWORD },
          adminApp: "http://localhost:3000 (or your goocart-admin URL)",
        },
        null,
        2,
      ),
    );
  } else {
    const user = await User.create({
      email: EMAIL,
      name: NAME,
      role: "SUPER_ADMIN",
      status: "ACTIVE",
      passwordHash,
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: "created",
          user: {
            id: String(user._id),
            email: user.email,
            name: user.name,
            role: user.role,
            status: user.status,
          },
          login: { email: EMAIL, password: PASSWORD },
          adminApp: "http://localhost:3000 (or your goocart-admin URL)",
        },
        null,
        2,
      ),
    );
  }

  await disconnectDb();
}

main().catch(async (error) => {
  console.error("PROVISION FAILED:", error instanceof Error ? error.message : error);
  await disconnectDb().catch(() => {});
  process.exit(1);
});
