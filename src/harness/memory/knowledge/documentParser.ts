import { load as loadYaml } from 'js-yaml';

/**
 * 由模板通过 [[name]] 引用的领域知识文档。知识跨账号共享，具体适用关系由引用它的模板
 * 决定。source 是必需来源声明；lastChanged 使用文件 mtime，而非容易忘记更新的手写日期。
 */
export interface KnowledgeDoc {
  /** 与 [[name]] 引用及文件名一致的文档名。 */
  name: string;
  /** 知识来源，必须由人明确提供。 */
  source: string;
  /** YYYY-MM-DD 格式的文件 mtime，不来自 frontmatter。 */
  lastChanged: string;
  /** 移除 frontmatter 后的文档正文。 */
  body: string;
}

export interface KnowledgeParseResult {
  doc?: KnowledgeDoc;
  error?: string;
}

/** 解析最小 frontmatter 契约，并为 ingestion 保留诊断。 */
export function parseKnowledgeDocumentResult(name: string, content: string, lastChanged: string): KnowledgeParseResult {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) return { error: 'Knowledge frontmatter must start and end with ---.' };

  let frontmatter: unknown;
  try {
    frontmatter = loadYaml(match[1]);
  } catch (error) {
    return { error: `Knowledge frontmatter YAML could not be parsed: ${errorMessage(error)}` };
  }
  if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
    return { error: 'Knowledge frontmatter must be a YAML object containing source.' };
  }
  const source = (frontmatter as Record<string, unknown>).source;
  if (typeof source !== 'string' || !source.trim()) {
    return { error: 'Knowledge frontmatter must contain a non-empty source.' };
  }
  const body = content.slice(match[0].length).trim();
  if (!body) return { error: 'Knowledge document body must not be empty.' };
  return { doc: { name, source: source.trim(), lastChanged, body } };
}

/** 普通读取只关心文档是否可用；同步路径另行保留失败原因。 */
export function parseKnowledgeDocument(name: string, content: string, lastChanged: string): KnowledgeDoc | undefined {
  return parseKnowledgeDocumentResult(name, content, lastChanged).doc;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown error.';
}
