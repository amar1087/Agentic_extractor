// tests/unit/llm-client.test.ts
// PURPOSE: chatJSON and llmHealth against the fake LLM: Ollama and OpenAI shapes,
// reasoning-model replies (<think> blocks, answer only in "thinking"), retries and errors.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../../src/config.js";
import { chatJSON, llmHealth } from "../../src/llm/client.js";
import { FakeLLM, openAIReply, startFakeLLM } from "../helpers/fake-llm.js";

let llm: FakeLLM;
const original = { ...config.llm };
const ask = (extra: Partial<Parameters<typeof chatJSON>[0]> = {}) =>
  chatJSON({ system: "sys", prompt: "extract this", schema: { type: "object" }, ...extra });

beforeAll(async () => {
  llm = await startFakeLLM();
});
afterAll(() => llm.close());
beforeEach(() => {
  llm.reset();
  Object.assign(config.llm, original, { baseUrl: llm.url, provider: "ollama", think: undefined, apiKey: undefined });
});

describe("chatJSON: parsing model replies", () => {
  it("returns clean JSON as-is", async () => {
    llm.reply({ a: 1, nested: { b: [1, 2] } });
    expect(await ask()).toEqual({ a: 1, nested: { b: [1, 2] } });
  });

  it("extracts JSON wrapped in prose", async () => {
    llm.reply('Sure! Here is the invoice: {"a": 1} Let me know if you need more.');
    expect(await ask()).toEqual({ a: 1 });
  });

  it("extracts JSON inside a ```json code fence", async () => {
    llm.reply('```json\n{"a": 2}\n```');
    expect(await ask()).toEqual({ a: 2 });
  });

  it("repairs literal newlines and tabs inside strings", async () => {
    llm.reply('{"address": "123 Main St\nSuite\t4"}');
    expect(await ask()).toEqual({ address: "123 Main St\nSuite\t4" });
  });

  describe("reasoning models (qwen3.x, deepseek-r1)", () => {
    it("skips a <think> block that contains draft JSON and returns the final answer", async () => {
      llm.reply('<think>Maybe {"total": 1}? No, recheck.</think>\n{"total": 2}');
      expect(await ask()).toEqual({ total: 2 });
    });

    it("prefers the last complete object when several are written", async () => {
      llm.reply('Draft: {"v": 1}\nCorrected: {"v": 2}');
      expect(await ask()).toEqual({ v: 2 });
    });

    it("handles braces inside strings while scanning", async () => {
      llm.reply('<think>{"note": "a } brace"}</think> {"note": "final { brace"}');
      expect(await ask()).toEqual({ note: "final { brace" });
    });

    it("reads the answer from the separate thinking channel when content is empty", async () => {
      llm.reply("", 'Reasoning... final answer: {"from": "thinking"}');
      expect(await ask()).toEqual({ from: "thinking" });
    });

    it("prefers content over thinking when both have JSON", async () => {
      llm.reply('{"from": "content"}', '{"from": "thinking"}');
      expect(await ask()).toEqual({ from: "content" });
    });

    it("falls back to thinking when content is prose only", async () => {
      llm.reply("I could not decide.", '{"from": "thinking"}');
      expect(await ask()).toEqual({ from: "thinking" });
    });
  });

  describe("errors", () => {
    it("reports malformed JSON without echoing the reply (it may contain invoice data)", async () => {
      llm.reply('{"vendor": "Secret Supplier Ltd", "total": }');
      const err = (await ask().catch((e) => e)) as Error;
      expect(err.message).toMatch(/malformed JSON \(model qwen2\.5:7b, \d+ chars\)/);
      expect(err.message).not.toContain("Secret Supplier");
    });

    it("reports an empty reply", async () => {
      llm.reply("");
      await expect(ask()).rejects.toThrow(/did not contain a JSON object .*empty reply/);
    });

    it("reports a text-only reply", async () => {
      llm.reply("I am unable to read this invoice.");
      await expect(ask()).rejects.toThrow(/did not contain a JSON object .*chars of text/);
    });

    it("surfaces HTTP errors from Ollama", async () => {
      llm.replyRaw({ status: 404, body: 'model "qwen2.5:7b" not found, try pulling it first' });
      await expect(ask()).rejects.toThrow(/Ollama 404: model "qwen2.5:7b" not found/);
    });

    it("rejects when the server is unreachable", async () => {
      config.llm.baseUrl = "http://127.0.0.1:9";
      await expect(ask()).rejects.toThrow();
    });
  });
});

describe("chatJSON: Ollama request", () => {
  it("sends the schema as `format`, non-streaming, low temperature", async () => {
    llm.reply({});
    await ask({ schema: { type: "object", properties: { x: { type: "string" } } } });
    const { path, body } = llm.requests[0];
    expect(path).toBe("/api/chat");
    expect(body).toMatchObject({
      model: "qwen2.5:7b",
      stream: false,
      format: { type: "object", properties: { x: { type: "string" } } },
      options: { temperature: 0.1 },
      messages: [{ role: "system", content: "sys" }, { role: "user", content: "extract this" }],
    });
    expect(body).not.toHaveProperty("think");
  });

  it("passes a custom temperature and model", async () => {
    llm.reply({});
    await ask({ temperature: 0.4, model: "llama3.1:8b" });
    expect(llm.requests[0].body).toMatchObject({ model: "llama3.1:8b", options: { temperature: 0.4 } });
  });

  it.each([false, true])("sends think=%s when LLM_THINK is set", async (think) => {
    config.llm.think = think;
    llm.reply({});
    await ask();
    expect(llm.requests[0].body.think).toBe(think);
  });

  it("uses the vision model and attaches images", async () => {
    llm.reply({});
    await ask({ images: ["aGVsbG8="] });
    const body = llm.requests[0].body;
    expect(body.model).toBe("qwen2.5vl:7b");
    expect(body.messages?.[1]?.images).toEqual(["aGVsbG8="]);
  });
});

describe("chatJSON: OpenAI-compatible provider (vLLM)", () => {
  beforeEach(() => {
    config.llm.provider = "openai";
  });

  it("calls /v1/chat/completions with a json_schema response_format", async () => {
    llm.replyRaw(openAIReply('{"ok": true}'));
    expect(await ask()).toEqual({ ok: true });
    const { path, body, headers } = llm.requests[0];
    expect(path).toBe("/v1/chat/completions");
    expect(body.response_format).toEqual({ type: "json_schema", json_schema: { name: "output", schema: { type: "object" } } });
    expect(headers.authorization).toBeUndefined();
  });

  it("sends the API key as a bearer token", async () => {
    config.llm.apiKey = "sk-test";
    llm.replyRaw(openAIReply("{}"));
    await ask();
    expect(llm.requests[0].headers.authorization).toBe("Bearer sk-test");
  });

  it("sends images as data-URL content parts", async () => {
    llm.replyRaw(openAIReply("{}"));
    await ask({ images: ["aGVsbG8="] });
    const content = llm.requests[0].body.messages?.[1]?.content;
    expect(content).toEqual([
      { type: "text", text: "extract this" },
      { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
    ]);
  });

  it("surfaces HTTP errors", async () => {
    llm.replyRaw({ status: 401, body: "unauthorized" });
    await expect(ask()).rejects.toThrow(/LLM 401: unauthorized/);
  });
});

describe("llmHealth", () => {
  it("lists Ollama models", async () => {
    expect(await llmHealth()).toEqual({ ok: true, models: ["qwen2.5:7b", "qwen2.5vl:7b"] });
  });

  it("lists OpenAI-compatible models", async () => {
    config.llm.provider = "openai";
    expect(await llmHealth()).toEqual({ ok: true, models: ["qwen2.5:7b", "qwen2.5vl:7b"] });
  });

  it("reports an unreachable server instead of throwing", async () => {
    config.llm.baseUrl = "http://127.0.0.1:9";
    const health = await llmHealth();
    expect(health.ok).toBe(false);
    expect(health.models).toEqual([]);
    expect(health.error).toBeTruthy();
  });
});

