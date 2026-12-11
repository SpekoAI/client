import { reconcileTranscript } from './transcript.js';
import type {
  AudioConstraints, ConversationCallbacks, ConversationMessage, ConversationMode,
  ConversationStatus, DisconnectionReason,
} from './types.js';

const routes = {
  xai: {adapter: 'xai.realtime.v1', transport: 'websocket', endpoint: 'wss://api.x.ai/v1/realtime'},
  openai: {adapter: 'openai.realtime.v1', transport: 'webrtc', endpoint: 'https://api.openai.com/v1/realtime/calls'},
} as const;
const sampleRate = 24000;
const captureFrameMs = 20;
type Provider = keyof typeof routes;
type Frame = Record<string, unknown>;

/** The client-placement plan returned by POST /v1/session-plans. */
export interface RealtimeConversationPlan {
  readonly session_id: string;
  readonly expires_at: string;
  readonly execution: {
    readonly placement: 'client';
    readonly provider_route: 'provider_direct';
    readonly credential_source: 'byok' | 'managed';
  };
  readonly route: {
    readonly provider: string;
    readonly adapter: string;
    readonly transport: string;
    readonly endpoint: string;
    readonly model: string;
    readonly voice?: string;
    readonly credential?: unknown;
  };
}

export interface RealtimeConversationOptions extends ConversationCallbacks {
  readonly plan: RealtimeConversationPlan;
  /** Ephemeral token minted in your provider account by your application backend. */
  readonly providerToken: string;
  readonly instructions?: string;
  readonly tools?: readonly {readonly name: string; readonly description?: string; readonly parameters: object}[];
  readonly inputDeviceId?: string;
  readonly audioConstraints?: AudioConstraints;
  readonly onEvent?: (event: Frame) => void;
}

export class RealtimeVoiceConversation {
  private socket?: WebSocket;
  private peer?: RTCPeerConnection;
  private channel?: RTCDataChannel;
  private stream?: MediaStream;
  private context?: AudioContext;
  private gain?: GainNode;
  private input?: MediaStreamAudioSourceNode;
  private processor?: ScriptProcessorNode;
  private worklet?: AudioWorkletNode;
  private silentGain?: GainNode;
  private remote?: MediaStreamAudioSourceNode;
  private readonly playing = new Set<AudioBufferSourceNode>();
  private status: ConversationStatus = 'disconnected';
  private mode: ConversationMode = 'listening';
  private nextAudioAt = 0;
  private messages: ConversationMessage[] = [];
  private readonly transcriptDeltas = new Map<string, string>();

  private constructor(private readonly options: RealtimeConversationOptions, private readonly provider: Provider) {}

  static async create(options: RealtimeConversationOptions): Promise<RealtimeVoiceConversation> {
    const provider = validatePlan(options);
    const plan = {...options.plan, execution: {...options.plan.execution}, route: {...options.plan.route}};
    const conversation = new RealtimeVoiceConversation({...options, plan}, provider);
    await conversation.connect();
    return conversation;
  }

  getId(): string { return this.options.plan.session_id; }
  get transcript(): readonly ConversationMessage[] { return this.messages; }

  isOpen(): boolean {
    return this.status === 'connected' &&
      (this.provider === 'openai' ? this.channel?.readyState === 'open' : this.socket?.readyState === WebSocket.OPEN);
  }

  async endSession(): Promise<void> {
    this.finish('user');
  }

  async setMicMuted(muted: boolean): Promise<void> {
    this.stream?.getAudioTracks().forEach(track => { track.enabled = !muted; });
  }

  setVolume(volume: number): void {
    if (this.gain) this.gain.gain.value = Math.max(0, Math.min(1, volume));
  }

  async startAudioPlayback(): Promise<void> {
    await this.context?.resume();
  }

  sendToolResult(callId: string, result: unknown): void {
    if (!this.isOpen()) throw new Error('Realtime conversation is closed.');
    this.send({type: 'conversation.item.create', item: {
      type: 'function_call_output', call_id: callId,
      output: typeof result === 'string' ? result : JSON.stringify(result ?? null),
    }});
    this.send({type: 'response.create'});
  }

  private async connect(): Promise<void> {
    this.setStatus('connecting');
    const abort = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1, sampleRate,
          echoCancellation: this.options.audioConstraints?.echoCancellation ?? true,
          noiseSuppression: this.options.audioConstraints?.noiseSuppression ?? true,
          autoGainControl: this.options.audioConstraints?.autoGainControl,
          ...(this.options.inputDeviceId ? {deviceId: {exact: this.options.inputDeviceId}} : {}),
        },
      });
      validatePlan(this.options);
      this.context = new AudioContext();
      this.gain = this.context.createGain();
      const timedOut = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          reject(new Error('Realtime conversation did not become ready.'));
          abort.abort();
        }, 10_000);
      });
      await Promise.race([timedOut, this.openTransport(abort.signal)]);
      if (this.status !== 'connecting') throw new Error('Provider connection closed during setup.');
      this.gain.connect(this.context.destination);
      this.stream.getAudioTracks().forEach(track => { track.enabled = true; });
      this.setStatus('connected');
      this.options.onConnect?.({conversationId: this.getId()});
      const suspended = this.context.state === 'suspended';
      if (suspended) this.options.onAudioPlaybackBlocked?.();
      void this.startAudioPlayback().catch(() => {
        if (!suspended) this.options.onAudioPlaybackBlocked?.();
      });
    } catch (error) {
      if (this.status !== 'disconnected') {
        this.cleanup();
        this.setStatus('disconnected');
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      abort.abort();
    }
  }

  private async openTransport(signal: AbortSignal): Promise<void> {
    const {route} = this.options.plan;
    if (this.provider === 'xai') {
      const url = new URL(routes.xai.endpoint);
      url.searchParams.set('model', route.model);
      this.socket = new WebSocket(url, [`xai-client-secret.${this.options.providerToken}`]);
      await this.acceptSetup(this.socket);
      await this.setupCapture(signal);
      return;
    }

    const peer = new RTCPeerConnection();
    this.peer = peer;
    const stream = this.stream!;
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('No microphone track was available.');
    track.enabled = false;
    peer.addTrack(track, stream);
    const channel = peer.createDataChannel('oai-events');
    this.channel = channel;
    peer.addEventListener('track', event => {
      if (event.track.kind !== 'audio' || this.peer !== peer || this.remote) return;
      this.remote = this.context!.createMediaStreamSource(new MediaStream([event.track]));
      this.remote.connect(this.gain!);
    });
    const accepted = this.acceptSetup(channel, peer);
    await Promise.all([this.exchangeSDP(peer, signal), accepted]);
    if (channel.readyState !== 'open' || peer.connectionState === 'closed' || peer.connectionState === 'failed') {
      throw new Error('OpenAI connection closed during setup.');
    }
  }

  private async exchangeSDP(peer: RTCPeerConnection, signal: AbortSignal): Promise<void> {
    await peer.setLocalDescription(await peer.createOffer());
    const sdp = peer.localDescription?.sdp;
    if (!sdp) throw new Error('OpenAI Realtime offer has no SDP.');
    signal.throwIfAborted();
    if (Date.parse(this.options.plan.expires_at) <= Date.now()) {
      throw new Error('The BYOK realtime plan expired during WebRTC setup.');
    }
    const response = await fetch(routes.openai.endpoint, {
      method: 'POST', redirect: 'error', signal,
      headers: {Authorization: `Bearer ${this.options.providerToken}`, 'Content-Type': 'application/sdp'},
      body: sdp,
    });
    if (!response.ok) throw new Error(`OpenAI Realtime setup failed with HTTP ${response.status}.`);
    const answer = await response.text();
    if (!answer || answer.length > 128 * 1024) throw new Error('Invalid OpenAI Realtime SDP answer.');
    signal.throwIfAborted();
    await peer.setRemoteDescription({type: 'answer', sdp: answer});
  }

  private acceptSetup(transport: WebSocket | RTCDataChannel, peer?: RTCPeerConnection): Promise<void> {
    const target: EventTarget = transport;
    return new Promise((resolve, reject) => {
      let activeModel: unknown;
      const active = () => transport === this.socket || transport === this.channel;
      const fail = (reason: 'agent' | 'error', message = 'Provider connection closed during setup.') => {
        if (!active()) return;
        if (this.status === 'connecting') reject(new Error(message));
        this.finish(reason);
      };
      target.addEventListener('open', () => {
        if (!active()) return;
        try { this.send(sessionUpdate(this.provider, this.options)); } catch { fail('error'); }
      });
      target.addEventListener('message', event => {
        const data = (event as MessageEvent).data;
        if (!active() || typeof data !== 'string') return;
        let frame: Frame;
        try {
          frame = JSON.parse(data);
          if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return;
        } catch { return; }
        if (this.status === 'connecting') {
          if (frame.type === 'error') {
            fail('error', 'The provider did not accept the Realtime session setup.');
            return;
          }
          if (peer && (frame.type === 'session.created' || frame.type === 'session.updated')) {
            const reported = (frame.session as {model?: unknown} | undefined)?.model;
            activeModel = reported ?? activeModel;
            if ((activeModel !== undefined || frame.type === 'session.updated') &&
                activeModel !== this.options.plan.route.model) {
              fail('error', 'OpenAI Realtime session model differs from the Cell plan.');
              return;
            }
          }
          if (frame.type === 'session.updated') resolve();
          return;
        }
        this.handleEvent(frame);
      });
      target.addEventListener('error', () => fail('error'));
      target.addEventListener('close', () => fail('agent'));
      peer?.addEventListener('connectionstatechange', () => {
        if (peer.connectionState === 'failed') fail('error');
        if (peer.connectionState === 'closed') fail('agent');
      });
    });
  }

  private send(frame: Frame): void {
    (this.channel ?? this.socket)?.send(JSON.stringify(frame));
  }

  private handleEvent(frame: Frame): void {
    switch (frame.type) {
      case 'response.output_audio.delta':
      case 'response.audio.delta':
        if (this.provider === 'xai' && typeof frame.delta === 'string') this.playAudio(frame.delta);
        break;
      case 'conversation.item.input_audio_transcription.updated':
      case 'conversation.item.input_audio_transcription.completed':
        this.addTranscript('user', frame.transcript, frame.type.endsWith('.completed'), frame.item_id);
        break;
      case 'conversation.item.input_audio_transcription.delta':
        this.addTranscript('user', frame.delta, false, frame.item_id, true);
        break;
      case 'response.output_audio_transcript.delta':
      case 'response.audio_transcript.delta':
        this.addTranscript('agent', frame.delta, false, frame.item_id, true);
        break;
      case 'response.output_audio_transcript.done':
      case 'response.audio_transcript.done':
        this.addTranscript('agent', frame.transcript, true, frame.item_id);
        break;
      case 'input_audio_buffer.speech_started':
        this.stopPlayback();
        this.setMode('listening');
        break;
      case 'output_audio_buffer.started':
        this.setMode('speaking');
        break;
      case 'output_audio_buffer.stopped':
      case 'output_audio_buffer.cleared':
        this.setMode('listening');
        break;
      case 'error':
        this.options.onError?.(new Error('Provider Realtime error.'));
        break;
    }
    this.options.onEvent?.(frame);
  }

  private addTranscript(
    source: 'user' | 'agent', value: unknown, isFinal: boolean, id?: unknown, delta = false,
  ): void {
    const segmentId = typeof id === 'string' && id ? id : undefined;
    let text = typeof value === 'string' ? value : '';
    if (segmentId) {
      const key = source + ':' + segmentId;
      if (delta || (isFinal && !text)) text = (this.transcriptDeltas.get(key) ?? '') + text;
      if (isFinal) this.transcriptDeltas.delete(key);
      else this.transcriptDeltas.set(key, text);
    }
    if (!text) return;
    const message = {source, text, isFinal, ...(segmentId ? {segmentId} : {})};
    this.messages = reconcileTranscript(this.messages, message);
    this.options.onMessage?.(message);
    this.options.onTranscript?.(this.messages);
  }

  private async setupCapture(signal: AbortSignal): Promise<void> {
    const ctx = this.context!;
    this.input = ctx.createMediaStreamSource(this.stream!);
    const sendAudio = (pcm: Uint8Array) => {
      if (this.isOpen()) this.send({type: 'input_audio_buffer.append', audio: encodeBase64(pcm)});
    };
    this.silentGain = ctx.createGain();
    this.silentGain.gain.value = 0;
    this.silentGain.connect(ctx.destination);
    if (ctx.audioWorklet) {
      const url = URL.createObjectURL(new Blob([workletSource()], {type: 'text/javascript'}));
      try {
        await ctx.audioWorklet.addModule(url);
        signal.throwIfAborted();
        if (this.context !== ctx) throw new Error('Provider connection closed during setup.');
        const worklet = new AudioWorkletNode(ctx, 'speko-realtime-capture', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1],
          processorOptions: {targetSampleRate: sampleRate, frameSize: sampleRate * captureFrameMs / 1000},
        });
        worklet.port.onmessage = (event: MessageEvent<ArrayBuffer>) => sendAudio(new Uint8Array(event.data));
        this.worklet = worklet;
        this.input.connect(worklet);
        worklet.connect(this.silentGain);
        return;
      } catch (error) {
        signal.throwIfAborted();
        if (this.context !== ctx) throw error;
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    const processor = ctx.createScriptProcessor(1024, 1, 1);
    const resampler = new Pcm16Resampler(ctx.sampleRate, sampleRate);
    processor.onaudioprocess = event => {
      for (const frame of resampler.push(event.inputBuffer.getChannelData(0))) sendAudio(frame);
    };
    this.processor = processor;
    this.input.connect(processor);
    processor.connect(this.silentGain);
  }

  private playAudio(delta: string): void {
    const ctx = this.context;
    if (!ctx || !this.gain) return;
    let raw: string;
    try { raw = atob(delta); } catch { return; }
    if (!raw.length || raw.length % 2) return;
    const buffer = ctx.createBuffer(1, raw.length / 2, sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) {
      const word = raw.charCodeAt(i * 2) | (raw.charCodeAt(i * 2 + 1) << 8);
      samples[i] = (word << 16 >> 16) / 32768;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(this.gain);
    this.playing.add(source);
    source.onended = () => {
      this.playing.delete(source);
      source.disconnect();
      if (!this.playing.size) this.setMode('listening');
    };
    const start = Math.max(ctx.currentTime + 0.02, this.nextAudioAt);
    this.nextAudioAt = start + buffer.duration;
    source.start(start);
    this.setMode('speaking');
  }

  private stopPlayback(): void {
    for (const source of this.playing) source.stop();
    this.playing.clear();
    this.nextAudioAt = 0;
  }

  private cleanup(): void {
    const {socket, channel, peer} = this;
    this.socket = undefined;
    this.channel = undefined;
    this.peer = undefined;
    socket?.close();
    channel?.close();
    peer?.close();
    this.stream?.getTracks().forEach(track => track.stop());
    this.stopPlayback();
    this.transcriptDeltas.clear();
    this.worklet?.port.close();
    this.worklet?.disconnect();
    this.processor?.disconnect();
    this.silentGain?.disconnect();
    this.input?.disconnect();
    this.remote?.disconnect();
    this.gain?.disconnect();
    const context = this.context;
    this.context = undefined;
    void context?.close().catch(() => undefined);
  }

  private finish(reason: DisconnectionReason): void {
    const notify = this.status === 'connected';
    if (this.status === 'disconnected') return;
    try {
      if (notify) this.setStatus('disconnecting');
    } finally {
      try { this.cleanup(); }
      finally { this.setStatus('disconnected'); }
    }
    if (notify) this.options.onDisconnect?.({reason});
  }

  private setStatus(status: ConversationStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.options.onStatusChange?.(status);
  }

  private setMode(mode: ConversationMode): void {
    if (this.mode === mode || this.status === 'disconnected') return;
    this.mode = mode;
    this.options.onModeChange?.(mode);
  }
}

function validatePlan(options: RealtimeConversationOptions): Provider {
  const {plan, providerToken} = options;
  const route = plan?.route;
  const provider = route?.provider;
  const allowed = provider === 'xai' || provider === 'openai' ? routes[provider] : undefined;
  if (!route || !allowed || plan.execution?.placement !== 'client' ||
      plan.execution.provider_route !== 'provider_direct' || plan.execution.credential_source !== 'byok' ||
      route.credential !== undefined || route.adapter !== allowed.adapter || route.transport !== allowed.transport ||
      route.endpoint !== allowed.endpoint || typeof route.model !== 'string' ||
      !/^[a-zA-Z0-9._-]{1,128}$/.test(route.model) ||
      !(Date.parse(plan.expires_at) > Date.now())) {
    throw new TypeError('Expected an unexpired BYOK xAI or OpenAI direct realtime plan.');
  }
  const pattern = provider === 'openai' ? /^ek_[a-zA-Z0-9_-]+$/ : /^(?!sk[_-]|ek_|gwt1\.|Bearer\.|AIza[A-Za-z0-9_-]{35}$|eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$)[a-zA-Z0-9._~-]+$/;
  if (typeof providerToken !== 'string' || !pattern.test(providerToken)) {
    throw new TypeError('Expected a provider ephemeral token.');
  }
  return provider as Provider;
}

function sessionUpdate(provider: Provider, options: RealtimeConversationOptions): Frame {
  const voice = options.plan.route.voice;
  const format = {type: 'audio/pcm', rate: sampleRate};
  const audio = provider === 'xai'
    ? {input: {format, transcription: {model: 'grok-transcribe'}}, output: {format}}
    : {input: {format, transcription: {model: 'gpt-4o-mini-transcribe'}, turn_detection: {type: 'server_vad'}},
        output: {format, ...(voice ? {voice} : {})}};
  return {type: 'session.update', session: {
    ...(provider === 'xai' ? {turn_detection: {type: 'server_vad'}, ...(voice ? {voice} : {})} :
      {type: 'realtime', output_modalities: ['audio']}),
    audio,
    ...(options.instructions === undefined ? {} : {instructions: options.instructions}),
    ...(options.tools?.length ? {tools: options.tools.map(tool => ({...tool, type: 'function'})), tool_choice: 'auto'} : {}),
  }};
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

class Pcm16Resampler {
  private readonly frameSize: number;
  private readonly pending: number[] = [];

  constructor(
    private readonly sourceRate: number,
    private readonly targetRate: number,
  ) {
    this.frameSize = Math.round((targetRate * captureFrameMs) / 1000);
  }

  push(input: Float32Array): Uint8Array[] {
    const ratio = this.sourceRate / this.targetRate;
    const outLength = Math.max(1, Math.floor(input.length / ratio));
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const lo = Math.floor(pos);
      const hi = Math.min(lo + 1, input.length - 1);
      const frac = pos - lo;
      const sample = (input[lo] ?? 0) * (1 - frac) + (input[hi] ?? 0) * frac;
      const clamped = Math.max(-1, Math.min(1, sample));
      this.pending.push(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
    }

    const frames: Uint8Array[] = [];
    while (this.pending.length >= this.frameSize) {
      const pcm = new Int16Array(this.frameSize);
      for (let i = 0; i < this.frameSize; i++) pcm[i] = this.pending.shift() ?? 0;
      frames.push(new Uint8Array(pcm.buffer));
    }
    return frames;
  }
}

function workletSource(): string {
  return `
class SpekoRealtimeCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetRate = options.processorOptions.targetSampleRate;
    this.frameSize = options.processorOptions.frameSize;
    this.pending = [];
  }
  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0];
    const output = outputs[0] && outputs[0][0];
    if (input) {
      if (output) output.fill(0);
      const ratio = sampleRate / this.targetRate;
      const outLength = Math.max(1, Math.floor(input.length / ratio));
      for (let i = 0; i < outLength; i++) {
        const pos = i * ratio;
        const lo = Math.floor(pos);
        const hi = Math.min(lo + 1, input.length - 1);
        const frac = pos - lo;
        const sample = (input[lo] || 0) * (1 - frac) + (input[hi] || 0) * frac;
        const clamped = Math.max(-1, Math.min(1, sample));
        this.pending.push(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
      }
      while (this.pending.length >= this.frameSize) {
        const pcm = new Int16Array(this.frameSize);
        for (let i = 0; i < this.frameSize; i++) pcm[i] = this.pending.shift() || 0;
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
      }
    }
    return true;
  }
}
registerProcessor('speko-realtime-capture', SpekoRealtimeCapture);
`;
}
