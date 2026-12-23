import { useCallback, useMemo, useState } from 'react';
import { useSoundRecorder } from './useSoundRecorder';
import type { UseSoundRecorderOptions } from './useSoundRecorder';
import type { RecordBackType } from './specs/Sound.nitro';

export type UseSoundRecorderState = {
  isRecording: boolean;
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
        setState((s) => ({ ...s, isRecording: false }));
      }
    },
  });

  // A disposed instance sends no more events, so nothing else clears the flag.
  const { dispose: disposeBase } = base;
  const dispose = useCallback(() => {
    disposeBase();
    setState((s) => ({ ...s, isRecording: false }));
  }, [disposeBase]);

  return useMemo(
    () => ({
      ...base,
      dispose,
      state,
    }),
    [base, dispose, state]
  );
}

// Alias
export { useSoundRecorderWithStates as useAudioRecorderWithStates };
