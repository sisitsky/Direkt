// Upload a file of surplus items (or an SB 1383 report) and run the deduction engine, matching and routing on it.
// Shared by HQ's Deduction engine page and the client's Log surplus page (copied from apps/_common by
// `npm run build:apps`; edit it there). Everything runs in the browser (src/lib/direkt-web.js, bundled from
// lib/), so the file isn't uploaded anywhere.
import { useEffect, useMemo, useRef, useState } from "react";
import DispatchMap from "@/components/dispatch/DispatchMapClient";
import { CATEGORIES, DEDUCTION_DISCLAIMER, UPLOAD_TEMPLATE_CSV, analyzeUpload, isSb1383Csv, itemizedCsv, parseSb1383Csv, parseSurplusCsv, parseSurplusJson } from "@/lib/direkt-web";
import { downloadText, staticJson, usd } from "@/lib/api";

const lb = (n) => `${Number(n ?? 0).toLocaleString("en-US", { maximumFractionDigits: 1 })} lb`;
const monthName = (ym) => new Date(`${ym}-15T12:00:00Z`).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
const shortDate = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const longDate = (ymd) =>
  new Date(`${ymd}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
const readyTime = (iso) =>
  new Date(iso).toLocaleString("en-US", { timeZone: "America/Los_Angeles", weekday: "short", hour: "numeric", minute: "2-digit" });
const STATUS = {
  donated: { label: "Donated", cls: "st-donated" },
  composted: { label: "Compost", cls: "st-compost" },
  held_back: { label: "Held back", cls: "st-held" },
};

/**
 * `embedded`: no page title (the client's Log surplus page puts it above its form).
 * `onLog(entries)`: when given, a file of surplus items gets a "Log these donations" button that hands
 * the parsed entries to the page to save; it resolves to a message to show.
 */
export default function DeductionUpload({ embedded = false, onLog } = {}) {
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [file, setFile] = useState(null); // { name, text }
  const [filter, setFilter] = useState("all");
  const [place, setPlace] = useState("all");
  const [dragging, setDragging] = useState(false);
  const [logState, setLogState] = useState(null); // null | "saving" | { text } | { error }
  const input = useRef(null);

  useEffect(() => {
    // Demo accounts, menu, receivers and fleet, plus each account's donation history (for SB 1383 reports).
    (async () => {
      const donor = await staticJson("/data/donor.json");
      const [histories, samples] = await Promise.all([
        Promise.all(donor.accounts.map((a) => staticJson(a.history))),
        staticJson("/data/samples/index.json").then((x) => x.samples).catch(() => []),
      ]);
      setData({ ...donor, histories, samples });
    })().catch((e) => setLoadError(e.message));
  }, []);

  const ctx = useMemo(() => {
    if (!data) return null;
    return {
      accounts: data.accounts.map((a) => ({ id: a.id, name: a.name, tax: a.tax, locationIds: a.locationIds, locations: a.locations })),
      locations: data.accounts.flatMap((a) => a.locations),
      menu: data.menu,
      receivers: data.receivers,
      fleet: data.fleet,
      // Keeps a multi-day file to a second or two in the browser; the pickup plan page solves longer.
      routingTimeLimitMs: 400,
      reportAccounts: data.accounts.map((a, i) => ({ id: a.id, name: a.name, tax: a.tax, donor: a.donor, locations: a.locations, history: data.histories[i] })),
    };
  }, [data]);

  const result = useMemo(() => {
    if (!file || !ctx) return null;
    if (isSb1383Csv(file.text)) {
      const report = parseSb1383Csv(file.text, { accounts: ctx.reportAccounts });
      return { kind: "sb1383", parsed: { errors: report.errors, warnings: [] }, analysis: report, error: null };
    }
    const isJson = /\.json$/i.test(file.name) || /^\s*[[{]/.test(file.text);
    const parsed = isJson ? parseSurplusJson(file.text, ctx) : parseSurplusCsv(file.text, ctx);
    let analysis = null;
    let error = null;
    if (parsed.entries.length) {
      try {
        analysis = analyzeUpload(parsed.entries, ctx);
      } catch (e) {
        error = e.message;
      }
    }
    return { kind: "items", parsed, analysis, error };
  }, [file, ctx]);

  const openSample = async (smp, thenLog = false) => {
    const res = await fetch(smp.path);
    if (!res.ok) return setLoadError(`${smp.path}: HTTP ${res.status}`);
    const text = await res.text();
    setFilter("all");
    setPlace("all");
    setLogState(null);
    setFile({ name: smp.file, text });
    if (thenLog && onLog && ctx) {
      const parsed = parseSurplusCsv(text, ctx);
      setLogState("saving");
      try {
        setLogState({ text: await onLog(parsed.entries) });
      } catch (e) {
        setLogState({ error: e.message });
      }
    }
  };

  const read = async (f) => {
    if (!f) return;
    setFilter("all");
    setPlace("all");
    setLogState(null);
    setFile({ name: f.name, text: await f.text() });
  };

  if (loadError) return <p className="error">Couldn&rsquo;t load the demo data: {loadError}</p>;

  const a = result?.analysis;
  const report = result?.kind === "sb1383";
  // Upcoming surplus is grouped by service day; an SB 1383 report (months of history) by month.
  const groupOf = (l) => (report ? l.serviceDate.slice(0, 7) : l.serviceDate);
  const places = a ? [...new Set(a.lines.map((l) => l.locationName))].sort() : [];
  const lines = a ? a.lines.filter((l) => (filter === "all" || l.status === filter) && (place === "all" || l.locationName === place)) : [];
  const days = a ? [...new Set(lines.map(groupOf))] : [];

  return (
    <div className="upload">
      {embedded ? (
        <h2 className="upload-title">Upload a file</h2>
      ) : (
        <>
          <h1>Deduction engine</h1>
          <p className="lede">
            Upload a file of surplus items. Direkt works out the enhanced deduction for every item, matches each batch to a receiver or
            compost, and plans the pickup routes for each day.
          </p>
        </>
      )}

      <section
        className={`card dropzone${dragging ? " is-over" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => { e.preventDefault(); setDragging(false); read(e.dataTransfer.files?.[0]); }}
      >
        <p className="drop-title">{file ? <>Loaded <strong>{file.name}</strong>{report ? " (SB 1383 report)" : ""}</> : "Drop a CSV or JSON file here"}</p>
        <div className="row drop-actions">
          <button className="btn btn-primary" onClick={() => input.current?.click()} disabled={!ctx}>Choose file</button>
          <button className="btn btn-outline" onClick={() => downloadText("direkt-upload-template.csv", UPLOAD_TEMPLATE_CSV + "\n")}>Download template</button>
          {file && <button className="btn btn-outline" onClick={() => { setFile(null); setLogState(null); if (input.current) input.current.value = ""; }}>Clear</button>}
        </div>
        {data?.samples?.length > 0 && (
          <div className="samples">
            <p className="samples-title">Demo files</p>
            <ul>
              {data.samples.map((smp) => (
                <li key={smp.file} className={file?.name === smp.file ? "is-current" : undefined}>
                  <span>
                    <strong>{smp.label}</strong>
                    <span className="small muted block">{smp.description} {smp.rows} rows.</span>
                  </span>
                  <span className="row sample-actions">
                    <button className="btn btn-outline" onClick={() => openSample(smp)} disabled={!ctx}>Open</button>
                    {onLog && smp.kind === "surplus" && (
                      <button className="btn btn-primary" onClick={() => openSample(smp, true)} disabled={!ctx || logState === "saving"}>Open and log</button>
                    )}
                    <a className="small" href={smp.path} download={smp.file}>Download</a>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <input ref={input} type="file" accept=".csv,.json,text/csv,application/json" hidden onChange={(e) => read(e.target.files?.[0])} />
        <details className="small">
          <summary>File format</summary>
          <p>
            One row per item. Required columns: <code>location</code> (a location id or name from a demo account), <code>ready_at</code>{" "}
            (<code>YYYY-MM-DD HH:MM</code>, San Francisco time), <code>item</code> or <code>sku</code>, and <code>quantity</code>.
            Also used: <code>category</code> ({Object.keys(CATEGORIES).join(", ")}), <code>unit</code>, <code>pounds</code>,{" "}
            <code>unit_price</code> (menu or shelf price, the fair market value), <code>unit_cost</code> (plate or wholesale cost, the basis)
            and <code>safe_harbor</code> (yes or no). A SKU from the demo menu fills in anything the row leaves out.
          </p>
          <p>Rows with the same location, ready time and safe-harbor choice become one donation. JSON files of surplus entries, as the client app saves them, work too.</p>
          <p>
            An <strong>SB 1383 report</strong> (the monthly CSV from the client app&rsquo;s Records page) works too: each row is traced back
            to the donation records behind it, checked against them, and itemized with each item&rsquo;s deduction.
          </p>
          <p>The file is read in this browser and not uploaded anywhere.</p>
        </details>
      </section>

      {result && (result.parsed.errors.length > 0 || result.parsed.warnings.length > 0 || result.error) && (
        <section className="card problems" aria-label="Problems in the file">
          {result.error && <p className="error">Couldn&rsquo;t run the plan: {result.error}</p>}
          {result.parsed.errors.length > 0 && (
            <>
              <p className="error"><strong>{result.parsed.errors.length} row{result.parsed.errors.length > 1 ? "s" : ""} skipped</strong></p>
              <ul>{result.parsed.errors.map((e, i) => <li key={i}>{e.row ? `Line ${e.row}: ` : ""}{e.message}</li>)}</ul>
            </>
          )}
          {result.parsed.warnings.length > 0 && (
            <ul className="muted">{result.parsed.warnings.map((e, i) => <li key={i}>Line {e.row}: {e.message}</li>)}</ul>
          )}
        </section>
      )}

      {a && (
        <>
          {report && (
            <p className="banner">
              SB 1383 report: {a.checks.length} rows for {a.totals.months.map(monthName).join(", ")}, traced back to {a.totals.donations} donation records
              and their {a.totals.items} items. {a.checks.every((c) => c.matches) ? "Every row matches the records." : `${a.checks.filter((c) => !c.matches).length} rows don't match the records; see below.`}
            </p>
          )}
          {!report && <div className="grid">
            <div className="card stat"><span>Deduction kept</span><strong>{usd(a.totals.deductionKept, 2)}</strong><span>of {usd(a.totals.deduction, 2)} if everything were donated</span></div>
            <div className="card stat"><span>Items</span><strong>{a.totals.items}</strong><span>{lb(a.totals.pounds)} across {a.days.length} day{a.days.length === 1 ? "" : "s"}</span></div>
            <div className="card stat"><span>Given up to compost</span><strong>{usd(a.totals.deductionLost, 2)}</strong><span>{a.totals.heldBack} item{a.totals.heldBack === 1 ? "" : "s"} held back for food safety</span></div>
          </div>}
          {!report && onLog && (
            <div className="card row log-row">
              <span>
                <strong>{result.parsed.entries.length} donation{result.parsed.entries.length === 1 ? "" : "s"}</strong> in this file
                {result.parsed.errors.length ? ` (${result.parsed.errors.length} row${result.parsed.errors.length > 1 ? "s" : ""} skipped)` : ""}.
                <span className="small muted block">Logging saves them like the form below, so they show up on the pickup plan and in records.</span>
              </span>
              <span className="spacer" />
              <button
                className="btn btn-primary"
                disabled={logState === "saving" || (logState && logState.text)}
                onClick={async () => {
                  setLogState("saving");
                  try {
                    setLogState({ text: await onLog(result.parsed.entries) });
                  } catch (e) {
                    setLogState({ error: e.message });
                  }
                }}
              >
                {logState === "saving" ? "Logging…" : logState?.text ? "Logged" : "Log these donations"}
              </button>
            </div>
          )}
          {logState?.text && <p className="logged" role="status">{logState.text}</p>}
          {logState?.error && <p className="error">Couldn&rsquo;t log them: {logState.error}</p>}
          {report && <div className="grid">
            <div className="card stat"><span>Deduction on these donations</span><strong>{usd(a.totals.deduction, 2)}</strong><span>enhanced deduction, item by item</span></div>
            <div className="card stat"><span>Food recovered</span><strong>{lb(a.totals.pounds)}</strong><span>{a.totals.donations} collections, {a.totals.items} items</span></div>
            <div className="card stat"><span>Report vs. records</span><strong>{a.checks.filter((c) => c.matches).length} / {a.checks.length}</strong><span>rows where pounds and collections match</span></div>
          </div>}

          {report && (
            <details className="card recon" open={a.checks.some((c) => !c.matches)}>
              <summary><strong>Report rows</strong> <span className="muted small">month, location and organization, with the deduction behind each</span></summary>
              <div className="table-wrap">
                <table>
                  <thead><tr><th>Month</th><th>Location</th><th>Organization</th><th className="num">Pounds (report)</th><th className="num">Pounds (records)</th><th className="num">Collections</th><th className="num">Deduction</th><th>Check</th></tr></thead>
                  <tbody>
                    {a.checks.map((c) => (
                      <tr key={c.row} className={c.matches ? undefined : "held"}>
                        <td>{c.month}</td><th>{c.location}</th><td>{c.receiver}</td>
                        <td className="num">{lb(c.reportedPounds)}</td><td className="num">{lb(c.recordPounds)}</td>
                        <td className="num">{c.reportedCollections === c.recordCollections ? c.recordCollections : `${c.reportedCollections} vs ${c.recordCollections}`}</td>
                        <td className="num">{usd(c.deduction, 2)}</td>
                        <td>{c.matches ? <span className="status st-donated">Matches</span> : <span className="status st-held">Differs</span>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}

          {a.byAccount.length > 0 && (
            <div className="card table-wrap">
              <table>
                <thead><tr><th>Account</th><th className="num">Deduction kept</th><th className="num">Est. tax savings</th><th className="num">Room left under the 15% limit{report ? " (these donations only)" : ""}</th></tr></thead>
                <tbody>
                  {a.byAccount.map((b) => (
                    <tr key={b.accountId}>
                      <th>{b.name}<span className="small muted block">Tax year {b.taxYear}{report ? "" : ", after year-to-date deductions"}</span></th>
                      <td className="num">{usd(b.deductionKept, 2)}</td>
                      <td className="num">{usd(b.taxSavings, 2)}</td>
                      <td className="num">{usd(b.capRoomLeft, 2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="row list-head">
            <h2>Itemized list</h2>
            <span className="spacer" />
            {places.length > 1 && (
              <label className="row small">
                Location
                <select value={place} onChange={(e) => setPlace(e.target.value)}>
                  <option value="all">All locations</option>
                  {places.map((p) => <option key={p} value={p}>{p}</option>)}
                </select>
              </label>
            )}
            {!report && <label className="row small">
              Show
              <select value={filter} onChange={(e) => setFilter(e.target.value)}>
                <option value="all">All items</option>
                <option value="donated">Donated</option>
                <option value="composted">Compost</option>
                <option value="held_back">Held back</option>
              </select>
            </label>}
            <button className="btn btn-outline" onClick={() => downloadText("direkt-itemized-deductions.csv", itemizedCsv(a.lines))}>Download CSV</button>
          </div>

          {days.length === 0 && <p className="muted">No items match this filter.</p>}
          {days.map((date) => {
            const day = report ? null : a.days.find((d) => d.serviceDate === date);
            const mine = lines.filter((l) => groupOf(l) === date);
            const plan = day?.plan;
            return (
              <section key={date} className="day">
                <h3>{report ? monthName(date) : longDate(date)}{report && <span className="muted small"> · {new Set(mine.map((l) => l.entryId)).size} donations</span>}</h3>
                {day?.error && <p className="error">Couldn&rsquo;t plan this day: {day.error}</p>}
                {plan && (
                  <p className="small muted">
                    {plan.totals.donated} of {plan.totals.batches} batches donated · {lb(plan.totals.poundsDonated)} ·{" "}
                    {plan.plan.totals.vehiclesUsed} vehicle{plan.plan.totals.vehiclesUsed === 1 ? "" : "s"}, {plan.plan.totals.miles.toFixed(1)} route miles, {usd(plan.plan.totals.costUsd)} route cost
                    {plan.carrierBookings.length > 0 ? ` · ${plan.carrierBookings.length} carrier booking${plan.carrierBookings.length > 1 ? "s" : ""}` : ""}
                  </p>
                )}
                <div className="card table-wrap">
                  <table className="itemized">
                    <thead>
                      <tr>
                        <th>Item</th>
                        <th className="num">Qty</th>
                        <th className="num">Pounds</th>
                        <th className="num">FMV / unit</th>
                        <th className="num">Basis / unit</th>
                        <th className="num">Deduction / unit</th>
                        <th className="num">Deduction</th>
                        <th>Goes to</th>
                      </tr>
                    </thead>
                    <tbody>
                      {mine.map((l) => {
                        const st = STATUS[l.status];
                        return (
                          <tr key={l.itemId} className={l.status !== "donated" ? "held" : undefined}>
                            <th>
                              <span className="dot" style={{ background: CATEGORIES[l.category].dot }} aria-hidden="true" />
                              {l.name}
                              <span className="small muted block">{l.locationName} · {report ? `${shortDate(l.serviceDate)} · ${l.note}` : `ready ${readyTime(l.readyAt)}`} · {CATEGORIES[l.category].label}</span>
                            </th>
                            <td className="num">{l.quantity} <span className="small muted">{l.unit}</span></td>
                            <td className="num">{lb(l.pounds)}</td>
                            <td className="num">{usd(l.unitFmv, 2)}</td>
                            <td className="num">{usd(l.unitBasis, 2)}{l.basisMethod === "safe_harbor" && <span className="small muted block">safe harbor</span>}</td>
                            <td className="num">{usd(l.unitDeduction, 2)}</td>
                            <td className="num">
                              {l.status === "donated" ? (
                                <strong>{usd(l.deductionKept, 2)}</strong>
                              ) : (
                                <><strong>{usd(0, 2)}</strong>{l.status === "composted" && <span className="small muted block">{usd(l.deduction, 2)} if donated</span>}</>
                              )}
                            </td>
                            <td>
                              <span className={`status ${st.cls}`}>{st.label}</span>
                              <span className="small block">{l.status === "donated" ? l.destination : l.note}</span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr>
                        <th>{report ? "Month total" : "Day total"}</th>
                        <td />
                        <td className="num">{lb(mine.reduce((s, l) => s + l.pounds, 0))}</td>
                        <td /><td /><td />
                        <td className="num"><strong>{usd(mine.reduce((s, l) => s + l.deductionKept, 0), 2)}</strong></td>
                        <td />
                      </tr>
                    </tfoot>
                  </table>
                </div>
                {!report && plan && plan.view.routes.length > 0 && (
                  <details className="day-map">
                    <summary>Pickup routes on the map</summary>
                    <div className="map-frame"><DispatchMap view={plan.view} height={420} /></div>
                  </details>
                )}
              </section>
            );
          })}
          <p className="small muted">{DEDUCTION_DISCLAIMER}</p>
        </>
      )}
    </div>
  );
}
