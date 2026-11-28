/**
 * Answering the harness's interactive prompts over Feishu.
 *
 * Two things normally require a decision the agent cannot make alone: a permission
 * prompt (may this action run?) and a structured question (which of these options do
 * you want?). Both are answered in the desktop conversation pane through a scoped
 * waterfall event, where an answerer claims the request by returning an outcome or
 * delegates with `next()`.
 *
 * A user whose only device is the phone never sees that pane, and the harness's own
 * answerer fails closed — so the turn stalls with no way to continue. This module
 * renders those prompts as chat messages and reads the reply back into the shape the
 * harness expects. The listeners that use it are registered by the host with
 * `{ global: true, prepend: true }` so they run *before* the desktop answerer: a
 * claimed request never opens a dialog on the PC.
 *
 * Everything here is pure, so the parsing can be tested without a channel.
 *
 * @module dsh-feishu-plugin/interactions
 */

/** Words that allow, in both languages this plugin's users write. */
const ALLOW_WORDS = ['允许', '同意', '可以', '好', '行', 'yes', 'y', 'allow', 'ok', 'okay'];

/** Words that deny. Checked first, because "不允许"/"不可以" contain the allow words. */
const DENY_WORDS = ['拒绝', '不允许', '不可以', '不行', '不要', '否', 'no', 'n', 'deny', 'reject', 'cancel', '取消'];

/**
 * Read a permission decision from a reply.
 *
 * Numbers are accepted because the prompt lists two numbered options — that is the
 * whole point of answering from a phone keyboard. Matched whole-word (plus a leading
 * "1 " form) rather than by substring, so "不可以" denies and "可以" allows without
 * one shadowing the other. An unrecognised reply returns undefined and is never read
 * as a denial.
 * @param {string} reply - the user's message.
 * @returns {'allowed-once' | 'rejected' | undefined} the outcome, or undefined when the text is not a decision.
 */
export function parseApprovalReply(reply) {
  const text = String(reply ?? '').trim().toLowerCase();
  if (text === '') return undefined;
  if (text === '1') return 'allowed-once';
  if (text === '2') return 'rejected';
  if (DENY_WORDS.some((word) => text === word || text.startsWith(`${word} `))) return 'rejected';
  if (ALLOW_WORDS.some((word) => text === word || text.startsWith(`${word} `))) return 'allowed-once';
  return undefined;
}

/**
 * Render a permission prompt for the chat, with the choices numbered.
 * @param {{ toolName?: string, reason?: string, displayReason?: Record<string, string> }} request - the harness's approval request.
 * @returns {string} the message body.
 */
export function presentApproval(request) {
  const record = request && typeof request === 'object' ? request : {};
  const toolName = typeof record.toolName === 'string' && record.toolName ? record.toolName : '某个操作';
  const localized = record.displayReason && typeof record.displayReason === 'object' ? record.displayReason.zh ?? record.displayReason.en : undefined;
  const reason = [localized, record.reason].find((value) => typeof value === 'string' && value !== '');
  const lines = [`🔐 需要你确认：${toolName}`];
  if (typeof reason === 'string') lines.push('', reason);
  lines.push('', '回复 1 允许（仅本次）', '回复 2 拒绝');
  return lines.join('\n');
}

/**
 * Render structured questions for the chat.
 *
 * Options are numbered so the reply can be digits rather than a full label.
 * @param {Array<{ id: string, question: string, detail?: string, options?: Array<{ label: string, description?: string }>, multiSelect?: boolean }>} questions - the questions to render.
 * @returns {string} the message body.
 */
export function presentQuestions(questions) {
  const list = Array.isArray(questions) ? questions : [];
  const blocks = [];
  for (const [index, item] of list.entries()) {
    const lines = [];
    lines.push(list.length > 1 ? `${index + 1}. ${item.question}` : item.question);
    if (typeof item.detail === 'string' && item.detail !== '') lines.push(item.detail);
    const options = Array.isArray(item.options) ? item.options : [];
    if (options.length > 0) {
      lines.push('');
      for (const [optionIndex, option] of options.entries()) {
        const suffix = option.description === undefined ? '' : ` — ${option.description}`;
        lines.push(`${optionIndex + 1}. ${option.label}${suffix}`);
      }
      lines.push('');
      lines.push(item.multiSelect === true ? '回复编号（可多个，如 1,3），或直接回复你的答案' : '回复编号，或直接回复你的答案');
    } else {
      lines.push('', '直接回复你的答案');
    }
    blocks.push(lines.join('\n'));
  }
  return blocks.join('\n\n');
}

/**
 * Read the option positions named in a reply.
 *
 * Accepts `2`, `1,3`, `1 3`, and the full-width comma a Chinese keyboard produces.
 * Every number must name a real option, so "5" against three options is not read as
 * a choice.
 * @param {string} text - the user's reply.
 * @param {number} optionCount - how many options the question offers.
 * @returns {number[]} zero-based positions, in the order written.
 */
export function readIndices(text, optionCount) {
  if (optionCount === 0) return [];
  if (!/^[\d\s,，、]+$/u.test(text)) return [];
  const parts = text.split(/[\s,，、]+/u).filter((part) => part !== '');
  /** @type {number[]} */
  const indices = [];
  for (const part of parts) {
    const value = Number.parseInt(part, 10);
    if (!Number.isInteger(value) || value < 1 || value > optionCount) return [];
    indices.push(value - 1);
  }
  return indices;
}

/**
 * Read answers from a reply, one per question.
 *
 * A reply of numbers picks those options; any other text becomes a free-form answer.
 * Text is never rejected: refusing to understand a user leaves them stuck at a prompt,
 * which is the problem this module exists to solve.
 * @param {Array<{ id: string, options?: Array<{ label: string }>, multiSelect?: boolean }>} questions - the questions being answered.
 * @param {string} reply - the user's message.
 * @returns {{ answers: Array<{ id: string, selected: string[], custom?: string }> }} the harness's answer shape.
 */
export function parseQuestionReply(questions, reply) {
  const text = String(reply ?? '').trim();
  const list = Array.isArray(questions) ? questions : [];
  const answers = list.map((item) => {
    const options = Array.isArray(item.options) ? item.options : [];
    const indices = readIndices(text, options.length);
    if (indices.length > 0) {
      const selected = indices.map((index) => options[index]?.label ?? '').filter((label) => label !== '');
      return { id: item.id, selected: item.multiSelect === true ? selected : selected.slice(0, 1) };
    }
    if (options.length === 0) return { id: item.id, selected: [], custom: text };
    const matched = options.find((option) => option.label === text);
    return matched === undefined ? { id: item.id, selected: [], custom: text } : { id: item.id, selected: [matched.label] };
  });
  return { answers };
}
