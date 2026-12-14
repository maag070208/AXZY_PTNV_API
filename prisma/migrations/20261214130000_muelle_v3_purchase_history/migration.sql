-- Muelle v3 (fase 1b): historial de compras de la v2 en el catálogo de proveedores.
-- Migración SOLO aditiva e idempotente (NOT EXISTS), escrita a mano (sin shadow DB).
-- Cada orden v2 comprada o recibida queda con su proveedor y monto como cotización elegida,
-- para que "Compras hechas" y "Monto comprado" del catálogo no empiecen en cero.

-- 1) Proveedores que solo aparecen en la cotización elegida (no en el texto de la orden).
INSERT INTO "muelle_suppliers" ("id", "name", "active", "updatedAt")
SELECT gen_random_uuid()::text, names.name, true, CURRENT_TIMESTAMP
FROM (
    SELECT DISTINCT btrim(opt."supplier") AS name
    FROM "muelle_quotation_options" opt
    WHERE opt."supplier" IS NOT NULL AND btrim(opt."supplier") <> ''
) AS names
ON CONFLICT ("name") DO NOTHING;

-- 2) Órdenes nacidas de una cotización: la opción elegida es la cotización de la orden.
INSERT INTO "muelle_purchase_quotes"
    ("id", "purchaseOrderId", "supplierId", "supplierName", "totalPrice", "deliveryDays", "notes", "chosen", "createdAt")
SELECT gen_random_uuid()::text,
       o."id",
       s."id",
       s."name",
       COALESCE(opt."totalPrice", o."total"),
       opt."deliveryDays",
       'Histórico v2',
       true,
       o."updatedAt"
FROM "muelle_purchase_orders" o
JOIN "muelle_quotations" q ON q."purchaseOrderId" = o."id"
JOIN "muelle_quotation_options" opt ON opt."id" = q."chosenOptionId"
JOIN "muelle_suppliers" s ON s."name" = btrim(opt."supplier")
WHERE o."status" IN ('fulfilled', 'received')
  AND NOT EXISTS (SELECT 1 FROM "muelle_purchase_quotes" pq WHERE pq."purchaseOrderId" = o."id");

-- 3) Órdenes directas (sin cotización) con proveedor escrito en la requisición.
INSERT INTO "muelle_purchase_quotes"
    ("id", "purchaseOrderId", "supplierId", "supplierName", "totalPrice", "deliveryDays", "notes", "chosen", "createdAt")
SELECT gen_random_uuid()::text,
       o."id",
       s."id",
       s."name",
       o."total",
       NULL,
       'Histórico v2',
       true,
       o."updatedAt"
FROM "muelle_purchase_orders" o
JOIN "muelle_suppliers" s ON s."name" = btrim(o."supplier")
WHERE o."status" IN ('fulfilled', 'received')
  AND o."supplier" IS NOT NULL AND btrim(o."supplier") <> ''
  AND NOT EXISTS (SELECT 1 FROM "muelle_purchase_quotes" pq WHERE pq."purchaseOrderId" = o."id");
