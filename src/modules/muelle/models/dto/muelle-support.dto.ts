import { z } from "zod";
import { Base64FileSchema } from "./muelle.dto";

/** Apoyo al personal: objetivos, acciones de mejora y puntos. */
export const SUPPORT_STATUSES = ["pending", "in_review", "approved", "returned"] as const;
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];

const MAX_POINTS = 1000;

/** Día `AAAA-MM-DD` que existe en el calendario (el 31 de febrero no). */
const Day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "DATE_FORMAT")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00.000Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "DATE_FORMAT");

export const SupportSettingsDto = z.object({
  quarterGoal: z.number().int().min(1).max(100_000).nullable(),
  rewards: z.string().trim().max(1000).nullable(),
});
export type SupportSettingsInput = z.infer<typeof SupportSettingsDto>;

export const SupportGoalDto = z
  .object({
    title: z.string().trim().min(1).max(200),
    startsOn: Day,
    endsOn: Day,
    userId: z.string().min(1).nullish(),
    departmentId: z.string().min(1).nullish(),
  })
  .refine((goal) => Boolean(goal.userId) !== Boolean(goal.departmentId), { message: "GOAL_ONE_TARGET" })
  .refine((goal) => goal.endsOn >= goal.startsOn, { message: "GOAL_PERIOD" });
export type SupportGoalInput = z.infer<typeof SupportGoalDto>;

export const SupportActionDto = z.object({
  userId: z.string().min(1),
  goalId: z.string().min(1).nullish(),
  description: z.string().trim().min(1).max(500),
  points: z.number().int().min(1).max(MAX_POINTS),
  dueOn: Day.nullish(),
});
export type SupportActionInput = z.infer<typeof SupportActionDto>;

export const SupportSubmitDto = z.object({
  note: z.string().trim().max(1000).nullish(),
  file: Base64FileSchema.nullish(),
});
export type SupportSubmitInput = z.infer<typeof SupportSubmitDto>;

/** Regresarla pide un comentario de apoyo; aprobarla no. */
export const SupportReviewDto = z
  .object({ approve: z.boolean(), comment: z.string().trim().max(1000).nullish() })
  .refine((review) => review.approve || Boolean(review.comment), { message: "RETURN_COMMENT_REQUIRED" });
export type SupportReviewInput = z.infer<typeof SupportReviewDto>;

export const SupportAdjustmentDto = z.object({
  points: z
    .number()
    .int()
    .min(-MAX_POINTS)
    .max(MAX_POINTS)
    .refine((value) => value !== 0, "POINTS_NOT_ZERO"),
  reason: z.string().trim().min(3).max(500),
});
export type SupportAdjustmentInput = z.infer<typeof SupportAdjustmentDto>;
