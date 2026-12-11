export type Source = { url: string; title: string; age?: string | null; cited?: boolean };

export type Balance = { credit: number; spent: number; remaining: number; since: string };

export type StreamEvent =
  | { type: "text"; text: string }
  | { type: "searching"; query: string }
  | { type: "sources"; sources: { url: string; title: string; age: string | null }[] }
  | { type: "cite"; sources: { url: string; title: string }[] }
  | {
      type: "done";
      model: string;
      input_tokens: number;
      output_tokens: number;
      searches: number;
      cost_usd?: number;
      balance?: Balance | null;
    }
  | { type: "error"; code: string; message: string };

export class ChatError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function streamChat(opts: {
  workerUrl: string;
  password: string;
  model: string;
  effort: string;
  messages: { role: "user" | "assistant"; content: string }[];
  signal: AbortSignal;
  onEvent: (e: StreamEvent) => void;
}): Promise<void> {
  let res: Response;
  try {
    res = await fetch(opts.workerUrl.replace(/\/+$/, "") + "/chat", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${opts.password}`,
      },
      body: JSON.stringify({ messages: opts.messages, model: opts.model, effort: opts.effort }),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ChatError("network", "Couldn't reach the Worker. Check the Worker URL in settings.");
  }

  if (!res.ok || !res.body) {
    let code = "http_" + res.status;
    let message = `The Worker answered with status ${res.status}.`;
    try {
      const data = (await res.json()) as { code?: string; message?: string };
      if (data.code) code = data.code;
      if (data.message) message = data.message;
    } catch {
      /* not JSON */
    }
    throw new ChatError(code, message);
  }

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) opts.onEvent(JSON.parse(line) as StreamEvent);
    }
  }
  if (buffer.trim()) opts.onEvent(JSON.parse(buffer) as StreamEvent);
}

async function balanceRequest(workerUrl: string, password: string, init: RequestInit): Promise<Balance | null> {
  let res: Response;
  try {
    res = await fetch(trimSlash(workerUrl) + "/balance", {
      ...init,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${password}` },
    });
  } catch {
    throw new ChatError("network", "Couldn't reach the Worker.");
  }
  const data = (await res.json().catch(() => ({}))) as { balance?: Balance | null; code?: string; message?: string };
  if (!res.ok) throw new ChatError(data.code ?? "http_" + res.status, data.message ?? `Status ${res.status}.`);
  return data.balance ?? null;
}

function trimSlash(url: string): string {
  let u = url;
  while (u.endsWith("/")) u = u.slice(0, -1);
  return u;
}

export function getBalance(workerUrl: string, password: string) {
  return balanceRequest(workerUrl, password, { method: "GET" });
}

/** Sets the current credit in US dollars; the Worker starts a fresh tally from now. */
export function setCredit(workerUrl: string, password: string, credit: number) {
  return balanceRequest(workerUrl, password, { method: "POST", body: JSON.stringify({ credit }) });
}

/** Removes the inline citation links the page adds, before sending history back. */
export function stripCitations(text: string): string {
  return text.replace(/\s?\[\d+\]\([^)]*\)/g, "");
}
