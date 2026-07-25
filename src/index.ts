#!/usr/bin/env node
/**
 * CLI Entry Point - Web Operator Agent (v0.7.1)
 *
 * Restored conversational architecture: CLI → Kernel → agent/loop.ts
 * Skills are integrated as tools (list_skills, execute_skill), invoked during dialogue.
 *
 * Usage: npm start
 */

import { loadConfig } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { ToolRegistry } from './tools/registry.js';
import { navigateTool } from './tools/navigate.js';
import { fillFieldTool } from './tools/fillField.js';
import { clickElementTool } from './tools/clickElement.js';
import { listSkillsTool } from './tools/listSkills.js';
import { executeSkillTool } from './tools/executeSkill.js';
import { createKernel } from './kernel/kernel.js';
import { Cli } from './cli/cli.js';
import { OperationLog } from './logging/operationLog.js';
import { JsonlSessionStore } from './session/jsonlSessionStore.js';
import { makeDefaultPolicy } from './agent/policy.js';
import { RejectStreak } from './agent/rejectStreak.js';
import { contextBudget } from './config/config.js';
import { NoopTraceSink } from './trace/sinks.js';

async function main(): Promise<void> {
  // 1. Load configuration
  let config;
  try {
    config = loadConfig();
  } catch (error: any) {
    console.error('Configuration error:', error.message);
    console.error('');
    console.error('Please ensure:');
    console.error('  1. .env file exists with LLM_API_KEY');
    console.error('  2. LLM_BASE_URL and LLM_MODEL are set (or use defaults)');
    console.error('');
    console.error('Example .env:');
    console.error('  LLM_API_KEY=sk-...');
    console.error('  LLM_BASE_URL=https://api.openai.com/v1');
    console.error('  LLM_MODEL=gpt-4');
    process.exit(1);
  }

  // 2. Setup CLI and UI
  const cli = new Cli(config.ctrlCExitWindowMs, config.session.inputHistoryFile);
  const ui = cli.buildUI();

  // 3. Create LLM client
  const llm = new OpenAiClient({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseURL,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
    retry: config.retry,
  });

  // 4. Register tools (3 web operations + 2 Skill tools)
  const registry = new ToolRegistry();
  registry.register(navigateTool);
  registry.register(fillFieldTool);
  registry.register(clickElementTool);
  registry.register(listSkillsTool);
  registry.register(executeSkillTool);

  // 5. Setup dependencies (minimal for web operation agent)
  const log = new OperationLog(config.logFile);
  const sessionStore = new JsonlSessionStore(config.session.sessionFile);
  const policy = makeDefaultPolicy(config.gate.lowAutoApprove);
  const thresholds = {
    priceDropHighPct: config.gate.priceDropHighPct,
    priceDropGatePct: config.gate.priceDropGatePct,
    stockChangeHighPct: config.gate.stockChangeHighPct,
  };
  const rejectStreak = new RejectStreak(config.gate.rejectThreshold);
  const trace = config.trace.enabled ? new NoopTraceSink() : new NoopTraceSink(); // Simplified for v0.7.1

  // 6. Create Kernel (note: stores will be minimal/mock for web agent)
  const kernel = createKernel(
    {
      llm,
      registry,
      stores: { product: null as any, order: null as any }, // TODO: v0.7.1 doesn't use e-commerce stores
      log,
      ask: cli.ask,
      ui,
      sessionStore,
      maxRounds: config.maxRounds,
      budget: contextBudget(config.session),
      minKeepTurns: config.session.minKeepTurns,
      charsPerToken: config.session.charsPerToken,
      policy,
      thresholds,
      rejectStreak,
      trace,
    },
    0, // sessionStartIndex
  );

  // 7. Start CLI dialogue loop
  await cli.start(kernel);
}

main().catch((err) => {
  console.error('Startup failed:', err instanceof Error ? err.message : String(err));
  if (err instanceof Error && err.stack) {
    console.error('');
    console.error('Stack trace:');
    console.error(err.stack);
  }
  process.exit(1);
});
