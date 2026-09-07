import { spawnSync } from 'node:child_process';

import {
  AGY_MODEL_EFFORT_LEVELS,
  AGY_MODELS,
  resolveAgyBin,
} from './constants';

const REQUIRED_FLAGS = [
  '--add-dir',
  '--conversation',
  '--dangerously-skip-permissions',
  '--effort',
  '--model',
  '--output-format',
  '--print',
  '--print-timeout',
  '--sandbox',
] as const;

export type AgyCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type AgyCommandRunner = (args: string[], timeoutMs?: number) => AgyCommandResult;

export type AgyCompatibilityReport = {
  ok: boolean;
  version: string | null;
  errors: string[];
  warnings: string[];
  liveConversationId: string | null;
};

function defaultRunner(args: string[], timeoutMs: number = 30_000): AgyCommandResult {
  const result = spawnSync(resolveAgyBin(), args, {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    error: result.error,
  };
}

function commandFailure(name: string, result: AgyCommandResult): string | null {
  if (!result.error && result.status === 0) return null;
  const detail = result.error?.message || result.stderr.trim() || result.stdout.trim() || 'unknown error';
  return name + ' failed: ' + detail;
}

function expectedModelSlugs(): string[] {
  return AGY_MODELS.flatMap((model) => {
    const efforts = AGY_MODEL_EFFORT_LEVELS[model];
    return efforts ? efforts.map((effort) => model + '-' + effort) : [model];
  });
}

function parseModelSlugs(output: string): Set<string> {
  const slugs = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([a-z0-9][a-z0-9.-]+)(?:\s|$)/.exec(line.trim());
    if (match) slugs.add(match[1]);
  }
  return slugs;
}

function parseLiveContract(output: string): {
  conversationId: string | null;
  sawResult: boolean;
  response: string;
} {
  let conversationId: string | null = null;
  let sawResult = false;
  let response = '';

  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const event = value as Record<string, unknown>;
    if (typeof event.conversation_id === 'string') conversationId = event.conversation_id;
    for (const key of ['init', 'step_update', 'result']) {
      const nested = event[key];
      if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
        const record = nested as Record<string, unknown>;
        if (typeof record.conversation_id === 'string') conversationId = record.conversation_id;
        if (key === 'result') {
          sawResult = true;
          if (typeof record.response === 'string') response = record.response;
        }
      }
    }
  }

  return { conversationId, sawResult, response };
}

export function probeAgyCompatibility(options: {
  includeModels?: boolean;
  live?: boolean;
  run?: AgyCommandRunner;
} = {}): AgyCompatibilityReport {
  const run = options.run ?? defaultRunner;
  const errors: string[] = [];
  const warnings: string[] = [];
  let version: string | null = null;
  let liveConversationId: string | null = null;

  const versionResult = run(['--version']);
  const versionFailure = commandFailure('agy --version', versionResult);
  if (versionFailure) {
    errors.push(versionFailure);
  } else {
    version = versionResult.stdout.trim() || versionResult.stderr.trim() || null;
  }

  const helpResult = run(['--help']);
  const helpFailure = commandFailure('agy --help', helpResult);
  if (helpFailure) {
    errors.push(helpFailure);
  } else {
    const help = helpResult.stdout + '\n' + helpResult.stderr;
    for (const flag of REQUIRED_FLAGS) {
      if (!help.includes(flag)) errors.push('agy --help is missing required flag ' + flag);
    }
    if (!help.includes('stream-json')) {
      errors.push('agy --help does not advertise stream-json output');
    }
  }

  if (options.includeModels !== false && errors.length === 0) {
    const modelsResult = run(['models']);
    const modelsFailure = commandFailure('agy models', modelsResult);
    if (modelsFailure) {
      errors.push(modelsFailure);
    } else {
      const actual = parseModelSlugs(modelsResult.stdout);
      for (const model of expectedModelSlugs()) {
        if (!actual.has(model)) errors.push('agy models is missing expected model ' + model);
      }
      for (const model of actual) {
        if (!expectedModelSlugs().includes(model)) {
          warnings.push('agy exposes an unlisted model: ' + model);
        }
      }
    }
  }

  if (options.live && errors.length === 0) {
    const liveResult = run([
      '--output-format', 'stream-json',
      '--model', 'gemini-3.6-flash',
      '--effort', 'low',
      '--sandbox',
      '--print-timeout', '2m',
      '--print', 'Reply with exactly HAPPY_AGY_CONTRACT_OK',
    ], 150_000);
    const liveFailure = commandFailure('agy live stream-json probe', liveResult);
    if (liveFailure) {
      errors.push(liveFailure);
    } else {
      const parsed = parseLiveContract(liveResult.stdout);
      liveConversationId = parsed.conversationId;
      if (!parsed.conversationId) errors.push('live stream-json probe did not report conversation_id');
      if (!parsed.sawResult) errors.push('live stream-json probe did not report a result event');
      if (!parsed.response.includes('HAPPY_AGY_CONTRACT_OK')) {
        errors.push('live stream-json probe returned an unexpected response');
      }
    }
  }

  return {
    ok: errors.length === 0,
    version,
    errors,
    warnings,
    liveConversationId,
  };
}

export function assertAgyCompatibility(): void {
  const report = probeAgyCompatibility({ includeModels: false });
  if (!report.ok) {
    throw new Error(
      'Installed Antigravity CLI is incompatible with Happy:\n- '
      + report.errors.join('\n- ')
      + '\nRun happy agy doctor --live for a complete local contract test.',
    );
  }
}

export function formatAgyCompatibilityReport(report: AgyCompatibilityReport): string {
  const lines = [
    'Antigravity CLI: ' + (report.version ?? 'unavailable'),
    'Contract: ' + (report.ok ? 'compatible' : 'incompatible'),
  ];
  if (report.liveConversationId) lines.push('Live conversation: ' + report.liveConversationId);
  for (const warning of report.warnings) lines.push('Warning: ' + warning);
  for (const error of report.errors) lines.push('Error: ' + error);
  return lines.join('\n');
}
