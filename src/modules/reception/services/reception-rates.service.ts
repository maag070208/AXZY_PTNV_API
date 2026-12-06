import { Prisma, type PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import {
  filterBool,
  filterDayRange,
  filterId,
  filterText,
  orderByOf,
  type ITDataTableFetchParams,
  type ITDataTableResponse,
} from "@core/utils/table";
import { assertDateKey, localDateKey, resolveTimezone } from "@core/utils/timezone";
import type { CurrencyValue } from "../models/entity/reception.entity";
import type {
  CancellationQuote,
  ForecastDay,
  NamedRef,
  OccupancyForecast,
  PackageInput,
  PackageRow,
  PolicyInput,
  PolicyRow,
  Quote,
  QuotaInput,
  QuotaRow,
  RateInput,
  RateRow,
  ReceptionSettingsInput,
  ReceptionSettingsRow,
} from "../models/entity/reception-rates.entity";
import { D, num } from "./money";
import { assertGuests, assertStay, dateKeyOf, dateOnly, DAY_MS } from "./reservation-rules";
import {
  SELLABLE_ROOM_WHERE,
  nightsOf,
  typeAvailability,
} from "./reservation-inventory";
import { applicablePackages, applicableRates, packageBreakdown, snapshotOf } from "./reservation-pricing";
import { cancellationQuote, policyOf } from "./cancellation";
import { getSettings, SETTINGS_ID } from "./reception-settings";
import { loadAccount } from "./reception-account";
import { audit } from "./reception-payments.service";
import type { WaitlistService } from "./waitlist.service";

type Tx = Prisma.TransactionClient;

const ref = (value: { id: string; name: string }): NamedRef => ({ id: value.id, name: value.name });

const toPolicyRow = (p: Prisma.CancellationPolicyGetPayload<object>): PolicyRow => ({
  id: p.id,
  name: p.name,
  description: p.description,
  freeCancellationHours: p.freeCancellationHours,
  refundPercent: p.refundPercent,
  penaltyNights: p.penaltyNights,
  noShowNights: p.noShowNights,
  active: p.active,
  createdAt: p.createdAt.toISOString(),
  updatedAt: p.updatedAt.toISOString(),
});

const rateInclude = {
  roomType: { select: { id: true, name: true } },
  cancellationPolicy: { select: { id: true, name: true } },
} as const;

const toRateRow = (r: Prisma.RateGetPayload<{ include: typeof rateInclude }>): RateRow => ({
  id: r.id,
  name: r.name,
  roomType: ref(r.roomType),
  currency: r.currency,
  nightlyRate: num(D(r.nightlyRate)),
  weekendRate: r.weekendRate ? num(D(r.weekendRate)) : null,
  startDate: dateKeyOf(r.startDate),
  endDate: dateKeyOf(r.endDate),
  minNights: r.minNights,
  priority: r.priority,
  policy: r.cancellationPolicy ? ref(r.cancellationPolicy) : null,
  active: r.active,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const toPackageRow = (p: Prisma.PackageGetPayload<{ include: typeof rateInclude }>): PackageRow => ({
  id: p.id,
  name: p.name,
  description: p.description,
  includes: p.includes,
  roomType: ref(p.roomType),
  currency: p.currency,
  price: num(D(p.price)),
  nights: p.nights,
  startDate: dateKeyOf(p.startDate),
  endDate: dateKeyOf(p.endDate),
  policy: p.cancellationPolicy ? ref(p.cancellationPolicy) : null,
  active: p.active,
  createdAt: p.createdAt.toISOString(),
  updatedAt: p.updatedAt.toISOString(),
});

/** Copia JSON-segura (Decimal y fechas pasan a texto) para guardar en AuditLog. */
const snapshot = (value: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

const quotaInclude = { roomType: { select: { id: true, name: true } } } as const;

const toQuotaRow = (q: Prisma.RoomTypeQuotaGetPayload<{ include: typeof quotaInclude }>): QuotaRow => ({
  id: q.id,
  roomType: ref(q.roomType),
  startDate: dateKeyOf(q.startDate),
  endDate: dateKeyOf(q.endDate),
  maxRooms: q.maxRooms,
  notes: q.notes,
  createdAt: q.createdAt.toISOString(),
  updatedAt: q.updatedAt.toISOString(),
});

/** Rango de vigencia: la fecha final no puede ser anterior a la inicial. */
const assertRange = (start: Date, end: Date): void => {
  if (end.getTime() < start.getTime()) throw new HttpError(422, "RATE_INVALID_RANGE");
};

/** Redondea a 1 decimal (porcentaje de ocupación). */
const percentOf = (sold: number, capacity: number): number =>
  capacity <= 0 ? 0 : Math.round((sold / capacity) * 1000) / 10;

export class ReceptionRatesService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly waitlist: WaitlistService | null = null
  ) {}

  /** Escribe el cambio de configuración y su AuditLog (actor + antes/después) en una sola transacción. */
  private audited<T extends { id: string }>(
    actorId: string,
    action: string,
    entityType: string,
    before: unknown,
    work: (tx: Tx) => Promise<T>
  ): Promise<T> {
    return this.db.$transaction(async (tx) => {
      const row = await work(tx);
      await audit(tx, actorId, action, entityType, row.id, {
        ...(before ? { before: snapshot(before) } : {}),
        after: snapshot(row),
      });
      return row;
    });
  }

  // ── Políticas ──────────────────────────────────────────────────────────────

  async listPolicies(all: boolean): Promise<PolicyRow[]> {
    const rows = await this.db.cancellationPolicy.findMany({
      where: all ? {} : { active: true },
      orderBy: { name: "asc" },
    });
    return rows.map(toPolicyRow);
  }

  async createPolicy(input: PolicyInput, actorId: string): Promise<PolicyRow> {
    await this.assertPolicyNameFree(input.name);
    const created = await this.audited(actorId, "RECEPTION_POLICY_CREATED", "CancellationPolicy", null, (tx) => tx.cancellationPolicy.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        freeCancellationHours: input.freeCancellationHours ?? null,
        refundPercent: input.refundPercent ?? 100,
        penaltyNights: input.penaltyNights ?? 1,
        noShowNights: input.noShowNights ?? 1,
        active: input.active ?? true,
      },
    }));
    return toPolicyRow(created);
  }

  async updatePolicy(id: string, input: Partial<PolicyInput>, actorId: string): Promise<PolicyRow> {
    const existing = await this.db.cancellationPolicy.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "CANCELLATION_POLICY_NOT_FOUND");
    if (input.name !== undefined && input.name !== existing.name) {
      await this.assertPolicyNameFree(input.name, id);
    }
    const updated = await this.audited(actorId, "RECEPTION_POLICY_UPDATED", "CancellationPolicy", existing, (tx) => tx.cancellationPolicy.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.freeCancellationHours !== undefined
          ? { freeCancellationHours: input.freeCancellationHours }
          : {}),
        ...(input.refundPercent !== undefined ? { refundPercent: input.refundPercent } : {}),
        ...(input.penaltyNights !== undefined ? { penaltyNights: input.penaltyNights } : {}),
        ...(input.noShowNights !== undefined ? { noShowNights: input.noShowNights } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
      },
    }));
    return toPolicyRow(updated);
  }

  private async assertPolicyNameFree(name: string, exceptId?: string): Promise<void> {
    const taken = await this.db.cancellationPolicy.findFirst({
      where: { name: { equals: name, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    if (taken) throw new HttpError(409, "POLICY_NAME_TAKEN");
  }

  /** La política de una tarifa/paquete debe existir y estar activa. */
  private async assertPolicyUsable(policyId: string | null | undefined): Promise<void> {
    if (!policyId) return;
    const policy = await this.db.cancellationPolicy.findUnique({
      where: { id: policyId },
      select: { active: true },
    });
    if (!policy) throw new HttpError(404, "CANCELLATION_POLICY_NOT_FOUND");
    if (!policy.active) throw new HttpError(422, "POLICY_INACTIVE");
  }

  private async assertRoomType(roomTypeId: string): Promise<void> {
    const type = await this.db.hotelRoomType.findUnique({
      where: { id: roomTypeId },
      select: { id: true },
    });
    if (!type) throw new HttpError(404, "RESERVATION_ROOM_TYPE_NOT_FOUND");
  }

  // ── Tarifas ────────────────────────────────────────────────────────────────

  async ratesTable(params: ITDataTableFetchParams): Promise<ITDataTableResponse<RateRow>> {
    const f = params.filters;
    const name = filterText(f, "name");
    const roomType = filterId(f, "roomType");
    const active = filterBool(f, "active");
    const dates = filterDayRange(f, "dates");
    const where: Prisma.RateWhereInput = {
      ...(name ? { name } : {}),
      ...(roomType ? { roomTypeId: roomType } : {}),
      ...(active !== undefined ? { active } : {}),
      // Vigencias que se traslapan con el rango pedido.
      ...(dates
        ? {
            ...(dates.lte ? { startDate: { lte: dates.lte } } : {}),
            ...(dates.gte ? { endDate: { gte: dates.gte } } : {}),
          }
        : {}),
    };
    const orderBy = orderByOf(
      params.sort,
      {
        name: "name",
        startDate: "startDate",
        endDate: "endDate",
        nightlyRate: "nightlyRate",
        priority: "priority",
        roomType: (direction) => ({ roomType: { name: direction } }),
      },
      [{ startDate: "desc" }, { name: "asc" }]
    );
    const [total, rows] = await this.db.$transaction([
      this.db.rate.count({ where }),
      this.db.rate.findMany({
        where,
        include: rateInclude,
        orderBy: orderBy as Prisma.RateOrderByWithRelationInput[],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);
    return { data: rows.map(toRateRow), total };
  }

  async getRate(id: string): Promise<RateRow> {
    const rate = await this.db.rate.findUnique({ where: { id }, include: rateInclude });
    if (!rate) throw new HttpError(404, "RATE_NOT_FOUND");
    return toRateRow(rate);
  }

  async createRate(input: RateInput, actorId: string): Promise<RateRow> {
    assertRange(dateOnly(input.startDate), dateOnly(input.endDate));
    await this.assertRoomType(input.roomTypeId);
    await this.assertPolicyUsable(input.cancellationPolicyId);
    const created = await this.audited(actorId, "RECEPTION_RATE_CREATED", "Rate", null, (tx) => tx.rate.create({
      data: {
        name: input.name,
        roomTypeId: input.roomTypeId,
        currency: input.currency,
        nightlyRate: input.nightlyRate,
        weekendRate: input.weekendRate ?? null,
        startDate: dateOnly(input.startDate),
        endDate: dateOnly(input.endDate),
        minNights: input.minNights ?? 1,
        priority: input.priority ?? 0,
        cancellationPolicyId: input.cancellationPolicyId ?? null,
        active: input.active ?? true,
      },
      include: rateInclude,
    }));
    return toRateRow(created);
  }

  async updateRate(id: string, input: Partial<RateInput>, actorId: string): Promise<RateRow> {
    const existing = await this.db.rate.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "RATE_NOT_FOUND");
    const start = input.startDate ? dateOnly(input.startDate) : existing.startDate;
    const end = input.endDate ? dateOnly(input.endDate) : existing.endDate;
    assertRange(start, end);
    if (input.roomTypeId !== undefined) await this.assertRoomType(input.roomTypeId);
    if (input.cancellationPolicyId !== undefined && input.cancellationPolicyId !== existing.cancellationPolicyId) {
      await this.assertPolicyUsable(input.cancellationPolicyId);
    }
    const updated = await this.audited(actorId, "RECEPTION_RATE_UPDATED", "Rate", existing, (tx) => tx.rate.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.roomTypeId !== undefined ? { roomTypeId: input.roomTypeId } : {}),
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        ...(input.nightlyRate !== undefined ? { nightlyRate: input.nightlyRate } : {}),
        ...(input.weekendRate !== undefined ? { weekendRate: input.weekendRate } : {}),
        startDate: start,
        endDate: end,
        ...(input.minNights !== undefined ? { minNights: input.minNights } : {}),
        ...(input.priority !== undefined ? { priority: input.priority } : {}),
        ...(input.cancellationPolicyId !== undefined ? { cancellationPolicyId: input.cancellationPolicyId } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
      },
      include: rateInclude,
    }));
    return toRateRow(updated);
  }

  // ── Paquetes ───────────────────────────────────────────────────────────────

  async packagesTable(params: ITDataTableFetchParams): Promise<ITDataTableResponse<PackageRow>> {
    const f = params.filters;
    const name = filterText(f, "name");
    const roomType = filterId(f, "roomType");
    const active = filterBool(f, "active");
    const dates = filterDayRange(f, "dates");
    const where: Prisma.PackageWhereInput = {
      ...(name ? { name } : {}),
      ...(roomType ? { roomTypeId: roomType } : {}),
      ...(active !== undefined ? { active } : {}),
      ...(dates
        ? {
            ...(dates.lte ? { startDate: { lte: dates.lte } } : {}),
            ...(dates.gte ? { endDate: { gte: dates.gte } } : {}),
          }
        : {}),
    };
    const orderBy = orderByOf(
      params.sort,
      {
        name: "name",
        startDate: "startDate",
        endDate: "endDate",
        price: "price",
        nights: "nights",
        roomType: (direction) => ({ roomType: { name: direction } }),
      },
      [{ startDate: "desc" }, { name: "asc" }]
    );
    const [total, rows] = await this.db.$transaction([
      this.db.package.count({ where }),
      this.db.package.findMany({
        where,
        include: rateInclude,
        orderBy: orderBy as Prisma.PackageOrderByWithRelationInput[],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);
    return { data: rows.map(toPackageRow), total };
  }

  async getPackage(id: string): Promise<PackageRow> {
    const pkg = await this.db.package.findUnique({ where: { id }, include: rateInclude });
    if (!pkg) throw new HttpError(404, "PACKAGE_NOT_FOUND");
    return toPackageRow(pkg);
  }

  async createPackage(input: PackageInput, actorId: string): Promise<PackageRow> {
    assertRange(dateOnly(input.startDate), dateOnly(input.endDate));
    await this.assertRoomType(input.roomTypeId);
    await this.assertPolicyUsable(input.cancellationPolicyId);
    const created = await this.audited(actorId, "RECEPTION_PACKAGE_CREATED", "Package", null, (tx) => tx.package.create({
      data: {
        name: input.name,
        description: input.description ?? null,
        includes: input.includes ?? null,
        roomTypeId: input.roomTypeId,
        currency: input.currency,
        price: input.price,
        nights: input.nights,
        startDate: dateOnly(input.startDate),
        endDate: dateOnly(input.endDate),
        cancellationPolicyId: input.cancellationPolicyId ?? null,
        active: input.active ?? true,
      },
      include: rateInclude,
    }));
    return toPackageRow(created);
  }

  async updatePackage(id: string, input: Partial<PackageInput>, actorId: string): Promise<PackageRow> {
    const existing = await this.db.package.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "PACKAGE_NOT_FOUND");
    const start = input.startDate ? dateOnly(input.startDate) : existing.startDate;
    const end = input.endDate ? dateOnly(input.endDate) : existing.endDate;
    assertRange(start, end);
    if (input.roomTypeId !== undefined) await this.assertRoomType(input.roomTypeId);
    if (input.cancellationPolicyId !== undefined && input.cancellationPolicyId !== existing.cancellationPolicyId) {
      await this.assertPolicyUsable(input.cancellationPolicyId);
    }
    const updated = await this.audited(actorId, "RECEPTION_PACKAGE_UPDATED", "Package", existing, (tx) => tx.package.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.includes !== undefined ? { includes: input.includes } : {}),
        ...(input.roomTypeId !== undefined ? { roomTypeId: input.roomTypeId } : {}),
        ...(input.currency !== undefined ? { currency: input.currency } : {}),
        ...(input.price !== undefined ? { price: input.price } : {}),
        ...(input.nights !== undefined ? { nights: input.nights } : {}),
        startDate: start,
        endDate: end,
        ...(input.cancellationPolicyId !== undefined ? { cancellationPolicyId: input.cancellationPolicyId } : {}),
        ...(input.active !== undefined ? { active: input.active } : {}),
      },
      include: rateInclude,
    }));
    return toPackageRow(updated);
  }

  // ── Cupos ──────────────────────────────────────────────────────────────────

  async listQuotas(roomTypeId?: string | null): Promise<QuotaRow[]> {
    const rows = await this.db.roomTypeQuota.findMany({
      where: roomTypeId ? { roomTypeId } : {},
      include: quotaInclude,
      orderBy: [{ startDate: "asc" }, { createdAt: "asc" }],
    });
    return rows.map(toQuotaRow);
  }

  async createQuota(input: QuotaInput, actorId: string): Promise<QuotaRow> {
    assertRange(dateOnly(input.startDate), dateOnly(input.endDate));
    await this.assertRoomType(input.roomTypeId);
    const created = await this.audited(actorId, "RECEPTION_QUOTA_CREATED", "RoomTypeQuota", null, (tx) => tx.roomTypeQuota.create({
      data: {
        roomTypeId: input.roomTypeId,
        startDate: dateOnly(input.startDate),
        endDate: dateOnly(input.endDate),
        maxRooms: input.maxRooms,
        notes: input.notes ?? null,
      },
      include: quotaInclude,
    }));
    // Un cupo nuevo (o más amplio) puede abrir lugar para la lista de espera.
    await this.waitlist?.afterRelease([created.roomTypeId]);
    return toQuotaRow(created);
  }

  async updateQuota(id: string, input: Partial<QuotaInput>, actorId: string): Promise<QuotaRow> {
    const existing = await this.db.roomTypeQuota.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "QUOTA_NOT_FOUND");
    const start = input.startDate ? dateOnly(input.startDate) : existing.startDate;
    const end = input.endDate ? dateOnly(input.endDate) : existing.endDate;
    assertRange(start, end);
    if (input.roomTypeId !== undefined) await this.assertRoomType(input.roomTypeId);
    const updated = await this.audited(actorId, "RECEPTION_QUOTA_UPDATED", "RoomTypeQuota", existing, (tx) => tx.roomTypeQuota.update({
      where: { id },
      data: {
        ...(input.roomTypeId !== undefined ? { roomTypeId: input.roomTypeId } : {}),
        startDate: start,
        endDate: end,
        ...(input.maxRooms !== undefined ? { maxRooms: input.maxRooms } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      },
      include: quotaInclude,
    }));
    await this.waitlist?.afterRelease([existing.roomTypeId, updated.roomTypeId]);
    return toQuotaRow(updated);
  }

  /** Borrado físico: un cupo no guarda dinero. */
  async deleteQuota(id: string, actorId: string): Promise<void> {
    const existing = await this.db.roomTypeQuota.findUnique({ where: { id } });
    if (!existing) throw new HttpError(404, "QUOTA_NOT_FOUND");
    await this.db.$transaction(async (tx) => {
      await tx.roomTypeQuota.delete({ where: { id } });
      await audit(tx, actorId, "RECEPTION_QUOTA_DELETED", "RoomTypeQuota", id, { before: snapshot(existing) });
    });
    await this.waitlist?.afterRelease([existing.roomTypeId]);
  }

  // ── Ajustes ────────────────────────────────────────────────────────────────

  getSettings(): Promise<ReceptionSettingsRow> {
    return getSettings(this.db);
  }

  async updateSettings(input: ReceptionSettingsInput, actorId: string): Promise<ReceptionSettingsRow> {
    const before = await this.db.receptionSettings.findUnique({ where: { id: SETTINGS_ID } });
    const row = await this.audited(actorId, "RECEPTION_SETTINGS_UPDATED", "ReceptionSettings", before, (tx) =>
      tx.receptionSettings.upsert({
        where: { id: SETTINGS_ID },
        create: { id: SETTINGS_ID, ...input },
        update: input,
      })
    );
    return {
      occupancyAlertPercent: row.occupancyAlertPercent,
      waitlistHoldMinutes: row.waitlistHoldMinutes,
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  // ── Cotización ─────────────────────────────────────────────────────────────

  /** Disponibilidad por tipo (la regla única) + tarifas y paquetes aplicables a la estancia. */
  async quote(query: {
    roomTypeId: string;
    arrivalDate: string;
    departureDate: string;
    adults?: number;
    children?: number;
    excludeReservationId?: string;
  }): Promise<Quote> {
    const arrival = dateOnly(assertDateKey(query.arrivalDate));
    const departure = dateOnly(assertDateKey(query.departureDate));
    const nights = assertStay(arrival, departure);
    const roomType = await this.db.hotelRoomType.findUnique({
      where: { id: query.roomTypeId },
      select: { id: true, capacity: true, active: true },
    });
    if (!roomType || !roomType.active) throw new HttpError(404, "RESERVATION_ROOM_TYPE_NOT_FOUND");
    if (query.adults !== undefined) assertGuests(query.adults, query.children ?? 0, roomType.capacity);

    const availability = await typeAvailability(
      this.db,
      roomType.id,
      arrival,
      departure,
      query.excludeReservationId
    );
    if (!availability.available) {
      return {
        available: false,
        soldOutNight: availability.soldOutNight ?? undefined,
        nights,
        rates: [],
        packages: [],
      };
    }

    const [rates, packages] = await Promise.all([
      applicableRates(this.db, roomType.id, arrival, departure, nights),
      applicablePackages(this.db, roomType.id, arrival, nights),
    ]);
    return {
      available: true,
      nights,
      rates: rates.map(({ rate, total, breakdown, minNightsOk }) => ({
        rateId: rate.id,
        name: rate.name,
        currency: rate.currency as CurrencyValue,
        total: num(total),
        nightly: breakdown,
        minNights: rate.minNights,
        minNightsOk,
        policy: snapshotOf(rate.cancellationPolicy),
      })),
      packages: packages.map((pkg) => ({
        packageId: pkg.id,
        name: pkg.name,
        currency: pkg.currency as CurrencyValue,
        price: packageBreakdown(pkg, arrival, departure).total.toNumber(),
        nights: pkg.nights,
        includes: pkg.includes,
        policy: snapshotOf(pkg.cancellationPolicy),
      })),
    };
  }

  /** Penalización y reembolso sugerido de cancelar HOY (misma regla que el POST /cancel). */
  async reservationCancellationQuote(reservationId: string): Promise<CancellationQuote> {
    const reservation = await this.db.reservation.findUnique({ where: { id: reservationId } });
    if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
    const account = await loadAccount(this.db, reservationId);
    return cancellationQuote(
      {
        policy: policyOf(reservation.cancellationPolicy),
        arrivalDate: reservation.arrivalDate,
        departureDate: reservation.departureDate,
        totalAmount: D(reservation.totalAmount),
        currency: reservation.currency,
        paidNet: D(account.totals.paid).minus(account.totals.refunded),
      },
      new Date()
    );
  }

  // ── Pronóstico de ocupación ────────────────────────────────────────────────

  /** Ocupación global (todas las habitaciones vendibles) de los próximos `days` días, desde hoy. */
  async occupancyForecast(days = 7, db: Tx = this.db): Promise<OccupancyForecast> {
    const settings = await getSettings(db);
    const today = dateOnly(localDateKey(new Date(), resolveTimezone()));
    const end = new Date(today.getTime() + days * DAY_MS);

    const [capacity, reservations] = await Promise.all([
      db.hotelRoom.count({ where: SELLABLE_ROOM_WHERE }),
      db.reservation.findMany({
        where: {
          arrivalDate: { lt: end },
          departureDate: { gt: today },
          OR: [
            { status: { in: ["CONFIRMED", "CHECKED_IN"] } },
            { status: "PENDING", holdExpiresAt: { gt: new Date() } },
          ],
        },
        select: { arrivalDate: true, departureDate: true },
      }),
    ]);

    const list: ForecastDay[] = nightsOf(today, end).map((night) => {
      const time = night.getTime();
      const sold = reservations.filter(
        (r) => r.arrivalDate.getTime() <= time && r.departureDate.getTime() > time
      ).length;
      const percent = percentOf(sold, capacity);
      return {
        date: dateKeyOf(night),
        sold,
        capacity,
        percent,
        alert: capacity > 0 && percent >= settings.occupancyAlertPercent,
      };
    });
    return { threshold: settings.occupancyAlertPercent, days: list };
  }
}
