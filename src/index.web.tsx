import type {
  Sound as SoundType,
  AudioSet,
  AudioMixTrack,
  RecordBackType,
  RecordDataType,
  PlayBackType,
  PlaybackEndType,
} from './specs/Sound.nitro';
import { mixAudio } from './utils/mixAudio.web';
import { startRecordDataCapture } from './utils/recordDataCapture.web';
import type { RecordDataCapture } from './utils/recordDataCapture.web';
import { setSoundFactory } from './utils/sound';

export * from './specs/Sound.nitro';

type Meter = {
  source: MediaStreamAudioSourceNode;
  analyser: AnalyserNode;
  samples: Float32Array<ArrayBuffer>;
};

// One recording owns its recorder, microphone stream and captured data.
type RecordingSession = {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  meter: Meter | null;
  dataCapture: RecordDataCapture | null;
  // Whether it started with a record data listener that is still there
  sendsData: boolean;
  // Time recorded before the latest resume, and when that resume (or the
  // start) happened. Paused time counts in neither.
  recordedMs: number;
  runningSince: number | null;
};

const SILENCE_DB = -160;

// Browsers report no duration (Infinity) for a recording they just made, so
// remember it by its blob URL, for any instance that plays it.
const recordedDurations = new Map<string, number>();

const releaseStream = (stream: MediaStream): void => {
  stream.getTracks().forEach((track) => track.stop());
};

const releaseSession = (session: RecordingSession): void => {
  const { stream, meter, dataCapture } = session;
  meter?.source.disconnect();
  dataCapture?.stop();
  releaseStream(stream);
};

const getRecordedMs = (session: RecordingSession): number =>
  session.runningSince === null
    ? session.recordedMs
    : session.recordedMs + performance.now() - session.runningSince;

type PendingPlayback = {
  controller: AbortController;
  silence: () => void;
};

const SUPERSEDED_MESSAGE = 'Player start was superseded';

const assertNotSuperseded = ({ controller }: PendingPlayback): void => {
  if (controller.signal.aborted) throw new Error(SUPERSEDED_MESSAGE);
};

const rejectWhenSuperseded = ({ controller }: PendingPlayback) =>
  new Promise<never>((_resolve, reject) => {
    controller.signal.addEventListener('abort', () =>
      reject(new Error(SUPERSEDED_MESSAGE))
    );
  });

class SoundWebImpl implements SoundType {
  private recording: RecordingSession | null = null;
  // Changes on every start and on dispose, so a late microphone grant can tell
  // that its request is no longer wanted.
  private recordingRequest: number = 0;
  private pendingStop: Promise<void> | null = null;
  private audioContext: AudioContext | null = null;
  private audio: HTMLAudioElement | null = null;
  // The start that has not settled yet. A later start, stop or dispose aborts
  // it, which also silences the audio it had begun to play.
  private pendingPlayback: PendingPlayback | null = null;
  // Made here for audio fetched with headers. startPlayer() returns it, so it
  // stays valid until the next such audio or dispose().
  private fetchedAudioUrl: string | null = null;
  private recordBackListener: ((recordingMeta: RecordBackType) => void) | null =
    null;
  private recordDataListener: ((data: RecordDataType) => void) | null = null;
  private playBackListener: ((playbackMeta: PlayBackType) => void) | null =
    null;
  private playbackEndListener:
    ((playbackEndMeta: PlaybackEndType) => void) | null = null;
  private recordingInterval: NodeJS.Timeout | null = null;
  private playbackInterval: NodeJS.Timeout | null = null;
  // Where the current track pauses on its own (ms), or null.
  private endPosition: number | null = null;
  // Set once playback paused there, so resuming plays on. A seek re-arms it.
  private endPositionReached: boolean = false;
  private endPositionTimeout: ReturnType<typeof setTimeout> | null = null;
  private subscriptionDuration: number = 10; // Default 10ms for faster updates
  private currentVolume: number = 1.0;
  private recordingUrl: string | null = null;

  // Recording methods
  async startRecorder(
    _uri?: string,
    audioSets?: AudioSet,
    meteringEnabled?: boolean
  ): Promise<string> {
    const request = ++this.recordingRequest;
    // A listener added while this start waits is for the next recording
    const hadDataListener = this.recordDataListener !== null;
    let stream: MediaStream | null = null;

    try {
      // Get user media
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: audioSets?.AudioChannels || 1,
          sampleRate: audioSets?.AudioSamplingRate || 44100,
          echoCancellation: true,
          noiseSuppression: true,
        },
      });

      // Report the previous stop first, so callers that track state from these
      // results do not mark the new recording as stopped
      if (this.pendingStop) await this.pendingStop;

      if (request !== this.recordingRequest) {
        throw new Error('Recording was cancelled');
      }

      // Create MediaRecorder
      const options: MediaRecorderOptions = {
        mimeType: this.getMimeType(audioSets),
        audioBitsPerSecond: audioSets?.AudioEncodingBitRate || 128000,
      };

      const recorder = new MediaRecorder(stream, options);
      const chunks: Blob[] = [];

      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) {
          chunks.push(event.data);
        }
      };

      // Start recording with timeslice to get more accurate chunks
      recorder.start(100); // Capture data every 100ms

      // The new recording replaces any recording still in progress
      this.discardRecording();
      const sendsData = hadDataListener && this.recordDataListener !== null;
      this.recording = {
        recorder,
        stream,
        chunks,
        meter: meteringEnabled ? this.createMeter(stream) : null,
        dataCapture: sendsData ? this.createDataCapture(stream) : null,
        sendsData,
        recordedMs: 0,
        runningSince: performance.now(),
      };

      // Start progress updates
      this.startRecordingProgress();

      // Return a placeholder until recording is stopped
      return 'recording_in_progress';
    } catch (error) {
      if (stream) releaseStream(stream);
      // A cancelled request is expected, so only report real failures
      if (request === this.recordingRequest) {
        console.error('Failed to start recording:', error);
      }
      throw new Error(`Failed to start recording: ${error}`);
    }
  }

  async pauseRecorder(): Promise<string> {
    if (this.recording?.recorder.state === 'recording') {
      this.recording.recorder.pause();
      // The microphone stays on while the recording is paused
      this.recording.dataCapture?.stop();
      this.recording.dataCapture = null;
      this.recording.recordedMs = getRecordedMs(this.recording);
      this.recording.runningSince = null;
      this.stopRecordingProgress();
      return 'paused';
    }
    throw new Error('No active recording to pause');
  }

  async resumeRecorder(): Promise<string> {
    if (this.recording?.recorder.state === 'paused') {
      this.recording.recorder.resume();
      if (this.recording.sendsData) {
        this.recording.dataCapture = this.createDataCapture(
          this.recording.stream
        );
      }
      this.recording.runningSince = performance.now();
      this.startRecordingProgress();
      return 'resumed';
    }
    throw new Error('No paused recording to resume');
  }

  async stopRecorder(): Promise<string> {
    const session = this.recording;
    if (session) {
      const { recorder, chunks } = session;
      this.recording = null;
      this.stopRecordingProgress();

      // Measured before stopping, which takes a moment
      const recordedMs = getRecordedMs(session);

      let markStopped = () => {};
      this.pendingStop = new Promise((resolve) => {
        markStopped = resolve;
      });

      return new Promise((resolve) => {
        const finish = () => {
          const url = URL.createObjectURL(
            new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
          );
          this.recordingUrl = url;
          recordedDurations.set(url, recordedMs);
          releaseSession(session);
          resolve(url);
          // Let the caller handle this result before a waiting start continues
          setTimeout(() => {
            this.pendingStop = null;
            markStopped();
          }, 0);
        };

        if (recorder.state === 'inactive') {
          // The browser already ended it, for example when the mic was removed
          finish();
        } else {
          recorder.onstop = finish;
          recorder.stop();
        }
      });
    }
    throw new Error('No active recording to stop');
  }

  // Playback methods
  async startPlayer(
    uri?: string,
    httpHeaders?: Record<string, string>
  ): Promise<string> {
    this.supersedePlayback();
    const pending: PendingPlayback = {
      controller: new AbortController(),
      silence: () => {},
    };
    this.pendingPlayback = pending;

    try {
      return await Promise.race([
        rejectWhenSuperseded(pending),
        this.loadPlayback(pending, uri, httpHeaders),
      ]);
    } catch (error) {
      // A later start or stop is expected, so only report real failures
      assertNotSuperseded(pending);
      console.error('Failed to start playback:', error);
      throw new Error(`Failed to start playback: ${error}`);
    } finally {
      if (this.pendingPlayback === pending) this.pendingPlayback = null;
    }
  }

  private async loadPlayback(
    pending: PendingPlayback,
    uri?: string,
    httpHeaders?: Record<string, string>
  ): Promise<string> {
    // Determine requested URL to play (remote or last recording)
    let requestedUrl: string | null = uri || this.recordingUrl;

    if (uri && httpHeaders && Object.keys(httpHeaders).length > 0) {
      const response = await fetch(uri, {
        headers: httpHeaders,
        signal: pending.controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Server responded with HTTP status ${response.status}`);
      }
      const blob = await response.blob();
      assertNotSuperseded(pending);
      this.revokeFetchedAudio();
      this.fetchedAudioUrl = URL.createObjectURL(blob);
      requestedUrl = this.fetchedAudioUrl;
    }

    // If we already have an audio element and it's paused on the same source, just resume
    const current = this.audio;
    if (current && current.paused) {
      const currentSrc = current.currentSrc || current.src;
      if (!requestedUrl || currentSrc === requestedUrl) {
        this.clearEndPosition();
        pending.silence = () => current.pause();
        await current.play();
        assertNotSuperseded(pending);
        this.startPlaybackProgress();
        return currentSrc || requestedUrl || '';
      }
    }

    if (!requestedUrl) throw new Error('No audio URI provided');

    // Stop the audio being replaced, since stopPlayer can no longer reach it
    this.releaseAudio();

    // Create or replace audio element for a (new or same) source
    const audio = new Audio();
    this.audio = audio;
    pending.silence = () => this.releaseAudio();
    audio.volume = this.currentVolume;
    audio.src = requestedUrl;

    // Add ended event listener
    audio.onended = () => {
      this.stopPlaybackProgress();
      this.cancelEndPositionTimeout();
      this.endPositionReached = false;

      const finalDuration = this.getDurationMs(audio);

      if (this.playBackListener) {
        // Send final update with exact duration
        this.playBackListener({
          isMuted: audio.muted,
          duration: finalDuration,
          currentPosition: finalDuration,
        });
      }

      if (this.playbackEndListener) {
        // Send playback end event
        this.playbackEndListener({
          duration: finalDuration,
          currentPosition: finalDuration,
        });
      }
    };

    await audio.play();
    assertNotSuperseded(pending);
    this.startPlaybackProgress();

    return requestedUrl;
  }

  async stopPlayer(): Promise<string> {
    // Align with native behavior: be idempotent and resolve even if nothing is playing
    this.supersedePlayback();
    this.stopPlaybackProgress();
    this.releaseAudio();
    return 'stopped';
  }

  async pausePlayer(): Promise<string> {
    if (this.audio && !this.audio.paused) {
      this.audio.pause();
      this.stopPlaybackProgress();
      this.cancelEndPositionTimeout();
      return 'paused';
    }
    throw new Error('No active playback to pause');
  }

  async resumePlayer(): Promise<string> {
    if (this.audio && this.audio.paused) {
      await this.audio.play();
      this.startPlaybackProgress();
      this.scheduleEndPosition();
      return 'resumed';
    }
    throw new Error('No paused playback to resume');
  }

  async seekToPlayer(time: number): Promise<string> {
    if (this.audio) {
      this.audio.currentTime = time / 1000; // Convert ms to seconds
      this.endPositionReached = false;
      this.scheduleEndPosition();
      return `${time}`;
    }
    throw new Error('No active playback to seek');
  }

  async setVolume(volume: number): Promise<string> {
    this.currentVolume = Math.max(0, Math.min(1, volume));
    if (this.audio) {
      this.audio.volume = this.currentVolume;
    }
    return `${this.currentVolume}`;
  }

  async setPlaybackSpeed(playbackSpeed: number): Promise<string> {
    if (this.audio) {
      this.audio.playbackRate = playbackSpeed;
      this.scheduleEndPosition();
      return `${playbackSpeed}`;
    }
    throw new Error('No active playback to set speed');
  }

  async setPlaybackEndPosition(positionMs: number): Promise<string> {
    if (!this.audio) throw new Error('No active playback to set end position');
    this.clearEndPosition();
    if (positionMs > 0 && Number.isFinite(positionMs)) {
      this.endPosition = positionMs;
    }
    this.scheduleEndPosition();
    return `${positionMs}`;
  }

  // Subscription
  setSubscriptionDuration(sec: number): void {
    // For web, use milliseconds directly for faster updates
    this.subscriptionDuration = Math.max(10, sec * 1000); // Convert to ms, minimum 10ms
  }

  // Listeners
  addRecordBackListener(
    callback: (recordingMeta: RecordBackType) => void
  ): void {
    this.recordBackListener = callback;
  }

  removeRecordBackListener(): void {
    this.recordBackListener = null;
  }

  addRecordDataListener(callback: (data: RecordDataType) => void): void {
    this.recordDataListener = callback;
  }

  removeRecordDataListener(): void {
    this.recordDataListener = null;
    if (this.recording) {
      this.recording.dataCapture?.stop();
      this.recording.dataCapture = null;
      this.recording.sendsData = false;
    }
  }

  addPlayBackListener(callback: (playbackMeta: PlayBackType) => void): void {
    this.playBackListener = callback;
  }

  removePlayBackListener(): void {
    this.playBackListener = null;
  }

  addPlaybackEndListener(
    callback: (playbackEndMeta: PlaybackEndType) => void
  ): void {
    this.playbackEndListener = callback;
  }

  removePlaybackEndListener(): void {
    this.playbackEndListener = null;
  }

  async mixAudio(
    tracks: AudioMixTrack[],
    _outputUri?: string
  ): Promise<string> {
    if (tracks.length === 0) throw new Error('No tracks to mix');
    for (const { startMs, volume } of tracks) {
      if (!(startMs >= 0 && Number.isFinite(startMs))) {
        throw new Error(`Invalid startMs: ${startMs}`);
      }
      if (!(volume >= 0 && volume <= 1)) {
        throw new Error(`Invalid volume: ${volume}`);
      }
    }
    return mixAudio(tracks);
  }

  // Utility methods
  mmss(secs: number): string {
    if (!Number.isFinite(secs)) return this.mmss(0);
    const minutes = Math.floor(secs / 60);
    const seconds = Math.floor(secs % 60);
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  }

  mmssss(milisecs: number): string {
    if (!Number.isFinite(milisecs)) return this.mmssss(0);
    const totalSeconds = Math.floor(milisecs / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    const milliseconds = Math.floor((milisecs % 1000) / 10);
    return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}:${milliseconds.toString().padStart(2, '0')}`;
  }

  // Private helper methods
  private getMimeType(_audioSets?: AudioSet): string {
    // Try to use webm/opus for best browser support
    if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) {
      return 'audio/webm;codecs=opus';
    }
    if (MediaRecorder.isTypeSupported('audio/webm')) {
      return 'audio/webm';
    }
    if (MediaRecorder.isTypeSupported('audio/mp4')) {
      return 'audio/mp4';
    }
    return 'audio/wav';
  }

  private startRecordingProgress(): void {
    if (this.recordingInterval) {
      clearInterval(this.recordingInterval);
    }

    this.recordingInterval = setInterval(() => {
      const session = this.recording;
      if (this.recordBackListener && session?.recorder.state === 'recording') {
        const currentPosition = getRecordedMs(session);

        this.recordBackListener({
          isRecording: true,
          currentPosition,
          currentMetering: session.meter
            ? this.getCurrentMetering(session.meter)
            : undefined,
          // Keep consistent with native (ms)
          recordSecs: currentPosition,
        });
      }
    }, this.subscriptionDuration);
  }

  private discardRecording(): void {
    if (!this.recording) return;
    const session = this.recording;
    const { recorder } = session;
    this.recording = null;
    this.stopRecordingProgress();
    recorder.ondataavailable = null;
    if (recorder.state !== 'inactive') recorder.stop();
    releaseSession(session);
  }

  private stopRecordingProgress(): void {
    if (this.recordingInterval) {
      clearInterval(this.recordingInterval);
      this.recordingInterval = null;
    }
  }

  private startPlaybackProgress(): void {
    if (this.playbackInterval) {
      clearInterval(this.playbackInterval);
    }

    this.playbackInterval = setInterval(() => {
      if (this.playBackListener && this.audio && !this.audio.paused) {
        const duration = this.getDurationMs(this.audio);
        const currentPosition = this.audio.currentTime * 1000;

        // Ensure we don't exceed a known duration
        const safePosition =
          duration > 0 ? Math.min(currentPosition, duration) : currentPosition;

        this.playBackListener({
          isMuted: this.audio.muted,
          duration: duration,
          currentPosition: safePosition,
        });

        // Check if playback has ended
        if (this.audio.ended || (duration > 0 && currentPosition >= duration)) {
          this.stopPlaybackProgress();
          if (this.playBackListener) {
            // Send final update with 100% progress
            this.playBackListener({
              isMuted: this.audio.muted,
              duration: duration,
              currentPosition: duration,
            });
          }
        }
      }
    }, this.subscriptionDuration);
  }

  private stopPlaybackProgress(): void {
    if (this.playbackInterval) {
      clearInterval(this.playbackInterval);
      this.playbackInterval = null;
    }
  }

  private scheduleEndPosition(): void {
    this.cancelEndPositionTimeout();
    const { audio, endPosition } = this;
    if (!audio || audio.paused) return;
    if (endPosition === null || this.endPositionReached) return;
    const remaining = endPosition - audio.currentTime * 1000;
    if (remaining <= 0) return;

    // Checks the position again when it fires, since loading can hold
    // playback up.
    const wait = (ms: number) => {
      this.endPositionTimeout = setTimeout(
        () => {
          this.endPositionTimeout = null;
          if (audio.paused) return;
          const left = endPosition - audio.currentTime * 1000;
          if (left > 0) wait(left);
          else this.pauseAtEndPosition(audio);
        },
        Math.max(1, ms / (audio.playbackRate || 1))
      );
    };
    wait(remaining);
  }

  private pauseAtEndPosition(audio: HTMLAudioElement): void {
    this.endPositionReached = true;
    audio.pause();
    this.stopPlaybackProgress();

    const duration = this.getDurationMs(audio);
    const currentPosition = audio.currentTime * 1000;
    this.playBackListener?.({
      isMuted: audio.muted,
      duration,
      currentPosition,
    });
    this.playbackEndListener?.({ duration, currentPosition });
  }

  private cancelEndPositionTimeout(): void {
    if (this.endPositionTimeout !== null) {
      clearTimeout(this.endPositionTimeout);
      this.endPositionTimeout = null;
    }
  }

  private clearEndPosition(): void {
    this.cancelEndPositionTimeout();
    this.endPosition = null;
    this.endPositionReached = false;
  }

  private supersedePlayback(): void {
    const pending = this.pendingPlayback;
    if (!pending) return;
    this.pendingPlayback = null;
    pending.controller.abort();
    pending.silence();
  }

  private releaseAudio(): void {
    this.clearEndPosition();
    if (this.audio) {
      this.audio.onended = null;
      this.audio.pause();
      this.audio = null;
    }
  }

  private revokeFetchedAudio(): void {
    if (this.fetchedAudioUrl) {
      URL.revokeObjectURL(this.fetchedAudioUrl);
      this.fetchedAudioUrl = null;
    }
  }

  // 0 while the duration is unknown, such as before the metadata has loaded.
  private getDurationMs(audio: HTMLAudioElement): number {
    const recordedMs = recordedDurations.get(audio.src);
    if (recordedMs) return recordedMs;
    return Number.isFinite(audio.duration) ? audio.duration * 1000 : 0;
  }

  private getAudioContext(): AudioContext {
    this.audioContext ??= new AudioContext();
    if (this.audioContext.state === 'suspended') {
      this.audioContext.resume().catch(() => {});
    }
    return this.audioContext;
  }

  private createDataCapture(stream: MediaStream): RecordDataCapture | null {
    try {
      const context = this.getAudioContext();
      return startRecordDataCapture(context, stream, (samples) => {
        if (this.recording?.stream !== stream) return;
        // The browser can end a recording by itself
        if (this.recording.recorder.state !== 'recording') return;
        this.recordDataListener?.({ samples, sampleRate: context.sampleRate });
      });
    } catch (error) {
      console.warn('Record data is not available:', error);
      return null;
    }
  }

  // Recording works without a meter, so a browser that cannot provide one only
  // loses the metering values.
  private createMeter(stream: MediaStream): Meter | null {
    try {
      const context = this.getAudioContext();
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      source.connect(analyser);
      return { source, analyser, samples: new Float32Array(analyser.fftSize) };
    } catch (error) {
      console.warn('Metering is not available:', error);
      return null;
    }
  }

  // Average power in dBFS, as AVAudioRecorder reports it on iOS.
  private getCurrentMetering({ analyser, samples }: Meter): number {
    analyser.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    const decibels = 10 * Math.log10(sum / samples.length);
    return Math.min(0, Math.max(SILENCE_DB, decibels));
  }

  // Required by HybridObject interface but not used in web
  get name(): string {
    return 'Sound';
  }

  equals(other: SoundType): boolean {
    return other === this;
  }

  get hashCode(): number {
    return 0;
  }

  toString(): string {
    return 'Sound (Web)';
  }

  dispose(): void {
    this.recordingRequest++;
    this.discardRecording();
    this.stopPlayer().catch(() => {});
    this.revokeFetchedAudio();
    this.removeRecordBackListener();
    this.removeRecordDataListener();
    this.removePlayBackListener();
    this.removePlaybackEndListener();
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
  }
}
// Factory for web: produce multiple independent instances
export function createSound(): SoundType {
  return new SoundWebImpl();
}

setSoundFactory(createSound);

// Backward-compatible singleton (legacy API)
let _singleton: SoundType | null = null;
const getSingleton = (): SoundType => {
  if (!_singleton) _singleton = createSound();
  return _singleton;
};

const Sound: SoundType = new Proxy({} as SoundType, {
  get(_target, prop: keyof SoundType) {
    const inst = getSingleton();
    const value = (inst as any)[prop];
    if (typeof value === 'function') return value.bind(inst);
    return value;
  },
}) as SoundType;

export default Sound;
export { Sound };
export { useSound } from './useSound';
export { useSoundWithStates } from './useSoundWithStates';
export { useSoundRecorder, useAudioRecorder } from './useSoundRecorder';
export {
  useSoundRecorderWithStates,
  useAudioRecorderWithStates,
} from './useSoundRecorderWithStates';
