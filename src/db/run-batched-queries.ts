import { SqlClient, type SqlError } from "effect/unstable/sql";
import { Effect } from "effect";
import { D1Client } from "@effect/sql-d1";
import { recordSqlMetrics } from "../graphql/sql-metrics.js";

export interface BatchedQuery {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
}

// SqlClient is callable, so an object-only config check misses D1 clients.
export function isD1Client(sql: SqlClient.SqlClient): sql is D1Client.D1Client {
  return D1Client.TypeId in sql;
}

export function runBatchedQueries<T extends object>(
  queries: ReadonlyArray<BatchedQuery>,
  options?: {
    readonly phase?: string;
  },
): Effect.Effect<ReadonlyArray<ReadonlyArray<T>>, SqlError.SqlError, SqlClient.SqlClient> {
  return Effect.gen(function* () {
    if (queries.length === 0) {
      return [] satisfies ReadonlyArray<ReadonlyArray<T>>;
    }

    const startedAt = performance.now();
    const sql = yield* SqlClient.SqlClient;
    const statements = queries.map((query) => sql.unsafe<T>(query.sql, query.params));
    const batched = statements.length > 1 && isD1Client(sql);
    const results = batched
      ? yield* sql.batch(statements)
      : yield* Effect.all(statements, { concurrency: 1 });
    recordSqlMetrics(performance.now() - startedAt, {
      statementCount: queries.length,
      hopCount: batched ? 1 : queries.length,
      batchHopCount: batched ? 1 : 0,
      batchedStatementCount: batched ? queries.length : 0,
      phase: options?.phase,
    });
    return results;
  });
}
