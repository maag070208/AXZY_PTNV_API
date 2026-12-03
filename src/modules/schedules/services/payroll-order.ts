/**
 * Orden de la pre-nómina: el de la lista de firmas con la que RH paga.
 *
 * 1. Departamento por `Department.sortOrder` (Recepción, Reservaciones, …);
 *    los que no tienen posición van al final, por nombre.
 * 2. Dentro del departamento, por subárea: `Subarea.sortOrder` (nulos al final),
 *    luego nombre de la subárea; quien no tiene subárea va al final del departamento.
 * 3. Dentro de la subárea, `payrollOrder` (posición en el Excel de nómina
 *    que carga la sincronización de empleados) cuando existe.
 * 4. Si no, número de empleado como en la lista: primero los de planta por su
 *    número ("010657" → 657: 2 dígitos de área + 4 de número), luego los
 *    eventuales (número < 100 o formato distinto, p. ej. "0010002"), por número.
 * 5. Empate o sin número: por nombre.
 */
export interface PayrollSortable {
  name: string;
  employeeNumber: string | null;
  payrollOrder: number | null;
  department: { name: string; sortOrder: number | null } | null;
  subarea?: { name: string; sortOrder: number | null } | null;
}

/** Número de lista de un número de empleado del reloj; null si no aplica. */
const listNumber = (employeeNumber: string | null): { group: number; value: number } => {
  const digits = (employeeNumber ?? "").trim();
  if (!/^\d+$/.test(digits)) return { group: 2, value: 0 };
  const value = Number(digits.slice(-4));
  return { group: digits.length === 6 && value >= 100 ? 0 : 1, value };
};

/** null al final; si ambos son null, empate. */
const nullsLast = (a: number | null, b: number | null): number =>
  a === b ? 0 : a === null ? 1 : b === null ? -1 : a - b;

export const comparePayrollOrder = (a: PayrollSortable, b: PayrollSortable): number => {
  const byDepartment =
    nullsLast(a.department?.sortOrder ?? null, b.department?.sortOrder ?? null) ||
    // Sin departamento al final.
    Number(!a.department) - Number(!b.department) ||
    (a.department?.name ?? "").localeCompare(b.department?.name ?? "", "es");
  if (byDepartment) return byDepartment;

  const bySubarea =
    // Sin subárea al final del departamento.
    Number(!a.subarea) - Number(!b.subarea) ||
    nullsLast(a.subarea?.sortOrder ?? null, b.subarea?.sortOrder ?? null) ||
    (a.subarea?.name ?? "").localeCompare(b.subarea?.name ?? "", "es");
  if (bySubarea) return bySubarea;

  const byPayroll = nullsLast(a.payrollOrder, b.payrollOrder);
  if (byPayroll) return byPayroll;

  const na = listNumber(a.employeeNumber);
  const nb = listNumber(b.employeeNumber);
  return (
    na.group - nb.group ||
    na.value - nb.value ||
    (a.employeeNumber ?? "").localeCompare(b.employeeNumber ?? "") ||
    a.name.localeCompare(b.name, "es")
  );
};
