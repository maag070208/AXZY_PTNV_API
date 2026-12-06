/**
 * Tipos del cierre del día (night audit), las métricas diarias, los reportes
 * por periodo y el historial del huésped. Dinero: `number` a 2 decimales.
 */

import type {
  CurrencyValue,
  PaymentMethodValue,
  ReservationStatusValue,
} from "./reception.entity";

export const NIGHT_AUDIT_STATUSES = ["CLOSED", "REOPENED"] as const;
export type NightAuditStatusValue = (typeof NIGHT_AUDIT_STATUSES)[number];

/** Máximo de días por consulta de reportes. */
export const MAX_REPORT_DAYS = 366;

export interface MethodAmount {
  method: PaymentMethodValue;
  currency: CurrencyValue;
  amount: number;
}

export interface CurrencyBreakdown {
  currency: CurrencyValue;
  roomRevenue: number;
  otherRevenue: number;
}

export interface RoomTypeMetric {
  roomType: string;
  roomsSold: number;
  roomRevenue: number;
}

export interface ChannelMetric {
  channel: string;
  /** Estancias del canal que llegan ese día (con noche vendida). */
  reservations: number;
  roomsSold: number;
  roomRevenue: number;
}

/** Métricas de UN día de negocio: las produce `dailyMetrics` y las guarda el cierre tal cual. */
export interface DailyMetrics {
  date: string;
  roomsAvailable: number;
  roomsSold: number;
  /** roomsSold / roomsAvailable (0..n, no porcentaje). */
  occupancy: number;
  /** Hospedaje en MXN (USD convertido con `usdRate`; sin tipo de cambio los USD quedan en `byCurrency`). */
  roomRevenue: number;
  otherRevenue: number;
  otherByType: Record<string, number>;
  adr: number;
  revpar: number;
  usdRate: number | null;
  payments: MethodAmount[];
  refunds: MethodAmount[];
  arrivals: number;
  departures: number;
  walkIns: number;
  noShows: number;
  cancellations: number;
  byRoomType: RoomTypeMetric[];
  byChannel: ChannelMetric[];
  byCurrency: CurrencyBreakdown[];
}

export type DailyMetricsView = DailyMetrics & { provisional: boolean };

export interface UserRef {
  id: string;
  name: string;
}

export interface PrecheckReservationItem {
  reservationId: string;
  folio: string;
  guestName: string;
  roomNumber?: string;
  /** Solo en el aviso de saldo pendiente (moneda de la reserva). */
  balance?: number;
  currency?: CurrencyValue;
}

export interface PrecheckCashItem {
  cashSessionId: string;
  folio: string;
  user: UserRef;
}

export interface PrecheckIssue {
  code: string;
  count: number;
  items: Array<PrecheckReservationItem | PrecheckCashItem>;
  /** Día relacionado (p. ej. el día previo sin cerrar). */
  date?: string;
}

export interface NightAuditPrecheck {
  date: string;
  canClose: boolean;
  blockers: PrecheckIssue[];
  warnings: PrecheckIssue[];
  metrics: DailyMetricsView;
}

export interface NightAuditCashRow {
  folio: string;
  user: UserRef;
  expectedMxn: number;
  countedMxn: number | null;
  expectedUsd: number;
  countedUsd: number | null;
}

export interface NightAuditDetail {
  id: string;
  folio: string;
  businessDate: string;
  status: NightAuditStatusValue;
  closedBy: UserRef;
  closedAt: string;
  notes: string | null;
  reopenedBy: UserRef | null;
  reopenedAt: string | null;
  reopenReason: string | null;
  metrics: DailyMetricsView;
  cashSessions: NightAuditCashRow[];
}

export interface NightAuditRow {
  id: string;
  folio: string;
  businessDate: string;
  status: NightAuditStatusValue;
  closedBy: UserRef;
  closedAt: string;
  /** `null` mientras el cierre está reabierto (no hay fotografía). */
  roomsSold: number | null;
  occupancy: number | null;
  roomRevenue: number | null;
  totalPayments: number | null;
}

export interface NightAuditCloseInput {
  date: string;
  notes?: string | null;
  markNoShows?: boolean;
}

export interface NightAuditReopenInput {
  reason: string;
}

export interface KpiTotals {
  roomsAvailable: number;
  roomsSold: number;
  occupancy: number;
  roomRevenue: number;
  otherRevenue: number;
  adr: number;
  revpar: number;
  arrivals: number;
  departures: number;
  noShows: number;
  cancellations: number;
  walkIns: number;
  avgLengthOfStay: number;
}

export interface KpiReport {
  from: string;
  to: string;
  days: DailyMetricsView[];
  totals: KpiTotals;
  byRoomType: Array<{ roomType: string; roomsSold: number; roomRevenue: number; adr: number }>;
  byChannel: Array<{ channel: string; reservations: number; roomRevenue: number }>;
  payments: MethodAmount[];
  forecast: Array<{ date: string; sold: number; capacity: number; percent: number }>;
}

export interface GuestHistoryReservation {
  id: string;
  folio: string;
  status: ReservationStatusValue;
  arrivalDate: string;
  departureDate: string;
  room: string | null;
  totalAmount: number;
  currency: CurrencyValue;
  balance: number;
}

export interface GuestHistoryGroup {
  key: string;
  guestName: string;
  guestEmail: string | null;
  guestPhone: string | null;
  stays: number;
  nights: number;
  /** Hospedaje + cargos vigentes de las estancias (en casa o terminadas), en MXN. */
  totalSpent: number;
  lastStay: string | null;
  reservations: GuestHistoryReservation[];
}
