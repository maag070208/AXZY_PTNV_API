import type { Prisma, PrismaClient } from "@prisma/client";
import { toUtcDate, weekdayOf, type WorkdaySchedule } from "./workday-rules";

const withSchedule = { schedule: { include: { days: true } } } as const;

export type LoadedAssignment = Prisma.ScheduleAssignmentGetPayload<{ include: typeof withSchedule }>;
export type LoadedRosterEntry = Prisma.ScheduleRosterEntryGetPayload<{ include: typeof withSchedule }>;

/** Lo cargado para el periodo: horarios base + rol semanal (que los sustituye por día). */
export interface LoadedSchedules {
  assignments: LoadedAssignment[];
  roster: LoadedRosterEntry[];
}

interface ScheduleIndex {
  /** Por persona, en el mismo orden en que se cargaron (vigencia más antigua primero). */
  assignments: Map<string, LoadedAssignment[]>;
  /** Por `persona|instante del día`. */
  roster: Map<string, LoadedRosterEntry>;
}

const indexes = new WeakMap<LoadedSchedules, ScheduleIndex>();

/** Índice de lo cargado: los reportes preguntan por cada persona y día, y recorrer las listas no escala. */
const indexOf = (loaded: LoadedSchedules): ScheduleIndex => {
  const known = indexes.get(loaded);
  if (known) return known;
  const index: ScheduleIndex = { assignments: new Map(), roster: new Map() };
  for (const a of loaded.assignments) {
    const list = index.assignments.get(a.userId);
    if (list) list.push(a);
    else index.assignments.set(a.userId, [a]);
  }
  for (const r of loaded.roster) {
    const key = `${r.userId}|${r.date.getTime()}`;
    if (!index.roster.has(key)) index.roster.set(key, r);
  }
  indexes.set(loaded, index);
  return index;
};

/** Horario resuelto de un día: el real o el sintetizado de un descanso del rol. */
export type ResolvedSchedule = WorkdaySchedule & { id: string | null };

/** Estado del día del rol semanal (`ScheduleRosterEntry.dayType`). */
export const DAY_TYPES = ["SHIFT", "REST", "VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK", "ABSENT"] as const;
export type DayType = (typeof DAY_TYPES)[number];

/** Estados justificados: no cuentan como falta ni suman horas programadas. */
export const JUSTIFIED_DAY_TYPES: readonly DayType[] = ["VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK"];

/** Tolerancias por defecto (las del esquema de `Schedule`) cuando el descanso no tiene horario base. */
const REST_DEFAULTS = { entryToleranceMin: 10, exitToleranceMin: 10, mealBreakMin: 0, minOvertimeMin: 60 };

/**
 * Asignaciones de horario (con sus días) y entradas del rol semanal que tocan
 * `[start, end)` para las personas dadas. Una consulta por tabla para el
 * periodo; el horario de cada día lo resuelve `scheduleOn`.
 */
export const loadScheduleAssignments = async (
  db: PrismaClient,
  userIds: string[],
  range: { start: Date; end: Date }
): Promise<LoadedSchedules> => {
  if (userIds.length === 0) return { assignments: [], roster: [] };
  const [assignments, roster] = await Promise.all([
    db.scheduleAssignment.findMany({
      where: {
        userId: { in: userIds },
        validFrom: { lt: range.end },
        OR: [{ validTo: null }, { validTo: { gte: range.start } }],
      },
      include: withSchedule,
      orderBy: { validFrom: "asc" },
    }),
    db.scheduleRosterEntry.findMany({
      where: { userId: { in: userIds }, date: { gte: range.start, lt: range.end } },
      include: withSchedule,
    }),
  ]);
  return { assignments, roster };
};

/**
 * Horario de la persona en el día local `dayKey`. Prioridad:
 * 1. Rol semanal con turno: ese horario.
 * 2. Rol semanal con descanso: el horario base (o los valores por defecto) con ese día forzado a descanso.
 * 3. Sin entrada de rol: el horario base vigente (`validFrom`/`validTo` son UTC-medianoche
 *    del día; con vigencias encimadas gana la más antigua).
 * `null` = sin horario ese día.
 */
export const scheduleOn = (
  loaded: LoadedSchedules,
  userId: string,
  dayKey: string
): ResolvedSchedule | null => {
  const index = indexOf(loaded);
  const dayMs = toUtcDate(dayKey).getTime();
  const base =
    index.assignments.get(userId)?.find(
      (a) => a.validFrom.getTime() <= dayMs && (!a.validTo || a.validTo.getTime() >= dayMs)
    )?.schedule ?? null;

  const entry = index.roster.get(`${userId}|${dayMs}`);
  if (!entry) return base;
  if (entry.schedule && !entry.restDay) return entry.schedule;

  return {
    id: base?.id ?? null,
    name: base?.name ?? "Descanso",
    entryToleranceMin: base?.entryToleranceMin ?? REST_DEFAULTS.entryToleranceMin,
    exitToleranceMin: base?.exitToleranceMin ?? REST_DEFAULTS.exitToleranceMin,
    mealBreakMin: base?.mealBreakMin ?? REST_DEFAULTS.mealBreakMin,
    minOvertimeMin: base?.minOvertimeMin ?? REST_DEFAULTS.minOvertimeMin,
    crossesMidnight: false,
    days: [
      {
        weekday: weekdayOf(dayKey),
        restDay: true,
        startTime: null,
        endTime: null,
        splitStartTime: null,
        splitEndTime: null,
      },
    ],
  };
};

/**
 * Estado del día según el rol semanal: `null` = sin entrada de rol (manda el
 * horario base). `scheduleOn` resuelve el horario; este helper dice POR QUÉ
 * (vacaciones, permiso, incapacidad, falta explícita, descanso o turno).
 */
export const dayTypeOn = (loaded: LoadedSchedules, userId: string, dayKey: string): DayType | null => {
  const dayMs = toUtcDate(dayKey).getTime();
  const entry = indexOf(loaded).roster.get(`${userId}|${dayMs}`);
  return entry ? (entry.dayType as DayType) : null;
};
