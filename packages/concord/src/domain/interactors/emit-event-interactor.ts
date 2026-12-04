import type { EmitEvent, EmitEventResult } from "../ports/in/emit-event";
import type { EventSink } from "../ports/in/event-sink";
import type { IdGenerator } from "../ports/out/id-generator";
import type { Clock } from "../ports/out/clock";
import type { EventDescriptor } from "../event-descriptor";
import { Event } from "../entities/event";

export class EmitEventInteractor implements EmitEvent {
  public constructor(
    private readonly sink: EventSink,
    private readonly idGenerator: IdGenerator,
    private readonly clock: Clock,
  ) {}

  public async emit(type: string, payload: unknown, producerId: string): Promise<EventDescriptor> {
    const id = this.idGenerator.generate();
    const datetime = this.clock.now();
    const event = new Event<unknown>(id, producerId, id, datetime, type, payload);
    // This emitter serves a request (POST /api/events, and the CLI's `event
    // emit` through it). emitDetached stores the event and prepares the
    // matching runs before resolving, but lets their handlers execute on the
    // dispatcher's detached track: awaiting sink.emit() here would hold the
    // response until every matching run ends — tens of minutes for an agent
    // run — so the caller (a browser, a tunnel such as Cloudflare with its
    // 100 s origin timeout, a CLI) gives up on a request that in fact
    // succeeded, and resubmits it. The run's outcome is reported on the run,
    // never on this response.
    await this.sink.emitDetached(event);
    return {
      id,
      producerId,
      producerEventId: id,
      datetime,
      type,
      payload,
    };
  }
}
