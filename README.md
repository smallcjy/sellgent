# Sellgent

**让不写代码的人,把自己的账号交给一个会用浏览器的 agent。**

用大白话说出想要什么;模型会看页面、决定动作;真正改变页面状态之前,它先把要做的事摆在你面前让你确认。

```
source → 观察/决定 → 闸门确认 → 执行 → 外部验证 → 审计
```

这份文档描述的是本仓库 `main` 分支当前的实现——一个从源码直接跑的本地 CLI。

---

## 这是什么

- **用自然语言驱动一个真实浏览器**:打开页面、读内容、点击、填表、选择、上传……模型只决定"做什么",真正的浏览器调用、元素定位、失败处理都是确定性代码。
- **自动管理一个持久的 Chrome 会话**,不需要你先手动起一个浏览器自动化服务。登录态存在本地的 Chrome profile 目录里,跨次运行保留。
- **每一次会改变页面状态的操作,先给你看一张确认卡片**——改的是什么、从什么值变成什么值、为什么——你确认了才会真正执行。付款、删除、输入凭证/验证码这类操作需要打完整的确认词,不能一个 `y` 带过去。
- **三档权限**(`default` / `accept-writes` / `full-access`),运行时用 `/permission` 随时切换,收紧不需要确认,放宽需要你点头。
- **结果由外部页面验证,不是模型自己说了算**。每次写操作之后会重新读一遍页面,失败被分成四类,分别对应不同的下一步,而不是笼统的"失败了"。
- **跨会话记忆**:记住你在确认卡片上打字纠正的内容;记住走到某个目标的路线(带地标校验,过期会静默失效,不会让模型带着错误的地图自信地点错东西);可以把一次成功的复杂流程蒸馏成可复用的任务模板。
- **每一次写操作都留痕**:谁批准的、批准那一刻页面是什么样、最终验证到什么结果——都写进本地审计日志。

## 安全模型

1. **模型只做决定,不直接执行。** 模型看到的工具只有"发一条浏览器命令""读一份知识文档""结束这一轮"三个,不会拿到原始 selector 或浏览器底层调用;真正执行、验证、失败处理都是代码。
2. **写操作默认要经过闸门(Gate)。** 闸门是浏览器命令唯一的批准出口——没有旁路能绕开它,不管是历史偏好、模型置信度,还是别的什么理由。
3. **批准是一次性的、绑定的。** 批准凭据只能由闸门签发,绑定当时的目标和页面状态,用一次就失效;换了目标、换了页面状态,凭据自动作废。
4. **敏感动作永远要问。** 付款、删除、输入密码/验证码/凭证这几类,不管权限档位多宽松,都要打完整的确认词才会执行;每一次自动放行也都会在终端打一行提示、写进审计记录。
5. **完成与否由外部证据判断。** 模型自称"完成了"不算数;写操作执行后会读回页面,读到的值和批准时的值、目标值三方比对,得到 perception(没找到目标)/ location(引用过期)/ execution(命令被接受但页面没变)/ intent(页面变了,但不是批准的样子)四类之一——最后一类会让 agent 立刻停下来问你,不会自己"纠正"。
6. **敏感信息只走环境变量。** API key、token 这类只经 `.env` 注入,不会写进代码、日志、审计记录或对话历史里。

> 浏览器、登录态和网页本身都可能在操作过程中发生变化。遇到拿不准的情况,sellgent 会停下来问,而不是替你猜。

## 快速开始

### 环境要求

- Node.js(建议使用当前 LTS;仅打包 Windows 可执行文件 `npm run build:exe` 需要 Node.js 22+)。
- 全局安装 [`agent-browser`](https://www.npmjs.com/package/agent-browser)——sellgent 通过它驱动 Chrome:

  ```bash
  npm install -g agent-browser
  ```

  这是一个体积较大(约 90MB)的浏览器自动化 CLI。它会自己找本机已安装的 Chrome;找不到时可以让它下载一个专用的(参见 `agent-browser --help`)。
- 一个兼容 OpenAI Chat Completions 接口的 LLM 服务(国产模型只要提供兼容 endpoint 就能直接接入),以及对应的 API key、base URL、模型名。

sellgent 本身**不需要** submodule、不需要单独编译原生二进制文件——这些是更早版本(vendor 进来的 browser fork)的遗留步骤,当前版本直接调用已安装的 `agent-browser` 命令。

### 安装

```bash
git clone <repository-url>
cd sellgent
npm ci
npm install -g agent-browser
```

### 配置

复制 `.env.example` 为 `.env`,并填写以下必填项:

```env
LLM_API_KEY=your-api-key
LLM_BASE_URL=https://your-provider.example/v1
LLM_MODEL=your-model
```

这三项缺任意一个,CLI 会拒绝启动并提示你去补。

### 常用可选配置

以下环境变量在当前代码里都被实际读取并生效(`.env.example` 里带更完整的注释):

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `LLM_TIMEOUT_MS` | 60000 | 单次 LLM 请求超时(毫秒)。 |
| `RETRY_MAX_RETRIES` / `RETRY_BASE_DELAY_MS` / `RETRY_MAX_DELAY_MS` | 3 / 1000 / 30000 | LLM 请求失败时的重试参数。 |
| `MAX_ROUNDS` | 10 | 单轮任务最多跑多少个 观察→决定→动作 循环。 |
| `PERMISSION_LEVEL` | `default` | 启动时的权限档位;运行中可用 `/permission` 切换,并会持久化回 `.env`。 |
| `BROWSER_HEADED` | 关闭(无头) | 设为 `true` 显示浏览器窗口——首次登录、或需要肉眼盯着操作时开启。 |
| `BROWSER_PROFILE_PATH` | `./.sellgent/chrome-profile` | Chrome profile 目录,登录态存在这里;也可运行中用 `/profile` 切换。 |
| `BROWSER_CHROME_ARGS` | (无) | 追加的 Chrome 启动参数,逗号分隔,接在内置默认(反自动化检测标志)之后。 |
| `BROWSER_COMMAND_TIMEOUT` | 30000 | 单次浏览器命令超时(毫秒)。 |
| `BROWSER_CLI_PATH` | (自动查找) | 显式指定 `agent-browser` 可执行文件路径,跳过自动查找——用于锁定某个具体构建。 |
| `SESSION_FILE` | `sessions/last.jsonl` | 对话历史落盘路径,自动续接上一次对话。 |
| `INPUT_HISTORY_FILE` | `sessions/.input_history` | 只存你在 CLI 里敲过的原始指令文本,用于方向键翻历史。 |
| `LOG_FILE` | `logs/operations.jsonl` | 审计日志路径。 |
| `MEMORY_FILE` | `memory/memories.jsonl` | 跨会话记忆(纠正/路线)落盘路径。 |
| `DEBUG_ENABLED` | 关闭 | 打开后在 stderr 打印排障诊断,已知形态的 access token 会先脱敏再输出;不能替代"不要在 CLI 里输入密码"这条规则。 |

API key、token 等秘密只应通过环境变量提供,不要写进对话输入、Skill 或知识文档里。

### 启动

```bash
npm start
```

启动后 CLI 会加载配置、续接上一次的对话(如果有的话),需要用到浏览器时才会拉起受管的 Chrome,退出时自动清理。直接用大白话说你要做的事,例如:

```text
打开账户设置页面,告诉我有哪些可以编辑的字段。
```

```text
把价格改成 5499,提交前先跟我确认。
```

涉及页面状态变更的操作会先弹确认卡片。

### 退出和中断

- 输入 `exit` 或 `quit` 退出。
- 任务执行期间按 Ctrl+C 会中断当前任务并安全停止。
- 空闲状态下连续按两次 Ctrl+C 退出 CLI。

## 日常使用

### 确认卡片

写操作执行前你会看到类似这样的卡片:

```
┌─ Confirmation required ─────────────────┐
│  Action     fill                        │
│  Target     Price                       │
│  Change     5999  →  5499               │
└──────────────────────────────────────────┘
  Approve? [y/N]
```

敏感操作(付款/删除/凭证)的卡片是黄色的强确认,需要打完整的 `confirm` 才算批准,任何其他输入(包括打字纠正)都算不批准。普通卡片下,回答一句话而不是 `y`/`n` 会被当作纠正——比如回答"不是那件,是标准版的",agent 会把这句话当指令,重新看一遍页面再动作。

### 权限级别 `/permission`

```text
/permission                 查看当前档位和说明
/permission accept-writes   切换到指定档位
```

| 档位 | 行为 |
| --- | --- |
| `default` | 每次写操作都弹卡片确认。 |
| `accept-writes` | 普通写操作(改价、点按钮、填字段……)自动执行;付款/删除/凭证仍然要强确认。 |
| `full-access` | 所有写操作都自动执行,不弹卡片——类似 Claude Code 的 bypass 模式。每次自动放行都会打一行终端提示,审计记录里标注 `approvalMode: auto`,启动横幅也会显示警告。 |

放宽档位(比如从 `default` 切到 `full-access`)需要你额外确认一次;收紧不需要。

### 浏览器 Profile `/profile`

```text
/profile                 查看当前 profile 路径
/profile <path>          切换到指定路径;传 "default" 回到内置默认路径
```

Chrome profile 目录是登录态存放的地方。**首次登录某个站点**:用 `BROWSER_HEADED=true` 启动,让 agent 打开登录页,你在弹出的窗口里手动登录一次;登录态会存进 profile 目录,之后每次运行自动带上,不需要重复登录。切换 profile 会持久化到 `.env`,对已经打开的浏览器窗口不立即生效,需要先关闭再重新触发浏览器操作。

### 记忆 `/memory`

```text
/memory                  列出已存的记忆
/memory forget <id>      删除一条
/memory template         把最近一次成功且发生过写操作的任务蒸馏成任务模板
```

有两类记忆是**静默积累**的,不需要你手动触发:

- 你在确认卡片上打字纠正过的内容,会被判断是否值得记住(是"这个站点怎么运作"还是"你这个账号想怎么操作"),记住后下次同类任务不用再说一遍。
- 一次成功的多步骤任务结束后,如果其中发生过写操作,走过的路线(自然语言,不含 selector)会连同页面地标一起记下来;下次同类请求会先用代码核对地标是否仍然存在,核对通过才把路线提示给模型,核对不通过就静默放弃,退回正常探索——不会让模型带着一张过期地图自信地做错事。

任务模板则需要你显式触发:完成一次任务后用 `/memory template`,它会从刚才的操作轨迹蒸馏出模板草稿,让你确认或修改建议的名字,保存到 `memory/templates/<profile>/<name>.md`。之后可以这样调用:

```text
/上品 {"product_name": "无线鼠标 X200", "price_cny": 89}
```

模板文件是可读可编辑的 markdown,包含路线、字段映射规则、已知的坑三部分;具体格式见 [`doc/memory/template-format.md`](doc/memory/template-format.md)。**调用模板不会跳过任何一张确认卡片**——它省的是导航和解释,不是确认。

### 知识文档

把定价规则、类目约定这类"你希望 agent 按什么标准判断"的内容写成 markdown,放进 `memory/knowledge/<名字>.md`,frontmatter 必须带 `source` 字段:

```markdown
---
source: 你自己写的,标注这份规则从哪来
---

# 正文内容
```

每一轮对话开始时,模型会看到一份"名字 + 来源"的目录,任务涉及某条规则时会按名字读取对应文档——不需要你手动调用任何命令。文档只提供判断依据,不会替你做决定,也不会绕开任何一次确认。

## 本地运行文件与隐私

| 路径 | 内容 |
| --- | --- |
| `sessions/*.jsonl` | 对话历史,自动续接上一次对话。 |
| `sessions/.input_history` | 你在 CLI 里敲过的原始指令文本,用于方向键翻历史。 |
| `logs/operations.jsonl` | 审计日志——每次浏览器命令、每次写操作的批准方式与验证结果。 |
| `memory/memories.jsonl` | 跨会话记忆(纠正、路线)。 |
| `memory/templates/<profile>/*.md` | 任务模板。 |
| `memory/knowledge/*.md` | 你手写的知识文档。 |
| `.sellgent/chrome-profile/` | 默认 Chrome profile,含登录 cookie。 |

这些路径都已在 `.gitignore` 里。输入历史会原样保存你敲过的文字,不做脱敏——不要在 CLI 里输入不该被保留下来的秘密。

## 面向开发者

### 架构速览

四层,自底向上:

- **Channel**(`src/channel/`)——唯一说"浏览器"的通道。模型发一个 argv 数组,`verbs.ts` 把它分成读/写/不认识三类;不认识的一律拒绝,不放过任何"新命令默认放行"的口子。写命令必须带着闸门签发的批准凭据才能执行(`channel.ts`)。
- **Perception**(`src/perception/`)——把浏览器的原始输出原样交给模型,不翻译成状态码。分两层:结构(带 ref 的可交互元素列表)优先,内容按需展开。
- **Gate**(`src/gate/`)——拦截写操作、弹确认卡片、签发一次性批准凭据(`credential.ts`)。同时负责元素类型校验、ref 新鲜度检查、写操作前后的读回对比。
- **Kernel**(`src/kernel/`)——观察→决定→动作→观察→判定 的主循环(`loop.ts`),以及把结果归到四类失败之一的判定逻辑(`judge.ts`)。

更完整的设计动机和不变量见 [`PRODUCT.md`](PRODUCT.md) 和 [`doc/INVARIANTS.md`](doc/INVARIANTS.md)。

### 目录结构

```
src/
  agent/       会话历史、上下文裁剪、Ctrl+C 语义
  channel/     浏览器命令通道:分类表、执行、二进制查找
  cli/         终端界面:输入框、确认提问、横幅
  config/      环境变量 → Config
  gate/        确认卡片、批准凭据、敏感度分类、ref 新鲜度
  kernel/      主循环、判定、工具定义、系统提示词
  llm/         OpenAI 兼容客户端、重试、流式累积
  logging/     审计日志、debug 诊断开关
  memory/      跨会话记忆:纠正/路线蒸馏、任务模板、知识文档
  perception/  页面观察的两层披露
  session/     对话历史落盘(JSONL)
```

### 开发流程

本项目按 [`CLAUDE.md`](CLAUDE.md) 的三条轨道工作,核心是"跑一次真实浏览器"是完成的必要条件,不是可选步骤——不接受"类型检查过了"或"单测绿了"就等于"能用"。

```bash
npm start           # 跑起来——这是"验证当前行为"的方式
npm run typecheck   # tsc --noEmit
npm test            # node:test,目前只覆盖 session store 部分逻辑
npm run build:exe   # 仅 Windows,打包单文件可执行(需 Node.js 22+)
```

单元测试已经在退场——按 CLAUDE.md 的说法,写代码不再默认要求配单测,而是记录一次真实运行前后的对照。两类文件是这个退场之后仍然保留的例外:

- **`src/**/*.samples.ts`** —— 表驱动样例文件,紧挨着它验证的函数(写动词分类器 `verbs.samples.ts`、敏感度分类 `sensitivity.samples.ts`、判定逻辑 `judge.samples.ts`,以及 ref 新鲜度/ref 解析/记忆匹配等几个)。每个文件导出一个 `failingSamples()` 之类的函数,手工核对不接入 CI 断言。
- **`fixtures/verify-*.ts`** —— 拿一次真实会话/审计日志跑一遍,核对某个能力确实按承诺工作(比如 `verify-route-recall.ts` 核对路线记忆在页面变了之后会静默失效)。用法示例:

  ```bash
  npx tsx fixtures/verify-real-session.ts sessions/last.jsonl
  ```

  这是 trace-replay 机制建成之前的过渡验证方式,见 CLAUDE.md「Testing」一节。

### 已知的技术负债

- `src/config/config.ts` 里的 `GateConfig`(价格跌幅阈值、库存波动阈值、拒绝次数回退等)、`TraceConfig`、`workspace.enabled` 这几组字段被读取但没有接入任何实际决策路径——它们是更早版本的遗留,当前闸门的判断只看 `verbs.ts` + `sensitivity.ts` + 权限档位。不要假设改这些环境变量会影响行为。
- `JsonlSessionStore` 在存储层已经支持多会话(`list()` / `loadById()` / `create(name)`),但 CLI 目前只使用单会话续接语义,没有暴露对应的用户命令。
- 已确认的记忆相关缺陷记在 [`doc/memory/known-defects.md`](doc/memory/known-defects.md),修复前不要假设它们已经解决。

## 故障排查

**提示缺少 LLM 配置** —— 确认 `.env` 里 `LLM_API_KEY` / `LLM_BASE_URL` / `LLM_MODEL` 三项都已填写。

**找不到 `agent-browser` 命令** —— 执行 `npm install -g agent-browser`;或者设置 `BROWSER_CLI_PATH` 指向具体的可执行文件路径。

**Chrome 起不来** —— 确认本机装了 Chrome,或运行 `agent-browser install` 让它下载一个专用的。

**权限档位下写操作没弹卡片就执行了** —— 用 `/permission` 查看当前档位,收紧到 `default` 需要每次都确认。

**任务结束时报告 `intent` 类失败** —— 页面变成了没人批准的样子。不要假设它已经/没有被修改;重新观察页面,按 agent 报告的当前状态决定下一步,agent 不会自作主张去"纠正"。

## 深入文档

- [`PRODUCT.md`](PRODUCT.md) —— 产品定位、四层架构、非目标、硬不变量。
- [`CLAUDE.md`](CLAUDE.md) —— 开发流程与代码约定。
- [`doc/INVARIANTS.md`](doc/INVARIANTS.md) —— 闸门/确认/审计相关的 15 条不可违反清单。
- [`doc/memory/`](doc/memory/) —— 记忆能力的路线图、格式规范、已知缺陷。
- [`doc/decisions/`](doc/decisions/) —— 跨模块的不可回滚决策记录。

## 贡献与许可

这是一个持续演进中的研究/原型项目。

本仓库当前未声明公开许可;在分发或复用前,请先与项目维护者确认许可条件。
