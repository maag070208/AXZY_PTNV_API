import { Prisma, type PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import {
  filterDateRange,
  filterEnum,
  filterText,
  orderByOf,
  type ITDataTableFetchParams,
  type ITDataTableResponse,
} from "@core/utils/table";
import { broadcastReservationEvent } from "@core/services/ably";
import { serializable } from "@modules/inventory/services/transaction";
import { isValidRfc, normalizeRfc } from "@modules/kitchen/services/supplier-rules";
import {
  CASH_SESSION_STATUSES,
  type CashCloseInput,
  type CashOpenInput,
  type CashSessionSummary,
  type ChargeInput,
  type PaymentInput,
  type RefundInput,
  type ReservationAccount,
  type TaxProfileInput,
  type TaxProfileRow,
} from "../models/entity/reception.entity";
import { dateKeyOf } from "./reservation-rules";
import { recordReservationEvent } from "./reservation-events";
import { assertBusinessDayOpen } from "./business-day";
import { D, convertToAccount, nonNegativeMoney, num, positiveMoney, round2 } from "./money";
import { loadAccount, toTaxProfile } from "./reception-account";
import {
  currentSummary,
  expectedCash,
  openSessionOf,
  sessionInclude,
  sessionOrThrow,
  summarizeSessions,
} from "./cash-session";

type Tx = Prisma.TransactionClient;

/** Estados en los que ya no se puede tocar la cuenta con cargos. */
const CHARGE_LOCKED = ["CANCELLED", "EXPIRED", "CHECKED_OUT"] as const;
/** Estados en los que ya no se acepta un cobro. */
const PAYMENT_LOCKED = ["CANCELLED", "EXPIRED"] as const;

const MAX_UNIQUE_RETRIES = 2;

/** Folio `PREFIX-000001` consecutivo global (sin reinicio anual: el folio es único). */
export const nextSequenceFolio = async (
  tx: Tx,
  type: "PAYMENT" | "CASH_SESSION" | "NIGHT_AUDIT",
  prefix: string
): Promise<string> => {
  const rows = await tx.$queryRaw<Array<{ last: number }>>`
    INSERT INTO document_sequences ("type", "year", "last", "updatedAt")
    VALUES (${type}, 0, 1, now())
    ON CONFLICT ("type", "year") DO UPDATE SET "last" = document_sequences."last" + 1, "updatedAt" = now()
    RETURNING "last"
  `;
  return `${prefix}-${String(Number(rows[0]?.last ?? 1)).padStart(6, "0")}`;
};

export const audit = (
  tx: Tx,
  actorId: string,
  action: string,
  entityType: string,
  entityId: string,
  newState: Prisma.InputJsonValue
) =>
  tx.auditLog.create({
    data: { action, entityType, entityId, userId: actorId, newState },
  });

const isIdempotencyConflict = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  err.code === "P2002" &&
  ([] as string[]).concat((err.meta?.target as string[] | string) ?? []).includes("idempotencyKey");

/** Repite la transacción si dos peticiones con la misma clave chocaron al insertar. */
const withIdempotentRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isIdempotencyConflict(err) || attempt >= MAX_UNIQUE_RETRIES) throw err;
    }
  }
};

// ── Operaciones dentro de una transacción (las reusa el walk-in y el check-in) ─

export interface TxResult {
  /** `true` si la clave ya existía y se devolvió el resultado anterior. */
  replayed: boolean;
}

/**
 * Registra un cobro. Idempotente por `key`: repetirla devuelve el resultado
 * anterior sin duplicar. Efectivo, dólares o conversión entre monedas exigen la
 * caja abierta del actor (de ahí sale el tipo de cambio).
 */
export const recordPaymentTx = async (
  tx: Tx,
  args: { reservationId: string; input: PaymentInput; key: string; actorId: string }
): Promise<TxResult> => {
  const { reservationId, input, key, actorId } = args;

  const previous = await tx.reservationPayment.findUnique({ where: { idempotencyKey: key } });
  if (previous) {
    if (previous.createdById !== actorId || previous.reservationId !== reservationId) {
      throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED");
    }
    return { replayed: true };
  }
  await assertBusinessDayOpen(tx);

  const reservation = await tx.reservation.findUnique({
    where: { id: reservationId },
    select: { id: true, folio: true, status: true, currency: true },
  });
  if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
  if ((PAYMENT_LOCKED as readonly string[]).includes(reservation.status)) {
    throw new HttpError(409, "RESERVATION_LOCKED");
  }

  const amount = positiveMoney(input.amount);
  const session = await openSessionOf(tx, actorId);
  const needsSession =
    input.method === "CASH" || input.currency === "USD" || input.currency !== reservation.currency;
  if (needsSession && !session) throw new HttpError(409, "CASH_SESSION_REQUIRED");

  const { exchangeRate, appliedAmount } = convertToAccount(
    amount,
    input.currency,
    reservation.currency,
    session ? D(session.usdRate) : null
  );
  if (appliedAmount.lessThanOrEqualTo(0)) throw new HttpError(422, "PAYMENT_INVALID_AMOUNT");

  const folio = await nextSequenceFolio(tx, "PAYMENT", "PG");
  const payment = await tx.reservationPayment.create({
    data: {
      folio,
      reservationId,
      cashSessionId: session?.id ?? null,
      method: input.method,
      amount,
      currency: input.currency,
      exchangeRate,
      appliedAmount,
      reference: input.reference?.trim() || null,
      idempotencyKey: key,
      createdById: actorId,
    },
  });

  const detail = {
    paymentId: payment.id,
    folio,
    method: input.method,
    amount: num(amount),
    currency: input.currency,
    appliedAmount: num(appliedAmount),
    cashSession: session?.folio ?? null,
  };
  await recordReservationEvent(tx, {
    reservationId,
    type: "PAYMENT_RECORDED",
    actorId,
    detail,
  });
  await audit(tx, actorId, "RECEPTION_PAYMENT_RECORDED", "ReservationPayment", payment.id, {
    ...detail,
    reservationFolio: reservation.folio,
  });
  return { replayed: false };
};

/** Cargo en la cuenta de la reserva (cantidad × unitario; el descuento se guarda en negativo). */
export const addChargeTx = async (
  tx: Tx,
  args: { reservationId: string; input: ChargeInput; actorId: string }
): Promise<void> => {
  const { reservationId, input, actorId } = args;
  await assertBusinessDayOpen(tx);
  const reservation = await tx.reservation.findUnique({
    where: { id: reservationId },
    select: { id: true, folio: true, status: true },
  });
  if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
  if ((CHARGE_LOCKED as readonly string[]).includes(reservation.status)) {
    throw new HttpError(409, "RESERVATION_LOCKED");
  }

  const quantity = input.quantity ?? 1;
  if (!Number.isInteger(quantity) || quantity < 1) throw new HttpError(422, "CHARGE_INVALID_AMOUNT");
  const raw = D(input.unitAmount);
  if (!raw.isFinite() || raw.isZero() || !raw.equals(round2(raw))) {
    throw new HttpError(422, "CHARGE_INVALID_AMOUNT");
  }
  // Descuento = siempre negativo; cualquier otro tipo debe ser positivo.
  if (input.type !== "DISCOUNT" && raw.isNegative()) throw new HttpError(422, "CHARGE_INVALID_AMOUNT");
  const unitAmount = input.type === "DISCOUNT" ? raw.abs().negated() : raw;
  const amount = round2(unitAmount.times(quantity));

  const charge = await tx.reservationCharge.create({
    data: {
      reservationId,
      type: input.type,
      description: input.description.trim(),
      quantity,
      unitAmount,
      amount,
      createdById: actorId,
    },
  });
  const detail = {
    chargeId: charge.id,
    type: input.type,
    description: charge.description,
    amount: num(amount),
  };
  await recordReservationEvent(tx, { reservationId, type: "CHARGE_ADDED", actorId, detail });
  await audit(tx, actorId, "RECEPTION_CHARGE_ADDED", "ReservationCharge", charge.id, {
    ...detail,
    reservationFolio: reservation.folio,
  });
};

// ── Servicio ────────────────────────────────────────────────────────────────

export class ReceptionPaymentsService {
  constructor(private readonly db: PrismaClient = prismaClient) {}

  getAccount(reservationId: string): Promise<ReservationAccount> {
    return loadAccount(this.db, reservationId);
  }

  async addCharge(
    reservationId: string,
    input: ChargeInput,
    actorId: string
  ): Promise<ReservationAccount> {
    const account = await serializable(this.db, async (tx) => {
      await addChargeTx(tx, { reservationId, input, actorId });
      return loadAccount(tx, reservationId);
    });
    await this.announce("CHARGE_ADDED", reservationId, actorId);
    return account;
  }

  async voidCharge(
    chargeId: string,
    reason: string,
    actorId: string
  ): Promise<ReservationAccount> {
    const { account, reservationId } = await serializable(this.db, async (tx) => {
      await assertBusinessDayOpen(tx);
      const charge = await tx.reservationCharge.findUnique({
        where: { id: chargeId },
        include: { reservation: { select: { folio: true, status: true } } },
      });
      if (!charge) throw new HttpError(404, "CHARGE_NOT_FOUND");
      if (charge.voidedAt) throw new HttpError(409, "CHARGE_ALREADY_VOIDED");
      if ((CHARGE_LOCKED as readonly string[]).includes(charge.reservation.status)) {
        throw new HttpError(409, "RESERVATION_LOCKED");
      }
      await tx.reservationCharge.update({
        where: { id: chargeId },
        data: { voidedAt: new Date(), voidReason: reason.trim(), voidedById: actorId },
      });
      const detail = {
        chargeId,
        type: charge.type,
        amount: num(D(charge.amount)),
        reason: reason.trim(),
      };
      await recordReservationEvent(tx, {
        reservationId: charge.reservationId,
        type: "CHARGE_VOIDED",
        actorId,
        detail,
      });
      await audit(tx, actorId, "RECEPTION_CHARGE_VOIDED", "ReservationCharge", chargeId, {
        ...detail,
        reservationFolio: charge.reservation.folio,
      });
      return {
        reservationId: charge.reservationId,
        account: await loadAccount(tx, charge.reservationId),
      };
    });
    await this.announce("CHARGE_VOIDED", reservationId, actorId);
    return account;
  }

  async recordPayment(
    reservationId: string,
    input: PaymentInput,
    key: string,
    actorId: string
  ): Promise<ReservationAccount> {
    const { account, replayed } = await withIdempotentRetry(() =>
      serializable(this.db, async (tx) => {
        const { replayed } = await recordPaymentTx(tx, { reservationId, input, key, actorId });
        return { replayed, account: await loadAccount(tx, reservationId) };
      })
    );
    if (!replayed) await this.announce("PAYMENT_RECORDED", reservationId, actorId);
    return account;
  }

  async refund(
    paymentId: string,
    input: RefundInput,
    key: string,
    actorId: string
  ): Promise<ReservationAccount> {
    const { account, reservationId, replayed } = await withIdempotentRetry(() =>
      serializable(this.db, async (tx) => {
        const payment = await tx.reservationPayment.findUnique({
          where: { id: paymentId },
          include: {
            refunds: { select: { appliedAmount: true } },
            reservation: { select: { id: true, folio: true, currency: true } },
          },
        });
        if (!payment) throw new HttpError(404, "PAYMENT_NOT_FOUND");
        const reservationId = payment.reservationId;

        const previous = await tx.paymentRefund.findUnique({ where: { idempotencyKey: key } });
        if (previous) {
          if (previous.createdById !== actorId || previous.paymentId !== paymentId) {
            throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED");
          }
          return { replayed: true, reservationId, account: await loadAccount(tx, reservationId) };
        }
        await assertBusinessDayOpen(tx);

        const amount = positiveMoney(input.amount);
        const session = await openSessionOf(tx, actorId);
        const needsSession =
          input.method === "CASH" ||
          input.currency === "USD" ||
          input.currency !== payment.reservation.currency;
        if (needsSession && !session) throw new HttpError(409, "CASH_SESSION_REQUIRED");

        const { exchangeRate, appliedAmount } = convertToAccount(
          amount,
          input.currency,
          payment.reservation.currency,
          session ? D(session.usdRate) : null
        );
        if (appliedAmount.lessThanOrEqualTo(0)) throw new HttpError(422, "PAYMENT_INVALID_AMOUNT");

        const refunded = payment.refunds.reduce((sum, r) => sum.plus(r.appliedAmount), D(0));
        if (refunded.plus(appliedAmount).greaterThan(payment.appliedAmount)) {
          throw new HttpError(422, "REFUND_EXCEEDS_PAYMENT");
        }

        const refund = await tx.paymentRefund.create({
          data: {
            paymentId,
            cashSessionId: session?.id ?? null,
            method: input.method,
            amount,
            currency: input.currency,
            exchangeRate,
            appliedAmount,
            reason: input.reason.trim(),
            idempotencyKey: key,
            createdById: actorId,
          },
        });
        const detail = {
          refundId: refund.id,
          paymentFolio: payment.folio,
          method: input.method,
          amount: num(amount),
          currency: input.currency,
          appliedAmount: num(appliedAmount),
          reason: input.reason.trim(),
        };
        await recordReservationEvent(tx, {
          reservationId,
          type: "PAYMENT_REFUNDED",
          actorId,
          detail,
        });
        await audit(tx, actorId, "RECEPTION_PAYMENT_REFUNDED", "PaymentRefund", refund.id, {
          ...detail,
          reservationFolio: payment.reservation.folio,
        });
        return { replayed: false, reservationId, account: await loadAccount(tx, reservationId) };
      })
    );
    if (!replayed) await this.announce("PAYMENT_REFUNDED", reservationId, actorId);
    return account;
  }

  /** Datos fiscales de la reserva (1:1, se reemplazan completos). */
  async upsertTaxProfile(
    reservationId: string,
    input: TaxProfileInput,
    actorId: string
  ): Promise<TaxProfileRow> {
    const rfc = normalizeRfc(input.rfc);
    if (!rfc || !isValidRfc(rfc)) throw new HttpError(422, "INVALID_RFC");

    return serializable(this.db, async (tx) => {
      const reservation = await tx.reservation.findUnique({
        where: { id: reservationId },
        select: { id: true, folio: true },
      });
      if (!reservation) throw new HttpError(404, "RESERVATION_NOT_FOUND");
      const data = {
        rfc,
        legalName: input.legalName.trim(),
        taxRegime: input.taxRegime.trim(),
        cfdiUse: input.cfdiUse.trim(),
        zipCode: input.zipCode.trim(),
        email: input.email?.trim() || null,
      };
      const profile = await tx.reservationTaxProfile.upsert({
        where: { reservationId },
        create: { reservationId, ...data },
        update: data,
      });
      await recordReservationEvent(tx, {
        reservationId,
        type: "TAX_PROFILE_UPDATED",
        actorId,
        detail: { rfc, legalName: data.legalName },
      });
      await audit(tx, actorId, "RECEPTION_TAX_PROFILE_UPDATED", "ReservationTaxProfile", profile.id, {
        reservationFolio: reservation.folio,
        rfc,
        legalName: data.legalName,
      });
      return toTaxProfile(profile);
    });
  }

  // ── Caja ──────────────────────────────────────────────────────────────────

  current(actorId: string): Promise<CashSessionSummary | null> {
    return currentSummary(this.db, actorId);
  }

  async openSession(input: CashOpenInput, actorId: string): Promise<CashSessionSummary> {
    const usdRate = D(input.usdRate);
    if (!usdRate.isFinite() || usdRate.lessThanOrEqualTo(0)) throw new HttpError(422, "CASH_INVALID_RATE");
    const openingMxn = nonNegativeMoney(input.openingMxn ?? 0);
    const openingUsd = nonNegativeMoney(input.openingUsd ?? 0);

    try {
      return await serializable(this.db, async (tx) => {
        if (await openSessionOf(tx, actorId)) throw new HttpError(409, "CASH_SESSION_ALREADY_OPEN");
        const folio = await nextSequenceFolio(tx, "CASH_SESSION", "CJ");
        const created = await tx.cashSession.create({
          data: {
            folio,
            userId: actorId,
            usdRate,
            openingMxn,
            openingUsd,
            notes: input.notes?.trim() || null,
          },
          include: sessionInclude,
        });
        await audit(tx, actorId, "CASH_SESSION_OPENED", "CashSession", created.id, {
          folio,
          usdRate: Number(usdRate.toFixed(6)),
          openingMxn: num(openingMxn),
          openingUsd: num(openingUsd),
        });
        return (await summarizeSessions(tx, [created]))[0];
      });
    } catch (err) {
      // El índice único parcial (un OPEN por usuario) frena la carrera de dos aperturas.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new HttpError(409, "CASH_SESSION_ALREADY_OPEN");
      }
      throw err;
    }
  }

  /**
   * Cierre: esperado de efectivo por moneda (fondo + cobros − reembolsos en
   * efectivo). Contado ≠ esperado exige motivo. Solo el dueño de la caja o quien
   * tenga `reception.refund` (`canSupervise`) puede cerrarla.
   */
  async closeSession(
    id: string,
    input: CashCloseInput,
    actorId: string,
    canSupervise: boolean
  ): Promise<CashSessionSummary> {
    const countedMxn = nonNegativeMoney(input.countedMxn);
    const countedUsd = nonNegativeMoney(input.countedUsd);

    return serializable(this.db, async (tx) => {
      const session = await sessionOrThrow(tx, id);
      if (session.userId !== actorId && !canSupervise) {
        throw new HttpError(403, "INSUFFICIENT_PERMISSIONS");
      }
      if (session.status === "CLOSED") throw new HttpError(409, "CASH_SESSION_CLOSED");

      const [payments, refunds] = await Promise.all([
        tx.reservationPayment.findMany({
          where: { cashSessionId: id },
          select: { method: true, currency: true, amount: true },
        }),
        tx.paymentRefund.findMany({
          where: { cashSessionId: id },
          select: { method: true, currency: true, amount: true },
        }),
      ]);
      const expected = expectedCash(session, payments, refunds);
      const differs = !countedMxn.equals(expected.mxn) || !countedUsd.equals(expected.usd);
      const reason = input.differenceReason?.trim() || null;
      if (differs && !reason) throw new HttpError(422, "CASH_DIFFERENCE_REASON_REQUIRED");

      const closed = await tx.cashSession.update({
        where: { id },
        data: {
          status: "CLOSED",
          closedAt: new Date(),
          expectedMxn: round2(expected.mxn),
          expectedUsd: round2(expected.usd),
          countedMxn,
          countedUsd,
          differenceReason: differs ? reason : null,
        },
        include: sessionInclude,
      });
      await audit(tx, actorId, "CASH_SESSION_CLOSED", "CashSession", id, {
        folio: session.folio,
        expectedMxn: num(expected.mxn),
        expectedUsd: num(expected.usd),
        countedMxn: num(countedMxn),
        countedUsd: num(countedUsd),
        differenceReason: differs ? reason : null,
      });
      return (await summarizeSessions(tx, [closed]))[0];
    });
  }

  async sessionDetail(id: string): Promise<CashSessionSummary> {
    const session = await sessionOrThrow(this.db, id);
    return (await summarizeSessions(this.db, [session], true))[0];
  }

  async sessionsTable(
    params: ITDataTableFetchParams
  ): Promise<ITDataTableResponse<CashSessionSummary>> {
    const f = params.filters;
    const folio = filterText(f, "folio");
    const user = filterText(f, "user");
    const status = filterEnum(f, "status", CASH_SESSION_STATUSES);
    const openedAt = filterDateRange(f, "openedAt");

    const where: Prisma.CashSessionWhereInput = {
      ...(folio ? { folio } : {}),
      ...(status ? { status } : {}),
      ...(openedAt ? { openedAt } : {}),
      ...(user ? { user: { is: { name: user } } } : {}),
    };
    const orderBy = orderByOf(
      params.sort,
      {
        folio: "folio",
        status: "status",
        openedAt: "openedAt",
        user: (direction) => ({ user: { name: direction } }),
      },
      [{ openedAt: "desc" }]
    );

    const [total, rows] = await this.db.$transaction([
      this.db.cashSession.count({ where }),
      this.db.cashSession.findMany({
        where,
        include: sessionInclude,
        orderBy: orderBy as Prisma.CashSessionOrderByWithRelationInput[],
        skip: (params.page - 1) * params.limit,
        take: params.limit,
      }),
    ]);
    return { data: await summarizeSessions(this.db, rows), total };
  }

  /** Avisa por Ably (mismo canal `reception`) que la cuenta de la reserva cambió. */
  private async announce(
    type: "PAYMENT_RECORDED" | "PAYMENT_REFUNDED" | "CHARGE_ADDED" | "CHARGE_VOIDED",
    reservationId: string,
    actorId: string
  ): Promise<void> {
    const r = await this.db.reservation.findUnique({
      where: { id: reservationId },
      include: { room: { select: { id: true, number: true } } },
    });
    if (!r) return;
    void broadcastReservationEvent({
      type,
      actorId,
      reservationId: r.id,
      folio: r.folio,
      status: r.status,
      guestName: r.guestName,
      roomId: r.room?.id ?? null,
      roomNumber: r.room?.number ?? null,
      arrivalDate: dateKeyOf(r.arrivalDate),
      departureDate: dateKeyOf(r.departureDate),
    });
  }
}
