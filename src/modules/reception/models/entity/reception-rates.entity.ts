/**
 * Tipos de la Fase 4 de recepción: tarifas, paquetes, cupos por tipo, políticas
 * de cancelación, lista de espera y ajustes. Dinero en JSON como `number` a 2
 * decimales (convención del módulo); fechas de vigencia como `YYYY-MM-DD`.
 */
import type { CurrencyValue } from "./reception.entity";

export const WAITLIST_STATUSES = ["WAITING", "OFFERED", "BOOKED", "EXPIRED", "CANCELLED"] as const;
export type WaitlistStatusValue = (typeof WAITLIST_STATUSES)[number];

/** Política fotografiada en la reserva (los cambios posteriores a la política no la afectan). */
export interface CancellationPolicySnapshot {
  name: string;
  freeCancellationHours: number | null;
  refundPercent: number;
  penaltyNights: number;
  noShowNights: number;
}

export interface PolicyRow extends CancellationPolicySnapshot {
  id: string;
  description: string | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PolicyInput {
  name: string;
  description?: string | null;
  freeCancellationHours?: number | null;
  refundPercent?: number;
  penaltyNights?: number;
  noShowNights?: number;
  active?: boolean;
}

export interface NamedRef {
  id: string;
  name: string;
}

export interface RateRow {
  id: string;
  name: string;
  roomType: NamedRef;
  currency: CurrencyValue;
  nightlyRate: number;
  weekendRate: number | null;
  startDate: string;
  endDate: string;
  minNights: number;
  priority: number;
  policy: NamedRef | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RateInput {
  name: string;
  roomTypeId: string;
  currency: CurrencyValue;
  nightlyRate: number;
  weekendRate?: number | null;
  startDate: string;
  endDate: string;
  minNights?: number;
  priority?: number;
  cancellationPolicyId?: string | null;
  active?: boolean;
}

export interface PackageRow {
  id: string;
  name: string;
  description: string | null;
  includes: string | null;
  roomType: NamedRef;
  currency: CurrencyValue;
  price: number;
  nights: number;
  startDate: string;
  endDate: string;
  policy: NamedRef | null;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PackageInput {
  name: string;
  description?: string | null;
  includes?: string | null;
  roomTypeId: string;
  currency: CurrencyValue;
  price: number;
  nights: number;
  startDate: string;
  endDate: string;
  cancellationPolicyId?: string | null;
  active?: boolean;
}

export interface QuotaRow {
  id: string;
  roomType: NamedRef;
  startDate: string;
  endDate: string;
  maxRooms: number;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface QuotaInput {
  roomTypeId: string;
  startDate: string;
  endDate: string;
  maxRooms: number;
  notes?: string | null;
}

export interface ReceptionSettingsRow {
  occupancyAlertPercent: number;
  waitlistHoldMinutes: number;
  updatedAt: string;
}

export interface ReceptionSettingsInput {
  occupancyAlertPercent: number;
  waitlistHoldMinutes: number;
}

export interface NightAmount {
  date: string;
  amount: number;
}

/** Origen del precio de una reserva. */
export type PricingSource = "RATE" | "PACKAGE" | "MANUAL";

/** Desglose del precio guardado en `Reservation.pricing`. */
export interface ReservationPricing {
  source: PricingSource;
  rateId: string | null;
  packageId: string | null;
  name: string | null;
  currency: CurrencyValue;
  nights: NightAmount[];
  total: number;
}

export interface QuoteRate {
  rateId: string;
  name: string;
  currency: CurrencyValue;
  total: number;
  nightly: NightAmount[];
  minNights: number;
  minNightsOk: boolean;
  policy: CancellationPolicySnapshot | null;
}

export interface QuotePackage {
  packageId: string;
  name: string;
  currency: CurrencyValue;
  price: number;
  nights: number;
  includes: string | null;
  policy: CancellationPolicySnapshot | null;
}

export interface Quote {
  available: boolean;
  soldOutNight?: string;
  nights: number;
  rates: QuoteRate[];
  packages: QuotePackage[];
}

export interface CancellationQuote {
  policy: CancellationPolicySnapshot | null;
  withinFreeWindow: boolean;
  penaltyAmount: number;
  refundSuggested: number;
  currency: CurrencyValue;
}

export interface WaitlistRow {
  id: string;
  status: WaitlistStatusValue;
  roomType: NamedRef;
  arrivalDate: string;
  departureDate: string;
  nights: number;
  guestName: string;
  guestPhone: string | null;
  guestEmail: string | null;
  adults: number;
  children: number;
  notes: string | null;
  reservation: { id: string; folio: string; status: string } | null;
  offerExpiresAt: string | null;
  createdAt: string;
}

export interface WaitlistInput {
  roomTypeId: string;
  arrivalDate: string;
  departureDate: string;
  guestName: string;
  guestPhone?: string | null;
  guestEmail?: string | null;
  adults?: number;
  children?: number;
  notes?: string | null;
}

export interface ForecastDay {
  date: string;
  sold: number;
  capacity: number;
  percent: number;
  alert: boolean;
}

export interface OccupancyForecast {
  threshold: number;
  days: ForecastDay[];
}
