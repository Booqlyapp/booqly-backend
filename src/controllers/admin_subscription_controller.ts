import { Request, Response } from "express";
import {
  ActivityFilter,
  AdminSubscriptionService,
  SubPeriodKey,
} from "../services/admin_subscription.service";

interface AuthRequest extends Request {
  user?: any;
  userId?: string;
}

const PERIODS = new Set<SubPeriodKey>([
  "this_month",
  "last_7_days",
  "last_30_days",
  "last_month",
  "this_year",
]);

const FILTERS = new Set<ActivityFilter>([
  "all",
  "new",
  "renewed",
  "upgraded",
  "downgraded",
  "trial",
  "canceled",
]);

function parsePeriod(value: unknown): SubPeriodKey {
  const key = String(value || "this_month") as SubPeriodKey;
  return PERIODS.has(key) ? key : "this_month";
}

function parseFilter(value: unknown): ActivityFilter {
  const key = String(value || "all") as ActivityFilter;
  return FILTERS.has(key) ? key : "all";
}

/**
 * GET /admin/subscriptions/summary?period=
 */
export const getSubscriptionSummary = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const data = await AdminSubscriptionService.getSummary(period);
    res.status(200).json({
      status: true,
      message: "Subscription summary retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error loading subscription summary:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load subscriptions right now. Please try again.",
    });
  }
};

/**
 * GET /admin/subscriptions?period=&filter=&page=&limit=
 */
export const listSubscriptionActivity = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const filter = parseFilter(req.query.filter);
    const page = parseInt(String(req.query.page || "1"), 10) || 1;
    const limit = parseInt(String(req.query.limit || "25"), 10) || 25;

    const data = await AdminSubscriptionService.listActivity({
      period,
      filter,
      page,
      limit,
    });

    res.status(200).json({
      status: true,
      message: "Subscription activity retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error listing subscription activity:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load subscriptions right now. Please try again.",
    });
  }
};
