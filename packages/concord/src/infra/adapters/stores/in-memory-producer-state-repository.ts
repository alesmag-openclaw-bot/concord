import type { ProducerStateRepository } from "../../../domain/ports/out/producer-state-repository";

export class InMemoryProducerStateRepository implements ProducerStateRepository {
  private readonly states: Map<string, boolean> = new Map();
  private readonly offPeakOnlyStates: Map<string, boolean> = new Map();

  public async get(producerId: string): Promise<boolean> {
    return this.states.get(producerId) ?? true;
  }

  public async setEnabled(producerId: string, enabled: boolean): Promise<void> {
    this.states.set(producerId, enabled);
  }

  public async getOffPeakOnly(producerId: string): Promise<boolean> {
    return this.offPeakOnlyStates.get(producerId) ?? false;
  }

  public async setOffPeakOnly(producerId: string, flag: boolean): Promise<void> {
    this.offPeakOnlyStates.set(producerId, flag);
  }
}
