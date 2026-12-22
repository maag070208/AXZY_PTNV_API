import { z, registry } from "@core/swagger/registry";
import { TableQuerySchema } from "@core/swagger/table.dto";
import { REPORT_PERIODS } from "@core/utils/timezone";

/** Hora "de pared" HH:mm. */
const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "TIME_FORMAT");

export const ScheduleDaySchema = registry.register(
  "ScheduleDay",
  z.object({
    weekday: z.number().int().min(1).max(7),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
    splitStartTime: z.string().nullable(),
    splitEndTime: z.string().nullable(),
    restDay: z.boolean(),
  })
);

export const ScheduleSchema = registry.register(
  "Schedule",
  z.object({
    id: z.string(),
    name: z.string(),
    active: z.boolean(),
    entryToleranceMin: z.number().int(),
    exitToleranceMin: z.number().int(),
    mealBreakMin: z.number().int(),
    minOvertimeMin: z.number().int(),
    crossesMidnight: z.boolean(),
    days: z.array(ScheduleDaySchema),
    assigned: z.number().int().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
);

const ScheduleDayInput = z.object({
  weekday: z.number().int().min(1).max(7),
  startTime: HHMM.nullable().optional(),
  endTime: HHMM.nullable().optional(),
  splitStartTime: HHMM.nullable().optional(),
  splitEndTime: HHMM.nullable().optional(),
  restDay: z.boolean().optional(),
});

export const ScheduleCreateDto = registry.register(
  "ScheduleCreateInput",
  z.object({
    name: z.string().min(1).max(80),
    entryToleranceMin: z.number().int().min(0).max(240).optional(),
    exitToleranceMin: z.number().int().min(0).max(240).optional(),
    mealBreakMin: z.number().int().min(0).max(240).optional(),
    minOvertimeMin: z.number().int().min(0).max(1440).optional(),
    crossesMidnight: z.boolean().optional(),
    days: z.array(ScheduleDayInput).min(1).max(7),
  })
);
export type ScheduleCreateInput = z.infer<typeof ScheduleCreateDto>;

export const ScheduleUpdateDto = registry.register(
  "ScheduleUpdateInput",
  z
    .object({
      name: z.string().min(1).max(80).optional(),
      entryToleranceMin: z.number().int().min(0).max(240).optional(),
      exitToleranceMin: z.number().int().min(0).max(240).optional(),
      mealBreakMin: z.number().int().min(0).max(240).optional(),
      minOvertimeMin: z.number().int().min(0).max(1440).optional(),
      crossesMidnight: z.boolean().optional(),
      active: z.boolean().optional(),
      days: z.array(ScheduleDayInput).min(1).max(7).optional(),
    })
    .openapi("ScheduleUpdateInput")
);
export type ScheduleUpdateInput = z.infer<typeof ScheduleUpdateDto>;

export const AssignmentCreateDto = registry.register(
  "ScheduleAssignmentCreateInput",
  z.object({
    scheduleId: z.string().min(1),
    userIds: z.array(z.string().min(1)).min(1),
    from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "DATE_FORMAT"),
  })
);
export type AssignmentCreateInput = z.infer<typeof AssignmentCreateDto>;

export const AssignmentRemoveDto = registry.register(
  "ScheduleAssignmentRemoveInput",
  z.object({
    scheduleId: z.string().min(1),
    userIds: z.array(z.string().min(1)).min(1),
  })
);
export type AssignmentRemoveInput = z.infer<typeof AssignmentRemoveDto>;

export const OvertimeQuerySchema = registry.register(
  "OvertimeQuery",
  TableQuerySchema.extend({
    filters: z
      .object({
        period: z.enum(REPORT_PERIODS),
        date: z.string(),
        tz: z.string().optional(),
        departmentId: z.string().optional(),
        q: z.string().optional(),
        includeInactive: z.boolean().optional(),
      })
      .nullish(),
  })
);

/** `POST /schedules/weekly-attendance`: semana (cualquier día de ella) y departamento. */
export const WeeklyAttendanceQueryDto = registry.register(
  "WeeklyAttendanceQuery",
  z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "DATE_FORMAT"),
    departmentId: z.string().min(1).optional(),
    q: z.string().max(100).optional(),
  })
);

// Pre-nómina: revisión por departamento y cierre de la semana. La clave de la
// semana es su primer día (`YYYY-MM-DD`); `departmentId` null = sin departamento.
const WeekStart = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "DATE_FORMAT");

export const PayrollWeekQueryDto = registry.register(
  "PayrollWeekQuery",
  z.object({ weekStart: WeekStart })
);

export const PayrollReviewUpsertDto = registry.register(
  "PayrollReviewUpsert",
  z.object({
    weekStart: WeekStart,
    departmentId: z.string().min(1).nullable(),
    reviewed: z.boolean(),
  })
);

export const PayrollReviewAllDto = registry.register(
  "PayrollReviewAll",
  z.object({
    weekStart: WeekStart,
    departmentIds: z.array(z.string().min(1).nullable()).max(500),
  })
);

export const PayrollCloseDto = registry.register(
  "PayrollClose",
  z.object({
    weekStart: WeekStart,
    departmentIds: z.array(z.string().min(1).nullable()).max(500),
    snapshot: z.record(z.unknown()).optional(),
  })
);

export const PayrollReopenDto = registry.register(
  "PayrollReopen",
  z.object({ weekStart: WeekStart })
);

const WeeklyAttendanceTotalsSchema = z.object({
  workedMin: z.number(),
  scheduledMin: z.number(),
  extraMin: z.number(),
  approvedExtraMin: z.number(),
  pendingExtraMin: z.number(),
  rejectedExtraMin: z.number(),
  missingMin: z.number(),
  absences: z.number(),
  incompleteDays: z.number(),
  vacationDays: z.number(),
  permissionPaidDays: z.number(),
  permissionUnpaidDays: z.number(),
  sickDays: z.number(),
  workedDays: z.number(),
});

export const WeeklyAttendanceReportSchema = registry.register(
  "WeeklyAttendanceReport",
  z.object({
    range: z.object({ start: z.string(), end: z.string(), timezone: z.string(), days: z.array(z.string()) }),
    rows: z.array(
      z.object({
        userId: z.string(),
        employeeNumber: z.string().nullable(),
        clockNumbers: z.array(z.string()),
        name: z.string(),
        jobTitle: z.string().nullable(),
        departmentId: z.string().nullable(),
        departmentName: z.string().nullable(),
        subareaId: z.string().nullable(),
        subareaName: z.string().nullable(),
        payrollType: z.enum(["SALARIES", "WAGE_LIST", "EXTERNAL"]),
        active: z.boolean(),
        linked: z.boolean(),
        scheduleName: z.string().nullable(),
        withoutSchedule: z.boolean(),
        days: z.array(
          z.object({
            date: z.string(),
            status: z.enum(["WORKED", "OVERTIME", "ABSENCE", "INCOMPLETE", "REST", "REST_WORKED", "VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK", "NO_INFO", "FUTURE"]),
            entryAt: z.string().nullable(),
            exitAt: z.string().nullable(),
            sessions: z.array(
              z.object({
                entryAt: z.string().nullable(),
                exitAt: z.string().nullable(),
                workedMinutes: z.number(),
                incident: z.string().nullable(),
                onSite: z.boolean().optional(),
              })
            ),
            workedMin: z.number(),
            scheduledMin: z.number(),
            extraMin: z.number(),
            missingMin: z.number(),
            lateMin: z.number(),
            shift: z.string().nullable(),
            scheduledStartAt: z.string().nullable(),
            approval: z.enum(["APPROVED", "REJECTED", "PENDING"]).nullable(),
            approvedExtraMin: z.number(),
          })
        ),
        totals: WeeklyAttendanceTotalsSchema,
      })
    ),
    summary: WeeklyAttendanceTotalsSchema.extend({ people: z.number(), unlinked: z.number(), withoutSchedule: z.number() }),
  })
);

/** `POST /schedules/attendance/{time-clock,access}`: los filtros del reporte de entradas/salidas + la vista rápida. */
export const PeopleAttendanceQuerySchema = registry.register(
  "PeopleAttendanceQuery",
  TableQuerySchema.extend({
    filters: z
      .object({
        period: z.enum(REPORT_PERIODS),
        date: z.string().describe("Local reference day (YYYY-MM-DD)"),
        departmentId: z.string().optional(),
        q: z.string().optional(),
        includeInactive: z.boolean().optional(),
        view: z.enum(["ALL", "INCIDENTS", "ON_SITE", "WITHOUT_RECORDS"]).optional(),
      })
      .nullish(),
  })
);

const PeopleAttendanceDaySchema = z.object({
  date: z.string(),
  status: z.enum(["ATTENDED", "LATE", "ABSENCE", "REST", "PENDING", "NO_INFO", "VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK"]),
  entryAt: z.string().nullable(),
  exitAt: z.string().nullable(),
  workedMinutes: z.number(),
  lateMinutes: z.number(),
  onSite: z.boolean(),
  incident: z.enum(["ENTRY_WITHOUT_EXIT", "EXIT_WITHOUT_ENTRY"]).nullable(),
  punches: z.array(z.string()).optional(),
  outings: z.array(z.object({ exitAt: z.string(), returnAt: z.string().nullable() })).optional(),
  awayMinutes: z.number().optional(),
  incompleteSequence: z.boolean().optional(),
});

export const PeopleAttendanceResponseSchema = registry.register(
  "PeopleAttendanceResponse",
  z.object({
    data: z.array(
      z.object({
        employeeId: z.string(),
        employeeName: z.string(),
        employeeNumber: z.string().nullable(),
        jobTitle: z.string().nullable(),
        departmentId: z.string().nullable(),
        departmentName: z.string().nullable(),
        active: z.boolean(),
        linked: z.boolean(),
        days: z.array(PeopleAttendanceDaySchema),
        workedMinutes: z.number(),
        onSite: z.boolean(),
        hasRecords: z.boolean(),
        lateDays: z.number(),
        absences: z.number(),
        withoutExit: z.number(),
        withoutEntry: z.number(),
        outingsCount: z.number().optional(),
        awayMinutes: z.number().optional(),
        incompleteDays: z.number().optional(),
      })
    ),
    total: z.number(),
    summary: z.object({
      people: z.number(),
      others: z.number(),
      withRecords: z.number(),
      withoutRecords: z.number(),
      onSite: z.number(),
      workedMinutes: z.number(),
      lateDays: z.number(),
      absences: z.number(),
      withoutExit: z.number(),
      withoutEntry: z.number(),
      range: z.object({
        start: z.string(),
        end: z.string(),
        timezone: z.string(),
        period: z.enum(REPORT_PERIODS),
        days: z.array(z.string()),
        today: z.string(),
      }),
    }),
  })
);

/* ------------------------------------------------------------------ */
/* Rol semanal                                                         */
/* ------------------------------------------------------------------ */

const DAY_TYPE_VALUES = ["SHIFT", "REST", "VACATION", "PERMISSION_PAID", "PERMISSION_UNPAID", "SICK", "ABSENT"] as const;
const DATE_KEY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "DATE_FORMAT");

export const RosterQueryDto = registry.register(
  "ScheduleRosterQuery",
  z.object({
    /** Cualquier día de la semana de nómina a consultar. */
    weekDate: DATE_KEY,
    departmentId: z.string().min(1).optional(),
  })
);
export type RosterQueryInput = z.infer<typeof RosterQueryDto>;

export const RosterCellSchema = registry.register(
  "ScheduleRosterCell",
  z.object({
    date: z.string(),
    source: z.enum(["ROSTER", "BASE", "NONE"]),
    scheduleId: z.string().nullable(),
    scheduleName: z.string().nullable(),
    restDay: z.boolean(),
    /** Estado del día guardado en el rol; `null` = sin entrada de rol (manda el horario base). */
    dayType: z.enum([...DAY_TYPE_VALUES, "UNAVAILABLE"]).nullable(),
    note: z.string().nullable(),
    startTime: z.string().nullable(),
    endTime: z.string().nullable(),
  })
);

export const RosterResponseSchema = registry.register(
  "ScheduleRosterResponse",
  z.object({
    days: z.array(z.string()),
    closed: z.boolean(),
    people: z.array(
      z.object({
        userId: z.string(),
        employeeNumber: z.string(),
        name: z.string(),
        departmentId: z.string().nullable(),
        departmentName: z.string().nullable(),
        baseScheduleName: z.string().nullable(),
        /** INCIDENCIAS de la semana (nota libre). */
        weekNote: z.string().nullable(),
        editable: z.boolean(),
        cells: z.array(RosterCellSchema),
      })
    ),
  })
);

export const RosterSaveDto = registry.register(
  "ScheduleRosterSave",
  z.object({
    entries: z
      .array(
        z.object({
          userId: z.string().min(1),
          date: DATE_KEY,
          scheduleId: z.string().min(1).nullable().optional(),
          restDay: z.boolean().optional(),
          /** Estado sin turno: REST | VACATION | PERMISSION_PAID | PERMISSION_UNPAID | SICK | ABSENT. */
          dayType: z.enum(DAY_TYPE_VALUES).optional(),
          note: z.string().max(300).nullable().optional(),
          clear: z.boolean().optional(),
        })
      )
      .max(2000)
      .default([]),
    /** INCIDENCIAS por persona y semana (texto vacío la borra). */
    weekNotes: z
      .array(z.object({ userId: z.string().min(1), weekDate: DATE_KEY, text: z.string().max(500) }))
      .max(2000)
      .optional(),
  }).refine((v) => v.entries.length + (v.weekNotes?.length ?? 0) > 0, { message: "ROSTER_EMPTY" })
);
export type RosterSaveInput = z.infer<typeof RosterSaveDto>;

export const RosterCopyWeekDto = registry.register(
  "ScheduleRosterCopyWeek",
  z.object({
    fromWeekDate: DATE_KEY,
    toWeekDate: DATE_KEY,
    userIds: z.array(z.string().min(1)).optional(),
  })
);
export type RosterCopyWeekInput = z.infer<typeof RosterCopyWeekDto>;

export const RosterTemplateQueryDto = z.object({
  /** Cualquier día de la semana de nómina de la plantilla. */
  weekDate: DATE_KEY,
  departmentId: z.string().min(1).optional(),
});

/** Campos de texto que acompañan al archivo (multipart). */
export const RosterImportBodyDto = z.object({ weekDate: DATE_KEY });
