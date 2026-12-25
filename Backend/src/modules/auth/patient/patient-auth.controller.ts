import type { Request, Response } from "express";
import { noContent, ok } from "../../../utils/http.js";
import {
    clearRefreshCookie,
    clientMeta,
    readRefreshCookie,
    sessionResponse,
} from "../session.http.js";
import { revokeByRefreshToken, rotateSession } from "../session.service.js";
import type { PatientAuthService } from "./patient-auth.service.js";
import type { OtpRequestInput, OtpVerifyInput } from "./patient-auth.validation.js";

/** HTTP layer for patient OTP login. */
export const createPatientAuthController = (service: PatientAuthService) => ({
    requestOtp: async (req: Request, res: Response) => {
        ok(res, await service.requestOtp(req.body as OtpRequestInput, req.ip ?? null));
    },

    verifyOtp: async (req: Request, res: Response) => {
        const { session, account } = await service.verifyOtp(
            req.body as OtpVerifyInput,
            clientMeta(req),
        );
        ok(res, { ...sessionResponse(res, "patient", session), account });
    },

    refresh: async (req: Request, res: Response) => {
        try {
            const session = await rotateSession(
                "patient",
                readRefreshCookie(req, "patient"),
                clientMeta(req),
            );
            ok(res, sessionResponse(res, "patient", session));
        } catch (e) {
            clearRefreshCookie(res, "patient");
            throw e;
        }
    },

    logout: async (req: Request, res: Response) => {
        await revokeByRefreshToken("patient", readRefreshCookie(req, "patient"));
        clearRefreshCookie(res, "patient");
        noContent(res);
    },

    phoneLogin: async (req: Request, res: Response) => {
        const { session, account } = await service.phoneLogin(
            req.body as OtpRequestInput,
            clientMeta(req),
        );
        ok(res, { ...sessionResponse(res, "patient", session), account });
    },

    config: async (_req: Request, res: Response) => {
        ok(res, service.config());
    },

    me: async (req: Request, res: Response) => {
        ok(res, await service.getMe(req.auth!.id));
    },
});
