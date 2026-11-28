/**
 * Permission classifier for the A2A → ACP bridge, plus the `fs/*` handlers.
 *
 * The calling A2A client is NOT a trusted party. If the agent that issued a task
 * also approves that task's actions, the check is theatre — and `INPUT_REQUIRED`
 * becomes a channel through which the called agent talks itself into more rights.
 * So the decision is made here, inside the bridge, and never travels upstream.
 *
 * This is a placeholder. The real answer is an external channel: a human, a
 * declarative policy, or a supervising agent. Everything below is deliberately
 * reachable through two exported functions, so that channel can replace it
 * without the rest of the bridge noticing.
 */
import { realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  RequestError,
  type PermissionOption,
  type PermissionOptionKind,
  type ReadTextFileRequest,
  type ReadTextFileResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type ToolCallUpdate,
  type ToolKind,
  type WriteTextFileRequest,
  type WriteTextFileResponse,
} from '@agentclientprotocol/sdk/unstable';
import type { Fields } from './log.ts';

/** The area the agent is confined to, and how much we trust it. */
export interface Boundary {
  /** Absolute path handed to `session/new` as `cwd`. */
  root: string;
  /** True when the bridge created this directory itself instead of being handed one. */
  owned: boolean;
  /** Escape hatch for shell and network when the root is not ours. Off by default. */
  allowExecute: boolean;
}

/** Everything a handler needs besides the request itself. */
export interface Supervision {
  boundary: Boundary;
  /**
   * The session mode the bridge settled on, so a request to leave it can be recognised.
   * Absent where no session exists yet — the startup probe never prompts.
   */
  supervisedModeId?: string;
  /** Records a refusal so the turn can tell the A2A client why it ended the way it did. */
  onDeny?: (summary: string) => void;
  log?: (event: string, fields: Fields) => void;
}

interface Verdict {
  allow: boolean;
  reason: string;
  /**
   * The one option that carries this verdict, where a yes/no is not enough.
   * A mode switch is a choice *between* offered destinations, so the classifier has to
   * name the one it means instead of leaving the pick to `kind` alone.
   */
  optionId?: string;
}

/**
 * Resolve a path through symlinks as far as it actually exists.
 *
 * Without this the check is wrong on macOS before it is ever attacked: `os.tmpdir()`
 * answers `/var/folders/…`, which is a symlink to `/private/var/folders/…`, and the
 * agent reports the resolved form. Comparing the two as text denies the agent its own
 * sandbox. The file being written usually does not exist yet, so we resolve the deepest
 * ancestor that does and re-attach the rest.
 */
const realise = (target: string): string => {
  let current = resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...[...tail].reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(target);
      tail.push(basename(current));
      current = parent;
    }
  }
};

/**
 * A path is inside the boundary only if the route to it never climbs out.
 *
 * `root` is expected to be already resolved (acp-client.ts does that once, at creation).
 * Known limit of this stub: a symlink created inside the root *after* this check would
 * not be noticed — catching that needs a policy engine, not a switch statement.
 */
export const insideRoot = (root: string, target: string): boolean => {
  const rel = relative(root, realise(resolve(root, target)));
  if (rel === '') return true;
  if (isAbsolute(rel)) return false;
  // Only a climb out counts. Testing `startsWith('..')` alone also refuses ordinary
  // children whose names merely begin with two dots — `..notes` is a file, not a parent.
  return rel !== '..' && !rel.startsWith(`..${sep}`);
};

/**
 * The mode a `switch_mode` call is asking for, where the adapter makes it visible.
 *
 * `rawInput` is whatever the agent sent, so this reads it defensively and treats an
 * unreadable shape as "no target" rather than guessing one.
 */
const proposedMode = (toolCall: ToolCallUpdate): string | null => {
  const raw = toolCall.rawInput;
  if (typeof raw !== 'object' || raw === null) return null;
  for (const key of ['modeId', 'mode', 'currentModeId']) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
};

/**
 * What each known `switch_mode` option does to the session, read off the adapters' own
 * effect tables rather than guessed from its name. `null` means the option changes no
 * mode at all, so supervision survives it untouched.
 *
 * Both adapters ask this question with the *plan* in `rawInput` and the destination in
 * the option ids, which is why the list has to be explicit:
 *
 * - claude-agent-acp `dist/permissions/effects.js` maps each `exit-plan-*` id to the mode
 *   it sets. `exit-plan-default` is "Yes, manually approve edits" — leaving planning and
 *   still asking us about every call. The `clear-*` variants elevate *and* hand the turn
 *   to a fresh context.
 * - codex-acp `src/permissions/plan-review.ts` asks "Implement this plan?" and changes no
 *   mode either way; refusing only sends Codex back to revising the plan.
 */
const MODE_BY_OPTION: Record<string, string | null> = {
  'exit-plan-default': 'default',
  'exit-plan-accept-edits': 'acceptEdits',
  'exit-plan-auto': 'auto',
  'exit-plan-bypass': 'bypassPermissions',
  'exit-plan-clear-accept-edits': 'acceptEdits',
  'exit-plan-clear-auto': 'auto',
  'exit-plan-clear-bypass': 'bypassPermissions',
  implement_plan: null,
};

/** The offered option, if any, that leaves the session as supervised as it is now. */
const supervisedExit = (options: PermissionOption[], supervisedModeId?: string): PermissionOption | undefined =>
  options.find((o) => {
    if (!(o.optionId in MODE_BY_OPTION)) return false;
    const destination = MODE_BY_OPTION[o.optionId];
    return destination === null || destination === supervisedModeId;
  });

const classify = (
  toolCall: ToolCallUpdate,
  options: PermissionOption[],
  { boundary, supervisedModeId }: Supervision,
): Verdict => {
  const kind: ToolKind = toolCall.kind ?? 'other';
  const locations = toolCall.locations ?? [];

  switch (kind) {
    case 'read':
    case 'search':
    case 'think':
      return { allow: true, reason: `${kind} changes nothing` };

    case 'edit':
    case 'delete':
    case 'move': {
      if (locations.length === 0) {
        // Nothing to check against. Permitted only where the agent's own cwd is a
        // directory we made, so the blast radius is something we own outright.
        return boundary.owned
          ? { allow: true, reason: `${kind} without locations, but the root is our own sandbox` }
          : { allow: false, reason: `${kind} without locations cannot be checked against ${boundary.root}` };
      }
      const escaping = locations.filter((l) => !insideRoot(boundary.root, l.path));
      return escaping.length === 0
        ? { allow: true, reason: `${kind} stays inside the root` }
        : { allow: false, reason: `${kind} escapes the root: ${escaping.map((l) => l.path).join(', ')}` };
    }

    case 'switch_mode': {
      // Owning the directory decides nothing here. The mode is what makes the adapter ask
      // at all, so a switch out of it is a request to stop being supervised — and that is
      // the bridge's decision, not the agent's.
      const wanted = proposedMode(toolCall);
      if (wanted) {
        return supervisedModeId && wanted === supervisedModeId
          ? { allow: true, reason: `switch_mode stays in the supervised mode '${wanted}'` }
          : {
              allow: false,
              reason: `switch_mode to '${wanted}' would leave the supervised mode ${supervisedModeId ?? '(unknown)'}`,
            };
      }
      // Neither adapter puts the destination in `rawInput`: it is in the option ids, so
      // the answer is a choice among them rather than a yes or a no. Refusing outright is
      // not the safe default it looks like — both adapters read a refusal here as an
      // instruction to stop, and Claude's ends the ACP turn as a cancellation.
      const supervised = supervisedExit(options, supervisedModeId);
      if (supervised) {
        return {
          allow: true,
          optionId: supervised.optionId,
          reason: `switch_mode: '${supervised.optionId}' keeps the session supervised`,
        };
      }
      const known = options.filter((o) => o.optionId in MODE_BY_OPTION).map((o) => o.optionId);
      return {
        allow: false,
        reason: known.length
          ? `switch_mode offers only modes that drop supervision: ${known.join(', ')}`
          : 'switch_mode without a readable target mode cannot be checked',
      };
    }

    default:
      // execute, fetch, other — effects we cannot inspect from a tool call alone. The
      // rule is one sentence long on purpose: a shell runs only in a directory that
      // belongs to us.
      if (boundary.owned) return { allow: true, reason: `${kind} allowed: the root is our own sandbox` };
      if (boundary.allowExecute) return { allow: true, reason: `${kind} allowed: ACP_ALLOW_EXECUTE is set` };
      return { allow: false, reason: `${kind} is unverifiable and the root was handed to us, not created by us` };
  }
};

/**
 * Options are chosen out of what the agent offered — never invented.
 *
 * The one refinement worth making: ACP has no kind meaning "abort the whole turn", so
 * Codex expresses that as an ordinary `reject_once` with the id `cancel`, sitting beside
 * a `decline` that only refuses the single tool and lets the agent carry on. Declining is
 * the better answer when it is on the table — a denied command should not kill the task.
 * On file edits Codex offers no `decline` at all, and then cancelling is the only refusal
 * there is.
 */
const pickOption = (
  options: PermissionOption[],
  allow: boolean,
  preferred?: string,
): PermissionOption | undefined => {
  // A verdict that named its own option has already read the list; take it at its word.
  const named = preferred === undefined ? undefined : options.find((o) => o.optionId === preferred);
  if (named) return named;

  const wanted: PermissionOptionKind[] = allow
    ? ['allow_once', 'allow_always']
    : ['reject_once', 'reject_always'];
  for (const kind of wanted) {
    const matching = options.filter((o) => o.kind === kind);
    const gentle = matching.find((o) => o.optionId !== 'cancel');
    if (gentle ?? matching[0]) return gentle ?? matching[0];
  }
  return undefined;
};

export const decidePermission = (
  params: RequestPermissionRequest,
  supervision: Supervision,
): RequestPermissionResponse => {
  const { onDeny, log } = supervision;
  const verdict = classify(params.toolCall, params.options, supervision);
  const title = params.toolCall.title ?? params.toolCall.toolCallId;
  const kind = params.toolCall.kind ?? 'other';
  const option = pickOption(params.options, verdict.allow, verdict.optionId);
  const common = {
    sessionId: params.sessionId,
    toolCallId: params.toolCall.toolCallId,
    title,
    kind,
    reason: verdict.reason,
    locations: (params.toolCall.locations ?? []).map((l) => l.path),
    offered: params.options.map((o) => ({ optionId: o.optionId, kind: o.kind })),
  };

  if (!option) {
    // Answering with an id the agent never offered is the one thing we must not do:
    // Claude fails the whole turn with "Permission option was not offered", and Codex
    // silently downgrades it to a cancel, so the tool dies with nothing in the log.
    console.log(`  🔒 «${title}» (${kind}) → cancelled — no ${verdict.allow ? 'allow' : 'reject'} option was offered`);
    log?.('permission', { ...common, decision: 'cancelled', optionId: null });
    onDeny?.(`${title}: ${verdict.reason}`);
    return { outcome: { outcome: 'cancelled' } };
  }

  console.log(`  🔒 «${title}» (${kind}) → ${verdict.allow ? 'allow' : 'deny'} [${option.optionId}] — ${verdict.reason}`);
  log?.('permission', { ...common, decision: verdict.allow ? 'allow' : 'deny', optionId: option.optionId });
  if (!verdict.allow) onDeny?.(`${title}: ${verdict.reason}`);
  return { outcome: { outcome: 'selected', optionId: option.optionId } };
};

// --- fs/* : we advertise these capabilities on purpose ---
//
// Declaring `fs.readTextFile` / `fs.writeTextFile` makes the agent route file access
// through us instead of touching the disk behind our back. Every read and write then
// passes the boundary check and lands in the log.

const guardPath = (
  path: string,
  boundary: Boundary,
  log?: (event: string, fields: Fields) => void,
): string => {
  if (!insideRoot(boundary.root, path)) {
    log?.('fs.denied', { path, root: boundary.root });
    throw RequestError.invalidParams(undefined, `path escapes the session root ${boundary.root}: ${path}`);
  }
  return resolve(boundary.root, path);
};

const shortPath = (target: string, boundary: Boundary): string => relative(boundary.root, target) || '.';

export const readTextFileInsideRoot = async (
  params: ReadTextFileRequest,
  { boundary, log }: Supervision,
): Promise<ReadTextFileResponse> => {
  const target = guardPath(params.path, boundary, log);
  const whole = await readFile(target, 'utf8');
  console.log(`  📄 read ${shortPath(target, boundary)}`);
  log?.('fs.read', {
    sessionId: params.sessionId,
    path: shortPath(target, boundary),
    bytes: Buffer.byteLength(whole),
    line: params.line ?? null,
    limit: params.limit ?? null,
  });

  if (params.line == null && params.limit == null) return { content: whole };

  const lines = whole.split('\n');
  const from = Math.max(0, (params.line ?? 1) - 1);
  const slice = params.limit == null ? lines.slice(from) : lines.slice(from, from + params.limit);
  return { content: slice.join('\n') };
};

export const writeTextFileInsideRoot = async (
  params: WriteTextFileRequest,
  { boundary, log }: Supervision,
): Promise<WriteTextFileResponse> => {
  const target = guardPath(params.path, boundary, log);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, params.content, 'utf8');
  console.log(`  📝 wrote ${shortPath(target, boundary)} (${params.content.length} chars)`);
  log?.('fs.write', {
    sessionId: params.sessionId,
    path: shortPath(target, boundary),
    bytes: Buffer.byteLength(params.content),
  });
  return {};
};
