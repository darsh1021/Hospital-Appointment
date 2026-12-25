-- Owner's setting: close a session automatically this many minutes after its planned end, if the
-- doctor didn't (patients not seen become no-shows; statistics and the day's summary are updated).
-- Default 120 minutes; NULL = never auto-close.
ALTER TABLE "Clinic" ADD COLUMN "autoCloseAfterMinutes" INTEGER DEFAULT 120;
