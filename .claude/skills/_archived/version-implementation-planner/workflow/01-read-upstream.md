# 步骤 1：定位这一版，读齐三份上游

> 动笔前先内化 `references/first-principles.md`（第一性原则，尤其原则 4「守关键不变量」、原则 5「护城河 vs 通货实现工夫非对称」）。这是后面每一步的判断依据。

按顺序读，建立完整上下文：

1. **本版需求规格** `doc/specs/version_specs/<version>.md`——这是实现计划的「需求来源」，逐条 NF / 验收都要在实现计划里有落点。特别留意它 §6 开放问题里的 `[ ]`（未定项）——这些是你这一版要拍板的。
2. **上一版实现计划** `doc/arch&plan/<prev>_implementation_plan.md`——保持术语、章节体例、伪代码风格一致。本 skill 的产物应当和它「看起来像一家的」。
3. **横切原则文档** `CLAUDE.md`（设计原则）+ `doc/specs/notes/build_vs_reuse_boundary.md`（自研 vs 复用边界，尤其 §3.1 接入抽象厚薄、§3.3 复用三档）——选型时的判断依据。
