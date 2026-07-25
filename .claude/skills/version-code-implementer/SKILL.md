---
name: version-code-implementer
description: 按已写好的「实现计划」文档（doc/arch&plan/<version>_implementation_plan.md）落地某个小版本的代码，直到构建 + 测试全绿并提交。当用户说「实现 v0.x.y」「按实现计划开始写代码」「把这版的实现计划落成代码」「开始编码这一版」「实现计划审完了开始写代码」，或需要把 doc/arch&plan/ 里的任务分解转成真实 src/ 代码时，使用这个 skill。它固化了三条防线以解决实现期的老大难问题：①主 agent 只做薄编排、把探索式读文件和独立模块的读→写→测整段甩给子 agent，从根上防「上下文太长导致 400 / session 报废」；②每个 checkpoint 测绿即自动提交到工作分支，即使 session 炸了工作也在 git 里；③测试按「验收标准 + 关键不变量」组织而非每个源文件配一个测试文件。注意这是「代码实现」阶段——上游的「实现计划」(技术选型/模块划分/任务分解) 用 version-implementation-planner，「需求规格」(写什么/验收) 用 version-spec-writer。⚠️ 仅限 Sonnet 和 gpt-5.6-terra 模型使用；当前模型不是 Sonnet 系列或者gpt-5.6-terra时必须拒绝执行并提示用户切换模型。
metadata:
  required_model_family: sonnet、gpt-5.6-terra
---

## 模型门控（先检查，再往下读）

本 skill 只允许在 **Sonnet** 或者 **gpt-5.6-terra** 系列模型下执行。这不是偏好，是硬性前置检查——呼应项目 `CLAUDE.md` 核心原则 1「拿不准一律偏严兜底」：不确定当前模型是否满足要求时，按不满足处理，而不是放行。


# 版本代码实现

把某个小版本的**实现计划**（`doc/arch&plan/<version>_implementation_plan.md`）落成真实 `src/` 代码，跑到构建 + 测试全绿并提交入库。这是本项目开发循环里「代码实现 → 测试全绿 → 提交」这三步的标准化流程。

## 上游 / 下游

- **上游**：实现计划文档已写好（`version-implementation-planner` 的产物）。本 skill **消费**它的三节：§6 任务分解（切 checkpoint 的依据）、§7 验收映射（每个 checkpoint 算「完成」的判据）、§8 测试策略（测什么、用哪些桩）。
- **本 skill 不做**：不改需求、不改实现计划里已定档的选型。实现中若发现计划有硬伤，**停下来报告**，不在实现里偷偷改设计（对应实现计划「别在实现计划里扩需求」的镜像原则）。

## 三条第一性原则（贯穿全程的判断依据）

这三条不是风格偏好，是从「实现期最容易毁掉一次 session 的三种事故」反推出来的工程决策。写每一步都用它们校准。

### 原则 1 —— 上下文是有限且单调增长的稀缺资源，主 agent 只做薄编排

`400 input too long` 是终态症状，根因是「探索式读大文件 + 写大文件 + 多步长任务」全挤进主 agent 这一个单调增长的上下文。本项目深度调研过的 Claude Code 给出的答案是：**主 agent 是薄编排层，重上下文消耗甩给子 agent**。

主 agent 全程只持有这几样轻量状态：任务分解表、契约（涉及的接口签名，从实现计划 §4 抄来）、进度、构建/测试命令、以及每个子 agent 回吐的**短摘要**。凡是「为了理解而通读大文件」「大范围搜索」「一个独立模块的读→写→测一条龙」——全甩子 agent，子 agent 烧它自己的上下文，只回吐蒸馏结论。读一个 800 行文件，主 agent 上下文 +2 行（结论），不是 +800 行。

**支点：主 agent 靠「测试绿不绿」这个几十字的客观信号判断进展，而不是靠把子 agent 写的代码通读一遍。** 通读 = 白甩。详见 `references/context-budget.md`。

### 原则 2 —— git 是崩溃安全网，checkpoint 测绿即提交

原则 1 降低「炸」的概率，这条保证「炸了也不丢工作」。每个 checkpoint 一旦构建 + 测试绿，立刻 `git commit` 到工作分支。即使下一秒上下文炸了、session 报废，git 里最多丢一个 checkpoint 的量，之前的全部落库。

这条地位等同 `CLAUDE.md` 的「误操作防护优先」——是不可妥协的安全网，不是可选优化。分支与提交/合并规则见 `workflow/01-setup-safety-net.md` 和 `workflow/04-final-verify.md`。

### 原则 3 —— 测试按「验收标准 + 关键不变量」组织，不按文件

保留项目铁律：**实现完必须构建 + 测试全绿，代码对错靠测试**（`CLAUDE.md` 唯一硬闸门）。但组织维度从「一个源文件配一个 `.test.ts`」换成「测这版 §7 的每条验收 + gate 那类防误操作的关键不变量」。

不给内部私有函数机械补覆盖率；劲使在护城河点（gate/确认/OperationLog/回滚/契约范式）的不变量断言上，和验收场景的端到端断言上。详见 `references/testing-policy.md`。

## 怎么用这个 skill（按需加载）

提示词已拆成「流程调度（本文件）+ 按步加载的细节」。**不要一次性把所有文件读进来**——到哪一步读哪一步。尤其注意：本 skill 自身的读取也要克制，别把 references 全塞进主上下文，那正是原则 1 要防的事。

**实现流程（每步一个文件，读一步做一步）**：

| 步骤 | 文件 | 做什么 |
|---|---|---|
| 1 | `workflow/01-setup-safety-net.md` | 架好崩溃安全网：确认/自动切工作分支；读实现计划 §6/§7/§8 提取轻量状态 |
| 2 | `workflow/02-plan-checkpoints.md` | 把 §6 任务分解切成「每个都能独立测绿、能提交」的 checkpoint 序列 |
| 3 | `workflow/03-run-checkpoint.md` | **（核心循环，逐个 checkpoint 重复）** 分工决策 → 实现 → 构建测试 → 测绿即提交 |
| 4 | `workflow/04-final-verify.md` | 全量构建 + 测试 + §7 验收逐条走查 → 全绿后自动合并回 main |

**方法论参考（按需读）**：
- `references/context-budget.md` — 什么甩子 agent、契约怎么前传、子 agent 回什么形状（步骤 3 前必读）。
- `references/testing-policy.md` — 测试按验收 + 不变量组织的具体判据（步骤 2、3 写测试时读）。
