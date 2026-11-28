/**
 * Out-of-band probe: drive the plugin's own LarkCli exactly as the channel does,
 * so a send failure can be classified without the DSH app.
 *
 * Usage: `node test/probe-cli.mjs <chatId>`
 */
import { LarkCli, resolveCliPath } from '../lib/lark-cli.js';

const chatId = process.argv[2];
if (!chatId) {
  process.stderr.write('usage: node test/probe-cli.mjs <chatId>\n');
  process.exit(2);
}

process.stdout.write(`cliPath = ${resolveCliPath()}\n`);
const cli = new LarkCli({ as: 'bot', logger: (line) => process.stdout.write(`[cli] ${line}\n`) });

try {
  const who = await cli.whoami();
  process.stdout.write(`whoami  = ${JSON.stringify(who)}\n`);
} catch (error) {
  process.stdout.write(`whoami FAILED: ${error?.constructor?.name}: ${error?.message}\n`);
  process.stdout.write(`stderr: ${String(error?.stderr ?? '').slice(0, 800)}\n`);
}

try {
  const sent = await cli.sendText({ chatId, text: '【probe】plugin LarkCli 出站测试' });
  process.stdout.write(`sendText ok = ${JSON.stringify(sent)}\n`);
} catch (error) {
  process.stdout.write(`sendText FAILED: ${error?.constructor?.name}: ${error?.message}\n`);
  process.stdout.write(`code=${String(error?.code)}\n`);
  process.stdout.write(`stderr: ${String(error?.stderr ?? '').slice(0, 1500)}\n`);
  process.stdout.write(`envelope: ${JSON.stringify(error?.envelope ?? null).slice(0, 1500)}\n`);
}

cli.dispose();
