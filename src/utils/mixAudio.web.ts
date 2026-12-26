import type { AudioMixTrack } from '../specs/Sound.nitro';

const SAMPLE_RATE = 48000;

const writeText = (view: DataView, offset: number, text: string) => {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
};

// Browsers have no AAC encoder that works everywhere, so the mix is 16-bit WAV.
const encodeWav = (audio: AudioBuffer): Blob => {
  const left = audio.getChannelData(0);
  const right = audio.getChannelData(1);
  const dataSize = audio.length * 4;
  const view = new DataView(new ArrayBuffer(44 + dataSize));
  writeText(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeText(view, 8, 'WAVEfmt ');
  view.setUint32(16, 16, true); // size of the format block
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 2, true); // channels
  view.setUint32(24, audio.sampleRate, true);
  view.setUint32(28, audio.sampleRate * 4, true); // bytes per second
  view.setUint16(32, 4, true); // bytes per frame
  view.setUint16(34, 16, true); // bits per sample
  writeText(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  const toInt16 = (value: number) => Math.max(-1, Math.min(1, value)) * 32767;
  for (let i = 0; i < audio.length; i++) {
    view.setInt16(44 + i * 4, toInt16(left[i]!), true);
    view.setInt16(46 + i * 4, toInt16(right[i]!), true);
  }
  return new Blob([view], { type: 'audio/wav' });
};

// Mixes the tracks and returns a blob URL.
export async function mixAudio(tracks: AudioMixTrack[]): Promise<string> {
  // Only decodes, which also converts each track to the sample rate
  const decoder = new OfflineAudioContext(1, 1, SAMPLE_RATE);
  const decoded = await Promise.all(
    tracks.map(async ({ uri }) => {
      const response = await fetch(uri);
      if (!response.ok) {
        throw new Error(`Server responded with HTTP status ${response.status}`);
      }
      return decoder.decodeAudioData(await response.arrayBuffer());
    })
  );

  const seconds = Math.max(
    ...decoded.map((audio, i) => tracks[i]!.startMs / 1000 + audio.duration)
  );
  const context = new OfflineAudioContext(
    2,
    Math.max(1, Math.ceil(seconds * SAMPLE_RATE)),
    SAMPLE_RATE
  );
  decoded.forEach((audio, i) => {
    const source = context.createBufferSource();
    const gain = context.createGain();
    source.buffer = audio;
    gain.gain.value = tracks[i]!.volume;
    source.connect(gain).connect(context.destination);
    source.start(tracks[i]!.startMs / 1000);
  });
  return URL.createObjectURL(encodeWav(await context.startRendering()));
}
