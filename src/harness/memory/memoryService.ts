import { randomUUID } from 'node:crypto';
import type { LlmClient, RerankProvider } from '../../runtime/llm/client.js';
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
   * Memory base directory, used to resolve `[[name]]` knowledge references.
   * Required alongside `templateStore` for templates that reference knowledge.
   */
  memoryDir?: string;
  /** Context budget and char ratio, so knowledge size can be capped at load. */
  budget?: number;
  charsPerToken?: number;
  /** Reports a memory being learned or a failure to learn one. */
  onNotice?: (message: string) => void;
}


/**
 * Composes the retrieval controller with route, template, knowledge, and
 * correction lifecycles behind the narrow port consumed by the kernel.
 *
 * Distillation is deliberately fire-and-forget. It costs an LLM call, and
 * making the user wait for it at the moment they corrected the agent would
 * charge them for a bookkeeping step they did not ask for — they are mid-task,
 * and the correction has already been passed to the model as an instruction.
 */
export class MemoryService implements MemoryPort {
  /** In-flight distillations, so shutdown can wait for them. */
  private pending: Promise<unknown>[] = [];
  /**
   * The url whose landmark check most recently failed.
   *
   * The check is retried as the agent navigates, because landmarks sit at the
   * destination and "not there yet" is the normal early answer. But retrying on
   * a page that already said no costs one snapshot per round for an answer that
   * cannot have changed.
   */
  private lastRejectedAt: string | undefined;
  /** The route is revalidated on each page, but its retrieval is cached by scope. */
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
   * The route for this request, if one is stored and the page still matches it.
   *
   * Three gates, all decided by code. The model is never asked whether its own
   * memory still holds; STALE (2605.06527) measures that at 55.2%, and 45% wrong
   * on a real account is not a rate worth having.
   *
   *   1. a stored route whose goal the request covers   (`bestRoute`)
   *   2. same origin as where the landmarks were taken
   *   3. every landmark resolves on the live page       (`checkLandmarks`)
   *
   * Returns '' at every failure, and silently: a dropped hint leaves the agent
   * exploring exactly as it did before there was route memory, which is the
   * behaviour to fall back to. Telling the user their route did not apply turns
   * our bookkeeping into their problem.
   *
   * Called every round rather than once, because gate 3 is a question about
   * *now*. Landmarks are recorded at the destination, so on the round that opens
   * the site they legitimately do not resolve yet — that is "not there yet", not
   * "expired", and the two are indistinguishable from a single look.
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
    // Gate 2 before gate 3: comparing two strings is free, and a different
    // origin is rejected without paying for a snapshot.
    if (originOf(route.capturedAt) !== origin) {
      recordValidation('fallback', 'route_origin_mismatch');
      return '';
    }

    // Re-checking the same url every round costs a snapshot and can only give
    // the same answer. Retrying is still right — the page changes under us as
    // the agent navigates — but only once per page.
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
      // Failing to learn is never allowed to surface as a task failure. The
      // user corrected the agent and the agent acted on it; whether we also
      // filed it away is our problem, not theirs.
    });
    this.pending.push(task);
  }

  /**
   * Silently distill and store a route from a finished run.
   *
   * No user prompt. Routes are "the product getting smarter" — zero-friction
   * knowledge accumulation that makes future runs faster and more reliable.
   * The user experiences this as the agent needing less exploration over time,
   * not as a question answered.
   *
   * Failures are silent too: a route that doesn't distill cleanly just doesn't
   * get stored, and the next run explores from scratch as it would have anyway.
   */
  async offerRoute(run: RouteLearningCandidate, signal?: AbortSignal): Promise<void> {
    // No landmarks means no expiry check, and a route hint without one is the
    // thing this design exists to prevent. Each skip reason is logged for
    // debugging, but never surfaces to the user.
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
   * Recall a task template by name and render it with user data.
   *
   * Templates are explicitly invoked (`/templateName <data>`), not fuzzy-matched
   * by goal. By the time this is called, the user has chosen to run this template.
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
   * The catalogue of knowledge documents, for the prompt.
   *
   * Names and sources, everything the user keeps, unfiltered. Returns '' when
   * there are none — a user with no documents is told nothing about documents.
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
   * Read one knowledge document for the `knowledge` tool.
   *
   * Size is enforced by the unified request packer, which sees the page,
   * history, runtime context, and tool schemas together. A storage adapter
   * cannot safely reserve a fixed share without seeing those competing costs.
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

  /** Wait for in-flight distillations. Called at shutdown so nothing is lost. */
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
