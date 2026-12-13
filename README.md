# Claude chat with web search

A personal, Perplexity-style chat page. You type a question, Claude searches the web when it needs to, and the answer shows numbered citations and source cards.

- **Page** (`web/`): Vite + React + TypeScript, hosted on GitHub Pages. Chats are kept in your browser only.
- **Server** (`server/`): a small Node (TypeScript) service on Railway that holds the Claude API key, checks a password, and streams Claude's answer back. The key never reaches the page.

```
browser (GitHub Pages)  --password-->  Railway server  --API key-->  Claude API (+ web search)
```

## Cost control

Use a **separate Claude Console workspace** for this page so its spend is capped on its own:

1. In the [Claude Console](https://platform.claude.com), go to **Settings > Workspaces** and create a workspace, e.g. `Chat`.
2. Open it and set a **Monthly limit** under spend limits. Optionally add an email alert below that amount.
3. Create an **API key inside that workspace**. This is the only key the server uses.

When the limit is reached, the page says so in the chat instead of failing silently.

Other things that keep cost down:

- Model picker: **Sonnet 5.5** (default), **Opus 5.5** (best answers, about twice the price), **Haiku 5.5** (cheapest).
- **Log out** in the sidebar clears the saved password from this browser and asks for it again.
- **Monthly limit bar** in the sidebar: shows how much of the API key's monthly spend limit is left this month, as a percentage. The server estimates each answer's cost (tokens at list price plus $0.01 per web search), converts it with `USD_TO_LIMIT` and keeps a per-month tally in `balance.json` on the service's Railway volume (`/data`). Set the limit with the `MONTHLY_LIMIT`, `LIMIT_CURRENCY` and `USD_TO_LIMIT` service variables. It is an estimate and does not see other use of the same key.
- Depth picker: **Quick / Normal / Deep** sets Claude's effort (`low` / `medium` / `high`).
- **Files**: Claude can make files (Word, Excel, PDF, charts, CSV) with the code execution tool. Each one shows as a card under the answer; the server fetches it from the Claude Files API with its key. Code execution costs nothing extra when web search is on, as it is here. The files stay in the workspace's Files API storage until deleted there.
- At most 5 web searches per answer (web search is billed per search on top of tokens).
- Only the last 20 turns of a chat are sent back to Claude, as plain text.
- Each answer shows its model, search count and token usage underneath.

## Setup

### 1. Railway

The service runs in the Railway project **claude-chat**, service **server**, deployed from this repo's `server/` folder by the **Deploy server** workflow on every push to `main` that changes it (Railway's own auto deploy needs its GitHub App on the repo, which isn't installed). It has a 500 MB volume at `/data` for the spend tally and a health check at `/health`.

Service variables:

| Variable | Value |
|---|---|
| `ANTHROPIC_API_KEY` | copied from the GitHub secret of the same name (see below) |
| `ACCESS_PASSWORD` | copied from the GitHub secret of the same name (see below) |
| `ALLOWED_ORIGINS` | `https://alirezanasseh.github.io,http://localhost:5173` |
| `DEFAULT_MODEL` | `claude-sonnet-5-5` |
| `MONTHLY_LIMIT`, `LIMIT_CURRENCY`, `USD_TO_LIMIT` | `5`, `EUR`, `0.92` |
| `DATA_DIR` | `/data` |

`ANTHROPIC_API_KEY` and `ACCESS_PASSWORD` stay in this repo's GitHub secrets, as before. The **Deploy server** workflow copies them into the service's variables before each deploy. It needs one more repo secret, `RAILWAY_TOKEN`: a project token made in Railway under **claude-chat > Settings > Tokens** for the `production` environment. After changing either secret, run **Actions > Deploy server > Run workflow**.

Public URL: `https://server-production-b1c16aac.up.railway.app`

### 2. GitHub Pages

1. **Settings > Pages > Build and deployment > Source: GitHub Actions.**
2. Optional: **Settings > Secrets and variables > Actions > Variables:** `SERVER_URL` = the server URL. Without it the page workflow uses the Railway URL above.
3. **Actions > Deploy page > Run workflow** (it also runs on every push to `main` that changes `web/`).

The page is then at `https://<your-github-user>.github.io/claude-chat/`. Open it, enter the password once (it's saved in that browser), and ask away.

GitHub Pages from a **private** repo needs a paid GitHub plan. On the free plan, make the repo public: there are no secrets in the code.

### Allowed origins

The server only answers requests from the origins in `ALLOWED_ORIGINS`. If the page lives somewhere else (a custom domain), add that origin there; Railway redeploys the service.

## Local development

```bash
# Server (terminal 1)
cd server && npm ci
cp .env.example .env        # fill in ANTHROPIC_API_KEY and ACCESS_PASSWORD; .env is git-ignored
npm run dev                 # http://localhost:8787

# Page (terminal 2)
cd web && npm ci
VITE_WORKER_URL=http://localhost:8787 npm run dev   # http://localhost:5173
```

## How it works

- The page sends the chat as plain text plus the chosen model and depth to `POST /chat` with `Authorization: Bearer <password>`.
- The server checks the password and origin, then calls the Messages API with streaming, the `web_search_20260318` server tool, and adaptive thinking (the model's default).
- For Opus 5.5 and Sonnet 5.5 the request also turns on Anthropic's server-side refusal fallback (`fallbacks: "default"`), so a request the main model declines can be answered by the fallback model. Haiku 5.5 has no fallback; a declined answer shows a short message.
- The server streams one JSON object per line back to the page: `searching`, `sources`, `text`, `cite`, `done` or `error`.
