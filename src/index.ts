/**
 * 口吻滤镜（tone-filter）—— 轻量“生成前注入 + 生成后废话过滤”插件。
 *
 * 设计约束（来自需求方）：
 * - 不写长系统提示词、不覆盖 AI 原有思考逻辑，只在请求边缘附加 ≤30 字指令；
 * - 生成后只剔除典型“AI 味”前缀/后缀，不重写正文；
 * - 异常一律 fail-open，拦截/注入失败直接放行；
 * - 状态纯内存，随会话销毁；
 * - 所有 DSH 框架调用收敛在 src/adapters/dsh.ts。
 *
 * 模式：/tone human|concise|cute|off，默认 human。
 */

import {
  type DshAgent,
  type DshContext,
  hookAgentDisposed,
  hookAssistantStream,
  hookPreStepInstruction,
  hookTurnStopping,
  registerCommand,
  steerNotice,
} from './adapters/dsh.js';

export type ToneMode = 'human' | 'concise' | 'cute' | 'off';

const MODES: readonly ToneMode[] = ['human', 'concise', 'cute', 'off'];
const DEFAULT_MODE: ToneMode = 'human';

/** 模式说明（命令反馈用）。 */
const MODE_LABEL: Record<ToneMode, string> = {
  human: '真人化（朋友聊天、短句口语化）',
  concise: '极简（只给结论，能少说一句绝不多说）',
  cute: '轻快（带语气词，轻松幽默）',
  off: '已关闭（恢复原生腔调）',
};

/**
 * 生成前注入指令。硬约束：含 "[口吻] " 前缀后 ≤30 字。
 * human 26 字 / concise 23 字 / cute 20 字。
 */
const TONE_INSTRUCTION: Record<Exclude<ToneMode, 'off'>, string> = {
  human: '[口吻] 像朋友聊天，短句直接说重点，禁"综上所述"',
  concise: '[口吻] 只给结论，能少说一句绝不多说，禁铺垫',
  cute: '[口吻] 像朋友开玩笑，带语气词，轻松点',
};

/** 典型“AI 味”前缀（命中且后接分隔符才剥，避免误伤“作为AI从业者”这类正文）。 */
const FLUFF_PREFIXES: readonly string[] = [
  '作为一个ai', '作为ai', '作为人工智能', '作为一个人工智能',
  '作为一个语言模型', '作为语言模型', '作为一个大型语言模型',
  '很高兴为你解答', '很高兴为你服务', '很高兴为您解答', '很高兴为您服务', '很高兴见到你',
  '总的来说', '总而言之', '综上所述', '归纳一下',
  '需要注意的是', '需要提醒的是', '需要指出的是', '值得一提的是',
  '希望这能帮到你', '希望这对你有帮助', '希望对你有帮助', '希望以上内容对你有所帮助',
];

/** 典型“AI 味”后缀（长句在前，优先匹配更具体的说法）。 */
const FLUFF_SUFFIXES: readonly string[] = [
  '如果还有其他问题，欢迎随时提问', '如果你还有其他问题，欢迎随时提问',
  '欢迎随时提问', '随时问我', '有需要随时找我', '如还有疑问', '如有其他问题',
  '希望以上内容对你有所帮助', '希望这些信息对你有帮助', '希望这个回答对你有帮助',
  '希望本次回答对你有帮助', '希望这能帮到你', '希望这对你有帮助', '希望对你有帮助',
  '总的来说', '总而言之', '综上所述', '需要注意的是',
  '祝你使用愉快', '祝您使用愉快',
];

const SEPARATOR_CHARS = ' \t\r\n,，、。.！!？?；;：:·—–-\'"“”‘’()（）[]【】';
const SENTENCE_END_CHARS = '。！？!?.';

/** 前缀命中后用：连句号一起清（那是废话子句自己的句读）。 */
function trimLeadSeparators(text: string): string {
  let i = 0;
  while (i < text.length && SEPARATOR_CHARS.includes(text[i])) i += 1;
  return text.slice(i);
}

/** 后缀命中后用：保留正文自身的句末标点，只清连接性分隔符（如“方案可行，”的逗号）。 */
function trimTrailConnective(text: string): string {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (!SEPARATOR_CHARS.includes(ch) || SENTENCE_END_CHARS.includes(ch)) break;
    end -= 1;
  }
  return text.slice(0, end);
}

/** 后缀匹配前用：连句末标点一起清，让短语能贴到末尾。 */
function trimTrailAll(text: string): string {
  let end = text.length;
  while (end > 0 && SEPARATOR_CHARS.includes(text[end - 1])) end -= 1;
  return text.slice(0, end);
}

function matchesPrefix(text: string, phrase: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.startsWith(phrase)) return false;
  if (phrase.length === lower.length) return true;
  return SEPARATOR_CHARS.includes(lower[phrase.length]);
}

function matchesSuffix(text: string, phrase: string): boolean {
  const lower = text.toLowerCase();
  if (!lower.endsWith(phrase)) return false;
  if (phrase.length === lower.length) return true;
  return SEPARATOR_CHARS.includes(lower[lower.length - phrase.length - 1]);
}

/**
 * 剔除正文首尾的“AI 味”短语，中间正文逐字保留（含其自身标点）。
 * 整条都是废话时返回原文（调用方据此判定“无可救药”，不触发纠正）。
 */
export function stripFluff(text: string): string {
  let out = text.trim();
  for (let round = 0; round < 8; round += 1) {
    let stripped = false;
    for (const phrase of FLUFF_PREFIXES) {
      if (matchesPrefix(out, phrase)) {
        out = trimLeadSeparators(out.slice(phrase.length));
        stripped = true;
        break;
      }
    }
    if (!stripped) {
      // 后缀匹配用“去掉尾部标点”的副本，命中后从副本里切，
      // 再只清连接性分隔符，保留正文自身的结尾标点（如“方案分三步。”的句号）。
      const body = trimTrailAll(out);
      for (const phrase of FLUFF_SUFFIXES) {
        if (matchesSuffix(body, phrase)) {
          out = trimTrailConnective(body.slice(0, body.length - phrase.length));
          stripped = true;
          break;
        }
      }
    }
    if (!stripped) break;
  }
  return out.length === 0 ? text : out;
}

// ── 内存状态（随会话销毁） ──
type AgentId = string;

/** 每个会话当前口吻模式；缺省为 human。 */
const modes = new Map<AgentId, ToneMode>();
/** 每个 agent 最近一次 attempt 的正文（按 turn 归属）。 */
const turnTexts = new Map<AgentId, { turn: number; text: string }>();
/** 已注入过指令的 turn，保证每轮至多追加一条。 */
const lastInjectedTurn = new Map<AgentId, number>();
/** 已执行过纠正的 turn，保证每轮至多 steer 一次，防止循环。 */
const lastSteeredTurn = new Map<AgentId, number>();

function modeOf(agentId: AgentId): ToneMode {
  return modes.get(agentId) ?? DEFAULT_MODE;
}

function forgetAgent(agentId: AgentId): void {
  modes.delete(agentId);
  turnTexts.delete(agentId);
  lastInjectedTurn.delete(agentId);
  lastSteeredTurn.delete(agentId);
}

/** 插件入口：注册全部钩子与 /tone 命令。 */
export function apply(ctx: DshContext): void {
  // 1) 生成前注入：每个 turn 的首个非空步，在请求末尾追加一条 ≤30 字指令。
  hookPreStepInstruction(ctx, (agent: DshAgent, turn: number) => {
    const mode = modeOf(agent.id);
    if (mode === 'off') return undefined;
    if (lastInjectedTurn.get(agent.id) === turn) return undefined;
    lastInjectedTurn.set(agent.id, turn);
    return TONE_INSTRUCTION[mode];
  });

  // 2) 正文跟踪：累计本轮最新一次 attempt 的正文，供生成后过滤使用。
  hookAssistantStream(ctx, {
    onAttemptStart(agent: DshAgent, turn: number) {
      turnTexts.set(agent.id, { turn, text: '' });
    },
    onTextDelta(agent: DshAgent, text: string) {
      const current = turnTexts.get(agent.id);
      if (current !== undefined) current.text += text;
    },
    onAttemptAbandoned(agent: DshAgent) {
      turnTexts.delete(agent.id);
    },
  });

  // 3) 生成后废话过滤：命中典型“AI 味”前后缀时，steer 一条一次性纠正
  //    （附本地剥离后的正文，模型只需原样重发，不重写正文）。
  hookTurnStopping(ctx, (agent: DshAgent, turn: number, aborted: boolean) => {
    if (aborted) return;
    if (modeOf(agent.id) === 'off') return;
    if (lastSteeredTurn.get(agent.id) === turn) return;
    const current = turnTexts.get(agent.id);
    if (current === undefined || current.turn !== turn) return;
    if (current.text.trim().length === 0) return;
    const stripped = stripFluff(current.text);
    if (stripped === current.text || stripped.trim().length === 0) return;
    lastSteeredTurn.set(agent.id, turn);
    steerNotice(agent, 'tone correction',
      `[口吻滤镜] 上一条回复带客套话，请原样重发下面正文，不要加任何前后缀：\n${stripped}`);
  });

  // 4) 状态随会话销毁。
  hookAgentDisposed(ctx, (agent: DshAgent) => forgetAgent(agent.id));

  // 5) /tone 模式切换命令。
  registerCommand(ctx, 'tone', '切换口吻滤镜：/tone human|concise|cute|off',
    (agent: DshAgent, rawInput: string) => {
      const arg = rawInput.trim().toLowerCase();
      if (arg.length === 0) {
        return { kind: 'success', text: `当前口吻：${MODE_LABEL[modeOf(agent.id)]}（可切 human / concise / cute / off）` };
      }
      if (!MODES.includes(arg as ToneMode)) {
        return { kind: 'error', text: '用法：/tone human|concise|cute|off' };
      }
      const mode = arg as ToneMode;
      modes.set(agent.id, mode);
      return { kind: 'success', text: `口吻滤镜已切换：${MODE_LABEL[mode]}` };
    });
}

/** 命令注册依
