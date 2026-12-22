import { Request, Response } from "express";
import { parseTableParams, paginatedTable } from "@core/utils/table";
import { ScheduleService } from "../services/schedule.service";
import type { WeeklyAttendanceReader } from "../services/weekly-attendance-reports";
import { buildPayrollWorkbook } from "../services/payroll-excel";
import { buildPrePayroll } from "../services/pre-payroll";
import type { PeopleAttendanceService } from "../services/people-attendance.service";
import type { ScheduleRosterService } from "../services/schedule-roster.service";
import type { ScheduleRosterImportService } from "../services/schedule-roster-import.service";
import { HttpError } from "@core/middlewares/error.middleware";
import type { PayrollReviewService } from "../services/payroll-review.service";
import type { AttendanceSource } from "../models/entity/schedule.entity";
import {
  AssignmentCreateDto,
  AssignmentRemoveDto,
  PayrollCloseDto,
  PayrollReopenDto,
  PayrollReviewAllDto,
  PayrollReviewUpsertDto,
  PayrollWeekQueryDto,
  RosterCopyWeekDto,
  RosterImportBodyDto,
  RosterQueryDto,
  RosterTemplateQueryDto,
  RosterSaveDto,
  ScheduleCreateDto,
  ScheduleUpdateDto,
  WeeklyAttendanceQueryDto,
} from "../models/dto/schedule.dto";

export class ScheduleController {
  constructor(
    private readonly service: ScheduleService,
    private readonly weeklyAttendance: WeeklyAttendanceReader,
    private readonly peopleAttendance: PeopleAttendanceService,
    private readonly payrollReview: PayrollReviewService,
    private readonly roster: ScheduleRosterService,
    private readonly rosterImport: ScheduleRosterImportService
  ) {}

  rosterQuery = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.roster.query(RosterQueryDto.parse(req.body), req.user));
  };

  rosterSave = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.roster.save(req.user?.id, RosterSaveDto.parse(req.body), req.user));
  };

  rosterCopyWeek = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.roster.copyWeek(req.user?.id, RosterCopyWeekDto.parse(req.body), req.user));
  };

  /** Plantilla Excel del rol de la semana de nómina (personas del alcance, 7 días, INCIDENCIAS). */
  rosterTemplate = async (req: Request, res: Response): Promise<void> => {
    const { weekDate, departmentId } = RosterTemplateQueryDto.parse(req.query);
    const buffer = await this.rosterImport.template(weekDate, departmentId, req.user);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="rol-semanal-${weekDate}.xlsx"`);
    res.send(buffer);
  };

  rosterImportPreview = async (req: Request, res: Response): Promise<void> => {
    if (!req.file) throw new HttpError(400, "EXCEL_FILE_REQUIRED");
    const { weekDate } = RosterImportBodyDto.parse(req.body);
    res.json(await this.rosterImport.preview(req.file.buffer, weekDate, req.user));
  };

  rosterImportConfirm = async (req: Request, res: Response): Promise<void> => {
    if (!req.file) throw new HttpError(400, "EXCEL_FILE_REQUIRED");
    const { weekDate } = RosterImportBodyDto.parse(req.body);
    res.json(
      await this.rosterImport.confirm(req.file.buffer, req.file.originalname ?? null, weekDate, req.user?.id, req.user)
    );
  };

  weeklyAttendanceReport = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.weeklyAttendance.report(WeeklyAttendanceQueryDto.parse(req.body)));
  };

  /** Excel de la pre-nómina (formato que RH manda a México). */
  weeklyAttendanceExcel = async (req: Request, res: Response): Promise<void> => {
    const report = await this.weeklyAttendance.report(WeeklyAttendanceQueryDto.parse(req.body));
    const { buffer, period } = await buildPayrollWorkbook(report);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="PRENOMINA_${period}.xlsx"`);
    res.send(buffer);
  };

  /** Pre-nómina en JSON (mismas reglas que el Excel) para el PDF de la web. */
  weeklyAttendancePrePayroll = async (req: Request, res: Response): Promise<void> => {
    const report = await this.weeklyAttendance.report(WeeklyAttendanceQueryDto.parse(req.body));
    res.json(buildPrePayroll(report));
  };

  payrollReviewState = async (req: Request, res: Response): Promise<void> => {
    const { weekStart } = PayrollWeekQueryDto.parse({ weekStart: req.query.weekStart });
    res.json(await this.payrollReview.state(weekStart));
  };

  payrollClosures = async (_req: Request, res: Response): Promise<void> => {
    res.json(await this.payrollReview.listClosures());
  };

  payrollSetReview = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payrollReview.setReviewed(req.user?.id, PayrollReviewUpsertDto.parse(req.body)));
  };

  payrollReviewAll = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payrollReview.reviewAll(req.user?.id, PayrollReviewAllDto.parse(req.body)));
  };

  payrollClose = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payrollReview.close(req.user?.id, PayrollCloseDto.parse(req.body)));
  };

  payrollReopen = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.payrollReview.reopen(req.user?.id, PayrollReopenDto.parse(req.body)));
  };

  /** Entradas y salidas por persona de la fuente dada (cada ruta exige el permiso de su fuente). */
  peopleAttendanceReport = (source: AttendanceSource) => async (req: Request, res: Response): Promise<void> => {
    res.json(await this.peopleAttendance.report(source, parseTableParams(req.body)));
  };

  list = async (req: Request, res: Response): Promise<void> => {
    const includeInactive = req.query.includeInactive === "true";
    res.json(await this.service.list(includeInactive));
  };

  create = async (req: Request, res: Response): Promise<void> => {
    const input = ScheduleCreateDto.parse(req.body);
    res.status(201).json(await this.service.create(input));
  };

  update = async (req: Request, res: Response): Promise<void> => {
    const input = ScheduleUpdateDto.parse(req.body);
    res.json(await this.service.update(req.params.id, input));
  };

  remove = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.remove(req.params.id));
  };

  assign = async (req: Request, res: Response): Promise<void> => {
    const input = AssignmentCreateDto.parse(req.body);
    res.status(201).json(await this.service.assignBulk(input, req.user?.id));
  };

  removeAssignments = async (req: Request, res: Response): Promise<void> => {
    const input = AssignmentRemoveDto.parse(req.body);
    res.json(await this.service.removeBulk(input, req.user?.id));
  };

  assigned = async (req: Request, res: Response): Promise<void> => {
    res.json(await this.service.scheduleAssignees(req.params.id));
  };

  currentAssignments = async (_req: Request, res: Response): Promise<void> => {
    res.json(await this.service.currentAssignments());
  };

  assignmentsTable = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    const { data, total } = await this.service.assignmentsTable(params);
    res.json(paginatedTable(params, data, total));
  };

  overtime = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    res.json(await this.service.overtime(params));
  };

  overtimeExport = async (req: Request, res: Response): Promise<void> => {
    const params = parseTableParams(req.body);
    // El export de la pantalla única de tiempo extra muestra SOLO lo aprobado.
    res.json(await this.service.overtimeExport(params, true));
  };
}
