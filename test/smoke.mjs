/**
 * In-process smoke checks for the channel's pure helpers.
 *
 * This is deliberately not `node --test`: that runner spawns a child per file
 * with piped stdio, which some sandboxes refuse. Everything here runs in one
 * process and prints a line per check.
 *
 * Usage: `node test/smoke.mjs`
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assistantText, delay, describeError } from '../lib/channel.js';
import { channelPersona } from '../lib/persona.js';
import { markdownToPlainText, mediaKind, splitMessage, stageFile } from '../lib/text.js';
import { LarkCli, parseJsonOutput, resolveCliPath } from '../lib/lark-cli.js';

let passed = 0;
let skipped = 0;
const failures = [];

/**
 * @param {string} label - check name.
 * @param {() => unknown | Promise<unknown>} body - the check.
 */
async function check(label, body) {
  try {
    await body();
    passed += 1;
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push([label, error]);
    process.stdout.write(`FAIL ${label}: ${error?.message ?? error}\n`);
  }
}

await check('markdown keeps code, drops emphasis', () => {
  assert.equal(
    markdownToPlainText('## 标题\n**粗体** 和 `代码`\n\n```js\nconst a = 1;\n```\n'),
    '标题\n粗体 和 代码\n\nconst a = 1;',
  );
});

await check('markdown keeps link labels', () => {
  assert.equal(markdownToPlainText('见 [文档](https://x.test/a)。'), '见 文档（https://x.test/a）。');
  assert.equal(markdownToPlainText('[https://x.test](https://x.test)'), 'https://x.test');
});

await check('markdown leaves images as labelled placeholders', () => {
  assert.equal(markdownToPlainText('![架构图](https://x.test/a.png)'), '[图片：架构图]');
  assert.equal(markdownToPlainText('![](https://x.test/a.png)'), '[图片]');
});

await check('splitMessage respects the limit and loses no content', () => {
  const paragraph = 'a'.repeat(60);
  const text = [paragraph, paragraph, paragraph].join('\n\n');
  const chunks = splitMessage(text, 100);
  assert.ok(chunks.length > 1, 'expected several chunks');
  for (const chunk of chunks) assert.ok(chunk.length <= 100, `chunk too long: ${chunk.length}`);
  assert.equal(chunks.join(''), text.replace(/\n\n/gu, ''));
});

await check('splitMessage passes short text through', () => {
  assert.deepEqual(splitMessage('hi', 100), ['hi']);
  assert.deepEqual(splitMessage('   ', 100), []);
});

await check('mediaKind classifies by extension', () => {
  assert.equal(mediaKind('a.PNG'), 'image');
  assert.equal(mediaKind('a.mp4'), 'video');
  assert.equal(mediaKind('a.ogg'), 'audio');
  assert.equal(mediaKind('a.pdf'), 'file');
  assert.equal(mediaKind('noext'), 'file');
});

await check('assistantText joins only visible text blocks', () => {
  const event = {
    type: 'assistant/message',
    seq: 7,
    data: {
      message: {
        content: [
          { type: 'reasoning', text: 'hidden' },
          { type: 'text', text: 'hello' },
          { type: 'tool-call', id: 'x', name: 'y', arguments: '{}' },
          { type: 'text', text: 'world' },
        ],
      },
    },
  };
  assert.equal(assistantText(event), 'hello\nworld');
  assert.equal(assistantText({ data: { message: {} } }), '');
  assert.equal(assistantText({}), '');
});

await check('persona states the channel, the phone and the tool', () => {
  const text = channelPersona({ chatTitle: '测试' });
  assert.match(text, /\[渠道：飞书\]/u);
  assert.match(text, /send_to_feishu/u);
  assert.match(text, /测试/u);
});

await check('parseJsonOutput tolerates noise and rejects garbage', () => {
  assert.deepEqual(parseJsonOutput('  {"ok":true} '), { ok: true });
  assert.deepEqual(parseJsonOutput('[event] consuming\n{"ok":true}'), { ok: true });
  assert.equal(parseJsonOutput('not json at all'), undefined);
  assert.equal(parseJsonOutput(''), undefined);
});

await check('resolveCliPath yields a non-empty path', () => {
  const resolved = resolveCliPath();
  assert.equal(typeof resolved, 'string');
  assert.ok(resolved.length > 0);
});

await check('LarkCli builds argv without a shell', () => {
  assert.deepEqual(new LarkCli({ as: 'bot' }).baseArgs(), []);
  assert.deepEqual(new LarkCli({ profile: 'p1' }).baseArgs(), ['--profile', 'p1']);
});

await check('delay resolves early on abort', async () => {
  const controller = new AbortController();
  const started = Date.now();
  const pending = delay(5_000, controller.signal);
  controller.abort();
  await pending;
  assert.ok(Date.now() - started < 1_000);
});

await check('describeError flattens errors', () => {
  assert.equal(describeError(new Error('boom')), 'boom');
  assert.equal(describeError('plain'), 'plain');
});

await check('stageFile copies into the staging directory', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-test-'));
  const source = path.join(dir, '图 1.png');
  await writeFile(source, 'bytes');
  const staged = await stageFile(source, path.join(dir, 'staging'));
  assert.equal(staged.kind, 'image');
  assert.equal(staged.name, '图 1.png');
  assert.equal(staged.bytes, 5);
  assert.ok(!path.isAbsolute(staged.relativePath));
  assert.equal(await readFile(path.join(staged.cwd, staged.relativePath), 'utf8'), 'bytes');
  await assert.rejects(() => stageFile(path.join(dir, 'missing.png'), path.join(dir, 'staging')));
});

await check('channel module exposes the expected surface', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const channel = new FeishuChannel({ config: {}, stateDir: tmpdir(), stagingDir: tmpdir(), log: () => {} });
  assert.equal(channel.running, false);
  assert.equal(typeof channel.start, 'function');
  assert.equal(typeof channel.deliverFiles, 'function');
  assert.equal(channel.resolveTarget({ agent: { id: 'session-x' } }), undefined);
  channel.bindings.oc_test = { chatId: 'oc_test', sessionId: 'session-x', createdAt: 0, lastUsedAt: 1 };
  assert.equal(channel.resolveTarget({ agent: { id: 'session-x' } }), 'oc_test');
  assert.match(channel.personaSection('oc_test').text, /渠道：飞书/u);
});

await check('tool definition carries the documented contract', async () => {
  const { sendToFeishuTool } = await import('../lib/tools.js');
  const { FeishuChannel } = await import('../lib/channel.js');
  const channel = new FeishuChannel({ config: {}, stateDir: tmpdir(), stagingDir: tmpdir(), log: () => {} });
  const tool = sendToFeishuTool(channel);
  assert.equal(tool.name, 'send_to_feishu');
  assert.ok(tool.description.length > 40);
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['chat_id', 'files', 'text']);
  assert.equal(tool.parameters.additionalProperties, false);
  assert.equal(tool.output.schema.type, 'object');
  const refused = await tool.execute({ text: 'hi' }, { agent: undefined });
  assert.deepEqual(Object.keys(refused).sort(), ['delivered', 'detail']);
  assert.equal(refused.delivered, false);
  const empty = await tool.execute({}, { agent: { id: 'session-x' } });
  assert.equal(empty.delivered, false);
});

await check('resolveConfig fills defaults and keeps declared types', async () => {
  const { resolveConfig, DEFAULT_CONFIG, inject } = await import('../lib/host.js');
  assert.equal(DEFAULT_CONFIG.identity, 'bot');
  assert.equal(DEFAULT_CONFIG.eventKey, 'im.message.receive_v1');
  const resolved = resolveConfig({ autoStart: false, identity: 'user', allowedChatIds: ['oc_a'] });
  assert.equal(resolved.autoStart, false);
  assert.equal(resolved.identity, 'user');
  assert.deepEqual(resolved.allowedChatIds, ['oc_a']);
  assert.equal(resolveConfig(undefined).autoStart, true);
  assert.equal(resolveConfig({ cliPath: 7 }).cliPath, '7');
  assert.deepEqual(resolveConfig({ allowedChatIds: 'nope' }).allowedChatIds, []);
  assert.deepEqual(inject, [
    'sessionController',
    'tools',
    'systemPrompt',
    'agents',
    'workspaceRegistry',
    'sessionQuery',
  ]);
});

await check('host module exports the Cordis plugin shape', async () => {
  const host = await import('../lib/host.js');
  assert.equal(host.name, 'feishu');
  assert.equal(typeof host.apply, 'function');
  assert.ok(Array.isArray(host.inject));
  assert.equal(host.CHANNEL_SECTION, 'deployment:persona-prefix');
});

await check('subscription follows config, and unloading never records a user choice', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const { readFile } = await import('node:fs/promises');
  const make = (dir) => new FeishuChannel({ config: { autoStart: true }, stateDir: dir, stagingDir: dir, log: () => {} });
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-state-'));

  // Boot path: autoStart true subscribes and records no explicit choice.
  const channel = make(dir);
  await channel.start();
  assert.equal(channel.running, true);
  assert.equal(channel.userChoice, undefined);
  const persisted = JSON.parse(await readFile(channel.stateFile, 'utf8'));
  assert.equal(persisted.active, true);
  assert.equal('userChoice' in persisted, false);

  // Unloading the plugin releases the subscription but is NOT a user choice —
  // this is the regression that silently unsubscribed after a disable/enable.
  await channel.stop();
  const afterStop = JSON.parse(await readFile(channel.stateFile, 'utf8'));
  assert.equal('userChoice' in afterStop, false, 'plugin unload must not persist a disable choice');

  // So a fresh app boot with the same state subscribes again.
  const rebooted = make(dir);
  await rebooted.start();
  assert.equal(rebooted.running, true);
  await rebooted.stop();

  // An explicit /disable is remembered and survives a restart.
  const interactive = make(dir);
  await interactive.start();
  await interactive.unsubscribe();
  assert.equal(interactive.userChoice, false);
  const next = make(dir);
  await next.start();
  assert.equal(next.running, false, 'a remembered /disable must keep the channel quiet');

  // /enable overrides that and is remembered in turn.
  await next.enable();
  assert.equal(next.running, true);
  assert.equal(next.userChoice, true);
  await next.stop();

  // autoStart false with no recorded choice stays off.
  const quietDir = await mkdtemp(path.join(tmpdir(), 'feishu-state-'));
  const quiet = new FeishuChannel({ config: { autoStart: false }, stateDir: quietDir, stagingDir: quietDir, log: () => {} });
  await quiet.start();
  assert.equal(quiet.running, false);
});

await check('a turn with several assistant steps becomes one Feishu reply', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-coalesce-'));
  const sent = [];
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.cli.sendText = async (message) => {
    sent.push(message.text);
    return { ok: true };
  };
  channel.resolveAgent = async () => ({ id: 'session-x' });
  channel.followSession = () =>
    (async function* frames() {
      // A snapshot marks the delivered boundary; only later seqs are relayed.
      yield { type: 'snapshot', header: {}, cursor: 10, records: [], hasMore: false, projections: {} };
      yield { type: 'event', event: { type: 'assistant/message', seq: 11, data: { message: { content: [{ type: 'text', text: '我先看一下。' }] } } } };
      yield { type: 'event', event: { type: 'tool/call', seq: 12, data: { name: 'pwsh' } } };
      yield { type: 'event', event: { type: 'assistant/message', seq: 13, data: { message: { content: [{ type: 'text', text: '现在是 **16:16**。' }] } } } };
      yield { type: 'event', event: { type: 'turn/end', seq: 14, data: { turn: 1, reason: { kind: 'completed' } } } };
    })();

  const controller = new AbortController();
  await channel.followLoop('oc_x', 'session-x', controller.signal);
  assert.equal(sent.length, 1, `expected one coalesced reply, got ${JSON.stringify(sent)}`);
  assert.match(sent[0], /我先看一下。/u);
  assert.match(sent[0], /现在是 16:16。/u);
  assert.ok(!sent[0].includes('**'), 'markdown emphasis must be stripped');
});

await check('a reply already inside the opening snapshot is not replayed', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-boundary-'));
  const sent = [];
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.cli.sendText = async (message) => {
    sent.push(message.text);
    return { ok: true };
  };
  channel.resolveAgent = async () => ({ id: 'session-y' });
  channel.followSession = () =>
    (async function* frames() {
      yield {
        type: 'snapshot',
        header: {},
        cursor: 40,
        records: [{ type: 'event', event: { type: 'assistant/message', seq: 39, data: { message: { content: [{ type: 'text', text: '旧回复' }] } } } }],
        hasMore: false,
        projections: {},
      };
      // A record at or below the snapshot cursor is history, not a new reply.
      yield { type: 'event', event: { type: 'assistant/message', seq: 40, data: { message: { content: [{ type: 'text', text: '也是旧的' }] } } } };
      yield { type: 'event', event: { type: 'assistant/message', seq: 41, data: { message: { content: [{ type: 'text', text: '新回复' }] } } } };
      yield { type: 'event', event: { type: 'turn/end', seq: 42, data: { turn: 2 } } };
    })();

  await channel.followLoop('oc_y', 'session-y', new AbortController().signal);
  assert.equal(sent.length, 1);
  assert.equal(sent[0], '新回复');
});

await check('deliverFiles stages media and reports unknown paths', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-deliver-'));
  const sent = [];
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: path.join(dir, 'staging'), log: () => {} });
  channel.cli.sendMedia = async (media) => {
    sent.push(['media', media.kind, media.relativePath]);
    return { ok: true };
  };
  channel.cli.sendText = async (message) => {
    sent.push(['text', message.text]);
    return { ok: true };
  };
  const image = path.join(dir, 'shot.png');
  await writeFile(image, 'png');
  const result = await channel.deliverFiles('oc_x', { text: '看这个', files: [image, path.join(dir, 'nope.png')] });
  assert.deepEqual(result.delivered, ['shot.png']);
  const media = sent.find((entry) => entry[0] === 'media');
  assert.ok(media, `expected a media send, got ${JSON.stringify(sent)}`);
  assert.equal(media[1], 'image');
  assert.ok(!path.isAbsolute(media[2]));
  assert.ok(sent.some((entry) => entry[0] === 'text' && String(entry[1]).includes('nope.png')));
});

await check('settings store fills defaults and keeps stored values', async () => {
  const { DEFAULT_SETTINGS, resolveSettings } = await import('../lib/settings-store.js');
  // Nothing stored: every field comes from the defaults.
  assert.deepEqual(resolveSettings(undefined), DEFAULT_SETTINGS);
  assert.deepEqual(resolveSettings({}), DEFAULT_SETTINGS);
  // A stored subset overrides only what it names.
  const stored = { settings: { autoStart: false, maxReplyChars: 1_000, presenceNote: '自定义人格' } };
  const resolved = resolveSettings(stored);
  assert.equal(resolved.autoStart, false);
  assert.equal(resolved.maxReplyChars, 1_000);
  assert.equal(resolved.presenceNote, '自定义人格');
  assert.equal(resolved.mergeWindowMs, DEFAULT_SETTINGS.mergeWindowMs);
  // Out-of-range and malformed stored values fall back (numbers are clamped instead,
  // so an accidental 1 still leaves a usable channel).
  assert.equal(resolveSettings({ settings: { maxReplyChars: 1 } }).maxReplyChars, 200);
  assert.equal(resolveSettings({ settings: { mergeWindowMs: 'nope' } }).mergeWindowMs, DEFAULT_SETTINGS.mergeWindowMs);
  assert.equal(resolveSettings({ settings: { autoStart: 'yes' } }).autoStart, true);
  assert.equal(resolveSettings({ settings: { presenceNote: '   ' } }).presenceNote, DEFAULT_SETTINGS.presenceNote);
});

await check('settings patches are validated field by field', async () => {
  const { readSettingsPatch, DEFAULT_SETTINGS } = await import('../lib/settings-store.js');
  // Understood fields survive; unknown and wrong-typed fields are dropped, so a
  // malformed request cannot silently reset a stored value.
  const patch = readSettingsPatch({ autoStart: false, maxReplyChars: '4200', bogus: 1, settleMs: 'x', presenceNote: 7 });
  assert.deepEqual(patch, { autoStart: false, maxReplyChars: 4_200 });
  assert.deepEqual(readSettingsPatch({}), {});
  assert.deepEqual(readSettingsPatch(null), {});
  assert.deepEqual(readSettingsPatch({ allowCrossSessionNotify: true }), { allowCrossSessionNotify: true });
  // Clamping keeps a mistyped number from disabling the channel.
  assert.equal(readSettingsPatch({ maxReplyChars: 1 }).maxReplyChars, 200);
  assert.equal(readSettingsPatch({ mergeWindowMs: 9_999_999 }).mergeWindowMs, 600_000);
  assert.ok(Object.keys(DEFAULT_SETTINGS).length >= 7, 'expected the full settings set');
});

await check('the settings page payload carries effective values and defaults', async () => {
  const { settingsForPage, DEFAULT_SETTINGS } = await import('../lib/settings-store.js');
  const payload = settingsForPage({ settings: { autoStart: false } });
  assert.equal(payload.settings.autoStart, false);
  assert.equal(payload.defaults.autoStart, true);
  assert.deepEqual(payload.defaults, DEFAULT_SETTINGS);
  // The page shows both layers, so a reset has a real target.
  assert.notDeepEqual(payload.settings, payload.defaults);
});

await check('session-routing tools expose the catalog and perform a switch', async () => {
  const { listSessionsTool, switchSessionTool } = await import('../lib/tools.js');
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-tools-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.listWorkspaces = async () => [{ id: 'w', path: 'D:\\x', title: '微信会话', sessionIds: ['session-c'] }];
  channel.listSessions = async () => [{ header: { id: 'session-c', createdAt: 1 }, live: true }];
  channel.readTitles = async () => [{ sessionId: 'session-c', status: 'fulfilled', value: { title: { title: '微信对话操作指示' } } }];
  channel.followSession = () => (async function* none() {})();
  channel.resolveAgent = async () => ({ id: 'session-c' });
  channel.onBind = () => {};
  // The chat must already be reachable for a switch to have a destination.
  channel.bindings.oc_x = { chatId: 'oc_x', sessionId: 'session-c', createdAt: 0, lastUsedAt: 0 };

  const listed = await listSessionsTool(channel).execute({}, { agent: { id: 'session-c' } });
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].title, '微信对话操作指示');
  assert.equal(listed.sessions[0].workspace, '微信会话');
  assert.equal(listed.sessions[0].live, true);
  assert.equal(listed.current, 'oc_x');
  assert.equal(listSessionsTool(channel).name, 'list_dsh_sessions');

  const switched = await switchSessionTool(channel).execute({ target: '微信对话' }, { agent: { id: 'session-c' } });
  assert.equal(switched.switched, true);
  assert.equal(switched.sessionId, 'session-c');
  assert.equal(switched.title, '微信对话操作指示');
  assert.equal(switchSessionTool(channel).name, 'switch_dsh_session');

  const missing = await switchSessionTool(channel).execute({ target: '不存在的东西' }, { agent: { id: 'session-c' } });
  assert.equal(missing.switched, false);
  assert.match(missing.detail, /no session matches/u);
});

await check('versioned entry modules resolve and stay wired', async () => {
  const { existsSync } = await import('node:fs');
  const host = await import('../lib/host.js');
  const channel = await import('../lib/channel.js');
  const base = new URL('../lib/', import.meta.url);
  const hostTarget = new URL(host.HOST_MODULE, base);
  const runtimeTarget = new URL(channel.RUNTIME_MODULE, base);
  assert.ok(existsSync(hostTarget), `missing host implementation ${host.HOST_MODULE}`);
  assert.ok(existsSync(runtimeTarget), `missing runtime implementation ${channel.RUNTIME_MODULE}`);
  // The shims must never point at themselves, which would be a cycle.
  assert.notEqual(host.HOST_MODULE, './host.js');
  assert.notEqual(channel.RUNTIME_MODULE, './channel.js');
  // tools.js and channel.js must share one class identity.
  const { sendToFeishuTool } = await import('../lib/tools.js');
  assert.equal(typeof sendToFeishuTool, 'function');
  assert.equal(typeof channel.FeishuChannel, 'function');
});

await check('catalog lists real DSH sessions across workspaces', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-catalog-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.listWorkspaces = async () => [
    { id: 'w1', path: 'C:\\Users\\Abaiy\\Downloads', title: '下载', sessionIds: ['session-a', 'session-b'] },
    { id: 'w2', path: 'D:\\Program\\DSH\\home\\dsh_wechat', title: '微信会话', sessionIds: ['session-c'] },
  ];
  channel.listSessions = async () => [
    { header: { id: 'session-a', createdAt: 100, cwd: 'C:\\Users\\Abaiy\\Downloads' }, live: false },
    { header: { id: 'session-c', createdAt: 300, cwd: 'D:\\Program\\DSH\\home\\dsh_wechat' }, live: true },
    { header: { id: 'session-orphan', createdAt: 200, cwd: 'X:\\nowhere' }, live: false },
  ];
  channel.readTitles = async () => [
    { sessionId: 'session-a', status: 'fulfilled', value: { title: { title: '修登录' } } },
    { sessionId: 'session-c', status: 'fulfilled', value: { title: { title: '微信对话操作指示' } } },
    { sessionId: 'session-orphan', status: 'rejected', reason: 'boom' },
  ];

  const catalog = await channel.catalog();
  // Newest first, so the live wechat session leads.
  assert.deepEqual(catalog.map((row) => row.sessionId), ['session-c', 'session-orphan', 'session-a']);
  assert.equal(catalog[0].title, '微信对话操作指示');
  assert.equal(catalog[0].workspace, '微信会话');
  assert.equal(catalog[0].live, true);
  assert.equal(catalog[1].workspace, '（未归入工作区）');
  // A failed title read must not drop the row.
  assert.equal(catalog[1].title, '');

  // Selector forms: index, id, and title substring.
  assert.equal((await channel.resolveSelector('1')).match.sessionId, 'session-c');
  assert.equal((await channel.resolveSelector('session-a')).match.sessionId, 'session-a');
  assert.equal((await channel.resolveSelector('微信对话')).match.sessionId, 'session-c');
  const ambiguous = await channel.resolveSelector('session');
  assert.equal(ambiguous.match, undefined);
  assert.equal(ambiguous.candidates.length, 0, 'ids are matched exactly, not as substrings');

  // The rendered list is grouped by workspace and carries the index.
  const listing = await channel.renderCatalog(10);
  assert.match(listing, /微信会话/u);
  assert.match(listing, /1\. 微信对话操作指示/u);
});

await check('switching adopts an existing session and moves the reply stream', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-switch-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.listWorkspaces = async () => [{ id: 'w', path: 'D:\\x', title: '微信会话', sessionIds: ['session-c'] }];
  channel.listSessions = async () => [{ header: { id: 'session-c', createdAt: 1 }, live: false }];
  channel.readTitles = async () => [{ sessionId: 'session-c', status: 'fulfilled', value: { title: { title: '微信对话操作指示' } } }];
  const followed = [];
  channel.followSession = (request) => {
    followed.push(request.address.sessionId);
    return (async function* none() {})();
  };
  channel.resolveAgent = async () => ({ id: 'session-c' });
  channel.onBind = () => {};

  const binding = await channel.adoptSession('oc_z', { sessionId: 'session-c', title: '微信对话操作指示', workspace: '微信会话' });
  assert.equal(binding.sessionId, 'session-c');
  assert.equal(channel.bindings.oc_z.sessionId, 'session-c');
  // The persisted state must carry the new binding so a restart keeps it.
  const { readFile } = await import('node:fs/promises');
  const state = JSON.parse(await readFile(path.join(dir, 'state.json'), 'utf8'));
  assert.equal(state.bindings.oc_z.sessionId, 'session-c');
  // A follower is attached to the adopted session, not to a new one.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(followed, ['session-c']);
});

await check('new conversations are created inside a workspace', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-ws-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.followSession = () => (async function* none() {})();
  channel.resolveAgent = async () => ({ id: 'x' });
  channel.onBind = () => {};
  const requests = [];
  channel.createSession = async (request) => {
    requests.push(request);
    return { sessionId: request.sessionId };
  };
  // Without a workspace the session would be invisible in the desktop sidebar.
  await channel.createBinding('oc_w');
  assert.equal('workspaceId' in requests[0], false);
  await channel.useWorkspace(async (title) => ({ id: 'ws-1', title }));
  assert.equal(channel.workspaceId, 'ws-1');
  await channel.createBinding('oc_w2');
  assert.equal(requests[1].workspaceId, 'ws-1');
  assert.equal(channel.bindings.oc_w2.workspace, '飞书会话');
});

await check('every tool declares the wrapper object the registry requires', async () => {
  const { listSessionsTool, sendToFeishuTool, switchSessionTool } = await import('../lib/tools.js');
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-toolshape-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  for (const build of [sendToFeishuTool, listSessionsTool, switchSessionTool]) {
    const tool = build(channel);
    assert.equal(typeof tool.name, 'string');
    assert.equal(typeof tool.description, 'string');
    assert.equal(typeof tool.parameters, 'object');
    // `ctx.tools.register` throws unless `output` is `{ schema, render }`. A bare
    // JSON Schema there takes the whole plugin row down and surfaces only as
    // "entry did not activate", so the shape is asserted directly.
    assert.ok(tool.output && typeof tool.output === 'object', `${tool.name}: output must be an object`);
    assert.equal(tool.output.schema?.type, 'object', `${tool.name}: output.schema must be object-rooted`);
    assert.equal(typeof tool.output.render, 'function', `${tool.name}: output.render must be a function`);
    const value = await tool.execute({}, { agent: { id: 'session-x' } });
    const blocks = tool.output.render({}, value);
    assert.ok(
      Array.isArray(blocks) && blocks.length > 0 && blocks.every((block) => block.type === 'text'),
      `${tool.name}: render must return text blocks`,
    );
  }
});

await check('catalog accepts a SYNCHRONOUS workspace source', async () => {
  // `ctx.workspaceRegistry.list()` really is synchronous. Every other catalog test
  // used an async stub, which hid a `.catch is not a function` crash in the real
  // environment — so this one deliberately returns a bare array.
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-sync-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.listWorkspaces = () => [
    { id: 'w', path: 'D:\\Program\\DSH\\home\\dsh_wechat', title: '微信会话', sessionIds: ['session-c'] },
  ];
  channel.listSessions = () => [{ header: { id: 'session-c', createdAt: 5 }, live: true }];
  channel.readTitles = async () => [{ sessionId: 'session-c', status: 'fulfilled', value: { title: { title: '微信对话操作指示' } } }];
  const catalog = await channel.catalog();
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].title, '微信对话操作指示');
  assert.equal(catalog[0].workspace, '微信会话');
  // A throwing synchronous source must degrade to an empty catalog, not reject.
  channel.listSessions = () => {
    throw new Error('backend down');
  };
  assert.deepEqual(await channel.catalog(), []);
});

await check('adopting a session activates it before installing the framing', async () => {
  // Regression: installing the persona before activation logged "no scoped context"
  // and silently left an adopted conversation without the [渠道：飞书] framing.
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-adopt-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  const order = [];
  channel.listWorkspaces = async () => [{ id: 'w', path: 'D:\\x', title: '微信会话', sessionIds: ['session-c'] }];
  channel.listSessions = async () => [{ header: { id: 'session-c', createdAt: 1 }, live: false }];
  channel.readTitles = async () => [];
  channel.followSession = () => (async function* none() {})();
  channel.resolveAgent = async () => ({ id: 'session-c' });
  channel.prepareSession = async () => {
    order.push('activate');
  };
  channel.onBind = () => {
    order.push('bind');
  };

  const binding = await channel.adoptSession('oc_a', { sessionId: 'session-c', title: 't', workspace: '微信会话' });
  assert.equal(binding.sessionId, 'session-c');
  assert.deepEqual(order, ['activate', 'bind'], 'activation must precede framing installation');

  // A failing activation must not lose the binding, and must not throw into the
  // command handler: the chat stays usable and the failure is reported instead.
  const failing = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  failing.followSession = () => (async function* none() {})();
  failing.resolveAgent = async () => ({ id: 'session-d' });
  failing.prepareSession = async () => {
    throw new Error('session/not-found');
  };
  let bound = false;
  failing.onBind = () => {
    bound = true;
  };
  const kept = await failing.adoptSession('oc_b', { sessionId: 'session-d' });
  assert.equal(kept.sessionId, 'session-d');
  assert.equal(bound, true, 'framing is still attempted after a failed activation');
});

await check('every inbound prompt carries the phone framing', async () => {
  // The framing must ride the message, not only the prompt section: an adopted or
  // resumed session can lack the scoped agent context that section needs.
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-decorate-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  const prompt = channel.decoratePrompt('现在是几点？');
  assert.match(prompt, /^\[飞书消息\]/u);
  assert.match(prompt, /对方在手机上/u);
  assert.match(prompt, /看不到这台电脑的屏幕和文件系统/u);
  assert.match(prompt, /打开某个路径/u);
  assert.match(prompt, /图片或视频会显示成照片\/视频，其他文件会作为附件发过去/u);
  assert.match(prompt, /回复尽量简短，适合手机阅读/u);
  assert.ok(prompt.endsWith('现在是几点？'), 'the user text must survive verbatim at the end');
});

await check('target resolution is strict, so a foreign session cannot send here', async () => {
  // The cross-channel hazard: a session being driven here must never make the tool
  // pick some other chat just because it was touched recently. With a WeChat plugin
  // installed, that fallback turned unrelated output into Feishu messages.
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-strict-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.bindings.oc_bound = { chatId: 'oc_bound', sessionId: 'session-bound', createdAt: 0, lastUsedAt: 1 };
  channel.lastChatId = 'oc_bound';

  // The bound session resolves to its own chat.
  assert.equal(channel.resolveTarget({ agent: { id: 'session-bound' } }), 'oc_bound');
  // An unrelated session (e.g. the WeChat conversation) resolves to NOTHING, even
  // though a chat exists and `lastChatId` points at it.
  assert.equal(channel.resolveTarget({ agent: { id: 'session-wechat' } }), undefined);
  assert.equal(channel.resolveTarget({ agent: undefined }), undefined);
  assert.equal(channel.resolveTarget(undefined), undefined);

  // Consequently the send tool refuses instead of guessing a recipient.
  const { sendToFeishuTool } = await import('../lib/tools.js');
  const tool = sendToFeishuTool(channel);
  const refused = await tool.execute({ text: 'hi' }, { agent: { id: 'session-wechat' } });
  assert.equal(refused.delivered, false);
  assert.match(refused.detail, /no Feishu conversation is bound/u);
});

await check('the plugin ships no code, name or prompt that can reach another channel', async () => {
  // Requirement: nothing in this plugin may reference another channel's sender —
  // not a call, not a tool name in a prompt (which would hand the model that tool),
  // not a hardcoded identifier of another plugin. An adopted conversation is still
  // adoptable; this channel simply stays ignorant of who else might be watching it.
  const { readdir, readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const here = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = path.join(here, '..');
  // "lark"/"lark-cli" is Feishu's own toolchain and stays allowed; only another
  // channel's protocol, sender names and identifiers are forbidden.
  const forbidden = [/\bwechat\b/iu, /微信/u, /\bilink\b/iu, /notify_wechat/u, /send_to_wechat/u];
  const files = [path.join(pluginRoot, 'client.js'), path.join(pluginRoot, 'package.json'), path.join(pluginRoot, 'cordis.patch.yml')];
  for (const dir of [path.join(pluginRoot, 'lib')]) {
    for (const name of await readdir(dir)) if (name.endsWith('.js')) files.push(path.join(dir, name));
  }
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const pattern of forbidden) {
      assert.ok(
        !pattern.test(text),
        `${path.relative(pluginRoot, file)} matches ${String(pattern)}; this plugin must not reference another channel`,
      );
    }
  }

  // And the only sender it can reach is its own tool over lark-cli.
  const { FeishuChannel } = await import('../lib/channel.js');
  const { listSessionsTool, sendToFeishuTool, switchSessionTool } = await import('../lib/tools.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-only-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  const names = [sendToFeishuTool, listSessionsTool, switchSessionTool].map((build) => build(channel).name);
  assert.deepEqual(names, ['send_to_feishu', 'list_dsh_sessions', 'switch_dsh_session']);
  for (const name of names) assert.ok(!/wechat|微信/iu.test(name), `${name} must not name another channel`);

  // The CLI surface the channel drives is `im +messages-send` only.
  const cli = await readFile(path.join(pluginRoot, 'lib', 'lark-cli.js'), 'utf8');
  assert.match(cli, /'im', '\+messages-send'/u);
});

await check('saved settings change real behaviour', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-settings-'));
  const channel = new FeishuChannel({ config: { autoStart: false }, stateDir: dir, stagingDir: dir, log: () => {} });

  // presenceNote reaches the prompt and the persona section.
  await channel.applySettings({ presenceNote: '[渠道：飞书] 测试人格' });
  assert.match(channel.decoratePrompt('你好'), /测试人格/u);
  assert.match(channel.personaSection('oc_x').text, /测试人格/u);

  // maxReplyChars controls the split of one reply.
  await channel.applySettings({ maxReplyChars: 200 });
  const sent = [];
  channel.cli.sendText = async (message) => {
    sent.push(message.text);
    return { ok: true };
  };
  await channel.deliver('oc_x', 'a'.repeat(650));
  assert.equal(sent.length, 4, `expected 4 chunks at 200 chars, got ${sent.length}`);

  // allowCrossSessionNotify relaxes the strict target only when exactly one chat exists.
  channel.bindings.oc_single = { chatId: 'oc_single', sessionId: 'session-a', createdAt: 0, lastUsedAt: 0 };
  assert.equal(channel.resolveTarget({ agent: { id: 'session-other' } }), undefined);
  await channel.applySettings({ allowCrossSessionNotify: true });
  assert.equal(channel.resolveTarget({ agent: { id: 'session-other' } }), 'oc_single');
  // With two chats bound the relaxation must not guess.
  channel.bindings.oc_second = { chatId: 'oc_second', sessionId: 'session-b', createdAt: 0, lastUsedAt: 0 };
  assert.equal(channel.resolveTarget({ agent: { id: 'session-other' } }), undefined);

  // Settings survive a reload from the same state directory.
  const reopened = new FeishuChannel({ config: { autoStart: false }, stateDir: dir, stagingDir: dir, log: () => {} });
  await reopened.loadState();
  assert.equal(reopened.settings.maxReplyChars, 200);
  assert.equal(reopened.settings.presenceNote, '[渠道：飞书] 测试人格');
  assert.equal(reopened.settings.allowCrossSessionNotify, true);
});

await check('the settings API answers every route and rejects bad input', async () => {
  const { registerRoutes } = await import('../lib/http-routes.js');
  const { FeishuChannel } = await import('../lib/channel.js');
  const { ROUTE_DIAGNOSTICS, ROUTE_REFRESH, ROUTE_SETTINGS, ROUTE_STATUS, ROUTE_TOGGLE, ROUTE_CLIENT_ERROR, ROUTE_PREFIX } =
    await import('../lib/routes.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-api-'));
  const channel = new FeishuChannel({ config: { autoStart: false }, stateDir: dir, stagingDir: dir, log: () => {} });

  let registered;
  const ctx = {
    get: (name) => (name === 'webServer' ? { register: (route) => ((registered = route), () => {}) } : undefined),
  };
  const dispose = registerRoutes({ ctx, channel, log: () => {} });
  assert.equal(registered.path, ROUTE_PREFIX);
  assert.equal(registered.kind, 'prefix');
  assert.equal(typeof dispose, 'function');

  /**
   * Call the route handler with a minimal request/response pair.
   * @param {string} path - pathname.
   * @param {string} [method] - HTTP method.
   * @param {unknown} [body] - JSON body.
   * @returns {Promise<{ status: number, body: any }>} the response.
   */
  const call = async (path, method = 'GET', body) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const req = {
      url: path,
      method,
      async *[Symbol.asyncIterator]() {
        if (payload) yield Buffer.from(payload);
      },
    };
    const out = { status: 0, text: '' };
    const res = {
      writeHead: (status) => {
        out.status = status;
      },
      end: (text) => {
        out.text = text ?? '';
      },
    };
    await registered.handler(req, res);
    return { status: out.status, body: JSON.parse(out.text || '{}') };
  };

  const status = await call(ROUTE_STATUS);
  assert.equal(status.status, 200);
  assert.equal(typeof status.body.active, 'boolean');
  assert.equal(status.body.settings.maxReplyChars, 3_500);

  const read = await call(ROUTE_SETTINGS);
  assert.equal(read.status, 200);
  assert.equal(read.body.settings.mergeWindowMs, 20_000);
  assert.equal(read.body.defaults.mergeWindowMs, 20_000);

  const saved = await call(ROUTE_SETTINGS, 'POST', { maxReplyChars: 1_234 });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.settings.maxReplyChars, 1_234);
  assert.deepEqual(saved.body.applied, ['maxReplyChars']);

  const toggled = await call(ROUTE_TOGGLE, 'POST', { enabled: false });
  assert.equal(toggled.status, 200);
  assert.equal(toggled.body.enabled, false);

  const diag = await call(ROUTE_DIAGNOSTICS);
  assert.equal(diag.status, 200);
  assert.equal(typeof diag.body.logFile, 'string');
  assert.ok(Array.isArray(diag.body.tail));

  // Refresh re-reads the catalog; it exists so the page can update the count without
  // reloading, and a missing channel method here is a 500 the page would show.
  const refreshed = await call(ROUTE_REFRESH, 'POST', {});
  assert.equal(refreshed.status, 200);
  assert.equal(typeof refreshed.body.sessions, 'number');

  const recorded = await call(ROUTE_CLIENT_ERROR, 'POST', { scope: 'page', message: 'boom' });
  assert.deepEqual(recorded.body, { recorded: true });

  assert.equal((await call(`${ROUTE_PREFIX}/nope`)).status, 404);
  // A body that is not JSON is a 500 with a message, never a crashed handler.
  const broken = await (async () => {
    const out = { status: 0, text: '' };
    await registered.handler(
      { url: ROUTE_SETTINGS, method: 'POST', async *[Symbol.asyncIterator]() { yield Buffer.from('{not json'); } },
      { writeHead: (s) => (out.status = s), end: (t) => (out.text = t ?? '') },
    );
    return { status: out.status, body: JSON.parse(out.text || '{}') };
  })();
  assert.equal(broken.status, 500);
  assert.match(broken.body.error, /not valid JSON/u);
});

await check('the status switch cannot contradict the subscription', async () => {
  // The settings page renders `status.settings.autoStart` as its switch, so an
  // explicit stop must move that value too — otherwise the page shows "on" for a
  // channel that is off.
  const { FeishuChannel } = await import('../lib/channel.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-toggle-'));
  const channel = new FeishuChannel({ config: { autoStart: true }, stateDir: dir, stagingDir: dir, log: () => {} });
  await channel.loadState();
  await channel.unsubscribe();
  assert.equal(channel.settings.autoStart, false);
  assert.equal((await channel.status()).settings.autoStart, false);
  await channel.enable();
  assert.equal(channel.settings.autoStart, true);
  assert.equal((await channel.status()).settings.autoStart, true);
  await channel.stop();
});

await check('approval replies are read as decisions, numbers included', async () => {
  const { parseApprovalReply, presentApproval } = await import('../lib/interactions.js');
  // The prompt lists numbered options, so a phone reply of "1" or "2" must work.
  assert.equal(parseApprovalReply('1'), 'allowed-once');
  assert.equal(parseApprovalReply('2'), 'rejected');
  assert.equal(parseApprovalReply('允许'), 'allowed-once');
  assert.equal(parseApprovalReply('拒绝'), 'rejected');
  assert.equal(parseApprovalReply('YES'), 'allowed-once');
  assert.equal(parseApprovalReply('no'), 'rejected');
  // Denials win: "不允许" contains "允许", and must not be read as consent.
  assert.equal(parseApprovalReply('不允许'), 'rejected');
  assert.equal(parseApprovalReply('不可以'), 'rejected');
  // Anything else is not a decision.
  assert.equal(parseApprovalReply('帮我看看这个'), undefined);
  assert.equal(parseApprovalReply(''), undefined);

  const body = presentApproval({ toolName: 'pwsh', displayReason: { en: 'run a command', zh: '运行命令' } });
  assert.match(body, /pwsh/u);
  assert.match(body, /运行命令/u);
  assert.match(body, /回复 1 允许/u);
  assert.match(body, /回复 2 拒绝/u);
});

await check('question replies map numbered options and keep free text', async () => {
  const { parseQuestionReply, presentQuestions, readIndices } = await import('../lib/interactions.js');
  const questions = [
    { id: 'q1', question: '选一个', options: [{ label: '甲' }, { label: '乙' }, { label: '丙' }] },
    { id: 'q2', question: '补充说明' },
  ];
  const body = presentQuestions(questions);
  assert.match(body, /1\. 甲/u);
  assert.match(body, /回复编号/u);

  assert.deepEqual(readIndices('2', 3), [1]);
  assert.deepEqual(readIndices('1,3', 3), [0, 2]);
  assert.deepEqual(readIndices('1，3', 3), [0, 2]);
  assert.deepEqual(readIndices('5', 3), [], 'an out-of-range number is not a choice');
  assert.deepEqual(readIndices('乙', 3), [], 'a label is not a position');

  const byNumber = parseQuestionReply(questions, '2');
  assert.deepEqual(byNumber.answers[0], { id: 'q1', selected: ['乙'] });
  // The free-text question takes the same reply as its own answer.
  assert.equal(byNumber.answers[1].custom, '2');

  const freeText = parseQuestionReply(questions, '我想要丁');
  assert.deepEqual(freeText.answers[0], { id: 'q1', selected: [], custom: '我想要丁' });

  // Multi-select keeps every named option.
  const multi = parseQuestionReply([{ id: 'm', question: '多选', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true }], '1,3');
  assert.deepEqual(multi.answers[0].selected, ['A', 'C']);
});

await check('a pending prompt owns the next message and settles the turn', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const { parseApprovalReply, parseQuestionReply, presentQuestions } = await import('../lib/interactions.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-ask-'));
  const sent = [];
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.cli.sendText = async (message) => {
    sent.push(message.text);
    return { ok: true };
  };

  // An approval prompt is sent, and the next message settles it.
  const approval = channel.ask('oc_a', 'approval', '回复 1 允许 / 2 拒绝', parseApprovalReply);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(sent.length, 1);
  assert.equal(await channel.settleInteraction('oc_a', '1'), true);
  assert.equal(await approval, 'allowed-once');
  assert.equal(channel.interactions.size, 0);

  // A reply that is not a decision is consumed and the prompt is repeated, so the
  // blocked turn cannot be starved by a message it cannot use.
  const second = channel.ask('oc_a', 'approval', '回复 1 允许 / 2 拒绝', parseApprovalReply);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await channel.settleInteraction('oc_a', '顺便问个别的'), true);
  assert.match(sent.at(-1), /请回复上一条提示/u);
  assert.equal(await channel.settleInteraction('oc_a', '2'), true);
  assert.equal(await second, 'rejected');

  // A pending question accepts a number and returns the harness's answer shape.
  const questions = [{ id: 'q', question: '选一个', options: [{ label: '甲' }, { label: '乙' }] }];
  const asked = channel.ask('oc_a', 'question', presentQuestions(questions), (text) => parseQuestionReply(questions, text));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await channel.settleInteraction('oc_a', '2'), true);
  assert.deepEqual(await asked, { answers: [{ id: 'q', selected: ['乙'] }] });

  // `/cancel` withdraws instead of answering.
  const cancelled = channel.ask('oc_a', 'approval', 'x', parseApprovalReply);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(await channel.settleInteraction('oc_a', '/cancel'), true);
  assert.equal(await cancelled, undefined);
  assert.equal(channel.interactions.size, 0);

  // No pending prompt: the message is not consumed and goes on to the agent.
  assert.equal(await channel.settleInteraction('oc_a', '普通消息'), false);
});

await check('a withdrawn request resolves the waiter and clears the prompt', async () => {
  const { FeishuChannel } = await import('../lib/channel.js');
  const { parseApprovalReply } = await import('../lib/interactions.js');
  const dir = await mkdtemp(path.join(tmpdir(), 'feishu-abort-'));
  const channel = new FeishuChannel({ config: {}, stateDir: dir, stagingDir: dir, log: () => {} });
  channel.cli.sendText = async () => ({ ok: true });
  const controller = new AbortController();
  const pending = channel.ask('oc_b', 'approval', 'x', parseApprovalReply, controller.signal);
  await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  assert.equal(await pending, undefined);
  assert.equal(channel.interactions.size, 0);
});

await check('each versioned module names its own version', async () => {
  // A copy whose constant still says the previous version makes the log lie about
  // what is running, which is exactly the evidence used to debug a reload. The bump
  // script is supposed to keep them in step; this catches the case where it did not.
  const { readdir, readFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const lib = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib');
  const families = [
    { prefix: 'host', constant: 'HOST_VERSION' },
    { prefix: 'runtime', constant: 'RUNTIME_VERSION' },
  ];
  for (const { prefix, constant } of families) {
    for (const name of await readdir(lib)) {
      const match = new RegExp(`^${prefix}-v(\\d+)\\.js$`, 'u').exec(name);
      if (!match) continue;
      const text = await readFile(path.join(lib, name), 'utf8');
      const declared = new RegExp(`${constant} = 'v(\\d+)'`, 'u').exec(text);
      assert.ok(declared, `${name}: missing ${constant}`);
      assert.equal(declared[1], match[1], `${name}: ${constant} says v${declared[1]}`);
    }
  }
});

process.stdout.write(`\n${passed} passed, ${skipped} skipped, ${failures.length} failed\n`);
if (failures.length > 0) {
  for (const [label, error] of failures) {
    process.stdout.write(`\n--- ${label}\n${error?.stack ?? error}\n`);
  }
  process.exitCode = 1;
}
