#!/usr/bin/env node
/**
 * End-to-end test: verify the model can close a modal using press Escape.
 *
 * Success check:
 * 1. Open a page with a modal
 * 2. Click to open the modal
 * 3. Issue ["press", "Escape"] to close it
 * 4. Verify the status shows the modal was closed
 */

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const testPagePath = join(__dirname, 'pages', 'modal-popup.html');
const sessionName = 'modal-close-test';

async function runCommand(command) {
  return new Promise((resolve, reject) => {
    const proc = spawn('agent-browser', [...command, '--session', sessionName], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    proc.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    proc.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Command failed with code ${code}\n${stderr}`));
      } else {
        resolve(stdout);
      }
    });
  });
}

async function main() {
  console.log('🧪 Testing modal closing with press Escape\n');

  try {
    // Step 1: Open the test page
    console.log('1. Opening test page...');
    await runCommand(['open', `file://${testPagePath}`]);
    console.log('   ✓ Page opened\n');

    // Step 2: Take initial snapshot
    console.log('2. Taking initial snapshot...');
    const snapshot1 = await runCommand(['snapshot', '-i']);
    console.log('   ✓ Snapshot taken');
    console.log('   Found buttons:', snapshot1.includes('Open Modal') ? 'yes' : 'no');
    console.log('');

    // Step 3: Click to open modal (button e4 = "Open Modal (both methods)")
    console.log('3. Opening modal...');
    await runCommand(['click', '@e4']);
    console.log('   ✓ Modal opened\n');

    // Step 4: Verify modal is visible
    console.log('4. Verifying modal is visible...');
    const snapshot2 = await runCommand(['snapshot', '-i']);
    const hasModal = snapshot2.includes('Modal 3');
    console.log(`   Modal visible: ${hasModal ? '✓ yes' : '✗ no'}`);
    if (!hasModal) {
      throw new Error('Modal did not appear after click');
    }
    console.log('');

    // Step 5: Press Escape to close modal
    console.log('5. Pressing Escape to close modal...');
    await runCommand(['press', 'Escape']);
    console.log('   ✓ Escape key pressed\n');

    // Step 6: Check status message
    console.log('6. Checking status message...');
    const status = await runCommand(['get', 'text', '#status']);
    console.log(`   Status: ${status.trim()}`);

    const success = status.includes('was closed successfully');
    console.log(`   Result: ${success ? '✓ PASS' : '✗ FAIL'}\n`);

    // Cleanup
    await runCommand(['close']);

    if (success) {
      console.log('✅ Test passed: press Escape successfully closed the modal');
      process.exit(0);
    } else {
      console.log('❌ Test failed: modal was not closed');
      process.exit(1);
    }

  } catch (error) {
    console.error('\n❌ Test error:', error instanceof Error ? error.message : error);
    try {
      await runCommand(['close']);
    } catch {}
    process.exit(1);
  }
}

main();
