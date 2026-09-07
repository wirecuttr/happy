import { describe, expect, it } from 'vitest';

import { encodeBase64 } from '@/api/encryption';
import { resolveReconnectSession } from './reconnectSession';

describe('resolveReconnectSession', () => {
  const metadata = {
    path: '/work',
    host: 'host',
    homeDir: '/home/test',
    happyHomeDir: '/home/test/.happy',
    happyLibDir: '/opt/happy',
    happyToolsDir: '/opt/happy/tools',
  };
  const agentState = {};

  it('returns null for a normal new-session environment', () => {
    expect(resolveReconnectSession(metadata, agentState, {})).toBeNull();
  });

  it('reconstructs the same Happy session from a complete daemon environment', () => {
    const key = new Uint8Array([1, 2, 3, 4]);
    const result = resolveReconnectSession(metadata, agentState, {
      HAPPY_RECONNECT_SESSION_ID: 'happy-session-1',
      HAPPY_RECONNECT_ENCRYPTION_KEY: encodeBase64(key),
      HAPPY_RECONNECT_ENCRYPTION_VARIANT: 'dataKey',
      HAPPY_RECONNECT_SEQ: '12',
      HAPPY_RECONNECT_METADATA_VERSION: '4',
      HAPPY_RECONNECT_AGENT_STATE_VERSION: '7',
    });

    expect(result).toMatchObject({
      id: 'happy-session-1',
      encryptionVariant: 'dataKey',
      seq: 12,
      metadataVersion: 4,
      agentStateVersion: 7,
      metadata,
      agentState,
    });
    expect(result?.encryptionKey).toEqual(key);
  });

  it('rejects a partial reconnect environment instead of creating a duplicate session', () => {
    expect(() => resolveReconnectSession(metadata, agentState, {
      HAPPY_RECONNECT_SESSION_ID: 'happy-session-1',
    })).toThrow(/Incomplete Happy resume-in-place environment/);
  });

  it('rejects missing counters even when the core credentials are present', () => {
    expect(() => resolveReconnectSession(metadata, agentState, {
      HAPPY_RECONNECT_SESSION_ID: 'happy-session-1',
      HAPPY_RECONNECT_ENCRYPTION_KEY: encodeBase64(new Uint8Array([1])),
      HAPPY_RECONNECT_ENCRYPTION_VARIANT: 'legacy',
    })).toThrow(/Incomplete Happy resume-in-place environment/);
  });

  it('rejects malformed version counters', () => {
    expect(() => resolveReconnectSession(metadata, agentState, {
      HAPPY_RECONNECT_SESSION_ID: 'happy-session-1',
      HAPPY_RECONNECT_ENCRYPTION_KEY: encodeBase64(new Uint8Array([1])),
      HAPPY_RECONNECT_ENCRYPTION_VARIANT: 'legacy',
      HAPPY_RECONNECT_SEQ: '12junk',
      HAPPY_RECONNECT_METADATA_VERSION: '4',
      HAPPY_RECONNECT_AGENT_STATE_VERSION: '7',
    })).toThrow(/sequence/);
  });
});
