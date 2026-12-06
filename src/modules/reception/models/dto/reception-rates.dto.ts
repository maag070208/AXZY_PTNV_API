import { z, registry } from "@core/swagger/registry";
import { TableQuerySchema, paginatedTableResponseSchema } from "@core/swagger/table.dto";
import { isValidDateKey } from "@core/utils/timezone";
import { CURRENCIES } from "../entity/reception.entity";
import { WAITLIST_STATUSES } from "../entity/reception-rates.entity";

const DateKey = z.string().refine((value) => isValidDateKey(value), { message: "INVALID_DATE" });
const CurrencySchema = z.enum(CURRENCIES);
const Money = z.number().min(0).max(9_999_999.99);
const Ref = z.object({ id: z.string(), name: z.string() });

// ── Políticas de cancelación ────────────────────────────────────────────────

const PolicyFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullish(),
  /** `null` = no reembolsable (no hay ventana de cancelación gratuita). */
  freeCancellationHours: z.number().int().min(0).max(8760).nullish(),
  refundPercent: z.number().int().min(0).max(100).optional(),
  penaltyNights: z.number().int().min(0).max(60).optional(),
  noShowNights: z.number().int().min(0).max(60).optional(),
  active: z.boolean().optional(),
};

export const PolicyCreateDto = registry.register("ReceptionPolicyInput", z.object(PolicyFields));
export const PolicyUpdateDto = registry.register("ReceptionPolicyUpdate", z.object(PolicyFields).partial());

export const PolicySnapshotSchema = registry.register(
  "ReceptionPolicySnapshot",
  z.object({
    name: z.string(),
    freeCancellationHours: z.number().nullable(),
    refundPercent: z.number(),
    penaltyNights: z.number(),
    noShowNights: z.number(),
  })
);

export const PolicySchema = registry.register(
  "ReceptionPolicy",
  PolicySnapshotSchema.extend({
    id: z.string(),
    description: z.string().nullable(),
    active: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
);

// ── Tarifas ─────────────────────────────────────────────────────────────────

const RateFields = {
  name: z.string().trim().min(1).max(120),
  roomTypeId: z.string().min(1),
  currency: CurrencySchema,
  nightlyRate: Money,
  weekendRate: Money.nullish(),
  startDate: DateKey,
  endDate: DateKey,
  minNights: z.number().int().min(1).max(60).optional(),
  priority: z.number().int().min(-1000).max(1000).optional(),
  cancellationPolicyId: z.string().min(1).nullish(),
  active: z.boolean().optional(),
};

export const RateCreateDto = registry.register("ReceptionRateInput", z.object(RateFields));
export const RateUpdateDto = registry.register("ReceptionRateUpdate", z.object(RateFields).partial());

export const RateSchema = registry.register(
  "ReceptionRate",
  z.object({
    id: z.string(),
    name: z.string(),
    roomType: Ref,
    currency: CurrencySchema,
    nightlyRate: z.number(),
    weekendRate: z.number().nullable(),
    startDate: z.string(),
    endDate: z.string(),
    minNights: z.number(),
    priority: z.number(),
    policy: Ref.nullable(),
    active: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
);
export const RateTableResponseSchema = paginatedTableResponseSchema(RateSchema, "ReceptionRateTableResponse");

// ── Paquetes ────────────────────────────────────────────────────────────────

const PackageFields = {
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(1000).nullish(),
  includes: z.string().trim().max(1000).nullish(),
  roomTypeId: z.string().min(1),
  currency: CurrencySchema,
  price: Money,
  nights: z.number().int().min(1).max(60),
  startDate: DateKey,
  endDate: DateKey,
  cancellationPolicyId: z.string().min(1).nullish(),
  active: z.boolean().optional(),
};

export const PackageCreateDto = registry.register("ReceptionPackageInput", z.object(PackageFields));
export const PackageUpdateDto = registry.register("ReceptionPackageUpdate", z.object(PackageFields).partial());

export const PackageSchema = registry.register(
  "ReceptionPackage",
  z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    includes: z.string().nullable(),
    roomType: Ref,
    currency: CurrencySchema,
    price: z.number(),
    nights: z.number(),
    startDate: z.string(),
    endDate: z.string(),
    policy: Ref.nullable(),
    active: z.boolean(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
);
export const PackageTableResponseSchema = paginatedTableResponseSchema(
  PackageSchema,
  "ReceptionPackageTableResponse"
);

// ── Cupos ───────────────────────────────────────────────────────────────────

const QuotaFields = {
  roomTypeId: z.string().min(1),
  startDate: DateKey,
  endDate: DateKey,
  maxRooms: z.number().int().min(0).max(10_000),
  notes: z.string().trim().max(500).nullish(),
};

export const QuotaCreateDto = registry.register("ReceptionQuotaInput", z.object(QuotaFields));
export const QuotaUpdateDto = registry.register("ReceptionQuotaUpdate", z.object(QuotaFields).partial());

export const QuotaSchema = registry.register(
  "ReceptionQuota",
  z.object({
    id: z.string(),
    roomType: Ref,
    startDate: z.string(),
    endDate: z.string(),
    maxRooms: z.number(),
    notes: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
);

// ── Ajustes ─────────────────────────────────────────────────────────────────

export const SettingsDto = registry.register(
  "ReceptionSettingsInput",
  z.object({
    occupancyAlertPercent: z.number().int().min(1).max(100),
    waitlistHoldMinutes: z.number().int().min(1).max(120),
  })
);

export const SettingsSchema = registry.register(
  "ReceptionSettings",
  z.object({
    occupancyAlertPercent: z.number(),
    waitlistHoldMinutes: z.number(),
    updatedAt: z.string(),
  })
);

// ── Cotización y cancelación ────────────────────────────────────────────────

export const QuoteQuerySchema = z.object({
  roomTypeId: z.string().min(1),
  arrivalDate: DateKey,
  departureDate: DateKey,
  adults: z.coerce.number().int().min(1).max(20).optional(),
  children: z.coerce.number().int().min(0).max(20).optional(),
  /** Al editar una reserva: no se cuenta a sí misma como vendida. */
  excludeReservationId: z.string().uuid().optional(),
});

const NightSchema = z.object({ date: z.string(), amount: z.number() });

export const QuoteSchema = registry.register(
  "ReceptionQuote",
  z.object({
    available: z.boolean(),
    soldOutNight: z.string().optional(),
    nights: z.number(),
    rates: z.array(
      z.object({
        rateId: z.string(),
        name: z.string(),
        currency: CurrencySchema,
        total: z.number(),
        nightly: z.array(NightSchema),
        minNights: z.number(),
        minNightsOk: z.boolean(),
        policy: PolicySnapshotSchema.nullable(),
      })
    ),
    packages: z.array(
      z.object({
        packageId: z.string(),
        name: z.string(),
        currency: CurrencySchema,
        price: z.number(),
        nights: z.number(),
        includes: z.string().nullable(),
        policy: PolicySnapshotSchema.nullable(),
      })
    ),
  })
);

export const CancellationQuoteSchema = registry.register(
  "ReceptionCancellationQuote",
  z.object({
    policy: PolicySnapshotSchema.nullable(),
    withinFreeWindow: z.boolean(),
    penaltyAmount: z.number(),
    refundSuggested: z.number(),
    currency: CurrencySchema,
  })
);

export const PricingSchema = registry.register(
  "ReservationPricing",
  z.object({
    source: z.enum(["RATE", "PACKAGE", "MANUAL"]),
    rateId: z.string().nullable(),
    packageId: z.string().nullable(),
    name: z.string().nullable(),
    currency: CurrencySchema,
    nights: z.array(NightSchema),
    total: z.number(),
  })
);

// ── Lista de espera ─────────────────────────────────────────────────────────

export const WaitlistCreateDto = registry.register(
  "ReceptionWaitlistInput",
  z.object({
    roomTypeId: z.string().min(1),
    arrivalDate: DateKey,
    departureDate: DateKey,
    guestName: z.string().trim().min(1).max(160),
    guestPhone: z.string().trim().max(40).nullish(),
    guestEmail: z.string().trim().email().max(160).nullish(),
    adults: z.number().int().min(1).max(20).optional(),
    children: z.number().int().min(0).max(20).optional(),
    notes: z.string().trim().max(1000).nullish(),
  })
);

export const WaitlistSchema = registry.register(
  "ReceptionWaitlistEntry",
  z.object({
    id: z.string(),
    status: z.enum(WAITLIST_STATUSES),
    roomType: Ref,
    arrivalDate: z.string(),
    departureDate: z.string(),
    nights: z.number(),
    guestName: z.string(),
    guestPhone: z.string().nullable(),
    guestEmail: z.string().nullable(),
    adults: z.number(),
    children: z.number(),
    notes: z.string().nullable(),
    reservation: z.object({ id: z.string(), folio: z.string(), status: z.string() }).nullable(),
    offerExpiresAt: z.string().nullable(),
    createdAt: z.string(),
  })
);
export const WaitlistTableResponseSchema = paginatedTableResponseSchema(
  WaitlistSchema,
  "ReceptionWaitlistTableResponse"
);

// ── Pronóstico ──────────────────────────────────────────────────────────────

export const ForecastSchema = registry.register(
  "ReceptionOccupancyForecast",
  z.object({
    threshold: z.number(),
    days: z.array(
      z.object({
        date: z.string(),
        sold: z.number(),
        capacity: z.number(),
        percent: z.number(),
        alert: z.boolean(),
      })
    ),
  })
);

export const RatesTableQuerySchema = TableQuerySchema;
