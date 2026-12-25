-- Owner settings on each clinic:
--   publicTrackingEnabled   the tracking link shows the live queue (numbers only) to anyone with it;
--                           false = only the patient logged in with that mobile number + OTP
--   maxTokensPerPhonePerDay live tokens one mobile number may hold at the clinic per day (all family
--                           members, online + desk). Default 3; NULL = no limit.
ALTER TABLE "Clinic" ADD COLUMN "publicTrackingEnabled" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "Clinic" ADD COLUMN "maxTokensPerPhonePerDay" INTEGER DEFAULT 3;
