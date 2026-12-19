import { DurableObject } from "cloudflare:workers";

const MAX_EVENTS = 200;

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

function parseList(raw) {
  try {
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function meta(env) {
  return {
    models: parseList(env.EVOLITH_MODELS),
    servers: parseList(env.EVOLITH_SERVERS),
    targets: parseList(env.EVOLITH_TARGETS),
    acr: env.EVOLITH_ACR_PUBLIC || "",
    gate: {
      min_gain_pct: 3,
      lower_bound_pct: 99,
      max_cv_pct: 10,
      model_pairs_min: 5,
      tokens_required: 64,
    },
  };
}

function auth(req, expected, header) {
  if (!expected) return json({ error: "server_token_not_configured" }, 503);
  if (!safeEqual(req.headers.get(header) || "", expected)) {
    return json({ error: "unauthorized" }, 401);
  }
  return null;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validateJob(body, env) {
  if (!body || typeof body !== "object") return { error: "body must be a JSON object" };
  const m = meta(env);
  const model = String(body.model || "");
  const server = String(body.server || "");
  const target = String(body.target || "");
  if (!m.models.some((x) => x.id === model)) return { error: "unknown model" };
  if (!m.servers.some((x) => x.id === server)) return { error: "unknown server" };
  if (!m.targets.some((x) => x.id === target)) return { error: "unknown target" };
  const b = body.budgets && typeof body.budgets === "object" ? body.budgets : {};
  return {
    job: {
      model,
      server,
      target,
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

function summarize(job) {
  return {
    id: job.id,
    model: job.model,
    server: job.server,
    target: job.target,
    publish: job.publish,
    budgets: job.budgets,
    status: job.status,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    events: job.events,
    result: job.result || null,
    error: job.error || "",
  };
}

export class JobBoard extends DurableObject {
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
      .slice(0, 50)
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

  async setRunner(payload) {
    const runner = {
      name: String(payload.name || "runner").slice(0, 80),
      servers: Array.isArray(payload.servers) ? payload.servers.map(String).slice(0, 32) : [],
      models: Array.isArray(payload.models) ? payload.models.map(String).slice(0, 32) : [],
      repo: String(payload.repo || "").slice(0, 200),
      lastSeen: Date.now(),
    };
    await this.ctx.storage.put("runner", runner);
    return runner;
  }

  async getRunner() {
    return (await this.ctx.storage.get("runner")) || null;
  }
}

function corsHeaders(req, env) {
  const allowed = (env.EVOLITH_ALLOWED_ORIGIN || "https://evolith.dev").split(",").map((s) => s.trim());
  const origin = req.headers.get("origin") || "";
  const allow = allowed.includes(origin) ? origin : "";
  return {
    ...(allow ? { "access-control-allow-origin": allow } : {}),
    "access-control-allow-headers": "content-type, x-control-token, x-runner-token",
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
  // separate DO instance created after this deploy, so it runs the latest JobBoard code
  return env.JOBS.get(env.JOBS.idFromName("ops-v1"));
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
    return json(meta(env));
  }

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
      return job ? json({ job }) : new Response(null, { status: 204 });
    }
    const id = runnerEventMatch[1];
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const job = await board.addEvent(id, body);
    return job ? json({ job }) : json({ error: "not_found" }, 404);
  }

  if (path === "/api/overview" && req.method === "GET") {
    const denied = auth(req, env.CONTROL_TOKEN, "x-control-token");
    if (denied) return denied;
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
    const denied = auth(req, env.CONTROL_TOKEN, "x-control-token");
    if (denied) return denied;
    return json({ jobs: await board.listJobs() });
  }
  if (path === "/api/jobs" && req.method === "POST") {
    const denied = auth(req, env.CONTROL_TOKEN, "x-control-token");
    if (denied) return denied;
    let body;
    try { body = await req.json(); } catch { return json({ error: "invalid_json" }, 400); }
    const checked = validateJob(body, env);
    if (checked.error) return json({ error: checked.error }, 400);
    return json(await board.createJob(checked.job), 201);
  }
  const jobMatch = path.match(/^\/api\/jobs\/([a-f0-9-]{1,64})$/);
  if (jobMatch && req.method === "GET") {
    const denied = auth(req, env.CONTROL_TOKEN, "x-control-token");
    if (denied) return denied;
    const job = await board.getJob(jobMatch[1]);
    return job ? json(job) : json({ error: "not_found" }, 404);
  }
  const retryMatch = path.match(/^\/api\/jobs\/([a-f0-9-]{1,64})\/retry$/);
  if (retryMatch && req.method === "POST") {
    const denied = auth(req, env.CONTROL_TOKEN, "x-control-token");
    if (denied) return denied;
    const existing = await board.getJob(retryMatch[1]);
    if (!existing) return json({ error: "not_found" }, 404);
    const checked = validateJob({
      model: existing.model,
      server: existing.server,
      target: existing.target,
      publish: existing.publish,
      budgets: existing.budgets,
    }, env);
    if (checked.error) return json({ error: checked.error }, 400);
    return json(await board.createJob(checked.job), 201);
  }
  if (jobMatch && req.method === "DELETE") {
    const denied = auth(req, env.CONTROL_TOKEN, "x-control-token");
    if (denied) return denied;
    return json(await board.removeJob(jobMatch[1]));
  }
  return json({ error: "not_found" }, 404);
}
