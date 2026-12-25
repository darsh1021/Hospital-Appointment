import type { ClinicAccess } from "../middleware/clinicAccess.js";
import type { AuthContext } from "../middleware/auth.js";
import type { OrganizationAccess } from "../middleware/organizationAccess.js";

/**
 * What the middleware adds to every request. Route handlers read these instead of
 * re-querying the database:
 *   req.id            request id (also sent back as X-Request-Id; put it in every log line)
 *   req.auth          who is calling (staff / patient / platform), set by requireStaff etc.
 *   req.clinicAccess  which clinic and with what roles, set by requireClinicAccess
 *   req.organizationAccess  which organization and the caller's org role (requireOrganizationAccess)
 *   req.valid         zod-validated body/query/params, set by validate()
 */
declare global {
    namespace Express {
        interface Request {
            id: string;
            auth?: AuthContext;
            clinicAccess?: ClinicAccess;
            organizationAccess?: OrganizationAccess;
            valid?: { body?: unknown; query?: unknown; params?: unknown };
        }
    }
}

export {};
