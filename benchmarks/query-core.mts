// Run with npx tsx benchmarks/query-core.mts. No server or Cloudflare account required.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { D1Client } from "@effect/sql-d1";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { Layer } from "effect";
import { Miniflare } from "miniflare";
import { createWebHandler } from "../src/http/router.js";
import { seedBlog } from "../examples/blog/seed.js";
import published from "./blog-query-suite-published.json" with { type: "json" };
import fallback from "./blog-query-suite-yoga-fallback.json" with { type: "json" };
import scale from "./blog-query-suite-scale.json" with { type: "json" };

const origin = "http://localhost";
const backend = process.env.BENCH_DB ?? "sqlite";
assert.ok(backend === "sqlite" || backend === "d1", "BENCH_DB must be sqlite or d1");
const iterations = Number(process.env.BENCH_ITERATIONS ?? 50);
const warmups = Number(process.env.BENCH_WARMUP ?? 5);
const extra = Number(process.env.EXTRA_POST_COUNT ?? 94);
assert.ok(Number.isSafeInteger(iterations) && iterations > 0);
assert.ok(Number.isSafeInteger(warmups) && warmups >= 0);
assert.ok(Number.isSafeInteger(extra) && extra >= 0);

async function measure(run: () => Promise<unknown>) {
  for (let i = 0; i < warmups; i++) await run();
  const times: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(times.length * p) - 1].toFixed(3);
  return `${percentile(0.5)} / ${percentile(0.95)}`;
}

const dir = await mkdtemp(join(tmpdir(), "agent-cms-query-"));
const worker = backend === "d1" ? new Miniflare({
  modules: true, script: "export default { fetch() { return new Response() } }",
  d1Databases: ["DB"], compatibilityDate: "2026-03-17",
}) : null;
try {
  const layer = worker
    ? D1Client.layer({ db: await worker.getD1Database("DB") }).pipe(Layer.orDie)
    : SqliteClient.layer({ filename: join(dir, "blog.db"), disableWAL: true });
  const app = createWebHandler(layer);
  const setup = await app.fetch(new Request(`${origin}/api/setup`, { method: "POST" }));
  assert.ok(setup.ok, "Could not install the CMS schema");
  const { categoryId, postCount } = await seedBlog(app.fetch, origin, extra);
  const suite = [
    ...published,
    ...fallback,
    ...scale.filter((query) => query.includeDrafts),
    {
      name: "mixed_page",
      query: `{ siteSettings { siteName tagline defaultSeo { title } }
        allPosts(first: 36, orderBy: [publishedDate_DESC]) {
          id title slug content { value } author { id name } category { id name }
        }
        allCategories { id name } _allPostsMeta { count } }`,
    },
    {
      name: "draft_value_only", includeDrafts: true,
      query: "{ allPosts(first: 36, orderBy: [publishedDate_DESC]) { id title content { value } } }",
    },
    { name: "missing_slug", query: '{ post(filter: { slug: { eq: "missing-slug" } }) { id } }' },
  ];

  const results = [];
  for (const entry of suite) {
    const { query, includeDrafts = false } = entry;
    const variables = { ...("variables" in entry ? entry.variables : {}) };
    if ("categoryId" in variables) variables.categoryId = categoryId;
    const direct = async () => {
      const result = await app.execute(query, variables, { includeDrafts });
      assert.equal(result.errors, undefined, entry.name);
      return result.data;
    };
    const http = async () => {
      const response = await app.fetch(new Request(`${origin}/graphql`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Include-Drafts": String(includeDrafts) },
        body: JSON.stringify({ query, variables }),
      }));
      assert.ok(response.ok, entry.name);
      const result = await response.json();
      assert.equal(result.errors, undefined, entry.name);
      return { data: result.data, headers: response.headers };
    };
    const data = await direct();
    const { data: overHttp } = await http();
    assert.deepEqual(overHttp, JSON.parse(JSON.stringify(data)), entry.name);
    const directMs = await measure(direct);
    const httpMs = await measure(http);
    const { headers } = await http();
    results.push({
      query: entry.name,
      "execute ms": directMs,
      "POST ms": httpMs,
      "SQL statements": headers.get("X-Sql-Statement-Count") ?? headers.get("X-Published-Fast-Path-Sql-Count"),
    });
  }
  const engine = worker ? "Miniflare D1" : "SQLite";
  console.log(`\nLocal ${engine}, ${postCount} posts, ${iterations} runs after ${warmups} warmups. Times are median / p95.`);
  console.table(results);
} finally {
  await worker?.dispose();
  await rm(dir, { recursive: true, force: true });
}
