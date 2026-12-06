import type { Prisma } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import { localDateKey, resolveTimezone } from "@core/utils/timezone";
import { dateOnly } from "./reservation-rules";

type Tx = Prisma.TransactionClient;

/** Día de negocio actual (`YYYY-MM-DD`): el día de calendario en la zona del sistema. */
export const currentBusinessDate = (now = new Date()): string =>
  localDateKey(now, resolveTimezone());

export interface BusinessDayState {
  date: string;
  closed: boolean;
  auditId: string | null;
}

/** Estado del día de negocio actual: cerrado = existe su cierre en estado CLOSED. */
export const businessDayState = async (db: Tx): Promise<BusinessDayState> => {
  const date = currentBusinessDate();
  const audit = await db.nightAudit.findUnique({
    where: { businessDate: dateOnly(date) },
    select: { id: true, status: true },
  });
  const closed = audit?.status === "CLOSED";
  return { date, closed, auditId: closed ? audit.id : null };
};

/**
 * ÚNICO guard del cierre del día: con el día de negocio actual cerrado, toda
 * escritura de dinero y toda transición de reserva responde 409
 * `BUSINESS_DAY_CLOSED`. Se llama DENTRO de la transacción de cada escritura.
 */
export const assertBusinessDayOpen = async (tx: Tx): Promise<void> => {
  const state = await businessDayState(tx);
  if (state.closed) throw new HttpError(409, "BUSINESS_DAY_CLOSED", { date: state.date }, { date: state.date });
};
