import { Request, Response } from "express";
import { AnnouncementService } from "../services/announcement.service";
import { AdminActivityService } from "../services/admin_activity.service";

interface AuthRequest extends Request {
  user?: any;
  userId?: string;
}

async function recordAnnouncementActivity(
  req: AuthRequest,
  what: string,
  title: string | undefined,
  id: string,
  note?: string | null
) {
  const actorId = req.userId || req.user?.id;
  if (!actorId) return;
  await AdminActivityService.record({
    actorId,
    type: "Account",
    what,
    on: title ? `Announcement "${title}"` : `Announcement ${id}`,
    note: note || null,
    targetType: "announcement",
    targetId: id,
  });
}

export const getAnnouncementStats = async (
  _req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.getStats();
    res.status(200).json({
      status: true,
      message: "Announcement stats retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error fetching announcement stats:", error);
    res.status(500).json({
      status: false,
      message: error instanceof Error ? error.message : "Failed to fetch announcement stats",
    });
  }
};

export const listAnnouncements = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.list({
      page: req.query.page ? parseInt(req.query.page as string, 10) : 1,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : 20,
      status: req.query.status as any,
      type: req.query.type as any,
      audience: req.query.audience as any,
      search: req.query.search as string | undefined,
    });

    res.status(200).json({
      status: true,
      message: "Announcements retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error listing announcements:", error);
    res.status(500).json({
      status: false,
      message: error instanceof Error ? error.message : "Failed to list announcements",
    });
  }
};

export const getAnnouncementById = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.getById(req.params.id);
    res.status(200).json({
      status: true,
      message: "Announcement retrieved successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch announcement";
    res.status(message === "Announcement not found" ? 404 : 500).json({
      status: false,
      message,
    });
  }
};

export const createAnnouncement = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    if (!req.userId) {
      res.status(401).json({ status: false, message: "Authentication required" });
      return;
    }

    const data = await AnnouncementService.create({
      ...req.body,
      createdById: req.userId,
    });

    const created = data as any;
    const createdStatus = String(created?.status || "");
    await recordAnnouncementActivity(
      req,
      createdStatus === "published"
        ? `Published announcement "${created?.title || req.body?.title || ""}"`
        : createdStatus === "scheduled"
          ? `Scheduled announcement "${created?.title || req.body?.title || ""}"`
          : `Created announcement "${created?.title || req.body?.title || ""}"`,
      created?.title || req.body?.title,
      created?.id || "",
    );

    res.status(201).json({
      status: true,
      message: "Announcement created successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to create announcement";
    const statusCode =
      message.includes("required") || message.includes("must be") ? 400 : 500;
    res.status(statusCode).json({ status: false, message });
  }
};

export const updateAnnouncement = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.update(req.params.id, req.body);
    await recordAnnouncementActivity(
      req,
      "Updated announcement",
      (data as any)?.title,
      req.params.id
    );
    res.status(200).json({
      status: true,
      message: "Announcement updated successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to update announcement";
    const statusCode =
      message === "Announcement not found"
        ? 404
        : message.includes("required") || message.includes("must be")
          ? 400
          : 500;
    res.status(statusCode).json({ status: false, message });
  }
};

export const publishAnnouncement = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.publish(req.params.id);
    await recordAnnouncementActivity(
      req,
      `Published announcement "${(data as any)?.title || req.params.id}"`,
      (data as any)?.title,
      req.params.id
    );
    res.status(200).json({
      status: true,
      message: "Announcement published successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to publish announcement";
    const statusCode =
      message === "Announcement not found"
        ? 404
        : message.includes("Cannot")
          ? 400
          : 500;
    res.status(statusCode).json({ status: false, message });
  }
};

export const scheduleAnnouncement = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.schedule(req.params.id, req.body.scheduledAt);
    await recordAnnouncementActivity(
      req,
      `Scheduled announcement "${(data as any)?.title || req.params.id}"`,
      (data as any)?.title,
      req.params.id,
      req.body.scheduledAt ? `For ${req.body.scheduledAt}` : null
    );
    res.status(200).json({
      status: true,
      message: "Announcement scheduled successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to schedule announcement";
    const statusCode =
      message === "Announcement not found"
        ? 404
        : message.includes("must be") || message.includes("Invalid")
          ? 400
          : 500;
    res.status(statusCode).json({ status: false, message });
  }
};

export const unpublishAnnouncement = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AnnouncementService.unpublish(req.params.id);
    await recordAnnouncementActivity(
      req,
      `Unpublished announcement "${(data as any)?.title || req.params.id}"`,
      (data as any)?.title,
      req.params.id
    );
    res.status(200).json({
      status: true,
      message: "Announcement moved to drafts",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to unpublish announcement";
    res.status(message === "Announcement not found" ? 404 : 500).json({
      status: false,
      message,
    });
  }
};

export const deleteAnnouncement = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    let deletedTitle: string | undefined;
    try {
      deletedTitle = ((await AnnouncementService.getById(req.params.id)) as any)?.title;
    } catch {
      deletedTitle = undefined;
    }
    const data = await AnnouncementService.remove(req.params.id);
    await recordAnnouncementActivity(
      req,
      `Deleted announcement "${deletedTitle || req.params.id}"`,
      deletedTitle,
      req.params.id
    );
    res.status(200).json({
      status: true,
      message: "Announcement deleted successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to delete announcement";
    res.status(message === "Announcement not found" ? 404 : 500).json({
      status: false,
      message,
    });
  }
};
