import crypto from "crypto";
import bcryptjs from "bcryptjs";
import nodemailer from "nodemailer";
import { AdminActivity } from "../models/admin_activity_model";
import { User } from "../models/user_model";
import {
  ADMIN_ROLE_KEYS,
  ADMIN_ROLE_META,
  ActivityType,
  AdminRoleKey,
  adminRoleLabel,
  formatAdminActorLabel,
  normalizeAdminRole,
} from "./admin_rbac";

const ACTIVITY_TYPES: ActivityType[] = [
  "Money",
  "Account",
  "Privacy",
  "Content",
  "Verification",
];

function formatWhen(date: Date): string {
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export class AdminActivityService {
  static async record(input: {
    actorId: string;
    type: ActivityType;
    what: string;
    on: string;
    note?: string | null;
    targetType?: string | null;
    targetId?: string | null;
  }): Promise<void> {
    try {
      if (!input.actorId || !input.what || !input.on) return;
      await AdminActivity.create({
        actorId: input.actorId,
        type: input.type,
        what: String(input.what).slice(0, 500),
        on: String(input.on).slice(0, 255),
        note: input.note ? String(input.note).slice(0, 500) : null,
        targetType: input.targetType || null,
        targetId: input.targetId || null,
      });
    } catch (error) {
      console.error("Failed to record admin activity:", error);
    }
  }

  static async list(
    options: {
      actorId?: string;
      type?: string;
      page?: number;
      limit?: number;
      viewerId?: string;
    } = {}
  ) {
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 25));
    const offset = (page - 1) * limit;
    const where: any = {};

    if (options.actorId && options.actorId !== "all") {
      where.actorId = options.actorId;
    }
    if (options.type && options.type !== "all") {
      const t = String(options.type);
      if (ACTIVITY_TYPES.includes(t as ActivityType)) {
        where.type = t;
      }
    }

    const { count, rows } = await AdminActivity.findAndCountAll({
      where,
      include: [
        {
          model: User,
          as: "actor",
          attributes: ["id", "name", "email", "adminRole"],
          required: false,
        },
      ],
      order: [["createdAt", "DESC"]],
      limit,
      offset,
    });

    const items = rows.map((row) => {
      const json = row.toJSON() as any;
      const actor = json.actor || {};
      return {
        id: json.id,
        when: formatWhen(new Date(json.createdAt)),
        whenAt: json.createdAt,
        who: formatAdminActorLabel(
          {
            id: actor.id || json.actorId,
            name: actor.name,
            email: actor.email,
            adminRole: actor.adminRole,
          },
          options.viewerId
        ),
        actorId: json.actorId,
        kind: json.type,
        what: json.what,
        on: json.on,
        note: json.note || "—",
      };
    });

    return {
      items,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(count / limit) || 1),
        totalItems: count,
        itemsPerPage: limit,
      },
    };
  }

  static async listActors(viewerId?: string) {
    const admins = await User.findAll({
      where: { role: "admin" },
      attributes: ["id", "name", "email", "adminRole"],
      order: [["createdAt", "ASC"]],
    });

    return admins.map((a) => ({
      id: a.id,
      label: formatAdminActorLabel(
        {
          id: a.id,
          name: a.name,
          email: a.email,
          adminRole: (a as any).adminRole,
        },
        viewerId
      ),
    }));
  }

  static async listRoles() {
    const admins = await User.findAll({
      where: { role: "admin" },
      attributes: ["id", "adminRole"],
    });

    const counts: Record<AdminRoleKey, number> = {
      owner: 0,
      support: 0,
      finance: 0,
      trust_safety: 0,
    };
    for (const a of admins) {
      const key = normalizeAdminRole((a as any).adminRole);
      counts[key] += 1;
    }

    return ADMIN_ROLE_KEYS.map((key) => {
      const meta = ADMIN_ROLE_META[key];
      const n = counts[key];
      return {
        key,
        name: meta.label,
        sub: meta.sub,
        n: `${n} ${n === 1 ? "person" : "people"}`,
        count: n,
        perms: meta.perms,
      };
    });
  }

  static async inviteAdmin(input: {
    email: string;
    name?: string;
    adminRole?: string;
    invitedById: string;
  }) {
    const email = String(input.email || "")
      .trim()
      .toLowerCase();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      const err: any = new Error("Enter a valid email address.");
      err.statusCode = 400;
      throw err;
    }

    const adminRole = normalizeAdminRole(input.adminRole || "support");
    if (adminRole === "owner") {
      const err: any = new Error(
        "Owner invites are not allowed. Promote an existing admin instead."
      );
      err.statusCode = 400;
      throw err;
    }

    const tempPassword = crypto.randomBytes(9).toString("base64url");
    const hashed = await bcryptjs.hash(tempPassword, 12);
    const name =
      (input.name && String(input.name).trim()) ||
      email.split("@")[0] ||
      "Admin";

    const existing = await User.findOne({ where: { email } });
    let created = false;

    if (existing) {
      if (existing.role === "admin") {
        const err: any = new Error("That email is already an admin.");
        err.statusCode = 400;
        throw err;
      }
      await existing.update({
        role: "admin",
        adminRole,
        password: hashed,
        status: "verified",
        accountVerified: true,
        name: existing.name || name,
      } as any);
    } else {
      await User.create({
        email,
        name,
        password: hashed,
        role: "admin",
        adminRole,
        status: "verified",
        accountVerified: true,
        freeBookingUsed: false,
      } as any);
      created = true;
    }

    await this.record({
      actorId: input.invitedById,
      type: "Account",
      what: `Invited ${name} as ${adminRoleLabel(adminRole)}`,
      on: "Admin roles",
      note: email,
      targetType: "admin_invite",
      targetId: email,
    });

    try {
      await this.sendInviteEmail({
        email,
        name,
        roleLabel: adminRoleLabel(adminRole),
        tempPassword,
      });
    } catch (emailError) {
      console.error("Admin invite email failed:", emailError);
      const err: any = new Error(
        "Admin was created, but the invite email failed to send. Share the temporary password manually."
      );
      err.statusCode = 502;
      err.tempPassword = tempPassword;
      err.created = created;
      throw err;
    }

    return {
      email,
      name,
      adminRole,
      roleLabel: adminRoleLabel(adminRole),
      created,
    };
  }

  private static async sendInviteEmail(input: {
    email: string;
    name: string;
    roleLabel: string;
    tempPassword: string;
  }) {
    const transporter = nodemailer.createTransport({
      host: process.env.BREVO_SMTP_HOST || "smtp-relay.brevo.com",
      port: parseInt(process.env.BREVO_SMTP_PORT || "587", 10),
      secure: false,
      auth: {
        user: process.env.BREVO_SMTP_LOGIN,
        pass: process.env.BREVO_SMTP_KEY,
      },
    });
    const verifiedSender =
      process.env.BREVO_VERIFIED_SENDER || "info@booqlyapp.com";
    const adminUrl =
      process.env.ADMIN_APP_URL || "https://admin.booqlyapp.com";

    await transporter.sendMail({
      from: `"Booqly Admin" <${verifiedSender}>`,
      to: input.email,
      subject: "You're invited to Booqly Admin",
      text: `Hi ${input.name},\n\nYou've been invited to Booqly Admin as ${input.roleLabel}.\n\nSign in at ${adminUrl}\nEmail: ${input.email}\nTemporary password: ${input.tempPassword}\n\nPlease change your password after signing in.\n`,
      html: `<p>Hi ${input.name},</p><p>You've been invited to Booqly Admin as <strong>${input.roleLabel}</strong>.</p><p>Sign in at <a href="${adminUrl}">${adminUrl}</a></p><p>Email: <strong>${input.email}</strong><br/>Temporary password: <strong>${input.tempPassword}</strong></p><p>Please change your password after signing in.</p>`,
    });
  }
}
