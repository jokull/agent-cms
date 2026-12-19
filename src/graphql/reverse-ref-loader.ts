/**
 * Request-scoped, batched reverse-reference loader backed by `RequestResolver`.
 *
 * Resolves `_all<Model>` meta fields: for each parent record, find the
 * source-table rows that reference it (via `link` or `links` fields) and
 * return them in the requested order/limit. Without batching, N parents
 * cost N queries; the resolver collapses lookups within the batch window
 * into one query with OR'd conditions, then buckets rows back per parent.
 *
 * The caller builds a `loaderKey` encoding every query parameter
 * (source table, refs, drafts, locale, filter, order, first, skip) — one
 * resolver per key, closing over the first caller's params, promise-cached
 * per request context (see `asset-loader.ts` for the rc.109 construction
 * facts).
 */
import { bindList } from "../sql-util.js";
import { Effect, Exit, Request, RequestResolver } from "effect";
import { isString } from "../dynamic/row-types.js";
import { SqlClient } from "effect/unstable/sql";
import type { GqlContext, ReverseRef } from "./gql-types.js";
import type { DynamicRow } from "../dynamic/row-types.js";
import { decodeJsonString, encodeJson } from "../json.js";
import { publishedFieldSql } from "../dynamic/tables.js";
import { decodeSnapshot, deserializeRecord } from "../dynamic/decode.js";

type RunSql = <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) => Promise<A>;

interface ReverseRefLoaderParams {
  kind: "count" | "records";
  runSql: RunSql;
  context?: GqlContext;
  loaderKey: string;
  parentId: string;
  sourceTableName: string;
  sourceRefs: readonly ReverseRef[];
  includeDrafts: boolean;
  filterWhere?: string;
  filterParams: readonly unknown[];
  orderBy?: string;
  first: number;
  skip: number;
}

/** The batch-relevant subset of the params, shared by every request in a key. */
type ReverseRefBatchParams = Omit<ReverseRefLoaderParams, "context" | "loaderKey" | "parentId">;

type ReverseRefResult = DynamicRow[] | { count: number };

/** A single reverse-reference lookup for one parent. */
export class GetReverseRefs extends Request.Class<
  { readonly parentId: string },
  ReverseRefResult,
  unknown
> {}

export type ReverseRefResolver = RequestResolver.RequestResolver<GetReverseRefs>;

/** Per-request resolver cache, keyed by the caller's loaderKey. */
const resolverCache = new WeakMap<GqlContext, Map<string, Promise<ReverseRefResolver>>>();

function buildWhere(params: ReverseRefBatchParams, comparison: string) {
  const conditions = params.sourceRefs.map((ref) => {
    const column = params.includeDrafts ? `"${ref.fieldApiKey}"` : publishedFieldSql(ref.fieldApiKey);
    return ref.fieldType === "link"
      ? `${column} ${comparison}`
      : `EXISTS (SELECT 1 FROM json_each(${column}) AS links WHERE links.value ${comparison})`;
  });
  const status = params.includeDrafts ? "" : ` AND "_status" IN ('published', 'updated')`;
  const filter = params.filterWhere ? ` AND (${params.filterWhere})` : "";
  return `(${conditions.join(" OR ")})${status}${filter}`;
}

// The reference predicates are OR'd within each count so a record that links
// through two fields is still counted once. The indexed link case is a seek.
async function queryCounts(params: ReverseRefBatchParams, parentIds: readonly string[]) {
  const query = `SELECT parents.value AS parentId, (
      SELECT COUNT(*) FROM "${params.sourceTableName}" WHERE ${buildWhere(params, "= parents.value")}
    ) AS total FROM json_each(?) AS parents`;
  const counts = await params.runSql(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.unsafe<{ parentId: string; total: number }>(
      query, [...params.filterParams, encodeJson(parentIds)]
    );
  }));
  return new Map(counts.map(({ parentId, total }) => [parentId, { count: total }]));
}

function decodeRows(rows: readonly DynamicRow[], includeDrafts: boolean) {
  return rows.map((row) => decodeSnapshot(deserializeRecord(row), includeDrafts));
}

function extractMatchingParentIds(row: DynamicRow, sourceRefs: readonly ReverseRef[], parentIdSet: ReadonlySet<string>) {
  const matches = new Set<string>();

  for (const ref of sourceRefs) {
    const rawValue = row[ref.fieldApiKey];
    if (rawValue == null) continue;

    if (ref.fieldType === "link") {
      if (isString(rawValue) && parentIdSet.has(rawValue)) {
        matches.add(rawValue);
      }
      continue;
    }

    const decoded = isString(rawValue) ? decodeJsonString(rawValue) : rawValue;
    if (!Array.isArray(decoded)) continue;
    for (const item of decoded) {
      if (isString(item) && parentIdSet.has(item)) {
        matches.add(item);
      }
    }
  }

  return matches;
}

/** One parent, no batching. Used directly when there is no request context. */
async function querySingleParent(params: ReverseRefBatchParams & { parentId: string }) {
  let query = `SELECT * FROM "${params.sourceTableName}" WHERE ${buildWhere(params, "= ?")}`;
  const queryParams = [...params.sourceRefs.map(() => params.parentId), ...params.filterParams];
  if (params.orderBy) {
    query += ` ORDER BY ${params.orderBy}`;
  }
  query += ` LIMIT ?`;
  queryParams.push(params.first);
  if (params.skip > 0) {
    query += ` OFFSET ?`;
    queryParams.push(params.skip);
  }

  const rows = await params.runSql(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return yield* sql.unsafe<DynamicRow>(query, queryParams);
    })
  );

  return decodeRows(rows, params.includeDrafts);
}

// For one indexed link, a correlated LIMIT can stop as soon as each page is
// full. Pass all parent IDs in one binding and expand just the selected IDs
// before fetching full records. Sorting by the array offsets preserves ties.
function buildLinkPagesQuery(params: ReverseRefBatchParams, parentIds: string[]) {
  const table = `"${params.sourceTableName}"`;
  const order = params.orderBy ? ` ORDER BY ${params.orderBy}, _rowid_` : "";
  return {
    query: `SELECT source.* FROM json_each(?) AS parents
      CROSS JOIN json_each((
        SELECT json_group_array(id) FROM (
          SELECT id FROM ${table}
          WHERE ${buildWhere(params, "= parents.value")}${order}
          LIMIT ? OFFSET ?
        )
      )) AS page
      CROSS JOIN ${table} AS source ON source.id = page.value
      ORDER BY parents.key, page.key`,
    queryParams: [encodeJson(parentIds), ...params.filterParams, params.first, params.skip],
  };
}

function buildBatchQuery(params: ReverseRefBatchParams, parentIds: string[]) {
  const ref = params.sourceRefs[0];
  if (params.sourceRefs.length === 1 && ref.fieldType === "link" && params.first >= 0) {
    return { ...buildLinkPagesQuery(params, parentIds), paged: true };
  }

  const ids = bindList(parentIds);
  const where = buildWhere(params, `IN (${ids.sql})`);
  const queryParams = [...params.sourceRefs.flatMap(() => ids.params), ...params.filterParams];
  let query = `SELECT * FROM "${params.sourceTableName}" WHERE ${where}`;
  if (params.orderBy) query += ` ORDER BY ${params.orderBy}`;
  return { query, queryParams, paged: false };
}

/** Batch one window of requests, deduplicating rows shared by multiple links. */
export function buildReverseRefResolver(
  params: ReverseRefBatchParams,
): Effect.Effect<ReverseRefResolver, unknown> {
  return RequestResolver.make<GetReverseRefs>(
    Effect.fn(function* (entries) {
      if (params.kind === "count") {
        const ids = entries.map((entry) => entry.request.parentId);
        const counts = yield* Effect.tryPromise(() => queryCounts(params, ids));
        for (const entry of entries) {
          entry.completeUnsafe(Exit.succeed(counts.get(entry.request.parentId) ?? { count: 0 }));
        }
        return;
      }
      if (entries.length === 1) {
        const [entry] = entries;
        const result = yield* Effect.tryPromise(() =>
          querySingleParent({ ...params, parentId: entry.request.parentId })
        );
        entry.completeUnsafe(Exit.succeed(result));
        return;
      }

      const parentIds = entries.map((entry) => entry.request.parentId);
      const parentIdSet = new Set(parentIds);
      const { query, queryParams, paged } = buildBatchQuery(params, parentIds);

      const rows = yield* Effect.tryPromise(() =>
        params.runSql(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* sql.unsafe<DynamicRow>(query, queryParams);
          })
        )
      );

      const buckets = new Map<string, DynamicRow[]>();
      const seenRowIds = new Map<string, Set<string>>();
      for (const parentId of parentIds) {
        buckets.set(parentId, []);
        seenRowIds.set(parentId, new Set());
      }

      for (const row of decodeRows(rows, params.includeDrafts)) {
        const rowId = isString(row.id) ? row.id : String(row.id);
        const matchingParentIds = extractMatchingParentIds(row, params.sourceRefs, parentIdSet);
        for (const parentId of matchingParentIds) {
          const parentSeenRowIds = seenRowIds.get(parentId);
          if (!parentSeenRowIds || parentSeenRowIds.has(rowId)) continue;
          parentSeenRowIds.add(rowId);
          const bucket = buckets.get(parentId);
          if (bucket) bucket.push(row);
        }
      }

      for (const entry of entries) {
        const bucket = buckets.get(entry.request.parentId) ?? [];
        const result = paged ? bucket : bucket.slice(params.skip, params.skip + params.first);
        entry.completeUnsafe(Exit.succeed(result));
      }
    }),
  ).pipe(
    RequestResolver.setDelay("0 millis"),
    RequestResolver.withCache({ capacity: 4096 }),
  );
}

function getResolver(
  params: ReverseRefLoaderParams,
): Promise<ReverseRefResolver> | null {
  const { context, loaderKey } = params;
  if (!context) return null;
  let byKey = resolverCache.get(context);
  if (!byKey) {
    byKey = new Map();
    resolverCache.set(context, byKey);
  }
  let resolver = byKey.get(loaderKey);
  if (!resolver) {
    const { context: _ctx, loaderKey: _key, parentId: _pid, ...batchParams } = params;
    void _ctx;
    void _key;
    void _pid;
    resolver = Effect.runPromise(buildReverseRefResolver(batchParams));
    byKey.set(loaderKey, resolver);
  }
  return resolver;
}

/** Load the source rows referencing one parent, batched with siblings. */
export async function loadReverseRefs(params: ReverseRefLoaderParams): Promise<ReverseRefResult> {
  const resolver = await getResolver(params);
  if (!resolver) {
    if (params.kind === "records") return querySingleParent(params);
    const counts = await queryCounts(params, [params.parentId]);
    return counts.get(params.parentId) ?? { count: 0 };
  }

  return Effect.runPromise(
    Effect.request(new GetReverseRefs({ parentId: params.parentId }), resolver),
  );
}
