/* anvil visual builder — vanilla JS, no build step, no dependencies. */
const $ = (id) => document.getElementById(id);

let wf = { name: "untitled", description: "", concurrency: 4, budget: { maxTokens: 200000 }, steps: [] };
let positions = {};
let selected = null;
let linking = null;
let lastResult = null;
// Set on mouseup after a real drag so the trailing click does not start/stop
// a dependency link by accident.
let suppressClick = false;

const NODE_W = 180, NODE_H = 66, COL_W = 230, ROW_H = 100;

function levels() {
  const byId = new Map(wf.steps.map((s) => [s.id, s]));
  const depth = new Map();
  const calc = (id, seen = new Set()) => {
    if (depth.has(id)) return depth.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    const s = byId.get(id);
    const d = !s || !s.needs || !s.needs.length ? 0 : 1 + Math.max(...s.needs.map((n) => calc(n, seen)));
    depth.set(id, d);
    return d;
  };
  wf.steps.forEach((s) => calc(s.id));
  const groups = {};
  wf.steps.forEach((s) => { const d = depth.get(s.id) ?? 0; (groups[d] ??= []).push(s); });
  return groups;
}

function autoLayout() {
  const groups = levels();
  Object.keys(groups).forEach((d) => {
    groups[d].forEach((s, i) => {
      if (!positions[s.id]) positions[s.id] = { x: 20 + Number(d) * COL_W, y: 20 + i * ROW_H };
    });
  });
}

function render() {
  autoLayout();
  const canvas = $("nodes");
  canvas.innerHTML = "";
  const svg = $("edges");
  svg.innerHTML = "";

  for (const s of wf.steps) {
    const p = positions[s.id] ?? { x: 20, y: 20 };
    const el = document.createElement("div");
    el.className = "node" + (selected === s.id ? " selected" : "") + (linking === s.id ? " linking" : "");
    el.style.left = p.x + "px";
    el.style.top = p.y + "px";
    el.dataset.id = s.id;
    el.innerHTML = `<div class="nid">${escapeHtml(s.id)}</div>` +
      `<div class="nmeta">${escapeHtml(s.agent || "no agent")} · ${s.retries || 0} retries</div>` +
      `<div class="nprompt">${escapeHtml(typeof s.prompt === "string" ? s.prompt : "[function]")}</div>`;
    el.addEventListener("click", (e) => { e.stopPropagation(); onNodeClick(s.id); });
    el.addEventListener("mousedown", (e) => startDrag(e, s.id, el));
    canvas.appendChild(el);
  }

  for (const s of wf.steps) {
    for (const dep of s.needs || []) {
      const a = positions[dep], b = positions[s.id];
      if (!a || !b) continue;
      const x1 = a.x + NODE_W, y1 = a.y + NODE_H / 2;
      const x2 = b.x, y2 = b.y + NODE_H / 2;
      const dx = Math.max(32, Math.abs(x2 - x1) * 0.45);
      const edge = document.createElementNS("http://www.w3.org/2000/svg", "path");
      edge.setAttribute("d", `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`);
      edge.setAttribute("class", "edge" + (selected === s.id || selected === dep ? " is-active" : ""));
      svg.appendChild(edge);
    }
  }
  const edgeCount = wf.steps.reduce((n, s) => n + (s.needs?.length || 0), 0);
  $("canvasStats").textContent =
    `${wf.steps.length} ${wf.steps.length === 1 ? "step" : "steps"} · ` +
    `${edgeCount} ${edgeCount === 1 ? "edge" : "edges"}`;
  $("linkHint").textContent = linking ? `Linking from "${linking}" — click a target node` : "";
  renderInspector();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/**
 * True when adding `edge target -> source` (target.needs += source) would
 * create a cycle, i.e. `source` already depends on `target` transitively.
 */
function wouldCycle(source, target) {
  const byId = new Map(wf.steps.map((s) => [s.id, s]));
  const seen = new Set();
  const dependsOnTarget = (id) => {
    if (id === target) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return (byId.get(id)?.needs || []).some(dependsOnTarget);
  };
  return dependsOnTarget(source);
}

function onNodeClick(id) {
  if (suppressClick) { suppressClick = false; return; }
  if (linking) {
    if (linking === id) {
      linking = null; // clicking the source again cancels
      render();
      return;
    }
    const target = wf.steps.find((s) => s.id === id);
    if (target) {
      target.needs = target.needs || [];
      if (target.needs.includes(linking)) {
        alert(`"${id}" already depends on "${linking}".`);
      } else if (wouldCycle(linking, id)) {
        alert(`Cannot link "${linking}" → "${id}": that would create a cycle.`);
      } else {
        target.needs.push(linking);
      }
    }
    linking = null;
    selected = id;
  } else {
    selected = id;
  }
  render();
}

function startDrag(e, id, el) {
  if (e.target.tagName === "INPUT") return;
  const start = { x: e.clientX, y: e.clientY, ox: positions[id].x, oy: positions[id].y };
  let moved = false;
  const move = (ev) => {
    if (Math.abs(ev.clientX - start.x) > 3 || Math.abs(ev.clientY - start.y) > 3) moved = true;
    positions[id] = { x: Math.max(0, start.ox + ev.clientX - start.x), y: Math.max(0, start.oy + ev.clientY - start.y) };
    el.style.left = positions[id].x + "px"; el.style.top = positions[id].y + "px";
    redrawEdges();
  };
  const up = () => {
    document.removeEventListener("mousemove", move);
    document.removeEventListener("mouseup", up);
    if (moved) {
      // Swallow the click that follows this drag, then re-enable clicks.
      suppressClick = true;
      setTimeout(() => { suppressClick = false; }, 0);
    }
  };
  document.addEventListener("mousemove", move);
  document.addEventListener("mouseup", up);
}

function redrawEdges() { render(); }

function renderInspector() {
  const s = wf.steps.find((x) => x.id === selected);
  $("inspectorEmpty").hidden = !!s;
  $("inspector").hidden = !s;
  if (!s) return;
  $("fId").value = s.id;
  $("fAgent").value = s.agent || "";
  $("fPrompt").value = typeof s.prompt === "string" ? s.prompt : "";
  $("fNeeds").value = (s.needs || []).join(", ");
  $("fRetries").value = s.retries || 0;
  $("fTimeout").value = s.timeoutMs || 0;
}

function bindInspector() {
  const update = () => {
    const s = wf.steps.find((x) => x.id === selected);
    if (!s) return;
    const oldId = s.id;
    const newId = $("fId").value.trim();
    if (!newId) return;
    if (newId !== oldId && wf.steps.some((x) => x.id === newId)) {
      alert(`A step with id "${newId}" already exists.`);
      $("fId").value = oldId;
      return;
    }
    s.id = newId;
    s.agent = $("fAgent").value.trim() || undefined;
    s.prompt = $("fPrompt").value;
    s.retries = Number($("fRetries").value) || 0;
    s.timeoutMs = Number($("fTimeout").value) || 0;
    if (oldId !== newId) {
      if (positions[oldId]) { positions[newId] = positions[oldId]; delete positions[oldId]; }
      wf.steps.forEach((x) => { x.needs = (x.needs || []).map((n) => n === oldId ? newId : n); });
      if (selected === oldId) selected = newId;
      if (linking === oldId) linking = newId;
    }
    render();
  };
  ["fId", "fAgent", "fPrompt", "fRetries", "fTimeout"].forEach((id) => $(id).addEventListener("change", update));

  $("fDesc").addEventListener("change", () => { wf.description = $("fDesc").value; });
  $("fConcurrency").addEventListener("change", () => { wf.concurrency = Number($("fConcurrency").value) || 4; });
  $("fBudget").addEventListener("change", () => { wf.budget = { maxTokens: Number($("fBudget").value) || 0 }; });

  $("btnDelete").addEventListener("click", () => {
    wf.steps = wf.steps.filter((s) => s.id !== selected);
    wf.steps.forEach((s) => { s.needs = (s.needs || []).filter((n) => n !== selected); });
    delete positions[selected]; selected = null; render();
  });
}

/** Push the loaded/new workflow's metadata into the form inputs. */
function syncWorkflowFields() {
  $("wfName").value = wf.name || "untitled";
  $("fDesc").value = wf.description || "";
  $("fConcurrency").value = wf.concurrency ?? 4;
  $("fBudget").value = wf.budget?.maxTokens ?? 200000;
}

/** Read the inspector inputs for the selected step (in case it never blurred). */
function applySelectedFieldEdits() {
  const s = wf.steps.find((x) => x.id === selected);
  if (!s) return;
  s.agent = $("fAgent").value.trim() || undefined;
  s.prompt = $("fPrompt").value;
  s.retries = Number($("fRetries").value) || 0;
  s.timeoutMs = Number($("fTimeout").value) || 0;
}

function canonical() {
  applySelectedFieldEdits();
  return {
    name: ($("wfName").value || "untitled").trim(),
    description: $("fDesc").value.trim() || undefined,
    concurrency: Number($("fConcurrency").value) || 4,
    budget: { maxTokens: Number($("fBudget").value) || 200000 },
    steps: wf.steps.map((s) => {
      const out = { id: s.id, prompt: s.prompt };
      if (s.agent) out.agent = s.agent;
      if (s.needs && s.needs.length) out.needs = s.needs;
      if (s.retries) out.retries = s.retries;
      if (s.timeoutMs) out.timeoutMs = s.timeoutMs;
      return out;
    }),
  };
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
  });
  let body;
  try { body = await res.json(); } catch { body = { error: res.statusText }; }
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

function show(tab) {
  document.querySelectorAll(".tabs button").forEach((b) => {
    const active = b.dataset.tab === tab;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", String(active));
  });
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t.id === `tab-${tab}`));
}

function bindToolbar() {
  $("btnNew").addEventListener("click", () => {
    wf = { name: "untitled", description: "", concurrency: 4, budget: { maxTokens: 200000 }, steps: [] };
    positions = {}; selected = null; linking = null; syncWorkflowFields(); render();
  });
  $("btnLink").addEventListener("click", () => {
    if (!selected) { alert("Select the source node first, then click 'Link from selected'."); return; }
    linking = selected;
    render();
  });
  $("btnAdd").addEventListener("click", () => {
    const id = `step${wf.steps.length + 1}`;
    wf.steps.push({ id, prompt: "" });
    selected = id; render();
  });
  $("btnClearLink").addEventListener("click", () => { linking = null; render(); });
  $("btnLoad").addEventListener("click", async () => {
    const { files } = await api("/api/workflows");
    const name = prompt("Load which workflow?\n" + files.join("\n"));
    if (!name) return;
    wf = await api("/api/workflow?name=" + encodeURIComponent(name));
    positions = {}; selected = null; linking = null;
    if (!wf.name) wf.name = name.replace(/\.json$/, "");
    syncWorkflowFields();
    render();
    show("inspect");
  });
  $("btnSave").addEventListener("click", async () => {
    const data = canonical();
    // The server accepts only a bare filename, so turn a display name with
    // spaces into a safe file name instead of failing the save.
    const slug = data.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "untitled";
    try {
      const r = await api("/api/save", { method: "POST", body: JSON.stringify({ name: slug + ".json", workflow: data }) });
      alert(`Saved ${r.saved}\n\nCLI: ${r.cli}`);
    } catch (e) { alert("Save failed: " + e.message); }
  });
  $("btnValidate").addEventListener("click", async () => {
    try {
      const r = await api("/api/validate", { method: "POST", body: JSON.stringify(canonical()) });
      show("output");
      $("output").innerHTML = `<span class="${r.ok ? "ok" : "bad"}">${r.ok ? "VALID — runnable" : "INVALID"}</span>\n` +
        [...r.errors, ...r.warnings].map((i) => `${i.severity.toUpperCase()} ${i.path}: ${i.message}`).join("\n");
    } catch (e) {
      show("output");
      $("output").innerHTML = `<span class="bad">INVALID</span>\n${escapeHtml(e.message)}`;
    }
  });
  $("btnPreview").addEventListener("click", () => {
    show("output");
    $("output").textContent = JSON.stringify(canonical(), null, 2);
  });
  $("btnRun").addEventListener("click", async () => {
    const btn = $("btnRun");
    if (btn.disabled) return;
    btn.disabled = true;
    btn.setAttribute("aria-busy", "true");
    show("output");
    $("output").innerHTML = '<span class="spinner" aria-hidden="true"></span> <span class="muted">Running workflow…</span>';
    try {
      const r = await api("/api/run", { method: "POST", body: JSON.stringify(canonical()) });
      lastResult = r;
      const p = r.provenance || {};
      $("output").innerHTML =
        `<span class="${statusClass(r.status)}">${r.status.toUpperCase()}</span>\n` +
        `run id: ${p.runId || "-"}\n` +
        `tokens: ${p.totals?.inputTokens || 0} in / ${p.totals?.outputTokens || 0} out\n` +
        `cost: $${(p.totals?.costUsd || 0).toFixed(4)} ${p.totals?.costIsEstimate ? "(ESTIMATE - not billed)" : "(provider-reported)"}\n\n` +
        (r.steps || []).map((s) => `${s.status === "success" ? "[ok]  " : "[fail]"} ${s.id} (${s.durationMs}ms)${s.error ? " — " + s.error : ""}`).join("\n") +
        `\n\n--- trace ---\n${r.trace || ""}`;
      loadHistory();
    } catch (e) {
      $("output").innerHTML = `<span class="bad">FAILED</span>\n${escapeHtml(e.message)}`;
    } finally {
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
    }
  });
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => show(b.dataset.tab)));
  $("btnCompare").addEventListener("click", async () => {
    const a = $("runA").value, b = $("runB").value;
    if (!a || !b) return;
    if (a === b) { $("compareOut").textContent = "Pick two different runs."; return; }
    try {
      const { runs } = await api("/api/runs");
      const ra = runs.find((r) => String(r.id) === a), rb = runs.find((r) => String(r.id) === b);
      if (!ra || !rb) { $("compareOut").textContent = "Those runs are no longer available."; return; }
      const fmt = (r) => `${r.status} · ${r.inputTokens + r.outputTokens} tokens · $${(r.costUsd || 0).toFixed(4)} · ${r.durationMs}ms`;
      $("compareOut").textContent = `A: ${fmt(ra)}\nB: ${fmt(rb)}`;
    } catch (e) {
      $("compareOut").innerHTML = `<span class="bad">Compare failed</span>\n${escapeHtml(e.message)}`;
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && linking) { linking = null; render(); }
  });
}

function statusClass(status) {
  return status === "success" ? "ok" : status === "failed" ? "bad" : "warn";
}

async function loadHistory() {
  try {
    const { runs } = await api("/api/runs");
    const recent = runs.slice(-10);
    $("history").innerHTML = recent.length
      ? recent.slice().reverse().map((r) =>
        `<div class="run-row">` +
        `<span class="run-status ${statusClass(r.status)}">${escapeHtml(r.status)}</span>` +
        `<span class="run-name">${escapeHtml(r.workflow)}</span>` +
        `<span class="run-meta">${r.durationMs}ms · $${(r.costUsd || 0).toFixed(4)}</span>` +
        `</div>`).join("")
      : `<div class="empty-state"><p>No runs yet.</p><p class="empty-sub">Run a workflow to see results here.</p></div>`;
    const opts = recent.map((r) => `<option value="${escapeHtml(String(r.id))}">${escapeHtml(String(r.id))} — ${escapeHtml(r.workflow)}</option>`).join("")
      || `<option value="">No runs yet</option>`;
    $("runA").innerHTML = opts; $("runB").innerHTML = opts;
    $("btnCompare").disabled = recent.length < 2;
  } catch {
    $("history").innerHTML = `<span class="bad">Could not load runs.</span>`;
    $("btnCompare").disabled = true;
  }
}

bindInspector();
bindToolbar();
render();
loadHistory();
