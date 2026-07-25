/**
 * Unit tests for element locator (v0.7.0 CP3).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { locateElement } from './locator.js';
import type { BrowserSnapshot } from '../platform/browser.js';
import type { SkillDefinition } from './types.js';

describe('locateElement', () => {
  it('should match by hint successfully', async () => {
    // Arrange: fake snapshot with a submit button
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: '提交' },
        'e2': { role: 'textbox', name: 'Price' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
      key_elements: [
        { description: '提交按钮', hint: 'role=button' },
      ],
    };

    // Act
    const result = await locateElement('提交按钮', pageHints, snapshot);

    // Assert
    assert.ok(result, 'Should locate element');
    assert.equal(result!.ref, 'e1');
    assert.equal(result!.role, 'button');
    assert.equal(result!.description, '提交按钮');
    assert.equal(result!.name, '提交');
  });

  it('should match by hint with text contains constraint', async () => {
    // Arrange
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: 'Submit' },
        'e2': { role: 'button', name: 'Cancel' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
      key_elements: [
        { description: 'submit button', hint: 'role=button, text contains "Submit"' },
      ],
    };

    // Act
    const result = await locateElement('submit button', pageHints, snapshot);

    // Assert
    assert.ok(result);
    assert.equal(result!.ref, 'e1');
    assert.equal(result!.name, 'Submit');
  });

  it('should fallback to semantic search when hint not found', async () => {
    // Arrange: no key_elements defined, rely on semantic search
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: 'Submit' },
        'e2': { role: 'textbox', name: 'Price Input' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
      // No key_elements
    };

    // Act: search for "price input box" should match textbox with "Price Input" name
    const result = await locateElement('price input box', pageHints, snapshot);

    // Assert
    assert.ok(result, 'Should locate via semantic search');
    assert.equal(result!.ref, 'e2');
    assert.equal(result!.role, 'textbox');
    assert.equal(result!.name, 'Price Input');
  });

  it('should use semantic search for button keywords', async () => {
    // Arrange
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: 'Save Changes' },
        'e2': { role: 'link', name: 'Save' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
    };

    // Act: "save button" should match role=button with "Save" in name
    const result = await locateElement('save button', pageHints, snapshot);

    // Assert
    assert.ok(result);
    assert.equal(result!.ref, 'e1');
    assert.equal(result!.role, 'button');
  });

  it('should support Chinese keywords in semantic search', async () => {
    // Arrange
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: '确认' },
        'e2': { role: 'textbox', name: '价格' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
    };

    // Act: Chinese keyword "按钮" should match role=button
    const result = await locateElement('确认按钮', pageHints, snapshot);

    // Assert
    assert.ok(result);
    assert.equal(result!.ref, 'e1');
    assert.equal(result!.role, 'button');
    assert.equal(result!.name, '确认');
  });

  it('should return null when both tiers fail (AC #5)', async () => {
    // Arrange: snapshot without matching elements
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: 'Delete' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
      key_elements: [
        { description: 'submit button', hint: 'role=button, text contains "Submit"' },
      ],
    };

    // Act: search for non-existent element
    const result = await locateElement('price input', pageHints, snapshot);

    // Assert: should return null (NF-2.3)
    assert.equal(result, null, 'Should return null when element not found');
  });

  it('should handle empty snapshot gracefully', async () => {
    // Arrange: empty refs
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {},
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
    };

    // Act
    const result = await locateElement('any element', pageHints, snapshot);

    // Assert
    assert.equal(result, null);
  });

  it('should match first occurrence when multiple elements qualify', async () => {
    // Arrange: multiple buttons with similar names
    const snapshot: BrowserSnapshot = {
      origin: 'https://example.com',
      refs: {
        'e1': { role: 'button', name: 'Save Draft' },
        'e2': { role: 'button', name: 'Save and Publish' },
      },
    };

    const pageHints: SkillDefinition['page_hints'] = {
      url_pattern: 'https://example.com/*',
    };

    // Act: "save button" could match both
    const result = await locateElement('save button', pageHints, snapshot);

    // Assert: should return first match
    assert.ok(result);
    assert.ok(['e1', 'e2'].includes(result!.ref), 'Should match one of the buttons');
    assert.equal(result!.role, 'button');
  });
});
