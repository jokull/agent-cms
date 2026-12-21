import { describe, it, expect, beforeEach } from "vitest";
import { Effect } from "effect";
import { SqlClient } from "effect/unstable/sql";
import { createTestApp, jsonRequest } from "./app-helpers.js";
import { createTestMcpClient, parseToolResult as parse } from "./mcp-helpers.js";
import {
  MAX_DAST_DEPTH,
  MAX_NESTED_BLOCK_DEPTH,
  MAX_PATCH_BLOCKS_MUTATIONS,
  MAX_STRUCTURED_TEXT_BLOCKS,
  checkStructuredTextLimits,
  measureDastDepth,
} from "../src/dast/limits.js";

/** DAST whose deepest span sits at depth 2 * listLevels + 2. */
function nestedListDast(listLevels: number) {
  let node: Record<string, unknown> = {
    type: "paragraph",
    children: [{ type: "span", value: "deep" }],
  };
  for (let i = 0; i < listLevels; i++) {
    node = { type: "list", style: "bulleted", children: [{ type: "listItem", children: [node] }] };
  }
  return { schema: "dast", document: { type: "root", children: [node] } };
}

function blocksPayload(count: number) {
  const ids = Array.from({ length: count }, (_, i) => `b${i}`);
  return {
    value: { schema: "dast", document: { type: "root", children: ids.map((item) => ({ type: "block", item })) } },
    blocks: Object.fromEntries(ids.map((id) => [id, { _type: "note", body: id }])),
  };
}

/** A chain of `section` blocks nested `levels` deep below the top-level one. */
function nestedSectionPayload(levels: number) {
  let inner: Record<string, unknown> = { _type: "section", title: `level ${levels}` };
  for (let level = levels - 1; level >= 0; level--) {
    const childId = `s${level + 1}`;
    inner = {
      _type: "section",
      title: `level ${level}`,
      children: {
        value: { schema: "dast", document: { type: "root", children: [{ type: "block", item: childId }] } },
        blocks: { [childId]: inner },
      },
    };
  }
  return {
    value: { schema: "dast", document: { type: "root", children: [{ type: "block", item: "s0" }] } },
    blocks: { s0: inner },
  };
}

describe("structured_text limits — pure guard", () => {
  it("measures DAST depth from the root's children", () => {
    expect(measureDastDepth(nestedListDast(0))).toBe(2);
    expect(measureDastDepth(nestedListDast(15))).toBe(32);
    expect(measureDastDepth(nestedListDast(16))).toBeNull();
  });

  it("survives pathologically deep input without overflowing the stack", () => {
    expect(measureDastDepth(nestedListDast(50_000))).toBeNull();
  });

  it("counts nested structured_text and rich_text blocks toward the total", () => {
    const nested = {
      value: { schema: "dast", document: { type: "root", children: [{ type: "block", item: "outer" }] } },
      blocks: {
        outer: {
          _type: "grid",
          cards: blocksPayload(MAX_STRUCTURED_TEXT_BLOCKS - 2),
          extras: [{ block_type: "note" }],
        },
      },
    };
    expect(checkStructuredTextLimits("content", nested)).toBeNull();
    nested.blocks.outer.extras.push({ block_type: "note" });
    expect(checkStructuredTextLimits("content", nested)).toMatch(/too many blocks/);
  });

  it("checks block nesting depth", () => {
    expect(checkStructuredTextLimits("content", nestedSectionPayload(MAX_NESTED_BLOCK_DEPTH))).toBeNull();
    expect(checkStructuredTextLimits("content", nestedSectionPayload(MAX_NESTED_BLOCK_DEPTH + 1))).toMatch(/nests blocks too deeply/);
  });
});

describe("structured_text limits — write paths", () => {
  let handler: (req: Request) => Promise<Response>;
  let sqlLayer: any;

  beforeEach(async () => {
    ({ handler, sqlLayer } = createTestApp());

    const note = await (await jsonRequest(handler, "POST", "/api/models", { name: "Note", apiKey: "note", isBlock: true })).json();
    await jsonRequest(handler, "POST", `/api/models/${note.id}/fields`, { label: "Body", apiKey: "body", fieldType: "string" });

    const section = await (await jsonRequest(handler, "POST", "/api/models", { name: "Section", apiKey: "section", isBlock: true })).json();
    await jsonRequest(handler, "POST", `/api/models/${section.id}/fields`, { label: "Title", apiKey: "title", fieldType: "string" });
    await jsonRequest(handler, "POST", `/api/models/${section.id}/fields`, {
      label: "Children", apiKey: "children", fieldType: "structured_text",
      validators: { structured_text_blocks: ["section"] },
    });

    const page = await (await jsonRequest(handler, "POST", "/api/models", { name: "Page", apiKey: "page", hasDraft: false })).json();
    await jsonRequest(handler, "POST", `/api/models/${page.id}/fields`, {
      label: "Content", apiKey: "content", fieldType: "structured_text",
      validators: { structured_text_blocks: ["note", "section"] },
    });
  });

  function createPage(content: unknown) {
    return jsonRequest(handler, "POST", "/api/records", { modelApiKey: "page", data: { content } });
  }

  async function expectLimitError(res: Response, pattern: RegExp) {
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(JSON.stringify(body)).toMatch(pattern);
  }

  function countNoteBlocks(recordId: string) {
    return Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql.unsafe<{ n: number }>('SELECT COUNT(*) AS n FROM "block_note" WHERE _root_record_id = ?', [recordId]);
        return rows[0].n;
      }).pipe(Effect.provide(sqlLayer)),
    );
  }

  it("accepts exactly the block limit and rejects one more", async () => {
    const ok = await createPage(blocksPayload(MAX_STRUCTURED_TEXT_BLOCKS));
    expect(ok.status).toBe(201);
    await expectLimitError(await createPage(blocksPayload(MAX_STRUCTURED_TEXT_BLOCKS + 1)), /too many blocks.*limit of 1000/);
  });

  it("accepts DAST at the depth limit and rejects deeper trees, including pathological ones", async () => {
    expect((await createPage({ value: nestedListDast(15), blocks: {} })).status).toBe(201);
    await expectLimitError(await createPage({ value: nestedListDast(16), blocks: {} }), new RegExp(`DAST depth exceeds the limit of ${MAX_DAST_DEPTH}`));
    await expectLimitError(await createPage({ value: nestedListDast(500), blocks: {} }), /DAST depth exceeds/);
  });

  it("accepts blocks nested at the depth limit and rejects deeper nesting", async () => {
    expect((await createPage(nestedSectionPayload(MAX_NESTED_BLOCK_DEPTH))).status).toBe(201);
    await expectLimitError(await createPage(nestedSectionPayload(MAX_NESTED_BLOCK_DEPTH + 1)), /nests blocks too deeply/);
  });

  it("rejects an oversized update before deleting the existing blocks", async () => {
    const created = await (await createPage(blocksPayload(3))).json();
    const res = await jsonRequest(handler, "PATCH", `/api/records/${created.id}`, {
      modelApiKey: "page",
      data: { content: blocksPayload(MAX_STRUCTURED_TEXT_BLOCKS + 1) },
    });
    await expectLimitError(res, /too many blocks/);
    expect(await countNoteBlocks(created.id)).toBe(3);
  });

  it("caps patch_blocks mutation size and leaves blocks untouched when over", async () => {
    const created = await (await createPage(blocksPayload(1))).json();
    const append = (n: number) => Array.from({ length: n }, (_, i) => ({ _type: "note", body: `a${i}` }));

    const over = await jsonRequest(handler, "PATCH", `/api/records/${created.id}/blocks`, {
      modelApiKey: "page", fieldApiKey: "content", blocks: {}, append: append(MAX_PATCH_BLOCKS_MUTATIONS + 1),
    });
    await expectLimitError(over, /changes too many blocks at once.*limit of 200/);
    expect(await countNoteBlocks(created.id)).toBe(1);

    const ok = await jsonRequest(handler, "PATCH", `/api/records/${created.id}/blocks`, {
      modelApiKey: "page", fieldApiKey: "content", blocks: { b0: { body: "edited" } }, append: append(MAX_PATCH_BLOCKS_MUTATIONS - 1),
    });
    expect(ok.status).toBe(200);
    expect(await countNoteBlocks(created.id)).toBe(MAX_PATCH_BLOCKS_MUTATIONS);
  });

  it("rejects a patch_blocks result over the block limit before deleting anything", async () => {
    const created = await (await createPage(blocksPayload(MAX_STRUCTURED_TEXT_BLOCKS - 50))).json();
    const res = await jsonRequest(handler, "PATCH", `/api/records/${created.id}/blocks`, {
      modelApiKey: "page", fieldApiKey: "content", blocks: {},
      append: Array.from({ length: 51 }, (_, i) => ({ _type: "note", body: `a${i}` })),
    });
    await expectLimitError(res, /too many blocks/);
    expect(await countNoteBlocks(created.id)).toBe(MAX_STRUCTURED_TEXT_BLOCKS - 50);
  });

  it("surfaces the same error through MCP create_record", async () => {
    const { client } = await createTestMcpClient(sqlLayer);
    const res = await client.callTool({
      name: "create_record",
      arguments: { modelApiKey: "page", data: { content: blocksPayload(MAX_STRUCTURED_TEXT_BLOCKS + 1) } },
    });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toMatch(/too many blocks.*limit of 1000/);

    const ok = parse(await client.callTool({
      name: "create_record",
      arguments: { modelApiKey: "page", data: { content: blocksPayload(2) } },
    }));
    expect(ok.id).toBeTruthy();
  });
});
