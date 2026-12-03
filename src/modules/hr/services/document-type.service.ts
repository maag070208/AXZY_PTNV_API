import type { Prisma, PrismaClient } from "@prisma/client";
import { prismaClient } from "@core/config/database";
import { HttpError } from "@core/middlewares/error.middleware";
import { documentTypeAppliesTo } from "./document-type-scope";
import type {
  DocumentTypeCreateInput,
  DocumentTypeUpdateInput,
} from "../models/dto/hr.dto";

const scopesInclude = {
  scopes: { include: { department: { select: { name: true } }, subarea: { select: { name: true } } } },
} satisfies Prisma.DocumentTypeInclude;

type TypeWithScopes = Prisma.DocumentTypeGetPayload<{ include: typeof scopesInclude }>;

const present = ({ scopes, ...type }: TypeWithScopes) => ({
  ...type,
  scopes: scopes.map((s) => ({
    id: s.id,
    departmentId: s.departmentId,
    departmentName: s.department.name,
    subareaId: s.subareaId,
    subareaName: s.subarea?.name ?? null,
  })),
});

export class DocumentTypeService {
  constructor(private readonly db: PrismaClient = prismaClient) {}

  async list(includeInactive = false) {
    const rows = await this.db.documentType.findMany({
      where: includeInactive ? {} : { active: true },
      orderBy: [{ sortOrder: "asc" }, { name: "asc" }],
      include: scopesInclude,
    });
    return rows.map(present);
  }

  /** Tipos activos que aplican a un empleado (según su departamento / sub área). */
  async listForUser(userId: string) {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      select: { departmentId: true, subareaId: true },
    });
    if (!user) throw new HttpError(404, "EMPLOYEE_PROFILE_NOT_FOUND");
    const types = await this.list(false);
    return types.filter((type) => documentTypeAppliesTo(type.scopes, user));
  }

  /** Valida que la sub área pertenezca al departamento y que existan ambos. */
  private async validateScopes(scopes: NonNullable<DocumentTypeCreateInput["scopes"]>) {
    for (const s of scopes) {
      if (s.subareaId) {
        const sub = await this.db.subarea.findUnique({ where: { id: s.subareaId } });
        if (!sub || sub.departmentId !== s.departmentId) throw new HttpError(400, "DOCUMENT_SCOPE_SUBAREA_MISMATCH");
      } else {
        const dep = await this.db.department.findUnique({ where: { id: s.departmentId } });
        if (!dep) throw new HttpError(400, "DOCUMENT_SCOPE_DEPARTMENT_NOT_FOUND");
      }
    }
  }

  private scopeRows(scopes: NonNullable<DocumentTypeCreateInput["scopes"]>) {
    const seen = new Set<string>();
    return scopes
      .map((s) => ({ departmentId: s.departmentId, subareaId: s.subareaId ?? null }))
      .filter((s) => {
        const key = `${s.departmentId}:${s.subareaId ?? ""}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
  }

  async create(data: DocumentTypeCreateInput) {
    const existing = await this.db.documentType.findUnique({ where: { name: data.name } });
    if (existing) throw new HttpError(409, "DOCUMENT_TYPE_NAME_TAKEN");
    if (data.scopes) await this.validateScopes(data.scopes);

    const created = await this.db.documentType.create({
      data: {
        name: data.name,
        sortOrder: data.sortOrder ?? 0,
        required: data.required ?? false,
        scopes: data.scopes ? { create: this.scopeRows(data.scopes) } : undefined,
      },
      include: scopesInclude,
    });
    return present(created);
  }

  async update(id: string, data: DocumentTypeUpdateInput) {
    const type = await this.db.documentType.findUnique({ where: { id } });
    if (!type) throw new HttpError(404, "DOCUMENT_TYPE_NOT_FOUND");

    if (data.name) {
      const dup = await this.db.documentType.findUnique({ where: { name: data.name } });
      if (dup && dup.id !== id) throw new HttpError(409, "DOCUMENT_TYPE_NAME_TAKEN");
    }

    const { scopes, ...fields } = data;
    if (scopes) await this.validateScopes(scopes);

    // El set de alcances se reemplaza completo, junto con el resto de campos.
    const updated = await this.db.$transaction(async (tx) => {
      if (scopes) {
        await tx.documentTypeScope.deleteMany({ where: { documentTypeId: id } });
        await tx.documentTypeScope.createMany({
          data: this.scopeRows(scopes).map((s) => ({ ...s, documentTypeId: id })),
        });
      }
      return tx.documentType.update({ where: { id }, data: fields, include: scopesInclude });
    });
    return present(updated);
  }
  async remove(id: string) {
    const type = await this.db.documentType.findUnique({ where: { id } });
    if (!type) throw new HttpError(404, "DOCUMENT_TYPE_NOT_FOUND");

    const docCount = await this.db.employeeDocument.count({ where: { documentTypeId: id } });
    if (docCount > 0) {
      if (type.active) {
        const data = await this.db.documentType.update({ where: { id }, data: { active: false } });
        return { soft: true, data };
      }
      throw new HttpError(400, "DOCUMENT_TYPE_IN_USE", { count: docCount });
    }

    // Sin documentos ligados: primera baja es soft, la segunda es física.
    if (type.active) {
      const data = await this.db.documentType.update({ where: { id }, data: { active: false } });
      return { soft: true, data };
    }

    const data = await this.db.documentType.delete({ where: { id } });
    return { soft: false, data };
  }
}
