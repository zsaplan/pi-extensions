import assert from 'node:assert/strict';
import {SessionManager} from '@earendil-works/pi-coding-agent';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {createServer, type ServerResponse} from 'node:http';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import test, {type TestContext} from 'node:test';
import type {TSchema} from 'typebox';
import {Check} from 'typebox/value';
import slackExtension from '../src/index.ts';
import {readSlackConfig} from '../src/config.ts';
import {SlackClient} from '../src/slack.ts';
import {registerThreadWatchTool} from '../src/thread-watch.ts';

const START = Date.UTC(2026, 10, 12, 0);
const CHANNEL = 'C12345678';
const THREAD = `${START / 1000 - 1}.000000`;
const ts = (index: number) =>
  `${START / 1000}.${String(index).padStart(6, '0')}`;
type Watch = {
  watchId: string;
  until: string;
  afterTs: string;
  checkCount: number;
  lastSuccessfulCheckAt?: string;
  retryNotBefore?: string;
  gapCount: number;
  gaps: Array<{from: string; to: string; reason: string}>;
};
interface Result {
  content: Array<{type: 'text'; text: string}>;
  details: {
    status: string;
    watch: Watch;
    messages: Array<{ts: string; text: string; truncated: boolean}>;
    hasMore: boolean;
    error?: string;
    note?: string;
    fullOutputPath?: string;
  };
  structuredContent: Result['details'];
  isError: boolean;
}
interface Tool {
  name: string;
  parameters: TSchema;
  outputSchema: TSchema;
  exposure: string;
  execute: (...args: unknown[]) => Promise<Result>;
}
interface Call {
  method: string;
  body: Record<string, string>;
  at: number;
}
type Handler = (call: Call, response: ServerResponse, index: number) => unknown;

async function fixture(
  t: TestContext,
  options: {
    nativeSleep?: boolean;
    timeoutMs?: number;
    oversleepMs?: number;
  } = {},
) {
  let now = START;
  const waits: number[] = [];
  const calls: Call[] = [];
  let handler: Handler = () => ({
    ok: true,
    messages: [{ts: THREAD, text: 'parent'}],
  });
  const directory = await mkdtemp(join(tmpdir(), 'pi-slack-watch-test-'));
  let session = SessionManager.create(directory, directory);
  session.appendMessage({
    role: 'user',
    content: 'Fixture watch request',
    timestamp: START,
  });
  const root = session.getLeafId()!;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    assert.equal(request.headers.authorization, 'Bearer fixture-user');
    assert.match(
      String(request.headers['content-type']),
      /^application\/x-www-form-urlencoded/,
    );
    const call = {
      method: request.url!.split('/').pop()!,
      body: Object.fromEntries(
        new URLSearchParams(Buffer.concat(chunks).toString()),
      ),
      at: now,
    };
    calls.push(call);
    assert.equal(call.method, 'conversations.replies');
    const payload = handler(call, response, calls.length);
    if (payload !== undefined) {
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(payload));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = readSlackConfig({
    SLACK_USER_TOKEN: 'fixture-user',
    PI_SLACK_API_BASE_URL: `http://127.0.0.1:${address.port}/api`,
  }).settings!;
  let tool: Tool;
  let shutdown: () => Promise<void>;
  function register() {
    registerThreadWatchTool(
      {
        on(event: string, callback: () => Promise<void>) {
          if (event === 'session_shutdown') shutdown = callback;
        },
        appendEntry(type: string, data: unknown) {
          session.appendCustomEntry(type, data);
        },
        registerTool(value: Tool) {
          tool = value;
        },
      } as never,
      {
        client: kind => {
          assert.equal(kind, 'user');
          return new SlackClient(config);
        },
        runtime: {
          now: () => now,
          requestTimeoutMs: options.timeoutMs ?? 30000,
          ...(options.nativeSleep
            ? {}
            : {
                sleep: async (milliseconds: number, signal: AbortSignal) => {
                  signal.throwIfAborted();
                  waits.push(milliseconds);
                  now += milliseconds + (options.oversleepMs ?? 0);
                  options.oversleepMs = 0;
                },
              }),
        },
      },
    );
  }
  register();
  t.after(async () => {
    await shutdown();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(directory, {recursive: true, force: true});
  });
  async function run(
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (result: unknown) => void,
    record = true,
  ) {
    assert.ok(Check(tool.parameters, params));
    const value = await tool.execute('fixture-call', params, signal, onUpdate, {
      sessionManager: session,
    });
    assert.ok(Check(tool.outputSchema, value.structuredContent));
    assert.deepEqual(value.details, value.structuredContent);
    assert.doesNotMatch(JSON.stringify(value), /fixture-user/);
    if (record)
      session.appendMessage({
        role: 'toolResult',
        toolName: tool.name,
        toolCallId: 'fixture-call',
        content: value.content,
        details: value.details,
        isError: value.isError,
        timestamp: now,
      });
    return value.details;
  }
  return {
    calls,
    waits,
    run,
    root,
    start: (minutes = 300) => ({
      channel: CHANNEL,
      threadTs: THREAD,
      until: new Date(now + minutes * 60000).toISOString(),
    }),
    setHandler: (next: Handler) => {
      handler = next;
    },
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    now: () => now,
    session: () => session,
    reload: async () => {
      await shutdown();
      session = SessionManager.open(session.getSessionFile()!);
      register();
    },
    shutdown: () => shutdown(),
  };
}

test('foreground thread waiter: registered tools, real HTTP, session recovery, and bounded virtual time', async t => {
  const checks: Array<{name: string; status: string}> = [];
  async function scenario(
    name: string,
    run: (context: TestContext) => Promise<void>,
  ) {
    await t.test(name, async context => {
      try {
        await run(context);
        checks.push({name, status: 'passed'});
      } catch (error) {
        checks.push({name, status: 'failed'});
        throw error;
      }
    });
  }
  t.after(async () => {
    const directory = new URL('../tmp/thread-watch-e2e/', import.meta.url);
    await mkdir(directory, {recursive: true});
    await writeFile(
      new URL('report.json', directory),
      JSON.stringify(
        {
          command: 'node --test slack/test/thread-watch.test.ts',
          scope:
            'Registered waiter -> real local HTTP -> real Pi SessionManager. Fixture credentials only. Scheduling uses virtual time except native cancellation and request-timeout checks. No model calls or live Slack.',
          limits:
            'Not five-hour live acceptance, not continuity through host sleep, and not a test of upstream Slack enforcement.',
          checks,
        },
        null,
        2,
      ),
    );
  });

  await scenario(
    'five-hour quiet window completes once, with 60 internal checks and no deadline reset',
    async context => {
      const f = await fixture(context);
      let completed = false;
      let progressCount = 0;
      const params = f.start();
      const data = await f
        .run(params, undefined, () => {
          assert.equal(completed, false);
          progressCount++;
        })
        .then(value => {
          completed = true;
          return value;
        });
      assert.equal(data.status, 'expired');
      assert.equal(data.watch.checkCount, 60);
      assert.equal(f.calls.length, 60);
      assert.equal(progressCount, 60);
      assert.equal(f.now(), START + 5 * 3600000);
      assert.equal(data.watch.until, params.until);
      assert.equal(data.watch.afterTs, ts(0));
      assert.equal(data.watch.gapCount, 0);
      assert.match(data.note!, /does not confirm/);
      assert.ok(
        f.calls.every(
          call =>
            call.body.inclusive === 'false' &&
            call.body.latest === `${START / 1000 + 18000}.000000`,
        ),
      );
      const reads = f.calls.length;
      assert.equal(
        (await f.run({watchId: data.watch.watchId})).status,
        'expired',
      );
      assert.equal(f.calls.length, reads);
    },
  );

  await scenario(
    'a delayed timer exposes the actual 35-minute observation interval',
    async context => {
      const f = await fixture(context, {oversleepMs: 30 * 60000});
      f.setHandler((_call, _response, index) => ({
        ok: true,
        messages:
          index === 1
            ? []
            : [{ts: ts(1), text: 'caught up after delayed timer'}],
      }));
      const data = await f.run(f.start(60));
      assert.equal(data.status, 'updated');
      assert.equal(f.calls[1].at - f.calls[0].at, 35 * 60000);
      assert.ok(
        data.watch.gaps.some(
          gap => Date.parse(gap.to) - Date.parse(gap.from) === 35 * 60000,
        ),
      );
    },
  );

  await scenario(
    'the remaining deadline also bounds an unfinished HTTP request',
    async context => {
      const f = await fixture(context, {timeoutMs: 10000});
      f.setHandler(() => undefined);
      const started = Date.now();
      const data = await f.run({
        ...f.start(),
        until: new Date(f.now() + 30).toISOString(),
      });
      assert.equal(data.status, 'unavailable');
      assert.equal(data.watch.checkCount, 0);
      assert.ok(Date.now() - started < 3000);
      assert.equal(f.calls.length, 1);
    },
  );

  await scenario(
    'pagination and reload deliver all 55 replies without duplicates or persisted Slack cursors',
    async context => {
      const f = await fixture(context);
      const replies = Array.from({length: 55}, (_, index) => ({
        ts: ts(index + 1),
        text: `reply ${index + 1}`,
      }));
      f.setHandler(call => {
        const fresh = replies.filter(message => message.ts > call.body.oldest);
        const offset = Number(call.body.cursor?.split(':')[1] ?? 0);
        const end = offset + Math.min(15, Number(call.body.limit));
        return {
          ok: true,
          messages: fresh.slice(offset, end),
          response_metadata: {
            next_cursor: end < fresh.length ? `page:${end}` : '',
          },
        };
      });
      const first = await f.run({...f.start(), afterTs: THREAD});
      assert.equal(first.status, 'updated');
      assert.equal(first.messages.length, 50);
      assert.equal(first.watch.afterTs, ts(50));
      assert.equal(first.hasMore, true);
      const deadline = first.watch.until;
      f.session().appendCompaction('Fixture compaction', f.root, 100);
      await f.reload();
      const second = await f.run({watchId: first.watch.watchId});
      assert.equal(second.status, 'updated');
      assert.equal(second.watch.until, deadline);
      assert.deepEqual(
        [...first.messages, ...second.messages].map(message => message.ts),
        replies.map(message => message.ts),
      );
      assert.equal(second.watch.afterTs, ts(55));
      assert.equal(f.calls.at(-1)!.body.cursor, undefined);
      const checkpoints = f
        .session()
        .getBranch()
        .filter(entry => entry.type === 'custom');
      assert.doesNotMatch(
        JSON.stringify(checkpoints),
        /page:|reply 55|fixture-user/,
      );
      await assert.rejects(
        f.run({
          watchId: first.watch.watchId,
          until: new Date(START + 86400000).toISOString(),
        }),
        /only watchId/,
      );
    },
  );

  await scenario(
    'an undelivered batch is replayed after reload rather than skipped',
    async context => {
      const f = await fixture(context);
      f.setHandler(() => ({
        ok: true,
        messages: [{ts: ts(1), text: 'must not be skipped'}],
      }));
      const first = await f.run(f.start(), undefined, undefined, false);
      await f.reload();
      const replay = await f.run({watchId: first.watch.watchId});
      assert.deepEqual(replay.messages, first.messages);
    },
  );

  await scenario(
    'a real timer is cancelled promptly, and explicit resume preserves the interruption gap',
    async context => {
      const f = await fixture(context, {nativeSleep: true});
      const controller = new AbortController();
      const started = Date.now();
      const cancelled = await f.run(f.start(), controller.signal, () => {
        setTimeout(() => controller.abort(), 10);
      });
      assert.equal(cancelled.status, 'cancelled');
      assert.ok(Date.now() - started < 3000);
      assert.equal(f.calls.length, 1);
      f.advance(30 * 60000);
      await f.reload();
      f.setHandler(() => ({
        ok: true,
        messages: [{ts: ts(1), text: 'arrived during the pause'}],
      }));
      const resumed = await f.run({watchId: cancelled.watch.watchId});
      assert.equal(resumed.status, 'updated');
      assert.equal(resumed.watch.until, cancelled.watch.until);
      assert.ok(
        resumed.watch.gaps.some(
          gap =>
            gap.reason.includes('cancelled') &&
            Date.parse(gap.to) - Date.parse(gap.from) === 30 * 60000,
        ),
      );
    },
  );

  await scenario(
    'HTTP cancellation and session shutdown abort in-flight reads without starting another poll',
    async context => {
      for (const shutdown of [false, true]) {
        const f = await fixture(context);
        const controller = new AbortController();
        let markReady!: () => void;
        let markClosed!: () => void;
        const ready = new Promise<void>(resolve => {
          markReady = resolve;
        });
        const closed = new Promise<void>(resolve => {
          markClosed = resolve;
        });
        f.setHandler((_call, response) => {
          response.on('close', markClosed);
          markReady();
          return undefined;
        });
        const pending = f.run(f.start(), controller.signal);
        await ready;
        if (shutdown) await f.shutdown();
        else controller.abort();
        assert.equal((await pending).status, 'cancelled');
        await closed;
        await delay(15);
        assert.equal(f.calls.length, 1);
      }
    },
  );

  await scenario(
    'timeouts, lost access, malformed replies, and incomplete quiet pagination are failures',
    async context => {
      for (const kind of [
        'timeout',
        'access',
        'malformed',
        'pagination',
        'page-budget',
        'unordered',
      ]) {
        const f = await fixture(context, {timeoutMs: 30});
        f.setHandler((_call, _response, index) => {
          if (kind === 'timeout') return undefined;
          if (kind === 'access') return {ok: false, error: 'missing_scope'};
          if (kind === 'malformed') return {ok: true};
          if (kind === 'unordered')
            return {ok: true, messages: [{ts: ts(2)}, {ts: ts(1)}]};
          return {
            ok: true,
            messages: [],
            response_metadata: {
              next_cursor: kind === 'pagination' ? 'repeated' : `page-${index}`,
            },
          };
        });
        const data = await f.run(f.start());
        assert.equal(data.status, 'unavailable', kind);
        assert.equal(data.watch.checkCount, 0, kind);
        assert.equal(data.watch.afterTs, ts(0), kind);
        assert.ok(data.error, kind);
        assert.ok(f.calls.length <= 10, kind);
      }
    },
  );

  await scenario(
    'plain-text 429 honors Retry-After, preserves the original window, and exposes the gap',
    async context => {
      const f = await fixture(context);
      f.setHandler((_call, response, index) => {
        if (index === 2) {
          response.writeHead(429, {'Retry-After': '600'});
          response.end('Too Many Requests');
          return undefined;
        }
        return {
          ok: true,
          messages: index > 2 ? [{ts: ts(1), text: 'new reply'}] : [],
        };
      });
      const params = f.start();
      const data = await f.run(params);
      assert.equal(data.status, 'updated');
      assert.equal(data.watch.until, params.until);
      assert.deepEqual(f.waits, [300000, 600000]);
      assert.equal(f.calls[2].at - f.calls[1].at, 600000);
      assert.equal(data.watch.checkCount, 2);
      assert.ok(data.watch.gaps.some(gap => /rate limiting/.test(gap.reason)));
      assert.ok(f.calls.every(call => call.body.cursor === undefined));
    },
  );

  await scenario(
    'rate limiting beyond expiry makes no early request, and missing Retry-After fails clearly',
    async context => {
      for (const header of ['3600', undefined]) {
        const f = await fixture(context);
        f.setHandler((_call, response) => {
          response.writeHead(429, header ? {'Retry-After': header} : {});
          response.end('rate_limited');
          return undefined;
        });
        const data = await f.run(f.start(5));
        assert.equal(data.status, header ? 'expired' : 'unavailable');
        assert.equal(data.watch.checkCount, 0);
        assert.equal(f.calls.length, 1);
        if (header) assert.ok(data.watch.gapCount > 0);
      }
    },
  );

  await scenario(
    'late resumption records missed cadence; historical edits do not trigger new replies',
    async context => {
      const f = await fixture(context);
      f.setHandler(() => ({
        ok: true,
        messages: [{ts: ts(1), text: 'original reply'}],
      }));
      const first = await f.run(f.start());
      f.advance(30 * 60000);
      f.setHandler((_call, _response, index) => ({
        ok: true,
        messages:
          index === 2
            ? [{ts: ts(1), text: 'edited older message'}]
            : [{ts: ts(2), text: 'actually new'}],
      }));
      const second = await f.run({watchId: first.watch.watchId});
      assert.deepEqual(
        second.messages.map(message => message.ts),
        [ts(2)],
      );
      assert.equal(second.watch.until, first.watch.until);
      assert.ok(second.watch.gaps.some(gap => /cadence/.test(gap.reason)));
    },
  );

  await scenario(
    'large replies retain complete readable evidence and a bounded structured result',
    async context => {
      const f = await fixture(context);
      const text = `${'evidence line\n'.repeat(10000)}TAIL: material qualification`;
      f.setHandler(() => ({ok: true, messages: [{ts: ts(1), text}]}));
      const data = await f.run(f.start());
      assert.equal(data.status, 'updated');
      assert.equal(data.messages[0].truncated, true);
      assert.ok(Buffer.byteLength(JSON.stringify(data)) < 50000);
      assert.match(
        await readFile(data.fullOutputPath!, 'utf8'),
        /TAIL: material qualification/,
      );
      assert.equal(data.watch.afterTs, ts(1));
      await rm(dirname(data.fullOutputPath!), {recursive: true, force: true});
    },
  );

  await scenario(
    'abandoned branches and other sessions cannot restore the watch; no approval state is created',
    async context => {
      const f = await fixture(context);
      f.setHandler(() => ({
        ok: true,
        messages: [{ts: ts(1), text: 'new reply'}],
      }));
      const first = await f.run(f.start());
      const checkpoints = f
        .session()
        .getBranch()
        .filter(entry => entry.type === 'custom');
      assert.ok(
        checkpoints.every(
          entry =>
            entry.type === 'custom' &&
            entry.customType === 'slack-thread-watch-v1',
        ),
      );
      f.session().branch(f.root);
      await assert.rejects(
        f.run({watchId: first.watch.watchId}),
        /No matching watch/,
      );
      const foreign = SessionManager.inMemory();
      for (const entry of checkpoints)
        if (entry.type === 'custom')
          foreign.appendCustomEntry(entry.customType, entry.data);
      const tools = new Map<string, Tool>();
      registerThreadWatchTool(
        {
          on() {},
          registerTool(tool: Tool) {
            tools.set(tool.name, tool);
          },
        } as never,
        {
          client: () => {
            throw new Error('No HTTP expected');
          },
        },
      );
      await assert.rejects(
        tools
          .values()
          .next()
          .value!.execute(
            'fixture',
            {watchId: first.watch.watchId},
            undefined,
            undefined,
            {sessionManager: foreign},
          ),
        /No matching watch/,
      );
    },
  );

  await scenario(
    'the actual Slack extension registers the direct-only read tool without polling on load',
    async () => {
      const tools = new Map<string, Tool>();
      slackExtension({
        on() {},
        registerCommand() {},
        registerTool(tool: Tool) {
          tools.set(tool.name, tool);
        },
      } as never);
      const tool = tools.get('slack_wait_for_thread_update')!;
      assert.ok(tool);
      assert.equal(tool.exposure, 'model-only');
      assert.ok(Check(tool.parameters, {watchId: 'saved-watch-id'}));
    },
  );
});
