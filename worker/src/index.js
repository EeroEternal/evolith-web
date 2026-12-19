import { DurableObject } from "cloudflare:workers";

const MAX_EVENTS = 200;
const SESSION_DAYS = 30;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ID_RE = /^[a-z0-9][a-z0-9._-]{1,39}$/;
const REMOTE_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/;
const PATH_RE = /^\/[A-Za-z0-9._/@:-]+$/;

function json(data, status = 200) {
  return Response.json(data, { status });
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

const enc = new TextEncoder();
function bytesToB64(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)));
}
function b64ToBytes(value) {
  return Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
}
function randomHex(bytes = 32) {
  const arr = crypto.getRandomValues(new Uint8Array(bytes));
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashPassword(password, saltB64) {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: b64ToBytes(saltB64), iterations: 100000, hash: "SHA-256" },
    key,
    256,
  );
  return bytesToB64(bits);
}

function publicOrigin(env) {
  return (env.EVOLITH_PUBLIC_URL || "https://evolith.dev").replace(/\/$/, "");
}

async function sendMail(env, { to, subject, text, html }) {
  if (!env.EMAIL) return { ok: false, error: "email_binding_missing" };
  const from = env.EVOLITH_EMAIL_FROM || "noreply@evolith.dev";
  try {
    await env.EMAIL.send({ to, from, subject, text, html });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function mailLayout(title, intro, link, code, footer) {
  return `<div style="font-family:Inter,-apple-system,'Segoe UI',Roboto,sans-serif;background:#f4f7fb;padding:32px 16px;">
  <div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
    <div style="background:linear-gradient(120deg,#0f766e,#14b8a6);padding:20px 24px;color:#fff;font-weight:800;letter-spacing:.04em;font-size:16px;">EVOLITH<span style="opacity:.7">.dev</span></div>
    <div style="padding:26px 24px;color:#0f1e33;font-size:14px;line-height:1.65;">
      <h2 style="margin:0 0 10px;font-size:18px;color:#0f1e33;">${title}</h2>
      <p style="margin:0 0 18px;color:#475569;">${intro}</p>
      <p style="margin:0 0 20px;"><a href="${link}" style="display:inline-block;background:#0f766e;color:#fff;text-decoration:none;padding:11px 18px;border-radius:9px;font-weight:700;">${title}</a></p>
      <p style="margin:0 0 8px;color:#64748b;font-size:12px;">Or paste this link into your browser:</p>
      <p style="margin:0 0 16px;word-break:break-all;font-size:12px;color:#334155;"><a href="${link}" style="color:#0f766e;">${link}</a></p>
      ${code ? `<p style="margin:0 0 8px;color:#64748b;font-size:12px;">Verification code: <strong style="color:#0f1e33;font-size:15px;letter-spacing:.08em;">${code}</strong></p>` : ""}
      <p style="margin:18px 0 0;color:#94a3b8;font-size:12px;">${footer}</p>
    </div>
  </div></div>`;
}

async function issueEmailToken(ops, { kind, user, expiresInMs }) {
  const raw = randomHex(32);
  const tokenHash = await sha256Hex(raw);
  await ops.createEmailToken({ kind, tokenHash, userId: user.id, email: user.email, expiresAt: Date.now() + expiresInMs });
  return raw;
}

async function sendVerificationEmail(env, ops, user) {
  const token = await issueEmailToken(ops, { kind: "verify", user, expiresInMs: 24 * 3600 * 1000 });
  const link = `${publicOrigin(env)}/?verify=${token}`;
  return sendMail(env, {
    to: user.email,
    subject: "Verify your Evolith account",
    text: `Verify your Evolith account: ${link}\n\nThis link expires in 24 hours. If you did not create an account, ignore this email.`,
    html: mailLayout("Verify your email", "Confirm your email address to activate your Evolith platform account.", link, token, "This link expires in 24 hours. If you did not create this account, ignore this email."),
  });
}

async function sendPasswordResetEmail(env, ops, user) {
  const token = await issueEmailToken(ops, { kind: "reset", user, expiresInMs: 30 * 60 * 1000 });
  const link = `${publicOrigin(env)}/?reset=${token}`;
  return sendMail(env, {
    to: user.email,
    subject: "Reset your Evolith password",
    text: `Reset your Evolith password: ${link}\n\nThis link expires in 30 minutes. If you did not request this, ignore this email.`,
    html: mailLayout("Reset your password", "Use this link to choose a new password for your Evolith account.", link, token, "This link expires in 30 minutes. If you did not request a reset, ignore this email."),
  });
}

function parseList(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    name: user.name || "",
    emailVerified: user.emailVerified !== false,
    createdAt: user.createdAt,
  };
}

function publicServer(server, stored) {
  return {
    id: server.id,
    label: server.label || server.id,
    description: server.description || "",
    models: server.models ? Object.keys(server.models) : (server.models_list || []),
    stored,
    config: stored ? server : undefined,
  };
}

function metaGate() {
  return { min_gain_pct: 3, lower_bound_pct: 99, max_cv_pct: 10, model_pairs_min: 5, tokens_required: 64 };
}

async function mergedMeta(env, ops) {
  const storedModels = await ops.listStoredModels();
  const models = parseList(env.EVOLITH_MODELS).map((m) => ({ ...m, builtin: true }));
  for (const m of storedModels) {
    const existing = models.findIndex((x) => x.id === m.id);
    if (existing >= 0) models[existing] = { ...m, builtin: true };
    else models.push({ id: m.id, label: m.label || m.id, description: m.description || "", builtin: false });
  }
  const storedServers = await ops.listStoredServers();
  const servers = parseList(env.EVOLITH_SERVERS).map((s) => ({
    id: s.id, label: s.label || s.id, description: s.description || "", models: s.models || [], stored: false,
  }));
  for (const s of storedServers) {
    const summary = publicServer(s, true);
    const index = servers.findIndex((x) => x.id === s.id);
    if (index >= 0) servers[index] = { ...servers[index], ...summary };
    else servers.push(summary);
  }
  return {
    models,
    servers,
    targets: parseList(env.EVOLITH_TARGETS),
    acr: env.EVOLITH_ACR_PUBLIC || "",
    gate: metaGate(),
  };
}

function auth(req, expected, header) {
  if (!expected) return json({ error: "server_token_not_configured" }, 503);
  if (!safeEqual(req.headers.get(header) || "", expected)) {
    return json({ error: "unauthorized" }, 401);
  }
  return null;
}

async function currentAuth(req, env, ops) {
  const header = req.headers.get("authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  const token = header.slice(7).trim();
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const session = await ops.getSession(tokenHash);
  if (!session) return null;
  const user = await ops.getUser(session.userId);
  if (!user) return null;
  return { user: publicUser(user), tokenHash };
}

async function requireUser(req, env, ops) {
  const result = await currentAuth(req, env, ops);
  if (!result) return { denied: json({ error: "unauthorized" }, 401) };
  return result;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validateJob(body, env, meta) {
  if (!body || typeof body !== "object") return { error: "body must be a JSON object" };
  const model = String(body.model || "");
  const server = String(body.server || "");
  const target = String(body.target || "");
  if (!meta.models.some((x) => x.id === model)) return { error: "unknown model" };
  if (!meta.servers.some((x) => x.id === server)) return { error: "unknown server" };
  if (!meta.targets.some((x) => x.id === target)) return { error: "unknown target" };
  const b = body.budgets && typeof body.budgets === "object" ? body.budgets : {};
  return {
    job: {
      model,
      server,
      target,
      createdBy: String(body.createdBy || ""),
      publish: body.publish === true,
      budgets: {
        cycles: clampInt(b.cycles, 1, 8, 2),
        evaluations: clampInt(b.evaluations, 1, 64, 18),
        model_evaluations: clampInt(b.model_evaluations, 1, 8, 2),
        time_budget: clampInt(b.time_budget, 60, 7200, 2400),
      },
    },
  };
}

function validateServerInput(body, meta) {
  if (!body || typeof body !== "object") return { error: "invalid body" };
  const id = String(body.id || "").trim().toLowerCase();
  if (!ID_RE.test(id)) return { error: "id must be 2-40 chars [a-z0-9._-]" };
  const label = String(body.label || id).trim().slice(0, 80);
  const description = String(body.description || "").trim().slice(0, 300);
  const remote = String(body.remote || "").trim();
  if (!REMOTE_RE.test(remote)) return { error: "remote must be user@host" };
  const port = clampInt(body.port, 1, 65535, 22);
  const fields = {};
  for (const key of ["local_repo", "remote_repo", "nccl_library"]) {
    const value = String(body[key] || "").trim();
    if (!PATH_RE.test(value)) return { error: `${key} must be an absolute path without spaces` };
    fields[key] = value;
  }
  const baseImage = String(body.base_image || "scratch").trim();
  if (!/^[A-Za-z0-9._/@:-]+$/.test(baseImage)) return { error: "base_image is invalid" };
  const modelPaths = body.models && typeof body.models === "object" ? body.models : {};
  const models = {};
  for (const [modelId, value] of Object.entries(modelPaths)) {
    const path = String(typeof value === "string" ? value : value?.model || "").trim();
    if (!path) continue;
    if (!meta.models.some((m) => m.id === modelId)) return { error: `unknown model in server mapping: ${modelId}` };
    if (!PATH_RE.test(path)) return { error: `model path for ${modelId} must be an absolute path` };
    models[modelId] = { model: path };
  }
  if (!Object.keys(models).length) return { error: "at least one model path is required" };
  const controlPath = String(body.control_path || "/tmp/evolith-ssh.sock").trim();
  if (!PATH_RE.test(controlPath)) return { error: "control_path must be an absolute path" };
  return {
    server: {
      id, label, description, remote, port,
      ...fields,
      base_image: baseImage,
      control_path: controlPath,
      contracts_per_cycle: clampInt(body.contracts_per_cycle, 1, 8, 3),
      model_pairs: clampInt(body.model_pairs, 5, 19, 5),
      models,
      updatedAt: Date.now(),
    },
  };
}

function validateModelInput(body) {
  if (!body || typeof body !== "object") return { error: "invalid body" };
  const id = String(body.id || "").trim().toLowerCase();
  if (!ID_RE.test(id)) return { error: "id must be 2-40 chars [a-z0-9._-]" };
  const label = String(body.label || id).trim().slice(0, 100);
  const description = String(body.description || "").trim().slice(0, 400);
  return { model: { id, label, description } };
}

function summarize(job) {
  return {
    id: job.id,
    model: job.model,
    server: job.server,
    target: job.target,
    publish: job.publish,
    budgets: job.budgets,
    createdBy: job.createdBy || "",
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    events: job.events,
    result: job.result || null,
    error: job.error || "",
  };
}

export class JobBoard extends DurableObject {
  // ---- jobs ----
  async createJob(input) {
    const id = crypto.randomUUID().slice(0, 8);
    const now = Date.now();
    const job = {
      ...input,
      id,
      status: "queued",
      createdAt: now,
      updatedAt: now,
      events: [{ ts: now, event: "queued", message: "job accepted" }],
    };
    await this.ctx.storage.put(`job:${id}`, job);
    return summarize(job);
  }

  async listJobs() {
    const stored = await this.ctx.storage.list({ prefix: "job:" });
    return [...stored.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 100)
      .map(summarize);
  }

  async getJob(id) {
    const job = await this.ctx.storage.get(`job:${id}`);
    return job ? summarize(job) : null;
  }

  async claimJob(runner) {
    // shortcut: a claimed job never requeues if the runner dies; add a lease/heartbeat before multi-runner use
    const stored = await this.ctx.storage.list({ prefix: "job:" });
    const next = [...stored.values()]
      .filter((job) => job.status === "queued")
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    if (!next) return null;
    const now = Date.now();
    next.status = "claimed";
    next.runner = String(runner || "unknown").slice(0, 80);
    next.claimedAt = now;
    next.updatedAt = now;
    next.events = [...(next.events || []), { ts: now, event: "claimed", message: `claimed by ${next.runner}` }].slice(-MAX_EVENTS);
    await this.ctx.storage.put(`job:${next.id}`, next);
    return summarize(next);
  }

  async removeJob(id) {
    await this.ctx.storage.delete(`job:${id}`);
    return { deleted: true };
  }

  async addEvent(id, payload) {
    const job = await this.ctx.storage.get(`job:${id}`);
    if (!job) return null;
    const now = Date.now();
    const event = String(payload.event || "log").slice(0, 40);
    const message = String(payload.message || "").slice(0, 4000);
    const allowedStatus = new Set(["running", "publishing", "succeeded", "no_approved", "failed"]);
    if (payload.status && allowedStatus.has(payload.status)) job.status = payload.status;
    if (payload.status === "running" && !job.startedAt) job.startedAt = now;
    if (payload.result && typeof payload.result === "object") job.result = payload.result;
    if (payload.error) job.error = String(payload.error).slice(0, 4000);
    if (message || payload.status) {
      job.events = [...(job.events || []), { ts: now, event, message, status: payload.status || "" }].slice(-MAX_EVENTS);
    }
    job.updatedAt = now;
    await this.ctx.storage.put(`job:${id}`, job);
    return summarize(job);
  }

  // ---- runner heartbeat ----
  async setRunner(payload) {
    const runner = {
      name: String(payload.name || "runner").slice(0, 80),
      servers: Array.isArray(payload.servers) ? payload.servers.map(String).slice(0, 32) : [],
      models: Array.isArray(payload.models) ? payload.models.map(String).slice(0, 32) : [],
      server_details: Array.isArray(payload.server_details) ? payload.server_details.slice(0, 16) : [],
      repo: String(payload.repo || "").slice(0, 200),
      lastSeen: Date.now(),
    };
    await this.ctx.storage.put("runner", runner);
    return runner;
  }

  async getRunner() {
    return (await this.ctx.storage.get("runner")) || null;
  }

  // ---- users & sessions ----
  async createUser({ email, name, passwordHash, salt }) {
    const normalized = String(email || "").toLowerCase();
    if (await this.ctx.storage.get(`email:${normalized}`)) return { error: "email_exists" };
    const id = crypto.randomUUID().slice(0, 8);
    const user = { id, email: normalized, name: String(name || ""), passwordHash, salt, emailVerified: false, createdAt: Date.now() };
    await this.ctx.storage.put(`user:${id}`, user);
    await this.ctx.storage.put(`email:${normalized}`, id);
    return { user: publicUser(user) };
  }

  async getUserByEmail(email) {
    const id = await this.ctx.storage.get(`email:${String(email || "").toLowerCase()}`);
    if (!id) return null;
    return (await this.ctx.storage.get(`user:${id}`)) || null;
  }

  async getUser(id) {
    return (await this.ctx.storage.get(`user:${id}`)) || null;
  }

  async listUsers() {
    const stored = await this.ctx.storage.list({ prefix: "user:" });
    return [...stored.values()].sort((a, b) => a.createdAt - b.createdAt).map(publicUser);
  }

  async deleteUser(id) {
    const user = await this.ctx.storage.get(`user:${id}`);
    if (!user) return { deleted: false };
    await this.ctx.storage.delete(`user:${id}`);
    await this.ctx.storage.delete(`email:${user.email}`);
    return { deleted: true };
  }

  async updateUser(id, patch) {
    const user = await this.ctx.storage.get(`user:${id}`);
    if (!user) return null;
    const allowed = ["name", "passwordHash", "salt", "emailVerified"];
    for (const key of allowed) {
      if (patch[key] !== undefined) user[key] = patch[key];
    }
    await this.ctx.storage.put(`user:${id}`, user);
    return publicUser(user);
  }

  async createEmailToken({ kind, tokenHash, userId, email, expiresAt }) {
    await this.ctx.storage.put(`emailtoken:${kind}:${tokenHash}`, { kind, userId, email, expiresAt });
    return { ok: true };
  }

  async getEmailToken(kind, tokenHash) {
    const token = await this.ctx.storage.get(`emailtoken:${kind}:${tokenHash}`);
    if (!token) return null;
    if (token.expiresAt < Date.now()) {
      await this.ctx.storage.delete(`emailtoken:${kind}:${tokenHash}`);
      return null;
    }
    return token;
  }

  async deleteEmailToken(kind, tokenHash) {
    await this.ctx.storage.delete(`emailtoken:${kind}:${tokenHash}`);
    return { ok: true };
  }

  async deleteSessionsForUser(userId) {
    const sessions = await this.ctx.storage.list({ prefix: "session:" });
    for (const [key, session] of sessions) {
      if (session.userId === userId) await this.ctx.storage.delete(key);
    }
    return { ok: true };
  }

  async allowEmail(email, cooldownSeconds = 30) {
    const key = `mailcooldown:${String(email || "").toLowerCase()}`;
    const last = await this.ctx.storage.get(key);
    const now = Date.now();
    if (last && now - last < cooldownSeconds * 1000) return false;
    await this.ctx.storage.put(key, now);
    return true;
  }

  async createSession({ tokenHash, userId, expiresAt }) {
    await this.ctx.storage.put(`session:${tokenHash}`, { userId, expiresAt });
    return { ok: true };
  }

  async getSession(tokenHash) {
    const session = await this.ctx.storage.get(`session:${tokenHash}`);
    if (!session) return null;
    if (session.expiresAt < Date.now()) {
      await this.ctx.storage.delete(`session:${tokenHash}`);
      return null;
    }
    return session;
  }

  async deleteSession(tokenHash) {
    await this.ctx.storage.delete(`session:${tokenHash}`);
    return { ok: true };
  }

  // ---- dynamic models & servers ----
  async saveModel(model) {
    await this.ctx.storage.put(`model:${model.id}`, model);
    return model;
  }

  async listStoredModels() {
    const stored = await this.ctx.storage.list({ prefix: "model:" });
    return [...stored.values()];
  }

  async deleteModel(id) {
    await this.ctx.storage.delete(`model:${id}`);
    return { deleted: true };
  }

  async saveServer(server) {
    await this.ctx.storage.put(`server:${server.id}`, server);
    return server;
  }

  async listStoredServers() {
    const stored = await this.ctx.storage.list({ prefix: "server:" });
    return [...stored.values()];
  }

  async getServer(id) {
    return (await this.ctx.storage.get(`server:${id}`)) || null;
  }

  async deleteServer(id) {
    await this.ctx.storage.delete(`server:${id}`);
    return { deleted: true };
  }
}

function corsHeaders(req, env) {
  const allowed = (env.EVOLITH_ALLOWED_ORIGIN || "https://evolith.dev").split(",").map((s) => s.trim());
  const origin = req.headers.get("origin") || "";
  const allow = allowed.includes(origin) ? origin : "";
  return {
    ...(allow ? { "access-control-allow-origin": allow } : {}),
    "access-control-allow-headers": "content-type, authorization, x-runner-token",
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    "access-control-max-age": "600",
    vary: "origin",
  };
}

function withCors(req, env, response) {
  const merged = new Response(response.body, response);
  for (const [k, v] of Object.entries(corsHeaders(req, env))) merged.headers.set(k, v);
  return merged;
}

function stub(env) {
  // shortcut: existing DO instances keep old code across deploys; bump the name suffix when changing JobBoard methods
  return env.JOBS.get(env.JOBS.idFromName("global-v3"));
}

function opsStub(env) {
  // new DO instance created after this deploy, so it runs the latest JobBoard code
  return env.JOBS.get(env.JOBS.idFromName("ops-v3"));
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return withCors(req, env, new Response(null, { status: 204 }));
    const url = new URL(req.url);
    const path = url.pathname;
    const board = stub(env);
    const ops = opsStub(env);

    let res;
    try {
      res = await route(req, env, board, ops, path);
    } catch (err) {
      res = json({ error: "internal_error", detail: String(err?.message || err) }, 500);
    }
    return withCors(req, env, res);
  },
};

async function route(req, env, board, ops, path) {
  if (req.method === "GET" && path === "/api/health") {
    return json({ ok: true, service: "evolith-api" });
  }
  if (req.method === "GET" && path === "/api/meta") {
    return json(await mergedMeta(env, ops));
  }

  // ---- runner routes ----
  const runnerClaim = path === "/api/runner/claim" && req.method === "POST";
  const runnerHeartbeat = path === "/api/runner/heartbeat" && req.method === "POST";
  const runnerEventMatch = path.match(/^\/api\/runner\/jobs\/([a-f0-9-]{1,64})\/events$/);
  const runnerEvent = runnerEventMatch && req.method === "POST";
  if (runnerClaim || runnerHeartbeat || runnerEvent) {
    const denied = auth(req, env.RUNNER_TOKEN, "x-runner-token");
    if (denied) return denied;
    if (runnerHeartbeat) {
      let body = {};
      try { body = await req.json(); } catch { body = {}; }
      const runner = await ops.setRunner(body);
      return json({ ok: true, runner });
    }
    if (runnerClaim) {
      let body = {};
      try { body = await req.json(); } catch { body = {}; }
      const job = await board.claimJob(body.runner || "runner");
      if (!job) return new Response(null, { status: 204 });
      const serverConfig = await ops.getServer(job.server);
      return json({ job: { ...job, server_config: serverConfig || null } });
    }
    const id = runnerEventMatch[1];
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const job = await board.addEvent(id, body);
    return job ? json({ job }) : json({ error: "not_found" }, 404);
  }

  // ---- auth ----
  if (path === "/api/auth/register" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const name = String(body.name || "").trim().slice(0, 80);
    if (!EMAIL_RE.test(email) || email.length > 200) return json({ error: "invalid email" }, 400);
    if (password.length < 8 || password.length > 200) return json({ error: "password must be at least 8 characters" }, 400);
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const passwordHash = await hashPassword(password, salt);
    const created = await ops.createUser({ email, name, passwordHash, salt });
    if (created.error) return json({ error: created.error }, 409);
    const stored = await ops.getUser(created.user.id);
    const sent = await sendVerificationEmail(env, ops, stored);
    return json({
      user: created.user,
      email_verified: false,
      email_sent: sent.ok,
      email_error: sent.ok ? "" : sent.error,
    }, 201);
  }
  if (path === "/api/auth/login" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");
    const user = await ops.getUserByEmail(email);
    if (!user) return json({ error: "invalid_credentials" }, 401);
    const hash = await hashPassword(password, user.salt);
    if (!safeEqual(hash, user.passwordHash)) return json({ error: "invalid_credentials" }, 401);
    if (user.emailVerified === false) return json({ error: "email_not_verified", email: user.email }, 403);
    const token = randomHex(32);
    const tokenHash = await sha256Hex(token);
    await ops.createSession({ tokenHash, userId: user.id, expiresAt: Date.now() + SESSION_DAYS * 86400000 });
    return json({ token, user: publicUser(user) });
  }
  if (path === "/api/auth/verify" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const raw = String(body.token || "").trim();
    if (!raw) return json({ error: "missing_token" }, 400);
    const tokenHash = await sha256Hex(raw);
    const token = await ops.getEmailToken("verify", tokenHash);
    if (!token) return json({ error: "invalid_or_expired_token" }, 400);
    const user = await ops.getUser(token.userId) || await ops.getUserByEmail(token.email);
    await ops.deleteEmailToken("verify", tokenHash);
    if (!user) return json({ error: "invalid_or_expired_token" }, 400);
    await ops.updateUser(user.id, { emailVerified: true });
    const sessionToken = randomHex(32);
    const sessionHash = await sha256Hex(sessionToken);
    await ops.createSession({ tokenHash: sessionHash, userId: user.id, expiresAt: Date.now() + SESSION_DAYS * 86400000 });
    return json({ token: sessionToken, user: publicUser({ ...user, emailVerified: true }) });
  }
  if (path === "/api/auth/resend-verification" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const user = await ops.getUserByEmail(email);
    if (!user || user.emailVerified !== false) return json({ ok: true });
    if (!(await ops.allowEmail(`verify:${email}`, 30))) return json({ ok: true, throttled: true });
    const sent = await sendVerificationEmail(env, ops, user);
    return json({ ok: true, email_sent: sent.ok, email_error: sent.ok ? "" : sent.error });
  }
  if (path === "/api/auth/forgot-password" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const email = String(body.email || "").trim().toLowerCase();
    const user = await ops.getUserByEmail(email);
    if (!user || !EMAIL_RE.test(email)) return json({ ok: true });
    if (!(await ops.allowEmail(`reset:${email}`, 30))) return json({ ok: true, throttled: true });
    const sent = await sendPasswordResetEmail(env, ops, user);
    return json({ ok: true, email_sent: sent.ok });
  }
  if (path === "/api/auth/reset-password" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const raw = String(body.token || "").trim();
    const password = String(body.password || "");
    if (!raw) return json({ error: "missing_token" }, 400);
    if (password.length < 8 || password.length > 200) return json({ error: "password must be at least 8 characters" }, 400);
    const tokenHash = await sha256Hex(raw);
    const token = await ops.getEmailToken("reset", tokenHash);
    if (!token) return json({ error: "invalid_or_expired_token" }, 400);
    const user = await ops.getUser(token.userId) || await ops.getUserByEmail(token.email);
    await ops.deleteEmailToken("reset", tokenHash);
    if (!user) return json({ error: "invalid_or_expired_token" }, 400);
    const salt = bytesToB64(crypto.getRandomValues(new Uint8Array(16)));
    const passwordHash = await hashPassword(password, salt);
    await ops.updateUser(user.id, { passwordHash, salt });
    await ops.deleteSessionsForUser(user.id);
    return json({ ok: true });
  }
  if (path === "/api/auth/logout" && req.method === "POST") {
    const authResult = await requireUser(req, env, ops);
    if (authResult.denied) return authResult.denied;
    await ops.deleteSession(authResult.tokenHash);
    return json({ ok: true });
  }
  if (path === "/api/auth/me" && req.method === "GET") {
    const authResult = await requireUser(req, env, ops);
    if (authResult.denied) return authResult.denied;
    return json({ user: authResult.user });
  }
  if (path === "/api/auth/account" && req.method === "DELETE") {
    const authResult = await requireUser(req, env, ops);
    if (authResult.denied) return authResult.denied;
    await ops.deleteSession(authResult.tokenHash);
    await ops.deleteUser(authResult.user.id);
    return json({ deleted: true });
  }

  // ---- authenticated control plane ----
  const userAuth = await requireUser(req, env, ops);
  if (userAuth.denied) return userAuth.denied;
  const user = userAuth.user;
  const meta = await mergedMeta(env, ops);

  if (path === "/api/overview" && req.method === "GET") {
    const jobs = await board.listJobs();
    const runner = await ops.getRunner();
    const counts = { total: jobs.length, queued: 0, claimed: 0, running: 0, publishing: 0, succeeded: 0, no_approved: 0, failed: 0 };
    for (const job of jobs) counts[job.status] = (counts[job.status] || 0) + 1;
    const approved = jobs.filter((j) => j.result && j.result.approved === true);
    const published = jobs.filter((j) => j.result && j.result.image);
    return json({
      counts,
      approved: approved.length,
      published: published.length,
      successRate: jobs.length ? Math.round(((counts.succeeded + counts.no_approved) / jobs.length) * 100) : 0,
      runner: runner ? { ...runner, online: Date.now() - runner.lastSeen < 30000 } : null,
      recent: jobs.slice(0, 5),
      acr: env.EVOLITH_ACR_PUBLIC || "",
      updatedAt: Date.now(),
    });
  }

  if (path === "/api/jobs" && req.method === "GET") {
    return json({ jobs: await board.listJobs() });
  }
  if (path === "/api/jobs" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    body.createdBy = user.email;
    const checked = validateJob(body, env, meta);
    if (checked.error) return json({ error: checked.error }, 400);
    return json(await board.createJob(checked.job), 201);
  }
  const jobMatch = path.match(/^\/api\/jobs\/([a-f0-9-]{1,64})$/);
  if (jobMatch && req.method === "GET") {
    const job = await board.getJob(jobMatch[1]);
    return job ? json(job) : json({ error: "not_found" }, 404);
  }
  const retryMatch = path.match(/^\/api\/jobs\/([a-f0-9-]{1,64})\/retry$/);
  if (retryMatch && req.method === "POST") {
    const existing = await board.getJob(retryMatch[1]);
    if (!existing) return json({ error: "not_found" }, 404);
    const checked = validateJob({
      model: existing.model,
      server: existing.server,
      target: existing.target,
      publish: existing.publish,
      budgets: existing.budgets,
      createdBy: user.email,
    }, env, meta);
    if (checked.error) return json({ error: checked.error }, 400);
    return json(await board.createJob(checked.job), 201);
  }
  if (jobMatch && req.method === "DELETE") {
    return json(await board.removeJob(jobMatch[1]));
  }

  // ---- model registry ----
  if (path === "/api/models" && req.method === "GET") {
    return json({ models: meta.models });
  }
  if (path === "/api/models" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const checked = validateModelInput(body);
    if (checked.error) return json({ error: checked.error }, 400);
    return json(await ops.saveModel(checked.model), 201);
  }
  const modelMatch = path.match(/^\/api\/models\/([a-z0-9._-]{1,40})$/);
  if (modelMatch && req.method === "DELETE") {
    if (parseList(env.EVOLITH_MODELS).some((m) => m.id === modelMatch[1])) {
      return json({ error: "builtin_model_cannot_be_deleted" }, 400);
    }
    return json(await ops.deleteModel(modelMatch[1]));
  }

  // ---- server registry ----
  if (path === "/api/servers" && req.method === "GET") {
    const runner = await ops.getRunner();
    const details = runner?.server_details || [];
    const servers = meta.servers.map((s) => ({
      ...s,
      runner: details.find((d) => d.id === s.id) || null,
    }));
    return json({ servers });
  }
  if (path === "/api/servers" && req.method === "POST") {
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const checked = validateServerInput(body, meta);
    if (checked.error) return json({ error: checked.error }, 400);
    return json(await ops.saveServer(checked.server), 201);
  }
  const serverMatch = path.match(/^\/api\/servers\/([a-z0-9._-]{1,40})$/);
  if (serverMatch && req.method === "DELETE") {
    return json(await ops.deleteServer(serverMatch[1]));
  }

  if (path === "/api/users" && req.method === "GET") {
    return json({ users: await ops.listUsers() });
  }
  const userMatch = path.match(/^\/api\/users\/([a-f0-9-]{1,32})$/);
  if (userMatch && req.method === "DELETE") {
    if (userMatch[1] === user.id) return json({ error: "use /api/auth/account to delete your own account" }, 400);
    return json(await ops.deleteUser(userMatch[1]));
  }
  return json({ error: "not_found" }, 404);
}
