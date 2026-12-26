# Voice mode (item 3.4)

Hands-free, turn-based spoken conversation in the browser. No server code, no new
dependencies: one classic script (`public/js/feat-voice-mode.js`) plus a CSS block.

## Loop

1. The composer's headphones/waveform button opens a full-screen overlay and starts
   `SpeechRecognition` (`continuous = false`, `interimResults = true`).
2. Live interim text shows under the orb. When a result arrives the 1.2 s silence timer
   starts; it resets on every new result and commits `final + interim` on expiry (or
   immediately when the browser ends the recognition after speech).
3. The transcript is placed in `#user-input` and the app's own `sendMessageHandler()` is
   called, so history, persistence, memory, shared system prompt and projects, web search
   and auto-titles all apply. No fetch logic is duplicated.
4. When `setSendLoading(false)` fires, the reply markdown is read from the active
   conversation and converted to speakable text: code blocks become "code block", links
   keep their label, images keep alt text, math is dropped, markdown markers are removed.
   It is split into sentence chunks (<= 200 chars) and spoken with `speechSynthesis` one
   utterance at a time — chunking avoids Chrome's ~15 s utterance cutoff.
5. On the last chunk's `onend`, the overlay goes back to Listening automatically.

## States

`closed -> listening -> thinking -> speaking -> listening` (also `muted`). Pure reducer
`FeatVoiceMode.transition(state, event, muted)` is unit-tested.

| State | UI | Transitions |
|---|---|---|
| `listening` | blue pulsing orb, live transcript | final result -> `thinking`; orb tap or 8 s silence -> `closed`; mute -> `muted` |
| `thinking` | amber orb | reply done -> `speaking`; close -> `closed` |
| `speaking` | green orb, reply text | orb tap (barge-in: `speechSynthesis.cancel()`) or speech end -> `listening` (or `muted` if muted) |
| `muted` | grey orb | unmute or orb tap -> `listening` |
| `closed` | overlay hidden | button tap -> `listening` |

Other controls: mute mic, end (X), voice picker (remembered in `localStorage`, defaults to
a voice matching `navigator.language`), speed 0.8-1.4 (remembered). Escape ends voice
mode and suppresses app shortcuts while the overlay is open.

## Browser support

Needs `SpeechRecognition`/`webkitSpeechRecognition` and `speechSynthesis` +
`SpeechSynthesisUtterance`. Best in Chrome/Edge desktop and Android (recognition uses the
browser's online service). Safari supports both with webkit prefixes. Firefox has
`speechSynthesis` but no `SpeechRecognition` by default.

## Fallbacks

- Either API missing: the composer button stays `hidden`.
- Permission denied / no mic / network / unsupported language: short toast, then voice
  mode ends and releases the mic and speech.
- `no-speech` or a recognition `onend` with no text: listen again (capped retries) until
  the 8 s silence timeout ends the turn.
- No speakable reply (error, empty, math-only): skip speech and listen again.
- Speech error / chunk failure: stop speaking and listen again.
- Ending, `pagehide` or tab hidden (`visibilitychange`): abort recognition, cancel
  `speechSynthesis`, clear timers, restore any textarea draft. Ending while Thinking
  leaves the chat reply to finish in the page and saves it normally.
- Dictation (`feat-dictation.js`) and voice mode stop each other via `Dictation.stop()`
  and `FeatVoiceMode.end()`, so only one recognition session is ever active.

## Privacy

Audio is processed by the browser's speech recognition service (in Chrome, Google's
online service); the app sends only the final transcript text to `/api/chat` through the
normal send path. Reply speech is synthesized by the browser/OS. Nothing voice-specific is
stored server-side; only the voice name and speed live in `localStorage`. The mic is
released (`abort()`) when not Listening.

## Not included

Always-on full-duplex barge-in (mic hears you over the assistant; here barge-in is a tap
on the orb), wake words, server-side TTS/STT, streaming speech before the reply
finishes, voice selection for the per-message Read aloud button, and non-English prompts
(recognition uses `navigator.language`; UI strings are English).
