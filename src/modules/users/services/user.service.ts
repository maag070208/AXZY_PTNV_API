import type { Prisma, PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { hashPassword } from "@core/utils/security";
import { HttpError } from "@core/middlewares/error.middleware";
import { DEFAULT_ROLE_KEY, canAnyScope, isRole, roleKeys } from "@core/permissions";
import type { JwtPayload } from "@core/utils/security";
import { systemLanguage, t } from "@core/i18n";
import { formatDateTime } from "@core/i18n/date-time";
import { paginatedQuery } from "@core/db/table";
import {
  filterBool,
  filterEnum,
  filterId,
  filterText,
  orderByOf,
  type ITDataTableFetchParams,
  type ITDataTableResponse,
} from "@core/utils/table";
import type { AuditPort } from "@modules/audit";
import type { NotificationPort } from "@modules/notifications";
import { enqueueEmail, enqueueNotificationEmail } from "@core/services/email-queue";
import {
  welcomeEmail,
  userDeactivatedEmail,
  userReactivatedEmail,
} from "@core/services/email-templates";
import type {
  UserCreateInput,
  UserUpdateInput,
  DeactivateUserInput,
} from "../models/dto/user.dto";

const userSelect = {
  id: true,
  username: true,
  email: true,
  name: true,
  middleName: true,
  paternalSurname: true,
  maternalSurname: true,
  role: true,
  extraRoles: { select: { role: true } },
  active: true,
  jobTitle: true,
  employeeNumber: true,
  company: true,
  departmentId: true,
  department: { select: { id: true, name: true } },
  subareaId: true,
  subarea: { select: { id: true, name: true } },
  deactivatedAt: true,
  deactivatedById: true,
  deactivatedBy: { select: { id: true, name: true } },
  deactivationReason: true,
  createdAt: true,
} as const;

type UserRole = UserCreateInput["role"];

/** Puerto de auditoría (DIP). Si no se inyecta, los logs no se escriben. */
export type AuditLogger = AuditPort["createLog"];

export class UserService {
  constructor(
    private readonly db: PrismaClient = prismaClient,
    private readonly audit?: AuditLogger,
    private readonly notifications?: NotificationPort
  ) {}

  async list(role?: UserRole) {
    return this.db.user.findMany({
      where: role ? { role } : undefined,
      select: userSelect,
      orderBy: { name: "asc" },
    });
  }

  async getById(id: string) {
    return this.db.user.findUniqueOrThrow({
      where: { id },
      select: userSelect,
    });
  }

  async table(
    params: ITDataTableFetchParams,
    callerRole?: string,
    callerDepartmentId?: string | null
  ): Promise<ITDataTableResponse<any>> {
    const { filters } = params;
    // Seguridad: un no-ADMIN solo puede consultar EMPLEADOS, y el JEFE_DE_AREA
    // solo los de su departamento. Va en AND: los filtros solo acotan.
    const scope: Prisma.UserWhereInput[] = [];
    if (callerRole !== "ADMIN") scope.push({ role: "EMPLOYEE" });
    if (callerRole === "AREA_HEAD" && callerDepartmentId) scope.push({ departmentId: callerDepartmentId });

    // `name` solo guarda el primer nombre: la búsqueda por nombre cubre los 4 campos.
    const nameFilter = filterText(filters, "name");
    const where: Prisma.UserWhereInput = {
      AND: [
        ...scope,
        ...(nameFilter
          ? [
              {
                OR: [
                  { name: nameFilter },
                  { middleName: nameFilter },
                  { paternalSurname: nameFilter },
                  { maternalSurname: nameFilter },
                ],
              },
            ]
          : []),
      ],
      username: filterText(filters, "username"),
      employeeNumber: filterText(filters, "employeeNumber"),
      role: filterEnum(filters, "role", roleKeys()),
      departmentId: filterId(filters, "departmentId"),
      subareaId: filterId(filters, "subareaId"),
      // Las cuentas dadas de baja siguen en la lista: el filtro es explícito.
      active: filterBool(filters, "active"),
    };

    const orderBy = orderByOf(
      params.sort,
      {
        username: "username",
        name: "name",
        role: "role",
        employeeNumber: "employeeNumber",
        jobTitle: "jobTitle",
        departmentId: (direction) => ({ department: { name: direction } }),
        subareaId: (direction) => ({ subarea: { name: direction } }),
        createdAt: "createdAt",
      },
      // Por defecto, del más nuevo al más viejo.
      [{ createdAt: "desc" }, { id: "desc" }]
    );

    return paginatedQuery({
      model: this.db.user,
      where: where as Record<string, unknown>,
      orderBy: orderBy as unknown as never[],
      select: userSelect as never,
      page: params.page,
      limit: params.limit,
    });
  }

  /**
   * ¿El dato está libre? Consulta la base para que el formulario avise antes de guardar.
   * `exceptId` es la cuenta que se edita: su propio dato no cuenta como duplicado.
   */
  async availability(query: { field: "username" | "email" | "employeeNumber"; value: string; exceptId?: string }) {
    const where = { username: { username: query.value }, email: { email: query.value }, employeeNumber: { employeeNumber: query.value } }[query.field];
    const found = await this.db.user.findUnique({ where, select: { id: true } });
    return { available: !found || found.id === query.exceptId };
  }

  /** Sin actor (sincronización interna) se confía; con actor, exige `roles.manage` para tocar acceso. */
  private canManageAccess(actor?: JwtPayload) {
    return !actor || canAnyScope(actor, "roles.manage");
  }

  /** Primer username libre: base, base2, base3… (solo alta sin `roles.manage`). */
  private async freeUsername(base: string) {
    let candidate = base;
    for (let n = 2; await this.db.user.findUnique({ where: { username: candidate }, select: { id: true } }); n++) {
      candidate = `${base}${n}`;
    }
    return candidate;
  }

  async create(input: UserCreateInput, actorId?: string, actorUser?: JwtPayload) {
    let data = input;
    if (this.canManageAccess(actorUser)) {
      const exists = await this.db.user.findUnique({ where: { username: data.username } });
      if (exists) {
        throw new HttpError(409, "USERNAME_TAKEN");
      }
    } else {
      // Sin roles.manage: rol y roles extra forzados; el username se sufija si ya existe.
      data = { ...input, role: DEFAULT_ROLE_KEY, roles: [], username: await this.freeUsername(input.username) };
    }

    if (data.employeeNumber) {
      const empExists = await this.db.user.findUnique({
        where: { employeeNumber: data.employeeNumber },
      });
      if (empExists) {
        throw new HttpError(409, "EMPLOYEE_NUMBER_TAKEN");
      }
    }

    if (data.email) {
      const emailExists = await this.db.user.findUnique({
        where: { email: data.email },
      });
      if (emailExists) {
        throw new HttpError(409, "EMAIL_TAKEN");
      }
    }

    const role = data.role ?? DEFAULT_ROLE_KEY;
    if (!isRole(role)) {
      throw new HttpError(400, "INVALID_ROLE", { role });
    }
    const extraRoles = [...new Set(data.roles ?? [])].filter((r) => r !== role);
    for (const extra of extraRoles) {
      if (!isRole(extra)) {
        throw new HttpError(400, "INVALID_ROLE", { role: extra });
      }
    }

    const created = await this.db.$transaction(async (tx) => {
      const row = await tx.user.create({
        data: {
          username: data.username,
          email: data.email,
          password: await hashPassword(data.password),
          // Opcional: la sincronización de nómina marca la contraseña provisional.
          mustChangePassword: data.mustChangePassword ?? false,
          name: data.name,
          middleName: data.middleName,
          paternalSurname: data.paternalSurname,
          maternalSurname: data.maternalSurname,
          role,
          jobTitle: data.jobTitle,
          employeeNumber: data.employeeNumber,
          company: data.company,
          departmentId: data.departmentId,
          subareaId: data.subareaId,
        },
        select: {
          id: true,
          username: true,
          email: true,
          name: true,
          middleName: true,
          paternalSurname: true,
          maternalSurname: true,
          role: true,
          active: true,
          jobTitle: true,
          employeeNumber: true,
          company: true,
          departmentId: true,
          subareaId: true,
        },
      });
      if (extraRoles.length > 0) {
        await tx.userRole.createMany({
          data: extraRoles.map((extra) => ({ userId: row.id, role: extra })),
          skipDuplicates: true,
        });
      }
      return { ...row, extraRoles: extraRoles.map((extra) => ({ role: extra })) };
    });

    const actor = actorId ?? created.id;

    // Notificación in-app a admin/HR (fire-and-forget). No bloquea la respuesta.
    void this.notifications?.notifyUserCreated({
      userId: created.id,
      actorId: actor,
      userName: created.name,
      userEmail: created.email,
    }).catch(() => {
      /* el error ya se registra dentro de la implementación */
    });

    // Welcome email al empleado (fire-and-forget, vía cola desatendida). Solo si
    // hay email. El request no toca Resend/SMTP: solo INSERT en email_logs.
    const lng = await systemLanguage();
    if (created.email) {
      const { subject, html } = welcomeEmail({
        language: lng,
        to: created.email,
        name: created.name,
        username: created.username,
        tempPassword: data.password,
      });
      void enqueueEmail({
        to: created.email,
        subject,
        html,
        action: "user.create",
        entityType: "User",
        entityId: created.id,
      });
    }

    // Correo de registro a los NOTIFICATION_EMAILS del catálogo (sys_config).
    // Es una versión distinta a la del empleado: metadata completa de la alta.
    const actorInfo = await this.db.user.findUnique({
      where: { id: actor },
      select: { name: true },
    });
    const actorName = actorInfo?.name ?? t("labels.administrator", {}, lng);
    const departmentName = created.departmentId
      ? (await this.db.department.findUnique({
          where: { id: created.departmentId },
          select: { name: true },
        }))?.name ?? t("labels.unassigned", {}, lng)
      : t("labels.unassigned", {}, lng);
    const registrationDate = await formatDateTime(new Date(), lng);

    {
      const { subject, html } = welcomeEmail({
        language: lng,
        to: "",
        name: created.name,
        username: created.username,
        tempPassword: data.password,
        forAdmin: true,
        actorName,
        role: created.role,
        departmentName,
        email: created.email,
        registrationDate,
      });
      void enqueueNotificationEmail({
        subject,
        html,
        action: "user.create",
        entityType: "User",
        entityId: created.id,
      });
    }

    return created;
  }

  async update(id: string, data: UserUpdateInput, actorUser?: JwtPayload) {
    if (!this.canManageAccess(actorUser) && (data.role !== undefined || data.roles !== undefined)) {
      throw new HttpError(403, "ROLES_MANAGE_REQUIRED");
    }
    if (data.role !== undefined && !isRole(data.role)) {
      throw new HttpError(400, "INVALID_ROLE", { role: data.role });
    }
    if (data.roles !== undefined) {
      for (const extra of data.roles) {
        if (!isRole(extra)) {
          throw new HttpError(400, "INVALID_ROLE", { role: extra });
        }
      }
    }
    if (data.employeeNumber) {
      const dup = await this.db.user.findFirst({
        where: { employeeNumber: data.employeeNumber, NOT: { id } },
      });
      if (dup) {
        throw new HttpError(409, "EMPLOYEE_NUMBER_TAKEN");
      }
    }
    if (data.email) {
      const emailDup = await this.db.user.findFirst({
        where: { email: data.email, NOT: { id } },
      });
      if (emailDup) {
        throw new HttpError(409, "EMAIL_TAKEN");
      }
    }

    const { roles, ...rest } = data;
    return this.db.$transaction(async (tx) => {
      const row = await tx.user.update({
        where: { id },
        data: rest,
        select: {
          id: true,
          username: true,
          email: true,
          name: true,
          middleName: true,
          paternalSurname: true,
          maternalSurname: true,
          role: true,
          active: true,
          jobTitle: true,
          employeeNumber: true,
          company: true,
          departmentId: true,
          subareaId: true,
        },
      });

      if (roles !== undefined) {
        const primary = rest.role ?? row.role;
        const extras = [...new Set(roles)].filter((r) => r !== primary);
        await tx.userRole.deleteMany({ where: { userId: id } });
        if (extras.length > 0) {
          await tx.userRole.createMany({
            data: extras.map((extra) => ({ userId: id, role: extra })),
            skipDuplicates: true,
          });
        }
      }

      const extraRoles = await tx.userRole.findMany({
        where: { userId: id },
        select: { role: true },
      });
      return { ...row, extraRoles };
    });
  }

  async changePassword(id: string, newPassword: string) {
    // La contraseña que pone un administrador es provisional: la persona debe
    // cambiarla al entrar (mismo candado que la carga del cruce).
    return this.db.user.update({
      where: { id },
      data: { password: await hashPassword(newPassword), mustChangePassword: true },
      select: { id: true },
    });
  }

  async remove(id: string, actorId?: string, force = false) {
    const user = await this.db.user.findUnique({ where: { id } });
    if (!user) throw new HttpError(404, "USER_NOT_FOUND");

    // Eliminación forzada (solo ADMIN, gateado en la ruta): borra aunque el
    // usuario tenga historial ligado. Las FKs requeridas (no admiten null) se
    // reasignan al administrador que ejecuta la acción; las opcionales se
    // limpian. Salta el paso intermedio de baja lógica.
    if (force) {
      if (!actorId) {
        throw new HttpError(400, "ACTING_ADMIN_UNKNOWN");
      }
      if (actorId === id) {
        throw new HttpError(400, "CANNOT_DELETE_SELF");
      }
      const actor = await this.db.user.findUnique({ where: { id: actorId } });
      if (!actor) throw new HttpError(400, "ADMIN_NOT_FOUND");

      await this.db.$transaction([
        // FKs requeridas (no nulas): se reasignan al admin que ejecuta el borrado.
        this.db.ticket.updateMany({ where: { createdById: id }, data: { createdById: actorId } }),
        this.db.ticketComment.updateMany({ where: { authorId: id }, data: { authorId: actorId } }),
        this.db.movement.updateMany({ where: { createdById: id }, data: { createdById: actorId } }),
        this.db.movement.updateMany({ where: { custodianId: id }, data: { custodianId: actorId } }),
        this.db.loan.updateMany({ where: { custodianId: id }, data: { custodianId: actorId } }),
        // FKs opcionales: se limpian.
        this.db.ticket.updateMany({ where: { assignedToId: id }, data: { assignedToId: null } }),
        this.db.ticketHistory.updateMany({ where: { authorId: id }, data: { authorId: null } }),
        this.db.materialOutput.updateMany({ where: { registeredById: id }, data: { registeredById: null } }),
      ]);

      const data = await this.db.user.delete({
        where: { id },
        select: { id: true, username: true, name: true, role: true, active: true },
      });
      return { soft: false, forced: true, data };
    }

    // Primera eliminación: soft (active=false), igual que departamentos.
    if (user.active) {
      const data = await this.db.user.update({
        where: { id },
        data: { active: false },
        select: { id: true, username: true, name: true, role: true, active: true },
      });
      return { soft: true, data };
    }

    // Segunda eliminación (usuario ya inactivo): física, solo si no tiene
    // historial ligado (tickets, cartas, comentarios, movimientos, etc.) que
    // rompería la integridad referencial.
    const [
      createdTickets,
      assignedTickets,
      ticketComments,
      ticketHistory,
      createdMovements,
      custodiedLoans,
      materialOutputs,
    ] = await this.db.$transaction([
      this.db.ticket.count({ where: { createdById: id } }),
      this.db.ticket.count({ where: { assignedToId: id } }),
      this.db.ticketComment.count({ where: { authorId: id } }),
      this.db.ticketHistory.count({ where: { authorId: id } }),
      this.db.movement.count({ where: { createdById: id } }),
      this.db.loan.count({ where: { custodianId: id } }),
      this.db.materialOutput.count({ where: { registeredById: id } }),
    ]);

    const counts = {
      createdTickets,
      assignedTickets,
      ticketComments,
      ticketHistory,
      createdMovements,
      custodiedLoans,
      materialOutputs,
    };
    const blockers = (Object.keys(counts) as (keyof typeof counts)[])
      .filter((key) => counts[key] > 0)
      .map((key) => t(`userDeleteBlockers.${key}`, { count: counts[key] }));

    if (blockers.length > 0) {
      throw new HttpError(400, "USER_HAS_HISTORY", { blockers: blockers.join(", ") });
    }

    const data = await this.db.user.delete({
      where: { id },
      select: { id: true, username: true, name: true, role: true, active: true },
    });
    return { soft: false, data };
  }

  /**
   * Variante de `deactivate` que corre DENTRO de una transacción ya abierta.
   * La usan las bajas de la sincronización de nómina, que dan de baja a varias
   * personas y crean usuarios en la misma transacción (todo o nada). Conserva
   * las mismas validaciones y la misma bitácora `USER_DEACTIVATED`; las
   * notificaciones/correos se quedan en `deactivate` (una baja masiva no debe
   * disparar un aviso por persona).
   */
  async deactivateInTx(
    tx: Prisma.TransactionClient,
    id: string,
    actorId: string,
    input: DeactivateUserInput
  ) {
    if (actorId === id) {
      throw new HttpError(400, "CANNOT_DEACTIVATE_SELF");
    }

    const user = await tx.user.findUnique({
      where: { id },
      select: { id: true, username: true, name: true, role: true, active: true, email: true, deactivatedAt: true },
    });
    if (!user) throw new HttpError(404, "USER_NOT_FOUND");
    if (!user.active) {
      throw new HttpError(409, "USER_ALREADY_DEACTIVATED");
    }

    // El motivo, si viene, debe existir y estar activo en el catálogo.
    const categoryId = input.categoryId ?? null;
    if (categoryId) {
      const category = await tx.removalCategory.findFirst({
        where: { id: categoryId, active: true },
        select: { id: true },
      });
      if (!category) throw new HttpError(400, "REMOVAL_CATEGORY_INVALID");
    }

    const previousState = { active: true };

    const updated = await tx.user.update({
      where: { id },
      data: {
        active: false,
        deactivatedAt: new Date(),
        deactivatedById: actorId,
        deactivationReason: input.reason,
        deactivationCategoryId: categoryId,
      },
      select: userSelect,
    });

    const actor = await tx.user.findUnique({
      where: { id: actorId },
      select: { id: true, name: true },
    });

    if (this.audit) {
      await this.audit(
        {
          action: "USER_DEACTIVATED",
          entityType: "User",
          entityId: id,
          userId: actorId,
          previousState,
          newState: {
            active: false,
            deactivatedAt: updated.deactivatedAt,
            deactivatedById: actorId,
            deactivationReason: input.reason,
            deactivationCategoryId: categoryId,
          },
          metadata: { reason: input.reason, notifyUser: input.notifyUser },
        },
        tx
      );
    }

    return { updated, user, actor };
  }

  /**
   * Da de baja a un usuario (soft deactivate). Mantiene `active=false` y
   * registra quién/cuándo/por qué. Envuelto en `$transaction` para que el
   * log de auditoría quede atado al cambio de estado.
   *
   * Rechaza darse de baja a sí mismo (HTTP 400) y dobles bajas (HTTP 409).
   */
  async deactivate(id: string, actorId: string, input: DeactivateUserInput) {
    const result = await this.db.$transaction((tx) =>
      this.deactivateInTx(tx, id, actorId, input)
    );

    // Notificación in-app a admin/HR (fire-and-forget).
    const lng = await systemLanguage();
    const retirementDate = await formatDateTime(
      result.updated.deactivatedAt ? new Date(result.updated.deactivatedAt) : new Date(),
      lng
    );
    const actorName = result.actor?.name ?? t("labels.administrator", {}, lng);

    void this.notifications?.notifyUserDeactivated({
      userId: result.user.id,
      actorId,
      userName: result.user.name,
      reason: input.reason,
      date: retirementDate,
    }).catch(() => {
      /* el error ya se registra dentro de la implementación */
    });

    // Notificación al usuario dado de baja (fire-and-forget, vía cola). El correo
    // del afectado respeta el checkbox `notifyUser` de la UI.
    if (input.notifyUser && result.user.email) {
      const { subject, html } = userDeactivatedEmail({
        language: lng,
        to: result.user.email,
        name: result.user.name,
        reason: input.reason,
        date: retirementDate,
        byName: actorName,
      });
      void enqueueEmail({
        to: result.user.email,
        subject,
        html,
        action: "user.deactivate",
        entityType: "User",
        entityId: result.user.id,
      });
    }

    // Correo de registro a los NOTIFICATION_EMAILS del catálogo (sys_config).
    // Se envía SIEMPRE, sin importar `notifyUser`: es la constancia del evento.
    {
      const { subject, html } = userDeactivatedEmail({
        language: lng,
        to: "",
        name: result.user.name,
        reason: input.reason,
        date: retirementDate,
        byName: actorName,
        forAdmin: true,
        role: result.user.role,
      });
      void enqueueNotificationEmail({
        subject,
        html,
        action: "user.deactivate",
        entityType: "User",
        entityId: result.user.id,
      });
    }

    return result.updated;
  }

  /**
   * Reactiva un usuario previamente dado de baja. Limpia los campos de
   * desactivación y registra el cambio en auditoría.
   */
  async reactivate(id: string, actorId: string) {
    if (actorId === id) {
      throw new HttpError(400, "CANNOT_REACTIVATE_SELF");
    }

    const result = await this.db.$transaction(async (tx) => {
      const user = await tx.user.findUnique({
        where: { id },
        select: { id: true, username: true, name: true, role: true, active: true, deactivatedAt: true, deactivationReason: true },
      });
      if (!user) throw new HttpError(404, "USER_NOT_FOUND");
      if (user.active) {
        throw new HttpError(409, "USER_ALREADY_ACTIVE");
      }

      const previousState = {
        active: false,
        deactivatedAt: user.deactivatedAt,
        deactivationReason: user.deactivationReason,
      };

      const updated = await tx.user.update({
        where: { id },
        data: {
          active: true,
          deactivatedAt: null,
          deactivatedById: null,
          deactivationReason: null,
        },
        select: userSelect,
      });

      if (this.audit) {
        await this.audit(
          {
            action: "USER_REACTIVATED",
            entityType: "User",
            entityId: id,
            userId: actorId,
            previousState,
            newState: { active: true },
          },
          tx
        );
      }

      return updated;
    });

    const actor = await this.db.user.findUnique({
      where: { id: actorId },
      select: { name: true },
    });
    const lng = await systemLanguage();
    const actorName = actor?.name ?? t("labels.administrator", {}, lng);
    const date = await formatDateTime(new Date(), lng);

    // Notificación al empleado reactivado (fire-and-forget, vía cola). Solo si
    // tiene correo propio.
    if (result.email) {
      const { subject, html } = userReactivatedEmail({
        language: lng,
        to: result.email,
        name: result.name,
        date,
        byName: actorName,
      });
      void enqueueEmail({
        to: result.email,
        subject,
        html,
        action: "user.reactivate",
        entityType: "User",
        entityId: result.id,
      });
    }

    // Correo de registro a los NOTIFICATION_EMAILS del catálogo (sys_config).
    {
      const { subject, html } = userReactivatedEmail({
        language: lng,
        to: "",
        name: result.name,
        date,
        byName: actorName,
        forAdmin: true,
        role: result.role,
      });
      void enqueueNotificationEmail({
        subject,
        html,
        action: "user.reactivate",
        entityType: "User",
        entityId: result.id,
      });
    }

    return result;
  }
}