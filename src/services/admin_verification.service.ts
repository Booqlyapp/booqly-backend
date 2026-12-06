import { Op, QueryTypes, WhereOptions } from "sequelize";
import sequelize from "../config/database";
import { User } from "../models/user_model";
import { NotificationService } from "./notification.service";

export type VerificationDocType = "identity" | "professional" | "business";
export type VerificationFilterStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "all";

const DOC_TYPES: VerificationDocType[] = [
  "identity",
  "professional",
  "business",
];

function toInt(value: string | null | undefined): number {
  const n = parseInt(value || "0", 10);
  return Number.isFinite(n) ? n : 0;
}

function roleLabel(role?: string | null, isTeamMember?: boolean): string {
  if (role === "client") return "Client";
  if (role === "solo") return "Solo pro";
  if (role === "suite") return isTeamMember ? "Team member" : "Suite owner";
  return "User";
}

function docMeta(
  docType: VerificationDocType,
  user: User
): {
  doc: string;
  docSub: string;
  badge: string;
  badgePublic: boolean;
  url: string | null;
  verified: boolean;
} {
  if (docType === "identity") {
    return {
      doc: "Government ID",
      docSub: "Photo ID",
      badge: "Verified Member",
      badgePublic: true,
      url: user.identityDocumentUrl,
      verified: !!user.identityVerified,
    };
  }
  if (docType === "professional") {
    const license = (user.professionalLicenseType || "").trim();
    return {
      doc: "Professional licence",
      docSub: license || "Professional licence",
      badge: license
        ? `Verified Professional · ${license}`
        : "Verified Professional",
      badgePublic: true,
      url: user.professionalDocumentUrl,
      verified: !!user.professionalVerified,
    };
  }
  return {
    doc: "Business document",
    docSub: "Business paperwork",
    badge: "Verified Business",
    badgePublic: true,
    url: user.businessDocumentUrl,
    verified: !!user.businessVerified,
  };
}

function queueStatus(
  verified: boolean,
  url: string | null,
  accountStatus: string | null
): "Pending" | "Approved" | "Rejected" | null {
  if (!url) return null;
  if (verified) return "Approved";
  if (accountStatus === "rejected") return "Rejected";
  return "Pending";
}

function relativeAge(from: Date | string | null | undefined): string {
  if (!from) return "—";
  const then = new Date(from).getTime();
  if (Number.isNaN(then)) return "—";
  const mins = Math.max(0, Math.floor((Date.now() - then) / 60000));
  if (mins < 60) return `${Math.max(1, mins)}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function flagText(
  status: "Pending" | "Approved" | "Rejected",
  docType: VerificationDocType
): string {
  if (status === "Approved") {
    return "This document is marked verified.";
  }
  if (status === "Rejected") {
    return "Automatic or admin check left this document rejected.";
  }
  if (docType === "identity") {
    return "ID uploaded and not verified yet — needs review.";
  }
  if (docType === "professional") {
    return "Licence uploaded and not verified yet — needs review.";
  }
  return "Business document uploaded and not verified yet — needs review.";
}

function monthBounds() {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
  const end = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
  return { start, end };
}

function recomputeAccountFlags(user: User): {
  status: "pending" | "verified" | "rejected";
  accountVerified: boolean;
} {
  const anyVerified =
    !!user.identityVerified ||
    !!user.professionalVerified ||
    !!user.businessVerified;
  if (anyVerified) {
    return { status: "verified", accountVerified: true };
  }
  if (user.status === "rejected") {
    return { status: "rejected", accountVerified: false };
  }
  return { status: "pending", accountVerified: false };
}

function serializeItem(user: User, docType: VerificationDocType) {
  const meta = docMeta(docType, user);
  const status = queueStatus(meta.verified, meta.url, user.status);
  if (!status || !meta.url) return null;

  const displayName =
    (user.businessName && user.role === "suite" && !user.isTeamMember
      ? user.businessName
      : user.name) ||
    user.email ||
    "Unknown";

  return {
    id: `${user.id}__${docType}`,
    userId: user.id,
    docType,
    name: displayName,
    email: user.email,
    role: roleLabel(user.role, user.isTeamMember),
    roleKey: user.role,
    isTeamMember: !!user.isTeamMember,
    doc: meta.doc,
    docSub: meta.docSub,
    badge: meta.badge,
    badgePublic: meta.badgePublic,
    flag: flagText(status, docType),
    age: relativeAge(user.updatedAt),
    status,
    documentUrl: meta.url,
    accountStatus: user.status,
    identityVerified: !!user.identityVerified,
    professionalVerified: !!user.professionalVerified,
    businessVerified: !!user.businessVerified,
    professionalLicenseType: user.professionalLicenseType,
    profilePic: user.profilePic,
    submittedAt: user.updatedAt,
    fields: [
      { k: "Name on account", v: user.name || "—" },
      { k: "Email", v: user.email || "—" },
      { k: "Role", v: roleLabel(user.role, user.isTeamMember) },
      {
        k: "Account status",
        v: user.status || "—",
      },
      ...(docType === "professional"
        ? [
            {
              k: "Licence type",
              v: user.professionalLicenseType || "—",
            },
          ]
        : []),
      {
        k: "Document on file",
        v: meta.url ? "Yes" : "No",
      },
    ],
  };
}

export class AdminVerificationService {
  static async getSummary() {
    const { start, end } = monthBounds();

    const [pendingRow] = await sequelize.query<{ pending: string }>(
      `SELECT (
         COUNT(*) FILTER (
           WHERE "identityDocumentUrl" IS NOT NULL AND "identityVerified" = false
             AND COALESCE(status::text, '') <> 'rejected'
         )
         + COUNT(*) FILTER (
           WHERE "professionalDocumentUrl" IS NOT NULL AND "professionalVerified" = false
             AND COALESCE(status::text, '') <> 'rejected'
         )
         + COUNT(*) FILTER (
           WHERE "businessDocumentUrl" IS NOT NULL AND "businessVerified" = false
             AND COALESCE(status::text, '') <> 'rejected'
         )
       )::text AS pending
       FROM "Users"
       WHERE "deletedAt" IS NULL`,
      { type: QueryTypes.SELECT }
    );

    const [monthRow] = await sequelize.query<{
      verifiedThisMonth: string;
      rejectedThisMonth: string;
    }>(
      `SELECT
         (
           COUNT(*) FILTER (
             WHERE "identityVerified" = true
               AND "updatedAt" >= :start AND "updatedAt" <= :end
           )
           + COUNT(*) FILTER (
             WHERE "professionalVerified" = true
               AND "updatedAt" >= :start AND "updatedAt" <= :end
           )
           + COUNT(*) FILTER (
             WHERE "businessVerified" = true
               AND "updatedAt" >= :start AND "updatedAt" <= :end
           )
         )::text AS "verifiedThisMonth",
         (
           COUNT(*) FILTER (
             WHERE status = 'rejected'
               AND "updatedAt" >= :start AND "updatedAt" <= :end
               AND (
                 ("identityDocumentUrl" IS NOT NULL AND "identityVerified" = false)
                 OR ("professionalDocumentUrl" IS NOT NULL AND "professionalVerified" = false)
                 OR ("businessDocumentUrl" IS NOT NULL AND "businessVerified" = false)
               )
           )
         )::text AS "rejectedThisMonth"
       FROM "Users"
       WHERE "deletedAt" IS NULL`,
      {
        type: QueryTypes.SELECT,
        replacements: { start, end },
      }
    );

    return {
      pending: toInt(pendingRow?.pending),
      verifiedThisMonth: toInt(monthRow?.verifiedThisMonth),
      rejectedThisMonth: toInt(monthRow?.rejectedThisMonth),
      // No review-duration timestamps are stored — do not invent a number.
      avgReviewTime: null as string | null,
    };
  }

  static async list(options: {
    page?: number;
    limit?: number;
    status?: VerificationFilterStatus;
    docType?: VerificationDocType | "all";
    search?: string;
  }) {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 50));
    const status = options.status || "pending";
    const docTypeFilter = options.docType || "all";
    const search = (options.search || "").trim();

    const where: WhereOptions = {
      deletedAt: null,
      [Op.or]: [
        { identityDocumentUrl: { [Op.ne]: null } },
        { professionalDocumentUrl: { [Op.ne]: null } },
        { businessDocumentUrl: { [Op.ne]: null } },
      ],
    };

    if (search) {
      (where as any)[Op.and] = [
        {
          [Op.or]: [
            { name: { [Op.iLike]: `%${search}%` } },
            { email: { [Op.iLike]: `%${search}%` } },
            { businessName: { [Op.iLike]: `%${search}%` } },
          ],
        },
      ];
    }

    const users = await User.findAll({
      where,
      order: [["updatedAt", "DESC"]],
      attributes: [
        "id",
        "name",
        "email",
        "role",
        "businessName",
        "status",
        "accountVerified",
        "identityDocumentUrl",
        "identityVerified",
        "professionalDocumentUrl",
        "professionalVerified",
        "professionalLicenseType",
        "businessDocumentUrl",
        "businessVerified",
        "profilePic",
        "isTeamMember",
        "updatedAt",
        "createdAt",
      ],
    });

    const items: NonNullable<ReturnType<typeof serializeItem>>[] = [];
    for (const user of users) {
      for (const docType of DOC_TYPES) {
        if (docTypeFilter !== "all" && docTypeFilter !== docType) continue;
        const item = serializeItem(user, docType);
        if (!item) continue;
        if (status !== "all") {
          const want =
            status === "pending"
              ? "Pending"
              : status === "approved"
                ? "Approved"
                : "Rejected";
          if (item.status !== want) continue;
        }
        items.push(item);
      }
    }

    const totalItems = items.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;
    const pageItems = items.slice(start, start + limit);

    return {
      items: pageItems,
      pagination: {
        currentPage: safePage,
        totalPages,
        totalItems,
        itemsPerPage: limit,
      },
      filters: {
        status,
        docType: docTypeFilter,
        search: search || null,
      },
    };
  }

  static async getOne(userId: string, docType: VerificationDocType) {
    const user = await User.findOne({
      where: { id: userId, deletedAt: null },
    });
    if (!user) {
      throw Object.assign(new Error("User not found"), { statusCode: 404 });
    }
    const item = serializeItem(user, docType);
    if (!item) {
      throw Object.assign(new Error("No document of this type on file"), {
        statusCode: 404,
      });
    }
    return item;
  }

  static async approve(userId: string, docType: VerificationDocType) {
    const user = await User.findOne({
      where: { id: userId, deletedAt: null },
    });
    if (!user) {
      throw Object.assign(new Error("User not found"), { statusCode: 404 });
    }

    const meta = docMeta(docType, user);
    if (!meta.url) {
      throw Object.assign(new Error("No document uploaded for this type"), {
        statusCode: 400,
      });
    }

    if (docType === "identity") {
      await user.update({
        identityVerified: true,
        status: "verified",
        accountVerified: true,
      });
    } else if (docType === "professional") {
      await user.update({
        professionalVerified: true,
        status: "verified",
        accountVerified: true,
      });
    } else {
      await user.update({
        businessVerified: true,
        status: "verified",
        accountVerified: true,
      });
    }

    await user.reload();

    try {
      if (docType === "identity") {
        await NotificationService.createNotification({
          userId: user.id,
          type: "identity_verified",
          title: "Identity Verified",
          content:
            "Your government-issued photo ID has been verified. You are now a Booqly Verified Member.",
          data: { verificationStatus: "verified", source: "admin" },
          channels: { push: true, in_app: true },
        });
      } else if (docType === "professional") {
        await NotificationService.createNotification({
          userId: user.id,
          type: "professional_verified",
          title: "Professional Licence Verified",
          content:
            "Your professional licence has been verified. Your Verified Professional badge is now active.",
          data: { verificationStatus: "verified", source: "admin" },
          channels: { push: true, in_app: true },
        });
      } else {
        await NotificationService.createNotification({
          userId: user.id,
          type: "business_verified",
          title: "Business Verified",
          content:
            "Your business document has been verified. Your Verified Business badge is now active.",
          data: { verificationStatus: "verified", source: "admin" },
          channels: { push: true, in_app: true },
        });
      }
    } catch (err) {
      console.error("Admin verification approve notification failed:", err);
    }

    return serializeItem(user, docType);
  }

  static async reject(
    userId: string,
    docType: VerificationDocType,
    reason: string
  ) {
    const user = await User.findOne({
      where: { id: userId, deletedAt: null },
    });
    if (!user) {
      throw Object.assign(new Error("User not found"), { statusCode: 404 });
    }

    const meta = docMeta(docType, user);
    if (!meta.url) {
      throw Object.assign(new Error("No document uploaded for this type"), {
        statusCode: 400,
      });
    }

    const cleanReason = (reason || "").trim() || "Document rejected";

    if (docType === "identity") {
      await user.update({ identityVerified: false });
    } else if (docType === "professional") {
      await user.update({ professionalVerified: false });
    } else {
      await user.update({ businessVerified: false });
    }

    await user.reload();
    const account = recomputeAccountFlags(user);
    // Force rejected when this review rejects and nothing else is verified.
    const nextStatus =
      account.accountVerified ? account.status : ("rejected" as const);
    await user.update({
      status: nextStatus,
      accountVerified: nextStatus === "verified",
    });
    await user.reload();

    try {
      if (docType === "identity") {
        await NotificationService.createNotification({
          userId: user.id,
          type: "identity_rejected",
          title: "Identity Verification Failed",
          content: `We could not verify your government-issued photo ID. ${cleanReason}. Please upload a clear photo of a valid ID and try again.`,
          data: {
            verificationStatus: "rejected",
            source: "admin",
            reason: cleanReason,
          },
          channels: { push: true, in_app: true },
        });
      } else if (docType === "professional") {
        await NotificationService.createNotification({
          userId: user.id,
          type: "professional_rejected",
          title: "Professional Licence Rejected",
          content: `We could not verify your professional licence. ${cleanReason}. Please upload a clear document and try again.`,
          data: {
            verificationStatus: "rejected",
            source: "admin",
            reason: cleanReason,
          },
          channels: { push: true, in_app: true },
        });
      } else {
        await NotificationService.createNotification({
          userId: user.id,
          type: "business_rejected",
          title: "Business Document Rejected",
          content: `We could not verify your business document. ${cleanReason}. Please upload a clear document and try again.`,
          data: {
            verificationStatus: "rejected",
            source: "admin",
            reason: cleanReason,
          },
          channels: { push: true, in_app: true },
        });
      }
    } catch (err) {
      console.error("Admin verification reject notification failed:", err);
    }

    return serializeItem(user, docType);
  }

  static async requestUpload(userId: string, docType: VerificationDocType) {
    const user = await User.findOne({
      where: { id: userId, deletedAt: null },
    });
    if (!user) {
      throw Object.assign(new Error("User not found"), { statusCode: 404 });
    }

    const meta = docMeta(docType, user);
    if (!meta.url) {
      throw Object.assign(new Error("No document uploaded for this type"), {
        statusCode: 400,
      });
    }

    if (docType === "identity") {
      await user.update({
        identityDocumentUrl: null,
        identityVerified: false,
      });
    } else if (docType === "professional") {
      await user.update({
        professionalDocumentUrl: null,
        professionalVerified: false,
        professionalLicenseType: null,
      });
    } else {
      await user.update({
        businessDocumentUrl: null,
        businessVerified: false,
      });
    }

    await user.reload();
    const account = recomputeAccountFlags(user);
    await user.update({
      status: account.status,
      accountVerified: account.accountVerified,
    });
    await user.reload();

    try {
      const label =
        docType === "identity"
          ? "government ID"
          : docType === "professional"
            ? "professional licence"
            : "business document";
      const type =
        docType === "identity"
          ? "identity_rejected"
          : docType === "professional"
            ? "professional_rejected"
            : "business_rejected";
      await NotificationService.createNotification({
        userId: user.id,
        type: type as any,
        title: "New document needed",
        content: `Please upload a new ${label}. Your previous upload was cleared and needs to be replaced.`,
        data: {
          verificationStatus: "reupload_requested",
          source: "admin",
          docType,
        },
        channels: { push: true, in_app: true },
      });
    } catch (err) {
      console.error("Admin verification reupload notification failed:", err);
    }

    return {
      userId: user.id,
      docType,
      cleared: true,
      accountStatus: user.status,
    };
  }
}
