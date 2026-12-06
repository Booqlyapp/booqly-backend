import { Router } from "express";
import {
  approveVerification,
  getVerificationItem,
  getVerificationSummary,
  listVerificationQueue,
  rejectVerification,
  requestVerificationUpload,
} from "../controllers/admin_verification_controller";
import {
  authenticateToken,
  requireRole,
  requireAdminPermission,
} from "../middlewares/auth.middleware";
import {
  validate,
  validateQuery,
  validateUUID,
  schemas,
} from "../middlewares/validation.middleware";

const router = Router();

router.use(
  authenticateToken,
  requireRole("admin"),
  requireAdminPermission("verification")
);

router.get(
  "/summary",
  getVerificationSummary
);
router.get(
  "/",
  validateQuery(schemas.adminListVerification),
  listVerificationQueue
);
router.get(
  "/:userId/:docType",
  validateUUID("userId"),
  getVerificationItem
);
router.post(
  "/:userId/:docType/approve",
  validateUUID("userId"),
  approveVerification
);
router.post(
  "/:userId/:docType/reject",
  validateUUID("userId"),
  validate(schemas.adminRejectVerification),
  rejectVerification
);
router.post(
  "/:userId/:docType/request-upload",
  validateUUID("userId"),
  requestVerificationUpload
);

export default router;
