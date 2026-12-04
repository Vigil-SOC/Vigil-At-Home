import type { SensorEvent } from '@vigil/core';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  classifierRuntime,
  createEventClassifier,
  DEFAULT_MAX_BUSY_WAIT_MS,
  eventLine,
  pickClassifierModel,
  classifierModelChoice,
  recommendedClassifierModel,
} from './classifier.js';
import { CLASSIFIER_CLAUDE_MODEL, createVigilAi } from './index.js';
import { memoryPinStore } from './executable.js';
import { createJevClient } from './providers/jev.js';
import { createOllamaAdapter } from './providers/ollama.js';
import { createApiAdapter, isSafeBaseUrl } from './providers/openaiCompatible.js';
import { createAiRunner } from './runner.js';
import { defaultAiSettings } from './settings.js';
import { readTool } from './tools.js';
import { MONTHLY_CAP_HELD } from './types.js';
import type { AdapterRunInput, PromptLogEntry, ProviderAdapter, ProviderId } from './types.js';

const GB = 1024 ** 3;
const audit = () => ({ called: [], denied: [] });

function ready(id: ProviderId, json: unknown = { ok: true }): ProviderAdapter & { runs: number } {
  const a = {
    id,
    runs: 0,
    probe: async () => ({ provider: id, state: 'ready' as const }),
    run: async () => {
      a.runs++;
      return { kind: 'ok' as const, json, audit: audit() };
    },
  };
  return a;
}

const ask = {
  purpose: 'explain' as const,
  urgency: 'now' as const,
  instructions: 'x',
  data: {},
  output: z.object({ ok: z.boolean() }),
  deadlineMs: 1_000,
};

describe('local, cloud or both', () => {
  it('keeps everything on this Mac in local mode', async () => {
    const claude = ready('claude');
    const ollama = ready('ollama');
    const runner = createAiRunner({
      settings: { ...defaultAiSettings('/tmp/v'), mode: 'local' },
      adapters: [claude, ollama],
      log: { record: () => {} },
    });
    expect((await runner.run(ask)).ok).toBe(true);
    expect([claude.runs, ollama.runs]).toEqual([0, 1]);
    expect((await runner.status()).find((s) => s.provider === 'claude')?.state).toBe('disabled');
  });

  it('never uses the local model in cloud mode', async () => {
    const ollama = ready('ollama');
    const runner = createAiRunner({
      settings: { ...defaultAiSettings('/tmp/v'), mode: 'cloud' },
      adapters: [ollama],
      log: { record: () => {} },
    });
    expect(await runner.run(ask)).toMatchObject({ ok: false, reason: 'no_provider' });
    expect(ollama.runs).toBe(0);
  });

  it('stops the API connection once the monthly cap is spent', async () => {
    const api = ready('api');
    const base = defaultAiSettings('/tmp/v');
    const runner = createAiRunner({
      settings: { ...base, order: ['api'], quota: { ...base.quota, apiKeyMonthlyCapUsd: 5 } },
      adapters: [api],
      log: { record: () => {} },
      spentThisMonthUsd: async () => 5,
    });
    expect(await runner.run(ask)).toMatchObject({ ok: false, reason: 'quota' });
    expect(api.runs).toBe(0);
  });

  it('lets a request name the providers it may use', async () => {
    const claude = ready('claude');
    const ollama = ready('ollama');
    const runner = createAiRunner({
      settings: defaultAiSettings('/tmp/v'),
      adapters: [claude, ollama],
      log: { record: () => {} },
    });
    await runner.run({ ...ask, providers: ['ollama'] });
    expect([claude.runs, ollama.runs]).toEqual([0, 1]);
  });
});

describe('a local model', () => {
  it('asks again when a reply is cut off instead of failing', async () => {
    const replies = ['{"ok": tr', '{"ok": true}'];
    const prompts: string[] = [];
    const ollama = createOllamaAdapter({
      baseUrl: 'http://127.0.0.1:11434',
      model: 'm',
      fetch: (async (url: string, init: RequestInit) => {
        if (url.endsWith('/api/tags')) return Response.json({ models: [{ name: 'm' }] });
        if (url.endsWith('/api/show')) return Response.json({ capabilities: ['tools'] });
        const body = JSON.parse(String(init.body)) as {
          messages: Array<{ content: string }>;
          options: { temperature: number; repeat_penalty: number };
        };
        prompts.push(body.messages.at(-1)!.content);
        expect(body.options.temperature).toBe(0.2);
        expect(body.options.repeat_penalty).toBe(1.15);
        return Response.json({ message: { role: 'assistant', content: replies.shift() } });
      }) as unknown as typeof fetch,
    });
    const log: PromptLogEntry[] = [];
    const runner = createAiRunner({
      settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
      adapters: [ollama],
      log: { record: (e) => log.push(e) },
    });
    expect(await runner.run(ask)).toMatchObject({ ok: true, value: { ok: true } });
    expect(log.map((e) => e.outcome)).toEqual(['invalid_output', 'ok']);
    expect(log[0]!.detail).toContain('not complete JSON');
    expect(prompts[1]).toContain('was cut off');
  });

  it('answers on a thinking model that would spend its output cap on thoughts', async () => {
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/tags'))
        return Response.json({ models: [{ name: 'thinker', size: 5 * GB }] });
      if (url.endsWith('/api/show'))
        return Response.json({ capabilities: ['completion', 'tools', 'thinking'] });
      const { think } = JSON.parse(String(init?.body)) as { think?: boolean };
      const content = think === false ? '{"ok": true}' : '';
      return Response.json({ message: { role: 'assistant', content } });
    });
    try {
      const ai = createVigilAi({
        settings: { ...defaultAiSettings('/tmp/v'), mode: 'local' },
        log: { record: () => {} },
        pins: memoryPinStore(),
      });
      expect(await ai.run(ask)).toMatchObject({ ok: true, value: { ok: true } });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('OpenAI-style API', () => {
  it('only sends a key over https or to this Mac', () => {
    expect(isSafeBaseUrl('https://openrouter.ai/api/v1')).toBe(true);
    expect(isSafeBaseUrl('http://127.0.0.1:4000/v1')).toBe(true);
    expect(isSafeBaseUrl('http://example.com/v1')).toBe(false);
    expect(isSafeBaseUrl('https://user:pw@example.com/v1')).toBe(false);
    expect(isSafeBaseUrl('not a url')).toBe(false);
  });

  it('says what setup is missing', async () => {
    const noKey = createApiAdapter({
      baseUrl: 'https://x.test/v1',
      getApiKey: async () => undefined,
    });
    expect(await noKey.probe()).toMatchObject({ state: 'needs_setup', detail: 'Add an API key.' });
    const noModel = createApiAdapter({ baseUrl: 'https://x.test/v1', getApiKey: async () => 'k' });
    expect(await noModel.probe()).toMatchObject({
      state: 'needs_setup',
      detail: 'Choose a model.',
    });
    const http = createApiAdapter({
      baseUrl: 'http://x.test/v1',
      model: 'm',
      getApiKey: async () => 'k',
    });
    expect((await http.probe()).state).toBe('needs_setup');
  });

  it("runs Vigil's tools itself, refuses others, and reports tokens and cost", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const auth: string[] = [];
    const replies = [
      {
        choices: [
          {
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'c1',
                  type: 'function',
                  function: { name: 'run_shell', arguments: '{"cmd":"id"}' },
                },
                {
                  id: 'c2',
                  type: 'function',
                  function: { name: 'get_finding', arguments: '{"id":"f1"}' },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 40 },
          cost: 0.001,
        },
      },
      {
        choices: [{ message: { role: 'assistant', content: '{"summary":"done"}' } }],
        usage: { prompt_tokens: 150, completion_tokens: 5, cost: 0.002 },
      },
    ];
    const api = createApiAdapter({
      baseUrl: 'https://openrouter.ai/api/v1/',
      model: 'some/model',
      getApiKey: async () => 'sk-test',
      fetch: (async (url: string, init: RequestInit) => {
        expect(url).toBe('https://openrouter.ai/api/v1/chat/completions');
        auth.push(String((init.headers as Record<string, string>).authorization));
        bodies.push(JSON.parse(String(init.body)));
        return Response.json(replies.shift());
      }) as typeof fetch,
    });
    const out = await api.run({
      systemPrompt: 's',
      userPrompt: 'u',
      jsonSchema: { type: 'object' },
      tools: [
        readTool({
          name: 'get_finding',
          description: 'Read one finding',
          input: { id: z.string() },
          run: async ({ id }) => ({ id }),
        }),
      ],
      signal: new AbortController().signal,
      onUsage: () => {},
    } satisfies AdapterRunInput);
    expect(out).toMatchObject({
      kind: 'ok',
      json: { summary: 'done' },
      audit: { called: ['get_finding'], denied: ['tool: run_shell'] },
    });
    expect(out.usage?.inputTokens).toBe(210);
    expect(out.usage?.cachedInputTokens).toBe(40);
    expect(out.usage?.outputTokens).toBe(15);
    expect(out.usage?.costUsd).toBeCloseTo(0.003);
    expect(auth).toEqual(['Bearer sk-test', 'Bearer sk-test']);
    expect(bodies[0]).toMatchObject({
      model: 'some/model',
      response_format: { type: 'json_schema', json_schema: { strict: true } },
    });
    const toolMessages = (bodies[1]!.messages as Array<{ role: string; content: string }>).filter(
      (m) => m.role === 'tool',
    );
    expect(toolMessages.map((m) => m.content)).toEqual(['Not allowed.', '{"id":"f1"}']);
  });

  it('treats an empty balance or a rate limit as quota', async () => {
    const api = createApiAdapter({
      baseUrl: 'https://x.test/v1',
      model: 'm',
      getApiKey: async () => 'k',
      fetch: (async () => new Response('{}', { status: 402 })) as unknown as typeof fetch,
    });
    const out = await api.run({
      systemPrompt: 's',
      userPrompt: 'u',
      jsonSchema: {},
      tools: [],
      signal: new AbortController().signal,
      onUsage: () => {},
    });
    expect(out.kind).toBe('quota');
  });

  it('lists models with what they support, for setup', async () => {
    const api = createApiAdapter({
      baseUrl: 'https://x.test/v1',
      getApiKey: async () => 'k',
      fetch: (async () =>
        Response.json({
          data: [
            { id: 'a', name: 'A', supported_parameters: ['tools', 'structured_outputs'] },
            { id: 'b' },
          ],
        })) as unknown as typeof fetch,
    });
    expect(await api.listModels()).toEqual([
      { id: 'a', name: 'A', supportsTools: true, supportsStructuredOutput: true },
      { id: 'b' },
    ]);
  });
});

const exec = (id: string, path: string): SensorEvent => ({
  id,
  ts: 1,
  source: 'test',
  kind: 'process.exec',
  process: { pid: 1, path, signing: 'unsigned', parentPath: '/bin/zsh' },
});

describe('event labelling with a small local model', () => {
  it('picks a model that fits the memory, from what is installed', () => {
    expect(recommendedClassifierModel(8 * GB)).toBe('gemma3:270m');
    expect(recommendedClassifierModel(15 * GB)).toBe('gemma3:270m');
    expect(recommendedClassifierModel(16 * GB)).toBe('llama3.2:1b');
    const installed = [{ name: 'gpt-oss:20b' }, { name: 'llama3.2:1b' }, { name: 'qwen2.5:1.5b' }];
    expect(pickClassifierModel(installed, 16 * GB)).toBe('llama3.2:1b');
    expect(pickClassifierModel(installed, 8 * GB)).toBe('llama3.2:1b');
    // Any other local model works: the lightest one that can write text and fits the memory.
    const others = [
      { name: 'big:70b', size: 40e9 },
      { name: 'nomic-embed-text', size: 3e8 },
      { name: 'all-minilm', size: 4e7 },
      { name: 'odd-name', size: 5e7, details: { family: 'nomic-bert' } },
      { name: 'gpt-oss:120b-cloud', size: 300 },
      { name: 'mid:8b', size: 5e9 },
    ];
    expect(pickClassifierModel(others, 32 * GB)).toBe('mid:8b');
    // Unasked, a small Mac doesn't take a model that would crowd its memory.
    expect(pickClassifierModel(others, 8 * GB)).toBeUndefined();
    // Asked, it does, even one the automatic pick passed over.
    expect(classifierModelChoice(others, 'big:70b', 8 * GB)).toBe('big:70b');
    expect(pickClassifierModel([{ name: 'nomic-embed-text' }], 32 * GB)).toBeUndefined();
    expect(pickClassifierModel([{ name: 'gpt-oss:120b-cloud' }], 32 * GB)).toBeUndefined();
    // A model set in settings wins, but only when it's installed.
    expect(classifierModelChoice(installed, 'gpt-oss:20b', 8 * GB)).toBe('gpt-oss:20b');
    expect(classifierModelChoice(installed, 'mistral:7b', 8 * GB)).toBeUndefined();
    expect(classifierModelChoice([{ name: 'mistral:latest' }], 'mistral', 8 * GB)).toBe('mistral');
    expect(classifierModelChoice(installed, undefined, 8 * GB)).toBe('llama3.2:1b');
    expect(classifierRuntime(8)).toEqual({
      numCtx: 4096,
      numPredict: 256,
      numThread: 4,
      keepAlive: '1m',
      think: false,
    });
    expect(classifierRuntime(1).numThread).toBe(1);
  });

  it('keeps a model set in settings off the cloud, like the automatic pick', () => {
    const cloud = [{ name: 'gpt-oss:120b-cloud', size: 300 }];
    expect(classifierModelChoice(cloud, 'gpt-oss:120b-cloud', 32 * GB)).toBeUndefined();
    // Sol review: a local name copied from a cloud model still runs on Ollama's servers.
    const alias = [{ name: 'labeller:latest', remote_host: 'https://ollama.com:443', size: 300 }];
    expect(classifierModelChoice(alias, 'labeller', 32 * GB)).toBeUndefined();
    expect(classifierModelChoice(alias, undefined, 32 * GB)).toBeUndefined();
    // Even under a name Vigil prefers.
    const preferred = recommendedClassifierModel(32 * GB);
    const copied = [{ name: preferred, remote_host: 'https://ollama.com:443', size: 300 }];
    expect(classifierModelChoice(copied, undefined, 32 * GB)).toBeUndefined();
  });

  // Sol council review: shortening first could cut a token into a piece no pattern knows.
  it('redacts an agent command before shortening it', () => {
    const token = 'ghp_' + 'A1b2C3d4E5'.repeat(4);
    const command = `${'echo ok; '.repeat(28)}curl -H "Authorization: Bearer ${token}" x`;
    // The 300-character cut lands inside the token.
    expect(command.indexOf(token)).toBeLessThan(300);
    expect(command.indexOf(token) + token.length).toBeGreaterThan(300);
    const line = eventLine({
      id: 'e-agent',
      ts: 1,
      source: 'test',
      kind: 'agent.tool_request',
      agent: { host: 'claude-code' },
      tool: 'Bash',
      command,
    } as SensorEvent);
    expect(line).not.toContain(token.slice(0, 11));
  });

  it('writes one short line per event', () => {
    expect(eventLine(exec('e1', '/Users/Shared/.x/run'))).toBe(
      'process started /Users/Shared/.x/run [unsigned] parent=/bin/zsh',
    );
  });

  it('asks only for flagged events by short key and treats the rest as benign', async () => {
    const inputs: AdapterRunInput[] = [];
    const ollama: ProviderAdapter = {
      id: 'ollama',
      probe: async () => ({ provider: 'ollama', state: 'ready' }),
      run: async (input) => {
        inputs.push(input);
        return {
          kind: 'ok',
          json: {
            suspicious: ['e1', 'e9'],
            unusual: ['e1'],
          },
          audit: audit(),
        };
      },
    };
    const log: PromptLogEntry[] = [];
    const runner = createAiRunner({
      settings: { ...defaultAiSettings('/tmp/v'), mode: 'local', order: ['ollama'] },
      adapters: [ollama],
      log: { record: (e) => log.push(e) },
    });
    const classifier = createEventClassifier({
      runner,
      maxEventsPerBatch: 2,
      maxBatchesPerHour: 10,
    });
    const result = await classifier.classify([
      exec('evt-a', '/Users/Shared/.x/run'),
      exec('evt-b', '/Applications/Safari.app/Contents/MacOS/Safari'),
      exec('evt-c', '/usr/bin/true'),
    ]);
    expect(result).toMatchObject({
      ok: true,
      labels: [
        {
          eventId: 'evt-a',
          label: 'suspicious',
          // Local labels are hints: they tag the event but don't reorder the feed.
          score: 0,
          reason: 'Local model hint: suspicious',
          by: 'model',
          tier: 'local',
        },
        { eventId: 'evt-b', label: 'benign', score: 0, reason: '', by: 'model', tier: 'local' },
      ],
      deferred: ['evt-c'],
    });
    // Short keys instead of event ids keep the model's answer small.
    expect(inputs[0]!.userPrompt).toContain('e2 process started /Applications/Safari.app');
    expect(inputs[0]!.userPrompt).not.toContain('evt-');
    expect(inputs[0]!.userPrompt).not.toContain('/usr/bin/true');
    // Every batch shows up in the prompt log, which is what the activity feed reads.
    expect(log.map((e) => [e.purpose, e.provider, e.outcome])).toEqual([
      ['classify', 'ollama', 'ok'],
    ]);
  });

  it('waits when the Mac is busy or the hourly budget is spent', async () => {
    const ollama = ready('ollama', { suspicious: [], unusual: [] });
    const runner = createAiRunner({
      settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
      adapters: [ollama],
      log: { record: () => {} },
    });
    let busy = true;
    let now = 0;
    const classifier = createEventClassifier({
      runner,
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 1,
      isBusy: () => busy,
      now: () => now,
    });
    expect(await classifier.classify([exec('e1', '/a')])).toMatchObject({
      ok: false,
      reason: 'busy',
      deferred: ['e1'],
    });
    busy = false;
    expect((await classifier.classify([exec('e1', '/a')])).ok).toBe(true);
    expect(await classifier.classify([exec('e2', '/b')])).toMatchObject({ reason: 'budget' });
    now += 3_600_001;
    expect((await classifier.classify([exec('e2', '/b')])).ok).toBe(true);
    expect(ollama.runs).toBe(2);
  });

  it('still labels a batch now and then on a Mac that is always busy', async () => {
    const ollama = ready('ollama', { suspicious: [], unusual: [] });
    let now = 0;
    const classifier = createEventClassifier({
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
        adapters: [ollama],
        log: { record: () => {} },
      }),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 60,
      busyReason: () => why,
      now: () => now,
    });
    const why: 'power' | 'load' | undefined = 'load';
    expect(await classifier.classify([exec('e1', '/a')])).toMatchObject({ reason: 'busy' });
    now += DEFAULT_MAX_BUSY_WAIT_MS;
    expect((await classifier.classify([exec('e1', '/a')])).ok).toBe(true);
    // Then it waits again.
    now += 60_000;
    expect(await classifier.classify([exec('e2', '/b')])).toMatchObject({ reason: 'busy' });
    expect(ollama.runs).toBe(1);
  });

  it('never gives way on battery or when the Mac is hot, however long it waited', async () => {
    const ollama = ready('ollama', { suspicious: [], unusual: [] });
    let now = 0;
    const clock = {};
    const make = () =>
      createEventClassifier({
        runner: createAiRunner({
          settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
          adapters: [ollama],
          log: { record: () => {} },
        }),
        maxEventsPerBatch: 5,
        maxBatchesPerHour: 60,
        busyReason: () => 'power',
        clock,
        now: () => now,
      });
    now += 10 * DEFAULT_MAX_BUSY_WAIT_MS;
    expect(await make().classify([exec('e1', '/a')])).toMatchObject({ reason: 'busy' });
    expect(ollama.runs).toBe(0);
    // An isBusy alone (no reason) never gives way either.
    const plain = createEventClassifier({
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
        adapters: [ollama],
        log: { record: () => {} },
      }),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 60,
      isBusy: () => true,
      now: () => now,
    });
    now += 10 * DEFAULT_MAX_BUSY_WAIT_MS;
    expect(await plain.classify([exec('e1', '/a')])).toMatchObject({ reason: 'busy' });
  });

  it('keeps the busy wait across a rebuilt classifier', async () => {
    const ollama = ready('ollama', { suspicious: [], unusual: [] });
    let now = 0;
    const clock = {};
    const make = () =>
      createEventClassifier({
        runner: createAiRunner({
          settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
          adapters: [ollama],
          log: { record: () => {} },
        }),
        maxEventsPerBatch: 5,
        maxBatchesPerHour: 60,
        busyReason: () => 'load',
        clock,
        now: () => now,
      });
    make();
    now += DEFAULT_MAX_BUSY_WAIT_MS;
    // A settings change rebuilt it; the wait it already did still counts.
    expect((await make().classify([exec('e1', '/a')])).ok).toBe(true);
  });

  it('charges local batches by CPU time, so a slow Mac does fewer', async () => {
    let now = 0;
    const slow: ProviderAdapter = {
      id: 'ollama',
      probe: async () => ({ provider: 'ollama', state: 'ready' }),
      run: async () => {
        now += 20_000; // 20 s wall on 2 threads = 40 CPU-seconds
        return { kind: 'ok', json: { suspicious: [], unusual: [] }, audit: audit() };
      },
    };
    const classifier = createEventClassifier({
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
        adapters: [slow],
        log: { record: () => {} },
        now: () => now,
      }),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 60,
      maxCpuSecondsPerHour: 72,
      cpuThreads: 2,
      now: () => now,
    });
    expect((await classifier.classify([exec('a', '/a')])).ok).toBe(true); // 40 s used
    expect((await classifier.classify([exec('b', '/b')])).ok).toBe(true); // 80 s used
    expect(await classifier.classify([exec('c', '/c')])).toMatchObject({ reason: 'budget' });
    now += 3_600_000;
    expect((await classifier.classify([exec('c', '/c')])).ok).toBe(true);
  });

  it('does not charge the Mac for batches a cloud provider ran', async () => {
    let now = 0;
    const cloud: ProviderAdapter = {
      id: 'claude',
      probe: async () => ({ provider: 'claude', state: 'ready' }),
      run: async () => {
        now += 60_000;
        return { kind: 'ok', json: { suspicious: [], unusual: [] }, audit: audit() };
      },
    };
    const classifier = createEventClassifier({
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), mode: 'cloud', order: ['claude'] },
        adapters: [cloud],
        log: { record: () => {} },
        now: () => now,
      }),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 60,
      maxCpuSecondsPerHour: 72,
      cpuThreads: 4,
      now: () => now,
    });
    for (const id of ['a', 'b', 'c'])
      expect((await classifier.classify([exec(id, '/x')])).ok).toBe(true);
  });

  it('comes with the AI when labelling is on', () => {
    const ai = createVigilAi({
      settings: defaultAiSettings('/tmp/v'),
      log: { record: () => {} },
      pins: memoryPinStore(),
    });
    expect(ai.classifier).toBeDefined();
    const off = createVigilAi({
      settings: {
        ...defaultAiSettings('/tmp/v'),
        classifier: { ...defaultAiSettings('/tmp/v').classifier, enabled: false },
      },
      log: { record: () => {} },
      pins: memoryPinStore(),
    });
    expect(off.classifier).toBeUndefined();
  });
});

describe('Jev as the event labeller', () => {
  const jevReply = {
    model: 'jev-1.13.0',
    answers: {
      e1: {
        type: 'choice',
        choice: 'suspicious',
        probabilities: { benign: 0.1, unusual: 0.2, suspicious: 0.7 },
        confidence: 0.64,
      },
      e2: {
        type: 'choice',
        choice: 'benign',
        probabilities: { benign: 0.96, unusual: 0.04, suspicious: 0 },
        confidence: 0.9,
      },
      e9: { type: 'choice', choice: 'suspicious', probabilities: {}, confidence: 1 },
    },
    usage: { input_tokens: 1000, output_tokens: 20 },
  };

  function jevFetch(reply: unknown, status = 200) {
    const calls: Array<{ url: string; auth: string; body: Record<string, unknown> }> = [];
    const f = (async (url: string, init: RequestInit) => {
      calls.push({
        url,
        auth: String((init.headers as Record<string, string>).authorization),
        body: JSON.parse(String(init.body)),
      });
      return status === 200 ? Response.json(reply) : new Response('{}', { status });
    }) as unknown as typeof fetch;
    return { f, calls };
  }

  it('redacts event lines before they leave the Mac, and in the prompt log', async () => {
    const { f, calls } = jevFetch(jevReply);
    const log: PromptLogEntry[] = [];
    const secret = 'abcdefghijklmnopqrstuvwxyz0123456789';
    await createJevClient({
      getApiKey: async () => 'ts-key',
      log: { record: (e) => log.push(e) },
      fetch: f,
      redaction: { username: 'alex' },
    }).label([
      { id: 'a', line: `process started /usr/bin/curl args=-H Authorization:Bearer ${secret}` },
      { id: 'b', line: 'process started /usr/bin/true parent=/Users/alex/run' },
    ]);
    const body = calls[0]!.body as { state: Record<string, string> };
    for (const text of [JSON.stringify(body), log[0]!.userPrompt]) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain('/Users/alex');
    }
    expect(body.state.e2).toBe('process started /usr/bin/true parent=/Users/<user>/run');
  });

  it('asks one choice question per event and turns probabilities into labels', async () => {
    const { f, calls } = jevFetch(jevReply);
    const log: PromptLogEntry[] = [];
    const jev = createJevClient({
      getApiKey: async () => 'ts-key',
      log: { record: (e) => log.push(e) },
      fetch: f,
    });
    const local = ready('ollama', { labels: [] });
    const classifier = createEventClassifier({
      jev,
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
        adapters: [local],
        log: { record: () => {} },
      }),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 5,
    });
    const result = await classifier.classify([
      exec('evt-a', '/Users/Shared/.x/run'),
      exec('evt-b', '/usr/bin/true'),
      exec('evt-c', '/bin/ls'),
    ]);

    expect(calls[0]!.url).toBe('https://api.typesafe.ai/v1/systemone');
    expect(calls[0]!.auth).toBe('Bearer ts-key');
    expect(calls[0]!.body).toMatchObject({
      model: 'jev-latest',
      state: { e1: 'process started /Users/<user>/.x/run [unsigned] parent=/bin/zsh' },
      questions: { e1: { type: 'choice', criteria: { benign: expect.any(String) } } },
    });
    expect(Object.keys(calls[0]!.body.questions as object)).toEqual(['e1', 'e2', 'e3']);
    expect(result).toMatchObject({
      ok: true,
      labels: [
        {
          eventId: 'evt-a',
          label: 'suspicious',
          by: 'jev',
          reason: 'Jev: 70% suspicious, confidence 0.64',
        },
        { eventId: 'evt-b', label: 'benign', by: 'jev' },
      ],
      deferred: ['evt-c'],
    });
    if (result.ok) expect(result.labels[0]!.score).toBeCloseTo(0.8);
    expect(local.runs).toBe(0);
    expect(log[0]).toMatchObject({ provider: 'jev', purpose: 'classify', outcome: 'ok' });
    expect(log[0]!.usage?.costUsd).toBeCloseTo(0.000042);
  });

  it('falls back to the local model when Jev refuses the key, is busy, or the cap is spent', async () => {
    for (const [status, allowed] of [
      [401, true],
      [529, true],
      [200, false],
    ] as const) {
      const { f, calls } = jevFetch(jevReply, status);
      const local = ready('ollama', {
        suspicious: [],
        unusual: ['e1'],
      });
      const classifier = createEventClassifier({
        jev: createJevClient({ getApiKey: async () => 'k', log: { record: () => {} }, fetch: f }),
        jevAllowed: async () => allowed,
        runner: createAiRunner({
          settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
          adapters: [local],
          log: { record: () => {} },
        }),
        maxEventsPerBatch: 5,
        maxBatchesPerHour: 5,
      });
      const result = await classifier.classify([exec('evt-a', '/Users/Shared/.x/run')]);
      expect(result).toMatchObject({ ok: true, labels: [{ eventId: 'evt-a', by: 'model' }] });
      expect(calls.length).toBe(allowed ? 1 : 0);
      expect(local.runs).toBe(1);
    }
  });

  it('says the cap held Jev back when no local model can take over', async () => {
    const { f, calls } = jevFetch(jevReply);
    const log: PromptLogEntry[] = [];
    const ollama: ProviderAdapter = {
      id: 'ollama',
      probe: async () => ({ provider: 'ollama', state: 'not_installed' }),
      run: async () => ({ kind: 'error', message: 'x', audit: audit() }),
    };
    const classifier = createEventClassifier({
      jev: createJevClient({ getApiKey: async () => 'k', log: { record: () => {} }, fetch: f }),
      jevAllowed: async () => false,
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
        adapters: [ollama],
        log: { record: (e) => log.push(e) },
      }),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 5,
    });
    const result = await classifier.classify([exec('evt-a', '/Users/Shared/.x/run')]);
    expect(result).toMatchObject({ ok: false, reason: 'failed', detail: MONTHLY_CAP_HELD });
    expect(calls).toHaveLength(0);
    // The attempt that reached no AI is still in the log.
    expect(log).toEqual([
      expect.objectContaining({ purpose: 'classify', provider: null, outcome: 'no_provider' }),
    ]);
  });

  it('never sends events without a key, or over plain http', async () => {
    const { f, calls } = jevFetch(jevReply);
    const noKey = createJevClient({
      getApiKey: async () => undefined,
      log: { record: () => {} },
      fetch: f,
    });
    expect(await noKey.label([{ id: 'a', line: 'x' }])).toEqual({
      ok: false,
      detail: 'Add a TypeSafe or OpenRouter API key.',
    });
    const http = createJevClient({
      baseUrl: 'http://api.typesafe.ai/v1',
      getApiKey: async () => 'k',
      log: { record: () => {} },
      fetch: f,
    });
    expect((await http.label([{ id: 'a', line: 'x' }])).ok).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('reaches Jev through OpenRouter with the OpenRouter key when there is no TypeSafe key', async () => {
    const { f, calls } = jevFetch({ ...jevReply, usage: { input_tokens: 1000, cost: 0.00005 } });
    const log: PromptLogEntry[] = [];
    const jev = createJevClient({
      getApiKey: async () => undefined,
      getOpenRouterApiKey: async () => 'or-key',
      log: { record: (e) => log.push(e) },
      fetch: f,
    });
    expect((await jev.label([{ id: 'a', line: 'x' }])).ok).toBe(true);
    expect(calls[0]).toMatchObject({
      url: 'https://openrouter.ai/api/alpha/decisions',
      auth: 'Bearer or-key',
      body: { model: '~typesafe/jev-latest' },
    });
    // OpenRouter reports its own cost, which the spending page uses.
    expect(log[0]!.usage?.costUsd).toBe(0.00005);

    // A TypeSafe key wins, so the OpenRouter key isn't sent anywhere.
    const both = jevFetch(jevReply);
    await createJevClient({
      getApiKey: async () => 'ts-key',
      getOpenRouterApiKey: async () => 'or-key',
      log: { record: () => {} },
      fetch: both.f,
    }).label([{ id: 'a', line: 'x' }]);
    expect(both.calls.map((c) => c.auth)).toEqual(['Bearer ts-key']);
  });

  it('uses the OpenRouter API connection for Jev only outside local mode', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return url === 'https://openrouter.ai/api/alpha/decisions'
        ? Response.json(jevReply)
        : new Response('{}', { status: 503 });
    });
    try {
      // Claude would label first when signed in; these check Jev's routing on its own.
      const defaults = defaultAiSettings('/tmp/v');
      const base = { ...defaults, claude: { ...defaults.claude, enabled: false } };
      const opts = {
        log: { record: () => {} },
        pins: memoryPinStore(),
        getApiKey: async () => 'or',
      };
      const events = [exec('evt-a', '/Users/Shared/.x/run')];
      await createVigilAi({ ...opts, settings: { ...base, mode: 'local' } }).classifier!.classify(
        events,
      );
      expect(urls.some((u) => u.includes('openrouter.ai'))).toBe(false);
      const both = await createVigilAi({ ...opts, settings: base }).classifier!.classify(events);
      expect(both).toMatchObject({ ok: true, labels: [{ by: 'jev' }] });
      // Another API (not OpenRouter) never gets Jev requests.
      urls.length = 0;
      await createVigilAi({
        ...opts,
        settings: {
          ...base,
          api: { ...base.api, preset: 'custom', baseUrl: 'https://api.example.com/v1' },
        },
      }).classifier!.classify(events);
      expect(urls.some((u) => u.includes('decisions'))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Sol council review, round 2: the wired labeller, not only the picker, refuses a saved cloud model.
  it('never labels on a cloud model saved in settings', async () => {
    const chats: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url.endsWith('/api/tags'))
        return Response.json({ models: [{ name: 'gpt-oss:120b-cloud', size: 300 }] });
      if (url.endsWith('/api/chat')) {
        chats.push(String((JSON.parse(String(init?.body)) as { model?: string }).model));
        return Response.json({
          message: { role: 'assistant', content: '{"suspicious":[],"unusual":[]}' },
        });
      }
      return new Response('{}', { status: 503 });
    });
    try {
      const defaults = defaultAiSettings('/tmp/v');
      const settings = {
        ...defaults,
        mode: 'local' as const,
        claude: { ...defaults.claude, enabled: false },
        classifier: { ...defaults.classifier, enabled: true, model: 'gpt-oss:120b-cloud' },
      };
      const ai = createVigilAi({ settings, log: { record: () => {} }, pins: memoryPinStore() });
      const out = await ai.classifier!.classify([exec('evt-c', '/Users/Shared/.x/run')]);
      expect(out.ok).toBe(false);
      expect(chats).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('rejects malformed Jev probabilities instead of clamping them into certainty', async () => {
    const { f } = jevFetch({
      model: 'jev-1.13.0',
      answers: {
        e1: {
          type: 'choice',
          choice: 'suspicious',
          probabilities: { benign: 0.05, unusual: 0.1, suspicious: 0.85 },
          confidence: 0.9,
        },
        // Out-of-range probability and missing confidence should be dropped, not clamped.
        e2: {
          type: 'choice',
          choice: 'benign',
          probabilities: { benign: 1.5, unusual: -0.2, suspicious: 0 },
          confidence: 0.8,
        },
        e3: {
          type: 'choice',
          choice: 'benign',
          probabilities: { benign: 0.9 },
          confidence: 0.9,
        },
      },
      usage: { input_tokens: 100 },
    });
    const jev = createJevClient({
      getApiKey: async () => 'k',
      log: { record: () => {} },
      fetch: f,
    });
    const res = await jev.label([
      { id: 'a', line: 'x' },
      { id: 'b', line: 'y' },
      { id: 'c', line: 'z' },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.answers.map((a) => a.id)).toEqual(['a']);
      expect(res.model).toBe('jev-1.13.0');
      expect(typeof res.durationMs).toBe('number');
    }
  });

  it('runs Jev first, escalates only uncertain or skipped events to Haiku, and ignores local CPU load', async () => {
    const { f } = jevFetch({
      model: 'jev-1.13.0',
      answers: {
        // High-confidence benign: stays on Jev, never escalated.
        e1: {
          type: 'choice',
          choice: 'benign',
          probabilities: { benign: 0.95, unusual: 0.04, suspicious: 0.01 },
          confidence: 0.91,
        },
        // Low-confidence / mid-band suspicious: escalated to Haiku.
        e2: {
          type: 'choice',
          choice: 'suspicious',
          probabilities: { benign: 0.3, unusual: 0.25, suspicious: 0.45 },
          confidence: 0.38,
        },
        // e3 omitted: skipped by Jev, escalated to Haiku.
      },
      usage: { input_tokens: 200 },
    });
    const haikuInputs: string[] = [];
    const haiku: ProviderAdapter = {
      id: 'claude',
      probe: async () => ({ provider: 'claude', state: 'ready' }),
      run: async (input) => {
        haikuInputs.push(input.userPrompt);
        return { kind: 'ok', json: { suspicious: ['e1'], unusual: ['e2'] }, audit: audit() };
      },
    };
    const local = ready('ollama', { suspicious: [], unusual: [] });
    const log: PromptLogEntry[] = [];
    const classifier = createEventClassifier({
      jev: createJevClient({
        getApiKey: async () => 'k',
        log: { record: (e) => log.push(e) },
        fetch: f,
      }),
      escalate: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['claude'] },
        adapters: [haiku],
        log: { record: (e) => log.push(e) },
      }),
      runner: createAiRunner({
        settings: { ...defaultAiSettings('/tmp/v'), order: ['ollama'] },
        adapters: [local],
        log: { record: (e) => log.push(e) },
      }),
      busyReason: () => 'load',
      maxCpuSecondsPerHour: 0,
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 5,
    });
    const result = await classifier.classify([
      exec('evt-1', '/usr/bin/true'),
      exec('evt-2', '/tmp/ambiguous'),
      exec('evt-3', '/tmp/missed'),
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const byId = new Map(result.labels.map((l) => [l.eventId, l]));
      expect(byId.get('evt-1')).toMatchObject({
        label: 'benign',
        by: 'jev',
        tier: 'jev',
        confidence: 0.91,
        probabilities: { benign: 0.95, unusual: 0.04, suspicious: 0.01 },
      });
      expect(byId.get('evt-2')).toMatchObject({
        label: 'suspicious',
        by: 'model',
        tier: 'cloud',
        escalated: true,
      });
      expect(byId.get('evt-3')).toMatchObject({
        label: 'unusual',
        by: 'model',
        tier: 'cloud',
        escalated: true,
      });
    }
    // Haiku only saw the 2 escalated events, not the confident benign event.
    expect(haikuInputs).toHaveLength(1);
    expect(haikuInputs[0]).not.toContain('/usr/bin/true');
    expect(haikuInputs[0]).toContain('/tmp/ambiguous');
    expect(haikuInputs[0]).toContain('/tmp/missed');
    expect(local.runs).toBe(0);
    expect(log[0]).toMatchObject({ provider: 'jev', itemCount: 3 });
    expect(typeof log[0]!.durationMs).toBe('number');
  });

  it('is never used in local mode', async () => {
    const hosts: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      hosts.push(new URL(url).host);
      return new URL(url).host === 'api.typesafe.ai'
        ? Response.json(jevReply)
        : new Response('{}', { status: 503 });
    });
    try {
      // Claude would label first when signed in; these check Jev's routing on its own.
      const defaults = defaultAiSettings('/tmp/v');
      const base = { ...defaults, claude: { ...defaults.claude, enabled: false } };
      const opts = {
        log: { record: () => {} },
        pins: memoryPinStore(),
        getJevApiKey: async () => 'k',
      };
      const events = [exec('evt-a', '/Users/Shared/.x/run')];
      await createVigilAi({ ...opts, settings: { ...base, mode: 'local' } }).classifier!.classify(
        events,
      );
      expect(hosts).not.toContain('api.typesafe.ai');
      const both = await createVigilAi({ ...opts, settings: base }).classifier!.classify(events);
      expect(hosts).toContain('api.typesafe.ai');
      expect(both).toMatchObject({ ok: true, labels: [{ by: 'jev' }] });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('Claude Haiku as the first event labeller (on an API key)', () => {
  const runnerOf = (adapter: ProviderAdapter) =>
    createAiRunner({
      settings: { ...defaultAiSettings('/tmp/v'), order: [adapter.id] },
      adapters: [adapter],
      log: { record: () => {} },
    });

  it('labels before Jev and the local model when Claude answers', async () => {
    const claude = ready('claude', { suspicious: ['e1'], unusual: [] });
    const local = ready('ollama', { suspicious: [], unusual: [] });
    const jevLabel = vi.fn();
    const classifier = createEventClassifier({
      first: runnerOf(claude),
      jev: { label: jevLabel },
      runner: runnerOf(local),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 5,
    });
    const result = await classifier.classify([exec('evt-a', '/Users/Shared/.x/run')]);
    expect(result).toMatchObject({
      ok: true,
      labels: [{ eventId: 'evt-a', label: 'suspicious', by: 'model', score: 0.9 }],
    });
    expect(claude.runs).toBe(1);
    expect(jevLabel).not.toHaveBeenCalled();
    expect(local.runs).toBe(0);
  });

  it('hands over to Jev, then the local model, when Claude is not signed in', async () => {
    const claude = {
      ...ready('claude'),
      probe: async () => ({ provider: 'claude' as const, state: 'needs_sign_in' as const }),
    };
    const local = ready('ollama', { suspicious: [], unusual: ['e1'] });
    const jevLabel = vi.fn(async () => ({ ok: false as const, detail: 'Jev is busy.' }));
    const classifier = createEventClassifier({
      first: runnerOf(claude),
      jev: { label: jevLabel },
      runner: runnerOf(local),
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 5,
    });
    const result = await classifier.classify([exec('evt-a', '/Users/Shared/.x/run')]);
    expect(result).toMatchObject({
      ok: true,
      labels: [{ eventId: 'evt-a', label: 'unusual', score: 0 }],
    });
    expect(jevLabel).toHaveBeenCalledTimes(1);
    expect(local.runs).toBe(1);
  });

  it('is never built on a Claude plan, so labelling goes to Jev', async () => {
    const hosts: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      hosts.push(new URL(url).host);
      return new URL(url).host === 'api.typesafe.ai'
        ? Response.json({
            model: 'jev-1.13.0',
            answers: {
              e1: {
                type: 'choice',
                choice: 'unusual',
                probabilities: { benign: 0.2, unusual: 0.7, suspicious: 0.1 },
                confidence: 0.6,
              },
            },
          })
        : new Response('{}', { status: 503 });
    });
    try {
      const defaults = defaultAiSettings('/tmp/v');
      const events = [exec('evt-a', '/Users/Shared/.x/run')];
      const opts = {
        log: { record: () => {} },
        pins: memoryPinStore(),
        getJevApiKey: async () => 'k',
      };
      for (const claude of [
        // Plan only, even with a key the app could hand over.
        { ...defaults.claude, mode: 'subscription' as const },
        // Plan allowed alongside key mode, but no key.
        { ...defaults.claude, allowPlan: true },
      ]) {
        const ai = createVigilAi({
          ...opts,
          ...(claude.mode === 'subscription' ? { getAnthropicApiKey: async () => 'sk' } : {}),
          settings: { ...defaults, claude },
        });
        const result = await ai.classifier!.classify(events);
        expect(result).toMatchObject({ ok: true, labels: [{ by: 'jev' }] });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("runs inside the main runner's background share", () => {
    const main = runnerOf(ready('claude'));
    const second = createAiRunner({
      settings: defaultAiSettings('/tmp/v'),
      adapters: [],
      log: { record: () => {} },
      quota: main.quota,
    });
    expect(second.quota).toBe(main.quota);
  });

  it('is Claude Haiku 4.5', () => {
    expect(CLASSIFIER_CLAUDE_MODEL).toBe('claude-haiku-4-5-20251001');
  });

  it('never builds or calls Jev when pausedByVigil includes jev', async () => {
    const hosts: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      hosts.push(new URL(url).host);
      return new Response('{}', { status: 503 });
    });
    try {
      const defaults = defaultAiSettings('/tmp/v');
      const ai = createVigilAi({
        settings: { ...defaults, pausedByVigil: ['jev'] },
        log: { record: () => {} },
        pins: memoryPinStore(),
        getJevApiKey: async () => 'ts-key',
      });
      expect(ai.jev).toBeUndefined();
      await ai.classifier!.classify([exec('evt-paused', '/tmp/x')]);
      expect(hosts).not.toContain('api.typesafe.ai');
      expect(hosts).not.toContain('openrouter.ai');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('does not burn hourly batch budget when held on local CPU load after Jev or Haiku cap hold', async () => {
    const now = 0;
    let load: 'load' | undefined = 'load';
    const jevLabel = vi.fn();
    const haikuAdapter = ready('claude', { suspicious: [], unusual: [] });
    const base = defaultAiSettings('/tmp/v');
    const haiku = createAiRunner({
      settings: {
        ...base,
        order: ['claude'],
        claude: { ...base.claude, mode: 'apiKey' },
        quota: { ...base.quota, apiKeyMonthlyCapUsd: 1 },
      },
      adapters: [haikuAdapter],
      log: { record: () => {} },
      spentThisMonthUsd: async () => 2,
      now: () => now,
    });
    const local = ready('ollama', { suspicious: [], unusual: [] });
    const classifier = createEventClassifier({
      jev: { label: jevLabel },
      jevAllowed: async () => false,
      escalate: haiku,
      runner: createAiRunner({
        settings: { ...base, order: ['ollama'] },
        adapters: [local],
        log: { record: () => {} },
        now: () => now,
      }),
      runnerIsLocal: true,
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 2,
      busyReason: () => load,
      now: () => now,
    });
    // Repeated holds while Mac is under CPU load must not consume maxBatchesPerHour
    // or send any cloud/local calls when the shared API-key monthly cap is reached.
    for (let i = 0; i < 4; i++) {
      expect(await classifier.classify([exec(`h${i}`, '/tmp/x')])).toMatchObject({
        ok: false,
        reason: 'busy',
      });
    }
    expect(jevLabel).not.toHaveBeenCalled();
    expect(haikuAdapter.runs).toBe(0);
    expect(local.runs).toBe(0);
    load = undefined;
    expect((await classifier.classify([exec('ok1', '/tmp/x')])).ok).toBe(true);
    expect((await classifier.classify([exec('ok2', '/tmp/x')])).ok).toBe(true);
    expect(await classifier.classify([exec('over', '/tmp/x')])).toMatchObject({
      ok: false,
      reason: 'budget',
    });

    // Also verify Haiku-only (without Jev) cap refusal + local CPU load hold burns zero slots.
    let haikuOnlyLoad: 'load' | undefined = 'load';
    const local2 = ready('ollama', { suspicious: [], unusual: [] });
    const haikuOnly = createEventClassifier({
      escalate: haiku,
      runner: createAiRunner({
        settings: { ...base, order: ['ollama'] },
        adapters: [local2],
        log: { record: () => {} },
        now: () => now,
      }),
      runnerIsLocal: true,
      maxEventsPerBatch: 5,
      maxBatchesPerHour: 2,
      busyReason: () => haikuOnlyLoad,
      now: () => now,
    });
    for (let i = 0; i < 4; i++) {
      expect(await haikuOnly.classify([exec(`ho${i}`, '/tmp/x')])).toMatchObject({
        ok: false,
        reason: 'busy',
      });
    }
    expect(haikuAdapter.runs).toBe(0);
    expect(local2.runs).toBe(0);
    haikuOnlyLoad = undefined;
    expect((await haikuOnly.classify([exec('ho-ok1', '/tmp/x')])).ok).toBe(true);
    expect((await haikuOnly.classify([exec('ho-ok2', '/tmp/x')])).ok).toBe(true);
    expect(await haikuOnly.classify([exec('ho-over', '/tmp/x')])).toMatchObject({
      ok: false,
      reason: 'budget',
    });
  });
});
