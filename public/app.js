const API = new URLSearchParams(location.search).get("api") || "https://api.evolith.dev";
const VIEWS = [
  ["dashboard", "Overview"],
  ["launch", "New workflow"],
  ["jobs", "Runs"],
  ["artifacts", "Artifacts"],
  ["infrastructure", "Infrastructure"],
  ["guide", "Guide"],
];
const STATUS_LABEL = {
  queued: "Queued", claimed: "Claimed", running: "Running", publishing: "Publishing",
  succeeded: "Succeeded", no_approved: "No approval", failed: "Failed",
};

const state = {
  session: localStorage.getItem("evolith_session") || "",
  user: null,
  authMode: "login",
  authError: "",
  notice: "",
  pendingEmail: "",
  resetToken: "",
  verifyToken: "",
  meta: null,
  overview: null,
  jobs: [],
  registry: { servers: [], models: [] },
  selectedJobId: null,
  view: VIEWS.some(([v]) => v === location.hash.slice(1)) ? location.hash.slice(1) : "dashboard",
  jobFilter: "all",
  search: "",
  launch: null,
  connected: false,
  loading: false,
};

const $ = (selector, root = document) => root.querySelector(selector);
const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
}[c]));

function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => el.classList.add("hidden"), 2600);
}

function fmtTime(ts) {
  if (!ts) return "—";
  return new Date(ts).toLocaleString(undefined, { month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
}
function timeAgo(ts) {
  if (!ts) return "never";
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}
function pct(value) {
  return value == null || Number.isNaN(Number(value)) ? "—" : `${(Number(value) * 100).toFixed(2)}%`;
}
function money(value) {
  return value == null ? "—" : String(value);
}

async function api(path, { method = "GET", body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(state.session ? { authorization: `Bearer ${state.session}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  if (!res.ok) {
    const error = new Error(data?.error || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return data;
}

function initLaunchDefaults() {
  const meta = state.meta;
  if (!meta) return;
  if (!state.launch) {
    state.launch = {
      model: meta.models?.[0]?.id || "",
      server: meta.servers?.[0]?.id || "",
      target: meta.targets?.[0]?.id || "preflight",
      budgets: { cycles: 2, evaluations: 18, model_evaluations: 2, time_budget: 2400 },
      publish: true,
    };
  }
  const serverIds = (meta.servers || []).map((s) => s.id);
  const targetIds = (meta.targets || []).map((t) => t.id);
  if (!serverIds.includes(state.launch.server)) state.launch.server = serverIds[0] || "";
  const serverInfo = (meta.servers || []).find((s) => s.id === state.launch.server);
  const available = serverInfo?.models?.length
    ? (meta.models || []).filter((m) => serverInfo.models.includes(m.id))
    : (meta.models || []);
  const modelIds = available.map((m) => m.id);
  if (!modelIds.includes(state.launch.model)) state.launch.model = modelIds[0] || (meta.models?.[0]?.id || "");
  if (!targetIds.includes(state.launch.target)) state.launch.target = targetIds[0] || "preflight";
}

function describeAuthError(error) {
  if (!error) return "";
  if (error.status === 401) return "Session expired or invalid. Please sign in again.";
  if (error.status === 503) return "Server is missing required secrets (503).";
  if (error.status === 0 || /fetch|network|load failed/i.test(error.message || "")) {
    return `Network/CORS error from ${API}: ${error.message}`;
  }
  return `API error ${error.status || ""}: ${error.message}`;
}

async function loadProtected(expectedSession = state.session) {
  const [ov, jb, sr, mr] = await Promise.all([
    api("/api/overview"),
    api("/api/jobs"),
    api("/api/servers"),
    api("/api/models"),
  ]);
  if (state.session !== expectedSession) return false;
  state.overview = ov;
  state.jobs = jb.jobs || [];
  state.registry = { servers: sr.servers || [], models: mr.models || [] };
  state.connected = true;
  state.authError = "";
  if (!state.selectedJobId && state.jobs.length) state.selectedJobId = state.jobs[0].id;
  return true;
}

async function refreshAll(force = false) {
  if (state.loading && !force) return;
  state.loading = true;
  const sessionAtStart = state.session;
  try {
    try {
      const res = await fetch(`${API}/api/meta`);
      if (res.ok) state.meta = await res.json();
    } catch { /* keep previous meta */ }
    initLaunchDefaults();
    if (state.session !== sessionAtStart) {
      state.loading = false;
      return refreshAll(true);
    }
    if (sessionAtStart) {
      try {
        await loadProtected(sessionAtStart);
      } catch (error) {
        if (state.session !== sessionAtStart) return;
        if (error.status === 401) {
          localStorage.removeItem("evolith_session");
          state.session = "";
          state.user = null;
          state.connected = false;
        }
        state.authError = describeAuthError(error);
      }
    } else if (state.session === sessionAtStart) {
      state.connected = false;
      state.user = null;
    }
    if (state.session !== sessionAtStart) return;
    render();
  } finally {
    state.loading = false;
  }
}

function selectedJob() {
  return state.jobs.find((j) => j.id === state.selectedJobId) || null;
}

function render(force = false) {
  document.body.classList.toggle("auth-shell", !state.user);
  renderNav();
  renderTopbar();
  if (!state.user && !force && $("#auth-form")) return;
  if (state.user && !force && (state.view === "launch" || state.view === "infrastructure") && document.querySelector("main form")) return;
  const activeId = document.activeElement?.id;
  const main = $("#main");
  if (!state.user) {
    main.innerHTML = viewAuth();
    return;
  }
  main.innerHTML = ({
    dashboard: viewDashboard,
    launch: viewLaunch,
    jobs: viewJobs,
    artifacts: viewArtifacts,
    infrastructure: viewInfrastructure,
    guide: viewGuide,
  }[state.view] || viewDashboard)();
  if (state.view === "jobs") attachJobsView();
  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) {
      el.focus();
      if (el.setSelectionRange && typeof el.value === "string") {
        const end = el.value.length;
        try { el.setSelectionRange(end, end); } catch { /* ignore */ }
      }
    }
  }
}

function go(view) {
  if (!VIEWS.some(([v]) => v === view)) return;
  state.view = view;
  if (location.hash.slice(1) !== view) location.hash = view;
  render(true);
}

const ICONS = {
  dashboard: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>',
  launch: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 19c2-6 6-11 14-14-3 8-8 12-14 14Z"/><path d="M5 19l-2 2"/><path d="M14 9l-5 5"/></svg>',
  jobs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  artifacts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8l-9-5-9 5 9 5 9-5Z"/><path d="M3 8v8l9 5 9-5V8"/><path d="M12 13v8"/></svg>',
  infrastructure: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/></svg>',
  guide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v16H6.5A2.5 2.5 0 0 0 4 21.5v-16Z"/><path d="M8 7h8M8 11h6"/></svg>',
};

function renderNav() {
  $("#nav").innerHTML = VIEWS.filter(([id]) => id !== "launch").map(([id, label]) =>
    `<button class="${state.view === id ? "active" : ""}" data-action="nav" data-view="${id}">${ICONS[id] || ""}<span>${label}</span></button>`
  ).join("");
}

function renderTopbar() {
  const runner = state.overview?.runner;
  const pill = $("#runner-pill");
  if (!state.connected) {
    pill.className = "pill pill-muted";
    pill.textContent = "Runner —";
  } else if (runner?.online) {
    pill.className = "pill pill-online";
    pill.textContent = `Runner online · ${runner.name}`;
  } else {
    pill.className = "pill pill-offline";
    pill.textContent = "Runner offline";
  }
  const dot = $("#sidebar-runner-dot");
  const text = $("#sidebar-runner-text");
  if (dot) {
    dot.className = `dot ${!runner ? "dot-muted" : runner.online ? "dot-online" : "dot-offline"}`;
    text.textContent = !runner ? "No heartbeat yet" : `${runner.online ? "Online" : "Offline"} · seen ${timeAgo(runner.lastSeen)}`;
  }
  const title = VIEWS.find(([v]) => v === state.view);
  const pageTitle = $("#page-title");
  if (pageTitle && title) pageTitle.textContent = title[1];
  const account = $("#sidebar-account");
  if (state.user) {
    account.classList.remove("hidden");
    const displayName = state.user.name || state.user.email.split("@")[0];
    const initials = (displayName.match(/[A-Za-z0-9]/g) || ["U"]).slice(0, 2).join("").toUpperCase();
    $("#sidebar-user-name").textContent = displayName;
    $("#sidebar-user-email").textContent = state.user.email;
    $("#sidebar-avatar").textContent = initials;
    $("#popover-avatar").textContent = initials;
    $("#popover-name").textContent = displayName;
    $("#popover-email").textContent = state.user.email;
    $("#popover-verified").style.display = state.user.emailVerified === false ? "none" : "inline-block";
  } else {
    account.classList.add("hidden");
    $("#account-popover").classList.add("hidden");
    const trigger = $(".account-trigger");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  }
}

function statusPill(status) {
  return `<span class="pill pill-${esc(status)}">${esc(STATUS_LABEL[status] || status)}</span>`;
}

/* ---------- Auth ---------- */
function viewAuth() {
  const mode = state.authMode;
  const isLogin = mode === "login";
  const isRegister = mode === "register";
  const isForgot = mode === "forgot";
  const isReset = mode === "reset";
  const isVerify = mode === "verify";
  const field = (label, id, type, placeholder, autocomplete) =>
    `<label class="field">${label} <input id="${id}" type="${type}" autocomplete="${autocomplete || "off"}" placeholder="${placeholder}" /></label>`;
  const formHtml = isVerify ? `
      <div class="callout mt-16">${esc(state.notice || `We sent a verification link to ${state.pendingEmail || "your email"}. Open it to activate your account.`)}</div>
      <div class="row mt-16">
        <button class="btn btn-primary" data-action="resend-verify">Resend verification email</button>
        <button class="btn btn-ghost" data-action="auth-mode" data-mode="login">Back to sign in</button>
      </div>` : `
      <form id="auth-form" class="auth-form mt-16" onsubmit="return false">
        ${isRegister ? field("Name", "auth-name", "text", "Your name", "name") : ""}
        ${isReset ? "" : field("Email", "auth-email", "text", "you@example.com", "email")}
        ${isLogin ? field("Password", "auth-password", "password", "Password", "current-password") : ""}
        ${isRegister ? field("Password", "auth-password", "password", "At least 8 characters", "new-password") : ""}
        ${isForgot ? `<p class="hint">We will email a password reset link if an account exists for that address.</p>` : ""}
        ${isReset ? field("New password", "auth-password", "password", "At least 8 characters", "new-password") + field("Confirm password", "auth-password-2", "password", "Repeat new password", "new-password") : ""}
        <p id="auth-error" class="error-text">${esc(state.authError || "")}</p>
        <button class="btn btn-primary btn-lg btn-block" data-action="auth-submit">${isLogin ? "Sign in" : isRegister ? "Create account" : isForgot ? "Send reset link" : "Set new password"}</button>
        ${isLogin ? `<div class="row" style="justify-content:space-between"><button class="link-btn" data-action="auth-mode" data-mode="forgot">Forgot password?</button>${state.pendingEmail ? `<button class="link-btn" data-action="resend-verify">Resend verification</button>` : ""}</div>` : ""}
        ${isForgot || isReset ? `<button class="link-btn" data-action="auth-mode" data-mode="login">← Back to sign in</button>` : ""}
      </form>`;
  return `
    <div class="auth-layout">
      <section class="hero" style="margin:0">
        <div class="hero-kicker">Full-stack RSI optimization platform</div>
        <h1>Optimize GPU inference with measured, gate-approved successors.</h1>
        <p>Create an account to manage GPU servers, register models, run bounded recursive self-improvement campaigns and publish approved artifacts to Aliyun ACR.</p>
        <div class="feature-list">
          <div class="feature-item"><span class="feature-check">✓</span><div><strong>Verified accounts</strong><div class="hint">Email verification via Cloudflare Email Service, PBKDF2-SHA256 passwords, 30-day sessions and password reset links.</div></div></div>
          <div class="feature-item"><span class="feature-check">✓</span><div><strong>Dynamic GPU servers &amp; models</strong><div class="hint">Register RTX 5090 / SM120 servers and model checkpoints from the UI; the Railway runner receives allowlisted job configs only.</div></div></div>
          <div class="feature-item"><span class="feature-check">✓</span><div><strong>Fail-closed promotion gate</strong><div class="hint">&gt;3% gain, 99% paired-bootstrap lower bound, CV ≤10%, 5 AB/BA pairs and 64 exact tokens before any image is pushed.</div></div></div>
        </div>
      </section>
      <section class="card auth-panel">
        ${isReset || isForgot || isVerify ? "" : `<div class="auth-tabs">
          <button class="${isLogin ? "active" : ""}" data-action="auth-mode" data-mode="login">Sign in</button>
          <button class="${isRegister ? "active" : ""}" data-action="auth-mode" data-mode="register">Create account</button>
        </div>`}
        <h2>${isLogin ? "Welcome back" : isRegister ? "Create your account" : isForgot ? "Reset your password" : isReset ? "Choose a new password" : "Verify your email"}</h2>
        <p class="muted">${isLogin ? "Sign in to launch workflows and manage infrastructure." : isRegister ? "We will email you a verification link before your account becomes active." : isForgot ? "Enter your account email to receive a 30-minute reset link." : isReset ? "Your reset link is valid for 30 minutes." : "Click the link in your inbox to activate your account."}</p>
        ${state.notice && !isVerify ? `<div class="callout mt-16">${esc(state.notice)}</div>` : ""}
        ${formHtml}
        <div class="hint mt-16">Passwords are hashed before storage; session tokens stay in this browser. Emails are sent by <code>noreply@evolith.dev</code>.</div>
      </section>
    </div>`;
}

/* ---------- Overview ---------- */
function viewDashboard() {
  const ov = state.overview;
  const counts = ov?.counts || {};
  const runner = ov?.runner;
  const recent = ov?.recent || [];
  const hero = `
    <section class="hero">
      <div class="hero-kicker">Measurement-first recursive self-improvement</div>
      <h1>Optimize GPU inference with measured, gate-approved successors.</h1>
      <p>Observe the live workload, let the controller select exact targets by measured cost, independently verify every candidate, and publish to Aliyun ACR only when the promotion gate approves.</p>
      <div class="hero-actions">
        <button class="btn btn-primary" data-action="nav" data-view="launch">+ Launch workflow</button>
        <button class="btn" data-action="nav" data-view="jobs">View runs</button>
        <button class="btn btn-ghost" data-action="nav" data-view="guide">Read the gate rules</button>
      </div>
    </section>`;
  const active = (counts.queued || 0) + (counts.claimed || 0) + (counts.running || 0) + (counts.publishing || 0);
  const statCards = `
    <div class="grid cols-4">
      <div class="card stat">
        <div class="stat-top"><span class="stat-label">Total runs</span><span class="stat-icon">${ICONS.jobs}</span></div>
        <span class="stat-value">${counts.total || 0}</span>
        <span class="stat-sub">${counts.failed || 0} failed · ${counts.no_approved || 0} no approval</span>
      </div>
      <div class="card stat">
        <div class="stat-top"><span class="stat-label">Active now</span><span class="stat-icon accent">${ICONS.launch}</span></div>
        <span class="stat-value">${active}</span>
        <span class="stat-sub">${counts.queued || 0} queued · ${counts.running || 0} running</span>
      </div>
      <div class="card stat">
        <div class="stat-top"><span class="stat-label">Promoted &amp; published</span><span class="stat-icon ok">${ICONS.artifacts}</span></div>
        <span class="stat-value">${ov?.approved || 0}<span class="faint" style="font-size:17px;font-weight:600"> / ${ov?.published || 0}</span></span>
        <span class="stat-sub">approved / images pushed to ACR</span>
      </div>
      <div class="card stat">
        <div class="stat-top"><span class="stat-label">Railway runner</span><span class="stat-icon ${runner?.online ? "ok" : "warn"}">${ICONS.infrastructure}</span></div>
        <span class="stat-value" style="font-size:22px">${runner?.online ? "Online" : "Offline"}</span>
        <span class="stat-sub">${runner ? `${esc(runner.name)} · seen ${timeAgo(runner.lastSeen)}` : "no heartbeat yet"}</span>
      </div>
    </div>`;

  return `
    ${hero}
    ${statCards}
    <div class="grid cols-2 mt-16">
      <div class="card">
        <div class="card-title-row"><h2>Recent runs</h2><button class="btn btn-ghost btn-sm" data-action="nav" data-view="jobs">View all runs →</button></div>
        ${recent.length ? recentTable(recent) : `<div class="empty"><strong>No runs yet</strong>Launch a preflight check or an optimization workflow to get started.</div>`}
      </div>
      <div class="card">
        <div class="card-title-row"><h2>Platform status</h2></div>
        <div class="kv">
          <div class="kv-item"><div class="kv-label">Runner</div><div class="kv-value">${runner?.online ? "online" : "offline"}</div><div class="small muted">${runner ? `${esc(runner.name)} · ${esc(runner.repo || "")}` : "—"}</div></div>
          <div class="kv-item"><div class="kv-label">Runner servers</div><div class="kv-value">${esc((runner?.servers || []).join(", ") || "—")}</div><div class="small muted">models: ${esc((runner?.models || []).join(", ") || "—")}</div></div>
          <div class="kv-item"><div class="kv-label">ACR target</div><div class="kv-value" style="font-size:12px">${esc(state.meta?.acr || "not configured")}</div><div class="small muted">push only after promotion</div></div>
          <div class="kv-item"><div class="kv-label">Completion rate</div><div class="kv-value">${ov?.successRate ?? 0}%</div><div class="small muted">completed without failure</div></div>
        </div>
        <div class="mt-16 callout">Images are built and pushed to Aliyun ACR <strong>only</strong> when the promotion gate writes an <code>approved-*.json</code> artifact. A budget stop with no approval is a valid fail-closed result.</div>
      </div>
    </div>
    <div class="mt-16">${gateCard()}</div>`;
}

function recentTable(jobs) {
  return `<div class="table-wrap"><table>
    <thead><tr><th>Job</th><th>Target</th><th>Status</th><th>Updated</th></tr></thead>
    <tbody>${jobs.map((j) => `
      <tr data-action="select-job" data-id="${esc(j.id)}">
        <td class="id">${esc(j.id)}</td>
        <td>${esc(j.target)}</td>
        <td>${statusPill(j.status)}</td>
        <td class="muted small">${timeAgo(j.updatedAt)}</td>
      </tr>`).join("")}
    </tbody></table></div>`;
}

function gateCard() {
  const gate = state.meta?.gate || { min_gain_pct: 3, lower_bound_pct: 99, max_cv_pct: 10, model_pairs_min: 5, tokens_required: 64 };
  return `
    <div class="card">
      <div class="card-title-row"><h2>Promotion gate (trusted, non-evolvable infrastructure)</h2></div>
      <div class="kv">
        <div class="kv-item"><div class="kv-label">Minimum gain</div><div class="kv-value">&gt; ${esc(gate.min_gain_pct)}%</div></div>
        <div class="kv-item"><div class="kv-label">Paired bootstrap</div><div class="kv-value">${esc(gate.lower_bound_pct)}% one-sided lower bound</div></div>
        <div class="kv-item"><div class="kv-label">Timing stability</div><div class="kv-value">CV ≤ ${esc(gate.max_cv_pct)}%</div></div>
        <div class="kv-item"><div class="kv-label">Model verification</div><div class="kv-value">${esc(gate.model_pairs_min)} AB/BA pairs</div></div>
        <div class="kv-item"><div class="kv-label">Determinism</div><div class="kv-value">${esc(gate.tokens_required)} tokens exact</div></div>
      </div>
    </div>`;
}

/* ---------- Launch ---------- */
function optionCards(kind, items, current) {
  return `<div class="option-grid">${items.map((item) => `
    <label class="option-card ${item.id === current ? "selected" : ""}">
      <input type="radio" name="${kind}" value="${esc(item.id)}" ${item.id === current ? "checked" : ""} />
      <div class="option-title">${esc(item.label || item.id)}</div>
      <div class="option-desc">${esc(item.description || item.id)}</div>
    </label>`).join("")}</div>`;
}

function viewLaunch() {
  const meta = state.meta;
  if (!meta) return `<div class="empty">Loading configuration…</div>`;
  initLaunchDefaults();
  const form = state.launch;
  const selectedTarget = (meta.targets || []).find((t) => t.id === form.target);
  const serverInfo = (meta.servers || []).find((s) => s.id === form.server);
  const launchModels = serverInfo?.models?.length
    ? (meta.models || []).filter((m) => serverInfo.models.includes(m.id))
    : (meta.models || []);
  const selectedModel = (meta.models || []).find((m) => m.id === form.model);
  const selectedServer = (meta.servers || []).find((s) => s.id === form.server);
  const gate = meta.gate || {};
  const isPreflight = form.target === "preflight";
  return `
    <div class="page-head">
      <div><h1>New optimization workflow</h1><p>Five explicit stages: choose a model, choose a GPU server, choose an observed target, run bounded RSI optimization, and publish a derived image to Aliyun ACR only on promotion.</p></div>
    </div>
    <div class="launch-layout">
      <form id="launch-form" class="steps" onsubmit="return false">
        <div class="step-card">
          <div class="step-num">1</div>
          <div class="step-body">
            <div class="step-title">Select LLM model <span class="tag">${(meta.models || []).length} registered</span></div>
            <div class="step-desc">Choose from the registered model catalog. Checkpoints and runtime paths stay on the runner.</div>
            ${(launchModels.length ? launchModels : (meta.models || [])).length ? `
              <label class="field">Model
                <select id="launch-model" data-launch-field="model">
                  ${(launchModels.length ? launchModels : (meta.models || [])).map((m) => `<option value="${esc(m.id)}" ${m.id === form.model ? "selected" : ""}>${esc(m.label || m.id)}${m.builtin ? " (builtin)" : ""}</option>`).join("")}
                </select>
              </label>
              ${selectedModel?.description ? `<div class="callout mt-16">${esc(selectedModel.description)}</div>` : ""}
            ` : `<div class="empty"><strong>No models registered</strong>Register a model in Infrastructure first.</div>`}
            <div class="row mt-16"><button class="btn btn-ghost btn-sm" data-action="nav" data-view="infrastructure">Manage / register models →</button></div>
          </div>
        </div>
        <div class="step-card">
          <div class="step-num">2</div>
          <div class="step-body">
            <div class="step-title">Select GPU server <span class="tag">${(meta.servers || []).length} registered</span></div>
            <div class="step-desc">Choose from registered GPU servers. The Runner maps the allowlisted server name to its SSH host and paths.</div>
            ${(meta.servers || []).length ? `
              <label class="field">GPU server
                <select id="launch-server" data-launch-field="server">
                  ${(meta.servers || []).map((s) => `<option value="${esc(s.id)}" ${s.id === form.server ? "selected" : ""}>${esc(s.label || s.id)}${s.stored ? " (custom)" : " (builtin)"}</option>`).join("")}
                </select>
              </label>
              ${serverInfo?.description ? `<div class="callout mt-16">${esc(serverInfo.description)}</div>` : ""}
              ${serverInfo?.models?.length ? `<div class="hint mt-16">Supported models on this server: ${esc(serverInfo.models.join(", "))}</div>` : ""}
            ` : `<div class="empty"><strong>No GPU servers registered</strong>Add a GPU server in Infrastructure first.</div>`}
            <div class="row mt-16"><button class="btn btn-ghost btn-sm" data-action="nav" data-view="infrastructure">Add / manage GPU servers →</button></div>
          </div>
        </div>
        <div class="step-card">
          <div class="step-num">3</div>
          <div class="step-body">
            <div class="step-title">Set target</div>
            <div class="step-desc">Targets are capability families, not hardcoded shapes. The controller observes the workload and ranks exact contracts by measured cost.</div>
            ${optionCards("target", meta.targets || [], form.target)}
            ${selectedTarget ? `<div class="callout mt-16">${esc(selectedTarget.description || "")}</div>` : ""}
          </div>
        </div>
        <div class="step-card">
          <div class="step-num">4</div>
          <div class="step-body">
            <div class="step-title">RSI optimization budgets</div>
            <div class="step-desc">Bounded controller budgets: cycles, component evaluations, full-model promotions and wall time. Budget exhaustion without promotion is a valid stop.</div>
            <div class="budget-grid">
              <label class="field">Cycles <input id="budget-cycles" type="number" min="1" max="8" value="${esc(form.budgets.cycles)}" data-budget="cycles" /></label>
              <label class="field">Component evaluations <input id="budget-evals" type="number" min="1" max="64" value="${esc(form.budgets.evaluations)}" data-budget="evaluations" /></label>
              <label class="field">Model evaluations <input id="budget-model-evals" type="number" min="1" max="8" value="${esc(form.budgets.model_evaluations)}" data-budget="model_evaluations" /></label>
              <label class="field">Time budget (seconds) <input id="budget-time" type="number" min="60" max="7200" value="${esc(form.budgets.time_budget)}" data-budget="time_budget" /></label>
            </div>
            <div class="hint mt-16">Preflight ignores budgets and only validates runner/CLI/GPU reachability. Real optimization starts with small budgets to observe the gate quickly.</div>
          </div>
        </div>
        <div class="step-card">
          <div class="step-num">5</div>
          <div class="step-body">
            <div class="step-title">Output image to Aliyun ACR</div>
            <div class="step-desc">A derived image carrying the approved policy is built on the GPU server and pushed only after the promotion gate approves a successor.</div>
            <label class="toggle-row">
              <input id="publish-toggle" type="checkbox" ${form.publish ? "checked" : ""} />
              <span>
                <strong>Build and push approved artifact image</strong><br />
                <span class="hint">Registry: <code>${esc(meta.acr || "not configured")}</code> · fail-closed: no approved artifact → no push.</span>
              </span>
            </label>
          </div>
        </div>
      </form>
      <aside class="card summary-card">
        <div class="card-title-row"><h2>Run summary</h2><span class="pill pill-muted">draft</span></div>
        <div class="summary-list">
          <div class="summary-row"><span class="summary-key">Model</span><span class="summary-val">${esc(selectedModel?.label || form.model)}</span></div>
          <div class="summary-row"><span class="summary-key">GPU server</span><span class="summary-val">${esc(selectedServer?.label || form.server)}</span></div>
          <div class="summary-row"><span class="summary-key">Target</span><span class="summary-val">${esc(selectedTarget?.label || form.target)}</span></div>
          <div class="summary-row"><span class="summary-key">Budgets</span><span class="summary-val">${form.budgets.cycles}c · ${form.budgets.evaluations}e · ${form.budgets.model_evaluations}m · ${form.budgets.time_budget}s</span></div>
          <div class="summary-row"><span class="summary-key">Publish</span><span class="summary-val">${isPreflight ? "never (preflight)" : (form.publish ? "ACR on promotion" : "disabled")}</span></div>
          <div class="summary-row"><span class="summary-key">Gate</span><span class="summary-val">&gt; ${esc(gate.min_gain_pct)}% gain · ${esc(gate.lower_bound_pct)}% LB · CV ≤ ${esc(gate.max_cv_pct)}%</span></div>
        </div>
        <button class="btn btn-primary btn-lg btn-block" data-action="launch" ${state.user && (launchModels.length || (meta.models || []).length) && (meta.servers || []).length ? "" : "disabled"}>Launch workflow</button>
        <div class="hint mt-16">${!(launchModels.length || (meta.models || []).length) || !(meta.servers || []).length ? "Register at least one model and one GPU server in Infrastructure before launching." : isPreflight ? "Preflight performs no GPU optimization and never publishes an image." : "Runs asynchronously on the Railway sandbox; follow progress in Runs."}</div>
        <div class="callout mt-16">Secrets stay on the runner: the browser only selects allowlisted names.</div>
      </aside>
    </div>`;
}

/* ---------- Jobs ---------- */
function viewJobs() {
  return `
    <div class="page-head">
      <div><h1>Runs</h1><p>Inspect each workflow run, its bounded optimization progress, gate measurements, logs and artifacts.</p></div>
      <div class="row"><button class="btn btn-ghost" data-action="refresh">Refresh</button><button class="btn btn-primary" data-action="nav" data-view="launch">+ New workflow</button></div>
    </div>
    <div class="split">
      <div class="card">
        <div class="mb-12"><input id="job-search" type="text" placeholder="Search by id, model, target, status…" value="${esc(state.search)}" /></div>
        <div class="chip-row" id="job-filters"></div>
        <div class="job-list" id="job-list"></div>
      </div>
      <div class="card" id="job-detail"></div>
    </div>`;
}

function attachJobsView() {
  renderFilters();
  renderJobList();
  renderJobDetail();
}

function renderFilters() {
  const statuses = ["all", "queued", "running", "succeeded", "no_approved", "failed"];
  const el = $("#job-filters");
  if (!el) return;
  el.innerHTML = statuses.map((status) =>
    `<button class="chip ${state.jobFilter === status ? "active" : ""}" data-action="filter-status" data-status="${status}">${status === "all" ? `All (${state.jobs.length})` : status.replace("_", " ")}</button>`
  ).join("");
}

function filteredJobs() {
  const query = state.search.trim().toLowerCase();
  return state.jobs.filter((job) => {
    const matchesStatus = state.jobFilter === "all" || job.status === state.jobFilter ||
      (state.jobFilter === "running" && ["claimed", "running", "publishing"].includes(job.status));
    const haystack = `${job.id} ${job.model} ${job.server} ${job.target} ${job.status}`.toLowerCase();
    return matchesStatus && (!query || haystack.includes(query));
  });
}

function renderJobList() {
  const root = $("#job-list");
  if (!root) return;
  const jobs = filteredJobs();
  if (!jobs.length) {
    root.innerHTML = `<div class="empty"><strong>No matching runs</strong>Try another filter or launch a new workflow.</div>`;
    return;
  }
  root.innerHTML = jobs.map((job) => `
    <button class="job-item ${job.id === state.selectedJobId ? "selected" : ""}" data-action="select-job" data-id="${esc(job.id)}">
      <div class="job-item-top">
        <span class="job-item-id">${esc(job.id)}</span>
        ${statusPill(job.status)}
      </div>
      <div class="job-item-meta">${esc(job.target)} · ${esc(job.model)} · ${esc(job.server)}</div>
      <div class="job-item-meta">${timeAgo(job.updatedAt)}${job.publish ? " · publish" : ""}</div>
    </button>`).join("");
}

function progressSteps(job) {
  const status = job.status;
  const hasImage = Boolean(job.result?.image);
  const steps = [
    { label: "Queued", state: "pending" },
    { label: "Runner claimed", state: "pending" },
    { label: "Observe & search", state: "pending" },
    { label: "Verify & gate", state: "pending" },
    { label: hasImage ? "Image pushed" : "ACR publish", state: "pending" },
  ];
  const order = { queued: 0, claimed: 1, running: 2, publishing: 3, succeeded: 4, no_approved: 4, failed: 4 };
  const reached = order[status] ?? 0;
  steps.forEach((step, index) => {
    if (index < reached) step.state = "done";
    else if (index === reached) step.state = (status === "failed" ? "fail" : "active");
    if (status === "succeeded" || status === "no_approved") {
      step.state = index <= 3 ? "done" : "done";
      if (index === 4 && !hasImage) step.label = status === "no_approved" ? "Publish skipped (gate)" : "No image";
    }
    if (status === "publishing") {
      step.state = index <= 3 ? "done" : "active";
    }
    if (status === "running" && index === 3) step.state = "pending";
  });
  if (job.target === "preflight") {
    steps[2].label = "CLI & GPU check";
    steps[3].label = "Result";
    steps[4].label = "No image";
  }
  return `<div class="progress-steps">${steps.map((step) =>
    `<div class="progress-step ${step.state}"><span class="dot"></span>${esc(step.label)}</div>`).join("")}</div>`;
}

function renderJobDetail() {
  const root = $("#job-detail");
  if (!root) return;
  const job = selectedJob();
  if (!job) {
    root.innerHTML = `<div class="empty"><strong>Select a run</strong>Choose a run from the list to inspect its progress, gate result and logs.</div>`;
    return;
  }
  const result = job.result || null;
  const summary = result?.summary || null;
  const latest = summary?.latest_policy || null;
  const measurement = latest?.measurement || null;
  const events = (job.events || []).map((event) => {
    const isError = event.event === "error" || /error|failed/i.test(event.message || "");
    return `<span class="ts">${new Date(event.ts).toISOString().slice(11, 19)}</span> <span class="ev">[${esc(event.event)}]</span> <span class="${isError ? "msg-error" : ""}">${esc(event.message || "")}</span>`;
  }).join("\n") || "(no events yet)";

  const measurementBlock = latest ? `
    <div class="card compact mt-16">
      <div class="card-title-row">
        <h3>Promotion gate result</h3>
        <span class="${latest.approved ? "badge-approved" : "badge-rejected"}">${latest.approved ? "APPROVED" : (latest.approved === false ? "REJECTED" : "PENDING")}</span>
      </div>
      <div class="kv">
        <div class="kv-item"><div class="kv-label">Speedup</div><div class="kv-value">${measurement?.speedup ? `${Number(measurement.speedup).toFixed(3)}x` : "—"}</div></div>
        <div class="kv-item"><div class="kv-label">99% lower bound</div><div class="kv-value">${measurement?.lower_bound != null ? Number(measurement.lower_bound).toFixed(3) : "—"}</div></div>
        <div class="kv-item"><div class="kv-label">Accepted</div><div class="kv-value">${measurement?.accepted == null ? "—" : (measurement.accepted ? "yes" : "no")}</div></div>
        <div class="kv-item"><div class="kv-label">Tokens match</div><div class="kv-value">${latest.tokens_match == null ? "—" : (latest.tokens_match ? "64/64 exact" : "mismatch")}</div></div>
        <div class="kv-item"><div class="kv-label">AB/BA trials</div><div class="kv-value">${latest.trials ?? "—"}</div></div>
      </div>
    </div>` : "";

  const summaryBlock = summary ? `
    <div class="card compact mt-16">
      <div class="card-title-row"><h3>Run summary</h3></div>
      <div class="kv">
        <div class="kv-item"><div class="kv-label">Stop reason</div><div class="kv-value">${esc(summary.stop_reason || "—")}</div></div>
        <div class="kv-item"><div class="kv-label">Evaluations</div><div class="kv-value">${money(summary.evaluations)} / ${money(summary.model_evaluations)} model</div></div>
        <div class="kv-item"><div class="kv-label">Cycles</div><div class="kv-value">${money(summary.cycles)}</div></div>
        <div class="kv-item"><div class="kv-label">Elapsed</div><div class="kv-value">${summary.elapsed_sec != null ? `${Number(summary.elapsed_sec).toFixed(1)}s` : "—"}</div></div>
        <div class="kv-item"><div class="kv-label">Incumbent rules</div><div class="kv-value">${summary.incumbent?.rules ? summary.incumbent.rules.length : "—"}</div></div>
        <div class="kv-item"><div class="kv-label">Report run</div><div class="kv-value mono" style="font-size:12px">${esc(summary.run_id || "—")}</div></div>
      </div>
      ${summary.error ? `<div class="callout callout-warn mt-16">${esc(summary.error)}</div>` : ""}
    </div>` : "";

  const imageBlock = result?.image ? `
    <div class="card compact mt-16">
      <div class="card-title-row"><h3>Published image</h3><span class="badge-approved">ACR push complete</span></div>
      <div class="copy-row"><code>${esc(result.image)}</code><button class="btn btn-sm" data-action="copy" data-copy="${esc(result.image)}">Copy</button></div>
      <div class="hint mt-16">Built and pushed on the selected GPU server from the approved policy artifact.</div>
    </div>` : "";

  const policyBlock = result?.policy ? `
    <div class="card compact mt-16">
      <div class="card-title-row"><h3>Approved policy artifact</h3></div>
      <div class="json-box">${esc(JSON.stringify(result.policy, null, 2))}</div>
    </div>` : "";

  const rawResult = result && !summary ? `<div class="card compact mt-16"><div class="card-title-row"><h3>Result</h3></div><div class="json-box">${esc(JSON.stringify(result, null, 2))}</div></div>` : "";

  root.innerHTML = `
    <div class="card-title-row">
      <div class="row">
        <h2 style="margin:0">Run <span class="mono" style="color:var(--primary)">${esc(job.id)}</span></h2>
        ${statusPill(job.status)}
      </div>
      <div class="row">
        <button class="btn btn-sm btn-ghost" data-action="retry" data-id="${esc(job.id)}">Retry</button>
        <button class="btn btn-sm btn-danger" data-action="delete" data-id="${esc(job.id)}">Delete</button>
      </div>
    </div>
    ${progressSteps(job)}
    <div class="kv">
      <div class="kv-item"><div class="kv-label">Model</div><div class="kv-value">${esc(job.model)}</div></div>
      <div class="kv-item"><div class="kv-label">GPU server</div><div class="kv-value">${esc(job.server)}</div></div>
      <div class="kv-item"><div class="kv-label">Target</div><div class="kv-value">${esc(job.target)}</div></div>
      <div class="kv-item"><div class="kv-label">Publish</div><div class="kv-value">${job.publish ? "requested" : "disabled"}</div></div>
      <div class="kv-item"><div class="kv-label">Requested by</div><div class="kv-value small">${esc(job.createdBy || "—")}</div></div>
      <div class="kv-item"><div class="kv-label">Created</div><div class="kv-value small">${fmtTime(job.createdAt)}</div></div>
      <div class="kv-item"><div class="kv-label">Updated</div><div class="kv-value small">${fmtTime(job.updatedAt)}</div></div>
      <div class="kv-item"><div class="kv-label">Budgets</div><div class="kv-value small">${job.budgets ? `${job.budgets.cycles}c · ${job.budgets.evaluations}e · ${job.budgets.model_evaluations}m · ${job.budgets.time_budget}s` : "—"}</div></div>
    </div>
    ${job.error ? `<div class="callout callout-warn mt-16"><strong>Error:</strong> ${esc(job.error)}</div>` : ""}
    ${measurementBlock}
    ${summaryBlock}
    ${imageBlock}
    ${policyBlock}
    ${rawResult}
    <div class="card-title-row mt-16"><h3 style="margin:0">Event log</h3><span class="hint">${(job.events || []).length} events</span></div>
    <div class="log" id="job-log">${events}</div>`;
  const log = $("#job-log");
  if (log) log.scrollTop = log.scrollHeight;
}

/* ---------- Artifacts ---------- */
function viewArtifacts() {
  const approved = state.jobs.filter((j) => j.result?.approved === true);
  const trials = state.jobs.filter((j) => j.result?.summary?.latest_policy);
  const acr = state.meta?.acr || "not configured";
  return `
    <div class="page-head">
      <div><h1>Artifacts &amp; promotion trials</h1><p>Only gate-approved successors become artifacts. Rejected candidates remain visible with their measured gate values.</p></div>
    </div>
    <div class="card">
      <div class="card-title-row"><h2>Approved artifacts</h2><span class="pill ${approved.length ? "pill-approved" : "pill-muted"}">${approved.length} approved</span></div>
      ${approved.length ? `<div class="grid cols-2">${approved.map((job) => `
        <div class="card compact">
          <div class="card-title-row"><div><span class="mono" style="color:var(--primary);font-weight:700">${esc(job.id)}</span> <span class="muted small">${esc(job.model)} · ${esc(job.server)}</span></div>${statusPill(job.status)}</div>
          ${job.result?.image ? `<div class="copy-row"><code>${esc(job.result.image)}</code><button class="btn btn-sm" data-action="copy" data-copy="${esc(job.result.image)}">Copy</button></div>` : `<div class="hint">No image pushed for this run.</div>`}
          ${job.result?.policy ? `<div class="json-box mt-16">${esc(JSON.stringify(job.result.policy, null, 2))}</div>` : ""}
          <div class="row mt-16"><button class="btn btn-ghost btn-sm" data-action="select-job" data-id="${esc(job.id)}">Open run</button></div>
        </div>`).join("")}</div>`
        : `<div class="empty"><strong>No approved artifacts yet</strong>The promotion gate is fail-closed. An image is built and pushed to <code>${esc(acr)}</code> only when a successor beats the incumbent by the required 99% lower bound, with ≤10% CV and exact 64-token parity. A budget stop without approval is a valid result.</div>`}
    </div>
    <div class="card mt-16">
      <div class="card-title-row"><h2>Promotion trials</h2><span class="hint">measured gate outcomes from recent runs</span></div>
      ${trials.length ? `<div class="table-wrap"><table>
        <thead><tr><th>Run</th><th>Target</th><th>Outcome</th><th>Speedup</th><th>99% lower bound</th><th>Tokens</th><th>Trials</th><th>Stop reason</th></tr></thead>
        <tbody>${trials.map((job) => {
          const summary = job.result.summary;
          const latest = summary.latest_policy;
          const m = latest.measurement || {};
          return `<tr data-action="select-job" data-id="${esc(job.id)}">
            <td class="id">${esc(job.id)}</td>
            <td>${esc(job.target)}</td>
            <td><span class="${latest.approved ? "badge-approved" : "badge-rejected"}">${latest.approved ? "APPROVED" : (latest.approved === false ? "REJECTED" : "—")}</span></td>
            <td>${m.speedup != null ? `${Number(m.speedup).toFixed(3)}x` : "—"}</td>
            <td>${m.lower_bound != null ? Number(m.lower_bound).toFixed(3) : "—"}</td>
            <td>${latest.tokens_match == null ? "—" : (latest.tokens_match ? "64/64 exact" : "mismatch")}</td>
            <td>${latest.trials ?? "—"}</td>
            <td class="muted small">${esc(summary.stop_reason || "—")}</td>
          </tr>`;
        }).join("")}</tbody></table></div>`
        : `<div class="empty"><strong>No gate measurements recorded yet</strong>Run a real optimization target to see promotion trial metrics here.</div>`}
    </div>`;
}

/* ---------- Infrastructure ---------- */
function viewInfrastructure() {
  const meta = state.meta || {};
  const runner = state.overview?.runner;
  const servers = state.registry.servers || [];
  const models = state.registry.models || [];
  const modelsCatalog = meta.models || [];
  const modelPathInputs = modelsCatalog.map((m) => `
    <label class="field">${esc(m.label || m.id)} path <input type="text" data-server-model="${esc(m.id)}" placeholder="/models/${esc(m.id)}" /></label>
  `).join("");
  return `
    <div class="page-head">
      <div><h1>Infrastructure</h1><p>Manage the Railway sandbox runner, registered GPU servers and model catalog. Secrets (SSH keys, ACR password, runner token) never reach this page.</p></div>
      <div class="row"><button class="btn btn-ghost" data-action="refresh">Refresh</button></div>
    </div>
    <div class="grid cols-2">
      <div class="card">
        <div class="card-title-row"><h2>Railway sandbox runner</h2>${runner ? `<span class="pill ${runner.online ? "pill-online" : "pill-offline"}">${runner.online ? "online" : "offline"}</span>` : `<span class="pill pill-muted">no heartbeat</span>`}</div>
        ${runner ? `<div class="kv">
          <div class="kv-item"><div class="kv-label">Name</div><div class="kv-value">${esc(runner.name)}</div></div>
          <div class="kv-item"><div class="kv-label">Last heartbeat</div><div class="kv-value">${timeAgo(runner.lastSeen)}</div><div class="small muted">${fmtTime(runner.lastSeen)}</div></div>
          <div class="kv-item"><div class="kv-label">Repo path</div><div class="kv-value mono" style="font-size:12px">${esc(runner.repo || "—")}</div></div>
          <div class="kv-item"><div class="kv-label">Env servers</div><div class="kv-value">${esc((runner.servers || []).join(", ") || "—")}</div></div>
        </div>` : `<div class="empty"><strong>Runner has not checked in</strong>The Railway sandbox runner publishes a heartbeat every 10 seconds.</div>`}
        <div class="callout mt-16">The sandbox is CPU-only. Real GPU work runs over persistent SSH to the selected GPU server; new servers use the SSH key already installed on the runner.</div>
      </div>
      <div class="card">
        <div class="card-title-row"><h2>Aliyun ACR destination</h2></div>
        <div class="copy-row"><code>${esc(meta.acr || "not configured")}</code>${meta.acr ? `<button class="btn btn-sm" data-action="copy" data-copy="${esc(meta.acr)}">Copy</button>` : ""}</div>
        <div class="hint mt-16">After promotion, the runner builds a derived image on the GPU server (<code>FROM base_image</code> + approved policy manifest) and pushes a tag named after the run.</div>
      </div>
    </div>

    <div class="card mt-16">
      <div class="card-title-row"><h2>GPU server registry</h2><span class="hint">${servers.length} available</span></div>
      <div class="grid cols-2">
        ${servers.map((server) => {
          const cfg = server.config || server.runner || {};
          const runnerInfo = server.runner || null;
          const modelIds = server.models || Object.keys((cfg.models) || {});
          return `<div class="registry-card">
            <div class="registry-head">
              <div>
                <div class="registry-title">${esc(server.label || server.id)} <span class="tag ${server.stored ? "tag-custom" : ""}">${server.stored ? "custom" : "builtin"}</span></div>
                <div class="hint">${esc(server.description || "")}</div>
              </div>
              ${server.stored ? `<button class="btn btn-sm btn-danger" data-action="delete-server" data-id="${esc(server.id)}">Delete</button>` : ""}
            </div>
            <div class="registry-meta">
              <div>id: <b>${esc(server.id)}</b></div>
              <div>SSH: <b>${esc(cfg.remote || "—")}:${esc(cfg.port || 22)}</b></div>
              <div>Models: <b>${esc(modelIds.join(", ") || "—")}</b></div>
              ${cfg.remote_repo ? `<div>remote_repo: <b>${esc(cfg.remote_repo)}</b></div>` : ""}
              ${cfg.local_repo ? `<div>local_repo: <b>${esc(cfg.local_repo)}</b></div>` : ""}
              ${cfg.nccl_library ? `<div>NCCL: <b>${esc(cfg.nccl_library)}</b></div>` : ""}
              ${cfg.base_image ? `<div>base image: <b>${esc(cfg.base_image)}</b></div>` : ""}
              ${Object.keys(cfg.models || {}).length ? `<div>model paths: <b>${esc(Object.entries(cfg.models).map(([k, v]) => `${k} → ${v.model}`).join("; "))}</b></div>` : ""}
            </div>
          </div>`;
        }).join("") || `<div class="empty">No GPU servers registered yet. Add one below.</div>`}
      </div>
      <details class="mt-16">
        <summary style="cursor:pointer;font-weight:700;font-size:13px;color:var(--primary)">+ Add GPU server</summary>
        <form id="server-form" class="form-grid mt-16" onsubmit="return false">
          <label class="field">Server id <input id="srv-id" type="text" placeholder="bodesi-5090" /></label>
          <label class="field">Label <input id="srv-label" type="text" placeholder="bodesi-5090 (8x RTX 5090)" /></label>
          <label class="field wide">Description <input id="srv-description" type="text" placeholder="Hardware / runtime notes" /></label>
          <label class="field">SSH remote <input id="srv-remote" type="text" placeholder="bodesi@host.example" /></label>
          <label class="field">SSH port <input id="srv-port" type="number" min="1" max="65535" value="22" /></label>
          <label class="field">local_repo (runner) <input id="srv-local-repo" type="text" placeholder="/opt/runtime" /></label>
          <label class="field">remote_repo (GPU host) <input id="srv-remote-repo" type="text" placeholder="/home/user/evolith-web/runtime" /></label>
          <label class="field">NCCL library path <input id="srv-nccl" type="text" placeholder="/home/user/evolith-web/libnccl.so.2" /></label>
          <label class="field">Base image <input id="srv-base-image" type="text" value="scratch" /></label>
          <label class="field">Contracts per cycle <input id="srv-contracts" type="number" min="1" max="8" value="3" /></label>
          <label class="field">Model pairs <input id="srv-pairs" type="number" min="5" max="19" value="5" /></label>
          <div class="wide form-grid">${modelPathInputs || `<div class="hint">Register a model first, then add its checkpoint path here.</div>`}</div>
          <div class="wide row"><button class="btn btn-primary" data-action="add-server">Register GPU server</button><span class="hint">Only the allowlisted names and paths cross from the browser; SSH keys stay on the runner.</span></div>
        </form>
      </details>
    </div>

    <div class="grid cols-2 mt-16">
      <div class="card">
        <div class="card-title-row"><h2>Model registry</h2><span class="hint">${models.length} available</span></div>
        <div class="flow-list">
          ${models.map((m) => `<div class="registry-card">
            <div class="registry-head">
              <div><div class="registry-title">${esc(m.label || m.id)} ${m.builtin ? '<span class="tag">builtin</span>' : '<span class="tag tag-custom">custom</span>'}</div>
              <div class="mono faint small">${esc(m.id)}</div>
              <div class="hint mt-16">${esc(m.description || "")}</div></div>
              ${m.builtin ? "" : `<button class="btn btn-sm btn-danger" data-action="delete-model" data-id="${esc(m.id)}">Delete</button>`}
            </div>
          </div>`).join("") || `<div class="empty">No models registered</div>`}
        </div>
        <details class="mt-16">
          <summary style="cursor:pointer;font-weight:700;font-size:13px;color:var(--primary)">+ Register model</summary>
          <form id="model-form" class="form-grid mt-16" onsubmit="return false">
            <label class="field">Model id <input id="model-id" type="text" placeholder="model-id" /></label>
            <label class="field">Label <input id="model-label" type="text" placeholder="Model display name" /></label>
            <label class="field wide">Description <input id="model-description" type="text" placeholder="Runtime, sharding and gate notes" /></label>
            <div class="wide row"><button class="btn btn-primary" data-action="add-model">Register model</button></div>
          </form>
        </details>
      </div>
      <div class="card">
        <div class="card-title-row"><h2>Optimization targets</h2><span class="hint">capability families</span></div>
        <div class="flow-list">${(meta.targets || []).map((t) => `
          <div class="kv-item"><div class="option-title">${esc(t.label || t.id)}</div><div class="mono faint small">${esc(t.id)}</div><div class="option-desc mt-16">${esc(t.description || "")}</div></div>`).join("")}</div>
      </div>
    </div>`;
}

/* ---------- Guide ---------- */
function viewGuide() {
  const gate = state.meta?.gate || { min_gain_pct: 3, lower_bound_pct: 99, max_cv_pct: 10, model_pairs_min: 5, tokens_required: 64 };
  return `
    <div class="page-head"><div><h1>How Evolith works</h1><p>A self-directed, measurement-first optimizer. Correctness, independent measurement, budgets and fail-closed promotion are trusted infrastructure.</p></div></div>
    <div class="grid cols-2">
      <div class="card">
        <div class="card-title-row"><h2>End-to-end workflow</h2></div>
        <div class="flow-list">
          ${[
            ["Select LLM model", "Choose an allowlisted model. Checkpoints are resolved on the runner, never trusted from the browser."],
            ["Select GPU server", "Choose an allowlisted server name. The runner maps it to an SSH host and paths in its private environment."],
            ["Set target", "Pick a capability family, not a hardcoded shape. The controller observes the live workload and selects exact contracts by measured cost."],
            ["RSI optimize", "Within fixed cycle/evaluation/time budgets: observe, propose from strict parameter space, independently verify, and compare against the current approved incumbent."],
            ["Publish to Aliyun ACR", "Only a gate-approved successor produces an approved-*.json artifact. The runner then builds a derived image on the GPU server and pushes it to ACR."],
          ].map(([title, desc], index) => `
            <div class="flow-item"><div class="flow-num">${index + 1}</div><div><strong>${title}</strong><div class="hint">${desc}</div></div></div>`).join("")}
        </div>
      </div>
      <div class="card">
        <div class="card-title-row"><h2>Promotion rules</h2></div>
        <ul class="muted" style="margin:0;padding-left:18px;line-height:1.8">
          <li>One-sided ${esc(gate.lower_bound_pct)}% paired-bootstrap lower bound on speedup must exceed ${esc(gate.min_gain_pct)}%.</li>
          <li>Timing coefficient of variation must stay at or below ${esc(gate.max_cv_pct)}%.</li>
          <li>At least ${esc(gate.model_pairs_min)} interleaved AB/BA full-model pairs with ${esc(gate.tokens_required)}/64 exact greedy tokens.</li>
          <li>Compare against the current approved incumbent, not just the original native implementation.</li>
          <li>No approved artifact → status <code>no_approved</code>, nothing is pushed to ACR.</li>
          <li>Failed trials and lineage records are preserved; budgets and gates are never weakened to obtain a winner.</li>
        </ul>
        <div class="callout callout-warn mt-16">Microbenchmark wins are not deployment approval. Partial operator observation is not a whole-engine profile. Synthetic demos never authorize real measurements.</div>
      </div>
    </div>
    <div class="card mt-16">
      <div class="card-title-row"><h2>Platform components</h2></div>
      <div class="grid cols-3">
        <div class="kv-item"><div class="kv-label">Frontend</div><div class="kv-value">Cloudflare Pages</div><div class="hint">Static UI at <code>evolith.dev</code>, light theme, no framework build.</div></div>
        <div class="kv-item"><div class="kv-label">Control plane</div><div class="kv-value">Cloudflare Worker + Durable Object</div><div class="hint">Job allowlist, ordering, runner heartbeat, event log and artifact metadata.</div></div>
        <div class="kv-item"><div class="kv-label">Runtime</div><div class="kv-value">Railway sandbox runner</div><div class="hint">Polls the Worker, runs the bounded <code>evolith</code> CLI over SSH and reports streaming events.</div></div>
      </div>
    </div>`;
}

/* ---------- interactions ---------- */
async function finishAuth(data) {
  state.session = data.token;
  state.user = data.user;
  state.authError = "";
  localStorage.setItem("evolith_session", data.token);
  state.connected = true;
  await refreshAll(true);
  render(true);
}

async function authSubmit() {
  const email = ($("#auth-email")?.value || "").trim().toLowerCase();
  const password = $("#auth-password")?.value || "";
  const password2 = $("#auth-password-2")?.value || "";
  const name = ($("#auth-name")?.value || "").trim();
  const errorEl = $("#auth-error");
  const fail = (message) => {
    state.authError = message;
    if (errorEl) errorEl.textContent = message;
  };
  state.authError = "";
  if (state.authMode === "verify") return;
  if (state.authMode !== "reset" && !email) return fail("Email is required.");
  if (state.authMode !== "forgot" && !password) return fail("Password is required.");
  if ((state.authMode === "register" || state.authMode === "reset") && password.length < 8) {
    return fail("Password must be at least 8 characters.");
  }
  if (state.authMode === "reset" && password !== password2) {
    return fail("Passwords do not match.");
  }
  try {
    if (state.authMode === "register") {
      const data = await api("/api/auth/register", { method: "POST", body: { email, password, name } });
      state.authMode = "verify";
      state.pendingEmail = email;
      state.notice = data.email_sent
        ? `We sent a verification link to ${email}. Open it to activate your account.`
        : `Account created, but the verification email could not be sent (${data.email_error || "mail error"}). Use resend below.`;
      render(true);
      toast("Verification email sent");
      return;
    }
    if (state.authMode === "login") {
      const data = await api("/api/auth/login", { method: "POST", body: { email, password } });
      state.pendingEmail = "";
      state.notice = "";
      await finishAuth(data);
      toast("Signed in");
      return;
    }
    if (state.authMode === "forgot") {
      await api("/api/auth/forgot-password", { method: "POST", body: { email } });
      state.authMode = "login";
      state.notice = `If an account exists for ${email}, a password reset link has been sent.`;
      state.pendingEmail = email;
      render(true);
      toast("Reset email requested");
      return;
    }
    if (state.authMode === "reset") {
      await api("/api/auth/reset-password", { method: "POST", body: { token: state.resetToken, password } });
      state.resetToken = "";
      state.authMode = "login";
      state.notice = "Password updated. Sign in with your new password.";
      state.authError = "";
      history.replaceState({}, "", location.pathname + location.hash);
      render(true);
      toast("Password updated");
    }
  } catch (error) {
    let message = describeAuthError(error);
    if (error.message === "invalid_credentials") message = "Invalid email or password.";
    if (error.message === "email_exists") message = "An account with this email already exists.";
    if (error.message === "email_not_verified") {
      state.pendingEmail = email;
      message = "Your email is not verified yet. Open the link we sent, or request a new one below.";
      state.authError = message;
      render(true);
      const el = $("#auth-error");
      if (el) el.textContent = message;
      return;
    }
    if (error.message === "invalid_or_expired_token") message = "This link is invalid or has expired. Request a new one.";
    fail(message);
  }
}

document.addEventListener("click", async (event) => {
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;

  if (action === "nav") {
    go(target.dataset.view);
    return;
  }
  if (action === "auth-mode") {
    state.authMode = ["register", "forgot", "reset", "verify"].includes(target.dataset.mode) ? target.dataset.mode : "login";
    state.authError = "";
    state.notice = "";
    render(true);
    return;
  }
  if (action === "auth-submit") {
    await authSubmit();
    return;
  }
  if (action === "resend-verify") {
    const email = state.pendingEmail || ($("#auth-email")?.value || "").trim();
    if (!email) { toast("Enter your email first"); return; }
    try {
      const res = await api("/api/auth/resend-verification", { method: "POST", body: { email } });
      state.pendingEmail = email;
      state.notice = res.throttled
        ? "Please wait a moment before requesting another verification email."
        : res.email_sent === false ? `Could not send email: ${res.email_error || "mail error"}` : `Verification email sent to ${email}.`;
      render(true);
      toast(state.notice);
    } catch (error) {
      toast(`Resend failed: ${error.message}`);
    }
    return;
  }
  if (action === "toggle-account-menu") {
    event.stopPropagation();
    const popover = $("#account-popover");
    const open = popover.classList.toggle("hidden") === false;
    $(".account-trigger")?.setAttribute("aria-expanded", String(open));
    return;
  }
  if (action === "logout") {
    const oldSession = state.session;
    localStorage.removeItem("evolith_session");
    localStorage.removeItem("evolith_control_token");
    state.session = "";
    state.user = null;
    state.connected = false;
    state.overview = null;
    state.jobs = [];
    state.selectedJobId = null;
    state.authError = "";
    state.notice = "";
    state.authMode = "login";
    $("#account-popover")?.classList.add("hidden");
    render(true);
    toast("Signed out");
    if (oldSession) {
      fetch(`${API}/api/auth/logout`, {
        method: "POST",
        headers: { authorization: `Bearer ${oldSession}` },
      }).catch(() => {});
    }
    return;
  }
  if (action === "refresh") {
    await refreshAll(true);
    toast(state.connected ? "Refreshed" : (state.authError || "Not signed in"));
    return;
  }
  if (action === "launch") {
    await launchJob(target);
    return;
  }
  if (action === "add-model") {
    try {
      const created = await api("/api/models", {
        method: "POST",
        body: {
          id: $("#model-id")?.value || "",
          label: $("#model-label")?.value || "",
          description: $("#model-description")?.value || "",
        },
      });
      toast(`Registered model ${created.id}`);
      await refreshAll(true);
      render(true);
    } catch (error) {
      toast(`Register model failed: ${error.message}`);
    }
    return;
  }
  if (action === "delete-model") {
    if (!confirm(`Delete custom model ${target.dataset.id}?`)) return;
    try {
      await api(`/api/models/${target.dataset.id}`, { method: "DELETE" });
      toast("Model deleted");
      await refreshAll(true);
      render(true);
    } catch (error) {
      toast(`Delete model failed: ${error.message}`);
    }
    return;
  }
  if (action === "add-server") {
    try {
      const models = {};
      for (const input of document.querySelectorAll("[data-server-model]")) {
        const value = input.value.trim();
        if (value) models[input.dataset.serverModel] = { model: value };
      }
      const created = await api("/api/servers", {
        method: "POST",
        body: {
          id: $("#srv-id")?.value || "",
          label: $("#srv-label")?.value || "",
          description: $("#srv-description")?.value || "",
          remote: $("#srv-remote")?.value || "",
          port: Number($("#srv-port")?.value || 22),
          local_repo: $("#srv-local-repo")?.value || "",
          remote_repo: $("#srv-remote-repo")?.value || "",
          nccl_library: $("#srv-nccl")?.value || "",
          base_image: $("#srv-base-image")?.value || "scratch",
          contracts_per_cycle: Number($("#srv-contracts")?.value || 3),
          model_pairs: Number($("#srv-pairs")?.value || 5),
          models,
        },
      });
      toast(`Registered server ${created.id}`);
      await refreshAll(true);
      render(true);
    } catch (error) {
      toast(`Register server failed: ${error.message}`);
    }
    return;
  }
  if (action === "delete-server") {
    if (!confirm(`Delete custom server ${target.dataset.id}?`)) return;
    try {
      await api(`/api/servers/${target.dataset.id}`, { method: "DELETE" });
      toast("Server deleted");
      await refreshAll(true);
      render(true);
    } catch (error) {
      toast(`Delete server failed: ${error.message}`);
    }
    return;
  }
  if (action === "select-job") {
    state.selectedJobId = target.dataset.id;
    go("jobs");
    return;
  }
  if (action === "filter-status") {
    state.jobFilter = target.dataset.status;
    renderFilters();
    renderJobList();
    return;
  }
  if (action === "retry") {
    try {
      const created = await api(`/api/jobs/${target.dataset.id}/retry`, { method: "POST" });
      toast(`Queued retry ${created.id}`);
      state.selectedJobId = created.id;
      await refreshAll(true);
      go("jobs");
    } catch (error) {
      toast(`Retry failed: ${error.message}`);
    }
    return;
  }
  if (action === "delete") {
    if (!confirm(`Delete run ${target.dataset.id}? This removes its record from the control plane.`)) return;
    try {
      await api(`/api/jobs/${target.dataset.id}`, { method: "DELETE" });
      if (state.selectedJobId === target.dataset.id) state.selectedJobId = null;
      toast("Run deleted");
      await refreshAll(true);
    } catch (error) {
      toast(`Delete failed: ${error.message}`);
    }
    return;
  }
  if (action === "copy") {
    try {
      await navigator.clipboard.writeText(target.dataset.copy || "");
      toast("Copied");
    } catch {
      toast("Clipboard unavailable");
    }
  }
});

document.addEventListener("click", (event) => {
  const popover = $("#account-popover");
  if (!popover || popover.classList.contains("hidden")) return;
  if (event.target.closest("#sidebar-account")) return;
  popover.classList.add("hidden");
  $(".account-trigger")?.setAttribute("aria-expanded", "false");
});

document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  const popover = $("#account-popover");
  if (popover && !popover.classList.contains("hidden")) {
    popover.classList.add("hidden");
    $(".account-trigger")?.setAttribute("aria-expanded", "false");
  }
});

document.addEventListener("change", (event) => {
  const el = event.target;
  if (el.dataset.launchField) {
    state.launch[el.dataset.launchField] = el.value;
    render(true);
    return;
  }
  if (el.name === "target") {
    state.launch.target = el.value;
    render(true);
    return;
  }
  if (el.id === "publish-toggle") {
    state.launch.publish = el.checked;
    return;
  }
  if (el.dataset.budget) {
    state.launch.budgets[el.dataset.budget] = Number(el.value) || 0;
  }
});

document.addEventListener("input", (event) => {
  const el = event.target;
  if (el.id === "job-search") {
    state.search = el.value;
    renderJobList();
    return;
  }
  if (el.dataset.budget) {
    state.launch.budgets[el.dataset.budget] = Number(el.value) || 0;
  }
});

async function launchJob(button) {
  if (!state.user) {
    toast("Sign in before launching a workflow");
    return;
  }
  button.disabled = true;
  try {
    const form = state.launch;
    const created = await api("/api/jobs", {
      method: "POST",
      body: {
        model: form.model,
        server: form.server,
        target: form.target,
        publish: form.publish === true,
        budgets: {
          cycles: Number(form.budgets.cycles),
          evaluations: Number(form.budgets.evaluations),
          model_evaluations: Number(form.budgets.model_evaluations),
          time_budget: Number(form.budgets.time_budget),
        },
      },
    });
    toast(`Queued run ${created.id}`);
    state.selectedJobId = created.id;
    await refreshAll(true);
    go("jobs");
  } catch (error) {
    toast(`Launch failed: ${error.message}`);
    button.disabled = false;
  }
}

window.addEventListener("hashchange", () => {
  const view = location.hash.slice(1);
  if (VIEWS.some(([v]) => v === view) && view !== state.view) {
    state.view = view;
    render(true);
  }
});

(async function init() {
  const params = new URLSearchParams(location.search);
  const verifyToken = params.get("verify");
  const resetToken = params.get("reset");
  if (resetToken) {
    state.authMode = "reset";
    state.resetToken = resetToken;
  }
  if (verifyToken) {
    state.verifyToken = verifyToken;
    try {
      const data = await api("/api/auth/verify", { method: "POST", body: { token: verifyToken } });
      history.replaceState({}, "", location.pathname + location.hash);
      await finishAuth(data);
      toast("Email verified — welcome to Evolith");
    } catch (error) {
      history.replaceState({}, "", location.pathname + location.hash);
      state.authMode = "login";
      state.authError = error.message === "invalid_or_expired_token"
        ? "This verification link is invalid or expired. Sign in to request a new one."
        : describeAuthError(error);
      await refreshAll(true);
    }
    setInterval(() => {
      if (!document.hidden) refreshAll();
    }, 4000);
    return;
  }
  if (state.session) {
    try {
      const me = await api("/api/auth/me");
      state.user = me.user;
    } catch {
      localStorage.removeItem("evolith_session");
      state.session = "";
      state.user = null;
    }
  }
  await refreshAll(true);
  setInterval(() => {
    if (!document.hidden) refreshAll();
  }, 4000);
})();
