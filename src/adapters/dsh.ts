/**
 * dsh 适配层 —— 本插件唯一允许调用 DSH 框架的文件。
 * 上层 src/index.ts 只依赖本文件导出的窄接口，不直接接触框架。
 *
 * 以下签名为对照本机安装（/opt/dsh 下 @deepseek-ai/dsh-tool-cordis 的
 * api-catalog 与 @deepseek-ai/dsh-agent-loop 实现）整理的实际 API：
 *
 * ── 事件 ctx.on(event, listener, opts?) ──
 * opts.global = true：接收所有 agent 的作用域事件（否则只收非作用域事件）。
 * opts.prepend = true：waterfall 监听器插到最前，先 next() 拿上游结果再改写。
 *
 * 'agent/pre-step'（waterfall）
 *   payload: { agent: Agent; messages: UserMessage[]; turn: number; step: number;
 *              signal: AbortSignal; modelSelection: Readonly<ModelSelection> }
 *   next:   () => Promise<PreStepDecision>
 *   PreStepDecision = { kind: 'reject' }
 *                   | { kind: 'enter'; messages: UserMessage[]; startsRequestSeries?: true }
 *   规范写法：const decision = await next();
 *            return { ...decision, messages: [...decision.messages, notice] }
 *   （官方同款参考：@deepseek-ai/dsh-action-cards、dsh-agent 的 installModelSelection）
 *
 * 'agent/turn-stopping'（serial）
 *   payload: { agent: Agent; turn: number; signal: AbortSignal }
 *   轮次即将关闭（模型无待响应工具调用/ steer）；监听器可 agent.steer(msg) 续跑一步。
 *
 * 'agent/assistant-stream'（emit）
 *   payload: { agent: Agent; frame: AssistantStreamFrame }
 *   frame = start  { attemptId; revision; turn; step }
 *         | chunk  { attemptId; revision; index; time; chunk: StreamChunk }
 *         | end    { attemptId; revision; index; outcome }
 *   outcome = { kind: 'committed'; eventType: 'assistant/message' | 'assistant/attempt'; seq }
 *            | { kind: 'abandoned' }
 *   StreamChunk 中 { type: 'text-delta'; index: number; text: string } 即正文增量。
 *
 * 'agent/disposed'（emit）payload: { agent: Agent }。
 *
 * ── 服务 ──
 * ctx.commands.register(definition: CommandDefinition): () => void
 *   CommandDefinition = { name: string; description: string; input?;
 *                         handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult> }
 *   CommandInvocation = { commandId; agent: Agent; rawInput: string; attachments; signal: AbortSignal }
 *   CommandResult = { kind: 'success'; text?: string; sourceEventSeq? }
 *                 | { kind: 'error'; text: string }
 * ctx.effect(setup: () => Generator, label?)：把注册/清理收进插件生命周期。
 *
 * ── Agent（dsh-agent-loop 实现）──
 * agent.id 即 SessionId。
 * agent.steer(input)   = send(input, 'next-step', 唤醒)   —— 插到下一步并唤醒
 * agent.inject(input)  = send(input, 'next-step', 不唤醒) —— 插到下一步，等其他输入唤醒
 * agent.followup(input)= send(input, 'next-turn', 唤醒)
 *
 * ── 消息工厂（import from '@deepseek-ai/dsh-llm'，随 dsh 安装解析）──
 * createUserMessage(input: { content: { type: 'text'; text: string }[]; source }): UserMessage
 *   生成冻结、带稳定 id 的 user 消息。
 * 插件通知消息的 source 惯例：{ kind: '<plugin-kind>', form: 'notice', summary }
 *   （参考 action-cards 的 'action-cards' / dsh-agent 的 'model-selection'）。
 *
 * ── 与设计稿的偏差（按真实 API 校正，行为语义不变）──
 * 1. 设计稿写在 agent/inbox + agent/inserted 注入；实测 'agent/inbox/inserted' 是 emit
 *    通知（void，读得到消息但改不了本次请求），注入改在 'agent/pre-step' waterfall
 *    末尾追加一条通知消息——同样满足“只在请求边缘附加、绝不重写用户 prompt”。
 * 2. 设计稿写在 turn-stopping 做“context 替换”；会话日志不可变、无原地替换 API，
 *    按设计稿预留的 steer 通道做一次性纠正（每轮最多一次，防循环）。
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';

/** 插件用到的 Agent 窄面（完整类型在 dsh-agent，此处只取所需成员）。 */
export interface DshAgent {
  readonly id: string;
  steer(input: unknown): void;
}

/** 命令处理结果（与框架 CommandResult 对齐）。 */
export type CommandOutcome =
  | { kind: 'success'; text: string }
  | { kind: 'error'; text: string };

/**
 * 框架监听器的宽松签名。各事件的真实载荷见文件头注释，
 * 由各个 hook 在内部收敛，调用方拿到的都是强类型回调。
 */
type FrameworkListener = (payload: any, next?: () => Promise<any>) => unknown;

/** 插件可见的上下文窄面。 */
export interface DshContext {
  on(event: string, listener: FrameworkListener, options?: { global?: boolean; prepend?: boolean }): void;
  commands: { register(definition: unknown): () => void };
  effect(setup: () => Generator<unknown, void, unknown>, label?: string): void;
}

/** 本插件通知消息的 source.kind。 */
const SOURCE_KIND = 'tone-filter';

/** 统一 fail-open：记录后放行，绝不把异常抛回框架。 */
function failOpen(label: string, error: unknown): void {
  console.warn(`[tone-filter] ${label} failed, passthrough:`, error);
}

/** 生成一条插件通知消息（user 角色 + 自定义 source，UI 按 notice 呈现）。 */
export function createNoticeMessage(summary: string, text: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'notice', summary },
  });
}

/** 把纠正通知 steer 进 agent（插到下一步执行并唤醒）。 */
export function steerNotice(agent: DshAgent, summary: string, text: string): void {
  agent.steer(createNoticeMessage(summary, text));
}

/**
 * 生成前注入：在 agent/pre-step 的 decision 末尾追加一条短指令。
 * instructionFor 返回 undefined/空串表示本步不注入；
 * 任何失败（含 instructionFor 抛错）直接放行原 decision。
 */
export function hookPreStepInstruction(
  ctx: DshContext,
  instructionFor: (agent: DshAgent, turn: number) => string | undefined,
): void {
  ctx.on('agent/pre-step', async (raw: any, next?: () => Promise<any>) => {
    const decision = (await (next as () => Promise<any>)()) as { kind: string; messages?: unknown[] };
    const agent = raw.agent as DshAgent;
    const signal = raw.signal as AbortSignal | undefined;
    // 只改 enter 决策；空消息步（被循环跳过的首步/空续步）不注入。
    if (decision.kind !== 'enter' || !Array.isArray(decision.messages) || decision.messages.length === 0)
      return decision;
    if (signal?.aborted === true)
      return decision;
    let instruction: string | undefined;
    try {
      instruction = instructionFor(agent, raw.turn as number);
    } catch (error) {
      failOpen('pre-step instruction', error);
      return decision;
    }
    if (instruction === undefined || instruction.length === 0)
      return decision;
    try {
      const notice = createNoticeMessage(`tone: ${instruction.slice(0, 24)}`, instruction);
      return { ...decision, messages: [...decision.messages, notice] };
    } catch (error) {
      failOpen('pre-step append', error);
      return decision;
    }
  }, { global: true, prepend: true });
}

/**
 * 生成后过滤：轮次即将关闭时回调（serial，同步执行）。
 * aborted = true 表示用户中断，调用方应放弃纠正。
 */
export function hookTurnStopping(
  ctx: DshContext,
  onStopping: (agent: DshAgent, turn: number, aborted: boolean) => void,
): void {
  ctx.on('agent/turn-stopping', (raw: any) => {
    try {
      const agent = raw.agent as DshAgent;
      const signal = raw.signal as AbortSignal | undefined;
      onStopping(agent, raw.turn as number, signal?.aborted === true);
    } catch (error) {
      failOpen('turn-stopping', error);
    }
  }, { global: true });
}

/** assistant-stream 翻译层：只把本插件关心的帧转成强类型回调。 */
export interface AssistantStreamHandlers {
  onAttemptStart(agent: DshAgent, turn: number): void;
  onTextDelta(agent: DshAgent, text: string): void;
  onAttemptAbandoned(agent: DshAgent): void;
}

export function hookAssistantStream(ctx: DshContext, handlers: AssistantStreamHandlers): void {
  ctx.on('agent/assistant-stream', (raw: any) => {
    try {
      const agent = raw.agent as DshAgent;
      const frame = raw.fr
