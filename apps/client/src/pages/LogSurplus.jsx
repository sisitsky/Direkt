import { useEffect, useMemo, useState } from "react";
import { CATEGORIES, DEDUCTION_DISCLAIMER, preparedFoodHold, serviceDateOf, summarizeEntry } from "@/lib/direkt-web";
import { StorageNote, accountOf, lb, money, saveEntry, useDonorData, useEntries } from "@/lib/donor";
import DeductionUpload from "@/components/DeductionUpload";

const newId = () => Math.random().toString(36).slice(2, 10);
const round1 = (n) => Math.round(n * 10) / 10;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** Today at 9:00 pm for restaurants (surplus at close), 10:00 am for grocers (the morning pull). */
function defaultReadyAt(channel) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${channel === "grocery" ? "10:00" : "21:00"}`;
}
const formatReady = (v) => (v ? new Date(v).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" }) : "Not set");

export default function LogSurplus() {
  const { data, error } = useDonorData();
  const { entries, mode } = useEntries();
  const [locationId, setLocationId] = useState(null);
  const [readyAt, setReadyAt] = useState("");
  const [safeHarbor, setSafeHarbor] = useState(false);
  const [rows, setRows] = useState([]);
  const [pickSku, setPickSku] = useState("");
  const [pickQty, setPickQty] = useState("1");
  const [msg, setMsg] = useState(null);
  const [problem, setProblem] = useState(null);
  const [saving, setSaving] = useState(false);

  const location = data && (data.accounts.flatMap((a) => a.locations).find((l) => l.id === locationId) ?? data.accounts[0].locations[0]);
  const account = data && location ? accountOf(data, location.id) : null;
  const menu = useMemo(() => (data && account ? data.menu.filter((m) => m.channel === account.channel) : []), [data, account]);

  useEffect(() => {
    if (!account) return;
    setReadyAt(defaultReadyAt(account.channel));
    setPickSku(menu[0]?.sku ?? "");
  }, [account?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // What this account already logged counts toward its year-to-date total and the 15% limit.
  const loggedYtd = useMemo(() => {
    if (!account) return 0;
    return entries.reduce((s, e) => {
      const loc = account.locations.find((l) => l.id === e.locationId);
      return loc ? s + summarizeEntry(e.items, { safeHarbor: e.safeHarbor, location: loc, tax: { ...account.tax, ytdDeductions: 0 } }).totalDeduction : s;
    }, 0);
  }, [entries, account]);

  const summary = useMemo(
    () => (account && location ? summarizeEntry(rows, { safeHarbor, location, tax: { ...account.tax, ytdDeductions: account.tax.ytdDeductions + loggedYtd } }) : null),
    [rows, safeHarbor, location, account, loggedYtd],
  );

  if (error) return <main className="page"><p className="error">Couldn&rsquo;t load the demo data: {error}</p></main>;
  if (!data || !account) return <main className="page"><p className="muted">Loading…</p></main>;

  const hold = preparedFoodHold(location);
  const lineFor = (id) => summary?.lines.find((l) => l.itemId === id);

  const changeLocation = (id) => {
    if (accountOf(data, id)?.id !== account.id) setRows([]); // a different account has a different menu or shelf
    setLocationId(id);
    setMsg(null);
  };
  const update = (id, patch) =>
    setRows((rs) => rs.map((r) => {
      if (r.id !== id) return r;
      const next = { ...r, ...patch };
      if (patch.quantity !== undefined && !next.poundsEdited) next.pounds = round1(next.quantity * next.lbsPerUnit);
      return next;
    }));
  const add = (e) => {
    e.preventDefault();
    const m = menu.find((x) => x.sku === pickSku);
    const qty = num(pickQty);
    if (!m) return;
    if (qty <= 0) return setProblem("Enter a quantity above zero.");
    setProblem(null);
    setMsg(null);
    const existing = rows.find((r) => r.sku === m.sku);
    if (existing) return update(existing.id, { quantity: existing.quantity + qty });
    setRows((rs) => [...rs, {
      id: newId(), sku: m.sku, name: m.name, category: m.category, unit: m.unit, quantity: qty,
      pounds: round1(qty * m.lbsPerUnit), lbsPerUnit: m.lbsPerUnit, poundsEdited: false, unitFmv: m.unitPrice, unitBasis: m.unitCost,
    }]);
    setPickQty("1");
  };
  const log = async () => {
    if (!rows.length) return setProblem("Add at least one item before logging.");
    if (!readyAt) return setProblem("Set the time the food will be ready for pickup.");
    setSaving(true);
    const entry = {
      id: newId(),
      locationId: location.id,
      readyAt: new Date(readyAt).toISOString(),
      safeHarbor,
      items: rows.map(({ lbsPerUnit: _l, poundsEdited: _p, ...item }) => item),
      createdAt: new Date().toISOString(),
    };
    await saveEntry(entry);
    setSaving(false);
    setProblem(null);
    setMsg({
      text: `Logged ${lb(summary.totalPounds - summary.heldBackPounds)} from ${location.name}, ready ${formatReady(readyAt)}. Deduction ${money(summary.totalDeduction)}.`,
      date: serviceDateOf(entry),
    });
    setRows([]);
  };

  const categories = Object.keys(CATEGORIES).filter((c) => menu.some((m) => m.category === c));

  // Entries from an uploaded file get fresh ids (the parser numbers them up1, up2… per file).
  const logUploaded = async (list) => {
    const now = new Date().toISOString();
    const dates = new Set();
    let pounds = 0;
    for (const e of list) {
      const id = newId();
      await saveEntry({ ...e, id, createdAt: now, items: e.items.map((it) => ({ ...it, id: newId() })) });
      dates.add(serviceDateOf(e));
      pounds += e.items.reduce((t, it) => t + it.pounds, 0);
    }
    const first = [...dates].sort()[0];
    return (
      <>
        Logged {list.length} donation{list.length === 1 ? "" : "s"}, {lb(pounds)}. <a href={`#/plan?date=${first}`}>See the pickup plan</a>
      </>
    );
  };

  return (
    <main className="page donor">
      <section className="donor-upload">
        <DeductionUpload embedded onLog={logUploaded} />
      </section>
      <div className="donor-main">
        <h1>Log surplus</h1>
        <p className="lede">Log what&rsquo;s left after close or the morning pull. Direkt works out the deduction for each item and finds it a home.</p>
        <StorageNote mode={mode} />

        <section className="card form-grid">
          <label className="field">
            <span className="field-label">Location</span>
            <select value={location.id} onChange={(e) => changeLocation(e.target.value)}>
              {data.accounts.map((a) => (
                <optgroup key={a.id} label={a.name}>
                  {a.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </optgroup>
              ))}
            </select>
            <span className="small muted">{location.address}{location.neighborhood ? `, ${location.neighborhood}` : ""}</span>
          </label>
          <label className="field">
            <span className="field-label">Ready for pickup</span>
            <input type="datetime-local" value={readyAt} onChange={(e) => setReadyAt(e.target.value)} />
          </label>
          <label className="check">
            <input type="checkbox" checked={safeHarbor} onChange={(e) => setSafeHarbor(e.target.checked)} />
            <span>
              Use the 25% safe harbor for cost
              <span className="small muted block">For businesses that don&rsquo;t track inventory cost. The deduction becomes half the {account.channel === "grocery" ? "shelf" : "menu"} price.</span>
            </span>
          </label>
        </section>

        {hold && <p className="banner warn">{hold} Produce, bakery and packaged food can still go out.</p>}

        <form className="card row add-row" onSubmit={add} aria-label="Add an item">
          <label className="field grow">
            <span className="field-label">{account.channel === "grocery" ? "Product" : "Menu item"}</span>
            <select value={pickSku} onChange={(e) => setPickSku(e.target.value)}>
              {categories.map((c) => (
                <optgroup key={c} label={CATEGORIES[c].label}>
                  {menu.filter((m) => m.category === c).map((m) => <option key={m.sku} value={m.sku}>{m.name} ({money(m.unitPrice)} / {m.unit})</option>)}
                </optgroup>
              ))}
            </select>
          </label>
          <label className="field qty">
            <span className="field-label">Quantity</span>
            <input inputMode="decimal" value={pickQty} onChange={(e) => setPickQty(e.target.value)} />
          </label>
          <button className="btn btn-primary" type="submit">Add</button>
        </form>
        {problem && <p className="error">{problem}</p>}

        {rows.length === 0 ? (
          <p className="muted empty-note">Nothing added yet. Pick an item above and add it, then adjust quantities and pounds here.</p>
        ) : (
          <div className="card table-wrap">
            <table>
              <thead><tr><th>Item</th><th className="num">Qty</th><th className="num">Pounds</th><th className="num">Deduction</th><th><span className="sr-only">Remove</span></th></tr></thead>
              <tbody>
                {rows.map((r) => {
                  const l = lineFor(r.id);
                  return (
                    <tr key={r.id} className={l?.heldBack ? "held" : undefined}>
                      <th>
                        <span className="dot" style={{ background: CATEGORIES[r.category].dot }} aria-hidden="true" />
                        {r.name}
                        <span className="small muted block">{CATEGORIES[r.category].label}, {r.unit}{l?.heldBack ? " · held back" : ""}</span>
                      </th>
                      <td className="num"><input className="cell" inputMode="decimal" aria-label={`Quantity of ${r.name}`} value={r.quantity} onChange={(e) => update(r.id, { quantity: num(e.target.value) })} /></td>
                      <td className="num"><input className="cell" inputMode="decimal" aria-label={`Pounds of ${r.name}`} value={r.pounds} onChange={(e) => update(r.id, { pounds: num(e.target.value), poundsEdited: true })} /></td>
                      <td className="num"><strong>{l?.heldBack ? money(0) : money(l?.deduction ?? 0)}</strong></td>
                      <td><button className="btn-x" onClick={() => setRows((rs) => rs.filter((x) => x.id !== r.id))} aria-label={`Remove ${r.name}`}>×</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <aside className="ticket" aria-label="Donation ticket">
        <p className="ticket-title">Donation ticket</p>
        <p className="ticket-sub"><strong>{location.name}</strong><br />Ready {formatReady(readyAt)}</p>
        <ul className="ticket-lines">
          {rows.length === 0 && <li className="muted">Items you add show up here.</li>}
          {rows.map((r) => {
            const l = lineFor(r.id);
            return (
              <li key={r.id} className={l?.heldBack ? "held" : undefined}>
                <span><span className="dot" style={{ background: CATEGORIES[r.category].dot }} aria-hidden="true" />{r.quantity} × {r.name}</span>
                <strong>{l?.heldBack ? "Held back" : money(l?.deduction ?? 0)}</strong>
              </li>
            );
          })}
        </ul>
        <div className="ticket-total">
          <span>Deduction today</span>
          <strong>{money(summary?.totalDeduction ?? 0)}</strong>
        </div>
        <dl className="facts">
          <div><dt>Food going out</dt><dd>{lb((summary?.totalPounds ?? 0) - (summary?.heldBackPounds ?? 0))}</dd></div>
          <div><dt>Est. tax savings</dt><dd>{money(summary?.taxSavings ?? 0)}</dd></div>
          <div><dt>Room left under the 15% limit</dt><dd>{money(summary?.capRoomLeft ?? 0)}</dd></div>
        </dl>
        <p className="small muted">{account.name}, tax year {account.tax.taxYear}. {account.marginalRateNote}</p>
        <button className="btn btn-primary wide" onClick={log} disabled={!rows.length || saving}>{saving ? "Logging…" : "Log surplus"}</button>
        {msg && (
          <p className="logged" role="status">
            {msg.text} <a href={`#/plan?date=${msg.date}`}>See the pickup plan</a>
          </p>
        )}
        <p className="small muted">{DEDUCTION_DISCLAIMER}</p>
      </aside>
    </main>
  );
}
