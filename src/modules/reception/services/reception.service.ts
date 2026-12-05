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
import {
  assertDateKey,
  localDateKey,
  resolveTimezone,
} from "@core/utils/timezone";
import { serializable } from "@modules/inventory/services/transaction";
import type {
  AvailableRoomRow,
  ReceptionDashboard,
  ReservationCancelInput,
  ReservationCheckInInput,
  ReservationCreateInput,
  ReservationDetail,
  ReservationRow,
  ReservationStatusValue,
  ReservationUpdateInput,
  RoomTypeOption,
} from "../models/entity/reception.entity";
import {
  ACTIVE_RESERVATION_STATUSES,
  RESERVATION_STATUSES,
} from "../models/entity/reception.entity";
import {
  assertGuests,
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

export class ReceptionService {
  constructor(private readonly db: PrismaClient = prismaClient) {}

  // ── Reservas ────────────────────────────────────────────────────────────────

  async table(
    params: ITDataTableFetchParams
  ): Promise<ITDataTableResponse<ReservationRow>> {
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

    const totalAmount = totalAmountOf(input.nightlyRate, nights);

    return serializable(this.db, async (tx) => {
      const folio = await this.nextFolio(tx);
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
          roomTypeId: input.roomTypeId ?? null,
          nightlyRate: input.nightlyRate,
          totalAmount,
          channel: input.channel ?? null,
          notes: input.notes ?? null,
          createdById: actorId,
        },
        include: reservationInclude,
      });
      return toDetail(created);
    });
  }

  async update(id: string, input: ReservationUpdateInput): Promise<ReservationDetail> {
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

    const updated = await this.db.reservation.update({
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
  }

  /**
   * Check-in: exige una habitación activa `AVAILABLE` y sin otra reserva
   * activa con traslape de fechas. El traslape se revisa ANTES del estado de la
   * habitación para responder `ROOM_TAKEN` cuando la toma otra reserva.
   * Todo corre en una transacción Serializable: dos check-in simultáneos a la
   * misma habitación no pueden ganar los dos.
   */
  async checkIn(
    id: string,
    input: ReservationCheckInInput,
    actorId: string
  ): Promise<ReservationDetail> {
    return serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      assertEditable(reservation.status);

      const room = await tx.hotelRoom.findUnique({
        where: { id: input.roomId },
        select: { id: true, number: true, status: true, active: true },
      });
      if (!room || !room.active) throw new HttpError(404, "ROOM_NOT_FOUND");

      const overlap = await tx.reservation.count({
        where: {
          roomId: room.id,
          status: { in: [...ACTIVE_RESERVATION_STATUSES] },
          id: { not: reservation.id },
          arrivalDate: { lt: reservation.departureDate },
          departureDate: { gt: reservation.arrivalDate },
        },
      });
      if (overlap > 0) throw new HttpError(409, "ROOM_TAKEN");
      if (room.status !== "AVAILABLE") throw new HttpError(409, "ROOM_NOT_AVAILABLE");

      const updated = await tx.reservation.update({
        where: { id },
        data: {
          status: "CHECKED_IN",
          roomId: room.id,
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
  }

  /** Check-out: solo desde `CHECKED_IN`; la habitación queda `CLEANING`. */
  async checkOut(id: string, actorId: string): Promise<ReservationDetail> {
    return serializable(this.db, async (tx) => {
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
        if (room) {
          if (room.status !== "CLEANING") {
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
      }
      return toDetail(updated);
    });
  }

  async cancel(id: string, input: ReservationCancelInput): Promise<ReservationDetail> {
    const existing = await this.db.reservation.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    assertEditable(existing.status);

    const updated = await this.db.reservation.update({
      where: { id },
      data: {
        status: "CANCELLED",
        cancelledAt: new Date(),
        cancelReason: input.reason ?? null,
      },
      include: reservationInclude,
    });
    return toDetail(updated);
  }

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
                  status: { in: [...ACTIVE_RESERVATION_STATUSES] },
                  ...(fromDate ? { departureDate: { gt: fromDate } } : {}),
                  ...(toDate ? { arrivalDate: { lt: toDate } } : {}),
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
