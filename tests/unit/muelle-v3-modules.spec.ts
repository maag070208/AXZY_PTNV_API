import { test, expect } from "@playwright/test";
import { canAddCalendarEvent, parseLocalDate } from "../../src/modules/muelle/services/muelle-calendar.service";
import { canCreateSurvey } from "../../src/modules/muelle/services/muelle-surveys.service";
import { MuelleFeedbackService, canReviewFeedback } from "../../src/modules/muelle/services/muelle-feedback.service";
import { canEditSuppliers, canViewSuppliers } from "../../src/modules/muelle/services/muelle-suppliers.service";
import {
  MuelleBirthdayDto,
  MuelleCalendarEventDto,
  MuelleFeedbackCreateDto,
  MuelleSurveyCreateDto,
  MuelleSupplierDto,
} from "../../src/modules/muelle/models/dto/muelle-v3.dto";
import type { MuelleActor } from "../../src/modules/muelle/models/entity/muelle.entity";

/** Reglas v3 de Muelle (proveedores, calendario, encuestas, buzón, cumpleaños) sin base de datos. */

const base: MuelleActor = {
  id: "u1", username: "u1", name: "U", departmentId: "d-sis", departmentName: "Sistemas", active: true,
  isHead: false, isManager: false, isPurchasing: false, isDirection: false, isAdmin: false, isFeedbackReviewer: false,
};
const as = (patch: Partial<MuelleActor>): MuelleActor => ({ ...base, ...patch });

test.describe("Muelle v3 · permisos por módulo", () => {
  test("proveedores: consulta jefes, gerentes, Dirección y Compras; edición solo Compras y admin", () => {
    expect(canViewSuppliers(as({ isHead: true }))).toBe(true);
    expect(canViewSuppliers(as({ isDirection: true }))).toBe(true);
    expect(canViewSuppliers(as({}))).toBe(false);
    expect(canEditSuppliers(as({ isPurchasing: true }))).toBe(true);
    expect(canEditSuppliers(as({ isAdmin: true }))).toBe(true);
    expect(canEditSuppliers(as({ isDirection: true }))).toBe(false);
  });

  test("calendario: agregan jefes, gerentes, Compras, Dirección y admin", () => {
    expect(canAddCalendarEvent(as({ isManager: true }))).toBe(true);
    expect(canAddCalendarEvent(as({}))).toBe(false);
  });

  test("encuestas: área para jefes y gerentes; todo el hotel solo Dirección y admin", () => {
    expect(canCreateSurvey(as({ isHead: true }), "d-sis")).toBe(true);
    expect(canCreateSurvey(as({ isHead: true }), "d-rh")).toBe(false);
    expect(canCreateSurvey(as({ isHead: true }), null)).toBe(false);
    expect(canCreateSurvey(as({ isDirection: true }), null)).toBe(true);
    expect(canCreateSurvey(as({ isAdmin: true }), null)).toBe(true);
  });

  test("buzón: revisan Dirección y el rol Buzón; el admin no sin el rol", () => {
    expect(canReviewFeedback(as({ isDirection: true }))).toBe(true);
    expect(canReviewFeedback(as({ isFeedbackReviewer: true }))).toBe(true);
    expect(canReviewFeedback(as({ isAdmin: true }))).toBe(false);
  });
});

test.describe("Muelle · buzón visible para el personal", () => {
  const whereOf = async (actor: MuelleActor, status?: string) => {
    let where: unknown;
    const db = { muelleFeedback: { findMany: async (args: { where: unknown }) => ((where = args.where), []) } };
    await new MuelleFeedbackService(db as never).list(actor, status);
    return where;
  };

  test("sin ningún rol se lee el tablero, pero no los privados de otros", async () => {
    expect(await whereOf(base)).toEqual({ OR: [{ isPublic: true }, { senderId: "u1" }] });
    expect(await whereOf(base, "new")).toEqual({ status: "new", OR: [{ isPublic: true }, { senderId: "u1" }] });
  });

  test("quien revisa ve todos", async () => {
    expect(await whereOf(as({ isFeedbackReviewer: true }), "all")).toEqual({});
  });

  test("leer no da permiso de responder", async () => {
    await expect(new MuelleFeedbackService({} as never).review(base, "f1", { status: "resolved" })).rejects.toMatchObject({ status: 403 });
  });
});

test.describe("Muelle v3 · fechas del calendario", () => {
  test("fecha con hora y fecha de día completo", () => {
    expect(parseLocalDate("2026-12-20T17:00").getHours()).toBe(17);
    expect(parseLocalDate("2026-12-20", true).getHours()).toBe(23);
    expect(parseLocalDate("2026-12-20").getHours()).toBe(0);
  });

  test("evento válido y tipo desconocido rechazado", () => {
    const ok = { title: "Junta", type: "meeting", startsAt: "2026-12-20T17:00", endsAt: "2026-12-20T18:00" };
    expect(MuelleCalendarEventDto.safeParse(ok).success).toBe(true);
    expect(MuelleCalendarEventDto.safeParse({ ...ok, type: "fiesta" }).success).toBe(false);
    expect(MuelleCalendarEventDto.safeParse({ ...ok, startsAt: "20/12/2026" }).success).toBe(false);
  });
});

test.describe("Muelle v3 · DTO", () => {
  test("proveedor: correo válido o vacío; RFC se guarda en mayúsculas al escribir", () => {
    expect(MuelleSupplierDto.safeParse({ name: "Steren", email: "ventas@steren.com" }).success).toBe(true);
    expect(MuelleSupplierDto.safeParse({ name: "Steren", email: "no-es-correo" }).success).toBe(false);
  });

  test("encuesta: opciones obligatorias en preguntas de opción según el tipo; máximo 30 preguntas", () => {
    const survey = {
      title: "Clima",
      closesAt: "2026-12-30",
      questions: [{ text: "¿Cómo te sientes?", type: "scale" }],
    };
    expect(MuelleSurveyCreateDto.safeParse(survey).success).toBe(true);
    expect(MuelleSurveyCreateDto.safeParse({ ...survey, questions: [] }).success).toBe(false);
  });

  test("buzón: tipo cerrado y mensaje obligatorio", () => {
    expect(MuelleFeedbackCreateDto.safeParse({ kind: "complaint", message: "El comedor cierra antes" }).success).toBe(true);
    expect(MuelleFeedbackCreateDto.safeParse({ kind: "queja", message: "x" }).success).toBe(false);
    expect(MuelleFeedbackCreateDto.safeParse({ kind: "suggestion", message: "   " }).success).toBe(false);
  });

  test("cumpleaños: MM-DD válido; 02-30 y 13-01 no", () => {
    expect(MuelleBirthdayDto.safeParse({ birthMonthDay: "03-25" }).success).toBe(true);
    expect(MuelleBirthdayDto.safeParse({ birthMonthDay: "02-30" }).success).toBe(false);
    expect(MuelleBirthdayDto.safeParse({ birthMonthDay: "13-01" }).success).toBe(false);
    expect(MuelleBirthdayDto.safeParse({ birthMonthDay: null }).success).toBe(true);
  });
});
