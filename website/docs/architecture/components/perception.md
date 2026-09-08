---
title: "Perception：页面事实与语义目标"
sidebar_position: 2
sources:
  - src/harness/perception/perception.ts
  - src/harness/perception/semanticTarget.ts
  - src/harness/perception/columnLabels.ts
  - samples/perception/refResolution.samples.ts
---

# Perception：页面事实与语义目标

**职责：**从浏览器返回值中建立人和模型可以使用的页面事实，为定位、确认与读回提供基础。

页面上出现一个输入框，只能说明存在可交互元素。执行写入还需要知道：它属于哪个对象、是哪一列或哪个字段、当前值是什么。

## 临时定位与稳定身份

DOM ref 是某次页面观察里的定位线索，不是永久业务身份。页面更新、排序或重新渲染后，旧 ref 可能失效或指向错误对象。

语义目标结合标签、上下文与表格列信息来解释目标；遇到重名或不唯一时应补充观察，而不是把第一个匹配项当成正确答案。

## 读回与验证

写后读到新值，证明的是某个外部可观察事实；它不一定证明远端系统已持久保存。验证必须与操作语义一致：输入框变化与点击保存后的业务结果不是同一个检查。

当观察不足时，正确的输出是补充事实或说明无法定位，不是让模型用更长的推理填补缺失页面信息。

## 维护入口

语义目标解析、表格列标签和 ref 消歧分别在链接中的模块。调整页面结构裁剪与定位策略时，检查多行同名元素、重复字段和缺失标签的真实页面。

## 源码入口

- [src/harness/perception/perception.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/perception/perception.ts)
- [src/harness/perception/semanticTarget.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/perception/semanticTarget.ts)
- [src/harness/perception/columnLabels.ts](https://github.com/smallcjy/sellgent/blob/main/src/harness/perception/columnLabels.ts)
- [samples/perception/refResolution.samples.ts](https://github.com/smallcjy/sellgent/blob/main/samples/perception/refResolution.samples.ts)
