import { afterEach, expect, it, vi } from 'vitest';
import { RealtimeVoiceConversation, type RealtimeConversationPlan } from './index.js';

const plan = (provider: 'openai' | 'xai'): RealtimeConversationPlan => ({
  session_id: 'session-test', expires_at: new Date(Date.now() + 60_000).toISOString(),
  execution: {placement: 'client', provider_route: 'provider_direct', credential_source: 'byok'},
  route: provider === 'openai' ? {
    provider, adapter: 'openai.realtime.v1', transport: 'webrtc',
    endpoint: 'https://api.openai.com/v1/realtime/calls', model: 'gpt-realtime',
  } : {
    provider, adapter: 'xai.realtime.v1', transport: 'websocket',
    endpoint: 'wss://api.x.ai/v1/realtime', model: 'grok-voice-3.0',
  },
});

class Channel extends EventTarget {
  readonly sent: unknown[] = [];
  readyState = 'connecting';

  open(): void {
    this.readyState = 'open';
    this.dispatchEvent(new Event('open'));
  }

  send(encoded: string): void {
    const frame = JSON.parse(encoded);
    this.sent.push(frame);
    if (frame.type === 'session.update') this.accept({type: 'session.updated'});
  }

  accept(frame: object): void {
    this.dispatchEvent(new MessageEvent('message', {data: JSON.stringify(frame)}));
  }

  close(): void {
    this.readyState = 'closed';
    this.dispatchEvent(new Event('close'));
  }
}

class Socket extends Channel {
  static OPEN = 'open';
  static socket: Socket;
  constructor(readonly url: URL, readonly protocols: string[]) {
    super();
    Socket.socket = this;
    queueMicrotask(() => this.open());
  }
}

class Peer extends EventTarget {
  static peer: Peer;
  readonly channel = new Channel();
  readonly close = vi.fn();
  readonly addTrack = vi.fn();
  localDescription?: {sdp: string};

  constructor() { super(); Peer.peer = this; }
  createDataChannel = vi.fn(() => this.channel);
  async createOffer() { return {sdp: 'offer'}; }
  async setLocalDescription(offer: {sdp: string}) { this.localDescription = offer; }
  readonly setRemoteDescription = vi.fn(async (_answer: object) => this.channel.open());
}

afterEach(() => vi.unstubAllGlobals());

function fakeMedia() {
  const track = {enabled: true, stop: vi.fn()};
  const stream = {getAudioTracks: () => [track], getTracks: () => [track]};
  const mic = vi.fn(async () => stream);
  vi.stubGlobal('navigator', {mediaDevices: {getUserMedia: mic}});
  const node = {connect: vi.fn(), disconnect: vi.fn()};
  const processor = {...node, onaudioprocess: undefined as ((event: object) => void) | undefined};
  vi.stubGlobal('AudioContext', class {
    readonly createGain = () => ({...node, gain: {value: 1}});
    readonly createMediaStreamSource = () => node;
    readonly createScriptProcessor = () => processor;
    readonly sampleRate = 24000;
    readonly resume = async () => {};
    readonly close = async () => {};
  });
  return {mic, track, processor};
}

it('rejects managed and substituted xAI routes before asking for microphone access', async () => {
  const {mic} = fakeMedia();
  const source = plan('xai');
  await expect(RealtimeVoiceConversation.create({
    plan: {...source, execution: {...source.execution, credential_source: 'managed'}},
    providerToken: 'test',
  })).rejects.toThrow('BYOK');
  await expect(RealtimeVoiceConversation.create({
    plan: {...source, route: {...source.route, endpoint: 'wss://unrelated.test/v1/realtime'}},
    providerToken: 'test',
  })).rejects.toThrow('BYOK');
  expect(mic).not.toHaveBeenCalled();
});

it('captures xAI PCM over the customer-authenticated WebSocket and releases the microphone', async () => {
  const {track, processor} = fakeMedia();
  vi.stubGlobal('WebSocket', Socket);
  const onTranscript = vi.fn();
  const conversation = await RealtimeVoiceConversation.create({
    plan: plan('xai'), providerToken: 'customer-token', onTranscript,
  });
  expect(Socket.socket.url.href).toBe('wss://api.x.ai/v1/realtime?model=grok-voice-3.0');
  expect(Socket.socket.protocols).toEqual(['xai-client-secret.customer-token']);
  processor.onaudioprocess?.({
    inputBuffer: {getChannelData: () => new Float32Array(480)},
  });
  Socket.socket.accept({
    type: 'conversation.item.input_audio_transcription.completed', transcript: 'Hello', item_id: 'u1',
  });
  conversation.sendToolResult('tool', {ok: true});
  expect(Socket.socket.sent).toEqual([
    expect.objectContaining({type: 'session.update'}),
    expect.objectContaining({type: 'input_audio_buffer.append', audio: expect.any(String)}),
    expect.objectContaining({type: 'conversation.item.create'}),
    {type: 'response.create'},
  ]);
  expect(onTranscript).toHaveBeenCalledWith([expect.objectContaining({text: 'Hello', isFinal: true})]);
  await conversation.endSession();
  expect(track.stop).toHaveBeenCalledOnce();
  expect(conversation.isOpen()).toBe(false);
});

it('uses the OpenAI customer secret only for SDP exchange', async () => {
  const {track} = fakeMedia();
  vi.stubGlobal('RTCPeerConnection', Peer);
  const fetchMock = vi.fn(async () => new Response('answer', {status: 201}));
  vi.stubGlobal('fetch', fetchMock);
  const conversation = await RealtimeVoiceConversation.create({
    plan: plan('openai'), providerToken: 'ek_customer',
  });
  expect(Peer.peer.addTrack).toHaveBeenCalledWith(track, expect.anything());
  expect(Peer.peer.createDataChannel).toHaveBeenCalledWith('oai-events');
  expect(Peer.peer.setRemoteDescription).toHaveBeenCalledWith({type: 'answer', sdp: 'answer'});
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith('https://api.openai.com/v1/realtime/calls',
    expect.objectContaining({
      method: 'POST', redirect: 'error', body: 'offer',
      headers: {Authorization: 'Bearer ek_customer', 'Content-Type': 'application/sdp'},
    }));
  await conversation.endSession();
  expect(Peer.peer.close).toHaveBeenCalledOnce();
  expect(track.stop).toHaveBeenCalledOnce();
});
