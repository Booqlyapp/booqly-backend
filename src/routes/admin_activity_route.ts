import { Router } from "express";
import {
  inviteAdmin,
  listAdminActivity,
  listAdminActivityActors,
  listAdminRoles,
} from "../controllers/admin_activity_controller";
import { authenticateToken, requireRole } from "../middlewares/auth.middleware";

const router = Router();

router.use(authenticateToken, requireRole("admin"));

router.get("/activity", listAdminActivity);
router.get("/activity/actors", listAdminActivityActors);
router.get("/roles", listAdminRoles);
router.post("/roles/invite", inviteAdmin);

export default router;
