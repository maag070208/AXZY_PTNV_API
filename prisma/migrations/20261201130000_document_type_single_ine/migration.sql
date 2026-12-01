-- Un solo tipo «INE» en el expediente: el alta ya no pide frente y reverso por
-- separado, porque el empleado entrega una sola hoja con ambos lados.
--
-- El tipo que existía como «INE (Frente)» se queda con el nombre «INE» (y con
-- sus archivos), los del «INE (Reverso)» se re-apuntan a él para no perderlos
-- y el tipo viejo de reverso se desactiva. Si la base ya tiene un «INE», se usa
-- ese y se fusionan los dos viejos. Es idempotente: correrlo de nuevo no
-- duplica ni renombra nada.
DO $$
DECLARE
  ine_id   text;
  other_id text;
BEGIN
  SELECT id INTO ine_id FROM document_types WHERE name = 'INE';

  IF ine_id IS NULL THEN
    SELECT id INTO ine_id
      FROM document_types
     WHERE name ~* 'ine' AND name ~* 'frente'
     ORDER BY "sortOrder", name
     LIMIT 1;

    IF ine_id IS NOT NULL THEN
      UPDATE document_types SET name = 'INE' WHERE id = ine_id;
    END IF;
  END IF;

  IF ine_id IS NOT NULL THEN
    UPDATE document_types SET required = true, active = true WHERE id = ine_id;

    FOR other_id IN
      SELECT id
        FROM document_types
       WHERE id <> ine_id
         AND name ~* 'ine'
         AND (name ~* 'frente' OR name ~* 'reverso')
    LOOP
      UPDATE employee_documents SET "documentTypeId" = ine_id WHERE "documentTypeId" = other_id;
      UPDATE document_types SET active = false, required = false WHERE id = other_id;
    END LOOP;
  END IF;
END $$;
