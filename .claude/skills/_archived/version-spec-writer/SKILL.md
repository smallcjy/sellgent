---
name: version-spec-writer
description: 项目编写单个小版本的「需求规格」文档（放在 doc/specs/version_specs/，如 v0.0.2.md）。当用户说「写 v0.x.y 的需求/规格」「给下个版本写需求文档」「按 v0.0.1 那套写新版本需求」「细化路线里某版的需求」，或在 doc/specs/version_specs/ 下新建版本规格时，使用这个 skill。它固化了 v0.0.1 需求规格那套方法论：功能是载体、架构原则是重点、先检验版本是否只是在包装通用 Agent 能力、非功能需求按 P0/P1/降级三档分级且只对 P0 写判据、显式列「本版不做」、开放问题用 [x] 定档。注意这是「需求规格」(写什么/验收)，不是「实现计划」(技术选型/模块划分)——后者另写。⚠️ 仅限 Opus 系列或 gpt-5.6-sol 使用；其他模型必须拒绝执行并提示用户切换模型。
metadata:
  allowed_models:
    - opus
    - gpt-5.6-sol
---

## 模型门控（先检查，再往下读）

本 skill 的唯一允许列表是本文件 frontmatter 的 `metadata.allowed_models`：**Opus 系列或 `gpt-5.6-sol`**。description、metadata 和本节必须保持一致；改名单时必须在同一变更中同步三处。

1. 先确认当前会话的模型。
2. 如果当前模型既不属于 Opus 系列，也不是 `gpt-5.6-sol`：立即停止，不执行下面任何步骤，回复用户："`version-spec-writer` 仅限 Opus 系列或 gpt-5.6-sol 使用，请切换模型后重试。"
3. 如果无法判断当前模型，按不满足处理或询问用户；不要默认放行。

## 路线文档门控（第二个前置检查）

本 skill 不内置任何路线文档路径。项目可能同时存在多条路线，且随演进新增。

1. 检查用户是否已明确给出本版对应的路线文档路径或线名。
2. 如果没有：先问用户"这一版对应哪条路线文档？"；在得到答案前不自行猜测、不复用旧路径、不扫描源码。
3. 确认路径后才进入写作流程。

# 版本需求规格编写

为本项目写单个小版本的需求规格，产物放在 `doc/specs/version_specs/<version>.md`。

## 这份文档要回答什么（也要回答它不回答什么）

需求规格回答「这一版要做成什么样、怎么算做完」：版本目标、范围边界、功能需求、非功能需求、验收标准、开放问题。

它不回答「用什么技术、代码怎么分模块、按什么顺序实现」；这些属于实现计划（`doc/arch&plan/<version>_implementation_plan.md`）。

## 产品存在性门控

动笔前先问：如果本版只增加通用 Agent 已有或可由 Workspace、Skill、browser/custom tool、通用记忆/检索拼装得到的能力，它是否仍有独立产品价值？

- Workspace 容器、Skill 加载、browser/computer-use、普通历史存储与检索默认属于通货，不得仅因“更方便、更聪明、更多工具”写成护城河。
- 本版必须说明它强化了哪项可机械检验的自有治理边界：来源与事实、提案与价值决议、责任与权限、revision/stale、决议 Gate 与动作 Gate 的分离、决议到确定性执行的契约、外部验证、恢复或审计。
- 如果不能回答，收窄为地基能力或显式降级；不要把通货包装成核心价值。

## 怎么用这个 skill（按需加载）

不要一次性读所有 reference；按步骤加载。

**动笔前先读方法论**：
- `references/first-principles.md`：功能是载体、产品存在性与受治理输入/执行闭环。
- `references/model-irreplaceable.md`：模型替不掉的责任、外部验证和评测约束。
- `references/moat-vs-commodity.md`：护城河与通货分类。

| 步骤 | 文件 | 做什么 |
|---|---|---|
| 1 | `workflow/01-locate-version.md` | 定位版本、读路线/原则/总账，不读上一版规格；完成产品存在性、护城河和治理映射 |
| 2 | `workflow/02-fill-template.md` | 按 `templates/spec_template.md` 填写；NF 时读 `references/nf-tiering.md` |
| 3 | `workflow/03-backfill-deferred.md` | 回写 `deferred_features.md` |
| 4 | `workflow/04-self-check.md` | 对照 `references/checklist.md` 自检 |

## 与实现计划的分工（别越界）

需求规格回答「做成什么样 / 怎么算做完」，技术中立；实现计划回答「怎么落地 / 用什么技术」，技术定档。写需求时出现的选型冲动留给实现计划。