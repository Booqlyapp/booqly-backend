import { Sequelize } from "sequelize";

/** Columns for post-review client tips. */
export async function ensureAppointmentTipColumns(
  sequelize: Sequelize
): Promise<void> {
  try {
    await sequelize.query(`
      ALTER TABLE "Appointments"
      ADD COLUMN IF NOT EXISTS "tipAmount" DECIMAL(10, 2) NULL;
    `);
    await sequelize.query(`
      ALTER TABLE "Appointments"
      ADD COLUMN IF NOT EXISTS "tipPaymentIntentId" VARCHAR(255) NULL;
    `);
    await sequelize.query(`
      ALTER TABLE "Appointments"
      ADD COLUMN IF NOT EXISTS "tipPaidAt" TIMESTAMP WITH TIME ZONE NULL;
    `);
  } catch (error) {
    console.warn("Appointment tip columns ensure skipped:", error);
  }
}
