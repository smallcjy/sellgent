import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { locateElement } from './locator.js';
import type { BrowserSnapshot } from '../platform/browser.js';
import type { SkillDefinition } from './types.js';

const hints: SkillDefinition['page_hints'] = { url_pattern: 'https://example.com/*' };
const locate = (action: 'click' | 'fill', description: string, snapshot: BrowserSnapshot, pageHints = hints) =>
  locateElement({ action, description, pageHints, snapshot });

describe('locateElement', () => {
  it('uses a unique action-compatible hint match', async () => {
    const result = await locate('click', '提交按钮', {
      origin: 'https://example.com', refs: { e1: { role: 'button', name: '提交' } },
    }, { ...hints, key_elements: [{ description: '提交按钮', hint: 'role=button' }] });
    assert.equal(result.status, 'found');
    assert.equal(result.strategy, 'hint');
    assert.equal(result.element.ref, 'e1');
  });

  it('locates the unique Baidu-shaped textbox for a Chinese search-field intent', async () => {
    const result = await locate('fill', '百度首页的搜索框', {
      origin: 'https://www.baidu.com', refs: { e35: { role: 'textbox', name: '侯明昊红发王子造型' } },
    });
    assert.equal(result.status, 'found');
    assert.equal(result.element.ref, 'e35');
    assert.equal(result.element.role, 'textbox');
  });

  it('supports English search field names and searchbox roles', async () => {
    const result = await locate('fill', 'search field', {
      origin: 'https://example.com', refs: { e1: { role: 'searchbox', name: 'Search' } },
    });
    assert.equal(result.status, 'found');
    assert.equal(result.element.ref, 'e1');
  });

  it('supports comboboxes as search-field candidates', async () => {
    const result = await locate('fill', '搜索输入框', {
      origin: 'https://example.com', refs: { e1: { role: 'combobox', name: 'Search products' } },
    });
    assert.equal(result.status, 'found');
    assert.equal(result.element.ref, 'e1');
  });

  it('uses semantic evidence to choose a named control', async () => {
    const result = await locate('click', 'save button', {
      origin: 'https://example.com', refs: {
        e1: { role: 'button', name: 'Save changes' }, e2: { role: 'button', name: 'Cancel' },
      },
    });
    assert.equal(result.status, 'found');
    assert.equal(result.element.ref, 'e1');
  });

  it('does not select an action-incompatible element', async () => {
    const result = await locate('fill', 'email input', {
      origin: 'https://example.com', refs: {
        e1: { role: 'link', name: 'Email' }, e2: { role: 'textbox', name: 'Email address' },
      },
    });
    assert.equal(result.status, 'found');
    assert.equal(result.element.ref, 'e2');
  });

  it('returns ambiguous rather than selecting the first equivalent candidate', async () => {
    const result = await locate('click', 'save button', {
      origin: 'https://example.com', refs: {
        e1: { role: 'button', name: 'Save draft' }, e2: { role: 'button', name: 'Save and publish' },
      },
    });
    assert.equal(result.status, 'ambiguous');
    assert.equal(result.candidates.length, 2);
  });

  it('does not use a weak role-only hint when multiple targets match', async () => {
    const result = await locate('click', '提交按钮', {
      origin: 'https://example.com', refs: {
        e1: { role: 'button', name: '确认' }, e2: { role: 'button', name: '取消' },
      },
    }, { ...hints, key_elements: [{ description: '提交按钮', hint: 'role=button' }] });
    assert.equal(result.status, 'ambiguous');
  });

  it('returns no match when text evidence does not identify one of several fields', async () => {
    const result = await locate('fill', 'price input', {
      origin: 'https://example.com', refs: {
        e1: { role: 'textbox', name: 'Email address' }, e2: { role: 'textbox', name: 'Password' },
      },
    });
    assert.deepEqual(result, { status: 'not_found', reason: 'no_semantic_match' });
  });

  it('handles an empty snapshot safely', async () => {
    const result = await locate('fill', 'search input', { origin: 'https://example.com', refs: {} });
    assert.deepEqual(result, { status: 'not_found', reason: 'empty_snapshot' });
  });
});
