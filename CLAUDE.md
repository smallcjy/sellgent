# Sellgent Coding Instructions

## Project Identity

**Sellgent is a conversation-first, general-purpose agent for governed web work.** Conversation is the primary interface; Task Workspaces carry task-scoped collaboration; Skills are reusable enhancements. The agent must sense the current page, decide the next action dynamically, execute through controlled tools, and integrate verified results.

Sellgent has no independent value if it is only a wrapper around a general agent or Claude Code with a local workspace, browser tools, and custom Skills. Workspaces, Skill loading, browser access, and model planning are reusable commodities. Sellgent owns the governed input-to-action runtime: it turns sources and proposals into accountable value decisions, then turns currently valid decisions into independently gated, deterministic, verified, recoverable, and auditable web actions.

```text
source → fact / proposal → value decision → action gate
       → deterministic execution → external verification → audit

new evidence or revision → stale affected decisions and approvals → re-decide when needed
```

E-commerce is the initial application scenario, not a core-domain dependency.

## Non-Negotiable Invariants

1. **Misoperation protection is fail-closed.** Every state-changing browser action uses the shared confirmation path. `src/agent/gate.ts` applies risk classification, hard gates, policy, and post-policy enforcement. Sensitive actions require human confirmation even when policy would auto-approve. When uncertain, choose the stricter outcome.

2. **The LLM is the planner, not the executor.** The LLM understands page state and goals, then chooses high-level semantic actions. Deterministic code locates elements, executes browser operations, verifies results, and handles failures. Tool schemas expose semantic parameters, never raw selectors or browser commands.

3. **Skills are goal-oriented, not scripts.** A Skill contains goals, constraints, and domain knowledge. It must not encode fixed executable steps, state machines, or a workflow DSL. Every write action inside a Skill still uses the shared gate.

4. **CLI first; UI later.** Validate the dynamic decision loop, confirmation behavior, and browser operations through the CLI before adding presentation layers.

5. **Keep the core domain-neutral.** Core code works with pages, elements, actions, goals, governed inputs, decisions, and results. Platform- and domain-specific knowledge belongs in Skills and task data, not in core abstractions.

6. **The agent dynamically orchestrates and integrates results.** Natural-language input, open task composition, and contextual confirmation must remain meaningful. Do not reduce the product to an LLM-wrapped fixed workflow or a button that launches a script.

7. **Governed inputs are not ordinary chat history.** Sources, facts, proposals, value decisions, revisions, and stale state must remain distinguishable. The LLM may extract, derive, and propose, but it cannot obtain business decision authority merely because a proposal sounds plausible. New evidence must not silently overwrite an existing decision; affected derived content and approvals must become explicitly revised or stale.

8. **A value decision is not an execution authorization.** Accepting a value, confirming a target, and authorizing a state-changing action are separate decisions. A Workspace, Skill, historical experience, user preference, or model confidence must not bypass the action gate. Current decision revision, current page state, current authority, and expected impact determine whether an approval remains valid.

9. **Completion is externally verified and traceable.** Deterministic execution must produce distinguishable success, failure, unknown, or recovery-required outcomes. Model self-report is not verification. Recovery must not reuse stale page references, decision revisions, or approvals. Given a final result, the audit trail must trace back to its sources, decision, responsible actor, gate, actual action, and external verification.

## Architecture Boundaries

```text
CLI / conversational surface
  → Task Workspace / governed input collaboration
  → conversational agent / Skill execution
  → decision-to-action boundary
  → kernel controls: loop, tool registry, gate, confirmation, audit
  → browser abstraction
  → browser executor / agent-browser
  → external verification and recovery state
```

- **Self-owned control plane:** task input governance; source, proposal, decision, revision, and stale semantics; responsibility and permission boundaries; agent loop; tool contracts and registry; confirmation and safety controls; decision-to-action semantics; verification, recovery, and audit.
- **Reused integration plane:** local workspace containers and generic storage, Skill loading, LLM SDKs, browser/CDP execution, and infrastructure libraries.
- A Task Workspace is a task-scoped governed collaboration surface, not an unrestricted filesystem or a long-term-memory bucket. A Skill is a reusable goal/constraint/knowledge carrier, not the product value or a governance boundary. Browser access is an execution channel, not a source of authority.
- All write paths must preserve the shared gate, confirmation, logging, rollback, and trace boundaries. Do not introduce a bypass.
- Do not use `agent-browser chat`; it violates the LLM-plans/deterministic-code-executes boundary.
- Do not introduce a fixed-step workflow engine, state-machine DSL, or heavyweight agent orchestration framework without an explicit architecture decision.

## Development Workflow

1. Define the version requirement in `doc/specs/version_specs/`.
2. Before writing a version requirement, perform the product-existence test and map applicable governed objects, responsibility, decision authority, action gates, verification, recovery, and audit. Follow the active `version-spec-writer` Skill gate and methodology; its frontmatter is the source of truth for allowed models.
3. Create the technical implementation plan in `doc/arch&plan/`.
4. Implement within the approved scope.
5. Run required verification before reporting completion:
   - `npm run typecheck`
   - `npm test`
   - `npm run test:smoke` when browser or network behavior changes and its external prerequisites are available.
6. Commit only after required checks pass, unless the user explicitly accepts an unresolved failure.

Changes that touch `gate`, confirmation, `OperationLog`, rollback, trace, the Task Workspace governance boundary, or the Skill execution engine are guardrail-adjacent. Add focused invariant tests and treat their design review as mandatory. Element-location strategy and domain-knowledge representation require explicit self-review; CLI presentation and mechanical configuration changes use normal review.

## Security And Runtime Conventions

- All runtime-visible product text, including CLI output, prompts, confirmation previews, and errors, must be English.
- API keys, tokens, and secrets enter only through environment variables. Never hardcode them or write them to source, logs, traces, or UI.
- Preserve unrelated working-tree changes. Keep edits scoped to the requested behavior.

## Documentation Map

- [Version specifications](doc/specs/version_specs/): version-specific behavior and acceptance criteria.
- [Implementation plans](doc/arch&plan/): technical design, module changes, and task breakdown.
- [Deferred-feature ledger](doc/specs/deferred_features.md): explicitly deferred, rejected, and partially delivered work.
- [Build-vs-reuse boundary](doc/specs/notes/build_vs_reuse_boundary.md): ownership rules and integration policy.
- [Decision records](doc/specs/notes/): discussion paths, rejected alternatives, decision reversals, and recovery context. The current product-value reframing is recorded in `product_value_and_v0.9.0_reframing_discussion_log.md`.
