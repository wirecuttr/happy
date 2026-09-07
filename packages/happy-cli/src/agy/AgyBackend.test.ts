import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

import { AgyBackend, type SpawnFn } from './AgyBackend';
import type { AgentMessage } from '@/agent/core/AgentBackend';

function makeFakeChild() {
  const stdout = new EventEmitter() as EventEmitter & { setEncoding: (encoding: string) => void };
  const stderr = new EventEmitter() as EventEmitter & { setEncoding: (encoding: string) => void };
  stdout.setEncoding = () => {};
  stderr.setEncoding = () => {};

  const child = new EventEmitter() as EventEmitter & {
    stdout: typeof stdout;
    stderr: typeof stderr;
    kill: (signal?: string) => boolean;
  };
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = vi.fn(() => true);
  return { child, stdout, stderr };
}

function emitJson(stdout: EventEmitter, event: unknown): void {
  stdout.emit('data', JSON.stringify(event) + '\n');
}

function finishSuccess(
  child: EventEmitter,
  stdout: EventEmitter,
  conversationId: string,
  response: string = '',
): void {
  emitJson(stdout, {
    event: 'result',
    result: {
      conversation_id: conversationId,
      status: 'SUCCESS',
      response,
    },
  });
  child.emit('close', 0);
}

describe('AgyBackend', () => {
  it('parses chunked stream-json, streams response deltas, and pins the exact conversation ID', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const pinned: string[] = [];
    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
      onConversationId: (id) => pinned.push(id),
    });
    const messages: AgentMessage[] = [];
    backend.onMessage((message) => messages.push(message));

    const turn = backend.sendPrompt('/work', 'hi');
    const init = JSON.stringify({ event: 'init', conversation_id: 'cid-1', init: { model: 'gemini-3.6-flash' } }) + '\n';
    stdout.emit('data', init.slice(0, 19));
    stdout.emit('data', init.slice(19));
    emitJson(stdout, {
      event: 'step_update',
      step_update: {
        conversation_id: 'cid-1',
        step_type: 'agent_response',
        text_delta: 'Hello ',
      },
    });
    emitJson(stdout, {
      event: 'step_update',
      step_update: {
        conversation_id: 'cid-1',
        step_type: 'agent_response',
        text_delta: 'world',
      },
    });
    finishSuccess(child, stdout, 'cid-1', 'Hello world');

    await expect(turn).resolves.toBeUndefined();
    expect(pinned).toEqual(['cid-1']);
    expect(messages.filter((message) => message.type === 'model-output')).toEqual([
      { type: 'model-output', textDelta: 'Hello ' },
      { type: 'model-output', textDelta: 'world' },
    ]);
    expect(messages.at(-1)).toMatchObject({ type: 'status', status: 'idle' });

    const args = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as string[];
    const spawnOptions = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][2];
    expect(args.slice(0, 2)).toEqual(['--output-format', 'stream-json']);
    expect(spawnOptions.stdio).toEqual(['ignore', 'pipe', 'pipe']);
  });

  it('uses the result response when no incremental response events were emitted', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });
    const messages: AgentMessage[] = [];
    backend.onMessage((message) => messages.push(message));

    const turn = backend.sendPrompt('/work', 'hi');
    emitJson(stdout, { event: 'init', conversation_id: 'cid-result' });
    finishSuccess(child, stdout, 'cid-result', 'final response\n');
    await turn;

    expect(messages.filter((message) => message.type === 'model-output')).toEqual([
      { type: 'model-output', textDelta: 'final response\n' },
    ]);
  });

  it('passes add-dirs, model, and effort through to Agy', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });
    backend.setModel('gemini-3.1-pro');
    backend.setEffort('low');

    const turn = backend.sendPrompt('/work', 'hi', { extraAddDirs: ['/cache/session-1'] });
    finishSuccess(child, stdout, 'cid-options');
    await turn;

    const args = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as string[];
    const addDirs = args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : []);
    expect(addDirs).toEqual(['/work', '/cache/session-1']);
    expect(args[args.indexOf('--model') + 1]).toBe('gemini-3.1-pro');
    expect(args[args.indexOf('--effort') + 1]).toBe('low');
  });

  it('resumes the stream-reported conversation on later turns', async () => {
    const calls: string[][] = [];
    let current = makeFakeChild();
    const spawnFn = vi.fn((_bin: string, args: string[]) => {
      calls.push(args);
      return current.child;
    }) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });

    const first = backend.sendPrompt('/work', 'first');
    finishSuccess(current.child, current.stdout, 'cid-resume');
    await first;

    current = makeFakeChild();
    const second = backend.sendPrompt('/work', 'second');
    finishSuccess(current.child, current.stdout, 'cid-resume');
    await second;

    expect(calls[0]).not.toContain('--conversation');
    const index = calls[1].indexOf('--conversation');
    expect(calls[1][index + 1]).toBe('cid-resume');
  });

  it('self-heals a stale seeded ID from the authoritative init event', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const pinned: string[] = [];
    const backend = new AgyBackend({
      cwd: '/work',
      permissionMode: 'default',
      spawnFn,
      initialConversationId: 'dead-id',
      onConversationId: (id) => pinned.push(id),
    });

    const turn = backend.sendPrompt('/work', 'hi');
    emitJson(stdout, { event: 'init', conversation_id: 'fresh-id' });
    finishSuccess(child, stdout, 'fresh-id');
    await turn;

    const args = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1] as string[];
    expect(args[args.indexOf('--conversation') + 1]).toBe('dead-id');
    expect(pinned).toEqual(['fresh-id']);
  });

  it('rejects successful exits that violate the stream-json contract', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });
    const messages: AgentMessage[] = [];
    backend.onMessage((message) => messages.push(message));

    const turn = backend.sendPrompt('/work', 'hi');
    stdout.emit('data', 'plain text from an incompatible CLI');
    child.emit('close', 0);

    await expect(turn).rejects.toThrow(/happy agy doctor/);
    expect(messages.at(-1)).toMatchObject({ type: 'status', status: 'error' });
  });

  it('uses a failed result as an error even when Agy exits zero', async () => {
    const { child, stdout } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });

    const turn = backend.sendPrompt('/work', 'hi');
    emitJson(stdout, {
      event: 'result',
      result: {
        conversation_id: 'cid-failed',
        status: 'FAILED',
        error: 'model unavailable',
      },
    });
    child.emit('close', 0);

    await expect(turn).rejects.toThrow(/model unavailable/);
  });

  it('emits only one error when spawn error is followed by close', async () => {
    const { child } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });
    const messages: AgentMessage[] = [];
    backend.onMessage((message) => messages.push(message));

    const turn = backend.sendPrompt('/work', 'hi');
    child.emit('error', new Error('spawn ENOENT'));
    child.emit('close', null);

    await expect(turn).rejects.toThrow(/ENOENT/);
    expect(messages.filter((message) => message.type === 'status' && message.status === 'error')).toHaveLength(1);
  });

  it('cancel kills the running process', async () => {
    const { child } = makeFakeChild();
    const spawnFn = vi.fn(() => child) as unknown as SpawnFn;
    const backend = new AgyBackend({ cwd: '/work', permissionMode: 'default', spawnFn });

    const turn = backend.sendPrompt('/work', 'hi');
    await backend.cancel();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');

    child.emit('close', null);
    await expect(turn).rejects.toThrow();
  });
});
