-- Age at the desk: a patient's year of birth when only their age was given.
ALTER TABLE "Patient" ADD COLUMN "birthYear" INTEGER;

-- Clinic settings:
--   cancellationCutoffMinutes  patients can't cancel online from this many minutes before the session starts (NULL = no cutoff)
--   requirePatientGender / requirePatientAge  booking asks for them (the clinic decides)
ALTER TABLE "Clinic" ADD COLUMN "cancellationCutoffMinutes" INTEGER;
ALTER TABLE "Clinic" ADD COLUMN "requirePatientGender" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Clinic" ADD COLUMN "requirePatientAge" BOOLEAN NOT NULL DEFAULT false;
