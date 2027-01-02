/** 图搜引擎目录（移植自源 src/image/config.mjs）。 */
export const ENGINE_IDS = ["saucenao", "iqdb", "tracemoe", "ascii2d", "yandex", "lens", "baidu"] as const;

export const ENGINES = [
  { id: "saucenao", label: "SauceNAO", needs: "bytes", defaultOn: true, scale: "similarity", note: "pixiv / twitter / danbooru index; best for 2D artwork." },
  { id: "iqdb", label: "iqdb", needs: "bytes", defaultOn: true, scale: "similarity", note: "anime image boards." },
  { id: "tracemoe", label: "trace.moe", needs: "bytes", defaultOn: true, scale: "similarity", note: "animation frames only." },
  { id: "ascii2d", label: "ascii2d", needs: "bytes", defaultOn: false, scale: "similarity", note: "Japanese image boards; needs first-page cookie." },
  { id: "yandex", label: "Yandex Images", needs: "url", defaultOn: false, scale: "none", note: "URL input only, frequently CAPTCHA-blocked." },
  { id: "lens", label: "Google Lens", needs: "url", defaultOn: false, scale: "none", note: "URL input only." },
  { id: "baidu", label: "百度识图", needs: "bytes", defaultOn: true, scale: "none", note: "graph.baidu.com；经 bsk 浏览器上传，无相似度分数。" },
] as const;

export const ENGINE_MAP = new Map<string, (typeof ENGINES)[number]>(ENGINES.map((engine) => [engine.id, engine]));
