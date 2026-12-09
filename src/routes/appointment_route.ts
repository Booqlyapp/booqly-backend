import { Router } from "express";
import {
  createAppointment,
  createProviderAppointment,
  createAppointmentPaymentIntent,
  createAppointmentTipPaymentIntent,
  confirmAppointmentTip,
  getAppointments,
  getClientAppointmentById,
  getUserAppointments,
  markAppointmentPaidInCash,
  updateAppointmentDateTime,
  updateAppointmentPaymentStatus,
  updateAppointmentPrice,
  updateAppointmentStatus,
  updateProviderAppointment,
} from "../controllers/appointment_controller";
import { authenticateToken, requireRole } from "../middlewares/auth.middleware";
import { requireClientIdentityDocument } from "../middlewares/client-verification.middleware";

const router = Router();

router.post("/create-new-appointment", authenticateToken, requireClientIdentityDocument, createAppointment);
router.post(
  "/create-provider-appointment",
  authenticateToken,
  requireRole(["solo", "suite"]),
  createProviderAppointment
);
router.put(
  "/update-provider-appointment",
  authenticateToken,
  requireRole(["solo", "suite"]),
  updateProviderAppointment
);
router.post("/:appointmentId/payment-intent", authenticateToken, createAppointmentPaymentIntent);
router.post(
  "/:appointmentId/tip-payment-intent",
  authenticateToken,
  createAppointmentTipPaymentIntent
);
router.post(
  "/:appointmentId/confirm-tip",
  authenticateToken,
  confirmAppointmentTip
);
router.get("/get-appointments", authenticateToken, getAppointments);
router.get("/get-user-appointments", authenticateToken, getUserAppointments);
router.get("/client/:appointmentId", authenticateToken, getClientAppointmentById);
router.put("/update-appointment-date-time", authenticateToken, updateAppointmentDateTime);
router.put(
  "/update-appointment-payment-status",
  authenticateToken,
  updateAppointmentPaymentStatus
);
router.put(
  "/mark-paid-in-cash",
  authenticateToken,
  markAppointmentPaidInCash
);
router.put("/update-appointment-status", authenticateToken, updateAppointmentStatus);
router.put("/update-status/:appointmentId", authenticateToken, updateAppointmentStatus);
router.put("/update-appointment-price", authenticateToken, updateAppointmentPrice);

export default router;
