import { Prisma } from "@prisma/client";
import type { ReservationEventTypeValue } from "../models/entity/reception.entity";

export interface RecordReservationEventInput {
  reservationId: string;
  type: ReservationEventTypeValue;
  actorId: string | null;
  detail?: Prisma.InputJsonValue | null;
}

/**
 * Único punto que escribe el historial de una reserva. Debe llamarse DENTRO de
 * la misma transacción de la transición: si ésta se revierte, el evento también.
 */
export const recordReservationEvent = async (
  tx: Prisma.TransactionClient,
  input: RecordReservationEventInput
): Promise<void> => {
  await tx.reservationEvent.create({
    data: {
      reservationId: input.reservationId,
      type: input.type,
      actorId: input.actorId,
      detail: input.detail ?? Prisma.JsonNull,
    },
  });
};
