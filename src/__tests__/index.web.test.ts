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
