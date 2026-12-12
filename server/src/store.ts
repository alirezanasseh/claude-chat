import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type MonthTally = { usd: number; since: string };
type Data = Record<string, MonthTally>; // key: "2026-12"

const KEEP_MONTHS = 13;

/**
 * The estimated spend per calendar month, kept in one small JSON file
 * (on Railway: on the service's volume, so it survives deploys).
 */
export class BalanceStore {
  private file: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private dir: string) {
    this.file = join(dir, "balance.json");
  }

  async get(month: string): Promise<MonthTally | null> {
    await this.queue;
    return (await this.load())[month] ?? null;
  }

  /** Adds usd to the month's tally and returns the new tally. Writes run one at a time. */
  add(month: string, usd: number): Promise<MonthTally> {
    const run = this.queue.then(async () => {
      const data = await this.load();
      const t = data[month] ?? { usd: 0, since: new Date().toISOString() };
      t.usd += usd;
      data[month] = t;
      for (const key of Object.keys(data).sort().slice(0, -KEEP_MONTHS)) delete data[key];
      await this.save(data);
      return t;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  private async load(): Promise<Data> {
    try {
      return JSON.parse(await readFile(this.file, "utf8")) as Data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw err;
    }
  }

  private async save(data: Data): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const tmp = this.file + ".tmp";
    await writeFile(tmp, JSON.stringify(data, null, 2));
    await rename(tmp, this.file);
  }
}
