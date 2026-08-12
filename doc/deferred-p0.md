# Deferred P0 issues

These correctness and safety issues are intentionally outside the current code-structure session. Each must be handled as an independent change with its own runnable success check; Gate, credential, audit, profile, and browser-scheduling behavior must not be changed as incidental refactoring.

| Issue | Code evidence | Contract at risk | Separate work item |
|---|---|---|---|
| Approval credential binding is not enforced at the execution boundary | `src/harness/gate/credential.ts` exports `createCredential`; `isValidCredential` checks only brand and `used`; `src/harness/channel/channel.ts#write` does not compare the credential target/page digest with the requested argv/live page | `doc/INVARIANTS.md` #3–#5 | Make credential issuance module-private and make command/target/page binding structurally required at execution; verify with a violating real-browser trace |
| Audit redaction does not cover the complete persisted record | `src/harness/channel/channel.ts#write` redacts credential-shaped `before`/`after`, while `src/harness/kernel/loop.ts#record` also persists `rawInstruction` and raw `toolCall.args` | `doc/INVARIANTS.md` #14–#15 | Define one audit-safe write DTO at the persistence boundary and replay traces containing credential input; do not weaken the confirmation card |
| Audit append failure does not change terminal semantics | `src/harness/kernel/loop.ts#record` catches append failure, emits an informational notice, and allows the turn to finish normally | `doc/INVARIANTS.md` #10–#11 | Define and trace the required `unknown`/recovery behavior for a write whose durable audit record failed |
| Runtime profile switching leaves identity-dependent components inconsistent | `src/index.ts` mutates `channel['sessionProfile']`; the channel session name and `MemoryService.account` were derived from the startup profile and are not rebuilt; persistence is not awaited | Account-scoped browser and memory identity | Treat profile change as an explicit runtime transition or restart boundary and verify browser, session, memory, and persisted config agree |
| Parallel browser reads assume one shared browser session is concurrency-safe | `src/harness/kernel/loop.ts` dispatches multiple commands through the same `Channel` using `Promise.all`; the guarantee currently rests on comments rather than a measured scheduling contract | Stable page observation and deterministic tool-result attribution | Record a real-browser concurrency trace, then either serialize the shared session or constrain parallelism to operations proven independent |

These items do not block the current structure-only refactor. They do block claiming that the affected safety and runtime guarantees are complete.


  1. 清理直接遗留的小问题
     删除 MemoryServiceDeps 中未使用的 ask/onBeforeAsk，清理
     无效参数和失效注释。

  2. 整理 Capability 内部
     先拆 Prompt、artifact/types，再把 CapabilityManager 从
     Kernel 归位。

  3. 拆分 Memory storage
     分离 JSONL、SQLite、检索契约和迁移。主要是机械移动，风
     险最低。

  4. 拆分 RetrievalController 的纯策略
     先迁移 protocol 和 evidence assembly，不改控制器轮次和
     排序结果。

  5. 拆分 Session 的纯 packing/repair 逻辑
     保留 Session 公开 API 和持久化格式。

  6. 最后处理 Kernel
     先抽工具协议解析；等状态边界变清楚后，再决定是否引入局
     部 TurnState。不要一次拆整个 runTurn。

  7. Gate/Channel 写链路单独立项
     只在真实写验证或 trace replay 能覆盖审批原子性后处理。