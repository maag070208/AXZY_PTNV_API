-- Muelle: una imagen opcional por aviso.
--
-- Migración SOLO aditiva, escrita a mano (sin shadow DB): columnas NULL.

-- AlterTable
ALTER TABLE "muelle_announcements"
  ADD COLUMN "imageKey" TEXT,
  ADD COLUMN "imageName" VARCHAR(255),
  ADD COLUMN "imageMime" VARCHAR(50),
  ADD COLUMN "imageWidth" INTEGER,
  ADD COLUMN "imageHeight" INTEGER;
