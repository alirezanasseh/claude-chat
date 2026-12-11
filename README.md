# Claude chat with web search

A personal, Perplexity-style chat page. You type a question, Claude searches the web when it needs to, and the answer shows numbered citations and source cards.

- **Page** (`web/`): Vite + React + TypeScript, hosted on GitHub Pages. Chats are kept in your browser only.
- **Worker** (`worker/`): a Cloudflare Worker that holds the Claude API key, checks a password, and streams Claude's answer back. The key never reaches the page.

```
browser (GitHub Pages)  --password-->  Cloudflare Worker  --API key-->  Claude API (+ web search)
```

## Cost control

Use a **separate Claude Console workspace** for this page so its spend is capped on its own:

1. In the [Claude Console](https://platform.claude.com), go to **Settings > Workspaces** and create a workspace, e.g. `Chat`.
2. Open it and set a **Monthly limit** under spend limits. Optionally add an email alert below that amount.
3. Create an **API key inside that workspace**. This is the only key the Worker uses.

When the limit is reached, the page says so in the chat instead of failing silently.

Other things that keep cost down:

- Model picker: **Sonnet 5.5** (default), **Opus 5.5** (best answers, about twice the price), **Haiku 5.5** (cheapest).
- **Log out** in the sidebar clears the saved password from this browser and asks for it again.
- **Monthly limit bar** in the sidebar: shows how much of the API key's monthly spend limit is left this month, as a percentage. The Worker estimates each answer's cost (tokens at list price plus $0.01 per web search), converts it with `USD_TO_LIMIT` and keeps a per-month tally in a Cloudflare KV namespace (`claude-chat-balance`). Set the limit with `MONTHLY_LIMIT`, `LIMIT_CURRENCY` and `USD_TO_LIMIT` in `worker/wrangler.toml`. It is an estimate and does not see other use of the same key.
- Depth picker: **Quick / Normal / Deep** sets Claude's effort (`low` / `medium` / `high`).
- At most 5 web searches per answer (web search is billed per search on top of tokens).
- Only the last 20 turns of a chat are sent back to Claude, as plain text.
- Each answer shows its model, search count and token usage underneath.

## Setup

### 1. Cloudflare

1. Sign in to Cloudflare. If you've never used Workers, open **Workers & Pages** once so Cloudflare gives you a `*.workers.dev` subdomain.
2. Note your **Account ID** (Workers & Pages overview, right side).
3. Create an API token: **My Profile > API Tokens > Create Token > "Edit Cloudflare Workers"** template.

### 2. GitHub repo secrets

In this repo: **Settings > Secrets and variables > Actions > New repository secret**:

| Secret | Value |
|---|---|
| `CLOUDFLARE_API_TOKEN` | the token from step 1.3 |
| `CLOUDFLARE_ACCOUNT_ID` | your Account ID |
| `ANTHROPIC_API_KEY` | the key from the separate Console workspace |
| `ACCESS_PASSWORD` | a long random password for the page (e.g. `openssl rand -base64 24`) |

The Deploy Worker workflow copies `ANTHROPIC_API_KEY` and `ACCESS_PASSWORD` into the Worker's own encrypted secrets. They are never built into the page.

### 3. Deploy the Worker

**Actions > Deploy Worker > Run workflow.** The log ends with the Worker URL, like `https://claude-chat.<your-subdomain>.workers.dev`.

<details>
<summary>Or deploy from your own machine</summary>

```bash
cd worker
npm ci
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put ACCESS_PASSWORD
npx wrangler deploy
```
</details>

### 4. GitHub Pages

1. **Settings > Pages > Build and deployment > Source: GitHub Actions.**
2. **Settings > Secrets and variables > Actions > Variables > New repository variable:** `WORKER_URL` = the Worker URL from step 3. (A variable, not a secret: the URL isn't secret, the password is.) Optional here: the page workflow falls back to `https://claude-chat.alireza-nasseh.workers.dev`.
3. **Actions > Deploy page > Run workflow.**

The page is then at `https://<your-github-user>.github.io/claude-chat/`. Open it, enter the password once (it's saved in that browser), and ask away.

GitHub Pages from a **private** repo needs a paid GitHub plan. On the free plan, make the repo public: there are no secrets in the code.

### Allowed origins

The Worker only answers requests from the origins in `worker/wrangler.toml` (`ALLOWED_ORIGINS`): `https://alirezanasseh.github.io` and `http://localhost:5173` for local work. If the page lives somewhere else (a custom domain), add that origin there and redeploy the Worker.

## Local development

```bash
# Worker (terminal 1)
cd worker && npm ci
printf 'ANTHROPIC_API_KEY=sk-ant-...\nACCESS_PASSWORD=dev\n' > .dev.vars   # git-ignored
npx wrangler dev            # http://localhost:8787

# Page (terminal 2)
cd web && npm ci
VITE_WORKER_URL=http://localhost:8787 npm run dev   # http://localhost:5173
```

## How it works

- The page sends the chat as plain text plus the chosen model and depth to `POST /chat` with `Authorization: Bearer <password>`.
- The Worker checks the password and origin, then calls the Messages API with streaming, the `web_search_20260318` server tool, and adaptive thinking (the model's default).
- For Opus 5.5 and Sonnet 5.5 the request also turns on Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a request the main model declines can be answered by the fallback model. Haiku 5.5 has no fallback; a declined answer shows a short message.
- The Worker streams one JSON object per line back to the page: `searching`, `sources`, `text`, `cite`, `done` or `error`.
