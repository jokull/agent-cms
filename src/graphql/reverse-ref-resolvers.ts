import { isNumber, isObjectRecord, isString } from "../dynamic/row-types.js";
/**
 * Build reverse reference fields and resolvers.
 * For each target model with incoming link/links references, add _allReferencing<Source>s fields.
 */

import { contentTableName } from "../dynamic/tables.js";
import { getLinkTargets, getLinksTargets } from "../db/validators.js";
import { compileFilterToSql, compileOrderBy, type FilterCompilerOpts } from "./filter-compiler.js";
import type { ModelRow, ParsedFieldRow } from "../db/row-types.js";
import type { SchemaBuilderContext, ReverseRef, GqlContext } from "./gql-types.js";
import type { DynamicRow } from "../dynamic/row-types.js";
import { toTypeName, toCamelCase, publishedFieldExpressions } from "./gql-utils.js";
import { loadReverseRefs } from "./reverse-ref-loader.js";


/**
 * Build the reverse reference map: target model api_key -> array of incoming link/links refs.
 */
export function buildReverseRefs(
  models: readonly ModelRow[],
  fieldsByModelId: Map<string, ParsedFieldRow[]>
): Map<string, ReverseRef[]> {
  const reverseRefs = new Map<string, ReverseRef[]>();

  for (const m of models) {
    const mFields = fieldsByModelId.get(m.id) ?? [];
    for (const f of mFields) {
      let targets: string[] | undefined;
      if (f.field_type === "link") {
        targets = getLinkTargets(f.validators);
      } else if (f.field_type === "links") {
        targets = getLinksTargets(f.validators);
      }
      if (!targets) continue;
      for (const targetApiKey of targets) {
        // Only add if target is a known content model
        const exists = models.some((mod) => mod.api_key === targetApiKey);
        if (!exists) continue;
        const arr = reverseRefs.get(targetApiKey) ?? [];
        arr.push({
          sourceModelApiKey: m.api_key,
          sourceTypeName: toTypeName(m.api_key),
          sourceTableName: contentTableName(m.api_key),
          fieldApiKey: f.api_key,
          fieldType: f.field_type,
        });
        reverseRefs.set(targetApiKey, arr);
      }
    }
  }

  return reverseRefs;
}

/**
 * Build reverse reference resolvers and extend target type SDL.
 */
function getThroughFieldApiKeys(through: DynamicRow["through"]): readonly string[] | undefined {
  if (!isObjectRecord(through)) return undefined;
  const fields = through.fields;
  if (!Array.isArray(fields)) return undefined;
  return fields.filter((value): value is string => isString(value));
}

export function buildReverseRefResolvers(
  ctx: SchemaBuilderContext,
  reverseRefs: Map<string, ReverseRef[]>
): void {
  const { models, fieldsByModelId, resolvers, typeDefs, runSql, defaultLocale } = ctx;

  for (const [targetApiKey, refs] of reverseRefs) {
    const targetTypeName = ctx.typeNames.get(targetApiKey) ?? toTypeName(targetApiKey);

    // Group refs by source model (multiple fields from same source model share one field)
    const bySource = new Map<string, ReverseRef[]>();
    for (const ref of refs) {
      const arr = bySource.get(ref.sourceModelApiKey) ?? [];
      arr.push(ref);
      bySource.set(ref.sourceModelApiKey, arr);
    }

    const extendFields: string[] = [];

    for (const [sourceApiKey, sourceRefs] of bySource) {
      const sourceTypeName = toTypeName(sourceApiKey);
      const fieldName = `_allReferencing${sourceTypeName}s`;
      const metaFieldName = `${fieldName}Meta`;
      const sourceRecordTypeName = ctx.typeNames.get(sourceApiKey) ?? sourceTypeName;
      const throughEnumName = `InverseRelationshipFieldsBetween${sourceTypeName}And${targetTypeName}`;
      const throughInputName = `InverseRelationshipFilterBetween${sourceTypeName}And${targetTypeName}`;
      const throughEnumValues = [...new Set(sourceRefs.map((ref) => toCamelCase(ref.fieldApiKey)))];
      typeDefs.push(`enum ${throughEnumName} {\n  ${throughEnumValues.join("\n  ")}\n}`);
      typeDefs.push(`input ${throughInputName} {\n  fields: [${throughEnumName}!]\n}`);
      extendFields.push(
        `${fieldName}(locale: SiteLocale, fallbackLocales: [SiteLocale!], filter: ${sourceTypeName}Filter, orderBy: [${sourceTypeName}OrderBy!], first: Int, skip: Int, through: ${throughInputName}): [${sourceRecordTypeName}!]!`
      );
      extendFields.push(
        `${metaFieldName}(locale: SiteLocale, fallbackLocales: [SiteLocale!], filter: ${sourceTypeName}Filter, through: ${throughInputName}): ${sourceTypeName}Meta!`
      );

      const sourceTableName = sourceRefs[0].sourceTableName;

      // Build filter compiler opts for the source model
      const sourceModel = models.find((m) => m.api_key === sourceApiKey);
      if (!sourceModel) continue;
      const sourceFields = fieldsByModelId.get(sourceModel.id) ?? [];
      const sourceCamelToSnake = new Map<string, string>();
      const sourceLocalizedCamelKeys = new Set<string>();
      for (const sf of sourceFields) {
        sourceCamelToSnake.set(toCamelCase(sf.api_key), sf.api_key);
        if (sf.localized) sourceLocalizedCamelKeys.add(toCamelCase(sf.api_key));
      }
      const sourceJsonArrayFields = new Set(
        sourceFields.filter((sf) => sf.field_type === "links" || sf.field_type === "media_gallery")
          .map((sf) => toCamelCase(sf.api_key))
      );

      // Ensure resolver map exists for target type. Index-signature typing
      // claims the key is always present, but runtime key presence is dynamic.
      // oxlint-disable-next-line typescript-eslint/no-unnecessary-condition
      if (!resolvers[targetTypeName]) resolvers[targetTypeName] = {};

      const fieldNameMap = Object.fromEntries(sourceCamelToSnake);
      const publishedFields = publishedFieldExpressions(sourceFields);
      const dates = sourceFields.filter((field) =>
        !field.localized && (field.field_type === "date" || field.field_type === "date_time")
      );
      const defaultDate = dates.length === 1 ? dates[0].api_key : undefined;
      const resolveReverse = (kind: "records" | "count") => async (
        parent: DynamicRow, args: DynamicRow, context: GqlContext
      ) => {
        if (isString(args.locale)) context.locale = args.locale;
        if (Array.isArray(args.fallbackLocales)) {
          context.fallbackLocales = args.fallbackLocales.filter((value): value is string => isString(value));
        }
        const throughFieldNames = getThroughFieldApiKeys(args.through);
        const filteredSourceRefs = throughFieldNames && throughFieldNames.length > 0
          ? sourceRefs.filter((ref) => throughFieldNames.includes(toCamelCase(ref.fieldApiKey)))
          : sourceRefs;
        if (filteredSourceRefs.length === 0) return kind === "records" ? [] : { count: 0 };

        const includeDrafts = context.includeDrafts ?? false;
        const filterLocale = isString(args.locale)
          ? args.locale
          : (context.locale ?? defaultLocale ?? undefined);
        const filterOpts: FilterCompilerOpts = {
          fieldIsLocalized: (fName) => sourceLocalizedCamelKeys.has(fName),
          fieldNameMap,
          fieldSqlExprMap: includeDrafts ? undefined : publishedFields,
          localizedDbColumns: sourceFields.filter((sf) => sf.localized).map((sf) => sf.api_key),
          jsonArrayFields: sourceJsonArrayFields,
          locale: filterLocale ?? undefined,
        };
        const filterArg = isObjectRecord(args.filter) ? args.filter : undefined;
        const orderByArg = Array.isArray(args.orderBy)
          ? args.orderBy.filter((value): value is string => isString(value))
          : undefined;
        const compiled = compileFilterToSql(filterArg, filterOpts);
        // The editable link/date index yielded recent records first. Make
        // that order explicit when the model has one unambiguous date.
        const singleLink = filteredSourceRefs.length === 1 && filteredSourceRefs[0].fieldType === "link";
        const defaultOrder = singleLink && defaultDate && kind === "records"
          ? `${includeDrafts ? `"${defaultDate}"` : publishedFields[toCamelCase(defaultDate)]} DESC, _rowid_ ASC`
          : undefined;
        const normalizedOrderBy = compileOrderBy(orderByArg, filterOpts) ?? defaultOrder;
        const first = Math.min(isNumber(args.first) ? args.first : 20, 500);
        const skip = isNumber(args.skip) && args.skip > 0 ? args.skip : 0;
        const parentId = isString(parent.id) ? parent.id : String(parent.id);
        const loaderKey = JSON.stringify({
          kind,
          sourceTableName,
          targetApiKey,
          sourceApiKey,
          throughFieldNames: throughFieldNames ?? null,
          includeDrafts,
          locale: filterLocale ?? null,
          filterWhere: compiled?.where ?? null,
          filterParams: compiled?.params ?? [],
          orderBy: normalizedOrderBy ?? null,
          first,
          skip,
        });

        return loadReverseRefs({
          kind,
          runSql,
          context,
          loaderKey,
          parentId,
          sourceTableName,
          sourceRefs: filteredSourceRefs,
          includeDrafts,
          filterWhere: compiled?.where,
          filterParams: compiled?.params ?? [],
          orderBy: normalizedOrderBy,
          first,
          skip,
        });
      };

      resolvers[targetTypeName][fieldName] = resolveReverse("records");
      resolvers[targetTypeName][metaFieldName] = resolveReverse("count");
    }

    if (extendFields.length > 0) {
      typeDefs.push(`extend type ${targetTypeName} {\n  ${extendFields.join("\n  ")}\n}`);
    }
  }
}
