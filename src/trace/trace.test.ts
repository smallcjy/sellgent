import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryTraceSink,
  NoopTraceSink,
  safeEmit,
} from './sinks.js';
import { TraceEmitter } from './emitter.js';
import { digestInstruction, redactTraceEvent, MAX_DIGEST } from './redact.js';
import type { TraceEvent, TraceSink } from './types.js';

/** 构造一个最小信封的 trace 事件（测试用）。 */
function ev(partial: Partial<TraceEvent> & { type: TraceEvent['type'] }): TraceEvent {
  return { seq: 0, ts: '2026-06-22T00:00:00.000Z', ...partial } as TraceEvent;
}

test('NoopTraceSink: emit 后无任何收集 / 副作用', () => {
  const sink = new NoopTraceSink();
  // emit 不抛、无返回、无可观测状态。
  assert.equal(
    sink.emit(ev({ type: 'turn_start', instructionDigest: 'x' })),
    undefined,
  );
});

test('MemoryTraceSink: emit 顺序进 events，每条过 redact', () => {
  const sink = new MemoryTraceSink();
  sink.emit(ev({ type: 'turn_start', instructionDigest: 'hello' }));
  sink.emit(ev({ type: 'turn_stop', stopReason: 'completed' }));
  assert.equal(sink.events.length, 2);
  assert.equal(sink.events[0].type, 'turn_start');
  assert.equal(sink.events[1].type, 'turn_stop');
});

test('safeEmit: sink 正常 → 透传 emit', () => {
  const sink = new MemoryTraceSink();
  safeEmit(sink, ev({ type: 'turn_stop', stopReason: 'completed' }));
  assert.equal(sink.events.length, 1);
});

test('safeEmit: sink 抛错 → 吞掉 + 调 onFailNotice、不冒泡', () => {
  const throwing: TraceSink = {
    emit() {
      throw new Error('sink boom');
    },
  };
  let notice = '';
  // 关键：不抛出（绝不冒泡到控制流）。
  assert.doesNotThrow(() =>
    safeEmit(throwing, ev({ type: 'turn_stop', stopReason: 'completed' }), (m) => {
      notice = m;
    }),
  );
  assert.match(notice, /trace sink failed/);
});

test('safeEmit: onFailNotice 自身抛错也被吞（兜底通知绝不污染控制流）', () => {
  const throwing: TraceSink = {
    emit() {
      throw new Error('sink boom');
    },
  };
  assert.doesNotThrow(() =>
    safeEmit(throwing, ev({ type: 'turn_stop', stopReason: 'completed' }), () => {
      throw new Error('notice boom');
    }),
  );
});

test('digestInstruction: returns a non-reversible stable digest', () => {
  const secret = 'password=known-secret-value';
  const digest = digestInstruction(secret);
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(digest, digestInstruction(secret));
  assert.doesNotMatch(digest, /known-secret-value|password/);
});

test('redactTraceEvent: 当前所有变体无凭证面（恒等返回）', () => {
  const e = ev({ type: 'turn_start', instructionDigest: 'safe' });
  assert.deepEqual(redactTraceEvent(e), e);
});

test('TraceEmitter: 补单调 seq + ts，经 safeEmit 发出', () => {
  const sink = new MemoryTraceSink();
  const emitter = new TraceEmitter(sink);
  emitter.emit({ type: 'turn_start', instructionDigest: 'a' });
  emitter.emit({ type: 'llm_call', round: 1, trimmed: false, retried: false });
  emitter.emit({ type: 'turn_stop', stopReason: 'completed' });
  assert.deepEqual(
    sink.events.map((e) => e.seq),
    [0, 1, 2],
  );
  assert.ok(sink.events.every((e) => typeof e.ts === 'string' && e.ts.length > 0));
});

test('TraceEmitter: sink 抛错时 emit 不冒泡（fail-safe），seq 仍前进', () => {
  let notice = '';
  const throwing: TraceSink = {
    emit() {
      throw new Error('boom');
    },
  };
  const emitter = new TraceEmitter(throwing, (m) => {
    notice = m;
  });
  assert.doesNotThrow(() => emitter.emit({ type: 'turn_stop', stopReason: 'error' }));
  assert.match(notice, /trace sink failed/);
});

test('TraceEvent 封闭 union：switch 编译期穷尽（never 检查）', () => {
  // 这是一个编译期断言：若 union 新增变体而此 switch 未处理，下面的 never 赋值会报错。
  function exhaustive(e: TraceEvent): string {
    switch (e.type) {
      case 'turn_start':
        return e.instructionDigest;
      case 'llm_call':
        return `${e.round}`;
      case 'tool_dispatch':
        return e.toolName;
      case 'gate_decision':
        return e.decision;
      case 'turn_stop':
        return e.stopReason;
      case 'browser_session':
        return e.state;
      case 'human_intervention':
        return e.event;
      case 'browser_action_terminal':
        return e.status;
      case 'skill_authoring':
        return e.event;
      case 'rollback_summary':
        return `${e.rolledback}`;
      default: {
        const _never: never = e;
        return _never;
      }
    }
  }
  assert.equal(
    exhaustive(ev({ type: 'turn_start', instructionDigest: 'd' })),
    'd',
  );
});

test('凭证不入 trace：含各事件的序列序列化后无明文 Key / .env 值', () => {
  const sink = new MemoryTraceSink();
  const emitter = new TraceEmitter(sink);
  // 指令里混入「像凭证」的内容——digest 截断 + payload 收窄保证不落全文。
  emitter.emit({
    type: 'turn_start',
    instructionDigest: digestInstruction('set price for SKU12345'),
  });
  emitter.emit({ type: 'llm_call', round: 1, trimmed: false, retried: true });
  emitter.emit({ type: 'tool_dispatch', toolName: 'update_price', kind: 'write' });
  emitter.emit({
    type: 'gate_decision',
    toolName: 'update_price',
    effectiveRisk: 'high',
    decision: 'double_confirm',
    sensitive: true,
    executed: false,
  });
  emitter.emit({ type: 'turn_stop', stopReason: 'completed' });
  const serialized = JSON.stringify(sink.events);
  // trace 字段全是枚举/数值/工具名/摘要——结构上不含任何 API key 形态的字符串。
  assert.doesNotMatch(serialized, /sk-[A-Za-z0-9]/);
  assert.doesNotMatch(serialized, /LLM_API_KEY/);
});
