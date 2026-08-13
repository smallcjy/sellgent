import type { EvidencePack } from './retrieval/evidencePack.js';

/**
 * 可被学习为 route 的成功运行。
 *
 * snapshotBeforeLastWrite 保存 Agent 已到达目标且即将执行时的页面证据，landmark 从中
 * 提取以证明“仍在正确位置”。必须取写前 snapshot，因为写入可能导致页面跳转。
 */
export interface RouteLearningCandidate {
  instruction: string;
  summary: string;
  /** 已执行浏览器命令的语义目的，按顺序保存。 */
  steps: readonly string[];
  /** 经过 Gate 的写入数；为零表示没有值得保存的操作路径。 */
  writes: number;
  snapshotBeforeLastWrite?: string;
  /** 同一时刻的 URL，供后续先排除不同页面。 */
  urlBeforeLastWrite?: string;
  /** 运行中模型实际读取过的知识文档。 */
  knowledgeUsed: readonly string[];
}

/** Kernel 消费的跨会话 Memory 能力边界。 */
export interface MemoryPort {
  recallForCurrentPage(request: string, signal?: AbortSignal): Promise<string>;
  retrieveEvidence?(
    query: string,
    task: string,
    signal?: AbortSignal,
  ): Promise<{
    pack: EvidencePack;
    knowledgeNames: string[];
  }>;
  recallRoute?(request: string, signal?: AbortSignal): Promise<string>;
  recallTemplate?(
    templateName: string,
    data: string,
    signal?: AbortSignal,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  loadKnowledge?(
    name: string,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }>;
  offerRoute?(run: RouteLearningCandidate, signal?: AbortSignal): Promise<void>;
  observeCorrection(correction: string, proposed: string): void;
  recordEvidenceLifecycle?(
    retrievalRunId: string,
    phase: 'injected' | 'used',
    evidenceIds: readonly string[],
  ): void;
}
