 本次 Review 严格只读，未修改、创建、移动或删除任何文件。按
  照 code-review-and-quality Skill 的五轴审查方式，优先级排
  序把正确性、审计和 Agent 执行边界放在目录美观之前。

  ### A. 项目结构概览

  #### 技术栈

  - TypeScript、Node.js、ESM、严格类型检查。
  - OpenAI-compatible Chat Completions SDK，支持流式输出。
  - 自研 Agent runtime，没有使用 LangChain、AutoGen 等 Agent
    框架。

  - 浏览器执行通过 agent-browser 子进程。
  - SQLite 用于长期记忆、知识索引和模板索引。
  - JSONL 用于会话和操作审计。
  - CLI 是当前唯一用户入口。
  - 没有项目级 ESLint、Prettier 配置；主要静态检查是 tsc
    --noEmit。

  - npm test 仍是待退役的旧测试入口，当前只执行会话存储测
    试。

  主要入口及配置见 package.json:5、tsconfig.json 和 src/
  index.ts:52。

  #### 核心目录职责

   目录              当前职责
  ━━━━━━━━━━━━━━━━  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
   src/cli           终端输入、流式输出、斜杠命令、确认卡片
  ────────────────  ────────────────────────────────────────
   src/kernel        主循环、工具定义、基础 Prompt、任务判
                     定
  ────────────────  ────────────────────────────────────────
   src/channel       浏览器命令分类、进程调用、读写执行、部
                     分虚拟表能力
  ────────────────  ────────────────────────────────────────
   src/perception    页面结构、ref、列标签、动态 capability
                     注册
  ────────────────  ────────────────────────────────────────
   src/gate          敏感性分类、确认、凭证、状态新鲜度和写
                     后验证
  ────────────────  ────────────────────────────────────────
   src/agent         实际主要是 Session、历史和 context
                     packing
  ────────────────  ────────────────────────────────────────
   src/session       JSONL 会话持久化
  ────────────────  ────────────────────────────────────────
   src/memory        长期记忆、检索、路由、模板、知识索引和
                     蒸馏
  ────────────────  ────────────────────────────────────────
   src/llm           OpenAI-compatible SDK、流处理、重试和
                     错误分类
  ────────────────  ────────────────────────────────────────
   src/logging       操作审计和调试日志
  ────────────────  ────────────────────────────────────────
   src/capability    capability runtime；但注册和部分执行仍
                     散落在其他目录
  ────────────────  ────────────────────────────────────────
   capabilities/     AliExpress 等领域能力定义和脚本

  #### Agent 核心执行链路

  flowchart LR
      U[用户终端输入] --> CLI[Cli.start]
      CLI --> K[Kernel.runTurn]
      K --> S[Session.packForLlm]
      S --> L[OpenAiClient.chat]
      L --> K

      K -->|静态浏览器读工具| R[Channel.read]
      K -->|浏览器写工具| G[Gate.requestWrite]
      G --> H[人工确认]
      H --> C[单次凭证]
      C --> W[Channel.write]

      K -->|动态能力工具| CR[Capability Registry]
      CR --> CM[Capability Manager]
      CM --> R
      CM --> G

      R --> B[agent-browser]
      W --> B
      B --> P[Perception / refs / page state]
      P --> K

      K --> M[MemoryService]
      K --> A[Session checkpoint / OperationLog]
      K --> OUT[CLI stream / final response]

  具体调用关系：

  1. 用户请求从 src/cli/cli.ts:312 进入；斜杠命令本地处理，
     普通请求进入 kernel.runTurn。

  2. Agent 实际是 src/kernel/loop.ts:257，由 src/
     index.ts:202 手工组装。

  3. Kernel.runTurn 负责 round 调度、模型调用、工具调用和停
     止条件。

  4. 基础 Prompt 位于 src/kernel/prompt.ts:10；浏览器能力
     Prompt 位于 src/perception/capabilities.ts:760；记忆控
     制 Prompt 位于 src/memory/memoryPort.ts:361。最终由
     src/agent/history.ts:280 组装。

  5. 静态工具 schema 在 src/kernel/tools.ts:78，动态工具来自
     文件系统 capability registry。工具结果统一写回
     Session。

  6. 当前轮状态由 Session 管理；会话持久化在 src/session；跨
     会话记忆、模板和知识索引在 src/memory。

  7. 模型调用集中在 src/llm/client.ts:354。
  8. 领域逻辑主要位于 capabilities/，基础设施主要位于
     channel、llm、session、memory 和 logging；但 capability
     和 channel 之间已有职责渗透。

  9. 模型错误经过 LLM 重试和错误分类；浏览器非零退出通常被转
     换成结构化 outcome；Kernel 最外层负责中止、补齐未完成工
     具调用和向 UI 报错。

  10. 模型文本通过 Kernel UI 流式输出；无工具调用或调用
     finish 后，由 src/cli/cli.ts:967 完成最终响应。

  #### 当前架构的优点

  - 写操作有独立 Gate、确认卡片和一次性凭证的明确设计意图。
  - 浏览器命令使用 argv 数组并以 shell: false 执行，命令边界
    清晰。

  - 模型重试只包围模型请求，不会自动重放已执行的工具副作用。
  - 领域能力主要以文件系统 artifact 表达，没有全部写进
    Kernel Prompt。

  - Session packing 会保护最近 observation 和 tool-call/
    tool-result 协议完整性。

  - LlmClient、SessionStore、MemoryStore 已有接口边界，后续
    可渐进整理，不需要重写系统。

  #### 本次只读验证

  - npm run typecheck：通过。
  - npm test：11/11 通过，但只覆盖 jsonlSessionStore，且按
    AGENTS.md 不是发布门禁。

  - 未运行真实浏览器任务：本阶段没有行为修改，不声称满足变更
    后的 Done 条件。

  - git status --short 与 git diff --stat 均为空。

  ———