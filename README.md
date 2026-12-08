# bb-plugin-voice-mode-minimax

Talk to a bb thread hands-free, with MiniMax doing the speech.

This is a fork of [bb-plugin-voice-mode](https://github.com/steveafrost/bb-plugin-voice-mode)
(steveafrost, MIT) with the realtime provider swapped from OpenAI Realtime to
MiniMax. The frontend, the thread tool plumbing and the browser protocol are
unchanged; `minimax.ts` replaces the upstream socket.

## Why

Voice Mode needs a realtime voice model that speaks, listens and calls tools in
one session. MiniMax has no OpenAI-Realtime-compatible endpoint, so this build
implements the slice of that protocol Voice Mode uses on top of MiniMax:

| Voice Mode protocol | MiniMax API used |
| --- | --- |
| mic PCM in, end-of-speech detection | energy VAD in `minimax.ts` |
| `conversation.item.input_audio_transcription.completed` | `POST /v1/speech_to_text` (`asr-1.0`, WAV upload) |
| `response.output_audio.delta` | `POST /v1/t2a_v2` (speech-2.8-*, PCM 24 kHz) |
| `response.function_call_arguments.done` | `POST /v1/chat/completions` (OpenAI-compatible, tool calls) |

## Setup

The MiniMax key is read from the plugin's own secret setting, or from Env
Catalog (`MINIMAX_API_KEY`) when that setting is empty. The key stays on the
bb server host and only ever goes to MiniMax.

```sh
bb plugin config voice-mode-minimax            # show the settings
bb plugin config voice-mode-minimax set llmModel MiniMax-M3.1-Flash
bb plugin config voice-mode-minimax set voiceId English_expressive_narrator
bb voice-mode-minimax check                    # speech round trip through MiniMax
```

Settings: `minimaxApiKey`, `apiBase`, `llmModel`, `ttsModel`, `voiceId`,
`speed`, `language`, `silenceMs` (end of speech), `speechThreshold`,
`allowedOrigins`, `widgetStyle`, `messageText`, `prefixMessages`.

`allowedOrigins` exists because bb's own plugin-route auth trusts only
loopback and the configured app URL (`BB_APP_URL`). A bb opened through its
public relay is a real browser origin that bb does not know about, so this
plugin checks origins itself. Add the address you open bb at.

## Transport

The session runs over plain HTTP, the same way the voice-chat plugin does:

| request | purpose |
| --- | --- |
| `POST /session/start` | open a session for a thread |
| `POST /session/audio` | one mic chunk (base64 PCM16, 24 kHz) |
| `POST /session/poll` | long-poll for events (transcript, audio, status) |
| `POST /session/end` | end the session |

Every proxy between the browser and the bb host (a Cloudflare tunnel, an
access gateway, a corporate proxy) carries ordinary requests. A long-lived
WebSocket is the first thing they drop, which is why this build does not use
one.

## Use

- Empty composer with the agent idle → click the waveform, or press
  **Ctrl+Shift+V** (rebindable in Settings → Keyboard).
- Talk normally. The voice hands real work to the thread's agent, answers
  "is it done?", stops the agent when you say stop, and reads the agent's
  summary back when the turn ends.
- Talk over the voice to interrupt it. The mute button keeps the session open
  without sending your mic; the × ends it.

## What differs from the OpenAI build

- The voice model is a MiniMax chat model, not a realtime one: it answers in
  whole sentences and needs a second or two to react.
- End of speech is detected by level, so `silenceMs` decides how eager the
  voice is to cut in (700 ms by default).
- The assistant's audio arrives as one synthesized clip per reply rather than
  token-by-token, so the first syllable is later than with a realtime model.

## Develop

```sh
npm install
npm run typecheck && npm test
bb plugin build && bb plugin install . --yes
```
