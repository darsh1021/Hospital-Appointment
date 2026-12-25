import { Router } from "express";
import {
    publicRateLimit,
    requireClinicAccess,
    requireClinicRole,
    requirePatient,
    requireStaff,
    validate,
} from "../../middleware/index.js";
import { asyncHandler } from "../../utils/http.js";
import * as controller from "./queue.controller.js";
import {
    NextBody,
    PauseBody,
    RecallBody,
    SessionParams,
    SkipBody,
    TokenParams,
    TrackParams,
} from "./queue.validation.js";

/**
 * Running the live queue.                 mounted at /api/clinics/:clinicId/queue/sessions/:sessionId
 * Doctors run their own sessions; receptionists and admins can run any session of the clinic.
 *
 *   GET  /            who is in, the line with ETAs, skipped and finished counts
 *   POST /start       open the session
 *   POST /next        finish the current patient and call the next checked-in one
 *   POST /complete    finish the current patient without calling anyone
 *   POST /skip        the called patient isn't here: push back, call the next
 *   POST /recall      { tokenId }  a skipped patient came back: front of the line
 *   POST /pause       { reason?, minutes? | until? }  lunch / break
 *   POST /resume
 *   POST /close       end of the shift (no-shows marked, statistics updated)
 *
 * Every action answers with the fresh queue (same shape as GET).
 */
export const queueRouter = Router({ mergeParams: true });

queueRouter.use(
    requireStaff,
    requireClinicAccess(),
    requireClinicRole("DOCTOR", "RECEPTIONIST", "ADMIN"),
);
const p = validate({ params: SessionParams });

queueRouter.get("/", p, asyncHandler(controller.view));
queueRouter.post("/start", p, asyncHandler(controller.start));
queueRouter.post(
    "/next",
    validate({ params: SessionParams, body: NextBody }),
    asyncHandler(controller.next),
);
queueRouter.post(
    "/complete",
    validate({ params: SessionParams, body: NextBody }),
    asyncHandler(controller.complete),
);
queueRouter.post(
    "/skip",
    validate({ params: SessionParams, body: SkipBody }),
    asyncHandler(controller.skip),
);
queueRouter.post(
    "/recall",
    validate({ params: SessionParams, body: RecallBody }),
    asyncHandler(controller.recall),
);
queueRouter.post(
    "/pause",
    validate({ params: SessionParams, body: PauseBody }),
    asyncHandler(controller.pause),
);
queueRouter.post("/resume", p, asyncHandler(controller.resume));
queueRouter.post("/close", p, asyncHandler(controller.close));

/**
 * A patient's live position.                                      mounted at /api/patient/tokens
 *   GET /:tokenId/live     "Now serving #12 · you are 3rd · about 11:40" (logged-in patient)
 */
export const patientLiveRouter = Router();
patientLiveRouter.get(
    "/:tokenId/live",
    requirePatient,
    validate({ params: TokenParams }),
    asyncHandler(controller.patientLive),
);

/**
 * The tracking link on the slip (no login).                      mounted at /api/public/track
 *   GET /:code     same as above, numbers only; only if the clinic's owner allows public tracking
 */
export const trackRouter = Router();
trackRouter.get(
    "/:code",
    publicRateLimit(),
    validate({ params: TrackParams }),
    asyncHandler(controller.track),
);
