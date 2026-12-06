import type { Request } from "express";
import { HttpError } from "@core/middlewares/error.middleware";

/** Mismo formato que aceptan inventario y cocina: 8 a 100 letras, números, - o _. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{8,100}$/;

/**
 * Encabezado `Idempotency-Key`. Con `required` su ausencia también es 400
 * `INVALID_IDEMPOTENCY_KEY`; sin él devuelve `undefined` cuando no viene.
 */
export function idempotencyKeyOf(req: Request, required: true): string;
export function idempotencyKeyOf(req: Request, required?: false): string | undefined;
export function idempotencyKeyOf(req: Request, required = false): string | undefined {
  const key = req.get("Idempotency-Key");
  if (key === undefined) {
    if (required) throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
    return undefined;
  }
  if (!IDEMPOTENCY_KEY.test(key)) throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
  return key;
}
