import { AUTH_ERROR_MESSAGE } from "./isapi.client";
import { localDateKey, startOfLocalDay } from "@core/utils/timezone";

/**
 * Resumen de estado del reloj (RELOJ_DASHBOARD.md §4.1). Lógica pura: sin base
 * de datos ni red. El servicio junta los datos y aquí se decide qué significan.
 */

export type ConnectionState = "ONLINE" | "NO_RESPONSE" | "PAUSED_CREDENTIALS" | "NOT_READ" | "STALE";

/**
 * Un reloj que contesta pero lleva demasiado sin sincronizar no está «en línea»:
 * sus checadas no llegan. El worker sincroniza cada 5 minutos; dos horas sin
 * una corrida buena son 24 ciclos perdidos. Es el mismo umbral que usa el
 * tablero de administración, para que las dos pantallas digan lo mismo.
 */
export const SYNC_STALE_AFTER_MS = 2 * 60 * 60 * 1000;

export const isSyncStale = (lastSyncAt: Date | null, now: Date): boolean =>
  !lastSyncAt || now.getTime() - lastSyncAt.getTime() > SYNC_STALE_AFTER_MS;

export type AlertCode =
  | "NO_RESPONSE"
  | "CREDENTIALS"
  | "STALE_SYNC"
  | "SUSPICIOUS_ROSTER"
  | "PENDING_REMOVALS"
  | "REAPPEARED"
  | "UNLINKED"
  | "SYNC_ERROR";

/** Orden de prioridad de las alertas: primero lo que deja el reloj inservible. */
export const ALERT_PRIORITY: AlertCode[] = [
  "NO_RESPONSE",
  "CREDENTIALS",
  "STALE_SYNC",
  "SUSPICIOUS_ROSTER",
  "SYNC_ERROR",
  "PENDING_REMOVALS",
  "REAPPEARED",
  "UNLINKED",
];

export type ReadResult =
  | { ok: true }
  | { ok: false; authError: boolean; message: string }
  | null;

/** Lo que se sabe de un reloj que cuenta para asistencia, sin el padrón. */
export interface ClockFacts {
  serial: string;
  name: string | null;
  countsAttendance: boolean;
  connection: ConnectionState;
  lastSyncAt: Date | null;
  lastSyncOk: boolean | null;
  lastSyncError: string | null;
}

/** Estado global del padrón (vive en la base, no en el reloj). */
export interface RosterFacts {
  suspicious: boolean;
  pendingRemovals: number;
  reappeared: number;
  unlinked: number;
}

export interface ClockAlert {
  code: AlertCode;
  severity: "critical" | "warning" | "info";
  count?: number;
}

/**
 * Estado de un reloj: UNA sola regla para Checadas, el Dashboard del reloj y el
 * tablero de sistema. Sale del último intento de sincronización guardado y de
 * la hora de la última copia, no de una lectura aparte: si dos pantallas
 * midieran cosas distintas volverían a contradecirse.
 */
export const clockConnection = (
  lastSync: { ok: boolean; error: string | null } | null,
  syncedAt: Date | null,
  now: Date
): ConnectionState => {
  if (lastSync && !lastSync.ok) return lastSync.error === AUTH_ERROR_MESSAGE ? "PAUSED_CREDENTIALS" : "NO_RESPONSE";
  if (!syncedAt) return "NOT_READ";
  return isSyncStale(syncedAt, now) ? "STALE" : "ONLINE";
};

/** Alertas de un reloj y del padrón, en orden de prioridad. */
export const buildAlerts = (clock: ClockFacts, roster: RosterFacts): ClockAlert[] => {
  const alerts: ClockAlert[] = [];
  if (clock.connection === "NO_RESPONSE") alerts.push({ code: "NO_RESPONSE", severity: "critical" });
  if (clock.connection === "PAUSED_CREDENTIALS") alerts.push({ code: "CREDENTIALS", severity: "critical" });
  if (clock.connection === "STALE") alerts.push({ code: "STALE_SYNC", severity: "critical" });
  if (roster.suspicious) alerts.push({ code: "SUSPICIOUS_ROSTER", severity: "critical" });
  if (clock.lastSyncOk === false) alerts.push({ code: "SYNC_ERROR", severity: "warning" });
  if (roster.pendingRemovals > 0) {
    alerts.push({ code: "PENDING_REMOVALS", severity: "warning", count: roster.pendingRemovals });
  }
  if (roster.reappeared > 0) alerts.push({ code: "REAPPEARED", severity: "warning", count: roster.reappeared });
  if (roster.unlinked > 0) alerts.push({ code: "UNLINKED", severity: "info", count: roster.unlinked });
  return alerts.sort((a, b) => ALERT_PRIORITY.indexOf(a.code) - ALERT_PRIORITY.indexOf(b.code));
};

export interface HourlyPunch {
  hour: number;
  count: number;
  /** Personas que checaron en esa hora (una vez por persona), para el detalle al pasar el cursor. */
  people: { employeeNumber: string; name: string }[];
}

/**
 * Checadas de hoy por hora local (0–23), solo las que cuentan para asistencia.
 * `punches` son las checadas de hoy; `tz` la zona del reporte.
 */
export const hourlyCounts = (
  punches: { occurredAt: Date; employeeNumber: string; name: string }[],
  tz: string,
  now: Date
): HourlyPunch[] => {
  const hours: HourlyPunch[] = Array.from({ length: 24 }, (_, hour) => ({ hour, count: 0, people: [] }));
  const today = localDateKey(now, tz);
  const dayStart = startOfLocalDay(today, tz).getTime();
  for (const punch of punches) {
    const at = punch.occurredAt;
    if (at.getTime() < dayStart) continue;
    if (localDateKey(at, tz) !== today) continue;
    const bucket = hours[Number(new Intl.DateTimeFormat("en-US", { hour: "2-digit", hour12: false, timeZone: tz }).format(at)) % 24];
    bucket.count += 1;
    if (!bucket.people.some((p) => p.employeeNumber === punch.employeeNumber)) {
      bucket.people.push({ employeeNumber: punch.employeeNumber, name: punch.name });
    }
  }
  return hours;
};
