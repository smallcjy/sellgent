# agent-browser Windows Headed Mode 失败原因调研报告

**调研时间**: 2026-07-24  
**问题**: Windows 11 上 `--headed` 不显示浏览器窗口，但 macOS 上可以  
**agent-browser 版本**: 0.33.0

## 🔍 根本原因

**Windows 上 daemon 进程使用了 `DETACHED_PROCESS` 标志启动，导致其子进程（Chrome）无法显示 UI 窗口。**

### 证据链

#### 1. Daemon 启动代码（`cli/src/connection.rs:890-906`）

```rust
#[cfg(target_os = "windows")]
{
    use std::os::windows::process::CommandExt;
    
    let mut cmd = Command::new(&exe_path);
    cmd.env("AGENT_BROWSER_DAEMON", "1");
    
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
    const DETACHED_PROCESS: u32 = 0x00000008;  // ← 问题在这里
    
    daemon_child = Some(
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start daemon: {}", e))?,
    );
}
```

#### 2. Windows `DETACHED_PROCESS` 标志的含义

根据 [Windows API 文档](https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags)：

> **DETACHED_PROCESS (0x00000008)**  
> The new process does not inherit its parent's console. **This flag cannot be used with CREATE_NEW_CONSOLE.**  
> The new process can be started with or without a visible console window, depending on the application type.

**关键影响**：
- Daemon 进程作为 detached 进程启动，与任何控制台/桌面会话分离
- 从 detached 进程启动的子进程（Chrome）**继承其 detached 状态**
- Chrome 无法创建可见窗口，因为它没有关联的桌面会话（Session 0 隔离）

#### 3. Chrome 启动代码（`cli/src/native/cdp/chrome.rs:637-672`）

```rust
let mut cmd = Command::new(chrome_path);
cmd.args(&args)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());

// Unix 上有特殊处理（进程组）
#[cfg(unix)]
{
    use std::os::unix::process::CommandExt;
    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }
}

// ⚠️ Windows 上没有任何特殊处理！
// Chrome 直接从 detached daemon 启动，继承 detached 状态

let mut child = cmd.spawn().map_err(|e| {
    cleanup_temp_dir(&temp_user_data_dir);
    format!("Failed to launch Chrome at {:?}: {}", chrome_path, e)
})?;
```

**关键问题**：
- Unix/Linux 上有 `pre_exec` + `setpgid` 来设置进程组
- **Windows 上完全没有对应的处理**
- Chrome 从 detached daemon 继承了 detached 状态

#### 4. macOS/Linux 为什么可以工作？

**macOS/Linux 上没有使用 `DETACHED_PROCESS` 等价标志**：

查看 `connection.rs`，Unix 平台的 daemon 启动代码（同文件，前面的部分）：

```rust
#[cfg(unix)]
{
    use std::os::unix::process::CommandExt;
    
    let mut cmd = Command::new(&exe_path);
    cmd.env("AGENT_BROWSER_DAEMON", "1");
    apply_daemon_env(&mut cmd, session, opts);
    
    // Unix 上使用 setsid() 创建新会话，但不 detach
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();  // 创建新会话，但仍可访问显示
            Ok(())
        });
    }
    
    daemon_child = Some(
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start daemon: {}", e))?,
    );
}
```

**关键差异**：
- Unix: `setsid()` 创建新会话，但进程仍可访问 X11/Wayland 显示服务器
- Windows: `DETACHED_PROCESS` 完全切断与桌面会话的连接

### 对比表

| 平台 | Daemon 启动标志 | Chrome 能否显示窗口 | 原因 |
|------|---------------|------------------|------|
| macOS | `setsid()` | ✅ 是 | 新会话但仍能访问窗口服务器 |
| Linux | `setsid()` | ✅ 是 | 新会话但仍能访问 X11/Wayland |
| Windows | `DETACHED_PROCESS` | ❌ 否 | 完全 detached，无桌面会话 |

## 💡 解决方案

### 方案 1: 条件性使用 DETACHED_PROCESS（推荐）

在 `connection.rs` 中，当检测到 `--headed` 模式时，不使用 `DETACHED_PROCESS`：

```rust
#[cfg(target_os = "windows")]
{
    use std::os::windows::process::CommandExt;
    
    let mut cmd = Command::new(&exe_path);
    cmd.env("AGENT_BROWSER_DAEMON", "1");
    apply_daemon_env(&mut cmd, session, opts);
    
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
    const DETACHED_PROCESS: u32 = 0x00000008;
    
    // 如果启用 headed 模式，不使用 DETACHED_PROCESS
    let flags = if is_headed_mode(opts) {
        CREATE_NEW_PROCESS_GROUP  // 只用进程组，不 detach
    } else {
        CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS
    };
    
    daemon_child = Some(
        cmd.creation_flags(flags)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start daemon: {}", e))?,
    );
}
```

**优势**：
- headless 模式仍然 detached（不影响现有行为）
- headed 模式可以显示窗口
- 最小化代码改动

**劣势**：
- headed 模式下 daemon 会附加到当前控制台（可能不美观）

### 方案 2: CREATE_NEW_CONSOLE（更彻底）

让 headed 模式的 daemon 创建自己的控制台窗口：

```rust
#[cfg(target_os = "windows")]
{
    use std::os::windows::process::CommandExt;
    
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x00000200;
    const DETACHED_PROCESS: u32 = 0x00000008;
    const CREATE_NEW_CONSOLE: u32 = 0x00000010;
    
    let flags = if is_headed_mode(opts) {
        CREATE_NEW_PROCESS_GROUP | CREATE_NEW_CONSOLE
    } else {
        CREATE_NEW_PROCESS_GROUP | DETACHED_PROCESS
    };
    
    daemon_child = Some(
        cmd.creation_flags(flags)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Failed to start daemon: {}", e))?,
    );
}
```

**优势**：
- daemon 有独立的控制台窗口
- Chrome 可以显示 UI

**劣势**：
- 会看到一个额外的控制台窗口（daemon 的）

### 方案 3: 直接启动 Chrome（绕过 daemon）

headed 模式下，不使用后台 daemon，直接在前台启动 Chrome：

**优势**：
- 最简单，不需要修改 daemon 启动逻辑
- Chrome 窗口肯定可见

**劣势**：
- 架构改动较大
- 失去 daemon 的持久化优势

## 🎯 为什么 CDP 接管模式可以显示窗口？

当你手动启动 Chrome 时：

```powershell
"C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9222
```

这个 Chrome 进程：
- ✅ 从你的交互式 PowerShell 会话启动
- ✅ 继承了你的桌面会话（Session 1，非 Session 0）
- ✅ 有完整的 UI 权限
- ✅ agent-browser 通过 CDP 连接只是"控制"它，不影响其窗口状态

而 agent-browser 自己启动的 Chrome：
- ❌ 从 detached daemon 启动
- ❌ 在 Session 0 或无桌面会话
- ❌ 无法创建可见窗口

## 📊 对 sellgent 项目的影响

### 短期建议

**使用 CDP 接管模式，而非依赖 --headed**：

```typescript
// src/platform/browserExec.ts
async function launchBrowser(config: Config): Promise<Browser> {
  if (config.browser.headed && process.platform === 'win32') {
    // Windows 上使用手动启动 + CDP 接管
    console.log('Headed mode on Windows requires manual browser launch');
    console.log('Run: chrome.exe --remote-debugging-port=9222');
    console.log('Then agent will connect via CDP...');
    
    // 等待用户手动启动，或自动启动带调试端口的 Chrome
    const chromePath = findChromePath();
    const debugPort = 9222;
    
    // 启动 Chrome（会显示窗口）
    spawn(chromePath, [
      `--remote-debugging-port=${debugPort}`,
      '--user-data-dir=C:\\temp\\sellgent-chrome'
    ], { detached: false, stdio: 'ignore' });
    
    // 等待端口可用
    await waitForPort(debugPort);
    
    // Playwright 连接到现有实例
    return playwright.chromium.connectOverCDP(`http://localhost:${debugPort}`);
  } else {
    // 其他平台或 headless 模式正常启动
    return playwright.chromium.launch({ 
      headless: !config.browser.headed 
    });
  }
}
```

### 中期建议（如果要贡献 agent-browser）

给 agent-browser 提 PR 修复这个问题：

1. 在 `connection.rs` 中检测 headed 模式
2. headed 模式下不使用 `DETACHED_PROCESS`
3. 添加 Windows 集成测试验证

### 长期建议

采用 WebSocket 流式方案，不依赖原生窗口：
- 跨平台一致
- 远程可访问
- 更适合生产部署

## 🔗 相关资源

- [Windows Process Creation Flags](https://learn.microsoft.com/en-us/windows/win32/procthread/process-creation-flags)
- [Session 0 Isolation](https://learn.microsoft.com/en-us/windows/win32/services/interactive-services)
- [agent-browser GitHub](https://github.com/vercel-labs/agent-browser)

## 总结

**根本原因**：Windows 上 daemon 使用 `DETACHED_PROCESS` 启动，导致 Chrome 继承 detached 状态无法显示窗口。

**立即可用的解决方案**：使用 CDP 接管模式（手动启动 Chrome + agent-browser 连接）。

**长期方案**：给 agent-browser 提 PR，或在 sellgent 中自己实现 Windows headed 模式的特殊处理。
