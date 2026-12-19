# GraphQL delivery on local D1, December 19, 2026

The mixed page dropped from nine SQL reads to two. Reading only the DAST values
of 36 draft posts dropped from 13 reads to one. Small queries that already took
one statement stayed close to their previous median. Some of their p95s increased.

Each cell shows the starting revision `ded686e` → `3590753`. Times are in
milliseconds on Node 24.18.1 with Miniflare 4.20260317.1. HTTP includes building
the request, calling the router and decoding the JSON. These timings exclude
network latency, Worker startup and the first schema load.

## 100 posts, 100 samples per version

| Query | `execute()` median | POST median | `execute()` p95 | POST p95 | SQL reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| `singleton_minimal` | 2.68 → 2.67 | 2.80 → 2.74 | 3.46 → 3.25 | 4.63 → 3.80 | 1 → 1 |
| `list_summary_12` | 2.92 → 2.87 | 2.99 → 2.96 | 3.86 → 3.50 | 3.40 → 3.74 | 1 → 1 |
| `list_deep_36` | 22.93 → 5.58 | 21.80 → 6.05 | 27.94 → 8.20 | 24.14 → 10.59 | 3 → 1 |
| `single_by_slug` | 9.05 → 3.14 | 8.28 → 2.93 | 11.43 → 4.14 | 11.85 → 3.44 | 3 → 1 |
| `filter_by_category` | 4.24 → 3.54 | 3.68 → 3.04 | 5.37 → 7.04 | 4.30 → 3.68 | 1 → 1 |
| `page_simulation` | 3.49 → 3.44 | 3.11 → 3.04 | 4.50 → 3.95 | 3.55 → 4.55 | 1 → 1 |
| `reverse_ref_all_categories` | 40.80 → 16.20 | 18.00 → 8.98 | 45.71 → 19.11 | 22.23 → 12.64 | 2 → 2 |
| `page_with_reverse_refs` | 17.45 → 11.77 | 16.86 → 11.50 | 26.73 → 19.93 | 25.34 → 17.77 | 6 → 4 |
| `multi_category_reverse_refs` | 21.92 → 10.38 | 21.08 → 9.85 | 25.72 → 13.63 | 25.05 → 13.07 | 3 → 3 |
| `mixed_page` | 37.11 → 6.69 | 33.62 → 6.48 | 44.59 → 11.84 | 40.32 → 8.53 | 9 → 2 |
| `draft_value_only` | 27.24 → 3.33 | 25.36 → 3.49 | 37.85 → 5.04 | 34.80 → 5.81 | 13 → 1 |
| `many_counts` | 9.12 → 5.03 | 9.16 → 5.08 | 12.34 → 5.66 | 13.88 → 7.75 | 4 → 2 |
| `posts_deep_36_preview` | 35.83 → 15.75 | 36.51 → 16.71 | 45.13 → 20.84 | 47.43 → 21.08 | 15 → 4 |

## 10,000 posts, 50 samples per version

The fixture repeats the 100 published posts with unique IDs and slugs. `slug_late`
looks up the last inserted post. The category page and missing slug each took one
SQL statement in both versions. An index replaced a scan in each case. The indexes
added 1,176 KiB to the local SQLite file.

| Query | `execute()` median | POST median | `execute()` p95 | POST p95 | SQL reads |
| --- | ---: | ---: | ---: | ---: | ---: |
| `filter_by_category` | 45.10 → 3.85 | 45.48 → 3.91 | 49.22 → 6.56 | 47.41 → 7.22 | 1 → 1 |
| `slug_late` | 50.40 → 2.99 | 50.09 → 3.04 | 53.51 → 6.70 | 56.37 → 4.81 | 3 → 1 |
| `slug_missing` | 43.84 → 3.00 | 43.78 → 3.11 | 45.71 → 3.83 | 45.44 → 3.98 | 1 → 1 |

## HTTP in the local Workers runtime

A second run bundled each revision of the package and served it in a separate
local `workerd` instance with Miniflare D1. Both used the blog example’s
compatibility date (2024-12-01) and `nodejs_compat`, with the Node path import
and OS polyfill resolved at bundle time. This measures a full local request to
`POST /graphql`, including the response body. The Node measurements above
run the router in the caller’s process and reach D1 through Miniflare’s proxy.
Compare revisions within a table.

| Posts | Query | Median (ms) | p95 (ms) |
| ---: | --- | ---: | ---: |
| 100 | `singleton_minimal` | 2.04 → 2.03 | 2.84 → 2.40 |
| 100 | `list_summary_12` | 2.15 → 2.13 | 2.83 → 2.72 |
| 100 | `list_deep_36` | 16.75 → 4.48 | 18.37 → 5.52 |
| 100 | `single_by_slug` | 3.20 → 2.04 | 4.11 → 3.14 |
| 100 | `filter_by_category` | 2.70 → 2.08 | 3.29 → 2.53 |
| 100 | `page_simulation` | 2.02 → 1.92 | 2.22 → 2.29 |
| 100 | `reverse_ref_all_categories` | 7.93 → 4.11 | 12.14 → 6.61 |
| 100 | `page_with_reverse_refs` | 5.11 → 3.89 | 8.10 → 7.30 |
| 100 | `multi_category_reverse_refs` | 8.82 → 4.14 | 13.06 → 4.98 |
| 100 | `mixed_page` | 13.09 → 3.49 | 16.17 → 4.03 |
| 100 | `draft_value_only` | 6.74 → 2.47 | 10.35 → 2.90 |
| 100 | `many_counts` | 2.96 → 2.31 | 3.47 → 2.78 |
| 100 | `posts_deep_36_preview` | 10.98 → 7.29 | 15.66 → 12.94 |
| 10,000 | `filter_by_category` | 44.26 → 2.81 | 46.52 → 3.75 |
| 10,000 | `slug_late` | 44.42 → 2.28 | 46.63 → 3.19 |
| 10,000 | `slug_missing` | 42.88 → 2.05 | 44.57 → 2.84 |

## Method

Both versions read separate local D1 databases populated from the same fixture.
Each ran six warmups. The harness alternated which version ran first on every pair
of requests and verified equal response data before timing each case. A separate
SQLite run counted all SQL reads on a warm request, including work outside the
response trace. Counts matched across the two interfaces. The CLI prints the
HTTP header count. The old headers omitted some reads on mixed and preview
pages, so the two methods give different baseline counts for those queries.

## Run the suites

The [benchmark](./query-core.mts) runs one revision at a time. To compare
revisions without changing the current checkout, run the following from the
repository root with the dependencies installed. These commands seed a fresh
fixture per run. Expect some variation from the paired timings above.

```sh
base=$(mktemp -d)
git archive ded686e src migrations package.json | tar -xf - -C "$base"
ln -s "$PWD/node_modules" "$base/node_modules"
mkdir -p "$base/benchmarks" "$base/examples/blog"
cp benchmarks/query-core.mts benchmarks/blog-query-suite*.json "$base/benchmarks/"
cp examples/blog/seed.ts "$base/examples/blog/"

for suite in "$base/benchmarks/query-core.mts" benchmarks/query-core.mts; do
  BENCH_DB=d1 BENCH_WARMUP=6 BENCH_ITERATIONS=100 npx tsx "$suite"
  BENCH_DB=d1 BENCH_LOOKUPS=1 BENCH_WARMUP=6 npx tsx "$suite"
done
```
