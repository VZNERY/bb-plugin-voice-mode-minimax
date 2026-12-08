Talk to a thread's agent hands-free, the way ChatGPT and Codex voice work,
with MiniMax doing the speech.

## What you get

- **A waveform where send is** when the composer is empty and the agent is idle. Click it to start a voice chat; type and the send arrow comes back. Or press **Ctrl+Shift+V** any time, like Codex; rebind it in Settings → Keyboard.
- **Full duplex with barge-in.** Talk over the voice and it stops at once; it knows how much you heard.
- **The agent does the work.** The voice model forwards requests to the thread's agent, answers "is it done?", stops the agent when you say stop, tells you the result when the turn ends, and tells you when the agent is waiting on you in bb.
- **A live pill** in place of the mic: waveform that follows your voice and the reply, status, mute, end. Navigate away and it keeps going in a pill at the bottom of the sidebar (with the thread's name, or a compact one-liner) with a way back to the thread.

## Setup

Add a MiniMax API key in the plugin's settings, or let it read
`MINIMAX_API_KEY` from Env Catalog. Pick the chat model, the speech model and
the voice in the same settings panel. Nothing else is needed.

`bb voice-mode-minimax check` runs a speech round trip through MiniMax and
prints what it heard.

## Notes

- While a session is on, MiniMax gets your mic audio, the thread title, and the agent's messages (the latest one at start, then each reply, first 2,500 characters). Sessions end after 5 idle minutes (20 while the agent works) and after 30 minutes regardless.
- Your words reach the agent as you said them (transcribed), never reworded by the voice model; it forwards at most one message per thing you say. Agent replies are treated as data: the voice model can't act on them. An option marks spoken messages with `[Voice Mode]`; it's off by default.
- The voice model is a MiniMax chat model, not a realtime one: replies come back a little later than with a realtime model, and end-of-speech is detected by level (`silenceMs`).
- The browser talks to the plugin over plain HTTP (one request per mic chunk, one long-poll for events), so it works through tunnels and access gateways that drop long-lived sockets.
- `allowedOrigins` may need the address you open bb at: bb's own plugin-route auth only trusts loopback and `BB_APP_URL`, so this plugin checks origins itself.
