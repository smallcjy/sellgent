#!/usr/bin/env tsx
/**
 * v0.7.0 Skill 系统功能演示
 *
 * 展示各个组件的独立功能，无需 mock 修改
 */

import { loadSkill } from './src/skill/loader.js';
import { locateElement } from './src/skill/locator.js';
import type { BrowserSnapshot } from './src/platform/browser.js';

console.log('='.repeat(70));
console.log('v0.7.0 Skill System - Component Demonstration');
console.log('='.repeat(70));
console.log();

// Demo 1: Skill Loading
console.log('📄 Demo 1: Skill Definition Loading');
console.log('-'.repeat(70));
try {
  const skill = await loadSkill('test_form');
  console.log('✅ Successfully loaded Skill:');
  console.log('   Name:', skill.name);
  console.log('   Goal:', skill.goal);
  console.log('   URL Pattern:', skill.page_hints.url_pattern);
  console.log('   Key Elements:', skill.page_hints.key_elements?.length || 0);
  if (skill.page_hints.key_elements) {
    skill.page_hints.key_elements.forEach((elem, idx) => {
      console.log(`     ${idx + 1}. ${elem.description}: ${elem.hint}`);
    });
  }
  console.log('   Constraints:');
  console.log('     - Require confirmation:', skill.constraints.require_confirmation?.join(', ') || 'none');
  console.log('     - Forbidden actions:', skill.constraints.forbidden_actions?.join(', ') || 'none');
} catch (error: any) {
  console.error('❌ Failed:', error.message);
}
console.log();

// Demo 2: Element Location Strategy
console.log('📍 Demo 2: Element Location Strategy');
console.log('-'.repeat(70));

// Create a mock browser snapshot
const mockSnapshot: BrowserSnapshot = {
  url: 'https://example.com/products/new',
  title: 'Add Product',
  refs: {
    'e1': {
      ref: 'e1',
      role: 'textbox',
      name: 'Price',
    },
    'e2': {
      ref: 'e2',
      role: 'textbox',
      name: '价格输入框',
    },
    'e3': {
      ref: 'e3',
      role: 'button',
      name: 'Submit',
    },
  },
};

const pageHints = {
  url_pattern: 'https://example.com/products/*',
  key_elements: [
    {
      description: 'price input',
      hint: 'role=textbox, text contains "Price"',
    },
  ],
};

// Test 1: Hint matching
console.log('Test 1: Hint matching (using page_hints)');
const element1 = await locateElement({ action: 'fill', description: 'price input', pageHints, snapshot: mockSnapshot });
if (element1) {
  console.log('   ✅ Found element:', {
    ref: element1.ref,
    role: element1.role,
    name: element1.name,
  });
} else {
  console.log('   ❌ Element not found');
}

// Test 2: Semantic search (Chinese keywords)
console.log('Test 2: Semantic search fallback (Chinese keywords)');
const element2 = await locateElement({ action: 'fill', description: '价格输入框', pageHints: { url_pattern: '*' }, snapshot: mockSnapshot });
if (element2) {
  console.log('   ✅ Found element:', {
    ref: element2.ref,
    role: element2.role,
    name: element2.name,
  });
} else {
  console.log('   ❌ Element not found');
}

// Test 3: Semantic search (English keywords)
console.log('Test 3: Semantic search fallback (English button keyword)');
const element3 = await locateElement({ action: 'click', description: 'submit button', pageHints: { url_pattern: '*' }, snapshot: mockSnapshot });
if (element3) {
  console.log('   ✅ Found element:', {
    ref: element3.ref,
    role: element3.role,
    name: element3.name,
  });
} else {
  console.log('   ❌ Element not found');
}

// Test 4: Not found
console.log('Test 4: Element not found (returns null)');
const element4 = await locateElement({ action: 'click', description: 'nonexistent element', pageHints: { url_pattern: '*' }, snapshot: mockSnapshot });
if (element4) {
  console.log('   ❌ Should not find element');
} else {
  console.log('   ✅ Correctly returned null (element not found)');
}

console.log();

// Demo 3: Schema Validation
console.log('🔍 Demo 3: Schema Validation');
console.log('-'.repeat(70));
console.log('Test 1: Valid Skill definition');
try {
  const skill = await loadSkill('test_form');
  console.log('   ✅ Schema validation passed');
} catch (error: any) {
  console.error('   ❌ Failed:', error.message);
}

console.log('Test 2: Invalid Skill (missing required field)');
try {
  const { validateSkillDefinition } = await import('./src/skill/schema.js');
  validateSkillDefinition({
    name: 'invalid_skill',
    // missing 'goal' field
    page_hints: { url_pattern: '*' },
    constraints: {},
  });
  console.log('   ❌ Should have thrown validation error');
} catch (error: any) {
  console.log('   ✅ Correctly rejected:', error.issues?.[0]?.message || error.message);
}

console.log('Test 3: Invalid Skill (goal contains step sequence)');
try {
  const { validateSkillDefinition } = await import('./src/skill/schema.js');
  validateSkillDefinition({
    name: 'invalid_skill',
    goal: '第一步：打开页面，第二步：填写表单',
    page_hints: { url_pattern: '*' },
    constraints: {},
  });
  console.log('   ❌ Should have thrown validation error');
} catch (error: any) {
  console.log('   ✅ Correctly rejected:', error.issues?.[0]?.message || error.message);
}

console.log();
console.log('='.repeat(70));
console.log('✅ Demo completed!');
console.log();
console.log('💡 v0.7.0 Key Features:');
console.log('   ✓ Skill definition loading (YAML + Zod schema)');
console.log('   ✓ Two-tier element location (hint matching + semantic search)');
console.log('   ✓ Schema validation (fail-fast on invalid definitions)');
console.log('   ✓ Dynamic decision loop (see tests in src/skill/executor.test.ts)');
console.log('   ✓ Goal achievement checking');
console.log('   ✓ Execution history tracking');
console.log();
console.log('📖 For full details:');
console.log('   - Implementation plan: doc/arch&plan/v0.7.0_implementation_plan.md');
console.log('   - Acceptance report: doc/arch&plan/v0.7.0_acceptance_report.md');
console.log('   - Run tests: npm test -- src/skill/');
console.log();
console.log('⚠️  Note: CLI integration is planned for v0.7.1+');
console.log('   Current CLI (npm start) shows transition message.');
console.log('='.repeat(70));
