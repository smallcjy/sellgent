/**
 * 工作流模板类型定义（v0.3.x，核心设计原则 §3「工作流模板是核心价值」）。
 *
 * 与具体 SOP 数据（templates.ts）物理分离解耦：本文件只定义「模板长什么样」的结构类型，
 * templates.ts 只放「具体有哪些模板」的数据。新增第 3 个模板只需往 templates.ts 加一条数据，
 * 本文件不用改——这是解耦断言（对应验收 V-01）的类型基础。
 *
 * 模板本身不含任何可执行代码，只是「给 LLM 看的结构化 SOP 指南」：LLM 读了模板描述后，
 * 仍按既有工具协议逐个发 find_products / update_price / update_stock 等既有工具调用，
 * 每个写调用仍过既有确认门（gate.ts）。模板不新造任何判定或执行路径。
 */

/** 触发模板所需的一个输入参数描述（供 LLM 从用户指令提取；不做智能默认 / 自动推导）。 */
export interface ParamSpec {
  name: string; // 参数名（如 "targetStock" / "competitorPrice"）
  description: string; // 给 LLM 看的取值说明（缺参数时 LLM 应问用户澄清，沿用「不猜参数」惯例）
}

/** 一个 SOP 步骤（指南性文本，非可执行状态机跳转表）。 */
export interface StepSpec {
  purpose: string; // 这步的目的（如「按条件筛出候选商品」）
  tool: string; // 建议调用哪个既有工具（如 "find_products" / "update_stock"）
}

/** 一个工作流模板 = 结构化 SOP 描述，不含任何可执行代码，只含「给 LLM 看的指南 + 结构化元信息」。 */
export interface WorkflowTemplate {
  id: string; // 模板标识（如 "restock_for_promotion"）
  name: string; // 展示名
  triggerParams: ParamSpec[]; // 触发所需输入参数描述
  steps: StepSpec[]; // 步骤序列（每步引用一个既有工具 + 角色说明）
  constraints: string[]; // 步骤间约束（如「先筛选出候选，再逐个改，不允许跳过筛选」）
  redFlags: string[]; // 红线提示文本——仅说明文字，实际拦截仍是既有 gate 硬门，模板不新造判定
}
