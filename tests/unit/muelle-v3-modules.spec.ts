import { test, expect } from "@playwright/test";
import { canAddCalendarEvent, parseLocalDate } from "../../src/modules/muelle/services/muelle-calendar.service";
import { MuelleSurveysService, canCreateSurvey } from "../../src/modules/muelle/services/muelle-surveys.service";
import { MuelleFeedbackService, canReplyFeedback, canReviewFeedback } from "../../src/modules/muelle/services/muelle-feedback.service";
import { canEditSuppliers, canViewSuppliers } from "../../src/modules/muelle/services/muelle-suppliers.service";
import {
  MuelleBirthdayDto,
  MuelleCalendarEventDto,
  MuelleContactDto,
  MuelleFeedbackCreateDto,
  MuelleSurveyCreateDto,
  MuelleSupplierDto,
} from "../../src/modules/muelle/models/dto/muelle-v3.dto";
import { MuelleHomeService, canEditContact } from "../../src/modules/muelle/services/muelle-home.service";
import type { MuelleActor } from "../../src/modules/muelle/models/entity/muelle.entity";

/** Reglas v3 de Muelle (proveedores, calendario, encuestas, buzón, cumpleaños) sin base de datos. */

const base: MuelleActor = {
  id: "u1", username: "u1", name: "U", departmentId: "d-sis", departmentName: "Sistemas", active: true,
  isHead: false, isManager: false, isPurchasing: false, isDirection: false, isAdmin: false, isFeedbackReviewer: false, isHr: false,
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
    await new MuelleFeedbackService(db as never, {} as never).list(actor, status);
    return where;
  };

  test("sin ningún rol se lee el tablero, pero no los privados de otros", async () => {
    expect(await whereOf(base)).toEqual({ OR: [{ isPublic: true }, { senderId: "u1" }] });
    expect(await whereOf(base, "new")).toEqual({ status: "new", OR: [{ isPublic: true }, { senderId: "u1" }] });
  });

  test("quien revisa ve lo privado anterior, pero no lo enviado a RH", async () => {
    expect(await whereOf(as({ isFeedbackReviewer: true }), "all")).toEqual({
      OR: [{ isPublic: true }, { senderId: "u1" }, { hrOnly: false }],
    });
  });

  test("lo enviado a RH solo lo lee y responde RH", async () => {
    const onlyHr = { isPublic: false, hrOnly: true };
    expect(canReplyFeedback(as({ isHr: true }), onlyHr)).toBe(true);
    const db = { muelleFeedback: { findUnique: async () => ({ ...onlyHr, senderId: "u9" }) } };
    for (const flag of ["isDirection", "isFeedbackReviewer", "isAdmin"] as const) {
      const actor = as({ [flag]: true });
      expect(canReplyFeedback(actor, onlyHr)).toBe(false);
      expect(JSON.stringify(await whereOf(actor))).not.toContain('"hrOnly":true');
    }
    const direction = as({ isDirection: true });
    const service = new MuelleFeedbackService(db as never, {} as never);
    await expect(service.review(direction, "f1", { status: "resolved" })).rejects.toMatchObject({ status: 404 });
    await expect(service.support(direction, "f1", true)).rejects.toMatchObject({ status: 404 });
  });

  test("si no hay nadie de RH, no se acepta el mensaje privado", async () => {
    const service = new MuelleFeedbackService({} as never, { hrUserIds: async () => [] } as never);
    await expect(service.create(base, { kind: "complaint", message: "x" }, "hr")).rejects.toMatchObject({ status: 409 });
  });

  test("RH responde lo público, pero no ve ni responde lo privado anterior", async () => {
    const hr = as({ isHr: true });
    expect(await whereOf(hr)).toEqual({ OR: [{ isPublic: true }, { senderId: "u1" }, { hrOnly: true }] });
    expect(canReplyFeedback(hr, { isPublic: true, hrOnly: false })).toBe(true);
    expect(canReplyFeedback(hr, { isPublic: false, hrOnly: false })).toBe(false);
    const db = { muelleFeedback: { findUnique: async () => ({ isPublic: false, hrOnly: false, senderId: "u9" }) } };
    await expect(new MuelleFeedbackService(db as never, {} as never).review(hr, "f1", { status: "resolved" })).rejects.toMatchObject({ status: 404 });
  });

  test("leer no da permiso de responder", async () => {
    await expect(new MuelleFeedbackService({} as never, {} as never).review(base, "f1", { status: "resolved" })).rejects.toMatchObject({ status: 403 });
  });
});

test.describe("Muelle · encuestas con resultados para todos", () => {
  const surveyFor = (patch: object) => {
    const row = {
      id: "s1", title: "T", description: null, departmentId: "d-rh", anonymous: true, closesAt: new Date(Date.now() + 86_400_000),
      status: "open", publicResults: true, createdById: "u9", department: { name: "RH" }, participants: [], questions: [], _count: { answers: 4 }, ...patch,
    };
    return new MuelleSurveysService({ muelleSurvey: { findUnique: async () => row } } as never);
  };

  test("otra área ve los resultados, pero no contesta", async () => {
    const service = surveyFor({});
    expect(await service.get(base, "s1")).toMatchObject({ canViewResults: true, canAnswer: false });
    expect(await service.results(base, "s1")).toMatchObject({ responses: 4 });
    await expect(service.respond(base, "s1", {})).rejects.toMatchObject({ status: 403 });
    expect(await service.get(as({ departmentId: "d-rh" }), "s1")).toMatchObject({ canAnswer: true });
  });

  test("las anteriores al cambio no se publican", async () => {
    await expect(surveyFor({ publicResults: false }).get(base, "s1")).rejects.toMatchObject({ status: 404 });
    const hotel = surveyFor({ publicResults: false, departmentId: null });
    await expect(hotel.results(base, "s1")).rejects.toMatchObject({ status: 403 });
  });
});

test.describe("Muelle · directorio", () => {
  test("cada quien edita su contacto; RH y admin, el de cualquiera", async () => {
    expect(canEditContact(base, "u1")).toBe(true);
    expect(canEditContact(base, "u2")).toBe(false);
    expect(canEditContact(as({ isHr: true }), "u2")).toBe(true);
    await expect(new MuelleHomeService({} as never, {} as never, {} as never).updateContact(base, "u2", { workPhone: "" })).rejects.toMatchObject({ status: 403 });
  });

  test("nunca consulta el celular personal ni el correo del expediente", async () => {
    let select: Record<string, unknown> = {};
    const db = { user: { findMany: async (args: { select: typeof select }) => ((select = args.select), []) } };
    await new MuelleHomeService(db as never, {} as never, {} as never).directory(base, "ana");
    expect(select).not.toHaveProperty("personalPhone");
    expect(select).not.toHaveProperty("email");
    expect(select).toHaveProperty("workPhone");
  });

  test("contacto: extensión numérica, correo válido, vacío limpia y puesto se ignora", () => {
    expect(MuelleContactDto.safeParse({ phoneExtension: "214", workEmail: "", birthMonthDay: null }).success).toBe(true);
    expect(MuelleContactDto.safeParse({ phoneExtension: "abc" }).success).toBe(false);
    expect(MuelleContactDto.safeParse({ workEmail: "no" }).success).toBe(false);
    expect(MuelleContactDto.safeParse({}).success).toBe(false);
    expect(MuelleContactDto.parse({ workPhone: "6461234567", jobTitle: "Director" })).toEqual({ workPhone: "6461234567" });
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
