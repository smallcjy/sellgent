# agent-browser Headed Mode 调查报告

**调研时间**: 2026-07-24  
**调研人**: Claude (via Ryan Cai)  
**agent-browser 版本**: 0.33.0  
**环境**: Windows 11 Pro 10.0.26200

## 调研问题

agent-browser 是否真的可以呼出打开的浏览器界面让用户看到正在发生什么？

## 结论

**文档声称支持，但实际测试在 Windows 上未能显示可见窗口。**

### 文档证据

1. **README.md:1180-1192** 明确说明支持 headed mode：
   ```bash
   agent-browser open example.com --headed
   ```

2. **源码证据** (`cli/src/native/cdp/chrome.rs:443-444`)：
   ```rust
   if options.headless && !has_extensions {
       args.push("--headless=new".to_string());
   ```
   逻辑正确：只有 `headless=true` 才添加 `--headless=new` 参数。

3. **其他可观测性能力**：
   - WebSocket 流式推送（`README.md:1401-1485`）
   - Dashboard 监控面板（`README.md:960-1009`）
   - 双向交互输入事件接收

### 实际测试结果

**测试环境**: Windows 11, PowerShell  
**测试时间**: 2026-07-24

#### 测试 1: 基础 --headed 参数

```powershell
agent-browser --headed open https://example.com
```

**结果**:
- ✅ 命令执行成功，返回 `✓ Example Domain`
- ✅ Chrome 进程启动（11 个进程）
- ❌ 所有 Chrome 进程的 `MainWindowHandle = 0`
- ❌ 所有进程的 `MainWindowTitle` 为空
- ❌ **未出现可见的浏览器窗口**

#### 测试 2: 环境变量方式

```powershell
$env:AGENT_BROWSER_HEADED='true'
agent-browser open https://example.com
```

**结果**: 与测试 1 相同，无可见窗口

#### 测试 3: 配置文件方式

```json
{
  "headed": true,
  "ignoreHttpsErrors": true
}
```

```powershell
agent-browser --config "C:\Users\Ryan Cai\agent-browser-test.json" open https://example.com
```

**结果**: 与测试 1 相同，无可见窗口

#### 进程检查细节

```
Id    WindowTitle  HasWindow
--    -----------  ---------
4028               False
10284              False
15300              False
... (所有 Chrome 进程)
```

**分析**:
- `MainWindowHandle = 0` 表示进程没有主窗口句柄
- 这通常意味着进程以后台模式运行，没有创建可见窗口

### 可能的原因

1. **Windows 特定问题**
   - agent-browser 可能在 Windows 上的 headed 模式有 bug
   - Chrome 启动参数可能需要额外的 Windows 特定标志

2. **后台 daemon 架构限制**
   - agent-browser 使用后台 daemon 架构
   - daemon 进程可能没有关联的桌面会话 (Session 0 isolation)

3. **Chrome 启动上下文**
   - Chrome 可能需要在 interactive session 中启动才能显示窗口
   - Windows 服务或后台进程启动的 Chrome 默认没有 UI

4. **未实现的功能**
   - 虽然文档提到支持，但 Windows 上可能尚未完全实现
   - 或者需要额外的配置/环境变量

### 对比其他平台

**Linux**: README.md:1190 提到
> On Linux hosts with no display (servers, containers), `--headed` still works: when `DISPLAY` is unset and Xvfb is installed, agent-browser starts a private virtual display

**Windows**: 无类似的特殊处理说明

## 替代方案

### 1. Dashboard 实时监控（已验证可用）

```bash
# 启动仪表盘
agent-browser dashboard start

# 浏览器访问 http://localhost:4848
# 可以看到实时视频流
```

**优势**:
- 不依赖原生窗口
- 通过 WebSocket 流式推送浏览器画面
- 可远程访问
- 包含命令历史、控制台输出

**劣势**:
- 不是"原生窗口"
- 有一定延迟（视频流编码/传输）

### 2. 截图方式

```bash
agent-browser open https://example.com
agent-browser screenshot step1.png
agent-browser click @e1
agent-browser screenshot step2.png
```

**优势**:
- 简单可靠
- 适合调试和记录

**劣势**:
- 非实时
- 需要手动触发

### 3. 查看 GitHub Issues

可能需要去 agent-browser 的 GitHub 仓库检查：
- 是否有人报告过 Windows headed mode 不工作
- 是否有 workaround
- 是否是已知 bug

## 对 sellgent 项目的影响

### 核心理念实现路径

sellgent 的核心理念是"**可见、可介入**的人机协同"，现在看来有三种实现路径：

#### 路径 1: 原生 headed mode (理想但可能受限)

- **优势**: 最直观，用户看到真实浏览器窗口
- **风险**: 
  - 可能在 Windows 上存在技术限制（如本次调研发现）
  - 依赖桌面会话，不适合无头服务器部署
  - 可能需要深入 Playwright/CDP 底层解决

#### 路径 2: WebSocket 流式 + Web 工作台 (工业级)

- **优势**: 
  - agent-browser 已验证可行
  - 跨平台一致
  - 支持远程访问
  - 可集成到 Web UI 中
- **劣势**:
  - 需要额外开发前端工作台
  - 有视频编码/传输延迟
- **适合阶段**: v0.7.0+ 可观测性线

#### 路径 3: 混合方案 (渐进式)

- **v0.6.x (当前)**: 配置支持 headed mode，本地开发可用（如果能解决 Windows 问题）
- **v0.7.0**: WebSocket 流式 + 基础 Web 工作台
- **v0.8.0**: 完整 Dashboard + 人工介入能力

### 建议

1. **短期** (v0.6.x):
   - 先在配置中添加 `headed` 选项（1-2h，零风险）
   - 本地开发环境可能可用，生产环境不依赖它
   - 重点验证 Playwright 的 `headless: false` 在 Windows 上是否可用

2. **中期** (v0.7.0):
   - 采用 WebSocket 流式方案（更可靠）
   - 参考 agent-browser 的 Dashboard 架构
   - 这是工业级的"可见性"实现方式

3. **调研任务**:
   - 验证 Playwright 单独使用时 `headless: false` 在 Windows 上是否能显示窗口
   - 如果不能，问题在底层 Chrome/CDP，不是 agent-browser 特有

## 验证 Playwright 的下一步

建议创建一个最小测试脚本验证 Playwright 自身的 headed 模式：

```typescript
import { chromium } from 'playwright';

(async () => {
  const browser = await chromium.launch({ 
    headless: false,
    devtools: true 
  });
  const page = await browser.newPage();
  await page.goto('https://example.com');
  await page.waitForTimeout(10000); // 等待 10 秒观察
  await browser.close();
})();
```

如果这个脚本也无法显示窗口，说明问题在 Playwright 层面，不是 agent-browser 的问题。

## 参考资料

- agent-browser README.md: `C:/D盘/Project/agents/agent-browser/README.md`
- agent-browser 源码: `C:/D盘/Project/agents/agent-browser/cli/src/native/cdp/chrome.rs`
- 本项目核心理念: `doc/specs/notes/build_vs_reuse_boundary.md` 原则 6
