import { type ComponentProps, type ElementType, useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  Balance,
  ChatError,
  OutFile,
  Source,
  StreamEvent,
  downloadFile,
  getBalance,
  streamChat,
  stripCitations,
} from "./api";

type Msg = {
  role: "user" | "assistant";
  content: string;
  sources?: Source[];
  searches?: string[];
  files?: OutFile[];
  container?: string;
  meta?: string;
  error?: string;
  pending?: boolean;
};
type Chat = { id: string; title: string; updatedAt: number; messages: Msg[] };

const MODELS = [
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
];
const EFFORTS = [
  { id: "low", label: "Quick" },
  { id: "medium", label: "Normal" },
  { id: "high", label: "Deep" },
];
const HISTORY_SENT = 20; // earlier turns stay on screen but aren't sent, to keep cost down

const store = {
  get<T>(key: string, fallback: T): T {
    try {
      const v = localStorage.getItem(key);
      return v ? (JSON.parse(v) as T) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key: string, value: unknown) {
    localStorage.setItem(key, JSON.stringify(value));
  },
};

// A server URL saved in this browser before the move to Railway points at the old Cloudflare Worker.
// Ignore it so the page uses the built-in Railway URL.
function savedServerUrl(): string {
  const saved = store.get("workerUrl", "");
  return /\.workers\.dev\/?$/.test(saved) ? "" : saved;
}

const newId = () => Math.random().toString(36).slice(2) + Date.now().toString(36);

export default function App() {
  const [chats, setChats] = useState<Chat[]>(() => store.get("chats", []));
  const [activeId, setActiveId] = useState<string | null>(() => store.get("activeId", null));
  const [workerUrl, setWorkerUrl] = useState<string>(
    () => savedServerUrl() || import.meta.env.VITE_WORKER_URL || "",
  );
  const [password, setPassword] = useState<string>(() => store.get("password", ""));
  const [model, setModel] = useState<string>(() => store.get("modelChoice", MODELS[0].id));
  const [effort, setEffort] = useState<string>(() => store.get("effort", "medium"));
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [showSidebar, setShowSidebar] = useState(false);
  const [balance, setBalance] = useState<Balance | null | undefined>(undefined); // undefined = not loaded
  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => store.set("chats", chats), [chats]);
  useEffect(() => store.set("activeId", activeId), [activeId]);
  useEffect(() => store.set("modelChoice", model), [model]);
  useEffect(() => store.set("effort", effort), [effort]);
  useEffect(() => {
    if (!workerUrl || !password) setShowSettings(true);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!workerUrl || !password) {
      setBalance(undefined);
      return;
    }
    getBalance(workerUrl, password)
      .then(setBalance)
      .catch(() => setBalance(undefined));
  }, [workerUrl, password]);

  const active = useMemo(() => chats.find((c) => c.id === activeId) ?? null, [chats, activeId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [active?.messages]);

  function updateLast(chatId: string, fn: (m: Msg) => Msg) {
    setChats((cs) =>
      cs.map((c) =>
        c.id === chatId
          ? { ...c, updatedAt: Date.now(), messages: [...c.messages.slice(0, -1), fn(c.messages[c.messages.length - 1])] }
          : c,
      ),
    );
  }

  async function send() {
    const question = input.trim();
    if (!question || busy) return;
    if (!workerUrl || !password) {
      setShowSettings(true);
      return;
    }

    let chat = active;
    if (!chat) {
      chat = { id: newId(), title: question.slice(0, 60), updatedAt: Date.now(), messages: [] };
      setChats((cs) => [chat!, ...cs]);
      setActiveId(chat.id);
    }
    const chatId = chat.id;

    // History sent to Claude: earlier successful turns as plain text, then the new question.
    const history: { role: "user" | "assistant"; content: string }[] = [];
    for (let i = 0; i < chat.messages.length; i += 2) {
      const q = chat.messages[i];
      const a = chat.messages[i + 1];
      if (q?.role === "user" && a?.role === "assistant" && !a.error && a.content.trim()) {
        history.push({ role: "user", content: q.content });
        history.push({ role: "assistant", content: stripCitations(a.content) });
      }
    }
    const toSend = [...history.slice(-HISTORY_SENT), { role: "user" as const, content: question }];
    const container = [...chat.messages].reverse().find((m) => m.container)?.container;

    setChats((cs) =>
      cs.map((c) =>
        c.id === chatId
          ? {
              ...c,
              updatedAt: Date.now(),
              messages: [
                ...c.messages,
                { role: "user", content: question },
                { role: "assistant", content: "", sources: [], searches: [], pending: true },
              ],
            }
          : c,
      ),
    );
    setInput("");
    setBusy(true);

    const controller = new AbortController();
    abortRef.current = controller;

    const onEvent = (e: StreamEvent) => {
      if (e.type === "done" && e.balance) setBalance(e.balance);
      updateLast(chatId, (m) => applyEvent(m, e));
    };

    try {
      await streamChat({
        workerUrl,
        password,
        model,
        effort,
        messages: toSend,
        container,
        signal: controller.signal,
        onEvent,
      });
    } catch (err) {
      if ((err as Error).name === "AbortError") {
        updateLast(chatId, (m) => ({ ...m, meta: "Stopped" }));
      } else {
        const ce = err instanceof ChatError ? err : new ChatError("unknown", "Something went wrong.");
        updateLast(chatId, (m) => ({ ...m, error: ce.message }));
        if (ce.code === "bad_password") setShowSettings(true);
      }
    } finally {
      updateLast(chatId, (m) => ({ ...m, pending: false }));
      setBusy(false);
      abortRef.current = null;
    }
  }

  function newChat() {
    setActiveId(null);
    setShowSidebar(false);
  }

  function deleteChat(id: string) {
    setChats((cs) => cs.filter((c) => c.id !== id));
    if (id === activeId) setActiveId(null);
  }

  function logOut() {
    abortRef.current?.abort();
    setPassword("");
    store.set("password", "");
    setShowSidebar(false);
    setShowSettings(true);
  }

  async function download(file: OutFile) {
    try {
      await downloadFile(workerUrl, password, file);
    } catch (err) {
      alert(err instanceof Error ? err.message : "Couldn't download this file.");
    }
  }

  const sorted = [...chats].sort((a, b) => b.updatedAt - a.updatedAt);

  return (
    <div className="app">
      <aside className={`sidebar ${showSidebar ? "open" : ""}`}>
        <button className="new-chat" onClick={newChat}>
          + New chat
        </button>
        <nav>
          {sorted.map((c) => (
            <div key={c.id} className={`chat-item ${c.id === activeId ? "active" : ""}`}>
              <button
                className="chat-title"
                dir={textDir(c.title)}
                onClick={() => {
                  setActiveId(c.id);
                  setShowSidebar(false);
                }}
              >
                {c.title}
              </button>
              <button className="chat-delete" title="Delete chat" onClick={() => deleteChat(c.id)}>
                ×
              </button>
            </div>
          ))}
        </nav>
        {balance && <LimitBar balance={balance} />}
        <div className="sidebar-links">
          <button className="settings-link" onClick={() => setShowSettings(true)}>
            Settings
          </button>
          <button className="settings-link" onClick={logOut}>
            Log out
          </button>
        </div>
      </aside>

      <main>
        <header className="topbar">
          <button className="menu" onClick={() => setShowSidebar((s) => !s)} aria-label="Chats">
            ☰
          </button>
          <div className="pickers">
            <select value={model} onChange={(e) => setModel(e.target.value)} aria-label="Model">
              {MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
            <select value={effort} onChange={(e) => setEffort(e.target.value)} aria-label="Depth">
              {EFFORTS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>
        </header>

        <section className="thread">
          {!active || active.messages.length === 0 ? (
            <div className="empty">
              <h1>Ask anything</h1>
              <p>Claude searches the web when it needs to and shows where its answer came from.</p>
            </div>
          ) : (
            active.messages.map((m, i) =>
              m.role === "user" ? <UserMsg key={i} m={m} /> : <AnswerMsg key={i} m={m} onDownload={download} />,
            )
          )}
          <div ref={bottomRef} />
        </section>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <textarea
            value={input}
            placeholder={active ? "Ask a follow-up" : "Ask anything"}
            dir={textDir(input) ?? "auto"}
            rows={1}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {busy ? (
            <button type="button" className="stop" onClick={() => abortRef.current?.abort()}>
              Stop
            </button>
          ) : (
            <button type="submit" disabled={!input.trim()}>
              Send
            </button>
          )}
        </form>
      </main>

      {showSettings && (
        <Settings
          workerUrl={workerUrl}
          password={password}
          onSave={(url, pw) => {
            setWorkerUrl(url);
            setPassword(pw);
            store.set("workerUrl", url);
            store.set("password", pw);
            setShowSettings(false);
          }}
          onClose={() => setShowSettings(false)}
        />
      )}
    </div>
  );
}

function applyEvent(m: Msg, e: StreamEvent): Msg {
  switch (e.type) {
    case "text":
      return { ...m, content: m.content + e.text };
    case "searching":
      return { ...m, searches: [...(m.searches ?? []), e.query] };
    case "sources": {
      const sources = [...(m.sources ?? [])];
      for (const s of e.sources) if (!sources.some((x) => x.url === s.url)) sources.push({ ...s });
      return { ...m, sources };
    }
    case "cite": {
      const sources = [...(m.sources ?? [])];
      const marks: string[] = [];
      for (const s of e.sources) {
        let idx = sources.findIndex((x) => x.url === s.url);
        if (idx < 0) {
          sources.push({ url: s.url, title: s.title });
          idx = sources.length - 1;
        }
        sources[idx] = { ...sources[idx], cited: true };
        marks.push(`[${idx + 1}](${s.url})`);
      }
      return { ...m, sources, content: m.content + " " + marks.join("") };
    }
    case "file":
      return { ...m, files: [...(m.files ?? []).filter((f) => f.id !== e.file.id), e.file] };
    case "container":
      return { ...m, container: e.id };
    case "done": {
      const name = MODELS.find((x) => x.id === e.model)?.label ?? e.model;
      const searches = e.searches ? ` · ${e.searches} search${e.searches > 1 ? "es" : ""}` : "";
      const cost =
        typeof e.percent_of_limit === "number" ? ` · ≈ ${formatPercent(e.percent_of_limit)} of monthly limit` : "";
      return {
        ...m,
        meta: `${name}${searches} · ${e.input_tokens.toLocaleString()} in / ${e.output_tokens.toLocaleString()} out tokens${cost}`,
      };
    }
    case "error":
      return { ...m, error: e.message };
  }
}

type HastNode = { type: string; tagName?: string; value?: string; children?: HastNode[] };

const RTL_CHAR = /[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}]/gu;
const LETTER = /\p{L}/gu;

/** Right-to-left when most letters are from a right-to-left script, so a Persian line that starts with an English word still reads right to left. */
function textDir(text: string): "rtl" | "ltr" | undefined {
  const letters = text.match(LETTER)?.length ?? 0;
  if (!letters) return undefined;
  const rtl = text.match(RTL_CHAR)?.length ?? 0;
  return rtl >= letters - rtl ? "rtl" : "ltr";
}

// Inline code is usually an English name or path, so it doesn't decide the direction.
function hastText(node: HastNode | undefined): string {
  if (!node) return "";
  if (node.type === "text") return node.value ?? "";
  if (node.tagName === "code" || node.tagName === "pre") return "";
  return (node.children ?? []).map(hastText).join("");
}

function directed<T extends ElementType>(Tag: T) {
  return ({ node, ...props }: ComponentProps<T> & { node?: HastNode }) => {
    const Component = Tag as ElementType;
    return <Component {...props} dir={textDir(hastText(node))} />;
  };
}

const DIRECTED_BLOCKS = Object.fromEntries(
  (["p", "li", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "td", "th", "table"] as const).map(
    (tag) => [tag, directed(tag)],
  ),
);

function UserMsg({ m }: { m: Msg }) {
  return (
    <div className="user-msg" dir={textDir(m.content)}>
      {m.content}
    </div>
  );
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function FileCard({ f, onDownload }: { f: OutFile; onDownload: (f: OutFile) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const ext = f.name.includes(".") ? f.name.split(".").pop()!.slice(0, 4).toUpperCase() : "FILE";
  return (
    <button
      className="file"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        await onDownload(f);
        setBusy(false);
      }}
    >
      <span className="file-ext">{ext}</span>
      <span className="source-body">
        <span className="source-title" dir="ltr">
          {f.name}
        </span>
        <span className="source-host">{busy ? "Downloading…" : `${formatSize(f.size)} · Download`}</span>
      </span>
      <span className="file-icon" aria-hidden>
        ↓
      </span>
    </button>
  );
}

function AnswerMsg({ m, onDownload }: { m: Msg; onDownload: (f: OutFile) => Promise<void> }) {
  const cited = (m.sources ?? []).map((s, i) => ({ ...s, n: i + 1 })).filter((s) => s.cited);
  const others = (m.sources ?? []).map((s, i) => ({ ...s, n: i + 1 })).filter((s) => !s.cited);
  const lastSearch = m.searches?.[m.searches.length - 1];

  return (
    <div className="answer">
      {m.searches && m.searches.length > 0 && (
        <div className="searches">
          {m.searches.map((q, i) => (
            <span key={i} className="search-chip">
              🔎 {q || "searching"}
            </span>
          ))}
        </div>
      )}

      {m.content ? (
        <div className="markdown">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              ...DIRECTED_BLOCKS,
              a: ({ href, children }) => {
                const text = String(Array.isArray(children) ? children.join("") : children ?? "");
                if (/^\d+$/.test(text)) {
                  return (
                    <a className="cite" href={href} target="_blank" rel="noreferrer noopener">
                      {text}
                    </a>
                  );
                }
                return (
                  <a href={href} target="_blank" rel="noreferrer noopener">
                    {children}
                  </a>
                );
              },
            }}
          >
            {m.content}
          </ReactMarkdown>
        </div>
      ) : m.pending ? (
        <div className="thinking">{lastSearch !== undefined ? "Reading results…" : "Thinking…"}</div>
      ) : null}

      {m.files && m.files.length > 0 && (
        <div className="files">
          {m.files.map((f) => (
            <FileCard key={f.id} f={f} onDownload={onDownload} />
          ))}
        </div>
      )}

      {m.error && <div className="error">{m.error}</div>}

      {cited.length > 0 && (
        <div className="sources">
          {cited.map((s) => (
            <SourceCard key={s.url} s={s} />
          ))}
        </div>
      )}
      {others.length > 0 && !m.pending && (
        <details className="more-sources">
          <summary>
            {cited.length ? `${others.length} more results` : `${others.length} search results`}
          </summary>
          <div className="sources">
            {others.map((s) => (
              <SourceCard key={s.url} s={s} />
            ))}
          </div>
        </details>
      )}
      {m.meta && <div className="meta">{m.meta}</div>}
    </div>
  );
}

function SourceCard({ s }: { s: Source & { n: number } }) {
  let host = s.url;
  try {
    host = new URL(s.url).hostname.replace(/^www\./, "");
  } catch {
    /* keep raw */
  }
  return (
    <a className="source" href={s.url} target="_blank" rel="noreferrer noopener">
      <span className="source-n">{s.n}</span>
      <span className="source-body">
        <span className="source-title">{s.title || host}</span>
        <span className="source-host">
          {host}
          {s.age ? ` · ${s.age}` : ""}
        </span>
      </span>
    </a>
  );
}

function formatPercent(n: number): string {
  if (n > 0 && n < 0.1) return "<0.1%";
  return `${n < 10 ? n.toFixed(1) : Math.round(n)}%`;
}

function LimitBar({ balance }: { balance: Balance }) {
  const left = balance.percent_left;
  const level = left <= 10 ? "low" : left <= 25 ? "mid" : "";
  const monthName = new Date(balance.month + "-01T00:00:00Z").toLocaleDateString(undefined, {
    month: "long",
    timeZone: "UTC",
  });
  const since = new Date(balance.since);
  const startedMidMonth = since.getUTCDate() > 1 || since.getUTCHours() > 0;
  const title =
    `Estimated from each answer's tokens and searches, against your ${balance.limit} ${balance.currency} monthly limit.` +
    (startedMidMonth ? ` Counted since ${since.toLocaleDateString()}.` : "") +
    " It doesn't see other use of the API key.";
  return (
    <div className={`limit ${level}`} title={title}>
      <div className="limit-label">
        <span>{monthName} limit</span>
        <span>{Math.round(left)}% left</span>
      </div>
      <div
        className="limit-track"
        role="progressbar"
        aria-label="Monthly limit left"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(left)}
      >
        <div className="limit-fill" style={{ width: `${left}%` }} />
      </div>
    </div>
  );
}

function Settings(props: {
  workerUrl: string;
  password: string;
  onSave: (url: string, pw: string) => void;
  onClose: () => void;
}) {
  const [url, setUrl] = useState(props.workerUrl);
  const [pw, setPw] = useState(props.password);
  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <form
        className="modal"
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          props.onSave(url.trim(), pw);
        }}
      >
        <h2>Settings</h2>
        <label>
          Server URL
          <input
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://<service>.up.railway.app"
            required
          />
        </label>
        <label>
          Password
          <input type="password" value={pw} onChange={(e) => setPw(e.target.value)} required />
        </label>
        <p className="hint">Both are kept only in this browser.</p>
        <div className="modal-actions">
          <button type="button" className="secondary" onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit">Save</button>
        </div>
      </form>
    </div>
  );
}
