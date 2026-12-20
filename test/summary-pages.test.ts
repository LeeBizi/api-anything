import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { type CallResult, call } from "../src/execute.js";
import { createServer } from "../src/mcp.js";
import { parseSite } from "../src/spec.js";
import { saveSite } from "../src/store.js";
import { collectSummaryPages } from "../src/summary-pages.js";
import { startFixture } from "./fixture/server.js";

const home = mkdtempSync(join(tmpdir(), "aa-summary-pages-"));
process.env.API_ANYTHING_HOME = home;
process.env.API_ANYTHING_LOCAL_ONLY = "1";
after(() => rmSync(home, { recursive: true, force: true }));

const ok = (data: unknown, more: Partial<CallResult> = {}): CallResult => ({
  ok: true,
  class: "ok",
  ms: 0,
  data,
  ...more,
});
const cursor = { param: "after", next: "cursor" };
const score = { summary: { groupBy: "status", measure: "score" } };

test("sums complete cursor pages and stops at the explicit end", async () => {
  const values = [
    ok(
      [
        { status: "a", score: 2 },
        { status: "b", score: 4 },
      ],
      { nextPage: "b", hasMore: true },
    ),
    ok([{ status: "a", score: 8 }], { hasMore: false }),
  ];
  const sent: Record<string, unknown>[] = [];
  const result = await collectSummaryPages(cursor, { q: "same" }, 5, score, async (args) => {
    sent.push(args);
    return values[sent.length - 1]!;
  });
  assert.deepEqual(sent, [{ q: "same" }, { q: "same", after: "b" }]);
  assert.deepEqual(result.summaryCoverage, {
    pagesRead: 2,
    pagesAttempted: 2,
    maxPages: 5,
    rows: 3,
    complete: true,
    stop: "end",
  });
  assert.deepEqual((result.data as { totals: unknown }).totals, {
    count: 3,
    numericCount: 3,
    sum: 14,
    average: 14 / 3,
    min: 2,
    max: 8,
  });
  assert.equal(result.nextPage, undefined);
});

test("numbered pages start at the supplied number and stop after an observed empty page", async () => {
  const sent: unknown[] = [];
  const r = await collectSummaryPages(
    { param: "page" },
    { page: 4 },
    5,
    { summary: { rowsAt: "data.items" } },
    async (args) => {
      sent.push(args.page);
      return ok({ data: { items: Number(args.page) < 6 ? [{ id: args.page }] : [] } });
    },
  );
  assert.deepEqual(sent, [4, 5, 6]);
  assert.deepEqual(r.summaryCoverage, {
    pagesRead: 3,
    pagesAttempted: 3,
    maxPages: 5,
    rows: 2,
    complete: true,
    stop: "empty_page",
  });
  assert.deepEqual(r.data, { kind: "summary", rows: 2, totals: { count: 2 } });
});

test("limits, repeated cursors, repeated data, missing cursors and clipped pages never report full coverage", async () => {
  const first = ok([{ id: 1 }], { nextPage: "b" });
  for (const [firstArgs, values, n, stop, pagesRead] of [
    [{}, [first], 1, "page_limit", 1],
    [{ after: "b" }, [first], 4, "repeated_cursor", 1],
    [{}, [first, ok([{ id: 1 }], { nextPage: "c" })], 4, "repeated_page", 1],
    [{}, [first, ok([{ id: 2 }])], 4, "missing_cursor", 2],
    [{}, [first, ok([{ id: 2 }], { truncated: "cut", hasMore: false })], 4, "cut_page", 1],
    [{}, [first, ok({ not: "an array" })], 4, "not_a_list", 1],
    [
      {},
      [
        first,
        ok(
          Array.from({ length: 10_000 }, (_, i) => ({ id: i + 2 })),
          { hasMore: false },
        ),
      ],
      4,
      "row_limit",
      1,
    ],
  ] as const) {
    let calls = 0;
    const r = await collectSummaryPages(cursor, firstArgs, n, { summary: {} }, async () => values[calls++]!);
    assert.ok(r.ok);
    assert.equal(r.summaryCoverage?.complete, false);
    assert.equal(r.summaryCoverage?.stop, stop);
    assert.equal(r.summaryCoverage?.pagesRead, pagesRead);
    assert.equal(r.summaryCoverage?.rows, pagesRead);
  }
});

test("a first failure stays a failure; a later failure keeps only complete pages and stops", async () => {
  const blocked: CallResult = { ok: false, class: "rate", retryAfterMs: 4000, ms: 1 };
  const failed = await collectSummaryPages(cursor, {}, 4, { summary: {} }, async () => blocked);
  assert.equal(failed.ok, false);
  assert.equal(failed.retryAfterMs, 4000);
  assert.equal(failed.summaryCoverage?.failureClass, "rate");
  let calls = 0;
  const partial = await collectSummaryPages(cursor, {}, 4, { summary: {} }, async () =>
    ++calls === 1 ? ok([{ id: 1 }], { nextPage: 2 }) : blocked,
  );
  assert.equal(calls, 2);
  assert.ok(partial.ok);
  assert.equal(partial.summaryCoverage?.complete, false);
  assert.equal(partial.summaryCoverage?.failureClass, "rate");
  assert.equal(partial.summaryCoverage?.rows, 1);
});

test("library, CLI and MCP expose capped multipage summaries without changing ordinary calls", async () => {
  const fx = await startFixture();
  const server = createServer();
  const client = new Client({ name: "test-summary-pages", version: "1" });
  try {
    saveSite(
      parseSite({
        name: "pages-fixture",
        baseUrl: fx.url,
        operations: [
          {
            name: "list",
            readOnly: true,
            request: { method: "GET", url: `${fx.url}/api/result-list?after=` },
            params: [{ name: "after", required: false }],
            slots: [{ param: "after", at: ["query:after"] }],
            trigger: { url: `${fx.url}/` },
            response: { format: "json", extract: "items" },
            paging: { param: "after", next: "next" },
          },
        ],
      }),
    );
    const first = await call("pages-fixture", "list", {}, { summaryPages: 1, view: { summary: {} } });
    assert.ok(first.ok);
    assert.equal(first.summaryCoverage?.stop, "page_limit");
    const a = await call("pages-fixture", "list", {}, { summaryPages: 3, view: { summary: {} } });
    assert.ok(a.ok);
    assert.equal(a.summaryCoverage?.complete, true);
    assert.equal(a.summaryCoverage?.pagesRead, 2);
    assert.ok((a.summaryCoverage?.rows ?? 0) > 30);
    assert.equal(a.nextPage, undefined);
    const ordinary = await call("pages-fixture", "list", {}, { view: { summary: {} } });
    assert.equal(ordinary.nextPage, "page2");
    assert.equal(ordinary.summaryCoverage, undefined);
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    await server.connect(serverWire);
    await client.connect(clientWire);
    const m = await client.callTool({
      name: "call_operation",
      arguments: { site: "pages-fixture", op: "list", summaryPages: 1, view: { summary: {} } },
    });
    assert.deepEqual((m.structuredContent as { summaryCoverage: unknown }).summaryCoverage, first.summaryCoverage);
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const out = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ["--import", "tsx", cli, "call", "pages-fixture", "list", "--summary", "{}", "--summary-pages", "1"],
        { timeout: 15000 },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      ),
    );
    assert.deepEqual(JSON.parse(out).summaryCoverage, first.summaryCoverage);
    const before = fx.calls.length;
    const invalid = await call("pages-fixture", "list", {}, { summaryPages: 2, view: { summary: {} }, maxTier: 2 });
    assert.equal(invalid.class, "input");
    assert.equal(fx.calls.length, before);
  } finally {
    await client.close();
    await server.close();
    await fx.close();
  }
});
