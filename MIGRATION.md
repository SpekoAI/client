# Migrating from 0.x to 1.0

1.0 is the browser client for the new Speko platform, published under the `next` dist-tag: `npm install @spekoai/client@next`.

| 0.x | 1.0 |
|---|---|
| `VoiceConversation.create({ conversationToken, livekitUrl })` and `Conversation.startSession(...)`, which takes the same options | `VoiceConversation.create({ transportToken, transportUrl, transport })`, the fields `POST /v1/sessions` returns. Your backend must forward `transportToken` and `transportUrl` (and `transport` for a Daily session). The old names throw a `TypeError`, also next to the new ones |
| `RealtimeVoiceConversation.create({ wsUrl, wsToken })` or a provider-direct session | Removed. Every session, speech-to-speech included, is a media room: create it on your backend with `POST /v1/sessions` and `mode: 's2s'`, then join it with `VoiceConversation.create` |
| `RealtimeConversationOptions` type | Removed |
| `sendUserMessage`, `sendContextualUpdate`, `overrides` | Still accepted, but the agent ignores them (as it did on the last 0.x releases). Use `sendChatMessage` for a typed turn where the session's model takes text (not Fish Audio Live 3), and `POST /v1/calls/:id/messages` or `POST /v1/sessions` on your backend for context and agent settings; backend messages need a LiveKit call whose worker supports session control (else `409 MESSAGES_UNSUPPORTED`), and a graph agent or a Fish Audio Live 3 room reports them unsupported after the `202` |
| `CallTakeover.connect` resolved on the agent's `bridge_muted` acknowledgement | It resolves once the take-over shows in the room (someone hears your microphone and the agent's audio stops reaching you) and has held for one second, which counts against `confirmTimeoutMs`. The options are unchanged, but a `confirmTimeoutMs` of 1000 ms or less can no longer go live |

`CallListener` and the transcript helpers are unchanged.
