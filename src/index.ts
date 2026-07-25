#!/usr/bin/env node
/**
 * CLI Entry Point - Web Operator Agent (v0.7.1)
 *
 * Simple CLI to execute Skills using the Skill system.
 * Usage: npm start
 */

import { loadConfig } from './config/config.js';
import { OpenAiClient } from './llm/client.js';
import { loadSkill } from './skill/loader.js';
import { executeSkill } from './skill/executor.js';
import { ToolRegistry } from './tools/registry.js';
import { navigateTool } from './tools/navigate.js';
import { fillFieldTool } from './tools/fillField.js';
import { clickElementTool } from './tools/clickElement.js';
import { readdirSync } from 'fs';
import { join } from 'path';
import * as readline from 'readline/promises';

async function main(): Promise<void> {
  console.log('='.repeat(70));
  console.log('Web Operator Agent - Skill Executor (v0.7.1)');
  console.log('='.repeat(70));
  console.log();

  // Step 1: Load configuration
  console.log('📋 Loading configuration...');
  let config;
  try {
    config = loadConfig();
  } catch (error: any) {
    console.error('❌ Configuration error:', error.message);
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
  console.log('   ✓ Configuration loaded');
  console.log();

  // Step 2: Check browser availability
  console.log('🌐 Checking browser automation...');
  console.log('   ⚠️  Note: This version requires agent-browser to be running');
  console.log('   Start it with: npx agent-browser');
  console.log('   (Browser integration check skipped for now)');
  console.log();

  // Step 3: Setup LLM client
  console.log('🤖 Setting up LLM client...');
  const llm = new OpenAiClient({
    apiKey: config.llm.apiKey,
    baseURL: config.llm.baseURL,
    model: config.llm.model,
    timeoutMs: config.llm.timeoutMs,
    retry: config.retry,
  });
  console.log(`   ✓ LLM client ready (${config.llm.model})`);
  console.log();

  // Step 4: Setup tool registry
  console.log('🔧 Registering tools...');
  const registry = new ToolRegistry();
  registry.register(navigateTool);
  registry.register(fillFieldTool);
  registry.register(clickElementTool);
  console.log(`   ✓ ${registry.list().length} tools registered:`, registry.list().map(t => t.name).join(', '));
  console.log();

  // Step 5: List available Skills
  console.log('📄 Available Skills:');
  const skillsDir = 'skills';
  let skillFiles: string[] = [];
  try {
    skillFiles = readdirSync(skillsDir)
      .filter(f => f.endsWith('.yaml'))
      .map(f => f.replace('.yaml', ''));
  } catch (error: any) {
    console.error('   ❌ Cannot read skills directory:', error.message);
    console.error('   Please create a "skills/" directory with Skill YAML files');
    console.error('');
    console.error('   Example: skills/test_form.yaml');
    process.exit(1);
  }

  if (skillFiles.length === 0) {
    console.error('   ❌ No Skills found in skills/ directory');
    console.error('');
    console.error('   Create a Skill YAML file, for example:');
    console.error('');
    console.error('   skills/my_skill.yaml:');
    console.error('     name: my_skill');
    console.error('     goal: Fill in the form and submit');
    console.error('     page_hints:');
    console.error('       url_pattern: https://example.com/*');
    console.error('     constraints: {}');
    console.error('');
    console.error('   See doc/arch&plan/v0.7.0_implementation_plan.md for details');
    process.exit(1);
  }

  skillFiles.forEach((skill, idx) => {
    console.log(`   ${idx + 1}. ${skill}`);
  });
  console.log();

  // Step 6: Let user select a Skill
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  let selectedSkillName: string | null = null;

  try {
    const answer = await rl.question('Select a Skill to execute (enter number or name): ');
    rl.close();

    // Parse user input
    const trimmed = answer.trim();
    if (/^\d+$/.test(trimmed)) {
      const idx = parseInt(trimmed, 10) - 1;
      if (idx >= 0 && idx < skillFiles.length) {
        selectedSkillName = skillFiles[idx];
      } else {
        console.error('❌ Invalid number');
        process.exit(1);
      }
    } else if (skillFiles.includes(trimmed)) {
      selectedSkillName = trimmed;
    } else {
      console.error('❌ Skill not found:', trimmed);
      process.exit(1);
    }
  } catch (error: any) {
    rl.close();
    console.error('❌ Input error:', error.message);
    process.exit(1);
  }

  console.log();
  console.log('='.repeat(70));
  console.log(`Executing Skill: ${selectedSkillName}`);
  console.log('='.repeat(70));
  console.log();

  // Step 7: Load the Skill
  console.log(`📖 Loading Skill definition...`);
  let skillDef;
  try {
    skillDef = await loadSkill(selectedSkillName);
    console.log('   ✓ Skill loaded');
    console.log(`   Name: ${skillDef.name}`);
    console.log(`   Goal: ${skillDef.goal}`);
    console.log(`   URL Pattern: ${skillDef.page_hints.url_pattern}`);
    if (skillDef.page_hints.key_elements) {
      console.log(`   Key Elements: ${skillDef.page_hints.key_elements.length}`);
    }
  } catch (error: any) {
    console.error('❌ Failed to load Skill:', error.message);
    process.exit(1);
  }
  console.log();

  // Step 8: Execute the Skill
  console.log('🚀 Executing Skill...');
  console.log('   (This may take a while depending on the task complexity)');
  console.log();

  let result;
  try {
    result = await executeSkill(skillDef, { llm, registry }, { maxRounds: 20 });
  } catch (error: any) {
    console.error('❌ Execution failed:', error.message);
    if (error.stack) {
      console.error('');
      console.error('Stack trace:');
      console.error(error.stack);
    }
    process.exit(1);
  }

  // Step 9: Display results
  console.log();
  console.log('='.repeat(70));
  console.log('Execution Result');
  console.log('='.repeat(70));
  console.log();
  console.log('Status:', result.success ? '✅ SUCCESS' : '❌ FAILED');
  console.log('Reason:', result.reason);
  console.log('Rounds:', result.rounds);
  console.log('History entries:', result.history.length);

  if (result.error) {
    console.log();
    console.log('Error:', result.error);
  }

  if (result.history.length > 0) {
    console.log();
    console.log('Execution History:');
    console.log('-'.repeat(70));
    result.history.forEach((step, idx) => {
      console.log(`${idx + 1}. Round ${step.round} (${new Date(step.timestamp).toLocaleTimeString()})`);
      console.log(`   URL: ${step.pageUrl}`);
      console.log(`   Action: ${step.decision.toolName}`);
      console.log(`   Args:`, JSON.stringify(step.decision.args, null, 2).split('\n').map(line => `     ${line}`).join('\n').trim());
      console.log(`   Result: ${step.result.success ? '✅ Success' : '❌ Failed'}`);
      if (step.result.error) {
        console.log(`   Error: ${step.result.error}`);
      }
      if (step.decision.reasoning) {
        console.log(`   Reasoning: ${step.decision.reasoning}`);
      }
      console.log();
    });
  }

  console.log('='.repeat(70));
  console.log(result.success ? '✅ Skill execution completed successfully' : '❌ Skill execution failed');
  console.log('='.repeat(70));

  process.exit(result.success ? 0 : 1);
}

main().catch((err) => {
  console.error('❌ Startup failed:', err instanceof Error ? err.message : err);
  if (err instanceof Error && err.stack) {
    console.error('');
    console.error('Stack trace:');
    console.error(err.stack);
  }
  process.exit(1);
});
