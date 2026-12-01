-- Orden de los departamentos en la pre-nómina: el de la lista de firmas con la
-- que RH paga (Recepción, Reservaciones, Administración, …). Los que no vienen
-- en la lista quedan en null y van al final, por nombre. Idempotente.
ALTER TABLE "departments" ADD COLUMN IF NOT EXISTS "sortOrder" INTEGER;

UPDATE "departments" d
SET "sortOrder" = o.pos
FROM (VALUES
  ('RECEPCION', 1),
  ('RESERVACIONES', 2),
  ('ADMINISTRACION', 3),
  ('ALMACEN', 4),
  ('SPA', 5),
  ('AMA DE LLAVES', 6),
  ('LAVANDERIA', 7),
  ('MOZOS', 8),
  ('JARDINEROS', 9),
  ('PROYECTO', 10),
  ('MANTENIMIENTO', 11),
  ('ALIMENTOS Y BEBIDAS', 12),
  ('A&B', 12),
  ('SISTEMAS', 13),
  ('SEGURIDAD', 14),
  ('CABALLERIZAS', 15)
) AS o(name, pos)
WHERE upper(translate(d.name, 'ÁÉÍÓÚáéíóú', 'AEIOUaeiou')) = o.name
  AND d."sortOrder" IS NULL;
