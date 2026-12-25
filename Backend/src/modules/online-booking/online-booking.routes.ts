import { Router } from "express";
import { publicRateLimit, requirePatient, validate } from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./online-booking.controller.js";
import {
    AvailabilityQuery,
    CancelBody,
    MyTokensQuery,
    OnlineBookingBody,
    SlugParams,
    TokenParams,
} from "./online-booking.validation.js";

/**
 * The clinic's public page and booking.                  mounted at /api/public/clinics/:slug
 *   GET  /                         clinic details, doctors and their week, the booking form
 *   GET  /availability?date=       sessions on a date: OPEN / FULL / NOT_OPEN_YET / ENDED
 *   POST /bookings                 book a token (patient logged in with OTP)
 */
export const publicClinicRouter = Router({ mergeParams: true });

publicClinicRouter.use(publicRateLimit());
publicClinicRouter.get("/", validate({ params: SlugParams }), asyncHandler(controller.clinicPage));
publicClinicRouter.get(
    "/availability",
    validate({ params: SlugParams, query: AvailabilityQuery }),
    asyncHandler(controller.availability),
);
publicClinicRouter.post(
    "/bookings",
    requirePatient,
    validate({ params: SlugParams, body: OnlineBookingBody }),
    asyncHandler(controller.book),
);

/**
 * A patient's own tokens, at every clinic.               mounted at /api/patient/tokens
 *   GET  /?scope=upcoming|past|all
 *   GET  /:tokenId
 *   POST /:tokenId/cancel          { reason? }   (only before being called)
 */
export const patientTokensRouter = Router();

patientTokensRouter.use(requirePatient);
patientTokensRouter.get("/", validate({ query: MyTokensQuery }), asyncHandler(controller.myTokens));
patientTokensRouter.get(
    "/:tokenId",
    validate({ params: TokenParams }),
    asyncHandler(controller.myToken),
);
patientTokensRouter.post(
    "/:tokenId/cancel",
    validate({ params: TokenParams, body: CancelBody }),
    asyncHandler(controller.cancel),
);
