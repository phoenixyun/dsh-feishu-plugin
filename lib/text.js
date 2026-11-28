/**
 * Small pure helpers shared by the channel: text shaping for a phone screen, and
 * filesystem staging for `lark-cli`, which only accepts cwd-relative media paths.
 */
import { copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

/** Feishu renders at most this much text comfortably in one bubble. */
export const MAX_MESSAGE_CHARS = 3_500;

/** Extensions the channel treats as images. */
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);

/** Extensions the channel treats as video. */
export const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);

/** Extensions the channel treats as voice notes (Opus only, per the platform). */
export const AUDIO_EXTENSIONS = new Set(['.opus', '.ogg']);

const FENCE_LANGUAGE = /^```[^\n]*$/gmu;

/**
 * Convert common Markdown into text that reads well as a plain Feishu bubble.
 * Fenced code is preserved verbatim; emphasis markers and heading hashes are
 * dropped; links keep their label and append the target only when it differs.
 * @param {string} input - model-authored Markdown.
 * @returns {string} plain text.
 */
export function markdownToPlainText(input) {
  const source = String(input ?? '').replace(/\r\n/gu, '\n');
  if (!source) return '';
  const segments = source.split(/(```[\s\S]*?```)/gu);
  return segments
    .map((segment) => {
      if (segment.startsWith('```')) {
        return segment.replace(FENCE_LANGUAGE, '').replace(/```$/u, '').trimEnd();
      }
      return segment
        .replace(/^#{1,6}\s+/gmu, '')
        .replace(/\*\*\*(.+?)\*\*\*/gsu, '$1')
        .replace(/\*\*(.+?)\*\*/gsu, '$1')
        .replace(/(^|[\s(])\*(?!\s)(.+?)(?<!\s)\*/gsu, '$1$2')
        .replace(/__(.+?)__/gsu, '$1')
        .replace(/~~(.+?)~~/gsu, '$1')
        .replace(/`([^`\n]+)`/gu, '$1')
        .replace(/!\[([^\]]*)\]\(([^)]+)\)/gu, (_match, alt) => (alt ? `[图片：${alt}]` : '[图片]'))
        .replace(/\[([^\]]+)\]\(([^)]+)\)/gu, (_match, label, href) => (label === href ? label : `${label}（${href}）`))
        .replace(/^\s*[-*+]\s+/gmu, '· ')
        .replace(/^\s*>\s?/gmu, '');
    })
    .join('')
    .replace(/[ \t]+$/gmu, '')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}

/**
 * Split one long reply into chat-sized chunks, preferring paragraph and then line
 * boundaries so a split never lands mid-sentence when it can be avoided.
 * @param {string} text - the full reply.
 * @param {number} [limit] - maximum characters per chunk.
 * @returns {string[]} non-empty chunks in order.
 */
export function splitMessage(text, limit = MAX_MESSAGE_CHARS) {
  const source = String(text ?? '').trim();
  if (!source) return [];
  if (source.length <= limit) return [source];
  const chunks = [];
  let rest = source;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf('\n');
    if (cut < limit * 0.5) cut = window.lastIndexOf('。');
    if (cut < limit * 0.5) cut = window.lastIndexOf(' ');
    if (cut <= 0) cut = limit;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks.filter(Boolean);
}

/**
 * Classify a file for Feishu delivery.
 * @param {string} filePath - a path or a bare name.
 * @returns {'image'|'video'|'audio'|'file'} the delivery kind.
 */
export function mediaKind(filePath) {
  const extension = path.extname(String(filePath ?? '')).toLowerCase();
  if (IMAGE_EXTENSIONS.has(extension)) return 'image';
  if (VIDEO_EXTENSIONS.has(extension)) return 'video';
  if (AUDIO_EXTENSIONS.has(extension)) return 'audio';
  return 'file';
}

/**
 * Copy one file into a staging directory so `lark-cli` can address it with a
 * cwd-relative path.
 * @param {string} sourcePath - absolute or cwd-relative source file.
 * @param {string} stagingDir - directory to copy into (created when absent).
 * @param {{ cwd?: string }} [options] - base directory for a relative source.
 * @returns {Promise<{ relativePath: string, cwd: string, name: string, kind: 'image'|'video'|'audio'|'file', bytes: number }>} staged descriptor.
 * @throws {Error} when the source is not a readable regular file.
 */
export async function stageFile(sourcePath, stagingDir, options = {}) {
  const raw = String(sourcePath ?? '').trim();
  if (!raw) throw new Error('empty file path');
  const resolved = path.resolve(options.cwd ?? process.cwd(), raw);
  const info = await stat(resolved).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`not a readable file: ${raw}`);
  await mkdir(stagingDir, { recursive: true });
  const base = path.basename(resolved).replace(/[^\w.\-\u4e00-\u9fff]+/gu, '_') || 'file';
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${base}`;
  const target = path.join(stagingDir, unique);
  await copyFile(resolved, target);
  return {
    relativePath: unique,
    cwd: stagingDir,
    name: path.basename(resolved),
    kind: mediaKind(resolved),
    bytes: info.size,
  };
}

/**
 * Render the short summary the model sees after a successful send.
 * @param {{ text?: string, files?: readonly { name: string, kind: string }[] }} sent - what was delivered.
 * @returns {string} one-line summary.
 */
export function describeDelivery(sent) {
  const parts = [];
  if (sent.text) parts.push(`text(${sent.text.length} chars)`);
  for (const file of sent.files ?? []) parts.push(`${file.kind}:${file.name}`);
  return parts.length > 0 ? parts.join(', ') : 'nothing';
}
