# Evolith web workflow (`evolith.dev`)

Separate dependent repository for the Cloudflare Pages UI, the Cloudflare Worker/DO control plane and the Railway sandbox runner. It depends on the main [`EeroEternal/evolith`](https://github.com/EeroEternal/evolith) CLI; no evolith source is vendored here.

End-to-end flow:

1. **Select LLM model** — registered model catalog in the Worker/DO (`EVOLITH_MODELS` + custom models).
2. **Select GPU server** — registered server names; real SSH host/paths live on the runner or in stored server configs.
3. **Set target** — capability family from the target registry. The Qwen Ultrafast adapter was removed; only `preflight` is builtin until a new optimization adapter/target is added.
4. **RSI optimize** — runner executes the configured adapter against the approved incumbent with the job's budgets.
5. **Output image to Aliyun ACR** — only when the promotion gate wrote an `approved-*.json`; no approved artifact → nothing is pushed.

## Accounts & dynamic infrastructure

- Register/sign in at https://evolith.dev (PBKDF2-SHA256 password hashes, 30-day bearer sessions). Every account can launch workflows and manage the model/GPU-server registry.
- `Infrastructure` lets you register models and add GPU servers (SSH remote/port, local/remote repo paths, NCCL library, base image, checkpoint paths). Custom server configs are stored in Durable Object storage and passed only to the authenticated runner on job claim; SSH keys and ACR credentials remain in the sandbox environment.
- Email verification and password reset use Cloudflare Email Service (`send_email` binding `EMAIL`, sender `noreply@evolith.dev`, sending domain `evolith.dev` enabled with SPF/DKIM/DMARC).
  - Register creates an unverified account and emails a 24-hour verification link (`/?verify=<token>`); login is refused with `403 email_not_verified` until verified.
  - Verify: `POST /api/auth/verify` `{token}`; resend: `POST /api/auth/resend-verification` `{email}` (30s cooldown).
  - Forgot: `POST /api/auth/forgot-password` `{email}`; reset: `POST /api/auth/reset-password` `{token,password}` (30-minute link, invalidates existing sessions).
- Admin APIs: `/api/auth/register`, `/api/auth/login`, `/api/models`, `/api/servers`, `/api/users`.

Secret boundaries:

- Browser/Worker: user accounts (PBKDF2 passwords + bearer sessions) and `RUNNER_TOKEN` (runner claim/events). Only the Worker stores `RUNNER_TOKEN` as a secret.
- Runner (Railway sandbox env): GPU server SSH config, ACR credentials
  (`EVOLITH_ACR_REPO`, `EVOLITH_ACR_USERNAME`, `EVOLITH_ACR_PASSWORD`),
  `EVOLITH_API_URL`, `EVOLITH_RUNNER_TOKEN`.
- No arbitrary shell or SSH target from the browser; jobs reference allowlisted
  names only.

## Deploy

```bash
# Cloudflare (after `cf auth login` or `wrangler login`)
cd worker && npm install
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
export EVOLITH_GPU_SERVERS='{}'   # or configure servers from the Infrastructure UI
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
- Runbook secrets in `.env` (gitignored, chmod 600): `RUNNER_TOKEN` plus local
  ACR pull/push creds.
- Railway sandbox `df12e187-a626-4871-ac89-77c49e04349c` (project `evolith`)
  runs `/opt/evolith-runner/runner.py` in a detached session; validate with a
  `preflight` job.
- The sandbox is CPU-only; any future optimization adapter must reach the GPU
  host over SSH.

## Engine adapters

The abandoned `qwen-ultrafast` adapter/repository has been removed from this
platform and from the evolith CLI. Models and GPU servers can still be
registered, and the promotion/ACR gate remains, but there is no builtin
optimization target beyond `preflight` until a new engine adapter is added.
