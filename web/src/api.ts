export type Source = { url: string; title: string; age?: string | null; cited?: boolean };

/** A file Claude made with code execution, kept in the Claude Files API. */
export type OutFile = { id: string; name: string; size: number; mime: string };

/** How much of the API key's monthly limit is used this month (estimated by the server). */
export type Balance = {
  month: string;
  limit: number;
  currency: string;
  used: number;
  percent_left: number;
  since: string;
};

export type StreamEvent =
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
      cost_usd?: number;
      percent_of_limit?: number | null;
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
  container?: string;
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
      body: JSON.stringify({
        messages: opts.messages,
        model: opts.model,
        effort: opts.effort,
        container: opts.container,
      }),
      signal: opts.signal,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ChatError("network", "Couldn't reach the server. Check the server URL in settings.");
  }

  if (!res.ok || !res.body) {
    let code = "http_" + res.status;
    let message = `The server answered with status ${res.status}.`;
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

export async function getBalance(workerUrl: string, password: string): Promise<Balance | null> {
  let res: Response;
  try {
    res = await fetch(trimSlash(workerUrl) + "/balance", {
      headers: { Authorization: `Bearer ${password}` },
    });
  } catch {
    throw new ChatError("network", "Couldn't reach the server.");
  }
  const data = (await res.json().catch(() => ({}))) as { balance?: Balance | null; code?: string; message?: string };
  if (!res.ok) throw new ChatError(data.code ?? "http_" + res.status, data.message ?? `Status ${res.status}.`);
  return data.balance ?? null;
}

/** Fetches a file through the server (it holds the API key) and saves it in the browser. */
export async function downloadFile(workerUrl: string, password: string, file: OutFile): Promise<void> {
  let res: Response;
  try {
    res = await fetch(trimSlash(workerUrl) + "/files/" + encodeURIComponent(file.id), {
      headers: { Authorization: `Bearer ${password}` },
    });
  } catch {
    throw new ChatError("network", "Couldn't reach the server.");
  }
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { code?: string; message?: string };
    throw new ChatError(data.code ?? "http_" + res.status, data.message ?? `Status ${res.status}.`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function trimSlash(url: string): string {
  let u = url;
  while (u.endsWith("/")) u = u.slice(0, -1);
  return u;
}

/** Removes the inline citation links the page adds, before sending history back. */
export function stripCitations(text: string): string {
  return text.replace(/\s?\[\d+\]\([^)]*\)/g, "");
}
