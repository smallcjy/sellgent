# agent-browser 守护进程 / Chrome 泄漏修复

commit: `66a420c` fix: close agent-browser session on exit, prevent daemon + Chrome leaks

## 现象

sellgent 关闭后,它拉起的 `agent-browser` 守护进程和其持有的 Chrome 实例都还活着,不会随主进程退出而清理。长期运行下进程数单向增长。

实测基线(修复前,机器上累积的历史泄漏):

- 3 个孤儿 `agent-browser-win32-x64.exe` 守护进程,父进程已死(`ParentProcessId` 指向不存在的进程),启动时间分布在 7/24、7/25、7/28 —— 每次运行 sellgent 都新增一个,从未清理。
- 每个泄漏的守护进程持有约 4~11 个 Chrome 子进程(主进程 + GPU + network service + storage service + crashpad handler),按 `--user-data-dir` 分组可数出量级。
- `~/.agent-browser/` 下 47 个 `sellgent-*.config` 残留文件,而 `.pid`/`.port` 等注册表文件已经消失 —— 这正是"不可达"的证据:agent-browser 自己的 `session list` 和 `close` 都无法再定位到这些守护进程,因为定位靠 `.pid` 文件,文件没了但进程没死。

## 根因

`src/channel/exec.ts` 里 `execChannel` 每次调用都是一次性 `spawn`:model 发一条子命令,进程跑完就退出,`stdout`/`stderr` 收完就 resolve。这一层没有问题——它只是转发。

真正持有浏览器的是 **agent-browser 自己的常驻 daemon**:第一次对某个 `--session <name>` 发命令时,agent-browser 会拉起一个守护进程和一个 Chrome,daemon 常驻,后续同 session 的命令都是发给这个 daemon,不是重新起浏览器。daemon 的生命周期由 `agent-browser close [--all]` 显式终止,或者 `AGENT_BROWSER_IDLE_TIMEOUT_MS`(默认关闭)超时后自动终止。

`src/index.ts` 里,每次运行给 `Channel` 分配一个全新的 session 名(`sellgent-${randomUUID().slice(0,8)}`,见 `main()` 里的注释:"A fresh name each time keeps two runs from sharing page state"),但主循环 `await cli.start(kernel, session)` 跑完之后,再没有任何代码告诉 agent-browser 去关掉这个 session。CLI 退出時只做了 `this.input.stop()` 和打印 `Goodbye.`(`src/cli/cli.ts` 的 `finally` 块),没有触碰 Channel 或浏览器进程。

于是:

1. sellgent 每次启动,只要执行过一次浏览器命令,就会在 agent-browser 侧新开一个 daemon + Chrome。
2. sellgent 进程退出后,这个 daemon 不是它的子进程(是通过 `spawn` 一次性调用起来的,agent-browser 自己内部再拉起真正常驻的部分),不会随父进程退出被杀。
3. daemon 失去了发指令的客户端,但自己不知道要退出——没有设置 idle timeout,也没人调 `close`。
4. `.pid` 之类的注册表文件会在某个时间点被清掉(推测是 agent-browser 自身的某种回收逻辑或者非正常退出路径的残留清理),但那时进程本体已经不在这次 session 的可寻址范围内了,变成真正的孤儿。

## 修复

思路:sellgent 主动对自己开的 session 调 `agent-browser --session <name> close`,在退出路径上做,而不是指望 agent-browser 自愈。

### `src/channel/channel.ts`

新增 `Channel.close()`:

```ts
async close(): Promise<void> {
  if (!this.dispatched) return; // Nothing ever opened; nothing to close.
  try {
    await execChannel(['close'], {
      binaryPath: this.config.binaryPath,
      sessionName: this.config.sessionName,
      timeoutMs: 5_000,
    });
  } catch {
    // Session may already be gone. Not an error.
  }
}
```

两个细节:

- **`dispatched` 门控**。加一个私有字段,在 `run()`(所有真正打到浏览器的调用都过这里)里置位。一次都没跑过浏览器命令的会话(用户开了 sellgent 又直接 `exit`)没有 daemon 存在,调 `close` 只是白等一次 spawn+超时。实测过这个成本:不加门控时,即使从没开过浏览器,退出也要多等约 900ms;加了门控是 0ms。
- **吞掉错误**。session 可能已经被用户手动关掉,或者 daemon 已经因为其它原因退出——`close` 失败不代表退出流程本身失败,不应该让程序因为清理浏览器失败而报错退出。

没有走 Gate:这是进程级别的资源清理,不是对用户账号的写操作,不适用 INVARIANTS 里"写操作需批准凭据"那一套。

### `src/index.ts`

```ts
try {
  await cli.start(kernel, session);
} finally {
  await channel.close();
}
```

`finally` 保证不管 `cli.start` 是正常结束、异常退出还是被中断,`channel.close()` 都会跑一次。

## 验证

成功检查语句:跑一次真实的浏览器操作,`exit`,进程数对比。

用一个临时脚本(未入库,验证后删除)分别测了修复前/后两种路径,通过环境变量 `--no-close` 开关控制是否调用新加的 `channel.close()`,复现"旧行为"和"新行为"的对照:

**Arm 1 —— 不调用 close(复现旧行为)**

```
before:  daemons=3 agent-chrome=0
open:    kind=ran exit=0
during:  daemons=4 agent-chrome=11 pid=40832
after:   daemons=4 agent-chrome=11
         our daemon alive=true
         registry: sellgent-leakcheck-*.{config,engine,pid,port,stream,version}
RESULT: LEAKED
```

**Arm 2 —— 调用 close(修复后)**

```
before:  daemons=3 agent-chrome=0
open:    kind=ran exit=0
during:  daemons=4 agent-chrome=11 pid=29320
close:   channel.close() returned
after:   daemons=3 agent-chrome=0
         our daemon alive=false
         registry: sellgent-leakcheck-*.config   (仅剩一个不影响进程的桩文件)
RESULT: CLEAN
```

判定口径:`agent-chrome` 不是总 Chrome 进程数(用户自己的 Chrome 会话本身就在几十个进程量级波动,不能拿来做信号),而是按 `--user-data-dir` 是否落在 `Temp\tmp.*` 或 `Temp\agent-browser-chrome-*` 下筛出来的、agent-browser 自己拉起的临时 Chrome。

另外单独验证了从未打开浏览器的会话退出成本:加 `dispatched` 门控前 ~900ms,加之后 0ms。

`npm run typecheck` 全程保持绿。

清理:验证用的临时脚本(`leak-check.mjs`、`close-nosession.mjs`、`chrome-audit.ps1`、`daemon-audit.ps1`)以及机器上此前累积的 4 个孤儿 daemon 和 47 个 `.config` 残留文件均已手动清除,不影响本次代码改动。

## 已知边界(未处理)

- **历史遗留的孤儿进程不会自愈**。这次修复只管"以后新开的 session 会被关掉",机器上已经存在的、`.pid` 文件已经丢失的孤儿 daemon 不会被这次改动清理——它们已经不可寻址,只能手动 `Stop-Process` 或重启机器。
- **异常路径未覆盖**:进程被 `kill -9`、系统崩溃、断电等场景下,Node 的 `finally` 不会执行,daemon 依然会泄漏。要根治这一类,需要 agent-browser 侧的 `AGENT_BROWSER_IDLE_TIMEOUT_MS` 兜底(这次没有设置,因为不确定对长任务是否有副作用,留给后续按需决定)。
- 没有验证多开多个 sellgent 实例并发退出时是否存在竞争——目前每个实例的 session 名带 `randomUUID`,理论上互不影响,但未实测。
