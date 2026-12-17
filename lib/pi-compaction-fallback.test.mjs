import assert from "node:assert/strict";
import test from "node:test";
import { AgentSession } from "@earendil-works/pi-coding-agent";
import { streamSimple } from "@earendil-works/pi-ai/compat";

const FALLBACK = { id: "deepseek-v4-flash", provider: "glm-gateway", api: "openai-completions", maxTokens: 65536 };

function makeSession({ runtime, session } = {}) {
  const instance = Object.create(AgentSession.prototype);
  instance._modelRuntime = {
    getModel: () => undefined,
    getAuth: async () => ({ auth: { apiKey: "k", baseUrl: "https://example.invalid/v1" } }),
    ...runtime,
  };
  instance.agent = {
    streamFunction: streamSimple,
    state: { model: { id: "gpt-6.2-astra", provider: "glm-gateway", api: "openai-responses" }, thinkingLevel: "high" },
  };
  instance._probeSummarizationFallback = async () => true;
  Object.assign(instance, session ?? {});
  return instance;
}

test("uses the fallback model when the probe succeeds", async () => {
  const s = makeSession({ runtime: { getModel: (p, m) => (p === "glm-gateway" && m === "deepseek-v4-flash" ? FALLBACK : undefined) } });
  const result = await s._trySummarizationFallbackModel();
  assert.equal(result.model.id, "deepseek-v4-flash");
  assert.equal(result.apiKey, "k");
  assert.equal(result.model.baseUrl, "https://example.invalid/v1");
});

test("skips the fallback when the model is not configured", async () => {
  const s = makeSession();
  assert.equal(await s._trySummarizationFallbackModel(), null);
});

test("skips the fallback when it is the session's own model", async () => {
  const s = makeSession({ runtime: { getModel: () => ({ id: "gpt-6.2-astra", provider: "glm-gateway", api: "openai-responses" }) } });
  assert.equal(await s._trySummarizationFallbackModel(), null);
});

test("skips the fallback when auth is missing", async () => {
  const s = makeSession({ runtime: { getModel: () => FALLBACK, getAuth: async () => ({ auth: {} }) } });
  assert.equal(await s._trySummarizationFallbackModel(), null);
});

test("skips the fallback when the probe fails", async () => {
  const s = makeSession({
    runtime: { getModel: () => FALLBACK },
    session: { _probeSummarizationFallback: async () => false },
  });
  assert.equal(await s._trySummarizationFallbackModel(), null);
});

test("_getSummarizationRequestAuth prefers the fallback over the session model", async () => {
  const s = makeSession({ runtime: { getModel: () => FALLBACK } });
  s._getRequiredRequestAuth = () => {
    throw new Error("must not resolve the session model when the fallback works");
  };
  const result = await s._getSummarizationRequestAuth(s.model);
  assert.equal(result.model.id, "deepseek-v4-flash");
});
