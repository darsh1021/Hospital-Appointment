import type { Request, Response } from "express";
import type { z } from "zod";
import { ok } from "../../utils/http.js";
import * as service from "./patients.service.js";
import type { PatientParams, SearchPatientsQuery } from "./patients.validation.js";

/** HTTP layer for the clinic's patient list (reception finds repeat visitors). */

export const search = async (req: Request, res: Response) => {
    const { search } = req.valid!.query as z.infer<typeof SearchPatientsQuery>;
    ok(res, await service.searchPatients(req.clinicAccess!.clinicId, search));
};

export const get = async (req: Request, res: Response) => {
    const { patientId } = req.valid!.params as z.infer<typeof PatientParams>;
    ok(res, await service.getPatientWithVisits(req.clinicAccess!.clinicId, patientId));
};
