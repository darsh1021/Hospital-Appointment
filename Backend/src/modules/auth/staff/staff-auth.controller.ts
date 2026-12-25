import type { Request, Response } from "express";
import { created, noContent, ok } from "../../../utils/http.js";
import {
    clearRefreshCookie,
    clientMeta,
    readRefreshCookie,
    sessionResponse,
} from "../session.http.js";
import { revokeByRefreshToken, rotateSession } from "../session.service.js";
import * as service from "./staff-auth.service.js";
import type {
    ChangePasswordInput,
    ForgotPasswordInput,
    LoginInput,
    ResetWithCodeInput,
    SignupInput,
} from "./staff-auth.validation.js";

/**
 * HTTP layer for staff auth: read the (already validated) request, call the service, send the
 * response. The refresh token goes into an httpOnly cookie, never into the JSON body.
 */

export const login = async (req: Request, res: Response) => {
    const { session, ...rest } = await service.login(req.body as LoginInput, clientMeta(req));
    ok(res, { ...sessionResponse(res, "staff", session), ...rest });
};

export const signup = async (req: Request, res: Response) => {
    const { session, ...rest } = await service.signupOwner(
        req.body as SignupInput,
        clientMeta(req),
    );
    created(res, { ...sessionResponse(res, "staff", session), ...rest });
};

export const refresh = async (req: Request, res: Response) => {
    try {
        const session = await rotateSession(
            "staff",
            readRefreshCookie(req, "staff"),
            clientMeta(req),
        );
        ok(res, sessionResponse(res, "staff", session));
    } catch (e) {
        clearRefreshCookie(res, "staff");
        throw e;
    }
};

export const logout = async (req: Request, res: Response) => {
    await revokeByRefreshToken("staff", readRefreshCookie(req, "staff"));
    clearRefreshCookie(res, "staff");
    noContent(res);
};

export const logoutAll = async (req: Request, res: Response) => {
    const endedSessions = await service.logoutOtherSessions(req.auth!.id, req.auth!.sessionId);
    ok(res, { endedSessions });
};

export const me = async (req: Request, res: Response) => {
    ok(res, await service.getMe(req.auth!.id));
};

export const changePassword = async (req: Request, res: Response) => {
    ok(
        res,
        await service.changePassword(
            req.auth!.id,
            req.auth!.sessionId,
            req.body as ChangePasswordInput,
        ),
    );
};

/** "Forgot password" (code by SMS). Built with the SMS sender, so tests can capture the code. */
export const createPasswordResetController = (
    service: ReturnType<typeof import("./password-reset.service.js").createPasswordResetService>,
) => ({
    forgot: async (req: Request, res: Response) => {
        res.setHeader("Cache-Control", "no-store");
        ok(
            res,
            await service.requestReset(
                (req.body as ForgotPasswordInput).identifier,
                req.ip ?? null,
            ),
        );
    },
    reset: async (req: Request, res: Response) => {
        ok(res, await service.resetPassword(req.body as ResetWithCodeInput, clientMeta(req)));
    },
});
