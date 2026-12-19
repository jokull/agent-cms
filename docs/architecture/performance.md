# Performance

`execute()` and JSON requests to `POST /graphql` share a query planner. To compare
both paths on the same blog fixture, run the [query benchmark](../../benchmarks/README.md).

## Architecture

1. The [handler](../../src/graphql/handler.ts) parses the document and picks the requested operation.
   Each handler keeps up to 128 parsed documents, bounded by 131,072 source characters.
   Documents over 16,384 characters skip the cache.
2. The [metadata cache](../../src/graphql/schema-metadata.ts) loads models, fields and locales
   once per schema version. D1 runs these three reads in one batch. The planner, preview
   executor and GraphQL schema each build their own view of those definitions on first use.
3. The [published planner](../../src/graphql/published-fast-path.ts) groups supported roots
   into one statement. When the combined roots would exceed D1's limit of 100 parameters,
   it splits them into statements in one batch. For a mixed page it sends the remaining roots, with the
   fragments and variables they use, to the [custom executor](../../src/graphql/custom-query-executor.ts)
   or GraphQL resolvers. Queries with directives or variable defaults use GraphQL execution.
4. Variables, permissions, records and asset lookups belong to the request. Only the parsed
   documents, schema, validation decisions and plans survive between requests. A local schema
   change invalidates the metadata immediately. Other isolates check the shared version
   after the three-second TTL.

## Runtime Boundary

The runtime now has three phases:

1. explicit setup
2. first schema initialization in a fresh isolate
3. warm read-path execution

That boundary is intentional.

System tables are created explicitly through `POST /api/setup` or a setup script that calls it. Normal reads should not discover or create system tables. After setup:

- reads stay read-only
- the Worker caches the handler and GraphQL schema at module scope
- the warm path is just GraphQL execution plus D1 access

A one-time setup command is a better DX tradeoff than hiding bootstrap work inside the first user request.

## Mental Model

The key idea is that GraphQL nesting is mostly an execution model, not a SQL model.

A query like:

```graphql
query {
  allPosts {
    title
    author { name }
    category { name }
    content {
      blocks {
        ... on FeatureGridRecord {
          features {
            blocks {
              ... on FeatureCardRecord {
                details {
                  blocks {
                    ... on CodeBlockRecord { code }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}
```

looks like one deeply nested query, but the server does not need to turn it into one giant SQL statement. In practice, this codebase treats GraphQL as:

1. a description of the response shape
2. a set of resolver fetch tasks
3. a plan for batching those tasks into simple SQL set lookups
4. an in-memory assembly step that rebuilds the nested JSON response

So the architecture is not:

- GraphQL tree -> one SQL tree

It is:

- GraphQL tree -> resolver work
- resolver work -> batched SQL sets
- SQL results -> assembled GraphQL tree

That is why batching matters so much. GraphQL makes it very easy to express N+1 behavior. SQLite makes it cheap to do set-oriented batched lookups like `IN (...)`, so the right compromise is usually many small, batched queries, not one huge join.

## Why Not One Giant *Flat Join*

SQL can represent nesting, but not the same way GraphQL does. The thing to
avoid is one giant **flat join** — the naive translation of nested GraphQL into
a single `JOIN`-heavy rowset. It has real downsides:

- rows explode because parent data repeats for every child row
- unions across block types become awkward
- nested blocks recurse in a way that does not map cleanly to flat joins
- rebuilding the exact GraphQL shape from one huge rowset is expensive and messy

Two different strategies avoid this, one per read path:

**Preview path — batched queries + in-memory assembly.** The general resolver
path (used for draft/preview reads, which mix normal links, lists, StructuredText
values, block-table unions, and nested StructuredText inside blocks) prefers:

- one root query for top-level rows
- batched link fetches
- batched StructuredText materialization
- in-memory reconstruction of the nested response

**Published reads.** SQLite returns one JSON column per supported root. It filters,
sorts and pages the records before projecting their fields. Each selected link uses
a correlated lookup. Link lists retain the order of the stored IDs, including
duplicates. The Worker batches further dependencies such as uploads and links inside
StructuredText blocks by ID for each level of the result.

## Service Binding vs D1

These are different latency domains.

### Worker-to-worker service binding

Service bindings are effectively internal calls. In our measurements, warm site requests track CMS internal timings closely, which is what you would expect if the binding overhead is negligible.

### D1

D1 uses SQLite semantics, but deployed D1 is not the same as opening a local SQLite file in-process.

The practical model is:

- local SQLite / local Miniflare: close to raw SQLite planner and index behavior
- deployed D1 binding: the fastest and correct production integration, but still a managed database service with real end-to-end request latency

So the answer to "is D1 basically SQLite query time?" is:

- locally: close enough for query-plan and index work
- deployed: no

Deployed D1 cost is better thought of as:

- SQL execution time
- plus service/request overhead
- plus cold/first-touch variance

That is why local SQLite measurements are useful for query-shape work, but real Workers + D1 measurements are still necessary.

## GraphQL To SQL

### Top-level record queries

This published page takes one SQL statement once the model definitions are warm.

```graphql
query {
  allPosts(first: 20, orderBy: [publishedDate_DESC]) {
    id
    title
    author { name }
  }
  _allPostsMeta { count }
}
```

The list uses `json_group_array(json_object(...))` over the page of posts. The
author lookup runs inside each object. The count is a second column in the same
`SELECT`, so SQLite can return both results in one round trip.

### Link fields

When a selection needs a separate lookup, the loader groups IDs across siblings.
Large sets use a single JSON array parameter to stay within D1's binding limit.

```sql
SELECT * FROM "content_author"
WHERE id IN (SELECT value FROM json_each(?))
  AND "_status" IN ('published', 'updated')
```

For reverse references through a single link, a correlated query picks the
requested page of IDs for each parent before loading the records. Reverse counts
also batch across parents. Both read the published link from the snapshot unless
the request has draft access and asks for drafts.

If the source model has exactly one non-localized date or date-time field,
reverse pages through a single link default to newest first, with ties in
insertion order. Set `orderBy` to choose another order.

### StructuredText fields

StructuredText is the most important performance-sensitive part of the system.

This is where the GraphQL-vs-SQL mismatch is most obvious. StructuredText is not one normal relation. It is:

- one DAST document stored on the parent
- block ids referenced from that document
- block payloads stored in relational block tables
- possibly more StructuredText fields nested inside those blocks

That is why StructuredText is handled as a materialization step rather than a SQL join problem.

There are two distinct modes.

#### Published mode

Published records store a materialized StructuredText envelope in `_published_snapshot`. That means GraphQL can often resolve blocks from a prebuilt JSON structure instead of querying block tables recursively at read time.

This is why published deep queries are relatively cheap.

Relevant file:

- [`src/services/publish-service.ts`](../../src/services/publish-service.ts)

#### Draft and preview mode

The custom executor can read `content { value }` from the draft row alone.
When a query selects blocks, the executor combines the requested fields across
aliases and uses the cached block schemas to load just those columns. At each
level it filters by ancestry and the IDs in the document. Each `UNION ALL`
combines up to five block tables. D1 runs larger groups as a batch.

The practical sequence is:

1. parse the DAST value
2. collect referenced block ids
3. fetch the matching block rows from the relevant block tables
4. recursively materialize nested StructuredText inside those blocks
5. assemble the final GraphQL field payload in memory

Relevant files:

- [`src/graphql/structured-text-loader.ts`](../../src/graphql/structured-text-loader.ts)
- [`src/services/structured-text-service.ts`](../../src/services/structured-text-service.ts)

## Indexing Strategy

### Block tables

Every block table gets a composite lookup index on the ancestry columns used by StructuredText resolution:

```sql
(_root_record_id,
 _root_field_api_key,
 _parent_container_model_api_key,
 _parent_field_api_key,
 _parent_block_id)
```

Without this, preview StructuredText resolution degenerates into repeated scans across block tables.

### Content tables

The [schema engine](../../src/schema-engine/sql-ddl.ts) indexes editable slugs, links,
dates, date-times and integers. It also creates composite indexes for link and
date pairs. Published slug and single-link filters and date ordering need separate
indexes because the draft can change while the public record stays the same.

For example, a published category page can use the following partial index.

```sql
CREATE INDEX "idx_content_post:published:category:published_date"
ON "content_post" (json_extract("_published_snapshot", '$.category'),
                   json_extract("_published_snapshot", '$.published_date'))
WHERE "_status" IN ('published', 'updated')
  AND json_extract("_published_snapshot", '$.category') IS NOT NULL
```

The [setup migration](../../README.md#database-setup) builds these indexes on
existing models. Only non-localized fields qualify. The indexes cost storage
and add work when records change. Renaming a content field also moves the
key in existing published snapshots so the index still finds the original value.

## What Is Fast

Usually fast:

- published list queries
- published deep StructuredText queries
- single-record lookups by indexed fields such as `slug`
- filtered lists aligned with indexed predicates and sort order

Fast because:

- published StructuredText is pre-materialized
- link resolution is batched
- top-level queries hit indexed content tables
- GraphQL schema work is cached
- setup/bootstrap is explicit and kept off the read path

## What Is Expensive

Still relatively expensive:

- preview list queries with deep StructuredText
- queries that return a lot of block payload
- query shapes that request many large JSON/text fields

Expensive because:

- preview must reconstruct StructuredText from relational block rows
- nested block payloads still need to be materialized
- total work scales with returned content volume, even when statement count is low

This is no longer primarily an N+1 statement-count problem. It is mostly a total-data-and-materialization-cost problem.

## Complexity Model

The current system does not expose a formal complexity score that accurately predicts SQL cost for arbitrary queries.

What we can say from measurement:

- published paths are close to flat in SQL statement count
- preview deep paths are now also close to flat in SQL statement count
- preview deep paths still scale roughly linearly with total StructuredText volume

So the dominant complexity drivers are now:

1. number of top-level records returned
2. number of linked records selected
3. total StructuredText block payload selected
4. whether the request is published or preview

What we did not observe in the measured paths:

- exponential SQL statement growth

What we still have not proven:

- a global upper bound for arbitrary GraphQL depth and breadth combinations

So the honest claim is not "GraphQL becomes optimal SQL automatically." The honest claim is:

- the common query families in this codebase are engineered to batch well
- the resulting SQL is simple and index-friendly
- the measured cost curve is much more predictable than naive resolver recursion
- preview StructuredText still scales with content volume because some work is fundamentally materialization work, not just lookup work

## Guardrails

The GraphQL handler currently enforces simple query limits:

- max depth
- max selection count

This is a coarse guardrail, not a precise cost model.

Relevant file:

- [`src/graphql/query-limits.ts`](../../src/graphql/query-limits.ts)

## Tradeoffs

### Pre-materialized published snapshots

Pros:

- very fast published reads
- avoids recursive block-table traversal at read time

Cons:

- publish path does more work
- storage overhead increases
- read behavior differs between published and preview modes

### Request-scoped batching

Pros:

- removes classic GraphQL N+1 behavior
- makes SQL statement count predictable for common query families
- lets SQLite do what it is good at: indexed set lookups such as `IN (...)`

Cons:

- more complexity in resolver infrastructure
- batching helps statement count more than raw payload size

### Relational block storage

Pros:

- draft editing model is normalized and explicit
- nested blocks can be addressed and validated structurally

Cons:

- preview reads are more expensive than reading a single JSON blob
- recursive materialization still costs real time as content volume grows

This is the central tradeoff in the architecture. Normalized relational block storage is excellent for validation, schema awareness, and draft editing. It is not as cheap to read as a fully precomputed JSON document. Published snapshots exist to bridge that gap for the delivery path.

### Automatic indexing

Pros:

- common query shapes perform well without manual tuning each time
- reduces full scans and temp B-trees

Cons:

- more indexes increase write cost
- generic indexing can still miss workload-specific combinations

## Measured Plateau

On the current local Miniflare-backed D1 benchmark fixture:

- published list and deep queries are close to flat in top-level SQL call count
- preview deep queries were reduced from many per-record operations to one batched materialization pass
- remaining preview cost grows roughly linearly with the amount of StructuredText returned

Iteration notes and benchmark files are recorded in:

- [`benchmarks/iterations-2026-03-16.md`](../../benchmarks/iterations-2026-03-16.md)

## Preview Optimization Results (2026-03-20)

An automated autoresearch loop ran 57 experiments against the blog benchmark suite (30 posts, nested StructuredText with 3-level block nesting). Results on a sum-of-medians metric across 10 queries (published + preview, multiple scales):

**325ms → 197.8ms (39% reduction)**

Key wins:

1. **Batched ancestry-group materialization** — one loader flush fetches block rows across all pending roots together instead of materializing each request sequentially (325→220ms)
2. **AST-driven link prefetch** — root query resolvers walk the GraphQL selection set and inline linked record rows via SQLite JSON subqueries, so link field resolvers return prefetched data (→216ms)
3. **AST-driven StructuredText bulk pre-materialization** — root query resolvers batch one `materializeStructuredTextValues()` call across all result records, caching ready envelopes so child resolvers skip per-record materialization (→212ms)
4. **Direct D1 hot path** — the innermost block fetch loop uses `prepare().bind().all()` directly, bypassing the Effect SQL wrapper overhead (→208ms)
5. **Cached block model whitelists** — block model schema's structured_text field whitelists are cached per materialization context (→207ms)
6. **Flat AST scan for prefetch** — cheaper selected-field-name scan replaces full nested selection-map construction (→200ms)
7. **Eager payload resolution** — prefetch resolves final `{ value, blocks, inlineBlocks, links }` payloads once per record so content field resolvers return cached objects (→197.8ms)

Explored and discarded (47 experiments):

- Concurrent Effect.forEach for block table queries — D1 contention regressed
- Concurrent `Effect.forEach` over D1's `batch()` API for the hot block-fetch loop — regressed under D1 contention (note: `batch()` itself *did* ship as the general batched-query fast path in [`src/db/run-batched-queries.ts`](../../src/db/run-batched-queries.ts), collapsing sibling statements into one hop; it carries the preview workload today. What regressed was fanning it out concurrently across block tables.)
- Breadth-first iterative materialization — bookkeeping overhead regressed
- Extending direct-D1 beyond the hot block fetch loop — always regressed
- Module-level prepared statement reuse — D1's own cache is better
- Various caching strategies (WeakMap validators, null-prototype objects, precomputed whitelists) — all regressed
- LEFT JOIN-based JSON projection for links — broke on self-referential cases

**Key insight**: The remaining preview bottleneck is not individual query cost — it's the number of sequential resolver round-trips. Further micro-optimization yields diminishing returns. The next win requires either (a) full SQLite JSON compilation that bypasses the resolver layer, or (b) accepting that preview materialization scales linearly with content volume by design.

## What to measure next

Use the [benchmark](../../benchmarks/README.md) to compare list size, nesting
depth and SQL statement counts. A single SQL statement can still scan the
whole table. Check `EXPLAIN QUERY PLAN` for filter and ordering changes. For
deep previews, compare the bytes returned by each level of block lookups and
the number of D1 round trips.
