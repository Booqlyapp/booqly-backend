import { Op, QueryTypes } from "sequelize";
import sequelize from "../config/database";
import { Subscription } from "../models/subscription_model";
import { User } from "../models/user_model";
import { AdminPaymentService } from "./admin_payment.service";
import {
  IAP_PLAN_PRICES,
  monthlyRecurringAmount,
  resolveBillingInterval,
} from "./iap_product_map";

export type SubPeriodKey =
  | "this_month"
  | "last_7_days"
  | "last_30_days"
  | "last_month"
  | "this_year";

export type ActivityFilter =
  | "all"
  | "new"
  | "renewed"
  | "upgraded"
  | "downgraded"
  | "trial"
  | "canceled";

const STORE_FEE_RATE = 0.15;

const REAL_PAID_SQL = `
  COALESCE(s.metadata->>'storeEnvironment', '') = 'production'
  AND COALESCE(s.metadata->>'storePurchaseId', '') <> ''
  AND COALESCE(s.metadata->>'introductoryTrial', 'false') NOT IN ('true', 't', '1')
`;

const PLAN_LABELS: Record<string, string> = {
  client_premium: "Full access",
  client_referral: "Referral plan",
  client_free: "Free",
  solo_basic: "Basic",
  solo_pro: "Pro",
  solo_premium: "Premium",
  suite_starter: "Starter Suite",
  suite_growing: "Growing Suite",
  suite_pro: "Pro Suite",
  suite_elite: "Elite Suite",
};

const PLAN_RANK: Record<string, number> = {
  client_free: 0,
  client_referral: 1,
  client_premium: 2,
  solo_basic: 1,
  solo_pro: 2,
  solo_premium: 3,
  suite_starter: 1,
  suite_growing: 2,
  suite_pro: 3,
  suite_elite: 4,
};

const CLIENT_PAID = ["client_premium"];
const SOLO_PAID = ["solo_basic", "solo_pro", "solo_premium"];
const SUITE_PAID = [
  "suite_starter",
  "suite_growing",
  "suite_pro",
  "suite_elite",
];

function toInt(value: string | null | undefined): number {
  const n = parseInt(value || "0", 10);
  return Number.isFinite(n) ? n : 0;
}

function roleTypeLabel(role?: string | null, isTeamMember?: boolean): string {
  if (role === "client") return "Client";
  if (role === "solo") return "Solo pro";
  if (role === "suite") return isTeamMember ? "Team member" : "Suite owner";
  return "User";
}

function storeVia(meta: Record<string, unknown> | null | undefined): string {
  const store = String(meta?.store || "").toLowerCase();
  if (store === "ios") return "App Store";
  if (store === "android") return "Google Play";
  if (meta?.storeProductId) return "Store";
  return "—";
}

function isRealPaidMeta(meta: Record<string, unknown> | null | undefined): boolean {
  if (!meta) return false;
  if (String(meta.storeEnvironment || "") !== "production") return false;
  if (!String(meta.storePurchaseId || "").trim()) return false;
  const trial = meta.introductoryTrial;
  if (trial === true || trial === "true" || trial === "t" || trial === "1") {
    return false;
  }
  return true;
}

export class AdminSubscriptionService {
  static resolvePeriod(periodKey: SubPeriodKey = "this_month") {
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
      endDate.setTime(
        new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999).getTime()
      );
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

    return { periodKey, label, startDate, endDate };
  }

  static async getSummary(periodKey: SubPeriodKey = "this_month") {
    const period = this.resolvePeriod(periodKey);

    const [
      planCounts,
      channelRows,
      canceledInPeriod,
      referralCount,
      trialConversion,
      periodRevenueRows,
    ] = await Promise.all([
      this.queryActivePlanCounts(),
      this.queryBillingChannels(),
      Subscription.count({
        where: {
          status: "canceled",
          updatedAt: {
            [Op.between]: [period.startDate, period.endDate],
          },
        },
      }),
      Subscription.count({
        where: {
          planType: "client_referral",
          status: { [Op.in]: ["active", "trialing"] },
        },
      }),
      this.queryTrialConversion(),
      this.queryPeriodPaidCreates(period.startDate, period.endDate),
    ]);

    let activePaid = 0;
    let onTrial = 0;
    let mrrGross = 0;

    const countByPlan: Record<string, number> = {};
    for (const row of planCounts) {
      const n = toInt(row.count);
      if (row.status === "trialing") {
        onTrial += n;
        continue;
      }
      const paid =
        row.isRealPaid === true ||
        row.isRealPaid === "t" ||
        row.isRealPaid === "true";
      if (!paid) continue;
      if (!IAP_PLAN_PRICES[row.planType]) continue;
      activePaid += n;
      countByPlan[row.planType] = (countByPlan[row.planType] || 0) + n;
      const interval: "month" | "year" =
        row.billingInterval === "year" ? "year" : "month";
      mrrGross += n * monthlyRecurringAmount(row.planType, interval);
    }

    // Period "new paid" revenue (same definition as Overview)
    let periodGross = 0;
    for (const row of periodRevenueRows) {
      const prices = IAP_PLAN_PRICES[row.planType];
      if (!prices) continue;
      const unit =
        row.billingInterval === "year" ? prices.yearly : prices.monthly;
      periodGross += unit * toInt(row.count);
    }

    const revenueGross = AdminPaymentService.roundMoney(periodGross);
    const revenueNet = AdminPaymentService.roundMoney(
      revenueGross * (1 - STORE_FEE_RATE)
    );
    const mrr = AdminPaymentService.roundMoney(mrrGross);

    const buildGroup = (
      title: string,
      planTypes: string[],
      includeReferral = false
    ) => {
      const plans: Array<{
        planType: string;
        name: string;
        priceMonthly: number;
        users: number;
        revenue: number;
        isFree: boolean;
      }> = [];

      for (const planType of planTypes) {
        const users = countByPlan[planType] || 0;
        const price = IAP_PLAN_PRICES[planType]?.monthly || 0;
        plans.push({
          planType,
          name: PLAN_LABELS[planType] || planType,
          priceMonthly: price,
          users,
          revenue: AdminPaymentService.roundMoney(price * users),
          isFree: false,
        });
      }

      if (includeReferral) {
        plans.push({
          planType: "client_referral",
          name: PLAN_LABELS.client_referral,
          priceMonthly: 0,
          users: referralCount,
          revenue: 0,
          isFree: true,
        });
      }

      const paidCount = plans
        .filter((p) => !p.isFree)
        .reduce((s, p) => s + p.users, 0);
      const totalMonthly = AdminPaymentService.roundMoney(
        plans.reduce((s, p) => s + p.revenue, 0)
      );

      return {
        key: title.toLowerCase().replace(/\s+/g, "_"),
        title,
        paidCount,
        totalMonthly,
        plans,
      };
    };

    const planGroups = [
      buildGroup("Clients", CLIENT_PAID, true),
      buildGroup("Solo pros", SOLO_PAID),
      buildGroup("Suite owners", SUITE_PAID),
    ];

    const channelRevenueTotal = channelRows.reduce((s, r) => {
      const prices = IAP_PLAN_PRICES[r.planType];
      if (!prices) return s;
      const unit =
        r.billingInterval === "year" ? prices.yearly / 12 : prices.monthly;
      return s + unit * toInt(r.count);
    }, 0);

    const channelMap: Record<string, { count: number; amount: number }> = {
      ios: { count: 0, amount: 0 },
      android: { count: 0, amount: 0 },
      other: { count: 0, amount: 0 },
    };
    for (const row of channelRows) {
      const key =
        row.store === "ios" || row.store === "android" ? row.store : "other";
      const prices = IAP_PLAN_PRICES[row.planType];
      const unit = prices
        ? row.billingInterval === "year"
          ? prices.yearly / 12
          : prices.monthly
        : 0;
      const amount = unit * toInt(row.count);
      channelMap[key].count += toInt(row.count);
      channelMap[key].amount += amount;
    }

    const billingChannels = (
      [
        ["ios", "App Store"],
        ["android", "Google Play"],
        ["other", "Other"],
      ] as const
    )
      .map(([key, label]) => {
        const amount = AdminPaymentService.roundMoney(channelMap[key].amount);
        const percent =
          channelRevenueTotal > 0
            ? Math.round((channelMap[key].amount / channelRevenueTotal) * 100)
            : 0;
        return {
          channel: key,
          label,
          count: channelMap[key].count,
          percent,
          amount,
        };
      })
      .filter((c) => c.count > 0 || c.amount > 0);

    return {
      period: {
        key: period.periodKey,
        label: period.label,
        startDate: period.startDate.toISOString(),
        endDate: period.endDate.toISOString(),
      },
      kpis: {
        revenueGross,
        revenueNet,
        storeFeeRate: STORE_FEE_RATE,
        mrr,
        activePaid,
        onTrial,
        canceledInPeriod,
      },
      trialConversion,
      billingChannels,
      referral: {
        clientsOnPlan: referralCount,
        // Retention / upgrade funnel not stored as events — do not invent.
        activeAt90DaysPercent: null as number | null,
        upgradedToFullAccessYtd: null as number | null,
      },
      planGroups,
    };
  }

  static async listActivity(options: {
    period?: SubPeriodKey;
    filter?: ActivityFilter;
    page?: number;
    limit?: number;
  }) {
    const period = this.resolvePeriod(options.period || "this_month");
    const filter = options.filter || "all";
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 25));

    const rows = await Subscription.findAll({
      where: {
        [Op.or]: [
          {
            createdAt: {
              [Op.between]: [period.startDate, period.endDate],
            },
          },
          {
            updatedAt: {
              [Op.between]: [period.startDate, period.endDate],
            },
          },
        ],
      },
      include: [
        {
          model: User,
          as: "user",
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
      order: [["updatedAt", "DESC"]],
      limit: 500,
    });

    const items = rows
      .map((sub) => this.serializeActivity(sub))
      .filter((item) => {
        if (!item) return false;
        if (filter === "all") return true;
        return item.actionKey === filter;
      });

    const totalItems = items.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;

    return {
      period: {
        key: period.periodKey,
        label: period.label,
        startDate: period.startDate.toISOString(),
        endDate: period.endDate.toISOString(),
      },
      filter,
      items: items.slice(start, start + limit),
      pagination: {
        currentPage: safePage,
        totalPages,
        totalItems,
        itemsPerPage: limit,
      },
    };
  }

  private static serializeActivity(sub: Subscription) {
    const meta = (sub.metadata || {}) as Record<string, unknown>;
    const user = (sub as any).user as User | undefined;
    const previous = meta.previousPlanType
      ? String(meta.previousPlanType)
      : null;
    const intro =
      meta.introductoryTrial === true ||
      meta.introductoryTrial === "true" ||
      sub.status === "trialing";

    let actionKey: ActivityFilter = "new";
    let action = "New";
    let planLabel = PLAN_LABELS[sub.planType] || sub.planType;

    if (sub.status === "canceled" || sub.cancelAtPeriodEnd) {
      actionKey = "canceled";
      action = "Canceled";
      if (sub.currentPeriodEnd) {
        const end = new Date(sub.currentPeriodEnd).toLocaleDateString("en-US", {
          month: "short",
          day: "numeric",
        });
        planLabel = `${planLabel} · ends ${end}`;
      }
    } else if (intro) {
      actionKey = "trial";
      action = "Trial";
      if (sub.trialEnd || sub.currentPeriodEnd) {
        const end = new Date(
          (sub.trialEnd || sub.currentPeriodEnd) as Date
        ).toLocaleDateString("en-US", { month: "short", day: "numeric" });
        planLabel = `${planLabel} · ends ${end}`;
      }
    } else if (previous && previous !== sub.planType) {
      const prevRank = PLAN_RANK[previous] ?? 0;
      const nextRank = PLAN_RANK[sub.planType] ?? 0;
      if (nextRank > prevRank) {
        actionKey = "upgraded";
        action = "Upgraded";
      } else {
        actionKey = "downgraded";
        action = "Downgraded";
      }
      planLabel = `${PLAN_LABELS[previous] || previous} → ${
        PLAN_LABELS[sub.planType] || sub.planType
      }`;
    } else {
      const createdMs = new Date(sub.createdAt).getTime();
      const updatedMs = new Date(sub.updatedAt).getTime();
      // Same-day create ≈ new; later updates ≈ renewed
      if (updatedMs - createdMs > 24 * 60 * 60 * 1000) {
        actionKey = "renewed";
        action = "Renewed";
      } else {
        actionKey = "new";
        action = "New";
      }
    }

    const interval = resolveBillingInterval(meta);
    const prices = IAP_PLAN_PRICES[sub.planType];
    let amount: number | null = null;
    if (
      actionKey !== "canceled" &&
      actionKey !== "trial" &&
      prices &&
      isRealPaidMeta(meta)
    ) {
      amount =
        interval === "year" ? prices.yearly : prices.monthly;
    } else if (actionKey === "trial") {
      amount = 0;
    }

    const name =
      (user?.role === "suite" && !user.isTeamMember && user.businessName) ||
      user?.name ||
      user?.email ||
      "Unknown";

    const whenDate = sub.updatedAt || sub.createdAt;

    return {
      id: sub.id,
      userId: sub.userId,
      when: whenDate,
      whenLabel: new Date(whenDate).toLocaleString("en-US", {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      }),
      name,
      type: roleTypeLabel(user?.role, user?.isTeamMember),
      action,
      actionKey,
      plan: planLabel,
      planType: sub.planType,
      via: storeVia(meta),
      amount,
      amountLabel:
        amount == null
          ? "—"
          : amount === 0
            ? "$0.00"
            : `$${amount.toFixed(2)}`,
      status: sub.status,
    };
  }

  private static async queryActivePlanCounts() {
    try {
      return await sequelize.query<{
        planType: string;
        status: string;
        billingInterval: string;
        count: string;
        isRealPaid: boolean | string;
      }>(
        `SELECT
           s."planType" AS "planType",
           s.status,
           CASE
             WHEN COALESCE(s.metadata->>'billingInterval', '') IN ('year', 'yearly')
               OR COALESCE(s.metadata->>'storeProductId', '') ILIKE '%yearly%'
             THEN 'year'
             ELSE 'month'
           END AS "billingInterval",
           COUNT(*)::text AS count,
           (${REAL_PAID_SQL}) AS "isRealPaid"
         FROM "Subscriptions" s
         WHERE s.status IN ('active', 'past_due', 'trialing')
         GROUP BY s."planType", s.status, 3, (${REAL_PAID_SQL})`,
        { type: QueryTypes.SELECT }
      );
    } catch (error) {
      console.error("Admin subscription plan counts failed:", error);
      return [];
    }
  }

  private static async queryBillingChannels() {
    try {
      return await sequelize.query<{
        store: string;
        planType: string;
        billingInterval: string;
        count: string;
      }>(
        `SELECT
           COALESCE(NULLIF(s.metadata->>'store', ''), 'other') AS store,
           s."planType" AS "planType",
           CASE
             WHEN COALESCE(s.metadata->>'billingInterval', '') IN ('year', 'yearly')
               OR COALESCE(s.metadata->>'storeProductId', '') ILIKE '%yearly%'
             THEN 'year'
             ELSE 'month'
           END AS "billingInterval",
           COUNT(*)::text AS count
         FROM "Subscriptions" s
         WHERE s.status IN ('active', 'past_due')
           AND (${REAL_PAID_SQL})
         GROUP BY 1, s."planType", 3`,
        { type: QueryTypes.SELECT }
      );
    } catch (error) {
      console.error("Admin subscription billing channels failed:", error);
      return [];
    }
  }

  private static async queryPeriodPaidCreates(start: Date, end: Date) {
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
          replacements: {
            start,
            end,
            plans: Object.keys(IAP_PLAN_PRICES),
          },
          type: QueryTypes.SELECT,
        }
      );
    } catch (error) {
      console.error("Admin subscription period revenue failed:", error);
      return [];
    }
  }

  /**
   * Of trials whose trialEnd fell in the last 90 days, share that are now
   * active (non-trialing) on a paid plan. Split by plan family.
   */
  private static async queryTrialConversion() {
    const windowDays = 90;
    const since = new Date();
    since.setDate(since.getDate() - windowDays);

    try {
      const rows = await sequelize.query<{
        family: string;
        total: string;
        converted: string;
      }>(
        `SELECT
           CASE
             WHEN s."planType" LIKE 'solo_%' THEN 'solo'
             WHEN s."planType" LIKE 'suite_%' THEN 'suite'
             WHEN s."planType" LIKE 'client_%' THEN 'client'
             ELSE 'other'
           END AS family,
           COUNT(*)::text AS total,
           COUNT(*) FILTER (
             WHERE s.status IN ('active', 'past_due')
               AND COALESCE(s.metadata->>'introductoryTrial', 'false')
                   NOT IN ('true', 't', '1')
           )::text AS converted
         FROM "Subscriptions" s
         WHERE s."trialEnd" IS NOT NULL
           AND s."trialEnd" BETWEEN :since AND NOW()
         GROUP BY 1`,
        {
          replacements: { since },
          type: QueryTypes.SELECT,
        }
      );

      const pick = (family: string) => {
        const row = rows.find((r) => r.family === family);
        const total = toInt(row?.total);
        const converted = toInt(row?.converted);
        if (!total) return null;
        return Math.round((converted / total) * 100);
      };

      const onTrialNow = await Subscription.count({
        where: { status: "trialing" },
      });

      return {
        windowDays,
        onTrialNow,
        soloPercent: pick("solo"),
        suitePercent: pick("suite"),
        clientPercent: pick("client"),
      };
    } catch (error) {
      console.error("Admin subscription trial conversion failed:", error);
      return {
        windowDays,
        onTrialNow: 0,
        soloPercent: null,
        suitePercent: null,
        clientPercent: null,
      };
    }
  }
}
