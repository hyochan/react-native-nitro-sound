// Temporary replacement for example/src/App.tsx that checks native behavior the
// unit tests cannot reach. The comment above each check states the expected line.
// See ../SKILL.md. Never commit it as the example app.
import { useEffect, useState } from 'react';
import { PermissionsAndroid, Platform, ScrollView, Text } from 'react-native';
import {
  AVLinearPCMBitDepthKeyIOSType,
  createSound as createNativeSound,
} from 'react-native-nitro-sound';

const BASE = 'http://localhost:8099';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// One request at a time, so the log keeps the order of the calls.
let lastPost: Promise<unknown> = Promise.resolve();
const post = (line: string) => {
  lastPost = lastPost
    .then(() => fetch(`${BASE}/log`, { method: 'POST', body: line }))
    .catch(() => {});
};

const firstLine = (error: any) =>
  String(error?.message ?? error).split('\n')[0];

const SETTLE_LIMIT_MS = 90000;

// A call that never settles is a result too, and must not block the next checks.
const settle = (promise: Promise<unknown>) =>
  Promise.race([
    promise.then(
      (value) => `RESOLVED ${value}`,
      (error) => `REJECTED ${firstLine(error)}`
    ),
    sleep(SETTLE_LIMIT_MS).then(() => 'NEVER SETTLED'),
  ]);

// For a call that the rest of its check needs: throws when the call does not
// settle, so the check ends there and starts no more native work.
const must = <T,>(promise: Promise<T>) =>
  Promise.race([
    promise,
    sleep(SETTLE_LIMIT_MS).then((): never => {
      throw new Error('NEVER SETTLED');
    }),
  ]);

async function run(log: (line: string) => void) {
  const sounds: ReturnType<typeof createNativeSound>[] = [];
  const createSound = () => {
    const sound = createNativeSound();
    sounds.push(sound);
    return sound;
  };

  const check = async (name: string, body: () => Promise<string>) => {
    try {
      log(`${name}: ${await body()}`);
    } catch (error) {
      log(`${name}: THREW ${firstLine(error)}`);
    } finally {
      // Also after a failure, so one check cannot affect the next.
      for (const sound of sounds.splice(0)) {
        try {
          sound.dispose();
        } catch {
          // The check disposed it itself.
        }
      }
    }
  };

  // 00:00 00:00:00 00:00:00
  await check('time format', async () => {
    const sound = createSound();
    return `${sound.mmss(NaN)} ${sound.mmssss(NaN)} ${sound.mmssss(Infinity)}`;
  });

  // REJECTED twice
  await check('pause and resume without a recording', async () => {
    const sound = createSound();
    return `${await settle(sound.pauseRecorder())} | ${await settle(sound.resumeRecorder())}`;
  });

  // REJECTED | RESOLVED | REJECTED. The response may be cached, and a cached one
  // must not answer other credentials. Android reports each HTTP error only
  // after about a minute.
  await check('http headers', async () => {
    const sound = createSound();
    const url = `${BASE}/secret.wav`;
    const missing = await settle(sound.startPlayer(url));
    const sent = await settle(sound.startPlayer(url, { 'X-Token': 'ok' }));
    const wrong = await settle(sound.startPlayer(url, { 'X-Token': 'bad' }));
    return `${missing} | ${sent} | ${wrong}`;
  });

  // first and again above 0, quiet=true
  await check('listener added after the start', async () => {
    const sound = createSound();
    let events = 0;
    const listener = () => {
      events++;
    };
    await must(sound.startPlayer(`${BASE}/a.wav`));
    await sleep(400);
    sound.addPlayBackListener(listener);
    await sleep(800);
    sound.removePlayBackListener();
    await sleep(100);
    const first = events;
    await sleep(300);
    const quiet = events === first;
    sound.addPlayBackListener(listener);
    await sleep(400);
    return `first=${first} quiet=${quiet} again=${events - first}`;
  });

  // eventsWhilePaused=0, rate close to 2
  await check('speed set while paused', async () => {
    const sound = createSound();
    let position = 0;
    let events = 0;
    sound.addPlayBackListener((event) => {
      position = event.currentPosition;
      events++;
    });
    await must(sound.startPlayer(`${BASE}/a.wav`));
    await sleep(600);
    await must(sound.pausePlayer());
    await sleep(150);
    const pausedAt = position;
    events = 0;
    await must(sound.setPlaybackSpeed(2));
    await sleep(700);
    const eventsWhilePaused = events;
    await must(sound.resumePlayer());
    const resumedAt = Date.now();
    await sleep(1000);
    const rate = (position - pausedAt) / (Date.now() - resumedAt);
    return `eventsWhilePaused=${eventsWhilePaused} rate=${rate.toFixed(2)}`;
  });

  // REJECTED
  await check('dispose while loading', async () => {
    const sound = createSound();
    const started = settle(sound.startPlayer(`${BASE}/slow.wav`));
    await sleep(200);
    sound.dispose();
    return started;
  });

  // eventsWhilePaused=0, end about 700 above pausedAt, REJECTED twice
  let recording = '';
  await check('record, pause and resume', async () => {
    const sound = createSound();
    let position = 0;
    let events = 0;
    sound.addRecordBackListener((event) => {
      position = event.currentPosition;
      events++;
    });
    await must(sound.startRecorder());
    await sleep(1000);
    await must(sound.pauseRecorder());
    const pausedAt = position;
    events = 0;
    const pausedTwice = await settle(sound.pauseRecorder());
    await sleep(1000);
    const eventsWhilePaused = events;
    await must(sound.resumeRecorder());
    const resumedTwice = await settle(sound.resumeRecorder());
    await sleep(700);
    const end = position;
    recording = await must(sound.stopRecorder());
    return `pausedAt=${Math.round(pausedAt)} eventsWhilePaused=${eventsWhilePaused} end=${Math.round(end)} | ${pausedTwice} | ${resumedTwice}`;
  });

  // eventsWhilePaused=0
  await check('pause right after the start', async () => {
    const sound = createSound();
    let events = 0;
    sound.addRecordBackListener(() => {
      events++;
    });
    await must(sound.startRecorder());
    await must(sound.pauseRecorder());
    events = 0;
    await sleep(700);
    const eventsWhilePaused = events;
    await must(sound.resumeRecorder());
    await sleep(400);
    await must(sound.stopRecorder());
    return `eventsWhilePaused=${eventsWhilePaused}`;
  });

  // pause RESOLVED, start RESOLVED, stop RESOLVED
  await check('recorder calls made at once settle in order', async () => {
    const sound = createSound();
    const order: string[] = [];
    const track = (name: string, promise: Promise<unknown>) =>
      settle(promise).then((result) =>
        order.push(`${name} ${result.replace(/^(RESOLVED).*/, '$1')}`)
      );
    await must(sound.startRecorder());
    await sleep(500);
    const calls = [
      track('pause', sound.pauseRecorder()),
      track('start', sound.startRecorder()),
    ];
    await sleep(1500);
    calls.push(track('stop', sound.stopRecorder()));
    await Promise.all(calls);
    return order.join(', ');
  });

  // RESOLVED three times
  await check('file URI with a space and non-ASCII text', async () => {
    const sound = createSound();
    if (!recording) throw new Error('BLOCKED, no recording to derive it from');
    const uri = recording.replace(/[^/]*$/, 'my probe 녹음.m4a');
    const started = await settle(sound.startRecorder(uri));
    await sleep(900);
    const stopped = await settle(sound.stopRecorder());
    const played = await settle(sound.startPlayer(uri));
    return `${started} | ${stopped} | ${played}`;
  });

  // record=true play=true
  await check('zero subscription duration', async () => {
    const sound = createSound();
    let recordEvents = 0;
    let playEvents = 0;
    sound.setSubscriptionDuration(0);
    sound.addRecordBackListener(() => {
      recordEvents++;
    });
    sound.addPlayBackListener(() => {
      playEvents++;
    });
    await must(sound.startRecorder());
    await sleep(500);
    await must(sound.stopRecorder());
    await must(sound.startPlayer(`${BASE}/a.wav`));
    await sleep(300);
    return `record=${recordEvents > 0} play=${playEvents > 0}`;
  });

  // `afinfo` on the file must report 24-bit PCM
  if (Platform.OS === 'ios') {
    await check('24-bit PCM', async () => {
      if (!recording)
        throw new Error('BLOCKED, no recording to derive it from');
      const sound = createSound();
      // A plain path, so that only the format is tested here.
      const path = decodeURI(recording)
        .replace('file://', '')
        .replace(/[^/]*$/, 'probe24.wav');
      await must(
        sound.startRecorder(path, {
          AVFormatIDKeyIOS: 'lpcm',
          AVLinearPCMBitDepthKeyIOS: AVLinearPCMBitDepthKeyIOSType.bit24,
        })
      );
      await sleep(600);
      const uri = await must(sound.stopRecorder());
      return uri;
    });
  }

  // During the first wait `adb shell dumpsys audio` lists an active recording
  // session for sound.example, and during the second wait it must not.
  await check('dispose while recording', async () => {
    const sound = createSound();
    await must(sound.startRecorder());
    log('HOLD recording');
    await sleep(6000);
    sound.dispose();
    log('HOLD disposed');
    await sleep(6000);
    const next = createSound();
    const started = await settle(next.startRecorder());
    await sleep(500);
    const stopped = await settle(next.stopRecorder());
    return `${started} | ${stopped}`;
  });

  log('DONE');
}

export default function App() {
  const [lines, setLines] = useState<string[]>([]);

  useEffect(() => {
    const start = async () => {
      post(`[${Platform.OS}] START ${new Date().toISOString()}`);
      if (Platform.OS === 'android') {
        const permission = await PermissionsAndroid.request(
          'android.permission.RECORD_AUDIO'
        );
        if (permission !== 'granted') {
          post(`[android] BLOCKED, microphone permission is ${permission}`);
          return;
        }
      }
      await run((line) => {
        post(`[${Platform.OS}] ${line}`);
        setLines((previous) => [...previous, line]);
      });
    };
    start();
  }, []);

  return (
    <ScrollView>
      {lines.map((line) => (
        <Text key={line}>{line}</Text>
      ))}
    </ScrollView>
  );
}
