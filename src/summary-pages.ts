/** A small, sequential scan of one already-resolved read. Never follows response URLs. */
import type { CallResult } from "./execute.js";
import { type ResultView, resultView } from "./results.js";
import type { Paging } from "./spec.js";
import { summaryRows } from "./summary.js";

export const MAX_SUMMARY_PAGES = 10;
const MAX_ROWS = 10_000;

export interface SummaryCoverage {
  pagesRead: number;
  pagesAttempted: number;
  maxPages: number;
  rows: number;
  /** True only when a cursor says it ended or a numbered page was observed empty. */
  complete: boolean;
  stop:
    | "end"
    | "empty_page"
    | "page_limit"
    | "row_limit"
    | "missing_cursor"
    | "repeated_cursor"
    | "repeated_page"
    | "cut_page"
    | "not_a_list"
    | "page_error";
  failureClass?: CallResult["class"];
}

export async function collectSummaryPages(
  paging: Paging,
  args: Record<string, unknown>,
  maxPages: number,
  view: ResultView,
  read: (args: Record<string, unknown>) => Promise<CallResult>,
): Promise<CallResult> {
  const started = Date.now();
  const taken: unknown[] = [];
  const seenPages = new Set<string>();
  const seenCursors = new Set<string>();
  const first = args[paging.param];
  if (typeof first === "string" || typeof first === "number") seenCursors.add(String(first));
  let nextArgs = args;
  let pagesRead = 0;
  let pagesAttempted = 0;
  const coverage = (
    stop: SummaryCoverage["stop"],
    failureClass?: SummaryCoverage["failureClass"],
  ): SummaryCoverage => ({
    pagesRead,
    pagesAttempted,
    maxPages,
    rows: taken.length,
    complete: stop === "end" || stop === "empty_page",
    stop,
    ...(failureClass !== undefined ? { failureClass } : {}),
  });
  const finish = (stop: SummaryCoverage["stop"], failure?: CallResult): CallResult => {
    const summaryCoverage = coverage(stop, failure?.class);
    const ms = Date.now() - started;
    // Do not turn a failed first request into a successful empty summary.
    if (!pagesRead) {
      if (failure) return { ...failure, summaryCoverage, ms };
      return { ok: false, class: "input", reason: `no complete list page to summarize (${stop})`, summaryCoverage, ms };
    }
    const { rowsAt: _rowsAt, ...summary } = view.summary!;
    return {
      ok: true,
      class: "ok",
      ms,
      tier: 1,
      summaryCoverage,
      ...resultView(taken, { ...view, summary }, undefined, true),
    };
  };

  while (pagesAttempted < maxPages) {
    pagesAttempted++;
    const page = await read(nextArgs);
    if (!page.ok) return finish("page_error", page);
    // A cut page cannot be counted accurately. Do not mix it into already complete pages.
    if (page.truncated || page.truncation) return finish("cut_page");
    const rows = summaryRows(page.data, view.summary!);
    if (!rows) return finish("not_a_list");
    if (taken.length + rows.length > MAX_ROWS) return finish("row_limit");
    if (rows.length) {
      const signature = JSON.stringify(rows);
      if (seenPages.has(signature)) return finish("repeated_page");
      seenPages.add(signature);
      for (const row of rows) taken.push(row);
    }
    pagesRead++;
    if (page.hasMore === false) return finish("end");
    let next: string | number;
    if (paging.next) {
      if (page.nextPage === undefined || page.nextPage === "") return finish("missing_cursor");
      next = page.nextPage;
      if (seenCursors.has(String(next))) return finish("repeated_cursor");
      seenCursors.add(String(next));
    } else {
      if (!rows.length) return finish("empty_page");
      next = Number(nextArgs[paging.param]) + 1;
      if (!Number.isSafeInteger(next)) return finish("page_limit");
    }
    nextArgs = { ...nextArgs, [paging.param]: next };
  }
  return finish("page_limit");
}
