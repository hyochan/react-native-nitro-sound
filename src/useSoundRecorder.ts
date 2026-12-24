import { useCallback, useMemo } from 'react';
import type { Sound as SoundType, RecordBackType } from './specs/Sound.nitro';
import {
  useDisposeGuard,
  useLatest,
  useSoundInstance,
} from './utils/useSoundInstance';

export type UseSoundRecorderOptions = {
  subscriptionDuration?: number; // seconds
  autoDispose?: boolean; // default true
  onRecord?: (e: RecordBackType & { ended?: boolean }) => void;
};

export type UseSoundRecorder = {
  sound: SoundType;
  // Recording controls
  startRecorder: SoundType['startRecorder'];
  pauseRecorder: SoundType['pauseRecorder'];
  resumeRecorder: SoundType['resumeRecorder'];
  stopRecorder: SoundType['stopRecorder'];
  // Utils
  mmss: SoundType['mmss'];
  mmssss: SoundType['mmssss'];
  // Lifecycle
  dispose: () => void;
};

export function useSoundRecorder(
  options: UseSoundRecorderOptions = {}
): UseSoundRecorder {
  const { subscriptionDuration, autoDispose = true } = options;

  const optionsRef = useLatest(options);

  // Wire native record listener to user callback
  const addListeners = useCallback(
    (target: SoundType, isCurrent: () => boolean) => {
      target.addRecordBackListener((e: RecordBackType) => {
        if (!isCurrent()) return;
        optionsRef.current.onRecord?.({ ...e, ended: e.isRecording === false });
      });
    },
    [optionsRef]
  );

  const removeListeners = useCallback((target: SoundType) => {
    target.removeRecordBackListener();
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
  const dispose = useCallback(() => {
    invalidate();
    disposeSound();
  }, [disposeSound, invalidate]);

  // Controls
  const startRecorder = useCallback<SoundType['startRecorder']>(
    async (...args) => getSound().startRecorder(...args),
    [getSound]
  );
  const pauseRecorder = useCallback<SoundType['pauseRecorder']>(
    async () => getSound().pauseRecorder(),
    [getSound]
  );
  const resumeRecorder = useCallback<SoundType['resumeRecorder']>(
    async () => getSound().resumeRecorder(),
    [getSound]
  );
  const stopRecorder = useCallback<SoundType['stopRecorder']>(async () => {
    const end = () =>
      optionsRef.current.onRecord?.({
        isRecording: false,
        currentPosition: 0,
        recordSecs: 0,
        ended: true,
      });
    // A failed stop has released the recorder too, so the recording is over.
    return settle(getSound().stopRecorder(), end, end);
  }, [getSound, optionsRef, settle]);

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
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      mmss,
      mmssss,
      dispose,
    }),
    [
      sound,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      mmss,
      mmssss,
      dispose,
    ]
  );
}

// Alias with alternative naming preference
export { useSoundRecorder as useAudioRecorder };
