import { z, registry } from "@core/swagger/registry";
import { paginatedTableResponseSchema } from "@core/swagger/table.dto";
import { isValidDateKey } from "@core/utils/timezone";
import { CURRENCIES, PAYMENT_METHODS, RESERVATION_STATUSES } from "../entity/reception.entity";
import { NIGHT_AUDIT_STATUSES } from "../entity/reception-audit.entity";

const DateKey = z.string().refine((value) => isValidDateKey(value), { message: "INVALID_DATE" });
const Ref = z.object({ id: z.string(), name: z.string() });

// ── Entrada ─────────────────────────────────────────────────────────────────

export const NightAuditCloseDto = registry.register(
  "ReceptionNightAuditCloseInput",
  z.object({
    date: DateKey,
    notes: z.string().trim().max(1000).nullish(),
    /** Pasa a NO_SHOW (con la política de F4) las llegadas del día sin check-in. */
    markNoShows: z.boolean().optional(),
  })
);

export const NightAuditReopenDto = registry.register(
  "ReceptionNightAuditReopenInput",
  z.object({ reason: z.string().trim().min(3).max(500) })
);

export const PrecheckQuerySchema = z.object({
  date: DateKey.optional(),
  markNoShows: z.enum(["true", "false"]).optional(),
});

export const KpiQuerySchema = z.object({ from: DateKey, to: DateKey });

export const GuestQuerySchema = z.object({ q: z.string().trim().default("") });

// ── Salida ──────────────────────────────────────────────────────────────────

const MethodAmountSchema = z.object({
  method: z.enum(PAYMENT_METHODS),
  currency: z.enum(CURRENCIES),
  amount: z.number(),
});

export const DailyMetricsSchema = registry.register(
  "ReceptionDailyMetrics",
  z.object({
    date: z.string(),
    roomsAvailable: z.number(),
    roomsSold: z.number(),
    occupancy: z.number(),
    roomRevenue: z.number(),
    otherRevenue: z.number(),
    otherByType: z.record(z.string(), z.number()),
    adr: z.number(),
    revpar: z.number(),
    usdRate: z.number().nullable(),
    payments: z.array(MethodAmountSchema),
    refunds: z.array(MethodAmountSchema),
    arrivals: z.number(),
    departures: z.number(),
    walkIns: z.number(),
    noShows: z.number(),
    cancellations: z.number(),
    byRoomType: z.array(z.object({ roomType: z.string(), roomsSold: z.number(), roomRevenue: z.number() })),
    byChannel: z.array(
      z.object({
        channel: z.string(),
        reservations: z.number(),
        roomsSold: z.number(),
        roomRevenue: z.number(),
      })
    ),
    byCurrency: z.array(
      z.object({ currency: z.enum(CURRENCIES), roomRevenue: z.number(), otherRevenue: z.number() })
    ),
    provisional: z.boolean(),
  })
);

const IssueSchema = z.object({
  code: z.string(),
  count: z.number(),
  items: z.array(z.record(z.string(), z.unknown())),
  date: z.string().optional(),
});

export const NightAuditPrecheckSchema = registry.register(
  "ReceptionNightAuditPrecheck",
  z.object({
    date: z.string(),
    canClose: z.boolean(),
    blockers: z.array(IssueSchema),
    warnings: z.array(IssueSchema),
    metrics: DailyMetricsSchema,
  })
);

export const NightAuditDetailSchema = registry.register(
  "ReceptionNightAuditDetail",
  z.object({
    id: z.string(),
    folio: z.string(),
    businessDate: z.string(),
    status: z.enum(NIGHT_AUDIT_STATUSES),
    closedBy: Ref,
    closedAt: z.string(),
    notes: z.string().nullable(),
    reopenedBy: Ref.nullable(),
    reopenedAt: z.string().nullable(),
    reopenReason: z.string().nullable(),
    metrics: DailyMetricsSchema,
    cashSessions: z.array(
      z.object({
        folio: z.string(),
        user: Ref,
        expectedMxn: z.number(),
        countedMxn: z.number().nullable(),
        expectedUsd: z.number(),
        countedUsd: z.number().nullable(),
      })
    ),
  })
);

export const NightAuditRowSchema = registry.register(
  "ReceptionNightAuditRow",
  z.object({
    id: z.string(),
    folio: z.string(),
    businessDate: z.string(),
    status: z.enum(NIGHT_AUDIT_STATUSES),
    closedBy: Ref,
    closedAt: z.string(),
    roomsSold: z.number().nullable(),
    occupancy: z.number().nullable(),
    roomRevenue: z.number().nullable(),
    totalPayments: z.number().nullable(),
  })
);
export const NightAuditTableResponseSchema = paginatedTableResponseSchema(
  NightAuditRowSchema,
  "ReceptionNightAuditTableResponse"
);

export const BusinessDaySchema = registry.register(
  "ReceptionBusinessDay",
  z.object({ date: z.string(), closed: z.boolean(), auditId: z.string().optional() })
);

export const KpiReportSchema = registry.register(
  "ReceptionKpiReport",
  z.object({
    from: z.string(),
    to: z.string(),
    days: z.array(DailyMetricsSchema),
    totals: z.object({
      roomsAvailable: z.number(),
      roomsSold: z.number(),
      occupancy: z.number(),
      roomRevenue: z.number(),
      otherRevenue: z.number(),
      adr: z.number(),
      revpar: z.number(),
      arrivals: z.number(),
      departures: z.number(),
      noShows: z.number(),
      cancellations: z.number(),
      walkIns: z.number(),
      avgLengthOfStay: z.number(),
    }),
    byRoomType: z.array(
      z.object({ roomType: z.string(), roomsSold: z.number(), roomRevenue: z.number(), adr: z.number() })
    ),
    byChannel: z.array(z.object({ channel: z.string(), reservations: z.number(), roomRevenue: z.number() })),
    payments: z.array(MethodAmountSchema),
    forecast: z.array(
      z.object({ date: z.string(), sold: z.number(), capacity: z.number(), percent: z.number() })
    ),
  })
);

export const GuestHistorySchema = registry.register(
  "ReceptionGuestHistory",
  z.array(
    z.object({
      key: z.string(),
      guestName: z.string(),
      guestEmail: z.string().nullable(),
      guestPhone: z.string().nullable(),
      stays: z.number(),
      nights: z.number(),
      totalSpent: z.number(),
      lastStay: z.string().nullable(),
      reservations: z.array(
        z.object({
          id: z.string(),
          folio: z.string(),
          status: z.enum(RESERVATION_STATUSES),
          arrivalDate: z.string(),
          departureDate: z.string(),
          room: z.string().nullable(),
          totalAmount: z.number(),
          currency: z.enum(CURRENCIES),
          balance: z.number(),
        })
      ),
    })
  )
);
