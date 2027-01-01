/**
 * System One (JEV) 决策模型客户端 —— 移植自源插件 `src/decision/client.mjs`。
 *
 *   POST {endpoint} { model, state, questions, assets? }
 *   -> { model, answers: { id: { type, choice?, noul?, score?, confidence?, ... } }, usage, latency_ms }
 *
 * 协议要点（SenseNova Decision 官方）：
 * - 图片走 `assets`（1-4 张 png/jpg/jpeg，data_base64 不带 data URL 前缀），
 *   `state` 里用 `<asset:id>` 引用，并带 `SenseNova-Danger-Zone-Images: true` 头；
 * - 不生成文字，所有动作都是固定 questions 的类型化选择；
 * - API Key 来自 as-one provider vault（由 `getKeys` 注入），**绝不记日志**。
 */

import type { DecisionSource } from "./credentials.js";

export class DecisionError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly body?: string;

  constructor(code: string, message: string, details: { status?: number; body?: string } = {}) {
    super(message);
    this.name = "DecisionError";
    this.code = code;
    this.status = details.status;
    this.body = details.body;
  }
}

export interface DecisionAsset {
  id: string;
  format: "png" | "jpeg" | "jpg" | "webp";
  data: string;
}

export interface DecisionImageInput {
  id?: string;
  format?: string;
  dataBase64?: string;
  data?: string;
  url?: string;
}

export interface DecisionAskArgs {
  state: string;
  questions: Record<string, unknown>;
  images?: Array<string | DecisionImageInput>;
  signal?: AbortSignal;
}

export interface DecisionAskResult {
  answers: Record<string, Record<string, unknown>>;
  usage: { input_tokens: number; output_tokens: number };
  model?: string;
}

export interface DecisionClientDeps {
  getEndpoint: () => string;
  getModel: () => string;
  getTimeoutMs: () => number;
  /** 从 as-one provider vault 读取的 key 列表（调用时现读）。 */
  getKeys: () => Promise<string[]>;
  /**
   * 决策来源（2027-01-01：按调用策略排序的模型列表，`resolveDecisionSources` 的结果）。
   * 返回空数组 / 未提供 → 走旧的单 provider 回调（getEndpoint/getModel/getKeys）。
   * 多来源全部失败时，还会把单 provider 回调追加为最后一个兜底来源
   * （端点+模型与已有来源重复则不重复尝试）。
   */
  getSources?: () => Promise<DecisionSource[]>;
  /** 某来源的全部 key 都失败 → 调用方记冷却（只有多来源模式回调）。 */
  onSourceFailure?: (source: DecisionSource, error: DecisionError) => void;
  /** 某来源成功 → 调用方清冷却/记成功（只有多来源模式回调）。 */
  onSourceSuccess?: (source: DecisionSource) => void;
  logger?: { debug?: (msg: string) => void };
}

const IMAGE_FORMATS = new Set(["png", "jpg", "jpeg"]);
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_IMAGES = 4;

function formatFromMime(mime: string): string {
  const m = String(mime || "").toLowerCase();
  if (m.includes("png")) return "png";
  if (m.includes("jpeg") || m.includes("jpg")) return "jpeg";
  if (m.includes("webp")) return "webp";
  return "";
}

function normalizeFormat(value: unknown): string {
  const f = String(value || "").toLowerCase().replace(/^image\//, "");
  if (f === "jpeg") return "jpeg";
  if (f === "jpg") return "jpg";
  return f || "png";
}

function splitDataUrl(value: string): { mime: string; data: string } | null {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/is.exec(String(value));
  if (!match) return null;
  return { mime: match[1] || "", data: match[2].replace(/\s+/g, "") };
}

async function fetchImage(url: string, signal?: AbortSignal): Promise<{ format: DecisionAsset["format"]; data: string }> {
  let response: Response;
  try {
    response = await fetch(url, { signal });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    throw new DecisionError("BAD_IMAGE", `下载图片失败：${error instanceof Error && error.name === "TimeoutError" ? "超时" : msg}`);
  }
  if (!response.ok) throw new DecisionError("BAD_IMAGE", `下载图片失败：HTTP ${response.status}`);
  const format = formatFromMime(response.headers.get("content-type") || "") || "png";
  const bytes = Buffer.from(await response.arrayBuffer());
  return { format: (format === "jpeg" || format === "jpg" || format === "png" ? format : "png") as DecisionAsset["format"], data: bytes.toString("base64") };
}

/** 把调用方图片（dataBase64 / data URL / http URL / 裸 base64）转成 Decision asset。 */
export async function imageToAsset(item: unknown, index: number, signal?: AbortSignal): Promise<DecisionAsset> {
  const record = item && typeof item === "object" ? (item as DecisionImageInput) : null;
  const id = String(record?.id || `img_${index}`);
  if (typeof item === "string") {
    const dataUrl = splitDataUrl(item);
    if (dataUrl) return { id, format: normalizeFormat(formatFromMime(dataUrl.mime)) as DecisionAsset["format"], data: dataUrl.data };
    if (/^https?:\/\//i.test(item)) {
      const img = await fetchImage(item, signal);
      return { id, format: img.format, data: img.data };
    }
    return { id, format: "png", data: item.replace(/\s+/g, "") };
  }
  if (record) {
    const raw = record.dataBase64 ?? record.data;
    const dataUrl = typeof raw === "string" ? splitDataUrl(raw) : null;
    if (dataUrl) {
      return { id, format: normalizeFormat(record.format || formatFromMime(dataUrl.mime)) as DecisionAsset["format"], data: dataUrl.data };
    }
    if (typeof raw === "string" && raw) {
      return { id, format: normalizeFormat(record.format) as DecisionAsset["format"], data: raw.replace(/\s+/g, "") };
    }
    if (record.url) {
      const img = await fetchImage(record.url, signal);
      return {
        id,
        format: normalizeFormat(record.format || img.format) as DecisionAsset["format"],
        data: img.data,
      };
    }
  }
  throw new DecisionError("BAD_IMAGE", `无法识别的图片输入 #${index}`);
}

export function createDecisionClient(deps: DecisionClientDeps): { ask: (args: DecisionAskArgs) => Promise<DecisionAskResult> } {
  async function ask({ state, questions, images, signal }: DecisionAskArgs): Promise<DecisionAskResult> {
    if (!state || !questions || typeof questions !== "object" || Array.isArray(questions) || Object.keys(questions).length === 0) {
      throw new DecisionError("INVALID_REQUEST", "state and a non-empty questions object are required");
    }
    // ── 决策来源：按调用策略排列的模型来源（多来源 failover）优先；无来源时走旧单 provider 回调 ──
    let targets: DecisionSource[] = [];
    let multiSource = false;
    if (deps.getSources) {
      const planned = await deps.getSources();
      if (Array.isArray(planned) && planned.length > 0) {
        targets = planned;
        multiSource = true;
      }
    }
    if (targets.length > 0) {
      // 多来源全部失败时的最后兜底：单 provider 路径（与已有来源端点+模型相同则不重复尝试）。
      try {
        const endpoint = deps.getEndpoint();
        const model = deps.getModel();
        if (endpoint && model) {
          const keys = await deps.getKeys();
          if (keys.length > 0 && !targets.some((t) => t.endpoint === endpoint && t.model === model)) {
            targets = [...targets, { providerId: "", endpoint, model, keys }];
          }
        }
      } catch {
        /* 兜底来源不可用不影响多来源路径 */
      }
    }
    if (targets.length === 0) {
      const endpoint = deps.getEndpoint();
      const model = deps.getModel();
      if (!endpoint) throw new DecisionError("NO_ENDPOINT", "决策模型 endpoint 未配置（browser.decision.provider / browser.decision.endpoint / preset）");
      if (!model) throw new DecisionError("NO_MODEL", "决策模型 model 未配置（browser.decision.model）");
      const keys = await deps.getKeys();
      if (keys.length === 0) throw new DecisionError("NO_API_KEY", "没有可用的决策模型 API Key（请在 as-one 兼容供应商页配置 System One provider 凭据）");
      targets = [{ providerId: "", endpoint, model, keys }];
    }

    // 请求体里与来源无关的部分先算一次（图片 → assets）。
    const baseBody: Record<string, unknown> = { state, questions };
    const headers: Record<string, string> = { authorization: "", "content-type": "application/json" };
    let body = baseBody;
    if (Array.isArray(images) && images.length > 0) {
      if (images.length > MAX_IMAGES) throw new DecisionError("BAD_IMAGE", `SenseNova Decision 最多接受 ${MAX_IMAGES} 张图片`);
      const assets: Record<string, { type: string; format: string; data_base64: string }> = {};
      let totalBytes = 0;
      for (let index = 0; index < images.length; index += 1) {
        const asset = await imageToAsset(images[index], index, signal);
        if (!IMAGE_FORMATS.has(asset.format)) {
          throw new DecisionError("BAD_IMAGE", `不支持的图片格式 ${asset.format || "(空)"}，仅支持 png/jpg/jpeg`);
        }
        if (!asset.data) throw new DecisionError("BAD_IMAGE", `图片 #${index} 内容为空`);
        if (assets[asset.id]) throw new DecisionError("BAD_IMAGE", `图片标识重复：${asset.id}`);
        const bytes = Math.floor((asset.data.length * 3) / 4);
        if (bytes > MAX_IMAGE_BYTES) throw new DecisionError("BAD_IMAGE", `图片 #${index} 超过 16 MiB`);
        totalBytes += bytes;
        assets[asset.id] = { type: "image", format: asset.format, data_base64: asset.data };
      }
      if (totalBytes > MAX_REQUEST_BYTES) throw new DecisionError("BAD_IMAGE", "图片总大小超过 32 MiB");
      baseBody.assets = assets;
      headers["SenseNova-Danger-Zone-Images"] = "true";
      // state 必须用 `<asset:id>` 引用每一张图片。
      if (typeof baseBody.state === "string") {
        const stateText = baseBody.state;
        const missing = Object.keys(assets).filter((id) => !stateText.includes(`<asset:${id}>`));
        if (missing.length) baseBody.state = `${stateText}\n图片引用：${missing.map((id) => `<asset:${id}>`).join("、")}`;
      }
      body = baseBody;
    }

    const timeoutMs = deps.getTimeoutMs() || 20000;
    let lastError: DecisionError | null = null;
    for (const target of targets) {
      let sourceError: DecisionError | null = null;
      for (const key of target.keys) {
        if (signal?.aborted) break;
        const timeout = AbortSignal.timeout(timeoutMs);
        const combined = signal && typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout;
        let response: Response;
        try {
          response = await fetch(target.endpoint, {
            method: "POST",
            headers: { ...headers, authorization: `Bearer ${key}` },
            body: JSON.stringify({ model: target.model, ...body }),
            signal: combined,
          });
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          sourceError = new DecisionError("NETWORK", `决策请求失败：${error instanceof Error && error.name === "TimeoutError" ? "超时" : msg}`);
          lastError = sourceError;
          if (signal?.aborted) break;
          continue;
        }
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          sourceError = new DecisionError("HTTP", `决策接口返回 HTTP ${response.status}`, { status: response.status, body: text.slice(0, 300) });
          lastError = sourceError;
          if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500) continue;
          break; // 非重试状态：本来源不再换 key（多来源模式下仍会 failover 到下一模型）
        }
        let json: Record<string, unknown>;
        try {
          json = await response.json() as Record<string, unknown>;
        } catch {
          sourceError = new DecisionError("BAD_RESPONSE", "决策接口返回的不是有效 JSON");
          lastError = sourceError;
          break;
        }
        if (!json || typeof json.answers !== "object" || json.answers === null || Array.isArray(json.answers)) {
          sourceError = new DecisionError("BAD_RESPONSE", "决策接口响应缺少 answers");
          lastError = sourceError;
          break;
        }
        const usage = (json.usage && typeof json.usage === "object" ? json.usage : {}) as Record<string, unknown>;
        deps.logger?.debug?.(`[browser-task] decision ok via ${target.providerId || "(single)"}/${target.model}, input_tokens=${usage.input_tokens ?? "?"}, latency=${json.latency_ms ?? "?"}`);
        if (multiSource) {
          try {
            deps.onSourceSuccess?.(target);
          } catch {
            /* 健康记账失败不影响结果 */
          }
        }
        return {
          answers: json.answers as Record<string, Record<string, unknown>>,
          usage: { input_tokens: Number(usage.input_tokens) || 0, output_tokens: Number(usage.output_tokens) || 0 },
          model: typeof json.model === "string" ? json.model : undefined,
        };
      }
      // 本来源（模型）失败：多来源模式记冷却并尝试下一模型；单来源直接落到抛出。
      const err: DecisionError = sourceError ?? lastError ?? new DecisionError("FAILED", "决策请求失败");
      if (multiSource) {
        try {
          deps.onSourceFailure?.(target, err);
        } catch {
          /* 健康记账失败不影响 failover */
        }
      }
      lastError = err;
      if (signal?.aborted) throw err;
    }
    throw lastError ?? new DecisionError("FAILED", "决策请求失败");
  }
  return { ask };
}
