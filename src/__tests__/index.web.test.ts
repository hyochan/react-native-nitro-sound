jest.mock('react-native-nitro-modules', () => ({
  NitroModules: {
    createHybridObject: jest.fn(),
  },
}));

import { NitroModules } from 'react-native-nitro-modules';
import { createSound } from '../index.web';
import { ensureSoundActivation } from '../utils/sound';

type RecorderEvent = { data: Blob };

class MockMediaRecorder {
  static isTypeSupported = jest.fn(() => true);

  readonly mimeType: string;
  state: RecordingState = 'inactive';
  ondataavailable: ((event: RecorderEvent) => void) | null = null;
  onstop: (() => void) | null = null;

  constructor(
    readonly stream: MediaStream,
    options: MediaRecorderOptions
  ) {
    this.mimeType = options.mimeType ?? 'audio/webm';
  }

  start() {
    this.state = 'recording';
  }

  pause() {
    this.state = 'paused';
  }

  resume() {
    this.state = 'recording';
  }

  stop() {
    this.state = 'inactive';
    this.ondataavailable?.({ data: new Blob(['audio']) });
    this.onstop?.();
  }
}

class MockAudio {
  static instances: MockAudio[] = [];

  src = '';
  currentSrc = '';
  currentTime = 0;
  duration = 2;
  volume = 1;
  playbackRate = 1;
  muted = false;
  paused = true;
  ended = false;
  onended: (() => void) | null = null;

  constructor() {
    MockAudio.instances.push(this);
  }

  play = jest.fn(async () => {
    this.paused = false;
  });

  pause = jest.fn(() => {
    this.paused = true;
  });
}

describe('web entry point', () => {
  const stopTrack = jest.fn();
  const mediaStream = {
    getTracks: () => [{ stop: stopTrack }],
  } as unknown as MediaStream;

  beforeAll(() => {
    Object.defineProperty(global, 'MediaRecorder', {
      configurable: true,
      value: MockMediaRecorder,
    });
    Object.defineProperty(global, 'Audio', {
      configurable: true,
      value: MockAudio,
    });
    Object.defineProperty(global, 'navigator', {
      configurable: true,
      value: {
        mediaDevices: {
          getUserMedia: jest.fn().mockResolvedValue(mediaStream),
        },
      },
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    MockAudio.instances = [];
  });

  it('records, pauses, resumes, stops, and releases the microphone', async () => {
    const sound = createSound();

    await expect(sound.startRecorder()).resolves.toBe('recording_in_progress');
    await expect(sound.pauseRecorder()).resolves.toBe('paused');
    await expect(sound.resumeRecorder()).resolves.toBe('resumed');
    await expect(sound.stopRecorder()).resolves.toMatch(/^blob:/);

    expect(navigator.mediaDevices.getUserMedia).toHaveBeenCalledWith({
      audio: expect.objectContaining({
        channelCount: 1,
        sampleRate: 44100,
      }),
    });
    expect(stopTrack).toHaveBeenCalledTimes(1);
  });

  it('controls playback and clamps volume without leaking player state', async () => {
    const sound = createSound();

    await expect(sound.setVolume(2)).resolves.toBe('1');
    await expect(sound.startPlayer('file:///recording.m4a')).resolves.toBe(
      'file:///recording.m4a'
    );

    const audio = MockAudio.instances[0]!;
    expect(audio.volume).toBe(1);
    await expect(sound.seekToPlayer(1250)).resolves.toBe('1250');
    expect(audio.currentTime).toBe(1.25);
    await expect(sound.setPlaybackSpeed(1.5)).resolves.toBe('1.5');
    expect(audio.playbackRate).toBe(1.5);
    await expect(sound.pausePlayer()).resolves.toBe('paused');
    await expect(sound.resumePlayer()).resolves.toBe('resumed');
    await expect(sound.stopPlayer()).resolves.toBe('stopped');
    await expect(sound.stopPlayer()).resolves.toBe('stopped');
  });

  it('emits an exact playback-end event and formats durations', async () => {
    const sound = createSound();
    const onPlaybackEnd = jest.fn();
    sound.addPlaybackEndListener(onPlaybackEnd);

    await sound.startPlayer('https://example.com/audio.mp3');
    const audio = MockAudio.instances[0]!;
    audio.duration = 2.5;
    audio.currentTime = 2.5;
    audio.onended?.();

    expect(onPlaybackEnd).toHaveBeenCalledWith({
      duration: 2500,
      currentPosition: 2500,
    });
    expect(sound.mmss(65)).toBe('01:05');
    expect(sound.mmssss(65_430)).toBe('01:05:43');
  });

  describe('microphone ownership', () => {
    const createStream = () => {
      const stop = jest.fn();
      const stream = {
        getTracks: () => [{ stop }],
      } as unknown as MediaStream;
      return { stop, stream };
    };
    const getUserMedia = () =>
      navigator.mediaDevices.getUserMedia as unknown as jest.Mock;

    it('releases the microphone when the recorder fails to start', async () => {
      const { stop, stream } = createStream();
      getUserMedia().mockResolvedValueOnce(stream);
      const consoleError = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      const start = jest
        .spyOn(MockMediaRecorder.prototype, 'start')
        .mockImplementationOnce(() => {
          throw new Error('unsupported');
        });
      const sound = createSound();

      await expect(sound.startRecorder()).rejects.toThrow('unsupported');

      expect(stop).toHaveBeenCalledTimes(1);
      await expect(sound.stopRecorder()).rejects.toThrow('No active recording');
      start.mockRestore();
      consoleError.mockRestore();
    });

    it('releases a microphone granted after dispose', async () => {
      const { stop, stream } = createStream();
      let grant: (value: MediaStream) => void = () => {};
      getUserMedia().mockReturnValueOnce(
        new Promise<MediaStream>((resolve) => {
          grant = resolve;
        })
      );
      const sound = createSound();

      const started = sound.startRecorder();
      sound.dispose();
      grant(stream);

      await expect(started).rejects.toThrow('cancelled');
      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('releases an active microphone on dispose', async () => {
      const { stop, stream } = createStream();
      getUserMedia().mockResolvedValueOnce(stream);
      const sound = createSound();

      await sound.startRecorder();
      sound.dispose();

      expect(stop).toHaveBeenCalledTimes(1);
    });

    it('releases the previous recording when a new one replaces it', async () => {
      const first = createStream();
      const second = createStream();
      getUserMedia()
        .mockResolvedValueOnce(first.stream)
        .mockResolvedValueOnce(second.stream);
      const sound = createSound();

      await sound.startRecorder();
      await sound.startRecorder();

      expect(first.stop).toHaveBeenCalledTimes(1);
      expect(second.stop).not.toHaveBeenCalled();
      await expect(sound.stopRecorder()).resolves.toMatch(/^blob:/);
      expect(second.stop).toHaveBeenCalledTimes(1);
    });

    it('reports a late stop before the recording that follows it', async () => {
      const first = createStream();
      const second = createStream();
      getUserMedia()
        .mockResolvedValueOnce(first.stream)
        .mockResolvedValueOnce(second.stream);
      let finishStop: () => void = () => {};
      const stop = jest
        .spyOn(MockMediaRecorder.prototype, 'stop')
        .mockImplementationOnce(function (this: MockMediaRecorder) {
          this.state = 'inactive';
          finishStop = () => this.onstop?.();
        });
      const sound = createSound();

      // Track state the way the hooks do
      let isRecording = false;
      const start = async () => {
        await sound.startRecorder();
        isRecording = true;
      };
      const end = async () => {
        await sound.stopRecorder();
        isRecording = false;
      };

      await start();
      const stopped = end();
      const restarted = start();
      finishStop();
      await Promise.all([stopped, restarted]);

      expect(isRecording).toBe(true);
      expect(first.stop).toHaveBeenCalledTimes(1);
      expect(second.stop).not.toHaveBeenCalled();
      await expect(sound.pauseRecorder()).resolves.toBe('paused');
      stop.mockRestore();
    });
  });

  it('stops the current audio when another source replaces it', async () => {
    const sound = createSound();

    await sound.startPlayer('https://example.com/first.mp3');
    await sound.startPlayer('https://example.com/second.mp3');

    expect(MockAudio.instances).toHaveLength(2);
    expect(MockAudio.instances[0]!.paused).toBe(true);
    expect(MockAudio.instances[1]!.paused).toBe(false);
    await sound.stopPlayer();
  });

  describe('recorded time and duration', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    const stopRecording = async (sound: ReturnType<typeof createSound>) => {
      const stopped = sound.stopRecorder();
      await jest.advanceTimersByTimeAsync(1);
      return stopped;
    };

    it('continues after a pause without counting the paused time', async () => {
      const sound = createSound();
      const onRecord = jest.fn();
      sound.setSubscriptionDuration(0.1);
      sound.addRecordBackListener(onRecord);

      await sound.startRecorder();
      await jest.advanceTimersByTimeAsync(1000);
      await sound.pauseRecorder();
      await jest.advanceTimersByTimeAsync(5000);
      await sound.resumeRecorder();
      await jest.advanceTimersByTimeAsync(500);

      expect(onRecord.mock.lastCall[0].currentPosition).toBeCloseTo(1500, -1);
      const url = await stopRecording(sound);

      const onEnd = jest.fn();
      sound.addPlaybackEndListener(onEnd);
      await sound.startPlayer(url);
      MockAudio.instances[0]!.duration = Infinity;
      MockAudio.instances[0]!.onended?.();
      expect(onEnd.mock.lastCall[0].duration).toBeCloseTo(1500, -1);
    });

    it('does not give another source the duration of the recording', async () => {
      const sound = createSound();
      const onEnd = jest.fn();
      sound.addPlaybackEndListener(onEnd);

      await sound.startRecorder();
      await jest.advanceTimersByTimeAsync(500);
      await stopRecording(sound);
      await sound.startPlayer('https://example.com/long.mp3');
      MockAudio.instances[0]!.duration = 90;
      MockAudio.instances[0]!.onended?.();

      expect(onEnd).toHaveBeenCalledWith({
        duration: 90_000,
        currentPosition: 90_000,
      });
    });

    it('keeps reporting the position while the duration is unknown', async () => {
      const sound = createSound();
      const onPlayback = jest.fn();
      sound.addPlayBackListener(onPlayback);

      await sound.startPlayer('https://example.com/stream.mp3');
      MockAudio.instances[0]!.duration = NaN;
      MockAudio.instances[0]!.currentTime = 1;
      await jest.advanceTimersByTimeAsync(50);

      expect(onPlayback.mock.calls.length).toBeGreaterThan(1);
      expect(onPlayback).toHaveBeenLastCalledWith({
        isMuted: false,
        duration: 0,
        currentPosition: 1000,
      });
      await sound.stopPlayer();
    });
  });

  describe('metering', () => {
    const installAudioContext = (level: number) => {
      const source = { connect: jest.fn(), disconnect: jest.fn() };
      const context = {
        state: 'running',
        close: jest.fn(async () => {}),
        createMediaStreamSource: jest.fn(() => source),
        createAnalyser: () => ({
          fftSize: 4,
          getFloatTimeDomainData: (samples: Float32Array) =>
            samples.fill(level),
        }),
      };
      (global as any).AudioContext = jest.fn(() => context);
      return { context, source };
    };

    afterEach(() => {
      jest.useRealTimers();
      delete (global as any).AudioContext;
    });

    const readMetering = async (level: number) => {
      jest.useFakeTimers();
      const { source } = installAudioContext(level);
      const sound = createSound();
      const onRecord = jest.fn();
      sound.addRecordBackListener(onRecord);
      await sound.startRecorder(undefined, undefined, true);
      await jest.advanceTimersByTimeAsync(20);
      sound.dispose();
      expect(source.disconnect).toHaveBeenCalledTimes(1);
      return onRecord.mock.lastCall[0].currentMetering;
    };

    it('measures the microphone level in dBFS', async () => {
      expect(await readMetering(0.1)).toBeCloseTo(-20, 3);
    });

    it('reports silence as -160 dB', async () => {
      expect(await readMetering(0)).toBe(-160);
    });

    it('still records when metering is not available', async () => {
      const consoleWarn = jest
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      const sound = createSound();

      await expect(
        sound.startRecorder(undefined, undefined, true)
      ).resolves.toBe('recording_in_progress');

      expect(consoleWarn).toHaveBeenCalled();
      sound.dispose();
      consoleWarn.mockRestore();
    });
  });

  describe('mixAudio', () => {
    const sources: any[] = [];
    const contexts: any[] = [];

    beforeEach(() => {
      sources.length = 0;
      contexts.length = 0;
      (global as any).fetch = jest.fn(async (uri: string) => ({
        ok: uri !== 'missing.mp3',
        status: 404,
        arrayBuffer: async () => new ArrayBuffer(8),
      }));
      (global as any).OfflineAudioContext = class {
        constructor(
          public channels: number,
          public length: number,
          public sampleRate: number
        ) {
          contexts.push(this);
        }
        decodeAudioData = async () => ({ duration: 2 });
        createGain = () => ({ gain: { value: 1 }, connect: jest.fn() });
        createBufferSource = () => {
          const source: any = { start: jest.fn() };
          source.connect = jest.fn((gain) => {
            source.gain = gain;
            return gain;
          });
          sources.push(source);
          return source;
        };
        startRendering = async () => ({
          length: 2,
          sampleRate: 48000,
          getChannelData: (channel: number) =>
            Float32Array.from(channel === 0 ? [0.5, 2] : [-0.5, -2]),
        });
      };
    });

    afterEach(() => {
      delete (global as any).fetch;
      delete (global as any).OfflineAudioContext;
    });

    it('places every track and returns a WAV file', async () => {
      const createObjectURL = jest.spyOn(URL, 'createObjectURL');
      const url = await createSound().mixAudio([
        { uri: 'track.mp3', startMs: 0, volume: 0.6 },
        { uri: 'voice.webm', startMs: 1500, volume: 1 },
      ]);
      expect(url).toMatch(/^blob:/);
      expect(sources.map((s) => s.start.mock.calls[0][0])).toEqual([0, 1.5]);
      expect(sources.map((s) => s.gain.gain.value)).toEqual([0.6, 1]);
      // Up to the end of the last track: 1.5 s + 2 s
      expect(contexts.at(-1)).toMatchObject({ channels: 2, length: 168000 });

      const blob = createObjectURL.mock.lastCall![0] as Blob;
      expect(blob.type).toBe('audio/wav');
      const wav = Buffer.from(await blob.arrayBuffer());
      expect(wav).toHaveLength(44 + 2 * 4);
      expect(wav.toString('latin1', 0, 4)).toBe('RIFF');
      expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
      expect(wav.toString('latin1', 8, 16)).toBe('WAVEfmt ');
      expect(wav.readUInt16LE(20)).toBe(1); // PCM
      expect(wav.readUInt16LE(22)).toBe(2); // Channels
      expect(wav.readUInt32LE(24)).toBe(48000);
      expect(wav.readUInt32LE(28)).toBe(48000 * 4);
      expect(wav.readUInt16LE(32)).toBe(4);
      expect(wav.readUInt16LE(34)).toBe(16);
      expect(wav.toString('latin1', 36, 40)).toBe('data');
      expect(wav.readUInt32LE(40)).toBe(8);
      // Left and right of both frames; the second frame is too loud
      const samples = [0, 1, 2, 3].map((i) => wav.readInt16LE(44 + i * 2));
      expect(samples[0]! / 32768).toBeCloseTo(0.5, 3);
      expect(samples[1]! / 32768).toBeCloseTo(-0.5, 3);
      expect(samples[2]! / 32768).toBeCloseTo(1, 3);
      expect(samples[3]! / 32768).toBeCloseTo(-1, 3);
      createObjectURL.mockRestore();
    });

    it.each([
      ['no tracks', [], 'No tracks to mix'],
      [
        'a negative start',
        [{ uri: 'a.mp3', startMs: -1, volume: 1 }],
        'Invalid startMs: -1',
      ],
      [
        'a volume above 1',
        [{ uri: 'a.mp3', startMs: 0, volume: 2 }],
        'Invalid volume: 2',
      ],
      [
        'a missing file',
        [{ uri: 'missing.mp3', startMs: 0, volume: 1 }],
        'HTTP status 404',
      ],
    ])('rejects %s', async (_, tracks, message) => {
      await expect(createSound().mixAudio(tracks)).rejects.toThrow(message);
    });
  });

  describe('record data', () => {
    const nodes: any[] = [];
    let addModule: jest.Mock;

    beforeEach(() => {
      nodes.length = 0;
      addModule = jest.fn(async () => {});
      (global as any).AudioContext = jest.fn(() => ({
        state: 'running',
        sampleRate: 48000,
        destination: {},
        audioWorklet: { addModule },
        close: jest.fn(async () => {}),
        createMediaStreamSource: () => ({
          connect: jest.fn(),
          disconnect: jest.fn(),
        }),
      }));
      (global as any).AudioWorkletNode = class {
        port: any = { postMessage: jest.fn() };
        connect = jest.fn();
        disconnect = jest.fn();
        constructor() {
          nodes.push(this);
        }
        send(...values: number[]) {
          this.port.onmessage?.({ data: Float32Array.from(values) });
        }
      };
    });

    afterEach(() => {
      delete (global as any).AudioContext;
      delete (global as any).AudioWorkletNode;
    });

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('sends the samples of a running recording only', async () => {
      const sound = createSound();
      const onData = jest.fn();
      sound.addRecordDataListener(onData);
      await sound.startRecorder();
      await flush();

      nodes[0].send(0.5, -0.5);
      expect(onData).toHaveBeenCalledTimes(1);
      const { samples, sampleRate } = onData.mock.calls[0][0];
      expect(sampleRate).toBe(48000);
      expect([...new Float32Array(samples)]).toEqual([0.5, -0.5]);

      await sound.pauseRecorder();
      nodes[0].send(1);
      expect(onData).toHaveBeenCalledTimes(1);
      await sound.resumeRecorder();
      await flush();
      // Read before or during the pause
      nodes[0].send(1);
      expect(onData).toHaveBeenCalledTimes(1);
      nodes[1].send(1);
      expect(onData).toHaveBeenCalledTimes(2);

      await sound.stopRecorder();
      nodes[1].send(1);
      expect(onData).toHaveBeenCalledTimes(2);
      for (const node of nodes) {
        expect(node.disconnect).toHaveBeenCalled();
        expect(node.port.postMessage).toHaveBeenCalledWith('stop');
      }
      sound.dispose();
    });

    it('sends nothing to a listener added after the start', async () => {
      const sound = createSound();
      const starting = sound.startRecorder();
      sound.addRecordDataListener(jest.fn());
      await starting;
      await sound.pauseRecorder();
      await sound.resumeRecorder();
      await flush();
      expect(nodes).toHaveLength(0);
      sound.dispose();
    });

    it('stops when the listener is removed', async () => {
      const sound = createSound();
      const onData = jest.fn();
      sound.addRecordDataListener(onData);
      await sound.startRecorder();
      await flush();
      sound.removeRecordDataListener();
      nodes[0].send(1);
      expect(onData).not.toHaveBeenCalled();
      sound.dispose();
    });

    it('starts no capture without a listener or after a quick stop', async () => {
      const sound = createSound();
      await sound.startRecorder();
      await sound.stopRecorder();
      await flush();
      expect(addModule).not.toHaveBeenCalled();

      sound.addRecordDataListener(jest.fn());
      await sound.startRecorder();
      await sound.stopRecorder();
      await flush();
      expect(nodes).toHaveLength(0);
      sound.dispose();
    });

    it('still records when the samples are not available', async () => {
      const consoleWarn = jest
        .spyOn(console, 'warn')
        .mockImplementation(() => undefined);
      addModule.mockRejectedValue(new Error('blocked'));
      const sound = createSound();
      sound.addRecordDataListener(jest.fn());
      await expect(sound.startRecorder()).resolves.toBe(
        'recording_in_progress'
      );
      await flush();
      expect(consoleWarn).toHaveBeenCalled();
      await expect(sound.stopRecorder()).resolves.toMatch(/^blob:/);
      sound.dispose();
      consoleWarn.mockRestore();
    });
  });

  describe('playback end position', () => {
    let audio: MockAudio;
    let sound: ReturnType<typeof createSound>;
    const onEnd = jest.fn();

    // Moves the clock and the playing audio together.
    const play = (ms: number) => {
      for (let i = 0; i < ms; i++) {
        if (!audio.paused) audio.currentTime += audio.playbackRate / 1000;
        jest.advanceTimersByTime(1);
      }
    };

    beforeEach(async () => {
      jest.useFakeTimers();
      sound = createSound();
      sound.setSubscriptionDuration(5);
      sound.addPlaybackEndListener(onEnd);
      await sound.startPlayer('https://example.com/a.mp3');
      audio = MockAudio.instances[0]!;
    });

    afterEach(() => {
      sound.dispose();
      jest.useRealTimers();
    });

    const endedAt = () => onEnd.mock.calls.map(([e]) => e.currentPosition);

    it('pauses there, then plays on when resumed', async () => {
      await sound.setPlaybackEndPosition(300);
      play(290);
      expect(audio.paused).toBe(false);
      play(20);
      expect(audio.paused).toBe(true);
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(endedAt()[0]).toBeGreaterThanOrEqual(300);
      expect(endedAt()[0]).toBeLessThan(303);
      expect(onEnd.mock.calls[0][0].duration).toBe(2000);

      await sound.resumePlayer();
      play(500);
      expect(audio.paused).toBe(false);
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('stops there again after seeking back', async () => {
      await sound.setPlaybackEndPosition(300);
      play(310);
      await sound.seekToPlayer(100);
      await sound.resumePlayer();
      play(190);
      expect(audio.paused).toBe(false);
      play(20);
      expect(audio.paused).toBe(true);
      expect(onEnd).toHaveBeenCalledTimes(2);
    });

    it('follows pauses, speed changes and stalled loading', async () => {
      await sound.setPlaybackEndPosition(600);
      play(100);
      await sound.pausePlayer();
      play(1000);
      await sound.resumePlayer();
      await sound.setPlaybackSpeed(2);
      play(240);
      expect(audio.paused).toBe(false);
      jest.advanceTimersByTime(1000); // the audio does not move
      expect(audio.paused).toBe(false);
      play(15);
      expect(audio.paused).toBe(true);
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it('is removed by 0 and by a new track', async () => {
      await sound.setPlaybackEndPosition(300);
      await sound.setPlaybackEndPosition(0);
      play(400);
      await sound.setPlaybackEndPosition(Infinity);
      play(100);
      expect(audio.paused).toBe(false);

      await sound.setPlaybackEndPosition(600);
      await sound.startPlayer('https://example.com/b.mp3');
      audio = MockAudio.instances[1]!;
      play(700);
      expect(audio.paused).toBe(false);
      expect(onEnd).not.toHaveBeenCalled();
    });

    it('does not stop a track that is already past it', async () => {
      play(500);
      await sound.setPlaybackEndPosition(300);
      play(100);
      expect(audio.paused).toBe(false);
    });

    it('rejects without a track', async () => {
      await sound.stopPlayer();
      await expect(sound.setPlaybackEndPosition(300)).rejects.toThrow(
        'No active playback'
      );
    });
  });

  describe('playback requests', () => {
    let revoke: jest.SpyInstance;
    const respond = (overrides = {}) => ({
      ok: true,
      status: 200,
      blob: async () => new Blob(['audio']),
      ...overrides,
    });

    beforeEach(() => {
      revoke = jest.spyOn(URL, 'revokeObjectURL');
      (global as any).fetch = jest.fn(async () => respond());
    });

    afterEach(() => {
      revoke.mockRestore();
    });

    const headers = { Authorization: 'Bearer token' };

    it('keeps fetched audio playable until the next one or dispose()', async () => {
      const sound = createSound();
      const url = await sound.startPlayer('https://example.com/a.mp3', headers);

      expect(fetch).toHaveBeenCalledWith(
        'https://example.com/a.mp3',
        expect.objectContaining({ headers })
      );
      await sound.startPlayer(url);
      expect(MockAudio.instances[1]!.src).toBe(url);
      await sound.stopPlayer();
      expect(revoke).not.toHaveBeenCalled();

      await sound.startPlayer('https://example.com/b.mp3', headers);
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith(url);
      sound.dispose();
      expect(revoke).toHaveBeenCalledTimes(2);
    });

    it('silences a start whose replacement fails', async () => {
      const consoleError = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      const sound = createSound();
      const first = sound.startPlayer('https://example.com/a.mp3');
      first.catch(() => {});
      // Its play() has not settled yet
      const audio = MockAudio.instances[0]!;
      expect(audio.paused).toBe(false);
      (fetch as jest.Mock).mockResolvedValueOnce(
        respond({ ok: false, status: 403 })
      );

      const second = sound.startPlayer('https://example.com/b.mp3', headers);

      await expect(first).rejects.toThrow('Player start was superseded');
      await expect(second).rejects.toThrow('HTTP status 403');
      expect(audio.paused).toBe(true);
      expect(audio.onended).toBeNull();
      consoleError.mockRestore();
    });

    it('rejects an error response instead of playing it', async () => {
      const consoleError = jest
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      (fetch as jest.Mock).mockResolvedValueOnce(
        respond({ ok: false, status: 403 })
      );
      const sound = createSound();

      await expect(
        sound.startPlayer('https://example.com/a.mp3', headers)
      ).rejects.toThrow('HTTP status 403');

      expect(MockAudio.instances).toHaveLength(0);
      consoleError.mockRestore();
    });

    it.each(['stopPlayer', 'dispose'] as const)(
      'rejects a start that is still loading as soon as %s() runs',
      async (method) => {
        let finishFetch: (value: unknown) => void = () => {};
        (fetch as jest.Mock).mockReturnValueOnce(
          new Promise((resolve) => {
            finishFetch = resolve;
          })
        );
        const sound = createSound();

        const started = sound.startPlayer('https://example.com/a.mp3', headers);
        sound[method]();

        await expect(started).rejects.toThrow('Player start was superseded');
        expect((fetch as jest.Mock).mock.calls[0][1].signal.aborted).toBe(true);
        finishFetch(respond());
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(MockAudio.instances).toHaveLength(0);
      }
    );

    it('stops sending events after dispose', async () => {
      const sound = createSound();
      const onEnd = jest.fn();
      sound.addPlaybackEndListener(onEnd);
      await sound.startPlayer('https://example.com/a.mp3');
      const { onended } = MockAudio.instances[0]!;

      sound.dispose();
      onended?.();

      expect(MockAudio.instances[0]!.paused).toBe(true);
      expect(onEnd).not.toHaveBeenCalled();
    });
  });

  it('formats an unknown time as zero', () => {
    const sound = createSound();

    expect(sound.mmss(NaN)).toBe('00:00');
    expect(sound.mmssss(Infinity)).toBe('00:00:00');
  });

  it('creates independent web instances', () => {
    const first = createSound();
    const second = createSound();

    expect(first).not.toBe(second);
    expect(first.name).toBe('Sound');
    expect(first.equals(first)).toBe(true);
    expect(first.equals(second)).toBe(false);
  });
});

describe('web hooks', () => {
  it('create the web implementation instead of the Nitro HybridObject', () => {
    const ref: { current: ReturnType<typeof createSound> | null } = {
      current: null,
    };

    const sound = ensureSoundActivation(ref);

    expect(sound.constructor).toBe(createSound().constructor);
    expect(ref.current).toBe(sound);
    expect(NitroModules.createHybridObject).not.toHaveBeenCalled();
  });
});
