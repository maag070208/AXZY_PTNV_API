import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleActor, MuellePermissions } from "../models/entity/muelle.entity";
import { canCancelOrder, canFulfillOrder, signStepFor } from "./muelle-flow";

type OrderForRules = {
  requesterId: string;
  departmentId: string;
  status: string;
};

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
        departmentId: true,
        department: { select: { name: true } },
        muelleRoles: {
          select: { isHead: true, isPurchasing: true, isDirection: true, isAdmin: true },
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
      isPurchasing: flags?.isPurchasing ?? false,
      isDirection: flags?.isDirection ?? false,
      isAdmin: flags?.isAdmin ?? false,
    };
  }

  permissionsOf(actor: MuelleActor): MuellePermissions {
    return {
      canRequest: Boolean(actor.departmentId),
      canPublishArea: actor.isAdmin || (actor.isHead && Boolean(actor.departmentId)),
      canPublishAll: actor.isAdmin,
      canSignHead: actor.isHead && Boolean(actor.departmentId),
      canSignPurchasing: actor.isPurchasing,
      canSignDirection: actor.isDirection,
      canManage: actor.isAdmin,
    };
  }

  /** ¿Puede publicar (aviso o manual) para este alcance? null = todo el hotel. */
  canPublishIn(actor: MuelleActor, departmentId: string | null): boolean {
    if (actor.isAdmin) return true;
    if (!departmentId) return false;
    return actor.isHead && actor.departmentId === departmentId;
  }

  canViewAnnouncement(actor: MuelleActor, departmentId: string | null): boolean {
    return actor.isAdmin || departmentId === null || departmentId === actor.departmentId;
  }

  canViewManual(actor: MuelleActor, departmentId: string | null): boolean {
    return this.canViewAnnouncement(actor, departmentId);
  }

  canViewOrder(actor: MuelleActor, order: OrderForRules): boolean {
    if (actor.isAdmin || actor.isPurchasing || actor.isDirection) return true;
    if (order.requesterId === actor.id) return true;
    return actor.isHead && actor.departmentId === order.departmentId;
  }

  /** Paso que esta persona debe firmar en el estado actual; null si no le toca. */
  signStepOf(
    actor: MuelleActor,
    order: { status: string; departmentId: string }
  ): "head" | "purchasing" | "direction" | null {
    return signStepFor(actor, order);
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
    if (status === "pending_purchasing") return this.peopleWith("isPurchasing");
    if (status === "pending_direction") return this.peopleWith("isDirection");
    return [];
  }

  headsOf(departmentId: string): Promise<string[]> {
    return this.db.muellePersonRole
      .findMany({
        where: {
          isHead: true,
          user: { active: true, departmentId },
        },
        select: { userId: true },
      })
      .then((rows) => rows.map((r) => r.userId));
  }

  async peopleWith(flag: "isPurchasing" | "isDirection" | "isAdmin"): Promise<string[]> {
    const rows = await this.db.muellePersonRole.findMany({
      where: { [flag]: true, user: { active: true } },
      select: { userId: true },
    });
    return rows.map((r) => r.userId);
  }
}
