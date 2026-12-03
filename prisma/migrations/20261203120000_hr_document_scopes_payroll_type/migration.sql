-- Cambios de RH (2026-12-03). Idempotente.
-- 1) Orden de las sub áreas dentro de su departamento en la pre-nómina.
-- 2) Tipo de nómina por empleado (sueldos y salarios / lista de raya / externo).
-- 3) Documentos que se piden solo a ciertos departamentos o sub áreas.
-- 4) Catálogo: fuera Acta de matrimonio, Cartilla militar y Licencia de conducir;
--    Antecedentes no penales solo a Dirección/Administración; Tarjeta sanitaria a A&B.
-- 5) "Mozos" pasa a "Auxiliares de piso".

ALTER TABLE "subareas" ADD COLUMN IF NOT EXISTS "sortOrder" INTEGER;

DO $$ BEGIN
  CREATE TYPE "PayrollType" AS ENUM ('SALARIES', 'WAGE_LIST', 'EXTERNAL');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "payrollType" "PayrollType" NOT NULL DEFAULT 'SALARIES';

CREATE TABLE IF NOT EXISTS "document_type_scopes" (
  "id" TEXT NOT NULL,
  "documentTypeId" TEXT NOT NULL,
  "departmentId" TEXT NOT NULL,
  "subareaId" TEXT,
  CONSTRAINT "document_type_scopes_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "document_type_scopes_documentTypeId_idx" ON "document_type_scopes"("documentTypeId");
DO $$ BEGIN
  ALTER TABLE "document_type_scopes" ADD CONSTRAINT "document_type_scopes_documentTypeId_fkey"
    FOREIGN KEY ("documentTypeId") REFERENCES "document_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "document_type_scopes" ADD CONSTRAINT "document_type_scopes_departmentId_fkey"
    FOREIGN KEY ("departmentId") REFERENCES "departments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE "document_type_scopes" ADD CONSTRAINT "document_type_scopes_subareaId_fkey"
    FOREIGN KEY ("subareaId") REFERENCES "subareas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- Catálogo de documentos (comparación sin acentos ni mayúsculas).
UPDATE "document_types"
SET "active" = false, "required" = false, "updatedAt" = now()
WHERE upper(translate("name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) IN ('ACTA DE MATRIMONIO', 'CARTILLA MILITAR', 'LICENCIA DE CONDUCIR')
  AND "active";

INSERT INTO "document_types" ("id", "name", "active", "required", "sortOrder", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, 'Tarjeta Sanitaria', true, true,
       COALESCE((SELECT max("sortOrder") FROM "document_types"), 0) + 1, now(), now()
WHERE NOT EXISTS (
  SELECT 1 FROM "document_types" WHERE upper(translate("name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) = 'TARJETA SANITARIA'
);

UPDATE "document_types" SET "required" = true, "updatedAt" = now()
WHERE upper(translate("name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) = 'ANTECEDENTES NO PENALES' AND NOT "required";

-- Alcance inicial con los departamentos que ya existan. Solo si el documento aún no
-- tiene alcance, para no pisar lo que RH configure después. Administración y sus sub
-- áreas los crea RH y los agrega desde el catálogo de documentos.
INSERT INTO "document_type_scopes" ("id", "documentTypeId", "departmentId", "subareaId")
SELECT gen_random_uuid()::text, dt."id", d."id", NULL
FROM "document_types" dt
JOIN "departments" d ON (
     (upper(translate(dt."name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) = 'ANTECEDENTES NO PENALES'
        AND upper(translate(d."name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) IN ('DIRECCION', 'ADMINISTRACION'))
  OR (upper(translate(dt."name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) = 'TARJETA SANITARIA'
        AND upper(translate(d."name", 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) IN ('A&B', 'A & B', 'ALIMENTOS Y BEBIDAS'))
)
WHERE d."active"
  AND NOT EXISTS (SELECT 1 FROM "document_type_scopes" s WHERE s."documentTypeId" = dt."id");

-- Mozos → Auxiliares de piso (puesto, departamento y sub área), sin chocar con un nombre existente.
-- "Mozo (Hotel)" → "Auxiliar de piso (Hotel)"; respeta mayúsculas si el puesto venía en mayúsculas.
UPDATE "users"
SET "jobTitle" = CASE WHEN "jobTitle" = upper("jobTitle")
                      THEN regexp_replace("jobTitle", '\mMOZOS?\M', 'AUXILIAR DE PISO', 'g')
                      ELSE regexp_replace("jobTitle", '\mmozos?\M', 'Auxiliar de piso', 'gi') END
WHERE "jobTitle" ~* '\mmozos?\M';

UPDATE "departments" SET "name" = 'AUXILIARES DE PISO', "updatedAt" = now()
WHERE upper(trim("name")) = 'MOZOS'
  AND NOT EXISTS (SELECT 1 FROM "departments" WHERE upper(trim("name")) = 'AUXILIARES DE PISO');

UPDATE "subareas" s SET "name" = 'AUXILIARES DE PISO'
WHERE upper(trim(s."name")) = 'MOZOS'
  AND NOT EXISTS (SELECT 1 FROM "subareas" o WHERE o."departmentId" = s."departmentId" AND upper(trim(o."name")) = 'AUXILIARES DE PISO');
