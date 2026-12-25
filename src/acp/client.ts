/**
 * The ACP half of the bridge: one adapter subprocess per A2A conversation.
 *
 * ACP is the mirror image of A2A. There the agent is a child process spoken to over
 * stdin/stdout in newline-delimited JSON-RPC, and *we* are the client — the role an
 * editor plays. This file owns that side: spawning adapters, opening sessions,
 * keeping one turn in flight at a time, and reaping processes that went quiet.
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
// `/unstable`, not the bare package, and not for the types alone. Since SDK 2.0 the default
// entry binds stable-only Zod schemas, and every response is parsed through them — so the
// still-unstable `PromptResponse.usage` is not merely untyped there but stripped at runtime,
// and the token budget would read zero without a single error. Every ACP import in the
// repository goes through this entry, so no two files disagree about what a message holds.
import * as acp from '@agentclientprotocol/sdk/unstable';
import type { ActiveSession, ClientConnection, InitializeResponse, Usage } from '@agentclientprotocol/sdk/unstable';
import type { Logs } from './log.ts';
import {
  decidePermission,
  readTextFileInsideRoot,
  writeTextFileInsideRoot,
  type Boundary,
  type Supervision,
} from './permissions.ts';
import { Sandboxes, resolveBoundary } from './sandbox.ts';

export type BackendId = 'claude' | 'codex';

export interface Backend {
  id: BackendId;
  bin: string;
  label: string;
  /**
   * The mode in which the adapter asks *us* before acting.
   *
   * Set explicitly rather than left alone, because the defaults route the decision
   * somewhere other than this bridge — and both were caught doing it:
   *
   * - Claude inherits the human's own `permissions.defaultMode`. Where that says `auto`,
   *   the adapter approves its own tool calls and not one request arrives here.
   * - Codex's `agent` mode carries `approvalsReviewer: "auto_review"`, an automatic
   *   reviewer that answers on the client's behalf. Under it Codex overwrote a file two
   *   directories above its own root without asking. `read-only` is the mode whose
   *   reviewer is `user`; the name is about approvals, not about writing — inside the
   *   workspace it still edits freely.
   *
   * The two vocabularies do not overlap, hence one id per backend.
   */
  supervisedModeId: string;
}

export const BACKENDS: Record<BackendId, Backend> = {
  claude: { id: 'claude', bin: 'claude-agent-acp', label: 'Claude', supervisedModeId: 'default' },
  codex: { id: 'codex', bin: 'codex-acp', label: 'Codex', supervisedModeId: 'read-only' },
};

// Resolved against this file, not the process cwd: the adapters are spawned with the
// session root as their cwd, so a relative lookup would go hunting in the sandbox.
const BIN_DIR = fileURLToPath(new URL('../../node_modules/.bin/', import.meta.url));

/** Where per-conversation sandboxes are made when ACP_CWD is empty. Gitignored. */
const SANDBOX_DIR = fileURLToPath(new URL('../../.acp-sandboxes/', import.meta.url));

export interface RegistryOptions {
  backend: Backend;
  /** ACP_CWD, if set. Empty means "make a sandbox per conversation". */
  cwdOverride: string;
  allowExecute: boolean;
  idleTimeoutMs: number;
  logs: Logs;
  /** Where the per-conversation sandboxes go. Defaults to `.acp-sandboxes/` in the repo. */
  sandboxDir?: string;
}

const CLIENT_NAME = 'ambassy-bridge';

/** What we tell the adapter we can do. Declaring fs routes file access through us. */
const CLIENT_CAPABILITIES = {
  fs: { readTextFile: true, writeTextFile: true },
  terminal: false,
  // Since SDK 2.16 the schema no longer carries `PromptResponse.usage`, so the parser
  // strips it; `token_usage` updates are where an adapter that speaks the new schema
  // reports what a turn spent, and it sends them only to a client that asks.
  session: { tokenUsage: {} },
};

/**
 * An adapter as it is actually spawned: two pipes and an inherited stderr.
 *
 * Not `ChildProcessWithoutNullStreams`, which promises three — stderr is inherited on
 * purpose, so the adapter's own diagnostics land in the terminal beside ours rather than
 * in a buffer nobody reads.
 */
type Adapter = ChildProcessByStdio<Writable, Readable, null>;

interface Connected {
  child: Adapter;
  conn: ClientConnection;
}

/**
 * Per-conversation state the permission handlers read while a turn is running.
 *
 * `taskId` is what lets a permission decision in work.jsonl be matched to the task that
 * provoked it. It is safe to keep one per conversation rather than one per call because
 * `Runtime.run` allows only one turn at a time.
 */
interface TurnState {
  taskId?: string;
  denials: string[];
}

/** Running token cost of a conversation, turn by turn. */
export interface Budget {
  turns: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cachedWriteTokens: number;
}

const connect = (backend: Backend, cwd: string, supervise: () => Supervision): Connected => {
  const child = spawn(join(BIN_DIR, backend.bin), [], { cwd, stdio: ['pipe', 'pipe', 'inherit'] });
  child.on('error', (err) => console.error(`  ⨯ ${backend.bin} failed to start:`, err));

  // ndJsonStream takes (writable, readable) — outgoing first. Getting the order wrong
  // produces a connection that hangs rather than an error.
  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
  );

  const conn = acp
    .client({ name: CLIENT_NAME })
    .onRequest(acp.methods.client.session.requestPermission, (c) => decidePermission(c.params, supervise()))
    .onRequest(acp.methods.client.fs.readTextFile, (c) => readTextFileInsideRoot(c.params, supervise()))
    .onRequest(acp.methods.client.fs.writeTextFile, (c) => writeTextFileInsideRoot(c.params, supervise()))
    .connect(stream);

  return { child, conn };
};

/**
 * Both adapters exit on stdin EOF, so closing the pipe is the polite way out.
 *
 * `error` counts as an ending too: a child that never spawned — a missing binary — emits
 * no `exit`, and waiting for one would hang the caller cleaning up after it.
 */
const stop = async (child: Adapter): Promise<void> => {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((done) => {
    child.once('exit', () => done());
    child.once('error', () => done());
  });
  child.stdin.end();
  const executioner = setTimeout(() => child.kill('SIGKILL'), 3000);
  executioner.unref();
  await exited;
  clearTimeout(executioner);
};

/**
 * Put the session into the mode where the adapter asks us before it acts.
 *
 * A mode that cannot be established ends the session. Logging the miss and prompting
 * anyway leaves the adapter in whichever mode it chose, and for both backends the
 * default is one where it approves its own tool calls: the bridge would go on reporting
 * a supervision it is no longer performing.
 */
export const superviseMode = async (
  conn: Pick<ClientConnection, 'agent'>,
  session: Pick<ActiveSession, 'sessionId' | 'modes'>,
  backend: Backend,
  contextId: string,
): Promise<string> => {
  const wanted = backend.supervisedModeId;
  const modes = session.modes;
  const available = modes?.availableModes.map((m) => m.id) ?? [];

  if (!modes || !available.includes(wanted)) {
    throw new Error(
      `${backend.bin} does not offer the supervised mode '${wanted}' ` +
        `(offered: ${available.join(', ') || 'none'}); refusing to prompt unsupervised`,
    );
  }
  if (modes.currentModeId === wanted) return wanted;

  await conn.agent.request(acp.methods.agent.session.setMode, { sessionId: session.sessionId, modeId: wanted });
  console.log(`  ⚙ ${contextId.slice(0, 8)}: mode ${modes.currentModeId} → ${wanted}`);
  return wanted;
};

/**
 * One conversation's adapter: its session, its turn queue and what it has cost.
 *
 * Exported because it is worth exercising on its own — everything below is bookkeeping
 * over a child process rather than anything that talks to one — while `AcpRegistry` is
 * still the only thing that constructs one in production.
 */
export class Runtime {
  readonly openTasks = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();
  private inFlight = 0;
  private lastUsedAt = Date.now();

  constructor(
    readonly contextId: string,
    readonly boundary: Boundary,
    private readonly child: Adapter,
    private readonly conn: ClientConnection,
    readonly session: ActiveSession,
    /** The very object the permission handlers read from — shared, not copied. */
    private readonly state: TurnState,
  ) {}

  private readonly total: Budget = {
    turns: 0,
    totalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedReadTokens: 0,
    cachedWriteTokens: 0,
  };

  /** Marks which task the handlers are currently acting for. */
  beginTurn(taskId: string): void {
    this.state.taskId = taskId;
  }

  endTurn(): void {
    this.state.taskId = undefined;
  }

  /** Adds one turn's usage to the conversation's running total. */
  addUsage(usage?: Usage | null): Budget {
    this.total.turns += 1;
    if (usage) {
      this.total.totalTokens += usage.totalTokens ?? 0;
      this.total.inputTokens += usage.inputTokens ?? 0;
      this.total.outputTokens += usage.outputTokens ?? 0;
      this.total.cachedReadTokens += usage.cachedReadTokens ?? 0;
      this.total.cachedWriteTokens += usage.cachedWriteTokens ?? 0;
    }
    return this.budget;
  }

  get budget(): Budget {
    return { ...this.total };
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  /** One turn at a time: two prompts in one session would interleave in the update queue. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    this.inFlight += 1;
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next.finally(() => {
      this.inFlight -= 1;
      this.lastUsedAt = Date.now();
    });
  }

  /** Policy refusals recorded since the last call, so a turn can explain why it ended. */
  takeDenials(): string[] {
    return this.state.denials.splice(0);
  }

  async notifyCancel(): Promise<void> {
    await this.conn.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId });
  }

  idleFor(now: number): number {
    return this.inFlight > 0 || this.openTasks.size > 0 ? 0 : now - this.lastUsedAt;
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  onExit(handler: () => void): void {
    this.child.once('exit', handler);
  }

  async dispose(): Promise<void> {
    this.session.dispose();
    this.conn.close();
    await stop(this.child);
  }
}

export type AcpRuntime = Runtime;

export class AcpRegistry {
  private readonly runtimes = new Map<string, Runtime>();
  private readonly sandboxes: Sandboxes;
  private reaper?: NodeJS.Timeout;

  constructor(private readonly opts: RegistryOptions) {
    this.sandboxes = new Sandboxes(opts.sandboxDir ?? SANDBOX_DIR);
  }

  /**
   * Start an adapter, read who it says it is, shut it down again.
   *
   * Two things for the price of one: the A2A card gets built from the downstream
   * agent's own self-description instead of a guess, and a backend that cannot start
   * takes the server down at boot rather than on the first request.
   */
  async handshake(): Promise<InitializeResponse> {
    const boundary: Boundary = { root: process.cwd(), owned: false, allowExecute: false };
    const { child, conn } = connect(this.opts.backend, process.cwd(), () => ({ boundary }));
    const started = Date.now();
    try {
      // The SDK types `request` by method only for its own method constants; this one
      // comes back as `unknown`, and the response shape is what the probe exists to read.
      const result = (await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: CLIENT_CAPABILITIES,
        clientInfo: { name: CLIENT_NAME, version: '0.1.0' },
      })) as InitializeResponse;
      this.opts.logs.call('handshake', {
        backend: this.opts.backend.id,
        bin: this.opts.backend.bin,
        ms: Date.now() - started,
        protocolVersion: result.protocolVersion,
        agent: result.agentInfo ?? null,
        authMethods: (result.authMethods ?? []).map((m) => m.id),
        capabilities: result.agentCapabilities ?? null,
      });
      return result;
    } catch (err) {
      this.opts.logs.call('handshake.failed', {
        backend: this.opts.backend.id,
        bin: this.opts.backend.bin,
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      conn.close();
      await stop(child);
    }
  }

  /** The runtime for a conversation, created on first use. */
  async acquire(contextId: string): Promise<Runtime> {
    const existing = this.runtimes.get(contextId);
    if (existing?.alive) return existing;
    if (existing) this.runtimes.delete(contextId);

    const { logs, backend } = this.opts;
    const boundary = resolveBoundary(this.opts, contextId, this.sandboxes);
    console.log(`  ⚙ ${contextId.slice(0, 8)}: starting ${backend.bin} in ${boundary.root}`);

    const state: TurnState = { denials: [] };
    const started = Date.now();
    const { child, conn } = connect(backend, boundary.root, () => ({
      boundary,
      // Stated, not guessed: `superviseMode` refuses to return unless the session is in
      // this mode, so by the time a permission request arrives it is the truth.
      supervisedModeId: backend.supervisedModeId,
      onDeny: (summary) => state.denials.push(summary),
      log: (event, fields) => logs.work(event, { contextId, taskId: state.taskId ?? null, ...fields }),
    }));
    logs.call('adapter.spawn', {
      contextId,
      backend: backend.id,
      bin: backend.bin,
      pid: child.pid ?? null,
      cwd: boundary.root,
      ownedRoot: boundary.owned,
    });

    // From the spawn onward the child is ours to clean up. A start that fails halfway
    // otherwise leaves a live adapter holding the sandbox open and — where it was the
    // supervised mode that could not be set — one that answers its own permission
    // requests while the registry believes no such conversation exists.
    let session: ActiveSession | undefined;
    try {
      await conn.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: CLIENT_CAPABILITIES,
        clientInfo: { name: CLIENT_NAME, version: '0.1.0' },
      });

      // `mcpServers` must be present even when empty — its absence is a hard error,
      // while an empty array is fine.
      session = await conn.agent.buildSession({ cwd: boundary.root, mcpServers: [] }).start();
      const mode = await superviseMode(conn, session, backend, contextId);

      logs.call('session.new', {
        contextId,
        sessionId: session.sessionId,
        cwd: boundary.root,
        ms: Date.now() - started,
        mode,
        availableModes: session.modes?.availableModes.map((m) => m.id) ?? [],
      });

      const ready = session;
      const runtime = new Runtime(contextId, boundary, child, conn, ready, state);
      runtime.onExit(() => {
        if (this.runtimes.get(contextId) === runtime) this.runtimes.delete(contextId);
        console.log(`  ⨯ ${contextId.slice(0, 8)}: adapter exited`);
        logs.call('adapter.exit', {
          contextId,
          sessionId: ready.sessionId,
          code: child.exitCode,
          signal: child.signalCode,
          budget: runtime.budget,
        });
      });
      this.runtimes.set(contextId, runtime);
      console.log(`  ⚙ ${contextId.slice(0, 8)}: session ${ready.sessionId.slice(0, 8)} ready`);
      return runtime;
    } catch (err) {
      console.log(`  ⨯ ${contextId.slice(0, 8)}: adapter start failed, stopping it`);
      logs.call('adapter.failed', {
        contextId,
        backend: backend.id,
        pid: child.pid ?? null,
        sessionId: session?.sessionId ?? null,
        ms: Date.now() - started,
        error: err instanceof Error ? err.message : String(err),
      });
      session?.dispose();
      conn.close();
      await stop(child);
      throw err;
    }
  }

  get size(): number {
    return this.runtimes.size;
  }

  /**
   * Reap conversations that went quiet. A task sitting in INPUT_REQUIRED keeps its
   * runtime registered, so the follow-up turn cannot land in a fresh session that has
   * forgotten the first one.
   */
  startReaper(): void {
    this.reaper = setInterval(() => {
      const now = Date.now();
      for (const [contextId, runtime] of this.runtimes) {
        if (runtime.idleFor(now) <= this.opts.idleTimeoutMs) continue;
        console.log(`  ⚙ ${contextId.slice(0, 8)}: idle, stopping adapter`);
        this.opts.logs.call('adapter.reap', {
          contextId,
          sessionId: runtime.sessionId,
          idleMs: runtime.idleFor(now),
          budget: runtime.budget,
        });
        this.runtimes.delete(contextId);
        void runtime.dispose();
      }
    }, 60_000);
    this.reaper.unref();
  }

  async disposeAll(): Promise<void> {
    clearInterval(this.reaper);
    const all = [...this.runtimes.values()];
    this.runtimes.clear();
    await Promise.all(all.map((r) => r.dispose()));
  }
}
