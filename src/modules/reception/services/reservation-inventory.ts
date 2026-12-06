import { Prisma } from "@prisma/client";
import { randomInt } from "node:crypto";
import { HttpError } from "@core/middlewares/error.middleware";
import { localDateKey, resolveTimezone } from "@core/utils/timezone";
import { DAY_MS, dateKeyOf, reservationFolio } from "./reservation-rules";

type Tx = Prisma.TransactionClient;

/**
 * Reservas que ocupan una habitación en el rango [arrival, departure):
 * las confirmadas y las que están dentro del hotel siempre, y los apartados
 * (`PENDING`) solo mientras su `holdExpiresAt` siga vigente. Es UNA sola regla
 * para el traslape del alta/apartado, el check-in y las habitaciones libres.
 */
export const occupancyWhere = (
  roomId: string,
  arrival: Date,
  departure: Date,
  excludeId?: string
): Prisma.ReservationWhereInput => ({
  roomId,
  ...(excludeId ? { id: { not: excludeId } } : {}),
  arrivalDate: { lt: departure },
  departureDate: { gt: arrival },
  OR: [
    { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
    { status: "PENDING", holdExpiresAt: { gt: new Date() } },
  ],
});

/** Misma semántica que `occupancyWhere`, pero por tipo de habitación (con o sin habitación asignada). */
export const typeOccupancyWhere = (
  roomTypeId: string,
  arrival: Date,
  departure: Date,
  excludeId?: string
): Prisma.ReservationWhereInput => ({
  roomTypeId,
  ...(excludeId ? { id: { not: excludeId } } : {}),
  arrivalDate: { lt: departure },
  departureDate: { gt: arrival },
  OR: [
    { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
    { status: "PENDING", holdExpiresAt: { gt: new Date() } },
  ],
});

/** Habitaciones vendibles: activas y fuera de mantenimiento / fuera de servicio. */
export const SELLABLE_ROOM_WHERE: Prisma.HotelRoomWhereInput = {
  active: true,
  status: { notIn: ["OUT_OF_SERVICE", "MAINTENANCE"] },
};

/** Candado de la fila del tipo: serializa las ventas del mismo tipo (toma ANTES que el de habitación). */
export const lockRoomType = async (tx: Tx, roomTypeId: string): Promise<void> => {
  await tx.$queryRaw`SELECT "id" FROM "hotel_room_types" WHERE "id" = ${roomTypeId} FOR UPDATE`;
};

/** Noches (días de calendario) del rango [from, to). */
export const nightsOf = (from: Date, to: Date): Date[] => {
  const result: Date[] = [];
  for (let t = from.getTime(); t < to.getTime(); t += DAY_MS) result.push(new Date(t));
  return result;
};

export interface NightAvailability {
  date: string;
  sold: number;
  capacity: number;
}

export interface TypeAvailability {
  available: boolean;
  /** Primera noche sin disponibilidad (`YYYY-MM-DD`). */
  soldOutNight: string | null;
  nights: NightAvailability[];
}

/**
 * ÚNICA regla de disponibilidad por tipo: por cada noche de [from, to),
 * `vendidas` (reservas que ocupan, tengan o no habitación) debe ser menor que
 * `capacidad` = min(habitaciones vendibles del tipo, cupo vigente del tipo).
 * La usan el alta/edición, el apartado, la confirmación, el walk-in, las
 * habitaciones libres y la cotización.
 */
export const typeAvailability = async (
  db: Tx,
  roomTypeId: string,
  from: Date,
  to: Date,
  excludeId?: string
): Promise<TypeAvailability> => {
  const [rooms, quotas, reservations] = await Promise.all([
    db.hotelRoom.count({ where: { typeId: roomTypeId, ...SELLABLE_ROOM_WHERE } }),
    db.roomTypeQuota.findMany({
      where: { roomTypeId, startDate: { lt: to }, endDate: { gte: from } },
      select: { startDate: true, endDate: true, maxRooms: true },
    }),
    db.reservation.findMany({
      where: typeOccupancyWhere(roomTypeId, from, to, excludeId),
      select: { arrivalDate: true, departureDate: true },
    }),
  ]);

  const nights = nightsOf(from, to).map((night): NightAvailability => {
    const time = night.getTime();
    const sold = reservations.filter(
      (r) => r.arrivalDate.getTime() <= time && r.departureDate.getTime() > time
    ).length;
    const quotaLimits = quotas
      .filter((q) => q.startDate.getTime() <= time && q.endDate.getTime() >= time)
      .map((q) => q.maxRooms);
    const capacity = Math.min(rooms, ...quotaLimits);
    return { date: dateKeyOf(night), sold, capacity };
  });
  const soldOut = nights.find((n) => n.sold >= n.capacity);
  return { available: !soldOut, soldOutNight: soldOut?.date ?? null, nights };
};

/** 409 `ROOM_TYPE_SOLD_OUT` (con la primera noche agotada) si el tipo no tiene lugar en todo el rango. */
export const assertTypeAvailable = async (
  tx: Tx,
  roomTypeId: string,
  from: Date,
  to: Date,
  excludeId?: string
): Promise<void> => {
  const availability = await typeAvailability(tx, roomTypeId, from, to, excludeId);
  if (!availability.available) {
    throw new HttpError(409, "ROOM_TYPE_SOLD_OUT", { night: availability.soldOutNight }, {
      soldOutNight: availability.soldOutNight,
    });
  }
};

/** Candado de la habitación (la reserva y el walk-in no pueden tomar la misma a la vez). */
export const lockRoomRow = async (tx: Tx, roomId: string, requireActive = true) => {
  await tx.$queryRaw`SELECT "id" FROM "hotel_rooms" WHERE "id" = ${roomId} FOR UPDATE`;
  const room = await tx.hotelRoom.findUnique({
    where: { id: roomId },
    select: { id: true, number: true, typeId: true, active: true, status: true },
  });
  if (!room || (requireActive && !room.active)) throw new HttpError(404, "ROOM_NOT_FOUND");
  return room;
};

/** Código de pase de 6 dígitos que no usa ninguna otra reserva. */
export const generatePassCode = async (tx: Tx): Promise<string> => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    const taken = await tx.reservation.findUnique({
      where: { passCode: code },
      select: { id: true },
    });
    if (!taken) return code;
  }
  throw new HttpError(409, "CONCURRENT_UPDATE");
};

/** Folio `PN-00001`: incremento atómico en `document_sequences` (tipo RESERVATION, año local). */
export const nextReservationFolio = async (tx: Tx): Promise<string> => {
  const year = Number(localDateKey(new Date(), resolveTimezone()).slice(0, 4));
  const rows = await tx.$queryRaw<Array<{ last: number }>>`
    INSERT INTO document_sequences ("type", "year", "last", "updatedAt")
    VALUES ('RESERVATION', ${year}, 1, now())
    ON CONFLICT ("type", "year") DO UPDATE SET "last" = document_sequences."last" + 1, "updatedAt" = now()
    RETURNING "last"
  `;
  return reservationFolio(Number(rows[0]?.last ?? 1));
};
