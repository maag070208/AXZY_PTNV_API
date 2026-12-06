import type { Prisma } from "@prisma/client";
import { endOfLocalDay, localDateKey, resolveTimezone, startOfLocalDay } from "@core/utils/timezone";
import type {
  ChannelMetric,
  CurrencyBreakdown,
  DailyMetrics,
  DailyMetricsView,
  MethodAmount,
  RoomTypeMetric,
} from "../models/entity/reception-audit.entity";
import { CURRENCIES, PAYMENT_METHODS, type CurrencyValue } from "../models/entity/reception.entity";
import { D, num, round2, type Money } from "./money";
import { dateKeyOf, dateOnly, DAY_MS } from "./reservation-rules";
import { SELLABLE_ROOM_WHERE } from "./reservation-inventory";
import { currentBusinessDate } from "./business-day";

type Tx = Prisma.TransactionClient;

const EVENT_TYPES = ["CHECKED_IN", "CHECKED_OUT", "NO_SHOW", "CANCELLED"] as const;

/** Siguiente día de calendario (`YYYY-MM-DD`). */
export const nextDateKey = (dateKey: string): string => dateKeyOf(new Date(dateOnly(dateKey).getTime() + DAY_MS));

/** Día anterior de calendario. */
export const previousDateKey = (dateKey: string): string =>
  dateKeyOf(new Date(dateOnly(dateKey).getTime() - DAY_MS));

/** Días de calendario `[from, to]` (ambos inclusive). */
export const dateKeysBetween = (from: string, to: string): string[] => {
  const keys: string[] = [];
  for (let t = dateOnly(from).getTime(); t <= dateOnly(to).getTime(); t += DAY_MS) {
    keys.push(dateKeyOf(new Date(t)));
  }
  return keys;
};

interface StayRow {
  status: string;
  arrivalDate: string;
  departureDate: string;
  nightlyRate: Prisma.Decimal;
  currency: CurrencyValue;
  pricing: Prisma.JsonValue | null;
  channel: string | null;
  roomType: string;
}

interface Inputs {
  tz: string;
  today: string;
  roomsAvailable: number;
  stays: StayRow[];
  charges: Array<{ day: string; type: string; amount: Prisma.Decimal; currency: CurrencyValue }>;
  payments: Array<{ day: string; method: string; currency: string; amount: Prisma.Decimal }>;
  refunds: Array<{ day: string; method: string; currency: string; amount: Prisma.Decimal }>;
  events: Array<{ day: string; type: string; channel: string | null }>;
  /** Cajas ordenadas por apertura: sirven para el tipo de cambio de cada día. */
  rates: Array<{ openedAt: number; usdRate: Prisma.Decimal }>;
}

/** Lectura única para un rango de días: las métricas de cada día se arman en memoria (misma regla). */
const loadInputs = async (db: Tx, from: string, to: string): Promise<Inputs> => {
  const tz = resolveTimezone();
  const start = startOfLocalDay(from, tz);
  const end = endOfLocalDay(to, tz);
  const fromDate = dateOnly(from);
  const toDate = dateOnly(to);
  const dayOf = (instant: Date): string => localDateKey(instant, tz);

  const [roomsAvailable, stays, charges, payments, refunds, events, sessions, previousSession] =
    await Promise.all([
      db.hotelRoom.count({ where: SELLABLE_ROOM_WHERE }),
      db.reservation.findMany({
        where: {
          arrivalDate: { lte: toDate },
          departureDate: { gt: fromDate },
          status: { in: ["CHECKED_IN", "CHECKED_OUT", "CONFIRMED"] },
        },
        select: {
          status: true,
          arrivalDate: true,
          departureDate: true,
          nightlyRate: true,
          currency: true,
          pricing: true,
          channel: true,
          roomType: { select: { name: true } },
          room: { select: { type: { select: { name: true } } } },
        },
      }),
      db.reservationCharge.findMany({
        where: { voidedAt: null, createdAt: { gte: start, lt: end } },
        select: { type: true, amount: true, createdAt: true, reservation: { select: { currency: true } } },
      }),
      db.reservationPayment.findMany({
        where: { createdAt: { gte: start, lt: end } },
        select: { method: true, currency: true, amount: true, createdAt: true },
      }),
      db.paymentRefund.findMany({
        where: { createdAt: { gte: start, lt: end } },
        select: { method: true, currency: true, amount: true, createdAt: true },
      }),
      db.reservationEvent.findMany({
        where: { type: { in: [...EVENT_TYPES] }, createdAt: { gte: start, lt: end } },
        select: { type: true, createdAt: true, reservation: { select: { channel: true } } },
      }),
      db.cashSession.findMany({
        where: { openedAt: { gte: start, lt: end } },
        orderBy: { openedAt: "asc" },
        select: { openedAt: true, usdRate: true },
      }),
      db.cashSession.findFirst({
        where: { openedAt: { lt: start } },
        orderBy: { openedAt: "desc" },
        select: { openedAt: true, usdRate: true },
      }),
    ]);

  return {
    tz,
    today: currentBusinessDate(),
    roomsAvailable,
    stays: stays.map((s) => ({
      status: s.status,
      arrivalDate: dateKeyOf(s.arrivalDate),
      departureDate: dateKeyOf(s.departureDate),
      nightlyRate: s.nightlyRate,
      currency: s.currency,
      pricing: s.pricing,
      channel: s.channel,
      roomType: s.roomType?.name ?? s.room?.type.name ?? "-",
    })),
    charges: charges.map((c) => ({
      day: dayOf(c.createdAt),
      type: c.type,
      amount: c.amount,
      currency: c.reservation.currency,
    })),
    payments: payments.map((p) => ({ day: dayOf(p.createdAt), ...p })),
    refunds: refunds.map((r) => ({ day: dayOf(r.createdAt), ...r })),
    events: events.map((e) => ({ day: dayOf(e.createdAt), type: e.type, channel: e.reservation.channel })),
    rates: [...(previousSession ? [previousSession] : []), ...sessions].map((s) => ({
      openedAt: s.openedAt.getTime(),
      usdRate: s.usdRate,
    })),
  };
};

/** Monto de la noche `date` de una estancia: `pricing.nights` si existe; si no, la tarifa por noche. */
const nightAmount = (stay: StayRow, date: string): Money => {
  const pricing = stay.pricing;
  if (pricing && typeof pricing === "object" && !Array.isArray(pricing)) {
    const nights = (pricing as { nights?: unknown }).nights;
    if (Array.isArray(nights)) {
      const hit = nights.find(
        (n): n is { date: string; amount: number } =>
          typeof n === "object" && n !== null && (n as { date?: unknown }).date === date
      );
      if (hit && typeof hit.amount === "number") return D(hit.amount);
    }
  }
  return D(stay.nightlyRate);
};

const sumMethods = (
  rows: Array<{ method: string; currency: string; amount: Prisma.Decimal }>
): MethodAmount[] => {
  const result: MethodAmount[] = [];
  for (const method of PAYMENT_METHODS) {
    for (const currency of CURRENCIES) {
      const total = rows
        .filter((r) => r.method === method && r.currency === currency)
        .reduce((sum, r) => sum.plus(r.amount), D(0));
      if (!total.isZero()) result.push({ method, currency, amount: num(total) });
    }
  }
  return result;
};

/** Métricas de un día con la lectura ya hecha. ÚNICA regla de cálculo. */
const buildMetrics = (inputs: Inputs, date: string): DailyMetrics => {
  const dayEnd = endOfLocalDay(date, inputs.tz).getTime();
  const rate = [...inputs.rates].reverse().find((r) => r.openedAt < dayEnd)?.usdRate ?? null;
  const usdRate = rate ? D(rate) : null;
  const toMxn = (amount: Money, currency: CurrencyValue): Money =>
    currency === "MXN" ? amount : usdRate ? amount.times(usdRate) : D(0);

  const future = date > inputs.today;
  const sold = inputs.stays.filter(
    (s) =>
      s.arrivalDate <= date &&
      s.departureDate > date &&
      (s.status === "CHECKED_IN" || s.status === "CHECKED_OUT" || (future && s.status === "CONFIRMED"))
  );

  const typeMap = new Map<string, { sold: number; revenue: Money }>();
  const channelMap = new Map<string, { reservations: number; sold: number; revenue: Money }>();
  const currencyMap = new Map<CurrencyValue, { room: Money; other: Money }>();
  let roomRevenue = D(0);
  for (const stay of sold) {
    const original = nightAmount(stay, date);
    const mxn = toMxn(original, stay.currency);
    roomRevenue = roomRevenue.plus(mxn);
    const type = typeMap.get(stay.roomType) ?? { sold: 0, revenue: D(0) };
    typeMap.set(stay.roomType, { sold: type.sold + 1, revenue: type.revenue.plus(mxn) });
    const channelKey = stay.channel ?? "UNSPECIFIED";
    const channel = channelMap.get(channelKey) ?? { reservations: 0, sold: 0, revenue: D(0) };
    channelMap.set(channelKey, {
      reservations: channel.reservations + (stay.arrivalDate === date ? 1 : 0),
      sold: channel.sold + 1,
      revenue: channel.revenue.plus(mxn),
    });
    const cur = currencyMap.get(stay.currency) ?? { room: D(0), other: D(0) };
    currencyMap.set(stay.currency, { ...cur, room: cur.room.plus(original) });
  }

  const otherByType = new Map<string, Money>();
  let otherRevenue = D(0);
  for (const charge of inputs.charges.filter((c) => c.day === date)) {
    const mxn = toMxn(D(charge.amount), charge.currency);
    otherRevenue = otherRevenue.plus(mxn);
    otherByType.set(charge.type, (otherByType.get(charge.type) ?? D(0)).plus(mxn));
    const cur = currencyMap.get(charge.currency) ?? { room: D(0), other: D(0) };
    currencyMap.set(charge.currency, { ...cur, other: cur.other.plus(charge.amount) });
  }

  const events = inputs.events.filter((e) => e.day === date);
  const count = (type: string) => events.filter((e) => e.type === type).length;
  const rooms = inputs.roomsAvailable;
  const roomsSold = sold.length;

  const byRoomType: RoomTypeMetric[] = [...typeMap.entries()]
    .map(([roomType, v]) => ({ roomType, roomsSold: v.sold, roomRevenue: num(v.revenue) }))
    .sort((a, b) => a.roomType.localeCompare(b.roomType));
  const byChannel: ChannelMetric[] = [...channelMap.entries()]
    .map(([channel, v]) => ({
      channel,
      reservations: v.reservations,
      roomsSold: v.sold,
      roomRevenue: num(v.revenue),
    }))
    .sort((a, b) => a.channel.localeCompare(b.channel));
  const byCurrency: CurrencyBreakdown[] = CURRENCIES.filter((c) => currencyMap.has(c)).map((currency) => ({
    currency,
    roomRevenue: num(currencyMap.get(currency)!.room),
    otherRevenue: num(currencyMap.get(currency)!.other),
  }));

  return {
    date,
    roomsAvailable: rooms,
    roomsSold,
    occupancy: rooms > 0 ? Number(D(roomsSold).dividedBy(rooms).toDecimalPlaces(4).toString()) : 0,
    roomRevenue: num(roomRevenue),
    otherRevenue: num(otherRevenue),
    otherByType: Object.fromEntries([...otherByType.entries()].map(([k, v]) => [k, num(v)])),
    adr: roomsSold > 0 ? num(round2(roomRevenue.dividedBy(roomsSold))) : 0,
    revpar: rooms > 0 ? num(round2(roomRevenue.dividedBy(rooms))) : 0,
    usdRate: usdRate ? Number(usdRate.toFixed(6)) : null,
    payments: sumMethods(inputs.payments.filter((p) => p.day === date)),
    refunds: sumMethods(inputs.refunds.filter((r) => r.day === date)),
    arrivals: count("CHECKED_IN"),
    departures: count("CHECKED_OUT"),
    walkIns: events.filter((e) => e.type === "CHECKED_IN" && e.channel === "WALK_IN").length,
    noShows: count("NO_SHOW"),
    cancellations: count("CANCELLED"),
    byRoomType,
    byChannel,
    byCurrency,
  };
};

/**
 * ÚNICA función de métricas del día de negocio: la usan el precheck, el
 * snapshot del cierre, los reportes (días abiertos) y los datos del PDF.
 */
export const dailyMetrics = async (db: Tx, date: string): Promise<DailyMetrics> =>
  buildMetrics(await loadInputs(db, date, date), date);

/** Misma regla para varios días con una sola lectura (reportes). */
export const dailyMetricsRange = async (db: Tx, from: string, to: string): Promise<DailyMetrics[]> => {
  const inputs = await loadInputs(db, from, to);
  return dateKeysBetween(from, to).map((date) => buildMetrics(inputs, date));
};

/**
 * Métricas de cada día del periodo: los días cerrados salen de `daily_metrics`
 * (definitivos); los demás se calculan en vivo y van `provisional: true`.
 */
export const periodMetrics = async (db: Tx, from: string, to: string): Promise<DailyMetricsView[]> => {
  const keys = dateKeysBetween(from, to);
  const closed = await db.dailyMetric.findMany({
    where: { businessDate: { gte: dateOnly(from), lte: dateOnly(to) } },
    select: { businessDate: true, snapshot: true },
  });
  const frozen = new Map(closed.map((c) => [dateKeyOf(c.businessDate), c.snapshot as unknown as DailyMetrics]));
  const missing = keys.filter((k) => !frozen.has(k));
  const live = new Map<string, DailyMetrics>();
  if (missing.length > 0) {
    const computed = await dailyMetricsRange(db, missing[0], missing[missing.length - 1]);
    for (const m of computed) live.set(m.date, m);
  }
  return keys.map((date) => {
    const snap = frozen.get(date);
    return snap ? { ...snap, provisional: false } : { ...live.get(date)!, provisional: true };
  });
};

/** Métricas de un día: la fotografía si está cerrado, en vivo (provisional) si no. */
export const metricsOfDay = async (db: Tx, date: string): Promise<DailyMetricsView> =>
  (await periodMetrics(db, date, date))[0];

/** ¿El día tuvo actividad? (decide si exige cierre antes de cerrar el siguiente). */
export const hasMovement = (m: DailyMetrics): boolean =>
  m.roomsSold > 0 ||
  m.payments.length > 0 ||
  m.refunds.length > 0 ||
  m.arrivals > 0 ||
  m.departures > 0 ||
  m.noShows > 0 ||
  m.cancellations > 0 ||
  m.otherRevenue !== 0;

/** Cobros brutos del día en MXN (USD al tipo de cambio del día; sin tipo de cambio no suman). */
export const paymentsTotalMxn = (m: DailyMetrics): number => {
  const rate = m.usdRate ? D(m.usdRate) : null;
  return num(
    m.payments.reduce((sum, p) => {
      if (p.currency === "MXN") return sum.plus(p.amount);
      return rate ? sum.plus(D(p.amount).times(rate)) : sum;
    }, D(0))
  );
};
