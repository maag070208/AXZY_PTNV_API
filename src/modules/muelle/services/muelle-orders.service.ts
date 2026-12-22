import type { Prisma, PrismaClient } from "@prisma/client";
import { HttpError } from "@core/middlewares/error.middleware";
import { deleteObject, downloadObject, uploadObject } from "@core/services/storage";
import type {
  MuelleFulfillInput,
  MuelleOrderCreateInput,
  MuellePurchaseQuoteCreateInput,
  MuelleStatus,
} from "../models/dto/muelle.dto";
import type {
  MuelleActor,
  MuelleAttachmentRow,
  MuelleOrderDetail,
  MuelleOrderItemRow,
  MuelleOrderRow,
  MuelleSignatureRow,
} from "../models/entity/muelle.entity";
import { MuelleCatalogService } from "./muelle-catalog.service";
import { MuelleNotifier } from "./muelle-notifier.service";
import {
  MUELLE_NEXT_STATUS,
  MUELLE_OPEN_STATUSES,
  bestOptionText,
  canConfirmReceipt,
  canCreateOrder,
  canManagePurchaseQuotes,
  creationSignatures,
  folioOf,
  initialStatusFor,
  isAreaApprover,
  signStepFor,
  totalOf,
} from "./muelle-flow";
import { MuelleRolesService } from "./muelle-roles.service";
import {
  decimalToNumber,
  decodeFile,
  round2,
  storageKey,
  withSerializable,
} from "./muelle.utils";

type UploadedAttachment = {
  key: string;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number;
};

const rowSelect = {
  id: true,
  folio: true,
  requesterId: true,
  departmentId: true,
  priority: true,
  expenseType: true,
  requiredDate: true,
  supplier: true,
  ticketRef: true,
  total: true,
  status: true,
  createdAt: true,
  requester: { select: { name: true } },
  department: { select: { name: true } },
  items: { select: { product: true }, orderBy: { id: "asc" }, take: 1 },
  _count: { select: { items: true } },
} as const;

const detailSelect = {
  ...rowSelect,
  quotation: { select: { id: true, folio: true } },
  purchaseOrderNumber: true,
  receivedAt: true,
  purchaseQuotes: {
    select: {
      id: true,
      supplierName: true,
      totalPrice: true,
      deliveryDays: true,
      notes: true,
      chosen: true,
      fileName: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
  },
  justification: true,
  urgencyReason: true,
  items: {
    select: {
      id: true,
      product: true,
      sku: true,
      quantity: true,
      unit: true,
      unitPrice: true,
    },
    orderBy: { id: "asc" },
  },
  signatures: {
    select: {
      id: true,
      step: true,
      action: true,
      personId: true,
      comment: true,
      createdAt: true,
      person: { select: { name: true } },
    },
    orderBy: { createdAt: "asc" },
  },
  attachments: {
    select: { id: true, fileName: true, mimeType: true, sizeBytes: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  },
  department: { select: { name: true, muelleBudget: { select: { costCenter: true, budget: true } } } },
} as const;

type RowRecord = Prisma.MuellePurchaseOrderGetPayload<{ select: typeof rowSelect }>;
type DetailRecord = Prisma.MuellePurchaseOrderGetPayload<{ select: typeof detailSelect }>;

export class MuelleOrdersService {
  constructor(
    private readonly db: PrismaClient,
    private readonly roles: MuelleRolesService,
    private readonly catalog: MuelleCatalogService,
    private readonly notifier: MuelleNotifier
  ) {}

  async list(
    actor: MuelleActor,
    view: "mine" | "to_sign" | "all",
    query?: string
  ): Promise<MuelleOrderRow[]> {
    const where = this.whereFor(actor, view, query);
    if (!where) return [];
    const rows = await this.db.muellePurchaseOrder.findMany({
      where,
      select: rowSelect,
      orderBy: { createdAt: "desc" },
      take: 200,
    });
    return rows.map((row) => this.toRow(row));
  }

  async summary(actor: MuelleActor) {
    const toSignWhere = this.whereFor(actor, "to_sign");
    const [myOrders, myOrdersCount, toSign, toSignCount] = await Promise.all([
      this.db.muellePurchaseOrder.findMany({
        where: { requesterId: actor.id },
        select: rowSelect,
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      this.db.muellePurchaseOrder.count({ where: { requesterId: actor.id } }),
      toSignWhere
        ? this.db.muellePurchaseOrder.findMany({
            where: toSignWhere,
            select: rowSelect,
            orderBy: { createdAt: "desc" },
            take: 5,
          })
        : Promise.resolve([]),
      toSignWhere ? this.db.muellePurchaseOrder.count({ where: toSignWhere }) : Promise.resolve(0),
    ]);

    return {
      myOrders: myOrders.map((row) => this.toRow(row)),
      myOrdersCount,
      toSign: { count: toSignCount, items: toSign.map((row) => this.toRow(row)) },
    };
  }

  /** Panel "Compras de tu área" del portal: solo para quien puede hacer órdenes. */
  async areaPanel(actor: MuelleActor) {
    if (!canCreateOrder(actor) || !actor.departmentId) return null;
    const areaOpen: Prisma.MuellePurchaseOrderWhereInput = {
      departmentId: actor.departmentId,
      status: { in: MUELLE_OPEN_STATUSES },
    };
    const toSignWhere = this.whereFor(actor, "to_sign");
    const [inProcess, rows, toSign] = await Promise.all([
      this.db.muellePurchaseOrder.count({ where: areaOpen }),
      this.db.muellePurchaseOrder.findMany({
        where: areaOpen,
        select: rowSelect,
        orderBy: { createdAt: "desc" },
        take: 5,
      }),
      toSignWhere ? this.db.muellePurchaseOrder.count({ where: toSignWhere }) : Promise.resolve(0),
    ]);
    return {
      toSign,
      inProcess,
      items: rows.map((row) => ({
        ...this.toRow(row),
        myTurn: signStepFor(actor, row) !== null,
      })),
    };
  }

  async get(actor: MuelleActor, id: string): Promise<MuelleOrderDetail> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: detailSelect,
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");
    if (!this.roles.canViewOrder(actor, order)) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");
    return this.toDetail(actor, order);
  }

  /** La cotización de origen debe ser del actor, estar lista y tener opción elegida. */
  private async assertQuotationReady(actor: MuelleActor, quotationId: string): Promise<void> {
    const quotation = await this.db.muelleQuotation.findUnique({
      where: { id: quotationId },
      select: { requesterId: true, status: true, chosenOptionId: true },
    });
    if (!quotation) throw new HttpError(404, "MUELLE_QUOTATION_NOT_FOUND");
    if (quotation.requesterId !== actor.id) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    if (quotation.status !== "ready" || !quotation.chosenOptionId) {
      throw new HttpError(409, "MUELLE_QUOTATION_INVALID_STATUS");
    }
  }

  /** Valida que el actor puede crear órdenes y devuelve el nombre de su área. */
  private async assertCanCreate(actor: MuelleActor): Promise<string> {
    if (!actor.departmentId) throw new HttpError(400, "MUELLE_DEPARTMENT_REQUIRED");
    if (!canCreateOrder(actor)) throw new HttpError(403, "MUELLE_NOT_ALLOWED");

    const department = await this.db.department.findUnique({
      where: { id: actor.departmentId },
      select: { name: true },
    });
    if (!department) throw new HttpError(400, "MUELLE_DEPARTMENT_REQUIRED");
    return department.name;
  }

  /** Quién firmará la requisición del actor, para mostrarlo (o avisar que falta) antes de enviarla. */
  async route(actor: MuelleActor): Promise<{ head: string[]; purchasing: string[] }> {
    if (!actor.departmentId) return { head: [], purchasing: [] };
    return this.roles.routeFor(actor.departmentId);
  }

  /** Sin quien firme, la requisición se quedaría detenida: se rechaza antes de crearla. */
  private async assertRouteComplete(actor: MuelleActor): Promise<void> {
    const route = await this.route(actor);
    if (!isAreaApprover(actor) && route.head.length === 0) throw new HttpError(409, "MUELLE_NO_AREA_HEAD");
    if (route.purchasing.length === 0) throw new HttpError(409, "MUELLE_NO_PURCHASING");
  }

  async create(actor: MuelleActor, input: MuelleOrderCreateInput): Promise<MuelleOrderDetail> {
    const departmentName = await this.assertCanCreate(actor);
    await this.assertRouteComplete(actor);
    if (input.quotationId) await this.assertQuotationReady(actor, input.quotationId);

    // Los adjuntos viajan en base64: se suben antes de la transacción. Si algo
    // falla, se borran los objetos ya subidos para no dejar huérfanos.
    let committed = false;
    const files = (input.attachments ?? []).map((file) => decodeFile(file));
    const uploaded: UploadedAttachment[] = [];
    try {
      for (const file of files) {
        const key = storageKey("purchase-orders", file.fileName);
        await uploadObject(key, file.buffer, file.mimeType ?? "application/octet-stream");
        uploaded.push({
          key,
          fileName: file.fileName,
          mimeType: file.mimeType,
          sizeBytes: file.buffer.length,
        });
      }

      const order = await withSerializable(this.db, (tx) =>
        this.insertOrder(tx, actor, input, uploaded)
      );
      committed = true;

      await this.announceCreated(actor, order, departmentName);
      return this.get(actor, order.id);
    } catch (err) {
      // Solo se limpian los objetos si la orden NO llegó a la base; después del
      // commit los adjuntos pertenecen a la orden.
      if (!committed) {
        await Promise.all(uploaded.map((file) => deleteObject(file.key).catch(() => undefined)));
      }
      throw err;
    }
  }

  /**
   * Inserta la orden dentro de la transacción. Si viene de una cotización, la
   * liga en el mismo commit; el UPDATE exige `ready`, así dos envíos simultáneos
   * no crean dos órdenes para la misma cotización.
   */
  private async insertOrder(
    tx: Prisma.TransactionClient,
    actor: MuelleActor,
    input: MuelleOrderCreateInput,
    uploaded: UploadedAttachment[]
  ): Promise<{ id: string; folio: string; status: string }> {
    const folio = await this.nextFolio(tx);
    const created = await tx.muellePurchaseOrder.create({
      data: {
        folio,
        requesterId: actor.id,
        departmentId: actor.departmentId!,
        priority: input.priority,
        expenseType: input.expenseType,
        requiredDate: input.requiredDate ? new Date(`${input.requiredDate}T12:00:00`) : null,
        supplier: input.supplier?.trim() || null,
        justification: input.justification,
        urgencyReason: input.urgencyReason?.trim() || null,
        ticketRef: input.ticketRef?.trim() || null,
        total: totalOf(input.items),
        status: initialStatusFor(actor),
        items: {
          create: input.items.map((item) => ({
            product: item.product,
            sku: item.sku?.trim() || null,
            quantity: item.quantity,
            unit: item.unit,
            unitPrice: item.unitPrice ?? null,
          })),
        },
        attachments: {
          create: uploaded.map((file) => ({
            fileName: file.fileName,
            storageKey: file.key,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
          })),
        },
        signatures: {
          create: creationSignatures(actor).map((signature) => ({
            ...signature,
            personId: actor.id,
          })),
        },
      },
      select: { id: true, folio: true, status: true },
    });

    await this.catalog.upsertMany(tx, input.items);

    if (input.quotationId) {
      const linked = await tx.muelleQuotation.updateMany({
        where: { id: input.quotationId, requesterId: actor.id, status: "ready" },
        data: { status: "ordered", purchaseOrderId: created.id },
      });
      if (linked.count !== 1) throw new HttpError(409, "MUELLE_QUOTATION_INVALID_STATUS");
    }
    return created;
  }

  /** Notificaciones de una orden recién creada (después del commit). */
  private async announceCreated(
    actor: MuelleActor,
    order: { id: string; folio: string; status: string },
    departmentName: string
  ): Promise<void> {
    const base = {
      id: order.id,
      folio: order.folio,
      requesterId: actor.id,
      requesterName: actor.name,
      departmentId: actor.departmentId!,
      departmentName,
      status: order.status,
    };

    await this.notifier.notify("created", base);
    if (isAreaApprover(actor)) {
      await this.notifier.notify("approved", base);
    }
  }

  async approve(actor: MuelleActor, id: string, comment?: string): Promise<MuelleOrderDetail> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: { id: true, folio: true, status: true, requesterId: true, departmentId: true },
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");

    const step = this.assertCanSign(actor, order);
    const nextStatus = MUELLE_NEXT_STATUS[order.status as MuelleStatus];
    if (!nextStatus) throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");

    // v3: Compras no autoriza sin una cotización elegida; su firma guarda la mejor opción.
    let signatureComment = comment?.trim() || null;
    if (order.status === "pending_purchasing") {
      const chosen = await this.chosenPurchaseQuote(id);
      if (!chosen) throw new HttpError(409, "MUELLE_QUOTE_REQUIRED");
      signatureComment = bestOptionText(chosen.supplierName, decimalToNumber(chosen.totalPrice) ?? 0);
    }

    await withSerializable(this.db, async (tx) => {
      const updated = await tx.muellePurchaseOrder.updateMany({
        where: { id, status: order.status },
        data: { status: nextStatus },
      });
      if (updated.count === 0) throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
      await tx.muellePurchaseOrderSignature.create({
        data: {
          orderId: id,
          step,
          action: "approved",
          personId: actor.id,
          comment: signatureComment,
        },
      });
    });

    const detail = await this.get(actor, id);
    await this.notifier.notify("approved", this.notifyPayload(detail));
    return detail;
  }

  async reject(actor: MuelleActor, id: string, comment: string): Promise<MuelleOrderDetail> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: { id: true, folio: true, status: true, requesterId: true, departmentId: true },
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");

    const step = this.assertCanSign(actor, order);
    if (!comment.trim()) throw new HttpError(400, "MUELLE_COMMENT_REQUIRED");

    await withSerializable(this.db, async (tx) => {
      const updated = await tx.muellePurchaseOrder.updateMany({
        where: { id, status: order.status },
        data: { status: "rejected" },
      });
      if (updated.count === 0) throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
      await tx.muellePurchaseOrderSignature.create({
        data: {
          orderId: id,
          step,
          action: "rejected",
          personId: actor.id,
          comment: comment.trim(),
        },
      });
    });

    const detail = await this.get(actor, id);
    await this.notifier.notify("rejected", this.notifyPayload(detail));
    return detail;
  }

  async fulfill(actor: MuelleActor, id: string, input: MuelleFulfillInput): Promise<MuelleOrderDetail> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: { status: true },
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");
    if (!actor.isPurchasing) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    if (order.status !== "authorized") throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");

    // v3: proveedor y monto salen de la cotización elegida al comprar.
    const chosen = await this.chosenPurchaseQuote(id);
    const purchaseOrderNumber = input.purchaseOrderNumber.trim();

    await withSerializable(this.db, async (tx) => {
      const updated = await tx.muellePurchaseOrder.updateMany({
        where: { id, status: "authorized" },
        data: {
          status: "fulfilled",
          purchaseOrderNumber,
          ...(chosen ? { supplier: chosen.supplierName, total: chosen.totalPrice } : {}),
        },
      });
      if (updated.count === 0) throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
      await tx.muellePurchaseOrderSignature.create({
        data: {
          orderId: id,
          step: "fulfilled",
          action: "fulfilled",
          personId: actor.id,
          comment: input.comment?.trim() || `Nº de OC ${purchaseOrderNumber}`,
        },
      });
    });

    const detail = await this.get(actor, id);
    await this.notifier.notify("fulfilled", this.notifyPayload(detail));
    return detail;
  }

  async cancel(actor: MuelleActor, id: string, comment?: string): Promise<MuelleOrderDetail> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: { id: true, requesterId: true, status: true },
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");
    if (order.requesterId !== actor.id) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    if (!MUELLE_OPEN_STATUSES.includes(order.status as MuelleStatus)) {
      throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
    }

    await withSerializable(this.db, async (tx) => {
      const updated = await tx.muellePurchaseOrder.updateMany({
        where: { id, status: order.status },
        data: { status: "cancelled" },
      });
      if (updated.count === 0) throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
      await tx.muellePurchaseOrderSignature.create({
        data: {
          orderId: id,
          step: "solicitante",
          action: "cancelled",
          personId: actor.id,
          comment: comment?.trim() || null,
        },
      });
    });

    const detail = await this.get(actor, id);
    await this.notifier.notify("cancelled", this.notifyPayload(detail));
    return detail;
  }

  /** Cotización elegida de la orden (v3), si ya hay una. */
  private async chosenPurchaseQuote(orderId: string) {
    return this.db.muellePurchaseQuote.findFirst({
      where: { purchaseOrderId: orderId, chosen: true },
      select: { supplierName: true, totalPrice: true },
    });
  }

  /** Compras cotiza solo mientras la orden está en `pending_purchasing`. */
  private async assertCanQuote(actor: MuelleActor, id: string): Promise<void> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: { status: true, departmentId: true },
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");
    if (!actor.isPurchasing) throw new HttpError(403, "MUELLE_NOT_ALLOWED");
    if (!canManagePurchaseQuotes(actor, order)) {
      throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
    }
  }

  /**
   * v3: Compras agrega una cotización. Si el proveedor no está en el catálogo se
   * agrega solo; si está inactivo, no se puede cotizar. La primera queda elegida.
   */
  async addPurchaseQuote(
    actor: MuelleActor,
    id: string,
    input: MuellePurchaseQuoteCreateInput
  ): Promise<MuelleOrderDetail> {
    await this.assertCanQuote(actor, id);
    const supplierName = input.supplierName.trim();

    await withSerializable(this.db, async (tx) => {
      const existing = await tx.muellePurchaseQuote.count({ where: { purchaseOrderId: id } });
      const found = await tx.muelleSupplier.findUnique({
        where: { name: supplierName },
        select: { id: true, active: true },
      });
      if (found && !found.active) throw new HttpError(409, "MUELLE_SUPPLIER_INACTIVE");
      const supplierId =
        found?.id ?? (await tx.muelleSupplier.create({ data: { name: supplierName }, select: { id: true } })).id;

      await tx.muellePurchaseQuote.create({
        data: {
          purchaseOrderId: id,
          supplierId,
          supplierName,
          totalPrice: round2(input.totalPrice),
          deliveryDays: input.deliveryDays ?? null,
          notes: input.notes?.trim() || null,
          chosen: existing === 0,
        },
      });
    });

    return this.get(actor, id);
  }

  /** v3: Compras elige la mejor cotización; solo una queda elegida. */
  async choosePurchaseQuote(actor: MuelleActor, id: string, quoteId: string): Promise<MuelleOrderDetail> {
    await this.assertCanQuote(actor, id);
    await withSerializable(this.db, async (tx) => {
      const quote = await tx.muellePurchaseQuote.findFirst({
        where: { id: quoteId, purchaseOrderId: id },
        select: { id: true },
      });
      if (!quote) throw new HttpError(404, "MUELLE_QUOTE_NOT_FOUND");
      await tx.muellePurchaseQuote.updateMany({ where: { purchaseOrderId: id }, data: { chosen: false } });
      await tx.muellePurchaseQuote.update({ where: { id: quoteId }, data: { chosen: true } });
    });
    return this.get(actor, id);
  }

  /** v3: Compras quita una cotización; si era la elegida, la primera restante pasa a elegida. */
  async removePurchaseQuote(actor: MuelleActor, id: string, quoteId: string): Promise<MuelleOrderDetail> {
    await this.assertCanQuote(actor, id);
    await withSerializable(this.db, async (tx) => {
      const quote = await tx.muellePurchaseQuote.findFirst({
        where: { id: quoteId, purchaseOrderId: id },
        select: { id: true, chosen: true },
      });
      if (!quote) throw new HttpError(404, "MUELLE_QUOTE_NOT_FOUND");
      await tx.muellePurchaseQuote.delete({ where: { id: quoteId } });
      if (quote.chosen) {
        const next = await tx.muellePurchaseQuote.findFirst({
          where: { purchaseOrderId: id },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        });
        if (next) await tx.muellePurchaseQuote.update({ where: { id: next.id }, data: { chosen: true } });
      }
    });
    return this.get(actor, id);
  }

  /** v3: el área confirma que recibió lo comprado (`fulfilled` → `received`). */
  async confirmReceipt(actor: MuelleActor, id: string, comment?: string): Promise<MuelleOrderDetail> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id },
      select: { id: true, status: true, requesterId: true, departmentId: true },
    });
    if (!order) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");
    if (!canConfirmReceipt(actor, order)) {
      throw new HttpError(order.status === "fulfilled" ? 403 : 409, order.status === "fulfilled" ? "MUELLE_NOT_ALLOWED" : "MUELLE_ORDER_INVALID_STATE");
    }

    await withSerializable(this.db, async (tx) => {
      const updated = await tx.muellePurchaseOrder.updateMany({
        where: { id, status: "fulfilled" },
        data: { status: "received", receivedAt: new Date() },
      });
      if (updated.count === 0) throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
      await tx.muellePurchaseOrderSignature.create({
        data: {
          orderId: id,
          step: "received",
          action: "received",
          personId: actor.id,
          comment: comment?.trim() || null,
        },
      });
    });

    const detail = await this.get(actor, id);
    await this.notifier.notify("received", this.notifyPayload(detail));
    return detail;
  }

  /** Descarga de una cotización adjunta, solo para quien puede ver la orden. */
  async attachment(
    actor: MuelleActor,
    orderId: string,
    attachmentId: string
  ): Promise<{ buffer: Buffer; fileName: string; mimeType: string | null }> {
    const order = await this.db.muellePurchaseOrder.findUnique({
      where: { id: orderId },
      select: {
        requesterId: true,
        departmentId: true,
        status: true,
        attachments: {
          where: { id: attachmentId },
          select: { fileName: true, storageKey: true, mimeType: true },
        },
      },
    });
    if (!order || order.attachments.length === 0) {
      throw new HttpError(404, "MUELLE_ATTACHMENT_NOT_FOUND");
    }
    if (!this.roles.canViewOrder(actor, order)) throw new HttpError(404, "MUELLE_ORDER_NOT_FOUND");

    const attachment = order.attachments[0];
    const buffer = await downloadObject(attachment.storageKey);
    return { buffer, fileName: attachment.fileName, mimeType: attachment.mimeType };
  }

  private whereFor(
    actor: MuelleActor,
    view: "mine" | "to_sign" | "all",
    query?: string
  ): Prisma.MuellePurchaseOrderWhereInput | null {
    const q = query?.trim();
    const search: Prisma.MuellePurchaseOrderWhereInput | undefined = q
      ? {
          OR: [
            { folio: { contains: q, mode: "insensitive" } },
            { supplier: { contains: q, mode: "insensitive" } },
            { justification: { contains: q, mode: "insensitive" } },
            { requester: { name: { contains: q, mode: "insensitive" } } },
            { department: { name: { contains: q, mode: "insensitive" } } },
          ],
        }
      : undefined;

    let scope: Prisma.MuellePurchaseOrderWhereInput;

    if (view === "mine") {
      scope = { requesterId: actor.id };
    } else if (view === "to_sign") {
      const OR: Prisma.MuellePurchaseOrderWhereInput[] = [];
      if (isAreaApprover(actor) && actor.departmentId) {
        OR.push({ status: "pending_head", departmentId: actor.departmentId });
      }
      if (actor.isPurchasing) OR.push({ status: { in: ["pending_purchasing", "pending_direction"] } });
      if (OR.length === 0) return null;
      scope = { OR };
    } else if (actor.isAdmin || actor.isPurchasing || actor.isDirection) {
      scope = {};
    } else {
      const OR: Prisma.MuellePurchaseOrderWhereInput[] = [{ requesterId: actor.id }];
      if (isAreaApprover(actor) && actor.departmentId) OR.push({ departmentId: actor.departmentId });
      scope = { OR };
    }

    return search ? { AND: [scope, search] } : scope;
  }

  private assertCanSign(
    actor: MuelleActor,
    order: { status: string; departmentId: string }
  ): string {
    if (!MUELLE_OPEN_STATUSES.includes(order.status as MuelleStatus)) {
      throw new HttpError(409, "MUELLE_ORDER_INVALID_STATE");
    }
    const step = signStepFor(actor, order);
    if (!step) throw new HttpError(403, "MUELLE_NOT_YOUR_SIGNATURE");
    return step;
  }

  private async nextFolio(tx: Prisma.TransactionClient): Promise<string> {
    const rows = await tx.$queryRaw<{ next: number }[]>`
      SELECT COALESCE(MAX(CAST(SUBSTRING("folio" FROM 4) AS INTEGER)), 0) + 1 AS "next"
      FROM "muelle_purchase_orders"
      WHERE "folio" ~ '^OC-[0-9]+$'
    `;
    return folioOf(Number(rows[0]?.next ?? 1));
  }

  private toRow(row: RowRecord): MuelleOrderRow {
    return {
      id: row.id,
      folio: row.folio,
      requesterId: row.requesterId,
      requesterName: row.requester.name,
      departmentId: row.departmentId,
      departmentName: row.department.name,
      priority: row.priority as MuelleOrderRow["priority"],
      expenseType: row.expenseType,
      requiredDate: row.requiredDate,
      supplier: row.supplier,
      ticketRef: row.ticketRef,
      total: decimalToNumber(row.total) ?? 0,
      status: row.status as MuelleStatus,
      firstProduct: row.items[0]?.product ?? "",
      itemsCount: row._count.items,
      createdAt: row.createdAt,
    };
  }

  private toDetail(actor: MuelleActor, row: DetailRecord): MuelleOrderDetail {
    const myStep = signStepFor(actor, row);
    const items: MuelleOrderItemRow[] = row.items.map((item) => {
      const unitPrice = decimalToNumber(item.unitPrice);
      const quantity = decimalToNumber(item.quantity) ?? 0;
      return {
        id: item.id,
        product: item.product,
        sku: item.sku,
        quantity,
        unit: item.unit,
        unitPrice,
        amount: unitPrice === null ? null : round2(unitPrice * quantity),
      };
    });

    const signatures: MuelleSignatureRow[] = row.signatures.map((signature) => ({
      id: signature.id,
      step: signature.step,
      action: signature.action,
      personId: signature.personId,
      personName: signature.person.name,
      comment: signature.comment,
      createdAt: signature.createdAt,
    }));

    const attachments: MuelleAttachmentRow[] = row.attachments.map((attachment) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      createdAt: attachment.createdAt,
    }));

    return {
      ...this.toRow(row),
      justification: row.justification,
      urgencyReason: row.urgencyReason,
      costCenter: row.department.muelleBudget?.costCenter ?? null,
      budget: decimalToNumber(row.department.muelleBudget?.budget),
      items,
      signatures,
      attachments,
      canSign: myStep !== null,
      canFulfill: this.roles.canFulfill(actor, row),
      canCancel: this.roles.canCancel(actor, row),
      myStep,
      quotation: row.quotation,
      purchaseQuotes: row.purchaseQuotes.map((quote) => ({
        id: quote.id,
        supplierName: quote.supplierName,
        totalPrice: decimalToNumber(quote.totalPrice) ?? 0,
        deliveryDays: quote.deliveryDays,
        notes: quote.notes,
        chosen: quote.chosen,
        fileName: quote.fileName,
        createdAt: quote.createdAt,
      })),
      purchaseOrderNumber: row.purchaseOrderNumber,
      receivedAt: row.receivedAt,
      canQuote: canManagePurchaseQuotes(actor, row),
      canConfirmReceipt: canConfirmReceipt(actor, row),
    };
  }

  private notifyPayload(detail: MuelleOrderDetail) {
    return {
      id: detail.id,
      folio: detail.folio,
      requesterId: detail.requesterId,
      requesterName: detail.requesterName,
      departmentId: detail.departmentId,
      departmentName: detail.departmentName,
      status: detail.status,
    };
  }
}
