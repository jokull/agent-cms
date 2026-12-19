import {
  BREAK,
  Kind,
  parse,
  separateOperations,
  visit,
  type DocumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
} from "graphql";

const MAX_DOCUMENTS = 128;
const MAX_QUERY_LENGTH = 16_384;
const MAX_CACHED_CHARACTERS = 131_072;

/** Per-handler cache of syntax only. Variables, permissions and data are request-scoped. */
export function createDocumentCache() {
  const documents = new Map<string, DocumentNode>();
  let size = 0;
  return (query: string) => {
    const cached = documents.get(query);
    if (cached) return cached;

    const document = parse(query);
    // Keep one-off, very large queries out of the isolate's working set.
    if (query.length <= MAX_QUERY_LENGTH) {
      while (documents.size >= MAX_DOCUMENTS || size + query.length > MAX_CACHED_CHARACTERS) {
        const oldest = documents.keys().next();
        if (oldest.done) break;
        size -= oldest.value.length;
        documents.delete(oldest.value);
      }
      size += query.length;
      documents.set(query, document);
    }
    return document;
  };
}

/** Combine repeated fields after expanding fragments. Leave argument conflicts to GraphQL. */
export function mergeObjectFields(selections: readonly SelectionNode[]): readonly FieldNode[] | null {
  const fields = new Map<string, FieldNode>();
  for (const field of selections) {
    if (field.kind !== Kind.FIELD) return null;
    const key = field.alias?.value ?? field.name.value;
    const previous = fields.get(key);
    if (!previous) {
      fields.set(key, field);
      continue;
    }
    if (previous.name.value !== field.name.value || previous.arguments?.length || field.arguments?.length) return null;
    if (!previous.selectionSet && !field.selectionSet) continue;
    if (!previous.selectionSet || !field.selectionSet) return null;
    fields.set(key, {
      ...previous,
      selectionSet: {
        kind: Kind.SELECTION_SET,
        selections: [...previous.selectionSet.selections, ...field.selectionSet.selections],
      },
    });
  }
  return [...fields.values()];
}

/** Fragments on the same block type contribute to a single projection. */
export function groupBlockSelections(
  selectionSet: SelectionSetNode,
  fragments: ReadonlyMap<string, FragmentDefinitionNode>,
) {
  let includeTypename = false;
  const byType = new Map<string, SelectionNode[]>();
  for (const selection of selectionSet.selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value !== "__typename" || selection.selectionSet || selection.alias) return null;
      includeTypename = true;
      continue;
    }
    const fragment = selection.kind === Kind.INLINE_FRAGMENT ? selection : fragments.get(selection.name.value);
    if (!fragment?.typeCondition) return null;
    const type = fragment.typeCondition.name.value;
    const fields = byType.get(type) ?? [];
    fields.push(...fragment.selectionSet.selections);
    byType.set(type, fields);
  }
  return { includeTypename, byType };
}

/** Both SQL executors assume a fixed selection set and explicit arguments. */
export function requiresGraphQLExecution(document: DocumentNode): boolean {
  let required = false;
  visit(document, {
    Directive() {
      required = true;
      return BREAK;
    },
    VariableDefinition(node) {
      if (node.defaultValue) {
        required = true;
        return BREAK;
      }
    },
  });
  return required;
}

/** Keep exactly the fragments and variables used by the resolver-backed roots. */
export function buildFallbackDocument(
  document: DocumentNode,
  operation: OperationDefinitionNode,
  selections: readonly FieldNode[],
): DocumentNode {
  const subset: OperationDefinitionNode = {
    ...operation,
    selectionSet: { kind: Kind.SELECTION_SET, selections },
  };
  const selected = separateOperations({
    kind: Kind.DOCUMENT,
    definitions: [subset, ...document.definitions.filter((node) => node.kind === Kind.FRAGMENT_DEFINITION)],
  })[operation.name?.value ?? ""];
  if (!operation.variableDefinitions?.length) return selected;

  const used = new Set<string>();
  visit(selected, {
    VariableDefinition() {
      return false;
    },
    Variable(node) {
      used.add(node.name.value);
    },
  });
  return {
    ...selected,
    definitions: [
      { ...subset, variableDefinitions: operation.variableDefinitions.filter((def) => used.has(def.variable.name.value)) },
      ...selected.definitions.slice(1),
    ],
  };
}
