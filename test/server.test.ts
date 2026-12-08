import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import type { ServerToBrowser } from "../server";

const THREAD = "thr_test123";
const JSON_HEADERS = { "content-type": "application/json" };

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** A frame of PCM16 at the given amplitude (0 = silence). */
function frame(amplitude: number, samples = 1024): string {
  const pcm = new Int16Array(samples);
  if (amplitude) pcm.fill(amplitude);
  const bytes = new Uint8Array(pcm.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < pcm.length; i++) view.setInt16(i * 2, pcm[i], true);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/v1/speech_to_text")) return json({ text: "please run the tests" });
    if (url.includes("/v1/chat/completions")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { tools?: unknown };
      // With tools offered the model asks the agent to act; without them it
      // just answers, which is what the follow-up turn looks like.
      if (body.tools) {
        return json({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  { id: "call_1", type: "function", function: { name: "send_to_agent", arguments: '{"utterances":1}' } },
                ],
              },
            },
          ],
        });
      }
      return json({ choices: [{ message: { role: "assistant", content: "The tests are green." } }] });
    }
    if (url.includes("/v1/t2a_v2")) return json({ data: { audio: "0001".repeat(2400) } });
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

type Harness = ReturnType<typeof createFakePluginHost>;

async function startSession(
  options: { settings?: Record<string, unknown>; catalogKey?: string } = {},
): Promise<{
  harness: Harness["harness"];
  bb: Harness["bb"];
  sessionId: string;
  poll: (cursor?: number) => Promise<{ events: ServerToBrowser[]; cursor: number; ended: boolean }>;
  audio: (chunk: string) => Promise<void>;
}> {
  const { bb, harness } = createFakePluginHost({
    pluginId: "voice-mode-minimax",
    settings: (options.catalogKey ? {} : { minimaxApiKey: "sk-test", ...options.settings }) as never,
    sdk: {
      threads: {
        get: async () => ({ status: "idle", title: "Fix the build" }),
        output: async () => ({ output: "Build is green." }),
        send: async () => ({}),
        stop: async () => ({}),
        interactions: { list: async () => [] },
      },
      subscribe: () => () => {},
      plugins: {
        callRpc: async ({ pluginId, method }: { pluginId: string; method: string }) => {
          if (pluginId === "env-catalog" && method === "env_get_value") {
            return { value: options.catalogKey ?? "sk-catalog" };
          }
          throw new Error(`unexpected rpc ${pluginId}.${method}`);
        },
      },
    } as never,
  });
  plugin(bb);
  const started = await harness.fetchHttp("POST", "/session/start", {
    body: JSON.stringify({ threadId: THREAD }),
    headers: JSON_HEADERS,
  });
  const { sessionId } = (await started.json()) as { sessionId: string };
  const poll = async (cursor = 0) => {
    const response = await harness.fetchHttp("POST", "/session/poll", {
      body: JSON.stringify({ sessionId, cursor }),
      headers: JSON_HEADERS,
    });
    return (await response.json()) as { events: ServerToBrowser[]; cursor: number; ended: boolean };
  };
  const audio = async (chunk: string) => {
    await harness.fetchHttp("POST", "/session/audio", {
      body: JSON.stringify({ sessionId, chunk }),
      headers: JSON_HEADERS,
    });
  };
  return { harness, bb, sessionId, poll, audio };
}

/** Polls until the predicate matches, collecting every event seen. */
async function pollUntil(
  poll: (cursor?: number) => Promise<{ events: ServerToBrowser[]; cursor: number; ended: boolean }>,
  predicate: (events: ServerToBrowser[]) => boolean,
  timeoutMs = 8000,
): Promise<ServerToBrowser[]> {
  const deadline = Date.now() + timeoutMs;
  let cursor = 0;
  const all: ServerToBrowser[] = [];
  while (Date.now() < deadline) {
    const { events, cursor: next } = await poll(cursor);
    all.push(...events);
    cursor = next;
    if (predicate(all)) return all;
  }
  return all;
}

/** Posts speech followed by enough silence to end the utterance. */
async function speak(audio: (chunk: string) => Promise<void>) {
  await audio(frame(9000));
  for (let i = 0; i < 25; i++) await audio(frame(0));
}

describe("voice mode on minimax over http", () => {
  it("opens a session and reports ready", async () => {
    const { poll } = await startSession();
    const { events } = await poll();
    expect(events).toContainEqual({ type: "READY", inputHz: 24000, outputHz: 24000 });
    expect(events.filter((event) => event.type === "ERROR")).toEqual([]);
  });

  it("reads the key from Env Catalog when the plugin has none", async () => {
    const { harness, poll } = await startSession({ catalogKey: "sk-catalog" });
    const { events } = await poll();
    expect(events).toContainEqual({ type: "READY", inputHz: 24000, outputHz: 24000 });
    expect(harness.sdk.callsTo("plugins.callRpc")[0]?.[0]).toMatchObject({
      pluginId: "env-catalog",
      method: "env_get_value",
      input: { name: "MINIMAX_API_KEY" },
    });
  });

  it("forwards what the user said, verbatim, to the thread agent", async () => {
    const { harness, poll, audio } = await startSession();
    await speak(audio);
    const events = await pollUntil(poll, (all) => all.some((event) => event.type === "TOOL"));
    expect(events.map((event) => event.type)).toContain("TOOL");
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      threadId: THREAD,
      input: [{ type: "text", text: "please run the tests" }],
    });
  });

  it("marks spoken messages with [Voice Mode] only when the setting is on", async () => {
    const { harness, poll, audio } = await startSession({ settings: { prefixMessages: true } });
    await speak(audio);
    await pollUntil(poll, (all) => all.some((event) => event.type === "TOOL"));
    expect(harness.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      input: [{ type: "text", text: "[Voice Mode] please run the tests" }],
    });
  });

  it("speaks the follow-up reply as pcm", async () => {
    const { poll, audio } = await startSession();
    await speak(audio);
    const events = await pollUntil(poll, (all) => all.some((event) => event.type === "AUDIO"));
    const audioEvents = events.filter((event) => event.type === "AUDIO");
    expect(audioEvents.length).toBeGreaterThan(0);
    const bytes = Buffer.from(String((audioEvents[0] as { base64Data: string }).base64Data), "base64");
    expect(bytes.length % 2).toBe(0);
    expect(bytes.length).toBeGreaterThan(100);
  });

  it("only talks to MiniMax", async () => {
    await startSession();
    const urls = fetchMock.mock.calls.map(([url]) => String(url));
    expect(urls.every((url) => url.startsWith("https://api.minimax.io"))).toBe(true);
  });

  it("refuses an origin that is not allowed", async () => {
    const { bb, harness } = createFakePluginHost({
      pluginId: "voice-mode-minimax",
      settings: { minimaxApiKey: "sk-test", allowedOrigins: "https://allowed.example" } as never,
      sdk: {
        threads: {
          get: async () => ({ status: "idle", title: "Fix the build" }),
          output: async () => ({ output: "Build is green." }),
          send: async () => ({}),
          stop: async () => ({}),
          interactions: { list: async () => [] },
        },
        subscribe: () => () => {},
      } as never,
    });
    plugin(bb);
    const denied = await harness.fetchHttp("POST", "/session/start", {
      body: JSON.stringify({ threadId: THREAD }),
      headers: { ...JSON_HEADERS, origin: "https://evil.example" },
    });
    expect(denied.status).toBe(403);
    const allowed = await harness.fetchHttp("POST", "/session/start", {
      body: JSON.stringify({ threadId: THREAD }),
      headers: { ...JSON_HEADERS, origin: "https://allowed.example" },
    });
    expect(allowed.status).toBe(200);
  });
});
