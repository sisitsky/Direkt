import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { analyzeUpload, findCategory, itemizedCsv, parseCsv, parseReadyAt, parseSurplusCsv, parseSurplusJson, UPLOAD_TEMPLATE_CSV, type UploadAccount } from "./upload.ts";

const json = (p: string) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), "utf8"));
const demo = json("data/demo-restaurants.json").restaurants;
const accounts: UploadAccount[] = ["data/group.json", "data/grocery-group.json"].map((f) => {
  const g = json(f);
  return {
    id: f, name: g.name, locationIds: g.locationIds,
    locations: g.locationIds.map((id: string) => demo.find((r: any) => r.id === id)),
    tax: { entityType: g.entityType, taxYear: g.taxYear, taxableIncome: g.taxableIncome, marginalRate: g.marginalRate, ytdDeductions: g.ytdDeductions, carryforwards: g.carryforwards },
  };
});
const locations = accounts.flatMap((a) => a.locations);
const menu = json("data/menu.json").items;
const receivers = json("data/receivers.json").receivers;
const fleet = json("data/fleet.json").vehicles;

test("parseCsv handles quotes, doubled quotes and CRLF", () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\n1,2,3\r\n'), [["a", "b, c", 'say "hi"'], ["1", "2", "3"]]);
});

test("parseReadyAt reads SF local time, including daylight saving", () => {
  assert.equal(parseReadyAt("2026-12-05 21:00"), "2026-12-06T05:00:00.000Z"); // PST
  assert.equal(parseReadyAt("2026-07-04 9:30 pm"), "2026-07-05T04:30:00.000Z"); // PDT
  assert.equal(parseReadyAt("12/7/2026 10:00 am"), "2026-12-07T18:00:00.000Z");
  assert.equal(parseReadyAt("2026-12-06T05:00:00Z"), "2026-12-06T05:00:00.000Z");
  assert.equal(parseReadyAt("tomorrow"), null);
});

test("findCategory takes keys, labels and loose names", () => {
  assert.equal(findCategory("hot_prepared"), "hot_prepared");
  assert.equal(findCategory("Raw protein"), "protein");
  assert.equal(findCategory("bread"), "bakery");
  assert.equal(findCategory("gizmos"), null);
});

test("the template parses into one entry per location, time and safe-harbor choice", () => {
  const p = parseSurplusCsv(UPLOAD_TEMPLATE_CSV, { locations, menu });
  assert.deepEqual(p.errors, []);
  assert.equal(p.rowCount, 3);
  assert.equal(p.entries.length, 2);
  assert.equal(p.entries[0].items.length, 2);
  assert.equal(p.entries[1].safeHarbor, true);
});

test("a SKU fills in what the row leaves out; bad rows are reported by line", () => {
  const csv = [
    "location,ready_at,sku,item,quantity",
    "Homey Kitchen,2026-12-05 21:00,HP-02,,3",
    "Nowhere Cafe,2026-12-05 21:00,HP-02,,1",
    "Homey Kitchen,2026-12-05 21:00,,Mystery,1",
  ].join("\n");
  const p = parseSurplusCsv(csv, { locations, menu });
  const item = p.entries[0].items[0];
  assert.equal(item.name, "Chicken curry, full pan");
  assert.equal(item.unitFmv, 140);
  assert.equal(item.unitBasis, 38);
  assert.ok(item.pounds > 0);
  assert.deepEqual(p.errors.map((e) => e.row), [3, 4]);
  assert.match(p.errors[0].message, /Unknown location/);
});

test("missing required columns is one file-level error", () => {
  const p = parseSurplusCsv("item,qty\nBread,2", { locations, menu });
  assert.equal(p.entries.length, 0);
  assert.match(p.errors[0].message, /location, ready_at/);
});

test("analyzeUpload itemizes deductions and plans each day", () => {
  const p = parseSurplusCsv(UPLOAD_TEMPLATE_CSV, { locations, menu });
  const a = analyzeUpload(p.entries, { accounts, receivers, fleet });
  assert.equal(a.lines.length, 3);
  assert.equal(a.days.length, 2);
  assert.ok(a.days.every((d) => d.plan && !d.error));
  // Curry: min(38 + (140-38)/2, 2*38) = 76 per pan → 228. Tomatoes: min(21 + 8.5, 42) = 29.5 → 59.
  assert.equal(a.lines[0].deduction, 228);
  assert.equal(a.lines[1].deduction, 59);
  // Safe harbor: half the shelf price.
  assert.equal(a.lines[2].basisMethod, "safe_harbor");
  assert.equal(a.lines[2].deduction, 24 * 3.75);
  assert.equal(a.totals.deductionKept, a.lines.reduce((s, l) => s + l.deductionKept, 0));
  for (const l of a.lines) assert.equal(l.deductionKept, l.status === "donated" ? l.deduction : 0);
  assert.equal(a.byAccount.length, 2);
  const csv = itemizedCsv(a.lines);
  assert.equal(csv.trim().split("\n").length, 4);
  assert.match(csv, /"Chicken curry, full pan"/);
});

test("prepared food from a blocked location is held back with no deduction kept", () => {
  const csv = "location,ready_at,item,category,quantity,pounds,unit_price,unit_cost\nNew Delhi Restaurant,2026-12-05 21:00,Dal,hot_prepared,2,20,40,10\n";
  const a = analyzeUpload(parseSurplusCsv(csv, { locations, menu }).entries, { accounts, receivers, fleet });
  assert.equal(a.lines[0].status, "held_back");
  assert.equal(a.lines[0].deductionKept, 0);
  assert.equal(a.totals.heldBack, 1);
});

test("parseSurplusJson takes the client app's entry shape", () => {
  const entry = json("data/scenario-tonight.json").entry;
  const p = parseSurplusJson(JSON.stringify({ entries: [entry] }), { locations });
  assert.deepEqual(p.errors, []);
  const a = analyzeUpload(p.entries, { accounts, receivers, fleet });
  assert.equal(a.lines.length, entry.items.length);
  assert.ok(a.totals.deductionKept > 0);
});

test("an SB 1383 report is traced back to its donation records and itemized", async () => {
  const { buildAllRecords, sb1383Csv, sb1383Monthly } = await import("./records.ts");
  const g = json("data/group.json");
  const history = json("data/history.json");
  const locs = g.locationIds.map((id: string) => demo.find((r: any) => r.id === id));
  const donor = { legalName: g.name, ein: null, entityType: g.entityType, taxYear: g.taxYear, taxableIncome: g.taxableIncome, marginalRate: g.marginalRate, carryforwards: g.carryforwards, channel: "restaurant" as const };
  const records = buildAllRecords(history, { donor, locations: locs });
  const report = sb1383Csv(sb1383Monthly(records));
  const { isSb1383Csv, parseSb1383Csv } = await import("./upload.ts");
  assert.ok(isSb1383Csv(report));
  assert.ok(!isSb1383Csv(UPLOAD_TEMPLATE_CSV));
  const r = parseSb1383Csv(report, { accounts: [{ id: "bay-table", name: g.name, tax: accounts[0].tax, donor, locations: locs, history }] });
  assert.deepEqual(r.errors, []);
  assert.ok(r.checks.every((c) => c.matches));
  assert.equal(r.totals.donations, records.length);
  const total = Math.round(records.reduce((s, d) => s + d.totals.deduction, 0) * 100) / 100;
  assert.equal(r.totals.deductionKept, total);
});

test("the demo upload files parse cleanly and plan every day", async () => {
  const { buildSamples } = await import("../scripts/demo-samples.ts");
  const g = json("data/group.json");
  const donor = { legalName: g.name, ein: null, entityType: g.entityType, taxYear: g.taxYear, taxableIncome: g.taxableIncome, marginalRate: g.marginalRate, carryforwards: g.carryforwards, channel: "restaurant" as const };
  const samples = buildSamples({
    menu, restaurantLocations: accounts[0].locations, groceryLocations: accounts[1].locations,
    history: json("data/history.json"), donor, historyLocations: accounts[0].locations,
  });
  assert.equal(samples.length, 4);
  for (const s of samples.filter((x) => x.kind === "surplus")) {
    const p = parseSurplusCsv(s.csv, { locations, menu });
    assert.deepEqual(p.errors, [], s.file);
    const a = analyzeUpload(p.entries, { accounts, receivers, fleet, routingTimeLimitMs: 200 });
    assert.ok(a.days.every((d) => !d.error), s.file);
    assert.ok(a.totals.deductionKept > 0, s.file);
  }
  const tonight = analyzeUpload(parseSurplusCsv(samples[0].csv, { locations, menu }).entries, { accounts, receivers, fleet, routingTimeLimitMs: 200 });
  assert.ok(tonight.lines.some((l) => l.status === "held_back"));
  assert.ok(tonight.lines.some((l) => l.status === "composted"));
});
