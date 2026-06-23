# CLAUDE.md

## 项目

电商运营 Agent —— 将电商店铺日常运营（商品管理、订单处理）托管给 Agent，面向 B 端跨境电商卖家。

当前 **Phase 1**：速卖通（AliExpress），执行层借道第三方 ERP（万里牛开放平台），规避 ISV 资质门槛。

## 约定

- **NEVER** use `write_file` on files larger than 200 lines or 10KB. Writing large files causes output token truncation errors.
- **ALWAYS** use `edit_file` (search_and_replace) for existing files to make targeted, small-scale modifications.
- If a file is too large to update via `edit_file`, you must ask the user for permission to split/refactor the file into smaller modules before proceeding.

- 产品中所有面向用户的 UI 文本（CLI 输出、提示、确认预览、错误/进度信息、loading 等）一律使用英文。这与上一条不冲突：上一条管文档与对话语言，本条管产品运行时呈现给用户的文本。
- 文档中的相对日期写成绝对日期。