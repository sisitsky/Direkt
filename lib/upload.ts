/**
 * Uploaded surplus data (CSV or JSON) → surplus entries → itemized deductions and the day plan.
 *
 * HQ's Upload page uses this to run the deduction engine, matching and routing on a whole file:
 * every row is one item, rows with the same location, ready time and safe-harbor choice become
 * one surplus entry, and each service date is planned with planDay (lib/plan.ts).
 *
 * Pure and synchronous, so it runs in the browser and in tests.
 */
import { CATEGORIES, type FoodCategory, type Receiver, type Restaurant, type SurplusEntry, type SurplusItem, type Vehicle } from "./types.ts";
import { applyEntityCap, cents, estimatedTaxSavings } from "./deduction.ts";
import { summarizeEntry, type TaxProfile } from "./surplus.ts";
import { entriesByDate, planDay, serviceDateOf, type DayPlan, type PlanAccount } from "./plan.ts";
import { buildAllRecords, type DonationHistory, type DonationRecord, type DonorProfile } from "./records.ts";

export interface MenuItem {
  sku: string;
  channel?: string;
  name: string;
  category: FoodCategory;
  unit: string;
  unitPrice: number;
  unitCost: number;
  lbsPerUnit: number;
}

export interface UploadProblem {
  /** 1-based line number in the file (the header is line 1); 0 for the whole file. */
  row: number;
  message: string;
}

export interface ParsedUpload {
  entries: SurplusEntry[];
  errors: UploadProblem[];
  warnings: UploadProblem[];
  /** Rows read, not counting the header or blank lines. */
  rowCount: number;
}

/** Column names the CSV accepts, first one is the canonical name used in the template. */
const COLUMNS: Record<string, string[]> = {
  location: ["location", "location_id", "location_name", "store", "restaurant", "site"],
  ready_at: ["ready_at", "ready", "ready_time", "pickup_time", "date", "datetime"],
  sku: ["sku", "item_code", "code"],
  item: ["item", "name", "item_name", "description", "product"],
  category: ["category", "food_category", "type"],
  quantity: ["quantity", "qty", "count", "units"],
  unit: ["unit", "uom"],
  pounds: ["pounds", "lbs", "weight_lbs", "weight"],
  unit_price: ["unit_price", "price", "fmv", "unit_fmv", "menu_price", "shelf_price"],
  unit_cost: ["unit_cost", "cost", "basis", "unit_basis", "plate_cost", "wholesale_cost"],
  safe_harbor: ["safe_harbor", "safeharbor", "use_safe_harbor"],
};

export const UPLOAD_TEMPLATE_CSV = [
  "location,ready_at,sku,item,category,quantity,unit,pounds,unit_price,unit_cost,safe_harbor",
  "Homey Kitchen,2026-12-05 21:00,HP-02,\"Chicken curry, full pan\",hot_prepared,3,full pan,36,140,38,no",
  "Homey Kitchen,2026-12-05 21:00,,Tomatoes,produce,2,case,50,38,21,no",
  "Safeway Inc #909,2026-12-07 10:00,,Sourdough loaves,bakery,24,loaf,36,7.5,,yes",
].join("\n");

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and newlines inside quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^﻿/, "");
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9#]+/g, " ").trim();

/** Finds a location by id, exact name, or a name that uniquely contains (or is contained by) the text. */
export function findLocation(text: string, locations: Restaurant[]): Restaurant | null {
  const t = text.trim();
  if (!t) return null;
  const byId = locations.find((l) => l.id === t);
  if (byId) return byId;
  const n = norm(t);
  const exact = locations.filter((l) => norm(l.name) === n);
  if (exact.length === 1) return exact[0];
  const loose = locations.filter((l) => norm(l.name).includes(n) || n.includes(norm(l.name)));
  return loose.length === 1 ? loose[0] : null;
}

/** Category key from a key, a label ("Hot prepared") or a loose name ("hot", "bread"). */
export function findCategory(text: string): FoodCategory | null {
  const n = norm(text).replace(/ /g, "_");
  if (!n) return null;
  if (n in CATEGORIES) return n as FoodCategory;
  for (const [key, info] of Object.entries(CATEGORIES)) if (norm(info.label).replace(/ /g, "_") === n) return key as FoodCategory;
  const aliases: Record<string, FoodCategory> = {
    hot: "hot_prepared", cold: "cold_prepared", prepared: "hot_prepared", meat: "protein", raw_protein: "protein",
    fish: "protein", seafood: "protein", milk: "dairy", cheese: "dairy", bread: "bakery", baked: "bakery",
    fruit: "produce", vegetables: "produce", veg: "produce", dry: "packaged", shelf_stable: "packaged", canned: "packaged",
  };
  return aliases[n] ?? null;
}

/**
 * A timestamp with an offset or Z is used as is. Without one ("2026-12-05 21:00",
 * "2026-12-05T21:00", "12/5/2026 9:00 pm") it's San Francisco local time.
 */
export function parseReadyAt(text: string): string | null {
  const t = text.trim();
  if (!t) return null;
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(t)) {
    const ms = Date.parse(t);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  let y: number, mo: number, d: number, rest: string;
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ]+(.*))?$/);
  if (m) [y, mo, d, rest] = [+m[1], +m[2], +m[3], m[4] ?? ""];
  else {
    m = t.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})(?:[T ]+(.*))?$/);
    if (!m) return null;
    [mo, d, y, rest] = [+m[1], +m[2], +m[3] < 100 ? 2000 + +m[3] : +m[3], m[4] ?? ""];
  }
  let h = 0, mi = 0;
  if (rest.trim()) {
    const tm = rest.trim().match(/^(\d{1,2})(?::(\d{2}))?(?::\d{2}(?:\.\d+)?)?\s*(am|pm)?$/i);
    if (!tm) return null;
    h = +tm[1];
    mi = tm[2] ? +tm[2] : 0;
    const ap = tm[3]?.toLowerCase();
    if (ap === "pm" && h < 12) h += 12;
    if (ap === "am" && h === 12) h = 0;
  }
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  return sfLocalToIso(y, mo, d, h, mi);
}

function sfLocalToIso(y: number, mo: number, d: number, h: number, mi: number): string {
  const wanted = Date.UTC(y, mo - 1, d, h, mi);
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  });
  const sfAsUtc = (ms: number) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
  };
  // Start from PST (UTC-8), then correct by whatever the real offset is at that instant.
  let guess = wanted + 8 * 3_600_000;
  for (let i = 0; i < 2; i++) guess += wanted - sfAsUtc(guess);
  return new Date(guess).toISOString();
}

const YES = new Set(["yes", "y", "true", "1", "x"]);
const NO = new Set(["no", "n", "false", "0", ""]);

function money(text: string): number | null {
  const t = text.replace(/[$,\s]/g, "");
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
}

/** Parses an uploaded CSV of surplus items into entries the deduction engine and planner take. */
export function parseSurplusCsv(text: string, ctx: { locations: Restaurant[]; menu: MenuItem[] }): ParsedUpload {
  const all = parseCsv(text);
  const errors: UploadProblem[] = [];
  const warnings: UploadProblem[] = [];
  const headerIdx = all.findIndex((r) => r.some((c) => c.trim()));
  if (headerIdx < 0) return { entries: [], errors: [{ row: 0, message: "The file is empty." }], warnings, rowCount: 0 };
  const header = all[headerIdx].map((h) => norm(h).replace(/ /g, "_"));
  const col: Record<string, number> = {};
  for (const [key, names] of Object.entries(COLUMNS)) {
    const i = header.findIndex((h) => names.includes(h));
    if (i >= 0) col[key] = i;
  }
  const missing = ["location", "ready_at", "quantity"].filter((k) => col[k] === undefined);
  if (col.item === undefined && col.sku === undefined) missing.push("item (or sku)");
  if (missing.length) {
    return { entries: [], errors: [{ row: headerIdx + 1, message: `Missing column${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}.` }], warnings, rowCount: 0 };
  }

  const groups = new Map<string, SurplusEntry>();
  let rowCount = 0;
  let itemSeq = 0;
  for (let r = headerIdx + 1; r < all.length; r++) {
    const cells = all[r];
    if (!cells.some((c) => c.trim())) continue;
    rowCount++;
    const line = r + 1;
    const get = (k: string) => (col[k] === undefined ? "" : (cells[col[k]] ?? "").trim());
    const fail = (message: string) => errors.push({ row: line, message });

    const location = findLocation(get("location"), ctx.locations);
    if (!location) {
      fail(get("location") ? `Unknown location "${get("location")}". Use a location id or a demo account's location name.` : "No location.");
      continue;
    }
    const readyAt = parseReadyAt(get("ready_at"));
    if (!readyAt) {
      fail(`Can't read the ready time "${get("ready_at")}". Use YYYY-MM-DD HH:MM (San Francisco time).`);
      continue;
    }
    const sku = get("sku");
    const menuItem = sku ? ctx.menu.find((m) => m.sku.toLowerCase() === sku.toLowerCase()) : undefined;
    if (sku && !menuItem) warnings.push({ row: line, message: `SKU ${sku} isn't on the demo menu; using the row's own values.` });

    const name = get("item") || menuItem?.name || "";
    if (!name) {
      fail("No item name.");
      continue;
    }
    const category = get("category") ? findCategory(get("category")) : menuItem?.category ?? null;
    if (!category) {
      fail(get("category") ? `Unknown category "${get("category")}". Use one of: ${Object.keys(CATEGORIES).join(", ")}.` : `No category for "${name}".`);
      continue;
    }
    const quantity = Number(get("quantity").replace(/,/g, ""));
    if (!Number.isFinite(quantity) || quantity <= 0) {
      fail(`Quantity "${get("quantity")}" must be a number above zero.`);
      continue;
    }
    const shText = get("safe_harbor").toLowerCase();
    if (!YES.has(shText) && !NO.has(shText)) {
      fail(`safe_harbor "${get("safe_harbor")}" should be yes or no.`);
      continue;
    }
    const safeHarbor = YES.has(shText);

    const price = money(get("unit_price"));
    const unitFmv = price ?? menuItem?.unitPrice ?? null;
    if (unitFmv == null || Number.isNaN(unitFmv) || unitFmv < 0) {
      fail(price === null ? `No unit price for "${name}".` : `Unit price "${get("unit_price")}" isn't a number.`);
      continue;
    }
    const cost = money(get("unit_cost"));
    if (Number.isNaN(cost) || (cost != null && cost < 0)) {
      fail(`Unit cost "${get("unit_cost")}" isn't a number.`);
      continue;
    }
    const unitBasis = cost ?? menuItem?.unitCost ?? null;
    if (unitBasis == null && !safeHarbor) {
      fail(`No unit cost for "${name}". Add one, or set safe_harbor to yes.`);
      continue;
    }
    const lbsText = get("pounds");
    let pounds = lbsText ? Number(lbsText.replace(/,/g, "")) : NaN;
    if (lbsText && (!Number.isFinite(pounds) || pounds < 0)) {
      fail(`Pounds "${lbsText}" isn't a number.`);
      continue;
    }
    if (!lbsText) {
      if (menuItem) pounds = Math.round(quantity * menuItem.lbsPerUnit * 10) / 10;
      else {
        fail(`No pounds for "${name}". Routing needs the weight.`);
        continue;
      }
    }

    const key = `${location.id}|${readyAt}|${safeHarbor}`;
    let entry = groups.get(key);
    if (!entry) {
      entry = { id: `up${groups.size + 1}`, locationId: location.id, readyAt, safeHarbor, items: [], createdAt: new Date(0).toISOString() };
      groups.set(key, entry);
    }
    const item: SurplusItem = {
      id: `${entry.id}-i${++itemSeq}`,
      sku: menuItem?.sku ?? (sku || null),
      name,
      category,
      quantity,
      unit: get("unit") || menuItem?.unit || "unit",
      pounds,
      unitFmv,
      unitBasis: unitBasis ?? 0,
    };
    entry.items.push(item);
  }
  if (!rowCount) errors.push({ row: 0, message: "The file has a header but no items." });
  return { entries: [...groups.values()], errors, warnings, rowCount };
}

/** JSON uploads: an array of surplus entries, or { entries: [...] } (the shape the client app saves). */
export function parseSurplusJson(text: string, ctx: { locations: Restaurant[] }): ParsedUpload {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    return { entries: [], errors: [{ row: 0, message: `Not valid JSON: ${(e as Error).message}` }], warnings: [], rowCount: 0 };
  }
  const list = Array.isArray(raw) ? raw : (raw as { entries?: unknown; entry?: unknown })?.entries ?? ((raw as { entry?: unknown })?.entry ? [(raw as { entry: unknown }).entry] : null);
  if (!Array.isArray(list)) return { entries: [], errors: [{ row: 0, message: "Expected an array of entries or { entries: [...] }." }], warnings: [], rowCount: 0 };
  const errors: UploadProblem[] = [];
  const entries: SurplusEntry[] = [];
  list.forEach((e: any, i) => {
    const row = i + 1;
    const loc = typeof e?.locationId === "string" ? findLocation(e.locationId, ctx.locations) : null;
    if (!loc) return errors.push({ row, message: `Entry ${row}: unknown location ${e?.locationId ?? "(none)"}.` });
    if (!Number.isFinite(Date.parse(e.readyAt))) return errors.push({ row, message: `Entry ${row}: readyAt isn't a timestamp.` });
    if (!Array.isArray(e.items) || !e.items.length) return errors.push({ row, message: `Entry ${row}: no items.` });
    const bad = e.items.find((it: any) => !(it?.category in CATEGORIES) || !(it.quantity > 0) || !(it.unitFmv >= 0) || !(it.pounds >= 0));
    if (bad) return errors.push({ row, message: `Entry ${row}: item "${bad?.name ?? "?"}" needs a known category, quantity, unitFmv and pounds.` });
    const id = typeof e.id === "string" && e.id ? e.id : `up${row}`;
    entries.push({
      id,
      locationId: loc.id,
      readyAt: new Date(e.readyAt).toISOString(),
      safeHarbor: Boolean(e.safeHarbor),
      createdAt: e.createdAt ?? new Date(0).toISOString(),
      items: e.items.map((it: any, j: number) => ({
        id: typeof it.id === "string" && it.id ? `${id}-${it.id}` : `${id}-i${j + 1}`,
        sku: it.sku ?? null, name: String(it.name ?? "Item"), category: it.category, quantity: it.quantity,
        unit: it.unit ?? "unit", pounds: it.pounds, unitFmv: it.unitFmv, unitBasis: it.unitBasis ?? 0,
      })),
    });
  });
  return { entries, errors, warnings: [], rowCount: list.length };
}

// ---------- analysis: itemized deductions + the day plan ----------

export interface UploadAccount {
  id: string;
  name: string;
  tax: TaxProfile;
  locationIds: string[];
  locations: Restaurant[];
}

export interface ItemizedLine {
  entryId: string;
  itemId: string;
  serviceDate: string;
  readyAt: string;
  accountId: string;
  locationId: string;
  locationName: string;
  name: string;
  sku: string | null;
  category: FoodCategory;
  quantity: number;
  unit: string;
  pounds: number;
  unitFmv: number;
  unitBasis: number;
  basisMethod: "actual" | "safe_harbor";
  unitDeduction: number;
  /** Deduction if donated. */
  deduction: number;
  /** What the plan actually earns for this item: 0 when held back or composted. */
  deductionKept: number;
  status: "donated" | "held_back" | "composted";
  /** Receiver name, or why it's composted / held back. */
  destination: string;
  note: string | null;
}

export interface UploadDay {
  serviceDate: string;
  plan: DayPlan | null;
  error: string | null;
}

export interface UploadAnalysis {
  lines: ItemizedLine[];
  days: UploadDay[];
  byAccount: { accountId: string; name: string; deduction: number; deductionKept: number; taxSavings: number; capRoomLeft: number; taxYear: number }[];
  totals: { items: number; pounds: number; deduction: number; deductionKept: number; deductionLost: number; heldBack: number };
}

/**
 * Runs the deduction engine on every item, then matching and routing for each service date.
 * The 15% cap counts the account's year-to-date deductions plus everything in the file.
 */
export function analyzeUpload(
  entries: SurplusEntry[],
  ctx: { accounts: UploadAccount[]; receivers: Receiver[]; fleet: Vehicle[]; routingTimeLimitMs?: number },
): UploadAnalysis {
  const accountOf = (locationId: string) => ctx.accounts.find((a) => a.locationIds.includes(locationId));
  const locations = ctx.accounts.flatMap((a) => a.locations);
  const locById = new Map(locations.map((l) => [l.id, l]));
  const planAccounts: PlanAccount[] = ctx.accounts.map((a) => ({ id: a.id, tax: a.tax, locationIds: a.locationIds }));

  const days: UploadDay[] = entriesByDate(entries)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([serviceDate, list]) => {
      try {
        return { serviceDate, plan: planDay({ entries: list, accounts: planAccounts, locations, receivers: ctx.receivers, fleet: ctx.fleet, routing: ctx.routingTimeLimitMs ? { timeLimitMs: ctx.routingTimeLimitMs } : undefined }), error: null };
      } catch (e) {
        return { serviceDate, plan: null, error: (e as Error).message };
      }
    });
  const matchByBatch = new Map(days.flatMap((d) => d.plan?.matches.map((m) => [m.batch.id, m] as const) ?? []));

  const lines: ItemizedLine[] = [];
  for (const e of [...entries].sort((a, b) => a.readyAt.localeCompare(b.readyAt))) {
    const account = accountOf(e.locationId);
    const loc = locById.get(e.locationId);
    if (!account || !loc) continue;
    const s = summarizeEntry(e.items, { safeHarbor: e.safeHarbor, location: loc, tax: account.tax });
    for (const item of e.items) {
      const l = s.lines.find((x) => x.itemId === item.id)!;
      const batchId = `${e.id}-${item.category}${l.heldBack ? "-held" : ""}`;
      const m = matchByBatch.get(batchId);
      let status: ItemizedLine["status"];
      let destination: string;
      let note: string | null = null;
      if (l.heldBack) {
        status = "held_back";
        destination = "Compost (held back)";
        note = l.heldBackReason;
      } else if (m?.destination.kind === "receiver") {
        status = "donated";
        destination = m.destination.receiverName;
      } else if (m?.destination.kind === "compost") {
        status = "composted";
        destination = "Compost";
        note = m.destination.reason;
      } else {
        status = "composted";
        destination = "Not planned";
        note = days.find((d) => d.serviceDate === serviceDateOf(e))?.error ?? "No plan for this batch.";
      }
      lines.push({
        entryId: e.id, itemId: item.id, serviceDate: serviceDateOf(e), readyAt: e.readyAt, accountId: account.id,
        locationId: loc.id, locationName: loc.name, name: item.name, sku: item.sku, category: item.category,
        quantity: item.quantity, unit: item.unit, pounds: item.pounds, unitFmv: l.unitFmv, unitBasis: l.unitBasis,
        basisMethod: l.basisMethod, unitDeduction: l.unitDeduction, deduction: l.deduction,
        deductionKept: status === "donated" ? l.deduction : 0, status, destination, note,
      });
    }
  }

  const round = (n: number) => Math.round(n * 100) / 100;
  const sum = (ls: ItemizedLine[], f: (l: ItemizedLine) => number) => round(ls.reduce((t, l) => t + f(l), 0));
  const byAccount = ctx.accounts
    .map((a) => {
      const mine = lines.filter((l) => l.accountId === a.id);
      if (!mine.length) return null;
      const kept = sum(mine, (l) => l.deductionKept);
      const cap = applyEntityCap(a.tax.ytdDeductions + kept, a.tax.taxableIncome, { year: a.tax.taxYear, entityType: a.tax.entityType, carryforwards: a.tax.carryforwards });
      return { accountId: a.id, name: a.name, deduction: sum(mine, (l) => (l.status === "held_back" ? 0 : l.deduction)), deductionKept: kept, taxSavings: estimatedTaxSavings(kept, a.tax.marginalRate), capRoomLeft: cents(Math.max(0, cap.limit - cap.allowed)), taxYear: a.tax.taxYear };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return {
    lines,
    days,
    byAccount,
    totals: {
      items: lines.length,
      pounds: Math.round(lines.reduce((t, l) => t + l.pounds, 0) * 10) / 10,
      deduction: sum(lines, (l) => (l.status === "held_back" ? 0 : l.deduction)),
      deductionKept: sum(lines, (l) => l.deductionKept),
      deductionLost: sum(lines.filter((l) => l.status === "composted"), (l) => l.deduction),
      heldBack: lines.filter((l) => l.status === "held_back").length,
    },
  };
}

const csvCell = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The itemized result as CSV, one row per item. */
export function itemizedCsv(lines: ItemizedLine[]): string {
  const head = ["service_date", "ready_at", "location", "item", "sku", "category", "quantity", "unit", "pounds", "unit_fmv", "unit_basis", "basis_method", "unit_deduction", "deduction_if_donated", "deduction_kept", "status", "destination", "note"];
  const rows = lines.map((l) => [l.serviceDate, l.readyAt, l.locationName, l.name, l.sku, CATEGORIES[l.category].label, l.quantity, l.unit, l.pounds, l.unitFmv, l.unitBasis, l.basisMethod, l.unitDeduction, l.deduction, l.deductionKept, l.status, l.destination, l.note]);
  return [head, ...rows].map((r) => r.map(csvCell).join(",")).join("\n") + "\n";
}

// ---------- SB 1383 monthly reports ----------
// The Records page's SB 1383 CSV (lib/records.ts sb1383Csv) has one row per month, location and
// food recovery organization, with pounds and collections but no items or prices. Uploading one
// traces each row back to the donation records behind it and itemizes their deductions.

export interface ReportAccount {
  id: string;
  name: string;
  tax: TaxProfile;
  donor: DonorProfile;
  locations: Pick<Restaurant, "id" | "name" | "address">[];
  history: DonationHistory;
}

export interface Sb1383Check {
  row: number;
  month: string;
  location: string;
  receiver: string;
  reportedPounds: number;
  reportedCollections: number;
  recordPounds: number;
  recordCollections: number;
  deduction: number;
  /** Pounds within 0.1 lb and the same number of collections. */
  matches: boolean;
}

export interface Sb1383Upload {
  checks: Sb1383Check[];
  lines: ItemizedLine[];
  errors: UploadProblem[];
  byAccount: UploadAnalysis["byAccount"];
  totals: UploadAnalysis["totals"] & { donations: number; months: string[] };
}

/** True when a CSV's header is the SB 1383 report's. */
export function isSb1383Csv(text: string): boolean {
  const head = (parseCsv(text.slice(0, 2000)).find((r) => r.some((c) => c.trim())) ?? []).map((h) => norm(h).replace(/ /g, "_"));
  return head.includes("month") && head.includes("food_recovery_organization") && head.includes("pounds_recovered");
}

export function parseSb1383Csv(text: string, ctx: { accounts: ReportAccount[] }): Sb1383Upload {
  const all = parseCsv(text);
  const errors: UploadProblem[] = [];
  const headerIdx = all.findIndex((r) => r.some((c) => c.trim()));
  const header = (all[headerIdx] ?? []).map((h) => norm(h).replace(/ /g, "_"));
  const ix = (k: string) => header.indexOf(k);
  const [cMonth, cLoc, cOrg, cLbs, cCol] = ["month", "location", "food_recovery_organization", "pounds_recovered", "collections"].map(ix);

  // Records for every account, built once.
  const recs = ctx.accounts.map((a) => ({ a, records: buildAllRecords(a.history, { donor: a.donor, locations: a.locations }) }));
  const checks: Sb1383Check[] = [];
  const lines: ItemizedLine[] = [];
  const used = new Set<string>();

  for (let r = headerIdx + 1; r < all.length; r++) {
    const cells = all[r];
    if (!cells.some((c) => c.trim())) continue;
    const row = r + 1;
    const get = (i: number) => (i < 0 ? "" : (cells[i] ?? "").trim());
    const month = get(cMonth);
    if (!/^\d{4}-\d{2}$/.test(month)) {
      errors.push({ row, message: `Month "${month}" should be YYYY-MM.` });
      continue;
    }
    const locText = get(cLoc);
    const found = recs.map((x) => ({ ...x, loc: findLocation(locText, x.a.locations as Restaurant[]) })).find((x) => x.loc);
    const hit = found?.loc ? { ...found, loc: found.loc } : null;
    if (!hit) {
      errors.push({ row, message: `Unknown location "${locText}". It isn't in a demo account.` });
      continue;
    }
    const org = norm(get(cOrg));
    const mine: DonationRecord[] = hit.records.filter(
      (d) => d.date.startsWith(month) && d.donor.location.id === hit.loc.id && norm(d.receiver.name) === org,
    );
    if (!mine.length) {
      errors.push({ row, message: `No donation records for ${hit.loc.name} → ${get(cOrg)} in ${month}.` });
      continue;
    }
    const reportedPounds = Number(get(cLbs).replace(/,/g, ""));
    const reportedCollections = Number(get(cCol));
    const recordPounds = Math.round(mine.reduce((s, d) => s + d.totals.pounds, 0) * 10) / 10;
    const deduction = cents(mine.reduce((s, d) => s + d.totals.deduction, 0));
    checks.push({
      row, month, location: hit.loc.name, receiver: mine[0].receiver.name, reportedPounds, reportedCollections, recordPounds,
      recordCollections: mine.length, deduction, matches: Math.abs(recordPounds - reportedPounds) <= 0.1 && reportedCollections === mine.length,
    });
    for (const d of mine) {
      if (used.has(d.id)) continue;
      used.add(d.id);
      for (const [j, l] of d.lines.entries()) {
        lines.push({
          entryId: d.id, itemId: `${d.id}-${j}`, serviceDate: d.date, readyAt: d.pickedUpAt, accountId: hit.a.id,
          locationId: hit.loc.id, locationName: hit.loc.name, name: l.name, sku: l.sku, category: l.category,
          quantity: l.quantity, unit: l.unit, pounds: l.pounds, unitFmv: l.unitFmv, unitBasis: l.unitBasis, basisMethod: l.basisMethod,
          unitDeduction: l.unitDeduction, deduction: l.deduction, deductionKept: l.deduction, status: "donated",
          destination: d.receiver.name, note: d.id,
        });
      }
    }
  }
  if (!checks.length && !errors.length) errors.push({ row: 0, message: "The report has a header but no rows." });
  lines.sort((a, b) => a.readyAt.localeCompare(b.readyAt) || a.locationName.localeCompare(b.locationName));

  const round = (n: number) => Math.round(n * 100) / 100;
  const byAccount = ctx.accounts
    .map((a) => {
      const kept = round(lines.filter((l) => l.accountId === a.id).reduce((s, l) => s + l.deduction, 0));
      if (!lines.some((l) => l.accountId === a.id)) return null;
      const cap = applyEntityCap(kept, a.tax.taxableIncome, { year: a.tax.taxYear, entityType: a.tax.entityType, carryforwards: a.tax.carryforwards });
      return { accountId: a.id, name: a.name, deduction: kept, deductionKept: kept, taxSavings: estimatedTaxSavings(kept, a.tax.marginalRate), capRoomLeft: cents(Math.max(0, cap.limit - cap.allowed)), taxYear: a.tax.taxYear };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const total = round(lines.reduce((s, l) => s + l.deduction, 0));
  return {
    checks,
    lines,
    errors,
    byAccount,
    totals: {
      items: lines.length, pounds: Math.round(lines.reduce((s, l) => s + l.pounds, 0) * 10) / 10, deduction: total, deductionKept: total,
      deductionLost: 0, heldBack: 0, donations: used.size, months: [...new Set(checks.map((c) => c.month))].sort(),
    },
  };
}
