import Anthropic from "@anthropic-ai/sdk";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream";
import { BalanceStore, type MonthTally } from "./store.js";

export interface Env {
  ANTHROPIC_API_KEY: string; // service variable (secret)
  ACCESS_PASSWORD: string; // service variable (secret)
  ALLOWED_ORIGINS: string; // comma-separated, e.g. "https://you.github.io,http://localhost:5173"
  DEFAULT_MODEL?: string;
  ANTHROPIC_BASE_URL?: string; // optional, for local testing against a mock
  DATA_DIR?: string; // folder for balance.json (the estimated spend per calendar month)
  MONTHLY_LIMIT?: string; // the API key's monthly spend limit, e.g. "5"
  LIMIT_CURRENCY?: string; // currency of that limit, e.g. "EUR"
  USD_TO_LIMIT?: string; // how much of that currency one US dollar is, e.g. "0.92"
}

// Estimated USD prices per million tokens, for the monthly usage tally.
// Fallback models are listed too, since a declined request can be answered by one.
const PRICES: Record<string, { input: number; output: number }> = {
  "claude-opus-5-5": { input: 4, output: 20 },
  "claude-sonnet-5-5": { input: 2, output: 10 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
  "claude-opus-5": { input: 5, output: 25 },
  "claude-opus-4-8": { input: 5, output: 25 },
  "claude-sonnet-5": { input: 2, output: 10 },
};
const WEB_SEARCH_USD = 0.01; // $10 per 1,000 searches

// Models the page may ask for. Anything else is rejected.
const MODELS: Record<string, { fallback: boolean }> = {
  "claude-opus-5-5": { fallback: true },
  "claude-sonnet-5-5": { fallback: true },
  "claude-haiku-5-5": { fallback: false }, // no server-side fallback for Haiku 5.5
};
const EFFORTS = ["low", "medium", "high"] as const;
type Effort = (typeof EFFORTS)[number];

const MAX_MESSAGES = 30;
const MAX_CHARS_PER_MESSAGE = 20_000;
const MAX_PAUSE_RESUMES = 3;

// How much of the monthly limit is used, as the page shows it.
type BalanceView = {
  month: string; // "2026-12"
  limit: number; // in the limit's currency
  currency: string;
  used: number; // estimated, in the limit's currency
  percent_left: number; // 0-100
  since: string; // when this month's tally started
};

type ChatMessage = { role: "user" | "assistant"; content: string };
type OutFile = { id: string; name: string; size: number; mime: string };

const FILE_ID = /^file_[A-Za-z0-9_-]{1,200}$/;
const CONTAINER_ID = /^[A-Za-z0-9_-]{1,200}$/;

// Events streamed to the page, one JSON object per line.
type OutEvent =
  | { type: "text"; text: string }
  | { type: "searching"; query: string }
  | { type: "sources"; sources: { url: string; title: string; age: string | null }[] }
  | { type: "cite"; sources: { url: string; title: string }[] }
  | { type: "file"; file: OutFile }
  | { type: "container"; id: string }
  | {
      type: "done";
      model: string;
      input_tokens: number;
      output_tokens: number;
      searches: number;
      cost_usd: number;
      percent_of_limit: number | null;
      balance: BalanceView | null;
    }
  | { type: "error"; code: string; message: string };

async function handle(request: Request, env: Env, store: BalanceStore): Promise<Response> {
  // Health check for Railway, before the origin and password checks.
  if (new URL(request.url).pathname === "/health") {
    return new Response("ok", { headers: { "Content-Type": "text/plain" } });
  }
  const origin = request.headers.get("Origin") ?? "";
  const allowed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const cors = corsHeaders(allowed.includes(origin) ? origin : null);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: allowed.includes(origin) ? 204 : 403, headers: cors });
  }
  if (!allowed.includes(origin)) {
    return json({ code: "forbidden_origin", message: "This origin is not allowed." }, 403, cors);
  }

  const url = new URL(request.url);
  const isChat = url.pathname === "/chat" && request.method === "POST";
  const isBalance = url.pathname === "/balance" && request.method === "GET";
  const fileMatch = request.method === "GET" ? /^\/files\/([^/]+)$/.exec(url.pathname) : null;
  if (!isChat && !isBalance && !fileMatch) {
    return json({ code: "not_found", message: "Not found." }, 404, cors);
  }

  if (!env.ANTHROPIC_API_KEY || !env.ACCESS_PASSWORD) {
    return json({ code: "not_configured", message: "The server variables are not set yet." }, 500, cors);
  }

  const auth = request.headers.get("Authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!(await safeEqual(given, env.ACCESS_PASSWORD))) {
    return json({ code: "bad_password", message: "Wrong password." }, 401, cors);
  }

  if (isBalance) {
    return json({ balance: await readBalance(env, store) }, 200, cors);
  }
  if (fileMatch) {
    return downloadFile(env, fileMatch[1], cors);
  }

  let body: { messages?: unknown; model?: unknown; effort?: unknown; container?: unknown };
  try {
    body = await request.json();
  } catch {
    return json({ code: "bad_request", message: "Body must be JSON." }, 400, cors);
  }

  const messages = validateMessages(body.messages);
  if (typeof messages === "string") {
    return json({ code: "bad_request", message: messages }, 400, cors);
  }
  const model =
    typeof body.model === "string" && body.model in MODELS
      ? body.model
      : env.DEFAULT_MODEL && env.DEFAULT_MODEL in MODELS
        ? env.DEFAULT_MODEL
        : "claude-opus-5-5";
  const effort: Effort =
    typeof body.effort === "string" && (EFFORTS as readonly string[]).includes(body.effort)
      ? (body.effort as Effort)
      : "medium";
  const container =
    typeof body.container === "string" && CONTAINER_ID.test(body.container) ? body.container : undefined;

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  // If the page goes away mid-answer, writes fail quietly and the answer still runs to the end,
  // so its cost is counted in the monthly tally.
  const send = (e: OutEvent) =>
    writer.write(encoder.encode(JSON.stringify(e) + "\n")).catch(() => {});

  void runChat(env, store, model, effort, messages, container, send)
    .catch((err) => {
      console.error("chat failed:", err);
      return send(toErrorEvent(err));
    })
    .finally(() => writer.close().catch(() => {}));

  return new Response(readable, {
    headers: {
      ...cors,
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

async function runChat(
  env: Env,
  store: BalanceStore,
  model: string,
  effort: Effort,
  history: ChatMessage[],
  previousContainer: string | undefined,
  send: (e: OutEvent) => Promise<void>,
) {
  const client = makeClient(env);
  const today = new Date().toISOString().slice(0, 10);

  const messages: Anthropic.Beta.Messages.BetaMessageParam[] = history.map((m) => ({
    role: m.role,
    content: m.content,
  }));

  let searches = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let servedBy = model;
  let costUsd = 0;
  // The page sends back the container of the chat's last answer, so files made earlier in the chat
  // can be read and changed. It may have expired; then the answer starts in a new one.
  let containerId = previousContainer;
  const sentFiles = new Set<string>();

  const sendFiles = async (block: Anthropic.Beta.Messages.BetaContentBlock) => {
    if (block.type !== "bash_code_execution_tool_result" && block.type !== "code_execution_tool_result") return;
    const result = block.content;
    if (!("content" in result) || !Array.isArray(result.content)) return;
    for (const out of result.content) {
      if (sentFiles.has(out.file_id)) continue;
      sentFiles.add(out.file_id);
      try {
        const meta = await client.files.retrieveMetadata(out.file_id);
        await send({
          type: "file",
          file: { id: meta.id, name: meta.filename, size: meta.size_bytes, mime: meta.mime_type },
        });
      } catch (err) {
        console.error("could not read file metadata:", err);
      }
    }
  };

  for (let resume = 0; resume <= MAX_PAUSE_RESUMES; resume++) {
    const params = {
      model,
      max_tokens: 32000,
      system:
        `You are a research assistant in a personal chat page. Today is ${today}. ` +
        "Search the web whenever the question needs current, local or specific facts, and don't search for things you can answer reliably without it. " +
        "Answer directly first, then give supporting detail. Keep answers short unless the question needs depth. " +
        "Use Markdown for lists and tables when they help. Write in the language the user writes in. " +
        "When the user asks for a file (a Word document, spreadsheet, PDF, slide deck, chart, CSV and so on), " +
        "make it with the code execution tool by running Python or bash. " +
        "Only files saved at the top level of $OUTPUT_DIR reach the user, as download buttons under your answer; files anywhere else stay in the sandbox. " +
        "$OUTPUT_DIR is new and empty for every bash command, so save or copy the file into it in the same command that finishes it, " +
        'e.g. `python make_deck.py && cp deck.pptx "$OUTPUT_DIR/" && ls "$OUTPUT_DIR"`, and check the ls output. ' +
        "To give back a file made earlier in this chat, copy it into $OUTPUT_DIR again. " +
        "Put only the files the user asked for there, with clear names. Never say you made a file unless the ls shows it in $OUTPUT_DIR. " +
        "Tell the user the file is in the download button below your answer. The code sandbox has no internet access.",
      messages,
      tools: [
        { type: "web_search_20260318" as const, name: "web_search" as const, max_uses: 5 },
        { type: "code_execution_20260521" as const, name: "code_execution" as const },
      ],
      ...(containerId ? { container: containerId } : {}),
      output_config: { effort },
      ...(MODELS[model].fallback
        ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }
        : {}),
    };
    let stream = client.beta.messages.stream(params);
    if (containerId && resume === 0) {
      try {
        await stream.withResponse();
      } catch (err) {
        if (!(err instanceof Anthropic.APIError) || !/container/i.test(err.message)) throw err;
        containerId = undefined;
        delete (params as { container?: string }).container;
        stream = client.beta.messages.stream(params);
      }
    }

    // Per text block: the sources it cites, sent once the block ends.
    const blockCites = new Map<number, Map<string, string>>();

    stream.on("contentBlock", (block) => {
      if (block.type === "server_tool_use" && block.name === "web_search") {
        searches++;
        const query = (block.input as { query?: unknown })?.query;
        void send({ type: "searching", query: typeof query === "string" ? query : "" });
      } else if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
        void send({
          type: "sources",
          sources: block.content.map((r) => ({ url: r.url, title: r.title, age: r.page_age })),
        });
      } else {
        void sendFiles(block);
      }
    });

    for await (const event of stream) {
      if (event.type === "content_block_delta") {
        if (event.delta.type === "text_delta") {
          await send({ type: "text", text: event.delta.text });
        } else if (
          event.delta.type === "citations_delta" &&
          event.delta.citation.type === "web_search_result_location"
        ) {
          const c = event.delta.citation;
          if (!blockCites.has(event.index)) blockCites.set(event.index, new Map());
          blockCites.get(event.index)!.set(c.url, c.title ?? c.url);
        }
      } else if (event.type === "content_block_stop") {
        const cites = blockCites.get(event.index);
        if (cites && cites.size > 0) {
          await send({
            type: "cite",
            sources: [...cites].map(([url, title]) => ({ url, title })),
          });
          blockCites.delete(event.index);
        }
      }
    }

    const final = await stream.finalMessage();
    console.log("answer blocks:", JSON.stringify(final.content.map(describeBlock)));
    for (const block of final.content) await sendFiles(block);
    if (final.container?.id && final.container.id !== containerId) {
      containerId = final.container.id;
      await send({ type: "container", id: containerId });
    }
    inputTokens += final.usage.input_tokens + (final.usage.cache_read_input_tokens ?? 0);
    outputTokens += final.usage.output_tokens;
    servedBy = final.model;
    costUsd += estimateCost(final.model in PRICES ? final.model : model, final.usage);

    if (final.stop_reason === "refusal") {
      await addSpend(env, store, costUsd);
      await send({
        type: "error",
        code: "refusal",
        message: "Claude declined to answer this one. Try asking it another way.",
      });
      return;
    }
    if (final.stop_reason === "pause_turn") {
      // Server-side search loop paused: send the turn back unchanged to continue it.
      messages.push({ role: "assistant", content: final.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
      continue;
    }
    break;
  }

  const balance = await addSpend(env, store, costUsd);
  const limit = limitSettings(env);
  await send({
    type: "done",
    model: servedBy,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    searches,
    cost_usd: costUsd,
    percent_of_limit: limit ? round((costUsd * limit.rate * 100) / limit.amount, 2) : null,
    balance,
  });
}

// Shape of a response block without its text, for the logs.
function describeBlock(block: Anthropic.Beta.Messages.BetaContentBlock): unknown {
  if (block.type === "text" || block.type === "thinking") return block.type;
  if (block.type === "server_tool_use") {
    const cmd = (block.input as { command?: unknown })?.command;
    return { type: block.type, name: block.name, command: typeof cmd === "string" ? cmd.slice(0, 200) : undefined };
  }
  const content = (block as { content?: unknown }).content;
  if (content && typeof content === "object" && !Array.isArray(content)) {
    const c = content as Record<string, unknown>;
    return {
      type: block.type,
      contentType: c.type,
      keys: Object.keys(c),
      outputs: Array.isArray(c.content) ? c.content : undefined,
      error: c.error_code,
    };
  }
  return { type: block.type, items: Array.isArray(content) ? content.length : undefined };
}

function makeClient(env: Env): Anthropic {
  return new Anthropic({
    apiKey: env.ANTHROPIC_API_KEY,
    ...(env.ANTHROPIC_BASE_URL ? { baseURL: env.ANTHROPIC_BASE_URL } : {}),
  });
}

async function downloadFile(env: Env, fileId: string, cors: Record<string, string>): Promise<Response> {
  if (!FILE_ID.test(fileId)) return json({ code: "bad_request", message: "Bad file id." }, 400, cors);
  const client = makeClient(env);
  try {
    const meta = await client.files.retrieveMetadata(fileId);
    const content = await client.files.download(fileId);
    return new Response(content.body, {
      headers: {
        ...cors,
        "Content-Type": meta.mime_type || "application/octet-stream",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(meta.filename)}`,
        "Access-Control-Expose-Headers": "Content-Disposition",
        "Cache-Control": "private, max-age=3600",
      },
    });
  } catch (err) {
    if (err instanceof Anthropic.NotFoundError) {
      return json({ code: "not_found", message: "This file is gone." }, 404, cors);
    }
    console.error("file download failed:", err);
    return json({ code: "file_error", message: "Couldn't download this file." }, 502, cors);
  }
}

type UsageLike = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  server_tool_use?: { web_search_requests?: number | null } | null;
};

function estimateCost(model: string, usage: UsageLike): number {
  const p = PRICES[model] ?? PRICES["claude-opus-5-5"];
  const perToken = (usd: number) => usd / 1_000_000;
  return (
    usage.input_tokens * perToken(p.input) +
    (usage.cache_creation_input_tokens ?? 0) * perToken(p.input) * 1.25 +
    (usage.cache_read_input_tokens ?? 0) * perToken(p.input) * 0.05 +
    usage.output_tokens * perToken(p.output) +
    (usage.server_tool_use?.web_search_requests ?? 0) * WEB_SEARCH_USD
  );
}

function round(n: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function limitSettings(env: Env): { amount: number; currency: string; rate: number } | null {
  const amount = Number(env.MONTHLY_LIMIT);
  const rate = Number(env.USD_TO_LIMIT ?? "1");
  if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(rate) || rate <= 0) return null;
  return { amount, currency: env.LIMIT_CURRENCY || "USD", rate };
}

// Calendar month in UTC, e.g. "2026-12".
function monthKey(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

function view(env: Env, month: string, t: MonthTally): BalanceView | null {
  const limit = limitSettings(env);
  if (!limit) return null;
  const used = t.usd * limit.rate;
  const left = Math.min(100, Math.max(0, 100 - (used / limit.amount) * 100));
  return {
    month,
    limit: limit.amount,
    currency: limit.currency,
    used: round(used, 4),
    percent_left: round(left, 1),
    since: t.since,
  };
}

async function readBalance(env: Env, store: BalanceStore): Promise<BalanceView | null> {
  const month = monthKey();
  const t = (await store.get(month)) ?? { usd: 0, since: new Date().toISOString() };
  return view(env, month, t);
}

// One person uses this page, and the store queues its writes, so read-then-write is good enough.
async function addSpend(env: Env, store: BalanceStore, usd: number): Promise<BalanceView | null> {
  try {
    const month = monthKey();
    const t = await store.add(month, usd);
    return view(env, month, t);
  } catch (err) {
    console.error("could not save spend:", err);
    return null;
  }
}

function toErrorEvent(err: unknown): OutEvent {
  if (err instanceof Anthropic.APIError) {
    const type = (err as { type?: string | null }).type ?? "";
    const code = (err as { errorCode?: string | null }).errorCode ?? "";
    if (code.includes("spend_limit") || type === "billing_error") {
      return {
        type: "error",
        code: "spend_limit",
        message:
          "The monthly spend limit for this chat's Claude workspace has been reached. Raise it in the Claude Console, or wait until next month.",
      };
    }
    if (err instanceof Anthropic.AuthenticationError || type === "authentication_error") {
      return { type: "error", code: "api_key", message: "The Claude API key on the server was refused. Check the ANTHROPIC_API_KEY variable." };
    }
    if (err instanceof Anthropic.RateLimitError || type === "rate_limit_error") {
      return { type: "error", code: "rate_limit", message: "Too many requests right now. Wait a minute and try again." };
    }
    if (type === "overloaded_error" || err.status === 529) {
      return { type: "error", code: "overloaded", message: "Claude is busy right now. Try again in a moment." };
    }
    if (err instanceof Anthropic.APIConnectionError) {
      return { type: "error", code: "connection", message: "The server couldn't reach the Claude API. Try again." };
    }
    return { type: "error", code: type || "api_error", message: `Claude API error: ${err.message}` };
  }
  return { type: "error", code: "internal", message: "Something went wrong on the server." };
}

function validateMessages(raw: unknown): ChatMessage[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "messages must be a non-empty array.";
  const msgs = raw.slice(-MAX_MESSAGES);
  // The trimmed history must start with a user turn.
  while (msgs.length && (msgs[0] as ChatMessage)?.role !== "user") msgs.shift();
  const out: ChatMessage[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== "object") return "Each message must be an object.";
    const { role, content } = m as Record<string, unknown>;
    if (role !== "user" && role !== "assistant") return "role must be user or assistant.";
    if (typeof content !== "string" || !content.trim()) return "content must be a non-empty string.";
    if (content.length > MAX_CHARS_PER_MESSAGE) return "A message is too long.";
    const prev = out[out.length - 1];
    if (prev && prev.role === role) return "Messages must alternate between user and assistant.";
    out.push({ role, content });
  }
  if (!out.length || out[out.length - 1].role !== "user") return "The last message must be from the user.";
  return out;
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const va = new Uint8Array(ha);
  const vb = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0 && a.length > 0;
}

function corsHeaders(origin: string | null): Record<string, string> {
  const h: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

function json(data: unknown, status: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

// ---- Node HTTP server ----

function readEnv(): Env {
  const e = process.env;
  return {
    ANTHROPIC_API_KEY: e.ANTHROPIC_API_KEY ?? "",
    ACCESS_PASSWORD: e.ACCESS_PASSWORD ?? "",
    ALLOWED_ORIGINS: e.ALLOWED_ORIGINS ?? "https://alirezanasseh.github.io,http://localhost:5173",
    DEFAULT_MODEL: e.DEFAULT_MODEL || "claude-sonnet-5-5",
    ANTHROPIC_BASE_URL: e.ANTHROPIC_BASE_URL || undefined,
    DATA_DIR: e.DATA_DIR || e.RAILWAY_VOLUME_MOUNT_PATH || "./data",
    MONTHLY_LIMIT: e.MONTHLY_LIMIT ?? "5",
    LIMIT_CURRENCY: e.LIMIT_CURRENCY ?? "EUR",
    USD_TO_LIMIT: e.USD_TO_LIMIT ?? "0.92",
  };
}

const env = readEnv();
const store = new BalanceStore(env.DATA_DIR!);
const port = Number(process.env.PORT ?? 8787);

const server = createServer(async (req, res) => {
  try {
    const hasBody = req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS";
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
      else if (v !== undefined) headers.set(k, v);
    }
    const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
      method: req.method,
      headers,
      body: hasBody ? (Readable.toWeb(req) as ReadableStream<Uint8Array>) : undefined,
      duplex: "half",
    } as RequestInit);

    const response = await handle(request, env, store);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    if (response.body) {
      res.flushHeaders();
      // pipeline cancels the answer stream if the page goes away, so the server stops writing to it.
      pipeline(Readable.fromWeb(response.body as import("node:stream/web").ReadableStream), res, () => {});
    } else {
      res.end();
    }
  } catch (err) {
    console.error("request failed:", err);
    if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "internal", message: "Something went wrong on the server." }));
  }
});

// Long answers with several searches can take minutes.
server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

process.on("unhandledRejection", (err) => console.error("unhandled rejection:", err));

server.listen(port, () => {
  console.log(`claude-chat server listening on :${port}, tally in ${env.DATA_DIR}`);
  if (!env.ANTHROPIC_API_KEY || !env.ACCESS_PASSWORD) {
    console.warn("ANTHROPIC_API_KEY or ACCESS_PASSWORD is not set; /chat and /balance answer not_configured.");
  }
});

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => server.close(() => process.exit(0)));
}
