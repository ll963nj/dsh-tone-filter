项目简介
基于 dsh 架构的轻量口吻滤镜插件。不覆盖 AI 的原有推理逻辑，只在请求边缘注入极短约束，并在生成后自动剥离 AI 废话。所有异常均静默放行，绝不卡死对话。

核心功能与指令
指令 /tone 用于一键切换 AI 说话的口吻，支持以下四种模式：
human：真人化模式，像朋友聊天一样短句直接说重点，禁用客套话。
concise：极简模式，只给结论，能少说一句绝不多说，禁止铺垫。
cute：轻快模式，带语气词，像朋友开玩笑一样轻松。
off：关闭滤镜，恢复 AI 原生腔调。

源码与底层笔记说明
本仓库不仅提供了可直接运行的成品代码（lib/index.js），还完整开源了 TypeScript 源码（src 文件夹）。
特别值得关注的是 src/adapters/dsh.ts 文件。这是一份底层 API 逆向笔记，记录了 dsh 框架真实的底层事件钩子签名。包括如何正确使用 pre-step 拦截并改写请求，steer 与 inject 的本质区别，以及流式输出的处理方式。如果你也想开发 dsh 插件，这份笔记将为你省去大量啃底层源码的时间，是极佳的参考手册。

工作原理
生成前注入：每轮对话自动在请求末尾追加一条不超过 30 字的短指令，只约束口吻，不干扰思考。
生成后过滤：在流式输出结束后，自动扫描回复首尾的典型 AI 废话。如果命中，直接让 AI 重发干净版本，绝不重写正文。

Overview
A lightweight tone filter plugin for the dsh architecture. It does not override the AI's original reasoning logic. Instead, it injects a very short constraint at the edge of the request and automatically strips AI fluff after generation. All exceptions are silently passed through without blocking the conversation.

Core Commands
Use /tone to switch the AI's speaking style. Four modes are supported:
human: Human-like. Chats like a friend, short sentences, direct to the point, no pleasantries.
concise: Concise. Only conclusions, no fluff, no unnecessary words.
cute: Cute. Friendly and humorous with tone particles.
off: Disable the filter and restore the AI's native tone.

Source Code and API Notes
This repository not only provides the ready-to-run code in lib/index.js, but also fully open-sources the TypeScript source code in the src folder.
Special attention goes to src/adapters/dsh.ts. This is a valuable reverse-engineered note of the underlying API, documenting the real event hook signatures of the dsh framework. It covers how to correctly use pre-step to intercept and rewrite requests, the essential difference between steer and inject, and how to handle streaming output. If you are developing dsh plugins, this note will save you a lot of time reading the core source code and serves as an excellent reference manual.

How It Works
Pre-generation injection: Automatically appends a short instruction of no more than 30 characters to the end of the request in each turn, constraining only the tone without interfering with reasoning.
Post-generation filtering: After the streaming output ends, it automatically scans the beginning and end of the reply for typical AI fluff. If found, it forces the AI to resend a clean version without rewriting the body text.

Installation

1. Place all files in this repository into the dsh plugin directory.
2. Run the installation command in the terminal: dsh plugin add ./plugins/dsh-tone-filter
3. Restart the dsh engine or client.

Safety and State
In-memory state: No files are written; state is destroyed with the session.
Exception protection: All internal exceptions are caught, and the plugin automatically shuts down for the current session after continuous degradation, never blocking normal conversations.
