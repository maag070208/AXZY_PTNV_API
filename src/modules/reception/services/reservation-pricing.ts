import type { Prisma } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { CurrencyValue } from "../models/entity/reception.entity";
import type {
  CancellationPolicySnapshot,
  NightAmount,
  ReservationPricing,
} from "../models/entity/reception-rates.entity";
import { D, num, round2, type Money } from "./money";
import { nightsOf } from "./reservation-inventory";
import { DAY_MS, dateKeyOf } from "./reservation-rules";

type Tx = Prisma.TransactionClient;

interface PolicyRecord {
  name: string;
  freeCancellationHours: number | null;
  refundPercent: number;
  penaltyNights: number;
  noShowNights: number;
}

/** Fotografía de la política que se guarda en la reserva. */
export const snapshotOf = (policy: PolicyRecord | null | undefined): CancellationPolicySnapshot | null =>
  policy
    ? {
        name: policy.name,
        freeCancellationHours: policy.freeCancellationHours,
        refundPercent: policy.refundPercent,
        penaltyNights: policy.penaltyNights,
        noShowNights: policy.noShowNights,
      }
    : null;

/** Noches de viernes y sábado (día de calendario UTC, como `@db.Date`). */
export const isWeekendNight = (night: Date): boolean => {
  const day = night.getUTCDay();
  return day === 5 || day === 6;
};

/** Resultado del cálculo de precio de una estancia, listo para guardarse en la reserva. */
export interface ResolvedPricing {
  currency: CurrencyValue;
  totalAmount: Money;
  /** Promedio por noche redondeado. */
  nightlyRate: Money;
  rateId: string | null;
  packageId: string | null;
  pricing: ReservationPricing;
  policy: CancellationPolicySnapshot | null;
}

interface RateLike {
  id: string;
  name: string;
  roomTypeId: string;
  currency: CurrencyValue;
  nightlyRate: Prisma.Decimal;
  weekendRate: Prisma.Decimal | null;
  startDate: Date;
  endDate: Date;
  minNights: number;
  active: boolean;
  cancellationPolicy: PolicyRecord | null;
}

interface PackageLike {
  id: string;
  name: string;
  roomTypeId: string;
  currency: CurrencyValue;
  price: Prisma.Decimal;
  nights: number;
  startDate: Date;
  endDate: Date;
  active: boolean;
  cancellationPolicy: PolicyRecord | null;
}

const average = (total: Money, nights: number): Money => round2(total.dividedBy(nights));

/** ¿La vigencia de la tarifa cubre TODAS las noches de la estancia? */
export const rateCovers = (rate: Pick<RateLike, "startDate" | "endDate">, arrival: Date, departure: Date): boolean =>
  rate.startDate.getTime() <= arrival.getTime() &&
  rate.endDate.getTime() >= departure.getTime() - DAY_MS;

/** Desglose por noche de una tarifa: fin de semana (vie/sáb) si existe, si no la normal. */
export const rateBreakdown = (
  rate: Pick<RateLike, "nightlyRate" | "weekendRate">,
  arrival: Date,
  departure: Date
): { total: Money; nights: NightAmount[] } => {
  let total = D(0);
  const nights = nightsOf(arrival, departure).map((night) => {
    const amount = isWeekendNight(night) && rate.weekendRate ? D(rate.weekendRate) : D(rate.nightlyRate);
    total = total.plus(amount);
    return { date: dateKeyOf(night), amount: num(amount) };
  });
  return { total: round2(total), nights };
};

/** Desglose de un paquete: el precio repartido en las noches (el residuo cae en la última). */
export const packageBreakdown = (
  pkg: Pick<PackageLike, "price" | "nights">,
  arrival: Date,
  departure: Date
): { total: Money; nights: NightAmount[] } => {
  const total = round2(D(pkg.price));
  const dates = nightsOf(arrival, departure);
  const base = total.dividedBy(dates.length).toDecimalPlaces(2, 1 /* ROUND_DOWN */);
  let assigned = D(0);
  const nights = dates.map((night, index) => {
    const amount = index === dates.length - 1 ? total.minus(assigned) : base;
    assigned = assigned.plus(amount);
    return { date: dateKeyOf(night), amount: num(amount) };
  });
  return { total, nights };
};

const rateInclude = { cancellationPolicy: true } as const;

/** Precio con una tarifa: 404 si no existe, 422 si no aplica al tipo/vigencia o no llega al mínimo de noches. */
export const priceWithRate = async (
  db: Tx,
  args: { rateId: string; roomTypeId: string | null; arrival: Date; departure: Date; nights: number }
): Promise<ResolvedPricing> => {
  const rate = await db.rate.findUnique({ where: { id: args.rateId }, include: rateInclude });
  if (!rate) throw new HttpError(404, "RATE_NOT_FOUND");
  if (
    !rate.active ||
    !args.roomTypeId ||
    rate.roomTypeId !== args.roomTypeId ||
    !rateCovers(rate, args.arrival, args.departure)
  ) {
    throw new HttpError(422, "RATE_NOT_APPLICABLE");
  }
  if (args.nights < rate.minNights) {
    throw new HttpError(422, "RATE_MIN_NIGHTS", { min: rate.minNights });
  }
  const { total, nights } = rateBreakdown(rate, args.arrival, args.departure);
  return {
    currency: rate.currency,
    totalAmount: total,
    nightlyRate: average(total, args.nights),
    rateId: rate.id,
    packageId: null,
    pricing: {
      source: "RATE",
      rateId: rate.id,
      packageId: null,
      name: rate.name,
      currency: rate.currency,
      nights,
      total: num(total),
    },
    policy: snapshotOf(rate.cancellationPolicy),
  };
};

/** Precio con un paquete: la llegada debe caer en su rango y las noches coincidir. */
export const priceWithPackage = async (
  db: Tx,
  args: { packageId: string; roomTypeId: string | null; arrival: Date; departure: Date; nights: number }
): Promise<ResolvedPricing> => {
  const pkg = await db.package.findUnique({ where: { id: args.packageId }, include: rateInclude });
  if (!pkg) throw new HttpError(404, "PACKAGE_NOT_FOUND");
  if (
    !pkg.active ||
    !args.roomTypeId ||
    pkg.roomTypeId !== args.roomTypeId ||
    pkg.nights !== args.nights ||
    args.arrival.getTime() < pkg.startDate.getTime() ||
    args.arrival.getTime() > pkg.endDate.getTime()
  ) {
    throw new HttpError(422, "PACKAGE_NOT_APPLICABLE");
  }
  const { total, nights } = packageBreakdown(pkg, args.arrival, args.departure);
  return {
    currency: pkg.currency,
    totalAmount: total,
    nightlyRate: average(total, args.nights),
    rateId: null,
    packageId: pkg.id,
    pricing: {
      source: "PACKAGE",
      rateId: null,
      packageId: pkg.id,
      name: pkg.name,
      currency: pkg.currency,
      nights,
      total: num(total),
    },
    policy: snapshotOf(pkg.cancellationPolicy),
  };
};

/** Tarifa manual (F0): tarifa por noche × noches, sin política. */
export const priceManual = (args: {
  nightlyRate: number;
  currency: CurrencyValue;
  arrival: Date;
  departure: Date;
  nights: number;
}): ResolvedPricing => {
  const nightly = D(args.nightlyRate);
  const total = round2(nightly.times(args.nights));
  const nights = nightsOf(args.arrival, args.departure).map((night) => ({
    date: dateKeyOf(night),
    amount: num(nightly),
  }));
  return {
    currency: args.currency,
    totalAmount: total,
    nightlyRate: round2(nightly),
    rateId: null,
    packageId: null,
    pricing: {
      source: "MANUAL",
      rateId: null,
      packageId: null,
      name: null,
      currency: args.currency,
      nights,
      total: num(total),
    },
    policy: null,
  };
};

/** `rateId` y `packageId` son excluyentes. */
export const assertPricingExclusive = (rateId?: string | null, packageId?: string | null): void => {
  if (rateId && packageId) throw new HttpError(422, "RESERVATION_PRICING_CONFLICT");
};

/**
 * Precio de una reserva nueva: con `rateId`/`packageId` lo calcula el API (el
 * `nightlyRate` del cuerpo se ignora); sin ninguno se usa la tarifa manual.
 */
export const resolveStayPricing = async (
  db: Tx,
  args: {
    rateId?: string | null;
    packageId?: string | null;
    roomTypeId: string | null;
    arrival: Date;
    departure: Date;
    nights: number;
    nightlyRate?: number;
    currency?: CurrencyValue;
  }
): Promise<ResolvedPricing> => {
  assertPricingExclusive(args.rateId, args.packageId);
  if (args.rateId) return priceWithRate(db, { ...args, rateId: args.rateId });
  if (args.packageId) return priceWithPackage(db, { ...args, packageId: args.packageId });
  if (args.nightlyRate === undefined) throw new HttpError(422, "VALIDATION_ERROR");
  return priceManual({
    nightlyRate: args.nightlyRate,
    currency: args.currency ?? "MXN",
    arrival: args.arrival,
    departure: args.departure,
    nights: args.nights,
  });
};

/** Tarifas activas del tipo cuya vigencia cubre toda la estancia, con su desglose. */
export const applicableRates = async (
  db: Tx,
  roomTypeId: string,
  arrival: Date,
  departure: Date,
  nights: number
) => {
  const rates = await db.rate.findMany({
    where: {
      roomTypeId,
      active: true,
      startDate: { lte: arrival },
      endDate: { gte: new Date(departure.getTime() - DAY_MS) },
    },
    include: rateInclude,
  });
  return rates
    .map((rate) => {
      const { total, nights: breakdown } = rateBreakdown(rate, arrival, departure);
      return { rate, total, breakdown, minNightsOk: nights >= rate.minNights };
    })
    .sort(
      (a, b) =>
        b.rate.priority - a.rate.priority ||
        a.total.comparedTo(b.total) ||
        a.rate.name.localeCompare(b.rate.name)
    );
};

/** Paquetes activos del tipo con la llegada en su rango y las mismas noches. */
export const applicablePackages = async (db: Tx, roomTypeId: string, arrival: Date, nights: number) =>
  db.package.findMany({
    where: {
      roomTypeId,
      active: true,
      nights,
      startDate: { lte: arrival },
      endDate: { gte: arrival },
    },
    include: rateInclude,
    orderBy: [{ price: "asc" }, { name: "asc" }],
  });
