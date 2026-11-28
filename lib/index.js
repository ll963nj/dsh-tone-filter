// src/adapters/dsh.ts
import { createUserMessage } from "@deepseek-ai/dsh-llm";
var SOURCE_KIND = "tone-filter";
function failOpen(label, error) {
  console.warn(`[tone-filter] ${label} failed, passthrough:`, error);
}
function createNoticeMessage(summary, text) {
  return createUserMessage({
    content: [{ type: "text", text }],
    source: { kind: SOURCE_KIND, form: "notice", summary }
  });
}
function steerNotice(agent, summary, text) {
  agent.steer(createNoticeMessage(summary, text));
}
function hookPreStepInstruction(ctx, instructionFor) {
  ctx.on("agent/pre-step", async (raw, next) => {
    const decision = await next();
    const agent = raw.agent;
    const signal = raw.signal;
    if (decision.kind !== "enter" || !Array.isArray(decision.messages) || decision.messages.length === 0)
      return decision;
    if (signal?.aborted === true)
      return decision;
    let instruction;
    try {
      instruction = instructionFor(agent, raw.turn);
    } catch (error) {
      failOpen("pre-step instruction", error);
      return decision;
    }
    if (instruction === void 0 || instruction.length === 0)
      return decision;
    try {
      const notice = createNoticeMessage(`tone: ${instruction.slice(0, 24)}`, instruction);
      return { ...decision, messages: [...decision.messages, notice] };
    } catch (error) {
      failOpen("pre-step append", error);
      return decision;
    }
  }, { global: true, prepend: true });
}
function hookTurnStopping(ctx, onStopping) {
  ctx.on("agent/turn-stopping", (raw) => {
    try {
      const agent = raw.agent;
      const signal = raw.signal;
      onStopping(agent, raw.turn, signal?.aborted === true);
    } catch (error) {
      failOpen("turn-stopping", error);
    }
  }, { global: true });
}
function hookAssistantStream(ctx, handlers) {
  ctx.on("agent/assistant-stream", (raw) => {
    try {
      const agent = raw.agent;
      const frame = raw.frame;
      if (frame.type === "start") {
        handlers.onAttemptStart(agent, frame.turn);
      } else if (frame.type === "chunk" && frame.chunk?.type === "text-delta" && typeof frame.chunk.text === "string") {
        handlers.onTextDelta(agent, frame.chunk.text);
      } else if (frame.type === "end" && frame.outcome?.kind === "abandoned") {
        handlers.onAttemptAbandoned(agent);
      }
    } catch (error) {
      failOpen("assistant-stream", error);
    }
  }, { global: true });
}
function hookAgentDisposed(ctx, onDisposed) {
  ctx.on("agent/disposed", (raw) => {
    try {
      onDisposed(raw.agent);
    } catch (error) {
      failOpen("agent-disposed", error);
    }
  }, { global: true });
}
function registerCommand(ctx, name, description, handler) {
  ctx.effect(function* () {
    yield ctx.commands.register({
      name,
      description,
      handler: async (invocation) => {
        try {
          const agent = invocation.agent;
          const rawInput = typeof invocation.rawInput === "string" ? invocation.rawInput : "";
          return await handler(agent, rawInput);
        } catch (error) {
          failOpen("command handler", error);
          return { kind: "error", text: "\u53E3\u543B\u6EE4\u955C\u5185\u90E8\u51FA\u9519\uFF0C\u5DF2\u653E\u884C\uFF0C\u5BF9\u8BDD\u4E0D\u53D7\u5F71\u54CD\u3002" };
        }
      }
    });
  }, `${SOURCE_KIND}: command registration`);
}

// src/index.ts
var MODES = ["human", "concise", "cute", "off"];
var DEFAULT_MODE = "human";
var MODE_LABEL = {
  human: "\u771F\u4EBA\u5316\uFF08\u670B\u53CB\u804A\u5929\u3001\u77ED\u53E5\u53E3\u8BED\u5316\uFF09",
  concise: "\u6781\u7B80\uFF08\u53EA\u7ED9\u7ED3\u8BBA\uFF0C\u80FD\u5C11\u8BF4\u4E00\u53E5\u7EDD\u4E0D\u591A\u8BF4\uFF09",
  cute: "\u8F7B\u5FEB\uFF08\u5E26\u8BED\u6C14\u8BCD\uFF0C\u8F7B\u677E\u5E7D\u9ED8\uFF09",
  off: "\u5DF2\u5173\u95ED\uFF08\u6062\u590D\u539F\u751F\u8154\u8C03\uFF09"
};
var TONE_INSTRUCTION = {
  human: '[\u53E3\u543B] \u50CF\u670B\u53CB\u804A\u5929\uFF0C\u77ED\u53E5\u76F4\u63A5\u8BF4\u91CD\u70B9\uFF0C\u7981"\u7EFC\u4E0A\u6240\u8FF0"',
  concise: "[\u53E3\u543B] \u53EA\u7ED9\u7ED3\u8BBA\uFF0C\u80FD\u5C11\u8BF4\u4E00\u53E5\u7EDD\u4E0D\u591A\u8BF4\uFF0C\u7981\u94FA\u57AB",
  cute: "[\u53E3\u543B] \u50CF\u670B\u53CB\u5F00\u73A9\u7B11\uFF0C\u5E26\u8BED\u6C14\u8BCD\uFF0C\u8F7B\u677E\u70B9"
};
var FLUFF_PREFIXES = [
  "\u4F5C\u4E3A\u4E00\u4E2Aai",
  "\u4F5C\u4E3Aai",
  "\u4F5C\u4E3A\u4EBA\u5DE5\u667A\u80FD",
  "\u4F5C\u4E3A\u4E00\u4E2A\u4EBA\u5DE5\u667A\u80FD",
  "\u4F5C\u4E3A\u4E00\u4E2A\u8BED\u8A00\u6A21\u578B",
  "\u4F5C\u4E3A\u8BED\u8A00\u6A21\u578B",
  "\u4F5C\u4E3A\u4E00\u4E2A\u5927\u578B\u8BED\u8A00\u6A21\u578B",
  "\u5F88\u9AD8\u5174\u4E3A\u4F60\u89E3\u7B54",
  "\u5F88\u9AD8\u5174\u4E3A\u4F60\u670D\u52A1",
  "\u5F88\u9AD8\u5174\u4E3A\u60A8\u89E3\u7B54",
  "\u5F88\u9AD8\u5174\u4E3A\u60A8\u670D\u52A1",
  "\u5F88\u9AD8\u5174\u89C1\u5230\u4F60",
  "\u603B\u7684\u6765\u8BF4",
  "\u603B\u800C\u8A00\u4E4B",
  "\u7EFC\u4E0A\u6240\u8FF0",
  "\u5F52\u7EB3\u4E00\u4E0B",
  "\u9700\u8981\u6CE8\u610F\u7684\u662F",
  "\u9700\u8981\u63D0\u9192\u7684\u662F",
  "\u9700\u8981\u6307\u51FA\u7684\u662F",
  "\u503C\u5F97\u4E00\u63D0\u7684\u662F",
  "\u5E0C\u671B\u8FD9\u80FD\u5E2E\u5230\u4F60",
  "\u5E0C\u671B\u8FD9\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u5E0C\u671B\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u5E0C\u671B\u4EE5\u4E0A\u5185\u5BB9\u5BF9\u4F60\u6709\u6240\u5E2E\u52A9"
];
var FLUFF_SUFFIXES = [
  "\u5982\u679C\u8FD8\u6709\u5176\u4ED6\u95EE\u9898\uFF0C\u6B22\u8FCE\u968F\u65F6\u63D0\u95EE",
  "\u5982\u679C\u4F60\u8FD8\u6709\u5176\u4ED6\u95EE\u9898\uFF0C\u6B22\u8FCE\u968F\u65F6\u63D0\u95EE",
  "\u6B22\u8FCE\u968F\u65F6\u63D0\u95EE",
  "\u968F\u65F6\u95EE\u6211",
  "\u6709\u9700\u8981\u968F\u65F6\u627E\u6211",
  "\u5982\u8FD8\u6709\u7591\u95EE",
  "\u5982\u6709\u5176\u4ED6\u95EE\u9898",
  "\u5E0C\u671B\u4EE5\u4E0A\u5185\u5BB9\u5BF9\u4F60\u6709\u6240\u5E2E\u52A9",
  "\u5E0C\u671B\u8FD9\u4E9B\u4FE1\u606F\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u5E0C\u671B\u8FD9\u4E2A\u56DE\u7B54\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u5E0C\u671B\u672C\u6B21\u56DE\u7B54\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u5E0C\u671B\u8FD9\u80FD\u5E2E\u5230\u4F60",
  "\u5E0C\u671B\u8FD9\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u5E0C\u671B\u5BF9\u4F60\u6709\u5E2E\u52A9",
  "\u603B\u7684\u6765\u8BF4",
  "\u603B\u800C\u8A00\u4E4B",
  "\u7EFC\u4E0A\u6240\u8FF0",
  "\u9700\u8981\u6CE8\u610F\u7684\u662F",
  "\u795D\u4F60\u4F7F\u7528\u6109\u5FEB",
  "\u795D\u60A8\u4F7F\u7528\u6109\u5FEB"
];
var SEPARATOR_CHARS = ` 	\r
,\uFF0C\u3001\u3002.\uFF01!\uFF1F?\uFF1B;\uFF1A:\xB7\u2014\u2013-'"\u201C\u201D\u2018\u2019()\uFF08\uFF09[]\u3010\u3011`;
var SENTENCE_END_CHARS = "\u3002\uFF01\uFF1F!?.";
function trimLeadSeparators(text) {
  let i = 0;
  while (i < text.length && SEPARATOR_CHARS.includes(text[i])) i += 1;
  return text.slice(i);
}
function trimTrailConnective(text) {
  let end = text.length;
  while (end > 0) {
    const ch = text[end - 1];
    if (!SEPARATOR_CHARS.includes(ch) || SENTENCE_END_CHARS.includes(ch)) break;
    end
