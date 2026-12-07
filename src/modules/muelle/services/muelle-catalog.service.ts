import type { Prisma, PrismaClient } from "@prisma/client";
import type { MuelleOrderItemInput } from "../models/dto/muelle.dto";
import type { MuelleCatalogRow } from "../models/entity/muelle.entity";
import { decimalToNumber } from "./muelle.utils";

export class MuelleCatalogService {
  constructor(private readonly db: PrismaClient) {}

  async search(query: string | undefined): Promise<MuelleCatalogRow[]> {
    const q = query?.trim();
    const rows = await this.db.muelleCatalogItem.findMany({
      where: q
        ? {
            OR: [
              { product: { contains: q, mode: "insensitive" } },
              { sku: { contains: q, mode: "insensitive" } },
              { supplier: { contains: q, mode: "insensitive" } },
            ],
          }
        : undefined,
      orderBy: { product: "asc" },
      take: 30,
    });
    return rows.map((row) => ({
      id: row.id,
      product: row.product,
      sku: row.sku,
      unit: row.unit,
      supplier: row.supplier,
      unitPrice: decimalToNumber(row.unitPrice),
    }));
  }

  /**
   * El catálogo se alimenta solo: cada renglón capturado queda disponible para
   * la próxima solicitud. Si el producto ya existe, se actualiza sin borrar el
   * precio anterior cuando el renglón no lo trae.
   */
  async upsertMany(tx: Prisma.TransactionClient, items: MuelleOrderItemInput[]): Promise<void> {
    for (const item of items) {
      await tx.muelleCatalogItem.upsert({
        where: { product: item.product },
        create: {
          product: item.product,
          sku: item.sku?.trim() || null,
          unit: item.unit,
          unitPrice: item.unitPrice ?? null,
        },
        update: {
          unit: item.unit,
          ...(item.sku?.trim() ? { sku: item.sku.trim() } : {}),
          ...(item.unitPrice !== null && item.unitPrice !== undefined
            ? { unitPrice: item.unitPrice }
            : {}),
        },
      });
    }
  }
}
