import { test, expect } from "@playwright/test";
import { MuelleSupportService, canReviewSupport, canViewSupport, quarterStart } from "../../src/modules/muelle/services/muelle-support.service";
import {
  SupportActionDto,
  SupportAdjustmentDto,
  SupportGoalDto,
  SupportReviewDto,
} from "../../src/modules/muelle/models/dto/muelle-support.dto";
import type { MuelleActor } from "../../src/modules/muelle/models/entity/muelle.entity";

/** Apoyo al personal: quién ve, quién aprueba y cuándo se suman puntos, sin base de datos. */

const base: MuelleActor = {
  id: "emp", username: "emp", name: "Ana", departmentId: "d-rec", departmentName: "Recepción", active: true,
  isHead: false, isManager: false, isPurchasing: false, isDirection: false, isAdmin: false, isFeedbackReviewer: false, isHr: false,
};
const as = (patch: Partial<MuelleActor>): MuelleActor => ({ ...base, ...patch });
const ana = { id: "emp", departmentId: "d-rec" };

test.describe("Apoyo al personal · quién ve y quién aprueba", () => {
  test("lo ven la persona, su jefe y RH; nadie más, ni el administrador", () => {
    expect(canViewSupport(base, ana)).toBe(true);
    expect(canViewSupport(as({ id: "jefe", isHead: true }), ana)).toBe(true);
    expect(canViewSupport(as({ id: "rh", departmentId: "d-rh", isHr: true }), ana)).toBe(true);
    expect(canViewSupport(as({ id: "otro" }), ana)).toBe(false);
    expect(canViewSupport(as({ id: "jefe2", departmentId: "d-coc", isHead: true }), ana)).toBe(false);
    expect(canViewSupport(as({ id: "adm", departmentId: "d-sis", isAdmin: true, isDirection: true }), ana)).toBe(false);
  });

  test("sin área no hay jefe: dos personas sin departamento no se ven entre sí", () => {
    expect(canViewSupport(as({ id: "jefe", departmentId: null, isHead: true }), { id: "x", departmentId: null })).toBe(false);
  });

  test("nadie aprueba lo suyo, aunque sea jefe o RH", () => {
    expect(canReviewSupport(as({ isHead: true, isHr: true }), ana)).toBe(false);
    expect(canReviewSupport(as({ id: "jefe", isManager: true }), ana)).toBe(true);
  });
});

test.describe("Apoyo al personal · validar una acción", () => {
  const setup = (status: string) => {
    const entries: { points: number; actionId: string }[] = [];
    const action = { userId: "emp", status, points: 15, description: "Curso", user: { departmentId: "d-rec" } };
    const tx = {
      muelleSupportAction: {
        findUnique: async () => action,
        update: async ({ data }: { data: { status: string } }) => void (action.status = data.status),
      },
      muelleSupportPoint: { create: async ({ data }: { data: { points: number; actionId: string } }) => void entries.push(data) },
    };
    const db = {
      $transaction: (fn: (client: typeof tx) => unknown) => fn(tx),
      muelleSupportAction: {
        findUniqueOrThrow: async () => ({ ...action, id: "a1", goal: null, reviewedBy: null, dueOn: null, user: { name: "Ana", departmentId: "d-rec", department: null } }),
      },
    };
    return { service: new MuelleSupportService(db as never, {} as never), entries, action };
  };
  const boss = as({ id: "jefe", isHead: true });

  test("aprobar suma los puntos una sola vez", async () => {
    const { service, entries } = setup("in_review");
    await service.review(boss, "a1", { approve: true });
    expect(entries.map((entry) => entry.points)).toEqual([15]);
    await expect(service.review(boss, "a1", { approve: true })).rejects.toMatchObject({ status: 409 });
    expect(entries).toHaveLength(1);
  });

  test("regresarla no suma y pide comentario", async () => {
    const { service, entries, action } = setup("in_review");
    await service.review(boss, "a1", { approve: false, comment: "Falta la constancia" });
    expect(action.status).toBe("returned");
    expect(entries).toHaveLength(0);
    expect(SupportReviewDto.safeParse({ approve: false, comment: " " }).success).toBe(false);
  });

  test("sin enviarla no se puede aprobar", async () => {
    await expect(setup("pending").service.review(boss, "a1", { approve: true })).rejects.toMatchObject({ status: 409 });
  });
});

test("captura: un objetivo es de una persona o de un área, y los puntos llevan motivo", () => {
  const goal = { title: "Atención", startsOn: "2026-10-01", endsOn: "2026-12-31" };
  expect(SupportGoalDto.safeParse({ ...goal, userId: "emp" }).success).toBe(true);
  expect(SupportGoalDto.safeParse(goal).success).toBe(false);
  expect(SupportGoalDto.safeParse({ ...goal, userId: "emp", departmentId: "d-rec" }).success).toBe(false);
  expect(SupportGoalDto.safeParse({ ...goal, userId: "emp", endsOn: "2026-09-30" }).success).toBe(false);
  expect(SupportActionDto.safeParse({ userId: "emp", description: "Curso", points: 0 }).success).toBe(false);
  expect(SupportActionDto.safeParse({ userId: "emp", description: "Curso", points: 5, dueOn: "2026-02-31" }).success).toBe(false);
  expect(SupportAdjustmentDto.safeParse({ points: -10, reason: "" }).success).toBe(false);
  expect(SupportAdjustmentDto.safeParse({ points: -10, reason: "Se capturó doble" }).success).toBe(true);
});

test("el trimestre empieza el día 1 de enero, abril, julio u octubre", () => {
  expect(quarterStart(new Date(2026, 11, 22))).toEqual(new Date(2026, 9, 1));
  expect(quarterStart(new Date(2027, 0, 1))).toEqual(new Date(2027, 0, 1));
});
