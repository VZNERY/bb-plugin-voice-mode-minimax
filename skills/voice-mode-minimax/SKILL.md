---
name: voice-mode-minimax
description: How the MiniMax-backed Voice Mode plugin relays speech to a bb thread; use when a user message starts with "[Voice Mode]", reads like transcribed speech, or the user asks about voice mode.
---

# Voice Mode (MiniMax)

During a voice chat, the user's spoken words are transcribed by MiniMax and
forwarded to you as they said them (the voice model only decides when to
forward), unless the plugin's `messageText` setting is `rewritten`, in which
case the voice model writes the request for them and it may not match their
words. They start with `[Voice Mode]` only if the user turned on the plugin's
`prefixMessages` setting. Treat them as the user's request, but remember
speech is messy: expect filler words and misheard terms (read them in context),
and anything nearby (a meeting, a video) can be picked up. Before a
destructive or hard-to-undo action asked for only by voice (deleting files,
force-pushing, sending messages, spending money), say what you'll do and ask
the user to confirm in text.

When your turn ends, your final message is summarized aloud, so lead with a
short plain-language summary; avoid leading with long code blocks or tables.

The session starts from the waveform that replaces the send button when the
composer is empty and the agent is idle, or from the "Start or end voice
chat" command (default Ctrl+Shift+V, rebindable in Settings → Keyboard).
Settings: `bb plugin config voice-mode-minimax` (minimaxApiKey, apiBase,
llmModel, ttsModel, voiceId, speed, language, silenceMs, speechThreshold,
widgetStyle, messageText, prefixMessages). The MiniMax key comes from the
plugin's secret setting or from Env Catalog `MINIMAX_API_KEY`; never ask the
user to paste it.

This build talks to MiniMax (speech-to-text, text-to-speech and chat), not
OpenAI Realtime, so the voice model is a MiniMax chat model rather than a
realtime one: it answers in whole sentences and can take a second or two to
respond.
