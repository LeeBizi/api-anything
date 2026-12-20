/** A bounded, data-only summary of extracted rows. Paths do not run regexes or code. */
import { z } from "zod";
import { type PathStep, parsePath } from "./extract.js";

const MAX_PATH = 256;
const MAX_DEPTH = 16;
const MAX_TRACKED_GROUPS = 1000;
const MAX_GROUP_KEY = 128;
export const MAX_SUMMARY_GROUPS = 25;

const scalarPath = (path: string) => {
  const steps = parsePath(path);
  return !!steps && steps.length <= MAX_DEPTH && !steps.some((step) => "all" in step);
};
const pathSchema = z.string().min(1).max(MAX_PATH).refine(scalarPath, "must be a single path without wildcards");
export const SummarySchema = z
  .strictObject({
    rowsAt: pathSchema.optional().describe("path to the array; omit for a top-level array"),
    groupBy: pathSchema.optional().describe("group rows by one scalar field"),
    measure: pathSchema.optional().describe("finite numeric field for sum, mean, minimum and maximum"),
    orderBy: z
      .enum(["count", "sum"])
      .optional()
      .describe("rank groups highest first, by count (default) or by measured sum"),
    top: z.number().int().min(1).max(MAX_SUMMARY_GROUPS).optional().describe("groups to return, default 10"),
  })
  .refine(
    (v) => (v.top === undefined && v.orderBy === undefined) || v.groupBy !== undefined,
    "top and orderBy need groupBy",
  )
  .refine((v) => v.orderBy !== "sum" || v.measure !== undefined, "orderBy sum needs measure");
export type SummaryView = z.infer<typeof SummarySchema>;

type Key = string | number | boolean | null;
type Stats = { count: number; n: number; sum: number; min: number; max: number };
const stats = (): Stats => ({ count: 0, n: 0, sum: 0, min: Infinity, max: -Infinity });

function add(acc: Stats, n: unknown) {
  acc.count++;
  if (typeof n !== "number" || !Number.isFinite(n)) return;
  acc.n++;
  acc.sum += n;
  acc.min = Math.min(acc.min, n);
  acc.max = Math.max(acc.max, n);
}

const knownNumber = (n: number) => (Number.isFinite(n) ? n : null);
const totalOf = (s: Stats) => (s.n ? knownNumber(s.sum) : null);
function rankBySum(a: Stats, b: Stats): number {
  const x = totalOf(a);
  const y = totalOf(b);
  if (x === null) return y === null ? 0 : 1;
  if (y === null) return -1;
  return y > x ? 1 : y < x ? -1 : 0;
}
const show = (s: Stats, measure: boolean) => ({
  count: s.count,
  ...(measure && {
    numericCount: s.n,
    sum: totalOf(s),
    average: s.n ? knownNumber(s.sum / s.n) : null,
    min: knownNumber(s.min),
    max: knownNumber(s.max),
  }),
});

function read(start: unknown, path: PathStep[]): unknown {
  let value = start;
  for (const step of path) {
    if (value === null || typeof value !== "object" || "all" in step) return undefined;
    const key = "key" in step ? step.key : String(step.index);
    if (!Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function isKey(k: unknown): k is Key {
  return (
    k === null ||
    typeof k === "boolean" ||
    (typeof k === "number" && Number.isFinite(k)) ||
    (typeof k === "string" && k.length <= MAX_GROUP_KEY)
  );
}

export function summaryRows(value: unknown, spec: SummaryView): unknown[] | undefined {
  const rows = spec.rowsAt ? read(value, parsePath(spec.rowsAt)!) : value;
  return Array.isArray(rows) ? rows : undefined;
}

export function summarize(value: unknown, spec: SummaryView): unknown {
  const rows = summaryRows(value, spec);
  if (!rows) return { kind: "summary", rows: null, reason: "the selected value is not a list" };
  const measure = spec.measure ? parsePath(spec.measure)! : undefined;
  const by = spec.groupBy ? parsePath(spec.groupBy)! : undefined;
  const total = stats();
  const grouped = new Map<Key, Stats>();
  let missingGroupRows = 0;
  let untrackedGroupRows = 0;
  for (const row of rows) {
    const n = measure ? read(row, measure) : undefined;
    add(total, n);
    if (!by) continue;
    const key = read(row, by);
    if (!isKey(key)) {
      missingGroupRows++;
      continue;
    }
    let g = grouped.get(key);
    if (!g) {
      if (grouped.size === MAX_TRACKED_GROUPS) {
        untrackedGroupRows++;
        continue;
      }
      g = stats();
      grouped.set(key, g);
    }
    add(g, n);
  }
  const base = { kind: "summary", rows: rows.length, totals: show(total, !!measure) };
  if (!by) return base;
  // Stable sort preserves first occurrence for equal scores. Above the cardinality bound this is
  // a ranking of tracked groups only; the excluded observations are counted separately.
  const groups = [...grouped]
    .sort((a, b) => (spec.orderBy === "sum" ? rankBySum(a[1], b[1]) : b[1].count - a[1].count))
    .slice(0, spec.top ?? 10)
    .map(([key, g]) => ({ key, ...show(g, !!measure) }));
  return {
    ...base,
    groups,
    missingGroupRows,
    untrackedGroupRows,
    otherRows: rows.length - missingGroupRows - groups.reduce((n, g) => n + g.count, 0),
  };
}
