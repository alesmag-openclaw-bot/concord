import type { Handler } from "../../../../domain/ports/out/handler";
import type { Run } from "../../../../domain/entities/run";
import type { Event } from "../../../../domain/entities/event";
import type { Result } from "../../../../domain/result";
import { success, failure } from "../../../../domain/result";
import { EventHandlerError, UnexpectedStateError } from "../../../../domain/exceptions/errors";
import type { Logger } from "../../../../domain/ports/out/logger";
import type { ConsumerConfigResolver } from "../../../../domain/ports/out/consumer-config-resolver";
import type { ConsumerSecretResolver } from "../../../../domain/ports/out/consumer-secret-resolver";
import { RUN_INPUT_REQUESTED, type RunInputRequestedPayload } from "../../../../domain/events/run-input-event";
import { RUN_QUOTA_WAIT, type RunQuotaWaitPayload } from "../../../../domain/events/run-quota-wait-event";
import type { TelegramClient } from "./telegram-client";

const SOURCE = "telegram-notifier-handler";
const HTML_PARSE_MODE = "HTML";
// Each kind of announcement has its own switch in the consumer's config.
const NOTIFY_INPUT_FLAG_KEY = "notifyRunInputRequested";
const NOTIFY_QUOTA_FLAG_KEY = "notifyRunQuotaWait";
const CHAT_ID_KEY = "chatId";
const UI_BASE_URL_KEY = "uiBaseUrl";
const BOT_TOKEN_KEY = "botToken";

/**
 * Posts one Telegram message per event the rule lets through: a run asking
 * for input, and a run parking for its model provider's exhausted quota
 * (with until when it waits). The chat, the link base and the token are the
 * `telegram-notifier` consumer's own configuration and secrets.
 */
export class TelegramNotifierHandler implements Handler<unknown> {
  public constructor(
    private readonly configResolver: ConsumerConfigResolver,
    private readonly secretResolver: ConsumerSecretResolver,
    private readonly logger: Logger,
    private readonly telegramClient: TelegramClient,
  ) {}

  public async handle(run: Run<unknown>, _signal: AbortSignal): Promise<Result<void, EventHandlerError>> {
    const notifyFlag = notifyFlagFor(run.event.type);
    if (notifyFlag === null) {
      return failure(new EventHandlerError(`TelegramNotifierHandler does not announce events of type ${run.event.type}`));
    }
    const config = await this.configResolver.resolve(run.consumerId);

    if (config[notifyFlag] === "false") {
      return success(undefined);
    }

    const chatId = config[CHAT_ID_KEY] ?? "";
    const uiBaseUrl = config[UI_BASE_URL_KEY] ?? "";
    if (chatId.length === 0 || uiBaseUrl.length === 0) {
      this.logger.warn(SOURCE, "missing configuration, skipping notification", {
        consumerId: run.consumerId,
        chatIdEmpty: chatId.length === 0,
        uiBaseUrlEmpty: uiBaseUrl.length === 0,
      });
      return success(undefined);
    }

    const secrets = await this.secretResolver.resolveSecrets(run.consumerId);
    const botToken = secrets[BOT_TOKEN_KEY] ?? "";
    if (botToken.length === 0) {
      this.logger.warn(SOURCE, "missing bot token, skipping notification", {
        consumerId: run.consumerId,
      });
      return success(undefined);
    }

    const text = announcementText(run.event, uiBaseUrl);

    try {
      await this.telegramClient.sendMessage({
        botToken,
        chatId,
        text,
        parseMode: HTML_PARSE_MODE,
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      return failure(new EventHandlerError(message));
    }
    return success(undefined);
  }
}

// The config key that switches announcements of an event type off, or null
// for an event type this notifier does not announce.
function notifyFlagFor(eventType: string): string | null {
  if (eventType === RUN_INPUT_REQUESTED) {
    return NOTIFY_INPUT_FLAG_KEY;
  }
  if (eventType === RUN_QUOTA_WAIT) {
    return NOTIFY_QUOTA_FLAG_KEY;
  }
  return null;
}

// The message that announces the event in the chat.
function announcementText(event: Event<unknown>, uiBaseUrl: string): string {
  if (event.type === RUN_INPUT_REQUESTED) {
    const payload = event.payload as RunInputRequestedPayload;
    return `<b>${escapeHtml(payload.consumerId)}</b> needs input: <a href="${uiBaseUrl}/runs/${payload.runId}">open run</a>`;
  }
  if (event.type === RUN_QUOTA_WAIT) {
    const payload = event.payload as RunQuotaWaitPayload;
    const until = payload.resetAt === null
      ? "and retrying until it returns"
      : `until ${formatUtc(payload.resetAt)}`;
    return (
      `<b>${escapeHtml(payload.consumerId)}</b> is waiting for provider quota ${until}: ` +
      `<i>${escapeHtml(payload.message)}</i> <a href="${uiBaseUrl}/runs/${payload.runId}">open run</a>`
    );
  }
  throw new UnexpectedStateError(`TelegramNotifierHandler cannot announce an event of type ${event.type}`);
}

// The message is sent as HTML, and the provider's words are not this
// engine's to vouch for.
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function formatUtc(iso: string): string {
  const instant = new Date(iso);
  if (Number.isNaN(instant.getTime())) {
    return iso;
  }
  const pad = (value: number): string => String(value).padStart(2, "0");
  const date = `${instant.getUTCFullYear()}-${pad(instant.getUTCMonth() + 1)}-${pad(instant.getUTCDate())}`;
  return `${date} ${pad(instant.getUTCHours())}:${pad(instant.getUTCMinutes())} UTC`;
}
