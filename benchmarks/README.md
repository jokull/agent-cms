# Benchmarks

Primary goal:

- understand how GraphQL query shape maps to resolver and SQL cost
- measure optimizations one iteration at a time

## Compare `execute()` and `POST /graphql`

Run from the repository root with Node 24 and the workspace dependencies installed.

```bash
npx tsx benchmarks/query-core.mts
BENCH_DB=d1 npx tsx benchmarks/query-core.mts
BENCH_DB=d1 BENCH_LOOKUPS=1 npx tsx benchmarks/query-core.mts
```

The first command uses a temporary SQLite file. The second uses Miniflare's local D1
binding. Each run seeds the blog through the REST API, checks that both interfaces return
the same data, then reports median and p95 latency in milliseconds plus SQL statements
per warmed HTTP request. HTTP timings include creating the request and decoding the
response. The third command copies the seeded posts to 10,000 published rows
with distinct IDs and slugs and runs just the three lookup cases. All three
commands run in process without a server or Cloudflare account.

Defaults are `EXTRA_POST_COUNT=94` (100 posts total), `BENCH_WARMUP=5`, and
`BENCH_ITERATIONS=50`. Keep the dataset, runtime, and backend fixed when comparing runs.
Use a deployed Worker to measure network latency.

See the [before-and-after comparison](./query-core-2026-12-19.md) for paired
timings, SQL counts and instructions for running the same suite on an older revision.

## Benchmark a running Worker

1. Start the blog example locally:

```bash
cd examples/blog/cms
rm -rf .wrangler/state
npx wrangler dev --local
```

2. Seed it from another shell:

```bash
EXTRA_POST_COUNT=24 CMS_URL=http://127.0.0.1:8787 npx tsx examples/blog/seed.ts
```

3. Run the benchmark suite:

```bash
BENCH_ITERATIONS=7 node scripts/bench-blog.mjs
```

Results are written to `benchmarks/results/`.

Leave `BENCH_DEBUG_SQL` unset for normal delivery timings. Setting it to `1`
uses the GraphQL Yoga debug route, which is useful for checking resolver behavior.

## What to compare

- published vs preview (`X-Include-Drafts`)
- shallow list vs deep nested StructuredText queries
- filtered queries vs full scans
- median and p95 latency after each optimization round

## Iteration discipline

- change one thing at a time
- record the before/after result file
- keep notes on why the change should help
- stop when deltas flatten out or move to a different bottleneck
