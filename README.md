# Joveo Supply Gap Agent

AI-powered publisher prospecting tool. Scans for new publishers by region × vertical using Groq (primary) → NVIDIA (fallback), deduplicates against your existing 1,400+ publisher network, auto-discovers contact emails, and sends personalised outreach from `ishaa@joveo.com` with the Click Purchase Agreement auto-attached for programmatic publishers.

---

## ⚠️ FIRST — rotate all previously-shared keys

If you've ever pasted these into chat / screenshots / previous commits, **rotate now** before deploying:

- **Groq API key** → https://console.groq.com/keys → revoke → generate new
- **NVIDIA API key** → https://build.nvidia.com/ → revoke → generate new
- **Google OAuth client secret** → https://console.cloud.google.com → APIs & Services → Credentials → click the client → **Reset Secret**

Then paste the **new** values into Render's environment, never into code. The `.gitignore` in this repo keeps `.env` out of git.

---

## What's in this repo

```
joveo-gap-agent/
├── server.js              # Node HTTP server (zero npm deps), Gmail OAuth, MIME multipart
├── index.html             # Single-page frontend
├── network.js             # window.JOVEO_NETWORK = [...existing ~1400 publishers]
├── package.json           # node >= 18
├── assets/
│   └── contract.pdf       # Click Purchase Agreement (auto-attached to programmatic emails)
├── .env.example           # Template — copy to .env locally, paste into Render env in prod
├── .gitignore
└── README.md              # this file
```

At runtime the server writes three files (all gitignored): `data.json` (gaps + team), `intel.json` (outreach intelligence), `tokens.json` (Gmail refresh token).

---

## How the Gmail send-as works

You want to send as `ishaa@joveo.com` (the group mailbox). You authenticate with `isha.singh@joveo.com` (personal), which must have `ishaa@joveo.com` set up as a **Send mail as** alias. When the app sends mail, the MIME `From:` header is set to `"Isha Singh" <ishaa@joveo.com>` and `Reply-To:` is `isha.singh@joveo.com`.

The Click Purchase Agreement PDF (`assets/contract.pdf`) is **automatically attached** to every email sent to a publisher classified as `programmatic`. Posting-model publishers get the email without the contract.

---

## Setup — full end-to-end (first time)

### Step 1 — Google Cloud Console (one-time, 10 min)

1. Go to https://console.cloud.google.com — create a project (or reuse `joveo-gap-agent-494214` if it's yours).
2. **APIs & Services → Library** → search **Gmail API** → **Enable**.
3. **APIs & Services → OAuth consent screen**:
   - User Type: **Internal** (if Joveo workspace) or **External** (and add `isha.singh@joveo.com` as a Test User).
   - App name: `Joveo Gap Agent` · Support email: `isha.singh@joveo.com`.
   - Scopes: add `https://www.googleapis.com/auth/gmail.send` and `.../userinfo.email`.
4. **APIs & Services → Credentials → Create Credentials → OAuth client ID**:
   - Application type: **Web application**
   - Name: `Joveo Gap Agent`
   - Authorised redirect URIs — add **both**:
     - `http://localhost:3000/oauth2callback` (local dev)
     - `https://YOUR-APP.onrender.com/oauth2callback` (production — match your exact Render URL)
   - **Save** → copy `Client ID` and `Client Secret`.

### Step 2 — Set up the Gmail send-as alias (one-time)

Log into Gmail as `isha.singh@joveo.com`:

1. **Settings (⚙) → See all settings → Accounts and Import → Send mail as → Add another email address.**
2. Name: `Isha Singh` · Email: `ishaa@joveo.com` · **Uncheck** "Treat as an alias" (optional, but the send-as still works either way). **Next step →**
3. Google will email a confirmation link to `ishaa@joveo.com`. Since it's a group, one of the three members of the group will receive it — click the link to confirm.
4. After confirmation, `ishaa@joveo.com` appears in the Send-as list. You're done.

Test by composing a new email in Gmail and picking `ishaa@joveo.com` from the From dropdown — if it works there, it'll work via the API.

### Step 3 — Get AI keys

- **Groq** (primary, fast, free): https://console.groq.com → API Keys → Create.
- **NVIDIA** (fallback): https://build.nvidia.com → pick a Llama model → "Get API Key".

---

## Deploy to Render

### Step 4 — Push this repo to GitHub

```bash
cd joveo-gap-agent
git init
git add .
git commit -m "Initial commit"
git remote add origin https://github.com/YOUR-USERNAME/joveo-gap-agent.git
git push -u origin main
```

Verify on GitHub that `.env` and `tokens.json` are **not** in the repo.

### Step 5 — Create Render service

1. https://dashboard.render.com → **New** → **Web Service** → connect the GitHub repo.
2. Settings:
   - Name: `joveo-gap-agent` (or whatever you want — this becomes `https://joveo-gap-agent.onrender.com`)
   - Region: Oregon (or whichever)
   - Branch: `main`
   - Runtime: **Node**
   - Build Command: *(leave empty — no deps)*
   - Start Command: `node server.js`
   - Instance type: **Free** is fine to start

3. **Environment Variables** — add all of these:

   | Key | Value |
   |---|---|
   | `APP_URL` | `https://joveo-gap-agent.onrender.com` (your actual Render URL, no trailing slash) |
   | `SEND_AS_EMAIL` | `ishaa@joveo.com` |
   | `SEND_AS_NAME` | `Isha Singh` |
   | `REPLY_TO_EMAIL` | `isha.singh@joveo.com` |
   | `GOOGLE_CLIENT_ID` | *(from Step 1)* |
   | `GOOGLE_CLIENT_SECRET` | *(from Step 1)* |
   | `GROQ_API_KEY` | *(from Step 3)* |
   | `NVIDIA_API_KEY` | *(from Step 3)* |

4. **Create Web Service** → wait for first deploy (~2 min).

### Step 6 — Point OAuth at the real Render URL

Go back to Google Cloud Console → Credentials → your OAuth client → confirm the redirect URI matches `APP_URL/oauth2callback` exactly. If you changed the Render URL, update here too.

### Step 7 — First run

1. Open `https://joveo-gap-agent.onrender.com`.
2. Top-right AI dot should go green within ~5s ("Groq ✓").
3. Go to **Team** tab → **Gmail Send-As Connection** → click **Connect**.
4. You'll be redirected to Google → sign in as `isha.singh@joveo.com` → approve the `gmail.send` + `userinfo.email` scopes.
5. You'll land back on the app with **"✓ Gmail Connected"**.
6. Hit **Scanner** → pick some regions and verticals → **Start Scan** → watch new publishers drop in (deduplicated against your 1,400 network list).
7. Go to **Gap DB** → pick any publisher → **Draft & Send** → hit **Send Gmail**. If the publisher is `programmatic`, the Click Purchase Agreement PDF is automatically attached.

---

## Local development

```bash
git clone https://github.com/YOUR-USERNAME/joveo-gap-agent.git
cd joveo-gap-agent
cp .env.example .env
# edit .env and fill in all the values
node --env-file=.env server.js        # Node 20+
# OR for Node 18:
# export $(cat .env | xargs) && node server.js
```

Open http://localhost:3000. OAuth will redirect to `http://localhost:3000/oauth2callback` — make sure you added that URI in Google Cloud Console (Step 1.4 above).

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `redirect_uri_mismatch` on OAuth | The URI in Google Cloud Console must match `APP_URL/oauth2callback` *exactly*. Check trailing slashes, `http` vs `https`. |
| "Gmail not connected" after sending | Token was revoked or `tokens.json` got wiped (Render free tier loses files on restart/redeploy). Click **Connect** again — the refresh_token is persisted across deploys only if you're on a paid plan with a disk, or you manually store it elsewhere. For free tier, expect to reconnect after each redeploy. |
| Email sends but From is `isha.singh@joveo.com` instead of `ishaa@joveo.com` | The send-as alias isn't set up in Gmail yet (Step 2). Gmail silently falls back to the authed address if the alias isn't verified. |
| 403 on `gmail.send` | OAuth consent screen is in "Testing" and the authed account isn't added as a Test User. Go to OAuth consent screen → Test users → add the email. |
| AI dot is red | Neither `GROQ_API_KEY` nor `NVIDIA_API_KEY` is set, or both keys are invalid/rate-limited. Check Render → Logs. |
| PDF not attached | Check `assets/contract.pdf` is in the repo and deployed. The publisher must be classified as `programmatic` (check the badge on the gap card). |
| Render free-tier app is slow to wake up | Known Render free-tier cold-start (~30s). Upgrade to Starter ($7/mo) for always-on, or ping it on a schedule with UptimeRobot. |

---

## Notes

- Zero npm dependencies — uses only Node built-ins (`http`, `https`, `fs`, `crypto`, `url`). The Render build is instant.
- All secrets are env-var-only. No hardcoded fallbacks. If a key is missing, the relevant feature simply degrades (AI dot goes red, Gmail connect throws a clear error).
- Refresh tokens are persisted in `tokens.json` and auto-used to mint fresh access tokens. One OAuth consent lasts until revoked.
- The prompt sent to Groq/NVIDIA includes the first 80 names of your existing network as explicit exclusions, plus a note that there are ~1,400 more — this cuts duplicate suggestions at the source, on top of the client-side `inNetwork()` dedup filter.
