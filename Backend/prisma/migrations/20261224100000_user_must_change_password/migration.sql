-- Staff created (or reset) by an owner/admin get a temporary password and must change it at first login.
-- Existing users are unaffected (default false).
ALTER TABLE "User" ADD COLUMN "mustChangePassword" BOOLEAN NOT NULL DEFAULT false;
