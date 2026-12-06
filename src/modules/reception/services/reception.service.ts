import { randomInt } from "node:crypto";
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
import { openCleaningTask } from "@modules/hotel-store/services/housekeeping.service";
import { inspectionRequiredIn } from "@modules/hotel-store/services/rooms.service";
import type {
  AvailableRoomRow,
  CompanionInput,
  EarlyCheckInInput,
  LateCheckoutInput,
  MoveRoomInput,
  NoShowInput,
  ReceptionDashboard,
  ReservationEventRow,
  ReservationGuestRow,
  ReservationPass,
  WalkInInput,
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
  DAY_MS,
  LATE_CHECKOUT_PATTERN,
  maxCompanions,
  dateKeyOf,
  dateOnly,
  nightsBetween,
  reservationFolio,
  totalAmountOf,
} from "./reservation-rules";
import { recordReservationEvent } from "./reservation-events";
import { D, num } from "./money";
import { balancesOf } from "./reception-account";
import { currentSummary } from "./cash-session";
import { addChargeTx, recordPaymentTx } from "./reception-payments.service";

type Tx = Prisma.TransactionClient;

/** Relaciones que se devuelven en la fila/detalle de una reserva. */
const reservationInclude = {
  room: { select: { id: true, number: true, type: { select: { name: true } } } },
  roomType: { select: { id: true, name: true } },
  createdBy: { select: { id: true, name: true } },
} as const satisfies Prisma.ReservationInclude;

/** Detalle: además de las relaciones de la fila, los acompañantes. */
const detailInclude = {
  ...reservationInclude,
  guests: { orderBy: { createdAt: "asc" } },
} as const satisfies Prisma.ReservationInclude;

type ReservationWithRefs = Prisma.ReservationGetPayload<{ include: typeof reservationInclude }>;
type ReservationWithGuests = Prisma.ReservationGetPayload<{ include: typeof detailInclude }>;

const toGuest = (guest: ReservationWithGuests["guests"][number]): ReservationGuestRow => ({
  id: guest.id,
  reservationId: guest.reservationId,
  fullName: guest.fullName,
  document: guest.document,
  isMinor: guest.isMinor,
  createdAt: guest.createdAt.toISOString(),
});

/** Fila de la tabla/dashboard (contrato `ReservationRow`). */
const toRow = (reservation: ReservationWithRefs, balance: number): ReservationRow => ({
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
  currency: reservation.currency,
  balance,
  room: reservation.room
    ? { id: reservation.room.id, number: reservation.room.number, type: reservation.room.type.name }
    : null,
  roomType: reservation.roomType
    ? { id: reservation.roomType.id, name: reservation.roomType.name }
    : null,
  holdExpiresAt: reservation.holdExpiresAt?.toISOString() ?? null,
  createdAt: reservation.createdAt.toISOString(),
});

const toDetail = (reservation: ReservationWithGuests, balance: number): ReservationDetail => ({
  ...toRow(reservation, balance),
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
  passCode: reservation.passCode,
  earlyCheckIn: reservation.earlyCheckIn,
  lateCheckOutTime: reservation.lateCheckOutTime,
  noShowAt: reservation.noShowAt?.toISOString() ?? null,
  noShowReason: reservation.noShowReason,
  guests: reservation.guests.map(toGuest),
  updatedAt: reservation.updatedAt.toISOString(),
});

/** Detalle con el saldo de la cuenta (fórmula única de `balancesOf`). */
const detailOf = async (db: Tx, reservation: ReservationWithGuests): Promise<ReservationDetail> => {
  const balances = await balancesOf(db, [reservation]);
  return toDetail(reservation, num(balances.get(reservation.id) ?? D(0)));
};

/** Filas de reservas con su saldo (una sola consulta agregada para todas). */
const rowsOf = async (db: Tx, reservations: ReservationWithRefs[]): Promise<ReservationRow[]> => {
  const balances = await balancesOf(db, reservations);
  return reservations.map((r) => toRow(r, num(balances.get(r.id) ?? D(0))));
};

/** Estados desde los que se puede editar, cancelar o hacer check-in. */
const EDITABLE_STATUSES: ReservationStatusValue[] = ["PENDING", "CONFIRMED"];

/** Estados con la reserva viva (aún sin cerrar). */
const ACTIVE_STATUSES: ReservationStatusValue[] = ["PENDING", "CONFIRMED", "CHECKED_IN"];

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

    return { data: await rowsOf(this.db, rows), total };
  }

  async getById(id: string): Promise<ReservationDetail> {
    await this.sweepExpiredHolds();
    const reservation = await this.db.reservation.findUnique({
      where: { id },
      include: detailInclude,
    });
    if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    return detailOf(this.db, reservation);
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
          currency: input.currency ?? "MXN",
          status: holdMinutes != null ? "PENDING" : "CONFIRMED",
          holdExpiresAt:
            holdMinutes != null ? new Date(Date.now() + holdMinutes * 60_000) : null,
          channel: input.channel ?? null,
          notes: input.notes ?? null,
          createdById: actorId,
          passCode: await this.generatePassCode(tx),
        },
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: created.id,
        type: holdMinutes != null ? "HELD" : "CREATED",
        actorId,
        detail: { room: room?.number ?? null, channel: input.channel ?? null },
      });
      return detailOf(tx, created);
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
    const currency = input.currency ?? existing.currency;

    const detail = await serializable(this.db, async (tx) => {
      // Con cobros o cargos la moneda queda fija: los abonos ya se convirtieron a ella.
      if (currency !== existing.currency) {
        const [payments, charges] = await Promise.all([
          tx.reservationPayment.count({ where: { reservationId: id } }),
          tx.reservationCharge.count({ where: { reservationId: id } }),
        ]);
        if (payments + charges > 0) throw new HttpError(409, "RESERVATION_CURRENCY_LOCKED");
      }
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
          currency,
          channel: input.channel !== undefined ? input.channel : existing.channel,
          notes: input.notes !== undefined ? input.notes : existing.notes,
        },
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "UPDATED",
        actorId,
        detail: { fields: Object.keys(input) },
      });
      return detailOf(tx, updated);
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
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "HELD",
        actorId,
        detail: { room: room.number, minutes },
      });
      return detailOf(tx, updated);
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
        include: detailInclude,
      });
      await recordReservationEvent(tx, { reservationId: id, type: "CONFIRMED", actorId });
      return detailOf(tx, updated);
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
        include: detailInclude,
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
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "CHECKED_IN",
        actorId,
        detail: { room: room.number },
      });
      return detailOf(tx, updated);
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

      // Sin saldo pendiente no hay salida: la cuenta se cobra antes del check-out.
      const balance = (await balancesOf(tx, [reservation])).get(reservation.id) ?? D(0);
      if (balance.greaterThan(0)) {
        throw new HttpError(409, "RESERVATION_BALANCE_DUE", {}, {
          balance: num(balance),
          currency: reservation.currency,
        });
      }

      const updated = await tx.reservation.update({
        where: { id },
        data: { status: "CHECKED_OUT", checkedOutAt: new Date() },
        include: detailInclude,
      });

      if (reservation.roomId) {
        const room = await tx.hotelRoom.findUnique({
          where: { id: reservation.roomId },
          select: { id: true, status: true, typeId: true, zoneId: true },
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
        if (room) await this.openCheckoutTask(tx, room);
      }
      await recordReservationEvent(tx, { reservationId: id, type: "CHECKED_OUT", actorId });
      return detailOf(tx, updated);
    });

    void broadcastReservationEvent({ type: "CHECKED_OUT", ...eventOf(detail, actorId) });
    return detail;
  }

  async cancel(
    id: string,
    input: ReservationCancelInput,
    actorId: string
  ): Promise<ReservationDetail> {
    const detail = await serializable(this.db, async (tx) => {
      const existing = await tx.reservation.findUnique({ where: { id } });
      if (!existing) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      assertEditable(existing.status);

      const updated = await tx.reservation.update({
        where: { id },
        data: {
          status: "CANCELLED",
          cancelledAt: new Date(),
          cancelReason: input.reason ?? null,
          holdExpiresAt: null,
        },
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "CANCELLED",
        actorId,
        detail: { reason: input.reason ?? null },
      });
      return detailOf(tx, updated);
    });
    void broadcastReservationEvent({ type: "CANCELLED", ...eventOf(detail, actorId) });
    return detail;
  }

  // ── Mostrador (fase 1) ─────────────────────────────────────────────────────

  /**
   * Walk-in: crea la reserva de hoy y la deja CHECKED_IN en la misma transacción
   * (habitación OCCUPIED). Con `payment` el cobro inicial se registra en la misma transacción.
   */
  async walkIn(
    input: WalkInInput,
    actorId: string,
    idempotencyKey?: string
  ): Promise<ReservationDetail> {
    if (input.payment && !idempotencyKey) throw new HttpError(400, "INVALID_IDEMPOTENCY_KEY");
    // Repetir el walk-in con cobro (misma clave) devuelve la reserva ya creada.
    if (input.payment && idempotencyKey) {
      const previous = await this.db.reservationPayment.findUnique({
        where: { idempotencyKey },
        select: { createdById: true, reservationId: true },
      });
      if (previous) {
        if (previous.createdById !== actorId) throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED");
        return this.loadDetail(previous.reservationId);
      }
    }
    const arrival = dateOnly(localDateKey(new Date(), resolveTimezone()));
    const departure = dateOnly(input.departureDate);
    const nights = assertStay(arrival, departure);
    assertGuests(input.adults, input.children, null);
    const companions = input.companions ?? [];
    if (companions.length > maxCompanions(input.adults, input.children)) {
      throw new HttpError(422, "RESERVATION_GUESTS_EXCEEDED");
    }
    const totalAmount = totalAmountOf(input.nightlyRate, nights);

    const detail = await serializable(this.db, async (tx) => {
      const folio = await this.nextFolio(tx);
      const room = await this.lockRoom(tx, input.roomId);
      await this.assertRoomFree(tx, room.id, arrival, departure);
      if (room.status !== "AVAILABLE") throw new HttpError(409, "ROOM_NOT_AVAILABLE");

      const created = await tx.reservation.create({
        data: {
          folio,
          guestName: input.guestName,
          guestEmail: input.guestEmail ?? null,
          guestPhone: input.guestPhone ?? null,
          guestDocument: input.guestDocument ?? null,
          adults: input.adults,
          children: input.children,
          arrivalDate: arrival,
          departureDate: departure,
          roomTypeId: room.typeId,
          roomId: room.id,
          nightlyRate: input.nightlyRate,
          totalAmount,
          currency: input.currency ?? "MXN",
          status: "CHECKED_IN",
          checkedInAt: new Date(),
          channel: "WALK_IN",
          notes: input.notes ?? null,
          createdById: actorId,
          guests: {
            create: companions.map((c: CompanionInput) => ({
              fullName: c.fullName,
              document: c.document ?? null,
              isMinor: c.isMinor ?? false,
            })),
          },
        },
        include: detailInclude,
      });
      await tx.hotelRoom.update({ where: { id: room.id }, data: { status: "OCCUPIED" } });
      await tx.hotelRoomStatusChange.create({
        data: {
          roomId: room.id,
          from: room.status,
          to: "OCCUPIED",
          userId: actorId,
          notes: `Walk-in ${folio}`,
        },
      });
      await recordReservationEvent(tx, {
        reservationId: created.id,
        type: "CREATED",
        actorId,
        detail: { walkIn: true, room: room.number },
      });
      await recordReservationEvent(tx, {
        reservationId: created.id,
        type: "CHECKED_IN",
        actorId,
        detail: { room: room.number, walkIn: true },
      });
      if (input.payment && idempotencyKey) {
        await recordPaymentTx(tx, {
          reservationId: created.id,
          input: input.payment,
          key: idempotencyKey,
          actorId,
        });
      }
      return detailOf(tx, created);
    });

    void broadcastReservationEvent({ type: "CHECKED_IN", ...eventOf(detail, actorId) });
    if (input.payment) {
      void broadcastReservationEvent({ type: "PAYMENT_RECORDED", ...eventOf(detail, actorId) });
    }
    return detail;
  }

  // ── Acompañantes ───────────────────────────────────────────────────────────

  async listGuests(reservationId: string): Promise<ReservationGuestRow[]> {
    const reservation = await this.db.reservation.findUnique({
      where: { id: reservationId },
      select: { id: true, guests: { orderBy: { createdAt: "asc" } } },
    });
    if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    return reservation.guests.map(toGuest);
  }

  async addGuest(
    reservationId: string,
    input: CompanionInput,
    actorId: string
  ): Promise<ReservationGuestRow> {
    const guest = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (!ACTIVE_STATUSES.includes(reservation.status)) {
        throw new HttpError(409, "RESERVATION_LOCKED");
      }
      const current = await tx.reservationGuest.count({ where: { reservationId } });
      if (current + 1 > maxCompanions(reservation.adults, reservation.children)) {
        throw new HttpError(422, "RESERVATION_GUESTS_EXCEEDED");
      }
      const created = await tx.reservationGuest.create({
        data: {
          reservationId,
          fullName: input.fullName,
          document: input.document ?? null,
          isMinor: input.isMinor ?? false,
        },
      });
      await recordReservationEvent(tx, {
        reservationId,
        type: "GUEST_ADDED",
        actorId,
        detail: { fullName: created.fullName, isMinor: created.isMinor },
      });
      return created;
    });
    await this.announceUpdated(reservationId, actorId);
    return toGuest(guest);
  }

  async removeGuest(reservationId: string, guestId: string, actorId: string): Promise<void> {
    await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id: reservationId } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (!ACTIVE_STATUSES.includes(reservation.status)) {
        throw new HttpError(409, "RESERVATION_LOCKED");
      }
      const guest = await tx.reservationGuest.findFirst({ where: { id: guestId, reservationId } });
      if (!guest) throw new HttpError(404, "RESERVATION_GUEST_NOT_FOUND");
      await tx.reservationGuest.delete({ where: { id: guestId } });
      await recordReservationEvent(tx, {
        reservationId,
        type: "GUEST_REMOVED",
        actorId,
        detail: { fullName: guest.fullName },
      });
    });
    await this.announceUpdated(reservationId, actorId);
  }

  // ── No-show, cambio de habitación y marcas ─────────────────────────────────

  /** No-show: solo PENDING/CONFIRMED que ya debieron llegar; libera la habitación. */
  async noShow(id: string, input: NoShowInput, actorId: string): Promise<ReservationDetail> {
    const today = dateOnly(localDateKey(new Date(), resolveTimezone()));
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (!EDITABLE_STATUSES.includes(reservation.status)) {
        throw new HttpError(409, "RESERVATION_INVALID_STATUS");
      }
      if (reservation.arrivalDate.getTime() > today.getTime()) {
        throw new HttpError(422, "RESERVATION_NOT_DUE");
      }
      const updated = await tx.reservation.update({
        where: { id },
        data: {
          status: "NO_SHOW",
          noShowAt: new Date(),
          noShowReason: input.reason ?? null,
          holdExpiresAt: null,
        },
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "NO_SHOW",
        actorId,
        detail: { reason: input.reason ?? null },
      });
      return detailOf(tx, updated);
    });
    void broadcastReservationEvent({ type: "NO_SHOW", ...eventOf(detail, actorId) });
    return detail;
  }

  /**
   * Cambia la reserva de habitación. Candado de ambas habitaciones en orden de
   * id. Si ya está CHECKED_IN: la nueva debe estar AVAILABLE; la anterior pasa a
   * CLEANING con tarea CHECKOUT y la nueva a OCCUPIED.
   */
  async moveRoom(id: string, input: MoveRoomInput, actorId: string): Promise<ReservationDetail> {
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (!ACTIVE_STATUSES.includes(reservation.status)) {
        throw new HttpError(409, "RESERVATION_INVALID_STATUS");
      }
      if (reservation.roomId === input.roomId) throw new HttpError(422, "SAME_ROOM");

      const locked = await this.lockRoomsOrdered(
        tx,
        reservation.roomId ? [reservation.roomId, input.roomId] : [input.roomId],
        [input.roomId]
      );
      const target = locked.get(input.roomId)!;
      const previous = reservation.roomId ? (locked.get(reservation.roomId) ?? null) : null;

      await this.assertRoomFree(
        tx,
        target.id,
        reservation.arrivalDate,
        reservation.departureDate,
        reservation.id
      );

      // El tipo de la habitación nueva debe caber a todos los huéspedes.
      const targetType = await tx.hotelRoomType.findUnique({
        where: { id: target.typeId },
        select: { capacity: true },
      });
      assertGuests(reservation.adults, reservation.children, targetType?.capacity);

      const checkedIn = reservation.status === "CHECKED_IN";
      if (checkedIn && target.status !== "AVAILABLE") {
        throw new HttpError(409, "ROOM_NOT_AVAILABLE");
      }

      const updated = await tx.reservation.update({
        where: { id },
        data: { roomId: target.id, roomTypeId: target.typeId },
        include: detailInclude,
      });

      if (checkedIn) {
        await tx.hotelRoom.update({ where: { id: target.id }, data: { status: "OCCUPIED" } });
        await tx.hotelRoomStatusChange.create({
          data: {
            roomId: target.id,
            from: target.status,
            to: "OCCUPIED",
            userId: actorId,
            notes: `Move ${reservation.folio}`,
          },
        });
        if (previous) {
          if (previous.status !== "CLEANING") {
            await tx.hotelRoom.update({ where: { id: previous.id }, data: { status: "CLEANING" } });
            await tx.hotelRoomStatusChange.create({
              data: {
                roomId: previous.id,
                from: previous.status,
                to: "CLEANING",
                userId: actorId,
                notes: `Move ${reservation.folio}`,
              },
            });
          }
          const zone = await tx.hotelRoom.findUnique({
            where: { id: previous.id },
            select: { zoneId: true },
          });
          if (zone) {
            await this.openCheckoutTask(tx, {
              id: previous.id,
              typeId: previous.typeId,
              zoneId: zone.zoneId,
            });
          }
        }
      }

      await recordReservationEvent(tx, {
        reservationId: id,
        type: "ROOM_MOVED",
        actorId,
        detail: {
          fromRoom: previous?.number ?? null,
          toRoom: target.number,
          fromRoomId: previous?.id ?? null,
          toRoomId: target.id,
          reason: input.reason ?? null,
        },
      });
      return detailOf(tx, updated);
    });
    void broadcastReservationEvent({ type: "ROOM_MOVED", ...eventOf(detail, actorId) });
    return detail;
  }

  /** Marca de early check-in; con `chargeAmount` crea el cargo en la misma transacción. */
  async setEarlyCheckIn(
    id: string,
    input: EarlyCheckInInput,
    actorId: string
  ): Promise<ReservationDetail> {
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (!ACTIVE_STATUSES.includes(reservation.status)) {
        throw new HttpError(409, "RESERVATION_INVALID_STATUS");
      }
      const updated = await tx.reservation.update({
        where: { id },
        data: { earlyCheckIn: input.enabled },
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "EARLY_CHECK_IN",
        actorId,
        detail: { enabled: input.enabled },
      });
      if (input.enabled && input.chargeAmount && input.chargeAmount > 0) {
        await addChargeTx(tx, {
          reservationId: id,
          input: {
            type: "EARLY_CHECK_IN",
            description: "Check-in anticipado",
            unitAmount: input.chargeAmount,
          },
          actorId,
        });
      }
      return detailOf(tx, updated);
    });
    void broadcastReservationEvent({ type: "UPDATED", ...eventOf(detail, actorId) });
    return detail;
  }

  /** Marca de late check-out "HH:mm"; con `chargeAmount` crea el cargo en la misma transacción. */
  async setLateCheckout(
    id: string,
    input: LateCheckoutInput,
    actorId: string
  ): Promise<ReservationDetail> {
    if (input.time !== null && !LATE_CHECKOUT_PATTERN.test(input.time)) {
      throw new HttpError(422, "VALIDATION_ERROR");
    }
    const detail = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (reservation.status !== "CONFIRMED" && reservation.status !== "CHECKED_IN") {
        throw new HttpError(409, "RESERVATION_INVALID_STATUS");
      }
      const updated = await tx.reservation.update({
        where: { id },
        data: { lateCheckOutTime: input.time },
        include: detailInclude,
      });
      await recordReservationEvent(tx, {
        reservationId: id,
        type: "LATE_CHECK_OUT",
        actorId,
        detail: { time: input.time },
      });
      if (input.time !== null && input.chargeAmount && input.chargeAmount > 0) {
        await addChargeTx(tx, {
          reservationId: id,
          input: {
            type: "LATE_CHECK_OUT",
            description: `Check-out tardío ${input.time}`,
            unitAmount: input.chargeAmount,
          },
          actorId,
        });
      }
      return detailOf(tx, updated);
    });
    void broadcastReservationEvent({ type: "UPDATED", ...eventOf(detail, actorId) });
    return detail;
  }

  // ── Pase exprés ────────────────────────────────────────────────────────────

  /** Genera (o regenera) el código del pase; la reserva debe estar activa antes del check-in. */
  async issuePass(id: string, actorId: string): Promise<ReservationPass> {
    const { pass, detailId } = await serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({ where: { id } });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      if (!EDITABLE_STATUSES.includes(reservation.status)) {
        throw new HttpError(409, "RESERVATION_INVALID_STATUS");
      }
      const code = await this.generatePassCode(tx);
      await tx.reservation.update({ where: { id }, data: { passCode: code } });
      await recordReservationEvent(tx, { reservationId: id, type: "PASS_ISSUED", actorId });
      return {
        detailId: id,
        pass: {
          code,
          folio: reservation.folio,
          validFrom: dateKeyOf(reservation.arrivalDate),
          validTo: dateKeyOf(reservation.departureDate),
        } satisfies ReservationPass,
      };
    });
    await this.announceUpdated(detailId, actorId);
    return pass;
  }

  /**
   * Reserva de un pase. 404 si no existe; 410 si existe pero hoy no se puede
   * hacer check-in con ella (estado, fechas o apartado vencido).
   */
  async getPass(code: string): Promise<ReservationDetail> {
    await this.sweepExpiredHolds();
    const reservation = /^\d{6}$/.test(code)
      ? await this.db.reservation.findUnique({ where: { passCode: code }, include: detailInclude })
      : null;
    if (!reservation) throw new HttpError(404, "PASS_NOT_FOUND");

    const today = dateOnly(localDateKey(new Date(), resolveTimezone())).getTime();
    const statusOk =
      reservation.status === "CONFIRMED" ||
      (reservation.status === "PENDING" &&
        reservation.holdExpiresAt != null &&
        reservation.holdExpiresAt.getTime() > Date.now());
    const datesOk =
      reservation.arrivalDate.getTime() <= today && today < reservation.departureDate.getTime();
    if (!statusOk || !datesOk) throw new HttpError(410, "PASS_EXPIRED");
    return detailOf(this.db, reservation);
  }

  /** Historial de la reserva, el más reciente primero. */
  async events(id: string): Promise<ReservationEventRow[]> {
    const reservation = await this.db.reservation.findUnique({ where: { id }, select: { id: true } });
    if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    const rows = await this.db.reservationEvent.findMany({
      where: { reservationId: id },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      include: { actor: { select: { id: true, name: true } } },
    });
    return rows.map((row) => ({
      id: row.id,
      type: row.type,
      detail: row.detail,
      actor: row.actor ? { id: row.actor.id, name: row.actor.name } : null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /** Avisa por Ably que la reserva cambió (huéspedes, marcas, pase). */
  private async announceUpdated(reservationId: string, actorId: string): Promise<void> {
    const detail = await this.loadDetail(reservationId);
    void broadcastReservationEvent({ type: "UPDATED", ...eventOf(detail, actorId) });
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
  async dashboard(dateKey: string | null | undefined, actorId: string): Promise<ReceptionDashboard> {
    await this.sweepExpiredHolds();

    const tz = resolveTimezone();
    const date = dateKey ? assertDateKey(dateKey) : localDateKey(new Date(), tz);
    const day = dateOnly(date);

    const dayEnd = new Date(day.getTime() + DAY_MS);

    const [
      arrivals,
      departures,
      inHouse,
      totalRooms,
      availableRooms,
      occupiedRooms,
      cleaningRooms,
      readyRooms,
      roomList,
      tasks,
    ] = await this.db.$transaction([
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
        this.db.hotelRoom.count({ where: { active: true, status: "CLEANING" } }),
        // Lista para vender: AVAILABLE y sin ocupación activa en el día.
        this.db.hotelRoom.count({
          where: {
            active: true,
            status: "AVAILABLE",
            NOT: {
              reservations: {
                some: {
                  arrivalDate: { lt: dayEnd },
                  departureDate: { gt: day },
                  OR: [
                    { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
                    { status: "PENDING", holdExpiresAt: { gt: new Date() } },
                  ],
                },
              },
            },
          },
        }),
        this.db.hotelRoom.findMany({
          where: { active: true },
          orderBy: { number: "asc" },
          select: {
            id: true,
            number: true,
            status: true,
            type: { select: { name: true } },
            zone: { select: { name: true } },
            reservations: {
              where: { status: "CHECKED_IN" },
              take: 1,
              orderBy: { checkedInAt: "desc" },
              select: { id: true, folio: true, guestName: true, departureDate: true },
            },
          },
        }),
        // Tareas de limpieza sin terminar (las atrasadas también cuentan).
        this.db.hotelHousekeepingTask.findMany({
          where: { status: { in: ["PENDING", "IN_PROGRESS"] } },
          orderBy: [{ date: "asc" }],
          select: {
            id: true,
            status: true,
            cleaningType: true,
            room: { select: { number: true } },
            assignedTo: { select: { id: true, name: true } },
          },
        }),
      ]);

    const [arrivalRows, departureRows, inHouseRows, cashSession] = await Promise.all([
      rowsOf(this.db, arrivals),
      rowsOf(this.db, departures),
      rowsOf(this.db, inHouse),
      currentSummary(this.db, actorId),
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
        cleaningRooms,
        readyRooms,
        balanceDue: inHouseRows.filter((r) => r.balance > 0).length,
      },
      cashSession,
      arrivals: arrivalRows,
      departures: departureRows,
      inHouse: inHouseRows,
      rooms: roomList.map((room) => {
        const stay = room.reservations[0];
        return {
          id: room.id,
          number: room.number,
          type: room.type.name,
          zone: room.zone.name,
          status: room.status,
          reservation: stay
            ? {
                id: stay.id,
                folio: stay.folio,
                guestName: stay.guestName,
                departureDate: dateKeyOf(stay.departureDate),
              }
            : null,
        };
      }),
      housekeeping: tasks.map((task) => ({
        id: task.id,
        roomNumber: task.room.number,
        status: task.status,
        cleaningType: task.cleaningType,
        assignedTo: task.assignedTo
          ? { id: task.assignedTo.id, name: task.assignedTo.name }
          : null,
      })),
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
  private async lockRoom(tx: Tx, roomId: string, requireActive = true) {
    await tx.$queryRaw`SELECT "id" FROM "hotel_rooms" WHERE "id" = ${roomId} FOR UPDATE`;
    const room = await tx.hotelRoom.findUnique({
      where: { id: roomId },
      select: { id: true, number: true, typeId: true, active: true, status: true },
    });
    if (!room || (requireActive && !room.active)) throw new HttpError(404, "ROOM_NOT_FOUND");
    return room;
  }

  /**
   * Candado de varias habitaciones en orden de id: dos operaciones que toquen
   * las mismas habitaciones las toman en el mismo orden y no se bloquean en cruz.
   */
  private async lockRoomsOrdered(tx: Tx, roomIds: string[], activeIds: string[]) {
    const locked = new Map<string, Awaited<ReturnType<ReceptionService["lockRoom"]>>>();
    for (const id of [...new Set(roomIds)].sort()) {
      locked.set(id, await this.lockRoom(tx, id, activeIds.includes(id)));
    }
    return locked;
  }

  /** Código de pase de 6 dígitos que no usa ninguna otra reserva. */
  private async generatePassCode(tx: Tx): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const taken = await tx.reservation.findUnique({
        where: { passCode: code },
        select: { id: true },
      });
      if (!taken) return code;
    }
    throw new HttpError(409, "CONCURRENT_UPDATE");
  }

  /**
   * Tarea de limpieza CHECKOUT de la habitación, en la misma transacción. Si ya
   * hay una abierta no se duplica (el check-out no debe fallar por eso).
   */
  private async openCheckoutTask(
    tx: Tx,
    room: { id: string; typeId: string; zoneId: string }
  ): Promise<void> {
    const open = await tx.hotelHousekeepingTask.findFirst({
      where: { roomId: room.id, status: { in: ["PENDING", "IN_PROGRESS"] } },
      select: { id: true },
    });
    if (open) return;
    await openCleaningTask(tx, room, "CHECKOUT", (r) => inspectionRequiredIn(tx, r));
  }

  /** Detalle sin barrido (para respuestas tras una escritura). */
  private async loadDetail(id: string): Promise<ReservationDetail> {
    const reservation = await this.db.reservation.findUnique({
      where: { id },
      include: detailInclude,
    });
    if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    return detailOf(this.db, reservation);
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
      // El cambio de estado y su evento van en la misma transacción.
      const changed = await this.db.$transaction(async (tx) => {
        const result = await tx.reservation.updateMany({
          where: { id: reservation.id, status: "PENDING" },
          data: { status: "EXPIRED" },
        });
        if (result.count === 0) return false;
        await recordReservationEvent(tx, {
          reservationId: reservation.id,
          type: "EXPIRED",
          actorId: null,
        });
        return true;
      });
      if (!changed) continue;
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
