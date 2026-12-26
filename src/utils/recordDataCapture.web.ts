const PROCESSOR = 'nitro-sound-record-data';

// Collects the 128-frame blocks of the audio thread into larger chunks.
const WORKLET = `
registerProcessor('${PROCESSOR}', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Float32Array(2048);
    this.length = 0;
    this.stopped = false;
    this.port.onmessage = () => { this.stopped = true; };
  }
  process([input]) {
    const block = input[0];
    if (block) {
      this.chunk.set(block, this.length);
      this.length += block.length;
      if (this.length >= this.chunk.length) {
        this.port.postMessage(this.chunk);
        this.length = 0;
      }
    }
    return !this.stopped;
  }
});
`;

const loaded = new WeakMap<BaseAudioContext, Promise<void>>();

const loadWorklet = (context: AudioContext): Promise<void> => {
  let promise = loaded.get(context);
  if (!promise) {
    if (!context.audioWorklet) throw new Error('AudioWorklet is missing');
    const url = URL.createObjectURL(
      new Blob([WORKLET], { type: 'text/javascript' })
    );
    promise = context.audioWorklet
      .addModule(url)
      .finally(() => URL.revokeObjectURL(url));
    // A failed load may work the next time
    promise.catch(() => loaded.delete(context));
    loaded.set(context, promise);
  }
  return promise;
};

export type RecordDataCapture = { stop: () => void };

// Sends the samples of a microphone stream until stop() is called.
export function startRecordDataCapture(
  context: AudioContext,
  stream: MediaStream,
  onSamples: (samples: ArrayBuffer) => void
): RecordDataCapture {
  let stopped = false;
  let source: MediaStreamAudioSourceNode | null = null;
  let node: AudioWorkletNode | null = null;

  loadWorklet(context)
    .then(() => {
      if (stopped) return;
      source = context.createMediaStreamSource(stream);
      node = new AudioWorkletNode(context, PROCESSOR);
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        if (!stopped) onSamples(data.buffer as ArrayBuffer);
      };
      source.connect(node);
      // Its output is silent, but browsers may skip a node that leads nowhere
      node.connect(context.destination);
    })
    .catch((error) => console.warn('Record data is not available:', error));

  return {
    stop: () => {
      stopped = true;
      source?.disconnect();
      node?.disconnect();
      if (node) {
        node.port.onmessage = null;
        // Without this the audio thread keeps running the processor
        node.port.postMessage('stop');
      }
    },
  };
}
