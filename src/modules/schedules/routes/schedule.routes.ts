import { Router, type NextFunction, type Request, type Response } from "express";
import { HttpError } from "@core/middlewares/error.middleware";
import multer from "multer";
import { authenticate, requiresPermission } from "@core/middlewares/auth.middleware";
import { asyncHandler } from "@core/utils/asyncHandler";
import { registerPath } from "@core/swagger/registry";
import {
  ScheduleSchema,
  ScheduleCreateDto,
  ScheduleUpdateDto,
  AssignmentCreateDto,
  WeeklyAttendanceQueryDto,
  WeeklyAttendanceReportSchema,
  PeopleAttendanceQuerySchema,
  PeopleAttendanceResponseSchema,
  RosterQueryDto,
  RosterResponseSchema,
  RosterSaveDto,
  RosterCopyWeekDto,
  RosterTemplateQueryDto,
} from "../models/dto/schedule.dto";
import type { ScheduleController } from "../controllers/schedule.controller";

const bearer = [{ bearerAuth: [] }];

/** Carga del rol semanal: .xlsx/.xls de hasta 2 MB, en memoria. */
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /\.xlsx?$/i.test(file.originalname)),
});
/** `upload.single("file")` que responde 413 (y no 500) cuando el archivo pasa de 2 MB. */
const uploadFile = (req: Request, res: Response, next: NextFunction): void =>
  upload.single("file")(req, res, (err: unknown) => (err ? next(new HttpError(413, "FILE_TOO_LARGE")) : next()));

export const createSchedulesRouter = (controller: ScheduleController): Router => {
  const router = Router();

  registerPath({
    method: "get",
    path: "/schedules",
    tags: ["Schedules"],
    summary: "List schedules",
    security: bearer,
    parameters: [{ in: "query", name: "includeInactive", required: false, schema: { type: "boolean" } }],
    responses: { 200: { description: "Schedules", content: { "application/json": { schema: ScheduleSchema.array() } } } },
  });

  registerPath({
    method: "post",
    path: "/schedules",
    tags: ["Schedules"],
    summary: "Create schedule",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: ScheduleCreateDto } } } },
    responses: { 201: { description: "Created", content: { "application/json": { schema: ScheduleSchema } } } },
  });

  registerPath({
    method: "patch",
    path: "/schedules/{id}",
    tags: ["Schedules"],
    summary: "Update schedule",
    security: bearer,
    parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
    request: { body: { required: true, content: { "application/json": { schema: ScheduleUpdateDto } } } },
    responses: { 200: { description: "Updated", content: { "application/json": { schema: ScheduleSchema } } } },
  });

  registerPath({
    method: "delete",
    path: "/schedules/{id}",
    tags: ["Schedules"],
    summary: "Deactivate/delete schedule",
    security: bearer,
    parameters: [{ in: "path", name: "id", required: true, schema: { type: "string" } }],
    responses: { 200: { description: "Resultado" } },
  });

  registerPath({
    method: "post",
    path: "/schedules/assignments",
    tags: ["Schedules"],
    summary: "Bulk assignment of a schedule to several people",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: AssignmentCreateDto } } } },
    responses: { 201: { description: "Assigned" } },
  });

  registerPath({
    method: "post",
    path: "/schedules/weekly-attendance",
    tags: ["Schedules"],
    summary: "Weekly attendance report per department (entries, exits, hours, overtime vs approvals)",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: WeeklyAttendanceQueryDto } } } },
    responses: {
      200: { description: "Report", content: { "application/json": { schema: WeeklyAttendanceReportSchema } } },
    },
  });

  registerPath({
    method: "post",
    path: "/schedules/weekly-attendance/pre-payroll",
    tags: ["Schedules"],
    summary: "Pre-payroll as JSON (period, days, groups with rows and keys, totals) used by the PDF",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: WeeklyAttendanceQueryDto } } } },
    responses: { 200: { description: "Pre-payroll" } },
  });

  registerPath({
    method: "post",
    path: "/schedules/weekly-attendance/excel",
    tags: ["Schedules"],
    summary: "Payroll pre-payroll Excel (PRENOMINA sheet, one block per subarea/department)",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: WeeklyAttendanceQueryDto } } } },
    responses: {
      200: {
        description: "Excel file",
        content: {
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": {
            schema: { type: "string", format: "binary" },
          },
        },
      },
    },
  });

  for (const [path, source] of [
    ["/schedules/attendance/time-clock", "clock punches (time_clock.view)"],
    ["/schedules/attendance/access", "access log (access.log)"],
  ] as const) {
    registerPath({
      method: "post",
      path,
      tags: ["Schedules"],
      summary: `Entries/exits per person from the ${source}: each day of the period vs. the person's schedule`,
      security: bearer,
      request: { body: { required: true, content: { "application/json": { schema: PeopleAttendanceQuerySchema } } } },
      responses: {
        200: { description: "One row per person", content: { "application/json": { schema: PeopleAttendanceResponseSchema } } },
      },
    });
  }

  registerPath({
    method: "post",
    path: "/schedules/roster/query",
    tags: ["Schedules"],
    summary: "Weekly roster: per person, the 7 days of the payroll week (roster entry, base schedule or none)",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: RosterQueryDto } } } },
    responses: { 200: { description: "Roster", content: { "application/json": { schema: RosterResponseSchema } } } },
  });

  registerPath({
    method: "put",
    path: "/schedules/roster",
    tags: ["Schedules"],
    summary: "Set/clear roster entries (shift, rest day or clear); 409 if the payroll week is closed",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: RosterSaveDto } } } },
    responses: { 200: { description: "{ saved, cleared }" } },
  });

  registerPath({
    method: "post",
    path: "/schedules/roster/copy-week",
    tags: ["Schedules"],
    summary: "Copy the roster of one payroll week to another (overwrites the target for those people)",
    security: bearer,
    request: { body: { required: true, content: { "application/json": { schema: RosterCopyWeekDto } } } },
    responses: { 200: { description: "{ copied }" } },
  });

  registerPath({
    method: "get",
    path: "/schedules/roster/template",
    tags: ["Schedules"],
    summary: "Weekly roster Excel template (people in the caller's scope, 7 payroll-week days, INCIDENCIAS, schedule dropdown)",
    security: bearer,
    request: { query: RosterTemplateQueryDto },
    responses: { 200: { description: "Excel file", content: { "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { schema: { type: "string", format: "binary" } } } } },
  });

  for (const [path, summary] of [
    ["/schedules/roster/import/preview", "Preview a roster upload (resolves every cell; writes nothing)"],
    ["/schedules/roster/import", "Confirm a roster upload (re-resolves in a transaction; 409 closed week, 403 out of scope)"],
  ] as const) {
    registerPath({
      method: "post",
      path,
      tags: ["Schedules"],
      summary,
      security: bearer,
      request: {
        body: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                properties: { file: { type: "string", format: "binary" }, weekDate: { type: "string", example: "2026-12-03" } },
                required: ["file", "weekDate"],
              },
            },
          },
        },
      },
      responses: { 200: { description: "Plan / result" } },
    });
  }

  router.use(authenticate);

  // Catálogo (catálogos primero para no colisionar con rutas hijas).
  router.get("/", requiresPermission("schedules.view"), asyncHandler(controller.list));
  router.post("/", requiresPermission("schedules.manage"), asyncHandler(controller.create));

  router.post("/assignments", requiresPermission("schedules.manage"), asyncHandler(controller.assign));
  router.post("/assignments/remove", requiresPermission("schedules.manage"), asyncHandler(controller.removeAssignments));
  router.get("/assignments/current", requiresPermission("schedules.view"), asyncHandler(controller.currentAssignments));
  router.post("/assignments/query", requiresPermission("schedules.view"), asyncHandler(controller.assignmentsTable));

  // Rol semanal (antes de las rutas `/:id`).
  router.post("/roster/query", requiresPermission("schedules.view"), asyncHandler(controller.rosterQuery));
  router.put("/roster", requiresPermission("schedules.manage"), asyncHandler(controller.rosterSave));
  router.get("/roster/template", requiresPermission("schedules.manage"), asyncHandler(controller.rosterTemplate));
  router.post(
    "/roster/import/preview",
    requiresPermission("schedules.manage"),
    uploadFile,
    asyncHandler(controller.rosterImportPreview)
  );
  router.post(
    "/roster/import",
    requiresPermission("schedules.manage"),
    uploadFile,
    asyncHandler(controller.rosterImportConfirm)
  );
  router.post("/roster/copy-week", requiresPermission("schedules.manage"), asyncHandler(controller.rosterCopyWeek));

  router.get("/:id/assignees", requiresPermission("schedules.view"), asyncHandler(controller.assigned));

  // El detalle de horas extra (persona + día, con pendientes) es solo para
  // ADMIN/GERENTE. RH consume el export, que siempre devuelve solo lo aprobado.
  router.post("/weekly-attendance", requiresPermission("payroll.view"), asyncHandler(controller.weeklyAttendanceReport));
  router.post(
    "/weekly-attendance/excel",
    requiresPermission("payroll.view"),
    asyncHandler(controller.weeklyAttendanceExcel)
  );
  router.post(
    "/weekly-attendance/pre-payroll",
    requiresPermission("payroll.view"),
    asyncHandler(controller.weeklyAttendancePrePayroll)
  );
  // Pre-nómina: revisión por departamento (quién, cuándo, una por una o todas)
  // y cierre/reapertura de la semana (van ANTES de las rutas `/:id`).
  router.get("/payroll/review-state", requiresPermission("payroll.view"), asyncHandler(controller.payrollReviewState));
  router.get("/payroll/closures", requiresPermission("payroll.view"), asyncHandler(controller.payrollClosures));
  router.put("/payroll/reviews", requiresPermission("payroll.review"), asyncHandler(controller.payrollSetReview));
  router.post("/payroll/reviews/mark-all", requiresPermission("payroll.review"), asyncHandler(controller.payrollReviewAll));
  router.post("/payroll/close", requiresPermission("payroll.close"), asyncHandler(controller.payrollClose));
  router.post("/payroll/reopen", requiresPermission("payroll.close"), asyncHandler(controller.payrollReopen));
  // Pantalla de Entradas y salidas de RH: cada fuente con el permiso de su pantalla.
  router.post("/attendance/time-clock", requiresPermission("time_clock.view"), asyncHandler(controller.peopleAttendanceReport("TIME_CLOCK")));
  router.post("/attendance/access", requiresPermission("access.log"), asyncHandler(controller.peopleAttendanceReport("ACCESS")));
  router.post("/overtime/query", requiresPermission("overtime.approve"), asyncHandler(controller.overtime));
  router.post("/overtime/export", requiresPermission("overtime.view"), asyncHandler(controller.overtimeExport));

  router.patch("/:id", requiresPermission("schedules.manage"), asyncHandler(controller.update));
  router.delete("/:id", requiresPermission("schedules.manage"), asyncHandler(controller.remove));

  return router;
};
