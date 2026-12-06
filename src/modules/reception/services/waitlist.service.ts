import { Prisma, type PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import {
  filterDayRange,
  filterEnum,
  filterId,
  filterText,
  orderByOf,
  type ITDataTableFetchParams,
  type ITDataTableResponse,
} from "@core/utils/table";
import { localDateKey, resolveTimezone } from "@core/utils/timezone";
import { broadcastReservationEvent } from "@core/services/ably";
import { logger } from "@core/utils/logger";
import { serializable } from "@modules/inventory/services/transaction";
import { NotificationService } from "@modules/notifications/services/notification.service";
import {
  WAITLIST_STATUSES,
  type WaitlistInput,
  type WaitlistRow,
} from "../models/entity/reception-rates.entity";
import { assertGuests, assertStay, dateKeyOf, dateOnly, nightsBetween } from "./reservation-rules";
import {
  SELLABLE_ROOM_WHERE,
  generatePassCode,
  lockRoomRow,
  lockRoomType,
  nextReservationFolio,
  occupancyWhere,
  typeAvailability,
} from "./reservation-inventory";
import { applicableRates, priceManual, priceWithRate } from "./reservation-pricing";
import { recordReservationEvent } from "./reservation-events";
import { getSettings } from "./reception-settings";

type Tx = Prisma.TransactionClient;

const entryInclude = {
  roomType: { select: { id: true, name: true } },
  reservation: { select: { id: true, folio: true, status: true } },
} as const satisfies Prisma.WaitlistEntryInclude;

type EntryWithRefs = Prisma.WaitlistEntryGetPayload<{ include: typeof entryInclude }>;

const toRow = (entry: EntryWithRefs): WaitlistRow => ({
  id: entry.id,
  status: entry.status,
  roomType: { id: entry.roomType.id, name: entry.roomType.name },
  arrivalDate: dateKeyOf(entry.arrivalDate),
  departureDate: dateKeyOf(entry.departureDate),
  nights: nightsBetween(entry.arrivalDate, entry.departureDate),
  guestName: entry.guestName,
  guestPhone: entry.guestPhone,
  guestEmail: entry.guestEmail,
  adults: entry.adults,
  children: entry.children,
  notes: entry.notes,
  reservation: entry.reservation
    ? { id: entry.reservation.id, folio: entry.reservation.folio, status: entry.reservation.status }
    : null,
  offerExpiresAt: entry.offerExpiresAt?.toISOString() ?? null,
  createdAt: entry.createdAt.toISOString(),
});

/** Máximo de ofertas encadenadas por disparo (una liberación puede abrir varios lugares). */
const MAX_OFFERS_PER_RELEASE = 20;

interface OfferResult {
  reservationId: string;
  folio: string;
  guestName: string;
  guestEmail: string | null;
  roomType: string;
  roomId: string;
  roomNumber: string;
  arrivalDate: string;
  departureDate: string;
  expiresAt: Date;
}

export class WaitlistService {
  private readonly notifications: NotificationService;

  constructor(private readonly db: PrismaClient = prismaClient) {
    this.notifications = new NotificationService(db);
  }

  async table(params: ITDataTableFetchParams): Promise<ITDataTableResponse<WaitlistRow>> {
    const filters = params.filters;
    const status = filterEnum(filters, "status", WAITLIST_STATUSES);
    const roomType = filterId(filters, "roomType");
    const guest = filterText(filters, "guest");
    const arrivalDate = filterDayRange(filters, "arrivalDate");

    const where: Prisma.WaitlistEntryWhereInput = {
      ...(status ? { status } : {}),
      ...(roomType ? { roomTypeId: roomType } : {}),
      ...(arrivalDate ? { arrivalDate } : {}),
      ...(guest
        ? { OR: [{ guestName: guest }, { guestPhone: guest }, { guestEmail: guest }] }
        : {}),
    };
    const orderBy = orderByOf(
      params.sort,
      {
        createdAt: "createdAt",
        arrivalDate: "arrivalDate",
        guest: "guestName",
        status: "status",
        roomType: (direction) => ({ roomType: { name: direction } }),
      },
      [{ createdAt: "desc" }]
    );

    const [total, rows] = await this.db.$transaction([
      this.db.waitlistEntry.count({ where }),
      this.db.waitlistEntry.findMany({
        where,
        include: entryInclude,
        orderBy: orderBy as Prisma.WaitlistEntryOrderByWithRelationInput[],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);
    return { data: rows.map(toRow), total };
  }

  /** Contadores del tablero: en espera y ofrecidas. */
  async counts(): Promise<{ waiting: number; offered: number }> {
    const [waiting, offered] = await this.db.$transaction([
      this.db.waitlistEntry.count({ where: { status: "WAITING" } }),
      this.db.waitlistEntry.count({ where: { status: "OFFERED" } }),
    ]);
    return { waiting, offered };
  }

  async create(input: WaitlistInput, actorId: string): Promise<WaitlistRow> {
    const arrival = dateOnly(input.arrivalDate);
    const departure = dateOnly(input.departureDate);
    assertStay(arrival, departure);
    const today = dateOnly(localDateKey(new Date(), resolveTimezone()));
    if (arrival.getTime() < today.getTime()) throw new HttpError(422, "RESERVATION_DATES_INVALID");

    const roomType = await this.db.hotelRoomType.findUnique({
      where: { id: input.roomTypeId },
      select: { id: true, capacity: true, active: true },
    });
    if (!roomType || !roomType.active) throw new HttpError(404, "RESERVATION_ROOM_TYPE_NOT_FOUND");
    const adults = input.adults ?? 1;
    const children = input.children ?? 0;
    assertGuests(adults, children, roomType.capacity);

    const entry = await this.db.waitlistEntry.create({
      data: {
        roomTypeId: input.roomTypeId,
        arrivalDate: arrival,
        departureDate: departure,
        guestName: input.guestName,
        guestPhone: input.guestPhone ?? null,
        guestEmail: input.guestEmail ?? null,
        adults,
        children,
        notes: input.notes ?? null,
        createdById: actorId,
      },
      include: entryInclude,
    });
    return toRow(entry);
  }

  async cancel(id: string, actorId: string): Promise<WaitlistRow> {
    const { entry, releasedType } = await serializable(this.db, async (tx) => {
      const current = await tx.waitlistEntry.findUnique({
        where: { id },
        include: { reservation: { select: { id: true, status: true } } },
      });
      if (!current) throw new HttpError(404, "WAITLIST_NOT_FOUND");
      if (current.status !== "WAITING" && current.status !== "OFFERED") {
        throw new HttpError(409, "WAITLIST_INVALID_STATUS");
      }
      let released: string | null = null;
      // Una oferta vigente suelta su apartado: la reserva PENDING se cancela.
      if (current.status === "OFFERED" && current.reservation?.status === "PENDING") {
        await tx.reservation.update({
          where: { id: current.reservation.id },
          data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: "WAITLIST_CANCELLED", holdExpiresAt: null },
        });
        await recordReservationEvent(tx, {
          reservationId: current.reservation.id,
          type: "CANCELLED",
          actorId,
          detail: { reason: "WAITLIST_CANCELLED" },
        });
        released = current.roomTypeId;
      }
      const updated = await tx.waitlistEntry.update({
        where: { id },
        data: { status: "CANCELLED" },
        include: entryInclude,
      });
      return { entry: updated, releasedType: released };
    });
    if (releasedType) await this.afterRelease([releasedType]);
    return toRow(entry);
  }

  /**
   * Se liberó inventario de estos tipos (cancelación, no-show, apartado vencido,
   * cambio de fechas/tipo, cupo): concilia las ofertas caídas y ofrece lo liberado
   * al primer WAITING que ya quepa. Corre DESPUÉS del commit que liberó, con su
   * propia transacción Serializable, y NUNCA lanza: la operación original ya quedó.
   */
  async afterRelease(roomTypeIds: Array<string | null | undefined>): Promise<void> {
    const ids = [...new Set(roomTypeIds.filter((id): id is string => !!id))];
    for (const roomTypeId of ids) {
      try {
        await this.reconcile(roomTypeId);
        for (let i = 0; i < MAX_OFFERS_PER_RELEASE; i++) {
          const offer = await this.offerNext(roomTypeId);
          if (!offer) break;
          await this.announce(offer);
        }
      } catch (err) {
        logger.error(`[waitlist] offering failed for room type ${roomTypeId}: ${String(err)}`);
      }
    }
  }

  /** Ofertas cuya reserva ya cambió: confirmada → BOOKED; cancelada/vencida/no-show → EXPIRED. */
  private async reconcile(roomTypeId: string): Promise<void> {
    await this.db.waitlistEntry.updateMany({
      where: {
        roomTypeId,
        status: "OFFERED",
        reservation: { is: { status: { in: ["EXPIRED", "CANCELLED", "NO_SHOW"] } } },
      },
      data: { status: "EXPIRED" },
    });
    await this.db.waitlistEntry.updateMany({
      where: {
        roomTypeId,
        status: "OFFERED",
        reservation: { is: { status: { in: ["CONFIRMED", "CHECKED_IN", "CHECKED_OUT"] } } },
      },
      data: { status: "BOOKED" },
    });
  }

  /** Ofrece al primer WAITING (por antigüedad) que ya tenga lugar en el tipo y una habitación libre. */
  private async offerNext(roomTypeId: string): Promise<OfferResult | null> {
    const settings = await getSettings(this.db);
    return serializable(this.db, async (tx) => {
      await lockRoomType(tx, roomTypeId);
      const today = dateOnly(localDateKey(new Date(), resolveTimezone()));
      const waiting = await tx.waitlistEntry.findMany({
        where: { roomTypeId, status: "WAITING" },
        orderBy: { createdAt: "asc" },
        include: { roomType: { select: { id: true, name: true } } },
      });

      for (const entry of waiting) {
        // Una llegada que ya pasó no se puede ofrecer.
        if (entry.arrivalDate.getTime() < today.getTime()) {
          await tx.waitlistEntry.update({ where: { id: entry.id }, data: { status: "EXPIRED" } });
          continue;
        }
        const availability = await typeAvailability(tx, roomTypeId, entry.arrivalDate, entry.departureDate);
        if (!availability.available) continue;

        const room = await this.freeRoom(tx, roomTypeId, entry.arrivalDate, entry.departureDate);
        if (!room) continue;

        return this.createOffer(tx, entry, room, settings.waitlistHoldMinutes);
      }
      return null;
    });
  }

  /** Primera habitación vendible del tipo sin reserva activa que traslape la estancia (con su candado). */
  private async freeRoom(tx: Tx, roomTypeId: string, arrival: Date, departure: Date) {
    const candidates = await tx.hotelRoom.findMany({
      where: {
        typeId: roomTypeId,
        ...SELLABLE_ROOM_WHERE,
        NOT: {
          reservations: {
            some: {
              arrivalDate: { lt: departure },
              departureDate: { gt: arrival },
              OR: [
                { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
                { status: "PENDING", holdExpiresAt: { gt: new Date() } },
              ],
            },
          },
        },
      },
      orderBy: { number: "asc" },
      select: { id: true },
    });
    for (const candidate of candidates) {
      const room = await lockRoomRow(tx, candidate.id);
      const overlap = await tx.reservation.count({ where: occupancyWhere(room.id, arrival, departure) });
      if (overlap === 0) return room;
    }
    return null;
  }

  private async createOffer(
    tx: Tx,
    entry: Prisma.WaitlistEntryGetPayload<{ include: { roomType: { select: { id: true; name: true } } } }>,
    room: { id: string; number: string },
    holdMinutes: number
  ): Promise<OfferResult> {
    const nights = nightsBetween(entry.arrivalDate, entry.departureDate);
    // Precio: la tarifa vigente de mayor prioridad que cubra la estancia; si no hay, queda en cero para que recepción lo ajuste.
    const rates = await applicableRates(tx, entry.roomTypeId, entry.arrivalDate, entry.departureDate, nights);
    const best = rates.find((r) => r.minNightsOk);
    const pricing = best
      ? await priceWithRate(tx, {
          rateId: best.rate.id,
          roomTypeId: entry.roomTypeId,
          arrival: entry.arrivalDate,
          departure: entry.departureDate,
          nights,
        })
      : priceManual({
          nightlyRate: 0,
          currency: "MXN",
          arrival: entry.arrivalDate,
          departure: entry.departureDate,
          nights,
        });

    const expiresAt = new Date(Date.now() + holdMinutes * 60_000);
    const folio = await nextReservationFolio(tx);
    const reservation = await tx.reservation.create({
      data: {
        folio,
        guestName: entry.guestName,
        guestEmail: entry.guestEmail,
        guestPhone: entry.guestPhone,
        adults: entry.adults,
        children: entry.children,
        arrivalDate: entry.arrivalDate,
        departureDate: entry.departureDate,
        roomTypeId: entry.roomTypeId,
        roomId: room.id,
        nightlyRate: pricing.nightlyRate,
        totalAmount: pricing.totalAmount,
        currency: pricing.currency,
        rateId: pricing.rateId,
        packageId: pricing.packageId,
        pricing: pricing.pricing as unknown as Prisma.InputJsonValue,
        ...(pricing.policy ? { cancellationPolicy: pricing.policy as unknown as Prisma.InputJsonValue } : {}),
        status: "PENDING",
        holdExpiresAt: expiresAt,
        notes: entry.notes,
        passCode: await generatePassCode(tx),
      },
    });
    await recordReservationEvent(tx, {
      reservationId: reservation.id,
      type: "WAITLIST_OFFERED",
      actorId: null,
      detail: { waitlistEntryId: entry.id, room: room.number, expiresAt: expiresAt.toISOString() },
    });
    await tx.waitlistEntry.update({
      where: { id: entry.id },
      data: { status: "OFFERED", reservationId: reservation.id, offerExpiresAt: expiresAt },
    });
    return {
      reservationId: reservation.id,
      folio: reservation.folio,
      guestName: entry.guestName,
      guestEmail: entry.guestEmail,
      roomType: entry.roomType.name,
      roomId: room.id,
      roomNumber: room.number,
      arrivalDate: dateKeyOf(entry.arrivalDate),
      departureDate: dateKeyOf(entry.departureDate),
      expiresAt,
    };
  }

  /** Avisos de una oferta ya confirmada en la base: tiempo real, campanita y correo (best-effort). */
  private async announce(offer: OfferResult): Promise<void> {
    void broadcastReservationEvent({
      type: "WAITLIST_OFFERED",
      actorId: null,
      reservationId: offer.reservationId,
      folio: offer.folio,
      status: "PENDING",
      guestName: offer.guestName,
      roomId: offer.roomId,
      roomNumber: offer.roomNumber,
      arrivalDate: offer.arrivalDate,
      departureDate: offer.departureDate,
    });
    try {
      await this.notifications.notifyWaitlistOffered({
        guestName: offer.guestName,
        guestEmail: offer.guestEmail,
        roomType: offer.roomType,
        arrivalDate: offer.arrivalDate,
        departureDate: offer.departureDate,
        expiresAt: offer.expiresAt,
        reservationId: offer.reservationId,
      });
    } catch (err) {
      logger.error(`[waitlist] notification failed: ${String(err)}`);
    }
  }
}
