import { Request, Response } from "express";
import { ContentReportService } from "../services/content_report.service";
import { AdminActivityService } from "../services/admin_activity.service";
import { ContentReport } from "../models/content_report_model";
import { User } from "../models/user_model";

interface AuthRequest extends Request {
  user?: any;
  userId?: string;
}

export const createContentReport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.userId) {
      res.status(401).json({ status: false, message: "Authentication required" });
      return;
    }

    const report = await ContentReportService.createReport({
      reporterId: req.userId,
      reportedUserId: req.body.reportedUserId,
      contentType: req.body.contentType,
      contentId: String(req.body.contentId),
      reason: req.body.reason,
      details: req.body.details,
      originalUserId: req.body.originalUserId,
      contentPreview: req.body.contentPreview,
      contentThumbnailUrl: req.body.contentThumbnailUrl,
    });

    res.status(201).json({
      status: true,
      message: "Report submitted. Our team will review it shortly.",
      data: { id: report.id, status: report.status },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to submit report";
    const statusCode =
      message.includes("already reported") ||
      message.includes("cannot report") ||
      message.includes("not found")
        ? 400
        : 500;
    res.status(statusCode).json({ status: false, message });
  }
};

export const listContentReports = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const data = await ContentReportService.listReports({
      page: req.query.page ? parseInt(req.query.page as string, 10) : 1,
      limit: req.query.limit ? parseInt(req.query.limit as string, 10) : 20,
      contentType: req.query.contentType as any,
      reason: req.query.reason as any,
      status: (req.query.status as any) || "pending",
      search: req.query.search as string | undefined,
    });

    res.status(200).json({
      status: true,
      message: "Content reports retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error listing content reports:", error);
    res.status(500).json({
      status: false,
      message: error instanceof Error ? error.message : "Failed to list content reports",
    });
  }
};

export const getContentReportById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const data = await ContentReportService.getReportById(req.params.id);
    res.status(200).json({
      status: true,
      message: "Content report retrieved successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to fetch report";
    res.status(message === "Report not found" ? 404 : 500).json({ status: false, message });
  }
};

export const resolveContentReport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    if (!req.userId) {
      res.status(401).json({ status: false, message: "Authentication required" });
      return;
    }

    const data = await ContentReportService.resolveReport(
      req.params.id,
      req.userId,
      req.body.action,
      req.body.adminNote
    );

    try {
      const report = await ContentReport.findByPk(req.params.id, {
        attributes: ["id", "reportedUserId", "contentType"],
      });
      const reportedUser = report
        ? await User.findByPk(report.reportedUserId, {
            attributes: ["id", "name", "email"],
          })
        : null;
      const who = reportedUser?.name || reportedUser?.email || "user";
      const action = req.body.action as "dismiss" | "warn" | "suspend";
      const note = req.body.adminNote
        ? String(req.body.adminNote).slice(0, 500)
        : null;

      if (action === "suspend") {
        await AdminActivityService.record({
          actorId: req.userId,
          type: "Account",
          what: `Suspended ${who} (content report)`,
          on: `User ${reportedUser?.email || report?.reportedUserId || ""}`.trim(),
          note,
          targetType: "content_report",
          targetId: req.params.id,
        });
      } else {
        await AdminActivityService.record({
          actorId: req.userId,
          type: "Content",
          what:
            action === "warn"
              ? `Warned ${who} (content report)`
              : `Dismissed content report on ${who}`,
          on: `Report ${req.params.id}`,
          note,
          targetType: "content_report",
          targetId: req.params.id,
        });
      }
    } catch (activityError) {
      console.error("Failed to record content report activity:", activityError);
    }

    res.status(200).json({
      status: true,
      message: "Report resolved successfully",
      data,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to resolve report";
    const statusCode =
      message === "Report not found" ? 404 : message.includes("already been resolved") ? 400 : 500;
    res.status(statusCode).json({ status: false, message });
  }
};
