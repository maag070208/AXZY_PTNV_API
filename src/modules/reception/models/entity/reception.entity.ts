/**
 * Tipos del módulo de recepción (reservas). Las entidades son la forma en que
 * el servicio entrega las filas al controlador: números ya convertidos desde
 * `Decimal` y fechas de estancia como día de calendario (`YYYY-MM-DD`).
 */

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
  };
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
  nightlyRate: number;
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
  nightlyRate: number;
  notes?: string | null;
  companions?: CompanionInput[];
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
}

export interface LateCheckoutInput {
  /** "HH:mm" o `null` para quitar la marca. */
  time: string | null;
}
