/**
 * Regla única de alcance de un tipo de documento: sin alcances aplica a todos;
 * con alcances, solo a quien coincida en departamento y (si el alcance trae
 * sub área) en sub área.
 */
export interface DocumentTypeScopeLike {
  departmentId: string;
  subareaId: string | null;
}

export const documentTypeAppliesTo = (
  scopes: DocumentTypeScopeLike[],
  person: { departmentId: string | null; subareaId: string | null }
): boolean =>
  scopes.length === 0 ||
  scopes.some(
    (s) => s.departmentId === person.departmentId && (s.subareaId === null || s.subareaId === person.subareaId)
  );
