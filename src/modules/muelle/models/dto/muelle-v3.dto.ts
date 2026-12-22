import { z } from "zod";

/** Catálogo de proveedores (v3). */
export const MuelleSupplierDto = z.object({
  name: z.string().trim().min(1).max(120),
  category: z.string().trim().max(80).nullable().optional(),
  contactName: z.string().trim().max(120).nullable().optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.string().trim().email().max(120).or(z.literal("")).nullable().optional(),
  taxId: z.string().trim().max(20).nullable().optional(),
  paymentTerms: z.string().trim().max(120).nullable().optional(),
  notes: z.string().trim().max(500).nullable().optional(),
  active: z.boolean().optional(),
});
export type MuelleSupplierInput = z.infer<typeof MuelleSupplierDto>;

export const MuelleSupplierUpdateDto = MuelleSupplierDto.partial();

/** Calendario de eventos (v3). Fechas: `YYYY-MM-DDTHH:mm` u `YYYY-MM-DD` si es todo el día. */
export const CALENDAR_EVENT_TYPES = ["event", "group", "training", "meeting", "maintenance", "other"] as const;
export type CalendarEventType = (typeof CALENDAR_EVENT_TYPES)[number];

const LocalDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, "DATE_FORMAT");

export const MuelleCalendarEventDto = z
  .object({
    title: z.string().trim().min(1).max(200),
    type: z.enum(CALENDAR_EVENT_TYPES),
    startsAt: LocalDateTime,
    endsAt: LocalDateTime,
    allDay: z.boolean().optional(),
    location: z.string().trim().max(200).nullable().optional(),
    departmentId: z.string().nullable().optional(),
    description: z.string().trim().max(2000).nullable().optional(),
  });
export type MuelleCalendarEventInput = z.infer<typeof MuelleCalendarEventDto>;

export const MuelleCalendarRangeDto = z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

/** Encuestas (v3). */
export const SURVEY_QUESTION_TYPES = ["scale", "option", "text"] as const;

export const MuelleSurveyCreateDto = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(1000).nullable().optional(),
  /** null = para todo el hotel (solo Dirección y admin). */
  departmentId: z.string().nullable().optional(),
  anonymous: z.boolean().optional(),
  closesAt: z.string().regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$/, "DATE_FORMAT"),
  questions: z
    .array(
      z.object({
        text: z.string().trim().min(1).max(500),
        type: z.enum(SURVEY_QUESTION_TYPES),
        options: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
      })
    )
    .min(1)
    .max(30),
});
export type MuelleSurveyCreateInput = z.infer<typeof MuelleSurveyCreateDto>;

export const MuelleSurveyAnswersDto = z.object({
  /** { [questionId]: 1..5 | opción | texto } */
  answers: z.record(z.string(), z.union([z.number(), z.string()])),
});

/** Buzón de quejas y sugerencias (v3). */
export const FEEDBACK_KINDS = ["complaint", "suggestion", "compliment"] as const;
export const FEEDBACK_STATUSES = ["new", "in_review", "resolved"] as const;

export const MuelleFeedbackCreateDto = z.object({
  kind: z.enum(FEEDBACK_KINDS),
  departmentId: z.string().nullable().optional(),
  message: z.string().trim().min(1).max(2000),
  anonymous: z.boolean().optional(),
});
export type MuelleFeedbackCreateInput = z.infer<typeof MuelleFeedbackCreateDto>;

export const MuelleFeedbackReviewDto = z
  .object({
    status: z.enum(FEEDBACK_STATUSES).optional(),
    reply: z.string().trim().max(2000).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: "EMPTY_UPDATE" });

/** Cumpleaños (v3): MM-DD, sin año. */
/** Días máximos por mes; febrero acepta 29 porque el año no se guarda. */
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export const MuelleBirthdayDto = z.object({
  birthMonthDay: z
    .string()
    .regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, "BIRTHDAY_FORMAT")
    .refine((value) => Number(value.slice(3)) <= DAYS_IN_MONTH[Number(value.slice(0, 2)) - 1], "BIRTHDAY_INVALID_DATE")
    .nullable(),
});

const optionalText = (schema: z.ZodString) => schema.or(z.literal("")).nullish();

/** Datos de contacto del directorio. El puesto y el área salen del expediente; el celular personal no se publica. */
export const MuelleContactDto = MuelleBirthdayDto.partial()
  .extend({
    phoneExtension: optionalText(z.string().trim().regex(/^\d{1,10}$/, "INVALID_EXTENSION")),
    workPhone: optionalText(z.string().trim().regex(/^[0-9+()\-\s]{7,20}$/, "INVALID_PHONE")),
    workEmail: optionalText(z.string().trim().email().max(120)),
  })
  .refine((value) => Object.values(value).some((field) => field !== undefined), { message: "EMPTY_UPDATE" });
export type MuelleContactInput = z.infer<typeof MuelleContactDto>;

export const MuelleFeedbackSupportDto = z.object({ supported: z.boolean() });
