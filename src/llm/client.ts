// src/llm/client.ts
// PURPOSE: Thin client for local inference. Every agent that talks to a model
// goes through chatJSON(), which asks for output constrained to a JSON schema.
//
// Works against Ollama (native API, `format: <schema>`) or any OpenAI-compatible
// server such as vLLM (`response_format: json_schema`) — see NFR-02.

import { config } from "../config.js";

export interface ChatJSONRequest {
  system: string;
  prompt: string;
  schema: Record<string, unknown>;
  images?: string[]; // base64, no data: prefix
  model?: string;
  temperature?: number;
}

export async function chatJSON(req: ChatJSONRequest): Promise<unknown> {
  const model = req.model ?? (req.images?.length ? config.llm.visionModel : config.llm.model);
  const replies = config.llm.provider === "openai" ? [await callOpenAI(req, model)] : await callOllama(req, model);

  // Constrained decoding should give clean JSON, but small models occasionally
  // wrap it in prose or fences, and reasoning models (qwen3.x, deepseek-r1) may
  // prepend <think>…</think> or put the answer in a separate thinking channel.
  // Try each reply in order and return the first object that parses.
  let sawBraces = false;
  for (const text of replies) {
    for (const candidate of jsonCandidates(text)) {
      sawBraces = true;
      const parsed = tryParse(candidate);
      if (parsed !== undefined) return parsed;
    }
  }
  // Don't echo the reply itself: it can contain invoice data and ends up in logs.
  const chars = replies.reduce((n, r) => n + r.length, 0);
  if (sawBraces) throw new Error(`Model returned malformed JSON (model ${model}, ${chars} chars)`);
  throw new Error(`Model response did not contain a JSON object (model ${model}, ${chars === 0 ? "empty reply" : `${chars} chars of text`})`);
}

function tryParse(text: string): unknown {
  try { return JSON.parse(text); } catch { /* try repairing below */ }
  try { return JSON.parse(escapeControlCharsInStrings(text)); } catch { return undefined; }
}

// Possible JSON objects in a reply, most likely first: the outermost {...} span
// (the old behaviour), then each balanced top-level object from last to first,
// so a final answer wins over drafts or examples written before it.
function jsonCandidates(text: string): string[] {
  const out: string[] = [];
  const outer = text.match(/\{[\s\S]*\}/);
  if (outer) out.push(outer[0]);
  const objects = balancedObjects(text);
  for (let i = objects.length - 1; i >= 0; i--) if (objects[i] !== outer?.[0]) out.push(objects[i]);
  return out;
}

function balancedObjects(text: string): string[] {
  const found: string[] = [];
  let depth = 0, start = -1, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && depth > 0) inString = true;
    else if (ch === "{") { if (depth === 0) start = i; depth++; }
    else if (ch === "}" && depth > 0) { depth--; if (depth === 0) found.push(text.slice(start, i + 1)); }
  }
  return found;
}

// Models sometimes put literal newlines/tabs inside JSON strings (invalid JSON).
// Escape control characters only while inside a string literal.
function escapeControlCharsInStrings(json: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of json) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (ch === "\n") { out += "\\n"; continue; }
      else if (ch === "\r") { out += "\\r"; continue; }
      else if (ch === "\t") { out += "\\t"; continue; }
    } else if (ch === '"') {
      inString = true;
    }
    out += ch;
  }
  return out;
}

async function callOllama(req: ChatJSONRequest, model: string): Promise<string[]> {
  const res = await fetch(`${config.llm.baseUrl}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      format: req.schema,
      // Reasoning models: LLM_THINK=false turns thinking off (faster, and the reply is
      // only the JSON). Left unset, the model's default is used.
      ...(config.llm.think !== undefined ? { think: config.llm.think } : {}),
      options: { temperature: req.temperature ?? 0.1, top_p: 0.9 },
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: req.prompt, ...(req.images?.length ? { images: req.images } : {}) },
      ],
    }),
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  // Reasoning models may leave content empty and put the answer in `thinking`.
  const replies: string[] = [data.message?.content ?? ""];
  if (typeof data.message?.thinking === "string" && data.message.thinking) replies.push(data.message.thinking);
  return replies;
}

async function callOpenAI(req: ChatJSONRequest, model: string): Promise<string> {
  const userContent = req.images?.length
    ? [
        { type: "text", text: req.prompt },
        ...req.images.map((b64) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } })),
      ]
    : req.prompt;

  const res = await fetch(`${config.llm.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(config.llm.apiKey ? { Authorization: `Bearer ${config.llm.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model,
      temperature: req.temperature ?? 0.1,
      response_format: { type: "json_schema", json_schema: { name: "output", schema: req.schema } },
      messages: [
        { role: "system", content: req.system },
        { role: "user", content: userContent },
      ],
    }),
  });
  if (!res.ok) throw new Error(`LLM ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

export async function llmHealth(): Promise<{ ok: boolean; models: string[]; error?: string }> {
  try {
    const url = config.llm.provider === "openai" ? `${config.llm.baseUrl}/v1/models` : `${config.llm.baseUrl}/api/tags`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    const data = await res.json();
    const models: string[] = config.llm.provider === "openai"
      ? (data.data ?? []).map((m: any) => m.id)
      : (data.models ?? []).map((m: any) => m.name);
    return { ok: res.ok, models };
  } catch (err: any) {
    return { ok: false, models: [], error: err.message };
  }
}
