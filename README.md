# @spekoai/client

Speko is a voice agent platform for business phone calls: teams build, test, run and monitor AI phone agents for scripted calls such as interviews, candidate screens and intake. It routes STT, LLM and TTS on numbers from the public benchmark at speko.com/benchmarks. Speko is based in San Francisco and is a Y Combinator S26 company.

`@spekoai/client` is the official browser client for Speko. It runs real-time voice conversations with an AI agent on a session your backend creates with `POST /v1/sessions`, plays live calls to a listener, and lets a person take over a call.

| | |
|---|---|
| Install | `npm install @spekoai/client@next` (1.x) |
| Docs | https://docs.speko.ai/client |
| Site | https://speko.com |

## Install

```bash
npm install @spekoai/client@next
# or
pnpm add @spekoai/client@next
```

## Quick start

Create a session from your backend (see [POST /v1/sessions](https://docs.speko.ai/api-reference/sessions)), then start a conversation from the browser:

```ts
import { VoiceConversation } from '@spekoai/client';

const conversation = await VoiceConversation.create({
  transportToken, // from your server's POST /v1/sessions response
  transportUrl,   // from your server's POST /v1/sessions response

  onConnect: ({ conversationId }) => console.log('connected', conversationId),
  onDisconnect: ({ reason }) => console.log('disconnected', reason),
  onMessage: ({ source, text, isFinal }) => console.log(source, text, isFinal),
  onStatusChange: (status) => console.log('status', status),
  onModeChange: (mode) => console.log('mode', mode), // 'listening' | 'speaking'
  onError: (err) => console.error(err),
});
```

### Controlling the session

```ts
await conversation.setMicMuted(true);
conversation.setVolume(0.8);
await conversation.sendChatMessage('hello'); // a typed turn (see below)

await conversation.endSession();
```

`sendChatMessage` sends a typed turn on LiveKit's chat topic, and the agent
answers it as if it were spoken, where the session's agent takes typed turns.
A Fish Audio Live 3 session has nothing in the browser room that can answer it.

### Room context

To add context or an instruction during a call, send it from your backend with
`POST /v1/calls/:id/messages` (`mode: 'context'` or `'instruct'`). It needs a
LiveKit call whose agent worker supports session control; otherwise it answers
`409 MESSAGES_UNSUPPORTED` and sends nothing. Its `202` means the message was
published to the agent, not that the agent used it: a graph agent or a Fish
Audio Live 3 room reports it unsupported. Per-session
agent settings go on `POST /v1/sessions`.

## API

### `VoiceConversation.create(options)`

`options` must contain short-lived session credentials minted by your backend.
Do not pass Speko API keys to browser code.

**Session form**:

| Option             | Type                     | Description                                                                      |
| ------------------ | ------------------------ | -------------------------------------------------------------------------------- |
| `transportToken`   | `string`                 | Browser-safe media transport token returned by your server.                      |
| `transportUrl`     | `string`                 | Media transport URL returned by your server.                                     |

1.0 removed the legacy `conversationToken` and `livekitUrl` names: pass `transportToken` and `transportUrl`. See [MIGRATION.md](./MIGRATION.md).

The backend authorizes the signed-in user for the call and validates or derives
trusted facts from server-owned data. Use the native room chat path for ordinary
user messages. Keep the Speko credential on the backend.

Shared options:

| Option             | Type                     | Description                                                                      |
| ------------------ | ------------------------ | -------------------------------------------------------------------------------- |
| `overrides`        | `ConversationOverrides?` | Not applied: the agent ignores browser overrides. Set agent config on `POST /v1/sessions`. |
| `sendContext` | `(text: string) => Promise<void>` | Optional callback to the application backend. Required by `sendContextualUpdate`. |
| `inputDeviceId`    | `string?`                | Specific microphone deviceId.                                                    |
| `outputDeviceId`   | `string?`                | Specific speaker deviceId.                                                       |
| `audioConstraints` | `AudioConstraints?`      | `echoCancellation`, `noiseSuppression`, `autoGainControl` flags.                 |
| `on*` callbacks    | see types                | `onConnect`, `onDisconnect`, `onMessage`, `onStatusChange`, `onModeChange`, `onError`. |

### Instance methods

- `getId(): string`: conversation id
- `isOpen(): boolean`
- `setMicMuted(muted: boolean): Promise<void>`
- `setVolume(volume: number): void`
- `sendChatMessage(text: string): Promise<void>`: a typed turn
- `sendUserMessage(text: string): Promise<void>`: aliases `sendChatMessage`.
- `sendContextualUpdate(text: string): Promise<void>`: submits context through the configured `sendContext` callback. Await it to handle backend or transport refusals.
- `endSession(): Promise<void>`

## Listen to a live call

`CallListener` plays a live call's audio in the browser. It only receives. It
never asks for the microphone and it publishes nothing, so nobody on the call
can hear or see the listener.

Your backend mints the credentials with `speko.calls.listen(callId)` from
`@spekoai/sdk` and returns `url` and `token` to the browser.

```ts
import { CallListener } from '@spekoai/client';

const { url, token } = await fetch(`/api/calls/${callId}/listen`, {
  method: 'POST',
}).then((r) => r.json());

const listener = await CallListener.connect({
  url,
  token,
  onEnded: ({ reason }) => showIdle(reason === 'call_ended' ? 'Call ended' : ''),
  onError: () => showIdle('Connection lost'),
  onSpeakersChange: (speakers) => highlight(speakers), // ['agent'], ['caller'], or both
  onAudioPlaybackBlocked: () => showResumeButton(() => listener.startAudio()),
});

listener.setVolume(0.8);
await listener.disconnect();
```

`listener.status` is `connecting`, `listening`, `ended`, or `failed`. `ended`
and `failed` are final. To listen again, mint a new token and connect a new
listener. `connect()` rejects with `SpekoClientError` code `CONNECTION_FAILED`
when the join fails. A connection lost later calls `onError` with code
`DISCONNECTED`. If the call ends while the join is in progress, `connect()`
resolves to a listener whose status is already `ended`, after `onEnded` fired
with `call_ended`.

`onSpeakersChange` reports roles. On a call between two AI agents, both sides
report `agent`, so the array cannot tell the two agents apart.

With `outputDeviceId`, the call plays on that device only. If the browser
cannot route to the device, the listener stays silent and calls
`onOutputDeviceError(error)` once. The listener does not fall back to the
default device.

The credentials give receive access to everything in the call, which includes
any media published into the call. Messages your backend sends to the agent
reach the agent alone. `CallListener` plays audio only. Give the credentials only to
people who are allowed to hear the whole call.

## Take a live call over

`CallTakeover` lets a person talk to the caller from the browser. While they
are on the call the agent stays silent; `handBack()` gives the call back to
the agent. Your backend mints the credentials with
`speko.calls.webJoin(callId)`.

```ts
import { CallTakeover } from '@spekoai/client';

const takeover = await CallTakeover.connect({
  // Fetched once the microphone is granted; `url` and `token` work too.
  credentials: () => fetch(`/api/calls/${callId}/take-over`, { method: 'POST' }).then((r) => r.json()),
  onEnded: ({ reason }) => showIdle(reason === 'call_ended' ? 'Call ended' : 'Handed back'),
  onError: (error) => showError(error.code), // DISCONNECTED or MICROPHONE_FAILED
  onSpeakersChange: (speakers) => highlight(speakers), // 'you', 'agent', 'caller'
});

await takeover.setMuted(true); // the call stays yours while muted
await takeover.handBack();
```

`connect()` asks for the microphone before it joins and rejects with
`MICROPHONE_FAILED` if the browser gives none; nothing joined the call then.
It resolves once the take-over shows in the room: someone hears your
microphone and this browser no longer receives the agent's audio, because
Speko cut the agent off. It rejects with `TAKE_OVER_FAILED` if that does not
show within 20 seconds (`confirmTimeoutMs`; the agent keeps the call). Both
signals must hold together for one second without a break, while connected,
and that second counts against `confirmTimeoutMs`: a timeout of 1000 ms or
less can never go live, so keep it well above that. If the
agent's audio reaches the browser again while you are live, the take-over
fails with `DISCONNECTED` and the microphone is released.
Disconnect a `CallListener` on the same call first, or you hear it twice.

## License

MIT

## Provider-direct realtime

`RealtimeVoiceConversation.create({ plan, providerToken, onTranscript, onEvent })`
connects a microphone directly to xAI Realtime over WebSocket or to OpenAI
Realtime over WebRTC. Keep permanent Speko and provider keys on your backend.

Have your backend issue a BYOK client-placement plan with
`POST /v1/session-plans` or the TypeScript 1.x SDK with xAI and OpenAI direct support via
`speko.realtime.createPlan({ provider, model })`. Mint a short-lived provider
token under your own provider account. For OpenAI, configure that token with
the same exact model ID as the plan. Use the versioned ID if OpenAI reports a
concrete snapshot for an alias. Return the plan and ephemeral token to the browser
only after authorizing the user. The cell needs a signed BYOK Gateway route
for the selected model. The OpenAI route must select HTTPS WebRTC on
`https://api.openai.com/v1/realtime/calls` for the requested model and region.
Managed xAI and OpenAI provider-direct sessions are refused. A pending browser
microphone permission prompt delays setup. The plan must still be valid when
the user grants access.

Use `setMicMuted` or `setVolume` for local controls. `onEvent` receives provider
events, including tool calls. Reply with `sendToolResult(callId, output)`. Call
`endSession()` to release the microphone and close the provider connection.
If playback is blocked, call `startAudioPlayback()` from a user gesture.

If the provider sends an older transcript final after several interleaved
turns, the reconciled transcript can replace a newer partial. Use the raw
`onEvent` provider items when your app needs to reconcile that case.
