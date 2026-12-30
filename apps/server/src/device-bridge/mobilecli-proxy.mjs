#!/usr/bin/env node
// K-379: stands in for `mobilecli` inside the image (`MOBILECLI_PATH`). The mobile tool calls it
// exactly as it would call the real program; the call is handed to Studio on the loopback
// socket with the run's own token, and Studio passes it to the run owner's computer. Nothing is
// run here. Output is the remote program's output, byte for byte; the exit code is its own.
import http from 'node:http';
import { Buffer } from 'node:buffer';
import process from 'node:process';
import { URL } from 'node:url';

const target = process.env.STUDIO_BRIDGE_EXEC_URL ?? '';
const token = process.env.STUDIO_BRIDGE_RUN_TOKEN ?? '';
const fail = (text) => {
  process.stderr.write(text + '\n');
  process.exitCode = 125;
};

const parsed = () => {
  try {
    return new URL(target);
  } catch {
    return null;
  }
};
const url = parsed();
if (url === null || token === '' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
  fail('Cihaz köprüsü bu koşuya bağlı değil.');
} else {
  const body = Buffer.from(JSON.stringify({ args: process.argv.slice(2) }), 'utf8');
  const request = http.request(
    url,
    {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': body.length,
      },
    },
    async (response) => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      const output = Buffer.concat(chunks);
      if (response.statusCode !== 200) {
        fail('Cihaz köprüsü yanıt vermedi (' + String(response.statusCode) + ').');
        return;
      }
      const stderr = Buffer.from(String(response.headers['x-stderr'] ?? ''), 'base64');
      if (stderr.length > 0) process.stderr.write(stderr);
      const code = Number(response.headers['x-exit'] ?? 1);
      process.exitCode = Number.isInteger(code) && code >= 0 && code <= 255 ? code : 1;
      if (output.length > 0 && !process.stdout.write(output))
        await new Promise((resolve) => process.stdout.once('drain', resolve));
    },
  );
  request.on('error', () => fail('Cihaz köprüsüne ulaşılamadı.'));
  request.end(body);
}
