import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type {
  MuelleAnnouncementCreateInput,
  MuelleAnnouncementUpdateInput,
} from "../models/dto/muelle.dto";
import type { MuelleActor, MuelleAnnouncementRow } from "../models/entity/muelle.entity";
import { MuelleRolesService } from "./muelle-roles.service";

const select = {
  id: true,
  title: true,
  body: true,
  pinned: true,
  departmentId: true,
  authorId: true,
  createdAt: true,
  updatedAt: true,
  department: { select: { name: true } },
  author: { select: { name: true } },
} as const;

type AnnouncementRecord = {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  departmentId: string | null;
  authorId: string;
  createdAt: Date;
  updatedAt: Date;
  department: { name: string } | null;
  author: { name: string };
};

export class MuelleAnnouncementsService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService
  ) {}

  async list(actor: MuelleActor): Promise<MuelleAnnouncementRow[]> {
    const visible = actor.isAdmin
      ? {}
      : {
          OR: [{ departmentId: null }, { departmentId: actor.departmentId ?? "__none__" }],
        };

    const rows = await this.db.muelleAnnouncement.findMany({
      where: visible,
      select,
      orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
      take: 200,
    });
    return rows.map((row) => this.toRow(actor, row));
  }

  count(actor: MuelleActor): Promise<number> {
    return this.db.muelleAnnouncement.count({
      where: actor.isAdmin
        ? {}
        : { OR: [{ departmentId: null }, { departmentId: actor.departmentId ?? "__none__" }] },
    });
  }

  async recent(actor: MuelleActor, take = 5): Promise<MuelleAnnouncementRow[]> {
    const rows = await this.db.muelleAnnouncement.findMany({
      where: actor.isAdmin
        ? {}
        : { OR: [{ departmentId: null }, { departmentId: actor.departmentId ?? "__none__" }] },
      select,
      orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
      take,
    });
    return rows.map((row) => this.toRow(actor, row));
  }

  async create(actor: MuelleActor, input: MuelleAnnouncementCreateInput): Promise<MuelleAnnouncementRow> {
    const departmentId = input.departmentId || null;
    if (!this.roles.canPublishIn(actor, departmentId)) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    await this.assertDepartment(departmentId);

    const row = await this.db.muelleAnnouncement.create({
      data: {
        title: input.title,
        body: input.body,
        pinned: input.pinned ?? false,
        departmentId,
        authorId: actor.id,
      },
      select,
    });
    return this.toRow(actor, row);
  }

  async update(
    actor: MuelleActor,
    id: string,
    input: MuelleAnnouncementUpdateInput
  ): Promise<MuelleAnnouncementRow> {
    const current = await this.db.muelleAnnouncement.findUnique({ where: { id }, select });
    if (!current) throw new HttpError(404, "MUELLE_ANNOUNCEMENT_NOT_FOUND");
    if (!this.canEdit(actor, current)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");

    const departmentId =
      input.departmentId === undefined ? current.departmentId : input.departmentId || null;
    if (departmentId !== current.departmentId && !this.roles.canPublishIn(actor, departmentId)) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    await this.assertDepartment(departmentId);

    const row = await this.db.muelleAnnouncement.update({
      where: { id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.body !== undefined ? { body: input.body } : {}),
        ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
        ...(input.departmentId !== undefined ? { departmentId } : {}),
      },
      select,
    });
    return this.toRow(actor, row);
  }

  async remove(actor: MuelleActor, id: string): Promise<{ ok: true }> {
    const current = await this.db.muelleAnnouncement.findUnique({ where: { id }, select });
    if (!current) throw new HttpError(404, "MUELLE_ANNOUNCEMENT_NOT_FOUND");
    if (!this.canDelete(actor, current)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    await this.db.muelleAnnouncement.delete({ where: { id } });
    return { ok: true };
  }

  private canEdit(actor: MuelleActor, row: AnnouncementRecord): boolean {
    if (actor.isAdmin) return true;
    return row.authorId === actor.id && this.roles.canPublishIn(actor, row.departmentId);
  }

  private canDelete(actor: MuelleActor, row: AnnouncementRecord): boolean {
    return (
      actor.isAdmin ||
      row.authorId === actor.id ||
      this.roles.canPublishIn(actor, row.departmentId)
    );
  }

  private async assertDepartment(departmentId: string | null): Promise<void> {
    if (!departmentId) return;
    const exists = await this.db.department.findUnique({
      where: { id: departmentId },
      select: { id: true },
    });
    if (!exists) throw new HttpError(400, "DEPARTMENT_NOT_FOUND");
  }

  private toRow(actor: MuelleActor, row: AnnouncementRecord): MuelleAnnouncementRow {
    return {
      id: row.id,
      title: row.title,
      body: row.body,
      pinned: row.pinned,
      departmentId: row.departmentId,
      departmentName: row.department?.name ?? null,
      authorId: row.authorId,
      authorName: row.author.name,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      canEdit: this.canEdit(actor, row),
      canDelete: this.canDelete(actor, row),
    };
  }
}
