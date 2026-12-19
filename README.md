# Evolith web workflow (`evolith.dev`)

Separate dependent repository for the Cloudflare Pages UI, the Cloudflare Worker/DO control plane and the Railway sandbox runner. It depends on the main [`EeroEternal/evolith`](https://github.com/EeroEternal/evolith) CLI; no evolith source is vendored here.

End-to-end flow:

1. **Select LLM model** — static allowlist in the Worker (`EVOLITH_MODELS`).
2. **Select GPU server** — public names only in the Worker (`EVOLITH_SERVERS`);
   the real SSH host/paths live only on the runner (`EVOLITH_GPU_SERVERS`).
3. **Set target** — capability family (`qwen-gemv-policy`, `qwen-nccl-policy`),
   not a hardcoded shape; the controller observes the workload and picks exact
   contracts. `preflight` only checks the runner/CLI (no optimization).
4. **RSI optimize** — runner executes `evolith qwen-autoevolve` / `qwen-nccl-evolve`
   against the approved incumbent with the job's budgets.
5. **Output image to Aliyun ACR** — only when the promotion gate wrote an
   `approved-*.json`; the runner builds a derived image on the GPU server and
   pushes it. No approved artifact → job ends `no_approved`, nothing is pushed.

## Accounts & dynamic infrastructure

- Register/sign in at https://evolith.dev (PBKDF2-SHA256 password hashes, 30-day bearer sessions). Every account can launch workflows and manage the model/GPU-server registry.
- `Infrastructure` lets you register models and add GPU servers (SSH remote/port, local/remote repo paths, NCCL library, base image, checkpoint paths). Custom server configs are stored in Durable Object storage and passed only to the authenticated runner on job claim; SSH keys and ACR credentials remain in the sandbox environment.
- Email verification and password reset use Cloudflare Email Service (`send_email` binding `EMAIL`, sender `noreply@evolith.dev`, sending domain `evolith.dev` enabled with SPF/DKIM/DMARC).
  - Register creates an unverified account and emails a 24-hour verification link (`/?verify=<token>`); login is refused with `403 email_not_verified` until verified.
  - Verify: `POST /api/auth/verify` `{token}`; resend: `POST /api/auth/resend-verification` `{email}` (30s cooldown).
  - Forgot: `POST /api/auth/forgot-password` `{email}`; reset: `POST /api/auth/reset-password` `{token,password}` (30-minute link, invalidates existing sessions).
- Admin APIs: `/api/auth/register`, `/api/auth/login`, `/api/models`, `/api/servers`, `/api/users`.

Secret boundaries:

- Browser/Worker: `CONTROL_TOKEN` (launch/read jobs), `RUNNER_TOKEN` (claim/events).
  Only the Worker stores them as secrets.
- Runner (Railway sandbox env): GPU server SSH config, ACR credentials
  (`EVOLITH_ACR_REPO`, `EVOLITH_ACR_USERNAME`, `EVOLITH_ACR_PASSWORD`),
  `EVOLITH_API_URL`, `EVOLITH_RUNNER_TOKEN`.
- No arbitrary shell or SSH target from the browser; jobs reference allowlisted
  names only.

## Deploy

```bash
# Cloudflare (after `cf auth login` or `wrangler login`)
cd worker && npm install
npx wrangler secret put CONTROL_TOKEN
npx wrangler secret put RUNNER_TOKEN
npx wrangler deploy            # -> evolith-api.<subdomain>.workers.dev
# custom domain: bind api.evolith.dev to the evolith-api Worker

cd ../public
npx wrangler pages deploy . --project-name evolith
# custom domain: evolith.dev -> Pages project evolith

# If the zone is not on Cloudflare yet: add evolith.dev to Cloudflare and set
# the registrar's nameservers to the assigned Cloudflare pair.
```

## Railway sandbox runtime

```bash
railway init --name evolith --workspace PengX
railway sandbox create --idle-timeout-minutes 60 --json
# push this repo's runner/runner.py + setup_sandbox.sh into the sandbox,
# then run scripts inside the sandbox:
bash setup_sandbox.sh
export EVOLITH_API_URL=https://api.evolith.dev
export EVOLITH_RUNNER_TOKEN=...
export EVOLITH_GPU_SERVERS='{"p1":{"remote":"user@host","port":22,"local_repo":"/path/qwen-ultrafast","remote_repo":"/tmp/evolith-qwen","nccl_library":"/path/libnccl.so.2","base_image":"vllm/vllm-openai:v0.19.0","models":{"qwen38-flash-next":{"model":"/models/Qwen3.8-Flash-Next-NVFP4"}}}}'
export EVOLITH_ACR_REPO=registry.cn-hangzhou.aliyuncs.com/<namespace>/<repo>
export EVOLITH_ACR_USERNAME=...
export EVOLITH_ACR_PASSWORD=...
python3 runner.py
```

Use `railway sandbox exec --detach --session evolith-runner -- python3 /opt/evolith-runner/runner.py`
for a durable session. Sandboxes are ephemeral: recreate from the same setup
when idle-timed out. Railway sandboxes are CPU-only, so real GPU optimization
still runs over SSH on the selected GPU server.

## Deployed state (2026-12-19)

- Static page: https://evolith.dev (Pages project `evolith`, `www` redirects/serves same)
- API Worker: https://api.evolith.dev (Worker `evolith-api`, Durable Object `JobBoard`)
- Runbook secrets in `.env` (gitignored, chmod 600): `CONTROL_TOKEN`,
  `RUNNER_TOKEN`, plus local ACR pull/push creds. `CONTROL_TOKEN` is the token
  the browser prompts for.
- Railway sandbox `df12e187-a626-4871-ac89-77c49e04349c` (project `evolith`)
  runs `/opt/evolith-runner/runner.py` in a detached session; validate with a
  `preflight` job.
- Real GPU targets require filling `EVOLITH_GPU_SERVERS` in the sandbox env;
  the sandbox is CPU-only and must reach the GPU host over SSH. The local
  intranet `p1..p4` hosts are not reachable from Railway until a tunnel/public
  endpoint is provided.

## Real GPU server + validation (2026-12-19)

- Server `bodesi-5090`: `bodesi@117.160.123.99:60001`, 8× RTX 5090, model
  `/home/bodesi/github/qwen-ultrafast/models/Qwen3.8-Flash-Next-NVFP4`,
  isolated repo `/home/bodesi/evolith-web/qwen-ultrafast`, NCCL lib
  `/home/bodesi/evolith-web/libnccl.so.2`.
- Railway sandbox reaches it through the SSH ControlMaster socket
  `/tmp/evolith-ssh.sock` (retries in `runner.py`; this port occasionally resets
  rapid new SSH connections, so connection reuse is required).
- Local `qwen-ultrafast` checkout has the `--observe-gemv` source and is synced
  into `/opt/qwen-ultrafast` in the sandbox; evolith forces legacy row kernels
  with `QWEN_DISABLE_FAST_GEMV=1` so observed kernel names/rows match the
  policy gate.
- Validated job `a21aac9f` (`qwen-gemv-policy`, 1 cycle/1 evaluation/1 model
  evaluation): observation + microbenchmark + 5 AB/BA pairs completed and the
  gate rejected promotion → status `no_approved`, nothing pushed to ACR. The
  ACR login was verified separately from the sandbox.
