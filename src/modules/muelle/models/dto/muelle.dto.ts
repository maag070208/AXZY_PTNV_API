import { z } from "zod";

/** Valores canónicos de Muelle (el front los traduce). */
export const MUELLE_KINDS = ["Manual", "Procedimiento", "Política", "Guía", "Formato"] as const;
export const MUELLE_PRIORITIES = ["Baja", "Media", "Alta", "Urgente"] as const;
export const MUELLE_EXPENSE_TYPES = ["Operativo", "Capex", "Mantenimiento"] as const;
export const MUELLE_QUOTATION_STATUSES = [
  "requested",
  "in_review",
  "ready",
  "ordered",
  "cancelled",
] as const;
export type MuelleQuotationStatus = (typeof MUELLE_QUOTATION_STATUSES)[number];

export const MUELLE_STATUSES = [
  "pending_head",
  "pending_purchasing",
  "pending_direction",
  "authorized",
  "fulfilled",
  "received",
  "rejected",
  "cancelled",
] as const;

export type MuelleKind = (typeof MUELLE_KINDS)[number];
export type MuellePriority = (typeof MUELLE_PRIORITIES)[number];
export type MuelleExpenseType = (typeof MUELLE_EXPENSE_TYPES)[number];
export type MuelleStatus = (typeof MUELLE_STATUSES)[number];

const MuelleKindSchema = z.enum(MUELLE_KINDS);
const MuellePrioritySchema = z.enum(MUELLE_PRIORITIES);
const MuelleExpenseTypeSchema = z.enum(MUELLE_EXPENSE_TYPES);

/** Archivo en base64 SIN el prefijo `data:` (el navegador lo quita). */
const Base64FileSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().max(160).nullish(),
  base64: z.string().min(1),
});

export type MuelleFileInput = z.infer<typeof Base64FileSchema>;

/** Imagen de un aviso en base64 sin prefijo `data:`; el tipo y el tamaño se validan al decodificar. */
const AnnouncementImageSchema = z.object({
  base64: z.string().min(1),
  name: z.string().trim().min(1).max(255),
  mime: z.string().trim().min(1).max(50),
  width: z.number().int().min(1).max(100_000).nullish(),
  height: z.number().int().min(1).max(100_000).nullish(),
});
export type MuelleAnnouncementImageInput = z.infer<typeof AnnouncementImageSchema>;

/** Lista de avisos: búsqueda, pestaña, área y página (todo opcional). */
export const MuelleAnnouncementListDto = z.object({
  q: z.string().trim().max(120).optional(),
  scope: z.enum(["all", "pinned", "hotel", "mine"]).default("all"),
  departmentId: z.string().trim().min(1).max(64).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(5).max(50).default(20),
});

export const MuelleAnnouncementCreateDto = z.object({
  title: z.string().trim().min(1).max(160),
  body: z.string().trim().min(1).max(5000),
  pinned: z.boolean().optional(),
  departmentId: z.string().nullish(),
  image: AnnouncementImageSchema.nullish(),
});
export type MuelleAnnouncementCreateInput = z.infer<typeof MuelleAnnouncementCreateDto>;

export const MuelleAnnouncementUpdateDto = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    body: z.string().trim().min(1).max(5000).optional(),
    pinned: z.boolean().optional(),
    departmentId: z.string().nullish(),
    /** Objeto = reemplaza; null = quita; ausente = no toca. */
    image: AnnouncementImageSchema.nullish(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "EMPTY_UPDATE" });
export type MuelleAnnouncementUpdateInput = z.infer<typeof MuelleAnnouncementUpdateDto>;

export const MuelleManualCreateDto = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(400).nullish(),
  kind: MuelleKindSchema,
  departmentId: z.string().nullish(),
  isPublic: z.boolean().optional(),
  file: Base64FileSchema,
});
export type MuelleManualCreateInput = z.infer<typeof MuelleManualCreateDto>;

export const MuelleManualUpdateDto = z
  .object({
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(400).nullish(),
    kind: MuelleKindSchema.optional(),
    isPublic: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "EMPTY_UPDATE" });
export type MuelleManualUpdateInput = z.infer<typeof MuelleManualUpdateDto>;

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => !Number.isNaN(Date.parse(`${value}T12:00:00`)), { message: "INVALID_DATE" });

export const MuelleQuotationItemDto = z.object({
  product: z.string().trim().min(1).max(200),
  quantity: z.coerce.number().positive().max(1_000_000),
  unit: z.string().trim().min(1).max(30),
  notes: z.string().trim().max(300).nullish(),
});

export const MuelleQuotationCreateDto = z.object({
  items: z.array(MuelleQuotationItemDto).min(1).max(50),
  neededBy: isoDate.nullish(),
  details: z.string().trim().max(2000).nullish(),
  suggestedSupplier: z.string().trim().max(120).nullish(),
});
export type MuelleQuotationCreateInput = z.infer<typeof MuelleQuotationCreateDto>;

export const MuelleQuotationOptionItemDto = z.object({
  quotationItemId: z.string().min(1),
  unitPrice: z.coerce.number().min(0).max(100_000_000),
  notes: z.string().trim().max(300).nullish(),
});

export const MuelleQuotationOptionDto = z
  .object({
  supplier: z.string().trim().min(1).max(120),
  /** Con `items` el total se calcula en servidor; sin ellos es obligatorio. */
  totalPrice: z.coerce.number().min(0).max(100_000_000).optional(),
  items: z.array(MuelleQuotationOptionItemDto).min(1).max(50).optional(),
  deliveryDays: z.coerce.number().int().min(0).max(3650).nullish(),
  notes: z.string().trim().max(500).nullish(),
  file: Base64FileSchema.nullish(),
  })
  .refine((v) => v.items !== undefined || v.totalPrice !== undefined, {
    path: ["totalPrice"],
    message: "TOTAL_OR_ITEMS_REQUIRED",
  });
export type MuelleQuotationOptionInput = z.infer<typeof MuelleQuotationOptionDto>;

export const MuelleQuotationChooseDto = z.object({
  optionId: z.string().min(1),
});

export const MuelleOrderItemDto = z.object({
  product: z.string().trim().min(1).max(200),
  sku: z.string().trim().max(60).nullish(),
  quantity: z.coerce.number().positive().max(1_000_000),
  unit: z.string().trim().min(1).max(30),
  unitPrice: z.coerce.number().min(0).max(100_000_000).nullish(),
});
export type MuelleOrderItemInput = z.infer<typeof MuelleOrderItemDto>;

export const MuelleOrderCreateDto = z
  .object({
    priority: MuellePrioritySchema,
    expenseType: MuelleExpenseTypeSchema,
    requiredDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .refine((value) => !Number.isNaN(Date.parse(`${value}T12:00:00`)), {
        message: "INVALID_DATE",
      })
      .nullish(),
    supplier: z.string().trim().max(160).nullish(),
    justification: z.string().trim().min(1).max(2000),
    urgencyReason: z.string().trim().max(1000).nullish(),
    ticketRef: z.string().trim().max(80).nullish(),
    /** Cotización de origen: la orden la liga y la marca como convertida. */
    quotationId: z.string().min(1).nullish(),
    items: z.array(MuelleOrderItemDto).min(1).max(100),
    attachments: z.array(Base64FileSchema).max(5).optional(),
  })
  .superRefine((value, ctx) => {
    const high = value.priority === "Alta" || value.priority === "Urgente";
    if (high && !value.urgencyReason?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["urgencyReason"],
        message: "URGENCY_REASON_REQUIRED",
      });
    }
  });
export type MuelleOrderCreateInput = z.infer<typeof MuelleOrderCreateDto>;

export const MuelleOrderCommentDto = z.object({
  comment: z.string().trim().max(500).optional(),
});
export type MuelleOrderCommentInput = z.infer<typeof MuelleOrderCommentDto>;

export const MuelleOrderRejectDto = z.object({
  comment: z.string().trim().min(1).max(500),
});
export type MuelleOrderRejectInput = z.infer<typeof MuelleOrderRejectDto>;

/** v3: Compras agrega una cotización dentro de la requisición. */
export const MuellePurchaseQuoteCreateDto = z.object({
  supplierName: z.string().trim().min(1).max(120),
  totalPrice: z.number().positive().max(999_999_999_999),
  deliveryDays: z.number().int().min(0).max(365).nullable().optional(),
  notes: z.string().trim().max(500).optional(),
});
export type MuellePurchaseQuoteCreateInput = z.infer<typeof MuellePurchaseQuoteCreateDto>;

/** v3: Compras registra el Nº de OC al comprar; proveedor y monto salen de la cotización elegida. */
export const MuelleFulfillDto = z.object({
  purchaseOrderNumber: z.string().trim().min(1).max(60),
  comment: z.string().trim().max(500).optional(),
});
export type MuelleFulfillInput = z.infer<typeof MuelleFulfillDto>;

export const MuellePersonRolesDto = z
  .object({
    isHead: z.boolean().optional(),
    isManager: z.boolean().optional(),
    isPurchasing: z.boolean().optional(),
    isDirection: z.boolean().optional(),
    isAdmin: z.boolean().optional(),
    isFeedbackReviewer: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "EMPTY_UPDATE" });
export type MuellePersonRolesInput = z.infer<typeof MuellePersonRolesDto>;

export const MuelleDepartmentBudgetDto = z.object({
  costCenter: z.string().trim().max(80).nullish(),
  budget: z.coerce.number().min(0).max(1_000_000_000).nullish(),
});
export type MuelleDepartmentBudgetInput = z.infer<typeof MuelleDepartmentBudgetDto>;
