import {
  truncateHead,
  type ExtensionAPI,
  type ExtensionContext,
} from '@earendil-works/pi-coding-agent';
import {randomUUID} from 'node:crypto';
import {mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Type, type Static} from 'typebox';
import {Check} from 'typebox/value';
import {
  formatMessageLine,
  SlackApiError,
  type SlackApiCaller,
  type SlackApiEnvelope,
  type SlackMessage,
} from './slack.ts';

const TOOL_NAME = 'slack_wait_for_thread_update';
const CHECKPOINT_TYPE = 'slack-thread-watch-v1';
const MAX_BATCH = 50;
const MAX_PAGES = 10;
const MAX_GAPS = 20;
const LATE_TOLERANCE_MS = 5000;
const TOKEN_KIND = Type.Union([Type.Literal('user'), Type.Literal('bot')]);
const GAP_SCHEMA = Type.Object({
  from: Type.String(),
  to: Type.String(),
  reason: Type.String(),
});
const WATCH_SCHEMA = Type.Object({
  version: Type.Literal(1),
  sessionId: Type.String(),
  watchId: Type.String(),
  channel: Type.String(),
  threadTs: Type.String(),
  tokenKind: TOKEN_KIND,
  startedAt: Type.String(),
  until: Type.String(),
  afterTs: Type.String(),
  pollIntervalSeconds: Type.Integer(),
  checkCount: Type.Integer(),
  lastSuccessfulCheckAt: Type.Optional(Type.String()),
  nextCheckAt: Type.Optional(Type.String()),
  retryNotBefore: Type.Optional(Type.String()),
  pausedAt: Type.Optional(Type.String()),
  pauseReason: Type.Optional(Type.String()),
  gapCount: Type.Integer(),
  gaps: Type.Array(GAP_SCHEMA),
});
const RESULT_SCHEMA = Type.Object({
  status: Type.Union([
    Type.Literal('updated'),
    Type.Literal('expired'),
    Type.Literal('cancelled'),
    Type.Literal('unavailable'),
  ]),
  watch: WATCH_SCHEMA,
  messages: Type.Array(
    Type.Object({
      ts: Type.String(),
      text: Type.String(),
      truncated: Type.Boolean(),
    }),
  ),
  hasMore: Type.Boolean(),
  error: Type.Optional(Type.String()),
  fullOutputPath: Type.Optional(Type.String()),
  note: Type.Optional(Type.String()),
});
const PARAMS_SCHEMA = Type.Object(
  {
    watchId: Type.Optional(
      Type.String({
        description:
          'Resume a saved watch in this Pi session. Supply only watchId; its target, cursor, cadence, and original deadline are restored.',
      }),
    ),
    channel: Type.Optional(
      Type.String({
        description:
          'New watch: Slack channel ID. Resolve #names with slack_resolve_channel first.',
      }),
    ),
    threadTs: Type.Optional(
      Type.String({description: 'New watch: parent thread timestamp.'}),
    ),
    until: Type.Optional(
      Type.String({
        description:
          'New watch: absolute ISO 8601 deadline with timezone. Never reset the deadline when resuming.',
      }),
    ),
    afterTs: Type.Optional(
      Type.String({
        description:
          'New watch: last already-seen reply timestamp. Defaults to the start time, ignoring earlier replies.',
      }),
    ),
    pollIntervalSeconds: Type.Optional(
      Type.Integer({
        minimum: 60,
        maximum: 3600,
        description:
          'New watch: polling interval, 60–3600 seconds. Default: 300.',
      }),
    ),
    tokenKind: Type.Optional(TOKEN_KIND),
  },
  {additionalProperties: false},
);

type Watch = Static<typeof WATCH_SCHEMA>;
type WatchResult = Static<typeof RESULT_SCHEMA>;
type Params = Static<typeof PARAMS_SCHEMA>;
interface RepliesPage extends SlackApiEnvelope {
  messages?: SlackMessage[];
  has_more?: boolean;
}
interface WatchRuntime {
  now: () => number;
  sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  requestTimeoutMs: number;
}
interface WatchDependencies {
  client: (tokenKind: 'user' | 'bot') => SlackApiCaller;
  runtime?: Partial<WatchRuntime>;
}

function timestampKey(value: string): bigint {
  if (typeof value !== 'string' || !/^\d{1,13}\.\d{1,6}$/.test(value))
    throw new Error(
      'Expected a Slack message timestamp, e.g. 1712345678.000100.',
    );
  const [seconds, fraction] = value.split('.');
  return BigInt(seconds) * 1000000n + BigInt(fraction.padEnd(6, '0'));
}

function messageTimestamp(milliseconds: number): string {
  return `${Math.floor(milliseconds / 1000)}.${String((milliseconds % 1000) * 1000).padStart(6, '0')}`;
}

function newWatch(params: Params, sessionId: string, now: number): Watch {
  if (!params.channel || !/^[CGD][A-Z0-9]{8,}$/.test(params.channel))
    throw new Error(
      'Start a watch with a Slack channel ID, threadTs, and until.',
    );
  timestampKey(params.threadTs ?? '');
  const until = Date.parse(params.until ?? '');
  if (
    !/T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(params.until ?? '') ||
    !Number.isFinite(until) ||
    until <= now
  )
    throw new Error('until must be a future ISO 8601 timestamp with timezone.');
  const interval = params.pollIntervalSeconds ?? 300;
  if (!Number.isInteger(interval) || interval < 60 || interval > 3600)
    throw new Error('pollIntervalSeconds must be an integer from 60 to 3600.');
  const afterTs = params.afterTs ?? messageTimestamp(now);
  timestampKey(afterTs);
  return {
    version: 1,
    sessionId,
    watchId: randomUUID(),
    channel: params.channel,
    threadTs: params.threadTs!,
    tokenKind: params.tokenKind ?? 'user',
    startedAt: new Date(now).toISOString(),
    until: new Date(until).toISOString(),
    afterTs,
    pollIntervalSeconds: interval,
    checkCount: 0,
    gapCount: 0,
    gaps: [],
  };
}

function restoreWatch(ctx: ExtensionContext, watchId: string): Watch {
  let found: Watch | undefined;
  for (const entry of ctx.sessionManager.getBranch()) {
    let candidate: unknown;
    if (entry.type === 'custom' && entry.customType === CHECKPOINT_TYPE)
      candidate = entry.data;
    if (
      entry.type === 'message' &&
      entry.message.role === 'toolResult' &&
      entry.message.toolName === TOOL_NAME
    )
      candidate = (entry.message.details as {watch?: unknown} | undefined)
        ?.watch;
    if (
      Check(WATCH_SCHEMA, candidate) &&
      candidate.watchId === watchId &&
      candidate.sessionId === ctx.sessionManager.getSessionId()
    )
      found = structuredClone(candidate);
  }
  if (!found)
    throw new Error(
      'No matching watch on this branch of this Pi session. Start a new bounded watch if requested.',
    );
  return found;
}

function addGap(watch: Watch, from: string, to: number, reason: string): void {
  const end = Math.min(to, Date.parse(watch.until));
  if (end <= Date.parse(from)) return;
  const last = watch.gaps.at(-1);
  if (
    last &&
    last.reason === reason &&
    Date.parse(last.to) >= Date.parse(from)
  ) {
    last.to = new Date(Math.max(end, Date.parse(last.to))).toISOString();
    return;
  }
  watch.gapCount++;
  watch.gaps.push({from, to: new Date(end).toISOString(), reason});
  if (watch.gaps.length > MAX_GAPS) watch.gaps.shift();
}

function recordCoverage(watch: Watch, now: number): void {
  if (watch.pausedAt) {
    addGap(
      watch,
      watch.pausedAt,
      now,
      watch.pauseReason ?? 'Monitoring was interrupted.',
    );
    delete watch.pausedAt;
    delete watch.pauseReason;
  } else if (
    watch.lastSuccessfulCheckAt &&
    now - Date.parse(watch.lastSuccessfulCheckAt) >
      watch.pollIntervalSeconds * 1000 + LATE_TOLERANCE_MS
  ) {
    addGap(
      watch,
      watch.lastSuccessfulCheckAt,
      now,
      'Successful checks were farther apart than the requested cadence.',
    );
  }
}

async function readBatch(
  client: SlackApiCaller,
  watch: Watch,
  signal: AbortSignal,
): Promise<{messages: SlackMessage[]; hasMore: boolean}> {
  const messages: SlackMessage[] = [];
  const seen = new Set<string>();
  const cursors = new Set<string>();
  const lower = timestampKey(watch.afterTs);
  const upper = timestampKey(messageTimestamp(Date.parse(watch.until)));
  let last = lower;
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    signal.throwIfAborted();
    const response = await client.call<RepliesPage>(
      'conversations.replies',
      {
        channel: watch.channel,
        ts: watch.threadTs,
        oldest: watch.afterTs,
        latest: messageTimestamp(Date.parse(watch.until)),
        inclusive: false,
        cursor,
        limit: MAX_BATCH - messages.length,
      },
      signal,
    );
    if (response.ok !== true || !Array.isArray(response.messages))
      throw new Error(
        'Slack thread read returned an incomplete response; no quiet check was recorded.',
      );
    const next = response.response_metadata?.next_cursor || undefined;
    if (next && cursors.has(next))
      throw new Error('Slack thread pagination repeated a cursor.');
    if (next) cursors.add(next);
    for (const [index, message] of response.messages.entries()) {
      const key = timestampKey(message.ts);
      if (key <= lower || key >= upper || seen.has(message.ts)) continue;
      if (key < last)
        throw new Error(
          'Slack thread replies were not in timestamp order; the reply cursor was not advanced.',
        );
      last = key;
      seen.add(message.ts);
      messages.push(message);
      if (messages.length === MAX_BATCH)
        return {
          messages,
          hasMore: Boolean(
            next || response.has_more || index + 1 < response.messages.length,
          ),
        };
    }
    if (!next) {
      if (response.has_more)
        throw new Error(
          'Slack thread pagination was incomplete without a next cursor.',
        );
      return {messages, hasMore: false};
    }
    cursor = next;
  }
  if (messages.length) return {messages, hasMore: true};
  throw new Error(
    'Slack thread read exceeded its pagination budget without completing a quiet check.',
  );
}

async function boundedRead(
  client: SlackApiCaller,
  watch: Watch,
  signal: AbortSignal,
  timeoutMs: number,
) {
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(new Error('Slack thread check timed out.')),
    timeoutMs,
  );
  timer.unref();
  try {
    return await readBatch(
      client,
      watch,
      AbortSignal.any([signal, timeout.signal]),
    );
  } finally {
    clearTimeout(timer);
  }
}

async function result(
  status: WatchResult['status'],
  watch: Watch,
  messages: SlackMessage[] = [],
  hasMore = false,
  error?: string,
) {
  const fullMessages = messages.map(message => ({
    ts: message.ts,
    text: formatMessageLine(message, {formatMode: 'verbatim'}),
  }));
  const budget = Math.floor(24000 / Math.max(1, messages.length));
  const rendered = fullMessages.map(message => {
    const clipped = truncateHead(message.text, {
      maxBytes: budget,
      maxLines: 500,
    });
    return {...message, text: clipped.content, truncated: clipped.truncated};
  });
  const data: WatchResult = {
    status,
    watch: structuredClone(watch),
    messages: rendered,
    hasMore,
    ...(error ? {error: error.slice(0, 2000)} : {}),
  };
  if (rendered.some(message => message.truncated)) {
    const directory = await mkdtemp(join(tmpdir(), 'pi-slack-thread-watch-'));
    data.fullOutputPath = join(directory, 'replies.txt');
    await writeFile(
      data.fullOutputPath,
      fullMessages.map(message => message.text).join('\n\n'),
      {mode: 0o600},
    );
  }
  if (status === 'updated') data.watch.afterTs = messages.at(-1)!.ts;
  if (status === 'expired')
    data.note =
      watch.checkCount === 0
        ? 'The deadline was reached without a successful check. Thread activity is unknown.'
        : 'The deadline was reached. Last successful check is reported separately; expiry does not confirm that no replies arrived after that check.';
  return {
    content: [{type: 'text' as const, text: JSON.stringify(data, null, 2)}],
    details: data,
    structuredContent: data,
    isError: status === 'unavailable' || status === 'cancelled',
  };
}

export function registerThreadWatchTool(
  pi: ExtensionAPI,
  dependencies: WatchDependencies,
): void {
  const runtime: WatchRuntime = {
    now: Date.now,
    sleep: async (milliseconds, signal) => {
      await sleep(milliseconds, undefined, {signal});
    },
    requestTimeoutMs: 30000,
    ...dependencies.runtime,
  };
  const active = new Map<string, AbortController>();
  let shuttingDown = false;
  pi.on('session_shutdown', async () => {
    shuttingDown = true;
    for (const controller of active.values()) controller.abort();
    active.clear();
  });
  pi.registerTool({
    name: TOOL_NAME,
    label: 'Slack Wait for Thread Update',
    description:
      'Wait in the foreground for new Slack thread replies until an absolute deadline. Quiet polls do not return to the model. Returns replies, expiry, cancellation, or a failure with resumable session state. Requires Pi and the host to keep running; does not detect older-message edits/deletions or authorize Slack writes.',
    promptSnippet:
      'Wait for new Slack thread replies without shell sleeps or model turns for quiet polls.',
    promptGuidelines: [
      'Use slack_wait_for_thread_update for an explicitly requested bounded foreground thread watch; an approval grant alone is not a monitoring request.',
      'Call the waiter directly, not inside a long Codemode loop. Pi must remain running; interrupt the wait to do other work.',
      'After handling new replies, resume with only watchId to preserve the original deadline. Never silently start a new window after expiry or an error.',
      'When reply text is truncated, read fullOutputPath before drawing conclusions from the batch.',
      'Watching grants no Slack posting or action permission. Keep routine monitoring mechanics in Pi, not the Slack thread. Preserve gaps and the last successful check when reporting coverage.',
    ],
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    exposure: 'model-only',
    executionMode: 'sequential',
    parameters: PARAMS_SCHEMA,
    outputSchema: RESULT_SCHEMA,
    async execute(_toolCallId, params, externalSignal, onUpdate, ctx) {
      if (shuttingDown)
        throw new Error('This Slack watcher runtime has shut down.');
      if (params.watchId && Object.keys(params).some(key => key !== 'watchId'))
        throw new Error(
          'Resume with only watchId; a resume cannot change the target, cursor, cadence, token kind, or deadline.',
        );
      const watch = params.watchId
        ? restoreWatch(ctx, params.watchId)
        : newWatch(params, ctx.sessionManager.getSessionId(), runtime.now());
      if (active.has(watch.watchId))
        throw new Error('This watch is already waiting.');
      const controller = new AbortController();
      const signal = AbortSignal.any([
        controller.signal,
        ...(externalSignal ? [externalSignal] : []),
      ]);
      active.set(watch.watchId, controller);
      const persist = () => {
        if (
          !shuttingDown &&
          ctx.sessionManager.getSessionId() === watch.sessionId
        )
          pi.appendEntry(CHECKPOINT_TYPE, structuredClone(watch));
      };
      const progress = (text: string) =>
        onUpdate?.({
          content: [{type: 'text', text}],
          details: {watch: structuredClone(watch)},
        });
      const deadline = Date.parse(watch.until);
      const interval = watch.pollIntervalSeconds * 1000;
      try {
        persist();
        while (true) {
          signal.throwIfAborted();
          const now = runtime.now();
          if (now >= deadline) {
            recordCoverage(watch, now);
            delete watch.nextCheckAt;
            persist();
            return await result('expired', watch);
          }
          if (watch.retryNotBefore && Date.parse(watch.retryNotBefore) > now) {
            watch.nextCheckAt = new Date(
              Math.min(deadline, Date.parse(watch.retryNotBefore)),
            ).toISOString();
            persist();
            progress(
              'Slack is rate limited. Waiting until the retry time or original deadline.',
            );
            await runtime.sleep(Date.parse(watch.nextCheckAt) - now, signal);
            continue;
          }
          delete watch.retryNotBefore;
          const started = runtime.now();
          const client = dependencies.client(watch.tokenKind);
          try {
            const batch = await boundedRead(
              client,
              watch,
              signal,
              Math.max(
                1,
                Math.min(runtime.requestTimeoutMs, deadline - started),
              ),
            );
            signal.throwIfAborted();
            recordCoverage(watch, runtime.now());
            watch.lastSuccessfulCheckAt = new Date(runtime.now()).toISOString();
            watch.checkCount++;
            watch.nextCheckAt = new Date(
              Math.min(deadline, started + interval),
            ).toISOString();
            // Only a returned tool result advances the reply cursor. An interrupted
            // batch can be replayed from this checkpoint instead of being skipped.
            persist();
            if (batch.messages.length)
              return await result(
                'updated',
                watch,
                batch.messages,
                batch.hasMore,
              );
            progress(
              `No new replies. Last successful check: ${watch.lastSuccessfulCheckAt}. Deadline: ${watch.until}.`,
            );
            await runtime.sleep(
              Math.max(0, Date.parse(watch.nextCheckAt) - runtime.now()),
              signal,
            );
          } catch (error) {
            if (signal.aborted) throw error;
            if (
              error instanceof SlackApiError &&
              error.status === 429 &&
              error.retryAfterSeconds !== undefined
            ) {
              watch.retryNotBefore = new Date(
                runtime.now() +
                  Math.max(interval, error.retryAfterSeconds * 1000),
              ).toISOString();
              watch.pausedAt = watch.lastSuccessfulCheckAt ?? watch.startedAt;
              watch.pauseReason =
                'Slack rate limiting prevented the requested checks.';
              persist();
              continue;
            }
            throw error;
          }
        }
      } catch (error) {
        recordCoverage(watch, runtime.now());
        watch.pausedAt = new Date(
          Math.min(runtime.now(), deadline),
        ).toISOString();
        watch.pauseReason = signal.aborted
          ? 'Monitoring was cancelled.'
          : 'A Slack check failed.';
        delete watch.nextCheckAt;
        persist();
        return await result(
          signal.aborted ? 'cancelled' : 'unavailable',
          watch,
          [],
          false,
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        active.delete(watch.watchId);
      }
    },
  });
}
