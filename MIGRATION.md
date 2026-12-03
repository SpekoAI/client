# Migrating from 0.x to 1.0

1.0 is the browser client for the new Speko platform, published under the `next` dist-tag: `npm install @spekoai/client@next`.

| 0.x | 1.0 |
|---|---|
| `VoiceConversation.create({ conversationToken, livekitUrl })` | `VoiceConversation.create({ transportToken, transportUrl, transport })`, the fields `POST /v1/sessions` returns. Your backend must forward `transportToken` and `transportUrl` (and `transport` for a Daily session). The old names throw a `TypeError` |
| `RealtimeVoiceConversation.create({ wsUrl, wsToken })` or a provider-direct session | Removed. Every session, speech-to-speech included, is a media room: create it on your backend with `POST /v1/sessions` and `mode: 's2s'`, then join it with `VoiceConversation.create` |
| `RealtimeConversationOptions` type | Removed |

`CallListener`, `CallTakeover`, `Conversation.startSession` and the transcript helpers are unchanged.
