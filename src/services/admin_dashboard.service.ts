import { Op, QueryTypes } from "sequelize";
import sequelize from "../config/database";
import { User } from "../models/user_model";
import { Appointment } from "../models/appointment_model";
import { AdminPaymentService } from "./admin_payment.service";
import {
  IAP_PLAN_PRICES,
  resolveBillingInterval,
} from "./iap_product_map";
import { SupportTicketService } from "./support_ticket.service";

export type OverviewPeriodKey =
  | "this_month"
  | "last_7_days"
  | "last_30_days"
  | "last_month"
  | "this_year";

const PAID_PLAN_TYPES = Object.keys(IAP_PLAN_PRICES);
const STORE_FEE_RATE = 0.15;

/**
 * Real paid money only: App Store / Play purchase verified as production.
 * Sandbox, skip-verify, and rows without store proof are excluded from
 * paid-subscriber and subscription-revenue figures.
 */
const REAL_PAID_SQL = `
  COALESCE(s.metadata->>'storeEnvironment', '') = 'production'
  AND COALESCE(s.metadata->>'storePurchaseId', '') <> ''
  AND COALESCE(s.metadata->>'introductoryTrial', 'false') NOT IN ('true', 't', '1')
`;

const CLIENT_PLANS = ["client_premium"];
const SOLO_PLANS = ["solo_basic", "solo_pro", "solo_premium"];
const SUITE_PLANS = [
  "suite_starter",
  "suite_growing",
  "suite_pro",
  "suite_elite",
];

const PLAN_LABELS: Record<string, string> = {
  client_premium: "Full access",
  solo_basic: "Basic",
  solo_pro: "Pro",
  solo_premium: "Premium",
  suite_starter: "Starter",
  suite_growing: "Growing",
  suite_pro: "Pro Suite",
  suite_elite: "Elite",
};

const ROLE_TYPE_LABEL: Record<string, string> = {
  client: "Client",
  solo: "Solo pro",
  suite: "Suite owner",
};

function toInt(value: string | null | undefined): number {
  const n = parseInt(value || "0", 10);
  return Number.isFinite(n) ? n : 0;
}

function safeText(value: unknown, max = 160): string {
  if (value == null) return "";
  return String(value)
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export class AdminDashboardService {
  /**
   * Dashboard KPIs for the admin portal:
   * total users, bookings, revenue, and active providers.
   */
  static async getDashboardStats() {
    const [totalUsers, totalBookings, totalRevenue, totalActiveProviders] =
      await Promise.all([
        User.count({
          where: {
            role: { [Op.ne]: "admin" },
          },
        }),
        Appointment.count(),
        this.getTotalRevenue(),
        User.count({
          where: {
            role: { [Op.in]: ["solo", "suite"] },
            status: "verified",
            isSuspended: false,
            isTeamMember: false,
          },
        }),
      ]);

    return {
      totalUsers,
      totalBookings,
      totalRevenue,
      totalActiveProviders,
    };
  }

  /**
   * Full Overview payload for the admin panel (period-aware).
   * Uses a small set of consolidated SQL queries for speed.
   */
  static async getOverview(periodKey: OverviewPeriodKey = "this_month") {
    const range = this.resolvePeriod(periodKey);

    // Isolate fragile queries so one missing table/column cannot 500 the whole Overview.
    const settled = await Promise.allSettled([
      this.queryUserAggregates(range.startDate, range.endDate),
      this.queryBookingAggregates(
        range.startDate,
        range.endDate,
        range.previousStartDate,
        range.previousEndDate
      ),
      this.queryNeedsAttention(),
      this.querySubscriptionCounts(),
      this.querySubscriptionRevenueRows(range.startDate, range.endDate),
      this.querySectionBookings(range.startDate, range.endDate),
      AdminPaymentService.getPeriodPaymentTotals(
        range.startDate,
        range.endDate
      ),
      this.getAverageProviderRating("solo"),
      this.getLatestPurchases(5),
      this.getSupportSnippet(),
    ]);

    settled.forEach((result, index) => {
      if (result.status === "rejected") {
        console.error(
          `Overview query[${index}] failed:`,
          result.reason instanceof Error
            ? result.reason.message
            : result.reason
        );
      }
    });

    const value = <T>(index: number, fallback: T): T => {
      const result = settled[index];
      return result.status === "fulfilled" ? (result.value as T) : fallback;
    };

    const userAgg = value(0, {
      totalUsers: 0,
      usersCreatedInPeriod: 0,
      clientUsers: 0,
      soloUsers: 0,
      suiteUsers: 0,
      teamMembers: 0,
    });
    const bookingAgg = value(1, {
      total: 0,
      previousTotal: 0,
      completed: 0,
      upcoming: 0,
      cancelled: 0,
      noShows: 0,
    });
    const attentionAgg = value(2, {
      documentsToVerify: 0,
      stripeIssues: 0,
      reportsToModerate: 0,
      bookingsWithIssues: 0,
      failedPayments: 0,
      supportRepliesToRead: 0,
    });
    const subCounts = value(3, {
      paid: 0,
      trialing: 0,
      clientPaid: 0,
      soloPaid: 0,
      suitePaid: 0,
    });
    const subRevenueRows = value(4, [] as Array<{
      planType: string;
      billingInterval: string;
      count: string;
    }>);
    const sectionBookings = value(5, { client: 0, solo: 0, suite: 0 });
    const paymentTotals = value(6, {
      totalGrossPayments: 0,
      totalCommission: 0,
      commissionRate: AdminPaymentService.COMMISSION_RATE ?? 0.015,
    });
    const avgSoloRating = value(7, null as number | null);
    const latestPurchases = value(8, [] as any[]);
    const supportSnippet = value(9, {
      openTickets: 0,
      unreadReplies: 0,
      avgFirstReplyHours: null as number | null,
      recentTickets: [] as any[],
    });

    const revenueByBucket = this.partitionSubscriptionRevenue(subRevenueRows);
    const subscriptionRevenueGross = AdminPaymentService.roundMoney(
      revenueByBucket.all
    );
    const subscriptionRevenueNet = AdminPaymentService.roundMoney(
      subscriptionRevenueGross * (1 - STORE_FEE_RATE)
    );

    const avgBookingsPerClient =
      userAgg.clientUsers > 0
        ? AdminPaymentService.roundMoney(
            sectionBookings.client / userAgg.clientUsers
          )
        : 0;

    return {
      period: {
        key: periodKey,
        label: range.label,
        startDate: range.startDate.toISOString(),
        endDate: range.endDate.toISOString(),
        previousLabel: range.previousLabel,
      },
      kpis: {
        totalUsers: userAgg.totalUsers,
        usersCreatedInPeriod: userAgg.usersCreatedInPeriod,
        bookings: bookingAgg.total,
        bookingsChangePercent: AdminPaymentService.calcPercentChange(
          bookingAgg.total,
          bookingAgg.previousTotal
        ),
        paidSubscribers: subCounts.paid,
        freeTrialSubscribers: subCounts.trialing,
        subscriptionRevenueGross,
        subscriptionRevenueNet,
        storeFeeRate: STORE_FEE_RATE,
        booqlyFee: paymentTotals.totalCommission,
        commissionRate: paymentTotals.commissionRate,
        bookingGrossPayments: paymentTotals.totalGrossPayments,
      },
      needsAttention: {
        documentsToVerify: attentionAgg.documentsToVerify,
        reportsToModerate: attentionAgg.reportsToModerate,
        bookingsWithIssues: attentionAgg.bookingsWithIssues,
        failedPayments: attentionAgg.failedPayments,
        stripeIssues: attentionAgg.stripeIssues,
        supportRepliesToRead: attentionAgg.supportRepliesToRead,
      },
      sections: [
        {
          key: "client",
          title: "Clients",
          color: "#5F86B9",
          users: userAgg.clientUsers,
          bookingsLabel: "Bookings made",
          bookings: sectionBookings.client,
          paid: subCounts.clientPaid,
          revenue: AdminPaymentService.roundMoney(revenueByBucket.client),
          extraLabel: "Avg. bookings / client",
          extra: avgBookingsPerClient.toFixed(1),
        },
        {
          key: "solo",
          title: "Solo pros",
          color: "#A8457A",
          users: userAgg.soloUsers,
          bookingsLabel: "Bookings received",
          bookings: sectionBookings.solo,
          paid: subCounts.soloPaid,
          revenue: AdminPaymentService.roundMoney(revenueByBucket.solo),
          extraLabel: "Avg. rating",
          extra:
            avgSoloRating != null ? `${avgSoloRating.toFixed(1)} ★` : "—",
        },
        {
          key: "suite",
          title: "Suite owners",
          color: "#3D6698",
          users: userAgg.suiteUsers,
          bookingsLabel: "Bookings received",
          bookings: sectionBookings.suite,
          paid: subCounts.suitePaid,
          revenue: AdminPaymentService.roundMoney(revenueByBucket.suite),
          extraLabel: "Team members",
          extra: String(userAgg.teamMembers),
        },
      ],
      bookingSplit: {
        total: bookingAgg.total,
        title: `Bookings · ${range.label}`,
        items: [
          { label: "Completed", count: bookingAgg.completed, color: "#3D6698" },
          { label: "Upcoming", count: bookingAgg.upcoming, color: "#9CB7DC" },
          { label: "Cancelled", count: bookingAgg.cancelled, color: "#A8457A" },
          { label: "No-shows", count: bookingAgg.noShows, color: "#C9D1DE" },
        ],
      },
      latestPurchases,
      support: {
        openTickets: supportSnippet.openTickets,
        unreadReplies: supportSnippet.unreadReplies,
        avgFirstReplyHours: supportSnippet.avgFirstReplyHours,
        avgFirstReplyLabel: this.formatDurationHours(
          supportSnippet.avgFirstReplyHours
        ),
        recentTickets: supportSnippet.recentTickets,
      },
    };
  }

  private static resolvePeriod(periodKey: OverviewPeriodKey) {
    const now = new Date();
    const endDate = new Date(now);
    endDate.setHours(23, 59, 59, 999);

    let startDate = new Date(now);
    let label = "This month";
    let previousLabel = "previous period";

    if (periodKey === "last_7_days") {
      startDate.setDate(startDate.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);
      label = "Last 7 days";
      previousLabel = "prior 7 days";
    } else if (periodKey === "last_30_days") {
      startDate.setDate(startDate.getDate() - 29);
      startDate.setHours(0, 0, 0, 0);
      label = "Last 30 days";
      previousLabel = "prior 30 days";
    } else if (periodKey === "last_month") {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      startDate.setHours(0, 0, 0, 0);
      const lastMonthEnd = new Date(now.getFullYear(), now.getMonth(), 0);
      lastMonthEnd.setHours(23, 59, 59, 999);
      endDate.setTime(lastMonthEnd.getTime());
      label = "Last month";
      previousLabel = "month before";
    } else if (periodKey === "this_year") {
      startDate = new Date(now.getFullYear(), 0, 1);
      startDate.setHours(0, 0, 0, 0);
      label = "This year";
      previousLabel = "prior year span";
    } else {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
      startDate.setHours(0, 0, 0, 0);
      label = "This month";
      previousLabel = "previous period";
    }

    const periodMs = Math.max(endDate.getTime() - startDate.getTime(), 0);
    const previousEndDate = new Date(startDate.getTime() - 1);
    previousEndDate.setHours(23, 59, 59, 999);
    const previousStartDate = new Date(previousEndDate.getTime() - periodMs);
    previousStartDate.setHours(0, 0, 0, 0);

    return {
      startDate,
      endDate,
      previousStartDate,
      previousEndDate,
      label,
      previousLabel,
    };
  }

  private static async queryUserAggregates(start: Date, end: Date) {
    const [row] = await sequelize.query<{
      totalUsers: string;
      usersCreatedInPeriod: string;
      clientUsers: string;
      soloUsers: string;
      suiteUsers: string;
      teamMembers: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE u.role <> 'admin')::text AS "totalUsers",
         COUNT(*) FILTER (
           WHERE u.role <> 'admin'
             AND u."createdAt" BETWEEN :start AND :end
         )::text AS "usersCreatedInPeriod",
         COUNT(*) FILTER (WHERE u.role = 'client')::text AS "clientUsers",
         COUNT(*) FILTER (
           WHERE u.role = 'solo' AND COALESCE(u."isTeamMember", false) = false
         )::text AS "soloUsers",
         COUNT(*) FILTER (
           WHERE u.role = 'suite' AND COALESCE(u."isTeamMember", false) = false
         )::text AS "suiteUsers",
         COUNT(*) FILTER (
           WHERE COALESCE(u."isTeamMember", false) = true
         )::text AS "teamMembers"
       FROM "Users" u
       WHERE u."deletedAt" IS NULL`,
      {
        replacements: { start, end },
        type: QueryTypes.SELECT,
      }
    );

    return {
      totalUsers: toInt(row?.totalUsers),
      usersCreatedInPeriod: toInt(row?.usersCreatedInPeriod),
      clientUsers: toInt(row?.clientUsers),
      soloUsers: toInt(row?.soloUsers),
      suiteUsers: toInt(row?.suiteUsers),
      teamMembers: toInt(row?.teamMembers),
    };
  }

  private static async queryBookingAggregates(
    start: Date,
    end: Date,
    prevStart: Date,
    prevEnd: Date
  ) {
    const now = new Date();
    const [row] = await sequelize.query<{
      total: string;
      previousTotal: string;
      completed: string;
      upcoming: string;
      cancelled: string;
      noShows: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE a."dateTime" BETWEEN :start AND :end)::text AS total,
         COUNT(*) FILTER (WHERE a."dateTime" BETWEEN :prevStart AND :prevEnd)::text AS "previousTotal",
         COUNT(*) FILTER (
           WHERE a."dateTime" BETWEEN :start AND :end AND a.status = 'availed'
         )::text AS completed,
         COUNT(*) FILTER (
           WHERE a."dateTime" BETWEEN :start AND :end
             AND a.status IN ('pending', 'pending_deposit', 'confirmed', 'postponed')
             AND a."dateTime" >= :now
         )::text AS upcoming,
         COUNT(*) FILTER (
           WHERE a."dateTime" BETWEEN :start AND :end AND a.status = 'canceled'
         )::text AS cancelled,
         COUNT(*) FILTER (
           WHERE a."dateTime" BETWEEN :start AND :end AND a.status = 'no_show'
         )::text AS "noShows"
       FROM "Appointments" a
       WHERE a."deletedAt" IS NULL
         AND a."dateTime" BETWEEN :prevStart AND :end`,
      {
        replacements: { start, end, prevStart, prevEnd, now },
        type: QueryTypes.SELECT,
      }
    );

    return {
      total: toInt(row?.total),
      previousTotal: toInt(row?.previousTotal),
      completed: toInt(row?.completed),
      upcoming: toInt(row?.upcoming),
      cancelled: toInt(row?.cancelled),
      noShows: toInt(row?.noShows),
    };
  }

  private static async queryNeedsAttention() {
    let documentsToVerify = 0;
    let stripeIssues = 0;
    let reportsToModerate = 0;
    let bookingsWithIssues = 0;
    let failedPayments = 0;

    try {
      const [userRow] = await sequelize.query<{
        documentsToVerify: string;
        stripeIssues: string;
      }>(
        `SELECT
           (
             COUNT(*) FILTER (
               WHERE u."identityDocumentUrl" IS NOT NULL AND u."identityVerified" = false
             )
             + COUNT(*) FILTER (
               WHERE u."professionalDocumentUrl" IS NOT NULL AND u."professionalVerified" = false
             )
             + COUNT(*) FILTER (
               WHERE u."businessDocumentUrl" IS NOT NULL AND u."businessVerified" = false
             )
           )::text AS "documentsToVerify",
           COUNT(*) FILTER (
             WHERE u.role IN ('solo', 'suite')
               AND COALESCE(u."isTeamMember", false) = false
               AND (
                 (
                   u."stripeConnectAccountId" IS NOT NULL
                   AND (
                     u."stripeConnectChargesEnabled" = false
                     OR u."stripeConnectPayoutsEnabled" = false
                   )
                 )
                 OR (
                   u."stripeConnectDetailsSubmitted" = true
                   AND u."stripeConnectChargesEnabled" = false
                 )
               )
           )::text AS "stripeIssues"
         FROM "Users" u
         WHERE u."deletedAt" IS NULL`,
        { type: QueryTypes.SELECT }
      );
      documentsToVerify = toInt(userRow?.documentsToVerify);
      stripeIssues = toInt(userRow?.stripeIssues);
    } catch (error) {
      console.error("Overview needsAttention users query failed:", error);
    }

    try {
      const [modRow] = await sequelize.query<{
        reportsToModerate: string;
        bookingsWithIssues: string;
        failedPayments: string;
      }>(
        `SELECT
           (
             COALESCE((SELECT COUNT(*) FROM "ContentReports" WHERE status = 'pending'), 0)
             + COALESCE((SELECT COUNT(*) FROM "ReviewFlags" WHERE status = 'pending'), 0)
             + COALESCE((SELECT COUNT(*) FROM "Reviews" WHERE status = 'pending'), 0)
           )::text AS "reportsToModerate",
           (
             SELECT COUNT(*) FROM "Appointments" a
             WHERE a."deletedAt" IS NULL
               AND (a.status = 'deposit_expired' OR a."paymentStatus" = 'failed')
           )::text AS "bookingsWithIssues",
           (
             SELECT COUNT(*) FROM "Appointments" a
             WHERE a."deletedAt" IS NULL AND a."paymentStatus" = 'failed'
           )::text AS "failedPayments"`,
        { type: QueryTypes.SELECT }
      );
      reportsToModerate = toInt(modRow?.reportsToModerate);
      bookingsWithIssues = toInt(modRow?.bookingsWithIssues);
      failedPayments = toInt(modRow?.failedPayments);
    } catch (error) {
      console.error("Overview needsAttention moderation query failed:", error);
      // Fall back to appointment-only issue counts if report tables are missing.
      try {
        const [apptRow] = await sequelize.query<{
          bookingsWithIssues: string;
          failedPayments: string;
        }>(
          `SELECT
             COUNT(*) FILTER (
               WHERE a.status = 'deposit_expired' OR a."paymentStatus" = 'failed'
             )::text AS "bookingsWithIssues",
             COUNT(*) FILTER (WHERE a."paymentStatus" = 'failed')::text AS "failedPayments"
           FROM "Appointments" a
           WHERE a."deletedAt" IS NULL`,
          { type: QueryTypes.SELECT }
        );
        bookingsWithIssues = toInt(apptRow?.bookingsWithIssues);
        failedPayments = toInt(apptRow?.failedPayments);
      } catch (inner) {
        console.error("Overview appointment issue fallback failed:", inner);
      }
    }

    let supportRepliesToRead = 0;
    try {
      supportRepliesToRead = await SupportTicketService.getTotalUnreadCount();
    } catch (error) {
      console.error("Overview needsAttention support unread failed:", error);
    }

    return {
      documentsToVerify,
      stripeIssues,
      reportsToModerate,
      bookingsWithIssues,
      failedPayments,
      supportRepliesToRead,
    };
  }

  private static async querySubscriptionCounts() {
    const rows = await sequelize.query<{
      planType: string;
      status: string;
      count: string;
      isRealPaid: boolean;
    }>(
      `SELECT
         s."planType" AS "planType",
         s.status,
         COUNT(*)::text AS count,
         (${REAL_PAID_SQL}) AS "isRealPaid"
       FROM "Subscriptions" s
       WHERE s.status IN ('active', 'past_due', 'trialing')
       GROUP BY s."planType", s.status, (${REAL_PAID_SQL})`,
      { type: QueryTypes.SELECT }
    );

    let paid = 0;
    let trialing = 0;
    let clientPaid = 0;
    let soloPaid = 0;
    let suitePaid = 0;

    for (const row of rows) {
      const count = toInt(row.count);
      if (row.status === "trialing") {
        trialing += count;
        continue;
      }
      if (!PAID_PLAN_TYPES.includes(row.planType)) continue;
      // Paid headcount / revenue only for production-verified store purchases.
      if (!row.isRealPaid) continue;
      paid += count;
      if (CLIENT_PLANS.includes(row.planType)) clientPaid += count;
      if (SOLO_PLANS.includes(row.planType)) soloPaid += count;
      if (SUITE_PLANS.includes(row.planType)) suitePaid += count;
    }

    return { paid, trialing, clientPaid, soloPaid, suitePaid };
  }

  private static async querySubscriptionRevenueRows(start: Date, end: Date) {
    try {
      return await sequelize.query<{
        planType: string;
        billingInterval: string;
        count: string;
      }>(
        `SELECT
           s."planType" AS "planType",
           CASE
             WHEN COALESCE(s.metadata->>'billingInterval', '') IN ('year', 'yearly')
               OR COALESCE(s.metadata->>'storeProductId', '') ILIKE '%yearly%'
             THEN 'year'
             ELSE 'month'
           END AS "billingInterval",
           COUNT(*)::text AS count
         FROM "Subscriptions" s
         WHERE s."createdAt" BETWEEN :start AND :end
           AND s."planType" IN (:plans)
           AND (${REAL_PAID_SQL})
         GROUP BY s."planType", 2`,
        {
          replacements: { start, end, plans: PAID_PLAN_TYPES },
          type: QueryTypes.SELECT,
        }
      );
    } catch (error) {
      console.error("Overview subscription revenue query failed:", error);
      try {
        return await sequelize.query<{
          planType: string;
          billingInterval: string;
          count: string;
        }>(
          `SELECT
             s."planType" AS "planType",
             'month'::text AS "billingInterval",
             COUNT(*)::text AS count
           FROM "Subscriptions" s
           WHERE s."createdAt" BETWEEN :start AND :end
             AND s."planType" IN (:plans)
             AND (${REAL_PAID_SQL})
           GROUP BY s."planType"`,
          {
            replacements: { start, end, plans: PAID_PLAN_TYPES },
            type: QueryTypes.SELECT,
          }
        );
      } catch (inner) {
        console.error("Overview subscription revenue fallback failed:", inner);
        return [];
      }
    }
  }

  private static partitionSubscriptionRevenue(
    rows: Array<{ planType: string; billingInterval: string; count: string }>
  ) {
    const out = { all: 0, client: 0, solo: 0, suite: 0 };
    for (const row of rows) {
      const prices = IAP_PLAN_PRICES[row.planType];
      if (!prices) continue;
      const unit =
        row.billingInterval === "year" ? prices.yearly : prices.monthly;
      const amount = unit * toInt(row.count);
      out.all += amount;
      if (CLIENT_PLANS.includes(row.planType)) out.client += amount;
      if (SOLO_PLANS.includes(row.planType)) out.solo += amount;
      if (SUITE_PLANS.includes(row.planType)) out.suite += amount;
    }
    return out;
  }

  private static async querySectionBookings(start: Date, end: Date) {
    const [row] = await sequelize.query<{
      client: string;
      solo: string;
      suite: string;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE client.role = 'client')::text AS client,
         COUNT(*) FILTER (
           WHERE provider.role = 'solo'
             AND COALESCE(provider."isTeamMember", false) = false
         )::text AS solo,
         COUNT(*) FILTER (
           WHERE provider.role = 'suite'
             AND COALESCE(provider."isTeamMember", false) = false
         )::text AS suite
       FROM "Appointments" a
       LEFT JOIN "Users" client ON client.id = a."userId" AND client."deletedAt" IS NULL
       LEFT JOIN "Marketplaces" m ON m.id = a."marketplaceId"
       LEFT JOIN "Users" provider ON provider.id = m."userId" AND provider."deletedAt" IS NULL
       WHERE a."deletedAt" IS NULL
         AND a."dateTime" BETWEEN :start AND :end`,
      {
        replacements: { start, end },
        type: QueryTypes.SELECT,
      }
    );

    return {
      client: toInt(row?.client),
      solo: toInt(row?.solo),
      suite: toInt(row?.suite),
    };
  }

  private static async getSupportSnippet() {
    const empty = {
      openTickets: 0,
      unreadReplies: 0,
      avgFirstReplyHours: null as number | null,
      recentTickets: [] as Array<{
        id: string;
        subject: string;
        user: string;
        age: string;
        status: string;
        statusKey: string;
      }>,
    };

    try {
      const now = new Date();
      const last7Start = new Date(now);
      last7Start.setDate(last7Start.getDate() - 7);

      const [statsRow, ticketRows, unreadReplies] = await Promise.all([
        sequelize.query<{ openTickets: string; avgHours: string | null }>(
          `SELECT
             (SELECT COUNT(*)::text FROM "SupportTickets" WHERE status = 'open') AS "openTickets",
             (
               SELECT AVG(EXTRACT(EPOCH FROM ("firstResponseAt" - "createdAt")) / 3600.0)::text
               FROM "SupportTickets"
               WHERE "firstResponseAt" IS NOT NULL
                 AND "firstResponseAt" BETWEEN :start AND :end
             ) AS "avgHours"`,
          {
            replacements: { start: last7Start, end: now },
            type: QueryTypes.SELECT,
          }
        ),
        sequelize.query<{
          id: string;
          subject: string;
          status: string;
          createdAt: Date;
          userName: string | null;
        }>(
          `SELECT
             t.id,
             t.subject,
             t.status,
             t."createdAt" AS "createdAt",
             u.name AS "userName"
           FROM "SupportTickets" t
           LEFT JOIN "Users" u ON u.id = t."userId"
           ORDER BY t."createdAt" DESC
           LIMIT 3`,
          { type: QueryTypes.SELECT }
        ),
        SupportTicketService.getTotalUnreadCount(),
      ]);

      const stats = statsRow?.[0];
      const avgHoursRaw = parseFloat(stats?.avgHours || "");
      const avgFirstReplyHours = Number.isFinite(avgHoursRaw)
        ? Math.round(avgHoursRaw * 10) / 10
        : null;

      const recentTickets = (ticketRows || []).map((t) => ({
        id: t.id,
        subject: safeText(t.subject, 120) || "Support request",
        user: safeText(t.userName, 80) || "User",
        age: this.formatRelativeAge(t.createdAt),
        status: this.formatTicketStatus(t.status),
        statusKey: t.status,
      }));

      return {
        openTickets: toInt(stats?.openTickets),
        unreadReplies: unreadReplies || 0,
        avgFirstReplyHours,
        recentTickets,
      };
    } catch (error) {
      console.error("Overview support snippet failed:", error);
      return empty;
    }
  }

  private static async getAverageProviderRating(role: string) {
    const [row] = await sequelize.query<{ avg: string | null }>(
      `SELECT AVG(r.rating)::text AS avg
       FROM "Reviews" r
       JOIN "Users" u ON u.id = r."providerId"
       WHERE u."deletedAt" IS NULL
         AND u.role = :role
         AND r.status = 'approved'`,
      {
        replacements: { role },
        type: QueryTypes.SELECT,
      }
    );
    if (!row?.avg) return null;
    const n = parseFloat(row.avg);
    return Number.isFinite(n) ? AdminPaymentService.roundMoney(n) : null;
  }

  private static async getLatestPurchases(limit = 5) {
    const rows = await sequelize.query<{
      id: string;
      planType: string;
      status: string;
      metadata: any;
      createdAt: Date;
      name: string | null;
      businessName: string | null;
      role: string;
    }>(
      `SELECT
         s.id,
         s."planType" AS "planType",
         s.status,
         s.metadata,
         s."createdAt" AS "createdAt",
         u.name,
         u."businessName" AS "businessName",
         u.role
       FROM "Subscriptions" s
       LEFT JOIN "Users" u ON u.id = s."userId"
       WHERE s."planType" IN (:plans)
         AND (${REAL_PAID_SQL})
       ORDER BY s."createdAt" DESC
       LIMIT :limit`,
      {
        replacements: { plans: PAID_PLAN_TYPES, limit },
        type: QueryTypes.SELECT,
      }
    );

    return rows.map((row) => {
      const displayName = safeText(
        row.businessName || row.name || "Unknown user",
        80
      );
      const amount = this.purchaseAmount(row.planType, row.metadata);
      const typeLabel = ROLE_TYPE_LABEL[row.role] || "User";
      const action = row.status === "trialing" ? "Started trial ·" : "Bought";

      return {
        id: row.id,
        name: displayName,
        type: typeLabel,
        role: row.role === "client" || row.role === "solo" || row.role === "suite"
          ? row.role
          : "client",
        action,
        plan: PLAN_LABELS[row.planType] || "Plan",
        when: this.formatRelativeAge(row.createdAt),
        amount,
        amountLabel: this.formatMoney(amount),
      };
    });
  }

  private static purchaseAmount(planType: string, metadata: unknown): number {
    const prices = IAP_PLAN_PRICES[planType];
    if (!prices) return 0;
    const interval = resolveBillingInterval(metadata);
    return interval === "year" ? prices.yearly : prices.monthly;
  }

  private static formatMoney(value: number): string {
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }).format(value || 0);
  }

  private static formatRelativeAge(input: Date | string | null | undefined) {
    if (!input) return "";
    const date = new Date(input);
    if (Number.isNaN(date.getTime())) return "";
    const diffMs = Date.now() - date.getTime();
    const mins = Math.floor(diffMs / 60000);
    if (mins < 1) return "Just now";
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "Yesterday";
    if (days < 7) return `${days}d`;
    return date.toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });
  }

  private static formatDurationHours(hours: number | null | undefined) {
    if (hours == null || Number.isNaN(hours)) return "—";
    if (hours < 1) {
      const mins = Math.max(1, Math.round(hours * 60));
      return `${mins}m`;
    }
    const h = Math.floor(hours);
    const m = Math.round((hours - h) * 60);
    if (m <= 0) return `${h}h`;
    return `${h}h ${m}m`;
  }

  private static formatTicketStatus(status: string) {
    if (status === "open") return "Open";
    if (status === "in_progress") return "In progress";
    if (status === "resolved") return "Resolved";
    if (status === "closed") return "Closed";
    return "Open";
  }

  private static async getTotalRevenue(): Promise<number> {
    const [row] = await sequelize.query<{ total: string }>(
      `SELECT COALESCE(SUM(
         CASE
           WHEN a."paymentStatus" = 'partially_paid'
             THEN COALESCE(a."depositAmount", a.price)::numeric
           WHEN a."paymentStatus" = 'paid'
             THEN a.price::numeric
           ELSE 0
         END
       ), 0) AS total
       FROM "Appointments" a
       WHERE a."deletedAt" IS NULL
         AND a."paymentStatus" IN ('paid', 'partially_paid')`,
      { type: QueryTypes.SELECT }
    );

    return Math.round(parseFloat(row?.total || "0") * 100) / 100;
  }
}
