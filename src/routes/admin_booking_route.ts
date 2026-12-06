import { Router } from "express";
import {
  cancelBooking,
  getBookingById,
  getBookingSummary,
  listBookings,
} from "../controllers/admin_booking_controller";
import {
  authenticateToken,
  requireRole,
  requireAdminPermission,
} from "../middlewares/auth.middleware";
import {
  validateQuery,
  validateUUID,
  schemas,
} from "../middlewares/validation.middleware";

const router = Router();

router.use(
  authenticateToken,
  requireRole("admin"),
  requireAdminPermission("bookings")
);

router.get("/summary", validateQuery(schemas.adminBookingSummary), getBookingSummary);
router.get("/", validateQuery(schemas.adminListBookings), listBookings);
router.get("/:id", validateUUID("id"), getBookingById);
router.post("/:id/cancel", validateUUID("id"), cancelBooking);

export default router;
