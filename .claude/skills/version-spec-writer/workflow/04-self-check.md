# 步骤 4：自检

对照 `references/checklist.md` 逐条过。重点确认：误操作防护是否在 P0 写死且有判据、「明确不做」是否够显式、验收是否每条可独立走查、有没有把实现细节（选型/分模块）误写进需求。**再用 `references/model-irreplaceable.md` 过一遍**:工具契约、写操作决策留痕、外部失败降级链、记忆隔离、评测口径——本版适用的是否都落位了,有没有因为「模型够强」而漏写或错放到 P1。

## 完成后

写完需求规格，可提示用户：下一步是按同样的版本号写**实现计划**（`doc/arch&plan/<version>_implementation_plan.md`），把需求落成技术选型 + 模块划分 + 任务分解 + 验收映射。那是另一份文档（参照 `v0.0.1_implementation_plan.md`，用 `version-implementation-planner` skill），本 skill 不覆盖。
