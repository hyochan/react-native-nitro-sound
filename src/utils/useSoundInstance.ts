import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import type { Sound as SoundType } from '../specs/Sound.nitro';
import { ensureSoundActivation } from './sound';

// Always holds the value from the latest render, for callbacks that native code
// keeps for as long as the component is mounted.
export function useLatest<T>(value: T): MutableRefObject<T> {
  const ref = useRef(value);
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

export type DisposeGuard = {
  // Waits for a control, then runs its state update unless dispose() ran
  // meanwhile. The result belongs to the disposed instance then, although the
  // call itself may have succeeded. onError does the same for a rejected call,
  // before the rejection reaches the caller.
  settle: <T>(
    call: Promise<T>,
    update: () => void,
    onError?: () => void
  ) => Promise<T>;
  invalidate: () => void;
};

export function useDisposeGuard(): DisposeGuard {
  const disposals = useRef(0);
  return useMemo(
    () => ({
      settle: async (call, update, onError) => {
        const before = disposals.current;
        try {
          await call;
        } catch (error) {
          if (before === disposals.current) onError?.();
          throw error;
        }
        if (before === disposals.current) update();
        return call;
      },
      invalidate: () => {
        disposals.current++;
      },
    }),
    []
  );
}

export type UseSoundInstanceOptions = {
  subscriptionDuration?: number;
  autoDispose: boolean;
  // Both must be stable: they run when an instance is created or dropped, not
  // on every render. An event can already be on its way when dispose() runs, so
  // the listeners must ignore it once isCurrent() is false.
  addListeners: (sound: SoundType, isCurrent: () => boolean) => void;
  removeListeners: (sound: SoundType) => void;
};

export type SoundInstance = {
  sound: SoundType;
  getSound: () => SoundType;
  dispose: () => void;
};

// Owns the Sound a hook controls. dispose() drops it, and so does React Strict
// Mode when it re-runs effects, so every new instance gets the listeners and
// the subscription duration again.
export function useSoundInstance({
  subscriptionDuration,
  autoDispose,
  addListeners,
  removeListeners,
}: UseSoundInstanceOptions): SoundInstance {
  const soundRef = useRef<SoundType | null>(null);
  const isMountedRef = useRef(false);
  const [sound, setSound] = useState(() => ensureSoundActivation(soundRef));
  const subscriptionDurationRef = useLatest(subscriptionDuration);
  const autoDisposeRef = useLatest(autoDispose);

  const connect = useCallback(
    (next: SoundType) => {
      if (subscriptionDurationRef.current != null) {
        next.setSubscriptionDuration(subscriptionDurationRef.current);
      }
      addListeners(next, () => soundRef.current === next);
    },
    [addListeners, subscriptionDurationRef]
  );

  const getSound = useCallback(() => {
    if (soundRef.current) return soundRef.current;
    const next = ensureSoundActivation(soundRef);
    if (isMountedRef.current) {
      connect(next);
      // Deferred, because a component may call mmss() while it renders.
      queueMicrotask(() => {
        if (soundRef.current === next) setSound(next);
      });
    }
    return next;
  }, [connect]);

  const dispose = useCallback(() => {
    try {
      soundRef.current?.dispose();
    } catch {}
    soundRef.current = null;
  }, []);

  const release = useCallback(() => {
    if (soundRef.current) {
      try {
        removeListeners(soundRef.current);
      } catch {}
    }
    if (autoDisposeRef.current) dispose();
  }, [autoDisposeRef, dispose, removeListeners]);

  useEffect(() => {
    if (subscriptionDuration != null) {
      soundRef.current?.setSubscriptionDuration(subscriptionDuration);
    }
  }, [subscriptionDuration]);

  useEffect(() => {
    isMountedRef.current = true;
    const current = ensureSoundActivation(soundRef);
    connect(current);
    setSound(current);

    return () => {
      isMountedRef.current = false;
      release();
    };
  }, [connect, release]);

  return { sound, getSound, dispose };
}
