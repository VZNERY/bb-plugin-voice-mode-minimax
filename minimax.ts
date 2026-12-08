// MiniMax engine for Voice Mode.
//
// Voice Mode's backend talks to an OpenAI-Realtime WebSocket: the browser
// streams mic PCM to it, and it streams assistant audio back while the
// realtime model decides when to call the plugin's tools. MiniMax has no
// OpenAI-Realtime-compatible endpoint, but it has everything the flow needs:
//
//   - speech-to-text  POST /v1/speech_to_text   (asr-1.0)
//   - text-to-speech  POST /v1/t2a_v2           (speech-2.8-*, PCM 24 kHz)
//   - chat + tools    POST /v1/chat/completions (OpenAI-compatible)
//
// This module presents those three behind the small slice of the
// OpenAI-Realtime protocol Voice Mode actually uses, so the rest of the plugin
// (tool plumbing, agent hand-off, playback, barge-in) stays untouched:
//
//   client -> engine   session.update, input_audio_buffer.append,
//                      conversation.item.create, response.create
//   engine -> client   session.updated, input_audio_buffer.speech_started,
//                      input_audio_buffer.committed,
//                      conversation.item.input_audio_transcription.completed,
//                      response.created, response.function_call_arguments.done,
//                      response.output_audio.delta,
//                      response.output_audio_transcript.done, response.done
//
// End-of-speech detection is done here (energy based), because MiniMax ASR
// transcribes complete files rather than a live stream.

/** The socket surface Voice Mode's backend expects from an upstream. */
export interface RealtimeSocket {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: string }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code: number; reason: string }) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface MiniMaxConfig {
  apiBase: string;
  apiKey: string;
  /** Chat model that drives the voice conversation and calls the tools. */
  llmModel: string;
  /** Speech model used for the assistant's voice. */
  ttsModel: string;
  /** MiniMax system voice id. */
  voiceId: string;
  speed: number;
  /** "auto" | "English" | "Arabic" */
  language: string;
  /** Mic and playback sample rate. MiniMax PCM output must match playback. */
  sampleRate: number;
  /** RMS above this counts as speech. */
  speechThreshold: number;
  /** Silence after speech that ends the utterance. */
  silenceMs: number;
  /** Utterances shorter than this are ignored (clicks, coughs). */
  minUtteranceMs: number;
  /** Audio kept before speech starts, so the first syllable is not clipped. */
  preRollMs: number;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
}

/** A tool as the realtime protocol describes it (flat) or as chat does (nested). */
type ToolSchema = {
  type?: string;
  name?: string;
  description?: string;
  parameters?: unknown;
  function?: { name?: string; description?: string; parameters?: unknown };
};

type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
};

const OPEN = 1;
const CLOSED = 3;

/** PCM16 mono helpers. */
function rmsOf(samples: Int16Array): number {
  if (samples.length === 0) return 0;
  let energy = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] / 0x8000;
    energy += s * s;
  }
  return Math.sqrt(energy / samples.length);
}

/** Wraps PCM16 mono samples in a WAV container (what MiniMax ASR accepts). */
export function pcm16ToWav(samples: Int16Array, sampleRate: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i], true);
  return bytes;
}

function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const usable = bytes.length - (bytes.length % 2);
  const view = new DataView(bytes.buffer, 0, usable);
  const out = new Int16Array(usable / 2);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

function int16ToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function concatInt16(chunks: Int16Array[]): Int16Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Int16Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function languageBoost(language: string): string {
  if (language === "en") return "English";
  if (language === "ar") return "Arabic";
  return "auto";
}

/** Strips markdown noise the voice should not read out loud. */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[*_#>]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Creates an OpenAI-Realtime-shaped socket backed by MiniMax.
 * The socket opens on the next tick so the caller can attach its handlers.
 */
export function createMiniMaxSocket(config: MiniMaxConfig): RealtimeSocket {
  const fetchImpl = config.fetchImpl ?? fetch;
  const log = config.log ?? (() => undefined);
  const sampleRate = config.sampleRate;
  // A setting that never arrived (or arrived broken) must not silently turn
  // into NaN: that would never end an utterance and grow the buffer forever.
  const speechThreshold = Number.isFinite(config.speechThreshold) ? config.speechThreshold : 0.012;
  const silenceMs = Number.isFinite(config.silenceMs) ? config.silenceMs : 700;
  /** Hard cap on one utterance, so a stuck mic cannot grow without bound. */
  const maxUtteranceSamples = sampleRate * 30;

  let readyState = 0;
  let closed = false;

  // Session state, filled from session.update.
  let instructions = "";
  let tools: ToolSchema[] = [];
  const history: ChatMessage[] = [];

  // Microphone state.
  const preRoll: Int16Array[] = [];
  let preRollSamples = 0;
  const utterance: Int16Array[] = [];
  let utteranceSamples = 0;
  let inSpeech = false;
  let silentMs = 0;

  // Generation state.
  let responseCounter = 0;
  let assistantCounter = 0;
  let pending: AbortController | null = null;
  /** Set when a response.create asks for a reply without tools. */
  let allowTools = true;

  const socket: RealtimeSocket = {
    get readyState() {
      return readyState;
    },
    onopen: null,
    onmessage: null,
    onerror: null,
    onclose: null,
    send(data: string) {
      if (closed) return;
      let event: { type?: string; [key: string]: unknown };
      try {
        event = JSON.parse(data) as { type?: string };
      } catch {
        return;
      }
      handleClientEvent(event);
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      readyState = CLOSED;
      pending?.abort();
      socket.onclose?.({ code, reason });
    },
  };

  function emit(event: Record<string, unknown>) {
    if (closed) return;
    socket.onmessage?.({ data: JSON.stringify(event) });
  }

  function fail(message: string, fatal = true) {
    log(`minimax: ${message}`);
    emit({ type: "error", error: { message, code: "minimax_error", fatal } });
  }

  async function api(path: string, init: RequestInit & { timeoutMs?: number }): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${config.apiKey}`);
    return fetchImpl(`${config.apiBase.replace(/\/$/, "")}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(init.timeoutMs ?? 120_000),
    });
  }

  async function transcribe(samples: Int16Array): Promise<string> {
    const wav = pcm16ToWav(samples, sampleRate);
    const form = new FormData();
    form.set("model", "asr-1.0");
    form.set("response_format", "json");
    form.set("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
    const response = await api("/v1/speech_to_text", { method: "POST", body: form, timeoutMs: 60_000 });
    const raw = await response.text();
    if (!response.ok) throw new Error(`MiniMax transcription failed (${response.status}): ${raw.slice(0, 300)}`);
    const parsed = JSON.parse(raw) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text.trim() : "";
  }

  async function synthesize(text: string, signal: AbortSignal): Promise<Int16Array> {
    const response = await api("/v1/t2a_v2", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: config.ttsModel,
        text,
        stream: false,
        language_boost: languageBoost(config.language),
        output_format: "hex",
        voice_setting: { voice_id: config.voiceId, speed: config.speed, vol: 1, pitch: 0 },
        audio_setting: { sample_rate: sampleRate, bitrate: 128000, format: "pcm", channel: 1 },
      }),
      timeoutMs: 90_000,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`MiniMax speech failed (${response.status}): ${raw.slice(0, 300)}`);
    const parsed = JSON.parse(raw) as {
      data?: { audio?: string } | null;
      base_resp?: { status_code?: number; status_msg?: string };
    };
    if (parsed.base_resp?.status_code && parsed.base_resp.status_code !== 0) {
      throw new Error(`MiniMax speech failed: ${parsed.base_resp.status_msg ?? "unknown error"}`);
    }
    const hex = parsed.data?.audio;
    if (!hex) throw new Error("MiniMax returned no audio.");
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    const out = new Int16Array(Math.floor(bytes.length / 2));
    const view = new DataView(bytes.buffer);
    for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true);
    return out;
  }

  /**
   * The realtime protocol describes a tool as {type,name,description,parameters};
   * the chat API wants {type,function:{name,description,parameters}}. Accept
   * either shape and send the chat one.
   */
  function chatTools(): Record<string, unknown>[] {
    return tools.map((tool) => {
      const fn = (tool.function ?? {}) as { name?: string; description?: string; parameters?: unknown };
      return {
        type: "function",
        function: {
          name: fn.name ?? tool.name,
          description: fn.description ?? tool.description,
          parameters: fn.parameters ?? tool.parameters ?? { type: "object", properties: {} },
        },
      };
    });
  }

  async function complete(useTools: boolean, signal: AbortSignal): Promise<ChatMessage> {
    const body: Record<string, unknown> = {
      model: config.llmModel,
      messages: history,
      temperature: 0.7,
      max_tokens: 1024,
      stream: false,
    };
    if (useTools && tools.length) {
      body.tools = chatTools();
      body.tool_choice = "auto";
    }
    const response = await api("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      timeoutMs: 120_000,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(`MiniMax chat failed (${response.status}): ${raw.slice(0, 300)}`);
    const parsed = JSON.parse(raw) as {
      choices?: { message?: { content?: unknown; tool_calls?: unknown } }[];
      base_resp?: { status_code?: number; status_msg?: string };
    };
    if (parsed.base_resp?.status_code && parsed.base_resp.status_code !== 0) {
      throw new Error(`MiniMax chat failed: ${parsed.base_resp.status_msg ?? "unknown error"}`);
    }
    const message = parsed.choices?.[0]?.message;
    const content = typeof message?.content === "string" ? message.content : "";
    // A model that answers with tool calls even when none were offered must
    // not be able to chain calls: the follow-up turn may only report back.
    const toolCalls =
      useTools && Array.isArray(message?.tool_calls) ? (message.tool_calls as ChatMessage["tool_calls"]) : undefined;
    return { role: "assistant", content, tool_calls: toolCalls };
  }

  /** Speaks a reply: text becomes audio chunks the browser plays back. */
  async function speak(text: string, itemId: string, signal: AbortSignal) {
    const spoken = speakableText(text);
    if (!spoken) return;
    const samples = await synthesize(spoken, signal);
    if (signal.aborted || closed) return;
    // Playback chunk: ~100 ms of 24 kHz mono PCM.
    const chunkSize = Math.round(sampleRate * 0.1);
    for (let offset = 0; offset < samples.length; offset += chunkSize) {
      if (signal.aborted || closed) return;
      const slice = samples.subarray(offset, Math.min(offset + chunkSize, samples.length));
      emit({ type: "response.output_audio.delta", item_id: itemId, delta: int16ToBase64(slice) });
    }
  }

  /** Produces one assistant turn: a tool call, or a spoken reply. */
  async function respond(signal: AbortSignal) {
    if (closed) return;
    const responseId = `resp_${++responseCounter}`;
    emit({ type: "response.created", response: { id: responseId } });
    try {
      const message = await complete(allowTools, signal);
      if (signal.aborted || closed) return;
      history.push(message);
      const calls = message.tool_calls ?? [];
      if (calls.length) {
        for (const call of calls) {
          emit({
            type: "response.function_call_arguments.done",
            call_id: call.id,
            name: call.function.name,
            arguments: call.function.arguments || "{}",
          });
        }
        emit({ type: "response.done", response: { id: responseId, status: "completed" } });
        return;
      }
      const itemId = `msg_${++assistantCounter}`;
      await speak(message.content ?? "", itemId, signal);
      if (signal.aborted || closed) return;
      emit({ type: "response.output_audio_transcript.done", item_id: itemId, transcript: message.content ?? "" });
      emit({ type: "response.done", response: { id: responseId, status: "completed" } });
    } catch (error) {
      if (signal.aborted || closed) return;
      fail(error instanceof Error ? error.message : String(error));
    }
  }

  /** Runs a response, superseding any turn still in flight (barge-in). */
  function startResponse() {
    pending?.abort();
    const controller = new AbortController();
    pending = controller;
    void respond(controller.signal).finally(() => {
      if (pending === controller) pending = null;
    });
  }

  async function handleUtterance(itemId: string, samples: Int16Array) {
    try {
      const transcript = await transcribe(samples);
      if (closed) return;
      if (!transcript) {
        emit({ type: "conversation.item.input_audio_transcription.failed", item_id: itemId });
        return;
      }
      emit({ type: "conversation.item.input_audio_transcription.completed", item_id: itemId, transcript });
      history.push({ role: "user", content: transcript });
      startResponse();
    } catch (error) {
      if (closed) return;
      log(`minimax: ${error instanceof Error ? error.message : String(error)}`);
      emit({ type: "conversation.item.input_audio_transcription.failed", item_id: itemId });
    }
  }

  function handleAudio(base64: string) {
    if (!base64) return;
    let samples: Int16Array;
    try {
      samples = base64ToInt16(base64);
    } catch {
      return;
    }
    if (samples.length === 0) return;
    const frameMs = (samples.length / sampleRate) * 1000;
    const level = rmsOf(samples);

    if (!inSpeech) {
      // Keep a short pre-roll so the start of a word is not clipped.
      preRoll.push(samples);
      preRollSamples += samples.length;
      const maxPreRoll = Math.round((sampleRate * config.preRollMs) / 1000);
      while (preRollSamples > maxPreRoll && preRoll.length > 1) {
        const dropped = preRoll.shift()!;
        preRollSamples -= dropped.length;
      }
      if (level < speechThreshold) return;
      inSpeech = true;
      silentMs = 0;
      utterance.length = 0;
      utteranceSamples = 0;
      for (const chunk of preRoll) {
        utterance.push(chunk);
        utteranceSamples += chunk.length;
      }
      preRoll.length = 0;
      preRollSamples = 0;
      emit({ type: "input_audio_buffer.speech_started" });
    }

    utterance.push(samples);
    utteranceSamples += samples.length;

    if (level >= speechThreshold) {
      silentMs = 0;
    } else {
      silentMs += frameMs;
    }
    if (silentMs < silenceMs && utteranceSamples < maxUtteranceSamples) return;

    // End of utterance.
    inSpeech = false;
    silentMs = 0;
    const spoken = concatInt16(utterance);
    utterance.length = 0;
    utteranceSamples = 0;
    const durationMs = (spoken.length / sampleRate) * 1000;
    const itemId = `item_${++assistantCounter}`;
    if (durationMs < config.minUtteranceMs) return;
    emit({ type: "input_audio_buffer.committed", item_id: itemId });
    void handleUtterance(itemId, spoken);
  }

  function handleClientEvent(event: { type?: string; [key: string]: unknown }) {
    switch (event.type) {
      case "session.update": {
        const session = (event.session ?? {}) as {
          instructions?: unknown;
          tools?: unknown;
        };
        if (typeof session.instructions === "string") {
          instructions = session.instructions;
          history.length = 0;
          history.push({ role: "system", content: instructions });
        }
        if (Array.isArray(session.tools)) {
          tools = session.tools as ToolSchema[];
        }
        emit({
          type: "session.updated",
          session: { id: "sess_minimax", instructions, tools, output_modalities: ["audio"] },
        });
        break;
      }
      case "input_audio_buffer.append": {
        const audio = event.audio;
        if (typeof audio === "string") handleAudio(audio);
        break;
      }
      case "conversation.item.create": {
        const item = (event.item ?? {}) as { type?: string; role?: string; content?: unknown; call_id?: string; output?: unknown };
        if (item.type === "function_call_output") {
          const output = typeof item.output === "string" ? item.output : JSON.stringify(item.output ?? "");
          history.push({ role: "tool", tool_call_id: String(item.call_id ?? ""), content: output });
        } else if (item.type === "message" && item.role === "user") {
          const text = Array.isArray(item.content)
            ? item.content
                .map((part) => (typeof part === "object" && part && "text" in part ? String((part as { text?: unknown }).text ?? "") : ""))
                .join("")
            : String(item.content ?? "");
          if (text.trim()) history.push({ role: "user", content: text });
        }
        break;
      }
      case "response.create": {
        const response = (event.response ?? {}) as { tool_choice?: unknown };
        allowTools = response.tool_choice !== "none";
        startResponse();
        break;
      }
      default:
        break;
    }
  }

  // Open on the next macrotask so the caller can attach its handlers first
  // (the caller awaits a couple of promises before wiring the socket up).
  setTimeout(() => {
    if (closed) return;
    readyState = OPEN;
    socket.onopen?.();
  }, 0);

  return socket;
}
