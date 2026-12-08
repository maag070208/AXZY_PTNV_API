import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleFileInput } from "../models/dto/muelle.dto";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export interface DecodedFile {
  fileName: string;
  mimeType: string | null;
  buffer: Buffer;
}

/** Redondea a centavos sin arrastrar el error binario de `float`. */
export const round2 = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/** Decimal de Prisma (o null) a número para el JSON. */
export const decimalToNumber = (value: Prisma.Decimal | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

/**
 * Nombre de archivo seguro: conserva letras, números, punto, guion y espacio.
 * El nombre original se sigue mostrando al usuario; esto es solo la clave.
 */
export const sanitizeFileName = (name: string): string => {
  const clean = name.replace(/[^\w.\- ]/g, "_").trim().slice(0, 120);
  return clean || "archivo";
};

/** Valida y decodifica un archivo base64 (sin prefijo `data:`). */
export const decodeFile = (file: MuelleFileInput, maxBytes = MAX_FILE_BYTES): DecodedFile => {
  if (file.base64.startsWith("data:")) throw new HttpError(400, "MUELLE_INVALID_BASE64");
  const raw = file.base64.trim();
  if (!raw || !/^[A-Za-z0-9+/=\s]+$/.test(raw)) throw new HttpError(400, "MUELLE_INVALID_BASE64");

  const buffer = Buffer.from(raw, "base64");
  if (buffer.length === 0) throw new HttpError(400, "MUELLE_FILE_EMPTY");
  if (buffer.length > maxBytes) {
    throw new HttpError(400, "MUELLE_FILE_TOO_LARGE", { max: Math.floor(maxBytes / 1024 / 1024) });
  }

  return {
    fileName: sanitizeFileName(file.fileName),
    mimeType: file.mimeType?.trim() || null,
    buffer,
  };
};

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const IMAGE_MIMES = ["image/jpeg", "image/png", "image/webp"] as const;

export interface DecodedImage {
  name: string;
  mime: string;
  buffer: Buffer;
}

/** ¿Los primeros bytes corresponden al tipo declarado? (no confiar solo en el mime). */
const matchesSignature = (mime: string, b: Buffer): boolean => {
  if (mime === "image/jpeg") return b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
  if (mime === "image/png") return b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (mime === "image/webp")
    return b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
};

/** Valida y decodifica la imagen de un aviso: jpeg/png/webp y máximo 5 MB decodificados. */
export const decodeImage = (
  image: { base64: string; name: string; mime: string },
  maxBytes = MAX_IMAGE_BYTES
): DecodedImage => {
  const mime = image.mime.trim().toLowerCase();
  if (!(IMAGE_MIMES as readonly string[]).includes(mime)) {
    throw new HttpError(400, "MUELLE_IMAGE_TYPE_INVALID");
  }
  const file = decodeFile(
    { fileName: image.name, mimeType: mime, base64: image.base64 },
    Number.MAX_SAFE_INTEGER
  );
  if (file.buffer.length > maxBytes) {
    throw new HttpError(400, "MUELLE_IMAGE_TOO_LARGE", { max: Math.floor(maxBytes / 1024 / 1024) });
  }
  if (!matchesSignature(mime, file.buffer)) throw new HttpError(400, "MUELLE_IMAGE_TYPE_INVALID");
  return { name: file.fileName, mime, buffer: file.buffer };
};

export const storageKey = (folder: string, fileName: string): string =>
  `muelle/${folder}/${randomUUID()}-${sanitizeFileName(fileName)}`;

const isRetryable = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  (err.code === "P2034" ||
    (err.code === "P2002" &&
      ([] as string[])
        .concat((err.meta?.target as string[] | string) ?? [])
        .includes("folio")));

/** Variante tipada que recibe el cliente Prisma completo. */
export const withSerializable = async <T>(
  db: Pick<import("@prisma/client").PrismaClient, "$transaction">,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
  attempts = 3
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (err) {
      if (!isRetryable(err)) throw err;
      if (attempt >= attempts) throw new HttpError(409, "CONCURRENT_UPDATE");
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.random() * 25));
    }
  }
};
