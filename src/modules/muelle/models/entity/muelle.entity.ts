import type { MuelleKind, MuellePriority, MuelleStatus } from "../dto/muelle.dto";

/** Persona de Muelle: `User` del sistema + sus banderas de Muelle. */
export interface MuelleActor {
  id: string;
  username: string;
  name: string;
  departmentId: string | null;
  departmentName: string | null;
  active: boolean;
  isHead: boolean;
  isManager: boolean;
  isPurchasing: boolean;
  isDirection: boolean;
  isAdmin: boolean;
  isFeedbackReviewer: boolean;
}

/**
 * Visitante sin sesión del portal: sin área ni roles, así que las reglas de
 * visibilidad de siempre le dejan ver solo avisos y manuales para todo el hotel.
 */
export const MUELLE_GUEST: MuelleActor = {
  id: "",
  username: "",
  name: "",
  departmentId: null,
  departmentName: null,
  active: false,
  isHead: false,
  isManager: false,
  isPurchasing: false,
  isDirection: false,
  isAdmin: false,
  isFeedbackReviewer: false,
};

/** Permisos ya resueltos para el front (el servidor valida igual). */
export interface MuellePermissions {
  canRequest: boolean;
  canCreateOrder: boolean;
  canRequestQuotation: boolean;
  canAttendQuotation: boolean;
  canPublishArea: boolean;
  canPublishAll: boolean;
  canSignHead: boolean;
  canSignPurchasing: boolean;
  canSignDirection: boolean;
  canManage: boolean;
}

export interface MuellePersonRow {
  id: string;
  username: string;
  name: string;
  active: boolean;
  departmentId: string | null;
  departmentName: string | null;
  isHead: boolean;
  isManager: boolean;
  isPurchasing: boolean;
  isDirection: boolean;
  isAdmin: boolean;
  isFeedbackReviewer: boolean;
  /** ADMIN del sistema: es admin de Muelle siempre; la bandera no se lo quita. */
  isSystemAdmin: boolean;
}

export type MuelleAnnouncementScope = "all" | "pinned" | "hotel" | "mine";

export interface MuelleAnnouncementQuery {
  q?: string;
  scope: MuelleAnnouncementScope;
  departmentId?: string;
  page: number;
  pageSize: number;
}

export interface MuelleAnnouncementPage {
  items: MuelleAnnouncementRow[];
  total: number;
  page: number;
  pageSize: number;
  /** Conteo de cada pestaña con la búsqueda actual. */
  counts: { all: number; pinned: number; hotel: number; mine: number };
  /** Áreas con avisos (para filtrar), según la búsqueda y la pestaña. */
  areas: { departmentId: string; name: string; count: number }[];
}

export interface MuelleAnnouncementRow {
  id: string;
  title: string;
  body: string;
  pinned: boolean;
  departmentId: string | null;
  departmentName: string | null;
  authorId: string;
  authorName: string;
  createdAt: Date;
  updatedAt: Date;
  /** Imagen única del aviso (null si no tiene). */
  image: { url: string; name: string; width: number | null; height: number | null } | null;
  canEdit: boolean;
  canDelete: boolean;
}

export interface MuelleManualRow {
  id: string;
  title: string;
  description: string | null;
  kind: MuelleKind;
  isPublic: boolean;
  departmentId: string | null;
  departmentName: string | null;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number;
  authorId: string;
  authorName: string;
  createdAt: Date;
  updatedAt: Date;
  canDelete: boolean;
}

export interface MuelleOrderItemRow {
  id: string;
  product: string;
  sku: string | null;
  quantity: number;
  unit: string;
  unitPrice: number | null;
  amount: number | null;
}

export interface MuelleSignatureRow {
  id: string;
  step: string;
  action: string;
  personId: string;
  personName: string;
  comment: string | null;
  createdAt: Date;
}

export interface MuelleAttachmentRow {
  id: string;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number;
  createdAt: Date;
}

export interface MuelleOrderRow {
  id: string;
  folio: string;
  requesterId: string;
  requesterName: string;
  departmentId: string;
  departmentName: string;
  priority: MuellePriority;
  expenseType: string;
  requiredDate: Date | null;
  supplier: string | null;
  ticketRef: string | null;
  total: number;
  status: MuelleStatus;
  firstProduct: string;
  itemsCount: number;
  createdAt: Date;
}

export interface MuelleOrderDetail extends MuelleOrderRow {
  justification: string;
  urgencyReason: string | null;
  costCenter: string | null;
  budget: number | null;
  items: MuelleOrderItemRow[];
  signatures: MuelleSignatureRow[];
  attachments: MuelleAttachmentRow[];
  canSign: boolean;
  canFulfill: boolean;
  canCancel: boolean;
  /** Paso que le toca firmar a esta persona, si le toca. */
  myStep: string | null;
  /** Cotización de la que nació la orden, si aplica. */
  quotation: { id: string; folio: string } | null;
  /** v3: cotizaciones que Compras captura dentro de la requisición. */
  purchaseQuotes: MuellePurchaseQuoteRow[];
  /** v3: Nº de OC que captura Compras al comprar. */
  purchaseOrderNumber: string | null;
  /** v3: fecha en que el área confirmó la recepción. */
  receivedAt: Date | null;
  /** v3: Compras puede agregar, elegir o quitar cotizaciones. */
  canQuote: boolean;
  /** v3: el área puede confirmar la recepción. */
  canConfirmReceipt: boolean;
}

export interface MuellePurchaseQuoteRow {
  id: string;
  supplierName: string;
  totalPrice: number;
  deliveryDays: number | null;
  notes: string | null;
  chosen: boolean;
  fileName: string | null;
  createdAt: Date;
}

export interface MuelleCatalogRow {
  id: string;
  product: string;
  sku: string | null;
  unit: string;
  supplier: string | null;
  unitPrice: number | null;
}

export interface MuelleDepartmentRow {
  id: string;
  name: string;
  active: boolean;
  costCenter: string | null;
  budget: number | null;
}
