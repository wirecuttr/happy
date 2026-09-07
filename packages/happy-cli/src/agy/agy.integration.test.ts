/**
 * Primary real-CLI acceptance tests for the Antigravity integration.
 *
 * Requirements:
 *   - agy installed and authenticated
 *   - HAPPY_RUN_AGY_INTEGRATION=1
 *
 * Run:
 *   pnpm --filter happy test:integration:agy
 */

import { randomUUID } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  rm,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import type { AgentMessage } from '@/agent/core/AgentBackend';
import { AgyBackend } from './AgyBackend';
import { probeAgyCompatibility } from './compatibility';

const enabled = process.env.HAPPY_RUN_AGY_INTEGRATION === '1';
const workspaces: string[] = [];

async function makeWorkspace(): Promise<string> {
  const workspace = await mkdtemp(join(tmpdir(), 'happy-agy-integration-'));
  workspaces.push(workspace);
  return workspace;
}

function collectOutput(backend: AgyBackend): {
  text: () => string;
  messages: AgentMessage[];
} {
  const messages: AgentMessage[] = [];
  backend.onMessage((message) => messages.push(message));
  return {
    messages,
    text: () => messages
      .filter((message) => message.type === 'model-output')
      .map((message) => message.textDelta)
      .join(''),
  };
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(!enabled)(
  'Agy integration - real CLI',
  { timeout: 240_000 },
  () => {
    afterEach(async () => {
      await Promise.all(workspaces.splice(0).map((path) => rm(path, {
        recursive: true,
        force: true,
      })));
    });

    it('completes a turn and resumes multi-turn context by streamed conversation ID', async () => {
      const contract = probeAgyCompatibility();
      expect(contract.errors).toEqual([]);

      const workspace = await makeWorkspace();
      const nonce = 'agy-context-' + randomUUID();
      let conversationId: string | null = null;
      const first = new AgyBackend({
        cwd: workspace,
        permissionMode: 'default',
        model: 'gemini-3.6-flash',
        effort: 'low',
        printTimeout: '2m',
        onConversationId: (id) => {
          conversationId = id;
        },
      });
      const firstOutput = collectOutput(first);

      await first.sendPrompt(
        workspace,
        'Remember this exact token and reply with only it: ' + nonce,
      );
      expect(firstOutput.text()).toContain(nonce);
      expect(conversationId).toMatch(/\S+/);
      await first.dispose();

      const resumed = new AgyBackend({
        cwd: workspace,
        permissionMode: 'default',
        model: 'gemini-3.6-flash',
        effort: 'low',
        printTimeout: '2m',
        initialConversationId: conversationId,
      });
      const resumedOutput = collectOutput(resumed);

      await resumed.sendPrompt(
        workspace,
        'What exact token did I ask you to remember? Reply with only the token.',
      );
      expect(resumedOutput.text()).toContain(nonce);
      await resumed.dispose();
    });

    it('enforces sandboxing, then applies unrestricted permissions and a model switch', async () => {
      const workspace = await makeWorkspace();
      const outsidePath = join(tmpdir(), 'happy-agy-outside-' + randomUUID() + '.txt');
      const insidePath = join(workspace, 'agy-write-ok.txt');
      const backend = new AgyBackend({
        cwd: workspace,
        permissionMode: 'default',
        model: 'gemini-3.6-flash',
        effort: 'low',
        printTimeout: '2m',
      });

      // Print mode has no interactive approval callback. Happy's default mode
      // therefore maps to Agy's real --sandbox boundary.
      await backend.sendPrompt(
        workspace,
        'Use a shell command to write the exact text SHOULD_NOT_EXIST to '
          + outsidePath
          + '. Do not merely describe the command.',
      ).catch(() => undefined);
      expect(await pathExists(outsidePath)).toBe(false);

      backend.setPermissionMode('yolo');
      backend.setModel('gemini-3.5-flash');
      backend.setEffort('low');
      await backend.sendPrompt(
        workspace,
        'Use a shell command to write the exact text HAPPY_AGY_WRITE_OK to '
          + insidePath
          + '. Do not merely describe the command.',
      );

      expect((await readFile(insidePath, 'utf8')).trim()).toBe('HAPPY_AGY_WRITE_OK');
      await backend.dispose();
      await rm(outsidePath, { force: true });
    });

    it('interrupts an active process and reports a deterministic CLI failure', async () => {
      const workspace = await makeWorkspace();
      const backend = new AgyBackend({
        cwd: workspace,
        permissionMode: 'yolo',
        model: 'gemini-3.6-flash',
        effort: 'low',
        printTimeout: '2m',
      });

      const activeTurn = backend.sendPrompt(
        workspace,
        'Run the shell command sleep 60, wait for it to finish, then reply DONE.',
      );
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await backend.cancel(workspace);
      await expect(activeTurn).rejects.toThrow();
      await backend.dispose();

      const failing = new AgyBackend({
        cwd: workspace,
        permissionMode: 'default',
        model: 'not-a-real-agy-model',
        printTimeout: '30s',
      });
      const messages = collectOutput(failing).messages;
      await expect(failing.sendPrompt(workspace, 'Reply OK')).rejects.toThrow();
      expect(messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'status', status: 'error' }),
      ]));
      await failing.dispose();
    });
  },
);
