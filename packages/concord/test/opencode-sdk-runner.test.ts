import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync } from "fs";
import { tmpdir } from "os";
import { createServer as createHttpServer } from "http";
import { createServer } from "net";
import path from "path";

import { OpencodeSdkRunner, ChildProcessOpencodeSpawner, HealthProbeRecorder, probeHealth, buildSessionCreateBody, withStructuredOutputInstruction, extractStructuredOutput, extractPromptResult, extractJsonFromText, parseSseFrame, isRetryablePromptFailure, retryDelayMs, promptWithStructuredOutputNudges, createSessionWithRetry, isServiceStartingFailure, awaitSessionQuiescence, V2HttpApi, BACKGROUND_WORK_POLL_MS, DEFAULT_QUOTA_RETRY_INTERVAL_MS, providerQuotaRefusalOf, interruptSessionThenKill, SERVER_INTERRUPT_TIMEOUT_MS } from "../src/infra/adapters/opencode/opencode-sdk-runner";
import { noopLogger } from "../src/domain/ports/out/logger";
import type {
  OpencodeServerSpawner,
  OpencodeServerHandle,
  OpencodeClientFactory,
  OpencodePromptClient,
  OpencodeEvent,
  OpencodeEventSubscription,
  OpencodeServerAuth,
  BackgroundWorkObserver,
  LongLivedFetch,
  SessionQuiescenceProbe,
  SessionQuiescenceRequest,
  SessionShutdownRequest,
} from "../src/infra/adapters/opencode/opencode-sdk-runner";
import type { BinaryResolver } from "../src/infra/adapters/system/binary-resolver";
import type { OpencodeRunnerOptions } from "../src/domain/ports/out/opencode-runner";
import { ModelQuotaExhaustedError, UnexpectedStateError } from "../src/domain/exceptions/errors";
import type { RunMcpBackend, RunMcpBackendFactory } from "../src/infra/adapters/opencode/run-input-mcp-server";
import type { RequestRunInput } from "../src/domain/ports/in/request-run-input";
import type { RecordRunUpdate } from "../src/domain/ports/in/record-run-update";
import type { RunUpdate } from "../src/domain/entities/run-update";
import type { AnswerMap, FormDefinition } from "../src/domain/entities/run-form";

class RecordingHandle implements OpencodeServerHandle {
  public killed = false;
  public diagnosticsOutput = "";
  public constructor(public readonly port: number) {}
  public kill(): void {
    this.killed = true;
  }
  public diagnostics(): string {
    return this.diagnosticsOutput;
  }
}

class FakeSpawner implements OpencodeServerSpawner {
  public readonly spawns: Array<{ cwd: string; port: number; env?: Record<string, string> }> = [];
  public constructor(private readonly handle: RecordingHandle) {}
  public async spawn(cwd: string, port: number, env?: Record<string, string>): Promise<OpencodeServerHandle> {
    this.spawns.push({ cwd, port, env });
    return this.handle;
  }
}

interface RecordedSend {
  readonly sessionId: string;
  readonly prompt: string;
  readonly options: OpencodeRunnerOptions;
  readonly schema?: object;
  readonly signal?: AbortSignal;
}

class FakePromptClient implements OpencodePromptClient {
  public readonly calls: RecordedSend[] = [];
  public readonly sessions: Array<{ directory: string; options: OpencodeRunnerOptions }> = [];
  public readonly interrupts: string[] = [];
  public constructor(private readonly output: unknown) {}
  public async createSession(directory: string, options: OpencodeRunnerOptions): Promise<string> {
    this.sessions.push({ directory, options });
    return "session-fake";
  }
  public async prompt(sessionId: string, prompt: string, options: OpencodeRunnerOptions, schema?: object, signal?: AbortSignal): Promise<unknown> {
    this.calls.push({ sessionId, prompt, options, schema, signal });
    return this.output;
  }
  public async interrupt(sessionId: string): Promise<void> {
    this.interrupts.push(sessionId);
  }
  public async subscribeEvents(_directory: string): Promise<OpencodeEventSubscription> {
    return noOpEventSubscription();
  }
}

function noOpEventSubscription(): OpencodeEventSubscription {
  async function* empty(): AsyncGenerator<OpencodeEvent> {}
  return {
    events: empty(),
    close: () => {},
  };
}

class FakeClientFactory implements OpencodeClientFactory {
  public readonly creates: Array<{ baseUrl: string; auth: OpencodeServerAuth }> = [];
  public constructor(private readonly client: FakePromptClient) {}
  public async create(baseUrl: string, auth: OpencodeServerAuth): Promise<OpencodePromptClient> {
    this.creates.push({ baseUrl, auth });
    return this.client;
  }
}

describe("OpencodeSdkRunner.run", () => {
  it("spawns the server, sends the prompt with the per-call options, and tears it down", async () => {
    const handle = new RecordingHandle(44000);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44000);

    await runner.run("/worktrees/feature-x", "fix the bug", { agentId: "codex", modelId: "anthropic/claude-sonnet-4.5", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });

    expect(spawner.spawns).toHaveLength(1);
    expect(spawner.spawns[0].cwd).toBe("/worktrees/feature-x");
    expect(spawner.spawns[0].port).toBe(44000);
    expect(factory.creates.map((entry) => entry.baseUrl)).toEqual(["http://127.0.0.1:44000"]);
    // The client authenticates with the same per-run password pinned on the
    // spawned server via OPENCODE_SERVER_PASSWORD (OpenCode 2.x requires HTTP
    // Basic auth on every API route).
    expect(factory.creates[0]!.auth.password).toBe(spawner.spawns[0].env!.OPENCODE_SERVER_PASSWORD);
    // Agent and model travel to session creation in 2.x; the runner passes the
    // spawn directory so the session is created at the worktree location.
    expect(client.sessions).toEqual([
      { directory: "/worktrees/feature-x", options: { agentId: "codex", modelId: "anthropic/claude-sonnet-4.5", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 } },
    ]);
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].prompt).toBe("fix the bug");
    expect(client.calls[0].options).toEqual({ agentId: "codex", modelId: "anthropic/claude-sonnet-4.5", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });
    expect(handle.killed).toBe(true);
  });

  it("kills the server even if the client throws", async () => {
    const handle = new RecordingHandle(44001);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    client.prompt = async () => {
      throw new Error("agent blew up");
    };
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44001);

    await expect(
      runner.run("/worktrees/feature-x", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow("agent blew up");
    expect(handle.killed).toBe(true);
  });

  it("fails fast with a clear error when no agent is configured", async () => {
    const handle = new RecordingHandle(44002);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44002);

    await expect(
      runner.run("/worktrees/feature-x", "x", { agentId: "", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow(/no agent configured/);
    // must not spawn opencode for a misconfigured consumer
    expect(spawner.spawns).toHaveLength(0);
  });

  it("fails fast with a clear error when no model is configured", async () => {
    const handle = new RecordingHandle(44002);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44002);

    await expect(
      runner.run("/worktrees/feature-x", "x", { agentId: "build", modelId: "", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow(/no model configured/);
    expect(spawner.spawns).toHaveLength(0);
  });

  it("splits a provider/model value into providerID and modelID", async () => {
    const handle = new RecordingHandle(44003);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44003);

    await runner.run("/worktrees/feature-x", "x", { agentId: "build", modelId: "openai/gpt-4o", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].options).toEqual({ agentId: "build", modelId: "openai/gpt-4o", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });
  });

  it("treats a modelId without a slash as modelID with empty providerID", async () => {
    const handle = new RecordingHandle(44004);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44004);

    await runner.run("/worktrees/feature-x", "x", { agentId: "build", modelId: "local-model", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });

    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].options.modelId).toBe("local-model");
  });
});

describe("OpencodeSdkRunner.runStructured", () => {
  it("forwards the schema and returns the structured output", async () => {
    const handle = new RecordingHandle(44010);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient({ verdict: "approved", summary: "ok" });
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44010);

    const schema = { type: "object", properties: { verdict: { type: "string" } } };
    const output = await runner.runStructured("/worktrees/feature-x", "review this", schema, {
      agentId: "codex",
      modelId: "zai-coding-plan/glm-5.2",
      runId: "run-1",
      consumerId: "c-1",
      maxInputRounds: 0,
    });

    expect(output).toEqual({ verdict: "approved", summary: "ok" });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0].schema).toBe(schema);
    expect(client.calls[0].options.agentId).toBe("codex");
    expect(handle.killed).toBe(true);
  });
});

describe("OpencodeSdkRunner githubToken transport", () => {
  it("passes a GIT_CONFIG_* env overlay encoding the token when githubToken is set", async () => {
    const handle = new RecordingHandle(44020);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44020);

    await runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0, githubToken: "tok-123" });

    expect(spawner.spawns).toHaveLength(1);
    const env = spawner.spawns[0].env;
    expect(env).toBeDefined();
    expect(env!.GIT_CONFIG_COUNT).toBe("1");
    expect(env!.GIT_CONFIG_KEY_0).toBe("http.https://github.com/.extraheader");
    const decoded = Buffer.from(
      env!.GIT_CONFIG_VALUE_0.replace("AUTHORIZATION: basic ", ""),
      "base64",
    ).toString("utf8");
    expect(decoded).toBe("x-access-token:tok-123");
  });

  it("passes no GIT_CONFIG overlay when githubToken is absent", async () => {
    const handle = new RecordingHandle(44021);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44021);

    await runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });

    expect(spawner.spawns).toHaveLength(1);
    const env = spawner.spawns[0].env;
    // No token means no GIT_CONFIG_* keys. The env is still present because the
    // permission pre-approval inline config is always injected (see below).
    expect(env).toBeDefined();
    expect(env!.GIT_CONFIG_COUNT).toBeUndefined();
    expect(JSON.parse(env!.OPENCODE_CONFIG_CONTENT).permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
  });

  it("passes no GIT_CONFIG overlay when githubToken is empty", async () => {
    const handle = new RecordingHandle(44022);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44022);

    await runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0, githubToken: "" });

    const env = spawner.spawns[0].env;
    expect(env).toBeDefined();
    expect(env!.GIT_CONFIG_COUNT).toBeUndefined();
    expect(JSON.parse(env!.OPENCODE_CONFIG_CONTENT).permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
  });
});

describe("OpencodeSdkRunner permission pre-approval", () => {
  it("pre-approves all permissions even with no token and no wiring, so a headless run is never gated on permission.asked", async () => {
    // Regression guard for a github-failure-fix run that timed out at the 1h
    // hard limit: the agent ran `rm -f /tmp/mock-trace.log`, opencode emitted
    // permission.asked (a destructive command on a path outside the project's
    // external-directory allowlist), and the headless run blocked for ~44
    // minutes with no human to answer. The fix injects permission:"allow" into
    // the inline config for every spawn, including this minimal no-token /
    // no-wiring case which previously produced no env overlay at all.
    const handle = new RecordingHandle(44030);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44030);

    await runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });

    const env = spawner.spawns[0].env;
    expect(env).toBeDefined();
    const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
    expect(config.permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
  });
});

describe("OpencodeSdkRunner abort handling", () => {
  class AbortAwarePromptClient implements OpencodePromptClient {
    public readonly calls: RecordedSend[] = [];
    public async createSession(_directory: string, _options: OpencodeRunnerOptions): Promise<string> {
      return "session-fake";
    }
    public async interrupt(_sessionId: string): Promise<void> {}
    public async prompt(sessionId: string, prompt: string, options: OpencodeRunnerOptions, schema?: object, signal?: AbortSignal): Promise<unknown> {
      this.calls.push({ sessionId, prompt, options, schema, signal });
      return new Promise<unknown>((resolve, reject) => {
        if (signal === undefined) {
          resolve(undefined);
          return;
        }
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    public async subscribeEvents(_directory: string): Promise<OpencodeEventSubscription> {
      return noOpEventSubscription();
    }
  }

  const nextTick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("forwards the abort signal to the prompt call", async () => {
    const handle = new RecordingHandle(44030);
    const spawner = new FakeSpawner(handle);
    const client = new AbortAwarePromptClient();
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44030);

    const controller = new AbortController();
    const promise = runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }, controller.signal);

    await nextTick();
    expect(client.calls).toHaveLength(1);
    // The prompt runs under a per-attempt signal (so the stall watchdog can
    // abort just this attempt), not the run signal itself; but it must follow
    // the run signal — aborting the run aborts the in-flight prompt.
    const promptSignal = client.calls[0].signal;
    expect(promptSignal).not.toBe(controller.signal);
    expect(promptSignal?.aborted).toBe(false);

    controller.abort();
    await expect(promise).rejects.toThrow("aborted");
    expect(promptSignal?.aborted).toBe(true);
    expect(handle.killed).toBe(true);
  });

  it("kills the spawned server when the signal aborts mid-session", async () => {
    const handle = new RecordingHandle(44031);
    const spawner = new FakeSpawner(handle);
    const client = new AbortAwarePromptClient();
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44031);

    const controller = new AbortController();
    const promise = runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }, controller.signal);

    await nextTick();
    expect(handle.killed).toBe(false);

    controller.abort();
    await expect(promise).rejects.toThrow("aborted");
    expect(handle.killed).toBe(true);
  });

  it("rejects without starting a session when the signal is already aborted", async () => {
    const handle = new RecordingHandle(44032);
    const spawner = new FakeSpawner(handle);
    const client = new AbortAwarePromptClient();
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44032);

    const controller = new AbortController();
    controller.abort();

    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }, controller.signal),
    ).rejects.toThrow("aborted before start");
    expect(handle.killed).toBe(true);
    expect(client.calls).toHaveLength(0);
  });
});

describe("OpencodeSdkRunner mid-session failure diagnostics", () => {
  it("enriches a client.prompt failure with the spawned server's diagnostics so the cause is not lost", async () => {
    const handle = new RecordingHandle(44040);
    handle.diagnosticsOutput = "process exited with code 137; signal: Killed";
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    client.prompt = async () => {
      throw new Error("fetch failed");
    };
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44040);

    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow(/fetch failed.*process exited with code 137/);
    expect(handle.killed).toBe(true);
  });

  it("rethrows the original error unchanged when the server exposes no diagnostics", async () => {
    const handle = new RecordingHandle(44041);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    client.prompt = async () => {
      throw new Error("agent blew up");
    };
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44041);

    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow("agent blew up");
    expect(handle.killed).toBe(true);
  });

  it("surfaces the full error cause chain (e.g. the undici error behind a fetch failed)", async () => {
    const handle = new RecordingHandle(44042);
    handle.diagnosticsOutput = "server still listening";
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    client.prompt = async () => {
      throw new Error("fetch failed", { cause: new Error("Headers Timeout Expired") });
    };
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44042);

    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow(/fetch failed.*Headers Timeout Expired/);
    expect(handle.killed).toBe(true);
  });
});

class ScriptedPromptClient implements OpencodePromptClient {
  public readonly calls: RecordedSend[] = [];
  public constructor(private readonly script: Array<unknown | Error>) {}
  public async createSession(_directory: string, _options: OpencodeRunnerOptions): Promise<string> {
    return "session-fake";
  }
  public async interrupt(_sessionId: string): Promise<void> {}
  public async prompt(sessionId: string, prompt: string, options: OpencodeRunnerOptions, schema?: object, signal?: AbortSignal): Promise<unknown> {
    this.calls.push({ sessionId, prompt, options, schema, signal });
    const index = this.calls.length - 1;
    if (index >= this.script.length) {
      throw new Error(`ScriptedPromptClient: no scripted response at index ${index}`);
    }
    const next = this.script[index];
    if (next instanceof Error) {
      throw next;
    }
    return next;
  }
  public async subscribeEvents(_directory: string): Promise<OpencodeEventSubscription> {
    return noOpEventSubscription();
  }
}

describe("OpencodeSdkRunner prompt retry", () => {
  it("retries a transient network failure and succeeds on a later attempt", async () => {
    vi.useFakeTimers();
    try {
      const handle = new RecordingHandle(44050);
      const spawner = new FakeSpawner(handle);
      const client = new ScriptedPromptClient([new Error("fetch failed"), "ok"]);
      const factory = new FakeClientFactory(client);
      const runner = new OpencodeSdkRunner(spawner, factory, () => 44050);

      const controller = new AbortController();
      const promise = runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 }, controller.signal);

      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(2);

      await expect(promise).resolves.toBeUndefined();
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry when there is no signal (fails fast, preserving prior behaviour)", async () => {
    const handle = new RecordingHandle(44051);
    const spawner = new FakeSpawner(handle);
    const client = new ScriptedPromptClient([new Error("fetch failed"), "ok"]);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44051);

    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 }),
    ).rejects.toThrow(/fetch failed/);
    expect(client.calls).toHaveLength(1);
    expect(handle.killed).toBe(true);
  });

  it("does not retry a non-transient error even with a signal", async () => {
    const handle = new RecordingHandle(44052);
    const spawner = new FakeSpawner(handle);
    const client = new ScriptedPromptClient([new Error("agent blew up"), "ok"]);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44052);

    const controller = new AbortController();
    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 }, controller.signal),
    ).rejects.toThrow("agent blew up");
    expect(client.calls).toHaveLength(1);
    expect(handle.killed).toBe(true);
  });

  it("stops retrying when the signal aborts during the backoff delay", async () => {
    vi.useFakeTimers();
    try {
      const handle = new RecordingHandle(44053);
      const spawner = new FakeSpawner(handle);
      const client = new ScriptedPromptClient([new Error("fetch failed"), "ok"]);
      const factory = new FakeClientFactory(client);
      const runner = new OpencodeSdkRunner(spawner, factory, () => 44053);

      const controller = new AbortController();
      const promise = runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 }, controller.signal);

      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(1);

      // Abort during the 2s backoff delay, before the timer fires. Attach the
      // rejection handler before yielding so the rejection is never unhandled.
      controller.abort();
      await expect(promise).rejects.toThrow(/aborted/);

      expect(client.calls).toHaveLength(1);
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries an empty model-API response (no assistant message) and succeeds", async () => {
    vi.useFakeTimers();
    try {
      const handle = new RecordingHandle(44054);
      const spawner = new FakeSpawner(handle);
      const client = new ScriptedPromptClient([
        new UnexpectedStateError("opencode produced no assistant message for the prompt"),
        "ok",
      ]);
      const factory = new FakeClientFactory(client);
      const runner = new OpencodeSdkRunner(spawner, factory, () => 44054);

      const controller = new AbortController();
      const promise = runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 }, controller.signal);

      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2_000);
      await vi.advanceTimersByTimeAsync(0);

      await expect(promise).resolves.toBeUndefined();
      expect(client.calls).toHaveLength(2);
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("isRetryablePromptFailure", () => {
  it("retries network errors (fetch failed, ECONNREFUSED, DNS, timeout)", () => {
    expect(isRetryablePromptFailure(new Error("fetch failed"), undefined)).toBe(true);
    expect(isRetryablePromptFailure(new Error("connect ECONNREFUSED 127.0.0.1:443"), undefined)).toBe(true);
    expect(isRetryablePromptFailure(new Error("getaddrinfo EAI_AGAIN api.github.com"), undefined)).toBe(true);
    expect(isRetryablePromptFailure(new Error("Connect Timeout Error"), undefined)).toBe(true);
    expect(isRetryablePromptFailure(new Error("other side closed"), undefined)).toBe(true);
  });

  it("retries errors found in the cause chain", () => {
    const cause = new TypeError("fetch failed", { cause: new Error("ECONNRESET") });
    expect(isRetryablePromptFailure(cause, undefined)).toBe(true);
  });

  it("retries empty model-API responses only for the no-assistant-message signature (transient model-API swallow)", () => {
    // The session went idle without producing any assistant message -> the
    // model-API blip opencode swallowed -> retry.
    expect(isRetryablePromptFailure(new UnexpectedStateError("opencode produced no assistant message for the prompt"), undefined)).toBe(true);
  });

  it("does not retry a deterministic opencode API error that carries a real HTTP status and body", () => {
    // opencode itself failed (unknown agent, etc.) -> non-2xx WITH a body ->
    // deterministic, must not loop.
    expect(isRetryablePromptFailure(new UnexpectedStateError('opencode POST /api/session failed (HTTP 500): {"_tag":"UnknownError"}'), undefined)).toBe(false);
    expect(isRetryablePromptFailure(new UnexpectedStateError("opencode assistant turn failed: {\"message\":\"bad schema\"}"), undefined)).toBe(false);
  });

  it("does not retry abort errors (DOMException)", () => {
    expect(isRetryablePromptFailure(new DOMException("aborted", "AbortError"), undefined)).toBe(false);
  });

  it("does not retry when the signal is already aborted", () => {
    const controller = new AbortController();
    controller.abort();
    expect(isRetryablePromptFailure(new Error("fetch failed"), controller.signal)).toBe(false);
  });

  it("retries the opencode service_starting refusal observed right after /health passes", () => {
    const refusal = new UnexpectedStateError(
      'opencode POST /api/session/ses_1/prompt failed (HTTP 503): {"code":"service_starting"}',
    );
    expect(isRetryablePromptFailure(refusal, undefined)).toBe(true);
    // Deterministic 503s without the service_starting marker stay terminal.
    expect(isRetryablePromptFailure(new UnexpectedStateError("opencode POST /api/session failed (HTTP 503): nope"), undefined)).toBe(false);
  });

  it("does not retry non-transient errors or deterministic UnexpectedStateErrors", () => {
    expect(isRetryablePromptFailure(new Error("agent blew up"), undefined)).toBe(false);
    expect(isRetryablePromptFailure(new UnexpectedStateError("Opencode produced no structured output; final assistant text: ..."), undefined)).toBe(false);
  });
});

describe("createSessionWithRetry", () => {
  const serviceStarting = (): Error =>
    new UnexpectedStateError('opencode POST /api/session failed (HTTP 503): {"code":"service_starting"}');

  it("returns the session id once the server leaves service_starting", async () => {
    const attempts: number[] = [];
    const sessionId = await createSessionWithRetry({
      createSession: async (): Promise<string> => {
        attempts.push(attempts.length + 1);
        if (attempts.length < 3) {
          throw serviceStarting();
        }
        return "ses_ready";
      },
      maxAttempts: 6,
      delayMs: 0,
    });
    expect(sessionId).toBe("ses_ready");
    expect(attempts).toHaveLength(3);
  });

  it("rethrows the service_starting failure after exhausting the attempts", async () => {
    let calls = 0;
    await expect(
      createSessionWithRetry({
        createSession: async (): Promise<string> => {
          calls = calls + 1;
          throw serviceStarting();
        },
        maxAttempts: 3,
        delayMs: 0,
      }),
    ).rejects.toThrow(/service_starting/);
    expect(calls).toBe(3);
  });

  it("propagates any other error on the first attempt without retrying", async () => {
    let calls = 0;
    await expect(
      createSessionWithRetry({
        createSession: async (): Promise<string> => {
          calls = calls + 1;
          throw new UnexpectedStateError("opencode POST /api/session failed (HTTP 401): bad credentials");
        },
        maxAttempts: 6,
        delayMs: 0,
      }),
    ).rejects.toThrow(/HTTP 401/);
    expect(calls).toBe(1);
  });

  it("detects the service_starting signature through an error cause chain", () => {
    const inner = serviceStarting();
    const outer = new UnexpectedStateError("wrapped failure");
    (outer as { cause?: unknown }).cause = inner;
    expect(isServiceStartingFailure(outer)).toBe(true);
    expect(isServiceStartingFailure(new Error("fetch failed"))).toBe(false);
  });
});

describe("retryDelayMs", () => {
  it("uses exponential backoff capped at the max", () => {
    expect(retryDelayMs(0)).toBe(2_000);
    expect(retryDelayMs(1)).toBe(4_000);
    expect(retryDelayMs(2)).toBe(8_000);
    expect(retryDelayMs(3)).toBe(16_000);
    expect(retryDelayMs(4)).toBe(32_000);
    expect(retryDelayMs(5)).toBe(60_000);
    expect(retryDelayMs(10)).toBe(60_000);
  });
});

class FlakySpawner implements OpencodeServerSpawner {
  public readonly spawns: Array<{ cwd: string; port: number; env?: Record<string, string> }> = [];
  public lastHandle: RecordingHandle | null = null;
  public constructor(private readonly failuresBeforeSuccess: number) {}

  public async spawn(cwd: string, port: number, env?: Record<string, string>): Promise<OpencodeServerHandle> {
    this.spawns.push({ cwd, port, env });
    if (this.spawns.length <= this.failuresBeforeSuccess) {
      throw new Error(`port ${port} was busy`);
    }
    this.lastHandle = new RecordingHandle(port);
    return this.lastHandle;
  }
}

describe("OpencodeSdkRunner spawn retry", () => {
  it("retries with a fresh port when the server fails to become healthy and succeeds on a later attempt", async () => {
    let nextPort = 50000;
    const allocator = (): number => {
      nextPort = nextPort + 1;
      return nextPort;
    };
    const spawner = new FlakySpawner(2);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, allocator);

    await runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 });

    expect(spawner.spawns).toHaveLength(3);
    expect(spawner.spawns.map((entry) => entry.port)).toEqual([50001, 50002, 50003]);
    expect(factory.creates.map((entry) => entry.baseUrl)).toEqual(["http://127.0.0.1:50003"]);
    expect(client.calls).toHaveLength(1);
    expect(spawner.lastHandle!.killed).toBe(true);
  });

  it("gives up after repeated failures and surfaces the underlying error", async () => {
    const spawner = new FlakySpawner(1000);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 50050);

    await expect(
      runner.run("/wt", "x", { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 }),
    ).rejects.toThrow("did not become healthy after 3 attempts");
    expect(spawner.spawns).toHaveLength(3);
    expect(client.calls).toHaveLength(0);
  });
});

class FixedBinaryResolver implements BinaryResolver {
  public constructor(private readonly binary: string) {}
  public async resolve(_name: string): Promise<string> {
    return this.binary;
  }
}

function grabFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address !== null && typeof address === "object") {
        const port = address.port;
        server.close(() => resolve(port));
        return;
      }
      server.close();
      reject(new Error("could not grab a free port"));
    });
  });
}

describe("ChildProcessOpencodeSpawner diagnostics", () => {
  it("surfaces the opencode stderr and exit reason when the process exits before becoming healthy", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "concord-opencode-"));
    const fakeBin = path.join(dir, "opencode");
    writeFileSync(
      fakeBin,
      "#!/bin/sh\necho 'listen tcp 127.0.0.1: bind: address already in use' 1>&2\nexit 7\n",
    );
    chmodSync(fakeBin, 0o755);

    const port = await grabFreePort();
    const spawner = new ChildProcessOpencodeSpawner(new FixedBinaryResolver(fakeBin));

    await expect(spawner.spawn(dir, port)).rejects.toThrow(/address already in use/);
  });
});

describe("HealthProbeRecorder diagnostics", () => {
  // A clock the tests drive manually so the deadline-aware warning behaviour is
  // deterministic without real sleeps. Production passes Date.now.
  const timing = (warnAfterMs: number): { warnAfterMs: number; clock: () => number } => {
    let now = 0;
    return { warnAfterMs, clock: () => now };
  };

  it("summarizes observed http statuses, response bodies, connection errors, and probe count", () => {
    const recorder = new HealthProbeRecorder(41347, noopLogger, timing(10_000));
    recorder.record({ ok: false, error: "fetch failed: ECONNREFUSED" });
    recorder.record({ ok: false, status: 503, body: "warming up" });
    recorder.record({ ok: false, status: 503, body: "warming up" });

    const summary = recorder.summarize();

    expect(summary).toContain("port 41347");
    expect(summary).toContain("3 health probe(s)");
    expect(summary).toContain("http statuses observed: 503");
    expect(summary).toContain("last response body: warming up");
    expect(summary).toContain("last connection error: fetch failed: ECONNREFUSED");
  });

  it("stays silent during normal startup, then warns once readiness consumes most of the budget", () => {
    const logger = { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    // Drive the clock manually. warnAfterMs mirrors production: half of a 10s
    // budget. opencode registers its handler within ~1-2s; those probes must
    // not warn. Only past half the budget does readiness count as at risk.
    let now = 0;
    const clock = (): number => now;
    const recorder = new HealthProbeRecorder(9999, logger, { warnAfterMs: 5_000, clock });

    now = 1_000;
    recorder.record({ ok: false, status: 503, body: "warming up" });
    expect(logger.warn).not.toHaveBeenCalled();

    now = 2_500;
    recorder.record({ ok: false, status: 503, body: "warming up" });
    expect(logger.warn).not.toHaveBeenCalled();

    // Past half the budget: warn once, carrying elapsed time and probe count,
    // and do not repeat on later probes.
    now = 5_500;
    recorder.record({ ok: false, status: 503, body: "warming up" });
    recorder.record({ ok: false, error: "ECONNRESET" });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][2]).toMatchObject({ port: 9999 });
    expect(logger.warn.mock.calls[0][2]).toMatchObject({ detail: expect.stringContaining("http 503") });
    expect(logger.warn.mock.calls[0][2]).toMatchObject({ probes: 3, elapsedMs: 5_500 });
  });

  it("does not warn when the server becomes healthy within the normal startup window", () => {
    const logger = { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const recorder = new HealthProbeRecorder(9999, logger, timing(5_000));
    // A couple of transient startup misses, then ready: this is the regression
    // scenario (single "connection error: fetch failed" at spawn time).
    recorder.record({ ok: false, error: "fetch failed" });
    recorder.record({ ok: true });

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("reports when no probes completed", () => {
    const recorder = new HealthProbeRecorder(1, noopLogger, timing(10_000));
    expect(recorder.summarize()).toContain("no health probes completed");
  });
});

describe("buildSessionCreateBody", () => {
  const baseOptions = { agentId: "verifier", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 };

  it("sends the agent, the split model reference, and the worktree location", () => {
    const body = buildSessionCreateBody("/wt/pr-1", baseOptions);
    // OpenCode 2.x moved agent and model from the prompt body to session
    // creation; the model reference is the 2.x Model.Ref shape ({ id, providerID }).
    expect(body).toEqual({
      agent: "verifier",
      model: { providerID: "zai-coding-plan", id: "glm-5.2" },
      location: { directory: "/wt/pr-1" },
    });
  });

  it("omits the model when none is configured and keeps the location explicit", () => {
    const body = buildSessionCreateBody("/wt/pr-2", { ...baseOptions, modelId: "" });
    expect(body.model).toBeUndefined();
    expect(body.agent).toBe("verifier");
    expect(body.location).toEqual({ directory: "/wt/pr-2" });
  });
});

describe("withStructuredOutputInstruction", () => {
  it("appends the JSON schema as an explicit output contract with a bare-JSON final message", () => {
    const schema = { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] };
    const text = withStructuredOutputInstruction("review this PR", schema);
    expect(text).toContain("review this PR");
    expect(text).toContain(JSON.stringify(schema));
    expect(text).toMatch(/FINAL message must be exactly one JSON object/);
  });
});

describe("extractStructuredOutput", () => {
  // GET /api/session/{id}/message returns messages newest-first; each assistant
  // message carries a content array of text/reasoning/tool parts.
  const assistant = (content: unknown[], extra: object = {}): object => ({ type: "assistant", content, ...extra });

  it("returns the input of a StructuredOutput tool call when one is present (V1 compatibility)", () => {
    const messages = [
      assistant([
        { type: "text", text: "done" },
        { type: "tool", name: "StructuredOutput", state: { status: "completed", input: { verdict: "approved", summary: "ok" } } },
      ]),
      { type: "user" },
    ];
    expect(extractStructuredOutput(messages)).toEqual({ verdict: "approved", summary: "ok" });
  });

  it("prefers the newest StructuredOutput input when several exist (retries)", () => {
    const messages = [
      assistant([{ type: "tool", name: "StructuredOutput", state: { status: "completed", input: { verdict: "changes_requested", summary: "second" } } }]),
      assistant([{ type: "tool", name: "StructuredOutput", state: { status: "completed", input: { verdict: "approved", summary: "first" } } }]),
    ];
    expect(extractStructuredOutput(messages)).toEqual({ verdict: "changes_requested", summary: "second" });
  });

  it("parses the JSON object from the newest assistant text (OpenCode 2.x path)", () => {
    const messages = [
      assistant([{ type: "text", text: 'Analysis...\n\n{"escalated":false,"summary":"fixed the flake"}' }]),
      assistant([{ type: "tool", name: "shell", state: { status: "completed", input: { command: "npm test" } } }]),
    ];
    expect(extractStructuredOutput(messages)).toEqual({ escalated: false, summary: "fixed the flake" });
  });

  it("recovers JSON wrapped in a markdown fence or trailing prose", () => {
    const fenced = assistant([{ type: "text", text: "Here is my verdict:\n```json\n{\"verdict\":\"approved\"}\n```\nthanks" }]);
    expect(extractStructuredOutput([fenced])).toEqual({ verdict: "approved" });
    const trailing = assistant([{ type: "text", text: '{"verdict":"approved"}\nDone.' }]);
    expect(extractStructuredOutput([trailing])).toEqual({ verdict: "approved" });
  });

  it("returns undefined when no assistant message yields JSON", () => {
    expect(extractStructuredOutput([assistant([{ type: "text", text: "no verdict here" }])])).toBeUndefined();
    expect(extractStructuredOutput(undefined)).toBeUndefined();
    expect(extractStructuredOutput([])).toBeUndefined();
    expect(extractStructuredOutput([{ type: "user" }])).toBeUndefined();
  });
});

describe("extractJsonFromText", () => {
  it("parses whole-text JSON, fenced JSON, outermost braces, and last-line JSON", () => {
    expect(extractJsonFromText('{"a":1}')).toEqual({ a: 1 });
    expect(extractJsonFromText("prose\n```json\n{\"a\":2}\n```")).toEqual({ a: 2 });
    expect(extractJsonFromText('The verdict is {"a":3} as requested')).toEqual({ a: 3 });
    expect(extractJsonFromText('thinking...\n{"a":4}')).toEqual({ a: 4 });
  });

  it("returns undefined for text without any JSON object", () => {
    expect(extractJsonFromText("no json at all")).toBeUndefined();
    expect(extractJsonFromText("")).toBeUndefined();
  });
});

describe("extractPromptResult", () => {
  it("returns the final assistant text for unstructured prompts", () => {
    const messages = [
      { type: "assistant", content: [{ type: "text", text: "PR looks good" }] },
      { type: "user" },
    ];
    expect(extractPromptResult(messages, false)).toBe("PR looks good");
  });

  it("returns the parsed structured output for structured prompts", () => {
    const messages = [
      { type: "assistant", content: [{ type: "text", text: '{"verdict":"approved"}' }] },
      { type: "assistant", content: [{ type: "tool", name: "shell", state: { status: "completed", input: {} } }] },
    ];
    expect(extractPromptResult(messages, true)).toEqual({ verdict: "approved" });
  });

  it("throws (retryable empty-turn signature) when no assistant message exists", () => {
    expect(() => extractPromptResult([{ type: "user" }], false)).toThrow(/produced no assistant message/);
  });

  it("throws deterministically when the final assistant turn errored", () => {
    const errored = [
      { type: "assistant", content: [], finish: "error", error: { message: "provider unavailable" } },
    ];
    expect(() => extractPromptResult(errored, false)).toThrow(/provider unavailable/);
    const finishOnly = [
      { type: "assistant", content: [], finish: "error" },
    ];
    expect(() => extractPromptResult(finishOnly, false)).toThrow(/finish: error/);
  });

  it("throws with the final text attached when structured output is missing", () => {
    const messages = [
      { type: "assistant", content: [{ type: "text", text: "I could not produce JSON" }] },
    ];
    expect(() => extractPromptResult(messages, true)).toThrow(/no structured output.*I could not produce JSON/);
  });
});

describe("promptWithStructuredOutputNudges", () => {
  // GET /api/session/{id}/message returns messages newest-first; each
  // assistant message carries a content array of text parts.
  const assistant = (content: unknown[], extra: object = {}): object => ({ type: "assistant", content, ...extra });
  const textTurn = (text: string): object => [assistant([{ type: "text", text }])];

  function recordingSender(turns: unknown[][]): { sendTurn: (prompt: string) => Promise<unknown>; prompts: string[] } {
    const prompts: string[] = [];
    return {
      prompts,
      sendTurn: async (prompt: string): Promise<unknown> => {
        prompts.push(prompt);
        return turns[Math.min(prompts.length - 1, turns.length - 1)] ?? [];
      },
    };
  }

  const schema = { type: "object", properties: { prUrl: { type: "string" } }, required: ["prUrl"] };

  it("returns the structured output of the first turn without a follow-up when the agent delivers JSON", async () => {
    const sender = recordingSender([textTurn('{"prUrl":"https://github.com/o/r/pull/1"}')]);
    const output = await promptWithStructuredOutputNudges({ promptText: "fix the bug", schema, sendTurn: sender.sendTurn, maxNudges: 5 });
    expect(output).toEqual({ prUrl: "https://github.com/o/r/pull/1" });
    expect(sender.prompts).toHaveLength(1);
    expect(sender.prompts[0]).toContain("fix the bug");
    expect(sender.prompts[0]).toContain(JSON.stringify(schema));
  });

  it("nudges the session when the agent ends its turn with plain text, and returns the JSON of a later turn", async () => {
    // Production shape of the failure this driver fixes: the agent ends its
    // turn while a background suite runs ("I'll resume when it finishes") and
    // only produces the JSON object once re-prompted.
    const sender = recordingSender([
      textTurn("The diff is complete. The integration suite is running in the background. I'll resume when it finishes."),
      textTurn("Suite passed."),
      textTurn('{"prUrl":"https://github.com/o/r/pull/1"}'),
    ]);
    const output = await promptWithStructuredOutputNudges({ promptText: "fix the bug", schema, sendTurn: sender.sendTurn, maxNudges: 5 });
    expect(output).toEqual({ prUrl: "https://github.com/o/r/pull/1" });
    expect(sender.prompts).toHaveLength(3);
    expect(sender.prompts[1]).toContain("ended your turn without the required final JSON output");
    expect(sender.prompts[1]).toContain("Do not end your turn again until the task is complete");
    // The nudge repeats the output contract so the schema stays in context.
    expect(sender.prompts[1]).toContain(JSON.stringify(schema));
    expect(sender.prompts[2]).toContain("ended your turn without the required final JSON output");
  });

  it("fails with the no-structured-output signature once the nudge budget is exhausted", async () => {
    const sender = recordingSender([textTurn("still waiting for the suite")]);
    await expect(
      promptWithStructuredOutputNudges({ promptText: "fix the bug", schema, sendTurn: sender.sendTurn, maxNudges: 2 }),
    ).rejects.toThrow(/no structured output after 2 follow-up prompt\(s\).*still waiting for the suite/);
    expect(sender.prompts).toHaveLength(3);
  });

  it("propagates the deterministic errored-turn failure without nudging", async () => {
    const sender = recordingSender([[{ type: "assistant", content: [], finish: "error", error: { message: "provider unavailable" } }]]);
    await expect(
      promptWithStructuredOutputNudges({ promptText: "fix the bug", schema, sendTurn: sender.sendTurn, maxNudges: 5 }),
    ).rejects.toThrow(/provider unavailable/);
    expect(sender.prompts).toHaveLength(1);
  });

  it("propagates the retryable empty-turn signature without nudging", async () => {
    const sender = recordingSender([[]]);
    await expect(
      promptWithStructuredOutputNudges({ promptText: "fix the bug", schema, sendTurn: sender.sendTurn, maxNudges: 5 }),
    ).rejects.toThrow(/produced no assistant message/);
    expect(sender.prompts).toHaveLength(1);
  });
});

describe("parseSseFrame", () => {
  it("maps a 2.x event envelope onto { type, properties }", () => {
    const frame = JSON.stringify({
      id: "evt_1",
      type: "session.tool.called",
      location: { directory: "/wt" },
      data: { sessionID: "ses_1", input: { command: "ls" } },
    });
    expect(parseSseFrame(frame)).toEqual({
      type: "session.tool.called",
      properties: { sessionID: "ses_1", input: { command: "ls" } },
    });
  });

  it("returns undefined for heartbeats, non-JSON, and frames without a type", () => {
    expect(parseSseFrame("heartbeat")).toBeUndefined();
    expect(parseSseFrame("{not json")).toBeUndefined();
    expect(parseSseFrame('{"data":{}}')).toBeUndefined();
  });

  it("defaults properties to an empty record when the envelope has no data", () => {
    expect(parseSseFrame('{"type":"server.connected"}')).toEqual({ type: "server.connected", properties: {} });
  });
});

class CapturingBackend implements RunMcpBackend {
  public readonly tools: Map<string, { name: string; description: string; inputSchema: unknown; handler: (args: unknown) => Promise<unknown> }> = new Map();
  public started = false;
  public closed = false;

  public registerTool(
    name: string,
    description: string,
    inputSchema: unknown,
    handler: (args: unknown) => Promise<unknown>,
  ): void {
    this.tools.set(name, { name, description, inputSchema, handler });
  }

  public async start(): Promise<void> {
    this.started = true;
  }

  public async close(): Promise<void> {
    this.closed = true;
  }
}

class CapturingBackendFactory implements RunMcpBackendFactory {
  public readonly backend = new CapturingBackend();
  public requestedPorts: number[] = [];

  public async create(port: number): Promise<RunMcpBackend> {
    this.requestedPorts.push(port);
    return this.backend;
  }
}

class StubRequestRunInput implements RequestRunInput {
  public async request(_runId: string, _definition: unknown): Promise<Record<string, string | string[]>> {
    return {};
  }
}

class StubRecordRunUpdate implements RecordRunUpdate {
  public async record(runId: string, message: string): Promise<RunUpdate> {
    return new RunUpdate("update-1", runId, "c-1", message, new Date("2026-07-28T09:00:00Z"));
  }
}

function makeWiring(backendFactory: CapturingBackendFactory) {
  return {
    requestRunInput: new StubRequestRunInput(),
    recordRunUpdate: new StubRecordRunUpdate(),
    mcpBackendFactory: backendFactory,
  };
}

describe("OpencodeSdkRunner run-input MCP wiring", () => {
  it("always starts the tools MCP server before spawn and registers both tools under concord-run-tools", async () => {
    const handle = new RecordingHandle(44060);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const backendFactory = new CapturingBackendFactory();
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44060, makeWiring(backendFactory));

    await runner.run("/wt", "x", {
      agentId: "scope",
      modelId: "zai-coding-plan/glm-5.2",
      runId: "run-1",
      consumerId: "c-1",
      maxInputRounds: 2,
    });

    expect(backendFactory.backend.started).toBe(true);
    expect(backendFactory.backend.closed).toBe(true);
    expect([...backendFactory.backend.tools.keys()].sort()).toEqual(["ask_question", "post_update"]);

    expect(spawner.spawns).toHaveLength(1);
    const env = spawner.spawns[0].env;
    expect(env).toBeDefined();
    const configContent = env!.OPENCODE_CONFIG_CONTENT;
    expect(configContent).toBeDefined();
    const config = JSON.parse(configContent);
    expect(config.permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
    // OpenCode 2.x groups servers under mcp.servers, replaces `enabled` with
    // the inverse `disabled`, splits the V1 scalar timeout into purposes, and
    // defaults remote servers to OAuth — which the concord tools endpoint does
    // not speak, hence the explicit oauth:false.
    expect(config.mcp.servers["concord-run-tools"].type).toBe("remote");
    expect(config.mcp.servers["concord-run-tools"].url).toBe(`http://127.0.0.1:${backendFactory.requestedPorts[0]}/mcp`);
    expect(config.mcp.servers["concord-run-tools"].oauth).toBe(false);
    // The ask_question tool blocks for up to a full day waiting for a human.
    // The execution timeout must be sized to that worst case (24h + buffer) so
    // opencode's default never aborts the call mid-wait.
    expect(config.mcp.servers["concord-run-tools"].timeout.execution).toBeGreaterThan(60 * 60 * 1000);
    expect(config.mcp.servers["concord-input"]).toBeUndefined();
  });

  it("registers post_update but not ask_question when maxInputRounds is 0", async () => {
    const handle = new RecordingHandle(44061);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const backendFactory = new CapturingBackendFactory();
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44061, makeWiring(backendFactory));

    await runner.run("/wt", "x", {
      agentId: "scope",
      modelId: "zai-coding-plan/glm-5.2",
      runId: "run-1",
      consumerId: "c-1",
      maxInputRounds: 0,
    });

    expect(backendFactory.backend.started).toBe(true);
    expect([...backendFactory.backend.tools.keys()]).toEqual(["post_update"]);

    const env = spawner.spawns[0].env;
    expect(env).toBeDefined();
    expect(env!.OPENCODE_CONFIG_CONTENT).toBeDefined();
  });

  it("does not start the MCP server when runInput wiring is null even if maxInputRounds is positive", async () => {
    const handle = new RecordingHandle(44062);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44062);

    await runner.run("/wt", "x", {
      agentId: "scope",
      modelId: "zai-coding-plan/glm-5.2",
      runId: "run-1",
      consumerId: "c-1",
      maxInputRounds: 2,
    });

    const env = spawner.spawns[0].env;
    expect(env).toBeDefined();
    const config = JSON.parse(env!.OPENCODE_CONFIG_CONTENT);
    // No MCP server is registered without wiring, but permissions are still
    // pre-approved so the run is never gated on a permission prompt.
    expect(config.permissions).toEqual([{ action: "*", resource: "*", effect: "allow" }]);
    expect(config.mcp).toBeUndefined();
  });

  it("closes the MCP server when the opencode spawn fails", async () => {
    const spawner = new FlakySpawner(1000);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const backendFactory = new CapturingBackendFactory();
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44063, makeWiring(backendFactory));

    await expect(
      runner.run("/wt", "x", {
        agentId: "scope",
        modelId: "zai-coding-plan/glm-5.2",
        runId: "run-1",
        consumerId: "c-1",
        maxInputRounds: 2,
      }),
    ).rejects.toThrow("did not become healthy after 3 attempts");

    expect(backendFactory.backend.started).toBe(true);
    expect(backendFactory.backend.closed).toBe(true);
  });

  it("closes the MCP server when the signal is already aborted before start", async () => {
    const handle = new RecordingHandle(44064);
    const spawner = new FakeSpawner(handle);
    const client = new FakePromptClient(undefined);
    const factory = new FakeClientFactory(client);
    const backendFactory = new CapturingBackendFactory();
    const runner = new OpencodeSdkRunner(spawner, factory, () => 44064, makeWiring(backendFactory));

    const controller = new AbortController();
    controller.abort();

    await expect(
      runner.run("/wt", "x", {
        agentId: "scope",
        modelId: "zai-coding-plan/glm-5.2",
        runId: "run-1",
        consumerId: "c-1",
        maxInputRounds: 2,
      }, controller.signal),
    ).rejects.toThrow("aborted before start");

    expect(backendFactory.backend.started).toBe(true);
    expect(backendFactory.backend.closed).toBe(true);
    expect(handle.killed).toBe(true);
  });
});

describe("probeHealth", () => {
  it("does not hang when the server accepts the connection but never responds", async () => {
    // A blackhole TCP server: accepts the connection, never writes a response.
    // A bare fetch would hang here forever; the bounded probe must fail fast.
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("could not bind blackhole server");
    }
    const port = address.port;
    try {
      const start = Date.now();
      const outcome = await probeHealth(port);
      const elapsed = Date.now() - start;

      expect(outcome.ok).toBe(false);
      expect("error" in outcome && outcome.error.length > 0).toBe(true);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      server.close();
    }
  });
});

// A prompt client whose in-flight prompt either hangs until the attempt's
// AbortSignal fires (then rejects with the signal's reason — the observable
// behaviour of a real dead provider stream aborted by the stall watchdog) or
// resolves immediately with a scripted value.
class AbortAwarePromptClient implements OpencodePromptClient {
  public readonly calls: AbortSignal[] = [];
  public readonly interrupts: string[] = [];
  public constructor(private readonly script: Array<{ hang: true } | { value: unknown }>) {}
  public async createSession(_directory: string, _options: OpencodeRunnerOptions): Promise<string> {
    return "session-fake";
  }
  public async interrupt(sessionId: string): Promise<void> {
    this.interrupts.push(sessionId);
  }
  public async prompt(
    _sessionId: string,
    _prompt: string,
    _options: OpencodeRunnerOptions,
    _schema?: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.calls.push(signal as AbortSignal);
    const step = this.script[this.calls.length - 1];
    if (step !== undefined && !(step as { hang?: boolean }).hang) {
      return (step as { value: unknown }).value;
    }
    return new Promise<unknown>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
  public async subscribeEvents(_directory: string): Promise<OpencodeEventSubscription> {
    return noOpEventSubscription();
  }
}

describe("OpencodeSdkRunner model-stall retry", () => {
  function stallRunnerOptions(): OpencodeRunnerOptions {
    return { agentId: "opencode", modelId: "zai-coding-plan/glm-5.2", runId: "r", consumerId: "c", maxInputRounds: 0 };
  }

  it("re-sends the prompt after a ModelStreamStalledError abort and succeeds once the provider recovers", async () => {
    vi.useFakeTimers();
    try {
      const handle = new RecordingHandle(44060);
      const spawner = new FakeSpawner(handle);
      const client = new AbortAwarePromptClient([{ hang: true }, { value: "ok" }]);
      const factory = new FakeClientFactory(client as unknown as FakePromptClient);
      // threshold 1s, tool stall 60s, cumulative budget 2s, 1 stall retry
      const runner = new OpencodeSdkRunner(spawner, factory as unknown as OpencodeClientFactory, () => 44060, undefined, noopLogger, undefined, 1_000, 60_000, 2_000, 1);

      const controller = new AbortController();
      const promise = runner.run("/wt", "x", stallRunnerOptions(), controller.signal);

      // First attempt hangs with no session events. At 1s the watchdog
      // heartbeats (cumulative 1s < 2s budget); at 2s the budget is reached
      // and the attempt aborts with ModelStreamStalledError.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.calls).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(client.calls).toHaveLength(1);

      // 15s stall-retry delay, then the re-sent prompt completes ("ok").
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(2);
      // The stall abort must interrupt the wedged server-side generation so
      // the re-sent prompt is not queued behind a stream that never completes.
      // one interrupt stops the stalled stream; the second is the run's own
      // end, which interrupts the (now idle) session before the server is killed
      expect(client.interrupts).toEqual(["session-fake", "session-fake"]);

      await expect(promise).resolves.toBeUndefined();
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails terminally with ModelStreamStalledError once stall retries are exhausted", async () => {
    vi.useFakeTimers();
    try {
      const handle = new RecordingHandle(44061);
      const spawner = new FakeSpawner(handle);
      const client = new AbortAwarePromptClient([{ hang: true }]);
      const factory = new FakeClientFactory(client as unknown as FakePromptClient);
      // threshold 1s, budget 2s, ZERO stall retries -> first abort is terminal
      const runner = new OpencodeSdkRunner(spawner, factory as unknown as OpencodeClientFactory, () => 44061, undefined, noopLogger, undefined, 1_000, 60_000, 2_000, 0);

      const controller = new AbortController();
      const promise = runner.run("/wt", "x", stallRunnerOptions(), controller.signal);

      // Attach the rejection handler before advancing timers so the abort's
      // rejection is never unhandled at a microtask checkpoint (repo convention).
      const expectation = expect(promise).rejects.toThrow(/opencode model stream appeared stalled/);
      await vi.advanceTimersByTimeAsync(2_000);
      await expectation;
      expect(client.calls).toHaveLength(1);
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// An event subscription the test feeds by hand, standing in for the opencode
// SSE stream: every pushed frame reaches the runner's activity consumer (and
// through it the stall watchdog) on the next microtask checkpoint.
class PushableEventSubscription implements OpencodeEventSubscription {
  private readonly queue: OpencodeEvent[] = [];
  private closed = false;
  private notify: (() => void) | null = null;

  public push(event: OpencodeEvent): void {
    this.queue.push(event);
    this.notify?.();
  }

  public get events(): AsyncGenerator<OpencodeEvent> {
    return this.stream();
  }

  public close(): void {
    this.closed = true;
    this.notify?.();
  }

  private async *stream(): AsyncGenerator<OpencodeEvent> {
    while (!this.closed) {
      const next = this.queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.notify = resolve;
      });
      this.notify = null;
    }
  }
}

// A prompt client whose in-flight prompt hangs until the test completes it, or
// rejects with the attempt signal's reason when the watchdog aborts it — the
// observable behaviour of a real session blocked on a pending ask_question call.
class ParkedPromptClient implements OpencodePromptClient {
  public readonly calls: AbortSignal[] = [];
  public readonly interrupts: string[] = [];
  private complete: ((value: unknown) => void) | null = null;
  public constructor(private readonly subscription: OpencodeEventSubscription) {}
  public async createSession(_directory: string, _options: OpencodeRunnerOptions): Promise<string> {
    return "session-fake";
  }
  public async interrupt(sessionId: string): Promise<void> {
    this.interrupts.push(sessionId);
  }
  public prompt(
    _sessionId: string,
    _prompt: string,
    _options: OpencodeRunnerOptions,
    _schema?: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.calls.push(signal as AbortSignal);
    return new Promise<unknown>((resolve, reject) => {
      this.complete = resolve;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
  public completePrompt(value: unknown): void {
    this.complete?.(value);
  }
  public async subscribeEvents(_directory: string): Promise<OpencodeEventSubscription> {
    return this.subscription;
  }
}

// The run-input port as the dispatcher wires it in production: ask_question
// parks on the human until the form is answered.
class ParkingRequestRunInput implements RequestRunInput {
  public readonly requests: Array<{ runId: string; definition: FormDefinition }> = [];
  private answerWith: ((answers: AnswerMap) => void) | null = null;
  public request(runId: string, definition: FormDefinition): Promise<AnswerMap> {
    this.requests.push({ runId, definition });
    return new Promise<AnswerMap>((resolve) => {
      this.answerWith = resolve;
    });
  }
  public answer(answers: AnswerMap): void {
    this.answerWith?.(answers);
  }
}

function sessionEvent(type: string): OpencodeEvent {
  return { type, properties: { sessionID: "session-fake" } };
}

describe("OpencodeSdkRunner stall watchdog vs ask_question", () => {
  function askQuestionArgs(): unknown {
    return {
      prompt: "Which lever for the wait?",
      fields: [{ key: "lever", label: "Lever", inputType: "text", defaultValue: "A" }],
    };
  }

  function buildRunner(port: number, wiring: { requestRunInput: RequestRunInput; recordRunUpdate: RecordRunUpdate; mcpBackendFactory: RunMcpBackendFactory }): { runner: OpencodeSdkRunner; handle: RecordingHandle; subscription: PushableEventSubscription; client: ParkedPromptClient } {
    const handle = new RecordingHandle(port);
    const subscription = new PushableEventSubscription();
    const client = new ParkedPromptClient(subscription);
    const factory = new FakeClientFactory(client as unknown as FakePromptClient);
    // threshold 1s, tool stall 5s, cumulative idle budget 60s
    const runner = new OpencodeSdkRunner(new FakeSpawner(handle), factory as unknown as OpencodeClientFactory, () => port, wiring, noopLogger, undefined, 1_000, 5_000, 60_000);
    return { runner, handle, subscription, client };
  }

  const scopeOptions: OpencodeRunnerOptions = { agentId: "scope", modelId: "zai-coding-plan/glm-5.2", runId: "run-1", consumerId: "c-1", maxInputRounds: 1 };

  it("keeps the attempt alive while ask_question waits for a human past the tool-stall window, and completes once answered", async () => {
    vi.useFakeTimers();
    try {
      const requestRunInput = new ParkingRequestRunInput();
      const backendFactory = new CapturingBackendFactory();
      const { runner, handle, subscription, client } = buildRunner(44070, {
        requestRunInput,
        recordRunUpdate: new StubRecordRunUpdate(),
        mcpBackendFactory: backendFactory,
      });

      const controller = new AbortController();
      const outcome = runner.run("/wt", "x", scopeOptions, controller.signal);
      let settled: "resolved" | "rejected" | null = null;
      outcome.then(() => { settled = "resolved"; }, () => { settled = "rejected"; });

      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(1);

      // opencode dispatches the ask_question MCP tool and the call parks on the
      // operator — the production incident: a pending form, then 15 silent
      // minutes, then "tool stream appeared stalled".
      subscription.push(sessionEvent("session.tool.called"));
      const askQuestion = backendFactory.backend.tools.get("ask_question");
      expect(askQuestion).toBeDefined();
      const toolCall = askQuestion!.handler(askQuestionArgs());
      await vi.advanceTimersByTimeAsync(0);
      expect(requestRunInput.requests).toHaveLength(1);

      // Four tool-stall windows of total session silence: no abort.
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).toBeNull();
      expect(client.calls[0]!.aborted).toBe(false);

      // The operator answers; the tool result goes back and the turn completes.
      requestRunInput.answer({ lever: "A" });
      await vi.advanceTimersByTimeAsync(0);
      await expect(toolCall).resolves.toMatchObject({ isError: false });
      subscription.push(sessionEvent("session.tool.success"));
      client.completePrompt("done");
      await vi.advanceTimersByTimeAsync(0);
      await expect(outcome).resolves.toBeUndefined();
      expect(handle.killed).toBe(true);
      expect(backendFactory.backend.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still aborts a genuinely hung tool with ToolStreamStalledError when no input wait is in progress", async () => {
    vi.useFakeTimers();
    try {
      const { runner, handle, subscription, client } = buildRunner(44071, {
        requestRunInput: new ParkingRequestRunInput(),
        recordRunUpdate: new StubRecordRunUpdate(),
        mcpBackendFactory: new CapturingBackendFactory(),
      });

      const controller = new AbortController();
      const outcome = runner.run("/wt", "x", scopeOptions, controller.signal);
      const expectation = expect(outcome).rejects.toThrow(/opencode tool stream appeared stalled/);

      await vi.advanceTimersByTimeAsync(0);
      // a bash tool is dispatched and then goes silent — nobody is waiting on a human
      subscription.push(sessionEvent("session.tool.called"));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(5_001);
      await expectation;

      expect(client.calls[0]!.aborted).toBe(true);
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes tool-stall detection after the input wait ends, so a tool that hangs post-answer is still caught", async () => {
    vi.useFakeTimers();
    try {
      const requestRunInput = new ParkingRequestRunInput();
      const backendFactory = new CapturingBackendFactory();
      const { runner, handle, subscription, client } = buildRunner(44072, {
        requestRunInput,
        recordRunUpdate: new StubRecordRunUpdate(),
        mcpBackendFactory: backendFactory,
      });

      const controller = new AbortController();
      const outcome = runner.run("/wt", "x", scopeOptions, controller.signal);
      const expectation = expect(outcome).rejects.toThrow(/opencode tool stream appeared stalled/);

      await vi.advanceTimersByTimeAsync(0);
      subscription.push(sessionEvent("session.tool.called"));
      const askQuestion = backendFactory.backend.tools.get("ask_question");
      expect(askQuestion).toBeDefined();
      void askQuestion!.handler(askQuestionArgs());
      await vi.advanceTimersByTimeAsync(0);

      // parked far past the tool-stall window, then answered
      await vi.advanceTimersByTimeAsync(60_000);
      expect(client.calls[0]!.aborted).toBe(false);
      requestRunInput.answer({ lever: "A" });
      await vi.advanceTimersByTimeAsync(0);

      // the answer never produces a tool.success and nothing else happens: a
      // genuine hang now, caught one fresh window after the wait ended
      await vi.advanceTimersByTimeAsync(5_001);
      await expectation;
      expect(client.calls[0]!.aborted).toBe(true);
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Background work: a turn ends only when the session is quiescent
// ---------------------------------------------------------------------------

class RecordingBackgroundWork implements BackgroundWorkObserver {
  public readonly events: string[] = [];
  public backgroundWorkStarted(): void {
    this.events.push("started");
  }
  public backgroundWorkEnded(): void {
    this.events.push("ended");
  }
}

interface ProbeStep {
  // The agent is running when the pass waits: the wait blocks until endTurn().
  readonly running: boolean;
  readonly pending: boolean;
}

const QUIET: ProbeStep = { running: false, pending: false };
const PENDING: ProbeStep = { running: false, pending: true };

// A probe scripted pass by pass: each awaitAgentIdle call takes the next step
// (the last one repeats), backgroundWorkPending answers from the current one.
class ScriptedQuiescenceProbe implements SessionQuiescenceProbe {
  public idleWaits = 0;
  public pendingChecks = 0;
  private finishTurn: (() => void) | null = null;
  private readonly steps: readonly ProbeStep[];

  public constructor(...steps: ProbeStep[]) {
    this.steps = steps;
  }

  public async awaitAgentIdle(_sessionId: string): Promise<void> {
    const step = this.steps[Math.min(this.idleWaits, this.steps.length - 1)] as ProbeStep;
    this.idleWaits = this.idleWaits + 1;
    if (step.running) {
      await new Promise<void>((resolve) => {
        this.finishTurn = resolve;
      });
    }
  }

  public async backgroundWorkPending(_sessionId: string): Promise<boolean> {
    this.pendingChecks = this.pendingChecks + 1;
    const step = this.steps[Math.min(this.idleWaits - 1, this.steps.length - 1)] as ProbeStep;
    return step.pending;
  }

  public endTurn(): void {
    const finish = this.finishTurn;
    this.finishTurn = null;
    finish?.();
  }
}

function quiescenceRequest(
  probe: SessionQuiescenceProbe,
  observer: BackgroundWorkObserver = new RecordingBackgroundWork(),
  signal?: AbortSignal,
): SessionQuiescenceRequest {
  return { sessionId: "ses_1", probe, backgroundWork: observer, signal, pollMs: BACKGROUND_WORK_POLL_MS };
}

describe("awaitSessionQuiescence", () => {
  it("returns after two quiet passes without polling or reporting a wait", async () => {
    vi.useFakeTimers();
    try {
      const probe = new ScriptedQuiescenceProbe(QUIET, QUIET);
      const observer = new RecordingBackgroundWork();
      const done = awaitSessionQuiescence(quiescenceRequest(probe, observer));
      await vi.advanceTimersByTimeAsync(0);
      await expect(done).resolves.toBeUndefined();
      expect(probe.idleWaits).toBe(2);
      expect(probe.pendingChecks).toBe(2);
      expect(observer.events).toEqual(["ended"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls and reports the wait while background work is pending, then returns once the agent is idle with nothing left", async () => {
    vi.useFakeTimers();
    try {
      const probe = new ScriptedQuiescenceProbe(PENDING, PENDING, PENDING, QUIET, QUIET);
      const observer = new RecordingBackgroundWork();
      let settled = false;
      const done = awaitSessionQuiescence(quiescenceRequest(probe, observer)).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(observer.events).toEqual(["ended", "started"]);

      await vi.advanceTimersByTimeAsync(BACKGROUND_WORK_POLL_MS);
      expect(observer.events).toEqual(["ended", "started", "ended", "started"]);

      await vi.advanceTimersByTimeAsync(BACKGROUND_WORK_POLL_MS);
      await vi.advanceTimersByTimeAsync(BACKGROUND_WORK_POLL_MS);
      await done;
      expect(settled).toBe(true);
      expect(probe.idleWaits).toBe(5);
      expect(probe.pendingChecks).toBe(5);
      // the wait is reported only between an observed idle and the next pass
      expect(observer.events).toEqual(["ended", "started", "ended", "started", "ended", "started", "ended"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not return on a single quiet pass when the confirm pass finds the agent running a notification turn", async () => {
    vi.useFakeTimers();
    try {
      // The race the confirm pass closes: the first pass sees a quiet session,
      // yet a job that finished in the meantime has already started the agent.
      const probe = new ScriptedQuiescenceProbe(QUIET, { running: true, pending: true }, QUIET, { running: true, pending: false });
      const observer = new RecordingBackgroundWork();
      let settled = false;
      const done = awaitSessionQuiescence(quiescenceRequest(probe, observer)).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      // blocked on the confirm pass's turn: nothing has been reported pending
      expect(settled).toBe(false);
      expect(observer.events).toEqual(["ended"]);

      // that turn ends with new work pending: the wait is reported, the poll goes on
      probe.endTurn();
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).toBe(false);
      expect(observer.events).toEqual(["ended", "started"]);
      await vi.advanceTimersByTimeAsync(BACKGROUND_WORK_POLL_MS);
      expect(observer.events).toEqual(["ended", "started", "ended"]);

      // the next notification turn ends with nothing left: quiescent at last
      probe.endTurn();
      await vi.advanceTimersByTimeAsync(0);
      await done;
      expect(settled).toBe(true);
      expect(probe.idleWaits).toBe(4);
      expect(observer.events).toEqual(["ended", "started", "ended"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops with the run's abort reason when the signal fires during the poll", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const scripted = new ScriptedQuiescenceProbe(PENDING);
      // like the real client, the probe's requests reject once the run is aborted
      const probe: SessionQuiescenceProbe = {
        awaitAgentIdle: async (sessionId: string) => {
          if (controller.signal.aborted) {
            throw controller.signal.reason;
          }
          await scripted.awaitAgentIdle(sessionId);
        },
        backgroundWorkPending: (sessionId: string) => scripted.backgroundWorkPending(sessionId),
      };
      const done = awaitSessionQuiescence(quiescenceRequest(probe, new RecordingBackgroundWork(), controller.signal));
      const expectation = expect(done).rejects.toThrow(/run aborted/);
      await vi.advanceTimersByTimeAsync(0);
      expect(scripted.idleWaits).toBe(1);

      controller.abort(new Error("run aborted"));
      await vi.advanceTimersByTimeAsync(0);
      await expectation;
      // no further poll was scheduled after the abort
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("propagates a probe failure instead of reading it as quiescence", async () => {
    const failing: SessionQuiescenceProbe = {
      awaitAgentIdle: async () => {},
      backgroundWorkPending: async () => {
        throw new UnexpectedStateError("opencode GET /api/experimental/job returned no data array: {}");
      },
    };
    await expect(awaitSessionQuiescence(quiescenceRequest(failing))).rejects.toThrow(/no data array/);
  });
});

interface ScriptedServer {
  readonly baseUrl: string;
  readonly requests: string[];
  close(): Promise<void>;
}

// A scripted stand-in for the OpenCode HTTP API: records the sequence of
// requests the client makes and answers each route the client drives.
function startScriptedOpencodeServer(script: { readonly pendingJobPolls: number; readonly jobPayload?: unknown; readonly finalAssistant?: unknown }): Promise<ScriptedServer> {
  const requests: string[] = [];
  let jobPolls = 0;
  const assistant = (text: string): unknown => ({ type: "assistant", content: [{ type: "text", text }] });
  const server = createHttpServer((req, res) => {
    const url = req.url ?? "";
    const respond = (status: number, body: unknown): void => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(status === 204 ? undefined : JSON.stringify(body));
    };
    // OpenCode 2.x authenticates every route with the per-run Basic auth
    if (req.headers.authorization !== AUTHORIZATION) {
      return respond(401, { error: "unauthorized" });
    }
    if (req.method === "POST" && url === "/api/session/ses_1/prompt") {
      requests.push("prompt");
      return respond(204, undefined);
    }
    if (req.method === "POST" && url === "/api/experimental/session/ses_1/wait") {
      requests.push("wait");
      return respond(204, undefined);
    }
    if (req.method === "GET" && url.startsWith("/api/experimental/job?")) {
      jobPolls = jobPolls + 1;
      const running = jobPolls <= script.pendingJobPolls;
      requests.push(running ? "jobs:running" : "jobs:none");
      const query = new URL(url, "http://scripted").searchParams;
      if (query.get("sessionID") !== "ses_1" || query.get("status") !== "running" || query.get("descendants") !== "true") {
        return respond(400, { error: `unexpected job query: ${url}` });
      }
      if (script.jobPayload !== undefined) {
        return respond(200, script.jobPayload);
      }
      return respond(200, { data: running ? [{ id: "sh_1", kind: "shell", status: "running" }] : [] });
    }
    if (req.method === "GET" && url === "/api/session/ses_1/inbox") {
      requests.push("inbox");
      return respond(200, { data: [] });
    }
    if (req.method === "GET" && url === "/api/session/ses_1/message") {
      requests.push("messages");
      return respond(
        200,
        // The scripted server's final turn, or the default pair of a completed turn.
        { data: script.finalAssistant === undefined ? [assistant('{"ok":true}'), assistant("running the suite in the background")] : script.finalAssistant },
      );
    }
    return respond(404, { error: `unexpected request ${req.method} ${url}` });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        throw new Error("no port");
      }
      resolve({ baseUrl: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

const SERVER_PASSWORD = "secret";
const AUTHORIZATION = `Basic ${Buffer.from(`opencode:${SERVER_PASSWORD}`).toString("base64")}`;
// The options of every scripted-server prompt: a provider-less model, so a
// quota refusal in those turns states no reset the schedule could read.
const PROMPT_OPTIONS: OpencodeRunnerOptions = { agentId: "build", modelId: "model", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 };

describe("V2HttpApi prompt quiescence", () => {
  // The real client over the global fetch against the scripted server. The
  // production factory differs only in loading undici through a dynamic import
  // that vitest's module runner cannot execute, and in passing the observer
  // and poll interval through — which the runner-level tests below cover.
  // A 5ms poll keeps the real-timer tests fast; production uses BACKGROUND_WORK_POLL_MS.
  function clientFor(server: ScriptedServer, observer: BackgroundWorkObserver): V2HttpApi {
    const fetchFn = ((request: { url: string; method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
      fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: request.signal })) as LongLivedFetch;
    return new V2HttpApi(server.baseUrl, AUTHORIZATION, fetchFn, observer, 5);
  }

  it("waits for background work before reading the messages and reports the wait to the observer", async () => {
    const server = await startScriptedOpencodeServer({ pendingJobPolls: 2 });
    try {
      const observer = new RecordingBackgroundWork();
      const client = clientFor(server, observer);
      const output = await client.prompt("ses_1", "do it", PROMPT_OPTIONS, undefined, undefined);
      expect(output).toBe('{"ok":true}');
      expect(server.requests).toEqual([
        "prompt",
        "wait", "jobs:running",
        "wait", "jobs:running",
        "wait", "jobs:none", "inbox",
        "wait", "jobs:none", "inbox",
        "messages",
      ]);
      expect(observer.events).toEqual(["ended", "started", "ended", "started", "ended"]);
    } finally {
      await server.close();
    }
  });

  it("delivers structured output produced in a notification turn without a nudge", async () => {
    const server = await startScriptedOpencodeServer({ pendingJobPolls: 1 });
    try {
      const client = clientFor(server, new RecordingBackgroundWork());
      const output = await client.prompt("ses_1", "do it", PROMPT_OPTIONS, { type: "object" }, undefined);
      expect(output).toEqual({ ok: true });
      // exactly one prompt: the JSON arrived in a turn a completion notification
      // started, so the nudge fallback never fired
      expect(server.requests.filter((entry) => entry === "prompt")).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("reads the messages after one confirmed quiescent pass when nothing is pending", async () => {
    const server = await startScriptedOpencodeServer({ pendingJobPolls: 0 });
    try {
      const observer = new RecordingBackgroundWork();
      const client = clientFor(server, observer);
      await client.prompt("ses_1", "do it", PROMPT_OPTIONS, undefined, undefined);
      expect(server.requests).toEqual(["prompt", "wait", "jobs:none", "inbox", "wait", "jobs:none", "inbox", "messages"]);
      expect(observer.events).toEqual(["ended"]);
    } finally {
      await server.close();
    }
  });

  it("fails loudly when the job listing has an unexpected shape, instead of reading it as no work", async () => {
    const server = await startScriptedOpencodeServer({ pendingJobPolls: 0, jobPayload: { jobs: [] } });
    try {
      const client = clientFor(server, new RecordingBackgroundWork());
      await expect(client.prompt("ses_1", "do it", PROMPT_OPTIONS, undefined, undefined)).rejects.toThrow(/no data array/);
      expect(server.requests).not.toContain("messages");
    } finally {
      await server.close();
    }
  });

  it("the run's abort ends the quiescence wait", async () => {
    const server = await startScriptedOpencodeServer({ pendingJobPolls: 99 });
    try {
      const client = clientFor(server, new RecordingBackgroundWork());
      const controller = new AbortController();
      const outcome = client.prompt("ses_1", "do it", PROMPT_OPTIONS, undefined, controller.signal);
      setTimeout(() => controller.abort(new Error("run aborted")), 30);
      await expect(outcome).rejects.toThrow();
      expect(server.requests).not.toContain("messages");
    } finally {
      await server.close();
    }
  });
});

// A prompt client whose turn ends at once with a background job still running.
// Like V2HttpApi it reports the wait to the background-work observer, then
// parks until the test ends the wait — the moment the real client returns
// once the last job's notification turn has run.
class BackgroundWorkPromptClient implements OpencodePromptClient {
  public readonly calls: AbortSignal[] = [];
  public observer: BackgroundWorkObserver | null = null;
  private complete: ((value: unknown) => void) | null = null;
  public constructor(
    private readonly subscription: OpencodeEventSubscription,
    private readonly reportPending: boolean,
  ) {}
  public async createSession(_directory: string, _options: OpencodeRunnerOptions): Promise<string> {
    return "session-fake";
  }
  public async interrupt(_sessionId: string): Promise<void> {}
  public prompt(
    _sessionId: string,
    _prompt: string,
    _options: OpencodeRunnerOptions,
    _schema?: object,
    signal?: AbortSignal,
  ): Promise<unknown> {
    this.calls.push(signal as AbortSignal);
    if (this.reportPending) {
      queueMicrotask(() => this.observer?.backgroundWorkStarted());
    }
    return new Promise<unknown>((resolve, reject) => {
      this.complete = resolve;
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
  public completePrompt(value: unknown): void {
    this.complete?.(value);
  }
  public async subscribeEvents(_directory: string): Promise<OpencodeEventSubscription> {
    return this.subscription;
  }
}

// Hands the runner's background-work observer to the client, as the real
// factory does, and insists the runner passed one.
class ObserverHandingClientFactory implements OpencodeClientFactory {
  public constructor(private readonly client: BackgroundWorkPromptClient) {}
  public async create(_baseUrl: string, _auth: OpencodeServerAuth, backgroundWork?: BackgroundWorkObserver): Promise<OpencodePromptClient> {
    if (backgroundWork === undefined) {
      throw new Error("the runner must pass a background-work observer");
    }
    this.client.observer = backgroundWork;
    return this.client;
  }
}

describe("OpencodeSdkRunner stall watchdog vs background work", () => {
  function buildRunner(port: number, reportPending: boolean): { runner: OpencodeSdkRunner; handle: RecordingHandle; subscription: PushableEventSubscription; client: BackgroundWorkPromptClient } {
    const handle = new RecordingHandle(port);
    const subscription = new PushableEventSubscription();
    const client = new BackgroundWorkPromptClient(subscription, reportPending);
    // threshold 1s, tool stall 5s, cumulative idle budget 2s, ZERO stall
    // retries so a model-stall abort is terminal and easy to assert on
    const runner = new OpencodeSdkRunner(new FakeSpawner(handle), new ObserverHandingClientFactory(client), () => port, null, noopLogger, undefined, 1_000, 5_000, 2_000, 0);
    return { runner, handle, subscription, client };
  }

  const runOptions: OpencodeRunnerOptions = { agentId: "build", modelId: "zai-coding-plan/glm-5.4", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 };

  it("keeps the attempt alive while the agent is idle with background work pending past the cumulative model-idle budget", async () => {
    vi.useFakeTimers();
    try {
      const { runner, handle, subscription, client } = buildRunner(44080, true);
      const controller = new AbortController();
      const outcome = runner.run("/wt", "x", runOptions, controller.signal);
      let settled: "resolved" | "rejected" | null = null;
      outcome.then(() => { settled = "resolved"; }, () => { settled = "rejected"; });

      await vi.advanceTimersByTimeAsync(0);
      expect(client.calls).toHaveLength(1);

      // six cumulative-idle budgets of total session silence while the job
      // runs: the production incident was a spec implementation waiting on
      // five exploration subagents and a dependency install
      await vi.advanceTimersByTimeAsync(12_000);
      expect(settled).toBeNull();
      expect(client.calls[0]!.aborted).toBe(false);

      // the last job completes; OpenCode starts the agent (the event reaches
      // the watchdog first), its turn runs and ends, and the client's
      // quiescence wait returns
      subscription.push(sessionEvent("session.execution.started"));
      client.observer?.backgroundWorkEnded();
      client.completePrompt("done");
      await vi.advanceTimersByTimeAsync(0);
      await expect(outcome).resolves.toBeUndefined();
      expect(handle.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still aborts a silently idle session with ModelStreamStalledError when no background work is reported", async () => {
    vi.useFakeTimers();
    try {
      const { runner, client } = buildRunner(44081, false);
      const controller = new AbortController();
      const outcome = runner.run("/wt", "x", runOptions, controller.signal);
      const expectation = expect(outcome).rejects.toThrow(/opencode model stream appeared stalled/);

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2_001);
      await expectation;

      expect(client.calls[0]!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes stall detection when session.execution.started shows a job notification started the agent mid-wait", async () => {
    vi.useFakeTimers();
    try {
      const { runner, subscription, client } = buildRunner(44082, true);
      const controller = new AbortController();
      const outcome = runner.run("/wt", "x", runOptions, controller.signal);
      let settled: "resolved" | "rejected" | null = null;
      outcome.then(() => { settled = "resolved"; }, () => { settled = "rejected"; });

      await vi.advanceTimersByTimeAsync(0);
      // paused while the job runs: well past the budget, no abort
      await vi.advanceTimersByTimeAsync(5_000);
      expect(settled).toBeNull();

      // the agent is running again, and the client has not polled yet: the
      // event alone re-arms detection, because the resumed turn can stall too
      subscription.push(sessionEvent("session.execution.started"));
      const expectation = expect(outcome).rejects.toThrow(/opencode model stream appeared stalled/);
      await vi.advanceTimersByTimeAsync(2_001);
      await expectation;
      expect(client.calls[0]!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// Ending a run: the session is interrupted before its server is killed
// ---------------------------------------------------------------------------

describe("OpencodeSdkRunner ends a run by interrupting its session before killing its server", () => {
  // A shared trail of the two shutdown calls, written by the fake server handle
  // and the fake client, so a test can assert their order.
  function build(port: number): { runner: OpencodeSdkRunner; trail: string[]; handle: RecordingHandle; client: FakePromptClient } {
    const trail: string[] = [];
    const handle = new RecordingHandle(port);
    const kill = handle.kill.bind(handle);
    handle.kill = () => {
      trail.push("kill");
      kill();
    };
    const client = new FakePromptClient(undefined);
    client.interrupt = async (sessionId: string) => {
      trail.push(`interrupt:${sessionId}`);
    };
    const runner = new OpencodeSdkRunner(new FakeSpawner(handle), new FakeClientFactory(client), () => port);
    return { runner, trail, handle, client };
  }

  const shutdownOptions: OpencodeRunnerOptions = { agentId: "build", modelId: "provider/model", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 };

  it("interrupts the session, then kills the server, when the run completes", async () => {
    const { runner, trail } = build(44110);
    await runner.run("/wt", "x", shutdownOptions);
    expect(trail).toEqual(["interrupt:session-fake", "kill"]);
  });

  it("interrupts the session, then kills the server, when the run is aborted mid-turn", async () => {
    // A server that dies with the turn still running leaves the session busy
    // in the shared session store, and the user's OpenCode service resumes it
    // on its next start: an unsupervised agent with no run and no timeout.
    const { runner, trail, client } = build(44111);
    client.prompt = (_sessionId, _prompt, _options, _schema, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const controller = new AbortController();
    const outcome = runner.run("/wt", "x", shutdownOptions, controller.signal);
    const expectation = expect(outcome).rejects.toThrow(/run aborted/);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error("run aborted"));
    await expectation;
    expect(trail).toEqual(["interrupt:session-fake", "kill"]);
  });

  it("interrupts the session exactly once when the abort and the run's end race", async () => {
    const { runner, trail, client } = build(44114);
    client.prompt = (_sessionId, _prompt, _options, _schema, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const controller = new AbortController();
    const outcome = runner.run("/wt", "x", shutdownOptions, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort(new Error("run aborted"));
    await expect(outcome).rejects.toThrow(/run aborted/);
    expect(trail).toEqual(["interrupt:session-fake", "kill"]);
  });

  it("still completes the run and kills the server when the interrupt throws", async () => {
    const { runner, trail, handle, client } = build(44112);
    client.interrupt = async () => {
      throw new Error("server already gone");
    };
    await expect(runner.run("/wt", "x", shutdownOptions)).resolves.toBeUndefined();
    expect(trail).toEqual(["kill"]);
    expect(handle.killed).toBe(true);
  });

  it("kills the server after a bounded wait when the interrupt never answers", async () => {
    vi.useFakeTimers();
    try {
      const { runner, trail, handle, client } = build(44113);
      client.interrupt = () => new Promise<void>(() => {});
      const outcome = runner.run("/wt", "x", shutdownOptions);
      await vi.advanceTimersByTimeAsync(SERVER_INTERRUPT_TIMEOUT_MS - 1);
      expect(handle.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await expect(outcome).resolves.toBeUndefined();
      expect(trail).toEqual(["kill"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("interruptSessionThenKill", () => {
  function request(trail: string[], interrupt: SessionShutdownRequest["interrupt"], timeoutMs = 1_000): SessionShutdownRequest {
    return { interrupt, timeoutMs, kill: () => trail.push("kill") };
  }

  it("kills only once the interrupt has settled", async () => {
    const trail: string[] = [];
    await interruptSessionThenKill(request(trail, () => new Promise<void>((resolve) => resolve())));
    expect(trail).toEqual(["kill"]);
  });

  it("keeps the order when the interrupt resolves asynchronously", async () => {
    const trail: string[] = [];
    await interruptSessionThenKill(
      request(trail, () => new Promise<void>((resolve) => setTimeout(() => { trail.push("interrupted"); resolve(); }, 10)), 1_000),
    );
    expect(trail).toEqual(["interrupted", "kill"]);
  });

  it("kills when the interrupt rejects", async () => {
    const trail: string[] = [];
    await interruptSessionThenKill(request(trail, async () => { throw new Error("refused"); }));
    expect(trail).toEqual(["kill"]);
  });

  it("abandons a silent interrupt after the timeout, then kills", async () => {
    vi.useFakeTimers();
    try {
      const trail: string[] = [];
      const done = interruptSessionThenKill(request(trail, () => new Promise<void>(() => {}), 5_000));
      await vi.advanceTimersByTimeAsync(4_999);
      expect(trail).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(trail).toEqual(["kill"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});


// A turn the model provider ended on its exhausted quota, as OpenCode
// reports it on the final assistant message: the type is OpenCode's own
// classification, the message is the provider's words.
function quotaErroredTurn(message: string, extra: Record<string, unknown> = {}): unknown {
  return [
    {
      type: "assistant",
      error: { type: "provider.quota", message, status: 429, response: { body: "{\"error\":{\"code\":\"1308\"}}" }, ...extra },
    },
  ];
}

// The instant as a clock in Singapore shows it, to the second.
function singaporeWallClock(instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(instant);
  const field = (type: string): string => parts.find((part) => part.type === type)?.value ?? "00";
  return `${field("year")}-${field("month")}-${field("day")} ${field("hour")}:${field("minute")}:${field("second")}`;
}

// Sends one prompt against the scripted server and returns what it threw.
async function rejectionOf(server: ScriptedServer, options: OpencodeRunnerOptions, schema?: object): Promise<unknown> {
  const client = new V2HttpApi(server.baseUrl, AUTHORIZATION, globalFetch(), new RecordingBackgroundWork(), 5);
  try {
    await client.prompt("ses_1", "do it", options, schema, undefined);
  } catch (cause) {
    return cause;
  }
  throw new Error("the prompt was expected to be refused for quota");
}

function globalFetch(): LongLivedFetch {
  return ((request: { url: string; method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
    fetch(request.url, { method: request.method, headers: request.headers, body: request.body, signal: request.signal })) as LongLivedFetch;
}

describe("V2HttpApi provider quota", () => {
  it("reports a turn the provider ended on its quota as the error a run is parked for", async () => {
    // Two hours ahead, on the second, so the instant survives the message.
    const resetAt = new Date(Math.ceil(Date.now() / 1000) * 1000 + 2 * 3_600_000);
    const message = `Usage limit reached for 5 hour. Your limit will reset at ${singaporeWallClock(resetAt)}`;
    const server = await startScriptedOpencodeServer({ pendingJobPolls: 0, finalAssistant: quotaErroredTurn(message) });
    try {
      const thrown = await rejectionOf(server, { ...PROMPT_OPTIONS, modelId: "zai-coding-plan/glm-5.4" });
      expect(thrown).toBeInstanceOf(ModelQuotaExhaustedError);
      const quota = thrown as ModelQuotaExhaustedError;
      expect(quota.resumeAt).toEqual(resetAt);
      expect(quota.providerId).toBe("zai-coding-plan");
      expect(quota.providerMessage).toBe(message);
      expect(quota.resetAt).toEqual(resetAt);
    } finally {
      await server.close();
    }
  });

  it("sends the prompt once: a refusal for quota is left to the run, not retried in the attempt", async () => {
    const server = await startScriptedOpencodeServer({
      pendingJobPolls: 0,
      finalAssistant: quotaErroredTurn("Usage limit reached for 5 hour. Your limit will reset at 2099-01-01 06:14:06"),
    });
    try {
      await rejectionOf(server, { ...PROMPT_OPTIONS, modelId: "zai-coding-plan/glm-5.4" });
      expect(server.requests).toEqual(["prompt", "wait", "jobs:none", "inbox", "wait", "jobs:none", "inbox", "messages"]);
    } finally {
      await server.close();
    }
  });

  it("reports the refusal on a structured prompt too, without a follow-up prompt", async () => {
    const server = await startScriptedOpencodeServer({
      pendingJobPolls: 0,
      finalAssistant: quotaErroredTurn("Usage limit reached for 5 hour. Your limit will reset at 2099-01-01 06:14:06"),
    });
    try {
      const thrown = await rejectionOf(server, { ...PROMPT_OPTIONS, modelId: "zai-coding-plan/glm-5.4" }, { type: "object" });
      expect(thrown).toBeInstanceOf(ModelQuotaExhaustedError);
      expect(server.requests.filter((entry) => entry === "prompt")).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("waits the retry interval when the provider states no reset time", async () => {
    const server = await startScriptedOpencodeServer({
      pendingJobPolls: 0,
      finalAssistant: quotaErroredTurn("You exceeded your current quota, please check your plan and billing details."),
    });
    try {
      const before = Date.now();
      const thrown = await rejectionOf(server, { ...PROMPT_OPTIONS, modelId: "openai/gpt-4o" });
      const after = Date.now();
      expect(thrown).toBeInstanceOf(ModelQuotaExhaustedError);
      const resumeAt = (thrown as ModelQuotaExhaustedError).resumeAt.getTime();
      expect(resumeAt).toBeGreaterThanOrEqual(before + DEFAULT_QUOTA_RETRY_INTERVAL_MS);
      expect(resumeAt).toBeLessThanOrEqual(after + DEFAULT_QUOTA_RETRY_INTERVAL_MS);
      // Nothing was stated: the wait is a periodic retry, not a reset the provider named.
      expect((thrown as ModelQuotaExhaustedError).resetAt).toBeNull();
    } finally {
      await server.close();
    }
  });

  it("waits the delay the provider stated, when it stated one", async () => {
    const server = await startScriptedOpencodeServer({
      pendingJobPolls: 0,
      finalAssistant: quotaErroredTurn("rate limited", { retryAfterMs: 90_000 }),
    });
    try {
      const before = Date.now();
      const thrown = await rejectionOf(server, { ...PROMPT_OPTIONS, modelId: "anthropic/claude-sonnet-4-5" });
      const quota = thrown as ModelQuotaExhaustedError;
      expect(quota.resumeAt.getTime()).toBeGreaterThanOrEqual(before + 90_000);
      expect(quota.resetAt).toEqual(quota.resumeAt);
      const resumeAt = quota.resumeAt.getTime();
      expect(resumeAt).toBeGreaterThanOrEqual(before + 90_000);
      expect(resumeAt).toBeLessThanOrEqual(Date.now() + 90_000);
    } finally {
      await server.close();
    }
  });

  it("still reports a turn that ended on another provider error as it always did", async () => {
    const server = await startScriptedOpencodeServer({
      pendingJobPolls: 0,
      finalAssistant: [{ type: "assistant", error: { type: "provider.auth", message: "invalid api key" } }],
    });
    try {
      const thrown = await rejectionOf(server, PROMPT_OPTIONS);
      expect(thrown).toBeInstanceOf(UnexpectedStateError);
      expect(thrown).not.toBeInstanceOf(ModelQuotaExhaustedError);
      expect((thrown as Error).message).toMatch(/opencode assistant turn failed: .*provider\.auth/);
    } finally {
      await server.close();
    }
  });
});

describe("providerQuotaRefusalOf", () => {
  const messageList = (finalAssistant: unknown): unknown => ({ data: [finalAssistant] });

  it("reads the provider's words and stated delay off the final assistant message", () => {
    expect(providerQuotaRefusalOf(messageList({ type: "assistant", error: { type: "provider.quota", message: "limit", retryAfterMs: 5_000 } }))).toEqual({
      message: "limit",
      retryAfterMs: 5_000,
    });
    expect(providerQuotaRefusalOf(messageList({ type: "assistant", error: { type: "provider.quota", message: "limit" } }))).toEqual({
      message: "limit",
      retryAfterMs: null,
    });
  });

  it("returns null for a turn that ended any other way", () => {
    expect(providerQuotaRefusalOf(messageList({ type: "assistant" }))).toBeNull();
    expect(providerQuotaRefusalOf(messageList({ type: "assistant", error: { type: "provider.rate-limit", message: "slow down" } }))).toBeNull();
    expect(providerQuotaRefusalOf(messageList({ type: "assistant", error: "provider.quota" }))).toBeNull();
    expect(providerQuotaRefusalOf(messageList({ type: "user", error: { type: "provider.quota", message: "limit" } }))).toBeNull();
    expect(providerQuotaRefusalOf({ data: [] })).toBeNull();
    expect(providerQuotaRefusalOf({ data: { not: "a list" } })).toBeNull();
    expect(providerQuotaRefusalOf(undefined)).toBeNull();
  });

  it("reads only the final assistant message", () => {
    const list = { data: [{ type: "assistant", content: [{ type: "text", text: "done" }] }, { type: "assistant", error: { type: "provider.quota", message: "older" } }] };
    expect(providerQuotaRefusalOf(list)).toBeNull();
  });
});

describe("OpencodeSdkRunner hands an exhausted provider quota up to the run", () => {
  // The shutdown trail of the fake server handle and client, as in the
  // session-interrupt tests above.
  function build(port: number): { runner: OpencodeSdkRunner; trail: string[]; handle: RecordingHandle; client: FakePromptClient } {
    const trail: string[] = [];
    const handle = new RecordingHandle(port);
    const kill = handle.kill.bind(handle);
    handle.kill = () => {
      trail.push("kill");
      kill();
    };
    const client = new FakePromptClient(undefined);
    client.interrupt = async (sessionId: string) => {
      trail.push(`interrupt:${sessionId}`);
    };
    const runner = new OpencodeSdkRunner(new FakeSpawner(handle), new FakeClientFactory(client), () => port);
    return { runner, trail, handle, client };
  }

  const options: OpencodeRunnerOptions = { agentId: "build", modelId: "zai-coding-plan/glm-5.4", runId: "run-1", consumerId: "c-1", maxInputRounds: 0 };
  const quota = new ModelQuotaExhaustedError(
    new Date("2026-12-05T22:14:06.000Z"),
    new Date("2026-12-05T22:14:06.000Z"),
    "zai-coding-plan",
    "Usage limit reached for 5 hour.",
  );

  it("ends the attempt with the error itself, beside whatever the server printed", async () => {
    const { runner, handle, client } = build(44120);
    // Server output would otherwise wrap the cause in a generic error.
    handle.diagnosticsOutput = "server listening on http://127.0.0.1:44120";
    client.prompt = async () => {
      throw quota;
    };

    await expect(runner.run("/wt", "x", options)).rejects.toBe(quota);
  });

  it("does not retry the prompt, and still ends the session before the server", async () => {
    const { runner, trail, client } = build(44121);
    const recordedPrompt = client.prompt.bind(client);
    client.prompt = async (...args: Parameters<typeof recordedPrompt>) => {
      await recordedPrompt(...args);
      throw quota;
    };

    await expect(runner.run("/wt", "x", options, new AbortController().signal)).rejects.toBe(quota);
    expect(client.calls).toHaveLength(1);
    expect(trail).toEqual(["interrupt:session-fake", "kill"]);
  });
});
