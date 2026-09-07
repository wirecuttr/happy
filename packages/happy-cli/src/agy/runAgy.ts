/**
 * Agy Session Runner
 *
 * Entry point for agy (Antigravity CLI) agent sessions, following the runOpenClaw.ts
 * pattern. The daemon spawns this as:
 *   `node dist/index.mjs agy --happy-starting-mode remote --started-by daemon`
 *
 * agy is a plain-text streaming CLI (no ACP), so this drives an AgyBackend that
 * spawns `agy --print` per turn, and forwards its AgentMessage stream through the
 * same session pipeline used by the other backends.
 */

import { randomUUID } from 'node:crypto';
import React from 'react';
import { render, type Instance as InkInstance } from 'ink';
import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { AcpSessionManager } from '@/agent/acp/AcpSessionManager';
import type { SessionEnvelope } from '@slopus/happy-wire';
import { logger } from '@/ui/logger';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { Credentials, readSettings } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { encodeBase64 } from '@/api/encryption';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { connectionState } from '@/utils/serverConnectionErrors';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { AgyDisplay } from '@/ui/ink/AgyDisplay';
import type { AgentMessage } from '@/agent/core';
import type { PermissionMode, UserMessage } from '@/api/types';
import { downloadCodexFileEventAttachment } from '@/codex/utils/attachmentEvents';
import { createSerialAsyncHandler } from '@/codex/utils/serialAsyncHandler';
import { AgyBackend } from './AgyBackend';
import { DEFAULT_AGY_MODEL } from './constants';
import { resolveAgyEffort } from './cliArgs';
import {
  buildAgyImagePrompt,
  prepareAgyImageFiles,
  sweepStaleAgyImageCache,
  touchAgyImageCache,
} from './imageInput';
import { assertAgyCompatibility } from './compatibility';
import { resolveReconnectSession } from '@/resume/reconnectSession';

export interface RunAgyOptions {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  verbose?: boolean;
  /** agy conversation id to resume (from `happy agy --resume <id>`). */
  resumeConversationId?: string;
  /** Initial model (from `--model`, forwarded by the daemon's resume path). */
  model?: string;
  /** Initial permission mode (from `--permission-mode`, same source). */
  permissionMode?: string;
  /** Initial effort level (from `--effort`, forwarded by daemon/app resume). */
  effort?: string;
}

export async function runAgy(opts: RunAgyOptions): Promise<void> {
  const verbose = opts.verbose === true;
  assertAgyCompatibility();
  const sessionTag = randomUUID();
  connectionState.setBackend('agy');

  const log = (msg: string) => {
    logger.debug(`[agy] ${msg}`);
    if (verbose) {
      console.log(`[agy] ${msg}`);
    }
  };

  const api = await ApiClient.create(opts.credentials);
  const settings = await readSettings();
  if (!settings?.machineId) {
    throw new Error('No machine ID found in settings');
  }

  await api.getOrCreateMachine({
    machineId: settings.machineId,
    metadata: initialMachineMetadata,
  });

  const initialPermissionMode = (opts.permissionMode as PermissionMode | undefined) ?? 'default';
  const initialModel = opts.model ?? DEFAULT_AGY_MODEL;
  const initialEffort = resolveAgyEffort(initialModel, opts.effort);

  const { state, metadata } = createSessionMetadata({
    flavor: 'agy',
    machineId: settings.machineId,
    startedBy: opts.startedBy,
  });
  metadata.permissionMode = initialPermissionMode;
  metadata.modelMode = initialModel;
  metadata.effortLevel = initialEffort;
  if (opts.resumeConversationId) {
    metadata.agyConversationId = opts.resumeConversationId;
  }

  const reconnectResponse = resolveReconnectSession(metadata, state);
  const response = reconnectResponse
    ?? await api.getOrCreateSession({ tag: sessionTag, metadata, state });
  if (response) {
    log(`Happy Session ID: ${response.id}`);
  }

  let session: ApiSessionClient;
  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      session = newSession;
    },
  });
  session = initialSession;

  // Reattach to the same Happy session without replaying historical user
  // messages as new Agy turns, and clear the prior archived presentation.
  if (reconnectResponse) {
    session.suppressNextArchiveSignal();
    session.skipExistingMessages();
    session.updateMetadata((currentMetadata) => ({
      ...currentMetadata,
      lifecycleState: 'running',
      lifecycleStateSince: Date.now(),
      archivedBy: undefined,
      archiveReason: undefined,
    }));
  }

  if (response) {
    try {
      await notifyDaemonSessionStarted(response.id, metadata, {
        encryptionKey: encodeBase64(response.encryptionKey),
        encryptionVariant: response.encryptionVariant,
        seq: response.seq,
        metadataVersion: response.metadataVersion,
        agentStateVersion: response.agentStateVersion,
      });
    } catch (error) {
      logger.debug('[agy] Failed to report session to daemon:', error);
    }
  }

  // Image files remain local and resumable across process/container restarts.
  // Inactive caches are removed after the local inactivity window.
  void sweepStaleAgyImageCache();

  const sessionManager = new AcpSessionManager();
  const messageQueue = new MessageQueue2<Record<string, never>>(() => '');
  let shouldExit = false;
  let abortController = new AbortController();
  let thinking = false;
  let imageCacheDir: string | null = await touchAgyImageCache({ sessionId: session.sessionId });

  let currentPermissionMode: PermissionMode = initialPermissionMode;
  let displayedModel = initialModel;
  let currentEffort: string | null = initialEffort;

  // Resume the prior agy conversation: prefer the id passed on the command line
  // (`happy agy --resume <id>`, emitted by buildResumeLaunch from persisted
  // metadata), falling back to whatever the session already carries.
  const resumeConversationId =
    opts.resumeConversationId ?? session.getMetadata()?.agyConversationId ?? null;

  // A resumed run is a fresh Happy session and onConversationId does not fire
  // for seeded ids, so persist the seed now — otherwise the id is dropped
  // after one hop and the resumed session is itself unresumable.
  if (resumeConversationId) {
    session.updateMetadata((currentMetadata) => ({
      ...currentMetadata,
      agyConversationId: resumeConversationId,
    }));
  }

  const backend = new AgyBackend({
    cwd: process.cwd(),
    permissionMode: currentPermissionMode,
    model: displayedModel,
    effort: currentEffort,
    log,
    initialConversationId: resumeConversationId,
    // Persist the pinned conversation so a later resume continues it.
    onConversationId: (conversationId) => {
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        agyConversationId: conversationId,
      }));
    },
  });

  // Terminal UI (only with a real TTY; the daemon runs headless).
  const messageBuffer = new MessageBuffer();
  const hasTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY);
  let inkInstance: InkInstance | null = null;

  const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
    for (const envelope of envelopes) {
      session.sendSessionProtocolMessage(envelope);
    }
  };

  const onBackendMessage = (msg: AgentMessage) => {
    if (verbose) {
      log(`Backend message: ${JSON.stringify(msg).slice(0, 200)}`);
    }

    if (msg.type === 'model-output' && msg.textDelta) {
      messageBuffer.addMessage(msg.textDelta, 'assistant');
    } else if (msg.type === 'status') {
      const nextThinking = msg.status === 'running';
      if (thinking !== nextThinking) {
        thinking = nextThinking;
        session.keepAlive(thinking, 'remote');
      }
      if (msg.status === 'error' && msg.detail) {
        messageBuffer.addMessage(`Error: ${msg.detail}`, 'status');
      }
    }

    sendEnvelopes(sessionManager.mapMessage(msg));
  };

  backend.onMessage(onBackendMessage);

  if (hasTTY) {
    const DisplayComponent = () =>
      React.createElement(AgyDisplay, {
        messageBuffer,
        logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
        currentModel: displayedModel,
        onExit: async () => {
          logger.debug('[agy] Exiting agent via Ctrl-C');
          shouldExit = true;
          await handleAbort();
        },
      });

    inkInstance = render(React.createElement(DisplayComponent), {
      exitOnCtrlC: false,
      patchConsole: false,
    });
    messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');

    process.stdin.resume();
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.setEncoding('utf8');
  }

  // Decode image attachments as they arrive; the next user message claims them.
  session.onFileEvent((fileEvent) => {
    session.trackAttachmentDownload(downloadCodexFileEventAttachment(session, fileEvent));
  });

  // Serialized so a slow attachment drain can't reorder rapid messages.
  session.onUserMessage(createSerialAsyncHandler<UserMessage>(async (message) => {
    // Claim attachments before the text guard: image-only messages arrive with
    // empty text, and an early return would leak their files into the next turn.
    const attachments = await session.drainAttachmentsForUserMessage();
    const text = message.content.text ?? '';
    if (!text && attachments.length === 0) return;

    let modesChanged = false;
    if (message.meta?.permissionMode) {
      currentPermissionMode = message.meta.permissionMode as PermissionMode;
      backend.setPermissionMode(currentPermissionMode);
      modesChanged = true;
    }
    if (message.meta && Object.prototype.hasOwnProperty.call(message.meta, 'model')) {
      displayedModel = typeof message.meta.model === 'string' && message.meta.model
        ? message.meta.model
        : DEFAULT_AGY_MODEL;
      backend.setModel(displayedModel);
      currentEffort = resolveAgyEffort(displayedModel, currentEffort);
      backend.setEffort(currentEffort);
      modesChanged = true;
      if (hasTTY) {
        messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
      }
    }
    if (message.meta && Object.prototype.hasOwnProperty.call(message.meta, 'effort')) {
      const effort = message.meta.effort;
      const requestedEffort = typeof effort === 'string' && effort ? effort : null;
      currentEffort = resolveAgyEffort(displayedModel, requestedEffort);
      backend.setEffort(currentEffort);
      modesChanged = true;
    }
    if (modesChanged) {
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        permissionMode: currentPermissionMode,
        modelMode: displayedModel,
        effortLevel: currentEffort,
      }));
    }

    if (text) {
      messageBuffer.addMessage(text, 'user');
    }
    messageQueue.push(text, {}, attachments.length > 0 ? attachments : undefined);
  }, (error) => {
    logger.debug('[agy] User message handling failed:', error);
  }));
  session.keepAlive(thinking, 'remote');

  const keepAliveInterval = setInterval(() => {
    session.keepAlive(thinking, 'remote');
  }, 2000);

  async function handleAbort() {
    log('Abort requested');
    try {
      await backend.cancel();
    } catch (error) {
      logger.debug('[agy] Abort failed:', error);
    }
    thinking = false;
    session.keepAlive(false, 'remote');
    abortController.abort();
    abortController = new AbortController();
  }

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session.rpcHandlerManager, async () => {
    shouldExit = true;
    messageQueue.close();
    await handleAbort();
  });

  try {
    await backend.startSession();
    log('Backend ready');

    while (!shouldExit) {
      const waitSignal = abortController.signal;
      const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
      if (!batch) {
        if (shouldExit) break;
        if (waitSignal.aborted) continue;
        break;
      }

      // Decode this batch's images into the session cache dir (local disk,
      // never a shared path) and reference them from the prompt; the dir is
      // exposed to agy via --add-dir.
      imageCacheDir = await touchAgyImageCache({ sessionId: session.sessionId });
      const images = await prepareAgyImageFiles(batch.attachments, { sessionId: session.sessionId });
      if (images.cacheDir) imageCacheDir = images.cacheDir;
      if ((batch.attachments?.length ?? 0) > 0) {
        log(`Prepared ${images.paths.length} image file(s) for turn (skipped ${images.skipped})`);
      }
      if ((batch.attachments?.length ?? 0) > 0 && images.paths.length === 0 && batch.message.trim().length === 0) {
        session.sendSessionEvent({ type: 'message', message: 'No supported images were available to send to agy.' });
        session.sendSessionEvent({ type: 'ready' });
        continue;
      }

      log(`Incoming prompt: ${batch.message.slice(0, 200)}`);
      sendEnvelopes(sessionManager.startTurn());
      try {
        // Latched, not per-turn: agy is spawned fresh per --print invocation,
        // and earlier turns' image paths stay referenced by the conversation —
        // a later text-only turn ("look at that screenshot again") still needs
        // the sandbox grant. The files live until session end regardless, so
        // this widens nothing.
        await backend.sendPrompt(
          process.cwd(),
          buildAgyImagePrompt(batch.message, images.paths),
          imageCacheDir ? { extraAddDirs: [imageCacheDir] } : undefined,
        );
        sendEnvelopes(sessionManager.endTurn('completed'));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        log(`Turn ended: ${msg}`);
        sendEnvelopes(sessionManager.endTurn('failed'));
      }
      thinking = false;
      session.keepAlive(false, 'remote');
      session.sendSessionEvent({ type: 'ready' });
    }
  } finally {
    clearInterval(keepAliveInterval);
    reconnectionHandle?.cancel();

    backend.offMessage(onBackendMessage);
    await backend.dispose();
    inkInstance?.unmount();

    // Retain decoded images locally so an in-place resume can still satisfy
    // references from the Agy conversation. The inactivity sweep removes them.
    try {
      session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        lifecycleState: 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: 'cli',
        archiveReason: 'Session ended',
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[agy] Session close failed:', error);
    }
  }
}
