import type { MemoryPort } from '../memory/port.js';
import {
  renderEvidencePack,
  type EvidencePack,
} from '../memory/retrieval/evidencePack.js';
import { RETRIEVE_EVIDENCE_TOOL_NAME } from './tools.js';

interface KnowledgeExecutionUI {
  onProgress(purpose: string, command: readonly string[]): void;
  onProgressDone?(ok: boolean): void;
}

interface ControllerTiming {
  turnRunId: string;
  retrievalRunId?: string;
  stage: 'controller';
  round: number;
  durationMs: number;
  status: string;
}

interface KnowledgeExecutionDeps {
  memory: MemoryPort | undefined;
  ui: KnowledgeExecutionUI;
  recordTiming(event: ControllerTiming): void;
}

export interface KnowledgeToolResult {
  content: string;
  knowledgeNames: string[];
  pack?: EvidencePack;
}

/**
 * 将 Memory 能力适配为 Kernel 工具结果。检索暂时不可用时返回可供模型处理的失败内容，
 * 不让可选知识层的故障直接终止 Agent 主循环。
 */
export class KnowledgeToolExecutor {
  constructor(private readonly deps: KnowledgeExecutionDeps) {}

  /** 显式加载一份知识文档；失败只形成工具结果，不改变主循环或已归因知识集合。 */
  async load(name: string): Promise<KnowledgeToolResult> {
    if (!this.deps.memory?.loadKnowledge) {
      return { content: 'No knowledge documents are available.', knowledgeNames: [] };
    }

    this.deps.ui.onProgress(`Read the ${name} document`, ['knowledge', name]);
    const loaded = await this.deps.memory.loadKnowledge(name);
    this.deps.ui.onProgressDone?.(loaded.ok);

    if (!loaded.ok) {
      return { content: loaded.reason, knowledgeNames: [] };
    }
    return { content: loaded.text, knowledgeNames: [name] };
  }

  /**
   * 执行有界 evidence controller 并记录整体时延。可选检索层异常被转换为暂时不可用结果，
   * 只有成功返回的 EvidencePack 才能进入后续注入与使用归因。
   */
  async retrieve(
    query: string,
    instruction: string,
    turnRunId: string,
    round: number,
    signal?: AbortSignal,
  ): Promise<KnowledgeToolResult> {
    const memory = this.deps.memory;
    if (!memory?.retrieveEvidence) {
      return { content: 'Semantic evidence retrieval is not available.', knowledgeNames: [] };
    }

    this.deps.ui.onProgress('Retrieve relevant evidence', [RETRIEVE_EVIDENCE_TOOL_NAME]);
    const controllerStarted = Date.now();
    let retrieved: Awaited<ReturnType<NonNullable<MemoryPort['retrieveEvidence']>>>;
    try {
      retrieved = await memory.retrieveEvidence(query, instruction, signal);
    } catch {
      this.deps.recordTiming({
        turnRunId,
        stage: 'controller',
        round,
        durationMs: Date.now() - controllerStarted,
        status: 'error',
      });
      this.deps.ui.onProgressDone?.(false);
      return {
        content: 'Semantic evidence retrieval is temporarily unavailable.',
        knowledgeNames: [],
      };
    }

    this.deps.recordTiming({
      turnRunId,
      retrievalRunId: retrieved.pack.retrievalRunId,
      stage: 'controller',
      round,
      durationMs: Date.now() - controllerStarted,
      status: retrieved.pack.status,
    });
    this.deps.ui.onProgressDone?.(true);
    return {
      content: renderEvidencePack(retrieved.pack),
      knowledgeNames: retrieved.knowledgeNames,
      pack: retrieved.pack,
    };
  }
}
