/**
 * Inspect one session's durable log: list event types, show the system prompt, the
 * last user message and the last assistant message.
 *
 * Usage: `node test/inspect-session.mjs <sessionId>`
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const sessionId = process.argv[2];
if (!sessionId) {
  process.stderr.write('usage: node test/inspect-session.mjs <sessionId>\n');
  process.exit(2);
}

const root = path.join(process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? '', '.dsh'), 'sessions');

/**
 * Find the log file for a session id.
 * @param {string} id - session identity.
 * @returns {Promise<string>} absolute path.
 */
async function locate(id) {
  for (const dir of await readdir(root)) {
    const candidate = path.join(root, dir, id);
    try {
      const files = await readdir(candidate);
      const log = files.find((name) => name.startsWith('session.'));
      if (log) return path.join(candidate, log);
    } catch {
      /* not this workspace */
    }
  }
  throw new Error(`no log for ${id}`);
}

const file = await locate(sessionId);
const raw = await readFile(file);

/**
 * Decompress a zstd file made of concatenated frames.
 *
 * The session log appends one frame per write, and `zstdDecompressSync` stops at
 * the first frame's end, so a single call silently truncates the log to its header.
 * @param {Buffer} buffer - the whole file.
 * @returns {string} every frame decoded in order.
 */
function decompressAll(buffer) {
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
  const starts = [];
  for (let index = 0; index <= buffer.length - magic.length; index += 1) {
    if (buffer[index] === 0x28 && buffer[index + 1] === 0xb5 && buffer[index + 2] === 0x2f && buffer[index + 3] === 0xfd) {
      starts.push(index);
    }
  }
  if (starts.length === 0) return buffer.toString('utf8');
  const chunks = [];
  for (const [ordinal, start] of starts.entries()) {
    const end = starts[ordinal + 1] ?? buffer.length;
    try {
      chunks.push(zlib.zstdDecompressSync(buffer.subarray(start, end)));
    } catch (error) {
      process.stderr.write(`frame at ${start} failed: ${String(error)}\n`);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

const text = file.endsWith('.zstd') ? decompressAll(raw) : raw.toString('utf8');
const events = text
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line));

process.stdout.write(`file: ${file}\n`);
process.stdout.write(`events: ${events.length}\n`);
process.stdout.write(`types: ${events.map((event) => event.type).join(', ')}\n\n`);

/**
 * @param {string} type - event type to print.
 */
function showLast(type) {
  const event = events.filter((entry) => entry.type === type).at(-1);
  if (!event) {
    process.stdout.write(`--- ${type}: (none)\n`);
    return;
  }
  process.stdout.write(`--- ${type}\n${JSON.stringify(event.data, null, 2).slice(0, 4_000)}\n\n`);
}

showLast('system/message');
showLast('user/message');
showLast('assistant/message');
