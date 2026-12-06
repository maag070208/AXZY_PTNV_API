import { Prisma, type PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";

type Tx = Prisma.TransactionClient;

/**
 * Conflictos que se resuelven repitiendo la transacción completa: Postgres la
 * abortó por chocar con otra operación concurrente (Serializable, P2034) o dos
 * operaciones sacaron el mismo folio (`count() + 1`, P2002 sobre `number`).
 */
// SQLSTATE de Postgres que significan "repite la transacción": fallo de serialización y deadlock.
const RETRYABLE_SQLSTATES = ["40001", "40P01"];
// Únicos que dos operaciones concurrentes pueden pisar y que al repetir se resuelven solos:
// consecutivos (`number`), una clave de idempotencia (la repetición devuelve lo ya escrito) y
// el código exprés aleatorio.
const RETRYABLE_UNIQUE_TARGETS = ["number", "idempotencyKey", "passCode"];

const isRetryableConflict = (err: unknown): boolean => {
  if (!(err instanceof Prisma.PrismaClientKnownRequestError)) return false;
  if (err.code === "P2034") return true;
  // Un `$queryRaw` (p.ej. `SELECT … FOR UPDATE`) que choca llega como P2010 con el SQLSTATE en meta.
  if (err.code === "P2010") {
    const sqlState = String((err.meta as { code?: unknown } | undefined)?.code ?? "");
    return RETRYABLE_SQLSTATES.includes(sqlState) || RETRYABLE_SQLSTATES.some((s) => err.message.includes(s));
  }
  if (err.code === "P2002") {
    const targets = ([] as string[]).concat((err.meta?.target as string[] | string) ?? []);
    return targets.some((t) => RETRYABLE_UNIQUE_TARGETS.some((r) => t.includes(r)));
  }
  return false;
};

const MAX_TX_ATTEMPTS = 5;

/**
 * Corre `fn` en una transacción Serializable con reintento ante choques
 * concurrentes. Es la regla de integridad de todo lo que mueve unidades: si el
 * choque persiste tras varios intentos responde 409 en vez de un 500.
 */
export const serializable = async <T>(
  db: PrismaClient,
  fn: (tx: Tx) => Promise<T>
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.$transaction(fn, {
        isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      });
    } catch (err) {
      if (!isRetryableConflict(err)) throw err;
      if (attempt >= MAX_TX_ATTEMPTS) throw new HttpError(409, "CONCURRENT_UPDATE");
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt + Math.random() * 25));
    }
  }
};
