import { Op, QueryTypes } from "sequelize";
import sequelize from "../config/database";
import {
  SupportTicket,
  SupportTicketCategory,
  SupportTicketPriority,
  SupportTicketStatus,
} from "../models/support_ticket_model";
import { SupportTicketMessage } from "../models/support_ticket_message_model";
import { User } from "../models/user_model";
import { ContactService } from "./contact.service";

const USER_ATTRS = ["id", "name", "email", "role", "profilePic", "businessName", "isTeamMember"];

const CATEGORY_LABELS: Record<SupportTicketCategory, string> = {
  billing: "Billing",
  app_issue: "App Issue",
  verification: "Verification",
  account: "Account",
  payment: "Payment",
};

const STATUS_LABELS: Record<SupportTicketStatus, string> = {
  open: "Open",
  in_progress: "In Progress",
  resolved: "Resolved",
  closed: "Closed",
};

const PRIORITY_LABELS: Record<SupportTicketPriority, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};

export interface CreateSupportTicketInput {
  userId: string;
  createdById: string;
  category: SupportTicketCategory;
  subject: string;
  description: string;
  priority?: SupportTicketPriority;
  assignedToId?: string | null;
  attachments?: string[] | null;
  status?: SupportTicketStatus;
}

export interface UpdateSupportTicketInput {
  category?: SupportTicketCategory;
  subject?: string;
  description?: string;
  status?: SupportTicketStatus;
  priority?: SupportTicketPriority;
  assignedToId?: string | null;
  attachments?: string[] | null;
}

export class SupportTicketService {
  static async getStats() {
    const now = new Date();
    const last7Start = new Date(now);
    last7Start.setDate(last7Start.getDate() - 7);
    const prev7Start = new Date(now);
    prev7Start.setDate(prev7Start.getDate() - 14);

    const [
      total,
      open,
      inProgress,
      resolved,
      totalLast7,
      totalPrev7,
      openLast7,
      openPrev7,
      inProgressLast7,
      inProgressPrev7,
      resolvedLast7,
      resolvedPrev7,
      avgResponseHours,
      avgResponseHoursPrev,
    ] = await Promise.all([
      SupportTicket.count(),
      SupportTicket.count({ where: { status: "open" } }),
      SupportTicket.count({ where: { status: "in_progress" } }),
      SupportTicket.count({ where: { status: "resolved" } }),
      SupportTicket.count({ where: { createdAt: { [Op.gte]: last7Start } } }),
      SupportTicket.count({
        where: { createdAt: { [Op.gte]: prev7Start, [Op.lt]: last7Start } },
      }),
      SupportTicket.count({
        where: { status: "open", createdAt: { [Op.gte]: last7Start } },
      }),
      SupportTicket.count({
        where: {
          status: "open",
          createdAt: { [Op.gte]: prev7Start, [Op.lt]: last7Start },
        },
      }),
      SupportTicket.count({
        where: { status: "in_progress", createdAt: { [Op.gte]: last7Start } },
      }),
      SupportTicket.count({
        where: {
          status: "in_progress",
          createdAt: { [Op.gte]: prev7Start, [Op.lt]: last7Start },
        },
      }),
      SupportTicket.count({
        where: {
          status: "resolved",
          resolvedAt: { [Op.gte]: last7Start },
        },
      }),
      SupportTicket.count({
        where: {
          resolvedAt: { [Op.gte]: prev7Start, [Op.lt]: last7Start },
        },
      }),
      this.getAverageResponseHours(last7Start, now),
      this.getAverageResponseHours(prev7Start, last7Start),
    ]);

    const [avgResolveHours, avgResolveHoursPrev] = await Promise.all([
      this.getAverageResolveHours(last7Start, now),
      this.getAverageResolveHours(prev7Start, last7Start),
    ]);

    return {
      totalTickets: {
        count: total,
        percentChange: this.percentChange(totalLast7, totalPrev7),
      },
      openTickets: {
        count: open,
        percentChange: this.percentChange(openLast7, openPrev7),
      },
      inProgress: {
        count: inProgress,
        percentChange: this.percentChange(inProgressLast7, inProgressPrev7),
      },
      resolved: {
        count: resolved,
        percentChange: this.percentChange(resolvedLast7, resolvedPrev7),
      },
      resolvedThisWeek: {
        count: resolvedLast7,
        percentChange: this.percentChange(resolvedLast7, resolvedPrev7),
      },
      avgResponseTime: {
        hours: avgResponseHours,
        percentChange: this.percentChange(avgResponseHours, avgResponseHoursPrev),
      },
      avgResolveTime: {
        hours: avgResolveHours,
        percentChange: this.percentChange(
          avgResolveHours ?? 0,
          avgResolveHoursPrev ?? 0
        ),
      },
      unreadReplies: {
        count: await this.getTotalUnreadCount(),
      },
      period: "last_7_days",
    };
  }

  static async list(filters: {
    page?: number;
    limit?: number;
    status?: SupportTicketStatus | "all";
    category?: SupportTicketCategory;
    priority?: SupportTicketPriority;
    search?: string;
    assignedToId?: string;
    userId?: string;
  }) {
    const page = filters.page || 1;
    const limit = Math.min(filters.limit || 20, 100);
    const offset = (page - 1) * limit;

    const where: any = {};
    if (filters.status && filters.status !== "all") {
      where.status = filters.status;
    }
    if (filters.category) where.category = filters.category;
    if (filters.priority) where.priority = filters.priority;
    if (filters.assignedToId) where.assignedToId = filters.assignedToId;
    if (filters.userId) where.userId = filters.userId;

    if (filters.search) {
      const term = `%${filters.search}%`;
      where[Op.or] = [
        { ticketNumber: { [Op.iLike]: term } },
        { subject: { [Op.iLike]: term } },
        { description: { [Op.iLike]: term } },
      ];
    }

    const { count, rows } = await SupportTicket.findAndCountAll({
      where,
      include: [
        { model: User, as: "user", attributes: USER_ATTRS },
        { model: User, as: "assignedTo", attributes: USER_ATTRS, required: false },
        { model: User, as: "createdBy", attributes: USER_ATTRS, required: false },
      ],
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });

    const unreadMap = await this.getUnreadCountMap(rows.map((row) => row.id));

    return {
      tickets: rows.map((row) =>
        this.serializeTicket(row, unreadMap.get(row.id) || 0)
      ),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit) || 1,
        totalItems: count,
        itemsPerPage: limit,
      },
    };
  }

  static async getById(
    id: string,
    options?: {
      includeInternal?: boolean;
      requesterId?: string;
      markAdminRead?: boolean;
    }
  ) {
    const ticket = await SupportTicket.findByPk(id, {
      include: [
        { model: User, as: "user", attributes: USER_ATTRS },
        { model: User, as: "assignedTo", attributes: USER_ATTRS, required: false },
        { model: User, as: "createdBy", attributes: USER_ATTRS, required: false },
      ],
    });
    if (!ticket) {
      throw new Error("Support ticket not found");
    }

    if (options?.requesterId && ticket.userId !== options.requesterId) {
      const requester = await User.findByPk(options.requesterId);
      if (!requester || requester.role !== "admin") {
        throw new Error("Access denied");
      }
    }

    if (options?.markAdminRead) {
      await ticket.update({ adminLastReadAt: new Date() });
    }

    const messageWhere: any = { ticketId: ticket.id };
    if (!options?.includeInternal) {
      messageWhere.isInternal = false;
    }

    const messages = await SupportTicketMessage.findAll({
      where: messageWhere,
      include: [{ model: User, as: "sender", attributes: USER_ATTRS }],
      order: [["createdAt", "ASC"]],
    });

    const unreadCount = options?.markAdminRead
      ? 0
      : (await this.getUnreadCountMap([ticket.id])).get(ticket.id) || 0;

    const payload = {
      ...this.serializeTicket(ticket, unreadCount),
      messages: messages.map((msg) => this.serializeMessage(msg)),
    };

    if (options?.markAdminRead) {
      await this.emitTicketUpdated(payload);
    }

    return payload;
  }

  static async create(input: CreateSupportTicketInput) {
    const user = await User.findByPk(input.userId);
    if (!user) {
      throw new Error("User not found");
    }

    if (input.assignedToId) {
      const assignee = await User.findByPk(input.assignedToId);
      if (!assignee || assignee.role !== "admin") {
        throw new Error("Assignee must be an admin user");
      }
    }

    const ticketNumber = await this.nextTicketNumber();
    const status = input.status || "open";
    const now = new Date();
    const assignedToId = input.assignedToId?.trim() || null;

    const ticket = await SupportTicket.create({
      ticketNumber,
      userId: input.userId,
      createdById: input.createdById,
      category: input.category,
      subject: input.subject.trim().slice(0, 100),
      description: input.description.trim().slice(0, 1000),
      status,
      priority: input.priority || "medium",
      assignedToId,
      attachments: input.attachments || [],
      firstResponseAt: null,
      resolvedAt: status === "resolved" ? now : null,
      closedAt: status === "closed" ? now : null,
    });

    await SupportTicketMessage.create({
      ticketId: ticket.id,
      senderId: input.createdById,
      message: input.description.trim().slice(0, 1000),
      attachments: input.attachments || [],
      isInternal: false,
    });

    return this.getById(ticket.id, { includeInternal: true });
  }

  static async update(id: string, input: UpdateSupportTicketInput) {
    const ticket = await SupportTicket.findByPk(id);
    if (!ticket) {
      throw new Error("Support ticket not found");
    }

    if (input.assignedToId) {
      const assignee = await User.findByPk(input.assignedToId);
      if (!assignee || assignee.role !== "admin") {
        throw new Error("Assignee must be an admin user");
      }
    }

    const updates: Partial<SupportTicket> = {};
    if (input.category !== undefined) updates.category = input.category;
    if (input.subject !== undefined) updates.subject = input.subject.trim().slice(0, 100);
    if (input.description !== undefined) {
      updates.description = input.description.trim().slice(0, 1000);
    }
    if (input.priority !== undefined) updates.priority = input.priority;
    if (input.assignedToId !== undefined) {
      updates.assignedToId = input.assignedToId?.trim() || null;
    }
    if (input.attachments !== undefined) updates.attachments = input.attachments;

    if (input.status !== undefined && input.status !== ticket.status) {
      updates.status = input.status;
      const now = new Date();
      if (input.status === "resolved") {
        updates.resolvedAt = now;
        updates.closedAt = null;
      } else if (input.status === "closed") {
        updates.closedAt = now;
        if (!ticket.resolvedAt) updates.resolvedAt = now;
      } else if (input.status === "open" || input.status === "in_progress") {
        updates.resolvedAt = null;
        updates.closedAt = null;
      }
    }

    await ticket.update(updates);
    return this.getById(id, { includeInternal: true });
  }

  static async addMessage(input: {
    ticketId: string;
    senderId: string;
    message: string;
    attachments?: string[] | null;
    isInternal?: boolean;
    isAdmin?: boolean;
  }) {
    const ticket = await SupportTicket.findByPk(input.ticketId);
    if (!ticket) {
      throw new Error("Support ticket not found");
    }

    if (!input.isAdmin && ticket.userId !== input.senderId) {
      throw new Error("Access denied");
    }

    if (ticket.status === "closed") {
      throw new Error("Cannot reply to a closed ticket");
    }

    const message = await SupportTicketMessage.create({
      ticketId: ticket.id,
      senderId: input.senderId,
      message: input.message.trim(),
      attachments: input.attachments || [],
      isInternal: input.isAdmin ? !!input.isInternal : false,
    });

    const sender = await User.findByPk(input.senderId);
    const updates: Partial<SupportTicket> = {};

    if (sender?.role === "admin" && !ticket.firstResponseAt && !input.isInternal) {
      updates.firstResponseAt = new Date();
    }

    if (sender?.role === "admin" && ticket.status === "open" && !input.isInternal) {
      updates.status = "in_progress";
    }

    if (Object.keys(updates).length > 0) {
      await ticket.update(updates);
    }

    // Admin public replies email the ticket owner. User email replies come
    // back via the Brevo inbound webhook into this same ticket thread.
    if (input.isAdmin && !input.isInternal) {
      try {
        const ticketUser = await User.findByPk(ticket.userId, {
          attributes: ["id", "name", "email", "businessName"],
        });
        if (ticketUser?.email) {
          await ContactService.sendSupportReplyToUser({
            toEmail: ticketUser.email,
            toName:
              ticketUser.name ||
              ticketUser.businessName ||
              ticketUser.email,
            ticketNumber: ticket.ticketNumber,
            subject: ticket.subject,
            message: input.message.trim(),
            adminName:
              sender?.name ||
              sender?.businessName ||
              "Booqly Support",
          });
        }
      } catch (emailError) {
        console.error(
          "Failed to email support reply to user:",
          emailError
        );
      }
    }

    const fullTicket = await this.getById(ticket.id, {
      includeInternal: !!input.isAdmin,
      requesterId: input.senderId,
    });

    // Always push the admin-shaped ticket (incl. internals) for Support UI.
    const adminTicket = input.isAdmin
      ? fullTicket
      : await this.getById(ticket.id, { includeInternal: true });
    await this.emitTicketUpdated(adminTicket);

    return fullTicket;
  }

  /**
   * Attach an inbound email reply to a support ticket (not in-app chat).
   */
  private static normalizeEmail(email: string): string {
    const raw = String(email || "")
      .trim()
      .toLowerCase();
    const [local, domain] = raw.split("@");
    if (!local || !domain) return raw;
    // Gmail ignores dots / +tags in the local part for delivery identity.
    if (domain === "gmail.com" || domain === "googlemail.com") {
      const base = local.split("+")[0].replace(/\./g, "");
      return `${base}@gmail.com`;
    }
    return `${local.split("+")[0]}@${domain}`;
  }

  static async addMessageFromInboundEmail(input: {
    ticketNumber: string;
    fromEmail: string;
    message: string;
  }) {
    const ticketNumber = String(input.ticketNumber || "")
      .trim()
      .toUpperCase();
    const fromEmail = String(input.fromEmail || "")
      .trim()
      .toLowerCase();
    const body = String(input.message || "").trim();

    if (!ticketNumber || !fromEmail || !body) {
      throw new Error("Missing ticket number, sender email, or message");
    }

    const ticket = await SupportTicket.findOne({
      where: { ticketNumber },
    });
    if (!ticket) {
      throw new Error("Support ticket not found");
    }

    const ticketUser = await User.findByPk(ticket.userId, {
      attributes: ["id", "email"],
    });
    if (!ticketUser?.email) {
      throw new Error("Ticket user not found");
    }

    const ownerEmail = ticketUser.email.trim().toLowerCase();
    const ownerNorm = this.normalizeEmail(ownerEmail);
    const fromNorm = this.normalizeEmail(fromEmail);
    if (ownerEmail !== fromEmail && ownerNorm !== fromNorm) {
      throw new Error(
        `Sender email does not match ticket owner (got ${fromEmail})`
      );
    }

    if (ticket.status === "closed") {
      await ticket.update({ status: "in_progress", closedAt: null });
    } else if (ticket.status === "resolved") {
      await ticket.update({ status: "in_progress", resolvedAt: null });
    }

    return this.addMessage({
      ticketId: ticket.id,
      senderId: ticketUser.id,
      message: body,
      isInternal: false,
      isAdmin: false,
    });
  }

  static async listAssignees() {
    const admins = await User.findAll({
      where: { role: "admin" },
      attributes: USER_ATTRS,
      order: [["name", "ASC"]],
    });

    return admins.map((admin) => this.serializeUser(admin));
  }

  private static async nextTicketNumber(): Promise<string> {
    const [row] = await sequelize.query<{ max: string | null }>(
      `SELECT MAX(
         CASE
           WHEN "ticketNumber" ~ '^TK-[0-9]+$'
           THEN CAST(SUBSTRING("ticketNumber" FROM 4) AS INTEGER)
           ELSE 0
         END
       ) AS max
       FROM "SupportTickets"`,
      { type: QueryTypes.SELECT }
    );

    const next = (parseInt(row?.max || "0", 10) || 0) + 1;
    return `TK-${String(next).padStart(4, "0")}`;
  }

  private static async getAverageResponseHours(start: Date, end: Date): Promise<number> {
    const [row] = await sequelize.query<{ avgHours: string | null }>(
      `SELECT AVG(
         EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) / 3600.0
       ) AS "avgHours"
       FROM "SupportTickets"
       WHERE "firstResponseAt" IS NOT NULL
         AND "firstResponseAt" BETWEEN :start AND :end`,
      {
        replacements: { start, end },
        type: QueryTypes.SELECT,
      }
    );

    const value = parseFloat(row?.avgHours || "0");
    return Math.round(value * 10) / 10;
  }

  private static async getAverageResolveHours(start: Date, end: Date): Promise<number | null> {
    const [row] = await sequelize.query<{ avgHours: string | null }>(
      `SELECT AVG(
         EXTRACT(EPOCH FROM ("resolvedAt" - "createdAt")) / 3600.0
       ) AS "avgHours"
       FROM "SupportTickets"
       WHERE "resolvedAt" IS NOT NULL
         AND "resolvedAt" BETWEEN :start AND :end`,
      {
        replacements: { start, end },
        type: QueryTypes.SELECT,
      }
    );

    if (row?.avgHours == null) return null;
    const value = parseFloat(row.avgHours);
    if (!Number.isFinite(value)) return null;
    return Math.round(value * 10) / 10;
  }

  private static percentChange(current: number, previous: number): number {
    if (previous === 0) {
      return current > 0 ? 100 : 0;
    }
    return Math.round((((current - previous) / previous) * 100) * 10) / 10;
  }

  private static roleLabel(user: User): string {
    if (user.role === "client") return "Client";
    if (user.role === "solo") return "Solo Pro";
    if (user.role === "suite") {
      return user.isTeamMember ? "Suite Pro" : "Suite Owner";
    }
    if (user.role === "admin") return "Admin";
    return user.role;
  }

  private static serializeUser(user: User | null | undefined) {
    if (!user) return null;
    return {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      roleLabel: this.roleLabel(user),
      profilePic: user.profilePic,
      businessName: user.businessName,
    };
  }

  private static async getUnreadCountMap(
    ticketIds: string[]
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (!ticketIds.length) return map;

    const rows = await sequelize.query<{ ticketId: string; count: string }>(
      `SELECT m."ticketId" AS "ticketId", COUNT(*)::text AS count
       FROM "SupportTicketMessages" m
       INNER JOIN "Users" u ON u.id = m."senderId"
       INNER JOIN "SupportTickets" t ON t.id = m."ticketId"
       WHERE m."ticketId" IN (:ticketIds)
         AND u.role <> 'admin'
         AND m."isInternal" = false
         AND (t."adminLastReadAt" IS NULL OR m."createdAt" > t."adminLastReadAt")
       GROUP BY m."ticketId"`,
      {
        replacements: { ticketIds },
        type: QueryTypes.SELECT,
      }
    );

    for (const row of rows || []) {
      map.set(row.ticketId, parseInt(row.count, 10) || 0);
    }
    return map;
  }

  static async getTotalUnreadCount(): Promise<number> {
    const [row] = await sequelize.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM "SupportTicketMessages" m
       INNER JOIN "Users" u ON u.id = m."senderId"
       INNER JOIN "SupportTickets" t ON t.id = m."ticketId"
       WHERE u.role <> 'admin'
         AND m."isInternal" = false
         AND (t."adminLastReadAt" IS NULL OR m."createdAt" > t."adminLastReadAt")`,
      { type: QueryTypes.SELECT }
    );
    return parseInt(row?.count || "0", 10) || 0;
  }

  private static async emitTicketUpdated(ticket: any) {
    try {
      const socketService = (global as any).socketService;
      if (!socketService?.emitSupportTicketUpdated) return;
      const unreadTotal = await this.getTotalUnreadCount();
      socketService.emitSupportTicketUpdated(ticket, unreadTotal);
    } catch (socketError) {
      console.error("Failed to emit support_ticket_updated:", socketError);
    }
  }

  private static serializeTicket(ticket: SupportTicket, unreadCount = 0) {
    const user = (ticket as any).user as User | undefined;
    const assignedTo = (ticket as any).assignedTo as User | undefined;
    const createdBy = (ticket as any).createdBy as User | undefined;

    return {
      id: ticket.id,
      ticketNumber: ticket.ticketNumber,
      displayId: `#${ticket.ticketNumber}`,
      category: ticket.category,
      categoryLabel: CATEGORY_LABELS[ticket.category],
      subject: ticket.subject,
      description: ticket.description,
      status: ticket.status,
      statusLabel: STATUS_LABELS[ticket.status],
      priority: ticket.priority,
      priorityLabel: PRIORITY_LABELS[ticket.priority],
      attachments: ticket.attachments || [],
      firstResponseAt: ticket.firstResponseAt,
      resolvedAt: ticket.resolvedAt,
      closedAt: ticket.closedAt,
      adminLastReadAt: ticket.adminLastReadAt,
      unreadCount,
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
      user: this.serializeUser(user),
      assignedTo: this.serializeUser(assignedTo),
      createdBy: this.serializeUser(createdBy),
    };
  }

  private static serializeMessage(message: SupportTicketMessage) {
    const sender = (message as any).sender as User | undefined;
    return {
      id: message.id,
      ticketId: message.ticketId,
      message: message.message,
      attachments: message.attachments || [],
      isInternal: message.isInternal,
      createdAt: message.createdAt,
      sender: this.serializeUser(sender),
    };
  }
}
