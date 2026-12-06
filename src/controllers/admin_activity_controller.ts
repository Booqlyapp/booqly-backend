import { Response } from "express";
import { AuthRequest } from "../middlewares/auth.middleware";
import { AdminActivityService } from "../services/admin_activity.service";
import { adminHasPermission, normalizeAdminRole } from "../services/admin_rbac";

const MSG = "Unable to load admin activity right now. Please try again.";

export const listAdminActivity = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AdminActivityService.list({
      actorId: req.query.actorId as string | undefined,
      type: req.query.type as string | undefined,
      page: req.query.page ? parseInt(String(req.query.page), 10) : 1,
      limit: req.query.limit ? parseInt(String(req.query.limit), 10) : 25,
      viewerId: req.userId,
    });
    res.status(200).json({
      status: true,
      message: "Admin activity retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error listing admin activity:", error);
    res.status(500).json({ status: false, message: MSG });
  }
};

export const listAdminActivityActors = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const actors = await AdminActivityService.listActors(req.userId);
    res.status(200).json({
      status: true,
      message: "Admin actors retrieved successfully",
      data: { actors },
    });
  } catch (error) {
    console.error("Error listing admin actors:", error);
    res.status(500).json({ status: false, message: MSG });
  }
};

export const listAdminRoles = async (
  _req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const roles = await AdminActivityService.listRoles();
    res.status(200).json({
      status: true,
      message: "Admin roles retrieved successfully",
      data: {
        roles,
        note: "Opening IDs and chat logs always asks for a reason and lands in the activity log.",
      },
    });
  } catch (error) {
    console.error("Error listing admin roles:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load admin roles right now. Please try again.",
    });
  }
};

export const inviteAdmin = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const actorRole = normalizeAdminRole((req.user as any)?.adminRole);
    if (!adminHasPermission(actorRole, "roles")) {
      res.status(403).json({
        status: false,
        message: "Only owners can invite admins.",
      });
      return;
    }

    const invitedById = req.userId || req.user?.id;
    if (!invitedById) {
      res.status(401).json({
        status: false,
        message: "Authentication required",
      });
      return;
    }

    const result = await AdminActivityService.inviteAdmin({
      email: req.body?.email,
      name: req.body?.name,
      adminRole: req.body?.adminRole || "support",
      invitedById,
    });

    res.status(201).json({
      status: true,
      message: `Invite sent. They’ll get the ${result.roleLabel} role until you change it.`,
      data: result,
    });
  } catch (error: any) {
    const statusCode = error?.statusCode || 500;
    if (statusCode === 502 && error?.tempPassword) {
      res.status(201).json({
        status: true,
        message:
          "Admin created, but invite email failed. Temporary password is in the response — share it securely.",
        data: {
          email: req.body?.email,
          adminRole: "support",
          tempPassword: error.tempPassword,
          emailFailed: true,
        },
      });
      return;
    }
    if (statusCode >= 400 && statusCode < 500) {
      res.status(statusCode).json({
        status: false,
        message: error?.message || "Unable to invite this admin.",
      });
      return;
    }
    console.error("Error inviting admin:", error);
    res.status(500).json({
      status: false,
      message: "Unable to invite this admin right now. Please try again.",
    });
  }
};
