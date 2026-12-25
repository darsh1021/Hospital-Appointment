-- Text-only details for the clinic's public page (tagline, about, brand colour, facilities,
-- languages, map link, social links). One JSON column, validated by the API.
ALTER TABLE "Clinic" ADD COLUMN "publicProfile" JSONB NOT NULL DEFAULT '{}';
