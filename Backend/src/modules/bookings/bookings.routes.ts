import { Router } from "express";
import {
    requireClinicAccess,
    requireClinicRole,
    requireStaff,
    validate,
} from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./bookings.controller.js";
import {
    CheckInBody,
    DayBoardQuery,
    DeskBookingBody,
    DeskCancelBody,
    ListTokensQuery,
    RecordPaymentBody,
    TokenParams,
} from "./bookings.validation.js";

/**
 * Reception desk tokens.                                  mounted at /api/clinics/:clinicId/tokens
 * Reading: any staff of the clinic (doctors see the list too). Booking / cancelling / payments:
 * receptionist or admin.
 *
 *   GET  /?date=&doctorId=&sessionId=&status=   the day's tokens in queue order
 *   GET  /:tokenId                              one token
 *   POST /                                      book a walk-in / phone booking (+ payment)
 *   POST /:tokenId/check-in                     patient reached the clinic (+ payment)
 *   POST /:tokenId/cancel                       { reason }
 *   POST /:tokenId/payments                     record cash / UPI / card received
 */
export const tokensRouter = Router({ mergeParams: true });

tokensRouter.use(requireStaff, requireClinicAccess());
const desk = requireClinicRole("RECEPTIONIST", "ADMIN");

tokensRouter.get("/", validate({ query: ListTokensQuery }), asyncHandler(controller.list));
tokensRouter.get("/:tokenId", validate({ params: TokenParams }), asyncHandler(controller.get));
tokensRouter.post("/", desk, validate({ body: DeskBookingBody }), asyncHandler(controller.book));
tokensRouter.post(
    "/:tokenId/check-in",
    desk,
    validate({ params: TokenParams, body: CheckInBody }),
    asyncHandler(controller.checkIn),
);
tokensRouter.post(
    "/:tokenId/cancel",
    desk,
    validate({ params: TokenParams, body: DeskCancelBody }),
    asyncHandler(controller.cancel),
);
tokensRouter.post(
    "/:tokenId/payments",
    desk,
    validate({ params: TokenParams, body: RecordPaymentBody }),
    asyncHandler(controller.recordPayment),
);

/**
 * The day board.                                        mounted at /api/clinics/:clinicId/sessions
 *   GET  /?date=&doctorId=     every doctor's sessions: tokens booked, cap, remaining, phase
 */
export const sessionsRouter = Router({ mergeParams: true });

sessionsRouter.use(requireStaff, requireClinicAccess());
sessionsRouter.get("/", validate({ query: DayBoardQuery }), asyncHandler(controller.dayBoard));
