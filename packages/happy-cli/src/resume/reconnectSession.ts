import { decodeBase64 } from '@/api/encryption';
import type { AgentState, Metadata, Session as ApiSession } from '@/api/types';

const RECONNECT_ENV_KEYS = [
  'HAPPY_RECONNECT_SESSION_ID',
  'HAPPY_RECONNECT_ENCRYPTION_KEY',
  'HAPPY_RECONNECT_ENCRYPTION_VARIANT',
  'HAPPY_RECONNECT_SEQ',
  'HAPPY_RECONNECT_METADATA_VERSION',
  'HAPPY_RECONNECT_AGENT_STATE_VERSION',
] as const;

function parseVersion(value: string | undefined, name: string): number {
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new Error('Invalid ' + name + ' reconnect value: ' + (value ?? '<missing>'));
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error('Invalid ' + name + ' reconnect value: ' + (value ?? '<missing>'));
  }
  return parsed;
}

/**
 * Reconstruct the existing Happy session passed by the daemon for resume-in-place.
 * No reconnect variables means a normal new session. A partial set is rejected so
 * a bad launch cannot silently create a duplicate Happy session.
 */
export function resolveReconnectSession(
  metadata: Metadata,
  agentState: AgentState,
  env: NodeJS.ProcessEnv = process.env,
): ApiSession | null {
  const present = RECONNECT_ENV_KEYS.filter((key) => env[key] !== undefined);
  if (present.length === 0) return null;
  if (present.length !== RECONNECT_ENV_KEYS.length) {
    throw new Error('Incomplete Happy resume-in-place environment');
  }

  const sessionId = env.HAPPY_RECONNECT_SESSION_ID;
  const key = env.HAPPY_RECONNECT_ENCRYPTION_KEY;
  const variant = env.HAPPY_RECONNECT_ENCRYPTION_VARIANT;
  if (!sessionId || !key || (variant !== 'legacy' && variant !== 'dataKey')) {
    throw new Error('Incomplete Happy resume-in-place environment');
  }

  return {
    id: sessionId,
    encryptionKey: decodeBase64(key),
    encryptionVariant: variant,
    seq: parseVersion(env.HAPPY_RECONNECT_SEQ, 'sequence'),
    metadata,
    metadataVersion: parseVersion(env.HAPPY_RECONNECT_METADATA_VERSION, 'metadata version'),
    agentState,
    agentStateVersion: parseVersion(env.HAPPY_RECONNECT_AGENT_STATE_VERSION, 'agent-state version'),
  };
}
