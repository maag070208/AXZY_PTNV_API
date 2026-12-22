import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleSurveyCreateInput } from "../models/dto/muelle-v3.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { parseLocalDate } from "./muelle-calendar.service";
import type { MuelleNotifier } from "./muelle-notifier.service";

export interface MuelleSurveyRow {
  id: string;
  title: string;
  description: string | null;
  departmentId: string | null;
  departmentName: string | null;
  anonymous: boolean;
  closesAt: Date;
  /** open | closed (la fecha de cierre cuenta aunque nadie la haya cerrado). */
  status: "open" | "closed";
  answered: boolean;
  /** Abierta, dirigida al actor y sin contestar. */
  canAnswer: boolean;
  /** Todo el personal ve los resultados (las anteriores al cambio: solo quien la hizo y Dirección). */
  publicResults: boolean;
  canViewResults: boolean;
  canClose: boolean;
}

export interface MuelleSurveyQuestionRow {
  id: string;
  position: number;
  text: string;
  type: "scale" | "option" | "text";
  options: string[];
}

export interface MuelleSurveyDetail extends MuelleSurveyRow {
  questions: MuelleSurveyQuestionRow[];
}

export interface MuelleSurveyResults {
  responses: number;
  questions: (
    | { id: string; text: string; type: "scale"; average: number | null; counts: Record<string, number> }
    | { id: string; text: string; type: "option"; counts: Record<string, number> }
    | { id: string; text: string; type: "text"; comments: string[] }
  )[];
}

/** Quién puede publicar: Dirección y admin para todo el hotel; jefes y gerentes para su área. */
export const canCreateSurvey = (actor: MuelleActor, departmentId: string | null): boolean => {
  if (actor.isAdmin || actor.isDirection) return true;
  if (departmentId === null) return false;
  return (actor.isHead || actor.isManager) && actor.departmentId === departmentId;
};

/** La contesta su área, o todo el hotel si no tiene área. */
export const isSurveyTarget = (actor: MuelleActor, survey: { departmentId: string | null }): boolean =>
  survey.departmentId === null || survey.departmentId === actor.departmentId;

const SURVEY_SELECT = {
  id: true,
  title: true,
  description: true,
  departmentId: true,
  anonymous: true,
  closesAt: true,
  status: true,
  publicResults: true,
  createdById: true,
  department: { select: { name: true } },
} as const;

type SurveyRecord = {
  id: string;
  title: string;
  description: string | null;
  departmentId: string | null;
  anonymous: boolean;
  closesAt: Date;
  status: string;
  publicResults: boolean;
  createdById: string;
  department: { name: string } | null;
};

export class MuelleSurveysService {
  constructor(
    private readonly db: PrismaClient,
    private readonly notifier?: MuelleNotifier
  ) {}

  /** Todo el personal ve las encuestas con resultados públicos; las anteriores, solo su área. */
  async list(actor: MuelleActor): Promise<MuelleSurveyRow[]> {
    const rows = await this.db.muelleSurvey.findMany({
      where: {
        OR: [
          { departmentId: null },
          { publicResults: true },
          ...(actor.departmentId ? [{ departmentId: actor.departmentId }] : []),
          ...(actor.isAdmin || actor.isDirection ? [{}] : []),
        ],
      },
      select: { ...SURVEY_SELECT, participants: { where: { userId: actor.id }, select: { id: true } } },
      orderBy: { closesAt: "desc" },
      take: 200,
    });
    return rows.map(({ participants, ...row }) => this.toRow(row, actor, participants.length > 0));
  }

  async get(actor: MuelleActor, id: string): Promise<MuelleSurveyDetail> {
    const row = await this.db.muelleSurvey.findUnique({
      where: { id },
      select: {
        ...SURVEY_SELECT,
        questions: { orderBy: { position: "asc" }, select: { id: true, position: true, text: true, type: true, options: true } },
        participants: { where: { userId: actor.id }, select: { id: true } },
      },
    });
    if (!row || !this.canSee(actor, row)) throw new HttpError(404, "MUELLE_SURVEY_NOT_FOUND");
    return {
      ...this.toRow(row, actor, row.participants.length > 0),
      questions: row.questions.map((question) => ({
        id: question.id,
        position: question.position,
        text: question.text,
        type: question.type as MuelleSurveyQuestionRow["type"],
        options: Array.isArray(question.options) ? (question.options as string[]) : [],
      })),
    };
  }

  async create(actor: MuelleActor, input: MuelleSurveyCreateInput): Promise<MuelleSurveyDetail> {
    const departmentId = input.departmentId || null;
    if (!canCreateSurvey(actor, departmentId)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    if (departmentId) {
      const exists = await this.db.department.findUnique({ where: { id: departmentId }, select: { id: true } });
      if (!exists) throw new HttpError(400, "MUELLE_DEPARTMENT_REQUIRED");
    }
    for (const question of input.questions) {
      if (question.type === "option" && (question.options?.length ?? 0) < 2) {
        throw new HttpError(400, "MUELLE_SURVEY_OPTIONS_REQUIRED");
      }
    }
    const closesAt = parseLocalDate(input.closesAt, true);
    if (Number.isNaN(closesAt.getTime()) || closesAt <= new Date()) {
      throw new HttpError(400, "MUELLE_SURVEY_CLOSES_INVALID");
    }

    const created = await this.db.muelleSurvey.create({
      data: {
        title: input.title.trim(),
        description: input.description?.trim() || null,
        departmentId,
        anonymous: input.anonymous !== false,
        closesAt,
        status: "open",
        publicResults: true,
        createdById: actor.id,
        questions: {
          create: input.questions.map((question, index) => ({
            position: index + 1,
            text: question.text.trim(),
            type: question.type,
            options: question.type === "option" ? (question.options ?? []) : undefined,
          })),
        },
      },
      select: { id: true },
    });
    await this.notifier?.notifySurvey(input.title.trim(), departmentId);
    return this.get(actor, created.id);
  }

  /** Respuesta de un participante. Se valida todo antes de guardar. */
  async respond(actor: MuelleActor, id: string, answers: Record<string, number | string>): Promise<void> {
    const survey = await this.db.muelleSurvey.findUnique({
      where: { id },
      select: {
        ...SURVEY_SELECT,
        questions: { select: { id: true, type: true, options: true } },
      },
    });
    if (!survey || !this.canSee(actor, survey)) throw new HttpError(404, "MUELLE_SURVEY_NOT_FOUND");
    if (!isSurveyTarget(actor, survey)) throw new HttpError(403, "MUELLE_SURVEY_NOT_FOR_YOU");
    if (this.isClosed(survey)) throw new HttpError(409, "MUELLE_SURVEY_CLOSED");

    const values: { questionId: string; numericValue: number | null; optionValue: string | null; textValue: string | null }[] = [];
    for (const question of survey.questions) {
      const raw = answers[question.id];
      if (raw === undefined || raw === null || raw === "") throw new HttpError(400, "MUELLE_SURVEY_INCOMPLETE");
      if (question.type === "scale") {
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 1 || value > 5) throw new HttpError(400, "MUELLE_SURVEY_ANSWER_INVALID");
        values.push({ questionId: question.id, numericValue: value, optionValue: null, textValue: null });
      } else if (question.type === "option") {
        const options = Array.isArray(question.options) ? (question.options as string[]) : [];
        if (typeof raw !== "string" || !options.includes(raw)) throw new HttpError(400, "MUELLE_SURVEY_ANSWER_INVALID");
        values.push({ questionId: question.id, numericValue: null, optionValue: raw, textValue: null });
      } else {
        const text = String(raw).trim();
        if (!text || text.length > 2000) throw new HttpError(400, "MUELLE_SURVEY_ANSWER_INVALID");
        values.push({ questionId: question.id, numericValue: null, optionValue: null, textValue: text });
      }
    }

    try {
      await this.db.$transaction(async (tx) => {
        // La participación se registra primero: su unicidad (survey, user) impide doble respuesta.
        await tx.muelleSurveyParticipant.create({ data: { surveyId: id, userId: actor.id } });
        await tx.muelleSurveyAnswer.create({
          data: {
            surveyId: id,
            respondentId: survey.anonymous ? null : actor.id,
            values: { create: values },
          },
        });
      });
    } catch (err) {
      if ((err as { code?: string }).code === "P2002") throw new HttpError(409, "MUELLE_SURVEY_ALREADY_ANSWERED");
      throw err;
    }
  }

  /** Resultados: todo el personal (o quien la hizo, Dirección y admin en las anteriores). Sin nombres de quien contestó. */
  async results(actor: MuelleActor, id: string): Promise<MuelleSurveyResults> {
    const survey = await this.db.muelleSurvey.findUnique({
      where: { id },
      select: {
        ...SURVEY_SELECT,
        questions: { orderBy: { position: "asc" }, select: { id: true, text: true, type: true, options: true, values: { select: { numericValue: true, optionValue: true, textValue: true } } } },
        _count: { select: { answers: true } },
      },
    });
    if (!survey || !this.canSee(actor, survey)) throw new HttpError(404, "MUELLE_SURVEY_NOT_FOUND");
    if (!this.canViewResults(actor, survey)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");

    return {
      responses: survey._count.answers,
      questions: survey.questions.map((question) => {
        if (question.type === "scale") {
          const nums = question.values.map((value) => value.numericValue).filter((n): n is number => n !== null);
          const counts: Record<string, number> = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
          for (const n of nums) counts[String(n)] += 1;
          const average = nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100 : null;
          return { id: question.id, text: question.text, type: "scale" as const, average, counts };
        }
        if (question.type === "option") {
          const options = Array.isArray(question.options) ? (question.options as string[]) : [];
          const counts: Record<string, number> = Object.fromEntries(options.map((option) => [option, 0]));
          for (const value of question.values) {
            if (value.optionValue) counts[value.optionValue] = (counts[value.optionValue] ?? 0) + 1;
          }
          return { id: question.id, text: question.text, type: "option" as const, counts };
        }
        return {
          id: question.id,
          text: question.text,
          type: "text" as const,
          comments: question.values.map((value) => value.textValue).filter((t): t is string => Boolean(t)).slice(0, 100),
        };
      }),
    };
  }

  async close(actor: MuelleActor, id: string): Promise<void> {
    const survey = await this.db.muelleSurvey.findUnique({ where: { id }, select: { createdById: true } });
    if (!survey) throw new HttpError(404, "MUELLE_SURVEY_NOT_FOUND");
    if (survey.createdById !== actor.id && !actor.isAdmin) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    await this.db.muelleSurvey.update({ where: { id }, data: { status: "closed", closesAt: new Date() } });
  }

  private canSee(actor: MuelleActor, survey: Pick<SurveyRecord, "departmentId" | "createdById" | "publicResults">): boolean {
    if (survey.departmentId === null || survey.publicResults) return true;
    if (actor.isAdmin || actor.isDirection || survey.createdById === actor.id) return true;
    return actor.departmentId === survey.departmentId;
  }

  private canViewResults(actor: MuelleActor, survey: Pick<SurveyRecord, "createdById" | "publicResults">): boolean {
    return survey.publicResults || actor.isAdmin || actor.isDirection || survey.createdById === actor.id;
  }

  private isClosed(survey: Pick<SurveyRecord, "status" | "closesAt">): boolean {
    return survey.status === "closed" || survey.closesAt.getTime() <= Date.now();
  }

  private toRow(row: SurveyRecord, actor: MuelleActor, answered: boolean): MuelleSurveyRow {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      departmentId: row.departmentId,
      departmentName: row.department?.name ?? null,
      anonymous: row.anonymous,
      closesAt: row.closesAt,
      status: this.isClosed(row) ? "closed" : "open",
      answered,
      canAnswer: !answered && !this.isClosed(row) && isSurveyTarget(actor, row),
      publicResults: row.publicResults,
      canViewResults: this.canViewResults(actor, row),
      canClose: row.createdById === actor.id || actor.isAdmin,
    };
  }
}
