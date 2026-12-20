import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { BatchItemSchema } from "../src/batch.js";
import { call } from "../src/execute.js";
import { createServer } from "../src/mcp.js";
import { getResult, projectView, resultView, viewProblem } from "../src/results.js";
import { withNextRequest } from "../src/serve.js";
import { parseSite } from "../src/spec.js";
import { saveSite } from "../src/store.js";
import { summarize } from "../src/summary.js";
import { startFixture } from "./fixture/server.js";

const home = mkdtempSync(join(tmpdir(), "aa-summary-"));
process.env.API_ANYTHING_HOME = home;
delete process.env.API_ANYTHING_KEY;
after(() => rmSync(home, { recursive: true, force: true }));

test("summary selects a nested list and counts all rows; only numbers affect metrics", () => {
  const values = {
    items: [
      { state: "open", cost: 10 },
      { state: "open", cost: "8" },
      { state: "closed", cost: 30 },
      { state: "closed", cost: 20 },
      { cost: 5 },
      { state: null, cost: 0 },
    ],
  };
  assert.deepEqual(summarize(values, { rowsAt: "items", groupBy: "state", measure: "cost", top: 2 }), {
    kind: "summary",
    rows: 6,
    totals: { count: 6, numericCount: 5, sum: 65, average: 13, min: 0, max: 30 },
    groups: [
      { key: "open", count: 2, numericCount: 1, sum: 10, average: 10, min: 10, max: 10 },
      { key: "closed", count: 2, numericCount: 2, sum: 50, average: 25, min: 20, max: 30 },
    ],
    missingGroupRows: 1,
    untrackedGroupRows: 0,
    otherRows: 1,
  });
  assert.equal((summarize(values, {}) as { rows: null }).rows, null);
  assert.deepEqual(summarize([], {}), { kind: "summary", rows: 0, totals: { count: 0 } });
  assert.deepEqual(summarize([{ n: "4" }], { measure: "n" }), {
    kind: "summary",
    rows: 1,
    totals: { count: 1, numericCount: 0, sum: null, average: null, min: null, max: null },
  });
});

test("group identities keep types separate, ignore inherited values and bound tracking", () => {
  const rows = [
    { state: 1 },
    { state: "1" },
    { state: "__proto__" },
    { state: false },
    { state: null },
    Object.create({ state: "not an own property" }),
    { state: "x".repeat(129) },
  ];
  const a = summarize(rows, { groupBy: "state" }) as { groups: { key: unknown }[]; missingGroupRows: number };
  assert.deepEqual(
    a.groups.map((g) => g.key),
    [1, "1", "__proto__", false, null],
  );
  assert.equal(a.missingGroupRows, 2);
  const b = summarize(
    Array.from({ length: 1_010 }, (_, k) => ({ k })),
    { groupBy: "k", top: 1 },
  ) as {
    untrackedGroupRows: number;
    otherRows: number;
  };
  assert.equal(b.untrackedGroupRows, 10);
  assert.equal(b.otherRows, 1_009);
});

test("orderBy sum ranks by total, preserves ties, and puts missing numeric data after negative sums", () => {
  const rows = [
    { type: "zip", count: 2 },
    { type: "zip", count: 3 },
    { type: "zip", count: 4 },
    { type: "msi", count: 30 },
    { type: "tar", count: 15 },
    { type: "tar", count: 15 },
    { type: "missing", count: "1000" },
    { type: "negative", count: -1 },
    { type: "zero", count: 0 },
  ];
  const keys = (summary: unknown) => (summary as { groups: { key: string }[] }).groups.map(({ key }) => key);
  const base = { groupBy: "type", measure: "count" };
  assert.deepEqual(keys(summarize(rows, { ...base, top: 3 })), ["zip", "tar", "msi"]);
  assert.deepEqual(keys(summarize(rows, { ...base, top: 3, orderBy: "count" })), ["zip", "tar", "msi"]);
  assert.deepEqual(keys(summarize(rows, { ...base, orderBy: "sum" })), [
    "msi",
    "tar",
    "zip",
    "zero",
    "negative",
    "missing",
  ]);
  assert.deepEqual(keys(summarize(rows, { ...base, top: 1, orderBy: "sum" })), ["msi"]);
});

test("invalid inputs do not become paths or get silently stripped by the batch schema", async () => {
  assert.match(viewProblem({ summary: { groupBy: "items[*].status" } })!, /invalid/);
  assert.match(viewProblem({ summary: { top: 0, groupBy: "status" } })!, /invalid/);
  assert.match(viewProblem({ summary: { top: 2 } })!, /invalid/);
  assert.match(viewProblem({ summary: { orderBy: "sum", groupBy: "state" } })!, /invalid/);
  assert.match(viewProblem({ summary: { orderBy: "sum", measure: "id" } })!, /invalid/);
  assert.match(viewProblem({ summary: { orderBy: "count" } })!, /invalid/);
  assert.match(viewProblem({ summary: {}, fields: ["id"] })!, /cannot be combined/);
  const denied = await call("does-not-exist", "list", {}, { view: { summary: {} }, changes: true });
  assert.equal(denied.class, "input");
  assert.match(denied.reason!, /cannot be combined/);
  const v = { site: "fixture", op: "list", view: { summary: { groupBy: "state", top: 2 } } };
  assert.deepEqual(BatchItemSchema.parse(v), v);
});

test("a cut summary keeps its view through local and REST continuations", () => {
  const rows = Array.from({ length: 15 }, (_, i) => ({ state: `${i}:${"x".repeat(50)}`, score: i }));
  const summary = { groupBy: "state", measure: "score", top: 15, orderBy: "sum" as const };
  const full = projectView(rows, { summary });
  const result = resultView(rows, { summary, maxChars: 256 });
  assert.ok(result.more);
  assert.deepEqual(result.more.summary, summary);
  // REST's actionable link must carry the same view through URL encoding.
  const annotated = withNextRequest({ ok: true, ...result }, { writes: false, learn: false }) as {
    nextRequest?: { path: string };
  };
  assert.deepEqual(
    JSON.parse(new URL(annotated.nextRequest!.path, "https://example.test").searchParams.get("summary")!),
    summary,
  );
  let serialized = "";
  let next = result.more;
  while (next) {
    const r = getResult(next.resultId, next);
    assert.ok(r.ok);
    assert.equal(r.encoding, "json");
    serialized += r.data;
    if (!r.more) break;
    next = r.more;
  }
  assert.deepEqual(JSON.parse(serialized), full);
});

test("actual call, CLI and MCP summarize one fixture page and preserve site paging", async () => {
  const fx = await startFixture();
  const server = createServer();
  const client = new Client({ name: "test-summary", version: "1" });
  try {
    saveSite(
      parseSite({
        name: "summary-fixture",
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
    const first = await call(
      "summary-fixture",
      "list",
      {},
      { maxTier: 1, minIntervalMs: 0, view: { summary: { measure: "id" } } },
    );
    assert.ok(first.ok);
    assert.equal(first.nextPage, "page2");
    assert.equal(first.hasMore, true);
    assert.equal(fx.calls.length, 1);
    assert.deepEqual(first.data, {
      kind: "summary",
      rows: 30,
      totals: { count: 30, numericCount: 30, sum: 465, average: 15.5, min: 1, max: 30 },
    });
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    await server.connect(serverWire);
    await client.connect(clientWire);
    const mcp = await client.callTool({
      name: "call_operation",
      arguments: {
        site: "summary-fixture",
        op: "list",
        maxTier: 1,
        view: { summary: {} },
      },
    });
    assert.deepEqual((mcp.structuredContent as { data: unknown }).data, {
      kind: "summary",
      rows: 30,
      totals: { count: 30 },
    });
    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const out = await new Promise<string>((resolve, reject) =>
      execFile(
        process.execPath,
        ["--import", "tsx", cli, "call", "summary-fixture", "list", "--max-tier", "1", "--summary", '{"measure":"id"}'],
        { timeout: 15000 },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      ),
    );
    assert.deepEqual(JSON.parse(out).data, first.data);
  } finally {
    await client.close();
    await server.close();
    await fx.close();
  }
});
