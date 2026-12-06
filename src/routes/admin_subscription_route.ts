import { Router } from "express";
import {
  getSubscriptionSummary,
  listSubscriptionActivity,
} from "../controllers/admin_subscription_controller";
import {
  authenticateToken,
  requireRole,
  requireAdminPermission,
} from "../middlewares/auth.middleware";
import { validateQuery, schemas } from "../middlewares/validation.middleware";

const router = Router();

router.use(
  authenticateToken,
  requireRole("admin"),
  requireAdminPermission("money")
);

router.get(
  "/summary",
  validateQuery(schemas.adminSubscriptionSummary),
  getSubscriptionSummary
);

router.get(
  "/",
  validateQuery(schemas.adminListSubscriptions),
  listSubscriptionActivity
);

export default router;
