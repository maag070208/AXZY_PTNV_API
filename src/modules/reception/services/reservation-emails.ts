import { systemLanguage } from "@core/i18n";
import { enqueueEmail } from "@core/services/email-queue";
import { reservationCancelledEmail, reservationConfirmedEmail } from "@core/services/email-templates";
import { logger } from "@core/utils/logger";
import type { ReservationDetail } from "../models/entity/reception.entity";

const money = (amount: number, currency: string): string =>
  `${amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

/**
 * Correos al huésped (best-effort): se llaman DESPUÉS del commit y nunca lanzan,
 * para no bloquear ni fallar la operación de recepción.
 */
export const sendReservationConfirmedEmail = async (detail: ReservationDetail): Promise<void> => {
  if (!detail.guestEmail || detail.status !== "CONFIRMED") return;
  try {
    const language = await systemLanguage();
    const { subject, html } = reservationConfirmedEmail({
      language,
      folio: detail.folio,
      arrival: detail.arrivalDate,
      departure: detail.departureDate,
      roomType: detail.roomType?.name ?? null,
      nights: detail.nights,
      total: money(detail.totalAmount, detail.currency),
      passCode: detail.passCode,
      policy: detail.cancellationPolicy,
    });
    await enqueueEmail({
      to: detail.guestEmail,
      subject,
      html,
      action: "reception.reservation.confirmed",
      entityType: "Reservation",
      entityId: detail.id,
    });
  } catch (err) {
    logger.error(`[reception] confirmation email failed: ${String(err)}`);
  }
};

export const sendReservationCancelledEmail = async (detail: ReservationDetail, penalty: number): Promise<void> => {
  if (!detail.guestEmail) return;
  try {
    const language = await systemLanguage();
    const { subject, html } = reservationCancelledEmail({
      language,
      folio: detail.folio,
      arrival: detail.arrivalDate,
      departure: detail.departureDate,
      roomType: detail.roomType?.name ?? null,
      penalty: penalty > 0 ? money(penalty, detail.currency) : null,
    });
    await enqueueEmail({
      to: detail.guestEmail,
      subject,
      html,
      action: "reception.reservation.cancelled",
      entityType: "Reservation",
      entityId: detail.id,
    });
  } catch (err) {
    logger.error(`[reception] cancellation email failed: ${String(err)}`);
  }
};
