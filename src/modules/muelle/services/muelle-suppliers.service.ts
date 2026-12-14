import type { PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import type { MuelleSupplierInput } from "../models/dto/muelle-v3.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { decimalToNumber, round2 } from "./muelle.utils";

export interface MuelleSupplierRow {
  id: string;
  name: string;
  category: string | null;
  contactName: string | null;
  phone: string | null;
  email: string | null;
  taxId: string | null;
  paymentTerms: string | null;
  notes: string | null;
  active: boolean;
  /** Compras hechas: cotizaciones elegidas en requisiciones compradas o recibidas. */
  purchasesCount: number;
  purchasedAmount: number;
  lastPurchaseAt: Date | null;
  canEdit: boolean;
}

/** Consulta: Compras, admin, jefes, gerentes y Dirección. Edición: Compras y admin. */
export const canViewSuppliers = (actor: MuelleActor): boolean =>
  actor.isAdmin || actor.isPurchasing || actor.isDirection || actor.isHead || actor.isManager;

export const canEditSuppliers = (actor: MuelleActor): boolean => actor.isAdmin || actor.isPurchasing;

const PURCHASED_STATUSES = ["fulfilled", "received"];

export class MuelleSuppliersService {
  constructor(private readonly db: PrismaClient) {}

  async list(actor: MuelleActor, query?: string, includeInactive = false): Promise<MuelleSupplierRow[]> {
    if (!canViewSuppliers(actor)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const q = query?.trim();
    const rows = await this.db.muelleSupplier.findMany({
      where: {
        ...(includeInactive ? {} : { active: true }),
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: "insensitive" } },
                { category: { contains: q, mode: "insensitive" } },
                { contactName: { contains: q, mode: "insensitive" } },
                { taxId: { contains: q, mode: "insensitive" } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        category: true,
        contactName: true,
        phone: true,
        email: true,
        taxId: true,
        paymentTerms: true,
        notes: true,
        active: true,
        purchaseQuotes: {
          where: { chosen: true, purchaseOrder: { status: { in: PURCHASED_STATUSES } } },
          select: { totalPrice: true, purchaseOrder: { select: { receivedAt: true, updatedAt: true } } },
        },
      },
      orderBy: { name: "asc" },
      take: 500,
    });

    const editable = canEditSuppliers(actor);
    return rows.map(({ purchaseQuotes, ...supplier }) => {
      const dates = purchaseQuotes
        .map((quote) => quote.purchaseOrder.receivedAt ?? quote.purchaseOrder.updatedAt)
        .sort((a, b) => b.getTime() - a.getTime());
      return {
        ...supplier,
        purchasesCount: purchaseQuotes.length,
        purchasedAmount: round2(
          purchaseQuotes.reduce((sum, quote) => sum + (decimalToNumber(quote.totalPrice) ?? 0), 0)
        ),
        lastPurchaseAt: dates[0] ?? null,
        canEdit: editable,
      };
    });
  }

  async create(actor: MuelleActor, input: MuelleSupplierInput): Promise<MuelleSupplierRow> {
    if (!canEditSuppliers(actor)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const name = input.name.trim();
    const exists = await this.db.muelleSupplier.findUnique({ where: { name }, select: { id: true } });
    if (exists) throw new HttpError(409, "MUELLE_SUPPLIER_EXISTS");
    const created = await this.db.muelleSupplier.create({ data: { ...this.data(input), name } });
    return (await this.list(actor, undefined, true)).find((row) => row.id === created.id)!;
  }

  async update(actor: MuelleActor, id: string, input: Partial<MuelleSupplierInput>): Promise<MuelleSupplierRow> {
    if (!canEditSuppliers(actor)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    const current = await this.db.muelleSupplier.findUnique({ where: { id }, select: { id: true, name: true } });
    if (!current) throw new HttpError(404, "MUELLE_SUPPLIER_NOT_FOUND");
    if (input.name && input.name.trim() !== current.name) {
      const clash = await this.db.muelleSupplier.findUnique({ where: { name: input.name.trim() }, select: { id: true } });
      if (clash) throw new HttpError(409, "MUELLE_SUPPLIER_EXISTS");
    }
    await this.db.muelleSupplier.update({ where: { id }, data: this.data(input) });
    return (await this.list(actor, undefined, true)).find((row) => row.id === id)!;
  }

  /** Solo los campos presentes se escriben; "" limpia el opcional. */
  private data(input: Partial<MuelleSupplierInput>) {
    const clean = (value: string | null | undefined) =>
      value === undefined ? undefined : value === null || value.trim() === "" ? null : value.trim();
    return {
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.category !== undefined ? { category: clean(input.category) } : {}),
      ...(input.contactName !== undefined ? { contactName: clean(input.contactName) } : {}),
      ...(input.phone !== undefined ? { phone: clean(input.phone) } : {}),
      ...(input.email !== undefined ? { email: clean(input.email) } : {}),
      ...(input.taxId !== undefined ? { taxId: clean(input.taxId)?.toUpperCase() ?? null } : {}),
      ...(input.paymentTerms !== undefined ? { paymentTerms: clean(input.paymentTerms) } : {}),
      ...(input.notes !== undefined ? { notes: clean(input.notes) } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    };
  }
}
