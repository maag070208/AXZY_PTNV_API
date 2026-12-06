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
import { assertDateKey, endOfLocalDay, resolveTimezone, startOfLocalDay } from "@core/utils/timezone";
import { serializable } from "@modules/inventory/services/transaction";
import {
  NIGHT_AUDIT_STATUSES,
  type DailyMetrics,
  type NightAuditCashRow,
  type NightAuditCloseInput,
  type NightAuditDetail,
  type NightAuditPrecheck,
  type NightAuditReopenInput,
  type NightAuditRow,
  type PrecheckCashItem,
  type PrecheckIssue,
  type PrecheckReservationItem,
} from "../models/entity/reception-audit.entity";
import { D, num } from "./money";
import { balancesOf } from "./reception-account";
import { sessionInclude, summarizeSessions } from "./cash-session";
import {
  dailyMetrics,
  hasMovement,
  metricsOfDay,
  paymentsTotalMxn,
  previousDateKey,
} from "./daily-metrics";
import { audit, nextSequenceFolio } from "./reception-payments.service";
import { businessDayState, currentBusinessDate, type BusinessDayState } from "./business-day";
import { noShowTx } from "./reservation-transitions";
import { dateKeyOf, dateOnly } from "./reservation-rules";
import type { WaitlistService } from "./waitlist.service";

type Tx = Prisma.TransactionClient;

const userRef = (user: { id: string; name: string }) => ({ id: user.id, name: user.name });

/** Llegadas del día que aún pueden pasar a no-show (misma noción de "pendiente" que la recepción). */
const pendingArrivalsWhere = (date: string): Prisma.ReservationWhereInput => ({
  arrivalDate: dateOnly(date),
  OR: [
    { status: "CONFIRMED" },
    { status: "PENDING", OR: [{ holdExpiresAt: null }, { holdExpiresAt: { gt: new Date() } }] },
  ],
});

interface Evaluation {
  blockers: PrecheckIssue[];
  warnings: PrecheckIssue[];
  /** Llegadas pendientes (ids) para aplicarles no-show al cerrar. */
  pendingArrivalIds: string[];
}

const reservationItem = (r: {
  id: string;
  folio: string;
  guestName: string;
  room: { number: string } | null;
}): PrecheckReservationItem => ({
  reservationId: r.id,
  folio: r.folio,
  guestName: r.guestName,
  ...(r.room ? { roomNumber: r.room.number } : {}),
});

export class NightAuditService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly waitlist: WaitlistService | null = null
  ) {}

  /** Día de negocio actual y si está cerrado (la web deshabilita acciones). */
  businessDay(): Promise<BusinessDayState> {
    return businessDayState(this.db);
  }

  // ── Precondiciones ─────────────────────────────────────────────────────────

  /**
   * Bloqueos y avisos de un día. Bloquean: día futuro, día ya cerrado, día previo
   * con movimiento sin cerrar, cajas abiertas y llegadas sin check-in. Avisan:
   * salidas sin check-out y huéspedes en casa con saldo.
   */
  private async evaluate(tx: Tx, date: string): Promise<Evaluation> {
    const blockers: PrecheckIssue[] = [];
    const warnings: PrecheckIssue[] = [];
    const today = currentBusinessDate();

    if (date > today) blockers.push({ code: "AUDIT_DATE_IN_FUTURE", count: 1, items: [], date });

    const existing = await tx.nightAudit.findUnique({
      where: { businessDate: dateOnly(date) },
      select: { status: true },
    });
    if (existing?.status === "CLOSED") blockers.push({ code: "AUDIT_ALREADY_CLOSED", count: 1, items: [], date });

    // El primer cierre no exige días previos; después, el día anterior con movimiento debe estar cerrado.
    const hasEarlier = await tx.nightAudit.count({ where: { businessDate: { lt: dateOnly(date) } } });
    if (hasEarlier > 0) {
      const previous = previousDateKey(date);
      const previousAudit = await tx.nightAudit.findUnique({
        where: { businessDate: dateOnly(previous) },
        select: { status: true },
      });
      if (previousAudit?.status !== "CLOSED" && hasMovement(await dailyMetrics(tx, previous))) {
        blockers.push({ code: "AUDIT_PREVIOUS_OPEN", count: 1, items: [], date: previous });
      }
    }

    const sessions = await tx.cashSession.findMany({
      where: { status: "OPEN" },
      orderBy: { openedAt: "asc" },
      include: sessionInclude,
    });
    if (sessions.length > 0) {
      blockers.push({
        code: "AUDIT_CASH_OPEN",
        count: sessions.length,
        items: sessions.map(
          (s): PrecheckCashItem => ({ cashSessionId: s.id, folio: s.folio, user: userRef(s.user) })
        ),
      });
    }

    const roomRef = { select: { number: true } } as const;
    const arrivals = await tx.reservation.findMany({
      where: pendingArrivalsWhere(date),
      orderBy: { guestName: "asc" },
      select: { id: true, folio: true, guestName: true, room: roomRef },
    });
    if (arrivals.length > 0) {
      blockers.push({ code: "AUDIT_ARRIVALS_PENDING", count: arrivals.length, items: arrivals.map(reservationItem) });
    }

    const departures = await tx.reservation.findMany({
      where: { status: "CHECKED_IN", departureDate: { lte: dateOnly(date) } },
      orderBy: { guestName: "asc" },
      select: { id: true, folio: true, guestName: true, room: roomRef },
    });
    if (departures.length > 0) {
      warnings.push({ code: "PENDING_DEPARTURES", count: departures.length, items: departures.map(reservationItem) });
    }

    const inHouse = await tx.reservation.findMany({
      where: { status: "CHECKED_IN" },
      orderBy: { guestName: "asc" },
      select: { id: true, folio: true, guestName: true, currency: true, totalAmount: true, room: roomRef },
    });
    const balances = await balancesOf(tx, inHouse);
    const owing = inHouse.filter((r) => (balances.get(r.id) ?? D(0)).greaterThan(0));
    if (owing.length > 0) {
      warnings.push({
        code: "BALANCE_DUE",
        count: owing.length,
        items: owing.map((r) => ({
          ...reservationItem(r),
          balance: num(balances.get(r.id) ?? D(0)),
          currency: r.currency,
        })),
      });
    }

    return { blockers, warnings, pendingArrivalIds: arrivals.map((a) => a.id) };
  }

  async precheck(dateKey: string | null | undefined, markNoShows = false): Promise<NightAuditPrecheck> {
    const date = dateKey ? assertDateKey(dateKey) : currentBusinessDate();
    const [evaluation, metrics] = await Promise.all([this.evaluate(this.db, date), metricsOfDay(this.db, date)]);
    const blockers = markNoShows
      ? evaluation.blockers.filter((b) => b.code !== "AUDIT_ARRIVALS_PENDING")
      : evaluation.blockers;
    return {
      date,
      canClose: blockers.length === 0,
      blockers: evaluation.blockers,
      warnings: evaluation.warnings,
      metrics,
    };
  }

  // ── Cierre y reapertura ────────────────────────────────────────────────────

  async close(input: NightAuditCloseInput, actorId: string): Promise<NightAuditDetail> {
    const date = assertDateKey(input.date);
    let id: string;
    let releasedTypes: Array<string | null> = [];
    try {
      const result = await serializable(this.db, async (tx) => {
        const evaluation = await this.evaluate(tx, date);
        const blocked = (code: string) => evaluation.blockers.find((b) => b.code === code);

        if (blocked("AUDIT_DATE_IN_FUTURE")) throw new HttpError(422, "AUDIT_DATE_IN_FUTURE");
        if (blocked("AUDIT_ALREADY_CLOSED")) throw new HttpError(409, "AUDIT_ALREADY_CLOSED", { date });
        const previous = blocked("AUDIT_PREVIOUS_OPEN");
        if (previous) throw new HttpError(409, "AUDIT_PREVIOUS_OPEN", { date: previous.date ?? "" });
        const cash = blocked("AUDIT_CASH_OPEN");
        if (cash) throw new HttpError(409, "AUDIT_CASH_OPEN", { count: cash.count }, { items: cash.items });
        const arrivals = blocked("AUDIT_ARRIVALS_PENDING");
        if (arrivals && !input.markNoShows) {
          throw new HttpError(409, "AUDIT_ARRIVALS_PENDING", { count: arrivals.count }, { items: arrivals.items });
        }

        // Las llegadas sin check-in pasan a NO_SHOW (política de F4) en esta misma transacción.
        const released: Array<string | null> = [];
        for (const reservationId of evaluation.pendingArrivalIds) {
          const reservation = await tx.reservation.findUniqueOrThrow({ where: { id: reservationId } });
          await noShowTx(tx, reservation, "Night audit", actorId);
          released.push(reservation.roomTypeId);
        }

        const metrics = await dailyMetrics(tx, date);
        const businessDate = dateOnly(date);
        const closedAt = new Date();
        const existing = await tx.nightAudit.findUnique({ where: { businessDate } });
        const folio = existing?.folio ?? (await nextSequenceFolio(tx, "NIGHT_AUDIT", "NA"));
        const notes = input.notes?.trim() || null;
        const row = existing
          ? await tx.nightAudit.update({
              where: { id: existing.id },
              data: { status: "CLOSED", closedById: actorId, closedAt, notes },
            })
          : await tx.nightAudit.create({
              data: { folio, businessDate, status: "CLOSED", closedById: actorId, closedAt, notes },
            });

        await tx.dailyMetric.deleteMany({ where: { businessDate } });
        await tx.dailyMetric.create({
          data: {
            businessDate,
            nightAuditId: row.id,
            roomsAvailable: metrics.roomsAvailable,
            roomsSold: metrics.roomsSold,
            occupancy: Math.min(metrics.occupancy, 9.9999),
            roomRevenue: metrics.roomRevenue,
            otherRevenue: metrics.otherRevenue,
            adr: metrics.adr,
            revpar: metrics.revpar,
            usdRate: metrics.usdRate,
            snapshot: metrics as unknown as Prisma.InputJsonValue,
          },
        });
        await audit(tx, actorId, "RECEPTION_NIGHT_AUDIT_CLOSED", "NightAudit", row.id, {
          folio,
          date,
          markedNoShows: evaluation.pendingArrivalIds.length,
          roomsSold: metrics.roomsSold,
          roomRevenue: metrics.roomRevenue,
          reclosed: Boolean(existing),
        });
        return { id: row.id, released };
      });
      id = result.id;
      releasedTypes = result.released;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new HttpError(409, "AUDIT_ALREADY_CLOSED", { date });
      }
      throw err;
    }
    // Los no-show liberaron inventario: la lista de espera se atiende tras el commit (best-effort).
    if (releasedTypes.length > 0 && this.waitlist) await this.waitlist.afterRelease(releasedTypes);
    return this.detail(id);
  }

  async reopen(id: string, input: NightAuditReopenInput, actorId: string): Promise<NightAuditDetail> {
    await serializable(this.db, async (tx) => {
      const existing = await tx.nightAudit.findUnique({ where: { id } });
      if (!existing) throw new HttpError(404, "AUDIT_NOT_FOUND");
      if (existing.status !== "CLOSED") throw new HttpError(409, "AUDIT_NOT_CLOSED");
      const reason = input.reason.trim();
      await tx.dailyMetric.deleteMany({ where: { nightAuditId: id } });
      await tx.nightAudit.update({
        where: { id },
        data: { status: "REOPENED", reopenedById: actorId, reopenedAt: new Date(), reopenReason: reason },
      });
      await audit(tx, actorId, "RECEPTION_NIGHT_AUDIT_REOPENED", "NightAudit", id, {
        folio: existing.folio,
        date: dateKeyOf(existing.businessDate),
        reason,
      });
    });
    return this.detail(id);
  }

  // ── Consulta ───────────────────────────────────────────────────────────────

  async detail(id: string): Promise<NightAuditDetail> {
    const row = await this.db.nightAudit.findUnique({
      where: { id },
      include: {
        closedBy: { select: { id: true, name: true } },
        reopenedBy: { select: { id: true, name: true } },
      },
    });
    if (!row) throw new HttpError(404, "AUDIT_NOT_FOUND");
    const date = dateKeyOf(row.businessDate);
    const tz = resolveTimezone();
    const start = startOfLocalDay(date, tz);
    const end = endOfLocalDay(date, tz);

    const [metrics, sessions] = await Promise.all([
      metricsOfDay(this.db, date),
      this.db.cashSession.findMany({
        where: { OR: [{ openedAt: { gte: start, lt: end } }, { closedAt: { gte: start, lt: end } }] },
        orderBy: { openedAt: "asc" },
        include: sessionInclude,
      }),
    ]);
    const summaries = await summarizeSessions(this.db, sessions);
    const cashSessions: NightAuditCashRow[] = summaries.map((s) => ({
      folio: s.folio,
      user: s.user,
      expectedMxn: s.expectedMxn,
      countedMxn: s.countedMxn,
      expectedUsd: s.expectedUsd,
      countedUsd: s.countedUsd,
    }));

    return {
      id: row.id,
      folio: row.folio,
      businessDate: date,
      status: row.status,
      closedBy: userRef(row.closedBy),
      closedAt: row.closedAt.toISOString(),
      notes: row.notes,
      reopenedBy: row.reopenedBy ? userRef(row.reopenedBy) : null,
      reopenedAt: row.reopenedAt?.toISOString() ?? null,
      reopenReason: row.reopenReason,
      metrics,
      cashSessions,
    };
  }

  async table(params: ITDataTableFetchParams): Promise<ITDataTableResponse<NightAuditRow>> {
    const filters = params.filters;
    const folio = filterText(filters, "folio");
    const status = filterEnum(filters, "status", NIGHT_AUDIT_STATUSES);
    const businessDate = filterDayRange(filters, "businessDate");

    const where: Prisma.NightAuditWhereInput = {
      ...(folio ? { folio } : {}),
      ...(status ? { status } : {}),
      ...(businessDate ? { businessDate } : {}),
    };
    const orderBy = orderByOf(
      params.sort,
      { folio: "folio", businessDate: "businessDate", status: "status", closedAt: "closedAt" },
      [{ businessDate: "desc" }]
    );

    const [total, rows] = await this.db.$transaction([
      this.db.nightAudit.count({ where }),
      this.db.nightAudit.findMany({
        where,
        include: {
          closedBy: { select: { id: true, name: true } },
          metric: { select: { roomsSold: true, occupancy: true, roomRevenue: true, snapshot: true } },
        },
        orderBy: orderBy as Prisma.NightAuditOrderByWithRelationInput[],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);

    return {
      total,
      data: rows.map((r): NightAuditRow => ({
        id: r.id,
        folio: r.folio,
        businessDate: dateKeyOf(r.businessDate),
        status: r.status,
        closedBy: userRef(r.closedBy),
        closedAt: r.closedAt.toISOString(),
        roomsSold: r.metric?.roomsSold ?? null,
        occupancy: r.metric ? Number(r.metric.occupancy) : null,
        roomRevenue: r.metric ? num(D(r.metric.roomRevenue)) : null,
        totalPayments: r.metric ? paymentsTotalMxn(r.metric.snapshot as unknown as DailyMetrics) : null,
      })),
    };
  }
}
