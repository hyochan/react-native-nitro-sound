import { StrictMode, act } from 'react';
import { create, type ReactTestRenderer } from 'react-test-renderer';
import type {
  PlayBackType,
  PlaybackEndType,
  RecordBackType,
  Sound as SoundType,
} from '../specs/Sound.nitro';

jest.mock('react-native-nitro-modules', () => ({
  NitroModules: { createHybridObject: jest.fn() },
}));

import { NitroModules } from 'react-native-nitro-modules';
import {
  useSound,
  useSoundRecorder,
  useSoundRecorderWithStates,
  useSoundWithStates,
} from '../index';
import type { UseSoundOptions } from '../useSound';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

class FakeSound {
  static instances: FakeSound[] = [];

  record: ((e: RecordBackType) => void) | null = null;
  playback: ((e: PlayBackType) => void) | null = null;
  playbackEnd: ((e: PlaybackEndType) => void) | null = null;
  setSubscriptionDuration = jest.fn();
  dispose = jest.fn();
  startPlayer = jest.fn(async () => 'started');
  startRecorder = jest.fn(async () => 'file:///recording.m4a');
  pauseRecorder = jest.fn(async () => 'paused');
  resumeRecorder = jest.fn(async () => 'resumed');
  mmss = (secs: number) => `00:0${secs}`;
  stopRecorder = jest.fn(async () => 'file:///recording.m4a');

  constructor() {
    FakeSound.instances.push(this);
  }

  addRecordBackListener(callback: FakeSound['record']) {
    this.record = callback;
  }
  removeRecordBackListener() {
    this.record = null;
  }
  addPlayBackListener(callback: FakeSound['playback']) {
    this.playback = callback;
  }
  removePlayBackListener() {
    this.playback = null;
  }
  addPlaybackEndListener(callback: FakeSound['playbackEnd']) {
    this.playbackEnd = callback;
  }
  removePlaybackEndListener() {
    this.playbackEnd = null;
  }
}

const latest = () => FakeSound.instances[FakeSound.instances.length - 1]!;

function renderHook<P, R>(hook: (props: P) => R, props: P, strict = false) {
  const result = { current: undefined as R };
  const Probe = (probeProps: { value: P }) => {
    result.current = hook(probeProps.value);
    return null;
  };
  const element = (value: P) => {
    const probe = <Probe value={value} />;
    return strict ? <StrictMode>{probe}</StrictMode> : probe;
  };
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(element(props));
  });
  return {
    result,
    rerender: (value: P) => act(() => renderer.update(element(value))),
    unmount: () => act(() => renderer.unmount()),
  };
}

describe('hooks', () => {
  beforeEach(() => {
    FakeSound.instances = [];
    (NitroModules.createHybridObject as jest.Mock).mockImplementation(
      () => new FakeSound() as unknown as SoundType
    );
  });

  it('calls the callbacks from the latest render', async () => {
    const first: UseSoundOptions = {
      onRecord: jest.fn(),
      onPlayback: jest.fn(),
      onPlaybackEnd: jest.fn(),
    };
    const second: UseSoundOptions = {
      onRecord: jest.fn(),
      onPlayback: jest.fn(),
      onPlaybackEnd: jest.fn(),
    };
    const { rerender } = renderHook(useSound, first);
    rerender(second);

    act(() => {
      latest().record?.({ isRecording: true, currentPosition: 10 });
      latest().playback?.({ duration: 100, currentPosition: 10 });
      latest().playbackEnd?.({ duration: 100, currentPosition: 100 });
    });

    expect(first.onRecord).not.toHaveBeenCalled();
    expect(first.onPlayback).not.toHaveBeenCalled();
    expect(first.onPlaybackEnd).not.toHaveBeenCalled();
    expect(second.onRecord).toHaveBeenCalledTimes(1);
    expect(second.onPlayback).toHaveBeenCalledTimes(2);
    expect(second.onPlaybackEnd).toHaveBeenCalledTimes(1);
    expect(FakeSound.instances).toHaveLength(1);
  });

  it('marks playback as stopped once a progress event reaches the end', async () => {
    const { result } = renderHook(useSound, {});
    await act(async () => {
      await result.current.startPlayer('file:///audio.m4a');
    });
    expect(result.current.state.isPlaying).toBe(true);

    act(() => latest().playback?.({ duration: 100, currentPosition: 100 }));

    expect(result.current.state.isPlaying).toBe(false);
  });

  it('reconnects the listeners when a control follows dispose()', async () => {
    const onPlayback = jest.fn();
    const { result } = renderHook(useSound, {
      onPlayback,
      subscriptionDuration: 0.25,
    });
    const disposed = latest();

    act(() => result.current.dispose());
    await act(async () => {
      await result.current.startPlayer('file:///audio.m4a');
    });

    expect(disposed.dispose).toHaveBeenCalledTimes(1);
    expect(latest()).not.toBe(disposed);
    expect(latest().setSubscriptionDuration).toHaveBeenCalledWith(0.25);
    act(() => latest().playback?.({ duration: 100, currentPosition: 10 }));
    expect(onPlayback).toHaveBeenCalledTimes(1);
  });

  it('formats time while another component renders after dispose()', async () => {
    const consoleError = jest
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);
    let controls!: ReturnType<typeof useSound>;
    const Time = () => controls.mmss(1);
    const Player = () => {
      controls = useSound();
      return <Time />;
    };
    let renderer!: ReactTestRenderer;
    act(() => {
      renderer = create(<Player />);
    });

    await act(async () => {
      controls.dispose();
      renderer.update(<Player />);
    });

    expect(consoleError).not.toHaveBeenCalled();
    expect(FakeSound.instances).toHaveLength(2);
    await controls.sound.startPlayer('file:///audio.m4a');
    expect(latest().startPlayer).toHaveBeenCalledTimes(1);
    consoleError.mockRestore();
  });

  it.each([
    ['useSound', useSound],
    ['useSoundWithStates', useSoundWithStates],
    ['useSoundRecorderWithStates', useSoundRecorderWithStates],
  ])('%s shows nothing running after dispose()', async (_name, hook) => {
    const { result } = renderHook(
      hook as (options: UseSoundOptions) => {
        state: { isRecording: boolean; isPlaying?: boolean };
        startRecorder: SoundType['startRecorder'];
        startPlayer?: SoundType['startPlayer'];
        dispose: () => void;
      },
      {}
    );
    await act(async () => {
      await result.current.startRecorder();
      await result.current.startPlayer?.('file:///audio.m4a');
      latest().record?.({ isRecording: true, currentPosition: 10 });
    });
    expect(result.current.state.isRecording).toBe(true);
    expect(result.current.state.isPlaying ?? true).toBe(true);

    // Events that were already on their way when dispose() ran
    const { record, playback } = latest();
    act(() => {
      result.current.dispose();
      record?.({ isRecording: true, currentPosition: 20 });
      playback?.({ duration: 100, currentPosition: 20 });
    });

    expect(result.current.state.isRecording).toBe(false);
    expect(result.current.state.isPlaying ?? false).toBe(false);
  });

  it.each([
    ['useSound', useSound],
    ['useSoundWithStates', useSoundWithStates],
  ])('%s ignores a start that settles after dispose()', async (_name, hook) => {
    const { result } = renderHook(
      hook as (options: UseSoundOptions) => {
        state: { isRecording: boolean; isPlaying: boolean };
        startRecorder: SoundType['startRecorder'];
        startPlayer: SoundType['startPlayer'];
        dispose: () => void;
      },
      {}
    );

    await act(async () => {
      const starts = [
        result.current.startRecorder(),
        result.current.startPlayer('file:///audio.m4a'),
      ];
      result.current.dispose();
      await Promise.all(starts);
    });

    expect(result.current.state.isRecording).toBe(false);
    expect(result.current.state.isPlaying).toBe(false);
  });

  it.each([
    ['useSound', useSound],
    ['useSoundRecorder', useSoundRecorder],
  ])('%s reports a stop only before dispose()', async (_name, hook) => {
    const onRecord = jest.fn();
    const { result } = renderHook(
      hook as (options: UseSoundOptions) => {
        stopRecorder: SoundType['stopRecorder'];
        dispose: () => void;
      },
      { onRecord }
    );

    await act(async () => {
      await result.current.stopRecorder();
    });
    expect(onRecord).toHaveBeenCalledTimes(1);

    await act(async () => {
      const stopped = result.current.stopRecorder();
      result.current.dispose();
      await expect(stopped).resolves.toBe('file:///recording.m4a');
    });
    expect(onRecord).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['useSound', useSound],
    ['useSoundWithStates', useSoundWithStates],
    ['useSoundRecorderWithStates', useSoundRecorderWithStates],
  ] as const)(
    '%s tells a paused recording from a stopped one',
    async (...[, hook]) => {
      const onRecord = jest.fn();
      const { result } = renderHook(hook as typeof useSound, { onRecord });
      const run = (call: () => Promise<unknown>) =>
        act(async () => {
          await call();
        });
      const isPaused = () => result.current.state.isRecordingPaused;
      const isRecording = () => result.current.state.isRecording;
      const pause = async () => {
        await run(() => result.current.startRecorder());
        expect(isRecording()).toBe(true);
        act(() =>
          latest().record?.({ isRecording: true, currentPosition: 10 })
        );
        expect(isPaused()).toBe(false);
        await run(() => result.current.pauseRecorder());
        expect(isPaused()).toBe(true);
        expect(isRecording()).toBe(false);
        // An update that was already on its way.
        act(() =>
          latest().record?.({ isRecording: true, currentPosition: 20 })
        );
        expect(isRecording()).toBe(false);
      };

      await pause();
      await run(() => result.current.resumeRecorder());
      expect(isPaused()).toBe(false);
      expect(isRecording()).toBe(true);

      await pause();
      await run(() => result.current.stopRecorder());
      expect(isPaused()).toBe(false);

      // Native reports a recording that ended without stopRecorder().
      await pause();
      act(() => latest().record?.({ isRecording: false, currentPosition: 10 }));
      expect(isPaused()).toBe(false);

      await pause();
      act(() => result.current.dispose());
      expect(isPaused()).toBe(false);

      // A new start replaces the paused recording.
      await pause();
      await run(() => result.current.startRecorder());
      expect(isPaused()).toBe(false);

      // Native releases the recorder even when stopping it fails.
      await pause();
      onRecord.mockClear();
      latest().stopRecorder.mockRejectedValueOnce(new Error('stop failed'));
      await act(async () => {
        await expect(result.current.stopRecorder()).rejects.toThrow(
          'stop failed'
        );
      });
      expect(isPaused()).toBe(false);
      expect(result.current.state.isRecording).toBe(false);
      // The web also rejects when nothing was recording, so no end is reported.
      expect(onRecord).not.toHaveBeenCalled();

      // A rejected pause leaves the recording as it was.
      await run(() => result.current.startRecorder());
      latest().pauseRecorder.mockRejectedValueOnce(new Error('not recording'));
      await act(async () => {
        await expect(result.current.pauseRecorder()).rejects.toThrow();
      });
      expect(isPaused()).toBe(false);
    }
  );

  it('exposes the live instance under Strict Mode', async () => {
    const { result } = renderHook(useSound, {}, true);
    const live = latest();
    expect(live.dispose).not.toHaveBeenCalled();

    await result.current.sound.startPlayer('file:///audio.m4a');

    expect(live.startPlayer).toHaveBeenCalledTimes(1);
  });

  it('applies a changed subscription duration to the same instance', () => {
    const { rerender } = renderHook(useSound, { subscriptionDuration: 0.1 });
    rerender({ subscriptionDuration: 0.5 });

    expect(FakeSound.instances).toHaveLength(1);
    expect(latest().setSubscriptionDuration).toHaveBeenLastCalledWith(0.5);
  });

  it('disposes on unmount only when autoDispose is on', () => {
    renderHook(useSound, {}).unmount();
    expect(latest().dispose).toHaveBeenCalledTimes(1);
    expect(latest().record).toBeNull();

    const kept = renderHook(useSound, { autoDispose: true });
    kept.rerender({ autoDispose: false });
    expect(latest().dispose).not.toHaveBeenCalled();
    kept.unmount();
    expect(latest().dispose).not.toHaveBeenCalled();
    expect(latest().record).toBeNull();
  });

  it('passes the latest callbacks through the hooks built on useSound', () => {
    const first = jest.fn();
    const second = jest.fn();
    const { result, rerender } = renderHook(useSoundWithStates, {
      onPlayback: first,
    });
    rerender({ onPlayback: second });

    act(() => latest().playback?.({ duration: 100, currentPosition: 40 }));

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    expect(result.current.state).toMatchObject({
      isPlaying: true,
      playback: { position: 40, duration: 100 },
    });
  });

  it('shows the position while the duration is still unknown', () => {
    const { result } = renderHook(useSoundWithStates, {});

    act(() => latest().playback?.({ duration: 0, currentPosition: 40 }));

    expect(result.current.state.playback).toEqual({
      position: 40,
      duration: 0,
    });
  });

  it('reports the end of a recording to the latest recorder callback', async () => {
    const first = jest.fn();
    const second = jest.fn();
    const { result, rerender } = renderHook(useSoundRecorder, {
      onRecord: first,
    });
    const { stopRecorder } = result.current;
    rerender({ onRecord: second });

    expect(result.current.stopRecorder).toBe(stopRecorder);
    await act(async () => {
      await stopRecorder();
    });

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith(
      expect.objectContaining({ isRecording: false, ended: true })
    );
  });
});
