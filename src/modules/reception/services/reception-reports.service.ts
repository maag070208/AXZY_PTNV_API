import type { PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import { assertDateKey, endOfLocalDay, resolveTimezone, startOfLocalDay } from "@core/utils/timezone";
import {
  MAX_REPORT_DAYS,
  type GuestHistoryGroup,
  type KpiReport,
  type MethodAmount,
} from "../models/entity/reception-audit.entity";
import { CURRENCIES, PAYMENT_METHODS, type ReservationStatusValue } from "../models/entity/reception.entity";
import { D, num, round2, type Money } from "./money";
import { balancesOf } from "./reception-account";
import { dateKeysBetween, periodMetrics } from "./daily-metrics";
import { dateKeyOf, nightsBetween } from "./reservation-rules";
import type { ReceptionRatesService } from "./reception-rates.service";

const MIN_GUEST_QUERY = 3;
const MAX_GUEST_GROUPS = 20;
const MAX_GUEST_MATCHES = 500;

/** Minúsculas y sin acentos (comparación de nombres). */
const fold = (value: string): string =>
  value
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");

const digitsOf = (value: string): string => value.replace(/\D/g, "");
const escapeLike = (value: string): string => value.replace(/[\\%_]/g, "\\$&");

export class ReceptionReportsService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly rates: ReceptionRatesService | null = null
  ) {}

  /**
   * KPIs de un periodo. Días cerrados = `daily_metrics`; abiertos = en vivo y
   * `provisional`. Los totales salen de sumar esos mismos días (no se recalcula nada aparte).
   */
  async kpis(fromKey: string, toKey: string): Promise<KpiReport> {
    const from = assertDateKey(fromKey);
    const to = assertDateKey(toKey);
    if (to < from) throw new HttpError(422, "REPORT_RANGE_INVALID");
    if (dateKeysBetween(from, to).length > MAX_REPORT_DAYS) {
      throw new HttpError(422, "REPORT_RANGE_TOO_LARGE", { max: MAX_REPORT_DAYS });
    }

    const tz = resolveTimezone();
    const [days, checkedOut, forecast] = await Promise.all([
      periodMetrics(this.db, from, to),
      this.db.reservation.findMany({
        where: {
          status: "CHECKED_OUT",
          checkedOutAt: { gte: startOfLocalDay(from, tz), lt: endOfLocalDay(to, tz) },
        },
        select: { arrivalDate: true, departureDate: true },
      }),
      this.rates ? this.rates.occupancyForecast(30) : Promise.resolve(null),
    ]);

    const sum = (pick: (d: (typeof days)[number]) => number): Money =>
      days.reduce((acc, d) => acc.plus(pick(d)), D(0));
    const roomsAvailable = days.reduce((acc, d) => acc + d.roomsAvailable, 0);
    const roomsSold = days.reduce((acc, d) => acc + d.roomsSold, 0);
    const roomRevenue = sum((d) => d.roomRevenue);
    const nights = checkedOut.reduce((acc, r) => acc + nightsBetween(r.arrivalDate, r.departureDate), 0);

    const typeMap = new Map<string, { sold: number; revenue: Money }>();
    const channelMap = new Map<string, { reservations: number; revenue: Money }>();
    const paymentMap = new Map<string, Money>();
    for (const day of days) {
      for (const t of day.byRoomType) {
        const cur = typeMap.get(t.roomType) ?? { sold: 0, revenue: D(0) };
        typeMap.set(t.roomType, { sold: cur.sold + t.roomsSold, revenue: cur.revenue.plus(t.roomRevenue) });
      }
      for (const c of day.byChannel) {
        const cur = channelMap.get(c.channel) ?? { reservations: 0, revenue: D(0) };
        channelMap.set(c.channel, {
          reservations: cur.reservations + c.reservations,
          revenue: cur.revenue.plus(c.roomRevenue),
        });
      }
      for (const p of day.payments) {
        const key = `${p.method}|${p.currency}`;
        paymentMap.set(key, (paymentMap.get(key) ?? D(0)).plus(p.amount));
      }
    }

    const payments: MethodAmount[] = [];
    for (const method of PAYMENT_METHODS) {
      for (const currency of CURRENCIES) {
        const amount = paymentMap.get(`${method}|${currency}`);
        if (amount && !amount.isZero()) payments.push({ method, currency, amount: num(amount) });
      }
    }

    return {
      from,
      to,
      days,
      totals: {
        roomsAvailable,
        roomsSold,
        occupancy: roomsAvailable > 0 ? Number(D(roomsSold).dividedBy(roomsAvailable).toDecimalPlaces(4)) : 0,
        roomRevenue: num(roomRevenue),
        otherRevenue: num(sum((d) => d.otherRevenue)),
        adr: roomsSold > 0 ? num(round2(roomRevenue.dividedBy(roomsSold))) : 0,
        revpar: roomsAvailable > 0 ? num(round2(roomRevenue.dividedBy(roomsAvailable))) : 0,
        arrivals: days.reduce((acc, d) => acc + d.arrivals, 0),
        departures: days.reduce((acc, d) => acc + d.departures, 0),
        noShows: days.reduce((acc, d) => acc + d.noShows, 0),
        cancellations: days.reduce((acc, d) => acc + d.cancellations, 0),
        walkIns: days.reduce((acc, d) => acc + d.walkIns, 0),
        avgLengthOfStay: checkedOut.length > 0 ? Math.round((nights / checkedOut.length) * 100) / 100 : 0,
      },
      byRoomType: [...typeMap.entries()]
        .map(([roomType, v]) => ({
          roomType,
          roomsSold: v.sold,
          roomRevenue: num(v.revenue),
          adr: v.sold > 0 ? num(round2(v.revenue.dividedBy(v.sold))) : 0,
        }))
        .sort((a, b) => a.roomType.localeCompare(b.roomType)),
      byChannel: [...channelMap.entries()]
        .map(([channel, v]) => ({ channel, reservations: v.reservations, roomRevenue: num(v.revenue) }))
        .sort((a, b) => a.channel.localeCompare(b.channel)),
      payments,
      forecast: (forecast?.days ?? []).map((d) => ({
        date: d.date,
        sold: d.sold,
        capacity: d.capacity,
        percent: d.percent,
      })),
    };
  }

  /**
   * Historial del huésped sin entidad nueva: agrupa reservas por email
   * normalizado (si se busca un correo), teléfono solo dígitos (si se busca un
   * número) o nombre exacto sin acentos/mayúsculas (en cualquier otro caso).
   */
  async guestHistory(query: string): Promise<GuestHistoryGroup[]> {
    const q = query.trim();
    if (q.length < MIN_GUEST_QUERY) throw new HttpError(422, "GUEST_SEARCH_TOO_SHORT");

    type Mode = "email" | "phone" | "name";
    const phoneDigits = digitsOf(q);
    const mode: Mode = q.includes("@")
      ? "email"
      : /^[\d\s()+.-]+$/.test(q) && phoneDigits.length >= MIN_GUEST_QUERY
        ? "phone"
        : "name";

    const like = (text: string) => `%${escapeLike(text)}%`;
    const matches =
      mode === "email"
        ? await this.db.$queryRaw<Array<{ id: string }>>`
            SELECT "id" FROM "reservations"
            WHERE lower("guestEmail") LIKE ${like(q.toLowerCase())}
            ORDER BY "arrivalDate" DESC LIMIT ${MAX_GUEST_MATCHES}`
        : mode === "phone"
          ? await this.db.$queryRaw<Array<{ id: string }>>`
              SELECT "id" FROM "reservations"
              WHERE regexp_replace(coalesce("guestPhone", ''), '\\D', '', 'g') LIKE ${like(phoneDigits)}
              ORDER BY "arrivalDate" DESC LIMIT ${MAX_GUEST_MATCHES}`
          : await this.db.$queryRaw<Array<{ id: string }>>`
              SELECT "id" FROM "reservations"
              WHERE translate(lower("guestName"), 'áàäâéèëêíìïîóòöôúùüûñ', 'aaaaeeeeiiiioooouuuun') LIKE ${like(fold(q))}
              ORDER BY "arrivalDate" DESC LIMIT ${MAX_GUEST_MATCHES}`;
    if (matches.length === 0) return [];

    const reservations = await this.db.reservation.findMany({
      where: { id: { in: matches.map((m) => m.id) } },
      orderBy: { arrivalDate: "desc" },
      select: {
        id: true,
        folio: true,
        status: true,
        guestName: true,
        guestEmail: true,
        guestPhone: true,
        arrivalDate: true,
        departureDate: true,
        totalAmount: true,
        currency: true,
        room: { select: { number: true } },
      },
    });

    const keyOf = (r: (typeof reservations)[number]): string | null => {
      if (mode === "email") return r.guestEmail ? `email:${r.guestEmail.trim().toLowerCase()}` : null;
      if (mode === "phone") return r.guestPhone ? `phone:${digitsOf(r.guestPhone)}` : null;
      return `name:${fold(r.guestName)}`;
    };
    const groups = new Map<string, typeof reservations>();
    for (const r of reservations) {
      const key = keyOf(r);
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), r]);
    }
    const top = [...groups.entries()]
      .sort((a, b) => b[1][0].arrivalDate.getTime() - a[1][0].arrivalDate.getTime())
      .slice(0, MAX_GUEST_GROUPS);

    const shown = top.flatMap(([, list]) => list);
    const ids = shown.map((r) => r.id);
    const [balances, charges, lastSession] = await Promise.all([
      balancesOf(this.db, shown),
      this.db.reservationCharge.groupBy({
        by: ["reservationId"],
        where: { reservationId: { in: ids }, voidedAt: null },
        _sum: { amount: true },
      }),
      this.db.cashSession.findFirst({ orderBy: { openedAt: "desc" }, select: { usdRate: true } }),
    ]);
    const chargeBy = new Map(charges.map((c) => [c.reservationId, D(c._sum.amount ?? 0)]));
    const usdRate = lastSession ? D(lastSession.usdRate) : null;

    return top.map(([key, list]): GuestHistoryGroup => {
      const stays = list.filter((r) => r.status === "CHECKED_IN" || r.status === "CHECKED_OUT");
      const spent = stays.reduce((acc, r) => {
        const total = D(r.totalAmount).plus(chargeBy.get(r.id) ?? D(0));
        if (r.currency === "MXN") return acc.plus(total);
        return usdRate ? acc.plus(total.times(usdRate)) : acc;
      }, D(0));
      return {
        key,
        guestName: list[0].guestName,
        guestEmail: list.find((r) => r.guestEmail)?.guestEmail ?? null,
        guestPhone: list.find((r) => r.guestPhone)?.guestPhone ?? null,
        stays: stays.length,
        nights: stays.reduce((acc, r) => acc + nightsBetween(r.arrivalDate, r.departureDate), 0),
        totalSpent: num(spent),
        lastStay: stays.length > 0 ? dateKeyOf(stays[0].arrivalDate) : null,
        reservations: list.map((r) => ({
          id: r.id,
          folio: r.folio,
          status: r.status as ReservationStatusValue,
          arrivalDate: dateKeyOf(r.arrivalDate),
          departureDate: dateKeyOf(r.departureDate),
          room: r.room?.number ?? null,
          totalAmount: num(D(r.totalAmount)),
          currency: r.currency,
          balance: num(balances.get(r.id) ?? D(0)),
        })),
      };
    });
  }
}
