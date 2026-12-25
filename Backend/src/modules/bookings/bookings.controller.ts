import type { Request, Response } from "express";
import { created, ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./bookings.service.js";
import type {
    CheckInInput,
    DayBoardInput,
    DeskBookingInput,
    DeskCancelInput,
    ListTokensInput,
    RecordPaymentInput,
    TokenParamsInput,
} from "./bookings.validation.js";

/** HTTP layer for the reception desk. */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });
const tokenId = (req: Request) => (req.valid!.params as TokenParamsInput).tokenId;

export const book = async (req: Request, res: Response) => {
    created(
        res,
        await service.bookAtDesk(req.clinicAccess!, actor(req), req.body as DeskBookingInput),
    );
};

export const list = async (req: Request, res: Response) => {
    ok(res, await service.listTokens(req.clinicAccess!, req.valid!.query as ListTokensInput));
};

export const get = async (req: Request, res: Response) => {
    ok(res, await service.getToken(req.clinicAccess!, tokenId(req)));
};

export const cancel = async (req: Request, res: Response) => {
    ok(
        res,
        await service.cancelAtDesk(
            req.clinicAccess!,
            actor(req),
            tokenId(req),
            (req.body as DeskCancelInput).reason,
        ),
    );
};

export const recordPayment = async (req: Request, res: Response) => {
    created(
        res,
        await service.recordPayment(
            req.clinicAccess!,
            actor(req),
            tokenId(req),
            req.body as RecordPaymentInput,
        ),
    );
};

export const dayBoard = async (req: Request, res: Response) => {
    ok(res, await service.getDayBoard(req.clinicAccess!, req.valid!.query as DayBoardInput));
};

export const checkIn = async (req: Request, res: Response) => {
    ok(
        res,
        await service.checkIn(
            req.clinicAccess!,
            actor(req),
            tokenId(req),
            req.body as CheckInInput,
        ),
    );
};
