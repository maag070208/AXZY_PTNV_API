-- PERMISSION se separa en PERMISSION_PAID (con goce) y PERMISSION_UNPAID (sin goce).
-- Escrita a mano. Los datos existentes pasan a con goce.
ALTER TABLE "schedule_roster_entries" DROP CONSTRAINT "schedule_roster_entries_day_type_check";
UPDATE "schedule_roster_entries" SET "dayType" = 'PERMISSION_PAID' WHERE "dayType" = 'PERMISSION';
ALTER TABLE "schedule_roster_entries" ADD CONSTRAINT "schedule_roster_entries_day_type_check" CHECK (
    "dayType" IN ('SHIFT', 'REST', 'VACATION', 'PERMISSION_PAID', 'PERMISSION_UNPAID', 'SICK', 'ABSENT')
    AND (("dayType" = 'SHIFT') = ("scheduleId" IS NOT NULL))
    AND ("restDay" = ("dayType" = 'REST'))
);
