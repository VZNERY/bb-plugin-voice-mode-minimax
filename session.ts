// One voice session per thread, held outside React so it outlives the composer:
// navigating away (Settings, another thread) keeps it talking, and the app
// overlay shows a floating pill until you're back. Only one session runs at a
// time: starting a second ends the first.
//
// Transport: plain HTTP, like the voice-chat plugin. The browser posts mic
// chunks to the plugin and long-polls for events, because every proxy between
// the browser and the bb host carries ordinary requests while long-lived
// sockets get dropped.
import type { ServerToBrowser } from "./server";
import { BARGE_IN_CHUNKS, BARGE_IN_RMS, Player, startMic } from "./audio";

const PLUGIN_ID = "voice-mode-minimax";

export type Phase = "off" | "connecting" | "listening" | "speaking" | "error";

export interface VoiceState {
  phase: Phase;
  muted: boolean;
  caption: string;
  agentStatus: string | null;
}

const OFF: VoiceState = { phase: "off", muted: false, caption: "", agentStatus: null };

export const isLive = (phase: Phase) => phase === "connecting" || phase === "listening" || phase === "speaking";

async function postPlugin<T>(path: string, body: unknown): Promise<T> {
  const response = await fetch(`/api/v1/plugins/${PLUGIN_ID}/http${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
        ? payload.error
        : `Voice request failed (${response.status})`;
    throw new Error(message);
  }
  return payload as T;
}

export class VoiceSession {
  state: VoiceState = OFF;
  private readonly listeners = new Set<() => void>();
  private teardown: (() => Promise<void>) | null = null;
  private player: Player | null = null;
  private micLevel = 0;
  private mounts = 0;

  constructor(readonly threadId: string) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getState = () => this.state;

  private set(patch: Partial<VoiceState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
    notifyAll();
  }

  /** Whether a composer for this thread is on screen to host the pill. */
  get docked() {
    return this.mounts > 0;
  }

  /** Audible level, 0..1: the model's voice while speaking, else the mic. */
  level(): number {
    if (this.state.phase === "speaking") return this.player?.level() ?? 0;
    return this.state.muted ? 0 : this.micLevel;
  }

  setMuted(muted: boolean) {
    this.set({ muted });
  }

  /**
   * Called by each mounted composer for this thread. Unmounting never ends
   * the session (only the end button, the shortcut, the backend's idle limit,
   * or closing the window does); it hands the pill to the app overlay.
   */
  retain() {
    this.mounts++;
    notifyAll();
    return () => {
      this.mounts--;
      notifyAll();
    };
  }

  dismissError() {
    if (this.state.phase === "error") this.set({ phase: "off", caption: "" });
  }

  async stop() {
    const run = this.teardown;
    this.teardown = null;
    await run?.();
  }

  async start() {
    if (this.teardown) return;
    for (const other of sessions.values()) if (other !== this) await other.stop();
    this.set({ phase: "connecting", caption: "", agentStatus: null, muted: false });

    let stopMic: (() => Promise<void>) | null = null;
    let ended = false;
    let sessionId = "";
    let cursor = 0;
    // Mic chunks waiting to be posted. The queue is bounded so a slow network
    // cannot grow it without limit.
    const audioQueue: string[] = [];
    let audioBusy = false;

    const cleanup = async (next: Phase = "off") => {
      if (ended) return;
      ended = true;
      this.teardown = null;
      if (sessionId) void postPlugin("/session/end", { sessionId }).catch(() => undefined);
      await stopMic?.();
      await this.player?.close();
      this.player = null;
      this.micLevel = 0;
      this.set({ phase: next, muted: false, ...(next === "off" ? { caption: "" } : {}) });
    };
    this.teardown = () => cleanup("off");

    const pumpAudio = async () => {
      if (audioBusy) return;
      audioBusy = true;
      try {
        while (audioQueue.length && !ended) {
          const chunk = audioQueue.shift()!;
          try {
            await postPlugin("/session/audio", { sessionId, chunk });
          } catch {
            // A dropped chunk is better than a stuck session.
          }
        }
      } finally {
        audioBusy = false;
      }
    };

    const handle = async (message: ServerToBrowser) => {
      switch (message.type) {
        case "READY": {
          const player = new Player(message.outputHz);
          this.player = player;
          player.onIdle = () => {
            if (this.state.phase === "speaking") this.set({ phase: "listening" });
          };
          try {
            let loudChunks = 0;
            stopMic = await startMic(message.inputHz, () => this.state.muted, (base64Data, rms) => {
              audioQueue.push(base64Data);
              if (audioQueue.length > 40) audioQueue.shift();
              void pumpAudio();
              this.micLevel = rms;
              loudChunks = rms > BARGE_IN_RMS ? loudChunks + 1 : 0;
              if (loudChunks >= BARGE_IN_CHUNKS && player.playing) {
                player.interrupt();
                this.set({ phase: "listening" });
              }
            });
            // The user may have ended the session while the permission prompt was open.
            if (ended) {
              await stopMic();
              break;
            }
            this.set({ phase: "listening" });
          } catch (error) {
            this.set({ caption: `Microphone unavailable: ${error instanceof Error ? error.message : String(error)}` });
            await cleanup("error");
          }
          break;
        }
        case "AUDIO":
          this.player?.enqueue(message.base64Data);
          if (this.state.phase !== "speaking") this.set({ phase: "speaking" });
          break;
        case "INTERRUPTION":
          this.player?.interrupt();
          this.set({ phase: "listening" });
          break;
        case "TRANSCRIPT":
          this.set({ caption: `${message.role === "user" ? "You" : "Voice"}: ${message.text}` });
          break;
        case "TOOL":
          this.set({
            caption:
              message.name === "send_to_agent"
                ? `Sent to agent: ${message.detail}`
                : message.name === "stop_agent"
                  ? "Stopped the agent"
                  : `Agent: ${message.detail}`,
          });
          break;
        case "AGENT_STATUS":
          this.set({ agentStatus: message.status });
          break;
        case "ERROR":
          this.set({ caption: message.message });
          await cleanup("error");
          break;
        case "ENDED":
          await cleanup("off");
          break;
      }
    };

    try {
      const started = await postPlugin<{ sessionId: string; inputHz: number; outputHz: number }>("/session/start", {
        threadId: this.threadId,
      });
      sessionId = started.sessionId;
    } catch (error) {
      this.set({ caption: `Voice Mode could not start: ${error instanceof Error ? error.message : String(error)}` });
      await cleanup("error");
      return;
    }

    // Long-poll for events until the session ends.
    const poll = async () => {
      while (!ended) {
        try {
          const result = await postPlugin<{ events: ServerToBrowser[]; cursor: number; ended: boolean }>("/session/poll", {
            sessionId,
            cursor,
          });
          cursor = result.cursor;
          for (const event of result.events) await handle(event);
          if (result.ended) {
            await cleanup("off");
            return;
          }
        } catch (error) {
          if (ended) return;
          this.set({ caption: `Voice connection problem: ${error instanceof Error ? error.message : String(error)}` });
          await new Promise((resolve) => setTimeout(resolve, 700));
        }
      }
    };
    void poll();
  }
}

const sessions = new Map<string, VoiceSession>();

// App-wide change feed for the overlay: any session's state or mounts changed.
const allListeners = new Set<() => void>();
function notifyAll() {
  for (const listener of allListeners) listener();
}
export function subscribeAll(listener: () => void) {
  allListeners.add(listener);
  return () => void allListeners.delete(listener);
}

/** The session to show in the floating pill: live, but no composer of its thread on screen. */
export function undockedSession(): VoiceSession | null {
  for (const session of sessions.values()) {
    if (isLive(session.state.phase) && !session.docked) return session;
  }
  return null;
}

export function sessionFor(threadId: string): VoiceSession {
  let session = sessions.get(threadId);
  if (!session) {
    session = new VoiceSession(threadId);
    sessions.set(threadId, session);
  }
  return session;
}

export async function stopAllSessions() {
  await Promise.all([...sessions.values()].map((session) => session.stop()));
}
