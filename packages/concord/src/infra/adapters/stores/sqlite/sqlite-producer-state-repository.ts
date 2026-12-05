import type { Statement } from "better-sqlite3";
import type { ProducerStateRepository } from "../../../../domain/ports/out/producer-state-repository";
import type { SqliteDatabase } from "./sqlite-database";
import { ProducerStateV1 } from "./dto/producer-state-v1";

interface ProducerStateRow {
  enabled: number;
  off_peak_only: number;
}

// What a producer with no row reads as: enabled, and never flagged.
const DEFAULT_ROW: ProducerStateRow = { enabled: 1, off_peak_only: 0 };

export class SqliteProducerStateRepository implements ProducerStateRepository {
  private readonly upsert: Statement;
  private readonly selectById: Statement;

  public constructor(database: SqliteDatabase) {
    this.upsert = database.prepare(
      "INSERT OR REPLACE INTO producer_states (version, id, enabled, off_peak_only) VALUES (?, ?, ?, ?)",
    );
    this.selectById = database.prepare(
      "SELECT enabled, off_peak_only FROM producer_states WHERE id = ?",
    );
  }

  public async get(producerId: string): Promise<boolean> {
    const row = await this.readRow(producerId);
    return ProducerStateV1.fromRow(producerId, row.enabled, row.off_peak_only).enabled;
  }

  public async setEnabled(producerId: string, enabled: boolean): Promise<void> {
    // The other flag is carried over, so toggling either never changes
    // the other — and a row written before the off-peak-only column
    // existed keeps its enabled value.
    const current = await this.readRow(producerId);
    const dto = ProducerStateV1.fromRow(producerId, enabled ? 1 : 0, current.off_peak_only);
    this.write(dto, producerId);
  }

  public async getOffPeakOnly(producerId: string): Promise<boolean> {
    const row = await this.readRow(producerId);
    return ProducerStateV1.fromRow(producerId, row.enabled, row.off_peak_only).offPeakOnly;
  }

  public async setOffPeakOnly(producerId: string, flag: boolean): Promise<void> {
    const current = await this.readRow(producerId);
    const dto = ProducerStateV1.fromRow(producerId, current.enabled, flag ? 1 : 0);
    this.write(dto, producerId);
  }

  private async readRow(producerId: string): Promise<ProducerStateRow> {
    const row = this.selectById.get(producerId) as ProducerStateRow | undefined;
    if (row === undefined) {
      return DEFAULT_ROW;
    }
    return row;
  }

  private write(dto: ProducerStateV1, producerId: string): void {
    const row = dto.toRow();
    this.upsert.run(ProducerStateV1.version, producerId, row.enabled, row.offPeakOnly);
  }
}
