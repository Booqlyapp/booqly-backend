import { Op, QueryTypes } from 'sequelize';
import Stripe from 'stripe';
import sequelize from '../config/database';
import { Appointment } from '../models/appointment_model';
import { ExternalAppointment } from '../models/external_appointment_model';
import { User } from '../models/user_model';
import { Marketplace } from '../models/marketplace_model';
import { StripeService } from './stripe.service';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
  apiVersion: '2023-10-16',
});

export interface DateRange {
  startDate: Date;
  endDate: Date;
  previousStartDate: Date;
  previousEndDate: Date;
}

const PAYMENT_METHOD_LABELS: Record<string, string> = {
  apple_pay: 'Apple Pay',
  google_pay: 'Google Pay',
  stripe_card: 'Card (Stripe)',
  paypal: 'PayPal',
  cash: 'Cash',
  other: 'Other',
};

export type PaymentPeriodKey =
  | 'this_month'
  | 'last_7_days'
  | 'last_30_days'
  | 'last_month'
  | 'this_year';

export class AdminPaymentService {
  static readonly COMMISSION_RATE = StripeService.PLATFORM_FEE_PERCENT;

  static resolvePeriod(periodKey: PaymentPeriodKey = 'this_month') {
    const now = new Date();
    const endDate = new Date(now);
    endDate.setHours(23, 59, 59, 999);

    let startDate = new Date(now);
    let label = 'This month';

    if (periodKey === 'last_7_days') {
      startDate.setDate(startDate.getDate() - 6);
      startDate.setHours(0, 0, 0, 0);
      label = 'Last 7 days';
    } else if (periodKey === 'last_30_days') {
      startDate.setDate(startDate.getDate() - 29);
      startDate.setHours(0, 0, 0, 0);
      label = 'Last 30 days';
    } else if (periodKey === 'last_month') {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      startDate.setHours(0, 0, 0, 0);
      endDate.setTime(
        new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999).getTime()
      );
      label = 'Last month';
    } else if (periodKey === 'this_year') {
      startDate = new Date(now.getFullYear(), 0, 1);
      startDate.setHours(0, 0, 0, 0);
      label = 'This year';
    } else {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
      startDate.setHours(0, 0, 0, 0);
      label = 'This month';
    }

    return { periodKey, label, startDate, endDate };
  }

  static parseDateRange(
    startDate?: string,
    endDate?: string,
    periodKey?: PaymentPeriodKey
  ): DateRange & { periodKey?: PaymentPeriodKey; label?: string } {
    if (periodKey) {
      const period = this.resolvePeriod(periodKey);
      const periodMs = period.endDate.getTime() - period.startDate.getTime();
      const previousEndDate = new Date(period.startDate.getTime() - 1);
      previousEndDate.setHours(23, 59, 59, 999);
      const previousStartDate = new Date(previousEndDate.getTime() - periodMs);
      previousStartDate.setHours(0, 0, 0, 0);
      return {
        startDate: period.startDate,
        endDate: period.endDate,
        previousStartDate,
        previousEndDate,
        periodKey: period.periodKey,
        label: period.label,
      };
    }

    const end = endDate ? new Date(endDate) : new Date();
    end.setHours(23, 59, 59, 999);

    const start = startDate ? new Date(startDate) : new Date(end);
    if (!startDate) {
      start.setDate(start.getDate() - 30);
    }
    start.setHours(0, 0, 0, 0);

    const periodMs = end.getTime() - start.getTime();
    const previousEndDate = new Date(start.getTime() - 1);
    previousEndDate.setHours(23, 59, 59, 999);
    const previousStartDate = new Date(previousEndDate.getTime() - periodMs);
    previousStartDate.setHours(0, 0, 0, 0);

    return { startDate: start, endDate: end, previousStartDate, previousEndDate };
  }

  static roundMoney(value: number): number {
    return Math.round(value * 100) / 100;
  }

  static calcPercentChange(current: number, previous: number): number {
    if (previous === 0) {
      return current > 0 ? 100 : 0;
    }
    // Use class name, not `this` — callers sometimes extract this as a bare function.
    return AdminPaymentService.roundMoney(((current - previous) / previous) * 100);
  }

  private static paidAmountSql(alias = 'a'): string {
    return `CASE
      WHEN ${alias}."paymentStatus" = 'partially_paid'
        THEN COALESCE(${alias}."depositAmount", ${alias}.price)
      ELSE ${alias}.price
    END`;
  }

  private static async getAppointmentPaymentStats(start: Date, end: Date) {
    const paidAmount = this.paidAmountSql('a');
    // Cash deposits are never charged the Booqly fee.
    const feeEligible = `a."paymentStatus" IN ('paid', 'partially_paid')
      AND COALESCE(a."paymentMethod", 'stripe_card') <> 'cash'`;

    const [row] = await sequelize.query<{
      grossPayments: string;
      cashGross: string;
      commission: string;
      successfulPayments: string;
      failedPayments: string;
      refundedAmount: string;
    }>(
      `SELECT
        COALESCE(SUM(CASE WHEN a."paymentStatus" IN ('paid', 'partially_paid') THEN (${paidAmount})::numeric ELSE 0 END), 0) AS "grossPayments",
        COALESCE(SUM(CASE WHEN a."paymentStatus" IN ('paid', 'partially_paid') AND a."paymentMethod" = 'cash' THEN (${paidAmount})::numeric ELSE 0 END), 0) AS "cashGross",
        COALESCE(SUM(CASE WHEN ${feeEligible} THEN (${paidAmount})::numeric * :commissionRate ELSE 0 END), 0) AS "commission",
        COALESCE(SUM(CASE WHEN a."paymentStatus" IN ('paid', 'partially_paid') THEN 1 ELSE 0 END), 0) AS "successfulPayments",
        COALESCE(SUM(CASE WHEN a."paymentStatus" = 'failed' THEN 1 ELSE 0 END), 0) AS "failedPayments",
        COALESCE(SUM(CASE WHEN a."paymentStatus" = 'refunded' THEN a.price::numeric ELSE 0 END), 0) AS "refundedAmount"
      FROM "Appointments" a
      WHERE a."deletedAt" IS NULL
        AND a."createdAt" BETWEEN :start AND :end`,
      {
        replacements: { start, end, commissionRate: this.COMMISSION_RATE },
        type: QueryTypes.SELECT,
      }
    );

    const externalGross = await ExternalAppointment.sum('depositAmount', {
      where: {
        depositPaid: true,
        depositPaidAt: { [Op.between]: [start, end] },
      },
    });

    const externalCount = await ExternalAppointment.count({
      where: {
        depositPaid: true,
        depositPaidAt: { [Op.between]: [start, end] },
      },
    });

    const grossPayments = parseFloat(row?.grossPayments || '0') + Number(externalGross || 0);
    const commission =
      parseFloat(row?.commission || '0') +
      Number(externalGross || 0) * this.COMMISSION_RATE;

    return {
      grossPayments,
      cashGross: parseFloat(row?.cashGross || '0'),
      commission,
      successfulPayments: parseInt(row?.successfulPayments || '0', 10) + externalCount,
      failedPayments: parseInt(row?.failedPayments || '0', 10),
      refundedAmount: parseFloat(row?.refundedAmount || '0'),
    };
  }

  /** Current-period booking gross + commission only (no previous-period compare). */
  static async getPeriodPaymentTotals(startDate: Date, endDate: Date) {
    const current = await this.getAppointmentPaymentStats(startDate, endDate);
    return {
      totalGrossPayments: this.roundMoney(current.grossPayments),
      totalCommission: this.roundMoney(current.commission),
      commissionRate: this.COMMISSION_RATE,
    };
  }

  static async getSummary(
    startDate?: string,
    endDate?: string,
    periodKey?: PaymentPeriodKey
  ) {
    const range = this.parseDateRange(startDate, endDate, periodKey);

    const [current, previous, stripeIssues, pendingPayoutsAmount] = await Promise.all([
      this.getAppointmentPaymentStats(range.startDate, range.endDate),
      this.getAppointmentPaymentStats(range.previousStartDate, range.previousEndDate),
      this.countStripeIssues(),
      this.getPendingPayoutsEstimate(),
    ]);

    return {
      period: range.periodKey
        ? {
            key: range.periodKey,
            label: range.label || 'This month',
            startDate: range.startDate.toISOString(),
            endDate: range.endDate.toISOString(),
          }
        : null,
      dateRange: {
        startDate: range.startDate.toISOString(),
        endDate: range.endDate.toISOString(),
      },
      totalGrossPayments: this.roundMoney(current.grossPayments),
      totalGrossPaymentsChange: this.calcPercentChange(current.grossPayments, previous.grossPayments),
      cashGross: this.roundMoney(current.cashGross),
      totalCommission: this.roundMoney(current.commission),
      totalCommissionChange: this.calcPercentChange(current.commission, previous.commission),
      commissionRate: this.COMMISSION_RATE,
      successfulPayments: current.successfulPayments,
      successfulPaymentsChange: this.calcPercentChange(
        current.successfulPayments,
        previous.successfulPayments
      ),
      failedPayments: current.failedPayments,
      failedPaymentsChange: this.calcPercentChange(current.failedPayments, previous.failedPayments),
      refundedAmount: this.roundMoney(current.refundedAmount),
      refundedAmountChange: this.calcPercentChange(current.refundedAmount, previous.refundedAmount),
      stripeIssues,
      pendingPayoutsAmount: this.roundMoney(pendingPayoutsAmount),
    };
  }

  static async getCommissionByCategory(
    startDate?: string,
    endDate?: string,
    periodKey?: PaymentPeriodKey
  ) {
    const range = this.parseDateRange(startDate, endDate, periodKey);
    const paidAmount = this.paidAmountSql('a');

    const rows = await sequelize.query<{
      category: string;
      commission: string;
    }>(
      `SELECT
        COALESCE(c.name, s.category, 'Other') AS category,
        COALESCE(SUM((${paidAmount})::numeric * :commissionRate), 0) AS commission
      FROM "Appointments" a
      JOIN "Services" s ON a."serviceId" = s.id
      LEFT JOIN "Categories" c ON s."categoryId" = c.id
      WHERE a."deletedAt" IS NULL
        AND a."paymentStatus" IN ('paid', 'partially_paid')
        AND COALESCE(a."paymentMethod", 'stripe_card') <> 'cash'
        AND a."createdAt" BETWEEN :start AND :end
      GROUP BY COALESCE(c.name, s.category, 'Other')
      ORDER BY commission DESC`,
      {
        replacements: {
          start: range.startDate,
          end: range.endDate,
          commissionRate: this.COMMISSION_RATE,
        },
        type: QueryTypes.SELECT,
      }
    );

    const breakdown = rows.map((row) => ({
      category: row.category,
      amount: this.roundMoney(parseFloat(row.commission)),
    }));

    const totalCommission = breakdown.reduce((sum, item) => sum + item.amount, 0);

    return {
      totalCommission: this.roundMoney(totalCommission),
      breakdown: breakdown.map((item) => ({
        category: item.category,
        amount: item.amount,
        percentage:
          totalCommission > 0
            ? this.roundMoney((item.amount / totalCommission) * 100)
            : 0,
      })),
    };
  }

  static async getCommissionByPaymentMethod(
    startDate?: string,
    endDate?: string,
    periodKey?: PaymentPeriodKey
  ) {
    const range = this.parseDateRange(startDate, endDate, periodKey);
    const paidAmount = this.paidAmountSql('a');

    const rows = await sequelize.query<{
      paymentMethod: string;
      gross: string;
      commission: string;
    }>(
      `SELECT
        COALESCE(a."paymentMethod", 'stripe_card') AS "paymentMethod",
        COALESCE(SUM((${paidAmount})::numeric), 0) AS gross,
        COALESCE(SUM(
          CASE
            WHEN COALESCE(a."paymentMethod", 'stripe_card') = 'cash' THEN 0
            ELSE (${paidAmount})::numeric * :commissionRate
          END
        ), 0) AS commission
      FROM "Appointments" a
      WHERE a."deletedAt" IS NULL
        AND a."paymentStatus" IN ('paid', 'partially_paid')
        AND a."createdAt" BETWEEN :start AND :end
      GROUP BY COALESCE(a."paymentMethod", 'stripe_card')
      ORDER BY gross DESC`,
      {
        replacements: {
          start: range.startDate,
          end: range.endDate,
          commissionRate: this.COMMISSION_RATE,
        },
        type: QueryTypes.SELECT,
      }
    );

    const breakdown = rows.map((row) => ({
      method: row.paymentMethod,
      label: PAYMENT_METHOD_LABELS[row.paymentMethod] || row.paymentMethod,
      gross: this.roundMoney(parseFloat(row.gross)),
      amount: this.roundMoney(parseFloat(row.commission)),
      isCash: row.paymentMethod === 'cash',
    }));

    const totalGross = breakdown.reduce((sum, item) => sum + item.gross, 0);
    const totalCommission = breakdown.reduce((sum, item) => sum + item.amount, 0);

    return {
      totalGross: this.roundMoney(totalGross),
      totalCommission: this.roundMoney(totalCommission),
      breakdown: breakdown.map((item) => ({
        method: item.method,
        label: item.label,
        gross: item.gross,
        amount: item.amount,
        isCash: item.isCash,
        percentage:
          totalGross > 0
            ? this.roundMoney((item.gross / totalGross) * 100)
            : 0,
      })),
    };
  }

  static async getTopClients(
    startDate?: string,
    endDate?: string,
    limit = 10,
    periodKey?: PaymentPeriodKey
  ) {
    const range = this.parseDateRange(startDate, endDate, periodKey);
    const paidAmount = this.paidAmountSql('a');

    const rows = await sequelize.query<{
      userId: string;
      name: string;
      profilePic: string | null;
      totalSpent: string;
      appointments: string;
    }>(
      `SELECT
        u.id AS "userId",
        u.name,
        u."profilePic",
        COALESCE(SUM((${paidAmount})::numeric), 0) AS "totalSpent",
        COUNT(a.id) AS appointments
      FROM "Appointments" a
      JOIN "Users" u ON a."userId" = u.id
      WHERE a."deletedAt" IS NULL
        AND u."deletedAt" IS NULL
        AND u.role = 'client'
        AND a."paymentStatus" IN ('paid', 'partially_paid')
        AND a."createdAt" BETWEEN :start AND :end
      GROUP BY u.id, u.name, u."profilePic"
      ORDER BY "totalSpent" DESC
      LIMIT :limit`,
      {
        replacements: {
          start: range.startDate,
          end: range.endDate,
          limit,
        },
        type: QueryTypes.SELECT,
      }
    );

    return {
      clients: rows.map((row) => ({
        id: row.userId,
        name: row.name,
        profilePic: row.profilePic,
        totalSpent: this.roundMoney(parseFloat(row.totalSpent)),
        appointments: parseInt(row.appointments, 10),
      })),
    };
  }

  private static async countStripeIssues(): Promise<number> {
    try {
      return await User.count({
        where: {
          role: { [Op.in]: ['solo', 'suite'] },
          [Op.or]: [
            { stripeConnectAccountId: null },
            { stripeConnectChargesEnabled: false },
            { stripeConnectPayoutsEnabled: false },
          ],
        },
      });
    } catch (error) {
      console.error('Admin payment stripe issues count failed:', error);
      return 0;
    }
  }

  /** DB-only pending payout estimate (avoids N Stripe calls on summary). */
  private static async getPendingPayoutsEstimate(): Promise<number> {
    try {
      const paidAmount = this.paidAmountSql('a');
      const [row] = await sequelize.query<{ pending: string }>(
        `SELECT COALESCE(SUM((${paidAmount})::numeric * (1 - :commissionRate)), 0) AS pending
         FROM "Appointments" a
         JOIN "Marketplaces" m ON a."marketplaceId" = m.id
         JOIN "Users" u ON m."userId" = u.id
         WHERE a."deletedAt" IS NULL
           AND a."paymentStatus" IN ('paid', 'partially_paid')
           AND COALESCE(a."paymentMethod", 'stripe_card') <> 'cash'
           AND u."stripeConnectAccountId" IS NOT NULL
           AND a."updatedAt" >= NOW() - INTERVAL '30 days'`,
        {
          replacements: { commissionRate: this.COMMISSION_RATE },
          type: QueryTypes.SELECT,
        }
      );
      return parseFloat(row?.pending || '0');
    } catch (error) {
      console.error('Admin payment pending payouts estimate failed:', error);
      return 0;
    }
  }

  static async listFailedAndRefunded(options: {
    startDate?: string;
    endDate?: string;
    periodKey?: PaymentPeriodKey;
    page?: number;
    limit?: number;
  }) {
    const range = this.parseDateRange(
      options.startDate,
      options.endDate,
      options.periodKey
    );
    const page = Math.max(1, options.page || 1);
    const limit = Math.min(100, Math.max(1, options.limit || 25));
    const offset = (page - 1) * limit;

    const countRows = await sequelize.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM "Appointments" a
       WHERE a."deletedAt" IS NULL
         AND a."paymentStatus" IN ('failed', 'refunded')
         AND a."createdAt" BETWEEN :start AND :end`,
      {
        replacements: { start: range.startDate, end: range.endDate },
        type: QueryTypes.SELECT,
      }
    );
    const totalItems = parseInt(countRows[0]?.count || '0', 10);

    const rows = await sequelize.query<{
      id: string;
      createdAt: Date;
      paymentStatus: string;
      paymentMethod: string | null;
      price: string;
      depositAmount: string | null;
      bookingStatus: string;
      clientName: string | null;
      providerName: string | null;
      providerBusiness: string | null;
      providerRole: string | null;
    }>(
      `SELECT
         a.id,
         a."createdAt",
         a."paymentStatus",
         a."paymentMethod",
         a.price::text AS price,
         a."depositAmount"::text AS "depositAmount",
         a.status AS "bookingStatus",
         cu.name AS "clientName",
         pu.name AS "providerName",
         pu."businessName" AS "providerBusiness",
         pu.role AS "providerRole"
       FROM "Appointments" a
       LEFT JOIN "Users" cu ON a."userId" = cu.id
       LEFT JOIN "Marketplaces" m ON a."marketplaceId" = m.id
       LEFT JOIN "Users" pu ON m."userId" = pu.id
       WHERE a."deletedAt" IS NULL
         AND a."paymentStatus" IN ('failed', 'refunded')
         AND a."createdAt" BETWEEN :start AND :end
       ORDER BY a."createdAt" DESC
       LIMIT :limit OFFSET :offset`,
      {
        replacements: {
          start: range.startDate,
          end: range.endDate,
          limit,
          offset,
        },
        type: QueryTypes.SELECT,
      }
    );

    const items = rows.map((row) => {
      const statusLabel =
        row.paymentStatus === 'refunded' ? 'Refunded' : 'Failed';
      const methodKey = row.paymentMethod || 'stripe_card';
      const amount =
        row.paymentStatus === 'refunded'
          ? parseFloat(row.price || '0')
          : parseFloat(row.depositAmount || row.price || '0');

      let reason = 'Payment failed';
      if (row.paymentStatus === 'refunded') {
        if (row.bookingStatus === 'canceled') {
          reason = 'Booking cancelled · refunded';
        } else if (row.bookingStatus === 'no_show') {
          reason = 'No-show · refunded';
        } else {
          reason = 'Refunded';
        }
      }

      const provider =
        (row.providerRole === 'suite' && row.providerBusiness) ||
        row.providerName ||
        row.providerBusiness ||
        'Unknown provider';

      return {
        id: row.id,
        when: row.createdAt,
        whenLabel: new Date(row.createdAt).toLocaleString('en-US', {
          month: 'short',
          day: 'numeric',
          hour: 'numeric',
          minute: '2-digit',
        }),
        client: row.clientName || 'Unknown',
        provider,
        method: PAYMENT_METHOD_LABELS[methodKey] || methodKey,
        reason,
        amount: this.roundMoney(amount),
        status: statusLabel,
        paymentStatus: row.paymentStatus,
      };
    });

    return {
      period: range.periodKey
        ? {
            key: range.periodKey,
            label: range.label || 'This month',
            startDate: range.startDate.toISOString(),
            endDate: range.endDate.toISOString(),
          }
        : null,
      items,
      pagination: {
        currentPage: page,
        totalPages: Math.max(1, Math.ceil(totalItems / limit)),
        totalItems,
        itemsPerPage: limit,
      },
    };
  }

  static async listPaymentProblems(options: {
    startDate?: string;
    endDate?: string;
    periodKey?: PaymentPeriodKey;
    limit?: number;
  }) {
    const range = this.parseDateRange(
      options.startDate,
      options.endDate,
      options.periodKey
    );
    const limit = Math.min(25, Math.max(1, options.limit || 10));

    const rows = await sequelize.query<{
      userId: string;
      name: string;
      failedCount: string;
      lastMethod: string | null;
      lastFailedAt: Date;
    }>(
      `SELECT
         u.id AS "userId",
         u.name,
         COUNT(*)::text AS "failedCount",
         (
           SELECT a2."paymentMethod"
           FROM "Appointments" a2
           WHERE a2."userId" = u.id
             AND a2."deletedAt" IS NULL
             AND a2."paymentStatus" = 'failed'
           ORDER BY a2."createdAt" DESC
           LIMIT 1
         ) AS "lastMethod",
         MAX(a."createdAt") AS "lastFailedAt"
       FROM "Appointments" a
       JOIN "Users" u ON a."userId" = u.id
       WHERE a."deletedAt" IS NULL
         AND u."deletedAt" IS NULL
         AND u.role = 'client'
         AND a."paymentStatus" = 'failed'
         AND a."createdAt" BETWEEN :start AND :end
       GROUP BY u.id, u.name
       HAVING COUNT(*) >= 1
       ORDER BY COUNT(*) DESC, MAX(a."createdAt") DESC
       LIMIT :limit`,
      {
        replacements: {
          start: range.startDate,
          end: range.endDate,
          limit,
        },
        type: QueryTypes.SELECT,
      }
    );

    return {
      clients: rows.map((row) => {
        const failedCount = parseInt(row.failedCount, 10) || 0;
        const method =
          PAYMENT_METHOD_LABELS[row.lastMethod || ''] ||
          row.lastMethod ||
          'card';
        return {
          id: row.userId,
          name: row.name,
          failedCount,
          what:
            failedCount === 1
              ? '1 failed payment'
              : `${failedCount} failed payments`,
          note: `${method} payment failed`,
          lastFailedAt: row.lastFailedAt,
        };
      }),
    };
  }

  static async getStripeConnectStatus(page = 1, limit = 10, search?: string) {
    const pageNum = page;
    const limitNum = Math.min(limit, 100);
    const offset = (pageNum - 1) * limitNum;

    const where: any = {
      role: { [Op.in]: ['solo', 'suite'] },
    };

    if (search) {
      const term = `%${search}%`;
      where[Op.or] = [
        { name: { [Op.iLike]: term } },
        { businessName: { [Op.iLike]: term } },
        { email: { [Op.iLike]: term } },
      ];
    }

    const { count, rows: providers } = await User.findAndCountAll({
      where,
      attributes: [
        'id',
        'name',
        'businessName',
        'profilePic',
        'email',
        'stripeConnectAccountId',
        'stripeConnectChargesEnabled',
        'stripeConnectPayoutsEnabled',
        'stripeConnectDetailsSubmitted',
        'updatedAt',
      ],
      order: [['updatedAt', 'DESC']],
      limit: limitNum,
      offset,
    });

    return {
      providers: providers.map((provider) => {
        const isConnected =
          !!provider.stripeConnectAccountId &&
          provider.stripeConnectChargesEnabled &&
          provider.stripeConnectPayoutsEnabled;

        const isPending =
          !!provider.stripeConnectAccountId &&
          !isConnected;

        let status: 'connected' | 'pending' | 'not_started';
        if (isConnected) {
          status = 'connected';
        } else if (isPending || provider.stripeConnectDetailsSubmitted) {
          status = 'pending';
        } else {
          status = 'not_started';
        }

        return {
          id: provider.id,
          name: provider.name || provider.businessName,
          profilePic: provider.profilePic,
          email: provider.email,
          status,
          chargesEnabled: provider.stripeConnectChargesEnabled,
          payoutsEnabled: provider.stripeConnectPayoutsEnabled,
          detailsSubmitted: provider.stripeConnectDetailsSubmitted,
          lastUpdated: provider.updatedAt,
        };
      }),
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(count / limitNum),
        totalItems: count,
        itemsPerPage: limitNum,
      },
    };
  }

  static async getRecentPayouts(page = 1, limit = 10) {
    const pageNum = page;
    const limitNum = Math.min(limit, 100);

    const providers = await User.findAll({
      where: {
        role: { [Op.in]: ['solo', 'suite'] },
      },
      attributes: [
        'id',
        'name',
        'businessName',
        'profilePic',
        'role',
        'isTeamMember',
        'stripeConnectAccountId',
        'stripeConnectChargesEnabled',
        'stripeConnectPayoutsEnabled',
        'stripeConnectDetailsSubmitted',
        'updatedAt',
      ],
    });

    const connected = providers.filter((p) => !!p.stripeConnectAccountId);

    if (providers.length === 0) {
      return {
        payouts: [],
        pagination: {
          currentPage: pageNum,
          totalPages: 0,
          totalItems: 0,
          itemsPerPage: limitNum,
        },
      };
    }

    const accountMap = new Map(
      connected.map((p) => [p.stripeConnectAccountId!, p])
    );

    const stripeLabelFor = (provider: User): string => {
      const connectedOk =
        !!provider.stripeConnectAccountId &&
        provider.stripeConnectChargesEnabled &&
        provider.stripeConnectPayoutsEnabled;
      if (connectedOk) return 'Connected';
      if (provider.stripeConnectAccountId) return 'Needs update';
      return 'Not connected';
    };

    const roleTypeFor = (provider: User): string => {
      if (provider.role === 'suite') {
        return provider.isTeamMember ? 'Team member' : 'Suite owner';
      }
      if (provider.role === 'solo') return 'Solo pro';
      return 'Provider';
    };

    const allPayouts: Array<{
      id: string;
      provider: {
        id: string;
        name: string | null;
        profilePic: string | null;
        type: string;
      };
      amount: number;
      status: 'paid' | 'pending' | 'on_hold';
      statusLabel: string;
      stripe: string;
      date: Date;
      whenLabel: string;
      currency: string;
    }> = [];

    await Promise.all(
      connected.map(async (provider) => {
        try {
          const payouts = await stripe.payouts.list(
            { limit: 10 },
            { stripeAccount: provider.stripeConnectAccountId! }
          );

          for (const payout of payouts.data) {
            const date = new Date(payout.created * 1000);
            const status: 'paid' | 'pending' =
              payout.status === 'paid' ? 'paid' : 'pending';
            allPayouts.push({
              id: payout.id,
              provider: {
                id: provider.id,
                name: provider.name || provider.businessName,
                profilePic: provider.profilePic,
                type: roleTypeFor(provider),
              },
              amount: this.roundMoney(payout.amount / 100),
              status,
              statusLabel: status === 'paid' ? 'Paid' : 'Pending',
              stripe: stripeLabelFor(provider),
              date,
              whenLabel: date.toLocaleDateString('en-US', {
                month: 'short',
                day: 'numeric',
              }),
              currency: payout.currency.toUpperCase(),
            });
          }
        } catch (error) {
          console.error(
            `Failed to fetch payouts for provider ${provider.id}:`,
            error
          );
        }
      })
    );

    // Fallback: derive pending provider earnings when Stripe returns no payouts
    if (allPayouts.length === 0 && accountMap.size > 0) {
      const derived = await this.getDerivedProviderPayouts(accountMap);
      allPayouts.push(...derived);
    }

    allPayouts.sort((a, b) => b.date.getTime() - a.date.getTime());

    const totalItems = allPayouts.length;
    const offset = (pageNum - 1) * limitNum;
    const payouts = allPayouts.slice(offset, offset + limitNum);

    return {
      payouts,
      pagination: {
        currentPage: pageNum,
        totalPages: Math.ceil(totalItems / limitNum),
        totalItems,
        itemsPerPage: limitNum,
      },
    };
  }

  /**
   * Fallback when Stripe payout history is unavailable: show recent provider
   * net earnings from paid appointments as pending payouts.
   */
  private static async getDerivedProviderPayouts(
    accountMap: Map<string, User>
  ) {
    const marketplaces = await Marketplace.findAll({
      where: { userId: { [Op.in]: [...accountMap.values()].map((p) => p.id) } },
      attributes: ['id', 'userId'],
    });

    const marketplaceToProvider = new Map(
      marketplaces.map((m) => [m.id, m.userId!])
    );

    const paidAppointments = await Appointment.findAll({
      where: {
        paymentStatus: { [Op.in]: ['paid', 'partially_paid'] },
        marketplaceId: { [Op.in]: marketplaces.map((m) => m.id) },
      },
      attributes: ['id', 'marketplaceId', 'price', 'depositAmount', 'paymentStatus', 'updatedAt'],
      order: [['updatedAt', 'DESC']],
      limit: 50,
    });

    const providerMap = new Map(
      [...accountMap.values()].map((p) => [p.id, p])
    );

    return paidAppointments.map((appt) => {
      const providerId = marketplaceToProvider.get(appt.marketplaceId);
      const provider = providerId ? providerMap.get(providerId) : undefined;
      const gross =
        appt.paymentStatus === 'partially_paid'
          ? Number(appt.depositAmount ?? appt.price)
          : Number(appt.price);
      const net = gross * (1 - this.COMMISSION_RATE);
      const date = appt.updatedAt;
      const role =
        provider?.role === 'suite'
          ? provider.isTeamMember
            ? 'Team member'
            : 'Suite owner'
          : provider?.role === 'solo'
            ? 'Solo pro'
            : 'Provider';
      const stripeConnected =
        !!provider?.stripeConnectAccountId &&
        provider.stripeConnectChargesEnabled &&
        provider.stripeConnectPayoutsEnabled;

      return {
        id: `derived_${appt.id}`,
        provider: {
          id: provider?.id || providerId || '',
          name: provider?.name || provider?.businessName || null,
          profilePic: provider?.profilePic || null,
          type: role,
        },
        amount: this.roundMoney(net),
        status: 'pending' as const,
        statusLabel: 'Pending',
        stripe: stripeConnected
          ? 'Connected'
          : provider?.stripeConnectAccountId
            ? 'Needs update'
            : 'Not connected',
        date,
        whenLabel: new Date(date).toLocaleDateString('en-US', {
          month: 'short',
          day: 'numeric',
        }),
        currency: 'USD',
      };
    });
  }

  /**
   * Resolve Stripe payment method type from a PaymentIntent for storage.
   */
  static async resolvePaymentMethod(
    paymentIntent: Stripe.PaymentIntent
  ): Promise<'apple_pay' | 'google_pay' | 'stripe_card' | 'paypal' | 'cash' | 'other'> {
    try {
      const expanded = await stripe.paymentIntents.retrieve(paymentIntent.id, {
        expand: ['payment_method'],
      });

      const pm = expanded.payment_method as Stripe.PaymentMethod | null;
      if (!pm) {
        return 'stripe_card';
      }

      if (pm.type === 'card') {
        const wallet = pm.card?.wallet?.type;
        if (wallet === 'apple_pay') {
          return 'apple_pay';
        }
        if (wallet === 'google_pay') {
          return 'google_pay';
        }
        return 'stripe_card';
      }

      if (pm.type === 'paypal') {
        return 'paypal';
      }

      return 'other';
    } catch {
      return 'stripe_card';
    }
  }
}
