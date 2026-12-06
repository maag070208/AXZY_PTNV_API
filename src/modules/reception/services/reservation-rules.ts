import { HttpError } from "@core/middlewares/error.middleware";

/** Milisegundos de un día: las fechas de estancia son días de calendario. */
export const DAY_MS = 86_400_000;

/** Convierte un día de calendario `YYYY-MM-DD` al `Date` UTC que usa `@db.Date`. */
export const dateOnly = (dateKey: string): Date => new Date(`${dateKey}T00:00:00.000Z`);

/** Día de calendario (`YYYY-MM-DD`) de una columna `@db.Date` leída de Prisma. */
export const dateKeyOf = (value: Date): string => value.toISOString().slice(0, 10);

/** Noches entre dos días de calendario (la salida no cuenta como noche). */
export const nightsBetween = (arrival: Date, departure: Date): number =>
  Math.round((departure.getTime() - arrival.getTime()) / DAY_MS);

/** Total de la estancia: noches × tarifa por noche, redondeado a centavos. */
export const totalAmountOf = (nightlyRate: number, nights: number): number =>
  Math.round(nightlyRate * nights * 100) / 100;

/**
 * Regla del contrato: `departureDate > arrivalDate` y la estancia no puede
 * pasar de 60 noches. Devuelve las noches (nunca 0) o 422.
 */
export const assertStay = (arrival: Date, departure: Date): number => {
  const nights = nightsBetween(arrival, departure);
  if (nights < 1 || nights > 60) throw new HttpError(422, "RESERVATION_DATES_INVALID");
  return nights;
};

/**
 * Adultos ≥ 1 y, si la reserva tiene tipo de habitación, los huéspedes totales
 * no pueden pasar su capacidad.
 */
export const assertGuests = (
  adults: number,
  children: number,
  capacity: number | null | undefined
): void => {
  if (adults < 1) throw new HttpError(422, "RESERVATION_GUESTS_INVALID");
  if (capacity != null && adults + children > capacity) {
    throw new HttpError(422, "RESERVATION_GUESTS_INVALID");
  }
};

/**
 * Vigencia del apartado en minutos: entero entre 1 y 120. El apartado vencido
 * libera la habitación (el barrido lo marca EXPIRED).
 */
export const assertHoldMinutes = (minutes: number): number => {
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 120) {
    throw new HttpError(422, "RESERVATION_HOLD_INVALID");
  }
  return minutes;
};

/** Folio del contrato: `PN-00001` (5 dígitos, consecutivo por año). */
export const reservationFolio = (sequence: number): string =>
  `PN-${String(sequence).padStart(5, "0")}`;

/** Hora "HH:mm" (24 h) del late check-out. */
export const LATE_CHECKOUT_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Máximo de acompañantes: huéspedes totales menos el titular. */
export const maxCompanions = (adults: number, children: number): number =>
  Math.max(0, adults + children - 1);
