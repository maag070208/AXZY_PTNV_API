import type { Prisma } from "@prisma/client";
import { startOfLocalDay, resolveTimezone } from "@core/utils/timezone";
import type { CurrencyValue } from "../models/entity/reception.entity";
import type {
  CancellationPolicySnapshot,
  CancellationQuote,
} from "../models/entity/reception-rates.entity";
import { D, num, round2, type Money } from "./money";
import { dateKeyOf, nightsBetween } from "./reservation-rules";

export interface CancellationInput {
  /** Política fotografiada en la reserva (`Reservation.cancellationPolicy`). */
  policy: CancellationPolicySnapshot | null;
  arrivalDate: Date;
  departureDate: Date;
  totalAmount: Money;
  currency: CurrencyValue;
  /** Pagado neto: pagos aplicados − reembolsos aplicados (de la cuenta). */
  paidNet: Money;
}

/** Lee la fotografía de política guardada como JSON en la reserva. */
export const policyOf = (value: Prisma.JsonValue | null | undefined): CancellationPolicySnapshot | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.name !== "string") return null;
  return {
    name: v.name,
    freeCancellationHours: typeof v.freeCancellationHours === "number" ? v.freeCancellationHours : null,
    refundPercent: typeof v.refundPercent === "number" ? v.refundPercent : 100,
    penaltyNights: typeof v.penaltyNights === "number" ? v.penaltyNights : 0,
    noShowNights: typeof v.noShowNights === "number" ? v.noShowNights : 0,
  };
};

/** Importe de `nights` noches al promedio de la estancia, con tope en el total de hospedaje. */
export const nightsCharge = (nights: number, total: Money, stayNights: number): Money => {
  if (nights <= 0 || stayNights <= 0) return D(0);
  const average = round2(total.dividedBy(stayNights));
  const raw = round2(average.times(nights));
  return raw.greaterThan(total) ? round2(total) : raw;
};

/**
 * ÚNICO cálculo de la cancelación. Sin política no hay penalización ni
 * reembolso sugerido (todo manual). Con política: dentro de la ventana
 * (`now <= llegada 00:00 local − horas`) no hay penalización y se sugiere
 * `refundPercent`% de lo pagado; fuera de ella la penalización son
 * `penaltyNights` noches al promedio (tope: el hospedaje) y se sugiere lo
 * pagado menos la penalización (nunca negativo). Sin horas = no reembolsable.
 */
export const cancellationQuote = (input: CancellationInput, now: Date): CancellationQuote => {
  const { policy, currency } = input;
  if (!policy) {
    return { policy: null, withinFreeWindow: false, penaltyAmount: 0, refundSuggested: 0, currency };
  }
  const paid = input.paidNet.isNegative() ? D(0) : input.paidNet;
  const arrivalStart = startOfLocalDay(dateKeyOf(input.arrivalDate), resolveTimezone());
  const withinFreeWindow =
    policy.freeCancellationHours !== null &&
    now.getTime() <= arrivalStart.getTime() - policy.freeCancellationHours * 3_600_000;

  if (withinFreeWindow) {
    return {
      policy,
      withinFreeWindow: true,
      penaltyAmount: 0,
      refundSuggested: num(round2(paid.times(policy.refundPercent).dividedBy(100))),
      currency,
    };
  }
  const penalty = nightsCharge(
    policy.penaltyNights,
    input.totalAmount,
    nightsBetween(input.arrivalDate, input.departureDate)
  );
  const refund = paid.minus(penalty);
  return {
    policy,
    withinFreeWindow: false,
    penaltyAmount: num(penalty),
    refundSuggested: num(refund.isNegative() ? D(0) : refund),
    currency,
  };
};
