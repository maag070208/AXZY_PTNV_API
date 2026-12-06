/**
 * Tipos del módulo de recepción (reservas). Las entidades son la forma en que
 * el servicio entrega las filas al controlador: números ya convertidos desde
 * `Decimal` y fechas de estancia como día de calendario (`YYYY-MM-DD`).
 */

import type {
  CancellationPolicySnapshot,
  ReservationPricing,
} from "./reception-rates.entity";

export const RESERVATION_STATUSES = [
  "PENDING",
  "CONFIRMED",
  "CHECKED_IN",
  "CHECKED_OUT",
  "CANCELLED",
  "NO_SHOW",
  "EXPIRED",
] as const;

export type ReservationStatusValue = (typeof RESERVATION_STATUSES)[number];

/**
 * Estados que ocupan la habitación para el traslape de fechas. Un PENDING solo
 * cuenta mientras su apartado siga vigente (`holdExpiresAt > now`); lo resuelve
 * la condición `occupancyWhere` del servicio.
 */
export const ACTIVE_RESERVATION_STATUSES = [
  "PENDING",
  "CONFIRMED",
  "CHECKED_IN",
] as const;

export const RESERVATION_CHANNELS = ["DIRECT", "WEB", "PHONE", "OTA", "WALK_IN"] as const;

export type ReservationChannelValue = (typeof RESERVATION_CHANNELS)[number];

export const CURRENCIES = ["MXN", "USD"] as const;
export type CurrencyValue = (typeof CURRENCIES)[number];

export const PAYMENT_METHODS = ["CASH", "CARD_TERMINAL", "TRANSFER"] as const;
export type PaymentMethodValue = (typeof PAYMENT_METHODS)[number];

export const CHARGE_TYPES = [
  "EARLY_CHECK_IN",
  "LATE_CHECK_OUT",
  "NO_SHOW",
  "MINIBAR",
  "ROOM_SERVICE",
  "EXTRA",
  "DISCOUNT",
  "CANCELLATION",
] as const;
export type ChargeTypeValue = (typeof CHARGE_TYPES)[number];

export const CASH_SESSION_STATUSES = ["OPEN", "CLOSED"] as const;
export type CashSessionStatusValue = (typeof CASH_SESSION_STATUSES)[number];

export interface ReservationRoomRef {
  id: string;
  number: string;
  /** Nombre del tipo de habitación. */
  type: string;
}

export interface ReservationTypeRef {
  id: string;
  name: string;
}

export interface ReservationRow {
  id: string;
  folio: string;
  status: ReservationStatusValue;
  guestName: string;
  guestEmail: string | null;
  guestPhone: string | null;
  adults: number;
  children: number;
  arrivalDate: string;
  departureDate: string;
  nights: number;
  nightlyRate: number;
  totalAmount: number;
  /** Moneda de la cuenta de la reserva. */
  currency: CurrencyValue;
  /** Saldo de la cuenta (`accountOf`), en la moneda de la reserva; > 0 = debe. */
  balance: number;
  room: ReservationRoomRef | null;
  roomType: ReservationTypeRef | null;
  /** Fin del apartado (solo PENDING); `null` si no expira. */
  holdExpiresAt: string | null;
  createdAt: string;
}

export interface ReservationDetail extends ReservationRow {
  guestDocument: string | null;
  channel: ReservationChannelValue | null;
  notes: string | null;
  createdBy: { id: string; name: string } | null;
  checkedInAt: string | null;
  checkedOutAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
  passCode: string | null;
  earlyCheckIn: boolean;
  lateCheckOutTime: string | null;
  noShowAt: string | null;
  noShowReason: string | null;
  guests: ReservationGuestRow[];
  /** Tarifa/paquete con el que se calculó el precio (null = tarifa manual). */
  rate: ReservationTypeRef | null;
  package: ReservationTypeRef | null;
  pricing: ReservationPricing | null;
  /** Política de cancelación fotografiada al crear la reserva. */
  cancellationPolicy: CancellationPolicySnapshot | null;
  updatedAt: string;
}

/** Acompañante de la reserva (el titular vive en la propia reserva). */
export interface ReservationGuestRow {
  id: string;
  reservationId: string;
  fullName: string;
  document: string | null;
  isMinor: boolean;
  createdAt: string;
}

export const RESERVATION_EVENT_TYPES = [
  "CREATED",
  "UPDATED",
  "HELD",
  "CONFIRMED",
  "CHECKED_IN",
  "CHECKED_OUT",
  "CANCELLED",
  "EXPIRED",
  "NO_SHOW",
  "ROOM_MOVED",
  "EARLY_CHECK_IN",
  "LATE_CHECK_OUT",
  "GUEST_ADDED",
  "GUEST_REMOVED",
  "PASS_ISSUED",
  "CHARGE_ADDED",
  "CHARGE_VOIDED",
  "PAYMENT_RECORDED",
  "PAYMENT_REFUNDED",
  "TAX_PROFILE_UPDATED",
  "WAITLIST_OFFERED",
] as const;

export type ReservationEventTypeValue = (typeof RESERVATION_EVENT_TYPES)[number];

export interface ReservationEventRow {
  id: string;
  type: ReservationEventTypeValue;
  detail: unknown;
  actor: { id: string; name: string } | null;
  createdAt: string;
}

export interface ReservationPass {
  code: string;
  folio: string;
  validFrom: string;
  validTo: string;
}

export interface AvailableRoomRow {
  id: string;
  number: string;
  type: ReservationTypeRef;
  zone: { id: string; name: string };
  capacity: number;
}

/** Tipo de habitación activo, para el alta de reservas. */
export interface RoomTypeOption {
  id: string;
  name: string;
  capacity: number;
}

export interface ReceptionDashboard {
  date: string;
  counts: {
    arrivals: number;
    departures: number;
    inHouse: number;
    availableRooms: number;
    occupiedRooms: number;
    totalRooms: number;
    /** Habitaciones en limpieza. */
    cleaningRooms: number;
    /** `AVAILABLE` y sin ocupación hoy: listas para vender. */
    readyRooms: number;
    /** Reservas en casa con saldo > 0 (moneda de cada reserva). */
    balanceDue: number;
  };
  /** Caja abierta del actor, o `null`. */
  cashSession: CashSessionSummary | null;
  waitlist: { waiting: number; offered: number };
  /** Primer día de los próximos 7 que pasa el umbral de ocupación, o `null`. */
  occupancyAlert: { date: string; percent: number } | null;
  /** Día de negocio actual y si está cerrado (bloquea cobros y transiciones). */
  businessDay: { date: string; closed: boolean };
  arrivals: ReservationRow[];
  departures: ReservationRow[];
  inHouse: ReservationRow[];
  rooms: DashboardRoom[];
  housekeeping: DashboardHousekeepingTask[];
}

export interface DashboardRoom {
  id: string;
  number: string;
  type: string;
  zone: string;
  status: string;
  reservation: { id: string; folio: string; guestName: string; departureDate: string } | null;
}

export interface DashboardHousekeepingTask {
  id: string;
  roomNumber: string;
  status: string;
  cleaningType: string;
  assignedTo: { id: string; name: string } | null;
}

/** Alta de reserva (el folio, el total y el estado inicial los pone el API). */
export interface ReservationCreateInput {
  guestName: string;
  guestEmail?: string | null;
  guestPhone?: string | null;
  guestDocument?: string | null;
  adults?: number;
  children?: number;
  arrivalDate: string;
  departureDate: string;
  roomTypeId?: string | null;
  /**
   * Habitación a ocupar desde el alta. Con `holdMinutes` la reserva nace
   * PENDING y aparta la habitación; sin él nace CONFIRMED.
   */
  roomId?: string | null;
  /** Apartado en minutos: 1..120. Exige `roomId`. */
  holdMinutes?: number | null;
  /** Tarifa manual por noche; se ignora con `rateId`/`packageId`. */
  nightlyRate?: number;
  rateId?: string | null;
  packageId?: string | null;
  currency?: CurrencyValue;
  channel?: ReservationChannelValue | null;
  notes?: string | null;
}

export interface ReservationUpdateInput extends Partial<ReservationCreateInput> {}

export interface ReservationCheckInInput {
  roomId?: string | null;
}

export interface ReservationHoldInput {
  roomId: string;
  /** Minutos de vigencia del apartado (1..120). */
  minutes?: number;
}

export interface ReservationCancelInput {
  reason?: string | null;
}


export interface CompanionInput {
  fullName: string;
  document?: string | null;
  isMinor?: boolean;
}

export interface WalkInInput {
  guestName: string;
  guestPhone?: string | null;
  guestEmail?: string | null;
  guestDocument?: string | null;
  adults: number;
  children: number;
  departureDate: string;
  roomId: string;
  nightlyRate?: number;
  rateId?: string | null;
  packageId?: string | null;
  currency?: CurrencyValue;
  notes?: string | null;
  companions?: CompanionInput[];
  /** Cobro inicial, registrado en la misma transacción (exige `Idempotency-Key`). */
  payment?: PaymentInput;
}

export interface NoShowInput {
  reason?: string | null;
}

export interface MoveRoomInput {
  roomId: string;
  reason?: string | null;
}

export interface EarlyCheckInInput {
  enabled: boolean;
  /** Si viene (> 0) crea el cargo `EARLY_CHECK_IN` en la misma transacción. */
  chargeAmount?: number;
}

export interface LateCheckoutInput {
  /** "HH:mm" o `null` para quitar la marca. */
  time: string | null;
  /** Si viene (> 0) crea el cargo `LATE_CHECK_OUT` en la misma transacción. */
  chargeAmount?: number;
}

// ── Cuenta, cobros y caja (Fase 2) ───────────────────────────────────────────
// Dinero en JSON como `number` redondeado a 2 decimales (convención del módulo:
// `nightlyRate`/`totalAmount`); toda la aritmética se hace con `Prisma.Decimal`.

export interface ChargeInput {
  type: ChargeTypeValue;
  description: string;
  quantity?: number;
  unitAmount: number;
}

export interface PaymentInput {
  method: PaymentMethodValue;
  amount: number;
  currency: CurrencyValue;
  reference?: string | null;
}

export interface RefundInput {
  method: PaymentMethodValue;
  amount: number;
  currency: CurrencyValue;
  reason: string;
}

export interface TaxProfileInput {
  rfc: string;
  legalName: string;
  taxRegime: string;
  cfdiUse: string;
  zipCode: string;
  email?: string | null;
}

export interface CashOpenInput {
  usdRate: number;
  openingMxn?: number;
  openingUsd?: number;
  notes?: string | null;
}

export interface CashCloseInput {
  countedMxn: number;
  countedUsd: number;
  differenceReason?: string | null;
}

export interface UserRef {
  id: string;
  name: string;
}

export interface TaxProfileRow {
  id: string;
  reservationId: string;
  rfc: string;
  legalName: string;
  taxRegime: string;
  cfdiUse: string;
  zipCode: string;
  email: string | null;
  updatedAt: string;
}

export interface ChargeRow {
  id: string;
  type: ChargeTypeValue;
  description: string;
  quantity: number;
  unitAmount: number;
  amount: number;
  createdAt: string;
  createdBy: UserRef;
  voidedAt: string | null;
  voidReason: string | null;
  voidedBy: UserRef | null;
}

export interface RefundRow {
  id: string;
  method: PaymentMethodValue;
  amount: number;
  currency: CurrencyValue;
  appliedAmount: number;
  reason: string;
  createdAt: string;
  createdBy: UserRef;
}

export interface PaymentRow {
  id: string;
  folio: string;
  method: PaymentMethodValue;
  amount: number;
  currency: CurrencyValue;
  exchangeRate: number;
  appliedAmount: number;
  reference: string | null;
  createdAt: string;
  createdBy: UserRef;
  cashSessionFolio: string | null;
  refunds: RefundRow[];
}

export interface ReservationAccount {
  reservationId: string;
  folio: string;
  currency: CurrencyValue;
  /** Hospedaje (`totalAmount`). */
  lodging: number;
  charges: ChargeRow[];
  payments: PaymentRow[];
  totals: { charges: number; paid: number; refunded: number; balance: number };
  taxProfile: TaxProfileRow | null;
}

export interface CashMovementRow {
  kind: "PAYMENT" | "REFUND";
  folio: string;
  reservationFolio: string;
  guestName: string;
  method: PaymentMethodValue;
  amount: number;
  currency: CurrencyValue;
  at: string;
}

export interface CashSessionSummary {
  id: string;
  folio: string;
  status: CashSessionStatusValue;
  user: UserRef;
  usdRate: number;
  openingMxn: number;
  openingUsd: number;
  openedAt: string;
  closedAt: string | null;
  totals: {
    cashMxn: number;
    cashUsd: number;
    cardMxn: number;
    cardUsd: number;
    transferMxn: number;
    transferUsd: number;
    refundsCashMxn: number;
    refundsCashUsd: number;
  };
  /** En una caja abierta es el esperado en vivo; en una cerrada, el de la hora del corte. */
  expectedMxn: number;
  expectedUsd: number;
  countedMxn: number | null;
  countedUsd: number | null;
  differenceMxn: number | null;
  differenceUsd: number | null;
  differenceReason: string | null;
  notes: string | null;
  movements?: CashMovementRow[];
}
