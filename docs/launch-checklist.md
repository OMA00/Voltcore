# VoltCore launch checklist: Telegram-first GPU reseller MVP

This is the list of what must be true before VoltCore takes a real customer's money. It is
not a feature list. Customers use Telegram, pay in naira by Paystack and rent GPU pods from
providers VoltCore resells. There is no web console at launch.

## Rules

- Every item has an **owner**: YOU (Oma) or AGENT (the coding assistant). It also has a way to
  verify it: a command, a URL or a dashboard page.
- `[x]` means verified, and the evidence sits beside it: a commit hash, a test name and a date.
  `[ ]` means not verified yet, and the reason is written down. Nothing is ticked on trust.
- A tick on a **code behaviour** (for example "a duplicate webhook credits once") means a
  named test proves it on the commit shown. That code reaches customers only when item 1.2
  (merge and deploy) is ticked.
- A tick on a **setting** (Railway Variables, dashboard settings) needs a check on the live
  service. Tests do not count for settings.
- Names only. This file never holds a secret value, a host, a password or a key.
- Test runs cited below are `npm test` and `npm run smoke` under Node 20
  (`source ~/.nvm/nvm.sh && nvm use`).

Last updated: 2026-12-22, branch `audit/stabilise`.

---

## 1. Infrastructure

- [ ] **1.1 Deploy is Active and has stayed up for 24 hours or more**
  - Owner: YOU
  - Verify: Railway → app service → Deployments. The current deployment shows Active and is
    more than 24 hours old. `railway logs` shows no crash or restart loop.
  - Not ticked: the agent has not seen a production deploy log for the current code.

- [ ] **1.2 `audit/stabilise` merged to `main` and deployed**
  - Owner: YOU merges; AGENT checks the logs you paste
  - Verify: the commit on the Railway deployment matches `git rev-parse main`. The Build Log
    and Deploy Log end without errors.
  - Not ticked: `main` is at `4b27aad`. The 15 commits from `e669bf0` to `23f5f4b` are not
    merged yet.

- [ ] **1.3 `/health` and `/ready` return 200 in production; the Railway healthcheck path is set**
  - Owner: YOU (dashboard); AGENT (code)
  - Verify:
    - `curl -i https://<app-domain>/health` and `/ready` both return `200`.
    - Railway → Settings → Deploy → Healthcheck Path is `/ready`.
  - Why `/ready`: it also checks the database and Redis, so a new deploy that cannot reach
    them never takes traffic.
  - Code: `4e879d1` and `59dda43`. Tests in `readiness.test.js` ("both reachable: ready",
    "database down: plain reason only…").
  - Not ticked: not checked on production; the healthcheck path setting has not been seen.

- [ ] **1.4 A database backup plan that actually works**
  - Owner: YOU
  - Options. Don't assume your plan includes backups; check Railway's current pricing page.
    1. **`pg_dump` on a schedule, from a machine that can reach the database.** If Public
       Access is off (item 2.4), a laptop cannot reach it. The dump must then run inside the
       Railway project, for example a small cron service that runs `pg_dump` and uploads the
       file to storage outside Railway.
    2. **Upgrade** to a Railway plan with database backups, if it offers them.
  - Verify: restore one backup into a local database and count the rows in `User`, `Job`
    and `WalletLedger`. A backup that has never been restored is not a backup yet.
  - Not ticked: no backup has been taken or restored.

- [ ] **1.5 The pre-deploy command is set in the Railway dashboard**
  - Owner: YOU
  - Verify: Railway → app service → Settings → Deploy → Pre-deploy command is
    `npx prisma db push --skip-generate`. The next Deploy Log shows Prisma's output.
  - The line in `railway.toml` is only documentation: Railway ignored it there
    (`e669bf0`, `docs/deploy.md`).
  - Not ticked: the agent cannot see the dashboard.

## 2. Security

- [ ] **2.1 All secrets live only in Railway Variables**
  - Owner: YOU
  - Verify:
    - `git ls-files | grep -i env` lists no real env file.
    - Every name `npm run audit:env` lists as required is set in Railway → Variables.
    - No secret sits in a doc, a chat log or a committed script.
  - Evidence so far: `git ls-files` shows no `.env` file is tracked (checked 2026-12-22).
    `.gitignore` ignores every `.env.*` file (`5c15ede`).
  - Not ticked: the Railway Variables page has not been checked, and secrets were pasted in
    chat (items 2.2 and 2.3).

- [ ] **2.2 `ADMIN_API_KEY` rotated: 32+ characters, printable ASCII only**
  - Owner: YOU
  - Verify:
    1. Generate a new key:
       `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
    2. Replace it in Railway → Variables.
    3. `GET /api/admin/health` with the old key returns `401`; with the new key, `200`.
  - Not ticked: the current key was pasted in chat, so treat it as exposed.

- [ ] **2.3 Postgres password rotated**
  - Owner: YOU
  - Verify:
    1. Take a `pg_dump` first (item 1.4).
    2. Regenerate the password in Railway → Postgres.
    3. Confirm the app's `DATABASE_URL` points at the new value. A Railway reference variable
       updates on its own; a pasted copy does not.
    4. `/ready` returns `200` after the redeploy.
  - Not ticked: the password was exposed in chat.

- [ ] **2.4 Postgres Public Access is OFF**
  - Owner: YOU
  - Verify: Railway → Postgres → Settings → Networking shows no public TCP proxy.
  - This changes how backups work (item 1.4).
  - Not ticked: not checked.

- [ ] **2.5 `JWT_SECRET` is long and random**
  - Owner: YOU
  - Verify: Railway → Variables has `JWT_SECRET`, made with the same generator as 2.2.
    Locally, `npm run audit:env` reports "length ok (32+)" and rejects the fake test secrets.
  - Code: production refuses to start without it (`3b97ed7`). Tests in `secrets.test.js`:
    "production refuses to start without JWT_SECRET (Railway sets no NODE_ENV)".
  - Not ticked: the production value has not been checked.

- [ ] **2.6 `ADMIN_WRITE_ROUTES_ENABLED` is off unless deliberately switched on**
  - Owner: YOU
  - Verify: Railway → Variables has no `ADMIN_WRITE_ROUTES_ENABLED`, or a value other than
    exactly `true`. `POST /api/admin/credit` with the right key returns `403`.
  - Code: `9752d3a`. Tests in `adminauth.test.js`: "writes off by default: credit, refund and
    cancel are refused with 403 and no money moves".
  - Not ticked: a setting; needs a check on production.

- [x] **2.7 `/metrics` and `/admin` APIs need the admin key**
  - Owner: AGENT
  - Verify: `npm test`; after deploy, `curl -i https://<app-domain>/metrics` without a key
    returns `401`.
  - Evidence:
    - `23f5f4b`, `metricsroute.test.js`: "no key: 401, and no metrics in the body", "key in
      the URL is refused too".
    - `4a6f46a`, `adminauth.test.js`: "wrong key or no key: 401", "key in the URL (?api_key=)
      is refused, even when it is the right key".
    - Green 2026-12-22.
  - Live after 1.2.

- [ ] **2.8 Rate limiting and `trust proxy` are live**
  - Owner: AGENT (code); YOU (live check)
  - Verify:
    - `ratelimit.test.js`.
    - After deploy, a phone on mobile data sends a wrong admin key 10 times and gets `429`,
      while the laptop with the right key still gets `200`. That proves the counters are per
      visitor and Railway adds exactly one proxy hop.
  - Not ticked: written and tested (7 tests green 2026-12-22), but not committed yet;
    awaiting Oma's approval. Must land before the merge to `main`.

- [ ] **2.9 Security headers present**
  - Owner: AGENT
  - Verify: `curl -I https://<app-domain>/health` shows `X-Content-Type-Options: nosniff`,
    `X-Frame-Options: DENY`, `X-XSS-Protection: 0` and a `Referrer-Policy`. `/admin` still
    loads.
  - Not ticked: `src/middleware/securityheader.js` exists but is not wired yet.

- [ ] **2.10 Input validation on every POST route**
  - Owner: AGENT
  - Verify: tests that send non-numbers, `"1500abc"`, arrays, a non-string email and
    out-of-range passwords to each POST route, and get a plain `400`.
  - Not ticked: `src/middleware/validate.js` exists but is not fixed or wired yet.

- [ ] **2.11 No stack traces or raw errors in error responses**
  - Owner: AGENT
  - Verify: `grep -rnE "json\(\{[^}]*err(or)?\.message" src/routes` returns nothing. A forced
    error returns a plain sentence and a correlation id.
  - Done so far:
    - The global error handler in `src/index.js` returns a generic message.
    - Admin routes return plain reasons (`4a6f46a`; test "no admin or keys route sends
      err.message back to the caller").
    - `/metrics` is generic (`23f5f4b`).
  - Not ticked: 38 handlers in 9 route files still send `err.message` to the caller:
    `apiV1.js`, `auth.js`, `courses.js`, `growth.js`, `inference.js`, `notification.js`,
    `smeInference.js`, `user.js` and `wallet.js`. Railway sets no `NODE_ENV`, so anything
    that checks for `production` behaves as development there.

- [ ] **2.12 Unique `email` and `referralCode` constraints restored**
  - Owner: AGENT (migration); YOU (approve, after a `pg_dump`)
  - Verify: `prisma/schema.prisma` has `@unique` on both fields. The duplicate-check queries
    in `docs/day24-prep.md` §1 return no rows before the change.
  - Not ticked: DEBT item 1, open since `22515ed`. Must be done before any real customer
    signs up.

- [ ] **2.13 Later-tier features are off (`LATER_TIER_FEATURES_ENABLED` not set)**
  - Owner: YOU
  - Verify: Railway → Variables has no `LATER_TIER_FEATURES_ENABLED`, or a value other than
    exactly `true`. On production, `POST /api/auth/login` and `POST /api/growth/ambassador/event`
    return `404` "This feature is not available yet.", and `/infer` in Telegram replies "not
    available yet".
  - Code: `src/config/scope.js` (web login and wallet, growth, courses, inference, SME and API v1
    routes; `/infer`, `/newkey`, `/redeem`, SME and fine-tuning commands; inference queue jobs).
    Tests in `scopegate.test.js`; smoke checks the routes, `/infer` and `/topup`.
  - Not ticked: a setting; needs a check on production after the deploy.

## 3. Money path

- [ ] **3.1 Telegram `/topup` makes a Paystack link**
  - Owner: YOU
  - Verify: with **test** keys, send `/topup 1000` to the bot. The link opens a Paystack test
    checkout for ₦1,000. Pay with a Paystack test card, and the wallet shows +₦1,000 once.
  - Not ticked: no test covers the Telegram `/topup` command, and it has not been run on
    production.

- [x] **3.2 Webhook signature is verified, and a payment credits once**
  - Owner: AGENT
  - Verify: `npm test`
  - Evidence: `5e85031` (on `main`). Tests in `paystack.test.js`:
    - "valid signature over the RAW body is accepted, even when re-serialised JSON would
      differ"
    - "a body changed after signing is rejected and credits nothing"
    - "missing or wrong-length signature is rejected"
    - "if the credit fails, the payment is not marked success, so a retry can still credit it"
    - Green 2026-12-22.

- [x] **3.3 A duplicate webhook does not double-credit**
  - Owner: AGENT
  - Verify: `npm test`
  - Evidence: `5e85031`. Tests "duplicate webhook (Paystack retry) credits once" and
    "concurrent duplicate webhooks credit once"; green 2026-12-22.

- [x] **3.4 Creating a job holds the funds**
  - Owner: AGENT
  - Verify: `npm test`
  - Evidence: on `main`. Tests in `billing.test.js`:
    - "creating a job takes the full price as a hold with ledger ref job_<id>"
    - "no job is created when the balance does not cover the hold"
    - In `legacy.test.js`, "a stale queue entry for a job with no hold is not provisioned"
      (`ca1cf85`).
    - Green 2026-12-22.

- [x] **3.5 Cancel and failure refund exactly once, after the pod is terminated**
  - Owner: AGENT
  - Verify: `npm test`
  - Evidence: on `main`.
    - `billing.test.js`: "double refund attempt: second call refunds nothing", "concurrent
      refund attempts on one job: exactly one credit", "cancelling a running job refunds
      unused whole hours, after terminating the pod", "if the pod will not terminate, no money
      moves; a later retry refunds once".
    - `provision.test.js`: "clean failure (401): no lookup, no adoption, job refunded in full".
    - Green 2026-12-22.

- [ ] **3.6 Wallet balances match the ledger (reconciliation run)**
  - Owner: AGENT (fix); YOU (run it)
  - Verify: for every user, `CreditWallet.balance` equals the `balanceAfter` of that user's
    latest `WalletLedger` row. A read-only SQL query on a restored backup is enough.
  - Not ticked: **the reconciliation endpoint is broken.** `POST /api/admin/reconcile`
    imports `src/services/reconciliation.js`, and that file does not exist, so it always
    returns 500. This is the same pattern as the old `healthCheck.js`. It needs a fix (with
    Oma's approval) or the read-only query above.

- [ ] **3.7 Top-up cap set for launch week**
  - Owner: AGENT
  - Verify: tests showing a top-up over ₦1,000,000 is refused with a plain message.
  - Not ticked:
    - Not built yet: item 4 of the current stabilisation list.
    - The web route `/api/wallet/topup` and Telegram `/topup` are separate code paths.
      Telegram `/topup` has no maximum today, and the cap there is still Oma's decision.

- [ ] **3.8 Every GPU price gives at least a 25% margin; `fx.js` behaviour confirmed**
  - Owner: YOU (prices); AGENT (comparison and checks)
  - Verify: for each GPU in `src/services/pricing.js`, compare the price in naira with the
    provider's current hourly price (same GPU, same cloud type) converted at today's rate.
    The price must be at least 1.25 times the cost, also at the 20%-buffered rate in `fx.js`.
  - `fx.js` behaviour is confirmed: `d9029fe`, tests in `fx.test.js` ("no usable rate: the job
    is refused before the hold…", "the rate used at provisioning is recorded on the job"),
    green 2026-12-22.
  - Not ticked, and **likely a BLOCKER**:
    - Prices are ₦180/h (RTX 3090), ₦350/h (RTX 4090) and ₦1,200/h (A100 80GB).
    - At an example rate of ₦1,500 per US dollar, they equal about $0.12, $0.23 and $0.80
      an hour. Those look lower than typical pod prices for these GPUs.
    - Check against RunPod's current price list before launch.
    - The 25% margin check in `actualcost.js` only alerts after a job, and its provider call
      is not wired yet. Nothing stops a below-cost sale today.

- [ ] **3.9 Paystack switched to live keys, LAST**
  - Owner: YOU
  - Verify: only after every other item in sections 1–7 is ticked, replace
    `PAYSTACK_SECRET_KEY` in Railway → Variables. Locally, `npm run audit:env` against a file
    with the live key reports "mode: live". In the Paystack dashboard, set the live webhook
    URL to `https://<app-domain>/webhook/paystack`.
  - Not ticked: last on purpose.

## 4. Providers

- [ ] **4.1 Live RunPod test passed**
  - Owner: YOU (says "run it", runs it)
  - Verify: `scripts/runpod-live-test.js` with its separate env file and cost cap. It exits
    0, and the RunPod console shows no leftover pod.
  - Not ticked: waiting for Oma's explicit "run it".

- [ ] **4.2 Vast.ai key valid (read-only check)**
  - Owner: YOU
  - Verify: one read-only call (list instances) with the key, from a separate env file, the
    same way as 4.1.
  - Not ticked: no read-only Vast.ai check script exists, and no real provider call has been
    approved. If Vast.ai is not used at launch, mark this "not used" instead.

- [x] **4.3 Create calls are never retried**
  - Owner: AGENT
  - Verify: `npm test`
  - Evidence: `4b27aad` (on `main`).
    - `provision.test.js`: "a 5xx on create is …", "ambiguous create, then the pod is found
      by name: it is adopted, no retry, no refund", "a retry attempt first adopts a pod left
      by the previous attempt, without creating another".
    - `vastai.test.js`: "create that times out is …".
    - Green 2026-12-22.

- [ ] **4.4 The dead-letter queue (DLQ) captures permanent failures**
  - Owner: AGENT
  - Verify: a test where a hard failure ends with the job in the DLQ and refunded once.
  - Not ticked: `src/services/failHandler.js` returns a `dlq` action on hard failures or too
    many retries, but no test proves the job reaches the DLQ.

- [ ] **4.5 The pod image comes from `RUNPOD_DEFAULT_IMAGE`**
  - Owner: AGENT
  - Verify: `grep -rn "pytorch" src/providers` finds nothing. A test proves the image comes
    from `RUNPOD_DEFAULT_IMAGE`, and `npm run audit:env` stops listing it as "planned".
  - Not ticked: DEBT (`29222c1`). The image is still hardcoded in
    `src/providers/runpod.js:98`, and `src/providers/vastai.js:54` hardcodes its own image
    too. Fix it after the live RunPod test.

## 5. Operations

- [ ] **5.1 Kill switch rehearsed**
  - Owner: YOU
  - Verify:
    1. Set `ADMIN_WRITE_ROUTES_ENABLED=true`.
    2. Cancel a test user's jobs with `POST /api/admin/users/<userId>/cancel-all`.
    3. Confirm the pod is gone in the provider console and the refund happened once.
    4. Remove the variable, and confirm `POST /api/admin/credit` returns `403` again.
  - Not ticked:
    - Not rehearsed.
    - The cancel-all is **per user**. It goes through the tested `handleJobCancellation`,
      which terminates before refunding.
    - There is no single "stop everything" switch. Building one would be a new feature
      (needs Oma's approval).

- [ ] **5.2 Telegram admin alerts reach Oma**
  - Owner: YOU
  - Verify: `ADMIN_TELEGRAM_IDS` is set in Railway. An alert arrives in Telegram after a
    real event, such as a stale exchange rate or a provisioning failure.
  - Code: `messenger.js` sends to the ids in that variable. `fx.test.js`: "stale but usable…
    admins alerted once".
  - Not ticked: never seen arriving on production.

- [ ] **5.3 Error logging works**
  - Owner: YOU
  - Verify: send one request to `/api/admin/health` with a wrong key. `railway logs` then
    shows the line `🔒 Admin auth refused`, and the key does not appear in it.
  - Not ticked: not checked on production.

- [ ] **5.4 Rollback plan written**
  - Owner: AGENT (writes); YOU (approves)
  - Verify: a `docs/rollback.md` that covers:
    1. Redeploy the previous deployment from Railway → Deployments.
    2. **`prisma db push` cannot be reverted.** Rolling back the code does not roll back the
       schema, and a dropped column or table is gone. Restoring data means restoring a
       backup (item 1.4).
    3. Who decides to roll back, and how customers are told.
  - Not ticked: not written.

## 6. Customer-facing minimum

- [ ] **6.1 Terms and refund policy, readable in the bot**
  - Owner: YOU (text); AGENT (bot command)
  - Verify: a bot command (for example `/terms`) shows the terms and the refund policy. The
    refund policy must match the code: full refund before the pod runs, full refund on a
    hard failure, unused whole hours back when a running job is cancelled.
  - Not ticked: nothing like this exists in `src/bot` today.

- [ ] **6.2 Privacy notice naming the NDPA (Nigeria Data Protection Act 2023)**
  - Owner: YOU (text); AGENT (bot command)
  - Verify: a bot command (for example `/privacy`) names the NDPA and says what data is
    kept and why. It must say that nothing goes into training without explicit consent.
  - Not ticked: does not exist.

- [ ] **6.3 Support contact**
  - Owner: YOU
  - Verify: `/help`, the error messages and the terms all give one support contact.
  - Not ticked: no support contact found in the bot.

- [ ] **6.4 First 10 beta users contacted, each with a small spending limit**
  - Owner: YOU (users); AGENT (limit)
  - Verify: a list of the 10, plus a test showing that each user's limit is enforced.
  - Not ticked: no per-user spending limit exists. The top-up cap (3.7) is per payment, not
    per user. A per-user limit needs Oma's decision: a code change, or a manual limit (only
    invited users get the bot link, and their wallets are watched).

## 7. Tests

- [ ] **7.1 `npm test` and `npm run smoke` green on the commit that ships**
  - Owner: AGENT
  - Verify: run both under Node 20 on the merge commit.
  - Not ticked: last green on 2026-12-22 (112/112 and 14/14), but on a working tree that
    includes uncommitted work. Re-run on the merged commit.

- [ ] **7.2 Local load test passes**
  - Owner: AGENT
  - Verify: run `npm run load` against a local app only, started with
    `RATE_LIMIT_PER_MINUTE` raised. It ends with "passed".
  - Not ticked: passed earlier on this branch (`b383b9b`; 184/184 with
    `RATE_LIMIT_PER_MINUTE=100000`). Re-run on the commit that ships.

- [ ] **7.3 `npm run audit:env` clean**
  - Owner: YOU (runs it on your own `.env`)
  - Verify: it exits 0 and prints "PASSED".
  - Not ticked: the script is written and tested (6 tests green 2026-12-22) but not
    committed. It reads only the local `.env`, so Railway's values are checked in the
    dashboard instead (section 2).

## 8. Go-live

- [ ] **8.1 Launch date confirmed**
  - Owner: YOU
  - Verify: a date written here, after sections 1–7 are ticked.

- [ ] **8.2 Someone watches the first 24 hours**
  - Owner: YOU
  - Verify: name the person and the hours. They watch `railway logs`, the admin panel's
    System Health, Telegram admin alerts and the Paystack dashboard.

- [ ] **8.3 Oma runs the first real GPU job with her own money**
  - Owner: YOU
  - Verify, with live keys:
    1. Top up a small amount.
    2. Run one short job.
    3. Check the ledger: one credit, one hold, the right refund or no refund.
    4. Check the pod is gone in the RunPod console.
    5. Check the RunPod charge against what the job cost the wallet.

## 9. Post-launch (not launch blockers)

None of these block launch. They stay unticked until Tier 1 (compute) has proven paying
demand.

- [ ] Landing page
- [ ] Signup flow (web)
- [ ] Welcome email
- [ ] Developer portal
- [ ] API docs
- [ ] AI School courses and certificates
- [ ] Meta WhatsApp Cloud API migration (replacing the temporary Baileys bridge)
