import { z, registry } from "@core/swagger/registry";
import { TableQuerySchema, paginatedTableResponseSchema } from "@core/swagger/table.dto";
import { isValidDateKey } from "@core/utils/timezone";
import { RESERVATION_CHANNELS, RESERVATION_STATUSES } from "../entity/reception.entity";

/** Día de calendario del contrato (`YYYY-MM-DD`, sin hora). */
const DateKey = z
  .string()
  .refine((value) => isValidDateKey(value), { message: "INVALID_DATE" });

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
    nightlyRate: z.number().min(0).max(9_999_999.99),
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
    holdExpiresAt: z.string().nullable(),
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
    }),
    arrivals: z.array(ReservationRowSchema),
    departures: z.array(ReservationRowSchema),
    inHouse: z.array(ReservationRowSchema),
  })
);
