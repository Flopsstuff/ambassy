/**
 * Where the two protocols meet: one A2A task, translated into one ACP prompt turn.
 *
 * Upstream is A2A — a stateful task, streamed status updates, an artifact at the end.
 * Downstream is ACP — an adapter subprocess that streams message chunks, tool calls and
 * plans. The switch in `turn()` is the whole point of the exercise, and `settle()` is
 * where a `stopReason` becomes a `TaskState`.
 *
 * It is kept out of `src/acp/agent.ts` because that file is a bootstrap: importing it
 * reads `.env`, spawns an adapter for the handshake and binds a port. The translation
 * itself needs none of that — it needs a runtime it can prompt, which is what
 * `RuntimeSource` asks for and what `AcpRegistry` happens to be.
 */
import { TaskState, type Artifact, type Task, type TaskArtifactUpdateEvent } from '@a2a-js/sdk';
import {
  AgentEvent,
  type AgentExecutor,
  type ExecutionEventBus,
  type RequestContext,
} from '@a2a-js/sdk/server';
import { RequestError, type ActiveSession, type StopReason, type Usage } from '@agentclientprotocol/sdk/unstable';
import { agentMessage, dataPart, readText, statusUpdate, textPart } from '../parts.ts';
import type { Backend, Budget } from './client.ts';
import type { Logs } from './log.ts';
import type { Boundary } from './permissions.ts';

/**
 * What one conversation has to offer for a turn to run in it.
 *
 * Named as an interface rather than taken as the `Runtime` class so the translation can
 * be exercised without a subprocess behind it. `AcpRegistry`'s runtimes satisfy it as
 * they are — this is a description of the existing shape, not a wrapper around it.
 */
export interface TurnRuntime {
  readonly openTasks: Set<string>;
  readonly sessionId: string;
  readonly boundary: Boundary;
  readonly session: Pick<ActiveSession, 'prompt' | 'nextUpdate'>;
  run<T>(fn: () => Promise<T>): Promise<T>;
  takeDenials(): string[];
  addUsage(usage?: Usage | null): Budget;
  beginTurn(taskId: string): void;
  endTurn(): void;
  notifyCancel(): Promise<void>;
}

/** The half of `AcpRegistry` this executor uses. */
export interface RuntimeSource {
  acquire(contextId: string): Promise<TurnRuntime>;
}

interface ToolRecord {
  toolCallId: string;
  title: string;
  kind: string;
  status: string;
}

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/** Adds two token counts, keeping a field absent when neither side reported it. */
export const addTokens = (a: Usage | undefined, b: Usage): Usage => {
  if (!a) return { ...b };
  const sum = (x?: number | null, y?: number | null): number | undefined =>
    x == null && y == null ? undefined : (x ?? 0) + (y ?? 0);
  const out: Usage = { totalTokens: a.totalTokens + b.totalTokens };
  for (const key of ['inputTokens', 'outputTokens', 'thoughtTokens', 'cachedReadTokens', 'cachedWriteTokens'] as const) {
    const value = sum(a[key], b[key]);
    if (value !== undefined) out[key] = value;
  }
  return out;
};

/**
 * The turn total from `_meta.quota.token_count`, which both adapters attach to the prompt
 * response in codex's field names. It is the only total left for an adapter that has not
 * moved to `token_usage` yet: the schema field it still sends is stripped on parse.
 * There `inputTokens` leaves the cache out, while ACP's `Usage` counts it in, so the
 * cache counts are added back.
 */
export const quotaUsage = (meta: Record<string, unknown> | null | undefined): Usage | undefined => {
  const quota = meta?.quota as { token_count?: Record<string, unknown> | null } | undefined;
  const tc = quota?.token_count;
  const totalTokens = count(tc?.totalTokens);
  if (!tc || totalTokens === undefined) return undefined;
  const cachedReadTokens = count(tc.cachedInputTokens);
  const cachedWriteTokens = count(tc.cachedWriteTokens) ?? count(tc.cacheWriteInputTokens);
  const uncached = count(tc.inputTokens);
  const fields = {
    inputTokens: uncached === undefined ? undefined : uncached + (cachedReadTokens ?? 0) + (cachedWriteTokens ?? 0),
    outputTokens: count(tc.outputTokens),
    thoughtTokens: count(tc.reasoningOutputTokens),
    cachedReadTokens,
    cachedWriteTokens,
  };
  const out: Usage = { totalTokens };
  for (const [key, value] of Object.entries(fields)) if (value !== undefined) out[key as keyof typeof fields] = value;
  return out;
};

export const describeError = (err: unknown, backend: Backend): string => {
  // Both adapters answer -32000 when the underlying CLI is not logged in: Codex refuses
  // at session/new, Claude waits until the prompt.
  if (err instanceof RequestError && err.code === -32000) {
    return `${backend.label} is not authenticated — log in with its own CLI, then restart the bridge`;
  }
  return err instanceof Error ? err.message : String(err);
};

export class AcpExecutor implements AgentExecutor {
  private readonly runtimeByTask = new Map<string, TurnRuntime>();
  private readonly cancelled = new Set<string>();

  constructor(
    private readonly registry: RuntimeSource,
    private readonly logs: Logs,
    private readonly backend: Backend,
  ) {}

  /**
   * The SDK awaits this, then drains the bus until the task is terminal and insists the
   * stored state is CANCELED — anything else comes back to the caller as
   * `-32002 TASK_NOT_CANCELABLE`. So the flag matters as much as the notification: a
   * cancel can arrive while the adapter is still starting, seconds before there is a
   * session to cancel, and dropping it there is what made this look broken.
   */
  cancelTask = async (taskId: string): Promise<void> => {
    this.cancelled.add(taskId);
    const runtime = this.runtimeByTask.get(taskId);

    if (!runtime) {
      console.log(`  ↯ cancel ${taskId.slice(0, 8)}: no session yet — execute() will stop before prompting`);
      this.logs.call('task.cancel', { taskId, phase: 'no-session' });
      return;
    }

    // In ACP cancelling is a notification, not a request: the turn keeps streaming and
    // ends with stopReason 'cancelled', which `turn()` maps to TASK_STATE_CANCELED.
    console.log(`  ↯ cancel ${taskId.slice(0, 8)}: session/cancel → ${runtime.sessionId.slice(0, 8)}`);
    this.logs.call('task.cancel', { taskId, phase: 'session/cancel', sessionId: runtime.sessionId });
    try {
      await runtime.notifyCancel();
    } catch (err) {
      console.log(`  ↯ cancel ${taskId.slice(0, 8)}: notification failed — ${describeError(err, this.backend)}`);
    }
  };

  async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
    const { taskId, contextId, task: existingTask } = ctx;
    const userMessage = ctx.userMessage;
    const text = readText(userMessage);

    console.log(
      `\n▶ execute: task=${taskId.slice(0, 8)} context=${contextId.slice(0, 8)} ` +
        `${existingTask ? '(resuming task)' : '(new task)'} text=${JSON.stringify(text.slice(0, 40))}`,
    );
    this.logs.call('task.start', {
      taskId,
      contextId,
      resuming: Boolean(existingTask),
      chars: text.length,
    });

    // PROTOCOL RULE: the first event must always be a Task or a Message — otherwise
    // the server rejects the stream.
    const snapshot: Task = existingTask ?? {
      id: taskId,
      contextId,
      status: { state: TaskState.TASK_STATE_SUBMITTED, timestamp: new Date().toISOString(), message: undefined },
      artifacts: [],
      history: [userMessage],
      metadata: userMessage.metadata,
    };
    bus.publish(AgentEvent.task(snapshot));

    let runtime: TurnRuntime | undefined;
    let terminal = false;

    try {
      runtime = await this.registry.acquire(contextId);
      // Registered before the first turn so the reaper cannot take the adapter away
      // while the task is alive. A task parked in INPUT_REQUIRED keeps it, too.
      runtime.openTasks.add(taskId);
      this.runtimeByTask.set(taskId, runtime);

      // No text is not an error but a non-terminal state: the task stays alive, awaiting input.
      if (!text) {
        console.log('  ⤷ nothing to send → INPUT_REQUIRED (task stays open, adapter stays up)');
        this.logs.call('task.input_required', { taskId, contextId, sessionId: runtime.sessionId });
        bus.publish(
          AgentEvent.statusUpdate(
            statusUpdate(
              taskId,
              contextId,
              TaskState.TASK_STATE_INPUT_REQUIRED,
              agentMessage(taskId, contextId, [
                textPart(`Tell me what to do — reply into this same task and ${this.backend.label} picks it up.`),
              ]),
            ),
          ),
        );
        return;
      }

      // A cancel that landed while the adapter was starting: there was no session to send
      // it to, so it is honoured here instead of being lost.
      if (this.cancelled.has(taskId)) {
        console.log('  ⤷ cancelled before the prompt was sent');
        this.logs.call('task.finish', { taskId, contextId, state: 'CANCELED', phase: 'before-prompt' });
        terminal = true;
        bus.publish(
          AgentEvent.statusUpdate(
            statusUpdate(
              taskId,
              contextId,
              TaskState.TASK_STATE_CANCELED,
              agentMessage(taskId, contextId, [textPart('Cancelled before the request reached the agent.')]),
            ),
          ),
        );
        return;
      }

      const current = runtime;
      terminal = await current.run(() => this.turn(current, taskId, contextId, bus, text));
    } catch (err) {
      terminal = true;
      const reason = describeError(err, this.backend);
      console.log(`  ⤷ failed: ${reason}`);
      this.logs.call('task.failed', { taskId, contextId, reason });
      bus.publish(
        AgentEvent.statusUpdate(
          statusUpdate(
            taskId,
            contextId,
            TaskState.TASK_STATE_FAILED,
            agentMessage(taskId, contextId, [textPart(reason)]),
          ),
        ),
      );
    } finally {
      this.runtimeByTask.delete(taskId);
      this.cancelled.delete(taskId);
      // Also cleared before settle(); repeated here so a turn that threw does not leave
      // the permission handlers labelling their records with a task that is over.
      runtime?.endTurn();
      if (terminal) runtime?.openTasks.delete(taskId);
    }
  }

  /** One ACP prompt turn, streamed out as A2A status updates. Returns true when terminal. */
  private async turn(
    runtime: TurnRuntime,
    taskId: string,
    contextId: string,
    bus: ExecutionEventBus,
    text: string,
  ): Promise<boolean> {
    const { session } = runtime;
    const chunks: string[] = [];
    const tools: ToolRecord[] = [];
    const startedAt = Date.now();
    runtime.takeDenials(); // drop anything left over from an earlier turn
    // Tells the permission handlers which task they are deciding for, so their records in
    // work.jsonl can be matched to it.
    runtime.beginTurn(taskId);
    this.logs.call('prompt.start', {
      taskId,
      contextId,
      sessionId: runtime.sessionId,
      chars: text.length,
    });

    const logTool = (event: string, fields: Record<string, unknown>): void =>
      this.logs.work(event, { taskId, contextId, sessionId: runtime.sessionId, ...fields });

    const say = (line: string): void => {
      bus.publish(
        AgentEvent.statusUpdate(
          statusUpdate(
            taskId,
            contextId,
            TaskState.TASK_STATE_WORKING,
            agentMessage(taskId, contextId, [textPart(line)]),
          ),
        ),
      );
    };

    // Codex streams one token per update, Claude whole paragraphs. Forwarded verbatim,
    // the first buries the wire under hundreds of single-word SSE frames while the second
    // reads fine — so text is coalesced here and both end up looking the same.
    let channel: 'answer' | 'thinking' = 'answer';
    let pending = '';

    const flush = (): void => {
      const out = pending.trim();
      pending = '';
      if (out) say(channel === 'thinking' ? `thinking: ${out}` : out);
    };

    const push = (next: 'answer' | 'thinking', piece: string): void => {
      if (next !== channel) {
        flush();
        channel = next;
      }
      if (next === 'answer') chunks.push(piece);
      pending += piece;
      if (pending.length >= 160 || pending.includes('\n')) flush();
    };

    const finish = (state: TaskState, line?: string): true => {
      bus.publish(
        AgentEvent.statusUpdate(
          statusUpdate(
            taskId,
            contextId,
            state,
            line ? agentMessage(taskId, contextId, [textPart(line)]) : undefined,
          ),
        ),
      );
      return true;
    };

    // The prompt is deliberately not awaited: updates land on the session queue while it
    // runs, and the same completion arrives there as a `stop` message. Its promise is
    // reshaped so the loop can race it — never settling on success, rejecting on failure.
    const prompt = session.prompt(text);
    const failure = prompt.then(
      () => new Promise<never>(() => {}),
      (err) => Promise.reject(err),
    );

    let spent: Usage | undefined;

    for (;;) {
      const message = await Promise.race([session.nextUpdate(), failure]);

      if (message.kind === 'stop') {
        flush();
        runtime.endTurn();
        return this.settle(
          startedAt, message.stopReason, spent ?? quotaUsage(message.response._meta), runtime, chunks, tools, taskId, contextId, bus, finish);
      }

      const update = message.update;
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          push('answer', update.content.type === 'text' ? update.content.text : `<${update.content.type}>`);
          break;
        }

        case 'agent_thought_chunk': {
          if (update.content.type === 'text') push('thinking', update.content.text);
          break;
        }

        case 'tool_call': {
          flush();
          const record: ToolRecord = {
            toolCallId: update.toolCallId,
            title: update.title,
            kind: update.kind ?? 'other',
            status: update.status ?? 'pending',
          };
          tools.push(record);
          console.log(`  ⤷ tool «${record.title}» (${record.kind}, ${record.status})`);
          logTool('tool.call', {
            toolCallId: record.toolCallId,
            title: record.title,
            kind: record.kind,
            status: record.status,
            locations: (update.locations ?? []).map((l) => l.path),
          });
          say(`«${record.title}» (${record.kind}, ${record.status})`);
          break;
        }

        case 'tool_call_update': {
          // Only the status transition is worth a frame; everything else is noise.
          flush();
          const record = tools.find((t) => t.toolCallId === update.toolCallId);
          const next = update.status ?? undefined;
          if (next && record && next !== record.status) {
            record.status = next;
            console.log(`  ⤷ tool «${record.title}» → ${next}`);
            logTool('tool.update', { toolCallId: record.toolCallId, title: record.title, status: next });
            say(`«${record.title}» → ${next}`);
          }
          break;
        }

        case 'token_usage': {
          spent = addTokens(spent, update.usage);
          break;
        }

        case 'plan': {
          flush();
          logTool('plan', {
            entries: update.entries.map((e) => ({ status: e.status, content: e.content })),
          });
          const entries = update.entries.map((e) => `· [${e.status}] ${e.content}`).join('\n');
          say(`plan:\n${entries}`);
          break;
        }

        default:
          // Vendor tags and updates we do not surface. The union is closed in TypeScript
          // but agents are allowed to invent their own, so this branch must exist.
          break;
      }
    }
  }

  private settle(
    startedAt: number,
    stopReason: StopReason,
    usage: Usage | null | undefined,
    runtime: TurnRuntime,
    chunks: string[],
    tools: ToolRecord[],
    taskId: string,
    contextId: string,
    bus: ExecutionEventBus,
    finish: (state: TaskState, line?: string) => true,
  ): true {
    const answer = chunks.join('').trim();
    const failedTools = tools.filter((t) => t.status === 'failed');
    const denials = runtime.takeDenials();
    const cancelRequested = this.cancelled.has(taskId);
    const budget = runtime.addUsage(usage);

    // The token budget lives here rather than in the artifact alone: a conversation is
    // several turns, and only the running total says what it cost.
    this.logs.call('prompt.stop', {
      taskId,
      contextId,
      sessionId: runtime.sessionId,
      ms: Date.now() - startedAt,
      stopReason,
      cancelRequested,
      answerChars: answer.length,
      toolCalls: tools.length,
      failedToolCalls: failedTools.length,
      refusals: denials,
      usage: usage ?? null,
      budget,
    });

    const done = (state: TaskState, line?: string): true => {
      this.logs.call('task.finish', { taskId, contextId, state: TaskState[state], stopReason, budget });
      return finish(state, line);
    };

    if (stopReason === 'cancelled') {
      // Two different things end a turn this way: an A2A CancelTask, or our own classifier
      // refusing an action on a backend that offers no gentler refusal than aborting the
      // turn. Only the log distinguishes them unless the reason travels with the status.
      console.log(`  ⤷ cancelled${denials.length ? ` after ${denials.length} refusal(s)` : ''}`);
      return done(
        TaskState.TASK_STATE_CANCELED,
        denials.length ? `Refused by the bridge: ${denials.join('; ')}` : undefined,
      );
    }

    if (stopReason === 'refusal') {
      console.log('  ⤷ refused');
      return done(TaskState.TASK_STATE_FAILED, answer || `${this.backend.label} refused the request.`);
    }

    const summary = {
      backend: this.backend.id,
      sessionId: runtime.sessionId,
      root: runtime.boundary.root,
      stopReason,
      toolCalls: tools,
      failedToolCalls: failedTools.length,
      refusedByBridge: denials,
      usage: usage ?? null,
    };

    const artifact: Artifact = {
      artifactId: crypto.randomUUID(),
      name: 'acp-answer',
      description: `Answer produced by ${this.backend.label} over ACP`,
      parts: [
        textPart(answer || '(the agent finished the turn without saying anything)'),
        dataPart(summary), // structured part: a machine reads this instead of parsing the string
      ],
      metadata: undefined,
      extensions: [],
    };

    const artifactEvent: TaskArtifactUpdateEvent = {
      taskId,
      contextId,
      artifact,
      lastChunk: true,
      append: false,
      metadata: undefined,
    };
    bus.publish(AgentEvent.artifactUpdate(artifactEvent));

    // The turn ran to its end, but a cancel was asked for and acted on while it was still
    // running — the SDK only clears CancelTask if the stored state ends up CANCELED, and
    // the caller is owed that answer. The artifact goes out first, so the work that did
    // happen is not thrown away with the status.
    if (cancelRequested) {
      console.log('  ⤷ cancelled, though the agent had already finished the turn');
      return done(
        TaskState.TASK_STATE_CANCELED,
        'Cancelled. The agent had already finished this turn — its answer is in the artifact.',
      );
    }

    // `max_tokens` and `max_turn_requests` are ceilings, not errors — the turn did end,
    // so the task completes and the reason travels in the data part. Only Claude sends
    // them; Codex reports nothing but end_turn and cancelled, which is why a failed tool
    // call is counted separately above.
    const trouble = [
      denials.length ? `${denials.length} action(s) refused by the bridge` : '',
      failedTools.length ? `${failedTools.length} tool call(s) failed` : '',
    ].filter(Boolean);
    const note =
      stopReason === 'end_turn'
        ? trouble.length
          ? `Done, but ${trouble.join(' and ')}.`
          : undefined
        : `Stopped early: ${stopReason}.`;

    console.log(`  ⤷ completed (${stopReason}), artifact delivered, ${tools.length} tool call(s)`);
    return done(TaskState.TASK_STATE_COMPLETED, note);
  }
}
