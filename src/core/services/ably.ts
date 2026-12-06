import Ably from "ably";
import { env } from "@core/config/env.config";
import { systemLanguage, type Language } from "@core/i18n";

let ably: Ably.Realtime | null = null;

export const getAbly = (): Ably.Realtime => {
  if (!ably) {
    ably = new Ably.Realtime({ key: env.ABLY_API_KEY });
  }
  return ably;
};

export interface TicketEvent {
  type: "COMMENT" | "STATUS" | "ASSIGNED" | "UPDATED" | "CREATED" | "DELETED";
  ticketId: string;
  data: Record<string, unknown>;
}

export const broadcastTicketEvent = async (event: TicketEvent) => {
  const client = getAbly();
  const channel = client.channels.get(`tickets:${event.ticketId}`);
  await channel.publish(event.type, event.data);
};

export const broadcastToUser = async (userId: string, event: Record<string, unknown>) => {
  const client = getAbly();
  const channel = client.channels.get(`user:${userId}`);
  await channel.publish("NOTIFICATION", event);
};

export interface DashboardEvent {
  scope: "devices" | "tickets" | "custodyLetters" | "exits" | "inventory";
  /** Texto del feed; se formatea en el idioma del sistema al publicar. */
  message: (language: Language) => string;
  targetId?: string;
  deviceId?: string;
}

// Canal único para el dashboard administrativo: cada mutación relevante
// publica un mensaje corto ya formateado; el frontend lo usa tanto para
// refrescar sus KPIs (debounced) como para el feed de actividad en vivo.
export const broadcastDashboardEvent = async ({ message, ...event }: DashboardEvent) => {
  const client = getAbly();
  const channel = client.channels.get("dashboard");
  const lng = await systemLanguage();
  await channel.publish("UPDATE", { ...event, message: message(lng), at: new Date().toISOString() });
};

/** Evento de reservas de recepción: canal `reception` (tablero y lista en vivo). */
export type ReservationEventType =
  | "CREATED"
  | "HELD"
  | "CONFIRMED"
  | "CANCELLED"
  | "EXPIRED"
  | "UPDATED"
  | "CHECKED_IN"
  | "CHECKED_OUT"
  | "NO_SHOW"
  | "ROOM_MOVED"
  | "PAYMENT_RECORDED"
  | "PAYMENT_REFUNDED"
  | "CHARGE_ADDED"
  | "CHARGE_VOIDED"
  | "WAITLIST_OFFERED";

export interface ReservationEvent {
  type: ReservationEventType;
  /** Quién lo provocó: la pantalla no se avisa a sí misma. */
  actorId: string | null;
  reservationId: string;
  folio: string;
  status: string;
  guestName: string;
  roomId: string | null;
  roomNumber: string | null;
  arrivalDate: string;
  departureDate: string;
}

/**
 * Publica el cambio de una reserva para que las pantallas de recepción (y la
 * app del huésped) refresquen sin recargar. Un fallo de Ably NUNCA debe tumbar
 * la operación: la reserva ya quedó confirmada en la base.
 */
export const broadcastReservationEvent = async (event: ReservationEvent) => {
  try {
    const client = getAbly();
    await client.channels
      .get("reception")
      .publish(event.type, { ...event, at: new Date().toISOString() });
  } catch {
    // Realtime es best-effort: la verdad está en la base.
  }
};
