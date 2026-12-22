import type { ConnectionState } from "../../services/clock-summary";
import type {
  AccessReportSessionRow,
  AccessReportSummary,
} from "@modules/access/models/entity/access.entity";

/**
 * Fila del reporte de entradas/salidas del reloj: el mismo contrato que el
 * reporte de acceso (la web reutiliza su pantalla) + si la persona ya está
 * vinculada a un usuario. Sin vincular, `employeeId` es `reloj:<número>` y el
 * nombre es el del reloj.
 */
export type TimeClockReportSessionRow = AccessReportSessionRow & { linked: boolean };

export interface TimeClockReportResult {
  rows: TimeClockReportSessionRow[];
  summary: AccessReportSummary;
}

/**
 * Evento de control de acceso tal como lo devuelve ISAPI
 * (`POST /ISAPI/AccessControl/AcsEvent?format=json` → `AcsEvent.InfoList[]`).
 * Solo se tipan los campos que usa la sincronización.
 */
export interface AcsEventInfo {
  major: number;
  minor: number;
  /** Hora del reloj con su offset, p. ej. `2026-09-24T09:00:54-07:00`. */
  time: string;
  /** Consecutivo del evento en el reloj (compartido entre todos los tipos). */
  serialNo: number;
  /** Solo viene cuando el reloj identificó a un empleado. */
  employeeNoString?: string;
  name?: string;
}

/** Página de la búsqueda `AcsEvent`. */
export interface AcsEventPage {
  totalMatches: number;
  /** `MORE` mientras quedan páginas; `OK` / `NO MATCH` al terminar. */
  responseStatusStrg: string;
  numOfMatches: number;
  InfoList?: AcsEventInfo[];
}

/** Página ya normalizada: sus eventos + el total de la búsqueda completa. */
export interface AcsEventBatch {
  totalMatches: number;
  events: AcsEventInfo[];
}

/** Identidad del equipo (`GET /ISAPI/System/deviceInfo`). */
export interface TimeClockDeviceInfo {
  serialNumber: string;
  model: string | null;
  /** Nombre configurado en el propio reloj (p. ej. "RH"). */
  deviceName: string | null;
  firmwareVersion: string | null;
  macAddress: string | null;
}

/** Hora del equipo (`GET /ISAPI/System/time`). */
export interface TimeClockDeviceTime {
  /** Tal como la reporta el reloj, con su offset (`2026-09-24T13:39:19-07:00`). */
  localTime: string;
  instant: Date;
  /** `manual` o `NTP`. */
  timeMode: string | null;
  /** Zona POSIX del reloj (`CST+7:00:00` = UTC−7). */
  timeZone: string | null;
}

/** Personas dadas de alta en el equipo (`GET /ISAPI/AccessControl/UserInfo/Count`). */
export interface TimeClockUserCount {
  userNumber: number;
  bindFaceUserNumber: number;
  bindFingerprintUserNumber: number;
  bindCardUserNumber: number;
}

/**
 * Configuración de un reloj leída en vivo del equipo (solo lectura). `hora` y
 * `personas` quedan en `null` si el reloj no las pudo dar.
 */
export interface TimeClockConfig {
  clockSerial: string;
  readAt: Date;
  device: {
    name: string | null;
    model: string | null;
    firmware: string | null;
    mac: string | null;
  };
  hour: {
    /** Hora del reloj con su offset, como la reporta. */
    localTime: string;
    mode: string | null;
    zone: string | null;
    /** Reloj − servidor, en segundos (positivo = el reloj va adelantado). */
    driftSeconds: number;
  } | null;
  people: {
    total: number;
    withFace: number;
    withFingerprint: number;
    withCard: number;
  } | null;
}

export interface TimeClockProgress {
  startedAt: Date;
  /** Eventos del reloj (consecutivos) ya revisados; de ellos solo se leen las checadas. */
  readCount: number;
  newCount: number;
  /** Eventos del reloj que faltan por revisar; `null` hasta que el reloj da la cota. */
  remaining: number | null;
  /** Eventos del reloj a revisar en la corrida; se fija con la cota del inicio. */
  total: number | null;
}

/** Una corrida de sincronización (la última queda en memoria del proceso). */
export interface TimeClockRun {
  ok: boolean;
  clockSerial: string | null;
  startedAt: Date;
  finishedAt: Date;
  /** Eventos del reloj revisados (por consecutivo); de ellos solo se leen las checadas. */
  readCount: number;
  /** Checadas nuevas guardadas; los duplicados no cuentan. */
  newCount: number;
  /** Cursor al terminar: todo consecutivo `<=` ya está procesado. */
  lastSerialNo: number | null;
  error: string | null;
}

/** Quién disparó un intento de sincronización. */
export type TimeClockSyncTrigger = "AUTO" | "MANUAL" | "IMPORT" | "REGISTER";

/** Un intento ya guardado: cada renglón del timeline que ve soporte. */
export interface TimeClockSyncEvent {
  id: string;
  trigger: TimeClockSyncTrigger;
  ok: boolean;
  startedAt: Date;
  finishedAt: Date;
  readCount: number;
  newCount: number;
  lastSerialNo: number | null;
  /** Motivo del fallo tal cual lo reportó el equipo (`null` si conectó). */
  error: string | null;
}

/**
 * Historial de sincronización de un reloj: sus últimos intentos (el más
 * reciente primero) y el resumen que contesta de un vistazo "¿falla seguido o
 * fue un parpadeo?".
 */
export interface TimeClockSyncHistory {
  clockSerial: string;
  events: TimeClockSyncEvent[];
  summary: {
    /** Intentos considerados (los que se devolvieron). */
    attempts: number;
    okCount: number;
    failCount: number;
    /** Fallos consecutivos desde el más reciente (0 = el último conectó). */
    failuresInARow: number;
    lastOkAt: Date | null;
    lastFailAt: Date | null;
    lastError: string | null;
  };
}

/**
 * Importación manual por rango de fechas: la que está en curso o la última.
 * Sigue en curso mientras `finishedAt` es null; terminó bien si `error` es null.
 */
export interface TimeClockImport {
  /** Días locales `YYYY-MM-DD` del rango, inclusive. */
  from: string;
  to: string;
  startedAt: Date;
  finishedAt: Date | null;
  /** Checadas del rango en los relojes (se conoce con la primera página de cada búsqueda). */
  total: number | null;
  /** Checadas leídas del rango. */
  readCount: number;
  newCount: number;
  error: string | null;
}

/** Usuario del sistema al que apunta (o podría apuntar) un número del reloj. */
export interface TimeClockUserRef {
  userId: string;
  name: string;
  employeeNumber: string | null;
  active: boolean;
}

/**
 * Qué tan confiable es una sugerencia de vínculo: `ALTA` = el nombre coincide
 * y también el número de nómina (sin el prefijo de área del reloj); `MEDIA` =
 * solo el nombre coincide y no hay otro usuario igual de parecido.
 */
export type TimeClockConfidence = "HIGH" | "MEDIUM";

/** Un empleado dado de alta en el reloj (visto en sus checadas) y su vínculo. */
export interface TimeClockEmployeeRow {
  /** Número del empleado en el reloj (llave del vínculo). */
  employeeNumber: string;
  /** Nombre como está en el reloj (el de su checada más reciente). */
  name: string;
  punches: number;
  lastPunch: Date;
  link: TimeClockUserRef | null;
  suggestion: (TimeClockUserRef & { confidence: TimeClockConfidence }) | null;
}

export interface TimeClockEmployeesSummary {
  total: number;
  linkedCount: number;
  withoutLink: number;
  /** Sin vincular con sugerencia `ALTA` (las que vincula el botón masivo). */
  registrationSuggestions: number;
}

/** Un reloj dado de alta y el estado de su sincronización. */
export interface TimeClockDeviceStatus {
  clockSerial: string;
  name: string;
  url: string;
  /** Si sus checadas arman las entradas/salidas (las puertas de oficina no). */
  countsAttendance: boolean;
  model: string | null;
  lastSerialNo: number;
  syncedAt: Date | null;
  /** Estado del reloj, con la misma regla en todas las pantallas. */
  connection: ConnectionState;
  punches: number;
  lastPunch: Date | null;
  /** Corrida en curso de este reloj (p. ej. la carga inicial de su historial). */
  inProgress: TimeClockProgress | null;
  lastRun: TimeClockRun | null;
  /** El reloj rechazó las credenciales: su sincronización automática se detuvo. */
  pausedByCredentials: boolean;
}

export interface TimeClockStatus {
  /** `false` sin `CHECADOR_USER`: no hay con qué conectarse a los relojes. */
  configured: boolean;
  /** Suma de las corridas en curso de todos los relojes. */
  inProgress: TimeClockProgress | null;
  /** Importación manual en curso o la última (de todos los relojes). */
  importJob: TimeClockImport | null;
  /** Relojes dados de alta. */
  devices: TimeClockDeviceStatus[];
}

/** Búsqueda de personas del reloj (`UserInfo/Search`), tal como la devuelve el equipo. */
export interface UserInfoSearchPage {
  totalMatches?: number;
  responseStatusStrg?: string;
  UserInfo?: Array<{ employeeNo?: string | number; name?: string }>;
}

/** Búsqueda de tarjetas del reloj (`CardInfo/Search`), tal como la devuelve el equipo. */
export interface CardInfoSearchPage {
  totalMatches?: number;
  responseStatusStrg?: string;
  CardInfo?: Array<{ cardNo?: string | number; employeeNo?: string | number; cardType?: string }>;
}

/** Página normalizada de tarjetas del reloj. */
export interface TimeClockCardPage {
  totalMatches: number;
  responseStatusStrg?: string;
  cards: Array<{ cardNo: string; employeeNumber: string; cardType: string | null }>;
}

/** Página normalizada del padrón del reloj. */
export interface TimeClockUserPage {
  totalMatches: number;
  responseStatusStrg?: string;
  people: Array<{ employeeNumber: string; name: string }>;
}
