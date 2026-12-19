import { Effect, Layer } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { parseFieldValidators, type FieldRow, type ModelRow, type ParsedFieldRow } from "../db/row-types.js";
import { isD1Client } from "../db/run-batched-queries.js";
import { createVersionedCache } from "../services/schema-version.js";
import { recordBatchMetrics } from "./sql-metrics.js";
import { createRunSql } from "./run-sql.js";

type ReportRead = (durationMs: number, statementCount: number) => void;

export const loadSchemaMetadata = Effect.fn("graphql.loadSchemaMetadata")(function* (report?: ReportRead) {
  const sql = yield* SqlClient.SqlClient;
  const startedAt = performance.now();
  const modelsQuery = sql.unsafe<ModelRow>("SELECT * FROM models ORDER BY created_at");
  const fieldsQuery = sql.unsafe<FieldRow>("SELECT * FROM fields ORDER BY position");
  const localesQuery = sql.unsafe<{ code: string; position: number; fallback_locale_id: string | null }>(
    "SELECT code, position, fallback_locale_id FROM locales ORDER BY position"
  );
  const batched = isD1Client(sql);
  const [allModels, fields, locales] = batched
    ? yield* sql.batch([modelsQuery, fieldsQuery, localesQuery])
    : yield* Effect.all([modelsQuery, fieldsQuery, localesQuery]);
  const durationMs = performance.now() - startedAt;
  recordBatchMetrics(durationMs, 3, batched, "metadata");
  report?.(durationMs, 3);

  const fieldsByModelId = new Map<string, ParsedFieldRow[]>();
  for (const field of fields) {
    const list = fieldsByModelId.get(field.model_id) ?? [];
    list.push(parseFieldValidators(field));
    fieldsByModelId.set(field.model_id, list);
  }
  return {
    models: allModels.filter((model) => !model.is_block),
    blockModels: allModels.filter((model) => model.is_block),
    fieldsByModelId,
    locales,
  };
});

export type SchemaMetadata = Effect.Success<ReturnType<typeof loadSchemaMetadata>>;

/**
 * The planner, preview executor and resolver schema share one version check
 * and one set of model definitions. Build each view lazily. A new metadata
 * object after invalidation gives every view a new identity at once.
 */
export function createSchemaMetadataCache(sqlLayer: Layer.Layer<SqlClient.SqlClient>) {
  const runSql = createRunSql(sqlLayer);
  const cache = createVersionedCache(sqlLayer, (report?: ReportRead) =>
    runSql(loadSchemaMetadata(report), { recordMetrics: false })
  );

  function derive<T>(build: (metadata: SchemaMetadata) => T | Promise<T>) {
    const views = new WeakMap<SchemaMetadata, Promise<T>>();
    return async (report?: ReportRead) => {
      const metadata = await cache.get(report);
      let view = views.get(metadata);
      if (!view) {
        view = Promise.resolve(build(metadata)).catch((error) => {
          views.delete(metadata);
          throw error;
        });
        views.set(metadata, view);
      }
      return view;
    };
  }

  return { derive, invalidate: cache.invalidate };
}
