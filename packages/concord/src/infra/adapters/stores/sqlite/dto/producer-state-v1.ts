export class ProducerStateV1 {
  public static readonly version = "v1";

  public constructor(
    public readonly id: string,
    public readonly enabled: boolean,
    public readonly offPeakOnly: boolean,
  ) {}

  public toRow(): { enabled: number; offPeakOnly: number } {
    return { enabled: this.enabled ? 1 : 0, offPeakOnly: this.offPeakOnly ? 1 : 0 };
  }

  public static fromRow(id: string, enabled: number, offPeakOnly: number): ProducerStateV1 {
    return new ProducerStateV1(id, enabled === 1, offPeakOnly === 1);
  }
}
