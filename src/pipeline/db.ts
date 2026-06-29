import fs from "fs";
import path from "path";
import type { VideoJob } from "./queue";

const DB_PATH = path.resolve(__dirname, "../../src/test/db.json");

export class LocalDB {
  private filePath: string;

  constructor(filePath: string = DB_PATH) {
    this.filePath = filePath;
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.filePath)) fs.writeFileSync(this.filePath, "[]", "utf8");
  }

  read(): VideoJob[] {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, "utf8")) as VideoJob[];
    } catch {
      return [];
    }
  }

  write(jobs: VideoJob[]): void {
    fs.writeFileSync(this.filePath, JSON.stringify(jobs, null, 2), "utf8");
  }
}
