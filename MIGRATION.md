# Migrating from 0.x to 1.0

1.0 is the browser client for the new Speko platform, published under the `next` dist-tag: `npm install @spekoai/client@next`.

| 0.x | 1.0 |
|---|---|
| `VoiceConversation.create({ conversationToken, livekitUrl })` and `Conversation.startSession(...)`, which takes the same options | `VoiceConversation.create({ transportToken, transportUrl, transport })`, the fields `POST /v1/sessions` returns. Your backend must forward `transportToken` and `transportUrl` (and `transport` for a Daily session). The old names throw a `TypeError`, also next to the new ones |
| `RealtimeVoiceConversation.create({ wsUrl, wsToken })` | For hosted speech-to-speech, create a room on your backend with `POST /v1/sessions` and `mode: 's2s'`, then join with `VoiceConversation.create` |
| Provider-direct xAI and OpenAI conversation | Pass `{ plan, providerToken, ...callbacks }` to `RealtimeVoiceConversation.create`. Use a BYOK client plan and a customer-issued ephemeral provider token |
| `RealtimeConversationOptions` type | Uses the new BYOK plan and provider token along with the conversation callbacks |
| `sendUserMessage`, `sendContextualUpdate`, `overrides` | Await both message methods. `sendUserMessage` sends a native room chat turn. `sendContextualUpdate` requires a `sendContext(text)` callback to your authenticated backend. See [room context requirements](./README.md#room-context). Apply agent settings at `POST /v1/sessions`. |
| `CallTakeover.connect` resolved on the agent's `bridge_muted` acknowledgement | It resolves once the take-over shows in the room (someone hears your microphone and the agent's audio stops reaching you) and has held for one second, which counts against `confirmTimeoutMs`. The options are unchanged, but a `confirmTimeoutMs` of 1000 ms or less can no longer go live |

`CallListener` and the transcript helpers are unchanged.

Await context updates and handle a rejected submission:

```ts
try {
  await conversation.sendContextualUpdate('refresh-account-status');
} catch (error) {
  showContextUpdateFailed(error);
}
```
