---
title: "验证与评估"
sidebar_position: 7
sources:
  - AGENTS.md
  - package.json
  - samples/channel/verbs.samples.ts
  - samples/gate/refFreshness.samples.ts
  - samples/session/observationKey.samples.ts
---

# 验证与评估

评估要回答“任务是否更可靠”，不只是“函数是否按预期返回”。

## 当前可用的验证

```bash
npm start
npm run typecheck
npm run samples
```

先运行受影响的真实任务，记录修改前行为；修改后运行同一检查，比较结果。样本覆盖分类、ref 新鲜度、目标消歧等局部边界，但不能替代真实浏览器。

仓库仍有旧单元测试脚本；它不是当前发布门禁。AGENTS 中描述的 trace replay 与任务集 runner 尚未建成，文档不把它们写成现成能力。

## 一个有用的观察记录

至少记录任务目标、初始页面与权限、预期外部事实、实际结果以及失败归因。四类产品归因是感知、定位、执行与意图；不要只记录一个不透明的“失败”。

记录需要人工脱敏。页面数据、账户信息和批准内容不能直接作为公共 fixture 或文档截图发布。

## 不要夸大证据

类型检查通过不证明浏览器操作安全；页面能打开不证明 Agent 完成任务；单次成功不证明普遍可靠。

文档站有自己的验收：构建成功、链接有效、浏览器中核心路径可访问。它与产品运行时的任务成功率是两套不同检查。

## 源码入口

- [AGENTS.md](https://github.com/smallcjy/sellgent/blob/main/AGENTS.md)
- [package.json](https://github.com/smallcjy/sellgent/blob/main/package.json)
- [samples/channel/verbs.samples.ts](https://github.com/smallcjy/sellgent/blob/main/samples/channel/verbs.samples.ts)
- [samples/gate/refFreshness.samples.ts](https://github.com/smallcjy/sellgent/blob/main/samples/gate/refFreshness.samples.ts)
- [samples/session/observationKey.samples.ts](https://github.com/smallcjy/sellgent/blob/main/samples/session/observationKey.samples.ts)
