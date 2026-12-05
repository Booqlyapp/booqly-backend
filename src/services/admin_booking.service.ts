import { Op, QueryTypes, WhereOptions } from "sequelize";
import sequelize from "../config/database";
import { Appointment } from "../models/appointment_model";
import { User } from "../models/user_model";
import { Marketplace } from "../models/marketplace_model";
import { Service } from "../models/service_model";
import { AdminPaymentService } from "./admin_payment.service";

export type BookingPeriodKey =
  | "this_month"
  | "last_7_days"
  | "last_30_days"
  | "last_month"
  | "this_year";

export type BookingFilterKey =
  | "all"
  | "upcoming"
  | "completed"
  | "cancelled"
  | "no_show"
  | "issue";

const METHOD_LABELS: Record<string, string> = {
  apple_pay: "Apple Pay",
  google_pay: "Google Pay",
  stripe_card: "Card",
  paypal: "PayPal",
  cash: "Cash",
  other: "Other",
};

const UPCOMING_STATUSES = [
  "pending",
  "pending_deposit",
  "confirmed",
  "postponed",
] as const;

function toInt(value: string | null | undefined): number {
  const n = parseInt(value || "0", 10);
  return Number.isFinite(n) ? n : 0;
}

function paidAmount(appt: {
  paymentStatus?: string | null;
  price?: number | string | null;
  depositAmount?: number | string | null;
}): number {
  const price = Number(appt.price) || 0;
  const deposit = Number(appt.depositAmount) || 0;
  if (appt.paymentStatus === "paid") return AdminPaymentService.roundMoney(price);
  if (appt.paymentStatus === "partially_paid") {
    return AdminPaymentService.roundMoney(deposit || price);
  }
  if (appt.paymentStatus === "refunded") return 0;
  return 0;
}

function displayStatus(status: string, dateTime: Date): string {
  if (status === "availed") return "Completed";
  if (status === "canceled") return "Cancelled";
  if (status === "no_show") return "No-show";
  if (status === "deposit_expired") return "Deposit expired";
  if (
    UPCOMING_STATUSES.includes(status as any) &&
    new Date(dateTime).getTime() >= Date.now()
  ) {
    return "Upcoming";
  }
  if (UPCOMING_STATUSES.includes(status as any)) return "Past due";
  return status;
}

function detectIssue(appt: {
  status: string;
  paymentStatus?: string | null;
}): { kind: string; text: string; state: string } | null {
  if (appt.paymentStatus === "failed") {
    return {
      kind: "Payment issue",
      text: "Payment for this booking failed.",
      state: "Open",
    };
  }
  if (appt.status === "deposit_expired") {
    return {
      kind: "Deposit expired",
      text: "The deposit hold expired before payment was completed.",
      state: "Open",
    };
  }
  return null;
}

function shortCode(id: string): string {
  return `BQ-${String(id).replace(/-/g, "").slice(0, 8).toUpperCase()}`;
}

function roleLabel(role?: string | null, isTeamMember?: boolean): string {
  if (role === "client") return "Client";
  if (role === "solo") return "Solo pro";
  if (role === "suite") return isTeamMember ? "Team member" : "Suite owner";
  return "User";
}

export class AdminBookingService {
  static resolvePeriod(periodKey: BookingPeriodKey = "this_month") {
    const now = new Date();
    const endDate = new Date(now);
    endDate.setHours(23, 59, 59, 999);

    let startDate = new Date(now);
    let label = "This month";

    if (periodKey === "last_7_days") {
      startDate.setDate(startDate.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);
      label = "Last 7 days";
    } else if (periodKey === "last_30_days") {
      startDate.setDate(startDate.getDate() - 29);
      startDate.setHours(0, 0, 0, 0);
      label = "Last 30 days";
    } else if (periodKey === "last_month") {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      startDate.setHours(0, 0, 0, 0);
      const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
      lastMonthEnd.setHours(23, 59, 59, 999);
      endDate.setTime(lastMonthEnd.getTime());
      label = "Last month";
    } else if (periodKey === "this_year") {
      startDate = new Date(now.getFullYear(), 0, 1);
      startDate.setHours(0, 0, 0, 0);
      label = "This year";
    } else {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
      startDate.setHours(0, 0, 0, 0);
      label = "This month";
    }

    return { startDate, endDate, label, key: periodKey };
  }

  static async getSummary(periodKey: BookingPeriodKey = "this_month") {
    const range = this.resolvePeriod(periodKey);
    const now = new Date();

    const [row] = await sequelize.query<{
      total: string;
      upcoming: string;
      cancelled: string;
      noShows: string;
      issues: string;
    }>(
      `SELECT
         COUNT(*)::text AS total,
         COUNT(*) FILTER (
           WHERE a.status IN ('pending', 'pending_deposit', 'confirmed', 'postponed')
             AND a."dateTime" >= :now
         )::text AS upcoming,
         COUNT(*) FILTER (WHERE a.status = 'canceled')::text AS cancelled,
         COUNT(*) FILTER (WHERE a.status = 'no_show')::text AS "noShows",
         COUNT(*) FILTER (
           WHERE a."paymentStatus" = 'failed' OR a.status = 'deposit_expired'
         )::text AS issues
       FROM "Appointments" a
       WHERE a."deletedAt" IS NULL
         AND a."dateTime" BETWEEN :start AND :end`,
      {
        replacements: {
          start: range.startDate,
          end: range.endDate,
          now,
        },
        type: QueryTypes.SELECT,
      }
    );

    return {
      period: {
        key: range.key,
        label: range.label,
        startDate: range.startDate.toISOString(),
        endDate: range.endDate.toISOString(),
      },
      total: toInt(row?.total),
      upcoming: toInt(row?.upcoming),
      cancelled: toInt(row?.cancelled),
      noShows: toInt(row?.noShows),
      issues: toInt(row?.issues),
    };
  }

  static async list(options: {
    page?: number;
    limit?: number;
    period?: BookingPeriodKey;
    filter?: BookingFilterKey;
    search?: string;
  }) {
    const page = Math.max(options.page || 1, 1);
    const limit = Math.min(Math.max(options.limit || 25, 1), 100);
    const offset = (page - 1) * limit;
    const periodKey = options.period || "this_month";
    const filter = options.filter || "all";
    const range = this.resolvePeriod(periodKey);
    const now = new Date();

    const where: WhereOptions = {
      dateTime: { [Op.between]: [range.startDate, range.endDate] },
    };

    if (filter === "completed") {
      (where as any).status = "availed";
    } else if (filter === "cancelled") {
      (where as any).status = "canceled";
    } else if (filter === "no_show") {
      (where as any).status = "no_show";
    } else if (filter === "upcoming") {
      (where as any).status = { [Op.in]: [...UPCOMING_STATUSES] };
      (where as any).dateTime = {
        [Op.and]: [
          { [Op.between]: [range.startDate, range.endDate] },
          { [Op.gte]: now },
        ],
      };
    } else if (filter === "issue") {
      (where as any)[Op.or] = [
        { paymentStatus: "failed" },
        { status: "deposit_expired" },
      ];
    }

    const search = (options.search || "").trim();
    const include: any[] = [
      {
        model: User,
        as: "user",
        attributes: ["id", "name", "email", "role", "businessName", "isTeamMember"],
        required: true,
      },
      {
        model: Marketplace,
        as: "marketplace",
        attributes: ["id", "businessName", "userId"],
        required: false,
        include: [
          {
            model: User,
            as: "provider",
            attributes: [
              "id",
              "name",
              "email",
              "role",
              "businessName",
              "isTeamMember",
            ],
            required: false,
          },
        ],
      },
      {
        model: Service,
        as: "services",
        through: { attributes: [] },
        attributes: ["id", "name", "price", "duration"],
        required: false,
      },
    ];

    if (search) {
      // Prefer UUID exact match; otherwise ILIKE on related names via subquery filter.
      const isUuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          search
        );
      if (isUuid) {
        (where as any).id = search;
      } else {
        const term = `%${search}%`;
        const ids = await sequelize.query<{ id: string }>(
          `SELECT DISTINCT a.id
           FROM "Appointments" a
           LEFT JOIN "Users" c ON c.id = a."userId"
           LEFT JOIN "Marketplaces" m ON m.id = a."marketplaceId"
           LEFT JOIN "Users" p ON p.id = m."userId"
           LEFT JOIN "AppointmentServiceStatuses" aps ON aps."appointmentId" = a.id
           LEFT JOIN "Services" s ON s.id = aps."serviceId"
           WHERE a."deletedAt" IS NULL
             AND a."dateTime" BETWEEN :start AND :end
             AND (
               c.name ILIKE :term
               OR c.email ILIKE :term
               OR c."businessName" ILIKE :term
               OR p.name ILIKE :term
               OR p.email ILIKE :term
               OR p."businessName" ILIKE :term
               OR m."businessName" ILIKE :term
               OR s.name ILIKE :term
               OR REPLACE(a.id::text, '-', '') ILIKE :raw
             )
           LIMIT 500`,
          {
            replacements: {
              start: range.startDate,
              end: range.endDate,
              term,
              raw: `%${search.replace(/-/g, "")}%`,
            },
            type: QueryTypes.SELECT,
          }
        );
        const idList = ids.map((r) => r.id);
        if (!idList.length) {
          return {
            bookings: [],
            pagination: {
              currentPage: page,
              totalPages: 1,
              totalItems: 0,
              itemsPerPage: limit,
            },
            period: {
              key: range.key,
              label: range.label,
              startDate: range.startDate.toISOString(),
              endDate: range.endDate.toISOString(),
            },
          };
        }
        (where as any).id = { [Op.in]: idList };
      }
    }

    const { count, rows } = await Appointment.findAndCountAll({
      where,
      include,
      order: [["dateTime", "DESC"]],
      limit,
      offset,
      distinct: true,
    });

    return {
      bookings: rows.map((row) => this.serializeListItem(row)),
      pagination: {
        currentPage: page,
        totalPages: Math.ceil(count / limit) || 1,
        totalItems: count,
        itemsPerPage: limit,
      },
      period: {
        key: range.key,
        label: range.label,
        startDate: range.startDate.toISOString(),
        endDate: range.endDate.toISOString(),
      },
    };
  }

  static async getById(id: string) {
    const row = await Appointment.findByPk(id, {
      include: [
        {
          model: User,
          as: "user",
          attributes: [
            "id",
            "name",
            "email",
            "phone",
            "role",
            "businessName",
            "isTeamMember",
          ],
        },
        {
          model: Marketplace,
          as: "marketplace",
          attributes: ["id", "businessName", "userId", "address"],
          include: [
            {
              model: User,
              as: "provider",
              attributes: [
                "id",
                "name",
                "email",
                "phone",
                "role",
                "businessName",
                "isTeamMember",
              ],
            },
          ],
        },
        {
          model: User,
          as: "assignedTeamMember",
          attributes: ["id", "name", "email", "role", "isTeamMember"],
          required: false,
        },
        {
          model: Service,
          as: "services",
          through: { attributes: [] },
          attributes: ["id", "name", "price", "duration", "description"],
        },
      ],
    });

    if (!row) return null;
    return this.serializeDetail(row);
  }

  static async cancelBooking(id: string) {
    const row = await Appointment.findByPk(id);
    if (!row) {
      throw Object.assign(new Error("Booking not found"), { statusCode: 404 });
    }
    if (row.status === "canceled") {
      throw Object.assign(new Error("Booking is already cancelled"), {
        statusCode: 400,
      });
    }
    if (row.status === "availed") {
      throw Object.assign(new Error("Completed bookings cannot be cancelled"), {
        statusCode: 400,
      });
    }

    await row.update({ status: "canceled" });
    return this.getById(id);
  }

  private static serializeListItem(row: any) {
    const json = typeof row.toJSON === "function" ? row.toJSON() : row;
    const client = json.user || {};
    const providerUser =
      json.assignedTeamMember ||
      json.marketplace?.provider ||
      {};
    const providerName =
      providerUser.businessName ||
      providerUser.name ||
      json.marketplace?.businessName ||
      "Provider";
    const services = Array.isArray(json.services) ? json.services : [];
    const serviceName =
      services.map((s: any) => s.name).filter(Boolean).join(", ") || "Service";
    const durationMins = services.reduce(
      (sum: number, s: any) => sum + (Number(s.duration) || 0),
      0
    );
    const issue = detectIssue(json);
    const date = new Date(json.dateTime);
    const price = AdminPaymentService.roundMoney(Number(json.price) || 0);
    const deposit = AdminPaymentService.roundMoney(
      Number(json.depositAmount) || 0
    );
    const paid = paidAmount(json);
    const refunded =
      json.paymentStatus === "refunded"
        ? AdminPaymentService.roundMoney(deposit || price)
        : 0;

    return {
      id: json.id,
      code: shortCode(json.id),
      service: serviceName,
      durationMins,
      dateTime: date.toISOString(),
      status: json.status,
      statusLabel: displayStatus(json.status, date),
      paymentStatus: json.paymentStatus,
      paymentMethod: json.paymentMethod || null,
      paymentMethodLabel: json.paymentMethod
        ? METHOD_LABELS[json.paymentMethod] || json.paymentMethod
        : "—",
      price,
      deposit,
      paid,
      refunded,
      hasIssue: Boolean(issue),
      issue,
      client: {
        id: client.id || null,
        name: client.businessName || client.name || "Client",
        email: client.email || "",
        typeLabel: roleLabel(client.role, client.isTeamMember),
        role: client.role || "client",
      },
      provider: {
        id: providerUser.id || json.marketplace?.userId || null,
        name: providerName,
        email: providerUser.email || "",
        typeLabel: roleLabel(providerUser.role, providerUser.isTeamMember),
        role: providerUser.role || "solo",
      },
    };
  }

  private static serializeDetail(row: any) {
    const base = this.serializeListItem(row);
    const json = typeof row.toJSON === "function" ? row.toJSON() : row;
    const services = Array.isArray(json.services) ? json.services : [];

    const timeline = [
      {
        when: json.createdAt,
        what: "Booking created",
      },
    ];
    if (json.paymentStatus === "paid" || json.paymentStatus === "partially_paid") {
      timeline.push({
        when: json.updatedAt,
        what:
          json.paymentStatus === "paid"
            ? "Marked paid"
            : "Deposit / partial payment recorded",
      });
    }
    if (json.status === "availed") {
      timeline.push({ when: json.updatedAt, what: "Marked completed" });
    }
    if (json.status === "canceled") {
      timeline.push({ when: json.updatedAt, what: "Cancelled" });
    }
    if (json.status === "no_show") {
      timeline.push({ when: json.updatedAt, what: "Marked no-show" });
    }
    if (json.status === "deposit_expired") {
      timeline.push({ when: json.updatedAt, what: "Deposit expired" });
    }

    return {
      ...base,
      remainingBalance: AdminPaymentService.roundMoney(
        Number(json.remainingBalance) || 0
      ),
      depositWaived: Boolean(json.depositWaived),
      marketplace: json.marketplace
        ? {
            id: json.marketplace.id,
            businessName: json.marketplace.businessName,
            address: json.marketplace.address || null,
          }
        : null,
      services: services.map((s: any) => ({
        id: s.id,
        name: s.name,
        price: AdminPaymentService.roundMoney(Number(s.price) || 0),
        duration: Number(s.duration) || 0,
      })),
      timeline: timeline.map((t) => ({
        when: t.when,
        what: t.what,
      })),
      canCancel: !["canceled", "availed"].includes(json.status),
    };
  }
}
