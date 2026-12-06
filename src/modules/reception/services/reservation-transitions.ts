import type { Prisma } from "@prisma/client";
import { D, num, type Money } from "./money";
import { nightsCharge, policyOf } from "./cancellation";
import { nightsBetween } from "./reservation-rules";
import { recordReservationEvent } from "./reservation-events";
import { addChargeTx, audit } from "./reception-payments.service";

type Tx = Prisma.TransactionClient;

/**
 * Marca la reserva como NO_SHOW dentro de la transacción del llamador (el
 * no-show manual y el cierre del día con `markNoShows` comparten esta regla):
 * con política y `noShowNights > 0` cobra esas noches al promedio, cambia el
 * estado, libera el apartado y deja el evento. El llamador valida el estado.
 */
export const noShowTx = async (
  tx: Tx,
  reservation: {
    id: string;
    arrivalDate: Date;
    departureDate: Date;
    totalAmount: Prisma.Decimal;
    cancellationPolicy: Prisma.JsonValue | null;
  },
  reason: string | null,
  actorId: string
): Promise<Money> => {
  const policy = policyOf(reservation.cancellationPolicy);
  const noShowAmount = policy
    ? nightsCharge(
        policy.noShowNights,
        D(reservation.totalAmount),
        nightsBetween(reservation.arrivalDate, reservation.departureDate)
      )
    : D(0);
  if (policy && noShowAmount.greaterThan(0)) {
    await addChargeTx(tx, {
      reservationId: reservation.id,
      input: {
        type: "NO_SHOW",
        description: `No-show (${policy.name})`,
        unitAmount: num(noShowAmount),
      },
      actorId,
    });
  }
  await tx.reservation.update({
    where: { id: reservation.id },
    data: { status: "NO_SHOW", noShowAt: new Date(), noShowReason: reason, holdExpiresAt: null },
  });
  await recordReservationEvent(tx, {
    reservationId: reservation.id,
    type: "NO_SHOW",
    actorId,
    detail: { reason, charge: num(noShowAmount) },
  });
  await audit(tx, actorId, "RECEPTION_RESERVATION_NO_SHOW", "Reservation", reservation.id, {
    reason,
    charge: num(noShowAmount),
  });
  return noShowAmount;
};
