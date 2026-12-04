import type { RequestRunInput } from "../../../domain/ports/in/request-run-input";
import type { FormDefinition, FieldDefinition, AnswerMap, FormImage } from "../../../domain/entities/run-form";
import { InputRoundsExceededError, InvalidFormAnswersError } from "../../../domain/exceptions/errors";
import type { PortAllocator } from "./opencode-sdk-runner";
import { readFormImages, type FormImageSpec } from "./run-form-image-reader";

const HOST = "127.0.0.1";
const TOOL_NAME = "ask_question";

// The per-run MCP server is renamed from concord-run-input to concord-run-tools
// because it now hosts more than the ask_question tool (post_update shares the
// same per-run lifecycle). One server name covers every tool registered on the
// shared backend, so a single OPENCODE_CONFIG_CONTENT entry exposes them all.
export const RUN_TOOLS_MCP_SERVER_NAME = "concord-run-tools";

const ASK_QUESTION_DESCRIPTION =
  "Ask the user a question with one or more fields. The call blocks until the user submits the form.\n\n" +
  "Guidelines:\n" +
  "- Provide `context`: a Markdown preamble presenting your analysis/findings so the user can answer in context. This is shown to the user BEFORE the prompt and fields. Keep it factual and concise.\n" +
  "- For every `select` field, set `defaultValue` to the option you recommend. The recommended option is the one the user most likely should pick; mark it by appending \" (Recommended)\" to its label AND set `defaultValue` to that exact option string. The UI pre-selects `defaultValue`, so this is what makes the recommendation the true default.\n" +
  "- Attach `images` when the question is about something visual: save screenshots as image files (PNG/JPEG/GIF/WebP, e.g. rendered with a headless browser) and pass their paths — relative paths resolve against your working directory. Give each a short `label` (e.g. \"Option A — two-pane layout\") and pair them with a select field so the user chooses by looking at the actual rendering.\n" +
  "- A free-text \"Extra notes\" field is appended to the form automatically for every question; do NOT add your own catch-all notes field. You may still add focused text/textarea fields for specific inputs.\n" +
  "- Omit `allowOther` only when the choice set is truly closed; it defaults to false when omitted.";

export interface AskQuestionToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>;
  readonly isError: boolean;
}

// A generalized multi-tool MCP backend. Tools are registered by name with their
// description, JSON-Schema input shape, and handler; the backend serves them all
// through its low-level ListTools/CallTool handlers. ask_question and post_update
// both register through this interface so they share one port and one process.
export interface RunMcpBackend {
  registerTool(
    name: string,
    description: string,
    inputSchema: unknown,
    handler: (args: unknown) => Promise<AskQuestionToolResult>,
  ): void;
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface RunMcpBackendFactory {
  create(port: number): Promise<RunMcpBackend>;
}

// Backward-compatible aliases for callers that still reference the original
// single-tool names.
export type RunInputMcpBackend = RunMcpBackend;
export type RunInputMcpBackendFactory = RunMcpBackendFactory;

export interface RunInputMcpServerOptions {
  readonly runId: string;
  readonly consumerId: string;
  readonly portAllocator: PortAllocator;
  readonly backendFactory: RunMcpBackendFactory;
  /**
   * The directory the OpenCode server runs in (the run's checkout or
   * worktree). Relative image paths in ask_question calls resolve against
   * it, so the agent can pass the path it saved a screenshot to.
   */
  readonly workingDirectory: string;
}

export interface StartedRunInputMcpServer {
  readonly endpoint: string;
  close(): Promise<void>;
}

export const ASK_QUESTION_SCHEMA = {
  type: "object",
  properties: {
    prompt: { type: "string", description: "The question to ask the user." },
    context: {
      type: "string",
      description:
        "Optional Markdown shown to the user BEFORE the prompt and fields. Use it to present your initial analysis/findings so the user can answer in context.",
    },
    images: {
      type: "array",
      description:
        "Optional images (e.g. screenshots) shown to the user between the context and the question. Save the image files first, then pass their paths here; relative paths resolve against your working directory.",
      items: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the image file (PNG, JPEG, GIF, or WebP)." },
          label: { type: "string", description: "Short caption shown under the image, e.g. \"Option A — two-pane layout\"." },
        },
        required: ["path"],
      },
    },
    fields: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        properties: {
          key: { type: "string" },
          label: { type: "string" },
          inputType: { type: "string", enum: ["checkbox", "select", "text", "textarea"] },
          options: { type: "array", items: { type: "string" } },
          allowOther: { type: "boolean" },
          defaultValue: {},
        },
        required: ["key", "label", "inputType", "defaultValue"],
      },
    },
  },
  required: ["prompt", "fields"],
};

export class RunInputMcpServer {
  public constructor(
    private readonly requestRunInput: RequestRunInput,
    private readonly runId: string,
    private readonly consumerId: string,
    private readonly portAllocator: PortAllocator,
    private readonly backendFactory: RunMcpBackendFactory,
    private readonly workingDirectory: string = process.cwd(),
  ) {}

  public static boundTo(
    requestRunInput: RequestRunInput,
    options: RunInputMcpServerOptions,
  ): RunInputMcpServer {
    return new RunInputMcpServer(
      requestRunInput,
      options.runId,
      options.consumerId,
      options.portAllocator,
      options.backendFactory,
      options.workingDirectory,
    );
  }

  public async handleToolCall(args: unknown): Promise<AskQuestionToolResult> {
    let parsed: ParsedToolArgs;
    try {
      parsed = parseToolArgs(args);
    } catch (cause) {
      return errorResult(describe(cause));
    }
    let images: readonly FormImage[];
    try {
      images = await readFormImages(parsed.imageSpecs, this.workingDirectory);
    } catch (cause) {
      return errorResult(describe(cause));
    }
    const definition: FormDefinition = {
      prompt: parsed.prompt,
      fields: parsed.fields,
      ...(parsed.context !== undefined ? { context: parsed.context } : {}),
      ...(images.length > 0 ? { images } : {}),
    };
    try {
      const answers = await this.requestRunInput.request(this.runId, definition);
      return okResult(answers);
    } catch (cause) {
      if (cause instanceof InputRoundsExceededError) {
        return errorResult(
          `No further questions are allowed for this run (limit reached). Proceed without asking.`,
        );
      }
      return errorResult(describe(cause));
    }
  }

  // Registers ask_question on a shared backend (one port hosts both ask_question
  // and post_update). Used by the runner so a single MCP server exposes every
  // per-run tool.
  public registerTools(backend: RunMcpBackend): void {
    backend.registerTool(TOOL_NAME, ASK_QUESTION_DESCRIPTION, ASK_QUESTION_SCHEMA, (args) =>
      this.handleToolCall(args),
    );
  }

  public async start(): Promise<StartedRunInputMcpServer> {
    const port = await this.portAllocator();
    const backend = await this.backendFactory.create(port);
    this.registerTools(backend);
    await backend.start();
    return {
      endpoint: `http://${HOST}:${port}/mcp`,
      close: () => backend.close(),
    };
  }
}

function okResult(answers: AnswerMap): AskQuestionToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(answers) }],
    isError: false,
  };
}

function errorResult(message: string): AskQuestionToolResult {
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}

function describe(cause: unknown): string {
  if (cause instanceof Error) {
    return cause.message;
  }
  return String(cause);
}

function parseToolArgs(args: unknown): ParsedToolArgs {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    throw new InvalidFormAnswersError("ask_question arguments must be a JSON object");
  }
  const obj = args as { prompt?: unknown; fields?: unknown; context?: unknown; images?: unknown };
  if (typeof obj.prompt !== "string" || obj.prompt.length === 0) {
    throw new InvalidFormAnswersError("ask_question requires a non-empty 'prompt' string");
  }
  if (obj.context !== undefined && typeof obj.context !== "string") {
    throw new InvalidFormAnswersError("ask_question 'context' must be a string when provided");
  }
  if (!Array.isArray(obj.fields) || obj.fields.length === 0) {
    throw new InvalidFormAnswersError("ask_question requires a non-empty 'fields' array");
  }
  const fields: FieldDefinition[] = obj.fields.map((raw, index) => parseField(raw, index));
  const imageSpecs = parseImageSpecs(obj.images);
  return {
    prompt: obj.prompt,
    fields,
    ...(typeof obj.context === "string" && obj.context.length > 0 ? { context: obj.context } : {}),
    imageSpecs,
  };
}

// The parsed shape of an ask_question call: everything the form needs, with
// images still in their agent-facing path-spec form (inlined to data URLs by
// the server before the definition reaches the domain).
interface ParsedToolArgs {
  readonly prompt: string;
  readonly fields: readonly FieldDefinition[];
  readonly context?: string;
  readonly imageSpecs: readonly FormImageSpec[];
}

function parseImageSpecs(raw: unknown): FormImageSpec[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new InvalidFormAnswersError("ask_question 'images' must be an array when provided");
  }
  return raw.map((entry, index) => {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InvalidFormAnswersError(`Image at index ${index} must be a JSON object`);
    }
    const spec = entry as { path?: unknown; label?: unknown };
    if (typeof spec.path !== "string" || spec.path.length === 0) {
      throw new InvalidFormAnswersError(`Image at index ${index} requires a non-empty 'path' string`);
    }
    if (spec.label !== undefined && typeof spec.label !== "string") {
      throw new InvalidFormAnswersError(`Image at index ${index} 'label' must be a string when provided`);
    }
    return { path: spec.path, label: spec.label ?? "" };
  });
}

function parseField(raw: unknown, index: number): FieldDefinition {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new InvalidFormAnswersError(`Field at index ${index} must be a JSON object`);
  }
  const obj = raw as {
    key?: unknown;
    label?: unknown;
    inputType?: unknown;
    options?: unknown;
    allowOther?: unknown;
    defaultValue?: unknown;
  };
  if (typeof obj.key !== "string" || obj.key.length === 0) {
    throw new InvalidFormAnswersError(`Field at index ${index} requires a non-empty 'key' string`);
  }
  if (typeof obj.label !== "string") {
    throw new InvalidFormAnswersError(`Field ${obj.key} requires a 'label' string`);
  }
  if (
    obj.inputType !== "checkbox" &&
    obj.inputType !== "select" &&
    obj.inputType !== "text" &&
    obj.inputType !== "textarea"
  ) {
    throw new InvalidFormAnswersError(
      `Field ${obj.key} inputType must be one of checkbox, select, text, textarea`,
    );
  }
  if (obj.inputType === "text" || obj.inputType === "textarea") {
    if (typeof obj.defaultValue !== "string") {
      throw new InvalidFormAnswersError(`Field ${obj.key} defaultValue must be a string`);
    }
    return {
      key: obj.key,
      label: obj.label,
      inputType: obj.inputType,
      defaultValue: obj.defaultValue,
    };
  }
  if (!Array.isArray(obj.options) || obj.options.some((v) => typeof v !== "string") || obj.options.length === 0) {
    throw new InvalidFormAnswersError(`Field ${obj.key} options must be a non-empty string array`);
  }
  // The tool's JSON schema lists allowOther as OPTIONAL, so the model may omit
  // it. Treat an omitted allowOther as false rather than rejecting the call —
  // rejecting forced the agent to retry the whole question, wasting a round and
  // (before the MCP-timeout fix) racing the input-wait clock. A non-boolean
  // value is still rejected as malformed.
  if (obj.allowOther !== undefined && typeof obj.allowOther !== "boolean") {
    throw new InvalidFormAnswersError(`Field ${obj.key} allowOther must be a boolean`);
  }
  const allowOther = obj.allowOther ?? false;
  if (obj.inputType === "checkbox") {
    if (!Array.isArray(obj.defaultValue) || obj.defaultValue.some((v) => typeof v !== "string")) {
      throw new InvalidFormAnswersError(`Field ${obj.key} defaultValue must be a string array`);
    }
    return {
      key: obj.key,
      label: obj.label,
      inputType: "checkbox",
      options: [...obj.options],
      allowOther,
      defaultValue: [...obj.defaultValue],
    };
  }
  if (typeof obj.defaultValue !== "string") {
    throw new InvalidFormAnswersError(`Field ${obj.key} defaultValue must be a string`);
  }
  return {
    key: obj.key,
    label: obj.label,
    inputType: "select",
    options: [...obj.options],
    allowOther,
    defaultValue: obj.defaultValue,
  };
}

export { TOOL_NAME };
