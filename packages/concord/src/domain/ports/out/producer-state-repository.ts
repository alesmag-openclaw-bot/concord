export interface ProducerStateRepository {
  get(producerId: string): Promise<boolean>;
  setEnabled(producerId: string, enabled: boolean): Promise<void>;
  /** Resolves to false for a producer that was never flagged. */
  getOffPeakOnly(producerId: string): Promise<boolean>;
  setOffPeakOnly(producerId: string, flag: boolean): Promise<void>;
}
