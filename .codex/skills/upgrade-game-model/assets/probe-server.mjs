// Serves test audio to probe-app.tsx and records its results. It listens only on
// localhost and must never run anything that arrives in a request.
//
// Usage: node probe-server.mjs <new-log-file>
import fs from 'node:fs';
import http from 'node:http';

const logFile = process.argv[2];
if (!logFile) {
  console.error('Usage: node probe-server.mjs <log-file>');
  process.exit(2);
}

const SAMPLE_RATE = 16000;
const SECONDS = 6;

// A quiet tone as 16-bit mono WAV.
const createWav = () => {
  const samples = SAMPLE_RATE * SECONDS;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(SAMPLE_RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    wav.writeInt16LE(Math.round(300 * Math.sin(i * 0.17)), 44 + i * 2);
  }
  return wav;
};
const wav = createWav();

const sendAudio = (request, response, caching = 'max-age=600') => {
  response.setHeader('Content-Type', 'audio/wav');
  response.setHeader('Accept-Ranges', 'bytes');
  response.setHeader('Cache-Control', caching);
  const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '');
  if (!range) {
    response.end(wav);
    return;
  }
  const start = Number(range[1]);
  const end = range[2] ? Number(range[2]) : wav.length - 1;
  response.statusCode = 206;
  response.setHeader('Content-Range', `bytes ${start}-${end}/${wav.length}`);
  response.end(wav.subarray(start, end + 1));
};

http
  .createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.url === '/log') {
        fs.appendFileSync(logFile, `${body}\n`);
        response.end('ok');
      } else if (
        request.url === '/secret.wav' &&
        request.headers['x-token'] !== 'ok'
      ) {
        response.statusCode = 403;
        response.end('forbidden');
      } else if (request.url === '/slow.wav') {
        // Never cached, so a repeated probe still waits for it.
        setTimeout(() => sendAudio(request, response, 'no-store'), 1500);
      } else {
        sendAudio(request, response);
      }
    });
  })
  .listen(8099, '127.0.0.1', () => {
    // Created only now and never overwritten, so neither a second server nor a
    // later run can erase or mix into the results of an earlier one.
    fs.writeFileSync(logFile, '', { flag: 'wx' });
    console.log('Probe server on port 8099');
  });
