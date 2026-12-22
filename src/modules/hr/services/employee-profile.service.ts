import type { Prisma, PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import { localDateKey, resolveTimezone } from "@core/utils/timezone";
import { toUtcDate } from "@modules/schedules/services/workday-rules";
import { activeStaffWhere, personnelWhere, staffRoleKeys, roleKeys } from "@core/permissions";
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
import { personalProfileInclude } from "../models/entity/hr.entity";
import type {
  EmployeeDiscountsSetInput,
  EmployeeAssignmentInput,
  PersonalProfileUpdateInput,
} from "../models/dto/hr.dto";

/**
 * Roles que forman el roster de "Personal" (RH). ADMIN y RH son cuentas de
 * operación/administración, no expedientes de personal; el roster sale de los
 * roles marcados `staff` en `/roles`.
 */

const toDateOrNull = (value: string | null | undefined): Date | null | undefined => {
  if (value === undefined) return undefined;
  return value ? new Date(value) : null;
};

export class EmployeeProfileService {
  constructor(private readonly db: PrismaClient = prismaClient) {}

  async stats() {
    const byRole = await this.db.user.groupBy({
      by: ["role"],
      _count: { _all: true },
      where: personnelWhere(),
    });

    const byRoleCount: Record<string, number> = {};
    for (const key of staffRoleKeys()) byRoleCount[key] = 0;
    for (const row of byRole) byRoleCount[row.role] = row._count._all;

    const total = byRole.reduce((acc, row) => acc + row._count._all, 0);
    const [active, external] = await Promise.all([
      this.db.user.count({ where: activeStaffWhere() }),
      this.db.user.count({ where: { AND: [personnelWhere(), { active: true, payrollType: "EXTERNAL" }] } }),
    ]);

    return { total, active, inactive: total - active - external, external, roles: byRoleCount };
  }

  async table(params: ITDataTableFetchParams): Promise<ITDataTableResponse<any>> {
    const { filters } = params;
    // `name` solo guarda el primer nombre: la búsqueda por nombre cubre los 4 campos.
    const nameFilter = filterText(filters, "name");
    const external = filterBool(filters, "external");
    const where: Prisma.UserWhereInput = {
      // Personal = rol de personal o número de empleado (ADMIN/RH empleados incluidos).
      AND: [personnelWhere()],
      role: filterEnum(filters, "role", roleKeys()),
      ...(nameFilter
        ? {
            OR: [
              { name: nameFilter },
              { middleName: nameFilter },
              { paternalSurname: nameFilter },
              { maternalSurname: nameFilter },
            ],
          }
        : {}),
      employeeNumber: filterText(filters, "employeeNumber"),
      jobTitle: filterText(filters, "jobTitle"),
      departmentId: filterId(filters, "departmentId"),
      subareaId: filterId(filters, "subareaId"),
      // La app KMP manda "true"/"false" como texto: `filterBool` acepta ambos.
      active: filterBool(filters, "active"),
      ...(external !== undefined && { payrollType: external ? "EXTERNAL" : { not: "EXTERNAL" } }),
    };

    const orderBy = orderByOf(
      params.sort,
      {
        name: "name",
        employeeNumber: "employeeNumber",
        role: "role",
        active: "active",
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
      include: personalProfileInclude as never,
      page: params.page,
      limit: params.limit,
    });
  }

  /**
   * Actividad de la persona en el sistema (solo lectura): tickets y tareas, y
   * —solo si `includeInventory`— el equipo prestado (cartas responsivas) y su
   * kardex. El inventario de equipo es de quien tiene `loans.view`; RH no lo ve.
   */
  async overview(id: string, includeInventory: boolean) {
    const exists = await this.db.user.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new HttpError(404, "EMPLOYEE_PROFILE_NOT_FOUND");
    const [inventory, tickets, tasks] = await Promise.all([
      includeInventory ? this.inventoryOverview(id) : null,
      this.db.ticket.findMany({
        where: { OR: [{ createdById: id }, { assignedToId: id }] },
        orderBy: { createdAt: "desc" },
        take: 100,
        select: { id: true, title: true, status: true, priority: true, createdAt: true, createdById: true, assignedToId: true },
      }),
      this.db.ticketAssignment.findMany({
        where: { userId: id },
        orderBy: { createdAt: "desc" },
        select: { id: true, title: true, status: true, dueDate: true, ticketId: true, ticket: { select: { title: true } } },
      }),
    ]);
    return {
      summary: {
        openTickets: tickets.filter((t) => t.status !== "CLOSED").length,
        pendingTasks: tasks.filter((t) => t.status !== "COMPLETED").length,
      },
      inventory,
      tickets: tickets.map((t) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, createdAt: t.createdAt, relation: t.assignedToId === id ? "ASSIGNED" : "CREATED" })),
      tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, dueDate: t.dueDate, ticketId: t.ticketId, ticketTitle: t.ticket.title })),
    };
  }

  /** Equipo prestado a la persona como custodio: resumen, préstamos y kardex. */
  private async inventoryOverview(id: string) {
    const deviceSelect = { select: { name: true, brand: true, model: true } };
    const [loans, returns] = await Promise.all([
      this.db.loan.findMany({
        where: { custodianId: id },
        orderBy: { date: "desc" },
        include: { items: { include: { device: deviceSelect } } },
      }),
      this.db.loanReturn.findMany({
        where: { custodianId: id },
        orderBy: { date: "desc" },
        include: { loan: { select: { number: true } }, items: { include: { device: deviceSelect } } },
      }),
    ]);
    const label = (d: { name: string; brand: string; model: string }) => [d.name, d.brand, d.model].filter(Boolean).join(" ");
    const openLoans = loans.filter((l) => l.status === "ACTIVE" || l.status === "PARTIAL");
    const borrowedUnits = openLoans.reduce((sum, l) => sum + l.items.reduce((s, i) => s + (i.quantity - i.returnedQuantity), 0), 0);
    const kardex = [
      ...loans.map((l) => ({ type: "LOAN" as const, date: l.date, number: l.number, items: l.items.map((i) => ({ device: label(i.device), quantity: i.quantity })) })),
      ...returns.map((r) => ({ type: "RETURN" as const, date: r.date, number: r.number, loanNumber: r.loan.number, items: r.items.map((i) => ({ device: label(i.device), quantity: i.quantity, condition: i.condition })) })),
    ].sort((a, b) => b.date.getTime() - a.date.getTime());
    return {
      summary: { activeLoans: openLoans.length, borrowedUnits },
      loans: loans.map((l) => ({
        id: l.id, number: l.number, date: l.date, status: l.status,
        items: l.items.map((i) => ({ device: label(i.device), quantity: i.quantity, returned: i.returnedQuantity })),
      })),
      kardex,
    };
  }

  async getById(id: string) {
    const profile = await this.db.user.findUnique({
      where: { id },
      include: personalProfileInclude,
    });
    if (!profile) throw new HttpError(404, "EMPLOYEE_PROFILE_NOT_FOUND");
    return { ...profile, currentSchedule: await this.currentScheduleOf(id) };
  }

  /**
   * Horario base vigente hoy (día local), con la misma regla que `scheduleOn`:
   * con vigencias encimadas gana la más antigua. El rol semanal de hoy no entra aquí.
   */
  private async currentScheduleOf(userId: string) {
    const today = toUtcDate(localDateKey(new Date(), resolveTimezone()));
    const assignment = await this.db.scheduleAssignment.findFirst({
      where: {
        userId,
        validFrom: { lte: today },
        OR: [{ validTo: null }, { validTo: { gte: today } }],
      },
      orderBy: { validFrom: "asc" },
      select: {
        validFrom: true,
        schedule: {
          select: {
            id: true,
            name: true,
            days: {
              orderBy: { weekday: "asc" },
              select: { weekday: true, restDay: true, startTime: true, endTime: true, splitStartTime: true, splitEndTime: true },
            },
          },
        },
      },
    });
    if (!assignment) return null;
    return {
      id: assignment.schedule.id,
      name: assignment.schedule.name,
      validFrom: assignment.validFrom.toISOString().slice(0, 10),
      days: assignment.schedule.days,
    };
  }

  /** Departamento activo (o nulo) y, si viene, subárea activa que pertenezca a ese departamento. */
  private async assertDepartmentAndSubarea(
    departmentId: string | null,
    subareaId: string | null
  ): Promise<void> {
    if (departmentId) {
      const department = await this.db.department.findUnique({ where: { id: departmentId } });
      if (!department || !department.active) throw new HttpError(404, "INVALID_DEPARTMENT");
    }
    if (!subareaId) return;
    const subarea = await this.db.subarea.findUnique({ where: { id: subareaId } });
    if (!subarea || !subarea.active || subarea.departmentId !== departmentId) {
      throw new HttpError(400, "INVALID_SUBAREA");
    }
  }

  /**
   * Asigna departamento y subárea a varios empleados a la vez (RH). Valida una vez
   * y escribe en una sola sentencia; si algún id no existe, no escribe nada.
   */
  async assignDepartments(input: EmployeeAssignmentInput) {
    const userIds = [...new Set(input.userIds)];
    const departmentId = input.departmentId || null;
    const subareaId = input.subareaId || null;
    await this.assertDepartmentAndSubarea(departmentId, subareaId);

    const found = await this.db.user.count({ where: { id: { in: userIds } } });
    if (found !== userIds.length) throw new HttpError(404, "EMPLOYEE_PROFILE_NOT_FOUND");

    const result = await this.db.user.updateMany({
      where: { id: { in: userIds } },
      data: { departmentId, subareaId, contactUpdatedAt: new Date() },
    });
    return { updated: result.count };
  }

  async updateProfile(id: string, data: PersonalProfileUpdateInput) {
    const current = await this.getById(id);

    // Departamento y subárea van juntos: la subárea debe pertenecer al departamento
    // final. Cambiar de departamento sin mandar subárea la limpia. "" cuenta como null.
    const departmentId =
      data.departmentId !== undefined ? data.departmentId || null : current.departmentId;
    const departmentChanged = departmentId !== current.departmentId;
    const subareaId =
      data.subareaId !== undefined
        ? data.subareaId || null
        : departmentChanged
          ? null
          : current.subareaId;
    await this.assertDepartmentAndSubarea(departmentId, subareaId);

    if (data.genderId) {
      const gender = await this.db.gender.findUnique({ where: { id: data.genderId } });
      if (!gender) throw new HttpError(404, "INVALID_GENDER");
    }
    if (data.bloodTypeId) {
      const bloodType = await this.db.bloodType.findUnique({ where: { id: data.bloodTypeId } });
      if (!bloodType) throw new HttpError(404, "INVALID_BLOOD_TYPE");
    }

    // El directorio de Muelle muestra estos datos y cuándo cambiaron.
    const directoryFields = ["name", "middleName", "paternalSurname", "maternalSurname", "jobTitle", "workPhone"] as const;
    const directoryChanged =
      departmentChanged ||
      directoryFields.some((field) => data[field] !== undefined && (data[field] || null) !== (current[field] || null));

    await this.db.user.update({
      where: { id },
      data: {
        ...(directoryChanged ? { contactUpdatedAt: new Date() } : {}),
        // `name` solo se pisa si viene: el expediente es su dueño, pero un
        // guardado parcial (descuentos, foto) no debe borrarlo.
        ...(data.name !== undefined ? { name: data.name.trim() } : {}),
        middleName: data.middleName,
        paternalSurname: data.paternalSurname,
        maternalSurname: data.maternalSurname,
        email: data.email,
        employeeNumber: data.employeeNumber,
        jobTitle: data.jobTitle,
        departmentId,
        subareaId,
        ...(data.payrollType !== undefined ? { payrollType: data.payrollType } : {}),
        genderId: data.genderId,
        bloodTypeId: data.bloodTypeId,
        medicalConditions: data.medicalConditions,
        allergies: data.allergies,
        birthDate: toDateOrNull(data.birthDate),
        hireDate: toDateOrNull(data.hireDate),
        rfc: data.rfc,
        curp: data.curp,
        nss: data.nss,
        streetAddress: data.streetAddress,
        neighborhood: data.neighborhood,
        postalCode: data.postalCode,
        city: data.city,
        addressState: data.addressState,
        country: data.country,
        personalPhone: data.personalPhone,
        workPhone: data.workPhone,
        emergencyContactName: data.emergencyContactName,
        emergencyContactPhone: data.emergencyContactPhone,
        emergencyContactRelationship: data.emergencyContactRelationship,
      },
    });

    return this.getById(id);
  }

  async setDiscounts(id: string, input: EmployeeDiscountsSetInput) {
    await this.getById(id);

    await this.db.$transaction([
      this.db.employeeDiscount.deleteMany({ where: { userId: id } }),
      ...input.discounts.map((d) =>
        this.db.employeeDiscount.create({
          data: { userId: id, type: d.type, note: d.note },
        })
      ),
    ]);

    return this.getById(id);
  }
}
