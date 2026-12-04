import type { SetProducerOffPeak } from "../ports/in/set-producer-off-peak";
import type { ProducerRegistry } from "../ports/out/producer-registry";
import type { ProducerStateRepository } from "../ports/out/producer-state-repository";
import type { EventLifecycleObserver } from "../ports/out/event-lifecycle-observer";
import type { ProducerDescriptor } from "../component";
import { ProducerNotFoundError, ProducerNotDisableableError } from "../exceptions/errors";

export class SetProducerOffPeakInteractor implements SetProducerOffPeak {
  public constructor(
    private readonly registry: ProducerRegistry,
    private readonly stateRepository: ProducerStateRepository,
    private readonly observer: EventLifecycleObserver,
  ) {}

  public async set(producerId: string, flag: boolean): Promise<ProducerDescriptor> {
    const descriptor = this.registry.all().find((item) => item.producerId === producerId);
    if (descriptor === undefined) {
      throw new ProducerNotFoundError(producerId);
    }
    if (!descriptor.disableable) {
      throw new ProducerNotDisableableError(producerId);
    }
    await this.stateRepository.setOffPeakOnly(producerId, flag);
    this.observer.producerStateChanged(producerId);
    return {
      producerId,
      enabled: await this.stateRepository.get(producerId),
      disableable: descriptor.disableable,
      offPeakOnly: await this.stateRepository.getOffPeakOnly(producerId),
    };
  }
}
