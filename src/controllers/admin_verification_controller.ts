import { Request, Response } from "express";
import {
  AdminVerificationService,
  VerificationDocType,
  VerificationFilterStatus,
} from "../services/admin_verification.service";

interface AuthRequest extends Request {
  user?: any;
  userId?: string;
}

const DOC_TYPES = new Set<VerificationDocType>([
  "identity",
  "professional",
  "business",
]);

const STATUSES = new Set<VerificationFilterStatus>([
  "pending",
  "approved",
  "rejected",
  "all",
]);

function parseDocType(value: unknown): VerificationDocType | null {
  const key = String(value || "");
  return DOC_TYPES.has(key as VerificationDocType)
    ? (key as VerificationDocType)
    : null;
}

function parseStatus(value: unknown): VerificationFilterStatus {
  const key = String(value || "pending") as VerificationFilterStatus;
  return STATUSES.has(key) ? key : "pending";
}

/**
 * GET /admin/verification/summary
 */
export const getVerificationSummary = async (
  _req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const data = await AdminVerificationService.getSummary();
    res.status(200).json({
      status: true,
      message: "Verification summary retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error loading verification summary:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load verification right now. Please try again.",
    });
  }
};

/**
 * GET /admin/verification
 */
export const listVerificationQueue = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const page = parseInt(String(req.query.page || "1"), 10) || 1;
    const limit = parseInt(String(req.query.limit || "50"), 10) || 50;
    const status = parseStatus(req.query.status);
    const docTypeRaw = String(req.query.docType || "all");
    const docType =
      docTypeRaw === "all"
        ? "all"
        : parseDocType(docTypeRaw) || ("all" as const);
    const search =
      typeof req.query.search === "string" ? req.query.search : undefined;

    const data = await AdminVerificationService.list({
      page,
      limit,
      status,
      docType,
      search,
    });

    res.status(200).json({
      status: true,
      message: "Verification queue retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error listing verification queue:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load verification right now. Please try again.",
    });
  }
};

/**
 * GET /admin/verification/:userId/:docType
 */
export const getVerificationItem = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const docType = parseDocType(req.params.docType);
    if (!docType) {
      res.status(400).json({
        status: false,
        message: "docType must be identity, professional, or business",
      });
      return;
    }

    const data = await AdminVerificationService.getOne(
      String(req.params.userId),
      docType
    );
    res.status(200).json({
      status: true,
      message: "Verification item retrieved successfully",
      data,
    });
  } catch (error: any) {
    const code = error?.statusCode || 500;
    console.error("Error loading verification item:", error);
    res.status(code).json({
      status: false,
      message:
        code === 404
          ? error.message || "Document not found"
          : "Unable to load this document right now. Please try again.",
    });
  }
};

/**
 * POST /admin/verification/:userId/:docType/approve
 */
export const approveVerification = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const docType = parseDocType(req.params.docType);
    if (!docType) {
      res.status(400).json({
        status: false,
        message: "docType must be identity, professional, or business",
      });
      return;
    }

    const data = await AdminVerificationService.approve(
      String(req.params.userId),
      docType
    );
    res.status(200).json({
      status: true,
      message: "Document approved",
      data,
    });
  } catch (error: any) {
    const code = error?.statusCode || 500;
    console.error("Error approving verification:", error);
    res.status(code).json({
      status: false,
      message:
        code === 400 || code === 404
          ? error.message
          : "Unable to approve this document right now. Please try again.",
    });
  }
};

/**
 * POST /admin/verification/:userId/:docType/reject
 */
export const rejectVerification = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const docType = parseDocType(req.params.docType);
    if (!docType) {
      res.status(400).json({
        status: false,
        message: "docType must be identity, professional, or business",
      });
      return;
    }

    const reason =
      typeof req.body?.reason === "string" ? req.body.reason : "";
    const data = await AdminVerificationService.reject(
      String(req.params.userId),
      docType,
      reason
    );
    res.status(200).json({
      status: true,
      message: "Document rejected",
      data,
    });
  } catch (error: any) {
    const code = error?.statusCode || 500;
    console.error("Error rejecting verification:", error);
    res.status(code).json({
      status: false,
      message:
        code === 400 || code === 404
          ? error.message
          : "Unable to reject this document right now. Please try again.",
    });
  }
};

/**
 * POST /admin/verification/:userId/:docType/request-upload
 */
export const requestVerificationUpload = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const docType = parseDocType(req.params.docType);
    if (!docType) {
      res.status(400).json({
        status: false,
        message: "docType must be identity, professional, or business",
      });
      return;
    }

    const data = await AdminVerificationService.requestUpload(
      String(req.params.userId),
      docType
    );
    res.status(200).json({
      status: true,
      message: "User asked to upload a new document",
      data,
    });
  } catch (error: any) {
    const code = error?.statusCode || 500;
    console.error("Error requesting verification re-upload:", error);
    res.status(code).json({
      status: false,
      message:
        code === 400 || code === 404
          ? error.message
          : "Unable to request a new upload right now. Please try again.",
    });
  }
};
