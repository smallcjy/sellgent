# 知识点：LLM 接入层韧性与流式

> 版本来源：v0.0.2
> 涉及文件：`src/llm/retry.ts`、`src/llm/errors.ts`、`src/llm/streamAccumulator.ts`、`src/llm/client.ts`、`src/llm/stubClients.ts`
> 核心命题：接入层加厚（重试 + 流式）不侵入 agent 循环，门控语义不被破坏。

---

## 1. 自研重试循环（withRetry）

### 为什么不用 SDK 内置的 `maxRetries`

openai SDK 的 `maxRetries` 在 SDK 内部静默重试，**对上层完全不可见**——无法在重试时触发进度回调，用户只会看到一段沉默的等待。

本项目需要"用户能看到正在重试"（NF-4.1），因此选择自研薄重试循环：逻辑 < 50 行，但完全掌控重试时机和事件分发。这也是 claude-code、OpenHarness 等同类项目的选择（三样本调研共识）。

### 退避算法：指数 + jitter + Retry-After 优先

```ts
function getRetryDelay(attempt: number, cfg: RetryConfig, retryAfterSec?: number): number {
  // Retry-After 响应头优先（服务端告诉你等多久就等多久）
  if (retryAfterSec != null) return Math.min(retryAfterSec * 1000, cfg.maxDelayMs);
  // 指数退避 + ±25% jitter + 上限
  const base = Math.min(cfg.baseDelayMs * 2 ** (attempt - 1), cfg.maxDelayMs);
  return base + Math.random() * 0.25 * base;
}
```

- **jitter 的作用**：多个客户端同时被限流后会同时重试，加 jitter 把请求打散，避免"重试风暴"。
- **Retry-After 优先**：429 响应有时会带 `Retry-After` 头，告知客户端最短等待时长，遵从它比自行计算更可靠。
- **上限（maxDelayMs）**：防止指数退避在多次失败后算出几十分钟的等待，本版默认 30s 封顶。

### 重试循环的物理边界是安全的关键

```ts
export async function withRetry<T>(fn: () => Promise<T>, ...): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();        // fn 只能是 LLM 请求
    } catch (err) {
      const cls = classifyLlmError(err);
      if (cls.kind !== 'retryable' || attempt > cfg.maxRetries) throw err;
      // 重试...
    }
  }
}
```

`withRetry` 的 `fn` 物理上只包裹 LLM 请求（`create({stream:true})`），**工具执行在循环层，永远不会被包进来**。这是 NF-1.1（重试不重复执行写操作）的机制性保证，不依赖约定。

### 默认参数（v0.0.2 定档）

| 参数 | 默认值 | 理由 |
|---|---|---|
| `maxRetries` | 3 | 对齐 OpenHarness 轻量默认，本地 CLI 单品操作够用 |
| `baseDelayMs` | 1000ms | 首次重试等 1s |
| `maxDelayMs` | 30000ms | 总最坏等待约 7–9s，失败收敛快 |
| `timeoutMs` | 60000ms | SDK 原生超时，单次请求不超 1 分钟 |

---

## 2. 错误分类（classifyLlmError）

### 分类即决定两件事

1. **是否重试**：`retryable` → 重试；其余 → 立即失败。
2. **给用户什么提示**：`auth` 提示检查配置，而非让用户干等重试。

```
retryable     ← 429 / 5xx / 网络超时 / 连接错误
auth          ← 401 / 403（API key 有问题，重试无意义）
invalid_request ← 其余 4xx（请求参数有问题）
unknown       ← 无法识别
```

这套分类硬编码状态码，**不做配置化**（做减法原则）——三样本都硬编码，单厂商场景里这是正确的简化。

### 脱敏：safeMessage 只取 message

```ts
function safeMessage(err: unknown): string {
  return String((err as any)?.message ?? 'Unknown error');
}
```

错误对象可能携带完整的请求头（含 `Authorization: Bearer sk-xxx`）。`safeMessage` 只提取 `err.message`，**绝不序列化整个 error 对象、请求头、或 body**，防止 API Key 出现在错误提示或日志里（NF-3.1）。

---

## 3. 流式累积器（streamAccumulator / consumeStream）

### 核心不变量：文字即时，工具调用收齐才交付

这是流式接入最关键的设计决策，三样本（claude-code、OpenHarness、OpenHarness）铁律一致：

- **文字 delta**：每收到一个 `chunk.choices[0].delta.content`，立即通过 `onTextDelta` 推给 UI，用户实时看到文字。
- **tool_call 分片**：按 `tc.index` 在 Map 里累积拼接 `arguments` JSON 字符串，**流结束后才组装，不提前交付**。

```ts
for await (const chunk of stream) {
  const delta = chunk.choices[0]?.delta;
  if (delta?.content) {
    text += delta.content;
    onTextDelta?.(delta.content);    // 文字：即时推出
  }
  for (const tc of delta?.tool_calls ?? []) {
    const e = toolAcc.get(tc.index) ?? { id: '', name: '', args: '' };
    if (tc.function?.arguments) e.args += tc.function.arguments;  // tool_call：拼接累积
    toolAcc.set(tc.index, e);
  }
}
// 流结束才组装 toolCalls，此前循环拿不到任何工具信息
```

**为什么不能提前交付 tool_call？** 工具参数是 JSON 字符串，流式传输时可能被切成多个分片。提前交付不完整 JSON 会导致 parse 失败，更严重的是可能触发半截的写操作确认流程，破坏门控语义。

### 不在累积器内 JSON.parse

累积器只拼字符串，不强行 `JSON.parse`。parse 失败的处理交给循环既有的 zod 校验路径——"parse 失败 → 回写错误、不执行"的兜底逻辑已在 v0.0.1 建立，累积器复用它，职责单一。

### 幽灵 tool call 跳过

OpenHarness 细节：流式响应有时会产生没有 `name` 的 tool_call 条目（函数名分片尚未到达或格式异常）。组装时过滤掉 `e.name` 为空的条目，防止向循环传入无法分派的调用。

---

## 4. 可选回调模式（ChatOptions）

### 向后兼容的 API 扩展

```ts
export interface ChatOptions {
  onTextDelta?: (delta: string) => void;
  onRetry?: (info: { attempt: number; max: number; delayMs: number; reason: string }) => void;
}

// chat 签名增加可选第三参，旧调用不破坏
chat(messages, tools, opts?: ChatOptions): Promise<LlmResponse>
```

两个回调都是可选的。循环传入回调，CLI 在回调里打印；测试桩可以注入检查回调是否被正确触发。这一模式保证：

- **循环无感**：loop.ts 只多传两个回调，控制流（轮次、工具分派、确认）一行不动。
- **UI 可替换**：CLI、测试、未来的 TUI 各自实现回调，接入层不依赖具体 UI。
- **返回值语义不变**：`chat()` 仍返回收齐的完整 `LlmResponse`，流式只改变文字"怎么抵达"，不改变循环"收到什么"。

---

## 5. 注入式打桩测试（stubClients）

### 为什么不用真实 LLM 测韧性

韧性场景（限流、超时、持续失败）依赖真实网络的偶发抖动，无法稳定复现。`LlmClient` 已是接口，打桩天然支持：

```ts
// stub: 前 N 次抛可重试错，第 N+1 次返回预设响应
class RetryThenSuccessClient implements LlmClient {
  constructor(private failN: number, private successResponse: LlmResponse) {}
  async chat(...): Promise<LlmResponse> {
    if (this.callCount++ < this.failN) throw makeLlmError(429);
    return this.successResponse;
  }
}
```

四种 stub 覆盖验收矩阵：

| Stub | 模拟行为 | 覆盖验收 |
|---|---|---|
| `RetryThenSuccessClient(N)` | 前 N 次 429，第 N+1 次成功 | 自愈 + 重试不重复落地 |
| `AlwaysRetryableClient` | 持续抛可重试错 | 重试上限后明确失败 |
| `AuthErrorClient` | 抛 401 | 不无谓重试，即时失败 |
| `TimeoutClient` | 抛超时错误 | 超时被处理，不无限挂起 |

### NF-1.1 的核心测法

用 `RetryThenSuccessClient` 返回一个 write toolCall，注入自动确认，断言 Mock store **只被写入一次**——即使重试发生了 2 次，写操作也只落地 1 次。这是最直接验证"重试不重复执行写操作"的测试。

---

## 6. SDK 原生超时 vs 自造 AbortController

v0.0.2 选择 openai SDK 原生 `timeout` 参数（per-request）：

```ts
this.client.chat.completions.create({ ... }, { timeout: this.opts.timeoutMs })
```

**不自造 `AbortController` + `setTimeout`** 的理由：
- SDK 已封装正确的超时逻辑，且会抛出可识别的 `APIConnectionTimeoutError`，错误分类器可直接识别为 `retryable`。
- 自造 AbortController 需要处理 race condition（timeout 和 stream 结束同时发生）、清理定时器等细节，在 SDK 已有能力的情况下属于重复造轮子。

---

## 关键设计决策汇总

| 决策 | 选择 | 核心理由 |
|---|---|---|
| 重试实现 | 自研薄循环（非 SDK maxRetries） | 需要进度可见（onRetry 回调） |
| 错误分类 | 自研 classifyLlmError | 分类决定重试策略 + 用户提示差异化 |
| 流式文字 | 即时推给 UI | 响应性需求 |
| 流式 tool_call | 收齐后才交付 | 守门控语义（NF-1.2） |
| 超时 | SDK 原生 timeout 参数 | 避免自造 AbortController |
| 韧性归属 | 收在 LlmClient 内 | 循环零侵入（NF-6.3） |
| 新增运行时依赖 | 无 | 最小依赖原则（NF-6.2） |
