import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import { deleteObject, downloadObject, uploadObject } from "@core/services/storage";
import type {
  MuelleQuotationCreateInput,
  MuelleQuotationOptionInput,
  MuelleQuotationStatus,
} from "../models/dto/muelle.dto";
import type { MuelleActor } from "../models/entity/muelle.entity";
import { MuelleNotifier } from "./muelle-notifier.service";
import { MuelleRolesService } from "./muelle-roles.service";
import { priceOptionLines, quotationFolioOf } from "./muelle-flow";
import {
  decimalToNumber,
  decodeFile,
  round2,
  storageKey,
  withSerializable,
} from "./muelle.utils";

const quotationSelect = {
  id: true,
  folio: true,
  requesterId: true,
  departmentId: true,
  product: true,
  quantity: true,
  unit: true,
  neededBy: true,
  details: true,
  suggestedSupplier: true,
  status: true,
  purchaseOrderId: true,
  chosenOptionId: true,
  createdAt: true,
  updatedAt: true,
  requester: { select: { name: true } },
  department: { select: { name: true } },
  items: {
    orderBy: { position: "asc" as const },
    select: { id: true, position: true, product: true, quantity: true, unit: true, notes: true },
  },
  options: {
    orderBy: { totalPrice: "asc" as const },
    select: {
      id: true,
      supplier: true,
      totalPrice: true,
      deliveryDays: true,
      notes: true,
      fileName: true,
      storageKey: true,
      mimeType: true,
      createdAt: true,
      items: {
        select: { quotationItemId: true, unitPrice: true, notes: true },
      },
    },
  },
} as const;

type QuotationRecord = Prisma.MuelleQuotationGetPayload<{ select: typeof quotationSelect }>;

/** Cotizaciones: el mando pide, Compras cotiza, el solicitante elige y luego hace la orden. */
export class MuelleQuotationsService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService,
    private readonly notifier: MuelleNotifier
  ) {}

  async list(actor: MuelleActor, view: "mine" | "to_attend" | "all") {
    let where: Prisma.MuelleQuotationWhereInput;
    if (view === "mine") {
      where = { requesterId: actor.id };
    } else if (view === "to_attend") {
      if (!actor.isPurchasing) return [];
      where = { status: { in: ["requested", "in_review"] } };
    } else if (actor.isAdmin || actor.isPurchasing || actor.isDirection) {
      where = {};
    } else if (actor.departmentId && (actor.isHead || actor.isManager)) {
      where = { departmentId: actor.departmentId };
    } else {
      where = { requesterId: actor.id };
    }
    const rows = await this.db.muelleQuotation.findMany({
      where,
      select: quotationSelect,
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return rows.map((row) => this.toRow(row));
  }

  /** Conteos para el inicio: mis cotizaciones abiertas y las que me toca atender. */
  /** Datos del portal: mis cotizaciones, las abiertas del área y las que Compras debe atender. */
  async summary(actor: MuelleActor) {
    const open = { in: ["requested", "in_review", "ready"] };
    const [myOpen, toAttend, areaOpen, mine] = await Promise.all([
      this.db.muelleQuotation.count({ where: { requesterId: actor.id, status: open } }),
      actor.isPurchasing
        ? this.db.muelleQuotation.count({ where: { status: { in: ["requested", "in_review"] } } })
        : Promise.resolve(0),
      actor.departmentId
        ? this.db.muelleQuotation.count({ where: { departmentId: actor.departmentId, status: open } })
        : Promise.resolve(0),
      this.db.muelleQuotation.findMany({
        where: { requesterId: actor.id },
        select: quotationSelect,
        orderBy: { createdAt: "desc" },
        take: 4,
      }),
    ]);
    return { myOpen, toAttend, areaOpen, mine: mine.map((row) => this.toRow(row)) };
  }

  async create(actor: MuelleActor, input: MuelleQuotationCreateInput) {
    if (!this.roles.permissionsOf(actor).canRequestQuotation) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
    const departmentId = actor.departmentId!;
    const created = await withSerializable(this.db, async (tx) => {
      const count = await tx.muelleQuotation.count();
      return tx.muelleQuotation.create({
        data: {
          folio: quotationFolioOf(count + 1),
          requesterId: actor.id,
          departmentId,
          // Compatibilidad: product/quantity/unit guardan el primer renglón.
          product: input.items[0].product,
          quantity: input.items[0].quantity,
          unit: input.items[0].unit,
          items: {
            create: input.items.map((item, position) => ({
              position,
              product: item.product,
              quantity: item.quantity,
              unit: item.unit,
              notes: item.notes?.trim() || null,
            })),
          },
          neededBy: input.neededBy ? new Date(`${input.neededBy}T12:00:00`) : null,
          details: input.details?.trim() || null,
          suggestedSupplier: input.suggestedSupplier?.trim() || null,
          status: "requested",
        },
        select: quotationSelect,
      });
    });
    await this.notifier.notifyQuotation("requested", {
      folio: created.folio,
      requesterId: actor.id,
      requesterName: actor.name,
      departmentName: actor.departmentName ?? "",
    });
    return this.toRow(created);
  }

  async get(actor: MuelleActor, id: string) {
    const row = await this.load(id);
    this.assertCanView(actor, row);
    return this.toRow(row);
  }

  /** Compras agrega una opción de proveedor (con su PDF si lo trae). */
  async addOption(actor: MuelleActor, id: string, input: MuelleQuotationOptionInput) {
    this.assertPurchasing(actor);
    const row = await this.load(id);
    this.assertStatus(row, ["requested", "in_review", "ready"]);

    const totalPrice = this.optionTotal(row, input);

    const file = input.file ? decodeFile(input.file) : null;
    const key = file ? storageKey("quotations", file.fileName) : null;
    if (file && key) {
      await uploadObject(key, file.buffer, file.mimeType ?? "application/octet-stream");
    }

    await this.db.$transaction(async (tx) => {
      await tx.muelleQuotationOption.create({
        data: {
          quotationId: id,
          supplier: input.supplier,
          totalPrice,
          ...(input.items
            ? {
                items: {
                  create: input.items.map((line) => ({
                    quotationItemId: line.quotationItemId,
                    unitPrice: round2(line.unitPrice),
                    notes: line.notes?.trim() || null,
                  })),
                },
              }
            : {}),
          deliveryDays: input.deliveryDays ?? null,
          notes: input.notes?.trim() || null,
          storageKey: key,
          fileName: file?.fileName ?? null,
          mimeType: file?.mimeType ?? null,
        },
      });
      if (row.status === "requested") {
        await tx.muelleQuotation.update({ where: { id }, data: { status: "in_review" } });
      }
    });
    return this.get(actor, id);
  }

  /** Con desglose valida renglones y calcula el total en servidor; sin él, total manual. */
  private optionTotal(row: QuotationRecord, input: MuelleQuotationOptionInput): number {
    if (!input.items) return round2(input.totalPrice ?? 0);
    const total = priceOptionLines(
      row.items.map((item) => ({ id: item.id, quantity: decimalToNumber(item.quantity) ?? 0 })),
      input.items
    );
    if (total === null) throw new HttpError(400, "MUELLE_QUOTATION_OPTION_INVALID_ITEM");
    return total;
  }

  /** Compras edita una opción (mismos campos y estados que el alta); reemplaza el desglose. */
  async updateOption(actor: MuelleActor, id: string, optionId: string, input: MuelleQuotationOptionInput) {
    this.assertPurchasing(actor);
    const row = await this.load(id);
    this.assertStatus(row, ["requested", "in_review", "ready"]);
    const current = row.options.find((o) => o.id === optionId);
    if (!current) throw new HttpError(404, "MUELLE_QUOTATION_OPTION_NOT_FOUND");
    if (row.chosenOptionId === optionId) throw new HttpError(409, "MUELLE_QUOTATION_OPTION_LOCKED");

    const totalPrice = this.optionTotal(row, input);
    const file = input.file ? decodeFile(input.file) : null;
    const key = file ? storageKey("quotations", file.fileName) : null;
    if (file && key) {
      await uploadObject(key, file.buffer, file.mimeType ?? "application/octet-stream");
    }

    await this.db.$transaction(async (tx) => {
      await tx.muelleQuotationOptionItem.deleteMany({ where: { optionId } });
      if (input.items) {
        await tx.muelleQuotationOptionItem.createMany({
          data: input.items.map((line) => ({
            optionId,
            quotationItemId: line.quotationItemId,
            unitPrice: round2(line.unitPrice),
            notes: line.notes?.trim() || null,
          })),
        });
      }
      await tx.muelleQuotationOption.update({
        where: { id: optionId },
        data: {
          supplier: input.supplier,
          totalPrice,
          deliveryDays: input.deliveryDays ?? null,
          notes: input.notes?.trim() || null,
          // Sin archivo nuevo se conserva el anterior.
          ...(file && key ? { storageKey: key, fileName: file.fileName, mimeType: file.mimeType ?? null } : {}),
        },
      });
    });
    // El archivo reemplazado ya no lo referencia nadie: se borra (best-effort,
    // un fallo del storage no deshace la edición).
    if (key && current.storageKey && current.storageKey !== key) {
      await deleteObject(current.storageKey).catch(() => undefined);
    }
    return this.get(actor, id);
  }

  /** Compras marca la cotización lista para que el solicitante elija. */
  async markReady(actor: MuelleActor, id: string) {
    this.assertPurchasing(actor);
    const row = await this.load(id);
    this.assertStatus(row, ["in_review"]);
    if (row.options.length === 0) throw new HttpError(409, "MUELLE_QUOTATION_NO_OPTIONS");

    await this.db.muelleQuotation.update({ where: { id }, data: { status: "ready" } });
    await this.notifier.notifyQuotation("ready", {
      folio: row.folio,
      requesterId: row.requesterId,
      requesterName: row.requester.name,
      departmentName: row.department.name,
    });
    return this.get(actor, id);
  }

  /**
   * El solicitante elige una opción (puede cambiarla mientras esté lista). La
   * orden se hace después desde "Nueva solicitud" con la cotización precargada.
   */
  async choose(actor: MuelleActor, id: string, optionId: string) {
    const row = await this.load(id);
    if (row.requesterId !== actor.id) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    this.assertStatus(row, ["ready"]);
    if (!row.options.some((o) => o.id === optionId)) {
      throw new HttpError(404, "MUELLE_QUOTATION_OPTION_NOT_FOUND");
    }
    await this.db.muelleQuotation.update({ where: { id }, data: { chosenOptionId: optionId } });
    return this.get(actor, id);
  }

  async cancel(actor: MuelleActor, id: string) {
    const row = await this.load(id);
    if (row.requesterId !== actor.id) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    this.assertStatus(row, ["requested", "in_review", "ready"]);
    await this.db.muelleQuotation.update({ where: { id }, data: { status: "cancelled" } });
    return this.get(actor, id);
  }

  async downloadOption(
    actor: MuelleActor,
    id: string,
    optionId: string
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string | null }> {
    const row = await this.load(id);
    this.assertCanView(actor, row);
    const option = row.options.find((o) => o.id === optionId);
    if (!option || !option.storageKey) throw new HttpError(404, "MUELLE_QUOTATION_FILE_NOT_FOUND");
    const buffer = await downloadObject(option.storageKey);
    return { buffer, fileName: option.fileName ?? "cotizacion", mimeType: option.mimeType };
  }

  private async load(id: string): Promise<QuotationRecord> {
    const row = await this.db.muelleQuotation.findUnique({ where: { id }, select: quotationSelect });
    if (!row) throw new HttpError(404, "MUELLE_QUOTATION_NOT_FOUND");
    return row;
  }

  private assertPurchasing(actor: MuelleActor): void {
    if (!actor.isPurchasing) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
  }

  private assertStatus(row: QuotationRecord, allowed: MuelleQuotationStatus[]): void {
    if (!allowed.includes(row.status as MuelleQuotationStatus)) {
      throw new HttpError(409, "MUELLE_QUOTATION_INVALID_STATUS");
    }
  }

  private assertCanView(actor: MuelleActor, row: QuotationRecord): void {
    if (!this.roles.canViewQuotation(actor, { requesterId: row.requesterId, departmentId: row.departmentId, status: row.status })) {
      throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    }
  }

  private toRow(row: QuotationRecord) {
    return {
      id: row.id,
      folio: row.folio,
      requesterId: row.requesterId,
      requesterName: row.requester.name,
      departmentId: row.departmentId,
      departmentName: row.department.name,
      // Resumen para listas: primer producto (el detalle completo va en `items`).
      product: row.items[0]?.product ?? row.product,
      itemsCount: row.items.length || 1,
      items: row.items.map((item) => ({
        id: item.id,
        position: item.position,
        product: item.product,
        quantity: decimalToNumber(item.quantity),
        unit: item.unit,
        notes: item.notes,
      })),
      quantity: decimalToNumber(row.quantity),
      unit: row.unit,
      neededBy: row.neededBy,
      details: row.details,
      suggestedSupplier: row.suggestedSupplier,
      status: row.status as MuelleQuotationStatus,
      purchaseOrderId: row.purchaseOrderId,
      chosenOptionId: row.chosenOptionId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      options: row.options.map((option) => ({
        id: option.id,
        supplier: option.supplier,
        totalPrice: decimalToNumber(option.totalPrice),
        deliveryDays: option.deliveryDays,
        notes: option.notes,
        items: option.items.map((line) => ({
          quotationItemId: line.quotationItemId,
          unitPrice: decimalToNumber(line.unitPrice),
          notes: line.notes,
        })),
        hasFile: Boolean(option.storageKey),
        fileName: option.fileName,
        createdAt: option.createdAt,
      })),
    };
  }
}
