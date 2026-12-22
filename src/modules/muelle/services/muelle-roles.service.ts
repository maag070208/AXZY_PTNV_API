import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleActor, MuellePermissions } from "../models/entity/muelle.entity";
import {
  canCancelOrder,
  canCreateOrder,
  canFulfillOrder,
  isAreaApprover,
} from "./muelle-flow";

type OrderForRules = {
  requesterId: string;
  departmentId: string;
  status: string;
};

/**
 * El administrador del sistema siempre administra Muelle: así, recién
 * instalado (sin banderas de Muelle en la base), alguien puede asignar roles.
 */
export const isMuelleAdmin = (systemRole: string, flag: boolean | undefined): boolean =>
  systemRole === "ADMIN" || Boolean(flag);

/** Banderas de Muelle de una persona y las reglas que se derivan de ellas. */
export class MuelleRolesService {
  constructor(private readonly db: PrismaClient) {}

  async actor(userId: string): Promise<MuelleActor> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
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
    });
    if (!user || !user.active) throw new HttpError(401, "INVALID_SESSION");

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
    };
  }

  permissionsOf(actor: MuelleActor): MuellePermissions {
    const approver = isAreaApprover(actor) && Boolean(actor.departmentId);
    return {
      canRequest: Boolean(actor.departmentId),
      canCreateOrder: canCreateOrder(actor),
      canRequestQuotation: canCreateOrder(actor),
      canAttendQuotation: actor.isPurchasing,
      canPublishArea: actor.isAdmin || approver,
      canPublishAll: actor.isAdmin,
      canSignHead: approver,
      canSignPurchasing: actor.isPurchasing,
      canManage: actor.isAdmin,
    };
  }

  /** ¿Puede publicar (aviso o manual) para este alcance? null = todo el hotel. */
  canPublishIn(actor: MuelleActor, departmentId: string | null): boolean {
    if (actor.isAdmin) return true;
    if (!departmentId) return false;
    return isAreaApprover(actor) && actor.departmentId === departmentId;
  }

  /** Manual público (todo el personal), de su área, o de todo el hotel; el admin ve todos. */
  canViewManual(actor: MuelleActor, departmentId: string | null, isPublic: boolean): boolean {
    return (
      isPublic || actor.isAdmin || departmentId === null || departmentId === actor.departmentId
    );
  }

  canViewOrder(actor: MuelleActor, order: OrderForRules): boolean {
    if (actor.isAdmin || actor.isPurchasing || actor.isDirection) return true;
    if (order.requesterId === actor.id) return true;
    return isAreaApprover(actor) && actor.departmentId === order.departmentId;
  }

  /** Solicitud de cotización: la ve quien la pidió, su área (jefe/gerente), Compras y admin. */
  canViewQuotation(actor: MuelleActor, quotation: OrderForRules): boolean {
    return this.canViewOrder(actor, quotation);
  }

  canFulfill(actor: MuelleActor, order: OrderForRules): boolean {
    return canFulfillOrder(actor, order);
  }

  canCancel(actor: MuelleActor, order: OrderForRules): boolean {
    return canCancelOrder(actor, order);
  }

  /** A quién le toca la siguiente firma (para avisarle). */
  async signersFor(status: string, departmentId: string): Promise<string[]> {
    if (status === "pending_head") return this.headsOf(departmentId);
    if (status === "pending_purchasing" || status === "pending_direction") return this.peopleWith("isPurchasing");
    return [];
  }

  /** Jefes y gerentes del área: los que firman el paso 1 y reciben sus solicitudes. */
  headsOf(departmentId: string): Promise<string[]> {
    return this.db.muellePersonRole
      .findMany({
        where: {
          OR: [{ isHead: true }, { isManager: true }],
          user: { active: true, departmentId },
        },
        select: { userId: true },
      })
      .then((rows) => rows.map((r) => r.userId));
  }

  /** Quiénes firmarían una requisición nueva de esta área, por nombre. */
  async routeFor(departmentId: string): Promise<{ head: string[]; purchasing: string[] }> {
    const nameOf = { select: { user: { select: { name: true } } }, orderBy: { user: { name: "asc" } } } as const;
    const [head, purchasing] = await Promise.all([
      this.db.muellePersonRole.findMany({
        where: { OR: [{ isHead: true }, { isManager: true }], user: { active: true, departmentId } },
        ...nameOf,
      }),
      this.db.muellePersonRole.findMany({ where: { isPurchasing: true, user: { active: true } }, ...nameOf }),
    ]);
    return { head: head.map((r) => r.user.name), purchasing: purchasing.map((r) => r.user.name) };
  }

  /** Personas activas: de un área, o de todo el hotel si `departmentId` es null (v3). */
  async activeUserIds(departmentId: string | null): Promise<string[]> {
    const rows = await this.db.user.findMany({
      where: { active: true, ...(departmentId ? { departmentId } : {}) },
      select: { id: true },
      take: 2000,
    });
    return rows.map((r) => r.id);
  }

  async peopleWith(flag: "isPurchasing" | "isDirection" | "isAdmin" | "isFeedbackReviewer"): Promise<string[]> {
    const rows = await this.db.muellePersonRole.findMany({
      where: { [flag]: true, user: { active: true } },
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }
}
