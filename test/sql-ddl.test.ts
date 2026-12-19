import { describe, it, expect } from "vitest";
import { Effect, Layer } from "effect";
import { SqliteClient } from "@effect/sql-sqlite-node";
import { SqlClient } from "effect/unstable/sql";
import {
  createContentTable,
  createBlockTable,
  migrateContentTable,
  dropTableSql,
  tableExists,
  getTableColumns,
} from "../src/schema-engine/sql-ddl.js";
import {
  insertRecord,
  selectAll,
  selectById,
  updateRecord,
  deleteRecord,
} from "../src/schema-engine/sql-records.js";

// In-memory SQLite layer for tests
const TestSqlLayer = SqliteClient.layer({ filename: ":memory:" });

/** Run an Effect with the test SQL layer */
function run<A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) {
  return Effect.runPromise(effect.pipe(Effect.provide(TestSqlLayer)));
}

describe("@effect/sql DDL operations", () => {
  it("creates a content table", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("post", [
          { apiKey: "title", fieldType: "string" },
          { apiKey: "views", fieldType: "integer" },
          { apiKey: "published", fieldType: "boolean" },
        ]);

        const exists = yield* tableExists("content_post");
        expect(exists).toBe(true);

        const cols = yield* getTableColumns("content_post");
        const colNames = cols.map((c) => c.name);
        expect(colNames).toContain("id");
        expect(colNames).toContain("_status");
        expect(colNames).toContain("_created_at");
        expect(colNames).toContain("title");
        expect(colNames).toContain("views");
        expect(colNames).toContain("published");

        const sql = yield* SqlClient.SqlClient;
        const indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_post")');
        expect(indexes.some((i) => i.name === "idx_content_post_views")).toBe(true);
        expect(indexes.some((i) => i.name === "idx_content_post_title")).toBe(false);
      })
    );
  });

  it("creates composite indexes for link plus temporal fields", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("entry", [
          { apiKey: "category", fieldType: "link" },
          { apiKey: "published_date", fieldType: "date" },
        ]);

        const sql = yield* SqlClient.SqlClient;
        const indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_entry")');
        expect(indexes.some((i) => i.name === "idx_content_entry_category_published_date")).toBe(true);
      })
    );
  });

  it("uses indexed published slug and link lookups, including ordered lists", async () => {
    await run(Effect.gen(function* () {
      yield* createContentTable("post", [
        { apiKey: "slug", fieldType: "slug" },
        { apiKey: "category", fieldType: "link" },
        { apiKey: "published_date", fieldType: "date" },
      ]);
      const sql = yield* SqlClient.SqlClient;
      for (const condition of [
        `json_extract(row_data."_published_snapshot", '$.slug') = ?`,
        ...["ASC", "DESC"].map((dir) =>
          `json_extract(row_data."_published_snapshot", '$.category') = ?
           ORDER BY json_extract(row_data."_published_snapshot", '$.published_date') ${dir}, row_data._rowid_ ${dir}`
        ),
      ]) {
        const plan = yield* sql.unsafe<{ detail: string }>(
          `EXPLAIN QUERY PLAN SELECT id FROM "content_post" row_data
           WHERE row_data."_status" IN ('published', 'updated') AND ${condition} LIMIT 20`,
          ["lookup"],
        );
        expect(plan.map((row) => row.detail)).toEqual([expect.stringContaining("SEARCH row_data USING INDEX")]);
      }
      yield* migrateContentTable("post", false, [{ apiKey: "title", fieldType: "string" }]);
      const leftover = yield* sql.unsafe(
        "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='content_post' AND sql IS NOT NULL",
      );
      expect(leftover).toHaveLength(0);
    }));
  });

  it("creates a block table", async () => {
    await run(
      Effect.gen(function* () {
        yield* createBlockTable("hero_section", [
          { apiKey: "headline", fieldType: "string" },
        ]);

        const cols = yield* getTableColumns("block_hero_section");
        const colNames = cols.map((c) => c.name);
        expect(colNames).toContain("id");
        expect(colNames).toContain("_root_record_id");
        expect(colNames).toContain("_root_field_api_key");
        expect(colNames).toContain("headline");
        expect(colNames).not.toContain("_status");

        const sql = yield* SqlClient.SqlClient;
        const indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("block_hero_section")');
        expect(indexes.some((i) => i.name === "idx_block_hero_section_lookup")).toBe(true);
      })
    );
  });

  it("adds the block lookup index for existing block tables during migration", async () => {
    await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql.unsafe(`
          CREATE TABLE "block_legacy_block" (
            "id" TEXT PRIMARY KEY,
            "_root_record_id" TEXT NOT NULL,
            "_root_field_api_key" TEXT NOT NULL,
            "_parent_container_model_api_key" TEXT NOT NULL,
            "_parent_block_id" TEXT,
            "_parent_field_api_key" TEXT NOT NULL,
            "_depth" INTEGER NOT NULL DEFAULT 0,
            "title" TEXT
          )
        `);

        yield* migrateContentTable("legacy_block", true, [
          { apiKey: "title", fieldType: "string" },
        ]);

        const indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("block_legacy_block")');
        expect(indexes.some((i) => i.name === "idx_block_legacy_block_lookup")).toBe(true);
      })
    );
  });

  it("migrates: creates table if missing", async () => {
    await run(
      Effect.gen(function* () {
        const result = yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
        ]);
        expect(result.created).toBe(true);
        expect(yield* tableExists("content_article")).toBe(true);
      })
    );
  });

  it("migrates: adds new columns", async () => {
    await run(
      Effect.gen(function* () {
        yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
        ]);

        const result = yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
          { apiKey: "body", fieldType: "text" },
        ]);

        expect(result.created).toBe(false);
        expect(result.columnsAdded).toEqual(["body"]);
      })
    );
  });

  it("migrates: drops removed columns", async () => {
    await run(
      Effect.gen(function* () {
        yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
          { apiKey: "temp", fieldType: "string" },
        ]);

        const result = yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
        ]);

        expect(result.columnsDropped).toEqual(["temp"]);
      })
    );
  });

  it("migrates: removing an indexed field via schema import (drops dependent index before DROP COLUMN)", async () => {
    await run(
      Effect.gen(function* () {
        yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
          { apiKey: "published_date", fieldType: "date" },
        ]);

        yield* insertRecord("content_article", {
          id: "rec_1",
          _status: "draft",
          _created_at: "2024-01-01",
          _updated_at: "2024-01-01",
          title: "Hello",
          published_date: "2024-01-01",
        });

        // Removing the indexed "published_date" field via a schema-import-style diff
        // must succeed even though idx_content_article_published_date references it.
        const result = yield* migrateContentTable("article", false, [
          { apiKey: "title", fieldType: "string" },
        ]);

        expect(result.columnsDropped).toEqual(["published_date"]);

        const sql = yield* SqlClient.SqlClient;
        const indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_article")');
        expect(indexes.some((i) => i.name === "idx_content_article_published_date")).toBe(false);

        const cols = yield* getTableColumns("content_article");
        expect(cols.map((c) => c.name)).not.toContain("published_date");
      })
    );
  });

  it("removing an indexed link+date pair drops the composite index before dropping either column", async () => {
    await run(
      Effect.gen(function* () {
        yield* migrateContentTable("entry", false, [
          { apiKey: "category", fieldType: "link" },
          { apiKey: "published_date", fieldType: "date" },
        ]);

        const sql = yield* SqlClient.SqlClient;
        let indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_entry")');
        expect(indexes.some((i) => i.name === "idx_content_entry_category_published_date")).toBe(true);

        // Drop the "category" link field — the composite index references it.
        const result = yield* migrateContentTable("entry", false, [
          { apiKey: "published_date", fieldType: "date" },
        ]);
        expect(result.columnsDropped).toEqual(["category"]);

        indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_entry")');
        expect(indexes.some((i) => i.name === "idx_content_entry_category_published_date")).toBe(false);
      })
    );
  });

  it("a renamed field keeps one editable and one published date index (#62)", async () => {
    await run(
      Effect.gen(function* () {
        yield* migrateContentTable("post", false, [
          { apiKey: "published_date", fieldType: "date" },
        ]);

        const sql = yield* SqlClient.SqlClient;
        let indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_post")');
        expect(indexes.some((i) => i.name === "idx_content_post_published_date")).toBe(true);

        // Simulate what field-service.ts's rename path does: rename the column directly,
        // leaving the old-named index in place (SQLite carries indexes through a rename).
        yield* sql.unsafe(`ALTER TABLE "content_post" RENAME COLUMN "published_date" TO "release_date"`);

        indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_post")');
        expect(indexes.some((i) => i.name === "idx_content_post_published_date")).toBe(true);

        // The next reconciliation pass must replace both old index names.
        yield* migrateContentTable("post", false, [
          { apiKey: "release_date", fieldType: "date" },
        ]);

        indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_post")');
        expect(indexes.map((i) => i.name).filter((name) => name.startsWith("idx_content_")).sort()).toEqual([
          "idx_content_post:published:release_date", "idx_content_post_release_date",
        ]);
      })
    );
  });

  it("a renamed model keeps one editable and one published date index under its new name (#62)", async () => {
    await run(
      Effect.gen(function* () {
        yield* migrateContentTable("draft_model", false, [
          { apiKey: "published_date", fieldType: "date" },
        ]);

        const sql = yield* SqlClient.SqlClient;
        // Simulate what model-service.ts's rename path does: rename the table directly.
        yield* sql.unsafe(`ALTER TABLE "content_draft_model" RENAME TO "content_final_model"`);

        let indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_final_model")');
        expect(indexes.some((i) => i.name === "idx_content_draft_model_published_date")).toBe(true);

        // The next reconciliation pass for the renamed model must replace the old-named
        // index with a new-named one rather than accumulate a duplicate.
        yield* migrateContentTable("final_model", false, [
          { apiKey: "published_date", fieldType: "date" },
        ]);

        indexes = yield* sql.unsafe<{ name: string }>('PRAGMA index_list("content_final_model")');
        expect(indexes.map((i) => i.name).filter((name) => name.startsWith("idx_content_")).sort()).toEqual([
          "idx_content_final_model:published:published_date", "idx_content_final_model_published_date",
        ]);
      })
    );
  });

  it("drops a table", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("doomed", []);
        expect(yield* tableExists("content_doomed")).toBe(true);
        yield* dropTableSql("content_doomed");
        expect(yield* tableExists("content_doomed")).toBe(false);
      })
    );
  });
});

describe("@effect/sql record operations", () => {
  it("inserts and reads records", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("post", [
          { apiKey: "title", fieldType: "string" },
          { apiKey: "views", fieldType: "integer" },
        ]);

        yield* insertRecord("content_post", {
          id: "rec_1",
          _status: "draft",
          _created_at: "2024-01-01",
          _updated_at: "2024-01-01",
          title: "Hello World",
          views: 42,
        });

        const all = yield* selectAll("content_post");
        expect(all).toHaveLength(1);
        expect(all[0].title).toBe("Hello World");
        expect(all[0].views).toBe(42);

        const one = yield* selectById("content_post", "rec_1");
        expect(one).not.toBeNull();
        expect(one!.title).toBe("Hello World");
      })
    );
  });

  it("updates records", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("post", [
          { apiKey: "title", fieldType: "string" },
        ]);

        yield* insertRecord("content_post", {
          id: "rec_1",
          _status: "draft",
          _created_at: "2024-01-01",
          _updated_at: "2024-01-01",
          title: "Original",
        });

        yield* updateRecord("content_post", "rec_1", { title: "Updated" });

        const result = yield* selectById("content_post", "rec_1");
        expect(result!.title).toBe("Updated");
      })
    );
  });

  it("deletes records", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("post", [
          { apiKey: "title", fieldType: "string" },
        ]);

        yield* insertRecord("content_post", {
          id: "rec_1",
          _status: "draft",
          _created_at: "2024-01-01",
          _updated_at: "2024-01-01",
          title: "Doomed",
        });

        yield* deleteRecord("content_post", "rec_1");

        const result = yield* selectById("content_post", "rec_1");
        expect(result).toBeNull();
      })
    );
  });

  it("handles JSON field roundtrip", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("page", [
          { apiKey: "content", fieldType: "structured_text" },
          { apiKey: "photos", fieldType: "media_gallery" },
        ]);

        const dast = {
          schema: "dast",
          document: { type: "root", children: [{ type: "paragraph", children: [{ type: "span", value: "hello" }] }] },
        };
        const photos = ["asset_1", "asset_2"];

        yield* insertRecord("content_page", {
          id: "rec_1",
          _status: "draft",
          _created_at: "2024-01-01",
          _updated_at: "2024-01-01",
          content: dast,
          photos,
        });

        const result = yield* selectById("content_page", "rec_1");
        expect(result!.content).toEqual(dast);
        expect(result!.photos).toEqual(photos);
      })
    );
  });

  it("handles boolean field roundtrip", async () => {
    await run(
      Effect.gen(function* () {
        yield* createContentTable("post", [
          { apiKey: "published", fieldType: "boolean" },
        ]);

        yield* insertRecord("content_post", {
          id: "rec_1",
          _status: "draft",
          _created_at: "2024-01-01",
          _updated_at: "2024-01-01",
          published: true,
        });

        const result = yield* selectById("content_post", "rec_1");
        // SQLite stores boolean as 1/0 — we get it back as number
        expect(result!.published).toBe(1);
      })
    );
  });
});
