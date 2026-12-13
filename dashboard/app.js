// Token Radar dashboard (radar-2). Static, no framework, no network: it reads
// the data this entry's program wrote to ../data.js and nothing else.
//
// THE MODEL (radar-2) — the same formula the program in main.ts runs, kept
// here so the page can recompute every row and prove the board matches:
//   implied = TVL x multiple x growth x maturity x scale
//   multiple = median market-cap / TVL of the live tokens already trading
//     in the protocol's category (tokens deduplicated by ticker; a token's
//     TVL is the sum of every slug carrying it). A category needs at least
//     3 live tokens; otherwise the global median is used and the row says so.
//     Multiples are clamped to [0.03, 1.0].
//   growth = 1 + 0.25 x sign(change_7d) x ln(1 + min(|change_7d|, 500) / 100)
//     — log-compressed, so one noisy week (+4448% exists in the snapshot)
//     cannot dominate, and a missing 7-day change scores 1, not 0%.
//   maturity = 0.7 + 0.3 x exp(-((age - 540) / 540)^2) — an inverted-U over
//     tracked age; about 540 days scores highest, very new and very old
//     both discount. Unknown age scores 0.85 and is flagged.
//   scale = 0.9 + 0.1 x min(chains, 10) / 10 — at most a +10% multi-chain bonus.
//   interval = [TVL x p25 x growth x maturity x scale,
//               TVL x p75 x growth x maturity x scale]
// Every row also carries its factor breakdown, so any number can be re-done
// by hand from the snapshot fields printed beside it.

"use strict";
const D = window.RADAR;
const ROWS = D.rows;
const CAL = D.calibration;
const MULT_FLOOR = 0.03, MULT_CAP = 1.0, GROWTH_W = 0.25, GROWTH_CAP = 500;
const PEAK = 540, MAT_FLOOR = 0.7, UNKNOWN_MAT = 0.85, MIN_CAT_N = 3;

function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function bench(cat) {
  if (!cat) return null;
  const b = CAL.by_category.find((x) => x.category === cat);
  return b && b.n >= MIN_CAT_N ? b : null;
}
function growthMult(c) {
  if (c == null) return 1;
  return 1 + GROWTH_W * Math.sign(c) * Math.log1p(Math.min(Math.abs(c), GROWTH_CAP) / 100);
}
function maturityMult(age) {
  if (age == null) return UNKNOWN_MAT;
  const z = (age - PEAK) / PEAK;
  return MAT_FLOOR + (1 - MAT_FLOOR) * Math.exp(-z * z);
}
function scaleMult(chains) { return 0.9 + 0.1 * (Math.min(chains.length, 10) / 10); }
/** Recompute a row's implied value from the snapshot fields, exactly as main.ts does. */
function impliedOf(r) {
  const b = bench(r.category);
  const m = clamp(b ? b.median : CAL.global.median, MULT_FLOOR, MULT_CAP);
  return Math.max(1, Math.round(r.tvl_usd * m * growthMult(r.change_7d) * maturityMult(r.age_days) * scaleMult(r.chains)));
}
const mismatches = ROWS.filter((r) => impliedOf(r) !== r.implied_value_usd).length;

function fmtUsd(v) {
  if (v >= 1e9) return "$" + (v / 1e9).toFixed(2) + "B";
  if (v >= 1e6) return "$" + (v / 1e6).toFixed(1) + "M";
  if (v >= 1e3) return "$" + (v / 1e3).toFixed(1) + "K";
  return "$" + v.toLocaleString("en-US");
}
function fmtPct(c) {
  if (c == null) return "—";
  return (c > 0 ? "+" : "") + c.toFixed(2) + "%";
}
function fmtAge(a) {
  if (a == null) return "unknown";
  if (a < 365) return a + "d";
  return (a / 365).toFixed(1) + "y";
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function $(id) { return document.getElementById(id); }

// ---------- header, stats, filters ----------
$("meta").innerHTML =
  "Snapshot " + esc(D.as_of) + " · DefiLlama protocols endpoint<br>" +
  "Floor $" + (D.floor_usd / 1e6) + "M · " + D.counts.protocols + " protocols in the snapshot<br>" +
  "Page recomputation vs board file: <b>" + (ROWS.length - mismatches) + "/" + ROWS.length + " rows match</b>";
const maxImplied = Math.max.apply(null, ROWS.map((r) => r.implied_value_usd));
$("stats").innerHTML = [
  [D.counts.watchlist + "/40", "watchlist covered"],
  [ROWS.length, "pre-token rows ranked"],
  [D.counts.early, "early rows below the floor"],
  [D.counts.excluded, "wrapped / staked / bridged, excluded"],
  [D.counts.live, "live tokens set aside"],
  [fmtUsd(maxImplied), "top implied launch value"],
].map((s) => `<div class="stat"><b>${s[0]}</b><span>${s[1]}</span></div>`).join("");

const cats = [...new Set(ROWS.map((r) => r.category))].sort();
$("cat").innerHTML = '<option value="">All categories</option>' + cats.map((c) => `<option>${esc(c)}</option>`).join("");
const chains = [...new Set(ROWS.flatMap((r) => r.chains))].sort();
$("chain").innerHTML = '<option value="">All chains</option>' + chains.map((c) => `<option>${esc(c)}</option>`).join("");

// ---------- state ----------
const state = { tab: "board", q: "", cat: "", chain: "", sort: "implied_value_usd", dir: -1, sel: null };
function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  state.tab = h.get("tab") || "board";
  state.q = h.get("q") || ""; state.cat = h.get("cat") || ""; state.chain = h.get("chain") || "";
  state.sort = h.get("sort") || "implied_value_usd";
  state.dir = h.get("dir") === "1" ? 1 : -1;
  state.sel = h.get("p") || null;
}
function writeHash() {
  const h = new URLSearchParams();
  if (state.tab !== "board") h.set("tab", state.tab);
  if (state.q) h.set("q", state.q);
  if (state.cat) h.set("cat", state.cat);
  if (state.chain) h.set("chain", state.chain);
  if (state.sort !== "implied_value_usd") h.set("sort", state.sort);
  if (state.dir === 1) h.set("dir", "1");
  if (state.sel) h.set("p", state.sel);
  history.replaceState(null, "", "#" + h.toString());
}
function setTab(t) {
  state.tab = t;
  document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === t)));
  document.querySelectorAll("main .view").forEach((v) => { v.hidden = v.id !== "view-" + t; });
  if (t === "groups") renderGroups();
  if (t === "live") renderLive();
  if (t === "excluded") renderExcluded();
  writeHash();
}
document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => setTab(b.dataset.tab)));

// ---------- board table ----------
function filtered() {
  const q = state.q.trim().toLowerCase();
  let list = ROWS.filter((r) => {
    if (state.cat && r.category !== state.cat) return false;
    if (state.chain && !r.chains.includes(state.chain)) return false;
    if (q && !(r.name + " " + r.slug + " " + (r.category || "") + " " + r.chains.join(" ")).toLowerCase().includes(q)) return false;
    return true;
  });
  const k = state.sort, d = state.dir;
  const val = (r) => {
    if (k === "multiple") return r.model.multiple;
    if (k === "age_days") return r.age_days == null ? -1 : r.age_days;
    if (k === "change_7d") return r.change_7d == null ? -Infinity : r.change_7d;
    if (k === "name") return r.name;
    return r[k];
  };
  list = list.slice().sort((a, b) => {
    const va = val(a), vb = val(b);
    if (typeof va === "string") return d * va.localeCompare(vb);
    return d * (va - vb) || a.slug.localeCompare(b.slug);
  });
  return list;
}
function rowHtml(r) {
  const chg = r.change_7d == null ? "—" : `<span class="${r.change_7d < 0 ? "neg" : "pos"}">${fmtPct(r.change_7d)}</span>`;
  const mult = r.model.multipleSource === "category"
    ? "×" + r.model.multiple.toFixed(3) + ` <span class="badge n" title="${r.model.multipleN} live tokens in this category">cat n=${r.model.multipleN}</span>`
    : "×" + r.model.multiple.toFixed(3) + ` <span class="badge n" title="No category benchmark — global median">global</span>`;
  const tag = r.watchlist ? '<span class="badge w">watchlist</span>' : '<span class="badge e">early</span>';
  return `<tr data-slug="${esc(r.slug)}" class="${state.sel === r.slug ? "sel" : ""}">
    <td class="num">${r.rank}</td>
    <td><b>${esc(r.name)}</b>${tag}<br><span class="range">${esc(r.slug)}</span></td>
    <td>${esc(r.category || "—")}</td>
    <td>${esc(r.chains.slice(0, 2).join(", "))}${r.chains.length > 2 ? " +" + (r.chains.length - 2) : ""}</td>
    <td class="num">${fmtUsd(r.tvl_usd)}</td>
    <td class="num">${chg}</td>
    <td class="num">${fmtAge(r.age_days)}${r.age_days == null ? ' <span class="badge n">unknown</span>' : ""}</td>
    <td class="num">${mult}</td>
    <td class="num"><b>${fmtUsd(r.implied_value_usd)}</b><div class="bar"><i style="width:${Math.max(2, Math.round(100 * r.implied_value_usd / maxImplied))}%"></i></div><span class="range">${fmtUsd(r.implied_lo_usd)} – ${fmtUsd(r.implied_hi_usd)}</span></td>
    <td><span class="pill">no token on record</span></td></tr>`;
}
function renderBoard() {
  const list = filtered();
  $("rows").innerHTML = list.map(rowHtml).join("");
  $("board-hint").textContent = list.length + " rows shown · click a row for its factor breakdown and farm plan · sorted by " + state.sort.replace(/_/g, " ") + (state.dir === 1 ? " ascending" : " descending");
  $("board-foot").textContent = "Implied values are ranges in disguise: the bar shows the point estimate, the line under it the p25–p75 interval from the category multiple. “No token on record” means the snapshot records no token — it does not prove the protocol has none.";
  document.querySelectorAll("#rows tr").forEach((tr) => tr.addEventListener("click", () => openDetail(tr.dataset.slug)));
  document.querySelectorAll("#board th[data-k]").forEach((th) => {
    th.textContent = th.textContent.replace(/ [▲▼]$/, "");
    if (th.dataset.k === state.sort) th.textContent += state.dir === 1 ? " ▲" : " ▼";
  });
}
document.querySelectorAll("#board th[data-k]").forEach((th) => th.addEventListener("click", () => {
  if (state.sort === th.dataset.k) state.dir = -state.dir;
  else { state.sort = th.dataset.k; state.dir = th.dataset.k === "name" ? 1 : -1; }
  writeHash(); renderBoard();
}));
$("q").addEventListener("input", (e) => { state.q = e.target.value; writeHash(); renderBoard(); });
$("cat").addEventListener("change", (e) => { state.cat = e.target.value; writeHash(); renderBoard(); });
$("chain").addEventListener("change", (e) => { state.chain = e.target.value; writeHash(); renderBoard(); });

// ---------- detail drawer ----------
function openDetail(slug) {
  const r = ROWS.find((x) => x.slug === slug);
  if (!r) return;
  state.sel = slug; writeHash(); renderBoard();
  const m = r.model;
  const benchNote = m.multipleSource === "category"
    ? `Median mcap / TVL of ${m.multipleN} live ${esc(r.category || "")} tokens`
    : `No category benchmark (${m.multipleN} live tokens in the snapshot) — global median`;
  $("detail").hidden = false;
  $("detail").innerHTML = `<button class="close" id="dclose">Close ✕</button>
    <h2>${esc(r.name)}</h2>
    <p>${esc(r.slug)} · ${esc(r.category || "—")} · rank ${r.rank} of ${ROWS.length} ${r.watchlist ? '<span class="badge w">watchlist</span>' : '<span class="badge e">early</span>'}</p>
    <h3>Implied launch value — factor by factor</h3>
    <table class="factors"><tbody>
    <tr><td>TVL</td><td><b>${fmtUsd(r.tvl_usd)}</b></td></tr>
    <tr><td>Category multiple</td><td>× ${m.multiple.toFixed(3)}<br><span class="range">${benchNote}</span></td></tr>
    <tr><td>Growth (7d ${fmtPct(r.change_7d)})</td><td>× ${m.growthMultiplier.toFixed(3)}</td></tr>
    <tr><td>Maturity (${r.age_days == null ? "age unknown" : r.age_days + " days tracked"})</td><td>× ${m.maturityMultiplier.toFixed(3)}</td></tr>
    <tr><td>Scale (${r.chains.length} chain${r.chains.length > 1 ? "s" : ""})</td><td>× ${m.scaleMultiplier.toFixed(2)}</td></tr>
    <tr><td><b>Implied value</b></td><td><b>${fmtUsd(r.implied_value_usd)}</b><br><span class="range">interval ${fmtUsd(r.implied_lo_usd)} – ${fmtUsd(r.implied_hi_usd)}</span></td></tr>
    </tbody></table>
    <p class="range">Recomputed in this page: ${fmtUsd(impliedOf(r))} — ${impliedOf(r) === r.implied_value_usd ? "matches the board file" : "DOES NOT MATCH the board file"}.</p>
    <h3>Chains</h3><p>${r.chains.map((c) => `<span class="pill">${esc(c)}</span>`).join("")}</p>
    <h3>Token</h3><p>No token on record in the snapshot (no CoinGecko id, no ticker). That is what the snapshot says — not proof the protocol has no token.</p>
    <h3>Farm plan</h3>
    <ol class="steps">${r.farm_steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol>`;
  $("dclose").addEventListener("click", closeDetail);
}
function closeDetail() {
  state.sel = null; $("detail").hidden = true; writeHash(); renderBoard();
}
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDetail(); });

// ---------- groups, live, excluded ----------
function renderGroups() {
  const byCat = new Map();
  for (const r of ROWS) {
    if (!byCat.has(r.category)) byCat.set(r.category, []);
    byCat.get(r.category).push(r);
  }
  const groups = [...byCat.entries()].sort((a, b) => b[1].length - a[1].length);
  $("groups").innerHTML = groups.map(([cat, list]) => `<div class="group"><h3>${esc(cat)} — ${list.length} rows</h3>
    <table><thead><tr><th>#</th><th>Protocol</th><th>TVL</th><th>Implied value</th><th>Multiple</th></tr></thead><tbody>
    ${list.slice(0, 5).map((r) => `<tr data-slug="${esc(r.slug)}"><td class="num">${r.rank}</td><td><b>${esc(r.name)}</b>${r.watchlist ? ' <span class="badge w">watchlist</span>' : ""}</td><td class="num">${fmtUsd(r.tvl_usd)}</td><td class="num"><b>${fmtUsd(r.implied_value_usd)}</b><br><span class="range">${fmtUsd(r.implied_lo_usd)} – ${fmtUsd(r.implied_hi_usd)}</span></td><td class="num">×${r.model.multiple.toFixed(3)}</td></tr>`).join("")}
    </tbody></table></div>`).join("");
  document.querySelectorAll("#groups tr[data-slug]").forEach((tr) => tr.addEventListener("click", () => openDetail(tr.dataset.slug)));
}
function renderLive() {
  $("live-rows").innerHTML = D.live.map((p, i) => `<tr><td class="num">${i + 1}</td><td><b>${esc(p.symbol || "—")}</b></td><td>${esc(p.name)}</td><td>${esc(p.category || "—")}</td><td class="num">${fmtUsd(p.tvl_usd)}</td><td class="num">${fmtPct(p.change_7d)}</td><td class="num">${fmtUsd(p.mcap_usd)}</td><td class="num">${(p.mcap_usd / p.tvl_usd).toFixed(3)}</td></tr>`).join("");
}
function renderExcluded() {
  $("excluded-rows").innerHTML = D.excluded.map((p) => `<tr><td><b>${esc(p.name)}</b><br><span class="range">${esc(p.slug)}</span></td><td>${esc(p.category || "—")}</td><td class="num">${fmtUsd(p.tvl_usd)}</td><td>${esc(p.reason)}</td></tr>`).join("") ||
    `<tr><td colspan="4">None excluded.</td></tr>`;
  $("gray-rows").innerHTML = D.gray.map((p) => `<tr><td><b>${esc(p.name)}</b><br><span class="range">${esc(p.slug)}</span></td><td>${esc(p.category || "—")}</td><td class="num">${fmtUsd(p.tvl_usd)}</td><td>${esc(p.note)}</td></tr>`).join("") ||
    `<tr><td colspan="4">None.</td></tr>`;
}

// ---------- calibration table ----------
$("calibration").innerHTML = `<h3>Calibration — live multiples from the snapshot</h3>
<table><thead><tr><th>Category</th><th>Live tokens</th><th>Median</th><th>p25</th><th>p75</th><th>Used as benchmark?</th></tr></thead><tbody>
<tr><td><b>Global (all live tokens)</b></td><td class="num">${CAL.global.n}</td><td class="num">${CAL.global.median.toFixed(3)}</td><td class="num">${CAL.global.p25.toFixed(3)}</td><td class="num">${CAL.global.p75.toFixed(3)}</td><td>Fallback for categories with fewer than 3 live tokens</td></tr>
${CAL.by_category.map((b) => `<tr><td>${esc(b.category)}</td><td class="num">${b.n}</td><td class="num">${b.median.toFixed(3)}</td><td class="num">${b.p25.toFixed(3)}</td><td class="num">${b.p75.toFixed(3)}</td><td>${b.n >= MIN_CAT_N ? "Yes — this category's own benchmark" : "No — too few live tokens, global median used"}</td></tr>`).join("")}
</tbody></table>
<p class="range">Tokens are deduplicated by ticker before these numbers are computed; a token's TVL is the sum of every slug carrying it. Multiples are clamped to [0.03, 1.0] before use.</p>`;

// ---------- boot ----------
readHash();
$("q").value = state.q; $("cat").value = state.cat; $("chain").value = state.chain;
setTab(["board", "groups", "live", "excluded"].includes(state.tab) ? state.tab : "board");
renderBoard();
if (state.sel) openDetail(state.sel);
