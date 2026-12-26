import { expect, test } from "bun:test";
import { budgetView, suggest } from "../ui/components/budget-overview";

const line = (account: string, budgeted_cents: number, activity_cents: number, rolled_over_cents = 0) => ({ account, budgeted_cents, activity_cents, rolled_over_cents });
test("limits are sorted by what needs attention, one month at a time", () => {
  const v = budgetView({ lines: [line("A", 10000, 10000), line("B", 10000, 15000, 9000), line("C", 10000, 8000), line("D", 10000, 1000), line("E", 0, 700)], unbudgeted: [{ account: "F", activity_cents: 900 }] }, 0.5);
  expect(v.over.map((l) => l.account)).toEqual(["B"]); // carried-over money does not hide it
  expect(v.warn.map((l) => l.account)).toEqual(["C"]);
  expect(v.ok.map((l) => l.account)).toEqual(["A", "D"]); // a bill paid in full is not a warning
  expect(v.none.map((l) => l.account)).toEqual(["F", "E"]); // a removed limit counts as none
  expect([v.limit, v.spent, v.rolled]).toEqual([40000, 34000, 9000]);
});
test("a finished month has no pace warnings", () => {
  expect(budgetView({ lines: [line("C", 10000, 9900)], unbudgeted: [] }, 1).warn).toEqual([]);
});
test("suggested limits round up", () => {
  expect([0, 9601, 20001, 215000].map(suggest)).toEqual([0, 10000, 21000, 215000]);
});
