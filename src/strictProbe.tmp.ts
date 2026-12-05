/*
 * Temporary control probe (removed in the next commit).
 * Every export below contains an error that only one strict flag reports, so a
 * single audit run proves which strict checks the compiler actually applies.
 * Nothing imports this file.
 */
export function probeNullCheck(value?: string): string {
  return value; // TS2322 — strictNullChecks
}

export function probeImplicitAny(value) {
  return value; // TS7006 — noImplicitAny
}

type ProbeHandler = (event: { type: string }) => void;

export const probeFunctionTypes: ProbeHandler = (event: {
  type: string;
  extra: number;
}) => event.extra; // TS2322 — strictFunctionTypes

export class ProbePropertyInit {
  label: string; // TS2564 — strictPropertyInitialization
}

function probeBind(target: number): number {
  return target;
}

export const probeBindCallApply = probeBind.bind(null, 'text'); // TS2345 — strictBindCallApply
