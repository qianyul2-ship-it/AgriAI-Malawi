// POST /api/advise
// The advisor in public/prototype.html sends the chat here. The first message holds the
// advisor rules, the farmer's estimate and the knowledge base (built in the browser);
// the rest is the conversation. This route keeps the API key on the server and forwards
// the request to APIMart (OpenAI-compatible Chat Completions), which runs Claude.
//
// Environment variables (set them in Vercel > Project > Settings > Environment Variables):
//   APIMART_API_KEY   required. Never put it in the browser code or in git.
//   APIMART_MODEL     optional, default claude-haiku-5-5
//   APIMART_BASE_URL  optional, default https://api.apimart.ai/v1

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Vercel stops a function after ~10 s unless told otherwise; the AI can take longer.
export const maxDuration = 60;

type Msg = { role: "user" | "assistant"; content: string };

const BASE = process.env.APIMART_BASE_URL || "https://api.apimart.ai/v1";
const MODEL = process.env.APIMART_MODEL || "claude-haiku-5-5";

const MAX_MESSAGES = 14;
const MAX_FIRST = 24000; // rules + estimate + knowledge base
const MAX_OTHER = 4000; // each chat turn
const MAX_TOKENS = 600;
const TIMEOUT_MS = 50000;

// Fixed by the server, so the browser cannot turn the advisor into a general chatbot.
const GUARD =
  "You are AgriAI, a maize farming advisor for smallholder farmers. " +
  "Only help with farming, food safety of crops, and the farmer's estimate. " +
  "Politely decline anything else. Follow the advisor rules in the first user message.";

// Best effort limit per instance: 10 questions per minute per visitor.
const hits = new Map<string, number[]>();
function limited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > 10;
}

// APIMart may answer as one JSON object, or as a stream ("data: {...}" lines) even when we
// ask for no streaming. Accept both and join the pieces of a streamed answer.
function parseAnswer(raw: string): { text: string; finish?: string } {
  const body = raw.trim();
  if (body.startsWith("{")) {
    try {
      const data = JSON.parse(body);
      const choice = data?.choices?.[0];
      return { text: contentText(choice?.message?.content), finish: choice?.finish_reason };
    } catch {
      /* fall through to the stream format */
    }
  }
  let text = "";
  let finish: string | undefined;
  for (const line of body.split("\n")) {
    const l = line.trim();
    if (!l.startsWith("data:")) continue;
    const payload = l.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload);
      const choice = chunk?.choices?.[0];
      text += contentText(choice?.delta?.content ?? choice?.message?.content);
      if (choice?.finish_reason) finish = choice.finish_reason;
    } catch {
      /* skip a broken line */
    }
  }
  if (!text) console.error("Could not read the AI answer:", body.slice(0, 300));
  return { text, finish };
}

// content is usually a string, but some providers send a list of text parts.
function contentText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("");
  return "";
}

function fail(status: number, code: string, error: string) {
  return Response.json({ code, error }, { status });
}

export async function POST(req: Request) {
  const key = process.env.APIMART_API_KEY;
  if (!key) return fail(503, "not_configured", "The advisor API key is not set on the server.");

  const ip = (req.headers.get("x-forwarded-for") || "local").split(",")[0].trim();
  if (limited(ip)) return fail(429, "rate_limited", "Too many questions. Please wait a minute.");

  let body: { messages?: unknown };
  try {
    body = await req.json();
  } catch {
    return fail(400, "bad_request", "Body must be JSON.");
  }

  const raw = Array.isArray(body.messages) ? body.messages : [];
  const msgs: Msg[] = raw
    .filter(
      (m): m is Msg =>
        !!m &&
        typeof m === "object" &&
        ((m as Msg).role === "user" || (m as Msg).role === "assistant") &&
        typeof (m as Msg).content === "string",
    )
    .slice(0, MAX_MESSAGES);

  if (msgs.length < 2 || msgs[0].role !== "user" || msgs[msgs.length - 1].role !== "user") {
    return fail(400, "bad_request", "Expected the advisor rules first and a question last.");
  }
  const [rules, ...chat] = msgs;
  if (rules.content.length > MAX_FIRST || chat.some((m) => m.content.length > MAX_OTHER)) {
    return fail(413, "too_long", "Message too long.");
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        temperature: 0.3,
        stream: false,
        messages: [
          { role: "system", content: `${GUARD}\n\n${rules.content}` },
          ...chat,
        ],
      }),
    });
    if (!r.ok) {
      const detail = (await r.text()).slice(0, 300);
      console.error("APIMart error", r.status, detail);
      return fail(r.status === 429 ? 429 : 502, r.status === 429 ? "rate_limited" : "upstream_error", "The AI service did not answer.");
    }
    const { text, finish } = parseAnswer(await r.text());
    if (!text.trim()) return fail(502, "empty", "The AI service returned an empty answer.");
    return Response.json({ text, truncated: finish === "length", model: MODEL });
  } catch (e) {
    const aborted = e instanceof Error && e.name === "AbortError";
    console.error("AI call failed:", e);
    return fail(504, aborted ? "timeout" : "network", "Could not reach the AI service.");
  } finally {
    clearTimeout(timer);
  }
}
