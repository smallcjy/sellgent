---
name: version-spec-writer
description: 为本电商运营 Agent 项目编写单个小版本的「需求规格」文档（放在 doc/specs/version_specs/，如 v0.0.2.md）。当用户说「写 v0.x.y 的需求/规格」「给下个版本写需求文档」「按 v0.0.1 那套写新版本需求」「细化路线里某版的需求」，或在 doc/specs/version_specs/ 下新建版本规格时，使用这个 skill。它固化了 v0.0.1 需求规格那套方法论：功能是载体、架构原则是重点、非功能需求按 P0/P1/降级三档分级且只对 P0 写判据、显式列「本版不做」、开放问题用 [x] 定档。注意这是「需求规格」(写什么/验收)，不是「实现计划」(技术选型/模块划分)——后者另写。⚠️ 仅限 Sonnet 模型使用；当前模型不是 Sonnet 系列时必须拒绝执行并提示用户切换模型。
metadata:
  required_model_family: sonnet
---

## 模型门控（先检查，再往下读）

本 skill 只允许在 **Sonnet** 系列模型下执行。这不是偏好，是硬性前置检查——呼应项目 `CLAUDE.md` 核心原则 1「拿不准一律偏严兜底」：不确定当前模型是否满足要求时，按不满足处理，而不是放行。

1. 先确认当前会话的模型（看系统提示里"你是由 XXX 模型驱动"这类信息，或用户/环境明确告知的模型名）。
2. 如果当前模型**不属于 Sonnet 系列**（例如 Opus、Haiku，或任何非 Sonnet 命名的模型）：**立即停止，不执行本 skill 下面的任何步骤**，直接回复用户："`version-spec-writer` 仅限 Sonnet 模型使用，请切换到 Sonnet 后重试。"然后结束，不要继续往下读工作流。
3. 如果确认是 Sonnet 系列，正常继续下面的流程。
4. 如果确实无法判断当前模型（系统提示未透露、且用户未告知），不要默认放行——向用户询问当前使用的模型，拿到明确答案后再按上面规则判断。

# 版本需求规格编写

为本项目（电商运营 Agent）写单个小版本的**需求规格**。产物放在 `doc/specs/version_specs/<version>.md`，参照系是 `doc/specs/version_specs/v0.0.1.md`——本 skill 是把那份文档的写法提炼成可复用方法论。

## 这份文档要回答什么（也要回答它不回答什么）

需求规格只回答 **「这一版要做成什么样、怎么算做完」**：版本目标、范围边界、功能需求、非功能需求、验收标准、开放问题。

它**不回答** 「用什么技术、代码怎么分模块、按什么顺序实现」——那是**实现计划**（`doc/arch&plan/<version>_implementation_plan.md`，用 `version-implementation-planner` skill），是另一份文档、另一套方法。写需求时遇到「该用什么库 / 怎么分文件」的冲动，记一笔留给实现计划，不要写进需求规格。需求规格里有一条 `NF 技术中立`，明写「本规格不规定语言、框架、具体实现，选型见实现计划」。

## 怎么用这个 skill（按需加载）

本 skill 的提示词已拆成「流程调度（本文件）+ 按步加载的细节」。**不要一次性把所有 reference 读进来**——按下面的流程，到哪一步读哪一步的文件。

**动笔前先读方法论（三份，是全程判断依据）**：
- `references/first-principles.md` — 第一性原则（功能是载体、刻意做减法、误操作防护不可妥协、可验证、模型替不掉的几条、护城河 vs 通货）。
- `references/model-irreplaceable.md` — 模型替不掉的几条（逐约束检查表 + 评测口径）。
- `references/moat-vs-commodity.md` — 护城河 vs 通货分类框架（动笔前先做的一次分类）。

**写作流程（每步一个文件，读一步做一步）**：

| 步骤 | 文件 | 做什么 |
|---|---|---|
| 1 | `workflow/01-locate-version.md` | 定位这一版在路线里的位置；读路线/原则/上一版/降级总账；提炼核心能力 + 做护城河分类 |
| 2 | `workflow/02-fill-template.md` | 按 `templates/spec_template.md` 分批填充各节（NF 那节另读 `references/nf-tiering.md`） |
| 3 | `workflow/03-backfill-deferred.md` | 回写跨版本降级总账 `deferred_features.md` |
| 4 | `workflow/04-self-check.md` | 对照 `references/checklist.md` 自检 |

**模板与参照**：
- `templates/spec_template.md` — 完整骨架与逐节写法要点。
- `references/nf-tiering.md` — 非功能需求三档分级（招牌写法，步骤 2 写 NF 时读）。
- `references/checklist.md` — 自检清单（步骤 4 读）。

## 与实现计划的分工（别越界）

需求规格回答「做成什么样 / 怎么算做完」，技术上**中立**（不提库/框架/模块划分）；实现计划回答「怎么落地 / 用什么技术」，技术上**定档**。写需求时冒出的选型冲动，记一笔留给实现计划。详细分工对照见 `version-implementation-planner` skill。
