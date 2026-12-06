import { Sequelize } from "sequelize";
import { AdminActivity } from "../models/admin_activity_model";

export async function ensureAdminRoleColumn(
  sequelize: Sequelize
): Promise<void> {
  try {
    const [rows] = (await sequelize.query(`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'Users'
          AND column_name = 'adminRole'
      ) AS "exists";
    `)) as [Array<{ exists: boolean }>, unknown];

    if (!rows?.[0]?.exists) {
      await sequelize.query(`
        ALTER TABLE "Users"
        ADD COLUMN "adminRole" VARCHAR(32) NULL;
      `);
      console.log("✅ Users.adminRole column added");
    }

    await sequelize.query(`
      UPDATE "Users"
      SET "adminRole" = 'owner'
      WHERE role = 'admin'
        AND ("adminRole" IS NULL OR "adminRole" = '');
    `);
  } catch (error) {
    console.warn("Could not ensure Users.adminRole column:", error);
  }
}

export async function ensureAdminActivitiesTable(
  sequelize: Sequelize
): Promise<void> {
  try {
    const [rows] = (await sequelize.query(`
      SELECT EXISTS (
        SELECT 1
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name = 'AdminActivities'
      ) AS "exists";
    `)) as [Array<{ exists: boolean }>, unknown];

    if (rows?.[0]?.exists) return;

    await AdminActivity.sync();
    await sequelize.query(`
      CREATE INDEX IF NOT EXISTS "admin_activities_actor_id"
        ON "AdminActivities" ("actorId");
      CREATE INDEX IF NOT EXISTS "admin_activities_type"
        ON "AdminActivities" ("type");
      CREATE INDEX IF NOT EXISTS "admin_activities_created_at"
        ON "AdminActivities" ("createdAt");
    `);
    console.log("✅ AdminActivities table ensured");
  } catch (error) {
    console.warn("Could not ensure AdminActivities table:", error);
  }
}

export async function ensureAdminActivityInfra(
  sequelize: Sequelize
): Promise<void> {
  await ensureAdminRoleColumn(sequelize);
  await ensureAdminActivitiesTable(sequelize);
}
