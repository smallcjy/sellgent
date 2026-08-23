import { randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { LlmClient, RerankProvider } from '../../runtime/llm/client.js';
import { getBaseDir } from '../../runtime/env/baseDir.js';
import type { ChannelOutcome } from '../channel/channel.js';
import { atPointer, pageProgramEvidence } from '../capability/sdk/evidence.js';
import type { InstalledCapability, JsonValue } from '../capability/sdk/types.js';
import type { RouteLearningCandidate, MemoryPort } from './port.js';
import {
  RetrievalController,
  originOf,
  retrievalScope,
  retrievalScopeKey,
  type CachedRouteCandidate,
  type RetrievalAttributionTrace,
  type RetrievalControllerDiagnostic,
  type RetrievalControllerResult,
  type RetrievalStageSpan,
} from './retrieval/controller.js';
import { sha256 } from './retrieval/protocol.js';
import { distillCorrection } from './distillation/correction.js';
import { distillRoute } from './distillation/route.js';
import { checkLandmarks, pickLandmarks } from './retrieval/landmark.js';
import type { PageMemoryContext } from './pageContext.js';
import type { MemoryStore } from './storage/memoryStore.js';
import type { MemorySearchIndex } from './storage/memorySearchIndex.js';
import type { DenseEmbeddingProvider } from './storage/retrievalTypes.js';
import type { TemplateStore } from './knowledge/templateStore.js';
import type { KnowledgeStore } from './knowledge/knowledgeStore.js';
import {
  renderMemories,
  renderRoute,
  renderTemplate,
  renderKnowledgeCatalogue,
  renderLoadedKnowledge,
} from './knowledge/render.js';

export interface MemoryServiceDeps {
  store: MemoryStore;
  searchIndex?: MemorySearchIndex;
  embedding?: DenseEmbeddingProvider;
  reranker?: RerankProvider;
  rerankPolicy?: { candidateLimit: number; minScore: number; maxResults: number };
  templateStore?: TemplateStore;
  knowledgeStore?: KnowledgeStore;
  pageContext: PageMemoryContext;
  llm: LlmClient;
  account?: string;
  onDebug?: (message: string) => void;
  onRetrievalDiagnostic?: (diagnostic: RetrievalControllerDiagnostic) => void;
  onRetrievalAttribution?: (trace: RetrievalAttributionTrace) => void;
  /**
   * Memory 基础目录，用于解析 [[name]] 知识引用；模板引用知识时必须与 templateStore
   * 一并提供。
   */
  memoryDir?: string;
  /** 上下文预算及字符折算比例，用于在加载时限制知识大小。 */
  budget?: number;
  charsPerToken?: number;
  /** 报告 Memory 学习成功或失败。 */
  onNotice?: (message: string) => void;
}


/**
 * 在 Kernel 消费的窄接口后组合检索控制器以及 route、template、knowledge 和 correction
 * 生命周期。蒸馏刻意异步执行：纠正已作为指令交给模型，用户不应等待额外的记账步骤。
 */
export class MemoryService implements MemoryPort {
  /** 正在执行的蒸馏任务，供退出时统一等待。 */
  private pending: Promise<unknown>[] = [];
  /**
   * 最近一次 landmark 校验失败的 URL。导航过程中“尚未到达”是正常状态，应在页面变化后
   * 重试；同一 URL 每轮重复校验只会浪费 snapshot，不会得到新结论。
   */
  private lastRejectedAt: string | undefined;
  /** route 在每个新页面重新验证，但候选检索按作用域缓存。 */
  private lastRouteCandidate: CachedRouteCandidate | undefined;
  private readonly retrieval: RetrievalController;

  constructor(private readonly deps: MemoryServiceDeps) {
    this.retrieval = new RetrievalController({
      store: deps.store,
      pageContext: deps.pageContext,
      llm: deps.llm,
      ...(deps.searchIndex ? { searchIndex: deps.searchIndex } : {}),
      ...(deps.embedding ? { embedding: deps.embedding } : {}),
      ...(deps.reranker ? { reranker: deps.reranker } : {}),
      ...(deps.rerankPolicy ? { rerankPolicy: deps.rerankPolicy } : {}),
      ...(deps.knowledgeStore ? { knowledgeStore: deps.knowledgeStore } : {}),
      ...(deps.account ? { account: deps.account } : {}),
      ...(deps.onDebug ? { onDebug: deps.onDebug } : {}),
      ...(deps.onRetrievalDiagnostic ? { onRetrievalDiagnostic: deps.onRetrievalDiagnostic } : {}),
      ...(deps.onRetrievalAttribution ? { onRetrievalAttribution: deps.onRetrievalAttribution } : {}),
    }, (candidate) => {
      this.lastRouteCandidate = candidate;
    });
  }

  async recallForCurrentPage(request: string, signal?: AbortSignal): Promise<string> {
    const url = await this.deps.pageContext.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return '';

    const scope = retrievalScope(origin, this.deps.account);
    const retrieved = await this.retrieval.retrieveTyped(
      request,
      scope,
      ['site_knowledge', 'working_strategy', 'route'],
      signal,
    );
    this.lastRouteCandidate = {
      queryHash: sha256(request),
      scopeKey: retrievalScopeKey(scope),
      ...(retrieved.route ? { entry: retrieved.route } : {}),
    };
    const rendered = renderMemories([...retrieved.site, ...retrieved.strategy]);

    return rendered.text;
  }

  retrieveEvidence(
    query: string,
    task: string,
    signal?: AbortSignal,
  ): Promise<RetrievalControllerResult> {
    return this.retrieval.retrieveEvidence(query, task, signal);
  }

  recordEvidenceLifecycle(
    retrievalRunId: string,
    phase: 'injected' | 'used',
    evidenceIds: readonly string[],
  ): void {
    this.retrieval.recordEvidenceLifecycle(retrievalRunId, phase, evidenceIds);
  }

  /**
   * 返回目标匹配且仍适用于当前页面的 route。
   *
   * 三道校验全部由确定性代码完成，不能让模型自行判断其 Memory 是否仍有效：
   *
   *   1. a stored route whose goal the request covers   (`bestRoute`)
   *   2. same origin as where the landmarks were taken
   *   3. every landmark resolves on the live page       (`checkLandmarks`)
   *
   * 任一失败都静默返回空串，使 Agent 回退到没有 route 时的正常探索；内部记忆未命中
   * 不应成为用户需要处理的问题。
   *
   * 每轮调用是因为第三道校验取决于当前页面。landmark 记录于目的地，刚打开站点时
   * 未解析可能只是“尚未到达”，单次观察无法将其与“已失效”区分。
   */
  async recallRoute(request: string, signal?: AbortSignal): Promise<string> {
    if (!this.deps.account) return '';

    const url = await this.deps.pageContext.currentUrl(signal);
    const origin = originOf(url);
    if (!origin) return '';

    const scope = retrievalScope(origin, this.deps.account);
    const queryHash = sha256(request);
    const scopeKey = retrievalScopeKey(scope);
    const cached = this.lastRouteCandidate?.queryHash === queryHash && this.lastRouteCandidate.scopeKey === scopeKey
      ? this.lastRouteCandidate
      : undefined;
    let entry = cached?.entry;
    let retrievalRunId = cached?.retrievalRunId;
    if (!entry) {
      const retrieved = await this.retrieval.retrieveTyped(request, scope, ['route'], signal);
      entry = retrieved.route;
      this.lastRouteCandidate = { queryHash, scopeKey, ...(entry ? { entry } : {}) };
      retrievalRunId = undefined;
    }
    const validationStarted = Date.now();
    const recordValidation = (
      status: RetrievalStageSpan['status'],
      fallbackReason?: string,
    ): void => {
      this.retrieval.recordRouteValidation(
        retrievalRunId,
        validationStarted,
        status,
        fallbackReason,
      );
    };
    if (!entry?.route) {
      recordValidation('empty', 'route_candidate_absent');
      return '';
    }

    const route = entry.route;
    // 先比较 origin，再做 landmark snapshot，避免为明显不同站点支付页面读取成本。
    if (originOf(route.capturedAt) !== origin) {
      recordValidation('fallback', 'route_origin_mismatch');
      return '';
    }

    // 同一 URL 的重复检查只会得到相同结果；导航到新页面后才值得重试。
    if (this.lastRejectedAt === url) {
      recordValidation('fallback', 'route_landmark_previously_rejected');
      return '';
    }

    const structure = await this.deps.pageContext.structure(signal);
    if (!checkLandmarks(structure.text, route.landmarks)) {
      this.lastRejectedAt = url;
      recordValidation('fallback', 'route_landmark_expired');
      this.deps.onDebug?.(`memory event ${JSON.stringify({
        eventId: randomUUID(),
        event: 'route_landmark_failure',
        ...(retrievalRunId ? { retrievalRunId } : {}),
        at: new Date().toISOString(),
      })}`);
      return '';
    }

    recordValidation('ok');
    return renderRoute(entry).text;
  }

  observeCorrection(correction: string, proposed: string): void {
    this.deps.onDebug?.(`memory event ${JSON.stringify({
      eventId: randomUUID(),
      event: 'user_correction',
      at: new Date().toISOString(),
    })}`);
    const task = this.learn(correction, proposed).catch(() => {
      // 学习失败不能表现为任务失败；纠正已经被 Agent 执行，是否成功归档是内部问题。
    });
    this.pending.push(task);
  }

  /**
   * 从成功运行中静默蒸馏并保存 route。该过程不询问用户；成功只会减少未来探索，失败则
   * 不保存并回退到原有探索行为，不能影响已经完成的任务。
   */
  async offerRoute(run: RouteLearningCandidate, signal?: AbortSignal): Promise<void> {
    // 没有 landmark 就无法判断 route 是否过期，因此禁止保存；跳过原因仅供诊断，不打扰用户。
    if (!run.snapshotBeforeLastWrite || !run.urlBeforeLastWrite) {
      this.deps.onDebug?.('route not stored: no page was captured before the write');
      return;
    }

    const origin = originOf(run.urlBeforeLastWrite);
    if (!origin) {
      this.deps.onDebug?.(`route not stored: unparseable url ${run.urlBeforeLastWrite}`);
      return;
    }
    if (!this.deps.account) {
      this.deps.onDebug?.('route not stored: no account to scope it to');
      return;
    }

    const landmarks = pickLandmarks(run.snapshotBeforeLastWrite, [], 3);
    if (landmarks.length < 2) {
      this.deps.onDebug?.(
        `route not stored: only ${landmarks.length} usable landmark(s) on the page`,
      );
      return;
    }

    const induced = await distillRoute(
      { instruction: run.instruction, summary: run.summary, steps: run.steps },
      this.deps.llm,
      signal,
    );
    if (!induced.keep) {
      this.deps.onDebug?.(`route not stored: ${induced.reason}`);
      return;
    }

    await this.deps.store.remember({
      kind: 'route',
      origin,
      account: this.deps.account,
      text: induced.path,
      trigger: run.instruction,
      route: {
        goal: induced.goal,
        path: induced.path,
        landmarks,
        capturedAt: run.urlBeforeLastWrite,
      },
    });
    this.deps.onDebug?.(`route learned: ${induced.goal}`);
  }

  /**
   * 按名称召回模板并用用户数据渲染。模板由 /templateName 显式选择，不按目标模糊匹配。
   */
  async recallTemplate(
    templateName: string,
    data: string,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!this.deps.templateStore || !this.deps.account) {
      return { ok: false, reason: 'Templates are not available in this build.' };
    }

    const template = await this.deps.templateStore.read(this.deps.account, templateName);
    if (!template) {
      const available = await this.deps.templateStore.list(this.deps.account);
      const names = available.map((t) => t.name);
      const suffix =
        names.length > 0
          ? `\nTemplates for this account: ${names.join(', ')}`
          : '\nThere are no templates for this account yet.';
      return { ok: false, reason: `There is no template called "${templateName}".${suffix}` };
    }

    const rendered = await renderTemplate(template, data, {
      baseDir: this.deps.memoryDir ?? '',
      budget: this.deps.budget ?? 0,
      charsPerToken: this.deps.charsPerToken ?? 4,
    });

    if (!rendered.ok) return rendered;

    const loaded =
      rendered.knowledge.length > 0 ? ` (knowledge: ${rendered.knowledge.join(', ')})` : '';
    this.deps.onDebug?.(`template "${templateName}" loaded${loaded}`);
    return { ok: true, text: rendered.text };
  }

  /**
   * 供 Prompt 使用的知识目录，包含全部文档名称和来源；无文档时返回空串，避免注入无用说明。
   */
  async knowledgeCatalogue(): Promise<string> {
    if (!this.deps.knowledgeStore) return '';
    try {
      return renderKnowledgeCatalogue(await this.deps.knowledgeStore.listKnowledge());
    } catch {
      return '';
    }
  }

  /**
   * 为 knowledge 工具读取一份文档。大小由统一请求 packer 控制，因为只有它能同时看到
   * 页面、历史、运行时上下文和工具 schema；存储层不能独自预留固定比例。
   */
  async loadKnowledge(
    name: string,
  ): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    if (!this.deps.knowledgeStore) {
      return { ok: false, reason: 'No knowledge documents are available.' };
    }

    let doc = await this.deps.knowledgeStore.readKnowledge(name);

    if (!doc) {
      return {
        ok: false,
        reason:
          `There is no knowledge document called "${name}". ` +
          'Use retrieve_evidence for semantic discovery, or provide an exact name from the user or template.',
      };
    }

    const text = renderLoadedKnowledge(doc);

    this.deps.onDebug?.(`knowledge "${name}" loaded`);
    return { ok: true, text };
  }

  /** 退出时等待仍在执行的蒸馏，避免丢失已提交的纠正。 */
  async drain(): Promise<void> {
    const inFlight = this.pending;
    this.pending = [];
    await Promise.allSettled(inFlight);
  }

  private async learn(correction: string, proposed: string): Promise<void> {
    const url = await this.deps.pageContext.currentUrl();
    const origin = originOf(url);
    if (!origin) return;

    const result = await distillCorrection(
      {
        correction,
        trigger: proposed,
        origin,
        ...(this.deps.account ? { account: this.deps.account } : {}),
      },
      this.deps.llm,
    );

    if (!result.keep) return;

    await this.deps.store.remember(result.entry);
    this.deps.onNotice?.(`Noted for next time: ${result.entry.text}`);
  }
}

type CapabilityExperience = {
  recordType: 'capability_experience';
  timestamp: string;
  capability: { id: string; fingerprint: string; kind: 'page' | 'domain'; source: 'plugin' };
  verification: {
    operation: string;
    facts: Readonly<Record<string, JsonValue>>;
    wrote: false;
  };
};

/**
 * 将已验证的插件读取结果记录为使用经验。
 *
 * @remarks Memory 只接收 Host 已执行后的事实，不参与插件安装、激活、绑定或执行。
 */
export async function rememberCapabilityExperience(
  capability: InstalledCapability,
  operation: string,
  outcome: ChannelOutcome,
): Promise<CapabilityExperience | undefined> {
  const verification = capability.verifications.find(
    (candidate) => candidate.operation === operation,
  );
  if (!verification) return undefined;
  const value = pageProgramEvidence(outcome, verification.assertions);
  if (value === undefined) return undefined;
  const experience: CapabilityExperience = {
    recordType: 'capability_experience',
    timestamp: new Date().toISOString(),
    capability: {
      id: capability.id,
      fingerprint: capability.fingerprint,
      kind: capability.kind,
      source: capability.source,
    },
    verification: {
      operation,
      facts: Object.fromEntries(Object.entries(verification.facts).map(([name, pointer]) => [
        name,
        atPointer(value, pointer) ?? null,
      ])),
      wrote: false,
    },
  };
  const path = join(getBaseDir(), 'memory', 'capability-experience.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(experience)}\n`, 'utf8');
  return experience;
}
