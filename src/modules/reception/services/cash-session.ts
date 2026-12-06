import type { Prisma } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type {
  CashMovementRow,
  CashSessionSummary,
  CurrencyValue,
  PaymentMethodValue,
} from "../models/entity/reception.entity";
import { D, num, type Money } from "./money";

type Tx = Prisma.TransactionClient;

export const sessionInclude = {
  user: { select: { id: true, name: true } },
} as const satisfies Prisma.CashSessionInclude;

type SessionRow = Prisma.CashSessionGetPayload<{ include: typeof sessionInclude }>;

interface Movement {
  method: PaymentMethodValue;
  currency: CurrencyValue;
  amount: Prisma.Decimal;
}

const sumOf = (rows: Movement[], method: PaymentMethodValue, currency: CurrencyValue): Money =>
  rows
    .filter((r) => r.method === method && r.currency === currency)
    .reduce((sum, r) => sum.plus(r.amount), D(0));

/** Esperado de efectivo por moneda: fondo + cobros efectivo − reembolsos efectivo. */
export const expectedCash = (
  session: { openingMxn: Prisma.Decimal; openingUsd: Prisma.Decimal },
  payments: Movement[],
  refunds: Movement[]
): { mxn: Money; usd: Money } => ({
  mxn: D(session.openingMxn).plus(sumOf(payments, "CASH", "MXN")).minus(sumOf(refunds, "CASH", "MXN")),
  usd: D(session.openingUsd).plus(sumOf(payments, "CASH", "USD")).minus(sumOf(refunds, "CASH", "USD")),
});

/** Cobros y reembolsos ligados a las cajas dadas (para totales y movimientos). */
const movementsOf = async (db: Tx, sessionIds: string[], withDetail: boolean) => {
  const [payments, refunds] = await Promise.all([
    db.reservationPayment.findMany({
      where: { cashSessionId: { in: sessionIds } },
      orderBy: { createdAt: "asc" },
      select: {
        cashSessionId: true,
        folio: true,
        method: true,
        currency: true,
        amount: true,
        createdAt: true,
        ...(withDetail ? { reservation: { select: { folio: true, guestName: true } } } : {}),
      },
    }),
    db.paymentRefund.findMany({
      where: { cashSessionId: { in: sessionIds } },
      orderBy: { createdAt: "asc" },
      select: {
        cashSessionId: true,
        method: true,
        currency: true,
        amount: true,
        createdAt: true,
        ...(withDetail
          ? {
              payment: {
                select: { folio: true, reservation: { select: { folio: true, guestName: true } } },
              },
            }
          : {}),
      },
    }),
  ]);
  return { payments, refunds };
};

/** Resúmenes de caja (totales por método/moneda, esperado y diferencia). */
export const summarizeSessions = async (
  db: Tx,
  sessions: SessionRow[],
  withMovements = false
): Promise<CashSessionSummary[]> => {
  if (sessions.length === 0) return [];
  const { payments, refunds } = await movementsOf(db, sessions.map((s) => s.id), withMovements);

  return sessions.map((session) => {
    const pay = payments.filter((p) => p.cashSessionId === session.id);
    const ref = refunds.filter((r) => r.cashSessionId === session.id);
    const live = expectedCash(session, pay, ref);
    const expectedMxn = session.expectedMxn ? D(session.expectedMxn) : live.mxn;
    const expectedUsd = session.expectedUsd ? D(session.expectedUsd) : live.usd;
    const closed = session.status === "CLOSED";

    const summary: CashSessionSummary = {
      id: session.id,
      folio: session.folio,
      status: session.status,
      user: { id: session.user.id, name: session.user.name },
      usdRate: Number(D(session.usdRate).toFixed(6)),
      openingMxn: num(D(session.openingMxn)),
      openingUsd: num(D(session.openingUsd)),
      openedAt: session.openedAt.toISOString(),
      closedAt: session.closedAt?.toISOString() ?? null,
      totals: {
        cashMxn: num(sumOf(pay, "CASH", "MXN")),
        cashUsd: num(sumOf(pay, "CASH", "USD")),
        cardMxn: num(sumOf(pay, "CARD_TERMINAL", "MXN")),
        cardUsd: num(sumOf(pay, "CARD_TERMINAL", "USD")),
        transferMxn: num(sumOf(pay, "TRANSFER", "MXN")),
        transferUsd: num(sumOf(pay, "TRANSFER", "USD")),
        refundsCashMxn: num(sumOf(ref, "CASH", "MXN")),
        refundsCashUsd: num(sumOf(ref, "CASH", "USD")),
      },
      expectedMxn: num(expectedMxn),
      expectedUsd: num(expectedUsd),
      countedMxn: session.countedMxn ? num(D(session.countedMxn)) : null,
      countedUsd: session.countedUsd ? num(D(session.countedUsd)) : null,
      differenceMxn: closed && session.countedMxn ? num(D(session.countedMxn).minus(expectedMxn)) : null,
      differenceUsd: closed && session.countedUsd ? num(D(session.countedUsd).minus(expectedUsd)) : null,
      differenceReason: session.differenceReason,
      notes: session.notes,
    };

    if (withMovements) {
      const rows: Array<CashMovementRow & { sort: number }> = [
        ...pay.map((p) => {
          const detail = p as typeof p & { reservation: { folio: string; guestName: string } };
          return {
            kind: "PAYMENT" as const,
            folio: p.folio,
            reservationFolio: detail.reservation.folio,
            guestName: detail.reservation.guestName,
            method: p.method,
            amount: num(D(p.amount)),
            currency: p.currency,
            at: p.createdAt.toISOString(),
            sort: p.createdAt.getTime(),
          };
        }),
        ...ref.map((r) => {
          const detail = r as typeof r & {
            payment: { folio: string; reservation: { folio: string; guestName: string } };
          };
          return {
            kind: "REFUND" as const,
            folio: detail.payment.folio,
            reservationFolio: detail.payment.reservation.folio,
            guestName: detail.payment.reservation.guestName,
            method: r.method,
            amount: num(D(r.amount)),
            currency: r.currency,
            at: r.createdAt.toISOString(),
            sort: r.createdAt.getTime(),
          };
        }),
      ].sort((a, b) => a.sort - b.sort);
      summary.movements = rows.map(({ sort: _sort, ...row }) => row);
    }
    return summary;
  });
};

/** Caja abierta de un usuario (o `null`). */
export const openSessionOf = (db: Tx, userId: string) =>
  db.cashSession.findFirst({ where: { userId, status: "OPEN" }, include: sessionInclude });

/** Resumen de la caja abierta del actor, o `null`. */
export const currentSummary = async (db: Tx, userId: string): Promise<CashSessionSummary | null> => {
  const session = await openSessionOf(db, userId);
  if (!session) return null;
  return (await summarizeSessions(db, [session]))[0];
};

export const sessionOrThrow = async (db: Tx, id: string): Promise<SessionRow> => {
  const session = await db.cashSession.findUnique({ where: { id }, include: sessionInclude });
  if (!session) throw new HttpError(404, "CASH_SESSION_NOT_FOUND");
  return session;
};
