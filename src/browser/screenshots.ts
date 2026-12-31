/**
 * 截图落盘与附件 —— 移植自源插件 `src/browser/screenshots.js`。
 *
 * 截图保存到 `~/.as-one/browser-screenshots/`（as-one 数据目录，不写插件包内
 * `.state/`），并在宿主提供 `attachments` 服务时顺带附图片；附件失败不致命。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export interface ScreenshotRecord {
  step: string | number;
  phase: string;
  path: string;
  name: string;
  mediaType: "image/png";
  width: number;
  height: number;
  bytes: number;
  attached: boolean;
  attachment?: Record<string, unknown>;
}

export function screenshotDirOf(dataDir?: string): string {
  return join(dataDir || join(homedir(), ".as-one"), "browser-screenshots");
}

function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export function createScreenshotSink({
  logger,
  dataDir,
  saveImage,
}: {
  logger?: { warn?: (msg: string) => void };
  dataDir?: string;
  saveImage?: (input: { data: Buffer; mediaType: string; name: string }) => Promise<Record<string, unknown>>;
} = {}): (input: { png?: string; width?: number; height?: number; step?: string | number; phase?: string; prefix?: string }) => Promise<ScreenshotRecord> {
  const dir = screenshotDirOf(dataDir);
  return async function saveScreenshot({ png, width, height, step = 0, phase = "final", prefix = "task" } = {}) {
    const data = Buffer.from(String(png || ""), "base64");
    if (!data.length) throw new Error("empty screenshot payload");
    await mkdir(dir, { recursive: true });
    const name = `${prefix}-${stamp()}-${phase}-${step}.png`;
    const path = join(dir, name);
    await writeFile(path, data);
    const record: ScreenshotRecord = {
      step,
      phase,
      path,
      name,
      mediaType: "image/png",
      width: Number(width) || 0,
      height: Number(height) || 0,
      bytes: data.length,
      attached: false,
    };
    if (saveImage) {
      try {
        const ref = await saveImage({ data, mediaType: "image/png", name });
        record.attached = true;
        record.attachment = ref;
      } catch (error) {
        logger?.warn?.(`[browser-task] attach screenshot failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return record;
  };
}
