# 步骤 4：自检

对照 `references/checklist.md` 逐条过。重点确认：误操作防护是否在 P0 写死且有判据、明确不做是否显式、验收是否独立走查、是否误写实现细节。

再用 `references/model-irreplaceable.md` 过一遍：工具契约、来源与责任、事实/提案/决议边界、revision/stale、双 Gate、外部失败降级、外部验证、恢复、隔离与审计是否在适用位置落位；不要因“模型够强”漏写或错放到 P1。

特别检查：本版是否只是在包装 Workspace、Skill、browser 或通用检索；事实是否被当成决议；决议是否被当成执行授权；旧决议和旧批准能否在 stale 后继续驱动动作；最终结果能否反向追溯。

## 完成后

可提示用户：下一步按同版本号写实现计划（`doc/arch&plan/<version>_implementation_plan.md`），把需求落成技术选型、模块划分、任务分解和验收映射。