---
name: aliexpress-pricing-upload
description: |
  Excel + AliExpress 产品定价上传自动化。当用户提到结合 Excel 定价表（知易定价器）和 AliExpress/速卖通 CSP 后台建 SKU 行、填写产品 SKU 价格时使用此 skill。触发场景：Excel 定价计算 + 速卖通商品发布、用销售属性/主色系批量建 SKU 规格行、SKU 价格填写、区域零售价设置、批量导入各国定价。即使用户只是提到"上传产品"、"建SKU"或"填SKU价格"加上 Excel 相关上下文，也应触发此 skill。
compatibility: |
  Windows + 本机 Microsoft Excel（公式重算靠 Excel COM，非 openpyxl）；
  python -m pip install pywin32；agent-browser；Google Chrome；
  知易-32国区域定价器 Excel 文件。
  浏览器必须用 scripts/launch-chrome-debug.sh 启动后以 --cdp 附着，不可用 --auto-connect。
  **登录必须在附着之前完成**（见阶段 0），否则登录动作发生在 CDP 控制下，会被风控拦截。
---

# AliExpress 定价上传

从知易定价器 Excel 读取各国产品原价，填入 AliExpress CSP 商品发布页面的 SKU 价格与区域零售价。
支持**单 SKU** 和**多 SKU（多规格）**。

---

# 🔴 四条红线（违反即失败，没有例外）

## 红线 1：绝对不能点击「提交」

不点 **提交 / 发布 / 上架 / 下架 / 取消发布**。这些是不可逆的对外动作。
**只有用户能决定何时提交**，你的职责到「填完 + 校验通过 + 已保存」为止。

`sku_table.py` 里的 `safe_click()` 会拿到目标按钮文字后做黑名单比对，命中
`提交|发布|上架|删除|清空|重置|放弃|下架` 直接拒绝并退出——**连读不到文字的按钮也拒绝**
（无标签图标按钮可能是删除）。所以：**所有点击都必须走 `sku_table.py`，不要直接 `agent-browser click`。**

## 红线 2：绝对不能在未保存的情况下离开/刷新页面

不执行 `reload` / `open <新url>` / `back` / `forward` / `close` / `pushstate`，
不切标签页，不关窗口——**除非用户已经保存并明确要求**。

页面上的 SKU 数据在保存前只存在于内存里，刷新即全部丢失（要重新展开行、重新勾国家、重新填价）。
`sku_table.py` **没有任何一行代码能导航**（没有 `--allow-navigation` 这种开关）。
它还在页面注入 identity token：token 消失/改变 = 页面被换过，脚本立刻 abort，
**不会**在丢失后的空表上"贴心地"重填一遍让你误以为一切正常。

需要保存时用唯一的写操作入口：
```bash
python .claude/skills/aliexpress-pricing-upload/scripts/sku_table.py save --yes
```
它只点文字**精确等于** `保存|暂存|保存草稿|存草稿` 的按钮（所以「保存并提交」永远点不到），
找到多个或找不到就报错让用户手动点。

## 红线 3：绝对不能做导致数据丢失的行为

具体禁止清单（每一条都有实测踩坑记录）：

| 禁止 | 后果 |
|---|---|
| 清空国家弹窗的搜索框（`Control+a`+`Backspace`、连按 `Backspace`） | 搜索框同时存着已选国家的 token，删空文字后继续删会**逐个吃掉已选国家**，实测全部丢失 |
| 重复点击已勾选的国家 | 变成**取消勾选**，该国零售价列消失 |
| 在已有数据的单元格上做「先清空再想想」 | 中途出错就留下空值；`table.js` 的写入是原子的清空+填入 |
| `agent-browser close` / `close --all` | 直接杀掉浏览器，未保存数据全丢 |
| 重新生成规格 / 改规格结构 | 会重建 SKU 行，已填的价格全部作废 |
| **填完价再去建销售属性行** | 同上：建行重建 SKU 表，价格全丢。**建行必须最先做**（阶段 0.5） |
| 在已填好的销售属性行上改颜色/名称 | 会重建该行对应的 SKU，价格作废。`sales_attrs.py` 只追加、从不改已有行 |
| 在虚拟滚动表上"只填一屏"就当填完了 | 10 个 SKU 只渲染约 7 行，剩下的没 input。必须分批滚动填完，见阶段 4 |

## 红线 4：绝对不能做 skill 内未规定的行为

只做本文档明确写出的动作。遇到没写的情况——弹出未知对话框、页面结构和预期不符、
校验不通过原因不明、用户的需求超出本 skill——**停下来问用户**，不要即兴发挥。

尤其不要：自己写 `agent-browser eval` 去改页面（用 `table.js` 提供的接口）、
自己写勾选国家的循环（用 `country-popup.sh`）、自己猜某个按钮是干什么的。

**也不要用注入 JS 去重造 agent-browser 已有的能力**（滚动避让、找浮层、点浮层里的项）。
实测教训：我用 JS 手写 `scrollIntoView`+遮挡探测、用「数 ArrowDown」选下拉，
两条路都错，而 `scrollintoview` / `snapshot -i -c` / `click @eN` 一次就对。
排查顺序是：`agent-browser skills get core --full` 查原生命令 → `snapshot -i -c` 看真实结构
→ 才考虑 JS。详见阶段 5 的对照表。

**临时诊断也算动页面**：本次会话我为了试"撑高虚拟列表"用 eval 改了 holder 的
inline `max-height`，把页面自己的 `500px` 抹掉了，随后虚拟滚动检测全部失效、
排查方向被带偏很久。要试探性改样式，改完**立刻恢复**，或者干脆只读不写。

---

# 快速路径（正常情况全流程 5 条命令）

前置：阶段 0 已完成（Chrome 已启动、已登录、已附着、在商品发布页）。

```bash
S=.claude/skills/aliexpress-pricing-upload/scripts

# 0. 【必须最先】用销售属性建出 SKU 行：每行选主色系第一个颜色 + 填 SKU 英文名
#    ⚠️ 顺序不可颠倒：建行会重建 SKU 价格表，先填价再建行 = 价格全丢（红线 3）
python $S/sales_attrs.py build --sku "ModelA,100,100" --sku "ModelB,120,150"

# 1. 一次算完所有 SKU 的所有国家价格（一个 Excel 会话，~2s）
python $S/compute_pricing.py --file "知易-32国区域定价器1.12.xlsx" \
  --sku "ModelA,100,100" --sku "ModelB,120,150" \
  --stock 200 --package 15x5x10 --logistics 普货 --origbox 是 \
  --out .tmp-pricing/plan.json

# 2. 勾选国家（一条命令勾完 24 国）
bash $S/country-popup.sh select 俄罗斯 美国 加拿大 英国 以色列 巴西 智利 澳大利亚 \
  乌克兰 白俄罗斯 日本 泰国 新加坡 韩国 印度尼西亚 马来西亚 菲律宾 越南 \
  沙特阿拉伯 阿联酋 土耳其 哥伦比亚 墨西哥 摩洛哥
bash $S/country-popup.sh close

# 3. 写入整张表（所有行 x 所有字段 x 所有国家）+ 回读校验
#    虚拟滚动下会自动分批（滚动→rescan→再填），直到全部 plan 行都覆盖
#    + 逐行设置是否原箱/物流属性（脚本内部循环，你不用发 2N 条命令）
python $S/sku_table.py apply --plan .tmp-pricing/plan.json

# 3b. selects 若有失败，直接重跑（幂等）。实测 15/20 → 19/20 → 20/20 收敛
python $S/sku_table.py selects --plan .tmp-pricing/plan.json

# 4. 让用户确认后保存
python $S/sku_table.py save --yes
```

> **`--sku` 的名称在第 0 步和第 1 步必须完全一致**：第 0 步把它写进页面的「自定义名称」，
> 第 3 步用它把 plan 行匹配到页面行。两边不一致 → 匹配失败或错位。

**为什么这样就够快**：`apply` 把「N 行 × (零售价+货值+库存+重量+3尺寸+24国)」
合成**一次** `eval` 往页面灌，93 个单元格实测 0.27s。
旧流程是每个单元格一条 `agent-browser fill` + 每次重新 snapshot 找 `@eN`——
一次进程启动 ~0.3-0.5s，光进程开销就 40s+，还要 LLM 为每个格子做一次决策。

**批量原则**：相似动作一次决定、一次执行。你只需要在生成 plan 时思考一次
（成本/重量/国家列表），剩下的机械填写交给脚本。**不要**退化成一格一格填。

---

## 阶段 0：启动浏览器并完成准备工作（必须最先执行）

**两条核心原则，缺一不可：**

1. **由我们自己启动"真实 Chrome"并开放调试端口**，再让 agent-browser 通过 CDP *附着*上去。绝不让 agent-browser 自己启动浏览器。
2. **登录必须在"未附着"状态下完成，附着只能发生在登录之后。**

### 原则 1：为什么必须附着真实 Chrome

agent-browser 自启的 Chrome 是 Playwright 控制的，带临时 profile
（`Temp\agent-browser-chrome-<uuid>`）和 `--remote-debugging-port=0`，
`navigator.webdriver=true` → 网站判定为机器人，**登录验证必然失败**。

实测对比（Chrome 150.0.7871.187 + agent-browser 0.33.0，用 `check-browser.sh --attached` 复现）：

| 指纹 | agent-browser 自启（错） | CDP 附着真实 Chrome（对） |
|------|--------------------------|---------------------------|
| `navigator.webdriver` | `true` | `false` |
| `navigator.plugins` | `5` 但类型可疑 | `5`，`[object PluginArray]` |
| `window.chrome.loadTimes` | — | 原生函数（`[native code]`） |
| user-data-dir | `Temp\...-<uuid>` 临时 | 持久化专用 profile |
| WebGL vendor | 常为 SwiftShader/取不到 | `Google Inc. (NVIDIA)` 真实 ANGLE |

> **关键坑**：Chrome 136+ **拒绝**在默认 user-data-dir 上开启 `--remote-debugging-port`
> （静默忽略，端口永不监听）。Chrome 150 上**依然如此**。
> 因此**必须指定一个专用的 `--user-data-dir`**，也就意味着要在专用 profile 里登录一次
> （仅一次，之后永久保留）。

### 原则 2：登录必须先于附着（本 skill 最容易踩错的一步）

附着后的浏览器指纹虽然干净，但**登录**是风控最严的动作：站点会同时看 CDP 活动痕迹、
profile 新旧程度、设备指纹。旧版流程是「附着 → 打开 CSP → 让用户登录」，
于是用户的登录动作发生在 Playwright 已接管的页面上——这正是"登录受限"的根因。

正确顺序：

```
启动带端口的真实 Chrome（不附着任何东西）
        ↓
用户在该窗口手动登录          ← 此刻浏览器与普通 Chrome 完全无法区分
        ↓
用 check-browser.sh 零footprint确认已登录（只读 HTTP，不附着）
        ↓
才 agent-browser --cdp 附着，开始自动化
```

> **只开着调试端口、但没有任何客户端附着时，页面里探测不到任何自动化痕迹**
> （已实测：`webdriver:false`、真实 GPU、无 `Runtime.enable` 泄漏）。

### 步骤 0a：启动带调试端口的真实 Chrome，并直接打开目标站

```bash
bash .claude/skills/aliexpress-pricing-upload/scripts/launch-chrome-debug.sh \
  --url https://csp.aliexpress.com/
```

脚本会：探测 `9222` 已监听则复用（幂等）；否则用专用 profile
`%LOCALAPPDATA%\agent-browser-csp-profile` 启动；检测 profile 是否被另一个 Chrome 占用
（占用时端口永不监听，直接报错而非干等）；轮询等待端口就绪。

> 该专用 profile 与用户日常 Chrome **互不干扰**，可同时运行。
> 参数：`--fresh` 清空重来、`--port <n>` 换端口、`--url <url>` 启动即打开。

可选：把默认 profile 的登录态搬过来（免重新登录，**日常 Chrome 和调试 Chrome 都需先退出**）：
```bash
bash .claude/skills/aliexpress-pricing-upload/scripts/seed-profile-from-default.sh
```
失败也无所谓，手动登录一次即可。

### 步骤 0b：让用户登录（此时绝对不要附着任何东西）⚠️

告知用户：

> 浏览器已打开 AliExpress CSP。请先完成登录，登录完成后告诉我。
> 此刻浏览器没有被任何自动化程序接管，和你平时用的 Chrome 完全一样，可以放心登录。

**在用户确认登录完成之前，一条 `agent-browser` 命令都不要执行。**
需要确认登录状态时用零 footprint 检查（只读 CDP 的 HTTP 接口，不附着，可反复轮询）：

```bash
bash .claude/skills/aliexpress-pricing-upload/scripts/check-browser.sh --expect csp.aliexpress.com
```

### 步骤 0c：登录完成后才附着

```bash
agent-browser --session csp --cdp 9222 open https://csp.aliexpress.com/
```

**这是整个流程中唯一允许的 `open`**（此时页面还没有任何数据，不违反红线 2）。
之后再 `open` 就是红线 2 违规。

> `--cdp` 与 `--auto-connect` **不能同时使用**。用 `--cdp <port>` 显式附着：
> `--auto-connect` 找不到端口会**静默退回自启浏览器**，正是原来失败的根因。
> 后续每条 `agent-browser` 命令都必须带 `--session csp --cdp 9222`
> （`sku_table.py` / `country-popup.sh` 已内置，直接用脚本就不会漏）。

### 步骤 0d：附着后做一次完整指纹自检

```bash
bash .claude/skills/aliexpress-pricing-upload/scripts/check-browser.sh --attached --session csp
```

逐项打印 PASS/FAIL，全 PASS 时退出码 0。
若 `navigator.webdriver` 为 FAIL，说明附着失败、正在操作自启浏览器，**立即停止**并回到 0a。

### 步骤 0e：让用户把页面停在商品发布页

> 请继续：
> 1. **进入商品发布页面**（新建或打开草稿）
> 2. 滚到能看到 **"销售属性"** 和 **"SKU价格与库存"** 的位置
> 3. 完成后告诉我 SKU 列表（名称必须英文、成本、重量），我来建行并填写

**规格/SKU 行由我们自己建**（阶段 0.5），不要再让用户手工设置规格 ——
用户手工建的行名称未必是英文，而名称是后面匹配行的依据。

用户确认后用 `scan` 确认页面就绪（**这取代了旧流程的 `snapshot -i`**，
输出短得多且直接给出结构化结果）：

```bash
python .claude/skills/aliexpress-pricing-upload/scripts/sku_table.py scan
```

真实页面的典型输出（10 个 SKU、24 国已勾、虚拟滚动只渲染 6 行）：
```
page   : https://csp.aliexpress.com/ait/cn_pop/item_product/product_publish?draftId=...
rows   : 6  (本屏渲染；页面共 10 个 SKU，虚拟滚动)   (row source: index+index, join=sku)
grids  : [9列x6行 retail/declared]  [24列x6行 cn:俄罗斯/cn:巴西]
fields : retail declared shipping stock origbox weight package logistics code
country: n=24  俄罗斯、巴西、美国、韩国、...

#  collapsed  countries  SKU                       fields
0  -          24         2004A blue                code,declared,logistics,origbox,package,retail,stock,weight
1  -          24         2004A yellow green        code,declared,logistics,origbox,package,retail,stock,weight
```

检查点：
- `rows` **小于** 「页面共 N 个 SKU」是**正常的**（虚拟滚动），`apply` 会自动分批填完。
  但那个 N 必须与你的 SKU 数量一致 —— 不一致 `apply` 会直接拒绝跑。
- `join=sku` 表示跨容器按 SKU 名配对（正确）。若是 `join=index` 说明页面没给出可用的行名，
  在虚拟滚动下**不安全**，停下来问用户（红线 4）。
- `row source: index+index` 表示列按序号映射（正确）。出现 `geometry` 说明退到了兜底策略。
- `grids` 应该是 **2 个**：9 列基础字段 + N 列国家价。
  只有 1 个 grid → 还没勾国家（正常，去阶段 3）
- `fields` 必须含 `retail declared stock weight package logistics`；
  缺 `logistics` 说明页面结构变了，**停下来问用户**（红线 4）
- `country: n=` 与目标国家数一致
- `collapsed=YES` 的行还没有输入框，`apply` 会自动展开

> **已有的行不要自己改**：重新生成规格会重建 SKU 行、作废已填数据（红线 3）。
> 行数或名称不对 → 告诉用户，让用户决定。

### 极端情况：连开着端口都过不了登录（如 Google 账号）

```bash
# 1) 无端口窗口，纯净登录
bash $S/launch-chrome-debug.sh --login --url https://csp.aliexpress.com/
# 2) 用户登录完成后，**完全关闭该窗口**（同一 profile 不能同时开两个 Chrome）
# 3) 再带端口启动，登录态已在 profile 里
bash $S/launch-chrome-debug.sh --url https://csp.aliexpress.com/
```

> 第 2 步的关闭是硬要求：Chrome 对同一 `--user-data-dir` 只允许一个实例，
> 旧窗口不关，带端口的启动会被并入旧进程、端口永不监听。
> 提醒用户登录时勾选"记住我"。

---

## 阶段 0.5：用销售属性建出 SKU 行（必须在所有填写之前）

用户会给你若干 SKU，每个包含**名称（必须纯英文）、成本、重量**。这一步把每个 SKU
变成页面上的一行：在「销售属性」下点主色系选**第一个颜色**，在旁边「自定义名称」填 SKU 名，
填完会自动出现新的一行，重复直到所有 SKU 建完。

### ⚠️ 顺序不可颠倒

**建行会重建 SKU 价格表**，已填的价格全部作废（红线 3）。所以：
**先建完所有行 → 再勾国家 → 再填价**。反过来做等于白干。

`sales_attrs.py build` **不会修改任何已建好的行**（改行 = 重建该行 SKU = 价格作废），
只在第一个空行往后追加，就是为了防这件事。

### SKU 名称必须纯英文 —— 非英文立刻停止

```bash
python $S/sales_attrs.py build --sku "ModelA,100,100" --sku "ModelB,120,150"
```

名称含任何非 ASCII 字符（中文、全角符号、emoji）时脚本**直接退出**，不会建任何行。

**为什么是硬停止而不是警告**：名称是阶段 4 把 plan 行匹配到页面行的**唯一依据**。
非 ASCII 名称会在 shell → 页面 → 回读这条链路上被破坏（本机控制台是 GBK 代码页，
实测中文在多处显示为乱码），匹配错位的后果是**价格填到错误的 SKU 上**——
这种错误在页面上看不出来，直到订单发错货。

脚本**先校验全部名称再动页面**：半途停止会留下一个建了一半的页面，要用户手工清理。

### 先探查再动手（推荐第一次用时跑一遍）

```bash
python $S/sales_attrs.py state    # 只读：当前有几行、各行选了什么
python $S/sales_attrs.py probe    # 打开第一行的主色系下拉，列出所有选项，然后关掉——不选
```

`probe` 实测输出（真实页面，12 个颜色）：
```
销售属性行数: 1
#   主色系           自定义名称                 勾选    控件
0   (选择主色系)                             False sel/name

== 打开 row 0 的主色系下拉（只看，不选）==
选项数: 12
  [0] 黄蓝
  [1] 白色
  [2] 蓝色
  ...
关闭下拉（不选任何颜色）...
没有做任何修改。
```

**`probe` 保证零改动**：它选完就用 `dismiss_overlay` 关掉下拉（不是按 Escape，实测无效）。
要换颜色用 `--colour-index N`（默认 0 = 第一个）。

### build 做了什么（每行）

1. **`agent-browser scrollintoview`** 把该行主色系触发器滚到视口中间，再点开（走 `safe_click`），
   轮询等 portal 面板挂载
2. 选第 `--colour-index` 个选项；**disabled 的选项会报错而不是硬点**
3. 确认该行主色系已变为具体颜色（不再是 placeholder）
4. 用 React 原生 setter 写「自定义名称」（`el.value=x` 会被 formily 忽略）
5. **确认新的空行出现** —— 这个 UI 就是靠"多出一行"表示上一行已提交，
   所以这是最可靠的成功信号，不靠猜
6. 回读名称，与输入不一致就算失败

> **为什么第 1 步必须先 `scrollintoview`**：实测建到**第 8 行**时失败，
> 报 `covered by div.ait-scene-form-footer` —— 页面有吸底工具条，
> 而 click 自带的滚动只滚"最小距离"，正好把元素贴在底边、压在工具条下面。
> 前 7 行侥幸位于视口中部才没事。**这类问题用原生 `scrollintoview` 解决，
> 不要在注入 JS 里重写滚动/避让逻辑**（见阶段 5 的表格）。

**第一个失败即停止**：继续建会让后面的行落在错误的序号上，
而序号错位 → plan 行匹配错位 → 价格填错 SKU。

**可断点续建**：重跑会读页面已有行、跳过已建好的名称、从第一个空行接着建。
所以第 8 行失败后修好再跑，不用从头来。

### 「设 置」按钮不要碰

销售属性区下方有个「设 置」按钮，**与本流程无关**（已确认）。脚本不会点它。
按红线 4，不要自己猜它的作用去点。

---

## 阶段 1：一次收集所有参数（不要逐项来回问）

**一次性把所有参数问清**，然后一条命令算完。典型用户输入：

```
单 SKU：ModelA 成本 18元，重量 100g
多 SKU：ModelA: 成本100元 重量100g | ModelB: 成本120元 重量150g
```

**名称必须是纯英文**（阶段 0.5 会强制校验；非英文立刻停止，不建任何行）。
用户给的是中文名时，**不要自己translate或音译** —— 停下来让用户给英文名（红线 4）。

| 参数 | CLI | 默认值 |
|------|-----|--------|
| Excel 文件 | `--file` | `知易-32国区域定价器1.12.xlsx` |
| 每 SKU 名称/成本/重量 | `--sku "名称,成本,重量g"`（可重复） | 必填，名称须英文 |
| 汇率 (K3) | `--rate` | 1（人民币显示；7 = 美元） |
| 货值加价 | `--markup` | 30（货值 = 产品成本 + 此值） |
| 商家仓库存 | `--stock` | 200 |
| 包装尺寸 | `--package 15x5x10` | 15×5×10 cm |
| 物流属性 | `--logistics` | 普货（也可 带电/纯电/液体/特货其他） |
| 是否原箱 | `--origbox` | 是 |
| 目标国家 | `--countries` / `--all-countries` | 24国默认列表 |

有默认值的**不要逐个确认**，直接用默认值并在结果里报告一次。
`--sku` 的名称建议填规格名（如 `Model 1`），`apply` 会用它**按名字匹配页面行**，
比按顺序匹配安全（页面重排时不会把 Model 2 的价填到 Model 1 上）。

---

## 阶段 2：计算定价（一次 Excel 会话算完所有 SKU）

```bash
python $S/compute_pricing.py --file "知易-32国区域定价器1.12.xlsx" \
  --sku "Model 1,100,100" --sku "Model 2,120,150" \
  --stock 200 --package 15x5x10 --logistics 普货 --origbox 是 \
  --out .tmp-pricing/plan.json
```

输出是一张人读的汇总表（不是几百行 JSON）：

```
workbook : 知易-32国区域定价器1.12.xlsx  (rate=1.0, markup=30.0)
countries: 24  -> 俄罗斯、美国、加拿大、英国、以色列、巴西 …
global   : stock=200 package=15x5x10 logistics=普货 origbox=是

#  规格             成本   重量g    零售价    货值     kg  国家价
0  Model 1        100.0  100.0   278.92  169.46    0.1  24 ok
1  Model 2        120.0  150.0   331.42  195.71   0.15  24 ok
```

`.tmp-pricing/plan.json` 是给 `sku_table.py` 吃的完整 plan（含每行每国的价格）。
**你不需要读这个 JSON**——把它传给 `apply` 就行。想看细节加 `--print-json`。

### 自检（脚本已自动做，失败会 exit 1）

- 任何 `retail/declared/国家价` 为 `null` → **不要填页面**，先回查 Excel
- `unmapped countries` 非空 → 国家名拼写错或该版本定价器没有这一列
- `layout notes` 有内容 → 表头与内置映射不一致，脚本已**以表头为准**，但要人工看一眼

### Excel 交互为什么这么快（以及为什么不能用 openpyxl）

**不能用 openpyxl**：它没有公式引擎。写完 C3/E3/K3 后，`data_only=True` 返回
Excel 上次保存时的**过期缓存值**，`data_only=False` 返回**公式字符串本身**——两者都是错的。
`xlsx_eval` 在本环境不存在。Excel COM（本机 Office 16）是唯一能真正重算的路径。

**四项优化**（3 SKU × 24 国实测 1.7s，旧流程 ~15s）：

1. **一个 Excel 进程算完所有 SKU**。`DispatchEx` 启动 Excel 要 3-5s，旧流程每个 SKU 付一次。
2. **整块读**。`Range("C13:AG15").Value` 一次 COM 往返拿回整个 3×31 网格；
   旧流程每国 2 次往返（每 SKU 64+ 次），跨进程 COM 每次约 1ms，累计可观。
3. **`CalculateFullRebuild()` 只做一次**（重建依赖图），后续 SKU 用更便宜的 `CalculateFull()`。
4. **国家列从表头行推导**，而不是硬编码列号——定价器换版本时会**报告差异**而不是静默给错数字。

**安全性**：脚本在临时副本上重算，**从不写原文件**（已用 SHA256 前后对比验证）。

### 查看定价器结构（排查用）

```bash
python $S/compute_pricing.py --file "知易-32国区域定价器1.12.xlsx" --inspect
```
打印 C3/E3/K3 等参数当前值 + 推导出的完整国家→单元格映射。
详细列映射见 `references/country-mapping.md`。

---

## 阶段 3：勾选目标国家（在填价之前）

**必须先勾国家再 `apply`**：国家列不存在时没有输入框可填。
`apply` 会检查缺列并直接报错，不会静默漏填。

> **整个阶段只用 `country-popup.sh`，不要靠 snapshot 找 ref，不要自己写勾选循环。**
> 常规路径就两条命令：`select <国家...>` → `close`。

```bash
bash $S/country-popup.sh select 俄罗斯 美国 加拿大 英国 以色列 巴西 智利 澳大利亚 \
  乌克兰 白俄罗斯 日本 泰国 新加坡 韩国 印度尼西亚 马来西亚 菲律宾 越南 \
  沙特阿拉伯 阿联酋 土耳其 哥伦比亚 墨西哥 摩洛哥
bash $S/country-popup.sh close
```

`select` 会自动打开弹窗（不需要先跑 `open`）。每国状态：

| 标记 | 含义 |
|------|------|
| `[ ok ]` | 已勾选，且已确认表格出现该国零售价列 |
| `[skip]` | 本来就已勾选（**不会重复点**，重复点会取消勾选） |
| `[FAIL]` | 没找到该国，会列出可见选项帮你排查；**退出码非 0** |

**幂等**：同一批国家重复跑只会全部 `[skip]`。中途追加国家也安全。
**必须检查退出码 / `country columns` 数量**与目标国家数一致，再进入阶段 4。

看到 `retry n/4` 是**正常的**：刚刷新后微前端还没挂上 React 事件，点击会静默无效，
脚本会重试到成功。

### 为什么不能靠"找'请选择'"（三个实测的坑）

1. **"请选择"不唯一**。发布页上约 8 个（品牌、产地、自定义属性、物流模版、资质…），
   **外加每个 SKU 行一个**物流属性的 `button "请选择"`。区分：SKU 行内是 `button`，区域零售价是 `generic`。
2. **触发器文字会变**。选过国家后它显示已选国家名（实测变成 `俄罗斯美国日本`），
   所以"找'请选择'下拉框"在**编辑已有商品或二次进入时必然失败**。
3. **snapshot 的 ref 会重编号**。`@e39` 只在那一次 snapshot 内有效。

脚本用唯一稳定的**语义结构**定位：页面上有且仅有一个 `<label>` 文字是 `区域零售价`，
它所在的 `.ait-formily-item` 表单行内**恰好只有 1 个** `.ait-select-selector`。
（实测：该行内 1 个、外层 card 5 个、整个 form 17 个——所以必须按行取。）

### 只想查看当前状态

```bash
bash $S/country-popup.sh status
```
只读。**弹窗关着时它会从表格的国家列反推已选国家**，所以任何时候都能拿到真实进度。

### 关弹窗不能按 Escape ⚠️

实测按下后 `aria-expanded` 仍为 `true`，弹窗根本没关。也不能再点触发器
（面板盖在上面，Playwright 报 `covered by <div>`）。
`country-popup.sh close` 用的是页面空白处的**底层 mouse 点击**，是唯一可靠方式。

### 红线 3 重申：绝对不要清空国家弹窗的搜索框

搜索框同时是这个多选控件的输入区，里面放着**已选国家的 token**。
实测两种清空方式都会让**已选国家全部丢失**（触发器从 `加拿大` 退回 `请选择`，国家列消失）：
`press "Control+a"` + `Backspace`（Control+a 选中的是 token）、连续 `press Backspace`。
换国家只能用 `fill` **覆盖**（fill 自带清空+输入，是原子操作）。脚本已如此实现。

---

## 阶段 4：一次填完整张表

```bash
python $S/sku_table.py apply --plan .tmp-pricing/plan.json
```

它按顺序做完这些，全程不需要你介入：

1. 注入 `table.js`（幂等），记录页面 identity token
2. `rescan` 报告列 / 行 / 哪些行是折叠的
3. **自动展开折叠行**（点行内首格，走 `safe_click`）
4. **按规格名匹配** plan 行 → 页面行（名字匹配不上才退回按顺序；匹配到多行会报错而不是猜）
5. 检查 plan 里的国家列在页面上都存在（缺就报错，让你回阶段 3）
6. **一次 `eval` 写入全部文本单元格**
7. **回读全部单元格并与 plan 逐项 diff**
8. **逐行设置是否原箱 / 物流属性**并回读确认（见阶段 5；`--skip-selects` 可跳过）

正常输出末尾（10 SKU × 24 国，虚拟滚动分两批）：
```
== 虚拟滚动表：分批写入 10 行 x 31 单元格 ==
  pass 1: 7 行 wrote=217 missing=0  ['1602A blue', ...]
  pass 2: 3 行 wrote=93 missing=0  ['2004A yellow green IIC', ...]
  总计写入 310 个单元格

== 回读校验：310/310 一致 ==
  全部一致（10 行全部读到并核对）。

  ⚠️  数据只在页面里，尚未保存。
```
（表不虚拟时是 `== 一次写入 N 个单元格 ==`，单批完成。）

**`apply` 是幂等的**：校验失败时修好 plan 直接重跑，会覆盖同样的单元格。
先看会写什么：加 `--dry-run`。

### 为什么不用 `@eN` ref，也不用 `agent-browser fill`

- `@eN` 每次 snapshot 重新编号，页面一变就失效——这是旧流程反复失败的根因。
- React/formily 的输入框**忽略 `el.value = x`**：框架维护自己的 state，赋值传不进去。
  `table.js` 走 `HTMLInputElement.prototype` 的原生 setter + 冒泡 `input` 事件，
  这才是 React 合成事件系统真正监听的东西。
- 一次 `eval` 写几百格 vs 每格一次进程启动，差两个数量级。

### 列定位：用「单元格序号 ↔ 表头序号」，不要用几何 x 区间

**SKU 表是好几个独立的表格容器**（实测：都从 `left=40` 开始，各自独立横向+纵向滚动）：

| 容器 | 列 | 内容 |
|---|---|---|
| 表 0 | 10 | 颜色/零售价/货值/运费/库存/是否原箱/重量/包装尺寸/物流属性/SKU编码 |
| 表 1 | 25 | 颜色 + 24 国零售价 |
| 表 2 | 2 | 服务条款（无关，必须排除） |

`table.js` 先识别每个容器、按它**自己的表头**分类，只保留 SKU 相关的容器
（服务条款表因为没有可识别表头而自然排除），然后**在容器内部**解析行列。

**列归属的首选策略是序号**：实测每个容器的每行单元格数与表头数**完全相等且同序**
（10/10、25/25）。序号映射精确，而且**免疫横向滚动**。

**为什么不能用几何 x 区间**（这条踩了两次）：
`agent-browser click` 会自动横向滚动去露出目标，点完右侧列后表体位移、**表头不动**
（实测 `cellX=-307` vs `hdrX=161`），数据列滑到左侧 sticky「颜色」列底下，
控件就被归给"当前恰好重叠"的表头。症状：`CONFLICT:['retailx2']`、幻影 `shipping` 列、
24 国掉到 20 国。几何策略只保留为「单元格数与表头数不一致」时的兜底。

> ⚠️ **同一个原因也会让截图骗你**：表体横滚后，截图上会看起来"数据整体错位一列"
> （零售价列空着、库存值出现在货值列下）。**这是纯视觉现象，DOM 里是对的。**
> 看到疑似错位，先查 DOM 单元格与表头的序号对应，别急着改代码或重填。

### 虚拟滚动：必须分批填，且跨容器按 SKU 名配对

`ait-table-tbody-virtual-holder`（各自 `max-height:500px`）**只渲染约 7 行**。
窗口外的行**没有 input**，一次 `set` 覆盖不到 —— 10 个 SKU 只填 7 个然后报成功。

- **判断是否虚拟**：比较页脚「总sku数量：N」与 DOM 行数。
  **不要用 `scrollHeight > clientHeight`** —— 那个高度上限是页面自己的 inline `max-height`，
  任何动过该样式的操作都会让虚拟列表看起来"不虚拟"，于是只填一屏。
- **撑高 holder 让全部行渲染无效**：rc-virtual-list 的窗口来自 React state，不看 DOM 尺寸。
- **两个容器纵向各自滚动、会走偏**：行高不同（~72px vs ~96px），同一个 `scrollTop`
  落在不同 SKU。所以**跨容器配对必须按 SKU 名，绝不能按行序号** ——
  按序号会把 A 的国家价填到 B 上，而每一次写入都报成功。
- `apply` 因此是「填当前窗口能配对的行 → 滚到下一个未填 SKU → rescan → 再填」，
  循环由"还有哪些 plan 行没填"驱动，不是由滚动位置驱动。
- `realign()` 把两个容器拉回同一锚点行；重试必须由**驱动侧带等待**做
  （每次滚动后 rc-virtual-list 异步重渲染，页面内同步循环看不到新行）。

正常输出：
```
== 虚拟滚动表：分批写入 10 行 x 31 单元格 ==
  pass 1: 7 行 wrote=217 missing=0  ['1602A blue', ...]
  pass 2: 3 行 wrote=93 missing=0  ['2004A yellow green IIC', ...]
  总计写入 310 个单元格
== 回读校验：310/310 一致 ==
  全部一致（10 行全部读到并核对）。
```

**校验也必须分批**，并且**按 SKU 名取回读值**。曾经的 bug：`match_rows` 与 `read()`
之间夹了一次 `rescan()`，行序号已经变了，于是把正确数据报成 **64 处不一致**。
`rows` 与 `read` 必须来自同一次快照。

### 行文本的 SKU 名前缀会随填写变化

未填：`1602A blue-是否原箱**请选择0 / 50`；填后：`1602A blue-否**普货0 / 50`。
所以切名字要在「`-` 后紧跟非 ASCII」或 `**` 处切，**不能按字面 `-是否原箱` 切** ——
否则一旦该字段有值，名字就对不上、该行掉出配对、后面全体错位，
表现为一大堆**假的**价格不一致。

两表 SKU 名对不齐时区分两种情况：**滚动走偏**（可 realign 后继续）
vs **解析不一致**（`nameSkew`，直接 abort，因为它会静默错位）。

### 其他实测坑

- **虚拟滚动的哨兵行和汇总行**：会渲染「—— 到底了 ——」和「总sku数量：N」。
  两者都不是 SKU 行，当成折叠行会让脚本去点它们（红线 4）。已按文本排除。
- **物流属性格里没有 button/input**：它是个 `div`，文字「请选择」。
  只用表单控件选择器会让这一列从 `fields` 里消失，`selects` 随后报 `no-control`。
- Shadow DOM（微前端，`querySelectorAll` 穿不透）、sticky 表头重复渲染（同 key 去重）。
- **水平滚动出视口的国家列**：判定用"是否占位"而非"是否在视口内"。

## 阶段 5：下拉与弹窗字段（`apply` 已自动包含）

「是否原箱」是 combobox，「物流属性」是弹窗，两者都不是文本框，**没法**塞进阶段 4 的
单次批量写入。所以这一步是**逐行**做的 —— 但循环在脚本里，`apply` 会自动跑完所有行，
**你不需要为 N 行发 2N 条命令，也不要把它推给用户**。10 行实测约 6 分钟。

想单独重跑（例如某行失败后修正）：

```bash
python $S/sku_table.py selects --plan .tmp-pricing/plan.json          # 所有行
python $S/sku_table.py selects --plan .tmp-pricing/plan.json --row 1  # 只第 1 行
python $S/sku_table.py selects --row 1 --origbox 是 --value 普货       # 不用 plan
python $S/sku_table.py selects --plan p.json --only-logistics         # 只做物流
```

正常输出（每行都有回读确认）：
```
  1602A blue              是否原箱=是  ok   点 @e18；现在显示 '是是'
  1602A blue              物流属性=普货  ok   现在显示 '普货'
```
（显示 `'是是'` 是页面把值渲染了两遍，不是异常。）

### 🔑 用 agent-browser 的原生能力，不要自己写 JS

这一步的每个失败最后都归结为"我用注入 JS 重造了 agent-browser 已有的能力"。
**遇到点不中 / 被遮挡 / 浮层里找不到选项，先查原生命令**：

| 需求 | 用这个 | 不要自己写 |
|---|---|---|
| 元素被吸底条/吸顶条盖住 | `agent-browser scrollintoview <sel>` | JS `scrollIntoView` + `elementFromPoint` 探遮挡 |
| 看浮层/弹窗真实结构 | `agent-browser snapshot -i -c`（**自动含 portal 到 body 的浮层**，并标注谁可点） | JS 遍历 `[class*=dropdown]` 猜 |
| 点浮层里的项 | `agent-browser click @eN`（ref 来自 snapshot） | 自己打 `data-*` tag |
| 读某个 ref 的文字 | `agent-browser get text @eN` | `document.querySelector('@eN')`（解析不了） |

原生命令还有个关键优势：**它会在点击前判断目标是否被遮挡并拒绝点错对象**，
并告诉你遮挡者是谁。自己写 JS 只会看到"点了但没生效"。

实现细节（都是实测踩出来的）：

- **下拉要点 `generic ... clickable [onclick]`，不要点 `option`。** snapshot 里两者都有：
  ```
  - listbox [ref=e9]
    - option "否" [selected, ref=e15]
    - option "是" [ref=e16]
  - generic "否" [ref=e17] clickable [cursor:pointer, onclick]
  - generic "是" [ref=e18] clickable [cursor:pointer, onclick]
  ```
  点 `option` **永远**失败（`covered by div.rc-virtual-list-holder-inner`）——
  它是零尺寸语义节点，点击点落在列表容器上。点 `generic` 一次就成。
- **找选项 ref 要锚定在 `listbox` 行之后**：SKU 行自己也有 `generic "是"`（当前值），
  点它只是把下拉重新打开。
- **snapshot 打印的是 `[ref=e18]`**，`@e18` 只是回传时的写法。
  正则要匹配 `\[ref=(e\d+)\]` —— 匹配 `@` 会永远找不到（踩过）。
- **不要用「数 ArrowDown + Enter」**：下拉会**预高亮已选项**，次数天然差一，
  要「是」却静默选中「否」。旧版就是这么错的，而且看起来像成功。
- **物流属性**：弹窗里选项是 `LabelText "普货" clickable`，确认是 `button "确 定"`。
  确定按钮仍走 `safe_click`，所以弹窗里若有「提交」也不可能误点（红线 1）。
- **每行都回读单元格确认**，显示仍是「请选择」/「是否原箱」就算失败。
- **每行动作前按 SKU 名重新定位行号**：上一行的下拉/弹窗会让表重渲染，
  之前拿到的行序号可能已指向别的 SKU。
- **失败不中断**：报告该行原因（含弹窗里的可见选项）后继续下一行，最后汇总并 exit 1。
- **失败时会关掉自己打开的浮层**（先找「取消/关闭/×」，没有就在页面空白处底层 mouse 点击；
  Escape 关不掉这些浮层）。不关的话它会叠在下一行的弹窗上，
  让后面每行都因为**假原因**失败 —— 实测未修前"可见选项"列表会一行比一行长。
- **幂等，且值得多跑一次**：实测第一遍 15/20，第二遍 19/20，第三遍 20/20。
  剩余失败多是回读时机（点击生效了但读太早），重跑即收敛。

> 如果某行反复失败、或页面结构与预期不符（红线 4：不要即兴发挥），
> 就把该行留给用户手动点，并明确告诉用户是哪几行的哪个字段。
> 下拉是纯 UI 交互，没有数据丢失风险。

---

## 阶段 6：校验 → 保存 → 交还用户

```bash
python $S/sku_table.py verify --plan .tmp-pricing/plan.json   # 只读回读 diff
python $S/sku_table.py save --yes                             # 唯一的写操作
```

`verify` 不写任何东西，可随时反复跑。
保存后**明确告诉用户**：

> 已填完 N 个 SKU × 24 国零售价，回读校验全部一致，并已点击「保存」。
> **提交/发布请你自己确认后操作** —— 按红线 1，我不会点提交。

然后**停下**。不要主动点提交，不要主动刷新去"确认保存成功"（刷新前请用户自己看页面提示）。

---

## 故障排除

### `sku_table.py scan` 说 `no-columns`

不在正确的页面/tab。检查：是否在商品发布页的 **SKU价格与库存** tab、规格是否已生成 SKU 行、
agent-browser 是否真的附着（`check-browser.sh --attached --session csp`）。

### `apply` 报「页面已被替换（刷新/跳转）」

红线 2 已经被触发了（有人刷新/跳转了页面）。**未保存的数据已经丢失**。
不要试图绕过。让用户确认页面当前状态，然后从阶段 0e 重新开始
（重新生成规格 → 重新勾国家 → 重新 apply）。

### 回读校验有不一致

页面还没保存，可以安全修正。常见原因：
- 该单元格被页面自己格式化了（如四舍五入到分）→ 脚本容差 0.011，超出说明真的不同
- 折叠行没展开完 → 重跑 `apply`（会先展开）
- 行匹配错位 → 检查 `--sku` 名称是否与页面规格名一致，用 `scan` 看 label

### 缺国家列

先跑阶段 3 的 `country-popup.sh select`，再回来 `apply`。
`scan` 只报告 1 个 grid 也是这个原因。

### `scan` 的 `fields` 里缺 `logistics`

物流属性格在真实页面上是个**没有 button 的 div**。若这一列消失，说明页面结构又变了
（`table.js` 已针对 div 触发器做了兼容）。**停下来问用户**，不要自己改选择器乱试（红线 4）。

### `sales_attrs.py build` 说「已经有 N 个填好的行」

脚本只做新建，不改已有行 —— 改行会重建 SKU 表、作废已填价格（红线 3）。
把已有的行名报给用户，让用户决定：是沿用现有行（那就跳过阶段 0.5，
直接用现有名称做 `--sku`），还是要用户自己清空后重来。

### `sales_attrs.py` 说名称含非英文字符

按约定这是硬停止。**不要自己translate、音译或删掉中文字符** —— 让用户给英文名。
原因见阶段 0.5：名称是匹配 SKU 行的唯一依据，坏掉会把价格填到错误的 SKU 上。

### 建行时「点了颜色但该行主色系仍为空」

微前端还没挂上事件（刚加载/刚滚动时常见）。脚本已轮询重试。
若反复失败，先跑 `probe` 看下拉能不能正常打开、选项列表是否正常。

### 浏览器连接问题（Windows）

```bash
curl -s http://127.0.0.1:9222/json/version   # 有 JSON 输出即正常
```
无输出说明 Chrome 没带调试端口启动。**端口一直不监听**，两个原因：

1. **profile 已被另一个 Chrome 占用**（最常见，尤其用过 `--login` 模式后）。
   Chrome 对同一 `--user-data-dir` 只允许一个实例，第二次启动会把参数交给旧进程，端口永不监听。
   脚本会检测并给出要关掉的 PID。手工确认：
   ```bash
   powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { \$_.CommandLine -match 'agent-browser-csp-profile' } | Select-Object ProcessId | Format-Table"
   ```
2. **Chrome 拒绝在默认 user-data-dir 上开调试端口**（136+ 起，Chrome 150 实测依然）。
   确认启动命令里有独立的 `--user-data-dir`（脚本已处理）。

### 浏览器仍被判定为"不安全"/自动化

```bash
bash $S/check-browser.sh --attached --session csp
```
- **`navigator.webdriver` FAIL** → 附着失败，正在操作自启浏览器。检查是否漏了 `--cdp 9222`。
- **全 PASS 但仍被拦** → 不是指纹问题，而是：(1) 登录发生在附着之后（回步骤 0b，最常见）；
  (2) 专用 profile 太"新"，零历史零 cookie 在风控看来是全新设备 → 用 `seed-profile-from-default.sh`。
- **Google 账号登录被拒** → 用 `--login` 模式（阶段 0 末尾）。

> **stealth 脚本是最后手段，默认不要用。** `references/stealth.js` 在正常 CDP 附着流程下
> **无事可做**（实测 `webdriver:false`、真正的 `PluginArray`、原生 `chrome.loadTimes`）。
> 此时注入只会**增加**可检测的伪造痕迹。仅当自检报出你无法在启动层修掉的 FAIL 时才用。

### 清理残留的自动化浏览器进程

历史失败会遗留大量临时 profile 的 Chrome 进程，拖慢机器。
**⚠️ `agent-browser close --all` 会杀掉调试浏览器（红线 3）——只在没有未保存数据时执行。**

```bash
# 先看数量
powershell -NoProfile -Command "@(Get-CimInstance Win32_Process -Filter \"Name='chrome.exe'\" | Where-Object { \$_.CommandLine -match 'agent-browser-chrome|agent-browser-profile' }).Count"
```

---

## 命令速查

| 目的 | 命令 |
|---|---|
| 启动+登录 | `bash $S/launch-chrome-debug.sh --url https://csp.aliexpress.com/` |
| 确认登录（零 footprint） | `bash $S/check-browser.sh --expect csp.aliexpress.com` |
| 附着 | `agent-browser --session csp --cdp 9222 open https://csp.aliexpress.com/` |
| 指纹自检 | `bash $S/check-browser.sh --attached --session csp` |
| **建 SKU 行（最先做）** | `python $S/sales_attrs.py build --sku "ModelA,100,100" ...` |
| 看销售属性现状 | `python $S/sales_attrs.py state` |
| 探查颜色选项（零改动） | `python $S/sales_attrs.py probe` |
| 算价格 | `python $S/compute_pricing.py --file <xlsx> --sku "名,成本,重量" --out plan.json` |
| 看定价器结构 | `python $S/compute_pricing.py --file <xlsx> --inspect` |
| 勾国家 | `bash $S/country-popup.sh select <国家...>` / `close` / `status` |
| 看页面表格 | `python $S/sku_table.py scan` |
| 填全表+校验+下拉 | `python $S/sku_table.py apply --plan plan.json` |
| 只校验（只读） | `python $S/sku_table.py verify --plan plan.json` |
| 只重跑下拉字段 | `python $S/sku_table.py selects --plan plan.json [--row N] [--only-logistics]` |
| 保存（唯一写操作） | `python $S/sku_table.py save --yes` |
| 页面状态/危险按钮 | `python $S/sku_table.py guard` |

`$S = .claude/skills/aliexpress-pricing-upload/scripts`
