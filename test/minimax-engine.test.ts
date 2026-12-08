import { describe, expect, it, vi } from "vitest";
import { createMiniMaxSocket, pcm16ToWav, speakableText, type RealtimeSocket } from "../minimax";

const SAMPLE_RATE = 24000;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

type Fake = {
  fetch: ReturnType<typeof vi.fn>;
  calls: string[];
};

function fakeApi(options: { asr?: string; chat?: unknown; ttsHex?: string } = {}): Fake {
  const calls: string[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/v1/speech_to_text")) return json({ text: options.asr ?? "run the tests" });
    if (url.includes("/v1/chat/completions")) {
      return json(
        options.chat ?? {
          choices: [{ message: { role: "assistant", content: "Sure, on it." } }],
        },
      );
    }
    if (url.includes("/v1/t2a_v2")) return json({ data: { audio: options.ttsHex ?? "0001".repeat(2400) } });
    throw new Error(`unexpected fetch: ${url}`);
  });
  return { fetch, calls };
}

function config(fetchImpl: ReturnType<typeof vi.fn>) {
  return {
    apiBase: "https://api.minimax.io",
    apiKey: "sk-test",
    llmModel: "MiniMax-M3.1-Flash",
    ttsModel: "speech-2.8-turbo",
    voiceId: "English_expressive_narrator",
    speed: 1,
    language: "auto",
    sampleRate: SAMPLE_RATE,
    speechThreshold: 0.012,
    silenceMs: 300,
    minUtteranceMs: 100,
    preRollMs: 100,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  };
}

/** A frame of PCM16 with the given amplitude (0 = silence). */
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

function open(events: Record<string, unknown>[]): { socket: RealtimeSocket; sent: Record<string, unknown>[] } {
  const socket = createMiniMaxSocket(config(fakeApi().fetch));
  const sent: Record<string, unknown>[] = [];
  socket.onmessage = (event) => sent.push(JSON.parse(event.data) as Record<string, unknown>);
  return { socket, sent };
}

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

describe("pcm16ToWav", () => {
  it("writes a 44 byte RIFF header with the right format", () => {
    const wav = pcm16ToWav(new Int16Array([1, 2, 3, 4]), SAMPLE_RATE);
    const view = new DataView(wav.buffer);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(SAMPLE_RATE);
    expect(view.getUint16(34, true)).toBe(16); // 16 bit
    expect(view.getUint32(40, true)).toBe(8); // 4 samples
    expect(wav.length).toBe(52);
  });
});

describe("speakableText", () => {
  it("drops code blocks, images and urls but keeps the words", () => {
    expect(speakableText("Here you go:\n```js\nconst a = 1;\n```\nDone.")).toBe("Here you go: Done.");
    expect(speakableText("![shot](http://x/y.png) ready")).toBe("ready");
    expect(speakableText("see https://example.com now")).toBe("see now");
  });
});

describe("minimax engine", () => {
  it("answers session.update with session.updated", async () => {
    const socket = createMiniMaxSocket(config(fakeApi().fetch));
    const sent: Record<string, unknown>[] = [];
    socket.onmessage = (event) => sent.push(JSON.parse(event.data) as Record<string, unknown>);
    await flush();
    socket.send(JSON.stringify({ type: "session.update", session: { instructions: "be brief", tools: [] } }));
    expect(sent[0]).toMatchObject({ type: "session.updated" });
  });

  it("detects speech, transcribes it and speaks the reply", async () => {
    const fake = fakeApi({ asr: "what is the status", chat: { choices: [{ message: { content: "All green." } }] } });
    const socket = createMiniMaxSocket(config(fake.fetch));
    const sent: Record<string, unknown>[] = [];
    socket.onmessage = (event) => sent.push(JSON.parse(event.data) as Record<string, unknown>);
    await flush();
    socket.send(JSON.stringify({ type: "session.update", session: { instructions: "be brief", tools: [] } }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(8000) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    await flush();

    const types = sent.map((event) => event.type);
    expect(types).toContain("input_audio_buffer.speech_started");
    expect(types).toContain("input_audio_buffer.committed");
    expect(types).toContain("conversation.item.input_audio_transcription.completed");
    expect(types).toContain("response.output_audio.delta");
    expect(types).toContain("response.done");
    const transcript = sent.find((event) => event.type === "conversation.item.input_audio_transcription.completed");
    expect(transcript).toMatchObject({ transcript: "what is the status" });
    expect(fake.calls.some((url) => url.includes("/v1/speech_to_text"))).toBe(true);
    expect(fake.calls.some((url) => url.includes("/v1/t2a_v2"))).toBe(true);
  });

  it("sends the recorded audio to MiniMax ASR as a wav file", async () => {
    const fake = fakeApi();
    const socket = createMiniMaxSocket(config(fake.fetch));
    socket.onmessage = () => undefined;
    await flush();
    socket.send(JSON.stringify({ type: "session.update", session: { instructions: "", tools: [] } }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(9000) }));
    for (let i = 0; i < 10; i++) socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    await flush();
    const call = fake.fetch.mock.calls.find(([url]) => String(url).includes("/v1/speech_to_text"));
    const body = call?.[1]?.body as FormData;
    const file = body.get("file") as Blob;
    const bytes = new Uint8Array(await file.arrayBuffer());
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe("RIFF");
    expect(bytes.length).toBeGreaterThan(44);
  });

  it("reports a tool call instead of speaking when the model asks for one", async () => {
    const fake = fakeApi({
      chat: {
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ id: "call_1", type: "function", function: { name: "send_to_agent", arguments: '{"utterances":1}' } }],
            },
          },
        ],
      },
    });
    const socket = createMiniMaxSocket(config(fake.fetch));
    const sent: Record<string, unknown>[] = [];
    socket.onmessage = (event) => sent.push(JSON.parse(event.data) as Record<string, unknown>);
    await flush();
    socket.send(JSON.stringify({ type: "session.update", session: { instructions: "", tools: [] } }));
    socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(9000) }));
    for (let i = 0; i < 10; i++) socket.send(JSON.stringify({ type: "input_audio_buffer.append", audio: frame(0) }));
    await flush();
    const call = sent.find((event) => event.type === "response.function_call_arguments.done");
    expect(call).toMatchObject({ call_id: "call_1", name: "send_to_agent", arguments: '{"utterances":1}' });
    expect(sent.some((event) => event.type === "response.output_audio.delta")).toBe(false);
  });
});
