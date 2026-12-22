-- Tickets: las categorías repetidas se unen en ocho grupos. Ningún ticket se
-- pierde: cambia de grupo y su tipo anterior queda escrito en el historial. Las
-- categorías viejas se desactivan (no se borran) y las que no se reconozcan
-- (creadas a mano en el hotel) se quedan como están.
CREATE TEMP TABLE "tg_group" ("name" TEXT PRIMARY KEY, "id" TEXT);
INSERT INTO "tg_group" ("name") VALUES
  ('Internet y WiFi'),
  ('Computadora'),
  ('Impresora y tóner'),
  ('Sistemas del hotel'),
  ('Chapas y llaves'),
  ('Terminal bancaria'),
  ('TV, audio y video'),
  ('Teléfono, equipo nuevo u otro');

INSERT INTO "ticket_categories" ("id", "name", "active", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, g."name", true, now(), now() FROM "tg_group" g
ON CONFLICT ("name") DO UPDATE SET "active" = true, "updatedAt" = now();
UPDATE "tg_group" g SET "id" = c."id" FROM "ticket_categories" c WHERE c."name" = g."name";

-- Se compara sin acentos ni mayúsculas: el catálogo se capturó a mano.
CREATE TEMP TABLE "tg_map" AS
SELECT c."id" AS "oldId", c."name" AS "oldName", g."id" AS "newId"
FROM (
  SELECT "id", "name", trim(translate(lower("name"), 'áéíóúüñ', 'aeiouun')) AS n
  FROM "ticket_categories"
  WHERE "id" NOT IN (SELECT "id" FROM "tg_group")
) c
JOIN "tg_group" g ON g."name" = CASE
  WHEN c.n ~ '^(internet|wi-?fi|red)$' THEN 'Internet y WiFi'
  WHEN c.n ~ '^(computadoras?|equipos?|equipos? de computo|office|scanner|escaner)$' THEN 'Computadora'
  WHEN c.n ~ '^(impresoras?|toner)$' THEN 'Impresora y tóner'
  WHEN c.n ~ 'dormakaba' OR c.n ~ '^(chapas?|cerraduras?|chapa / cerradura)$' THEN 'Chapas y llaves'
  WHEN c.n ~ '^(sistemas?|idse|nomipaq)$' OR c.n ~ '^(contpaq|front ?2 ?go|soft ?restaurant)' THEN 'Sistemas del hotel'
  WHEN c.n ~ '^terminal(es)?( bancarias?)?$' THEN 'Terminal bancaria'
  WHEN c.n ~ '^(audio|equipo de audio|video|television|tv|camaras.*|video ?[/-] ?proyector|proyector)$' THEN 'TV, audio y video'
  WHEN c.n ~ '^(telefonia|telefonos?|eventos?|mantenimiento|otros?|solicitud de equipo o servicio)$' THEN 'Teléfono, equipo nuevo u otro'
END;

INSERT INTO "ticket_history" ("id", "ticketId", "type", "detail", "createdAt")
SELECT gen_random_uuid()::text, t."id", 'CATEGORY', 'Tipo anterior: ' || m."oldName", now()
FROM "tickets" t JOIN "tg_map" m ON m."oldId" = t."categoryId";

UPDATE "tickets" t SET "categoryId" = m."newId" FROM "tg_map" m WHERE t."categoryId" = m."oldId";

-- Las fallas viejas siguen a su grupo, apagadas y con el tipo anterior en el
-- nombre: los tickets que las usan conservan el dato y no chocan entre sí.
UPDATE "ticket_problems" p
SET "categoryId" = m."newId", "name" = m."oldName" || ': ' || p."name", "active" = false, "updatedAt" = now()
FROM "tg_map" m WHERE p."categoryId" = m."oldId";
UPDATE "ticket_problems" p
SET "name" = g."name" || ': ' || p."name", "active" = false, "updatedAt" = now()
FROM "tg_group" g WHERE p."categoryId" = g."id" AND p."active";

UPDATE "ticket_categories" SET "active" = false, "updatedAt" = now()
WHERE "id" IN (SELECT "oldId" FROM "tg_map");

INSERT INTO "ticket_problems" ("id", "categoryId", "name", "active", "sortOrder", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text, g."id", v."name", true, v."sortOrder", now(), now()
FROM (VALUES
  ('Internet y WiFi', 0, 'No hay señal'),
  ('Internet y WiFi', 1, 'Está lento'),
  ('Internet y WiFi', 2, 'Se desconecta a cada rato'),
  ('Internet y WiFi', 3, 'Contraseña o acceso'),
  ('Internet y WiFi', 4, 'Un huésped no se conecta'),
  ('Internet y WiFi', 5, 'Cable o punto de red dañado'),
  ('Internet y WiFi', 6, 'Otro'),
  ('Computadora', 0, 'No enciende'),
  ('Computadora', 1, 'Está lenta o se traba'),
  ('Computadora', 2, 'Pantalla, teclado o mouse'),
  ('Computadora', 3, 'Contraseña o acceso'),
  ('Computadora', 4, 'Correo electrónico'),
  ('Computadora', 5, 'Office o instalar un programa'),
  ('Computadora', 6, 'El escáner no funciona'),
  ('Computadora', 7, 'Posible virus'),
  ('Computadora', 8, 'Otro'),
  ('Impresora y tóner', 0, 'No imprime'),
  ('Impresora y tóner', 1, 'Falta tóner o tinta'),
  ('Impresora y tóner', 2, 'Se atora el papel'),
  ('Impresora y tóner', 3, 'Imprime borroso o con rayas'),
  ('Impresora y tóner', 4, 'No escanea'),
  ('Impresora y tóner', 5, 'Otro'),
  ('Sistemas del hotel', 0, 'Front 2 Go falla'),
  ('Sistemas del hotel', 1, 'CONTPAQi falla'),
  ('Sistemas del hotel', 2, 'Soft Restaurant falla'),
  ('Sistemas del hotel', 3, 'IDSE falla'),
  ('Sistemas del hotel', 4, 'Muelle falla'),
  ('Sistemas del hotel', 5, 'Contraseña o usuario bloqueado'),
  ('Sistemas del hotel', 6, 'Usuario o permiso nuevo'),
  ('Sistemas del hotel', 7, 'Otro'),
  ('Chapas y llaves', 0, 'La llave no abre'),
  ('Chapas y llaves', 1, 'Chapa sin batería'),
  ('Chapas y llaves', 2, 'Chapa trabada o dañada'),
  ('Chapas y llaves', 3, 'No se pueden grabar llaves'),
  ('Chapas y llaves', 4, 'Faltan tarjetas'),
  ('Chapas y llaves', 5, 'Otro'),
  ('Terminal bancaria', 0, 'No enciende o no carga'),
  ('Terminal bancaria', 1, 'Sin conexión'),
  ('Terminal bancaria', 2, 'Rechaza las tarjetas'),
  ('Terminal bancaria', 3, 'No imprime o falta papel'),
  ('Terminal bancaria', 4, 'Error en el cierre de lote'),
  ('Terminal bancaria', 5, 'Otro'),
  ('TV, audio y video', 0, 'La televisión no tiene señal'),
  ('TV, audio y video', 1, 'La televisión no enciende'),
  ('TV, audio y video', 2, 'Control remoto'),
  ('TV, audio y video', 3, 'Bocinas o micrófono'),
  ('TV, audio y video', 4, 'Proyector o pantalla'),
  ('TV, audio y video', 5, 'Cámaras de seguridad'),
  ('TV, audio y video', 6, 'Otro'),
  ('Teléfono, equipo nuevo u otro', 0, 'El teléfono no funciona'),
  ('Teléfono, equipo nuevo u otro', 1, 'Necesito equipo nuevo'),
  ('Teléfono, equipo nuevo u otro', 2, 'Equipo para un evento'),
  ('Teléfono, equipo nuevo u otro', 3, 'Mantenimiento'),
  ('Teléfono, equipo nuevo u otro', 4, 'Mover o instalar equipo'),
  ('Teléfono, equipo nuevo u otro', 5, 'Otro')
) AS v("groupName", "sortOrder", "name")
JOIN "tg_group" g ON g."name" = v."groupName";

DROP TABLE "tg_map";
DROP TABLE "tg_group";

-- Manuales: tema para agruparlos.
ALTER TABLE "muelle_manuals" ADD COLUMN "topic" VARCHAR(30) NOT NULL DEFAULT 'other';

-- Títulos que quedaron como nombre de archivo ("manual-vpn-wireguard").
UPDATE "muelle_manuals"
SET "title" = regexp_replace("title", '\.(pdf|docx?|xlsx?|pptx?)$', '', 'i')
WHERE "title" ~* '.\.(pdf|docx?|xlsx?|pptx?)$';
UPDATE "muelle_manuals"
SET "title" = (
  SELECT upper(left(s, 1)) || substr(s, 2)
  FROM (SELECT trim(regexp_replace("title", '[-_]+', ' ', 'g')) AS s) x
)
WHERE "title" !~ '\s' AND "title" ~ '[^-_][-_]+[^-_]';
UPDATE "muelle_manuals"
SET "title" = regexp_replace(regexp_replace("title", '\mvpn\M', 'VPN', 'gi'), '\mwi ?fi\M', 'WiFi', 'gi')
WHERE "title" ~* '\m(vpn|wi ?fi)\M';

UPDATE "muelle_manuals" m
SET "topic" = CASE
  WHEN x.n ~ '(internet|wifi|wi-fi|vpn|wireguard|router|\mred(es)?\M)' THEN 'internet'
  WHEN x.n ~ '(impresora|toner|escaner|scanner)' THEN 'printers'
  WHEN x.n ~ '(chapa|cerradura|dormakaba|llave)' THEN 'locks'
  WHEN x.n ~ '(front ?2 ?go|contpaq|soft ?restaurant|idse|muelle|ticket|sistema)' THEN 'systems'
  WHEN x.n ~ '(computadora|office|excel|word|outlook|correo|windows|contrasena)' THEN 'computers'
  WHEN x.n ~ '(telefon|television|\mtv\M|audio|video|camara|proyector|terminal)' THEN 'devices'
  WHEN x.n ~ '(personal|empleado|vacacion|nomina|asistencia|reglamento|recursos humanos|propina|uniforme|incidencia)' THEN 'hr'
  WHEN x.n ~ '(recepcion|check-?in|check-?out|reserva|huesped|blancos|lavander|limpieza|cocina|restaurante|\mbar\M|almacen|inventario|compra|requisicion)' THEN 'operations'
  ELSE 'other'
END
FROM (
  SELECT "id", translate(lower("title" || ' ' || replace(replace("fileName", '_', ' '), '-', ' ') || ' ' || coalesce("description", '')), 'áéíóúüñ', 'aeiouun') AS n
  FROM "muelle_manuals"
) x
WHERE x."id" = m."id";
