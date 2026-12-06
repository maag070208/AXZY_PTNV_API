import type { Prisma } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type {
  ChargeRow,
  CurrencyValue,
  PaymentRow,
  RefundRow,
  ReservationAccount,
  TaxProfileRow,
} from "../models/entity/reception.entity";
import { D, num, round2, type Money } from "./money";

type Tx = Prisma.TransactionClient;

/**
 * ÚNICA fórmula de la cuenta de la estancia (en la moneda de la reserva):
 * saldo = hospedaje + cargos vigentes − pagos aplicados + reembolsos aplicados.
 * Ninguna otra pantalla o endpoint la recalcula: todo pasa por aquí.
 */
export const computeBalance = (
  lodging: Money,
  charges: Money,
  paid: Money,
  refunded: Money
): Money => round2(lodging.plus(charges).minus(paid).plus(refunded));

/** Saldos de varias reservas con la fórmula única (3 consultas agregadas). */
export const balancesOf = async (
  db: Tx,
  reservations: Array<{ id: string; totalAmount: Prisma.Decimal | number }>
): Promise<Map<string, Money>> => {
  const result = new Map<string, Money>();
  if (reservations.length === 0) return result;
  const ids = reservations.map((r) => r.id);

  const [charges, payments, refunds] = await Promise.all([
    db.reservationCharge.groupBy({
      by: ["reservationId"],
      where: { reservationId: { in: ids }, voidedAt: null },
      _sum: { amount: true },
    }),
    db.reservationPayment.groupBy({
      by: ["reservationId"],
      where: { reservationId: { in: ids } },
      _sum: { appliedAmount: true },
    }),
    db.paymentRefund.findMany({
      where: { payment: { reservationId: { in: ids } } },
      select: { appliedAmount: true, payment: { select: { reservationId: true } } },
    }),
  ]);

  const chargeBy = new Map(charges.map((c) => [c.reservationId, D(c._sum.amount ?? 0)]));
  const paidBy = new Map(payments.map((p) => [p.reservationId, D(p._sum.appliedAmount ?? 0)]));
  const refundedBy = new Map<string, Money>();
  for (const refund of refunds) {
    const key = refund.payment.reservationId;
    refundedBy.set(key, (refundedBy.get(key) ?? D(0)).plus(refund.appliedAmount));
  }

  for (const r of reservations) {
    result.set(
      r.id,
      computeBalance(
        D(r.totalAmount),
        chargeBy.get(r.id) ?? D(0),
        paidBy.get(r.id) ?? D(0),
        refundedBy.get(r.id) ?? D(0)
      )
    );
  }
  return result;
};

const userRef = (user: { id: string; name: string }) => ({ id: user.id, name: user.name });

export const accountInclude = {
  charges: {
    orderBy: { createdAt: "asc" },
    include: {
      createdBy: { select: { id: true, name: true } },
      voidedBy: { select: { id: true, name: true } },
    },
  },
  payments: {
    orderBy: { createdAt: "asc" },
    include: {
      createdBy: { select: { id: true, name: true } },
      cashSession: { select: { folio: true } },
      refunds: {
        orderBy: { createdAt: "asc" },
        include: { createdBy: { select: { id: true, name: true } } },
      },
    },
  },
  taxProfile: true,
} as const satisfies Prisma.ReservationInclude;

type AccountReservation = Prisma.ReservationGetPayload<{ include: typeof accountInclude }>;

export const toTaxProfile = (
  profile: NonNullable<AccountReservation["taxProfile"]>
): TaxProfileRow => ({
  id: profile.id,
  reservationId: profile.reservationId,
  rfc: profile.rfc,
  legalName: profile.legalName,
  taxRegime: profile.taxRegime,
  cfdiUse: profile.cfdiUse,
  zipCode: profile.zipCode,
  email: profile.email,
  updatedAt: profile.updatedAt.toISOString(),
});

/** Cuenta de la reserva ya armada (fórmula única sobre las filas cargadas). */
export const accountOf = (reservation: AccountReservation): ReservationAccount => {
  const charges: ChargeRow[] = reservation.charges.map((c) => ({
    id: c.id,
    type: c.type,
    description: c.description,
    quantity: c.quantity,
    unitAmount: num(D(c.unitAmount)),
    amount: num(D(c.amount)),
    createdAt: c.createdAt.toISOString(),
    createdBy: userRef(c.createdBy),
    voidedAt: c.voidedAt?.toISOString() ?? null,
    voidReason: c.voidReason,
    voidedBy: c.voidedBy ? userRef(c.voidedBy) : null,
  }));

  const payments: PaymentRow[] = reservation.payments.map((p) => ({
    id: p.id,
    folio: p.folio,
    method: p.method,
    amount: num(D(p.amount)),
    currency: p.currency,
    exchangeRate: Number(D(p.exchangeRate).toFixed(6)),
    appliedAmount: num(D(p.appliedAmount)),
    reference: p.reference,
    createdAt: p.createdAt.toISOString(),
    createdBy: userRef(p.createdBy),
    cashSessionFolio: p.cashSession?.folio ?? null,
    refunds: p.refunds.map(
      (r): RefundRow => ({
        id: r.id,
        method: r.method,
        amount: num(D(r.amount)),
        currency: r.currency,
        appliedAmount: num(D(r.appliedAmount)),
        reason: r.reason,
        createdAt: r.createdAt.toISOString(),
        createdBy: userRef(r.createdBy),
      })
    ),
  }));

  const chargesTotal = reservation.charges
    .filter((c) => c.voidedAt === null)
    .reduce((sum, c) => sum.plus(c.amount), D(0));
  const paid = reservation.payments.reduce((sum, p) => sum.plus(p.appliedAmount), D(0));
  const refunded = reservation.payments
    .flatMap((p) => p.refunds)
    .reduce((sum, r) => sum.plus(r.appliedAmount), D(0));
  const balance = computeBalance(D(reservation.totalAmount), chargesTotal, paid, refunded);

  return {
    reservationId: reservation.id,
    folio: reservation.folio,
    currency: reservation.currency as CurrencyValue,
    lodging: num(D(reservation.totalAmount)),
    charges,
    payments,
    totals: {
      charges: num(chargesTotal),
      paid: num(paid),
      refunded: num(refunded),
      balance: num(balance),
    },
    taxProfile: reservation.taxProfile ? toTaxProfile(reservation.taxProfile) : null,
  };
};

export const loadAccount = async (db: Tx, reservationId: string): Promise<ReservationAccount> => {
  const reservation = await db.reservation.findUnique({
    where: { id: reservationId },
    include: accountInclude,
  });
  if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
  return accountOf(reservation);
};
