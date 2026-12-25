import type { Request, Response } from "express";
import { noContent, ok } from "../../../utils/http.js";
import {
    clearRefreshCookie,
    clientMeta,
    readRefreshCookie,
    sessionResponse,
} from "../session.http.js";
import { revokeByRefreshToken, rotateSession } from "../session.service.js";
import * as service from "./platform-auth.service.js";
import type { PlatformLoginInput } from "./platform-auth.validation.js";

/** HTTP layer for platform staff login. */

export const login = async (req: Request, res: Response) => {
    const { session, user } = await service.login(req.body as PlatformLoginInput, clientMeta(req));
    ok(res, { ...sessionResponse(res, "platform", session), user });
};

export const refresh = async (req: Request, res: Response) => {
    try {
        const session = await rotateSession(
            "platform",
            readRefreshCookie(req, "platform"),
            clientMeta(req),
        );
        ok(res, sessionResponse(res, "platform", session));
    } catch (e) {
        clearRefreshCookie(res, "platform");
        throw e;
    }
};

export const logout = async (req: Request, res: Response) => {
    await revokeByRefreshToken("platform", readRefreshCookie(req, "platform"));
    clearRefreshCookie(res, "platform");
    noContent(res);
};

export const me = async (req: Request, res: Response) => {
    ok(res, await service.getMe(req.auth!.id));
};
