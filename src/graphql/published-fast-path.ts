import { jsonObjectSql } from "../sql-util.js";
import { batchFetchAssetRows } from "./asset-loader.js";
import { Effect, Layer } from "effect";
import { isNumber, isObjectRecord, isString, stringArrayFrom, type DynamicRow, type StoredFieldValue } from "../dynamic/row-types.js";
import { publishedFieldSql } from "../dynamic/tables.js";
import { SqlClient } from "effect/unstable/sql";
import {
  Kind,
  getOperationAST,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
  type ValueNode,
} from "graphql";
import type { AssetRow, ModelRow, ParsedFieldRow } from "../db/row-types.js";
import { getLinkTargets, getLinksTargets } from "../db/validators.js";
import { extractBlockIds, extractInlineBlockIds, extractLinkIds } from "../dast/index.js";
import { compileFilterToSql, compileOrderBy, type FilterCompilerOpts } from "./filter-compiler.js";
import { decodeJsonIfString } from "../json.js";
import { batchResolveLinkedRecords } from "./structured-text-resolver.js";
import { pluralize, toCamelCase, toContentTypeName, toTypeName } from "./gql-utils.js";
import { mergeAssetWithMediaReference, parseMediaFieldReference, parseMediaGalleryReferences, resolveAssetUrl, type MediaFieldReference } from "../media-field.js";
import type { AssetObject, QueryVariableValue } from "./gql-types.js";
import { getRegistryDef } from "./gql-utils.js";
import { buildResponsiveImage } from "./responsive-image.js";
import { buildFallbackDocument, createDocumentCache, mergeObjectFields, requiresGraphQLExecution } from "./query-document.js";
import { recordSqlMetrics } from "./sql-metrics.js";
import { createSchemaMetadataCache, type SchemaMetadata } from "./schema-metadata.js";

interface GraphqlFastPathRequest {
  readonly query: string;
  readonly variables?: DynamicRow;
  readonly operationName?: string | null;
}

interface AssetSelectionPlan {
  readonly fields: readonly {
    readonly responseKey: string;
    readonly fieldName: string;
  }[];
  readonly responsiveImage:
    | {
        readonly responseKey: string;
        readonly args: Readonly<Record<string, FilterValuePlan>>;
        readonly fields: readonly {
          readonly responseKey: string;
          readonly fieldName: string;
        }[];
      }
    | null;
}

interface LatLonSelectionPlan {
  readonly fields: readonly {
    readonly responseKey: string;
    readonly fieldName: "latitude" | "longitude";
  }[];
}

interface StructuredTextBlocksPlanGeneric {
  readonly kind: "generic";
}

interface StructuredTextBlocksPlanTyped {
  readonly kind: "typed";
  readonly includeTypename: boolean;
  readonly selectionsByBlockApiKey: ReadonlyMap<string, readonly SelectionPlan[]>;
}

type StructuredTextBlocksPlan = StructuredTextBlocksPlanGeneric | StructuredTextBlocksPlanTyped;

// A projected SQL row is keyed by response alias. Inside stored blocks and
// linked records, the same selections read the model's original field keys.
type SelectionPlan = { readonly sourceKey?: string } & (
  | { readonly kind: "id"; readonly responseKey: string }
  | { readonly kind: "typename"; readonly responseKey: string; readonly typeName: string }
  | { readonly kind: "scalar"; readonly responseKey: string; readonly field: ParsedFieldRow }
  | {
      readonly kind: "link";
      readonly responseKey: string;
      readonly field: ParsedFieldRow;
      readonly targetApiKeys: readonly string[];
      readonly nested: readonly SelectionPlan[];
    }
  | {
      readonly kind: "links";
      readonly responseKey: string;
      readonly field: ParsedFieldRow;
      readonly targetApiKeys: readonly string[];
      readonly nested: readonly SelectionPlan[];
    }
  | {
      readonly kind: "lat_lon";
      readonly responseKey: string;
      readonly field: ParsedFieldRow;
      readonly nested: LatLonSelectionPlan;
    }
  | {
      readonly kind: "media";
      readonly responseKey: string;
      readonly field: ParsedFieldRow;
      readonly nested: AssetSelectionPlan;
    }
  | {
      readonly kind: "media_gallery";
      readonly responseKey: string;
      readonly field: ParsedFieldRow;
      readonly nested: AssetSelectionPlan;
    }
  | {
      readonly kind: "structured_text";
      readonly responseKey: string;
      readonly field: ParsedFieldRow;
      readonly valueKey: string | null;
      readonly blocksPlan: StructuredTextBlocksPlan | null;
      readonly inlineBlocksPlan: StructuredTextBlocksPlan | null;
      readonly linksSelected: boolean;
    }
);

type IntArgPlan =
  | { readonly kind: "const"; readonly value: number }
  | { readonly kind: "var"; readonly name: string }
  | null;

type StringListArgPlan =
  | { readonly kind: "const"; readonly value: string[] }
  | { readonly kind: "var"; readonly name: string }
  | null
  | undefined;

type StringArgPlan =
  | { readonly kind: "const"; readonly value: string }
  | { readonly kind: "var"; readonly name: string }
  | null
  | undefined;

type ValueArgPlan =
  | { readonly kind: "const"; readonly value: string | number | boolean | null }
  | { readonly kind: "var"; readonly name: string };

type FilterValuePlan =
  | ValueArgPlan
  | { readonly kind: "list"; readonly items: readonly FilterValuePlan[] }
  | { readonly kind: "object"; readonly fields: Readonly<Record<string, FilterValuePlan>> };

type FilterPlan = Extract<FilterValuePlan, { readonly kind: "object" }>;

interface Projection {
  readonly objectSql: string;
  readonly remaining: readonly SelectionPlan[];
  readonly children: readonly { key: string; projection: Projection }[];
}

type RootPlan =
  | { readonly kind: "meta"; readonly countKey: string; readonly responseKey: string; readonly meta: FastPathModelMeta; readonly filter: FilterPlan | null }
  | {
      readonly kind: "singleton" | "list";
      readonly responseKey: string;
      readonly meta: FastPathModelMeta;
      readonly id: ValueArgPlan | null;
      readonly orderBy: StringListArgPlan;
      readonly locale: StringArgPlan;
      readonly fallbackLocales: StringListArgPlan;
      readonly first: IntArgPlan;
      readonly skip: IntArgPlan;
      readonly filter: FilterPlan | null;
      readonly projection: Projection;
    };

interface CompiledFastPathPlan {
  readonly roots: readonly RootPlan[];
  readonly fallback: DocumentNode | null;
  readonly rootReasons: Readonly<Record<string, string>>;
}

interface FastPathModelMeta {
  readonly model: ModelRow;
  readonly apiKey: string;
  readonly tableName: string;
  readonly gqlTypeName: string;
  readonly singleName: string;
  readonly listName: string;
  readonly metaName: string;
  readonly fieldsByGqlName: Map<string, ParsedFieldRow>;
  readonly filterOpts: FilterCompilerOpts;
}

interface PublishedFastPathMetadata {
  readonly modelsByRootField: Map<string, FastPathModelMeta>;
  readonly contentModelsByApiKey: Map<string, FastPathModelMeta>;
  readonly blockModelsByGqlTypeName: Map<string, FastPathModelMeta>;
  readonly contentTypeNames: Map<string, string>;
  readonly contentApiKeys: readonly string[];
  readonly defaultLocale: string | null;
}

interface PublishedFastPathOptions {
  readonly assetBaseUrl?: string;
  readonly isProduction?: boolean;
}

interface FastPathSupportAnalysis {
  readonly supported: boolean;
  readonly reason?: string;
}

type FastPathSqlCategory = "metadata" | "root" | "meta" | "linked_record" | "asset";

export interface FastPathSqlMetrics {
  statementCount: number;
  totalDurationMs: number;
  byCategory: Partial<Record<FastPathSqlCategory, { statementCount: number; totalDurationMs: number }>>;
}

interface FastPathExecutionResult {
  readonly response: { data: DynamicRow };
  readonly metrics: FastPathSqlMetrics;
}

interface LinkBatch {
  readonly targetApiKeys: readonly string[];
  readonly pending: Set<string>;
  readonly records: Map<string, DynamicRow | null>;
}

interface LocaleOptions {
  readonly locale?: string;
  readonly fallbackLocales?: readonly string[];
}

interface FastPathExecutionContext {
  readonly sqlLayer: Layer.Layer<SqlClient.SqlClient>;
  readonly metadata: PublishedFastPathMetadata;
  readonly variables: DynamicRow;
  readonly imageArgs: Map<AssetSelectionPlan, DynamicRow>;
  readonly assetBaseUrl: string;
  readonly isProduction: boolean;
  readonly assetCache: Map<string, AssetRow | null>;
  readonly assetIds: Set<string>;
  readonly links: Map<string, LinkBatch>;
  readonly deferred: Array<() => void>;
  readonly metrics: FastPathSqlMetrics;
}

function parseJsonValue(value: StoredFieldValue): StoredFieldValue {
  if (!isString(value)) return value;
  return decodeJsonIfString(value);
}

function isStructuredTextEnvelope(value: StoredFieldValue): value is { value: DynamicRow; blocks: DynamicRow } {
  if (!isObjectRecord(value)) return false;
  const rawValue = value.value;
  const rawBlocks = value.blocks;
  return isObjectRecord(rawValue) && isObjectRecord(rawBlocks);
}

interface DastLikeDocument extends DynamicRow {
  readonly document: {
    readonly children: readonly unknown[];
  };
}

function isDastLikeDocument(value: StoredFieldValue): value is DastLikeDocument {
  if (!isObjectRecord(value)) return false;
  const document = value.document;
  if (!isObjectRecord(document)) return false;
  const children = document.children;
  return Array.isArray(children);
}

function isSimpleScalarField(field: ParsedFieldRow): boolean {
  return !field.localized && ![
    "link",
    "links",
    "structured_text",
    "rich_text",
    "seo",
    "media",
    "media_gallery",
    "video",
    "lat_lon",
    "color",
  ].includes(field.field_type);
}

function sqlQuote(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function buildFragments(document: DocumentNode) {
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }
  return fragments;
}

function createFastPathSqlMetrics(): FastPathSqlMetrics {
  return {
    statementCount: 0,
    totalDurationMs: 0,
    byCategory: {},
  };
}

function recordFastPathSqlMetrics(
  metrics: FastPathSqlMetrics, category: FastPathSqlCategory, durationMs: number, statementCount = 1,
) {
  // The shared metadata loader reports its own batch to the request metrics.
  if (category !== "metadata") recordSqlMetrics(durationMs, { phase: category });
  metrics.statementCount += statementCount;
  metrics.totalDurationMs = Number((metrics.totalDurationMs + durationMs).toFixed(3));
  const bucket = metrics.byCategory[category] ?? { statementCount: 0, totalDurationMs: 0 };
  bucket.statementCount += statementCount;
  bucket.totalDurationMs = Number((bucket.totalDurationMs + durationMs).toFixed(3));
  metrics.byCategory[category] = bucket;
}

function getArgumentValueNode(fieldNode: FieldNode, name: string): ValueNode | null {
  return fieldNode.arguments?.find((entry) => entry.name.value === name)?.value ?? null;
}

function compileIntArg(fieldNode: FieldNode, name: string): IntArgPlan {
  const value = getArgumentValueNode(fieldNode, name);
  if (!value) return null;
  if (value.kind === Kind.INT) return { kind: "const", value: Number(value.value) };
  if (value.kind === Kind.VARIABLE) return { kind: "var", name: value.name.value };
  return null;
}

function compileStringListArg(fieldNode: FieldNode, name: string): StringListArgPlan {
  const value = getArgumentValueNode(fieldNode, name);
  if (!value) return undefined;
  if (value.kind === Kind.LIST) {
    const result: string[] = [];
    for (const item of value.values) {
      if (item.kind !== Kind.ENUM && item.kind !== Kind.STRING) return null;
      result.push(item.value);
    }
    return { kind: "const", value: result };
  }
  if (value.kind === Kind.VARIABLE) return { kind: "var", name: value.name.value };
  return null;
}

function compileStringArg(fieldNode: FieldNode, name: string): StringArgPlan {
  const value = getArgumentValueNode(fieldNode, name);
  if (!value) return undefined;
  if (value.kind === Kind.STRING || value.kind === Kind.ENUM) return { kind: "const", value: value.value };
  if (value.kind === Kind.VARIABLE) return { kind: "var", name: value.name.value };
  return null;
}

function compileValueArg(value: ValueNode): ValueArgPlan | null {
  switch (value.kind) {
    case Kind.STRING:
      return { kind: "const", value: value.value };
    case Kind.INT:
      return { kind: "const", value: Number(value.value) };
    case Kind.FLOAT:
      return { kind: "const", value: Number(value.value) };
    case Kind.BOOLEAN:
      return { kind: "const", value: value.value };
    case Kind.NULL:
      return { kind: "const", value: null };
    case Kind.VARIABLE:
      return { kind: "var", name: value.name.value };
    default:
      return null;
  }
}

function compileFilterValuePlan(value: ValueNode): FilterValuePlan | null {
  const scalar = compileValueArg(value);
  if (scalar) return scalar;
  if (value.kind === Kind.LIST) {
    const items: FilterValuePlan[] = [];
    for (const item of value.values) {
      const compiled = compileFilterValuePlan(item);
      if (!compiled) return null;
      items.push(compiled);
    }
    return { kind: "list", items };
  }
  if (value.kind === Kind.OBJECT) {
    const fields: Record<string, FilterValuePlan> = {};
    for (const field of value.fields) {
      const compiled = compileFilterValuePlan(field.value);
      if (!compiled) return null;
      fields[field.name.value] = compiled;
    }
    return { kind: "object", fields };
  }
  return null;
}

function resolveIntArg(plan: IntArgPlan, variables: DynamicRow): number | null {
  if (!plan) return null;
  if (plan.kind === "const") return plan.value;
  const value = variables[plan.name];
  return isNumber(value) ? value : null;
}

function resolveStringListArg(plan: StringListArgPlan, variables: DynamicRow): string[] | undefined {
  if (plan === undefined || plan === null) return undefined;
  if (plan.kind === "const") return plan.value;
  const value = variables[plan.name];
  return Array.isArray(value) && value.every((entry) => isString(entry)) ? value : undefined;
}

function resolveStringArg(plan: StringArgPlan, variables: DynamicRow): string | undefined {
  if (plan === undefined || plan === null) return undefined;
  if (plan.kind === "const") return plan.value;
  const value = variables[plan.name];
  return isString(value) ? value : undefined;
}

function resolveValueArg(plan: ValueArgPlan, variables: DynamicRow): QueryVariableValue {
  // SAFETY: variable cells are JSON values (scalars, records, arrays); the
  // declared DynamicRow cell is unknown at the zone boundary, so the resolved
  // argument value is narrowed to the GraphQL argument-value union here.
  return plan.kind === "const" ? plan.value : (variables[plan.name] as QueryVariableValue);
}

function resolveFilterValuePlan(plan: FilterValuePlan, variables: DynamicRow): QueryVariableValue {
  if (plan.kind === "const" || plan.kind === "var") {
    return resolveValueArg(plan, variables);
  }
  if (plan.kind === "list") {
    return plan.items.map((item) => resolveFilterValuePlan(item, variables));
  }
  const resolved: DynamicRow = {};
  for (const [key, value] of Object.entries(plan.fields)) {
    resolved[key] = resolveFilterValuePlan(value, variables);
  }
  return resolved;
}

/** Read one locale-map entry as the stored-value universe (undefined when absent). */
function localeMapEntry(localeMap: DynamicRow, key: string): StoredFieldValue | undefined {
  // SAFETY: locale maps hold per-locale cell values, which are the
  // StoredFieldValue universe; a record cell stays a DynamicRow.
  return localeMap[key] as StoredFieldValue | undefined;
}

/** Read a content cell from a row as the stored-value universe. */
function storedCell(row: DynamicRow, key: string): StoredFieldValue {
  // SAFETY: content cells hold StoredFieldValue scalars or JSON strings; parsed
  // composite values surface as DynamicRow. JSON arrays remain JSON strings
  // until a caller decodes them.
  return row[key] as StoredFieldValue;
}

function pickLocalizedFastPathValue(
  rawValue: StoredFieldValue,
  locale: string | undefined,
  fallbackLocales: readonly string[] | undefined,
  defaultLocale: string | null,
): StoredFieldValue {
  if (rawValue == null) return rawValue;
  const localeMap = parseJsonValue(rawValue);
  if (!isObjectRecord(localeMap)) return rawValue;

  if (locale) {
    const localeValue = localeMapEntry(localeMap, locale);
    if (localeValue !== undefined && localeValue !== null && localeValue !== "") return localeValue;
  }
  for (const fallback of fallbackLocales ?? []) {
    const fallbackValue = localeMapEntry(localeMap, fallback);
    if (fallbackValue !== undefined && fallbackValue !== null && fallbackValue !== "") return fallbackValue;
  }
  if (defaultLocale) {
    const defaultValue = localeMapEntry(localeMap, defaultLocale);
    if (defaultValue !== undefined) return defaultValue;
  }
  const entries = Object.entries(localeMap);
  if (entries.length === 0) return null;
  // SAFETY: locale maps hold per-locale cell values, which are the
  // StoredFieldValue universe; a record cell stays a DynamicRow.
  return entries[0][1] as StoredFieldValue;
}

function isSupportedPublishedFilterField(field: ParsedFieldRow): boolean {
  return !field.localized && ![
    "structured_text",
    "rich_text",
    "seo",
    "video",
    "color",
  ].includes(field.field_type);
}

function validateFilterPlanValue(
  value: FilterValuePlan,
  meta: FastPathModelMeta,
): boolean {
  if (value.kind === "const" || value.kind === "var") return true;
  if (value.kind === "list") return value.items.every((item) => validateFilterPlanValue(item, meta));

  for (const [key, nested] of Object.entries(value.fields)) {
    if (key === "AND" || key === "OR") {
      if (nested.kind !== "list") return false;
      if (!nested.items.every((item) => item.kind === "object" && validateFilterPlanValue(item, meta))) return false;
      continue;
    }

    if (key === "_locales") return false;
    if (key === "id") {
      if (nested.kind !== "object") return false;
      for (const operator of Object.keys(nested.fields)) {
        if (!["eq", "neq", "in", "notIn", "exists", "isBlank", "isPresent"].includes(operator)) return false;
      }
      continue;
    }

    const field = meta.fieldsByGqlName.get(key);
    if (!field || !isSupportedPublishedFilterField(field)) return false;
    if (nested.kind !== "object") return false;
    if (field.field_type === "lat_lon") {
      for (const operator of Object.keys(nested.fields)) {
        if (operator !== "near" && operator !== "exists") return false;
      }
      continue;
    }
    for (const operator of Object.keys(nested.fields)) {
      if (![
        "eq",
        "neq",
        "gt",
        "lt",
        "gte",
        "lte",
        "in",
        "notIn",
        "matches",
        "notMatches",
        "isBlank",
        "isPresent",
        "exists",
        "allIn",
        "anyIn",
      ].includes(operator)) return false;
    }
  }

  return true;
}

function compileFilterArg(fieldNode: FieldNode): FilterPlan | null {
  const filterValue = getArgumentValueNode(fieldNode, "filter");
  if (!filterValue) return null;
  const plan = compileFilterValuePlan(filterValue);
  return plan?.kind === "object" ? plan : null;
}

function collectObjectSelections(
  selectionSet: SelectionSetNode | undefined,
  fragments: Map<string, FragmentDefinitionNode>,
  typeName: string,
): readonly SelectionNode[] | null {
  if (!selectionSet) return [];
  const result: SelectionNode[] = [];
  for (const selection of selectionSet.selections) {
    switch (selection.kind) {
      case Kind.FIELD:
        result.push(selection);
        break;
      case Kind.INLINE_FRAGMENT:
        if (selection.typeCondition && selection.typeCondition.name.value !== typeName) return null;
        {
          const nested = collectObjectSelections(selection.selectionSet, fragments, typeName);
          if (!nested) return null;
          result.push(...nested);
        }
        break;
      case Kind.FRAGMENT_SPREAD: {
        const fragment = fragments.get(selection.name.value);
        if (!fragment) return null;
        if (fragment.typeCondition.name.value !== typeName) return null;
        const nested = collectObjectSelections(fragment.selectionSet, fragments, typeName);
        if (!nested) return null;
        result.push(...nested);
        break;
      }
    }
  }
  return result;
}

function buildAssetSelectionPlan(
  fieldNode: FieldNode,
  fragments: Map<string, FragmentDefinitionNode>,
): AssetSelectionPlan | null {
  const selections = collectObjectSelections(fieldNode.selectionSet, fragments, "Asset");
  if (!selections || selections.length === 0) return null;
  const fields: Array<{ responseKey: string; fieldName: string }> = [];
  let responsiveImage: AssetSelectionPlan["responsiveImage"] = null;

  for (const selection of selections) {
    if (selection.kind !== Kind.FIELD) return null;
    if (selection.name.value === "responsiveImage") {
      if (!selection.selectionSet || responsiveImage) return null;
      const nestedSelections = collectObjectSelections(selection.selectionSet, fragments, "ResponsiveImage");
      if (!nestedSelections || nestedSelections.length === 0) return null;
      const nestedFields: Array<{ responseKey: string; fieldName: string }> = [];
      for (const nested of nestedSelections) {
        if (nested.kind !== Kind.FIELD || nested.selectionSet) return null;
        if (![
          "src",
          "srcSet",
          "webpSrcSet",
          "width",
          "height",
          "aspectRatio",
          "alt",
          "title",
          "base64",
          "bgColor",
          "sizes",
        ].includes(nested.name.value)) return null;
        nestedFields.push({
          responseKey: nested.alias?.value ?? nested.name.value,
          fieldName: nested.name.value,
        });
      }
      const args: Record<string, FilterValuePlan> = {};
      for (const arg of selection.arguments ?? []) {
        if (!["transforms", "cfImagesParams", "imgixParams"].includes(arg.name.value)) return null;
        const compiled = compileFilterValuePlan(arg.value);
        if (!compiled) return null;
        args[arg.name.value] = compiled;
      }
      responsiveImage = {
        responseKey: selection.alias?.value ?? selection.name.value,
        args,
        fields: nestedFields,
      };
      continue;
    }
    if (selection.selectionSet) return null;
    const fieldName = selection.name.value;
    if (![
      "id",
      "filename",
      "mimeType",
      "size",
      "width",
      "height",
      "alt",
      "title",
      "blurhash",
      "focalPoint",
      "customData",
      "url",
      "_createdAt",
      "_updatedAt",
      "_createdBy",
      "_updatedBy",
    ].includes(fieldName)) return null;
    fields.push({
      responseKey: selection.alias?.value ?? fieldName,
      fieldName,
    });
  }

  return { fields, responsiveImage };
}

function buildLatLonSelectionPlan(
  fieldNode: FieldNode,
  fragments: Map<string, FragmentDefinitionNode>,
): LatLonSelectionPlan | null {
  const selections = collectObjectSelections(fieldNode.selectionSet, fragments, "LatLonField");
  if (!selections || selections.length === 0) return null;
  const fields: Array<{ responseKey: string; fieldName: "latitude" | "longitude" }> = [];

  for (const selection of selections) {
    if (selection.kind !== Kind.FIELD) return null;
    if (selection.selectionSet) return null;
    if (selection.name.value !== "latitude" && selection.name.value !== "longitude") return null;
    fields.push({
      responseKey: selection.alias?.value ?? selection.name.value,
      fieldName: selection.name.value,
    });
  }

  return { fields };
}

function buildStructuredTextBlocksPlan(
  fieldNode: FieldNode,
  metadata: PublishedFastPathMetadata,
  fragments: Map<string, FragmentDefinitionNode>,
): StructuredTextBlocksPlan | null {
  if (!fieldNode.selectionSet) return { kind: "generic" };

  let includeTypename = false;
  const rawSelectionsByType = new Map<string, SelectionNode[]>();

  function collectUnionSelections(selectionSet: SelectionSetNode): boolean {
    for (const selection of selectionSet.selections) {
      switch (selection.kind) {
        case Kind.FIELD:
          if (selection.name.value !== "__typename" || selection.selectionSet || selection.alias) return false;
          includeTypename = true;
          break;
        case Kind.INLINE_FRAGMENT: {
          if (!selection.typeCondition) return false;
          const typeName = selection.typeCondition.name.value;
          const existing = rawSelectionsByType.get(typeName) ?? [];
          existing.push(...selection.selectionSet.selections);
          rawSelectionsByType.set(typeName, existing);
          break;
        }
        case Kind.FRAGMENT_SPREAD: {
          const fragment = fragments.get(selection.name.value);
          if (!fragment) return false;
          const existing = rawSelectionsByType.get(fragment.typeCondition.name.value) ?? [];
          existing.push(...fragment.selectionSet.selections);
          rawSelectionsByType.set(fragment.typeCondition.name.value, existing);
          break;
        }
      }
    }
    return true;
  }

  if (!collectUnionSelections(fieldNode.selectionSet)) return null;

  const selectionsByBlockApiKey = new Map<string, readonly SelectionPlan[]>();
  for (const [typeName, selections] of rawSelectionsByType) {
    const blockMeta = metadata.blockModelsByGqlTypeName.get(typeName);
    if (!blockMeta) return null;
    const nested = buildSelectionPlanFromSelections(blockMeta, selections, metadata, fragments);
    if (!nested) return null;
    selectionsByBlockApiKey.set(blockMeta.apiKey, nested);
  }

  return {
    kind: "typed",
    includeTypename,
    selectionsByBlockApiKey,
  };
}

function buildStructuredTextPlan(
  field: ParsedFieldRow,
  fieldNode: FieldNode,
  metadata: PublishedFastPathMetadata,
  fragments: Map<string, FragmentDefinitionNode>,
): SelectionPlan | null {
  const selections = collectObjectSelections(fieldNode.selectionSet, fragments, "StructuredText");
  if (!selections) return null;

  let valueKey: string | null = null;
  let blocksPlan: StructuredTextBlocksPlan | null = null;
  let inlineBlocksPlan: StructuredTextBlocksPlan | null = null;
  let linksSelected = false;

  for (const selection of selections) {
    if (selection.kind !== Kind.FIELD) return null;
    const fieldName = selection.name.value;
    if (fieldName === "value") {
      if (selection.selectionSet || valueKey) return null;
      valueKey = selection.alias?.value ?? fieldName;
      continue;
    }
    if (selection.alias) return null;
    if (fieldName === "links") {
      if (selection.selectionSet) return null;
      linksSelected = true;
      continue;
    }
    if (fieldName === "blocks") {
      blocksPlan = buildStructuredTextBlocksPlan(selection, metadata, fragments);
      if (!blocksPlan) return null;
      continue;
    }
    if (fieldName === "inlineBlocks") {
      inlineBlocksPlan = buildStructuredTextBlocksPlan(selection, metadata, fragments);
      if (!inlineBlocksPlan) return null;
      continue;
    }
    return null;
  }

  return {
    kind: "structured_text",
    responseKey: fieldNode.alias?.value ?? fieldNode.name.value,
    field,
    valueKey,
    blocksPlan,
    inlineBlocksPlan,
    linksSelected,
  };
}

function buildSelectionPlanFromSelections(
  meta: FastPathModelMeta,
  selections: readonly SelectionNode[],
  metadata: PublishedFastPathMetadata,
  fragments: Map<string, FragmentDefinitionNode>,
): readonly SelectionPlan[] | null {
  const plan: SelectionPlan[] = [];
  const fields = mergeObjectFields(selections);
  if (!fields) return null;

  for (const selection of fields) {
    if (selection.arguments?.length) return null;
    const responseKey = selection.alias?.value ?? selection.name.value;

    if (selection.name.value === "id") {
      if (selection.selectionSet) return null;
      plan.push({ kind: "id", responseKey });
      continue;
    }

    if (selection.name.value === "__typename") {
      if (selection.selectionSet || selection.arguments?.length) return null;
      plan.push({ kind: "typename", responseKey, typeName: meta.gqlTypeName });
      continue;
    }
    if (selection.name.value.startsWith("_")) return null;

    const field = meta.fieldsByGqlName.get(selection.name.value);
    if (!field) return null;

    const registryDef = getRegistryDef(field.field_type);

    if (isSimpleScalarField(field) || (field.localized && registryDef?.localizable && selection.selectionSet == null)) {
      if (selection.selectionSet) return null;
      plan.push({ kind: "scalar", responseKey, field });
      continue;
    }

    if (field.field_type === "structured_text") {
      const structuredTextPlan = buildStructuredTextPlan(field, selection, metadata, fragments);
      if (!structuredTextPlan) return null;
      plan.push(structuredTextPlan);
      continue;
    }

    if (field.field_type === "lat_lon") {
      const latLonPlan = buildLatLonSelectionPlan(selection, fragments);
      if (!latLonPlan) return null;
      plan.push({ kind: "lat_lon", responseKey, field, nested: latLonPlan });
      continue;
    }

    if (field.field_type === "link") {
      if (!selection.selectionSet) return null;
      const targets = getLinkTargets(field.validators);
      if (!targets || targets.length !== 1) return null;
      const targetMeta = metadata.contentModelsByApiKey.get(targets[0]);
      if (!targetMeta) return null;
      const nestedSelections = collectObjectSelections(selection.selectionSet, fragments, targetMeta.gqlTypeName);
      if (!nestedSelections) return null;
      const nested = buildSelectionPlanFromSelections(targetMeta, nestedSelections, metadata, fragments);
      if (!nested) return null;
      plan.push({ kind: "link", responseKey, field, targetApiKeys: targets, nested });
      continue;
    }

    if (field.field_type === "links") {
      if (!selection.selectionSet) return null;
      const targets = getLinksTargets(field.validators);
      if (!targets || targets.length !== 1) return null;
      const targetMeta = metadata.contentModelsByApiKey.get(targets[0]);
      if (!targetMeta) return null;
      const nestedSelections = collectObjectSelections(selection.selectionSet, fragments, targetMeta.gqlTypeName);
      if (!nestedSelections) return null;
      const nested = buildSelectionPlanFromSelections(targetMeta, nestedSelections, metadata, fragments);
      if (!nested) return null;
      plan.push({ kind: "links", responseKey, field, targetApiKeys: targets, nested });
      continue;
    }

    if (field.field_type === "media") {
      const assetPlan = buildAssetSelectionPlan(selection, fragments);
      if (!assetPlan) return null;
      plan.push({ kind: "media", responseKey, field, nested: assetPlan });
      continue;
    }

    if (field.field_type === "media_gallery") {
      const assetPlan = buildAssetSelectionPlan(selection, fragments);
      if (!assetPlan) return null;
      plan.push({ kind: "media_gallery", responseKey, field, nested: assetPlan });
      continue;
    }

    return null;
  }

  return plan;
}

function buildSelectionPlan(
  meta: FastPathModelMeta,
  fieldNode: FieldNode,
  metadata: PublishedFastPathMetadata,
  fragments: Map<string, FragmentDefinitionNode>,
): readonly SelectionPlan[] | null {
  const selections = collectObjectSelections(fieldNode.selectionSet, fragments, meta.gqlTypeName);
  if (!selections || selections.length === 0) return null;
  return buildSelectionPlanFromSelections(meta, selections, metadata, fragments);
}

function buildSnapshotValueSql(tableAlias: string, field: ParsedFieldRow) {
  const raw = publishedFieldSql(field.api_key, tableAlias);
  if (field.field_type === "boolean") {
    return `CASE ${raw} WHEN 1 THEN json('true') WHEN 0 THEN json('false') ELSE NULL END`;
  }
  return raw;
}

function buildProjection(
  selections: readonly SelectionPlan[],
  metadata: PublishedFastPathMetadata,
  tableAlias = "row_data",
): Projection {
  const parts: [string, string][] = [];
  const remaining: SelectionPlan[] = [];
  const children: Array<Projection["children"][number]> = [];
  for (const selection of selections) {
    const key = selection.responseKey;
    if (selection.kind === "id") {
      parts.push([key, `${tableAlias}.id`]);
      continue;
    }
    if (selection.kind === "typename") {
      parts.push([key, sqlQuote(selection.typeName)]);
      continue;
    }
    if (selection.kind === "scalar" && !selection.field.localized) {
      parts.push([key, buildSnapshotValueSql(tableAlias, selection.field)]);
      continue;
    }

    const snapshot = `${tableAlias}."_published_snapshot"`;
    const path = `$.${selection.field.api_key}`;
    const cell = publishedFieldSql(selection.field.api_key, tableAlias);
    if (selection.kind === "structured_text" && !selection.field.localized &&
        selection.valueKey && !selection.blocksPlan && !selection.inlineBlocksPlan && !selection.linksSelected) {
      // The DAST document and the (often much larger) block map are separate
      // members of a published envelope. Only the former is requested here.
      parts.push([key,
        `CASE WHEN json_type(${snapshot}, '${path}.value.document.children') = 'array' ` +
        `AND json_type(${snapshot}, '${path}.blocks') = 'object' ` +
        `THEN json_object(${sqlQuote(selection.valueKey)}, json_extract(${snapshot}, '${path}.value')) END`,
      ]);
      continue;
    }
    if ((selection.kind === "link" || selection.kind === "links") && !selection.field.localized) {
      const target = metadata.contentModelsByApiKey.get(selection.targetApiKeys[0]);
      if (target) {
        const linked = `${tableAlias}_link`;
        const ids = `${tableAlias}_ids`;
        const nested = buildProjection(selection.nested, metadata, linked);
        const table = `"${target.tableName}" ${linked}`;
        const published = `${linked}."_status" IN ('published', 'updated')`;
        if (selection.kind === "link") {
          parts.push([key, `(SELECT ${nested.objectSql} FROM ${table} WHERE ${linked}.id = ${cell} AND ${published})`]);
        } else {
          // A links array is ordered and may repeat IDs. Resolve by array
          // position rather than returning the target table's index order.
          parts.push([key, `(SELECT json_group_array(${nested.objectSql} ORDER BY ${ids}.key)
            FROM json_each(${cell}) ${ids} CROSS JOIN ${table}
            WHERE ${linked}.id = ${ids}.value AND ${published})`]);
        }
        if (nested.remaining.length || nested.children.length) {
          children.push({ key: selection.responseKey, projection: nested });
        }
        continue;
      }
    }

    // Only these cells need a second pass in the Worker. Sibling scalar
    // fields and SQL-ready links are already in their final response form.
    parts.push([key, cell]);
    remaining.push({ ...selection, sourceKey: selection.responseKey });
  }
  return { objectSql: jsonObjectSql(parts), remaining, children };
}

function buildPublishedMetadata(loaded: SchemaMetadata): PublishedFastPathMetadata {
  const modelsByRootField = new Map<string, FastPathModelMeta>();
  const contentModelsByApiKey = new Map<string, FastPathModelMeta>();
  const blockModelsByGqlTypeName = new Map<string, FastPathModelMeta>();
  const contentTypeNames = new Map<string, string>();

  for (const model of [...loaded.models, ...loaded.blockModels]) {
    const fields = loaded.fieldsByModelId.get(model.id) ?? [];
    const fieldsByGqlName = new Map<string, ParsedFieldRow>();
    const fieldNameMap: Record<string, string> = {};
    const fieldSqlExprMap: Record<string, string> = {};
    fieldSqlExprMap.id = "row_data.id";
    const localizedCamelKeys = new Set<string>();
    const jsonArrayFields = new Set<string>();
    const jsonObjectIdFields = new Set<string>();

    for (const field of fields) {
      const gqlName = toCamelCase(field.api_key);
      fieldsByGqlName.set(gqlName, field);
      fieldNameMap[gqlName] = field.api_key;
      fieldSqlExprMap[gqlName] = publishedFieldSql(field.api_key, "row_data");
      if (field.localized) localizedCamelKeys.add(gqlName);
      if (field.field_type === "links" || field.field_type === "media_gallery") jsonArrayFields.add(gqlName);
      if (field.field_type === "media") jsonObjectIdFields.add(gqlName);
    }

    const gqlTypeName = model.is_block === 1 ? `${toTypeName(model.api_key)}Record` : toContentTypeName(model.api_key);
    const baseTypeName = toTypeName(model.api_key);
    const meta: FastPathModelMeta = {
      model,
      apiKey: model.api_key,
      tableName: `${model.is_block === 1 ? "block" : "content"}_${model.api_key}`,
      gqlTypeName,
      singleName: toCamelCase(model.api_key),
      listName: `all${pluralize(baseTypeName)}`,
      metaName: `_all${pluralize(baseTypeName)}Meta`,
      fieldsByGqlName,
      filterOpts: {
        fieldNameMap,
        fieldSqlExprMap,
        fieldIsLocalized: (name) => localizedCamelKeys.has(name),
        localizedDbColumns: fields.filter((field) => field.localized).map((field) => field.api_key),
        jsonArrayFields,
        jsonObjectIdFields,
      },
    };

    if (model.is_block === 1) {
      blockModelsByGqlTypeName.set(meta.gqlTypeName, meta);
      continue;
    }

    contentTypeNames.set(meta.apiKey, meta.gqlTypeName);
    contentModelsByApiKey.set(meta.apiKey, meta);
    modelsByRootField.set(meta.singleName, meta);
    modelsByRootField.set(meta.listName, meta);
    modelsByRootField.set(meta.metaName, meta);
  }

  return {
    modelsByRootField,
    contentModelsByApiKey,
    blockModelsByGqlTypeName,
    contentTypeNames,
    contentApiKeys: [...contentModelsByApiKey.keys()],
    defaultLocale: loaded.locales[0]?.code ?? null,
  };
}

function compileRoot(
  selection: FieldNode,
  metadata: PublishedFastPathMetadata,
  fragments: Map<string, FragmentDefinitionNode>,
  operation: OperationDefinitionNode,
): RootPlan | string {
  const responseKey = selection.alias?.value ?? selection.name.value;
  const meta = metadata.modelsByRootField.get(selection.name.value);
  if (!meta) return "unknown_root";
  const filter = compileFilterArg(selection);
  if (getArgumentValueNode(selection, "filter") && (!filter || !validateFilterPlanValue(filter, meta))) {
    return "unsupported_filter";
  }

  const argCount = selection.arguments?.length ?? 0;
  if (selection.name.value === meta.metaName) {
    if (argCount > (filter ? 1 : 0)) return "unsupported_meta_args";
    const fields = selection.selectionSet?.selections;
    const count = fields?.length === 1 ? fields[0] : undefined;
    if (count?.kind !== Kind.FIELD || count.name.value !== "count" || count.selectionSet || count.arguments?.length) {
      return "unsupported_selection";
    }
    return { kind: "meta", responseKey, countKey: count.alias?.value ?? "count", meta, filter };
  }

  const locale = compileStringArg(selection, "locale");
  const fallbackLocales = compileStringListArg(selection, "fallbackLocales");
  if (locale === null || fallbackLocales === null) return "localized_arg";

  const list = selection.name.value === meta.listName;
  const idNode = getArgumentValueNode(selection, "id");
  let id: ValueArgPlan | null = null;
  if (idNode) {
    if (list || filter) return "unsupported_root_args";
    if (idNode.kind === Kind.VARIABLE) {
      const type = operation.variableDefinitions?.find((def) => def.variable.name.value === idNode.name.value)?.type;
      const named = type?.kind === Kind.NON_NULL_TYPE ? type.type : type;
      if (named?.kind !== Kind.NAMED_TYPE || named.name.value !== "ItemId") return "unsupported_root_args";
      id = { kind: "var", name: idNode.name.value };
    } else if (idNode.kind === Kind.STRING || idNode.kind === Kind.INT) {
      id = { kind: "const", value: idNode.value };
    } else {
      return "unsupported_root_args";
    }
  }
  const first = list ? compileIntArg(selection, "first") : null;
  const skip = list ? compileIntArg(selection, "skip") : null;
  const orderBy = list ? compileStringListArg(selection, "orderBy") : undefined;
  if (orderBy === null) return "unsupported_order_by";

  const selectionPlan = buildSelectionPlan(meta, selection, metadata, fragments);
  if (!selectionPlan) return findFallbackReasonInSelectionSet(selection.selectionSet) ?? "unsupported_selection";
  const supportedArgCount = [id, filter, locale, fallbackLocales, orderBy, first, skip].filter(Boolean).length;
  if (argCount > supportedArgCount) return "unsupported_root_args";

  return {
    kind: list ? "list" : "singleton",
    responseKey, meta, id, orderBy, locale, fallbackLocales, first, skip, filter,
    projection: buildProjection(selectionPlan, metadata),
  };
}

function compilePlan(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  metadata: PublishedFastPathMetadata,
): CompiledFastPathPlan {
  if (requiresGraphQLExecution(document)) return { roots: [], fallback: document, rootReasons: {} };
  const fragments = buildFragments(document);
  const roots: RootPlan[] = [];
  const unsupported: FieldNode[] = [];
  const rootReasons: Record<string, string> = {};
  const seen = new Set<string>();
  for (const selection of operation.selectionSet.selections) {
    // GraphQL must merge repeated response keys, even across fragments.
    if (selection.kind !== Kind.FIELD) return { roots: [], fallback: document, rootReasons: {} };
    const key = selection.alias?.value ?? selection.name.value;
    if (seen.has(key)) return { roots: [], fallback: document, rootReasons: {} };
    seen.add(key);

    const root = compileRoot(selection, metadata, fragments, operation);
    if (isString(root)) {
      unsupported.push(selection);
      rootReasons[key] = root;
    } else {
      roots.push(root);
    }
  }

  const fallback = unsupported.length === 0 ? null
    : roots.length === 0 ? document
    : buildFallbackDocument(document, operation, unsupported);
  return { roots, fallback, rootReasons };
}

function findFallbackReasonInSelectionSet(selectionSet: SelectionSetNode | undefined): string | undefined {
  if (!selectionSet) return undefined;
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value === "responsiveImage") return "field_responsiveImage";
      if (selection.name.value.startsWith("_allReferencing")) return "reverse_ref";
      if (selection.arguments?.some((argument) => argument.name.value === "locale")) return "localized_arg";
      const nested = findFallbackReasonInSelectionSet(selection.selectionSet);
      if (nested) return nested;
      continue;
    }
    const nested = selection.kind === Kind.INLINE_FRAGMENT
      ? findFallbackReasonInSelectionSet(selection.selectionSet)
      : undefined;
    if (nested) return nested;
  }
  return undefined;
}

async function runSql<A extends object>(
  sqlLayer: Layer.Layer<SqlClient.SqlClient>,
  sqlText: string,
  params: readonly unknown[],
  options?: { readonly metrics?: FastPathSqlMetrics; readonly category?: FastPathSqlCategory },
): Promise<readonly A[]> {
  const startedAt = performance.now();
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql.unsafe<A>(sqlText, params);
      if (options?.metrics && options.category) {
        recordFastPathSqlMetrics(options.metrics, options.category, Number((performance.now() - startedAt).toFixed(3)));
      }
      return rows;
    }).pipe(Effect.provide(sqlLayer), Effect.orDie),
  );
}

function buildFilterSql(
  filter: FilterPlan | null,
  variables: DynamicRow,
  meta: FastPathModelMeta,
  locale?: string,
) {
  if (!filter) return { sql: "", params: [] };
  const resolved = resolveFilterValuePlan(filter, variables);
  if (!isObjectRecord(resolved)) return { sql: "", params: [] };
  const compiled = compileFilterToSql(resolved, { ...meta.filterOpts, locale });
  if (!compiled) return { sql: "", params: [] };
  return {
    sql: ` AND ${compiled.where}`,
    params: compiled.params,
  };
}

function buildCfImageUrl(
  assetBaseUrl: string,
  isProduction: boolean,
  assetPath: string,
  params: Record<string, string | number>,
): string {
  if (isProduction) {
    const opts = Object.entries(params).map(([k, v]) => `${k}=${v}`).join(",");
    return `${assetBaseUrl}/cdn-cgi/image/${opts}${assetPath}`;
  }
  const qs = Object.entries(params).map(([k, v]) => `${k}=${v}`).join("&");
  return `${assetBaseUrl}${assetPath}?${qs}`;
}

// Each selection schedules exactly its own dependencies. Sibling selections
// share reads by ID, without applying every selection to every fetched row.
function queueLinks(
  ctx: FastPathExecutionContext,
  targetApiKeys: readonly string[],
  ids: readonly string[],
  project: (records: ReadonlyMap<string, DynamicRow | null>) => void,
) {
  if (ids.length === 0) return;
  const key = targetApiKeys.join(",");
  const batch = ctx.links.get(key) ?? {
    targetApiKeys,
    pending: new Set<string>(),
    records: new Map<string, DynamicRow | null>(),
  };
  ctx.links.set(key, batch);
  for (const id of ids) {
    if (!batch.records.has(id)) batch.pending.add(id);
  }
  ctx.deferred.push(() => project(batch.records));
}

function runDependencySql(ctx: FastPathExecutionContext, category: "asset" | "linked_record") {
  return async <A>(effect: Effect.Effect<A, unknown, SqlClient.SqlClient>) => {
    const startedAt = performance.now();
    const rows = await Effect.runPromise(effect.pipe(Effect.provide(ctx.sqlLayer), Effect.orDie));
    recordFastPathSqlMetrics(ctx.metrics, category, performance.now() - startedAt);
    return rows;
  };
}

async function loadAssets(ctx: FastPathExecutionContext) {
  const ids = [...ctx.assetIds];
  const assets = await batchFetchAssetRows(runDependencySql(ctx, "asset"), ids);
  for (const id of ids) ctx.assetCache.set(id, assets.get(id) ?? null);
  ctx.assetIds.clear();
}

async function loadLinks(ctx: FastPathExecutionContext, batch: LinkBatch) {
  const ids = [...batch.pending];
  const records = await batchResolveLinkedRecords({
    runSql: runDependencySql(ctx, "linked_record"),
    targetApiKeys: [...batch.targetApiKeys],
    ids,
    typeNames: ctx.metadata.contentTypeNames,
    includeDrafts: false,
  });
  for (const id of ids) batch.records.set(id, records.get(id) ?? null);
  batch.pending.clear();
}

async function resolveDependencies(ctx: FastPathExecutionContext) {
  while (ctx.deferred.length) {
    const reads: Promise<void>[] = [];
    if (ctx.assetIds.size) reads.push(loadAssets(ctx));
    for (const batch of ctx.links.values()) {
      if (batch.pending.size) reads.push(loadLinks(ctx, batch));
    }
    await Promise.all(reads);
    // Projecting these rows may enqueue the next level of a nested selection.
    for (const project of ctx.deferred.splice(0)) project();
  }
}

function pickAssetField(asset: AssetObject, fieldName: string): StoredFieldValue {
  switch (fieldName) {
    case "mimeType":
      return asset.mimeType;
    case "focalPoint":
      return asset.focalPoint;
    case "customData":
      return asset.customData;
    case "_createdAt":
      return asset._createdAt;
    case "_updatedAt":
      return asset._updatedAt;
    case "_createdBy":
      return asset._createdBy;
    case "_updatedBy":
      return asset._updatedBy;
    default:
      // SAFETY: asset field values are scalars, JSON objects, or records —
      // the StoredFieldValue universe; unknown field names fall through here.
      return asset[fieldName as keyof AssetObject] as StoredFieldValue;
  }
}

function projectLatLonField(
  rawValue: StoredFieldValue,
  plan: LatLonSelectionPlan,
): DynamicRow | null {
  const parsed = parseJsonValue(rawValue);
  if (!isObjectRecord(parsed)) return null;
  const result: DynamicRow = {};
  for (const field of plan.fields) {
    result[field.responseKey] = parsed[field.fieldName] ?? null;
  }
  return result;
}

function projectAsset(
  ctx: FastPathExecutionContext,
  reference: MediaFieldReference,
  plan: AssetSelectionPlan,
): DynamicRow | null {
  const asset = ctx.assetCache.get(reference.uploadId);
  if (!asset) return null;
  const mergedAsset = mergeAssetWithMediaReference(asset, reference, (row) => resolveAssetUrl(row, { baseUrl: ctx.assetBaseUrl }));
  const result: DynamicRow = {};
  for (const field of plan.fields) {
    result[field.responseKey] = pickAssetField(mergedAsset, field.fieldName);
  }
  if (plan.responsiveImage) {
    let args = ctx.imageArgs.get(plan);
    if (!args) {
      args = {};
      for (const [key, value] of Object.entries(plan.responsiveImage.args)) {
        args[key] = resolveFilterValuePlan(value, ctx.variables);
      }
      ctx.imageArgs.set(plan, args);
    }
    const responsiveImage: DynamicRow | null = buildResponsiveImage(
      mergedAsset,
      args,
      (assetPath, params) => buildCfImageUrl(ctx.assetBaseUrl, ctx.isProduction, assetPath, params),
    );
    result[plan.responsiveImage.responseKey] = responsiveImage
      ? Object.fromEntries(plan.responsiveImage.fields.map((field) => [field.responseKey, responsiveImage[field.fieldName] ?? null]))
      : null;
  }
  return result;
}

function projectModelSelections(
  ctx: FastPathExecutionContext,
  source: DynamicRow,
  plan: readonly SelectionPlan[],
  result: DynamicRow,
  localeOptions?: LocaleOptions,
  explicitId?: string,
) {
  for (const selection of plan) {
    const key = selection.responseKey;
    if (selection.kind === "id") {
      result[key] = explicitId ?? source.id ?? null;
      continue;
    }
    if (selection.kind === "typename") {
      result[key] = selection.typeName;
      continue;
    }
    const raw = storedCell(source, selection.sourceKey ?? selection.field.api_key);
    const value = selection.field.localized
      ? pickLocalizedFastPathValue(raw, localeOptions?.locale, localeOptions?.fallbackLocales, ctx.metadata.defaultLocale)
      : raw;
    switch (selection.kind) {
      case "scalar":
        // Snapshots are already decoded. Re-parsing ordinary strings both
        // throws on prose and silently turns titles like "123" into numbers.
        if (selection.field.field_type === "boolean") {
          result[key] = value == null ? null : value === 1 || value === true;
        } else {
          result[key] = selection.field.field_type === "json" ? parseJsonValue(value) : value ?? null;
        }
        break;
      case "link": {
        result[key] = null;
        if (!isString(value) || !value) break;
        queueLinks(ctx, selection.targetApiKeys, [value], (records) => {
          const row = records.get(value);
          if (row) result[key] = projectModelSelections(ctx, row, selection.nested, {}, localeOptions);
        });
        break;
      }
      case "links": {
        const ids = stringArrayFrom(parseJsonValue(value));
        const items: DynamicRow[] = [];
        result[key] = items;
        queueLinks(ctx, selection.targetApiKeys, ids, (records) => {
          for (const id of ids) {
            const row = records.get(id);
            if (row) items.push(projectModelSelections(ctx, row, selection.nested, {}, localeOptions));
          }
        });
        break;
      }
      case "lat_lon":
        result[key] = projectLatLonField(value, selection.nested);
        break;
      case "media": {
        const ref = parseMediaFieldReference(value);
        result[key] = null;
        if (!ref) break;
        if (!ctx.assetCache.has(ref.uploadId)) ctx.assetIds.add(ref.uploadId);
        ctx.deferred.push(() => {
          result[key] = projectAsset(ctx, ref, selection.nested);
        });
        break;
      }
      case "media_gallery": {
        const refs = parseMediaGalleryReferences(value);
        const gallery: DynamicRow[] = [];
        result[key] = gallery;
        if (refs.length === 0) break;
        for (const ref of refs) {
          if (!ctx.assetCache.has(ref.uploadId)) ctx.assetIds.add(ref.uploadId);
        }
        ctx.deferred.push(() => {
          for (const ref of refs) {
            const asset = projectAsset(ctx, ref, selection.nested);
            if (asset) gallery.push(asset);
          }
        });
        break;
      }
      case "structured_text":
        result[key] = projectStructuredText(ctx, value, selection, localeOptions);
        break;
    }
  }
  return result;
}

function projectStructuredTextBlockArray(
  ctx: FastPathExecutionContext,
  envelopeBlocks: DynamicRow,
  ids: readonly string[],
  plan: StructuredTextBlocksPlan,
  localeOptions?: LocaleOptions,
): DynamicRow[] {
  const result: DynamicRow[] = [];

  for (const id of ids) {
    const raw = envelopeBlocks[id];
    if (!isObjectRecord(raw)) continue;
    const blockApiKeyValue = raw._type;
    const typename = isString(blockApiKeyValue) ? `${toTypeName(blockApiKeyValue)}Record` : undefined;

    if (plan.kind === "generic") {
      const genericRow: DynamicRow = { id, ...raw };
      if (typename) genericRow.__typename = typename;
      result.push(genericRow);
      continue;
    }

    const projected: DynamicRow = {};
    if (plan.includeTypename && typename) {
      projected.__typename = typename;
    }

    if (isString(blockApiKeyValue)) {
      const nested = plan.selectionsByBlockApiKey.get(blockApiKeyValue);
      if (nested) projectModelSelections(ctx, raw, nested, projected, localeOptions, id);
    }

    result.push(projected);
  }

  return result;
}

function projectStructuredText(
  ctx: FastPathExecutionContext,
  rawValue: StoredFieldValue,
  plan: Extract<SelectionPlan, { kind: "structured_text" }>,
  localeOptions?: LocaleOptions,
): DynamicRow | null {
  const parsed = parseJsonValue(rawValue);
  if (!isStructuredTextEnvelope(parsed)) return null;

  const dast = parsed.value;
  const envelopeBlocks = parsed.blocks;
  if (!isDastLikeDocument(dast)) return null;
  const result: DynamicRow = {};

  if (plan.valueKey) {
    result[plan.valueKey] = dast;
  }

  if (plan.blocksPlan) {
    result.blocks = projectStructuredTextBlockArray(
      ctx,
      envelopeBlocks,
      extractBlockIds(dast),
      plan.blocksPlan,
      localeOptions,
    );
  }

  if (plan.inlineBlocksPlan) {
    result.inlineBlocks = projectStructuredTextBlockArray(
      ctx,
      envelopeBlocks,
      extractInlineBlockIds(dast),
      plan.inlineBlocksPlan,
      localeOptions,
    );
  }

  if (plan.linksSelected) {
    const linkIds = extractLinkIds(dast);
    const links: DynamicRow[] = [];
    result.links = links;
    queueLinks(ctx, ctx.metadata.contentApiKeys, linkIds, (records) => {
      for (const id of linkIds) {
        const row = records.get(id);
        if (row) links.push(row);
      }
    });
  }

  return result;
}

function buildRootResultSql(
  root: RootPlan,
  variables: DynamicRow,
) {
  if (root.kind === "meta") {
    const filter = buildFilterSql(root.filter, variables, root.meta);
    return {
      sql: `(SELECT json_object(${sqlQuote(root.countKey)}, COUNT(*)) FROM "${root.meta.tableName}" row_data WHERE row_data."_status" IN ('published', 'updated')${filter.sql})`,
      params: filter.params,
    };
  }

  if (root.kind === "list") {
    const orderBy = resolveStringListArg(root.orderBy, variables)
      ?? (isString(root.meta.model.ordering) ? [root.meta.model.ordering] : undefined);
    const locale = resolveStringArg(root.locale, variables);
    const compiledOrderBy = compileOrderBy(orderBy, { ...root.meta.filterOpts, locale });
    const filter = buildFilterSql(root.filter, variables, root.meta, locale);
    // Apply pagination before extracting JSON and resolving links. In
    // particular, rows discarded by a sort never need their projections.
    let innerSql = `SELECT id, "_published_snapshot" FROM "${root.meta.tableName}" row_data WHERE row_data."_status" IN ('published', 'updated')${filter.sql}`;
    if (compiledOrderBy) {
      innerSql += ` ORDER BY ${compiledOrderBy}`;
      // A descending scan of the original date index visits equal dates in
      // reverse insertion order. Preserve that order with a link/date index.
      if (root.filter && orderBy?.length === 1) {
        const type = root.meta.fieldsByGqlName.get(orderBy[0].replace(/_(ASC|DESC)$/, ""))?.field_type;
        if (type === "date" || type === "date_time") {
          innerSql += orderBy[0].endsWith("_DESC") ? ", row_data._rowid_ DESC" : ", row_data._rowid_ ASC";
        }
      }
    }
    const params: unknown[] = [...filter.params, Math.min(resolveIntArg(root.first, variables) ?? 20, 500)];
    innerSql += " LIMIT ?";
    const skip = resolveIntArg(root.skip, variables);
    if (skip && skip > 0) {
      innerSql += " OFFSET ?";
      params.push(skip);
    }
    return {
      sql: `(SELECT json_group_array(${root.projection.objectSql}) FROM (${innerSql}) row_data)`,
      params,
    };
  }

  const id = root.id && resolveValueArg(root.id, variables);
  const filter = root.id
    ? { sql: " AND row_data.id = ?", params: [isString(id) || isNumber(id) ? String(id) : null] }
    : buildFilterSql(root.filter, variables, root.meta, resolveStringArg(root.locale, variables));
  return {
    sql: `(SELECT ${root.projection.objectSql} FROM "${root.meta.tableName}" row_data WHERE row_data."_status" IN ('published', 'updated')${filter.sql} LIMIT 1)`,
    params: filter.params,
  };
}

function projectRows(
  ctx: FastPathExecutionContext,
  source: DynamicRow,
  projection: Projection,
  localeOptions: LocaleOptions,
) {
  projectModelSelections(ctx, source, projection.remaining, source, localeOptions);
  for (const child of projection.children) {
    const value = source[child.key];
    for (const row of Array.isArray(value) ? value : [value]) {
      if (isObjectRecord(row)) projectRows(ctx, row, child.projection, localeOptions);
    }
  }
}

async function executePlan(
  sqlLayer: Layer.Layer<SqlClient.SqlClient>,
  metadata: PublishedFastPathMetadata,
  plan: CompiledFastPathPlan,
  variables: DynamicRow,
  metrics: FastPathSqlMetrics,
  options?: PublishedFastPathOptions,
): Promise<FastPathExecutionResult> {
  const ctx: FastPathExecutionContext = {
    sqlLayer,
    metadata,
    variables,
    imageArgs: new Map(),
    assetBaseUrl: (options?.assetBaseUrl ?? "").replace(/\/$/, ""),
    isProduction: options?.isProduction ?? false,
    assetCache: new Map(),
    assetIds: new Set(),
    links: new Map(),
    deferred: [],
    metrics,
  };
  const data: DynamicRow = {};
  const params: unknown[] = [];
  // One column per root keeps a single round trip without making SQLite
  // parse, escape, and re-encode every list inside another JSON object.
  const columns = plan.roots.map((root, index) => {
    const result = buildRootResultSql(root, variables);
    params.push(...result.params);
    return `${result.sql} AS r${index}`;
  });
  const [payload] = await runSql<Record<string, string | null>>(
    sqlLayer,
    `SELECT ${columns.join(", ")}`,
    params,
    { metrics, category: plan.roots.every((root) => root.kind === "meta") ? "meta" : "root" },
  );

  for (const [index, root] of plan.roots.entries()) {
    const value = parseJsonValue(payload[`r${index}`]);
    data[root.responseKey] = value;
    if (root.kind === "meta" || (!root.projection.remaining.length && !root.projection.children.length)) continue;
    const localeOptions = {
      locale: resolveStringArg(root.locale, variables),
      fallbackLocales: resolveStringListArg(root.fallbackLocales, variables),
    };
    for (const source of Array.isArray(value) ? value : [value]) {
      if (isObjectRecord(source)) projectRows(ctx, source, root.projection, localeOptions);
    }
  }

  if (ctx.deferred.length) await resolveDependencies(ctx);
  return { response: { data }, metrics: ctx.metrics };
}

export function createPublishedFastPath(
  sqlLayer: Layer.Layer<SqlClient.SqlClient>,
  options?: PublishedFastPathOptions,
  getDocument = createDocumentCache(),
  metadataCache = createSchemaMetadataCache(sqlLayer),
) {
  // Tie plans to the exact metadata generation they were compiled against. An
  // invalidation (including cross-isolate) drops positive and negative plans.
  const getPlanner = metadataCache.derive((source) => ({
    metadata: buildPublishedMetadata(source),
    plans: new WeakMap<OperationDefinitionNode, CompiledFastPathPlan>(),
  }));

  async function prepare(document: DocumentNode, operation: OperationDefinitionNode, metrics?: FastPathSqlMetrics) {
    const { metadata, plans } = await getPlanner((duration, count) => {
      if (metrics) recordFastPathSqlMetrics(metrics, "metadata", duration, count);
    });
    let plan = plans.get(operation);
    if (!plan) {
      plan = compilePlan(document, operation, metadata);
      plans.set(operation, plan);
    }
    return { metadata, plan };
  }

  async function executeSupported(document: DocumentNode, operation: OperationDefinitionNode, variables: DynamicRow) {
    const metrics = createFastPathSqlMetrics();
    const { metadata, plan } = await prepare(document, operation, metrics);
    const result = plan.roots.length > 0
      ? await executePlan(sqlLayer, metadata, plan, variables, metrics, options)
      : null;
    return { result, fallback: plan.fallback, rootReasons: plan.rootReasons };
  }

  return {
    executeSupported,
    async analyze(request: GraphqlFastPathRequest, executionOptions: { includeDrafts: boolean; excludeInvalid: boolean }): Promise<FastPathSupportAnalysis> {
      if (executionOptions.includeDrafts || executionOptions.excludeInvalid) {
        return { supported: false, reason: "draft_or_invalid_context" };
      }
      const document = getDocument(request.query);
      const operation = getOperationAST(document, request.operationName);
      if (!operation) return { supported: false, reason: "operation_not_found" };
      if (operation.operation !== "query") return { supported: false, reason: "operation_not_query" };
      const { plan } = await prepare(document, operation);
      return plan.fallback
        ? { supported: false, reason: Object.values(plan.rootReasons)[0] ?? "top_level_fragment" }
        : { supported: true };
    },
    async tryExecute(request: GraphqlFastPathRequest, executionOptions: { includeDrafts: boolean; excludeInvalid: boolean }) {
      if (executionOptions.includeDrafts || executionOptions.excludeInvalid) return null;
      const document = getDocument(request.query);
      const operation = getOperationAST(document, request.operationName);
      if (operation?.operation !== "query") return null;
      const metrics = createFastPathSqlMetrics();
      const { metadata, plan } = await prepare(document, operation, metrics);
      if (plan.fallback) return null;
      return executePlan(sqlLayer, metadata, plan, request.variables ?? {}, metrics, options);
    },
    invalidate() {
      metadataCache.invalidate();
    },
  };
}
