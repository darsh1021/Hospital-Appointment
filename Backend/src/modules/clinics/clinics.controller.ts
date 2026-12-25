import type { Request, Response } from "express";
import { created, ok } from "../../utils/http.js";
import type { Actor } from "../audit/audit.service.js";
import * as service from "./clinics.service.js";
import * as poster from "./poster.service.js";
import type { CreateClinicInput, UpdateClinicInput } from "./clinics.validation.js";

/** HTTP layer for clinic details / settings and adding clinics to an organization. */

const actor = (req: Request): Actor => ({ userId: req.auth!.id, ip: req.ip });

export const get = async (req: Request, res: Response) => {
    ok(res, await service.getClinic(req.clinicAccess!));
};

export const update = async (req: Request, res: Response) => {
    ok(
        res,
        await service.updateClinic(req.clinicAccess!, actor(req), req.body as UpdateClinicInput),
    );
};

export const listForOrganization = async (req: Request, res: Response) => {
    ok(res, await service.listOrganizationClinics(req.organizationAccess!));
};

export const create = async (req: Request, res: Response) => {
    created(
        res,
        await service.createClinic(
            req.organizationAccess!,
            actor(req),
            req.body as CreateClinicInput,
        ),
    );
};

/** The clinic's booking QR code (SVG), for the app to show or download. */
export const qr = async (req: Request, res: Response) => {
    const { svg, filename } = await poster.clinicQrSvg(req.clinicAccess!.clinicId);
    res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
    if (req.query.download === "1")
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(svg);
};

/** A printable A4 poster: clinic, QR code, "Scan to book your token", doctors' timings. */
export const posterPage = async (req: Request, res: Response) => {
    const { html } = await poster.clinicPosterHtml(req.clinicAccess!.clinicId);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
};
