/**
 * One-off script to create (or promote) an admin account.
 * Public signup only allows client/solo/suite roles, so admin accounts
 * must be created this way instead. Never commit real credentials.
 *
 * Usage:
 *   ADMIN_EMAIL=you@booqlyapp.com ADMIN_PASSWORD='YourStrongPass1' ADMIN_NAME="Admin" npx ts-node src/scripts/create-admin.ts
 */
import bcryptjs from "bcryptjs";
import sequelize from "../config/database";
import { initModels } from "../models/index";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const STRONG_PASSWORD_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/;

async function main() {
  const email = (process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || "";
  const name = (process.env.ADMIN_NAME || "Admin").trim() || "Admin";

  if (!email || !password) {
    console.error("ADMIN_EMAIL and ADMIN_PASSWORD environment variables are required.");
    process.exit(1);
  }

  if (!EMAIL_RE.test(email)) {
    console.error("ADMIN_EMAIL must be a valid email address.");
    process.exit(1);
  }

  if (!STRONG_PASSWORD_RE.test(password)) {
    console.error(
      "ADMIN_PASSWORD must be at least 8 characters and include uppercase, lowercase, and a number."
    );
    process.exit(1);
  }

  const { User } = initModels(sequelize);
  await sequelize.authenticate();

  const hashedPassword = await bcryptjs.hash(password, 12);

  const [user, created] = await User.findOrCreate({
    where: { email },
    defaults: {
      name,
      email,
      password: hashedPassword,
      role: "admin",
      adminRole: "owner",
      status: "verified",
      accountVerified: true,
      freeBookingUsed: false,
    } as any,
  });

  if (!created) {
    await user.update({
      role: "admin",
      adminRole: (user as any).adminRole || "owner",
      password: hashedPassword,
      status: "verified",
      accountVerified: true,
    } as any);
    console.log(`Existing user ${email} promoted to admin.`);
  } else {
    console.log(`Admin user ${email} created.`);
  }

  await sequelize.close();
}

main().catch((error) => {
  console.error("Failed to create admin user:", error);
  process.exit(1);
});
