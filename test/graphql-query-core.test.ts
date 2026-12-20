import { DatabaseSync, StatementSync } from "node:sqlite";
import { Effect, Layer } from "effect";
import { D1Client } from "@effect/sql-d1";
import { createWebHandler } from "../src/http/router.js";
import { SCHEMA_VERSION_TTL_MS } from "../src/services/schema-version.js";
import { SqlClient } from "effect/unstable/sql";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestApp, jsonRequest } from "./app-helpers.js";

// Include any database work that didn't make the final GraphQL trace.
async function observeReads<T>(run: () => Promise<T>) {
  const reads = vi.spyOn(StatementSync.prototype, "all");
  try {
    const result = await run();
    return {
      result,
      count: reads.mock.calls.length,
      maxBindings: Math.max(0, ...reads.mock.calls.map((args) => args.length)),
      payload: JSON.stringify(reads.mock.results),
    };
  } finally {
    reads.mockRestore();
  }
}

function contentSetup(handler: (request: Request) => Promise<Response>) {
  async function post(path: string, body?: Record<string, unknown>) {
    const response = await jsonRequest(handler, "POST", path, body);
    expect(response.ok, path).toBe(true);
    return response.json();
  }

  async function model(apiKey: string, fields: Record<string, string | Record<string, unknown>>, isBlock = false) {
    const { id } = await post("/api/models", { name: apiKey, apiKey, isBlock, hasDraft: !isBlock });
    for (const [key, definition] of Object.entries(fields)) {
      await post(`/api/models/${id}/fields`, {
        apiKey: key, label: key,
        ...(typeof definition === "string" ? { fieldType: definition } : definition),
      });
    }
    return id;
  }

  async function publish(modelApiKey: string, data: Record<string, unknown>) {
    const { id } = await post("/api/records", { modelApiKey, data });
    await post(`/api/records/${id}/publish?modelApiKey=${modelApiKey}`);
    return id;
  }

  return { model, publish, post };
}

// These integration tests each start workerd and provision a fresh D1 database.
const d1TestOptions = { timeout: 15_000 };

async function d1Fixture() {
  const { Miniflare } = await import("miniflare");
  const worker = new Miniflare({
    modules: true, script: "export default { fetch() { return new Response() } }",
    d1Databases: ["DB"], compatibilityDate: "2026-03-17",
  });
  onTestFinished(() => worker.dispose());
  const db = await worker.getD1Database("DB");
  const app = createWebHandler(D1Client.layer({ db }).pipe(Layer.orDie));
  const setup = contentSetup(app.fetch);
  await setup.post("/api/setup");
  return { ...setup, app };
}

function fixture() {
  const { handler, execute, sqlLayer } = createTestApp();
  const sql = (statement: string, params: string[] = []) => Effect.runPromise(Effect.gen(function* () {
    const client = yield* SqlClient.SqlClient;
    return yield* client.unsafe<{ detail: string }>(statement, params);
  }).pipe(Effect.provide(sqlLayer)));

  async function expectIndexedPost(field: string, slug: string, id: string) {
    const statements = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const query = `query Post($slug: String!) { post(filter: { ${field}: { eq: $slug } }) { id } }`;
      expect((await execute(query, { slug })).data).toEqual({ post: { id } });
      const lookup = statements.mock.calls.find(([text]) => text.includes('FROM "content_post"'))?.[0];
      expect(lookup).toBeDefined();
      const plan = await sql(`EXPLAIN QUERY PLAN ${lookup}`, [slug]);
      expect(plan.map((row) => row.detail)).toContainEqual(expect.stringMatching(/SEARCH .* USING INDEX/));
    } finally {
      statements.mockRestore();
    }
  }

  return { ...contentSetup(handler), sql, handler, expectIndexedPost, execute };
}

describe("GraphQL query execution", () => {
  it("shares cold metadata across concurrent published, preview and resolver reads", async () => {
    const { model, publish, execute, post } = fixture();
    await model("post", { title: "string" });
    await publish("post", { title: "First" });
    const query = "{ allPosts { title } }";
    const reads = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const [direct, http, preview, mixed] = await Promise.all([
        execute(query), post("/graphql", { query }), execute(query, {}, { includeDrafts: true }),
        post("/graphql", { query: "{ allPosts { title } details: allPosts { _modelApiKey } }" }),
      ]);
      for (const result of [direct, http, preview]) expect(result.data).toEqual({ allPosts: [{ title: "First" }] });
      expect(mixed.data).toEqual({ allPosts: [{ title: "First" }], details: [{ _modelApiKey: "post" }] });
      expect(reads.mock.calls.filter(([text]) => text.includes("FROM fields"))).toHaveLength(1);
      expect(reads.mock.calls.filter(([text]) => text.includes("FROM models"))).toHaveLength(1);
      expect(reads.mock.calls.filter(([text]) => text.includes("FROM locales"))).toHaveLength(1);
    } finally {
      reads.mockRestore();
    }
  });

  it("checks the shared schema version once when concurrent requests cross the cache TTL", async () => {
    const { model, publish, execute, post } = fixture();
    await model("post", { title: "string" });
    await publish("post", { title: "Current" });
    const query = "{ allPosts { title } }";
    await execute(query);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + SCHEMA_VERSION_TTL_MS + 1);
    const reads = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      const results = await Promise.all([execute(query), execute(query), post("/graphql", { query }), execute(query)]);
      for (const result of results) expect(result.data).toEqual({ allPosts: [{ title: "Current" }] });
      expect(reads.mock.calls.filter(([sql]) => sql.includes("_cms_meta"))).toHaveLength(1);
      expect(reads.mock.calls.some(([sql]) => sql.includes("FROM fields"))).toBe(false);
    } finally {
      reads.mockRestore();
      now.mockRestore();
    }
  });

  it("uses an indexed lookup for published slugs after upgrading a pre-index database", async () => {
    const { model, publish, post, sql, expectIndexedPost } = fixture();
    await model("post", { slug: "slug" });
    const id = await publish("post", { slug: "first" });
    // Recreate the v4 schema, keeping the content already published on it.
    await sql('DROP INDEX IF EXISTS "idx_content_post:published:slug"');
    await sql("DELETE FROM _cms_migrations WHERE version > 4");
    await post("/api/setup");
    await post("/api/setup");

    await expectIndexedPost("slug", "first", id);
  });

  it("keeps the published lookup indexed when a slug field changes name", async () => {
    const { model, publish, post, handler, expectIndexedPost } = fixture();
    const modelId = await model("post", {});
    const fieldPath = `/api/models/${modelId}/fields`;
    const { id } = await post(fieldPath, { apiKey: "slug", label: "Slug", fieldType: "slug" });
    const recordId = await publish("post", { slug: "first" });
    const renamed = await jsonRequest(handler, "PATCH", `${fieldPath}/${id}`, { apiKey: "permalink" });
    expect(renamed.ok).toBe(true);
    await expectIndexedPost("permalink", "first", recordId);
  });

  it("preserves published reverse links through a field rename with a pending edit", async () => {
    const { model, publish, post, handler, execute } = fixture();
    await model("category", { name: "string" });
    const arts = await publish("category", { name: "Arts" });
    const books = await publish("category", { name: "Books" });
    const modelId = await model("post", { title: "string" });
    const path = `/api/models/${modelId}/fields`;
    const field = await post(path, {
      apiKey: "category", label: "Category", fieldType: "link", validators: { item_item_type: ["category"] },
    });
    const id = await publish("post", { title: "First", category: arts });
    const edit = await jsonRequest(handler, "PATCH", `/api/records/${id}`, {
      modelApiKey: "post", data: { category: books },
    });
    expect(edit.ok).toBe(true);
    const renamed = await jsonRequest(handler, "PATCH", `${path}/${field.id}`, { apiKey: "section" });
    expect(renamed.ok).toBe(true);
    const query = `{ allCategories(orderBy: [name_ASC]) {
      posts: _allReferencingPosts { title }
      total: _allReferencingPostsMeta { count }
    } allPosts { section { name } } }`;
    const full = { posts: [{ title: "First" }], total: { count: 1 } };
    const empty = { posts: [], total: { count: 0 } };
    const published = { allCategories: [full, empty], allPosts: [{ section: { name: "Arts" } }] };
    expect((await execute(query)).data).toEqual(published);
    expect((await post("/graphql", { query })).data).toEqual(published);
    expect((await execute(query, {}, { includeDrafts: true })).data).toEqual({
      allCategories: [empty, full], allPosts: [{ section: { name: "Books" } }],
    });
  });

  it("keeps date ties in the same order when filtering by an indexed link", async () => {
    const { model, publish, execute } = fixture();
    await model("category", { name: "string" });
    const category = await publish("category", { name: "All" });
    await model("post", {
      title: "string", posted: "date",
      category: { fieldType: "link", validators: { item_item_type: ["category"] } },
    });
    for (const title of ["First", "Second", "Third"]) {
      await publish("post", { title, posted: "2025-08-14", category });
    }
    const result = await execute(`query Page($id: ItemId!) {
      allPosts(first: 2, orderBy: [posted_DESC]) { title }
      filtered: allPosts(first: 2, orderBy: [posted_DESC], filter: { category: { eq: $id } }) { title }
    }`, { id: category });
    const page = [{ title: "Third" }, { title: "Second" }];
    expect(result.data).toEqual({ allPosts: page, filtered: page });
  });

  it("orders published pages and reverse links by published dates until the edit goes live", async () => {
    const { model, publish, execute, handler, post } = fixture();
    await model("category", { name: "string" });
    const category = await publish("category", { name: "All" });
    await publish("category", { name: "Empty" });
    await model("post", {
      title: "string", posted: "date",
      category: { fieldType: "link", validators: { item_item_type: ["category"] } },
    });
    const id = await publish("post", { category, title: "First", posted: "2025-01-01" });
    await publish("post", { category, title: "Second", posted: "2025-02-01" });
    const edit = await jsonRequest(handler, "PATCH", `/api/records/${id}`, {
      modelApiKey: "post", data: { posted: "2025-03-01" },
    });
    expect(edit.ok).toBe(true);
    const query = `query Latest($id: ItemId!) {
      allPosts(first: 1, orderBy: [posted_DESC]) { title }
      filtered: allPosts(first: 1, orderBy: [posted_DESC], filter: { category: { eq: $id } }) { title }
      allCategories(orderBy: [name_ASC]) {
        recent: _allReferencingPosts(first: 1, orderBy: [posted_DESC]) { title }
      }
    }`;
    const page = (title: string) => ({
      allPosts: [{ title }], filtered: [{ title }],
      allCategories: [{ recent: [{ title }] }, { recent: [] }],
    });
    const variables = { id: category };
    expect((await execute(query, variables)).data).toEqual(page("Second"));
    expect((await post("/graphql", { query, variables })).data).toEqual(page("Second"));
    // A variable for the whole filter takes the custom executor. Directives
    // also exercise the schema's resolvers, including the count.
    const filter = { posted: { eq: "2025-01-01" } };
    const selector = "allPosts(filter: $filter, orderBy: [posted_DESC]) { title }";
    const filtered = await execute(`query Page($filter: PostFilter!) { ${selector} }`, { filter });
    expect(filtered.data).toEqual({ allPosts: [{ title: "First" }] });
    const resolved = await post("/graphql", {
      query: `query Page($filter: PostFilter!) {
        ${selector}
        latest: allPosts(first: 1, orderBy: [posted_DESC]) @include(if: true) { title }
        _allPostsMeta(filter: $filter) { count }
      }`,
      variables: { filter },
    });
    expect(resolved.errors).toBeUndefined();
    expect(resolved.data).toEqual({
      allPosts: [{ title: "First" }], latest: [{ title: "Second" }], _allPostsMeta: { count: 1 },
    });
    expect((await execute(query, variables, { includeDrafts: true })).data).toEqual(page("First"));
    await post(`/api/records/${id}/publish?modelApiKey=post`);
    expect((await execute(query, variables)).data).toEqual(page("First"));
  });

  it("returns the DAST document without loading unselected block payloads", async () => {
    const { model, publish, execute } = fixture();
    await model("quote", { caption: "string", body: "text" }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["quote"] } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "quote1" }] } };
    await publish("post", {
      content: { value, blocks: { quote1: { _type: "quote", caption: "123", body: "unselected".repeat(4096) } } },
    });
    await publish("post", {});
    const { result, payload } = await observeReads(() => execute("{ allPosts { content { value } } }"));
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ allPosts: [{ content: { value } }, { content: null }] });
    expect(payload).not.toContain("unselected");
    const blocks = await execute("{ allPosts { content { blocks { ... on QuoteRecord { caption } } } } }");
    expect(blocks.data).toEqual({ allPosts: [{ content: { blocks: [{ caption: "123" }] } }, { content: null }] });
  });

  it("reads draft document values without fetching their block tables", async () => {
    const { model, publish, handler } = fixture();
    await model("quote", { caption: "string" }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["quote"] } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "q" }] } };
    await publish("post", { content: { value, blocks: { q: { _type: "quote", caption: "Full block" } } } });

    const request = () => handler(new Request("http://localhost/graphql", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Include-Drafts": "true" },
      body: JSON.stringify({ query: "{ allPosts { content { value } } }" }),
    }));
    await request();
    const response = await request();
    expect(await response.json()).toEqual({ data: { allPosts: [{ content: { value } }] } });
    expect(response.headers.get("X-Sql-Statement-Count")).toBe("1");
  });

  it("keeps response aliases on selected document values and counts", async () => {
    const { model, publish, execute, handler } = fixture();
    await model("post", { content: "structured_text" });
    const value = { schema: "dast", document: { type: "root", children: [] } };
    await publish("post", { content: { value, blocks: {} } });
    const items = [{ body: { raw: value } }];
    const list = "items: allPosts { body: content { raw: value } }";
    const query = `{ ${list} totals: _allPostsMeta { n: count } }`;
    expect((await execute(query)).data).toEqual({ items, totals: { n: 1 } });
    const response = await jsonRequest(handler, "POST", "/graphql", { query });
    expect(await response.json()).toEqual({ data: { items, totals: { n: 1 } } });
    expect(response.headers.get("X-Published-Fast-Path-Sql-Count")).toBe("1");
    expect((await execute(`{ ${list} }`, {}, { includeDrafts: true })).data).toEqual({ items });
  });

  it("reuses block schemas for draft pages and refreshes them after a field change", async () => {
    const { model, publish, execute, post, handler } = fixture();
    const quote = await model("quote", { caption: "string" }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["quote"] } },
    });
    const content = (id: string, fields: Record<string, string>) => ({
      value: { schema: "dast", document: { type: "root", children: [{ type: "block", item: id }] } },
      blocks: { [id]: { _type: "quote", ...fields } },
    });
    const id = await publish("post", { content: content("q1", { caption: "First" }) });
    const query = "{ allPosts { content { blocks { ... on QuoteRecord { caption } } } } }";
    await execute(query, {}, { includeDrafts: true });
    const { result, count } = await observeReads(() => execute(query, {}, { includeDrafts: true }));
    expect(result.data).toEqual({ allPosts: [{ content: { blocks: [{ caption: "First" }] } }] });
    expect(count).toBe(2);
    await post(`/api/models/${quote}/fields`, { apiKey: "author", label: "Author", fieldType: "string" });
    const response = await jsonRequest(handler, "PATCH", `/api/records/${id}`, {
      modelApiKey: "post", data: { content: content("q2", { caption: "Second", author: "Ada" }) },
    });
    expect(response.ok).toBe(true);
    const updated = await execute(query.replace("caption", "caption author"), {}, { includeDrafts: true });
    expect(updated.data).toEqual({ allPosts: [{ content: { blocks: [{ caption: "Second", author: "Ada" }] } }] });
  });

  it("reads the union of requested draft block fields only once across aliases", async () => {
    const { model, publish, execute } = fixture();
    await model("quote", { caption: "string", author: "string", body: "text" }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["quote"] } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "q" }] } };
    await publish("post", { content: { value, blocks: {
      q: { _type: "quote", caption: "First", author: "Ada", body: "unselected".repeat(4096) },
    } } });
    const query = `{ allPosts {
      a: content { blocks { ... on QuoteRecord { caption } } }
      b: content { blocks { ... on QuoteRecord { author } } }
    } }`;
    const run = () => execute(query, {}, { includeDrafts: true });
    await run();
    const { result, count, payload } = await observeReads(run);
    expect(result.data).toEqual({ allPosts: [{
      a: { blocks: [{ caption: "First" }] }, b: { blocks: [{ author: "Ada" }] },
    }] });
    expect(count).toBe(2);
    expect(payload).not.toContain("unselected");
  });

  it("merges repeated block selections by type before projecting published and draft fields", async () => {
    const { model, publish, execute, post } = fixture();
    await model("quote", { caption: "string", author: "string" }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["quote"] } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "q" }] } };
    await publish("post", { content: { value, blocks: {
      q: { _type: "quote", caption: "First", author: "Ada" },
    } } });
    const query = `{ allPosts {
      content { blocks { __typename ... on QuoteRecord { caption } } }
      content { blocks { ... on QuoteRecord { by: author } } }
    } }`;
    const data = { allPosts: [{ content: {
      blocks: [{ __typename: "QuoteRecord", caption: "First", by: "Ada" }],
    } }] };
    expect((await execute(query)).data).toEqual(data);
    expect((await post("/graphql", { query })).data).toEqual(data);
    const run = () => execute(query, {}, { includeDrafts: true });
    await run();
    const { result, count } = await observeReads(run);
    expect(result.data).toEqual(data);
    expect(count).toBe(2);
  });

  it("shares a draft block's linked record across aliases without losing requested fields", async () => {
    const { model, publish, execute, handler } = fixture();
    await model("writer", { name: "string", role: "string", bio: "text" });
    const writer = await publish("writer", { name: "Ada", role: "Author", bio: "unselected".repeat(4096) });
    await model("quote", {
      by: { fieldType: "link", validators: { item_item_type: ["writer"] } },
    }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["quote"] } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "q" }] } };
    await publish("post", { content: { value, blocks: { q: { _type: "quote", by: writer } } } });
    const query = `{ allPosts { content { blocks {
      ... on QuoteRecord { person: by { name } credit: by { role } }
    } } } }`;
    const data = { allPosts: [{ content: { blocks: [{ person: { name: "Ada" }, credit: { role: "Author" } }] } }] };
    expect((await execute(query, {}, { includeDrafts: true })).data).toEqual(data);
    const { result, count, payload } = await observeReads(() => handler(new Request("http://localhost/graphql", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Include-Drafts": "true" },
      body: JSON.stringify({ query }),
    })));
    expect(await result.json()).toEqual({ data });
    expect(count).toBe(3);
    expect(payload).not.toContain("unselected");
  });

  it("batches draft block tables within D1's compound query limit", d1TestOptions, async () => {
    const { model, publish, app } = await d1Fixture();
    const types = Array.from({ length: 6 }, (_, i) => `card${i}`);
    for (const type of types) await model(type, {}, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: types } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "card" }] } };
    await publish("post", { content: { value, blocks: { card: { _type: "card5" } } } });
    const query = "{ allPosts { content { blocks { __typename } } } }";
    const data = { allPosts: [{ content: { blocks: [{ __typename: "Card5Record" }] } }] };
    expect((await app.execute(query, {}, { includeDrafts: true })).data).toEqual(data);
    const response = await app.fetch(new Request("http://localhost/graphql", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Include-Drafts": "true" },
      body: JSON.stringify({ query }),
    }));
    expect(await response.json()).toEqual({ data });
    // A root lookup and two statements in one D1 batch.
    expect(response.headers.get("X-Sql-Statement-Count")).toBe("3");
    expect(response.headers.get("X-Sql-Hop-Count")).toBe("2");
  });

  it("keeps many paged roots inside D1's per-statement binding limit", d1TestOptions, async () => {
    const { model, publish, app } = await d1Fixture();
    await model("post", { title: "string" });
    await publish("post", { title: "First" });
    await publish("post", { title: "Second" });
    const keys = Array.from({ length: 34 }, (_, i) => `page${i}`);
    const query = `{ ${keys.map((key) =>
      `${key}: allPosts(filter: { title: { neq: "" } }, orderBy: [title_ASC], first: 1, skip: 1) { title }`
    ).join("\n")} }`;
    const data = Object.fromEntries(keys.map((key) => [key, [{ title: "Second" }]]));
    expect((await app.execute(query)).data).toEqual(data);
    const response = await jsonRequest(app.fetch, "POST", "/graphql", { query });
    expect(await response.json()).toEqual({ data });
    expect(response.headers.get("X-Published-Fast-Path-Sql-Count")).toBe("2");
  });

  it("projects wide published records on D1, including nulls and nested objects", d1TestOptions, async () => {
    const { model, publish, app } = await d1Fixture();
    await model("person", { name: "string" });
    const author = await publish("person", { name: "Ada" });
    await model("post", {
      title: "string", note: "text", author: { fieldType: "link", validators: { item_item_type: ["person"] } },
    });
    await publish("post", { title: "Selected", author });
    const keys = Array.from({ length: 64 }, (_, i) => `alias${i}`);
    const query = `{ allPosts { ${keys.map((key) => key + ": title").join(" ")} note author { name } } }`;
    const data = { allPosts: [{
      ...Object.fromEntries(keys.map((key) => [key, "Selected"])), note: null, author: { name: "Ada" },
    }] };
    expect((await app.execute(query)).data).toEqual(data);
    const response = await jsonRequest(app.fetch, "POST", "/graphql", { query });
    expect(await response.json()).toEqual({ data });
    expect(response.headers.get("X-Published-Fast-Path-Sql-Count")).toBe("1");
  });

  it("reads only the requested version of linked fields across preview and published requests", async () => {
    const { model, publish, handler, execute, post } = fixture();
    await model("person", { name: "string", bio: "text" });
    const author = await publish("person", { name: "Ada", bio: "unselected".repeat(4096) });
    await model("post", { author: { fieldType: "link", validators: { item_item_type: ["person"] } } });
    await publish("post", { author });
    const query = "{ allPosts { author { name } } }";
    const published = { allPosts: [{ author: { name: "Ada" } }] };
    const updated = { allPosts: [{ author: { name: "Grace" } }] };
    expect((await execute(query)).data).toEqual(published);
    const edited = await jsonRequest(handler, "PATCH", `/api/records/${author}`, {
      modelApiKey: "person", data: { name: "Grace" },
    });
    expect(edited.ok).toBe(true);
    const { result: preview, payload } = await observeReads(() => handler(new Request("http://localhost/graphql", {
      method: "POST", headers: { "Content-Type": "application/json", "X-Include-Drafts": "true" },
      body: JSON.stringify({ query }),
    })));
    expect(await preview.json()).toEqual({ data: updated });
    expect(payload).not.toContain("unselected");
    expect((await execute(query)).data).toEqual(published);
    await post(`/api/records/${author}/publish?modelApiKey=person`);
    expect((await execute(query)).data).toEqual(updated);
  });

  it("projects only requested fields and simple links alongside a recursive field", async () => {
    const { model, publish, handler } = fixture();
    await model("person", { name: "string" });
    const person = await publish("person", { name: "Ada" });
    await model("post", {
      author: { fieldType: "link", validators: { item_item_type: ["person"] } },
      point: "lat_lon", article: "text",
    });
    await publish("post", {
      author: person, point: { latitude: 64, longitude: -21 }, article: "unselected".repeat(4096),
    });

    const request = () => handler(new Request("http://localhost/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: `{
        allPosts { by: author { name } location: point { lat: latitude } point { longitude } }
      }` }),
    }));
    await request();
    const { result: response, payload } = await observeReads(request);
    expect(await response.json()).toEqual({
      data: { allPosts: [{ by: { name: "Ada" }, location: { lat: 64 }, point: { longitude: -21 } }] },
    });
    expect(response.headers.get("X-Published-Fast-Path-Sql-Count")).toBe("1");
    expect(payload).not.toContain("unselected");
  });

  it("keeps singular queries without a selector null on non-singleton models", async () => {
    const { model, publish, execute, post } = fixture();
    await model("post", { title: "string" });
    await publish("post", { title: "First" });
    const query = "{ post { __typename id } allPosts { title } }";
    const data = { post: null, allPosts: [{ title: "First" }] };
    expect((await execute(query)).data).toEqual(data);
    expect((await post("/graphql", { query })).data).toEqual(data);
  });

  it("validates required variables per request before running any roots", async () => {
    const { model, publish, execute, post } = fixture();
    await model("post", { title: "string" });
    const id = await publish("post", { title: "First" });
    const query = "query Detail($id: ItemId!) { post(id: $id) { title } }";
    expect((await execute(query, { id })).data).toEqual({ post: { title: "First" } });
    const missing = await execute(query);
    expect(missing.errors?.[0].message).toContain('Variable "$id"');
    const preview = await execute(query, { id: null }, { includeDrafts: true });
    expect(preview.errors?.[0].message).toContain('Variable "$id"');
    const mixed = await post("/graphql", {
      query: "query Detail($id: ItemId!) { post(id: $id) { title } allPosts { _modelApiKey } }",
      variables: { id: null },
    });
    expect(mixed.errors?.[0].message).toContain('Variable "$id"');
    expect(mixed.data).toBeUndefined();
    expect((await execute(query, { id })).data).toEqual({ post: { title: "First" } });
  });

  it("projects type names and parameterized ID lookups together without reading whole snapshots", async () => {
    const { model, publish, execute, handler } = fixture();
    await model("writer", { name: "string" });
    const author = await publish("writer", { name: "Ada" });
    await model("post", {
      author: { fieldType: "link", validators: { item_item_type: ["writer"] } }, body: "text",
    });
    const id = await publish("post", { author, body: "unselected".repeat(4096) });
    const query = `query Detail($id: ItemId!) {
      item: post(id: $id) { kind: __typename id author { __typename name } }
      allPosts { __typename id }
    }`;
    const allPosts = [{ __typename: "PostRecord", id }];
    expect((await execute(query, { id: "missing" })).data).toEqual({ item: null, allPosts });
    const { result: response, count, payload } = await observeReads(() => handler(new Request("http://localhost/graphql", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { id } }),
    })));
    expect(await response.json()).toEqual({
      data: { item: { kind: "PostRecord", id, author: { __typename: "WriterRecord", name: "Ada" } }, allPosts },
    });
    expect(count).toBe(1);
    expect(payload).not.toContain("unselected");
  });

  it("preserves objects and nulls inside a published link list", async () => {
    const { model, publish, execute, post } = fixture();
    await model("team", { name: "string" });
    const team = await publish("team", { name: "Engineering" });
    await model("person", { team: { fieldType: "link", validators: { item_item_type: ["team"] } } });
    const member = await publish("person", { team });
    const guest = await publish("person", {});
    await model("post", { authors: { fieldType: "links", validators: { items_item_type: ["person"] } } });
    await publish("post", { authors: [guest, member] });
    const query = "{ allPosts { authors { team { name } } } }";
    const data = { allPosts: [{ authors: [{ team: null }, { team: { name: "Engineering" } }] }] };
    expect((await post("/graphql", { query })).data).toEqual(data);
    const { result, count } = await observeReads(() => execute(query));
    expect(result.data).toEqual(data);
    expect(count).toBe(1);
  });

  it("projects ordered link lists and nested media without fetching unrelated record fields", async () => {
    const { model, publish, post, execute } = fixture();
    const asset = await post("/api/assets", { filename: "photo.jpg", mimeType: "image/jpeg", size: 128 });
    await model("person", { name: "string", bio: "text", portrait: "media" });
    const ada = await publish("person", { name: "Ada", bio: "unselected".repeat(4096), portrait: asset.id });
    const grace = await publish("person", { name: "Grace" });
    await model("post", { guests: { fieldType: "links", validators: { items_item_type: ["person"] } } });
    await publish("post", { guests: [grace, ada] });
    await publish("post", {});
    const query = `{ allPosts { speakers: guests { name image: portrait { filename } } } }`;
    await execute(query);
    const { result, count, payload } = await observeReads(() => execute(query));
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({ allPosts: [
      { speakers: [{ name: "Grace", image: null }, { name: "Ada", image: { filename: "photo.jpg" } }] },
      { speakers: [] },
    ] });
    expect(count).toBe(2);
    expect(payload).not.toContain("unselected");
  });

  it("projects just the requested published fields when a query supplies a filter object", async () => {
    const { model, publish, execute, post } = fixture();
    await model("post", { title: "string", body: "text", featured: "boolean" });
    await publish("post", { title: "First", body: "unselected".repeat(4096), featured: true });
    await publish("post", { title: "Second", featured: false });
    const query = "query Page($filter: PostFilter!) { allPosts(filter: $filter) { title featured } }";
    const variables = { filter: { title: { eq: "First" } } };
    const data = { allPosts: [{ title: "First", featured: true }] };
    expect((await post("/graphql", { query, variables })).data).toEqual(data);
    const { result, count, payload } = await observeReads(() => execute(query, variables));
    expect(result.data).toEqual(data);
    expect(count).toBe(1);
    expect(payload).not.toContain("unselected");
  });

  it("keeps list and count filters within D1's binding limit", async () => {
    const { model, publish, execute, handler } = fixture();
    await model("post", { title: "string" });
    const id = await publish("post", { title: "Selected" });
    await publish("post", { title: "Other" });
    const ids = [id, ...Array.from({ length: 119 }, (_, index) => `other${index}`)];
    const query = `query Page($ids: [ItemId!]!) {
      allPosts(filter: { id: { in: $ids } }) { title }
      _allPostsMeta(filter: { id: { notIn: $ids } }) { count }
    }`;
    const data = { allPosts: [{ title: "Selected" }], _allPostsMeta: { count: 1 } };
    expect((await execute(query, { ids })).data).toEqual(data);
    const { result: response, count, maxBindings } = await observeReads(
      () => jsonRequest(handler, "POST", "/graphql", { query, variables: { ids } }),
    );
    expect(await response.json()).toEqual({ data });
    expect(count).toBe(1);
    expect(maxBindings).toBeLessThanOrEqual(100);
  });

  it("batches large galleries within D1's binding limit, keeping per-use metadata", async () => {
    const { model, sql, publish, execute } = fixture();
    await model("post", { gallery: "media_gallery" });
    const ids = Array.from({ length: 120 }, (_, index) => `asset${index}`);
    await sql(`INSERT INTO assets (id, filename, mime_type, size, r2_key, created_at, updated_at)
      SELECT value, value || '.png', 'image/png', 32, value, datetime('now'), datetime('now') FROM json_each(?)`,
    [JSON.stringify(ids)]);
    const gallery = [...ids, { upload_id: ids[0], alt: "Second use" }];
    await publish("post", { gallery });
    const query = "{ allPosts { gallery { id alt } } }";
    await execute(query);
    const { result, count, maxBindings } = await observeReads(() => execute(query));
    expect(result.data).toEqual({ allPosts: [{
      gallery: [...ids.map((id) => ({ id, alt: null })), { id: ids[0], alt: "Second use" }],
    }] });
    expect(count).toBe(2);
    expect(maxBindings).toBeLessThanOrEqual(100);
  });

  it("uses current variables when projecting images from a cached plan", async () => {
    const { model, publish, post, execute } = fixture();
    await model("post", { photo: "media" });
    const asset = await post("/api/assets", {
      filename: "photo.jpg", mimeType: "image/jpeg", size: 5000, width: 1024, height: 512,
    });
    await publish("post", { photo: asset.id });
    const query = `query Images($width: Int!) {
      allPosts { photo { responsiveImage(transforms: { width: $width }) { width height } } }
    }`;
    for (const width of [120, 320]) {
      const result = await execute(query, { width });
      expect(result.data).toEqual({ allPosts: [{ photo: { responsiveImage: { width, height: width / 2 } } }] });
    }
  });

  it("loads only the media selected for each linked record in a block", async () => {
    const { model, post, publish, execute, handler } = fixture();
    await model("person", { name: "string", portrait: "media" });
    const image = await post("/api/assets", { filename: "unselected.png", size: 16, mimeType: "image/png" });
    const author = await publish("person", { name: "Ada", portrait: image.id });
    const guest = await publish("person", { name: "Grace" });
    const person = { fieldType: "link", validators: { item_item_type: ["person"] } };
    await model("panel", { author: person, guest: person }, true);
    await model("post", {
      content: { fieldType: "structured_text", validators: { structured_text_blocks: ["panel"] } },
    });
    const value = { schema: "dast", document: { type: "root", children: [{ type: "block", item: "panel1" }] } };
    await publish("post", { content: { value, blocks: { panel1: { _type: "panel", author, guest } } } });
    const query = `{ allPosts { content { blocks {
      ... on PanelRecord { author { name } guest { portrait { url } } }
    } } } }`;
    await execute(query);
    const response = await jsonRequest(handler, "POST", "/graphql", { query });
    expect(await response.json()).toEqual({ data: { allPosts: [{ content: { blocks: [{
      author: { name: "Ada" }, guest: { portrait: null },
    }] } }] } });
    expect(response.headers.get("X-Published-Fast-Path-Sql-Count")).toBe("2");

    await post(`/api/records/${author}/unpublish?modelApiKey=person`);
    expect((await execute(query)).data).toEqual({ allPosts: [{ content: { blocks: [{
      author: null, guest: { portrait: null },
    }] } }] });
  });

  it("reads supported roots together once on a mixed page, with fresh variables on each request", async () => {
    const { model, publish, execute } = fixture();
    await model("post", { title: "string" });
    await publish("post", { title: "One" });
    await publish("post", { title: "Two" });

    const query = `query Page($limit: Int!, $title: String!) {
      items: allPosts(first: $limit, orderBy: [title_ASC]) { ...Summary }
      _allPostsMeta { count }
      detail: post(filter: { title: { eq: $title } }) { ...Summary _modelApiKey }
    }
    fragment Summary on PostRecord { title }`;
    await execute(query, { limit: 2, title: "One" });
    const { result, count } = await observeReads(() => execute(query, { limit: 1, title: "Two" }));
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      items: [{ title: "One" }],
      _allPostsMeta: { count: 2 },
      detail: { title: "Two", _modelApiKey: "post" },
    });
    expect(count).toBe(2);
  });

  it("keeps scalar types when a sibling field needs JS projection", async () => {
    const { model, publish, execute } = fixture();
    await model("post", { title: "string", excerpt: "text", featured: "boolean", point: "lat_lon" });
    await publish("post", {
      title: "123", excerpt: "false", featured: true, point: { latitude: 64, longitude: -21 },
    });

    const result = await execute("{ allPosts { title excerpt featured point { latitude } } }");
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      allPosts: [{ title: "123", excerpt: "false", featured: true, point: { latitude: 64 } }],
    });
  });

  it("merges nested selections that share a response key across fragments", async () => {
    const { model, publish, execute, post } = fixture();
    await model("person", { name: "string" });
    const id = await publish("person", { name: "Ada" });
    await model("post", { author: { fieldType: "link", validators: { item_item_type: ["person"] } } });
    await publish("post", { author: id });
    const query = `{ allPosts { ...Byline by: author { id } } }
      fragment Byline on PostRecord { by: author { name } }`;
    const data = { allPosts: [{ by: { name: "Ada", id } }] };
    expect((await execute(query)).data).toEqual(data);
    expect((await post("/graphql", { query })).data).toEqual(data);
    expect((await execute(query, {}, { includeDrafts: true })).data).toEqual(data);
  });

  it("resolves directives and defaults per request when reusing a document", async () => {
    const { model, publish, execute, handler } = fixture();
    await model("post", { title: "string", excerpt: "text" });
    await publish("post", { title: "First", excerpt: "Preview" });
    await publish("post", { title: "Second", excerpt: "Another preview" });
    const query = `query Page($limit: Int = 1, $preview: Boolean! = false) {
      allPosts(first: $limit, orderBy: [title_ASC]) { title excerpt @include(if: $preview) }
    }`;
    expect((await execute(query)).data).toEqual({ allPosts: [{ title: "First" }] });
    const response = await handler(new Request("http://localhost/graphql", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { limit: 2, preview: true } }),
    }));
    expect(await response.json()).toEqual({
      data: { allPosts: [{ title: "First", excerpt: "Preview" }, { title: "Second", excerpt: "Another preview" }] },
    });
    expect((await execute(query, {}, { includeDrafts: true })).data).toEqual({ allPosts: [{ title: "First" }] });
  });

  it("paginates reverse links in SQL per parent, including filters and offsets", async () => {
    const { model, publish, execute } = fixture();
    await model("category", { name: "string" });
    await model("post", {
      title: "string", featured: "boolean",
      category: { fieldType: "link", validators: { item_item_type: ["category"] } },
    });
    for (const name of ["Arts", "Books"]) {
      const category = await publish("category", { name });
      for (const suffix of ["A", "B", "C", "D"]) {
        await publish("post", { category, title: name + suffix, featured: suffix !== "D" });
      }
    }
    const query = `{ allCategories(orderBy: [name_ASC]) { name
      page: _allReferencingPosts(first: 1, skip: 1, orderBy: [title_DESC], filter: { featured: { eq: true } }) {
        title
      }
    } }`;
    await execute(query);
    const { result, count, payload } = await observeReads(() => execute(query));
    expect(result.errors).toBeUndefined();
    expect(result.data).toEqual({
      allCategories: [{ name: "Arts", page: [{ title: "ArtsB" }] }, { name: "Books", page: [{ title: "BooksB" }] }],
    });
    expect(count).toBe(2);
    expect(payload).not.toContain("BooksC");
  });

  it("keeps the newest reverse links first when the model has a date and no explicit ordering", async () => {
    const { model, publish, execute, post } = fixture();
    await model("category", { name: "string" });
    const category = await publish("category", { name: "All" });
    await publish("category", { name: "Empty" });
    await model("post", {
      posted: "date", title: "string",
      category: { fieldType: "link", validators: { item_item_type: ["category"] } },
    });
    await publish("post", { category, posted: "2025-01-01", title: "Older" });
    await publish("post", { category, posted: "2025-02-01", title: "First" });
    await publish("post", { category, posted: "2025-02-01", title: "Second" });
    const query = "{ allCategories(orderBy: [name_ASC]) { posts: _allReferencingPosts(first: 2) { title } } }";
    const data = { allCategories: [{ posts: [{ title: "First" }, { title: "Second" }] }, { posts: [] }] };
    expect((await execute(query)).data).toEqual(data);
    expect((await post("/graphql", { query })).data).toEqual(data);
    expect((await execute(query, {}, { includeDrafts: true })).data).toEqual(data);
  });

  it("batches reverse counts and keeps membership consistent with the requested version", async () => {
    const { model, publish, execute, handler } = fixture();
    await model("category", { name: "string" });
    const oldCategory = await publish("category", { name: "Arts" });
    const newCategory = await publish("category", { name: "Books" });
    await model("post", {
      title: "string", category: { fieldType: "link", validators: { item_item_type: ["category"] } },
    });
    const id = await publish("post", { title: "Moved", category: oldCategory });
    const edit = await jsonRequest(handler, "PATCH", `/api/records/${id}`, {
      modelApiKey: "post", data: { category: newCategory },
    });
    expect(edit.ok).toBe(true);
    const query = `{ allCategories(orderBy: [name_ASC]) {
      items: _allReferencingPosts(first: 1) { title }
      total: _allReferencingPostsMeta(filter: { title: { eq: "Moved" } }) { count }
    } }`;
    const full = { items: [{ title: "Moved" }], total: { count: 1 } };
    const empty = { items: [], total: { count: 0 } };
    expect((await execute(query, {}, { includeDrafts: true })).data).toEqual({ allCategories: [empty, full] });
    // Warm published metadata before measuring the three content reads.
    expect((await execute(query)).data).toEqual({ allCategories: [full, empty] });
    const response = await jsonRequest(handler, "POST", "/graphql", { query });
    expect(await response.json()).toEqual({ data: { allCategories: [full, empty] } });
    expect(response.headers.get("X-Sql-Statement-Count")).toBe("3");
  });
});
