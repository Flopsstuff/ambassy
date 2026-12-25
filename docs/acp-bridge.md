# The ACP bridge

Specification: <https://agentclientprotocol.com/protocol/overview>. The SDK is
`@agentclientprotocol/sdk` 2.16.1, and the protocol version it negotiates is `1` — two different
numbers that both travel in the same handshake, so it is worth knowing which is which.

`src/acp/agent.ts` is the A2A server from `src/agent.ts` with the placeholder executor replaced by
one that forwards the task to a real coding agent — `AcpExecutor`, in `src/acp/executor.ts`. The
backend is chosen by the launch command:

```bash
yarn agent:claude   # claude-agent-acp, the Claude Agent SDK
yarn agent:codex    # codex-acp, which itself drives a codex app-server child
```

## ACP in one paragraph

ACP is the mirror image of A2A. The agent is a child process addressed over stdin/stdout in
newline-delimited JSON-RPC, and the *client* is whoever launched it — normally an editor, here the
bridge. The client declares capabilities, opens a session with a working directory, sends a
prompt, and then reads a stream of updates until the turn stops. Along the way the agent asks the
client for permission and, if the client advertised it, for file access.

```
initialize  ──►  session/new  ──►  session/prompt  ──►  session/update × N  ──►  stop
                                        ▲                      │
                                        └── session/request_permission ──┘
```

## Connecting

```ts
const child = spawn(bin, [], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
const stream = acp.ndJsonStream(
  Writable.toWeb(child.stdin),    // writable first — outgoing
  Readable.toWeb(child.stdout),   // readable second
);
const conn = acp.client({ name: 'ambassy-bridge' })
  .onRequest(acp.methods.client.session.requestPermission, …)
  .onRequest(acp.methods.client.fs.readTextFile, …)
  .onRequest(acp.methods.client.fs.writeTextFile, …)
  .connect(stream);
```

`connect`, not `connectWith`: the connection must outlive a single callback. `ClientSideConnection`
was removed in SDK 2.0.

Every import goes through `@agentclientprotocol/sdk/unstable`. Since 2.0 the bare package binds
stable-only Zod schemas, and responses are parsed through them rather than merely typed by them:
`PromptResponse.usage` is still an unstable field, so through the default entry it is stripped at
runtime and the token budget reads zero without an error anywhere.

SDK 2.16 took the field out of the schema altogether, following the
[Token Usage RFD](https://agentclientprotocol.com/rfds/token-usage): an agent now reports each
model call as a `token_usage` session update, and only to a client that advertised
`session.tokenUsage`. The bridge advertises it and sums the updates of a turn into that turn's
`usage`. codex-acp 2.18 sends them. claude-agent-acp 0.119.2 is still built on SDK 2.15.0 — it
carries its own copy, so the tree holds two — and sends the old field, which the bridge's parser
drops. For a turn without `token_usage` the bridge falls back to `_meta.quota.token_count`, which
both adapters attach to the prompt response; it leaves the cache out of `inputTokens`, so the
bridge adds the cache counts back to match ACP's `Usage`. The two SDK copies never meet: each
adapter is its own process and the wire between them is JSON.

The `name` in `acp.client({ … })` is what the bridge calls *itself* downstream — the editor's side
of ACP — and stays `ambassy-bridge` whatever `AGENT_NAME` says. `AGENT_NAME` names the agent
upstream, in the Agent Card an A2A caller reads; the two point in opposite directions.

The bridge advertises `fs.readTextFile` and `fs.writeTextFile` deliberately. Declaring them makes
the agent route file access through the bridge rather than touching the disk unobserved, so every
read and write passes the boundary check and lands in the log. `terminal` is not advertised —
the adapters then run commands themselves, and the bridge only sees the permission request.

## Supervised session mode

After `session/new` the bridge sets the session mode explicitly instead of accepting the default,
because both defaults route the decision somewhere other than the bridge. Both were caught doing
it:

- **Claude** inherits the human's own `permissions.defaultMode` from Claude Code settings. Where
  that is `auto`, the adapter approves its own tool calls and not one request arrives. The bridge
  selects `default` ("Manual").
- **Codex**'s `agent` mode carries `approvalsReviewer: "auto_review"` — an automatic reviewer that
  answers on the client's behalf. Under it Codex overwrote a file two directories above its own
  root without asking. The bridge selects `read-only`, whose reviewer is `user`. The name is about
  approvals, not about writing: since codex-acp 2.x every edit arrives as a permission request,
  inside the workspace too, and the classifier passes the ones that stay inside the root.

The two vocabularies do not overlap, so the mode is a per-backend constant in `BACKENDS`.

A mode that cannot be established ends the session, and the half-started adapter is stopped along
with it. The alternative — noting the miss and prompting anyway — leaves the adapter in whichever
mode it chose, which for both backends is one where it answers its own permission requests, while
the bridge goes on reporting a supervision it is no longer performing. The failure is recorded as
`adapter.failed`.

## Event mapping

| ACP | A2A |
|---|---|
| — | `AgentEvent.task()` first, always |
| empty request | `INPUT_REQUIRED`, and the adapter stays up |
| `agent_message_chunk` | `WORKING` + text, coalesced; collected for the artifact |
| `agent_thought_chunk` | `WORKING`, marked as thinking |
| `tool_call` | `WORKING`: `«title» (kind, status)` |
| `tool_call_update` | `WORKING`, only when the status actually changed |
| `plan` | `WORKING`, the entries as a list |
| `token_usage` | nothing upstream; summed into the turn's `usage` |
| `stop: end_turn` | `artifactUpdate` (`acp-answer`) + `COMPLETED` |
| `stop: cancelled` | `CANCELED`, carrying the refusal reason when the classifier caused it |
| `stop: refusal` | `FAILED` |
| `stop: max_tokens`, `max_turn_requests` | `COMPLETED`, the reason in the artifact's data part |
| anything else | ignored, but the `default:` branch must exist — agents may invent tags |

The artifact carries two parts: the assembled answer as text, and a data part with `backend`,
`sessionId`, `root`, `stopReason`, every tool call, the count of failed ones, refusals, and token
usage.

**Chunks are coalesced on purpose.** Codex streams one token per update; forwarded verbatim that
buries the wire under hundreds of single-word SSE frames, while Claude arrives in paragraphs and
reads fine. Text is buffered and flushed at 160 characters, on a newline, before any tool or plan
frame, and at the end of the turn.

## Cancellation

In ACP cancelling is a notification, not a request: `session/cancel` goes out, updates keep
arriving, and the turn closes with `stopReason: 'cancelled'`.

Two cases need care, because of the [A2A contract](a2a.md#the-canceltask-contract):

- **A cancel can arrive before there is a session to cancel.** The first event must be `task`, and
  it is published before the adapter is acquired, so a client reacting to that first frame gets in
  while `spawn`, `initialize` and `session/new` are still running — several seconds. `cancelTask`
  therefore records the task id as well as sending the notification, and `execute` checks that
  flag after acquiring the runtime and stops before prompting.
- **A turn may end `end_turn` despite the cancel.** The artifact is published anyway, so the work
  that happened is not discarded, and the task then reports `CANCELED`.

## Differences the bridge has to absorb

| | claude-agent-acp | codex-acp |
|---|---|---|
| `stopReason` | all five values | only `end_turn` and `cancelled`; a terminal failure arrives as `end_turn` |
| Authentication failure | at `session/prompt` | at `session/new`, as `-32000` |
| A wrong `optionId` | throws, the turn fails | silently becomes a cancel |
| `current_mode_update` | sent | never sent |
| Mode vocabulary | `default`, `acceptEdits`, `plan`, `auto` | `read-only`, `agent`, `agent-full-access` |
| `models` in the `session/new` reply | absent | present |
| stderr | everything goes there | nearly silent; the child's stderr is swallowed unless `APP_SERVER_LOGS` is set |

Because Codex never reports `refusal` or the token ceilings, and hides terminal failures behind
`end_turn`, the bridge counts failed tool calls separately rather than trusting `stopReason` alone.

## ACP invariants

- **`ndJsonStream(writable, readable)` takes the outgoing stream first.** The wrong order gives a
  connection that hangs rather than an error.
- **`mcpServers` must be present in `session/new`**, empty array included. A missing key is a hard
  error; a malformed value is quietly replaced with `[]`.
- **Both adapters exit on stdin EOF**, by design. `echo '…' | codex-acp` prints nothing and exits
  0. stdin stays open for the life of the process.
- **Claude validates `cwd`** on `session/new`: absolute, exists, is a directory — three distinct
  errors. Codex does not.
