import { z } from "zod";
import { MAX_PASSWORD_LENGTH } from "../../../utils/crypto.js";

/** Request bodies for /api/platform/auth/*. */

export const PlatformLoginBody = z.object({
    email: z.string().trim().toLowerCase().email("Enter a valid email").max(254),
    password: z.string().min(1, "Enter your password").max(MAX_PASSWORD_LENGTH),
});
export type PlatformLoginInput = z.infer<typeof PlatformLoginBody>;
