/* Lease ERP - live floor plan POC (no framework, no build step)
 *
 *   data  : GET /api/floors/<id>/live  -> units with normalised geometry + live status
 *   draw  : ONE SVG. Overlay view = <image> of the PDF page + shapes; Generated view = shapes only.
 *   live  : EventSource('/api/stream') -> refetch when the server version changes
 */
const $ = (s) => document.querySelector(s);
const svg = $('#svg'), tip = $('#tip');
const today = () => new Date().toISOString().slice(0, 10);

const S = {
  floors: [], fid: null, data: null,
  view: 'overlay', layout: 'corridor',
  sel: null, asof: null,             // null = real today
  mapmode: false, mapTarget: null,
  vb: null, sceneKey: '', prev: {}, prevKey: '', version: 0, liveOn: false,
};

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const inr = (n) => '₹' + Number(n).toLocaleString('en-IN');
const fdate = (iso) => new Date(iso + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
const STATUS = { OCCUPIED: ['occ', 'Occupied'], VACANT: ['vac', 'Vacant'], TO_BE_LEASED: ['tbl', 'Signed · starts later'] };

async function api(path, opts) {
  const r = await fetch(path, opts && opts.body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, ...opts } : opts);
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || r.statusText);
  return j;
}
const q = () => (S.asof ? `?as_of=${S.asof}` : '');

/* ------------------------------------------------------------------ loading */
async function loadFloors() {
  const j = await api('/api/floors' + q());
  S.floors = j.floors;
  const sel = $('#floor');
  sel.innerHTML = j.floors.map((f) => `<option value="${f.id}">${esc(f.name)} · ${f.occupancy_pct}% occupied</option>`).join('');
  if (!S.fid) S.fid = j.floors[0].id;
  sel.value = S.fid;
}

async function loadFloor(flash = false) {
  const d = await api(`/api/floors/${S.fid}/live` + q());
  S.version = d.version;
  const key = S.fid + '|' + d.as_of;
  const changed = new Set();
  if (flash && S.prevKey === key) d.units.forEach((u) => { if (S.prev[u.id] && S.prev[u.id] !== u.status) changed.add(u.id); });
  S.prev = Object.fromEntries(d.units.map((u) => [u.id, u.status]));
  S.prevKey = key;
  S.data = d;
  render(changed);
  setLive(S.liveOn);
}

async function refresh(flash) {
  await Promise.all([loadFloors(), loadFloor(flash)]);
}

/* ------------------------------------------------------------------ scenes */
function sceneOverlay(d) {
  const W = d.width, H = d.height, rects = {};
  d.units.forEach((u) => { if (u.geometry) rects[u.id] = u.geometry; });
  return { W, H, geo: rects, image: d.image, normalised: true, decor: [] };
}

function sum(a) { return a.reduce((x, y) => x + y, 0); }
const natural = (a, b) => a.unit.localeCompare(b.unit, undefined, { numeric: true });

/* Option C: build a schematic from unit data only (carpet area -> width) */
function sceneGenerated(d, mode) {
  const W = 1000, m = 50, geo = {}, decor = [];
  const arr = [...d.units].sort(natural);
  if (mode === 'grid') {
    const n = arr.length, cols = Math.min(6, Math.ceil(Math.sqrt(n * 1.5))), gap = 12;
    const cw = (W - 2 * m - gap * (cols - 1)) / cols, ch = cw * 0.72;
    arr.forEach((u, i) => { geo[u.id] = { x: m + (i % cols) * (cw + gap), y: m + Math.floor(i / cols) * (ch + gap), w: cw, h: ch }; });
    const rows = Math.ceil(n / cols);
    return { W, H: 2 * m + rows * ch + (rows - 1) * gap, geo, normalised: false, decor };
  }
  const half = Math.ceil(arr.length / 2), top = arr.slice(0, half), bot = arr.slice(half);
  const weight = (u) => Math.pow(u.carpet_area || 400, 0.6);       // dampened so tiny units stay readable
  const rowH = 175, corr = 60, lobby = 70, gap = 5, avail = W - 2 * m - lobby;
  const scale = avail / Math.max(sum(top.map(weight)), sum(bot.map(weight)));
  const place = (row, y) => { let x = m + lobby; row.forEach((u) => { const w = weight(u) * scale; geo[u.id] = { x, y, w: w - gap, h: rowH }; x += w; }); };
  place(top, m); place(bot, m + rowH + corr);
  decor.push({ x: m, y: m + rowH, w: W - 2 * m, h: corr, t: 'C O R R I D O R' });
  decor.push({ x: m, y: m, w: lobby - gap, h: 2 * rowH + corr, t: 'LIFT / LOBBY', rot: true });
  return { W, H: 2 * m + 2 * rowH + corr, geo, normalised: false, decor };
}

function shapeOf(g, sc) {
  const k = (v, dim) => (sc.normalised ? v * dim : v);
  if (g.type === 'polygon') {
    const pts = g.points.map(([x, y]) => [k(x, sc.W), k(y, sc.H)]);
    const cx = sum(pts.map((p) => p[0])) / pts.length, cy = sum(pts.map((p) => p[1])) / pts.length;
    return { tag: 'polygon', attrs: `points="${pts.map((p) => p.join(',')).join(' ')}"`, cx, cy, w: 120 };
  }
  const x = k(g.x, sc.W), y = k(g.y, sc.H), w = k(g.w, sc.W), h = k(g.h, sc.H);
  return { tag: 'rect', attrs: `x="${x}" y="${y}" width="${w}" height="${h}"`, cx: x + w / 2, cy: y + h / 2, w };
}

/* ------------------------------------------------------------------ render */
function render(flashSet = new Set()) {
  const d = S.data; if (!d) return;
  tip.hidden = true;
  const sc = S.view === 'overlay' ? sceneOverlay(d) : sceneGenerated(d, S.layout);
  const key = [S.fid, S.view, S.layout].join('|');
  S.sceneW = sc.W;
  if (key !== S.sceneKey) { S.vb = { x: 0, y: 0, w: sc.W, h: sc.H }; S.sceneKey = key; }
  svg.setAttribute('class', (S.view === 'overlay' ? 'overlay ' : '') + (S.mapmode && S.mapTarget ? 'drawing' : ''));
  svg.setAttribute('viewBox', `${S.vb.x} ${S.vb.y} ${S.vb.w} ${S.vb.h}`);

  let h = '';
  if (sc.image) h += `<image href="${sc.image}" x="0" y="0" width="${sc.W}" height="${sc.H}"/>`;
  sc.decor.forEach((c) => {
    h += `<rect class="decor" x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="4"/>`;
    h += c.rot ? `<text class="decor-t" transform="translate(${c.x + c.w / 2},${c.y + c.h / 2}) rotate(-90)">${c.t}</text>`
               : `<text class="decor-t" x="${c.x + c.w / 2}" y="${c.y + c.h / 2 + 5}">${c.t}</text>`;
  });
  d.units.forEach((u) => {
    const g = sc.geo[u.id]; if (!g) return;
    const s = shapeOf(g, sc), [cls] = STATUS[u.status];
    const ex = u.days_to_expiry != null ? (u.days_to_expiry <= 90 ? ' e90' : u.days_to_expiry <= 180 ? ' e180' : '') : '';
    h += `<${s.tag} class="unit ${cls}${S.sel === u.id ? ' sel' : ''}${flashSet.has(u.id) ? ' flash' : ''}" data-id="${u.id}" ${s.attrs}/>`;
    if (ex) h += `<${s.tag} class="ring${ex}" fill="none" ${s.attrs}/>`;     // drawn on top so the multiply blend can't dull it
    if (S.view === 'generated') {
      const fs = Math.max(9, Math.min(17, s.w / 5));
      h += `<text class="lbl" x="${s.cx}" y="${s.cy - 4}" style="font-size:${fs}px">${esc(u.unit)}</text>`;
      if (s.w >= 56) h += `<text class="lbl small" x="${s.cx}" y="${s.cy + 13}" style="font-size:${Math.max(8, fs - 3)}px">${u.carpet_area} sq ft</text>`;
      if (s.w >= 120 && u.tenant) h += `<text class="lbl small" x="${s.cx}" y="${s.cy + 29}" style="font-size:${Math.max(8, fs - 3)}px">${esc(u.tenant.slice(0, 18))}</text>`;
    }
  });
  svg.innerHTML = h;

  const unmapped = d.units.filter((u) => !u.geometry).length;
  const hint = S.asof ? `⏱ simulating ${fdate(S.asof)} — read-only` : (S.view === 'overlay' && unmapped ? `${unmapped} unit(s) not mapped on this plan` : 'scroll = zoom · drag = pan · click a unit');
  $('#hint').textContent = hint;
  renderSummary(); renderDetail(); renderMapper();
}

function renderSummary() {
  const d = S.data, s = d.summary;
  const exp = d.units.filter((u) => u.days_to_expiry != null && u.days_to_expiry <= 90).length;
  const pct = (n) => (100 * n / (s.total || 1)).toFixed(1);
  $('#summary').innerHTML = `
    <label>${esc(d.floor.name)} · ${s.total} units</label>
    <div class="kpis">
      <div class="kpi"><b>${s.occupancy_pct}%</b><span>occupancy</span></div>
      <div class="kpi"><b style="color:var(--bad)">${exp}</b><span>lease ends ≤ 90 days</span></div>
    </div>
    <div class="bar"><i style="width:${pct(s.OCCUPIED)}%;background:var(--occ)"></i><i style="width:${pct(s.TO_BE_LEASED)}%;background:var(--tbl)"></i><i style="width:${pct(s.VACANT)}%;background:var(--vac)"></i></div>
    <div class="muted">${s.OCCUPIED} occupied · ${s.TO_BE_LEASED} signed · ${s.VACANT} vacant</div>`;
}

function renderDetail() {
  const el = $('#detail'), u = S.data.units.find((x) => x.id === S.sel);
  if (!u) {
    el.innerHTML = `<div class="card"><h2>Select a unit</h2><p class="muted">Click any coloured unit on the plan.<br><br>
      Try: create a lease on a blue (vacant) unit, or terminate one — then watch the colour change here <b>and in a second browser tab</b>, with no reload.<br><br>
      Or drag the <b>date simulator</b> forward to see leases expire and units turn vacant.</p></div>`;
    return;
  }
  const [cls, label] = STATUS[u.status], sim = !!S.asof;
  let h = `<div class="card"><h2>${esc(u.unit)}</h2><span class="pill ${cls}">${label}</span>
    <div class="rows">
      <div><span>Floor</span><b>${esc(S.data.floor.name)}</b></div>
      <div><span>Carpet area</span><b>${u.carpet_area ?? '—'} sq ft</b></div>
      ${u.dims ? `<div><span>Size</span><b>${esc(u.dims)}</b></div>` : ''}
      ${u.tenant ? `<div><span>Tenant</span><b>${esc(u.tenant)}</b></div>
      <div><span>Monthly rent</span><b>${inr(u.rent)}</b></div>
      <div><span>Lease</span><b>${fdate(u.start)} → ${fdate(u.expiry)}</b></div>` : ''}
    </div>`;
  if (u.days_to_expiry != null) {
    const c = u.days_to_expiry <= 90 ? 'warn' : u.days_to_expiry <= 180 ? 'warn amber' : '';
    h += `<div class="${c || 'muted'}">${u.days_to_expiry} days until lease ends${c ? ' — renewal due' : ''}</div>`;
  }
  if (sim) h += `<p class="muted">Return to today to create or end leases.</p>`;
  else if (u.lease_id) h += `<button class="btn danger" id="terminate">${u.status === 'OCCUPIED' ? 'End lease today (early closure)' : 'Cancel signed lease'}</button>`;
  else h += `<div class="form"><label>New lease · tenant</label><input type="text" id="f-tenant" placeholder="e.g. Acme Traders">
      <label>Term (months)</label><input type="number" id="f-months" value="12" min="1" max="120">
      <label>Start date</label><input type="date" id="f-start" value="${today()}">
      <button class="btn" id="create">Create lease</button><div class="err" id="f-err"></div></div>`;
  el.innerHTML = h + '</div>';

  $('#terminate')?.addEventListener('click', async () => { await api(`/api/leases/${u.lease_id}/terminate`, { body: '{}' }); refresh(true); });
  $('#create')?.addEventListener('click', async () => {
    try {
      await api(`/api/units/${u.id}/lease`, { body: JSON.stringify({ tenant: $('#f-tenant').value, months: $('#f-months').value, start: $('#f-start').value }) });
      refresh(true);
    } catch (e) { $('#f-err').textContent = e.message; }
  });
}

function renderMapper() {
  const box = $('#mapper'); box.hidden = !S.mapmode;
  if (!S.mapmode) return;
  if (S.view !== 'overlay') { box.innerHTML = '<span class="muted">Switch to “Uploaded plan” to map units.</span>'; return; }
  const us = [...S.data.units].sort((a, b) => (!!a.geometry - !!b.geometry) || natural(a, b));
  const t = S.data.units.find((u) => u.id === S.mapTarget);
  box.innerHTML = (t ? `<p class="muted">Drag a rectangle on the plan for <b>${esc(t.unit)}</b>.
      ${t.geometry ? '<br><button class="link" id="clearshape">Clear its current shape</button>' : ''}</p>` : '<p class="muted">Pick a unit, then drag its outline on the plan.</p>')
    + us.map((u) => `<div class="u ${u.id === S.mapTarget ? 'on' : ''}" data-m="${u.id}"><span>${esc(u.unit)}</span><span class="${u.geometry ? 'done' : ''}">${u.geometry ? '✓ ' + (u.geom_source === 'MANUAL' ? 'manual' : 'auto') : '○ not mapped'}</span></div>`).join('');
  $('#clearshape')?.addEventListener('click', async () => { await api(`/api/units/${t.id}/geometry`, { method: 'DELETE' }); refresh(); });
}
$('#mapper').addEventListener('click', (e) => { const r = e.target.closest('[data-m]'); if (r) { S.mapTarget = r.dataset.m; S.sel = r.dataset.m; render(); } });

/* ------------------------------------------------------------------ pan / zoom / click / draw */
const toSvg = (e) => { const p = svg.createSVGPoint(); p.x = e.clientX; p.y = e.clientY; return p.matrixTransform(svg.getScreenCTM().inverse()); };
const setVB = () => svg.setAttribute('viewBox', `${S.vb.x} ${S.vb.y} ${S.vb.w} ${S.vb.h}`);

svg.addEventListener('wheel', (e) => {
  e.preventDefault();
  const p = toSvg(e), k = e.deltaY < 0 ? 0.85 : 1 / 0.85, full = Math.max(S.vb.w, S.vb.h);
  if ((k < 1 && S.vb.w < full / 12) || (k > 1 && S.vb.w > 3 * S.sceneW)) return;
  S.vb = { x: p.x - (p.x - S.vb.x) * k, y: p.y - (p.y - S.vb.y) * k, w: S.vb.w * k, h: S.vb.h * k };
  setVB();
}, { passive: false });

svg.addEventListener('pointerdown', (e) => {
  const start = { x: e.clientX, y: e.clientY }, vb0 = { ...S.vb }, hit = e.target.closest('.unit');
  const drawing = S.mapmode && S.mapTarget && S.view === 'overlay';
  const p0 = toSvg(e); let moved = false, draft = null;
  const r = svg.getBoundingClientRect();
  const move = (ev) => {
    const dx = ev.clientX - start.x, dy = ev.clientY - start.y;
    if (!moved && Math.hypot(dx, dy) < 5) return;
    moved = true;
    if (drawing) {
      const p = toSvg(ev);
      if (!draft) { draft = document.createElementNS('http://www.w3.org/2000/svg', 'rect'); draft.setAttribute('class', 'draft'); svg.appendChild(draft); }
      draft.setAttribute('x', Math.min(p0.x, p.x)); draft.setAttribute('y', Math.min(p0.y, p.y));
      draft.setAttribute('width', Math.abs(p.x - p0.x)); draft.setAttribute('height', Math.abs(p.y - p0.y));
    } else {
      const k = Math.max(vb0.w / r.width, vb0.h / r.height);
      S.vb = { ...vb0, x: vb0.x - dx * k, y: vb0.y - dy * k }; setVB(); svg.classList.add('panning');
    }
  };
  const up = async (ev) => {
    window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); svg.classList.remove('panning');
    if (drawing && moved && draft) {
      const p = toSvg(ev), W = S.data.width, H = S.data.height;
      const x = Math.min(p0.x, p.x) / W, y = Math.min(p0.y, p.y) / H, w = Math.abs(p.x - p0.x) / W, h = Math.abs(p.y - p0.y) / H;
      draft.remove();
      if (w > 0.005 && h > 0.005 && x >= 0 && y >= 0 && x + w <= 1.001 && y + h <= 1.001) {
        await api(`/api/units/${S.mapTarget}/geometry`, { body: JSON.stringify({ x, y, w: Math.min(w, 1 - x), h: Math.min(h, 1 - y) }) });
        refresh(true);
      }
    } else if (!moved) {
      if (hit) { S.sel = hit.dataset.id; if (S.mapmode) S.mapTarget = S.sel; } else if (!drawing) S.sel = null;
      render();
    }
  };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
});

svg.addEventListener('pointermove', (e) => {
  const el = e.target.closest?.('.unit'); if (!el || e.buttons) { tip.hidden = true; return; }
  const u = S.data.units.find((x) => x.id === el.dataset.id), [, label] = STATUS[u.status], b = $('#stage').getBoundingClientRect();
  tip.innerHTML = `<b>${esc(u.unit)}</b> · ${u.carpet_area ?? '—'} sq ft<br>${label}` + (u.tenant ? `<br>${esc(u.tenant)}<br>${inr(u.rent)}/mo · ends ${fdate(u.expiry)}` : '');
  tip.hidden = false; tip.style.left = Math.min(e.clientX - b.left + 14, b.width - 240) + 'px'; tip.style.top = e.clientY - b.top + 14 + 'px';
});
svg.addEventListener('pointerleave', () => { tip.hidden = true; });

/* ------------------------------------------------------------------ controls */
$('#floor').addEventListener('change', (e) => { S.fid = e.target.value; S.sel = null; S.mapTarget = null; loadFloor(); });
$('#viewseg').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  S.view = b.dataset.v;
  document.querySelectorAll('#viewseg button').forEach((x) => x.classList.toggle('on', x === b));
  $('#genopts').hidden = S.view !== 'generated'; render();
});
$('#layout').addEventListener('change', (e) => { S.layout = e.target.value; render(); });
$('#mapmode').addEventListener('change', (e) => { S.mapmode = e.target.checked; S.mapTarget = null; if (S.mapmode && S.view !== 'overlay') $('#viewseg button[data-v=overlay]').click(); render(); });

let simTimer;
function setAsOf(offsetDays) {
  const d = new Date(); d.setDate(d.getDate() + offsetDays);
  S.asof = offsetDays === 0 ? null : d.toISOString().slice(0, 10);
  $('#asof').value = S.asof || today(); $('#asofslider').value = offsetDays;
  clearTimeout(simTimer); simTimer = setTimeout(() => refresh(false), 120);
}
$('#asofslider').addEventListener('input', (e) => setAsOf(+e.target.value));
$('#asof').addEventListener('change', (e) => setAsOf(Math.round((new Date(e.target.value) - new Date(today())) / 864e5)));
$('#today').addEventListener('click', () => setAsOf(0));

/* ------------------------------------------------------------------ live connection (SSE, polling fallback) */
function setLive(on) {
  S.liveOn = on;
  const el = $('#live'); el.className = 'live' + (on ? '' : ' off');
  el.querySelector('span').textContent = on ? `Live · updated ${new Date().toLocaleTimeString()}` : 'offline · retrying (polling)';
}
function connect() {
  const es = new EventSource('/api/stream');
  es.onopen = () => setLive(true);
  es.onmessage = (ev) => {
    const v = JSON.parse(ev.data).version;
    if (S.version && v !== S.version) refresh(true); else S.version = v;
  };
  es.onerror = () => setLive(false);
}
setInterval(() => { if (!S.liveOn) refresh(false).catch(() => {}); }, 15000);   // fallback if SSE is blocked

(async () => {
  $('#asof').value = today();
  await loadFloors(); await loadFloor(); connect();
})();
