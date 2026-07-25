/**
 * AgentBrowserDriver - BrowserDriver 的第一个实现
 *
 * 通过 agent-browser CLI 实现通用网页操作。
 * 封装 this.execute() 调用，提供 BrowserDriver 接口。
 */

import type {
  BrowserDriver,
  PageSnapshot,
  ElementRef,
  ExtractionSchema,
} from './browserDriver.js';
import { browserExec } from './browserExec.js';
import type { BrowserSnapshot } from './browser.js';

export interface AgentBrowserDriverOptions {
  /** 会话名称（用于浏览器会话复用） */
  sessionName: string;

  /** 命令超时（毫秒，默认 30000） */
  timeout?: number;

  /** 是否无头模式（默认 false） */
  headless?: boolean;

  /** 浏览器引擎（默认 'chrome'） */
  engine?: 'chrome' | 'firefox' | 'webkit';
}

/**
 * AgentBrowserDriver 实现。
 *
 * 设计选择：
 * - 简单的关键词匹配用于元素查找（v0.7.0 M1 简化版）
 * - 动态 JavaScript 代码生成用于数据提取
 * - 所有操作通过 this.execute() 与 agent-browser CLI 交互
 */
export class AgentBrowserDriver implements BrowserDriver {
  private options: Required<Omit<AgentBrowserDriverOptions, 'sessionName'>> & {
    sessionName: string;
  };

  constructor(
    options: AgentBrowserDriverOptions,
    private readonly execute: typeof browserExec = browserExec,
  ) {
    this.options = {
      sessionName: options.sessionName,
      timeout: options.timeout ?? 30000,
      headless: options.headless ?? false,
      engine: options.engine ?? 'chrome',
    };
  }

  async navigate(url: string): Promise<void> {
    const result = await this.execute('open', [url], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to navigate to ${url}: ${result.error || 'unknown error'}`);
    }
  }

  async snapshot(): Promise<PageSnapshot> {
    const result = await this.execute('snapshot', [], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to get page snapshot: ${result.error || 'unknown error'}`);
    }

    const browserSnapshot = result.data as BrowserSnapshot;

    return {
      url: browserSnapshot.origin || 'about:blank',
      title: undefined,
      refs: browserSnapshot.refs,
      origin: browserSnapshot.origin,
    };
  }

  async find(description: string): Promise<ElementRef | null> {
    const pageSnapshot = await this.snapshot();

    // 简单的关键词匹配（v0.7.0 M1 简化版）
    // 未来版本将使用 LLM 进行更智能的匹配
    const keywords = description.toLowerCase().split(/\s+/);

    for (const [ref, node] of Object.entries(pageSnapshot.refs)) {
      const role = node.role.toLowerCase();
      const name = (node.name || '').toLowerCase();
      const combined = `${role} ${name}`;

      // 检查是否所有关键词都匹配
      const matches = keywords.every((kw) => combined.includes(kw));

      if (matches) {
        return {
          ref,
          role: node.role,
          name: node.name,
          value: node.value,
        };
      }
    }

    return null;
  }

  async click(target: ElementRef): Promise<void> {
    const result = await this.execute('click', [target.ref], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to click element ${target.ref}: ${result.error || 'unknown error'}`);
    }
  }

  async fill(target: ElementRef, value: string): Promise<void> {
    const result = await this.execute('fill', [target.ref, value], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to fill element ${target.ref}: ${result.error || 'unknown error'}`);
    }
  }

  async eval(code: string): Promise<any> {
    const result = await this.execute('eval', [code], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to evaluate JavaScript: ${result.error || 'unknown error'}`);
    }

    return result.data;
  }

  async extract(schema: ExtractionSchema): Promise<Record<string, any>> {
    // 动态构建 JavaScript 代码来提取数据
    const extractCode = this.buildExtractionCode(schema);

    const result = await this.execute('eval', [extractCode], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to extract data: ${result.error || 'unknown error'}`);
    }

    return result.data as Record<string, any>;
  }

  async close(): Promise<void> {
    const result = await this.execute('close', [], this.getExecOptions());

    if (!result.success) {
      throw new Error(`Failed to close browser: ${result.error || 'unknown error'}`);
    }
  }

  /**
   * 构建数据提取 JavaScript 代码。
   *
   * 为每个字段生成适当的提取逻辑：
   * - text: textContent
   * - number: parseFloat(textContent)
   * - boolean: 检查元素是否存在
   * - array: querySelectorAll 并映射 textContent
   */
  private buildExtractionCode(schema: ExtractionSchema): string {
    const fieldExtractions: string[] = [];

    for (const field of schema.fields) {
      const { name, selector, type } = field;

      let extraction: string;

      switch (type) {
        case 'text':
          extraction = `document.querySelector('${selector}')?.textContent?.trim() || null`;
          break;

        case 'number': {
          const textExtraction = `document.querySelector('${selector}')?.textContent?.trim()`;
          extraction = `(() => {
            const text = ${textExtraction};
            return text ? parseFloat(text) : null;
          })()`;
          break;
        }

        case 'boolean':
          extraction = `!!document.querySelector('${selector}')`;
          break;

        case 'array':
          extraction = `Array.from(document.querySelectorAll('${selector}')).map(el => el.textContent?.trim() || '')`;
          break;

        default:
          throw new Error(`Unsupported field type: ${type}`);
      }

      fieldExtractions.push(`  ${JSON.stringify(name)}: ${extraction}`);
    }

    return `return {
${fieldExtractions.join(',\n')}
};`;
  }

  /**
   * 获取 browserExec 的执行选项。
   */
  private getExecOptions() {
    return {
      sessionName: this.options.sessionName,
      timeout: this.options.timeout,
      headless: this.options.headless,
      engine: this.options.engine,
    };
  }
}

