import { describe, it, expect, afterEach, vi } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Argon2PasswordSecretDeriver,
  Consumer,
  ConsumerRegistrable,
  Credential,
  InMemoryCredentialStore,
  InMemoryEventStore,
  InMemoryRunRepository,
  MakeApp,
  SecureRemotePasswordIssuer,
  SqliteCredentialStore,
  SqliteDatabase,
  SqlitePersistenceFactory,
  TEST_ARGON2ID_PARAMETERS,
  success,
  builtinCommandHandlers,
  parseArgv,
  runCommand,
  type CommandHandler,
  type Rule,
  type Handler,
  type Run,
  type Result,
  type EventHandlerError,
  type Event,
  type App,
} from "../../src/index";
import { userCreateCommand } from "../../src/cli/commands/user-create-command";
import { userDeleteCommand } from "../../src/cli/commands/user-delete-command";
import { eventEmitCommand } from "../../src/cli/commands/event-emit-command";
import { contextUpsertCommand } from "../../src/cli/commands/context-upsert-command";
import { producerOffPeakCommand } from "../../src/cli/commands/producer-off-peak-command";
import { buildUserCommandDeps } from "../../src/cli/main/compose";

interface TempDb {
  readonly path: string;
  readonly dir: string;
}

const tempDbs: TempDb[] = [];

function newTempDb(): TempDb {
  const dir = mkdtempSync(join(tmpdir(), "concord-cli-"));
  const path = join(dir, "test.db");
  const temp = { path, dir };
  tempDbs.push(temp);
  return temp;
}

afterEach(() => {
  while (tempDbs.length > 0) {
    const temp = tempDbs.pop();
    if (temp !== undefined) {
      rmSync(temp.dir, { recursive: true, force: true });
    }
  }
});

function resolveApiBaseUrl(app: App): string {
  const internal = app as unknown as {
    startables: Array<{ address: { host: string; port: number } | null }>;
  };
  for (const service of internal.startables) {
    if (service.address !== null && service.address !== undefined) {
      return `${service.address.host}:${service.address.port}`;
    }
  }
  throw new Error("No started API server found on App");
}

// Reads a producer's off-peak-only flag back through a connection of its
// own, so an assertion never depends on the one a command closed.
async function readProducerFlag(databasePath: string, producerId: string): Promise<boolean> {
  const bundle = new SqlitePersistenceFactory(databasePath).create();
  const flag = await bundle.producerStateRepository.getOffPeakOnly(producerId);
  await bundle.database.close();
  return flag;
}

class CliEventRule implements Rule<unknown> {
  public decide(event: Event<unknown>): boolean {
    return event.type === "cli-event";
  }
}

class RecordingCliHandler implements Handler<unknown> {
  public readonly calls: Run<unknown>[] = [];

  public async handle(run: Run<unknown>, _signal: AbortSignal): Promise<Result<void, EventHandlerError>> {
    this.calls.push(run);
    return success<void, EventHandlerError>(undefined);
  }
}

describe("user create command", () => {
  it("persists a credential against a temp sqlite database and returns the descriptor", async () => {
    const temp = newTempDb();
    const deps = buildUserCommandDeps(temp.path, TEST_ARGON2ID_PARAMETERS);

    const descriptor = await userCreateCommand({ name: "alice", password: "secret", deps });

    expect(descriptor).toEqual({ username: "alice" });

    const verifyDb = new SqliteDatabase(temp.path);
    const verifyStore = new SqliteCredentialStore(verifyDb);
    const stored = await verifyStore.getByName("alice");
    expect(stored.username).toBe("alice");
    expect(stored.salt).toHaveLength(32);
    expect(stored.verifier).toHaveLength(512);
    expect(await verifyStore.exists("alice")).toBe(true);
    await verifyDb.close();
  });

  it("re-derivation with the same inputs produces a different salt (random salt each issue)", async () => {
    const temp = newTempDb();
    const deps = buildUserCommandDeps(temp.path, TEST_ARGON2ID_PARAMETERS);

    await userCreateCommand({ name: "bob", password: "hunter2", deps });

    const verifyDb = new SqliteDatabase(temp.path);
    const verifyStore = new SqliteCredentialStore(verifyDb);
    const stored = await verifyStore.getByName("bob");

    const deriver = new Argon2PasswordSecretDeriver(TEST_ARGON2ID_PARAMETERS);
    const issuer = new SecureRemotePasswordIssuer(deriver);
    const reference = await issuer.generate("bob", "hunter2");

    expect(stored.salt).not.toBe(reference.salt);
    expect(stored.verifier).not.toBe(reference.verifier);
    await verifyDb.close();
  });
});

describe("user delete command", () => {
  it("deletes a previously-created user and removes the credential", async () => {
    const temp = newTempDb();
    const createDeps = buildUserCommandDeps(temp.path, TEST_ARGON2ID_PARAMETERS);
    await userCreateCommand({ name: "alice", password: "secret", deps: createDeps });

    const deleteDeps = buildUserCommandDeps(temp.path, TEST_ARGON2ID_PARAMETERS);
    const result = await userDeleteCommand({ name: "alice", deps: deleteDeps });

    expect(result).toEqual({ username: "alice" });

    const verifyDb = new SqliteDatabase(temp.path);
    const verifyStore = new SqliteCredentialStore(verifyDb);
    expect(await verifyStore.exists("alice")).toBe(false);
    await verifyDb.close();
  });
});

describe("event emit command", () => {
  let app: App | null = null;

  afterEach(async () => {
    if (app !== null) {
      await app.stop();
      app = null;
    }
  });

  it("logs in, signs POST /api/events, and triggers the live consumer", async () => {
    const credentialStore = new InMemoryCredentialStore();
    const deriver = new Argon2PasswordSecretDeriver(TEST_ARGON2ID_PARAMETERS);
    const issuer = new SecureRemotePasswordIssuer(deriver);
    const issued = await issuer.generate("alice", "super-secret");
    await credentialStore.save(new Credential("alice", issued.salt, issued.verifier));

    const handler = new RecordingCliHandler();

    app = MakeApp({
      eventStore: new InMemoryEventStore(),
      runRepository: new InMemoryRunRepository(),
      credentialStore,
      api: { host: "127.0.0.1", port: 0 },
      auth: {
        argon2: TEST_ARGON2ID_PARAMETERS,
        handshakeTtlMs: 30_000,
        sessionLifetimeMs: 3_600_000,
        freshnessWindowMs: 5 * 60 * 1000,
        pepper: "integration-pepper",
      },
    });
    app.register(
      new ConsumerRegistrable(new Consumer<unknown>("recorder", new CliEventRule(), handler, [], [])),
    );
    await app.start();

    const baseUrl = resolveApiBaseUrl(app);
    const descriptor = await eventEmitCommand({
      origin: `http://${baseUrl}`,
      username: "alice",
      password: "super-secret",
      type: "cli-event",
      payload: { hello: "world" },
      argon2: TEST_ARGON2ID_PARAMETERS,
    });

    expect(descriptor.type).toBe("cli-event");
    expect(descriptor.producerId).toBe("cli");
    expect(descriptor.payload).toEqual({ hello: "world" });

    expect(handler.calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe("context upsert command", () => {
  let app: App | null = null;

  afterEach(async () => {
    if (app !== null) {
      await app.stop();
      app = null;
    }
  });

  it("creates the context on first upsert and updates it on the second", async () => {
    const credentialStore = new InMemoryCredentialStore();
    const deriver = new Argon2PasswordSecretDeriver(TEST_ARGON2ID_PARAMETERS);
    const issuer = new SecureRemotePasswordIssuer(deriver);
    const issued = await issuer.generate("alice", "super-secret");
    await credentialStore.save(new Credential("alice", issued.salt, issued.verifier));

    app = MakeApp({
      eventStore: new InMemoryEventStore(),
      runRepository: new InMemoryRunRepository(),
      credentialStore,
      api: { host: "127.0.0.1", port: 0 },
      auth: {
        argon2: TEST_ARGON2ID_PARAMETERS,
        handshakeTtlMs: 30_000,
        sessionLifetimeMs: 3_600_000,
        freshnessWindowMs: 5 * 60 * 1000,
        pepper: "integration-pepper",
      },
    });
    await app.start();

    const baseUrl = resolveApiBaseUrl(app);
    const origin = `http://${baseUrl}`;
    const payload = { pipelineName: "writer-pipeline", region: "eu-central-1" };

    const created = await contextUpsertCommand({
      origin,
      username: "alice",
      password: "super-secret",
      name: "deploy-context",
      payload,
      secrets: { profile: "deploy-profile" },
      argon2: TEST_ARGON2ID_PARAMETERS,
    });

    expect(created.name).toBe("deploy-context");
    expect(created.payload).toEqual(payload);
    expect(created.secretNames).toEqual(["profile"]);

    const updated = await contextUpsertCommand({
      origin,
      username: "alice",
      password: "super-secret",
      name: "deploy-context",
      payload: { pipelineName: "writer-pipeline", region: "eu-central-1", account: "639966646786" },
      secrets: { profile: "deploy-profile", token: "abc" },
      argon2: TEST_ARGON2ID_PARAMETERS,
    });

    expect(updated.name).toBe("deploy-context");
    expect(updated.secretNames).toEqual(["profile", "token"]);
    expect(updated.payload).toEqual({
      pipelineName: "writer-pipeline",
      region: "eu-central-1",
      account: "639966646786",
    });
  });
});

describe("producer off-peak command", () => {
  it("persists the flag against a temp sqlite database and returns the producerId with the flag read back", async () => {
    const temp = newTempDb();

    const flagged = await producerOffPeakCommand({
      deps: { bundle: new SqlitePersistenceFactory(temp.path).create() },
      producerId: "spec-pool",
      offPeakOnly: true,
    });
    expect(flagged).toEqual({ producerId: "spec-pool", offPeakOnly: true });
    expect(await readProducerFlag(temp.path, "spec-pool")).toBe(true);
    // A producer that was never flagged reads false.
    expect(await readProducerFlag(temp.path, "github-pr")).toBe(false);

    const cleared = await producerOffPeakCommand({
      deps: { bundle: new SqlitePersistenceFactory(temp.path).create() },
      producerId: "spec-pool",
      offPeakOnly: false,
    });
    expect(cleared).toEqual({ producerId: "spec-pool", offPeakOnly: false });
    expect(await readProducerFlag(temp.path, "spec-pool")).toBe(false);
  });
});

describe("producer-off-peak set command", () => {
  /** Stands in for the process ending at `process.exit`, which a test cannot
   * call; carries the argument the handler passed. */
  class SimulatedProcessExit extends Error {
    public constructor(public readonly exitArgument: string | number | null | undefined) {
      super(`process.exit(${String(exitArgument)})`);
    }
  }

  interface CliRun {
    readonly exitCode: number;
    readonly stdout: string[];
    readonly stderr: string[];
  }

  function handler(): CommandHandler {
    const registered = builtinCommandHandlers()["producer-off-peak set"];
    if (registered === undefined) {
      throw new Error("producer-off-peak set is not registered among the built-in commands");
    }
    return registered;
  }

  // Runs the command the way `concord producer-off-peak set …` would, with
  // the process streams captured and `process.exit` turned into a thrown
  // marker carrying the exit code.
  async function run(args: string[]): Promise<CliRun> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const capture = (chunks: string[]) => (chunk: unknown): boolean => {
      chunks.push(String(chunk));
      return true;
    };
    const writeStdout = vi.spyOn(process.stdout, "write").mockImplementation(capture(stdout));
    const writeStderr = vi.spyOn(process.stderr, "write").mockImplementation(capture(stderr));
    const exit = vi.spyOn(process, "exit").mockImplementation((code?: string | number | null): never => {
      throw new SimulatedProcessExit(code);
    });
    try {
      const exitCode = await handler()(parseArgv(args));
      return { exitCode, stdout, stderr };
    } catch (cause) {
      if (cause instanceof SimulatedProcessExit) {
        const exitCode = typeof cause.exitArgument === "number" ? cause.exitArgument : 0;
        return { exitCode, stdout, stderr };
      }
      throw cause;
    } finally {
      writeStdout.mockRestore();
      writeStderr.mockRestore();
      exit.mockRestore();
    }
  }

  it("prints one JSON line with the producerId and offPeakOnly, and persists the flag", async () => {
    const temp = newTempDb();

    const flagged = await run(["producer-off-peak", "set", "--id", "spec-pool", "--value", "true", "--database", temp.path]);
    expect(flagged.exitCode).toBe(0);
    expect(flagged.stdout).toEqual([`${JSON.stringify({ producerId: "spec-pool", offPeakOnly: true })}\n`]);
    expect(flagged.stderr).toEqual([]);
    expect(await readProducerFlag(temp.path, "spec-pool")).toBe(true);

    const cleared = await run(["producer-off-peak", "set", "--id", "spec-pool", "--value", "false", "--database", temp.path]);
    expect(cleared.exitCode).toBe(0);
    expect(cleared.stdout).toEqual([`${JSON.stringify({ producerId: "spec-pool", offPeakOnly: false })}\n`]);
    expect(await readProducerFlag(temp.path, "spec-pool")).toBe(false);
  });

  it("accepts 1 and 0 as true and false", async () => {
    const temp = newTempDb();

    const one = await run(["producer-off-peak", "set", "--id", "spec-pool", "--value", "1", "--database", temp.path]);
    expect(one.exitCode).toBe(0);
    expect(one.stdout).toEqual([`${JSON.stringify({ producerId: "spec-pool", offPeakOnly: true })}\n`]);

    const zero = await run(["producer-off-peak", "set", "--id", "spec-pool", "--value", "0", "--database", temp.path]);
    expect(zero.exitCode).toBe(0);
    expect(zero.stdout).toEqual([`${JSON.stringify({ producerId: "spec-pool", offPeakOnly: false })}\n`]);
  });

  it("rejects a --value that is not true, 1, false or 0 with exit code 2, before the database is touched", async () => {
    const temp = newTempDb();

    const result = await run(["producer-off-peak", "set", "--id", "spec-pool", "--value", "yes", "--database", temp.path]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toEqual(['concord: --value must be "true" or "false"\n']);
    expect(result.stdout).toEqual([]);
    expect(existsSync(temp.path)).toBe(false);
  });

  it("requires --value and --id, exiting with code 2", async () => {
    const temp = newTempDb();

    const noValue = await run(["producer-off-peak", "set", "--id", "spec-pool", "--database", temp.path]);
    expect(noValue.exitCode).toBe(2);
    expect(noValue.stderr).toEqual(["concord: missing required flag --value\n"]);
    expect(noValue.stdout).toEqual([]);

    const noId = await run(["producer-off-peak", "set", "--value", "true", "--database", temp.path]);
    expect(noId.exitCode).toBe(2);
    expect(noId.stderr).toEqual(["concord: missing required flag --id\n"]);
    expect(noId.stdout).toEqual([]);
  });
});
