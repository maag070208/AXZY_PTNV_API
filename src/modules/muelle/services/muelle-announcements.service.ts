import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import { deleteObject, downloadObject, publicObjectUrl, uploadObject } from "@core/services/storage";
import type {
  MuelleAnnouncementCreateInput,
  MuelleAnnouncementUpdateInput,
} from "../models/dto/muelle.dto";
import type {
  MuelleActor,
  MuelleAnnouncementPage,
  MuelleAnnouncementQuery,
  MuelleAnnouncementRow,
  MuelleAnnouncementScope,
} from "../models/entity/muelle.entity";
import { MuelleRolesService } from "./muelle-roles.service";
import { decodeImage, storageKey } from "./muelle.utils";

const select = {
  id: true,
  title: true,
  body: true,
  pinned: true,
  departmentId: true,
  imageKey: true,
  imageName: true,
  imageMime: true,
  imageWidth: true,
  imageHeight: true,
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
  imageKey: string | null;
  imageName: string | null;
  imageMime: string | null;
  imageWidth: number | null;
  imageHeight: number | null;
  authorId: string;
  createdAt: Date;
  updatedAt: Date;
  department: { name: string } | null;
  author: { name: string };
};

const EMPTY_IMAGE = {
  imageKey: null,
  imageName: null,
  imageMime: null,
  imageWidth: null,
  imageHeight: null,
} as const;

/** URL de la imagen: pública del bucket en la intranet; ruta del API sin sesión en el portal. */
const imageUrl = (row: AnnouncementRecord, portal: boolean): string | null => {
  if (!row.imageKey) return null;
  if (portal) return `/muelle/public/announcements/${row.id}/image`;
  try {
    return publicObjectUrl(row.imageKey);
  } catch {
    // Storage sin configurar: degradamos a la ruta del API en vez de tronar la lista.
    return `/muelle/public/announcements/${row.id}/image`;
  }
};

export class MuelleAnnouncementsService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService
  ) {}

  /**
   * Avisos por página, con búsqueda y filtros del lado del servidor: aguanta
   * cientos de avisos sin mandarlos todos. Fijados primero, luego los más nuevos.
   */
  async list(actor: MuelleActor, query: MuelleAnnouncementQuery): Promise<MuelleAnnouncementPage> {
    const page = Math.max(1, query.page);
    const pageSize = Math.min(50, Math.max(5, query.pageSize));
    const q = query.q?.trim();
    const search: Prisma.MuelleAnnouncementWhereInput = q
      ? {
          OR: [
            { title: { contains: q, mode: "insensitive" } },
            { body: { contains: q, mode: "insensitive" } },
          ],
        }
      : {};
    const scopeWhere = (scope: MuelleAnnouncementScope): Prisma.MuelleAnnouncementWhereInput => {
      if (scope === "pinned") return { pinned: true };
      if (scope === "hotel") return { departmentId: null };
      if (scope === "mine") return { departmentId: actor.departmentId ?? "__none__" };
      return {};
    };
    const area: Prisma.MuelleAnnouncementWhereInput = query.departmentId ? { departmentId: query.departmentId } : {};
    const where: Prisma.MuelleAnnouncementWhereInput = { AND: [search, scopeWhere(query.scope), area] };

    const [rows, total, pinned, hotel, mine, all, byArea] = await Promise.all([
      this.db.muelleAnnouncement.findMany({
        select,
        where,
        orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.db.muelleAnnouncement.count({ where }),
      // Conteos de cada pestaña con la búsqueda actual (sin el filtro de área).
      this.db.muelleAnnouncement.count({ where: { AND: [search, scopeWhere("pinned")] } }),
      this.db.muelleAnnouncement.count({ where: { AND: [search, scopeWhere("hotel")] } }),
      actor.departmentId
        ? this.db.muelleAnnouncement.count({ where: { AND: [search, scopeWhere("mine")] } })
        : Promise.resolve(0),
      this.db.muelleAnnouncement.count({ where: search }),
      this.db.muelleAnnouncement.groupBy({
        by: ["departmentId"],
        where: { AND: [search, scopeWhere(query.scope), { departmentId: { not: null } }] },
        _count: { _all: true },
      }),
    ]);

    const areaIds = byArea.map((row) => row.departmentId).filter((id): id is string => Boolean(id));
    const names = areaIds.length
      ? await this.db.department.findMany({ where: { id: { in: areaIds } }, select: { id: true, name: true } })
      : [];
    const nameOf = new Map(names.map((row) => [row.id, row.name]));

    return {
      items: rows.map((row) => this.toRow(actor, row)),
      total,
      page,
      pageSize,
      counts: { all, pinned, hotel, mine },
      areas: byArea
        .map((row) => ({
          departmentId: row.departmentId as string,
          name: nameOf.get(row.departmentId as string) ?? "—",
          count: row._count._all,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  count(_actor: MuelleActor): Promise<number> {
    return this.db.muelleAnnouncement.count();
  }

  /** Avisos publicados en los últimos 7 días ("N nuevos esta semana"). */
  countThisWeek(): Promise<number> {
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    return this.db.muelleAnnouncement.count({ where: { createdAt: { gte: since } } });
  }

  async recent(actor: MuelleActor, take = 5, portal = false): Promise<MuelleAnnouncementRow[]> {
    const rows = await this.recentRecords(take);
    return rows.map((row) => this.toRow(actor, row, portal));
  }

  private recentRecords(take: number): Promise<AnnouncementRecord[]> {
    return this.db.muelleAnnouncement.findMany({
      select,
      orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
      take,
    });
  }

  /**
   * Imagen para el portal público (sin sesión). Mismo criterio que el portal:
   * solo avisos que están entre los `take` que muestra hoy; cualquier otro
   * responde 404 como si no existiera.
   */
  async portalImage(
    id: string,
    take = 6
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string | null }> {
    const rows = await this.recentRecords(take);
    const row = rows.find((item) => item.id === id);
    if (!row?.imageKey) throw new HttpError(404, "MUELLE_ANNOUNCEMENT_IMAGE_NOT_FOUND");
    const buffer = await downloadObject(row.imageKey);
    return { buffer, fileName: row.imageName ?? "image", mimeType: row.imageMime };
  }

  async create(actor: MuelleActor, input: MuelleAnnouncementCreateInput): Promise<MuelleAnnouncementRow> {
    const departmentId = input.departmentId || null;
    if (!this.roles.canPublishIn(actor, departmentId)) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    await this.assertDepartment(departmentId);

    // La imagen se sube antes de crear la fila (si falla el storage no queda nada a medias).
    const image = input.image ? await this.storeImage(input.image) : null;
    try {
      const row = await this.db.muelleAnnouncement.create({
        data: {
          title: input.title,
          body: input.body,
          pinned: input.pinned ?? false,
          departmentId,
          authorId: actor.id,
          ...(image ? image.data : {}),
        },
        select,
      });
      return this.toRow(actor, row);
    } catch (err) {
      if (image) await deleteObject(image.key).catch(() => undefined);
      throw err;
    }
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

    // image: objeto = reemplaza, null = quita, ausente = no toca.
    const image = input.image ? await this.storeImage(input.image) : null;
    const row = await this.db.muelleAnnouncement
      .update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
          ...(input.departmentId !== undefined ? { departmentId } : {}),
          ...(image ? image.data : {}),
          ...(input.image === null ? EMPTY_IMAGE : {}),
        },
        select,
      })
      .catch(async (err) => {
        if (image) await deleteObject(image.key).catch(() => undefined);
        throw err;
      });
    // Best-effort: el objeto anterior ya no se usa; si falla el borrado no se tumba la operación.
    if (current.imageKey && input.image !== undefined) {
      await deleteObject(current.imageKey).catch(() => undefined);
    }
    return this.toRow(actor, row);
  }

  async remove(actor: MuelleActor, id: string): Promise<{ ok: true }> {
    const current = await this.db.muelleAnnouncement.findUnique({ where: { id }, select });
    if (!current) throw new HttpError(404, "MUELLE_ANNOUNCEMENT_NOT_FOUND");
    if (!this.canDelete(actor, current)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    await this.db.muelleAnnouncement.delete({ where: { id } });
    if (current.imageKey) await deleteObject(current.imageKey).catch(() => undefined);
    return { ok: true };
  }

  /** Valida y sube la imagen; devuelve la clave y las columnas a guardar. */
  private async storeImage(input: {
    base64: string;
    name: string;
    mime: string;
    width?: number | null;
    height?: number | null;
  }): Promise<{
    key: string;
    data: {
      imageKey: string;
      imageName: string;
      imageMime: string;
      imageWidth: number | null;
      imageHeight: number | null;
    };
  }> {
    const decoded = decodeImage(input);
    const key = storageKey("announcements", decoded.name);
    await uploadObject(key, decoded.buffer, decoded.mime);
    return {
      key,
      data: {
        imageKey: key,
        imageName: decoded.name,
        imageMime: decoded.mime,
        imageWidth: input.width ?? null,
        imageHeight: input.height ?? null,
      },
    };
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

  private toRow(actor: MuelleActor, row: AnnouncementRecord, portal = false): MuelleAnnouncementRow {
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
      image: row.imageKey
        ? {
            url: imageUrl(row, portal) as string,
            name: row.imageName ?? "image",
            width: row.imageWidth,
            height: row.imageHeight,
          }
        : null,
      canEdit: this.canEdit(actor, row),
      canDelete: this.canDelete(actor, row),
    };
  }
}
