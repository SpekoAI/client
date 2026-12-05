import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (...args: unknown[]) => void;

const fake = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => void>(),
  remoteParticipants: new Map<string, unknown>(),
  trackPublications: new Map<string, { trackSid: string; track: unknown }>(),
  published: 0,
  offline: false,
  connect: vi.fn(async (_url: string, _token: string, _opts?: unknown): Promise<void> => {}),
  disconnect: vi.fn(async (): Promise<void> => {}),
  startAudio: vi.fn(async (): Promise<void> => {}),
  publishTrack: vi.fn(async (_track: unknown, _opts?: unknown): Promise<unknown> => ({})),
  createLocalAudioTrack: vi.fn(),
  canPlaybackAudio: true,
}));

vi.mock('livekit-client', () => {
  class FakeRoom {
    remoteParticipants = fake.remoteParticipants;
    localParticipant = {
      identity: 'web-join-1',
      trackPublications: fake.trackPublications,
      publishTrack: async (track: unknown, opts?: unknown) => {
        const result = await fake.publishTrack(track, opts);
        const trackSid = `TR_mic_${++fake.published}`;
        fake.trackPublications.set(trackSid, { trackSid, track });
        return result;
      },
    };
    get state(): string {
      return fake.offline ? 'reconnecting' : 'connected';
    }
    get canPlaybackAudio(): boolean {
      return fake.canPlaybackAudio;
    }
    startAudio = fake.startAudio;
    connect = fake.connect;
    disconnect = fake.disconnect;
    on(event: string, cb: Handler): this {
      fake.handlers.set(event, cb);
      return this;
    }
  }
  const DisconnectReason: Record<string | number, string | number> = {
    UNKNOWN_REASON: 0,
    CLIENT_INITIATED: 1,
    PARTICIPANT_REMOVED: 4,
    ROOM_DELETED: 5,
    ROOM_CLOSED: 10,
    CONNECTION_TIMEOUT: 14,
  };
  for (const [name, value] of Object.entries(DisconnectReason)) DisconnectReason[value] = name;
  return {
    Room: FakeRoom,
    RoomEvent: {
      TrackSubscribed: 'trackSubscribed',
      TrackUnsubscribed: 'trackUnsubscribed',
      ActiveSpeakersChanged: 'activeSpeakersChanged',
      Disconnected: 'disconnected',
      AudioPlaybackStatusChanged: 'audioPlaybackStatusChanged',
      MediaDevicesError: 'mediaDevicesError',
      LocalTrackSubscribed: 'localTrackSubscribed',
      ParticipantDisconnected: 'participantDisconnected',
      Connected: 'connected',
      Reconnecting: 'reconnecting',
      Reconnected: 'reconnected',
    },
    ConnectionState: {
      Disconnected: 'disconnected',
      Connecting: 'connecting',
      Connected: 'connected',
      Reconnecting: 'reconnecting',
    },
    Track: { Kind: { Audio: 'audio', Video: 'video' }, Source: { Microphone: 'microphone' } },
    TrackEvent: { Ended: 'ended', Muted: 'muted' },
    ParticipantKind: { STANDARD: 0, INGRESS: 1, EGRESS: 2, SIP: 3, AGENT: 4 },
    DisconnectReason,
    createLocalAudioTrack: fake.createLocalAudioTrack,
  };
});

import {
  CallTakeover,
  type CallTakeoverEndDetails,
  type CallTakeoverSpeaker,
  type CallTakeoverStatus,
  SpekoClientError,
} from './index.js';

const REASON = { CLIENT_INITIATED: 1, ROOM_DELETED: 5, CONNECTION_TIMEOUT: 14 };
const KIND = { STANDARD: 0, SIP: 3, AGENT: 4 };

function fire(event: string, ...args: unknown[]): void {
  const handler = fake.handlers.get(event);
  if (!handler) throw new Error(`no handler bound for ${event}`);
  handler(...args);
}

function microphone() {
  const handlers = new Map<string, () => void>();
  const track = {
    handlers,
    on: vi.fn((event: string, cb: () => void) => {
      handlers.set(event, cb);
      return track;
    }),
    // A real LocalAudioTrack emits `muted` from inside `mute()`.
    mute: vi.fn(async () => handlers.get('muted')?.()),
    unmute: vi.fn(async () => {}),
    stop: vi.fn(),
  };
  return track;
}

interface Publication {
  trackSid: string;
  isSubscribed: boolean;
}
interface RemoteParticipant {
  identity: string;
  kind: number;
  audioTrackPublications: Map<string, Publication>;
}

/** A remote participant with one audio track, subscribed by this browser. */
function join(identity: string, kind = KIND.AGENT): RemoteParticipant {
  const participant = {
    identity,
    kind,
    audioTrackPublications: new Map([[`TR_${identity}`, { trackSid: `TR_${identity}`, isSubscribed: true }]]),
  };
  fake.remoteParticipants.set(identity, participant);
  return participant;
}

const agent = () => (fake.remoteParticipants.get('agent-1') as RemoteParticipant | undefined) ?? join('agent-1');

/**
 * This browser loses its subscription to the participant's audio, in LiveKit's
 * order: the event fires while the publication still reports subscribed, and
 * only then is it cleared (or, for an unpublished track, removed).
 */
function unsubscribe(participant: RemoteParticipant, how: 'fence' | 'unpublish' = 'fence'): void {
  const publication = participant.audioTrackPublications.get(`TR_${participant.identity}`)!;
  fire('trackUnsubscribed', { kind: 'audio', detach: () => [] }, publication, participant);
  publication.isSubscribed = false;
  if (how === 'unpublish') participant.audioTrackPublications.delete(publication.trackSid);
}

/** The cell's fence of the agent, as this browser sees it. */
const fence = () => unsubscribe(agent());

/** A SIP caller on the call subscribes to this browser's microphone as currently published. */
function heard(): void {
  if (!fake.remoteParticipants.has('sip_1')) {
    fake.remoteParticipants.set('sip_1', { identity: 'sip_1', kind: KIND.SIP, audioTrackPublications: new Map() });
  }
  fire('localTrackSubscribed', [...fake.trackPublications.values()].at(-1));
}

/** The cell's take-over as this browser sees it: the caller hears the microphone and the agent is fenced off. */
function confirm(): void {
  agent();
  heard();
  fence();
}

/** Runs once the microphone publication is in the room. */
function afterPublish(step: () => void): void {
  fake.publishTrack.mockImplementation(async () => {
    setTimeout(step, 0);
    return {};
  });
}

/** A full reconnect: the microphone is published again under a new sid. */
function republish(): void {
  const [old] = [...fake.trackPublications.values()];
  fake.trackPublications.clear();
  fake.trackPublications.set('TR_mic_new', { trackSid: 'TR_mic_new', track: old!.track });
}

let mic = microphone();

async function connectTakeover(
  extra: {
    inputDeviceId?: string;
    confirmTimeoutMs?: number;
    credentials?: () => Promise<{ url: string; token: string }>;
    signal?: AbortSignal;
  } = {},
) {
  const statuses: CallTakeoverStatus[] = [];
  const onEnded = vi.fn<(details: CallTakeoverEndDetails) => void>();
  const onError = vi.fn<(error: SpekoClientError) => void>();
  const onSpeakersChange = vi.fn<(speakers: readonly CallTakeoverSpeaker[]) => void>();
  const { credentials, ...rest } = extra;
  const takeover = await CallTakeover.connect({
    ...(credentials ? { credentials } : { url: 'wss://media.test', token: 'tok_join' }),
    ...rest,
    onStatusChange: (status) => statuses.push(status),
    onEnded,
    onError,
    onSpeakersChange,
  });
  return { takeover, statuses, onEnded, onError, onSpeakersChange };
}

beforeEach(() => {
  fake.handlers.clear();
  fake.remoteParticipants.clear();
  fake.trackPublications.clear();
  fake.offline = false;
  fake.canPlaybackAudio = true;
  mic = microphone();
  fake.createLocalAudioTrack.mockImplementation(async () => mic);
  fake.connect.mockImplementation(async () => {});
  // The cell takes the call over once the microphone reaches it.
  afterPublish(confirm);
});

afterEach(() => {
  vi.clearAllMocks();
  document.body.innerHTML = '';
});

describe('CallTakeover', () => {
  it('takes the microphone before it joins, then publishes it and goes live', async () => {
    const { takeover, statuses } = await connectTakeover({ inputDeviceId: 'mic-2' });
    expect(fake.createLocalAudioTrack).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'mic-2', echoCancellation: true }),
    );
    expect(fake.createLocalAudioTrack.mock.invocationCallOrder[0]).toBeLessThan(
      fake.connect.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(fake.connect).toHaveBeenCalledWith('wss://media.test', 'tok_join', {
      autoSubscribe: true,
    });
    expect(fake.publishTrack).toHaveBeenCalledWith(mic, {
      source: 'microphone',
      name: 'microphone',
    });
    expect(takeover.status).toBe('live');
    expect(statuses).toEqual(['connecting', 'live']);
  });

  it('never joins the call when the browser gives no microphone', async () => {
    fake.createLocalAudioTrack.mockRejectedValue(new Error('NotAllowedError'));
    const error = await connectTakeover().catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SpekoClientError);
    expect((error as SpekoClientError).code).toBe('MICROPHONE_FAILED');
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it('rejects CONNECTION_FAILED and releases the microphone when credentials() throws', async () => {
    const error = await connectTakeover({
      credentials: () => {
        throw new Error('backend down');
      },
    }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('CONNECTION_FAILED');
    expect(mic.stop).toHaveBeenCalled();
    expect(fake.connect).not.toHaveBeenCalled();
  });

  it('rejects CONNECTION_FAILED and releases the microphone when the join fails', async () => {
    fake.connect.mockRejectedValue(new Error('token expired'));
    const error = await connectTakeover().catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('CONNECTION_FAILED');
    expect(mic.stop).toHaveBeenCalled();
    expect(fake.disconnect).toHaveBeenCalled();
  });

  it('leaves the call when the microphone cannot be published', async () => {
    fake.publishTrack.mockRejectedValue(new Error('publish failed'));
    const error = await connectTakeover().catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('MICROPHONE_FAILED');
    expect(fake.disconnect).toHaveBeenCalled();
    expect(mic.stop).toHaveBeenCalled();
  });

  it('fetches credentials only after the microphone is granted', async () => {
    const credentials = vi.fn(async () => ({ url: 'wss://fresh.test', token: 'tok_fresh' }));
    const { takeover } = await connectTakeover({ credentials });
    expect(fake.createLocalAudioTrack.mock.invocationCallOrder[0]).toBeLessThan(
      credentials.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(fake.connect).toHaveBeenCalledWith('wss://fresh.test', 'tok_fresh', {
      autoSubscribe: true,
    });
    expect(takeover.status).toBe('live');
  });

  it('rejects TAKE_OVER_FAILED and leaves when the take-over is never confirmed', async () => {
    fake.publishTrack.mockImplementation(async () => ({}));
    const error = await connectTakeover({ confirmTimeoutMs: 20 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
    expect(fake.disconnect).toHaveBeenCalled();
    expect(mic.stop).toHaveBeenCalled();
  });

  it.each(['subscriber', 'fence'] as const)(
    'one signal alone (%s) is no take-over: TAKE_OVER_FAILED, and the browser leaves',
    async (only) => {
      afterPublish(() => {
        if (only === 'subscriber') {
          agent();
          heard();
        } else {
          fence();
        }
      });
      const statuses: string[] = [];
      const error = await CallTakeover.connect({
        url: 'wss://media.test',
        token: 'tok_join',
        confirmTimeoutMs: 1300,
        onStatusChange: (status) => statuses.push(status),
      }).catch((err: unknown) => err);
      expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
      expect(statuses).toEqual(['connecting', 'failed']);
      expect(fake.disconnect).toHaveBeenCalledTimes(1);
      expect(mic.stop).toHaveBeenCalledTimes(1);
    },
  );

  it('an agent still heard on another track holds the take-over back', async () => {
    afterPublish(() => {
      agent();
      join('agent-2');
      heard();
      fence();
    });
    const error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
  });

  it('an agent unpublishing its audio is no fence', async () => {
    afterPublish(() => {
      heard();
      unsubscribe(agent(), 'unpublish');
    });
    const error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
  });

  it('a subscriber to a microphone published before a full reconnect, or to another track, is not heard', async () => {
    afterPublish(() => {
      heard();
      republish();
      fence();
    });
    let error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');

    fake.remoteParticipants.clear();
    afterPublish(() => {
      fire('localTrackSubscribed', { trackSid: 'TR_other', track: {} });
      fence();
    });
    error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
  });

  it('the fence seen before anyone hears the microphone still counts once they do', async () => {
    afterPublish(() => {
      fence();
      setTimeout(heard, 10);
    });
    const { takeover } = await connectTakeover();
    expect(takeover.status).toBe('live');
  });

  it('waits while offline and settles a full second once reconnected', async () => {
    afterPublish(() => {
      confirm();
      fake.offline = true;
      fire('reconnecting');
      setTimeout(() => {
        fake.offline = false;
        fire('reconnected');
      }, 1200);
    });
    const started = Date.now();
    const { takeover, statuses } = await connectTakeover({ confirmTimeoutMs: 4000 });
    expect(takeover.status).toBe('live');
    expect(statuses).toEqual(['connecting', 'live']);
    // Offline, nothing settles; once connected again the second starts over.
    expect(Date.now() - started).toBeGreaterThanOrEqual(2150);
  });

  it('a caller who hangs up while the take-over settles leaves it unconfirmed', async () => {
    afterPublish(() => {
      confirm();
      setTimeout(() => {
        fake.remoteParticipants.delete('sip_1');
        fire('participantDisconnected', { identity: 'sip_1', kind: KIND.SIP });
      }, 10);
    });
    const error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
    expect(mic.stop).toHaveBeenCalled();
  });

  it('another supervisor left in the room is no caller', async () => {
    afterPublish(() => {
      fake.remoteParticipants.set('web-join-2', {
        identity: 'web-join-2',
        kind: KIND.STANDARD,
        audioTrackPublications: new Map(),
      });
      confirm();
      setTimeout(() => {
        fake.remoteParticipants.delete('sip_1');
        fire('participantDisconnected', { identity: 'sip_1', kind: KIND.SIP });
      }, 10);
    });
    const error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
  });

  it("a full reconnect's own teardown is no fence, even with the microphone heard after it", async () => {
    afterPublish(() => {
      const first = agent();
      // LiveKit rebuilds every remote publication as a new object under the same sid.
      for (const publication of [...first.audioTrackPublications.values()]) {
        fire('trackUnsubscribed', { kind: 'audio', detach: () => [] }, publication, first);
        publication.isSubscribed = false;
        first.audioTrackPublications.set(publication.trackSid, { trackSid: publication.trackSid, isSubscribed: false });
      }
      republish();
      heard();
    });
    const error = await connectTakeover({ confirmTimeoutMs: 1300 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
  });

  it('agent audio heard again while settling restarts the second; the later fence goes live', async () => {
    const statuses: string[] = [];
    let beforeRealFence: string[] = [];
    afterPublish(() => {
      const first = agent();
      heard();
      unsubscribe(first);
      setTimeout(() => {
        // Heard again before the second ends: a break.
        first.audioTrackPublications.get('TR_agent-1')!.isSubscribed = true;
        fire(
          'trackSubscribed',
          { kind: 'audio', attach: () => Object.assign(document.createElement('audio'), { play: async () => {} }) },
          {},
          first,
        );
      }, 500);
      setTimeout(() => {
        beforeRealFence = [...statuses];
        unsubscribe(first); // the real fence, later
      }, 1700);
    });
    const takeover = await CallTakeover.connect({
      url: 'wss://media.test',
      token: 'tok_join',
      confirmTimeoutMs: 4000,
      onStatusChange: (status) => statuses.push(status),
    });
    expect(beforeRealFence).toEqual(['connecting']);
    expect(takeover.status).toBe('live');
  });

  it('a deadline that ends inside the settling second fails', async () => {
    afterPublish(confirm);
    const error = await connectTakeover({ confirmTimeoutMs: 500 }).catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('TAKE_OVER_FAILED');
  });

  it("the agent's audio reaching this browser again while live ends the take-over and releases the microphone", async () => {
    const { takeover, onError } = await connectTakeover();
    const attach = vi.fn();
    fire('trackSubscribed', { kind: 'audio', attach }, {}, fake.remoteParticipants.get('agent-1'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(takeover.status).toBe('failed');
    expect(onError.mock.calls[0]?.[0].code).toBe('DISCONNECTED');
    expect(attach).not.toHaveBeenCalled();
    expect(mic.stop).toHaveBeenCalled();
  });

  it('reports a microphone that stops while live, but not its own mute', async () => {
    const { takeover, onError } = await connectTakeover();
    await takeover.setMuted(true);
    expect(onError).not.toHaveBeenCalled();
    await takeover.setMuted(false);
    mic.handlers.get('ended')?.();
    expect(onError.mock.calls[0]?.[0].code).toBe('MICROPHONE_FAILED');
    expect(takeover.status).toBe('live');
  });

  it('fails MICROPHONE_FAILED when the microphone stops before the confirmation', async () => {
    fake.publishTrack.mockImplementation(async () => {
      mic.handlers.get('ended')?.();
      setTimeout(confirm, 0);
      return {};
    });
    const error = await connectTakeover().catch((err: unknown) => err);
    expect((error as SpekoClientError).code).toBe('MICROPHONE_FAILED');
    expect(fake.disconnect).toHaveBeenCalled();
  });

  it('never reads its own overlapping mute and unmute as a lost microphone', async () => {
    const { takeover, onError } = await connectTakeover();
    // LiveKit's mute awaits a lock before it emits `muted`.
    mic.mute.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      mic.handlers.get('muted')?.();
    });
    const first = takeover.setMuted(true);
    const second = takeover.setMuted(false);
    await Promise.all([first, second]);
    expect(onError).not.toHaveBeenCalled();
    expect(takeover.isMuted).toBe(false);
  });

  describe('cancelled through its signal', () => {
    it('never joins when cancelled during the microphone prompt, and releases it', async () => {
      const controller = new AbortController();
      let grant: () => void = () => undefined;
      fake.createLocalAudioTrack.mockImplementation(
        () =>
          new Promise((resolve) => {
            grant = () => resolve(mic);
          }),
      );
      const pending = connectTakeover({ signal: controller.signal });
      controller.abort();
      grant();
      const { takeover, onEnded } = await pending;
      expect(takeover.status).toBe('ended');
      expect(onEnded).toHaveBeenCalledWith({ reason: 'handed_back' });
      expect(fake.connect).not.toHaveBeenCalled();
      expect(mic.stop).toHaveBeenCalled();
    });

    it('settles at once when cancelled while a prompt never answers', async () => {
      const controller = new AbortController();
      fake.createLocalAudioTrack.mockImplementation(() => new Promise(() => undefined));
      const pending = connectTakeover({ signal: controller.signal });
      controller.abort();
      const { takeover, onEnded } = await pending;
      expect(takeover.status).toBe('ended');
      expect(onEnded).toHaveBeenCalledWith({ reason: 'handed_back' });
      expect(fake.connect).not.toHaveBeenCalled();
    });

    it('settles at once when cancelled while credentials() never answers', async () => {
      const controller = new AbortController();
      const pending = connectTakeover({
        signal: controller.signal,
        credentials: () => new Promise(() => undefined),
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();
      const { takeover } = await pending;
      expect(takeover.status).toBe('ended');
      expect(fake.connect).not.toHaveBeenCalled();
      expect(mic.stop).toHaveBeenCalled();
    });

    it('still rejects with the failure when a failed-status handler aborts', async () => {
      const controller = new AbortController();
      fake.connect.mockRejectedValue(new Error('token expired'));
      const error = await CallTakeover.connect({
        url: 'wss://media.test',
        token: 'tok_join',
        signal: controller.signal,
        onStatusChange: (status) => {
          if (status === 'failed') controller.abort();
        },
      }).catch((err: unknown) => err);
      expect((error as SpekoClientError).code).toBe('CONNECTION_FAILED');
    });

    it('never joins when cancelled while the credentials are fetched', async () => {
      const controller = new AbortController();
      const { takeover } = await connectTakeover({
        signal: controller.signal,
        credentials: async () => {
          controller.abort();
          return { url: 'wss://fresh.test', token: 'tok_fresh' };
        },
      });
      expect(takeover.status).toBe('ended');
      expect(fake.connect).not.toHaveBeenCalled();
      expect(mic.stop).toHaveBeenCalled();
    });

    it('leaves at once when cancelled while waiting for the confirmation', async () => {
      const controller = new AbortController();
      fake.publishTrack.mockImplementation(async () => {
        queueMicrotask(() => controller.abort());
        return {};
      });
      const started = Date.now();
      const { takeover } = await connectTakeover({ signal: controller.signal });
      expect(takeover.status).toBe('ended');
      expect(fake.disconnect).toHaveBeenCalled();
      expect(mic.stop).toHaveBeenCalled();
      expect(Date.now() - started).toBeLessThan(1000);
    });
  });

  it('ends as call_ended when the call ends while the microphone publishes', async () => {
    fake.publishTrack.mockImplementation(async () => {
      fire('disconnected', REASON.ROOM_DELETED);
      return {};
    });
    const { takeover, onEnded } = await connectTakeover();
    expect(takeover.status).toBe('ended');
    expect(onEnded).toHaveBeenCalledWith({ reason: 'call_ended' });
  });

  it('hands the call back: leaves, stops the microphone and reports handed_back once', async () => {
    const { takeover, onEnded, statuses } = await connectTakeover();
    await takeover.handBack();
    await takeover.handBack();
    expect(fake.disconnect).toHaveBeenCalled();
    expect(mic.stop).toHaveBeenCalled();
    expect(onEnded).toHaveBeenCalledTimes(1);
    expect(onEnded).toHaveBeenCalledWith({ reason: 'handed_back' });
    expect(statuses.at(-1)).toBe('ended');
  });

  it('reports call_ended when the call is over', async () => {
    const { takeover, onEnded, onError } = await connectTakeover();
    fire('disconnected', REASON.ROOM_DELETED);
    expect(takeover.status).toBe('ended');
    expect(onEnded).toHaveBeenCalledWith({ reason: 'call_ended' });
    expect(onError).not.toHaveBeenCalled();
  });

  it('fails with DISCONNECTED when the connection is lost', async () => {
    const { takeover, onError } = await connectTakeover();
    fire('disconnected', REASON.CONNECTION_TIMEOUT);
    expect(takeover.status).toBe('failed');
    expect(onError.mock.calls[0]?.[0].code).toBe('DISCONNECTED');
  });

  it('mutes and unmutes the microphone while keeping the call', async () => {
    const { takeover } = await connectTakeover();
    await takeover.setMuted(true);
    expect(mic.mute).toHaveBeenCalled();
    expect(takeover.isMuted).toBe(true);
    await takeover.setMuted(false);
    expect(mic.unmute).toHaveBeenCalled();
    expect(takeover.isMuted).toBe(false);
    expect(takeover.status).toBe('live');
  });

  it('labels speakers as you, the agent and the caller', async () => {
    const { onSpeakersChange } = await connectTakeover();
    fire('activeSpeakersChanged', [
      { identity: 'sip_+1555', kind: KIND.SIP },
      { identity: 'web-join-1', kind: KIND.STANDARD },
    ]);
    expect(onSpeakersChange).toHaveBeenLastCalledWith(['you', 'caller']);
    fire('activeSpeakersChanged', [{ identity: 'agent-1', kind: KIND.AGENT }]);
    expect(onSpeakersChange).toHaveBeenLastCalledWith(['agent']);
  });

  it('plays the call audio while live', async () => {
    await connectTakeover();
    const el = document.createElement('audio');
    el.play = vi.fn(async () => {});
    fire('trackSubscribed', { kind: 'audio', attach: () => el, detach: () => [el] });
    expect(document.body.querySelectorAll('audio')).toHaveLength(1);
  });

  it('reports a microphone that fails while live without leaving the call', async () => {
    const { takeover, onError } = await connectTakeover();
    fire('mediaDevicesError', new Error('device unplugged'));
    expect(onError.mock.calls[0]?.[0].code).toBe('MICROPHONE_FAILED');
    expect(takeover.status).toBe('live');
  });
});
