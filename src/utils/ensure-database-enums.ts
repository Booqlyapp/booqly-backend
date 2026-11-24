import { Sequelize } from "sequelize";

const ENUM_UPDATES = [
  `ALTER TYPE "enum_Messages_messageType" ADD VALUE IF NOT EXISTS 'reel';`,
  `ALTER TYPE "enum_Messages_messageType" ADD VALUE IF NOT EXISTS 'video';`,
  `ALTER TYPE "enum_Messages_messageType" ADD VALUE IF NOT EXISTS 'voice';`,
  `ALTER TYPE "enum_Notifications_type" ADD VALUE IF NOT EXISTS 'review_response';`,
  `ALTER TYPE "enum_Notifications_type" ADD VALUE IF NOT EXISTS 'professional_verified';`,
  `ALTER TYPE "enum_Notifications_type" ADD VALUE IF NOT EXISTS 'professional_rejected';`,
  `ALTER TYPE "enum_Notifications_type" ADD VALUE IF NOT EXISTS 'business_verified';`,
  `ALTER TYPE "enum_Notifications_type" ADD VALUE IF NOT EXISTS 'business_rejected';`,
  `ALTER TYPE "enum_Appointments_status" ADD VALUE IF NOT EXISTS 'pending_deposit';`,
  `ALTER TYPE "enum_Appointments_status" ADD VALUE IF NOT EXISTS 'confirmed';`,
  `ALTER TYPE "enum_Appointments_status" ADD VALUE IF NOT EXISTS 'deposit_expired';`,
  `ALTER TYPE "enum_Appointments_paymentMethod" ADD VALUE IF NOT EXISTS 'google_pay';`,
  // Web (ExternalAppointments) — match app booking statuses for provider/owner UI.
  `ALTER TYPE "enum_ExternalAppointments_status" ADD VALUE IF NOT EXISTS 'postponed';`,
  `ALTER TYPE "enum_ExternalAppointments_status" ADD VALUE IF NOT EXISTS 'availed';`,
];

export async function ensureDatabaseEnums(sequelize: Sequelize): Promise<void> {
  for (const sql of ENUM_UPDATES) {
    try {
      await sequelize.query(sql);
    } catch (error) {
      console.warn("Enum update skipped:", error);
    }
  }
}
