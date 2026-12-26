import { useCallback, useMemo, useState } from 'react';
import type {
  Sound as SoundType,
  PlayBackType,
  RecordBackType,
} from './specs/Sound.nitro';
import {
  useDisposeGuard,
  useLatest,
  useSoundInstance,
} from './utils/useSoundInstance';

export type UseSoundOptions = {
  subscriptionDuration?: number; // seconds (aligns with native API)
  autoDispose?: boolean; // default true, dispose on unmount
  // Optional listeners (forward native events to the app)
  onRecord?: (e: RecordBackType & { ended?: boolean }) => void;
  onPlayback?: (e: PlayBackType & { ended?: boolean }) => void;
  onPlaybackEnd?: (e: { duration: number; currentPosition: number }) => void;
};

export type UseSoundState = {
  isRecording: boolean;
  isRecordingPaused: boolean; // from pauseRecorder() until resume or stop
  isPlaying: boolean;
  duration: number; // ms
  currentPosition: number; // ms
};

export type UseSound = {
  sound: SoundType;
  state: UseSoundState;
  // Recording
  startRecorder: SoundType['startRecorder'];
  pauseRecorder: SoundType['pauseRecorder'];
  resumeRecorder: SoundType['resumeRecorder'];
  stopRecorder: SoundType['stopRecorder'];
  // Playback
  startPlayer: SoundType['startPlayer'];
  pausePlayer: SoundType['pausePlayer'];
  resumePlayer: SoundType['resumePlayer'];
  stopPlayer: SoundType['stopPlayer'];
  seekToPlayer: SoundType['seekToPlayer'];
  setVolume: SoundType['setVolume'];
  setPlaybackSpeed: SoundType['setPlaybackSpeed'];
  setPlaybackEndPosition: SoundType['setPlaybackEndPosition'];
  // Utils
  mmss: SoundType['mmss'];
  mmssss: SoundType['mmssss'];
  // Lifecycle
  dispose: () => void;
};

export function useSound(options: UseSoundOptions = {}): UseSound {
  const { subscriptionDuration, autoDispose = true } = options;

  const optionsRef = useLatest(options);

  const [state, setState] = useState<UseSoundState>({
    isRecording: false,
    isRecordingPaused: false,
    isPlaying: false,
    duration: 0,
    currentPosition: 0,
  });

  // Forward native events to user callbacks instead of updating React state
  const addListeners = useCallback(
    (target: SoundType, isCurrent: () => boolean) => {
      target.addRecordBackListener((e: RecordBackType) => {
        if (!isCurrent()) return;
        optionsRef.current.onRecord?.({ ...e, ended: e.isRecording === false });
        // Native reports a recording that ended without stopRecorder(), such as
        // one a failed replacement start already stopped on Android.
        if (e.isRecording === false) {
          setState((s) => ({
            ...s,
            isRecording: false,
            isRecordingPaused: false,
          }));
        }
      });

      target.addPlayBackListener((e: PlayBackType) => {
        if (!isCurrent()) return;
        const ended = e.duration > 0 && e.currentPosition >= e.duration;
        optionsRef.current.onPlayback?.({ ...e, ended });
        // Only flip the coarse flag, to reflect the end without spamming renders
        if (ended) {
          setState((s) => (s.isPlaying ? { ...s, isPlaying: false } : s));
        }
      });

      target.addPlaybackEndListener((e) => {
        if (!isCurrent()) return;
        optionsRef.current.onPlayback?.({
          duration: e.duration,
          currentPosition: e.currentPosition,
          ended: true,
        });
        optionsRef.current.onPlaybackEnd?.(e);
        setState((s) => ({ ...s, isPlaying: false }));
      });
    },
    [optionsRef]
  );

  const removeListeners = useCallback((target: SoundType) => {
    target.removeRecordBackListener();
    target.removePlayBackListener();
    target.removePlaybackEndListener();
  }, []);

  const {
    sound,
    getSound,
    dispose: disposeSound,
  } = useSoundInstance({
    subscriptionDuration,
    autoDispose,
    addListeners,
    removeListeners,
  });

  const { settle, invalidate } = useDisposeGuard();

  // A disposed instance sends no more events, so nothing else clears the flags.
  const dispose = useCallback(() => {
    invalidate();
    disposeSound();
    setState((s) => ({
      ...s,
      isRecording: false,
      isRecordingPaused: false,
      isPlaying: false,
    }));
  }, [disposeSound, invalidate]);

  // Controls (wrap to update local state eagerly when appropriate)
  const startRecorder = useCallback<SoundType['startRecorder']>(
    async (...args) => {
      return settle(getSound().startRecorder(...args), () =>
        setState((s) => ({ ...s, isRecording: true, isRecordingPaused: false }))
      );
    },
    [getSound, settle]
  );

  const pauseRecorder = useCallback<SoundType['pauseRecorder']>(async () => {
    return settle(getSound().pauseRecorder(), () =>
      setState((s) => ({ ...s, isRecording: false, isRecordingPaused: true }))
    );
  }, [getSound, settle]);

  const resumeRecorder = useCallback<SoundType['resumeRecorder']>(async () => {
    return settle(getSound().resumeRecorder(), () =>
      setState((s) => ({ ...s, isRecording: true, isRecordingPaused: false }))
    );
  }, [getSound, settle]);

  const stopRecorder = useCallback<SoundType['stopRecorder']>(async () => {
    const clearFlags = () =>
      setState((s) => ({
        ...s,
        isRecording: false,
        isRecordingPaused: false,
      }));
    return settle(
      getSound().stopRecorder(),
      () => {
        clearFlags();
        // Inform consumer that recording ended
        optionsRef.current.onRecord?.({
          isRecording: false,
          currentPosition: 0,
          recordSecs: 0,
          ended: true,
        });
      },
      // No recorder is left after a failed stop either.
      clearFlags
    );
  }, [getSound, optionsRef, settle]);

  const startPlayer = useCallback<SoundType['startPlayer']>(
    async (...args) => {
      return settle(getSound().startPlayer(...args), () =>
        setState((s) => ({ ...s, isPlaying: true }))
      );
    },
    [getSound, settle]
  );

  const pausePlayer = useCallback<SoundType['pausePlayer']>(async () => {
    return settle(getSound().pausePlayer(), () =>
      setState((s) => ({ ...s, isPlaying: false }))
    );
  }, [getSound, settle]);

  const resumePlayer = useCallback<SoundType['resumePlayer']>(async () => {
    return settle(getSound().resumePlayer(), () =>
      setState((s) => ({ ...s, isPlaying: true }))
    );
  }, [getSound, settle]);

  const stopPlayer = useCallback<SoundType['stopPlayer']>(async () => {
    return settle(getSound().stopPlayer(), () =>
      setState((s) => ({ ...s, isPlaying: false, currentPosition: 0 }))
    );
  }, [getSound, settle]);

  const seekToPlayer = useCallback<SoundType['seekToPlayer']>(
    async (time) => {
      return settle(getSound().seekToPlayer(time), () =>
        setState((s) => ({ ...s, currentPosition: time }))
      );
    },
    [getSound, settle]
  );

  const setVolume = useCallback<SoundType['setVolume']>(
    async (v) => {
      return getSound().setVolume(v);
    },
    [getSound]
  );

  const setPlaybackSpeed = useCallback<SoundType['setPlaybackSpeed']>(
    async (sp) => {
      return getSound().setPlaybackSpeed(sp);
    },
    [getSound]
  );

  const setPlaybackEndPosition = useCallback<
    SoundType['setPlaybackEndPosition']
  >(
    async (positionMs) => {
      return getSound().setPlaybackEndPosition(positionMs);
    },
    [getSound]
  );

  const mmss = useCallback<SoundType['mmss']>(
    (secs) => getSound().mmss(secs),
    [getSound]
  );
  const mmssss = useCallback<SoundType['mmssss']>(
    (ms) => getSound().mmssss(ms),
    [getSound]
  );

  return useMemo(
    () => ({
      sound,
      state,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      startPlayer,
      pausePlayer,
      resumePlayer,
      stopPlayer,
      seekToPlayer,
      setVolume,
      setPlaybackSpeed,
      setPlaybackEndPosition,
      mmss,
      mmssss,
      dispose,
    }),
    [
      sound,
      state,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      startPlayer,
      pausePlayer,
      resumePlayer,
      stopPlayer,
      seekToPlayer,
      setVolume,
      setPlaybackSpeed,
      setPlaybackEndPosition,
      mmss,
      mmssss,
      dispose,
    ]
  );
}
