// Demo upload files for the Log surplus page (client) and the Deduction engine (HQ).
// `npm run build:apps` writes them to apps/*/public/data/samples/ with an index.json the upload reads.
// Deterministic: same input, same files. Locations are real DataSF businesses in the demo accounts;
// quantities are synthetic.

import { buildAllRecords, sb1383Csv, sb1383Monthly, type DonationHistory, type DonorProfile } from "../lib/records.ts";
import type { Restaurant } from "../lib/types.ts";

interface MenuItem { sku: string; channel: string; name: string; category: string; unit: string; unitPrice: number; unitCost: number; lbsPerUnit: number }

export interface Sample {
  file: string;
  label: string;
  description: string;
  kind: "surplus" | "sb1383";
  rows: number;
  csv: string;
}

const HEAD = "location,ready_at,sku,item,category,quantity,unit,pounds,unit_price,unit_cost,safe_harbor";
const cell = (v: unknown) => {
  const s = String(v ?? "");
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Small seeded generator so the files don't change between builds. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function buildSamples(ctx: {
  menu: MenuItem[];
  restaurantLocations: Restaurant[];
  groceryLocations: Restaurant[];
  history: DonationHistory;
  donor: DonorProfile;
  historyLocations: Pick<Restaurant, "id" | "name" | "address">[];
}): Sample[] {
  const bySku = new Map(ctx.menu.map((m) => [m.sku, m]));
  const loc = (list: Restaurant[], name: string) => {
    const l = list.find((x) => x.name === name);
    if (!l) throw new Error(`demo-samples: no location "${name}"`);
    return l.name;
  };
  const row = (location: string, readyAt: string, sku: string, qty: number, safeHarbor = false) => {
    const m = bySku.get(sku);
    if (!m) throw new Error(`demo-samples: no SKU ${sku}`);
    const pounds = Math.round(qty * m.lbsPerUnit * 10) / 10;
    // The row spells everything out (no reliance on SKU lookup), so the file reads on its own.
    return [location, readyAt, m.sku, m.name, m.category, qty, m.unit, pounds, m.unitPrice, safeHarbor ? "" : m.unitCost, safeHarbor ? "yes" : "no"].map(cell).join(",");
  };
  const R = (n: string) => loc(ctx.restaurantLocations, n);
  const G = (n: string) => loc(ctx.groceryLocations, n);

  // 1. Tonight's close across the restaurant group. Shows the interesting cases: a location on a
  //    health-inspection hold (prepared food held back), a croissant batch too small to be worth a
  //    trip, and enough volume that routing uses several vehicles.
  const tonight = "2026-12-05 21:00";
  const tonightRows = [
    row(R("Homey Kitchen"), tonight, "HP-02", 3), row(R("Homey Kitchen"), tonight, "HP-05", 2), row(R("Homey Kitchen"), tonight, "CP-02", 18),
    row(R("Homey Kitchen"), tonight, "PD-02", 2), row(R("Homey Kitchen"), tonight, "BK-02", 2),
    row(R("Domo"), tonight, "HP-03", 2), row(R("Domo"), tonight, "CP-03", 4), row(R("Domo"), tonight, "PR-02", 15),
    row(R("Jules"), tonight, "HP-01", 4), row(R("Jules"), tonight, "HP-04", 3), row(R("Jules"), tonight, "BK-01", 20), row(R("Jules"), tonight, "DA-01", 3),
    row(R("Palette Tea House"), tonight, "CP-01", 10), row(R("Palette Tea House"), tonight, "PK-02", 4), row(R("Palette Tea House"), tonight, "PD-01", 2),
    row(R("Taku"), tonight, "HP-02", 2), row(R("Taku"), tonight, "PD-03", 1),
    row(R("New Delhi Restaurant"), tonight, "HP-04", 3), row(R("New Delhi Restaurant"), tonight, "PD-02", 2), row(R("New Delhi Restaurant"), tonight, "PK-01", 2),
  ];

  // 2. Monday morning pull at the grocery account, mostly safe harbor (grocers rarely track unit cost).
  const pull = "2026-12-07 10:00";
  const groceryRows = [
    row(G("Safeway Inc #909"), pull, "GR-PD-02", 4, true), row(G("Safeway Inc #909"), pull, "GR-BK-01", 30, true), row(G("Safeway Inc #909"), pull, "GR-DA-01", 3, true),
    row(G("Safeway Inc #909"), pull, "GR-HP-01", 12, true), row(G("Safeway Inc #909"), pull, "GR-FZ-01", 2, true),
    row(G("Safeway Inc #785"), pull, "GR-PD-03", 3, true), row(G("Safeway Inc #785"), pull, "GR-PK-01", 4, true), row(G("Safeway Inc #785"), pull, "GR-CP-01", 15, true),
    row(G("Berti Produce San Francisco"), pull, "GR-PD-01", 6), row(G("Berti Produce San Francisco"), pull, "GR-PD-02", 8),
    row(G("Restaurant Depot"), pull, "GR-PR-01", 2), row(G("Restaurant Depot"), pull, "GR-PK-02", 3), row(G("Restaurant Depot"), pull, "GR-FZ-02", 2),
  ];

  // 3. A full week, Monday to Friday: restaurants at close, grocers in the morning.
  const rand = rng(1383);
  const days = ["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"];
  const restaurants = ["Homey Kitchen", "Amphawa Thai Noodle House", "Inca Blu", "Domo", "Jules", "Palette Tea House", "Pho Tan Hoa Inc"];
  const restSkus = ctx.menu.filter((m) => m.channel === "restaurant" && m.sku !== "BK-02").map((m) => m.sku);
  const grocers = ["Safeway Inc #909", "Safeway Inc #785", "Arguello Super Deli & Cafe"];
  const grocSkus = ctx.menu.filter((m) => m.channel === "grocery").map((m) => m.sku);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const qtyFor = (sku: string) => {
    const m = bySku.get(sku)!;
    const base = m.lbsPerUnit >= 20 ? 2 : m.lbsPerUnit >= 5 ? 3 : m.lbsPerUnit >= 1 ? 12 : 20;
    return Math.max(1, Math.round(base * (0.6 + rand() * 0.9)));
  };
  const weekRows: string[] = [];
  for (const d of days) {
    for (const name of restaurants) {
      if (rand() < 0.35) continue; // not every location has surplus every night
      const skus = new Set<string>();
      const n = 2 + Math.floor(rand() * 3);
      while (skus.size < n) skus.add(pick(restSkus));
      for (const s of skus) weekRows.push(row(R(name), `${d} 21:00`, s, qtyFor(s)));
    }
    for (const name of grocers) {
      if (rand() < 0.4) continue;
      const skus = new Set<string>();
      const n = 2 + Math.floor(rand() * 3);
      while (skus.size < n) skus.add(pick(grocSkus));
      for (const s of skus) weekRows.push(row(G(name), `${d} 10:00`, s, qtyFor(s), true));
    }
  }

  // 4. The SB 1383 report for the restaurant group, from its donation history (same as the Records page export).
  const report = sb1383Csv(sb1383Monthly(buildAllRecords(ctx.history, { donor: ctx.donor, locations: ctx.historyLocations })));

  const surplus = (file: string, label: string, description: string, rows: string[]): Sample => ({
    file, label, description, kind: "surplus", rows: rows.length, csv: [HEAD, ...rows].join("\n") + "\n",
  });
  return [
    surplus("tonight-bay-table.csv", "Tonight's close, Bay Table Group",
      "Saturday close at six restaurants. New Delhi is on a health-inspection hold, so its lasagna is held back; Homey Kitchen's two croissants aren't worth a trip.", tonightRows),
    surplus("monday-grocery-pull.csv", "Monday morning pull, Bay Grocers",
      "Four stores and wholesalers, mostly on the 25% safe harbor because grocers rarely track unit cost.", groceryRows),
    surplus("demo-week.csv", "A full week, both accounts",
      "Monday to Friday: restaurants at close, grocers in the morning. Log it to fill the pickup plan, records and receiving screens.", weekRows),
    { file: "bay-table-sb1383-2026.csv", label: "SB 1383 report, Sept–Nov", description: "The restaurant group's monthly report, traced back to every donation and item behind it.",
      kind: "sb1383", rows: report.trim().split("\n").length - 1, csv: report },
  ];
}
