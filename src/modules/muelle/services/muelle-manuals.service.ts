import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import { deleteObject, downloadObject, uploadObject } from "@core/services/storage";
import type { MuelleManualCreateInput, MuelleManualUpdateInput } from "../models/dto/muelle.dto";
import type { MuelleActor, MuelleManualRow } from "../models/entity/muelle.entity";
import { MuelleRolesService } from "./muelle-roles.service";
import { decodeFile, storageKey } from "./muelle.utils";

const select = {
  id: true,
  title: true,
  description: true,
  kind: true,
  topic: true,
  isPublic: true,
  departmentId: true,
  fileName: true,
  storageKey: true,
  mimeType: true,
  sizeBytes: true,
  authorId: true,
  createdAt: true,
  updatedAt: true,
  department: { select: { name: true } },
  author: { select: { name: true } },
} as const;

type ManualRecord = {
  id: string;
  title: string;
  description: string | null;
  kind: string;
  topic: string;
  isPublic: boolean;
  departmentId: string | null;
  fileName: string;
  storageKey: string;
  mimeType: string | null;
  sizeBytes: number;
  authorId: string;
  createdAt: Date;
  updatedAt: Date;
  department: { name: string } | null;
  author: { name: string };
};

export class MuelleManualsService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService
  ) {}

  async list(actor: MuelleActor): Promise<MuelleManualRow[]> {
    const rows = await this.db.muelleManual.findMany({
      where: actor.isAdmin
        ? {}
        : {
            OR: [
              { isPublic: true },
              { departmentId: null },
              { departmentId: actor.departmentId ?? "__none__" },
            ],
          },
      select,
      orderBy: { createdAt: "desc" },
      take: 300,
    });
    return rows.map((row) => this.toRow(actor, row));
  }

  /** "Manuales para ti" del portal: públicos (o de todo el hotel) y los de mi área. */
  async portal(actor: MuelleActor): Promise<{ public: MuelleManualRow[]; area: MuelleManualRow[] }> {
    const [shared, area] = await Promise.all([
      this.db.muelleManual.findMany({
        where: { OR: [{ isPublic: true }, { departmentId: null }] },
        select,
        orderBy: { createdAt: "desc" },
        take: 3,
      }),
      actor.departmentId
        ? this.db.muelleManual.findMany({
            where: { departmentId: actor.departmentId, isPublic: false },
            select,
            orderBy: { createdAt: "desc" },
            take: 3,
          })
        : Promise.resolve([]),
    ]);
    return {
      public: shared.map((row) => this.toRow(actor, row)),
      area: area.map((row) => this.toRow(actor, row)),
    };
  }

  async upload(actor: MuelleActor, input: MuelleManualCreateInput): Promise<MuelleManualRow> {
    const departmentId = input.departmentId || null;
    if (!this.roles.canPublishIn(actor, departmentId)) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    await this.assertDepartment(departmentId);

    // El archivo se sube antes de crear la fila: si el almacenamiento falla no
    // queda una fila apuntando a un objeto inexistente.
    const file = decodeFile(input.file);
    const key = storageKey("manuals", file.fileName);
    await uploadObject(key, file.buffer, file.mimeType ?? "application/octet-stream");

    try {
      const row = await this.db.muelleManual.create({
        data: {
          title: input.title,
          description: input.description || null,
          kind: input.kind,
          topic: input.topic ?? "other",
          isPublic: input.isPublic ?? false,
          departmentId,
          fileName: input.file.fileName,
          storageKey: key,
          mimeType: file.mimeType,
          sizeBytes: file.buffer.length,
          authorId: actor.id,
        },
        select,
      });
      return this.toRow(actor, row);
    } catch (err) {
      await deleteObject(key).catch(() => undefined);
      throw err;
    }
  }

  async download(
    actor: MuelleActor,
    id: string
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string | null }> {
    const manual = await this.db.muelleManual.findUnique({ where: { id }, select });
    if (!manual) throw new HttpError(404, "MUELLE_MANUAL_NOT_FOUND");
    if (!this.roles.canViewManual(actor, manual.departmentId, manual.isPublic)) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    const buffer = await downloadObject(manual.storageKey);
    return { buffer, fileName: manual.fileName, mimeType: manual.mimeType };
  }

  async remove(actor: MuelleActor, id: string): Promise<{ ok: true }> {
    const manual = await this.db.muelleManual.findUnique({ where: { id }, select });
    if (!manual) throw new HttpError(404, "MUELLE_MANUAL_NOT_FOUND");
    if (!this.canDelete(actor, manual)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");

    await this.db.muelleManual.delete({ where: { id } });
    // Best-effort: si el objeto ya no está, no debe fallar la baja.
    await deleteObject(manual.storageKey).catch(() => undefined);
    return { ok: true };
  }

  private canDelete(actor: MuelleActor, manual: ManualRecord): boolean {
    return (
      actor.isAdmin ||
      manual.authorId === actor.id ||
      this.roles.canPublishIn(actor, manual.departmentId)
    );
  }

  /** Cambia título, descripción, tipo o visibilidad. Quien puede publicar en el área del manual. */
  async update(actor: MuelleActor, id: string, input: MuelleManualUpdateInput): Promise<MuelleManualRow> {
    const manual = await this.db.muelleManual.findUnique({ where: { id }, select });
    if (!manual) throw new HttpError(404, "MUELLE_MANUAL_NOT_FOUND");
    if (!this.roles.canPublishIn(actor, manual.departmentId)) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    const row = await this.db.muelleManual.update({
      where: { id },
      data: {
        title: input.title,
        description: input.description === undefined ? undefined : input.description || null,
        kind: input.kind,
        topic: input.topic,
        isPublic: input.isPublic,
      },
      select,
    });
    return this.toRow(actor, row);
  }

  private async assertDepartment(departmentId: string | null): Promise<void> {
    if (!departmentId) return;
    const exists = await this.db.department.findUnique({
      where: { id: departmentId },
      select: { id: true },
    });
    if (!exists) throw new HttpError(400, "DEPARTMENT_NOT_FOUND");
  }

  private toRow(actor: MuelleActor, row: ManualRecord): MuelleManualRow {
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      kind: row.kind as MuelleManualRow["kind"],
      topic: row.topic as MuelleManualRow["topic"],
      isPublic: row.isPublic,
      departmentId: row.departmentId,
      departmentName: row.department?.name ?? null,
      fileName: row.fileName,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      authorId: row.authorId,
      authorName: row.author.name,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      canDelete: this.canDelete(actor, row),
    };
  }
}
