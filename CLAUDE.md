# Sellgent Coding Instructions

## Project Identity

**Web Operator Agent** is a conversational, general-purpose agent for goal-driven web operations. Conversation is the primary interface; Skills are reusable enhancements. The agent must sense the current page, decide the next action dynamically, execute through controlled tools, and integrate results.

E-commerce is the initial application scenario, not a core-domain dependency.

## Non-Negotiable Invariants

1. **Misoperation protection is fail-closed.** Every state-changing browser action uses the shared confirmation path. `src/agent/gate.ts` applies risk classification, hard gates, policy, and post-policy enforcement. Sensitive actions require human confirmation even when policy would auto-approve. When uncertain, choose the stricter outcome.

2. **The LLM is the planner, not the executor.** The LLM understands page state and goals, then chooses high-level semantic actions. Deterministic code locates elements, executes browser operations, verifies results, and handles failures. Tool schemas expose semantic parameters, never raw selectors or browser commands.

3. **Skills are goal-oriented, not scripts.** A Skill contains goals, constraints, and domain knowledge. It must not encode fixed executable steps, state machines, or a workflow DSL. Every write action inside a Skill still uses the shared gate.

4. **CLI first; UI later.** Validate the dynamic decision loop, confirmation behavior, and browser operations through the CLI before adding presentation layers.

5. **Keep the core domain-neutral.** Core code works with pages, elements, actions, and goals. Platform- and domain-specific knowledge belongs in Skills, not in core abstractions.

6. **The agent dynamically orchestrates and integrates results.** Natural-language input, open task composition, and contextual confirmation must remain meaningful. Do not reduce the product to an LLM-wrapped fixed workflow or a button that launches a script.

## Architecture Boundaries

```text
CLI
  -> conversational agent / Skill execution
  -> kernel controls: loop, tool registry, gate, confirmation, audit
  -> browser abstraction
  -> browser executor / agent-browser
```

- **Self-owned control plane:** agent loop, tool contracts and registry, confirmation and safety controls, audit semantics, and Skill execution semantics.
- **Reused integration plane:** LLM SDKs, browser/CDP execution, and infrastructure libraries.
- All write paths must preserve the shared gate, confirmation, logging, rollback, and trace boundaries. Do not introduce a bypass.
- Do not use `agent-browser chat`; it violates the LLM-plans/deterministic-code-executes boundary.
- Do not introduce a fixed-step workflow engine, state-machine DSL, or heavyweight agent orchestration framework without an explicit architecture decision.

## Development Workflow

1. Define the version requirement in `doc/specs/version_specs/`.
2. Create the technical implementation plan in `doc/arch&plan/`.
3. Implement within the approved scope.
4. Run required verification before reporting completion:
   - `npm run typecheck`
   - `npm test`
   - `npm run test:smoke` when browser or network behavior changes and its external prerequisites are available.
5. Commit only after required checks pass, unless the user explicitly accepts an unresolved failure.

Changes that touch `gate`, confirmation, `OperationLog`, rollback, trace, or the Skill execution engine are guardrail-adjacent. Add focused invariant tests and treat their design review as mandatory. Element-location strategy and domain-knowledge representation require explicit self-review; CLI presentation and mechanical configuration changes use normal review.

## Security And Runtime Conventions

- All runtime-visible product text, including CLI output, prompts, confirmation previews, and errors, must be English.
- API keys, tokens, and secrets enter only through environment variables. Never hardcode them or write them to source, logs, traces, or UI.
- Preserve unrelated working-tree changes. Keep edits scoped to the requested behavior.

## Documentation Map

- [Version specifications](doc/specs/version_specs/): version-specific behavior and acceptance criteria.
- [Implementation plans](doc/arch&plan/): technical design, module changes, and task breakdown.
- [Deferred-feature ledger](doc/specs/deferred_features.md): explicitly deferred, rejected, and partially delivered work.
- [Build-vs-reuse boundary](doc/specs/notes/build_vs_reuse_boundary.md): ownership rules and integration policy.
