import { describe, expect, it, vi } from 'vitest';

import {
  formatAgyCompatibilityReport,
  probeAgyCompatibility,
  type AgyCommandRunner,
} from './compatibility';

const HELP = [
  '--add-dir',
  '--conversation',
  '--dangerously-skip-permissions',
  '--effort',
  '--model',
  '--output-format (text, json, stream-json)',
  '--print',
  '--print-timeout',
  '--sandbox',
].join('\n');

const MODELS = [
  'gemini-3.6-flash-high Gemini 3.6 Flash (High)',
  'gemini-3.6-flash-medium Gemini 3.6 Flash (Medium)',
  'gemini-3.6-flash-low Gemini 3.6 Flash (Low)',
  'gemini-3.5-flash-high Gemini 3.5 Flash (High)',
  'gemini-3.5-flash-medium Gemini 3.5 Flash (Medium)',
  'gemini-3.5-flash-low Gemini 3.5 Flash (Low)',
  'gemini-3.1-pro-high Gemini 3.1 Pro (High)',
  'gemini-3.1-pro-low Gemini 3.1 Pro (Low)',
  'claude-sonnet-4-6 Claude Sonnet 4.6',
  'claude-opus-4-6-thinking Claude Opus 4.6',
  'gpt-oss-120b-medium GPT OSS',
].join('\n');

function runner(outputs: Record<string, string>): AgyCommandRunner {
  return vi.fn((args: string[]) => ({
    status: 0,
    stdout: outputs[args.join(' ')] ?? '',
    stderr: '',
  }));
}

describe('probeAgyCompatibility', () => {
  it('accepts the documented flags, expected model variants, and live stream contract', () => {
    const live = [
      JSON.stringify({ event: 'init', conversation_id: 'cid-live' }),
      JSON.stringify({
        event: 'result',
        result: {
          conversation_id: 'cid-live',
          status: 'SUCCESS',
          response: 'HAPPY_AGY_CONTRACT_OK\n',
        },
      }),
    ].join('\n');
    const run = runner({
      '--version': '1.1.11\n',
      '--help': HELP,
      'models': MODELS,
      '--output-format stream-json --model gemini-3.6-flash --effort low --sandbox --print-timeout 2m --print Reply with exactly HAPPY_AGY_CONTRACT_OK': live,
    });

    const report = probeAgyCompatibility({ live: true, run });
    expect(report).toMatchObject({
      ok: true,
      version: '1.1.11',
      liveConversationId: 'cid-live',
      errors: [],
    });
    expect(formatAgyCompatibilityReport(report)).toContain('Contract: compatible');
  });

  it('reports missing flags and model variants', () => {
    const run = runner({
      '--version': '1.1.11\n',
      '--help': '--print\n',
      'models': '',
    });

    const report = probeAgyCompatibility({ run });
    expect(report.ok).toBe(false);
    expect(report.errors.join('\n')).toContain('--conversation');
    expect(report.errors.join('\n')).toContain('stream-json');
  });

  it('reports command failures without throwing', () => {
    const run: AgyCommandRunner = () => ({
      status: 1,
      stdout: '',
      stderr: 'not authenticated',
    });
    const report = probeAgyCompatibility({ run });

    expect(report.ok).toBe(false);
    expect(report.errors[0]).toContain('not authenticated');
  });
});
