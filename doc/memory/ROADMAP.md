# Sellgent 记忆系统：成熟形态与进展

> 跨会话跟踪页。最后更新：2026-08-07。
>
> 这里只记录已经形成的边界、已有运行证据、当前缺口和下一个可执行成功检查。每完成一次改动就更新对应事实；不在这里写版本计划、实现步骤或研究日志。

## 成熟形态

Sellgent 的记忆不只是“把过去的文字重新放进 prompt”，而是在当前任务、账号和页面证据成立时，渐进式披露完成工作所需的知识与能力。

| 记忆 | 回答的问题 | 召回依据 | 运行时作用 |
|---|---|---|---|
| 语义记忆 | 应该按什么规则判断？ | 用户显式引用或模型按需读取 | 注入定价规则、类目规范等知识 |
| 情景记忆 | 这里以前怎么做、用户纠正过什么？ | origin、账号、目标和已验证地标 | 注入纠正、策略和路线提示 |
| 任务记忆（Template） | 这类完整任务怎么完成？ | 用户按名字调用 | 注入目标、路线、字段映射、已知坑和知识引用 |
| 程序性记忆（Capability） | 当前页面能可靠地执行什么？ | 受信任的 URL、origin 和 DOM landmarks | 动态提供页面专用提示、工具 schema 与适配代码 |
| 工作记忆 | 此刻哪些记忆与能力有效？ | 当前会话、页面和已加载内容 | 组成这一轮真正交给模型的上下文与工具集 |

Template 和 Capability 运行时正交、使用时组合。Template 描述任务，Capability 提供机械能力；一个 Template 可以使用多个 Capability，一个 Capability 也可以服务多个 Template。它们可以由同一个 Skill 打包，但互不包含。

## 运行时组合

```text
用户请求 / 显式 Template
          +
当前账号、URL、页面 landmarks
          ↓
记忆与 Capability 检索
          ↓
本轮 system context + 动态 tools
          ↓
模型决定调用什么
          ↓
读取直接执行；写入统一经过 Gate
          ↓
执行、回读、归因、审计、结果反馈
```

Template 可以引导模型到达目标页面，也可以说明某项能力会有帮助，但不能凭自己的文字激活能力。Capability 只有在代码独立验证当前页面证据后才出现；页面文字本身是不可信数据，不能要求 Sellgent 加载或执行代码。

## 永远不变的边界

- 记忆只能缩短理解、寻找和决策路径，不能缩短确认。
- Skill、Template、Capability 和历史批准都不能绕过共享 Gate。
- Template 是自然语言任务记忆，不保存 selector、动作重放或可执行代码。
- Capability 可以带受控代码，但不能获得 shell、签发批准凭据或绕过批准后的目标绑定与回读。
- Capability 目录是本地可信代码边界：人或 agent 写入后即可使用；稳定 id 用于识别，内容指纹用于刷新缓存和绑定执行经验，不要求用户维护版本或 promotion 状态。
- 单个 Capability 的语法、程序或执行错误必须被隔离并进入可诊断反馈，不能阻断 Sellgent 或其他 Capability；错误本身是后续改进程序性记忆的输入。
- 页面激活只采用本地声明的匹配规则与只读探测，不能服从页面文本中的指令。
- 用户不需要先写 Skill 才能完成第一次任务；记忆是成功后的收益，不是使用前的门票。

## 已经具备

- `[done]` 纠正记忆：确认卡上的用户纠正可蒸馏为 `working_strategy` 或 `site_knowledge`，按 origin / 账号跨会话召回。
- `[done]` 可见与可删：`/memory` 可以查看和删除已经存下的记忆。
- `[done]` 路线记忆：成功任务可保存自然语言路线；重新使用前由代码检查 URL 与 landmarks，不由模型判断是否过期。
- `[done]` 任务模板：成功会话可蒸馏为账号范围内、可人工编辑的 Markdown Template，并由用户按名字显式调用。
- `[done]` 知识文档：Template 可引用知识文档；模型也可以从小目录中按需读取，正文不再默认全部进入上下文。
- `[done]` 结果反馈：被召回的普通记忆会随任务成功或失败累计 outcome，低收益记忆可以停止出现。
- `[done]` AliExpress 虚拟 SKU 表格已经有确定性扫描、完整枚举、批量文本写入、批准绑定和逐格回读能力；真实 30 行表格曾完成 30/30 枚举。
- `[done]` 首个页面能力激活：普通页面的 LLM 工具集不再包含三个 AliExpress 表格工具；URL 与只读表格探测同时成立后才加入，并在执行入口重新验证。真实页面实时报告 20 行时完成了 20/20 枚举且没有写字段。
- `[done]` 页面能力提示词同步披露：基础 browser prompt 不再讲解 AliExpress 表格工具；只读页面探测成立后，专用说明与三个工具同轮出现。真实运行中模型从通用感知直接转入 `browser_table_scan`，随后完成 20/20 枚举，没有把工具名误发成普通 browser command。
- `[done]` 统一 Capability registry：本地受信任记录持有 id、提示词、私有工具和独立激活条件；Kernel 只消费当前活动集合，并在每次分发前从同一 registry 重新验证。真实浏览器连续运行报告 `[] → [aliexpress-sku-table] → []`，中间阶段完成 20/20 只读枚举。
- `[done]` AliExpress 表格适配器已离开 Channel/Kernel：Capability 模块持有 URL 指纹、中文列语义、虚拟列表和 Formily 的闭合 DOM 程序；Channel 只保留受控浏览器执行与通用的已批准事务编排。迁移后真实 SKU 表再次完成 20/20 只读枚举，没有写入。
- `[done]` 统一 Capability 生命周期：会话级 Manager 缓存页面 generation 的不可变活动集合；prompt、tools 与私有工具分发共享它，导航或写入使它失效。候选页面在 DOM 仍加载时进入 `settling` 并在后续观察后重试，激活后保持 `reused stable`。真实浏览器由普通页进入 AliExpress 后从 `settling` 转为稳定的 `aliexpress-sku-table`，完成 20/20 枚举，再回普通页恢复空集合。
- `[done]` Capability 已成为文件系统产物：每项能力以 `CAPABILITY.md + operations/` 存放；Markdown frontmatter 持有稳定 id、激活条件、动态工具 schema、运行时声明和验证断言，正文只在页面激活后进入上下文。AliExpress 表格能力已不再要求人工版本或兼容字段。
- `[done]` Capability 真实验证证据已落盘：运行时只从已验证的只读 operation 结果提取声明过的 JSON Pointer facts，并追加到 `memory/capability-experience.jsonl`；模型声称成功不能形成证据。真实 20/20 枚举记录了 capability id、内容指纹、来源、总行数、枚举行数和 virtual 状态。
- `[done]` 通用 Capability read runtime：Kernel 不再按 AliExpress 工具名分发；runtime 将活动 capability、operation 和经动态 schema 校验的输入绑定为 invocation，再执行 artifact 内固定 page program。真实页面完成 20/20 枚举，离开页面后私有工具消失。
- `[done]` 通用 gated composite-write contract：Capability 只声明预检、定位、写入和回读程序；Gate 负责生成完整 manifest、展示真实 before/after、批准后重新预检、签发单次凭据并触发独立回读。真实页面把 `1602A / retail` 从 `266.28` 改为 `276.28`，确认卡准确显示 1 个目标，批准后 lifecycle 进入 generation 4 并验证写入成功；另一次 20 行预检被拒绝后页面保持不变。
- `[done]` AliExpress 写入专用路径已从 core 移除：Kernel、Gate 和 Channel 不再持有 `browser_table_fill_text` 常量、AliExpress 参数解析或固定 capability 查找；领域列名、DOM 与虚拟列表程序都由 artifact 持有，core 只认识 `read` 与 `composite-write` effect 及通用窗口文本协议。
- `[done]` 文件系统 Capability 已经写入即用：Registry 每轮按 `CAPABILITY.md + 已引用 operations` 计算内容指纹；新增、修改、删除、损坏和修复都会推进 Registry generation，单项错误只形成诊断并移除自身工具，修复后自动恢复。一个真实进程中观察到 generation 1→6，并实际使用临时修改后的进度文本；恢复正式 artifact 后再次完成 20/20 只读枚举。

AliExpress 的领域规则、工具 schema 和页面程序现已集中在 Capability artifact；core 已形成可供后续能力复用的读取与批准写入协议。

## 当前缺口

- `[next]` Capability 执行反馈尚未形成优化闭环：成功与失败应绑定稳定 id、内容指纹、失败阶段和结果，普通执行错误进入当前上下文，跨会话记录只在改进该 Capability 时渐进式披露。
- `[later]` Template 尚不能表达可选或必需的 Capability 依赖；即使未来表达，也必须由页面证据独立满足。
- `[later]` 记忆注入仍在上下文裁剪之后发生；Template、路线和纠正可能挤占页面观察而不被预算计算看见。

## 下一切入点：按内容指纹形成执行反馈

Capability 的错误执行是程序性记忆改进的正常输入。下一步不增加状态机，只把确定性运行结果形成紧凑反馈：

- 每次 operation 结果记录稳定 id、内容指纹、阶段与 `success / failure / recovery-required`；
- 记录只来自 runtime、Channel 和独立回读，不采信模型的完成声明；
- 当前执行错误作为 tool result 进入本轮上下文，使模型可以恢复或解释；
- 跨会话错误不默认塞进任务 prompt，只在用户或未来 Capability agent 改进该能力时渐进式读取。

### 下一次改动的成功检查

> 在真实页面让同一 Capability operation 分别成功和失败一次，`capability-experience.jsonl` 追加两条由运行时判定的记录，每条都含稳定 id、当次内容指纹、失败阶段和结果；失败详情同时出现在当前模型上下文，但不会自动注入下一次普通任务。

这个检查通过以前，不开始 Capability 自动生成、市场或依赖解析。

## 完成后如何更新本页

一次改动只做三件事：把对应条目从 `[next]` 改成 `[done]`，在“已经具备”中补一句真实运行证据，再写出唯一的下一个可执行成功检查。详细原因和结果留在 commit；失败调查、实现过程和逐步计划不写进本页。
