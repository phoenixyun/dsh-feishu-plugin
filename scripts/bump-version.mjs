/**
 * Promote the current implementation modules to the next version and repoint the
 * stable shims at them.
 *
 * Why this exists: DSH ships with module hot-reload disabled, so whatever bytes the
 * Loader first imported stay pinned for the life of the app process. A source edit
 * therefore only takes effect after a version bump (which gives the module a new
 * file name, hence a new ESM cache key) plus a DSH restart.
 *
 * Usage: `node scripts/bump-version.mjs [--dry-run]`
 *
 * It copies `host-vN.js` → `host-v(N+1).js` and `runtime-vN.js` → `runtime-v(N+1).js`,
 * rewrites each `*_VERSION` constant, repoints `lib/host.js` and `lib/channel.js`,
 * and deletes the superseded implementation files unless `--keep` is passed.
 *
 * All file IO is UTF-8 with Node's own string handling: rewriting these files
 * through PowerShell `Get-Content`/`Set-Content` re-encodes them in the console code
 * page and corrupts the Chinese UI strings.
 */
import { readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const libDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const keepOld = args.includes('--keep');

/**
 * Find the highest existing version for one family.
 * @param {'host'|'runtime'} family - module family.
 * @returns {Promise<number>} the highest version, or 0 when none exist.
 */
async function highest(family) {
  const pattern = new RegExp(`^${family}-v(\\d+)\\.js$`, 'u');
  const versions = (await readdir(libDir))
    .map((name) => pattern.exec(name))
    .filter(Boolean)
    .map((match) => Number(match[1]));
  return versions.length > 0 ? Math.max(...versions) : 0;
}

/**
 * Apply every edit in one pass, reading the source and writing the target.
 *
 * Reading and writing once is what makes several edits safe: applying them in
 * separate calls means the second call reads the *source* again and writes it over the
 * first call's output, which silently reverted the version bump (that bug shipped once;
 * `test/smoke.mjs` now asserts each module's constant matches its file name).
 * @param {string} from - absolute path to read.
 * @param {string} to - absolute path to write.
 * @param {Array<[RegExp, string]>} edits - replacements applied in order.
 * @returns {Promise<void>} resolves after the write (skipped in a dry run).
 */
async function rewriteMany(from, to, edits) {
  let text = await readFile(from, 'utf8');
  for (const [pattern, replacement] of edits) {
    if (!pattern.test(text)) throw new Error(`${path.basename(from)}: pattern not found: ${pattern}`);
    text = text.replace(pattern, replacement);
  }
  if (dryRun) {
    process.stdout.write(`would update ${path.basename(to)}\n`);
    return;
  }
  await writeFile(to, text, 'utf8');
}

const plan = [];
for (const [family, constant] of [
  ['host', 'HOST_VERSION'],
  ['runtime', 'RUNTIME_VERSION'],
]) {
  const current = await highest(family);
  if (current === 0) throw new Error(`no ${family}-vN.js found in ${libDir}`);
  plan.push({ family, constant, current, next: current + 1, from: `${family}-v${current}.js`, to: `${family}-v${current + 1}.js` });
}

for (const step of plan) {
  process.stdout.write(`${step.from} -> ${step.to}\n`);
  const edits = [[new RegExp(`(export const ${step.constant} = )'v\\d+'`, 'u'), `$1'v${step.next}'`]];
  // The host implementation imports the runtime module DIRECTLY (see its comment): that
  // direct import is what makes a plugin toggle pick up new runtime code, because a
  // relative import of an already-loaded file resolves to the Loader's cached bytes.
  // It must be part of the same single pass as the version bump.
  if (step.family === 'host') {
    edits.push([/(from '\.\/runtime-v)\d+(\.js')/u, `$1${plan[1].next}$2`]);
  }
  await rewriteMany(path.join(libDir, step.from), path.join(libDir, step.to), edits);
}

await rewriteMany(
  path.join(libDir, 'host.js'),
  path.join(libDir, 'host.js'),
  [[/(export const HOST_MODULE = ')\.\/[^']+(';)/u, `$1./${plan[0].to}$2`]],
);
await rewriteMany(
  path.join(libDir, 'channel.js'),
  path.join(libDir, 'channel.js'),
  [[/(export const RUNTIME_MODULE = ')\.\/[^']+(';)/u, `$1./${plan[1].to}$2`]],
);

if (!keepOld && !dryRun) {
  for (const step of plan) {
    await unlink(path.join(libDir, step.from));
    process.stdout.write(`removed ${step.from}\n`);
  }
}

process.stdout.write(
  dryRun
    ? '\ndry run only.\n'
    : '\nNow run the tests, then toggle the plugin in DSH to load it (no app restart needed).\n',
);
