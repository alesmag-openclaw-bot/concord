import type { LocalDeps } from "../main/local-compose";
import { closeLocalDeps } from "../main/local-compose";

export interface ProducerOffPeakInput {
  readonly deps: LocalDeps;
  readonly producerId: string;
  readonly offPeakOnly: boolean;
}

export interface ProducerOffPeakResult {
  readonly producerId: string;
  readonly offPeakOnly: boolean;
}

export async function producerOffPeakCommand(input: ProducerOffPeakInput): Promise<ProducerOffPeakResult> {
  await input.deps.bundle.producerStateRepository.setOffPeakOnly(input.producerId, input.offPeakOnly);
  const offPeakOnly = await input.deps.bundle.producerStateRepository.getOffPeakOnly(input.producerId);
  await closeLocalDeps(input.deps);
  return { producerId: input.producerId, offPeakOnly };
}
