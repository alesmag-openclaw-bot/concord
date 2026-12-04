import type { ProducerDescriptor } from "../../component";

export interface SetProducerOffPeak {
  set(producerId: string, flag: boolean): Promise<ProducerDescriptor>;
}
