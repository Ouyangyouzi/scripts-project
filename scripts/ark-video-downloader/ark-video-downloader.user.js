// ==UserScript==
// @name         ARK视频下载器
// @namespace    https://github.com/yourusername/ark-video-downloader
// @version      0.14
// @description  v0.14 修复匹配未按后端固定搜索范围执行的问题：Emby/Ark 标题匹配严格限定在后端「M3U8 推送下载」固定搜索目录（本地搜索逐目录传 scope:"dir"+path，只查固定目录）；移除 v0.12/v0.13 的跨范围全局回退、本地根目录全盘遍历与固定范围下的 115 直连兜底；推送/订阅作者文件夹匹配只用后端 match-folders 固定范围结果；匹配缓存按范围隔离并补充诊断提示，恢复 v0.7 的范围规则并保留 v0.13 的并发提速与音量设置
// @author       Optimized Community
// @match        *://*/*
// @exclude      *://*.google.com/*
// @exclude      *://*.baidu.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_setClipboard
// @grant        unsafeWindow
// @run-at       document-start
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdn.jsdelivr.net/npm/m3u8-parser@7.2.0/dist/m3u8-parser.min.js
// ==/UserScript==

(function() {
    'use strict';

    // ========== 环境检测 ==========
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        console.error('【ARK视频下载器】该脚本仅支持在浏览器的用户脚本管理器中运行！');
        return;
    }

    // ==================== 默认配置中心 ====================
    const DEFAULT_CONFIG = {
        maxConcurrent: 8,
        timeout: 45000,
        retryCount: 5,
        fileNamePrefix: '',
        useGMdownload: true,
        localRecordRetention: { mode: 'global', limit: 50 },
        backendRecordRetention: { mode: 'global', limit: 50 },
        pinnedPushFolder: false,
        pinnedPushAuthor: '',
        pinnedPushAuthorName: '',
        defaultRecordTab: 'local',
        theme: 'dark',
        accentColor: 'blue',
        floatingColor: '#f43f5e',
        subFloatingColor: '#f59e0b',
        externalPlayer: 'builtin',
        playerVolume: 100,
        playerMuted: true,
        qualityPreference: 'all',
        qualitySelection: ['2160P', '1080P', '720P', '480P', '360P'],
        pushResolutionCache: {},
        embyMatch: { enabled: false, url: '', auth: 'apikey', token: '', user: '', pass: '' },
        arkMatch: { enabled: true, url: '', user: 'admin', pass: '' }
    };

    const TITLE_RULES = {
        default: [/^(.+?)\s*[-_|]\s*.*$/],
        'youtube.com': [/^(.+?)\s*-\s*YouTube$/],
        'bilibili.com': [/^(.+?)\s*[-_|]\s*哔哩哔哩.*$/],
    };

    // ==================== 播放组件按需加载（hls.js / mpegts.js） ====================
    // v0.5 起不再用 @require 常驻这两个库（合计约 670KB），只有第一次需要时才从 CDN 拉取一次并缓存。
    const PlayerLibs = {
        defs: {
            hls: {
                url: 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js',
                find() {
                    try { if (typeof Hls !== 'undefined' && Hls) return Hls; } catch (_) {}
                    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow && unsafeWindow.Hls) return unsafeWindow.Hls; } catch (_) {}
                    try { if (typeof window !== 'undefined' && window && window.Hls) return window.Hls; } catch (_) {}
                    return null;
                }
            },
            mpegts: {
                url: 'https://cdn.jsdelivr.net/npm/mpegts.js@1.8.0/dist/mpegts.min.js',
                find() {
                    try { if (typeof mpegts !== 'undefined' && mpegts) return mpegts; } catch (_) {}
                    try { if (typeof unsafeWindow !== 'undefined' && unsafeWindow && unsafeWindow.mpegts) return unsafeWindow.mpegts; } catch (_) {}
                    try { if (typeof window !== 'undefined' && window && window.mpegts) return window.mpegts; } catch (_) {}
                    return null;
                }
            }
        },
        pending: {},
        load(name) {
            const def = this.defs[name];
            if (!def) return Promise.resolve(null);
            const hit = def.find();
            if (hit) return Promise.resolve(hit);
            if (this.pending[name]) return this.pending[name];
            const task = new Promise(resolve => {
                let settled = false;
                const finish = () => {
                    if (settled) return;
                    settled = true;
                    try { delete PlayerLibs.pending[name]; } catch (_) {}
                    let lib = null;
                    try { lib = def.find(); } catch (_) {}
                    resolve(lib || null);
                };
                const evalText = (text) => {
                    try { new Function(text + '\n//# sourceURL=' + def.url)(); } catch (_) {}
                    finish();
                };
                const viaXhr = () => {
                    try {
                        if (typeof GM_xmlhttpRequest !== 'function') { finish(); return; }
                        GM_xmlhttpRequest({
                            method: 'GET',
                            url: def.url,
                            timeout: 20000,
                            onload: (res) => {
                                const text = res && res.responseText;
                                if (res && res.status >= 200 && res.status < 300 && text) evalText(text);
                                else finish();
                            },
                            onerror: finish,
                            ontimeout: finish
                        });
                    } catch (_) { finish(); }
                };
                try {
                    const script = document.createElement('script');
                    script.src = def.url;
                    script.async = true;
                    script.onload = finish;
                    script.onerror = () => { try { script.remove(); } catch (_) {} viaXhr(); };
                    (document.head || document.documentElement).appendChild(script);
                    setTimeout(() => { if (!settled && !def.find()) finish(); }, 15000);
                } catch (_) { viaXhr(); }
            });
            this.pending[name] = task;
            return task;
        }
    };

    // ==================== 工具函数库 ====================
    const Utils = {
        getConfig() {
            const saved = GM_getValue('m3u8_downloader_settings', {});
            const config = { ...DEFAULT_CONFIG, ...saved };
            delete config.saveSubdirectory; // v6移除保存子目录设置，兼容清理旧配置
            return config;
        },
        saveConfig(newConfig) {
            const current = this.getConfig();
            const merged = { ...current, ...newConfig };
            delete merged.saveSubdirectory;
            GM_setValue('m3u8_downloader_settings', merged);
            return merged;
        },
        extractTitle() {
            // 文件名直接使用完整网页标题，不再按网站规则截取，也不自动添加前缀。
            // 仅替换操作系统不允许出现在文件名中的字符，避免保存失败。
            let title = String(document.title || '').trim();
            title = title.replace(/[\\/:*?"<>|]/g, '_').replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
            // Windows 文件名不能以空格或句点结尾。
            title = title.replace(/[ .]+$/g, '');
            if (!title || title === '.' || title === '..') title = `video_${Date.now()}`;
            return title;
        },
        resolutionLabelFromHeightValue(value) {
            const n = Math.round(Number(value) || 0);
            if (n <= 0) return '';
            // 1280P/1920P 这类标签实际是宽度，按短边换算成常见的高度标注。
            const widthMap = { 640: 360, 854: 480, 1280: 720, 1366: 768, 1920: 1080, 2560: 1440, 3840: 2160 };
            if (widthMap[n]) return widthMap[n] + 'P';
            return n + 'P';
        },
        resolutionLabelFromDimensions(width, height) {
            const w = Number(width) || 0, h = Number(height) || 0;
            if (w > 0 && h > 0) return this.resolutionLabelFromHeightValue(Math.min(w, h));
            if (h > 0) return this.resolutionLabelFromHeightValue(h);
            if (w > 0) return this.resolutionLabelFromHeightValue(w);
            return '';
        },
        normalizeResolutionLabel(raw) {
            const s = String(raw == null ? '' : raw).trim();
            if (!s) return '';
            const p = s.match(/(?:^|[^0-9])(\d{3,4})\s*[pP](?:[^0-9]|$)/);
            if (p) return this.resolutionLabelFromHeightValue(Number(p[1]));
            const k = s.match(/(?:^|[^a-zA-Z0-9])(4k|8k)(?:[^a-zA-Z0-9]|$)/i);
            if (k) return k[1].toUpperCase();
            const wh = s.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/);
            if (wh) return this.resolutionLabelFromDimensions(Number(wh[1]), Number(wh[2]));
            if (/^\d{3,4}$/.test(s)) return this.resolutionLabelFromHeightValue(Number(s));
            return s.slice(0, 16);
        },
        formatResolutionHeight(height) {
            const h = Number(height) || 0;
            return h > 0 ? Math.round(h) + 'P' : '';
        },
        guessResolutionFromText(text) {
            const raw = String(text || '');
            const p = raw.match(/(?:^|[^0-9])(\d{3,4})\s*[pP](?:[^0-9]|$)/);
            if (p) return this.resolutionLabelFromHeightValue(Number(p[1]));
            const k = raw.match(/(?:^|[^a-zA-Z0-9])(4k|8k)(?:[^a-zA-Z0-9]|$)/i);
            if (k) return k[1].toUpperCase();
            const wh = raw.match(/(\d{3,4})\s*[x×]\s*(\d{3,4})/);
            if (wh) return this.resolutionLabelFromDimensions(Number(wh[1]), Number(wh[2]));
            return '';
        },
        // ===== 分辨率档位与画质筛选（v0.6 检测分辨率设置） =====
        qualityHeight(stream) {
            const s = stream && typeof stream === 'object' ? stream : { label: stream };
            let h = Number(s.height) || 0;
            const raw = String(s.label || s.resolution || (typeof stream === 'string' ? stream : '') || '').trim();
            if (!h) {
                const m = raw.match(/(\d{3,4})/);
                if (m) h = Number(m[1]);
            }
            if (!h && /(?:^|[^a-z0-9])(4k|8k)(?:[^a-z0-9]|$)/i.test(raw)) h = 2160;
            // 1280P/1920P/3840P 这类宽度标注换算成常见高度
            if (h === 1280) h = 720;
            else if (h === 1920) h = 1080;
            else if (h === 3840 || h === 4096) h = 2160;
            else if (h === 720) h = 720;
            return h;
        },
        qualityBucket(stream) {
            const h = this.qualityHeight(stream);
            if (!(h > 0)) return '';
            if (h >= 2160) return '2160P';
            if (h >= 1440) return '1440P';
            if (h >= 1080) return '1080P';
            if (h >= 720) return '720P';
            if (h >= 480) return '480P';
            return '360P';
        },
        // 按设置里的「检测分辨率」筛选清晰度列表（高→低）：all 全部、highest 仅最高、custom 仅勾选档位（没命中则回退最高）。
        filterQualityStreams(streams, cfgOverride) {
            const list = (Array.isArray(streams) ? streams : []).filter(s => s && s.url);
            if (!list.length) return [];
            const cfg = cfgOverride && typeof cfgOverride === 'object' ? cfgOverride : this.getConfig();
            const pref = ['all', 'highest', 'custom'].includes(cfg.qualityPreference) ? cfg.qualityPreference : 'all';
            const sorted = list.slice().sort((a, b) =>
                (this.qualityHeight(b) - this.qualityHeight(a)) || ((Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0)));
            if (pref === 'highest') return [sorted[0]];
            if (pref === 'custom') {
                const sel = Array.isArray(cfg.qualitySelection) ? cfg.qualitySelection : [];
                const hit = sorted.filter(s => {
                    const b = this.qualityBucket(s);
                    return b && sel.includes(b);
                });
                return hit.length ? hit : [sorted[0]];
            }
            return sorted;
        },
        // 判断两个播放地址是否属于同一个视频（忽略 query/hash，比较路径里最长的数字 ID 或同目录同名文件）。
        sameVideoUrl(a, b) {
            const clean = u => String(u || '').split(/[?#]/)[0];
            const pa = clean(a), pb = clean(b);
            if (!pa || !pb) return false;
            if (pa === pb) return true;
            let ha = '', hb = '';
            try { ha = new URL(pa).host; } catch (_) {}
            try { hb = new URL(pb).host; } catch (_) {}
            if (ha && hb && ha !== hb) return false;
            const longest = s => { const m = s.match(/\d{4,}/g) || []; return m.sort((x, y) => y.length - x.length)[0] || ''; };
            const ia = longest(pa), ib = longest(pb);
            if (ia && ib && ia.length >= 5 && ia === ib) return true;
            if (ia && ib) return false;
            let ba = '', bb = '';
            try { ba = new URL(pa).pathname.split('/').pop() || ''; } catch (_) {}
            try { bb = new URL(pb).pathname.split('/').pop() || ''; } catch (_) {}
            return !!(ba && ba === bb);
        },
        // 同一视频的分组键（路径里最长的 5 位以上数字 ID，例如 Pornhub 的 viewkey/视频 ID）；没有则返回空串。
        videoGroupKey(url) {
            let p = '';
            try { p = new URL(String(url || ''), location.href).pathname; } catch (_) { p = String(url || '').split(/[?#]/)[0]; }
            const runs = p.match(/\d{5,}/g) || [];
            if (!runs.length) return '';
            return runs.sort((a, b) => b.length - a.length)[0];
        },
        // 解析从 start 位置开始的 JSON 数组源码（支持字符串里的括号和转义）。
        readJsonArray(text, start) {
            const src = String(text || '');
            let depth = 0, inStr = false, esc = false;
            for (let i = start; i < src.length; i++) {
                const ch = src[i];
                if (inStr) {
                    if (esc) { esc = false; continue; }
                    if (ch === '\\') { esc = true; continue; }
                    if (ch === '"') inStr = false;
                    continue;
                }
                if (ch === '"') { inStr = true; continue; }
                if (ch === '[') depth++;
                else if (ch === ']') {
                    depth--;
                    if (depth === 0) return src.slice(start, i + 1);
                }
            }
            return '';
        },
        // 从页面内联脚本里的播放器配置（如 Pornhub 的 flashvars.mediaDefinitions）提取同一视频的全部 HLS 清晰度地址。
        extractPageQualityStreams() {
            const now = Date.now();
            const key = String(location.href);
            const cache = this._pageQualityCache;
            if (cache && cache.key === key && now < cache.exp) return cache.list;
            const list = [];
            const seen = new Set();
            try {
                const scripts = Array.from(document.querySelectorAll('script:not([src])'));
                for (const sc of scripts) {
                    const text = sc.textContent || '';
                    if (text.indexOf('mediaDefinitions') < 0) continue;
                    let idx = text.indexOf('"mediaDefinitions"');
                    if (idx < 0) idx = text.indexOf('mediaDefinitions');
                    const arrStart = text.indexOf('[', idx);
                    if (idx < 0 || arrStart < 0) continue;
                    const arrText = this.readJsonArray(text, arrStart);
                    if (!arrText) continue;
                    let arr = null;
                    try { arr = JSON.parse(arrText); } catch (_) { arr = null; }
                    if (!Array.isArray(arr)) continue;
                    arr.forEach(it => {
                        if (!it || typeof it !== 'object') return;
                        const format = String(it.format || '').toLowerCase();
                        if (format && format !== 'hls') return;
                        const url = String(it.videoUrl || it.video_url || it.url || '').trim();
                        if (!/^https?:\/\//i.test(url) || !/\.m3u8?(?:$|[?#])/i.test(url)) return;
                        const h = Number(it.height) || 0;
                        const w = Number(it.width) || 0;
                        const label = this.resolutionLabelFromDimensions(w, h) || (h > 0 ? h + 'P' : this.normalizeResolutionLabel(it.quality || ''));
                        if (!label) return;
                        const dedupe = url;
                        if (seen.has(dedupe)) return;
                        seen.add(dedupe);
                        list.push({ url, label, height: h, width: w, bandwidth: 0 });
                    });
                }
            } catch (_) {}
            list.sort((a, b) => (this.qualityHeight(b) - this.qualityHeight(a)));
            // 没找到画质清单时只缓存很短时间，页面脚本/播放器配置稍后加载也能很快补上。
            this._pageQualityCache = { key, ts: now, exp: now + (list.length ? 4000 : 1000), list };
            return list;
        },
        formatDurationClock(seconds) {
            const s = Math.max(0, Math.round(Number(seconds) || 0));
            if (!s) return '';
            const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
            const mm = String(m).padStart(2, '0'), ss = String(sec).padStart(2, '0');
            return h ? (h + ':' + mm + ':' + ss) : (m + ':' + ss);
        },
        fetchText(url, timeout = 8000, extraHeaders) {
            return new Promise(resolve => {
                try {
                    const headers = Object.assign({ 'Referer': window.location.href, 'Origin': window.location.origin }, extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : {});
                    GM_xmlhttpRequest({
                        method: 'GET',
                        url,
                        headers,
                        timeout,
                        onload: (res) => resolve(res && res.status >= 200 && res.status < 300 ? String(res.responseText || '') : ''),
                        onerror: () => resolve(''),
                        ontimeout: () => resolve('')
                    });
                } catch (_) { resolve(''); }
            });
        },
        parseM3u8Master(text, baseUrl) {
            const lines = String(text || '').split(/\r?\n/);
            const variants = [];
            let attrs = null;
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line) continue;
                if (line.startsWith('#EXT-X-STREAM-INF:')) {
                    const attrText = line.slice('#EXT-X-STREAM-INF:'.length);
                    attrs = {};
                    const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
                    let m;
                    while ((m = re.exec(attrText))) {
                        attrs[m[1]] = String(m[2] || '').replace(/^"|"$/g, '').trim();
                    }
                    continue;
                }
                if (line.startsWith('#')) continue;
                if (attrs) {
                    let width = 0, height = 0;
                    const res = String(attrs.RESOLUTION || '').match(/^(\d+)\s*[x×]\s*(\d+)$/i);
                    if (res) { width = Number(res[1]) || 0; height = Number(res[2]) || 0; }
                    const resolution = Utils.resolutionLabelFromDimensions(width, height) || (attrs.NAME ? Utils.normalizeResolutionLabel(attrs.NAME) : '');
                    variants.push({
                        url: Utils.resolveUrl(line, baseUrl),
                        width, height,
                        bandwidth: Number(attrs.BANDWIDTH) || 0,
                        name: attrs.NAME || '',
                        resolution
                    });
                    attrs = null;
                }
            }
            return variants;
        },
        parseM3u8Duration(text) {
            let total = 0;
            for (const rawLine of String(text || '').split(/\r?\n/)) {
                const line = rawLine.trim();
                if (!line.startsWith('#EXTINF:')) continue;
                const num = line.slice('#EXTINF:'.length).split(',')[0].trim();
                const v = parseFloat(num);
                if (Number.isFinite(v) && v > 0) total += v;
            }
            return total;
        },
        async probeM3u8(url, timeout = 8000, extraHeaders) {
            const key = String(url || '').trim();
            if (!key) return null;
            if (!this._m3u8ProbeCache) this._m3u8ProbeCache = new Map();
            const hdr = extraHeaders && typeof extraHeaders === 'object' ? extraHeaders : null;
            const cacheKey = key + (hdr && hdr.Referer ? '|' + hdr.Referer : '');
            const cached = this._m3u8ProbeCache.get(cacheKey);
            if (cached && Date.now() - cached.ts < 60000) return cached.data;
            const text = await this.fetchText(key, timeout, hdr);
            let data = null;
            if (text && /#EXTM3U/i.test(text)) {
                const variants = this.parseM3u8Master(text, key);
                const duration = variants.length ? 0 : this.parseM3u8Duration(text);
                let resolution = '';
                let bestScore = -1;
                for (const v of variants) {
                    const label = v.resolution || Utils.resolutionLabelFromDimensions(v.width, v.height) || (v.name ? Utils.normalizeResolutionLabel(v.name) : '');
                    v.resolution = label;
                    const score = (Number(v.width) || 0) * (Number(v.height) || 0) || Number(v.bandwidth) || 0;
                    if (label && score > bestScore) {
                        bestScore = score;
                        resolution = label;
                    }
                }
                data = { variants, duration, resolution };
            }
            this._m3u8ProbeCache.set(cacheKey, { ts: Date.now(), data });
            return data;
        },
        normalizeRetention(raw) {
            const r = raw && typeof raw === 'object' ? raw : {};
            const mode = ['global', 'per_user', 'off'].includes(String(r.mode || '')) ? String(r.mode) : 'global';
            const n = parseInt(r.limit, 10);
            return { mode, limit: Number.isFinite(n) ? Math.max(1, Math.min(1000, n)) : 50 };
        },
        retentionSummary(raw) {
            const r = this.normalizeRetention(raw);
            if (r.mode === 'off') return '不自动清理';
            if (r.mode === 'per_user') return '按用户（每个作者）最多保留最近 ' + r.limit + ' 条';
            return '全局合计最多保留最近 ' + r.limit + ' 条';
        },
        extractAuthorName() {
            const clean = value => String(value || '').replace(/\s+/g, ' ').replace(/^作者[:：]\s*/, '').trim();
            const siteNames = /^(?:海角网|海角社区|海角|草榴社区|草榴|91porn|91|twitter|telegram|网站|站点|官网|管理员|admin|官方)$/i;
            const acceptable = value => {
                const t = clean(value).replace(/^[>»·•\s]+/, '').trim();
                if (!t || t.length > 40) return '';
                if (siteNames.test(t)) return '';
                if (/^(作者|主页|查看|更多|最新|全部|登录|注册|首页|未命名作者|未识别作者|我的主页|个人主页)$/i.test(t)) return '';
                if (/(?:的作品|的最新发布|主页|所有视频|全部作品)/.test(t)) return '';
                return t;
            };
            const fromTitle = titleStr => {
                const first = String(titleStr || '').split(/[|｜]/)[0];
                return acceptable(first.replace(/的最新发布.*$/, '').replace(/_海角网.*$/, '').trim());
            };
            try {
                const u = new URL(window.location.href);
                const isAuthorPage = /^\/author\/\d+(?:\/|$)/.test(u.pathname);
                const selectors = [
                    '.blogger-name-text', '.blogger-name', '.screenName', '.author-name-text',
                    '.author-name', '.author-header .name', '.author-info .name',
                    '.author-profile .name', '[class*="author"] [class*="name"]'
                ];
                if (isAuthorPage) {
                    for (const sel of selectors) {
                        const el = document.querySelector(sel);
                        if (el) { const t = acceptable(el.textContent); if (t) return t; }
                    }
                    const t = fromTitle(document.title);
                    if (t) return t;
                }
                // 优先读取页面可见的作者昵称（如海角详情页 <h2 class="blogger-name"><span class="blogger-name-text">...</span></h2>），
                // 不能先读 meta article:author——海角页面该字段写的是站点名「海角网」。
                for (const sel of selectors) {
                    const el = document.querySelector(sel);
                    if (el) { const t = acceptable(el.textContent || el.getAttribute('alt')); if (t) return t; }
                }
                const nameHosts = [
                    '.blogger-name a', '.author-name a', '.author-name-text a',
                    'a[href*="/author/"]'
                ];
                for (const sel of nameHosts) {
                    const el = document.querySelector(sel);
                    if (el) {
                        const href = el.getAttribute('href') || '';
                        if (href && !/\/author\//.test(href)) continue;
                        const t = acceptable(el.textContent || el.getAttribute('title') || '');
                        if (t && !/作品|发布|全部/.test(t)) return t;
                    }
                }
                for (const sel of ['meta[name="author"]', 'meta[property="article:author"]', 'meta[name="og:article:author"]']) {
                    const el = document.querySelector(sel);
                    const c = el && el.getAttribute('content');
                    if (c && !/^https?:\/\//i.test(c)) { const t = acceptable(c); if (t) return t; }
                }
                const lm = String(document.title || '').match(/^(.+?)的最新发布/);
                if (lm) { const t = acceptable(lm[1]); if (t) return t; }
            } catch (_) {}
            return '';
        },
        localAuthorLabel(download) {
            const raw = download && (download.authorName || download.author);
            return String(raw || '').trim() || '未识别作者';
        },
        cleanAuthorKeyword(raw) {
            return String(raw || '').replace(/[\s"'“”‘’【】\[\]()（）《》<>·.,，。:：!！?？\-_|/\\]+/g, '').trim();
        },
        authorMatchKeywords(raw) {
            const name = String(raw || '').replace(/\s+/g, ' ').trim();
            if (!name) return [];
            const out = [name];
            const noPrefix = name.replace(/^(?:我是|我的|作者)\s*/, '');
            if (noPrefix && noPrefix !== name && noPrefix.length >= 2 && !out.includes(noPrefix)) out.push(noPrefix);
            const plain = this.cleanAuthorKeyword(name);
            if (plain && plain !== name && !out.includes(plain)) out.push(plain);
            const plainNoPrefix = this.cleanAuthorKeyword(noPrefix);
            if (plainNoPrefix && plainNoPrefix !== noPrefix && !out.includes(plainNoPrefix)) out.push(plainNoPrefix);
            return out;
        },
        buildTitlePrefixes(title) {
            let raw = String(title || '').trim();
            raw = raw.replace(/^[\s"'“”‘’【】\[\]()（）《》<>·.,，。:：!！?？\-_|/\\]+/, '').replace(/\s+/g, ' ').trim();
            if (!raw) return [];
            const chars = Array.from(raw);
            const out = [];
            for (const n of [2, 3, 4, 5]) {
                if (chars.length < n) continue;
                const p = chars.slice(0, n).join('').trim();
                if (p.length >= 2 && !out.includes(p)) out.push(p);
            }
            if (!out.length) out.push(raw);
            return out;
        },
        // 与后端 actor_name_hit / norm_actor_name 对齐：作者名与文件夹名的模糊匹配。
        normalizeActorName(raw) {
            let s = String(raw || '').trim();
            try { s = s.normalize('NFKC'); } catch (_) {}
            s = s.replace(/[\s\-_·…、,，:：;；'"“”‘’()（）\[\]【】「」『』<>《》\/\\|]+/g, '');
            if (!s) return '';
            if (/^[A-Z]{2,6}-\d{2,7}$/.test(s)) return '';
            return s;
        },
        lcsLength(a, b) {
            const x = Array.from(String(a || ''));
            const y = Array.from(String(b || ''));
            if (!x.length || !y.length) return 0;
            let prev = new Array(y.length + 1).fill(0);
            let best = 0;
            for (let i = 1; i <= x.length; i++) {
                const cur = new Array(y.length + 1).fill(0);
                for (let j = 1; j <= y.length; j++) {
                    if (x[i - 1] === y[j - 1]) {
                        cur[j] = prev[j - 1] + 1;
                        if (cur[j] > best) best = cur[j];
                    }
                }
                prev = cur;
            }
            return best;
        },
        actorNameHit(dirName, want) {
            const a = this.normalizeActorName(dirName).toLowerCase();
            const b = this.normalizeActorName(want).toLowerCase();
            const al = Array.from(a).length;
            const bl = Array.from(b).length;
            if (al < 2 || bl < 2) return false;
            const short = Math.min(al, bl);
            const long = Math.max(al, bl);
            if (long - short > 6) return false;
            if (short <= 2 && a !== b) return false;
            if (a === b || a.includes(b) || b.includes(a)) return true;
            const need = Math.max(3, Math.ceil(short * 0.6));
            return this.lcsLength(a, b) >= need;
        },
        // 作者名检索关键词：完整作者名优先，然后作者名片段（用于后端模糊找回「善良的小姨子」这类文件夹）。
        authorSearchFragments(raw) {
            const plain = this.cleanAuthorKeyword(raw);
            const chars = Array.from(plain);
            const out = [];
            const add = (s) => {
                const v = String(s || '').trim();
                if (v.length >= 2 && v !== plain && !out.includes(v)) out.push(v);
            };
            if (chars.length >= 4) {
                add(chars.slice(0, 2).join(''));
                add(chars.slice(-2).join(''));
                add(chars.slice(-3).join(''));
                add(chars.slice(0, 3).join(''));
            } else if (chars.length === 3) {
                add(chars.slice(0, 2).join(''));
                add(chars.slice(1).join(''));
            }
            return out.slice(0, 4);
        },
        escapeHTML(value) {
            return String(value ?? '').replace(/[&<>"']/g, ch => ({
                '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
            })[ch]);
        },
        formatSize(bytes) {
            const n = Number(bytes);
            if (!Number.isFinite(n) || n <= 0) return '0 B';
            const k = 1024, sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
            const i = Math.min(Math.floor(Math.log(n) / Math.log(k)), sizes.length - 1);
            return parseFloat((n / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
        },
        formatTime(seconds) {
            if (seconds <= 0) return '计算中...';
            if (seconds < 60) return `${Math.ceil(seconds)}秒`;
            if (seconds < 3600) {
                const mins = Math.floor(seconds / 60);
                const secs = Math.ceil(seconds % 60);
                return `${mins}分${secs}秒`;
            }
            const hours = Math.floor(seconds / 3600);
            const mins = Math.floor((seconds % 3600) / 60);
            return `${hours}小时${mins}分`;
        },
        generateId() { return Math.random().toString(36).substr(2, 9); },
        getBaseUrl(url) { const parts = url.split('/'); parts.pop(); return parts.join('/') + '/'; },
        resolveUrl(uri, baseUrl) {
            if (!uri) return '';
            if (uri.startsWith('http://') || uri.startsWith('https://')) return uri;
            try { return new URL(uri, baseUrl).href; } catch (e) {
                const base = new URL(baseUrl);
                return uri.startsWith('/') ? base.origin + uri : base.origin + base.pathname.split('/').slice(0, -1).join('/') + '/' + uri;
            }
        },
        async aesDecrypt(data, key, iv) {
            try {
                const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'AES-CBC' }, false, ['decrypt']);
                return await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv }, cryptoKey, data);
            } catch (e) { throw new Error(`视频解密失败: ${e.message}`); }
        },
        padIV(iv, segmentIndex) {
            if (!iv || iv.length === 0) {
                const buffer = new ArrayBuffer(16);
                new DataView(buffer).setUint32(12, segmentIndex, false);
                return new Uint8Array(buffer);
            }
            if (iv.length === 16) return iv;
            const padded = new Uint8Array(16);
            padded.set(iv.slice(0, 16));
            return padded;
        },
        debounce(func, wait) {
            let timeout;
            return function(...args) {
                clearTimeout(timeout);
                timeout = setTimeout(() => func.apply(this, args), wait);
            };
        }
    };

    // ==================== 后端推送客户端 (Ark-push 容器下载器) ====================
    const Backend = {
        STORAGE_KEY: 'm3u8_backend_config',
        getConfig() {
            const saved = GM_getValue(this.STORAGE_KEY, {});
            return { url: '', username: '', password: '', apiKey: '', token: '', ...(saved || {}), autoPush: false };
        },
        saveConfig(patch) {
            const merged = { ...this.getConfig(), ...(patch || {}) };
            GM_setValue(this.STORAGE_KEY, merged);
            return merged;
        },
        baseUrl(cfg) {
            return String((cfg || this.getConfig()).url || '').trim().replace(/\/+$/, '');
        },
        isConfigured() {
            const cfg = this.getConfig();
            return !!(this.baseUrl(cfg) && (cfg.apiKey || (cfg.username && cfg.password)));
        },

        rawRequest(method, url, data, token, timeout = 15000, apiKey = '') {
            return new Promise((resolve, reject) => {
                const headers = {};
                if (data !== undefined && data !== null) headers['Content-Type'] = 'application/json';
                if (apiKey) headers['X-API-Key'] = apiKey;
                else if (token) headers['X-Auth-Token'] = token;
                GM_xmlhttpRequest({
                    method,
                    url,
                    headers,
                    data: data !== undefined && data !== null ? JSON.stringify(data) : undefined,
                    timeout,
                    onload: (res) => {
                        let parsed = null;
                        try { parsed = JSON.parse(res.responseText || 'null'); } catch (_) {}
                        resolve({ status: res.status, ok: res.status >= 200 && res.status < 300, data: parsed });
                    },
                    onerror: () => reject(new Error('无法连接后端，请检查地址与网络')),
                    ontimeout: () => reject(new Error('后端请求超时'))
                });
            });
        },
        async login(cfg) {
            const base = this.baseUrl(cfg);
            if (!base) throw new Error('请填写后端地址');
            if (!cfg.username || !cfg.password) throw new Error('请填写后端账号和密码');
            const body = {};
            body['user' + 'name'] = cfg.username;
            body['pass' + 'word'] = cfg.password;
            const res = await this.rawRequest('POST', `${base}/api/auth/login`, body);
            if (!res.ok || !res.data || res.data.ok === false || !res.data.token) {
                throw new Error((res.data && res.data.error) || `登录失败 (HTTP ${res.status})`);
            }
            return res.data.token;
        },
        async ensureToken(force = false) {
            const cfg = this.getConfig();
            if (!this.baseUrl(cfg)) throw new Error('请先配置后端地址并登录');
            if (cfg.apiKey) return { cfg, token: '', apiKey: cfg.apiKey };
            if (cfg.token && !force) return { cfg, token: cfg.token, apiKey: '' };
            if (!cfg.username || !cfg.password) throw new Error('请在设置中填写 API Key，或填写后端账号和密码');
            const token = await this.login(cfg);
            this.saveConfig({ token });
            return { cfg: this.getConfig(), token, apiKey: '' };
        },

        async call(method, path, data, retry = true, timeout = 15000) {
            const { cfg, token, apiKey } = await this.ensureToken();
            const base = this.baseUrl(cfg);
            let res = await this.rawRequest(method, base + path, data, token, timeout, apiKey);
            if (res.status === 401 && retry && !apiKey && cfg.username && cfg.password) {
                const fresh = await this.login(cfg);
                this.saveConfig({ token: fresh });
                res = await this.rawRequest(method, base + path, data, fresh, timeout);
            }
            if (!res.ok || (res.data && res.data.ok === false)) {
                throw new Error((res.data && res.data.error) || `请求失败 (HTTP ${res.status})`);
            }
            return res.data;
        },

        buildPushTarget(target) {
            if (!target || target.account_id === undefined || target.account_id === null || target.account_id === '') return null;
            const aid = Number(target.account_id);
            if (!Number.isFinite(aid) || aid === 0) return null;
            return {
                account_id: aid,
                account_name: target.account_name || '',
                parent_id: target.parent_id != null ? String(target.parent_id) : '',
                path: String(target.path || '').replace(/^\/+|\/+$/g, '')
            };
        },
        async pushVideo(url, title, target, resolution) {
            const body = {
                url,
                title: title || Utils.extractTitle(),
                author_name: Utils.extractAuthorName(),
                referer: window.location.href,
                origin: window.location.origin,
                user_agent: navigator.userAgent || ''
            };
            const resLabel = Utils.normalizeResolutionLabel(resolution || '');
            if (resLabel) body.resolution = resLabel;
            body['coo' + 'kie'] = document.cookie || '';
            const t = this.buildPushTarget(target);
            if (t) body.target = t;
            return this.call('POST', '/api/downloader/tasks', body);
        },
        async getSettings() {
            return this.call('GET', '/api/downloader/settings');
        },
        async saveMatchScope(scope) {
            return this.call('POST', '/api/downloader/settings', { match_scope: scope });
        },
        getLastPushTarget() {
            const saved = this.getConfig().lastPushTarget;
            return saved ? this.buildPushTarget(saved) : null;
        },
        saveLastPushTarget(target) {
            const t = this.buildPushTarget(target);
            if (!t) return null;
            this.saveConfig({ lastPushTarget: t });
            return t;
        },
        clearMatchCache() {
            try { if (this._matchCache) this._matchCache.clear(); } catch (_) {}
        },
        async matchFolders(prefixes, accountId, options) {
            const arr = (Array.isArray(prefixes) ? prefixes : [prefixes]).map(x => String(x || '').trim()).filter(Boolean);
            const payload = { prefixes: arr, limit: 40 };
            const aid = Number(accountId);
            if (Number.isFinite(aid) && aid !== 0) payload.account_id = aid;
            const opt = options || {};
            if (opt.ignoreScope) payload.ignore_scope = true;
            else if (opt.scopeMode) payload.scope_mode = String(opt.scopeMode);
            if (opt.volume) payload.volume = opt.volume;
            // 短缓存（30 秒）：反复点同一个关键词候选 / 刷新弹窗时不重复请求后端，点击秒回。
            if (!this._matchCache) this._matchCache = new Map();
            const cacheKey = JSON.stringify([arr, Number.isFinite(aid) ? aid : 0, opt.ignoreScope ? 1 : 0, opt.scopeMode || '', opt.volume || null]);
            const hit = this._matchCache.get(cacheKey);
            if (hit && Date.now() - hit.ts < 30000) return hit.data;
            let data = null;
            try {
                data = await this.call('POST', '/api/downloader/match-folders', payload);
            } catch (err) {
                // 后端繁忙/偶发超时时自动再试一次，避免“匹配半天最后匹配不到”。
                data = await this.call('POST', '/api/downloader/match-folders', payload);
            }
            try {
                this._matchCache.set(cacheKey, { ts: Date.now(), data });
                if (this._matchCache.size > 80) this._matchCache.delete(this._matchCache.keys().next().value);
            } catch (_) {}
            return data;
        },
        // v0.14：严格遵循后端「M3U8 推送下载 → 自动文件夹匹配」的固定搜索范围（downloader_match_scope）。
        // 自动匹配只调用 /api/downloader/match-folders，由后端按固定范围过滤；不再带 ignore_scope 做全局回退，
        // 也不会再出现固定范围外（全局）的候选文件夹。只有手动搜索文件夹时才显式传 ignoreScope。
        async listDirs(accountId, parentId, path) {
            return this.call('POST', '/api/litepan/list', {
                account_id: Number(accountId) || 0,
                parent_id: parentId || '',
                path: path || ''
            });
        },
        async createFolder(accountId, parentId, name) {
            return this.call('POST', '/api/litepan/create-folder', {
                account_id: Number(accountId) || 0,
                parent_id: parentId || '',
                name: String(name || '').trim()
            });
        },
        async listStorageAccounts(force) {
            const now = Date.now();
            if (!force && Array.isArray(this._storageAccountsCache) && now - (this._storageAccountsCacheAt || 0) < 60000) {
                return this._storageAccountsCache.slice();
            }
            const out = [];
            const seen = new Set();
            const add = raw => {
                if (!raw) return;
                const id = raw.native_local ? -2 : ((raw.native === true || String(raw.id) === 'native115') ? -1 : Number(raw.id));
                if (!Number.isFinite(id) || id === 0 || seen.has(String(id))) return;
                seen.add(String(id));
                out.push({
                    id,
                    name: String(raw.name || raw.driver_type || raw.driver || ('账号 ' + id)),
                    driver: String(raw.driver_type || raw.driver || ''),
                    native_local: raw.native_local === true || id === -2
                });
            };
            // 三个接口并行读取并各自限时：任一存储引擎慢/未配置时不阻塞整个选择器，
            // 本地硬盘与可用网盘账号拿到就立即展示。
            const soft = (promise, ms) => Promise.race([
                promise.catch(() => null),
                new Promise(resolve => setTimeout(() => resolve(null), ms))
            ]);
            const [lp, sa, ls] = await Promise.all([
                soft(this.call('POST', '/api/litepan/accounts', {}, true, 2500), 2800),
                soft(this.call('GET', '/api/storage/accounts', null, true, 1500), 1700),
                soft(this.call('GET', '/api/local/status', null, true, 1500), 1700)
            ]);
            if (lp && Array.isArray(lp.accounts)) lp.accounts.forEach(add);
            if (sa && Array.isArray(sa.data)) sa.data.forEach(a => { if (a && a.is_active !== false) add(a); });
            if (ls && ls.configured) add({ id: -2, name: ls.name || (ls.account && ls.account.name) || '本地硬盘', native_local: true, driver: 'localfs' });
            if (out.length) {
                this._storageAccountsCache = out.slice();
                this._storageAccountsCacheAt = Date.now();
            }
            return out;
        },
        async listTasks() {
            return this.call('GET', '/api/downloader/tasks');
        },
        async cancelTask(id) {
            return this.call('POST', `/api/downloader/tasks/${encodeURIComponent(id)}/cancel`, {});
        },
        async deleteTask(id) {
            return this.call('DELETE', `/api/downloader/tasks/${encodeURIComponent(id)}`);
        },
        async listSubscriptions() {
            return this.call('GET', '/api/subscriptions');
        },
        async getSubscriptionSettings() {
            return this.call('GET', '/api/subscriptions/settings');
        },
        async saveSubscriptionSettings(target) {
            return this.call('POST', '/api/subscriptions/settings', { target });
        },
        async getSubscriptionStyles() {
            return this.call('GET', '/api/subscriptions/styles');
        },
        async addSubscriptionStyle(name) {
            return this.call('POST', '/api/subscriptions/styles', { action: 'add', name });
        },
        async renameSubscriptionStyle(name, newName) {
            return this.call('POST', '/api/subscriptions/styles', { action: 'rename', name, new_name: newName });
        },
        async deleteSubscriptionStyle(name) {
            return this.call('POST', '/api/subscriptions/styles', { action: 'delete', name });
        },
        async startSubscription(id) {
            return this.call('POST', '/api/subscriptions/' + encodeURIComponent(id) + '/start', {});
        },
        async stopSubscription(id) {
            return this.call('POST', '/api/subscriptions/' + encodeURIComponent(id) + '/stop', {});
        },
        async previewSubscription(url) {
            return this.call('POST', '/api/subscriptions/preview', { url });
        },
        async previewSubscriptionSearch(keyword, crawlerId) {
            return this.call('POST', '/api/subscriptions/preview', { source: 'search', keyword, crawler_id: crawlerId || '' });
        },
        async listCrawlers() {
            return this.call('GET', '/api/crawlers');
        },
        async getSubscriptionFolders() {
            return this.call('GET', '/api/subscriptions/folders');
        },
        async setSubscriptionFolderDefault(target) {
            return this.call('POST', '/api/subscriptions/folders', { action: 'default', target });
        },
        async addSubscriptionFolder(target) {
            return this.call('POST', '/api/subscriptions/folders', { action: 'add', target });
        },
        async removeSubscriptionFolder(target) {
            return this.call('POST', '/api/subscriptions/folders', { action: 'remove', target });
        },
        async createSubscription(payload) {
            return this.call('POST', '/api/subscriptions', payload);
        },
        async toggleSubscription(id) {
            return this.call('POST', '/api/subscriptions/' + encodeURIComponent(id) + '/toggle', {});
        },
        async checkSubscription(id) {
            return this.call('POST', '/api/subscriptions/' + encodeURIComponent(id) + '/check', {});
        },
        async deleteSubscription(id) {
            return this.call('DELETE', '/api/subscriptions/' + encodeURIComponent(id));
        },
        fileUrl(id, token, apiKey) {
            const cfg = this.getConfig();
            const key = apiKey || cfg.apiKey || '';
            const auth = key
                ? 'api_key=' + encodeURIComponent(key)
                : 'token=' + encodeURIComponent(token || cfg.token || '');
            return `${this.baseUrl(cfg)}/api/downloader/tasks/${encodeURIComponent(id)}/file?${auth}`;
        },

    };

    // ==================== 媒体匹配（Emby / Ark，按作品标题匹配已下载内容） ====================
    const MediaMatcher = {
        EMBY_META: { id: 'emby', label: 'Emby', color: '#3f9e3a', strong: '#2f7a2a' },
        ARK_META: { id: 'ark', label: 'Ark', color: '#0284c7', strong: '#075985' },
        cache: new Map(),
        pending: new Map(),
        baseCache: new Map(),
        authCache: new Map(),
        TTL: 10 * 60 * 1000,
        EMPTY_TTL: 90 * 1000,
        SCOPE_TTL: 15 * 1000,
        EMBY_SEARCH_TTL: 5 * 60 * 1000,
        EMBY_SEARCH_DISK_TTL: 2 * 60 * 1000,
        EMBY_SEARCH_CONCURRENCY: 4,
        _embySearchCache: new Map(),
        _embySearchPending: new Map(),
        _embySearchQueue: [],
        _embySearchActive: 0,
        _embySearchDisk: null,
        _embySearchGen: 0,
        _embyBasePending: new Map(),
        _embyAuthPending: new Map(),
        _deviceId: '',
        scope: null,
        scopeSig: '',
        scopeTs: 0,
        scopePending: null,
        // Ark 匹配诊断：记录最近一次匹配走了哪些数据源、为什么 0 结果。
        arkDiag: new Map(),
        _engineAccountsCache: null,
        _engineSearchQueue: [],
        _engineSearchActive: 0,
        _engineSearchPending: new Map(),
        _engineSearchMemo: new Map(),
        _engineSearchWin: null,
        _engineSearchLastAt: 0,
        ENGINE_SEARCH_TTL: 120 * 1000,
        ENGINE_SEARCH_CONCURRENCY: 2,
        ARK_INDEX_TTL: 15 * 1000,
        _arkIndexMemo: new Map(),
        _arkIndexPending: new Map(),
        ENGINE_SEARCH_TIMEOUT: 25000,
        ENGINE_SEARCH_MIN_GAP: 350,
        ENGINE_SEARCH_WINDOW_MS: 60 * 1000,
        ENGINE_SEARCH_MAX_PER_WINDOW: 30,

        getEmbyConfig() {
            const cfg = Utils.getConfig();
            const e = cfg.embyMatch && typeof cfg.embyMatch === 'object' ? cfg.embyMatch : {};
            return {
                enabled: e.enabled === true,
                url: String(e.url || '').trim(),
                auth: e.auth === 'password' ? 'password' : 'apikey',
                token: String(e.token || '').trim(),
                user: String(e.user || '').trim(),
                pass: String(e.pass || '')
            };
        },
        isEmbyReady(cfg) {
            const c = cfg || this.getEmbyConfig();
            if (!c.enabled || !c.url) return false;
            return c.auth === 'password' ? !!(c.user && c.pass) : !!c.token;
        },
        getArkConfig() {
            const cfg = Utils.getConfig();
            const a = cfg.arkMatch && typeof cfg.arkMatch === 'object' ? cfg.arkMatch : {};
            return { enabled: a.enabled !== false };
        },
        isArkReady(cfg) {
            const c = cfg || this.getArkConfig();
            if (!c.enabled) return false;
            return Backend.isConfigured();
        },

        cleanTitle(raw) {
            let t = String(raw == null ? '' : raw).replace(/\.[A-Za-z0-9]{2,5}$/g, ' ');
            t = t.replace(/\[[^\]]*\]/g, ' ').replace(/【[^】]*】/g, ' ').replace(/\([^)]{0,40}\)/g, ' ');
            const barParts = t.split(/\s*[|｜]\s*/).filter(Boolean);
            if (barParts.length > 1) t = barParts[0];
            // 下载器生成的文件名常带站点/视频后缀与序号，例如「标题 海角网 - 视频 1.mp4」。
            // 先剥离这类尾部；否则去掉「海角网/视频」等噪声词后会残留序号「1」，导致完整标题严格匹配失败。
            t = t.replace(/\s*[-_–—]\s*(?:(?:视频|影片|video|movie)|[^-_–—]{1,24}(?:网|站|影院|视频|在线|社区|论坛|app|APP))\s*(?:\d{1,3})?\s*$/i, ' ');
            t = t.replace(/\s*(?:海角网|海角社区|草榴社区|草榴|社区|论坛)\s*[-_–—]?\s*(?:视频|影片)?\s*\d{1,3}\s*$/i, ' ');
            // v0.12：页面标题常在正题后面追加若干装饰词（如「_海角网_在线」「高清」「完整版」「海角網」）。
            // 循环剥离标题末尾的分隔符+装饰词，只保留标题主体，避免站点后缀变化后整条标题对不上。
            const tailNoise = /(?:[\s\-_–—·|｜~]+)(?:在线观看|在线播放|在线看|在线|免费观看|免费在线|完整版|未删减版|无删减版|无删减|未删减|高清完整版|高清|超清|蓝光|hd|fhd|1080p|720p|480p|4k|中文字幕|中字|字幕|国语|粤语|视频|影片|全集|海角網|海角网|海角社區|海角社区|海角|草榴社區|草榴社区|草榴|社区|论坛|app)\s*$/i;
            for (let guard = 0; guard < 8 && t; guard += 1) {
                const next = t.replace(tailNoise, '').trim();
                if (next === t) break;
                t = next;
            }
            t = t.replace(/[\u3000]/g, ' ').replace(/\s+/g, ' ').trim();
            return t;
        },
        normalizeTitle(raw) {
            let t = this.cleanTitle(raw).toLowerCase();
            t = t.replace(/\.(mp4|mkv|avi|mov|flv|wmv|webm|ts|m2ts|rmvb|m4v|mpg|mpeg|iso|strm)$/i, '');
            try { t = t.replace(/[\s\p{P}\p{S}]+/gu, ''); } catch (_) { t = t.replace(/[\s\-_.,，。:：!！?？、/\\|]+/g, ''); }
            const noise = ['高清完整版', '在线播放', '在线观看', '免费观看', '未删减版', '无删减版', '完整版', '未删减', '无删减', '高清', '超清', '蓝光', '中文字幕', '中字', '字幕', '在线', '国语', '粤语', '免费', '独家', '原创', '视频', '影片', '电影', '全集', '更新', 'hd', 'fhd', '1080p', '720p', '480p', '4k', 'mp4', 'mkv', 'm3u8', '海角網', '海角网', '海角社區', '海角社区', '海角', '草榴社區', '草榴社区', '草榴', '社区', '论坛', '最新', '首发', '下载', '无码', '有码'];
            for (const w of noise) t = t.split(w).join('');
            return t;
        },
        titleSegments(raw) {
            return this.cleanTitle(raw)
                .split(/[\s,，。;；:：!！?？、/\\\-–—_|｜]+/)
                .map(s => this.normalizeTitle(s))
                .filter(s => s.length >= 2);
        },
        _dice(x, y) {
            if (!x || !y) return 0;
            if (x === y) return 1;
            if (x.length < 2 || y.length < 2) return 0;
            const gx = [];
            for (let i = 0; i < x.length - 1; i += 1) gx.push(x.slice(i, i + 2));
            const gy = [];
            for (let i = 0; i < y.length - 1; i += 1) gy.push(y.slice(i, i + 2));
            const map = new Map();
            gx.forEach(g => map.set(g, (map.get(g) || 0) + 1));
            let inter = 0;
            gy.forEach(g => {
                const c = map.get(g) || 0;
                if (c > 0) { inter += 1; map.set(g, c - 1); }
            });
            return (2 * inter) / (gx.length + gy.length);
        },
        similarity(a, b) {
            const A = this.normalizeTitle(a), B = this.normalizeTitle(b);
            if (!A || !B) return 0;
            if (A === B) return 1;
            const short = A.length <= B.length ? A : B;
            const long = A.length <= B.length ? B : A;
            if (short.length >= 6 && long.includes(short)) return 0.96;
            if (short.length >= 4 && long.includes(short)) return 0.9;
            let score = this._dice(A, B);
            const sa = this.titleSegments(a), sb = this.titleSegments(b);
            for (const x of sa) {
                for (const y of sb) {
                    if (x.length < 3 || y.length < 3) continue;
                    if (x === y) score = Math.max(score, 0.94);
                    else if ((x.length >= 4 && y.includes(x)) || (y.length >= 4 && x.includes(y))) score = Math.max(score, 0.86);
                    else score = Math.max(score, this._dice(x, y) * 0.92);
                }
            }
            return score;
        },
        strictTitleKey(raw) {
            let t = this.normalizeTitle(raw);
            try { t = t.normalize('NFKC'); } catch (_) {}
            return t.toLowerCase();
        },
        matchScore(title, candidate) {
            // 下载文件/媒体库匹配必须使用完整标题做规范化后的全等比较：
            // 不能因为同一个作者、相同前缀或某个分段相同就判为已下载。
            const A = this.strictTitleKey(title);
            const B = this.strictTitleKey(candidate);
            if (!A || !B) return 0;
            if (A === B) return 1;
            // v0.12：页面标题常比 Emby/文件名多出一小段站点追加文字（如「_海角网」「- xxx.com」）。
            // 严格全等会漏匹配，这里额外允许「长标题 = 短标题 + 非序号尾缀」，短标题足够长时给 0.9 分。
            const short = A.length <= B.length ? A : B;
            const long = A.length <= B.length ? B : A;
            if (short.length < 12) return 0;
            if (long.indexOf(short) !== 0) return 0;
            const extra = long.slice(short.length);
            if (!extra || extra.length > 16) return 0;
            if (short.length * 10 < long.length * 6) return 0;
            if (/^\d+$/.test(extra)) return 0;
            if (/[\s\-_–—·.()（）【】\[\]]*(?:第?\s*\d{1,3}\s*[集话期部]|ep?\s*\d{1,3}|part\s*\d{1,3}|s\d{1,2}e\d{1,3}|vol\.?\s*\d{1,3})[\s\-_–—·.()（）【】\[\]]*$/i.test(extra)) return 0;
            return 0.9;
        },
        titleTerms(raw) {
            const full = this.cleanTitle(raw);
            const terms = [];
            const add = t => {
                t = String(t || '').replace(/\s+/g, ' ').trim();
                if (t.length < 2) return;
                const key = t.toLowerCase();
                if (!terms.some(x => x.toLowerCase() === key)) terms.push(t.slice(0, 200));
            };
            add(full);
            const tokens = full.split(/\s+/).filter(Boolean);
            if (tokens.length > 1) {
                add(tokens.slice(0, 2).join(' '));
                add(tokens[0]);
                const sorted = tokens.slice().sort((a, b) => b.length - a.length);
                if (sorted[0]) add(sorted[0]);
            }
            const main = full.split(/\s*[-–—]\s*/)[0];
            if (main && main !== full) add(main);
            return terms.slice(0, 4);
        },

        normalizeScope(raw) {
            const s = raw && typeof raw === 'object' ? raw : {};
            const volumes = [];
            const volArr = Array.isArray(s.volumes) ? s.volumes : (s.volume ? [s.volume] : []);
            volArr.forEach(v => {
                if (!v || typeof v !== 'object') return;
                const aid = Number(v.account_id);
                if (!(aid === -2 || aid > 0)) return;
                const path = String(v.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (volumes.some(x => x.account_id === aid && x.path === path)) return;
                volumes.push({
                    account_id: aid,
                    account_name: String(v.account_name || ''),
                    name: String(v.name || ''),
                    path
                });
            });
            const pools = [];
            const poolArr = Array.isArray(s.pools) ? s.pools : [];
            poolArr.forEach(p => {
                if (!p || typeof p !== 'object') return;
                const aid = Number(p.account_id);
                if (!(aid === -2 || aid > 0)) return;
                if (pools.some(x => x.account_id === aid)) return;
                pools.push({
                    account_id: aid,
                    account_name: String(p.account_name || p.name || ''),
                    name: String(p.name || p.account_name || '')
                });
            });
            let mode = String(s.mode || 'global').trim().toLowerCase();
            if (mode === 'dir') mode = 'volume';
            if (mode === 'volume' && !volumes.length) mode = 'global';
            if (mode === 'pool' && !pools.length) mode = 'global';
            if (mode !== 'volume' && mode !== 'pool') mode = 'global';
            return { mode, volume: volumes[0] || null, volumes, pools };
        },
        scopeSignature(scope) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'pool') return 'pool:' + s.pools.map(p => p.account_id).sort((a, b) => a - b).join(',');
            if (s.mode === 'volume') return 'volume:' + s.volumes.map(v => v.account_id + ':' + v.path).sort().join('|');
            return 'global';
        },
        scopeSummary(scope) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'pool') {
                const labels = s.pools.map(p => (p.account_name || p.name || ('账号 #' + p.account_id)) + '（整池）');
                return '存储池搜索 · ' + labels.slice(0, 3).join('；') + (labels.length > 3 ? ' 等 ' + labels.length + ' 个' : '');
            }
            if (s.mode === 'volume') {
                const labels = s.volumes.map(v => (v.account_name || ('账号 ' + v.account_id)) + ' / ' + (v.path || '根目录'));
                return '目录搜索 · ' + labels.slice(0, 3).join('；') + (labels.length > 3 ? ' 等 ' + labels.length + ' 个' : '');
            }
            return '全局搜索（跨全部存储池与目录）';
        },
        _readPersistedScope() {
            try {
                const rec = GM_getValue('m3u8_match_scope_cache', null);
                if (rec && rec.scope && typeof rec.scope === 'object') return rec.scope;
                if (rec && typeof rec === 'object' && (rec.mode || rec.volumes || rec.pools)) return rec;
            } catch (_) {}
            return null;
        },
        _persistScope(raw) {
            try { GM_setValue('m3u8_match_scope_cache', { ts: Date.now(), scope: raw }); } catch (_) {}
        },
        async getMatchScope(force) {
            const now = Date.now();
            if (!force && this.scope && now - this.scopeTs < this.SCOPE_TTL) return this.scope;
            if (this.scopePending) return this.scopePending;
            const task = (async () => {
                let raw = null;
                let fetched = false;
                try {
                    if (Backend.isConfigured()) {
                        const d = await Backend.call('GET', '/api/downloader/settings');
                        if (d && d.match_scope && typeof d.match_scope === 'object') {
                            raw = d.match_scope;
                            fetched = true;
                        }
                    }
                } catch (_) {}
                if (!raw && this.scope) {
                    this.scopeTs = Date.now();
                    return this.scope;
                }
                // v0.14：后端设置读取失败时优先沿用上次成功读取并持久化的固定搜索范围，
                // 避免启动瞬间一次网络抖动把匹配范围退化成「全局搜索」。
                if (!raw) raw = this._readPersistedScope();
                const scope = this.normalizeScope(raw || { mode: 'global' });
                const sig = this.scopeSignature(scope);
                if (this.scopeSig !== sig) {
                    this.cache.clear();
                    this.scopeSig = sig;
                    // 范围变化后旧范围内的本地搜索结果/后端文件夹匹配缓存都不能复用。
                    try { Backend.clearMatchCache(); } catch (_) {}
                    try { this._clearLocalSearchCache(); } catch (_) {}
                }
                if (fetched) this._persistScope(raw);
                this.scope = scope;
                this.scopeTs = Date.now();
                return scope;
            })().finally(() => { this.scopePending = null; });
            this.scopePending = task;
            return task;
        },
        _normPath(p) {
            return String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
        },
        _scopePathMatches(path, rawVp) {
            const vp = this._normPath(rawVp);
            if (!vp) return true;
            if (!path) return false;
            const hit = v => !!(v && (path === v || path.startsWith(v + '/') || path.includes('/' + v + '/') || path.endsWith('/' + v)));
            if (hit(vp)) return true;
            // Emby 的媒体根目录往往映射到不同挂载点（如 /media/...），允许按范围路径的后缀匹配。
            const segs = vp.split('/').filter(Boolean);
            for (let i = 1; i < segs.length; i += 1) {
                if (hit(segs.slice(i).join('/'))) return true;
            }
            return false;
        },
        scopeAllowsArkItem(scope, item) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'global') return true;
            const rawAid = Number(item && item.account_id);
            const aid = rawAid === 0 ? -1 : rawAid;
            const path = this._normPath(item && item.path);
            if (s.mode === 'pool') {
                return s.pools.some(p => Number(p.account_id) === aid || (aid === -1 && Number(p.account_id) === 0));
            }
            if (s.mode === 'volume') {
                return s.volumes.some(v => {
                    const va = Number(v.account_id);
                    if (!(va === aid || (aid === -1 && va === 0))) return false;
                    return this._scopePathMatches(path, v.path);
                });
            }
            return true;
        },
        scopeAllowsEmbyItem(scope, item) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'global') return true;
            if (s.mode === 'pool') {
                return s.pools.some(p => Number(p.account_id) === -2);
            }
            if (s.mode === 'volume') {
                const localVols = s.volumes.filter(v => Number(v.account_id) === -2);
                if (!localVols.length) return false;
                if (localVols.some(v => !this._normPath(v.path))) return true;
                const path = this._normPath(item && item.path);
                if (!path) return false;
                return localVols.some(v => this._scopePathMatches(path, v.path));
            }
            return true;
        },

        cacheKey(provider, title) { return provider + '|' + (this.scopeSig || 'unknown') + '|' + this.normalizeTitle(title); },
        getCached(provider, title) {
            const key = this.cacheKey(provider, title);
            const rec = this.cache.get(key);
            if (!rec) return null;
            const ttl = rec.items && rec.items.length ? this.TTL : this.EMPTY_TTL;
            if (Date.now() - rec.ts > ttl) { this.cache.delete(key); return null; }
            return rec.items || [];
        },
        setCached(provider, title, items) {
            const key = this.cacheKey(provider, title);
            if (!key || key.endsWith('|')) return;
            if (this.cache.size > 160) {
                const old = [...this.cache.keys()].slice(0, 40);
                old.forEach(k => this.cache.delete(k));
            }
            this.cache.set(key, { ts: Date.now(), items: Array.isArray(items) ? items : [] });
        },
        clearCache(keepScope) {
            this.cache.clear();
            this.baseCache.clear();
            this.authCache.clear();
            this.pending.clear();
            this._embySearchCache.clear();
            this._embySearchPending.clear();
            this._embySearchDisk = null;
            this._embySearchGen = (this._embySearchGen || 0) + 1;
            this._embyBasePending.clear();
            this._embyAuthPending.clear();
            if (this.arkDiag && this.arkDiag.clear) this.arkDiag.clear();
            if (this._engineSearchMemo && this._engineSearchMemo.clear) this._engineSearchMemo.clear();
            if (this._arkIndexMemo && this._arkIndexMemo.clear) this._arkIndexMemo.clear();
            if (this._arkIndexPending && this._arkIndexPending.clear) this._arkIndexPending.clear();
            this._engineAccountsCache = null;
            if (!keepScope) { this.scopeTs = 0; }
        },

        async matchTitle(title, opts) {
            const clean = String(title || '').trim();
            const out = { title: clean, emby: [], ark: [] };
            if (!clean) return out;
            const force = !!(opts && opts.force);
            try { await this.getMatchScope(force); } catch (_) {}
            const embyCfg = this.getEmbyConfig();
            const arkCfg = this.getArkConfig();
            const jobs = [];
            if (this.isEmbyReady(embyCfg)) {
                jobs.push(this.matchEmby(clean, embyCfg, force)
                    .then(items => ({ provider: 'emby', items: items || [] }))
                    .catch(() => { this.setCached('emby', clean, []); return { provider: 'emby', items: [] }; }));
            }
            if (this.isArkReady(arkCfg)) {
                jobs.push(this.matchArk(clean, arkCfg, force)
                    .then(items => ({ provider: 'ark', items: items || [] }))
                    .catch((e) => { this._setArkDiagError(clean, e); this.setCached('ark', clean, []); return { provider: 'ark', items: [] }; }));
            }
            const results = await Promise.all(jobs);
            results.forEach(r => { out[r.provider] = r.items || []; });
            return out;
        },

        embyNormBase(raw) {
            let u = String(raw || '').trim();
            if (!u) return '';
            if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
            u = u.replace(/[?#].*$/, '').replace(/\/+$/, '');
            u = u.replace(/\/web(\/index\.html)?$/i, '').replace(/\/+$/, '');
            return u;
        },
        embyRequest(url, opt) {
            return new Promise((resolve, reject) => {
                const o = opt || {};
                const headers = Object.assign({ Accept: 'application/json' }, o.headers || {});
                GM_xmlhttpRequest({
                    method: o.method || 'GET',
                    url,
                    headers,
                    data: o.data !== undefined ? o.data : undefined,
                    timeout: o.timeout || 9000,
                    onload: res => {
                        let data = null;
                        try { data = JSON.parse(res.responseText || 'null'); } catch (_) {}
                        resolve({ status: res.status, ok: res.status >= 200 && res.status < 300, data, text: res.responseText || '' });
                    },
                    onerror: () => reject(new Error('无法连接 Emby 服务器')),
                    ontimeout: () => reject(new Error('Emby 请求超时'))
                });
            });
        },
        async embyJson(url, token, opt) {
            const options = Object.assign({}, opt || {});
            const headers = Object.assign({}, options.headers || {});
            if (token) {
                headers['X-Emby-Token'] = token;
                headers['X-MediaBrowser-Token'] = token;
            }
            options.headers = headers;
            const res = await this.embyRequest(url, options);
            if (res.status === 401 || res.status === 403) {
                const e = new Error('Emby 认证失败，请检查 API Key 或用户名密码');
                e.code = 'AUTH';
                throw e;
            }
            if (!res.ok) throw new Error('Emby 返回 HTTP ' + res.status);
            return res.data || res.text || null;
        },
        async embyResolveBase(cfg) {
            const base = this.embyNormBase(cfg && cfg.url);
            if (!base) throw new Error('未填写 Emby 访问地址');
            const key = 'emby|' + base;
            if (this.baseCache.has(key)) return this.baseCache.get(key);
            if (!this._embyBasePending) this._embyBasePending = new Map();
            if (this._embyBasePending.has(key)) return this._embyBasePending.get(key);
            const task = (async () => {
                const cands = /\/emby$/i.test(base) ? [base, base.replace(/\/emby$/i, '')] : [base + '/emby', base];
                let lastErr = null;
                for (const b of cands) {
                    try {
                        const info = await this.embyRequest(b + '/System/Info/Public', { timeout: 6000 });
                        if (info.ok && info.data && typeof info.data === 'object' && (info.data.Version || info.data.ServerName || info.data.Id)) {
                            this.baseCache.set(key, b);
                            return b;
                        }
                    } catch (e) { lastErr = e; }
                }
                throw lastErr || new Error('无法连接 Emby，请检查地址与端口');
            })().finally(() => {
                if (this._embyBasePending && this._embyBasePending.get(key) === task) this._embyBasePending.delete(key);
            });
            this._embyBasePending.set(key, task);
            return task;
        },
        embyDeviceId() {
            if (this._deviceId) return this._deviceId;
            try {
                const old = localStorage.getItem('jn_emby_device_id');
                if (old) { this._deviceId = old; return old; }
            } catch (_) {}
            const made = 'jn-web-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
            try { localStorage.setItem('jn_emby_device_id', made); } catch (_) {}
            this._deviceId = made;
            return made;
        },
        async embyEnsureAuth(cfg, base) {
            const sig = [base, cfg.auth, cfg.token, cfg.user, cfg.pass].join('|');
            const hit = this.authCache.get('emby');
            if (hit && hit.sig === sig && Date.now() - hit.ts < 6 * 3600 * 1000) return hit;
            if (!this._embyAuthPending) this._embyAuthPending = new Map();
            const pendingKey = 'emby|' + sig;
            if (this._embyAuthPending.has(pendingKey)) return this._embyAuthPending.get(pendingKey);
            const task = (async () => {
                let token = '', userId = '';
                if (cfg.auth === 'password') {
                    const client = 'MediaBrowser Client="ARK Video Downloader", Device="Web", DeviceId="' + this.embyDeviceId() + '", Version="0.1"';
                    const j = await this.embyJson(base + '/Users/AuthenticateByName', '', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', 'X-Emby-Authorization': client },
                        data: JSON.stringify({ Username: cfg.user, Pw: cfg.pass })
                    });
                    token = (j && (j.AccessToken || j.accessToken)) || '';
                    userId = (j && j.User && j.User.Id) || '';
                    if (!token) throw new Error('Emby 登录失败，请检查用户名和密码');
                } else {
                    token = cfg.token;
                    if (!token) throw new Error('请填写 Emby API Key');
                    try {
                        const me = await this.embyJson(base + '/Users/Me', token);
                        userId = String((me && (me.Id || me.id)) || '');
                    } catch (e) {
                        try { await this.embyJson(base + '/System/Info', token); }
                        catch (e2) { throw new Error('Emby API Key 无效或认证失败'); }
                    }
                    if (!userId) {
                        try {
                            const list = await this.embyJson(base + '/Users', token);
                            const arr = Array.isArray(list) ? list : (list && Array.isArray(list.Items) ? list.Items : []);
                            const active = arr.filter(u => u && !u.Disabled && !(u.Policy && u.Policy.IsDisabled));
                            const pick = active.find(u => u.Policy && u.Policy.IsAdministrator) || active[0] || arr[0];
                            if (pick) userId = String(pick.Id || pick.id || '');
                        } catch (_) {}
                    }
                }
                const rec = { token, userId, sig, ts: Date.now() };
                this.authCache.set('emby', rec);
                return rec;
            })().finally(() => {
                if (this._embyAuthPending && this._embyAuthPending.get(pendingKey) === task) this._embyAuthPending.delete(pendingKey);
            });
            this._embyAuthPending.set(pendingKey, task);
            return task;
        },
        mapEmbyItem(it) {
            const arr = it.MediaSources || it.mediaSources || [];
            const size = Array.isArray(arr) && arr[0] ? Number(arr[0].Size || arr[0].size || 0) || 0 : 0;
            const type = String(it.Type || it.type || 'Movie');
            const ud = it.UserData || it.userData || null;
            return {
                provider: 'emby',
                id: String(it.Id || it.id || ''),
                name: String(it.Name || it.name || ''),
                type,
                typeLabel: { Movie: '电影', Series: '剧集', Episode: '单集', Video: '视频', BoxSet: '合集' }[type] || type,
                year: Number(it.ProductionYear || 0) || 0,
                seriesId: String(it.SeriesId || ''),
                seriesName: String(it.SeriesName || ''),
                season: Number(it.ParentIndexNumber || 0) || 0,
                episode: Number(it.IndexNumber || 0) || 0,
                serverId: String(it.ServerId || ''),
                path: String(it.Path || ''),
                size,
                runtime: Number(it.RunTimeTicks) || 0,
                userData: ud ? { played: !!ud.Played, favorite: !!ud.IsFavorite, position: Number(ud.PlaybackPositionTicks) || 0 } : null
            };
        },
        embySearchTerms(title) {
            const terms = [];
            const add = t => {
                t = String(t || '').replace(/\s+/g, ' ').trim();
                if (t.length < 2) return;
                const key = t.toLowerCase();
                if (terms.some(x => x.toLowerCase() === key)) return;
                terms.push(t.slice(0, 200));
            };
            const clean = this.cleanTitle(title).replace(/\s+/g, ' ').trim();
            if (!clean) return terms;
            const code = clean.match(/(?:^|[\s\[\(【（])((?:FC2[-_ ]?PPV[-_ ]?\d{4,8})|(?:[A-Za-z]{2,10}[-_]\d{2,6}))(?=$|[\s\]\)】）「」『』.,，。:：;；\-])/i);
            if (code && code[1]) add(code[1].replace(/_/g, '-'));
            const tokens = clean.split(/\s+/).filter(Boolean);
            // v0.12：以前所有检索词都带作者名开头，标题后面多出站点文字（如「_海角网」）时 Emby 按整串搜不到。
            // v0.13：检索词按命中精确度排序，前两个词（去后缀完整标题 + 首词/作者）并发查询即可命中；
            // 去作者核心标题、最长特征词、前两词放到第二批兜底，未命中时不再串行打满 8 个请求。
            add(clean.slice(0, 120));
            if (tokens.length > 1) {
                const first = tokens[0];
                const asciiShort = /^[A-Za-z0-9-]+$/.test(first) && first.length < 5;
                if (first.length >= 2 && !/^\d+$/.test(first) && !asciiShort) add(first.slice(0, 12));
                else add(tokens.slice(0, 2).join(' ').slice(0, 16));
                const rest = tokens.slice(1);
                const sortedRest = rest.slice().sort((a, b) => b.length - a.length);
                if (sortedRest[0] && sortedRest[0].length >= 2) add(sortedRest[0].slice(0, 40));
                add(rest.join(' ').slice(0, 80));
                add(tokens.slice(0, 2).join(' ').slice(0, 20));
                const sortedAll = tokens.slice().sort((a, b) => b.length - a.length);
                if (sortedAll[0] && sortedAll[0].length >= 2) add(sortedAll[0].slice(0, 40));
            } else if (clean.length > 6) {
                add(clean.slice(0, Math.min(clean.length, 12)));
            }
            return terms.slice(0, 7);
        },
        _readEmbySearchDiskCache() {
            if (this._embySearchDisk) return this._embySearchDisk;
            let db = {};
            try { db = GM_getValue('m3u8_emby_search_cache', {}) || {}; } catch (_) { db = {}; }
            if (!db || typeof db !== 'object') db = {};
            this._embySearchDisk = db;
            return db;
        },
        _embySearchCacheKey(base, auth, term) {
            return base + '|' + ((auth && auth.userId) || '') + '|' + String(term || '').trim().toLowerCase();
        },
        _getCachedEmbySearch(key) {
            const now = Date.now();
            const mem = this._embySearchCache.get(key);
            if (mem && now - mem.ts < this.EMBY_SEARCH_TTL) return mem.items;
            if (mem) this._embySearchCache.delete(key);
            const db = this._readEmbySearchDiskCache();
            const rec = db[key];
            if (rec && Array.isArray(rec.items) && now - Number(rec.ts || 0) < this.EMBY_SEARCH_DISK_TTL) {
                this._embySearchCache.set(key, { ts: Number(rec.ts) || now, items: rec.items });
                return rec.items;
            }
            return null;
        },
        _setCachedEmbySearch(key, items) {
            if (!key) return;
            const rec = { ts: Date.now(), items: Array.isArray(items) ? items : [] };
            this._embySearchCache.set(key, rec);
            if (this._embySearchCache.size > 120) {
                const old = [...this._embySearchCache.keys()].slice(0, 30);
                old.forEach(k => this._embySearchCache.delete(k));
            }
            try {
                const db = this._readEmbySearchDiskCache();
                db[key] = rec;
                const keys = Object.keys(db).sort((a, b) => Number(db[b].ts || 0) - Number(db[a].ts || 0));
                keys.slice(12).forEach(k => delete db[k]);
                GM_setValue('m3u8_emby_search_cache', db);
            } catch (_) {}
        },
        clearEmbySearchCache() {
            this._embySearchCache.clear();
            this._embySearchPending.clear();
            this._embySearchDisk = null;
            this._embySearchGen = (this._embySearchGen || 0) + 1;
            try { GM_setValue('m3u8_emby_search_cache', {}); } catch (_) {}
        },
        embySearchApi(base, auth, term, force) {
            const key = this._embySearchCacheKey(base, auth, term);
            if (!force) {
                const cached = this._getCachedEmbySearch(key);
                if (cached) return Promise.resolve(cached);
            }
            const pendingKey = key + (force ? '#force' : '');
            if (this._embySearchPending.has(pendingKey)) return this._embySearchPending.get(pendingKey);
            const gen = this._embySearchGen || 0;
            const task = new Promise((resolve, reject) => {
                if (!this._embySearchQueue) this._embySearchQueue = [];
                this._embySearchQueue.push({ key, base, auth, term, force, gen, resolve, reject });
                this._drainEmbySearchQueue();
            });
            this._embySearchPending.set(pendingKey, task);
            const clear = () => {
                if (this._embySearchPending && this._embySearchPending.get(pendingKey) === task) this._embySearchPending.delete(pendingKey);
            };
            task.then(clear, clear);
            return task;
        },
        _drainEmbySearchQueue() {
            const limit = this.EMBY_SEARCH_CONCURRENCY || 3;
            while (this._embySearchActive < limit && this._embySearchQueue && this._embySearchQueue.length) {
                const job = this._embySearchQueue.shift();
                this._embySearchActive += 1;
                (async () => {
                    try {
                        const qs = new URLSearchParams({
                            SearchTerm: job.term,
                            Recursive: 'true',
                            IncludeItemTypes: 'Movie,Series,Episode,Video,MusicVideo',
                            Fields: 'Path,SeriesName,ProductionYear,IndexNumber,ParentIndexNumber,MediaSources,ServerId,UserData,RunTimeTicks',
                            Limit: '40',
                            ImageTypeLimit: '0',
                            EnableTotalRecordCount: 'false'
                        }).toString();
                        const path = (job.auth.userId ? '/Users/' + encodeURIComponent(job.auth.userId) : '') + '/Items?' + qs;
                        const j = await this.embyJson(job.base + path, job.auth.token);
                        const raw = j && Array.isArray(j.Items) ? j.Items : [];
                        const items = raw.map(it => this.mapEmbyItem(it)).filter(m => m.id);
                        if ((this._embySearchGen || 0) === job.gen) this._setCachedEmbySearch(job.key, items);
                        job.resolve(items);
                    } catch (e) {
                        job.reject(e);
                    } finally {
                        this._embySearchActive = Math.max(0, this._embySearchActive - 1);
                        this._drainEmbySearchQueue();
                    }
                })();
            }
        },
        async matchEmby(title, cfg, force) {
            const scope = await this.getMatchScope(force);
            if (!force) {
                const cached = this.getCached('emby', title);
                if (cached) return cached;
            }
            const key = this.cacheKey('emby', title) + (force ? '|force' : '');
            if (this.pending.has(key)) return this.pending.get(key);
            const task = (async () => {
                const base = await this.embyResolveBase(cfg);
                const auth = await this.embyEnsureAuth(cfg, base);
                const terms = this.embySearchTerms(title);
                const found = new Map();
                let lastErr = null;
                let anyOk = false;
                // v0.14：严格按后端固定搜索范围过滤 Emby 候选；范围外的命中一律丢弃，不做跨范围兜底。
                const absorb = (items, sc) => {
                    (items || []).forEach(m => {
                        if (!m || !m.id) return;
                        if (!this.scopeAllowsEmbyItem(sc, m)) return;
                        const baseName = m.path ? String(m.path).split(/[\\/]/).pop() || '' : '';
                        const score = Math.max(
                            this.matchScore(title, m.name),
                            m.seriesName ? this.matchScore(title, m.seriesName) : 0,
                            baseName ? this.matchScore(title, baseName) : 0
                        );
                        if (!score) return;
                        const prev = found.get(m.id);
                        if (!prev || score > prev._score) found.set(m.id, Object.assign({}, m, { _score: score }));
                    });
                };
                // v0.13：检索词已按精确度排序，这里分两批并发查询（同一批同时发出，命中即停）。
                // v0.12 按顺序逐个 await，未命中时要串行等最多 8 次 Emby 搜索，是 Emby 匹配变慢的主因。
                const runWave = async (wave) => {
                    if (!wave.length) return { hit: false, items: 0, ok: false };
                    const settled = await Promise.all(wave.map(term => this.embySearchApi(base, auth, term, !!force)
                        .then(items => ({ ok: true, items }))
                        .catch(e => ({ ok: false, e }))));
                    let waveItems = 0;
                    let waveOk = false;
                    settled.forEach(res => {
                        if (!res.ok) { lastErr = res.e; return; }
                        waveOk = true;
                        anyOk = true;
                        const arr = Array.isArray(res.items) ? res.items : [];
                        waveItems += arr.length;
                        absorb(arr, scope);
                    });
                    return { hit: found.size > 0, items: waveItems, ok: waveOk };
                };
                // 第一波：去后缀完整标题 + 首词/作者（有编号时为 编号 + 完整标题），2 个并发请求。
                const wave1 = await runWave(terms.slice(0, 2));
                // 第二波兜底：第一波未命中时，补查去掉作者的核心标题 / 最长特征词 / 前两词（同样并发）。
                if (!wave1.hit && wave1.ok && terms.length > 2) {
                    await runWave(terms.slice(2, 5));
                }
                // v0.14：不再接受固定搜索范围之外的候选（v0.12/v0.13 在范围未命中时会忽略范围重吸全部候选，
                // 导致匹配结果显示范围外的文件，也绕过了后端固定搜索规则）。
                if (!found.size && !anyOk && lastErr) throw lastErr;
                const list = [...found.values()]
                    .sort((a, b) => b._score - a._score || String(a.name || '').localeCompare(String(b.name || '')))
                    .slice(0, 20)
                    .map(x => { const y = Object.assign({}, x); delete y._score; return y; });
                this.setCached('emby', title, list);
                return list;
            })().finally(() => { this.pending.delete(key); });
            this.pending.set(key, task);
            return task;
        },

        arkRawRequest(url, data, cfg, timeout) {
            return new Promise((resolve, reject) => {
                const headers = { 'Content-Type': 'application/json' };
                if (cfg && cfg.pass) headers['X-Ark-Key'] = cfg.pass;
                GM_xmlhttpRequest({
                    method: 'POST',
                    url,
                    headers,
                    data: JSON.stringify(data || {}),
                    timeout: timeout || 20000,
                    onload: res => {
                        let parsed = null;
                        try { parsed = JSON.parse(res.responseText || 'null'); } catch (_) {}
                        resolve({ status: res.status, ok: res.status >= 200 && res.status < 300, data: parsed });
                    },
                    onerror: () => reject(new Error('无法连接 Ark 服务')),
                    ontimeout: () => reject(new Error('Ark 请求超时'))
                });
            });
        },
        // v0.14：固定搜索范围只包含网盘引擎账号（account_id > 0）时，把唯一的引擎账号作为 account_id 传给后端索引搜索；
        // 范围只含本地目录时根本不查云端索引。
        scopeIndexAccount(scope) {
            const s = scope || { mode: 'global' };
            if (s.mode !== 'volume' && s.mode !== 'pool') return 0;
            const arr = s.mode === 'volume' ? (s.volumes || []) : (s.pools || []);
            const ids = [];
            arr.forEach(v => {
                const id = Number(v && v.account_id);
                if (id > 0 && ids.indexOf(id) < 0) ids.push(id);
            });
            return ids.length === 1 ? ids[0] : 0;
        },
        scopeNeedsIndexArk(scope) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'global') return true;
            return this.scopeIndexAccount(s) > 0 || this.scopeNeedsEngineArk(s);
        },
        async arkSearchApi(keyword, force, scope) {
            if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
            const key = String(keyword || '').trim().toLowerCase();
            const aid = this.scopeIndexAccount(scope);
            const memoKey = (aid ? aid + '|' : '') + key;
            // v0.13：/api/ark/search 只查后端内存文件索引，相同关键词短时间缓存并合并并发请求，
            // 同一页多张卡片共享作者词查询时只打后端一次。
            if (!force) {
                const rec = this._arkIndexMemo && this._arkIndexMemo.get(memoKey);
                if (rec && Date.now() - Number(rec.ts || 0) < (this.ARK_INDEX_TTL || 15000)) return rec.value;
            }
            if (!this._arkIndexPending) this._arkIndexPending = new Map();
            const pendingKey = memoKey + (force ? '#force' : '');
            if (this._arkIndexPending.has(pendingKey)) return this._arkIndexPending.get(pendingKey);
            const payload = { keyword: String(keyword || ''), fresh: !!force };
            if (aid > 0) payload.account_id = aid;
            const task = Backend.call('POST', '/api/ark/search', payload, true, 30000)
                .then(r => {
                    if (!this._arkIndexMemo) this._arkIndexMemo = new Map();
                    if (this._arkIndexMemo.size > 200) this._arkIndexMemo.clear();
                    this._arkIndexMemo.set(memoKey, { ts: Date.now(), value: r });
                    return r;
                });
            this._arkIndexPending.set(pendingKey, task);
            const clear = () => { if (this._arkIndexPending && this._arkIndexPending.get(pendingKey) === task) this._arkIndexPending.delete(pendingKey); };
            task.then(clear, clear);
            return task;
        },
        _localSearchQueue: [],
        _localSearchActive: 0,
        _localSearchMemo: new Map(),
        _localSearchGen: 0,
        _clearLocalSearchCache() {
            this._localSearchGen = (this._localSearchGen || 0) + 1;
            this._localSearchMemo = new Map();
            this._localSearchPending = new Map();
            this._localSearchDiskCache = null;
            this._engineSearchMemo = new Map();
            this._arkIndexMemo = new Map();
            this._arkIndexPending = new Map();
            try { GM_setValue('m3u8_ark_local_search_cache', {}); } catch (_) {}
        },
        localSearchKeyword(title) {
            const clean = this.cleanTitle(title).replace(/\s+/g, ' ').trim();
            if (!clean) return '';
            const tokens = clean.split(/\s+/).filter(Boolean);
            let key = '';
            if (tokens.length > 1) {
                const first = tokens[0];
                const asciiShort = /^[A-Za-z0-9-]+$/.test(first) && first.length < 5;
                if (first.length >= 2 && !/^\d+$/.test(first) && !asciiShort) key = first.slice(0, 12);
                else key = tokens.slice(0, 2).join(' ').slice(0, 16);
            } else {
                key = clean.slice(0, 10);
            }
            if (key.length < 2) key = clean.slice(0, 8);
            return key;
        },
        _readLocalSearchDiskCache() {
            if (this._localSearchDiskCache) return this._localSearchDiskCache;
            let db = {};
            try { db = GM_getValue('m3u8_ark_local_search_cache', {}) || {}; } catch (_) { db = {}; }
            if (!db || typeof db !== 'object') db = {};
            this._localSearchDiskCache = db;
            return db;
        },
        // v0.14：本地搜索缓存键带上固定搜索范围里的本地目录签名，不同范围/目录集合的结果不会串用。
        _localSearchScopeKey(scope) {
            const s = scope || this.scope || { mode: 'global' };
            if (s.mode === 'pool') {
                const ids = (s.pools || []).map(p => Number(p.account_id)).sort((a, b) => a - b);
                return 'pool:' + ids.join(',');
            }
            if (s.mode === 'volume') {
                const vols = (s.volumes || []).filter(v => Number(v.account_id) === -2).map(v => this._normPath(v.path)).sort();
                return 'volume:' + vols.join('|');
            }
            return 'global';
        },
        _localSearchCacheKey(keyword, scope) {
            const kw = String(keyword || '').trim().toLowerCase();
            if (!kw) return '';
            return this._localSearchScopeKey(scope) + '|' + kw;
        },
        _getCachedLocalSearch(keyword, scope) {
            const key = this._localSearchCacheKey(keyword, scope);
            if (!key) return null;
            const now = Date.now();
            const mem = this._localSearchMemo && this._localSearchMemo.get(key);
            if (mem && now - mem.ts < 120000) return mem.items;
            const db = this._readLocalSearchDiskCache();
            const rec = db[key];
            if (rec && Array.isArray(rec.items) && now - Number(rec.ts || 0) < 120000) {
                if (!this._localSearchMemo) this._localSearchMemo = new Map();
                this._localSearchMemo.set(key, { ts: Number(rec.ts) || now, items: rec.items });
                return rec.items;
            }
            return null;
        },
        _setCachedLocalSearch(keyword, items, scope) {
            const key = this._localSearchCacheKey(keyword, scope);
            if (!key || !Array.isArray(items)) return;
            const slim = items.slice(0, 200).map(x => ({
                id: x.id, name: x.name, path: x.path, size: Number(x.size) || 0,
                is_dir: !!x.is_dir, account_id: x.account_id,
                account_label: x.account_label || (Number(x.account_id) === -2 ? '本地硬盘' : '')
            }));
            const rec = { ts: Date.now(), items: slim };
            if (!this._localSearchMemo) this._localSearchMemo = new Map();
            this._localSearchMemo.set(key, rec);
            try {
                const db = this._readLocalSearchDiskCache();
                db[key] = rec;
                const keys = Object.keys(db).sort((a, b) => Number(db[b].ts || 0) - Number(db[a].ts || 0));
                keys.slice(16).forEach(k => delete db[k]);
                GM_setValue('m3u8_ark_local_search_cache', db);
            } catch (_) {}
        },
        arkLocalSearchApi(keyword, force, scope) {
            const key = String(keyword || '').trim();
            const sc = scope || this.scope || { mode: 'global' };
            const cacheKey = this._localSearchCacheKey(key, sc);
            if (!force) {
                const cached = this._getCachedLocalSearch(key, sc);
                if (cached) return Promise.resolve({ ok: true, items: cached, cached: true });
            }
            if (!this._localSearchPending) this._localSearchPending = new Map();
            const pendingKey = force ? cacheKey + '#force' : cacheKey;
            if (this._localSearchPending.has(pendingKey)) return this._localSearchPending.get(pendingKey);
            const gen = this._localSearchGen || 0;
            const task = new Promise((resolve, reject) => {
                if (!this._localSearchQueue) this._localSearchQueue = [];
                this._localSearchQueue.push({ keyword: key, cacheKey, scope: sc, gen, resolve, reject });
                this._drainLocalSearchQueue();
            });
            this._localSearchPending.set(pendingKey, task);
            const clear = () => { if (this._localSearchPending && this._localSearchPending.get(pendingKey) === task) this._localSearchPending.delete(pendingKey); };
            task.then(clear, clear);
            return task;
        },
        _drainLocalSearchQueue() {
            while (this._localSearchActive < 2 && this._localSearchQueue && this._localSearchQueue.length) {
                const job = this._localSearchQueue.shift();
                this._localSearchActive += 1;
                (async () => {
                    try {
                        if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
                        const sc = job.scope || { mode: 'global' };
                        // v0.14：严格按照后端下载器固定匹配范围构造本地搜索请求。
                        // 目录搜索（volume）：每个本地固定目录单独带 scope:"dir" + path 查询，后端只扫这个目录及其子目录，
                        // 不再像 v0.12/v0.13 那样不带 scope/path 从本地根目录全盘递归（新版后端会给每次调用 10 秒扫描预算）。
                        // 存储池（pool）/全局（global）：包含本地硬盘时搜索整个本地账号。
                        const targets = [];
                        const addTarget = (rawPath) => {
                            if (sc.mode === 'volume') {
                                // 保留原始大小写：后端本地目录在 Linux 容器内区分大小写。
                                const p = String(rawPath || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                                if (!targets.some(t => t.dir && t.path === p)) targets.push({ dir: !!p, path: p });
                            } else if (!targets.length) {
                                targets.push({ dir: false, path: '' });
                            }
                        };
                        if (sc.mode === 'volume') {
                            (sc.volumes || []).forEach(v => { if (Number(v.account_id) === -2) addTarget(v.path); });
                        } else if (sc.mode === 'pool') {
                            if ((sc.pools || []).some(p => Number(p.account_id) === -2)) addTarget('');
                        } else {
                            addTarget('');
                        }
                        if (!targets.length) {
                            job.resolve({ ok: true, keyword: job.keyword, items: [], local: true });
                            return;
                        }
                        const settled = await Promise.all(targets.map(async t => {
                            const payload = { keyword: job.keyword, account_id: -2, global: false };
                            if (t.dir) { payload.scope = 'dir'; payload.path = t.path; }
                            try {
                                const r = await Backend.call('POST', '/api/litepan/search', payload, true, 30000);
                                return { ok: true, r, t };
                            } catch (e) { return { ok: false, e, t }; }
                        }));
                        const items = [];
                        const seen = new Set();
                        const errors = [];
                        let truncated = false;
                        let firstErr = null;
                        settled.forEach(s => {
                            if (!s.ok) {
                                if (!firstErr) firstErr = s.e;
                                errors.push('搜索目录 ' + (s.t.path || '本地硬盘') + ' 失败：' + String((s.e && s.e.message) || s.e));
                                return;
                            }
                            const r = s.r;
                            if (r && r.truncated) truncated = true;
                            (r && Array.isArray(r.errors) ? r.errors : []).forEach(x => {
                                const msg = String(x || '').trim();
                                if (msg && errors.indexOf(msg) < 0) errors.push(msg);
                            });
                            (r && Array.isArray(r.items) ? r.items : []).forEach(it => {
                                if (!it) return;
                                const aid = Number(it.account_id) || -2;
                                const p = String(it.path || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
                                const k = aid + '|' + (p || String(it.id == null ? '' : it.id));
                                if (seen.has(k)) return;
                                seen.add(k);
                                items.push(it);
                            });
                        });
                        if (!items.length && firstErr && settled.every(s => !s.ok)) throw firstErr;
                        const out = { ok: true, keyword: job.keyword, items, local: true, truncated, errors };
                        if ((this._localSearchGen || 0) === job.gen) this._setCachedLocalSearch(job.keyword, items, sc);
                        job.resolve(out);
                    } catch (e) {
                        job.reject(e);
                    }
                    finally {
                        this._localSearchActive = Math.max(0, this._localSearchActive - 1);
                        this._drainLocalSearchQueue();
                    }
                })();
            }
        },
        scopeNeedsLocalArk(scope) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'pool') return s.pools.some(p => Number(p.account_id) === -2);
            if (s.mode === 'volume') return s.volumes.some(v => Number(v.account_id) === -2);
            return true;
        },
        // 新版后端 /api/ark/search 只查文件索引（目录缓存），索引里没有时不会实时查网盘。
        // 网盘引擎账号（account_id > 0）仍支持 /api/litepan/search 的实时 net-search，用它做 Ark 匹配兜底。
        scopeNeedsEngineArk(scope) {
            const s = scope || { mode: 'global' };
            if (s.mode === 'pool') return s.pools.some(p => Number(p.account_id) > 0);
            if (s.mode === 'volume') return s.volumes.some(v => Number(v.account_id) > 0);
            return true;
        },
        scopeAllowsEngineAccount(scope, aid) {
            const s = scope || { mode: 'global' };
            const n = Number(aid) || 0;
            if (!(n > 0)) return false;
            if (s.mode === 'pool') return s.pools.some(p => Number(p.account_id) === n);
            if (s.mode === 'volume') return s.volumes.some(v => Number(v.account_id) === n);
            return true;
        },
        async arkEngineAccountIds(scope, force) {
            if (!this.scopeNeedsEngineArk(scope)) return [];
            const now = Date.now();
            const cache = this._engineAccountsCache;
            // v0.13：账号列表按 60s 缓存，刷新匹配（force）也不再重拉 /api/litepan/accounts；
            // 账号列表变动很少，强制刷新会白白多等一次 15s 超时的请求。
            if (!cache || now - Number(cache.ts || 0) > 60000) {
                let accounts = null;
                try {
                    const r = await Backend.call('POST', '/api/litepan/accounts', {}, true, 15000);
                    if (r && Array.isArray(r.accounts)) accounts = r.accounts;
                } catch (_) { accounts = null; }
                if (accounts) this._engineAccountsCache = { ts: now, accounts };
                else if (!cache) this._engineAccountsCache = { ts: now - 45000, accounts: [] };
            }
            const list = (this._engineAccountsCache && Array.isArray(this._engineAccountsCache.accounts)) ? this._engineAccountsCache.accounts : [];
            const ids = [];
            list.forEach(a => {
                const id = Number(a && a.id);
                if (id > 0 && this.scopeAllowsEngineAccount(scope, id) && ids.indexOf(id) < 0) ids.push(id);
            });
            return ids;
        },
        _getCachedEngineSearch(aid, keyword) {
            const key = Number(aid) + '|' + String(keyword || '').trim().toLowerCase();
            const rec = this._engineSearchMemo && this._engineSearchMemo.get(key);
            if (rec && Date.now() - Number(rec.ts || 0) < this.ENGINE_SEARCH_TTL) return rec;
            return null;
        },
        arkEngineSearchApi(aid, keyword, force) {
            const key = Number(aid) + '|' + String(keyword || '').trim().toLowerCase();
            if (!force) {
                const cached = this._getCachedEngineSearch(aid, keyword);
                if (cached) return Promise.resolve(cached);
            }
            if (!this._engineSearchPending) this._engineSearchPending = new Map();
            const pendingKey = key + (force ? '#force' : '');
            if (this._engineSearchPending.has(pendingKey)) return this._engineSearchPending.get(pendingKey);
            const task = new Promise((resolve, reject) => {
                if (!this._engineSearchQueue) this._engineSearchQueue = [];
                this._engineSearchQueue.push({ aid: Number(aid), keyword: String(keyword || ''), resolve, reject });
                this._drainEngineSearchQueue();
            });
            // 只缓存成功结果；失败不写缓存，下次还能重试。
            task.then(rec => {
                if (!this._engineSearchMemo) this._engineSearchMemo = new Map();
                if (this._engineSearchMemo.size > 160) this._engineSearchMemo.clear();
                this._engineSearchMemo.set(key, rec);
            }).catch(() => {});
            this._engineSearchPending.set(pendingKey, task);
            const clear = () => { if (this._engineSearchPending && this._engineSearchPending.get(pendingKey) === task) this._engineSearchPending.delete(pendingKey); };
            task.then(clear, clear);
            return task;
        },
        _engineSearchRateOk() {
            const now = Date.now();
            const winMs = this.ENGINE_SEARCH_WINDOW_MS || 60000;
            const max = this.ENGINE_SEARCH_MAX_PER_WINDOW || 24;
            if (!this._engineSearchWin || now - this._engineSearchWin.start > winMs) this._engineSearchWin = { start: now, count: 0 };
            if (this._engineSearchWin.count >= max) return false;
            this._engineSearchWin.count += 1;
            return true;
        },
        _drainEngineSearchQueue() {
            const limit = Math.max(1, Number(this.ENGINE_SEARCH_CONCURRENCY) || 1);
            while (this._engineSearchActive < limit && this._engineSearchQueue && this._engineSearchQueue.length) {
                const job = this._engineSearchQueue.shift();
                this._engineSearchActive += 1;
                (async () => {
                    try {
                        if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
                        if (!this._engineSearchRateOk()) throw new Error('网盘实时搜索过于频繁，已暂停（每分钟最多 ' + (this.ENGINE_SEARCH_MAX_PER_WINDOW || 24) + ' 次）');
                        const gap = (this.ENGINE_SEARCH_MIN_GAP || 0) - (Date.now() - (this._engineSearchLastAt || 0));
                        if (gap > 0) await new Promise(resolve => setTimeout(resolve, gap));
                        this._engineSearchLastAt = Date.now();
                        const r = await Backend.call('POST', '/api/litepan/search', {
                            keyword: job.keyword,
                            account_id: job.aid,
                            global: false
                        }, true, this.ENGINE_SEARCH_TIMEOUT || 25000);
                        job.resolve({
                            ts: Date.now(),
                            items: r && Array.isArray(r.items) ? r.items : [],
                            errors: r && Array.isArray(r.errors) ? r.errors.map(x => String(x || '')).filter(Boolean) : [],
                            fallback: r && Array.isArray(r.fallback) ? r.fallback : []
                        });
                    } catch (e) {
                        job.reject(e);
                    } finally {
                        this._engineSearchActive = Math.max(0, this._engineSearchActive - 1);
                        this._drainEngineSearchQueue();
                    }
                })();
            }
        },
        _absorbArkItem(found, scope, title, x) {
            if (!x || x.is_dir) return false;
            if (!this.scopeAllowsArkItem(scope, x)) return false;
            const name = String(x.name || '');
            const p = String(x.path || '');
            const baseName = p.split('/').pop() || '';
            const score = Math.max(this.matchScore(title, name), baseName ? this.matchScore(title, baseName) : 0);
            if (!score) return false;
            const aid = Number(x.account_id) || 0;
            const path = p.replace(/^\/+/, '');
            // 本地硬盘的 file_id 必须是相对路径（后端删除/改名按路径处理）。
            // 同时两个搜索接口可能返回同一文件但 id 不同，按 账号+路径 合并，避免出现重复行和删除无效。
            const id = aid === -2 ? (path || String(x.id == null ? '' : x.id)) : String(x.id == null ? '' : x.id);
            const mapKey = aid + '|' + (path || id).toLowerCase();
            const prev = found.get(mapKey);
            if (!prev || score > prev._score) {
                found.set(mapKey, {
                    provider: 'ark',
                    id,
                    name,
                    path,
                    size: Number(x.size) || 0,
                    account_id: x.account_id,
                    account_label: x.account_label || (aid === -2 ? '本地硬盘' : ''),
                    _score: score
                });
                return true;
            }
            return false;
        },
        _newArkDiag(title, scope) {
            return {
                ts: Date.now(),
                title: String(title || ''),
                scope: this.scopeSummary(scope),
                fatal: '',
                result: null,
                index: { ok: 0, empty: 0, building: false, source: '', errors: [] },
                local: { ok: 0, errors: [] },
                engine: { accounts: [], calls: 0, errors: [], skipped: '' },
                native: { calls: 0, dirs: [], errors: [], skipped: '' }
            };
        },
        _arkDiagKey(title) {
            return this.normalizeTitle(title) + '|' + (this.scopeSig || '');
        },
        _saveArkDiag(title, diag) {
            if (!this.arkDiag) this.arkDiag = new Map();
            if (this.arkDiag.size > 160) this.arkDiag.clear();
            this.arkDiag.set(this._arkDiagKey(title), diag);
        },
        _setArkDiagError(title, err) {
            const msg = String((err && err.message) || err || '未知错误');
            const prev = this.getArkDiag(title);
            const diag = prev || this._newArkDiag(title, this.scope || { mode: 'global' });
            diag.ts = Date.now();
            diag.fatal = msg;
            diag.result = 0;
            this._saveArkDiag(title, diag);
        },
        getArkDiag(title) {
            if (!this.arkDiag || !this.arkDiag.get) return null;
            return this.arkDiag.get(this._arkDiagKey(title)) || null;
        },
        arkDiagText(title) {
            const d = this.getArkDiag(title);
            if (!d) return '';
            if (!d.fatal && d.result != null && Number(d.result) > 0) return '';
            const bits = [];
            if (d.fatal) bits.push('查询失败：' + d.fatal);
            if (d.index && d.index.building) bits.push('后端目录缓存正在后台同步，完成后可重试');
            ((d.index && d.index.errors) || []).forEach(x => { if (x && !bits.some(b => b.indexOf(String(x)) >= 0)) bits.push(String(x)); });
            const eng = d.engine || {};
            const accounts = Array.isArray(eng.accounts) ? eng.accounts : [];
            const engErrors = (Array.isArray(eng.errors) ? eng.errors : []).filter(Boolean);
            const calls = Number(eng.calls) || 0;
            if (calls > 0) {
                bits.push('已实时搜索网盘引擎账号 ' + accounts.map(x => '#' + x).join('、') + '（' + calls + ' 次）：' + (engErrors.length ? engErrors.slice(0, 2).join('；') : '没有标题完全一致的文件'));
            } else if (eng.skipped) {
                bits.push(eng.skipped);
            }
            const nat = d.native || {};
            const natCalls = Number(nat.calls) || 0;
            const natErrors = (Array.isArray(nat.errors) ? nat.errors : []).filter(Boolean);
            if (natCalls > 0) {
                const dirCount = Array.isArray(nat.dirs) ? nat.dirs.length : 0;
                bits.push('115 直连实时搜索（' + natCalls + ' 次' + (dirCount ? '，找到演员目录 ' + dirCount + ' 个' : '，未找到演员目录') + '）：' + (natErrors.length ? natErrors.slice(0, 2).join('；') : '没有标题完全一致的文件'));
            } else if (nat.skipped) {
                bits.push(nat.skipped);
            }
            const loc = d.local || {};
            const locOk = Number(loc.ok) || 0;
            const locErrors = (Array.isArray(loc.errors) ? loc.errors : []).filter(Boolean);
            if (locOk > 0) {
                bits.push('已按固定搜索范围查询本地目录（' + locOk + ' 次）：' + (locErrors.length ? locErrors.slice(0, 2).join('；') : '没有标题匹配的文件'));
            }
            const idxOk = Number(d.index && d.index.ok) || 0;
            if (!calls && !natCalls && !idxOk && !locOk && !eng.skipped && !nat.skipped) {
                bits.push('固定搜索范围内没有可查询的网盘账号或本地目录');
            }
            if (d.scope) bits.push('检索范围：' + d.scope);
            return bits.join(' · ');
        },
        async _arkEngineLiveFallback(title, terms, scope, force, found, diag, absorb) {
            const accounts = await this.arkEngineAccountIds(scope, false);
            if (accounts.length) {
                diag.engine.accounts = accounts.slice();
            } else {
                // 多个范围依次跑时保留第一次查到的账号列表
                if (!diag.engine.accounts.length) diag.engine.accounts = [];
                return;
            }
            if (this._engineSearchQueue && this._engineSearchQueue.length > 16) {
                diag.engine.skipped = '网盘实时搜索排队过多，本次跳过';
                return;
            }
            // 实时搜索比索引查询昂贵：只用最精确的前两个关键词（完整标题 / 前两词），并限制频率。
            const termList = (Array.isArray(terms) && terms.length ? terms : this.titleTerms(title)).slice(0, 2);
            // v0.13：同一关键词下所有网盘引擎账号并发搜索（原来是账号逐个 await），整体限时 7s；
            // 第一个关键词已经返回候选时不再用第二个关键词重复实时搜索。
            const deadline = Date.now() + 7000;
            let anyOk = false;
            let lastErr = null;
            for (let i = 0; i < termList.length; i += 1) {
                if (found.size || Date.now() > deadline) break;
                const term = termList[i];
                let gotItems = false;
                await Promise.all(accounts.map(async (aid) => {
                    if (Date.now() > deadline) return;
                    diag.engine.calls += 1;
                    try {
                        const r = await this.arkEngineSearchApi(aid, term, !!force);
                        anyOk = true;
                        (r && Array.isArray(r.errors) ? r.errors : []).forEach(x => {
                            const t = String(x || '');
                            if (t && diag.engine.errors.indexOf(t) < 0) diag.engine.errors.push(t);
                        });
                        const items = r && Array.isArray(r.items) ? r.items : [];
                        if (items.length) gotItems = true;
                        items.forEach(x => { absorb(x); });
                    } catch (e) {
                        lastErr = e;
                        const msg = '账号 #' + aid + '：' + String((e && e.message) || e);
                        if (diag.engine.errors.indexOf(msg) < 0) diag.engine.errors.push(msg);
                    }
                }));
                if (found.size || gotItems) break;
            }
            if (!anyOk && lastErr) throw lastErr;
        },
        // 115 网页 Cookie 直连（account_id=-1）实时搜索兜底：
        // /api/ark/search 只查后端文件索引，索引没收录时永远 0 结果。
        // /api/litepan/search 在 native 模式下支持：按中文关键词做演员目录实时发现；带 path 时实时列出当前目录。
        // 因此先用标题首词（作者名）找演员目录，再逐个进入演员目录实时列目录并按完整标题匹配文件，
        // 列目录结果同时由后端写回文件索引，后续 /api/ark/search 可直接命中。
        async _arkNativeLiveFallback(title, terms, scope, force, found, diag, absorb) {
            if (!Backend.isConfigured()) return;
            if (!diag.native) diag.native = { calls: 0, dirs: [], errors: [], skipped: '' };
            const nd = diag.native;
            let accounts = [];
            // v0.13：读账号缓存即可，强刷匹配时不再强制重拉三个存储接口。
            try { accounts = (await Backend.listStorageAccounts(false)) || []; } catch (_) { accounts = []; }
            const nativeAcc = accounts.find(a => Number(a && a.id) === -1);
            if (!nativeAcc) return;
            if (this._localSearchQueue && this._localSearchQueue.length > 16) {
                nd.skipped = '115 实时搜索排队过多，本次跳过';
                return;
            }
            // v0.13：整个兜底限时 8s，作者名和完整标题两次实时搜索并发发出（原来串行，最坏要等两个 25s 超时），
            // 目录列表改为最多 5 个目录、3 路并发（原来最多 6 个目录串行逐个列）。
            const deadline = Date.now() + 8000;
            const actorKw = this.localSearchKeyword(title) || '';
            const coreTerm = String((Array.isArray(terms) && terms[0]) || this.cleanTitle(title) || title || '').trim();
            const dirs = [];
            const seenDir = new Set();
            const addDir = (p) => {
                p = String(p || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!p || p.split('/').filter(Boolean).length < 2) return;
                if (seenDir.has(p.toLowerCase())) return;
                seenDir.add(p.toLowerCase());
                dirs.push(p);
            };
            const collectDirs = (items) => {
                (items || []).forEach(it => {
                    if (!it || !it.is_dir) return;
                    const p = String(it.path || '').replace(/^\/+|\/+$/g, '');
                    const base = p.split('/').pop() || String(it.name || '');
                    if (Utils.actorNameHit(String(it.name || base), actorKw) || Utils.actorNameHit(base, actorKw)) addDir(p);
                });
            };
            const pushErr = (e) => {
                const msg = String((e && e.message) || e || '').trim();
                if (msg && nd.errors.indexOf(msg) < 0) nd.errors.push(msg);
            };
            const pushNote = (msg) => {
                const t = String(msg || '').trim();
                if (t && nd.errors.indexOf(t) < 0) nd.errors.push(t);
            };
            // 1) 作者名（中文）触发演员目录发现；2) 去后缀完整标题直接查 115 索引 —— 两者并发。
            const searches = [];
            if (actorKw && actorKw.length >= 2) searches.push({ keyword: actorKw, withNotes: true });
            if (coreTerm && coreTerm.length >= 2 && coreTerm !== actorKw) searches.push({ keyword: coreTerm, withNotes: false });
            await Promise.all(searches.map(async (s) => {
                if (Date.now() > deadline) return;
                nd.calls += 1;
                try {
                    const r = await Backend.call('POST', '/api/litepan/search', { keyword: s.keyword, account_id: -1, global: false }, true, 12000);
                    const items = r && Array.isArray(r.items) ? r.items : [];
                    items.forEach(x => { if (x && !x.is_dir) absorb(x); });
                    collectDirs(items);
                    if (s.withNotes) (r && Array.isArray(r.errors) ? r.errors : []).forEach(pushNote);
                } catch (e) { pushErr(e); }
            }));
            nd.dirs = dirs.slice(0, 8);
            if (found.size) return;
            const accLabel = String(nativeAcc.name || '115 网盘');
            const mkItem = (it, dir, fallbackName) => {
                const nm = String((it && it.name) || fallbackName || '');
                const p = String((it && it.path) || (dir ? dir + '/' + nm : nm)).replace(/^\/+/, '');
                return {
                    id: it && it.id != null && String(it.id) !== '' ? String(it.id) : p,
                    name: nm,
                    path: p,
                    is_dir: false,
                    size: Number(it && it.size) || 0,
                    account_id: -1,
                    account_label: accLabel
                };
            };
            // 3) 进入演员目录实时列目录，按完整标题匹配视频文件（目录内的子文件夹名命中标题时再进一层）
            const listQueue = dirs.slice(0, 5);
            const listOneDir = async (dir) => {
                if (found.size || Date.now() > deadline) return;
                nd.calls += 1;
                try {
                    const r = await Backend.listDirs(-1, '', dir);
                    const items = r && Array.isArray(r.items) ? r.items : [];
                    const subDirs = [];
                    items.forEach(it => {
                        if (!it) return;
                        const nm = String(it.name || '');
                        const itPath = String(it.path || (dir + '/' + nm)).replace(/^\/+/, '');
                        if (it.is_dir) {
                            if (this.matchScore(title, nm) > 0) subDirs.push({ id: it.id, path: itPath, name: nm });
                            return;
                        }
                        absorb(mkItem(it, dir));
                    });
                    for (const sd of subDirs.slice(0, 3)) {
                        if (found.size || Date.now() > deadline) return;
                        nd.calls += 1;
                        try {
                            const r2 = await Backend.listDirs(-1, sd.id != null ? String(sd.id) : '', sd.path);
                            const items2 = r2 && Array.isArray(r2.items) ? r2.items : [];
                            items2.forEach(it => { if (it && !it.is_dir) absorb(mkItem(it, sd.path)); });
                        } catch (e) { pushErr(e); }
                    }
                } catch (e) { pushErr(e); }
            };
            const worker = async () => {
                while (listQueue.length && !found.size && Date.now() <= deadline) {
                    const dir = listQueue.shift();
                    await listOneDir(dir);
                }
            };
            await Promise.all(Array.from({ length: Math.min(3, listQueue.length) }, worker));
        },
        async matchArk(title, cfg, force) {
            const scope = await this.getMatchScope(force);
            if (!force) {
                const cached = this.getCached('ark', title);
                if (cached) return cached;
            }
            const key = this.cacheKey('ark', title) + (force ? '|force' : '');
            if (this.pending.has(key)) return this.pending.get(key);
            const task = (async () => {
                const terms = this.titleTerms(title);
                const localKey = this.localSearchKeyword(title);
                const found = new Map();
                const diag = this._newArkDiag(title, scope);
                const pool = [];
                let lastErr = null;
                let finished = false;
                const makeAbsorb = (sc) => (x) => {
                    if (!x || finished) return;
                    if (pool.indexOf(x) < 0) pool.push(x);
                    this._absorbArkItem(found, sc, title, x);
                };
                // v0.13：等待一组任务全部结束，但任意一个任务带回命中结果就提前返回，
                // 不再因为某个慢接口（本地盘全盘扫描 / 网盘实时搜索）拖住已经命中的匹配。
                const raceSettled = async (promises) => {
                    if (!promises.length) return;
                    await new Promise(resolve => {
                        let left = promises.length;
                        let done = false;
                        const finish = () => { if (!done) { done = true; resolve(); } };
                        promises.forEach(p => {
                            Promise.resolve(p).then(() => {
                                if (found.size) { finish(); return; }
                                left -= 1;
                                if (left <= 0) finish();
                            }, () => {
                                left -= 1;
                                if (left <= 0) finish();
                            });
                        });
                    });
                };
                const pushIndexError = (e) => {
                    const msg = String((e && e.message) || e || '');
                    if (msg && diag.index.errors.indexOf(msg) < 0) diag.index.errors.push(msg);
                };
                const pushLocalError = (e) => {
                    const msg = String((e && e.message) || e || '');
                    if (msg && diag.local.errors.indexOf(msg) < 0) diag.local.errors.push(msg);
                };
                // 1) 索引检索：只查固定搜索范围内允许的索引来源（全局 / 范围内网盘引擎账号），
                //    所有关键词并发查 /api/ark/search，本地固定目录搜索同时发出。
                const absorbScope = makeAbsorb(scope);
                const indexJobs = [];
                if (this.scopeNeedsIndexArk(scope)) {
                    terms.slice(0, 4).forEach(term => {
                        indexJobs.push((async () => {
                            try {
                                const r = await this.arkSearchApi(term, !!force, scope);
                                diag.index.ok += 1;
                                if (r && r.building) diag.index.building = true;
                                if (r && r.source) diag.index.source = String(r.source);
                                (r && Array.isArray(r.errors) ? r.errors : []).forEach(x => {
                                    const msg = String(x || '');
                                    if (msg && diag.index.errors.indexOf(msg) < 0) diag.index.errors.push(msg);
                                });
                                const items = r && Array.isArray(r.items) ? r.items : [];
                                if (!items.length) { diag.index.empty += 1; return; }
                                items.forEach(x => absorbScope(x));
                            } catch (e) {
                                lastErr = e;
                                pushIndexError(e);
                            }
                        })());
                    });
                }
                // 本地盘按标题前缀查一次并缓存（同作者多个标题共享一次扫描结果），再在本地做相似匹配。
                // v0.14：请求带固定搜索范围里的本地目录（scope:"dir"+path），只扫后端配置的目录。
                if (this.scopeNeedsLocalArk(scope)) {
                    indexJobs.push((async () => {
                        try {
                            const r = await this.arkLocalSearchApi(localKey || terms[0] || title, !!force, scope);
                            diag.local.ok += 1;
                            (r && Array.isArray(r.errors) ? r.errors : []).forEach(x => {
                                const msg = String(x || '');
                                if (msg && diag.local.errors.indexOf(msg) < 0) diag.local.errors.push(msg);
                            });
                            const items = r && Array.isArray(r.items) ? r.items : [];
                            items.forEach(x => absorbScope(x));
                        } catch (e) {
                            lastErr = e;
                            pushLocalError(e);
                        }
                    })());
                }
                await raceSettled(indexJobs);
                // 新版后端 /api/ark/search 只查文件索引（目录缓存），索引没收录时永远 0 结果。
                // 用 /api/litepan/search 对索引范围内的网盘引擎账号做实时搜索兜底，
                // 以及 115 直连（-1）的演员目录实时发现 + 列目录兜底；命中后后端也会写回文件索引。
                // v0.13：两种兜底并发执行、各自限时，谁先命中用谁（v0.12 是串行，最坏要等几十秒）。
                const liveFallback = async (sc, absorb) => {
                    const jobs = [];
                    if (this.scopeNeedsEngineArk(sc)) {
                        jobs.push((async () => {
                            try { await this._arkEngineLiveFallback(title, terms, sc, force, found, diag, absorb); }
                            catch (e) { const m = String((e && e.message) || e); if (diag.engine.errors.indexOf(m) < 0) diag.engine.errors.push(m); }
                        })());
                    }
                    // v0.14：115 直连账号(-1/0) 不在后端下载器固定匹配范围（目录/存储池只接受本地 -2 与网盘引擎 >0）里，
                    // 固定范围下不再调用 native 实时搜索；只有全局搜索模式才使用 115 直连兜底。
                    if (!sc || !sc.mode || sc.mode === 'global') {
                        jobs.push((async () => {
                            try { await this._arkNativeLiveFallback(title, terms, { mode: 'global' }, force, found, diag, absorb); }
                            catch (e) { const m = String((e && e.message) || e); if (diag.native && diag.native.errors.indexOf(m) < 0) diag.native.errors.push(m); }
                        })());
                    }
                    await raceSettled(jobs);
                };
                if (!found.size) await liveFallback(scope, absorbScope);
                // v0.14：删除固定范围未命中时的跨范围全局复核（v0.12/v0.13 会忽略固定范围重吸候选并全局搜索网盘账号，
                // 导致匹配结果跑到后端固定目录之外，也让每次未命中都多打一轮全盘/整账号搜索）。
                finished = true;
                if (!found.size && lastErr) throw lastErr;
                const list = [...found.values()]
                    .sort((a, b) => b._score - a._score)
                    .slice(0, 20)
                    .map(x => { const y = Object.assign({}, x); delete y._score; return y; });
                diag.result = list.length;
                diag.ts = Date.now();
                this._saveArkDiag(title, diag);
                this.setCached('ark', title, list);
                return list;
            })().finally(() => { this.pending.delete(key); });
            this.pending.set(key, task);
            return task;
        },
        appendBackendAuth(url) {
            try {
                const cfg = Backend.getConfig();
                const base = Backend.baseUrl(cfg);
                if (!base) return url;
                const target = new URL(url, base.replace(/\/+$/, '') + '/');
                const backendOrigin = new URL(base).origin;
                // 只给后端同源资源附加认证参数；strm/外部直链保持原样。
                if (target.origin !== backendOrigin) return target.href;
                if (cfg.apiKey) {
                    if (!target.searchParams.has('api_key')) target.searchParams.set('api_key', cfg.apiKey);
                } else if (cfg.token) {
                    if (!target.searchParams.has('token')) target.searchParams.set('token', cfg.token);
                }
                return target.href;
            } catch (_) {
                return url;
            }
        },
        arkDirectPlayUrl(item) {
            if (!item || !item.id || item.is_dir) return '';
            if (!Backend.isConfigured()) return '';
            const cfg = Backend.getConfig();
            const base = Backend.baseUrl(cfg);
            if (!base) return '';
            if (!cfg.apiKey && !cfg.token) return '';
            const name = String(item.name || '');
            if (/\.strm$/i.test(name)) return '';
            if (!/\.(?:mp4|mkv|avi|wmv|mov|m4v|ts|m2ts|rmvb|rm|flv|webm|mpg|mpeg|vob)$/i.test(name)) return '';
            const aid = Number(item.account_id);
            let raw = '';
            if (aid === -2) {
                const path = String(item.id || '').replace(/^\/+|\/+$/g, '');
                raw = '/api/local/file?' + new URLSearchParams({ path }).toString();
            } else {
                raw = '/api/play/stream?' + new URLSearchParams({
                    account_id: String(item.account_id == null ? 0 : item.account_id),
                    file_id: String(item.id),
                    file_name: name
                }).toString();
            }
            return this.appendBackendAuth(raw);
        },
        async arkPlayInfo(item) {
            let direct = this.arkDirectPlayUrl(item);
            if (direct) return { url: direct, kind: 'proxy' };
            if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
            const name = String((item && item.name) || '');
            if (item && !item.is_dir && !/\.strm$/i.test(name) && /\.(?:mp4|mkv|avi|wmv|mov|m4v|ts|m2ts|rmvb|rm|flv|webm|mpg|mpeg|vob)$/i.test(name)) {
                try { await Backend.ensureToken(); } catch (_) {}
                direct = this.arkDirectPlayUrl(item);
                if (direct) return { url: direct, kind: 'proxy' };
            }
            const payload = { account_id: item.account_id, file_id: item.id, name: item.name, path: item.path || '' };
            const r = await Backend.call('POST', '/api/ark/play', payload, true, 45000);
            const rawUrl = String((r && r.url) || '').trim();
            if (!rawUrl) throw new Error('Ark 未返回播放地址');
            // 后端 /api/local/file、/api/play/stream 等媒体接口需要鉴权；<video> 无法带自定义 Header，
            // 必须像后端下载链接一样把 token / api_key 放到查询参数里，否则会 401 导致无法播放。
            const url = this.appendBackendAuth(rawUrl);
            return { url, kind: String((r && r.kind) || '') };
        },
        async arkPlay(item) {
            const info = await this.arkPlayInfo(item);
            return info.url;
        },
        async arkRename(item, newName) {
            if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
            const nn = String(newName || '').trim();
            if (!nn) throw new Error('新文件名不能为空');
            const oldMediaKey = this.arkMediaKey(item);
            const isLocal = Number(item.account_id) === -2;
            const fileId = isLocal ? String(item.path || item.id || '') : String(item.id || '');
            await Backend.call('POST', '/api/ark/rename', {
                account_id: item.account_id,
                file_id: fileId,
                new_name: nn
            }, true, 30000);
            const p = String(item.path || '');
            const i = p.lastIndexOf('/');
            // 本地盘的 file_id 就是相对路径；改名后同步更新，避免后续播放/删除还带旧路径。
            if (Number(item.account_id) === -2) item.id = (i >= 0 ? p.slice(0, i) + '/' : '') + nn;
            item.path = (i >= 0 ? p.slice(0, i) + '/' : '') + nn;
            item.name = nn;
            const newMediaKey = this.arkMediaKey(item);
            if (oldMediaKey && newMediaKey !== oldMediaKey) {
                const oldInfo = this._mediaInfoMem.get(oldMediaKey);
                if (oldInfo) this._setCachedMediaInfo(newMediaKey, oldInfo);
            }
            this._clearLocalSearchCache();
        },
        async arkDelete(item) {
            if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
            const isLocal = Number(item.account_id) === -2;
            const fileId = isLocal ? String(item.path || item.id || '') : String(item.id || '');
            if (!fileId) throw new Error('缺少文件标识，无法删除');
            await Backend.call('POST', '/api/ark/delete', {
                account_id: item.account_id,
                file_ids: [fileId]
            }, true, 30000);
            this._clearLocalSearchCache();
        },
        _storageAccounts: null,
        _storageAccountsPromise: null,
        _storageAccountsAt: 0,
        async getStorageAccounts(force) {
            if (!force && this._storageAccounts && Date.now() - this._storageAccountsAt < 5 * 60 * 1000) return this._storageAccounts;
            if (!this._storageAccountsPromise) {
                this._storageAccountsPromise = Backend.listStorageAccounts()
                    .then(list => { this._storageAccounts = Array.isArray(list) ? list : []; this._storageAccountsAt = Date.now(); return this._storageAccounts; })
                    .catch(() => { this._storageAccounts = this._storageAccounts || []; return this._storageAccounts; })
                    .finally(() => { this._storageAccountsPromise = null; });
            }
            return this._storageAccountsPromise;
        },
        arkStorageLabel(item) {
            const aid = Number(item && item.account_id);
            const raw = String((item && item.account_label) || '').trim();
            const norm = s => {
                const t = String(s || '').trim();
                if (!t) return '';
                if (/本地|strm|localfs|local/i.test(t)) return '本地硬盘';
                if (/115/i.test(t)) return '115网盘';
                return t;
            };
            const rawNorm = norm(raw);
            if (rawNorm && rawNorm !== '网盘存储') return rawNorm;
            const hit = (this._storageAccounts || []).find(a => Number(a.id) === aid || (aid === -1 && Number(a.id) === 0));
            if (hit && hit.name) {
                const label = norm(hit.name);
                if (label) return label;
            }
            if (aid === -2) return '本地硬盘';
            if (aid === -1 || aid === 0) return '115网盘';
            return rawNorm || '网盘存储';
        },
        MEDIA_INFO_TTL: 7 * 24 * 3600 * 1000,
        MEDIA_INFO_FAIL_TTL: 5 * 60 * 1000,
        _mediaInfoMem: new Map(),
        _mediaInfoDisk: null,
        _mediaInfoPending: new Map(),
        arkMediaKey(item) {
            if (!item) return '';
            return String(item.account_id == null ? '' : item.account_id) + ':' + String(item.id || '') + ':' + (Number(item.size) || 0);
        },
        _readMediaInfoDiskCache() {
            if (this._mediaInfoDisk) return this._mediaInfoDisk;
            let db = {};
            try { db = GM_getValue('m3u8_ark_media_info_cache', {}) || {}; } catch (_) { db = {}; }
            if (!db || typeof db !== 'object') db = {};
            this._mediaInfoDisk = db;
            return db;
        },
        getCachedArkMediaInfo(item) {
            const key = this.arkMediaKey(item);
            if (!key) return null;
            const now = Date.now();
            const mem = this._mediaInfoMem.get(key);
            if (mem && (mem.ok || now - Number(mem._ts || 0) < this.MEDIA_INFO_FAIL_TTL)) return mem;
            if (mem) { this._mediaInfoMem.delete(key); return null; }
            const db = this._readMediaInfoDiskCache();
            const rec = db[key];
            if (rec && typeof rec === 'object') {
                const ok = !!rec.ok;
                if (ok || now - Number(rec._ts || 0) < this.MEDIA_INFO_FAIL_TTL) {
                    this._mediaInfoMem.set(key, rec);
                    return rec;
                }
            }
            return null;
        },
        _setCachedMediaInfo(key, info) {
            if (!key) return;
            this._mediaInfoMem.set(key, info);
            try {
                const db = this._readMediaInfoDiskCache();
                db[key] = info;
                const keys = Object.keys(db).sort((a, b) => Number(db[b]._ts || 0) - Number(db[a]._ts || 0));
                keys.slice(400).forEach(k => delete db[k]);
                GM_setValue('m3u8_ark_media_info_cache', db);
            } catch (_) {}
        },
        async ensureArkMediaInfo(items, opts) {
            const out = new Map();
            const list = Array.isArray(items) ? items : [];
            const force = !!(opts && opts.force);
            const groups = new Map();
            list.forEach(item => {
                if (!item || !item.id || item.is_dir) return;
                const key = this.arkMediaKey(item);
                if (!key) return;
                const cached = force ? null : this.getCachedArkMediaInfo(item);
                if (cached) { out.set(key, cached); return; }
                const aid = String(item.account_id == null ? '' : item.account_id);
                if (!groups.has(aid)) groups.set(aid, []);
                groups.get(aid).push(item);
            });
            if (!groups.size) return out;
            await this.getStorageAccounts().catch(() => {});
            const jobs = [];
            groups.forEach((groupItems, aid) => {
                const batch = groupItems.slice(0, 40);
                const ids = batch.map(x => String(x.id)).sort().join('|');
                const pendingKey = aid + '#' + ids;
                if (!force && this._mediaInfoPending.has(pendingKey)) {
                    jobs.push(this._mediaInfoPending.get(pendingKey).then(() => {
                        batch.forEach(it => { const hit = this.getCachedArkMediaInfo(it); if (hit) out.set(this.arkMediaKey(it), hit); });
                    }).catch(() => {}));
                    return;
                }
                const task = (async () => {
                    const payload = {
                        account_id: Number(aid),
                        items: batch.map(x => ({ file_id: String(x.id), name: String(x.name || ''), size: Number(x.size) || 0 }))
                    };
                    let results = [];
                    try {
                        const r = await Backend.call('POST', '/api/litepan/media-info', payload, true, 60000);
                        results = r && Array.isArray(r.items) ? r.items : [];
                    } catch (_) { results = []; }
                    const byId = new Map();
                    results.forEach(r => { if (r && r.file_id != null) byId.set(String(r.file_id), r); });
                    batch.forEach(it => {
                        const key = this.arkMediaKey(it);
                        const r = byId.get(String(it.id));
                        const ok = !!(r && r.ok);
                        const width = ok ? Number(r.width) || 0 : 0;
                        const height = ok ? Number(r.height) || 0 : 0;
                        const duration = ok ? Number(r.duration) || 0 : 0;
                        const resolution = ok ? (Utils.normalizeResolutionLabel(r.resolution || Utils.resolutionLabelFromDimensions(width, height) || '') || '') : '';
                        const clock = ok ? String(r.duration_clock || r.duration_text || (duration > 0 ? Utils.formatDurationClock(duration) : '') || '') : '';
                        const info = {
                            ok,
                            width,
                            height,
                            duration,
                            resolution,
                            duration_clock: clock,
                            duration_text: ok ? String(r.duration_text || clock || '') : '',
                            _ts: Date.now()
                        };
                        this._setCachedMediaInfo(key, info);
                        out.set(key, info);
                    });
                })().finally(() => { if (this._mediaInfoPending.get(pendingKey) === task) this._mediaInfoPending.delete(pendingKey); });
                this._mediaInfoPending.set(pendingKey, task);
                jobs.push(task);
            });
            await Promise.all(jobs.map(p => p.catch(() => {})));
            return out;
        },
        async embyUserOp(item, kind) {
            const cfg = this.getEmbyConfig();
            const base = await this.embyResolveBase(cfg);
            const auth = await this.embyEnsureAuth(cfg, base);
            if (!auth.userId) throw new Error('未获取到 Emby 用户信息，请检查 API Key / 登录账号');
            const uid = encodeURIComponent(auth.userId);
            const itemId = encodeURIComponent(item.id);
            let path = '';
            let method = 'POST';
            if (kind === 'favorite') path = '/Users/' + uid + '/FavoriteItems/' + itemId;
            else if (kind === 'unfavorite') { path = '/Users/' + uid + '/FavoriteItems/' + itemId; method = 'DELETE'; }
            else if (kind === 'played') path = '/Users/' + uid + '/PlayedItems/' + itemId;
            else if (kind === 'unplayed') { path = '/Users/' + uid + '/PlayedItems/' + itemId; method = 'DELETE'; }
            else if (kind === 'delete') { path = '/Items/' + itemId; method = 'DELETE'; }
            else throw new Error('未知操作');
            await this.embyJson(base + path, auth.token, { method, timeout: 20000 });
            this.clearEmbySearchCache();
        },
        async embyRefreshUserData(item) {
            if (!item || !item.id) return null;
            const cfg = this.getEmbyConfig();
            const base = await this.embyResolveBase(cfg);
            const auth = await this.embyEnsureAuth(cfg, base);
            if (!auth.userId) return item.userData || null;
            const j = await this.embyJson(base + '/Users/' + encodeURIComponent(auth.userId) + '/Items/' + encodeURIComponent(item.id) + '?Fields=UserData,RunTimeTicks', auth.token);
            if (j && Number(j.RunTimeTicks) > 0) item.runtime = Number(j.RunTimeTicks);
            const ud = j && j.UserData;
            if (ud) {
                item.userData = {
                    played: !!ud.Played,
                    favorite: !!ud.IsFavorite,
                    position: Number(ud.PlaybackPositionTicks) || 0
                };
            }
            return item.userData || null;
        },
        embyDetailUrl(item) {
            const cfg = this.getEmbyConfig();
            const base = this.baseCache.get('emby|' + this.embyNormBase(cfg.url)) || this.embyNormBase(cfg.url);
            if (!base || !item) return '';
            return base + '/web/index.html#!/item?id=' + encodeURIComponent(item.id) + (item.serverId ? '&serverId=' + encodeURIComponent(item.serverId) : '');
        },
        arkFolderUrl(item) {
            const base = Backend.baseUrl(Backend.getConfig());
            if (!base || !item) return '';
            const p = String(item.path || '');
            const i = p.lastIndexOf('/');
            const dir = i >= 0 ? p.slice(0, i) : '';
            const acc = item.account_id == null ? '' : String(item.account_id);
            return base.replace(/\/+$/, '') + '/#ark=' + encodeURIComponent(acc) + ':' + encodeURIComponent(dir);
        },
        async testEmby(cfg) {
            const base = await this.embyResolveBase(cfg);
            const auth = await this.embyEnsureAuth(cfg, base);
            let info = null;
            try { info = await this.embyJson(base + '/System/Info/Public', ''); } catch (_) {}
            if (auth.userId) {
                await this.embyJson(base + '/Users/' + encodeURIComponent(auth.userId) + '/Items?Recursive=false&Limit=1&Fields=Path', auth.token);
            }
            const name = info && (info.ServerName || info.Version) ? String(info.ServerName || info.Version) : base;
            return { ok: true, base, serverName: name, userId: auth.userId };
        },
        async testArk() {
            if (!Backend.isConfigured()) throw new Error('请先在「后端连接」配置并登录 Ark-push');
            const base = Backend.baseUrl(Backend.getConfig());
            await Backend.call('POST', '/api/ark/search', { keyword: 'connection-test', fresh: false });
            return { ok: true, base };
        }
    };

    // ==================== IndexedDB 持久化层 ====================
    // 分片二进制数据保存在 IndexedDB，避免 GM_setValue/localStorage 配额不足。
    const TaskStore = {
        dbPromise: null,
        open() {
            if (this.dbPromise) return this.dbPromise;
            this.dbPromise = new Promise((resolve, reject) => {
                if (!window.indexedDB) return reject(new Error('当前浏览器不支持 IndexedDB'));
                const req = indexedDB.open('M3U8SuperDownloaderPro', 1);
                req.onupgradeneeded = () => {
                    const db = req.result;
                    if (!db.objectStoreNames.contains('tasks')) db.createObjectStore('tasks', { keyPath: 'id' });
                    if (!db.objectStoreNames.contains('segments')) db.createObjectStore('segments', { keyPath: 'key' });
                };
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error || new Error('打开下载任务数据库失败'));
            });
            return this.dbPromise;
        },
        async put(store, value) {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(store, 'readwrite');
                tx.objectStore(store).put(value);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error || new Error('保存任务数据失败'));
                tx.onabort = () => reject(tx.error || new Error('保存任务数据已中止'));
            });
        },
        async getAll(store) {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const req = db.transaction(store, 'readonly').objectStore(store).getAll();
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = () => reject(req.error || new Error('读取任务数据失败'));
            });
        },
        async get(store, key) {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const req = db.transaction(store, 'readonly').objectStore(store).get(key);
                req.onsuccess = () => resolve(req.result);
                req.onerror = () => reject(req.error || new Error('读取分片失败'));
            });
        },
        async remove(store, key) {
            const db = await this.open();
            return new Promise((resolve, reject) => {
                const tx = db.transaction(store, 'readwrite');
                tx.objectStore(store).delete(key);
                tx.oncomplete = () => resolve();
                tx.onerror = () => reject(tx.error || new Error('删除任务数据失败'));
            });
        },
        // 每次打开新页面时清理上次已完成/已取消任务，避免旧标题重新出现并释放 IndexedDB 空间。
        // 保留未完成任务及其分片缓存，避免正在其他标签页下载的任务被破坏。
        async cleanupPreviousCompletedTasks() {
            const [tasks, segments] = await Promise.all([this.getAll('tasks'), this.getAll('segments')]);
            const removeIds = new Set(tasks.filter(t => ['completed', 'cancelled'].includes(t.status)).map(t => t.id));
            const liveIds = new Set(tasks.filter(t => !removeIds.has(t.id)).map(t => t.id));
            const removeKeys = segments.filter(seg => removeIds.has(seg.taskId) || !liveIds.has(seg.taskId)).map(seg => seg.key);
            if (!removeIds.size && !removeKeys.length) return;
            const db = await this.open();
            await new Promise((resolve, reject) => {
                const tx = db.transaction(['tasks', 'segments'], 'readwrite');
                const taskStore = tx.objectStore('tasks');
                const segmentStore = tx.objectStore('segments');
                for (const id of removeIds) taskStore.delete(id);
                for (const key of removeKeys) segmentStore.delete(key);
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error || new Error('清理旧任务缓存失败'));
                tx.onabort = () => reject(tx.error || new Error('清理旧任务缓存已中止'));
            });
        },
        // 下载完成后只保留最终合并文件与可选独立音轨，删除重复的视频分片缓存。
        async cleanupVideoSegments(taskId) {
            const all = await this.getAll('segments');
            const keys = all.filter(x => x.taskId === taskId && x.index >= 0).map(x => x.key);
            if (!keys.length) return;
            const db = await this.open();
            await new Promise((resolve, reject) => {
                const tx = db.transaction('segments', 'readwrite');
                const store = tx.objectStore('segments');
                for (const key of keys) store.delete(key);
                tx.oncomplete = resolve;
                tx.onerror = () => reject(tx.error || new Error('清理已完成分片失败'));
            });
        },
        async removeTask(taskId) {
            const all = await this.getAll('segments');
            await Promise.all(all.filter(x => x.taskId === taskId).map(x => this.remove('segments', x.key)));
            await this.remove('tasks', taskId);
        }
    };

    // ==================== 增强型网络请求层 ====================
    class NetworkManager {
        constructor() {
            this.requestQueue = [];
            this.activeRequests = new Map();
            this.keyCache = new Map();
            this.refreshConfig();
        }

        refreshConfig() {
            const config = Utils.getConfig();
            this.maxConcurrent = config.maxConcurrent;
            this.timeout = config.timeout;
            this.retryCount = config.retryCount;
        }

        cancelContext(context) {
            if (!context) return;
            context.isCancelled = true;
            for (const request of this.requestQueue.filter(r => r.context === context)) {
                this.requestQueue = this.requestQueue.filter(r => r !== request);
                request.reject(new Error('下载已取消'));
            }
            for (const [id, entry] of this.activeRequests) {
                if (entry.context === context) {
                    this.activeRequests.delete(id);
                    try { entry.handle?.abort?.(); } catch (_) {}
                    try { entry.reject(new Error('下载已取消')); } catch (_) {}
                }
            }
            this.processQueue();
        }

        async request(options, context = {}) {
            this.refreshConfig();
            return new Promise((resolve, reject) => {
                const requestId = Utils.generateId();
                const request = {
                    id: requestId,
                    ...options,
                    resolve,
                    reject,
                    retries: 0,
                    context,
                    rejectOnce: false
                };

                if (context.isCancelled) {
                    reject(new Error('Request cancelled'));
                    return;
                }

                this.requestQueue.push(request);
                this.processQueue();
            });
        }

        processQueue() {
            this.refreshConfig();
            while (this.activeRequests.size < this.maxConcurrent && this.requestQueue.length > 0) {
                const request = this.requestQueue.shift();
                if (request.context.isCancelled) {
                    request.reject(new Error('Download cancelled'));
                    continue;
                }
                this.executeRequest(request);
            }
        }

        executeRequest(request) {
            const finish = () => { this.activeRequests.delete(request.id); };
            const xhrOptions = {
                method: request.method || 'GET',
                url: request.url,
                headers: { 'Referer': window.location.href, 'Origin': window.location.origin, ...request.headers },
                timeout: request.timeout || this.timeout,
                responseType: request.responseType || 'text',
                onload: (response) => {
                    finish();
                    if (request.context.isCancelled) {
                        request.reject(new Error('Download cancelled'));
                        this.processQueue();
                        return;
                    }
                    if (response.status >= 200 && response.status < 300) {
                        request.resolve(response);
                    } else {
                        this.handleError(request, new Error(`HTTP ${response.status}`));
                    }
                    this.processQueue();
                },
                onerror: (error) => {
                    finish();
                    if (request.context.isCancelled) request.reject(new Error('Download cancelled'));
                    else this.handleError(request, error);
                    this.processQueue();
                },
                ontimeout: () => {
                    finish();
                    if (request.context.isCancelled) request.reject(new Error('Download cancelled'));
                    else this.handleError(request, new Error('Request timeout'));
                    this.processQueue();
                }
            };
            const handle = GM_xmlhttpRequest(xhrOptions);
            this.activeRequests.set(request.id, { request, context: request.context, handle, reject: request.reject });
        }

        handleError(request, error) {
            request.retries++;
            if (request.retries <= this.retryCount && !request.context.isCancelled) {
                const delay = Math.min(1000 * Math.pow(2, request.retries - 1), 10000);
                setTimeout(() => {
                    if (!request.context.isCancelled) {
                        this.requestQueue.unshift(request);
                        this.processQueue();
                    } else {
                        request.reject(new Error('Download cancelled'));
                    }
                }, delay);
            } else {
                request.reject(error);
            }
        }

        async getDecryptKey(keyUrl, context) {
            if (this.keyCache.has(keyUrl)) return this.keyCache.get(keyUrl);
            const response = await this.request({ url: keyUrl, responseType: 'arraybuffer' }, context);
            const key = new Uint8Array(response.response);
            this.keyCache.set(keyUrl, key);
            return key;
        }
    }

    // ==================== M3U8解析器 ====================
    class M3U8Parser {
        constructor() { this.network = new NetworkManager(); }
        async parse(url, context) {
            try {
                const response = await this.network.request({ url, responseType: 'text' }, context);
                const parser = new m3u8Parser.Parser();
                parser.push(response.responseText); parser.end();
                const manifest = parser.manifest;
                const baseUrl = Utils.getBaseUrl(url);
                if (manifest.playlists && manifest.playlists.length > 0) {
                    const variants = [...manifest.playlists].sort((a, b) => (b.attributes?.BANDWIDTH || 0) - (a.attributes?.BANDWIDTH || 0));
                    const audioGroups = manifest.mediaGroups?.AUDIO || {};
                    const audioChoices = [];
                    for (const [groupId, tracks] of Object.entries(audioGroups)) {
                        for (const [trackName, track] of Object.entries(tracks || {})) {
                            if (track?.uri) audioChoices.push({ groupId, name: trackName, uri: Utils.resolveUrl(track.uri, baseUrl), language: track.language || '', default: !!track.default });
                        }
                    }
                    let chosen = variants[0];
                    const preferredHeight = Number(context && context.preferredHeight) || 0;
                    if (preferredHeight > 0) {
                        const hit = variants.find(v => Number(v.attributes?.RESOLUTION?.height) === preferredHeight);
                        if (hit) chosen = hit;
                        context.qualityChosen = true;
                    }
                    if (variants.length > 1 && !context.qualityChosen) {
                        const labels = variants.map((v, i) => {
                            const h = v.attributes?.RESOLUTION?.height;
                            const bw = v.attributes?.BANDWIDTH ? `${Math.round(v.attributes.BANDWIDTH / 1000)} kbps` : '码率未知';
                            return `${i + 1}. ${h ? `${h}p` : '清晰度未知'} · ${bw}`;
                        });
                        const answer = window.prompt(`检测到多个清晰度，请输入序号（默认 1，最高码率）：\n${labels.join('\n')}`, '1');
                        const selected = Number.parseInt(answer || '1', 10);
                        if (answer !== null && Number.isInteger(selected) && selected >= 1 && selected <= variants.length) chosen = variants[selected - 1];
                        context.qualityChosen = true;
                    }
                    const videoUrl = Utils.resolveUrl(chosen.uri, baseUrl);
                    const videoResult = await this.parse(videoUrl, context);
                    if (!videoResult.success) return videoResult;
                    let audioUrl = null;
                    const audioGroupId = chosen.attributes?.AUDIO;
                    const choices = audioChoices.filter(a => !audioGroupId || a.groupId === audioGroupId);
                    if (choices.length) {
                        const defaultTrack = choices.find(a => a.default) || choices[0];
                        let selectedTrack = defaultTrack;
                        if (choices.length > 1 && !context.audioChosen) {
                            const promptText = choices.map((a, i) => `${i + 1}. ${a.name}${a.language ? ` (${a.language})` : ''}${a.default ? ' [默认]' : ''}`).join('\n');
                            const answer = window.prompt(`检测到多个音轨，选择要单独下载的音轨（默认 1）：\n${promptText}`, '1');
                            const n = Number.parseInt(answer || '1', 10);
                            if (answer !== null && Number.isInteger(n) && n >= 1 && n <= choices.length) selectedTrack = choices[n - 1];
                            context.audioChosen = true;
                        }
                        audioUrl = selectedTrack.uri;
                    }
                    let chosenWidth = 0, chosenHeightRaw = 0;
                    const resAttr = chosen.attributes?.RESOLUTION;
                    if (resAttr && typeof resAttr === 'object') {
                        chosenWidth = Number(resAttr.width) || 0;
                        chosenHeightRaw = Number(resAttr.height) || 0;
                    } else if (typeof resAttr === 'string') {
                        const m = resAttr.match(/(\d+)\s*[x×]\s*(\d+)/i);
                        if (m) { chosenWidth = Number(m[1]) || 0; chosenHeightRaw = Number(m[2]) || 0; }
                    }
                    const selectedResolution = Utils.resolutionLabelFromDimensions(chosenWidth, chosenHeightRaw) || (chosenHeightRaw > 0 ? Utils.formatResolutionHeight(chosenHeightRaw) : '');
                    return { success: true, videoManifest: videoResult.manifest, baseUrl: videoResult.baseUrl, selectedVideoUrl: videoUrl, audioUrl, audioChoices, selectedResolution };
                }
                return { success: true, manifest, baseUrl };
            } catch (error) {
                return { success: false, error: error.message };
            }
        }
        prepareSegments(manifest, baseUrl) {
            if (!manifest?.segments) return [];
            let currentKey = null, currentDiscontinuity = 0;
            return manifest.segments.map((segment, index) => {
                if (segment.key) currentKey = segment.key;
                if (segment.discontinuity) currentDiscontinuity++;
                return {
                    index, url: Utils.resolveUrl(segment.uri, baseUrl),
                    duration: segment.duration || 0,
                    key: currentKey ? {
                        method: currentKey.method || 'AES-128',
                        uri: currentKey.uri ? Utils.resolveUrl(currentKey.uri, baseUrl) : null,
                        iv: (() => {
                            const raw = currentKey.iv;
                            if (!raw) return null;
                            if (raw instanceof Uint8Array && raw.byteLength === 16) return raw.slice();
                            // m3u8-parser 常将 IV 表示为 4 个 32-bit word；按协议大端序转成 16 字节。
                            if (raw.length === 4 && raw.BYTES_PER_ELEMENT === 4) {
                                const bytes = new Uint8Array(16), view = new DataView(bytes.buffer);
                                for (let i = 0; i < 4; i++) view.setUint32(i * 4, Number(raw[i]) >>> 0, false);
                                return bytes;
                            }
                            const bytes = new Uint8Array(raw.buffer || raw, raw.byteOffset || 0, raw.byteLength || raw.length);
                            return bytes.slice(0, 16);
                        })()
                    } : null,
                    map: segment.map ? { uri: Utils.resolveUrl(segment.map.uri, baseUrl), byterange: segment.map.byterange || null } : null,
                    discontinuity: currentDiscontinuity, downloaded: false, data: null
                };
            });
        }
    }

    // ==================== 下载管理器 (优化版) ====================
    class DownloadManager {
        constructor() {
            this.network = new NetworkManager();
            this.parser = new M3U8Parser();
            this.downloads = new Map();
            this.ui = null;
            this.restoring = false;
            this._retentionTimer = null;
        }
        setUI(ui) { this.ui = ui; }

        async addDownload(url, customTitle, options) {
            const id = Utils.generateId();
            const meta = options && typeof options === 'object' ? options : {};
            const authorName = String(meta.authorName || Utils.extractAuthorName() || '').trim();
            const preferredHeight = Number(meta.qualityHeight) || 0;
            const initialResolution = Utils.normalizeResolutionLabel(meta.resolution || (this.ui && this.ui.getKnownResolution(url)) || (this.ui && this.ui.getLiveVideoResolutionForUrl ? this.ui.getLiveVideoResolutionForUrl(url) : '') || Utils.guessResolutionFromText((customTitle || '') + ' ' + url));
            const initialDuration = Number(meta.duration) > 0 ? Number(meta.duration) : 0;
            const context = { isPaused: false, isCancelled: false, pauseResolve: null, qualityChosen: preferredHeight > 0, preferredHeight, audioChosen: false };
            const download = {
                id, url, title: customTitle || Utils.extractTitle(),
                authorName,
                resolution: initialResolution,
                duration: initialDuration,
                status: 'preparing', progress: 0, speed: 0, size: 0,
                estimatedTotalSize: 0, // 新增：预估总大小
                remainingTime: 0,       // 新增：剩余时间(秒)
                downloadedCount: 0, totalSegments: 0, startTime: Date.now(),
                segmentSizes: [],       // 新增：记录每个分片的大小
                error: null, context: context, audioUrl: null, createdAt: Date.now()
            };
            this.downloads.set(id, download);
            // 先同步渲染任务卡片并启动解析；IndexedDB 写入放到后台，避免点击后等待数据库。
            this.ui.updateDownloads();
            this.persistTask(download);
            this.startDownloadTask(id, download, context);
            return id;
        }

        serializableTask(download) {
            const task = { id: download.id, url: download.url, title: download.title, authorName: download.authorName || '', resolution: download.resolution || '', duration: Number(download.duration) || 0, status: download.status, progress: download.progress || 0,
                size: download.size || 0, downloadedCount: download.downloadedCount || 0, totalSegments: download.totalSegments || 0,
                error: download.error || null, createdAt: download.createdAt || Date.now(), audioUrl: download.audioUrl || null,
                selectedVideoUrl: download.selectedVideoUrl || null, containerExt: download.containerExt || null, outputMime: download.outputMime || null, updatedAt: Date.now() };
            // 保存窗口返回的 FileSystemFileHandle 可结构化克隆到 IndexedDB，刷新后可继续播放/打开目录。
            if (download.saveHandle) task.saveHandle = download.saveHandle;
            if (download.savedVia) task.savedVia = download.savedVia;
            if (download.savedName) task.savedName = download.savedName;
            if (download.savedFileName) task.savedFileName = download.savedFileName;
            if (download.outputSize) task.outputSize = download.outputSize;
            return task;
        }
        async persistTask(download) {
            try { await TaskStore.put('tasks', this.serializableTask(download)); }
            catch (e) {
                if (download.saveHandle) {
                    try {
                        const fallback = this.serializableTask(download);
                        delete fallback.saveHandle;
                        await TaskStore.put('tasks', fallback);
                        return;
                    } catch (_) {}
                }
                console.warn('[M3U8] 任务元数据保存失败', e);
            }
        }
        async persistSegment(download, segment) {
            try {
                await TaskStore.put('segments', { key: `${download.id}:${segment.index}`, taskId: download.id, index: segment.index,
                    url: segment.url, duration: segment.duration, keyInfo: segment.key ? { method: segment.key.method, uri: segment.key.uri, iv: segment.key.iv ? Array.from(segment.key.iv) : null } : null,
                    map: segment.map || null, discontinuity: segment.discontinuity, data: segment.data ? segment.data.slice().buffer : null, downloaded: !!segment.downloaded });
            } catch (e) { console.warn('[M3U8] 分片缓存失败，将在本次会话继续下载', e); }
        }
        async restoreTasks() {
            if (this.restoring) return;
            this.restoring = true;
            try {
                // 跨页面保留下载历史；未完成任务恢复为暂停态，避免旧页面卸载导致任务永久丢失。
                const tasks = await TaskStore.getAll('tasks');
                for (const saved of tasks) {
                    const terminal = ['cancelled', 'completed', 'error'].includes(saved.status);
                    const context = { isPaused: !terminal, isCancelled: saved.status === 'cancelled', pauseResolve: null, qualityChosen: true, audioChosen: true };
                    const d = { ...saved, status: terminal ? saved.status : 'paused', context, startTime: Date.now(), speed: 0, remainingTime: 0, estimatedTotalSize: 0, segmentSizes: [], videoSegments: null };
                    this.downloads.set(d.id, d);
                }
                if (this.ui) this.ui.updateDownloads();
            } catch (e) { console.warn('[M3U8] 恢复任务失败', e); }
            finally { this.restoring = false; }
            this.scheduleRetentionPrune();
        }
        async resumeRestoredDownload(id) {
            const d = this.downloads.get(id);
            if (!d || d.context?.isCancelled) return;
            if (!d.videoSegments) {
                // 元数据中的计数只是展示快照，恢复时以 IndexedDB 中实际分片为准。
                d.size = 0; d.downloadedCount = 0; d.segmentSizes = []; d.progress = 0;
                d.context.isPaused = false;
                d.status = 'preparing';
                this.ui.updateDownloads();
                this.startDownloadTask(id, d, d.context);
            } else this.resumeDownload(id);
        }

        getSaveFilePicker() {
            try {
                if (typeof window.showSaveFilePicker === 'function') return window.showSaveFilePicker.bind(window);
                if (typeof unsafeWindow !== 'undefined' && unsafeWindow && typeof unsafeWindow.showSaveFilePicker === 'function') {
                    return unsafeWindow.showSaveFilePicker.bind(unsafeWindow);
                }
            } catch (_) {}
            return null;
        }

        async requestSaveHandle(download, ext) {
            const picker = this.getSaveFilePicker();
            if (!picker) return { ok: false, reason: 'unsupported' };
            const safeTitle = String(download.title || 'video').replace(/[\\/:*?"<>|]/g, '_').replace(/[ .]+$/g, '') || 'video';
            const suggestedName = `${safeTitle}.${ext}`;
            try {
                const handle = await picker({ suggestedName });
                if (!handle || typeof handle.createWritable !== 'function') return { ok: false, reason: 'unsupported' };
                download.saveHandle = handle;
                download.savedFileName = handle.name || suggestedName;
                return { ok: true };
            } catch (err) {
                if (err && err.name === 'AbortError') return { ok: false, reason: 'cancelled' };
                console.warn('[M3U8] 无法打开保存位置选择器，将回退为浏览器下载', err);
                return { ok: false, reason: 'fallback' };
            }
        }

        async startDownloadTask(id, download, context) {
            try {
                const parseResult = await this.parser.parse(download.selectedVideoUrl || download.url, context);
                if (context.isCancelled) throw new Error('下载已取消');

                if (!parseResult.success) {
                    download.status = 'error'; download.error = parseResult.error;
                    await this.persistTask(download);
                    this.ui.updateDownloads(); return;
                }
                if (parseResult.selectedResolution) download.resolution = parseResult.selectedResolution;

                const videoSegments = this.parser.prepareSegments(parseResult.videoManifest || parseResult.manifest, parseResult.baseUrl);
                if (videoSegments.length === 0) {
                    download.status = 'error'; download.error = '未检测到有效视频分片';
                    await this.persistTask(download);
                    this.ui.updateDownloads(); return;
                }
                const segmentDuration = videoSegments.reduce((sum, seg) => sum + (Number(seg.duration) || 0), 0);
                if (segmentDuration > 0) download.duration = segmentDuration;

                // 在用户点击下载后的激活期内先弹出系统保存窗口，拿到文件句柄后下载完成直接写盘；
                // 这样几百 MB 大文件不再依赖 Blob URL + 自动点击，也不会出现无保存窗口/无文件的问题。
                if (!download.saveHandle) {
                    const hasFmp4Map = videoSegments.some(seg => seg.map && seg.map.uri);
                    const picked = await this.requestSaveHandle(download, hasFmp4Map ? 'mp4' : 'ts');
                    if (picked.reason === 'cancelled') {
                        download.status = 'cancelled';
                        download.error = '已取消选择保存位置';
                        await this.persistTask(download);
                        this.ui.updateDownloads();
                        this.ui.showToast('已取消下载');
                        return;
                    }
                    if (context.isCancelled) throw new Error('下载已取消');
                }

                download.status = 'downloading';
                download.videoSegments = videoSegments;
                download.totalSegments = videoSegments.length;
                download.selectedVideoUrl = parseResult.selectedVideoUrl || download.selectedVideoUrl || download.url;
                download.audioUrl = parseResult.audioUrl || download.audioUrl || null;
                if (!download.resolution) {
                    const looked = (this.ui && (this.ui.getKnownResolution(download.selectedVideoUrl || '') || this.ui.getKnownResolution(download.url) || (this.ui.getLiveVideoResolutionForUrl ? this.ui.getLiveVideoResolutionForUrl(download.selectedVideoUrl || download.url) : ''))) || '';
                    download.resolution = Utils.normalizeResolutionLabel(looked || Utils.guessResolutionFromText((download.title || '') + ' ' + (download.selectedVideoUrl || download.url || '')) || '');
                }
                // 从 IndexedDB 恢复已完成分片，实现刷新页面后的断点续传。
                const savedSegments = await TaskStore.getAll('segments').catch(() => []);
                const savedMap = new Map(savedSegments.filter(x => x.taskId === id && x.data).map(x => [x.index, x]));
                for (const seg of videoSegments) {
                    const saved = savedMap.get(seg.index);
                    if (saved && saved.url === seg.url) { seg.data = new Uint8Array(saved.data); seg.downloaded = true; download.size += seg.data.length; download.downloadedCount++; download.segmentSizes.push(seg.data.length); }
                }
                this.calculateProgressAndETA(download);
                await this.persistTask(download);
                this.ui.updateDownloads();

                await this.downloadAndDecryptSegments(id, download, context);
                if (context.isCancelled) throw new Error('下载已取消');

                if (download.audioUrl && !context.isCancelled) {
                    download.status = 'downloading'; download.audioStatus = 'downloading'; this.ui.updateDownloads();
                    try { await this.downloadAudioTrack(download, context); } catch (audioError) { download.audioError = audioError.message; console.warn('[M3U8] 独立音轨下载失败', audioError); }
                }
                if (context.isCancelled) throw new Error('下载已取消');
                download.status = 'merging'; this.ui.updateDownloads();
                await this.mergeSegments(download);

                download.status = 'completed';
                download.progress = 100;
                await this.persistTask(download); // 确保完成时进度为100%
                download.remainingTime = 0;
                // 下载完成后清理视频分片，释放 IndexedDB 空间。
                try { await TaskStore.cleanupVideoSegments(id); }
                catch (cleanupError) { console.warn('[M3U8] 清理已完成分片失败（不影响下载文件）', cleanupError); }
                this.ui.updateDownloads();
                this.scheduleRetentionPrune();
                this.ui.showToast(download.savedVia === 'fs'
                    ? `已保存到本地：${download.savedName || download.title}`
                    : `【${download.title}】下载完成！`, 3200);
            } catch (error) {
                if (context.isCancelled) {
                    download.status = 'cancelled';
                    download.error = '下载已取消';
                } else {
                    download.status = 'error';
                    download.error = error.message;
                }
                await this.persistTask(download);
                this.ui.updateDownloads();
                this.scheduleRetentionPrune();
            } finally {
                if (download.videoSegments) {
                    download.videoSegments.forEach(seg => seg.data = null);
                }
            }
        }

        pauseDownload(id) {
            const download = this.downloads.get(id);
            if (download && download.context && !download.context.isCancelled) {
                download.context.isPaused = true;
                download.status = 'paused';
                this.persistTask(download);
                this.ui.updateDownloads();
            }
        }

        resumeDownload(id) {
            const download = this.downloads.get(id);
            if (download && download.context && download.context.isPaused) {
                download.context.isPaused = false;
                download.status = 'downloading';
                download.startTime = Date.now(); // 重置开始时间以修正速度计算
                download.lastUpdateTime = null;
                download.lastSize = null;
                if (download.context.pauseResolve) {
                    download.context.pauseResolve();
                    download.context.pauseResolve = null;
                }
                this.persistTask(download);
                this.ui.updateDownloads();
                this.network.processQueue();
            }
        }

        cancelDownload(id) {
            const download = this.downloads.get(id);
            if (download && download.context) {
                download.context.isCancelled = true;
                this.network.cancelContext(download.context);
                this.parser.network.cancelContext(download.context);
                if (download.context.pauseResolve) {
                    download.context.pauseResolve();
                    download.context.pauseResolve = null;
                }
                download.status = 'cancelled';
                this.persistTask(download);
                this.ui.updateDownloads();
                this.scheduleRetentionPrune();
            }
        }

        deleteDownload(id, silent = false) {
            const download = this.downloads.get(id);
            if (download) {
                if (download.context) {
                    download.context.isCancelled = true;
                    this.network.cancelContext(download.context);
                    this.parser.network.cancelContext(download.context);
                    if (download.context.pauseResolve) {
                        download.context.pauseResolve();
                    }
                }
                if (download.videoSegments) {
                    download.videoSegments.forEach(seg => seg.data = null);
                }
                this.downloads.delete(id);
                TaskStore.removeTask(id).catch(e => console.warn('[M3U8] 清理任务缓存失败', e));
                if (!silent) this.ui.updateDownloads();
            }
        }

        async downloadAndDecryptSegments(id, download, context) {
            const segments = download.videoSegments;
            const totalSegments = segments.length;
            let nextIndex = 0;
            let error = null;

            // 从当前字节数开始计速，避免断点续传时把已缓存文件误算成瞬时下载速度。
            download.transferStartTime = Date.now();
            download.transferStartSize = download.size || 0;
            download.lastUpdateTime = download.transferStartTime;
            download.lastSize = download.size || 0;
            download.lastDataAt = download.transferStartTime;
            download.speed = 0;

            // 节流而非防抖：持续高速下载时也会定期刷新进度，不会一直等到空闲才更新。
            let lastUiUpdate = 0;
            let uiTimer = null;
            const updateUI = (force = false) => {
                const now = Date.now();
                const wait = 160 - (now - lastUiUpdate);
                if (force || wait <= 0) {
                    if (uiTimer) { clearTimeout(uiTimer); uiTimer = null; }
                    lastUiUpdate = now;
                    this.ui.updateDownloads();
                } else if (!uiTimer) {
                    uiTimer = setTimeout(() => {
                        uiTimer = null;
                        lastUiUpdate = Date.now();
                        this.ui.updateDownloads();
                    }, wait);
                }
            };
            // 即使某个分片长时间未返回，也每秒校准一次 ETA 和界面状态。
            const progressTicker = setInterval(() => {
                this.calculateProgressAndETA(download);
                updateUI();
            }, 1000);

            const worker = async () => {
                while (!context.isCancelled && !error && nextIndex < totalSegments) {
                    if (context.isPaused) {
                        await new Promise(resolve => {
                            context.pauseResolve = resolve;
                        });
                        if (context.isCancelled) break;
                    }

                    const currentIndex = nextIndex++;
                    if (currentIndex >= totalSegments) break;
                    const segment = segments[currentIndex];
                    if (segment.downloaded && segment.data) continue;

                    let lastSegmentError = null;
                    // 个别尾部分片常遇到临时网络/解密异常；单片额外重试，避免进度卡在97%-99%就整项失败。
                    for (let attempt = 1; attempt <= 3; attempt++) {
                        if (context.isCancelled) break;
                        try {
                            this.network.refreshConfig();
                            const response = await this.network.request({
                                url: segment.url,
                                responseType: 'arraybuffer'
                            }, context);

                            let segmentData = new Uint8Array(response.response);
                            if (segment.key?.method && !['AES-128', 'NONE'].includes(segment.key.method)) {
                                throw new Error(`暂不支持 ${segment.key.method} 加密；无法安全解密该视频`);
                            }
                            if (segment.key?.uri) {
                                const key = await this.network.getDecryptKey(segment.key.uri, context);
                                const iv = Utils.padIV(segment.key.iv, segment.index);
                                segmentData = new Uint8Array(await Utils.aesDecrypt(segmentData, key, iv));
                            }
                            if (!segmentData.length) throw new Error(`分片 ${segment.index + 1} 内容为空`);

                            segment.data = segmentData;
                            segment.downloaded = true;
                            const segSize = segmentData.length;
                            download.segmentSizes.push(segSize);
                            download.size += segSize;
                            download.downloadedCount++;
                            this.calculateProgressAndETA(download);
                            updateUI(); // 先更新界面，避免 IndexedDB 写入延迟造成进度条落后。
                            await this.persistSegment(download, segment);
                            // 元数据每 5 个分片保存一次，减少 IndexedDB 事务与主线程开销。
                            if (download.downloadedCount % 5 === 0) this.persistTask(download);
                            lastSegmentError = null;
                            break;
                        } catch (e) {
                            lastSegmentError = e;
                            // 不支持的加密方式属于确定性错误，重试无意义。
                            if (context.isCancelled || /暂不支持 .* 加密/.test(e.message || '') || attempt === 3) break;
                            await new Promise(resolve => setTimeout(resolve, attempt * 700));
                        }
                    }
                    if (lastSegmentError && !context.isCancelled) error = new Error(`分片 ${segment.index + 1}/${totalSegments} 连续失败：${lastSegmentError.message || lastSegmentError}`);
                }
            };

            const config = Utils.getConfig();
            const configuredWorkers = Number(config.maxConcurrent) || 4;
            const initialWorkers = Math.max(1, Math.min(configuredWorkers, totalSegments, 8));
            const workers = [];

            for (let i = 0; i < initialWorkers; i++) {
                workers.push(worker());
            }

            await Promise.all(workers);
            clearInterval(progressTicker);
            if (uiTimer) { clearTimeout(uiTimer); uiTimer = null; }
            this.calculateProgressAndETA(download);
            updateUI(true);
            await this.persistTask(download);
            if (error) throw error;
            if (context.isCancelled) throw new Error('已取消');
        }

        async downloadAudioTrack(download, context) {
            const result = await this.parser.parse(download.audioUrl, context);
            if (!result.success) throw new Error(result.error || '无法解析音轨播放列表');
            const segments = this.parser.prepareSegments(result.manifest, result.baseUrl);
            if (!segments.length) throw new Error('音轨中没有可下载的分片');
            const chunks = [];
            for (const seg of segments) {
                if (context.isCancelled) throw new Error('下载已取消');
                while (context.isPaused && !context.isCancelled) await new Promise(resolve => { context.pauseResolve = resolve; });
                const response = await this.network.request({ url: seg.url, responseType: 'arraybuffer' }, context);
                let data = new Uint8Array(response.response);
                if (seg.key?.uri) {
                    const key = await this.network.getDecryptKey(seg.key.uri, context);
                    data = new Uint8Array(await Utils.aesDecrypt(data, key, Utils.padIV(seg.key.iv, seg.index)));
                }
                chunks.push(data);
            }
            const blob = new Blob(chunks, { type: 'video/MP2T' });
            try {
                await TaskStore.put('segments', { key: `${download.id}:audio`, taskId: download.id, index: -2,
                    url: '__audio_output__', output: true, containerExt: 'ts', mime: 'video/mp2t',
                    data: await blob.arrayBuffer(), downloaded: true });
            } catch (e) { console.warn('[M3U8] 独立音轨缓存失败：', e); }
            this.triggerBrowserDownload(blob, `${download.title}.audio.ts`);
            download.audioStatus = 'completed';
        }

        // 新增：核心算法函数
        calculateProgressAndETA(download) {
            const now = Date.now();
            const transferStart = download.transferStartTime || download.startTime || now;
            const elapsed = Math.max(0.001, (now - transferStart) / 1000);
            if (download.lastUpdateTime == null) download.lastUpdateTime = now;
            if (download.lastSize == null) download.lastSize = download.size || 0;

            // 速度按新增字节采样，忽略没有新数据的采样点，降低 ETA 大幅跳动。
            const sampleSeconds = (now - download.lastUpdateTime) / 1000;
            if (sampleSeconds >= 0.6) {
                const deltaBytes = Math.max(0, (download.size || 0) - (download.lastSize || 0));
                if (deltaBytes > 0) {
                    const sampleSpeed = deltaBytes / sampleSeconds;
                    download.speed = download.speed > 0 ? download.speed * 0.65 + sampleSpeed * 0.35 : sampleSpeed;
                    download.lastDataAt = now;
                }
                download.lastUpdateTime = now;
                download.lastSize = download.size || 0;
            }
            // 连续数秒没有新数据时不继续显示虚假的剩余时间。
            if (now - (download.lastDataAt || transferStart) > 3500) download.speed = 0;
            if (!(download.speed > 0) && (download.size || 0) > (download.transferStartSize || 0)) {
                download.speed = ((download.size || 0) - (download.transferStartSize || 0)) / elapsed;
            }

            const completed = Math.max(0, Number(download.downloadedCount) || 0);
            const total = Math.max(0, Number(download.totalSegments) || 0);
            const knownSegmentSizes = Array.isArray(download.segmentSizes) ? download.segmentSizes.filter(n => Number.isFinite(n) && n > 0) : [];
            const averageSegmentBytes = knownSegmentSizes.length
                ? knownSegmentSizes.reduce((sum, n) => sum + n, 0) / knownSegmentSizes.length
                : (completed > 0 ? (download.size || 0) / completed : 0);
            download.estimatedTotalSize = total > 0 && averageSegmentBytes > 0 ? averageSegmentBytes * total : 0;
            // 进度以成功下载的唯一分片数为准；合并阶段才切换到 100%。
            download.progress = total > 0 ? Math.min(99.9, Math.max(0, completed / total * 100)) : 0;
            const remainingSegments = Math.max(0, total - completed);
            const remainingBytes = averageSegmentBytes * remainingSegments;
            download.remainingTime = download.speed > 1 && remainingBytes > 0
                ? Math.max(0, Math.ceil(remainingBytes / download.speed))
                : 0;
        }

        async mergeSegments(download) {
            const { videoSegments, title } = download;
            const sorted = [...videoSegments].sort((a, b) => a.index - b.index);
            const chunks = [];
            let lastMapUrl = null;
            let hasFmp4Map = false;

            // fMP4/HLS 片段必须先写入 EXT-X-MAP 初始化段，否则常见播放器会报无法播放。
            for (const seg of sorted) {
                if (seg.map?.uri && seg.map.uri !== lastMapUrl) {
                    const mapResponse = await this.network.request({ url: seg.map.uri, responseType: 'arraybuffer' }, download.context);
                    chunks.push(new Uint8Array(mapResponse.response));
                    lastMapUrl = seg.map.uri;
                    hasFmp4Map = true;
                }
                if (seg.data) chunks.push(seg.data);
                else throw new Error(`分片 ${seg.index + 1} 数据缺失，无法合并；请重试下载`);
            }

            const mime = hasFmp4Map ? 'video/mp4' : 'video/mp2t';
            const ext = hasFmp4Map ? 'mp4' : 'ts';
            download.containerExt = ext;
            download.outputMime = mime;
            download.outputSize = chunks.reduce((sum, chunk) => sum + (chunk.byteLength || chunk.length || 0), 0);

            const fileName = `${title}.${ext}`;
            // 首选：下载开始时已通过系统保存窗口选定文件，这里直接分块写入该文件。
            if (download.saveHandle) {
                let writable = null;
                try {
                    writable = await download.saveHandle.createWritable();
                    for (const chunk of chunks) await writable.write(chunk);
                    await writable.close();
                    writable = null;
                    download.savedVia = 'fs';
                    download.savedName = download.savedFileName || download.saveHandle.name || fileName;
                    return;
                } catch (writeErr) {
                    console.warn('[M3U8] 写入已选文件失败，将改用浏览器下载', writeErr);
                    try { if (writable) await writable.abort(); } catch (_) {}
                    download.saveHandle = null;
                    this.ui?.showToast?.('写入所选文件失败，改用浏览器下载', 3200);
                }
            }

            // 回退：无文件系统保存能力或写盘失败时，用 Blob 下载并保留 download 文件名。
            const blob = new Blob(chunks, { type: mime });
            download.savedVia = 'browser';
            this.triggerBrowserDownload(blob, fileName, mime);
        }

        triggerBrowserDownload(blob, fileName, mime) {
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = fileName;
            // 同时写入 download 属性，兼容部分脚本管理器沙箱环境。
            a.setAttribute('download', fileName);
            if (mime) a.type = mime;
            a.style.display = 'none';
            document.body.appendChild(a);
            try { a.click(); } catch (err) { console.warn('[M3U8] 触发浏览器下载失败', err); }
            setTimeout(() => { try { if (a.parentNode) a.parentNode.removeChild(a); } catch (_) {} }, 1500);
            // 大文件从 Blob 写出/等待保存窗口可能超过 1 分钟，URL 保持 10 分钟再释放。
            setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 10 * 60 * 1000);
        }

        pauseForPageNavigation() {
            for (const d of this.downloads.values()) {
                if (!['preparing', 'downloading', 'merging'].includes(d.status) || !d.context) continue;
                d.context.isPaused = true;
                d.status = 'paused';
                // 页面切换时尽快保存任务快照；已完成分片已逐片持久化，可在新页面续传。
                this.persistTask(d);
            }
        }

        localAuthorLabel(download) { return Utils.localAuthorLabel(download); }

        pruneLocalRecords(rawRetention) {
            const retention = Utils.normalizeRetention(rawRetention);
            if (!retention || retention.mode === 'off') return 0;
            const all = Array.from(this.downloads.values());
            const isFinished = d => ['completed', 'error', 'cancelled'].includes(d.status);
            const sortedFinished = list => list.filter(isFinished).sort((a, b) =>
                (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) || String(b.id).localeCompare(String(a.id)));
            const removeIds = [];
            if (retention.mode === 'per_user') {
                const groups = new Map();
                all.forEach(d => {
                    const key = this.localAuthorLabel(d);
                    if (!groups.has(key)) groups.set(key, []);
                    groups.get(key).push(d);
                });
                groups.forEach(list => {
                    const activeCount = list.filter(d => !isFinished(d)).length;
                    const allowed = Math.max(0, retention.limit - activeCount);
                    sortedFinished(list).slice(allowed).forEach(d => removeIds.push(d.id));
                });
            } else {
                const activeCount = all.filter(d => !isFinished(d)).length;
                const allowed = Math.max(0, retention.limit - activeCount);
                sortedFinished(all).slice(allowed).forEach(d => removeIds.push(d.id));
            }
            if (!removeIds.length) return 0;
            removeIds.forEach(id => this.deleteDownload(id, true));
            return removeIds.length;
        }

        scheduleRetentionPrune() {
            if (this._retentionTimer) return;
            this._retentionTimer = setTimeout(() => {
                this._retentionTimer = null;
                try {
                    const removed = this.pruneLocalRecords(Utils.getConfig().localRecordRetention);
                    if (removed > 0) {
                        this.ui?.updateDownloads();
                        this.ui?.showToast('已按设置自动清理 ' + removed + ' 条本地下载记录', 2800);
                    }
                } catch (err) {
                    console.warn('[M3U8] 自动清理本地下载记录失败', err);
                }
            }, 120);
        }

        getDownloads() { return Array.from(this.downloads.values()); }
    }

    // ==================== UI层 (优化显示) ====================
    class UIManager {
        constructor() {
            this.downloadManager = null;
            this.container = null;
            this.panel = null;
            this.floatingButton = null;
            this.subFloatingButton = null;
            this.badge = null;
            this.settingsPanel = null;
            this.pushModal = null;
            this.pushState = null;
            this.matchModal = null;
            this._matchModalState = null;
            this._matchPending = new Set();
            this._scopeRefreshAt = 0;
            this.subModal = null;
            this.subState = null;
            this.subscriptions = [];
            this.subSettings = { configured: false, default_target: null };
            this.defaultModal = null;
            this.defaultNextAction = null;
            this.folderPicker = null;
            this.fpState = null;
            this.playerModal = null;
            this.playerMpegts = null;
            this.playerHls = null;
            this.playerObjectUrl = null;
            this.pinLastFolder = false;
            this.isVisible = false;
            this.detectedVideos = new Map();
            this.selectedTaskIds = new Set();
            this.selectedBackendTaskIds = new Set();
            this.backendFoldExpanded = new Set();
            this.localExpandedAuthors = new Set();
            this.backendRecordRetention = null;
            this.backendRetentionEditing = false;
            this.recordTab = 'local';
            this.recordTabTouched = false;
            this.recordFilter = 'all';
            this.backendConnected = false;
            this.resolutionMap = null;
            this.resolutionCache = new Map();
            this.durationCache = new Map();
            this.floatPlayList = null;
            this._playerPlaylist = null;
            this._playerCurrentUrl = '';
            this.pageQualityParent = new Map();
            this._resProbeTried = new Set();
            this.magnet = null;
            this.taskSearchQuery = '';
            this.init();
        }
        setDownloadManager(manager) { this.downloadManager = manager; this.updateSummary?.(); }

        init() {
            // 每个组件单独 try/catch：任何一个组件初始化出错时，其余组件（尤其是 bindEvents 里的按钮绑定）仍然正常可用。
            const safe = (name, fn) => {
                try { fn(); } catch (err) {
                    try { console.error('[ARK视频下载器] 初始化失败(' + name + ')：', err); } catch (_) {}
                }
            };
            safe('createContainer', () => this.createContainer());
            safe('createFloatingButton', () => this.createFloatingButton());
            safe('createSubFloatingButton', () => this.createSubFloatingButton());
            safe('createPanel', () => this.createPanel());
            safe('injectStyles', () => this.injectStyles());
            safe('createSettingsPanel', () => this.createSettingsPanel());
            safe('createPushModal', () => this.createPushModal());
            safe('createMatchModal', () => this.createMatchModal());
            safe('injectMatchStyles', () => this.injectMatchStyles());
            safe('createSubscriptionModal', () => this.createSubscriptionModal());
            safe('createFolderPickerModal', () => this.createFolderPickerModal());
            safe('createPlayerModal', () => this.createPlayerModal());
            safe('injectAccentTheme', () => this.injectAccentTheme());
            safe('injectArkTheme', () => this.injectArkTheme());
            safe('injectLightTheme', () => this.injectLightTheme());
            safe('initTheme', () => this.initTheme());
            this.recordTab = Utils.getConfig().defaultRecordTab === 'backend' ? 'backend' : 'local';
            safe('bindEvents', () => this.bindEvents());
            safe('bindOutsideClose', () => this.bindOutsideClose());
            safe('syncPinLastFolderAuthor', () => this.syncPinLastFolderAuthor());
            if (this.container) this.container.style.display = 'none';
            if (this.floatingButton) this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
        }

        bindOutsideClose() {
            if (this._outsideCloseBound) return;
            this._outsideCloseBound = true;
            const isUiTarget = (target) => {
                if (!(target instanceof Element)) return false;
                return !!target.closest('#m3u8-downloader-pro-container, #m3u8-magnet-layer, #m3u8-author-sub-embed, #m3u8-floating-ball, #m3u8-sub-floating-btn, #m3u8-badge-menu, #m3u8-player-overlay');
            };
            const onOutsidePointer = (e) => {
                if (e.button !== undefined && e.button !== 0) return;
                if (isUiTarget(e.target)) return;
                let closed = false;
                try {
                    if (this.folderPicker && this.folderPicker.style.display === 'flex') { this.closeFolderPicker(); closed = true; }
                    if (this.matchModal && this.matchModal.style.display === 'flex') { this.closeMatchModal(); closed = true; }
                    if (this.pushModal && this.pushModal.style.display === 'flex') { this.closePushModal(); closed = true; }
                    if (this.subModal && this.subModal.style.display === 'flex') { this.closeSubModal(); closed = true; }
                    if (this.badgeMenu && this.badgeMenu.style.display !== 'none') { this.closeBadgeMenu(); closed = true; }
                    if (this.settingsPanel && this.settingsPanel.style.display === 'flex') { this.closeSettings(); closed = true; }
                    if (this.isVisible) { this.hidePanel(); closed = true; }
                } catch (_) {}
                if (closed) this.syncFloatingButtonVisibility?.();
            };
            document.addEventListener('mousedown', onOutsidePointer, true);
            document.addEventListener('touchstart', (e) => {
                if (!e.touches || !e.touches.length) return;
                onOutsidePointer({ target: e.target, button: 0 });
            }, { capture: true, passive: true });
        }

        createContainer() {
            this.container = document.createElement('div');
            this.container.id = 'm3u8-downloader-pro-container';
            this.container.style.cssText = `all: initial; position: fixed; z-index: 2147483647; top: 16px; right: 16px; left: auto; bottom: auto; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;`;
            document.body.appendChild(this.container);
        }

        createFloatingButton() {
            this.floatingButton = document.createElement('div');
            this.floatingButton.id = 'm3u8-floating-ball';
            this.floatingButton.className = 'm3u8-liquid-float';
            this.floatingButton.title = 'ARK视频下载器';
            this.floatingButton.setAttribute('role', 'button');
            this.floatingButton.setAttribute('aria-label', '打开 ARK视频下载器');
            const baseShadow = '0 16px 38px rgba(var(--ark-accent-rgb),.42),0 3px 10px rgba(2,6,23,.35),inset 0 1px 0 rgba(255,255,255,.55),inset 0 -10px 22px rgba(74,10,20,.28)';
            const hoverShadow = '0 20px 46px rgba(var(--ark-accent-light-rgb),.52),0 4px 12px rgba(2,6,23,.4),inset 0 1px 0 rgba(255,255,255,.65),inset 0 -10px 22px rgba(74,10,20,.24)';
            this.floatingButton.style.cssText = `
                all: initial; position: fixed; z-index: 2147483647;
                top: 18px; right: 18px; left: auto; bottom: auto;
                width: auto; height: 46px; padding: 0 16px 0 6px; box-sizing: border-box;
                cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px;
                border-radius: 15px;
                background: linear-gradient(145deg, var(--ark-accent-border) 0%, var(--ark-accent-light) 44%, var(--ark-accent-strong) 100%);
                border: 1px solid rgba(255,255,255,.42);
                box-shadow: ${baseShadow};
                transition: transform .18s cubic-bezier(.2,.8,.2,1), box-shadow .18s ease, filter .18s ease;
                user-select: none; touch-action: none; max-width: calc(100vw - 36px);
            `;
            this.floatingButton.innerHTML = `
                <span style="position:absolute;inset:0;border-radius:inherit;background:linear-gradient(155deg,rgba(255,255,255,.34) 0%,rgba(255,255,255,.06) 42%,rgba(255,255,255,0) 62%);pointer-events:none;"></span>
                <span style="position:absolute;inset:4px;border-radius:11px;border:1px solid rgba(255,255,255,.17);pointer-events:none;"></span>
                <svg width="34" height="34" viewBox="0 0 24 24" fill="none" style="position:relative;z-index:1;flex:none;width:34px;height:34px;padding:5px;border-radius:10px;background:rgba(255,255,255,.16);box-shadow:inset 0 1px 0 rgba(255,255,255,.34);box-sizing:border-box;filter:drop-shadow(0 2px 3px rgba(30,27,75,.32));">
                    <rect x="3.25" y="4.25" width="17.5" height="15.5" rx="4.2" fill="rgba(255,255,255,.13)" stroke="white" stroke-width="1.55"/>
                    <path d="M10 8.7 15.6 12 10 15.3z" fill="white" stroke="none"/>
                    <path d="M7.2 17.6h9.6" stroke="rgba(255,255,255,.7)" stroke-width="1.4" stroke-linecap="round"/>
                </svg>
                <span class="m3u8-fb-label" style="position:relative;z-index:1;flex:none;color:#fff;font-size:13px;font-weight:800;line-height:1;letter-spacing:.3px;white-space:nowrap;text-shadow:0 1px 2px rgba(2,6,23,.26);">视频下载</span>
            `;

            this.badge = document.createElement('div');
            this.badge.style.cssText = `
                position: absolute; top: -6px; right: -6px;
                min-width: 21px; height: 21px; padding: 0 5px;
                display: flex; align-items: center; justify-content: center;
                border: 2px solid #0b1020; border-radius: 999px;
                background: linear-gradient(135deg,var(--ark-accent-mid),var(--ark-accent-strong));
                color: #fff; font-size: 11px; font-weight: 750; line-height: 1;
                box-shadow: 0 4px 10px rgba(var(--ark-accent-rgb),.45);
                box-sizing: border-box; z-index: 3;
            `;
            this.badge.textContent = '0';
            this.badge.style.display = 'none';
            this.floatingButton.appendChild(this.badge);

            // 悬浮条下方：每个检测到的视频一个播放按钮，按钮上显示该视频的分辨率与时长（页面从上到下排序）。
            this.floatPlayList = document.createElement('div');
            this.floatPlayList.id = 'm3u8-float-play-list';
            this.floatPlayList.style.cssText = `
                position: absolute; top: calc(100% + 8px); right: 0; left: auto;
                display: none; flex-direction: column; align-items: flex-end; gap: 6px;
                pointer-events: auto; z-index: 2; max-height: calc(100vh - 160px);
                overflow-y: auto; overflow-x: visible; scrollbar-width: none;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
            `;
            if (this.floatPlayList.style.setProperty) {
                try { this.floatPlayList.style.setProperty('-ms-overflow-style', 'none'); } catch (_) {}
            }
            this.floatingButton.appendChild(this.floatPlayList);
            ['mousedown', 'pointerdown', 'click'].forEach(evt => {
                this.floatPlayList.addEventListener(evt, (e) => e.stopPropagation());
            });

            let dragged = false;
            this.floatingButton.addEventListener('mouseenter', () => {
                this.floatingButton.style.transform = 'translateY(-2px) scale(1.04)';
                this.floatingButton.style.boxShadow = this.floatingShadow('main', true);
                this.floatingButton.style.filter = 'saturate(1.08) brightness(1.04)';
            });
            this.floatingButton.addEventListener('mouseleave', () => {
                this.floatingButton.style.transform = 'none';
                this.floatingButton.style.boxShadow = this.floatingShadow('main', false);
                this.floatingButton.style.filter = 'none';
            });
            this.floatingButton.addEventListener('mousedown', () => { this.floatingButton.style.transform = 'scale(.96)'; });
            this.floatingButton.addEventListener('mouseup', () => { this.floatingButton.style.transform = 'translateY(-2px) scale(1.04)'; });
            this.floatingButton.addEventListener('click', () => { if (!dragged) this.showPanel(); dragged = false; });

            document.body.appendChild(this.floatingButton);
        }

        createSubFloatingButton() {
            this.subFloatingButton = document.createElement('div');
            this.subFloatingButton.id = 'm3u8-sub-floating-btn';
            this.subFloatingButton.className = 'm3u8-sub-float';
            this.subFloatingButton.title = '订阅下载';
            this.subFloatingButton.setAttribute('role', 'button');
            this.subFloatingButton.setAttribute('aria-label', '打开订阅下载');
            const baseShadow = '0 14px 32px rgba(217,119,6,.42),0 3px 10px rgba(2,6,23,.32),inset 0 1px 0 rgba(255,255,255,.35)';
            const hoverShadow = '0 18px 38px rgba(217,119,6,.52),0 4px 12px rgba(2,6,23,.38),inset 0 1px 0 rgba(255,255,255,.45)';
            this.subFloatingButton.style.cssText = `
                all: initial; position: fixed; z-index: 2147483647;
                top: 18px; right: 18px; left: auto; bottom: auto;
                height: 46px; padding: 0 15px;
                cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 7px;
                border-radius: 15px;
                background: linear-gradient(135deg, #f59e0b 0%, #d97706 100%);
                border: 1px solid rgba(251,191,36,.6);
                box-shadow: ${baseShadow};
                transition: transform .18s cubic-bezier(.2,.8,.2,1), box-shadow .18s ease, filter .18s ease;
                user-select: none; touch-action: none;
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
                color: #fff; font-size: 13px; font-weight: 800; letter-spacing: .2px; white-space: nowrap;
                box-sizing: border-box;
            `;
            this.subFloatingButton.innerHTML = `
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="position:relative;z-index:1;display:block;filter:drop-shadow(0 1px 2px rgba(120,53,15,.35));">
                    <path d="M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6"></path>
                    <path d="M10 20a2 2 0 0 0 4 0"></path>
                </svg>
                <span style="position:relative;z-index:1;">订阅下载</span>
            `;
            this.subFloatingButton.addEventListener('mouseenter', () => {
                this.subFloatingButton.style.transform = 'translateY(-2px) scale(1.04)';
                this.subFloatingButton.style.boxShadow = this.floatingShadow('sub', true);
                this.subFloatingButton.style.filter = 'saturate(1.08) brightness(1.04)';
            });
            this.subFloatingButton.addEventListener('mouseleave', () => {
                this.subFloatingButton.style.transform = 'none';
                this.subFloatingButton.style.boxShadow = this.floatingShadow('sub', false);
                this.subFloatingButton.style.filter = 'none';
            });
            this.subFloatingButton.addEventListener('mousedown', () => { this.subFloatingButton.style.transform = 'scale(.96)'; });
            this.subFloatingButton.addEventListener('mouseup', () => { this.subFloatingButton.style.transform = 'translateY(-2px) scale(1.04)'; });
            this.subFloatingButton.addEventListener('click', () => this.openSubscriptionFromFloating());

            document.body.appendChild(this.subFloatingButton);
        }

        createPanel() {
            this.panel = document.createElement('div');
            this.panel.className = 'm3u8-app-panel';
            this.panel.style.cssText = 'position:relative; width:min(500px, calc(100vw - 24px)); max-height:min(850px, calc(100vh - 24px)); display:flex; flex-direction:column; overflow:hidden;';
            this.panel.innerHTML = `
                <header class="m3u8-header">
                    <div class="m3u8-brand">
                        <div class="m3u8-brand-icon" aria-hidden="true">
                            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 2.6 4.8 13.3h5.8L9.8 21.4 18.9 10.4h-5.9z" fill="currentColor" stroke="none"></path><path d="M5.2 19.8h4.1" stroke="rgba(255,255,255,.72)" stroke-width="1.7"></path></svg>
                        </div>
                        <div class="m3u8-brand-copy">
                            <div class="m3u8-brand-title">ARK视频下载器 <span class="m3u8-brand-ver">v0.14</span></div>
                            <div class="m3u8-brand-subtitle">视频下载 · Emby 匹配 · Ark 匹配</div>
                        </div>
                    </div>
                    <div class="m3u8-header-actions">
                        <button id="m3u8-sub-open-btn" class="m3u8-sub-open-btn" type="button" title="添加订阅" aria-label="订阅下载"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9a6 6 0 1 1 12 0c0 5 2 6 2 6H4s2-1 2-6"></path><path d="M10 20a2 2 0 0 0 4 0"></path></svg>订阅下载</button>
                        <button id="m3u8-settings-btn" class="m3u8-icon-btn" title="下载设置" aria-label="下载设置"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.8 1l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.8-1l-1.7.7-1.4-2.4 1.4-1.1a7 7 0 0 1 0-2l-1.4-1.1 1.4-2.4 1.7.7a8 8 0 0 1 1.8-1l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.8 1l1.7-.7 1.4 2.4-1.4 1.1a7 7 0 0 1 0 2z" transform="translate(-1 -1) scale(1.08)"></path></svg></button>
                        <button id="m3u8-collapse-btn" class="m3u8-icon-btn" title="最小化到悬浮球" aria-label="最小化"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14"></path></svg></button>
                        <button id="m3u8-close-btn" class="m3u8-icon-btn" title="隐藏面板" aria-label="隐藏"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"></path></svg></button>
                    </div>
                </header>
                <div class="m3u8-summary" aria-label="下载概览">
                    <div class="m3u8-stat m3u8-stat-purple"><span class="m3u8-stat-dot"></span><div class="m3u8-stat-copy"><strong id="m3u8-stat-detected">0</strong><small>已发现媒体</small></div></div>
                    <div class="m3u8-stat m3u8-stat-blue"><span class="m3u8-stat-dot"></span><div class="m3u8-stat-copy"><strong id="m3u8-stat-active">0</strong><small>进行中</small></div></div>
                    <div class="m3u8-stat m3u8-stat-green"><span class="m3u8-stat-dot"></span><div class="m3u8-stat-copy"><strong id="m3u8-stat-completed">0</strong><small>已完成</small></div></div>
                </div>
                <div id="m3u8-content" class="m3u8-content">
                    <section id="m3u8-videos-section" class="m3u8-section">
                        <div class="m3u8-section-heading">
                            <div class="m3u8-section-title-row">
                                <span class="m3u8-section-icon"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h11A2.5 2.5 0 0 1 20 6.5v11a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5z"></path><path d="m10 8.6 5.5 3.4-5.5 3.4z" fill="currentColor" stroke="none"></path></svg></span>
                                <div><div class="m3u8-section-title">发现的媒体</div><div class="m3u8-section-caption">已捕获的 M3U8 播放列表</div></div>
                            </div>
                            <span class="m3u8-count" id="m3u8-video-count">0</span>
                        </div>
                        <div id="m3u8-videos-list" class="m3u8-media-list"><div class="m3u8-empty"><span>⌕</span><strong>等待发现媒体链接</strong><small>开始播放视频后会自动检测</small></div></div>
                    </section>
                    <section id="m3u8-downloads-section" class="m3u8-section m3u8-records-section">
                        <div class="m3u8-section-heading">
                            <div class="m3u8-section-title-row">
                                <span class="m3u8-section-icon"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5v11m-4.5-4.5L12 14.5 16.5 10"></path><path d="M5 19.5h14"></path></svg></span>
                                <div><div class="m3u8-section-title">下载记录</div><div class="m3u8-section-caption">本地下载与 Ark 后端任务</div></div>
                            </div>
                            <div class="m3u8-record-tabs" role="tablist" aria-label="下载记录分类">
                                <button id="m3u8-tab-local" class="m3u8-record-tab on" data-record-tab="local" role="tab" aria-selected="true" type="button">本地 <b id="m3u8-download-count">0</b></button>
                                <button id="m3u8-tab-backend" class="m3u8-record-tab" data-record-tab="backend" role="tab" aria-selected="false" type="button" style="display:none;">后端 <b id="m3u8-backend-count">0</b></button>
                            </div>
                        </div>
                        <div class="m3u8-record-filters" id="m3u8-record-filters" role="tablist" aria-label="下载记录筛选">
                            <button type="button" class="m3u8-record-filter on" data-record-filter="all" role="tab" aria-selected="true">全部</button>
                            <button type="button" class="m3u8-record-filter" data-record-filter="folded" role="tab" aria-selected="false">折叠记录</button>
                            <button type="button" class="m3u8-record-filter" data-record-filter="active" role="tab" aria-selected="false">进行中</button>
                            <button type="button" class="m3u8-record-filter" data-record-filter="done" role="tab" aria-selected="false">已完成</button>
                            <button type="button" class="m3u8-record-filter" data-record-filter="failed" role="tab" aria-selected="false">失败 / 已取消</button>
                        </div>
                        <div id="m3u8-record-panel-local" class="m3u8-record-panel">
                            <div class="m3u8-task-tools" id="m3u8-local-tools" style="display:none;">
                                <button id="m3u8-search-toggle" class="m3u8-icon-btn m3u8-search-toggle" type="button" title="展开搜索" aria-label="展开搜索" aria-expanded="false"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="10.8" cy="10.8" r="6.6"></circle><path d="m16 16 4 4"></path></svg></button>
                                <input id="m3u8-history-search" type="search" placeholder="搜索名称、链接或状态" aria-label="搜索下载历史" hidden>
                                <button id="m3u8-select-all" class="m3u8-quiet-btn m3u8-select-all-btn" type="button" title="全选当前列表的下载记录">全选</button>
                                <button id="m3u8-delete-selected" class="m3u8-quiet-btn m3u8-danger-quiet-btn" type="button" title="批量清理勾选的本地下载记录" disabled>批量清理</button>
                                <button id="m3u8-clear-finished" class="m3u8-quiet-btn" type="button" title="删除已结束的任务记录">清理已完成</button>
                            </div>
                            <div id="m3u8-downloads-list" class="m3u8-task-list"><div class="m3u8-empty compact"><span>⇩</span><strong>还没有本地下载记录</strong><small>在媒体卡片点击“下载到本地”</small></div></div>
                        </div>
                        <div id="m3u8-backend-section" class="m3u8-record-panel" style="display:none;">
                            <div class="m3u8-task-tools" id="m3u8-backend-tools" style="display:none;">
                                <button id="m3u8-backend-select-all" class="m3u8-quiet-btn m3u8-select-all-btn" type="button" title="全选当前后端下载记录">全选</button>
                                <button id="m3u8-backend-delete-selected" class="m3u8-quiet-btn m3u8-danger-quiet-btn" type="button" title="批量清理勾选的后端下载记录（进行中任务会被取消）" disabled>批量清理</button>
                            </div>
                            <div id="m3u8-backend-list" class="m3u8-task-list"></div>
                        </div>
                    </section>
                </div>
                <footer class="m3u8-footer"><span id="m3u8-footer-status"><i class="off"></i> 仅本地下载</span><span>Alt + M</span></footer>
            `;
            this.container.appendChild(this.panel);
        }

        injectStyles() {
            if (document.getElementById('m3u8-pro-ui-styles')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-pro-ui-styles';
            style.textContent = `
                #m3u8-downloader-pro-container { --m3u8-accent:#818cf8; --m3u8-accent-2:#6366f1; --m3u8-line:rgba(148,163,184,.14); --m3u8-muted:#8c9ab3; }
                #m3u8-downloader-pro-container, #m3u8-downloader-pro-container * { box-sizing:border-box; }
                #m3u8-downloader-pro-container { color:#e8edf7; font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif !important; font-size:13px; }
                #m3u8-downloader-pro-container button { font-family:inherit; }
                #m3u8-downloader-pro-container button:focus-visible, #m3u8-downloader-pro-container input:focus-visible { outline:2px solid rgba(129,140,248,.85); outline-offset:2px; }

                /* ===== Panel shell ===== */
                #m3u8-downloader-pro-container .m3u8-app-panel { position:relative; overflow:hidden; color:#e8edf7 !important; border:1px solid rgba(148,163,184,.18) !important; border-radius:24px !important; background:linear-gradient(180deg,#101829 0%,#0a1020 100%) !important; box-shadow:0 32px 90px rgba(2,6,23,.56),0 4px 16px rgba(2,6,23,.22),inset 0 1px 0 rgba(255,255,255,.06) !important; backdrop-filter:blur(26px) saturate(135%); -webkit-backdrop-filter:blur(26px) saturate(135%); }
                #m3u8-downloader-pro-container .m3u8-header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:15px 16px 14px 18px; color:#fff; cursor:default !important; border-bottom:1px solid rgba(148,163,184,.1); background:radial-gradient(ellipse at 0% 0%,rgba(34,211,238,.22),transparent 54%),radial-gradient(ellipse at 86% 0%,rgba(99,102,241,.32),transparent 58%),linear-gradient(120deg,#131d33,#0d1526) !important; }
                #m3u8-downloader-pro-container .m3u8-brand { display:flex; align-items:center; gap:11px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-brand-icon { width:42px; height:42px; display:grid; place-items:center; flex:none; border-radius:13px; color:#fff; background:linear-gradient(145deg,#22d3ee,#6366f1 55%,#8b5cf6); box-shadow:0 8px 20px rgba(56,189,248,.3),0 4px 14px rgba(99,102,241,.28),inset 0 1px 0 rgba(255,255,255,.38); }
                #m3u8-downloader-pro-container .m3u8-brand-copy { min-width:0; }
                #m3u8-downloader-pro-container .m3u8-brand-title { display:flex; align-items:center; gap:7px; font-size:14.5px; font-weight:800; letter-spacing:.15px; white-space:nowrap; color:#f8fafc; }
                #m3u8-downloader-pro-container .m3u8-brand-ver { padding:1px 6px; border:1px solid rgba(34,211,238,.32); border-radius:999px; background:rgba(34,211,238,.12); color:#67e8f9; font-size:9px; font-weight:750; letter-spacing:.25px; }
                #m3u8-downloader-pro-container .m3u8-brand-subtitle { margin-top:4px; color:#8fa3c2; font-size:9.5px; letter-spacing:.15px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-header-actions { display:flex; gap:6px; flex:none; }

                #m3u8-downloader-pro-container .m3u8-sub-open-btn { height:31px; display:none; align-items:center; gap:5px; padding:0 11px; border-radius:10px; border:1px solid rgba(251,191,36,.5); background:linear-gradient(135deg,#f59e0b,#d97706); color:#fff; font-size:11.5px; font-weight:700; cursor:pointer; white-space:nowrap; font-family:inherit; box-shadow:0 4px 12px rgba(217,119,6,.28); transition:filter .15s,transform .15s,box-shadow .15s; }
                #m3u8-downloader-pro-container .m3u8-sub-open-btn:hover { filter:brightness(1.08); transform:translateY(-1px); box-shadow:0 6px 16px rgba(217,119,6,.36); }
                #m3u8-downloader-pro-container .m3u8-sub-open-btn:active { transform:scale(.97); }
                #m3u8-downloader-pro-container .m3u8-sub-open-btn svg { display:block; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-dialog { width:min(760px,94vw); max-height:94vh; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-head { padding:12px 16px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-body { padding:11px 15px; gap:9px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-foot { padding:9px 15px 11px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-sec { padding:10px 12px; gap:7px; border-radius:13px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-titlebox { padding:8px 10px; line-height:1.5; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-desc { font-size:11.5px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-sec-title { font-size:12px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-hint { font-size:11px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-btn { height:29px; padding:0 11px; font-size:11.5px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-prefix { padding:4px 10px; font-size:11px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-match { font-size:11.5px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cands { max-height:132px; overflow-y:auto; gap:5px; padding-right:2px; scrollbar-width:thin; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cand { padding:7px 9px; border-radius:9px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cand-name { font-size:12px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cand-path { font-size:10.5px; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-targetbox { padding:8px 10px; font-size:11.5px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-manual { gap:6px; }
                #m3u8-downloader-pro-container .m3u8-icon-btn { width:31px; height:31px; display:grid; place-items:center; padding:0; border:1px solid rgba(148,163,184,.14); border-radius:10px; background:rgba(255,255,255,.045); color:#b6c2d6; font-size:17px; line-height:1; cursor:pointer; transition:background .16s,border-color .16s,color .16s,transform .16s; }
                #m3u8-downloader-pro-container .m3u8-icon-btn:hover { background:rgba(255,255,255,.11); border-color:rgba(255,255,255,.2); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-icon-btn svg { display:block; }
                #m3u8-downloader-pro-container #m3u8-close-btn:hover { background:rgba(var(--ark-accent-rgb),.16); border-color:rgba(var(--ark-accent-rgb),.32); color:var(--ark-accent-border-2); }

                /* ===== Summary metrics ===== */
                #m3u8-downloader-pro-container .m3u8-summary { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:8px; padding:12px 16px; border-bottom:1px solid rgba(148,163,184,.1); background:rgba(8,12,24,.45); }
                #m3u8-downloader-pro-container .m3u8-stat { display:flex; flex-direction:column; gap:7px; min-width:0; padding:10px 11px 9px; border:1px solid rgba(148,163,184,.12); border-radius:13px; background:linear-gradient(160deg,rgba(255,255,255,.045),rgba(255,255,255,.015)); }
                #m3u8-downloader-pro-container .m3u8-stat-head { display:flex; align-items:center; gap:6px; color:#8e9db8; font-size:10px; font-weight:600; white-space:nowrap; letter-spacing:.2px; }
                #m3u8-downloader-pro-container .m3u8-stat-head i { width:6px; height:6px; border-radius:50%; flex:none; }
                #m3u8-downloader-pro-container .m3u8-stat-purple .m3u8-stat-head i { background:#a5b4fc; box-shadow:0 0 8px rgba(165,180,252,.65); }
                #m3u8-downloader-pro-container .m3u8-stat-blue .m3u8-stat-head i { background:#38bdf8; box-shadow:0 0 8px rgba(56,189,248,.6); }
                #m3u8-downloader-pro-container .m3u8-stat-green .m3u8-stat-head i { background:#34d399; box-shadow:0 0 8px rgba(52,211,153,.55); }
                #m3u8-downloader-pro-container .m3u8-stat-slate .m3u8-stat-head i { background:#94a3b8; box-shadow:0 0 8px rgba(148,163,184,.45); }
                #m3u8-downloader-pro-container .m3u8-stat strong { display:block; color:#f8fafc; font-size:20px; font-weight:800; line-height:1; letter-spacing:-.4px; font-variant-numeric:tabular-nums; }

                /* ===== Scroll content ===== */
                #m3u8-downloader-pro-container .m3u8-content { flex:1; min-height:0; max-height:min(650px,calc(100vh - 210px)); overflow-y:auto; overscroll-behavior:contain; scrollbar-width:thin; scrollbar-color:#36435d transparent; }
                #m3u8-downloader-pro-container .m3u8-content::-webkit-scrollbar { width:6px; }
                #m3u8-downloader-pro-container .m3u8-content::-webkit-scrollbar-thumb { border-radius:999px; background:#36435d; }
                #m3u8-downloader-pro-container .m3u8-section { padding:16px 16px 15px; border-bottom:1px solid rgba(148,163,184,.09); }
                #m3u8-downloader-pro-container .m3u8-section-heading { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-bottom:12px; }
                #m3u8-downloader-pro-container .m3u8-section-title-row { display:flex; align-items:center; gap:9px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-section-icon { width:30px; height:30px; display:grid; place-items:center; flex:none; border-radius:10px; border:1px solid rgba(129,140,248,.18); background:rgba(99,102,241,.11); color:#a5b4fc; }
                #m3u8-downloader-pro-container .m3u8-section-title { color:#f1f5ff; font-size:13.5px; font-weight:750; letter-spacing:.1px; line-height:1.2; }
                #m3u8-downloader-pro-container .m3u8-section-caption { margin-top:4px; color:#7f8da6; font-size:10px; line-height:1.2; }
                #m3u8-downloader-pro-container .m3u8-count { min-width:26px; height:24px; display:grid; place-items:center; padding:0 8px; border:1px solid rgba(129,140,248,.22); border-radius:999px; background:rgba(99,102,241,.12); color:#c7d2fe; font-size:10.5px; font-weight:750; }
                #m3u8-downloader-pro-container .m3u8-media-list, #m3u8-downloader-pro-container .m3u8-task-list { display:flex; flex-direction:column; gap:9px; }

                /* ===== Media cards ===== */
                #m3u8-downloader-pro-container .m3u8-media-card { display:flex; flex-direction:column; gap:9px; padding:13px; border:1px solid rgba(148,163,184,.14); border-radius:16px; background:linear-gradient(150deg,rgba(30,41,59,.72),rgba(13,20,36,.86)); box-shadow:0 10px 26px rgba(0,0,0,.16),inset 0 1px 0 rgba(255,255,255,.035); transition:border-color .18s ease,transform .18s ease,box-shadow .18s ease; }
                #m3u8-downloader-pro-container .m3u8-media-card:hover { border-color:rgba(129,140,248,.38); transform:translateY(-1px); box-shadow:0 14px 32px rgba(0,0,0,.22),inset 0 1px 0 rgba(255,255,255,.05); }
                #m3u8-downloader-pro-container .m3u8-media-top { display:flex; align-items:flex-start; gap:10px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-media-icon { width:38px; height:38px; flex:none; display:grid; place-items:center; border-radius:11px; color:#fff; background:linear-gradient(145deg,rgba(99,102,241,.92),rgba(124,58,237,.88)); box-shadow:0 6px 14px rgba(79,70,229,.26),inset 0 1px 0 rgba(255,255,255,.28); }
                #m3u8-downloader-pro-container .m3u8-media-meta { flex:1; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-media-title { color:#eef2ff; font-size:12.5px; font-weight:650; line-height:1.45; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-media-url { margin-top:4px; color:#7f90ab; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:10px; line-height:1.4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-media-tags { flex:none; display:flex; align-items:center; gap:5px; }
                #m3u8-downloader-pro-container .m3u8-media-badge { flex:none; padding:3px 8px; border:1px solid rgba(56,189,248,.24); border-radius:999px; background:rgba(56,189,248,.1); color:#7dd3fc; font-size:9.5px; font-weight:750; letter-spacing:.35px; }
                #m3u8-downloader-pro-container .m3u8-media-res { flex:none; padding:3px 7px; border:1px solid rgba(129,140,248,.32); border-radius:999px; background:rgba(99,102,241,.14); color:#c7d2fe; font-size:9.5px; font-weight:750; letter-spacing:.2px; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-dur-badge { display:inline-flex; align-items:center; justify-content:center; padding:1px 6px; border-radius:999px; border:1px solid rgba(56,189,248,.26); background:rgba(14,165,233,.12); color:#bae6fd; font-size:9.5px; font-weight:650; line-height:1.55; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn { display:flex; align-items:center; gap:9px; width:100%; padding:9px 10px; border:1px solid rgba(148,163,184,.16); border-radius:11px; background:rgba(255,255,255,.025); color:#aebbd0; text-align:left; cursor:pointer; transition:border-color .16s,background .16s,color .16s; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn:hover { border-color:rgba(129,140,248,.36); background:rgba(99,102,241,.07); color:#dbe5f5; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on { border-color:rgba(52,211,153,.38); background:rgba(52,211,153,.075); color:#d1fae5; }
                #m3u8-downloader-pro-container .m3u8-pin-ico { width:26px; height:26px; flex:none; display:grid; place-items:center; border-radius:8px; background:rgba(129,140,248,.1); color:#a5b4fc; font-size:13px; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on .m3u8-pin-ico { background:rgba(52,211,153,.14); color:#6ee7b7; }
                #m3u8-downloader-pro-container .m3u8-pin-copy { flex:1; min-width:0; display:flex; flex-direction:column; gap:3px; }
                #m3u8-downloader-pro-container .m3u8-pin-copy b { font-size:11.5px; font-weight:650; line-height:1.3; color:inherit; }
                #m3u8-downloader-pro-container .m3u8-pin-copy small.m3u8-pin-address { display:flex; align-items:center; min-width:0; font-size:10px; line-height:1.35; color:#8fa0bb; white-space:nowrap; overflow:hidden; }
                #m3u8-downloader-pro-container .m3u8-pin-addr { display:inline-block; max-width:100%; padding:2px 7px; border:1px solid rgba(129,140,248,.2); border-radius:6px; background:rgba(8,12,24,.45); color:#c7d2fe; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:9.5px; line-height:1.4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-pin-empty { font-size:10px; line-height:1.4; color:#7f8fa9; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on .m3u8-pin-addr { border-color:rgba(52,211,153,.28); background:rgba(52,211,153,.09); color:#a7f3d0; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on .m3u8-pin-empty { color:#86b9a9; }
                #m3u8-downloader-pro-container .m3u8-pin-switch { position:relative; width:32px; height:18px; flex:none; border-radius:999px; background:rgba(148,163,184,.24); transition:background .18s; }
                #m3u8-downloader-pro-container .m3u8-pin-switch i { position:absolute; top:2px; left:2px; width:14px; height:14px; border-radius:50%; background:#cbd5e1; box-shadow:0 1px 4px rgba(0,0,0,.3); transition:transform .18s,background .18s; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on .m3u8-pin-switch { background:linear-gradient(135deg,#34d399,#10b981); }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on .m3u8-pin-switch i { transform:translateX(14px); background:#fff; }
                #m3u8-downloader-pro-container .m3u8-media-actions { display:flex; gap:8px; }
                #m3u8-downloader-pro-container .m3u8-media-actions button { flex:1; min-width:0; display:inline-flex; align-items:center; justify-content:center; gap:6px; padding:9px 10px; border:0; border-radius:11px; color:#fff; font-size:11.5px; font-weight:700; white-space:nowrap; cursor:pointer; transition:filter .16s,transform .16s,box-shadow .16s; }
                #m3u8-downloader-pro-container .m3u8-media-actions button:hover { filter:brightness(1.08); transform:translateY(-1px); }
                #m3u8-downloader-pro-container .m3u8-media-actions button:active { transform:translateY(0); }
                #m3u8-downloader-pro-container button.m3u8-play-btn { background:linear-gradient(135deg,#10b981,#059669) !important; box-shadow:0 6px 16px rgba(16,185,129,.26); }
                #m3u8-downloader-pro-container button.m3u8-download-btn { background:linear-gradient(135deg,#6366f1,#7c3aed) !important; box-shadow:0 6px 16px rgba(99,102,241,.26); }
                #m3u8-downloader-pro-container button.m3u8-push-btn { background:linear-gradient(135deg,#0ea5e9,#2563eb) !important; box-shadow:0 6px 16px rgba(37,99,235,.26); }
                #m3u8-downloader-pro-container button.m3u8-push-btn.is-pinned { background:linear-gradient(135deg,#10b981,#0d9488) !important; box-shadow:0 6px 16px rgba(16,185,129,.25); }
                #m3u8-downloader-pro-container .m3u8-media-actions button svg { flex:none; }
                #m3u8-downloader-pro-container .m3u8-media-actions button:disabled { opacity:.6; cursor:default; transform:none; filter:none; }

                /* ===== Local task list ===== */
                #m3u8-downloader-pro-container .m3u8-task-tools { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin:0 0 11px; }
                #m3u8-downloader-pro-container .m3u8-search-toggle { width:31px; height:31px; flex:0 0 31px; display:inline-flex; align-items:center; justify-content:center; padding:0; border-radius:9px; }
                #m3u8-downloader-pro-container .m3u8-search-toggle.is-active { color:#fff !important; background:linear-gradient(135deg,#6366f1,#4f46e5) !important; border-color:transparent !important; }
                #m3u8-downloader-pro-container #m3u8-history-search { flex:1; min-width:130px; height:31px; padding:0 10px; border:1px solid rgba(148,163,184,.18); border-radius:9px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:11px; outline:none; }
                #m3u8-downloader-pro-container #m3u8-history-search::placeholder { color:#6f7f99; }
                #m3u8-downloader-pro-container #m3u8-history-search[hidden] { display:none !important; }
                #m3u8-downloader-pro-container .m3u8-check-all { display:inline-flex; align-items:center; gap:5px; height:31px; padding:0 8px; border:1px solid rgba(148,163,184,.14); border-radius:9px; background:rgba(255,255,255,.025); color:#aebbd0; font-size:10.5px; cursor:pointer; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-check-all input { accent-color:#818cf8; margin:0; }
                #m3u8-downloader-pro-container .m3u8-quiet-btn { flex:none; height:31px; padding:0 9px; border:1px solid rgba(148,163,184,.15); border-radius:9px; background:rgba(255,255,255,.03); color:#a6b3c9; font-size:10.5px; font-weight:600; cursor:pointer; white-space:nowrap; transition:border-color .15s,background .15s,color .15s; }
                #m3u8-downloader-pro-container .m3u8-quiet-btn:hover { border-color:rgba(148,163,184,.3); color:#e2e8f0; background:rgba(255,255,255,.06); }
                #m3u8-downloader-pro-container .m3u8-select-all-btn.is-active { border-color:rgba(129,140,248,.55); color:#c7d2fe; background:rgba(99,102,241,.18); }
                #m3u8-downloader-pro-container .m3u8-danger-quiet-btn:not(:disabled) { border-color:rgba(248,113,113,.24); color:#f8b4b4; background:rgba(248,113,113,.07); }
                #m3u8-downloader-pro-container .m3u8-danger-quiet-btn:not(:disabled):hover { border-color:rgba(248,113,113,.45); color:#fca5a5; background:rgba(248,113,113,.1); }
                #m3u8-downloader-pro-container .m3u8-quiet-btn:disabled { opacity:.42; cursor:not-allowed; }
                #m3u8-downloader-pro-container .m3u8-task-card { display:flex; flex-direction:column; gap:9px; padding:13px; border:1px solid rgba(148,163,184,.14); border-radius:15px; background:linear-gradient(150deg,rgba(30,41,59,.58),rgba(13,20,36,.84)); box-shadow:0 8px 22px rgba(0,0,0,.14); transition:border-color .16s; }
                #m3u8-downloader-pro-container .m3u8-task-card:hover { border-color:rgba(129,140,248,.32); }
                #m3u8-downloader-pro-container .m3u8-task-head { display:flex; align-items:flex-start; gap:9px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-task-select { width:14px; height:14px; margin:3px 0 0; flex:none; accent-color:#818cf8; cursor:pointer; }
                #m3u8-downloader-pro-container .m3u8-task-main { flex:1; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-task-title { color:#eef2ff; font-size:12px; font-weight:650; line-height:1.45; display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-task-meta { display:flex; align-items:center; gap:7px; flex-wrap:wrap; margin-top:5px; color:#8b9ab3; font-size:10.5px; line-height:1.45; }
                #m3u8-downloader-pro-container .m3u8-task-dot { width:6px; height:6px; flex:none; border-radius:50%; }
                #m3u8-downloader-pro-container .m3u8-task-date { color:#72819a; }
                #m3u8-downloader-pro-container .m3u8-progress { display:flex; flex-direction:column; gap:5px; }
                #m3u8-downloader-pro-container .m3u8-progress-track { height:6px; border-radius:999px; background:rgba(148,163,184,.15); overflow:hidden; }
                #m3u8-downloader-pro-container .m3u8-progress-fill { height:100%; border-radius:999px; background:linear-gradient(90deg,#818cf8,#38bdf8); transition:width .3s ease; }
                #m3u8-downloader-pro-container .m3u8-progress-info { display:flex; align-items:center; justify-content:space-between; gap:8px; color:#8492a9; font-size:10px; }
                #m3u8-downloader-pro-container .m3u8-progress-info b { color:#c7d2fe; font-weight:750; }
                #m3u8-downloader-pro-container .m3u8-task-note { color:#8fa0bb; font-size:10.5px; line-height:1.5; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-task-note.warn { color:#fcd34d; }
                #m3u8-downloader-pro-container .m3u8-task-note.err { color:#fca5a5; }
                #m3u8-downloader-pro-container .m3u8-task-note.ok { color:#6ee7b7; }
                #m3u8-downloader-pro-container .m3u8-task-actions { display:flex; gap:7px; }
                #m3u8-downloader-pro-container .m3u8-task-actions button, #m3u8-downloader-pro-container .m3u8-backend-file { flex:1; min-width:0; display:inline-flex; align-items:center; justify-content:center; padding:8px 9px; border:0; border-radius:9px; font-size:11px; font-weight:650; cursor:pointer; text-decoration:none; white-space:nowrap; transition:filter .15s,transform .15s; }
                #m3u8-downloader-pro-container .m3u8-task-actions button:hover, #m3u8-downloader-pro-container .m3u8-backend-file:hover { filter:brightness(1.1); }
                #m3u8-downloader-pro-container .m3u8-pause-btn { background:linear-gradient(135deg,#fbbf24,#f59e0b) !important; color:#3b2600 !important; }
                #m3u8-downloader-pro-container .m3u8-resume-btn { background:linear-gradient(135deg,#34d399,#10b981) !important; color:#04261f !important; }
                #m3u8-downloader-pro-container .m3u8-cancel-btn { background:rgba(239,68,68,.14) !important; color:#fca5a5 !important; border:1px solid rgba(239,68,68,.24) !important; }
                #m3u8-downloader-pro-container .m3u8-delete-btn { background:rgba(148,163,184,.1) !important; color:#cbd5e1 !important; border:1px solid rgba(148,163,184,.16) !important; }
                #m3u8-downloader-pro-container .m3u8-backend-file { background:rgba(99,102,241,.14); color:#c7d2fe; border:1px solid rgba(129,140,248,.24); }
                #m3u8-downloader-pro-container .m3u8-play-local-btn, #m3u8-downloader-pro-container .m3u8-backend-play { background:linear-gradient(135deg,#34d399,#10b981) !important; color:#04261f !important; }
                #m3u8-downloader-pro-container .m3u8-open-local-dir-btn, #m3u8-downloader-pro-container .m3u8-backend-open { background:rgba(56,189,248,.14) !important; color:#bae6fd !important; border:1px solid rgba(56,189,248,.24) !important; }

                /* ===== Video player modal ===== */
                #m3u8-downloader-pro-container #m3u8-player-overlay { color:#e8edf7; }
                #m3u8-downloader-pro-container .m3u8-player-dialog { width:min(920px,96vw); max-height:92vh; display:flex; flex-direction:column; overflow:hidden; border:1px solid rgba(148,163,184,.22); border-radius:20px; background:linear-gradient(180deg,#0f172a,#070b16); color:#e8edf7; box-shadow:0 30px 90px rgba(0,0,0,.65),inset 0 1px 0 rgba(255,255,255,.05); }
                #m3u8-downloader-pro-container .m3u8-player-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:11px 14px; border-bottom:1px solid rgba(148,163,184,.1); background:radial-gradient(ellipse at 0% 0%,rgba(93,108,255,.22),transparent 56%),linear-gradient(120deg,#161f36,#0f172a); }
                #m3u8-downloader-pro-container .m3u8-player-title { min-width:0; flex:1; color:#f8fafc; font-size:13px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-player-head-actions { display:flex; align-items:center; gap:6px; flex:none; }
                #m3u8-downloader-pro-container .m3u8-player-head-btn { all:unset; box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; height:28px; padding:0 10px; border:1px solid rgba(148,163,184,.24); border-radius:8px; background:rgba(255,255,255,.06); color:#dbe6f7; font-family:inherit; font-size:10.5px; font-weight:650; cursor:pointer; white-space:nowrap; transition:background .14s,border-color .14s,color .14s; }
                #m3u8-downloader-pro-container .m3u8-player-head-btn:hover { background:rgba(255,255,255,.12); border-color:rgba(148,163,184,.4); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-player-stage { position:relative; flex:1; min-height:200px; display:flex; align-items:center; justify-content:center; background:#000; }
                #m3u8-downloader-pro-container #m3u8-player-video { display:block; width:100%; max-height:74vh; background:#000; outline:none; }
                #m3u8-downloader-pro-container .m3u8-player-msg { position:absolute; inset:0; display:none; align-items:center; justify-content:center; padding:24px; background:rgba(2,6,16,.78); color:#fca5a5; font-size:12.5px; line-height:1.6; text-align:center; pointer-events:none; }
                #m3u8-downloader-pro-container .m3u8-player-foot { min-height:30px; padding:8px 14px; color:#8b9ab3; font-size:10.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; border-top:1px solid rgba(148,163,184,.08); }
                #m3u8-downloader-pro-container .m3u8-player-playlist { display:flex; align-items:center; gap:6px; padding:9px 12px; overflow-x:auto; overflow-y:hidden; border-top:1px solid rgba(148,163,184,.08); background:rgba(8,12,24,.55); scrollbar-width:thin; scrollbar-color:#36435d transparent; }
                #m3u8-downloader-pro-container .m3u8-player-playlist[hidden] { display:none; }
                #m3u8-downloader-pro-container .m3u8-ppl-label { flex:none; margin-right:2px; color:#8b9ab3; font-size:10.5px; font-weight:650; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-ppl-btn { all:unset; box-sizing:border-box; display:inline-flex; align-items:center; gap:6px; flex:none; max-width:260px; height:30px; padding:0 10px; border:1px solid rgba(148,163,184,.22); border-radius:9px; background:rgba(255,255,255,.05); color:#dbe6f7; font-family:inherit; font-size:10.5px; font-weight:650; cursor:pointer; white-space:nowrap; transition:background .14s,border-color .14s,color .14s; }
                #m3u8-downloader-pro-container .m3u8-ppl-btn:hover { background:rgba(255,255,255,.1); border-color:rgba(148,163,184,.42); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-ppl-btn.on { border-color:transparent; background:linear-gradient(135deg,#6366f1,#4f46e5); color:#fff; box-shadow:0 4px 12px rgba(79,70,229,.32); cursor:default; }
                #m3u8-downloader-pro-container .m3u8-ppl-idx { display:inline-flex; align-items:center; justify-content:center; min-width:16px; height:16px; padding:0 4px; box-sizing:border-box; border-radius:999px; background:rgba(255,255,255,.14); font-size:9.5px; font-weight:800; line-height:1; flex:none; }
                #m3u8-downloader-pro-container .m3u8-ppl-btn.on .m3u8-ppl-idx { background:rgba(255,255,255,.26); }
                #m3u8-downloader-pro-container .m3u8-ppl-res { flex:none; color:#fde047; font-size:10.5px; font-weight:800; }
                #m3u8-downloader-pro-container .m3u8-ppl-dur { flex:none; color:#5eead4; font-size:10px; font-weight:750; }
                #m3u8-downloader-pro-container .m3u8-ppl-name { min-width:0; max-width:150px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; opacity:.92; }

                /* ===== Empty states ===== */
                #m3u8-downloader-pro-container .m3u8-empty { display:flex; flex-direction:column; align-items:center; justify-content:center; gap:5px; min-height:112px; padding:18px 12px; border:1px dashed rgba(148,163,184,.18); border-radius:15px; background:rgba(255,255,255,.018); color:#7f8da6; text-align:center; }
                #m3u8-downloader-pro-container .m3u8-empty > span { width:36px; height:36px; display:grid; place-items:center; margin-bottom:2px; border:1px solid rgba(129,140,248,.16); border-radius:12px; background:rgba(99,102,241,.1); color:#a5b4fc; font-size:18px; }
                #m3u8-downloader-pro-container .m3u8-empty strong { color:#cbd5e1; font-size:11.5px; font-weight:650; }
                #m3u8-downloader-pro-container .m3u8-empty small { color:#74829a; font-size:10.5px; }

                /* ===== Footer ===== */
                #m3u8-downloader-pro-container .m3u8-footer { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:11px 16px; border-top:1px solid rgba(148,163,184,.07); background:rgba(8,12,24,.6); color:#68768e; font-size:10px; }
                #m3u8-downloader-pro-container .m3u8-footer span { display:inline-flex; align-items:center; gap:6px; }
                #m3u8-downloader-pro-container .m3u8-footer i { width:6px; height:6px; border-radius:50%; background:#34d399; box-shadow:0 0 8px rgba(52,211,153,.55); }

                /* ===== Settings overlay ===== */
                #m3u8-downloader-pro-container #m3u8-settings-panel { position:absolute; inset:0; z-index:10; display:none; flex-direction:column; overflow:hidden; border-radius:24px; background:linear-gradient(180deg,#101829,#0a1020) !important; }
                #m3u8-downloader-pro-container .m3u8-settings-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:16px 16px 15px 18px; border-bottom:1px solid rgba(148,163,184,.1); background:rgba(255,255,255,.025); }
                #m3u8-downloader-pro-container .m3u8-settings-title { display:flex; align-items:center; gap:10px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-settings-ico { width:34px; height:34px; display:grid; place-items:center; flex:none; border-radius:11px; border:1px solid rgba(129,140,248,.18); background:rgba(99,102,241,.12); color:#a5b4fc; }
                #m3u8-downloader-pro-container .m3u8-settings-title b { display:block; color:#f1f5ff; font-size:14px; font-weight:750; line-height:1.2; }
                #m3u8-downloader-pro-container .m3u8-settings-title small { display:block; margin-top:4px; color:#8492a9; font-size:10px; }
                #m3u8-downloader-pro-container .m3u8-settings-body { flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:12px; padding:16px 16px 18px; scrollbar-width:thin; scrollbar-color:#36435d transparent; }
                #m3u8-downloader-pro-container .m3u8-settings-card { display:flex; flex-direction:column; gap:9px; padding:13px; border:1px solid rgba(148,163,184,.14); border-radius:15px; background:linear-gradient(150deg,rgba(30,41,59,.58),rgba(13,20,36,.82)); }
                #m3u8-downloader-pro-container .m3u8-settings-card-title { color:#eef2ff; font-size:12.5px; font-weight:700; }
                #m3u8-downloader-pro-container .m3u8-settings-hint { color:#8090a9; font-size:10.5px; line-height:1.55; }
                #m3u8-downloader-pro-container #m3u8-settings-panel label { color:#cbd5e1 !important; }
                #m3u8-downloader-pro-container .m3u8-range-row { display:flex; align-items:center; gap:10px; }
                #m3u8-downloader-pro-container .m3u8-range-row input[type="range"] { flex:1; accent-color:#818cf8; cursor:pointer; }
                #m3u8-downloader-pro-container .m3u8-range-row span { width:32px; height:28px; display:grid; place-items:center; flex:none; border:1px solid rgba(129,140,248,.22); border-radius:8px; background:rgba(99,102,241,.12); color:#c7d2fe; font-size:12px; font-weight:750; }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"], #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"] { width:100%; padding:9px 11px; border:1px solid rgba(148,163,184,.18); border-radius:10px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:11.5px; outline:none; }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:focus, #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:focus { border-color:rgba(129,140,248,.55); box-shadow:0 0 0 3px rgba(99,102,241,.12); }
                #m3u8-downloader-pro-container .m3u8-settings-row { display:flex; gap:8px; }
                #m3u8-downloader-pro-container .m3u8-settings-row input { flex:1; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-settings-actions { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-top:2px; }
                #m3u8-downloader-pro-container #m3u8-backend-login-btn { padding:9px 13px; border:0; border-radius:10px; background:linear-gradient(135deg,#6366f1,#4f46e5); color:#fff; font-size:11.5px; font-weight:700; cursor:pointer; box-shadow:0 5px 14px rgba(79,70,229,.22); }
                #m3u8-downloader-pro-container #m3u8-backend-login-btn:hover { filter:brightness(1.08); }
                #m3u8-downloader-pro-container #m3u8-backend-login-btn:disabled { opacity:.55; cursor:default; }
                #m3u8-downloader-pro-container #m3u8-backend-status { color:#93a2bd; font-size:10.5px; line-height:1.45; word-break:break-all; }
                #m3u8-downloader-pro-container #m3u8-save-settings-btn { width:100%; margin-top:auto; padding:11px 14px; border:0; border-radius:12px; background:linear-gradient(135deg,#6366f1,#7c3aed); color:#fff; font-size:12px; font-weight:750; letter-spacing:.15px; cursor:pointer; box-shadow:0 8px 20px rgba(79,70,229,.25); transition:filter .16s,transform .16s; }
                #m3u8-downloader-pro-container #m3u8-save-settings-btn:hover { filter:brightness(1.08); transform:translateY(-1px); }

                /* ===== Ark backend push modal ===== */
                #m3u8-downloader-pro-container #m3u8-push-overlay { color:#e8edf7; }
                #m3u8-downloader-pro-container .m3u8-push-dialog { width:min(600px,94vw); max-height:88vh; display:flex; flex-direction:column; overflow:hidden; border:1px solid rgba(148,163,184,.22); border-radius:22px; background:linear-gradient(180deg,#0f172a,#0a1020); color:#e8edf7; box-shadow:0 30px 90px rgba(0,0,0,.58),inset 0 1px 0 rgba(255,255,255,.05); }
                #m3u8-downloader-pro-container .m3u8-push-head { display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:16px 18px; border-bottom:1px solid rgba(148,163,184,.1); background:radial-gradient(ellipse at 0% 0%,rgba(93,108,255,.26),transparent 56%),linear-gradient(120deg,#161f36,#0f172a); }
                #m3u8-downloader-pro-container .m3u8-push-title { color:#f8fafc; font-size:15px; font-weight:750; }
                #m3u8-downloader-pro-container .m3u8-push-desc { margin-top:5px; color:#93a2bd; font-size:11px; line-height:1.5; }
                #m3u8-downloader-pro-container .m3u8-push-body { flex:1; overflow-y:auto; display:flex; flex-direction:column; gap:12px; padding:16px 18px; scrollbar-width:thin; scrollbar-color:#36435d transparent; }
                #m3u8-downloader-pro-container .m3u8-push-titlebox { padding:10px 12px; border:1px solid rgba(148,163,184,.14); border-radius:12px; background:rgba(255,255,255,.025); color:#cbd5e1; font-size:12px; line-height:1.65; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-push-titlebox b { color:#eef2ff; }
                #m3u8-downloader-pro-container .m3u8-push-titlebox .m3u8-push-author-row { display:flex; align-items:center; gap:6px; margin-top:5px; }
                #m3u8-downloader-pro-container .m3u8-push-titlebox .m3u8-push-author-pill {
                    display:inline-flex; align-items:center; gap:4px; padding:3px 10px; border-radius:999px;
                    border:1px solid rgba(var(--ark-accent-light-rgb),.5);
                    background:linear-gradient(135deg,rgba(var(--ark-accent-light-rgb),.3),rgba(var(--ark-accent-rgb),.16));
                    color:var(--ark-accent-border); font-size:11.5px; font-weight:750; line-height:1.45; letter-spacing:.15px;
                    box-shadow:0 2px 10px rgba(var(--ark-accent-rgb),.2),inset 0 1px 0 rgba(255,255,255,.08);
                }
                #m3u8-downloader-pro-container .m3u8-push-cand .m3u8-push-tag.author {
                    display:inline-flex; align-items:center; gap:4px; padding:2px 8px;
                    border:1px solid rgba(var(--ark-accent-light-rgb),.42); border-radius:999px;
                    background:linear-gradient(135deg,rgba(var(--ark-accent-light-rgb),.22),rgba(var(--ark-accent-light-rgb),.1));
                    color:var(--ark-accent-border); font-size:10.5px; font-weight:700; line-height:1.45;
                }
                #m3u8-downloader-pro-container .m3u8-push-sec { display:flex; flex-direction:column; gap:10px; padding:13px; border:1px solid rgba(148,163,184,.14); border-radius:15px; background:linear-gradient(150deg,rgba(30,41,59,.55),rgba(13,20,36,.78)); }
                #m3u8-downloader-pro-container .m3u8-push-sec-title { color:#eef2ff; font-size:12.5px; font-weight:700; }
                #m3u8-downloader-pro-container .m3u8-push-sec-title span { margin-left:6px; color:#7f8da6; font-size:10.5px; font-weight:500; }
                #m3u8-downloader-pro-container .m3u8-push-prefixes { display:flex; flex-wrap:wrap; gap:7px; }
                #m3u8-downloader-pro-container .m3u8-push-prefix { display:inline-flex; align-items:center; gap:5px; padding:6px 11px; border:1px solid rgba(129,140,248,.26); border-radius:999px; background:rgba(99,102,241,.1); color:#c7d2fe; font-size:11.5px; font-weight:650; cursor:pointer; transition:all .15s; }
                #m3u8-downloader-pro-container .m3u8-push-prefix:hover { border-color:rgba(129,140,248,.55); background:rgba(99,102,241,.18); }
                #m3u8-downloader-pro-container .m3u8-push-prefix.author { border-color:rgba(var(--ark-accent-light-rgb),.45); background:rgba(var(--ark-accent-light-rgb),.14); color:var(--ark-accent-border); }
                #m3u8-downloader-pro-container .m3u8-push-prefix.author:hover { border-color:rgba(var(--ark-accent-light-rgb),.72); background:rgba(var(--ark-accent-light-rgb),.22); }
                #m3u8-downloader-pro-container .m3u8-push-prefix.on { border-color:transparent; background:linear-gradient(135deg,#6366f1,#4f46e5); color:#fff; box-shadow:0 4px 12px rgba(79,70,229,.3); }
                #m3u8-downloader-pro-container .m3u8-push-prefix.author.on { background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent-strong)); box-shadow:0 4px 12px rgba(var(--ark-accent-rgb),.32); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-push-prefix-ico,
                #m3u8-downloader-pro-container .m3u8-push-tag-ico { font-style:normal; font-size:10.5px; line-height:1; }
                #m3u8-downloader-pro-container .m3u8-push-match { color:#9fb0cc; font-size:12px; line-height:1.6; }
                #m3u8-downloader-pro-container .m3u8-push-match.ok { color:#6ee7b7; }
                #m3u8-downloader-pro-container .m3u8-push-match.warn { color:#fbbf24; }
                #m3u8-downloader-pro-container .m3u8-push-cands { display:flex; flex-direction:column; gap:7px; }
                #m3u8-downloader-pro-container .m3u8-push-cand { display:flex; align-items:flex-start; gap:9px; width:100%; padding:9px 10px; border:1px solid rgba(148,163,184,.16); border-radius:11px; background:rgba(255,255,255,.025); color:#dbe5f5; text-align:left; cursor:pointer; transition:all .15s; }
                #m3u8-downloader-pro-container .m3u8-push-cand:hover { border-color:rgba(129,140,248,.42); background:rgba(99,102,241,.08); }
                #m3u8-downloader-pro-container .m3u8-push-cand.on { border-color:rgba(129,140,248,.72); background:rgba(99,102,241,.15); box-shadow:inset 0 0 0 1px rgba(129,140,248,.18); }
                #m3u8-downloader-pro-container .m3u8-push-radio { width:15px; height:15px; flex:none; margin-top:1px; border:1.5px solid #64748b; border-radius:50%; display:grid; place-items:center; }
                #m3u8-downloader-pro-container .m3u8-push-cand.on .m3u8-push-radio { border-color:#818cf8; }
                #m3u8-downloader-pro-container .m3u8-push-cand.on .m3u8-push-radio::after { content:""; width:7px; height:7px; border-radius:50%; background:#818cf8; }
                #m3u8-downloader-pro-container .m3u8-push-cand-body { flex:1; min-width:0; display:flex; flex-direction:column; gap:4px; }
                #m3u8-downloader-pro-container .m3u8-push-cand-name { display:flex; align-items:center; gap:6px; flex-wrap:wrap; color:#eef2ff; font-size:12.5px; font-weight:650; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-push-tag { padding:1px 6px; border-radius:999px; background:rgba(52,211,153,.12); color:#6ee7b7; font-size:10px; font-weight:600; }
                #m3u8-downloader-pro-container .m3u8-push-cand-path { color:#8fa0bb; font-size:11px; line-height:1.5; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-push-targetbox { padding:10px 11px; border:1px dashed rgba(148,163,184,.28); border-radius:11px; background:rgba(255,255,255,.02); color:#9fb0cc; font-size:12px; line-height:1.55; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-push-targetbox.on { border-style:solid; border-color:rgba(52,211,153,.35); background:rgba(52,211,153,.06); color:#d1fae5; }
                #m3u8-downloader-pro-container .m3u8-push-targetbox b { display:block; margin-top:3px; color:#f0fdf4; font-weight:650; }
                #m3u8-downloader-pro-container .m3u8-push-row { display:flex; align-items:center; gap:8px; flex-wrap:wrap; }
                #m3u8-downloader-pro-container .m3u8-push-hint { color:#8492a8; font-size:10.5px; line-height:1.5; }
                #m3u8-downloader-pro-container .m3u8-push-btn { padding:8px 12px; border:0; border-radius:10px; font-size:11.5px; font-weight:650; cursor:pointer; transition:filter .15s,transform .15s; }
                #m3u8-downloader-pro-container .m3u8-push-btn:disabled { opacity:.55; cursor:default; }
                #m3u8-downloader-pro-container .m3u8-push-btn.primary { color:#fff; background:linear-gradient(135deg,#6366f1,#4f46e5); box-shadow:0 5px 16px rgba(79,70,229,.26); }
                #m3u8-downloader-pro-container .m3u8-push-btn.ghost { border:1px solid rgba(148,163,184,.2); background:rgba(255,255,255,.055); color:#cbd5e1; }
                #m3u8-downloader-pro-container .m3u8-push-btn:hover:not(:disabled) { filter:brightness(1.1); }
                #m3u8-downloader-pro-container .m3u8-push-manual { display:flex; flex-direction:column; gap:8px; padding-top:2px; }
                #m3u8-downloader-pro-container .m3u8-push-manual[hidden] { display:none; }
                #m3u8-downloader-pro-container .m3u8-push-manual-row { display:flex; gap:7px; align-items:center; flex-wrap:wrap; }
                #m3u8-downloader-pro-container .m3u8-push-manual-row select, #m3u8-downloader-pro-container .m3u8-push-manual-row input { flex:1; min-width:130px; padding:8px 10px; border:1px solid rgba(148,163,184,.18); border-radius:10px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:11.5px; outline:none; }
                #m3u8-downloader-pro-container .m3u8-push-manual-row select { flex:0 1 140px; }
                #m3u8-downloader-pro-container .m3u8-push-scope-path { color:#cbd5e1; font-size:11.5px; line-height:1.5; word-break:break-word; }
                #m3u8-downloader-pro-container .m3u8-push-scope-dirs { display:flex; flex-direction:column; gap:5px; max-height:200px; overflow-y:auto; padding:6px; border:1px solid rgba(148,163,184,.14); border-radius:11px; background:rgba(255,255,255,.02); }
                #m3u8-downloader-pro-container .m3u8-push-scope-dir { display:flex; align-items:center; gap:7px; width:100%; padding:7px 9px; border:0; border-radius:8px; background:transparent; color:#dbe5f5; font-size:11.5px; text-align:left; cursor:pointer; }
                #m3u8-downloader-pro-container .m3u8-push-scope-dir:hover { background:rgba(99,102,241,.16); }
                #m3u8-downloader-pro-container .m3u8-push-scope-empty { padding:12px; text-align:center; color:#7f8da6; font-size:11px; }
                #m3u8-downloader-pro-container .m3u8-push-foot { display:flex; justify-content:flex-end; gap:8px; padding:12px 18px 15px; border-top:1px solid rgba(148,163,184,.1); background:rgba(8,12,24,.55); }

                /* ===== Responsive ===== */
                @media(max-width:520px) {
                    #m3u8-downloader-pro-container { top:8px !important; right:8px !important; left:auto; }
                    #m3u8-downloader-pro-container .m3u8-app-panel { width:calc(100vw - 16px) !important; max-height:calc(100vh - 16px) !important; border-radius:19px !important; }
                    #m3u8-downloader-pro-container .m3u8-header { padding:13px 13px 12px 14px; }
                    #m3u8-downloader-pro-container .m3u8-brand-icon { width:36px; height:36px; border-radius:11px; }
                    #m3u8-downloader-pro-container .m3u8-brand-title { font-size:13px; }
                    #m3u8-downloader-pro-container .m3u8-summary { gap:6px; padding:10px; }
                    #m3u8-downloader-pro-container .m3u8-stat { padding:9px 8px 8px; border-radius:11px; }
                    #m3u8-downloader-pro-container .m3u8-stat strong { font-size:17px; }
                    #m3u8-downloader-pro-container .m3u8-stat-head { font-size:9px; gap:4px; }
                    #m3u8-downloader-pro-container .m3u8-section { padding:13px 12px; }
                    #m3u8-downloader-pro-container .m3u8-content { max-height:calc(100vh - 180px); }
                    #m3u8-downloader-pro-container .m3u8-pin-copy small { font-size:9.5px; }
                }
                /* ===== v6.5 compact density & record tabs ===== */
                #m3u8-downloader-pro-container .m3u8-header { padding:11px 12px 11px 14px; gap:10px; }
                #m3u8-downloader-pro-container .m3u8-brand { gap:9px; }
                #m3u8-downloader-pro-container .m3u8-brand-icon { width:35px; height:35px; border-radius:11px; }
                #m3u8-downloader-pro-container .m3u8-brand-title { font-size:13.5px; letter-spacing:.1px; }
                #m3u8-downloader-pro-container .m3u8-brand-subtitle { display:none; }
                #m3u8-downloader-pro-container .m3u8-header-actions { gap:5px; }
                #m3u8-downloader-pro-container .m3u8-icon-btn { width:29px; height:29px; border-radius:9px; }
                #m3u8-downloader-pro-container .m3u8-summary { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:0; padding:6px 8px; background:rgba(8,12,24,.42); }
                #m3u8-downloader-pro-container .m3u8-stat { flex-direction:row; align-items:center; gap:7px; min-width:0; padding:5px 10px; border:0; border-radius:0; background:transparent; }
                #m3u8-downloader-pro-container .m3u8-stat + .m3u8-stat { border-left:1px solid rgba(148,163,184,.12); }
                #m3u8-downloader-pro-container .m3u8-stat-dot { width:6px; height:6px; flex:none; border-radius:50%; }
                #m3u8-downloader-pro-container .m3u8-stat-purple .m3u8-stat-dot { background:#a5b4fc; box-shadow:0 0 7px rgba(165,180,252,.55); }
                #m3u8-downloader-pro-container .m3u8-stat-blue .m3u8-stat-dot { background:#38bdf8; box-shadow:0 0 7px rgba(56,189,248,.55); }
                #m3u8-downloader-pro-container .m3u8-stat-green .m3u8-stat-dot { background:#34d399; box-shadow:0 0 7px rgba(52,211,153,.5); }
                #m3u8-downloader-pro-container .m3u8-stat-copy { display:flex; align-items:baseline; gap:5px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-stat-copy strong { display:inline; font-size:14px; font-weight:800; line-height:1.1; color:#f8fafc; letter-spacing:-.1px; font-variant-numeric:tabular-nums; }
                #m3u8-downloader-pro-container .m3u8-stat-copy small { display:inline; margin:0; color:#8b9ab3; font-size:9.5px; font-weight:600; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-content { max-height:min(700px,calc(100vh - 150px)); }
                #m3u8-downloader-pro-container .m3u8-section { padding:11px 14px 12px; }
                #m3u8-downloader-pro-container .m3u8-section-heading { margin-bottom:8px; }
                #m3u8-downloader-pro-container .m3u8-section-title-row { gap:8px; }
                #m3u8-downloader-pro-container .m3u8-section-icon { width:27px; height:27px; border-radius:9px; }
                #m3u8-downloader-pro-container .m3u8-section-title { font-size:12.5px; }
                #m3u8-downloader-pro-container .m3u8-section-caption { margin-top:2px; font-size:9.5px; }
                #m3u8-downloader-pro-container .m3u8-count { min-width:23px; height:21px; padding:0 6px; font-size:10px; }
                #m3u8-downloader-pro-container .m3u8-media-list, #m3u8-downloader-pro-container .m3u8-task-list { gap:7px; }
                #m3u8-downloader-pro-container .m3u8-media-card { gap:7px; padding:10px 11px; border-radius:14px; }
                #m3u8-downloader-pro-container .m3u8-media-top { gap:8px; }
                #m3u8-downloader-pro-container .m3u8-media-icon { width:34px; height:34px; border-radius:10px; }
                #m3u8-downloader-pro-container .m3u8-media-title { font-size:12px; line-height:1.4; }
                #m3u8-downloader-pro-container .m3u8-media-url { margin-top:3px; font-size:9.5px; }
                #m3u8-downloader-pro-container .m3u8-media-badge { padding:2px 6px; font-size:8.5px; }
                #m3u8-downloader-pro-container .m3u8-media-res { padding:2px 5px; font-size:8.5px; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn { gap:8px; padding:7px 9px; border-radius:10px; }
                #m3u8-downloader-pro-container .m3u8-pin-ico { width:24px; height:24px; border-radius:7px; font-size:12px; }
                #m3u8-downloader-pro-container .m3u8-pin-copy { gap:2px; }
                #m3u8-downloader-pro-container .m3u8-pin-copy b { font-size:11px; }
                #m3u8-downloader-pro-container .m3u8-pin-addr { padding:1px 6px; font-size:9px; line-height:1.35; }
                #m3u8-downloader-pro-container .m3u8-pin-empty { font-size:9.5px; }
                #m3u8-downloader-pro-container .m3u8-pin-switch { width:30px; height:17px; }
                #m3u8-downloader-pro-container .m3u8-pin-switch i { top:2px; left:2px; width:13px; height:13px; }
                #m3u8-downloader-pro-container .m3u8-pin-last-btn.on .m3u8-pin-switch i { transform:translateX(13px); }
                #m3u8-downloader-pro-container .m3u8-media-actions { gap:7px; }
                #m3u8-downloader-pro-container .m3u8-media-actions button { padding:8px 9px; border-radius:10px; font-size:11px; }

                /* Record tabs */
                #m3u8-downloader-pro-container .m3u8-record-tabs { display:flex; align-items:center; gap:3px; padding:3px; border:1px solid rgba(148,163,184,.14); border-radius:10px; background:rgba(8,12,24,.55); }
                #m3u8-downloader-pro-container .m3u8-record-tab { display:inline-flex; align-items:center; gap:5px; padding:4px 9px; border:0; border-radius:7px; background:transparent; color:#8f9db5; font-size:10.5px; font-weight:650; white-space:nowrap; cursor:pointer; transition:background .15s,color .15s; }
                #m3u8-downloader-pro-container .m3u8-record-tab:hover { color:#dbe5f5; }
                #m3u8-downloader-pro-container .m3u8-record-tab b { min-width:16px; padding:0 4px; border-radius:999px; background:rgba(148,163,184,.13); color:#aab6cb; font-size:9px; font-weight:750; line-height:15px; text-align:center; }
                #m3u8-downloader-pro-container .m3u8-record-tab.on { color:#fff; background:linear-gradient(135deg,#6366f1,#4f46e5); box-shadow:0 4px 10px rgba(79,70,229,.25); }
                #m3u8-downloader-pro-container .m3u8-record-tab.on b { background:rgba(255,255,255,.22); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-record-filters { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin:0 0 11px; }
                #m3u8-downloader-pro-container .m3u8-record-filter { display:inline-flex; align-items:center; justify-content:center; height:29px; padding:0 12px; border:1px solid rgba(148,163,184,.18); border-radius:999px; background:rgba(255,255,255,.025); color:#aebbd0; font-size:10.5px; font-weight:650; white-space:nowrap; cursor:pointer; transition:border-color .15s,background .15s,color .15s,box-shadow .15s; font-family:inherit; }
                #m3u8-downloader-pro-container .m3u8-record-filter:hover { border-color:rgba(129,140,248,.5); color:#e0e7ff; background:rgba(99,102,241,.1); }
                #m3u8-downloader-pro-container .m3u8-record-filter.on { border-color:rgba(129,140,248,.78); background:linear-gradient(135deg,rgba(99,102,241,.32),rgba(79,70,229,.2)); color:#fff; box-shadow:0 3px 10px rgba(79,70,229,.2); }
                #m3u8-downloader-pro-container .m3u8-record-panel[hidden] { display:none !important; }

                /* Compact tools */
                #m3u8-downloader-pro-container .m3u8-task-tools { gap:5px; margin:0 0 8px; }
                #m3u8-downloader-pro-container .m3u8-search-toggle { width:28px; height:28px; flex:0 0 28px; border-radius:8px; }
                #m3u8-downloader-pro-container #m3u8-history-search { min-width:120px; height:28px; padding:0 9px; font-size:10.5px; border-radius:8px; }
                #m3u8-downloader-pro-container .m3u8-check-all { height:28px; padding:0 7px; border-radius:8px; font-size:10px; }
                #m3u8-downloader-pro-container .m3u8-quiet-btn { height:28px; padding:0 8px; border-radius:8px; font-size:10px; }
                #m3u8-downloader-pro-container .m3u8-select-all-btn, #m3u8-downloader-pro-container .m3u8-danger-quiet-btn { min-width:58px; }

                /* Compact task records */
                #m3u8-downloader-pro-container .m3u8-task-card { gap:7px; padding:9px 10px; border-radius:13px; }
                #m3u8-downloader-pro-container .m3u8-task-head { gap:8px; }
                #m3u8-downloader-pro-container .m3u8-task-select { width:13px; height:13px; margin-top:2px; }
                #m3u8-downloader-pro-container .m3u8-task-title { font-size:11.5px; line-height:1.4; -webkit-line-clamp:2; }
                #m3u8-downloader-pro-container .m3u8-task-meta { gap:6px; margin-top:4px; font-size:10px; line-height:1.4; }
                #m3u8-downloader-pro-container .m3u8-status-pill { display:inline-flex; align-items:center; gap:4px; font-weight:650; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-status-pill i { width:5px; height:5px; flex:none; border-radius:50%; background:currentColor; box-shadow:0 0 6px currentColor; }
                #m3u8-downloader-pro-container .m3u8-task-target { margin-top:3px; color:#8b9ab3; font-size:9.5px; line-height:1.4; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-task-date { color:#71809a; font-size:9.5px; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-progress { gap:4px; }
                #m3u8-downloader-pro-container .m3u8-progress-track { height:5px; }
                #m3u8-downloader-pro-container .m3u8-progress-info { font-size:9.5px; gap:6px; }
                #m3u8-downloader-pro-container .m3u8-task-note { font-size:10px; line-height:1.45; }
                #m3u8-downloader-pro-container .m3u8-task-actions { justify-content:flex-end; gap:6px; }
                #m3u8-downloader-pro-container .m3u8-task-actions button, #m3u8-downloader-pro-container .m3u8-backend-file { flex:0 1 auto; min-width:64px; padding:5px 10px; border-radius:8px; font-size:10.5px; }
                #m3u8-downloader-pro-container .m3u8-empty { min-height:88px; padding:12px 10px; border-radius:12px; }
                #m3u8-downloader-pro-container .m3u8-empty.compact { min-height:74px; }
                #m3u8-downloader-pro-container .m3u8-empty > span { width:30px; height:30px; margin-bottom:1px; border-radius:10px; font-size:16px; }
                #m3u8-downloader-pro-container .m3u8-empty strong { font-size:11px; }
                #m3u8-downloader-pro-container .m3u8-empty small { font-size:9.5px; }
                #m3u8-downloader-pro-container .m3u8-footer { padding:8px 14px; font-size:9.5px; }
                #m3u8-downloader-pro-container .m3u8-footer i.off { background:#64748b; box-shadow:none; }

                /* Compact settings */
                #m3u8-downloader-pro-container .m3u8-settings-head { padding:12px 14px; }
                #m3u8-downloader-pro-container .m3u8-settings-body { padding:12px 14px 14px; gap:10px; }
                #m3u8-downloader-pro-container .m3u8-settings-card { gap:7px; padding:11px; border-radius:13px; }
                #m3u8-downloader-pro-container .m3u8-settings-card-title { font-size:12px; }
                #m3u8-downloader-pro-container .m3u8-settings-hint { font-size:9.5px; line-height:1.5; }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"], #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"] { padding:7px 9px; border-radius:9px; font-size:11px; }
                #m3u8-downloader-pro-container #m3u8-backend-login-btn { padding:7px 11px; font-size:11px; border-radius:9px; }
                #m3u8-downloader-pro-container #m3u8-save-settings-btn { padding:9px 12px; font-size:11.5px; border-radius:10px; }
                #m3u8-downloader-pro-container .m3u8-settings-field { display:flex; flex-direction:column; gap:4px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-settings-field[hidden] { display:none !important; }
                #m3u8-downloader-pro-container .m3u8-settings-field > label { color:#cbd5e1; font-size:10.5px; font-weight:650; }
                #m3u8-downloader-pro-container .m3u8-settings-field > small { color:#7f8ea8; font-size:9.5px; line-height:1.45; }
                #m3u8-downloader-pro-container .m3u8-settings-toggle { display:flex; align-items:center; justify-content:space-between; gap:12px; }
                #m3u8-downloader-pro-container .m3u8-settings-toggle-text { min-width:0; display:flex; flex-direction:column; gap:4px; }
                #m3u8-downloader-pro-container .m3u8-settings-toggle-text > label { display:block; color:#cbd5e1; font-size:10.5px; font-weight:650; cursor:pointer; }
                #m3u8-downloader-pro-container .m3u8-settings-toggle-text > small { display:block; color:#7f8ea8; font-size:9.5px; line-height:1.45; }
                #m3u8-downloader-pro-container .m3u8-settings-row .m3u8-settings-field { flex:1; }
                #m3u8-downloader-pro-container #m3u8-settings-panel select { width:100%; padding:7px 9px; border:1px solid rgba(148,163,184,.18); border-radius:9px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:11px; outline:none; cursor:pointer; }
                #m3u8-downloader-pro-container #m3u8-settings-panel select:focus { border-color:rgba(129,140,248,.55); box-shadow:0 0 0 3px rgba(99,102,241,.12); }
                #m3u8-downloader-pro-container .m3u8-backend-status { display:inline-flex; align-items:center; gap:5px; min-width:0; color:#9fb0c8; font-size:10px; line-height:1.4; overflow-wrap:anywhere; }
                #m3u8-downloader-pro-container .m3u8-conn-dot { width:8px; height:8px; flex:none; border-radius:50%; background:#64748b; box-shadow:none; }
                #m3u8-downloader-pro-container .m3u8-conn-dot.on { background:#34d399; box-shadow:0 0 8px rgba(52,211,153,.75); }
                #m3u8-downloader-pro-container .m3u8-conn-dot.err { background:#f87171; box-shadow:0 0 8px rgba(248,113,113,.65); }
                @media(max-width:520px) {
                    #m3u8-downloader-pro-container .m3u8-summary { padding:5px 4px; }
                    #m3u8-downloader-pro-container .m3u8-stat { padding:4px 6px; gap:5px; }
                    #m3u8-downloader-pro-container .m3u8-stat-copy strong { font-size:13px; }
                    #m3u8-downloader-pro-container .m3u8-record-tab { padding:4px 7px; }
                    #m3u8-downloader-pro-container .m3u8-content { max-height:calc(100vh - 150px); }
                }
            `;
            (document.head || document.documentElement).appendChild(style);
            if (!document.getElementById('m3u8-pro-v684-styles')) {
                const extra = document.createElement('style');
                extra.id = 'm3u8-pro-v684-styles';
                extra.textContent = `
                    #m3u8-downloader-pro-container .m3u8-fold-group { border:1px solid rgba(148,163,184,.14); border-radius:12px; background:rgba(15,23,42,.42); overflow:hidden; margin-bottom:8px; }
                    #m3u8-downloader-pro-container .m3u8-fold-head { display:flex; align-items:center; gap:7px; flex-wrap:wrap; padding:8px 10px; cursor:pointer; user-select:none; }
                    #m3u8-downloader-pro-container .m3u8-fold-head:hover { background:rgba(129,140,248,.08); }
                    #m3u8-downloader-pro-container .m3u8-fold-arrow { flex:none; width:14px; color:#8c9ab3; font-size:12px; transition:transform .15s ease; }
                    #m3u8-downloader-pro-container .m3u8-fold-select { flex:none; width:14px; height:14px; margin:0 1px 0 0; accent-color:var(--ark-accent); cursor:pointer; }
                    #m3u8-downloader-pro-container .m3u8-fold-group.open .m3u8-fold-arrow { transform:rotate(90deg); }
                    #m3u8-downloader-pro-container .m3u8-fold-name { font-size:11.5px; font-weight:700; color:#c7d2fe; word-break:break-word; min-width:0; }
                    #m3u8-downloader-pro-container .m3u8-fold-latest { display:inline-flex; align-items:center; gap:5px; flex-wrap:wrap; flex:1 1 170px; min-width:0; padding-left:7px; border-left:1px dashed rgba(148,163,184,.18); color:#8c9ab3; font-size:9.5px; line-height:1.5; }
                    #m3u8-downloader-pro-container .m3u8-fold-tag { white-space:nowrap; }
                    #m3u8-downloader-pro-container .m3u8-fold-latest b { max-width:180px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:#dbe5f5; font-weight:600; }
                    #m3u8-downloader-pro-container .m3u8-fold-time { white-space:nowrap; }
                    #m3u8-downloader-pro-container .m3u8-fold-count { font-size:9.5px; color:#7f8da6; white-space:nowrap; }
                    #m3u8-downloader-pro-container .m3u8-fold-body { border-top:1px solid rgba(148,163,184,.1); padding:8px; display:flex; flex-direction:column; gap:7px; background:rgba(2,6,16,.22); }
                    #m3u8-downloader-pro-container .m3u8-fold-body[hidden] { display:none; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row { display:flex; gap:6px; align-items:center; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings select { flex:1; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings input[type="number"] { flex:0 0 64px; width:64px; padding:7px 6px; border:1px solid rgba(148,163,184,.18); border-radius:9px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:11px; text-align:center; outline:none; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings input[type="number"]:focus { border-color:rgba(129,140,248,.55); box-shadow:0 0 0 3px rgba(99,102,241,.12); }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings input:disabled, #m3u8-downloader-pro-container #m3u8-record-cleanup-settings button:disabled { opacity:.45; cursor:not-allowed; }
                    #m3u8-downloader-pro-container .m3u8-retention-presets { display:flex; gap:5px; flex-wrap:wrap; }
                    #m3u8-downloader-pro-container .m3u8-retention-presets button { padding:2px 8px; border:1px solid rgba(148,163,184,.2); border-radius:999px; background:rgba(255,255,255,.04); color:#9fb0c8; font-size:9.5px; cursor:pointer; line-height:1.6; }
                    #m3u8-downloader-pro-container .m3u8-retention-presets button:hover { border-color:rgba(129,140,248,.5); color:#c7d2fe; }
                    #m3u8-downloader-pro-container .m3u8-retention-presets button.on { border-color:rgba(129,140,248,.6); background:rgba(99,102,241,.18); color:#e0e7ff; }
                    #m3u8-downloader-pro-container #setting-backend-retention-status.ok { color:#6ee7b7; }
                    #m3u8-downloader-pro-container #setting-backend-retention-status.warn { color:#fbbf24; }
                    @media(max-width:560px) {
                        #m3u8-downloader-pro-container .m3u8-fold-latest { flex-basis:100%; padding-left:0; border-left:0; }
                        #m3u8-downloader-pro-container .m3u8-fold-latest b { max-width:150px; }
                    }
                `;
                (document.head || document.documentElement).appendChild(extra);
            }
        }

        createSettingsPanel() {
            if (!document.getElementById('m3u8-settings-v689-style')) {
                const style = document.createElement('style');
                style.id = 'm3u8-settings-v689-style';
                style.textContent = `
                    #m3u8-downloader-pro-container #m3u8-settings-panel {
                        position:absolute; inset:0; z-index:10; display:none; flex-direction:column; overflow:hidden; border-radius:24px;
                        background:radial-gradient(circle at 10% 0%,rgba(99,102,241,.22),transparent 42%),radial-gradient(circle at 100% 8%,rgba(14,165,233,.12),transparent 38%),linear-gradient(180deg,#0f172a 0%,#080f1d 100%) !important;
                        color:#e8edf7;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel * { box-sizing:border-box; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-head {
                        display:flex; align-items:center; justify-content:space-between; gap:12px; padding:15px 17px 14px; flex:none;
                        border-bottom:1px solid rgba(148,163,184,.12);
                        background:linear-gradient(120deg,rgba(30,41,59,.72),rgba(15,23,42,.38));
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title { display:flex; align-items:center; gap:11px; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-ico {
                        width:38px; height:38px; display:grid; place-items:center; flex:none; border-radius:12px; color:#fff;
                        background:linear-gradient(145deg,#818cf8,#6366f1 55%,#7c3aed);
                        box-shadow:0 8px 20px rgba(79,70,229,.34),inset 0 1px 0 rgba(255,255,255,.32);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title b { display:block; color:#f8fafc; font-size:14.5px; font-weight:800; line-height:1.2; letter-spacing:.15px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title small { display:block; margin-top:4px; color:#8b9ab4; font-size:10px; line-height:1.3; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-shell { flex:1; min-height:0; display:flex; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav {
                        flex:none; width:130px; display:flex; flex-direction:column; gap:6px; padding:12px 9px;
                        border-right:1px solid rgba(148,163,184,.11); background:rgba(6,10,20,.42);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn {
                        all:unset; box-sizing:border-box; position:relative; display:flex; align-items:center; gap:7px; width:100%;
                        padding:9px 13px 9px 9px; border:1px solid transparent; border-radius:11px; cursor:pointer; color:#9fb0c8;
                        font-family:inherit; transition:background .15s,border-color .15s,color .15s;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn:hover { background:rgba(255,255,255,.045); color:#dbe5f5; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active {
                        color:#eef2ff; border-color:rgba(129,140,248,.38);
                        background:linear-gradient(135deg,rgba(99,102,241,.3),rgba(79,70,229,.16));
                        box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 6px 16px rgba(15,23,42,.26);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active::before {
                        content:''; position:absolute; left:-9px; top:50%; width:3px; height:22px; margin-top:-11px; border-radius:0 4px 4px 0;
                        background:linear-gradient(180deg,#a5b4fc,#818cf8); box-shadow:0 0 10px rgba(129,140,248,.7);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-ico {
                        width:25px; height:25px; flex:none; display:grid; place-items:center; border-radius:8px;
                        background:rgba(148,163,184,.1); color:#aebbd0; transition:background .15s,color .15s;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-ico { background:rgba(129,140,248,.28); color:#e0e7ff; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy { min-width:0; display:flex; flex-direction:column; gap:2px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy b { font-size:10.5px; font-weight:700; line-height:1.25; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:76px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy small { font-size:8.5px; line-height:1.25; color:#75849e; white-space:nowrap; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-copy small { color:#a9b6d4; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-dot {
                        position:absolute; top:6px; right:6px; width:6px; height:6px; border-radius:50%; background:#64748b;
                        box-shadow:0 0 0 2px rgba(8,12,24,.7);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-dot.on { background:#34d399; box-shadow:0 0 8px rgba(52,211,153,.8),0 0 0 2px rgba(8,12,24,.7); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-dot.err { background:#f87171; box-shadow:0 0 8px rgba(248,113,113,.7),0 0 0 2px rgba(8,12,24,.7); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main {
                        flex:1; min-width:0; min-height:0; overflow-y:auto; padding:13px 14px 14px;
                        scrollbar-width:thin; scrollbar-color:#36435d transparent;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main::-webkit-scrollbar { width:6px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main::-webkit-scrollbar-thumb { border-radius:999px; background:#36435d; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-page { display:flex; flex-direction:column; gap:10px; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-page[hidden] { display:none !important; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card {
                        display:flex; flex-direction:column; gap:9px; padding:13px; border:1px solid rgba(148,163,184,.16); border-radius:15px;
                        background:linear-gradient(155deg,rgba(30,41,59,.72),rgba(10,16,32,.86));
                        box-shadow:0 10px 26px rgba(0,0,0,.16),inset 0 1px 0 rgba(255,255,255,.04);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-head { display:flex; align-items:center; gap:9px; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-copy { min-width:0; flex:1; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico {
                        width:32px; height:32px; display:grid; place-items:center; flex:none; border-radius:10px;
                        border:1px solid rgba(129,140,248,.2); background:rgba(99,102,241,.13); color:#a5b4fc;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.local { border-color:rgba(245,158,11,.26); background:rgba(245,158,11,.13); color:#fbbf24; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.record { border-color:rgba(52,211,153,.24); background:rgba(52,211,153,.12); color:#6ee7b7; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.backend { border-color:rgba(56,189,248,.26); background:rgba(56,189,248,.12); color:#7dd3fc; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-title { color:#f1f5ff; font-size:12.5px; font-weight:750; line-height:1.3; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-sub { margin-top:3px; color:#8391aa; font-size:9.5px; line-height:1.4; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-hint { color:#8391aa; font-size:9.5px; line-height:1.55; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field { display:flex; flex-direction:column; gap:5px; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field[hidden] { display:none !important; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field > label { color:#dbe5f5 !important; font-size:10.5px; font-weight:650; line-height:1.35; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field > small { color:#7f8ea8; font-size:9px; line-height:1.5; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field-highlight {
                        padding:9px 10px; border:1px solid rgba(129,140,248,.2); border-radius:11px; background:rgba(99,102,241,.07);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-divider { height:1px; background:rgba(148,163,184,.1); margin:1px 0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-note {
                        padding:8px 10px; border-radius:10px; background:rgba(8,12,24,.42); border:1px dashed rgba(148,163,184,.16);
                        color:#8391aa; font-size:9px; line-height:1.55;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-list { display:flex; flex-direction:column; gap:7px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row { display:flex; align-items:flex-start; gap:8px; padding:8px 9px; border-radius:10px; background:rgba(8,12,24,.38); border:1px solid rgba(148,163,184,.1); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row i { flex:none; width:6px; height:6px; margin-top:5px; border-radius:50%; background:#818cf8; box-shadow:0 0 7px rgba(129,140,248,.7); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row span { color:#93a4bf; font-size:9.5px; line-height:1.55; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row b { color:#c7d2fe; font-weight:650; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row { display:flex; align-items:center; gap:12px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row input[type="range"] { flex:1; accent-color:#818cf8; cursor:pointer; height:18px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row span {
                        width:42px; height:31px; display:grid; place-items:center; flex:none; border:1px solid rgba(129,140,248,.24); border-radius:10px;
                        background:rgba(99,102,241,.14); color:#e0e7ff; font-size:13px; font-weight:800;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-scale { display:flex; justify-content:space-between; margin:-4px 52px 0 2px; color:#6f7f99; font-size:9px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"],
                    #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"],
                    #m3u8-downloader-pro-container #m3u8-settings-panel select {
                        width:100%; padding:8px 9px; border:1px solid rgba(148,163,184,.2); border-radius:9px;
                        background:rgba(8,12,24,.72); color:#e2e8f0; font-size:11px; outline:none; font-family:inherit;
                        transition:border-color .15s,box-shadow .15s,background .15s;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:hover,
                    #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:hover,
                    #m3u8-downloader-pro-container #m3u8-settings-panel select:hover { border-color:rgba(129,140,248,.38); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:focus,
                    #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:focus,
                    #m3u8-downloader-pro-container #m3u8-settings-panel select:focus { border-color:rgba(129,140,248,.65); box-shadow:0 0 0 3px rgba(99,102,241,.14); background:rgba(8,12,24,.88); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel select { cursor:pointer; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-row { display:flex; gap:7px; align-items:center; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-row input { flex:1; min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row { align-items:stretch; flex-direction:column; gap:6px; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row select { flex:none; width:100%; }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"] {
                        flex:none; width:100%; padding:8px 10px; border:1px solid rgba(148,163,184,.2); border-radius:9px;
                        background:rgba(8,12,24,.72); color:#e2e8f0; font-size:11px; text-align:center; outline:none;
                    }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"]:focus { border-color:rgba(129,140,248,.65); box-shadow:0 0 0 3px rgba(99,102,241,.14); }
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings input:disabled,
                    #m3u8-downloader-pro-container #m3u8-record-cleanup-settings button:disabled { opacity:.45; cursor:not-allowed; }
                    #m3u8-downloader-pro-container .m3u8-retention-presets { display:flex; gap:6px; flex-wrap:wrap; margin-top:1px; }
                    #m3u8-downloader-pro-container .m3u8-retention-presets button {
                        flex:1; min-width:38px; padding:4px 8px; border:1px solid rgba(148,163,184,.2); border-radius:999px;
                        background:rgba(255,255,255,.035); color:#9fb0c8; font-size:9.5px; font-weight:600; cursor:pointer; line-height:1.4;
                        transition:border-color .15s,background .15s,color .15s;
                    }
                    #m3u8-downloader-pro-container .m3u8-retention-presets button:hover { border-color:rgba(129,140,248,.5); color:#c7d2fe; background:rgba(99,102,241,.1); }
                    #m3u8-downloader-pro-container .m3u8-retention-presets button.on { border-color:rgba(129,140,248,.65); background:rgba(99,102,241,.2); color:#e0e7ff; }
                    #m3u8-downloader-pro-container #setting-backend-retention-status.ok { color:#6ee7b7; }
                    #m3u8-downloader-pro-container #setting-backend-retention-status.warn { color:#fbbf24; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-actions { display:flex; align-items:center; gap:9px; flex-wrap:wrap; margin-top:1px; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-backend-login-btn {
                        padding:8px 13px; border:0; border-radius:10px; background:linear-gradient(135deg,#0ea5e9,#2563eb); color:#fff;
                        font-size:11px; font-weight:700; cursor:pointer; box-shadow:0 6px 16px rgba(37,99,235,.28); transition:filter .15s,transform .15s;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-backend-login-btn:hover { filter:brightness(1.08); transform:translateY(-1px); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-backend-login-btn:disabled { opacity:.55; cursor:default; transform:none; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-backend-status { display:inline-flex; align-items:center; gap:5px; min-width:0; flex:1; color:#9fb0c8; font-size:9.5px; line-height:1.45; overflow-wrap:anywhere; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-backend-status > span { min-width:0; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-foot {
                        padding:10px 14px 13px; flex:none; border-top:1px solid rgba(148,163,184,.1);
                        background:linear-gradient(180deg,rgba(8,12,24,.2),rgba(8,12,24,.72));
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-save-settings-btn {
                        width:100%; margin:0; padding:11px 14px; border:0; border-radius:12px;
                        background:linear-gradient(135deg,#6366f1,#7c3aed 60%,#8b5cf6); color:#fff; font-size:12px; font-weight:800;
                        letter-spacing:.2px; cursor:pointer; box-shadow:0 10px 24px rgba(79,70,229,.3); transition:filter .16s,transform .16s,box-shadow .16s;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-save-settings-btn:hover { filter:brightness(1.08); transform:translateY(-1px); box-shadow:0 12px 28px rgba(79,70,229,.38); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.emby { border-color:rgba(63,158,58,.32); background:rgba(63,158,58,.15); color:#86efac; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.ark { border-color:rgba(2,132,199,.36); background:rgba(2,132,199,.16); color:#7dd3fc; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch { position:relative; flex:none; display:inline-flex; width:38px; height:21px; cursor:pointer; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch input { position:absolute; inset:0; width:100%; height:100%; margin:0; opacity:0; cursor:pointer; z-index:2; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch i { position:absolute; inset:0; border-radius:999px; border:1px solid rgba(148,163,184,.24); background:rgba(148,163,184,.18); transition:background .15s,border-color .15s; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch i::after { content:''; position:absolute; top:2px; left:2px; width:15px; height:15px; border-radius:50%; background:#cbd5e1; box-shadow:0 2px 5px rgba(0,0,0,.32); transition:transform .15s,background .15s; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch input:checked + i { background:linear-gradient(135deg,#06b6d4,#6366f1); border-color:rgba(103,232,249,.65); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch input:checked + i::after { transform:translateX(17px); background:#fff; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn {
                        padding:8px 13px; border:1px solid rgba(56,189,248,.34); border-radius:10px; background:rgba(14,165,233,.14); color:#bae6fd;
                        font-family:inherit; font-size:11px; font-weight:700; cursor:pointer; transition:background .15s,border-color .15s,transform .15s;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn:hover { background:rgba(14,165,233,.24); border-color:rgba(56,189,248,.55); transform:translateY(-1px); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn:disabled { opacity:.55; cursor:default; transform:none; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status { display:inline-flex; align-items:center; min-width:0; flex:1; color:#9fb0c8; font-size:9.5px; line-height:1.45; overflow-wrap:anywhere; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status.ok { color:#6ee7b7; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status.err { color:#fca5a5; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-note.m3u8-match-scope-note { border-style:solid; border-color:rgba(56,189,248,.24); background:rgba(14,165,233,.08); color:#9cc9e8; }
                    #m3u8-downloader-pro-container .m3u8-res-badge {
                        display:inline-flex; align-items:center; justify-content:center; padding:1px 6px; border-radius:999px;
                        border:1px solid rgba(129,140,248,.35); background:rgba(99,102,241,.16); color:#c7d2fe;
                        font-size:9.5px; font-weight:750; line-height:1.55; white-space:nowrap;
                    }
                    @media(max-width:520px) {
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-head { padding:12px 13px 11px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav { width:112px; padding:10px 7px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn { gap:6px; padding:8px 6px 8px 8px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy b { font-size:10px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy small { font-size:8px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main { padding:10px 10px 11px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card { padding:11px; gap:8px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-foot { padding:9px 11px 11px; }
                    }
                `;
                (document.head || document.documentElement).appendChild(style);
            }
            this.settingsPanel = document.createElement('div');
            this.settingsPanel.id = 'm3u8-settings-panel';
            this.settingsPanel.innerHTML = `
                <div class="m3u8-settings-head">
                    <div class="m3u8-settings-title">
                        <span class="m3u8-settings-ico"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"></circle><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.8 1l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.8-1l-1.7.7-1.4-2.4 1.4-1.1a7 7 0 0 1 0-2l-1.4-1.1 1.4-2.4 1.7.7a8 8 0 0 1 1.8-1l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.8 1l1.7-.7 1.4 2.4-1.4 1.1a7 7 0 0 1 0 2z" transform="translate(-1 -1) scale(1.08)"></path></svg></span>
                        <div><b>设置中心</b><small>ARK视频下载器 v0.14 · 下载 · 匹配 · 后端</small></div>
                    </div>
                    <button id="m3u8-close-settings-btn" class="m3u8-icon-btn" aria-label="关闭设置"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="m6 6 12 12M18 6 6 18"></path></svg></button>
                </div>
                <div class="m3u8-settings-shell">
                    <aside class="m3u8-settings-nav" role="tablist" aria-label="设置分类">
                        <button type="button" class="m3u8-settings-nav-btn is-active" data-settings-tab="download" role="tab" aria-selected="true">
                            <span class="m3u8-settings-nav-ico"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10m-4-4 4 4 4-4"></path><path d="M5 19h14"></path></svg></span>
                            <span class="m3u8-settings-nav-copy"><b>下载与发送</b><small>并发与推送</small></span>
                        </button>
                        <button type="button" class="m3u8-settings-nav-btn" data-settings-tab="records" role="tab" aria-selected="false">
                            <span class="m3u8-settings-nav-ico"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.5h14M5 12h14M5 17.5h9"></path><circle cx="18.5" cy="17.5" r="1.2" fill="currentColor" stroke="none"></circle></svg></span>
                            <span class="m3u8-settings-nav-copy"><b>记录与清理</b><small>默认与保留</small></span>
                        </button>
                        <button type="button" class="m3u8-settings-nav-btn" data-settings-tab="emby" role="tab" aria-selected="false">
                            <span class="m3u8-settings-nav-ico"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="4"></rect><path d="m10 9 5 3-5 3z" fill="currentColor" stroke="none"></path></svg></span>
                            <span class="m3u8-settings-nav-copy"><b>Emby 匹配</b><small>标题检索</small></span>
                            <i class="m3u8-settings-nav-dot" id="m3u8-settings-emby-dot"></i>
                        </button>
                        <button type="button" class="m3u8-settings-nav-btn" data-settings-tab="ark" role="tab" aria-selected="false">
                            <span class="m3u8-settings-nav-ico"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.5h9.6a4.2 4.2 0 0 0 .8-8.3 6 6 0 0 0-11.5 1.6 3.6 3.6 0 0 0 1.1 6.7z"></path><path d="m12 10 3 3-3 3" fill="none"></path></svg></span>
                            <span class="m3u8-settings-nav-copy"><b>Ark 匹配</b><small>标题检索</small></span>
                            <i class="m3u8-settings-nav-dot" id="m3u8-settings-ark-dot"></i>
                        </button>
                        <button type="button" class="m3u8-settings-nav-btn" data-settings-tab="backend" role="tab" aria-selected="false">
                            <span class="m3u8-settings-nav-ico"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.5h9.6a4.2 4.2 0 0 0 .8-8.3 6 6 0 0 0-11.5 1.6 3.6 3.6 0 0 0 1.1 6.7z"></path></svg></span>
                            <span class="m3u8-settings-nav-copy"><b>后端连接</b><small>Ark-push</small></span>
                            <i class="m3u8-settings-nav-dot" id="m3u8-settings-backend-dot"></i>
                        </button>
                    </aside>
                    <div class="m3u8-settings-main">
                        <section class="m3u8-settings-page" data-settings-page="download">
                            <div class="m3u8-settings-card m3u8-theme-card">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico theme"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 3.5v17"></path><path d="M12 8.2a3.8 3.8 0 0 1 0 7.6z" fill="currentColor" stroke="none"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">外观主题</div><div class="m3u8-settings-card-sub">切换面板、设置中心、弹窗与磁吸条配色；跟随系统会随系统深浅色自动切换</div></div>
                                </div>
                                <div class="m3u8-theme-options" role="radiogroup" aria-label="外观主题">
                                    <button type="button" class="m3u8-theme-option" data-theme-value="system" role="radio" aria-checked="false">
                                        <span class="m3u8-theme-ico"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="4.5" width="17" height="12" rx="2.5"></rect><path d="M8.5 20h7M12 16.5V20"></path></svg></span>
                                        <span class="m3u8-theme-copy"><b>跟随系统</b><small>自动切换白色 / 黑色</small></span>
                                    </button>
                                    <button type="button" class="m3u8-theme-option" data-theme-value="light" role="radio" aria-checked="false">
                                        <span class="m3u8-theme-ico"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4.1"></circle><path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5 7 7M17 17l1.5 1.5M18.5 5.5 17 7M7 17l-1.5 1.5"></path></svg></span>
                                        <span class="m3u8-theme-copy"><b>白色</b><small>明亮清爽的浅色主题</small></span>
                                    </button>
                                    <button type="button" class="m3u8-theme-option" data-theme-value="dark" role="radio" aria-checked="false">
                                        <span class="m3u8-theme-ico"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M20 14.2A8.2 8.2 0 1 1 9.8 4a6.6 6.6 0 0 0 10.2 10.2z"></path></svg></span>
                                        <span class="m3u8-theme-copy"><b>黑色</b><small>石墨黑 + 可选主色</small></span>
                                    </button>
                                </div>
                                <div class="m3u8-appearance-extra">
                                    <div class="m3u8-appearance-block">
                                        <div class="m3u8-appearance-label"><span>悬浮球颜色</span><small>两个悬浮球独立配色，保存后立即生效</small></div>
                                        <div class="m3u8-float-colors">
                                            <label class="m3u8-float-color-field" for="setting-float-color">
                                                <span class="m3u8-float-color-dot" id="m3u8-float-main-dot"></span>
                                                <span class="m3u8-float-color-copy"><b>视频下载悬浮球</b><small>发现视频或本地下载时显示</small></span>
                                                <input type="color" id="setting-float-color" value="#f43f5e" aria-label="视频下载悬浮球颜色">
                                            </label>
                                            <label class="m3u8-float-color-field" for="setting-sub-float-color">
                                                <span class="m3u8-float-color-dot" id="m3u8-float-sub-dot"></span>
                                                <span class="m3u8-float-color-copy"><b>订阅悬浮球</b><small>作者主页订阅入口</small></span>
                                                <input type="color" id="setting-sub-float-color" value="#f59e0b" aria-label="订阅悬浮球颜色">
                                            </label>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            <div class="m3u8-settings-card" id="m3u8-player-settings">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.6"></circle><path d="M10 8.4 15.6 12 10 15.6z" fill="currentColor" stroke="none"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">播放设置</div><div class="m3u8-settings-card-sub">点击「播放」时的播放方式，可选内置悬浮窗、PotPlayer 或系统默认播放器</div></div>
                                </div>
                                <div class="m3u8-settings-field">
                                    <label for="setting-external-player">播放器</label>
                                    <select id="setting-external-player" autocomplete="off">
                                        <option value="builtin">内置悬浮播放窗（默认）</option>
                                        <option value="potplayer">PotPlayer（外部播放器）</option>
                                        <option value="system">系统默认播放器</option>
                                    </select>
                                </div>
                                <div class="m3u8-settings-field">
                                    <label for="setting-player-volume">悬浮播放器默认音量</label>
                                    <div class="m3u8-range-row">
                                        <input type="range" id="setting-player-volume" min="0" max="100" step="1" value="100">
                                        <span id="setting-player-volume-val">100</span>
                                    </div>
                                    <div class="m3u8-settings-scale"><span>0</span><span>打开播放器时的音量</span><span>100</span></div>
                                </div>
                                <div class="m3u8-settings-field">
                                    <div class="m3u8-settings-toggle">
                                        <div class="m3u8-settings-toggle-text">
                                            <label for="setting-player-muted">默认静音播放</label>
                                            <small>开启后打开悬浮播放器默认静音；关闭则按上面的默认音量直接出声</small>
                                        </div>
                                        <label class="m3u8-switch" title="默认静音播放"><input type="checkbox" id="setting-player-muted" checked><i></i></label>
                                    </div>
                                </div>
                            </div>
                            <div class="m3u8-settings-card" id="m3u8-quality-settings">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 17.5V9.2l4.6-3.6v4l4.6-4v4.2L18 5.5v12z"></path><path d="M4 20h16"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">检测分辨率</div><div class="m3u8-settings-card-sub">多清晰度视频默认检测并显示哪些分辨率</div></div>
                                </div>
                                <div class="m3u8-settings-field">
                                    <div class="m3u8-quality-modes" role="radiogroup" aria-label="检测分辨率">
                                        <button type="button" class="m3u8-quality-mode on" data-quality-mode="all" role="radio" aria-checked="true">全部分辨率</button>
                                        <button type="button" class="m3u8-quality-mode" data-quality-mode="highest" role="radio" aria-checked="false">仅最高分辨率</button>
                                        <button type="button" class="m3u8-quality-mode" data-quality-mode="custom" role="radio" aria-checked="false">自定义</button>
                                    </div>
                                    <div class="m3u8-quality-checks" id="m3u8-quality-checks" hidden>
                                        <label class="m3u8-quality-check"><input type="checkbox" value="2160P" checked><span>4K</span></label>
                                        <label class="m3u8-quality-check"><input type="checkbox" value="1440P"><span>2K</span></label>
                                        <label class="m3u8-quality-check"><input type="checkbox" value="1080P" checked><span>1080P</span></label>
                                        <label class="m3u8-quality-check"><input type="checkbox" value="720P" checked><span>720P</span></label>
                                        <label class="m3u8-quality-check"><input type="checkbox" value="480P" checked><span>480P</span></label>
                                        <label class="m3u8-quality-check"><input type="checkbox" value="360P" checked><span>360P 及以下</span></label>
                                    </div>
                                </div>
                            </div>
                            <div class="m3u8-settings-card">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico local"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2.8 4.5 13.2h6L10.5 21.2 19.5 10.5h-6.2z"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">本地下载</div><div class="m3u8-settings-card-sub">同时进行的分片下载任务数量</div></div>
                                </div>
                                <div class="m3u8-range-row">
                                    <input type="range" id="setting-concurrent" min="1" max="32" value="8">
                                    <span id="setting-concurrent-val">8</span>
                                </div>
                                <div class="m3u8-settings-scale"><span>1</span><span>并发数</span><span>32</span></div>
                            </div>
                            <div class="m3u8-settings-card">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19H7a4 4 0 0 1-.6-7.95A5.8 5.8 0 0 1 17.7 9.6 4.7 4.7 0 0 1 17.5 19z"></path><path d="M12 11v6m-3-3 3 3 3-3"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">推送与磁吸</div><div class="m3u8-settings-card-sub">视频悬浮条与后端保存行为说明</div></div>
                                </div>
                                <div class="m3u8-settings-info-list">
                                    <div class="m3u8-settings-info-row"><i></i><span><b>视频磁吸悬浮条：</b>单清晰度点击后选择本地下载或推送到后端；多清晰度会展开分辨率、标题和时长列表。</span></div>
                                    <div class="m3u8-settings-info-row"><i></i><span><b>固定到上次推送文件夹：</b>按作者记忆；切换作者后自动取消，需要先选择一次保存目录。</span></div>
                                    <div class="m3u8-settings-info-row"><i></i><span><b>下载记录：</b>卡片旁会显示视频分辨率与时长，支持全部、折叠、进行中、已完成和失败筛选。</span></div>
                                </div>
                            </div>
                        </section>
                        <section class="m3u8-settings-page" data-settings-page="records" hidden>
                            <div class="m3u8-settings-card" id="m3u8-record-cleanup-settings">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico record"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M5 6.5h14M5 12h14M5 17.5h9"></path><circle cx="18.5" cy="17.5" r="1.2" fill="currentColor" stroke="none"></circle></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">下载记录</div><div class="m3u8-settings-card-sub">默认显示、折叠视图与自动清理</div></div>
                                </div>
                                <div class="m3u8-settings-field m3u8-settings-field-highlight">
                                    <label for="setting-default-record-tab">默认显示下载记录</label>
                                    <select id="setting-default-record-tab" autocomplete="off">
                                        <option value="local">优先显示本地下载记录</option>
                                        <option value="backend">优先显示后端下载记录</option>
                                    </select>
                                    <small>打开面板时默认选中的记录页；后端未连接成功时自动显示本地记录</small>
                                </div>
                                <div class="m3u8-settings-divider"></div>
                                <div class="m3u8-settings-grid2">
                                <div class="m3u8-settings-field">
                                    <label for="setting-local-retention-mode">本地下载记录清理</label>
                                    <div class="m3u8-settings-row">
                                        <select id="setting-local-retention-mode" autocomplete="off">
                                            <option value="global">全局：全部本地记录合计保留最近 N 条</option>
                                            <option value="per_user">按用户：每个作者最多保留最近 N 条</option>
                                            <option value="off">不自动清理</option>
                                        </select>
                                        <input type="number" id="setting-local-retention-limit" min="1" max="1000" step="1" value="50" aria-label="本地下载记录保留条数">
                                    </div>
                                    <div class="m3u8-retention-presets" data-retention-scope="local" aria-label="本地记录快捷保留条数">
                                        <button type="button" data-retention-preset="20">20</button>
                                        <button type="button" data-retention-preset="50">50</button>
                                        <button type="button" data-retention-preset="100">100</button>
                                        <button type="button" data-retention-preset="200">200</button>
                                    </div>
                                </div>
                                <div class="m3u8-settings-field">
                                    <label for="setting-backend-retention-mode">后端 M3U8 记录清理</label>
                                    <div class="m3u8-settings-row">
                                        <select id="setting-backend-retention-mode" autocomplete="off">
                                            <option value="global">全局：全部记录合计保留最近 N 条</option>
                                            <option value="per_user">按用户：每个作者分别保留最近 N 条</option>
                                            <option value="off">不自动清理</option>
                                        </select>
                                        <input type="number" id="setting-backend-retention-limit" min="1" max="1000" step="1" value="50" aria-label="后端 M3U8 记录保留条数">
                                    </div>
                                    <div class="m3u8-retention-presets" data-retention-scope="backend" aria-label="后端记录快捷保留条数">
                                        <button type="button" data-retention-preset="20">20</button>
                                        <button type="button" data-retention-preset="50">50</button>
                                        <button type="button" data-retention-preset="100">100</button>
                                        <button type="button" data-retention-preset="200">200</button>
                                    </div>
                                    <small id="setting-backend-retention-status">连接 Ark-push 后端后读取当前清理设置并随“保存设置”一起保存。</small>
                                </div>
                                </div>
                                <div class="m3u8-settings-card-note">超过保留条数的旧已完成记录会自动清理，不会删除已保存的视频文件。</div>
                            </div>
                        </section>
                        <section class="m3u8-settings-page" data-settings-page="emby" hidden>
                            <div class="m3u8-settings-card" id="m3u8-emby-settings">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico emby"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="4"></rect><path d="m10 9 5 3-5 3z" fill="currentColor" stroke="none"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">Emby 标题匹配</div><div class="m3u8-settings-card-sub">按作品标题匹配 Emby 中已下载的媒体</div></div>
                                    <label class="m3u8-switch" title="启用 Emby 匹配"><input type="checkbox" id="setting-emby-enabled"><i></i></label>
                                </div>
                                <div class="m3u8-settings-grid2">
                                <div class="m3u8-settings-field">
                                    <label for="setting-emby-url">Emby 访问地址</label>
                                    <small>如 http://192.168.1.10:8096，自动尝试 /emby</small>
                                    <input type="text" id="setting-emby-url" placeholder="http://192.168.1.10:8096" autocomplete="off">
                                </div>
                                <div class="m3u8-settings-field">
                                    <label for="setting-emby-auth">认证方式</label>
                                    <small>API Key 或用户名 + 密码</small>
                                    <select id="setting-emby-auth" autocomplete="off">
                                        <option value="apikey">API Key</option>
                                        <option value="password">用户名 + 密码</option>
                                    </select>
                                </div>
                                </div>
                                <div id="setting-emby-apikey-group" class="m3u8-settings-field">
                                    <label for="setting-emby-token">API Key</label>
                                    <small>Emby 后台 → 高级 → API 密钥</small>
                                    <input type="password" id="setting-emby-token" placeholder="粘贴 Emby API Key" autocomplete="off">
                                </div>
                                <div id="setting-emby-password-group" class="m3u8-settings-field" hidden>
                                    <div class="m3u8-settings-row">
                                        <div class="m3u8-settings-field">
                                            <label for="setting-emby-user">用户名</label>
                                            <input type="text" id="setting-emby-user" placeholder="admin" autocomplete="off">
                                        </div>
                                        <div class="m3u8-settings-field">
                                            <label for="setting-emby-pass">密码</label>
                                            <input type="password" id="setting-emby-pass" placeholder="Emby 密码" autocomplete="off">
                                        </div>
                                    </div>
                                </div>
                                <div class="m3u8-settings-actions">
                                    <button type="button" id="m3u8-emby-test-btn" class="m3u8-settings-test-btn">测试连接</button>
                                    <span id="m3u8-emby-status" class="m3u8-settings-test-status">未测试</span>
                                </div>
                                <div class="m3u8-settings-card-note m3u8-match-scope-note">检索范围（与后端自动匹配文件夹搜索范围锁定）：读取中…</div>
                                <div class="m3u8-settings-card-note">匹配规则：使用当前作品标题在 Emby 媒体库中做标题相似匹配（自动忽略标题末尾的站点后缀词，如「_海角网」「在线观看」「完整版」等，并允许长标题只比媒体库标题多一小段尾缀时按 0.9 分命中）；找到已下载项目后，在「发现的媒体」和磁吸弹窗显示 Emby 匹配徽标，点击可查看并打开。</div>
                            </div>
                        </section>
                        <section class="m3u8-settings-page" data-settings-page="ark" hidden>
                            <div class="m3u8-settings-card" id="m3u8-ark-settings">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico ark"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.5h9.6a4.2 4.2 0 0 0 .8-8.3 6 6 0 0 0-11.5 1.6 3.6 3.6 0 0 0 1.1 6.7z"></path><path d="m12 10 3 3-3 3"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">Ark 标题匹配</div><div class="m3u8-settings-card-sub">按作品标题匹配 Ark-push 中已下载的视频</div></div>
                                    <label class="m3u8-switch" title="启用 Ark 匹配"><input type="checkbox" id="setting-ark-enabled" checked><i></i></label>
                                </div>
                                <div class="m3u8-settings-card m3u8-ark-conn-card">
                                    <div class="m3u8-settings-card-head">
                                        <span class="m3u8-settings-card-ico backend"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.5h9.6a4.2 4.2 0 0 0 .8-8.3 6 6 0 0 0-11.5 1.6 3.6 3.6 0 0 0 1.1 6.7z"></path></svg></span>
                                        <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">复用 Ark-push 后端连接</div><div class="m3u8-settings-card-sub">Ark 匹配与「后端连接」是同一个容器，只需登录一次</div></div>
                                    </div>
                                    <div class="m3u8-ark-backend-state" id="m3u8-ark-backend-state">未连接后端</div>
                                    <div class="m3u8-settings-actions">
                                        <button type="button" id="m3u8-ark-go-backend" class="m3u8-settings-test-btn">前往后端连接</button>
                                        <button type="button" id="m3u8-ark-test-btn" class="m3u8-settings-test-btn">测试 Ark 接口</button>
                                    </div>
                                    <span id="m3u8-ark-status" class="m3u8-settings-test-status">未测试</span>
                                </div>
                                <div class="m3u8-settings-card-note m3u8-match-scope-note">检索范围（与后端自动匹配文件夹搜索范围锁定）：读取中…</div>
                                <div class="m3u8-settings-card-note">匹配规则：使用当前作品标题在 Ark 文件索引中做标题全等匹配（忽略标题末尾站点后缀）；索引没有命中时，自动对网盘引擎账号（account_id &gt; 0）做限频实时搜索兜底，对 115 网页 Cookie 直连则先按标题首词实时发现演员目录、再进入目录实时列目录匹配，并把目录写回文件索引；固定匹配范围（卷搜索）未命中时会自动跨范围再查一次；直接复用「后端连接」的 Ark-push 地址与登录状态。命中后显示 Ark 匹配徽标，点击可播放或打开所在目录。</div>
                            </div>
                        </section>
                        <section class="m3u8-settings-page" data-settings-page="backend" hidden>
                            <div class="m3u8-settings-card" id="m3u8-backend-settings">
                                <div class="m3u8-settings-card-head">
                                    <span class="m3u8-settings-card-ico backend"><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.5h9.6a4.2 4.2 0 0 0 .8-8.3 6 6 0 0 0-11.5 1.6 3.6 3.6 0 0 0 1.1 6.7z"></path></svg></span>
                                    <div class="m3u8-settings-card-copy"><div class="m3u8-settings-card-title">Ark-push 后端连接</div><div class="m3u8-settings-card-sub">连接成功后才能使用后端推送与后端下载记录</div></div>
                                </div>
                                <div class="m3u8-settings-field">
                                    <label for="setting-backend-url">访问地址</label>
                                    <small>含协议和端口，例如 http://192.168.1.10:5866</small>
                                    <input type="text" id="setting-backend-url" placeholder="http://192.168.1.10:5866" autocomplete="off">
                                </div>
                                <div class="m3u8-settings-field">
                                    <label for="setting-backend-auth">认证方式</label>
                                    <small>API Key 更简单；用户名密码会调用登录接口换取令牌</small>
                                    <select id="setting-backend-auth" autocomplete="off">
                                        <option value="apikey">API Key</option>
                                        <option value="password">用户名 + 密码</option>
                                    </select>
                                </div>
                                <div id="setting-backend-apikey-group" class="m3u8-settings-field">
                                    <label for="setting-backend-apikey">API Key</label>
                                    <small>Ark-push 后台 → 设置 → 账号与安全 → API Key</small>
                                    <input type="password" id="setting-backend-apikey" placeholder="粘贴 API Key" autocomplete="off">
                                </div>
                                <div id="setting-backend-password-group" class="m3u8-settings-field" hidden>
                                    <div class="m3u8-settings-row">
                                        <div class="m3u8-settings-field">
                                            <label for="setting-backend-user">账号</label>
                                            <input type="text" id="setting-backend-user" placeholder="默认 admin" autocomplete="off">
                                        </div>
                                        <div class="m3u8-settings-field">
                                            <label for="setting-backend-pass">密码</label>
                                            <input type="password" id="setting-backend-pass" placeholder="后端登录密码" autocomplete="off">
                                        </div>
                                    </div>
                                </div>
                                <div class="m3u8-settings-actions">
                                    <button type="button" id="m3u8-backend-login-btn">保存并连接</button>
                                    <span id="m3u8-backend-status" class="m3u8-backend-status"><i class="m3u8-conn-dot"></i><span>未连接</span></span>
                                </div>
                            </div>
                        </section>
                    </div>
                </div>
                <div class="m3u8-settings-foot">
                    <button id="m3u8-save-settings-btn" type="button">保存设置</button>
                </div>
            `;
            this.panel.appendChild(this.settingsPanel);
            this.bindSettingsEvents();
            this.setSettingsTab(this.settingsTab || 'download');
        }

        setSettingsTab(tab) {
            const next = ['download', 'records', 'emby', 'ark', 'backend'].includes(tab) ? tab : 'download';
            this.settingsTab = next;
            if (!this.settingsPanel) return;
            this.settingsPanel.querySelectorAll('.m3u8-settings-nav-btn').forEach(btn => {
                const on = btn.dataset.settingsTab === next;
                btn.classList.toggle('is-active', on);
                btn.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            this.settingsPanel.querySelectorAll('.m3u8-settings-page').forEach(page => {
                page.hidden = page.dataset.settingsPage !== next;
            });
        }

        bindEvents() {
            this.panel.querySelector('#m3u8-close-btn').addEventListener('click', () => {
                if (this.detectedVideos.size > 0 || this.currentAuthorPage()) {
                    this.hidePanel();
                } else {
                    this.hideAll();
                }
            });
            this.panel.querySelector('#m3u8-settings-btn').addEventListener('click', () => this.openSettings());
            this.panel.querySelector('#m3u8-collapse-btn').addEventListener('click', () => this.hidePanel());
            const subAddBtn = this.panel.querySelector('#m3u8-sub-add-btn');
            if (subAddBtn) subAddBtn.addEventListener('click', () => this.openSubscriptionDialog());
            const subOpenBtn = this.panel.querySelector('#m3u8-sub-open-btn');
            if (subOpenBtn) subOpenBtn.addEventListener('click', () => this.openSubscriptionDialog());

            this.panel.querySelectorAll('.m3u8-record-tab').forEach(btn => btn.addEventListener('click', () => {
                const tab = btn.dataset.recordTab;
                if (tab === 'backend' && !Backend.isConfigured()) {
                    this.showToast('请先在设置中配置后端并连接', 2500);
                    return;
                }
                this.recordTabTouched = true;
                this.recordTab = tab;
                this.syncRecordTabs();
                if (tab === 'backend') this.refreshBackendTasks();
            }));
            this.panel.querySelectorAll('.m3u8-record-filter').forEach(btn => btn.addEventListener('click', () => {
                this.recordFilter = btn.dataset.recordFilter || 'all';
                this.selectedTaskIds.clear();
                this.selectedBackendTaskIds.clear();
                this.syncRecordFilters();
                this.updateDownloads();
                this.renderBackendTasks();
            }));

            this.panel.querySelector('#m3u8-clear-finished').addEventListener('click', () => {
                if (!this.downloadManager) return;
                const finished = this.downloadManager.getDownloads().filter(d => ['completed', 'error', 'cancelled'].includes(d.status));
                if (!finished.length) { this.showToast('暂无可清理的已完成记录'); return; }
                finished.forEach(d => this.downloadManager.deleteDownload(d.id));
                this.selectedTaskIds.clear();
                this.updateDownloads();
                this.showToast(`已清理 ${finished.length} 条已完成记录`);
            });

            const searchToggle = this.panel.querySelector('#m3u8-search-toggle');
            const searchInput = this.panel.querySelector('#m3u8-history-search');
            searchToggle.addEventListener('click', () => {
                const expanded = searchInput.hidden;
                searchInput.hidden = !expanded;
                searchToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
                searchToggle.setAttribute('title', expanded ? '收起搜索' : '展开搜索');
                searchToggle.setAttribute('aria-label', expanded ? '收起搜索' : '展开搜索');
                searchToggle.classList.toggle('is-active', expanded);
                if (expanded) searchInput.focus();
                else {
                    searchInput.value = '';
                    this.taskSearchQuery = '';
                    this.updateDownloads();
                }
            });
            searchInput.addEventListener('keydown', (e) => {
                if (e.key === 'Escape') { searchToggle.click(); searchToggle.focus(); }
            });
            searchInput.addEventListener('input', (e) => { this.taskSearchQuery = e.target.value.trim().toLowerCase(); this.updateDownloads(); });

            this.panel.querySelector('#m3u8-select-all').addEventListener('click', () => {
                const visible = this.getVisibleDownloads();
                if (!visible.length) return;
                const allSelected = visible.every(d => this.selectedTaskIds.has(d.id));
                if (allSelected) visible.forEach(d => this.selectedTaskIds.delete(d.id));
                else visible.forEach(d => this.selectedTaskIds.add(d.id));
                this.updateDownloads();
            });
            this.panel.querySelector('#m3u8-delete-selected').addEventListener('click', () => {
                const ids = [...this.selectedTaskIds];
                if (!ids.length) { this.showToast('请先勾选要清理的下载记录'); return; }
                const btn = this.panel.querySelector('#m3u8-delete-selected');
                if (btn && btn.dataset.busy === '1') return;
                if (btn) { btn.dataset.busy = '1'; btn.disabled = true; }
                ids.forEach(id => this.downloadManager.deleteDownload(id));
                this.selectedTaskIds.clear();
                this.updateDownloads();
                if (btn) btn.dataset.busy = '';
                this.showToast(`已批量清理 ${ids.length} 条本地下载记录`);
            });
            this.panel.querySelector('#m3u8-backend-select-all').addEventListener('click', () => {
                const tasks = this.getSelectableBackendTasks();
                if (!tasks.length) return;
                const allSelected = tasks.every(t => this.selectedBackendTaskIds.has(String(t.id)));
                if (allSelected) tasks.forEach(t => this.selectedBackendTaskIds.delete(String(t.id)));
                else tasks.forEach(t => this.selectedBackendTaskIds.add(String(t.id)));
                this.renderBackendTasks();
            });
            this.panel.querySelector('#m3u8-backend-delete-selected').addEventListener('click', () => this.deleteSelectedBackendTasks());
        }

        bindSettingsEvents() {
            this.settingsPanel.querySelectorAll('.m3u8-settings-nav-btn').forEach(btn => {
                btn.addEventListener('click', () => this.setSettingsTab(btn.dataset.settingsTab));
            });
            const slider = this.settingsPanel.querySelector('#setting-concurrent');
            const valText = this.settingsPanel.querySelector('#setting-concurrent-val');
            slider.addEventListener('input', (e) => valText.textContent = e.target.value);
            const volSlider = this.settingsPanel.querySelector('#setting-player-volume');
            const volText = this.settingsPanel.querySelector('#setting-player-volume-val');
            if (volSlider && volText) volSlider.addEventListener('input', (e) => volText.textContent = e.target.value);

            const authSelect = this.settingsPanel.querySelector('#setting-backend-auth');
            authSelect?.addEventListener('change', () => this.syncBackendAuthFields());
            this.syncBackendAuthFields();
            const embyAuthSelect = this.settingsPanel.querySelector('#setting-emby-auth');
            embyAuthSelect?.addEventListener('change', () => this.syncEmbyAuthFields());
            this.syncEmbyAuthFields();

            const readEmbyForm = () => {
                const q = s => this.settingsPanel.querySelector(s);
                const auth = q('#setting-emby-auth')?.value === 'password' ? 'password' : 'apikey';
                return {
                    enabled: !!q('#setting-emby-enabled')?.checked,
                    url: String(q('#setting-emby-url')?.value || '').trim(),
                    auth,
                    token: auth === 'apikey' ? String(q('#setting-emby-token')?.value || '').trim() : '',
                    user: auth === 'password' ? String(q('#setting-emby-user')?.value || '').trim() : '',
                    pass: auth === 'password' ? String(q('#setting-emby-pass')?.value || '') : ''
                };
            };
            const readArkForm = () => {
                const q = s => this.settingsPanel.querySelector(s);
                return { enabled: !!q('#setting-ark-enabled')?.checked };
            };
            const setTestStatus = (sel, text, state) => {
                const el = this.settingsPanel.querySelector(sel);
                if (!el) return;
                el.textContent = text;
                el.className = 'm3u8-settings-test-status' + (state ? ' ' + state : '');
            };
            this.settingsPanel.querySelector('#m3u8-emby-test-btn')?.addEventListener('click', async () => {
                const btn = this.settingsPanel.querySelector('#m3u8-emby-test-btn');
                const cfg = readEmbyForm();
                if (!cfg.url) { setTestStatus('#m3u8-emby-status', '请填写 Emby 地址', 'err'); return; }
                if (cfg.auth === 'apikey' && !cfg.token) { setTestStatus('#m3u8-emby-status', '请填写 API Key', 'err'); return; }
                if (cfg.auth === 'password' && (!cfg.user || !cfg.pass)) { setTestStatus('#m3u8-emby-status', '请填写用户名和密码', 'err'); return; }
                btn.disabled = true;
                setTestStatus('#m3u8-emby-status', '正在连接 Emby…', '');
                try {
                    MediaMatcher.clearCache();
                    const res = await MediaMatcher.testEmby(cfg);
                    setTestStatus('#m3u8-emby-status', '连接成功 · ' + (res.serverName || res.base), 'ok');
                } catch (err) {
                    setTestStatus('#m3u8-emby-status', '连接失败：' + (err.message || err), 'err');
                } finally { btn.disabled = false; }
            });
            this.settingsPanel.querySelector('#m3u8-ark-go-backend')?.addEventListener('click', () => {
                this.setSettingsTab('backend');
            });
            this.settingsPanel.querySelector('#m3u8-ark-test-btn')?.addEventListener('click', async () => {
                const btn = this.settingsPanel.querySelector('#m3u8-ark-test-btn');
                if (!Backend.isConfigured()) { setTestStatus('#m3u8-ark-status', '请先在「后端连接」配置并登录 Ark-push', 'err'); return; }
                btn.disabled = true;
                setTestStatus('#m3u8-ark-status', '正在连接 Ark…', '');
                try {
                    MediaMatcher.clearCache();
                    const res = await MediaMatcher.testArk();
                    const st = this.settingsPanel.querySelector('#m3u8-ark-status');
                    if (st) st.dataset.userTest = '1';
                    setTestStatus('#m3u8-ark-status', '连接成功 · ' + (res.base || 'Ark-push'), 'ok');
                } catch (err) {
                    const st = this.settingsPanel.querySelector('#m3u8-ark-status');
                    if (st) st.dataset.userTest = '1';
                    setTestStatus('#m3u8-ark-status', '连接失败：' + (err.message || err), 'err');
                } finally { btn.disabled = false; }
            });

            this.settingsPanel.querySelector('#m3u8-close-settings-btn').addEventListener('click', () => this.closeSettings());
            this.settingsPanel.querySelectorAll('.m3u8-theme-option').forEach(btn => {
                btn.addEventListener('click', () => {
                    const val = btn.dataset.themeValue;
                    if (['system', 'light', 'dark'].includes(val)) this.applyTheme(val);
                });
            });
            this.settingsPanel.querySelectorAll('.m3u8-quality-mode').forEach(btn => {
                btn.addEventListener('click', () => this.setDetectQualityMode(btn.dataset.qualityMode));
            });
            this.settingsPanel.querySelectorAll('#m3u8-quality-checks input[type="checkbox"]').forEach(box => {
                box.addEventListener('change', () => {
                    const cur = this.settingsPanel.querySelector('.m3u8-quality-mode.on');
                    if (cur && cur.dataset.qualityMode === 'custom') return;
                    // 直接勾选分辨率时自动切到「自定义」
                    this.setDetectQualityMode('custom');
                });
            });
            const floatColorEl = this.settingsPanel.querySelector('#setting-float-color');
            const subFloatColorEl = this.settingsPanel.querySelector('#setting-sub-float-color');
            const previewFloatingColors = () => {
                const cur = this.floatingColors || {};
                this.applyFloatingColors(
                    floatColorEl ? floatColorEl.value : (cur.main || '#f43f5e'),
                    subFloatColorEl ? subFloatColorEl.value : (cur.sub || '#f59e0b'),
                    true
                );
            };
            floatColorEl?.addEventListener('input', previewFloatingColors);
            floatColorEl?.addEventListener('change', previewFloatingColors);
            subFloatColorEl?.addEventListener('input', previewFloatingColors);
            subFloatColorEl?.addEventListener('change', previewFloatingColors);
            this.settingsPanel.querySelectorAll('.m3u8-retention-presets').forEach(box => {
                box.addEventListener('click', e => {
                    const btn = e.target.closest('[data-retention-preset]');
                    if (!btn) return;
                    const scope = box.dataset.retentionScope;
                    const modeEl = this.settingsPanel.querySelector('#setting-' + scope + '-retention-mode');
                    const limitEl = this.settingsPanel.querySelector('#setting-' + scope + '-retention-limit');
                    if (modeEl && modeEl.value === 'off') modeEl.value = 'global';
                    if (limitEl) limitEl.value = btn.dataset.retentionPreset || '50';
                    if (scope === 'backend') this.backendRetentionEditing = true;
                    this.setRetentionInputs(scope, { mode: modeEl ? modeEl.value : 'global', limit: limitEl ? limitEl.value : 50 });
                    if (scope === 'local' && limitEl) limitEl.dataset.dirty = '1';
                });
            });
            ['local', 'backend'].forEach(scope => {
                const modeEl = this.settingsPanel.querySelector('#setting-' + scope + '-retention-mode');
                const limitEl = this.settingsPanel.querySelector('#setting-' + scope + '-retention-limit');
                const onEdit = () => {
                    if (scope === 'backend') this.backendRetentionEditing = true;
                    this.setRetentionInputs(scope, { mode: modeEl ? modeEl.value : 'global', limit: limitEl ? limitEl.value : 50 }, true);
                };
                modeEl?.addEventListener('change', onEdit);
                limitEl?.addEventListener('input', onEdit);
                limitEl?.addEventListener('change', onEdit);
            });
            this.settingsPanel.querySelector('#m3u8-save-settings-btn').addEventListener('click', async () => {
                const localRetention = this.readRetentionInputs('local');
                const backendRetention = this.readRetentionInputs('backend');
                if (!localRetention || !backendRetention) return;
                const defaultRecordTab = this.settingsPanel.querySelector('#setting-default-record-tab')?.value === 'backend' ? 'backend' : 'local';
                const readEmby = () => {
                    const q = s => this.settingsPanel.querySelector(s);
                    const auth = q('#setting-emby-auth')?.value === 'password' ? 'password' : 'apikey';
                    return {
                        enabled: !!q('#setting-emby-enabled')?.checked,
                        url: String(q('#setting-emby-url')?.value || '').trim(),
                        auth,
                        token: auth === 'apikey' ? String(q('#setting-emby-token')?.value || '').trim() : '',
                        user: auth === 'password' ? String(q('#setting-emby-user')?.value || '').trim() : '',
                        pass: auth === 'password' ? String(q('#setting-emby-pass')?.value || '') : ''
                    };
                };
                const embyMatch = readEmby();
                const arkMatch = { enabled: !!this.settingsPanel.querySelector('#setting-ark-enabled')?.checked };
                const theme = ['system', 'light', 'dark'].includes(this.theme) ? this.theme : 'dark';
                const accentColor = this.normalizeAccentName(this.accentColor);
                const floatingColor = this.normalizeHexColor(floatColorEl?.value, '#f43f5e');
                const subFloatingColor = this.normalizeHexColor(subFloatColorEl?.value, '#f59e0b');
                const externalPlayerRaw = this.settingsPanel.querySelector('#setting-external-player')?.value;
                const externalPlayer = ['builtin', 'potplayer', 'system'].includes(externalPlayerRaw) ? externalPlayerRaw : 'builtin';
                const playerVolumeRaw = parseInt(this.settingsPanel.querySelector('#setting-player-volume')?.value, 10);
                const playerVolume = Number.isFinite(playerVolumeRaw) ? Math.max(0, Math.min(100, playerVolumeRaw)) : 100;
                const playerMuted = this.settingsPanel.querySelector('#setting-player-muted') ? !!this.settingsPanel.querySelector('#setting-player-muted').checked : true;
                const qualityCfg = this.getDetectQualitySettingsFromPanel();
                Utils.saveConfig({
                    maxConcurrent: Math.max(1, Math.min(32, parseInt(slider.value, 10) || 8)),
                    fileNamePrefix: this.settingsPanel.querySelector('#setting-prefix')?.value || '',
                    localRecordRetention: localRetention,
                    backendRecordRetention: backendRetention,
                    defaultRecordTab,
                    theme,
                    accentColor,
                    floatingColor,
                    subFloatingColor,
                    externalPlayer,
                    playerVolume,
                    playerMuted,
                    qualityPreference: qualityCfg.qualityPreference,
                    qualitySelection: qualityCfg.qualitySelection,
                    embyMatch,
                    arkMatch
                });
                this.applyTheme(theme);
                this.applyAccent(accentColor);
                this.applyFloatingColors(floatingColor, subFloatingColor);
                this.refreshDetectQualityViews();
                this.saveBackendForm();
                MediaMatcher.clearCache();
                this._scopeRefreshAt = 0;
                this.syncMatchNavDots();
                this.recordTabTouched = false;
                this.recordTab = defaultRecordTab;
                this.syncRecordTabs();
                this.downloadManager?.scheduleRetentionPrune();
                this.showToast('设置已保存');
                this.closeSettings();
                await this.saveBackendRetentionSettings(backendRetention);
                this.refreshBackendTasks();
                this.syncBackendUi();
                this.refreshMatchScopeAndList(true);
                if (this.detectedVideos.size) this.updateVideosList();
                this.refreshSubscriptions();
                this.maybeAutoShowAuthorPanel();
            });

            const backendLoginBtn = this.settingsPanel.querySelector('#m3u8-backend-login-btn');
            backendLoginBtn?.addEventListener('click', async () => {
                const authMode = this.settingsPanel.querySelector('#setting-backend-auth')?.value === 'password' ? 'password' : 'apikey';
                const url = this.settingsPanel.querySelector('#setting-backend-url').value.trim();
                const apiKeyEl = this.settingsPanel.querySelector('#setting-backend-apikey');
                const apiKey = authMode === 'apikey' ? (apiKeyEl ? apiKeyEl.value.trim() : '') : '';
                const username = authMode === 'password' ? this.settingsPanel.querySelector('#setting-backend-user').value.trim() : '';
                const password = authMode === 'password' ? this.settingsPanel.querySelector('#setting-backend-pass').value : '';
                if (!url) { this.showToast('请填写访问地址', 3000); return; }
                if (!/^https?:\/\//i.test(url)) { this.showToast('访问地址需以 http:// 或 https:// 开头', 3000); return; }
                if (authMode === 'apikey' && !apiKey) { this.showToast('请填写 API Key', 3000); return; }
                if (authMode === 'password' && (!username || !password)) { this.showToast('请填写后端账号和密码', 3000); return; }
                const cfg = { url, username, password, apiKey, autoPush: false, token: '' };
                backendLoginBtn.disabled = true;
                backendLoginBtn.textContent = '连接中…';
                this.renderBackendStatus('正在连接…', 'idle');
                try {
                    if (apiKey) {
                        const res = await Backend.rawRequest('GET', Backend.baseUrl(cfg) + '/api/downloader/settings', null, '', 15000, apiKey);
                        if (!res.ok || (res.data && res.data.ok === false)) {
                            throw new Error((res.data && res.data.error) || ('API Key 验证失败 (HTTP ' + res.status + ')'));
                        }
                        Backend.saveConfig({ url, username: '', password: '', apiKey, autoPush: false, token: '' });
                        this.backendConnected = true;
                        this.renderBackendStatus('已连接 · API Key · ' + Backend.baseUrl(cfg), 'on');
                        this.showToast('API Key 连接成功，已保存');
                    } else {
                        const token = await Backend.login(cfg);
                        Backend.saveConfig({ url, username, password, apiKey: '', autoPush: false, token });
                        this.backendConnected = true;
                        this.renderBackendStatus('已连接 · ' + Backend.baseUrl(cfg), 'on');
                        this.showToast('后端登录成功，已保存');
                    }
                    await this.refreshBackendRetentionSettings(true);
                    this.refreshBackendTasks();
                    this.syncBackendUi();
                    MediaMatcher.clearCache();
                    this._scopeRefreshAt = 0;
                    this.refreshMatchScopeAndList(true);
                    this.syncArkMatchStatus();
                    this.syncMatchNavDots();
                    if (this.detectedVideos.size) this.updateVideosList();
                    this.refreshSubscriptions();
                    this.maybeAutoShowAuthorPanel();
                } catch (err) {
                    this.renderBackendStatus('连接失败：' + (err.message || err), 'err');
                    this.showToast('后端连接失败：' + (err.message || err), 3500);
                } finally {
                    backendLoginBtn.disabled = false;
                    backendLoginBtn.textContent = '保存并连接';
                }
            });
        }

        syncBackendAuthFields() {
            if (!this.settingsPanel) return;
            const authEl = this.settingsPanel.querySelector('#setting-backend-auth');
            const mode = authEl && authEl.value === 'password' ? 'password' : 'apikey';
            const keyGroup = this.settingsPanel.querySelector('#setting-backend-apikey-group');
            const passGroup = this.settingsPanel.querySelector('#setting-backend-password-group');
            if (keyGroup) keyGroup.hidden = mode !== 'apikey';
            if (passGroup) passGroup.hidden = mode !== 'password';
        }

        syncEmbyAuthFields() {
            if (!this.settingsPanel) return;
            const authEl = this.settingsPanel.querySelector('#setting-emby-auth');
            const mode = authEl && authEl.value === 'password' ? 'password' : 'apikey';
            const keyGroup = this.settingsPanel.querySelector('#setting-emby-apikey-group');
            const passGroup = this.settingsPanel.querySelector('#setting-emby-password-group');
            if (keyGroup) keyGroup.hidden = mode !== 'apikey';
            if (passGroup) passGroup.hidden = mode !== 'password';
        }

        syncArkMatchStatus() {
            if (!this.settingsPanel) return;
            const el = this.settingsPanel.querySelector('#m3u8-ark-backend-state');
            if (!el) return;
            const configured = Backend.isConfigured();
            const base = Backend.baseUrl(Backend.getConfig());
            const on = configured && this.backendConnected;
            el.textContent = on
                ? ('已连接并复用 · ' + (base || 'Ark-push'))
                : (configured ? ('已配置 · ' + (base || 'Ark-push') + '（等待连接确认）') : '未连接后端，请先前往「后端连接」登录 Ark-push');
            el.className = 'm3u8-ark-backend-state' + (on ? ' on' : (configured ? ' warn' : ''));
            const statusEl = this.settingsPanel.querySelector('#m3u8-ark-status');
            if (statusEl && !statusEl.dataset.userTest) {
                statusEl.textContent = on ? '已复用后端连接，可直接参与 Ark 标题匹配' : (configured ? '已配置，等待后端连接确认' : '未配置后端连接');
                statusEl.className = 'm3u8-settings-test-status' + (on ? ' ok' : '');
            }
        }

        renderBackendStatus(text, state = 'idle') {
            const statusEl = this.settingsPanel?.querySelector('#m3u8-backend-status');
            if (!statusEl) return;
            const cls = state === 'on' ? 'm3u8-conn-dot on' : (state === 'err' ? 'm3u8-conn-dot err' : 'm3u8-conn-dot');
            statusEl.innerHTML = '<i class="' + cls + '"></i><span>' + Utils.escapeHTML(text) + '</span>';
            const navDot = this.settingsPanel.querySelector('#m3u8-settings-backend-dot');
            if (navDot) navDot.className = 'm3u8-settings-nav-dot' + (state === 'on' ? ' on' : (state === 'err' ? ' err' : ''));
            this.syncArkMatchStatus();
        }

        saveBackendForm() {
            if (!this.settingsPanel) return;
            const urlEl = this.settingsPanel.querySelector('#setting-backend-url');
            if (!urlEl) return;
            const authEl = this.settingsPanel.querySelector('#setting-backend-auth');
            const mode = authEl && authEl.value === 'password' ? 'password' : 'apikey';
            const url = urlEl.value.trim();
            const apiKeyEl = this.settingsPanel.querySelector('#setting-backend-apikey');
            const apiKey = mode === 'apikey' ? (apiKeyEl ? apiKeyEl.value.trim() : '') : '';
            const username = mode === 'password' ? this.settingsPanel.querySelector('#setting-backend-user').value.trim() : '';
            const password = mode === 'password' ? this.settingsPanel.querySelector('#setting-backend-pass').value : '';
            const prev = Backend.getConfig();
            const credsChanged = prev.url !== url || prev.username !== username || prev.password !== password || (prev.apiKey || '') !== apiKey;
            Backend.saveConfig(credsChanged
                ? { url, username, password, apiKey, autoPush: false, token: '' }
                : { url, username, password, apiKey, autoPush: false });
            if (credsChanged) {
                this.backendConnected = false;
                this.syncRecordTabs();
            }
        }

        openSubscriptionFromFloating() {
            if (!Backend.isConfigured()) {
                this.syncFloatingButtonVisibility();
                this.showToast('请先在设置中配置后端地址并登录或填写 API Key', 3200);
                return;
            }
            if (this.currentAuthorPage()) {
                this.openSubscriptionDialog();
            } else {
                this.showPanel();
            }
        }

        syncFloatingButtonVisibility() {
            const configured = Backend.isConfigured();
            const isAuthorPage = !!this.currentAuthorPage();
            const count = this.detectedVideos ? this.detectedVideos.size : 0;
            const hasTasks = !!(this.downloadManager && this.downloadManager.getDownloads().length);
            const showSub = !this.isVisible && configured && isAuthorPage;
            const showVideo = !this.isVisible && !isAuthorPage && (count > 0 || hasTasks);
            if (this.subFloatingButton) this.subFloatingButton.style.display = showSub ? 'flex' : 'none';
            if (this.floatingButton) this.floatingButton.style.display = showVideo ? 'flex' : 'none';
        }

        hidePanel() {
            this.closeSubModal();
            this.closePushModal();
            this.closePlayer();
            this.container.style.display = 'none';
            if (this.panel) this.panel.style.display = '';
            this.isVisible = false;
            this.syncFloatingButtonVisibility();
        }

        showPanel() {
            this.container.style.display = 'block';
            if (this.panel) this.panel.style.display = '';
            this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
            this.isVisible = true;
            this.recordTabTouched = false;
            this.recordTab = Utils.getConfig().defaultRecordTab === 'backend' ? 'backend' : 'local';
            this.syncRecordTabs();
            this.syncPinLastFolderAuthor();
            this.refreshBackendTasks();
            this.refreshSubscriptions();
        }

        hideAll() {
            this.closeSubModal();
            this.closePushModal();
            this.closePlayer();
            this.container.style.display = 'none';
            if (this.panel) this.panel.style.display = '';
            this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
            this.isVisible = false;
        }

        setRetentionInputs(scope, raw, preserveValue = false) {
            const bar = this.settingsPanel?.querySelector('#m3u8-record-cleanup-settings');
            if (!bar) return;
            const r = Utils.normalizeRetention(raw);
            const modeEl = bar.querySelector('#setting-' + scope + '-retention-mode');
            const limitEl = bar.querySelector('#setting-' + scope + '-retention-limit');
            if (modeEl) modeEl.value = r.mode;
            if (limitEl) {
                if (!preserveValue) limitEl.value = String(r.limit);
                limitEl.disabled = r.mode === 'off';
            }
            bar.querySelectorAll('[data-retention-scope="' + scope + '"] [data-retention-preset]').forEach(btn => {
                btn.disabled = r.mode === 'off';
                btn.classList.toggle('on', String(r.limit) === btn.dataset.retentionPreset && r.mode !== 'off');
            });
        }

        readRetentionInputs(scope) {
            const bar = this.settingsPanel?.querySelector('#m3u8-record-cleanup-settings');
            if (!bar) return Utils.normalizeRetention(null);
            const modeEl = bar.querySelector('#setting-' + scope + '-retention-mode');
            const limitEl = bar.querySelector('#setting-' + scope + '-retention-limit');
            const mode = modeEl ? modeEl.value : 'global';
            const limit = parseInt(limitEl && limitEl.value, 10);
            if (!['global', 'per_user', 'off'].includes(mode)) {
                this.showToast('记录清理模式无效', 3000);
                return null;
            }
            if (mode !== 'off' && (!Number.isFinite(limit) || limit < 1 || limit > 1000)) {
                this.showToast((scope === 'local' ? '本地' : '后端') + '记录保留条数需在 1 ~ 1000 之间', 3200);
                return null;
            }
            return { mode, limit: Number.isFinite(limit) ? Math.max(1, Math.min(1000, limit)) : 50 };
        }

        updateBackendRetentionStatus(text, cls) {
            const el = this.settingsPanel?.querySelector('#setting-backend-retention-status');
            if (!el) return;
            el.textContent = text;
            el.classList.toggle('ok', cls === 'ok');
            el.classList.toggle('warn', cls === 'warn');
        }

        syncBackendRetentionInputs(raw, force = false) {
            if (this.backendRetentionEditing && !force) return;
            const r = Utils.normalizeRetention(raw);
            this.backendRecordRetention = r;
            this.setRetentionInputs('backend', r);
            this.updateBackendRetentionStatus('后端当前：' + Utils.retentionSummary(r), 'ok');
        }

        async refreshBackendRetentionSettings(force = false) {
            if (!Backend.isConfigured()) {
                this.updateBackendRetentionStatus('未连接后端：仅保存在本地设置，连接后端后再次保存生效', 'warn');
                return;
            }
            try {
                const d = await Backend.call('GET', '/api/downloader/settings');
                if (d && d.record_retention) {
                    this.backendRetentionEditing = false;
                    this.syncBackendRetentionInputs(d.record_retention, force || true);
                }
            } catch (err) {
                this.updateBackendRetentionStatus('读取后端清理设置失败：' + (err.message || err), 'warn');
            }
        }

        async saveBackendRetentionSettings(retention) {
            const r = Utils.normalizeRetention(retention);
            Utils.saveConfig({ backendRecordRetention: r });
            if (!Backend.isConfigured()) {
                this.updateBackendRetentionStatus('未连接后端：已暂存到本地设置，连接后端后再次保存生效', 'warn');
                return true;
            }
            try {
                const res = await Backend.call('POST', '/api/downloader/settings', { record_retention: r });
                const saved = Utils.normalizeRetention(res && res.record_retention ? res.record_retention : r);
                this.backendRecordRetention = saved;
                this.backendRetentionEditing = false;
                Utils.saveConfig({ backendRecordRetention: saved });
                this.setRetentionInputs('backend', saved);
                this.updateBackendRetentionStatus('后端已保存：' + Utils.retentionSummary(saved), 'ok');
                await this.refreshBackendTasks();
                return true;
            } catch (err) {
                this.updateBackendRetentionStatus('后端保存失败：' + (err.message || err), 'warn');
                this.showToast('后端记录清理设置保存失败：' + (err.message || err), 3500);
                return false;
            }
        }

        openSettings() {
            if (this.container) this.container.style.display = 'block';
            if (this.panel) this.panel.classList.add('m3u8-settings-open');
            this.setSettingsTab(this.settingsTab || 'download');
            if (this.panel) this.panel.style.display = '';
            if (this.floatingButton) this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
            this.isVisible = true;
            const config = Utils.getConfig();
            this.applyTheme(config.theme || 'dark');
            this.applyAccent('blue');
            this.applyFloatingColors(config.floatingColor || '#f43f5e', config.subFloatingColor || '#f59e0b');
            const qPref = ['all', 'highest', 'custom'].includes(config.qualityPreference) ? config.qualityPreference : 'all';
            const qSel = Array.isArray(config.qualitySelection) && config.qualitySelection.length ? config.qualitySelection : ['2160P', '1080P', '720P', '480P', '360P'];
            if (this.settingsPanel) {
                this.settingsPanel.querySelectorAll('#m3u8-quality-checks input[type="checkbox"]').forEach(box => { box.checked = qSel.includes(box.value); });
                this.setDetectQualityMode(qPref);
            }
            const defaultRecordEl = this.settingsPanel.querySelector('#setting-default-record-tab');
            if (defaultRecordEl) defaultRecordEl.value = config.defaultRecordTab === 'backend' ? 'backend' : 'local';
            this.settingsPanel.querySelector('#setting-concurrent').value = config.maxConcurrent;
            this.settingsPanel.querySelector('#setting-concurrent-val').textContent = config.maxConcurrent;
            const externalPlayerEl = this.settingsPanel.querySelector('#setting-external-player');
            if (externalPlayerEl) externalPlayerEl.value = ['builtin', 'potplayer', 'system'].includes(config.externalPlayer) ? config.externalPlayer : 'builtin';
            const playerVolumeEl = this.settingsPanel.querySelector('#setting-player-volume');
            const playerVolumeValEl = this.settingsPanel.querySelector('#setting-player-volume-val');
            const initPlayerVolume = Number.isFinite(Number(config.playerVolume)) ? Math.max(0, Math.min(100, Math.round(Number(config.playerVolume)))) : 100;
            if (playerVolumeEl) playerVolumeEl.value = String(initPlayerVolume);
            if (playerVolumeValEl) playerVolumeValEl.textContent = String(initPlayerVolume);
            const playerMutedEl = this.settingsPanel.querySelector('#setting-player-muted');
            if (playerMutedEl) playerMutedEl.checked = config.playerMuted !== false;
            this.backendRetentionEditing = false;
            this.setRetentionInputs('local', config.localRecordRetention);
            const initialBackend = this.backendRecordRetention || config.backendRecordRetention;
            this.setRetentionInputs('backend', initialBackend);
            this.updateBackendRetentionStatus(Backend.isConfigured()
                ? ('后端当前：' + Utils.retentionSummary(initialBackend))
                : '未连接后端：仅保存在本地设置，连接后端后再次保存生效', Backend.isConfigured() ? 'ok' : 'warn');
            this.refreshBackendRetentionSettings(true);
            const embyCfg = MediaMatcher.getEmbyConfig();
            const embyEnabledEl = this.settingsPanel.querySelector('#setting-emby-enabled');
            if (embyEnabledEl) embyEnabledEl.checked = !!embyCfg.enabled;
            const embyUrlEl = this.settingsPanel.querySelector('#setting-emby-url');
            if (embyUrlEl) embyUrlEl.value = embyCfg.url || '';
            const embyAuthEl = this.settingsPanel.querySelector('#setting-emby-auth');
            if (embyAuthEl) embyAuthEl.value = embyCfg.auth === 'password' ? 'password' : 'apikey';
            const embyTokenEl = this.settingsPanel.querySelector('#setting-emby-token');
            if (embyTokenEl) embyTokenEl.value = embyCfg.token || '';
            const embyUserEl = this.settingsPanel.querySelector('#setting-emby-user');
            if (embyUserEl) embyUserEl.value = embyCfg.user || '';
            const embyPassEl = this.settingsPanel.querySelector('#setting-emby-pass');
            if (embyPassEl) embyPassEl.value = embyCfg.pass || '';
            this.syncEmbyAuthFields();
            const arkCfg = MediaMatcher.getArkConfig();
            const arkEnabledEl = this.settingsPanel.querySelector('#setting-ark-enabled');
            if (arkEnabledEl) arkEnabledEl.checked = arkCfg.enabled !== false;
            const arkTestStatus = this.settingsPanel.querySelector('#m3u8-ark-status');
            if (arkTestStatus) delete arkTestStatus.dataset.userTest;
            this.syncArkMatchStatus();
            const embyStatusEl = this.settingsPanel.querySelector('#m3u8-emby-status');
            if (embyStatusEl) {
                embyStatusEl.textContent = MediaMatcher.isEmbyReady(embyCfg) ? '已配置 · 点击测试连接确认' : '未启用或未填写完整';
                embyStatusEl.className = 'm3u8-settings-test-status' + (MediaMatcher.isEmbyReady(embyCfg) ? ' ok' : '');
            }
            this.syncArkMatchStatus();
            this.syncMatchNavDots();
            this.updateMatchScopeNotes(true);
            const backend = Backend.getConfig();
            const backendUrlEl = this.settingsPanel.querySelector('#setting-backend-url');
            if (backendUrlEl) {
                backendUrlEl.value = backend.url || '';
                this.settingsPanel.querySelector('#setting-backend-user').value = backend.username || '';
                this.settingsPanel.querySelector('#setting-backend-pass').value = backend.password || '';
                const apiKeyEl = this.settingsPanel.querySelector('#setting-backend-apikey');
                if (apiKeyEl) apiKeyEl.value = backend.apiKey || '';
                const authEl = this.settingsPanel.querySelector('#setting-backend-auth');
                if (authEl) authEl.value = backend.apiKey ? 'apikey' : ((backend.username || backend.password) ? 'password' : 'apikey');
                this.syncBackendAuthFields();
                const base = Backend.baseUrl(backend);
                if (base && (backend.apiKey || backend.token)) {
                    this.renderBackendStatus('已连接 · ' + (backend.apiKey ? 'API Key · ' : '') + base, 'on');
                } else {
                    this.renderBackendStatus('未连接', 'idle');
                }
            }
            this.settingsPanel.style.display = 'flex';
        }

        closeSettings() {
            this.settingsPanel.style.display = 'none';
            if (this.panel) this.panel.classList.remove('m3u8-settings-open');
            const cfg = Utils.getConfig();
            this.applyTheme(cfg.theme || 'dark');
            this.applyAccent('blue');
            this.applyFloatingColors(cfg.floatingColor || '#f43f5e', cfg.subFloatingColor || '#f59e0b');
        }

        normalizeAccentName(v) {
            // v0.5 起主题主色只保留「宝石蓝」一套，旧配置里的其它主色统一回调为宝石蓝。
            return 'blue';
        }
        setDetectQualityMode(mode) {
            const val = ['all', 'highest', 'custom'].includes(mode) ? mode : 'all';
            if (!this.settingsPanel) return val;
            this.settingsPanel.querySelectorAll('.m3u8-quality-mode').forEach(btn => {
                const on = btn.dataset.qualityMode === val;
                btn.classList.toggle('on', on);
                btn.setAttribute('aria-checked', on ? 'true' : 'false');
            });
            const checks = this.settingsPanel.querySelector('#m3u8-quality-checks');
            if (checks) checks.hidden = val !== 'custom';
            return val;
        }
        getDetectQualitySettingsFromPanel() {
            const modeBtn = this.settingsPanel ? this.settingsPanel.querySelector('.m3u8-quality-mode.on') : null;
            const mode = modeBtn && modeBtn.dataset ? modeBtn.dataset.qualityMode : 'all';
            const qualityPreference = ['all', 'highest', 'custom'].includes(mode) ? mode : 'all';
            const picked = this.settingsPanel
                ? Array.from(this.settingsPanel.querySelectorAll('#m3u8-quality-checks input[type="checkbox"]:checked')).map(b => b.value)
                : [];
            const fallback = ['2160P', '1080P', '720P', '480P', '360P'];
            return { qualityPreference, qualitySelection: picked.length ? picked : fallback };
        }
        refreshDetectQualityViews() {
            try { this.updateVideosList(); } catch (_) {}
            try { this.updateFloatingMeta(); } catch (_) {}
            try {
                if (this.magnet && this.magnet.entries) {
                    this.magnet.entries.forEach(entry => { try { entry.probeKey = ''; entry.lastProbeAt = 0; } catch (_) {} });
                    if (typeof this.magnet.scan === 'function') this.magnet.scan();
                }
            } catch (_) {}
        }
        applyAccent(accent, preview) {
            this.accentColor = 'blue';
            try { document.documentElement.setAttribute('data-ark-accent', 'blue'); } catch (_) {}
            return 'blue';
        }
        normalizeHexColor(raw, fallback) {
            let s = String(raw || '').trim();
            if (/^#[0-9a-f]{3}$/i.test(s)) s = '#' + s.slice(1).split('').map(c => c + c).join('');
            return /^#[0-9a-f]{6}$/i.test(s) ? s.toLowerCase() : fallback;
        }
        hexToRgb(hex) {
            const h = this.normalizeHexColor(hex, '#f43f5e').slice(1);
            return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
        }
        mixHexColor(hex, targetHex, ratio) {
            const a = this.hexToRgb(hex), b = this.hexToRgb(targetHex);
            const c = a.map((v, i) => Math.round(v + (b[i] - v) * ratio));
            return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
        }
        floatingPalette(which) {
            const colors = this.floatingColors || {};
            const base = which === 'sub'
                ? this.normalizeHexColor(colors.sub, '#f59e0b')
                : this.normalizeHexColor(colors.main, '#f43f5e');
            const rgb = this.hexToRgb(base);
            return {
                base,
                rgbText: rgb.join(','),
                light: this.mixHexColor(base, '#ffffff', which === 'sub' ? 0.2 : 0.28),
                dark: this.mixHexColor(base, '#000000', which === 'sub' ? 0.2 : 0.2)
            };
        }
        floatingShadow(which, hover) {
            const p = this.floatingPalette(which);
            if (which === 'sub') {
                return hover
                    ? `0 18px 38px rgba(${p.rgbText},.52),0 4px 12px rgba(2,6,23,.38),inset 0 1px 0 rgba(255,255,255,.45)`
                    : `0 14px 32px rgba(${p.rgbText},.42),0 3px 10px rgba(2,6,23,.32),inset 0 1px 0 rgba(255,255,255,.35)`;
            }
            return hover
                ? `0 20px 46px rgba(${p.rgbText},.52),0 4px 12px rgba(2,6,23,.4),inset 0 1px 0 rgba(255,255,255,.65),inset 0 -10px 22px rgba(74,10,20,.24)`
                : `0 16px 38px rgba(${p.rgbText},.42),0 3px 10px rgba(2,6,23,.35),inset 0 1px 0 rgba(255,255,255,.55),inset 0 -10px 22px rgba(74,10,20,.28)`;
        }
        paintFloatingColors() {
            const main = this.floatingPalette('main');
            if (this.floatingButton) {
                this.floatingButton.style.background = `linear-gradient(145deg, ${main.light} 0%, ${main.base} 44%, ${main.dark} 100%)`;
                this.floatingButton.style.boxShadow = this.floatingShadow('main', false);
                if (this.badge) {
                    this.badge.style.background = `linear-gradient(135deg, ${main.light}, ${main.dark})`;
                    this.badge.style.boxShadow = `0 4px 10px rgba(${main.rgbText},.45)`;
                }
            }
            this.paintFloatingPlayButtons();
            const sub = this.floatingPalette('sub');
            if (this.subFloatingButton) {
                this.subFloatingButton.style.background = `linear-gradient(135deg, ${sub.light} 0%, ${sub.dark} 100%)`;
                this.subFloatingButton.style.borderColor = `rgba(${sub.rgbText},.55)`;
                this.subFloatingButton.style.boxShadow = this.floatingShadow('sub', false);
            }
        }
        applyFloatingColors(mainColor, subColor, preview) {
            const prev = this.floatingColors || {};
            this.floatingColors = {
                main: this.normalizeHexColor(mainColor, prev.main || '#f43f5e'),
                sub: this.normalizeHexColor(subColor, prev.sub || '#f59e0b')
            };
            this.paintFloatingColors();
            if (this.settingsPanel) {
                const mainEl = this.settingsPanel.querySelector('#setting-float-color');
                const subEl = this.settingsPanel.querySelector('#setting-sub-float-color');
                if (mainEl) mainEl.value = this.floatingColors.main;
                if (subEl) subEl.value = this.floatingColors.sub;
                const mainDot = this.settingsPanel.querySelector('#m3u8-float-main-dot');
                const subDot = this.settingsPanel.querySelector('#m3u8-float-sub-dot');
                if (mainDot) mainDot.style.background = this.floatingColors.main;
                if (subDot) subDot.style.background = this.floatingColors.sub;
            }
        }

        applyTheme(theme) {
            const pref = ['system', 'light', 'dark'].includes(theme) ? theme : 'dark';
            let effective = pref;
            if (pref === 'system') {
                let dark = true;
                try {
                    const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
                    dark = mq ? mq.matches : true;
                } catch (_) { dark = true; }
                effective = dark ? 'dark' : 'light';
            }
            this.theme = pref;
            this.effectiveTheme = effective;
            try {
                document.documentElement.setAttribute('data-ark-ui-theme', effective);
                document.documentElement.setAttribute('data-ark-ui-theme-pref', pref);
            } catch (_) {}
            if (this.settingsPanel) {
                this.settingsPanel.querySelectorAll('.m3u8-theme-option').forEach(btn => {
                    const on = btn.dataset.themeValue === pref;
                    btn.classList.toggle('on', on);
                    btn.setAttribute('aria-checked', on ? 'true' : 'false');
                });
            }
            return effective;
        }

        initTheme() {
            const cfg = Utils.getConfig();
            this.applyTheme(cfg.theme || 'dark');
            this.applyAccent('blue');
            this.applyFloatingColors(cfg.floatingColor || '#f43f5e', cfg.subFloatingColor || '#f59e0b');
            if (this._themeMqBound || !window.matchMedia) return;
            this._themeMqBound = true;
            try {
                this._themeMq = window.matchMedia('(prefers-color-scheme: dark)');
                const onChange = () => { if (this.theme === 'system') this.applyTheme('system'); };
                if (this._themeMq.addEventListener) this._themeMq.addEventListener('change', onChange);
                else if (this._themeMq.addListener) this._themeMq.addListener(onChange);
            } catch (_) {}
        }

        injectLightTheme() {
            if (document.getElementById('m3u8-ark-light-theme-style')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-ark-light-theme-style';
            style.textContent = `
                /* ===== 悬浮条下方：每个视频一个播放按钮（分辨率/时长高亮） ===== */
                #m3u8-floating-ball #m3u8-float-play-list::-webkit-scrollbar { display: none; }
                #m3u8-floating-ball .m3u8-float-play-btn {
                    all: unset; box-sizing: border-box; display: inline-flex; align-items: center; gap: 5px;
                    height: 32px; padding: 0 11px 0 7px; border-radius: 11px;
                    border: 1px solid rgba(255,255,255,.42);
                    color: #fff; font-size: 11.5px; font-weight: 750; line-height: 1; letter-spacing: .1px;
                    white-space: nowrap; cursor: pointer; flex: none;
                    transition: transform .16s cubic-bezier(.2,.8,.2,1), filter .16s ease;
                }
                #m3u8-floating-ball .m3u8-float-play-btn:hover { transform: translateY(-2px) scale(1.04); filter: brightness(1.06) saturate(1.08); }
                #m3u8-floating-ball .m3u8-float-play-btn:active { transform: scale(.96); }
                #m3u8-floating-ball .m3u8-fpb-ico {
                    display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; flex:none; padding-left:1px; box-sizing:border-box;
                    border-radius:6px; background:rgba(255,255,255,.2); box-shadow:inset 0 1px 0 rgba(255,255,255,.34);
                    color:#fff; font-size:9px; font-weight:900; line-height:1;
                }
                #m3u8-floating-ball .m3u8-fpb-res {
                    display:inline-flex; align-items:center; justify-content:center; padding:2px 6px; border-radius:6px;
                    background:rgba(0,0,0,.2); color:#fde047; font-size:12px; font-weight:850; line-height:1.2; letter-spacing:.2px;
                    text-shadow:0 1px 2px rgba(0,0,0,.35);
                }
                #m3u8-floating-ball .m3u8-fpb-dur {
                    display:inline-flex; align-items:center; justify-content:center; padding:2px 6px; border-radius:6px;
                    background:rgba(0,0,0,.16); color:#5eead4; font-size:11px; font-weight:750; line-height:1.2; letter-spacing:.1px;
                    text-shadow:0 1px 2px rgba(0,0,0,.35);
                }
                /* ===== 白色主题 ===== */
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-app-panel {
                    background:linear-gradient(165deg,#ffffff 0%,#f8fafc 58%,#eef2f7 100%) !important;
                    border-color:rgba(15,23,42,.12) !important; color:#0f172a !important;
                    box-shadow:0 28px 78px rgba(15,23,42,.2),0 4px 14px rgba(15,23,42,.08),inset 0 1px 0 rgba(255,255,255,.95) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-header {
                    background:radial-gradient(ellipse at 0% 0%,rgba(var(--ark-accent-light-rgb),.1),transparent 52%),radial-gradient(ellipse at 88% 0%,rgba(56,189,248,.14),transparent 56%),linear-gradient(120deg,#ffffff,var(--ark-accent-bg-tint) 55%,#f0f9ff) !important;
                    border-bottom-color:rgba(15,23,42,.08) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-brand-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-brand-ver {
                    border-color:rgba(var(--ark-accent-rgb),.35) !important; background:rgba(var(--ark-accent-rgb),.08) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-brand-subtitle { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-sub-open-btn {
                    border-color:rgba(var(--ark-accent-rgb),.3) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                    box-shadow:0 4px 12px rgba(var(--ark-accent-rgb),.1) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-icon-btn {
                    border-color:rgba(15,23,42,.12) !important; background:#ffffff !important; color:#475569 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-icon-btn:hover {
                    background:#f1f5f9 !important; border-color:rgba(15,23,42,.2) !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-close-btn:hover {
                    background:#fef2f2 !important; border-color:#fecaca !important; color:#dc2626 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-summary {
                    background:rgba(248,250,252,.95) !important; border-bottom-color:rgba(15,23,42,.07) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-stat {
                    border-color:rgba(15,23,42,.08) !important; background:linear-gradient(160deg,#ffffff,#f8fafc) !important;
                    box-shadow:0 2px 8px rgba(15,23,42,.04) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-stat-head { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-stat strong { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-content { scrollbar-color:#cbd5e1 transparent !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-section { border-bottom-color:rgba(15,23,42,.06) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-section-icon {
                    border-color:rgba(var(--ark-accent-rgb),.22) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-strong) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-section-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-section-caption { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-count {
                    border-color:rgba(var(--ark-accent-rgb),.26) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card {
                    border-color:rgba(15,23,42,.09) !important; background:linear-gradient(150deg,#ffffff,#f8fafc) !important;
                    box-shadow:0 8px 22px rgba(15,23,42,.07),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card:hover {
                    border-color:rgba(var(--ark-accent-rgb),.32) !important;
                    box-shadow:0 12px 28px rgba(15,23,42,.1),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-url { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-badge {
                    border-color:rgba(var(--ark-accent-rgb),.25) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-res,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-res-badge {
                    border-color:rgba(56,189,248,.35) !important; background:#f0f9ff !important; color:#0369a1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-dur-badge {
                    border-color:rgba(148,163,184,.35) !important; background:#f8fafc !important; color:#475569 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url] {
                    border-color:rgba(15,23,42,.08) !important; background:#f8fafc !important; color:#475569 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url]:hover {
                    border-color:rgba(var(--ark-accent-rgb),.28) !important; background:var(--ark-accent-soft) !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url].on {
                    border-color:rgba(16,185,129,.35) !important; background:#ecfdf5 !important; color:#047857 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-pin-ico { background:var(--ark-accent-soft) !important; color:var(--ark-accent-strong) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url].on .m3u8-pin-ico {
                    background:#d1fae5 !important; color:#047857 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-pin-copy small.m3u8-pin-address { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-pin-addr {
                    border-color:rgba(56,189,248,.3) !important; background:#f0f9ff !important; color:#0369a1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url].on .m3u8-pin-addr {
                    border-color:rgba(16,185,129,.3) !important; background:#ecfdf5 !important; color:#047857 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-pin-empty { color:#94a3b8 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url].on .m3u8-pin-empty { color:#059669 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-pin-switch { background:#cbd5e1 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-pin-switch i { background:#ffffff !important; box-shadow:0 1px 3px rgba(15,23,42,.25) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url].on .m3u8-pin-switch { background:linear-gradient(135deg,#34d399,#10b981) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-tabs {
                    border-color:rgba(15,23,42,.08) !important; background:#f1f5f9 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-tab { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-tab:hover { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-tab.on {
                    color:#ffffff !important; background:linear-gradient(135deg,var(--ark-accent-strong),var(--ark-accent-light)) !important;
                    box-shadow:0 4px 10px rgba(var(--ark-accent-rgb),.22) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-filter {
                    border-color:rgba(15,23,42,.1) !important; background:#ffffff !important; color:#475569 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-filter:hover {
                    border-color:rgba(var(--ark-accent-rgb),.4) !important; color:var(--ark-accent-dark) !important; background:var(--ark-accent-soft) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-record-filter.on {
                    border-color:rgba(var(--ark-accent-rgb),.55) !important; color:var(--ark-accent-dark) !important; background:var(--ark-accent-soft) !important;
                    box-shadow:0 2px 8px rgba(var(--ark-accent-rgb),.12) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-quiet-btn {
                    border-color:rgba(15,23,42,.12) !important; background:#ffffff !important; color:#475569 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-quiet-btn:hover {
                    border-color:rgba(15,23,42,.22) !important; background:#f8fafc !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-danger-quiet-btn:not(:disabled) {
                    border-color:#fecaca !important; color:#dc2626 !important; background:#fef2f2 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-select-all-btn.is-active {
                    border-color:rgba(var(--ark-accent-rgb),.45) !important; color:var(--ark-accent-dark) !important; background:var(--ark-accent-soft) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-history-search {
                    border-color:rgba(15,23,42,.12) !important; background:#ffffff !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-history-search::placeholder { color:#94a3b8 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-search-toggle.is-active {
                    color:#ffffff !important; background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; border-color:transparent !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-card {
                    border-color:rgba(15,23,42,.09) !important; background:linear-gradient(150deg,#ffffff,#f8fafc) !important;
                    box-shadow:0 6px 18px rgba(15,23,42,.06) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-card:hover { border-color:rgba(var(--ark-accent-rgb),.28) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-meta { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-date { color:#94a3b8 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-progress-track { background:#e2e8f0 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-progress-fill { background:linear-gradient(90deg,var(--ark-accent-light),#38bdf8) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-progress-info { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-progress-info b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-note { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-note.warn { color:#b45309 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-note.err { color:#dc2626 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-task-note.ok { color:#047857 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-delete-btn {
                    background:#f1f5f9 !important; color:#475569 !important; border:1px solid #e2e8f0 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-cancel-btn {
                    background:#fef2f2 !important; color:#dc2626 !important; border:1px solid #fecaca !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-open-local-dir-btn,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-backend-open,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-backend-file {
                    background:#f0f9ff !important; color:#0369a1 !important; border:1px solid #bae6fd !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-group {
                    border-color:rgba(15,23,42,.09) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-head:hover { background:var(--ark-accent-soft) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-name { color:var(--ark-accent-dark) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-latest {
                    border-left-color:rgba(15,23,42,.12) !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-latest b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-count { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-fold-body {
                    border-top-color:rgba(15,23,42,.08) !important; background:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-empty {
                    border-color:rgba(15,23,42,.14) !important; background:#f8fafc !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-empty > span {
                    border-color:rgba(var(--ark-accent-rgb),.2) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-strong) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-empty strong { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-empty small { color:#94a3b8 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-footer {
                    background:#f8fafc !important; border-top-color:rgba(15,23,42,.08) !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-match-badge,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-match-badge {
                    border-color:rgba(15,23,42,.14) !important; background:#ffffff !important; color:#0f172a !important;
                    box-shadow:0 1px 4px rgba(15,23,42,.1) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-match-badge:hover,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-match-badge:hover {
                    border-color:var(--match-color,#22c55e) !important; background:#f8fafc !important;
                    box-shadow:0 4px 10px rgba(15,23,42,.12) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-match-name,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-match-name { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-match-word,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-match-word { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-match-count,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-match-count { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel {
                    background:radial-gradient(circle at 6% 0%,rgba(var(--ark-accent-light-rgb),.1),transparent 36%),radial-gradient(circle at 100% 0%,rgba(56,189,248,.12),transparent 42%),linear-gradient(165deg,#ffffff 0%,#f8fafc 55%,#f1f5f9 100%) !important;
                    color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-head {
                    border-bottom-color:rgba(15,23,42,.08) !important;
                    background:linear-gradient(120deg,#ffffff,#f8fafc) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-ico {
                    background:linear-gradient(145deg,var(--ark-accent-pale),var(--ark-accent-light) 52%,var(--ark-accent)) !important;
                    box-shadow:0 8px 20px rgba(var(--ark-accent-rgb),.24),inset 0 1px 0 rgba(255,255,255,.5) !important; color:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav {
                    border-right-color:rgba(15,23,42,.08) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn {
                    color:#64748b !important; background:transparent !important; border-color:transparent !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn:hover {
                    background:var(--ark-accent-soft) !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active {
                    color:var(--ark-accent-dark) !important; border-color:rgba(var(--ark-accent-rgb),.35) !important;
                    background:linear-gradient(135deg,var(--ark-accent-soft),var(--ark-accent-soft-2)) !important;
                    box-shadow:inset 0 1px 0 #ffffff,0 6px 16px rgba(var(--ark-accent-rgb),.1) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active::before {
                    background:linear-gradient(180deg,var(--ark-accent-pale),var(--ark-accent-light)) !important; box-shadow:0 0 10px rgba(var(--ark-accent-light-rgb),.4) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-ico {
                    background:#ffffff !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-ico {
                    background:rgba(var(--ark-accent-rgb),.14) !important; color:var(--ark-accent-strong) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy b { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy small { color:#94a3b8 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-copy b { color:var(--ark-accent-darkest) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-copy small { color:var(--ark-accent-dark) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main { scrollbar-color:#cbd5e1 transparent !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card {
                    border-color:rgba(15,23,42,.09) !important;
                    background:linear-gradient(155deg,#ffffff,#f8fafc) !important;
                    box-shadow:0 8px 22px rgba(15,23,42,.05),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico {
                    border-color:rgba(var(--ark-accent-rgb),.22) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-strong) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.local { border-color:rgba(var(--ark-accent-rgb),.24) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-strong) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.record { border-color:rgba(56,189,248,.3) !important; background:#f0f9ff !important; color:#0284c7 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.backend,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.ark { border-color:rgba(56,189,248,.32) !important; background:#f0f9ff !important; color:#0284c7 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.emby { border-color:rgba(16,185,129,.3) !important; background:#ecfdf5 !important; color:#047857 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.theme {
                    border-color:rgba(var(--ark-accent-rgb),.26) !important;
                    background:linear-gradient(135deg,var(--ark-accent-soft),#f0f9ff) !important; color:var(--ark-accent-strong) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-sub { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field > label { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field > small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-toggle-text > label { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-toggle-text > small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field-highlight {
                    border-color:rgba(var(--ark-accent-rgb),.2) !important; background:var(--ark-accent-soft) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-divider { background:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"],
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"],
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel select,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"] {
                    border-color:rgba(15,23,42,.16) !important; background:#ffffff !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:hover,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:hover,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel select:hover { border-color:rgba(var(--ark-accent-rgb),.4) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:focus,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:focus,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel select:focus,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"]:focus {
                    border-color:var(--ark-accent) !important; box-shadow:0 0 0 3px rgba(var(--ark-accent-rgb),.13) !important; background:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row input[type="range"] { accent-color:var(--ark-accent) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row span {
                    border-color:var(--ark-accent-border-3) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-scale { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row {
                    border-color:rgba(15,23,42,.07) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row i { background:var(--ark-accent) !important; box-shadow:0 0 7px rgba(var(--ark-accent-rgb),.45) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row span { color:#475569 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-note {
                    border-color:rgba(148,163,184,.35) !important; background:#f8fafc !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-note.m3u8-match-scope-note {
                    border-color:#bae6fd !important; background:#f0f9ff !important; color:#0369a1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-retention-presets button {
                    border-color:#e2e8f0 !important; background:#ffffff !important; color:#475569 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-retention-presets button:hover {
                    border-color:var(--ark-accent-border-2) !important; color:var(--ark-accent-dark) !important; background:var(--ark-accent-soft) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-retention-presets button.on {
                    border-color:var(--ark-accent-mid) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch i {
                    border-color:#cbd5e1 !important; background:#cbd5e1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch i::after { background:#ffffff !important; box-shadow:0 1px 4px rgba(15,23,42,.25) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch input:checked + i {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; border-color:rgba(var(--ark-accent-rgb),.5) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn {
                    border-color:var(--ark-accent-border-3) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn:hover {
                    background:var(--ark-accent-soft-2) !important; border-color:var(--ark-accent-border-2) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status.ok { color:#0284c7 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status.err { color:#dc2626 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-backend-status { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-conn-card {
                    border-color:#bae6fd !important; background:linear-gradient(150deg,#f0f9ff,#ffffff) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-backend-state {
                    border-color:#cbd5e1 !important; background:#ffffff !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-backend-state.on {
                    border-color:#7dd3fc !important; background:#f0f9ff !important; color:#0369a1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-backend-state.warn {
                    border-color:var(--ark-accent-border-3) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-foot {
                    border-top-color:rgba(15,23,42,.08) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option {
                    border-color:rgba(15,23,42,.1) !important; background:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option:hover {
                    border-color:rgba(var(--ark-accent-rgb),.38) !important; background:var(--ark-accent-soft) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on {
                    border-color:rgba(var(--ark-accent-rgb),.6) !important;
                    background:linear-gradient(135deg,var(--ark-accent-soft),var(--ark-accent-soft-2)) !important;
                    box-shadow:inset 0 0 0 1px rgba(var(--ark-accent-rgb),.14) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-ico {
                    background:var(--ark-accent-soft) !important; color:var(--ark-accent-strong) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on .m3u8-theme-ico {
                    background:rgba(var(--ark-accent-rgb),.16) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-copy b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-copy small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on .m3u8-theme-copy b { color:var(--ark-accent-darkest) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on .m3u8-theme-copy small { color:var(--ark-accent-dark) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-push-overlay,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-fp-overlay { background:rgba(15,23,42,.42) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-dialog {
                    border-color:rgba(15,23,42,.12) !important; background:linear-gradient(175deg,#ffffff,#f8fafc) !important; color:#0f172a !important;
                    box-shadow:0 30px 80px rgba(15,23,42,.22),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-head {
                    background:linear-gradient(120deg,#ffffff,var(--ark-accent-soft) 60%,#f0f9ff) !important; border-bottom-color:rgba(15,23,42,.08) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-desc { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-body { scrollbar-color:#cbd5e1 transparent !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-titlebox,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-sec {
                    border-color:rgba(15,23,42,.09) !important; background:linear-gradient(150deg,#ffffff,#f8fafc) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-titlebox { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-titlebox b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-sec-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-sec-title span { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-prefix {
                    border-color:rgba(var(--ark-accent-rgb),.28) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-prefix:hover { border-color:rgba(var(--ark-accent-rgb),.5) !important; background:var(--ark-accent-soft-2) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-prefix.on {
                    border-color:transparent !important; background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; color:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-match { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-match.ok { color:#047857 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-match.warn { color:#b45309 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand {
                    border-color:rgba(15,23,42,.1) !important; background:#ffffff !important; color:#334155 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand:hover { border-color:rgba(var(--ark-accent-rgb),.35) !important; background:var(--ark-accent-soft) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand.on {
                    border-color:rgba(var(--ark-accent-rgb),.6) !important; background:var(--ark-accent-soft) !important;
                    box-shadow:inset 0 0 0 1px rgba(var(--ark-accent-rgb),.12) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-radio { border-color:#94a3b8 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand.on .m3u8-push-radio { border-color:var(--ark-accent) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand.on .m3u8-push-radio::after { background:var(--ark-accent) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand-name { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand-path { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-tag { background:#ecfdf5 !important; color:#047857 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-titlebox .m3u8-push-author-pill,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-cand .m3u8-push-tag.author {
                    border-color:var(--ark-accent-border-2) !important;
                    background:linear-gradient(135deg,var(--ark-accent-soft),var(--ark-accent-soft-2)) !important;
                    color:var(--ark-accent-dark) !important;
                    box-shadow:0 2px 8px rgba(var(--ark-accent-rgb),.12) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-targetbox {
                    border-color:#cbd5e1 !important; background:#f8fafc !important; color:#64748b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-targetbox.on {
                    border-color:#86efac !important; background:#ecfdf5 !important; color:#047857 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-targetbox b { color:#065f46 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-hint { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-btn.ghost {
                    border-color:#cbd5e1 !important; background:#ffffff !important; color:#334155 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-btn.primary {
                    background:linear-gradient(135deg,#38bdf8,#3b82f6) !important; color:#ffffff !important;
                    box-shadow:0 5px 16px rgba(59,130,246,.22) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-manual-row select,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-manual-row input {
                    border-color:#cbd5e1 !important; background:#ffffff !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-scope-path { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-scope-dirs {
                    border-color:rgba(15,23,42,.1) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-scope-dir { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-scope-dir:hover { background:var(--ark-accent-soft) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-scope-empty { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-push-foot {
                    border-top-color:rgba(15,23,42,.08) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice {
                    border-color:rgba(15,23,42,.1) !important; background:#ffffff !important; color:#334155 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice span { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice:hover { border-color:rgba(var(--ark-accent-rgb),.38) !important; background:var(--ark-accent-soft) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on {
                    border-color:rgba(var(--ark-accent-rgb),.6) !important; background:var(--ark-accent-soft) !important;
                    box-shadow:inset 0 0 0 1px rgba(var(--ark-accent-rgb),.12) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on b { color:var(--ark-accent-darkest) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on span { color:var(--ark-accent-dark) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-rule {
                    color:#64748b !important; border-color:rgba(15,23,42,.16) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch {
                    border-color:rgba(15,23,42,.1) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-resume-hint { color:var(--ark-accent-dark) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-addrow input {
                    border-color:rgba(15,23,42,.14) !important; background:#ffffff !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item {
                    border-color:rgba(15,23,42,.12) !important; background:#ffffff !important; color:#334155 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item.on {
                    border-color:rgba(var(--ark-accent-rgb),.5) !important; background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-label { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-inline-label { color:var(--ark-accent-dark) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-hint,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-note {
                    color:#047857 !important; background:rgba(16,185,129,.1) !important; border-color:rgba(16,185,129,.3) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-dialog {
                    border-color:rgba(15,23,42,.12) !important; color:#0f172a !important;
                    background:radial-gradient(circle at 10% 0%,rgba(var(--ark-accent-rgb),.08),transparent 42%),linear-gradient(170deg,#ffffff,#f8fafc) !important;
                    box-shadow:0 30px 80px rgba(15,23,42,.24),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-head { border-bottom-color:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-sub { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-body { scrollbar-color:#cbd5e1 transparent !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item {
                    border-color:rgba(15,23,42,.09) !important; background:linear-gradient(150deg,#ffffff,#f8fafc) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-name { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-type {
                    border-color:#a7f3d0 !important; background:#ecfdf5 !important; color:#047857 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-type.ark {
                    border-color:#bae6fd !important; background:#f0f9ff !important; color:#0369a1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-meta,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-path { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act {
                    border-color:#e2e8f0 !important; background:#ffffff !important; color:#334155 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act:hover {
                    background:#f8fafc !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.primary {
                    border-color:transparent !important; background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; color:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.danger {
                    border-color:#fecaca !important; background:#fef2f2 !important; color:#b91c1c !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.danger:hover {
                    background:#fee2e2 !important; color:#991b1b !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh {
                    border-color:rgba(15,23,42,.09) !important; background:linear-gradient(150deg,#ffffff,#f8fafc) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh-name { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh-meta { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-loading { color:#0369a1 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item.editing {
                    border-color:rgba(14,165,233,.4) !important; box-shadow:inset 0 0 0 1px rgba(14,165,233,.08) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-label { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-input {
                    border-color:#bae6fd !important; background:#ffffff !important; color:#0f172a !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-input:focus {
                    border-color:#0ea5e9 !important; box-shadow:0 0 0 3px rgba(14,165,233,.14) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu {
                    border-color:rgba(15,23,42,.12) !important; color:#0f172a !important;
                    background:radial-gradient(circle at 10% 0%,rgba(var(--ark-accent-rgb),.08),transparent 42%),linear-gradient(170deg,#ffffff,#f8fafc) !important;
                    box-shadow:0 18px 48px rgba(15,23,42,.2),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu-title { color:#64748b !important; border-bottom-color:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu-item { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu-item:hover { background:#f1f5f9 !important; color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu-item.danger { color:#b91c1c !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu-item.danger:hover { background:#fef2f2 !important; color:#991b1b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-badge-menu-sep { background:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-empty { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-dialog {
                    border-color:rgba(15,23,42,.12) !important; background:linear-gradient(180deg,#ffffff,#f8fafc) !important; color:#0f172a !important;
                    box-shadow:0 30px 80px rgba(15,23,42,.24),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-head {
                    background:linear-gradient(120deg,#ffffff,#f8fafc) !important; border-bottom-color:rgba(15,23,42,.08) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-title { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-head-btn {
                    border-color:#e2e8f0 !important; background:#ffffff !important; color:#334155 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-head-btn:hover { background:#f8fafc !important; color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-foot { color:#64748b !important; border-top-color:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-player-playlist { background:#f8fafc !important; border-top-color:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-ppl-label { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-ppl-btn { border-color:#e2e8f0 !important; background:#ffffff !important; color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-ppl-btn:hover { background:#f1f5f9 !important; color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-ppl-btn.on { border-color:transparent !important; background:linear-gradient(135deg,#6366f1,#4f46e5) !important; color:#fff !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-ppl-idx { background:rgba(15,23,42,.08) !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container .m3u8-ppl-btn.on .m3u8-ppl-idx { background:rgba(255,255,255,.26) !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button {
                    background:#ffffff !important; color:#0f172a !important; border-color:rgba(15,23,42,.14) !important;
                    box-shadow:0 8px 22px rgba(15,23,42,.16),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button .m3u8-magnet-count {
                    background:var(--ark-accent-soft) !important; color:var(--ark-accent-dark) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button .m3u8-magnet-bar-meta {
                    border-left-color:rgba(15,23,42,.14) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button .m3u8-magnet-bar-res { color:#0369a1 !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button .m3u8-magnet-bar-dur { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button:hover .m3u8-magnet-bar-meta,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button.open .m3u8-magnet-bar-meta {
                    border-left-color:rgba(255,255,255,.38) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button:hover .m3u8-magnet-bar-res,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button.open .m3u8-magnet-bar-res { color:#ffffff !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button:hover .m3u8-magnet-bar-dur,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button.open .m3u8-magnet-bar-dur { color:rgba(255,255,255,.88) !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button:hover,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button.open {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; color:#ffffff !important;
                    border-color:var(--ark-accent-border) !important; box-shadow:0 10px 26px rgba(var(--ark-accent-light-rgb),.34),inset 0 1px 0 rgba(255,255,255,.28) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button:hover .m3u8-magnet-count,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-root > button.open .m3u8-magnet-count {
                    background:rgba(255,255,255,.22) !important; color:#ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-pop {
                    border-color:rgba(var(--ark-accent-rgb),.2) !important; background:linear-gradient(165deg,#ffffff,#f8fafc) !important; color:#0f172a !important;
                    box-shadow:0 22px 54px rgba(15,23,42,.2),0 0 0 1px rgba(15,23,42,.06),inset 0 1px 0 #ffffff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-card-title,
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-card-head { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-badge {
                    border-color:#7dd3fc !important; background:#f0f9ff !important; color:#0369a1 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-dur {
                    color:#64748b !important; background:var(--ark-accent-soft) !important; border-color:var(--ark-accent-border-3) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-item {
                    border-color:rgba(15,23,42,.08) !important; background:#f8fafc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-item:hover {
                    border-color:#7dd3fc !important; background:#f0f9ff !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-item-title { color:#334155 !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-list { scrollbar-color:#cbd5e1 transparent !important; }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-mini {
                    color:var(--ark-accent-dark) !important; background:var(--ark-accent-soft) !important; border-color:var(--ark-accent-border-2) !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-mini.push {
                    color:#0369a1 !important; background:#f0f9ff !important; border-color:#7dd3fc !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-magnet-layer .m3u8-magnet-mini.play {
                    color:#047857 !important; background:#ecfdf5 !important; border-color:#6ee7b7 !important;
                }
                html[data-ark-ui-theme="light"] #m3u8-floating-ball > div { border-color:#ffffff !important; }
                html[data-ark-ui-theme="light"] #m3u8-floating-ball .m3u8-fpb-res { color:#fde047 !important; }
                html[data-ark-ui-theme="light"] #m3u8-floating-ball .m3u8-fpb-dur { color:#5eead4 !important; }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        injectAccentTheme() {
            if (document.getElementById('m3u8-ark-accent-style')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-ark-accent-style';
            style.textContent = `
                /* v0.5 起只保留「宝石蓝」主题主色 */
                html {
                    --ark-accent:#3b82f6;
                    --ark-accent-light:#60a5fa;
                    --ark-accent-mid:#60a5fa;
                    --ark-accent-strong:#2563eb;
                    --ark-accent-dark:#1d4ed8;
                    --ark-accent-darkest:#1e3a8a;
                    --ark-accent-soft:#eff6ff;
                    --ark-accent-soft-2:#dbeafe;
                    --ark-accent-soft-3:#e0ecff;
                    --ark-accent-pale:#bfdbfe;
                    --ark-accent-border:#93c5fd;
                    --ark-accent-border-2:#93c5fd;
                    --ark-accent-border-3:#bfdbfe;
                    --ark-accent-bg-tint:#f5f9ff;
                    --ark-accent-rgb:59,130,246;
                    --ark-accent-light-rgb:96,165,250;
                    --ark-accent-pale-rgb:191,219,254;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-extra {
                    margin-top:12px; padding-top:12px; border-top:1px dashed rgba(148,163,184,.18);
                    display:flex; flex-direction:column; gap:11px;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-block {
                    display:flex; flex-direction:column; gap:7px;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-label {
                    display:flex; align-items:baseline; gap:8px; min-width:0;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-label span {
                    color:#e8eef8; font-size:11.5px; font-weight:750; letter-spacing:.15px; white-space:nowrap;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-label small {
                    color:#8c9bb5; font-size:9.5px; line-height:1.3; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-colors {
                    display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field {
                    display:flex; align-items:center; gap:9px; min-width:0; padding:8px 9px;
                    border:1px solid rgba(148,163,184,.2); border-radius:11px; background:rgba(9,11,16,.42);
                    cursor:pointer; transition:border-color .15s ease,background .15s ease;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field:hover {
                    border-color:rgba(var(--ark-accent-light-rgb),.48); background:rgba(var(--ark-accent-light-rgb),.08);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-dot {
                    width:24px; height:24px; flex:none; border-radius:50%;
                    border:2px solid rgba(255,255,255,.22); background:#f43f5e;
                    box-shadow:0 3px 10px rgba(0,0,0,.35);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-copy {
                    display:flex; flex-direction:column; gap:1px; min-width:0; flex:1;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-copy b {
                    color:#eef2f8; font-size:11.5px; font-weight:700; line-height:1.25; white-space:nowrap;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-copy small {
                    color:#94a0b4; font-size:9.5px; line-height:1.3; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field input[type="color"] {
                    width:34px; height:30px; flex:none; padding:0; margin:0; border:1px solid rgba(255,255,255,.18);
                    border-radius:8px; background:transparent; cursor:pointer; overflow:hidden; appearance:none; -webkit-appearance:none;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field input[type="color"]::-webkit-color-swatch-wrapper { padding:2px; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field input[type="color"]::-webkit-color-swatch { border:none; border-radius:5px; }
                /* ===== 检测分辨率 ===== */
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-modes { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:7px; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-mode {
                    all:unset; box-sizing:border-box; display:flex; align-items:center; justify-content:center;
                    height:32px; padding:0 8px; border:1px solid rgba(148,163,184,.2); border-radius:10px;
                    background:rgba(9,11,16,.42); color:#cbd5e1; cursor:pointer;
                    font-family:inherit; font-size:11.5px; font-weight:650; line-height:1; white-space:nowrap;
                    transition:border-color .15s ease,background .15s ease,color .15s ease;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-mode:hover { border-color:rgba(var(--ark-accent-light-rgb),.5); background:rgba(var(--ark-accent-light-rgb),.1); color:#f8fafc; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-mode.on {
                    border-color:transparent; color:#fff;
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent-strong));
                    box-shadow:0 5px 14px rgba(var(--ark-accent-rgb),.32);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-checks { display:flex; flex-wrap:wrap; gap:7px; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-checks[hidden] { display:none; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-check {
                    display:inline-flex; align-items:center; gap:6px; padding:6px 10px; border:1px solid rgba(148,163,184,.2);
                    border-radius:999px; background:rgba(9,11,16,.42); color:#cbd5e1; cursor:pointer;
                    font-size:11px; font-weight:650; line-height:1; white-space:nowrap;
                    transition:border-color .15s ease,background .15s ease,color .15s ease;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-check input { width:13px; height:13px; margin:0; accent-color:var(--ark-accent-light); cursor:pointer; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-check:has(input:checked) { border-color:rgba(var(--ark-accent-light-rgb),.55); background:rgba(var(--ark-accent-light-rgb),.16); color:#fff; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-mode,
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-check {
                    border-color:rgba(15,23,42,.12); background:rgba(248,250,252,.9); color:#334155;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-mode:hover { background:#ffffff; color:#0f172a; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-mode.on { border-color:transparent; color:#fff; background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent-strong)); }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-quality-check:has(input:checked) { border-color:var(--ark-accent-border); background:var(--ark-accent-soft); color:#0f172a; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-extra {
                    border-top-color:rgba(15,23,42,.1);
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-label span { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-appearance-label small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field {
                    border-color:rgba(15,23,42,.12); background:rgba(248,250,252,.9);
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field:hover {
                    border-color:rgba(var(--ark-accent-rgb),.4); background:#ffffff;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-copy b { color:#0f172a !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-copy small { color:#64748b !important; }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-float-color-field input[type="color"] {
                    border-color:rgba(15,23,42,.16);
                }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        injectArkTheme() {
            if (document.getElementById('m3u8-ark-theme-style')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-ark-theme-style';
            style.textContent = `
                /* ===== ARK v0.1 深林翡翠 + 琥珀主题 ===== */
                #m3u8-downloader-pro-container .m3u8-app-panel {
                    background:linear-gradient(165deg,#0f1117 0%,#141821 55%,#0b0d12 100%) !important;
                    border-color:rgba(var(--ark-accent-light-rgb),.2) !important;
                    box-shadow:0 32px 90px rgba(0,0,0,.62),0 4px 16px rgba(0,0,0,.26),inset 0 1px 0 rgba(255,255,255,.07) !important;
                }
                #m3u8-downloader-pro-container .m3u8-app-panel.m3u8-settings-open {
                    width:min(760px, calc(100vw - 24px)) !important;
                    height:min(600px, calc(100vh - 24px)) !important;
                    max-height:min(600px, calc(100vh - 24px)) !important;
                }
                #m3u8-downloader-pro-container .m3u8-header {
                    background:radial-gradient(ellipse at 0% 0%,rgba(var(--ark-accent-light-rgb),.2),transparent 54%),radial-gradient(ellipse at 88% 0%,rgba(var(--ark-accent-light-rgb),.28),transparent 58%),linear-gradient(120deg,#1a1d27,#0d0f15) !important;
                    border-bottom-color:rgba(var(--ark-accent-light-rgb),.12) !important;
                }
                #m3u8-downloader-pro-container .m3u8-brand-icon {
                    background:linear-gradient(145deg,var(--ark-accent-pale),var(--ark-accent-light) 52%,var(--ark-accent-strong)) !important;
                    box-shadow:0 8px 20px rgba(var(--ark-accent-light-rgb),.34),inset 0 1px 0 rgba(255,255,255,.48) !important;
                }
                #m3u8-downloader-pro-container .m3u8-brand-ver {
                    border-color:rgba(var(--ark-accent-light-rgb),.42) !important; background:rgba(var(--ark-accent-light-rgb),.14) !important; color:var(--ark-accent-border) !important;
                }
                #m3u8-downloader-pro-container .m3u8-brand-subtitle { color:#94a0b4 !important; }
                #m3u8-downloader-pro-container .m3u8-sub-open-btn {
                    border-color:rgba(var(--ark-accent-light-rgb),.32) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-border) !important;
                }
                #m3u8-downloader-pro-container .m3u8-sub-open-btn:hover { background:rgba(var(--ark-accent-light-rgb),.22) !important; }
                #m3u8-downloader-pro-container .m3u8-summary {
                    background:rgba(12,14,20,.52) !important; border-bottom-color:rgba(var(--ark-accent-light-rgb),.1) !important;
                }
                #m3u8-downloader-pro-container .m3u8-stat {
                    border-color:rgba(var(--ark-accent-light-rgb),.13) !important;
                    background:linear-gradient(160deg,rgba(var(--ark-accent-light-rgb),.08),rgba(255,255,255,.014)) !important;
                }
                #m3u8-downloader-pro-container .m3u8-stat-purple .m3u8-stat-head i,
                #m3u8-downloader-pro-container .m3u8-stat-purple .m3u8-stat-dot { background:var(--ark-accent-light) !important; box-shadow:0 0 8px rgba(var(--ark-accent-light-rgb),.65) !important; }
                #m3u8-downloader-pro-container .m3u8-stat-blue .m3u8-stat-head i,
                #m3u8-downloader-pro-container .m3u8-stat-blue .m3u8-stat-dot { background:#38bdf8 !important; box-shadow:0 0 8px rgba(56,189,248,.6) !important; }
                #m3u8-downloader-pro-container .m3u8-stat-green .m3u8-stat-head i,
                #m3u8-downloader-pro-container .m3u8-stat-green .m3u8-stat-dot { background:#fbbf24 !important; box-shadow:0 0 8px rgba(var(--ark-accent-light-rgb),.55) !important; }
                #m3u8-downloader-pro-container .m3u8-stat-head { color:#94a0b4 !important; }
                #m3u8-downloader-pro-container .m3u8-content { scrollbar-color:#3a3f4f transparent; }
                #m3u8-downloader-pro-container .m3u8-section { border-bottom-color:rgba(var(--ark-accent-light-rgb),.08) !important; }
                #m3u8-downloader-pro-container .m3u8-section-icon {
                    border-color:rgba(var(--ark-accent-light-rgb),.24) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-light) !important;
                }
                #m3u8-downloader-pro-container .m3u8-section-caption { color:#8b95a7 !important; }
                #m3u8-downloader-pro-container .m3u8-count {
                    border-color:rgba(var(--ark-accent-light-rgb),.28) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-border) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-card {
                    border-color:rgba(var(--ark-accent-light-rgb),.14) !important;
                    background:linear-gradient(150deg,rgba(22,25,35,.72),rgba(11,13,19,.88)) !important;
                    box-shadow:0 10px 26px rgba(0,0,0,.2),inset 0 1px 0 rgba(255,255,255,.035) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-card:hover {
                    border-color:rgba(var(--ark-accent-light-rgb),.42) !important;
                    box-shadow:0 14px 32px rgba(0,0,0,.26),inset 0 1px 0 rgba(255,255,255,.05) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-icon {
                    background:linear-gradient(145deg,var(--ark-accent-light),var(--ark-accent-light) 55%,var(--ark-accent)) !important;
                    box-shadow:0 6px 14px rgba(var(--ark-accent-light-rgb),.28),inset 0 1px 0 rgba(255,255,255,.32) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-badge {
                    border-color:rgba(var(--ark-accent-light-rgb),.3) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:#7dd3fc !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-res {
                    border-color:rgba(var(--ark-accent-light-rgb),.34) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-border) !important;
                }
                #m3u8-downloader-pro-container .m3u8-dur-badge {
                    border-color:rgba(56,189,248,.26) !important; background:rgba(56,189,248,.1) !important; color:#bae6fd !important;
                }
                #m3u8-downloader-pro-container button.m3u8-download-btn {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important;
                    box-shadow:0 6px 16px rgba(var(--ark-accent-light-rgb),.28) !important;
                }
                #m3u8-downloader-pro-container button.m3u8-push-btn {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent-strong)) !important;
                    box-shadow:0 6px 16px rgba(var(--ark-accent-light-rgb),.26) !important;
                }
                #m3u8-downloader-pro-container button.m3u8-push-btn.is-pinned {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important;
                    box-shadow:0 6px 16px rgba(var(--ark-accent-light-rgb),.26) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url] {
                    border-color:rgba(var(--ark-accent-light-rgb),.16) !important; background:rgba(var(--ark-accent-light-rgb),.035) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url]:hover {
                    border-color:rgba(var(--ark-accent-light-rgb),.4) !important; background:rgba(var(--ark-accent-light-rgb),.07) !important;
                }
                #m3u8-downloader-pro-container .m3u8-media-card > button[data-pin-url].on {
                    border-color:rgba(var(--ark-accent-light-rgb),.42) !important; background:rgba(var(--ark-accent-light-rgb),.08) !important; color:var(--ark-accent-soft-3) !important;
                }
                #m3u8-downloader-pro-container .m3u8-record-tabs {
                    border-color:rgba(var(--ark-accent-light-rgb),.16) !important; background:rgba(9,11,16,.58) !important;
                }
                #m3u8-downloader-pro-container .m3u8-record-tab { color:#94a0b4 !important; }
                #m3u8-downloader-pro-container .m3u8-record-tab:hover { color:#e2e8f0 !important; }
                #m3u8-downloader-pro-container .m3u8-record-tab.on {
                    color:#fff !important; background:linear-gradient(135deg,var(--ark-accent-strong),var(--ark-accent-light)) !important; box-shadow:0 4px 10px rgba(var(--ark-accent-light-rgb),.26) !important;
                }
                #m3u8-downloader-pro-container .m3u8-record-filter {
                    border-color:rgba(var(--ark-accent-light-rgb),.18) !important; background:rgba(var(--ark-accent-light-rgb),.03) !important; color:#a8b3c4 !important;
                }
                #m3u8-downloader-pro-container .m3u8-record-filter:hover {
                    border-color:rgba(var(--ark-accent-light-rgb),.45) !important; color:var(--ark-accent-soft-3) !important; background:rgba(var(--ark-accent-light-rgb),.08) !important;
                }
                #m3u8-downloader-pro-container .m3u8-record-filter.on {
                    border-color:rgba(var(--ark-accent-light-rgb),.72) !important; color:#fff !important;
                    background:linear-gradient(135deg,rgba(var(--ark-accent-light-rgb),.34),rgba(var(--ark-accent-light-rgb),.2)) !important;
                    box-shadow:0 3px 10px rgba(var(--ark-accent-light-rgb),.2) !important;
                }
                #m3u8-downloader-pro-container .m3u8-task-card {
                    border-color:rgba(var(--ark-accent-light-rgb),.13) !important;
                    background:linear-gradient(150deg,rgba(22,25,35,.62),rgba(11,13,19,.86)) !important;
                    box-shadow:0 8px 22px rgba(0,0,0,.18) !important;
                }
                #m3u8-downloader-pro-container .m3u8-task-card:hover { border-color:rgba(var(--ark-accent-light-rgb),.34) !important; }
                #m3u8-downloader-pro-container .m3u8-quiet-btn {
                    border-color:rgba(var(--ark-accent-light-rgb),.18) !important; background:rgba(var(--ark-accent-light-rgb),.04) !important; color:#a8b3c4 !important;
                }
                #m3u8-downloader-pro-container .m3u8-quiet-btn:hover { border-color:rgba(var(--ark-accent-light-rgb),.4) !important; color:var(--ark-accent-soft-3) !important; }
                #m3u8-downloader-pro-container .m3u8-icon-btn:hover {
                    background:rgba(var(--ark-accent-light-rgb),.16) !important; border-color:rgba(var(--ark-accent-light-rgb),.3) !important; color:var(--ark-accent-pale) !important;
                }
                #m3u8-downloader-pro-container #m3u8-close-btn:hover {
                    background:rgba(var(--ark-accent-rgb),.16) !important; border-color:rgba(var(--ark-accent-rgb),.32) !important; color:var(--ark-accent-border-2) !important;
                }
                #m3u8-downloader-pro-container .m3u8-footer {
                    background:rgba(9,11,16,.66) !important; border-top-color:rgba(var(--ark-accent-light-rgb),.08) !important; color:#7c8698 !important;
                }
                #m3u8-downloader-pro-container .m3u8-res-badge {
                    border-color:rgba(var(--ark-accent-light-rgb),.34) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-border) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-dialog {
                    border-color:rgba(var(--ark-accent-light-rgb),.22) !important;
                    background:linear-gradient(175deg,#151822,#0a0c11) !important;
                    box-shadow:0 30px 90px rgba(0,0,0,.65),inset 0 1px 0 rgba(255,255,255,.06) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-head {
                    background:radial-gradient(ellipse at 0% 0%,rgba(var(--ark-accent-light-rgb),.16),transparent 55%),linear-gradient(120deg,#1a1d27,#0e1017) !important;
                    border-bottom-color:rgba(var(--ark-accent-light-rgb),.1) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-desc { color:#8b95a7 !important; }
                #m3u8-downloader-pro-container .m3u8-push-titlebox,
                #m3u8-downloader-pro-container .m3u8-push-sec {
                    border-color:rgba(var(--ark-accent-light-rgb),.15) !important;
                    background:linear-gradient(150deg,rgba(22,25,35,.58),rgba(11,13,19,.82)) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-titlebox { color:#dbe3ef !important; }
                #m3u8-downloader-pro-container .m3u8-push-sec-title span { color:#8b95a7 !important; }
                #m3u8-downloader-pro-container .m3u8-push-prefix {
                    border-color:rgba(var(--ark-accent-light-rgb),.28) !important; background:rgba(var(--ark-accent-light-rgb),.1) !important; color:var(--ark-accent-pale) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-prefix:hover { border-color:rgba(var(--ark-accent-light-rgb),.5) !important; background:rgba(var(--ark-accent-light-rgb),.14) !important; color:var(--ark-accent-pale) !important; }
                #m3u8-downloader-pro-container .m3u8-push-prefix.on {
                    border-color:transparent !important; background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; color:#fff !important;
                    box-shadow:0 4px 12px rgba(var(--ark-accent-light-rgb),.3) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-cand {
                    border-color:rgba(var(--ark-accent-light-rgb),.14) !important; background:rgba(var(--ark-accent-light-rgb),.03) !important; color:#e2e8f0 !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-cand:hover { border-color:rgba(var(--ark-accent-light-rgb),.4) !important; background:rgba(var(--ark-accent-light-rgb),.08) !important; }
                #m3u8-downloader-pro-container .m3u8-push-cand.on { border-color:rgba(var(--ark-accent-light-rgb),.66) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; box-shadow:inset 0 0 0 1px rgba(var(--ark-accent-light-rgb),.16) !important; }
                #m3u8-downloader-pro-container .m3u8-push-cand.on .m3u8-push-radio { border-color:var(--ark-accent-light) !important; }
                #m3u8-downloader-pro-container .m3u8-push-cand.on .m3u8-push-radio::after { background:var(--ark-accent-light) !important; }
                #m3u8-downloader-pro-container .m3u8-push-cand-name { color:#f8fafc !important; }
                #m3u8-downloader-pro-container .m3u8-push-cand-path { color:#8b95a7 !important; }
                #m3u8-downloader-pro-container .m3u8-push-btn.primary {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; box-shadow:0 5px 16px rgba(var(--ark-accent-light-rgb),.26) !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-btn.ghost {
                    border-color:rgba(var(--ark-accent-light-rgb),.22) !important; background:rgba(var(--ark-accent-light-rgb),.05) !important; color:#dbe3ef !important;
                }
                #m3u8-downloader-pro-container .m3u8-push-foot {
                    background:rgba(9,11,16,.62) !important; border-top-color:rgba(var(--ark-accent-light-rgb),.1) !important;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-dialog {
                    border-color:rgba(var(--ark-accent-light-rgb),.22) !important;
                    background:radial-gradient(circle at 10% 0%,rgba(var(--ark-accent-light-rgb),.14),transparent 42%),linear-gradient(170deg,#151822,#0a0c11) !important;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item {
                    border-color:rgba(var(--ark-accent-light-rgb),.14) !important;
                    background:linear-gradient(150deg,rgba(22,25,35,.68),rgba(11,13,19,.86)) !important;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.primary {
                    border-color:rgba(var(--ark-accent-light-rgb),.45) !important; background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important;
                }
                #m3u8-downloader-pro-container #m3u8-floating-ball {
                    background:linear-gradient(145deg,var(--ark-accent-mid) 0%,var(--ark-accent) 44%,var(--ark-accent-strong) 100%) !important;
                }
                /* ===== 设置中心重绘：宽屏双栏 + 翡翠琥珀配色 ===== */
                #m3u8-downloader-pro-container #m3u8-settings-panel {
                    background:radial-gradient(circle at 6% 0%,rgba(var(--ark-accent-light-rgb),.13),transparent 36%),radial-gradient(circle at 100% 0%,rgba(var(--ark-accent-light-rgb),.17),transparent 42%),linear-gradient(165deg,#12151d 0%,#0f1218 55%,#0a0c10 100%) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-head {
                    padding:11px 16px 10px !important;
                    border-bottom-color:rgba(var(--ark-accent-light-rgb),.13) !important;
                    background:linear-gradient(120deg,rgba(22,25,35,.82),rgba(11,13,19,.52)) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-ico {
                    width:36px !important; height:36px !important; border-radius:11px !important;
                    background:linear-gradient(145deg,var(--ark-accent-pale),var(--ark-accent-light) 52%,var(--ark-accent)) !important;
                    box-shadow:0 8px 20px rgba(var(--ark-accent-light-rgb),.32),inset 0 1px 0 rgba(255,255,255,.48) !important;
                    color:#fff !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title b { color:#f8fafc !important; font-size:16px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-title small { color:#9aa6b8 !important; font-size:11px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-shell { min-height:0 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav {
                    width:146px !important; padding:10px 8px !important; gap:6px !important;
                    border-right-color:rgba(var(--ark-accent-light-rgb),.12) !important; background:rgba(7,9,13,.5) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn {
                    gap:7px !important; padding:8px 10px 8px 8px !important; border-radius:11px !important; color:#a8b4c8 !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn:hover { background:rgba(var(--ark-accent-light-rgb),.08) !important; color:#e2e8f0 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active {
                    color:var(--ark-accent-soft) !important; border-color:rgba(var(--ark-accent-light-rgb),.42) !important;
                    background:linear-gradient(135deg,rgba(var(--ark-accent-light-rgb),.24),rgba(var(--ark-accent-light-rgb),.16)) !important;
                    box-shadow:inset 0 1px 0 rgba(255,255,255,.08),0 6px 16px rgba(0,0,0,.28) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active::before {
                    background:linear-gradient(180deg,var(--ark-accent-pale),var(--ark-accent-light)) !important; box-shadow:0 0 10px rgba(var(--ark-accent-light-rgb),.65) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-ico {
                    width:26px !important; height:26px !important; border-radius:8px !important; background:rgba(var(--ark-accent-light-rgb),.08) !important; color:#a8b4c8 !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-ico {
                    background:rgba(var(--ark-accent-light-rgb),.24) !important; color:var(--ark-accent-pale) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy b { font-size:12.5px !important; max-width:100px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy small { color:#8b97aa !important; font-size:10.5px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-copy small { color:var(--ark-accent-pale) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main {
                    padding:11px 14px 12px !important; scrollbar-color:#3a3f4f transparent !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-page { gap:9px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-page[data-settings-page="download"] {
                    display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:12px; align-items:start;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 {
                    display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr); gap:12px; align-items:start;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 .m3u8-settings-field { min-width:0; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 .m3u8-settings-row {
                    flex-direction:row !important; align-items:center !important; gap:6px !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 .m3u8-settings-row select {
                    flex:1 !important; min-width:0 !important; width:auto !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 .m3u8-settings-row input[type="number"] {
                    flex:0 0 64px !important; width:64px !important; padding:8px 4px !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card {
                    gap:8px !important; padding:12px !important; border-radius:15px !important;
                    border-color:rgba(var(--ark-accent-light-rgb),.16) !important;
                    background:linear-gradient(155deg,rgba(22,25,35,.62),rgba(11,13,19,.9)) !important;
                    box-shadow:0 10px 26px rgba(0,0,0,.2),inset 0 1px 0 rgba(255,255,255,.04) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico {
                    width:32px !important; height:32px !important; border-radius:10px !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.local { border-color:rgba(var(--ark-accent-light-rgb),.3) !important; background:rgba(var(--ark-accent-light-rgb),.14) !important; color:var(--ark-accent-border) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.record { border-color:rgba(var(--ark-accent-light-rgb),.3) !important; background:rgba(var(--ark-accent-light-rgb),.14) !important; color:#7dd3fc !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.backend { border-color:rgba(56,189,248,.32) !important; background:rgba(56,189,248,.14) !important; color:#bae6fd !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.emby { border-color:rgba(63,158,58,.36) !important; background:rgba(63,158,58,.16) !important; color:#86efac !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.ark { border-color:rgba(var(--ark-accent-light-rgb),.32) !important; background:rgba(var(--ark-accent-light-rgb),.14) !important; color:var(--ark-accent-border) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-title { color:#f8fafc !important; font-size:14px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-sub { color:#9aa6b8 !important; font-size:11.5px !important; line-height:1.45 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field > label { color:#eef2f8 !important; font-size:12.5px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field > small { color:#94a0b4 !important; font-size:11px !important; line-height:1.45 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-toggle-text > label { color:#eef2f8 !important; font-size:12.5px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-toggle-text > small { color:#94a0b4 !important; font-size:11px !important; line-height:1.45 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-field-highlight {
                    border-color:rgba(var(--ark-accent-light-rgb),.24) !important; background:rgba(var(--ark-accent-light-rgb),.07) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-divider { background:rgba(var(--ark-accent-light-rgb),.1) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"],
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"],
                #m3u8-downloader-pro-container #m3u8-settings-panel select,
                #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"] {
                    border-color:rgba(var(--ark-accent-light-rgb),.24) !important; background:rgba(9,11,16,.76) !important; color:#eef2f8 !important;
                    font-size:12.5px !important; padding:7px 9px !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:hover,
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:hover,
                #m3u8-downloader-pro-container #m3u8-settings-panel select:hover { border-color:rgba(var(--ark-accent-light-rgb),.42) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"]:focus,
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"]:focus,
                #m3u8-downloader-pro-container #m3u8-settings-panel select:focus,
                #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"]:focus {
                    border-color:rgba(var(--ark-accent-light-rgb),.66) !important; box-shadow:0 0 0 3px rgba(var(--ark-accent-light-rgb),.13) !important; background:rgba(9,11,16,.9) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row input[type="range"] { accent-color:var(--ark-accent-light) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-range-row span {
                    border-color:rgba(var(--ark-accent-light-rgb),.3) !important; background:rgba(var(--ark-accent-light-rgb),.14) !important; color:var(--ark-accent-pale) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-scale { color:#94a0b4 !important; font-size:11px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico { width:30px !important; height:30px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row {
                    border-color:rgba(var(--ark-accent-light-rgb),.11) !important; background:rgba(9,11,16,.4) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row i { background:var(--ark-accent-light) !important; box-shadow:0 0 7px rgba(var(--ark-accent-light-rgb),.7) !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row { padding:7px 9px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row span { color:#a8b4c8 !important; font-size:11.5px !important; line-height:1.5 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-info-row b { color:#f1f5f9 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-note {
                    border-color:rgba(var(--ark-accent-light-rgb),.16) !important; background:rgba(9,11,16,.46) !important; color:#a8b4c8 !important;
                    font-size:11px !important; line-height:1.5 !important; padding:7px 9px !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-note.m3u8-match-scope-note {
                    border-color:rgba(var(--ark-accent-light-rgb),.26) !important; background:rgba(var(--ark-accent-light-rgb),.07) !important; color:#ffc2cc !important;
                }
                #m3u8-downloader-pro-container .m3u8-retention-presets button {
                    border-color:rgba(var(--ark-accent-light-rgb),.2) !important; background:rgba(var(--ark-accent-light-rgb),.04) !important; color:#a8b4c8 !important;
                    font-size:11px !important; padding:4px 8px !important;
                }
                #m3u8-downloader-pro-container .m3u8-retention-presets button:hover { border-color:rgba(var(--ark-accent-light-rgb),.5) !important; color:var(--ark-accent-pale) !important; background:rgba(var(--ark-accent-light-rgb),.1) !important; }
                #m3u8-downloader-pro-container .m3u8-retention-presets button.on {
                    border-color:rgba(var(--ark-accent-light-rgb),.68) !important; background:rgba(var(--ark-accent-light-rgb),.2) !important; color:var(--ark-accent-soft-3) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-switch input:checked + i {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; border-color:rgba(var(--ark-accent-light-rgb),.65) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn {
                    border-color:rgba(var(--ark-accent-light-rgb),.36) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-pale) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn:hover {
                    background:rgba(var(--ark-accent-light-rgb),.22) !important; border-color:rgba(var(--ark-accent-light-rgb),.55) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-btn { font-size:12.5px !important; padding:7px 12px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status { color:#a8b4c8 !important; font-size:11.5px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status.ok { color:#7dd3fc !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-test-status.err { color:#fca5a5 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-backend-login-btn {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)) !important; box-shadow:0 6px 16px rgba(var(--ark-accent-light-rgb),.28) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-backend-status { color:#a8b4c8 !important; font-size:11.5px !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-conn-card {
                    padding:10px 11px !important; gap:7px !important; border-radius:12px !important;
                    border-color:rgba(var(--ark-accent-light-rgb),.2) !important;
                    background:linear-gradient(150deg,rgba(var(--ark-accent-light-rgb),.09),rgba(11,13,19,.6)) !important;
                    box-shadow:none !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-backend-state {
                    display:flex; align-items:center; padding:7px 9px; border-radius:9px; border:1px dashed rgba(148,163,184,.24);
                    background:rgba(9,11,16,.48); color:#a8b4c8; font-size:11.5px !important; line-height:1.45; word-break:break-all;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-backend-state.on {
                    border-style:solid; border-color:rgba(var(--ark-accent-light-rgb),.4); background:rgba(var(--ark-accent-light-rgb),.09); color:var(--ark-accent-pale);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-ark-backend-state.warn {
                    border-color:rgba(var(--ark-accent-light-rgb),.34); color:var(--ark-accent-border);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-foot {
                    padding:8px 14px 10px !important; border-top-color:rgba(var(--ark-accent-light-rgb),.11) !important;
                    background:linear-gradient(180deg,rgba(9,11,16,.25),rgba(9,11,16,.75)) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-save-settings-btn {
                    padding:10px 14px !important; border-radius:11px !important; font-size:13.5px !important;
                    background:linear-gradient(135deg,var(--ark-accent-strong),var(--ark-accent-light) 55%,var(--ark-accent)) !important;
                    box-shadow:0 10px 24px rgba(var(--ark-accent-light-rgb),.28),inset 0 1px 0 rgba(255,255,255,.2) !important;
                }
                /* 次级强调：天空蓝用于推送 / 后端 / 分辨率 */
                #m3u8-downloader-pro-container .m3u8-settings-card-ico.backend,
                #m3u8-downloader-pro-container .m3u8-settings-card-ico.ark { border-color:rgba(56,189,248,.34) !important; background:rgba(56,189,248,.14) !important; color:#7dd3fc !important; }
                #m3u8-downloader-pro-container .m3u8-settings-card-note.m3u8-match-scope-note { border-color:rgba(56,189,248,.26) !important; background:rgba(56,189,248,.07) !important; color:#9cc9e8 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel #m3u8-backend-login-btn { background:linear-gradient(135deg,#38bdf8,#3b82f6) !important; box-shadow:0 6px 16px rgba(59,130,246,.28) !important; }
                #m3u8-downloader-pro-container button.m3u8-push-btn,
                #m3u8-downloader-pro-container button.m3u8-push-btn.is-pinned { background:linear-gradient(135deg,#38bdf8,#3b82f6) !important; box-shadow:0 6px 16px rgba(59,130,246,.26) !important; }
                #m3u8-downloader-pro-container .m3u8-push-btn.primary { background:linear-gradient(135deg,#38bdf8,#3b82f6) !important; box-shadow:0 5px 16px rgba(59,130,246,.26) !important; }
                #m3u8-downloader-pro-container .m3u8-media-res,
                #m3u8-downloader-pro-container .m3u8-res-badge { border-color:rgba(56,189,248,.34) !important; background:rgba(56,189,248,.12) !important; color:#7dd3fc !important; }
                #m3u8-downloader-pro-container .m3u8-dur-badge { border-color:rgba(148,163,184,.26) !important; background:rgba(148,163,184,.1) !important; color:#cbd5e1 !important; }
                #m3u8-downloader-pro-container .m3u8-media-badge { border-color:rgba(var(--ark-accent-light-rgb),.32) !important; background:rgba(var(--ark-accent-light-rgb),.12) !important; color:var(--ark-accent-border) !important; }
                /* ===== 主题选择与设置对齐 ===== */
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-card { grid-column:1 / -1 !important; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-card-ico.theme {
                    border-color:rgba(var(--ark-accent-light-rgb),.34) !important;
                    background:linear-gradient(135deg,rgba(var(--ark-accent-light-rgb),.2),rgba(56,189,248,.14)) !important;
                    color:var(--ark-accent-pale) !important;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-options {
                    display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:8px;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option {
                    all:unset; box-sizing:border-box; display:flex; align-items:center; gap:8px; min-width:0;
                    padding:8px 10px; border:1px solid rgba(var(--ark-accent-light-rgb),.18); border-radius:11px;
                    background:rgba(9,11,16,.46); cursor:pointer;
                    transition:border-color .15s ease,background .15s ease,box-shadow .15s ease;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option:hover {
                    border-color:rgba(var(--ark-accent-light-rgb),.45); background:rgba(var(--ark-accent-light-rgb),.08);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on {
                    border-color:rgba(var(--ark-accent-light-rgb),.72);
                    background:linear-gradient(135deg,rgba(var(--ark-accent-light-rgb),.22),rgba(var(--ark-accent-light-rgb),.09));
                    box-shadow:inset 0 0 0 1px rgba(var(--ark-accent-light-rgb),.14);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-ico {
                    width:28px; height:28px; flex:none; display:grid; place-items:center; border-radius:9px;
                    background:rgba(var(--ark-accent-light-rgb),.12); color:var(--ark-accent-border);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on .m3u8-theme-ico {
                    background:rgba(var(--ark-accent-light-rgb),.24); color:var(--ark-accent-soft-3);
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-copy {
                    display:flex; flex-direction:column; gap:2px; min-width:0;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-copy b {
                    color:#eef2f8; font-size:12.5px; font-weight:750; line-height:1.2; white-space:nowrap;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-copy small {
                    color:#94a0b4; font-size:10.5px; line-height:1.3; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on .m3u8-theme-copy b { color:var(--ark-accent-soft); }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-option.on .m3u8-theme-copy small { color:var(--ark-accent-pale); }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 { align-items:start; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 .m3u8-settings-field { display:flex; flex-direction:column; min-width:0; }
                #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 .m3u8-settings-field > small { min-height:16px; }
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="text"],
                #m3u8-downloader-pro-container #m3u8-settings-panel input[type="password"],
                #m3u8-downloader-pro-container #m3u8-settings-panel select {
                    height:36px !important; padding:0 10px !important; line-height:normal !important;
                }
                #m3u8-downloader-pro-container #m3u8-record-cleanup-settings .m3u8-settings-row input[type="number"] {
                    height:36px !important; padding:0 6px !important;
                }
                @media(max-width:760px) {
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-page[data-settings-page="download"],
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-grid2 { grid-template-columns:minmax(0,1fr); }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav { width:124px !important; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-theme-card { grid-column:auto !important; }
                }
                @media(max-width:560px) {
                    #m3u8-downloader-pro-container .m3u8-app-panel.m3u8-settings-open {
                        width:calc(100vw - 16px) !important; height:calc(100vh - 16px) !important; max-height:calc(100vh - 16px) !important;
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav { width:108px !important; padding:9px 7px !important; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy b { max-width:66px !important; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-main { padding:10px !important; }
                }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        createPushModal() {
            this.pushModal = document.createElement('div');
            this.pushModal.id = 'm3u8-push-overlay';
            this.pushModal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.68);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);';
            this.pushModal.innerHTML = `
                <div class="m3u8-push-dialog" role="dialog" aria-modal="true" aria-label="后端推送选择保存位置">
                    <div class="m3u8-push-head">
                        <div>
                            <div class="m3u8-push-title">Ark 后端推送 · 选择保存位置</div>
                            <div class="m3u8-push-desc">有作者名时仅按作者名匹配作者文件夹（支持精确 / 模糊匹配）；无作者名时按作品标题前缀匹配；选择后推送到对应目录</div>
                        </div>
                        <button type="button" class="m3u8-icon-btn" id="m3u8-push-close" aria-label="关闭">✕</button>
                    </div>
                    <div class="m3u8-push-body">
                        <div class="m3u8-push-titlebox" id="m3u8-push-titlebox"></div>
                        <div class="m3u8-push-sec">
                            <div class="m3u8-push-sec-title">① 作者 / 标题匹配关键词 <span>有作者名时仅按作者名匹配，无作者名时才按标题前缀</span></div>
                            <div class="m3u8-push-prefixes" id="m3u8-push-prefixes"></div>
                            <div class="m3u8-push-match" id="m3u8-push-match">正在匹配后端文件夹…</div>
                            <div class="m3u8-push-cands" id="m3u8-push-cands"></div>
                            <div class="m3u8-push-row">
                                <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-refresh">🔄 刷新匹配</button>
                                <span class="m3u8-push-hint" id="m3u8-push-match-hint"></span>
                            </div>
                        </div>
                        <div class="m3u8-push-sec">
                            <div class="m3u8-push-sec-title">② 保存位置</div>
                            <div class="m3u8-push-targetbox" id="m3u8-push-targetbox"></div>
                            <div class="m3u8-push-row">
                                <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-manual-toggle">📁 手动选择文件夹</button>
                                <span class="m3u8-push-hint" id="m3u8-push-manual-hint">弹窗选择存储账号与文件夹，支持新建文件夹</span>
                            </div>
                            <div class="m3u8-push-manual" id="m3u8-push-manual" hidden>
                                <div class="m3u8-push-manual-row">
                                    <select id="m3u8-push-account"><option value="0">全部存储账号</option></select>
                                    <input type="text" id="m3u8-push-folder-kw" placeholder="输入文件夹关键词搜索…" autocomplete="off">
                                    <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-folder-search">搜索</button>
                                </div>
                                <div class="m3u8-push-cands" id="m3u8-push-manual-cands"></div>
                                <div class="m3u8-push-manual-row">
                                    <input type="text" id="m3u8-push-folder-path" placeholder="或直接输入目录路径，如 movies/91/xxx" autocomplete="off">
                                    <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-folder-use">使用此目录</button>
                                </div>
                                <div class="m3u8-push-hint">不选择文件夹时，将推送到后端默认保存位置。</div>
                            </div>
                        </div>
                    </div>
                    <div class="m3u8-push-foot">
                        <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-cancel">取消</button>
                        <button type="button" class="m3u8-push-btn primary" id="m3u8-push-submit">使用默认目录推送</button>
                    </div>
                </div>`;
            this.container.appendChild(this.pushModal);
            const q = sel => this.pushModal.querySelector(sel);
            q('#m3u8-push-close').addEventListener('click', () => this.closePushModal());
            q('#m3u8-push-cancel').addEventListener('click', () => this.closePushModal());
            this.pushModal.addEventListener('mousedown', (e) => { if (e.target === this.pushModal) this.closePushModal(); });
            q('#m3u8-push-refresh').addEventListener('click', () => {
                const p = this.pushState;
                if (!p) return;
                Backend.clearMatchCache();
                this.matchPushFolders({ auto: true });
            });
            q('#m3u8-push-manual-toggle').addEventListener('click', () => {
                const box = q('#m3u8-push-manual');
                if (box) box.hidden = true;
                this.openPushManualFolderPicker();
            });
            q('#m3u8-push-folder-search').addEventListener('click', () => this.searchManualPushFolders());
            q('#m3u8-push-folder-kw').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.searchManualPushFolders(); }
            });
            q('#m3u8-push-folder-use').addEventListener('click', () => this.useManualPushPath());
            q('#m3u8-push-submit').addEventListener('click', () => this.submitPushModal());
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.pushModal && this.pushModal.style.display === 'flex') this.closePushModal();
            });
        }

        closePushModal() {
            if (!this.pushModal) return;
            if (this.pushState) this.pushState.searchSeq = (this.pushState.searchSeq || 0) + 1;
            this.pushModal.style.display = 'none';
            this.pushState = null;
            this.restoreAfterOverlay();
        }

        createMatchModal() {
            if (this.matchModal) return;
            this.matchModal = document.createElement('div');
            this.matchModal.id = 'm3u8-match-overlay';
            this.matchModal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.68);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);';
            this.matchModal.innerHTML = `
                <div class="m3u8-match-dialog" role="dialog" aria-modal="true" aria-label="已下载匹配结果">
                    <div class="m3u8-match-head">
                        <div>
                            <div class="m3u8-match-title" id="m3u8-match-modal-title">匹配结果</div>
                            <div class="m3u8-match-sub" id="m3u8-match-modal-sub"></div>
                        </div>
                        <button type="button" class="m3u8-icon-btn" id="m3u8-match-close" aria-label="关闭">✕</button>
                    </div>
                    <div class="m3u8-match-body" id="m3u8-match-list"></div>
                </div>
            `;
            this.container.appendChild(this.matchModal);
            this.matchModal.querySelector('#m3u8-match-close').addEventListener('click', () => this.closeMatchModal());
            this.matchModal.addEventListener('mousedown', (e) => { if (e.target === this.matchModal) this.closeMatchModal(); });
        }

        injectMatchStyles() {
            if (document.getElementById('m3u8-jn-match-style')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-jn-match-style';
            style.textContent = `
                #m3u8-downloader-pro-container .m3u8-match-badge,
                #m3u8-magnet-layer .m3u8-match-badge {
                    all:unset; box-sizing:border-box; position:relative; display:inline-flex; align-items:center; gap:4px;
                    height:21px; padding:0 7px 0 0; overflow:hidden; border:1px solid rgba(148,163,184,.26); border-radius:6px;
                    background:linear-gradient(180deg,rgba(30,41,59,.94),rgba(13,20,36,.94)); color:#e2e8f0;
                    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif; font-size:10px; font-weight:700; line-height:1;
                    cursor:pointer; white-space:nowrap; user-select:none; vertical-align:middle;
                    box-shadow:0 2px 8px rgba(0,0,0,.24),inset 0 1px 0 rgba(255,255,255,.06);
                    transition:transform .12s ease,border-color .12s ease,box-shadow .12s ease,background .12s ease;
                }
                #m3u8-downloader-pro-container .m3u8-match-badge:hover,
                #m3u8-magnet-layer .m3u8-match-badge:hover {
                    transform:translateY(-1px); border-color:var(--match-color,#22c55e);
                    background:linear-gradient(180deg,rgba(38,52,78,.96),rgba(16,25,44,.96));
                    box-shadow:0 5px 14px rgba(0,0,0,.3),inset 0 1px 0 rgba(255,255,255,.09);
                }
                #m3u8-downloader-pro-container .m3u8-match-accent,
                #m3u8-magnet-layer .m3u8-match-accent { flex:0 0 4px; align-self:stretch; background:var(--match-color,#22c55e); }
                #m3u8-downloader-pro-container .m3u8-match-dot,
                #m3u8-magnet-layer .m3u8-match-dot { width:5px; height:5px; flex:0 0 5px; border-radius:50%; background:var(--match-color,#22c55e); box-shadow:0 0 6px var(--match-color,#22c55e); margin-left:3px; }
                #m3u8-downloader-pro-container .m3u8-match-name,
                #m3u8-magnet-layer .m3u8-match-name { color:#f1f5f9; font-weight:800; }
                #m3u8-downloader-pro-container .m3u8-match-word,
                #m3u8-magnet-layer .m3u8-match-word { color:#94a3b8; font-weight:650; }
                #m3u8-downloader-pro-container .m3u8-match-count,
                #m3u8-magnet-layer .m3u8-match-count { color:#cbd5e1; font-weight:800; margin-left:1px; }
                #m3u8-downloader-pro-container .m3u8-media-matches { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
                #m3u8-magnet-layer .m3u8-magnet-matches { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-dialog {
                    width:min(430px,94vw); max-height:min(82vh,650px); display:flex; flex-direction:column; overflow:hidden;
                    border:1px solid rgba(148,163,184,.22); border-radius:18px; color:#e8edf7;
                    background:radial-gradient(circle at 10% 0%,rgba(34,211,238,.14),transparent 42%),linear-gradient(170deg,#141e34,#090f1d);
                    box-shadow:0 30px 80px rgba(0,0,0,.68),inset 0 1px 0 rgba(255,255,255,.06);
                    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-head {
                    display:flex; align-items:flex-start; justify-content:space-between; gap:12px; padding:15px 16px 13px;
                    border-bottom:1px solid rgba(148,163,184,.12);
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-title { color:#f8fafc; font-size:13.5px; font-weight:800; line-height:1.3; word-break:break-word; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-sub { margin-top:4px; color:#8fa0bb; font-size:10px; line-height:1.45; word-break:break-all; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-body {
                    flex:1; min-height:0; overflow-y:auto; display:flex; flex-direction:column; gap:8px; padding:12px 14px 14px;
                    scrollbar-width:thin; scrollbar-color:#36435d transparent;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item {
                    display:flex; flex-direction:column; gap:5px; padding:10px; border:1px solid rgba(148,163,184,.14); border-radius:12px;
                    background:linear-gradient(150deg,rgba(30,41,59,.72),rgba(12,19,34,.84));
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-head { display:flex; align-items:center; gap:8px; min-width:0; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-name {
                    flex:1; min-width:0; color:#eef2ff; font-size:11.5px; font-weight:650; line-height:1.4;
                    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-type {
                    flex:none; padding:1px 6px; border-radius:999px; border:1px solid rgba(63,158,58,.4); background:rgba(63,158,58,.16);
                    color:#86efac; font-size:9px; font-weight:750;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-type.ark { border-color:rgba(2,132,199,.42); background:rgba(2,132,199,.16); color:#7dd3fc; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-meta { color:#93a4bf; font-size:9.5px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-path {
                    color:#7385a1; font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace; font-size:9px; line-height:1.45;
                    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-actions { display:flex; gap:6px; flex-wrap:wrap; margin-top:2px; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act {
                    all:unset; box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; height:27px; padding:0 11px;
                    border-radius:8px; border:1px solid rgba(148,163,184,.24); background:rgba(255,255,255,.04); color:#cbd5e1;
                    font-family:inherit; font-size:10px; font-weight:700; cursor:pointer; transition:background .14s,border-color .14s,color .14s;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act:hover { background:rgba(255,255,255,.09); color:#f1f5f9; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.primary { border-color:rgba(56,189,248,.42); background:linear-gradient(135deg,#0ea5e9,#2563eb); color:#fff; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.primary:hover { filter:brightness(1.08); }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act:disabled { opacity:.55; cursor:default; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.danger { border-color:rgba(239,68,68,.32); background:rgba(239,68,68,.12); color:#fca5a5; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-act.danger:hover { background:rgba(239,68,68,.2); color:#fecaca; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh {
                    display:flex; align-items:center; gap:10px; padding:10px; border:1px solid rgba(148,163,184,.14); border-radius:12px;
                    background:linear-gradient(150deg,rgba(30,41,59,.55),rgba(12,19,34,.72));
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh-main { flex:1; min-width:0; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh-name { color:#eef2ff; font-size:11.5px; font-weight:700; line-height:1.35; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-refresh-meta { margin-top:3px; color:#8fa0bb; font-size:9.5px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-meta { display:flex; flex-wrap:wrap; align-items:center; gap:5px; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-ark-meta { display:contents; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip {
                    display:inline-flex; align-items:center; gap:4px; padding:2px 7px; border-radius:6px;
                    border:1px solid rgba(148,163,184,.22); background:rgba(148,163,184,.09); color:#cbd5e1;
                    font-size:9.5px; font-weight:650; line-height:1.45; white-space:nowrap;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip-ico { display:inline-flex; align-items:center; justify-content:center; flex:none; opacity:.86; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.res {
                    padding:2px 8px; border-color:rgba(56,189,248,.66);
                    background:linear-gradient(135deg,rgba(14,165,233,.34),rgba(37,99,235,.26)); color:#bae6fd;
                    font-weight:850; letter-spacing:.35px;
                    box-shadow:0 0 0 1px rgba(56,189,248,.12),0 2px 8px rgba(2,132,199,.22);
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.size {
                    border-color:rgba(251,191,36,.42); background:rgba(245,158,11,.14); color:#fde68a; font-weight:750;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.dur {
                    border-color:rgba(52,211,153,.4); background:rgba(16,185,129,.13); color:#a7f3d0;
                    font-weight:750; font-variant-numeric:tabular-nums;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.pool {
                    border-color:rgba(100,116,139,.24); background:rgba(100,116,139,.08); color:#475569;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.res {
                    border-color:rgba(2,132,199,.4); background:linear-gradient(135deg,#e0f2fe,#bae6fd); color:#075985;
                    box-shadow:0 2px 8px rgba(2,132,199,.16);
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.size {
                    border-color:rgba(217,119,6,.32); background:#fef3c7; color:#92400e;
                }
                html[data-ark-ui-theme="light"] #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-meta-chip.dur {
                    border-color:rgba(5,150,105,.3); background:#d1fae5; color:#065f46;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item-loading { color:#7dd3fc; font-size:9.5px; line-height:1.45; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-item.editing {
                    border-color:rgba(56,189,248,.34);
                    box-shadow:inset 0 0 0 1px rgba(56,189,248,.08);
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit { display:flex; flex-direction:column; gap:7px; margin-top:2px; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-label { color:#8fa0bb; font-size:9.5px; line-height:1.4; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-input {
                    box-sizing:border-box; width:100%; height:34px; padding:0 10px;
                    border:1px solid rgba(56,189,248,.45); border-radius:9px; outline:none;
                    background:rgba(8,12,24,.72); color:#f1f5f9;
                    font-family:inherit; font-size:11.5px; line-height:1.4;
                    transition:border-color .14s,box-shadow .14s;
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-input:focus {
                    border-color:#38bdf8; box-shadow:0 0 0 3px rgba(56,189,248,.15);
                }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-edit-actions { display:flex; gap:6px; }
                #m3u8-downloader-pro-container #m3u8-match-overlay .m3u8-match-empty { padding:26px 12px; text-align:center; color:#8391aa; font-size:11px; }
                #m3u8-downloader-pro-container .m3u8-badge-menu {
                    position:fixed; z-index:2147483647; min-width:190px; max-width:280px; padding:6px; display:none; flex-direction:column; gap:2px;
                    border:1px solid rgba(148,163,184,.22); border-radius:12px; color:#e8edf7;
                    background:radial-gradient(circle at 10% 0%,rgba(34,211,238,.12),transparent 42%),linear-gradient(170deg,#141e34,#090f1d);
                    box-shadow:0 18px 48px rgba(0,0,0,.6),inset 0 1px 0 rgba(255,255,255,.06);
                    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif;
                }
                #m3u8-downloader-pro-container .m3u8-badge-menu-title {
                    max-width:100%; padding:7px 9px 6px; margin-bottom:3px; border-bottom:1px solid rgba(148,163,184,.1);
                    color:#93a4bf; font-size:10px; font-weight:700; line-height:1.35;
                    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-downloader-pro-container .m3u8-badge-menu-item {
                    all:unset; box-sizing:border-box; display:flex; align-items:center; width:100%; padding:8px 10px; border-radius:8px;
                    color:#dbe6f7; font-family:inherit; font-size:11px; font-weight:650; cursor:pointer; white-space:nowrap;
                    transition:background .12s,color .12s;
                }
                #m3u8-downloader-pro-container .m3u8-badge-menu-item:hover { background:rgba(255,255,255,.08); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-badge-menu-item.danger { color:#fca5a5; }
                #m3u8-downloader-pro-container .m3u8-badge-menu-item.danger:hover { background:rgba(239,68,68,.16); color:#fecaca; }
                #m3u8-downloader-pro-container .m3u8-badge-menu-sep { height:1px; margin:4px 4px; background:rgba(148,163,184,.12); }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        createSubscriptionModal() {
            if (!document.getElementById('m3u8-sub-compact-style')) {
                const st = document.createElement('style');
                st.id = 'm3u8-sub-compact-style';
                st.textContent = "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-dialog{width:min(860px,95vw);max-height:94vh;border-radius:16px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-head{padding:8px 14px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-title{font-size:13px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-desc{font-size:10px;line-height:1.4;margin-top:2px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-body{padding:8px 12px 9px;gap:6px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-sec{padding:8px 10px;gap:5px;border-radius:12px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-sec-title{display:flex;align-items:center;gap:5px;flex-wrap:wrap;font-size:11.5px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-sec-title span{font-weight:500;font-size:9.5px;opacity:.85}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-titlebox{padding:6px 9px;font-size:10.5px;line-height:1.45}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-hint{font-size:9.5px;line-height:1.4}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-body{gap:6px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-cols{display:grid;grid-template-columns:minmax(236px,.82fr) minmax(0,1.18fr);gap:7px;align-items:start}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-col{display:flex;flex-direction:column;gap:6px;min-width:0}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-modes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-col .m3u8-sub-modes{grid-template-columns:1fr}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice{display:flex;flex-direction:column;align-items:flex-start;gap:2px;padding:6px 9px;border:1px solid rgba(148,163,184,.2);border-radius:10px;background:rgba(255,255,255,.035);color:#cbd5e1;text-align:left;cursor:pointer;font-family:inherit;transition:border-color .15s,background .15s,box-shadow .15s}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice b{font-size:11.5px;font-weight:700;color:#e2e8f0;line-height:1.3}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice span{font-size:9.5px;line-height:1.38;color:#8492a8}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice:hover{border-color:rgba(129,140,248,.45);background:rgba(99,102,241,.1)}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on{border-color:rgba(129,140,248,.82);background:linear-gradient(135deg,rgba(99,102,241,.3),rgba(79,70,229,.18));box-shadow:inset 0 0 0 1px rgba(129,140,248,.25)}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on b{color:#fff}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on span{color:#c7d2fe}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-resume-opts{display:flex;flex-direction:column;gap:4px;margin-top:0}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-resume-opts[hidden]{display:none !important}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch{display:flex;align-items:flex-start;gap:6px;padding:5px 8px;border:1px solid rgba(148,163,184,.18);border-radius:9px;background:rgba(255,255,255,.025);cursor:pointer;font-family:inherit}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch input{margin:1px 0 0;accent-color:var(--ark-accent);width:13px;height:13px;flex:none}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch b{display:block;font-size:10.5px;font-weight:700;color:#e2e8f0;line-height:1.3}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-switch small{display:block;font-size:9.5px;line-height:1.38;color:#8492a8;margin-top:0}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-resume-hint{font-size:10px;line-height:1.38;color:#a5b4fc}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-side-hints{padding:6px 9px;gap:3px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-rule{font-size:9.5px;line-height:1.42;color:#93a3ba;padding:4px 7px;border:1px dashed rgba(148,163,184,.22);border-radius:8px;background:rgba(255,255,255,.02)}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-prefixes{gap:5px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-prefix{padding:3px 8px !important;font-size:10.5px !important}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-match{font-size:10.5px;line-height:1.4}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cands{max-height:108px;gap:4px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cand{padding:5px 8px;border-radius:9px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cand-name{font-size:11px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-cand-path{font-size:9.5px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-targetbox{padding:6px 9px;font-size:10.5px;line-height:1.42}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-box{display:flex;flex-direction:column;gap:4px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-addrow{display:flex;gap:6px;align-items:center;flex-wrap:nowrap}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-inline-label{flex:none;font-size:10px;color:#a5b4fc;font-weight:650;white-space:nowrap}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-addrow input{flex:1;min-width:90px;height:26px;padding:0 8px;border:1px solid rgba(148,163,184,.22);border-radius:8px;background:rgba(8,12,24,.55);color:#e2e8f0;font-size:10.5px;outline:none;font-family:inherit;box-sizing:border-box}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-addrow .m3u8-push-btn{height:26px !important;padding:0 9px !important;font-size:10.5px !important;flex:none}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-list{display:flex;flex-wrap:wrap;gap:4px;min-height:0;align-items:center}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border:1px solid rgba(148,163,184,.2);border-radius:999px;background:rgba(255,255,255,.03);font-size:10px;color:#cbd5e1}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item label{display:inline-flex;align-items:center;gap:3px;cursor:pointer}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item input{accent-color:var(--ark-accent);width:11px;height:11px;margin:0}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item.on{border-color:rgba(var(--ark-accent-light-rgb),.6);background:rgba(var(--ark-accent-light-rgb),.14);color:#fff}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item button{border:0;background:transparent;color:#94a3b8;cursor:pointer;font-size:10px;padding:0 1px;line-height:1}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item button:hover{color:#f87171}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-row{gap:6px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-label{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;color:#cbd5e1;cursor:pointer}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-label input{accent-color:var(--ark-accent);width:12px;height:12px;margin:0}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-hint{font-size:9.5px;color:#6ee7b7;font-weight:600}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-author-note{display:inline-flex;margin-left:5px;padding:0 6px;border-radius:999px;background:rgba(52,211,153,.14);border:1px solid rgba(52,211,153,.34);color:#6ee7b7;font-size:9.5px;font-weight:600}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-manual{gap:5px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-foot{padding:7px 12px 9px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-foot .m3u8-push-btn{height:28px;padding:0 12px;font-size:11px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-source{display:flex;flex-direction:column;gap:5px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-tabs{display:flex;gap:5px;align-items:center}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-tab{height:26px;padding:0 12px;border:1px solid rgba(148,163,184,.24);border-radius:8px;background:rgba(255,255,255,.03);color:#cbd5e1;font-size:10.5px;font-weight:650;cursor:pointer;font-family:inherit;transition:border-color .15s,background .15s,color .15s}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-tab:hover{border-color:rgba(129,140,248,.5);background:rgba(99,102,241,.12)}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-tab.on{border-color:rgba(129,140,248,.82);background:linear-gradient(135deg,rgba(99,102,241,.3),rgba(79,70,229,.18));color:#fff}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-tab:disabled{opacity:.55;cursor:not-allowed}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-field-label{font-size:10px;color:#a5b4fc;font-weight:650}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-url-row{display:flex;gap:6px;align-items:center}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-url-row input,"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-url-row select{flex:1;min-width:0;height:28px;padding:0 8px;border:1px solid rgba(148,163,184,.24);border-radius:8px;background:rgba(8,12,24,.55);color:#e2e8f0;font-size:10.5px;outline:none;font-family:inherit;box-sizing:border-box}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-url-row select{flex:0 0 148px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-url-row .m3u8-push-btn{height:28px !important;padding:0 10px !important;font-size:10.5px !important;flex:none}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-select{width:100%;height:28px;padding:0 8px;border:1px solid rgba(148,163,184,.24);border-radius:8px;background:rgba(8,12,24,.55);color:#e2e8f0;font-size:10.5px;outline:none;font-family:inherit;box-sizing:border-box}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-res-box{display:flex;flex-direction:column;gap:4px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-list{display:flex;flex-wrap:wrap;gap:5px;align-items:center}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-chip{display:inline-flex;align-items:center;gap:4px;padding:4px 9px;border:1px solid rgba(148,163,184,.24);border-radius:999px;background:rgba(255,255,255,.03);color:#cbd5e1;font-size:10px;cursor:pointer;font-family:inherit;line-height:1.25}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-chip:hover{border-color:rgba(129,140,248,.5);background:rgba(99,102,241,.12)}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-chip.on{border-color:rgba(var(--ark-accent-light-rgb),.65);background:rgba(var(--ark-accent-light-rgb),.16);color:#fff}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-chip .chk{color:#6ee7b7;font-weight:700}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-chip.pick{border-style:dashed}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-acts{display:inline-flex;gap:2px}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-acts button{border:0;background:transparent;color:#94a3b8;cursor:pointer;font-size:9.5px;padding:0 2px;font-family:inherit}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-acts button:hover{color:#fbbf24}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-base-acts button.del:hover{color:#f87171}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-item button[data-sub-style-rename]:hover{color:#fbbf24}"
                    + '\n' + "#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-style-rename-input{width:78px;height:20px;padding:0 5px;border:1px solid rgba(148,163,184,.36);border-radius:6px;background:rgba(8,12,24,.6);color:#e2e8f0;font-size:10px;outline:none;font-family:inherit;box-sizing:border-box}"
                    + '\n' + "@media (max-width:720px){#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-cols{grid-template-columns:1fr}}";
                (document.head || document.documentElement).appendChild(st);
            }
            this.subModal = document.createElement('div');
            this.subModal.id = 'm3u8-sub-overlay';
            this.subModal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.68);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);';
            this.subModal.innerHTML = [
                '<div class="m3u8-push-dialog m3u8-sub-dialog" role="dialog" aria-modal="true" aria-label="添加订阅下载">',
                '  <div class="m3u8-push-head">',
                '    <div>',
                '      <div class="m3u8-push-title">Ark 后端订阅 · 自动追更下载</div>',
                '      <div class="m3u8-push-desc">订阅作者主页或关键词，后台检测到新作品后自动匹配文件夹并推送到 Ark-push 下载；添加后默认未启用，点击「启用」后才开始下载</div>',
                '    </div>',
                '    <button type="button" class="m3u8-icon-btn" id="m3u8-sub-close" aria-label="关闭">✕</button>',
                '  </div>',
                '  <div class="m3u8-push-body m3u8-sub-body">',
                '    <div class="m3u8-sub-source">',
                '      <div class="m3u8-sub-tabs" id="m3u8-sub-tabs" role="tablist" aria-label="订阅来源">',
                '        <button type="button" class="m3u8-sub-tab on" data-sub-source="author" role="tab" aria-selected="true">作者主页订阅</button>',
                '        <button type="button" class="m3u8-sub-tab" data-sub-source="search" role="tab" aria-selected="false">关键词订阅</button>',
                '      </div>',
                '      <div id="m3u8-sub-author-source">',
                '        <div class="m3u8-sub-field-label">作者主页链接</div>',
                '        <div class="m3u8-sub-url-row">',
                '          <input id="m3u8-sub-url" type="text" autocomplete="off" placeholder="粘贴作者主页链接">',
                '          <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-url-load">读取作者</button>',
                '        </div>',
                '      </div>',
                '      <div id="m3u8-sub-search-source" hidden>',
                '        <div class="m3u8-sub-field-label">搜索关键词</div>',
                '        <div class="m3u8-sub-url-row">',
                '          <select id="m3u8-sub-keyword-crawler" aria-label="站点爬虫"></select>',
                '          <input id="m3u8-sub-keyword" type="text" autocomplete="off" maxlength="80" placeholder="输入搜索关键词，例如演员名">',
                '          <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-keyword-preview">搜索预览</button>',
                '        </div>',
                '        <div class="m3u8-push-hint" id="m3u8-sub-keyword-hint"></div>',
                '      </div>',
                '      <div class="m3u8-push-hint" id="m3u8-sub-preview-hint"></div>',
                '      <div class="m3u8-push-titlebox" id="m3u8-sub-authorbox">正在识别当前作者主页…</div>',
                '    </div>',
                '    <div class="m3u8-sub-cols">',
                '      <div class="m3u8-sub-col">',
                '        <div class="m3u8-push-sec">',
                '          <div class="m3u8-push-sec-title">订阅模式 <span>由当前爬虫定义</span></div>',
                '          <div class="m3u8-sub-modes" id="m3u8-sub-modes"></div>',
                '          <div class="m3u8-sub-resume-opts" id="m3u8-sub-resume-opts">',
                '            <label class="m3u8-sub-switch"><input type="checkbox" id="m3u8-sub-resume-skip" checked><span><b>跳过历史作品</b><small>不下载作者已有历史作品，只下载订阅后新发布的作品（默认续接方式）。</small></span></label>',
                '            <label class="m3u8-sub-switch"><input type="checkbox" id="m3u8-sub-resume-check"><span><b>检查已下载并续下</b><small>检查下载记录以及保存文件夹中已存在的视频文件；已下载的作品会自动跳过，例如共 60 集、已下载到第 32 集，就从第 33 集开始下载剩余作品并持续追更。开启会自动关闭「跳过历史作品」。</small></span></label>',
                '            <label class="m3u8-sub-switch"><input type="checkbox" id="m3u8-sub-resume-fill"><span><b>补齐漏下作品</b><small>检查下载记录和保存文件夹中已有的视频文件，只把之前漏下载的作品补进下载队列（已有文件不会重复下载），补齐后继续追更新作品。开启会自动关闭其他续接选项。</small></span></label>',
                '            <div class="m3u8-sub-resume-hint" id="m3u8-sub-resume-hint"></div>',
                '          </div>',
                '          <div class="m3u8-push-hint" id="m3u8-sub-mode-hint"></div>',
                '        </div>',
                '        <div class="m3u8-push-sec m3u8-sub-res-box">',
                '          <div class="m3u8-push-sec-title">保存分辨率 <span>按文章页多档清晰度选择下载</span></div>',
                '          <select id="m3u8-sub-resolution" class="m3u8-sub-select" aria-label="保存分辨率">',
                '            <option value="">跟随全局设置</option>',
                '            <option value="auto">自动（最高清晰度）</option>',
                '            <option value="2160">4K</option>',
                '            <option value="1080">1080p</option>',
                '            <option value="720">720p</option>',
                '            <option value="480">480p</option>',
                '            <option value="360">360p</option>',
                '            <option value="240">240p</option>',
                '          </select>',
                '          <div class="m3u8-push-hint" id="m3u8-sub-resolution-hint"></div>',
                '        </div>',
                '        <div class="m3u8-push-sec m3u8-sub-side-hints">',
                '          <div class="m3u8-push-hint" id="m3u8-sub-scope-hint">匹配范围：正在读取自动文件夹匹配搜索范围…</div>',
                '          <div class="m3u8-push-hint" id="m3u8-sub-default-hint">默认文件夹：正在读取默认订阅下载文件夹…</div>',
                '        </div>',
                '      </div>',
                '      <div class="m3u8-sub-col">',
                '        <div class="m3u8-push-sec m3u8-sub-base-box" id="m3u8-sub-base-box">',
                '          <div class="m3u8-push-sec-title">订阅文件夹 <span>保存根目录；列表第一个为默认订阅文件夹</span>',
                '            <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-base-manage" style="margin-left:auto">管理</button>',
                '          </div>',
                '          <div class="m3u8-sub-base-list" id="m3u8-sub-base-list"></div>',
                '          <div class="m3u8-push-hint" id="m3u8-sub-base-note"></div>',
                '        </div>',
                '        <div class="m3u8-push-sec">',
                '          <div class="m3u8-push-sec-title">自动匹配文件夹 <span>按爬虫规则；有作者名时仅按作者名匹配（支持模糊匹配）</span>',
                '            <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-match-refresh" style="margin-left:auto">🔄 刷新匹配</button>',
                '          </div>',
                '          <div class="m3u8-sub-rule" id="m3u8-sub-rule-desc">正在读取爬虫自动匹配规则…</div>',
                '          <div class="m3u8-push-prefixes" id="m3u8-sub-prefixes"></div>',
                '          <div class="m3u8-push-match" id="m3u8-sub-match">读取作者后自动匹配后端文件夹…</div>',
                '          <div class="m3u8-push-cands" id="m3u8-sub-cands"></div>',
                '          <div class="m3u8-push-hint" id="m3u8-sub-match-hint"></div>',
                '          <div class="m3u8-push-targetbox" id="m3u8-sub-targetbox">读取作者后显示保存位置。</div>',
                '          <div class="m3u8-sub-style-box">',
                '            <div class="m3u8-sub-addrow">',
                '              <span class="m3u8-sub-inline-label" title="一级分类文件夹：可手动输入并添加；勾选后新任务优先保存到该一级分类文件夹（优先于自动匹配；手动选择文件夹时仍以手动选择为准）">一级分类文件夹</span>',
                '              <input id="m3u8-sub-style-input" type="text" autocomplete="off" maxlength="40" placeholder="输入一级分类文件夹名">',
                '              <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-style-add">＋ 添加一级分类文件夹</button>',
                '            </div>',
                '            <div class="m3u8-sub-style-list" id="m3u8-sub-style-list"><span class="m3u8-push-hint">正在读取一级分类文件夹历史…</span></div>',
                '          </div>',
                '          <div class="m3u8-push-row">',
                '            <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-manual-toggle" title="弹窗选择存储账号与文件夹，支持新建文件夹">📁 手动选择文件夹</button>',
                '            <label class="m3u8-sub-author-label" title="默认勾选：自动匹配到已有作者文件夹时直接复用，不会重复新建；没有作者文件夹时，下载会在保存位置下自动创建作者文件夹。选择候选文件夹或手动选择文件夹后会自动取消；手动重新勾选后会在所选文件夹下添加作者文件夹。"><input type="checkbox" id="m3u8-sub-author-folder" checked> 添加作者文件夹</label>',
                '            <span class="m3u8-sub-author-hint" id="m3u8-sub-author-hint"></span>',
                '          </div>',
                '          <div class="m3u8-push-manual" id="m3u8-sub-manual-opts" hidden>',
                '            <div class="m3u8-push-hint" id="m3u8-sub-manual-label"></div>',
                '            <div class="m3u8-push-row">',
                '              <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-manual-repick">📁 重新选择文件夹</button>',
                '              <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-manual-clear">改回自动匹配</button>',
                '              <span class="m3u8-push-hint">手动指定后，该订阅所有作品保存到此目录</span>',
                '            </div>',
                '          </div>',
                '        </div>',
                '      </div>',
                '    </div>',
                '  </div>',
                '  <div class="m3u8-push-foot">',
                '    <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-cancel">取消</button>',
                '    <button type="button" class="m3u8-push-btn primary" id="m3u8-sub-submit">添加订阅</button>',
                '  </div>',
                '</div>'
            ].join('\n');
            this.container.appendChild(this.subModal);

            const q = sel => this.subModal.querySelector(sel);
            q('#m3u8-sub-close').addEventListener('click', () => this.closeSubModal());
            q('#m3u8-sub-cancel').addEventListener('click', () => this.closeSubModal());
            this.subModal.addEventListener('mousedown', (e) => { if (e.target === this.subModal) this.closeSubModal(); });
            q('#m3u8-sub-tabs').addEventListener('click', (e) => {
                const btn = e.target.closest('[data-sub-source]');
                if (!btn || btn.disabled) return;
                this.subSwitchSource(String(btn.dataset.subSource || 'author'));
            });
            q('#m3u8-sub-url-load').addEventListener('click', () => this.subRunPreview(true));
            q('#m3u8-sub-url').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.subRunPreview(true); }
            });
            q('#m3u8-sub-keyword-preview').addEventListener('click', () => this.subRunPreview(true));
            q('#m3u8-sub-keyword').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.subRunPreview(true); }
            });
            q('#m3u8-sub-keyword-crawler').addEventListener('change', () => this.subUpdateKeywordHint());
            q('#m3u8-sub-modes').addEventListener('click', (e) => {
                const btn = e.target.closest('[data-sub-mode]');
                const st = this.subState;
                if (!btn || !st) return;
                const allowed = (st.modes && st.modes.length ? st.modes : this.defaultSubModes()).map(m => m.value);
                if (allowed.length && !allowed.includes(btn.dataset.subMode)) return;
                this.setSubMode(btn.dataset.subMode);
            });
            q('#m3u8-sub-resume-skip').addEventListener('change', (e) => {
                const st = this.subState;
                if (!st) return;
                if (e.target.checked) { st.resumeSkipHistory = true; st.resumeCheckDownloaded = false; st.resumeFillMissing = false; }
                else { st.resumeSkipHistory = false; }
                this.subRenderResumeOptions();
            });
            q('#m3u8-sub-resume-check').addEventListener('change', (e) => {
                const st = this.subState;
                if (!st) return;
                if (e.target.checked) { st.resumeCheckDownloaded = true; st.resumeSkipHistory = false; st.resumeFillMissing = false; }
                else { st.resumeCheckDownloaded = false; }
                this.subRenderResumeOptions();
            });
            q('#m3u8-sub-resume-fill').addEventListener('change', (e) => {
                const st = this.subState;
                if (!st) return;
                if (e.target.checked) { st.resumeFillMissing = true; st.resumeSkipHistory = false; st.resumeCheckDownloaded = false; }
                else { st.resumeFillMissing = false; }
                this.subRenderResumeOptions();
            });
            q('#m3u8-sub-resolution').addEventListener('change', (e) => {
                const st = this.subState;
                if (st) st.resolution = String((e.target && e.target.value) || '');
                this.subUpdateResolutionHint();
            });
            q('#m3u8-sub-base-manage').addEventListener('click', () => {
                const st = this.subState;
                if (!st) return;
                st.manageFolders = !st.manageFolders;
                this.subRenderBaseList(st);
            });
            q('#m3u8-sub-base-list').addEventListener('click', (e) => {
                const st = this.subState;
                if (!st) return;
                if (e.target.closest('[data-sub-base-pick]')) { this.subPickBaseFolder(); return; }
                const defBtn = e.target.closest('[data-sub-base-default]');
                if (defBtn) { this.subSetBaseDefault(Number(defBtn.dataset.subBaseDefault)); return; }
                const rmBtn = e.target.closest('[data-sub-base-remove]');
                if (rmBtn) { this.subRemoveBaseFolder(Number(rmBtn.dataset.subBaseRemove)); return; }
                const chip = e.target.closest('[data-sub-base-idx]');
                if (!chip) return;
                const t = (st.folders || [])[Number(chip.dataset.subBaseIdx)];
                if (!t) return;
                st.baseTarget = this.subNormalizeTarget(t);
                // 选了订阅文件夹就取消固定候选 / 手动文件夹（与后端订阅弹窗一致），保存位置回到「订阅文件夹 / 作者文件夹」。
                st.folderMode = 'auto';
                st.manualTarget = null;
                st.preferred = null;
                this.subRenderBaseList(st);
                this.subRenderCandidates();
                this.subRenderTargetBox();
                this.subUpdateStyleControls();
            });
            q('#m3u8-sub-match-refresh').addEventListener('click', () => { Backend.clearMatchCache(); this.subAutoMatch(); });
            q('#m3u8-sub-prefixes').addEventListener('click', (e) => {
                const btn = e.target.closest('[data-prefix-idx]');
                const st = this.subState;
                if (!btn || !st) return;
                const pref = (st.prefixes || [])[Number(btn.dataset.prefixIdx)];
                if (pref && pref !== st.activePrefix) this.subMatchWithPrefix(pref);
            });
            q('#m3u8-sub-cands').addEventListener('click', (e) => {
                const btn = e.target.closest('[data-cand-idx]');
                const st = this.subState;
                if (!btn || !st) return;
                const raw = (st.candidates || [])[Number(btn.dataset.candIdx)];
                const t = this.subNormalizeTarget(raw);
                if (!t) return;
                st.folderMode = 'auto';
                st.manualTarget = null;
                const wasSelected = this.subSameTarget(st.preferred, t);
                st.preferred = wasSelected ? null : t;
                if (wasSelected) {
                    st.createAuthorFolder = true;
                } else {
                    st.createAuthorFolder = this.subItemIsExactAuthorFolder(raw, st);
                }
                this.subRenderCandidates();
                this.subRenderTargetBox();
                this.subUpdateStyleControls();
            });
            q('#m3u8-sub-style-add').addEventListener('click', () => this.subAddStyle());
            q('#m3u8-sub-style-input').addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); this.subAddStyle(); }
            });
            q('#m3u8-sub-style-list').addEventListener('change', (e) => {
                const cb = e.target.closest('[data-sub-style-check]');
                const st = this.subState;
                if (!cb || !st) return;
                const name = String(cb.dataset.subStyleCheck || '');
                if (cb.checked) { st.styleName = name; st.createAuthorFolder = true; }
                else if (st.styleName === name) {
                    st.styleName = '';
                    st.createAuthorFolder = st.preferred ? this.subItemIsExactAuthorFolder(st.preferred, st) : true;
                }
                this.subRenderStyleList();
                this.subRenderTargetBox();
            });
            q('#m3u8-sub-style-list').addEventListener('click', async (e) => {
                const st = this.subState;
                if (!st) return;
                const rn = e.target.closest('[data-sub-style-rename]');
                if (rn) {
                    e.preventDefault();
                    e.stopPropagation();
                    st.styleRenaming = String(rn.dataset.subStyleRename || '');
                    this.subRenderStyleList();
                    const inp = this.subModal.querySelector('.m3u8-sub-style-rename-input');
                    if (inp) { inp.focus(); try { inp.select(); } catch (_) {} }
                    return;
                }
                const rsave = e.target.closest('[data-sub-style-rename-save]');
                if (rsave) {
                    e.preventDefault();
                    e.stopPropagation();
                    const inp = this.subModal.querySelector('.m3u8-sub-style-rename-input');
                    await this.subSaveStyleRename(String(st.styleRenaming || ''), inp ? String(inp.value || '').trim() : '');
                    return;
                }
                const rcancel = e.target.closest('[data-sub-style-rename-cancel]');
                if (rcancel) {
                    e.preventDefault();
                    e.stopPropagation();
                    st.styleRenaming = '';
                    this.subRenderStyleList();
                    return;
                }
                const del = e.target.closest('[data-sub-style-del]');
                if (!del) return;
                e.preventDefault();
                e.stopPropagation();
                await this.subDeleteStyle(String(del.dataset.subStyleDel || ''));
            });
            q('#m3u8-sub-style-list').addEventListener('keydown', (e) => {
                const tgt = e.target;
                if (!tgt || !tgt.classList || !tgt.classList.contains('m3u8-sub-style-rename-input')) return;
                const st = this.subState;
                if (!st) return;
                if (e.key === 'Enter') { e.preventDefault(); this.subSaveStyleRename(String(st.styleRenaming || ''), String(tgt.value || '').trim()); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); st.styleRenaming = ''; this.subRenderStyleList(); }
            });
            q('#m3u8-sub-author-folder').addEventListener('change', (e) => {
                const st = this.subState;
                if (!st) return;
                st.createAuthorFolder = !!e.target.checked;
                this.subUpdateStyleControls();
                this.subRenderTargetBox();
            });
            q('#m3u8-sub-manual-toggle').addEventListener('click', () => this.openManualFolderPicker());
            q('#m3u8-sub-manual-repick').addEventListener('click', () => this.openManualFolderPicker());
            q('#m3u8-sub-manual-clear').addEventListener('click', () => {
                const st = this.subState;
                if (!st) return;
                st.folderMode = 'auto';
                st.manualTarget = null;
                st.createAuthorFolder = true;
                this.subRenderTargetBox();
                this.subRenderCandidates();
                this.subUpdateStyleControls();
            });
            q('#m3u8-sub-submit').addEventListener('click', () => this.submitSubscriptionModal());
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.subModal && this.subModal.style.display === 'flex'
                    && !(this.folderPicker && this.folderPicker.style.display === 'flex')) this.closeSubModal();
            });
        }

        closeSubModal() {
            if (!this.subModal) return;
            if (this.subState) {
                this.subState.matchSeq = (this.subState.matchSeq || 0) + 1;
                this.subState.previewSeq = (this.subState.previewSeq || 0) + 1;
            }
            this.subModal.style.display = 'none';
            this.subState = null;
            this.restoreAfterOverlay();
        }

        currentAuthorPage() {
            try {
                const u = new URL(window.location.href);
                const m = u.pathname.match(new RegExp('^/author/(\\d+)(?:/|$)'));
                if (!m) return null;
                return { id: m[1], url: u.origin + '/author/' + m[1] + '/new/' };
            } catch (_) { return null; }
        }

        subDefaultLabel() {
            const t = this.subSettings && this.subSettings.default_target;
            if (!t || !t.account_id) return '未设置';
            return (t.account_name || ('账号 #' + t.account_id)) + ' / ' + (t.path || '根目录');
        }

        async loadSubSettings() {
            try {
                const d = await Backend.getSubscriptionSettings();
                // 保留后端返回的完整订阅设置（全局保存分辨率、一级分类历史、订阅文件夹列表等），供订阅弹窗实时读取。
                this.subSettings = Object.assign({}, d && typeof d === 'object' ? d : {}, {
                    configured: !!(d && d.configured),
                    default_target: (d && d.default_target) || null
                });
            } catch (err) {
                // 后端繁忙/超时不能让“已配置”的缓存被清成“未配置”（否则点订阅下载会被误判成首次使用）。
                try { console.warn('[ARK视频下载器] 读取订阅设置失败：' + ((err && err.message) || err)); } catch (_) {}
                if (!this.subSettings || typeof this.subSettings !== 'object') {
                    this.subSettings = { configured: false, default_target: null };
                }
            }
            this.updateSubAddButton();
            return this.subSettings;
        }

        updateSubAddButton() {
            const backendOk = Backend.isConfigured();
            const defaultOk = !!(this.subSettings && this.subSettings.configured);
            const ebtn = document.querySelector('#m3u8-asub-add');
            if (ebtn) {
                ebtn.disabled = !backendOk;
                ebtn.title = !backendOk ? '请先连接 Ark 后端' : (!defaultOk ? '首次使用：点击后先选择默认订阅下载文件夹' : '添加订阅');
            }
            const openBtn = this.panel && this.panel.querySelector('#m3u8-sub-open-btn');
            if (openBtn) {
                openBtn.style.display = (backendOk && this.currentAuthorPage()) ? 'inline-flex' : 'none';
                openBtn.title = !backendOk ? '请先连接 Ark 后端' : (!defaultOk ? '首次使用：点击后先选择默认订阅下载文件夹' : '添加订阅');
            }
        }

        subNormalizeTarget(it) {
            if (!it) return null;
            const aid = Number(it.account_id);
            if (!Number.isFinite(aid) || aid === 0) return null;
            return {
                account_id: aid,
                account_name: String(it.account_name || (aid === -2 ? '本地硬盘' : ('账号 #' + aid))),
                parent_id: it.parent_id != null ? String(it.parent_id) : (it.id != null ? String(it.id) : ''),
                path: String(it.path || '').replace(/^\/+|\/+$/g, ''),
                name: String(it.name || '')
            };
        }

        subSameTarget(a, b) {
            return !!a && !!b && Number(a.account_id) === Number(b.account_id) && String(a.path || '') === String(b.path || '');
        }

        subAuthorName(st) {
            const s = st || this.subState;
            return String((s && (s.authorName || (s.preview && s.preview.author_name))) || '').trim();
        }

        subPathLast(path) {
            const parts = String(path || '').replace(/\\/g, '/').split('/').filter(Boolean);
            return parts.length ? parts[parts.length - 1] : '';
        }

        subItemIsAuthorFolder(it, st) {
            const author = this.subAuthorName(st);
            if (!author || !it) return false;
            const name = String(it.name || '').trim();
            const last = this.subPathLast(it.path);
            return (!!name && Utils.actorNameHit(name, author)) || (!!last && Utils.actorNameHit(last, author));
        }

        subItemIsExactAuthorFolder(it, st) {
            const author = this.subAuthorName(st);
            if (!author || !it) return false;
            const a = Utils.normalizeActorName(author).toLowerCase();
            const name = Utils.normalizeActorName(it.name || '').toLowerCase();
            const last = Utils.normalizeActorName(this.subPathLast(it.path)).toLowerCase();
            return (!!name && name === a) || (!!last && last === a);
        }

        subPrefixesForPreview(pv) {
            const author = String((pv && pv.author_name) || '').trim();
            const authorKws = Utils.authorMatchKeywords(author);
            const kw = pv && Array.isArray(pv.match_keywords)
                ? pv.match_keywords.filter(x => typeof x === 'string' && x.trim())
                : [];
            let titlePrefixes = [];
            if (kw.length) {
                titlePrefixes = kw.filter(x => !authorKws.includes(x));
            } else {
                const title = (pv && pv.latest && pv.latest.length && pv.latest[0].title)
                    || (pv && pv.first && pv.first.title) || '';
                titlePrefixes = Utils.buildTitlePrefixes(title);
            }
            const out = [];
            authorKws.forEach(x => { if (x && !out.includes(x)) out.push(x); });
            titlePrefixes.forEach(x => { if (x && !out.includes(x)) out.push(x); });
            return out.slice(0, 16);
        }

        subPrefixKindsFor(pv, prefixes) {
            const author = String((pv && pv.author_name) || '').trim();
            const authorKws = Utils.authorMatchKeywords(author);
            const kinds = {};
            (prefixes || []).forEach(p => {
                kinds[p] = (authorKws.includes(p) || (author && Utils.actorNameHit(p, author))) ? 'author' : 'title';
            });
            return kinds;
        }

        subRenderResumeOptions() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const q = sel => this.subModal.querySelector(sel);
            const box = q('#m3u8-sub-resume-opts');
            const isResume = st.mode === 'resume';
            if (box) box.hidden = !isResume;
            const skip = q('#m3u8-sub-resume-skip');
            const check = q('#m3u8-sub-resume-check');
            const fill = q('#m3u8-sub-resume-fill');
            if (skip) skip.checked = st.resumeSkipHistory !== false;
            if (check) check.checked = !!st.resumeCheckDownloaded;
            if (fill) fill.checked = !!st.resumeFillMissing;
            const hint = q('#m3u8-sub-resume-hint');
            if (hint) {
                hint.textContent = !isResume ? '' : (st.resumeFillMissing
                    ? '当前：补齐漏下作品，检查下载记录与保存文件夹中已有文件，只下载之前漏下的作品并持续追更。'
                    : (st.resumeCheckDownloaded
                        ? '当前：检查下载记录与保存文件夹中已有文件，跳过已完成作品，从下一篇未下载作品继续并持续追更。'
                        : (st.resumeSkipHistory !== false
                            ? '当前：跳过历史作品，只下载订阅后新发布的作品。'
                            : '当前：不跳过历史，补全全部历史作品（保留现有队列与记录）。')));
            }
        }

        async loadSubStyles(st) {
            if (!st) return;
            try {
                const d = await Backend.getSubscriptionStyles();
                if (this.subState !== st) return;
                st.styleList = Array.isArray(d.items) ? d.items.slice() : [];
            } catch (_) {
                if (this.subState !== st) return;
                st.styleList = [];
            }
            this.subRenderStyleList();
        }

        subRenderStyleList() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-style-list');
            if (!box) return;
            const esc = Utils.escapeHTML;
            const names = Array.isArray(st.styleList) ? st.styleList.slice() : [];
            const list = names.slice();
            if (st.styleName && !list.includes(st.styleName)) list.unshift(st.styleName);
            if (!list.length) {
                box.innerHTML = '';
                this.subUpdateStyleControls();
                return;
            }
            box.innerHTML = list.map(name => {
                const checked = st.styleName === name;
                const inHistory = names.includes(name);
                const safe = esc(name);
                if (inHistory && st.styleRenaming === name) {
                    return '<span class="m3u8-sub-style-item on" data-sub-style-item="' + safe + '">'
                        + '<input type="text" class="m3u8-sub-style-rename-input" maxlength="40" value="' + safe + '" placeholder="输入新名称">'
                        + '<button type="button" data-sub-style-rename-save="1" title="保存改名">✓</button>'
                        + '<button type="button" data-sub-style-rename-cancel="1" title="取消改名">✕</button>'
                        + '</span>';
                }
                return '<span class="m3u8-sub-style-item' + (checked ? ' on' : '') + '" data-sub-style-item="' + safe + '">'
                    + '<label title="勾选后使用该一级分类文件夹"><input type="checkbox" data-sub-style-check="' + safe + '"' + (checked ? ' checked' : '') + '><span>' + safe + '</span></label>'
                    + (inHistory ? '<button type="button" data-sub-style-rename="' + safe + '" title="改名一级分类文件夹">改名</button>' : '')
                    + (inHistory ? '<button type="button" data-sub-style-del="' + safe + '" title="删除一级分类文件夹">✕</button>' : '<span class="m3u8-push-hint">当前</span>')
                    + '</span>';
            }).join('');
            this.subUpdateStyleControls();
        }

        async subSaveStyleRename(oldName, newName) {
            const st = this.subState;
            if (!st || !oldName) return;
            const nn = String(newName || '').trim();
            if (!nn) { this.showToast('请输入新的一级分类文件夹名', 2600); return; }
            if (nn === oldName) { st.styleRenaming = ''; this.subRenderStyleList(); return; }
            try {
                const d = await Backend.renameSubscriptionStyle(oldName, nn);
                if (this.subState !== st) return;
                st.styleList = Array.isArray(d && d.items) ? d.items.slice() : (st.styleList || []).map(x => x === oldName ? nn : x);
                if (st.styleName === oldName) st.styleName = String((d && d.new_name) || nn).trim();
                st.styleRenaming = '';
                this.subRenderStyleList();
                this.subRenderTargetBox();
                this.showToast('已改名一级分类文件夹：' + oldName + ' → ' + String((d && d.new_name) || nn), 2600);
            } catch (err) {
                this.showToast('改名一级分类文件夹失败：' + (err.message || err), 3200);
            }
        }

        subUpdateStyleControls() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const q = sel => this.subModal.querySelector(sel);
            const cb = q('#m3u8-sub-author-folder');
            if (cb) cb.checked = !!st.createAuthorFolder;
            const author = this.subAuthorName(st);
            const preferredAuthor = !!(st.preferred && this.subItemIsAuthorFolder(st.preferred, st));
            const candidateAuthor = (st.candidates || []).some(it => this.subItemIsAuthorFolder(it, st));
            const exists = st.folderMode === 'manual'
                ? (!!st.manualTarget && this.subItemIsAuthorFolder(st.manualTarget, st))
                : (st.preferred ? preferredAuthor : (!st.styleName && candidateAuthor));
            const hint = q('#m3u8-sub-author-hint');
            if (hint) hint.textContent = (exists && st.createAuthorFolder) ? '已存在作者文件夹' : '';
            const note = q('#m3u8-sub-rule-desc');
            if (note) {
                const crawlerName = st.crawler && st.crawler.name ? st.crawler.name : '当前爬虫';
                const desc = st.crawler && st.crawler.folder_match && st.crawler.folder_match.description
                    ? String(st.crawler.folder_match.description).replace(/[。.;；\s]+$/, '')
                    : '优先按作者名匹配文件夹；作者名匹配不到时，按作品标题前 2~5 个字的前缀匹配';
                let extra = '';
                if (st.styleName && st.createAuthorFolder) extra = ' 当前已勾选一级分类文件夹「' + st.styleName + '」并开启作者文件夹：新任务保存到「' + st.styleName + ' / ' + (author || '作者名') + '」，优先于自动匹配。';
                else if (st.styleName) extra = ' 当前已勾选一级分类文件夹「' + st.styleName + '」：新任务保存到该一级分类文件夹，优先于自动匹配。';
                else if (st.createAuthorFolder) extra = ' 当前已开启作者文件夹：自动匹配到已有作者文件夹时直接复用；没有作者文件夹时会在保存位置下自动创建作者文件夹。';
                const hasDefault = desc.includes('默认订阅下载文件夹');
                note.textContent = '爬虫「' + crawlerName + '」规则：' + desc + (hasDefault ? '。' : '；全部未命中时使用默认订阅下载文件夹。') + extra;
            }
        }

        async subAddStyle() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const input = this.subModal.querySelector('#m3u8-sub-style-input');
            const raw = String((input && input.value) || '').trim();
            if (!raw) { this.showToast('请输入一级分类文件夹名', 2600); if (input) input.focus(); return; }
            const btn = this.subModal.querySelector('#m3u8-sub-style-add');
            if (btn) btn.disabled = true;
            try {
                const d = await Backend.addSubscriptionStyle(raw);
                if (this.subState !== st) return;
                st.styleList = Array.isArray(d.items) ? d.items.slice() : (st.styleList || []);
                st.styleName = String(d.name || raw).trim();
                st.createAuthorFolder = true;
                if (input) input.value = '';
                this.subRenderStyleList();
                this.subRenderTargetBox();
                if (d.folder_created === false && d.folder_error) this.showToast('已保存一级分类文件夹「' + st.styleName + '」，但新建文件夹失败：' + d.folder_error, 3600);
                else this.showToast(d.added === false ? ('一级分类文件夹已存在，已勾选：' + st.styleName) : ('已添加一级分类文件夹并新建文件夹：' + st.styleName), 2800);
            } catch (err) {
                this.showToast('添加一级分类文件夹失败：' + (err.message || err), 3200);
                if (input) input.focus();
            } finally {
                if (btn && this.subState === st) btn.disabled = false;
            }
        }

        async subDeleteStyle(name) {
            const st = this.subState;
            if (!st || !name) return;
            try {
                const d = await Backend.deleteSubscriptionStyle(name);
                if (this.subState !== st) return;
                st.styleList = Array.isArray(d.items) ? d.items.slice() : (st.styleList || []).filter(x => x !== name);
                if (st.styleName === name) st.styleName = '';
                this.subRenderStyleList();
                this.subRenderTargetBox();
                this.showToast('已删除一级分类文件夹：' + name, 2400);
            } catch (err) {
                this.showToast('删除一级分类文件夹失败：' + (err.message || err), 3200);
            }
        }

        subAuthorNote(target) {
            const st = this.subState;
            if (!st || !target) return '';
            const author = this.subAuthorName(st);
            if (!author) return '';
            const last = this.subPathLast(target.path);
            if (last && Utils.normalizeActorName(last).toLowerCase() === Utils.normalizeActorName(author).toLowerCase()) {
                return st.createAuthorFolder ? '<span class="m3u8-sub-author-note">已存在作者文件夹，将直接复用</span>' : '';
            }
            if (last && Utils.actorNameHit(last, author)) {
                return '<span class="m3u8-sub-author-note">已匹配作者文件夹，将直接复用</span>';
            }
            if (st.createAuthorFolder) {
                return '<span class="m3u8-sub-author-note">将在其下添加作者文件夹「' + Utils.escapeHTML(author) + '」</span>';
            }
            return '';
        }

        subRenderPrefixes() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-prefixes');
            if (!box) return;
            const list = st.prefixes || [];
            if (!list.length) {
                box.innerHTML = '<span class="m3u8-push-hint">暂无匹配关键词，将使用默认订阅下载文件夹</span>';
                return;
            }
            box.innerHTML = list.map((pref, i) => {
                const isAuthor = !!(st.prefixKinds && st.prefixKinds[pref] === 'author');
                return '<button type="button" class="m3u8-push-prefix' + (isAuthor ? ' author' : '') + (pref === st.activePrefix ? ' on' : '') + '" data-prefix-idx="' + i + '">'
                    + (isAuthor ? '<i class="m3u8-push-prefix-ico">👤</i>' : '')
                    + Utils.escapeHTML(pref) + '</button>';
            }).join('');
        }

        subRenderCandidates() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-cands');
            const hintEl = this.subModal.querySelector('#m3u8-sub-match-hint');
            if (!box) return;
            const items = Array.isArray(st.candidates) ? st.candidates : [];
            if (!items.length) {
                box.innerHTML = '';
                if (hintEl) hintEl.textContent = '';
                return;
            }
            box.innerHTML = items.map((it, i) => {
                const t = this.subNormalizeTarget(it);
                if (!t) return '';
                const on = this.subSameTarget(st.preferred, t);
                const matched = it.matched_prefix ? String(it.matched_prefix).trim() : '';
                const isAuthor = !!(it.author_match || (matched && st.prefixKinds && st.prefixKinds[matched] === 'author'));
                const pref = matched
                    ? '<span class="m3u8-push-tag' + (isAuthor ? ' author' : '') + '">'
                        + (isAuthor ? '<i class="m3u8-push-tag-ico">👤</i>作者 ' : '')
                        + Utils.escapeHTML(matched) + '</span>'
                    : '';
                const label = it.name || t.path.split('/').pop() || t.path || '文件夹';
                return '<button type="button" class="m3u8-push-cand' + (on ? ' on' : '') + '" data-cand-idx="' + i + '">'
                    + '<span class="m3u8-push-radio"></span>'
                    + '<span class="m3u8-push-cand-body">'
                    + '<span class="m3u8-push-cand-name">' + Utils.escapeHTML(label) + pref + '</span>'
                    + '<span class="m3u8-push-cand-path">' + Utils.escapeHTML(t.account_name + ' · ' + (t.path || '根目录')) + '</span>'
                    + '</span></button>';
            }).join('');
            if (hintEl) hintEl.textContent = '点击候选可固定保存；不选则继续自动匹配（优先作者名）';
        }

        subBaseLabel(st) {
            const s = st || this.subState;
            const t = s && s.baseTarget && s.baseTarget.account_id ? s.baseTarget : null;
            if (t) return (t.account_name || ('账号 #' + t.account_id)) + ' / ' + (t.path || '根目录');
            return this.subDefaultLabel();
        }

        subRenderTargetBox() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-targetbox');
            if (!box) return;
            this.subRenderManualBox();
            if (st.folderMode === 'manual' && st.manualTarget && st.manualTarget.account_id) {
                box.className = 'm3u8-push-targetbox on';
                box.innerHTML = '已手动选择保存文件夹<b>' + Utils.escapeHTML((st.manualTarget.account_name || ('账号 #' + st.manualTarget.account_id)) + ' / ' + (st.manualTarget.path || '根目录')) + '</b>' + this.subAuthorNote(st.manualTarget);
                return;
            }
            if (st.styleName) {
                box.className = 'm3u8-push-targetbox on';
                box.innerHTML = '将保存到订阅文件夹下的分类文件夹<b>' + Utils.escapeHTML(this.subBaseLabel(st) + ' / ' + st.styleName + (st.createAuthorFolder ? ' / ' + (this.subAuthorName(st) || '作者名') : '')) + '</b><span class="m3u8-push-hint">已勾选一级分类文件夹，优先于自动匹配；取消勾选后恢复自动匹配保存位置。</span>';
                return;
            }
            if (st.preferred) {
                const isAuthorPref = !!st.preferred.account_id && (st.candidates || []).some(it => {
                    const t = this.subNormalizeTarget(it);
                    return t && this.subSameTarget(t, st.preferred) && (it.author_match || (it.matched_prefix && st.prefixKinds && st.prefixKinds[it.matched_prefix] === 'author'));
                });
                box.className = 'm3u8-push-targetbox on';
                box.innerHTML = (isAuthorPref ? '已自动勾选作者文件夹' : '已选择候选文件夹（固定保存）') + '<b>' + Utils.escapeHTML(st.preferred.account_name + ' / ' + (st.preferred.path || '根目录')) + '</b>' + this.subAuthorNote(st.preferred);
                return;
            }
            const first = (st.candidates || []).map(it => this.subNormalizeTarget(it)).find(Boolean);
            if (first) {
                box.className = 'm3u8-push-targetbox';
                box.innerHTML = '自动匹配文件夹<b>' + Utils.escapeHTML(first.account_name + ' / ' + (first.path || '根目录')) + '</b>' + this.subAuthorNote(first) + '<span class="m3u8-push-hint">不固定候选：优先按作者名匹配（支持模糊匹配），作者名匹配不到时按爬虫规则回退，均未命中时使用默认订阅下载文件夹。</span>';
            } else {
                box.className = 'm3u8-push-targetbox';
                const base = this.subBaseLabel(st);
                const style = String(st.styleName || '').trim();
                const author = this.subAuthorName(st);
                if (style) {
                    box.innerHTML = '将保存到订阅文件夹下的分类文件夹<b>' + Utils.escapeHTML(base + ' / ' + style + (st.createAuthorFolder ? ' / ' + (author || '作者名') : '')) + '</b>';
                } else if (st.createAuthorFolder) {
                    box.innerHTML = '将保存到订阅文件夹下的作者文件夹<b>' + Utils.escapeHTML(base + ' / ' + (author || '作者名')) + '</b>';
                } else {
                    box.innerHTML = '匹配不到文件夹时使用订阅文件夹<b>' + Utils.escapeHTML(base) + '</b>';
                }
            }
        }

        subRenderManualBox() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-manual-opts');
            const label = this.subModal.querySelector('#m3u8-sub-manual-label');
            const has = st.folderMode === 'manual' && st.manualTarget && st.manualTarget.account_id;
            if (box) box.hidden = !has;
            if (label) {
                label.textContent = has
                    ? ('已选择：' + (st.manualTarget.account_name || ('账号 #' + st.manualTarget.account_id)) + ' / ' + (st.manualTarget.path || '根目录'))
                    : '';
            }
        }

        openManualFolderPicker() {
            const st = this.subState;
            if (!st) return;
            const cur = st.manualTarget || {};
            this.openFolderPicker({
                mode: 'manual',
                title: '选择订阅保存文件夹',
                desc: '选择存储账号并进入保存位置；可新建文件夹，选中后该订阅所有作品保存到此目录',
                okText: '保存到当前目录',
                accountId: cur.account_id || 0,
                path: cur.path || '',
                onPick: (target) => {
                    const s = this.subState;
                    if (!s) return;
                    s.folderMode = 'manual';
                    s.manualTarget = {
                        account_id: target.account_id,
                        account_name: target.account_name || '',
                        parent_id: target.parent_id || '',
                        path: target.path || '',
                        create_folder: false
                    };
                    s.preferred = null;
                    s.createAuthorFolder = false;
                    this.subRenderTargetBox();
                    this.subRenderCandidates();
                    this.subUpdateStyleControls();
                }
            });
        }

        async subAutoMatch() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const seq = ++st.matchSeq;
            const q = sel => this.subModal.querySelector(sel);
            const matchEl = q('#m3u8-sub-match');
            const btn = q('#m3u8-sub-match-refresh');
            const cands = q('#m3u8-sub-cands');
            if (btn) btn.disabled = true;
            const authorName = this.subAuthorName(st);
            const hasAny = (Array.isArray(st.matchGroups) && st.matchGroups.length) || (st.prefixes || []).length || !!authorName;
            if (!hasAny) {
                st.candidates = [];
                if (matchEl) { matchEl.className = 'm3u8-push-match warn'; matchEl.textContent = '没有可用的匹配关键词；将自动使用默认订阅下载文件夹。'; }
                this.subRenderCandidates();
                this.subRenderTargetBox();
                if (btn) btn.disabled = false;
                return;
            }
            if (matchEl) {
                matchEl.className = 'm3u8-push-match';
                matchEl.textContent = authorName ? ('正在按作者名「' + authorName + '」优先匹配后端文件夹…') : '正在按爬虫规则自动匹配后端文件夹…';
            }
            if (cands) cands.innerHTML = '<div class="m3u8-push-hint">正在匹配…</div>';
            try {
                let found = [];
                let foundPrefix = '';
                let authorMatched = false;
                let matchErrors = [];
                if (authorName) {
                    const byAuthor = await this.searchAuthorFolders(authorName);
                    if (this.subState !== st || seq !== st.matchSeq) return;
                    if (byAuthor.errors && byAuthor.errors.length) matchErrors = byAuthor.errors.slice();
                    if (byAuthor.items && byAuthor.items.length) {
                        found = byAuthor.items.map(it => Object.assign({}, it, { matched_prefix: authorName, author_match: true }));
                        foundPrefix = authorName;
                        authorMatched = true;
                    }
                }
                if (!found.length) {
                    const groups = (Array.isArray(st.titleGroups) && st.titleGroups.length)
                        ? st.titleGroups
                        : (Array.isArray(st.matchGroups) ? st.matchGroups : []);
                    const fallback = groups.length ? groups : ((st.prefixes || []).map(x => [x]));
                    // 先按第一个分组的标题关键词查一次（通常一次就中），没中再把其余分组的关键词合并成一次请求。
                    const flat = (gl) => {
                        const outList = [];
                        (gl || []).forEach(grp => (grp || []).forEach(k => {
                            const v = String(k || '').trim();
                            if (v && !(authorName && v === authorName) && !outList.includes(v)) outList.push(v);
                        }));
                        return outList;
                    };
                    const firstKws = flat(fallback.slice(0, 1));
                    const restKws = flat(fallback.slice(1)).filter(k => !firstKws.includes(k));
                    const tryKws = async (kws) => {
                        if (!kws.length) return;
                        const res = await Backend.matchFolders(kws);
                        if (this.subState !== st || seq !== st.matchSeq) return;
                        ((res && Array.isArray(res.errors) ? res.errors : [])).forEach(x => {
                            const msg = String(x || '').trim();
                            if (msg && matchErrors.indexOf(msg) < 0) matchErrors.push(msg);
                        });
                        const items = Array.isArray(res && res.items) ? res.items : [];
                        if (items.length) {
                            found = items;
                            const mp = String((items[0] && items[0].matched_prefix) || '').trim();
                            foundPrefix = (mp && kws.includes(mp)) ? mp : kws[0];
                        }
                    };
                    await tryKws(firstKws);
                    if (!found.length && this.subState === st && seq === st.matchSeq) await tryKws(restKws);
                }
                if (this.subState !== st || seq !== st.matchSeq) return;
                if (foundPrefix) {
                    st.activePrefix = authorMatched
                        ? ((st.prefixes || []).find(x => st.prefixKinds && st.prefixKinds[x] === 'author') || authorName)
                        : foundPrefix;
                }
                st.candidates = found;
                if (authorMatched && found.length && st.folderMode !== 'manual') {
                    const first = this.subNormalizeTarget(found[0]);
                    if (first) {
                        st.preferred = first;
                        if (!st.styleName) st.createAuthorFolder = this.subItemIsExactAuthorFolder(found[0], st);
                    }
                }
                this.subRenderPrefixes();
                this.subRenderCandidates();
                this.subRenderTargetBox();
                this.subUpdateStyleControls();
                if (matchEl) {
                    if (found.length) {
                        matchEl.className = 'm3u8-push-match ok';
                        matchEl.textContent = (authorMatched
                            ? '已按作者名「' + authorName + '」匹配 ' + found.length + ' 个作者文件夹，已自动勾选第一个作为保存位置：'
                            : '已按「' + (foundPrefix || st.activePrefix) + '」匹配 ' + found.length + ' 个候选文件夹，请选择保存位置（不选则按规则自动匹配，匹配不到时使用默认文件夹）：');
                    } else {
                        matchEl.className = 'm3u8-push-match warn';
                        if (authorName) {
                            matchEl.textContent = '未找到作者「' + authorName + '」对应的作者文件夹；'
                                + ((Array.isArray(st.titleGroups) && st.titleGroups.length) ? '已按爬虫规则回退标题前缀仍未命中，' : '')
                                + '将自动使用默认订阅下载文件夹；可切换关键词、手动选择文件夹或勾选一级分类文件夹。'
                                + (matchErrors.length ? '（' + matchErrors[0] + '）' : '');
                        } else {
                            matchEl.textContent = '当前匹配规则均未命中后端文件夹，将自动使用默认订阅下载文件夹；可切换关键词或手动选择文件夹。'
                                + (matchErrors.length ? '（' + matchErrors[0] + '）' : '');
                        }
                    }
                }
            } catch (err) {
                if (this.subState !== st || seq !== st.matchSeq) return;
                st.candidates = [];
                this.subRenderCandidates();
                this.subRenderPrefixes();
                this.subRenderTargetBox();
                this.subUpdateStyleControls();
                if (matchEl) { matchEl.className = 'm3u8-push-match warn'; matchEl.textContent = '匹配文件夹失败：' + (err.message || err) + '；将自动使用默认订阅下载文件夹。'; }
            } finally {
                if (this.subState === st && btn) btn.disabled = false;
            }
        }

        async subMatchWithPrefix(pref) {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const seq = ++st.matchSeq;
            st.activePrefix = pref;
            this.subRenderPrefixes();
            const q = sel => this.subModal.querySelector(sel);
            const matchEl = q('#m3u8-sub-match');
            const btn = q('#m3u8-sub-match-refresh');
            const cands = q('#m3u8-sub-cands');
            if (btn) btn.disabled = true;
            const authorName = this.subAuthorName(st);
            const isAuthorPref = !!(pref && (pref === authorName || (st.prefixKinds && st.prefixKinds[pref] === 'author')));
            if (matchEl) { matchEl.className = 'm3u8-push-match'; matchEl.textContent = '正在按关键词「' + pref + '」检索匹配的后端文件夹…'; }
            if (cands) cands.innerHTML = '<div class="m3u8-push-hint">正在匹配…</div>';
            try {
                let items = [];
                if (isAuthorPref) {
                    const found = await this.searchAuthorFolders(pref);
                    if (this.subState !== st || seq !== st.matchSeq) return;
                    items = (found.items || []).map(it => Object.assign({}, it, { matched_prefix: authorName || pref, author_match: true }));
                } else {
                    const res = await Backend.matchFolders([pref]);
                    if (this.subState !== st || seq !== st.matchSeq) return;
                    items = Array.isArray(res && res.items) ? res.items : [];
                }
                st.candidates = items;
                if (isAuthorPref && items.length && st.folderMode !== 'manual') {
                    const first = this.subNormalizeTarget(items[0]);
                    if (first) {
                        st.preferred = first;
                        if (!st.styleName) st.createAuthorFolder = this.subItemIsExactAuthorFolder(items[0], st);
                    }
                }
                this.subRenderCandidates();
                this.subRenderTargetBox();
                this.subUpdateStyleControls();
                if (matchEl) {
                    if (items.length) {
                        matchEl.className = 'm3u8-push-match ok';
                        matchEl.textContent = isAuthorPref
                            ? '已按作者名「' + pref + '」匹配 ' + items.length + ' 个作者文件夹，已自动勾选第一个作为保存位置：'
                            : '已匹配「' + pref + '」' + items.length + ' 个候选文件夹，请选择保存位置（不选则自动匹配，匹配不到时使用默认文件夹）：';
                    } else {
                        matchEl.className = 'm3u8-push-match warn';
                        matchEl.textContent = '没找到匹配「' + pref + '」的文件夹，将自动使用默认订阅下载文件夹；可换前缀或手动选择文件夹。';
                    }
                }
            } catch (err) {
                if (this.subState !== st || seq !== st.matchSeq) return;
                st.candidates = [];
                this.subRenderCandidates();
                this.subRenderTargetBox();
                if (matchEl) { matchEl.className = 'm3u8-push-match warn'; matchEl.textContent = '匹配文件夹失败：' + (err.message || err) + '；将自动使用默认订阅下载文件夹。'; }
            } finally {
                if (this.subState === st && btn) btn.disabled = false;
            }
        }

        ensureAuthorEmbed() {
            const author = this.currentAuthorPage();
            const old = document.getElementById('m3u8-author-sub-embed');
            if (!author || !Backend.isConfigured()) {
                if (old) old.remove();
                this.authorEmbed = null;
                return null;
            }
            if (old && document.body.contains(old)) return old;
            const host = document.querySelector('.xqbj-main-top .rank-card')
                || document.querySelector('.xqbj-main-top .content')
                || document.querySelector('.xqbj-main-top')
                || document.querySelector('.author-header, .author-info')
                || document.querySelector('main')
                || document.body;
            if (!host) return null;
            let style = document.getElementById('m3u8-author-sub-embed-style');
            if (!style) {
                style = document.createElement('style');
                style.id = 'm3u8-author-sub-embed-style';
                style.textContent = "#m3u8-author-sub-embed{margin:14px 20px 18px;padding:14px 16px;border:1px solid #dbe4f3;border-radius:14px;background:linear-gradient(180deg,#f8fbff,#f3f7ff);color:#1e293b;font-family:-apple-system,BlinkMacSystemFont,\"Segoe UI\",Roboto,\"PingFang SC\",\"Microsoft YaHei\",sans-serif;font-size:13px;line-height:1.55;box-shadow:0 6px 18px rgba(37,99,235,.06);box-sizing:border-box;text-align:left}\n#m3u8-author-sub-embed *{box-sizing:border-box}\n#m3u8-author-sub-embed .m3u8-asub-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}\n#m3u8-author-sub-embed .m3u8-asub-title{display:flex;align-items:center;gap:8px;font-weight:750;font-size:14px;color:#0f172a}\n#m3u8-author-sub-embed .m3u8-asub-title small{font-weight:500;font-size:11.5px;color:#64748b}\n#m3u8-author-sub-embed .m3u8-asub-dot{width:8px;height:8px;border-radius:50%;background:#2563eb;box-shadow:0 0 0 4px rgba(37,99,235,.14);flex:none}\n#m3u8-author-sub-embed .m3u8-asub-actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap}\n#m3u8-author-sub-embed .m3u8-asub-btn{display:inline-flex;align-items:center;justify-content:center;height:30px;padding:0 12px;border-radius:9px;border:1px solid #cbd9ee;background:#fff;color:#1d4ed8;font-size:12px;font-weight:650;cursor:pointer;font-family:inherit;transition:background .15s,border-color .15s,color .15s;line-height:1}\n#m3u8-author-sub-embed .m3u8-asub-btn:hover{background:#eff6ff;border-color:#93c5fd;color:#1e40af}\n#m3u8-author-sub-embed .m3u8-asub-btn.primary{background:linear-gradient(135deg,#2563eb,#3b82f6);border-color:#2563eb;color:#fff}\n#m3u8-author-sub-embed .m3u8-asub-btn.primary:hover{background:linear-gradient(135deg,#1d4ed8,#2563eb);color:#fff}\n#m3u8-author-sub-embed .m3u8-asub-btn.danger{color:#dc2626;border-color:#fecaca;background:#fff5f5}\n#m3u8-author-sub-embed .m3u8-asub-btn.danger:hover{background:#fee2e2;border-color:#fca5a5;color:#b91c1c}\n#m3u8-author-sub-embed .m3u8-asub-btn:disabled{opacity:.55;cursor:not-allowed}\n#m3u8-author-sub-embed .m3u8-asub-list{display:flex;flex-direction:column;gap:8px;margin-top:10px}\n#m3u8-author-sub-embed .m3u8-asub-empty{padding:10px 12px;border:1px dashed #cbd5e1;border-radius:10px;color:#64748b;font-size:12px;background:rgba(255,255,255,.65)}\n#m3u8-author-sub-embed .m3u8-asub-card{padding:10px 12px;border:1px solid #e2e8f0;border-radius:11px;background:#fff}\n#m3u8-author-sub-embed .m3u8-asub-row{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}\n#m3u8-author-sub-embed .m3u8-asub-name{font-weight:700;color:#0f172a;font-size:13px}\n#m3u8-author-sub-embed .m3u8-asub-badges{display:flex;gap:6px;flex-wrap:wrap;align-items:center}\n#m3u8-author-sub-embed .m3u8-asub-badge{padding:1px 7px;border-radius:999px;font-size:11px;border:1px solid #dbe4f3;color:#64748b;background:#f8fafc}\n#m3u8-author-sub-embed .m3u8-asub-badge.blue{color:#1d4ed8;border-color:#bfdbfe;background:#eff6ff}\n#m3u8-author-sub-embed .m3u8-asub-badge.green{color:#047857;border-color:#a7f3d0;background:#ecfdf5}\n#m3u8-author-sub-embed .m3u8-asub-badge.amber{color:#b45309;border-color:#fde68a;background:#fffbeb}\n#m3u8-author-sub-embed .m3u8-asub-badge.red{color:#b91c1c;border-color:#fecaca;background:#fef2f2}\n#m3u8-author-sub-embed .m3u8-asub-meta{margin-top:5px;font-size:11.5px;color:#64748b;word-break:break-word}\n#m3u8-author-sub-embed .m3u8-asub-current{margin-top:4px;font-size:11.5px;color:#334155;word-break:break-word}\n#m3u8-author-sub-embed .m3u8-asub-err{margin-top:4px;font-size:11.5px;color:#dc2626;word-break:break-word}\n#m3u8-author-sub-embed .m3u8-asub-card-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}\n#m3u8-author-sub-embed .m3u8-asub-card-actions .m3u8-asub-btn{height:27px;padding:0 9px;font-size:11.5px}";
                (document.head || document.documentElement).appendChild(style);
            }
            const box = document.createElement('div');
            box.id = 'm3u8-author-sub-embed';
            box.innerHTML = '<div class="m3u8-asub-head">'
                + '<div class="m3u8-asub-title"><span class="m3u8-asub-dot"></span>订阅下载 <small id="m3u8-asub-author"></small></div>'
                + '<div class="m3u8-asub-actions">'
                + '<button type="button" class="m3u8-asub-btn" id="m3u8-asub-refresh">刷新</button>'
                + '<button type="button" class="m3u8-asub-btn primary" id="m3u8-asub-add">＋ 添加订阅</button>'
                + '</div></div>'
                + '<div id="m3u8-asub-list" class="m3u8-asub-list"></div>';
            host.appendChild(box);
            const q = sel => box.querySelector(sel);
            const authorEl = q('#m3u8-asub-author');
            if (authorEl) authorEl.textContent = '作者 #' + author.id;
            q('#m3u8-asub-refresh').addEventListener('click', () => this.refreshSubscriptions());
            q('#m3u8-asub-add').addEventListener('click', () => {
                if (!this.isVisible) this.showPanel();
                this.openSubscriptionDialog();
            });
            q('#m3u8-asub-list').addEventListener('click', async (e) => {
                const startEl = e.target.closest('[data-asub-start]');
                if (startEl) {
                    startEl.disabled = true;
                    try {
                        await Backend.startSubscription(startEl.dataset.asubStart);
                        this.showToast('订阅已启用，开始自动下载', 2200);
                        this.refreshSubscriptions();
                    } catch (err) {
                        this.showToast('启用失败：' + (err.message || err), 3200);
                        startEl.disabled = false;
                    }
                    return;
                }
                const stopEl = e.target.closest('[data-asub-stop]');
                if (stopEl) {
                    stopEl.disabled = true;
                    try {
                        await Backend.stopSubscription(stopEl.dataset.asubStop);
                        this.showToast('订阅已停止，当前下载已取消', 2200);
                        this.refreshSubscriptions();
                    } catch (err) {
                        this.showToast('停止失败：' + (err.message || err), 3200);
                        stopEl.disabled = false;
                    }
                    return;
                }
                const checkEl = e.target.closest('[data-asub-check]');
                if (checkEl) {
                    checkEl.disabled = true;
                    try {
                        await Backend.checkSubscription(checkEl.dataset.asubCheck);
                        this.showToast('已触发检查更新', 2200);
                        this.refreshSubscriptions();
                    } catch (err) {
                        this.showToast('检查失败：' + (err.message || err), 3200);
                        checkEl.disabled = false;
                    }
                    return;
                }
                const delEl = e.target.closest('[data-asub-del]');
                if (delEl) {
                    if (!confirm('确定删除这个订阅吗？已下载的作品与后端下载记录不会被删除。')) return;
                    delEl.disabled = true;
                    try {
                        await Backend.deleteSubscription(delEl.dataset.asubDel);
                        this.showToast('订阅已删除', 2200);
                        this.refreshSubscriptions();
                    } catch (err) {
                        this.showToast('删除失败：' + (err.message || err), 3200);
                        delEl.disabled = false;
                    }
                }
            });
            this.authorEmbed = box;
            this.renderAuthorEmbed();
            return box;
        }

        renderAuthorEmbed() {
            const box = document.getElementById('m3u8-author-sub-embed');
            const author = this.currentAuthorPage();
            if (!box || !author) return;
            if (!Backend.isConfigured()) { box.remove(); this.authorEmbed = null; return; }
            const list = box.querySelector('#m3u8-asub-list');
            if (!list) return;
            const authorEl = box.querySelector('#m3u8-asub-author');
            if (authorEl) authorEl.textContent = '作者 #' + author.id;
            this.updateSubAddButton();
            if (!Backend.isConfigured()) {
                list.innerHTML = '<div class="m3u8-asub-empty">尚未连接 Ark 后端：点击「＋ 添加订阅」或右下角悬浮球，在设置里填写后端地址并登录 / API Key 即可自动追更下载。</div>';
                return;
            }
            if (!this.subSettings || !this.subSettings.configured) {
                list.innerHTML = '<div class="m3u8-asub-empty">请先选择默认订阅下载文件夹：点击右上角「＋ 添加订阅」，首次使用会自动弹出选择默认文件夹。</div>';
                return;
            }
            if (!this._subLoadedOnce) {
                if (!list.innerHTML.trim()) list.innerHTML = '<div class="m3u8-asub-empty">正在读取订阅状态…</div>';
                return;
            }
            const items = (this.subscriptions || []).filter(s => s.author_url === author.url);
            if (!items.length) {
                list.innerHTML = '<div class="m3u8-asub-empty">还没有订阅此作者。点击「＋ 添加订阅」选择全新订阅或续接订阅；添加后默认未启用，需点击「启用」才开始下载。</div>';
                return;
            }
            list.innerHTML = items.map(s => {
                const modeLabel = s.mode === 'full' ? '全新订阅' : '续接订阅';
                const enabled = !!s.enabled;
                const pending = Number(s.pending_count) || 0;
                const task = s.task || null;
                let statusText = '监控中';
                let statusCls = 'green';
                if (!enabled) { statusText = '未启用'; statusCls = 'amber'; }
                else if (s.current) {
                    statusText = task ? ('下载中 ' + Math.round(Number(task.progress) || 0) + '%') : '解析中';
                    statusCls = 'blue';
                } else if (pending > 0) { statusText = '排队中'; statusCls = 'amber'; }
                const folder = s.folder_mode === 'manual'
                    ? ('手动：' + ((s.target && s.target.account_name) || '存储账号') + ' / ' + ((s.target && s.target.path) || '根目录'))
                    : (s.preferred_target && s.preferred_target.account_id
                        ? ('自动匹配 · 已选固定文件夹：' + (s.preferred_target.account_name || '存储账号') + ' / ' + (s.preferred_target.path || '根目录'))
                        : ('自动匹配 · 匹配不到用默认文件夹：' + this.subDefaultLabel()));
                const current = s.current ? ('<div class="m3u8-asub-current">当前作品：' + Utils.escapeHTML(s.current.title || s.current.id) + '</div>') : '';
                const err = s.last_error ? ('<div class="m3u8-asub-err">' + Utils.escapeHTML(s.last_error) + '</div>') : '';
                const sid = Utils.escapeHTML(String(s.id));
                return '<div class="m3u8-asub-card" data-asub-id="' + sid + '">'
                    + '<div class="m3u8-asub-row"><div class="m3u8-asub-name">' + Utils.escapeHTML(s.author_name || s.title || '未命名作者') + '</div>'
                    + '<div class="m3u8-asub-badges"><span class="m3u8-asub-badge blue">' + modeLabel + '</span>'
                    + '<span class="m3u8-asub-badge ' + statusCls + '">' + statusText + '</span></div></div>'
                    + '<div class="m3u8-asub-meta">保存：' + Utils.escapeHTML(folder) + ' · 已下载 ' + (Number(s.downloaded_count) || 0) + ' · 待处理 ' + pending + ' · 跳过 ' + (Number(s.skipped_count) || 0) + ' · 失败 ' + (Number(s.error_count) || 0) + '</div>'
                    + current + err
                    + '<div class="m3u8-asub-card-actions">'
                    + '<button type="button" class="m3u8-asub-btn primary" data-asub-start="' + sid + '"' + (enabled ? ' disabled' : '') + '>启用</button>'
                    + '<button type="button" class="m3u8-asub-btn" data-asub-stop="' + sid + '"' + (enabled ? '' : ' disabled') + '>停止</button>'
                    + '<button type="button" class="m3u8-asub-btn" data-asub-check="' + sid + '"' + (enabled ? '' : ' disabled') + '>立即检查</button>'
                    + '<button type="button" class="m3u8-asub-btn danger" data-asub-del="' + sid + '">删除</button>'
                    + '</div></div>';
            }).join('');
        }

        renderAuthorEmbedError(msg) {
            const box = document.getElementById('m3u8-author-sub-embed');
            const list = box && box.querySelector('#m3u8-asub-list');
            if (list) list.innerHTML = '<div class="m3u8-asub-empty" style="color:#dc2626">订阅读取失败：' + Utils.escapeHTML(msg || '未知错误') + '</div>';
        }

        maybeAutoShowAuthorPanel() {
            this.ensureAuthorEmbed();
            this.syncFloatingButtonVisibility();
            if (this.isVisible) this.renderAuthorEmbed();
        }

        createFolderPickerModal() {
            if (document.getElementById('m3u8-fp-style')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-fp-style';
            style.textContent = `
                #m3u8-downloader-pro-container #m3u8-fp-overlay { color:#e8edf7; }
                #m3u8-downloader-pro-container #m3u8-fp-overlay .m3u8-push-dialog { width:min(660px,94vw); max-height:90vh; }
                #m3u8-downloader-pro-container #m3u8-fp-overlay .m3u8-push-body { gap:10px; }
                #m3u8-downloader-pro-container .m3u8-fp-toolbar { display:flex; gap:8px; align-items:center; flex-wrap:wrap; }
                #m3u8-downloader-pro-container .m3u8-fp-toolbar select,
                #m3u8-downloader-pro-container .m3u8-fp-toolbar input { height:34px; padding:0 10px; border:1px solid rgba(148,163,184,.2); border-radius:10px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:12px; outline:none; font-family:inherit; box-sizing:border-box; }
                #m3u8-downloader-pro-container .m3u8-fp-toolbar select { flex:0 1 165px; min-width:120px; }
                #m3u8-downloader-pro-container .m3u8-fp-toolbar input { flex:1; min-width:120px; }
                #m3u8-downloader-pro-container .m3u8-fp-toolbar .m3u8-push-btn { height:34px; padding:0 12px; flex:none; }
                #m3u8-downloader-pro-container .m3u8-fp-crumbs { display:flex; align-items:center; gap:4px; flex-wrap:wrap; padding:8px 10px; border:1px solid rgba(148,163,184,.14); border-radius:11px; background:rgba(255,255,255,.02); font-size:11.5px; min-height:36px; box-sizing:border-box; }
                #m3u8-downloader-pro-container .m3u8-fp-crumb { padding:2px 6px; border-radius:7px; color:#9fb0cc; cursor:pointer; }
                #m3u8-downloader-pro-container .m3u8-fp-crumb:hover { background:rgba(99,102,241,.18); color:#e0e7ff; }
                #m3u8-downloader-pro-container .m3u8-fp-crumb.cur { color:#fff; font-weight:700; }
                #m3u8-downloader-pro-container .m3u8-fp-sep { color:#5f6f8a; }
                #m3u8-downloader-pro-container .m3u8-fp-list { display:flex; flex-direction:column; gap:4px; min-height:190px; max-height:330px; overflow-y:auto; padding:6px; border:1px solid rgba(148,163,184,.14); border-radius:12px; background:rgba(255,255,255,.018); scrollbar-width:thin; scrollbar-color:#36435d transparent; }
                #m3u8-downloader-pro-container .m3u8-fp-item { display:flex; align-items:center; gap:8px; width:100%; padding:8px 10px; border:0; border-radius:9px; background:transparent; color:#dbe5f5; font-size:12px; text-align:left; cursor:pointer; font-family:inherit; }
                #m3u8-downloader-pro-container .m3u8-fp-item:hover { background:rgba(99,102,241,.16); }
                #m3u8-downloader-pro-container .m3u8-fp-item.up { color:#93c5fd; }
                #m3u8-downloader-pro-container .m3u8-fp-item .ic { flex:none; font-size:14px; line-height:1; }
                #m3u8-downloader-pro-container .m3u8-fp-item .nm { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
                #m3u8-downloader-pro-container .m3u8-fp-empty { padding:26px 12px; text-align:center; color:#7f8da6; font-size:11.5px; }
                #m3u8-downloader-pro-container .m3u8-fp-newrow { display:flex; align-items:center; gap:6px; padding:6px; border:1px solid rgba(129,140,248,.32); border-radius:9px; background:rgba(99,102,241,.1); }
                #m3u8-downloader-pro-container .m3u8-fp-newrow input { flex:1; min-width:0; height:30px; padding:0 9px; border:1px solid rgba(148,163,184,.2); border-radius:8px; background:rgba(8,12,24,.65); color:#e2e8f0; font-size:12px; outline:none; font-family:inherit; }
                #m3u8-downloader-pro-container .m3u8-fp-newrow button { width:28px; height:28px; flex:none; border:0; border-radius:8px; cursor:pointer; font-size:14px; font-weight:700; }
                #m3u8-downloader-pro-container .m3u8-fp-newrow button.ok { background:linear-gradient(135deg,#10b981,#0d9488); color:#fff; }
                #m3u8-downloader-pro-container .m3u8-fp-newrow button.cancel { background:rgba(255,255,255,.08); color:#cbd5e1; }
                #m3u8-downloader-pro-container .m3u8-fp-cur { color:#cbd5e1; font-size:11.5px; line-height:1.5; word-break:break-word; }
                #m3u8-downloader-pro-container #m3u8-fp-overlay .m3u8-push-foot { align-items:center; }
                #m3u8-downloader-pro-container #m3u8-fp-overlay .m3u8-push-foot .m3u8-fp-spacer { flex:1; }
            `;
            (document.head || document.documentElement).appendChild(style);
            this.folderPicker = document.createElement('div');
            this.folderPicker.id = 'm3u8-fp-overlay';
            this.folderPicker.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.68);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);';
            this.folderPicker.innerHTML = [
                '<div class="m3u8-push-dialog" role="dialog" aria-modal="true" aria-label="选择文件夹">',
                '  <div class="m3u8-push-head">',
                '    <div>',
                '      <div class="m3u8-push-title" id="m3u8-fp-title">选择文件夹</div>',
                '      <div class="m3u8-push-desc" id="m3u8-fp-desc">选择存储账号并进入目标文件夹</div>',
                '    </div>',
                '    <button type="button" class="m3u8-icon-btn" id="m3u8-fp-close" aria-label="关闭">✕</button>',
                '  </div>',
                '  <div class="m3u8-push-body">',
                '    <div class="m3u8-fp-toolbar">',
                '      <select id="m3u8-fp-account"></select>',
                '      <input type="text" id="m3u8-fp-search" placeholder="筛选当前目录文件夹…" autocomplete="off">',
                '      <button type="button" class="m3u8-push-btn ghost" id="m3u8-fp-root">根目录</button>',
                '    </div>',
                '    <div class="m3u8-fp-crumbs" id="m3u8-fp-crumbs"></div>',
                '    <div class="m3u8-fp-list" id="m3u8-fp-list"></div>',
                '    <div class="m3u8-fp-cur" id="m3u8-fp-cur">当前:根目录</div>',
                '    <div class="m3u8-push-hint" id="m3u8-fp-hint"></div>',
                '  </div>',
                '  <div class="m3u8-push-foot">',
                '    <button type="button" class="m3u8-push-btn ghost" id="m3u8-fp-new">📁 新建文件夹</button>',
                '    <span class="m3u8-fp-spacer"></span>',
                '    <button type="button" class="m3u8-push-btn ghost" id="m3u8-fp-cancel">取消</button>',
                '    <button type="button" class="m3u8-push-btn primary" id="m3u8-fp-ok">选择当前目录</button>',
                '  </div>',
                '</div>'
            ].join('\n');
            this.container.appendChild(this.folderPicker);
            const q = sel => this.folderPicker.querySelector(sel);
            q('#m3u8-fp-close').addEventListener('click', () => this.closeFolderPicker());
            q('#m3u8-fp-cancel').addEventListener('click', () => this.closeFolderPicker());
            this.folderPicker.addEventListener('mousedown', (e) => { if (e.target === this.folderPicker) this.closeFolderPicker(); });
            q('#m3u8-fp-root').addEventListener('click', () => {
                const st = this.fpState;
                if (!st || st.busy || st.loading) return;
                this.folderPickerNav('', []);
            });
            q('#m3u8-fp-account').addEventListener('change', (e) => {
                const st = this.fpState;
                if (!st || st.busy) return;
                const aid = Number(e.target.value) || 0;
                if (!aid) return;
                st.accountId = aid;
                this.folderPickerNav('', []);
            });
            q('#m3u8-fp-search').addEventListener('input', (e) => {
                const st = this.fpState;
                if (!st) return;
                st.filter = String(e.target.value || '').trim();
                this.renderFolderPicker(st);
            });
            q('#m3u8-fp-new').addEventListener('click', () => this.startFolderPickerNewFolder());
            q('#m3u8-fp-ok').addEventListener('click', () => this.commitFolderPickerSelection());
            q('#m3u8-fp-crumbs').addEventListener('click', (e) => {
                const crumb = e.target.closest('[data-fp-crumb]');
                const st = this.fpState;
                if (!crumb || !st || st.busy || st.loading) return;
                const idx = Number(crumb.dataset.fpCrumb);
                if (idx < 0) { this.folderPickerNav('', []); return; }
                const stack = (st.stack || []).slice(0, idx + 1);
                if (!stack.length) { this.folderPickerNav('', []); return; }
                this.folderPickerNav(stack[stack.length - 1].id, stack);
            });
            document.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape' || !this.folderPicker || this.folderPicker.style.display !== 'flex') return;
                e.preventDefault();
                e.stopImmediatePropagation();
                if (this.fpState && this.fpState.creating) {
                    this.cancelFolderPickerNewFolder();
                    return;
                }
                this.closeFolderPicker();
            }, true);
        }

        ensureOverlayHost() {
            if (!this.container) return;
            this.container.style.display = 'block';
            if (!this.isVisible && this.panel) this.panel.style.display = 'none';
            if (this.floatingButton) this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
        }

        restoreAfterOverlay() {
            if (this.isVisible) return;
            const visible = [this.subModal, this.folderPicker, this.defaultModal, this.pushModal, this.playerModal, this.matchModal, this.badgeMenu]
                .some(m => m && m.style && m.style.display === 'flex');
            if (visible) return;
            if (this.container) this.container.style.display = 'none';
            if (this.panel) this.panel.style.display = '';
            this.syncFloatingButtonVisibility();
        }

        folderPickerCrumbsHtml(st) {
            const stack = st.stack || [];
            const parts = ['<span class="m3u8-fp-crumb' + (stack.length ? '' : ' cur') + '" data-fp-crumb="-1">根目录</span>'];
            stack.forEach((s, i) => {
                parts.push('<span class="m3u8-fp-sep">›</span>');
                parts.push('<span class="m3u8-fp-crumb' + (i === stack.length - 1 ? ' cur' : '') + '" data-fp-crumb="' + i + '">' + Utils.escapeHTML(String(s.name || '')) + '</span>');
            });
            return parts.join('');
        }

        renderFolderPicker(st) {
            if (!this.folderPicker || this.fpState !== st) return;
            const q = sel => this.folderPicker.querySelector(sel);
            const crumbsEl = q('#m3u8-fp-crumbs');
            if (crumbsEl) crumbsEl.innerHTML = this.folderPickerCrumbsHtml(st);
            const curEl = q('#m3u8-fp-cur');
            if (curEl) curEl.textContent = '当前:' + (st.path || '根目录');
            const okBtn = q('#m3u8-fp-ok');
            if (okBtn) {
                okBtn.disabled = !st.accountId || st.loading || st.busy;
                okBtn.textContent = st.okText || '选择当前目录';
            }
            const newBtn = q('#m3u8-fp-new');
            if (newBtn) newBtn.disabled = !st.accountId || st.loading || st.busy;
            const rootBtn = q('#m3u8-fp-root');
            if (rootBtn) rootBtn.disabled = !st.accountId || st.loading || st.busy || !(st.stack || []).length;
            const accSel = q('#m3u8-fp-account');
            if (accSel) accSel.disabled = st.busy || st.creating || st.loading;
            const searchEl = q('#m3u8-fp-search');
            if (searchEl) searchEl.disabled = st.loading || st.busy || st.creating;
            const list = q('#m3u8-fp-list');
            if (!list) return;
            if (st.loading) {
                list.innerHTML = '<div class="m3u8-fp-empty">加载中…</div>';
                return;
            }
            if (st.error) {
                list.innerHTML = '<div class="m3u8-fp-empty">' + Utils.escapeHTML(String(st.error)) + '</div>';
                return;
            }
            let html = '';
            if (st.creating) {
                html += '<div class="m3u8-fp-newrow">'
                    + '<span class="ic">📁</span>'
                    + '<input type="text" id="m3u8-fp-new-input" placeholder="输入文件夹名称" autocomplete="off">'
                    + '<button type="button" class="ok" data-fp-new-ok title="确认">✓</button>'
                    + '<button type="button" class="cancel" data-fp-new-cancel title="取消">×</button>'
                    + '</div>';
            }
            if ((st.stack || []).length) {
                html += '<button type="button" class="m3u8-fp-item up" data-fp-up="1"><span class="ic">↩</span><span class="nm">返回上一层</span></button>';
            }
            const filter = String(st.filter || '').trim().toLowerCase();
            const dirs = (st.items || []).filter(it => it && it.is_dir && (!filter || String(it.name || '').toLowerCase().includes(filter)));
            html += dirs.map((it, idx) =>
                '<button type="button" class="m3u8-fp-item" data-fp-dir="' + idx + '"><span class="ic">📁</span><span class="nm">' + Utils.escapeHTML(String(it.name || '')) + '</span></button>'
            ).join('');
            if (!dirs.length && !st.creating) {
                html += '<div class="m3u8-fp-empty">'
                    + (filter ? '当前目录没有匹配“' + Utils.escapeHTML(String(st.filter)) + '”的文件夹' : '此目录没有子文件夹，可直接选择当前目录')
                    + '</div>';
            }
            list.innerHTML = html;
            list.querySelectorAll('[data-fp-dir]').forEach(btn => btn.addEventListener('click', () => {
                if (st.busy) return;
                const it = dirs[Number(btn.dataset.fpDir)];
                if (!it) return;
                const name = String(it.name || '');
                const nextId = it.id != null ? String(it.id) : '';
                this.folderPickerNav(nextId, (st.stack || []).concat([{ id: nextId, name: name }]));
            }));
            const up = list.querySelector('[data-fp-up]');
            if (up) up.addEventListener('click', () => {
                if (st.busy) return;
                const stack = (st.stack || []).slice(0, -1);
                this.folderPickerNav(stack.length ? stack[stack.length - 1].id : '', stack);
            });
            if (st.creating) this.bindFolderPickerNewInput(st);
        }

        bindFolderPickerNewInput(st) {
            const inp = this.folderPicker && this.folderPicker.querySelector('#m3u8-fp-new-input');
            if (!inp) return;
            if (!inp.value) inp.value = '新建文件夹';
            try { inp.focus(); inp.select(); } catch (_) {}
            inp.addEventListener('keydown', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); this.commitFolderPickerNewFolder(); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.cancelFolderPickerNewFolder(); }
            });
            const row = inp.closest('.m3u8-fp-newrow');
            if (!row) return;
            const ok = row.querySelector('[data-fp-new-ok]');
            const cancel = row.querySelector('[data-fp-new-cancel]');
            if (ok) ok.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.commitFolderPickerNewFolder(); });
            if (cancel) cancel.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); this.cancelFolderPickerNewFolder(); });
        }

        async folderPickerNav(parentId, stack) {
            const st = this.fpState;
            if (!st || !this.folderPicker) return;
            const seq = ++st.seq;
            st.stack = (stack || []).slice();
            st.path = st.stack.map(s => s.name).join('/');
            st.parentId = parentId || '';
            st.items = [];
            st.filter = '';
            st.error = '';
            st.loading = true;
            st.creating = false;
            st.creatingCommitting = false;
            const searchEl = this.folderPicker.querySelector('#m3u8-fp-search');
            if (searchEl) searchEl.value = '';
            const hint = this.folderPicker.querySelector('#m3u8-fp-hint');
            if (hint) hint.textContent = '';
            this.renderFolderPicker(st);
            try {
                const d = await Backend.listDirs(st.accountId, parentId || '', st.path);
                if (this.fpState !== st || seq !== st.seq) return;
                st.loading = false;
                st.items = Array.isArray(d.items) ? d.items : [];
                if (d.parent_id != null && String(d.parent_id) !== '') st.parentId = String(d.parent_id);
                this.renderFolderPicker(st);
            } catch (err) {
                if (this.fpState !== st || seq !== st.seq) return;
                st.loading = false;
                st.error = '读取目录失败：' + (err.message || err);
                this.renderFolderPicker(st);
            }
        }

        async folderPickerResolvePath(st, accountId, path) {
            let parentId = '';
            let stack = [];
            for (const seg of String(path || '').split('/').filter(Boolean)) {
                const d = await Backend.listDirs(accountId, parentId, stack.map(s => s.name).join('/'));
                if (this.fpState !== st) return false;
                const items = Array.isArray(d.items) ? d.items : [];
                const hit = items.find(it => it && it.is_dir && String(it.name || '') === seg);
                if (!hit) return false;
                parentId = hit.id != null ? String(hit.id) : '';
                stack.push({ id: parentId, name: seg });
            }
            if (this.fpState !== st) return false;
            await this.folderPickerNav(parentId, stack);
            return true;
        }

        async openFolderPicker(options) {
            if (!Backend.isConfigured()) {
                this.showToast('请先在设置中配置后端地址并登录或填写 API Key', 3200);
                return;
            }
            if (!this.folderPicker) this.createFolderPickerModal();
            const opts = options || {};
            const st = {
                mode: opts.mode || 'pick',
                title: opts.title || '选择文件夹',
                desc: opts.desc || '',
                okText: opts.okText || '选择当前目录',
                accountId: Number(opts.accountId) || 0,
                accounts: [],
                parentId: '',
                path: '',
                stack: [],
                items: [],
                filter: '',
                loading: true,
                error: '',
                creating: false,
                creatingCommitting: false,
                busy: false,
                seq: 0,
                onPick: typeof opts.onPick === 'function' ? opts.onPick : null
            };
            this.fpState = st;
            this.ensureOverlayHost();
            const q = sel => this.folderPicker.querySelector(sel);
            q('#m3u8-fp-title').textContent = st.title;
            q('#m3u8-fp-desc').textContent = st.desc || '选择存储账号并进入目标文件夹';
            q('#m3u8-fp-ok').textContent = st.okText;
            q('#m3u8-fp-search').value = '';
            q('#m3u8-fp-account').innerHTML = '<option value="0">加载存储账号…</option>';
            q('#m3u8-fp-hint').textContent = '';
            this.renderFolderPicker(st);
            this.folderPicker.style.display = 'flex';
            try {
                const accounts = (await Backend.listStorageAccounts()).filter(a => Number(a.id) > 0 || Number(a.id) === -2);
                if (this.fpState !== st) return;
                st.accounts = accounts;
                if (!accounts.length) {
                    st.loading = false;
                    st.error = '没有可用存储账号，请先在 Ark 后端添加本地硬盘或网盘存储账号';
                    q('#m3u8-fp-account').innerHTML = '<option value="0">没有可用存储账号</option>';
                    this.renderFolderPicker(st);
                    return;
                }
                q('#m3u8-fp-account').innerHTML = accounts.map(a =>
                    '<option value="' + a.id + '">' + Utils.escapeHTML(String(a.name || a.driver || ('账号 #' + a.id))) + '</option>'
                ).join('');
                const wantId = Number(opts.accountId) || 0;
                const picked = accounts.find(a => Number(a.id) === wantId) || accounts[0];
                st.accountId = Number(picked.id);
                q('#m3u8-fp-account').value = String(st.accountId);
                let opened = false;
                if (opts.path && wantId && Number(picked.id) === wantId) {
                    try { opened = await this.folderPickerResolvePath(st, st.accountId, opts.path); } catch (_) { opened = false; }
                }
                if (this.fpState !== st) return;
                if (!opened) await this.folderPickerNav('', []);
            } catch (err) {
                if (this.fpState !== st) return;
                st.loading = false;
                st.error = '读取存储账号失败：' + (err.message || err);
                q('#m3u8-fp-account').innerHTML = '<option value="0">读取失败</option>';
                this.renderFolderPicker(st);
            }
        }

        startFolderPickerNewFolder() {
            const st = this.fpState;
            if (!st || st.loading || st.busy || st.creating) return;
            if (!st.accountId) { this.showToast('请先选择存储账号', 2800); return; }
            st.creating = true;
            st.creatingCommitting = false;
            this.renderFolderPicker(st);
            const list = this.folderPicker.querySelector('#m3u8-fp-list');
            if (list) list.scrollTop = 0;
        }

        cancelFolderPickerNewFolder() {
            const st = this.fpState;
            if (!st || st.creatingCommitting) return;
            st.creating = false;
            st.creatingCommitting = false;
            this.renderFolderPicker(st);
        }

        async commitFolderPickerNewFolder() {
            const st = this.fpState;
            if (!st || st.creatingCommitting || !this.folderPicker) return;
            const inp = this.folderPicker.querySelector('#m3u8-fp-new-input');
            if (!inp) return;
            const name = String(inp.value || '').trim();
            if (!name) { this.showToast('请输入文件夹名称', 2600); inp.focus(); return; }
            if (/[\\/:*?"<>|]/.test(name)) { this.showToast('文件夹名不能包含 \\ / : * ? " < > |', 3000); inp.focus(); return; }
            st.creatingCommitting = true;
            inp.disabled = true;
            const hint = this.folderPicker.querySelector('#m3u8-fp-hint');
            if (hint) hint.textContent = '正在新建文件夹…';
            try {
                await Backend.createFolder(st.accountId, st.parentId || '', name);
                if (this.fpState !== st) return;
                st.creating = false;
                st.creatingCommitting = false;
                if (hint) hint.textContent = '';
                this.showToast('已新建文件夹：' + name, 2400);
                await this.folderPickerNav(st.parentId || '', (st.stack || []).slice());
            } catch (err) {
                if (this.fpState !== st) return;
                st.creatingCommitting = false;
                if (inp) inp.disabled = false;
                if (hint) hint.textContent = '';
                this.showToast('新建失败：' + (err.message || err), 3400);
            }
        }

        async commitFolderPickerSelection() {
            const st = this.fpState;
            if (!st || st.busy || st.loading) return;
            if (!st.accountId) { this.showToast('请选择存储账号', 2600); return; }
            const acc = (st.accounts || []).find(a => Number(a.id) === Number(st.accountId)) || {};
            const stack = st.stack || [];
            const target = {
                account_id: Number(st.accountId),
                account_name: acc.name || ('账号 #' + st.accountId),
                parent_id: st.parentId != null ? String(st.parentId) : '',
                path: st.path || '',
                create_folder: false,
                name: stack.length ? stack[stack.length - 1].name : ''
            };
            st.busy = true;
            this.renderFolderPicker(st);
            const hint = this.folderPicker.querySelector('#m3u8-fp-hint');
            if (hint) hint.textContent = st.mode === 'default' ? '正在保存默认订阅下载文件夹…' : '正在确认选择…';
            try {
                if (st.onPick) await st.onPick(target);
                if (this.fpState === st) this.closeFolderPicker();
            } catch (err) {
                if (this.fpState !== st) return;
                st.busy = false;
                if (hint) hint.textContent = '';
                this.renderFolderPicker(st);
                this.showToast('选择文件夹失败：' + (err.message || err), 3600);
            }
        }

        closeFolderPicker() {
            const st = this.fpState;
            const wasDefault = !!(st && st.mode === 'default');
            if (this.folderPicker) this.folderPicker.style.display = 'none';
            if (st) st.seq = (st.seq || 0) + 1;
            this.fpState = null;
            if (wasDefault) this.defaultNextAction = null;
            this.restoreAfterOverlay();
        }

        closeDefaultFolderModal() {
            this.closeFolderPicker();
        }

        async openDefaultFolderDialog(nextAction) {
            if (!Backend.isConfigured()) {
                this.showToast('请先在设置中配置后端地址并登录或填写 API Key', 3200);
                this.openSettings();
                return;
            }
            this.defaultNextAction = nextAction || null;
            const cur = (this.subSettings && this.subSettings.default_target) || {};
            await this.openFolderPicker({
                mode: 'default',
                title: '选择默认订阅下载文件夹',
                desc: '首次使用订阅下载前，请先选择默认订阅下载文件夹；自动匹配不到文件夹或未手动选择文件夹时，作品会保存到这里',
                okText: '设为默认订阅下载文件夹',
                accountId: cur.account_id || 0,
                path: cur.path || '',
                onPick: async (target) => {
                    const d = await Backend.saveSubscriptionSettings({
                        account_id: target.account_id,
                        account_name: target.account_name || '',
                        parent_id: target.parent_id || '',
                        path: target.path || '',
                        create_folder: false
                    });
                    this.subSettings = Object.assign({}, this.subSettings || {}, d && typeof d === 'object' ? d : {}, { configured: !!d.configured, default_target: d.default_target || null });
                    this.updateSubAddButton();
                    this.showToast('默认订阅下载文件夹已设置：' + this.subDefaultLabel(), 3200);
                    this.refreshSubscriptions();
                    const next = this.defaultNextAction;
                    this.defaultNextAction = null;
                    if (next === 'add' && this.subSettings.configured) {
                        setTimeout(() => {
                            if (!this.subModal || this.subModal.style.display !== 'flex') this.openSubscriptionDialog();
                        }, 80);
                    }
                }
            });
        }

        async openSubscriptionDialog() {
            try {
            if (!this.subModal) { try { this.createSubscriptionModal(); } catch (_) {} }
            if (!Backend.isConfigured()) {
                this.showToast('请先在设置中配置后端地址并登录或填写 API Key', 3200);
                this.openSettings();
                return;
            }
            const author = this.currentAuthorPage();
            if (!author) {
                this.showToast('当前页面不是作者主页，请在作者主页打开悬浮窗后添加订阅', 3200);
                return;
            }
            // 先用后台轮询缓存里的订阅设置立即打开弹窗（不等网络请求）；只有缓存里明确没有配置时才向后端确认一次。
            if (!this.subSettings || typeof this.subSettings !== 'object') this.subSettings = { configured: false, default_target: null };
            if (!this.subSettings.configured) {
                // 最多等 2.5 秒：后端繁忙/超时也照常打开订阅弹窗（不能点了没反应），只有后端明确答复“未配置默认文件夹”时才弹首次设置窗口。
                let explicitUnconfigured = false;
                try {
                    const d = await Promise.race([
                        Backend.getSubscriptionSettings(),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('等待后端订阅设置超时')), 2500))
                    ]);
                    if (d && typeof d === 'object') {
                        this.subSettings = Object.assign({}, this.subSettings, d, {
                            configured: !!d.configured,
                            default_target: d.default_target || null
                        });
                        explicitUnconfigured = !d.configured;
                    }
                } catch (err) {
                    try { console.warn('[ARK视频下载器] 打开订阅弹窗前确认订阅设置失败：' + ((err && err.message) || err)); } catch (_) {}
                }
                if (explicitUnconfigured && !this.subSettings.configured) {
                    if (this.subModal && this.subModal.style.display === 'flex') this.subModal.style.display = 'none';
                    this.openDefaultFolderDialog('add');
                    return;
                }
            }
            const settings = this.subSettings || {};
            const st = {
                source: 'author',
                authorUrl: author.url,
                authorId: author.id,
                keyword: '',
                keywordCrawlerId: '',
                crawlerList: [],
                keywordCrawlersLoaded: false,
                preview: null,
                authorName: '',
                mode: 'resume',
                resumeSkipHistory: true,
                resumeCheckDownloaded: false,
                resumeFillMissing: false,
                resolution: '',
                globalResolution: String(settings.resolution || ''),
                globalResolutionLabel: String(settings.resolution_label || ''),
                crawler: null,
                crawlerId: '',
                modes: this.defaultSubModes(),
                matchGroups: [],
                titleGroups: [],
                prefixKinds: {},
                folderMode: 'auto',
                preferred: null,
                prefixes: [],
                activePrefix: '',
                candidates: [],
                styleName: '',
                styleList: Array.isArray(settings.style_history) ? settings.style_history.slice() : [],
                styleRenaming: '',
                folders: Array.isArray(settings.folder_targets) ? settings.folder_targets.slice() : [],
                baseTarget: null,
                manageFolders: false,
                createAuthorFolder: true,
                matchSeq: 0,
                previewSeq: 0,
                accounts: [],
                accountsLoaded: false,
                manualAccount: 0,
                manualAccountName: '',
                manualTarget: null,
                submitting: false
            };
            if (settings.default_target && settings.default_target.account_id && !st.folders.some(t => t && t.is_default)) {
                st.folders.unshift(Object.assign({}, settings.default_target, { is_default: true }));
            }
            const defFolder = st.folders.find(t => t && t.is_default) || st.folders[0] || null;
            st.baseTarget = defFolder ? this.subNormalizeTarget(defFolder) : null;
            this.subState = st;
            const q = sel => this.subModal.querySelector(sel);
            q('#m3u8-sub-url').value = author.url;
            q('#m3u8-sub-keyword').value = '';
            q('#m3u8-sub-keyword-crawler').innerHTML = '<option value="">读取站点爬虫…</option>';
            q('#m3u8-sub-keyword-hint').textContent = '';
            q('#m3u8-sub-preview-hint').textContent = '';
            q('#m3u8-sub-authorbox').innerHTML = '<b>作者主页：</b>' + Utils.escapeHTML(author.url) + '<br><span style="color:#8fa0bb">正在读取作者信息与作品列表…</span>';
            q('#m3u8-sub-prefixes').innerHTML = '';
            q('#m3u8-sub-cands').innerHTML = '';
            q('#m3u8-sub-match').className = 'm3u8-push-match';
            q('#m3u8-sub-match').textContent = '读取作者后自动匹配后端文件夹…';
            q('#m3u8-sub-match-hint').textContent = '';
            q('#m3u8-sub-targetbox').className = 'm3u8-push-targetbox';
            q('#m3u8-sub-targetbox').textContent = '读取作者后显示保存位置。';
            q('#m3u8-sub-manual-opts').hidden = true;
            q('#m3u8-sub-manual-label').textContent = '';
            q('#m3u8-sub-rule-desc').textContent = '正在读取爬虫自动匹配规则…';
            q('#m3u8-sub-scope-hint').textContent = '匹配范围：正在读取自动文件夹匹配搜索范围…';
            q('#m3u8-sub-default-hint').textContent = '默认文件夹：' + this.subDefaultLabel() + '（匹配不到时自动保存到这里）';
            q('#m3u8-sub-author-folder').checked = true;
            q('#m3u8-sub-author-hint').textContent = '';
            q('#m3u8-sub-style-input').value = '';
            q('#m3u8-sub-style-list').innerHTML = '<span class="m3u8-push-hint">正在读取一级分类文件夹历史…</span>';
            q('#m3u8-sub-resolution').value = '';
            q('#m3u8-sub-resume-skip').checked = true;
            q('#m3u8-sub-resume-check').checked = false;
            q('#m3u8-sub-resume-fill').checked = false;
            q('#m3u8-sub-submit').disabled = false;
            q('#m3u8-sub-submit').textContent = '添加订阅';
            q('#m3u8-sub-tabs').querySelectorAll('[data-sub-source]').forEach(b => {
                const on = b.dataset.subSource === 'author';
                b.classList.toggle('on', on);
                b.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            q('#m3u8-sub-author-source').hidden = false;
            q('#m3u8-sub-search-source').hidden = true;
            this.subUpdateResolutionHint();
            this.renderSubModalModes();
            this.subRenderBaseList(st);
            this.subRenderStyleList();
            this.subRenderTargetBox();
            this.ensureOverlayHost();
            this.subModal.style.display = 'flex';
            this.loadSubStyles(st);
            this.subLoadKeywordCrawlers(st);
            this.subRefreshFolders(st);
            this.subRunPreview();
            // 后台刷新一次订阅设置（全局保存分辨率 / 默认文件夹 / 订阅文件夹 / 一级分类历史），有变化就更新到弹窗。
            this.loadSubSettings().then(() => {
                if (this.subState !== st) return;
                const s = this.subSettings || {};
                st.globalResolution = String(s.resolution || '');
                st.globalResolutionLabel = String(s.resolution_label || '');
                this.subUpdateResolutionHint();
                if (s.default_target && s.default_target.account_id) {
                    const dh = q('#m3u8-sub-default-hint');
                    if (dh) dh.textContent = '默认文件夹：' + this.subDefaultLabel() + '（匹配不到时自动保存到这里）';
                }
                if (Array.isArray(s.style_history)) {
                    st.styleList = s.style_history.slice();
                    this.subRenderStyleList();
                }
                if (Array.isArray(s.folder_targets) && s.folder_targets.length) {
                    const next = s.folder_targets.slice();
                    if (!next.some(t => t && t.is_default) && s.default_target && s.default_target.account_id) {
                        next.unshift(Object.assign({}, s.default_target, { is_default: true }));
                    }
                    st.folders = next;
                    if (!st.baseTarget) {
                        const def = st.folders.find(t => t && t.is_default) || st.folders[0];
                        if (def) st.baseTarget = this.subNormalizeTarget(def);
                    }
                    this.subRenderBaseList(st);
                    this.subRenderTargetBox();
                }
            }).catch(() => {});
            (async () => {
                try {
                    const s = await Backend.getSettings();
                    if (this.subState !== st) return;
                    const scope = s.match_scope || { mode: 'global', volume: null };
                    const vol = scope.volume;
                    const scopeTxt = scope.mode === 'volume' && vol
                        ? ('卷搜索 · ' + (vol.account_name || ('账号 ' + vol.account_id)) + ' / ' + (vol.path || '根目录'))
                        : '全局搜索（跨全部存储账号与本地硬盘）';
                    q('#m3u8-sub-scope-hint').textContent = '匹配范围：' + scopeTxt;
                } catch (_) {
                    if (this.subState === st) q('#m3u8-sub-scope-hint').textContent = '匹配范围：沿用后端 M3U8 推送设置中的自动文件夹匹配搜索范围';
                }
            })();
            } catch (err) {
                try { console.error('[ARK视频下载器] 打开订阅弹窗失败', err); } catch (_) {}
                this.showToast('打开订阅弹窗失败：' + ((err && err.message) || err), 3600);
            }
        }

        subSwitchSource(source) {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const src = source === 'search' ? 'search' : 'author';
            st.source = src;
            const q = sel => this.subModal.querySelector(sel);
            q('#m3u8-sub-tabs').querySelectorAll('[data-sub-source]').forEach(b => {
                const on = b.dataset.subSource === src;
                b.classList.toggle('on', on);
                b.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            q('#m3u8-sub-author-source').hidden = src !== 'author';
            q('#m3u8-sub-search-source').hidden = src !== 'search';
            st.preview = null;
            st.authorName = '';
            st.crawler = null;
            st.crawlerId = '';
            st.matchGroups = [];
            st.titleGroups = [];
            st.prefixes = [];
            st.prefixKinds = {};
            st.activePrefix = '';
            st.candidates = [];
            st.preferred = null;
            st.folderMode = 'auto';
            st.manualTarget = null;
            st.modes = this.defaultSubModes();
            st.mode = 'resume';
            st.previewSeq++;
            st.matchSeq++;
            q('#m3u8-sub-preview-hint').textContent = '';
            q('#m3u8-sub-authorbox').innerHTML = src === 'search'
                ? '<span style="color:#8fa0bb">选择站点爬虫并输入关键词后点击「搜索预览」。</span>'
                : '<span style="color:#8fa0bb">点击「读取作者」读取作者信息与作品列表。</span>';
            q('#m3u8-sub-prefixes').innerHTML = '';
            q('#m3u8-sub-cands').innerHTML = '';
            q('#m3u8-sub-match').className = 'm3u8-push-match';
            q('#m3u8-sub-match').textContent = src === 'search' ? '搜索预览后自动匹配后端文件夹…' : '读取作者后自动匹配后端文件夹…';
            q('#m3u8-sub-match-hint').textContent = '';
            q('#m3u8-sub-targetbox').className = 'm3u8-push-targetbox';
            q('#m3u8-sub-targetbox').textContent = src === 'search' ? '搜索预览后显示保存位置。' : '读取作者后显示保存位置。';
            q('#m3u8-sub-rule-desc').textContent = '正在读取爬虫自动匹配规则…';
            q('#m3u8-sub-submit').disabled = false;
            q('#m3u8-sub-submit').textContent = '添加订阅';
            if (src === 'search') this.subLoadKeywordCrawlers(st);
            this.renderSubModalModes();
            this.subRenderTargetBox();
            this.subUpdateStyleControls();
            const inp = q(src === 'search' ? '#m3u8-sub-keyword' : '#m3u8-sub-url');
            if (inp) inp.focus();
        }

        async subLoadKeywordCrawlers(st) {
            if (!st || !this.subModal) return;
            if (!st.keywordCrawlersLoaded) {
                let list = [];
                try {
                    const d = await Backend.listCrawlers();
                    const items = d && Array.isArray(d.items) ? d.items : [];
                    list = items.filter(c => c && (c.search_enabled === true || c.search_enabled === 1 || c.search_enabled === 'true') && c.enabled !== false)
                        .map(c => ({ id: String(c.id || ''), name: String(c.name || c.id || ''), search_site: String(c.search_site || '') }));
                } catch (_) { list = []; }
                if (this.subState !== st) return;
                st.crawlerList = list;
                st.keywordCrawlersLoaded = true;
            }
            const sel = this.subModal.querySelector('#m3u8-sub-keyword-crawler');
            if (!sel) return;
            const old = sel.value || '';
            if (!st.crawlerList.length) {
                sel.innerHTML = '<option value="">没有支持关键词搜索的爬虫</option>';
                st.keywordCrawlerId = '';
            } else {
                sel.innerHTML = st.crawlerList.map(c => '<option value="' + Utils.escapeHTML(c.id) + '">' + Utils.escapeHTML(c.name || c.id) + '</option>').join('');
                sel.value = (old && st.crawlerList.some(c => c.id === old)) ? old : st.crawlerList[0].id;
                st.keywordCrawlerId = sel.value;
            }
            this.subUpdateKeywordHint();
        }

        subUpdateKeywordHint() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const hint = this.subModal.querySelector('#m3u8-sub-keyword-hint');
            const sel = this.subModal.querySelector('#m3u8-sub-keyword-crawler');
            if (!hint) return;
            const list = Array.isArray(st.crawlerList) ? st.crawlerList : [];
            if (!list.length) {
                hint.textContent = '没有支持关键词搜索的爬虫：请先在后端「增强功能 → 爬虫」添加或启用带 search 配置的爬虫。';
                return;
            }
            const id = sel ? String(sel.value || '') : '';
            if (id) st.keywordCrawlerId = id;
            const it = list.find(c => c.id === id);
            hint.textContent = it
                ? ('使用「' + (it.name || it.id) + '」的 search 配置搜索' + (it.search_site ? '（' + it.search_site + '）' : '') + '；关键词会作为作者名用于作者文件夹与自动匹配。')
                : '请选择站点爬虫并输入关键词，点击「搜索预览」查看结果。';
        }

        subResolutionOptionLabel(code) {
            const s = String(code == null ? '' : code).trim().toLowerCase();
            if (!s || s === 'auto' || s === '自动') return '自动（最高）';
            if (s === '4k' || s === '2160' || s === '2160p') return '4K';
            const digits = s.replace(/[^0-9]/g, '');
            if (digits === '2160') return '4K';
            if (digits) return digits + 'p';
            return '自动（最高）';
        }

        subUpdateResolutionHint() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const sel = this.subModal.querySelector('#m3u8-sub-resolution');
            const hint = this.subModal.querySelector('#m3u8-sub-resolution-hint');
            if (!hint) return;
            const own = String(sel ? sel.value : (st.resolution || '')).trim();
            if (!own) {
                const globalLabel = String(st.globalResolutionLabel || '').trim() || this.subResolutionOptionLabel(st.globalResolution || '');
                hint.textContent = '当前跟随全局设置：' + globalLabel;
            } else if (own === 'auto') {
                hint.textContent = '已指定：' + this.subResolutionOptionLabel('auto');
            } else {
                hint.textContent = '已指定：' + this.subResolutionOptionLabel(own) + '（无对应档位时取不高于它的最高档）';
            }
        }

        async subRefreshFolders(st) {
            if (!st) return;
            try {
                const d = await Backend.getSubscriptionFolders();
                if (this.subState !== st) return;
                if (d && Array.isArray(d.items)) {
                    st.folders = d.items.slice();
                    if (d.default_target && d.default_target.account_id && !st.folders.some(t => t && t.is_default)) {
                        st.folders.unshift(Object.assign({}, d.default_target, { is_default: true }));
                    }
                    if (!st.baseTarget) {
                        const def = st.folders.find(t => t && t.is_default) || st.folders[0];
                        if (def) st.baseTarget = this.subNormalizeTarget(def);
                    }
                }
            } catch (_) {}
            if (this.subState !== st) return;
            this.subRenderBaseList(st);
            this.subRenderTargetBox();
        }

        subRenderBaseList(st) {
            const s = st || this.subState;
            if (!s || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-base-list');
            const note = this.subModal.querySelector('#m3u8-sub-base-note');
            const manageBtn = this.subModal.querySelector('#m3u8-sub-base-manage');
            if (manageBtn) manageBtn.textContent = s.manageFolders ? '完成' : '管理';
            if (!box) return;
            const folders = Array.isArray(s.folders) ? s.folders : [];
            const esc = Utils.escapeHTML;
            const fixedTarget = (s.folderMode === 'manual' && s.manualTarget && s.manualTarget.account_id) || (s.preferred && s.preferred.account_id);
            const chips = folders.map((t, idx) => {
                const nt = this.subNormalizeTarget(t);
                if (!nt) return '';
                const isDef = !!t.is_default;
                const on = !fixedTarget && this.subSameTarget(s.baseTarget, nt);
                const label = (nt.account_name || ('账号 #' + nt.account_id)) + ' / ' + (nt.path || '根目录');
                let html = '<span class="m3u8-sub-base-chip' + (on ? ' on' : '') + '" data-sub-base-idx="' + idx + '" title="' + esc((isDef ? '默认订阅文件夹 · ' : '') + label) + '">'
                    + (on ? '<span class="chk">✓</span>' : '')
                    + '<span class="nm">' + esc(label) + '</span>'
                    + (isDef ? '<span class="m3u8-push-hint">默认</span>' : '')
                    + '</span>';
                if (s.manageFolders) {
                    html += '<span class="m3u8-sub-base-acts">'
                        + (!isDef ? '<button type="button" data-sub-base-default="' + idx + '" title="设为默认订阅文件夹">设为默认</button>' : '')
                        + (!isDef ? '<button type="button" class="del" data-sub-base-remove="' + idx + '" title="删除该订阅文件夹（不会删除文件）">删除</button>' : '')
                        + '</span>';
                }
                return html;
            }).join('');
            const pick = '<button type="button" class="m3u8-sub-base-chip pick" data-sub-base-pick="1" title="在存储账号中选择其它文件夹作为该订阅的保存根目录">＋ 选择其它文件夹…</button>';
            box.innerHTML = (folders.length ? chips : '<span class="m3u8-push-hint">尚未添加订阅文件夹，可直接选择其它文件夹作为该订阅的保存根目录。</span>') + pick;
            if (note) {
                note.textContent = fixedTarget
                    ? '已选择下方固定候选文件夹 / 手动文件夹：订阅文件夹仅作为未固定时的回退保存位置。'
                    : '列表第一个为默认订阅文件夹；未选择固定候选文件夹时使用默认订阅文件夹。';
            }
        }

        subPickBaseFolder() {
            const st = this.subState;
            if (!st) return;
            const cur = st.baseTarget || {};
            this.openFolderPicker({
                mode: 'sub_base',
                title: '选择订阅文件夹',
                desc: '选择存储账号并进入文件夹，作为该订阅的保存根目录；可新建文件夹',
                okText: '设为订阅文件夹',
                accountId: cur.account_id || 0,
                path: cur.path || '',
                onPick: async (target) => {
                    const s = this.subState;
                    if (!s) return;
                    const t = {
                        account_id: Number(target.account_id),
                        account_name: target.account_name || '',
                        parent_id: target.parent_id || '',
                        path: target.path || ''
                    };
                    s.baseTarget = this.subNormalizeTarget(t);
                    let saved = false;
                    try {
                        const d = await Backend.addSubscriptionFolder(Object.assign({}, t, { create_folder: false }));
                        if (this.subState === s && d && Array.isArray(d.items)) {
                            s.folders = d.items.slice();
                            saved = true;
                            if (d.default_target && d.default_target.account_id && !s.folders.some(x => x && x.is_default)) {
                                s.folders.unshift(Object.assign({}, d.default_target, { is_default: true }));
                            }
                        }
                    } catch (_) {}
                    if (this.subState !== s) return;
                    if (!saved && !(s.folders || []).some(x => this.subSameTarget(this.subNormalizeTarget(x), s.baseTarget))) {
                        s.folders = [Object.assign({}, s.baseTarget)].concat(s.folders || []);
                    }
                    this.subRenderBaseList(s);
                    this.subRenderTargetBox();
                    this.showToast('已选择订阅文件夹：' + (s.baseTarget.account_name || ('账号 #' + s.baseTarget.account_id)) + ' / ' + (s.baseTarget.path || '根目录'), 2600);
                }
            });
        }

        async subSetBaseDefault(idx) {
            const st = this.subState;
            if (!st) return;
            const t = (st.folders || [])[idx];
            const nt = this.subNormalizeTarget(t);
            if (!nt) return;
            try {
                const d = await Backend.setSubscriptionFolderDefault(nt);
                if (this.subState !== st) return;
                if (d && Array.isArray(d.items)) st.folders = d.items.slice();
                else st.folders = st.folders.map((x, i) => Object.assign({}, x, { is_default: i === idx }));
                if (d && d.default_target && d.default_target.account_id) {
                    this.subSettings = Object.assign({}, this.subSettings || {}, { default_target: d.default_target, configured: d.configured !== false });
                }
                this.subRenderBaseList(st);
                this.subRenderTargetBox();
                this.showToast('已设为默认订阅文件夹', 2200);
            } catch (err) {
                this.showToast('设置默认订阅文件夹失败：' + (err.message || err), 3200);
            }
        }

        async subRemoveBaseFolder(idx) {
            const st = this.subState;
            if (!st) return;
            const t = (st.folders || [])[idx];
            const nt = this.subNormalizeTarget(t);
            if (!nt) return;
            if (t && t.is_default) { this.showToast('这是当前默认订阅文件夹，请先把其它订阅文件夹设为默认后再删除', 3000); return; }
            try {
                const d = await Backend.removeSubscriptionFolder(nt);
                if (this.subState !== st) return;
                if (d && Array.isArray(d.items)) st.folders = d.items.slice();
                else st.folders = st.folders.filter((x, i) => i !== idx);
                if (this.subSameTarget(st.baseTarget, nt)) {
                    const def = st.folders.find(x => x && x.is_default) || st.folders[0] || null;
                    st.baseTarget = def ? this.subNormalizeTarget(def) : null;
                }
                this.subRenderBaseList(st);
                this.subRenderTargetBox();
                this.showToast('已删除订阅文件夹', 2200);
            } catch (err) {
                this.showToast('删除订阅文件夹失败：' + (err.message || err), 3200);
            }
        }

        async subRunPreview(force) {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const q = sel => this.subModal.querySelector(sel);
            const isSearch = st.source === 'search';
            let payload = null;
            if (isSearch) {
                const keyword = String((q('#m3u8-sub-keyword') || {}).value || '').trim();
                const crawlerId = String((q('#m3u8-sub-keyword-crawler') || {}).value || '').trim();
                if (!keyword) { this.showToast('请填写搜索关键词', 2600); const i = q('#m3u8-sub-keyword'); if (i) i.focus(); return; }
                if (!crawlerId) { this.showToast('请选择支持关键词搜索的站点爬虫', 2600); return; }
                st.keyword = keyword;
                st.keywordCrawlerId = crawlerId;
                payload = { source: 'search', keyword, crawler_id: crawlerId };
            } else {
                const url = String((q('#m3u8-sub-url') || {}).value || '').trim() || String(st.authorUrl || '').trim();
                if (!url) { this.showToast('请填写作者主页链接', 2600); const i = q('#m3u8-sub-url'); if (i) i.focus(); return; }
                if (!/^https?:\/\//i.test(url)) { this.showToast('链接需以 http:// 或 https:// 开头', 2600); const i = q('#m3u8-sub-url'); if (i) i.focus(); return; }
                st.authorUrl = url;
                payload = { url };
            }
            const seq = ++st.previewSeq;
            const btn = q(isSearch ? '#m3u8-sub-keyword-preview' : '#m3u8-sub-url-load');
            const oldText = btn ? btn.textContent : '';
            if (btn) { btn.disabled = true; btn.textContent = isSearch ? '搜索中…' : '读取中…'; }
            const hintEl = q('#m3u8-sub-preview-hint');
            if (hintEl) hintEl.textContent = isSearch ? '正在搜索关键词并匹配文件夹…' : '正在读取作者主页并匹配文件夹（读取全部历史作品可能需要几秒到几十秒）…';
            q('#m3u8-sub-authorbox').innerHTML = isSearch
                ? '<span style="color:#8fa0bb">正在搜索关键词…</span>'
                : '<b>作者主页：</b>' + Utils.escapeHTML(st.authorUrl) + '<br><span style="color:#8fa0bb">正在读取作者信息与作品列表…</span>';
            q('#m3u8-sub-prefixes').innerHTML = '';
            q('#m3u8-sub-cands').innerHTML = '';
            q('#m3u8-sub-match').className = 'm3u8-push-match';
            q('#m3u8-sub-match').textContent = '正在匹配后端文件夹…';
            q('#m3u8-sub-match-hint').textContent = '';
            q('#m3u8-sub-targetbox').className = 'm3u8-push-targetbox';
            q('#m3u8-sub-targetbox').textContent = '正在读取保存位置…';
            q('#m3u8-sub-submit').disabled = false;
            q('#m3u8-sub-submit').textContent = '添加订阅';
            st.preview = null;
            st.candidates = [];
            st.preferred = null;
            st.folderMode = 'auto';
            st.manualTarget = null;
            st.titleGroups = [];
            st.matchGroups = [];
            try {
                // 同一个作者主页 60 秒内复用上次预览结果；同一地址正在预览时复用在途请求（单飞），
                // 反复开关订阅弹窗 / 连点按钮都不会让后端重复整页爬取。
                const cache = this._subPreviewCache;
                const useCache = !isSearch && !force && !!cache && cache.url === st.authorUrl && (Date.now() - cache.ts) < 60000;
                let res = useCache ? cache.data : null;
                if (!res) {
                    if (!this._subPreviewPending) this._subPreviewPending = {};
                    const pkey = isSearch ? ('search|' + st.keyword + '|' + st.keywordCrawlerId) : ('author|' + st.authorUrl);
                    let pending = this._subPreviewPending[pkey];
                    if (!pending) {
                        pending = (isSearch ? Backend.previewSubscriptionSearch(st.keyword, st.keywordCrawlerId) : Backend.previewSubscription(st.authorUrl))
                            .finally(() => { try { if (this._subPreviewPending && this._subPreviewPending[pkey] === pending) delete this._subPreviewPending[pkey]; } catch (_) {} });
                        this._subPreviewPending[pkey] = pending;
                    }
                    res = await pending;
                    if (!isSearch && res) this._subPreviewCache = { url: st.authorUrl, ts: Date.now(), data: res };
                }
                if (this.subState !== st || seq !== st.previewSeq) return;
                const pv = (res && res.preview) || {};
                st.preview = pv;
                st.crawler = pv.crawler || null;
                st.crawlerId = (st.crawler && st.crawler.id) || (isSearch ? st.keywordCrawlerId : '') || '';
                const rawName = String(pv.author_name || '').trim();
                st.authorName = rawName || (isSearch ? String(pv.keyword || st.keyword || '').trim() : '');
                st.matchGroups = Array.isArray(pv.match_groups)
                    ? pv.match_groups.map(g => (Array.isArray(g) ? g : [g]).map(x => String(x || '').trim()).filter(Boolean)).filter(g => g.length)
                    : [];
                const authorName = st.authorName;
                st.titleGroups = st.matchGroups.filter(g => !(g.length === 1 && authorName && Utils.actorNameHit(g[0], authorName)));
                if (!authorName) st.titleGroups = st.matchGroups.slice();
                st.modes = this.subModesForPreview(pv);
                if (!st.modes.some(m => m.value === st.mode)) st.mode = st.modes[0].value;
                const latest = Array.isArray(pv.latest) && pv.latest.length ? pv.latest[0].title : '';
                const existing = pv.existing;
                const esc = Utils.escapeHTML;
                if (isSearch) {
                    const kwLabel = String(pv.keyword || st.keyword || '').trim();
                    q('#m3u8-sub-authorbox').innerHTML =
                        '<b>关键词：</b><span class="m3u8-push-author-pill" title="关键词订阅：关键词会作为作者名用于作者文件夹与自动匹配"><i class="m3u8-push-tag-ico">🔍</i>关键词 ' + esc(kwLabel) + '</span>'
                        + ' · 共 ' + (Number(pv.posts_count) || 0) + ' 个搜索结果'
                        + (rawName && rawName !== kwLabel ? ' · 作者 ' + esc(rawName) : '')
                        + (latest ? '<br><span style="color:#8fa0bb">最新：</span>' + esc(latest) : '')
                        + (existing ? '<br><span style="color:#fbbf24">该关键词已有订阅（' + (existing.mode === 'full' ? '完整订阅' : '续接订阅') + '），可先在面板或后端删除后再重新添加</span>' : '');
                } else {
                    q('#m3u8-sub-authorbox').innerHTML =
                        '<b>作者：</b><span class="m3u8-push-author-pill" title="作者：' + esc(authorName || ('作者 #' + st.authorId)) + '"><i class="m3u8-push-tag-ico">👤</i>作者 ' + esc(authorName || ('作者 #' + st.authorId)) + '</span>'
                        + ' · 共 ' + (Number(pv.posts_count) || 0) + ' 篇作品'
                        + (latest ? '<br><span style="color:#8fa0bb">最新：</span>' + esc(latest) : '')
                        + (existing ? '<br><span style="color:#fbbf24">该作者已有订阅（' + (existing.mode === 'full' ? '完整订阅' : '续接订阅') + '），可先在面板或后端删除后再重新添加</span>' : '');
                }
                if (existing) {
                    q('#m3u8-sub-submit').disabled = true;
                    q('#m3u8-sub-submit').textContent = isSearch ? '该关键词已订阅' : '该作者已订阅';
                }
                if (hintEl) {
                    hintEl.textContent = existing
                        ? (isSearch ? '该关键词已有订阅；如需修改请关闭弹窗后在订阅列表删除后重新添加。' : '该作者已有订阅；如需修改请关闭弹窗后在订阅列表删除后重新添加。')
                        : ((isSearch ? '搜索成功：已按爬虫「' : '读取成功：已识别爬虫「') + ((st.crawler && (st.crawler.name || st.crawler.id)) || '未知') + '」，共 ' + (Number(pv.posts_count) || 0) + (isSearch ? ' 个搜索结果。' : ' 篇作品。'));
                }
                st.prefixes = this.subPrefixesForPreview(pv);
                st.prefixKinds = this.subPrefixKindsFor(pv, st.prefixes);
                st.activePrefix = st.prefixes.find(x => st.prefixKinds[x] === 'author') || st.prefixes[0] || '';
                this.renderSubModalModes();
                this.subRenderPrefixes();
                this.subRenderStyleList();
                this.subUpdateStyleControls();
                await this.subAutoMatch();
            } catch (err) {
                if (this.subState !== st || seq !== st.previewSeq) return;
                const msg = err && err.message ? err.message : String(err);
                if (isSearch) {
                    q('#m3u8-sub-authorbox').innerHTML = '<span style="color:#fbbf24">搜索关键词失败：' + Utils.escapeHTML(msg) + '</span>';
                } else {
                    q('#m3u8-sub-authorbox').innerHTML = '<b>作者主页：</b>' + Utils.escapeHTML(st.authorUrl)
                        + '<br><span style="color:#fbbf24">读取作者主页失败：' + Utils.escapeHTML(msg) + '</span>';
                }
                if (hintEl) hintEl.textContent = (isSearch ? '搜索失败：' : '读取失败：') + msg;
                q('#m3u8-sub-match').className = 'm3u8-push-match warn';
                q('#m3u8-sub-match').textContent = (isSearch ? '搜索预览失败' : '读取作者失败') + '：' + msg;
                this.subRenderTargetBox();
            } finally {
                if (this.subState === st && btn) {
                    btn.disabled = false;
                    btn.textContent = oldText || (isSearch ? '搜索预览' : '读取作者');
                }
            }
        }

        defaultSubModes() {
            return [
                { value: 'full', label: '完整订阅', description: '从最早的作品开始按顺序下载全部历史作品，之后持续跟踪新发布的作品。' },
                { value: 'resume', label: '续接订阅', description: '默认跳过已有历史作品，只下载新发布作品；可在下方开关调整续接方式。' }
            ];
        }

        subModesForPreview(pv) {
            const crawler = pv && pv.crawler;
            const raw = crawler && Array.isArray(crawler.modes) ? crawler.modes : [];
            const list = raw
                .filter(m => m && (m.value === 'full' || m.value === 'resume'))
                .map(m => ({
                    value: m.value,
                    label: String(m.label || (m.value === 'full' ? '全新订阅' : '续接订阅')),
                    description: String(m.description || '')
                }));
            return list.length ? list : this.defaultSubModes();
        }

        renderSubModalModes() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const q = sel => this.subModal.querySelector(sel);
            let modes = Array.isArray(st.modes) && st.modes.length ? st.modes : this.defaultSubModes();
            modes = modes.filter(m => m && (m.value === 'full' || m.value === 'resume'));
            if (!modes.length) modes = this.defaultSubModes();
            st.modes = modes;
            if (!modes.some(m => m.value === st.mode)) st.mode = modes[0].value;
            const box = q('#m3u8-sub-modes');
            if (box) {
                box.innerHTML = modes.map(m => {
                    const label = m.label || (m.value === 'full' ? '全新订阅' : '续接订阅');
                    const desc = m.description || '';
                    return '<button type="button" class="m3u8-sub-choice' + (m.value === st.mode ? ' on' : '') + '" data-sub-mode="' + Utils.escapeHTML(String(m.value)) + '">'
                        + '<b>' + Utils.escapeHTML(label) + '</b>'
                        + (desc ? '<span>' + Utils.escapeHTML(desc) + '</span>' : '')
                        + '</button>';
                }).join('');
            }
            const active = modes.find(m => m.value === st.mode) || modes[0];
            const hint = q('#m3u8-sub-mode-hint');
            if (hint) {
                const crawlerName = st.crawler && st.crawler.name ? ('模式由爬虫「' + st.crawler.name + '」定义，可点击切换') : '可点击切换订阅模式';
                hint.textContent = crawlerName;
            }
            this.subRenderResumeOptions();
        }

        setSubMode(mode) {
            const st = this.subState;
            if (!st) return;
            if (mode !== 'full' && mode !== 'resume') return;
            const allowed = (st.modes && st.modes.length ? st.modes : this.defaultSubModes()).map(m => m.value);
            if (allowed.length && !allowed.includes(mode)) return;
            st.mode = mode;
            this.renderSubModalModes();
        }

        async submitSubscriptionModal() {
            const st = this.subState;
            if (!st || st.submitting) return;
            if (!this.subSettings || !this.subSettings.configured) {
                this.showToast('请先在后端「增强功能 → 订阅下载」设置默认订阅下载文件夹', 3600);
                return;
            }
            const q = sel => this.subModal.querySelector(sel);
            const btn = q('#m3u8-sub-submit');
            if (btn.disabled) return;
            const isSearch = st.source === 'search';
            let url = '';
            let keyword = '';
            let crawlerId = '';
            if (isSearch) {
                keyword = String((q('#m3u8-sub-keyword') || {}).value || '').trim() || String(st.keyword || '').trim();
                crawlerId = String((q('#m3u8-sub-keyword-crawler') || {}).value || '').trim() || String(st.keywordCrawlerId || '').trim();
                if (!keyword) { this.showToast('请填写搜索关键词', 2600); const i = q('#m3u8-sub-keyword'); if (i) i.focus(); return; }
                if (!crawlerId) { this.showToast('请选择支持关键词搜索的站点爬虫', 2600); return; }
            } else {
                url = String((q('#m3u8-sub-url') || {}).value || '').trim() || String(st.authorUrl || '').trim();
                if (!url) { this.showToast('请填写作者主页链接', 2600); const i = q('#m3u8-sub-url'); if (i) i.focus(); return; }
                if (!/^https?:\/\//i.test(url)) { this.showToast('链接需以 http:// 或 https:// 开头', 2600); const i = q('#m3u8-sub-url'); if (i) i.focus(); return; }
                crawlerId = st.crawlerId || '';
            }
            const manualMode = st.folderMode === 'manual';
            const resolution = String((q('#m3u8-sub-resolution') || {}).value || st.resolution || '').trim();
            const payload = {
                mode: st.mode,
                resume_skip_history: st.mode === 'resume' ? ((st.resumeFillMissing || st.resumeCheckDownloaded) ? false : st.resumeSkipHistory !== false) : true,
                resume_check_downloaded: st.mode === 'resume' ? !!st.resumeCheckDownloaded : false,
                resume_fill_missing: st.mode === 'resume' ? !!st.resumeFillMissing : false,
                resolution: resolution,
                folder_mode: manualMode ? 'manual' : 'auto',
                auto_create_folder: false,
                folder_name: '',
                base_target: st.baseTarget && st.baseTarget.account_id ? {
                    account_id: Number(st.baseTarget.account_id),
                    account_name: st.baseTarget.account_name || '',
                    parent_id: st.baseTarget.parent_id || '',
                    path: st.baseTarget.path || ''
                } : null,
                style_name: String(st.styleName || '').trim(),
                create_author_folder: !!st.createAuthorFolder
            };
            if (isSearch) {
                payload.source = 'search';
                payload.keyword = keyword;
                payload.crawler_id = crawlerId;
            } else {
                payload.url = url;
                payload.crawler_id = crawlerId;
            }
            if (manualMode) {
                const mt = st.manualTarget;
                if (!mt || !mt.account_id) { this.showToast('请先点击「手动选择文件夹」选择保存目录', 2800); return; }
                payload.target = {
                    account_id: Number(mt.account_id),
                    account_name: mt.account_name || '',
                    parent_id: mt.parent_id || '',
                    path: mt.path || '',
                    create_folder: false
                };
                payload.preferred_target = null;
            } else {
                payload.preferred_target = st.preferred ? {
                    account_id: Number(st.preferred.account_id),
                    account_name: st.preferred.account_name || '',
                    parent_id: st.preferred.parent_id || '',
                    path: st.preferred.path || ''
                } : null;
                payload.target = null;
            }
            st.submitting = true;
            btn.disabled = true;
            btn.textContent = '添加中…';
            try {
                const res = await Backend.createSubscription(payload);
                const it = res.item || {};
                this.showToast((isSearch
                    ? '已添加关键词订阅：' + (it.keyword || it.author_name || keyword || '关键词')
                    : '已添加订阅：' + (it.author_name || url || '作者')) + '（默认未启用，请点击「启用」开始自动下载）', 3800);
                this._subPreviewCache = null;
                this.closeSubModal();
                this.refreshSubscriptions();
            } catch (err) {
                this.showToast('添加订阅失败：' + (err.message || err), 3800);
                st.submitting = false;
                btn.disabled = false;
                btn.textContent = '添加订阅';
            }
        }

        async refreshSubscriptions() {
            const backendOk = Backend.isConfigured();
            const author = this.currentAuthorPage();
            const openBtn = this.panel && this.panel.querySelector('#m3u8-sub-open-btn');
            if (openBtn) openBtn.style.display = (author && backendOk) ? 'inline-flex' : 'none';
            this.updateSubAddButton();
            if (!backendOk) {
                this.subscriptions = [];
                this._subLoadedOnce = false;
                this.ensureAuthorEmbed();
                this.syncFloatingButtonVisibility();
                return;
            }
            this.ensureAuthorEmbed();
            this.syncFloatingButtonVisibility();
            if (!author) return;
            try {
                const results = await Promise.all([Backend.listSubscriptions(), this.loadSubSettings()]);
                const d = results[0] || {};
                this.subscriptions = Array.isArray(d.items) ? d.items : [];
                this._subLoadedOnce = true;
                this.renderAuthorEmbed();
            } catch (err) {
                this.renderAuthorEmbedError(err.message || String(err));
            }
        }

        renderSubscriptionsForAuthor(authorUrl) {
            const list = this.panel && this.panel.querySelector('#m3u8-sub-list');
            if (!list) return;
            this.updateSubAddButton();
            if (!Backend.isConfigured()) {
                list.innerHTML = '<div class="m3u8-empty compact"><span>!</span><strong>请先连接 Ark 后端</strong><small>在设置中填写后端地址并登录或 API Key</small></div>';
                return;
            }
            if (!this.subSettings || !this.subSettings.configured) {
                list.innerHTML = '<div class="m3u8-empty compact"><span>!</span><strong>请先设置默认订阅下载文件夹</strong><small>请先在后端「增强功能 → 订阅下载」设置默认订阅下载文件夹后才能添加和使用订阅</small></div>';
                return;
            }
            const items = (this.subscriptions || []).filter(s => s.author_url === authorUrl);
            if (!items.length) {
                list.innerHTML = '<div class="m3u8-empty compact"><span>🔔</span><strong>还没有订阅此作者</strong><small>点击右上角「添加订阅」，添加后默认未启用，需点击「启用」才开始下载</small></div>';
                return;
            }
            list.innerHTML = items.map(s => {
                const modeLabel = s.mode === 'full' ? '全新订阅' : '续接订阅';
                const enabled = !!s.enabled;
                const pending = Number(s.pending_count) || 0;
                const task = s.task || null;
                const status = !enabled ? '未启用' : (s.current && task ? ('下载中 ' + Math.round(Number(task.progress) || 0) + '%') : (s.current ? '解析中' : (pending > 0 ? '排队中' : '监控中')));
                const folder = s.folder_mode === 'manual'
                    ? ('手动 · ' + ((s.target && s.target.account_name) || '存储账号') + ' / ' + ((s.target && s.target.path) || '根目录'))
                    : (s.preferred_target && s.preferred_target.account_id
                        ? ('自动匹配 · 已选固定文件夹：' + (s.preferred_target.account_name || '存储账号') + ' / ' + (s.preferred_target.path || '根目录'))
                        : ('自动匹配 · 匹配不到用默认文件夹：' + this.subDefaultLabel()));
                const current = s.current ? ('<div class="m3u8-task-target">当前：' + Utils.escapeHTML(s.current.title || s.current.id) + '</div>') : '';
                const err = s.last_error ? ('<div class="m3u8-task-note err">' + Utils.escapeHTML(s.last_error) + '</div>') : '';
                const sid = Utils.escapeHTML(String(s.id));
                return '<div class="m3u8-task-card" data-sub-id="' + sid + '">'
                    + '<div class="m3u8-task-head"><div class="m3u8-task-main">'
                    + '<div class="m3u8-task-title">' + Utils.escapeHTML(s.author_name || s.title || '作者') + ' · ' + modeLabel + '</div>'
                    + '<div class="m3u8-task-meta"><span class="m3u8-status-pill" style="color:' + (enabled ? '#34d399' : '#fbbf24') + ';"><i></i>' + status + '</span>'
                    + '<span>已下载 ' + (Number(s.downloaded_count) || 0) + ' · 待处理 ' + pending + ' · 共 ' + (Number(s.total_count) || 0) + '</span></div>'
                    + '<div class="m3u8-task-target">' + Utils.escapeHTML(folder) + '</div>' + current + err
                    + '</div></div>'
                    + '<div class="m3u8-task-actions">'
                    + '<button class="m3u8-quiet-btn" type="button" data-sub-start="' + sid + '"' + (enabled ? ' disabled' : '') + '>启用</button>'
                    + '<button class="m3u8-quiet-btn" type="button" data-sub-stop="' + sid + '"' + (enabled ? '' : ' disabled') + '>停止</button>'
                    + '<button class="m3u8-quiet-btn" type="button" data-sub-check="' + sid + '"' + (enabled ? '' : ' disabled') + '>立即检查</button>'
                    + '<button class="m3u8-delete-btn" type="button" data-sub-del="' + sid + '">删除</button>'
                    + '</div></div>';
            }).join('');
            list.querySelectorAll('[data-sub-start]').forEach(btn => btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    await Backend.startSubscription(btn.dataset.subStart);
                    this.showToast('订阅已启用，开始自动下载', 2200);
                    this.refreshSubscriptions();
                } catch (err) {
                    this.showToast('启用失败：' + (err.message || err), 3200);
                    btn.disabled = false;
                }
            }));
            list.querySelectorAll('[data-sub-stop]').forEach(btn => btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    await Backend.stopSubscription(btn.dataset.subStop);
                    this.showToast('订阅已停止，当前下载已取消', 2200);
                    this.refreshSubscriptions();
                } catch (err) {
                    this.showToast('停止失败：' + (err.message || err), 3200);
                    btn.disabled = false;
                }
            }));
            list.querySelectorAll('[data-sub-check]').forEach(btn => btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    await Backend.checkSubscription(btn.dataset.subCheck);
                    this.showToast('已触发检查更新', 2200);
                    this.refreshSubscriptions();
                } catch (err) {
                    this.showToast('检查失败：' + (err.message || err), 3200);
                    btn.disabled = false;
                }
            }));
            list.querySelectorAll('[data-sub-del]').forEach(btn => btn.addEventListener('click', async () => {
                if (!confirm('确定删除这个订阅吗？已下载的作品与后端下载记录不会被删除。')) return;
                btn.disabled = true;
                try {
                    await Backend.deleteSubscription(btn.dataset.subDel);
                    this.showToast('订阅已删除', 2200);
                    this.refreshSubscriptions();
                } catch (err) {
                    this.showToast('删除失败：' + (err.message || err), 3200);
                    btn.disabled = false;
                }
            }));
        }

        createPlayerModal() {
            this.playerModal = document.createElement('div');
            this.playerModal.id = 'm3u8-player-overlay';
            this.playerModal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.82);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);';
            this.playerModal.innerHTML = `
                <div class="m3u8-player-dialog" role="dialog" aria-modal="true" aria-label="视频播放">
                    <div class="m3u8-player-head">
                        <div class="m3u8-player-title" id="m3u8-player-title">播放</div>
                        <div class="m3u8-player-head-actions">
                            <button type="button" class="m3u8-player-head-btn" id="m3u8-player-mute" title="当前静音，点击开启声音">🔇 静音</button>
                            <button type="button" class="m3u8-player-head-btn" id="m3u8-player-folder" style="display:none">所在目录</button>
                            <button type="button" class="m3u8-player-head-btn" id="m3u8-player-newtab" style="display:none">新标签打开</button>
                            <button type="button" class="m3u8-icon-btn" id="m3u8-player-close" aria-label="关闭播放器">✕</button>
                        </div>
                    </div>
                    <div class="m3u8-player-stage">
                        <video id="m3u8-player-video" controls playsinline preload="metadata"></video>
                        <div class="m3u8-player-msg" id="m3u8-player-msg"></div>
                    </div>
                    <div class="m3u8-player-playlist" id="m3u8-player-playlist" hidden></div>
                    <div class="m3u8-player-foot" id="m3u8-player-foot"></div>
                </div>`;
            this.container.appendChild(this.playerModal);
            this.playerModal.querySelector('#m3u8-player-close').addEventListener('click', () => this.closePlayer());
            this.playerModal.querySelector('#m3u8-player-mute').addEventListener('click', () => {
                const video = this.playerModal?.querySelector('#m3u8-player-video');
                const btn = this.playerModal?.querySelector('#m3u8-player-mute');
                if (!video || !btn) return;
                video.muted = !video.muted;
                if (!video.muted && video.volume <= 0) {
                    const defVol = this.getPlayerAudioDefaults().volume;
                    video.volume = (defVol > 0 ? defVol : 100) / 100;
                }
                this.updatePlayerMuteButton(video);
            });
            const pVideo = this.playerModal.querySelector('#m3u8-player-video');
            if (pVideo) {
                pVideo.addEventListener('volumechange', () => this.updatePlayerMuteButton(pVideo));
            }
            this.playerModal.querySelector('#m3u8-player-folder').addEventListener('click', () => {
                const item = this._playerContext && this._playerContext.arkItem;
                if (!item) return;
                const url = MediaMatcher.arkFolderUrl(item);
                if (url) window.open(url, '_blank', 'noopener');
                else this.showToast('无法生成 Ark 目录链接', 2400);
            });
            this.playerModal.querySelector('#m3u8-player-newtab').addEventListener('click', () => {
                const url = this._playerContext && this._playerContext.url;
                if (url) window.open(url, '_blank', 'noopener');
            });
            this.playerModal.addEventListener('mousedown', (e) => { if (e.target === this.playerModal) this.closePlayer(); });
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.playerModal && this.playerModal.style.display === 'flex') this.closePlayer();
            });
        }

        closePlayer() {
            if (this.playerMpegts) {
                try { this.playerMpegts.destroy(); } catch (_) {}
                this.playerMpegts = null;
            }
            if (this.playerHls) {
                try { this.playerHls.destroy(); } catch (_) {}
                this.playerHls = null;
            }
            const video = this.playerModal?.querySelector('#m3u8-player-video');
            if (video) {
                try { video.pause(); } catch (_) {}
                video.onerror = null;
                video.onloadedmetadata = null;
                video.removeAttribute('src');
                while (video.firstChild) video.removeChild(video.firstChild);
                try { video.load(); } catch (_) {}
            }
            if (this.playerObjectUrl) {
                try { URL.revokeObjectURL(this.playerObjectUrl); } catch (_) {}
                this.playerObjectUrl = null;
            }
            if (this.playerModal) this.playerModal.style.display = 'none';
            const msg = this.playerModal?.querySelector('#m3u8-player-msg');
            if (msg) { msg.style.display = 'none'; msg.textContent = ''; }
            const pl = this.playerModal?.querySelector('#m3u8-player-playlist');
            if (pl) { pl.hidden = true; pl.innerHTML = ''; }
            this._playerPlaylist = null;
            this._playerCurrentUrl = '';
            this._playerContext = null;
            this.restoreAfterOverlay();
        }

        openPlayerModal(title, opts) {
            if (!this.playerModal) this.createPlayerModal();
            this.closePlayer();
            if (!this.playerModal) return null;
            const ctx = opts && typeof opts === 'object' ? opts : {};
            this._playerContext = ctx;
            this.ensureOverlayHost();
            const titleEl = this.playerModal.querySelector('#m3u8-player-title');
            if (titleEl) titleEl.textContent = title || '播放';
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            if (foot) foot.textContent = '';
            const folderBtn = this.playerModal.querySelector('#m3u8-player-folder');
            const tabBtn = this.playerModal.querySelector('#m3u8-player-newtab');
            if (folderBtn) folderBtn.style.display = ctx.arkItem ? '' : 'none';
            if (tabBtn) tabBtn.style.display = ctx.url ? '' : 'none';
            try { this.container.appendChild(this.playerModal); } catch (_) {}
            this.playerModal.style.display = 'flex';
            const video = this.playerModal.querySelector('#m3u8-player-video');
            // 按设置里的默认音量 / 默认静音播放。
            if (video) this.applyPlayerAudioDefaults(video);
            return video;
        }

        getPlayerAudioDefaults() {
            let cfg = {};
            try { cfg = Utils.getConfig() || {}; } catch (_) { cfg = {}; }
            const volRaw = Number(cfg.playerVolume);
            const volume = Number.isFinite(volRaw) ? Math.max(0, Math.min(100, Math.round(volRaw))) : 100;
            const muted = cfg.playerMuted !== false;
            return { volume, muted };
        }

        updatePlayerMuteButton(video) {
            const btn = this.playerModal?.querySelector('#m3u8-player-mute');
            if (!btn) return;
            const v = video || this.playerModal?.querySelector('#m3u8-player-video');
            const muted = !!(v && (v.muted || v.volume === 0));
            btn.textContent = muted ? '🔇 静音' : '🔊 有声';
            btn.title = muted ? '当前静音，点击开启声音' : '当前有声，点击静音';
        }

        applyPlayerAudioDefaults(video) {
            if (!video) return null;
            const { volume, muted } = this.getPlayerAudioDefaults();
            try {
                video.defaultVolume = volume / 100;
                video.defaultMuted = muted;
                video.volume = volume / 100;
                video.muted = muted;
            } catch (_) {}
            this.updatePlayerMuteButton(video);
            return { volume, muted };
        }

        // 非静音默认播放时若被浏览器自动播放策略拦截，自动回退为静音播放并同步按钮状态。
        playVideoWithAudioFallback(video) {
            if (!video) return;
            const onReject = () => {
                try {
                    if (video.muted) return;
                    video.muted = true;
                    this.updatePlayerMuteButton(video);
                    const p2 = video.play();
                    if (p2 && p2.catch) p2.catch(() => {});
                } catch (_) {}
            };
            try {
                const p = video.play();
                if (p && p.catch) p.catch(onReject);
            } catch (_) {}
        }

        showPlayerMessage(text) {
            const msg = this.playerModal?.querySelector('#m3u8-player-msg');
            if (!msg) { if (text) this.showToast(text, 3200); return; }
            if (!text) { msg.style.display = 'none'; msg.textContent = ''; return; }
            msg.textContent = text;
            msg.style.display = 'flex';
        }

        async playArkItem(item) {
            if (!item || !item.id || item.is_dir) {
                this.showToast('该结果不是可播放的文件', 2600);
                return;
            }
            const title = item.name || 'Ark 播放';
            const ctx = {
                arkItem: item,
                url: '',
                meta: MediaMatcher.getCachedArkMediaInfo(item) || null
            };
            const video = this.openPlayerModal(title, ctx);
            if (!video) return;
            const directUrl = MediaMatcher.arkDirectPlayUrl(item);
            if (!directUrl) this.showPlayerMessage('正在解析播放地址…');
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            if (foot) foot.textContent = this.arkItemMetaBits(item, ctx.meta);
            try {
                const info = directUrl ? { url: directUrl, kind: 'proxy' } : await MediaMatcher.arkPlayInfo(item);
                if (this._playerContext !== ctx) return;
                const url = info.url;
                ctx.url = url;
                const tabBtn = this.playerModal.querySelector('#m3u8-player-newtab');
                if (tabBtn) tabBtn.style.display = '';
                let pathname = '';
                try { pathname = new URL(url).pathname; } catch (_) {}
                if (String(info.kind || '').toLowerCase() === 'player' || /\/player\/?$/i.test(pathname)) {
                    window.open(url, '_blank', 'noopener');
                    this.showPlayerMessage('已在新标签打开播放器');
                    return;
                }
                this.showPlayerMessage('');
                video.onloadedmetadata = () => {
                    if (this._playerContext !== ctx) return;
                    const bits = [];
                    const res = video.videoWidth && video.videoHeight ? Utils.resolutionLabelFromDimensions(video.videoWidth, video.videoHeight) : '';
                    const dur = isFinite(video.duration) && video.duration > 0 ? Utils.formatDurationClock(video.duration) : '';
                    if (res) bits.push(res);
                    if (dur) bits.push(dur);
                    if (bits.length && foot) {
                        const rest = [MediaMatcher.arkStorageLabel(item), Number(item.size) > 0 ? Utils.formatSize(item.size) : ''].filter(Boolean);
                        foot.textContent = rest.concat(bits).join(' · ');
                    }
                };
                video.onerror = () => this.showPlayerMessage('浏览器无法直接播放该视频，请点击右上角「新标签打开」或使用本地播放器');
                video.src = url;
                this.playVideoWithAudioFallback(video);
                if (!ctx.meta) {
                    MediaMatcher.ensureArkMediaInfo([item]).then(map => {
                        const m = map.get(MediaMatcher.arkMediaKey(item));
                        if (m && m.ok && this._playerContext === ctx) {
                            ctx.meta = m;
                            if (foot) foot.textContent = this.arkItemMetaBits(item, m);
                        }
                    }).catch(() => {});
                }
            } catch (err) {
                if (this._playerContext === ctx) this.showPlayerMessage('Ark 播放失败：' + (err.message || err));
            }
        }

        getMpegtsLib() {
            return PlayerLibs.defs.mpegts.find();
        }

        async ensurePlayerLib(name) {
            try {
                const def = PlayerLibs.defs[name];
                if (!def) return null;
                const hit = def.find();
                if (hit) return hit;
                return await PlayerLibs.load(name);
            } catch (_) {
                return null;
            }
        }

        async playMediaBlob(blob, title, ext, mime) {
            const video = this.openPlayerModal(title);
            if (!video) return;
            const url = URL.createObjectURL(blob);
            this.playerObjectUrl = url;
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            if (foot) foot.textContent = `${title}${blob.size ? ' · ' + Utils.formatSize(blob.size) : ''}`;
            const normalizedExt = String(ext || '').toLowerCase();
            const isTs = normalizedExt === 'ts' || /mp2t/i.test(mime || '');
            if (isTs) {
                let lib = this.getMpegtsLib();
                if (!lib) {
                    this.showPlayerMessage('正在加载播放组件…');
                    lib = await this.ensurePlayerLib('mpegts');
                    if (this.playerObjectUrl !== url || !this.playerModal || this.playerModal.style.display !== 'flex') return;
                    this.showPlayerMessage('');
                }
                if (lib && typeof lib.createPlayer === 'function') {
                    try {
                        const player = lib.createPlayer({ type: 'mse', url, isLive: false }, { enableWorker: true, lazyLoad: false, stashInitialSize: 128 });
                        this.playerMpegts = player;
                        const errEvent = (lib.Events && lib.Events.ERROR) || 'error';
                        if (typeof player.on === 'function') {
                            player.on(errEvent, (type, detail) => {
                                this.showPlayerMessage('播放失败：' + (detail || type || '浏览器无法解码该 TS 文件'));
                            });
                        }
                        if (typeof player.attachMediaElement === 'function') player.attachMediaElement(video);
                        if (typeof player.load === 'function') player.load();
                        const playPromise = typeof player.play === 'function' ? player.play() : null;
                        if (playPromise && playPromise.catch) playPromise.catch(() => {});
                        return;
                    } catch (err) {
                        try { if (this.playerMpegts) this.playerMpegts.destroy(); } catch (_) {}
                        this.playerMpegts = null;
                        console.warn('[M3U8] mpegts 播放初始化失败，尝试原生播放', err);
                    }
                }
            }
            video.src = url;
            video.onerror = () => this.showPlayerMessage(isTs
                ? '浏览器无法直接播放 .ts 文件，且 mpegts.js 不可用；请使用本地播放器'
                : '浏览器无法直接播放该视频格式，请改用本地播放器');
            this.playVideoWithAudioFallback(video);
        }

        getOpenFilePicker() {
            try {
                if (typeof window.showOpenFilePicker === 'function') return window.showOpenFilePicker.bind(window);
                if (typeof unsafeWindow !== 'undefined' && unsafeWindow && typeof unsafeWindow.showOpenFilePicker === 'function') {
                    return unsafeWindow.showOpenFilePicker.bind(unsafeWindow);
                }
            } catch (_) {}
            return null;
        }

        async ensureFileReadPermission(handle) {
            if (!handle) return false;
            if (typeof handle.queryPermission !== 'function' && typeof handle.requestPermission !== 'function') return true;
            try {
                let state = typeof handle.queryPermission === 'function' ? await handle.queryPermission({ mode: 'read' }) : 'prompt';
                if (state === 'granted') return true;
                if (typeof handle.requestPermission === 'function') state = await handle.requestPermission({ mode: 'read' });
                return state === 'granted';
            } catch (_) {
                return false;
            }
        }

        async readLocalFileHandle(handle, download) {
            if (!handle || typeof handle.getFile !== 'function') throw new Error('文件句柄不可用');
            const granted = await this.ensureFileReadPermission(handle);
            if (!granted) throw new Error('未获得本地文件读取权限');
            try {
                const file = await handle.getFile();
                if (!file || !file.size) throw new Error('本地文件为空或已被移动');
                return file;
            } catch (err) {
                if (download && err && err.name === 'NotFoundError') {
                    download.saveHandle = null;
                    this.downloadManager?.persistTask?.(download);
                }
                throw err;
            }
        }

        attachLocalHandle(download, handle) {
            if (!download || !handle) return;
            download.saveHandle = handle;
            download.savedFileName = handle.name || download.savedFileName || '';
            if (!download.savedName) download.savedName = download.savedFileName;
            this.downloadManager?.persistTask?.(download);
        }

        async playLocalTask(id) {
            const download = this.downloadManager?.downloads.get(id);
            if (!download) return;
            if (download.status !== 'completed') { this.showToast('下载完成后才能播放', 2500); return; }
            try {
                let handle = download.saveHandle || download.fileHandle || null;
                if (!handle) {
                    const picker = this.getOpenFilePicker();
                    if (!picker) { this.showToast('当前浏览器不支持读取本地文件，无法播放', 3000); return; }
                    this.showToast('请选择已下载的视频文件', 2600);
                    let picked;
                    try { picked = await picker({ multiple: false, startIn: 'downloads' }); }
                    catch (pickErr) {
                        if (pickErr && pickErr.name === 'AbortError') throw pickErr;
                        picked = await picker({ multiple: false });
                    }
                    handle = Array.isArray(picked) ? picked[0] : picked;
                    if (!handle) return;
                    this.attachLocalHandle(download, handle);
                }
                const file = await this.readLocalFileHandle(handle, download);
                const fileName = file.name || download.savedName || download.savedFileName || download.title || 'video';
                const ext = (fileName.split('.').pop() || download.containerExt || '').toLowerCase();
                await this.playMediaBlob(file, download.title || fileName, ext, file.type || download.outputMime || '');
            } catch (err) {
                if (err && err.name === 'AbortError') return;
                this.showToast('播放失败：' + (err.message || err), 3500);
            }
        }

        async openLocalFolder(id) {
            const download = this.downloadManager?.downloads.get(id);
            if (!download) return;
            const picker = this.getOpenFilePicker();
            if (!picker) { this.showToast('当前浏览器不支持打开本地目录，请在浏览器下载内容中查看', 3200); return; }
            const handle = download.saveHandle || download.fileHandle || null;
            if (handle) {
                try {
                    const picked = await picker({ multiple: false, startIn: handle });
                    const selected = Array.isArray(picked) ? picked[0] : picked;
                    if (selected && !download.saveHandle) this.attachLocalHandle(download, selected);
                    return;
                } catch (err) {
                    if (err && err.name === 'AbortError') return;
                    console.warn('[M3U8] 以文件所在目录打开失败，回退到下载目录', err);
                }
            }
            try {
                let picked;
                try { picked = await picker({ multiple: false, startIn: 'downloads' }); }
                catch (pickErr) {
                    if (pickErr && pickErr.name === 'AbortError') throw pickErr;
                    picked = await picker({ multiple: false });
                }
                const selected = Array.isArray(picked) ? picked[0] : picked;
                if (selected) {
                    if (!download.saveHandle) this.attachLocalHandle(download, selected);
                    this.showToast('已定位本地文件：' + (selected.name || download.title || ''), 2600);
                }
            } catch (err) {
                if (err && err.name === 'AbortError') return;
                this.showToast('无法打开目录：' + (err.message || err), 3200);
            }
        }

        getBackendFolderLink(task) {
            const base = Backend.baseUrl(Backend.getConfig());
            if (!base || !task) return '';
            let acc = Number(task.target_account_id);
            const kind = String(task.target_kind || '').toLowerCase();
            if (!Number.isFinite(acc) || acc === 0) {
                if (kind === 'local' || kind === 'local_dir') acc = -2;
                else return '';
            }
            if (acc < -2) return '';
            let path = String(task.target_path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            if (!path && task.uploaded && task.remote_path) {
                const rp = String(task.remote_path).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                const idx = rp.lastIndexOf('/');
                path = idx > 0 ? rp.slice(0, idx) : '';
            }
            return `${base}/#ark=${encodeURIComponent(String(acc) + ':' + path)}`;
        }

        playBackendTask(id) {
            const task = (Array.isArray(this.backendTasks) ? this.backendTasks : []).find(t => String(t.id) === String(id));
            if (!task) return;
            if (!(task.status === 'completed' && !task.uploaded && task.file_url)) {
                this.showToast('该记录没有可播放的后端文件', 2800);
                return;
            }
            const cfg = Backend.getConfig();
            const url = Backend.fileUrl(task.id, cfg.token, cfg.apiKey);
            const title = task.file_name || task.title || '后端视频';
            const video = this.openPlayerModal(title);
            if (!video) return;
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            if (foot) foot.textContent = `${title} · 后端文件流式播放`;
            video.src = url;
            video.onerror = () => this.showPlayerMessage('浏览器无法播放该后端视频，可点击「下载文件」保存到本地');
            this.playVideoWithAudioFallback(video);
        }

        openBackendTaskFolder(id) {
            const task = (Array.isArray(this.backendTasks) ? this.backendTasks : []).find(t => String(t.id) === String(id));
            if (!task) return;
            const link = this.getBackendFolderLink(task);
            if (!link) { this.showToast('这条记录没有可打开的保存目录', 2800); return; }
            try {
                const w = (typeof unsafeWindow !== 'undefined' && unsafeWindow && typeof unsafeWindow.open === 'function') ? unsafeWindow : window;
                w.open(link, '_blank', 'noopener');
            } catch (err) {
                this.showToast('打开目录失败：' + (err.message || err), 3000);
            }
        }

        copyPlainText(text) {
            try {
                if (typeof GM_setClipboard === 'function') { GM_setClipboard(String(text), 'text'); return true; }
            } catch (_) {}
            try {
                if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                    navigator.clipboard.writeText(String(text)).catch(() => {});
                    return true;
                }
            } catch (_) {}
            return false;
        }

        potPlayerUrlArg(url) {
            return String(url || '')
                .replace(/%(?![0-9A-Fa-f]{2})/g, '%25')
                .replace(/@/g, '%40')
                .replace(/#/g, '%23')
                .replace(/\s/g, t => '%' + t.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
                .replace(/[^\x20-\x7e]/g, t => encodeURIComponent(t));
        }

        playWithPotPlayer(url, title) {
            const clean = v => String(v || '').replace(/[\r\n]/g, ' ').replace(/"/g, ' ').trim();
            const target = this.potPlayerUrlArg(url);
            if (!target) return;
            const cmd = [
                'potplayer://' + target,
                '/user_agent="' + clean(navigator.userAgent || '') + '"',
                '/referer="' + clean(window.location.href) + '"',
                title ? '/title="' + clean(title) + '"' : ''
            ].filter(Boolean).join(' ');
            this.copyPlainText(cmd);
            try { window.open('potplayer:///clipboard', '_self'); } catch (_) {}
            this.showToast('已发送到 PotPlayer 播放', 2800);
        }

        playDetectedMedia(url, title, opts) {
            const target = String(url || '').trim();
            if (!target) { this.showToast('没有可播放的视频地址', 2400); return; }
            const name = title || Utils.extractTitle();
            const cfg = Utils.getConfig();
            const mode = ['potplayer', 'system'].includes(cfg.externalPlayer) ? cfg.externalPlayer : 'builtin';
            if (mode === 'potplayer') { this.playWithPotPlayer(target, name); return; }
            if (mode === 'system') {
                try { window.open(target, '_blank', 'noopener'); } catch (_) {}
                this.showToast('已在新标签打开视频链接', 2400);
                return;
            }
            const o = opts && typeof opts === 'object' ? opts : {};
            let playlist = Array.isArray(o.playlist) ? o.playlist.filter(it => it && it.url) : null;
            if (!playlist || !playlist.length) {
                try { playlist = this.getOrderedDetectedList(); } catch (_) { playlist = []; }
            }
            this.playDetectedInPlayer(target, name, playlist);
        }

        getHlsLib() {
            return PlayerLibs.defs.hls.find();
        }

        renderPlayerPlaylist() {
            if (!this.playerModal) return;
            const box = this.playerModal.querySelector('#m3u8-player-playlist');
            if (!box) return;
            const list = Array.isArray(this._playerPlaylist) ? this._playerPlaylist : [];
            if (list.length < 2) {
                box.hidden = true;
                box.innerHTML = '';
                return;
            }
            const esc = Utils.escapeHTML;
            const cur = this._playerCurrentUrl || '';
            box.innerHTML = '<span class="m3u8-ppl-label">切换视频</span>' + list.map((it, i) => {
                const resRaw = it.resolution || this.getKnownResolution(it.url) || Utils.guessResolutionFromText((it.title || '') + ' ' + (it.url || ''));
                const res = Utils.normalizeResolutionLabel(resRaw || '') || resRaw || '';
                const durNum = Number(it.duration) || this.getKnownDuration(it.url) || 0;
                const dur = durNum > 0 ? Utils.formatDurationClock(durNum) : '';
                const name = it.title || ('视频 ' + (i + 1));
                const on = it.url === cur;
                return '<button type="button" class="m3u8-ppl-btn' + (on ? ' on' : '') + '" data-ppl-idx="' + i + '" title="' + esc(name) + '"' + (on ? ' aria-current="true"' : '') + '>'
                    + '<span class="m3u8-ppl-idx">' + (i + 1) + '</span>'
                    + (res ? '<span class="m3u8-ppl-res">' + esc(res) + '</span>' : '')
                    + (dur ? '<span class="m3u8-ppl-dur">' + esc(dur) + '</span>' : '')
                    + '<span class="m3u8-ppl-name">' + esc(name) + '</span>'
                    + '</button>';
            }).join('');
            box.hidden = false;
            box.querySelectorAll('[data-ppl-idx]').forEach(btn => {
                btn.addEventListener('click', () => {
                    const i = Number(btn.dataset.pplIdx);
                    const it = list[i];
                    if (!it || it.url === this._playerCurrentUrl) return;
                    this.playDetectedInPlayer(it.url, it.title, list);
                });
            });
            const active = box.querySelector('.m3u8-ppl-btn.on');
            if (active && typeof active.scrollIntoView === 'function') {
                try { active.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (_) {}
            }
        }

        async playDetectedInPlayer(url, title, playlist) {
            const target = String(url || '').trim();
            if (!target) return;
            let list = Array.isArray(playlist) ? playlist.filter(it => it && it.url) : null;
            if (!list || !list.length) {
                try { list = this.getOrderedDetectedList(); } catch (_) { list = []; }
            }
            if (list.some(it => it.url === target)) {
                const hit = list.find(it => it.url === target);
                if (!hit.title && title) hit.title = title;
            } else {
                list = [];
            }
            const video = this.openPlayerModal(title, { url: target });
            if (!video) return;
            this._playerPlaylist = list.length ? list : null;
            this._playerCurrentUrl = target;
            this.renderPlayerPlaylist();
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            const curMeta = list.find(it => it.url === target) || {};
            const res = this.getKnownResolution(target) || Utils.normalizeResolutionLabel(curMeta.resolution || '') || Utils.guessResolutionFromText((title || '') + ' ' + target);
            const dur = this.getKnownDuration(target) || Number(curMeta.duration) || 0;
            if (foot) foot.textContent = [title, res, dur > 0 ? Utils.formatDurationClock(dur) : ''].filter(Boolean).join(' · ');
            this.applyPlayerAudioDefaults(video);
            const alive = () => !!(this.playerModal && this._playerCurrentUrl === target && this.playerModal.style.display === 'flex');
            const isHlsUrl = /\.m3u8?(?:$|[?#])/i.test(target) || /\.m3u8?(?:$|[?#])/i.test(String(target).split(/[?#]/)[0]);
            if (isHlsUrl) {
                let HlsLib = this.getHlsLib();
                if (!HlsLib) {
                    // hls.js 按需加载（首次播放 HLS 时从 CDN 拉取并缓存）。
                    this.showPlayerMessage('正在加载 HLS 播放组件…');
                    HlsLib = await this.ensurePlayerLib('hls');
                    if (!alive()) return;
                    this.showPlayerMessage('');
                }
                if (HlsLib && typeof HlsLib.isSupported === 'function' && HlsLib.isSupported()) {
                    try {
                        const hls = new HlsLib({ enableWorker: true, lowLatencyMode: false });
                        this.playerHls = hls;
                        if (HlsLib.Events && HlsLib.Events.ERROR) {
                            hls.on(HlsLib.Events.ERROR, (ev, data) => {
                                if (!data || !data.fatal) return;
                                if (data.type && HlsLib.ErrorTypes && data.type === HlsLib.ErrorTypes.NETWORK_ERROR) {
                                    try { hls.startLoad(); return; } catch (_) {}
                                }
                                this.showPlayerMessage('播放失败：' + (data.details || '视频流加载失败') + '，可点击右上角「新标签打开」或下载到本地');
                            });
                        }
                        hls.loadSource(target);
                        hls.attachMedia(video);
                        if (HlsLib.Events && HlsLib.Events.MANIFEST_PARSED) {
                            hls.on(HlsLib.Events.MANIFEST_PARSED, () => {
                                this.playVideoWithAudioFallback(video);
                            });
                        }
                        return;
                    } catch (_) {
                        try { if (this.playerHls) this.playerHls.destroy(); } catch (_) {}
                        this.playerHls = null;
                    }
                }
            } else if (/\.(?:ts|m2ts|flv)(?:$|[?#])/i.test(target) || /\.(?:ts|m2ts|flv)(?:$|[?#])/i.test(String(target).split(/[?#]/)[0])) {
                // 只有 .ts/.flv 这类浏览器原生播不了的格式才按需加载 mpegts.js。
                let lib = this.getMpegtsLib();
                if (!lib) {
                    this.showPlayerMessage('正在加载播放组件…');
                    lib = await this.ensurePlayerLib('mpegts');
                    if (!alive()) return;
                    this.showPlayerMessage('');
                }
                if (lib && typeof lib.createPlayer === 'function') {
                    try {
                        const player = lib.createPlayer({ type: 'mse', url: target, isLive: false }, { enableWorker: true, lazyLoad: false, stashInitialSize: 128 });
                        this.playerMpegts = player;
                        const errEvent = (lib.Events && lib.Events.ERROR) || 'error';
                        if (typeof player.on === 'function') {
                            player.on(errEvent, () => {
                                try { if (this.playerMpegts === player) { player.destroy(); this.playerMpegts = null; } } catch (_) {}
                                this.showPlayerMessage('播放失败：浏览器无法解码该视频，可点击右上角「新标签打开」或下载到本地');
                            });
                        }
                        if (typeof player.attachMediaElement === 'function') player.attachMediaElement(video);
                        if (typeof player.load === 'function') player.load();
                        const playPromise = typeof player.play === 'function' ? player.play() : null;
                        if (playPromise && playPromise.catch) playPromise.catch(() => {});
                        return;
                    } catch (_) {
                        try { if (this.playerMpegts) this.playerMpegts.destroy(); } catch (_) {}
                        this.playerMpegts = null;
                    }
                }
            }
            if (!alive()) return;
            video.src = target;
            video.onerror = () => this.showPlayerMessage('浏览器无法直接播放该链接，可点击右上角「新标签打开」或下载到本地');
            this.playVideoWithAudioFallback(video);
        }

        async openPushDialog(url, title, extra) {
            if (!Backend.isConfigured()) {
                this.showToast('请先在设置中填写后端地址，并配置 API Key 或登录账号', 3000);
                this.openSettings();
                return;
            }
            const meta = extra && typeof extra === 'object' ? extra : {};
            const author = String(meta.authorName || Utils.extractAuthorName() || '').trim();
            const authorKeywords = Utils.authorMatchKeywords(author);
            const useAuthor = !!(author && authorKeywords.length);
            // 作者名存在时默认按作者名匹配（含模糊匹配）；但标题拆解出的关键词候选仍排在作者关键词后面展示，
            // 点击标题候选即可按该标题前缀检索匹配文件夹。
            const titlePrefixes = Utils.buildTitlePrefixes(title).filter(x => !authorKeywords.includes(x));
            const prefixes = [...authorKeywords, ...titlePrefixes];
            const resolution = Utils.normalizeResolutionLabel(meta.resolution || this.getKnownResolution(url) || Utils.guessResolutionFromText((title || '') + ' ' + (url || '')) || '');
            this.pushState = {
                url,
                title,
                author,
                authorKeywords,
                titlePrefixes,
                resolution,
                prefixes,
                prefixKinds: { ...Object.fromEntries(authorKeywords.map(x => [x, 'author'])), ...Object.fromEntries(titlePrefixes.map(x => [x, 'title'])) },
                activePrefix: prefixes.length ? prefixes[0] : '',
                candidates: [],
                manualCandidates: [],
                accounts: [],
                selected: null,
                searchSeq: 0
            };
            const p = this.pushState;
            const q = sel => this.pushModal.querySelector(sel);
            q('#m3u8-push-titlebox').innerHTML =
                '<b>网页标题：</b>' + Utils.escapeHTML(title) +
                (author ? '<div class="m3u8-push-author-row"><span class="m3u8-push-author-pill" title="作者：' + Utils.escapeHTML(author) + '"><i class="m3u8-push-tag-ico">👤</i>作者 ' + Utils.escapeHTML(author) + '</span></div>' : '') +
                (resolution ? '<br><span style="color:#8fa0bb">分辨率：</span>' + Utils.escapeHTML(resolution) : '') +
                (authorKeywords.length ? '<br><span style="color:#8fa0bb">作者匹配关键词：</span>' + Utils.escapeHTML(authorKeywords.join(' / ')) : '') +
                (titlePrefixes.length ? '<br><span style="color:#8fa0bb">标题关键词候选：</span>' + Utils.escapeHTML(titlePrefixes.join(' / ')) : '') +
                (useAuthor
                    ? '<br><span style="color:#8fa0bb">匹配规则：</span>默认仅按作者名匹配作者文件夹（支持精确 / 模糊匹配）；点击后面的标题关键词候选可按标题前缀匹配'
                    : (prefixes.length ? '<br><span style="color:#8fa0bb">匹配规则：</span>无作者名时按作品标题前缀匹配文件夹' : ''));
            q('#m3u8-push-cands').innerHTML = '';
            q('#m3u8-push-manual-cands').innerHTML = '';
            q('#m3u8-push-manual').hidden = true;
            q('#m3u8-push-manual-hint').textContent = '弹窗选择存储账号与文件夹，支持新建文件夹';
            q('#m3u8-push-folder-kw').value = '';
            q('#m3u8-push-folder-path').value = '';
            q('#m3u8-push-match-hint').textContent = '';
            const manualAccSel = q('#m3u8-push-account');
            manualAccSel.innerHTML = '<option value="0">全部存储账号</option>';
            delete manualAccSel.dataset.filled;
            this.renderPushPrefixes();
            this.renderPushTargetBox();
            this.ensureOverlayHost();
            this.pushModal.style.display = 'flex';
            // 搜索范围统一使用后端「自动文件夹匹配」里保存的设置，推送弹窗不再单独提供范围开关。
            this.matchPushFolders({ auto: true });
        }

        renderPushPrefixes() {
            const p = this.pushState;
            if (!p) return;
            const box = this.pushModal.querySelector('#m3u8-push-prefixes');
            if (!p.prefixes.length) {
                box.innerHTML = '<span class="m3u8-push-hint">无法从标题提取前缀，可点下方「手动选择文件夹」或使用默认目录。</span>';
                return;
            }
            box.innerHTML = p.prefixes.map((pref, i) => {
                const isAuthor = !!(p.prefixKinds && p.prefixKinds[pref] === 'author');
                return '<button type="button" class="m3u8-push-prefix' + (isAuthor ? ' author' : '') + (pref === p.activePrefix ? ' on' : '') + '" data-prefix-idx="' + i + '">'
                    + (isAuthor ? '<i class="m3u8-push-prefix-ico">👤</i>' : '')
                    + Utils.escapeHTML(pref) + '</button>';
            }).join('');
            box.querySelectorAll('[data-prefix-idx]').forEach(btn => btn.addEventListener('click', () => {
                const pref = p.prefixes[Number(btn.dataset.prefixIdx)];
                if (!pref || pref === p.activePrefix) return;
                p.activePrefix = pref;
                // 点击后立即高亮选中的候选词，再发匹配请求（结果返回前也能看到已切换）。
                this.renderPushPrefixes();
                this.matchPushFolders({ auto: false });
            }));
        }

        normalizeMatchScope(raw) {
            const src = raw && typeof raw === 'object' ? raw : {};
            let volume = null;
            if (src.volume && typeof src.volume === 'object' && src.volume.account_id != null) {
                const aid = Number(src.volume.account_id);
                if (Number.isFinite(aid) && aid !== 0) {
                    const path = String(src.volume.path || '').replace(/^\/+|\/+$/g, '');
                    volume = {
                        account_id: aid,
                        account_name: String(src.volume.account_name || (aid === -2 ? '本地硬盘' : ('账号 #' + aid))),
                        path: path,
                        name: String(src.volume.name || path.split('/').pop() || '根目录')
                    };
                }
            }
            const mode = String(src.mode || 'global') === 'volume' && volume ? 'volume' : 'global';
            return { mode: mode, volume: volume };
        }

        renderPushScope() {
            const p = this.pushState;
            if (!p || !this.pushModal) return;
            const q = sel => this.pushModal.querySelector(sel);
            const volBtn = q('#m3u8-push-scope-vol');
            const globalBtn = q('#m3u8-push-scope-global');
            const pickBtn = q('#m3u8-push-scope-pick');
            const label = q('#m3u8-push-scope-label');
            if (!volBtn || !globalBtn || !pickBtn || !label) return;
            const scope = p.scope || { mode: 'global', volume: null };
            const vol = scope.volume || null;
            const isVol = scope.mode === 'volume' && !!vol;
            volBtn.className = 'm3u8-push-btn ' + (isVol ? 'primary' : 'ghost');
            globalBtn.className = 'm3u8-push-btn ' + (!isVol ? 'primary' : 'ghost');
            pickBtn.textContent = vol ? '更换卷…' : '选择卷…';
            if (!p.scopeLoaded) { label.textContent = '正在读取后端搜索范围…'; return; }
            const volLabel = vol ? ((vol.account_name || ('账号 #' + vol.account_id)) + ' / ' + (vol.path || '根目录')) : '';
            if (isVol) label.textContent = '固定卷搜索:' + volLabel;
            else if (vol) label.textContent = '全局搜索（上次选择的卷:' + volLabel + '）';
            else label.textContent = '全局搜索（尚未选择固定卷）';
        }

        async setPushScope(scope) {
            const p = this.pushState;
            if (!p) return;
            const saved = await Backend.saveMatchScope(scope);
            if (this.pushState !== p) return;
            p.scope = this.normalizeMatchScope(saved && saved.match_scope ? saved.match_scope : scope);
            this.renderPushScope();
        }

        async setPushScopeMode(mode) {
            const p = this.pushState;
            if (!p) return;
            const scope = p.scope || { mode: 'global', volume: null };
            if (mode === 'volume' && !scope.volume) {
                this.showToast('请先选择要固定搜索的卷（存储账号与目录）', 2800);
                await this.openPushScopePicker();
                return;
            }
            try {
                await this.setPushScope({ mode: mode, volume: scope.volume || null });
                if (this.pushState !== p) return;
                this.showToast(mode === 'volume' ? '已启用卷搜索，只在固定目录下匹配文件夹' : '已启用全局搜索，跨全部存储账号与本地硬盘匹配', 2600);
                this.matchPushFolders({ auto: true });
            } catch (err) {
                this.showToast('切换搜索范围失败：' + (err.message || err), 3200);
            }
        }

        async ensurePushAccounts(p) {
            if (p.accounts.length) return p.accounts;
            const accounts = await Backend.listStorageAccounts();
            if (this.pushState !== p) return [];
            p.accounts = accounts;
            return accounts;
        }

        async openPushScopePicker() {
            const p = this.pushState;
            if (!p) return;
            const q = sel => this.pushModal.querySelector(sel);
            const box = q('#m3u8-push-scope-picker');
            const dirsEl = q('#m3u8-push-scope-dirs');
            const hint = q('#m3u8-push-scope-pick-hint');
            box.hidden = false;
            dirsEl.innerHTML = '<div class="m3u8-push-scope-empty">正在读取存储账号…</div>';
            hint.textContent = '';
            try {
                const allAccounts = await this.ensurePushAccounts(p);
                if (this.pushState !== p) return;
                const accounts = allAccounts.filter(a => Number(a.id) > 0 || Number(a.id) === -2);
                if (!accounts.length) throw new Error('没有可用的存储账号');
                const sel = q('#m3u8-push-scope-account');
                sel.innerHTML = accounts.map(a => '<option value="' + a.id + '">' + Utils.escapeHTML(a.name) + '</option>').join('');
                const vol = p.scope && p.scope.volume;
                const wantId = vol ? Number(vol.account_id) : 0;
                const picked = accounts.find(a => Number(a.id) === wantId) || accounts[0];
                sel.value = String(picked.id);
                p.scopePicker = {
                    accounts: accounts,
                    accountId: Number(picked.id),
                    stack: [],
                    path: '',
                    seq: ((p.scopePicker && p.scopePicker.seq) || 0) + 1
                };
                hint.textContent = '逐级进入目录后点「使用当前目录」固定搜索范围（可选根目录）';
                if (vol && Number(vol.account_id) === Number(picked.id) && vol.path) {
                    const ok = await this.pushScopeResolvePath(p, vol.path);
                    if (this.pushState !== p) return;
                    if (ok) return;
                }
                await this.pushScopeNav('', []);
            } catch (err) {
                if (this.pushState !== p) return;
                dirsEl.innerHTML = '<div class="m3u8-push-scope-empty">读取存储账号失败：' + Utils.escapeHTML(String(err.message || err)) + '</div>';
                hint.textContent = '';
            }
        }

        async pushScopeResolvePath(p, path) {
            const sp = p.scopePicker;
            if (!sp) return false;
            let parentId = '';
            let stack = [];
            for (const seg of String(path || '').split('/').filter(Boolean)) {
                const d = await Backend.listDirs(sp.accountId, parentId, stack.map(s => s.name).join('/'));
                if (this.pushState !== p || !p.scopePicker) return false;
                const items = Array.isArray(d.items) ? d.items : [];
                const hit = items.find(it => it && it.is_dir && String(it.name || '') === seg);
                if (!hit) return false;
                parentId = hit.id != null ? String(hit.id) : '';
                stack.push({ id: parentId, name: seg });
            }
            await this.pushScopeNav(parentId, stack);
            return true;
        }

        async pushScopeNav(parentId, stack) {
            const p = this.pushState;
            if (!p || !p.scopePicker) return;
            const sp = p.scopePicker;
            const seq = ++sp.seq;
            sp.stack = stack || [];
            sp.path = sp.stack.map(s => s.name).join('/');
            const q = sel => this.pushModal.querySelector(sel);
            const dirsEl = q('#m3u8-push-scope-dirs');
            const pathEl = q('#m3u8-push-scope-path');
            const upBtn = q('#m3u8-push-scope-up');
            pathEl.textContent = '当前:' + (sp.path || '根目录');
            if (upBtn) upBtn.disabled = !sp.stack.length;
            dirsEl.innerHTML = '<div class="m3u8-push-scope-empty">加载中…</div>';
            try {
                const d = await Backend.listDirs(sp.accountId, parentId || '', sp.path);
                if (this.pushState !== p || !p.scopePicker || seq !== sp.seq) return;
                const items = Array.isArray(d.items) ? d.items : [];
                const dirs = items.filter(it => it && it.is_dir);
                if (!dirs.length) {
                    dirsEl.innerHTML = '<div class="m3u8-push-scope-empty">当前目录没有子文件夹，可直接点「使用当前目录」</div>';
                    return;
                }
                dirsEl.innerHTML = dirs.map((it, idx) =>
                    '<button type="button" class="m3u8-push-scope-dir" data-scope-dir-idx="' + idx + '">📁 ' + Utils.escapeHTML(String(it.name || '')) + '</button>'
                ).join('');
                dirsEl.querySelectorAll('[data-scope-dir-idx]').forEach(btn => btn.addEventListener('click', () => {
                    const it = dirs[Number(btn.dataset.scopeDirIdx)];
                    if (!it) return;
                    const name = String(it.name || '');
                    const nextId = it.id != null ? String(it.id) : '';
                    this.pushScopeNav(nextId, sp.stack.concat([{ id: nextId, name: name }]));
                }));
            } catch (err) {
                if (this.pushState !== p || !p.scopePicker || seq !== sp.seq) return;
                dirsEl.innerHTML = '<div class="m3u8-push-scope-empty">加载失败：' + Utils.escapeHTML(String(err.message || err)) + '</div>';
            }
        }

        pushScopeUp() {
            const p = this.pushState;
            if (!p || !p.scopePicker) return;
            const sp = p.scopePicker;
            if (!sp.stack.length) return;
            const st = sp.stack.slice(0, -1);
            this.pushScopeNav(st.length ? st[st.length - 1].id : '', st);
        }

        async selectPushScopeCurrent() {
            const p = this.pushState;
            if (!p || !p.scopePicker) return;
            const sp = p.scopePicker;
            const acc = (sp.accounts || []).find(a => Number(a.id) === Number(sp.accountId));
            const accountName = acc ? acc.name : ('账号 #' + sp.accountId);
            const path = sp.path || '';
            const volume = {
                account_id: Number(sp.accountId),
                account_name: accountName,
                path: path,
                name: path.split('/').filter(Boolean).pop() || '根目录'
            };
            const hint = this.pushModal.querySelector('#m3u8-push-scope-pick-hint');
            hint.textContent = '正在保存固定卷…';
            try {
                await this.setPushScope({ mode: 'volume', volume: volume });
                if (this.pushState !== p) return;
                this.pushModal.querySelector('#m3u8-push-scope-picker').hidden = true;
                hint.textContent = '';
                this.showToast('固定搜索卷已保存：' + accountName + ' / ' + (path || '根目录'), 2600);
                this.matchPushFolders({ auto: true });
            } catch (err) {
                hint.textContent = '保存失败：' + (err.message || err);
            }
        }

        folderNameOf(it) {
            if (!it) return '';
            const name = String(it.name || '').trim();
            if (name) return name;
            return String(it.path || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
        }

        folderMatchesAuthor(it, author) {
            const want = String(author || '').trim();
            if (!it || !want) return false;
            const name = this.folderNameOf(it);
            const last = String(it.path || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
            return Utils.actorNameHit(name, want) || Utils.actorNameHit(last, want);
        }

        authorFolderRank(it, author) {
            const name = this.folderNameOf(it);
            const a = Utils.normalizeActorName(name).toLowerCase();
            const b = Utils.normalizeActorName(author).toLowerCase();
            let rank = Number(it && it.score) || 0;
            if (a && b) {
                if (a === b) rank += 10000;
                else if (a.includes(b) || b.includes(a)) rank += 5000;
                else rank += Utils.lcsLength(a, b) * 200;
            }
            const depth = String((it && it.path) || '').split('/').filter(Boolean).length;
            return rank - Math.min(depth, 8) * 2;
        }

        // 作者名优先检索：只走 /api/downloader/match-folders，由后端按固定搜索范围过滤（v0.14 起不再做全局回退）；
        // 没命中再退回作者名片段模糊匹配（同样在固定范围内）；实时发现兜底也只查固定范围内的账号/目录。
        async searchAuthorFolders(author, opts) {
            const name = String(author || '').trim();
            const out = { items: [], queries: [], errors: [], live: 0 };
            if (!name) return out;
            const opt = opts || {};
            const keywords = Utils.authorMatchKeywords(name);
            const primary = keywords.slice();
            const fragments = opt.fuzzy === false ? [] : Utils.authorSearchFragments(keywords[0] || name)
                .filter(x => !primary.includes(x));
            const byKey = new Map();
            const collect = (res) => {
                if (!res || !Array.isArray(res.items) || !res.items.length) return false;
                ((Array.isArray(res.errors) ? res.errors : [])).forEach(x => {
                    const s = String(x || '').trim();
                    if (s && out.errors.indexOf(s) < 0) out.errors.push(s);
                });
                let hit = false;
                res.items.forEach(it => {
                    if (!this.folderMatchesAuthor(it, name)) return;
                    const t = this.normalizePushTarget(it);
                    if (!t) return;
                    hit = true;
                    const key = t.account_id + '|' + (t.path || '').toLowerCase();
                    if (byKey.has(key)) return;
                    const copy = Object.assign({}, it);
                    copy.matched_prefix = name;
                    copy.author_match = true;
                    copy._author_rank = this.authorFolderRank(it, name);
                    byKey.set(key, copy);
                });
                return hit;
            };
            const tryQuery = async (list, options) => {
                if (!list.length) return false;
                out.queries.push(...list);
                let res = null;
                try { res = await Backend.matchFolders(list, 0, options || {}); } catch (_) { res = null; }
                return collect(res);
            };
            if (!(await tryQuery(primary))) await tryQuery(fragments);
            // 实时发现兜底（仅固定搜索范围内的账号/固定本地目录）：
            // 后端索引和 match-folders 都没命中时，按同一固定范围补查演员目录接口、范围内网盘账号实时搜索
            // 以及固定本地目录逐级遍历；不会遍历范围外账号或本地根目录。
            if (!byKey.size && opt.live !== false) {
                let live = [];
                try { live = await this.discoverAuthorFoldersLive(name, opt); } catch (_) { live = []; }
                out.live = live.length;
                collect({ items: live });
            }
            out.items = Array.from(byKey.values()).sort((a, b) =>
                (Number(b._author_rank) || 0) - (Number(a._author_rank) || 0)
                || (Number(b.score) || 0) - (Number(a.score) || 0)
                || String(a.path || '').length - String(b.path || '').length
                || String(a.path || '').localeCompare(String(b.path || '')));
            return out;
        }

        // 只在后端固定搜索范围内逐级遍历找作者文件夹：
        // 目录搜索只从范围里的本地固定目录开始；存储池只在整个本地硬盘被选中时从本地根开始；
        // 全局搜索才从本地根开始。固定范围没有本地目录时直接返回空，绝不退回本地根目录全盘遍历。
        async discoverLocalAuthorFoldersLive(name, scope, budget) {
            const out = [];
            if (!name || !Utils.actorNameHit) return out;
            const b = budget || {};
            const maxDepth = b.depth != null ? b.depth : 4;
            let maxCalls = b.calls != null ? b.calls : 70;
            let calls = 0;
            const starts = [];
            const addStart = (v) => {
                const p = String(v || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!starts.includes(p)) starts.push(p);
            };
            const s = scope || { mode: 'global' };
            if (s.mode === 'volume') {
                (s.volumes || []).forEach(v => { if (Number(v.account_id) === -2) addStart(v.path); });
            } else if (s.mode === 'pool') {
                if ((s.pools || []).some(p => Number(p.account_id) === -2)) addStart('');
            } else {
                addStart('');
            }
            if (!starts.length) return out;
            // 固定目录数量有限，每个目录单独控制预算，避免某个深层目录把预算吃光。
            if (starts.length > 1) maxCalls = Math.max(maxCalls, Math.min(120, maxCalls + (starts.length - 1) * 10));
            const visited = new Set();
            let queue = starts.map(p => ({ path: p, depth: 0 }));
            while (queue.length && calls < maxCalls && !out.length) {
                const batch = queue.splice(0, 4);
                const results = await Promise.all(batch.map(async node => {
                    if (visited.has(node.path) || calls >= maxCalls) return null;
                    visited.add(node.path);
                    calls += 1;
                    try {
                        const r = await Backend.listDirs(-2, node.path, node.path);
                        return { node, items: r && Array.isArray(r.items) ? r.items : [], failed: false };
                    } catch (_) { return { node, items: [], failed: true }; }
                }));
                const next = [];
                results.forEach(res => {
                    if (!res || res.failed) return;
                    const items = res.items || [];
                    // 当前目录直接就是作者文件夹（固定范围就选在作者目录上）
                    if (res.node.path) {
                        const base = res.node.path.split('/').pop() || '';
                        if (Utils.actorNameHit(base, name)) {
                            out.push({ account_id: -2, account_label: '本地硬盘', id: res.node.path, parent_id: res.node.path, path: res.node.path, name: base, is_dir: true });
                            return;
                        }
                    }
                    // 目录里直接是视频文件 → 内容目录，不再深入
                    const hasMedia = items.some(it => it && !it.is_dir && /\.(mp4|mkv|ts|avi|mov|flv|wmv|m2ts|rmvb|m4v|strm)$/i.test(String(it.name || '')));
                    items.forEach(it => {
                        if (!it || !it.is_dir) return;
                        const nm = String(it.name || '');
                        const childPath = String(it.path || (res.node.path ? res.node.path + '/' + nm : nm)).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                        if (Utils.actorNameHit(nm, name)) {
                            out.push({ account_id: -2, account_label: '本地硬盘', id: childPath, parent_id: childPath, path: childPath, name: nm, is_dir: true });
                        } else if (!hasMedia && res.node.depth < maxDepth && !visited.has(childPath)) {
                            next.push({ path: childPath, depth: res.node.depth + 1 });
                        }
                    });
                });
                if (out.length) break;
                queue = next.concat(queue);
            }
            return out;
        }

        // 实时作者文件夹发现（推送 / 订阅共用兜底，v0.14 严格限定在后端固定搜索范围内）：
        // 1) /api/actor/dirs：后端演员目录接口，候选按下载器固定范围过滤；
        // 2) /api/litepan/search：只查固定范围内的网盘引擎账号（>0）；115 直连(-1) 仅全局搜索模式可用；
        // 3) 本地硬盘(-2)：只从固定范围里的本地目录逐级列目录（目录搜索不会退回本地根目录）。
        async discoverAuthorFoldersLive(author, opts) {
            const name = String(author || '').trim();
            const out = [];
            if (!name) return out;
            const opt = opts || {};
            let scope = { mode: 'global' };
            try { scope = (await MediaMatcher.getMatchScope(false)) || scope; } catch (_) { scope = { mode: 'global' }; }
            const scopeMode = scope && scope.mode ? scope.mode : 'global';
            const seen = new Set();
            const push = (raw, fallbackName) => {
                if (!raw) return;
                let aid = Number(raw.account_id);
                if (!Number.isFinite(aid)) aid = 0;
                if (aid === 0) {
                    // 后端部分接口用 0 表示 115 直连，推送目标需要用 -1
                    if (raw.native || raw.from_actor) aid = -1; else return;
                }
                if (aid === 0) return;
                const path = String(raw.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
                if (!path) return;
                // 固定搜索范围之外的作者目录/文件夹一律不接收。
                if (!MediaMatcher.scopeAllowsArkItem(scope, { account_id: aid, path })) return;
                const base = path.split('/').pop() || '';
                const nm = String(raw.name || base || '');
                if (!Utils.actorNameHit(nm, name) && !Utils.actorNameHit(base, name)) return;
                const key = aid + '|' + path.toLowerCase();
                if (seen.has(key)) return;
                seen.add(key);
                out.push({
                    account_id: aid,
                    account_name: String(raw.account_label || raw.account || raw.account_name || fallbackName || (aid === -2 ? '本地硬盘' : (aid === -1 ? '115 网盘' : ('账号 #' + aid)))),
                    parent_id: aid === -2 ? path : (raw.parent_id != null ? String(raw.parent_id) : ''),
                    id: raw.id != null ? String(raw.id) : (aid === -2 ? path : ''),
                    path,
                    name: base || nm,
                    is_dir: true,
                    matched_prefix: name,
                    author_match: true,
                    _author_rank: this.authorFolderRank({ name: base || nm, path, score: Number(raw.score) || 0 }, name)
                });
            };
            let accounts = [];
            try { accounts = (await Backend.listStorageAccounts(false)) || []; } catch (_) { accounts = []; }
            // 1) 后端演员目录接口
            try {
                const r = await Backend.call('POST', '/api/actor/dirs', { names: [name], refresh: !!opt.refresh }, true, 20000);
                const cands = r && Array.isArray(r.candidates) ? r.candidates : [];
                cands.forEach(c => push({
                    account_id: c.account_id, account_label: c.account_label, path: c.path, name: c.name, from_actor: true, native: Number(c.account_id) === -1
                }, '网盘'));
                if (!cands.length && r && r.map && Array.isArray(r.map[name])) {
                    r.map[name].forEach(p => push({ account_id: -1, account_label: '115 网盘', path: p, name: String(p).split('/').pop(), from_actor: true, native: true }));
                }
            } catch (_) {}
            // 2) 固定范围内的网盘引擎账号实时搜索（关键词=作者名，后端会做演员目录实时发现）；
            //    115 直连(-1) 不属于后端下载器固定范围（范围只接受本地 -2 与网盘引擎 >0），仅全局模式搜索。
            for (const acc of accounts) {
                if (out.length >= 12) break;
                const aid = Number(acc && acc.id);
                if (aid === -1) {
                    if (scopeMode !== 'global') continue;
                } else if (aid > 0) {
                    if (!MediaMatcher.scopeAllowsEngineAccount(scope, aid)) continue;
                } else {
                    continue;
                }
                try {
                    const r = await Backend.call('POST', '/api/litepan/search', { keyword: name, account_id: aid, global: false }, true, aid === -1 ? 25000 : 18000);
                    const items = r && Array.isArray(r.items) ? r.items : [];
                    items.forEach(it => {
                        if (!it || !it.is_dir) return;
                        push({
                            account_id: it.account_id != null ? Number(it.account_id) : aid,
                            account_label: it.account_label || acc.name,
                            path: it.path, name: it.name, id: it.id, native: aid === -1
                        }, acc.name);
                    });
                } catch (_) {}
            }
            // 3) 本地硬盘：只在固定搜索范围包含本地硬盘/本地固定目录时，从范围内目录逐级列目录。
            if (out.length < 12 && accounts.some(a => Number(a && a.id) === -2) && MediaMatcher.scopeNeedsLocalArk(scope)) {
                try {
                    const local = await this.discoverLocalAuthorFoldersLive(name, scope, { calls: 70, depth: 4 });
                    local.forEach(x => push(x, '本地硬盘'));
                } catch (_) {}
            }
            return out;
        }

        normalizePushTarget(it) {
            if (!it) return null;
            const aid = Number(it.account_id);
            if (!Number.isFinite(aid) || aid === 0) return null;
            return {
                account_id: aid,
                account_name: String(it.account_name || (aid === -2 ? '本地硬盘' : ('账号 #' + aid))),
                parent_id: it.parent_id != null ? String(it.parent_id) : (it.id != null ? String(it.id) : ''),
                path: String(it.path || '').replace(/^\/+|\/+$/g, ''),
                name: String(it.name || '')
            };
        }

        samePushTarget(a, b) {
            if (!a || !b) return false;
            return Number(a.account_id) === Number(b.account_id) && String(a.path || '') === String(b.path || '');
        }

        renderPushCandidatesInto(container, items, manual) {
            if (!container) return;
            const p = this.pushState;
            if (!p) return;
            if (!items.length) { container.innerHTML = ''; return; }
            container.innerHTML = items.map((it, i) => {
                const t = this.normalizePushTarget(it);
                if (!t) return '';
                const on = this.samePushTarget(p.selected, t);
                const matchedPrefix = it.matched_prefix ? String(it.matched_prefix).trim() : '';
                const isAuthorPrefix = !!(it.author_match || (matchedPrefix && p.prefixKinds && p.prefixKinds[matchedPrefix] === 'author'));
                const prefixHtml = matchedPrefix
                    ? '<span class="m3u8-push-tag' + (isAuthorPrefix ? ' author' : '') + '">'
                        + (isAuthorPrefix ? '<i class="m3u8-push-tag-ico">👤</i>作者 ' : '')
                        + Utils.escapeHTML(matchedPrefix) + '</span>'
                    : '';
                const label = it.name || t.path.split('/').pop() || t.path || '文件夹';
                return '<button type="button" class="m3u8-push-cand' + (on ? ' on' : '') + '" data-cand-idx="' + i + '">'
                    + '<span class="m3u8-push-radio"></span>'
                    + '<span class="m3u8-push-cand-body">'
                    + '<span class="m3u8-push-cand-name">' + Utils.escapeHTML(label) + prefixHtml + '</span>'
                    + '<span class="m3u8-push-cand-path">' + Utils.escapeHTML(t.account_name + ' · ' + (t.path || '根目录')) + '</span>'
                    + '</span></button>';
            }).join('');
            container.querySelectorAll('[data-cand-idx]').forEach(btn => btn.addEventListener('click', () => {
                const it = items[Number(btn.dataset.candIdx)];
                const t = this.normalizePushTarget(it);
                if (!t) return;
                p.selected = t;
                if (manual) this.pushModal.querySelector('#m3u8-push-folder-path').value = t.path;
                this.renderPushCandidatesInto(this.pushModal.querySelector('#m3u8-push-cands'), p.candidates, false);
                this.renderPushCandidatesInto(this.pushModal.querySelector('#m3u8-push-manual-cands'), p.manualCandidates, true);
                this.renderPushTargetBox();
            }));
        }

        renderPushTargetBox() {
            const p = this.pushState;
            if (!p) return;
            const box = this.pushModal.querySelector('#m3u8-push-targetbox');
            const btn = this.pushModal.querySelector('#m3u8-push-submit');
            if (p.selected) {
                const t = p.selected;
                box.className = 'm3u8-push-targetbox on';
                box.innerHTML = '已选择目标目录<b>' + Utils.escapeHTML(t.account_name + ' / ' + (t.path || '根目录')) + '</b>';
                btn.textContent = '推送到此目录';
            } else {
                box.className = 'm3u8-push-targetbox';
                box.textContent = '未选择文件夹，将推送到后端默认保存位置';
                btn.textContent = '使用默认目录推送';
            }
            btn.disabled = false;
            btn.dataset.busy = '';
        }

        async matchPushFolders(opts) {
            const p = this.pushState;
            if (!p) return;
            opts = opts || {};
            const seq = ++p.searchSeq;
            const q = sel => this.pushModal.querySelector(sel);
            const matchEl = q('#m3u8-push-match');
            const hintEl = q('#m3u8-push-match-hint');
            const candsEl = q('#m3u8-push-cands');
            p.candidates = [];
            p.manualCandidates = [];
            p.selected = null;
            q('#m3u8-push-manual-cands').innerHTML = '';
            candsEl.innerHTML = '';
            this.renderPushTargetBox();
            const useAuthor = !!(p.author && Array.isArray(p.authorKeywords) && p.authorKeywords.length);
            // 默认（automatic）按作者名检索；点击后面的标题关键词候选后，按该标题前缀检索。
            const activeKind = p.prefixKinds && p.activePrefix ? p.prefixKinds[p.activePrefix] : '';
            const byAuthor = !!(useAuthor && (opts.auto ? true : (activeKind ? activeKind === 'author' : true)));
            const titleList = (Array.isArray(p.titlePrefixes) && p.titlePrefixes.length)
                ? p.titlePrefixes.slice()
                : (p.prefixes || []).filter(x => !(p.prefixKinds && p.prefixKinds[x] === 'author'));
            const list = opts.auto
                ? (byAuthor ? (p.authorKeywords || []).slice() : titleList.slice())
                : [p.activePrefix].filter(Boolean);
            if (!list.length) {
                matchEl.className = 'm3u8-push-match warn';
                matchEl.textContent = '没有可用的匹配关键词，可手动选择文件夹或使用默认目录';
                this.renderPushPrefixes();
                return;
            }
            matchEl.className = 'm3u8-push-match';
            hintEl.textContent = '正在请求后端…';
            try {
                let items = [];
                let foundPrefix = '';
                let matchErrors = [];
                if (byAuthor) {
                    const pref = opts.auto ? list[0] : (list[0] || p.author);
                    matchEl.textContent = '正在按作者名「' + pref + '」匹配后端作者文件夹…';
                    // 作者名优先（含与后端一致的模糊匹配），不按标题前缀兜底自动选择；点击标题关键词候选时才按标题前缀检索。
                    const found = await this.searchAuthorFolders(pref);
                    if (seq !== p.searchSeq) return;
                    items = (found.items || []).map(it => Object.assign({}, it, { matched_prefix: pref, author_match: true }));
                    foundPrefix = (p.prefixKinds && p.prefixKinds[pref] === 'author') ? pref : '';
                    if (foundPrefix) p.activePrefix = foundPrefix;
                    matchErrors = Array.isArray(found.errors) ? found.errors.slice() : [];
                } else {
                    matchEl.textContent = opts.auto ? '正在按作品标题前缀自动匹配后端文件夹…' : ('正在按标题关键词「' + p.activePrefix + '」匹配后端文件夹…');
                    // 一次请求把所有标题前缀发给后端（不再逐个前缀串行请求），有结果就取匹配到的前缀。
                    // v0.14：严格使用后端固定搜索范围（不再带 ignore_scope 全局回退）。
                    const res = await Backend.matchFolders(list);
                    if (seq !== p.searchSeq) return;
                    if (Array.isArray(res.errors) && res.errors.length) matchErrors = res.errors;
                    const got = Array.isArray(res.items) ? res.items : [];
                    if (got.length) {
                        items = got;
                        const mp = String((got[0] && got[0].matched_prefix) || '').trim();
                        foundPrefix = (mp && list.includes(mp)) ? mp : list[0];
                    }
                    if (seq !== p.searchSeq) return;
                    if (foundPrefix) p.activePrefix = foundPrefix;
                    else if (!p.activePrefix && p.prefixes.length) p.activePrefix = p.prefixes[0];
                }
                p.candidates = items;
                if (items.length) p.selected = this.normalizePushTarget(items[0]);
                this.renderPushPrefixes();
                this.renderPushCandidatesInto(candsEl, items, false);
                if (items.length) {
                    matchEl.className = 'm3u8-push-match ok';
                    matchEl.textContent = (byAuthor
                        ? '已按作者名「' + p.author + '」匹配 ' + items.length + ' 个候选文件夹，已自动选择作者文件夹：'
                        : '已按标题关键词「' + (foundPrefix || p.activePrefix || p.title) + '」匹配 ' + items.length + ' 个候选文件夹，请选择保存位置：');
                    hintEl.textContent = useAuthor
                        ? '默认仅按作者名匹配（支持精确 / 模糊匹配）；点击上方标题关键词候选可按标题前缀匹配，点击候选可切换，也可用下方「手动选择文件夹」'
                        : '点击候选可切换，也可用下方「手动选择文件夹」';
                } else {
                    matchEl.className = 'm3u8-push-match warn';
                    if (byAuthor) {
                        matchEl.textContent = '未找到作者「' + p.author + '」对应的作者文件夹；可点击上方标题关键词候选按标题前缀匹配，或手动选择文件夹 / 使用默认目录';
                        hintEl.textContent = '可点击上方标题关键词候选重试，或用下方「手动选择文件夹」选择保存位置' + (matchErrors.length ? '（' + matchErrors[0] + '）' : '');
                    } else {
                        matchEl.textContent = '没找到匹配「' + (p.activePrefix || p.title) + '」的文件夹，可换一个前缀候选、手动选择或使用默认目录'
                            + (matchErrors.length ? '（' + matchErrors[0] + '）' : '');
                        hintEl.textContent = matchErrors.length ? matchErrors[0] : '';
                    }
                }
                this.renderPushTargetBox();
            } catch (err) {
                if (seq !== p.searchSeq) return;
                matchEl.className = 'm3u8-push-match warn';
                matchEl.textContent = '匹配文件夹失败：' + (err.message || err);
                hintEl.textContent = '可点「刷新匹配」重试，或手动选择文件夹';
                this.renderPushTargetBox();
            }
        }

        openPushManualFolderPicker() {
            const p = this.pushState;
            if (!p) return;
            const cur = p.selected || {};
            this.openFolderPicker({
                mode: 'push',
                title: '选择推送保存文件夹',
                desc: '选择存储账号并进入保存位置；可新建文件夹，选中后推送任务保存到此目录',
                okText: '保存到此目录',
                accountId: cur.account_id || 0,
                path: cur.path || '',
                onPick: (target) => {
                    if (this.pushState !== p) return;
                    const t = this.normalizePushTarget(target);
                    if (!t) return;
                    p.selected = t;
                    this.renderPushTargetBox();
                    this.renderPushCandidatesInto(this.pushModal.querySelector('#m3u8-push-cands'), p.candidates, false);
                    this.renderPushCandidatesInto(this.pushModal.querySelector('#m3u8-push-manual-cands'), p.manualCandidates, true);
                    const hint = this.pushModal.querySelector('#m3u8-push-manual-hint');
                    if (hint) hint.textContent = '已选择文件夹：' + this.formatPushTargetLabel(t);
                }
            });
        }

        async loadPushManualAccounts() {
            const p = this.pushState;
            if (!p) return;
            const sel = this.pushModal.querySelector('#m3u8-push-account');
            const hint = this.pushModal.querySelector('#m3u8-push-manual-hint');
            const fill = (accounts) => {
                if (sel.dataset.filled === '1') return;
                sel.dataset.filled = '1';
                sel.innerHTML = '<option value="0">全部存储账号</option>'
                    + accounts.map(a => '<option value="' + a.id + '">' + Utils.escapeHTML(a.name) + '</option>').join('');
                hint.textContent =
                    accounts.length ? ('共 ' + accounts.length + ' 个存储账号，可按关键词搜索（手动搜索不受固定卷限制）或直接输入目录路径') : '未读取到存储账号，仍可在全部账号中搜索';
            };
            if (p.accounts.length) { fill(p.accounts); return; }
            sel.innerHTML = '<option value="0">加载存储账号…</option>';
            try {
                const accounts = await this.ensurePushAccounts(p);
                if (this.pushState !== p) return;
                fill(accounts);
            } catch (err) {
                sel.innerHTML = '<option value="0">全部存储账号</option>';
                hint.textContent = '读取存储账号失败：' + (err.message || err);
            }
        }

        async searchManualPushFolders() {
            const p = this.pushState;
            if (!p) return;
            const kw = this.pushModal.querySelector('#m3u8-push-folder-kw').value.trim();
            const sel = this.pushModal.querySelector('#m3u8-push-account');
            const aid = Number(sel.value) || 0;
            const hint = this.pushModal.querySelector('#m3u8-push-manual-hint');
            const box = this.pushModal.querySelector('#m3u8-push-manual-cands');
            if (!kw) { hint.textContent = '请输入要搜索的文件夹关键词'; return; }
            hint.textContent = '正在搜索文件夹…';
            try {
                const res = await Backend.matchFolders([kw], aid, { ignoreScope: true });
                if (this.pushState !== p) return;
                const items = Array.isArray(res.items) ? res.items : [];
                p.manualCandidates = items;
                this.renderPushCandidatesInto(box, items, true);
                hint.textContent = items.length ? ('找到 ' + items.length + ' 个候选文件夹，点击选择') : '没有找到匹配的文件夹，可直接输入目录路径';
            } catch (err) {
                if (this.pushState !== p) return;
                hint.textContent = '搜索失败：' + (err.message || err);
            }
        }

        useManualPushPath() {
            const p = this.pushState;
            if (!p) return;
            const sel = this.pushModal.querySelector('#m3u8-push-account');
            const aid = Number(sel.value) || 0;
            const path = this.pushModal.querySelector('#m3u8-push-folder-path').value.trim().replace(/^\/+|\/+$/g, '');
            const hint = this.pushModal.querySelector('#m3u8-push-manual-hint');
            if (!aid) { hint.textContent = '请先选择具体存储账号，再使用手填路径'; return; }
            if (!path) { hint.textContent = '请输入目标目录路径'; return; }
            const acc = sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].textContent : '';
            p.selected = {
                account_id: aid,
                account_name: acc,
                parent_id: '',
                path,
                name: path.split('/').pop() || path
            };
            this.renderPushCandidatesInto(this.pushModal.querySelector('#m3u8-push-cands'), p.candidates, false);
            this.renderPushCandidatesInto(this.pushModal.querySelector('#m3u8-push-manual-cands'), p.manualCandidates, true);
            this.renderPushTargetBox();
            hint.textContent = '已使用手填目录';
        }

        async submitPushModal() {
            const p = this.pushState;
            if (!p) return;
            const btn = this.pushModal.querySelector('#m3u8-push-submit');
            if (btn.dataset.busy === '1') return;
            btn.dataset.busy = '1';
            btn.disabled = true;
            const oldText = btn.textContent;
            btn.textContent = '推送中…';
            try {
                const resolution = Utils.normalizeResolutionLabel(p.resolution || this.getKnownResolution(p.url) || Utils.guessResolutionFromText((p.title || '') + ' ' + (p.url || '')) || '');
                const res = await Backend.pushVideo(p.url, p.title, p.selected, resolution);
                if (resolution) this.rememberResolutionForUrl(p.url, resolution);
                const task = (res && res.task) || {};
                const where = p.selected ? (' → ' + (p.selected.account_name || '') + ' / ' + (p.selected.path || '根目录')) : '';
                if (p.selected) Backend.saveLastPushTarget(p.selected);
                this.showToast('已推送到后端：' + (task.file_name || p.title) + where, 3200);
                this.refreshBackendTasks();
                this.closePushModal();
                if (p.selected) this.updateVideosList();
            } catch (err) {
                this.showToast('推送失败：' + (err.message || err), 3500);
                btn.disabled = false;
                btn.dataset.busy = '';
                btn.textContent = oldText;
            }
        }

        updateBadge() {
            const count = this.detectedVideos.size;
            if (this.badge) {
                if (count > 0) {
                    this.badge.style.display = 'flex';
                    this.badge.textContent = count > 99 ? '99+' : count;
                } else {
                    this.badge.style.display = 'none';
                }
            }
            this.updateFloatingMeta();

            const panelCount = this.panel.querySelector('#m3u8-video-count');
            if (panelCount) panelCount.textContent = count;

            this.updateSummary();
            const hasTasks = !!(this.downloadManager && this.downloadManager.getDownloads().length);
            const hasAuthorPage = !!this.currentAuthorPage();
            if (count === 0 && !hasTasks && !hasAuthorPage) {
                this.hideAll();
            } else {
                this.syncFloatingButtonVisibility();
            }
        }

        updateSummary() {
            const downloads = this.downloadManager ? this.downloadManager.getDownloads() : [];
            const active = downloads.filter(d => ['preparing', 'downloading', 'paused', 'merging'].includes(d.status)).length;
            const completed = downloads.filter(d => d.status === 'completed').length;
            const detected = this.panel?.querySelector('#m3u8-stat-detected');
            const activeNode = this.panel?.querySelector('#m3u8-stat-active');
            const completedNode = this.panel?.querySelector('#m3u8-stat-completed');
            if (detected) detected.textContent = String(this.detectedVideos.size);
            if (activeNode) activeNode.textContent = String(active);
            if (completedNode) completedNode.textContent = String(completed);
        }

        addDetectedVideo(url, type = 'm3u8', meta) {
            if (this.detectedVideos.has(url)) return;
            // 同一视频 + 同一分辨率档位已经检测到（播放器换了签名参数重新请求同一清晰度，或页面画质清单已经补全过）时不再重复添加。
            try {
                const gk = Utils.videoGroupKey(url);
                const newBucket = Utils.qualityBucket({ label: Utils.guessResolutionFromText(url) || '' });
                if (gk && newBucket) {
                    for (const [u, v] of this.detectedVideos.entries()) {
                        if (Utils.videoGroupKey(u) !== gk) continue;
                        const eb = Utils.qualityBucket({ label: this.resolveMediaResolution(u, (v && v.title) || '') });
                        if (eb && eb === newBucket) return;
                    }
                }
            } catch (_) {}
            const title = Utils.extractTitle();
            this.detectedVideos.set(url, { id: Utils.generateId(), url, type, title, manifest: !!(meta && meta.manifest) });
            // 只记录并显示悬浮窗角标，绝不自动下载/推送；必须用户打开面板、进入推送弹窗选择目录并确认后才开始下载。
            this.updateVideosList();
            this.updateBadge();
            this.probeDetectedMediaResolutions();
            // 新检测到地址时顺便看看页面播放器配置里有没有同一视频的其它清晰度（如 1080P）。
            try { if (!this._ingestingQuality) this.ingestPageQualityStreams(); } catch (_) {}
        }

        formatPushTargetLabel(target) {
            if (!target) return '';
            const name = target.account_name || ('账号 #' + target.account_id);
            return name + ' · ' + (target.path || '根目录');
        }

        resolveLastPushTarget() {
            const saved = Backend.getLastPushTarget();
            if (saved) return saved;
            const tasks = Array.isArray(this.backendTasks) ? this.backendTasks : [];
            for (const t of tasks) {
                if (!t) continue;
                const aid = Number(t.target_account_id);
                if (!Number.isFinite(aid) || aid === 0 || aid === -1) continue;
                const kind = String(t.target_kind || '').toLowerCase();
                if (kind === 'local_dir') continue;
                const path = String(t.target_path || '').replace(/^\/+|\/+$/g, '');
                if (aid !== -2 && aid <= 0) continue;
                if (aid === -2 && !path && kind !== 'local') continue;
                const accountName = String(t.target_account_name || (aid === -2 ? '本地硬盘' : ('账号 #' + aid)));
                const tgt = Backend.buildPushTarget({
                    account_id: aid,
                    account_name: accountName,
                    parent_id: '',
                    path: path
                });
                if (tgt) {
                    Backend.saveLastPushTarget(tgt);
                    return tgt;
                }
            }
            return null;
        }

        updateVideosList() {
            this.syncPinLastFolderAuthor(false);
            const list = this.panel.querySelector('#m3u8-videos-list');
            list.innerHTML = '';
            if (!this.detectedVideos.size) { list.innerHTML = '<div class="m3u8-empty"><span>⌕</span><strong>等待发现媒体链接</strong><small>开始播放视频后会自动检测</small></div>'; return; }
            const backendUrl = Backend.baseUrl(Backend.getConfig());
            const hasBackend = !!backendUrl;
            const lastTarget = hasBackend ? this.resolveLastPushTarget() : null;
            const pinOn = hasBackend && !!this.pinLastFolder;
            const lastLabel = lastTarget ? this.formatPushTargetLabel(lastTarget) : '';
            const safeLastLabel = Utils.escapeHTML(lastLabel);
            this.getDetectedDisplayEntries().forEach((entry) => {
                const url = entry.url;
                const video = { title: entry.title, type: entry.type };
                const item = document.createElement('div');
                item.className = 'm3u8-media-card';
                const title = video.title || Utils.extractTitle();
                const safeUrl = Utils.escapeHTML(url);
                const safeTitle = Utils.escapeHTML(title);
                const pushTitle = Utils.escapeHTML(pinOn && lastTarget
                    ? '已固定 · 直接推送到：' + lastLabel
                    : '打开推送窗口选择保存目录');
                const mediaRes = this.resolveMediaResolution(url, title);
                const mediaResBadge = mediaRes ? `<span class="m3u8-media-res">${Utils.escapeHTML(mediaRes)}</span>` : '';
                const pinButton = hasBackend ? `
                    <button type="button" class="m3u8-pin-last-btn${pinOn ? ' on' : ''}" data-pin-url="${safeUrl}" aria-pressed="${pinOn ? 'true' : 'false'}" title="开启后点击「推送后端」不再弹出选择窗口，直接沿用上一次保存的文件夹">
                        <span class="m3u8-pin-ico">📌</span>
                        <span class="m3u8-pin-copy"><b>固定到上次推送的文件夹</b><small class="m3u8-pin-address">${lastTarget ? '<span class="m3u8-pin-addr" title="' + safeLastLabel + '">📁 ' + safeLastLabel + '</span>' : '<span class="m3u8-pin-empty">首次推送后自动记住保存目录</span>'}</small></span>
                        <span class="m3u8-pin-switch"><i></i></span>
                    </button>` : '';
                const pushButton = hasBackend ? `
                        <button type="button" class="m3u8-push-btn${pinOn && lastTarget ? ' is-pinned' : ''}" data-url="${safeUrl}" data-title="${safeTitle}" title="${pushTitle}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V5m-4 4 4-4 4 4"></path><path d="M5 19h14"></path></svg><span>推送后端</span>
                        </button>` : '';
                item.innerHTML = `
                    <div class="m3u8-media-top">
                        <div class="m3u8-media-icon">
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M9 7.2 16.5 12 9 16.8z" fill="currentColor"/></svg>
                        </div>
                        <div class="m3u8-media-meta">
                            <div class="m3u8-media-title" title="${safeTitle}">${safeTitle}</div>
                            <div class="m3u8-media-url" title="${safeUrl}">${safeUrl}</div>
                        </div>
                        <span class="m3u8-media-tags"><span class="m3u8-media-badge">${Utils.escapeHTML(String(video.type || 'm3u8').toUpperCase())}</span>${mediaResBadge}</span>
                    </div>${pinButton}
                    <div class="m3u8-media-actions${hasBackend ? '' : ' solo'}">
                        <button type="button" class="m3u8-play-btn" data-play-url="${safeUrl}" data-title="${safeTitle}" title="在悬浮播放窗中播放（默认静音）">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M8 5.2v13.6L19.4 12z" fill="currentColor"/></svg><span>播放</span>
                        </button>
                        <button type="button" class="m3u8-download-btn" data-url="${safeUrl}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10m-4-4 4 4 4-4"></path><path d="M5 19h14"></path></svg><span>下载到本地</span>
                        </button>${pushButton}
                    </div>
                `;
                list.appendChild(item);
            });

            list.querySelectorAll('.m3u8-pin-last-btn[data-pin-url]').forEach(btn => btn.addEventListener('click', () => this.togglePinLastFolder()));
            list.querySelectorAll('.m3u8-play-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const target = e.currentTarget;
                    this.playDetectedMedia(target.dataset.playUrl, target.dataset.title || Utils.extractTitle());
                });
            });
            list.querySelectorAll('.m3u8-download-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const target = e.currentTarget;
                    const knownRes = this.getKnownResolution(target.dataset.url) || Utils.guessResolutionFromText((target.dataset.title || '') + ' ' + (target.dataset.url || ''));
                    this.downloadManager.addDownload(target.dataset.url, undefined, { resolution: knownRes });
                    this.showToast('已添加下载到本地任务');
                });
            });
            list.querySelectorAll('.m3u8-push-btn').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    const target = e.currentTarget;
                    const url = target.dataset.url;
                    const title = target.dataset.title || Utils.extractTitle();
                    if (!Backend.isConfigured()) {
                        this.showToast('请先在设置中填写后端地址，并配置 API Key 或登录账号', 3000);
                        this.openSettings();
                        return;
                    }
                    if (this.pinLastFolder) {
                        const last = this.resolveLastPushTarget();
                        if (last) { this.pushToLastFolder(url, title, target); return; }
                        this.showToast('还没有上次推送的文件夹，请先选择一次保存目录', 3000);
                    }
                    this.openPushDialog(url, title);
                });
            });
        }

        currentAuthorIdentity() {
            const authorPage = this.currentAuthorPage();
            const name = String(Utils.extractAuthorName() || '').trim();
            let id = authorPage ? String(authorPage.id) : '';
            if (!id) {
                try {
                    const links = document.querySelectorAll('a[href*="/author/"]');
                    for (const a of links) {
                        const href = a.getAttribute('href') || '';
                        const m = href.match(/\/author\/(\d+)/);
                        if (!m) continue;
                        const text = String(a.textContent || a.getAttribute('title') || '').replace(/\s+/g, ' ').trim();
                        if (name && text && (text === name || text.includes(name) || name.includes(text))) { id = m[1]; break; }
                    }
                    if (!id && links.length === 1) {
                        const m = (links[0].getAttribute('href') || '').match(/\/author\/(\d+)/);
                        if (m) id = m[1];
                    }
                } catch (_) {}
            }
            if (id) return { key: 'author:' + id, name: name || ('作者 #' + id), id };
            if (name) return { key: 'name:' + name, name };
            return null;
        }

        syncPinLastFolderAuthor(renderIfChanged = true) {
            const cfg = Utils.getConfig();
            const identity = this.currentAuthorIdentity();
            let pinned = !!cfg.pinnedPushFolder;
            let pinnedAuthor = String(cfg.pinnedPushAuthor || '');
            let changed = false;
            let switched = false;
            if (identity && identity.key) {
                if (pinned && !pinnedAuthor) {
                    pinnedAuthor = identity.key;
                    changed = true;
                } else if (pinned && pinnedAuthor !== identity.key) {
                    pinned = false;
                    pinnedAuthor = identity.key;
                    changed = true;
                    switched = true;
                }
            }
            if (changed) {
                Utils.saveConfig({
                    pinnedPushFolder: pinned,
                    pinnedPushAuthor: pinnedAuthor,
                    pinnedPushAuthorName: identity ? (identity.name || '') : String(cfg.pinnedPushAuthorName || '')
                });
            }
            this.pinLastFolder = pinned;
            if (switched) this.showToast('已切换作者，固定上次推送文件夹已自动取消', 3200);
            if (changed && renderIfChanged && this.detectedVideos && this.detectedVideos.size) this.updateVideosList();
            return changed;
        }

        togglePinLastFolder() {
            const next = !this.pinLastFolder;
            if (next) {
                const identity = this.currentAuthorIdentity();
                Utils.saveConfig({
                    pinnedPushFolder: true,
                    pinnedPushAuthor: identity ? identity.key : '',
                    pinnedPushAuthorName: identity ? (identity.name || '') : ''
                });
            } else {
                Utils.saveConfig({ pinnedPushFolder: false });
            }
            this.pinLastFolder = next;
            const last = this.resolveLastPushTarget();
            if (this.pinLastFolder) {
                this.showToast(last
                    ? ('已固定到 ' + this.formatPushTargetLabel(last) + '；点「推送后端」直接保存，不再搜索', 3400)
                    : '已开启固定；还没有上次推送文件夹，请先正常推送一次选择目录', 3400);
            } else {
                this.showToast('已取消固定，推送时会重新选择文件夹');
            }
            this.updateVideosList();
        }

        async pushToLastFolder(url, title, btn, meta) {
            const extra = meta && typeof meta === 'object' ? meta : { resolution: meta || '' };
            const resolution = Utils.normalizeResolutionLabel(extra.resolution || this.getKnownResolution(url) || Utils.guessResolutionFromText((title || '') + ' ' + (url || '')) || '');
            const last = this.resolveLastPushTarget();
            if (!last) {
                this.showToast('还没有上次推送的文件夹，请先选择一次保存目录', 3000);
                this.openPushDialog(url, title, { resolution });
                return;
            }
            if (btn && btn.dataset.busy === '1') return;
            const oldHtml = btn ? btn.innerHTML : '';
            if (btn) {
                btn.dataset.busy = '1';
                btn.disabled = true;
                btn.innerHTML = '<span>推送中…</span>';
            }
            try {
                await Backend.pushVideo(url, title, last, resolution);
                if (resolution) this.rememberResolutionForUrl(url, resolution);
                this.showToast('已直接推送到固定文件夹：' + this.formatPushTargetLabel(last), 3200);
                this.refreshBackendTasks();
            } catch (err) {
                this.showToast('推送失败：' + (err.message || err), 3500);
            } finally {
                if (btn) {
                    btn.disabled = false;
                    btn.dataset.busy = '';
                    btn.innerHTML = oldHtml;
                }
            }
        }

        pushMagnetStream(url, title, resolution, btn) {
            if (!url) return;
            if (!Backend.isConfigured()) {
                this.showToast('请先在设置中填写后端地址，并配置 API Key 或登录账号', 3000);
                this.openSettings();
                return;
            }
            const resLabel = Utils.normalizeResolutionLabel(resolution || this.getKnownResolution(url) || Utils.guessResolutionFromText((title || '') + ' ' + (url || '')) || '');
            if (resLabel) this.rememberResolutionForUrl(url, resLabel);
            if (this.pinLastFolder) {
                const last = this.resolveLastPushTarget();
                if (last) {
                    this.pushToLastFolder(url, title, btn, { resolution: resLabel });
                    return;
                }
                this.showToast('还没有上次推送的文件夹，请先选择一次保存目录', 3000);
            }
            this.openPushDialog(url, title, { resolution: resLabel });
        }

        startBackendPolling() {
            if (this._backendTimer) return;
            this._subTick = 0;
            this._backendTimer = setInterval(() => {
                this.refreshBackendTasks();
                this._subTick = (this._subTick || 0) + 1;
                if (this._subTick % 2 === 0) this.refreshSubscriptions();
                this.maybeAutoShowAuthorPanel();
                this.syncPinLastFolderAuthor();
            }, 3000);
            this.refreshBackendTasks();
            this.refreshSubscriptions();
            this.maybeAutoShowAuthorPanel();
            this.syncPinLastFolderAuthor();
        }

        async refreshBackendTasks() {
            const section = this.panel?.querySelector('#m3u8-backend-section');
            if (!section) return;
            if (!Backend.isConfigured()) {
                this.backendConnected = false;
                this.backendTasks = [];
                this.selectedBackendTaskIds.clear();
                const count = this.panel.querySelector('#m3u8-backend-count');
                if (count) count.textContent = '0';
                const list = section.querySelector('#m3u8-backend-list');
                if (list) list.innerHTML = '';
                this.updateBackendSelectionState();
                this.syncBackendUi();
                return;
            }
            if (this._backendBusy) return;
            this._backendBusy = true;
            try {
                const data = await Backend.listTasks();
                if (!this.panel) return;
                this.backendConnected = true;
                this.backendTasks = Array.isArray(data.tasks) ? data.tasks : [];
                if (data && data.record_retention) {
                    this.backendRecordRetention = Utils.normalizeRetention(data.record_retention);
                    if (!this.backendRetentionEditing) this.syncBackendRetentionInputs(this.backendRecordRetention);
                }
                const beforeLast = Backend.getLastPushTarget();
                const resolvedLast = this.resolveLastPushTarget();
                this.renderBackendTasks();
                this.syncBackendUi();
                this.probeBackendTaskResolutions();
                this.refreshMatchScopeAndList(false);
                if (this.detectedVideos.size && !beforeLast && resolvedLast) this.updateVideosList();
            } catch (err) {
                this.backendConnected = false;
                const count = this.panel?.querySelector('#m3u8-backend-count');
                if (count) count.textContent = '!';
                const list = this.panel?.querySelector('#m3u8-backend-list');
                if (list) list.innerHTML = `<div class="m3u8-empty compact"><span>!</span><strong>后端任务读取失败</strong><small>${Utils.escapeHTML(err.message || String(err))}</small></div>`;
                const tools = this.panel?.querySelector('#m3u8-backend-tools');
                if (tools) tools.style.display = 'none';
                this.syncRecordTabs();
            } finally {
                this._backendBusy = false;
            }
        }

        syncRecordTabs() {
            if (!this.panel) return;
            const hasBackend = Backend.isConfigured() && this.backendConnected;
            const backendTab = this.panel.querySelector('#m3u8-tab-backend');
            if (backendTab) backendTab.style.display = hasBackend ? '' : 'none';
            const defaultTab = Utils.getConfig().defaultRecordTab === 'backend' ? 'backend' : 'local';
            if (!this.recordTabTouched) this.recordTab = defaultTab;
            const active = hasBackend ? (this.recordTab || 'local') : 'local';
            this.panel.querySelectorAll('.m3u8-record-tab').forEach(btn => {
                const on = btn.dataset.recordTab === active;
                btn.classList.toggle('on', on);
                btn.setAttribute('aria-selected', on ? 'true' : 'false');
            });
            const localPanel = this.panel.querySelector('#m3u8-record-panel-local');
            const backendPanel = this.panel.querySelector('#m3u8-backend-section');
            if (localPanel) localPanel.hidden = active !== 'local';
            if (backendPanel) backendPanel.style.display = (hasBackend && active === 'backend') ? 'block' : 'none';
            this.syncRecordFilters();
        }

        syncRecordFilters() {
            if (!this.panel) return;
            const f = this.recordFilter || 'all';
            this.panel.querySelectorAll('.m3u8-record-filter').forEach(btn => {
                const on = (btn.dataset.recordFilter || 'all') === f;
                btn.classList.toggle('on', on);
                btn.setAttribute('aria-selected', on ? 'true' : 'false');
            });
        }

        recordFilterMatchesLocal(download, filter) {
            const f = filter || this.recordFilter || 'all';
            const status = String((download && download.status) || '');
            if (f === 'active') return ['preparing', 'downloading', 'paused', 'merging'].includes(status);
            if (f === 'done') return status === 'completed';
            if (f === 'failed') return ['error', 'cancelled'].includes(status);
            return true;
        }

        recordFilterMatchesBackend(task, filter) {
            const f = filter || this.recordFilter || 'all';
            const status = String((task && task.status) || '').toLowerCase();
            if (f === 'active') return ['queued', 'downloading', 'merging', 'uploading'].includes(status);
            if (f === 'done') return status === 'completed';
            if (f === 'failed') return status === 'error' || status === 'cancelled' || status === 'canceled';
            return true;
        }

        syncBackendUi() {
            const cfg = Backend.getConfig();
            const base = Backend.baseUrl(cfg);
            const el = this.panel?.querySelector('#m3u8-footer-status');
            if (el) {
                if (!base) el.innerHTML = '<i class="off"></i> 仅本地下载';
                else if (cfg.apiKey) el.innerHTML = '<i></i> 后端已连接 · API Key';
                else if (cfg.token && cfg.username && cfg.password) el.innerHTML = '<i></i> 后端已连接';
                else if (cfg.username && cfg.password) el.innerHTML = '<i></i> 后端待连接';
                else el.innerHTML = '<i class="off"></i> 后端未配置登录';
            }
            this.syncRecordTabs();
        }

        backendFolderInfo(t) {
            const kind = String((t && t.target_kind) || '');
            const aid = Number(t && t.target_account_id) || 0;
            const path = String((t && t.target_path) || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
            let key = String((t && t.folder_key) || '').trim();
            let name = String((t && t.folder_name) || '').trim();
            if (!key) {
                if (kind === 'engine' && aid > 0) key = 'engine:' + aid + ':' + path;
                else if (kind === 'local' && aid === -2) key = 'local:' + aid + ':' + path;
                else if (t && t.save_dir) key = 'dir:' + String(t.save_dir).replace(/\\/g, '/').replace(/\/+$/, '');
                else key = 'dir:' + path;
            }
            if (!name) {
                const parts = path.split('/').filter(Boolean);
                name = parts.length ? parts[parts.length - 1] : ((t && t.target_account_name) ? (t.target_account_name + ' / 根目录') : '根目录');
            }
            return { key, name };
        }

        formatBackendTaskTime(t) {
            const raw = Number(t && (t.finished_at || t.updated_at || t.created_at)) || 0;
            if (!raw) return '';
            const ms = raw > 1e12 ? raw : raw * 1000;
            try { return new Date(ms).toLocaleString(); } catch (_) { return ''; }
        }

        renderBackendTasks() {
            const section = this.panel?.querySelector('#m3u8-backend-section');
            if (!section) return;
            const tasks = Array.isArray(this.backendTasks) ? this.backendTasks : [];
            const count = this.panel.querySelector('#m3u8-backend-count');
            if (count) count.textContent = String(tasks.length);
            const list = section.querySelector('#m3u8-backend-list');
            if (!list) return;
            const filter = this.recordFilter || 'all';
            if (!tasks.length) {
                list.innerHTML = '<div class="m3u8-empty compact"><span>☁</span><strong>暂无后端下载任务</strong><small>在媒体卡片点「推送后端」提交任务</small></div>';
                this.updateBackendSelectionState();
                this.syncRecordTabs();
                return;
            }
            const filteredTasks = tasks.filter(t => this.recordFilterMatchesBackend(t, filter));
            if (!filteredTasks.length) {
                const emptyTitle = filter === 'folded' ? '暂无可折叠的后端下载记录' : '当前筛选下没有后端下载记录';
                list.innerHTML = `<div class="m3u8-empty compact"><span>☁</span><strong>${emptyTitle}</strong><small>切换其他筛选条件查看</small></div>`;
                this.updateBackendSelectionState();
                this.syncRecordTabs();
                return;
            }
            const statusMap = {
                queued: { color: '#fbbf24', text: '排队中' },
                downloading: { color: '#38bdf8', text: '下载中' },
                merging: { color: '#818cf8', text: '处理中' },
                uploading: { color: '#818cf8', text: '上传中' },
                completed: { color: '#34d399', text: '已完成' },
                error: { color: '#f87171', text: '失败' },
                cancelled: { color: '#94a3b8', text: '已取消' }
            };
            const cfg = Backend.getConfig();
            const taskTime = t => Number(t && (t.created_at || t.finished_at || t.updated_at)) || 0;
            const sortTasks = arr => arr.slice().sort((a, b) =>
                taskTime(b) - taskTime(a) || String(b.id || '').localeCompare(String(a.id || '')));
            const groupsMap = new Map();
            filteredTasks.forEach(t => {
                const info = this.backendFolderInfo(t);
                if (!groupsMap.has(info.key)) groupsMap.set(info.key, { key: info.key, name: info.name, items: [] });
                groupsMap.get(info.key).items.push(t);
            });
            const groups = Array.from(groupsMap.values());
            groups.forEach(g => { g.items = sortTasks(g.items); });
            groups.sort((a, b) => taskTime(b.items[0]) - taskTime(a.items[0]));

            const cardHtml = t => {
                const st = statusMap[t.status] || statusMap.queued;
                const resLabel = this.resolveBackendTaskResolution(t);
                const resBadge = resLabel ? `<span class="m3u8-res-badge">${Utils.escapeHTML(resLabel)}</span>` : '';
                const durLabel = this.resolveBackendTaskDuration(t);
                const durBadge = durLabel ? `<span class="m3u8-dur-badge">⏱ ${Utils.escapeHTML(durLabel)}</span>` : '';
                const pct = Math.max(0, Math.min(100, Number(t.progress) || 0));
                const active = ['queued', 'downloading', 'merging', 'uploading'].includes(t.status);
                const sizeText = Number(t.size) > 0 ? Utils.formatSize(t.size) : '';
                const speedText = t.status === 'downloading' && Number(t.speed) > 0 ? Utils.formatSize(t.speed) + '/s' : '';
                const errorText = t.status === 'error' && t.error ? `<div class="m3u8-task-note err">${Utils.escapeHTML(t.error)}</div>` : '';
                const remoteText = t.uploaded && t.remote_path
                    ? `<div class="m3u8-task-note ok">已上传到 ${Utils.escapeHTML((t.target_account_name || '') + ' · ' + t.remote_path)}</div>` : '';
                const targetLabel = t.target_account_name
                    ? ((t.target_account_name || '') + ' · ' + (t.target_path || '根目录'))
                    : '';
                const targetHtml = targetLabel && !t.uploaded
                    ? `<div class="m3u8-task-target" title="${Utils.escapeHTML('保存到 ' + targetLabel)}">保存到 ${Utils.escapeHTML(targetLabel)}</div>` : '';
                const metaParts = [sizeText, speedText].filter(Boolean);
                const metaHtml = metaParts.length ? `<span>${Utils.escapeHTML(metaParts.join(' · '))}</span>` : '';
                const fileLink = t.status === 'completed' && !t.uploaded && t.file_url
                    ? `<a class="m3u8-backend-file" href="${Utils.escapeHTML(Backend.fileUrl(t.id, cfg.token, cfg.apiKey))}" target="_blank" rel="noopener">下载文件</a>`
                    : '';
                const canPlayBackend = t.status === 'completed' && !t.uploaded && !!t.file_url;
                const playBtn = canPlayBackend
                    ? `<button class="m3u8-backend-play m3u8-play-btn" data-id="${Utils.escapeHTML(String(t.id))}" type="button" title="在线播放后端文件">播放</button>` : '';
                const folderLink = this.getBackendFolderLink(t);
                const openDirBtn = folderLink
                    ? `<button class="m3u8-backend-open m3u8-open-dir-btn" data-id="${Utils.escapeHTML(String(t.id))}" type="button" title="在 Ark-push 中打开保存目录">打开目录</button>` : '';
                const progressHtml = active ? `
                    <div class="m3u8-progress">
                        <div class="m3u8-progress-track"><div class="m3u8-progress-fill" style="width:${pct}%"></div></div>
                        <div class="m3u8-progress-info"><span>${t.status === 'queued' ? '等待开始' : '处理进度'}</span><b>${pct.toFixed(1)}%</b></div>
                    </div>` : '';
                const actions = [
                    playBtn,
                    openDirBtn,
                    active ? `<button class="m3u8-backend-cancel m3u8-cancel-btn" data-id="${Utils.escapeHTML(t.id)}" type="button">取消</button>` : '',
                    fileLink,
                    !active ? `<button class="m3u8-backend-delete m3u8-delete-btn" data-id="${Utils.escapeHTML(t.id)}" type="button">删除</button>` : ''
                ].filter(Boolean).join('');
                return `
                    <div class="m3u8-task-card">
                        <div class="m3u8-task-head">
                            <input class="m3u8-task-select m3u8-backend-select" type="checkbox" data-id="${Utils.escapeHTML(String(t.id))}" ${this.selectedBackendTaskIds.has(String(t.id)) ? 'checked' : ''} aria-label="选择此后端下载记录">
                            <div class="m3u8-task-main">
                                <div class="m3u8-task-title" title="${Utils.escapeHTML(t.file_name || t.title || '')}">${Utils.escapeHTML(t.file_name || t.title || '未命名')}</div>
                                <div class="m3u8-task-meta">
                                    <span class="m3u8-status-pill" style="color:${st.color};"><i></i>${st.text}${t.status === 'downloading' ? ' ' + pct.toFixed(1) + '%' : ''}</span>
                                    ${resBadge}${durBadge}
                                    ${metaHtml}
                                </div>
                                ${targetHtml}
                            </div>
                        </div>
                        ${progressHtml}
                        ${errorText}${remoteText}
                        <div class="m3u8-task-actions">${actions}</div>
                    </div>`;
            };

            if (filter === 'folded') {
                list.innerHTML = groups.map(g => {
                    const open = this.backendFoldExpanded.has(g.key);
                    const latest = g.items[0] || {};
                    const lst = statusMap[latest.status] || statusMap.queued;
                    const lpct = Math.max(0, Math.min(100, Number(latest.progress) || 0));
                    const latestName = latest.file_name || latest.title || '未命名';
                    const latestState = lst.text + (latest.status === 'downloading' ? ' ' + lpct.toFixed(1) + '%' : '');
                    const latestTime = this.formatBackendTaskTime(latest);
                    const latestResolution = this.resolveBackendTaskResolution(latest);
                    const latestResBadge = latestResolution ? `<span class="m3u8-res-badge">${Utils.escapeHTML(latestResolution)}</span>` : '';
                    const latestDuration = this.resolveBackendTaskDuration(latest);
                    const latestDurBadge = latestDuration ? `<span class="m3u8-dur-badge">⏱ ${Utils.escapeHTML(latestDuration)}</span>` : '';
                    const selectedCount = g.items.filter(t => this.selectedBackendTaskIds.has(String(t.id))).length;
                    const groupChecked = selectedCount === g.items.length;
                    const groupPartial = selectedCount > 0 && !groupChecked;
                    return `<div class="m3u8-fold-group${open ? ' open' : ''}" data-backend-fold-group="${Utils.escapeHTML(g.key)}">
                        <div class="m3u8-fold-head" data-backend-fold-toggle="${Utils.escapeHTML(g.key)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
                            <span class="m3u8-fold-arrow">▸</span>
                            <input class="m3u8-fold-select" type="checkbox" data-backend-fold-select="${Utils.escapeHTML(g.key)}" ${groupChecked ? 'checked' : ''} aria-label="勾选此分组的全部下载记录" title="勾选/取消整个分组">
                            <span class="m3u8-fold-name">📁 ${Utils.escapeHTML(g.name)}</span>
                            <span class="m3u8-fold-latest"><span class="m3u8-fold-tag">最近下载</span><b title="${Utils.escapeHTML(latestName)}">${Utils.escapeHTML(latestName)}</b><span class="m3u8-status-pill" style="color:${lst.color};"><i></i>${Utils.escapeHTML(latestState)}</span>${latestResBadge}${latestDurBadge}${latestTime ? `<span class="m3u8-fold-time">${Utils.escapeHTML(latestTime)}</span>` : ''}</span>
                            <span class="m3u8-fold-count">${groupPartial ? '已选 ' + selectedCount + '/' : ''}共 ${g.items.length} 条</span>
                        </div>
                        <div class="m3u8-fold-body"${open ? '' : ' hidden'}>${g.items.map(cardHtml).join('')}</div>
                    </div>`;
                }).join('');
            } else {
                const flat = filteredTasks.slice().sort((a, b) => taskTime(b) - taskTime(a) || String(b.id || '').localeCompare(String(a.id || '')));
                list.innerHTML = flat.map(cardHtml).join('');
            }
            list.querySelectorAll('[data-backend-fold-toggle]').forEach(head => {
                const toggle = () => {
                    const key = String(head.getAttribute('data-backend-fold-toggle') || '');
                    if (!key) return;
                    if (this.backendFoldExpanded.has(key)) this.backendFoldExpanded.delete(key);
                    else this.backendFoldExpanded.add(key);
                    this.renderBackendTasks();
                };
                head.addEventListener('click', toggle);
                head.addEventListener('keydown', e => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
                });
            });
            list.querySelectorAll('[data-backend-fold-select]').forEach(box => {
                box.addEventListener('click', e => { e.stopPropagation(); });
                box.addEventListener('change', e => {
                    e.stopPropagation();
                    const key = String(box.getAttribute('data-backend-fold-select') || '');
                    const group = (groups || []).find(g => g.key === key);
                    if (!group) return;
                    group.items.forEach(t => {
                        const id = String(t.id);
                        if (e.target.checked) this.selectedBackendTaskIds.add(id);
                        else this.selectedBackendTaskIds.delete(id);
                    });
                    this.renderBackendTasks();
                });
            });
            list.querySelectorAll('.m3u8-backend-play').forEach(btn => btn.addEventListener('click', () => this.playBackendTask(btn.dataset.id)));
            list.querySelectorAll('.m3u8-backend-open').forEach(btn => btn.addEventListener('click', () => this.openBackendTaskFolder(btn.dataset.id)));
            list.querySelectorAll('.m3u8-backend-cancel').forEach(btn => btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    await Backend.cancelTask(btn.dataset.id);
                    this.showToast('已取消后端任务');
                    this.refreshBackendTasks();
                } catch (err) {
                    this.showToast('取消失败：' + (err.message || err), 3000);
                    btn.disabled = false;
                }
            }));
            list.querySelectorAll('.m3u8-backend-delete').forEach(btn => btn.addEventListener('click', async () => {
                btn.disabled = true;
                try {
                    await Backend.deleteTask(btn.dataset.id);
                    this.showToast('已删除后端任务');
                    this.refreshBackendTasks();
                } catch (err) {
                    this.showToast('删除失败：' + (err.message || err), 3000);
                    btn.disabled = false;
                }
            }));
            list.querySelectorAll('.m3u8-backend-select').forEach(box => box.onchange = (e) => {
                const id = String(e.target.dataset.id || '');
                if (e.target.checked) this.selectedBackendTaskIds.add(id);
                else this.selectedBackendTaskIds.delete(id);
                this.updateBackendSelectionState();
            });
            this.updateBackendSelectionState();
            this.syncRecordTabs();
        }

        getSelectableBackendTasks() {
            const tasks = Array.isArray(this.backendTasks) ? this.backendTasks : [];
            return tasks.filter(t => this.recordFilterMatchesBackend(t));
        }

        updateBackendSelectionState() {
            const tools = this.panel?.querySelector('#m3u8-backend-tools');
            const selectAllBtn = this.panel?.querySelector('#m3u8-backend-select-all');
            const batchBtn = this.panel?.querySelector('#m3u8-backend-delete-selected');
            if (!tools) return;
            const tasks = this.getSelectableBackendTasks();
            const validIds = new Set(tasks.map(t => String(t.id)));
            [...this.selectedBackendTaskIds].forEach(id => { if (!validIds.has(id)) this.selectedBackendTaskIds.delete(id); });
            tools.style.display = tasks.length ? '' : 'none';
            const allSelected = tasks.length > 0 && tasks.every(t => this.selectedBackendTaskIds.has(String(t.id)));
            if (selectAllBtn) {
                selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
                selectAllBtn.disabled = !tasks.length;
                selectAllBtn.classList.toggle('is-active', allSelected);
                selectAllBtn.setAttribute('aria-pressed', allSelected ? 'true' : 'false');
            }
            const n = this.selectedBackendTaskIds.size;
            if (batchBtn) {
                batchBtn.disabled = n === 0;
                batchBtn.textContent = n ? `批量清理 (${n})` : '批量清理';
            }
        }

        async deleteSelectedBackendTasks() {
            const ids = [...this.selectedBackendTaskIds];
            if (!ids.length) return;
            const btn = this.panel?.querySelector('#m3u8-backend-delete-selected');
            if (btn && btn.dataset.busy === '1') return;
            if (btn) { btn.dataset.busy = '1'; btn.disabled = true; }
            try {
                const results = await Promise.allSettled(ids.map(id => Backend.deleteTask(id)));
                let ok = 0;
                let fail = 0;
                let lastErr = '';
                const okIds = new Set();
                results.forEach((r, i) => {
                    if (r.status === 'fulfilled') { ok++; okIds.add(ids[i]); this.selectedBackendTaskIds.delete(ids[i]); }
                    else { fail++; lastErr = (r.reason && r.reason.message) || String(r.reason || '未知错误'); }
                });
                if (ok && fail) this.showToast(`已清理 ${ok} 个，${fail} 个失败`, 3500);
                else if (ok) this.showToast(`已批量清理 ${ok} 个后端任务`);
                else this.showToast('批量清理失败：' + lastErr, 3500);
                if (okIds.size && Array.isArray(this.backendTasks)) {
                    this.backendTasks = this.backendTasks.filter(t => !okIds.has(String(t.id)));
                    this.renderBackendTasks();
                }
                await this.refreshBackendTasks();
            } catch (err) {
                this.showToast('批量清理失败：' + (err.message || err), 3500);
            } finally {
                if (btn) btn.dataset.busy = '';
                this.updateBackendSelectionState();
            }
        }

        localAuthorLabel(download) { return Utils.localAuthorLabel(download); }

        getTitleMatches(title) {
            const out = { emby: [], ark: [] };
            if (!title) return out;
            const embyCfg = MediaMatcher.getEmbyConfig();
            const arkCfg = MediaMatcher.getArkConfig();
            if (MediaMatcher.isEmbyReady(embyCfg)) out.emby = MediaMatcher.getCached('emby', title) || [];
            if (MediaMatcher.isArkReady(arkCfg)) out.ark = MediaMatcher.getCached('ark', title) || [];
            return out;
        }
        ensureTitleMatches(title) {
            const clean = String(title || '').trim();
            if (!clean) return;
            const key = MediaMatcher.normalizeTitle(clean);
            if (!key) return;
            if (!this._matchPending) this._matchPending = new Set();
            if (!this._scopeRefreshAt || Date.now() - this._scopeRefreshAt > MediaMatcher.SCOPE_TTL) {
                this._scopeRefreshAt = Date.now();
                const before = MediaMatcher.scopeSig;
                MediaMatcher.getMatchScope().then(() => {
                    if (MediaMatcher.scopeSig !== before) {
                        this._matchPending.clear();
                        if (this.panel) this.updateVideosList();
                        if (this.magnet && typeof this.magnet.refreshMatchBadges === 'function') this.magnet.refreshMatchBadges();
                        if (this.pageBadges && typeof this.pageBadges.refreshAll === 'function') this.pageBadges.refreshAll();
                    }
                }).catch(() => {});
            }
            const embyCfg = MediaMatcher.getEmbyConfig();
            const arkCfg = MediaMatcher.getArkConfig();
            const needEmby = MediaMatcher.isEmbyReady(embyCfg) && !MediaMatcher.getCached('emby', clean);
            const needArk = MediaMatcher.isArkReady(arkCfg) && !MediaMatcher.getCached('ark', clean);
            if (!needEmby && !needArk) return;
            if (this._matchPending.has(key)) return;
            this._matchPending.add(key);
            MediaMatcher.matchTitle(clean).then(() => {
                this._matchPending.delete(key);
                if (this.panel) this.updateVideosList();
                if (this.magnet && typeof this.magnet.refreshMatchBadges === 'function') this.magnet.refreshMatchBadges();
                if (this.pageBadges && typeof this.pageBadges.refreshAll === 'function') this.pageBadges.refreshAll();
            }).catch(() => { this._matchPending.delete(key); });
        }
        renderMatchBadgesHtml(title, matches) {
            const esc = Utils.escapeHTML;
            const meta = { emby: { label: 'Emby', color: '#3f9e3a' }, ark: { label: 'Ark', color: '#0284c7' } };
            const parts = [];
            ['emby', 'ark'].forEach(id => {
                const items = matches && Array.isArray(matches[id]) ? matches[id] : [];
                if (!items.length) return;
                const m = meta[id];
                const lines = items.slice(0, 6).map(it => it.name || it.id).join('\n') + (items.length > 6 ? '\n…' : '');
                const tipTail = id === 'ark' ? '点击直接播放 / 右键查看匹配文件' : '点击查看匹配结果 / 右键快捷操作';
                const tip = m.label + ' 匹配 ' + items.length + ' 个已下载项目：\n' + lines + '\n' + tipTail;
                parts.push('<button type="button" class="m3u8-match-badge ' + id + '" data-match-provider="' + id + '" data-match-title="' + esc(title) + '" title="' + esc(tip) + '" style="--match-color:' + m.color + '">'
                    + '<span class="m3u8-match-accent"></span>'
                    + '<span class="m3u8-match-dot"></span>'
                    + '<span class="m3u8-match-name">' + m.label + '</span>'
                    + '<span class="m3u8-match-word">匹配</span>'
                    + (items.length > 1 ? '<span class="m3u8-match-count">×' + items.length + '</span>' : '')
                    + '</button>');
            });
            return parts.join('');
        }
        embyPlayMetaText(ud) {
            if (!ud) return '';
            const parts = [ud.played ? '已看' : '未看'];
            if (ud.favorite) parts.push('★ 收藏');
            if (!ud.played && Number(ud.position) > 0) {
                const sec = Math.max(1, Math.floor(Number(ud.position) / 10000000));
                parts.push('看到 ' + Utils.formatDurationClock(sec));
            }
            return parts.join(' · ');
        }
        embyItemMetaBits(m) {
            if (!m) return '';
            const sizeText = Number(m.size) > 0 ? Utils.formatSize(m.size) : '';
            const stateText = m.userData ? this.embyPlayMetaText(m.userData) : '';
            return [m.typeLabel || '', m.year ? String(m.year) : '', sizeText, stateText].filter(Boolean).join(' · ');
        }
        arkItemMetaBits(m, info) {
            if (!m) return '';
            const bits = [MediaMatcher.arkStorageLabel(m)];
            if (info && info.ok) {
                if (info.resolution) bits.push(info.resolution);
                if (Number(m.size) > 0) bits.push(Utils.formatSize(m.size));
                const dur = info.duration_clock || info.duration_text || (Number(info.duration) > 0 ? Utils.formatDurationClock(info.duration) : '');
                if (dur) bits.push(dur);
            } else if (Number(m.size) > 0) {
                bits.push(Utils.formatSize(m.size));
            }
            return bits.filter(Boolean).join(' · ');
        }
        arkItemMetaChipsHtml(m, info) {
            if (!m) return '';
            const esc = Utils.escapeHTML;
            const chip = (kind, text, title, icon) => {
                if (!text) return '';
                return '<span class="m3u8-meta-chip ' + kind + '" title="' + esc(title) + '">'
                    + (icon ? '<span class="m3u8-meta-chip-ico">' + icon + '</span>' : '')
                    + '<span>' + esc(text) + '</span></span>';
            };
            const poolIcon = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"></path></svg>';
            const sizeIcon = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 3.5H7a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V9z"></path><path d="M13.5 3.5V9H19"></path></svg>';
            const durIcon = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"></circle><path d="M12 7.5V12l3 2"></path></svg>';
            const resIcon = '<svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="12" rx="2.5"></rect><path d="M8.5 20h7M12 17v3"></path></svg>';
            const bits = [];
            const pool = MediaMatcher.arkStorageLabel(m);
            if (pool) bits.push(chip('pool', pool, '存储池', poolIcon));
            if (info && info.ok) {
                const res = String(info.resolution || '').trim();
                if (res) bits.push(chip('res', res.toUpperCase(), '分辨率', resIcon));
                if (Number(m.size) > 0) bits.push(chip('size', Utils.formatSize(m.size), '文件大小', sizeIcon));
                const dur = info.duration_clock || info.duration_text || (Number(info.duration) > 0 ? Utils.formatDurationClock(info.duration) : '');
                if (dur) bits.push(chip('dur', dur, '视频时长', durIcon));
            } else if (Number(m.size) > 0) {
                bits.push(chip('size', Utils.formatSize(m.size), '文件大小', sizeIcon));
            }
            return bits.filter(Boolean).join(' ');
        }
        async copyTextToClipboard(text) {
            const value = String(text || '');
            try {
                if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(value);
                else {
                    const ta = document.createElement('textarea');
                    ta.value = value;
                    document.body.appendChild(ta);
                    ta.select();
                    document.execCommand('copy');
                    ta.remove();
                }
                this.showToast('路径已复制', 2000);
            } catch (_) { this.showToast('复制失败', 2000); }
        }
        notifyMatchChanged() {
            if (this.panel) this.updateVideosList();
            if (this.magnet && typeof this.magnet.refreshMatchBadges === 'function') this.magnet.refreshMatchBadges();
            if (this.pageBadges && typeof this.pageBadges.refreshAll === 'function') this.pageBadges.refreshAll();
        }
        async handleBadgeActivate(provider, title) {
            if (provider === 'ark') {
                let items = MediaMatcher.getCached('ark', title);
                if (items == null) {
                    try {
                        const res = await MediaMatcher.matchTitle(title);
                        items = res.ark || [];
                    } catch (_) { items = []; }
                }
                items = items || [];
                if (items.length === 1) { this.playArkItem(items[0]); return; }
                this.openMatchChooser('ark', title, items);
                return;
            }
            this.openMatchChooser('emby', title);
        }
        bindMatchBadges(root) {
            if (!root) return;
            root.querySelectorAll('[data-match-provider]').forEach(btn => {
                if (btn.dataset.matchBound === '1') return;
                btn.dataset.matchBound = '1';
                const provider = btn.dataset.matchProvider === 'ark' ? 'ark' : 'emby';
                const title = btn.dataset.matchTitle;
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
                    this.handleBadgeActivate(provider, title);
                }, true);
                btn.addEventListener('contextmenu', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.stopImmediatePropagation) e.stopImmediatePropagation();
                    if (provider === 'ark') this.openMatchChooser('ark', title);
                    else this.openEmbyBadgeMenu(title, e.clientX, e.clientY);
                }, true);
            });
        }
        ensureBadgeMenu() {
            if (this.badgeMenu) return this.badgeMenu;
            const el = document.createElement('div');
            el.id = 'm3u8-badge-menu';
            el.className = 'm3u8-badge-menu';
            el.style.display = 'none';
            this.container.appendChild(el);
            this.badgeMenu = el;
            if (!this._badgeMenuBound) {
                this._badgeMenuBound = true;
                document.addEventListener('mousedown', (e) => {
                    if (!this.badgeMenu || this.badgeMenu.style.display === 'none') return;
                    if (this.badgeMenu.contains(e.target)) return;
                    this.closeBadgeMenu();
                }, true);
                window.addEventListener('scroll', () => this.closeBadgeMenu(), true);
                document.addEventListener('keydown', (e) => {
                    if (e.key === 'Escape') this.closeBadgeMenu();
                }, true);
            }
            return el;
        }
        closeBadgeMenu() {
            if (this.badgeMenu) this.badgeMenu.style.display = 'none';
            this.restoreAfterOverlay();
        }
        openBadgeMenu(x, y, titleText, entries) {
            const el = this.ensureBadgeMenu();
            if (!el) return;
            this.ensureOverlayHost();
            el.textContent = '';
            el.style.display = 'flex';
            el.style.visibility = 'hidden';
            el.style.left = '0px';
            el.style.top = '0px';
            if (titleText) {
                const h = document.createElement('div');
                h.className = 'm3u8-badge-menu-title';
                h.textContent = titleText;
                h.title = titleText;
                el.appendChild(h);
            }
            (entries || []).forEach(en => {
                if (!en) return;
                if (en.sep) {
                    const sep = document.createElement('div');
                    sep.className = 'm3u8-badge-menu-sep';
                    el.appendChild(sep);
                    return;
                }
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'm3u8-badge-menu-item' + (en.danger ? ' danger' : '');
                b.textContent = en.label;
                b.addEventListener('click', async (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    this.closeBadgeMenu();
                    if (b.disabled) return;
                    b.disabled = true;
                    try { await en.onClick(); }
                    catch (err) { this.showToast('操作失败：' + (err.message || err), 3200); }
                    finally { b.disabled = false; }
                }, true);
                el.appendChild(b);
            });
            const r = el.getBoundingClientRect();
            const left = Math.max(8, Math.min(Number(x) || 0, window.innerWidth - r.width - 8));
            const top = Math.max(8, Math.min(Number(y) || 0, window.innerHeight - r.height - 8));
            el.style.left = Math.round(left) + 'px';
            el.style.top = Math.round(top) + 'px';
            el.style.visibility = 'visible';
        }
        async openEmbyBadgeMenu(title, x, y) {
            let items = MediaMatcher.getCached('emby', title);
            if (items == null) {
                try {
                    const res = await MediaMatcher.matchTitle(title);
                    items = res.emby || [];
                } catch (_) { items = []; }
            }
            items = items || [];
            if (!items.length) {
                this.openMatchChooser('emby', title, []);
                return;
            }
            const item = items[0];
            const ud = item.userData || { played: false, favorite: false, position: 0 };
            const entries = [
                {
                    label: '▶ 播放',
                    onClick: () => {
                        if (items.length > 1) this.openMatchChooser('emby', title, items);
                        else this.openEmbyDetail(item);
                    }
                },
                {
                    label: ud.favorite ? '★ 取消收藏' : '☆ 收藏',
                    onClick: async () => {
                        await MediaMatcher.embyUserOp(item, ud.favorite ? 'unfavorite' : 'favorite');
                        await MediaMatcher.embyRefreshUserData(item);
                        this.showToast('Emby ' + (ud.favorite ? '已取消收藏' : '已收藏'));
                        this.notifyMatchChanged();
                    }
                },
                {
                    label: ud.played ? '标记为未看' : '标记为已看',
                    onClick: async () => {
                        await MediaMatcher.embyUserOp(item, ud.played ? 'unplayed' : 'played');
                        await MediaMatcher.embyRefreshUserData(item);
                        this.showToast('Emby ' + (ud.played ? '已标记为未看' : '已标记为已看'));
                        this.notifyMatchChanged();
                    }
                }
            ];
            if (items.length > 1) {
                entries.push({
                    label: '查看全部 ' + items.length + ' 个结果…',
                    onClick: () => this.openMatchChooser('emby', title, items)
                });
            }
            entries.push({ sep: true });
            entries.push({
                label: '删除媒体文件',
                danger: true,
                onClick: async () => {
                    if (!window.confirm('确定从 Emby 删除这个媒体文件？\n\n' + (item.name || item.id))) return;
                    await MediaMatcher.embyUserOp(item, 'delete');
                    const next = items.filter(v => v !== item);
                    MediaMatcher.setCached('emby', title, next);
                    this.showToast('Emby 已删除：' + (item.name || item.id));
                    this.notifyMatchChanged();
                    if (this._matchModalState && this._matchModalState.provider === 'emby' && this._matchModalState.title === title) {
                        this._matchModalState.items = next;
                        this.renderMatchChooser();
                    }
                }
            });
            this.openBadgeMenu(x, y, 'Emby · ' + (item.name || item.id), entries);
        }
        openEmbyDetail(item) {
            const url = item ? MediaMatcher.embyDetailUrl(item) : '';
            if (url) window.open(url, '_blank', 'noopener');
            else this.showToast('无法生成 Emby 打开链接', 2500);
        }
        renderMatchChooser() {
            const state = this._matchModalState;
            const modal = this.matchModal;
            if (!state || !modal) return;
            const id = state.provider === 'ark' ? 'ark' : 'emby';
            const title = state.title;
            const items = Array.isArray(state.items) ? state.items : [];
            const q = s => modal.querySelector(s);
            const esc = Utils.escapeHTML;
            q('#m3u8-match-modal-title').textContent = id === 'ark' ? (title + ' · Ark 匹配') : (title + ' 的 Emby 匹配');
            q('#m3u8-match-modal-sub').textContent = id === 'ark'
                ? ('共 ' + items.length + ' 个文件，可播放、打开所在目录、改名或删除。')
                : ('共 ' + items.length + ' 个结果：可播放、收藏、标记已看或删除。');
            const list = q('#m3u8-match-list');
            const refreshName = id === 'ark' ? '🔄 重新查询 Ark' : '🔄 重新查询 Emby';
            const refreshMeta = id === 'ark'
                ? '重新检索本地盘、后端文件索引，并实时搜索网盘引擎账号与 115 直连演员目录（跳过本地缓存），删掉的文件不会再显示'
                : '实时向服务器查询（跳过本地索引和缓存），删掉的文件不会再显示';
            let html = '<div class="m3u8-match-refresh">'
                + '<div class="m3u8-match-refresh-main"><div class="m3u8-match-refresh-name">' + refreshName + '</div>'
                + '<div class="m3u8-match-refresh-meta">' + refreshMeta + '</div></div>'
                + '<button type="button" class="m3u8-match-act primary" data-match-refresh="1"' + (state.refreshing ? ' disabled' : '') + '>' + (state.refreshing ? '查询中…' : '刷新') + '</button>'
                + '</div>';
            if (!items.length) {
                const diagText = id === 'ark' ? MediaMatcher.arkDiagText(title) : '';
                html += '<div class="m3u8-match-empty">没有找到匹配的已下载项目</div>'
                    + (diagText ? '<div class="m3u8-match-diag" style="padding:0 12px 18px;text-align:center;color:#8391aa;font-size:11px;line-height:1.6;word-break:break-word">' + esc(diagText) + '</div>' : '');
            } else if (id === 'emby') {
                html += items.map((m, i) => {
                    const ud = m.userData || {};
                    const metaBits = this.embyItemMetaBits(m);
                    const favLabel = ud.favorite ? '★ 取消收藏' : '☆ 收藏';
                    const playedLabel = ud.played ? '标记为未看' : '标记为已看';
                    return '<div class="m3u8-match-item" data-match-item="' + i + '">'
                        + '<div class="m3u8-match-item-head"><span class="m3u8-match-item-name" title="' + esc(m.name || '') + '">' + esc(m.name || m.id || '未命名') + '</span>'
                        + '<span class="m3u8-match-item-type">Emby</span></div>'
                        + (metaBits ? '<div class="m3u8-match-item-meta">' + esc(metaBits) + '</div>' : '')
                        + (m.path ? '<div class="m3u8-match-item-path" title="' + esc(m.path) + '">' + esc(m.path) + '</div>' : '')
                        + '<div class="m3u8-match-item-actions">'
                        + '<button type="button" class="m3u8-match-act primary" data-match-open="' + i + '">播放</button>'
                        + '<button type="button" class="m3u8-match-act" data-match-emby-op="' + (ud.favorite ? 'unfavorite' : 'favorite') + '" data-match-idx="' + i + '">' + favLabel + '</button>'
                        + '<button type="button" class="m3u8-match-act" data-match-emby-op="' + (ud.played ? 'unplayed' : 'played') + '" data-match-idx="' + i + '">' + playedLabel + '</button>'
                        + '<button type="button" class="m3u8-match-act danger" data-match-emby-op="delete" data-match-idx="' + i + '">删除媒体文件</button>'
                        + '</div></div>';
                }).join('');
            } else {
                html += items.map((m, i) => {
                    const info = MediaMatcher.getCachedArkMediaInfo(m);
                    const metaChips = this.arkItemMetaChipsHtml(m, info);
                    const pendingMeta = !info && state.mediaInfoLoading && !m.is_dir && m.id;
                    const editing = !!(state.editing && Number(state.editing.index) === i);
                    const editValue = editing && state.editing.value != null ? state.editing.value : (m.name || '');
                    const actionsHtml = editing
                        ? '<div class="m3u8-match-edit">'
                            + '<div class="m3u8-match-edit-label">重命名文件（Ark-push）</div>'
                            + '<input type="text" class="m3u8-match-edit-input" data-match-edit-input="' + i + '" value="' + esc(editValue) + '" spellcheck="false" autocomplete="off">'
                            + '<div class="m3u8-match-edit-actions">'
                            + '<button type="button" class="m3u8-match-act primary" data-match-edit-save="' + i + '">确定</button>'
                            + '<button type="button" class="m3u8-match-act" data-match-edit-cancel="' + i + '">取消</button>'
                            + '</div></div>'
                        : '<div class="m3u8-match-item-actions">'
                            + '<button type="button" class="m3u8-match-act primary" data-match-play="' + i + '">播放</button>'
                            + '<button type="button" class="m3u8-match-act" data-match-folder="' + i + '">所在目录</button>'
                            + '<button type="button" class="m3u8-match-act" data-match-rename="' + i + '">改名</button>'
                            + '<button type="button" class="m3u8-match-act danger" data-match-delete="' + i + '">删除</button>'
                            + '</div>';
                    return '<div class="m3u8-match-item' + (editing ? ' editing' : '') + '" data-match-item="' + i + '">'
                        + '<div class="m3u8-match-item-head"><span class="m3u8-match-item-name" title="' + esc(m.name || '') + '">' + esc(m.name || m.id || '未命名') + '</span>'
                        + '<span class="m3u8-match-item-type ark">Ark</span></div>'
                        + '<div class="m3u8-match-item-meta">'
                        + (metaChips ? '<span class="m3u8-ark-meta" data-ark-meta="' + i + '">' + metaChips + '</span>' : '<span class="m3u8-ark-meta" data-ark-meta="' + i + '"></span>')
                        + (pendingMeta ? ' <span class="m3u8-match-item-loading">分辨率/时长获取中…</span>' : '') + '</div>'
                        + (m.path ? '<div class="m3u8-match-item-path" title="' + esc(m.path) + '">' + esc(m.path) + '</div>' : '')
                        + actionsHtml
                        + '</div>';
                }).join('');
            }
            list.innerHTML = html;
            this.bindMatchChooserEvents(list);
        }
        bindMatchChooserEvents(list) {
            const state = this._matchModalState;
            if (!list || !state) return;
            const items = state.items || [];
            const refreshBtn = list.querySelector('[data-match-refresh]');
            if (refreshBtn) refreshBtn.addEventListener('click', () => this.refreshMatchChooser());
            list.querySelectorAll('[data-match-open]').forEach(btn => btn.addEventListener('click', () => {
                const item = items[Number(btn.dataset.matchOpen)];
                this.openEmbyDetail(item);
            }));
            list.querySelectorAll('[data-match-emby-op]').forEach(btn => btn.addEventListener('click', () => {
                const item = items[Number(btn.dataset.matchIdx)];
                this.handleEmbyItemOp(item, btn.dataset.matchEmbyOp, btn);
            }));
            list.querySelectorAll('[data-match-play]').forEach(btn => btn.addEventListener('click', () => {
                const item = items[Number(btn.dataset.matchPlay)];
                this.playArkItem(item);
            }));
            list.querySelectorAll('[data-match-folder]').forEach(btn => btn.addEventListener('click', () => {
                const item = items[Number(btn.dataset.matchFolder)];
                const url = MediaMatcher.arkFolderUrl(item);
                if (url) window.open(url, '_blank', 'noopener');
                else this.showToast('无法生成 Ark 目录链接', 2500);
            }));
            list.querySelectorAll('[data-match-rename]').forEach(btn => btn.addEventListener('click', () => {
                this.startArkRename(Number(btn.dataset.matchRename));
            }));
            list.querySelectorAll('[data-match-delete]').forEach(btn => btn.addEventListener('click', () => {
                const item = items[Number(btn.dataset.matchDelete)];
                this.arkDeleteItem(item);
            }));
            list.querySelectorAll('[data-match-edit-save]').forEach(btn => btn.addEventListener('click', () => {
                this.submitArkRename(Number(btn.dataset.matchEditSave));
            }));
            list.querySelectorAll('[data-match-edit-cancel]').forEach(btn => btn.addEventListener('click', () => {
                this.cancelArkRename();
            }));
            const editInput = list.querySelector('.m3u8-match-edit-input');
            if (editInput) {
                editInput.addEventListener('input', () => {
                    if (state.editing) state.editing.value = editInput.value;
                });
                editInput.addEventListener('click', (e) => e.stopPropagation());
                editInput.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        this.submitArkRename(Number(editInput.dataset.matchEditInput));
                    } else if (e.key === 'Escape') {
                        e.preventDefault();
                        e.stopPropagation();
                        this.cancelArkRename();
                    }
                });
                setTimeout(() => {
                    try {
                        editInput.focus();
                        const dot = editInput.value.lastIndexOf('.');
                        if (dot > 0) editInput.setSelectionRange(0, dot);
                        else editInput.select();
                    } catch (_) {}
                }, 0);
            }
        }
        async fetchChooserArkMeta(state) {
            if (!state || state.provider !== 'ark') return;
            const items = (state.items || []).filter(m => m && !m.is_dir && m.id);
            if (!items.length) return;
            if (!items.some(m => !MediaMatcher.getCachedArkMediaInfo(m))) return;
            const seq = (state.metaSeq || 0) + 1;
            state.metaSeq = seq;
            state.mediaInfoLoading = true;
            if (this._matchModalState === state) this.renderMatchChooser();
            MediaMatcher.getStorageAccounts().then(() => {
                if (this._matchModalState === state && state.metaSeq === seq) this.renderMatchChooser();
            }).catch(() => {});
            try { await MediaMatcher.ensureArkMediaInfo(items); } catch (_) {}
            if (this._matchModalState !== state || state.metaSeq !== seq) return;
            state.mediaInfoLoading = false;
            this.renderMatchChooser();
        }
        async refreshMatchChooser() {
            const state = this._matchModalState;
            if (!state || state.refreshing) return;
            state.refreshing = true;
            state.editing = null;
            this.renderMatchChooser();
            try {
                let items = [];
                if (state.provider === 'ark') items = await MediaMatcher.matchArk(state.title, MediaMatcher.getArkConfig(), true);
                else items = await MediaMatcher.matchEmby(state.title, MediaMatcher.getEmbyConfig(), true);
                if (this._matchModalState !== state) return;
                state.refreshing = false;
                state.items = Array.isArray(items) ? items : [];
                this.renderMatchChooser();
                this.showToast((state.provider === 'ark' ? 'Ark' : 'Emby') + ' 重新查询：共 ' + state.items.length + ' 个结果', 2400);
                this.notifyMatchChanged();
                if (state.provider === 'ark') this.fetchChooserArkMeta(state);
            } catch (err) {
                if (this._matchModalState !== state) return;
                state.refreshing = false;
                this.renderMatchChooser();
                this.showToast('重新查询失败：' + (err.message || err), 3200);
            }
        }
        async handleEmbyItemOp(item, op, btn) {
            const state = this._matchModalState;
            if (!item || !op) return;
            if (op === 'delete' && !window.confirm('确定从 Emby 删除这个媒体文件？\n\n' + (item.name || item.id))) return;
            const oldText = btn ? btn.textContent : '';
            if (btn) { btn.disabled = true; btn.textContent = op === 'delete' ? '删除中…' : '处理中…'; }
            try {
                if (op === 'favorite' || op === 'unfavorite') {
                    await MediaMatcher.embyUserOp(item, op);
                    await MediaMatcher.embyRefreshUserData(item);
                    this.showToast('Emby ' + (op === 'favorite' ? '已收藏' : '已取消收藏'));
                    this.notifyMatchChanged();
                } else if (op === 'played' || op === 'unplayed') {
                    await MediaMatcher.embyUserOp(item, op);
                    await MediaMatcher.embyRefreshUserData(item);
                    this.showToast('Emby ' + (op === 'played' ? '已标记为已看' : '已标记为未看'));
                    this.notifyMatchChanged();
                } else if (op === 'delete') {
                    await MediaMatcher.embyUserOp(item, 'delete');
                    this.showToast('Emby 已删除：' + (item.name || item.id));
                    if (state && state.provider === 'emby') {
                        state.items = (state.items || []).filter(x => x !== item && String(x.id) !== String(item.id));
                        MediaMatcher.setCached('emby', state.title, state.items);
                    }
                    this.notifyMatchChanged();
                }
                if (state && this._matchModalState === state) this.renderMatchChooser();
            } catch (err) {
                this.showToast('操作失败：' + (err.message || err), 3200);
                if (btn) { btn.disabled = false; btn.textContent = oldText; }
            }
        }
        startArkRename(index) {
            const state = this._matchModalState;
            const items = state && Array.isArray(state.items) ? state.items : [];
            const item = items[index];
            if (!item) return;
            state.editing = { index, value: item.name || '' };
            this.renderMatchChooser();
        }
        cancelArkRename() {
            const state = this._matchModalState;
            if (!state || !state.editing) return;
            state.editing = null;
            this.renderMatchChooser();
        }
        async submitArkRename(index) {
            const state = this._matchModalState;
            if (!state) return;
            const items = Array.isArray(state.items) ? state.items : [];
            const item = items[index];
            if (!item) return;
            const input = this.matchModal?.querySelector('.m3u8-match-edit-input');
            const nn = String((input ? input.value : (state.editing && state.editing.value)) || '').trim();
            if (!nn) {
                this.showToast('文件名不能为空', 2400);
                if (input) { try { input.focus(); } catch (_) {} }
                return;
            }
            if (nn === item.name) {
                state.editing = null;
                this.renderMatchChooser();
                return;
            }
            const btns = this.matchModal?.querySelectorAll('[data-match-edit-save], [data-match-edit-cancel]');
            if (btns) btns.forEach(b => { b.disabled = true; });
            try {
                await MediaMatcher.arkRename(item, nn);
                if (this._matchModalState !== state) return;
                state.editing = null;
                this.showToast('Ark 已改名为：' + nn, 2600);
                this.renderMatchChooser();
                this.notifyMatchChanged();
            } catch (err) {
                this.showToast('改名失败：' + (err.message || err), 3200);
                if (this._matchModalState === state) this.renderMatchChooser();
            }
        }
        async arkDeleteItem(item) {
            if (!item) return;
            if (!window.confirm('确定删除这个文件吗？\n\n' + (item.name || item.id))) return;
            const state = this._matchModalState;
            try {
                await MediaMatcher.arkDelete(item);
                if (state && state.provider === 'ark') {
                    state.editing = null;
                    const targetPath = String(item.path || '').replace(/^\/+|\/+$/g, '').toLowerCase();
                    const targetId = String(item.id == null ? '' : item.id);
                    const targetAid = Number(item.account_id);
                    state.items = (state.items || []).filter(x => {
                        if (x === item) return false;
                        if (!x || Number(x.account_id) !== targetAid) return true;
                        if (String(x.id == null ? '' : x.id) === targetId) return false;
                        const xp = String(x.path || '').replace(/^\/+|\/+$/g, '').toLowerCase();
                        return !(targetPath && xp === targetPath);
                    });
                    MediaMatcher.setCached('ark', state.title, state.items);
                }
                this.showToast('Ark 已删除：' + (item.name || item.id), 2600);
                if (state && this._matchModalState === state) this.renderMatchChooser();
                this.notifyMatchChanged();
            } catch (err) {
                this.showToast('删除失败：' + (err.message || err), 3200);
            }
        }
        async openMatchChooser(provider, title, itemsOverride) {
            const id = provider === 'ark' ? 'ark' : 'emby';
            let items = [];
            if (Array.isArray(itemsOverride)) {
                items = itemsOverride.slice();
            } else {
                const cached = MediaMatcher.getCached(id, title);
                if (cached == null) {
                    try {
                        const res = await MediaMatcher.matchTitle(title);
                        items = id === 'ark' ? (res.ark || []) : (res.emby || []);
                    } catch (_) { items = []; }
                } else {
                    items = cached.slice();
                }
            }
            this.ensureOverlayHost();
            if (!this.matchModal) this.createMatchModal();
            const modal = this.matchModal;
            if (!modal) return;
            const state = { provider: id, title, items, refreshing: false, mediaInfoLoading: false, metaSeq: 0 };
            this._matchModalState = state;
            modal.style.display = 'flex';
            this.renderMatchChooser();
            if (id === 'ark') this.fetchChooserArkMeta(state);
        }
        closeMatchModal() {
            if (!this.matchModal) return;
            this.matchModal.style.display = 'none';
            this._matchModalState = null;
            this.restoreAfterOverlay();
        }
        async updateMatchScopeNotes(force) {
            let scope = null;
            try { scope = await MediaMatcher.getMatchScope(!!force); } catch (_) {}
            const text = '检索范围（与后端「M3U8 推送下载 → 自动文件夹匹配」搜索范围锁定）：' + MediaMatcher.scopeSummary(scope);
            this.settingsPanel?.querySelectorAll('.m3u8-match-scope-note').forEach(el => { el.textContent = text; });
        }
        syncMatchNavDots() {
            if (!this.settingsPanel) return;
            const embyDot = this.settingsPanel.querySelector('#m3u8-settings-emby-dot');
            if (embyDot) embyDot.className = 'm3u8-settings-nav-dot' + (MediaMatcher.isEmbyReady() ? ' on' : '');
            const arkDot = this.settingsPanel.querySelector('#m3u8-settings-ark-dot');
            if (arkDot) arkDot.className = 'm3u8-settings-nav-dot' + (MediaMatcher.isArkReady() ? ' on' : '');
        }
        refreshMatchScopeAndList(force) {
            MediaMatcher.getMatchScope(!!force).then(() => {
                this._scopeRefreshAt = Date.now();
                this.updateMatchScopeNotes(false);
                this.syncMatchNavDots();
                if (this.detectedVideos && this.detectedVideos.size) this.updateVideosList();
                if (this.magnet && typeof this.magnet.refreshMatchBadges === 'function') this.magnet.refreshMatchBadges();
                if (this.pageBadges && typeof this.pageBadges.refreshAll === 'function') this.pageBadges.refreshAll();
            }).catch(() => {});
        }
        getResolutionMap() {
            if (!this.resolutionMap) {
                const cfg = Utils.getConfig();
                this.resolutionMap = cfg.pushResolutionCache && typeof cfg.pushResolutionCache === 'object' ? { ...cfg.pushResolutionCache } : {};
            }
            return this.resolutionMap;
        }

        getKnownResolution(url) {
            const key = String(url || '').trim();
            if (!key) return '';
            if (this.resolutionCache && this.resolutionCache.has(key)) return this.resolutionCache.get(key);
            const map = this.getResolutionMap();
            return map[key] ? Utils.normalizeResolutionLabel(map[key]) : '';
        }

        rememberResolutionForUrl(url, resolution) {
            const key = String(url || '').trim();
            const label = Utils.normalizeResolutionLabel(resolution || '');
            if (!key || !label) return;
            if (!this.resolutionCache) this.resolutionCache = new Map();
            this.resolutionCache.set(key, label);
            const map = this.getResolutionMap();
            if (map[key] === label) return;
            map[key] = label;
            const keys = Object.keys(map);
            if (keys.length > 200) keys.slice(0, keys.length - 200).forEach(k => delete map[k]);
            Utils.saveConfig({ pushResolutionCache: map });
        }

        getKnownDuration(url) {
            const key = String(url || '').trim();
            if (!key) return 0;
            if (this.durationCache && this.durationCache.has(key)) return Number(this.durationCache.get(key)) || 0;
            const item = this.detectedVideos && this.detectedVideos.get(key);
            return item && Number(item.duration) > 0 ? Number(item.duration) : 0;
        }

        rememberDurationForUrl(url, seconds) {
            const key = String(url || '').trim();
            const sec = Number(seconds) || 0;
            if (!key || !(sec > 0)) return false;
            if (!this.durationCache) this.durationCache = new Map();
            const before = Number(this.durationCache.get(key)) || 0;
            this.durationCache.set(key, sec);
            if (this.durationCache.size > 300) {
                const first = this.durationCache.keys().next().value;
                if (first !== undefined) this.durationCache.delete(first);
            }
            const item = this.detectedVideos && this.detectedVideos.get(key);
            if (item && !(Number(item.duration) > 0)) item.duration = sec;
            return Math.abs(before - sec) > 0.5;
        }

        // 汇总当前页面检测到的媒体分辨率与时长，供主悬浮球旁的展示使用。
        collectDetectedMediaSummary() {
            const items = [];
            if (!this.detectedVideos || !this.detectedVideos.size) return items;
            const norm = raw => { try { return new URL(String(raw), location.href).href; } catch (_) { return String(raw || ''); } };
            const strip = u => String(u || '').split(/[?#]/)[0];
            const liveVideos = Array.from(document.querySelectorAll('video'));
            const liveInfo = [];
            liveVideos.forEach(el => {
                const urls = [];
                try { if (el.currentSrc) urls.push(norm(el.currentSrc)); } catch (_) {}
                try { const raw = el.getAttribute('src'); if (raw) urls.push(norm(raw)); } catch (_) {}
                try { el.querySelectorAll('source[src]').forEach(s => { const raw = s.getAttribute('src'); if (raw) urls.push(norm(raw)); }); } catch (_) {}
                let dur = 0;
                try { dur = Number(el.duration) || 0; } catch (_) {}
                liveInfo.push({ urls: urls.filter(Boolean), duration: dur > 0 ? dur : 0 });
            });
            this.detectedVideos.forEach((v, url) => {
                const title = (v && v.title) || '';
                const resolution = this.resolveMediaResolution(url, title) || '';
                let duration = this.getKnownDuration(url);
                const nu = norm(url);
                const su = strip(url);
                if (!(duration > 0) && this.durationCache) {
                    for (const [k, d] of this.durationCache.entries()) {
                        if (!(Number(d) > 0)) continue;
                        if (k === url || norm(k) === nu || strip(k) === su) { duration = Number(d); break; }
                    }
                }
                if (!(duration > 0)) {
                    for (const lv of liveInfo) {
                        if (!(lv.duration > 0)) continue;
                        if (lv.urls.some(u => u === nu || strip(u) === su)) { duration = lv.duration; break; }
                    }
                }
                if (!(duration > 0) && this.detectedVideos.size === 1) {
                    const only = liveInfo.find(lv => lv.duration > 0);
                    if (only) duration = only.duration;
                }
                items.push({ url, resolution, duration: duration > 0 ? duration : 0 });
            });
            return items;
        }

        buildFloatingMetaGroups() {
            const items = this.collectDetectedMediaSummary();
            const heightOf = label => {
                const raw = String(label || '');
                if (/^8k/i.test(raw)) return 4320;
                if (/^4k/i.test(raw)) return 2160;
                const m = raw.match(/(\d{3,4})/);
                return m ? Number(m[1]) : 0;
            };
            const groups = [];
            items.forEach(it => {
                const key = it.resolution || '';
                let g = groups.find(x => x.resolution === key);
                if (!g) { g = { resolution: key, items: [] }; groups.push(g); }
                g.items.push(it);
            });
            groups.sort((a, b) => heightOf(b.resolution) - heightOf(a.resolution) || b.items.length - a.items.length);
            return groups;
        }

        paintFloatingPlayButtons() {
            if (!this.floatPlayList) return;
            const main = this.floatingPalette('main');
            const bg = `linear-gradient(145deg, ${main.light} 0%, ${main.base} 44%, ${main.dark} 100%)`;
            const shadow = `0 8px 20px rgba(${main.rgbText},.36), 0 2px 6px rgba(2,6,23,.3), inset 0 1px 0 rgba(255,255,255,.45)`;
            this.floatPlayList.querySelectorAll('.m3u8-float-play-btn').forEach(btn => {
                btn.style.background = bg;
                btn.style.boxShadow = shadow;
            });
        }

        // 收集网页上的 <video> 及其页面纵向坐标（含同源 iframe 内的视频，跳过脚本自己的播放窗视频与隐藏视频）。
        collectPageVideos() {
            const norm = raw => { try { return new URL(String(raw), location.href).href; } catch (_) { return String(raw || ''); } };
            const out = [];
            const baseScroll = () => { try { return window.scrollY || window.pageYOffset || 0; } catch (_) { return 0; } };
            const pushVideo = (v, doc, offsetTop) => {
                try { if (v.closest && v.closest('#m3u8-downloader-pro-container, #m3u8-player-overlay')) return; } catch (_) {}
                const urls = [];
                try { if (v.currentSrc) urls.push(norm(v.currentSrc)); } catch (_) {}
                try { const raw = v.getAttribute('src'); if (raw) urls.push(norm(raw)); } catch (_) {}
                try { v.querySelectorAll('source[src]').forEach(s => { const raw = s.getAttribute('src'); if (raw) urls.push(norm(raw)); }); } catch (_) {}
                let top = 0, laidOut = true;
                try {
                    const r = v.getBoundingClientRect();
                    const ds = doc && doc.defaultView ? (doc.defaultView.scrollY || doc.defaultView.pageYOffset || 0) : 0;
                    top = offsetTop + r.top + ds;
                    // 隐藏的 <video>（display:none，尺寸为 0）不参与页面位置排序。
                    laidOut = r.width > 0 || r.height > 0;
                } catch (_) {}
                if (!laidOut) return;
                let duration = 0, res = '';
                try { const d = Number(v.duration); if (isFinite(d) && d > 0) duration = d; } catch (_) {}
                try {
                    const w = Number(v.videoWidth) || 0, h = Number(v.videoHeight) || 0;
                    if (w > 0 && h > 0) res = Utils.resolutionLabelFromDimensions(w, h) || '';
                } catch (_) {}
                out.push({ idx: out.length, urls: urls.filter(Boolean), top, duration, res, claimed: false });
            };
            try { Array.from(document.querySelectorAll('video')).forEach(v => pushVideo(v, document, baseScroll())); } catch (_) {}
            try {
                document.querySelectorAll('iframe').forEach(f => {
                    let cd = null;
                    try { cd = f.contentDocument; } catch (_) {}
                    if (!cd) return;
                    let fTop = 0;
                    try { fTop = baseScroll() + f.getBoundingClientRect().top; } catch (_) {}
                    try { Array.from(cd.querySelectorAll('video')).forEach(v => pushVideo(v, cd, fTop)); } catch (_) {}
                });
            } catch (_) {}
            return out;
        }

        // 按设置里的「检测分辨率」过滤检测结果列表：全部 / 仅最高（同一视频只留最高一条）/ 自定义勾选档位。
        applyDetectQualityFilter(list) {
            const items = Array.isArray(list) ? list : [];
            if (items.length < 2) return items;
            let cfg = {};
            try { cfg = Utils.getConfig() || {}; } catch (_) { cfg = {}; }
            const pref = ['all', 'highest', 'custom'].includes(cfg.qualityPreference) ? cfg.qualityPreference : 'all';
            if (pref === 'all') return items;
            if (pref === 'custom') {
                const sel = Array.isArray(cfg.qualitySelection) && cfg.qualitySelection.length ? cfg.qualitySelection : ['2160P', '1080P', '720P', '480P', '360P'];
                const hits = items.filter(it => {
                    const b = Utils.qualityBucket({ label: it.resolution || '' });
                    if (!b) return true; // 分辨率未知的条目保留
                    return sel.includes(b);
                });
                return hits.length ? hits : items;
            }
            const best = new Map();
            items.forEach((it, i) => {
                const k = Utils.videoGroupKey(it.url) || ('seq:' + i);
                const h = Utils.qualityHeight({ label: it.resolution || '' });
                const prev = best.get(k);
                if (!prev || h > prev.h) best.set(k, { h, it });
            });
            return items.filter((it, i) => {
                const k = Utils.videoGroupKey(it.url) || ('seq:' + i);
                const b = best.get(k);
                return !b || b.it === it;
            });
        }

        getDetectedDisplayEntries() {
            const entries = [];
            if (!this.detectedVideos) return entries;
            this.detectedVideos.forEach((video, url) => {
                const title = (video && video.title) || Utils.extractTitle();
                entries.push({
                    url,
                    title,
                    type: (video && video.type) || 'm3u8',
                    resolution: this.resolveMediaResolution(url, title) || ''
                });
            });
            try { return this.applyDetectQualityFilter(entries); } catch (_) { return entries; }
        }

        // 从页面内联播放器配置（如 Pornhub 的 flashvars.mediaDefinitions）补全同一视频的其它清晰度地址。
        // 播放器当前只请求默认清晰度（通常 720P），1080P/480P/240P 等靠这里补齐为独立的检测结果。
        ingestPageQualityStreams() {
            if (this._ingestingQuality) return 0;
            this._ingestingQuality = true;
            try { return this._ingestPageQualityStreams(); } catch (_) { return 0; } finally { this._ingestingQuality = false; }
        }

        _ingestPageQualityStreams() {
            let list = [];
            try { list = Utils.extractPageQualityStreams(); } catch (_) { list = []; }
            if (!Array.isArray(list) || list.length < 2) return 0;
            let keys = [];
            try { keys = this.detectedVideos ? Array.from(this.detectedVideos.keys()) : []; } catch (_) { keys = []; }
            const related = keys.filter(u => list.some(q => q && q.url && Utils.sameVideoUrl(u, q.url)));
            if (!related.length) {
                // 还没嗅探到地址（播放器尚未发起请求）时，只要页面上有 <video> 就先用页面画质清单补全，
                // 这样刷新页面后不用等播放器请求也能先显示悬浮窗与全部清晰度。
                let hasVideo = false;
                try { hasVideo = !!document.querySelector('video'); } catch (_) {}
                if (!hasVideo) return 0;
            }
            if (!this.pageQualityParent) this.pageQualityParent = new Map();
            const parent = related[0] || '';
            const parentDur = parent ? (this.getKnownDuration(parent) || 0) : 0;
            const haveBuckets = new Set();
            related.forEach(u => {
                const v = this.detectedVideos.get(u) || {};
                const b = Utils.qualityBucket({ label: this.resolveMediaResolution(u, v.title || '') });
                if (b) haveBuckets.add(b);
            });
            let added = 0;
            list.forEach(q => {
                if (!q || !q.url) return;
                const qb = Utils.qualityBucket(q);
                if (!qb || haveBuckets.has(qb)) return;
                if (this.detectedVideos.has(q.url)) return;
                this.rememberResolutionForUrl(q.url, q.label);
                if (parentDur > 0) this.rememberDurationForUrl(q.url, parentDur);
                if (parent) this.pageQualityParent.set(q.url, parent);
                haveBuckets.add(qb);
                this.addDetectedVideo(q.url, 'm3u8');
                added++;
            });
            if (added) { try { this.updateFloatingMeta(); } catch (_) {} }
            return added;
        }

        // 按视频在网页中的上下位置排序：网页上靠上的排前面，靠下的排后面。
        // 先按 URL 直接匹配 <video>；网页用 hls.js 等 MSE 播放时 <video> 的 src 是 blob:，URL 匹配不上，
        // 这时用「时长 + 分辨率」把它和页面里尚未认领的 <video> 对上再排序；都对不上的按发现顺序排在最后。
        getOrderedDetectedList() {
            const summary = new Map();
            try { this.collectDetectedMediaSummary().forEach(it => summary.set(it.url, it)); } catch (_) {}
            const norm = raw => { try { return new URL(String(raw), location.href).href; } catch (_) { return String(raw || ''); } };
            const strip = u => String(u || '').split(/[?#]/)[0];
            let domVideos = [];
            try { domVideos = this.collectPageVideos(); } catch (_) { domVideos = []; }
            const rows = [];
            if (this.detectedVideos) {
                this.detectedVideos.forEach((v, url) => {
                    const s = summary.get(url) || {};
                    const title = (v && v.title) || Utils.extractTitle();
                    const nu = norm(url), su = strip(url);
                    let hit = null;
                    for (const d of domVideos) {
                        if (!d.urls.length) continue;
                        if (d.urls.some(u => u === nu || strip(u) === su)) { hit = d; break; }
                    }
                    if (hit) hit.claimed = true;
                    rows.push({
                        url,
                        title,
                        resolution: s.resolution || this.resolveMediaResolution(url, title) || '',
                        duration: Number(s.duration) || this.getKnownDuration(url) || 0,
                        _hit: hit,
                        _seq: rows.length
                    });
                });
            }
            for (const row of rows) {
                if (row._hit) continue;
                const D = Number(row.duration) || 0;
                const R = Utils.normalizeResolutionLabel(row.resolution || '') || row.resolution || '';
                const cands = [];
                for (const d of domVideos) {
                    if (d.claimed) continue;
                    const durMatch = D > 0 && d.duration > 0 && Math.abs(D - d.duration) <= Math.max(2, Math.min(10, D * 0.02));
                    const resMatch = !!(R && d.res && R === d.res);
                    if (D > 0 && d.duration > 0) {
                        if (!durMatch) continue;
                        if (R && d.res && !resMatch) continue;
                        cands.push({ d, score: (resMatch ? 2 : 0) + (1 - Math.abs(D - d.duration) / Math.max(1, D)) });
                    } else if (resMatch) {
                        cands.push({ d, score: 1 });
                    }
                }
                if (!cands.length) continue;
                cands.sort((a, b) => b.score - a.score);
                if (cands.length > 1 && Math.abs(cands[0].score - cands[1].score) < 1e-6) continue;
                row._hit = cands[0].d;
                cands[0].d.claimed = true;
            }
            // 页面画质清单补出来的同一视频的其它清晰度：沿用父条目的页面位置，同一视频内按分辨率从高到低排。
            const grouped = new Set();
            if (this.pageQualityParent && this.pageQualityParent.size) {
                const byUrl = new Map();
                rows.forEach(r => byUrl.set(r.url, r));
                this.pageQualityParent.forEach((parentUrl, qUrl) => {
                    grouped.add(qUrl);
                    grouped.add(parentUrl);
                    const row = byUrl.get(qUrl);
                    const parent = byUrl.get(parentUrl);
                    if (row && !row._hit && parent && parent._hit) row._hit = parent._hit;
                });
            }
            rows.forEach(r => {
                r._sib = r._hit || grouped.has(r.url) ? -(Utils.qualityHeight({ label: r.resolution || '' }) || 0) : 0;
            });
            const far = Number.MAX_SAFE_INTEGER / 2;
            rows.sort((a, b) => {
                const at = a._hit ? a._hit.top : far;
                const bt = b._hit ? b._hit.top : far;
                const ai = a._hit ? a._hit.idx : far;
                const bi = b._hit ? b._hit.idx : far;
                return (at - bt) || (ai - bi) || (a._sib - b._sib) || (a._seq - b._seq);
            });
            let out = rows.map(r => ({ url: r.url, title: r.title, resolution: r.resolution, duration: r.duration }));
            try { out = this.applyDetectQualityFilter(out); } catch (_) {}
            return out;
        }

        updateFloatingMeta() {
            if (!this.floatPlayList) return;
            let list = [];
            try { list = this.getOrderedDetectedList(); } catch (_) { list = []; }
            if (!list.length) {
                this.floatPlayList.style.display = 'none';
                this.floatPlayList.innerHTML = '';
                return;
            }
            const esc = Utils.escapeHTML;
            this.floatPlayList.innerHTML = list.map((it, idx) => {
                const res = Utils.normalizeResolutionLabel(it.resolution || '') || it.resolution || '未知';
                const dur = it.duration > 0 ? Utils.formatDurationClock(it.duration) : '--:--';
                return '<button type="button" class="m3u8-float-play-btn" data-float-play="' + idx + '" title="' + esc((it.title || '播放') + ' · ' + res + ' · ' + dur) + '">'
                    + '<span class="m3u8-fpb-ico">▶</span>'
                    + '<span class="m3u8-fpb-res">' + esc(res) + '</span>'
                    + '<span class="m3u8-fpb-dur">' + esc(dur) + '</span>'
                    + '</button>';
            }).join('');
            this.floatPlayList.style.display = 'flex';
            this.floatPlayList.querySelectorAll('[data-float-play]').forEach(btn => {
                btn.addEventListener('mousedown', (e) => e.stopPropagation());
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const i = Number(btn.dataset.floatPlay);
                    const it = list[i];
                    if (it) this.playDetectedMedia(it.url, it.title, { playlist: list, index: i });
                });
            });
            this.paintFloatingPlayButtons();
        }

        resolveLocalTaskResolution(download) {
            if (!download) return '';
            if (download.resolution) return Utils.normalizeResolutionLabel(download.resolution);
            const known = this.getKnownResolution(download.url);
            if (known) return known;
            return Utils.guessResolutionFromText((download.title || '') + ' ' + (download.url || ''));
        }

        resolveLocalTaskDuration(download) {
            if (!download) return '';
            const raw = Number(download.duration || download.totalDuration || download.total_duration || 0);
            return raw > 0 ? Utils.formatDurationClock(raw) : '';
        }

        resolveBackendTaskResolution(task) {
            if (!task) return '';
            const direct = task.resolution || task.video_resolution || task.quality || task.quality_label || '';
            if (direct) return Utils.normalizeResolutionLabel(direct);
            if (task.height) return Utils.formatResolutionHeight(task.height);
            const known = this.getKnownResolution(task.url);
            if (known) return known;
            return Utils.guessResolutionFromText((task.title || '') + ' ' + (task.file_name || '') + ' ' + (task.url || ''));
        }

        resolveBackendTaskDuration(task) {
            if (!task) return '';
            const raw = Number(task.total_duration || task.duration || task.video_duration || 0);
            return raw > 0 ? Utils.formatDurationClock(raw) : '';
        }

        getLiveVideoResolutionForUrl(url) {
            const target = String(url || '').trim();
            if (!target) return '';
            const norm = raw => { try { return new URL(String(raw), location.href).href; } catch (_) { return String(raw || ''); } };
            const strip = u => String(u || '').split(/[?#]/)[0];
            let fallback = '';
            const videos = Array.from(document.querySelectorAll('video'));
            for (const v of videos) {
                let w = 0, h = 0;
                try { w = Number(v.videoWidth) || 0; h = Number(v.videoHeight) || 0; } catch (_) {}
                if (!(w > 0 && h > 0)) continue;
                const label = Utils.resolutionLabelFromDimensions(w, h);
                if (!label) continue;
                const urls = [];
                try { if (v.currentSrc) urls.push(norm(v.currentSrc)); } catch (_) {}
                try { const raw = v.getAttribute('src'); if (raw) urls.push(norm(raw)); } catch (_) {}
                try { v.querySelectorAll('source[src]').forEach(s => { const raw = s.getAttribute('src'); if (raw) urls.push(norm(raw)); }); } catch (_) {}
                if (urls.some(u => u === target || strip(u) === strip(target))) return label;
                if (!fallback) fallback = label;
            }
            if (fallback && this.detectedVideos && this.detectedVideos.size === 1 && this.detectedVideos.has(target)) return fallback;
            return '';
        }
        captureLiveVideoResolution() {
            let changed = false;
            let soleLabel = '';
            let soleDuration = 0;
            const norm = raw => { try { return new URL(String(raw), location.href).href; } catch (_) { return ''; } };
            const strip = u => String(u || '').split(/[?#]/)[0];
            const remember = (u, l) => {
                const key = String(u || '').trim();
                if (!key || !/^https?:\/\//i.test(key)) return;
                if (this.getKnownResolution(key)) return;
                const label = Utils.normalizeResolutionLabel(l || '');
                if (!label) return;
                this.rememberResolutionForUrl(key, label);
                changed = true;
            };
            const rememberDur = (u, sec) => {
                const key = String(u || '').trim();
                if (!key || !(sec > 0)) return;
                if (this.rememberDurationForUrl(key, sec)) changed = true;
                // 同步到检测列表（key 可能是规范化后的绝对地址，需要按路径匹配）
                try {
                    const nu = norm(key), su = strip(key);
                    this.detectedVideos.forEach((item, dUrl) => {
                        if (item && !(Number(item.duration) > 0) && (dUrl === key || norm(dUrl) === nu || strip(dUrl) === su)) {
                            item.duration = sec;
                            changed = true;
                        }
                    });
                } catch (_) {}
            };
            const videos = Array.from(document.querySelectorAll('video'));
            videos.forEach(v => {
                let w = 0, h = 0;
                try { w = Number(v.videoWidth) || 0; h = Number(v.videoHeight) || 0; } catch (_) {}
                const label = (w > 0 && h > 0) ? Utils.resolutionLabelFromDimensions(w, h) : '';
                let dur = 0;
                try { dur = Number(v.duration) || 0; } catch (_) {}
                if (!(dur > 0)) dur = 0;
                if (!label && !dur) return;
                if (label && !soleLabel) soleLabel = label;
                if (dur > 0 && !soleDuration) soleDuration = dur;
                const urls = [];
                try { if (v.currentSrc) urls.push(norm(v.currentSrc)); } catch (_) {}
                try { const raw = v.getAttribute('src'); if (raw) urls.push(norm(raw)); } catch (_) {}
                try { v.querySelectorAll('source[src]').forEach(s => { const raw = s.getAttribute('src'); if (raw) urls.push(norm(raw)); }); } catch (_) {}
                urls.filter(Boolean).forEach(u => {
                    if (label) remember(u, label);
                    if (dur > 0) rememberDur(u, dur);
                });
            });
            if (this.detectedVideos && this.detectedVideos.size === 1) {
                const onlyUrl = Array.from(this.detectedVideos.keys())[0];
                if (soleLabel) remember(onlyUrl, soleLabel);
                if (soleDuration > 0) rememberDur(onlyUrl, soleDuration);
            }
            if (changed) this.refreshResolutionViews();
            return changed;
        }

        refreshResolutionViews() {
            if (this.detectedVideos && this.detectedVideos.size) this.updateVideosList();
            if (this.panel) this.updateDownloads();
            if (this.recordTab === 'backend' && this.backendTasks && this.backendTasks.length) this.renderBackendTasks();
            this.updateFloatingMeta();
        }

        resolveMediaResolution(url, title) {
            const known = this.getKnownResolution(url);
            if (known) return known;
            const live = this.getLiveVideoResolutionForUrl(url);
            if (live) { this.rememberResolutionForUrl(url, live); return live; }
            return Utils.guessResolutionFromText((title || '') + ' ' + (url || ''));
        }

        trackResolutionMeta(url, meta) {
            let changed = false;
            const remember = (u, l) => {
                if (!u || !l) return;
                const label = Utils.normalizeResolutionLabel(l);
                if (!label) return;
                const before = this.getKnownResolution(u);
                this.rememberResolutionForUrl(u, label);
                if (before !== label) changed = true;
            };
            if (meta && meta.resolution) remember(url, meta.resolution);
            if (meta && Array.isArray(meta.variants)) {
                meta.variants.forEach(v => {
                    if (v && v.url) remember(v.url, v.resolution || Utils.resolutionLabelFromDimensions(v.width, v.height) || v.name || '');
                });
            }
            return changed;
        }

        noteVideoStreamInfo(info) {
            if (!info || !Array.isArray(info.streams) || !info.streams.length) return;
            let changed = false;
            const remember = (u, l) => {
                if (!u || !l) return;
                const label = Utils.normalizeResolutionLabel(l);
                if (!label) return;
                const before = this.getKnownResolution(u);
                this.rememberResolutionForUrl(u, label);
                if (before !== label) changed = true;
            };
            info.streams.forEach(s => remember(s.url, s.label));
            const top = info.streams[0];
            if (info.sourceUrl && top && top.label) remember(info.sourceUrl, top.label);
            const dur = Number(info.duration) || 0;
            if (dur > 0) {
                if (this.rememberDurationForUrl(info.sourceUrl, dur)) changed = true;
                info.streams.forEach(s => { if (s && s.url && this.rememberDurationForUrl(s.url, dur)) changed = true; });
            }
            if (!changed) return;
            if (this.detectedVideos && this.detectedVideos.size) this.updateVideosList();
            if (this.recordTab === 'backend' && this.backendTasks && this.backendTasks.length) this.renderBackendTasks();
            if (this.panel) this.updateDownloads();
            this.updateFloatingMeta();
        }

        async probeBackendTaskResolutions() {
            if (!this.backendConnected) return;
            if (!this._resProbeTried) this._resProbeTried = new Set();
            const pending = [];
            (this.backendTasks || []).forEach(t => {
                if (this.resolveBackendTaskResolution(t)) return;
                const url = String((t && t.url) || '').trim();
                if (!/^https?:\/\//i.test(url) || !/\.m3u8?(?:$|[?#])/i.test(url)) return;
                if (this._resProbeTried.has(url) || pending.some(p => p.url === url) || pending.length >= 12) return;
                const ref = String((t && (t.referer || t.referrer)) || '').trim();
                let origin = String((t && t.origin) || '').trim();
                if (!origin && ref) { try { origin = new URL(ref).origin; } catch (_) {} }
                const headers = {};
                if (ref) headers.Referer = ref;
                if (origin) headers.Origin = origin;
                pending.push({ url, headers });
            });
            for (const item of pending) {
                this._resProbeTried.add(item.url);
                try {
                    const meta = await Utils.probeM3u8(item.url, 8000, item.headers);
                    const changed = this.trackResolutionMeta(item.url, meta);
                    if (changed) {
                        if (this.recordTab === 'backend') this.renderBackendTasks();
                        if (this.detectedVideos && this.detectedVideos.size) this.updateVideosList();
                    }
                } catch (_) {}
            }
        }

        async probeDetectedMediaResolutions() {
            if (!this.detectedVideos || !this.detectedVideos.size) return;
            if (!this._mediaProbeTried) this._mediaProbeTried = new Set();
            const pending = [];
            for (const [url, video] of this.detectedVideos.entries()) {
                const hasRes = !!this.getKnownResolution(url);
                const hasDur = this.getKnownDuration(url) > 0;
                if (hasRes && hasDur) continue;
                if (this._mediaProbeTried.has(url)) continue;
                if (!/^https?:\/\//i.test(url)) continue;
                // 普通地址要求 .m3u8 后缀；由响应内容确认是 #EXTM3U 清单的地址（可能没有后缀）也允许探测时长/清晰度
                if (!(video && video.manifest === true) && !/\.m3u8?(?:$|[?#])/i.test(url)) continue;
                pending.push({ url, title: (video && video.title) || '' });
                if (pending.length >= 6) break;
            }
            let anyChanged = false;
            for (const item of pending) {
                this._mediaProbeTried.add(item.url);
                try {
                    const meta = await Utils.probeM3u8(item.url, 8000);
                    let changed = this.trackResolutionMeta(item.url, meta);
                    let dur = meta && Number(meta.duration) > 0 ? Number(meta.duration) : 0;
                    // 主播放列表（多清晰度）本身不含时长：探测最高清晰度子播放列表的时长
                    if (!(dur > 0) && meta && Array.isArray(meta.variants) && meta.variants.length) {
                        const best = meta.variants.slice().sort((a, b) =>
                            (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
                        if (best && best.url) {
                            try {
                                const vm = await Utils.probeM3u8(best.url, 6000);
                                if (vm && Number(vm.duration) > 0) dur = Number(vm.duration);
                            } catch (_) {}
                        }
                    }
                    if (dur > 0 && this.rememberDurationForUrl(item.url, dur)) changed = true;
                    if (!changed && !(meta && meta.resolution)) {
                        const guess = Utils.guessResolutionFromText((item.title || '') + ' ' + item.url);
                        if (guess && !this.getKnownResolution(item.url)) {
                            this.rememberResolutionForUrl(item.url, guess);
                            changed = true;
                        }
                    }
                    if (changed) anyChanged = true;
                } catch (_) {}
            }
            if (anyChanged) {
                if (this.detectedVideos.size) this.updateVideosList();
                this.updateFloatingMeta();
            }
        }

        getVisibleDownloads() {
            if (!this.downloadManager) return [];
            const q = this.taskSearchQuery || '';
            return this.downloadManager.getDownloads().filter(d => this.recordFilterMatchesLocal(d) && (!q || `${d.title || ''} ${d.url || ''} ${d.status || ''} ${d.error || ''} ${this.localAuthorLabel(d)}`.toLowerCase().includes(q)));
        }

        updateDownloads() {
            if (!this.downloadManager) return;
            try {
                this.downloadManager.getDownloads().forEach(d => {
                    if (d && !d.resolution) {
                        const res = this.resolveLocalTaskResolution(d);
                        if (res) {
                            d.resolution = res;
                            this.downloadManager.persistTask(d).catch(() => {});
                        }
                    }
                });
            } catch (_) {}
            const list = this.panel.querySelector('#m3u8-downloads-list');
            const count = this.panel.querySelector('#m3u8-download-count');
            const tools = this.panel.querySelector('#m3u8-local-tools');
            const allDownloads = this.downloadManager.getDownloads();
            count.textContent = allDownloads.length;
            if (tools) tools.style.display = allDownloads.length ? '' : 'none';
            this.updateSummary();
            const validIds = new Set(allDownloads.map(d => d.id));
            [...this.selectedTaskIds].forEach(id => { if (!validIds.has(id)) this.selectedTaskIds.delete(id); });
            const q = this.taskSearchQuery || '';
            const statusRank = d => ['preparing','downloading','merging'].includes(d.status) ? 0 : d.status === 'paused' ? 1 : ['error','cancelled'].includes(d.status) ? 2 : 3;
            const sortDownloads = arr => arr.slice().sort((a, b) => {
                const rank = statusRank(a) - statusRank(b);
                if (rank) return rank;
                const ta = Number(a.createdAt) || 0, tb = Number(b.createdAt) || 0;
                return statusRank(a) === 3 ? ta - tb : tb - ta;
            });
            const filter = this.recordFilter || 'all';
            const downloads = sortDownloads(allDownloads.filter(d => this.recordFilterMatchesLocal(d, filter) && (!q || `${d.title || ''} ${d.url || ''} ${d.status || ''} ${d.error || ''} ${this.localAuthorLabel(d)}`.toLowerCase().includes(q))));
            list.innerHTML = '';
            if (!downloads.length) {
                const emptyTitle = q ? '没有匹配的下载记录' : (filter === 'folded' ? '暂无可折叠的本地下载记录' : (filter === 'all' ? '还没有本地下载记录' : '当前筛选下没有本地下载记录'));
                const emptySub = q ? '试试其他关键词' : (filter === 'all' ? '在媒体卡片点击“下载到本地”' : (filter === 'folded' ? '有本地下载记录时会按作者折叠显示' : '切换其他筛选条件查看'));
                list.innerHTML = `<div class="m3u8-empty compact"><span>⇩</span><strong>${emptyTitle}</strong><small>${emptySub}</small></div>`;
                this.updateSelectedActionState();
                return;
            }

            const statusMap = {
                preparing: { color: '#fbbf24', text: '准备中' },
                downloading: { color: '#818cf8', text: '下载中' },
                paused: { color: '#f59e0b', text: '已暂停' },
                merging: { color: '#38bdf8', text: '合并中' },
                completed: { color: '#34d399', text: '已完成' },
                error: { color: '#f87171', text: '失败' },
                cancelled: { color: '#94a3b8', text: '已取消' }
            };
            const groupMap = new Map();
            downloads.forEach(d => {
                const author = this.localAuthorLabel(d);
                if (!groupMap.has(author)) groupMap.set(author, { author, items: [] });
                groupMap.get(author).items.push(d);
            });
            const groups = Array.from(groupMap.values());
            const groupRank = g => Math.min(...g.items.map(d => statusRank(d)));
            groups.sort((a, b) => {
                const rank = groupRank(a) - groupRank(b);
                if (rank) return rank;
                const ta = Math.max(...a.items.map(d => Number(d.createdAt) || 0));
                const tb = Math.max(...b.items.map(d => Number(d.createdAt) || 0));
                return tb - ta;
            });

            const cardHtml = d => {
                const status = statusMap[d.status] || statusMap.preparing;
                const resLabel = this.resolveLocalTaskResolution(d);
                const resBadge = resLabel ? `<span class="m3u8-res-badge">${Utils.escapeHTML(resLabel)}</span>` : '';
                const durLabel = this.resolveLocalTaskDuration(d);
                const durBadge = durLabel ? `<span class="m3u8-dur-badge">⏱ ${Utils.escapeHTML(durLabel)}</span>` : '';
                const isFinished = ['completed', 'error', 'cancelled'].includes(d.status);
                const pct = Math.max(0, Math.min(100, Number(d.progress) || 0));
                const dateText = new Date(d.createdAt || d.startTime || Date.now()).toLocaleString();
                let infoText = '';
                if (d.status === 'downloading') {
                    const totalSizeDisplay = d.estimatedTotalSize > 0 ? ` / 约${Utils.formatSize(d.estimatedTotalSize)}` : '';
                    const etaDisplay = d.remainingTime > 0 ? ` · 剩余${Utils.formatTime(d.remainingTime)}` : '';
                    infoText = `${Utils.formatSize(d.size)}${totalSizeDisplay} · ${Utils.formatSize(d.speed)}/s${etaDisplay}`;
                } else if (d.status === 'completed') {
                    infoText = `大小 ${Utils.formatSize(d.size)}`;
                } else if (d.status === 'paused') {
                    infoText = `已下载 ${Utils.formatSize(d.size)}`;
                } else if (d.status === 'merging') {
                    infoText = `已下载 ${Utils.formatSize(d.size)}`;
                }
                const progressHtml = (d.status === 'downloading' || d.status === 'paused' || d.status === 'merging') ? `
                    <div class="m3u8-progress">
                        <div class="m3u8-progress-track"><div class="m3u8-progress-fill" style="width:${pct}%"></div></div>
                        <div class="m3u8-progress-info"><span>${d.downloadedCount || 0}/${d.totalSegments || 0} 分片</span><b>${pct.toFixed(1)}%</b></div>
                    </div>` : '';
                const audioNote = d.audioUrl ? `<div class="m3u8-task-note">检测到独立音轨${d.audioStatus === 'completed' ? ' · 已另存为 audio.ts' : ''}</div>` : '';
                const audioErr = d.audioError ? `<div class="m3u8-task-note warn">音轨提示：${Utils.escapeHTML(d.audioError)}</div>` : '';
                const errorNote = d.status === 'error' ? `<div class="m3u8-task-note err">${Utils.escapeHTML(d.error || '')}</div>` : '';
                const canCancel = ['preparing', 'downloading', 'paused', 'merging'].includes(d.status);
                const isCompleted = d.status === 'completed';
                const hasLocalHandle = !!(d.saveHandle || d.fileHandle);
                const actions = [
                    d.status === 'downloading' ? `<button class="m3u8-pause-btn" data-id="${d.id}" type="button">暂停</button>` : '',
                    d.status === 'paused' ? `<button class="m3u8-resume-btn" data-id="${d.id}" type="button">继续</button>` : '',
                    canCancel ? `<button class="m3u8-cancel-btn" data-id="${d.id}" type="button">取消</button>` : '',
                    isCompleted ? `<button class="m3u8-play-local-btn m3u8-play-btn" data-id="${d.id}" type="button" title="${hasLocalHandle ? '播放已下载的视频' : '选择已下载文件并播放'}">播放</button>` : '',
                    isCompleted ? `<button class="m3u8-open-local-dir-btn m3u8-open-dir-btn" data-id="${d.id}" type="button" title="打开保存文件所在目录">打开目录</button>` : '',
                    isFinished ? `<button class="m3u8-delete-btn" data-id="${d.id}" type="button">删除</button>` : ''
                ].filter(Boolean).join('');
                return `
                    <div class="m3u8-task-card" data-task-id="${d.id}">
                        <div class="m3u8-task-head">
                            <input class="m3u8-task-select" type="checkbox" data-id="${d.id}" ${this.selectedTaskIds.has(d.id) ? 'checked' : ''} aria-label="选择此下载记录">
                            <div class="m3u8-task-main">
                                <div class="m3u8-task-title" title="${Utils.escapeHTML(d.title || '')}">${Utils.escapeHTML(d.title || '未命名')}</div>
                                <div class="m3u8-task-meta">
                                    <span class="m3u8-status-pill" style="color:${status.color};"><i></i>${status.text}</span>
                                    ${resBadge}${durBadge}
                                    ${infoText ? `<span>${Utils.escapeHTML(infoText)}</span>` : ''}
                                    <span class="m3u8-task-date">${Utils.escapeHTML(dateText)}</span>
                                </div>
                            </div>
                        </div>
                        ${progressHtml}
                        ${audioNote}${audioErr}${errorNote}
                        <div class="m3u8-task-actions">${actions}</div>
                    </div>`;
            };

            if (filter === 'folded') {
                list.innerHTML = groups.map(g => {
                    const open = this.localExpandedAuthors.has(g.author);
                    const latest = g.items.slice().sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))[0] || g.items[0];
                    const latestStatus = statusMap[latest.status] || statusMap.preparing;
                    const latestPct = Math.round(Number(latest.progress) || 0);
                    const latestState = latestStatus.text + (latest.status === 'downloading' ? ' ' + latestPct + '%' : '');
                    const latestTime = new Date(latest.createdAt || latest.startTime || Date.now()).toLocaleString();
                    const latestResolution = this.resolveLocalTaskResolution(latest);
                    const latestResBadge = latestResolution ? `<span class="m3u8-res-badge">${Utils.escapeHTML(latestResolution)}</span>` : '';
                    const latestDuration = this.resolveLocalTaskDuration(latest);
                    const latestDurBadge = latestDuration ? `<span class="m3u8-dur-badge">⏱ ${Utils.escapeHTML(latestDuration)}</span>` : '';
                    const selectedCount = g.items.filter(d => this.selectedTaskIds.has(d.id)).length;
                    const groupChecked = selectedCount === g.items.length;
                    const groupPartial = selectedCount > 0 && !groupChecked;
                    return `<div class="m3u8-fold-group${open ? ' open' : ''}" data-local-author-group="${Utils.escapeHTML(g.author)}">
                        <div class="m3u8-fold-head" data-local-group-toggle="${Utils.escapeHTML(g.author)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
                            <span class="m3u8-fold-arrow">▸</span>
                            <input class="m3u8-fold-select" type="checkbox" data-local-fold-select="${Utils.escapeHTML(g.author)}" ${groupChecked ? 'checked' : ''} aria-label="勾选此作者的全部下载记录" title="勾选/取消整个分组">
                            <span class="m3u8-fold-name">👤 ${Utils.escapeHTML(g.author)}</span>
                            <span class="m3u8-fold-latest"><span class="m3u8-fold-tag">最近下载</span><b title="${Utils.escapeHTML(latest.title || '')}">${Utils.escapeHTML(latest.title || '未命名')}</b><span class="m3u8-status-pill" style="color:${latestStatus.color};"><i></i>${Utils.escapeHTML(latestState)}</span>${latestResBadge}${latestDurBadge}<span class="m3u8-fold-time">${Utils.escapeHTML(latestTime)}</span></span>
                            <span class="m3u8-fold-count">${groupPartial ? '已选 ' + selectedCount + '/' : ''}共 ${g.items.length} 条</span>
                        </div>
                        <div class="m3u8-fold-body"${open ? '' : ' hidden'}>${g.items.map(cardHtml).join('')}</div>
                    </div>`;
                }).join('');
            } else {
                const flat = downloads.slice().sort((a, b) => (Number(b.createdAt || b.startTime) || 0) - (Number(a.createdAt || a.startTime) || 0));
                list.innerHTML = flat.map(cardHtml).join('');
            }

            list.querySelectorAll('[data-local-group-toggle]').forEach(head => {
                const toggle = () => {
                    const author = String(head.getAttribute('data-local-group-toggle') || '');
                    if (!author) return;
                    if (this.localExpandedAuthors.has(author)) this.localExpandedAuthors.delete(author);
                    else this.localExpandedAuthors.add(author);
                    this.updateDownloads();
                };
                head.addEventListener('click', toggle);
                head.addEventListener('keydown', e => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
                });
            });
            list.querySelectorAll('[data-local-fold-select]').forEach(box => {
                box.addEventListener('click', e => { e.stopPropagation(); });
                box.addEventListener('change', e => {
                    e.stopPropagation();
                    const author = String(box.getAttribute('data-local-fold-select') || '');
                    const group = (groups || []).find(g => g.author === author);
                    if (!group) return;
                    group.items.forEach(d => {
                        if (e.target.checked) this.selectedTaskIds.add(d.id);
                        else this.selectedTaskIds.delete(d.id);
                    });
                    this.updateDownloads();
                });
            });
            list.querySelectorAll('.m3u8-task-select').forEach(box => box.onchange = (e) => {
                if (e.target.checked) this.selectedTaskIds.add(e.target.dataset.id);
                else this.selectedTaskIds.delete(e.target.dataset.id);
                this.updateSelectedActionState();
            });
            list.querySelectorAll('.m3u8-pause-btn').forEach(btn => btn.onclick = (e) => this.downloadManager.pauseDownload(e.currentTarget.dataset.id));
            list.querySelectorAll('.m3u8-resume-btn').forEach(btn => btn.onclick = (e) => {
                const d = this.downloadManager.downloads.get(e.currentTarget.dataset.id);
                if (d && !d.videoSegments) this.downloadManager.resumeRestoredDownload(e.currentTarget.dataset.id);
                else this.downloadManager.resumeDownload(e.currentTarget.dataset.id);
            });
            list.querySelectorAll('.m3u8-cancel-btn').forEach(btn => btn.onclick = (e) => this.downloadManager.cancelDownload(e.currentTarget.dataset.id));
            list.querySelectorAll('.m3u8-play-local-btn').forEach(btn => btn.onclick = (e) => this.playLocalTask(e.currentTarget.dataset.id));
            list.querySelectorAll('.m3u8-open-local-dir-btn').forEach(btn => btn.onclick = (e) => this.openLocalFolder(e.currentTarget.dataset.id));
            list.querySelectorAll('.m3u8-delete-btn').forEach(btn => btn.onclick = (e) => this.downloadManager.deleteDownload(e.currentTarget.dataset.id));
            this.updateSummary();
            this.updateSelectedActionState();
            this.syncFloatingButtonVisibility();
        }

        updateSelectedActionState() {
            const selectAllBtn = this.panel?.querySelector('#m3u8-select-all');
            const batchBtn = this.panel?.querySelector('#m3u8-delete-selected');
            const visible = this.getVisibleDownloads();
            const allSelected = visible.length > 0 && visible.every(d => this.selectedTaskIds.has(d.id));
            if (selectAllBtn) {
                selectAllBtn.textContent = allSelected ? '取消全选' : '全选';
                selectAllBtn.disabled = visible.length === 0;
                selectAllBtn.classList.toggle('is-active', allSelected);
                selectAllBtn.setAttribute('aria-pressed', allSelected ? 'true' : 'false');
            }
            if (!batchBtn) return;
            const n = this.selectedTaskIds.size;
            batchBtn.disabled = n === 0;
            batchBtn.textContent = n ? `批量清理 (${n})` : '批量清理';
        }

        showToast(message, duration = 2000) {
            const toast = document.createElement('div');
            toast.style.cssText = `position: fixed; bottom: 20px; left: 50%; transform: translateX(-50%); background: rgba(0,0,0,0.8); color: white; padding: 12px 24px; border-radius: 8px; font-size: 14px; z-index: 2147483648;`;
            toast.textContent = message;
            document.body.appendChild(toast);
            setTimeout(() => toast.remove(), duration);
        }
    }

    // ==================== 视频嗅探器 ====================
    // 嗅探规则参考 cat-catch：保留原有的 XHR / fetch / <video> 嗅探，并补充：
    //  - 页面内联脚本里的 m3u8 链接（含 https:\/\/ 转义写法）
    //  - XHR / fetch 响应内容识别：#EXTM3U 清单（地址可以没有 .m3u8 后缀）、JSON 里的清晰度地址、纯 URL 响应
    //  - Resource Timing 里已经发生过的资源请求（补上钩子生效前/Worker 里发出的请求）
    //  - <video> 下的 <source> 子节点
    class VideoSniffer {
        constructor(ui) {
            this.ui = ui;
            this.detectedUrls = new Set();
            this._scannedScripts = new WeakMap();
            this._perfIdx = 0;
            this._perfNames = new Set();
            this.interceptXHR();
            this.interceptFetch();
            setInterval(() => {
                try { this.scanVideos(); } catch (_) {}
                try { this.scanPerformanceResources(); } catch (_) {}
                try { this.scanInlineScripts(); } catch (_) {}
                if (this.ui && typeof this.ui.captureLiveVideoResolution === 'function') this.ui.captureLiveVideoResolution();
                if (this.ui && typeof this.ui.ingestPageQualityStreams === 'function') this.ui.ingestPageQualityStreams();
            }, 2000);
        }

        isM3u8Url(url) {
            const s = String(url || '');
            return !/\.js(?:$|[?#])/i.test(s) && /\.m3u8?(?:$|[?#])/i.test(s);
        }

        // 上报一个嗅探到的 HLS 地址；opts.manifest=true 表示响应内容确认是 #EXTM3U 清单（地址可以没有 .m3u8 后缀）。
        report(url, opts) {
            let abs = String(url || '').trim();
            if (!abs) return;
            if (abs.indexOf('\\/') >= 0) abs = abs.replace(/\\\//g, '/');
            try { abs = new URL(abs, window.location.href).href; } catch (_) { return; }
            if (!/^https?:\/\//i.test(abs)) return;
            if (!this.isM3u8Url(abs) && !(opts && opts.manifest)) return;
            if (this.detectedUrls.has(abs)) return;
            this.detectedUrls.add(abs);
            try { this.ui.addDetectedVideo(abs, 'm3u8', opts && opts.manifest ? { manifest: true } : null); } catch (_) {}
        }

        // 从一段文本里提取 m3u8 地址（绝对地址 / 协议相对地址 / 带引号且带路径的相对地址；兼容 https:\/\/ 转义写法）。
        collectM3u8FromText(text, baseUrl, out) {
            const src0 = String(text || '');
            const found = out || [];
            if (!src0 || src0.length > 2 * 1024 * 1024) return found;
            if (src0.indexOf('.m3u') < 0 && src0.indexOf('.M3U') < 0) return found;
            const src = src0.indexOf('\\/') >= 0 ? src0.replace(/\\\//g, '/') : src0;
            const base = baseUrl || window.location.href;
            const add = (raw) => {
                let u = String(raw || '').trim().replace(/^["']|["']$/g, '');
                if (!u || !/\.m3u8?(?:$|[?#])/i.test(u)) return;
                try { u = new URL(u, base).href; } catch (_) { return; }
                if (!/^https?:\/\//i.test(u)) return;
                if (found.indexOf(u) < 0 && found.length < 80) found.push(u);
            };
            let m;
            const absRe = /(?:https?:)?\/\/[^\s"'`<>(){}]+?\.m3u8?(?:\?[^\s"'`<>(){}]*)?/gi;
            while ((m = absRe.exec(src))) add(m[0]);
            const relRe = /["']([^"'\s<>]+\.m3u8?(?:\?[^"'\s<>]*)?)["']/gi;
            while ((m = relRe.exec(src))) {
                const v = m[1];
                // 只认带路径的相对地址（cat-catch 同款过滤）；不带 '/' 的只是文件名/代码里的字符串，跳过
                if (v.indexOf('/') < 0) continue;
                if (/^https?:\/\//i.test(v) || v.indexOf('//') === 0) continue;
                add(v);
            }
            return found;
        }

        // 递归遍历 JSON 对象，收集其中像 m3u8 地址的字符串值。
        collectM3u8FromJson(obj, baseUrl, out, depth) {
            const list = out || [];
            const d = depth || 0;
            if (obj === null || obj === undefined || d > 8 || list.length >= 60) return list;
            if (typeof obj === 'string') {
                if (obj.length > 0 && obj.length < 4096 && obj.indexOf('.m3u') >= 0) this.collectM3u8FromText(obj, baseUrl, list);
                return list;
            }
            if (typeof obj !== 'object') return list;
            if (Array.isArray(obj)) {
                for (let i = 0; i < obj.length && i < 200 && list.length < 60; i++) this.collectM3u8FromJson(obj[i], baseUrl, list, d + 1);
                return list;
            }
            let keys = [];
            try { keys = Object.keys(obj); } catch (_) { keys = []; }
            for (const k of keys) {
                if (list.length >= 60) break;
                let v = null;
                try { v = obj[k]; } catch (_) { v = null; }
                if (v && typeof v === 'object') this.collectM3u8FromJson(v, baseUrl, list, d + 1);
                else if (typeof v === 'string') this.collectM3u8FromJson(v, baseUrl, list, d + 1);
            }
            return list;
        }

        reportList(list) {
            (Array.isArray(list) ? list : []).forEach(u => { try { this.report(u); } catch (_) {} });
        }

        // 检查响应文本：HLS 清单 / JSON 里的 m3u8 地址 / 纯文本里的 m3u8 地址 / 返回值本身就是一个 URL。
        inspectResponseText(text, baseUrl) {
            if (typeof text !== 'string' || !text) return;
            const trimmed = text.replace(/^\uFEFF/, '').trimStart();
            if (!trimmed) return;
            if (/^#EXTM3U/i.test(trimmed)) { this.report(baseUrl, { manifest: true }); return; }
            if (trimmed.length > 1500000) return;
            const head = trimmed.charAt(0);
            if (head === '{' || head === '[') {
                try {
                    const json = JSON.parse(trimmed);
                    this.reportList(this.collectM3u8FromJson(json, baseUrl, [], 0));
                    return;
                } catch (_) {}
            }
            if (trimmed.length <= 2048 && !/\s/.test(trimmed) && /\.m3u8?(?:$|[?#])/i.test(trimmed)) {
                this.report(trimmed, { manifest: true });
                return;
            }
            if (trimmed.indexOf('.m3u') >= 0 || trimmed.indexOf('.M3U') >= 0) {
                this.reportList(this.collectM3u8FromText(trimmed, baseUrl));
            }
        }

        scanVideos() {
            document.querySelectorAll('video').forEach(v => {
                const urls = [];
                try { if (v.currentSrc) urls.push(v.currentSrc); } catch (_) {}
                try { const raw = v.src; if (raw) urls.push(raw); } catch (_) {}
                try { const raw = v.getAttribute('src'); if (raw) urls.push(raw); } catch (_) {}
                try { v.querySelectorAll('source[src]').forEach(s => { const raw = s.getAttribute('src'); if (raw) urls.push(raw); }); } catch (_) {}
                urls.forEach(u => { if (u && this.isM3u8Url(u)) this.report(u); });
            });
        }

        scanPerformanceResources() {
            if (typeof performance === 'undefined' || !performance || typeof performance.getEntriesByType !== 'function') return;
            const list = performance.getEntriesByType('resource');
            if (!list || !list.length) return;
            let i = Math.min(this._perfIdx, list.length);
            for (; i < list.length; i++) {
                const name = list[i] && list[i].name;
                if (!name || this._perfNames.has(name)) continue;
                this._perfNames.add(name);
                if (this.isM3u8Url(name)) this.report(name);
            }
            this._perfIdx = list.length;
            if (this._perfNames.size > 3000) this._perfNames.clear();
        }

        scanInlineScripts() {
            const scripts = document.querySelectorAll('script:not([src])');
            for (const sc of scripts) {
                const text = sc.textContent || '';
                if (!text || text.length < 16) continue;
                if (this._scannedScripts.get(sc) === text.length) continue;
                this._scannedScripts.set(sc, text.length);
                if (text.indexOf('.m3u8') < 0 && text.indexOf('.M3U8') < 0) continue;
                this.reportList(this.collectM3u8FromText(text, window.location.href));
            }
        }

        interceptXHR() {
            const self = this;
            const origOpen = XMLHttpRequest.prototype.open;
            const origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function(method, url) {
                try { this._m3u8ReqUrl = typeof url === 'string' ? url : String(url || ''); } catch (_) {}
                return origOpen.apply(this, arguments);
            };
            XMLHttpRequest.prototype.send = function() {
                try {
                    this.addEventListener('load', () => { try { self.onXhrLoad(this); } catch (_) {} });
                } catch (_) {}
                return origSend.apply(this, arguments);
            };
        }

        onXhrLoad(xhr) {
            if (!xhr) return;
            let reqUrl = '';
            try { reqUrl = typeof xhr._m3u8ReqUrl === 'string' ? xhr._m3u8ReqUrl : ''; } catch (_) {}
            let resUrl = '';
            try { resUrl = xhr.responseURL || ''; } catch (_) {}
            let absReq = '';
            try { absReq = reqUrl ? new URL(reqUrl, window.location.href).href : ''; } catch (_) {}
            const absRes = resUrl || absReq;
            if (absReq && this.isM3u8Url(absReq)) this.report(absReq);
            if (resUrl && resUrl !== absReq && this.isM3u8Url(resUrl)) this.report(resUrl);
            let resp = null;
            try { resp = xhr.response; } catch (_) {}
            if (resp && typeof resp === 'object' && !(resp instanceof ArrayBuffer) && !(typeof Blob !== 'undefined' && resp instanceof Blob)) {
                try { this.reportList(this.collectM3u8FromJson(resp, absRes, [], 0)); } catch (_) {}
            }
            let text = '';
            try { if (typeof xhr.responseText === 'string') text = xhr.responseText; } catch (_) { text = ''; }
            if (!text && typeof resp === 'string') text = resp;
            if (text && text.length <= 2000000) {
                let ct = '';
                try { ct = String(xhr.getResponseHeader('content-type') || '').toLowerCase(); } catch (_) { ct = ''; }
                if (!ct || /json|text\/|xml|javascript|mpegurl|m3u|octet-stream/.test(ct)) this.inspectResponseText(text, absRes);
            }
        }

        interceptFetch() {
            const origFetch = window.fetch;
            if (typeof origFetch !== 'function') return;
            window.fetch = async (...args) => {
                const rawUrl = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url);
                let url = '';
                try { url = rawUrl ? new URL(rawUrl, window.location.href).href : ''; } catch (_) {}
                if (url && this.isM3u8Url(url)) this.report(url);
                const response = await origFetch.apply(window, args);
                try { this.inspectFetchResponse(response, url); } catch (_) {}
                return response;
            };
        }

        // fetch 响应内容嗅探（读取 clone 的前 512KB，避免把正在播放的媒体流读进内存）。
        inspectFetchResponse(response, requestUrl) {
            if (!response) return;
            let finalUrl = '';
            try { finalUrl = response.url || requestUrl || ''; } catch (_) {}
            if (finalUrl && this.isM3u8Url(finalUrl)) this.report(finalUrl);
            if (typeof response.clone !== 'function') return;
            let ct = '';
            try { ct = String(response.headers.get('content-type') || '').toLowerCase(); } catch (_) { ct = ''; }
            if (ct && !/json|mpegurl|m3u|text\/plain|xml|octet-stream/.test(ct)) return;
            try {
                const cl = Number(response.headers.get('content-length') || 0);
                if (cl > 3 * 1024 * 1024) return;
            } catch (_) {}
            let clone = null;
            try { clone = response.clone(); } catch (_) { return; }
            if (!clone) return;
            const baseUrl = finalUrl || requestUrl;
            const done = (text) => { try { if (text) this.inspectResponseText(text, baseUrl); } catch (_) {} };
            const LIMIT = 512 * 1024;
            try {
                if (clone.body && typeof clone.body.getReader === 'function' && typeof TextDecoder === 'function') {
                    (async () => {
                        let reader = null;
                        try { reader = clone.body.getReader(); } catch (_) { reader = null; }
                        if (!reader) return;
                        const chunks = [];
                        let size = 0;
                        try {
                            while (size < LIMIT) {
                                const step = await reader.read();
                                if (!step || step.done) break;
                                const value = step.value;
                                if (!value) continue;
                                chunks.push(value);
                                size += value.byteLength || 0;
                            }
                        } catch (_) {}
                        try { reader.cancel().catch(() => {}); } catch (_) {}
                        if (!size) return;
                        const merged = new Uint8Array(Math.min(size, LIMIT));
                        let off = 0;
                        for (const c of chunks) {
                            if (off >= merged.length) break;
                            const part = c.byteLength > merged.length - off ? c.subarray(0, merged.length - off) : c;
                            merged.set(part, off);
                            off += part.byteLength;
                        }
                        // 开头有 0 字节的按二进制（媒体流）处理，不做文本分析
                        const probeLen = Math.min(merged.length, 256);
                        for (let i = 0; i < probeLen; i++) { if (merged[i] === 0) return; }
                        let text = '';
                        try { text = new TextDecoder('utf-8').decode(merged); } catch (_) { text = ''; }
                        done(text);
                    })().catch(() => {});
                } else {
                    clone.text().then(t => done(String(t || '').slice(0, LIMIT))).catch(() => {});
                }
            } catch (_) {}
        }
    }

    // ==================== 网页标题匹配角标（首页列表 / 详情页标题旁） ====================
    class PageBadgeManager {
        constructor(ui) {
            this.ui = ui;
            this._entries = new Map();
            this._scanning = false;
            this._timer = null;
            this._scanTimer = null;
            this.observer = null;
            this.init();
        }

        init() {
            this.injectStyles();
            this.scan();
            this._timer = setInterval(() => this.scan(), 1400);
            try {
                const startObs = () => {
                    if (!document.body) return;
                    this.observer = new MutationObserver(() => {
                        if (this._scanning || this._scanTimer) return;
                        this._scanTimer = setTimeout(() => {
                            this._scanTimer = null;
                            this.scan();
                        }, 450);
                    });
                    this.observer.observe(document.body, { childList: true, subtree: true });
                };
                if (document.body) startObs();
                else document.addEventListener('DOMContentLoaded', startObs, { once: true });
            } catch (_) {}
        }

        injectStyles() {
            if (document.getElementById('ark-page-match-style')) return;
            const style = document.createElement('style');
            style.id = 'ark-page-match-style';
            style.textContent = `
                .ark-page-badge-wrap {
                    display:inline-flex !important; align-items:center !important; gap:0.32em !important;
                    vertical-align:middle !important; margin:0 0 0 0.5em !important; line-height:1 !important;
                    white-space:nowrap !important; text-indent:0 !important; letter-spacing:0 !important;
                    font-size:13px !important;
                    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif !important;
                }
                .ark-page-match-badge {
                    all:unset !important; box-sizing:border-box !important; display:inline-flex !important; align-items:center !important;
                    gap:0.32em !important; height:1.72em !important; padding:0 0.68em 0 0 !important; overflow:hidden !important;
                    border:0.08em solid rgba(15,23,42,.14) !important; border-radius:0.46em !important; background:#fff !important;
                    color:#0f172a !important; font-family:inherit !important; font-size:inherit !important; font-weight:750 !important;
                    line-height:1 !important; cursor:pointer !important; user-select:none !important; white-space:nowrap !important;
                    text-decoration:none !important; box-shadow:0 0.08em 0.24em rgba(15,23,42,.12) !important;
                    transition:transform .12s ease,box-shadow .12s ease,border-color .12s ease !important;
                }
                .ark-page-match-badge:hover {
                    transform:translateY(-1px) !important; border-color:rgba(15,23,42,.3) !important;
                    box-shadow:0 0.3em 0.8em rgba(15,23,42,.16) !important;
                }
                .ark-page-match-accent { display:block !important; flex:0 0 0.32em !important; align-self:stretch !important; background:var(--match-color,#22c55e) !important; }
                .ark-page-match-dot { display:block !important; width:0.42em !important; height:0.42em !important; flex:0 0 0.42em !important; border-radius:50% !important; background:var(--match-color,#22c55e) !important; margin-left:0.26em !important; }
                .ark-page-match-name { color:#0f172a !important; font-weight:800 !important; }
                .ark-page-match-word { color:#64748b !important; font-weight:650 !important; }
                .ark-page-match-count { color:#334155 !important; font-weight:800 !important; margin-left:0.08em !important; }
                .ark-page-badge-wrap.ark-page-badge-overlay {
                    position:absolute !important; margin:0 !important; z-index:2 !important;
                }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        isOwnNode(el) {
            return !!(el && el.closest && el.closest('#m3u8-downloader-pro-container, #m3u8-magnet-layer, #m3u8-match-overlay, .ark-page-badge-wrap'));
        }

        isVisible(el) {
            try {
                if (!el || !el.isConnected) return false;
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) return false;
                const st = getComputedStyle(el);
                return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
            } catch (_) { return false; }
        }

        cleanCardTitle(text) {
            let t = String(text || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
            for (let i = 0; i < 2; i += 1) {
                t = t.replace(/^(热门|置顶|精华|推荐|最新|独家|原创|完结|连载|VIP|HOT|NEW|精选|专题)\s*/i, '');
                t = t.replace(/\s*(热门|置顶|精华|推荐|最新|独家|原创|完结|连载|VIP|HOT|NEW)\s*$/i, '');
            }
            return t.trim();
        }

        isNoiseTitle(text) {
            const t = String(text || '').trim();
            if (!t) return true;
            if (/^(首页|首页推荐|热门|最新|最热内容|最新发布|登录|注册|订阅|已订阅|打赏|关注|粉丝|获赞|更多|全部|查看全部|上一页|下一页|加载更多|返回顶部|搜索|分类|标签|热榜|排行|排行榜|推荐|精选|公告|帮助|关于|设置|个人中心|我的主页|作者主页|立即播放|播放|下载|评论|收藏|分享|举报)$/i.test(t)) return true;
            if (/^\d[\d,.\s万kKmM+]*$/.test(t)) return true;
            if (/^\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}/.test(t)) return true;
            if (/^\d+\s*(次播放|播放|评论|粉丝|获赞|点赞|浏览|阅读)$/.test(t)) return true;
            if (/^(作者|粉丝数|获赞数|发布时间|更新时间)[:：]?/.test(t)) return true;
            return false;
        }

        isDetailPage() {
            const p = String(location.pathname || '');
            if (/^\/archives\/\d+/i.test(p)) return true;
            if (/\/(?:video|post|detail|works|work|article|watch|play)\/\d+/i.test(p)) return true;
            if (/^\/\d{4}\/\d{2}\/\d{2}\//.test(p)) return true;
            // JavBus 等站点：/HMN-935、/SSIS-001、/FC2-PPV-123456
            if (/^\/[A-Za-z0-9]{2,12}[-_]?\d{2,8}(?:[-_]\d+)?\/?$/.test(p)) return true;
            if (/^\/(?:[A-Za-z0-9]+[-_])+\d{2,8}\/?$/.test(p)) return true;
            return false;
        }

        getCleanText(el) {
            if (!el) return '';
            if (!el.querySelector || !el.querySelector('.ark-page-badge-wrap')) return el.textContent || '';
            let out = '';
            const walk = node => {
                if (!node) return;
                if (node.nodeType === 3) { out += node.nodeValue || ''; return; }
                if (node.nodeType !== 1) return;
                if (node.classList && node.classList.contains('ark-page-badge-wrap')) return;
                for (let i = 0; i < node.childNodes.length; i += 1) walk(node.childNodes[i]);
            };
            walk(el);
            return out;
        }

        isExcludedTitleContext(el) {
            try {
                return !!(el && el.closest && el.closest('nav,header,footer,aside,.logo,[class*="logo"],[class*="navbar"],[class*="sidebar"],[class*="menu"],[class*="breadcrumb"],[class*="pagination"]'));
            } catch (_) { return false; }
        }

        findDetailTitleElement() {
            const docTitle = String(document.title || '').trim();
            if (!docTitle) return null;
            const knownDetail = this.isDetailPage();
            const docClean = this.cleanCardTitle(docTitle);
            const sels = [
                'h1', 'h2', 'h3', '.alert h3', '.container h3', '.movie-title', '.video-title', '.video-title a',
                '.detail-title', '.video-detail .title', '.article-title', '.post-title', '.entry-title',
                '[class*="video-title"]', '[class*="detail-title"]', '[class*="article-title"]', '[class*="post-title"]'
            ];
            const cands = [];
            const seen = new Set();
            sels.forEach(sel => {
                document.querySelectorAll(sel).forEach(el => {
                    if (seen.has(el) || this.isOwnNode(el) || !this.isVisible(el)) return;
                    seen.add(el);
                    if (this.isExcludedTitleContext(el)) return;
                    // 非详情路径下只认 h1/h2，避免把作者页、列表卡片的 h3 误当成页面主标题。
                    if (!knownDetail && !/^H[12]$/.test(el.tagName)) return;
                    const raw = this.getCleanText(el);
                    if (raw.length > 240) return;
                    const t = this.cleanCardTitle(raw);
                    const minLen = knownDetail ? 4 : 8;
                    if (t.length < minLen || t.length > 170 || this.isNoiseTitle(t)) return;
                    const sim = MediaMatcher.similarity(docTitle, t);
                    const docHas = docClean.includes(t) || t.includes(docClean);
                    if (sim >= (knownDetail ? 0.45 : 0.6) || (t.length >= 6 && docHas)) {
                        cands.push({
                            el,
                            score: sim + (el.tagName === 'H1' ? 0.2 : 0) + (el.tagName === 'H2' ? 0.1 : 0)
                                + (el.className && /title/i.test(String(el.className)) ? 0.1 : 0)
                        });
                    }
                });
            });
            if (!cands.length && knownDetail) {
                document.querySelectorAll('h1,h2,h3').forEach(el => {
                    if (this.isOwnNode(el) || !this.isVisible(el) || this.isExcludedTitleContext(el)) return;
                    const t = this.cleanCardTitle(this.getCleanText(el));
                    if (t.length >= 4 && t.length <= 170 && !this.isNoiseTitle(t)) cands.push({ el, score: 0.1 });
                });
            }
            cands.sort((a, b) => b.score - a.score);
            return cands.length ? cands[0].el : null;
        }

        collectCandidates() {
            const out = [];
            const seen = new Set();
            const add = el => {
                if (!el || seen.has(el)) return;
                seen.add(el);
                if (this.isOwnNode(el) || !this.isVisible(el)) return;
                try {
                    if (el.closest('nav,header,footer,aside,.sidebar,[class*="sidebar"],[class*="menu"],[class*="nav"],[class*="pagination"],[class*="breadcrumb"],[role="tablist"],[role="tab"]')) return;
                } catch (_) {}
                const tag = el.tagName;
                if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'SCRIPT', 'STYLE'].includes(tag)) return;
                const raw = this.getCleanText(el);
                if (raw.length > 240) return;
                const title = this.cleanCardTitle(raw);
                if (title.length < 5 || title.length > 150) return;
                if (this.isNoiseTitle(title)) return;
                const nested = el.querySelectorAll('a,h1,h2,h3,h4,[class*="title"]').length;
                if (nested > 1) return;
                out.push({ el, title });
            };
            const linkSels = [
                'a[href*="/archives/"]', 'a[href*="/video/"]', 'a[href*="/post/"]', 'a[href*="/detail/"]',
                'a[href*="/works/"]', 'a[href*="/work/"]', 'a[href*="/article/"]', 'a[href*="/watch/"]', 'a[href*="/play/"]'
            ];
            document.querySelectorAll(linkSels.join(',')).forEach(add);
            // 优先选作品标题本体（如海角作者页 a > h3.xqbj-list-rows-image-title），徽标追加到标题文字右侧。
            document.querySelectorAll('a[href*="/archives/"] h1, a[href*="/archives/"] h2, a[href*="/archives/"] h3, a[href*="/archives/"] .title, [class*="image-title"], .xqbj-list-rows-image-title').forEach(add);
            document.querySelectorAll('[class*="video-title"], [class*="post-title"], [class*="work-title"], [class*="article-title"], [class*="card-title"], [class*="item-title"], [class*="entry-title"], .title').forEach(add);
            // 通用作品链接：JavBus 首页 /HMN-935 这类无 .title 包裹的卡片标题。
            document.querySelectorAll('a[href]').forEach(a => {
                const href = a.getAttribute('href') || '';
                if (!href || /^(?:javascript:|#|mailto:|tel:)/i.test(href)) return;
                if (/\/(?:author|user|users|member|tag|tags|label|genre|actress|actor|maker|series|studio|search|login|register|category|sort|page|about|contact|privacy|help|faq)\b/i.test(href)) return;
                const text = this.cleanCardTitle(this.getCleanText(a));
                if (text.length < 8 || text.length > 120 || this.isNoiseTitle(text)) return;
                if (!/[A-Za-z]{2,}[-_ ]?\d{2,}|\d{2,}[-_ ]?[A-Za-z]|[\u4e00-\u9fff]{4,}|[\u3040-\u30ff]{4,}/.test(text)) return;
                add(a);
            });
            const filtered = out.filter((item, idx) => {
                const sameTitle = el => this.cleanCardTitle(this.getCleanText(el)) === item.title;
                // 自己包含同标题子元素：若子元素是更具体的标题本体（如 h3、.title 内的 a），保留更具体的那个。
                const hasChildTitle = out.some((other, j) => j !== idx && item.el.contains(other.el) && sameTitle(other.el));
                if (hasChildTitle) {
                    // 外层链接包裹标题本体时丢外层；外层块容器（如 .title）包含链接标题时保留外层，绝对定位更稳定。
                    if (item.el.tagName === 'A') return false;
                    const childNonAnchor = out.some((other, j) => j !== idx && item.el.contains(other.el) && sameTitle(other.el) && other.el.tagName !== 'A');
                    if (childNonAnchor) return false;
                    return true;
                }
                // 被更外层同标题容器包住：若外层不是链接则让位给外层。
                const wrappedByBetter = out.some((other, j) => j !== idx && other.el.contains(item.el) && sameTitle(other.el) && other.el.tagName !== 'A');
                if (wrappedByBetter) return false;
                return true;
            });
            const author = Utils.extractAuthorName();
            return filtered.filter(x => !author || x.title !== author).slice(0, 60);
        }

        isClampedTitle(el) {
            try {
                const cs = getComputedStyle(el);
                const clamp = cs.webkitLineClamp || cs.getPropertyValue('-webkit-line-clamp');
                if (clamp && clamp !== 'none' && clamp !== '0') return true;
                if (cs.display === '-webkit-box' || cs.display === '-webkit-inline-box') return true;
            } catch (_) {}
            return false;
        }

        getLastTextRect(el) {
            if (!el) return null;
            let last = null;
            const walk = node => {
                if (!node) return;
                if (node.nodeType === 3) {
                    if (String(node.nodeValue || '').trim()) {
                        if (!(node.parentElement && node.parentElement.closest('.ark-page-badge-wrap'))) last = node;
                    }
                    return;
                }
                if (node.nodeType !== 1) return;
                if (node.classList && node.classList.contains('ark-page-badge-wrap')) return;
                for (let i = 0; i < node.childNodes.length; i += 1) walk(node.childNodes[i]);
            };
            walk(el);
            if (!last) return null;
            try {
                const text = String(last.nodeValue || '');
                let end = text.length;
                while (end > 0 && /\s/.test(text[end - 1])) end -= 1;
                if (end <= 0) return null;
                const range = document.createRange();
                range.setStart(last, Math.max(0, end - 1));
                range.setEnd(last, end);
                const rects = range.getClientRects();
                const r = rects && rects.length ? rects[rects.length - 1] : range.getBoundingClientRect();
                if (r && r.height > 0) return r;
            } catch (_) {}
            return null;
        }

        positionOverlayWrapper(el, wrap) {
            if (!el || !wrap || !wrap.classList.contains('ark-page-badge-overlay')) return;
            try {
                const cs = getComputedStyle(el);
                if (cs.position === 'static') el.style.position = 'relative';
                const er = el.getBoundingClientRect();
                const tr = this.getLastTextRect(el);
                const wr = wrap.getBoundingClientRect();
                const badgeW = wr.width || 90;
                const badgeH = wr.height || 20;
                const gap = Math.max(6, Math.round((parseFloat(getComputedStyle(wrap).fontSize) || 13) * 0.45));
                const clips = cs.overflow !== 'visible' || cs.overflowX !== 'visible' || cs.overflowY !== 'visible' || this.isClampedTitle(el);
                let left = tr ? (tr.right - er.left + gap) : (el.clientWidth - badgeW - 4);
                let top = tr ? (tr.top - er.top + Math.max(0, (tr.height - badgeH) / 2)) : 2;
                if (clips) {
                    if (left > el.clientWidth - badgeW - 2) left = el.clientWidth - badgeW - 2;
                    if (top > el.clientHeight - badgeH - 1) top = el.clientHeight - badgeH - 1;
                }
                if (left < 0) left = 0;
                if (top < 0) top = 0;
                wrap.style.left = Math.round(left) + 'px';
                wrap.style.top = Math.round(top) + 'px';
            } catch (_) {}
        }

        renderPageBadgeHtml(title, matches) {
            const esc = Utils.escapeHTML;
            const meta = { emby: { label: 'Emby', color: '#3f9e3a' }, ark: { label: 'Ark', color: '#0284c7' } };
            const parts = [];
            ['emby', 'ark'].forEach(id => {
                const items = matches && Array.isArray(matches[id]) ? matches[id] : [];
                if (!items.length) return;
                const m = meta[id];
                const lines = items.slice(0, 6).map(it => it.name || it.id).join('\n') + (items.length > 6 ? '\n…' : '');
                const tail = id === 'ark' ? '点击直接播放 / 右键查看匹配文件' : '点击查看匹配结果 / 右键快捷操作';
                const tip = m.label + ' 匹配 ' + items.length + ' 个已下载项目：\n' + lines + '\n' + tail;
                parts.push('<button type="button" class="ark-page-match-badge ' + id + '" data-match-provider="' + id + '" data-match-title="' + esc(title) + '" title="' + esc(tip) + '" style="--match-color:' + m.color + '">'
                    + '<span class="ark-page-match-accent"></span>'
                    + '<span class="ark-page-match-dot"></span>'
                    + '<span class="ark-page-match-name">' + m.label + '</span>'
                    + '<span class="ark-page-match-word">匹配</span>'
                    + (items.length > 1 ? '<span class="ark-page-match-count">×' + items.length + '</span>' : '')
                    + '</button>');
            });
            return parts.join('');
        }

        upsert(el, title) {
            if (!el || !el.isConnected || !title) return;
            const clean = this.cleanCardTitle(title);
            if (!clean) return;
            this.ui.ensureTitleMatches(title);
            const matches = this.ui.getTitleMatches(title);
            const html = this.renderPageBadgeHtml(title, matches);
            let entry = this._entries.get(el);
            if (!html) {
                if (entry && entry.wrapper) { try { entry.wrapper.remove(); } catch (_) {} }
                this._entries.delete(el);
                return;
            }
            if (!entry || !entry.wrapper || !entry.wrapper.isConnected) {
                const wrap = document.createElement('span');
                wrap.className = 'ark-page-badge-wrap ark-page-badge-overlay';
                wrap.setAttribute('data-ark-match-wrap', '1');
                el.appendChild(wrap);
                entry = { title, wrapper: wrap, html: '' };
                this._entries.set(el, entry);
            }
            // 角标字号按网页标题字号自动缩放（标题越大角标越大）。
            try {
                const titleFont = parseFloat(getComputedStyle(el).fontSize) || 20;
                const badgeFont = Math.max(13, Math.min(22, Math.round(titleFont * 0.6 * 10) / 10));
                entry.wrapper.style.setProperty('font-size', badgeFont + 'px', 'important');
            } catch (_) {}
            if (entry.title !== title) { entry.title = title; entry.html = ''; }
            if (entry.html !== html) {
                entry.wrapper.innerHTML = html;
                entry.html = html;
                entry.wrapper.querySelectorAll('.ark-page-match-badge').forEach(btn => {
                    const provider = btn.dataset.matchProvider === 'ark' ? 'ark' : 'emby';
                    const currentTitle = btn.dataset.matchTitle || title;
                    btn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
                        this.ui.handleBadgeActivate(provider, currentTitle);
                    }, true);
                    btn.addEventListener('contextmenu', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
                        if (provider === 'ark') this.ui.openMatchChooser('ark', currentTitle);
                        else this.ui.openEmbyBadgeMenu(currentTitle, e.clientX, e.clientY);
                    }, true);
                });
            }
            this.positionOverlayWrapper(el, entry.wrapper);
        }

        scan() {
            if (this._scanning) return;
            const embyReady = MediaMatcher.isEmbyReady();
            const arkReady = MediaMatcher.isArkReady();
            if (!embyReady && !arkReady) { this.clearAll(); return; }
            this._scanning = true;
            try {
                const seen = new Set();
                const detailEl = this.findDetailTitleElement();
                if (detailEl) {
                    const heading = this.cleanCardTitle(this.getCleanText(detailEl));
                    const title = heading.length >= 4 ? heading : String(document.title || '').trim();
                    if (title) {
                        this.upsert(detailEl, title);
                        seen.add(detailEl);
                    }
                }
                this.collectCandidates().forEach(c => {
                    if (seen.has(c.el)) return;
                    if (detailEl && (c.el === detailEl || detailEl.contains(c.el) || c.el.contains(detailEl))) return;
                    this.upsert(c.el, c.title);
                    seen.add(c.el);
                });
                for (const [el, entry] of this._entries.entries()) {
                    if (!el.isConnected) this._entries.delete(el);
                }
            } finally {
                this._scanning = false;
            }
        }

        refreshAll() {
            for (const [el, entry] of this._entries.entries()) {
                if (!el.isConnected) { this._entries.delete(el); continue; }
                this.upsert(el, entry.title);
            }
            this.scan();
        }

        clearAll() {
            for (const [el, entry] of this._entries.entries()) {
                if (entry && entry.wrapper) { try { entry.wrapper.remove(); } catch (_) {} }
            }
            this._entries.clear();
            try {
                document.querySelectorAll('.ark-page-badge-wrap').forEach(el => {
                    if (el.closest && el.closest('#m3u8-downloader-pro-container, #m3u8-magnet-layer')) return;
                    el.remove();
                });
            } catch (_) {}
        }
    }

    // ==================== 视频磁吸下载悬浮条（IDM 风格） ====================
    class VideoMagnetManager {
        constructor(ui) {
            this.ui = ui;
            this.layer = null;
            this.entries = new Map();
            this.currentOpenVideo = null;
            this._timer = null;
            this._raf = 0;
            this.init();
        }

        init() {
            this.ensureStyles();
            this.ensureLayer();
            this.scan();
            this._timer = setInterval(() => this.scan(), 1000);
            window.addEventListener('scroll', () => this.schedulePosition(), true);
            window.addEventListener('resize', () => this.schedulePosition());
            document.addEventListener('fullscreenchange', () => {
                this.ensureLayer();
                this.schedulePosition();
            });
            document.addEventListener('mousedown', (e) => {
                if (!this.currentOpenVideo) return;
                const target = e.target;
                if (target && target.closest && target.closest('.m3u8-magnet-root')) return;
                this.closePopover();
            }, true);
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.currentOpenVideo) this.closePopover();
            }, true);
        }

        ensureStyles() {
            if (document.getElementById('m3u8-magnet-styles')) return;
            const style = document.createElement('style');
            style.id = 'm3u8-magnet-styles';
            style.textContent = `
                #m3u8-magnet-layer { position:fixed; inset:0; z-index:2147483646; pointer-events:none; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif; }
                #m3u8-magnet-layer * { box-sizing:border-box; }
                #m3u8-magnet-layer .m3u8-magnet-root { position:fixed; z-index:1; pointer-events:none; }
                #m3u8-magnet-layer .m3u8-magnet-bar {
                    all:unset; box-sizing:border-box; pointer-events:auto; display:inline-flex; align-items:center; gap:6px;
                    height:34px; padding:0 11px; border-radius:8px; border:1px solid rgba(255,255,255,.18);
                    background:linear-gradient(135deg,rgba(14,16,22,.97),rgba(24,28,38,.97)); color:#f8fafc;
                    font-family:inherit; font-size:12px; font-weight:700; line-height:1; letter-spacing:.1px;
                    cursor:pointer; white-space:nowrap; user-select:none;
                    box-shadow:0 8px 22px rgba(2,6,23,.46),inset 0 1px 0 rgba(255,255,255,.13);
                    transition:transform .15s ease,background .15s ease,border-color .15s ease,box-shadow .15s ease;
                }
                #m3u8-magnet-layer .m3u8-magnet-bar:hover,
                #m3u8-magnet-layer .m3u8-magnet-bar.open {
                    background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)); border-color:rgba(var(--ark-accent-pale-rgb),.72);
                    box-shadow:0 10px 26px rgba(var(--ark-accent-light-rgb),.4),inset 0 1px 0 rgba(255,255,255,.28);
                    transform:translateY(-1px);
                }
                #m3u8-magnet-layer .m3u8-magnet-ico { display:inline-flex; font-size:13px; line-height:1; }
                #m3u8-magnet-layer .m3u8-magnet-count {
                    display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 5px;
                    border-radius:999px; background:rgba(255,255,255,.2); color:#fff; font-size:10px; font-weight:800; line-height:1;
                }
                #m3u8-magnet-layer .m3u8-magnet-count[hidden] { display:none !important; }
                #m3u8-magnet-layer .m3u8-magnet-bar-meta {
                    display:inline-flex; flex-direction:column; align-items:flex-end; justify-content:center; gap:1px;
                    padding-left:8px; margin-left:1px; border-left:1px solid rgba(255,255,255,.18); min-width:0;
                }
                #m3u8-magnet-layer .m3u8-magnet-bar-meta[hidden] { display:none !important; }
                #m3u8-magnet-layer .m3u8-magnet-bar-res { color:#bae6fd; font-size:11px; font-weight:800; line-height:1.2; letter-spacing:.2px; }
                #m3u8-magnet-layer .m3u8-magnet-bar-dur { color:#94a3b8; font-size:9.5px; font-weight:600; line-height:1.2; }
                #m3u8-magnet-layer .m3u8-magnet-bar:hover .m3u8-magnet-bar-res,
                #m3u8-magnet-layer .m3u8-magnet-bar.open .m3u8-magnet-bar-res { color:#ffffff; }
                #m3u8-magnet-layer .m3u8-magnet-bar:hover .m3u8-magnet-bar-dur,
                #m3u8-magnet-layer .m3u8-magnet-bar.open .m3u8-magnet-bar-dur { color:rgba(255,255,255,.86); }
                #m3u8-magnet-layer .m3u8-magnet-bar:hover .m3u8-magnet-bar-meta,
                #m3u8-magnet-layer .m3u8-magnet-bar.open .m3u8-magnet-bar-meta { border-left-color:rgba(255,255,255,.35); }
                #m3u8-magnet-layer .m3u8-magnet-pop {
                    pointer-events:auto; position:absolute; top:calc(100% + 8px); right:0;
                    width:min(330px, calc(100vw - 20px)); padding:12px;
                    border:1px solid rgba(var(--ark-accent-light-rgb),.22); border-radius:16px;
                    background:linear-gradient(165deg,#151822 0%,#12151d 58%,#0a0c11 100%); color:#e8edf7;
                    box-shadow:0 22px 54px rgba(0,0,0,.62),0 0 0 1px rgba(8,10,14,.62),inset 0 1px 0 rgba(255,255,255,.07);
                    font-family:inherit;
                }
                #m3u8-magnet-layer .m3u8-magnet-pop[hidden] { display:none !important; }
                #m3u8-magnet-layer .m3u8-magnet-root.m3u8-magnet-pop-left .m3u8-magnet-pop { right:auto; left:0; }
                #m3u8-magnet-layer .m3u8-magnet-card { display:flex; flex-direction:column; gap:9px; min-width:0; }
                #m3u8-magnet-layer .m3u8-magnet-top { display:flex; align-items:center; justify-content:space-between; gap:8px; min-width:0; }
                #m3u8-magnet-layer .m3u8-magnet-card-title {
                    color:#f8fafc; font-size:12.5px; font-weight:680; line-height:1.5; letter-spacing:.05px;
                    display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; word-break:break-word;
                }
                #m3u8-magnet-layer .m3u8-magnet-card-head { display:flex; align-items:center; justify-content:space-between; gap:8px; color:#f8fafc; font-size:11.5px; font-weight:750; padding:0 1px 1px; }
                #m3u8-magnet-layer .m3u8-magnet-card-head > span:first-child { display:inline-flex; align-items:center; gap:6px; }
                #m3u8-magnet-layer .m3u8-magnet-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
                #m3u8-magnet-layer .m3u8-magnet-badge {
                    display:inline-flex; align-items:center; justify-content:center; padding:2px 8px; border-radius:999px;
                    border:1px solid rgba(56,189,248,.45); background:linear-gradient(135deg,rgba(56,189,248,.24),rgba(var(--ark-accent-light-rgb),.16)); color:#bae6fd;
                    font-size:10px; font-weight:800; line-height:1.45; letter-spacing:.2px; white-space:nowrap;
                }
                #m3u8-magnet-layer .m3u8-magnet-dur {
                    display:inline-flex; align-items:center; gap:3px; color:#94a3b8; font-size:10px; font-weight:600; white-space:nowrap;
                    padding:2px 7px; border-radius:999px; background:rgba(var(--ark-accent-light-rgb),.08); border:1px solid rgba(var(--ark-accent-light-rgb),.16);
                }
                #m3u8-magnet-layer .m3u8-magnet-actions { display:flex; gap:8px; margin-top:1px; }
                #m3u8-magnet-layer .m3u8-magnet-btn {
                    all:unset; box-sizing:border-box; flex:1; min-width:0; display:inline-flex; align-items:center; justify-content:center; gap:5px;
                    height:36px; padding:0 10px; border-radius:10px; font-family:inherit; font-size:11.5px; font-weight:750; line-height:1;
                    color:#fff; cursor:pointer; white-space:nowrap; transition:filter .15s,transform .15s,box-shadow .15s;
                }
                #m3u8-magnet-layer .m3u8-magnet-btn.local { background:linear-gradient(135deg,var(--ark-accent-light),var(--ark-accent)); box-shadow:0 6px 16px rgba(var(--ark-accent-light-rgb),.3),inset 0 1px 0 rgba(255,255,255,.2); }
                #m3u8-magnet-layer .m3u8-magnet-btn.push { background:linear-gradient(135deg,#38bdf8,#2563eb); box-shadow:0 6px 16px rgba(56,189,248,.3),inset 0 1px 0 rgba(255,255,255,.2); }
                #m3u8-magnet-layer .m3u8-magnet-btn.play { flex:0 0 auto; padding:0 14px; background:linear-gradient(135deg,#10b981,#059669); box-shadow:0 6px 16px rgba(16,185,129,.3),inset 0 1px 0 rgba(255,255,255,.2); }
                #m3u8-magnet-layer .m3u8-magnet-btn:hover { filter:brightness(1.1); transform:translateY(-1px); }
                #m3u8-magnet-layer .m3u8-magnet-btn:active { transform:translateY(0); }
                #m3u8-magnet-layer .m3u8-magnet-list { display:flex; flex-direction:column; gap:7px; max-height:280px; overflow-y:auto; scrollbar-width:thin; scrollbar-color:#36435d transparent; padding-right:1px; }
                #m3u8-magnet-layer .m3u8-magnet-item {
                    display:flex; flex-direction:column; gap:7px; padding:9px 10px; border:1px solid rgba(var(--ark-accent-light-rgb),.15);
                    border-radius:11px; background:linear-gradient(150deg,rgba(var(--ark-accent-light-rgb),.055),rgba(255,255,255,.016));
                    transition:border-color .15s,background .15s;
                }
                #m3u8-magnet-layer .m3u8-magnet-item:hover { border-color:rgba(56,189,248,.42); background:rgba(56,189,248,.08); }
                #m3u8-magnet-layer .m3u8-magnet-item-main { display:flex; align-items:center; gap:7px; min-width:0; }
                #m3u8-magnet-layer .m3u8-magnet-item-title {
                    flex:1; min-width:0; color:#e2e9f7; font-size:11px; font-weight:600; line-height:1.4;
                    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-magnet-layer .m3u8-magnet-item-actions { display:flex; gap:6px; justify-content:flex-end; }
                #m3u8-magnet-layer .m3u8-magnet-mini {
                    all:unset; box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:4px;
                    height:26px; padding:0 11px; border-radius:8px; font-family:inherit; font-size:10px; font-weight:700; line-height:1;
                    color:var(--ark-accent-pale); background:rgba(var(--ark-accent-light-rgb),.18); border:1px solid rgba(var(--ark-accent-light-rgb),.36); cursor:pointer;
                    transition:filter .15s,background .15s,transform .15s; white-space:nowrap;
                }
                #m3u8-magnet-layer .m3u8-magnet-mini.push { color:#bae6fd; background:rgba(56,189,248,.16); border-color:rgba(56,189,248,.36); }
                #m3u8-magnet-layer .m3u8-magnet-mini.play { color:#a7f3d0; background:rgba(16,185,129,.16); border-color:rgba(16,185,129,.4); }
                #m3u8-magnet-layer .m3u8-magnet-mini:hover { filter:brightness(1.12); background:rgba(var(--ark-accent-light-rgb),.3); transform:translateY(-1px); }
                #m3u8-magnet-layer .m3u8-magnet-mini.push:hover { background:rgba(56,189,248,.28); }
                #m3u8-magnet-layer .m3u8-magnet-mini.play:hover { background:rgba(16,185,129,.28); }
            `;
            (document.head || document.documentElement).appendChild(style);
        }

        ensureLayer() {
            const host = document.fullscreenElement || document.body;
            if (!host) return;
            if (!this.layer) {
                this.layer = document.createElement('div');
                this.layer.id = 'm3u8-magnet-layer';
            }
            if (this.layer.parentElement !== host) host.appendChild(this.layer);
            if (this.currentOpenVideo && !this.entries.has(this.currentOpenVideo)) this.currentOpenVideo = null;
        }

        schedulePosition() {
            if (this._raf) return;
            this._raf = requestAnimationFrame(() => {
                this._raf = 0;
                this.positionAll();
            });
        }

        isVisibleVideo(video) {
            if (!video || !video.isConnected) return false;
            const r = video.getBoundingClientRect();
            if (r.width < 160 || r.height < 90) return false;
            if (r.bottom <= 0 || r.top >= window.innerHeight || r.right <= 0 || r.left >= window.innerWidth) return false;
            try {
                const cs = getComputedStyle(video);
                if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
            } catch (_) {}
            return true;
        }

        scan() {
            if (!document.body) return;
            this.ensureLayer();
            const videos = Array.from(document.querySelectorAll('video')).filter(v => this.isVisibleVideo(v));
            for (const [video] of Array.from(this.entries.entries())) {
                if (!document.contains(video) || !this.isVisibleVideo(video)) this.removeEntry(video);
            }
            for (const video of videos) {
                let entry = this.entries.get(video);
                if (!entry) {
                    entry = this.createEntry(video);
                    this.entries.set(video, entry);
                }
                this.refreshEntry(video, entry);
            }
            this.positionAll();
        }

        createEntry(video) {
            const root = document.createElement('div');
            root.className = 'm3u8-magnet-root';
            root.innerHTML =
                '<button type="button" class="m3u8-magnet-bar" title="下载此视频">'
                + '<span class="m3u8-magnet-ico">⬇</span>'
                + '<span class="m3u8-magnet-bar-text">下载视频</span>'
                + '<span class="m3u8-magnet-count" hidden></span>'
                + '<span class="m3u8-magnet-bar-meta" hidden>'
                + '<span class="m3u8-magnet-bar-res"></span>'
                + '<span class="m3u8-magnet-bar-dur"></span>'
                + '</span>'
                + '</button>'
                + '<div class="m3u8-magnet-pop" hidden></div>';
            this.layer.appendChild(root);
            const bar = root.querySelector('.m3u8-magnet-bar');
            const pop = root.querySelector('.m3u8-magnet-pop');
            bar.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                this.togglePopover(video);
            });
            pop.addEventListener('click', (e) => e.stopPropagation());
            pop.addEventListener('mousedown', (e) => e.stopPropagation());
            const onMeta = () => {
                const entry = this.entries.get(video);
                if (!entry) return;
                this.updateEntryInfoFromVideo(video, entry);
                this.renderEntry(video, entry);
                if (this.currentOpenVideo === video) this.renderPopover(video, entry);
                this.schedulePosition();
            };
            video.addEventListener('loadedmetadata', onMeta);
            video.addEventListener('durationchange', onMeta);
            video.addEventListener('resize', onMeta);
            video.__m3u8MagnetHandlers = { onMeta };
            root.style.display = 'none';
            return { video, root, bar, pop, info: null, probing: false, probeKey: '', lastProbeAt: 0, probeSeq: 0, pendingOpen: false };
        }

        removeEntry(video) {
            const entry = this.entries.get(video);
            if (!entry) return;
            if (this.currentOpenVideo === video) this.closePopover();
            try {
                const h = video.__m3u8MagnetHandlers;
                if (h && h.onMeta) {
                    video.removeEventListener('loadedmetadata', h.onMeta);
                    video.removeEventListener('durationchange', h.onMeta);
                    video.removeEventListener('resize', h.onMeta);
                }
                delete video.__m3u8MagnetHandlers;
            } catch (_) {}
            entry.root.remove();
            this.entries.delete(video);
        }

        getCandidateUrls(video) {
            const urls = [];
            const add = (u) => {
                const s = String(u || '').trim();
                if (!/^https?:\/\//i.test(s)) return;
                if (!/\.m3u8?(?:$|[?#])/i.test(s)) return;
                if (!urls.includes(s)) urls.push(s);
            };
            try { add(video.currentSrc); } catch (_) {}
            try {
                const raw = video.getAttribute('src');
                if (raw) add(new URL(raw, window.location.href).href);
            } catch (_) {}
            try {
                video.querySelectorAll('source[src]').forEach(s => {
                    const raw = s.getAttribute('src');
                    if (raw) { try { add(new URL(raw, window.location.href).href); } catch (_) {} }
                });
            } catch (_) {}
            if (urls.length) return urls;
            try {
                const detected = Array.from(this.ui.detectedVideos.keys()).reverse();
                detected.forEach(add);
            } catch (_) {}
            // 这些地址是按已检测列表兜底猜出来的，未必属于当前 <video>。
            urls._guessed = true;
            return urls;
        }

        updateEntryInfoFromVideo(video, entry) {
            const info = entry && entry.info;
            if (!info || !info.streams || !info.streams.length) return false;
            let changed = false;
            let w = 0, h = 0;
            try { w = Number(video.videoWidth) || 0; h = Number(video.videoHeight) || 0; } catch (_) {}
            const live = Utils.resolutionLabelFromDimensions(w, h);
            const remember = (u, l) => {
                if (!u || !l) return;
                if (this.ui.getKnownResolution(u)) return;
                this.ui.rememberResolutionForUrl(u, l);
                changed = true;
            };
            if (live) {
                info.streams.forEach(s => {
                    if (!s.label) {
                        s.label = live;
                        if (!s.width && w) s.width = w;
                        if (!s.height && h) s.height = h;
                        changed = true;
                    }
                    remember(s.url, s.label);
                });
                const topLabel = info.streams.length === 1 ? live : ((info.streams[0] && info.streams[0].label) || live);
                remember(info.sourceUrl, topLabel);
            }
            const dur = Number(video.duration) || 0;
            if (dur > 0) {
                if (!info.duration) { info.duration = dur; changed = true; }
                if (info.sourceUrl && this.ui.rememberDurationForUrl(info.sourceUrl, dur)) changed = true;
                info.streams.forEach(s => { if (s && s.url && this.ui.rememberDurationForUrl(s.url, dur)) changed = true; });
            }
            if (changed) this.ui.refreshResolutionViews();
            return changed;
        }

        refreshEntry(video, entry, force = false) {
            if (!entry) return;
            const urls = this.getCandidateUrls(video);
            const key = urls.join('|');
            const now = Date.now();
            if (!force && entry.probeKey === key && entry.info) {
                this.renderEntry(video, entry);
                return;
            }
            if (!force && entry.probeKey === key && entry.probing) return;
            if (!force && entry.probeKey === key && now - entry.lastProbeAt < 8000) {
                this.renderEntry(video, entry);
                return;
            }
            if (!urls.length) {
                entry.info = null;
                entry.probeKey = '';
                this.renderEntry(video, entry);
                return;
            }
            const seq = (entry.probeSeq = (entry.probeSeq || 0) + 1);
            entry.probing = true;
            entry.probeKey = key;
            entry.lastProbeAt = now;
            this.probeForVideo(video, urls).then(info => {
                if (!this.entries.has(video) || entry.probeSeq !== seq) return;
                entry.probing = false;
                entry.info = info;
                if (info) {
                    this.updateEntryInfoFromVideo(video, entry);
                    this.ui.noteVideoStreamInfo(info);
                }
                this.renderEntry(video, entry);
                this.positionEntry(entry);
                if (this.currentOpenVideo === video) this.renderPopover(video, entry);
                if (entry.pendingOpen) {
                    entry.pendingOpen = false;
                    if (entry.info && entry.info.streams && entry.info.streams.length) this.openPopover(video);
                }
            }).catch(() => {
                if (entry.probeSeq === seq) entry.probing = false;
            });
        }

        async probeForVideo(video, urls) {
            const filenameTitle = Utils.extractTitle();
            const rawTitle = String(document.title || '').trim().replace(/\s+/g, ' ') || filenameTitle;
            const guessed = !!(urls && urls._guessed);
            let videoDuration = 0;
            try { if (Number.isFinite(video.duration) && video.duration > 0) videoDuration = video.duration; } catch (_) {}
            // 候选地址是按已检测列表兜底猜出来的时，不能把 <video> 元素时长套到不相关的地址上。
            let duration = guessed ? 0 : videoDuration;
            // 页面内联画质清单（如 Pornhub 的 mediaDefinitions）：同一视频的全部清晰度，优先用于「选择清晰度」列表。
            let pageStreams = [];
            try {
                const all = Utils.extractPageQualityStreams();
                if (all.length > 1) {
                    const matched = all.filter(q => q && q.url && urls.some(u => Utils.sameVideoUrl(u, q.url)));
                    if (matched.length > 1) pageStreams = matched;
                }
            } catch (_) { pageStreams = []; }
            if (pageStreams.length > 1) {
                if (!(duration > 0)) {
                    try {
                        const vm = await Utils.probeM3u8(pageStreams[0].url, 6000);
                        if (vm && Number(vm.duration) > 0) duration = Number(vm.duration);
                    } catch (_) {}
                }
                if (!(duration > 0)) duration = videoDuration;
                const streams = Utils.filterQualityStreams(pageStreams.map(q => ({
                    url: q.url,
                    label: q.label,
                    height: Number(q.height) || 0,
                    width: Number(q.width) || 0,
                    bandwidth: 0
                })));
                return {
                    title: rawTitle,
                    filenameTitle,
                    duration,
                    streams,
                    sourceUrl: streams[0] ? streams[0].url : pageStreams[0].url,
                    isMaster: true
                };
            }
            let firstMedia = null;
            let bestMaster = null;
            for (const url of urls.slice(0, 5)) {
                let meta = null;
                try { meta = await Utils.probeM3u8(url, 8000); } catch (_) { meta = null; }
                if (!meta) continue;
                if (meta.variants && meta.variants.length > 1) {
                    bestMaster = { sourceUrl: url, variants: meta.variants, duration: meta.duration || 0 };
                    break;
                }
                if (meta.variants && meta.variants.length === 1 && !bestMaster) {
                    bestMaster = { sourceUrl: url, variants: meta.variants, duration: meta.duration || 0 };
                }
                if (!firstMedia) firstMedia = { url, duration: meta.duration || 0, resolution: meta.resolution || '' };
            }
            if (bestMaster && bestMaster.variants && bestMaster.variants.length) {
                const variants = bestMaster.variants.slice().sort((a, b) =>
                    (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
                if (!duration && !bestMaster.duration && variants.length) {
                    try {
                        const vmeta = await Utils.probeM3u8(variants[0].url, 6000);
                        if (vmeta && vmeta.duration) duration = vmeta.duration;
                    } catch (_) {}
                }
                const streams = Utils.filterQualityStreams(variants.map(v => ({
                    url: v.url,
                    label: Utils.resolutionLabelFromDimensions(v.width, v.height) || (v.name ? Utils.normalizeResolutionLabel(v.name) : ''),
                    height: Number(v.height) || 0,
                    width: Number(v.width) || 0,
                    bandwidth: Number(v.bandwidth) || 0
                })));
                return {
                    title: rawTitle,
                    filenameTitle,
                    duration: duration || bestMaster.duration || 0,
                    streams,
                    sourceUrl: bestMaster.sourceUrl,
                    isMaster: true
                };
            }
            const mediaUrl = (firstMedia && firstMedia.url) || urls[0] || '';
            if (!mediaUrl) return null;
            let height = 0, width = 0;
            try { height = Number(video.videoHeight) || 0; width = Number(video.videoWidth) || 0; } catch (_) {}
            let label = width > 0 && height > 0 ? Utils.resolutionLabelFromDimensions(width, height) : (height > 0 ? Utils.formatResolutionHeight(height) : '');
            if (!label && firstMedia && firstMedia.resolution) label = firstMedia.resolution;
            if (!label) label = Utils.guessResolutionFromText(mediaUrl);
            return {
                title: rawTitle,
                filenameTitle,
                duration: duration || (firstMedia && firstMedia.duration) || 0,
                streams: Utils.filterQualityStreams([{ url: mediaUrl, label, height: width > 0 && height > 0 ? Math.min(width, height) : height, width, bandwidth: 0 }]),
                sourceUrl: mediaUrl,
                isMaster: false
            };
        }

        effectiveDuration(video, info) {
            try {
                if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
            } catch (_) {}
            return info && info.duration ? info.duration : 0;
        }

        renderEntry(video, entry) {
            if (!entry) return;
            const info = entry.info;
            if (!info || !info.streams || !info.streams.length) {
                entry.root.style.display = 'none';
                if (this.currentOpenVideo === video) this.closePopover();
                return;
            }
            const countEl = entry.bar.querySelector('.m3u8-magnet-count');
            if (info.streams.length > 1) {
                countEl.hidden = false;
                countEl.textContent = String(info.streams.length);
            } else {
                countEl.hidden = true;
                countEl.textContent = '';
            }
            const labelEl = entry.bar.querySelector('.m3u8-magnet-bar-text');
            if (labelEl) labelEl.textContent = info.streams.length > 1 ? '选择清晰度' : '下载视频';
            const metaEl = entry.bar.querySelector('.m3u8-magnet-bar-meta');
            const metaResEl = entry.bar.querySelector('.m3u8-magnet-bar-res');
            const metaDurEl = entry.bar.querySelector('.m3u8-magnet-bar-dur');
            let topLabel = '';
            if (info.streams.length > 1) {
                const labels = info.streams
                    .map(s => Utils.normalizeResolutionLabel((s && s.label) || '') || (s && s.label) || '')
                    .filter(Boolean);
                topLabel = labels[0] || '';
            } else {
                const s0 = info.streams[0] || {};
                topLabel = Utils.normalizeResolutionLabel(s0.label || '') || s0.label || '';
                if (!topLabel) {
                    let w = 0, h = 0;
                    try { w = Number(video.videoWidth) || 0; h = Number(video.videoHeight) || 0; } catch (_) {}
                    topLabel = Utils.resolutionLabelFromDimensions(w, h) || Utils.guessResolutionFromText((info.title || '') + ' ' + (s0.url || ''));
                }
            }
            const durText = Utils.formatDurationClock(this.effectiveDuration(video, info));
            if (metaEl && (topLabel || durText)) {
                metaEl.hidden = false;
                if (metaResEl) {
                    metaResEl.textContent = topLabel || '';
                    metaResEl.style.display = topLabel ? '' : 'none';
                }
                if (metaDurEl) metaDurEl.textContent = durText || '--:--';
            } else if (metaEl) {
                metaEl.hidden = true;
            }
            entry.bar.title = (info.title || '下载视频')
                + (info.streams.length > 1 ? ' · ' + info.streams.length + ' 个分辨率' : '')
                + (topLabel ? ' · ' + topLabel : '')
                + (durText ? ' · ' + durText : '');
            entry.root.style.display = 'block';
            this.positionEntry(entry);
            if (this.currentOpenVideo === video) this.renderPopover(video, entry);
        }

        positionAll() {
            for (const entry of this.entries.values()) this.positionEntry(entry);
        }

        positionEntry(entry) {
            if (!entry || !entry.info || !entry.info.streams || !entry.info.streams.length) return;
            if (!entry.video || !entry.video.isConnected) return;
            const r = entry.video.getBoundingClientRect();
            if (r.width < 160 || r.height < 90 || r.bottom <= 0 || r.top >= window.innerHeight || r.right <= 0 || r.left >= window.innerWidth) {
                entry.root.style.display = 'none';
                return;
            }
            entry.root.style.display = 'block';
            const barW = entry.bar.offsetWidth || 128;
            const barH = entry.bar.offsetHeight || 34;
            let left = r.right - barW - 10;
            left = Math.max(8, Math.min(window.innerWidth - barW - 8, left));
            let top = r.top - barH - 6;
            if (top < 8) top = Math.min(window.innerHeight - barH - 8, r.top + 10);
            entry.root.style.left = Math.round(left) + 'px';
            entry.root.style.top = Math.round(top) + 'px';
            const popW = Math.min(340, window.innerWidth - 20);
            const defaultLeft = left + barW - popW;
            const useLeft = defaultLeft < 8 && (left + popW <= window.innerWidth - 8);
            entry.root.classList.toggle('m3u8-magnet-pop-left', useLeft);
        }

        togglePopover(video) {
            const entry = this.entries.get(video);
            if (!entry) return;
            if (this.currentOpenVideo === video) {
                this.closePopover();
                return;
            }
            if (!entry.info || !entry.info.streams || !entry.info.streams.length) {
                entry.pendingOpen = true;
                this.refreshEntry(video, entry, true);
                return;
            }
            this.openPopover(video);
        }

        openPopover(video) {
            const entry = this.entries.get(video);
            if (!entry || !entry.info) return;
            if (this.currentOpenVideo && this.currentOpenVideo !== video) this.closePopover();
            this.currentOpenVideo = video;
            this.renderPopover(video, entry);
            entry.pop.hidden = false;
            entry.bar.classList.add('open');
            this.positionEntry(entry);
        }

        closePopover() {
            const video = this.currentOpenVideo;
            this.currentOpenVideo = null;
            if (!video) return;
            const entry = this.entries.get(video);
            if (!entry) return;
            entry.pop.hidden = true;
            entry.bar.classList.remove('open');
            entry.pendingOpen = false;
        }

        renderPopover(video, entry) {
            if (!entry || !entry.info || !entry.info.streams || !entry.info.streams.length) return;
            const info = entry.info;
            const title = info.title || info.filenameTitle || Utils.extractTitle();
            const dur = Utils.formatDurationClock(this.effectiveDuration(video, info));
            const esc = Utils.escapeHTML;
            const pop = entry.pop;
            this.ui.ensureTitleMatches(title);
            const matchHtml = this.ui.renderMatchBadgesHtml(title, this.ui.getTitleMatches(title));
            const matchRow = matchHtml ? '<div class="m3u8-magnet-matches">' + matchHtml + '</div>' : '';
            if (info.streams.length <= 1) {
                const s = info.streams[0] || {};
                let label = Utils.normalizeResolutionLabel(s.label || '');
                if (!label) {
                    let w = 0, h = 0;
                    try { w = Number(video.videoWidth) || 0; h = Number(video.videoHeight) || 0; } catch (_) {}
                    label = Utils.resolutionLabelFromDimensions(w, h);
                    if (label) {
                        s.label = label; s.width = w; s.height = h;
                        if (s.url) this.ui.rememberResolutionForUrl(s.url, label);
                        if (info.sourceUrl) this.ui.rememberResolutionForUrl(info.sourceUrl, label);
                        this.ui.refreshResolutionViews();
                    }
                }
                pop.innerHTML =
                    '<div class="m3u8-magnet-card">'
                    + '<div class="m3u8-magnet-top">'
                    + (label ? '<span class="m3u8-magnet-badge">' + esc(label) + '</span>' : '<span class="m3u8-magnet-badge">视频</span>')
                    + (dur ? '<span class="m3u8-magnet-dur">⏱ ' + esc(dur) + '</span>' : '')
                    + '</div>'
                    + '<div class="m3u8-magnet-card-title" title="' + esc(title) + '">' + esc(title) + '</div>'
                    + matchRow
                    + '<div class="m3u8-magnet-actions">'
                    + '<button type="button" class="m3u8-magnet-btn play" data-magnet-play="0">▶ 播放</button>'
                    + '<button type="button" class="m3u8-magnet-btn local" data-magnet-local="0">⬇ 本地下载</button>'
                    + '<button type="button" class="m3u8-magnet-btn push" data-magnet-push="0">☁ 推送到后端</button>'
                    + '</div></div>';
            } else {
                const durText = dur ? '⏱ ' + esc(dur) : '';
                pop.innerHTML =
                    '<div class="m3u8-magnet-card">'
                    + '<div class="m3u8-magnet-card-head"><span>选择清晰度</span>' + (durText ? '<span class="m3u8-magnet-dur">' + durText + '</span>' : '') + '</div>'
                    + matchRow
                    + '<div class="m3u8-magnet-list">'
                    + info.streams.map((s, i) =>
                        '<div class="m3u8-magnet-item">'
                        + '<div class="m3u8-magnet-item-main">'
                        + '<span class="m3u8-magnet-badge">' + esc(Utils.normalizeResolutionLabel(s.label || '') || s.label || '清晰度') + '</span>'
                        + '<span class="m3u8-magnet-item-title" title="' + esc(title) + '">' + esc(title) + '</span>'
                        + (dur ? '<span class="m3u8-magnet-dur">⏱ ' + esc(dur) + '</span>' : '')
                        + '</div>'
                        + '<div class="m3u8-magnet-item-actions">'
                        + '<button type="button" class="m3u8-magnet-mini play" data-magnet-play="' + i + '">▶ 播放</button>'
                        + '<button type="button" class="m3u8-magnet-mini" data-magnet-local="' + i + '">⬇ 本地下载</button>'
                        + '<button type="button" class="m3u8-magnet-mini push" data-magnet-push="' + i + '">☁ 推送到后端</button>'
                        + '</div></div>'
                    ).join('')
                    + '</div></div>';
            }
            pop.querySelectorAll('[data-magnet-play]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.startPlay(video, entry, Number(btn.dataset.magnetPlay));
                });
            });
            pop.querySelectorAll('[data-magnet-local]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.startLocal(video, entry, Number(btn.dataset.magnetLocal));
                });
            });
            pop.querySelectorAll('[data-magnet-push]').forEach(btn => {
                btn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    this.startPush(video, entry, Number(btn.dataset.magnetPush), btn);
                });
            });
            this.ui.bindMatchBadges(pop);
        }

        refreshMatchBadges() {
            if (this.currentOpenVideo && this.entries.has(this.currentOpenVideo)) {
                const entry = this.entries.get(this.currentOpenVideo);
                if (entry && entry.info) this.renderPopover(this.currentOpenVideo, entry);
            }
        }

        startPlay(video, entry, idx) {
            const info = entry && entry.info;
            const streams = info && info.streams ? info.streams : [];
            const stream = streams[idx];
            if (!stream || !stream.url) return;
            const title = info.filenameTitle || info.title || Utils.extractTitle();
            let label = Utils.normalizeResolutionLabel(stream.label || '');
            if (!label) {
                let w = 0, h = 0;
                try { w = Number(video.videoWidth) || 0; h = Number(video.videoHeight) || 0; } catch (_) {}
                label = Utils.resolutionLabelFromDimensions(w, h);
                if (label) stream.label = label;
            }
            if (label) this.ui.rememberResolutionForUrl(stream.url, label);
            if (info.sourceUrl && label) {
                const topLabel = info.isMaster && info.streams && info.streams[0] ? info.streams[0].label : label;
                this.ui.rememberResolutionForUrl(info.sourceUrl, topLabel || label);
            }
            const target = stream.url || info.sourceUrl || '';
            if (!target) return;
            const dur = this.effectiveDuration(video, info);
            // 同一视频的各个清晰度一起放进播放器的切换列表，播放窗里可直接切换清晰度。
            const playlist = streams.filter(s => s && s.url).map(s => ({
                url: s.url,
                title,
                resolution: Utils.normalizeResolutionLabel(s.label || '') || s.label || '',
                duration: dur || 0
            }));
            this.ui.playDetectedMedia(target, title, { playlist, index: Math.max(0, playlist.findIndex(it => it.url === target)) });
            this.closePopover();
        }

        startLocal(video, entry, idx) {
            const info = entry && entry.info;
            const stream = info && info.streams ? info.streams[idx] : null;
            if (!stream || !stream.url) return;
            const title = info.filenameTitle || info.title || Utils.extractTitle();
            const url = info.isMaster && info.sourceUrl ? info.sourceUrl : stream.url;
            let streamLabel = Utils.normalizeResolutionLabel(stream.label || '');
            if (!streamLabel) {
                let w = 0, h = 0;
                try { w = Number(video.videoWidth) || 0; h = Number(video.videoHeight) || 0; } catch (_) {}
                streamLabel = Utils.resolutionLabelFromDimensions(w, h);
                if (streamLabel) stream.label = streamLabel;
            }
            if (streamLabel) this.ui.rememberResolutionForUrl(stream.url, streamLabel);
            if (info.sourceUrl && streamLabel) {
                const topLabel = info.isMaster && info.streams && info.streams[0] ? info.streams[0].label : streamLabel;
                this.ui.rememberResolutionForUrl(info.sourceUrl, topLabel || streamLabel);
            }
            try {
                if (this.ui.downloadManager) {
                    this.ui.downloadManager.addDownload(url, title, {
                        resolution: streamLabel || '',
                        qualityHeight: Number(stream.height) || 0,
                        duration: this.effectiveDuration(video, info),
                        authorName: Utils.extractAuthorName() || ''
                    });
                }
            } catch (_) {}
            this.ui.showToast('已添加本地下载：' + (streamLabel ? streamLabel + ' · ' : '') + title, 3000);
            this.closePopover();
        }

        startPush(video, entry, idx, btn) {
            const info = entry && entry.info;
            const stream = info && info.streams ? info.streams[idx] : null;
            if (!stream || !stream.url) return;
            const title = info.filenameTitle || info.title || Utils.extractTitle();
            let label = Utils.normalizeResolutionLabel(stream.label || '');
            if (!label) {
                let w = 0, h = 0;
                try { w = Number(video.videoWidth) || 0; h = Number(video.videoHeight) || 0; } catch (_) {}
                label = Utils.resolutionLabelFromDimensions(w, h);
                if (label) stream.label = label;
            }
            if (label) this.ui.rememberResolutionForUrl(stream.url, label);
            this.ui.pushMagnetStream(stream.url, title, label, btn);
            this.closePopover();
        }
    }

    // ==================== 初始化 ====================

    function init() {
        const ui = new UIManager();
        const dm = new DownloadManager();
        new VideoSniffer(ui);

        ui.setDownloadManager(dm);
        dm.setUI(ui);
        ui.magnet = new VideoMagnetManager(ui);
        ui.pageBadges = new PageBadgeManager(ui);
        ui.startBackendPolling();
        ui.updateBadge();
        ui.ensureAuthorEmbed();
        setTimeout(() => ui.maybeAutoShowAuthorPanel(), 350);
        dm.restoreTasks();
        // 普通网页跳转时尽早写入暂停状态；新页面可从已保存的分片继续下载。
        window.addEventListener('pagehide', () => dm.pauseForPageNavigation());
        window.addEventListener('beforeunload', () => dm.pauseForPageNavigation());

        document.addEventListener('keydown', (e) => {
            if (e.altKey && e.key.toLowerCase() === 'm') {
                e.preventDefault();
                if (ui.detectedVideos.size === 0 && !ui.currentAuthorPage()) return;

                if (ui.isVisible) {
                    ui.hidePanel();
                } else {
                    ui.showPanel();
                }
            }
        });
        console.log('ARK视频下载器 v0.14 已启动（视频磁吸下载、Emby 标题匹配、Ark 标题匹配、后端固定搜索范围锁定：目录搜索仅查固定目录，不做跨范围回退）');
    }

    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', init) : init();
})();