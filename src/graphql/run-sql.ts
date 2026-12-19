import { Effect, type Layer } from "effect";
import type { SqlClient } from "effect/unstable/sql";
import { recordSqlMetrics } from "./sql-metrics.js";

/** Bridge SQL effects to GraphQL's promise-based execution. Batches report
 * their own statement and round-trip counts inside the effect. */
export function createRunSql(sqlLayer: Layer.Layer<SqlClient.SqlClient>) {
  return <A>(
    effect: Effect.Effect<A, unknown, SqlClient.SqlClient>,
    options?: { readonly recordMetrics?: boolean; readonly phase?: string },
  ) => {
    const startedAt = performance.now();
    const result = Effect.runPromise(effect.pipe(Effect.provide(sqlLayer), Effect.orDie));
    if (options?.recordMetrics === false) return result;
    return result.finally(() => {
      recordSqlMetrics(performance.now() - startedAt, { phase: options?.phase ?? "resolver" });
    });
  };
}

export type RunSqlFn = ReturnType<typeof createRunSql>;
