import { z, registry } from "@core/swagger/registry";
import { TableQuerySchema, paginatedTableResponseSchema } from "@core/swagger/table.dto";
import { isValidDateKey } from "@core/utils/timezone";
import { PolicySnapshotSchema, PricingSchema } from "./reception-rates.dto";
import {
  CASH_SESSION_STATUSES,
  CHARGE_TYPES,
  CURRENCIES,
  PAYMENT_METHODS,
  RESERVATION_CHANNELS,
  RESERVATION_EVENT_TYPES,
  RESERVATION_STATUSES,
} from "../entity/reception.entity";

/** Día de calendario del contrato (`YYYY-MM-DD`, sin hora). */
const DateKey = z
  .string()
  .refine((value) => isValidDateKey(value), { message: "INVALID_DATE" });

export const CurrencySchema = z.enum(CURRENCIES);
export const PaymentMethodSchema = z.enum(PAYMENT_METHODS);
export const ChargeTypeSchema = z.enum(CHARGE_TYPES);

/** Monto de dinero capturado; la regla de centavos/positivo la valida el servicio. */
const MoneyInput = z.number().min(-9_999_999.99).max(9_999_999.99);

export const PaymentDto = registry.register(
  "ReceptionPaymentInput",
  z.object({
    method: PaymentMethodSchema,
    amount: MoneyInput,
    currency: CurrencySchema,
    reference: z.string().trim().max(120).nullish(),
  })
);

export const ReservationStatusSchema = z.enum(RESERVATION_STATUSES);
export const ReservationChannelSchema = z.enum(RESERVATION_CHANNELS);

export const ReservationCreateDto = registry.register(
  "ReservationCreateInput",
  z.object({
    guestName: z.string().trim().min(1).max(160),
    guestEmail: z.string().trim().email().max(160).nullish(),
    guestPhone: z.string().trim().max(40).nullish(),
    guestDocument: z.string().trim().max(60).nullish(),
    adults: z.number().int().min(1).max(20).optional(),
    children: z.number().int().min(0).max(20).optional(),
    arrivalDate: DateKey,
    departureDate: DateKey,
    roomTypeId: z.string().min(1).nullish(),
    roomId: z.string().min(1).nullish(),
    holdMinutes: z.number().int().min(1).max(120).nullish(),
    /** Tarifa manual; se ignora con `rateId`/`packageId` (el precio lo calcula el API). */
    nightlyRate: z.number().min(0).max(9_999_999.99).optional(),
    rateId: z.string().min(1).nullish(),
    packageId: z.string().min(1).nullish(),
    currency: CurrencySchema.optional(),
    channel: ReservationChannelSchema.nullish(),
    notes: z.string().trim().max(1000).nullish(),
  })
);

export const ReservationUpdateDto = registry.register(
  "ReservationUpdateInput",
  ReservationCreateDto.partial()
);

export const ReservationCheckInDto = registry.register(
  "ReservationCheckInInput",
  z.object({ roomId: z.string().min(1).nullish() })
);

export const ReservationHoldDto = registry.register(
  "ReservationHoldInput",
  z.object({
    roomId: z.string().min(1),
    minutes: z.number().int().min(1).max(120).optional(),
  })
);

export const ReservationCancelDto = registry.register(
  "ReservationCancelInput",
  z.object({ reason: z.string().trim().max(500).nullish() })
);

export const CompanionDto = registry.register(
  "ReservationCompanionInput",
  z.object({
    fullName: z.string().trim().min(1).max(160),
    document: z.string().trim().max(60).nullish(),
    isMinor: z.boolean().optional(),
  })
);

export const WalkInDto = registry.register(
  "ReservationWalkInInput",
  z.object({
    guestName: z.string().trim().min(1).max(160),
    guestPhone: z.string().trim().max(40).nullish(),
    guestEmail: z.string().trim().email().max(160).nullish(),
    guestDocument: z.string().trim().max(60).nullish(),
    adults: z.number().int().min(1).max(20),
    children: z.number().int().min(0).max(20),
    departureDate: DateKey,
    roomId: z.string().min(1),
    nightlyRate: z.number().min(0).max(9_999_999.99).optional(),
    rateId: z.string().min(1).nullish(),
    packageId: z.string().min(1).nullish(),
    currency: CurrencySchema.optional(),
    notes: z.string().trim().max(1000).nullish(),
    companions: z.array(CompanionDto).max(40).optional(),
    payment: PaymentDto.optional(),
  })
);

export const NoShowDto = registry.register(
  "ReservationNoShowInput",
  z.object({ reason: z.string().trim().max(500).nullish() })
);

export const MoveRoomDto = registry.register(
  "ReservationMoveRoomInput",
  z.object({
    roomId: z.string().min(1),
    reason: z.string().trim().max(500).nullish(),
  })
);

export const EarlyCheckInDto = registry.register(
  "ReservationEarlyCheckInInput",
  z.object({
    enabled: z.boolean(),
    chargeAmount: z.number().min(0).max(9_999_999.99).optional(),
  })
);

export const LateCheckoutDto = registry.register(
  "ReservationLateCheckoutInput",
  z.object({
    time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "INVALID_TIME" })
      .nullable(),
    chargeAmount: z.number().min(0).max(9_999_999.99).optional(),
  })
);

export const ReservationGuestSchema = registry.register(
  "ReservationGuest",
  z.object({
    id: z.string(),
    reservationId: z.string(),
    fullName: z.string(),
    document: z.string().nullable(),
    isMinor: z.boolean(),
    createdAt: z.string(),
  })
);

export const ReservationEventSchema = registry.register(
  "ReservationEvent",
  z.object({
    id: z.string(),
    type: z.enum(RESERVATION_EVENT_TYPES),
    detail: z.unknown().nullable(),
    actor: z.object({ id: z.string(), name: z.string() }).nullable(),
    createdAt: z.string(),
  })
);

export const ReservationPassSchema = registry.register(
  "ReservationPass",
  z.object({
    code: z.string(),
    folio: z.string(),
    validFrom: z.string(),
    validTo: z.string(),
  })
);

export const ReservationRoomRefSchema = registry.register(
  "ReservationRoomRef",
  z.object({ id: z.string(), number: z.string(), type: z.string() })
);

export const ReservationTypeRefSchema = registry.register(
  "ReservationTypeRef",
  z.object({ id: z.string(), name: z.string() })
);

export const ReservationRowSchema = registry.register(
  "ReservationRow",
  z.object({
    id: z.string(),
    folio: z.string(),
    status: ReservationStatusSchema,
    guestName: z.string(),
    guestEmail: z.string().nullable(),
    guestPhone: z.string().nullable(),
    adults: z.number(),
    children: z.number(),
    arrivalDate: z.string(),
    departureDate: z.string(),
    nights: z.number(),
    nightlyRate: z.number(),
    totalAmount: z.number(),
    currency: CurrencySchema,
    balance: z.number(),
    room: ReservationRoomRefSchema.nullable(),
    roomType: ReservationTypeRefSchema.nullable(),
    createdAt: z.string(),
  })
);

export const ReservationDetailSchema = registry.register(
  "ReservationDetail",
  ReservationRowSchema.extend({
    guestDocument: z.string().nullable(),
    channel: ReservationChannelSchema.nullable(),
    notes: z.string().nullable(),
    createdBy: z.object({ id: z.string(), name: z.string() }).nullable(),
    checkedInAt: z.string().nullable(),
    checkedOutAt: z.string().nullable(),
    cancelledAt: z.string().nullable(),
    cancelReason: z.string().nullable(),
    passCode: z.string().nullable(),
    earlyCheckIn: z.boolean(),
    lateCheckOutTime: z.string().nullable(),
    noShowAt: z.string().nullable(),
    noShowReason: z.string().nullable(),
    guests: z.array(ReservationGuestSchema),
    holdExpiresAt: z.string().nullable(),
    rate: ReservationTypeRefSchema.nullable(),
    package: ReservationTypeRefSchema.nullable(),
    pricing: PricingSchema.nullable(),
    cancellationPolicy: PolicySnapshotSchema.nullable(),
    updatedAt: z.string(),
  })
);

export const ReservedTableQuerySchema = TableQuerySchema;

export const ReservationTableResponseSchema = paginatedTableResponseSchema(
  ReservationRowSchema,
  "ReservationTableResponse"
);

export const RoomTypeOptionSchema = registry.register(
  "ReceptionRoomTypeOption",
  z.object({
    id: z.string(),
    name: z.string(),
    capacity: z.number(),
  })
);

export const AvailableRoomSchema = registry.register(
  "ReceptionAvailableRoom",
  z.object({
    id: z.string(),
    number: z.string(),
    type: ReservationTypeRefSchema,
    zone: z.object({ id: z.string(), name: z.string() }),
    capacity: z.number(),
  })
);

// ── Cuenta, cobros y caja (Fase 2) ───────────────────────────────────────────

export const ChargeDto = registry.register(
  "ReceptionChargeInput",
  z.object({
    type: ChargeTypeSchema,
    description: z.string().trim().min(1).max(200),
    quantity: z.number().int().min(1).max(1000).optional(),
    unitAmount: MoneyInput,
  })
);

export const ChargeVoidDto = registry.register(
  "ReceptionChargeVoidInput",
  z.object({ reason: z.string().trim().min(1).max(500) })
);

export const RefundDto = registry.register(
  "ReceptionRefundInput",
  z.object({
    method: PaymentMethodSchema,
    amount: MoneyInput,
    currency: CurrencySchema,
    reason: z.string().trim().min(1).max(500),
  })
);

export const TaxProfileDto = registry.register(
  "ReceptionTaxProfileInput",
  z.object({
    rfc: z.string().trim().min(1).max(20),
    legalName: z.string().trim().min(1).max(200),
    taxRegime: z.string().trim().min(1).max(120),
    cfdiUse: z.string().trim().min(1).max(120),
    zipCode: z.string().trim().min(1).max(10),
    email: z.string().trim().email().max(160).nullish(),
  })
);

export const CashOpenDto = registry.register(
  "ReceptionCashOpenInput",
  z.object({
    usdRate: z.number().max(1_000_000),
    openingMxn: z.number().max(9_999_999.99).optional(),
    openingUsd: z.number().max(9_999_999.99).optional(),
    notes: z.string().trim().max(500).nullish(),
  })
);

export const CashCloseDto = registry.register(
  "ReceptionCashCloseInput",
  z.object({
    countedMxn: z.number().max(99_999_999.99),
    countedUsd: z.number().max(99_999_999.99),
    differenceReason: z.string().trim().max(500).nullish(),
  })
);

const UserRefSchema = z.object({ id: z.string(), name: z.string() });

export const TaxProfileSchema = registry.register(
  "ReceptionTaxProfile",
  z.object({
    id: z.string(),
    reservationId: z.string(),
    rfc: z.string(),
    legalName: z.string(),
    taxRegime: z.string(),
    cfdiUse: z.string(),
    zipCode: z.string(),
    email: z.string().nullable(),
    updatedAt: z.string(),
  })
);

export const ReservationAccountSchema = registry.register(
  "ReservationAccount",
  z.object({
    reservationId: z.string(),
    folio: z.string(),
    currency: CurrencySchema,
    lodging: z.number(),
    charges: z.array(
      z.object({
        id: z.string(),
        type: ChargeTypeSchema,
        description: z.string(),
        quantity: z.number(),
        unitAmount: z.number(),
        amount: z.number(),
        createdAt: z.string(),
        createdBy: UserRefSchema,
        voidedAt: z.string().nullable(),
        voidReason: z.string().nullable(),
        voidedBy: UserRefSchema.nullable(),
      })
    ),
    payments: z.array(
      z.object({
        id: z.string(),
        folio: z.string(),
        method: PaymentMethodSchema,
        amount: z.number(),
        currency: CurrencySchema,
        exchangeRate: z.number(),
        appliedAmount: z.number(),
        reference: z.string().nullable(),
        createdAt: z.string(),
        createdBy: UserRefSchema,
        cashSessionFolio: z.string().nullable(),
        refunds: z.array(
          z.object({
            id: z.string(),
            method: PaymentMethodSchema,
            amount: z.number(),
            currency: CurrencySchema,
            appliedAmount: z.number(),
            reason: z.string(),
            createdAt: z.string(),
            createdBy: UserRefSchema,
          })
        ),
      })
    ),
    totals: z.object({
      charges: z.number(),
      paid: z.number(),
      refunded: z.number(),
      balance: z.number(),
    }),
    taxProfile: TaxProfileSchema.nullable(),
  })
);

export const CashSessionSummarySchema = registry.register(
  "ReceptionCashSessionSummary",
  z.object({
    id: z.string(),
    folio: z.string(),
    status: z.enum(CASH_SESSION_STATUSES),
    user: UserRefSchema,
    usdRate: z.number(),
    openingMxn: z.number(),
    openingUsd: z.number(),
    openedAt: z.string(),
    closedAt: z.string().nullable(),
    totals: z.object({
      cashMxn: z.number(),
      cashUsd: z.number(),
      cardMxn: z.number(),
      cardUsd: z.number(),
      transferMxn: z.number(),
      transferUsd: z.number(),
      refundsCashMxn: z.number(),
      refundsCashUsd: z.number(),
    }),
    expectedMxn: z.number(),
    expectedUsd: z.number(),
    countedMxn: z.number().nullable(),
    countedUsd: z.number().nullable(),
    differenceMxn: z.number().nullable(),
    differenceUsd: z.number().nullable(),
    differenceReason: z.string().nullable(),
    notes: z.string().nullable(),
    movements: z
      .array(
        z.object({
          kind: z.enum(["PAYMENT", "REFUND"]),
          folio: z.string(),
          reservationFolio: z.string(),
          guestName: z.string(),
          method: PaymentMethodSchema,
          amount: z.number(),
          currency: CurrencySchema,
          at: z.string(),
        })
      )
      .optional(),
  })
);

export const CashSessionTableResponseSchema = paginatedTableResponseSchema(
  CashSessionSummarySchema,
  "CashSessionTableResponse"
);

export const ReceptionDashboardSchema = registry.register(
  "ReceptionDashboard",
  z.object({
    date: z.string(),
    counts: z.object({
      arrivals: z.number(),
      departures: z.number(),
      inHouse: z.number(),
      availableRooms: z.number(),
      occupiedRooms: z.number(),
      totalRooms: z.number(),
      cleaningRooms: z.number(),
      readyRooms: z.number(),
      balanceDue: z.number(),
    }),
    cashSession: CashSessionSummarySchema.nullable(),
    waitlist: z.object({ waiting: z.number(), offered: z.number() }),
    occupancyAlert: z.object({ date: z.string(), percent: z.number() }).nullable(),
    businessDay: z.object({ date: z.string(), closed: z.boolean() }),
    arrivals: z.array(ReservationRowSchema),
    departures: z.array(ReservationRowSchema),
    inHouse: z.array(ReservationRowSchema),
    rooms: z.array(
      z.object({
        id: z.string(),
        number: z.string(),
        type: z.string(),
        zone: z.string(),
        status: z.string(),
        reservation: z
          .object({
            id: z.string(),
            folio: z.string(),
            guestName: z.string(),
            departureDate: z.string(),
          })
          .nullable(),
      })
    ),
    housekeeping: z.array(
      z.object({
        id: z.string(),
        roomNumber: z.string(),
        status: z.string(),
        cleaningType: z.string(),
        assignedTo: z.object({ id: z.string(), name: z.string() }).nullable(),
      })
    ),
  })
);
