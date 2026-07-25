/**
 * 浏览器操作契约 —— 替代原来的 ProductStore/OrderStore。
 *
 * 这是通用的网页操作抽象，不包含任何电商特定概念。
 * 所有网页操作工具通过此接口与浏览器交互。
 */
export interface BrowserDriver {
  /** 导航到指定 URL */
  navigate(url: string): Promise<void>;

  /** 获取当前页面快照（accessibility tree） */
  snapshot(): Promise<PageSnapshot>;

  /** 查找元素（通过语义描述，如"价格输入框"） */
  find(description: string): Promise<ElementRef | null>;

  /** 点击元素 */
  click(target: ElementRef): Promise<void>;

  /** 填写表单字段 */
  fill(target: ElementRef, value: string): Promise<void>;

  /** 执行 JavaScript（用于复杂逻辑，如等待加载、条件判断） */
  eval(code: string): Promise<any>;

  /** 提取数据（从当前页面，根据提取 schema） */
  extract(schema: ExtractionSchema): Promise<Record<string, any>>;

  /** 关闭浏览器会话 */
  close(): Promise<void>;
}

/** 页面快照（来自 agent-browser snapshot） */
export interface PageSnapshot {
  /** 当前页面 URL */
  url: string;

  /** 页面标题 */
  title?: string;

  /** 元素引用映射表（ref id -> 节点信息） */
  refs: Record<string, SnapshotNode>;

  /** 当前页面的 origin（protocol + host） */
  origin?: string;
}

/** accessibility tree 中的单个节点 */
export interface SnapshotNode {
  /** ARIA role（如 "button", "textbox", "link"） */
  role: string;

  /** 可访问名称（按钮文本、输入框标签、链接文本） */
  name?: string;

  /** 当前值（输入框内容、选择框选项） */
  value?: string;

  /** 边界框 [x, y, width, height]（CSS 像素，仅在 --boxes 标志下） */
  box?: [number, number, number, number];
}

/** 元素引用（用于后续操作，如 click/fill） */
export interface ElementRef {
  /** agent-browser 返回的 ref（用于后续操作） */
  ref: string;

  /** ARIA role */
  role: string;

  /** 可访问名称 */
  name?: string;

  /** 当前值（如果是输入框） */
  value?: string;
}

/** 数据提取 schema（定义从页面提取哪些字段） */
export interface ExtractionSchema {
  fields: Array<{
    /** 字段名 */
    name: string;

    /** 元素选择器（CSS selector 或 XPath） */
    selector: string;

    /** 字段类型 */
    type: 'text' | 'number' | 'boolean' | 'array';

    /** 是否必需（缺失时返回 null） */
    required?: boolean;
  }>;
}

/**
 * 浏览器操作结果（通用三态）。
 *
 * 用于表示操作执行结果，区分"成功"/"失败"/"未知"。
 */
export interface BrowserOperationResult<T = any> {
  /** 状态：executed（成功）、failed（明确失败）、unknown（超时/网络断，无法确认） */
  status: 'executed' | 'failed' | 'unknown';

  /** 成功时返回的数据 */
  data?: T;

  /** 失败时的错误信息 */
  error?: string;
}
