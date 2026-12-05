import { Prisma, type PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import {
  filterDayRange,
  filterEnum,
  filterText,
  orderByOf,
  type ITDataTableFetchParams,
  type ITDataTableResponse,
} from "@core/utils/table";
import { assertDateKey, localDateKey, resolveTimezone } from "@core/utils/timezone";
import { broadcastReservationEvent } from "@core/services/ably";
import { serializable } from "@modules/inventory/services/transaction";
import type {
  AvailableRoomRow,
  ReceptionDashboard,
  ReservationCancelInput,
  ReservationCheckInInput,
  ReservationCreateInput,
  ReservationDetail,
  ReservationHoldInput,
  ReservationRow,
  ReservationStatusValue,
  ReservationUpdateInput,
  RoomTypeOption,
} from "../models/entity/reception.entity";
import { RESERVATION_STATUSES } from "../models/entity/reception.entity";
import {
  assertGuests,
  assertHoldMinutes,
  assertStay,
  dateKeyOf,
  dateOnly,
  nightsBetween,
  reservationFolio,
  totalAmountOf,
} from "./reservation-rules";

type Tx = Prisma.TransactionClient;

/** Relaciones que se devuelven en la fila/detalle de una reserva. */
const reservationInclude = {
  room: { select: { id: true, number: true, type: { select: { name: true } } } },
  roomType: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
} as const satisfies Prisma.ReservationInclude;

type ReservationWithRefs = Prisma.ReservationGetPayload<{ include: typeof reservationInclude }>;

/** Fila de la tabla/dashboard (contrato `ReservationRow`). */
const toRow = (reservation: ReservationWithRefs): ReservationRow => ({
  id: reservation.id,
  folio: reservation.folio,
  status: reservation.status,
  guestName: reservation.guestName,
  guestEmail: reservation.guestEmail,
  guestPhone: reservation.guestPhone,
  adults: reservation.adults,
  children: reservation.children,
  arrivalDate: dateKeyOf(reservation.arrivalDate),
  departureDate: dateKeyOf(reservation.departureDate),
  nights: nightsBetween(reservation.arrivalDate, reservation.departureDate),
  nightlyRate: Number(reservation.nightlyRate),
  totalAmount: Number(reservation.totalAmount),
  room: reservation.room
    ? { id: reservation.room.id, number: reservation.room.number, type: reservation.room.type.name }
    : null,
  roomType: reservation.roomType
    ? { id: reservation.roomType.id, name: reservation.roomType.name }
    : null,
  holdExpiresAt: reservation.holdExpiresAt?.toISOString() ?? null,
  createdAt: reservation.createdAt.toISOString(),
});

const toDetail = (reservation: ReservationWithRefs): ReservationDetail => ({
  ...toRow(reservation),
  guestDocument: reservation.guestDocument,
  channel: reservation.channel,
  notes: reservation.notes,
  createdBy: reservation.createdBy
    ? { id: reservation.createdBy.id, name: reservation.createdBy.name }
    : null,
  checkedInAt: reservation.checkedInAt?.toISOString() ?? null,
  checkedOutAt: reservation.checkedOutAt?.toISOString() ?? null,
  cancelledAt: reservation.cancelledAt?.toISOString() ?? null,
  cancelReason: reservation.cancelReason,
  updatedAt: reservation.updatedAt.toISOString(),
});

/** Estados desde los que se puede editar, cancelar o hacer check-in. */
const EDITABLE_STATUSES: ReservationStatusValue[] = ["PENDING", "CONFIRMED"];

const assertEditable = (status: ReservationStatusValue): void => {
  if (!EDITABLE_STATUSES.includes(status)) throw new HttpError(409, "RESERVATION_LOCKED");
};

/**
 * Reservas que ocupan una habitación en el rango [arrival, departure):
 * las confirmadas y las que están dentro del hotel siempre, y los apartados
 * (`PENDING`) solo mientras su `holdExpiresAt` siga vigente. Es UNA sola regla
 * para el traslape del alta/apartado, el check-in y las habitaciones libres.
 */
const occupancyWhere = (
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

/** Evento de Ably con los datos que necesita la pantalla para refrescar y avisar. */
const eventOf = (reservation: ReservationDetail, actorId: string | null) => ({
  actorId,
  reservationId: reservation.id,
  folio: reservation.folio,
  status: reservation.status,
  guestName: reservation.guestName,
  roomId: reservation.room?.id ?? null,
  roomNumber: reservation.room?.number ?? null,
  arrivalDate: reservation.arrivalDate,
  departureDate: reservation.departureDate,
});

export class ReceptionService {
  /** Último barrido de apartados vencidos (throttle por proceso). */
  private lastSweep = 0;

  constructor(private readonly db: PrismaClient = prismaClient) {}

  // ── Reservas ────────────────────────────────────────────────────────────────

  async table(
    params: ITDataTableFetchParams
  ): Promise<ITDataTableResponse<ReservationRow>> {
    await this.sweepExpiredHolds();

    const filters = params.filters;
    const folio = filterText(filters, "folio");
    const guest = filterText(filters, "guest");
    const status = filterEnum(filters, "status", RESERVATION_STATUSES);
    const arrivalDate = filterDayRange(filters, "arrivalDate");
    const departureDate = filterDayRange(filters, "departureDate");
    const room = filterText(filters, "room");

    const where: Prisma.ReservationWhereInput = {
      ...(folio ? { folio } : {}),
      ...(status ? { status } : {}),
      ...(arrivalDate ? { arrivalDate } : {}),
      ...(departureDate ? { departureDate } : {}),
      ...(guest
        ? { OR: [{ guestName: guest }, { guestPhone: guest }, { guestEmail: guest }] }
        : {}),
      ...(room ? { room: { is: { number: room } } } : {}),
    };

    const orderBy = orderByOf(
      params.sort,
      {
        folio: "folio",
        guest: "guestName",
        arrivalDate: "arrivalDate",
        departureDate: "departureDate",
        status: "status",
        room: (direction) => ({ room: { number: direction } }),
        totalAmount: "totalAmount",
        createdAt: "createdAt",
      },
      [{ createdAt: "desc" }]
    );

    const [total, rows] = await this.db.$transaction([
      this.db.reservation.count({ where }),
      this.db.reservation.findMany({
        where,
        include: reservationInclude,
        orderBy: orderBy as Prisma.ReservationOrderByWithRelationInput[],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);

    return { data: rows.map(toRow), total };
  }

  async getById(id: string): Promise<ReservationDetail> {
    await this.sweepExpiredHolds();
    const reservation = await this.db.reservation.findUnique({
      where: { id },
      include: reservationInclude,
    });
    if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    return toDetail(reservation);
  }

  async create(input: ReservationCreateInput, actorId: string): Promise<ReservationDetail> {
    const arrival = dateOnly(input.arrivalDate);
    const departure = dateOnly(input.departureDate);
    const nights = assertStay(arrival, departure);
    const adults = input.adults ?? 1;
    const children = input.children ?? 0;
    const roomType = input.roomTypeId
      ? await this.roomTypeOrThrow(input.roomTypeId)
      : null;
    assertGuests(adults, children, roomType?.capacity);

    const holdMinutes = input.holdMinutes ?? null;
    if (holdMinutes != null) {
      if (!input.roomId) throw new HttpError(422, "RESERVATION_HOLD_ROOM_REQUIRED");
      assertHoldMinutes(holdMinutes);
    }

    const totalAmount = totalAmountOf(input.nightlyRate, nights);

    const detail = await serializable(this.db, async (tx) => {
      const folio = await this.nextFolio(tx);
      const room = input.roomId ? await this.lockRoom(tx, input.roomId) : null;
      if (room) await this.assertRoomFree(tx, room.id, arrival, departure);

      const created = await tx.reservation.create({
        data: {
          folio,
          guestName: input.guestName,
          guestEmail: input.guestEmail ?? null,
          guestPhone: input.guestPhone ?? null,
          guestDocument: input.guestDocument ?? null,
          adults,
          children,
          arrivalDate: arrival,
          departureDate: departure,
          roomTypeId: input.roomTypeId ?? room?.typeId ?? null,
          roomId: room?.id ?? null,
          nightlyRate: input.nightlyRate,
          totalAmount,
          status: holdMinutes != null ? "PENDING" : "CONFIRMED",
          holdExpiresAt:
            holdMinutes != null ? new Date(Date.now() + holdMinutes * 60_000) : null,
          channel: input.channel ?? null,
          notes: input.notes ?? null,
          createdById: actorId,
        },
        include: reservationInclude,
      });
      return toDetail(created);
    });

    void broadcastReservationEvent({
      type: holdMinutes != null ? "HELD" : "CREATED",
      ...eventOf(detail, actorId),
    });
    return detail;
  }

  async update(
    id: string,
    input: ReservationUpdateInput,
    actorId: string
  ): Promise<ReservationDetail> {
    const existing = await this.db.reservation.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    assertEditable(existing.status);

    const arrivalKey = input.arrivalDate ?? dateKeyOf(existing.arrivalDate);
    const departureKey = input.departureDate ?? dateKeyOf(existing.departureDate);
    const arrival = dateOnly(arrivalKey);
    const departure = dateOnly(departureKey);
    const nights = assertStay(arrival, departure);

    const adults = input.adults ?? existing.adults;
    const children = input.children ?? existing.children;
    const roomTypeId =
      input.roomTypeId !== undefined ? input.roomTypeId : existing.roomTypeId;
    const roomType = roomTypeId ? await this.roomTypeOrThrow(roomTypeId) : null;
    assertGuests(adults, children, roomType?.capacity);

    const nightlyRate = input.nightlyRate ?? Number(existing.nightlyRate);
    const totalAmount = totalAmountOf(nightlyRate, nights);

    const detail = await serializable(this.db, async (tx) => {
      // Si la reserva ya tiene habitación y cambian las fechas, el traslape se
      // vuelve a revisar: mover la estancia no puede pisar otra reserva.
      if (existing.roomId && (arrivalKey !== dateKeyOf(existing.arrivalDate) || departureKey !== dateKeyOf(existing.departureDate))) {
        await this.assertRoomFree(tx, existing.roomId, arrival, departure, id);
      }
      const updated = await tx.reservation.update({
        where: { id },
        data: {
          guestName: input.guestName ?? existing.guestName,
          guestEmail:
            input.guestEmail !== undefined ? input.guestEmail : existing.guestEmail,
          guestPhone:
            input.guestPhone !== undefined ? input.guestPhone : existing.guestPhone,
          guestDocument:
            input.guestDocument !== undefined
              ? input.guestDocument
              : existing.guestDocument,
          adults,
          children,
          arrivalDate: arrival,
          departureDate: departure,
          roomTypeId: roomTypeId ?? null,
          nightlyRate,
          totalAmount,
          channel: input.channel !== undefined ? input.channel : existing.channel,
          notes: input.notes !== undefined ? input.notes : existing.notes,
        },
        include: reservationInclude,
      });
      return toDetail(updated);
    });

    void broadcastReservationEvent({ type: "UPDATED", ...eventOf(detail, actorId) });
    return detail;
  }

  /**
   * Aparta una habitación para una reserva PENDING (o extiende su apartado).
   * Toma el candado de la habitación y revisa el traslape dentro de Serializable:
   * dos apartados simultáneos de la misma habitación no pueden ganar los dos.
   */
  async hold(
    id: string,
    input: ReservationHoldInput,
    actorId: string
  ): Promise<ReservationDetail> {
    const minutes = assertHoldMinutes(input.minutes ?? 15);

    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (reservation.status !== "PENDING") throw new HttpError(409, "RESERVATION_LOCKED");

      const room = await this.lockRoom(tx, input.roomId);
      await this.assertRoomFree(
        tx,
        room.id,
        reservation.arrivalDate,
        reservation.departureDate,
        reservation.id
      );

      const updated = await tx.reservation.update({
        where: { id },
        data: {
          roomId: room.id,
          roomTypeId: reservation.roomTypeId ?? room.typeId,
          holdExpiresAt: new Date(Date.now() + minutes * 60_000),
        },
        include: reservationInclude,
      });
      return toDetail(updated);
    });

    void broadcastReservationEvent({ type: "HELD", ...eventOf(detail, actorId) });
    return detail;
  }

  /** Convierte el apartado en reserva confirmada (pago aprobado). */
  async confirm(id: string, actorId: string): Promise<ReservationDetail> {
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (reservation.status !== "PENDING") throw new HttpError(409, "RESERVATION_LOCKED");

      // El apartado pudo vencer: si otra reserva ya tomó la habitación, no se confirma.
      if (reservation.roomId) {
        await this.assertRoomFree(
          tx,
          reservation.roomId,
          reservation.arrivalDate,
          reservation.departureDate,
          reservation.id
        );
      }

      const updated = await tx.reservation.update({
        where: { id },
        data: { status: "CONFIRMED", holdExpiresAt: null },
        include: reservationInclude,
      });
      return toDetail(updated);
    });

    void broadcastReservationEvent({ type: "CONFIRMED", ...eventOf(detail, actorId) });
    return detail;
  }

  /**
   * Check-in: usa la habitación ya apartada o la que elija recepción. Exige que
   * esté `AVAILABLE` y sin otra reserva activa con traslape. Todo corre en una
   * transacción Serializable con candado de la habitación.
   */
  async checkIn(
    id: string,
    input: ReservationCheckInInput,
    actorId: string
  ): Promise<ReservationDetail> {
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      assertEditable(reservation.status);

      const roomId = input.roomId ?? reservation.roomId;
      if (!roomId) throw new HttpError(422, "RESERVATION_ROOM_REQUIRED");

      const room = await this.lockRoom(tx, roomId);
      await this.assertRoomFree(
        tx,
        room.id,
        reservation.arrivalDate,
        reservation.departureDate,
        reservation.id
      );
      if (room.status !== "AVAILABLE") throw new HttpError(409, "ROOM_NOT_AVAILABLE");

      const updated = await tx.reservation.update({
        where: { id },
        data: {
          status: "CHECKED_IN",
          roomId: room.id,
          roomTypeId: reservation.roomTypeId ?? room.typeId,
          holdExpiresAt: null,
          checkedInAt: new Date(),
        },
        include: reservationInclude,
      });
      await tx.hotelRoom.update({ where: { id: room.id }, data: { status: "OCCUPIED" } });
      await tx.hotelRoomStatusChange.create({
        data: {
          roomId: room.id,
          from: room.status,
          to: "OCCUPIED",
          userId: actorId,
          notes: `Check-in ${reservation.folio}`,
        },
      });
      return toDetail(updated);
    });

    void broadcastReservationEvent({ type: "CHECKED_IN", ...eventOf(detail, actorId) });
    return detail;
  }

  /** Check-out: solo desde `CHECKED_IN`; la habitación queda `CLEANING`. */
  async checkOut(id: string, actorId: string): Promise<ReservationDetail> {
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (reservation.status !== "CHECKED_IN") {
        throw new HttpError(409, "RESERVATION_LOCKED");
      }

      const updated = await tx.reservation.update({
        where: { id },
        data: { status: "CHECKED_OUT", checkedOutAt: new Date() },
        include: reservationInclude,
      });

      if (reservation.roomId) {
        const room = await tx.hotelRoom.findUnique({
          where: { id: reservation.roomId },
          select: { id: true, status: true },
        });
        if (room && room.status !== "CLEANING") {
          await tx.hotelRoom.update({
            where: { id: room.id },
            data: { status: "CLEANING" },
          });
          await tx.hotelRoomStatusChange.create({
            data: {
              roomId: room.id,
              from: room.status,
              to: "CLEANING",
              userId: actorId,
              notes: `Check-out ${reservation.folio}`,
            },
          });
        }
      }
      return toDetail(updated);
    });

    void broadcastReservationEvent({ type: "CHECKED_OUT", ...eventOf(detail, actorId) });
    return detail;
  }

  async cancel(
    id: string,
    input: ReservationCancelInput,
    actorId: string
  ): Promise<ReservationDetail> {
    const existing = await this.db.reservation.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    assertEditable(existing.status);

    const updated = await this.db.reservation.update({
      where: { id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        cancelReason: input.reason ?? null,
        holdExpiresAt: null,
      },
      include: reservationInclude,
    });
    const detail = toDetail(updated);
    void broadcastReservationEvent({ type: "CANCELLED", ...eventOf(detail, actorId) });
    return detail;
  }

  // ── Catálogos ───────────────────────────────────────────────────────────────

  /** Catálogo activo de tipos de habitación (alta de reservas). */
  async roomTypes(): Promise<RoomTypeOption[]> {
    return this.db.hotelRoomType.findMany({
      where: { active: true },
      select: { id: true, name: true, capacity: true },
      orderBy: { name: "asc" },
    });
  }

  // ── Tablero y habitaciones ──────────────────────────────────────────────────

  /** Tablero del día: llegadas, salidas, en casa y ocupación de habitaciones. */
  async dashboard(dateKey?: string | null): Promise<ReceptionDashboard> {
    await this.sweepExpiredHolds();

    const tz = resolveTimezone();
    const date = dateKey ? assertDateKey(dateKey) : localDateKey(new Date(), tz);
    const day = dateOnly(date);

    const [arrivals, departures, inHouse, totalRooms, availableRooms, occupiedRooms] =
      await this.db.$transaction([
        this.db.reservation.findMany({
          where: {
            status: { in: ["PENDING", "CONFIRMED"] },
            arrivalDate: day,
          },
          include: reservationInclude,
          orderBy: { guestName: "asc" },
        }),
        this.db.reservation.findMany({
          where: { status: "CHECKED_IN", departureDate: day },
          include: reservationInclude,
          orderBy: { guestName: "asc" },
        }),
        this.db.reservation.findMany({
          where: { status: "CHECKED_IN" },
          include: reservationInclude,
          orderBy: { guestName: "asc" },
        }),
        this.db.hotelRoom.count({ where: { active: true } }),
        this.db.hotelRoom.count({ where: { active: true, status: "AVAILABLE" } }),
        this.db.hotelRoom.count({ where: { active: true, status: "OCCUPIED" } }),
      ]);

    return {
      date,
      counts: {
        arrivals: arrivals.length,
        departures: departures.length,
        inHouse: inHouse.length,
        availableRooms,
        occupiedRooms,
        totalRooms,
      },
      arrivals: arrivals.map(toRow),
      departures: departures.map(toRow),
      inHouse: inHouse.map(toRow),
    };
  }

  /** Habitaciones `AVAILABLE` sin reserva activa que traslape el rango pedido. */
  async availableRooms(from?: string | null, to?: string | null): Promise<AvailableRoomRow[]> {
    await this.sweepExpiredHolds();

    const fromKey = from ? assertDateKey(from) : null;
    const toKey = to ? assertDateKey(to) : null;
    const fromDate = fromKey ? dateOnly(fromKey) : null;
    const toDate = toKey ? dateOnly(toKey) : null;
    if (fromDate && toDate && fromDate >= toDate) throw new HttpError(400, "INVALID_RANGE");

    const where: Prisma.HotelRoomWhereInput = {
      active: true,
      status: "AVAILABLE",
      ...(fromDate || toDate
        ? {
            NOT: {
              reservations: {
                some: {
                  ...(fromDate ? { departureDate: { gt: fromDate } } : {}),
                  ...(toDate ? { arrivalDate: { lt: toDate } } : {}),
                  OR: [
                    { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
                    { status: "PENDING", holdExpiresAt: { gt: new Date() } },
                  ],
                },
              },
            },
          }
        : {}),
    };

    const rooms = await this.db.hotelRoom.findMany({
      where,
      orderBy: { number: "asc" },
      select: {
        id: true,
        number: true,
        type: { select: { id: true, name: true, capacity: true } },
        zone: { select: { id: true, name: true } },
      },
    });

    return rooms.map((room) => ({
      id: room.id,
      number: room.number,
      type: { id: room.type.id, name: room.type.name },
      zone: { id: room.zone.id, name: room.zone.name },
      capacity: room.type.capacity,
    }));
  }

  // ── Internos ────────────────────────────────────────────────────────────────

  /** Toma el candado de la habitación (evita dos apartados simultáneos). */
  private async lockRoom(tx: Tx, roomId: string) {
    await tx.$queryRaw`SELECT "id" FROM "hotel_rooms" WHERE "id" = ${roomId} FOR UPDATE`;
    const room = await tx.hotelRoom.findUnique({
      where: { id: roomId },
      select: { id: true, number: true, typeId: true, active: true, status: true },
    });
    if (!room || !room.active) throw new HttpError(404, "ROOM_NOT_FOUND");
    return room;
  }

  /** 409 `ROOM_TAKEN` si otra reserva activa traslapa el rango en esa habitación. */
  private async assertRoomFree(
    tx: Tx,
    roomId: string,
    arrival: Date,
    departure: Date,
    excludeId?: string
  ): Promise<void> {
    const overlap = await tx.reservation.count({
      where: occupancyWhere(roomId, arrival, departure, excludeId),
    });
    if (overlap > 0) throw new HttpError(409, "ROOM_TAKEN");
  }

  /**
   * Barrido perezoso de apartados vencidos: los PENDING con `holdExpiresAt`
   * pasado pasan a EXPIRED y dejan de bloquear la habitación. Se corre al leer
   * (tabla, detalle, tablero y disponibilidad) con un throttle por proceso;
   * publica un evento por cada uno para que las pantallas se refresquen.
   */
  private async sweepExpiredHolds(): Promise<void> {
    const now = Date.now();
    if (now - this.lastSweep < 5_000) return;
    this.lastSweep = now;

    const expired = await this.db.reservation.findMany({
      where: { status: "PENDING", holdExpiresAt: { lte: new Date(now) } },
      include: reservationInclude,
    });
    if (expired.length === 0) return;

    for (const reservation of expired) {
      const result = await this.db.reservation.updateMany({
        where: { id: reservation.id, status: "PENDING" },
        data: { status: "EXPIRED" },
      });
      if (result.count === 0) continue;
      void broadcastReservationEvent({
        type: "EXPIRED",
        actorId: null,
        reservationId: reservation.id,
        folio: reservation.folio,
        status: "EXPIRED",
        guestName: reservation.guestName,
        roomId: reservation.roomId,
        roomNumber: reservation.room?.number ?? null,
        arrivalDate: dateKeyOf(reservation.arrivalDate),
        departureDate: dateKeyOf(reservation.departureDate),
      });
    }
  }

  private async roomTypeOrThrow(id: string) {
    const roomType = await this.db.hotelRoomType.findUnique({
      where: { id },
      select: { id: true, name: true, capacity: true, active: true },
    });
    if (!roomType || !roomType.active) {
      throw new HttpError(404, "RESERVATION_ROOM_TYPE_NOT_FOUND");
    }
    return roomType;
  }

  /** Folio `PN-00001`: incremento atómico en `document_sequences` (tipo RESERVATION, año local). */
  private async nextFolio(tx: Tx): Promise<string> {
    const year = Number(localDateKey(new Date(), resolveTimezone()).slice(0, 4));
    const rows = await tx.$queryRaw<Array<{ last: number }>>`
      INSERT INTO document_sequences ("type", "year", "last", "updatedAt")
      VALUES ('RESERVATION', ${year}, 1, now())
      ON CONFLICT ("type", "year") DO UPDATE SET "last" = document_sequences."last" + 1, "updatedAt" = now()
      RETURNING "last"
    `;
    return reservationFolio(Number(rows[0]?.last ?? 1));
  }
}
