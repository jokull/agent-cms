import { createYoga } from "graphql-yoga";
import { isObjectRecord, isString } from "../dynamic/row-types.js";
import { Effect, Layer, Logger } from "effect";
import type { DynamicRow } from "../dynamic/row-types.js";
import {
  Kind,
  type DocumentNode,
  type GraphQLSchema,
  getOperationAST,
  execute as gqlExecute,
  validate,
} from "graphql";
import { SqlClient } from "effect/unstable/sql";
import { buildGraphQLSchema } from "./schema-builder.js";
import { createDocumentCache, requiresGraphQLExecution } from "./query-document.js";
import { enforceQueryLimits } from "./query-limits.js";
import { getSqlMetrics, withSqlMetrics } from "./sql-metrics.js";
import { createPublishedFastPath } from "./published-fast-path.js";
import type { FastPathSqlMetrics } from "./published-fast-path.js";
import { createCustomQueryExecutor } from "./custom-query-executor.js";
import { createSchemaMetadataCache, type SchemaMetadata } from "./schema-metadata.js";

export type CredentialType = "admin" | "editor" | null;

export interface GraphQLContext {
  includeDrafts: boolean;
  excludeInvalid: boolean;
  linkedRecordCache: Map<string, Promise<DynamicRow | null>>;
}

export interface GraphQLHandlerOptions {
  assetBaseUrl?: string;
  assetPathPrefix?: string;
  isProduction?: boolean;
}

interface SchemaTiming {
  cacheHit: boolean;
  buildMs: number;
  waitMs: number;
}

interface GraphqlRequestBody {
  operationName?: string | null;
  query?: string | null;
  variables?: DynamicRow | null;
}

function readCredentialType(request: Request): CredentialType {
  const raw = request.headers.get("X-Credential-Type");
  return raw === "admin" || raw === "editor" ? raw : null;
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- HTTP boundary validator: narrows an arbitrary parsed JSON request body to the GraphQL request shape; the input contract is "anything parseable" by construction.
function isGraphqlRequestBody(value: unknown): value is GraphqlRequestBody {
  if (!isObjectRecord(value)) return false;
  const operationNameValid = value.operationName === undefined || value.operationName === null || isString(value.operationName);
  const queryValid = value.query === undefined || value.query === null || isString(value.query);
  const variablesValid = value.variables === undefined || value.variables === null || isObjectRecord(value.variables);
  return operationNameValid && queryValid && variablesValid;
}

function inferOperationName(query: string | null | undefined): string | null {
  if (!query) return null;
  const match = query.match(/\b(query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/);
  return match?.[2] ?? null;
}

interface QueryResult {
  readonly data: unknown;
  readonly errors?: ReadonlyArray<{ message: string }>;
  readonly _trace?: DynamicRow & { fastPathSql?: FastPathSqlMetrics };
}

function formatFastPathSqlBreakdown(
  metrics: {
    byCategory: Partial<Record<"metadata" | "root" | "meta" | "linked_record" | "asset", { statementCount: number; totalDurationMs: number }>>;
  },
) {
  return Object.entries(metrics.byCategory)
    .map(([category, value]) => `${category}:${value.statementCount}/${value.totalDurationMs.toFixed(3)}`)
    .join(",");
}

function applySqlMetricHeaders(headers: Headers, metrics: ReturnType<typeof getSqlMetrics>) {
  if (!metrics) return;
  headers.set("X-Sql-Statement-Count", String(metrics.statementCount));
  headers.set("X-Sql-Hop-Count", String(metrics.hopCount));
  headers.set("X-Sql-Batch-Hop-Count", String(metrics.batchHopCount));
  headers.set("X-Sql-Batched-Statement-Count", String(metrics.batchedStatementCount));
  headers.set(
    "X-Sql-Phase-Breakdown",
    Object.entries(metrics.byPhase)
      .map(([phase, value]) => `${phase}:${value.hopCount}/${value.statementCount}/${value.totalDurationMs.toFixed(3)}`)
      .join(","),
  );
  headers.set("X-Sql-Total-Ms", metrics.totalDurationMs.toFixed(3));
  headers.set("X-Sql-Slowest-Ms", metrics.slowestSamplesMs.map((value) => value.toFixed(3)).join(","));
}

/**
 * Create a GraphQL Yoga web handler.
 * Reads X-Include-Drafts / X-Exclude-Invalid headers and passes them to resolvers via context.
 * Schema is built async (required for D1's async SqlClient).
 */
export function createGraphQLHandler(
  sqlLayer: Layer.Layer<SqlClient.SqlClient>,
  options?: GraphQLHandlerOptions
) {
  const runtimeLayer = Layer.merge(sqlLayer, Logger.layer([Logger.formatJson]));
  const queryLimits = {
    maxDepth: 12,
    maxSelections: 250,
  } as const;

  let schemaBuildCount = 0;
  let lastSchemaBuildMs = 0;

  function buildSchema(metadata: SchemaMetadata) {
    const buildStartedAt = performance.now();
    return Effect.runPromise(
      buildGraphQLSchema(sqlLayer, {
        assetBaseUrl: options?.assetBaseUrl,
        assetPathPrefix: options?.assetPathPrefix,
        isProduction: options?.isProduction,
      }, metadata).pipe(
        Effect.withSpan("graphql.build_schema"),
        Effect.annotateSpans({
          assetBaseUrl: options?.assetBaseUrl ?? "",
          isProduction: options?.isProduction ?? false,
        }),
        Effect.tap(() => Effect.sync(() => {
          lastSchemaBuildMs = Number((performance.now() - buildStartedAt).toFixed(3));
          schemaBuildCount += 1;
        })),
        Effect.provide(runtimeLayer),
      ),
    );
  }

  const metadataCache = createSchemaMetadataCache(sqlLayer);
  const getSchema = metadataCache.derive<GraphQLSchema>(buildSchema);

  async function getSchemaTiming(): Promise<SchemaTiming> {
    const startedAt = performance.now();
    const buildCountBefore = schemaBuildCount;
    await getSchema();
    const built = schemaBuildCount > buildCountBefore;
    return {
      cacheHit: !built,
      buildMs: built ? lastSchemaBuildMs : 0,
      waitMs: Number((performance.now() - startedAt).toFixed(3)),
    };
  }

  const getDocument = createDocumentCache();
  const withinLimits = new WeakSet<DocumentNode>();
  const validated = new WeakMap<GraphQLSchema, WeakMap<DocumentNode, boolean>>();
  const publishedFastPath = createPublishedFastPath(sqlLayer, {
    assetBaseUrl: options?.assetBaseUrl,
    isProduction: options?.isProduction,
  }, getDocument, metadataCache);
  const customQueryExecutor = createCustomQueryExecutor(sqlLayer, metadataCache);

  const yoga = createYoga({
    schema: () => getSchema(),
    graphqlEndpoint: "/graphql",
    landingPage: true,
    plugins: [{
      onParams({ params, setResult }) {
        if (!isString(params.query)) return;
        const errors = enforceQueryLimits(params.query, queryLimits);
        if (errors.length > 0) {
          setResult({ errors: errors });
        }
      },
    }],
    context: ({ request }: { request: Request }) => {
      const credentialType = readCredentialType(request);
      const headerDrafts = request.headers.get("X-Include-Drafts") === "true";
      // Editor tokens always see drafts; admin respects header; no credential = published only
      const includeDrafts = credentialType === "editor" ? true
        : credentialType === "admin" ? headerDrafts
        : false;
      const excludeInvalid = request.headers.get("X-Exclude-Invalid") === "true";
      return {
        includeDrafts,
        excludeInvalid,
        linkedRecordCache: new Map(),
      } satisfies GraphQLContext;
    },
  });

  function invalidateSchema() {
    metadataCache.invalidate();
    return Promise.resolve();
  }

  function logGraphqlInfo(message: string, fields: DynamicRow) {
    Effect.runFork(
      Effect.logInfo(message).pipe(
        Effect.annotateLogs(fields),
        Effect.provide(runtimeLayer),
        Effect.orDie,
      )
    );
  }

  async function executeDocument(
    document: DocumentNode,
    variables?: DynamicRow,
    context?: { includeDrafts?: boolean; excludeInvalid?: boolean },
    operationName?: string | null,
    forceGraphQL = false,
  ): Promise<QueryResult> {
    const schema = await getSchema();
    let valid = validated.get(schema);
    if (!valid) {
      valid = new WeakMap();
      validated.set(schema, valid);
    }
    let needsGraphQL = valid.get(document);
    if (needsGraphQL === undefined) {
      const validationErrors = validate(schema, document);
      if (validationErrors.length > 0) {
        return { data: null, errors: validationErrors.map((error) => ({ message: error.message })) };
      }
      needsGraphQL = requiresGraphQLExecution(document);
      valid.set(document, needsGraphQL);
    }

    const customResult = forceGraphQL || needsGraphQL ? null : await customQueryExecutor.tryExecute({
      document,
      schema,
      variables,
      context: {
        includeDrafts: context?.includeDrafts ?? false,
        excludeInvalid: context?.excludeInvalid ?? false,
      },
    });
    if (customResult) {
      return customResult;
    }

    const result = await gqlExecute({
      schema,
      document,
      variableValues: variables,
      operationName,
      contextValue: {
        includeDrafts: context?.includeDrafts ?? false,
        excludeInvalid: context?.excludeInvalid ?? false,
        linkedRecordCache: new Map(),
      },
    });
    // GraphQL execution results are structurally { data?, errors? } objects whose
    // errors carry a `message` field, matching this function's return shape.
    return { data: result.data, errors: result.errors };
  }

  async function executeWithRootFallback(
    document: DocumentNode,
    variables?: DynamicRow,
    context?: { includeDrafts?: boolean; excludeInvalid?: boolean },
    operationName?: string | null,
  ): Promise<QueryResult> {
    const operation = getOperationAST(document, operationName);
    // Variable values are request-specific. Let graphql-js produce its normal
    // coercion error before splitting a document into independently run roots.
    const missingRequired = operation?.variableDefinitions?.some((def) =>
      def.type.kind === Kind.NON_NULL_TYPE && !def.defaultValue && variables?.[def.variable.name.value] == null
    );
    if (operation?.operation !== "query" || missingRequired) {
      const result = await executeDocument(document, variables, context, operationName, true);
      return { ...result, _trace: { path: "yoga" } };
    }

    // Preview/validation requests never need published metadata. Otherwise
    // compile all roots once and execute just the supported ones together.
    const published = context?.includeDrafts || context?.excludeInvalid
      ? null
      : await publishedFastPath.executeSupported(document, operation, variables ?? {});
    const fast = published?.result;
    const fallback = published ? published.fallback : document;
    const rootPaths: Record<string, string> = {};
    const rootReasons = { ...published?.rootReasons };
    for (const selection of operation.selectionSet.selections) {
      if (selection.kind !== Kind.FIELD) continue;
      const key = selection.alias?.value ?? selection.name.value;
      if (!published) rootReasons[key] = "draft_or_invalid_context";
      rootPaths[key] = fast && !Object.hasOwn(rootReasons, key) ? "fast-path" : "yoga";
    }

    if (fast && !fallback) {
      return {
        ...fast.response,
        _trace: { path: "fast-path", rootPaths, fastPathSql: fast.metrics },
      };
    }

    const result = await executeDocument(fallback ?? document, variables, context, operationName);
    if (!fast) {
      return {
        ...result,
        _trace: { path: "yoga", rootPaths, ...result._trace, rootReasons },
      };
    }

    const data = fast.response.data;
    if (isObjectRecord(result.data)) Object.assign(data, result.data);
    return {
      data,
      errors: result.errors,
      _trace: { path: "partial", rootPaths, rootReasons, fastPathSql: fast.metrics },
    };
  }

  const handle = async (request: Request): Promise<Response> => {
    const debugSql = request.headers.get("X-Debug-Sql") === "true";
    const traceEnabled = request.headers.get("X-Bench-Trace") === "1" || debugSql;

    if (!traceEnabled) {
      const credentialType = readCredentialType(request);
      const headerDrafts = request.headers.get("X-Include-Drafts") === "true";
      const includeDrafts = credentialType === "editor" ? true
        : credentialType === "admin" ? headerDrafts
        : false;
      const excludeInvalid = request.headers.get("X-Exclude-Invalid") === "true";
      const contentType = request.headers.get("content-type") ?? "";
      if (request.method === "POST" && contentType.includes("application/json")) {
        try {
          const body = await request.clone().json();
          if (isGraphqlRequestBody(body) && isString(body.query)) {
            const document = getDocument(body.query);
            if (!withinLimits.has(document)) {
              if (enforceQueryLimits(document, queryLimits).length > 0) return yoga.handle(request);
              withinLimits.add(document);
            }
            if (body.operationName && !getOperationAST(document, body.operationName)) return yoga.handle(request);

            return await withSqlMetrics(async () => {
              const result = await executeWithRootFallback(document, body.variables ?? undefined, {
                includeDrafts,
                excludeInvalid,
              }, body.operationName);
              const headers = new Headers();
              const metrics = result._trace?.fastPathSql;
              if (result._trace?.path === "fast-path" && metrics) {
                headers.set("X-Published-Fast-Path", "hit");
                headers.set("X-Published-Fast-Path-Sql-Count", String(metrics.statementCount));
                headers.set("X-Published-Fast-Path-Sql-Total-Ms", metrics.totalDurationMs.toFixed(3));
                headers.set("X-Published-Fast-Path-Sql-Breakdown", formatFastPathSqlBreakdown(metrics));
              } else {
                if (result._trace?.path === "custom") headers.set("X-GraphQL-Execution", "custom");
                applySqlMetricHeaders(headers, getSqlMetrics());
              }
              return Response.json({ data: result.data, errors: result.errors }, { headers });
            });
          }
        } catch {
          // Fall through to Yoga when the request body is unsupported.
        }
      }
      return yoga.handle(request);
    }

    const traceId = request.headers.get("X-Trace-Id") ?? crypto.randomUUID();
    let operationName: string | null = null;

    try {
      const body = await request.clone().json();
      if (isGraphqlRequestBody(body)) {
        operationName = body.operationName ?? inferOperationName(body.query);
      }
    } catch {
      operationName = null;
    }

    // Debug traces report schema startup separately from Yoga's resolver SQL.
    const requestStartedAt = performance.now();
    const schemaTiming = await getSchemaTiming();
    return withSqlMetrics(async () => {
      const yogaStartedAt = performance.now();
      const response = await yoga.handle(request);
      const yogaMs = Number((performance.now() - yogaStartedAt).toFixed(3));
      const requestMs = Number((performance.now() - requestStartedAt).toFixed(3));

      const metrics = getSqlMetrics();
      const headers = new Headers(response.headers);
      headers.set("X-Trace-Id", traceId);
      applySqlMetricHeaders(headers, metrics);

      headers.set("X-Cms-Request-Ms", requestMs.toFixed(3));
      headers.set("X-Cms-Yoga-Ms", yogaMs.toFixed(3));
      headers.set("X-Cms-Schema-Wait-Ms", schemaTiming.waitMs.toFixed(3));
      headers.set("X-Cms-Schema-Build-Ms", schemaTiming.buildMs.toFixed(3));
      headers.set("X-Cms-Schema-Cache", schemaTiming.cacheHit ? "hit" : "miss");
      headers.set("X-Cms-Schema-Build-Count", String(schemaBuildCount));
      const serverTiming = [
        `cms-total;dur=${requestMs.toFixed(3)}`,
        `cms-schema;dur=${schemaTiming.waitMs.toFixed(3)};desc="${schemaTiming.cacheHit ? "hit" : "miss"}"`,
        `cms-yoga;dur=${yogaMs.toFixed(3)}`,
        `cms-sql;dur=${metrics?.totalDurationMs.toFixed(3) ?? "0.000"}`,
      ];
      headers.set("Server-Timing", serverTiming.join(", "));
      logGraphqlInfo("graphql request completed", {
        traceId,
        operationName,
        status: response.status,
        requestMs,
        yogaMs,
        schemaWaitMs: schemaTiming.waitMs,
        schemaBuildMs: schemaTiming.buildMs,
        schemaCache: schemaTiming.cacheHit ? "hit" : "miss",
        schemaBuildCount,
        sqlStatementCount: metrics?.statementCount ?? 0,
        sqlTotalMs: metrics?.totalDurationMs ?? 0,
        sqlSlowestSamplesMs: metrics?.slowestSamplesMs ?? [],
      });

      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    });
  };

  async function execute(
    query: string,
    variables?: DynamicRow,
    context?: { includeDrafts?: boolean; excludeInvalid?: boolean }
  ): Promise<{ data: unknown; errors?: ReadonlyArray<{ message: string }>; _trace?: DynamicRow }> {
    return executeWithRootFallback(getDocument(query), variables, context);
  }

  return { handle, getSchema, invalidateSchema, execute };
}
