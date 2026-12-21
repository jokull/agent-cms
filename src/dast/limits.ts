import { isObjectRecord, isString } from "../dynamic/row-types.js";

/**
 * Guardrails on structured_text write payloads (issue #24).
 *
 * These protect the write path against abusive or buggy (often
 * agent-generated) payloads before any schema decoding, block-model lookups or
 * block-row churn happens. They are deliberately generous: the largest real
 * content measured (rvkfoodie) peaks at 30 blocks per field, one level of block
 * nesting and a DAST depth of 4.
 */

/**
 * Maximum number of blocks in one structured_text payload, counting every
 * block at every nesting level (blocks inside block fields, structured_text or
 * rich_text, included). Each localized value is its own payload.
 */
export const MAX_STRUCTURED_TEXT_BLOCKS = 1000;

/**
 * Maximum DAST tree depth. The root's children sit at depth 1; a span inside a
 * paragraph inside a list item inside a list sits at depth 4. Only nested
 * lists grow without bound in practice, so 32 allows ~15 levels of them.
 */
export const MAX_DAST_DEPTH = 32;

/**
 * Maximum block nesting depth: how many ancestor blocks a block may have.
 * A top-level block has depth 0 (its `_depth` column), a block inside that
 * block's structured_text/rich_text field has depth 1, and so on.
 */
export const MAX_NESTED_BLOCK_DEPTH = 8;

/**
 * Maximum mutation size of one patch_blocks call: entries in `blocks`
 * (updates and deletions) plus entries in `append`. Larger rewrites should
 * send the whole value through update_record.
 */
export const MAX_PATCH_BLOCKS_MUTATIONS = 200;

/**
 * Depth of the deepest node in a raw (undecoded) DAST value, or `null` as soon
 * as it exceeds `MAX_DAST_DEPTH`. Iterative so hostile input cannot overflow
 * the stack. Accepts either a `{ schema, document }` envelope or a bare root.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guard runs on raw JSON before the DAST schema decode.
export function measureDastDepth(value: unknown): number | null {
  const root = isObjectRecord(value) && isObjectRecord(value.document) ? value.document : value;
  let max = 0;
  const stack: Array<[unknown, number]> = [[root, 0]];
  while (stack.length > 0) {
    const entry = stack.pop();
    if (!entry) break;
    const [node, depth] = entry;
    if (!isObjectRecord(node)) continue;
    if (depth > max) {
      if (depth > MAX_DAST_DEPTH) return null;
      max = depth;
    }
    if (!Array.isArray(node.children)) continue;
    for (const child of node.children) {
      stack.push([child, depth + 1]);
    }
  }
  return max;
}

function dastDepthMessage(fieldApiKey: string) {
  return `StructuredText field '${fieldApiKey}' is nested too deeply: DAST depth exceeds the limit of ${MAX_DAST_DEPTH}`;
}

/** Violation message for a raw DAST value that is too deep, else `null`. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guard runs on raw JSON before the DAST schema decode.
export function checkDastDepth(fieldApiKey: string, value: unknown): string | null {
  return measureDastDepth(value) === null ? dastDepthMessage(fieldApiKey) : null;
}

export function blockCountMessage(fieldApiKey: string, count: number) {
  return `StructuredText field '${fieldApiKey}' has too many blocks: ${count} exceeds the limit of ${MAX_STRUCTURED_TEXT_BLOCKS} per payload (nested blocks included)`;
}

export function blockDepthMessage(fieldApiKey: string, depth: number) {
  return `StructuredText field '${fieldApiKey}' nests blocks too deeply: block depth ${depth} exceeds the limit of ${MAX_NESTED_BLOCK_DEPTH}`;
}

/** A nested structured_text write payload: `{ value: { schema: "dast", ... }, blocks? }`. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- shape probe on raw block field values.
function isStructuredTextPayload(value: unknown): value is { value: unknown; blocks?: unknown } {
  return isObjectRecord(value) && isObjectRecord(value.value) && value.value.schema === "dast";
}

/** A nested rich_text write payload: an array of `{ block_type, ... }` objects. */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- shape probe on raw block field values.
function isRichTextPayload(value: unknown): value is unknown[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every((entry) => isObjectRecord(entry) && isString(entry.block_type));
}

/**
 * Check a raw structured_text write payload (`{ value, blocks }`) against every
 * limit: DAST depth (root and nested), total block count and block nesting
 * depth. Returns the first violation message, or `null` when within limits.
 *
 * Runs on undecoded JSON so it can reject before the recursive schema decode
 * and before any existing block rows are deleted. Nested payloads are detected
 * by shape; the compile step re-checks block count and depth authoritatively.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- guard runs on raw JSON before the StructuredTextWriteInput decode.
export function checkStructuredTextLimits(fieldApiKey: string, payload: unknown): string | null {
  if (!isObjectRecord(payload)) return null;
  let count = 0;
  // [field api key, blocks, depth of those blocks]
  const pending: Array<[string, readonly unknown[], number]> = [];

  const enqueueStructuredText = (key: string, st: { value?: unknown; blocks?: unknown }, depth: number): string | null => {
    const depthError = checkDastDepth(key, st.value);
    if (depthError) return depthError;
    if (isObjectRecord(st.blocks)) pending.push([key, Object.values(st.blocks), depth]);
    return null;
  };

  const rootError = enqueueStructuredText(fieldApiKey, payload, 0);
  if (rootError) return rootError;

  while (pending.length > 0) {
    const next = pending.pop();
    if (!next) break;
    const [key, blocks, depth] = next;
    if (blocks.length === 0) continue;
    if (depth > MAX_NESTED_BLOCK_DEPTH) return blockDepthMessage(key, depth);
    count += blocks.length;
    if (count > MAX_STRUCTURED_TEXT_BLOCKS) return blockCountMessage(fieldApiKey, count);
    for (const block of blocks) {
      if (!isObjectRecord(block)) continue;
      for (const [childKey, fieldValue] of Object.entries(block)) {
        if (isStructuredTextPayload(fieldValue)) {
          const error = enqueueStructuredText(childKey, fieldValue, depth + 1);
          if (error) return error;
        } else if (isRichTextPayload(fieldValue)) {
          pending.push([childKey, fieldValue, depth + 1]);
        }
      }
    }
  }
  return null;
}

/** Violation message for an oversized patch_blocks call, else `null`. */
export function checkPatchBlocksMutationSize(fieldApiKey: string, mutations: number): string | null {
  return mutations > MAX_PATCH_BLOCKS_MUTATIONS
    ? `patch_blocks on field '${fieldApiKey}' changes too many blocks at once: ${mutations} entries in blocks + append exceeds the limit of ${MAX_PATCH_BLOCKS_MUTATIONS}. Send the full value with update_record instead.`
    : null;
}
