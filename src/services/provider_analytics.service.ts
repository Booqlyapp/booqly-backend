import { Appointment } from "../models/appointment_model";
import { User } from "../models/user_model";
import { Service } from "../models/service_model";
import { Marketplace } from "../models/marketplace_model";
import { Review } from "../models/review_model";
import { ExternalAppointment } from "../models/external_appointment_model";
import { Op, Sequelize } from "sequelize";
import { SubscriptionService } from "./subscription.service";
import {
  AnalyticsDateRange,
  previousPeriodRange,
  resolveAnalyticsDateRange,
} from "../utils/analytics_date_range";
import Stripe from "stripe";

const stripe = process.env.STRIPE_SECRET_KEY
  ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2023-10-16" })
  : null;

/** Completed appointments drive recognized service revenue (PRD). */
const COMPLETED = "availed" as const;

export interface AnalyticsFilters {
  dateRange: AnalyticsDateRange;
  /** Suite: null/undefined = entire suite; set = one team member (or owner via 'owner'). */
  teamMemberId?: string | null;
  serviceId?: string | null;
  /** completed | cancelled | no_show — maps to availed | canceled | no_show */
  bookingStatus?: "completed" | "cancelled" | "no_show" | null;
  /** When set, limits rows to these statuses. Empty means no status filter. */
  bookingStatuses?: Array<"completed" | "cancelled" | "no_show"> | null;
}

export interface ProviderTipsSummary {
  totalTips: number;
  tippedBookings: number;
  eligibleBookings: number;
  tipRatePct: number;
  averageTip: number;
  periodLabel: string;
}

export interface BasicAnalytics {
  overview: {
    totalBookings: number;
    totalRevenue: number;
    completedBookings: number;
    newClients: number;
    repeatClients: number;
    repeatClientRate: number;
    totalClientCount: number;
  };
  bookingsByStatus: {
    pending: number;
    availed: number;
    canceled: number;
    noShow: number;
    postponed: number;
  };
  revenueOverTime: Array<{ date: string; revenue: number; bookings: number }>;
  /** Solo/pro tips for the selected period (no team breakdown). */
  tips?: ProviderTipsSummary;
}

export interface AdvancedAnalytics extends BasicAnalytics {
  revenueByService: Array<{
    serviceId: string;
    serviceName: string;
    revenue: number;
    bookings: number;
    avgPrice: number;
  }>;
  revenueByClient: Array<{
    clientId: string;
    clientName: string;
    revenue: number;
    bookings: number;
  }>;
  topServices: Array<{
    serviceId: string;
    serviceName: string;
    bookings: number;
    revenue: number;
  }>;
  retentionMetrics: {
    totalClients: number;
    newClients: number;
    returningClients: number;
    retentionRate: number;
  };
  trends: {
    revenueGrowth: number;
    bookingGrowth: number;
    avgBookingValue: number;
    avgBookingValueChange: number;
    newClientsGrowth: number;
    repeatClientsGrowth: number;
    noShowGrowth: number;
  };
  clientGrowth: Array<{
    date: string;
    newClients: number;
    repeatClients: number;
  }>;
}

function statusWhere(
  bookingStatus?: AnalyticsFilters["bookingStatus"]
): Record<string, unknown> | undefined {
  if (!bookingStatus) return undefined;
  if (bookingStatus === "completed") return { status: COMPLETED };
  if (bookingStatus === "cancelled") return { status: "canceled" };
  if (bookingStatus === "no_show") return { status: "no_show" };
  return undefined;
}

function buildAppointmentWhere(
  marketplaceId: string,
  filters: AnalyticsFilters
): Record<string, unknown> {
  const { dateRange, teamMemberId, serviceId, bookingStatus, bookingStatuses } = filters;
  const where: Record<string, unknown> = {
    marketplaceId,
    dateTime: {
      [Op.between]: [dateRange.startDate, dateRange.endDate],
    },
  };

  if (teamMemberId === "owner") {
    where.assignedTeamMemberId = null;
  } else if (teamMemberId) {
    where.assignedTeamMemberId = teamMemberId;
  }

  if (serviceId) {
    where.serviceId = serviceId;
  }

  if (bookingStatuses && bookingStatuses.length > 0) {
    where.status = {
      [Op.in]: bookingStatuses.map((status) => {
        if (status === "completed") return COMPLETED;
        if (status === "cancelled") return "canceled";
        return "no_show";
      }),
    };
  } else {
    const status = statusWhere(bookingStatus);
    if (status) Object.assign(where, status);
  }

  return where;
}

export class ProviderAnalyticsService {
  static resolveDateRange(query: {
    period?: string;
    startDate?: string;
    endDate?: string;
  }): AnalyticsDateRange {
    return resolveAnalyticsDateRange(query);
  }

  static async checkAnalyticsAccess(providerId: string): Promise<{
    hasBasic: boolean;
    hasAdvanced: boolean;
    /** Earnings available to all Solo tiers and Suite (PRD). */
    hasEarnings: boolean;
  }> {
    const [hasBasic, hasAdvanced] = await Promise.all([
      SubscriptionService.hasFeatureAccess(providerId, "basic_booking_analytics"),
      SubscriptionService.hasFeatureAccess(
        providerId,
        "advance_booking_analytics"
      ),
    ]);

    return {
      hasBasic,
      hasAdvanced,
      hasEarnings: true,
    };
  }

  static async getBasicAnalytics(
    marketplaceId: string,
    dateRange: AnalyticsDateRange | { startDate: Date; endDate: Date },
    options?: {
      /** Team member id, or `"owner"` for unassigned (owner) bookings. */
      assignedTeamMemberId?: string | null;
      serviceId?: string;
      bookingStatus?: AnalyticsFilters["bookingStatus"];
      bookingStatuses?: AnalyticsFilters["bookingStatuses"];
    }
  ): Promise<BasicAnalytics> {
    const filters: AnalyticsFilters = {
      dateRange: {
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        preset: "preset" in dateRange ? (dateRange as AnalyticsDateRange).preset : "custom",
      },
      teamMemberId: options?.assignedTeamMemberId ?? undefined,
      serviceId: options?.serviceId,
      bookingStatus: options?.bookingStatus,
      bookingStatuses: options?.bookingStatuses,
    };

    // Attributes only — User join was unused for aggregates and slowed every load.
    const appointments = await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, filters) as any,
      attributes: [
        "id",
        "userId",
        "status",
        "price",
        "tipAmount",
        "dateTime",
        "serviceId",
        "assignedTeamMemberId",
      ],
      raw: true,
    });

    const basic = await this.buildBasicAnalyticsFromRows(
      marketplaceId,
      appointments as any[]
    );
    // Preserve pre-perf behavior: revenueOverTime always uses completed bookings
    // even when a cancelled/no-show status filter is applied to overview counts.
    const revenueOverTime = await this.getRevenueOverTime(marketplaceId, filters);
    const tips = this.buildTipsSummary(
      appointments as any[],
      filters.dateRange.endDate
    );
    return { ...basic, revenueOverTime, tips };
  }

  /** Shared in-memory aggregation used by solo + suite to avoid double scans. */
  private static async buildBasicAnalyticsFromRows(
    marketplaceId: string,
    appointments: Array<{
      userId?: string | null;
      status?: string | null;
      price?: number | string | null;
      dateTime?: Date | string | null;
    }>
  ): Promise<BasicAnalytics> {
    const totalBookings = appointments.length;
    const completed = appointments.filter((a) => a.status === COMPLETED);
    const totalRevenue = completed.reduce(
      (sum, apt) => sum + Number(apt.price || 0),
      0
    );

    const clientIdsArray = Array.from(
      new Set(
        appointments
          .map((apt) => apt.userId)
          .filter((id): id is string => Boolean(id))
      )
    );
    const totalClientCount = clientIdsArray.length;

    const completedCounts =
      clientIdsArray.length > 0
        ? ((await Appointment.findAll({
            where: {
              marketplaceId,
              userId: { [Op.in]: clientIdsArray },
              status: COMPLETED,
            },
            attributes: [
              "userId",
              [Sequelize.fn("COUNT", Sequelize.col("id")), "cnt"],
            ],
            group: ["userId"],
            raw: true,
          })) as any[])
        : [];

    const returningIds = new Set(
      completedCounts
        .filter((r) => parseInt(r.cnt || "0", 10) > 1)
        .map((r) => r.userId)
    );
    const repeatClients = clientIdsArray.filter((id) =>
      returningIds.has(id)
    ).length;
    const newClients = totalClientCount - repeatClients;
    const repeatClientRate =
      totalClientCount > 0 ? (repeatClients / totalClientCount) * 100 : 0;

    const bookingsByStatus = {
      pending: appointments.filter((apt) => apt.status === "pending").length,
      availed: appointments.filter((apt) => apt.status === COMPLETED).length,
      canceled: appointments.filter((apt) => apt.status === "canceled").length,
      noShow: appointments.filter((apt) => apt.status === "no_show").length,
      postponed: appointments.filter((apt) => apt.status === "postponed").length,
    };

    // Derive from already-loaded rows — avoids a second grouped SQL scan.
    const byDate = new Map<string, { revenue: number; bookings: number }>();
    for (const apt of completed) {
      const raw = apt.dateTime ? new Date(apt.dateTime as any) : null;
      if (!raw || Number.isNaN(raw.getTime())) continue;
      const key = formatYmd(raw);
      const prev = byDate.get(key) || { revenue: 0, bookings: 0 };
      prev.revenue += Number(apt.price || 0);
      prev.bookings += 1;
      byDate.set(key, prev);
    }
    const revenueOverTime = Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({
        date,
        revenue: v.revenue,
        bookings: v.bookings,
      }));

    return {
      overview: {
        totalBookings,
        totalRevenue,
        completedBookings: bookingsByStatus.availed,
        newClients,
        repeatClients,
        repeatClientRate,
        totalClientCount,
      },
      bookingsByStatus,
      revenueOverTime,
    };
  }

  static async getAdvancedAnalytics(
    marketplaceId: string,
    dateRange: AnalyticsDateRange | { startDate: Date; endDate: Date },
    options?: {
      assignedTeamMemberId?: string | null;
      serviceId?: string;
      bookingStatus?: AnalyticsFilters["bookingStatus"];
      bookingStatuses?: AnalyticsFilters["bookingStatuses"];
    }
  ): Promise<AdvancedAnalytics> {
    const filters: AnalyticsFilters = {
      dateRange: {
        startDate: dateRange.startDate,
        endDate: dateRange.endDate,
        preset:
          "preset" in dateRange
            ? (dateRange as AnalyticsDateRange).preset
            : "custom",
      },
      teamMemberId: options?.assignedTeamMemberId ?? undefined,
      serviceId: options?.serviceId,
      bookingStatus: options?.bookingStatus,
      bookingStatuses: options?.bookingStatuses,
    };

    // One period scan for solo Premium — every advanced section reuses these rows.
    const appointments = (await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, filters) as any,
      attributes: [
        "id",
        "userId",
        "status",
        "price",
        "tipAmount",
        "dateTime",
        "serviceId",
        "assignedTeamMemberId",
      ],
      raw: true,
    })) as any[];

    const basicFromRows = await this.buildBasicAnalyticsFromRows(
      marketplaceId,
      appointments
    );
    // Same as getBasicAnalytics: chart always reflects completed revenue.
    const revenueOverTime = await this.getRevenueOverTime(marketplaceId, filters);
    const tips = this.buildTipsSummary(appointments, filters.dateRange.endDate);
    const basicAnalytics = { ...basicFromRows, revenueOverTime, tips };

    const retentionMetrics = {
      totalClients: basicAnalytics.overview.totalClientCount,
      newClients: basicAnalytics.overview.newClients,
      returningClients: basicAnalytics.overview.repeatClients,
      retentionRate: basicAnalytics.overview.repeatClientRate,
    };

    // revenueByClient + topServices historically forced completed regardless of
    // the overview status filter.
    // revenueByService: single bookingStatus cancelled/no_show → those rows;
    // otherwise completed (including bookingStatuses-only filters — HEAD overwrote
    // multi-status with COMPLETED inside getRevenueByService).
    const singleNonCompletedStatus =
      filters.bookingStatus === "cancelled" ||
      filters.bookingStatus === "no_show";
    const needsSeparateCompleted =
      singleNonCompletedStatus ||
      Boolean(
        filters.bookingStatuses &&
          filters.bookingStatuses.length > 0 &&
          !filters.bookingStatuses.includes("completed")
      );

    const completedAppointments = needsSeparateCompleted
      ? ((await Appointment.findAll({
          where: buildAppointmentWhere(marketplaceId, {
            ...filters,
            bookingStatus: "completed",
            bookingStatuses: null,
          }) as any,
          attributes: [
            "id",
            "userId",
            "status",
            "price",
            "dateTime",
            "serviceId",
            "assignedTeamMemberId",
          ],
          raw: true,
        })) as any[])
      : appointments.filter((a) => a.status === COMPLETED);

    const [revenueByService, revenueByClient, trends, clientGrowth] =
      await Promise.all([
        singleNonCompletedStatus
          ? this.buildRevenueByServiceFromRows(appointments, {
              completedOnly: false,
            })
          : this.buildRevenueByServiceFromRows(
              needsSeparateCompleted ? completedAppointments : appointments,
              { completedOnly: true }
            ),
        this.buildRevenueByClientFromRows(completedAppointments),
        this.getTrendsFromCurrent(marketplaceId, filters, basicAnalytics),
        this.getClientGrowthFromRows(marketplaceId, appointments),
      ]);

    const topServices = await this.getTopServicesFromAppointmentRows(
      marketplaceId,
      completedAppointments,
      // Top services always ranked from completed revenue rows.
      singleNonCompletedStatus
        ? await this.buildRevenueByServiceFromRows(completedAppointments, {
            completedOnly: true,
          })
        : revenueByService,
      5
    );

    return {
      ...basicAnalytics,
      revenueByService,
      revenueByClient,
      topServices,
      retentionMetrics,
      trends,
      clientGrowth,
    };
  }

  /** PRD Solo Basic: daily, weekly and monthly earnings. */
  static async getEarningsSummary(
    marketplaceId: string,
    options?: { assignedTeamMemberId?: string }
  ): Promise<{
    today: number;
    thisWeek: number;
    thisMonth: number;
    todayCompletedCount: number;
  }> {
    const now = new Date();
    const today = resolveAnalyticsDateRange({ period: "today", now });
    const week = resolveAnalyticsDateRange({ period: "week", now });
    const month = resolveAnalyticsDateRange({ period: "month", now });

    // Week can cross a month boundary (e.g. Mon Nov 30 – Sun Dec 6) — span
    // must cover BOTH week and month, not assume week ⊆ month.
    const spanStart =
      week.startDate.getTime() < month.startDate.getTime()
        ? week.startDate
        : month.startDate;
    const spanEnd =
      week.endDate.getTime() > month.endDate.getTime()
        ? week.endDate
        : month.endDate;

    const where: Record<string, unknown> = {
      marketplaceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [spanStart, spanEnd] },
    };
    if (options?.assignedTeamMemberId === "owner") {
      where.assignedTeamMemberId = null;
    } else if (options?.assignedTeamMemberId) {
      where.assignedTeamMemberId = options.assignedTeamMemberId;
    }

    const rows = (await Appointment.findAll({
      where: where as any,
      attributes: ["dateTime", "price"],
      raw: true,
    })) as Array<{ dateTime: Date | string; price: number | string }>;

    let t = 0;
    let w = 0;
    let m = 0;
    let todayCompletedCount = 0;
    const todayStart = today.startDate.getTime();
    const todayEnd = today.endDate.getTime();
    const weekStart = week.startDate.getTime();
    const weekEnd = week.endDate.getTime();
    const monthStart = month.startDate.getTime();
    const monthEnd = month.endDate.getTime();

    for (const row of rows) {
      const when = new Date(row.dateTime).getTime();
      if (Number.isNaN(when)) continue;
      const price = Number(row.price || 0);
      if (when >= monthStart && when <= monthEnd) m += price;
      if (when >= weekStart && when <= weekEnd) w += price;
      if (when >= todayStart && when <= todayEnd) {
        t += price;
        todayCompletedCount += 1;
      }
    }

    return { today: t, thisWeek: w, thisMonth: m, todayCompletedCount };
  }

  static async compareCompletedRevenue(
    marketplaceId: string,
    range: AnalyticsDateRange,
    assignedTeamMemberId?: string
  ): Promise<{ current: number; previous: number; changePercent: number | null }> {
    const previous = previousPeriodRange(range);
    const spanStart =
      previous.startDate.getTime() < range.startDate.getTime()
        ? previous.startDate
        : range.startDate;
    const spanEnd =
      previous.endDate.getTime() > range.endDate.getTime()
        ? previous.endDate
        : range.endDate;

    const where: Record<string, unknown> = {
      marketplaceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [spanStart, spanEnd] },
    };
    if (assignedTeamMemberId === "owner") {
      where.assignedTeamMemberId = null;
    } else if (assignedTeamMemberId) {
      where.assignedTeamMemberId = assignedTeamMemberId;
    }

    const rows = (await Appointment.findAll({
      where: where as any,
      attributes: ["dateTime", "price"],
      raw: true,
    })) as Array<{ dateTime: Date | string; price: number | string }>;

    let current = 0;
    let prevTotal = 0;
    const curStart = range.startDate.getTime();
    const curEnd = range.endDate.getTime();
    const prevStart = previous.startDate.getTime();
    const prevEnd = previous.endDate.getTime();

    for (const row of rows) {
      const when = new Date(row.dateTime).getTime();
      if (Number.isNaN(when)) continue;
      const price = Number(row.price || 0);
      if (when >= curStart && when <= curEnd) current += price;
      if (when >= prevStart && when <= prevEnd) prevTotal += price;
    }

    const changePercent =
      prevTotal === 0 ? null : ((current - prevTotal) / prevTotal) * 100;
    return { current, previous: prevTotal, changePercent };
  }

  static async getProClients(
    marketplaceId: string,
    dateRange: AnalyticsDateRange,
    serviceId?: string | null
  ): Promise<{
    clients: Array<Record<string, unknown>>;
    staleClientIds: string[];
  }> {
    const periodWhere: any = {
      marketplaceId,
      dateTime: { [Op.between]: [dateRange.startDate, dateRange.endDate] },
    };
    if (serviceId) periodWhere.serviceId = serviceId;

    const periodRows = await Appointment.findAll({
      where: periodWhere,
      include: [
        {
          model: User,
          as: "user",
          attributes: ["id", "name"],
          required: false,
        },
      ],
      order: [["dateTime", "DESC"]],
    });

    const serviceIds = Array.from(
      new Set(periodRows.map((row) => row.serviceId).filter(Boolean))
    );
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
      raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((service) => [service.id, service.name]));

    const clientIds = Array.from(new Set(periodRows.map((row) => row.userId).filter(Boolean)));
    const lifetimeRows =
      clientIds.length === 0
        ? []
        : await Appointment.findAll({
            where: { marketplaceId, userId: { [Op.in]: clientIds } },
            attributes: ["userId", "status", "dateTime", "price", "serviceId"],
            raw: true,
          });

    const lifetimeByClient = new Map<string, any[]>();
    for (const row of lifetimeRows as any[]) {
      const list = lifetimeByClient.get(row.userId) || [];
      list.push(row);
      lifetimeByClient.set(row.userId, list);
    }

    const clients = clientIds.map((userId) => {
      const period = periodRows.filter((row) => row.userId === userId);
      const lifetime = lifetimeByClient.get(userId) || [];
      const completedLife = lifetime.filter((row) => row.status === COMPLETED);
      const periodCompleted = period.filter((row) => row.status === COMPLETED);
      const firstCompleted = completedLife
        .map((row) => new Date(row.dateTime))
        .sort((a, b) => a.getTime() - b.getTime())[0];
      const lastCompleted = completedLife
        .map((row) => new Date(row.dateTime))
        .sort((a, b) => b.getTime() - a.getTime())[0];
      const sample = period[0] as any;
      return {
        userId,
        name: sample?.user?.name || null,
        clientSince: firstCompleted ? firstCompleted.toISOString() : null,
        lifetimeVisits: completedLife.length,
        periodVisits: periodCompleted.length,
        periodSpend: periodCompleted.reduce((sum, row) => sum + Number(row.price || 0), 0),
        lifetimeReschedules: lifetime.filter((row) => row.status === "postponed")
          .length,
        isReturning: completedLife.length > 1,
        lastCompletedAt: lastCompleted ? lastCompleted.toISOString() : null,
        history: period.slice(0, 8).map((row: any) => ({
          dateTime: new Date(row.dateTime).toISOString(),
          serviceId: row.serviceId || null,
          serviceName: serviceMap.get(row.serviceId) || null,
          amount: Number(row.price) || 0,
          status: row.status,
        })),
      };
    });

    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() - 60);
    const completedAll = (await Appointment.findAll({
      where: { marketplaceId, status: COMPLETED },
      attributes: ["userId", "dateTime"],
      raw: true,
    })) as any[];
    const latest = new Map<string, Date>();
    for (const row of completedAll) {
      const when = new Date(row.dateTime);
      const current = latest.get(row.userId);
      if (!current || when > current) latest.set(row.userId, when);
    }
    const staleClientIds = Array.from(latest.entries())
      .filter(([, when]) => when.getTime() < cutoff.getTime())
      .map(([userId]) => userId);

    return { clients, staleClientIds };
  }

  /**
   * Tips analytics detail (provider + suite). Tips counted by tipPaidAt day.
   * period: week | month | year
   */
  static async getTipsAnalytics(
    marketplaceId: string,
    options?: {
      period?: "week" | "month" | "year";
      assignedTeamMemberId?: string | null;
    }
  ): Promise<{
    period: "week" | "month" | "year";
    periodLabel: string;
    previousPeriodLabel: string;
    tipsEarned: number;
    tipsChangePercent: number | null;
    averageTip: number;
    tipRatePct: number;
    tippedBookings: number;
    eligibleBookings: number;
    ofEarningsPct: number;
    overTime: Array<{ label: string; amount: number }>;
    byService: Array<{
      serviceId: string | null;
      name: string;
      tipsTotal: number;
      tipCount: number;
      avgTip: number;
    }>;
    byClient: Array<{
      clientId: string | null;
      name: string;
      tipsTotal: number;
      tipCount: number;
      avgTip: number;
    }>;
    latest: Array<{
      appointmentId: string;
      clientName: string;
      clientInitials: string;
      serviceName: string;
      tipAmount: number;
      tipPaidAt: string;
      whenLabel: string;
      rating: number | null;
    }>;
  }> {
    const period = options?.period || "month";
    const now = new Date();
    let startDate: Date;
    let endDate: Date;
    let prevStart: Date;
    let prevEnd: Date;
    let periodLabel: string;
    let previousPeriodLabel: string;

    if (period === "week") {
      const range = resolveAnalyticsDateRange({ period: "week", now });
      startDate = range.startDate;
      endDate = range.endDate;
      const prev = previousPeriodRange(range);
      prevStart = prev.startDate;
      prevEnd = prev.endDate;
      periodLabel = `${startDate.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
      })} – ${endDate.toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        year: "numeric",
      })}`;
      previousPeriodLabel = "prior week";
    } else if (period === "year") {
      startDate = new Date(now.getFullYear(), 0, 1, 0, 0, 0, 0);
      endDate = new Date(now.getFullYear(), 11, 31, 23, 59, 59, 999);
      prevStart = new Date(now.getFullYear() - 1, 0, 1, 0, 0, 0, 0);
      prevEnd = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999);
      periodLabel = String(now.getFullYear());
      previousPeriodLabel = String(now.getFullYear() - 1);
    } else {
      const range = resolveAnalyticsDateRange({ period: "month", now });
      startDate = range.startDate;
      endDate = range.endDate;
      prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1, 0, 0, 0, 0);
      prevEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      periodLabel = now.toLocaleString("en-US", {
        month: "long",
        year: "numeric",
      });
      previousPeriodLabel = prevStart.toLocaleString("en-US", { month: "long" });
    }

    const memberWhere: Record<string, unknown> = {};
    if (options?.assignedTeamMemberId === "owner") {
      memberWhere.assignedTeamMemberId = null;
    } else if (options?.assignedTeamMemberId) {
      memberWhere.assignedTeamMemberId = options.assignedTeamMemberId;
    }

    const [completedRows, tippedRows, prevTippedRows] = await Promise.all([
      Appointment.findAll({
        where: {
          marketplaceId,
          status: COMPLETED,
          dateTime: { [Op.between]: [startDate, endDate] },
          ...memberWhere,
        },
        attributes: ["id", "price", "tipAmount", "tipPaidAt", "serviceId", "userId"],
        raw: true,
      }),
      Appointment.findAll({
        where: {
          marketplaceId,
          tipPaidAt: { [Op.between]: [startDate, endDate] },
          tipAmount: { [Op.gt]: 0 },
          ...memberWhere,
        },
        include: [
          { model: User, as: "user", attributes: ["id", "name"], required: false },
          { model: Review, as: "review", attributes: ["rating"], required: false },
        ],
        order: [["tipPaidAt", "DESC"]],
      }),
      Appointment.findAll({
        where: {
          marketplaceId,
          tipPaidAt: { [Op.between]: [prevStart, prevEnd] },
          tipAmount: { [Op.gt]: 0 },
          ...memberWhere,
        },
        attributes: ["tipAmount"],
        raw: true,
      }),
    ]);

    const tipOf = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };

    const tipsEarned = tippedRows.reduce((s, a) => s + tipOf(a.tipAmount), 0);
    const prevTips = prevTippedRows.reduce(
      (s, a) => s + tipOf((a as any).tipAmount),
      0
    );
    // Only compare when the previous period actually had tips (no fake +100%).
    const tipsChangePercent =
      prevTips === 0
        ? null
        : Math.round(((tipsEarned - prevTips) / prevTips) * 1000) / 10;

    const tippedBookings = tippedRows.length;
    const eligibleBookings = completedRows.length;
    const tipRatePct =
      eligibleBookings > 0
        ? Math.round((tippedBookings / eligibleBookings) * 100)
        : 0;
    const averageTip =
      tippedBookings > 0
        ? Math.round((tipsEarned / tippedBookings) * 100) / 100
        : 0;
    const serviceRevenue = completedRows.reduce(
      (s, a) => s + Number((a as any).price || 0),
      0
    );
    const ofEarningsPct =
      serviceRevenue > 0
        ? Math.round((tipsEarned / serviceRevenue) * 100)
        : 0;

    // Over-time buckets
    const overTime: Array<{ label: string; amount: number }> = [];
    if (period === "week") {
      for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
        const dayStart = new Date(d);
        dayStart.setHours(0, 0, 0, 0);
        const dayEnd = new Date(d);
        dayEnd.setHours(23, 59, 59, 999);
        const amount = tippedRows
          .filter((a) => {
            const t = a.tipPaidAt ? new Date(a.tipPaidAt) : null;
            return t && t >= dayStart && t <= dayEnd;
          })
          .reduce((s, a) => s + tipOf(a.tipAmount), 0);
        overTime.push({
          label: dayStart.toLocaleString("en-US", { weekday: "short" }),
          amount: Math.round(amount * 100) / 100,
        });
      }
    } else if (period === "year") {
      for (let m = 0; m < 12; m++) {
        const mStart = new Date(now.getFullYear(), m, 1, 0, 0, 0, 0);
        const mEnd = new Date(now.getFullYear(), m + 1, 0, 23, 59, 59, 999);
        const amount = tippedRows
          .filter((a) => {
            const t = a.tipPaidAt ? new Date(a.tipPaidAt) : null;
            return t && t >= mStart && t <= mEnd;
          })
          .reduce((s, a) => s + tipOf(a.tipAmount), 0);
        overTime.push({
          label: mStart.toLocaleString("en-US", { month: "short" }),
          amount: Math.round(amount * 100) / 100,
        });
      }
    } else {
      // Month → week buckets (labels match Tips UI: "Nov 1-7", "8-14", …)
      let cursor = new Date(startDate);
      let weekIndex = 0;
      const monthShort = startDate.toLocaleString("en-US", { month: "short" });
      while (cursor <= endDate) {
        const bucketStart = new Date(cursor);
        const bucketEnd = new Date(cursor);
        bucketEnd.setDate(bucketEnd.getDate() + 6);
        if (bucketEnd > endDate) bucketEnd.setTime(endDate.getTime());
        bucketEnd.setHours(23, 59, 59, 999);
        const amount = tippedRows
          .filter((a) => {
            const t = a.tipPaidAt ? new Date(a.tipPaidAt) : null;
            return t && t >= bucketStart && t <= bucketEnd;
          })
          .reduce((s, a) => s + tipOf(a.tipAmount), 0);
        const startDay = bucketStart.getDate();
        const endDay = bucketEnd.getDate();
        const label =
          weekIndex === 0
            ? startDay === endDay
              ? `${monthShort} ${startDay}`
              : `${monthShort} ${startDay}-${endDay}`
            : startDay === endDay
              ? `${startDay}`
              : `${startDay}-${endDay}`;
        overTime.push({
          label,
          amount: Math.round(amount * 100) / 100,
        });
        weekIndex += 1;
        cursor = new Date(bucketEnd);
        cursor.setDate(cursor.getDate() + 1);
        cursor.setHours(0, 0, 0, 0);
      }
    }

    const serviceIds = Array.from(
      new Set(
        tippedRows
          .map((a) => a.serviceId)
          .filter((id): id is string => Boolean(id))
      )
    );
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
            raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((s) => [s.id, s.name as string]));

    const byServiceMap = new Map<
      string,
      { serviceId: string | null; name: string; tipsTotal: number; tipCount: number }
    >();
    for (const row of tippedRows) {
      const sid = row.serviceId || "unknown";
      const prev = byServiceMap.get(sid) || {
        serviceId: row.serviceId || null,
        name: row.serviceId
          ? serviceMap.get(row.serviceId) || "Service"
          : "Service",
        tipsTotal: 0,
        tipCount: 0,
      };
      prev.tipsTotal += tipOf(row.tipAmount);
      prev.tipCount += 1;
      byServiceMap.set(sid, prev);
    }
    const byService = Array.from(byServiceMap.values())
      .map((s) => ({
        ...s,
        tipsTotal: Math.round(s.tipsTotal * 100) / 100,
        avgTip:
          s.tipCount > 0
            ? Math.round((s.tipsTotal / s.tipCount) * 100) / 100
            : 0,
      }))
      .sort((a, b) => b.tipsTotal - a.tipsTotal);

    const byClientMap = new Map<
      string,
      { clientId: string | null; name: string; tipsTotal: number; tipCount: number }
    >();
    for (const row of tippedRows) {
      const cid = row.userId || "unknown";
      const name = (row as any).user?.name || "Client";
      const prev = byClientMap.get(cid) || {
        clientId: row.userId || null,
        name,
        tipsTotal: 0,
        tipCount: 0,
      };
      prev.tipsTotal += tipOf(row.tipAmount);
      prev.tipCount += 1;
      byClientMap.set(cid, prev);
    }
    const byClient = Array.from(byClientMap.values())
      .map((c) => ({
        ...c,
        tipsTotal: Math.round(c.tipsTotal * 100) / 100,
        avgTip:
          c.tipCount > 0
            ? Math.round((c.tipsTotal / c.tipCount) * 100) / 100
            : 0,
      }))
      .sort((a, b) => b.tipsTotal - a.tipsTotal);

    const todayStart = new Date(now);
    todayStart.setHours(0, 0, 0, 0);
    const yesterdayStart = new Date(todayStart);
    yesterdayStart.setDate(yesterdayStart.getDate() - 1);

    const latest = tippedRows.slice(0, 20).map((row) => {
      const name = (row as any).user?.name || "Client";
      const parts = String(name).trim().split(/\s+/).filter(Boolean);
      const initials =
        parts.length >= 2
          ? `${parts[0][0] || ""}${parts[1][0] || ""}`.toUpperCase()
          : (parts[0] || "C").slice(0, 2).toUpperCase();
      const paidAt = row.tipPaidAt ? new Date(row.tipPaidAt) : null;
      let whenLabel = "";
      if (paidAt) {
        const time = paidAt.toLocaleString("en-US", {
          hour: "numeric",
          minute: "2-digit",
        });
        if (paidAt >= todayStart) whenLabel = `Today, ${time}`;
        else if (paidAt >= yesterdayStart) whenLabel = `Yesterday, ${time}`;
        else
          whenLabel = paidAt.toLocaleString("en-US", {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          });
      }
      const serviceName = row.serviceId
        ? serviceMap.get(row.serviceId) || "Service"
        : "Service";
      return {
        appointmentId: row.id,
        clientName: name,
        clientInitials: initials,
        serviceName,
        tipAmount: tipOf(row.tipAmount),
        tipPaidAt: paidAt ? paidAt.toISOString() : "",
        whenLabel,
        rating: (row as any).review?.rating != null
          ? Number((row as any).review.rating)
          : null,
      };
    });

    return {
      period,
      periodLabel,
      previousPeriodLabel,
      tipsEarned: Math.round(tipsEarned * 100) / 100,
      tipsChangePercent,
      averageTip,
      tipRatePct,
      tippedBookings,
      eligibleBookings,
      ofEarningsPct,
      overTime,
      byService,
      byClient,
      latest,
    };
  }

  /**
   * Basic earnings detail: completed appointments only.
   * Week is Monday–Sunday. Does not return booking-analytics metrics.
   */
  static async getBasicEarningsDetail(
    marketplaceId: string,
    options?: { assignedTeamMemberId?: string; weekStart?: string }
  ): Promise<{
    weekStart: string;
    weekEnd: string;
    weekTotal: number;
    today: string;
    canGoNext: boolean;
    days: Array<{ date: string; amount: number; isFuture: boolean }>;
    appointments: Array<{
      date: string;
      dateTime: string;
      clientName: string | null;
      serviceName: string | null;
      amount: number;
    }>;
    months: Array<{ month: string; amount: number }>;
  }> {
    const today = startOfDay(new Date());
    const requested = options?.weekStart
      ? startOfDay(new Date(`${options.weekStart}T00:00:00`))
      : today;
    const currentMonday = startOfMonday(today);
    let monday = startOfMonday(
      Number.isNaN(requested.getTime()) ? today : requested
    );
    if (monday.getTime() > currentMonday.getTime()) {
      monday = currentMonday;
    }
    const sunday = endOfDay(new Date(monday));
    sunday.setDate(monday.getDate() + 6);

    const where: any = {
        marketplaceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [monday, sunday] },
    };
    if (options?.assignedTeamMemberId) {
      where.assignedTeamMemberId = options.assignedTeamMemberId;
    }

    const rows = await Appointment.findAll({
      where,
      include: [{ model: User, as: "user", attributes: ["id", "name"] }],
      order: [["dateTime", "ASC"]],
    });

    const serviceIds = Array.from(
      new Set(rows.map((a) => a.serviceId).filter(Boolean))
    );
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
      raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((s) => [s.id, s.name]));

    const dayAmounts = new Map<string, number>();
    const appointments = rows.map((a: any) => {
      const when = new Date(a.dateTime);
      const date = formatYmd(when);
      const price = Number(a.price) || 0;
      dayAmounts.set(date, (dayAmounts.get(date) || 0) + price);
      return {
        date,
        dateTime: when.toISOString(),
        clientName: a.user?.name || null,
        serviceName: serviceMap.get(a.serviceId) || null,
        amount: price,
      };
    });

    const days = Array.from({ length: 7 }, (_, index) => {
      const day = new Date(monday);
      day.setDate(monday.getDate() + index);
      const date = formatYmd(day);
      return {
        date,
        amount: dayAmounts.get(date) || 0,
        isFuture: startOfDay(day).getTime() > today.getTime(),
      };
    });

    const weekTotal = days.reduce((sum, day) => sum + day.amount, 0);
    const nextMonday = new Date(monday);
    nextMonday.setDate(monday.getDate() + 7);

    const months = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const monthDate = new Date(today.getFullYear(), today.getMonth() - index, 1);
        const range = {
          startDate: new Date(monthDate.getFullYear(), monthDate.getMonth(), 1, 0, 0, 0, 0),
          endDate: new Date(
            monthDate.getFullYear(),
            monthDate.getMonth() + 1,
            0,
            23,
            59,
            59,
            999
          ),
          preset: "month" as const,
        };
        const amount = await this.sumCompletedRevenue(
          marketplaceId,
          range,
          options?.assignedTeamMemberId
        );
        return { month: formatYmd(monthDate), amount };
      })
    );

    return {
      weekStart: formatYmd(monday),
      weekEnd: formatYmd(sunday),
      weekTotal,
      today: formatYmd(today),
      canGoNext: nextMonday.getTime() <= currentMonday.getTime(),
      days,
      appointments,
      months,
    };
  }

  /** PRD: Stripe payout history for the marketplace owner Connect account. */
  static async getStripePayoutHistory(
    ownerUserId: string,
    limit = 20,
    /** Dashboard should stay fast; dedicated payouts route can wait longer. */
    timeoutMs = 3000
  ): Promise<
    Array<{
      id: string;
      amount: number;
      currency: string;
      status: string;
      arrivalDate: string | null;
      created: string;
      bankLast4: string | null;
    }>
  > {
    const owner = await User.findByPk(ownerUserId, {
      attributes: ["id", "stripeConnectAccountId"],
    });
    if (!owner?.stripeConnectAccountId || !stripe) {
      return [];
    }

    try {
      const accountId = owner.stripeConnectAccountId;
      // Stripe Connect RTT can exceed 20s on flaky networks; don't block the
      // whole analytics dashboard on payout decoration.
      const payoutsPromise = stripe.payouts.list(
        { limit: Math.min(limit, 50) },
        { stripeAccount: accountId }
      );
      // Start bank lookup in parallel with payouts (same as pre-perf behavior).
      const bankPromise = this.getPayoutBankLast4(accountId);
      const timedOut = new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), Math.max(500, timeoutMs));
      });
      const payouts = await Promise.race([payoutsPromise, timedOut]);
      if (!payouts) {
        console.warn(
          `Stripe payout history timed out after ${timeoutMs}ms — returning empty list`
        );
        return [];
      }

      // Bank last4 is decoration — race remaining budget, do not block forever.
      const bankBudgetMs = Math.max(800, Math.min(timeoutMs, 5000));
      const bankLast4 = await Promise.race([
        bankPromise,
        new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), bankBudgetMs);
        }),
      ]);

      return payouts.data.map((p) => ({
        id: p.id,
        amount: p.amount / 100,
        currency: (p.currency || "usd").toUpperCase(),
        status: p.status,
        arrivalDate: p.arrival_date
          ? new Date(p.arrival_date * 1000).toISOString()
          : null,
        created: new Date(p.created * 1000).toISOString(),
        bankLast4,
      }));
    } catch (err) {
      console.error("Failed to list Stripe payouts for analytics:", err);
      return [];
    }
  }

  /**
   * Suite Owner analytics (same scope all suite tiers).
   * Stations = active team members + owner (no separate room model in product).
   */
  static async getSuiteAnalytics(
    marketplaceId: string,
    ownerUserId: string,
    filters: AnalyticsFilters
  ): Promise<{
    businessOverview: {
      upcomingAppointments: number;
      teamBookingActivity: number;
      completedBookings: number;
      totalSuiteRevenue: number;
      monthlyRevenueGoal: number | null;
      splitRevenueGoalByMember: boolean;
      revenueGoalProgressAlerts: boolean;
      cancellations: number;
      noShows: number;
      rescheduled: number;
      goalContext: {
        last3MonthsAverage: number;
        previousMonthRevenue: number;
        previousMonthLabel: string;
      };
    };
    teamPerformance: Array<{
      teamMemberId: string | null;
      name: string;
      profilePic: string | null;
      bookings: number;
      revenue: number;
      rating: number | null;
      isOwner: boolean;
    }>;
    occupancy: {
      occupiedStations: number;
      availableStations: number;
      totalStations: number;
      stations: Array<{
        teamMemberId: string | null;
        name: string;
        occupied: boolean;
      }>;
      busiestDays: Array<{ day: string; bookings: number }>;
      busiestHours: Array<{ hour: number; bookings: number }>;
    };
    clients: {
      total: number;
      newClients: number;
      returningClients: number;
      retentionRate: number;
      /** PRD: client loyalty / retention snapshot */
      loyaltyRate: number;
      byTeamMember: Array<{
        teamMemberId: string | null;
        name: string;
        clientCount: number;
      }>;
      /** PRD: booking history (recent completed/pending in range) */
      bookingHistory: Array<{
        appointmentId: string;
    clientId: string;
        clientName: string | null;
        serviceName: string | null;
        dateTime: string;
        status: string;
        price: number;
        teamMemberId: string | null;
      }>;
    };
    payments: {
      totalSuiteEarnings: number;
      byTeamMember: Array<{
        teamMemberId: string | null;
        name: string;
        revenue: number;
      }>;
      revenueByService: Array<{
        serviceId: string;
        serviceName: string;
    revenue: number;
    bookings: number;
        byTeamMember: Array<{
          teamMemberId: string | null;
          name: string;
          revenue: number;
        }>;
      }>;
      tipsAndCommissionsEnabled: boolean;
    };
    /** Client tips in the selected period, broken down by team member. */
    teamTips: {
      totalTips: number;
      tippedBookings: number;
      eligibleBookings: number;
      tipRatePct: number;
      averageTip: number;
      periodLabel: string;
      byTeamMember: Array<{
        teamMemberId: string | null;
        name: string;
        tips: number;
        isOwner: boolean;
      }>;
    };
    /** Pending appointments later today for the suite / selected member. */
    upNextToday: Array<{
      appointmentId: string;
      dateTime: string;
      serviceName: string | null;
      clientName: string | null;
      teamMemberId: string | null;
      teamMemberName: string;
      stationNumber: number;
    }>;
    /** Bookings where the client picked a specific provider vs no preference. */
    preferredByClients: {
      choseProviderBookings: number;
      totalBookings: number;
      choseProviderBookingPct: number;
      earnedFromChosen: number;
      totalSuiteRevenue: number;
      earnedFromChosenPct: number;
      members: Array<{
        teamMemberId: string | null;
        name: string;
        profilePic: string | null;
        isNoPreference: boolean;
        bookings: number;
        revenue: number;
        clientCount: number;
      }>;
    };
  }> {
    const personFilter = filters.teamMemberId || undefined;
    const now = new Date();

    // One period appointment scan shared by overview + team + payments.
    // (Old path ran getBasicAnalytics AND a second suiteWide findAll.)
    const suiteWideWhere = buildAppointmentWhere(marketplaceId, {
      dateRange: filters.dateRange,
      serviceId: filters.serviceId,
      bookingStatus: filters.bookingStatus,
    });

    const [
      marketplace,
      suiteWide,
      upcomingAppointments,
      teamMembers,
      owner,
      ratingByMemberKey,
    ] = await Promise.all([
      Marketplace.findByPk(marketplaceId),
      Appointment.findAll({
        where: suiteWideWhere as any,
        attributes: [
          "id",
          "userId",
          "status",
          "price",
          "tipAmount",
          "tipPaidAt",
          "dateTime",
          "serviceId",
          "assignedTeamMemberId",
          "clientNoPreference",
        ],
        raw: true,
      }),
      Appointment.count({
        where: {
          marketplaceId,
          status: "pending",
          dateTime: { [Op.gte]: now },
          ...(filters.teamMemberId === "owner"
            ? { assignedTeamMemberId: null }
            : filters.teamMemberId
              ? { assignedTeamMemberId: filters.teamMemberId }
              : {}),
        },
      }),
      User.findAll({
        where: {
          teamOwnerId: ownerUserId,
          isTeamMember: true,
        },
        attributes: ["id", "name", "profilePic"],
      }),
      User.findByPk(ownerUserId, {
        attributes: ["id", "name", "businessName", "profilePic"],
      }),
      this.getMemberRatingsByMarketplace(marketplaceId),
    ]);

    const membersForPerf: Array<{
      id: string | null;
      name: string;
      isOwner: boolean;
      profilePic: string | null;
    }> = [
      {
        id: null,
        name: owner?.businessName || owner?.name || "Owner",
        isOwner: true,
        profilePic: owner?.profilePic || null,
      },
      ...teamMembers.map((m) => ({
        id: m.id as string,
        name: m.name || "Team member",
        isOwner: false,
        profilePic: m.profilePic || null,
      })),
    ];

    // Person filter scopes overview/payments totals only.
    const scopedRows = suiteWide.filter((a) => {
      if (filters.teamMemberId === "owner") {
        return a.assignedTeamMemberId == null;
      }
      if (filters.teamMemberId) {
        return a.assignedTeamMemberId === filters.teamMemberId;
      }
      return true;
    });
    // Overview/payments use person-scoped rows; client retention stays suite-wide
    // (old getRetentionMetrics omitted teamMemberId).
    const suiteClientIds = Array.from(
      new Set(
        suiteWide
          .map((a) => a.userId)
          .filter((id): id is string => Boolean(id))
      )
    );
    const [basic, suiteRetention] = await Promise.all([
      this.buildBasicAnalyticsFromRows(marketplaceId, scopedRows as any[]),
      personFilter
        ? this.getRetentionMetricsFromClientIds(marketplaceId, suiteClientIds)
        : Promise.resolve(null),
    ]);
    const clientRetention = suiteRetention || {
      totalClients: basic.overview.totalClientCount,
      newClients: basic.overview.newClients,
      returningClients: basic.overview.repeatClients,
      retentionRate: basic.overview.repeatClientRate,
    };

    const teamPerformance = membersForPerf.map((m) => {
      const memberAppts = suiteWide.filter((a) =>
        m.isOwner
          ? a.assignedTeamMemberId == null
          : a.assignedTeamMemberId === m.id
      );
      const completed = memberAppts.filter((a) => a.status === COMPLETED);
      const revenue = completed.reduce((s, a) => s + Number(a.price), 0);
      const ratingKey = m.isOwner ? "owner" : String(m.id);
      return {
        teamMemberId: m.id,
        name: m.name,
        profilePic: m.profilePic,
        bookings: memberAppts.length,
        revenue,
        rating: ratingByMemberKey.get(ratingKey) ?? null,
        isOwner: m.isOwner,
      };
    });

    const tipOf = (a: any) => {
      const n = Number(a.tipAmount);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const tipRows = scopedRows.filter((a) => a.status === COMPLETED);
    const tippedRows = tipRows.filter((a) => tipOf(a) > 0);
    const totalTips = tippedRows.reduce((s, a) => s + tipOf(a), 0);
    const tippedBookings = tippedRows.length;
    const eligibleBookings = tipRows.length;
    const tipRatePct =
      eligibleBookings > 0
        ? Math.round((tippedBookings / eligibleBookings) * 100)
        : 0;
    const averageTip =
      tippedBookings > 0
        ? Math.round((totalTips / tippedBookings) * 100) / 100
        : 0;
    const tipPeriodEnd = new Date(filters.dateRange.endDate);
    const periodLabel = tipPeriodEnd.toLocaleString("en-US", { month: "long" });
    const tipMembers = personFilter
      ? membersForPerf.filter((m) =>
          filters.teamMemberId === "owner"
            ? m.isOwner
            : m.id === filters.teamMemberId
        )
      : membersForPerf;
    const byTeamMemberTips = tipMembers
      .map((m) => {
        const memberTips = tipRows
          .filter((a) =>
            m.isOwner
              ? a.assignedTeamMemberId == null
              : a.assignedTeamMemberId === m.id
          )
          .reduce((s, a) => s + tipOf(a), 0);
        return {
          teamMemberId: m.id,
          name: m.name,
          tips: Math.round(memberTips * 100) / 100,
          isOwner: m.isOwner,
        };
      })
      .sort((a, b) => b.tips - a.tips);
    const teamTips = {
      totalTips: Math.round(totalTips * 100) / 100,
      tippedBookings,
      eligibleBookings,
      tipRatePct,
      averageTip,
      periodLabel,
      byTeamMember: byTeamMemberTips,
    };

    // Occupancy: each team member + owner = station; occupied if pending/availed
    // appointment overlapping "now" (or any booking today if none current).
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(now);
    dayEnd.setHours(23, 59, 59, 999);

    const busiestDaysMap = new Map<string, number>();
    const busiestHoursMap = new Map<number, number>();
    for (const a of suiteWide) {
      const d = new Date(a.dateTime);
      const day = d.toLocaleDateString("en-US", { weekday: "short" });
      busiestDaysMap.set(day, (busiestDaysMap.get(day) || 0) + 1);
      busiestHoursMap.set(d.getHours(), (busiestHoursMap.get(d.getHours()) || 0) + 1);
    }
    const busiestDays = Array.from(busiestDaysMap.entries())
      .map(([day, bookings]) => ({ day, bookings }))
      .sort((a, b) => b.bookings - a.bookings);
    const busiestHours = Array.from(busiestHoursMap.entries())
      .map(([hour, bookings]) => ({ hour, bookings }))
      .sort((a, b) => b.bookings - a.bookings)
      .slice(0, 8);

    const byTeamMemberClients = membersForPerf.map((m) => {
      const ids = new Set(
        suiteWide
          .filter((a) =>
            m.isOwner
              ? a.assignedTeamMemberId == null
              : a.assignedTeamMemberId === m.id
          )
          .map((a) => a.userId)
      );
      return {
        teamMemberId: m.id,
        name: m.name,
        clientCount: ids.size,
      };
    });

    const historySource = [...scopedRows]
      .sort(
        (a, b) =>
          new Date(b.dateTime as any).getTime() -
          new Date(a.dateTime as any).getTime()
      )
      .slice(0, 40);

    const serviceIdsForNames = Array.from(
      new Set(
        [
          ...scopedRows.map((a) => a.serviceId),
          ...historySource.map((a) => a.serviceId),
        ].filter((id): id is string => Boolean(id))
      )
    );
    const historyClientIds = Array.from(
      new Set(
        historySource
          .map((a) => a.userId)
          .filter((id): id is string => Boolean(id))
      )
    );

    const upNextWhere: any = {
      marketplaceId,
      status: "pending",
      dateTime: { [Op.between]: [now, dayEnd] },
    };
    if (filters.teamMemberId === "owner") {
      upNextWhere.assignedTeamMemberId = null;
    } else if (filters.teamMemberId) {
      upNextWhere.assignedTeamMemberId = filters.teamMemberId;
    }
    if (filters.serviceId) {
      upNextWhere.serviceId = filters.serviceId;
    }

    const externalWhere: Record<string, unknown> = {
      marketplaceId,
      dateTime: {
        [Op.between]: [filters.dateRange.startDate, filters.dateRange.endDate],
      },
    };
    if (filters.bookingStatus === "completed") {
      // Web historically used `completed`; provider UI now also writes `availed`.
      externalWhere.status = { [Op.in]: ["completed", "availed"] };
    } else if (filters.bookingStatus === "cancelled") {
      externalWhere.status = "canceled";
    } else if (filters.bookingStatuses && filters.bookingStatuses.length > 0) {
      const mapped = filters.bookingStatuses
        .flatMap((s) => {
          if (s === "completed") return ["completed", "availed"];
          if (s === "cancelled") return ["canceled"];
          return [];
        })
        .filter(Boolean);
      if (mapped.length > 0) {
        externalWhere.status = { [Op.in]: mapped };
      }
    }

    // Retention already computed inside buildBasicAnalyticsFromRows — no 2nd COUNT.
    const [
      todayAppts,
      goalContext,
      serviceNameRows,
      historyUsers,
      upNextRows,
      externalRows,
    ] = await Promise.all([
      Appointment.findAll({
        where: {
          marketplaceId,
          dateTime: { [Op.between]: [dayStart, dayEnd] },
          status: { [Op.in]: ["pending", COMPLETED] },
        },
        attributes: ["assignedTeamMemberId", "status", "dateTime"],
      }),
      this.getRevenueGoalContext(marketplaceId),
      serviceIdsForNames.length > 0
        ? Service.findAll({
            where: { id: { [Op.in]: serviceIdsForNames } },
            attributes: ["id", "name"],
            raw: true,
          })
        : Promise.resolve([] as any[]),
      historyClientIds.length > 0
        ? User.findAll({
            where: { id: { [Op.in]: historyClientIds } },
            attributes: ["id", "name"],
            raw: true,
          })
        : Promise.resolve([] as any[]),
      Appointment.findAll({
        where: upNextWhere,
        include: [{ model: User, as: "user", attributes: ["id", "name"] }],
        order: [["dateTime", "ASC"]],
        limit: 8,
      }),
      ExternalAppointment.findAll({
        where: externalWhere as any,
        attributes: [
          "id",
          "assignedTeamMemberId",
          "clientNoPreference",
          "email",
          "price",
          "status",
          "servicesData",
        ],
      }),
    ]);

    const stations = membersForPerf.map((m) => {
      const occupied = todayAppts.some((a) =>
        m.isOwner
          ? a.assignedTeamMemberId == null
          : a.assignedTeamMemberId === m.id
      );
      return {
        teamMemberId: m.id,
        name: m.name,
        occupied,
      };
    });
    const occupiedStations = stations.filter((s) => s.occupied).length;

    // Suite total from team rows — no double counting
    const totalFromTeam = teamPerformance.reduce((s, t) => s + t.revenue, 0);

    const serviceNameMap = new Map(
      (serviceNameRows as any[]).map((s) => [s.id, s.name])
    );
    const historyUserMap = new Map(
      (historyUsers as any[]).map((u) => [u.id, u.name])
    );
    const bookingHistory = historySource.map((a: any) => ({
      appointmentId: a.id,
      clientId: a.userId,
      clientName: historyUserMap.get(a.userId) || null,
      serviceName: serviceNameMap.get(a.serviceId) || null,
      dateTime: a.dateTime?.toISOString?.() || String(a.dateTime),
      status: a.status,
      price: Number(a.price),
      teamMemberId: a.assignedTeamMemberId,
    }));

    // Match old getRevenueByService: completed when no/completed filter;
    // otherwise honour cancelled/no_show rows already in scopedRows.
    const revenueCompletedOnly =
      !filters.bookingStatus || filters.bookingStatus === "completed";
    const revenueAgg = new Map<
      string,
      { revenue: number; bookings: number; sumPrice: number }
    >();
    for (const a of scopedRows) {
      if (revenueCompletedOnly && a.status !== COMPLETED) continue;
      const sid = a.serviceId ? String(a.serviceId) : "";
      if (!sid) continue;
      const prev = revenueAgg.get(sid) || {
        revenue: 0,
        bookings: 0,
        sumPrice: 0,
      };
      const price = Number(a.price || 0);
      prev.revenue += price;
      prev.sumPrice += price;
      prev.bookings += 1;
      revenueAgg.set(sid, prev);
    }
    const revenueByServiceBase = Array.from(revenueAgg.entries()).map(
      ([serviceId, v]) => ({
        serviceId,
        serviceName: serviceNameMap.get(serviceId) || "Unknown Service",
        revenue: v.revenue,
        bookings: v.bookings,
        avgPrice: v.bookings > 0 ? v.sumPrice / v.bookings : 0,
      })
    );

    // Per-service × team-member revenue for Payments stacked bars (completed only).
    const completedForPayments = suiteWide.filter((a) => a.status === COMPLETED);
    const serviceMemberMap = new Map<
      string,
      Map<string, { teamMemberId: string | null; name: string; revenue: number }>
    >();
    for (const a of completedForPayments) {
      const sid = a.serviceId ? String(a.serviceId) : "";
      if (!sid) continue;
      if (filters.teamMemberId === "owner" && a.assignedTeamMemberId != null) {
        continue;
      }
      if (
        filters.teamMemberId &&
        filters.teamMemberId !== "owner" &&
        a.assignedTeamMemberId !== filters.teamMemberId
      ) {
        continue;
      }
      const memberKey = a.assignedTeamMemberId
        ? String(a.assignedTeamMemberId)
        : "owner";
      const memberMeta = membersForPerf.find((m) =>
        m.isOwner ? memberKey === "owner" : m.id === memberKey
      );
      if (!serviceMemberMap.has(sid)) {
        serviceMemberMap.set(sid, new Map());
      }
      const inner = serviceMemberMap.get(sid)!;
      const existing = inner.get(memberKey) || {
        teamMemberId: memberMeta?.isOwner ? null : memberMeta?.id || null,
        name: memberMeta?.name || "Team",
        revenue: 0,
      };
      existing.revenue += Number(a.price || 0);
      inner.set(memberKey, existing);
    }

    const revenueByService = revenueByServiceBase.map((s) => ({
      serviceId: s.serviceId,
      serviceName: s.serviceName,
      revenue: s.revenue,
      bookings: s.bookings,
      byTeamMember: Array.from(
        serviceMemberMap.get(String(s.serviceId))?.values() || []
      ).sort((a, b) => b.revenue - a.revenue),
    }));

    const stationIndex = new Map<string, number>();
    membersForPerf.forEach((m, idx) => {
      stationIndex.set(m.isOwner ? "owner" : String(m.id), idx + 1);
    });
    const nameByMember = new Map<string, string>();
    membersForPerf.forEach((m) => {
      nameByMember.set(m.isOwner ? "owner" : String(m.id), m.name);
    });

    const upNextServiceIds = Array.from(
      new Set(upNextRows.map((a) => a.serviceId).filter(Boolean))
    );
    const missingUpNextServiceIds = upNextServiceIds.filter(
      (id) => !serviceNameMap.has(id as string)
    );
    if (missingUpNextServiceIds.length > 0) {
      const extraServices = (await Service.findAll({
        where: { id: { [Op.in]: missingUpNextServiceIds } },
        attributes: ["id", "name"],
        raw: true,
      })) as any[];
      for (const s of extraServices) {
        serviceNameMap.set(s.id, s.name);
      }
    }
    const upNextToday = upNextRows.map((a: any) => {
      const memberKey = a.assignedTeamMemberId
        ? String(a.assignedTeamMemberId)
        : "owner";
      return {
        appointmentId: a.id,
        dateTime: a.dateTime?.toISOString?.() || String(a.dateTime),
        serviceName: serviceNameMap.get(a.serviceId) || null,
        clientName: a.user?.name || null,
        teamMemberId: a.assignedTeamMemberId || null,
        teamMemberName: nameByMember.get(memberKey) || "Team",
        stationNumber: stationIndex.get(memberKey) || 1,
      };
    });

    // Preferred-by-clients: app appointments + custom-link external bookings.
    type PrefRow = {
      assignedTeamMemberId: string | null;
      clientNoPreference: boolean;
      clientKey: string;
      price: number;
      completed: boolean;
    };

    const prefRows: PrefRow[] = suiteWide.map((a) => ({
      assignedTeamMemberId: a.assignedTeamMemberId
        ? String(a.assignedTeamMemberId)
        : null,
      clientNoPreference: a.clientNoPreference === true,
      clientKey: a.userId ? `u:${a.userId}` : `a:${a.id}`,
      price: Number(a.price || 0),
      completed: a.status === COMPLETED,
    }));

    for (const row of externalRows as any[]) {
      if (filters.serviceId) {
        const services = Array.isArray(row.servicesData) ? row.servicesData : [];
        const hasService = services.some(
          (s: any) => String(s?.serviceId || "") === String(filters.serviceId)
        );
        if (!hasService) continue;
      }
      prefRows.push({
        assignedTeamMemberId: row.assignedTeamMemberId
          ? String(row.assignedTeamMemberId)
          : null,
        clientNoPreference: row.clientNoPreference === true,
        clientKey: row.email
          ? `e:${String(row.email).toLowerCase()}`
          : `x:${row.id}`,
        price: Number(row.price || 0),
        completed:
          row.status === "completed" || row.status === "availed",
      });
    }

    const totalBookingsPref = prefRows.length;
    const suiteRevenueForPref = prefRows
      .filter((r) => r.completed)
      .reduce((s, r) => s + r.price, 0);

    const choseRows = prefRows.filter(
      (r) => !r.clientNoPreference && r.assignedTeamMemberId != null
    );
    const noPrefRows = prefRows.filter((r) => r.clientNoPreference === true);
    const earnedFromChosen = choseRows
      .filter((r) => r.completed)
      .reduce((s, r) => s + r.price, 0);

    const teamOnly = membersForPerf.filter((m) => !m.isOwner);
    const preferredMembers = teamOnly
      .map((m) => {
        const memberChosen = choseRows.filter(
          (r) => r.assignedTeamMemberId === m.id
        );
        const clients = new Set(memberChosen.map((r) => r.clientKey));
        const revenue = memberChosen
          .filter((r) => r.completed)
          .reduce((s, r) => s + r.price, 0);
        return {
          teamMemberId: m.id,
          name: m.name,
          profilePic: m.profilePic,
          isNoPreference: false,
          bookings: memberChosen.length,
          revenue,
          clientCount: clients.size,
        };
      })
      .filter((m) => m.bookings > 0)
      .sort((a, b) => b.clientCount - a.clientCount || b.revenue - a.revenue);

    if (noPrefRows.length > 0) {
      const noPrefClients = new Set(noPrefRows.map((r) => r.clientKey));
      const noPrefRevenue = noPrefRows
        .filter((r) => r.completed)
        .reduce((s, r) => s + r.price, 0);
      preferredMembers.push({
        teamMemberId: null,
        name: "No preference",
        profilePic: null,
        isNoPreference: true,
        bookings: noPrefRows.length,
        revenue: noPrefRevenue,
        clientCount: noPrefClients.size,
      });
    }

    const preferredByClients = {
      choseProviderBookings: choseRows.length,
      totalBookings: totalBookingsPref,
      choseProviderBookingPct:
        totalBookingsPref > 0
          ? Math.round((choseRows.length / totalBookingsPref) * 100)
          : 0,
      earnedFromChosen,
      totalSuiteRevenue: suiteRevenueForPref,
      earnedFromChosenPct:
        suiteRevenueForPref > 0
          ? Math.round((earnedFromChosen / suiteRevenueForPref) * 100)
          : 0,
      members: preferredMembers,
    };

    return {
      businessOverview: {
        upcomingAppointments,
        teamBookingActivity: basic.overview.totalBookings,
        completedBookings: basic.overview.completedBookings,
        totalSuiteRevenue: personFilter ? basic.overview.totalRevenue : totalFromTeam,
        monthlyRevenueGoal: marketplace?.monthlyRevenueGoal != null
          ? Number(marketplace.monthlyRevenueGoal)
          : null,
        splitRevenueGoalByMember: marketplace?.splitRevenueGoalByMember === true,
        revenueGoalProgressAlerts:
          marketplace?.revenueGoalProgressAlerts !== false,
        cancellations: basic.bookingsByStatus.canceled,
        noShows: basic.bookingsByStatus.noShow,
        rescheduled: basic.bookingsByStatus.postponed,
        goalContext,
      },
      teamPerformance,
      occupancy: {
        occupiedStations,
        availableStations: stations.length - occupiedStations,
        totalStations: stations.length,
        stations,
        busiestDays,
        busiestHours,
      },
      clients: {
        total: clientRetention.totalClients,
        newClients: clientRetention.newClients,
        returningClients: clientRetention.returningClients,
        retentionRate: clientRetention.retentionRate,
        loyaltyRate: clientRetention.retentionRate,
        byTeamMember: byTeamMemberClients,
        bookingHistory,
      },
      payments: {
        totalSuiteEarnings: personFilter
          ? basic.overview.totalRevenue
          : totalFromTeam,
        byTeamMember: teamPerformance.map((t) => ({
          teamMemberId: t.teamMemberId,
          name: t.name,
          revenue: t.revenue,
        })),
        revenueByService,
        tipsAndCommissionsEnabled: true,
      },
      teamTips,
      upNextToday,
      preferredByClients,
    };
  }

  /**
   * PRD: Selecting a team member opens bookings, services, earnings and ratings.
   * teamMemberId: UUID or "owner"
   */
  static async getTeamMemberDetail(
    marketplaceId: string,
    ownerUserId: string,
    teamMemberId: string,
    dateRange: AnalyticsDateRange
  ): Promise<{
    teamMemberId: string | null;
    name: string;
    jobTitle: string | null;
    profilePic: string | null;
    isOwner: boolean;
    stationNumber: number;
    suiteRank: number | null;
    bookings: number;
    completedBookings: number;
    earnings: number;
    clients: number;
    rating: number | null;
    earningsByWeek: Array<{ label: string; revenue: number; weekStart: string }>;
    services: Array<{
    serviceId: string;
    serviceName: string;
    bookings: number;
    revenue: number;
    }>;
    ratingDistribution: Record<1 | 2 | 3 | 4 | 5, number>;
    reviewCount: number;
    reviews: Array<{
      id: string;
      clientName: string;
      rating: number;
      comment: string | null;
      createdAt: string;
    }>;
    recentBookings: Array<{
      id: string;
      dateTime: string;
      status: string;
      price: number;
      clientName: string | null;
      serviceName: string | null;
    }>;
  }> {
    const isOwner = teamMemberId === "owner";
    const memberKey = isOwner ? "owner" : teamMemberId;

    let name = "Team member";
    let jobTitle: string | null = null;
    let profilePic: string | null = null;

    const teamMembers = await User.findAll({
      where: { teamOwnerId: ownerUserId, isTeamMember: true },
      attributes: ["id", "name", "jobTitle", "profilePic", "createdAt"],
      order: [["createdAt", "ASC"]],
    });

    const stationIndex = new Map<string, number>();
    stationIndex.set("owner", 1);
    teamMembers.forEach((m, i) => {
      stationIndex.set(String(m.id), i + 2);
    });

    if (isOwner) {
      const owner = await User.findByPk(ownerUserId, {
        attributes: ["name", "businessName", "jobTitle", "profilePic"],
      });
      name = owner?.businessName || owner?.name || "Owner";
      jobTitle = owner?.jobTitle || "Suite owner";
      profilePic = owner?.profilePic || null;
    } else {
      const member = teamMembers.find((m) => String(m.id) === teamMemberId);
      if (!member) {
        throw new Error("Team member not found");
      }
      name = member.name || "Team member";
      jobTitle = member.jobTitle || null;
      profilePic = member.profilePic || null;
    }

    const filters: AnalyticsFilters = {
      dateRange,
      teamMemberId: memberKey,
    };
    const basic = await this.getBasicAnalytics(marketplaceId, dateRange, {
      assignedTeamMemberId: memberKey,
    });
    const services = await this.getRevenueByService(marketplaceId, {
      ...filters,
      bookingStatus: "completed",
    });
    const rating = await this.getMemberRating(
      marketplaceId,
      isOwner ? null : teamMemberId
    );
    const recentBookings = await this.getMetricDrilldown(
      marketplaceId,
      filters,
      "bookings"
    );

    const earningsByWeek = this.bucketRevenueByWeek(
      basic.revenueOverTime,
      dateRange
    );

    // Suite rank by completed revenue in the same period (1 = top).
    const suiteWide = await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, {
        dateRange,
        bookingStatus: "completed",
      }) as any,
      attributes: ["assignedTeamMemberId", "price"],
      raw: true,
    });
    const revenueByKey = new Map<string, number>();
    revenueByKey.set("owner", 0);
    for (const m of teamMembers) {
      revenueByKey.set(String(m.id), 0);
    }
    for (const row of suiteWide as any[]) {
      const key = row.assignedTeamMemberId
        ? String(row.assignedTeamMemberId)
        : "owner";
      if (!revenueByKey.has(key)) continue;
      revenueByKey.set(
        key,
        (revenueByKey.get(key) || 0) + Number(row.price || 0)
      );
    }
    const ranked = Array.from(revenueByKey.entries()).sort(
      (a, b) => b[1] - a[1]
    );
    const suiteRankIndex = ranked.findIndex(([key]) => key === memberKey);
    const suiteRank =
      suiteRankIndex >= 0 && (revenueByKey.get(memberKey) || 0) > 0
        ? suiteRankIndex + 1
        : null;

    // Reviews / distribution are appointment-linked for this member (all-time),
    // matching getMemberRating — KPIs above stay period-scoped.
    const memberApptIds = (
      await Appointment.findAll({
      where: {
        marketplaceId,
          ...(isOwner
            ? { assignedTeamMemberId: null }
            : { assignedTeamMemberId: teamMemberId }),
        },
        attributes: ["id"],
      raw: true,
      })
    ).map((a: any) => a.id as string);

    const ratingDistribution: Record<1 | 2 | 3 | 4 | 5, number> = {
      1: 0,
      2: 0,
      3: 0,
      4: 0,
      5: 0,
    };
    let reviews: Array<{
      id: string;
      clientName: string;
      rating: number;
      comment: string | null;
      createdAt: string;
    }> = [];

    if (memberApptIds.length > 0) {
      const [reviewRows, distRows] = await Promise.all([
        Review.findAll({
      where: {
            appointmentId: { [Op.in]: memberApptIds },
            status: "approved",
            rating: { [Op.gte]: 1 },
          },
          include: [
            {
              model: User,
              as: "client",
              attributes: ["id", "name"],
            },
          ],
          order: [["createdAt", "DESC"]],
          limit: 20,
        }),
        Review.findAll({
          where: {
            appointmentId: { [Op.in]: memberApptIds },
            status: "approved",
            rating: { [Op.gte]: 1 },
          },
          attributes: [
            "rating",
            [Sequelize.fn("COUNT", Sequelize.col("id")), "cnt"],
          ],
          group: ["rating"],
      raw: true,
        }) as Promise<any[]>,
      ]);

      for (const row of distRows) {
        const stars = Math.round(Number(row.rating));
        if (stars >= 1 && stars <= 5) {
          ratingDistribution[stars as 1 | 2 | 3 | 4 | 5] = parseInt(
            row.cnt || "0",
            10
          );
        }
      }

      reviews = (reviewRows as any[]).map((r) => ({
        id: r.id,
        clientName: r.client?.name || "Client",
        rating: Number(r.rating),
        comment: r.comment || null,
        createdAt:
          r.createdAt?.toISOString?.() ||
          (r.createdAt ? String(r.createdAt) : ""),
    }));
  }

    const reviewCount =
      ratingDistribution[1] +
      ratingDistribution[2] +
      ratingDistribution[3] +
      ratingDistribution[4] +
      ratingDistribution[5];

    return {
      teamMemberId: isOwner ? null : teamMemberId,
      name,
      jobTitle,
      profilePic,
      isOwner,
      stationNumber: stationIndex.get(memberKey) || 1,
      suiteRank,
      bookings: basic.overview.totalBookings,
      completedBookings: basic.overview.completedBookings,
      earnings: basic.overview.totalRevenue,
      clients: basic.overview.totalClientCount,
      rating,
      earningsByWeek,
      services: services.map((s) => ({
        serviceId: s.serviceId,
        serviceName: s.serviceName,
        bookings: s.bookings,
        revenue: s.revenue,
      })),
      ratingDistribution,
      reviewCount,
      reviews,
      recentBookings: recentBookings.slice(0, 50).map((b) => ({
        id: b.id,
        dateTime: b.dateTime,
        status: b.status,
        price: b.price,
        clientName: b.clientName,
        serviceName: b.serviceName,
      })),
    };
  }

  /** Bucket daily revenue into Wk 1..N within the selected date range. */
  private static bucketRevenueByWeek(
    revenueOverTime: Array<{ date: string; revenue: number; bookings: number }>,
    dateRange: AnalyticsDateRange
  ): Array<{ label: string; revenue: number; weekStart: string }> {
    const start = new Date(dateRange.startDate);
    start.setHours(0, 0, 0, 0);
    const end = new Date(dateRange.endDate);
    end.setHours(23, 59, 59, 999);

    const mondayOf = (d: Date) => {
      const copy = new Date(d);
      copy.setHours(0, 0, 0, 0);
      const day = copy.getDay();
      const diff = day === 0 ? -6 : 1 - day;
      copy.setDate(copy.getDate() + diff);
      return copy;
    };

    let cursor = mondayOf(start);
    const bars: Array<{ label: string; revenue: number; weekStart: string }> =
      [];
    let index = 1;
    while (cursor <= end) {
      const weekEnd = new Date(cursor);
      weekEnd.setDate(weekEnd.getDate() + 6);
      weekEnd.setHours(23, 59, 59, 999);
      const revenue = revenueOverTime
        .filter((row) => {
          const d = new Date(row.date);
          return d >= cursor && d <= weekEnd;
        })
        .reduce((sum, row) => sum + Number(row.revenue || 0), 0);
      bars.push({
        label: `Wk ${index}`,
        revenue,
        weekStart: cursor.toISOString().slice(0, 10),
      });
      cursor = new Date(cursor);
      cursor.setDate(cursor.getDate() + 7);
      index += 1;
      if (index > 12) break;
    }
    return bars;
  }

  /** Drill-down: records behind a metric total (PRD detail state). */
  static async getMetricDrilldown(
    marketplaceId: string,
    filters: AnalyticsFilters,
    metric:
      | "bookings"
      | "completed"
      | "upcoming"
      | "cancelled"
      | "no_shows"
      | "clients"
      | "revenue"
  ): Promise<
    Array<{
      id: string;
      dateTime: string;
      status: string;
      price: number;
      clientName: string | null;
      serviceName: string | null;
      assignedTeamMemberId: string | null;
      stationNumber: number;
    }>
  > {
    let statusFilter: AnalyticsFilters["bookingStatus"] = filters.bookingStatus;
    if (metric === "completed" || metric === "revenue") statusFilter = "completed";
    if (metric === "cancelled") statusFilter = "cancelled";
    if (metric === "no_shows") statusFilter = "no_show";

    const where = buildAppointmentWhere(marketplaceId, {
      ...filters,
      bookingStatus: metric === "upcoming" ? null : statusFilter,
      bookingStatuses: metric === "upcoming" ? null : filters.bookingStatuses,
    }) as any;
    if (metric === "upcoming") {
      where.status = "pending";
    }

    const rows = await Appointment.findAll({
      where,
      include: [{ model: User, as: "user", attributes: ["id", "name"] }],
      order: [["dateTime", "DESC"]],
      limit: 100,
    });

    const serviceIds = Array.from(
      new Set(rows.map((a) => a.serviceId).filter(Boolean))
    );
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
      raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((s) => [s.id, s.name]));

    const marketplace = await Marketplace.findByPk(marketplaceId, {
      attributes: ["userId"],
    });
    const stationIndex = new Map<string, number>();
    if (marketplace?.userId) {
      const teamMembers = await User.findAll({
        where: { teamOwnerId: marketplace.userId, isTeamMember: true },
        attributes: ["id"],
        order: [["createdAt", "ASC"]],
      });
      stationIndex.set("owner", 1);
      teamMembers.forEach((m, i) => {
        stationIndex.set(String(m.id), i + 2);
      });
    }

    return rows.map((a: any) => {
      const memberKey = a.assignedTeamMemberId
        ? String(a.assignedTeamMemberId)
        : "owner";
    return {
        id: a.id,
        dateTime: a.dateTime?.toISOString?.() || String(a.dateTime),
        status: a.status,
        price: Number(a.price),
        clientName: a.user?.name || null,
        serviceName: serviceMap.get(a.serviceId) || null,
        assignedTeamMemberId: a.assignedTeamMemberId,
        stationNumber: stationIndex.get(memberKey) || 1,
      };
    });
  }

  static async updateMonthlyRevenueGoal(
    marketplaceId: string,
    ownerUserId: string,
    goal: number | null,
    options?: {
      splitRevenueGoalByMember?: boolean;
      revenueGoalProgressAlerts?: boolean;
    }
  ): Promise<{
    monthlyRevenueGoal: number | null;
    splitRevenueGoalByMember: boolean;
    revenueGoalProgressAlerts: boolean;
  }> {
    const marketplace = await Marketplace.findOne({
      where: { id: marketplaceId, userId: ownerUserId },
    });
    if (!marketplace) {
      throw new Error("Marketplace not found");
    }
    const patch: Record<string, unknown> = {
      monthlyRevenueGoal: goal == null ? null : Number(goal),
    };
    if (typeof options?.splitRevenueGoalByMember === "boolean") {
      patch.splitRevenueGoalByMember = options.splitRevenueGoalByMember;
    }
    if (typeof options?.revenueGoalProgressAlerts === "boolean") {
      patch.revenueGoalProgressAlerts = options.revenueGoalProgressAlerts;
    }
    await marketplace.update(patch);
    await marketplace.reload();
    return {
      monthlyRevenueGoal:
        marketplace.monthlyRevenueGoal != null
          ? Number(marketplace.monthlyRevenueGoal)
          : null,
      splitRevenueGoalByMember: marketplace.splitRevenueGoalByMember === true,
      revenueGoalProgressAlerts:
        marketplace.revenueGoalProgressAlerts !== false,
    };
  }

  /** Completed revenue helpers for the revenue-goal editor. */
  private static async getRevenueGoalContext(marketplaceId: string): Promise<{
    last3MonthsAverage: number;
    previousMonthRevenue: number;
    previousMonthLabel: string;
  }> {
    const now = new Date();
    const threeStart = new Date(now.getFullYear(), now.getMonth() - 3, 1);
    const prevEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    const prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const rows = (await Appointment.findAll({
      where: {
        marketplaceId,
        status: COMPLETED,
        dateTime: { [Op.between]: [threeStart, prevEnd] },
      },
      attributes: ["dateTime", "price"],
      raw: true,
    })) as Array<{ dateTime: Date | string; price: number }>;

    const byMonth = new Map<string, number>();
    for (const row of rows) {
      const when = new Date(row.dateTime);
      const key = `${when.getFullYear()}-${when.getMonth()}`;
      byMonth.set(key, (byMonth.get(key) || 0) + Number(row.price || 0));
    }

    const monthTotals: number[] = [];
    for (let i = 3; i >= 1; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      monthTotals.push(byMonth.get(key) || 0);
    }
    const last3MonthsAverage =
      monthTotals.reduce((sum, v) => sum + v, 0) / 3;

    const prevKey = `${prevStart.getFullYear()}-${prevStart.getMonth()}`;
    const previousMonthRevenue = byMonth.get(prevKey) || 0;
    const previousMonthLabel = prevStart.toLocaleString("en-US", {
      month: "long",
    });

    return {
      last3MonthsAverage: Math.round(last3MonthsAverage * 100) / 100,
      previousMonthRevenue: Math.round(previousMonthRevenue * 100) / 100,
      previousMonthLabel,
    };
  }

  // ─── private helpers ─────────────────────────────────────────────

  /** Tips for completed bookings in the loaded appointment rows. */
  private static buildTipsSummary(
    appointments: Array<{
      status?: string | null;
      tipAmount?: number | string | null;
    }>,
    periodEnd: Date
  ): ProviderTipsSummary {
    const tipOf = (a: { tipAmount?: number | string | null }) => {
      const n = Number(a.tipAmount);
      return Number.isFinite(n) && n > 0 ? n : 0;
    };
    const tipRows = appointments.filter((a) => a.status === COMPLETED);
    const tippedRows = tipRows.filter((a) => tipOf(a) > 0);
    const totalTips = tippedRows.reduce((s, a) => s + tipOf(a), 0);
    const tippedBookings = tippedRows.length;
    const eligibleBookings = tipRows.length;
    const tipRatePct =
      eligibleBookings > 0
        ? Math.round((tippedBookings / eligibleBookings) * 100)
        : 0;
    const averageTip =
      tippedBookings > 0
        ? Math.round((totalTips / tippedBookings) * 100) / 100
        : 0;
    const periodLabel = new Date(periodEnd).toLocaleString("en-US", {
      month: "long",
    });
    return {
      totalTips: Math.round(totalTips * 100) / 100,
      tippedBookings,
      eligibleBookings,
      tipRatePct,
      averageTip,
      periodLabel,
    };
  }

  private static async getClientBookingHistory(
    marketplaceId: string,
    filters: AnalyticsFilters,
    limit: number
  ): Promise<
    Array<{
      appointmentId: string;
      clientId: string;
      clientName: string | null;
      serviceName: string | null;
      dateTime: string;
      status: string;
      price: number;
      teamMemberId: string | null;
    }>
  > {
    const rows = await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, filters) as any,
      include: [{ model: User, as: "user", attributes: ["id", "name"] }],
      order: [["dateTime", "DESC"]],
      limit,
    });

    const serviceIds = Array.from(
      new Set(rows.map((a) => a.serviceId).filter(Boolean))
    );
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
            raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((s) => [s.id, s.name]));

    return rows.map((a: any) => ({
      appointmentId: a.id,
      clientId: a.userId,
      clientName: a.user?.name || null,
      serviceName: serviceMap.get(a.serviceId) || null,
      dateTime: a.dateTime?.toISOString?.() || String(a.dateTime),
      status: a.status,
      price: Number(a.price),
      teamMemberId: a.assignedTeamMemberId,
    }));
  }

  private static async getPayoutBankLast4(
    stripeAccountId: string
  ): Promise<string | null> {
    if (!stripe) return null;
    try {
      const external = await stripe.accounts.listExternalAccounts(
        stripeAccountId,
        { object: "bank_account", limit: 1 }
      );
      const bank = external.data[0] as { last4?: string } | undefined;
      return bank?.last4 ?? null;
    } catch (err) {
      console.error("Failed to read Stripe payout bank for analytics:", err);
      return null;
    }
  }

  private static async countCompletedAppointments(
    marketplaceId: string,
    range: AnalyticsDateRange,
    assignedTeamMemberId?: string
  ): Promise<number> {
    const where: any = {
      marketplaceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [range.startDate, range.endDate] },
    };
    if (assignedTeamMemberId) {
      where.assignedTeamMemberId = assignedTeamMemberId;
    }
    return Appointment.count({ where });
  }

  private static async sumCompletedRevenue(
    marketplaceId: string,
    range: AnalyticsDateRange,
    assignedTeamMemberId?: string
  ): Promise<number> {
    const where: any = {
      marketplaceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [range.startDate, range.endDate] },
    };
    if (assignedTeamMemberId) {
      where.assignedTeamMemberId = assignedTeamMemberId;
    }
    const row = (await Appointment.findOne({
      where,
      attributes: [[Sequelize.fn("SUM", Sequelize.col("price")), "revenue"]],
      raw: true,
    })) as any;
    return parseFloat(row?.revenue || "0");
  }

  /**
   * Average approved review rating for one team member (or owner when null).
   * Uses a JOIN — never loads all appointment IDs into memory.
   */
  private static async getMemberRating(
    marketplaceId: string,
    teamMemberId: string | null
  ): Promise<number | null> {
    const apptWhere: Record<string, unknown> = { marketplaceId };
    if (teamMemberId) {
      apptWhere.assignedTeamMemberId = teamMemberId;
    } else {
      apptWhere.assignedTeamMemberId = null;
    }

    const result = (await Review.findOne({
      attributes: [[Sequelize.fn("AVG", Sequelize.col("Review.rating")), "avg"]],
      where: { status: "approved" },
      include: [
        {
          model: Appointment,
          as: "appointment",
          attributes: [],
          required: true,
          where: apptWhere,
        },
      ],
      raw: true,
    })) as any;

    const avg = parseFloat(result?.avg || "");
    return Number.isFinite(avg) ? Math.round(avg * 10) / 10 : null;
  }

  /**
   * Batch ratings for every member in a marketplace (owner key = "owner").
   * Replaces N× getMemberRating calls on the suite dashboard critical path.
   */
  private static async getMemberRatingsByMarketplace(
    marketplaceId: string
  ): Promise<Map<string, number>> {
    const rows = (await Review.findAll({
      attributes: [
        [Sequelize.col("appointment.assignedTeamMemberId"), "teamMemberId"],
        [Sequelize.fn("AVG", Sequelize.col("Review.rating")), "avg"],
      ],
      where: { status: "approved" },
      include: [
        {
          model: Appointment,
          as: "appointment",
          attributes: [],
          required: true,
          where: { marketplaceId },
        },
      ],
      group: ["appointment.assignedTeamMemberId"],
      raw: true,
    })) as any[];

    const map = new Map<string, number>();
    for (const row of rows) {
      const avg = parseFloat(row?.avg || "");
      if (!Number.isFinite(avg)) continue;
      const key =
        row.teamMemberId == null || row.teamMemberId === ""
          ? "owner"
          : String(row.teamMemberId);
      map.set(key, Math.round(avg * 10) / 10);
    }
    return map;
  }

  private static async getRevenueOverTime(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    const where = {
      ...buildAppointmentWhere(marketplaceId, {
        ...filters,
        bookingStatus: "completed",
      }),
    };
    const appointments = (await Appointment.findAll({
      where: where as any,
        attributes: [
        [Sequelize.fn("DATE", Sequelize.col("dateTime")), "date"],
        [Sequelize.fn("SUM", Sequelize.col("price")), "revenue"],
        [Sequelize.fn("COUNT", Sequelize.col("id")), "bookings"],
        ],
      group: [Sequelize.fn("DATE", Sequelize.col("dateTime"))],
      order: [[Sequelize.fn("DATE", Sequelize.col("dateTime")), "ASC"]],
        raw: true,
    })) as any[];

    return appointments.map((apt) => ({
      date: apt.date,
      revenue: parseFloat(apt.revenue || "0"),
      bookings: parseInt(apt.bookings || "0", 10),
    }));
  }

  private static async buildRevenueByServiceFromRows(
    appointments: Array<{
      serviceId?: string | null;
      status?: string | null;
      price?: number | string | null;
    }>,
    options?: { completedOnly?: boolean }
  ) {
    const completedOnly = options?.completedOnly !== false;
    const agg = new Map<
      string,
      { revenue: number; bookings: number; sumPrice: number }
    >();
    for (const a of appointments) {
      if (completedOnly && a.status !== COMPLETED) continue;
      const sid = a.serviceId ? String(a.serviceId) : "";
      if (!sid) continue;
      const prev = agg.get(sid) || { revenue: 0, bookings: 0, sumPrice: 0 };
      const price = Number(a.price || 0);
      prev.revenue += price;
      prev.sumPrice += price;
      prev.bookings += 1;
      agg.set(sid, prev);
    }

    const serviceIds = Array.from(agg.keys());
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
            raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((s) => [s.id, s.name]));

    return Array.from(agg.entries()).map(([serviceId, v]) => ({
      serviceId,
      serviceName: serviceMap.get(serviceId) || "Unknown Service",
      revenue: v.revenue,
      bookings: v.bookings,
      avgPrice: v.bookings > 0 ? v.sumPrice / v.bookings : 0,
    }));
  }

  private static async buildRevenueByClientFromRows(
    appointments: Array<{
      userId?: string | null;
      status?: string | null;
      price?: number | string | null;
    }>
  ) {
    const agg = new Map<string, { revenue: number; bookings: number }>();
    for (const a of appointments) {
      if (a.status !== COMPLETED || !a.userId) continue;
      const prev = agg.get(a.userId) || { revenue: 0, bookings: 0 };
      prev.revenue += Number(a.price || 0);
      prev.bookings += 1;
      agg.set(a.userId, prev);
    }

    const top = Array.from(agg.entries())
      .map(([clientId, v]) => ({
        clientId,
        revenue: v.revenue,
        bookings: v.bookings,
      }))
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10);

    const userIds = top.map((r) => r.clientId);
    const users =
      userIds.length > 0
        ? ((await User.findAll({
            where: { id: { [Op.in]: userIds } },
            attributes: ["id", "name"],
            raw: true,
          })) as any[])
        : [];
    const userMap = new Map(users.map((u) => [u.id, u.name]));

    return top.map((r) => ({
      clientId: r.clientId,
      clientName: userMap.get(r.clientId) || "Unknown Client",
      revenue: r.revenue,
      bookings: r.bookings,
    }));
  }

  private static async getRevenueByService(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    const where = buildAppointmentWhere(marketplaceId, {
      ...filters,
      bookingStatus: filters.bookingStatus || "completed",
    });
    // Revenue by service always uses completed unless status filter is cancel/no-show
    if (!filters.bookingStatus || filters.bookingStatus === "completed") {
      Object.assign(where, { status: COMPLETED });
    }

    const results = (await Appointment.findAll({
      where: where as any,
      attributes: [
        "serviceId",
        [Sequelize.fn("SUM", Sequelize.col("price")), "revenue"],
        [Sequelize.fn("COUNT", Sequelize.col("id")), "bookings"],
        [Sequelize.fn("AVG", Sequelize.col("price")), "avgPrice"],
      ],
      group: ["serviceId"],
      raw: true,
    })) as any[];

    const serviceIds = results.map((r) => r.serviceId).filter(Boolean);
    const services =
      serviceIds.length > 0
        ? ((await Service.findAll({
            where: { id: { [Op.in]: serviceIds } },
            attributes: ["id", "name"],
            raw: true,
          })) as any[])
        : [];
    const serviceMap = new Map(services.map((s) => [s.id, s.name]));

    return results.map((r) => ({
      serviceId: r.serviceId,
      serviceName: serviceMap.get(r.serviceId) || "Unknown Service",
      revenue: parseFloat(r.revenue || "0"),
      bookings: parseInt(r.bookings || "0", 10),
      avgPrice: parseFloat(r.avgPrice || "0"),
    }));
  }

  private static async getRevenueByClient(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    const where = buildAppointmentWhere(marketplaceId, {
      ...filters,
      bookingStatus: "completed",
    });

    const results = (await Appointment.findAll({
      where: where as any,
      attributes: [
        "userId",
        [Sequelize.fn("SUM", Sequelize.col("price")), "revenue"],
        [Sequelize.fn("COUNT", Sequelize.col("id")), "bookings"],
      ],
      group: ["userId"],
      order: [[Sequelize.fn("SUM", Sequelize.col("price")), "DESC"]],
      limit: 10,
      raw: true,
    })) as any[];

    const userIds = results.map((r) => r.userId);
    const users =
      userIds.length > 0
        ? ((await User.findAll({
            where: { id: { [Op.in]: userIds } },
            attributes: ["id", "name"],
            raw: true,
          })) as any[])
        : [];
    const userMap = new Map(users.map((u) => [u.id, u.name]));

    return results.map((r) => ({
      clientId: r.userId,
      clientName: userMap.get(r.userId) || "Unknown Client",
      revenue: parseFloat(r.revenue || "0"),
      bookings: parseInt(r.bookings || "0", 10),
    }));
  }

  private static async getTopServices(
    marketplaceId: string,
    filters: AnalyticsFilters,
    limit: number
  ) {
    const rows = await this.getRevenueByService(marketplaceId, {
      ...filters,
      bookingStatus: "completed",
    });
    return this.getTopServicesFromRevenueRows(
      marketplaceId,
      filters,
      rows,
      limit
    );
  }

  /**
   * Enrich top services with returningRate using 1 lifetime query (not 2N).
   * Period client sets come from already-loaded appointment rows.
   */
  private static async getTopServicesFromAppointmentRows(
    marketplaceId: string,
    appointments: Array<{
      serviceId?: string | null;
      userId?: string | null;
      status?: string | null;
    }>,
    rows: Array<{
      serviceId: string;
      serviceName: string;
      revenue: number;
      bookings: number;
      avgPrice?: number;
    }>,
    limit: number
  ) {
    const top = [...rows].sort((a, b) => b.bookings - a.bookings).slice(0, limit);
    if (top.length === 0) return [];

    const topServiceIds = new Set(top.map((r) => r.serviceId).filter(Boolean));
    const clientsByService = new Map<string, Set<string>>();
    const allClientIds = new Set<string>();
    for (const row of appointments) {
      if (row.status !== COMPLETED || !row.serviceId || !row.userId) continue;
      if (!topServiceIds.has(row.serviceId)) continue;
      if (!clientsByService.has(row.serviceId)) {
        clientsByService.set(row.serviceId, new Set());
      }
      clientsByService.get(row.serviceId)!.add(row.userId);
      allClientIds.add(row.userId);
    }

    const lifetimeCounts =
      allClientIds.size > 0
        ? ((await Appointment.findAll({
            where: {
              marketplaceId,
              userId: { [Op.in]: Array.from(allClientIds) },
              status: COMPLETED,
            },
            attributes: [
              "userId",
              [Sequelize.fn("COUNT", Sequelize.col("id")), "cnt"],
            ],
            group: ["userId"],
            raw: true,
          })) as any[])
        : [];
    const lifetimeMap = new Map(
      lifetimeCounts.map((r) => [r.userId, parseInt(r.cnt || "0", 10)])
    );

    return top.map((row) => {
      const clients = clientsByService.get(row.serviceId) || new Set();
      let returning = 0;
      for (const clientId of clients) {
        if ((lifetimeMap.get(clientId) || 0) > 1) returning += 1;
      }
      const returningRate =
        clients.size > 0 ? (returning / clients.size) * 100 : 0;
      return { ...row, returningRate };
    });
  }

  /**
   * Enrich top services with returningRate using 2 queries total (not 2N).
   */
  private static async getTopServicesFromRevenueRows(
    marketplaceId: string,
    filters: AnalyticsFilters,
    rows: Array<{
      serviceId: string;
      serviceName: string;
      revenue: number;
      bookings: number;
      avgPrice?: number;
    }>,
    limit: number
  ) {
    if (rows.length === 0) return [];

    const serviceIds = rows.map((r) => r.serviceId).filter(Boolean);
    const periodRows =
      serviceIds.length > 0
        ? ((await Appointment.findAll({
            where: {
              marketplaceId,
              serviceId: { [Op.in]: serviceIds },
              status: COMPLETED,
              dateTime: {
                [Op.between]: [
                  filters.dateRange.startDate,
                  filters.dateRange.endDate,
                ],
              },
            },
            attributes: ["serviceId", "userId", "status"],
            raw: true,
          })) as any[])
        : [];

    return this.getTopServicesFromAppointmentRows(
      marketplaceId,
      periodRows,
      rows,
      limit
    );
  }

  static async getMonthlyTrend(
    marketplaceId: string,
    assignedTeamMemberId?: string,
    months = 6
  ): Promise<Array<{ month: string; revenue: number; bookings: number }>> {
    const today = new Date();
    const rangeStart = new Date(
      today.getFullYear(),
      today.getMonth() - (months - 1),
      1,
      0,
      0,
      0,
      0
    );
    const rangeEnd = new Date(
      today.getFullYear(),
      today.getMonth() + 1,
      0,
      23,
      59,
      59,
      999
    );

    const where: Record<string, unknown> = {
      marketplaceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [rangeStart, rangeEnd] },
    };
    if (assignedTeamMemberId === "owner") {
      where.assignedTeamMemberId = null;
    } else if (assignedTeamMemberId) {
      where.assignedTeamMemberId = assignedTeamMemberId;
    }

    // One range scan instead of 12 SUM/COUNT round-trips.
    const rows = (await Appointment.findAll({
      where: where as any,
      attributes: ["dateTime", "price"],
      raw: true,
    })) as Array<{ dateTime: Date | string; price: number | string }>;

    const buckets = new Map<string, { revenue: number; bookings: number }>();
    for (let offset = months - 1; offset >= 0; offset -= 1) {
      const start = new Date(
        today.getFullYear(),
        today.getMonth() - offset,
        1,
        0,
        0,
        0,
        0
      );
      const key = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-01`;
      buckets.set(key, { revenue: 0, bookings: 0 });
    }

    for (const row of rows) {
      const when = new Date(row.dateTime);
      if (Number.isNaN(when.getTime())) continue;
      const key = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, "0")}-01`;
      const bucket = buckets.get(key);
      if (!bucket) continue;
      bucket.revenue += Number(row.price || 0);
      bucket.bookings += 1;
    }

    return Array.from(buckets.entries()).map(([month, v]) => ({
      month,
      revenue: v.revenue,
      bookings: v.bookings,
    }));
  }

  static async getServiceInsight(
    marketplaceId: string,
    serviceId: string,
    dateRange: AnalyticsDateRange,
    assignedTeamMemberId?: string
  ) {
    const service = await Service.findByPk(serviceId, {
      attributes: ["id", "name", "price", "duration"],
    });
    if (!service) return null;

    const where: any = {
      marketplaceId,
      serviceId,
      status: COMPLETED,
      dateTime: { [Op.between]: [dateRange.startDate, dateRange.endDate] },
    };
    if (assignedTeamMemberId) where.assignedTeamMemberId = assignedTeamMemberId;

    const periodRows = (await Appointment.findAll({
      where,
      attributes: ["userId", "price", "dateTime"],
      raw: true,
    })) as any[];
    const revenue = periodRows.reduce((sum, row) => sum + Number(row.price || 0), 0);
    const bookings = periodRows.length;
    const clientIds = Array.from(new Set(periodRows.map((row) => row.userId).filter(Boolean)));

    const previous = previousPeriodRange(dateRange);
    const previousWhere = {
      ...where,
      dateTime: { [Op.between]: [previous.startDate, previous.endDate] },
    };
    const previousBookings = await Appointment.count({ where: previousWhere });

    let returningClients = 0;
    const oneTimeClientIds: string[] = [];
    if (clientIds.length > 0) {
      const counts = (await Appointment.findAll({
      where: {
        marketplaceId,
          userId: { [Op.in]: clientIds },
          status: COMPLETED,
        },
        attributes: ["userId", [Sequelize.fn("COUNT", Sequelize.col("id")), "cnt"]],
        group: ["userId"],
      raw: true,
      })) as any[];
      for (const row of counts) {
        const count = parseInt(row.cnt || "0", 10);
        if (count > 1) returningClients += 1;
        if (count === 1) oneTimeClientIds.push(row.userId);
      }
    }

    const totalRevenue = await this.sumCompletedRevenue(
      marketplaceId,
      dateRange,
      assignedTeamMemberId
    );

    const months = [];
    const end = dateRange.endDate;
    for (let index = 5; index >= 0; index -= 1) {
      const start = new Date(end.getFullYear(), end.getMonth() - index, 1, 0, 0, 0, 0);
      const monthEnd = new Date(end.getFullYear(), end.getMonth() - index + 1, 0, 23, 59, 59, 999);
      const monthWhere = {
        ...where,
        dateTime: { [Op.between]: [start, monthEnd] },
      };
      const count = await Appointment.count({ where: monthWhere });
      months.push({
        month: `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, "0")}-01`,
        bookings: count,
      });
    }

    return {
      serviceId: service.id,
      serviceName: service.name,
      price: Number(service.price) || 0,
      duration: service.duration,
      revenue,
      bookings,
      previousBookings,
      revenueShare: totalRevenue === 0 ? 0 : (revenue / totalRevenue) * 100,
      clientCount: clientIds.length,
      returningClients,
      returningRate: clientIds.length === 0 ? 0 : (returningClients / clientIds.length) * 100,
      oneTimeClientIds,
      months,
    };
  }

  /**
   * PRD: returning clients = more than one completed appointment.
   * new = clients in period with exactly one lifetime completed (or first period visit).
   */
  private static async getRetentionMetrics(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    const inPeriod = (await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, filters) as any,
      attributes: [[Sequelize.fn("DISTINCT", Sequelize.col("userId")), "userId"]],
      raw: true,
    })) as any[];

    return this.getRetentionMetricsFromClientIds(
      marketplaceId,
      inPeriod.map((c) => c.userId).filter(Boolean)
    );
  }

  private static async getRetentionMetricsFromClientIds(
    marketplaceId: string,
    clientIds: string[]
  ) {
    const totalClients = clientIds.length;
    if (totalClients === 0) {
      return {
        totalClients: 0,
        newClients: 0,
        returningClients: 0,
        retentionRate: 0,
      };
    }

    const completedCounts = (await Appointment.findAll({
      where: {
        marketplaceId,
        userId: { [Op.in]: clientIds },
        status: COMPLETED,
      },
      attributes: [
        "userId",
        [Sequelize.fn("COUNT", Sequelize.col("id")), "cnt"],
      ],
      group: ["userId"],
      raw: true,
    })) as any[];

    const returningClients = completedCounts.filter(
      (r) => parseInt(r.cnt || "0", 10) > 1
    ).length;
    const newClients = totalClients - returningClients;
    const retentionRate =
      totalClients > 0 ? (returningClients / totalClients) * 100 : 0;

    return {
      totalClients,
      newClients,
      returningClients,
      retentionRate,
    };
  }

  private static async getTrends(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    const currentBasic = await this.getBasicAnalytics(
      marketplaceId,
      filters.dateRange,
      {
        assignedTeamMemberId: filters.teamMemberId,
        serviceId: filters.serviceId || undefined,
        bookingStatus: filters.bookingStatus,
        bookingStatuses: filters.bookingStatuses,
      }
    );
    return this.getTrendsFromCurrent(marketplaceId, filters, currentBasic);
  }

  /** Reuse current-period basic stats — only the previous period needs a scan. */
  private static async getTrendsFromCurrent(
    marketplaceId: string,
    filters: AnalyticsFilters,
    currentBasic: BasicAnalytics
  ) {
    const prev = previousPeriodRange(filters.dateRange);
    const previousStats = await this.getPeriodStats(marketplaceId, {
      ...filters,
      dateRange: prev,
    });
    const currentStats = {
      revenue: currentBasic.overview.totalRevenue,
      bookings: currentBasic.overview.totalBookings,
      newClients: currentBasic.overview.newClients,
      repeatClients: currentBasic.overview.repeatClients,
      noShows: currentBasic.bookingsByStatus.noShow,
    };

    const pct = (cur: number, prevV: number) =>
      prevV > 0 ? ((cur - prevV) / prevV) * 100 : 0;

    const avgBookingValue =
      currentStats.bookings > 0
        ? currentStats.revenue / currentStats.bookings
        : 0;
    const previousAvg =
      previousStats.bookings > 0
        ? previousStats.revenue / previousStats.bookings
        : 0;

    return {
      revenueGrowth: pct(currentStats.revenue, previousStats.revenue),
      bookingGrowth: pct(currentStats.bookings, previousStats.bookings),
      avgBookingValue,
      avgBookingValueChange: pct(avgBookingValue, previousAvg),
      newClientsGrowth: pct(currentStats.newClients, previousStats.newClients),
      repeatClientsGrowth: pct(
        currentStats.repeatClients,
        previousStats.repeatClients
      ),
      noShowGrowth: pct(currentStats.noShows, previousStats.noShows),
    };
  }

  private static async getPeriodStats(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    // Lightweight — do not call full getBasicAnalytics (that was doubling work for trends).
    const appointments = (await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, filters) as any,
      attributes: ["userId", "status", "price"],
      raw: true,
    })) as any[];
    const basic = await this.buildBasicAnalyticsFromRows(
      marketplaceId,
      appointments
    );
    return {
      revenue: basic.overview.totalRevenue,
      bookings: basic.overview.totalBookings,
      newClients: basic.overview.newClients,
      repeatClients: basic.overview.repeatClients,
      noShows: basic.bookingsByStatus.noShow,
    };
  }

  private static async getClientGrowth(
    marketplaceId: string,
    filters: AnalyticsFilters
  ) {
    const appointments = (await Appointment.findAll({
      where: buildAppointmentWhere(marketplaceId, filters) as any,
      attributes: ["userId", "dateTime"],
      raw: true,
    })) as any[];
    return this.getClientGrowthFromRows(marketplaceId, appointments);
  }

  /** Build daily new/repeat growth from already-loaded rows + one MIN query. */
  private static async getClientGrowthFromRows(
    marketplaceId: string,
    appointments: Array<{
      userId?: string | null;
      dateTime?: Date | string | null;
    }>
  ) {
    const appointmentsByDate: Array<{ date: string; userId: string }> = [];
    const seenDayUser = new Set<string>();
    for (const apt of appointments) {
      if (!apt.userId || !apt.dateTime) continue;
      const when = new Date(apt.dateTime as any);
      if (Number.isNaN(when.getTime())) continue;
      const date = formatYmd(when);
      const key = `${date}:${apt.userId}`;
      if (seenDayUser.has(key)) continue;
      seenDayUser.add(key);
      appointmentsByDate.push({ date, userId: apt.userId });
    }
    appointmentsByDate.sort((a, b) => a.date.localeCompare(b.date));

    const userIds = Array.from(
      new Set(appointmentsByDate.map((a) => a.userId).filter(Boolean))
    );

    // One query replaces the previous per-row Appointment.count N+1 loop.
    const firstCompletedRows =
      userIds.length > 0
        ? ((await Appointment.findAll({
            where: {
              marketplaceId,
              userId: { [Op.in]: userIds },
              status: COMPLETED,
            },
            attributes: [
              "userId",
              [Sequelize.fn("MIN", Sequelize.col("dateTime")), "firstAt"],
            ],
            group: ["userId"],
            raw: true,
          })) as any[])
        : [];

    const firstCompletedAt = new Map<string, Date>();
    for (const row of firstCompletedRows) {
      if (!row.userId || !row.firstAt) continue;
      firstCompletedAt.set(row.userId, new Date(row.firstAt));
    }

    const dateMap = new Map<
      string,
      { newClients: Set<string>; repeatClients: Set<string> }
    >();

    for (const apt of appointmentsByDate) {
      const date = apt.date;
      if (!dateMap.has(date)) {
        dateMap.set(date, {
          newClients: new Set(),
          repeatClients: new Set(),
        });
      }
      const dayStart = new Date(date);
      const firstAt = firstCompletedAt.get(apt.userId);
      // Same rule as before: no completed appointment strictly before this date.
      const completedBefore =
        firstAt != null && !Number.isNaN(firstAt.getTime())
          ? firstAt.getTime() < dayStart.getTime()
          : false;
      const dateData = dateMap.get(date)!;
      if (!completedBefore) {
        dateData.newClients.add(apt.userId);
      } else {
        dateData.repeatClients.add(apt.userId);
      }
    }

    return Array.from(dateMap.entries()).map(([date, data]) => ({
      date,
      newClients: data.newClients.size,
      repeatClients: data.repeatClients.size,
    }));
  }
}

function startOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
}

function startOfMonday(d: Date): Date {
  const x = startOfDay(d);
  const weekday = x.getDay();
  const diff = weekday === 0 ? -6 : 1 - weekday;
  x.setDate(x.getDate() + diff);
  return x;
}

function formatYmd(d: Date): string {
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${month}-${day}`;
}
