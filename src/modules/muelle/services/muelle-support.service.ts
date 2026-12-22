import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import { activeStaffWhere } from "@core/permissions";
import { deleteObject, downloadObject, uploadObject } from "@core/services/storage";
import type {
  SupportActionInput,
  SupportAdjustmentInput,
  SupportGoalInput,
  SupportReviewInput,
  SupportSettingsInput,
  SupportStatus,
  SupportSubmitInput,
} from "../models/dto/muelle-support.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { isAreaApprover } from "./muelle-flow";
import type { MuelleNotifier } from "./muelle-notifier.service";
import type { MuelleRolesService } from "./muelle-roles.service";
import { decodeFile, decodeImage, storageKey, withSerializable } from "./muelle.utils";

const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;

export interface SupportSettings {
  /** `null` = RH todavía no define la meta. */
  quarterGoal: number | null;
  rewards: string | null;
}

export interface SupportPerson {
  id: string;
  name: string;
  jobTitle: string | null;
  departmentId: string | null;
  departmentName: string | null;
}

export interface SupportGoalRow {
  id: string;
  title: string;
  startsOn: string;
  endsOn: string;
  userId: string | null;
  /** Persona o área a la que pertenece. */
  targetName: string;
  /** Acciones aprobadas y asignadas de este objetivo (en una ficha, solo las de esa persona). */
  approved: number;
  total: number;
}

export interface SupportActionRow {
  id: string;
  userId: string;
  userName: string;
  departmentName: string | null;
  goalId: string | null;
  goalTitle: string | null;
  description: string;
  points: number;
  dueOn: string | null;
  status: SupportStatus;
  evidenceNote: string | null;
  evidenceName: string | null;
  submittedAt: Date | null;
  reviewComment: string | null;
  reviewedByName: string | null;
  reviewedAt: Date | null;
  canSubmit: boolean;
  canReview: boolean;
  canDelete: boolean;
}

export interface SupportPointRow {
  id: string;
  points: number;
  reason: string;
  /** Corrección de RH (no viene de una acción). */
  isAdjustment: boolean;
  approvedByName: string;
  createdAt: Date;
}

/** Ficha de una persona: la ven ella, su jefe y RH. */
export interface SupportRecord {
  person: SupportPerson;
  settings: SupportSettings;
  /** Puntos del trimestre en curso y de siempre. */
  quarterPoints: number;
  totalPoints: number;
  goals: SupportGoalRow[];
  actions: SupportActionRow[];
  points: SupportPointRow[];
  canAdjust: boolean;
}

export interface SupportTeamRow extends SupportPerson {
  quarterPoints: number;
  totalPoints: number;
  pending: number;
  inReview: number;
  approved: number;
}

export interface SupportTeam {
  /** Por validar, la más antigua primero. */
  review: SupportActionRow[];
  people: SupportTeamRow[];
}

export interface SupportAreaRow {
  departmentName: string | null;
  people: number;
  assigned: number;
  approved: number;
  inReview: number;
  returned: number;
  pending: number;
  overdue: number;
  quarterPoints: number;
  totalPoints: number;
}

type Subject = { id: string; departmentId: string | null };

/** Jefe o gerente del área de la persona (nunca de sí mismo). */
const isBossOf = (actor: MuelleActor, subject: Subject): boolean =>
  actor.id !== subject.id && isAreaApprover(actor) && Boolean(actor.departmentId) && actor.departmentId === subject.departmentId;

/** Lo ve la persona, su jefe y RH. Ni el administrador del sistema ni Dirección. */
export const canViewSupport = (actor: MuelleActor, subject: Subject): boolean =>
  actor.id === subject.id || actor.isHr || isBossOf(actor, subject);

/** Aprueba su jefe, o RH (para jefes y áreas sin jefe). Nadie aprueba lo suyo. */
export const canReviewSupport = (actor: MuelleActor, subject: Subject): boolean =>
  actor.id !== subject.id && (actor.isHr || isBossOf(actor, subject));

/** Primer día del trimestre en curso, en hora local del hotel. */
export const quarterStart = (now: Date): Date => new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);

const toDay = (value: Date): string => value.toISOString().slice(0, 10);
const fromDay = (value: string): Date => new Date(`${value}T00:00:00.000Z`);
const localToday = (now: Date): string =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;

const personSelect = {
  id: true,
  name: true,
  jobTitle: true,
  departmentId: true,
  department: { select: { name: true } },
} as const;

const actionSelect = {
  id: true,
  userId: true,
  goalId: true,
  description: true,
  points: true,
  dueOn: true,
  status: true,
  evidenceNote: true,
  evidenceName: true,
  submittedAt: true,
  reviewComment: true,
  reviewedAt: true,
  reviewedBy: { select: { name: true } },
  goal: { select: { title: true } },
  user: { select: { name: true, departmentId: true, department: { select: { name: true } } } },
} as const;

type ActionRecord = Prisma.MuelleSupportActionGetPayload<{ select: typeof actionSelect }>;
type PersonRecord = Prisma.UserGetPayload<{ select: typeof personSelect }>;

const toPerson = ({ department, ...person }: PersonRecord): SupportPerson => ({
  ...person,
  departmentName: department?.name ?? null,
});

/** Apoyo al personal: objetivos, acciones de mejora y puntos. El puntaje no toca la nómina. */
export class MuelleSupportService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService,
    private readonly notifier?: MuelleNotifier
  ) {}

  async settings(): Promise<SupportSettings> {
    const row = await this.db.muelleSupportSettings.findUnique({ where: { id: "default" } });
    return { quarterGoal: row?.quarterGoal ?? null, rewards: row?.rewards ?? null };
  }

  async updateSettings(actor: MuelleActor, input: SupportSettingsInput): Promise<SupportSettings> {
    this.assertHr(actor);
    const data = { quarterGoal: input.quarterGoal, rewards: input.rewards || null, updatedById: actor.id };
    await this.db.muelleSupportSettings.upsert({ where: { id: "default" }, create: { id: "default", ...data }, update: data });
    return this.settings();
  }

  /** Ficha con historial. A quien no le toca se le responde 404: no se confirma ni que exista. */
  async record(actor: MuelleActor, userId: string): Promise<SupportRecord> {
    const person = await this.db.user.findUnique({ where: { id: userId }, select: personSelect });
    if (!person || !canViewSupport(actor, person)) throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");

    const [settings, goals, actions, points, totals] = await Promise.all([
      this.settings(),
      this.db.muelleSupportGoal.findMany({
        where: { OR: [{ userId }, ...(person.departmentId ? [{ departmentId: person.departmentId }] : []), { actions: { some: { userId } } }] },
        select: this.goalSelect({ userId }),
        orderBy: { endsOn: "desc" },
        take: 100,
      }),
      this.db.muelleSupportAction.findMany({ where: { userId }, select: actionSelect, orderBy: { createdAt: "desc" }, take: 300 }),
      this.db.muelleSupportPoint.findMany({
        where: { userId },
        select: { id: true, points: true, reason: true, actionId: true, createdAt: true, approvedBy: { select: { name: true } } },
        orderBy: { createdAt: "desc" },
        take: 300,
      }),
      this.pointTotals([userId]),
    ]);
    const own = totals.get(userId);
    return {
      person: toPerson(person),
      settings,
      quarterPoints: own?.quarter ?? 0,
      totalPoints: own?.total ?? 0,
      goals: goals.map((goal) => this.toGoal(goal)),
      actions: actions.map((action) => this.toAction(actor, action)),
      points: points.map((row) => ({
        id: row.id,
        points: row.points,
        reason: row.reason,
        isAdjustment: row.actionId === null,
        approvedByName: row.approvedBy.name,
        createdAt: row.createdAt,
      })),
      canAdjust: actor.isHr && actor.id !== userId,
    };
  }

  /** El equipo del jefe, o todo el personal para RH. */
  async team(actor: MuelleActor): Promise<SupportTeam> {
    const scope = this.teamScope(actor);
    const people = await this.db.user.findMany({
      where: { AND: [activeStaffWhere(), scope] },
      select: personSelect,
      orderBy: { name: "asc" },
    });
    const ids = people.map((person) => person.id);
    const [review, counts, totals] = await Promise.all([
      this.db.muelleSupportAction.findMany({
        where: { status: "in_review", user: scope, userId: { not: actor.id } },
        select: actionSelect,
        orderBy: { submittedAt: "asc" },
        take: 300,
      }),
      this.db.muelleSupportAction.groupBy({ by: ["userId", "status"], where: { userId: { in: ids } }, _count: { _all: true } }),
      this.pointTotals(ids),
    ]);
    const countOf = (userId: string, ...statuses: SupportStatus[]) =>
      counts
        .filter((row) => row.userId === userId && (statuses as string[]).includes(row.status))
        .reduce((sum, row) => sum + row._count._all, 0);
    return {
      review: review.map((action) => this.toAction(actor, action)),
      people: people.map((person) => ({
        ...toPerson(person),
        quarterPoints: totals.get(person.id)?.quarter ?? 0,
        totalPoints: totals.get(person.id)?.total ?? 0,
        pending: countOf(person.id, "pending", "returned"),
        inReview: countOf(person.id, "in_review"),
        approved: countOf(person.id, "approved"),
      })),
    };
  }

  /** Avance por área (descarga de RH). Solo plantilla activa; sin nombres. */
  async areaReport(actor: MuelleActor): Promise<SupportAreaRow[]> {
    this.assertHr(actor);
    const people = await this.db.user.findMany({ where: activeStaffWhere(), select: personSelect });
    const ids = people.map((person) => person.id);
    const [actions, totals] = await Promise.all([
      this.db.muelleSupportAction.findMany({ where: { userId: { in: ids } }, select: { userId: true, status: true, dueOn: true } }),
      this.pointTotals(ids),
    ]);
    const today = localToday(new Date());
    const areas = new Map<string, SupportAreaRow>();
    const areaOf = new Map<string, SupportAreaRow>();
    for (const person of people) {
      const key = person.departmentId ?? "";
      const row = areas.get(key) ?? {
        departmentName: person.department?.name ?? null,
        people: 0, assigned: 0, approved: 0, inReview: 0, returned: 0, pending: 0, overdue: 0, quarterPoints: 0, totalPoints: 0,
      };
      areas.set(key, row);
      areaOf.set(person.id, row);
      row.people += 1;
      row.quarterPoints += totals.get(person.id)?.quarter ?? 0;
      row.totalPoints += totals.get(person.id)?.total ?? 0;
    }
    for (const action of actions) {
      const row = areaOf.get(action.userId);
      if (!row) continue;
      row.assigned += 1;
      if (action.status === "approved") row.approved += 1;
      else if (action.status === "in_review") row.inReview += 1;
      else if (action.status === "returned") row.returned += 1;
      else row.pending += 1;
      const open = action.status === "pending" || action.status === "returned";
      if (open && action.dueOn && toDay(action.dueOn) < today) row.overdue += 1;
    }
    return [...areas.values()].sort((a, b) => (a.departmentName ?? "~").localeCompare(b.departmentName ?? "~", "es"));
  }

  // --- Objetivos (RH) ---------------------------------------------------------

  async goals(actor: MuelleActor): Promise<SupportGoalRow[]> {
    this.assertHr(actor);
    const rows = await this.db.muelleSupportGoal.findMany({ select: this.goalSelect(), orderBy: { endsOn: "desc" }, take: 500 });
    return rows.map((goal) => this.toGoal(goal));
  }

  async createGoal(actor: MuelleActor, input: SupportGoalInput): Promise<SupportGoalRow> {
    this.assertHr(actor);
    if (input.userId) await this.assertStaff(input.userId);
    if (input.departmentId) {
      const area = await this.db.department.findUnique({ where: { id: input.departmentId }, select: { id: true } });
      if (!area) throw new HttpError(400, "DEPARTMENT_NOT_FOUND");
    }
    const row = await this.db.muelleSupportGoal.create({
      data: {
        title: input.title,
        startsOn: fromDay(input.startsOn),
        endsOn: fromDay(input.endsOn),
        userId: input.userId || null,
        departmentId: input.departmentId || null,
        createdById: actor.id,
      },
      select: this.goalSelect(),
    });
    return this.toGoal(row);
  }

  /** Quita el objetivo; sus acciones y puntos se conservan. */
  async removeGoal(actor: MuelleActor, id: string): Promise<void> {
    this.assertHr(actor);
    const { count } = await this.db.muelleSupportGoal.deleteMany({ where: { id } });
    if (count === 0) throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");
  }

  // --- Acciones ---------------------------------------------------------------

  async createAction(actor: MuelleActor, input: SupportActionInput): Promise<SupportActionRow> {
    this.assertHr(actor);
    const person = await this.assertStaff(input.userId);
    if (input.goalId) {
      const goal = await this.db.muelleSupportGoal.findUnique({ where: { id: input.goalId }, select: { userId: true, departmentId: true } });
      const fits = goal && (goal.userId ? goal.userId === person.id : goal.departmentId === person.departmentId);
      if (!fits) throw new HttpError(400, "MUELLE_SUPPORT_GOAL_MISMATCH");
    }
    const row = await this.db.muelleSupportAction.create({
      data: {
        userId: person.id,
        goalId: input.goalId || null,
        description: input.description,
        points: input.points,
        dueOn: input.dueOn ? fromDay(input.dueOn) : null,
        createdById: actor.id,
      },
      select: actionSelect,
    });
    await this.notifier?.notifySupport("assigned", [person.id], row.description);
    return this.toAction(actor, row);
  }

  /** Quita una acción mal asignada. Las aprobadas no: sus puntos se corrigen con motivo. */
  async removeAction(actor: MuelleActor, id: string): Promise<void> {
    this.assertHr(actor);
    const action = await this.db.muelleSupportAction.findUnique({ where: { id }, select: { evidenceKey: true } });
    if (!action) throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");
    const { count } = await this.db.muelleSupportAction.deleteMany({ where: { id, status: { not: "approved" } } });
    if (count === 0) throw new HttpError(409, "MUELLE_SUPPORT_ALREADY_APPROVED");
    if (action.evidenceKey) await deleteObject(action.evidenceKey).catch(() => undefined);
  }

  /** «Ya la cumplí»: pasa a revisión con nota y evidencia opcionales. */
  async submit(actor: MuelleActor, id: string, input: SupportSubmitInput): Promise<SupportActionRow> {
    const action = await this.db.muelleSupportAction.findUnique({ where: { id }, select: { userId: true, status: true, evidenceKey: true } });
    if (!action || action.userId !== actor.id) throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");
    if (action.status !== "pending" && action.status !== "returned") throw new HttpError(409, "MUELLE_SUPPORT_STATE_CHANGED");

    const evidence = input.file ? await this.uploadEvidence(input.file) : null;
    try {
      // La condición de estado evita enviarla dos veces a la vez.
      const { count } = await this.db.muelleSupportAction.updateMany({
        where: { id, userId: actor.id, status: { in: ["pending", "returned"] } },
        data: {
          status: "in_review",
          submittedAt: new Date(),
          evidenceNote: input.note || null,
          ...(evidence ? { evidenceKey: evidence.key, evidenceName: evidence.name, evidenceMime: evidence.mime } : {}),
        },
      });
      if (count === 0) throw new HttpError(409, "MUELLE_SUPPORT_STATE_CHANGED");
    } catch (err) {
      if (evidence) await deleteObject(evidence.key).catch(() => undefined);
      throw err;
    }
    // La evidencia nueva sustituye a la anterior.
    if (evidence && action.evidenceKey) await deleteObject(action.evidenceKey).catch(() => undefined);

    const heads = actor.departmentId ? (await this.roles.headsOf(actor.departmentId)).filter((userId) => userId !== actor.id) : [];
    const reviewers = heads.length > 0 ? heads : (await this.roles.hrUserIds()).filter((userId) => userId !== actor.id);
    await this.notifier?.notifySupport("submitted", reviewers, actor.name);
    return this.actionRow(actor, id);
  }

  /** Aprueba (y suma los puntos) o regresa con un comentario de apoyo. */
  async review(actor: MuelleActor, id: string, input: SupportReviewInput): Promise<SupportActionRow> {
    const done = await withSerializable(this.db, async (tx) => {
      const action = await tx.muelleSupportAction.findUnique({
        where: { id },
        select: { userId: true, status: true, points: true, description: true, user: { select: { departmentId: true } } },
      });
      const subject = action && { id: action.userId, departmentId: action.user.departmentId };
      if (!action || !subject || !canViewSupport(actor, subject)) throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");
      if (!canReviewSupport(actor, subject)) throw new HttpError(403, "MUELLE_SUPPORT_OWN_ACTION");
      if (action.status !== "in_review") throw new HttpError(409, "MUELLE_SUPPORT_STATE_CHANGED");

      await tx.muelleSupportAction.update({
        where: { id },
        data: {
          status: input.approve ? "approved" : "returned",
          reviewComment: input.comment || null,
          reviewedById: actor.id,
          reviewedAt: new Date(),
        },
      });
      if (input.approve) {
        await tx.muelleSupportPoint.create({
          data: { userId: action.userId, actionId: id, points: action.points, reason: action.description, approvedById: actor.id },
        });
      }
      return action;
    });
    await this.notifier?.notifySupport(input.approve ? "approved" : "returned", [done.userId], done.description);
    return this.actionRow(actor, id);
  }

  async evidence(actor: MuelleActor, id: string): Promise<{ buffer: Buffer; fileName: string; mimeType: string | null }> {
    const action = await this.db.muelleSupportAction.findUnique({
      where: { id },
      select: { userId: true, evidenceKey: true, evidenceName: true, evidenceMime: true, user: { select: { departmentId: true } } },
    });
    if (!action?.evidenceKey || !canViewSupport(actor, { id: action.userId, departmentId: action.user.departmentId })) {
      throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");
    }
    return {
      buffer: await downloadObject(action.evidenceKey),
      fileName: action.evidenceName ?? "evidencia",
      mimeType: action.evidenceMime,
    };
  }

  /** Corrección de RH, siempre con motivo. No se borra nada: queda como otro movimiento. */
  async adjust(actor: MuelleActor, userId: string, input: SupportAdjustmentInput): Promise<SupportRecord> {
    this.assertHr(actor);
    if (actor.id === userId) throw new HttpError(403, "MUELLE_SUPPORT_OWN_POINTS");
    await withSerializable(this.db, async (tx) => {
      const person = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!person) throw new HttpError(404, "MUELLE_SUPPORT_NOT_FOUND");
      const { _sum } = await tx.muelleSupportPoint.aggregate({ where: { userId }, _sum: { points: true } });
      if ((_sum.points ?? 0) + input.points < 0) throw new HttpError(400, "MUELLE_SUPPORT_NEGATIVE_TOTAL");
      await tx.muelleSupportPoint.create({ data: { userId, points: input.points, reason: input.reason, approvedById: actor.id } });
    });
    await this.notifier?.notifySupport("adjusted", [userId], input.reason);
    return this.record(actor, userId);
  }

  // --- Internos ---------------------------------------------------------------

  private assertHr(actor: MuelleActor): void {
    if (!actor.isHr) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
  }

  private async assertStaff(userId: string): Promise<Subject> {
    const person = await this.db.user.findFirst({
      where: { AND: [{ id: userId }, activeStaffWhere()] },
      select: { id: true, departmentId: true },
    });
    if (!person) throw new HttpError(400, "MUELLE_SUPPORT_PERSON_INVALID");
    return person;
  }

  private teamScope(actor: MuelleActor): Prisma.UserWhereInput {
    if (actor.isHr) return {};
    if (isAreaApprover(actor) && actor.departmentId) return { departmentId: actor.departmentId };
    throw new HttpError(403, "MUELLE_NOT_ALLOWED");
  }

  private async uploadEvidence(file: NonNullable<SupportSubmitInput["file"]>) {
    const decoded = decodeFile(file, MAX_EVIDENCE_BYTES);
    const isPdf = decoded.buffer.subarray(0, 5).toString("ascii") === "%PDF-";
    // Solo PDF o imagen, comprobado por su contenido y no por lo que diga el navegador.
    const mime = isPdf ? "application/pdf" : decodeImage({ base64: file.base64, name: file.fileName, mime: file.mimeType ?? "" }, MAX_EVIDENCE_BYTES).mime;
    const key = storageKey("support", decoded.fileName);
    await uploadObject(key, decoded.buffer, mime);
    return { key, name: file.fileName, mime };
  }

  private async pointTotals(userIds: string[]): Promise<Map<string, { quarter: number; total: number }>> {
    const [all, quarter] = await Promise.all([
      this.db.muelleSupportPoint.groupBy({ by: ["userId"], where: { userId: { in: userIds } }, _sum: { points: true } }),
      this.db.muelleSupportPoint.groupBy({
        by: ["userId"],
        where: { userId: { in: userIds }, createdAt: { gte: quarterStart(new Date()) } },
        _sum: { points: true },
      }),
    ]);
    const quarterOf = new Map(quarter.map((row) => [row.userId, row._sum.points ?? 0]));
    return new Map(all.map((row) => [row.userId, { total: row._sum.points ?? 0, quarter: quarterOf.get(row.userId) ?? 0 }]));
  }

  private async actionRow(actor: MuelleActor, id: string): Promise<SupportActionRow> {
    return this.toAction(actor, await this.db.muelleSupportAction.findUniqueOrThrow({ where: { id }, select: actionSelect }));
  }

  private goalSelect(actions: Prisma.MuelleSupportActionWhereInput = {}) {
    return {
      id: true,
      title: true,
      startsOn: true,
      endsOn: true,
      userId: true,
      user: { select: { name: true } },
      department: { select: { name: true } },
      actions: { where: actions, select: { status: true } },
    } as const;
  }

  private toGoal(goal: {
    id: string;
    title: string;
    startsOn: Date;
    endsOn: Date;
    userId: string | null;
    user: { name: string } | null;
    department: { name: string } | null;
    actions: { status: string }[];
  }): SupportGoalRow {
    return {
      id: goal.id,
      title: goal.title,
      startsOn: toDay(goal.startsOn),
      endsOn: toDay(goal.endsOn),
      userId: goal.userId,
      targetName: goal.user?.name ?? goal.department?.name ?? "",
      approved: goal.actions.filter((action) => action.status === "approved").length,
      total: goal.actions.length,
    };
  }

  private toAction(actor: MuelleActor, row: ActionRecord): SupportActionRow {
    const status = row.status as SupportStatus;
    return {
      id: row.id,
      userId: row.userId,
      userName: row.user.name,
      departmentName: row.user.department?.name ?? null,
      goalId: row.goalId,
      goalTitle: row.goal?.title ?? null,
      description: row.description,
      points: row.points,
      dueOn: row.dueOn ? toDay(row.dueOn) : null,
      status,
      evidenceNote: row.evidenceNote,
      evidenceName: row.evidenceName,
      submittedAt: row.submittedAt,
      reviewComment: row.reviewComment,
      reviewedByName: row.reviewedBy?.name ?? null,
      reviewedAt: row.reviewedAt,
      canSubmit: row.userId === actor.id && (status === "pending" || status === "returned"),
      canReview: status === "in_review" && canReviewSupport(actor, { id: row.userId, departmentId: row.user.departmentId }),
      canDelete: actor.isHr && status !== "approved",
    };
  }
}
