import { Router, Request, Response, NextFunction } from "express";
import {
  listUsers,
  getUserByIdAdmin,
  updateUserByAdmin,
  deleteUserByAdmin,
  getUserBookingHistoryAdmin,
  messageUserByAdmin,
} from "../controllers/admin_user_controller";
import {
  authenticateToken,
  requireRole,
  requireAdminPermission,
} from "../middlewares/auth.middleware";
import { validate, validateQuery, validateUUID, schemas } from "../middlewares/validation.middleware";

const router = Router();

/**
 * PUT /:id — changing suspension state needs the `suspend` permission;
 * other profile edits only need `view_users`.
 */
const requireUpdateUserPermission = (
  req: Request,
  res: Response,
  next: NextFunction
): void => {
  const permission =
    req.body && req.body.isSuspended !== undefined ? "suspend" : "view_users";
  requireAdminPermission(permission)(req as any, res, next);
};

router.use(authenticateToken, requireRole("admin"));

// List users (paginated, filterable, searchable)
router.get("/", requireAdminPermission("view_users"), validateQuery(schemas.adminListUsers), listUsers);

// Get a single user
router.get("/:id", requireAdminPermission("view_users"), validateUUID("id"), getUserByIdAdmin);

// Get a user's booking history (client bookings made, or provider bookings received)
router.get(
  "/:id/bookings",
  requireAdminPermission("view_users"),
  validateUUID("id"),
  validateQuery(schemas.adminUserBookingHistory),
  getUserBookingHistoryAdmin
);

// Send in-app chat message to a user
router.post(
  "/:id/message",
  requireAdminPermission("view_users"),
  validateUUID("id"),
  validate(schemas.adminSendUserMessage),
  messageUserByAdmin
);

// Update a user
router.put(
  "/:id",
  requireUpdateUserPermission,
  validateUUID("id"),
  validate(schemas.adminUpdateUser),
  updateUserByAdmin
);

// Delete a user (soft delete by default, ?force=true to hard delete)
router.delete(
  "/:id",
  requireAdminPermission("suspend"),
  validateUUID("id"),
  deleteUserByAdmin
);

export default router;
