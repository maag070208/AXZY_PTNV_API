import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type {
  MuelleDepartmentBudgetInput,
  MuellePersonRolesInput,
} from "../models/dto/muelle.dto";
import type { MuelleDepartmentRow, MuellePersonRow } from "../models/entity/muelle.entity";
import { decimalToNumber } from "./muelle.utils";
import { isMuelleAdmin } from "./muelle-roles.service";

export class MuelleAdminService {
  constructor(private readonly db: PrismaClient) {}

  async people(): Promise<MuellePersonRow[]> {
    const users = await this.db.user.findMany({
      select: {
        id: true,
        username: true,
        name: true,
        active: true,
        role: true,
        departmentId: true,
        department: { select: { name: true } },
        muelleRoles: {
          select: { isHead: true, isManager: true, isPurchasing: true, isDirection: true, isAdmin: true, isFeedbackReviewer: true },
          take: 1,
        },
      },
      orderBy: [{ active: "desc" }, { name: "asc" }],
      take: 500,
    });

    return users.map((user) => {
      const flags = user.muelleRoles[0];
      return {
        id: user.id,
        username: user.username,
        name: user.name,
        active: user.active,
        departmentId: user.departmentId,
        departmentName: user.department?.name ?? null,
        isHead: flags?.isHead ?? false,
        isManager: flags?.isManager ?? false,
        isPurchasing: flags?.isPurchasing ?? false,
        isDirection: flags?.isDirection ?? false,
        isFeedbackReviewer: flags?.isFeedbackReviewer ?? false,
        isAdmin: isMuelleAdmin(user.role, flags?.isAdmin),
        isSystemAdmin: user.role === "ADMIN",
      };
    });
  }

  async setRoles(userId: string, input: MuellePersonRolesInput): Promise<MuellePersonRow> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { id: true, username: true, name: true, active: true, role: true },
    });
    if (!user) throw new HttpError(404, "MUELLE_PERSON_NOT_FOUND");

    const roles = await this.db.muellePersonRole.upsert({
      where: { userId },
      update: {
        ...(input.isHead !== undefined ? { isHead: input.isHead } : {}),
        ...(input.isManager !== undefined ? { isManager: input.isManager } : {}),
        ...(input.isPurchasing !== undefined ? { isPurchasing: input.isPurchasing } : {}),
        ...(input.isDirection !== undefined ? { isDirection: input.isDirection } : {}),
        ...(input.isAdmin !== undefined ? { isAdmin: input.isAdmin } : {}),
        ...(input.isFeedbackReviewer !== undefined ? { isFeedbackReviewer: input.isFeedbackReviewer } : {}),
      },
      create: {
        userId,
        isHead: input.isHead ?? false,
        isManager: input.isManager ?? false,
        isPurchasing: input.isPurchasing ?? false,
        isDirection: input.isDirection ?? false,
        isAdmin: input.isAdmin ?? false,
        isFeedbackReviewer: input.isFeedbackReviewer ?? false,
      },
      select: { isHead: true, isManager: true, isPurchasing: true, isDirection: true, isAdmin: true, isFeedbackReviewer: true },
    });

    // Datos del departamento para devolver la fila completa.
    const withDepartment = await this.db.user.findUnique({
      where: { id: userId },
      select: { departmentId: true, department: { select: { name: true } } },
    });

    return {
      id: user.id,
      username: user.username,
      name: user.name,
      active: user.active,
      departmentId: withDepartment?.departmentId ?? null,
      departmentName: withDepartment?.department?.name ?? null,
      isHead: roles.isHead,
      isManager: roles.isManager,
      isPurchasing: roles.isPurchasing,
      isDirection: roles.isDirection,
      isFeedbackReviewer: roles.isFeedbackReviewer,
      isAdmin: isMuelleAdmin(user.role, roles.isAdmin),
      isSystemAdmin: user.role === "ADMIN",
    };
  }

  /** Centro de costos y presupuesto de un área (salen en la orden y en el PDF). */
  async budgetOf(
    departmentId: string | null
  ): Promise<{ costCenter: string | null; budget: number | null }> {
    if (!departmentId) return { costCenter: null, budget: null };
    const row = await this.db.muelleDepartmentBudget.findUnique({
      where: { departmentId },
      select: { costCenter: true, budget: true },
    });
    return { costCenter: row?.costCenter ?? null, budget: decimalToNumber(row?.budget) };
  }

  async departments(): Promise<MuelleDepartmentRow[]> {
    const rows = await this.db.department.findMany({
      select: {
        id: true,
        name: true,
        active: true,
        muelleBudget: { select: { costCenter: true, budget: true } },
      },
      orderBy: { name: "asc" },
    });

    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      active: row.active,
      costCenter: row.muelleBudget?.costCenter ?? null,
      budget: decimalToNumber(row.muelleBudget?.budget),
    }));
  }

  async setBudget(
    departmentId: string,
    input: MuelleDepartmentBudgetInput
  ): Promise<MuelleDepartmentRow> {
    const department = await this.db.department.findUnique({
      where: { id: departmentId },
      select: { id: true, name: true, active: true },
    });
    if (!department) throw new HttpError(404, "DEPARTMENT_NOT_FOUND");

    const costCenter = input.costCenter?.trim() || null;
    const budget = input.budget === null || input.budget === undefined ? null : input.budget;

    await this.db.muelleDepartmentBudget.upsert({
      where: { departmentId },
      update: { costCenter, budget },
      create: { departmentId, costCenter, budget },
    });

    return {
      id: department.id,
      name: department.name,
      active: department.active,
      costCenter,
      budget,
    };
  }
}
