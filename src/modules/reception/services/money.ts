import { Prisma } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { CurrencyValue } from "../models/entity/reception.entity";

export type Money = Prisma.Decimal;

export const D = (value: Prisma.Decimal.Value): Money => new Prisma.Decimal(value);

/** Redondeo a centavos, mitad hacia arriba. */
export const round2 = (value: Money): Money =>
  value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

/** Valor JSON de un monto (convención del módulo: `number` a 2 decimales). */
export const num = (value: Money): number => Number(round2(value).toFixed(2));

/** Monto capturado: > 0 y con a lo más 2 decimales, o 422 `PAYMENT_INVALID_AMOUNT`. */
export const positiveMoney = (value: number): Money => {
  const amount = D(value);
  if (!amount.isFinite() || amount.lessThanOrEqualTo(0) || !amount.equals(round2(amount))) {
    throw new HttpError(422, "PAYMENT_INVALID_AMOUNT");
  }
  return amount;
};

/** Monto no negativo con a lo más 2 decimales (fondo y contado de caja). */
export const nonNegativeMoney = (value: number): Money => {
  const amount = D(value);
  if (!amount.isFinite() || amount.isNegative() || !amount.equals(round2(amount))) {
    throw new HttpError(422, "PAYMENT_INVALID_AMOUNT");
  }
  return amount;
};

/**
 * Foto de la conversión de un cobro: `exchangeRate` es MXN por USD de la caja
 * (1 si la moneda del cobro es la de la reserva) y `appliedAmount` lo que abona
 * a la cuenta, en la moneda de la reserva, redondeado a centavos.
 */
export const convertToAccount = (
  amount: Money,
  from: CurrencyValue,
  accountCurrency: CurrencyValue,
  usdRate: Money | null
): { exchangeRate: Money; appliedAmount: Money } => {
  if (from === accountCurrency) return { exchangeRate: D(1), appliedAmount: round2(amount) };
  if (!usdRate) throw new HttpError(409, "CASH_SESSION_REQUIRED");
  const applied = from === "USD" ? amount.times(usdRate) : amount.dividedBy(usdRate);
  return { exchangeRate: usdRate, appliedAmount: round2(applied) };
};
