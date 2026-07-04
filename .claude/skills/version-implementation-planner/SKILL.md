---
name: version-implementation-planner
description: 为本电商运营 Agent 项目编写单个小版本的「实现计划」文档（放在 doc/arch&plan/，如 v0.0.2_implementation_plan.md）。当用户说「写 v0.x.y 的实现计划/设计方案」「给这版需求出实现方案」「按 v0.0.1 那套写实现计划」「需求审完了开始设计方案」，或在 doc/arch&plan/ 下新建 <version>_implementation_plan.md 时，使用这个 skill。它固化了 v0.0.1/v0.0.2 实现计划那套方法论：先核实前序版本是否已落地为代码（决定写「目录结构」还是「改动落点 diff + 关键不变量」）、判断是否涉及 agent 内核架构决策（是则用 arch-reference-mining 做源码级调研并落到 file:line，否则标注「基于边界文档」）、平台适配版本另用 api-doc-browser 把协议形态事实（字段名/响应体形状/单位）在动笔期核实而非全推给冒烟、把需求规格的开放问题 [ ] 在动笔前定档、每条验收映射到模块、已知简化点与需求 §4.7 对账。注意这是「实现计划」(技术选型/模块划分/任务分解)，不是「需求规格」(写什么/验收)——后者用 version-spec-writer。⚠️ 仅限 Opus 模型使用；当前模型不是 Opus 系列时必须拒绝执行并提示用户切换模型。
metadata:
  required_model_family: opus
---

## 模型门控（先检查，再往下读）

本 skill 只允许在 **Opus** 系列模型下执行。实现计划涉及技术选型、架构改动落点判断，需要更强的推理档位；这不是偏好，是硬性前置检查——呼应项目 `CLAUDE.md` 核心原则 1「拿不准一律偏严兜底」：不确定当前模型是否满足要求时，按不满足处理，而不是放行。

1. 先确认当前会话的模型（看系统提示里"你是由 XXX 模型驱动"这类信息，或用户/环境明确告知的模型名）。
2. 如果当前模型**不属于 Opus 系列**（例如 Sonnet、Haiku，或任何非 Opus 命名的模型）：**立即停止，不执行本 skill 下面的任何步骤**，直接回复用户："`version-implementation-planner` 仅限 Opus 模型使用，请切换到 Opus 后重试。"然后结束，不要继续往下读工作流。
3. 如果确认是 Opus 系列，正常继续下面的流程。
4. 如果确实无法判断当前模型（系统提示未透露、且用户未告知），不要默认放行——向用户询问当前使用的模型，拿到明确答案后再按上面规则判断。

# 版本实现计划编写

为本项目（电商运营 Agent）写单个小版本的**实现计划**。产物放在 `doc/arch&plan/<version>_implementation_plan.md`，参照系是 `doc/arch&plan/v0.0.1_implementation_plan.md` 与 `v0.0.2_implementation_plan.md`——本 skill 是把这两份文档的写法提炼成可复用方法论。

## 这份文档要回答什么（也要回答它不回答什么）

实现计划只回答 **「这一版怎么落地」**：技术选型（含定档理由）、架构改动落点、目录结构、核心机制设计（伪代码）、数据流、任务分解、验收映射、测试策略、已知简化点、选型定档。

它**不回答** 「这一版要做成什么样、怎么算做完」——那是**需求规格**（`doc/specs/version_specs/<version>.md`，用 `version-spec-writer`），是另一份文档、另一套方法。详细分工边界见 `references/division-of-labor.md`。

## 调用参数

本 skill 支持一个可选参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `--no-reference-mining` | 关闭（默认启用调研） | 跳过步骤 3 的 `arch-reference-mining`（内核源码级调研），直接凭已有知识与边界文档定选型。适用于版本改动纯机械（补工具、改文案、无新架构决策）或 token 预算有限时。**使用此参数时，选型表的「理由」列须改为标注「基于边界文档 §X」或「无分歧，直接沿用」，不得写锚点占位符。** ⚠️ **此参数只豁免内核调研，不豁免平台协议事实核实**——若本版接平台接口（分页/限流/mutation 字段），仍须按步骤 3「平台适配分支」用 `api-doc-browser` 核实协议形态事实。 |

**用法示例**：`写 v0.1.0 的实现计划 --no-reference-mining`。未传参数时，默认行为不变（执行步骤 3 调研）。

## 怎么用这个 skill（按需加载）

本 skill 的提示词已拆成「流程调度（本文件）+ 按步加载的细节」。**不要一次性把所有文件读进来**——按下面的流程，到哪一步读哪一步的文件。

**动笔前先读方法论**：`references/first-principles.md`（第一性原则，尤其原则 4「守关键不变量」、原则 5「护城河 vs 通货实现工夫非对称」）。

**写作流程（每步一个文件，读一步做一步）**：

| 步骤 | 文件 | 做什么 |
|---|---|---|
| 1 | `workflow/01-read-upstream.md` | 定位这一版，读齐三份上游（本版需求规格 / 上一版实现计划 / 横切原则文档） |
| 2 | `workflow/02-verify-code.md` | **（关键，最易跳过）** 核实前序版本是否已落地为代码——决定文档形态（改动 diff vs 从零目录） |
| 3 | `workflow/03-research.md` | 判断内核调研 / 平台协议核实 / 跳过；执行 arch-reference-mining 或 api-doc-browser |
| 4 | `workflow/04-resolve-open-questions.md` | 定档需求规格 §6 的 `[ ]` 开放问题（有架构影响的用 AskUserQuestion 拍板） |
| 5 | `workflow/05-fill-template.md` | 按 `templates/plan_template.md` 分批填充各节（含分批写入策略） |
| 6 | `workflow/06-self-check.md` | 对照 `references/checklist.md` 自检 |

**模板与参照**：
- `templates/plan_template.md` — 完整骨架与逐节写法要点（步骤 5 读）。
- `references/checklist.md` — 自检清单（步骤 6 读）。
- `references/division-of-labor.md` — 与需求规格的分工边界（拿不准范围归属时读）。
