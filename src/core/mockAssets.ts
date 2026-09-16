import fs from "fs";
import path from "path";
import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);
const FFMPEG = process.env.FFMPEG_PATH ?? "ffmpeg";
const ROOT = path.resolve(__dirname, "../../");

function dir(rel: string): string {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) fs.mkdirSync(abs, { recursive: true });
  return abs;
}

async function silentMp3(outPath: string, duration: number): Promise<void> {
  if (fs.existsSync(outPath)) return;
  await execAsync(
    `"${FFMPEG}" -y -f lavfi -i anullsrc=r=44100:cl=stereo -t ${duration} -q:a 9 -acodec libmp3lame "${outPath}"`
  );
}

async function dummyImage(outPath: string): Promise<void> {
  if (fs.existsSync(outPath)) return;
  await execAsync(
    `"${FFMPEG}" -y -f lavfi -i color=c=black:size=1080x1920:rate=1 -frames:v 1 "${outPath}"`
  );
}

export async function scaffoldLocalAssets(): Promise<void> {
  const bgmDir   = dir("assets/audio/bgm");
  const sfxDir   = dir("assets/audio/sfx");
  const brollDir = dir("assets/images/broll");

  await Promise.all([
    silentMp3(path.join(bgmDir, "tech_lofi.mp3"),      10),
    silentMp3(path.join(bgmDir, "shorts_punchy.mp3"),  10),
    silentMp3(path.join(bgmDir, "doc_cinematic.mp3"),  10),
    silentMp3(path.join(sfxDir, "whoosh.mp3"),          1),
    dummyImage(path.join(brollDir, "placeholder.jpg")),
  ]);
}
