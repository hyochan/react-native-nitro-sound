import { useCallback, useMemo, useState } from 'react';
import { useSoundRecorder } from './useSoundRecorder';
import type { UseSoundRecorderOptions } from './useSoundRecorder';
import type { RecordBackType } from './specs/Sound.nitro';
import { useDisposeGuard } from './utils/useSoundInstance';

export type UseSoundRecorderState = {
  isRecording: boolean;
  isRecordingPaused: boolean; // from pauseRecorder() until resume or stop
  currentPosition: number; // ms
};

export type UseSoundRecorderWithStates = ReturnType<typeof useSoundRecorder> & {
  state: UseSoundRecorderState;
};

export function useSoundRecorderWithStates(
  options: UseSoundRecorderOptions = {}
): UseSoundRecorderWithStates {
  const [state, setState] = useState<UseSoundRecorderState>({
    isRecording: false,
    isRecordingPaused: false,
    currentPosition: 0,
  });

  const base = useSoundRecorder({
    ...options,
    onRecord: (e: RecordBackType & { ended?: boolean }) => {
      options.onRecord?.(e);
      setState((s) => ({
        ...s,
        isRecording: e.isRecording ?? true,
        currentPosition: e.currentPosition ?? s.currentPosition,
      }));
      if (e.ended) {
        setState((s) => ({
          ...s,
          isRecording: false,
          isRecordingPaused: false,
        }));
      }
    },
  });

  const {
    startRecorder: startBase,
    pauseRecorder: pauseBase,
    resumeRecorder: resumeBase,
    stopRecorder: stopBase,
    dispose: disposeBase,
  } = base;
  const { settle, invalidate } = useDisposeGuard();

  // A paused recording sends no events, so the controls report the pause.
  const startRecorder = useCallback<typeof startBase>(
    async (...args) =>
      settle(startBase(...args), () =>
        setState((s) => ({ ...s, isRecording: true, isRecordingPaused: false }))
      ),
    [settle, startBase]
  );
  const pauseRecorder = useCallback<typeof pauseBase>(
    async () =>
      settle(pauseBase(), () =>
        setState((s) => ({ ...s, isRecordingPaused: true }))
      ),
    [pauseBase, settle]
  );
  const resumeRecorder = useCallback<typeof resumeBase>(
    async () =>
      settle(resumeBase(), () =>
        setState((s) => ({ ...s, isRecordingPaused: false }))
      ),
    [resumeBase, settle]
  );

  const stopRecorder = useCallback<typeof stopBase>(async () => {
    // No recorder is left after a failed stop either.
    const clearFlags = () =>
      setState((s) => ({ ...s, isRecording: false, isRecordingPaused: false }));
    return settle(stopBase(), clearFlags, clearFlags);
  }, [settle, stopBase]);

  // A disposed instance sends no more events, so nothing else clears the flags.
  const dispose = useCallback(() => {
    invalidate();
    disposeBase();
    setState((s) => ({ ...s, isRecording: false, isRecordingPaused: false }));
  }, [disposeBase, invalidate]);

  // A progress update can still arrive just after a pause, so the pause decides.
  const reportedState = useMemo(
    () => ({
      ...state,
      isRecording: state.isRecording && !state.isRecordingPaused,
    }),
    [state]
  );

  return useMemo(
    () => ({
      ...base,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      dispose,
      state: reportedState,
    }),
    [
      base,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      dispose,
      reportedState,
    ]
  );
}

// Alias
export { useSoundRecorderWithStates as useAudioRecorderWithStates };
