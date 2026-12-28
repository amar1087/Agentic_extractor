// tests/helpers/fake-llm.ts
// PURPOSE: A scripted stand-in for Ollama (and OpenAI-compatible servers) so tests
// never need a real model. Queue replies with reply()/replyRaw(), or set a default
// responder; every request body is recorded for assertions on prompts and options.

import http from "http";
import type { AddressInfo } from "net";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: RecordedBody;
}

/** The JSON body of a recorded request: chat fields when it's an LLM call, anything for webhooks. */
export interface RecordedBody {
  model?: string;
  messages?: { role: string; content: unknown; images?: string[] }[]; // content is parts[] for OpenAI vision
  options?: { temperature?: number; num_ctx?: number; [key: string]: unknown };
  format?: unknown;
  think?: unknown;
  [key: string]: unknown;
}

export interface FakeResponse {
  status?: number;
  body: unknown; // object → JSON, string → sent as-is
}

type Responder = (req: RecordedRequest) => FakeResponse | Promise<FakeResponse>;

/** Ollama /api/chat reply. `thinking` mimics reasoning models' separate channel. */
export function ollamaReply(content: string, thinking?: string): FakeResponse {
  return { body: { model: "fake", done: true, message: { role: "assistant", content, ...(thinking !== undefined ? { thinking } : {}) } } };
}

/** OpenAI-compatible /v1/chat/completions reply. */
export function openAIReply(content: string): FakeResponse {
  return { body: { choices: [{ message: { role: "assistant", content } }] } };
}

export async function startFakeLLM(opts: { models?: string[] } = {}) {
  const requests: RecordedRequest[] = [];
  const queue: Responder[] = [];
  let fallback: Responder | null = null;
  const models = opts.models ?? ["qwen2.5:7b", "qwen2.5vl:7b"];

  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const recorded: RecordedRequest = {
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
      body: raw ? JSON.parse(raw) : undefined,
    };

    if (recorded.path === "/api/tags") return send(res, { body: { models: models.map((name) => ({ name })) } });
    if (recorded.path === "/v1/models") return send(res, { body: { data: models.map((id) => ({ id })) } });

    requests.push(recorded);
    const responder = queue.shift() ?? fallback;
    if (!responder) return send(res, { status: 500, body: "fake LLM: no scripted reply" });
    send(res, await responder(recorded));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    /** Queue an Ollama reply whose content is `json` (object → JSON text). */
    reply(json: unknown, thinking?: string) {
      queue.push(() => ollamaReply(typeof json === "string" ? json : JSON.stringify(json), thinking));
    },
    /** Queue any raw response (status codes, OpenAI shape, ...). */
    replyRaw(response: FakeResponse | Responder) {
      queue.push(typeof response === "function" ? response : () => response);
    },
    /** Answer every request that has no queued reply. */
    setDefault(responder: Responder | null) {
      fallback = responder;
    },
    reset() {
      requests.length = 0;
      queue.length = 0;
      fallback = null;
    },
    /** Prompt text of the n-th chat request (user message). */
    prompt(n: number) {
      return requests[n]?.body.messages?.find((m) => m.role === "user")?.content as string;
    },
    close() {
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export type FakeLLM = Awaited<ReturnType<typeof startFakeLLM>>;

function send(res: http.ServerResponse, r: FakeResponse) {
  const isString = typeof r.body === "string";
  res.writeHead(r.status ?? 200, { "Content-Type": isString ? "text/plain" : "application/json" });
  res.end(isString ? r.body : JSON.stringify(r.body));
}
