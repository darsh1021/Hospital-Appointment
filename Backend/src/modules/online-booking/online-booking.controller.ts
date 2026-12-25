import type { Request, Response } from "express";
import { created, ok } from "../../utils/http.js";
import { clientMeta } from "../auth/session.http.js";
import * as service from "./online-booking.service.js";
import type {
    AvailabilityInput,
    CancelInput,
    MyTokensInput,
    OnlineBookingInput,
    SlugParamsInput,
    TokenParamsInput,
} from "./online-booking.validation.js";

/** HTTP layer for the public clinic page and patient self-booking. */

const slug = (req: Request) => (req.valid!.params as SlugParamsInput).slug;
const tokenId = (req: Request) => (req.valid!.params as TokenParamsInput).tokenId;

export const clinicPage = async (req: Request, res: Response) => {
    ok(res, await service.getClinicPage(slug(req)));
};

export const availability = async (req: Request, res: Response) => {
    ok(res, await service.getAvailability(slug(req), (req.valid!.query as AvailabilityInput).date));
};

export const book = async (req: Request, res: Response) => {
    created(
        res,
        await service.bookOnline(
            slug(req),
            req.auth!.id,
            req.body as OnlineBookingInput,
            clientMeta(req),
        ),
    );
};

export const myTokens = async (req: Request, res: Response) => {
    ok(res, await service.myTokens(req.auth!.id, req.valid!.query as MyTokensInput));
};

export const myToken = async (req: Request, res: Response) => {
    ok(res, await service.myToken(req.auth!.id, tokenId(req)));
};

export const cancel = async (req: Request, res: Response) => {
    ok(res, await service.cancelMine(req.auth!.id, tokenId(req), (req.body as CancelInput).reason));
};
