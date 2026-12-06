import { Request, Response } from 'express';
import {
  AdminPaymentService,
  PaymentPeriodKey,
} from '../services/admin_payment.service';

interface AuthRequest extends Request {
  user?: any;
  userId?: string;
}

const PERIODS = new Set<PaymentPeriodKey>([
  'this_month',
  'last_7_days',
  'last_30_days',
  'last_month',
  'this_year',
]);

function parsePeriod(value: unknown): PaymentPeriodKey | undefined {
  if (value == null || value === '') return undefined;
  const key = String(value) as PaymentPeriodKey;
  return PERIODS.has(key) ? key : 'this_month';
}

const MSG = 'Unable to load payments right now. Please try again.';

export const getPaymentSummary = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const { startDate, endDate } = req.query;
    const data = await AdminPaymentService.getSummary(
      startDate as string | undefined,
      endDate as string | undefined,
      period
    );

    res.status(200).json({
      status: true,
      message: 'Payment summary retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error fetching payment summary:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

export const getCommissionByCategory = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const { startDate, endDate } = req.query;
    const data = await AdminPaymentService.getCommissionByCategory(
      startDate as string | undefined,
      endDate as string | undefined,
      period
    );

    res.status(200).json({
      status: true,
      message: 'Commission by category retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error fetching commission by category:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

export const getCommissionByPaymentMethod = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const { startDate, endDate } = req.query;
    const data = await AdminPaymentService.getCommissionByPaymentMethod(
      startDate as string | undefined,
      endDate as string | undefined,
      period
    );

    res.status(200).json({
      status: true,
      message: 'Commission by payment method retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error fetching commission by payment method:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

export const getTopPayingClients = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const { startDate, endDate, limit } = req.query;
    const data = await AdminPaymentService.getTopClients(
      startDate as string | undefined,
      endDate as string | undefined,
      limit ? parseInt(limit as string, 10) : 10,
      period
    );

    res.status(200).json({
      status: true,
      message: 'Top paying clients retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error fetching top paying clients:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

export const getStripeConnectStatusList = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { page, limit, search } = req.query;
    const data = await AdminPaymentService.getStripeConnectStatus(
      page ? parseInt(page as string, 10) : 1,
      limit ? parseInt(limit as string, 10) : 10,
      search as string | undefined
    );

    res.status(200).json({
      status: true,
      message: 'Stripe Connect status retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error fetching Stripe Connect status:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

export const getRecentPayouts = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const { page, limit } = req.query;
    const data = await AdminPaymentService.getRecentPayouts(
      page ? parseInt(page as string, 10) : 1,
      limit ? parseInt(limit as string, 10) : 25
    );

    res.status(200).json({
      status: true,
      message: 'Recent payouts retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error fetching recent payouts:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

/**
 * GET /admin/payments/failed
 */
export const listFailedAndRefunded = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const page = parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = parseInt(String(req.query.limit || '25'), 10) || 25;

    const data = await AdminPaymentService.listFailedAndRefunded({
      periodKey: period,
      startDate: req.query.startDate as string | undefined,
      endDate: req.query.endDate as string | undefined,
      page,
      limit,
    });

    res.status(200).json({
      status: true,
      message: 'Failed and refunded payments retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error listing failed payments:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};

/**
 * GET /admin/payments/problems
 */
export const listPaymentProblems = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const limit = parseInt(String(req.query.limit || '10'), 10) || 10;

    const data = await AdminPaymentService.listPaymentProblems({
      periodKey: period,
      startDate: req.query.startDate as string | undefined,
      endDate: req.query.endDate as string | undefined,
      limit,
    });

    res.status(200).json({
      status: true,
      message: 'Payment problems retrieved successfully',
      data,
    });
  } catch (error) {
    console.error('Error listing payment problems:', error);
    res.status(500).json({
      status: false,
      message: MSG,
    });
  }
};
