/** Parse/eval budgets, mirroring Blood `Limits` (§9). */

export interface Limits {
  /** Maximum nesting depth; exceeding it fails `DepthExceeded`. */
  maxDepth: number;
  /** Parse/eval step budget; reaching zero fails `FuelExhausted`. */
  fuel: number;
}

export type LimitsInput =
  | Partial<Limits> & { max_depth?: number }
  | undefined;

export const DEFAULT_LIMITS: Limits = { maxDepth: 64, fuel: 10_000 };

export function resolveLimits(input?: LimitsInput): Limits {
  const maxDepth = input?.maxDepth ?? input?.max_depth ?? DEFAULT_LIMITS.maxDepth;
  const fuel = input?.fuel ?? DEFAULT_LIMITS.fuel;
  return { maxDepth, fuel };
}

export interface FuelState {
  fuel: number;
}
