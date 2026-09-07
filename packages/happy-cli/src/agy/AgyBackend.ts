/**
 * Agy AgentBackend implementation.
 *
 * Agy has no ACP transport, so Happy runs one documented print-mode process per
 * turn. stream-json provides both incremental response text and the exact
 * conversation ID used by Agy. Happy therefore never needs to inspect Agy's
 * implementation-private per-workspace cache.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import type { PermissionMode } from '@/api/types';
import type {
  AgentBackend,
  AgentMessage,
  AgentMessageHandler,
  SessionId,
  StartSessionResult,
} from '@/agent/core/AgentBackend';
import { resolveAgyBin, AGY_PRINT_TIMEOUT } from './constants';
import { buildAgyArgs } from './cliArgs';

export type SpawnFn = typeof spawn;

export interface AgyBackendOptions {
  cwd: string;
  permissionMode: PermissionMode;
  model?: string;
  effort?: string | null;
  printTimeout?: string;
  log?: (msg: string) => void;
  spawnFn?: SpawnFn;
  initialConversationId?: string | null;
  onConversationId?: (conversationId: string) => void;
}

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function getConversationId(event: JsonRecord): string | null {
  if (typeof event.conversation_id === 'string' && event.conversation_id) {
    return event.conversation_id;
  }
  for (const key of ['init', 'step_update', 'result']) {
    const nested = asRecord(event[key]);
    if (nested && typeof nested.conversation_id === 'string' && nested.conversation_id) {
      return nested.conversation_id;
    }
  }
  return null;
}

function getResponseDelta(event: JsonRecord): string | null {
  if (event.event !== 'step_update') return null;
  const update = asRecord(event.step_update);
  if (!update || update.step_type !== 'agent_response') return null;
  return typeof update.text_delta === 'string' && update.text_delta.length > 0
    ? update.text_delta
    : null;
}

function getResult(event: JsonRecord): JsonRecord | null {
  return event.event === 'result' ? asRecord(event.result) : null;
}

function parsePrintTimeoutMs(value: string): number {
  const match = /^(\d+)\s*(s|m|h)$/.exec(value.trim());
  if (!match) return 10 * 60_000;
  const amount = Number(match[1]);
  if (match[2] === 'h') return amount * 3_600_000;
  if (match[2] === 'm') return amount * 60_000;
  return amount * 1_000;
}

export class AgyBackend implements AgentBackend {
  private readonly handlers = new Set<AgentMessageHandler>();
  private readonly cwd: string;
  private readonly printTimeout: string;
  private readonly log: (msg: string) => void;
  private readonly spawnFn: SpawnFn;
  private readonly onConversationId?: (conversationId: string) => void;

  private permissionMode: PermissionMode;
  private model?: string;
  private effort: string | null;
  private conversationId: string | null;
  private child: ChildProcess | null = null;

  constructor(opts: AgyBackendOptions) {
    this.cwd = opts.cwd;
    this.permissionMode = opts.permissionMode;
    this.model = opts.model;
    this.effort = opts.effort ?? null;
    this.printTimeout = opts.printTimeout ?? AGY_PRINT_TIMEOUT;
    this.log = opts.log ?? (() => {});
    this.spawnFn = opts.spawnFn ?? spawn;
    this.onConversationId = opts.onConversationId;
    this.conversationId = opts.initialConversationId ?? null;
  }

  setPermissionMode(mode: PermissionMode): void {
    this.permissionMode = mode;
  }

  setModel(model: string | undefined): void {
    this.model = model;
  }

  setEffort(effort: string | null): void {
    this.effort = effort;
  }

  async startSession(): Promise<StartSessionResult> {
    return { sessionId: this.cwd };
  }

  async sendPrompt(
    _sessionId: SessionId,
    prompt: string,
    opts?: { extraAddDirs?: string[] },
  ): Promise<void> {
    const args = buildAgyArgs({
      prompt,
      model: this.model,
      effort: this.effort,
      conversationId: this.conversationId,
      permissionMode: this.permissionMode,
      addDirs: [this.cwd, ...(opts?.extraAddDirs ?? [])],
      printTimeout: this.printTimeout,
    });

    this.emit({ type: 'status', status: 'running' });

    await new Promise<void>((resolve, reject) => {
      const child = this.spawnFn(resolveAgyBin(), args, {
        cwd: this.cwd,
        env: process.env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;

      let settled = false;
      let stdoutBuffer = '';
      let sawJsonEvent = false;
      let sawResult = false;
      let emittedResponseText = false;
      let resultError: string | null = null;

      const adoptConversationId = (id: string | null) => {
        if (!id || id === this.conversationId) return;
        this.conversationId = id;
        this.log('agy reported conversation ' + id);
        this.onConversationId?.(id);
      };

      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let event: JsonRecord;
        try {
          const record = asRecord(JSON.parse(trimmed));
          if (!record) throw new Error('event is not an object');
          event = record;
          sawJsonEvent = true;
        } catch {
          this.log('unexpected non-JSON stdout from agy: ' + trimmed.slice(0, 200));
          return;
        }

        adoptConversationId(getConversationId(event));

        const delta = getResponseDelta(event);
        if (delta) {
          emittedResponseText = true;
          this.emit({ type: 'model-output', textDelta: delta });
        }

        const result = getResult(event);
        if (!result) return;
        sawResult = true;
        adoptConversationId(getConversationId(result));

        const status = typeof result.status === 'string' ? result.status : 'UNKNOWN';
        if (status !== 'SUCCESS') {
          resultError = typeof result.error === 'string'
            ? result.error
            : typeof result.response === 'string' && result.response.trim()
              ? result.response.trim()
              : 'agy result status ' + status;
          return;
        }

        if (!emittedResponseText && typeof result.response === 'string' && result.response) {
          emittedResponseText = true;
          this.emit({ type: 'model-output', textDelta: result.response });
        }
      };

      const drainStdout = (final: boolean) => {
        let newline = stdoutBuffer.indexOf('\n');
        while (newline >= 0) {
          processLine(stdoutBuffer.slice(0, newline));
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          newline = stdoutBuffer.indexOf('\n');
        }
        if (final && stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
          stdoutBuffer = '';
        }
      };

      const watchdog = setTimeout(() => {
        this.log('agy turn exceeded ' + this.printTimeout + '; killing process');
        child.kill('SIGKILL');
      }, parsePrintTimeoutMs(this.printTimeout) + 30_000);

      const cleanup = () => {
        clearTimeout(watchdog);
        if (this.child === child) this.child = null;
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        drainStdout(false);
      });

      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        const text = chunk.trimEnd();
        if (text) this.log('stderr: ' + text);
      });

      child.on('error', (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        const detail = (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? 'agy executable not found. Install Antigravity CLI or set HAPPY_AGY_PATH.'
          : error.message;
        this.emit({ type: 'status', status: 'error', detail });
        reject(error);
      });

      child.on('close', (code: number | null) => {
        if (settled) return;
        settled = true;
        drainStdout(true);
        cleanup();

        let detail: string | null = null;
        if (resultError) {
          detail = resultError;
        } else if (code !== 0) {
          detail = 'agy exited with code ' + (code ?? 'null');
        } else if (!sawJsonEvent || !sawResult) {
          detail = 'agy did not emit the required stream-json result; run happy agy doctor';
        }

        if (detail) {
          this.emit({ type: 'status', status: 'error', detail });
          reject(new Error(detail));
        } else {
          this.emit({ type: 'status', status: 'idle' });
          resolve();
        }
      });
    });
  }

  async cancel(_sessionId?: SessionId): Promise<void> {
    if (this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }

  onMessage(handler: AgentMessageHandler): void {
    this.handlers.add(handler);
  }

  offMessage(handler: AgentMessageHandler): void {
    this.handlers.delete(handler);
  }

  async dispose(): Promise<void> {
    await this.cancel();
    this.handlers.clear();
  }

  private emit(message: AgentMessage): void {
    for (const handler of this.handlers) handler(message);
  }
}
