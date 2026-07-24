// browserExec unit tests (v0.6.0) — injected stub spawn, no real npx execution
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import type { ChildProcess } from 'child_process';
import { EventEmitter } from 'node:events';
import { browserExec, type SpawnFunction } from './browserExec.js';
import type { BrowserResult, BrowserSnapshot } from './browser.js';

/**
 * Create a fake ChildProcess that emits scripted stdout/stderr and close events.
 */
function createFakeChild(): ChildProcess & { triggerStdout: (data: string) => void; triggerClose: (code: number | null) => void; triggerError: (err: Error) => void } {
  const child = new EventEmitter() as any;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  child.triggerStdout = (data: string) => {
    child.stdout.emit('data', Buffer.from(data));
  };

  child.triggerClose = (code: number | null) => {
    child.emit('close', code);
  };

  child.triggerError = (err: Error) => {
    child.emit('error', err);
  };

  return child;
}

/**
 * Stub spawn: returns success { success: true, data: {} }
 */
function fakeSpawnSuccess(): SpawnFunction {
  return (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    // Emit JSON output after a tick
    setImmediate(() => {
      child.triggerStdout(JSON.stringify({ success: true, data: {} }));
      child.triggerClose(0);
    });
    return child;
  };
}

/**
 * Stub spawn: returns valid BrowserSnapshot JSON
 */
function fakeSpawnSnapshot(): SpawnFunction {
  return (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    setImmediate(() => {
      const snapshot: BrowserResult = {
        success: true,
        data: {
          url: 'https://example.com',
          title: 'Example Page',
          nodes: [
            { ref: 'e1', role: 'button', name: 'Submit' },
            { ref: 'e2', role: 'textbox', name: 'Username', value: '' },
          ],
        } as BrowserSnapshot,
      };
      child.triggerStdout(JSON.stringify(snapshot));
      child.triggerClose(0);
    });
    return child;
  };
}

/**
 * Stub spawn: returns invalid JSON string
 */
function fakeSpawnInvalidJson(): SpawnFunction {
  return (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    setImmediate(() => {
      child.triggerStdout('invalid{json');
      child.triggerClose(0);
    });
    return child;
  };
}

/**
 * Stub spawn: simulates timeout by not emitting any output and timing out
 */
function fakeSpawnTimeout(): SpawnFunction {
  return (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    // Simulate timeout: spawn with timeout option kills the process,
    // which triggers close with null or a signal-based exit code
    setTimeout(() => {
      // When spawn times out, it triggers close(null) or close with SIGTERM
      child.triggerClose(null);
    }, options?.timeout || 100);
    return child;
  };
}

/**
 * Stub spawn: calls close(1) with stderr error
 */
function fakeSpawnExitError(): SpawnFunction {
  return (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    setImmediate(() => {
      child.stderr?.emit('data', Buffer.from('Browser command failed: element not found'));
      child.triggerClose(1);
    });
    return child;
  };
}

/**
 * Stub spawn: captures command arguments for assertion
 */
function fakeSpawnCapture(capturedArgs: { cmd: string; args: string[] }[]): SpawnFunction {
  return (cmd: string, args: string[], options?: any) => {
    capturedArgs.push({ cmd, args });
    const child = createFakeChild();
    setImmediate(() => {
      child.triggerStdout(JSON.stringify({ success: true, data: {} }));
      child.triggerClose(0);
    });
    return child;
  };
}

test('browserExec - success case (B-01)', async () => {
  const result = await browserExec('open', ['https://example.com'], {
    spawnFn: fakeSpawnSuccess(),
  });

  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(result.data, {});
});

test('browserExec - snapshot JSON parsed correctly (B-02)', async () => {
  const result = await browserExec('snapshot', [], {
    spawnFn: fakeSpawnSnapshot(),
  });

  assert.strictEqual(result.success, true);
  assert.ok(result.data);
  assert.strictEqual(result.data.url, 'https://example.com');
  assert.strictEqual(result.data.title, 'Example Page');
  assert.strictEqual(result.data.nodes.length, 2);
  assert.strictEqual(result.data.nodes[0].ref, 'e1');
  assert.strictEqual(result.data.nodes[0].role, 'button');
  assert.strictEqual(result.data.nodes[0].name, 'Submit');
});

test('browserExec - invalid JSON throws error (B-03)', async () => {
  await assert.rejects(
    async () => {
      await browserExec('snapshot', [], {
        spawnFn: fakeSpawnInvalidJson(),
      });
    },
    {
      name: 'Error',
      message: /Failed to parse browser output/,
    },
  );
});

test('browserExec - timeout triggers rejection (NF-4.1)', async () => {
  await assert.rejects(
    async () => {
      await browserExec('open', ['https://slow.example.com'], {
        timeout: 100,
        spawnFn: fakeSpawnTimeout(),
      });
    },
    {
      name: 'Error',
      message: /Browser command failed \(exit null\)/,
    },
  );
});

test('browserExec - non-zero exit code triggers rejection', async () => {
  await assert.rejects(
    async () => {
      await browserExec('click', ['e123'], {
        spawnFn: fakeSpawnExitError(),
      });
    },
    {
      name: 'Error',
      message: /Browser command failed \(exit 1\)/,
    },
  );
});

test('browserExec - command construction includes required args', async () => {
  const captured: { cmd: string; args: string[] }[] = [];

  await browserExec('open', ['https://example.com'], {
    sessionName: 'test-session',
    headless: true,
    engine: 'firefox',
    spawnFn: fakeSpawnCapture(captured),
  });

  assert.strictEqual(captured.length, 1);
  assert.strictEqual(captured[0].cmd, 'npx');

  const args = captured[0].args;
  assert.ok(args.includes('-y'), 'Should include -y flag');
  assert.ok(args.includes('agent-browser@latest'), 'Should include agent-browser@latest');
  assert.ok(args.includes('--json'), 'Should include --json flag');
  assert.ok(args.includes('--engine'), 'Should include --engine flag');
  assert.ok(args.includes('firefox'), 'Should include firefox engine');
  assert.ok(args.includes('--headless'), 'Should include --headless flag');
  assert.ok(args.includes('--session'), 'Should include --session flag');
  assert.ok(args.includes('test-session'), 'Should include session name');
  assert.ok(args.includes('--restore'), 'Should include --restore flag');
  assert.ok(args.includes('open'), 'Should include command');
  assert.ok(args.includes('https://example.com'), 'Should include URL argument');
});

test('browserExec - session args only added when sessionName provided', async () => {
  const captured: { cmd: string; args: string[] }[] = [];

  await browserExec('snapshot', [], {
    spawnFn: fakeSpawnCapture(captured),
  });

  const args = captured[0].args;
  assert.ok(!args.includes('--session'), 'Should not include --session when sessionName omitted');
  assert.ok(!args.includes('--restore'), 'Should not include --restore when sessionName omitted');
});

test('browserExec - headless flag only added when true', async () => {
  const captured: { cmd: string; args: string[] }[] = [];

  await browserExec('open', ['https://example.com'], {
    headless: false,
    spawnFn: fakeSpawnCapture(captured),
  });

  const args = captured[0].args;
  assert.ok(!args.includes('--headless'), 'Should not include --headless when false');
});

test('browserExec - default engine is chromium', async () => {
  const captured: { cmd: string; args: string[] }[] = [];

  await browserExec('open', ['https://example.com'], {
    spawnFn: fakeSpawnCapture(captured),
  });

  const args = captured[0].args;
  const engineIndex = args.indexOf('--engine');
  assert.ok(engineIndex !== -1, 'Should include --engine flag');
  assert.strictEqual(args[engineIndex + 1], 'chromium', 'Default engine should be chromium');
});

test('browserExec - default timeout is 30000ms', async () => {
  const captured: { cmd: string; args: string[]; options: any }[] = [];

  const captureFn: SpawnFunction = (cmd: string, args: string[], options?: any) => {
    captured.push({ cmd, args, options });
    const child = createFakeChild();
    setImmediate(() => {
      child.triggerStdout(JSON.stringify({ success: true, data: {} }));
      child.triggerClose(0);
    });
    return child;
  };

  await browserExec('open', ['https://example.com'], {
    spawnFn: captureFn,
  });

  assert.strictEqual(captured[0].options.timeout, 30000, 'Default timeout should be 30000ms');
});

test('browserExec - stdout collected across multiple chunks', async () => {
  const spawnFn: SpawnFunction = (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    setImmediate(() => {
      // Emit JSON in two chunks
      child.triggerStdout('{"success":');
      child.triggerStdout('true,"data":{}}');
      child.triggerClose(0);
    });
    return child;
  };

  const result = await browserExec('close', [], { spawnFn });

  assert.strictEqual(result.success, true);
  assert.deepStrictEqual(result.data, {});
});

test('browserExec - spawn error triggers rejection', async () => {
  const spawnFn: SpawnFunction = (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    setImmediate(() => {
      child.triggerError(new Error('npx not found'));
    });
    return child;
  };

  await assert.rejects(
    async () => {
      await browserExec('open', ['https://example.com'], { spawnFn });
    },
    {
      name: 'Error',
      message: /Browser command spawn failed: npx not found/,
    },
  );
});

test('browserExec - error sanitization redacts credentials', async () => {
  const spawnFn: SpawnFunction = (cmd: string, args: string[], options?: any) => {
    const child = createFakeChild();
    setImmediate(() => {
      child.stderr?.emit('data', Buffer.from('Auth failed: token abc123 password xyz'));
      child.triggerClose(1);
    });
    return child;
  };

  await assert.rejects(
    async () => {
      await browserExec('open', ['https://example.com'], { spawnFn });
    },
    {
      name: 'Error',
      message: /<REDACTED>/,
    },
  );
});
