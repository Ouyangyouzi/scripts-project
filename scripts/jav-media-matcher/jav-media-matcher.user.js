// ==UserScript==
// @name         JAV 媒体匹配助手
// @name:zh-CN   JAV 媒体匹配助手
// @namespace    https://greasyfork.org/zh-CN/users/1424712
// @version      1.0.35
// @description  【独立版】从 JAV老司机-魔改pro 中提取：Emby / Jellyfin / 飞牛 / WebDAV 匹配与播放、Ark 匹配与播放。全新 UI，不含其它冗余功能。
// @author       欧阳宇宇（魔改） / 功能提取重写版
// @license      MIT
// @match        https://javdb.com/*
// @match        https://*.javdb.com/*
// @match        https://www.javbus.com/*
// @match        https://*.javbus.com/*
// @match        https://www.javlibrary.com/*
// @match        https://*.javlibrary.com/*
// @match        https://supjav.com/*
// @match        https://jable.tv/*
// @match        https://123av.com/*
// @match        https://fc2cmadb.com/*
// @match        https://missav123.com/*
// @match        https://missav.com/*
// @match        https://missav.ws/*
// @match        https://missav.ai/*
// @match        https://missav.live/*
// @match        https://njavtv.com/*
// @match        https://javrate.com/*
// @match        https://www.javrate.com/*
// @match        https://ltxlib.dpdns.org/*
// @match        https://sehuatang.net/*
// @match        https://sehuatang.org/*
// @match        https://sehuatang.com/*
// @match        https://169bbs.com/*
// @match        https://hjd2048.com/2048/*
// @match        https://sukebei.nyaa.si/*
// @include      /^https?:\/\/(?:[^/]+\.)?javdb\d*\.com\/.*$/
// @include      /^https?:\/\/(?:[^/]+\.)?(?:javbus\.com|dmmsee\.casa|busfan\.casa|busdmm\.casa)\/.*$/
// @include      /^https?:\/\/(?:[^/]+\.)?(?:javlibrary|javlib|r86m|s87n|f101w|c99i|y94i|e100k)\.com\/.*$/
// @include      /^https?:\/\/(?:[^/]+\.)?(?:[^/]*169bbs[^/]*\.com|169bbs\.(?:net|org))\/.*$/
// @include      /^https?:\/\/(?:[^/]+\.)?sehuatang\.(?:net|org|com)\/.*$/
// @include      /^https?:\/\/(?:www\.)?(?:missav|njavtv)\.[^/]+\/.*$/
// @include      /^https?:\/\/(?:[^/]+\.)?javrate\.com\/.*$/
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_setClipboard
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @connect      *
// @run-at       document-idle
// ==/UserScript==

/*
 * 这个脚本只保留以下功能：
 *   1. NAS 匹配：Emby / Jellyfin / 飞牛 / WebDAV
 *      - 列表卡片「Emby 匹配 / Jellyfin 匹配 / 飞牛匹配 / WebDAV 匹配」徽标
 *      - 详情页「Emby 播放 / Jellyfin 播放 / 飞牛播放 / WebDAV 播放」
 *      - 多结果候选弹窗；WebDAV 可打开文件直链 / 复制链接
 *   2. Ark 匹配与播放（Arkpan-push 容器）
 *      - 列表「Ark 匹配」徽标；详情「Ark 播放」
 *      - 左键直接播放；右键候选列表：播放 / 所在目录 / 改名 / 删除
 *   3. 全新设置面板（右上角「JAV匹配设置」悬浮按钮，液态玻璃样式）
 *
 * 其它功能（磁力、115、字幕、预告片、演员库、页面美化等）全部不包含。
 */

(() => {
  "use strict";

  if (window.__JMM_LOADED__) return;
  try { if (window.top !== window.self) return; } catch (e) {}
  window.__JMM_LOADED__ = true;

  /* ============================================================
     0. 常量
     ============================================================ */
  const VERSION = "1.0.35";
  const CONFIG_KEY = "jmm_config_v1";
  const INDEX_KEY = "jmm_nas_index_v1";

  const PROVIDERS = [
    { id: "emby",     label: "Emby",     color: "#3f9e3a", strong: "#2f7a2a", bg: "#eaf7e7", border: "#a7d8a0", desc: "Emby 媒体服务器",           ph: "http://192.168.1.10:8096" },
    { id: "jellyfin", label: "Jellyfin", color: "#0b84b3", strong: "#0b6b8c", bg: "#e3f4fb", border: "#94d5ec", desc: "Jellyfin 媒体服务器",       ph: "http://192.168.1.10:8096" },
    { id: "fnos",     label: "飞牛",     color: "#3b6ef6", strong: "#2447a8", bg: "#e8edfe", border: "#a6b9f7", desc: "飞牛影视（Emby 兼容）",     ph: "http://192.168.1.10:5666" },
    { id: "webdav",   label: "WebDAV",   color: "#7c3aed", strong: "#5b21b6", bg: "#f3ecff", border: "#c9b3f7", desc: "WebDAV 文件目录",           ph: "http://192.168.1.10:5005" }
  ];
  const ARK_META = { id: "ark", label: "Ark", color: "#0284c7", strong: "#075985", bg: "#e0f2fe", border: "#7dd3fc", desc: "Arkpan-push 容器" };
  const PROVIDER_MAP = {};
  PROVIDERS.forEach(p => { PROVIDER_MAP[p.id] = p; });

  const VIDEO_RE = /\.(mp4|mkv|avi|mov|flv|wmv|webm|ts|m2ts|rmvb|m4v|mpg|mpeg|iso|strm)$/i;
  const KIND_LABEL = { normal: "有码/普通", ltx: "LTX", sub: "中字", crack: "无码/破解" };
  const KIND_COLOR = { normal: "#22c55e", ltx: "#8b5cf6", sub: "#3b82f6", crack: "#f97316" };

  let CONFIG = null;

  /* ============================================================
     1. 小工具
     ============================================================ */
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  function log(...a) { try { console.log("[媒体匹配]", ...a); } catch (e) {} }
  function warn(...a) { try { console.warn("[媒体匹配]", ...a); } catch (e) {} }

  function deepClone(v) { try { return JSON.parse(JSON.stringify(v)); } catch (e) { return v; } }

  function esc(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, ch => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
  }

  function getPath(obj, path) {
    return path.split(".").reduce((o, k) => (o == null ? o : o[k]), obj);
  }
  function setPath(obj, path, val) {
    const parts = path.split(".");
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {};
      cur = cur[parts[i]];
    }
    cur[parts[parts.length - 1]] = val;
  }

  function formatSize(n) {
    n = Number(n) || 0;
    if (n <= 0) return "";
    const u = ["B", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i += 1; }
    return (i === 0 ? String(n) : String(Math.round(n * 10) / 10)) + u[i];
  }

  function errMsg(e) {
    return String((e && (e.message || e.error || e)) || "未知错误");
  }

  function copyText(text) {
    const t = String(text || "");
    if (!t) return;
    try { if (typeof GM_setClipboard === "function") { GM_setClipboard(t, "text"); return; } } catch (e) {}
    try { navigator.clipboard.writeText(t); } catch (e) {}
  }

  function clickNewTabAnchor(url) {
    let a = null;
    try {
      a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.style.display = "none";
      (document.body || document.documentElement).appendChild(a);
      a.click();
      return true;
    } catch (e) {
      return false;
    } finally {
      try { if (a && a.parentNode) a.remove(); } catch (e) {}
    }
  }

  function openUrl(url) {
    if (!url) return;
    try {
      if (typeof GM === "object" && GM && typeof GM.openInTab === "function") {
        GM.openInTab(url, { active: true, insert: true, setParent: true });
        return;
      }
    } catch (e) {}
    try {
      if (typeof GM_openInTab === "function") {
        GM_openInTab(url, { active: true, insert: true, setParent: true });
        return;
      }
    } catch (e) {}
    try { window.open(url, "_blank", "noopener,noreferrer"); } catch (e) {}
    try { clickNewTabAnchor(url); } catch (e) {}
  }

  /* ============================================================
     2. 存储与配置
     ============================================================ */
  function gmGet(key, def) {
    try { if (typeof GM_getValue === "function") return GM_getValue(key, def); } catch (e) {}
    try {
      const v = localStorage.getItem("jmm:" + key);
      return v == null ? def : JSON.parse(v);
    } catch (e) { return def; }
  }
  function gmSet(key, val) {
    try { if (typeof GM_setValue === "function") { GM_setValue(key, val); return true; } } catch (e) {}
    try { localStorage.setItem("jmm:" + key, JSON.stringify(val)); return true; } catch (e) { return false; }
  }
  function gmGetRaw(key, def) {
    try { if (typeof GM_getValue === "function") return GM_getValue(key, def); } catch (e) {}
    return def;
  }

  function defaultConfig() {
    const providers = {};
    PROVIDERS.forEach(p => {
      providers[p.id] = {
        enabled: false, badges: true, detail: true, url: "",
        auth: p.id === "webdav" ? "basic" : "apikey",
        token: "", user: "", pass: "", root: "", depth: 3
      };
    });
    return {
      version: 1,
      nas: { enabled: true, badges: true, detail: true },
      providers,
      ark: { enabled: true, match: true, badges: true, detail: true, push: true, url: "", user: "admin", pass: "" }
    };
  }

  function normalizeConfig(raw) {
    const out = defaultConfig();
    const c = raw && typeof raw === "object" ? raw : {};
    const nas = c.nas || {};
    // 总开关不再出现在面板里，保持常开；每个服务有自己的开关
    out.nas.enabled = true;
    out.nas.badges = nas.badges !== false;
    out.nas.detail = nas.detail !== false;
    PROVIDERS.forEach(p => {
      const s = (c.providers && c.providers[p.id]) || {};
      const o = out.providers[p.id];
      o.enabled = !!s.enabled;
      o.badges = s.badges !== false;
      o.detail = s.detail !== false;
      o.url = String(s.url || "").trim();
      o.auth = String(s.auth || o.auth) === "password" ? "password" : (p.id === "webdav" ? "basic" : "apikey");
      o.token = String(s.token || "").trim();
      o.user = String(s.user || "").trim();
      o.pass = String(s.pass || "");
      o.root = String(s.root || "").trim();
      o.depth = Math.max(1, Math.min(6, Number(s.depth) || 3));
    });
    const ark = c.ark || {};
    out.ark.enabled = true;
    out.ark.match = ark.match !== false;
    out.ark.badges = ark.badges !== false;
    out.ark.detail = ark.detail !== false;
    out.ark.push = ark.push !== false;
    out.ark.url = String(ark.url || "").trim();
    out.ark.user = String(ark.user || "admin").trim() || "admin";
    out.ark.pass = String(ark.pass || "");
    return out;
  }

  /* 首次使用时，尝试从原「JAV老司机」脚本的 GM 键导入配置 */
  function migrateFromOld() {
    const existing = gmGet(CONFIG_KEY, "");
    if (existing) return false;
    const embyUrl = String(gmGetRaw("nas_emby_url", "") || "");
    const jelUrl = String(gmGetRaw("nas_jellyfin_url", "") || "");
    const fnosUrl = String(gmGetRaw("nas_fnos_url", "") || "");
    const wdUrl = String(gmGetRaw("nas_webdav_url", "") || "");
    const arkUrl = String(gmGetRaw("cfg_litepan_sidecar_url", "") || "");
    if (!embyUrl && !jelUrl && !fnosUrl && !wdUrl && !arkUrl) return false;

    const c = defaultConfig();
    c.nas.enabled = gmGetRaw("btn_show_nas", true) !== false;
    const map = {
      emby: "nas_emby", jellyfin: "nas_jellyfin", fnos: "nas_fnos", webdav: "nas_webdav"
    };
    Object.keys(map).forEach(id => {
      const pre = map[id];
      c.providers[id].enabled = !!gmGetRaw(pre + "_enabled", false);
      c.providers[id].url = String(gmGetRaw(pre + "_url", "") || "").trim();
      c.providers[id].auth = id === "webdav" ? "basic" : (gmGetRaw(pre + "_auth", "apikey") === "password" ? "password" : "apikey");
      c.providers[id].token = String(gmGetRaw(pre + "_token", "") || "").trim();
      c.providers[id].user = String(gmGetRaw(pre + "_user", "") || "").trim();
      c.providers[id].pass = String(gmGetRaw(pre + "_pass", "") || "");
      if (id === "webdav") {
        c.providers[id].root = String(gmGetRaw("nas_webdav_root", "") || "").trim();
        c.providers[id].depth = Math.max(1, Math.min(6, Number(gmGetRaw("nas_webdav_depth", 3)) || 3));
      }
    });
    c.ark.url = arkUrl.trim();
    c.ark.user = String(gmGetRaw("cfg_litepan_sidecar_user", "admin") || "admin").trim() || "admin";
    c.ark.pass = String(gmGetRaw("cfg_litepan_sidecar_pass", "") || "");
    c.ark.enabled = true;
    gmSet(CONFIG_KEY, JSON.stringify(c));
    return true;
  }

  function loadConfig() {
    const raw = gmGet(CONFIG_KEY, "");
    if (raw && typeof raw === "object") return normalizeConfig(raw);
    try { return normalizeConfig(JSON.parse(String(raw || "{}"))); } catch (e) { return defaultConfig(); }
  }
  function saveConfig(c) { gmSet(CONFIG_KEY, JSON.stringify(c)); }

  /* ============================================================
     3. 番号识别与后缀标记
     ============================================================ */
  const NOISE_WORDS = new Set([
    "FULLHD", "H264", "H265", "X264", "X265", "HEVC", "AVC", "AAC", "AC3", "DTS",
    "1080P", "720P", "480P", "2160P", "4K", "8K", "10BIT", "PART", "DISC", "HD", "FHD",
    "UHD", "WEB", "WEBDL", "BLURAY", "BDRIP", "REMUX"
  ]);

  function cleanText(s) {
    return String(s || "")
      .replace(/\[[^\]]*\]/g, " ")
      .replace(/【[^】]*】/g, " ")
      .replace(/\([^)]{0,40}\)/g, " ")
      .replace(/[\u3000]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function normalizeCode(raw) {
    let t = String(raw || "").trim().toUpperCase().replace(/\s+/g, "-");
    if (!t) return "";
    const fc2 = t.match(/^FC2[-_]?(?:PPV[-_]?)?[-_]?(\d{6,9})$/);
    if (fc2) return "FC2-PPV-" + fc2[1];
    const std = t.match(/^([A-Z]{2,10})[-_](\d{2,7})(?:[-_].*)?$/);
    if (std) return std[1] + "-" + std[2];
    const compact = t.match(/^([A-Z]{2,10})(\d{3,7})$/);
    if (compact) return compact[1] + "-" + compact[2];
    const num = t.match(/^(\d{6})[-_](\d{2,3})/);
    if (num) return num[1] + "-" + num[2];
    return t;
  }

  function normalizeKeepSeparator(raw) {
    return String(raw || "").trim().toUpperCase().replace(/\s+/g, "-");
  }

  function extractCode(input, opts) {
    opts = opts || {};
    const s = cleanText(input);
    if (!s) return "";
    let m = s.match(/\bFC2[-_\s]?(?:PPV[-_\s]?)?(\d{6,9})\b/i);
    if (m) return "FC2-PPV-" + m[1];
    if (opts.fc2Only) return "";

    m = s.match(/\bHEYDOUGA[-_\s]*(\d{4})[-_\s]+([A-Z0-9]+)\b/i);
    if (m) return normalizeCode(m[1] + "-" + m[2]);
    m = s.match(/\bGACHI[-_\s]*(\d{3,6})\b/i);
    if (m) return normalizeCode("GACHI-" + m[1]);
    m = s.match(/\bDUGA[-_\s]+([A-Z0-9]+[-_][A-Z0-9]+)\b/i);
    if (m) return normalizeCode("DUGA-" + m[1]);
    m = s.match(/\bMY[-_\s]?WIFE[-_\s]*(\d+)\b/i);
    if (m) return normalizeCode("MYWIFE-" + m[1]);
    m = s.match(/\bTOKYO[-_\s]?HOT[-_\s]*([A-Z0-9]+(?:[-_][A-Z0-9]+)?)\b/i);
    if (m) return normalizeCode(m[1]);

    m = s.match(/\b(\d{6})[-_](\d{2,3})(?:[-_]([A-Z0-9]+))?\b/i);
    if (m) return normalizeCode(m[1] + "-" + m[2] + (m[3] ? "-" + m[3] : ""));

    const reStd = /\b([A-Z]{2,10})[-_\s]?(\d{2,7})(?:[-_](\d{1,3}))?\b/gi;
    while ((m = reStd.exec(s))) {
      const pre = m[1].toUpperCase();
      if (NOISE_WORDS.has(pre)) continue;
      const num = m[2].replace(/^0+(?=\d{3})/, "");
      return normalizeCode(pre + "-" + num);
    }

    const reCompact = /\b([A-Z]{2,10})(\d{3,7})\b/gi;
    while ((m = reCompact.exec(s))) {
      const pre = m[1].toUpperCase();
      if (NOISE_WORDS.has(pre)) continue;
      const num = m[2].replace(/^0+(?=\d{3})/, "");
      return normalizeCode(pre + "-" + num);
    }

    if (opts.allowBareNumber) {
      m = s.match(/\b(\d{6,9})\b/);
      if (m) return "FC2-PPV-" + m[1];
    }
    return "";
  }

  function searchVariants(code) {
    const base = normalizeKeepSeparator(code);
    const out = [];
    if (!base) return out;
    out.push(base);
    const compact = base.replace(/[-_]/g, "");
    if (compact && compact !== base) out.push(compact);
    const fc2 = base.match(/^FC2(?:[-_]PPV)?[-_]?(\d{6,9})$/);
    if (fc2) {
      ["FC2-" + fc2[1], "FC2-PPV-" + fc2[1], fc2[1]].forEach(v => { if (out.indexOf(v) < 0) out.push(v); });
    }
    return out;
  }

  function nameHasCode(hay, code) {
    const H = String(hay || "").toUpperCase();
    if (!H) return false;
    const vs = searchVariants(code);
    for (let i = 0; i < vs.length; i += 1) {
      const v = vs[i];
      if (!v) continue;
      const pattern = v
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/[-_]/g, "[-_ ]?");
      try {
        if (new RegExp("(?:^|[^A-Z0-9])" + pattern + "(?:$|[^A-Z0-9])").test(H)) return true;
      } catch (e) { if (H.indexOf(v) >= 0) return true; }
    }
    return false;
  }

  /* 番号本体正则（移植自老版 115/NAS 角标逻辑，用于把番号从文件名中挖掉再判断后缀） */
  function codeBodyPattern(code) {
    const c = String(code || "").toUpperCase();
    if (!c) return "";
    if (/^FC2-PPV-\d+$/.test(c)) {
      const num = c.match(/\d+$/)[0].replace(/^0+/, "");
      return "(?:FC2[-_.\\s]*(?:PPV[-_.\\s]*)?|PPV[-_.\\s]*)0*" + num;
    }
    const m = c.match(/^([A-Za-z]+)-(\d+)$/);
    if (m) return m[1] + "[-_.\\s]*0*" + String(Number(m[2]));
    return String(code).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/[-_]/g, "[-_.\\s]*");
  }

  /* 与老版 JAV老司机 detectSuffixes 保持一致：
     中字 C / LTX / 破解(无码) / 流出；番号后面的 -C、-UC、-U 才算后缀。 */
  function detectSuffixes(name, code) {
    const s = String(name || "");
    if (!s) return [];
    const out = [];
    let m = null;
    const pat = codeBodyPattern(code);
    if (pat) {
      try { m = new RegExp(pat, "i").exec(s); } catch (e) { m = null; }
    }
    const masked = m ? (s.slice(0, m.index) + " " + s.slice(m.index + m[0].length)) : s;
    const hasLtx = /(?:^|[^A-Za-z0-9])ltx(?=$|[^A-Za-z0-9])/i.test(masked);
    if (hasLtx) out.push("LTX");
    if (/(?:中字|中文|字幕|中文字幕|chs|cht|big5|gb|chinese|subtitle|subbed)/i.test(s)) out.push("C");
    if (!hasLtx && /(?:破解|hack|crack|uncensored|uncensor|restored|无码|無碼)/i.test(s)) out.push("破解");
    if (/(?:流出|leak|leaked)/i.test(s)) out.push("流出");
    if (m) {
      const after = s.slice(m.index + m[0].length);
      if (/(?:^|[^A-Za-z0-9])(?:uc|cu|unc)(?=$|[^A-Za-z0-9])/i.test(after)) {
        out.push("C");
        if (!hasLtx) out.push("破解");
      } else {
        if (/(?:^|[^A-Za-z0-9])(?:c|ch)(?=$|[^A-Za-z0-9])/i.test(after)) out.push("C");
        if (!hasLtx && /(?:^|[^A-Za-z0-9])(?:u|un|unc|uncensored|restored)(?=$|[^A-Za-z0-9])/i.test(after)) out.push("破解");
      }
    }
    return [...new Set(out)];
  }

  /* 老版角标取色：文件名 + 文件名本体 + 上级目录 一起判断（目录叫「中字」也会变蓝） */
  function badgeTags(m, code) {
    if (!m) return [];
    const src = [];
    const name = String(m.name || m.Name || "").trim();
    if (name) src.push(name);
    const raw = String(m.path || m.Path || "").replace(/\\/g, "/").trim();
    if (raw) {
      const seg = raw.split("/").filter(Boolean);
      if (seg.length) {
        const file = seg[seg.length - 1] || "";
        const dir = seg.length > 1 ? seg[seg.length - 2] : "";
        if (file) src.push(file);
        if (dir) src.push(dir);
      }
    }
    const out = [];
    src.forEach(v => {
      let tags = [];
      try { tags = detectSuffixes(v, code) || []; } catch (e) { tags = []; }
      tags.forEach(t => { if (out.indexOf(t) < 0) out.push(t); });
    });
    return out;
  }

  function accentKinds(items, code) {
    const set = new Set();
    (items || []).forEach(it => {
      const tags = badgeTags(it, code);
      const got = [
        tags.indexOf("LTX") >= 0 ? "ltx" : "",
        tags.indexOf("C") >= 0 ? "sub" : "",
        tags.indexOf("破解") >= 0 ? "crack" : ""
      ].filter(Boolean);
      if (got.length) got.forEach(k => set.add(k));
      else set.add("normal");
    });
    if (!set.size) set.add("normal");
    return ["normal", "ltx", "sub", "crack"].filter(k => set.has(k));
  }

  function accentGradient(kinds) {
    const map = { normal: "#22c55e", ltx: "#8b5cf6", sub: "#3b82f6", crack: "#f97316" };
    const cols = (kinds && kinds.length ? kinds : ["normal"]).map(k => map[k] || map.normal);
    const step = 100 / cols.length;
    return "linear-gradient(90deg," + cols.map((c, i) =>
      c + " " + (i * step) + "% " + ((i + 1) * step) + "%"
    ).join(",") + ")";
  }

  /* ============================================================
     4. 界面样式
     ============================================================ */
  const SHADOW_CSS = `
:host{all:initial}
*{box-sizing:border-box}
.jmm-launcher{position:fixed;top:72px;right:16px;z-index:2147483000;display:flex;align-items:center;gap:7px;height:42px;padding:0 16px 0 13px;border-radius:999px;overflow:hidden;color:#fff;font:700 13px/1 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;letter-spacing:.3px;text-shadow:0 1px 3px rgba(6,10,22,.55);background:radial-gradient(130% 180% at 12% 0%,rgba(255,255,255,.42),rgba(255,255,255,.06) 45%,rgba(255,255,255,0) 62%),radial-gradient(120% 160% at 92% 110%,rgba(56,189,248,.38),rgba(56,189,248,0) 60%),radial-gradient(110% 150% at 0% 100%,rgba(167,139,250,.40),rgba(167,139,250,0) 58%),linear-gradient(135deg,rgba(28,38,66,.58),rgba(13,20,38,.46));-webkit-backdrop-filter:blur(18px) saturate(180%);backdrop-filter:blur(18px) saturate(180%);border:1px solid rgba(255,255,255,.42);box-shadow:0 12px 30px rgba(10,16,40,.38),0 2px 8px rgba(10,16,40,.22),inset 0 1px 0 rgba(255,255,255,.7),inset 0 -8px 18px rgba(255,255,255,.06),inset 0 0 24px rgba(120,180,255,.12);cursor:pointer;user-select:none;transition:transform .16s ease,box-shadow .16s ease,border-color .16s ease}
.jmm-launcher>*{position:relative;z-index:1}
.jmm-launcher::before{content:"";position:absolute;left:-12%;top:-120%;width:124%;height:200%;border-radius:50%;background:radial-gradient(50% 50% at 50% 50%,rgba(255,255,255,.55),rgba(255,255,255,0) 70%);opacity:.5;pointer-events:none;transition:transform .5s ease,opacity .2s ease}
.jmm-launcher::after{content:"";position:absolute;inset:1px;border-radius:inherit;background:linear-gradient(115deg,rgba(255,255,255,.30),rgba(255,255,255,0) 35%,rgba(255,255,255,0) 65%,rgba(255,255,255,.16));pointer-events:none;mix-blend-mode:screen;opacity:.85}
.jmm-launcher:hover{transform:translateY(-1px) scale(1.015);border-color:rgba(255,255,255,.6);box-shadow:0 16px 38px rgba(10,16,40,.46),0 3px 10px rgba(10,16,40,.28),inset 0 1px 0 rgba(255,255,255,.85),inset 0 0 26px rgba(140,200,255,.2)}
.jmm-launcher:hover::before{transform:translateY(18%) scale(1.05);opacity:.75}
.jmm-launcher svg{width:15px;height:15px;display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.35))}
.jmm-launcher .jmm-l-dot{width:7px;height:7px;flex:0 0 7px;border-radius:50%;background:#7ef7c2;box-shadow:0 0 10px rgba(126,247,194,.95),0 0 3px rgba(255,255,255,.9)}
.jmm-overlay{position:fixed;inset:0;z-index:2147483001;display:flex;align-items:center;justify-content:center;padding:18px;background:rgba(7,10,18,.6);backdrop-filter:blur(7px);-webkit-backdrop-filter:blur(7px);animation:jmmFade .16s ease}
.jmm-overlay[hidden]{display:none}
#jmm-chooser-ov{z-index:2147483002}
#jmm-player-ov{z-index:2147483003;padding:14px;background:rgba(2,6,12,.84);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px)}
.jmm-player{width:min(1160px,96vw);height:min(760px,90vh);display:flex;flex-direction:column;overflow:hidden;border-radius:16px;border:1px solid rgba(255,255,255,.1);background:#05070d;color:#e9edf7;box-shadow:0 32px 90px rgba(0,0,0,.72);animation:jmmRise .2s ease}
.jmm-player-head{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.07);background:rgba(15,21,35,.96)}
.jmm-player-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:700 12.5px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.jmm-player-stage{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000}
.jmm-player-stage video{display:block;width:100%;height:100%;background:#000;outline:none}
.jmm-player-hint{position:absolute;left:50%;bottom:14px;transform:translateX(-50%);max-width:calc(100% - 28px);padding:6px 12px;border-radius:999px;border:1px solid rgba(148,163,184,.28);background:rgba(2,6,23,.84);color:#cbd5e1;font:600 11.5px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}
.jmm-player-hint[hidden]{display:none!important}
@media (max-width:680px){.jmm-player{height:92vh;border-radius:12px}.jmm-player-head{padding:8px}.jmm-player-title{font-size:11.5px}}
.jmm-panel{width:min(900px,96vw);max-height:min(88vh,840px);display:flex;flex-direction:column;overflow:hidden;border-radius:20px;border:1px solid rgba(255,255,255,.09);background:linear-gradient(180deg,#121828,#0b0f19);color:#e9edf7;font:13px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 32px 90px rgba(0,0,0,.62);animation:jmmRise .2s ease}
.jmm-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:18px 20px 14px}
.jmm-brand{display:flex;align-items:center;gap:11px;min-width:0}
.jmm-logo{width:38px;height:38px;flex:0 0 38px;border-radius:11px;display:grid;place-items:center;background:linear-gradient(135deg,#7c5cff,#22d3ee);color:#fff;box-shadow:0 8px 20px rgba(90,80,240,.35)}
.jmm-logo svg{width:18px;height:18px}
.jmm-title{font-size:16px;font-weight:800;letter-spacing:.2px}
.jmm-sub{font-size:11px;color:#8592a8;margin-top:1px}
.jmm-x{width:32px;height:32px;border-radius:9px;border:1px solid #2a3448;background:#151c2b;color:#9aa6bc;font-size:15px;line-height:1;cursor:pointer}
.jmm-x:hover{color:#fff;border-color:#3a4763}
.jmm-main{display:flex;flex:1;min-height:0}
.jmm-nav{flex:0 0 178px;display:flex;flex-direction:column;gap:3px;padding:2px 10px 16px 14px;border-right:1px solid rgba(255,255,255,.07);overflow-y:auto;scrollbar-width:thin;scrollbar-color:#2a3448 transparent}
.jmm-nav::-webkit-scrollbar{width:6px}
.jmm-nav::-webkit-scrollbar-thumb{background:#2a3448;border-radius:9px}
.jmm-tab{position:relative;display:flex;align-items:center;gap:9px;width:100%;height:36px;padding:0 10px 0 12px;border:0;border-radius:9px;background:transparent;color:#93a0b8;font:600 12.5px/1 inherit;text-align:left;cursor:pointer;transition:background .15s,color .15s,box-shadow .15s}
.jmm-tab:hover{background:rgba(255,255,255,.045);color:#c9d3e6}
.jmm-tab.on{background:linear-gradient(90deg,rgba(124,92,255,.20),rgba(34,211,238,.05));color:#e3e8ff;box-shadow:inset 2px 0 0 #7c5cff}
.jmm-tab-dot{display:inline-block;width:5px;height:5px;margin-left:auto;border-radius:50%;background:#22c55e;box-shadow:0 0 7px rgba(34,197,94,.8)}
.jmm-tab-mark{display:block;width:6px;height:6px;flex:0 0 6px;border-radius:2px;background:#64748b}
.jmm-content{flex:1;display:flex;flex-direction:column;min-width:0}
.jmm-body{flex:1;overflow:auto;padding:6px 20px 20px;scrollbar-width:thin;scrollbar-color:#2a3448 transparent}
.jmm-body::-webkit-scrollbar{width:7px}
.jmm-body::-webkit-scrollbar-thumb{background:#2a3448;border-radius:9px}
.jmm-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:13px 20px;border-top:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.02)}
.jmm-subhead{margin:16px 2px 8px;font-size:10px;font-weight:800;letter-spacing:1.6px;color:#6f7b90}
.jmm-services{display:grid;grid-template-columns:repeat(auto-fit,minmax(148px,1fr));gap:8px;margin:0 0 12px}
.jmm-service{display:flex;flex-direction:column;align-items:flex-start;gap:5px;padding:12px;border-radius:13px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.025);color:inherit;cursor:pointer;text-align:left;transition:border-color .15s,background .15s,transform .12s}
.jmm-service:hover{border-color:#3a4763;background:rgba(255,255,255,.05);transform:translateY(-1px)}
.jmm-service-top{display:flex;align-items:center;gap:6px;width:100%;font-size:12.5px;font-weight:800}
.jmm-service-state{margin-left:auto;padding:1px 6px;border-radius:999px;background:rgba(255,255,255,.05);color:#6f7b90;font-size:10px;font-weight:700}
.jmm-service-state.on{background:rgba(34,197,94,.12);color:#86efac}
.jmm-service-desc{font-size:10.5px;color:#7b869c}
.jmm-save-hint{font-size:11px;color:#8592a8;min-height:16px}
.jmm-foot-acts{display:flex;gap:8px}
.jmm-btn{height:34px;padding:0 14px;border-radius:9px;border:1px solid #2a3448;background:#151c2b;color:#dce4f3;font:600 12.5px/1 inherit;cursor:pointer;transition:background .15s,border-color .15s,transform .1s}
.jmm-btn:hover{border-color:#3a4763;background:#1a2334}
.jmm-btn:active{transform:translateY(1px)}
.jmm-btn:disabled{opacity:.55;cursor:default}
.jmm-btn.primary{background:linear-gradient(135deg,#7c5cff,#3b82f6);border-color:transparent;color:#fff;box-shadow:0 7px 20px rgba(90,80,240,.35)}
.jmm-btn.ghost{background:transparent}
.jmm-btn.small{height:30px;padding:0 11px;font-size:11.5px}
.jmm-hero{position:relative;overflow:hidden;padding:18px;margin:4px 0 12px;border-radius:16px;border:1px solid rgba(124,92,255,.24);background:radial-gradient(120% 140% at 0% 0%,rgba(124,92,255,.28),transparent 55%),radial-gradient(120% 140% at 100% 0%,rgba(34,211,238,.18),transparent 55%),#0d1322}
.jmm-hero-kicker{font-size:10px;letter-spacing:2.4px;color:#8b97ae;font-weight:800}
.jmm-hero-title{margin-top:5px;font-size:22px;font-weight:800;letter-spacing:.3px}
.jmm-hero-sub{margin-top:7px;max-width:560px;font-size:12px;color:#9aa6bc;line-height:1.65}
.jmm-chips{display:flex;flex-wrap:wrap;gap:7px;margin-top:13px}
.jmm-chip{display:inline-flex;align-items:center;gap:6px;height:27px;padding:0 10px;border-radius:999px;background:#0a0f19;border:1px solid #232d40;font-size:11.5px;font-weight:700;color:#93a0b8}
.jmm-chip .jmm-cdot{width:7px;height:7px;border-radius:50%;background:#475569}
.jmm-chip.on{color:#dbe6f7;border-color:#31405a}
.jmm-chip.on .jmm-cdot{background:#22c55e;box-shadow:0 0 8px rgba(34,197,94,.75)}
.jmm-card{padding:16px;margin-bottom:12px;border-radius:15px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.024)}
.jmm-row{display:flex;align-items:center;justify-content:space-between;gap:14px;margin-bottom:15px}
.jmm-row.last{margin-bottom:0}
.jmm-row-main{min-width:0}
.jmm-row-title{display:flex;align-items:center;gap:7px;font-size:13.5px;font-weight:800}
.jmm-row-sub{margin-top:2px;font-size:11.5px;color:#8592a8;word-break:break-all}
.jmm-dot{display:inline-block;width:8px;height:8px;border-radius:3px;flex:0 0 auto}
.jmm-switch{position:relative;display:inline-flex;flex:0 0 auto;cursor:pointer}
.jmm-switch input{position:absolute;opacity:0;width:0;height:0}
.jmm-switch i{display:block;width:38px;height:22px;border-radius:999px;background:#2a3448;transition:background .18s}
.jmm-switch i::after{content:"";position:absolute;top:3px;left:3px;width:16px;height:16px;border-radius:50%;background:#8b96ad;transition:left .18s,background .18s}
.jmm-switch input:checked + i{background:linear-gradient(135deg,#7c5cff,#22d3ee)}
.jmm-switch input:checked + i::after{left:19px;background:#fff}
.jmm-field{display:block;margin-bottom:11px}
.jmm-label{display:block;margin-bottom:5px;font-size:11.5px;font-weight:700;color:#9aa6bc}
.jmm-field input,.jmm-field select{width:100%;height:36px;padding:0 11px;border-radius:9px;border:1px solid #2a3448;background:#080d16;color:#e9edf7;font:13px/1.2 inherit;outline:none;transition:border-color .15s,box-shadow .15s}
.jmm-field input:focus,.jmm-field select:focus{border-color:#6d5efc;box-shadow:0 0 0 3px rgba(109,94,252,.17)}
.jmm-field input::placeholder{color:#4f5b70}
.jmm-field select{cursor:pointer;appearance:none;background-image:linear-gradient(45deg,transparent 50%,#7b869c 50%),linear-gradient(135deg,#7b869c 50%,transparent 50%);background-position:calc(100% - 15px) 15px,calc(100% - 10px) 15px;background-size:5px 5px,5px 5px;background-repeat:no-repeat}
.jmm-field small{display:block;margin-top:4px;font-size:10.5px;color:#6f7b90}
.jmm-grid2{display:grid;grid-template-columns:1fr 1fr;gap:0 12px}
.jmm-test{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px}
.jmm-status{font-size:11.5px;color:#8592a8;word-break:break-all}
.jmm-status.ok{color:#34d399}
.jmm-status.err{color:#f87171}
.jmm-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.jmm-hint{margin-top:10px;font-size:11px;color:#7b869c;line-height:1.65}
.jmm-note{margin-top:4px;font-size:11px;color:#7b869c;line-height:1.7}
.jmm-list{margin:8px 0 0;padding-left:18px;color:#9aa6bc;font-size:12px;line-height:1.8}
.jmm-toasts{position:fixed;left:50%;bottom:26px;transform:translateX(-50%);z-index:2147483004;display:flex;flex-direction:column;align-items:center;gap:8px;width:min(520px,92vw);pointer-events:none}
.jmm-toast{max-width:100%;padding:10px 14px;border-radius:11px;border:1px solid rgba(255,255,255,.12);background:rgba(14,20,34,.97);color:#e9edf7;font:12.5px/1.55 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;text-align:center;white-space:pre-wrap;box-shadow:0 14px 34px rgba(0,0,0,.5);animation:jmmIn .2s ease}
.jmm-toast b{display:block;color:#a5b4fc;font-size:11px;margin-bottom:1px}
.jmm-chooser{width:min(700px,96vw);max-height:min(82vh,720px);display:flex;flex-direction:column;overflow:hidden;border-radius:18px;border:1px solid rgba(255,255,255,.09);background:linear-gradient(180deg,#121828,#0b0f19);color:#e9edf7;font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 32px 90px rgba(0,0,0,.62);animation:jmmRise .2s ease}
.jmm-chooser-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:17px 18px 12px}
.jmm-chooser-title{font-size:15px;font-weight:800}
.jmm-chooser-desc{margin-top:3px;font-size:11.5px;color:#8592a8}
.jmm-chooser-list{flex:1;overflow:auto;padding:2px 14px 16px}
.jmm-cand{display:flex;align-items:center;gap:12px;padding:10px 11px;margin-bottom:8px;border-radius:12px;border:1px solid rgba(255,255,255,.06);background:rgba(255,255,255,.025)}
.jmm-cand-main{flex:1;min-width:0}
.jmm-cand-name{font-size:12.5px;font-weight:650;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jmm-cand-meta{margin-top:2px;font-size:11px;color:#8592a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jmm-cand-acts{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}
.jmm-cand-btn{height:29px;padding:0 10px;border-radius:8px;border:1px solid #2a3448;background:#151c2b;color:#dce4f3;font:600 11.5px/1 inherit;cursor:pointer;white-space:nowrap}
.jmm-cand-btn:hover{border-color:#3a4763;background:#1a2334}
.jmm-cand-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff}
.jmm-cand-btn.danger:hover{border-color:#7f1d1d;background:#2a1414;color:#fca5a5}
.jmm-empty{padding:26px 10px;text-align:center;color:#8592a8;font-size:12px}
.jmm-push{width:min(620px,96vw);max-height:min(90vh,780px);display:flex;flex-direction:column;overflow:hidden;border-radius:18px;border:1px solid rgba(255,255,255,.09);background:linear-gradient(180deg,#121828,#0b0f19);color:#e9edf7;font:13px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;box-shadow:0 32px 90px rgba(0,0,0,.62);animation:jmmRise .2s ease}
.jmm-push-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:17px 18px 10px}
.jmm-push-title{font-size:15px;font-weight:800}
.jmm-push-desc{margin-top:3px;font-size:11.5px;color:#8592a8}
.jmm-push-body{flex:1;overflow:auto;padding:4px 18px 14px;scrollbar-width:thin;scrollbar-color:#2a3448 transparent}
.jmm-push-body::-webkit-scrollbar{width:7px}
.jmm-push-body::-webkit-scrollbar-thumb{background:#2a3448;border-radius:9px}
.jmm-push-body .jmm-field{margin-bottom:10px}
.jmm-push-foot{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 18px;border-top:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.02)}
.jmm-push-status{flex:1;min-width:0;font-size:11.5px;color:#8592a8;word-break:break-all}
.jmm-push-status.ok{color:#4ade80}
.jmm-push-status.err{color:#f87171}
.jmm-textarea{width:100%;min-height:82px;padding:9px 11px;border-radius:9px;border:1px solid #2a3448;background:#080d16;color:#e9edf7;font:12.5px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;resize:vertical;outline:none;transition:border-color .15s,box-shadow .15s}
.jmm-textarea:focus{border-color:#6d5efc;box-shadow:0 0 0 3px rgba(109,94,252,.17)}
.jmm-push-opts{display:flex;flex-wrap:wrap;gap:7px 14px;margin:2px 0 8px;font-size:12px;color:#c9d3e6}
.jmm-push-opts label{display:inline-flex;align-items:center;gap:6px;cursor:pointer}
.jmm-push-opts input{width:14px;height:14px;accent-color:#7c5cff}
.jmm-push-help{margin:0 0 10px;font-size:11.5px;line-height:1.7;color:#9aa6bc}
.jmm-push-chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}
.jmm-push-chip{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 9px;border-radius:999px;background:rgba(124,92,255,.12);border:1px solid rgba(124,92,255,.25);font-size:11.5px;font-weight:700;color:#cfc8ff}
.jmm-push-chip b{color:#a5b4fc;font-weight:800}
.jmm-actor-pick{display:flex;align-items:flex-start;gap:8px;margin:0 0 12px;padding:8px 10px;border-radius:12px;border:1px solid rgba(124,92,255,.22);background:rgba(124,92,255,.07)}
.jmm-actor-pick[hidden]{display:none!important}
.jmm-actor-pick-label{flex:0 0 auto;padding-top:4px;font-size:10px;font-weight:800;letter-spacing:.5px;color:#a5b4fc}
.jmm-actor-track{position:relative;display:flex;flex:1;flex-wrap:wrap;gap:4px;min-width:0}
.jmm-actor-glider{position:absolute;left:0;top:0;border-radius:999px;background:linear-gradient(135deg,#6d5cff,#a78bfa);box-shadow:0 2px 12px rgba(124,92,255,.45);opacity:0;pointer-events:none;transition:transform .18s cubic-bezier(.2,.8,.2,1),width .18s cubic-bezier(.2,.8,.2,1),height .18s cubic-bezier(.2,.8,.2,1),opacity .12s;z-index:0}
.jmm-actor-pill{position:relative;z-index:1;display:inline-flex;align-items:center;height:24px;max-width:160px;padding:0 9px;border:0;border-radius:999px;background:transparent;color:#9aa7bd;font:700 11.5px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;transition:color .15s}
.jmm-actor-pill:hover{color:#e2e8f0}
.jmm-actor-pill.on{color:#fff}
.jmm-push-sec{padding:11px 12px;margin-bottom:10px;border-radius:11px;border:1px solid rgba(255,255,255,.07);background:rgba(255,255,255,.025)}
.jmm-push-sec-title{margin-bottom:8px;font-size:10px;font-weight:800;letter-spacing:1px;color:#8b97ae}
.jmm-push-sec-sub{margin-left:6px;font-size:9.5px;font-weight:600;letter-spacing:0;color:#64748b}
.jmm-push-cands{display:flex;flex-direction:column;gap:5px;margin-top:8px}
.jmm-push-cand{display:flex;align-items:center;gap:7px;padding:7px 9px;border:1px solid #2a3448;border-radius:8px;background:rgba(255,255,255,.02);font-size:11.5px;color:#dce4f3;cursor:pointer;transition:border-color .12s,background .12s}
.jmm-push-cand:hover{border-color:#3a4763;background:rgba(255,255,255,.04)}
.jmm-push-cand.on{border-color:#7c5cff;background:rgba(124,92,255,.14);box-shadow:inset 0 0 0 1px rgba(124,92,255,.25)}
.jmm-push-cand input{width:13px;height:13px;flex:0 0 13px;accent-color:#7c5cff}
.jmm-push-cand-driver{flex:0 0 auto;padding:1px 6px;border-radius:5px;background:rgba(59,130,246,.16);color:#93c5fd;font-size:10px;font-weight:800;white-space:nowrap}
.jmm-push-cand-path{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:700}
.jmm-push-cand-actor{max-width:110px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#93a0b8;font-size:10.5px}
.jmm-push-cand-score{flex:0 0 auto;padding:1px 6px;border-radius:999px;background:rgba(34,197,94,.16);color:#86efac;font-size:9.5px;font-weight:800;white-space:nowrap}
.jmm-push-cand-score.index{background:rgba(59,130,246,.16);color:#93c5fd}
.jmm-dir-score{display:inline-block;margin-left:5px;padding:0 5px;border-radius:999px;background:rgba(34,197,94,.18);color:#86efac;font-size:9px;font-weight:800}
.jmm-push-match{font-size:11.5px;line-height:1.6;color:#93a0b8;word-break:break-all}
.jmm-push-match.ok{color:#86efac}
.jmm-push-match.warn{color:#fbbf24}
.jmm-push-target-row{display:flex;align-items:center;gap:8px;margin-top:8px;flex-wrap:wrap}
.jmm-dir-picker{margin-top:8px;border:1px solid #2a3448;border-radius:9px;background:#080d16;overflow:hidden}
.jmm-dir-picker input{width:100%;height:32px;padding:0 10px;border:0;border-bottom:1px solid #1e2637;background:#080d16;color:#e9edf7;font:12px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;outline:none}
.jmm-dir-list{max-height:180px;overflow:auto;scrollbar-width:thin}
.jmm-dir-item{display:block;width:100%;padding:7px 10px;border:0;background:transparent;color:#c9d3e6;font:600 11.5px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;text-align:left;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jmm-dir-item:hover{background:rgba(255,255,255,.06)}
.jmm-dir-empty{padding:10px;color:#7b869c;font-size:11.5px;text-align:center}
.jmm-opt{display:flex;align-items:flex-start;gap:8px;margin:8px 0;font-size:12px;color:#dce4f3;cursor:pointer}
.jmm-opt input{margin-top:3px;width:14px;height:14px;flex:0 0 14px;accent-color:#7c5cff}
.jmm-opt strong{display:block;font-size:12px;font-weight:800}
.jmm-opt small{display:block;margin-top:2px;color:#7b869c;font-size:10.5px;line-height:1.5}
.jmm-account-line{font-size:11px;line-height:1.7;color:#8592a8;word-break:break-all}
.jmm-menu{position:fixed;z-index:2147483003;min-width:176px;max-width:min(320px,90vw);padding:5px;border-radius:11px;border:1px solid rgba(255,255,255,.10);background:rgba(13,19,32,.98);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);box-shadow:0 18px 44px rgba(0,0,0,.55);color:#e9edf7;font:12.5px/1.4 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;animation:jmmIn .12s ease}
.jmm-menu[hidden]{display:none}
.jmm-menu-title{max-width:100%;padding:6px 9px 7px;margin-bottom:4px;border-bottom:1px solid rgba(255,255,255,.07);font-size:11px;color:#8592a8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.jmm-menu-item{display:flex;width:100%;height:30px;align-items:center;padding:0 9px;border:0;border-radius:7px;background:transparent;color:#dce4f3;font:600 12.5px/1 inherit;text-align:left;white-space:nowrap;cursor:pointer}
.jmm-menu-item:hover{background:rgba(255,255,255,.07)}
.jmm-menu-item.danger{color:#fca5a5}
.jmm-menu-item.danger:hover{background:rgba(220,38,38,.16)}
.jmm-menu-sep{height:1px;margin:4px 6px;background:rgba(255,255,255,.08)}
@keyframes jmmFade{from{opacity:0}to{opacity:1}}
@keyframes jmmRise{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:none}}
@keyframes jmmIn{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
@media (max-width:640px){
  .jmm-panel,.jmm-chooser{width:100%;max-height:92vh;border-radius:16px}
  .jmm-overlay{padding:8px}
  .jmm-main{flex-direction:column}
  .jmm-nav{flex:0 0 auto;flex-direction:row;gap:4px;padding:0 12px 10px;border-right:0;border-bottom:1px solid rgba(255,255,255,.07);overflow-x:auto;overflow-y:hidden}
  .jmm-tab{flex:0 0 auto;width:auto;height:32px;padding:0 11px}
  .jmm-tab-dot{margin-left:6px}
  .jmm-body{padding:10px 12px 16px}
  .jmm-grid2{grid-template-columns:1fr}
  .jmm-launcher{top:64px;right:12px;height:38px;padding:0 13px 0 11px;font-size:12px}
  .jmm-hero-title{font-size:19px}
  .jmm-services{grid-template-columns:repeat(auto-fit,minmax(130px,1fr))}
}
`;

  const PAGE_CSS = `
.jmm-badge-wrap{display:inline-flex;flex-wrap:wrap;gap:3px;vertical-align:middle;margin:0 4px 0 0}
.jmm-badge{display:inline-flex;align-items:stretch;gap:4px;height:18px;max-width:max-content;margin:0;padding:0 6px 0 0;overflow:hidden;box-sizing:border-box;border:1px solid rgba(15,23,42,.16);border-radius:5px;background:#f8fafc;color:#0f172a;font:700 10px/16px -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;text-decoration:none;vertical-align:middle;white-space:nowrap;cursor:pointer;user-select:none;box-shadow:0 1px 2px rgba(15,23,42,.10);transition:transform .12s ease,box-shadow .12s ease,border-color .12s ease}
.jmm-badge:hover{transform:translateY(-1px);border-color:rgba(15,23,42,.32);box-shadow:0 4px 10px rgba(15,23,42,.16)}
.jmm-badge-accents{display:flex;flex:0 0 7px;flex-direction:column;align-self:stretch;width:7px;background:#22c55e}
.jmm-badge-accent{display:block;flex:1 1 0;min-height:2px}
.jmm-badge-dot{display:block;width:4px;height:4px;flex:0 0 4px;align-self:center;border-radius:50%;background:var(--jmm-color,#22c55e);margin-left:1px}
.jmm-badge-name{display:inline-flex;align-items:center;align-self:center;color:#0f172a;font-weight:800}
.jmm-badge-word{display:inline-flex;align-items:center;align-self:center;font-weight:600;opacity:.7}
.jmm-badge-count{display:inline-flex;align-items:center;align-self:center;margin-left:1px;color:#475569;font-weight:800}
html[data-theme="dark"] .jmm-badge,html.dark .jmm-badge,body.dark .jmm-badge,body[data-theme="dark"] .jmm-badge{border-color:#3f3f46;background:#18181b;color:#e4e4e7}
html[data-theme="dark"] .jmm-badge-name,html.dark .jmm-badge-name,body.dark .jmm-badge-name,body[data-theme="dark"] .jmm-badge-name{color:#e4e4e7}
html[data-theme="dark"] .jmm-badge-word,html.dark .jmm-badge-word,body.dark .jmm-badge-word,body[data-theme="dark"] .jmm-badge-word{color:#d4d4d8}
html[data-theme="dark"] .jmm-badge-count,html.dark .jmm-badge-count,body.dark .jmm-badge-count,body[data-theme="dark"] .jmm-badge-count{color:#a1a1aa}
.jmm-detail-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;margin:12px 0;padding:10px 12px;box-sizing:border-box;border:1px solid rgba(99,102,241,.28);border-radius:12px;background:linear-gradient(120deg,rgba(99,102,241,.10),rgba(34,211,238,.07));font-family:-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.jmm-detail-status{font-size:12px;color:#64748b}
.jmm-play-btn{position:relative!important;display:inline-flex!important;align-items:center!important;gap:4px!important;height:22px!important;padding:0 9px!important;overflow:hidden!important;box-sizing:border-box!important;border:1px solid var(--jmm-color,#0ea5e9)!important;border-left-width:3px!important;border-radius:6px!important;background:rgba(12,18,32,.52)!important;color:#fff!important;font:700 11px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif!important;text-decoration:none!important;white-space:nowrap!important;cursor:pointer!important;-webkit-backdrop-filter:blur(8px) saturate(1.15);backdrop-filter:blur(8px) saturate(1.15);box-shadow:0 3px 9px rgba(0,0,0,.20),inset 0 1px 0 rgba(255,255,255,.18)!important;text-shadow:0 1px 2px rgba(0,0,0,.35);transition:transform .12s ease,box-shadow .12s ease,background .12s ease,border-color .12s ease!important}
.jmm-play-btn:hover{transform:translateY(-1px)!important;background:rgba(16,24,42,.68)!important;color:#fff!important;box-shadow:0 6px 14px rgba(0,0,0,.28),inset 0 1px 0 rgba(255,255,255,.22)!important}
.jmm-play-btn-count{display:inline-block;padding:0 4px;border-radius:4px;background:rgba(255,255,255,.16);color:#fff;font-size:9px;line-height:12px}
.jmm-play-btn::before{content:""!important;position:absolute!important;left:0!important;right:0!important;bottom:0!important;height:3px!important;background:rgba(255,255,255,.14)!important;pointer-events:none!important}
.jmm-play-progress{position:absolute!important;left:0!important;bottom:0!important;height:3px!important;width:0;max-width:100%;z-index:1;background:var(--jmm-color,#22c55e)!important;filter:brightness(1.3);box-shadow:0 0 6px var(--jmm-color);border-radius:0 2px 2px 0;pointer-events:none;transition:width .35s ease}
.jmm-play-progress[hidden]{display:none!important}
.jmm-ark-offline{display:inline-flex!important;align-items:center!important;justify-content:center!important;height:26px!important;min-height:26px!important;flex:0 0 auto!important;margin-left:6px!important;padding:0 12px!important;box-sizing:border-box!important;border:1px solid rgba(168,85,247,.55)!important;border-radius:7px!important;background:rgba(168,85,247,.12)!important;color:#7e22ce!important;font:700 12.5px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif!important;letter-spacing:.2px!important;text-decoration:none!important;white-space:nowrap!important;vertical-align:middle!important;cursor:pointer!important;transition:background .12s ease,color .12s ease,transform .12s ease!important}
.jmm-ark-offline:hover{background:rgba(168,85,247,.24)!important;color:#6b21a8!important;transform:translateY(-1px)}
.jmm-ark-offline-corner{position:absolute!important;top:8px!important;right:10px!important;margin:0!important;z-index:8!important}
.jmm-ark-refresh{display:inline-flex!important;align-items:center!important;justify-content:center!important;height:26px!important;padding:0 10px!important;box-sizing:border-box!important;margin-left:2px!important;border:1px solid rgba(148,163,184,.42)!important;border-radius:7px!important;background:rgba(148,163,184,.10)!important;color:#cbd5e1!important;font:700 11.5px/1 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif!important;white-space:nowrap!important;cursor:pointer!important;transition:background .12s ease,color .12s ease!important}
.jmm-ark-refresh:hover{background:rgba(148,163,184,.20)!important;color:#e2e8f0!important}
.jmm-ark-refresh:disabled{opacity:.6!important;cursor:progress!important}
html[data-theme="dark"] .jmm-ark-offline,html.dark .jmm-ark-offline,body.dark .jmm-ark-offline,body[data-theme="dark"] .jmm-ark-offline{color:#d8b4fe!important;border-color:rgba(192,132,252,.55)!important;background:rgba(168,85,247,.16)!important}
.jmm-detail-states{flex-basis:100%;display:flex;flex-wrap:wrap;align-items:center;gap:3px 14px;margin-top:1px;padding-top:6px;border-top:1px dashed rgba(148,163,184,.28)}
.jmm-detail-states[hidden]{display:none!important}
.jmm-state-chip[hidden]{display:none!important}
.jmm-state-chip{display:inline-flex;align-items:center;gap:5px;font:600 10px/1.35 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#64748b;white-space:nowrap}
.jmm-state-chip b{color:#475569;font-weight:800}
.jmm-state-dot{width:5px;height:5px;flex:0 0 5px;border-radius:50%}
.jmm-state-played{color:#15803d;font-weight:800}
.jmm-state-unplayed{color:#94a3b8}
.jmm-state-fav{color:#b45309;font-weight:800}
html[data-theme="dark"] .jmm-detail-bar,html.dark .jmm-detail-bar,body.dark .jmm-detail-bar{border-color:rgba(129,140,248,.32);background:rgba(49,46,129,.16)}
html[data-theme="dark"] .jmm-detail-states,html.dark .jmm-detail-states,body.dark .jmm-detail-states{border-top-color:rgba(148,163,184,.22)}
html[data-theme="dark"] .jmm-state-chip,html.dark .jmm-state-chip,body.dark .jmm-state-chip,body[data-theme="dark"] .jmm-state-chip{color:#94a3b8}
html[data-theme="dark"] .jmm-state-chip b,html.dark .jmm-state-chip b,body.dark .jmm-state-chip b,body[data-theme="dark"] .jmm-state-chip b{color:#cbd5e1}
html[data-theme="dark"] .jmm-state-played,html.dark .jmm-state-played,body.dark .jmm-state-played,body[data-theme="dark"] .jmm-state-played{color:#4ade80}
html[data-theme="dark"] .jmm-state-fav,html.dark .jmm-state-fav,body.dark .jmm-state-fav,body[data-theme="dark"] .jmm-state-fav{color:#fbbf24}
.jmm-flash{animation:jmmBadgeFlash .6s ease}
@keyframes jmmBadgeFlash{0%{transform:scale(.7);opacity:0}100%{transform:scale(1);opacity:1}}
`;

  /* ============================================================
     5. 悬浮入口 / 弹窗 / 提示
     ============================================================ */
  let hostEl = null;
  let shadow = null;
  let panelOpen = false;
  let chooserOpen = false;
  let menuOpen = false;
  let pushOpen = false;
  let arkPlayerOpen = false;
  let arkPlayerItem = null;
  let arkPlayerUrl = "";
  let pushOnDone = null;
  let arkToken = "";
  let arkTokenAt = 0;
  let arkTokenKey = "";
  let activeTab = "overview";
  let draft = null;
  let scanTimer = null;
  let scanning = false;
  let scanAgain = false;

  function uiRoot() {
    if (shadow) {
      try {
        if (!hostEl || !hostEl.isConnected) (document.body || document.documentElement).appendChild(hostEl);
      } catch (e) {}
      return shadow;
    }
    hostEl = document.createElement("div");
    hostEl.id = "jmm-root";
    (document.body || document.documentElement).appendChild(hostEl);
    shadow = hostEl.attachShadow({ mode: "open" });
    shadow.innerHTML =
      "<style>" + SHADOW_CSS + "</style>" +
      '<div class="jmm-launcher" data-act="open-panel" title="JAV匹配设置" aria-label="JAV匹配设置">' +
        '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>' +
        '<span class="jmm-l-dot"></span><span>JAV匹配设置</span>' +
      "</div>" +
      '<div class="jmm-overlay" id="jmm-panel-ov" hidden>' +
        '<div class="jmm-panel">' +
          '<div class="jmm-head">' +
            '<div class="jmm-brand">' +
              '<div class="jmm-logo"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h10M4 18h7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" fill="none"/></svg></div>' +
              '<div><div class="jmm-title">媒体匹配助手</div><div class="jmm-sub">NAS · Ark 播放聚合 · v' + VERSION + '</div></div>' +
            "</div>" +
            '<button type="button" class="jmm-x" data-act="close-panel" title="关闭">✕</button>' +
          "</div>" +
          '<div class="jmm-main">' +
            '<aside class="jmm-nav" id="jmm-tabs"></aside>' +
            '<div class="jmm-content">' +
              '<div class="jmm-body" id="jmm-body"></div>' +
              '<div class="jmm-foot">' +
                '<span class="jmm-save-hint" id="jmm-save-hint"></span>' +
                '<div class="jmm-foot-acts">' +
                  '<button type="button" class="jmm-btn ghost" data-act="close-panel">取消</button>' +
                  '<button type="button" class="jmm-btn primary" data-act="save">保存并应用</button>' +
                "</div>" +
              "</div>" +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div class="jmm-overlay" id="jmm-chooser-ov" hidden>' +
        '<div class="jmm-chooser">' +
          '<div class="jmm-chooser-head">' +
            '<div><div class="jmm-chooser-title" id="jmm-chooser-title"></div><div class="jmm-chooser-desc" id="jmm-chooser-desc"></div></div>' +
            '<button type="button" class="jmm-x" data-act="close-chooser" title="关闭">✕</button>' +
          "</div>" +
          '<div class="jmm-chooser-list" id="jmm-chooser-list"></div>' +
        "</div>" +
      "</div>" +
      '<div class="jmm-overlay" id="jmm-player-ov" hidden>' +
        '<div class="jmm-player">' +
          '<div class="jmm-player-head">' +
            '<div class="jmm-player-title" id="jmm-player-title"></div>' +
            '<button type="button" class="jmm-btn small" data-act="player-folder">所在目录</button>' +
            '<button type="button" class="jmm-btn small" data-act="player-external">新标签打开</button>' +
            '<button type="button" class="jmm-x" data-act="close-player" title="关闭">✕</button>' +
          "</div>" +
          '<div class="jmm-player-stage">' +
            '<video id="jmm-player-video" controls autoplay playsinline preload="metadata" referrerpolicy="no-referrer"></video>' +
            '<div class="jmm-player-hint" id="jmm-player-hint" hidden></div>' +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div class="jmm-overlay" id="jmm-push-ov" hidden>' +
        '<div class="jmm-push">' +
          '<div class="jmm-push-head">' +
            '<div><div class="jmm-push-title" id="jmm-push-title">Ark 离线推送</div><div class="jmm-push-desc">自动匹配演员文件夹，选择保存位置后推送</div></div>' +
            '<button type="button" class="jmm-x" data-act="close-push" title="关闭">✕</button>' +
          "</div>" +
          '<div class="jmm-push-body" id="jmm-push-body"></div>' +
          '<div class="jmm-push-foot">' +
            '<span class="jmm-push-status" id="jmm-push-status"></span>' +
            '<div class="jmm-foot-acts">' +
              '<button type="button" class="jmm-btn ghost" data-act="close-push">取消推送</button>' +
              '<button type="button" class="jmm-btn primary" data-act="push-submit">推送到此目录</button>' +
            "</div>" +
          "</div>" +
        "</div>" +
      "</div>" +
      '<div class="jmm-menu" id="jmm-menu" hidden></div>' +
      '<div class="jmm-toasts" id="jmm-toasts"></div>';
    bindUiEvents();
    return shadow;
  }

  function $(sel) { return shadow ? shadow.querySelector(sel) : null; }

  function toast(title, msg) {
    try {
      uiRoot();
      const box = $("#jmm-toasts");
      if (!box) return;
      const t = document.createElement("div");
      t.className = "jmm-toast";
      if (title) {
        const b = document.createElement("b");
        b.textContent = title;
        t.appendChild(b);
      }
      t.appendChild(document.createTextNode(String(msg || "")));
      box.appendChild(t);
      setTimeout(() => {
        t.style.transition = "opacity .25s ease,transform .25s ease";
        t.style.opacity = "0";
        t.style.transform = "translateY(4px)";
        setTimeout(() => { try { t.remove(); } catch (e) {} }, 280);
      }, 3400);
    } catch (e) {}
  }

  function openChooser(opts) {
    const s = uiRoot();
    const ov = s.querySelector("#jmm-chooser-ov");
    const list = s.querySelector("#jmm-chooser-list");
    s.querySelector("#jmm-chooser-title").textContent = opts.title || "匹配结果";
    s.querySelector("#jmm-chooser-desc").textContent = opts.desc || "";
    list.textContent = "";
    const rows = opts.rows || [];
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "jmm-empty";
      empty.textContent = "没有候选结果";
      list.appendChild(empty);
    }
    rows.forEach(row => {
      const item = document.createElement("div");
      item.className = "jmm-cand";
      const main = document.createElement("div");
      main.className = "jmm-cand-main";
      const name = document.createElement("div");
      name.className = "jmm-cand-name";
      name.textContent = row.name || "";
      name.title = row.name || "";
      const meta = document.createElement("div");
      meta.className = "jmm-cand-meta";
      meta.textContent = row.meta || "";
      meta.title = row.meta || "";
      main.appendChild(name);
      main.appendChild(meta);
      const acts = document.createElement("div");
      acts.className = "jmm-cand-acts";
      (row.actions || []).forEach(a => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "jmm-cand-btn" + (a.primary ? " primary" : "") + (a.danger ? " danger" : "");
        b.textContent = a.label;
        if (a.title) b.title = a.title;
        b.addEventListener("click", async ev => {
          ev.preventDefault();
          ev.stopPropagation();
          if (b.disabled) return;
          b.disabled = true;
          try { await a.onClick(); }
          catch (err) { toast("操作失败", errMsg(err)); }
          finally { b.disabled = false; }
        }, true);
        acts.appendChild(b);
      });
      item.appendChild(main);
      item.appendChild(acts);
      list.appendChild(item);
    });
    ov.hidden = false;
    chooserOpen = true;
  }

  function closeChooser() {
    const s = uiRoot();
    const ov = s.querySelector("#jmm-chooser-ov");
    if (ov) ov.hidden = true;
    chooserOpen = false;
  }

  function openActionMenu(x, y, title, entries) {
    try {
      const s = uiRoot();
      const el = s.querySelector("#jmm-menu");
      if (!el) return;
      el.textContent = "";
      if (title) {
        const h = document.createElement("div");
        h.className = "jmm-menu-title";
        h.textContent = title;
        h.title = title;
        el.appendChild(h);
      }
      (entries || []).forEach(en => {
        if (en.sep) {
          const sep = document.createElement("div");
          sep.className = "jmm-menu-sep";
          el.appendChild(sep);
          return;
        }
        const b = document.createElement("button");
        b.type = "button";
        b.className = "jmm-menu-item" + (en.danger ? " danger" : "");
        b.textContent = en.label;
        b.addEventListener("click", async ev => {
          ev.preventDefault();
          ev.stopPropagation();
          closeMenu();
          try { await en.onClick(); } catch (e) { toast("操作失败", errMsg(e)); }
        }, true);
        el.appendChild(b);
      });
      el.hidden = false;
      el.style.visibility = "hidden";
      el.style.left = "0px";
      el.style.top = "0px";
      const r = el.getBoundingClientRect();
      const left = Math.max(8, Math.min(Number(x) || 0, window.innerWidth - r.width - 8));
      const top = Math.max(8, Math.min(Number(y) || 0, window.innerHeight - r.height - 8));
      el.style.left = left + "px";
      el.style.top = top + "px";
      el.style.visibility = "visible";
      menuOpen = true;
    } catch (e) { warn("菜单打开失败", e); }
  }

  function closeMenu() {
    try {
      const s = shadow;
      const el = s && s.querySelector("#jmm-menu");
      if (el) el.hidden = true;
    } catch (e) {}
    menuOpen = false;
  }

  /* ============================================================
     Ark 离线推送
     ============================================================ */
  function parsePushLinks(text) {
    const out = [];
    String(text || "").split(/\s+/).forEach(raw => {
      const t = String(raw || "").trim();
      if (!t) return;
      if (!/^(magnet:|ed2k:|https?:\/\/)/i.test(t)) return;
      if (out.indexOf(t) < 0) out.push(t);
    });
    return out;
  }

  async function arkAuth(force) {
    const p = await arkEnsureProfile();
    if (!p) throw new Error("Ark 未连接：请到「JAV匹配设置 → Ark」检查地址和账号密码");
    const key = p.url + "|" + p.user + "|" + p.pass;
    if (!force && arkToken && arkTokenKey === key && Date.now() - arkTokenAt < 6 * 3600 * 1000) {
      return arkToken;
    }
    const r = await jsonRequest(p.url + "/api/auth/login", {
      method: "POST",
      timeout: 15000,
      headers: { "Content-Type": "application/json" },
      data: JSON.stringify({ username: p.user, password: p.pass })
    });
    const token = r.data && r.data.token;
    if (!r.ok || !token) {
      throw new Error((r.data && r.data.error) || "登录 Arkpan-push 失败，请检查账号密码");
    }
    arkToken = token;
    arkTokenAt = Date.now();
    arkTokenKey = key;
    return token;
  }

  async function arkMgmt(path, payload, timeout) {
    const p = await arkEnsureProfile();
    if (!p) throw new Error("Ark 未连接：请到「JAV匹配设置 → Ark」检查地址和账号密码");
    const send = token => jsonRequest(p.url + path, {
      method: "POST",
      timeout: timeout || 30000,
      headers: { "Content-Type": "application/json", "X-Auth-Token": token },
      data: JSON.stringify(payload || {})
    });
    let r = await send(await arkAuth());
    if (Number(r.status) === 401) r = await send(await arkAuth(true));
    const d = r.data || {};
    if (!r.ok || d.ok === false) {
      throw new Error(d.error || (r.status ? "HTTP " + r.status : (r.error || "请求失败")));
    }
    return d;
  }

  function closePushDialog() {
    try {
      const s = shadow;
      const ov = s && s.querySelector("#jmm-push-ov");
      if (ov) ov.hidden = true;
    } catch (e) {}
    cancelPushMatchRetry();
    pushMatchRetryRound = 0;
    pushOpen = false;
    pushOnDone = null;
  }

  let pushDirs = [];
  let pushCandidates = [];
  let pushDirsAt = 0;
  let pushMatchRetryTimer = null;
  let pushMatchRetryRound = 0;
  let pushActorList = [];
  let pushSelectedActor = "";
  let pushAutoDir = "";
  let pushSelectedAccountId = null;
  let pushMatchIdx = null;

  function cancelPushMatchRetry() {
    if (pushMatchRetryTimer) {
      clearTimeout(pushMatchRetryTimer);
      pushMatchRetryTimer = null;
    }
  }

  /* 索引还在后台构建时,不要逼用户先去后端搜索一次;
     每隔几秒自动重查一次,建好后直接把候选目录填回来。 */
  function schedulePushMatchRetry(code, autoFill) {
    cancelPushMatchRetry();
    if (!pushOpen || pushMatchRetryRound >= 45) return;
    pushMatchRetryRound += 1;
    pushMatchRetryTimer = setTimeout(() => {
      pushMatchRetryTimer = null;
      if (!pushOpen) return;
      const input = shadow && shadow.querySelector("#jmm-push-code");
      if (!input || String(input.value || "").trim() !== String(code || "").trim()) return;
      matchPushDir(code, autoFill, false, true);
    }, 4000);
  }

  function moveActorGlider() {
    const s = shadow;
    if (!s) return;
    const track = s.querySelector("#jmm-actor-track");
    const glider = s.querySelector("#jmm-actor-glider");
    if (!track || !glider) return;
    const btn = Array.prototype.find.call(
      track.querySelectorAll("[data-actor]"),
      el => el.dataset.actor === pushSelectedActor
    );
    if (!btn) {
      glider.style.opacity = "0";
      return;
    }
    glider.style.opacity = "1";
    glider.style.transform = "translate(" + btn.offsetLeft + "px," + btn.offsetTop + "px)";
    glider.style.width = btn.offsetWidth + "px";
    glider.style.height = btn.offsetHeight + "px";
  }

  function renderActorPicker() {
    const s = shadow;
    if (!s) return;
    const wrap = s.querySelector("#jmm-actor-pick");
    const track = s.querySelector("#jmm-actor-track");
    if (!wrap || !track) return;
    const list = pushActorList.slice(0, 30);
    if (list.length <= 1) {
      wrap.hidden = true;
      track.innerHTML = "";
      return;
    }
    wrap.hidden = false;
    track.innerHTML =
      '<span class="jmm-actor-glider" id="jmm-actor-glider"></span>' +
      list.map(name =>
        '<button type="button" class="jmm-actor-pill' + (name === pushSelectedActor ? " on" : "") +
          '" data-actor="' + esc(name) + '" title="' + esc(name) + '">' + esc(name) + "</button>"
      ).join("");
    track.querySelectorAll("[data-actor]").forEach(btn => {
      btn.addEventListener("click", () => selectPushActor(btn.dataset.actor));
    });
    if (typeof ResizeObserver === "function" && !track._jmmActorRO) {
      track._jmmActorRO = new ResizeObserver(() => moveActorGlider());
      track._jmmActorRO.observe(track);
    }
    requestAnimationFrame(moveActorGlider);
    setTimeout(moveActorGlider, 60);
  }

  function selectPushActor(name) {
    const value = String(name || "").trim();
    if (!value) return;
    pushSelectedActor = value;
    pushSelectedAccountId = null;
    updateActorChip(value);
    renderActorPicker();
    const s = shadow;
    const input = s && s.querySelector("#jmm-push-target");
    if (input && pushAutoDir && input.value.trim() === pushAutoDir) input.value = "";
    pushAutoDir = "";
    pushCandidates = [];
    renderPushCandidates([], "", false);
    const codeInput = s && s.querySelector("#jmm-push-code");
    matchPushDir(codeInput ? codeInput.value : "", true, false);
  }

  function updatePushSummary() {
    const s = shadow;
    if (!s) return;
    const target = s.querySelector("#jmm-push-target");
    const status = s.querySelector("#jmm-push-status");
    if (!status) return;
    const value = target ? target.value.trim() : "";
    let label = "";
    if (value) {
      const norm = normalizeDirPath(value);
      const chosen = (pushCandidates || []).find(c =>
        normalizeDirPath(c.dir) === norm &&
        (pushSelectedAccountId === null || c.accountId === pushSelectedAccountId)
      );
      label = chosen ? candidateLabel(chosen) : "";
    }
    status.textContent = value
      ? "将推送到：" + (label ? label + " · " : "") + value
      : "请选择保存位置（自动匹配或手动选择）";
  }

  function updatePushCodeChip() {
    const s = shadow;
    if (!s) return;
    const input = s.querySelector("#jmm-push-code");
    const chip = s.querySelector("#jmm-push-code-chip");
    if (input && chip) chip.textContent = input.value.trim().toUpperCase() || "-";
  }

  function updateActorChip(name) {
    const s = shadow;
    if (!s) return;
    const chip = s.querySelector("#jmm-push-actor-chip");
    if (chip) chip.textContent = String(name || "").trim() || "-";
  }

  function renderDirList(filter) {
    const s = shadow;
    if (!s) return;
    const list = s.querySelector("#jmm-dir-list");
    if (!list) return;
    const scoreOf = path => {
      const hit = pushCandidates.find(c => c.dir === path);
      return hit ? hit.score : 0;
    };
    const query = String(filter || "").trim().toLowerCase();
    const rows = pushDirs
      .filter(p => !query || p.toLowerCase().indexOf(query) >= 0)
      .sort((a, b) => scoreOf(b) - scoreOf(a) || String(a).localeCompare(String(b)))
      .slice(0, 300);
    if (!rows.length) {
      list.innerHTML = '<div class="jmm-dir-empty">没有匹配目录</div>';
      return;
    }
    list.innerHTML = rows.map(p =>
      '<button type="button" class="jmm-dir-item" data-dir="' + esc(p) + '">' + esc(p) +
        (scoreOf(p) ? ' <span class="jmm-dir-score">' + esc(String(scoreOf(p))) + "</span>" : "") +
      "</button>"
    ).join("");
    list.querySelectorAll("[data-dir]").forEach(btn => {
      btn.addEventListener("click", () => {
        const input = s.querySelector("#jmm-push-target");
        if (input) input.value = btn.dataset.dir || "";
        pushAutoDir = "";
        pushSelectedAccountId = null;
        const picker = s.querySelector("#jmm-dir-picker");
        if (picker) picker.hidden = true;
        updatePushSummary();
      });
    });
  }

  async function pushActorNames(code, idx) {
    const names = [];
    const add = name => {
      const text = String(name || "").trim();
      if (text && names.indexOf(text) < 0) names.push(text);
    };
    try { (pageActors() || []).forEach(add); } catch (e) {}
    if (idx && Array.isArray(idx.actors)) idx.actors.forEach(add);
    if (!names.length && code) {
      try {
        const r = await arkApi("/api/actor/by-code", { code: code }, 20000);
        if (r && Array.isArray(r.actors)) r.actors.forEach(add);
      } catch (e) {}
    }
    return names.slice(0, 30);
  }

  /* ============================================================
     演员文件夹匹配(本地再校验一遍)
     Ark 的 /api/actor/dirs 偶尔会给出一堆不相干的目录(长文件名、备份目录、
     名字只沾一点边的其它演员),所以客户端只认「目录名基本就是演员名」的候选
     ============================================================ */
  function actorKey(text) {
    let s = String(text || "");
    try { s = s.normalize("NFKC"); } catch (e) {}
    try { s = s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); } catch (e) { s = s.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff\u3040-\u30ff]/g, ""); }
    return s;
  }
  /* 最长公共子串长度:用来容忍繁简/异体(波多野结衣 / 波多野結衣) */
  function longestCommon(a, b) {
    if (!a || !b) return 0;
    let best = 0;
    let prev = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i += 1) {
      const row = new Array(b.length + 1).fill(0);
      for (let j = 1; j <= b.length; j += 1) {
        if (a.charAt(i - 1) === b.charAt(j - 1)) {
          row[j] = prev[j - 1] + 1;
          if (row[j] > best) best = row[j];
        }
      }
      prev = row;
    }
    return best;
  }
  function dirBaseName(dir) {
    const parts = String(dir || "").split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : "";
  }
  function normalizeDirPath(value) {
    const parts = [];
    String(value || "").replace(/\\/g, "/").split("/").forEach(raw => {
      const seg = String(raw || "").trim();
      if (!seg || seg === ".") return;
      if (parts.length && parts[parts.length - 1].toLowerCase() === seg.toLowerCase()) return;
      parts.push(seg);
    });
    return parts.join("/");
  }
  function actorDirKey(value) {
    const parts = normalizeDirPath(value).split("/").filter(Boolean);
    let i = 0;
    while (i < parts.length && parts[i].toLowerCase() === "zpool") i += 1;
    const rest = i < parts.length ? parts.slice(i) : parts;
    return rest.join("/").toLowerCase();
  }
  function dirDisplayRank(path) {
    const parts = normalizeDirPath(path).split("/").filter(Boolean);
    if (parts.length < 2) return 0;
    const root = parts[0].toLowerCase() === "zpool" ? 3 : 1;
    return root * 100 + Math.min(parts.length, 50);
  }
  function candidateLabel(c) {
    if (!c) return "";
    return String(c.driverLabel || c.driver_label || c.accountLabel || c.account_label || "").trim();
  }
  /* 目录名是否「就是这个演员」:允许少量装饰前后缀;长句/合集/备份名一律判否 */
  function actorNameHit(dir, name) {
    const base = dirBaseName(dir);
    // 明显是文件(带视频/压缩包后缀)或空目录名的不算演员文件夹
    if (!base || /\.(mp4|mkv|avi|mov|wmv|rmvb|ts|m2ts|iso|strm|jpg|jpeg|png|webp|zip|rar|7z|torrent)$/i.test(base)) return false;
    const b = actorKey(base);
    const n = actorKey(name);
    if (!b || !n || b.length < 2 || n.length < 2) return false;
    const short = b.length <= n.length ? b : n;
    const long = b.length <= n.length ? n : b;
    if (long.length - short.length > 6) return false;
    if (long.indexOf(short) >= 0) return true;
    return longestCommon(b, n) >= Math.max(3, Math.ceil(short.length * 0.6));
  }
  /* 命中强度:完全相同 > 目录名带后缀 > 目录名是简称 > 繁简/异体差异 */
  function actorNameRank(dir, name) {
    const b = actorKey(dirBaseName(dir));
    const n = actorKey(name);
    if (!b || !n) return 0;
    if (b === n) return 100;
    if (b.length >= n.length && b.indexOf(n) >= 0) return 96;
    if (n.length > b.length && n.indexOf(b) >= 0) return 92;
    return 86;
  }

  async function resolvePushTarget(code, force, retry, selectedActor) {
    const key = String(code || "").trim();
    const refresh = !!force;
    const empty = { dir: "", actor: "", actors: [], candidates: [], building: false };
    if (!key) return empty;
    const buildingOf = r => !!(r && ((r.tree && r.tree.building) ||
      (r.index && r.index.building) || r.building));
    let idx = null;
    // 自动重试只关心索引是否建好;没必要每 4 秒再把 /api/match 跑一遍。
    if (!retry) {
      // 切换演员时复用同一个番号的 /api/match 结果,只重新查演员目录,
      // 否则每次点演员都要再等一次 /api/match(可能十几秒)。
      if (!refresh && pushMatchIdx && pushMatchIdx.code === key) {
        idx = pushMatchIdx.value;
      } else {
        try { idx = await arkApi("/api/match", { code: key, root: "", refresh: refresh }, 20000); } catch (e) {}
        pushMatchIdx = { code: key, value: idx };
      }
    }
    const actors = await pushActorNames(key, idx);
    const targetActor = String(selectedActor || "").trim();
    const matchNames = targetActor ? [targetActor] : actors.slice(0, 8);
    let map = {};
    let actorRes = null;
    let building = false;
    if (matchNames.length) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const r = await arkApi("/api/actor/dirs", { names: matchNames, root: "", refresh: refresh }, 25000);
          actorRes = r || null;
          map = (r && r.map) || {};
          building = buildingOf(r);
          if (Object.keys(map).length || !building) break;
        } catch (e) {
          break;
        }
        if (attempt === 0) await sleep(2500);
      }
    }
    const rawCandidates = [];
    let dropped = 0;
    const pushRaw = (dir, actor, score, tag, meta) => {
      const value = normalizeDirPath(dir);
      const parts = value ? value.split("/").filter(Boolean) : [];
      if (parts.length < 2) return;
      const m = meta || {};
      let accountId = m.accountId;
      if (accountId === undefined || accountId === null || accountId === "") {
        accountId = null;
      } else {
        const n = Number(accountId);
        accountId = Number.isFinite(n) && n !== 0 ? n : null;
      }
      rawCandidates.push({
        dir: value,
        actor: String(actor || ""),
        score: Number(score) || 0,
        tag: String(tag || ""),
        accountId: accountId,
        accountLabel: String(m.accountLabel || "").trim(),
        driverLabel: String(m.driverLabel || m.accountLabel || "").trim()
      });
    };
    const idxMeta = new Map();
    if (idx && Array.isArray(idx.dir_items)) {
      idx.dir_items.forEach(it => {
        if (!it) return;
        const p = normalizeDirPath(it.path || it.dir || "");
        if (!p) return;
        const k = actorDirKey(p);
        if (!idxMeta.has(k)) idxMeta.set(k, []);
        idxMeta.get(k).push({
          accountId: it.account_id !== undefined ? it.account_id : it.accountId,
          accountLabel: it.account_label || it.accountLabel || "",
          driverLabel: it.driver_label || it.driverLabel || it.account_label || it.accountLabel || ""
        });
      });
    }
    const defaultIdxMeta = {
      accountId: idx && idx.account_id !== undefined ? idx.account_id : (idx && idx.accountId),
      accountLabel: (idx && (idx.account_label || idx.accountLabel)) || "",
      driverLabel: (idx && (idx.driver_label || idx.driverLabel)) || ""
    };
    const pushIdxDir = (dir, actor, score, tag) => {
      const metas = idxMeta.get(actorDirKey(dir));
      if (metas && metas.length) metas.forEach(m => pushRaw(dir, actor, score, tag, m));
      else pushRaw(dir, actor, score, tag, defaultIdxMeta);
    };
    const metaByNameKey = new Map();
    if (actorRes && Array.isArray(actorRes.candidates)) {
      actorRes.candidates.forEach(it => {
        if (!it) return;
        const name = String(it.name || "").trim();
        const p = normalizeDirPath(it.path || it.dir || "");
        if (!name || !p) return;
        const k = name + "|" + actorDirKey(p);
        if (!metaByNameKey.has(k)) metaByNameKey.set(k, []);
        metaByNameKey.get(k).push({
          accountId: it.account_id !== undefined ? it.account_id : it.accountId,
          accountLabel: it.account_label || it.accountLabel || "",
          driverLabel: it.driver_label || it.driverLabel || it.account_label || it.accountLabel || ""
        });
      });
    }
    const defaultActorMeta = {
      accountId: actorRes && (actorRes.account_id !== undefined ? actorRes.account_id : actorRes.accountId),
      accountLabel: (actorRes && (actorRes.account_label || actorRes.accountLabel)) || "",
      driverLabel: (actorRes && (actorRes.driver_label || actorRes.driverLabel)) || ""
    };
    const names = matchNames;
    const primaryKey = actorKey(targetActor || (idx && idx.actor) || actors[0] || "");
    const codeKey = actorKey(key);
    const pathHasCode = dir => !!codeKey && codeKey.length >= 4 && actorKey(dir).indexOf(codeKey) >= 0;
    const hit = dir => !!dir && names.some(name => actorNameHit(dir, name));
    const bestRank = dir => {
      let rank = 0;
      names.forEach(name => {
        if (actorNameHit(dir, name)) rank = Math.max(rank, actorNameRank(dir, name));
      });
      return rank;
    };
    if (idx) {
      if (idx.dir && (!targetActor || hit(idx.dir))) pushIdxDir(idx.dir, idx.actor, 100, "索引");
      else if (idx.dir) dropped += 1;
      if (Array.isArray(idx.dirs)) {
        idx.dirs.forEach(dir => {
          if (targetActor && !hit(dir)) { dropped += 1; return; }
          if (pathHasCode(dir) || hit(dir)) pushIdxDir(dir, "", 90, "索引");
          else dropped += 1;
        });
      }
    }
    Object.keys(map).forEach(name => {
      if (targetActor && name !== targetActor) {
        dropped += (map[name] || []).length;
        return;
      }
      (map[name] || []).forEach(dir => {
        // 目录名对不上演员名(备份目录、长文件名、别的演员)一律不显示
        if (!hit(dir)) { dropped += 1; return; }
        let rank = bestRank(dir) || 80;
        // 本片主演的目录排在前面;同片多演员的其它人目录保留但降权
        if (!primaryKey || actorNameHit(dir, primaryKey)) rank = Math.max(rank, 95);
        else rank = Math.min(rank, 70);
        const metas = metaByNameKey.get(name + "|" + actorDirKey(dir));
        if (metas && metas.length) metas.forEach(m => pushRaw(dir, name, rank, "演员", m));
        else pushRaw(dir, name, rank, "演员", defaultActorMeta);
      });
    });
    const groups = new Map();
    rawCandidates.forEach(item => {
      const k = actorDirKey(item.dir);
      if (!k) return;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(item);
    });
    const buildCandidate = (items, dir, accountId) => {
      const sorted = items.slice().sort((a, b) =>
        (Number(b.score) - Number(a.score)) ||
        ((b.driverLabel ? 1 : 0) - (a.driverLabel ? 1 : 0)) ||
        ((b.actor ? 1 : 0) - (a.actor ? 1 : 0))
      );
      const best = sorted[0] || {};
      let actor = "";
      let accountLabel = "";
      let driverLabel = "";
      items.forEach(x => {
        if (!actor && x.actor) actor = x.actor;
        if (!accountLabel && x.accountLabel) accountLabel = x.accountLabel;
        if (!driverLabel && x.driverLabel) driverLabel = x.driverLabel;
      });
      return {
        dir: dir,
        actor: actor || best.actor || "",
        score: Number(best.score) || 0,
        tag: best.tag || "匹配",
        accountId: accountId,
        accountLabel: accountLabel || best.accountLabel || "",
        driverLabel: driverLabel || best.driverLabel || ""
      };
    };
    const candidates = [];
    groups.forEach(items => {
      const dir = items.slice().sort((a, b) =>
        dirDisplayRank(b.dir) - dirDisplayRank(a.dir) ||
        String(a.dir).localeCompare(String(b.dir))
      )[0].dir;
      const byAid = new Map();
      const unknown = [];
      items.forEach(item => {
        if (item.accountId === null) {
          unknown.push(item);
        } else {
          const k = String(item.accountId);
          if (!byAid.has(k)) byAid.set(k, []);
          byAid.get(k).push(item);
        }
      });
      if (!byAid.size) {
        candidates.push(buildCandidate(unknown, dir, null));
      } else if (byAid.size === 1) {
        const entry = byAid.entries().next().value;
        candidates.push(buildCandidate(entry[1].concat(unknown), dir, Number(entry[0])));
      } else {
        byAid.forEach((arr, k) => candidates.push(buildCandidate(arr, dir, Number(k))));
      }
    });
    candidates.sort((a, b) => Number(b.score) - Number(a.score));
    return {
      dir: candidates.length ? candidates[0].dir : "",
      actor: (candidates[0] && candidates[0].actor) || (idx && idx.actor) || actors[0] || "",
      actors: actors,
      selected: targetActor,
      candidates: candidates,
      dropped: dropped,
      building: building
    };
  }

  function renderPushCandidates(candidates, selectedDir, allowFill, selectedAccountId) {
    const s = shadow;
    if (!s) return;
    const box = s.querySelector("#jmm-push-cands");
    if (!box) return;
    const list = (candidates || []).slice(0, 12);
    if (!list.length) {
      box.innerHTML = "";
      return;
    }
    const chosen = allowFill === false ? "" : normalizeDirPath(selectedDir || "");
    const chosenAid = selectedAccountId === undefined || selectedAccountId === null ||
      selectedAccountId === "" || Number(selectedAccountId) === 0
      ? null : Number(selectedAccountId);
    box.innerHTML = list.map(c => {
      const on = !!chosen && normalizeDirPath(c.dir) === chosen &&
        (chosenAid === null ||
          (c.accountId !== null && c.accountId !== undefined && Number(c.accountId) === chosenAid));
      const tag = c.tag || "匹配";
      const driver = candidateLabel(c);
      const aidAttr = c.accountId === null || c.accountId === undefined ? "" : String(c.accountId);
      return '<label class="jmm-push-cand' + (on ? " on" : "") + '">' +
        '<input type="radio" name="jmm-push-cand" value="' + esc(c.dir) + '" data-account-id="' + esc(aidAttr) + '"' + (on ? " checked" : "") + ">" +
        (driver ? '<span class="jmm-push-cand-driver" title="' + esc(driver) + '">' + esc(driver) + "</span>" : "") +
        '<span class="jmm-push-cand-path" title="' + esc(c.dir) + '">' + esc(c.dir) + "</span>" +
        (c.actor ? '<span class="jmm-push-cand-actor">' + esc(c.actor) + "</span>" : "") +
        '<span class="jmm-push-cand-score' + (tag === "索引" ? " index" : "") + '">' + esc(tag) + " " + esc(String(c.score || 0)) + "</span>" +
      "</label>";
    }).join("");
    box.querySelectorAll(".jmm-push-cand input").forEach(radio => {
      radio.addEventListener("change", () => {
        const input = s.querySelector("#jmm-push-target");
        const rawAid = String(radio.dataset.accountId || "");
        let aid = null;
        if (rawAid !== "") {
          const n = Number(rawAid);
          if (Number.isFinite(n) && n !== 0) aid = n;
        }
        pushSelectedAccountId = aid;
        if (input) {
          input.value = radio.value;
          pushAutoDir = "";
        }
        box.querySelectorAll(".jmm-push-cand").forEach(row => row.classList.remove("on"));
        const row = radio.closest(".jmm-push-cand");
        if (row) row.classList.add("on");
        updatePushSummary();
      });
    });
  }

  async function matchPushDir(code, autoFill, force, retry) {
    const s = shadow;
    if (!s) return;
    const allowFill = autoFill !== false;
    const match = s.querySelector("#jmm-push-match");
    if (!match) return;
    if (!retry) {
      cancelPushMatchRetry();
      pushMatchRetryRound = 0;
    }
    const key = String(code || "").trim();
    if (!key) {
      pushSelectedAccountId = null;
      match.className = "jmm-push-match warn";
      match.textContent = "未识别到番号：请先填写番号，或手动选择保存位置。";
      renderPushCandidates([], "", false);
      return;
    }
    if (!retry) {
      match.className = "jmm-push-match";
      match.textContent = "正在匹配演员文件夹（Ark 索引 + 演员名 + 目录树）…";
    }
    try {
      const res = await resolvePushTarget(key, !!force, !!retry, pushSelectedActor);
      let discoveredActor = false;
      let actorsChanged = false;
      if (Array.isArray(res.actors) && res.actors.length) {
        const merged = pushActorList.slice();
        res.actors.forEach(name => { if (merged.indexOf(name) < 0) merged.push(name); });
        if (merged.length !== pushActorList.length) {
          pushActorList = merged;
          actorsChanged = true;
        }
        if (!pushSelectedActor) {
          pushSelectedActor = pushActorList[0] || "";
          discoveredActor = !!pushSelectedActor;
          actorsChanged = actorsChanged || discoveredActor;
        }
        if (actorsChanged) renderActorPicker();
      }
      const dropTip = res.dropped ? "（已过滤 " + res.dropped + " 个不相关目录）" : "";
      pushCandidates = res.candidates;
      res.candidates.forEach(c => { if (pushDirs.indexOf(c.dir) < 0) pushDirs.push(c.dir); });
      const displayActor = pushSelectedActor || (res.actors && res.actors[0]) || res.actor;
      if (displayActor) updateActorChip(displayActor);
      const topCandidate = res.candidates.find(c => c.dir === res.dir) || res.candidates[0] || null;
      const targetInput = s.querySelector("#jmm-push-target");
      const autoFillNow = !!res.dir && allowFill && !!targetInput &&
        (!targetInput.value.trim() || (pushAutoDir && targetInput.value.trim() === pushAutoDir));
      if (autoFillNow) {
        targetInput.value = res.dir;
        pushAutoDir = res.dir;
        pushSelectedAccountId = topCandidate ? topCandidate.accountId : null;
      } else if (!res.dir) {
        pushSelectedAccountId = null;
      }
      renderPushCandidates(res.candidates, res.dir, allowFill, pushSelectedAccountId);
      const filter = s.querySelector("#jmm-dir-filter");
      if (pushDirs.length) renderDirList(filter ? filter.value : "");
      const actorLabel = pushSelectedActor ? "「" + pushSelectedActor + "」" : "";
      const multiTip = pushActorList.length > 1 ? "，可点上方其他演员切换" : "";
      if (discoveredActor && !retry) {
        // 页面没抓到演员、靠后端番号接口才发现演员时,默认重新只匹配第一个演员。
        setTimeout(() => { if (pushOpen) matchPushDir(key, allowFill, false, true); }, 0);
      }
      if (res.dir) {
        cancelPushMatchRetry();
        pushMatchRetryRound = 0;
        match.className = "jmm-push-match ok";
        match.textContent = "已匹配" + actorLabel + " " + res.candidates.length + " 个候选文件夹" + dropTip + "，请选择保存位置：";
        updatePushSummary();
      } else if (res.building) {
        pushSelectedAccountId = null;
        match.className = "jmm-push-match warn";
        match.textContent = "演员索引正在后台构建，完成后会自动重试（首次可能需要 1-3 分钟）；也可手动选择保存位置。";
        renderPushCandidates([], "", false);
        schedulePushMatchRetry(key, allowFill);
      } else {
        cancelPushMatchRetry();
        pushMatchRetryRound = 0;
        pushSelectedAccountId = null;
        match.className = "jmm-push-match warn";
        match.textContent = "没找到" + (actorLabel || "与演员名匹配的") + "文件夹" + dropTip + multiTip +
          "：可点按「手动选择文件夹」指定保存位置。";
        renderPushCandidates([], "", false);
      }
    } catch (e) {
      cancelPushMatchRetry();
      match.className = "jmm-push-match warn";
      match.textContent = "演员文件夹匹配失败：" + errMsg(e) + "（可手动选择）";
    }
  }

  async function submitPushLink(link, code, target, options, fileName, accountId) {
    const codeText = String(code || "").trim();
    const enteredName = String(fileName || "").trim();
    // 后端用 file_name 推断番号并做整理/匹配：保留含番号的自定义名，不含番号时回退到番号，避免整理失效。
    const safeFileName = enteredName && (!codeText || enteredName.toUpperCase().indexOf(codeText.toUpperCase()) >= 0)
      ? enteredName
      : (codeText || enteredName);
    const payload = {
      urls: [link],
      target_path: target,
      file_name: safeFileName,
      organize: options.organize !== false,
      organize_opts: {
        cleanup: options.cleanup !== false,
        rename: options.organize !== false,
        keep_code_folder: !!options.keepCode,
        auto_generate: options.autoGenerate !== false,
        min_size: 150
      }
    };
    if (accountId !== null && accountId !== undefined && accountId !== "") {
      const aid = Number(accountId);
      if (Number.isFinite(aid) && (aid === -1 || aid > 0)) payload.account_id = aid;
    }
    return arkMgmt("/api/litepan/offline", payload, 90000);
  }

  function openPushDialog(opts) {
    opts = opts || {};
    if (!arkReady()) {
      toast("Ark 推送", "请先在设置 → Ark 页填写地址和账号密码");
      return;
    }
    pushOnDone = typeof opts.onDone === "function" ? opts.onDone : null;
    const s = uiRoot();
    const ov = s.querySelector("#jmm-push-ov");
    const body = s.querySelector("#jmm-push-body");
    if (!ov || !body) return;

    let code = String(opts.code || "").trim();
    if (!code) {
      try { code = detailInfo().code || ""; } catch (e) {}
    }
    let actorsOnPage = [];
    try { actorsOnPage = pageActors() || []; } catch (e) {}
    let actor = actorsOnPage[0] || "";
    pushActorList = actorsOnPage.slice();
    pushSelectedActor = actor;
    pushAutoDir = "";
    pushSelectedAccountId = null;
    pushMatchIdx = null;
    const links = Array.isArray(opts.links) ? opts.links.filter(Boolean) : (opts.link ? [opts.link] : []);

    s.querySelector("#jmm-push-title").textContent = "Ark离线推送 · 选择保存位置";
    const pushStatusEl = s.querySelector("#jmm-push-status");
    if (pushStatusEl) { pushStatusEl.className = "jmm-push-status"; pushStatusEl.textContent = ""; }
    body.innerHTML =
      '<div class="jmm-push-chips">' +
        '<span class="jmm-push-chip"><b>番号</b><span id="jmm-push-code-chip">' + esc(code || "-") + "</span></span>" +
        '<span class="jmm-push-chip"><b>演员</b><span id="jmm-push-actor-chip">' + esc(actor || "-") + "</span></span>" +
      "</div>" +
      '<div class="jmm-actor-pick" id="jmm-actor-pick" hidden>' +
        '<span class="jmm-actor-pick-label">演员</span>' +
        '<div class="jmm-actor-track" id="jmm-actor-track"></div>' +
      "</div>" +
      '<div class="jmm-grid2">' +
        '<label class="jmm-field"><span class="jmm-label">番号</span><input id="jmm-push-code" value="' + esc(code) + '" placeholder="ABC-123"></label>' +
        '<label class="jmm-field"><span class="jmm-label">保存文件名</span><input id="jmm-push-name" value="' + esc(code) + '" placeholder="留空则用番号"></label>' +
      "</div>" +
      '<label class="jmm-field"><span class="jmm-label">链接</span>' +
        '<textarea class="jmm-textarea" id="jmm-push-links" placeholder="magnet:?xt=... 或 ed2k://...，每行一条">' + esc(links.join("\n")) + "</textarea>" +
        "<small>支持 magnet / ed2k / 115 分享链接，每行一条。</small>" +
      "</label>" +
      '<div class="jmm-push-sec">' +
        '<div class="jmm-push-sec-title">① 自动匹配文件夹 <span class="jmm-push-sec-sub">索引番号 + 演员名 · 评分</span></div>' +
        '<div class="jmm-push-match" id="jmm-push-match">正在匹配演员文件夹…</div>' +
        '<div class="jmm-push-cands" id="jmm-push-cands"></div>' +
        '<div class="jmm-push-target-row"><button type="button" class="jmm-btn small" data-act="refresh-match">🔄 刷新匹配</button><span class="jmm-hint">缓存里没有新建文件夹时点这里</span></div>' +
      "</div>" +
      '<div class="jmm-push-sec">' +
        '<div class="jmm-push-sec-title">② 保存位置</div>' +
        '<label class="jmm-field" style="margin:0"><span class="jmm-label">目标目录</span><input id="jmm-push-target" placeholder="留空则等待自动匹配"></label>' +
        '<div class="jmm-push-target-row">' +
          '<button type="button" class="jmm-btn small" data-act="pick-dir">📁 手动选择文件夹</button>' +
          '<span class="jmm-hint" id="jmm-push-pick-hint"></span>' +
        "</div>" +
        '<div class="jmm-dir-picker" id="jmm-dir-picker" hidden>' +
          '<input id="jmm-dir-filter" placeholder="搜索目录…">' +
          '<div class="jmm-dir-list" id="jmm-dir-list"></div>' +
        "</div>" +
      "</div>" +
      '<div class="jmm-push-sec">' +
        '<div class="jmm-push-sec-title">③ 下载完成后自动处理</div>' +
        '<label class="jmm-opt"><input type="checkbox" id="jmm-push-organize" checked><span><strong>整理改名</strong><small>离线完成后由 Ark 助手自动执行，与 115 离线整理同引擎。</small></span></label>' +
        '<label class="jmm-opt"><input type="checkbox" id="jmm-push-cleanup" checked><span><strong>清理垃圾</strong><small>广告图 / 无番号图 / 广告文件 / 过小视频，与 115 同规则。</small></span></label>' +
        '<label class="jmm-opt"><input type="checkbox" id="jmm-push-keepcode"><span><strong>保留番号文件夹</strong><small>关闭则整理后文件平铺进所选目录，下载残留的番号文件夹自动删除。</small></span></label>' +
        '<label class="jmm-opt"><input type="checkbox" id="jmm-push-generate" checked><span><strong>自动生成 STRM</strong><small>离线完成后自动整理并写 .strm，无需再到「待生成」页手动生成。</small></span></label>' +
      "</div>" +
      '<div class="jmm-hint">多条链接会依次提交；目标目录为必填，可自动匹配或手动选择。</div>';

    pushCandidates = [];
    ov.hidden = false;
    pushOpen = true;
    cancelPushMatchRetry();
    pushMatchRetryRound = 0;
    renderActorPicker();

    const opt = opts.options || {};
    const setChk = (sel, val, def) => {
      const el = s.querySelector(sel);
      if (el) el.checked = val === undefined ? def : !!val;
    };
    setChk("#jmm-push-organize", opt.organize, true);
    setChk("#jmm-push-cleanup", opt.cleanup, true);
    setChk("#jmm-push-keepcode", opt.keepCode, false);
    setChk("#jmm-push-generate", opt.autoGenerate, true);
    const syncPushOptionState = () => {
      const org = s.querySelector("#jmm-push-organize");
      const on = !org || org.checked;
      ["#jmm-push-cleanup", "#jmm-push-keepcode"].forEach(sel => {
        const el = s.querySelector(sel);
        if (!el) return;
        el.disabled = !on;
        const row = el.closest(".jmm-opt");
        if (row) row.style.opacity = on ? "" : ".55";
      });
    };
    const orgBox = s.querySelector("#jmm-push-organize");
    if (orgBox) orgBox.addEventListener("change", syncPushOptionState);
    syncPushOptionState();
    const primary = s.querySelector('[data-act="push-submit"]');
    if (primary) {
      primary.dataset.act = "push-submit";
      primary.textContent = "推送到此目录";
    }
    const desc = s.querySelector(".jmm-push-desc");
    if (desc) desc.textContent = "自动匹配演员文件夹，选择保存位置后推送";

    const codeInput = s.querySelector("#jmm-push-code");
    if (codeInput) {
      codeInput.addEventListener("input", updatePushCodeChip);
      codeInput.addEventListener("change", () => matchPushDir(codeInput.value));
    }
    const targetInput = s.querySelector("#jmm-push-target");
    if (targetInput) {
      targetInput.addEventListener("input", () => {
        const value = targetInput.value.trim();
        if (pushAutoDir && value !== pushAutoDir) pushAutoDir = "";
        const norm = normalizeDirPath(value);
        const matched = (pushCandidates || []).find(c =>
          normalizeDirPath(c.dir) === norm &&
          (pushSelectedAccountId === null || c.accountId === pushSelectedAccountId)
        );
        if (!matched) pushSelectedAccountId = null;
        updatePushSummary();
      });
    }
    const pickBtn = s.querySelector('[data-act="pick-dir"]');
    if (pickBtn) {
      pickBtn.addEventListener("click", () => {
        const picker = s.querySelector("#jmm-dir-picker");
        if (!picker) return;
        if (Date.now() - pushDirsAt > 60000) loadPushDirs(true);
        picker.hidden = !picker.hidden;
        if (!picker.hidden) {
          const filter = s.querySelector("#jmm-dir-filter");
          if (filter) filter.focus();
        }
      });
    }
    const filter = s.querySelector("#jmm-dir-filter");
    if (filter) filter.addEventListener("input", () => renderDirList(filter.value));
    const refreshBtn = s.querySelector('[data-act="refresh-match"]');
    if (refreshBtn) {
      refreshBtn.addEventListener("click", () => {
        const codeInput = s.querySelector("#jmm-push-code");
        matchPushDir(codeInput ? codeInput.value : code, true, true);
        loadPushDirs(true);
      });
    }

    updatePushSummary();
    loadPushDirs();
    matchPushDir(code, opts.autoFill !== false);
  }

  async function loadPushDirs(force) {
    const s = shadow;
    if (!s) return;
    try {
      const d = await arkMgmt("/api/litepan/dirs", { depth: 3, refresh: !!force }, 30000);
      pushDirs = (Array.isArray(d.dirs) ? d.dirs : [])
        .map(x => String((x && x.path) || ""))
        .filter(Boolean);
      pushDirsAt = Date.now();
      const hint = s.querySelector("#jmm-push-pick-hint");
      if (hint) hint.textContent = pushDirs.length ? "共 " + pushDirs.length + " 个目录" : "目录树为空，可直接输入路径";
      renderDirList("");
    } catch (e) {
      pushDirs = [];
      const hint = s.querySelector("#jmm-push-pick-hint");
      if (hint) hint.textContent = "目录加载失败，可直接输入路径";
    }
  }

  async function submitPush() {
    const s = shadow;
    if (!s) return;
    const get = sel => s.querySelector(sel);
    const status = get("#jmm-push-status");
    const links = parsePushLinks(get("#jmm-push-links") ? get("#jmm-push-links").value : "");
    if (!links.length) {
      if (status) status.textContent = "请先粘贴至少一条 magnet / ed2k 链接";
      return;
    }
    const target = String(get("#jmm-push-target") ? get("#jmm-push-target").value : "").trim();
    if (!target) {
      if (status) status.textContent = "请先选择保存位置（自动匹配或手动选择）";
      return;
    }
    const code = String(get("#jmm-push-code") ? get("#jmm-push-code").value : "").trim().toUpperCase();
    const name = String(get("#jmm-push-name") ? get("#jmm-push-name").value : "").trim() || code;
    const organize = !!(get("#jmm-push-organize") && get("#jmm-push-organize").checked);
    const cleanup = organize && !!(get("#jmm-push-cleanup") && get("#jmm-push-cleanup").checked);
    const keepCode = organize && !!(get("#jmm-push-keepcode") && get("#jmm-push-keepcode").checked);
    const autoGenerate = !!(get("#jmm-push-generate") && get("#jmm-push-generate").checked);
    const btn = s.querySelector('[data-act="push-submit"]');
    if (btn) btn.disabled = true;

    let ok = 0;
    let fail = 0;
    let lastErr = "";
    if (status) {
      status.className = "jmm-push-status";
      status.textContent = "";
    }
    const options = { organize: organize, cleanup: cleanup, keepCode: keepCode, autoGenerate: autoGenerate };
    try {
      for (let i = 0; i < links.length; i += 1) {
        if (status) status.textContent = "正在提交 " + (i + 1) + "/" + links.length + "…";
        try {
          await submitPushLink(links[i], code, target, options, name, pushSelectedAccountId);
          ok += 1;
        } catch (e) {
          fail += 1;
          lastErr = errMsg(e);
          if (status) status.textContent = "第 " + (i + 1) + " 条推送失败：" + lastErr;
        }
      }
      let allOk = false;
      if (ok && fail) {
        if (status) {
          status.className = "jmm-push-status err";
          status.textContent = "推送部分失败：成功 " + ok + " 条，失败 " + fail + " 条" + (lastErr ? " · " + lastErr : "");
        }
        toast("Ark 推送部分失败", "成功 " + ok + " 条，失败 " + fail + " 条");
      } else if (ok) {
        allOk = true;
        if (status) {
          status.className = "jmm-push-status ok";
          status.textContent = "推送成功：已提交 " + ok + " 条，容器正在后台处理";
        }
        toast("Ark 推送成功", "已提交 " + ok + " 条，容器正在后台处理");
      } else {
        if (status) {
          status.className = "jmm-push-status err";
          status.textContent = "推送失败：" + (lastErr || ("提交失败 " + fail + " 条"));
        }
        toast("Ark 推送失败", lastErr || ("提交失败 " + fail + " 条"));
      }
      const cb = pushOnDone;
      pushOnDone = null;
      if (cb) {
        if (allOk) await sleep(700);
        closePushDialog();
        cb(allOk);
      } else if (allOk) {
        await sleep(700);
        closePushDialog();
      }
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  /* 元素对用户是否真的可见(自身 display/visibility + 祖先是否被 hidden/display:none)
     别的磁力脚本常把站内原生 <a href="magnet:"> 藏起来(display:none / 1px 隐藏),
     以前把「Ark离线」贴在隐藏链接后面,按钮就一起被藏住了 */
  function isVisibleEl(el) {
    try {
      if (!el || el.nodeType !== 1 || !el.isConnected) return false;
      if (el.closest("[hidden]")) return false;
      const cs = getComputedStyle(el);
      if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.visibility === "collapse")) return false;
      if (typeof el.getClientRects === "function" && el.getClientRects().length) return true;
      return !!(el.offsetWidth || el.offsetHeight);
    } catch (e) { return true; }
  }

  /* 磁链卡片的行容器 / 行内「操作按钮组」:兼容本站原生表格、JavDB 新版卡片,
     以及老司机 pro / 磁力助手的 .laosiji-native-magnet-row + .mag-btn-group 结构 */
  const ARK_ROW_SEL = "tr, li, .item, .magnet-item, .magnet-card, .magnet-list-item, .magnet-name, " +
    ".magnet-row, .magnet-actions, .laosiji-native-magnet-row, .jav-nong-wrapper";
  const ARK_ROW_UP_SEL = ".magnet-item, .magnet-card, .magnet-list-item, .item, .magnet-row, " +
    ".laosiji-native-magnet-row, li, tr";
  const ARK_ACTION_SEL = [
    ".laosiji-native-magnet-actions", ".magnet-actions", ".magnet-item-actions", ".magnet-row-actions",
    ".mag-btn-group", "td.text-center"
  ];

  /* 找一个「真的能被看到」的落点;找不到就返回 false,让调用方下次扫描重试 */
  function placeArkOffline(b, row, host) {
    // 1) 优先并进卡片自己的操作按钮组(和其它脚本的 复制/验车/115 排在一起)
    try {
      for (let s = 0; s < ARK_ACTION_SEL.length; s += 1) {
        const sel = ARK_ACTION_SEL[s];
        // td.text-center 太泛:只有确实装着磁链的那一格才算操作格
        const generic = sel.indexOf("td.") === 0;
        const list = row.querySelectorAll(sel);
        for (let i = 0; i < list.length; i += 1) {
          const box = list[i];
          if (!box || box === b || !isVisibleEl(box)) continue;
          if (generic) {
            let hasMagnet = false;
            try {
              hasMagnet = !!box.querySelector('a[href^="magnet:"], a[href*="magnet:?xt="], [data-magnet], [data-clipboard-text^="magnet:"]');
            } catch (e) {}
            if (!hasMagnet) continue;
          }
          b.classList.remove("jmm-ark-offline-corner");
          box.appendChild(b);
          if (isVisibleEl(b)) return true;
        }
      }
    } catch (e) {}
    // 2) 卡片右上角(与标题同一行)—— 只给真正的单张磁链卡片用
    try {
      const rr = row && row.getBoundingClientRect ? row.getBoundingClientRect() : null;
      const nested = !!(row && row.querySelector && row.querySelector(".magnet-item, .magnet-card, .magnet-row, .laosiji-native-magnet-row, tr"));
      if (row && row !== host && row.tagName !== "TR" && !nested && rr &&
          rr.height >= 64 && rr.height <= 340 && rr.width >= 200 && rr.width <= 760 && isVisibleEl(row)) {
        const cs = getComputedStyle(row);
        if (cs.position === "static") row.style.setProperty("position", "relative", "important");
        b.classList.add("jmm-ark-offline-corner");
        row.appendChild(b);
        if (isVisibleEl(b)) return true;
      }
    } catch (e) {}
    // 3) 贴在「可见的」磁链链接 / 复制按钮后面
    let anchor = null;
    try {
      const links = row.querySelectorAll('a[href^="magnet:"], a[href*="magnet:?xt="]');
      for (let i = 0; i < links.length; i += 1) {
        if (isVisibleEl(links[i])) { anchor = links[i]; break; }
      }
      if (!anchor) {
        const holders = row.querySelectorAll("[data-magnet], [data-clipboard-text], [data-clipboard]");
        for (let i = 0; i < holders.length; i += 1) {
          if (isVisibleEl(holders[i])) { anchor = holders[i]; break; }
        }
      }
    } catch (e) {}
    if (!anchor && isVisibleEl(host)) anchor = host;
    if (anchor) {
      b.classList.remove("jmm-ark-offline-corner");
      try { anchor.insertAdjacentElement("afterend", b); } catch (e) {}
      if (isVisibleEl(b)) return true;
      // 贴在隐藏元素后面时,退到它最近的可见父容器
      try {
        let p = anchor.parentElement;
        while (p && p !== row && !isVisibleEl(p)) p = p.parentElement;
        if (p) {
          p.appendChild(b);
          if (isVisibleEl(b)) return true;
        }
      } catch (e) {}
    }
    return false;
  }

  /* 元素里是否还混着"别的"磁链:用来判断它是单张磁链卡片,还是整块列表/整个页面容器 */
  function hasOtherMagnet(el, magnet) {
    if (!el || !el.querySelectorAll) return false;
    try {
      const list = el.querySelectorAll('a[href^="magnet:"], a[href*="magnet:?xt="], [data-clipboard-text^="magnet:"], [data-clipboard^="magnet:"], [data-magnet^="magnet:"], [data-url^="magnet:"]');
      for (let i = 0; i < list.length; i += 1) {
        const e = list[i];
        const m = String(e.getAttribute("href") || e.getAttribute("data-clipboard-text") || e.getAttribute("data-clipboard") ||
          e.getAttribute("data-magnet") || e.getAttribute("data-url") || "").trim();
        if (m && magnetKey(m) !== magnetKey(magnet)) return true;
      }
    } catch (e) {}
    return false;
  }

  /* 行容器里混着多条磁链时,从锚点往上收到「只属于这一条磁链」的最小卡片
     否则「右上角」落点会挂到整个列表/标签页面板上,切换子页面后按钮就飘在页面上方 */
  function narrowMagnetRow(row, host, magnet) {
    if (!row || !host || !hasOtherMagnet(row, magnet)) return row;
    let cur = host;
    while (cur && cur.parentElement && cur !== row) {
      const p = cur.parentElement;
      if (!p || p === document.body || p === document.documentElement) break;
      if (hasOtherMagnet(p, magnet)) break;
      cur = p;
    }
    return cur || row;
  }

  /* 比较用的磁链指纹:同一条种子即使 dn= 参数不同也算同一条,避免每次扫描都删了重建 */
  function magnetKey(m) {
    const s = String(m || "").trim();
    const h = s.match(/btih:([a-z0-9]+)/i);
    if (h) return "btih:" + h[1].toLowerCase();
    return s;
  }

  /* 清掉失效按钮:切到没有磁链的子页面、或别的脚本重绘后磁链没了,按钮不能留在页面上 */
  function pruneArkOffline(live) {
    try {
      document.querySelectorAll(".jmm-ark-offline").forEach(b => {
        if (!b.isConnected) return;
        const m = magnetKey(b.dataset.jmmMagnet);
        if (!live || !m || !live.has(m)) {
          try { b.remove(); } catch (e) {}
        }
      });
    } catch (e) {}
  }

  function scanMagnetButtons() {
    if (!CONFIG || !CONFIG.ark) return;
    if (!arkPushEnabled()) { pruneArkOffline(null); return; }
    let count = 0;
    const doneRows = new Set();
    const cands = [];
    const collect = (host, magnet) => {
      magnet = String(magnet || "").trim();
      if (!host || !host.isConnected || !magnet || magnet.indexOf("magnet:") !== 0) return;
      cands.push({ host: host, magnet: magnet });
    };
    try {
      // 1) 常规 magnet 链接(JavDB 的「下載」按钮等)
      document.querySelectorAll('a[href^="magnet:"], a[href*="magnet:?xt="]').forEach(a => {
        collect(a, a.getAttribute("href"));
      });
      // 2) JavDB 新 UI / 其它站点:磁链放在复制按钮的 data-* 属性里
      document.querySelectorAll('[data-clipboard-text^="magnet:"], [data-clipboard^="magnet:"], [data-magnet^="magnet:"], [data-url^="magnet:"]').forEach(el => {
        const m = el.getAttribute("data-clipboard-text") || el.getAttribute("data-clipboard") ||
          el.getAttribute("data-magnet") || el.getAttribute("data-url");
        collect(el, m);
      });
    } catch (e) {
      warn("Ark 离线按钮注入失败", e);
      return;
    }
    // 先把每条磁链归一化到「只属于它自己的卡片」,并判断它现在是否真的在页面上
    for (let i = 0; i < cands.length; i += 1) {
      const c = cands[i];
      c.vis = isVisibleEl(c.host) ? 0 : 1;
      try { c.tableRow = c.host.closest("tr"); } catch (e) {}
      let row = null;
      try { row = c.host.closest(ARK_ROW_SEL); } catch (e) {}
      // 落在标题/操作按钮的子容器里时,再往上找到整张磁链卡片
      if (row && (row.classList.contains("magnet-name") || row.classList.contains("magnet-actions"))) {
        try { row = row.closest(ARK_ROW_UP_SEL) || row.parentElement || row; } catch (e) {}
      }
      if (!row) row = c.host.parentElement || c.host;
      // 例:JavDB 详情页的 .columns 会把整个标签页面板都包进去,
      // 直接当行容器会导致「所有磁链共用一张卡片」,切子页面后按钮全被挡掉或飘在标签栏上
      c.row = c.tableRow || narrowMagnetRow(row, c.host, c.magnet);
      c.onPage = c.vis === 0 || !!(c.row && isVisibleEl(c.row));
    }
    // 可见的宿主优先:别的脚本常把原生磁链隐藏,只剩操作按钮可当锚点
    try {
      cands.sort((a, b) => (a.onPage === b.onPage ? a.vis - b.vis : (a.onPage ? -1 : 1)));
    } catch (e) {}
    // 切到没有磁链的子页面 / 面板被重绘后,磁链已不在页面上 → 旧按钮必须删掉,
    // 否则会留一个紫色按钮飘在标签栏上,只有刷新才消失
    const live = new Set();
    for (let i = 0; i < cands.length; i += 1) if (cands[i].onPage) live.add(magnetKey(cands[i].magnet));
    pruneArkOffline(live);
    for (let c = 0; c < cands.length; c += 1) {
      if (count >= 30) break;
      if (!cands[c].onPage) continue;
      const host = cands[c].host;
      const magnet = cands[c].magnet;
      const row = cands[c].row;
      if (!row || doneRows.has(row)) continue;
      let existing = null;
      let current = [];
      try { current = Array.prototype.slice.call(row.querySelectorAll(".jmm-ark-offline")); } catch (e) {}
      if (current.length) {
        const mk = magnetKey(magnet);
        for (let j = 0; j < current.length; j += 1) {
          const el = current[j];
          const em = String(el.dataset.jmmMagnet || "");
          if (!existing && isVisibleEl(el) && (!em || magnetKey(em) === mk)) existing = el;
        }
        for (let j = 0; j < current.length; j += 1) {
          if (current[j] !== existing) { try { current[j].remove(); } catch (e) {} }
        }
        if (existing) {
          doneRows.add(row);
          continue;
        }
      }
      // 不再只信 data-jmm-ark-offline 标记:别的脚本重排/重绘卡片后
      // 标记还在、按钮却被删掉,旧逻辑就永远不再补回来
      const b = document.createElement("button");
      b.type = "button";
      b.className = "jmm-ark-offline";
      b.textContent = "Ark离线";
      b.title = "推送到 Arkpan-push 云下载";
      b.dataset.jmmMagnet = magnet;
      // 行内 !important:别的脚本的按钮样式(display:none / 隐藏原生按钮)压不住我们
      try {
        b.style.setProperty("display", "inline-flex", "important");
        b.style.setProperty("visibility", "visible", "important");
        b.style.setProperty("opacity", "1", "important");
        b.style.setProperty("pointer-events", "auto", "important");
      } catch (e) {}
      b.addEventListener("click", ev => {
        ev.preventDefault();
        ev.stopPropagation();
        const link = String(b.dataset.jmmMagnet || magnet || "") || magnet;
        const text = String((row.textContent || "").replace(/\s+/g, " ").trim()).slice(0, 120);
        const code = extractCode(text) || (detailInfo().code || "");
        openPushDialog({ mode: "target", links: [link], code: normalizeKeepSeparator(code), title: text || document.title });
      }, true);
      if (!placeArkOffline(b, row, host)) {
        // 找不到可见落点就不要留一个看不见的按钮,下次扫描再试
        try { b.remove(); } catch (e) {}
        continue;
      }
      try { row.dataset.jmmArkOffline = "1"; } catch (e) {}
      doneRows.add(row);
      count += 1;
    }
  }

  function injectPageStyle() {
    try {
      if (document.getElementById("jmm-page-style")) return;
      const st = document.createElement("style");
      st.id = "jmm-page-style";
      st.textContent = PAGE_CSS;
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {}
  }

  /* ============================================================
     6. 设置面板
     ============================================================ */
  function draftConfigured(id, c) {
    const p = (c.providers && c.providers[id]) || {};
    if (!p.url) return false;
    if (id === "webdav") return true;
    return p.auth === "password" ? !!(p.user && p.pass) : !!p.token;
  }

  function openPanel(tab) {
    uiRoot();
    draft = deepClone(CONFIG);
    if (tab) activeTab = tab;
    renderTabs();
    renderBody();
    const ov = $("#jmm-panel-ov");
    if (ov) ov.hidden = false;
    panelOpen = true;
    const hint = $("#jmm-save-hint");
    if (hint) hint.textContent = "配置保存在油猴存储中，保存后立即生效";
  }

  function closePanel() {
    const ov = $("#jmm-panel-ov");
    if (ov) ov.hidden = true;
    panelOpen = false;
    draft = null;
  }

  function renderTabs() {
    const s = uiRoot();
    const tabsEl = s.querySelector("#jmm-tabs");
    if (!tabsEl) return;
    const tabs = [{ id: "overview", label: "概览" }]
      .concat(PROVIDERS.map(p => ({ id: p.id, label: p.label })))
      .concat([{ id: "ark", label: "Ark" }]);
    tabsEl.textContent = "";
    tabs.forEach(t => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "jmm-tab" + (activeTab === t.id ? " on" : "");
      b.dataset.act = "tab";
      b.dataset.tab = t.id;
      const mark = document.createElement("i");
      mark.className = "jmm-tab-mark";
      mark.style.background = t.id === "overview" ? "#7c5cff" : (t.id === "ark" ? ARK_META.color : PROVIDER_MAP[t.id].color);
      b.appendChild(mark);
      b.appendChild(document.createTextNode(t.label));
      if (t.id !== "overview") {
        const on = t.id === "ark"
          ? !!(draft.ark.enabled && draft.ark.url)
          : !!(draft.providers[t.id].enabled && draftConfigured(t.id, draft));
        if (on) {
          const dot = document.createElement("i");
          dot.className = "jmm-tab-dot";
          b.appendChild(dot);
        }
      }
      tabsEl.appendChild(b);
    });
  }

  function renderBody() {
    const s = uiRoot();
    const body = s.querySelector("#jmm-body");
    if (!body) return;
    if (activeTab === "overview") body.innerHTML = renderOverview();
    else if (activeTab === "ark") body.innerHTML = renderArk();
    else body.innerHTML = renderProvider(PROVIDER_MAP[activeTab]);
  }

  function switchEl(path, on) {
    return '<label class="jmm-switch"><input type="checkbox" data-k="' + path + '"' +
      (on ? " checked" : "") + '><i></i></label>';
  }

  function fieldEl(label, inner, hint) {
    return '<label class="jmm-field"><span class="jmm-label">' + esc(label) + "</span>" + inner +
      (hint ? "<small>" + esc(hint) + "</small>" : "") + "</label>";
  }

  function renderOverview() {
    const d = draft;
    const readyList = PROVIDERS.filter(p => d.providers[p.id].enabled && draftConfigured(p.id, d));
    const arkReadyCfg = !!(d.ark.enabled && d.ark.url);
    const total = readyList.length + (arkReadyCfg ? 1 : 0);

    const cards = PROVIDERS.map(p => {
      const on = d.providers[p.id].enabled && draftConfigured(p.id, d);
      return '<button type="button" class="jmm-service" data-act="tab" data-tab="' + p.id + '">' +
        '<span class="jmm-service-top"><i class="jmm-dot" style="background:' + p.color + '"></i>' + esc(p.label) +
          '<em class="jmm-service-state' + (on ? " on" : "") + '">' + (on ? "已连接" : "未配置") + "</em></span>" +
        '<span class="jmm-service-desc">' + esc(p.desc) + "</span>" +
      "</button>";
    }).join("") +
      '<button type="button" class="jmm-service" data-act="tab" data-tab="ark">' +
        '<span class="jmm-service-top"><i class="jmm-dot" style="background:' + ARK_META.color + '"></i>Ark' +
          '<em class="jmm-service-state' + (arkReadyCfg ? " on" : "") + '">' + (arkReadyCfg ? "已连接" : "未配置") + "</em></span>" +
        '<span class="jmm-service-desc">' + esc(d.ark.url || "Arkpan-push 容器") + "</span>" +
      "</button>";

    return (
      '<div class="jmm-hero">' +
        '<div class="jmm-hero-kicker">MEDIA MATCH</div>' +
        '<div class="jmm-hero-title">已连接 ' + total + " 个服务</div>" +
        '<div class="jmm-hero-sub">列表页命中后显示匹配徽标，详情页显示播放按钮。请求直接发送到你的媒体服务器或 Ark 容器，不经过第三方。点下面的服务卡片即可单独配置。</div>' +
      "</div>" +
      '<div class="jmm-services">' + cards + "</div>" +
      '<div class="jmm-card">' +
        '<div class="jmm-row-title" style="margin-bottom:12px">快捷操作</div>' +
        '<div class="jmm-actions" style="margin-top:0">' +
          '<button type="button" class="jmm-btn small" data-act="clear-cache">清空匹配缓存</button>' +
          '<button type="button" class="jmm-btn small" data-act="rescan">重新扫描页面</button>' +
        "</div>" +
        '<div class="jmm-hint" style="margin-top:10px">「列表徽标」和「详情播放按钮」在每个服务页底部，可单独开关。</div>' +
      "</div>" +
      '<div class="jmm-note">首次使用会自动导入原「JAV老司机」脚本里已保存的 NAS / Ark 配置。</div>'
    );
  }

  function renderProvider(p) {
    if (!p) return "";
    const c = draft.providers[p.id];
    const isWd = p.id === "webdav";
    let fields = "";
    fields += fieldEl("访问地址",
      '<input type="text" data-k="providers.' + p.id + '.url" value="' + esc(c.url) +
      '" placeholder="' + esc(p.ph) + '" spellcheck="false" autocomplete="off">',
      "支持带端口；Emby 会自动尝试 /emby 路径。");

    if (isWd) {
      fields +=
        '<div class="jmm-grid2">' +
          fieldEl("子目录（可选）", '<input type="text" data-k="providers.webdav.root" value="' + esc(c.root) + '" placeholder="例如 movies" spellcheck="false">') +
          fieldEl("扫描深度", '<input type="number" min="1" max="6" data-k="providers.webdav.depth" value="' + c.depth + '">', "1–6 层") +
        "</div>" +
        '<div class="jmm-grid2">' +
          fieldEl("用户名", '<input type="text" data-k="providers.webdav.user" value="' + esc(c.user) + '" autocomplete="off">') +
          fieldEl("密码", '<input type="password" data-k="providers.webdav.pass" value="' + esc(c.pass) + '" autocomplete="new-password">') +
        "</div>";
    } else {
      fields += fieldEl("认证方式",
        '<select data-k="providers.' + p.id + '.auth">' +
          '<option value="apikey"' + (c.auth !== "password" ? " selected" : "") + ">API Key</option>" +
          '<option value="password"' + (c.auth === "password" ? " selected" : "") + ">用户名密码</option>" +
        "</select>",
        "切换后只显示对应的登录信息。");
      if (c.auth === "password") {
        fields +=
          '<div class="jmm-grid2">' +
            fieldEl("用户名", '<input type="text" data-k="providers.' + p.id + '.user" value="' + esc(c.user) + '" autocomplete="off">') +
            fieldEl("密码", '<input type="password" data-k="providers.' + p.id + '.pass" value="' + esc(c.pass) + '" autocomplete="new-password">') +
          "</div>";
      } else {
        fields += fieldEl("API Key",
          '<input type="password" data-k="providers.' + p.id + '.token" value="' + esc(c.token) + '" placeholder="服务端后台生成" autocomplete="off">');
      }
    }

    return (
      '<div class="jmm-card">' +
        '<div class="jmm-row">' +
          '<div class="jmm-row-main"><div class="jmm-row-title"><i class="jmm-dot" style="background:' + p.color + '"></i>' + esc(p.label) + "</div>" +
          '<div class="jmm-row-sub">' + esc(p.desc) + "</div></div>" +
          switchEl("providers." + p.id + ".enabled", c.enabled) +
        "</div>" +
        fields +
        '<div class="jmm-test">' +
          '<button type="button" class="jmm-btn small" data-act="test-provider" data-id="' + p.id + '">测试连接</button>' +
          '<button type="button" class="jmm-btn small primary" data-act="save">保存</button>' +
          '<span class="jmm-status" data-status="' + p.id + '">未测试</span>' +
        "</div>" +
        (isWd
          ? '<div class="jmm-hint">WebDAV 使用 PROPFIND 递归建立索引（最多 120 个目录 / 6000 个文件 / 6 秒），匹配按文件名中的番号进行。</div>'
          : '<div class="jmm-hint">选择「API Key」时只需填写 Key；选择「用户名密码」时填写账号密码。保存后会在后台建立媒体库索引，列表匹配会更快。</div>') +
        '<div class="jmm-subhead">显示选项</div>' +
        '<div class="jmm-row">' +
          '<div class="jmm-row-main"><div class="jmm-row-title">列表徽标</div><div class="jmm-row-sub">在影片卡片标题旁显示「' + esc(p.label) + ' 匹配」</div></div>' +
          switchEl("providers." + p.id + ".badges", c.badges) +
        "</div>" +
        '<div class="jmm-row last">' +
          '<div class="jmm-row-main"><div class="jmm-row-title">详情播放按钮</div><div class="jmm-row-sub">在番号详情页显示「' + esc(p.label) + ' 播放」</div></div>' +
          switchEl("providers." + p.id + ".detail", c.detail) +
        "</div>" +
      "</div>"
    );
  }

  function renderArk() {
    const a = draft.ark;
    return (
      '<div class="jmm-card">' +
        '<div class="jmm-row">' +
          '<div class="jmm-row-main"><div class="jmm-row-title"><i class="jmm-dot" style="background:' + ARK_META.color + '"></i>Ark 账号</div>' +
          '<div class="jmm-row-sub">只负责连接 Arkpan-push 容器</div></div>' +
        "</div>" +
        fieldEl("服务地址",
          '<input type="text" data-k="ark.url" value="' + esc(a.url) + '" placeholder="http://192.168.1.10:3000" spellcheck="false" autocomplete="off">',
          "Arkpan-push 容器的访问地址，例如 http://localhost:3000。") +
        '<div class="jmm-grid2">' +
          fieldEl("用户名", '<input type="text" data-k="ark.user" value="' + esc(a.user) + '" autocomplete="off">') +
          fieldEl("密码", '<input type="password" data-k="ark.pass" value="' + esc(a.pass) + '" autocomplete="new-password">') +
        "</div>" +
        '<div class="jmm-hint">LitePan 的连接信息由 Arkpan-push 容器保存（容器「设置 → 连接」）。改名、清理垃圾、番号文件夹处理、生成 STRM 全部由容器执行，脚本这里只需要填 Ark 自己的账号密码。</div>' +
        '<div class="jmm-hint">当前生效：' + esc(a.url || "未填写") + '（账号 ' + esc(a.user || "admin") + '）。修改后要点「保存并应用」才会生效；脚本也会自动尝试旧版脚本保存过的地址。</div>' +
        '<div class="jmm-test">' +
          '<button type="button" class="jmm-btn small" data-act="test-ark">测试连接</button>' +
          '<button type="button" class="jmm-btn small primary" data-act="save">保存</button>' +
          '<span class="jmm-status" data-status="ark">未测试</span>' +
        "</div>" +
        '<div class="jmm-hint">密码同时用作请求头 X-Ark-Key。测试会调用 /api/auth/login 验证账号密码。</div>' +
      "</div>" +
      '<div class="jmm-card">' +
        '<div class="jmm-row-title">Ark 匹配</div>' +
        '<div class="jmm-row">' +
          '<div class="jmm-row-main"><div class="jmm-row-title">启用 Ark 匹配</div><div class="jmm-row-sub">总开关：关闭后列表不显示「Ark 匹配」、详情页不显示「Ark 播放」；不影响下面的 Ark 离线</div></div>' +
          switchEl("ark.match", a.match !== false) +
        "</div>" +
        '<div class="jmm-row">' +
          '<div class="jmm-row-main"><div class="jmm-row-title">列表徽标</div><div class="jmm-row-sub">在影片卡片标题旁显示「Ark 匹配」</div></div>' +
          switchEl("ark.badges", a.badges) +
        "</div>" +
        '<div class="jmm-row last">' +
          '<div class="jmm-row-main"><div class="jmm-row-title">详情播放按钮</div><div class="jmm-row-sub">在番号详情页显示「Ark 播放」</div></div>' +
          switchEl("ark.detail", a.detail) +
        "</div>" +
      "</div>" +
      '<div class="jmm-card">' +
        '<div class="jmm-row last">' +
          '<div class="jmm-row-main"><div class="jmm-row-title">Ark 离线</div><div class="jmm-row-sub">磁链旁「Ark 离线」按钮：选择保存位置后推送云下载；与匹配独立，关闭匹配后仍可正常使用</div></div>' +
          switchEl("ark.push", a.push) +
        "</div>" +
      "</div>" +
      '<div class="jmm-card">' +
        '<div class="jmm-row-title">Ark 使用说明</div>' +
        '<ul class="jmm-list">' +
          "<li>「Ark 账号」只负责连接容器；账号密码正确即可。</li>" +
          "<li>「Ark 匹配」控制列表徽标和详情页播放按钮，可以单独关闭。</li>" +
          "<li>「Ark 离线」和匹配分开：关闭匹配后，磁链旁的「Ark 离线」仍然可用。</li>" +
          "<li>候选列表支持播放、打开所在目录、改名、删除。</li>" +
        "</ul>" +
      "</div>"
    );
  }

  /* ============================================================
     7. 面板事件 / 保存 / 测试
     ============================================================ */
  function bindUiEvents() {
    const s = uiRoot();
    s.addEventListener("click", ev => {
      const el = ev.target.closest("[data-act]");
      if (!el) return;
      const act = el.dataset.act;
      if (act === "open-panel") { ev.preventDefault(); openPanel(); }
      else if (act === "close-panel") closePanel();
      else if (act === "close-chooser") closeChooser();
      else if (act === "close-player") closeArkPlayer();
      else if (act === "close-push") closePushDialog();
      else if (act === "player-folder") {
        const item = arkPlayerItem;
        closeArkPlayer();
        closeChooser();
        if (item) arkOpenFolder(item);
      }
      else if (act === "player-external") {
        if (arkPlayerUrl) clickNewTabAnchor(arkPlayerUrl);
      }
      else if (act === "push-submit") submitPush();
      else if (act === "tab") {
        try { draft = readDraft(); } catch (e) {}
        activeTab = el.dataset.tab || "overview";
        renderTabs();
        renderBody();
      }
      else if (act === "save") saveDraft();
      else if (act === "test-provider") runProviderTest(el.dataset.id, el);
      else if (act === "test-ark") runArkTest(el);
      else if (act === "test-all") runTestAll(el);
      else if (act === "clear-cache") {
        clearAllCaches();
        resetInjected();
        scheduleScan(80);
        toast("缓存已清空", "正在重新匹配当前页面");
      }
      else if (act === "rescan") {
        resetInjected();
        scheduleScan(50);
        toast("重新扫描", "正在匹配当前页面…");
      }
    });
    const pOv = s.querySelector("#jmm-panel-ov");
    if (pOv) pOv.addEventListener("click", ev => { if (ev.target === pOv) closePanel(); });
    const cOv = s.querySelector("#jmm-chooser-ov");
    if (cOv) cOv.addEventListener("click", ev => { if (ev.target === cOv) closeChooser(); });
    const playerOv = s.querySelector("#jmm-player-ov");
    if (playerOv) playerOv.addEventListener("click", ev => { if (ev.target === playerOv) closeArkPlayer(); });
    const pushOv = s.querySelector("#jmm-push-ov");
    if (pushOv) pushOv.addEventListener("click", ev => { if (ev.target === pushOv) closePushDialog(); });
    s.addEventListener("input", () => {
      const h = s.querySelector("#jmm-save-hint");
      if (h && draft) h.textContent = "有未保存的修改";
    });
    s.addEventListener("change", ev => {
      const el = ev.target;
      if (el && el.matches && el.matches('select[data-k$=".auth"]')) {
        try { draft = readDraft(); } catch (e) {}
        renderBody();
      }
      const h = s.querySelector("#jmm-save-hint");
      if (h && draft) h.textContent = "有未保存的修改";
    });
    document.addEventListener("keydown", ev => {
      if (ev.key !== "Escape") return;
      if (arkPlayerOpen) closeArkPlayer();
      else if (pushOpen) closePushDialog();
      else if (menuOpen) closeMenu();
      else if (chooserOpen) closeChooser();
      else if (panelOpen) closePanel();
    }, true);
    document.addEventListener("pointerdown", ev => {
      if (!menuOpen || !shadow) return;
      const el = shadow.querySelector("#jmm-menu");
      if (!el || el.hidden) return;
      let path = [];
      try { path = typeof ev.composedPath === "function" ? ev.composedPath() : []; } catch (e) {}
      if (path.indexOf(el) >= 0 || el.contains(ev.target)) return;
      closeMenu();
    }, true);
  }

  function readDraft() {
    const c = deepClone(draft || CONFIG);
    const s = uiRoot();
    s.querySelectorAll("[data-k]").forEach(el => {
      const k = el.dataset.k;
      let v;
      if (el.type === "checkbox") v = el.checked;
      else if (el.type === "number") v = Number(el.value) || 0;
      else if (/\.pass$/.test(k)) v = String(el.value || "");
      else v = String(el.value || "").trim();
      setPath(c, k, v);
    });
    return c;
  }

  function saveDraft() {
    let c;
    try { c = normalizeConfig(readDraft()); }
    catch (e) { toast("保存失败", errMsg(e)); return; }
    CONFIG = c;
    saveConfig(c);
    arkToken = "";
    arkTokenAt = 0;
    arkTokenKey = "";
    clearAllCaches();
    resetInjected();
    closePanel();
    toast("设置已保存", "正在按新配置重新匹配当前页面");
    scheduleScan(120);
  }

  function setStatus(id, text, ok) {
    const s = uiRoot();
    const el = s.querySelector('[data-status="' + id + '"]');
    if (!el) return;
    el.textContent = text;
    el.className = "jmm-status" + (ok === true ? " ok" : ok === false ? " err" : "");
  }

  async function runProviderTest(id, btn) {
    let c;
    try { c = normalizeConfig(readDraft()).providers[id]; }
    catch (e) { toast("读取配置失败", errMsg(e)); return; }
    if (!c.url) { setStatus(id, "请先填写访问地址", false); return; }
    if (btn) btn.disabled = true;
    setStatus(id, "测试中…", null);
    const msg = await testProvider(id, Object.assign({}, c, { enabled: true }))
      .catch(e => "连接失败：" + errMsg(e));
    setStatus(id, msg, /^连接成功/.test(msg));
    if (btn) btn.disabled = false;
  }

  async function runArkTest(btn) {
    let c;
    try { c = normalizeConfig(readDraft()).ark; }
    catch (e) { toast("读取配置失败", errMsg(e)); return; }
    if (!c.url) { setStatus("ark", "请先填写服务地址", false); return; }
    if (btn) btn.disabled = true;
    setStatus("ark", "测试中…", null);
    const msg = await testArk(c).catch(e => "连接失败：" + errMsg(e));
    setStatus("ark", msg, /^连接成功/.test(msg));
    if (btn) btn.disabled = false;
  }

  async function runTestAll(btn) {
    if (btn) btn.disabled = true;
    let c;
    try { c = normalizeConfig(readDraft()); }
    catch (e) { if (btn) btn.disabled = false; toast("读取配置失败", errMsg(e)); return; }
    for (const p of PROVIDERS) {
      const pc = c.providers[p.id];
      if (!pc.url) { setStatus(p.id, "未填写地址", null); continue; }
      setStatus(p.id, "测试中…", null);
      const msg = await testProvider(p.id, Object.assign({}, pc, { enabled: true }))
        .catch(e => "连接失败：" + errMsg(e));
      setStatus(p.id, msg, /^连接成功/.test(msg));
    }
    if (c.ark.url) {
      setStatus("ark", "测试中…", null);
      const m = await testArk(c.ark).catch(e => "连接失败：" + errMsg(e));
      setStatus("ark", m, /^连接成功/.test(m));
    } else {
      setStatus("ark", "未填写地址", null);
    }
    if (btn) btn.disabled = false;
    toast("连接测试", "测试完成，结果见各服务页面");
  }

  function configuredCount() {
    let n = PROVIDERS.filter(p => CONFIG.providers[p.id].enabled && draftConfigured(p.id, CONFIG)).length;
    if (CONFIG.ark.enabled && CONFIG.ark.url) n += 1;
    return n;
  }

  function registerMenu() {
    try {
      if (typeof GM_registerMenuCommand !== "function") return;
      GM_registerMenuCommand("⚙️ JAV匹配设置", () => openPanel("overview"));
      GM_registerMenuCommand("🔄 重新扫描当前页面", () => { resetInjected(); scheduleScan(50); toast("重新扫描", "正在匹配当前页面…"); });
      GM_registerMenuCommand("🧹 清空匹配缓存", () => { clearAllCaches(); resetInjected(); scheduleScan(80); toast("缓存已清空", "正在重新匹配"); });
    } catch (e) {}
  }

  /* ============================================================
     8. 网络层
     ============================================================ */
  const pool = (() => {
    let active = 0;
    const queue = [];
    const MAX = 4;
    function pump() {
      while (active < MAX && queue.length) {
        const job = queue.shift();
        active += 1;
        Promise.resolve().then(job.fn).then(job.resolve, job.reject)
          .finally(() => { active -= 1; pump(); });
      }
    }
    return {
      run(fn) {
        return new Promise((resolve, reject) => {
          queue.push({ fn, resolve, reject });
          pump();
        });
      }
    };
  })();

  async function fetchRaw(url, opt) {
    opt = opt || {};
    let ctrl = null;
    let timer = null;
    try {
      if (typeof AbortController === "function") {
        ctrl = new AbortController();
        timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, opt.timeout || 12000);
      }
      const r = await fetch(url, {
        method: opt.method || "GET",
        headers: opt.headers || {},
        body: opt.data == null ? undefined : opt.data,
        signal: ctrl ? ctrl.signal : undefined,
        cache: "no-store",
        credentials: "omit",
        mode: "cors"
      });
      const text = await r.text();
      return { status: r.status, text, ok: r.ok };
    } catch (e) {
      return { status: 0, text: "", ok: false, error: errMsg(e) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function isPrivateHost(host) {
    const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
    if (!h) return false;
    if (h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0") return true;
    if (/^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h)) return true;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
    if (h.endsWith(".local")) return true;
    return false;
  }

  function isLocalUrl(url) {
    try { return isPrivateHost(new URL(String(url), location.href).hostname); } catch (e) { return false; }
  }

  /* Ark 地址候选:原地址 → 另一个回环写法 → 页面所在局域网主机(容器与页面同机时) */
  function arkUrlCandidates(raw) {
    const out = [];
    const add = u => {
      const v = String(u || "").trim().replace(/\/+$/, "");
      if (v && out.indexOf(v) < 0) out.push(v);
    };
    const base = String(raw || "").trim().replace(/\/+$/, "");
    add(base);
    if (!base) return out;
    let u = null;
    try { u = new URL(base); } catch (e) { return out; }
    const host = u.hostname.toLowerCase();
    const port = u.port ? (":" + u.port) : "";
    const proto = u.protocol + "//";
    const path = (u.pathname && u.pathname !== "/") ? u.pathname : "";
    if (host === "127.0.0.1") add(proto + "localhost" + port + path);
    else if (host === "localhost") add(proto + "127.0.0.1" + port + path);
    else if (host === "::1" || host === "[::1]") {
      add(proto + "127.0.0.1" + port + path);
      add(proto + "localhost" + port + path);
    } else if (!path) {
      let ph = "";
      try { ph = String(location.hostname || "").toLowerCase(); } catch (e) {}
      if (ph && ph !== host && isPrivateHost(ph)) add(proto + ph + port);
    }
    return out;
  }

  function gmRaw(url, opt) {
    opt = opt || {};
    return new Promise(resolve => {
      let done = false;
      const finish = v => { if (!done) { done = true; resolve(v); } };
      const apply = r => {
        const status = Number(r && r.status) || 0;
        const text = String((r && (r.responseText != null ? r.responseText : r.response)) || "");
        finish({ status, text, ok: status >= 200 && status < 300 });
      };
      const cb = {
        method: opt.method || "GET",
        url,
        headers: opt.headers || {},
        data: opt.data == null ? undefined : opt.data,
        timeout: opt.timeout || 12000,
        onload: apply,
        onerror: r => finish({ status: 0, text: "", ok: false, error: (r && r.error) || "网络请求失败" }),
        ontimeout: () => finish({ status: 0, text: "", ok: false, error: "请求超时" })
      };
      try {
        let ret = null;
        if (typeof GM !== "undefined" && GM && typeof GM.xmlHttpRequest === "function") ret = GM.xmlHttpRequest(cb);
        else if (typeof GM_xmlhttpRequest === "function") ret = GM_xmlhttpRequest(cb);
        else { finish({ status: 0, text: "", ok: false, error: "GM API 不可用" }); return; }
        // 部分管理器(Promise 风格)只会返回 Promise,不会回调 onload
        if (ret && typeof ret.then === "function") {
          ret.then(r => { if (r && typeof r === "object") apply(r); })
            .catch(e => finish({ status: 0, text: "", ok: false, error: errMsg(e) }));
        }
      } catch (e) {
        finish({ status: 0, text: "", ok: false, error: errMsg(e) });
      }
      setTimeout(() => finish({ status: 0, text: "", ok: false, error: "请求超时" }), (opt.timeout || 12000) + 3000);
    });
  }

  /* channel: auto（fetch 优先，失败回落 GM）/ fetch / gm
     注意:不要把本地/局域网地址强制改成 GM 优先——部分管理器里 GM 请求会卡住,
     反而拖慢所有 Emby / Jellyfin / 飞牛 / WebDAV 请求。地址问题已在 arkCfg /
     arkUrlCandidates 里单独处理(fetch 失败会立刻回落 GM)。 */
  async function requestRaw(url, opt) {
    opt = opt || {};
    const channel = opt.channel || "auto";
    if (channel === "gm") return gmRaw(url, opt);
    if (channel === "fetch") return fetchRaw(url, opt);
    const res = await fetchRaw(url, opt);
    if (res.status) return res;
    return gmRaw(url, opt);
  }

  async function jsonRequest(url, opt) {
    const r = await requestRaw(url, opt);
    let data = null;
    try { data = JSON.parse(String(r.text || "{}")); } catch (e) {}
    return {
      ok: !!r.ok && r.status >= 200 && r.status < 300,
      status: Number(r.status) || 0,
      text: r.text || "",
      data,
      error: r.error || ""
    };
  }

  /* ============================================================
     9. NAS：地址探测 / 认证
     ============================================================ */
  const baseCache = new Map();
  const basePending = new Map();
  const tokenCache = new Map();
  const authPending = new Map();

  function provCfg(id) {
    return (CONFIG && CONFIG.providers && CONFIG.providers[id]) || {};
  }
  function provReady(id) {
    if (!CONFIG || !CONFIG.nas.enabled) return false;
    const c = provCfg(id);
    if (!c.enabled || !c.url) return false;
    if (id === "webdav") return true;
    return c.auth === "password" ? !!(c.user && c.pass) : !!c.token;
  }
  function anyProvReady() {
    return PROVIDERS.some(p => provReady(p.id));
  }
  function provBadgesOn(id) {
    return provCfg(id).badges !== false;
  }
  function provDetailOn(id) {
    return provCfg(id).detail !== false;
  }
  function availableBadgeProviders() {
    return PROVIDERS.filter(p => provReady(p.id) && provBadgesOn(p.id));
  }
  function anyBadges() {
    if (availableBadgeProviders().length) return true;
    return arkMatchEnabled() && CONFIG && CONFIG.ark.badges !== false;
  }
  function anyDetailButtons() {
    const nas = CONFIG && CONFIG.nas.enabled && PROVIDERS.some(p => provReady(p.id) && provDetailOn(p.id));
    const ark = arkMatchEnabled() && CONFIG && CONFIG.ark.detail !== false;
    return !!(nas || ark);
  }

  function normBase(raw) {
    let u = String(raw || "").trim();
    if (!u) return "";
    if (!/^https?:\/\//i.test(u)) u = "http://" + u;
    u = u.replace(/[?#].*$/, "").replace(/\/+$/, "");
    u = u.replace(/\/web(\/index\.html)?$/i, "").replace(/\/+$/, "");
    return u;
  }

  function bases(id, base) {
    if (!base) return [];
    if (id === "emby") return /\/emby$/i.test(base) ? [base, base.replace(/\/emby$/i, "")] : [base + "/emby", base];
    if (id === "fnos") return [base, base + "/emby"];
    return [base];
  }

  function deviceId() {
    try {
      const key = "jmm_device_id";
      const old = localStorage.getItem(key);
      if (old) return old;
      const made = "jmm-web-" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
      localStorage.setItem(key, made);
      return made;
    } catch (e) { return "jmm-lao-siji-web"; }
  }

  function clientAuth() {
    return 'MediaBrowser Client="JAV Media Match", Device="Web", DeviceId="' + deviceId() + '", Version="' + VERSION + '"';
  }

  function hdrs(token) {
    const h = { Accept: "application/json" };
    if (token) h["X-Emby-Token"] = token;
    return h;
  }

  function firstApiUserId(list) {
    const arr = Array.isArray(list) ? list : (list && Array.isArray(list.Items) ? list.Items : []);
    const rows = arr.filter(u => u && (u.Id || u.id));
    const isDisabled = u => {
      const policy = u.Policy || u.policy || {};
      return !!(u.Disabled || u.disabled || policy.IsDisabled || policy.isDisabled);
    };
    const isAdmin = u => {
      const policy = u.Policy || u.policy || {};
      return !!(policy.IsAdministrator || policy.isAdministrator);
    };
    const active = rows.filter(u => !isDisabled(u));
    const hit = active.find(isAdmin) || active[0] || rows[0];
    return hit ? String(hit.Id || hit.id || "") : "";
  }

  async function nasReq(url, opt) {
    opt = opt || {};
    const r = await pool.run(() => requestRaw(url, {
      method: opt.method || "GET",
      timeout: opt.timeout || 8000,
      headers: opt.headers || {},
      data: opt.data
    }));
    const st = Number(r.status) || 0;
    if (st === 0) {
      const e = new Error(r.error === "请求超时" ? "连接超时" : "无法连接服务器");
      e.code = "NET";
      throw e;
    }
    if (st === 401 || st === 403) {
      const e = new Error("认证失败，请检查 API Key 或用户名密码");
      e.code = "AUTH";
      throw e;
    }
    if (st >= 400) {
      const e = new Error("服务器返回 HTTP " + st);
      e.code = "HTTP";
      throw e;
    }
    const txt = String(r.text || "");
    if (!txt.trim()) {
      if (opt.allowEmpty) return null;
      const er = new Error("服务器返回空响应");
      er.code = "HTTP";
      throw er;
    }
    try { return JSON.parse(txt); }
    catch (e) { return txt; }
  }

  async function resolveBase(id, c) {
    const base = normBase(c.url);
    if (!base) throw new Error("未填写访问地址");
    const key = id + "|" + base;
    if (baseCache.has(key)) return baseCache.get(key);
    if (basePending.has(key)) return basePending.get(key);
    const cands = bases(id, base);
    if (!cands.length) throw new Error("无法连接，请检查地址与端口");
    const task = (async () => {
      let lastErr = null;
      for (const b of cands) {
        try {
          const info = await nasReq(b + "/System/Info/Public", { timeout: 8000 });
          if (info && typeof info === "object" && (info.Version || info.ServerName || info.Id)) {
            baseCache.set(key, b);
            return b;
          }
        } catch (e) { lastErr = e; }
        await sleep(110);
      }
      throw lastErr || new Error("无法连接，请检查地址与端口");
    })();
    basePending.set(key, task);
    try { return await task; } finally { basePending.delete(key); }
  }

  function authSig(c) {
    return [c.url, c.auth, c.token, c.user, c.pass].join("|");
  }

  async function ensureAuth(id, c, force) {
    const sig = authSig(c);
    const hit = tokenCache.get(id);
    if (hit && !force && hit.sig === sig && Date.now() - hit.ts < 6 * 3600 * 1000) return hit;
    const akey = id + "|" + sig;
    if (authPending.has(akey)) return authPending.get(akey);
    const task = (async () => {
      const base = await resolveBase(id, c);
      let token = "";
      let userId = "";
      if (c.auth === "apikey") {
        token = c.token;
        try {
          const me = await nasReq(base + "/Users/Me", { headers: hdrs(token) });
          userId = String((me && (me.Id || me.id)) || "");
        } catch (e) {
          await nasReq(base + "/System/Info", { headers: hdrs(token) });
        }
        if (!userId) {
          try {
            const list = await nasReq(base + "/Users", { headers: hdrs(token) });
            userId = firstApiUserId(list);
          } catch (e2) {
            warn("读取用户列表失败(" + id + ")", e2);
          }
        }
      } else {
        const j = await nasReq(base + "/Users/AuthenticateByName", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Emby-Authorization": clientAuth() },
          data: JSON.stringify({ Username: c.user, Pw: c.pass })
        });
        token = (j && (j.AccessToken || j.accessToken)) || "";
        userId = (j && j.User && j.User.Id) || "";
        if (!token) throw new Error("登录失败，请检查用户名与密码");
      }
      const rec = { token, userId, ts: Date.now(), sig };
      tokenCache.set(id, rec);
      return rec;
    })();
    authPending.set(akey, task);
    try { return await task; } finally { authPending.delete(akey); }
  }

  async function apiGet(id, c, path, params, retried) {
    const base = await resolveBase(id, c);
    const auth = await ensureAuth(id, c, !!retried);
    const p = typeof path === "function" ? path(auth.userId) : path;
    const qs = params ? "?" + new URLSearchParams(params).toString() : "";
    try {
      return await nasReq(base + p + qs, { headers: hdrs(auth.token) });
    } catch (e) {
      if (e && e.code === "AUTH" && !retried) {
        tokenCache.delete(id);
        return apiGet(id, c, path, params, true);
      }
      throw e;
    }
  }

  /* ============================================================
     10. NAS：条目映射 / 搜索
     ============================================================ */
  const TYPE_LABEL = { Movie: "电影", Series: "剧集", Episode: "单集", Video: "视频", BoxSet: "合集" };
  const nasCache = new Map();
  const nasPending = new Map();

  function sizeOf(it) {
    const arr = it && (it.MediaSources || it.mediaSources);
    if (Array.isArray(arr) && arr[0]) {
      const n = Number(arr[0].Size || arr[0].size || 0);
      if (n > 0) return n;
    }
    return 0;
  }

  function toItem(id, it) {
    const type = String(it.Type || it.type || "Movie");
    const ud = it.UserData || it.userData || null;
    return {
      provider: id,
      id: String(it.Id || it.id || ""),
      name: String(it.Name || it.name || ""),
      type,
      typeLabel: TYPE_LABEL[type] || type,
      year: Number(it.ProductionYear || 0) || 0,
      seriesId: String(it.SeriesId || ""),
      seriesName: String(it.SeriesName || ""),
      season: Number(it.ParentIndexNumber || 0) || 0,
      episode: Number(it.IndexNumber || 0) || 0,
      serverId: String(it.ServerId || ""),
      path: String(it.Path || ""),
      size: sizeOf(it),
      runtime: Number(it.RunTimeTicks) || 0,
      userData: ud ? {
        played: !!ud.Played,
        favorite: !!ud.IsFavorite,
        position: Number(ud.PlaybackPositionTicks) || 0
      } : null
    };
  }

  function scoreItem(m, code) {
    const n = normalizeKeepSeparator(m.name);
    let s = n === code ? 0 : (n.indexOf(code) === 0 ? 4 : 8);
    if (m.type === "Episode") s += 6;
    else if (m.type === "Series") s += 3;
    if (!m.size) s += 1;
    return s;
  }

  async function embySearch(id, code) {
    const conf = provCfg(id);
    const found = new Map();
    let err = null;
    const grab = j => {
      const items = j && Array.isArray(j.Items) ? j.Items : [];
      items.forEach(it => {
        const m = toItem(id, it);
        if (!m.id) return;
        const hay = [m.name, m.seriesName, m.path].join(" ");
        if (!nameHasCode(hay, code)) return;
        if (!found.has(m.id)) found.set(m.id, m);
      });
    };
    const ask = term => apiGet(id, conf, uid => uid ? "/Users/" + encodeURIComponent(uid) + "/Items" : "/Items", {
      SearchTerm: term,
      Recursive: "true",
      IncludeItemTypes: "Movie,Series,Episode,Video",
      Fields: "Path,SeriesName,ProductionYear,IndexNumber,ParentIndexNumber,MediaSources,ServerId,UserData,RunTimeTicks",
      Limit: "30",
      ImageTypeLimit: "0"
    });
    const terms = searchVariants(normalizeKeepSeparator(code)).slice(0, 3);
    if (!terms.length) return [];
    try { grab(await ask(terms[0])); }
    catch (e) { err = e; }
    if (!found.size && terms.length > 1) {
      const rest = await Promise.all(terms.slice(1).map(t => ask(t).then(j => ({ ok: true, j }), e => ({ ok: false, e }))));
      rest.forEach(r => {
        if (!r.ok) { if (!err) err = r.e; return; }
        grab(r.j);
      });
    }
    const list = [...found.values()].sort((a, b) => scoreItem(a, code) - scoreItem(b, code)).slice(0, 30);
    if (!list.length && err) throw err;
    return list;
  }

  /* ============================================================
     11. NAS：全库索引（列表页加速）
     ============================================================ */
  const INDEX_PAGE = 500;
  const INDEX_MAX_PAGES = 20;
  const INDEX_MAX_ITEMS = 10000;
  const INDEX_STORE_MAX = 4000;
  const INDEX_TTL = 10 * 60 * 1000;
  const INDEX_PARTIAL_TTL = 90 * 1000;
  const INDEX_FAIL_TTL = 60 * 1000;
  const INDEX_BUDGET = 3200;
  const INDEX_WARM_DELAY = 1300;

  const indexMemory = new Map();
  const indexPending = new Map();
  const indexFail = new Map();
  const indexWarm = new Map();
  let indexStoreCache = null;

  function codeKeyOf(v) {
    const raw = String(v || "");
    if (!raw) return "";
    const c = extractCode(raw);
    return c ? normalizeKeepSeparator(c) : "";
  }

  function codeKeysOfItem(m) {
    const out = [];
    const push = v => {
      const k = codeKeyOf(v);
      if (!k) return;
      [k, k.replace(/[-_]/g, "")].forEach(key => {
        if (key && out.indexOf(key) < 0) out.push(key);
      });
    };
    push(m.name);
    if (m.path) push(String(m.path).split("/").pop() || "");
    if (m.seriesName) push(m.seriesName);
    return out;
  }

  async function buildIndex(id, c) {
    const base = await resolveBase(id, c);
    const auth = await ensureAuth(id, c);
    const path = (auth.userId ? "/Users/" + encodeURIComponent(auth.userId) : "") + "/Items";
    const byCode = new Map();
    const t0 = Date.now();
    let start = 0;
    let total = -1;
    let count = 0;
    let partial = false;
    for (let page = 0; page < INDEX_MAX_PAGES; page += 1) {
      if (Date.now() - t0 > INDEX_BUDGET) { partial = true; break; }
      const qs = "?" + new URLSearchParams({
        Recursive: "true",
        IncludeItemTypes: "Movie,Series,Episode,Video",
        Fields: "Path,SeriesName,ProductionYear,IndexNumber,ParentIndexNumber,ServerId",
        Limit: String(INDEX_PAGE),
        StartIndex: String(start),
        ImageTypeLimit: "0"
      }).toString();
      const j = await nasReq(base + path + qs, { headers: hdrs(auth.token) });
      const items = j && Array.isArray(j.Items) ? j.Items : [];
      if (total < 0) total = Number(j && j.TotalRecordCount) || 0;
      items.forEach(it => {
        const m = toItem(id, it);
        if (!m.id) return;
        count += 1;
        codeKeysOfItem(m).forEach(k => {
          let arr = byCode.get(k);
          if (!arr) { arr = []; byCode.set(k, arr); }
          if (arr.length < 40 && arr.indexOf(m) < 0) arr.push(m);
        });
      });
      if (items.length && !document.hidden) await sleep(0);
      start += items.length;
      if (!items.length) break;
      if (total > 0 && start >= total) break;
      if (start >= INDEX_MAX_ITEMS) { partial = true; break; }
    }
    return { byCode, count, total: total < 0 ? count : total, partial, empty: count === 0, ts: Date.now() };
  }

  function indexKey(id) {
    return id + "|" + normBase(provCfg(id).url);
  }

  function idxStore() {
    if (indexStoreCache) return indexStoreCache;
    indexStoreCache = {};
    try {
      if (typeof sessionStorage !== "undefined") {
        const raw = sessionStorage.getItem(INDEX_KEY);
        if (raw) indexStoreCache = JSON.parse(raw) || {};
      }
    } catch (e) { indexStoreCache = {}; }
    return indexStoreCache;
  }

  function idxSave(id, rec) {
    try {
      if (!rec || rec.empty || rec.partial || rec.count > INDEX_MAX_ITEMS) return;
      if (typeof sessionStorage === "undefined") return;
      const rows = [];
      rec.byCode.forEach((arr, k) => {
        if (rows.length >= INDEX_STORE_MAX) return;
        arr.slice(0, 3).forEach(m => {
          rows.push([k, m.id, m.name, m.path, m.type, m.size, m.seriesId, m.seriesName, m.season, m.episode, m.serverId, m.year]);
        });
      });
      const box = idxStore();
      box[indexKey(id)] = { ts: rec.ts, rows };
      sessionStorage.setItem(INDEX_KEY, JSON.stringify(box));
    } catch (e) {}
  }

  function idxRevive(id, st) {
    const byCode = new Map();
    const rows = st && Array.isArray(st.rows) ? st.rows : [];
    rows.forEach(r => {
      if (!Array.isArray(r)) return;
      const k = String(r[0] || "");
      const mid = String(r[1] || "");
      if (!k || !mid) return;
      const m = {
        provider: id, id: mid, name: String(r[2] || ""), path: String(r[3] || ""),
        type: String(r[4] || "Movie"), size: Number(r[5]) || 0,
        seriesId: String(r[6] || ""), seriesName: String(r[7] || ""),
        season: Number(r[8]) || 0, episode: Number(r[9]) || 0,
        serverId: String(r[10] || ""), year: Number(r[11]) || 0
      };
      let arr = byCode.get(k);
      if (!arr) { arr = []; byCode.set(k, arr); }
      if (arr.length < 40 && arr.indexOf(m) < 0) arr.push(m);
    });
    return { byCode, count: byCode.size, total: byCode.size, partial: false, empty: false, ts: Number(st.ts) || Date.now() };
  }

  function indexReady(id) {
    const key = indexKey(id);
    let hit = indexMemory.get(key);
    if (!hit) {
      const st = idxStore()[key];
      if (st && Date.now() - (Number(st.ts) || 0) < INDEX_TTL) {
        hit = idxRevive(id, st);
        if (hit) indexMemory.set(key, hit);
      }
    }
    if (!hit) return null;
    const ttl = hit.partial ? INDEX_PARTIAL_TTL : INDEX_TTL;
    return Date.now() - hit.ts < ttl ? hit : null;
  }

  function dropIndex(id) {
    try {
      const key = indexKey(id);
      indexMemory.delete(key);
      indexStoreCache = null;
      if (typeof sessionStorage !== "undefined") {
        const box = idxStore();
        if (box && box[key]) {
          delete box[key];
          sessionStorage.setItem(INDEX_KEY, JSON.stringify(box));
        }
      }
    } catch (e) {}
  }

  function kickIndex(id, defer) {
    if (id === "webdav" || !provReady(id)) return;
    if (indexReady(id)) return;
    const key = indexKey(id);
    if (defer && !indexWarm.has(key)) {
      const timer = setTimeout(() => { indexWarm.delete(key); kickIndex(id); }, INDEX_WARM_DELAY);
      indexWarm.set(key, timer);
      return;
    }
    if (indexPending.has(key)) return;
    const bad = indexFail.get(key);
    if (bad && Date.now() - bad < INDEX_FAIL_TTL) return;
    const p = buildIndex(id, provCfg(id))
      .then(rec => {
        indexMemory.set(key, rec);
        indexFail.delete(key);
        idxSave(id, rec);
        return rec;
      })
      .catch(e => { indexFail.set(key, Date.now()); warn("索引建立失败(" + id + ")", e); })
      .finally(() => { indexPending.delete(key); });
    indexPending.set(key, p);
  }

  function lookupIndex(rec, code) {
    const seen = new Map();
    const keys = searchVariants(normalizeKeepSeparator(code));
    keys.forEach(k => {
      if (!k) return;
      const arr = rec.byCode.get(k);
      if (!arr) return;
      arr.forEach(m => {
        if (seen.has(m.id)) return;
        if (!nameHasCode([m.name, m.seriesName, m.path].join(" "), code)) return;
        seen.set(m.id, m);
      });
    });
    return [...seen.values()].sort((a, b) => scoreItem(a, code) - scoreItem(b, code)).slice(0, 30);
  }

  async function searchProvider(id, code, opts) {
    if (!provReady(id)) return [];
    const live = !!(opts && opts.live);
    // 手动「重新查询」：跳过本地结果缓存和本地索引，直接问服务器，保证删掉的文件不再返回
    const refresh = !!(opts && opts.refresh);
    const norm = normalizeKeepSeparator(code);
    if (!norm) return [];
    const key = id + "|" + norm;
    if (refresh) nasCache.delete(key);
    const hit = refresh ? null : nasCache.get(key);
    if (!refresh && hit && Date.now() < hit.exp && !(live && !hit.items.length)) return hit.items;
    if (nasPending.has(key)) return nasPending.get(key);
    const task = (async () => {
      let items = [];
      if (id === "webdav") {
        items = await webdavSearch(norm);
      } else {
        const rec = refresh ? null : indexReady(id);
        if (rec) {
          items = lookupIndex(rec, norm);
          // 详情页要求准确：索引没命中时也做一次实时搜索，避免索引过期导致漏片
          if (!items.length && (rec.partial || live)) items = await embySearch(id, norm);
        } else {
          if (!refresh) kickIndex(id, true);
          items = await embySearch(id, norm);
        }
      }
      nasCache.set(key, { items, exp: Date.now() + (items.length ? 600000 : 90000) });
      return items;
    })()
      .catch(e => { nasCache.delete(key); throw e; })
      .finally(() => { nasPending.delete(key); });
    nasPending.set(key, task);
    return task;
  }

  async function matchAllProviders(code, onEach) {
    const norm = normalizeKeepSeparator(code);
    if (!norm) return [];
    const groups = [];
    await Promise.all(PROVIDERS.map(async (p, i) => {
      if (!provReady(p.id) || !provBadgesOn(p.id)) return;
      try {
        const items = await searchProvider(p.id, norm);
        if (!items.length) return;
        const g = { provider: p, items };
        groups[i] = g;
        if (typeof onEach === "function") {
          try { onEach(g); } catch (e) { warn("插入徽标失败", e); }
        }
      } catch (e) {
        warn("NAS 匹配失败(" + p.id + ")", e);
      }
    }));
    return groups.filter(Boolean);
  }

  function detailUrl(p, m) {
    if (p.id === "webdav") return (m && m.url) || "";
    const base = normBase(provCfg(p.id).url);
    if (!base || !m) return "";
    if (p.id === "emby") {
      return base + "/web/index.html#!/item?id=" + encodeURIComponent(m.id) + (m.serverId ? "&serverId=" + encodeURIComponent(m.serverId) : "");
    }
    if (p.id === "jellyfin") {
      return base + "/web/#/details?id=" + encodeURIComponent(m.id);
    }
    const id = m.type === "Episode" && m.seriesId ? m.seriesId : m.id;
    const kind = (m.type === "Episode" || m.type === "Series") ? "tv" : "movie";
    return base + "/v/" + kind + "/" + encodeURIComponent(id);
  }

  function openNasItem(p, m) {
    if (p.id === "webdav") {
      if (m && m.url) openUrl(m.url);
      else toast("WebDAV", "当前结果没有可打开的文件直链");
      return;
    }
    openUrl(detailUrl(p, m));
  }

  /* ---------- 媒体服务器状态与操作（Emby / Jellyfin / 飞牛） ---------- */
  function fmtPosition(ticks) {
    const total = Math.floor((Number(ticks) || 0) / 10000000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h ? h + ":" + mm + ":" + ss : m + ":" + ss;
  }

  async function refreshUserData(id, item) {
    if (!item || !item.id) return null;
    try {
      const j = await apiGet(id, provCfg(id), uid =>
        uid ? "/Users/" + encodeURIComponent(uid) + "/Items/" + encodeURIComponent(item.id) : "",
        { Fields: "UserData,RunTimeTicks" }
      );
      const ud = j && j.UserData;
      if (j && Number(j.RunTimeTicks) > 0) item.runtime = Number(j.RunTimeTicks);
      if (ud) {
        item.userData = {
          played: !!ud.Played,
          favorite: !!ud.IsFavorite,
          position: Number(ud.PlaybackPositionTicks) || 0
        };
      }
    } catch (e) {
      warn("读取播放状态失败(" + id + ")", e);
    }
    return item.userData;
  }

  async function nasUserOp(id, item, kind) {
    const conf = provCfg(id);
    const base = await resolveBase(id, conf);
    const auth = await ensureAuth(id, conf);
    if (!auth.userId) throw new Error("未获取到用户信息，请检查 API Key / 登录账号");
    const uid = encodeURIComponent(auth.userId);
    const itemId = encodeURIComponent(item.id);
    let path = "";
    let method = "POST";
    if (kind === "favorite") path = "/Users/" + uid + "/FavoriteItems/" + itemId;
    else if (kind === "unfavorite") { path = "/Users/" + uid + "/FavoriteItems/" + itemId; method = "DELETE"; }
    else if (kind === "played") path = "/Users/" + uid + "/PlayedItems/" + itemId;
    else if (kind === "unplayed") { path = "/Users/" + uid + "/PlayedItems/" + itemId; method = "DELETE"; }
    else if (kind === "delete") { path = "/Items/" + itemId; method = "DELETE"; }
    else throw new Error("未知操作");
    await nasReq(base + path, { method, headers: hdrs(auth.token), allowEmpty: true });
  }

  function playMetaText(ud) {
    if (!ud) return "";
    const parts = [];
    parts.push(ud.played ? "已看" : "未看");
    if (ud.favorite) parts.push("★ 收藏");
    if (!ud.played && ud.position > 0) parts.push("看到 " + fmtPosition(ud.position));
    return parts.join(" · ");
  }

  /* ============================================================
     12. WebDAV
     ============================================================ */
  const WD_TTL = 15 * 60 * 1000;
  const WD_FAIL_TTL = 60 * 1000;
  const WD_MAX_ITEMS = 6000;
  const WD_MAX_DIRS = 120;
  const WD_TIME_BUDGET = 6000;
  const WD_CONC = 5;
  const WD_VIDEO = /\.(?:mp4|mkv|avi|wmv|mov|m4v|ts|m2ts|rmvb|rm|flv|webm|mpg|mpeg|vob|iso)$/i;
  const WD_BODY = '<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/></d:prop></d:propfind>';
  const wdCache = new Map();
  let wdBuilding = null;
  let wdBuildKey = "";
  let wdFail = null;

  function wdUrl(c) {
    let u = String((c && c.url) || "").trim();
    if (!u) return "";
    if (!/^https?:\/\//i.test(u)) u = "http://" + u;
    return u.replace(/\/+$/, "");
  }

  function wdSplit(c) {
    const raw = wdUrl(c);
    if (!raw) return null;
    let u;
    try { u = new URL(raw); } catch (e) { return null; }
    let basePath = u.pathname.replace(/\/+$/, "");
    const extra = String((c && c.root) || "").trim();
    if (extra) {
      const seg = extra.replace(/^\/+/, "").split("/").filter(Boolean).map(encodeURIComponent).join("/");
      if (seg) basePath = (basePath || "") + "/" + seg;
    }
    basePath = basePath.replace(/\/{2,}/g, "/");
    return { origin: u.origin, basePath: basePath || "", base: u.origin + (basePath || "") };
  }

  function wdEncPath(p) {
    return String(p || "/").split("/").map((v, i) => (i && v ? encodeURIComponent(v) : v)).join("/");
  }

  function wdDecPath(href, base) {
    let p = String(href || "");
    try { p = new URL(p, base || "http://localhost/").pathname; } catch (e) {}
    try { p = decodeURIComponent(p); } catch (e) {}
    p = p.replace(/\/+$/, "");
    return p || "/";
  }

  function wdBasic(user, pass) {
    const raw = String(user || "") + ":" + String(pass || "");
    try {
      let bin = "";
      if (typeof TextEncoder === "function") {
        new TextEncoder().encode(raw).forEach(b => { bin += String.fromCharCode(b); });
      } else {
        bin = unescape(encodeURIComponent(raw));
      }
      return "Basic " + btoa(bin);
    } catch (e) { return ""; }
  }

  async function wdReq(url, c, method, depth, body) {
    const h = { Accept: "application/xml, text/xml;q=0.9,*/*;q=0.8" };
    if (c && (c.user || c.pass)) {
      const a = wdBasic(c.user, c.pass);
      if (a) h.Authorization = a;
    }
    if (depth != null) h.Depth = String(depth);
    if (body) h["Content-Type"] = "application/xml; charset=utf-8";
    const res = await requestRaw(url, {
      method: method || "PROPFIND",
      channel: "gm",
      timeout: 20000,
      headers: h,
      data: body
    });
    const status = Number(res && res.status) || 0;
    if (status === 401 || status === 403) { const e = new Error("认证失败，请检查用户名与密码"); e.code = "AUTH"; throw e; }
    if (status === 404) { const e = new Error("路径不存在"); e.code = "HTTP"; throw e; }
    if (status === 405 || status === 501) { const e = new Error("服务器不支持 WebDAV（PROPFIND）"); e.code = "HTTP"; throw e; }
    if (status === 0) { const e = new Error("无法连接服务器"); e.code = "NET"; throw e; }
    if (status >= 400) { const e = new Error("服务器返回 HTTP " + status); e.code = "HTTP"; throw e; }
    return String(res && res.text || "");
  }

  function wdParse(xml, origin, selfPath) {
    const out = [];
    if (!xml) return out;
    let doc = null;
    try { doc = new DOMParser().parseFromString(xml, "application/xml"); } catch (e) { return out; }
    if (!doc || !doc.getElementsByTagNameNS) return out;
    const self = (selfPath || "/").replace(/\/+$/, "") || "/";
    const absBase = origin + wdEncPath(self) + "/";
    const nodes = doc.getElementsByTagNameNS("*", "response");
    for (let i = 0; i < nodes.length; i += 1) {
      const n = nodes[i];
      const hrefEl = n.getElementsByTagNameNS("*", "href")[0];
      if (!hrefEl) continue;
      const path = wdDecPath(hrefEl.textContent, absBase);
      if (!path || path === self) continue;
      const part = path.split("/").filter(Boolean);
      if (!part.length) continue;
      const name = part[part.length - 1];
      const dir = n.getElementsByTagNameNS("*", "collection").length > 0;
      if (!dir && !WD_VIDEO.test(name)) continue;
      let size = 0;
      const sizeEl = n.getElementsByTagNameNS("*", "getcontentlength")[0];
      if (sizeEl) {
        const v = Number(String(sizeEl.textContent || "").trim());
        if (v > 0) size = v;
      }
      out.push({ name, path, parent: path.slice(0, path.lastIndexOf("/")) || "/", url: origin + wdEncPath(path), dir, size });
    }
    return out;
  }

  async function wdBuild(c) {
    const sp = wdSplit(c);
    if (!sp) throw new Error("未填写访问地址");
    const maxDepth = Math.max(1, Math.min(6, Number(c.depth) || 3));
    const start = sp.basePath || "/";
    const items = [];
    const queue = [{ path: start, depth: 0 }];
    const seen = new Set([start]);
    let dirs = 0;
    let okCount = 0;
    const t0 = Date.now();
    while (queue.length && dirs < WD_MAX_DIRS && items.length < WD_MAX_ITEMS && Date.now() - t0 < WD_TIME_BUDGET) {
      const batch = queue.splice(0, Math.max(1, Math.min(WD_CONC, WD_MAX_DIRS - dirs)));
      dirs += batch.length;
      const res = await Promise.all(batch.map(cur =>
        wdReq(sp.origin + wdEncPath(cur.path), c, "PROPFIND", 1, WD_BODY)
          .then(xml => ({ cur, xml }), e => ({ cur, e }))
      ));
      if (!okCount && res.length && res.every(r => !!r.e)) throw res[0].e;
      for (const r of res) {
        if (r.e) continue;
        okCount += 1;
        const list = wdParse(r.xml, sp.origin, r.cur.path);
        for (const it of list) {
          if (items.length >= WD_MAX_ITEMS) break;
          items.push(it);
          if (it.dir && r.cur.depth + 1 < maxDepth && !seen.has(it.path)) {
            seen.add(it.path);
            queue.push({ path: it.path, depth: r.cur.depth + 1 });
          }
        }
      }
      if (queue.length) await sleep(20 + Math.random() * 30);
    }
    const kids = new Map();
    for (const it of items) {
      if (it.dir) continue;
      const p = it.parent || "";
      let a = kids.get(p);
      if (!a) { a = []; kids.set(p, a); }
      a.push(it);
    }
    return { items, kids, ts: Date.now() };
  }

  function wdIndex(c) {
    const sp = wdSplit(c);
    if (!sp) return Promise.reject(new Error("未填写访问地址"));
    const maxDepth = Math.max(1, Math.min(6, Number(c.depth) || 3));
    const key = "webdav|" + sp.base + "|" + maxDepth;
    const hit = wdCache.get(key);
    if (hit && Date.now() - hit.ts < WD_TTL) return Promise.resolve(hit);
    if (wdFail && wdFail.key === key && Date.now() - wdFail.ts < WD_FAIL_TTL) return Promise.reject(new Error(wdFail.msg));
    if (wdBuilding && wdBuildKey === key) return wdBuilding;
    wdBuildKey = key;
    wdBuilding = wdBuild(c).then(rec => {
      rec.key = key;
      wdCache.set(key, rec);
      wdFail = null;
      return rec;
    }).catch(e => {
      wdFail = { key, ts: Date.now(), msg: errMsg(e) };
      throw e;
    }).finally(() => { wdBuilding = null; wdBuildKey = ""; });
    return wdBuilding;
  }

  function wdScore(m, code) {
    const n = normalizeKeepSeparator(m.name) || "";
    let s = n === code ? 0 : (n.indexOf(code) === 0 ? 4 : 8);
    if (m.dir) s += 6;
    if (!m.size) s += 1;
    return s;
  }

  function wdCodeMap(idx) {
    if (idx.__byCode) return idx.__byCode;
    const map = new Map();
    const addTo = (k, it) => {
      if (!k) return;
      let arr = map.get(k);
      if (!arr) { arr = []; map.set(k, arr); }
      if (arr.length < 60 && arr.indexOf(it) < 0) arr.push(it);
    };
    idx.items.forEach(it => {
      const base = it.dir ? it.name : it.name.replace(/\.[^.]+$/, "");
      const k = codeKeyOf(base);
      if (!k) return;
      addTo(k, it);
      const compact = k.replace(/[-_]/g, "");
      if (compact !== k) addTo(compact, it);
    });
    idx.__byCode = map;
    return map;
  }

  async function webdavSearch(code) {
    const c = provCfg("webdav");
    const idx = await wdIndex(c);
    const norm = normalizeKeepSeparator(code) || String(code || "");
    const map = wdCodeMap(idx);
    const list = new Map();
    const dirs = new Set();

    const add = it => {
      if (!it || list.has(it.path)) return;
      list.set(it.path, {
        provider: "webdav", id: it.path,
        name: it.dir ? it.name : it.name.replace(/\.[^.]+$/, ""),
        type: it.dir ? "Folder" : "Movie",
        typeLabel: it.dir ? "文件夹" : "视频",
        year: 0, seriesId: "", seriesName: "", season: 0, episode: 0, serverId: "",
        path: it.path, size: it.size || 0, url: it.url, dir: !!it.dir
      });
    };

    const cands = new Set();
    searchVariants(norm).forEach(k => {
      if (!k) return;
      const arr = map.get(k);
      if (arr) arr.forEach(it => cands.add(it));
    });

    for (const it of cands) {
      const base = it.dir ? it.name : it.name.replace(/\.[^.]+$/, "");
      if (!nameHasCode(base, norm)) continue;
      if (it.dir) dirs.add(it.path);
      add(it);
    }

    if (dirs.size) {
      if (idx.kids) {
        dirs.forEach(p => {
          const arr = idx.kids.get(p);
          if (!arr || !arr.length) return;
          arr.forEach(add);
          if (arr.some(it => list.has(it.path))) list.delete(p);
        });
      } else {
        for (const it of idx.items) {
          if (!it.dir && dirs.has(it.parent)) add(it);
        }
        dirs.forEach(p => {
          const hasChild = idx.items.some(it => !it.dir && it.parent === p && list.has(it.path));
          if (hasChild) list.delete(p);
        });
      }
    }

    return [...list.values()].sort((a, b) => wdScore(a, norm) - wdScore(b, norm)).slice(0, 30);
  }

  /* ============================================================
     13. Ark 匹配与播放
     ============================================================ */
  const arkCache = new Map();
  const arkPending = new Map();

  /* ============================================================
     Ark 检索缓存（照搬 115 匹配那套，避免频繁打 115 被风控）
       - IndexedDB 持久化：库 jmm_ark_cache / 表 entries，键带前缀
       - 有结果缓存 30 分钟；空结果缓存 10 分钟
         （115 原版空结果不入缓存；这里为了少打 115 特意缓存一小段）
       - 同一番号并发查询合并成一次
       - 出错后暂停 10 分钟（同 115 的 blockSearch），刷新页面也不解除
       - 只有手动「重新查询」才走 fresh 实时检索
     ============================================================ */
  const ARK_CACHE_DB = "jmm_ark_cache";
  const ARK_CACHE_STORE = "entries";
  const ARK_CACHE_PREFIX = "ark_list_cache_v1_";
  const ARK_FIND_PREFIX = "ark_find_cache_v1_";
  const ARK_CACHE_TTL = 1800 * 1000;
  const ARK_EMPTY_TTL = 10 * 60 * 1000;
  const ARK_BLOCK_MS = 10 * 60 * 1000;
  const ARK_BLOCK_KEY = "jmm_ark_blocked_until";
  let arkBlockUntil = 0;
  try { arkBlockUntil = Number(gmGetRaw(ARK_BLOCK_KEY, 0)) || 0; } catch (e) {}
  let arkDbPromise = null;

  function arkDb() {
    if (arkDbPromise) return arkDbPromise;
    arkDbPromise = new Promise(resolve => {
      try {
        const idb = typeof window !== "undefined" ? window.indexedDB : null;
        if (!idb || typeof idb.open !== "function") { resolve(null); return; }
        const req = idb.open(ARK_CACHE_DB, 1);
        req.onupgradeneeded = () => {
          try {
            if (!req.result.objectStoreNames.contains(ARK_CACHE_STORE)) req.result.createObjectStore(ARK_CACHE_STORE);
          } catch (e) {}
        };
        req.onsuccess = () => {
          try {
            req.result.onversionchange = () => { try { req.result.close(); } catch (e) {} arkDbPromise = null; };
          } catch (e) {}
          resolve(req.result);
        };
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch (e) { resolve(null); }
    });
    return arkDbPromise;
  }

  function arkDbGet(key) {
    return arkDb().then(db => db ? new Promise(res => {
      try {
        const r = db.transaction(ARK_CACHE_STORE, "readonly").objectStore(ARK_CACHE_STORE).get(key);
        r.onsuccess = () => res(r.result && typeof r.result === "object" ? r.result : null);
        r.onerror = () => res(null);
      } catch (e) { res(null); }
    }) : null).catch(() => null);
  }

  function arkDbPut(key, value) {
    return arkDb().then(db => db ? new Promise(res => {
      try {
        const tx = db.transaction(ARK_CACHE_STORE, "readwrite");
        tx.objectStore(ARK_CACHE_STORE).put({ value: value, cachedAt: Date.now() }, key);
        tx.oncomplete = () => res(true);
        tx.onerror = () => res(false);
        tx.onabort = () => res(false);
      } catch (e) { res(false); }
    }) : false).catch(() => false);
  }

  function arkDbDel(keys) {
    const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
    if (!list.length) return Promise.resolve(0);
    return arkDb().then(db => db ? new Promise(res => {
      try {
        const tx = db.transaction(ARK_CACHE_STORE, "readwrite");
        const st = tx.objectStore(ARK_CACHE_STORE);
        list.forEach(k => { try { st.delete(k); } catch (e) {} });
        tx.oncomplete = () => res(list.length);
        tx.onerror = () => res(0);
        tx.onabort = () => res(0);
      } catch (e) { res(0); }
    }) : 0).catch(() => 0);
  }

  function arkDbClearPrefixed(prefixes) {
    const list = (Array.isArray(prefixes) ? prefixes : [prefixes]).filter(Boolean);
    if (!list.length) return Promise.resolve(0);
    return arkDb().then(db => db ? new Promise(res => {
      try {
        const tx = db.transaction(ARK_CACHE_STORE, "readwrite");
        const st = tx.objectStore(ARK_CACHE_STORE);
        const keysReq = st.getAllKeys();
        let hit = [];
        keysReq.onsuccess = () => {
          hit = (keysReq.result || []).filter(k => list.some(p => String(k).indexOf(p) === 0));
          hit.forEach(k => { try { st.delete(k); } catch (e) {} });
        };
        keysReq.onerror = () => res(0);
        tx.oncomplete = () => res(hit.length);
        tx.onerror = () => res(0);
        tx.onabort = () => res(0);
      } catch (e) { res(0); }
    }) : 0).catch(() => 0);
  }

  /* 请求节流：真实检索之间至少隔 1.2~2 秒（带随机抖动），避免并发把 115 打爆 */
  let arkNetAt = 0;
  function arkPace() {
    const gap = 1200 + Math.floor(Math.random() * 800);
    const wait = Math.max(0, arkNetAt + gap - Date.now());
    arkNetAt = Date.now() + wait;
    return wait ? sleep(wait) : Promise.resolve();
  }

  function arkBlocked() { return Date.now() < arkBlockUntil; }  function arkBlockLeftText() {
    const m = Math.ceil((arkBlockUntil - Date.now()) / 60000);
    return (m > 0 ? m : 1) + " 分钟";
  }
  function arkBlock(ms) {
    arkBlockUntil = Date.now() + (Number(ms) || ARK_BLOCK_MS);
    try { gmSet(ARK_BLOCK_KEY, arkBlockUntil); } catch (e) {}
  }
  function arkUnblock() {
    if (!arkBlockUntil) return;
    arkBlockUntil = 0;
    try { gmSet(ARK_BLOCK_KEY, 0); } catch (e) {}
  }

  function arkCacheKeyFor(prefix, code) {
    return String(prefix || "") + String(code || "").trim().toUpperCase();
  }

  /* 未命中返回 undefined（和 115 的 getListCached 一致） */
  function arkReadCached(prefix, code) {
    const key = arkCacheKeyFor(prefix, code);
    return arkDbGet(key).then(rec => {
      if (!rec || !Array.isArray(rec.value)) return undefined;
      const at = Number(rec.cachedAt || 0);
      const ttl = rec.value.length ? ARK_CACHE_TTL : ARK_EMPTY_TTL;
      if (!at || Date.now() - at > ttl) { arkDbDel([key]); return undefined; }
      return rec.value;
    }).catch(() => undefined);
  }

  function arkWriteCached(prefix, code, items) {
    return arkDbPut(arkCacheKeyFor(prefix, code), Array.isArray(items) ? items : []);
  }

  /* 我们自己改名/删除后，立刻让这个番号的缓存失效（同 115 的 clearCached） */
  function arkDropCached(code) {
    const c = String(code || "").trim().toUpperCase();
    if (!c) return Promise.resolve(0);
    try { arkCache.clear(); } catch (e) {}
    return arkDbDel([arkCacheKeyFor(ARK_CACHE_PREFIX, c), arkCacheKeyFor(ARK_FIND_PREFIX, c)]);
  }

  function arkClearCacheDb() {
    try { arkCache.clear(); } catch (e) {}
    return arkDbClearPrefixed([ARK_CACHE_PREFIX, ARK_FIND_PREFIX]);
  }

  function arkCfg() {
    const a = (CONFIG && CONFIG.ark) || {};
    // 保留用户填写的地址原样:127.0.0.1 与 localhost 在不同网络环境(IPv4/IPv6、
    // Docker Desktop 的端口转发)下行为可能完全不同,不能擅自改写。
    const url = String(a.url || "").trim().replace(/\/+$/, "");
    return {
      url,
      user: String(a.user || "admin").trim() || "admin",
      pass: String(a.pass || "")
    };
  }
  function arkReady() {
    return !!(CONFIG && CONFIG.ark.enabled && arkCfg().url);
  }
  /* 匹配:列表徽标 + 详情播放(可在设置里单独关闭,不影响离线推送) */
  function arkMatchEnabled() {
    return !!(CONFIG && CONFIG.ark.enabled && CONFIG.ark.match !== false && arkCfg().url);
  }
  /* 离线推送:磁链旁「Ark离线」(与匹配独立) */
  function arkPushEnabled() {
    return !!(CONFIG && CONFIG.ark.enabled && CONFIG.ark.push !== false && arkCfg().url);
  }

  let arkProfile = null;
  let arkProfileAt = 0;
  let arkFailUntil = 0;
  let arkWarned = false;

  /* 可用连接列表:当前配置(含回环/局域网写法) + 旧版脚本保存的连接信息 */
  function arkProfiles() {
    const out = [];
    const add = (url, user, pass, legacy) => {
      url = String(url || "").trim().replace(/\/+$/, "");
      if (!url) return;
      const u = String(user || "admin").trim() || "admin";
      const p = String(pass || "");
      if (out.some(x => x.url === url && x.user === u && x.pass === p)) return;
      out.push({ url, user: u, pass: p, legacy: !!legacy });
    };
    const c = arkCfg();
    // 旧版脚本保存的连接信息优先:通常它才是已经连上 LitePan、索引完整的生产容器。
    // 若它不可用,再回落到当前设置里的地址(含回环/局域网写法)。
    add(gmGetRaw("cfg_litepan_sidecar_url", ""),
      gmGetRaw("cfg_litepan_sidecar_user", "admin"),
      gmGetRaw("cfg_litepan_sidecar_pass", ""), true);
    arkUrlCandidates(c.url).forEach(base => add(base, c.user, c.pass, false));
    return out;
  }

  function arkMarkFail(msg) {
    arkFailUntil = Date.now() + 60000;
    if (!arkWarned) {
      arkWarned = true;
      try { toast("Ark 未连接", String(msg || "请到右上角「JAV匹配设置 → Ark」检查地址和密码")); } catch (e) {}
    }
  }

  /* 选出一个真正能用的连接(健康检查 + X-Ark-Key 校验),缓存 10 分钟 */
  async function arkEnsureProfile() {
    const now = Date.now();
    if (arkProfile && now - arkProfileAt < 10 * 60 * 1000) return arkProfile;
    if (arkFailUntil > now) return null;
    let lastErr = "";
    for (const p of arkProfiles()) {
      try {
        const h = await jsonRequest(p.url + "/health", { method: "GET", timeout: 4000 });
        if (!h.status) { lastErr = p.url + "：" + (h.error || "不可达"); continue; }
        // 后端没有 /api/ark/index/status：用 /api/ark/play 空请求做鉴权探测。
        // 密码正确时 ark_guard 放行，接口因缺 file_id 返回 400；密码错误返回 401；404 说明是更旧版本，也视为可用。
        const k = await jsonRequest(p.url + "/api/ark/play", {
          method: "POST",
          timeout: 8000,
          headers: { "Content-Type": "application/json", "X-Ark-Key": p.pass },
          data: JSON.stringify({})
        });
        if (!k.status) { lastErr = p.url + "：" + (k.error || "不可达"); continue; }
        if (Number(k.status) === 401) {
          lastErr = p.url + "：" + ((k.data && k.data.error) || "账号或密码错误");
          continue;
        }
        if (Number(k.status) >= 500) {
          lastErr = p.url + "：服务异常(HTTP " + k.status + ")";
          continue;
        }
        // 200/400/404 均视为可用（400 表示认证通过但缺少 file_id，404 表示旧版容器）
        arkProfile = p;
        arkProfileAt = now;
        arkFailUntil = 0;
        if (p.legacy && CONFIG && CONFIG.ark) {
          const changed = CONFIG.ark.url !== p.url || CONFIG.ark.user !== p.user || CONFIG.ark.pass !== p.pass;
          CONFIG.ark.url = p.url;
          CONFIG.ark.user = p.user;
          CONFIG.ark.pass = p.pass;
          if (changed) {
            try { saveConfig(CONFIG); } catch (e) {}
            try { toast("Ark 已连接", "已自动改用旧版脚本保存的容器地址和账号"); } catch (e) {}
          }
        }
        return p;
      } catch (e) {
        lastErr = p.url + "：" + errMsg(e);
      }
    }
    arkMarkFail(lastErr || "地址不可达");
    return null;
  }

  async function arkApi(path, body, timeout) {
    const p = await arkEnsureProfile();
    if (!p) throw new Error("Ark 未连接：请检查 Ark 地址和账号密码");
    const r = await jsonRequest(p.url + path, {
      method: "POST",
      channel: "auto",
      timeout: timeout || 45000,
      headers: { "Content-Type": "application/json", "X-Ark-Key": p.pass },
      data: JSON.stringify(body || {})
    });
    if (!r.status) arkMarkFail(r.error || "请求超时");
    else if (Number(r.status) === 401) { arkProfile = null; arkFailUntil = 0; }
    const d = r.data || {};
    if (!r.ok || d.ok === false) {
      throw new Error(d.error || (r.status ? "HTTP " + r.status : (r.error || "网络不可达")));
    }
    return d;
  }

  async function arkSearch(code, opts) {
    const fresh = !!(opts && opts.fresh);
    if (!arkReady()) return [];
    const key = String(code || "").trim().toUpperCase();
    if (!key) return [];
    // 日常一律先读缓存(内存 → IndexedDB)，30 分钟内不打 115
    if (!fresh) {
      const mem = arkCache.get("s|" + key);
      if (mem && Date.now() < mem.exp) return mem.items;
      const cached = await arkReadCached(ARK_CACHE_PREFIX, key);
      if (cached !== undefined) return cached;
    }
    if (arkPending.has(key)) return arkPending.get(key);
    const task = (async () => {
      // fresh:true 仅用于手动「重新查询」；其余场景读 Ark 索引，少打 115
      await arkPace();
      const r = await arkApi("/api/ark/search", { keyword: key, fresh: fresh }, 60000);
      const items = (r.items || [])
        .filter(x => {
          if (!x || x.is_dir) return false;
          const name = String(x.name || "");
          const p = String(x.path || "");
          return VIDEO_RE.test(name) || VIDEO_RE.test(p);
        })
        .map(x => ({
          id: String(x.id == null ? "" : x.id),
          name: String(x.name || ""),
          path: String(x.path || "").replace(/^\/+/, ""),
          size: Number(x.size) || 0,
          is_dir: false,
          account_id: x.account_id,
          account_label: x.account_label || ""
        }));
      arkUnblock();
      arkCache.set("s|" + key, { items, exp: Date.now() + (items.length ? ARK_CACHE_TTL : ARK_EMPTY_TTL) });
      await arkWriteCached(ARK_CACHE_PREFIX, key, items);
      return items;
    })()
      .catch(e => {
        // 同 115：任何一次检索失败都暂停 10 分钟，避免连续打 115
        arkCache.delete("s|" + key);
        arkBlock();
        throw e;
      })
      .finally(() => { arkPending.delete(key); });
    arkPending.set(key, task);
    return task;
  }

  async function arkFindByCode(code, actors) {
    if (!arkReady()) return null;
    const r = await arkApi("/api/ark/find-by-code", {
      code: String(code || ""),
      actors: (actors || []).slice(0, 6)
    }, 50000);
    const items = (r.items || [])
      .filter(x => x && x.id && !x.is_dir)
      .map(x => ({
        id: String(x.id),
        name: String(x.name || ""),
        path: String(x.path || "").replace(/^\/+/, ""),
        size: Number(x.size) || 0,
        is_dir: false,
        account_id: x.account_id,
        account_label: x.account_label || ""
      }));
    return items.length ? { code: String(code || ""), items } : null;
  }

  /* 列表页兜底：Ark 搜索接口可能搜不到，改用「番号找片」（与详情页播放同一接口）
     同样走 30 分钟持久缓存，避免每次翻页都打 115 */
  async function arkFindCached(code, opts) {
    const fresh = !!(opts && opts.fresh);
    if (!arkReady()) return null;
    const norm = normalizeKeepSeparator(code);
    if (!norm) return null;
    const key = "find|" + norm;
    if (!fresh) {
      const mem = arkCache.get(key);
      if (mem && Date.now() < mem.exp) return mem.value;
      const cached = await arkReadCached(ARK_FIND_PREFIX, norm);
      if (cached !== undefined) return cached.length ? { code: norm, items: cached } : null;
    }
    if (arkPending.has(key)) return arkPending.get(key);
    let actors = [];
    try { actors = pageActors() || []; } catch (e) {}
    const task = (async () => {
      await arkPace();
      return arkFindByCode(norm, actors);
    })()
      .then(async v => {
        const items = (v && Array.isArray(v.items)) ? v.items : [];
        arkUnblock();
        arkCache.set(key, { value: v, exp: Date.now() + (items.length ? ARK_CACHE_TTL : ARK_EMPTY_TTL) });
        await arkWriteCached(ARK_FIND_PREFIX, norm, items);
        return v;
      })
      .catch(e => {
        arkCache.delete(key);
        arkBlock();
        throw e;
      })
      .finally(() => { arkPending.delete(key); });
    arkPending.set(key, task);
    return task;
  }

  async function arkResolve(code, opts) {
    const fresh = !!(opts && opts.fresh);
    if (!arkReady()) return null;
    const key = normalizeKeepSeparator(code);
    if (!key) return null;
    // 冷却期内静默跳过（手动重新查询除外），不去打 115
    if (!fresh && arkBlocked()) {
      warn("Ark 检索暂停中，剩余 " + arkBlockLeftText());
      return null;
    }
    try {
      const items = await arkSearch(key, { fresh: fresh });
      if (items.length) return { code: key, items };
    } catch (e) { warn("Ark 搜索失败", e); }
    try {
      if (fresh || isDetailPage()) {
        const hit = await arkFindCached(key, { fresh: fresh });
        if (hit) return hit;
      }
    } catch (e) { warn("Ark 实时找片失败", e); }
    return null;
  }

  function titleCodes() {
    const text = String((typeof document !== "undefined" && document.title) || "");
    const out = [];
    let m;
    const reFc2 = /\b(FC2[-_\s]?(?:PPV[-_\s]?)?\d{6,9})\b/ig;
    while ((m = reFc2.exec(text))) out.push(m[1].replace(/[\s_]+/g, "-").toUpperCase());
    const reStd = /\b([A-Z]{2,8}-\d{2,7})\b/ig;
    while ((m = reStd.exec(text))) out.push(m[1].toUpperCase());
    return [...new Set(out)].slice(0, 8);
  }

  function pageActors() {
    const sels = [
      '.movie-panel-info .panel-block a.actor-female',
      '.movie-panel-info .panel-block a[href*="/actors/"]',
      '.col-md-3.info p .genre a[href*="/star/"]',
      '#video_cast a[href*="vl_star.php"]',
      '.video-info a[href*="/star/"]',
      '.video-info a[href*="/actress/"]'
    ];
    const out = [];
    sels.forEach(sel => {
      try {
        document.querySelectorAll(sel).forEach(a => {
          const t = String(a.textContent || "").replace(/\s+/g, " ").trim();
          if (t && t.length <= 30 && out.indexOf(t) < 0) out.push(t);
        });
      } catch (e) {}
    });
    return out.slice(0, 30);
  }

  function closeArkPlayer() {
    const s = shadow;
    const ov = s && s.querySelector("#jmm-player-ov");
    const v = s && s.querySelector("#jmm-player-video");
    const hint = s && s.querySelector("#jmm-player-hint");
    if (v) {
      try { v.pause(); } catch (e) {}
      v.onloadedmetadata = null;
      v.oncanplay = null;
      v.onplaying = null;
      v.onerror = null;
      v.removeAttribute("src");
      try { v.load(); } catch (e) {}
    }
    if (ov) ov.hidden = true;
    if (hint) {
      hint.hidden = true;
      hint.textContent = "";
    }
    arkPlayerOpen = false;
    arkPlayerItem = null;
    arkPlayerUrl = "";
  }

  function openArkPlayer(url, item) {
    const s = uiRoot();
    const ov = s.querySelector("#jmm-player-ov");
    const v = s.querySelector("#jmm-player-video");
    const title = s.querySelector("#jmm-player-title");
    const hint = s.querySelector("#jmm-player-hint");
    if (!ov || !v) {
      openUrl(url);
      return;
    }
    arkPlayerUrl = url;
    arkPlayerItem = item || null;
    arkPlayerOpen = true;
    if (title) title.textContent = (item && item.name) || "Ark 播放";
    if (hint) {
      hint.hidden = false;
      hint.textContent = "正在加载视频…";
    }
    v.onloadedmetadata = null;
    v.oncanplay = null;
    v.onplaying = null;
    v.onerror = null;
    try { v.pause(); } catch (e) {}
    v.removeAttribute("src");
    try { v.load(); } catch (e) {}
    ov.hidden = false;
    const ready = () => { if (hint) hint.hidden = true; };
    v.onloadedmetadata = ready;
    v.oncanplay = ready;
    v.onplaying = ready;
    v.onerror = () => {
      if (!hint) return;
      hint.hidden = false;
      hint.textContent = "无法直接播放，请尝试「新标签打开」或重新查询";
    };
    v.src = url;
    try {
      const p = v.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (e) {}
  }

  async function arkPlayItem(item) {
    if (!item || !item.id || item.is_dir) {
      toast("Ark 播放", "该结果不是可播放的文件");
      return;
    }
    const r = await arkApi("/api/ark/play", {
      account_id: item.account_id,
      file_id: item.id,
      name: item.name,
      path: item.path || ""
    }, 45000);
    let url = String(r.url || "").trim();
    if (!url) throw new Error("服务未返回播放地址");
    const profile = await arkEnsureProfile();
    const base = String((profile && profile.url) || arkCfg().url || "").replace(/\/+$/, "");
    if (base) {
      try { url = new URL(url, base + "/").href; }
      catch (e) { if (url.charAt(0) === "/") url = base + url; }
    }
    let pathname = "";
    try { pathname = new URL(url).pathname; } catch (e) {}
    const kind = String(r.kind || "").toLowerCase();
    if (kind === "player" || /\/player\/?$/i.test(pathname)) {
      openUrl(url);
      return;
    }
    openArkPlayer(url, item);
  }

  async function arkPlayDirect(code, items, force) {
    try {
      if (!arkReady()) {
        toast("Ark 播放", "请先在设置里填写 Arkpan-push 地址与账号密码");
        return;
      }
      let list = items;
      let hitCode = code;
      if (!list) {
        const hit = await arkResolve(code, { fresh: !!force });
        if (!hit) { toast("Ark 播放", "Ark 里没有匹配到这个番号的文件（可能已经删除）"); return; }
        list = hit.items;
        hitCode = hit.code;
      }
      if (list.length === 1) { await arkPlayItem(list[0]); return; }
      arkChooser(hitCode, list);
    } catch (e) {
      toast("Ark 播放失败", errMsg(e));
    }
  }

  function arkChooser(code, items) {
    const key = String(code || "").trim();
    const rows = [{
      name: "🔄 重新查询 Ark",
      meta: "实时检索一次（会请求 115，请勿频繁点击）",
      actions: [{
        label: "刷新",
        primary: true,
        onClick: async () => {
          try {
            const hit = await arkResolve(key, { fresh: true });
            const bar = document.getElementById("jmm-detail-bar");
            const btn = bar && bar.querySelector('.jmm-play-btn[data-provider="ark"]');
            if (!hit || !hit.items.length) {
              if (btn) { try { btn.remove(); } catch (e) {} }
              if (bar && !bar.querySelector(".jmm-play-btn")) { try { bar.remove(); } catch (e) {} detailEmptyCode = key; detailEmptyAt = Date.now(); }
              closeChooser();
              toast("Ark 重新查询", "没有匹配到文件，已清掉旧记录");
              return;
            }
            if (btn) updateArkPlayBtn(btn, hit);
            arkChooser(key, hit.items);
            toast("Ark 重新查询", "共 " + hit.items.length + " 个文件");
          } catch (e) {
            toast("Ark 重新查询失败", errMsg(e));
          }
        }
      }]
    }];
    items.forEach(it => {
      rows.push({
        name: it.name || it.id,
        meta: [it.account_label, formatSize(it.size)].filter(Boolean).join(" · ") || "未返回文件信息",
        actions: [
          { label: "播放", primary: true, onClick: () => arkPlayItem(it) },
          { label: "所在目录", onClick: () => arkOpenFolder(it) },
          { label: "改名", onClick: () => arkRename(it, key) },
          { label: "删除", danger: true, onClick: () => arkDelete(it, items, key) }
        ]
      });
    });
    openChooser({
      title: (key || "") + " · Ark 匹配",
      desc: "共 " + items.length + " 个文件，可播放、打开所在目录、改名或删除。",
      rows: rows
    });
  }

  function arkOpenFolder(item) {
    const acc = item.account_id == null ? "" : String(item.account_id);
    const p = String(item.path || "");
    const i = p.lastIndexOf("/");
    const dir = i >= 0 ? p.slice(0, i) : "";
    openUrl(arkCfg().url + "/#ark=" + encodeURIComponent(acc) + ":" + encodeURIComponent(dir));
  }

  async function arkRename(item, code) {
    const name = window.prompt("重命名（Arkpan-push）", item.name || "");
    if (name == null) return;
    const nn = String(name).trim();
    if (!nn || nn === item.name) return;
    await arkApi("/api/ark/rename", {
      account_id: item.account_id,
      file_id: item.id,
      new_name: nn
    }, 30000);
    const p = String(item.path || "");
    const i = p.lastIndexOf("/");
    item.path = (i >= 0 ? p.slice(0, i) + "/" : "") + nn;
    item.name = nn;
    // 改名后让这个番号的缓存失效，下次查询拿到新数据（同 115 的 clearCached）
    if (code) arkDropCached(code); else arkCache.clear();
    toast("Ark 改名", "已改名为：" + nn);
  }

  async function arkDelete(item, items, code) {
    if (!window.confirm("确定删除这个文件吗？\n\n" + (item.name || item.id))) return;
    await arkApi("/api/ark/delete", {
      account_id: item.account_id,
      file_ids: [item.id]
    }, 30000);
    const i = (items || []).indexOf(item);
    if (i >= 0) items.splice(i, 1);
    if (code) arkDropCached(code); else arkCache.clear();
    toast("Ark 删除", "已删除：" + (item.name || item.id));
    if (!items || !items.length) closeChooser();
    resetInjected();
    scheduleScan(300);
  }

  /* ============================================================
     14. 连接测试 / 清空缓存
     ============================================================ */
  async function testProvider(id, override) {
    const p = PROVIDER_MAP[id];
    if (!p) return "未知服务";
    const c = Object.assign({}, provCfg(id), override || {});
    if (!c.url) return "请先填写访问地址";

    if (id === "webdav") {
      try {
        baseCache.delete(id + "|" + normBase(c.url));
        const sp = wdSplit(c);
        if (!sp) return "地址格式不正确";
        const xml = await wdReq(sp.base, c, "PROPFIND", 0, WD_BODY);
        const list = wdParse(xml, sp.origin, sp.basePath || "/");
        return "连接成功 · " + sp.base + " · 当前目录 " + list.length + " 项";
      } catch (e) {
        return "连接失败：" + errMsg(e);
      }
    }

    if (c.auth === "password" && (!c.user || !c.pass)) return "请填写用户名和密码";
    if (c.auth !== "password" && !c.token) return "请填写 API Key";
    try {
      baseCache.delete(id + "|" + normBase(c.url));
      tokenCache.delete(id);
      const base = await resolveBase(id, c);
      const auth = await ensureAuth(id, c, true);
      let info = null;
      try { info = await nasReq(base + "/System/Info", { headers: hdrs(auth.token) }); } catch (e) {}
      const name = (info && (info.ServerName || info.Name)) || "";
      const ver = (info && info.Version) || "";
      return "连接成功" + (name ? " · " + name : "") + (ver ? " · v" + ver : "") + " · " + base;
    } catch (e) {
      return "连接失败：" + errMsg(e);
    }
  }

  async function testArk(override) {
    const src = override || {};
    const raw = String(src.url || "").trim().replace(/\/+$/, "");
    const user = String(src.user || "admin").trim() || "admin";
    const pass = String(src.pass || "");
    const tries = [];
    const addTry = (url, u, p, legacy) => {
      url = String(url || "").trim().replace(/\/+$/, "");
      if (!url || tries.some(t => t.url === url)) return;
      tries.push({ url, user: String(u || "admin").trim() || "admin", pass: String(p || ""), legacy: !!legacy });
    };
    if (raw) arkUrlCandidates(raw).forEach(b => addTry(b, user, pass, false));
    // 旧版脚本的连接信息(升级后可能仍可用):当前配置失败时自动尝试
    addTry(gmGetRaw("cfg_litepan_sidecar_url", ""),
      gmGetRaw("cfg_litepan_sidecar_user", "admin"),
      gmGetRaw("cfg_litepan_sidecar_pass", ""), true);
    if (!tries.length) return "请先填写服务地址";
    let why = "";
    for (const t of tries) {
      const r = await jsonRequest(t.url + "/api/auth/login", {
        method: "POST",
        channel: "auto",
        timeout: 6000,
        headers: { "Content-Type": "application/json" },
        data: JSON.stringify({ username: t.user, password: t.pass })
      });
      const ok = !!(r.ok && r.data && r.data.ok === true);
      if (ok) {
        arkProfile = t;
        arkProfileAt = Date.now();
        arkFailUntil = 0;
        try {
          const s = uiRoot();
          const setVal = (k, v) => {
            const el = s && s.querySelector('[data-k="' + k + '"]');
            if (el) el.value = v;
          };
          if (t.url !== raw) setVal("ark.url", t.url);
          if (t.legacy) { setVal("ark.user", t.user); setVal("ark.pass", t.pass); }
          if (draft && draft.ark) {
            draft.ark.url = t.url;
            if (t.legacy) { draft.ark.user = t.user; draft.ark.pass = t.pass; }
          }
        } catch (e) {}
        if (t.legacy) return "连接成功 · 已自动改用旧版脚本的连接信息，请点保存";
        if (t.url !== raw) return "连接成功 · 已自动改用 " + t.url;
        return "连接成功 · 账号密码验证通过";
      }
      why = String((r.data && r.data.error) || (r.status ? "HTTP " + r.status : (r.error || "网络不可达")));
    }
    const hint = /超时|不可达|失败/.test(why)
      ? "（Chrome 请点地址栏的「本地网络访问」并允许；也可改用 NAS 的局域网地址）"
      : "";
    return "连接失败：" + (why || "网络不可达") + hint;
  }

  function clearAllCaches() {
    nasCache.clear();
    nasPending.clear();
    baseCache.clear();
    basePending.clear();
    tokenCache.clear();
    authPending.clear();
    indexMemory.clear();
    indexPending.clear();
    indexFail.clear();
    indexWarm.forEach(t => { try { clearTimeout(t); } catch (e) {} });
    indexWarm.clear();
    indexStoreCache = null;
    try { if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(INDEX_KEY); } catch (e) {}
    wdCache.clear();
    wdFail = null;
    arkCache.clear();
    arkPending.clear();
    arkUnblock();
    try { arkClearCacheDb(); } catch (e) {}
    try { if (typeof window !== "undefined" && window.__JMM_CLEARED__) window.__JMM_CLEARED__(); } catch (e) {}
  }

  /* ============================================================
     15. 页面识别
     ============================================================ */
  function detectSite() {
    const h = String(location.hostname || "").toLowerCase();
    if (/javdb/.test(h)) return "javdb";
    if (/javbus|dmmsee|busfan|busdmm/.test(h)) return "javbus";
    if (/javlibrary|javlib|r86m|s87n|f101w|c99i|y94i|e100k/.test(h)) return "javlibrary";
    if (/ltxlib/.test(h)) return "ltxlib";
    if (/javrate/.test(h)) return "javrate";
    if (/sehuatang/.test(h)) return "sehuatang";
    if (/169bbs/.test(h)) return "bbs169";
    if (/hjd2048/.test(h)) return "hjd";
    if (/sukebei|nyaa\.si/.test(h)) return "sukebei";
    if (/(?:^|\.)(?:missav\.(?:ws|ai|com|live)|missav123\.com|njavtv\.com)$/.test(h)) return "missav";
    if (/jable/.test(h)) return "jable";
    if (/supjav/.test(h)) return "supjav";
    if (/123av/.test(h)) return "av123";
    if (/fc2cmadb/.test(h)) return "fc2";
    return "other";
  }

  function isDetailPage() {
    const site = detectSite();
    if (site === "javdb") return /\/v\//.test(location.pathname) || !!document.querySelector(".movie-panel-info");
    if (site === "javbus") return !!document.querySelector(".container .info") || !!document.querySelector(".container > h3");
    if (site === "javlibrary") return !!document.querySelector("#video_info, #video_title, .post-title") || /[?&]v=/.test(location.search);
    if (site === "fc2") return !!document.querySelector(".card-body, table.table") && !!document.querySelector("h1, .card-body h2");
    if (site === "jable") return /\/videos\//.test(location.pathname);
    if (site === "supjav") return /\/\d+\.html$/i.test(location.pathname) || !!document.querySelector(".post-meta > h2, .video-info, .video-detail");
    if (site === "javrate") return /\/movie\/detail\//i.test(location.pathname) || !!document.querySelector("h1 + .movie-info");
    if (site === "av123") return /\/v\//.test(location.pathname) || !!document.querySelector(".watch__title");
    if (site === "missav") {
      const h1 = document.querySelector('h1[class*="text-nord6"], .watch__title, h1');
      return !!(h1 && extractCode(h1.textContent || ""));
    }
    if (site === "bbs169" || site === "sehuatang" || site === "hjd") {
      return /(?:thread-\d+|viewthread|mod=viewthread)/i.test(location.href) ||
        !!document.querySelector("#thread_subject, h1#subject_tpc, h1.ts");
    }
    if (site === "sukebei") return /\/view\//.test(location.pathname) || !!document.querySelector(".panel-title");
    if (site === "ltxlib") return false;
    return !!document.querySelector(".video-info, .video-detail, .watch__title, .post-title") && !document.querySelector(".movie-list .item, .videothumblist .video");
  }

  function listAnchors() {
    const site = detectSite();
    const out = [];
    const seen = new Set();
    const push = (a, card, allowNoImg) => {
      if (!a || !card) return;
      if (!allowNoImg && (!card.querySelector || !card.querySelector("img"))) return;
      if (seen.has(card)) return;
      seen.add(card);
      out.push({ anchor: a, card });
    };
    try {
      if (site === "javdb") {
        document.querySelectorAll('a.box[href*="/v/"]').forEach(a => {
          push(a, a.closest(".item") || a.closest(".movie-list-item") || a.parentElement);
        });
      } else if (site === "javbus") {
        document.querySelectorAll("a.movie-box[href]").forEach(a => {
          push(a, a.closest(".movie-box") || a);
        });
      } else if (site === "javlibrary") {
        document.querySelectorAll(".videothumblist .video > a[href], .videothumblist .videos > .video > a[href]").forEach(a => {
          push(a, a.closest(".video") || a.parentElement);
        });
      } else if (site === "ltxlib") {
        document.querySelectorAll("article.card[data-code], .card[data-code]").forEach(card => {
          const a = card.querySelector("a[href]") || card;
          push(a, card);
        });
      } else if (site === "missav") {
        document.querySelectorAll(".thumbnail").forEach(card => {
          const a = card.querySelector('a[href][title], a[href]') || card;
          push(a, card);
        });
      } else if (site === "bbs169" || site === "sehuatang" || site === "hjd") {
        document.querySelectorAll('a[href*="thread-"], a[href*="mod=viewthread"], a[href*="viewthread"]').forEach(a => {
          push(a, a.closest("tr, li, .thread, tbody, .list") || a.parentElement, true);
        });
      } else if (site === "sukebei") {
        document.querySelectorAll('.torrent-list tbody tr td:nth-child(2) a[href*="/view/"], a[href*="/view/"]').forEach(a => {
          push(a, a.closest("tr") || a.parentElement, true);
        });
      } else {
        document.querySelectorAll(
          '.post h3 a[href], .post-meta h2 a[href], .card__title a[href], .video-img-box .detail .title a[href], ' +
          '.video-img-box h6.title a[href], .card .title a[href], .video-title a[href], .video-img-box a[href], ' +
          'a.movie-box[href], a.box[href], a[href*="/v/"], a[title][href]'
        ).forEach(a => {
          push(a, a.closest(".card, .video, .item, .thumbnail, .video-img-box, .post, .grid") || a.parentElement);
        });
      }
    } catch (e) { warn("列表解析失败", e); }
    return out;
  }

  function cardCode(anchor, card) {
    const texts = [];
    if (anchor) {
      ["title", "aria-label", "data-code"].forEach(k => {
        const v = anchor.getAttribute && anchor.getAttribute(k);
        if (v) texts.push(v);
      });
      texts.push(anchor.textContent || "");
      texts.push(anchor.getAttribute && anchor.getAttribute("href") || "");
    }
    if (card) {
      ["data-code", "data-id", "data-avid"].forEach(k => {
        const v = card.getAttribute && card.getAttribute(k);
        if (v) texts.push(v);
      });
      [".video-title", ".title", ".id", ".photo-info", ".card-title", ".video-title a", "h3", "h2"].forEach(sel => {
        let el = null;
        try { el = card.querySelector(sel); } catch (e) {}
        if (el) texts.push(el.textContent || "");
      });
    }
    for (const t of texts) {
      const c = extractCode(String(t || "").slice(0, 400));
      if (c) return normalizeKeepSeparator(c);
    }
    return "";
  }

  function titleHost(card, anchor, site) {
    if (!card || !card.querySelector) return anchor || null;
    try {
      if (site === "javdb") return card.querySelector(".video-title") || card.querySelector(".title") || anchor;
      if (site === "javbus") return card.querySelector(".photo-info span") || card.querySelector(".photo-info") || anchor;
      if (site === "javlibrary") return card.querySelector(".title") || card.querySelector(".id") || anchor;
      if (site === "ltxlib") return card.querySelector(".title, .card-title") || card;
      if (site === "missav") return card.querySelector("h6.title, .title, .video-title") || anchor;
      if (site === "javrate") return card.querySelector(".detail .title, .title, h6") || anchor;
      if (site === "bbs169" || site === "sehuatang" || site === "hjd" || site === "sukebei") return anchor.parentElement || anchor;
      if (site === "fc2") return card.querySelector(".card-body h2, .card-title, h2") || anchor;
      return card.querySelector(".video-title, .title, .card-title, .detail .title, h6.title, .video-title a") || anchor;
    } catch (e) { return anchor || null; }
  }

  function ensureBadgeWrap(host) {
    if (!host) return null;
    for (let i = 0; i < host.children.length; i += 1) {
      if (host.children[i].classList && host.children[i].classList.contains("jmm-badge-wrap")) return host.children[i];
    }
    const wrap = document.createElement("span");
    wrap.className = "jmm-badge-wrap";
    host.insertBefore(wrap, host.firstChild);
    return wrap;
  }

  function makeBadge(meta, code, items, onClick) {
    const b = document.createElement("span");
    b.className = "jmm-badge";
    b.dataset.provider = meta.id;
    b.dataset.code = code;
    b.style.setProperty("--jmm-color", meta.color);

    const kinds = accentKinds(items, code);
    const accents = document.createElement("span");
    accents.className = "jmm-badge-accents";
    kinds.forEach(k => {
      const seg = document.createElement("i");
      seg.className = "jmm-badge-accent";
      seg.style.background = KIND_COLOR[k] || KIND_COLOR.normal;
      accents.appendChild(seg);
    });
    b.appendChild(accents);

    const dot = document.createElement("i");
    dot.className = "jmm-badge-dot";
    b.appendChild(dot);

    const name = document.createElement("span");
    name.className = "jmm-badge-name";
    name.textContent = meta.label;
    b.appendChild(name);

    const word = document.createElement("span");
    word.className = "jmm-badge-word";
    word.textContent = "匹配";
    b.appendChild(word);

    if (items.length > 1) {
      const cnt = document.createElement("span");
      cnt.className = "jmm-badge-count";
      cnt.textContent = "×" + items.length;
      b.appendChild(cnt);
    }

    const tail = meta.id === "webdav" ? "点击打开文件（多结果可选）" : "点击在 " + meta.label + " 中播放";
    const lines = items.slice(0, 6).map(m =>
      [m.name, m.year ? "(" + m.year + ")" : "", m.size ? formatSize(m.size) : ""].filter(Boolean).join(" ")
    );
    b.title = meta.label + " 匹配 " + items.length + " 个（" + kinds.map(k => KIND_LABEL[k] || k).join("、") + "）：\n" +
      lines.join("\n") + (items.length > 6 ? "\n…" : "") + "\n" + tail;

    b.addEventListener("click", ev => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      try { onClick(ev); } catch (e) { warn("徽标点击失败", e); }
    }, true);
    return b;
  }

  function nasChooser(p, items, code) {
    const isDav = p.id === "webdav";
    const rows = [{
      name: "🔄 重新查询 " + p.label,
      meta: "实时向服务器查询（跳过本地索引和缓存），删掉的文件不会再显示",
      actions: [{ label: "刷新", primary: true, onClick: () => { refreshDetailAll(code); } }]
    }];
    items.forEach(m => {
        const ud = m.userData || {};
        const meta = [
          m.typeLabel,
          m.year ? String(m.year) : "",
          m.size ? formatSize(m.size) : "",
          !isDav ? playMetaText(ud) : ""
        ].filter(Boolean).join(" · ") || "未返回文件信息";
        const actions = [];
        if (isDav) {
          actions.push({ label: "打开", primary: true, onClick: () => openNasItem(p, m) });
          if (m.url) actions.push({ label: "复制", onClick: () => { copyText(m.url); toast("已复制", "文件直链已复制到剪贴板"); } });
        } else {
          actions.push({ label: "播放", primary: true, onClick: () => openNasItem(p, m) });
          actions.push({
            label: ud.favorite ? "★ 取消收藏" : "☆ 收藏",
            onClick: async () => {
              await nasUserOp(p.id, m, ud.favorite ? "unfavorite" : "favorite");
              await refreshUserData(p.id, m);
              toast(p.label, ud.favorite ? "已取消收藏" : "已收藏");
              closeChooser();
              nasChooser(p, items, code);
            }
          });
          actions.push({
            label: ud.played ? "标记为未看" : "标记为已看",
            onClick: async () => {
              await nasUserOp(p.id, m, ud.played ? "unplayed" : "played");
              await refreshUserData(p.id, m);
              toast(p.label, ud.played ? "已标记为未看" : "已标记为已看");
              closeChooser();
              nasChooser(p, items, code);
            }
          });
          actions.push({
            label: "删除",
            danger: true,
            onClick: async () => {
              if (!window.confirm("确定从 " + p.label + " 删除这个媒体文件？\n\n" + (m.name || m.id))) return;
              await nasUserOp(p.id, m, "delete");
              const idx = items.indexOf(m);
              if (idx >= 0) items.splice(idx, 1);
              toast(p.label, "已删除：" + (m.name || m.id));
              nasCache.clear();
              dropIndex(p.id);
              resetInjected();
              scheduleScan(500);
              closeChooser();
              if (items.length) nasChooser(p, items, code);
            }
          });
        }
        rows.push({ name: m.name || m.id, meta, actions });
      });
    openChooser({
      title: code + " 的 " + p.label + " 匹配",
      desc: isDav
        ? "共 " + items.length + " 个结果，可打开文件直链或复制链接。"
        : "共 " + items.length + " 个结果：可播放、收藏、标记已看或删除。",
      rows: rows
    });
  }

  function upsertNasBadge(card, anchor, g, code) {
    if (!g || !g.provider || !provBadgesOn(g.provider.id)) return false;
    const a = anchor && anchor.isConnected ? anchor : (card && card.querySelector ? card.querySelector("a[href]") : null);
    if (!a) return false;
    const site = detectSite();
    const host = titleHost(card, a, site);
    if (!host) return false;
    const wrap = ensureBadgeWrap(host);
    if (!wrap) return false;
    const sel = '.jmm-badge[data-provider="' + g.provider.id + '"][data-code="' + code + '"]';
    if (wrap.querySelector(sel)) return true;
    const badge = makeBadge(g.provider, code, g.items, () => {
      // 列表页徽标始终打开结果列表(即使只有一个),里面可播放/收藏/已看/删除
      nasChooser(g.provider, g.items, code);
    });
    wrap.appendChild(badge);
    return true;
  }

  function upsertArkBadge(card, anchor, hit) {
    if (!CONFIG || CONFIG.ark.match === false || CONFIG.ark.badges === false) return false;
    const a = anchor && anchor.isConnected ? anchor : (card && card.querySelector ? card.querySelector("a[href]") : null);
    if (!a) return false;
    const site = detectSite();
    const host = titleHost(card, a, site);
    if (!host) return false;
    const wrap = ensureBadgeWrap(host);
    if (!wrap) return false;
    const sel = '.jmm-badge[data-provider="ark"][data-code="' + hit.code + '"]';
    if (wrap.querySelector(sel)) return true;
    const badge = makeBadge(ARK_META, hit.code, hit.items, () => arkChooser(hit.code, hit.items));
    wrap.appendChild(badge);
    return true;
  }

  /* ============================================================
     16. 详情页
     ============================================================ */
  function detailSelectors() {
    const site = detectSite();
    if (site === "javdb") {
      return {
        anchors: ["h2.title", ".video-detail h2.title", ".movie-panel-info"],
        texts: ["h2.title", ".movie-panel-info .panel-block:first-child", "#video_title", ".video-title"]
      };
    }
    if (site === "javbus") {
      return {
        anchors: [".container > h3", ".container h3", ".container .info"],
        texts: [".container > h3", ".container h3", ".container .info"]
      };
    }
    if (site === "javlibrary") {
      return {
        anchors: ["#video_title", ".post-title", "#video_info"],
        texts: ["#video_title", ".post-title", "#video_id", "#video_info"]
      };
    }
    if (site === "javrate") {
      return { anchors: ["h1", ".movie-detail h1"], texts: ["h1", ".movie-title", ".detail-title"] };
    }
    if (site === "jable") {
      return { anchors: [".header-left > h4", "h1"], texts: [".header-left > h4", "h1", ".video-title"] };
    }
    if (site === "supjav") {
      return { anchors: [".post-meta > h2", ".clearfix.post-meta > h2", "h1"], texts: [".post-meta > h2", "h1", ".video-title"] };
    }
    if (site === "av123") {
      return { anchors: [".watch__title", "h1"], texts: [".watch__title", "h1", ".video-title"] };
    }
    if (site === "missav") {
      return {
        anchors: ['h1[class*="text-nord6"]', ".watch__title", "h1"],
        texts: ['h1[class*="text-nord6"]', ".watch__title", ".video-title", "h1"]
      };
    }
    if (site === "fc2") {
      return {
        anchors: ["table.table tr:first-child td", "h1", ".card-body h2"],
        texts: ["table.table tr:first-child td", ".card-body h2", "h1", ".card-title"]
      };
    }
    if (site === "bbs169" || site === "sehuatang") {
      return { anchors: ["#thread_subject", "h1.ts", "h1"], texts: ["#thread_subject", "h1.ts", "h1"] };
    }
    if (site === "hjd") {
      return { anchors: ["h1#subject_tpc", "h1"], texts: ["h1#subject_tpc", "h1"] };
    }
    if (site === "sukebei") {
      return { anchors: [".panel-title", "h1"], texts: [".panel-title", "h1"] };
    }
    return {
      anchors: ["h1", ".watch__title", ".post-title", ".video-title", ".video-info"],
      texts: ["h1", ".watch__title", ".post-title", ".video-title", ".video-info"]
    };
  }

  function detailInfo() {
    const sels = detailSelectors();
    const fc2 = detectSite() === "fc2";
    let anchor = null;
    for (const s of sels.anchors) {
      try { anchor = document.querySelector(s); } catch (e) {}
      if (anchor) break;
    }
    const texts = [];
    sels.texts.forEach(s => {
      let el = null;
      try { el = document.querySelector(s); } catch (e) {}
      if (el) texts.push(el.textContent || "");
    });
    const og = document.querySelector('meta[property="og:title"]');
    if (og && og.content) texts.push(og.content);
    texts.push(document.title || "");
    for (const t of texts) {
      const c = extractCode(String(t || "").slice(0, 500), fc2 ? { allowBareNumber: true } : null);
      if (c) return { code: normalizeKeepSeparator(c), anchor };
    }
    return { code: "", anchor };
  }

  function ensureDetailBar(anchor) {
    let bar = document.getElementById("jmm-detail-bar");
    if (bar && bar.isConnected) return bar;
    bar = document.createElement("div");
    bar.id = "jmm-detail-bar";
    bar.className = "jmm-detail-bar";
    const mount = detailMount();
    if (mount) {
      mount.appendChild(bar);
    } else if (anchor && anchor.parentNode) {
      anchor.insertAdjacentElement("afterend", bar);
    } else {
      return null;
    }
    return bar;
  }

  /* javdb 详情页把播放条放在右侧信息栏底部（海报面板右下角），其余站点仍跟在标题后 */
  function detailMount() {
    if (detectSite() !== "javdb") return null;
    const info = document.querySelector(".movie-panel-info");
    if (info) return info;
    return document.querySelector(".movie-panel");
  }

  function makePlayBtn(p, items, code, stateBox) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "jmm-play-btn";
    btn.dataset.provider = p.id;
    btn.dataset.code = code;
    btn.style.setProperty("--jmm-color", p.color);
    btn.textContent = "▶ " + p.label + " 播放";
    if (items.length > 1) {
      const cnt = document.createElement("span");
      cnt.className = "jmm-play-btn-count";
      cnt.textContent = "×" + items.length;
      btn.appendChild(cnt);
    }

    const bar = document.createElement("i");
    bar.className = "jmm-play-progress";
    bar.style.width = "0%";
    btn.appendChild(bar);

    const item = items[0];
    let chip = null;
    if (stateBox && p.id !== "webdav" && item) {
      chip = document.createElement("span");
      chip.className = "jmm-state-chip";
      chip.hidden = true;
      stateBox.appendChild(chip);
    }

    const paint = () => {
      if (p.id === "webdav" || !item) return;
      const ud = item.userData;
      if (!ud) {
        bar.style.width = "0%";
        bar.hidden = true;
        if (chip) chip.hidden = true;
        return;
      }
      let pct = 0;
      if (ud.played) pct = 100;
      else if (ud.position > 0 && item.runtime > 0) {
        pct = Math.max(1, Math.min(100, Math.round((ud.position / item.runtime) * 100)));
      }
      bar.style.width = pct + "%";
      bar.hidden = pct <= 0;
      if (!chip) return;
      chip.textContent = "";
      chip.hidden = false;
      if (stateBox) stateBox.hidden = false;
      const dot = document.createElement("i");
      dot.className = "jmm-state-dot";
      dot.style.background = p.color;
      chip.appendChild(dot);
      const label = document.createElement("b");
      label.textContent = p.label;
      chip.appendChild(label);
      const state = document.createElement("span");
      state.className = ud.played ? "jmm-state-played" : "jmm-state-unplayed";
      state.textContent = ud.played ? "已看" : "未看";
      chip.appendChild(state);
      if (ud.favorite) {
        const fav = document.createElement("span");
        fav.className = "jmm-state-fav";
        fav.textContent = "★ 收藏";
        chip.appendChild(fav);
      }
      if (!ud.played && pct > 0) {
        chip.appendChild(document.createTextNode(pct + "% · 看到 " + fmtPosition(ud.position)));
      }
    };

    btn.title = items.length > 1
      ? "共 " + items.length + " 个结果，点击选择"
      : [item && item.name, item && item.size ? formatSize(item.size) : ""].filter(Boolean).join(" · ");
    if (p.id !== "webdav" && item) {
      btn.title += "\n右键：收藏 / 标记已看 / 删除";
      btn.addEventListener("contextmenu", ev => {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        nasContextMenu(p, items, code, { x: ev.clientX, y: ev.clientY, paint });
      }, true);
      refreshUserData(p.id, item).then(() => paint());
    }
    paint();

    btn.addEventListener("click", ev => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (items.length > 1) nasChooser(p, items, code);
      else openNasItem(p, items[0]);
    }, true);

    return btn;
  }

  function nasContextMenu(p, items, code, opt) {
    const item = items[0];
    if (!item) return;
    const ud = item.userData || { played: false, favorite: false, position: 0 };
    const entries = [
      {
        label: "▶ 播放",
        onClick: () => { if (items.length > 1) nasChooser(p, items, code); else openNasItem(p, item); }
      },
      {
        label: ud.favorite ? "★ 取消收藏" : "☆ 收藏",
        onClick: async () => {
          await nasUserOp(p.id, item, ud.favorite ? "unfavorite" : "favorite");
          await refreshUserData(p.id, item);
          if (opt && opt.paint) opt.paint();
          toast(p.label, ud.favorite ? "已取消收藏" : "已收藏");
        }
      },
      {
        label: ud.played ? "标记为未看" : "标记为已看",
        onClick: async () => {
          await nasUserOp(p.id, item, ud.played ? "unplayed" : "played");
          await refreshUserData(p.id, item);
          if (opt && opt.paint) opt.paint();
          toast(p.label, ud.played ? "已标记为未看" : "已标记为已看");
        }
      }
    ];
    if (items.length > 1) {
      entries.push({ label: "查看全部 " + items.length + " 个结果…", onClick: () => nasChooser(p, items, code) });
    }
    entries.push({ sep: true });
    entries.push({
      label: "删除媒体文件",
      danger: true,
      onClick: async () => {
        if (!window.confirm("确定从 " + p.label + " 删除这个媒体文件？\n\n" + (item.name || item.id))) return;
        await nasUserOp(p.id, item, "delete");
        toast(p.label, "已删除：" + (item.name || item.id));
        nasCache.clear();
        dropIndex(p.id);
        resetInjected();
        scheduleScan(500);
      }
    });
    openActionMenu(opt.x, opt.y, p.label + " · " + (item.name || item.id), entries);
  }

  function updateArkPlayBtn(btn, hit) {
    if (!btn || !hit) return;
    try { btn.dataset.code = hit.code; } catch (e) {}
    const n = (hit.items || []).length;
    if (!n) { try { btn.remove(); } catch (e) {} return; }
    // 点播/右键都用最新列表，别再用创建时捕获的旧 items
    try { btn._jmmItems = hit.items.slice(); } catch (e) {}
    const cnt = btn.querySelector(".jmm-play-btn-count");
    if (n > 1) {
      if (cnt) cnt.textContent = "×" + n;
      else {
        const c = document.createElement("span");
        c.className = "jmm-play-btn-count";
        c.textContent = "×" + n;
        btn.appendChild(c);
      }
    } else if (cnt) {
      try { cnt.remove(); } catch (e) {}
    }
  }

  function makeArkPlayBtn(hit) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "jmm-play-btn";
    btn.dataset.provider = "ark";
    btn.dataset.code = hit.code;
    btn.style.setProperty("--jmm-color", ARK_META.color);
    btn.textContent = "▶ Ark 播放";
    try { btn._jmmItems = hit.items.slice(); } catch (e) {}
    if (hit.items.length > 1) {
      const cnt = document.createElement("span");
      cnt.className = "jmm-play-btn-count";
      cnt.textContent = "×" + hit.items.length;
      btn.appendChild(cnt);
    }
    btn.title = "左键直接播放 · 右键候选列表（播放 / 所在目录 / 改名 / 删除）";
    btn.addEventListener("click", ev => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      // 用按钮上最新的列表（重新查询后会被 updateArkPlayBtn 更新）
      const list = btn._jmmItems || hit.items;
      arkPlayDirect(btn.dataset.code || hit.code, list);
    }, true);
    btn.addEventListener("contextmenu", ev => {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      arkChooser(btn.dataset.code || hit.code, btn._jmmItems || hit.items);
    }, true);
    return btn;
  }

  /* ============================================================
     17. 扫描调度
     ============================================================ */
  let badgeRun = 0;
  let detailToken = 0;
  let detailEmptyCode = "";
  let detailEmptyAt = 0;
  let detailForceCode = "";
  const ARK_LIST_LIMIT = 60;
  const ARK_FIND_LIMIT = 20;
  let arkListUsed = 0;
  let arkFindUsed = 0;

  function resetInjected() {
    badgeRun += 1;
    detailToken += 1;
    detailEmptyCode = "";
    detailEmptyAt = 0;
    detailForceCode = "";
    try {
      document.querySelectorAll(".jmm-badge-wrap").forEach(el => { try { el.remove(); } catch (e) {} });
    } catch (e) {}
    try {
      const bar = document.getElementById("jmm-detail-bar");
      if (bar) bar.remove();
    } catch (e) {}
    try {
      document.querySelectorAll("[data-jmm-done]").forEach(el => {
        try {
          delete el.dataset.jmmDone;
          delete el.dataset.jmmCode;
          delete el.dataset.jmmHit;
          delete el.dataset.jmmArk;
        } catch (e) {}
      });
    } catch (e) {}
    try {
      document.querySelectorAll(".jmm-ark-offline").forEach(el => { try { el.remove(); } catch (e) {} });
      document.querySelectorAll("[data-jmm-ark-offline]").forEach(el => {
        try { delete el.dataset.jmmArkOffline; } catch (e) {}
      });
    } catch (e) {}
    if (pushOpen) closePushDialog();
    arkListUsed = 0;
    arkFindUsed = 0;
  }

  /* Ark 请求单独限流:即使 Ark 卡住,也不占用 NAS 徽标的并发名额 */
  let arkActive = 0;
  const arkWaiters = [];
  function arkSlot() {
    if (arkActive < 3) { arkActive += 1; return Promise.resolve(); }
    return new Promise(resolve => arkWaiters.push(resolve));
  }
  function arkFree() {
    arkActive = Math.max(0, arkActive - 1);
    const next = arkWaiters.shift();
    if (next) { arkActive += 1; next(); }
  }

  async function matchCard(job, run) {
    const anchor = job.anchor;
    const card = job.card;
    const code = job.code;
    if (run !== badgeRun) return;
    let hitCount = 0;
    let arkChecked = false;

    const nasTask = (async () => {
      try {
        if (CONFIG.nas.enabled && CONFIG.nas.badges && anyProvReady()) {
          await matchAllProviders(code, g => {
            try {
              if (upsertNasBadge(card, anchor, g, code)) hitCount += 1;
            } catch (e) { warn("插入徽标失败", e); }
          });
        }
      } catch (e) { warn("NAS 匹配失败", e); }
    })();

    const arkTask = (async () => {
      await arkSlot();
      try {
        if (!arkMatchEnabled() || !CONFIG || CONFIG.ark.badges === false) { arkChecked = true; return; }
        if (arkListUsed >= ARK_LIST_LIMIT) return;
        arkListUsed += 1;
        let hit = null;
        try {
          hit = await arkResolve(code);
        } catch (e) { warn("Ark 匹配失败", e); }
        if (!hit) {
          // 等 NAS 结果：只为已经匹配到资源的卡片做实时找片，避免整页狂刷
          try { await nasTask; } catch (e) {}
          if (hitCount > 0 && arkFindUsed < ARK_FIND_LIMIT) {
            arkFindUsed += 1;
            try {
              hit = await arkFindCached(code);
              arkChecked = true;
            } catch (e) { warn("Ark 实时找片失败", e); }
          } else if (hitCount === 0) {
            arkChecked = true;
          }
        }
        if (hit && hit.items && hit.items.length && run === badgeRun) {
          try {
            if (upsertArkBadge(card, anchor, hit)) hitCount += 1;
            arkChecked = true;
          } catch (e) { warn("插入 Ark 徽标失败", e); }
        }
        if (hit) arkChecked = true;
      } finally {
        try { if (run === badgeRun) card.dataset.jmmArk = arkChecked ? "1" : "0"; } catch (e) {}
        arkFree();
      }
    })();

    // 只等 NAS:Ark 单独在后台跑,Ark 超时/不可用不会再拖慢 Emby 徽标
    await nasTask;
    arkTask.catch(() => {});
    if (run === badgeRun) {
      try {
        card.dataset.jmmDone = "1";
        card.dataset.jmmHit = hitCount ? "1" : "0";
        card.dataset.jmmArk = arkChecked ? "1" : "0";
      } catch (e) {}
    }
  }

  function cardAlreadyDone(card, code) {
    if (!card || !card.dataset) return false;
    if (card.dataset.jmmDone !== "1" || card.dataset.jmmCode !== code) return false;
    // Ark 还没查过（被限流）就下一轮继续
    if (arkMatchEnabled() && card.dataset.jmmArk !== "1") return false;
    if (card.dataset.jmmHit !== "1") return true;
    // 命中过但站点重新渲染掉了徽标，需要补回
    try { return !!card.querySelector(".jmm-badge-wrap"); } catch (e) { return true; }
  }

  async function scanList() {
    if (!anyBadges()) return;
    const nasOn = CONFIG.nas.enabled && availableBadgeProviders().length > 0;
    const arkOn = arkMatchEnabled() && CONFIG.ark.badges !== false;
    if (!nasOn && !arkOn) return;
    const run = badgeRun;
    arkListUsed = 0;
    arkFindUsed = 0;
    const entries = listAnchors();
    const jobs = [];
    const seenCards = new Set();
    for (const entry of entries) {
      if (!entry.anchor || !entry.anchor.isConnected) continue;
      const code = cardCode(entry.anchor, entry.card);
      if (!code) continue;
      const card = entry.card;
      if (!card) continue;
      if (cardAlreadyDone(card, code)) continue;
      if (seenCards.has(card)) continue;
      seenCards.add(card);
      jobs.push({ anchor: entry.anchor, card, code });
    }
    if (!jobs.length) return;
    let i = 0;
    const worker = async () => {
      while (i < jobs.length && run === badgeRun) {
        const job = jobs[i];
        i += 1;
        if (!job.card) continue;
        try { job.card.dataset.jmmCode = job.code; } catch (e) {}
        await matchCard(job, run);
      }
    };
    await Promise.all([worker(), worker(), worker()]);
  }

  /* 手动「重新查询」：清掉该番号在所有服务（Emby/Jellyfin/飞牛/WebDAV/Ark）的缓存，
     重建详情栏并强制走实时查询，避免删掉的文件还挂在按钮上 */
  function refreshDetailAll(code) {
    const key = normalizeKeepSeparator(code);
    if (!key) return;
    detailEmptyCode = "";
    detailEmptyAt = 0;
    detailForceCode = code;
    PROVIDERS.forEach(p => {
      try { nasCache.delete(p.id + "|" + key); } catch (e) {}
      // 本地索引里也可能存着已删除的条目，一并丢掉，下次重建
      try { dropIndex(p.id); } catch (e) {}
    });
    try { arkDropCached(key); } catch (e) {}
    const bar = document.getElementById("jmm-detail-bar");
    if (bar) { try { bar.remove(); } catch (e) {} }
    try { closeChooser(); } catch (e) {}
    toast("重新查询", "正在向各服务实时查询…");
    scheduleScan(0);
  }

  async function scanDetail() {
    const info = detailInfo();
    if (!info.code) return;
    // 手动刷新时这一次强制实时查询（跳过缓存/本地索引）
    const force = !!detailForceCode && detailForceCode === info.code;
    if (force) detailForceCode = "";
    const nasOn = CONFIG.nas.enabled && PROVIDERS.some(p => provReady(p.id) && provDetailOn(p.id));
    const arkOn = arkMatchEnabled() && CONFIG.ark.detail !== false;
    if (!nasOn && !arkOn) return;

    const existing = document.getElementById("jmm-detail-bar");
    if (existing && existing.dataset.code === info.code && existing.dataset.state === "done") {
      // 已渲染过就不再重复查(结果有 30 分钟缓存；要刷新请点栏里的「重新查询」)
      return;
    }
    if (!existing && detailEmptyCode === info.code) {
      // 之前没找到:等缓存过期(空结果 10 分钟)后再试，避免反复请求
      if (!arkOn || Date.now() - Number(detailEmptyAt || 0) < ARK_EMPTY_TTL) return;
      detailEmptyCode = "";
    }

    const token = ++detailToken;
    if (existing) { try { existing.remove(); } catch (e) {} }
    const anchor = info.anchor || document.querySelector("h1") || document.querySelector(".container") || document.body;
    const bar = ensureDetailBar(anchor);
    if (!bar) return;
    bar.dataset.code = info.code;
    bar.dataset.state = "loading";

    const status = document.createElement("span");
    status.className = "jmm-detail-status";
    status.textContent = "匹配中…";
    bar.appendChild(status);

    const stateBox = document.createElement("div");
    stateBox.className = "jmm-detail-states";
    stateBox.hidden = true;
    bar.appendChild(stateBox);

    const failures = [];
    let found = 0;
    const add = btn => {
      if (token !== detailToken || !bar.isConnected) return;
      found += 1;
      try { bar.insertBefore(btn, stateBox); } catch (e) { bar.appendChild(btn); }
    };

    const tasks = [];
    if (nasOn) {
      PROVIDERS.forEach(p => {
        if (!provReady(p.id) || !provDetailOn(p.id)) return;
        tasks.push(
          searchProvider(p.id, info.code, { live: true, refresh: force })
            .then(items => { if (items.length) add(makePlayBtn(p, items, info.code, stateBox)); })
            .catch(e => { failures.push(p.label + "：" + errMsg(e)); })
        );
      });
    }
    if (arkOn) {
      tasks.push(
        (force ? arkResolve(info.code, { fresh: true }) : arkResolve(info.code))
          .then(hit => { if (hit && hit.items.length) add(makeArkPlayBtn(hit)); })
          .catch(e => { failures.push("Ark：" + errMsg(e)); })
      );
    }
    await Promise.all(tasks);
    if (token !== detailToken) return;
    bar.dataset.state = "done";
    if (!found) {
      if (failures.length) {
        // 保留错误提示，避免每轮扫描重复请求；手动「重新扫描」可重置
        status.textContent = "匹配失败 · " + failures[0];
        status.style.color = "#dc2626";
      } else {
        detailEmptyCode = info.code;
        detailEmptyAt = Date.now();
        status.textContent = "未找到匹配资源";
        setTimeout(() => {
          if (token !== detailToken) return;
          if (bar.isConnected) bar.remove();
        }, 6000);
      }
      try { stateBox.remove(); } catch (e) {}
      return;
    }
    try { status.remove(); } catch (e) {}
    // 「重新查询」：只有用户主动点才走 fresh 实时检索（少打 115，防风控）
    if (arkOn) {
      const rb = document.createElement("button");
      rb.type = "button";
      rb.className = "jmm-ark-refresh";
      rb.textContent = "↻ 重新查询";
      rb.title = "实时重新查询所有服务（跳过缓存，删掉的文件不再显示）";
      rb.addEventListener("click", ev => {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        refreshDetailAll(info.code);
      }, true);
      try { bar.insertBefore(rb, stateBox); } catch (e) { bar.appendChild(rb); }
    }
    try {
      const hasChip = [...stateBox.children].some(el => !el.hidden);
      if (!hasChip) stateBox.remove();
      else stateBox.hidden = false;
    } catch (e) {}
  }

  function scheduleScan(delay) {
    if (scanTimer) clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanTimer = null;
      runScan();
    }, delay == null ? 260 : delay);
  }

  let magnetTimer = null;

  /* 磁链旁的「Ark 离线」不依赖详情/列表匹配,单独调度,避免被慢请求拖到几十秒后 */
  function scheduleMagnetScan(delay) {
    if (magnetTimer) return;
    magnetTimer = setTimeout(() => {
      magnetTimer = null;
      try { scanMagnetButtons(); } catch (e) { warn("Ark 离线按钮注入失败", e); }
    }, delay == null ? 120 : delay);
  }

  async function runScan() {
    if (!CONFIG) return;
    if (scanning) { scanAgain = true; return; }
    scanning = true;
    // 先注入磁链按钮,不等后面的匹配请求
    try { scanMagnetButtons(); } catch (e) { warn("Ark 离线按钮注入失败", e); }
    try {
      if (isDetailPage()) await scanDetail();
      else await scanList();
    } catch (e) {
      warn("页面扫描失败", e);
    } finally {
      // 再补一次:匹配过程中新加载出来的磁链行
      try { scanMagnetButtons(); } catch (e) { warn("Ark 离线按钮注入失败", e); }
      scanning = false;
      if (scanAgain && !scanTimer) {
        scanAgain = false;
        scheduleScan(140);
      }
    }
  }

  /* ============================================================
     18. 页面监听 / SPA 路由
     ============================================================ */
  let lastHref = "";

  function hasJmmMark(n) {
    try {
      if (!n || n.nodeType !== 1) return false;
      if (n.id === "jmm-root" || n.id === "jmm-detail-bar" || n.id === "jmm-page-style") return true;
      if (n.classList && (n.classList.contains("jmm-badge") || n.classList.contains("jmm-badge-wrap") ||
        n.classList.contains("jmm-play-btn") || n.classList.contains("jmm-detail-bar") ||
        n.classList.contains("jmm-ark-offline"))) return true;
      if (n.closest && n.closest("#jmm-root")) return true;
      return false;
    } catch (e) { return false; }
  }

  function mutationMatters(records) {
    for (let i = 0; i < records.length; i += 1) {
      const r = records[i];
      try {
        if (r.target && r.target.closest && r.target.closest("#jmm-root")) continue;
      } catch (e) {}
      const added = r.addedNodes || [];
      const removed = r.removedNodes || [];
      let matters = false;
      for (let j = 0; j < added.length; j += 1) {
        const n = added[j];
        if (n.nodeType === 3) { if (String(n.textContent || "").trim()) matters = true; }
        else if (n.nodeType === 1 && !hasJmmMark(n)) matters = true;
      }
      for (let j = 0; j < removed.length; j += 1) {
        const n = removed[j];
        if (n.nodeType === 3) { if (String(n.textContent || "").trim()) matters = true; }
        else if (n.nodeType === 1) {
          // 别的脚本把我们的「Ark离线」按钮删掉/整块重绘时,必须重扫把它补回来
          try {
            if ((n.classList && n.classList.contains("jmm-ark-offline")) ||
              (n.querySelector && n.querySelector(".jmm-ark-offline"))) matters = true;
            else if (!hasJmmMark(n)) matters = true;
          } catch (e) { matters = true; }
        }
      }
      if (matters) return true;
    }
    return false;
  }

  function onRouteChange() {
    try { resetInjected(); } catch (e) {}
    scheduleMagnetScan(60);
    scheduleScan(160);
  }

  function watchPage() {
    try {
      const obs = new MutationObserver(records => {
        if (document.hidden) return;
        if (mutationMatters(records)) {
          scheduleMagnetScan(120);
          scheduleScan();
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) { warn("MutationObserver 失败", e); }

    lastHref = String(location.href || "");
    setInterval(() => {
      const href = String(location.href || "");
      if (href !== lastHref) {
        lastHref = href;
        onRouteChange();
      }
    }, 750);

    window.addEventListener("popstate", onRouteChange, true);
    window.addEventListener("hashchange", onRouteChange, true);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) { scheduleMagnetScan(80); scheduleScan(160); }
    }, true);

    // 懒加载列表兜底
    setInterval(() => {
      if (document.hidden) return;
      scheduleMagnetScan(0);
      if (scanning) return;
      scheduleScan(0);
    }, 8000);
  }

  /* ============================================================
     19. 启动
     ============================================================ */
  function init() {
    try { migrateFromOld(); } catch (e) { warn("配置迁移失败", e); }
    try { CONFIG = loadConfig(); } catch (e) { CONFIG = defaultConfig(); }

    injectPageStyle();
    try { uiRoot(); } catch (e) { warn("界面初始化失败", e); }

    window.__JMM_CLEARED__ = () => { resetInjected(); scheduleScan(80); };

    registerMenu();
    watchPage();
    scheduleMagnetScan(80);
    scheduleScan(320);
    log("已启动 v" + VERSION);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
