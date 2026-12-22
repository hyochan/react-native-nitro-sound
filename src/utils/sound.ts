import type { MutableRefObject } from 'react';
import type { Sound as SoundType } from '../specs/Sound.nitro';

// Each platform entry registers its own factory. Importing `../index` here
// would load the native entry in web bundlers that do not know `.web.js`.
let createSound: (() => SoundType) | null = null;

export function setSoundFactory(factory: () => SoundType): void {
  createSound = factory;
}

// Ensures a Sound HybridObject exists in the given ref.
// Recreates it if previously disposed (ref.current === null).
export function ensureSoundActivation(
  ref: MutableRefObject<SoundType | null>
): SoundType {
  if (!ref.current) {
    if (!createSound) {
      throw new Error(
        "Import hooks from 'react-native-nitro-sound', not from its internal files."
      );
    }
    ref.current = createSound();
  }
  return ref.current;
}
