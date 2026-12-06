import { Request, Response } from "express";
import {
  AdminBookingService,
  BookingFilterKey,
  BookingPeriodKey,
} from "../services/admin_booking.service";
import { AdminActivityService } from "../services/admin_activity.service";

interface AuthRequest extends Request {
  user?: any;
  userId?: string;
}

const PERIODS = new Set<BookingPeriodKey>([
  "this_month",
  "last_7_days",
  "last_30_days",
  "last_month",
  "this_year",
]);

const FILTERS = new Set<BookingFilterKey>([
  "all",
  "upcoming",
  "completed",
  "cancelled",
  "no_show",
  "issue",
]);

function parsePeriod(value: unknown): BookingPeriodKey {
  const key = String(value || "this_month") as BookingPeriodKey;
  return PERIODS.has(key) ? key : "this_month";
}

function parseFilter(value: unknown): BookingFilterKey {
  const key = String(value || "all") as BookingFilterKey;
  return FILTERS.has(key) ? key : "all";
}

/**
 * GET /admin/bookings/summary
 */
export const getBookingSummary = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const period = parsePeriod(req.query.period);
    const data = await AdminBookingService.getSummary(period);
    res.status(200).json({
      status: true,
      message: "Booking summary retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error loading booking summary:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load bookings right now. Please try again.",
    });
  }
};

/**
 * GET /admin/bookings
 */
export const listBookings = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const page = parseInt(String(req.query.page || "1"), 10) || 1;
    const limit = parseInt(String(req.query.limit || "25"), 10) || 25;
    const period = parsePeriod(req.query.period);
    const filter = parseFilter(req.query.filter);
    const search =
      typeof req.query.search === "string" ? req.query.search : undefined;

    const data = await AdminBookingService.list({
      page,
      limit,
      period,
      filter,
      search,
    });

    res.status(200).json({
      status: true,
      message: "Bookings retrieved successfully",
      data,
    });
  } catch (error) {
    console.error("Error listing bookings:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load bookings right now. Please try again.",
    });
  }
};

/**
 * GET /admin/bookings/:id
 */
export const getBookingById = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const booking = await AdminBookingService.getById(req.params.id);
    if (!booking) {
      res.status(404).json({
        status: false,
        message: "Booking not found",
      });
      return;
    }
    res.status(200).json({
      status: true,
      message: "Booking retrieved successfully",
      data: { booking },
    });
  } catch (error) {
    console.error("Error loading booking:", error);
    res.status(500).json({
      status: false,
      message: "Unable to load this booking right now. Please try again.",
    });
  }
};

/**
 * POST /admin/bookings/:id/cancel
 */
export const cancelBooking = async (
  req: AuthRequest,
  res: Response
): Promise<void> => {
  try {
    const booking = await AdminBookingService.cancelBooking(req.params.id);

    const actorId = req.userId || req.user?.id;
    if (actorId) {
      await AdminActivityService.record({
        actorId,
        type: "Account",
        what: `Cancelled booking ${req.params.id}`,
        on: `Booking ${req.params.id}`,
        targetType: "booking",
        targetId: req.params.id,
      });
    }

    res.status(200).json({
      status: true,
      message: "Booking cancelled successfully",
      data: { booking },
    });
  } catch (error: any) {
    const statusCode = error?.statusCode || 500;
    if (statusCode === 404 || statusCode === 400) {
      res.status(statusCode).json({
        status: false,
        message:
          statusCode === 404
            ? "Booking not found"
            : "This booking cannot be cancelled.",
      });
      return;
    }
    console.error("Error cancelling booking:", error);
    res.status(500).json({
      status: false,
      message: "Unable to cancel this booking right now. Please try again.",
    });
  }
};
