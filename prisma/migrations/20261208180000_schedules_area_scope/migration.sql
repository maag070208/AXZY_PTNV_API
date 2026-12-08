-- Horarios: los jefes de área administran el rol de SU departamento.
--
-- El sembrado al arrancar solo inserta permisos que faltan (no actualiza los
-- existentes), así que el alcance AREA del catálogo se agrega aquí.
-- Idempotente: solo agrega AREA si todavía no está.
UPDATE "permissions"
SET "scopes" = array_append("scopes", 'AREA'::"PermissionScope")
WHERE "key" IN ('schedules.view', 'schedules.manage')
  AND NOT ('AREA'::"PermissionScope" = ANY ("scopes"));
