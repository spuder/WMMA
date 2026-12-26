/** Saved dashboard layouts and reports must survive widgets and tabs changing between versions. */
import { expect, test } from "bun:test";
import { readLayout } from "../ui/pages/Dashboard";
import { parseReports } from "../ui/pages/Reports";

test("a saved layout keeps its order and gains new widgets at the end", () => {
  const l = readLayout(JSON.stringify([{ id: "worth", on: true, span: 12 }, { id: "gone", on: true, span: 4 }, { id: "pace", on: false, span: 99 }]));
  expect(l.slice(0, 2)).toEqual([{ id: "worth", on: true, span: 12 }, { id: "pace", on: false, span: 7 }]);
  expect(new Set(l.map((s) => s.id)).size).toBe(readLayout(null).length);
});
test("an unreadable layout falls back to the default", () => {
  expect(readLayout("{nope")).toEqual(readLayout(null));
  expect(readLayout('{"a":1}')).toEqual(readLayout(null));
});
test("saved reports skip entries that can't be shown", () => {
  const ok = JSON.stringify({ name: "Taxes", tab: "pnl", prefs: { "reports.range": "ytd" } });
  expect(parseReports({ "ui.report.a": ok, "ui.report.b": "{", "ui.report.c": '{"name":"x","tab":"gone"}', "ui.other": ok })).toEqual([{ id: "a", name: "Taxes", tab: "pnl", prefs: { "reports.range": "ytd" } }]);
});
