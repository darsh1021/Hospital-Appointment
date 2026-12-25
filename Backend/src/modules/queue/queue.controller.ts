import type { Request, Response } from "express";
import { ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./queue.service.js";
import type {
    NextInput,
    PauseInput,
    RecallInput,
    SessionParamsInput,
    SkipInput,
    TokenParamsInput,
    TrackParamsInput,
} from "./queue.validation.js";

/** HTTP layer for the live queue. Every action answers with the fresh queue. */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });
const sessionId = (req: Request) => (req.valid!.params as SessionParamsInput).sessionId;

export const view = async (req: Request, res: Response) => {
    ok(res, await service.getLiveQueue(req.clinicAccess!, sessionId(req)));
};

export const start = async (req: Request, res: Response) => {
    ok(res, await service.startSession(req.clinicAccess!, actor(req), sessionId(req)));
};

export const next = async (req: Request, res: Response) => {
    ok(
        res,
        await service.callNext(
            req.clinicAccess!,
            actor(req),
            sessionId(req),
            req.body as NextInput,
        ),
    );
};

export const complete = async (req: Request, res: Response) => {
    ok(
        res,
        await service.completeCurrent(
            req.clinicAccess!,
            actor(req),
            sessionId(req),
            req.body as NextInput,
        ),
    );
};

export const skip = async (req: Request, res: Response) => {
    ok(
        res,
        await service.skipCurrent(
            req.clinicAccess!,
            actor(req),
            sessionId(req),
            req.body as SkipInput,
        ),
    );
};

export const recall = async (req: Request, res: Response) => {
    ok(
        res,
        await service.recallToken(
            req.clinicAccess!,
            actor(req),
            sessionId(req),
            (req.body as RecallInput).tokenId,
        ),
    );
};

export const pause = async (req: Request, res: Response) => {
    ok(
        res,
        await service.pauseSession(
            req.clinicAccess!,
            actor(req),
            sessionId(req),
            req.body as PauseInput,
        ),
    );
};

export const resume = async (req: Request, res: Response) => {
    ok(res, await service.resumeSession(req.clinicAccess!, actor(req), sessionId(req)));
};

export const close = async (req: Request, res: Response) => {
    ok(res, await service.closeSession(req.clinicAccess!, actor(req), sessionId(req)));
};

export const patientLive = async (req: Request, res: Response) => {
    ok(
        res,
        await service.liveForPatient(req.auth!.id, (req.valid!.params as TokenParamsInput).tokenId),
    );
};

export const track = async (req: Request, res: Response) => {
    ok(res, await service.liveByCode((req.valid!.params as TrackParamsInput).code));
};
