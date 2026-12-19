import { Effect } from "effect";
import { contentTableName, publishedFieldSql } from "../dynamic/tables.js";
import { SqlClient } from "effect/unstable/sql";
import type { FieldType } from "../types.js";
import { getFieldTypeDef } from "../field-types.js";

/** Map CMS field type to SQLite column type */
function fieldTypeToSQLite(fieldType: FieldType): string {
  return getFieldTypeDef(fieldType).sqliteType;
}

/** System columns for content tables */
const CONTENT_SYSTEM_COLUMNS = [
  `"id" TEXT PRIMARY KEY`,
  `"_status" TEXT NOT NULL DEFAULT 'draft'`,
  `"_published_at" TEXT`,
  `"_first_published_at" TEXT`,
  `"_published_snapshot" TEXT`,
  `"_created_at" TEXT NOT NULL`,
  `"_updated_at" TEXT NOT NULL`,
  `"_created_by" TEXT`,
  `"_updated_by" TEXT`,
  `"_published_by" TEXT`,
  `"_scheduled_publish_at" TEXT`,
  `"_scheduled_unpublish_at" TEXT`,
];

/** System columns for block tables */
const BLOCK_SYSTEM_COLUMNS = [
  `"id" TEXT PRIMARY KEY`,
  `"_root_record_id" TEXT NOT NULL`,
  `"_root_field_api_key" TEXT NOT NULL`,
  `"_parent_container_model_api_key" TEXT NOT NULL`,
  `"_parent_block_id" TEXT`,
  `"_parent_field_api_key" TEXT NOT NULL`,
  `"_depth" INTEGER NOT NULL DEFAULT 0`,
];

function blockLookupIndexName(blockApiKey: string): string {
  return `idx_block_${blockApiKey}_lookup`;
}

/**
 * List indexes currently defined on a table (via sqlite_master / PRAGMA index_list).
 * Used to reconcile away stale indexes left behind by table/column renames — a renamed
 * table keeps its old-named indexes (SQLite indexes follow the renamed object but keep
 * their own name), so name-generation alone can't find them; we have to look at what's
 * actually on the table.
 */
function listIndexesOnTable(tableName: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ name: string }>(`PRAGMA index_list("${tableName}")`);
    return rows.map((r) => r.name);
  });
}

/**
 * Drop any index on `tableName` whose name looks like one of ours (matches `namePrefix`)
 * but isn't in the current `desiredNames` set. This is what mops up stale indexes left
 * under old names after a model/field rename (#62): the rename statement (ALTER TABLE
 * RENAME / RENAME COLUMN) carries the index along, but its name still embeds the old
 * api_key, so `CREATE INDEX IF NOT EXISTS` under the new name just creates a duplicate
 * instead of replacing it. It also mops up indexes left behind when a field's type
 * changes to one `shouldIndexField` no longer covers, since such a field's name simply
 * drops out of `desiredNames`.
 */
function dropStaleIndexes(tableName: string, namePrefix: string, desiredNames: ReadonlySet<string>) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const existingNames = yield* listIndexesOnTable(tableName);
    for (const name of existingNames) {
      if (name.startsWith(namePrefix) && !desiredNames.has(name)) {
        yield* sql.unsafe(`DROP INDEX "${name}"`);
      }
    }
  });
}

/**
 * Drop any index referencing `columnName` on `tableName`, keyed off the index's actual
 * columns (PRAGMA index_info) rather than the naming scheme. SQLite refuses `ALTER TABLE
 * ... DROP COLUMN` when an index still references the column (#64), and after a rename
 * the index name may not match the naming scheme at all (#62), so this has to inspect
 * the index definition rather than guess a name to drop.
 */
function dropIndexesReferencingColumn(tableName: string, columnName: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexNames = yield* listIndexesOnTable(tableName);
    for (const indexName of indexNames) {
      const columns = yield* sql.unsafe<{ name: string | null }>(`PRAGMA index_info("${indexName}")`);
      if (columns.some((c) => c.name === columnName)) {
        yield* sql.unsafe(`DROP INDEX "${indexName}"`);
      }
    }
  });
}

export function ensureBlockLookupIndex(blockApiKey: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tableName = `block_${blockApiKey}`;
    const indexName = blockLookupIndexName(blockApiKey);
    yield* dropStaleIndexes(tableName, "idx_block_", new Set([indexName]));
    yield* sql.unsafe(
      `CREATE INDEX IF NOT EXISTS "${indexName}"
       ON "${tableName}" (
         "_root_record_id",
         "_root_field_api_key",
         "_parent_container_model_api_key",
         "_parent_field_api_key",
         "_parent_block_id"
       )`
    );
  });
}

interface FieldDef {
  apiKey: string;
  fieldType: FieldType;
  localized?: boolean;
}

function shouldIndexField(fieldType: FieldType): boolean {
  return fieldType === "slug"
    || fieldType === "link"
    || fieldType === "date"
    || fieldType === "date_time"
    || fieldType === "integer";
}

/**
 * Published filters read snapshot values, which can diverge from the editable
 * columns. A link/date index also serves a lookup on just the link. Exclude
 * missing values so SQLite won't pick this index for an unfiltered scan.
 */
function publishedLookupIndexes(modelApiKey: string, fields: readonly FieldDef[]) {
  const table = contentTableName(modelApiKey);
  const indexes = new Map<string, string>();
  const dates = fields.filter((field) => !field.localized && (field.fieldType === "date" || field.fieldType === "date_time"));
  for (const date of dates) {
    // Unfiltered date pages must include nulls. A full expression index also
    // leaves unordered published scans in the table's original order.
    const name = `idx_${table}:published:${date.apiKey}`;
    indexes.set(name, `CREATE INDEX IF NOT EXISTS "${name}" ON "${table}" (${publishedFieldSql(date.apiKey)})`);
  }
  for (const field of fields) {
    if (field.localized || (field.fieldType !== "slug" && field.fieldType !== "link")) continue;
    const value = publishedFieldSql(field.apiKey);
    const ordering = field.fieldType === "link" && dates.length > 0 ? dates : [null];
    for (const date of ordering) {
      const name = `idx_${table}:published:${field.apiKey}${date ? `:${date.apiKey}` : ""}`;
      // An ascending date key and SQLite's implicit rowid can be traversed
      // together in either direction without sorting date ties separately.
      const columns = date ? `${value}, ${publishedFieldSql(date.apiKey)}` : value;
      indexes.set(name, `CREATE INDEX IF NOT EXISTS "${name}" ON "${table}" (${columns})
        WHERE "_status" IN ('published', 'updated') AND ${value} IS NOT NULL`);
    }
  }
  return indexes;
}

/** Upgrade existing content tables without altering columns or unrelated indexes. */
export function backfillPublishedLookupIndexes() {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fields = yield* sql.unsafe<{ modelKey: string } & FieldDef>(
      `SELECT m.api_key AS modelKey, f.api_key AS apiKey, f.field_type AS fieldType
       FROM models m JOIN fields f ON f.model_id = m.id
       WHERE m.is_block = 0 AND f.localized = 0 AND f.field_type IN ('slug', 'link', 'date', 'date_time')`,
    );
    const byModel = new Map<string, FieldDef[]>();
    for (const field of fields) {
      const group = byModel.get(field.modelKey) ?? [];
      group.push(field);
      byModel.set(field.modelKey, group);
    }
    for (const [modelKey, group] of byModel) {
      for (const statement of publishedLookupIndexes(modelKey, group).values()) yield* sql.unsafe(statement);
    }
  });
}

function contentIndexes(modelApiKey: string, fields: FieldDef[]) {
  const table = contentTableName(modelApiKey);
  const indexes = publishedLookupIndexes(modelApiKey, fields);
  const dates = fields.filter((field) => field.fieldType === "date" || field.fieldType === "date_time");
  for (const field of fields) {
    if (!shouldIndexField(field.fieldType)) continue;
    const name = `idx_${table}_${field.apiKey}`;
    indexes.set(name, `CREATE INDEX IF NOT EXISTS "${name}" ON "${table}" ("${field.apiKey}")`);
    if (field.fieldType !== "link") continue;
    for (const date of dates) {
      const composite = `${name}_${date.apiKey}`;
      indexes.set(composite,
        `CREATE INDEX IF NOT EXISTS "${composite}" ON "${table}" ("${field.apiKey}", "${date.apiKey}" DESC)`);
    }
  }
  return indexes;
}

export function ensureContentFieldIndexes(modelApiKey: string, fields: FieldDef[]) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexes = contentIndexes(modelApiKey, fields);
    // Reconcile indexes left behind by table/field renames or type changes.
    yield* dropStaleIndexes(contentTableName(modelApiKey), "idx_content_", new Set(indexes.keys()));
    for (const statement of indexes.values()) yield* sql.unsafe(statement);
  });
}

interface CreateContentTableOptions {
  sortable?: boolean;
  tree?: boolean;
}

/**
 * Create a content table for a model using @effect/sql.
 */
export function createContentTable(modelApiKey: string, fields: FieldDef[], options?: CreateContentTableOptions) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tableName = contentTableName(modelApiKey);
    const fieldCols = fields.map(
      (f) => `"${f.apiKey}" ${fieldTypeToSQLite(f.fieldType)}`
    );
    const systemCols = [...CONTENT_SYSTEM_COLUMNS];
    if (options?.sortable || options?.tree) {
      systemCols.push(`"_position" INTEGER NOT NULL DEFAULT 0`);
    }
    if (options?.tree) {
      systemCols.push(`"_parent_id" TEXT`);
    }
    const allCols = [...systemCols, ...fieldCols].join(", ");
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS "${tableName}" (${allCols})`);
    yield* ensureContentFieldIndexes(modelApiKey, fields);
    return tableName;
  });
}

/**
 * Create a block table for a block type using @effect/sql.
 */
export function createBlockTable(blockApiKey: string, fields: FieldDef[]) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tableName = `block_${blockApiKey}`;
    const fieldCols = fields.map(
      (f) => `"${f.apiKey}" ${fieldTypeToSQLite(f.fieldType)}`
    );
    const allCols = [...BLOCK_SYSTEM_COLUMNS, ...fieldCols].join(", ");
    yield* sql.unsafe(`CREATE TABLE IF NOT EXISTS "${tableName}" (${allCols})`);
    yield* ensureBlockLookupIndex(blockApiKey);
    return tableName;
  });
}

/**
 * Add a column to a dynamic table.
 */
export function addColumn(tableName: string, apiKey: string, fieldType: FieldType) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const colType = fieldTypeToSQLite(fieldType);
    yield* sql.unsafe(`ALTER TABLE "${tableName}" ADD COLUMN "${apiKey}" ${colType}`);
  });
}

/**
 * Drop a column from a dynamic table.
 */
export function dropColumn(tableName: string, apiKey: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`ALTER TABLE "${tableName}" DROP COLUMN "${apiKey}"`);
  });
}

/**
 * Drop an entire table.
 */
export function dropTableSql(tableName: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe(`DROP TABLE IF EXISTS "${tableName}"`);
  });
}

/**
 * Check if a table exists.
 */
export function tableExists(tableName: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ name: string }>(
      `SELECT name FROM sqlite_master WHERE type='table' AND name='${tableName}'`
    );
    return rows.length > 0;
  });
}

/**
 * Get existing column names for a table.
 */
export function getTableColumns(tableName: string) {
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql.unsafe<{ name: string; type: string }>(
      `PRAGMA table_info("${tableName}")`
    );
    return rows.map((r) => ({ name: r.name, type: r.type }));
  });
}

/**
 * Migrate a dynamic table: create if missing, add/drop columns as needed.
 */
export function migrateContentTable(
  modelApiKey: string,
  isBlock: boolean,
  fields: FieldDef[],
  options?: CreateContentTableOptions
) {
  return Effect.gen(function* () {
    const tableName = isBlock ? `block_${modelApiKey}` : contentTableName(modelApiKey);
    const exists = yield* tableExists(tableName);

    if (!exists) {
      if (isBlock) {
        yield* createBlockTable(modelApiKey, fields);
      } else {
        yield* createContentTable(modelApiKey, fields, options);
      }
      const columnsAdded: string[] = [];
      const columnsDropped: string[] = [];
      return { created: true, columnsAdded, columnsDropped };
    }

    // Table exists — diff columns
    const existingCols = yield* getTableColumns(tableName);
    const existingColNames = new Set(existingCols.map((c) => c.name));

    const systemColNames = isBlock
      ? new Set(["id", "_root_record_id", "_root_field_api_key", "_parent_container_model_api_key", "_parent_block_id", "_parent_field_api_key", "_depth"])
      : new Set([
          "id",
          "_status",
          "_published_at",
          "_first_published_at",
          "_published_snapshot",
          "_created_at",
          "_updated_at",
          "_created_by",
          "_updated_by",
          "_published_by",
          "_scheduled_publish_at",
          "_scheduled_unpublish_at",
          "_position",
          "_parent_id",
        ]);

    const desiredFieldNames = new Set(fields.map((f) => f.apiKey));

    const columnsAdded: string[] = [];
    const columnsDropped: string[] = [];

    // Add missing columns
    for (const field of fields) {
      if (!existingColNames.has(field.apiKey)) {
        yield* addColumn(tableName, field.apiKey, field.fieldType);
        columnsAdded.push(field.apiKey);
      }
    }

    // Drop extra columns (that aren't system columns).
    // SQLite refuses DROP COLUMN while an index still references the column (#64), so
    // any index over it — by current name, stale renamed name, or composite index that
    // includes it (#62) — has to be dropped first. Found via PRAGMA index_info rather
    // than the naming scheme, since renamed leftovers won't match it.
    for (const col of existingCols) {
      if (!systemColNames.has(col.name) && !desiredFieldNames.has(col.name)) {
        yield* dropIndexesReferencingColumn(tableName, col.name);
        yield* dropColumn(tableName, col.name);
        columnsDropped.push(col.name);
      }
    }

    if (isBlock) {
      yield* ensureBlockLookupIndex(modelApiKey);
    } else {
      yield* ensureContentFieldIndexes(modelApiKey, fields);
    }

    return { created: false, columnsAdded, columnsDropped };
  });
}
