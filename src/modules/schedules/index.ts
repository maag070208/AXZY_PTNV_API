import { prismaClient } from "@core/config/database";
import type { AuditLogger } from "@modules/users/services/user.service";
import { TimeClockReportService, withAccessScans } from "@modules/time-clock/services/time-clock-report.service";
import { ScheduleService } from "./services/schedule.service";
import { WeeklyAttendanceService } from "./services/weekly-attendance.service";
import { WeeklyAttendanceReports } from "./services/weekly-attendance-reports";
import { createWeeklyAttendanceRunner } from "./workers/weekly-attendance.runner";
import { PeopleAttendanceService } from "./services/people-attendance.service";
import { ScheduleRosterService } from "./services/schedule-roster.service";
import { ScheduleRosterImportService } from "./services/schedule-roster-import.service";
import { PayrollReviewService } from "./services/payroll-review.service";
import { ScheduleController } from "./controllers/schedule.controller";
import { createSchedulesRouter } from "./routes/schedule.routes";

type SysConfigReader = (key: string) => Promise<string | null>;

export interface SchedulesModuleDeps {
  audit?: AuditLogger;
  sysConfig?: SysConfigReader;
}

export const createSchedulesModule = (deps: SchedulesModuleDeps = {}) => {
  // El tiempo extra se calcula con las checadas del reloj (no con la bitácora
  // del guardia). `ChecadorReportService` es stateless y barato de instanciar.
  const timeClockReport = new TimeClockReportService(prismaClient, deps.sysConfig);
  const service = new ScheduleService(prismaClient, timeClockReport, deps.sysConfig, deps.audit);
  const weekly = new WeeklyAttendanceService(prismaClient, timeClockReport, deps.sysConfig);
  const weeklyAttendance = new WeeklyAttendanceReports(
    createWeeklyAttendanceRunner((date) => weekly.report({ date })),
    prismaClient,
    deps.sysConfig
  );
  const peopleAttendance = new PeopleAttendanceService(
    // ACCESS (Bitácora): reloj + QR del guardia en la misma línea de tiempo.
    { TIME_CLOCK: timeClockReport, ACCESS: withAccessScans(timeClockReport) },
    prismaClient
  );
  const payrollReview = new PayrollReviewService(prismaClient, deps.audit);
  const roster = new ScheduleRosterService(prismaClient, deps.sysConfig, deps.audit);
  const rosterImport = new ScheduleRosterImportService(prismaClient, roster, deps.audit);
  const controller = new ScheduleController(service, weeklyAttendance, peopleAttendance, payrollReview, roster, rosterImport);
  return { router: createSchedulesRouter(controller), service, weeklyAttendance };
};

export default createSchedulesModule;
