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
] as const;

export type ReservationStatusValue = (typeof RESERVATION_STATUSES)[number];

/** Estados que ocupan la habitación para el traslape de fechas. */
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
  updatedAt: string;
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
  };
  arrivals: ReservationRow[];
  departures: ReservationRow[];
  inHouse: ReservationRow[];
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
  nightlyRate: number;
  channel?: ReservationChannelValue | null;
  notes?: string | null;
}

export interface ReservationUpdateInput extends Partial<ReservationCreateInput> {}

export interface ReservationCheckInInput {
  roomId: string;
}

export interface ReservationCancelInput {
  reason?: string | null;
}

