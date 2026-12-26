import { useMemo, useState } from 'react';
import type { UseSound, UseSoundOptions } from './useSound';
import { useSound } from './useSound';
import type { PlayBackType, RecordBackType } from './specs/Sound.nitro';
import { useDisposeGuard } from './utils/useSoundInstance';

export type UseSoundWithStatesState = {
  isRecording: boolean;
  isRecordingPaused: boolean; // from pauseRecorder() until resume or stop
  isPlaying: boolean;
  playback: { position: number; duration: number };
  recording: { position: number };
};

export type UseSoundWithStates = Omit<UseSound, 'state'> & {
  state: UseSoundWithStatesState;
};

export function useSoundWithStates(
  options: UseSoundOptions = {}
): UseSoundWithStates {
  const [state, setState] = useState<
    Omit<UseSoundWithStatesState, 'isRecordingPaused'>
  >({
    isRecording: false,
    isPlaying: false,
    playback: { position: 0, duration: 0 },
    recording: { position: 0 },
  });

  const base = useSound({
    ...options,
    onRecord: (e: RecordBackType & { ended?: boolean }) => {
      options.onRecord?.(e);
      setState((s) => ({
        ...s,
        isRecording: e.isRecording ?? true,
        recording: {
          position: e.currentPosition ?? s.recording.position,
        },
      }));
    },
    onPlayback: (e: PlayBackType & { ended?: boolean }) => {
      options.onPlayback?.(e);
      const ended =
        e.ended || (e.duration > 0 && e.currentPosition >= e.duration);
      // The duration is 0 while it is unknown, so it cannot limit the position.
      const position =
        e.duration > 0
          ? Math.min(e.currentPosition, e.duration)
          : e.currentPosition;
      setState((s) => ({
        ...s,
        isPlaying: !ended,
        playback: {
          position,
          duration: e.duration ?? s.playback.duration,
        },
      }));
    },
    onPlaybackEnd: (e) => {
      options.onPlaybackEnd?.(e);
      setState((s) => ({
        ...s,
        isPlaying: false,
        playback: {
          position: e.currentPosition,
          duration: e.duration,
        },
      }));
    },
  });

  const { settle, invalidate } = useDisposeGuard();

  // Wrap base controls to keep local state consistent even if native doesn't emit an event.
  const startRecorder: UseSound['startRecorder'] = useMemo(
    () =>
      async (...args) => {
        return settle(base.startRecorder(...args), () =>
          setState((s) => ({ ...s, isRecording: true }))
        );
      },
    [base, settle]
  );
  const pauseRecorder: UseSound['pauseRecorder'] = useMemo(
    () => async () => {
      return settle(base.pauseRecorder(), () =>
        setState((s) => ({ ...s, isRecording: false }))
      );
    },
    [base, settle]
  );
  const resumeRecorder: UseSound['resumeRecorder'] = useMemo(
    () => async () => {
      return settle(base.resumeRecorder(), () =>
        setState((s) => ({ ...s, isRecording: true }))
      );
    },
    [base, settle]
  );
  const stopRecorder: UseSound['stopRecorder'] = useMemo(
    () => async () => {
      // No recorder is left after a failed stop either.
      const clearFlag = () => setState((s) => ({ ...s, isRecording: false }));
      return settle(base.stopRecorder(), clearFlag, clearFlag);
    },
    [base, settle]
  );
  const startPlayer: UseSound['startPlayer'] = useMemo(
    () =>
      async (...args) => {
        return settle(base.startPlayer(...args), () =>
          setState((s) => ({ ...s, isPlaying: true }))
        );
      },
    [base, settle]
  );
  const pausePlayer: UseSound['pausePlayer'] = useMemo(
    () => async () => {
      return settle(base.pausePlayer(), () =>
        setState((s) => ({ ...s, isPlaying: false }))
      );
    },
    [base, settle]
  );
  const resumePlayer: UseSound['resumePlayer'] = useMemo(
    () => async () => {
      return settle(base.resumePlayer(), () =>
        setState((s) => ({ ...s, isPlaying: true }))
      );
    },
    [base, settle]
  );
  const stopPlayer: UseSound['stopPlayer'] = useMemo(
    () => async () => {
      return settle(base.stopPlayer(), () =>
        setState((s) => ({
          ...s,
          isPlaying: false,
          playback: { position: 0, duration: s.playback.duration },
        }))
      );
    },
    [base, settle]
  );
  const seekToPlayer: UseSound['seekToPlayer'] = useMemo(
    () => async (t) => {
      return settle(base.seekToPlayer(t), () =>
        setState((s) => ({ ...s, playback: { ...s.playback, position: t } }))
      );
    },
    [base, settle]
  );

  const dispose: UseSound['dispose'] = useMemo(
    () => () => {
      invalidate();
      base.dispose();
      setState((s) => ({ ...s, isRecording: false, isPlaying: false }));
    },
    [base, invalidate]
  );

  const { isRecordingPaused } = base.state;
  const stateWithPause = useMemo(
    () => ({ ...state, isRecordingPaused }),
    [state, isRecordingPaused]
  );

  return useMemo(
    () => ({
      ...base,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      startPlayer,
      pausePlayer,
      resumePlayer,
      stopPlayer,
      seekToPlayer,
      dispose,
      state: stateWithPause,
    }),
    [
      base,
      startRecorder,
      pauseRecorder,
      resumeRecorder,
      stopRecorder,
      startPlayer,
      pausePlayer,
      resumePlayer,
      stopPlayer,
      seekToPlayer,
      dispose,
      stateWithPause,
    ]
  );
}
