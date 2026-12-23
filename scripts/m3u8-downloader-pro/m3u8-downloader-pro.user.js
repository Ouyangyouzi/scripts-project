// ==UserScript==
// @name         M3U8 超级下载器 Pro
// @namespace    https://github.com/yourusername/m3u8-downloader-pro
// @version      6.8.9
// @description  v6.8.9 修复磁吸分辨率按短边识别并优化弹窗排版；修复悬浮磁吸推送到后端不弹选择目录窗口；设置页改为侧边栏分栏导航；本地/后端下载记录和发现媒体列表显示时长与分辨率
// @author       Optimized Community
// @match        *://*/*
// @exclude      *://*.google.com/*
// @exclude      *://*.baidu.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        unsafeWindow
// @run-at       document-start
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdn.jsdelivr.net/npm/m3u8-parser@7.2.0/dist/m3u8-parser.min.js
// @require      https://cdn.jsdelivr.net/npm/mpegts.js@1.8.0/dist/mpegts.min.js
// ==/UserScript==

(function() {
    'use strict';

    // ========== 环境检测 ==========
    if (typeof document === 'undefined' || typeof window === 'undefined') {
        console.error('【M3U8下载器】该脚本仅支持在浏览器的用户脚本管理器中运行！');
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
        pushResolutionCache: {}
    };

    const TITLE_RULES = {
        default: [/^(.+?)\s*[-_|]\s*.*$/],
        'youtube.com': [/^(.+?)\s*-\s*YouTube$/],
        'bilibili.com': [/^(.+?)\s*[-_|]\s*哔哩哔哩.*$/],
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
            const acceptable = value => {
                const t = clean(value);
                if (!t || t.length > 40) return '';
                if (/^(作者|主页|查看|更多|最新|全部|登录|注册|首页|未命名作者|未识别作者)$/i.test(t)) return '';
                return t;
            };
            try {
                const u = new URL(window.location.href);
                const isAuthorPage = /^\/author\/\d+(?:\/|$)/.test(u.pathname);
                const selectors = [
                    '.blogger-name-text', '.author-name', '.author-name-text',
                    '.blogger-name', '.author-header .name', '.author-info .name',
                    '.author-profile .name', '[class*="author"] [class*="name"]'
                ];
                if (isAuthorPage) {
                    for (const sel of selectors) {
                        const el = document.querySelector(sel);
                        if (el) { const t = acceptable(el.textContent); if (t) return t; }
                    }
                    const title = String(document.title || '').split(/[|｜]/)[0].replace(/的最新发布.*$/, '').trim();
                    const t = acceptable(title);
                    if (t) return t;
                }
                for (const sel of ['meta[name="author"]', 'meta[property="article:author"]', 'meta[name="og:article:author"]']) {
                    const el = document.querySelector(sel);
                    const c = el && el.getAttribute('content');
                    if (c && !/^https?:\/\//i.test(c)) { const t = acceptable(c); if (t) return t; }
                }
                const links = document.querySelectorAll('a[href*="/author/"]');
                for (const a of links) {
                    const href = a.getAttribute('href') || '';
                    if (!/\/author\/\d+/.test(href)) continue;
                    const t = acceptable(a.textContent || a.getAttribute('title') || '');
                    if (t) return t;
                }
                for (const sel of selectors) {
                    const el = document.querySelector(sel);
                    if (el) { const t = acceptable(el.textContent); if (t) return t; }
                }
                const title = String(document.title || '');
                const lm = title.match(/^(.+?)的最新发布/);
                if (lm) { const t = acceptable(lm[1]); if (t) return t; }
            } catch (_) {}
            return '';
        },
        localAuthorLabel(download) {
            const raw = download && (download.authorName || download.author);
            return String(raw || '').trim() || '未识别作者';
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

        async call(method, path, data, retry = true) {
            const { cfg, token, apiKey } = await this.ensureToken();
            const base = this.baseUrl(cfg);
            let res = await this.rawRequest(method, base + path, data, token, 15000, apiKey);
            if (res.status === 401 && retry && !apiKey && cfg.username && cfg.password) {
                const fresh = await this.login(cfg);
                this.saveConfig({ token: fresh });
                res = await this.rawRequest(method, base + path, data, fresh);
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
        async matchFolders(prefixes, accountId, options) {
            const arr = (Array.isArray(prefixes) ? prefixes : [prefixes]).map(x => String(x || '').trim()).filter(Boolean);
            const payload = { prefixes: arr, limit: 40 };
            const aid = Number(accountId);
            if (Number.isFinite(aid) && aid !== 0) payload.account_id = aid;
            const opt = options || {};
            if (opt.ignoreScope) payload.ignore_scope = true;
            else if (opt.scopeMode) payload.scope_mode = String(opt.scopeMode);
            if (opt.volume) payload.volume = opt.volume;
            return this.call('POST', '/api/downloader/match-folders', payload);
        },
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
        async listStorageAccounts() {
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
            try { const lp = await this.call('POST', '/api/litepan/accounts', {}); (lp.accounts || []).forEach(add); } catch (_) {}
            try { const sa = await this.call('GET', '/api/storage/accounts'); ((sa && sa.data) || []).forEach(a => { if (a && a.is_active !== false) add(a); }); } catch (_) {}
            try {
                const ls = await this.call('GET', '/api/local/status');
                if (ls && ls.configured) add({ id: -2, name: ls.name || (ls.account && ls.account.name) || '本地硬盘', native_local: true, driver: 'localfs' });
            } catch (_) {}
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
        async startSubscription(id) {
            return this.call('POST', '/api/subscriptions/' + encodeURIComponent(id) + '/start', {});
        },
        async stopSubscription(id) {
            return this.call('POST', '/api/subscriptions/' + encodeURIComponent(id) + '/stop', {});
        },
        async previewSubscription(url) {
            return this.call('POST', '/api/subscriptions/preview', { url });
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
            const initialResolution = Utils.normalizeResolutionLabel(meta.resolution || Utils.guessResolutionFromText((customTitle || '') + ' ' + url));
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
                if (!download.resolution) download.resolution = Utils.guessResolutionFromText((download.title || '') + ' ' + (download.selectedVideoUrl || download.url || '')) || '';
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
            this._resProbeTried = new Set();
            this.magnet = null;
            this.taskSearchQuery = '';
            this.init();
        }
        setDownloadManager(manager) { this.downloadManager = manager; this.updateSummary?.(); }

        init() {
            this.createContainer();
            this.createFloatingButton();
            this.createSubFloatingButton();
            this.createPanel();
            this.injectStyles();
            this.createSettingsPanel();
            this.createPushModal();
            this.createSubscriptionModal();
            this.createFolderPickerModal();
            this.createPlayerModal();
            this.recordTab = Utils.getConfig().defaultRecordTab === 'backend' ? 'backend' : 'local';
            this.bindEvents();
            this.syncPinLastFolderAuthor();
            this.container.style.display = 'none';
            this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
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
            this.floatingButton.title = 'M3U8 视频监测';
            this.floatingButton.setAttribute('role', 'button');
            this.floatingButton.setAttribute('aria-label', '打开 M3U8 视频监测');
            const baseShadow = '0 16px 38px rgba(67,56,202,.46),0 3px 10px rgba(2,6,23,.35),inset 0 1px 0 rgba(255,255,255,.55),inset 0 -10px 22px rgba(30,27,75,.28)';
            const hoverShadow = '0 20px 46px rgba(79,70,229,.56),0 4px 12px rgba(2,6,23,.4),inset 0 1px 0 rgba(255,255,255,.65),inset 0 -10px 22px rgba(30,27,75,.24)';
            this.floatingButton.style.cssText = `
                all: initial; position: fixed; z-index: 2147483647;
                top: 18px; right: 18px; left: auto; bottom: auto;
                width: 58px; height: 58px;
                cursor: pointer; display: flex; align-items: center; justify-content: center;
                border-radius: 19px;
                background: linear-gradient(145deg, #8b93ff 0%, #5b5bf5 42%, #7c3aed 100%);
                border: 1px solid rgba(255,255,255,.42);
                box-shadow: ${baseShadow};
                transition: transform .18s cubic-bezier(.2,.8,.2,1), box-shadow .18s ease, filter .18s ease;
                user-select: none; touch-action: none;
            `;
            this.floatingButton.innerHTML = `
                <span style="position:absolute;inset:0;border-radius:inherit;background:linear-gradient(155deg,rgba(255,255,255,.34) 0%,rgba(255,255,255,.06) 42%,rgba(255,255,255,0) 62%);pointer-events:none;"></span>
                <span style="position:absolute;inset:5px;border-radius:15px;border:1px solid rgba(255,255,255,.17);pointer-events:none;"></span>
                <svg width="29" height="29" viewBox="0 0 24 24" fill="none" style="position:relative;z-index:1;filter:drop-shadow(0 2px 3px rgba(30,27,75,.32));">
                    <rect x="3.25" y="4.25" width="17.5" height="15.5" rx="4.2" fill="rgba(255,255,255,.13)" stroke="white" stroke-width="1.55"/>
                    <path d="M10 8.7 15.6 12 10 15.3z" fill="white" stroke="none"/>
                    <path d="M7.2 17.6h9.6" stroke="rgba(255,255,255,.7)" stroke-width="1.4" stroke-linecap="round"/>
                </svg>
            `;

            this.badge = document.createElement('div');
            this.badge.style.cssText = `
                position: absolute; top: -5px; right: -5px;
                min-width: 21px; height: 21px; padding: 0 5px;
                display: flex; align-items: center; justify-content: center;
                border: 2px solid #0b1020; border-radius: 999px;
                background: linear-gradient(135deg,#fb7185,#e11d48);
                color: #fff; font-size: 11px; font-weight: 750; line-height: 1;
                box-shadow: 0 4px 10px rgba(244,63,94,.45);
                box-sizing: border-box;
            `;
            this.badge.textContent = '0';
            this.badge.style.display = 'none';
            this.floatingButton.appendChild(this.badge);

            let dragged = false;
            this.floatingButton.addEventListener('mouseenter', () => {
                this.floatingButton.style.transform = 'translateY(-2px) scale(1.04)';
                this.floatingButton.style.boxShadow = hoverShadow;
                this.floatingButton.style.filter = 'saturate(1.08) brightness(1.04)';
            });
            this.floatingButton.addEventListener('mouseleave', () => {
                this.floatingButton.style.transform = 'none';
                this.floatingButton.style.boxShadow = baseShadow;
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
                this.subFloatingButton.style.boxShadow = hoverShadow;
                this.subFloatingButton.style.filter = 'saturate(1.08) brightness(1.04)';
            });
            this.subFloatingButton.addEventListener('mouseleave', () => {
                this.subFloatingButton.style.transform = 'none';
                this.subFloatingButton.style.boxShadow = baseShadow;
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
                            <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2.8" y="4.2" width="18.4" height="15.6" rx="4"></rect><path d="m10 8.6 6 3.4-6 3.4z" fill="currentColor" stroke="none"></path></svg>
                        </div>
                        <div class="m3u8-brand-copy">
                            <div class="m3u8-brand-title">M3U8 超级下载器 <span class="m3u8-brand-ver">v6.8.9</span></div>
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
                #m3u8-downloader-pro-container .m3u8-header { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:16px 16px 15px 18px; color:#fff; cursor:default !important; border-bottom:1px solid rgba(148,163,184,.1); background:radial-gradient(ellipse at 0% 0%,rgba(99,102,241,.34),transparent 58%),radial-gradient(ellipse at 100% 0%,rgba(56,189,248,.16),transparent 55%),linear-gradient(120deg,#161f36,#0f172a) !important; }
                #m3u8-downloader-pro-container .m3u8-brand { display:flex; align-items:center; gap:11px; min-width:0; }
                #m3u8-downloader-pro-container .m3u8-brand-icon { width:42px; height:42px; display:grid; place-items:center; flex:none; border-radius:13px; color:#fff; background:linear-gradient(145deg,#818cf8,#6366f1 55%,#7c3aed); box-shadow:0 8px 20px rgba(79,70,229,.36),inset 0 1px 0 rgba(255,255,255,.35); }
                #m3u8-downloader-pro-container .m3u8-brand-copy { min-width:0; }
                #m3u8-downloader-pro-container .m3u8-brand-title { display:flex; align-items:center; gap:7px; font-size:14.5px; font-weight:800; letter-spacing:.15px; white-space:nowrap; color:#f8fafc; }
                #m3u8-downloader-pro-container .m3u8-brand-ver { padding:1px 6px; border:1px solid rgba(129,140,248,.28); border-radius:999px; background:rgba(99,102,241,.13); color:#a5b4fc; font-size:9px; font-weight:700; letter-spacing:.2px; }
                #m3u8-downloader-pro-container .m3u8-brand-subtitle { margin-top:5px; color:#93a2bd; font-size:10.5px; letter-spacing:.1px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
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
                #m3u8-downloader-pro-container #m3u8-close-btn:hover { background:rgba(244,63,94,.16); border-color:rgba(244,63,94,.32); color:#fda4af; }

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
                #m3u8-downloader-pro-container .m3u8-player-title { min-width:0; color:#f8fafc; font-size:13px; font-weight:700; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
                #m3u8-downloader-pro-container .m3u8-player-stage { position:relative; flex:1; min-height:200px; display:flex; align-items:center; justify-content:center; background:#000; }
                #m3u8-downloader-pro-container #m3u8-player-video { display:block; width:100%; max-height:74vh; background:#000; outline:none; }
                #m3u8-downloader-pro-container .m3u8-player-msg { position:absolute; inset:0; display:none; align-items:center; justify-content:center; padding:24px; background:rgba(2,6,16,.78); color:#fca5a5; font-size:12.5px; line-height:1.6; text-align:center; pointer-events:none; }
                #m3u8-downloader-pro-container .m3u8-player-foot { min-height:30px; padding:8px 14px; color:#8b9ab3; font-size:10.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; border-top:1px solid rgba(148,163,184,.08); }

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
                #m3u8-downloader-pro-container .m3u8-push-sec { display:flex; flex-direction:column; gap:10px; padding:13px; border:1px solid rgba(148,163,184,.14); border-radius:15px; background:linear-gradient(150deg,rgba(30,41,59,.55),rgba(13,20,36,.78)); }
                #m3u8-downloader-pro-container .m3u8-push-sec-title { color:#eef2ff; font-size:12.5px; font-weight:700; }
                #m3u8-downloader-pro-container .m3u8-push-sec-title span { margin-left:6px; color:#7f8da6; font-size:10.5px; font-weight:500; }
                #m3u8-downloader-pro-container .m3u8-push-prefixes { display:flex; flex-wrap:wrap; gap:7px; }
                #m3u8-downloader-pro-container .m3u8-push-prefix { padding:6px 11px; border:1px solid rgba(129,140,248,.26); border-radius:999px; background:rgba(99,102,241,.1); color:#c7d2fe; font-size:11.5px; font-weight:650; cursor:pointer; transition:all .15s; }
                #m3u8-downloader-pro-container .m3u8-push-prefix:hover { border-color:rgba(129,140,248,.55); background:rgba(99,102,241,.18); }
                #m3u8-downloader-pro-container .m3u8-push-prefix.on { border-color:transparent; background:linear-gradient(135deg,#6366f1,#4f46e5); color:#fff; box-shadow:0 4px 12px rgba(79,70,229,.3); }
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
                        flex:none; width:118px; display:flex; flex-direction:column; gap:6px; padding:12px 9px;
                        border-right:1px solid rgba(148,163,184,.11); background:rgba(6,10,20,.42);
                    }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn {
                        all:unset; box-sizing:border-box; position:relative; display:flex; align-items:center; gap:8px; width:100%;
                        padding:9px 8px 9px 10px; border:1px solid transparent; border-radius:11px; cursor:pointer; color:#9fb0c8;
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
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy b { font-size:10.5px; font-weight:700; line-height:1.25; white-space:nowrap; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-copy small { font-size:8.5px; line-height:1.25; color:#75849e; white-space:nowrap; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-btn.is-active .m3u8-settings-nav-copy small { color:#a9b6d4; }
                    #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav-dot {
                        position:absolute; top:8px; right:8px; width:6px; height:6px; border-radius:50%; background:#64748b;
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
                    #m3u8-downloader-pro-container .m3u8-res-badge {
                        display:inline-flex; align-items:center; justify-content:center; padding:1px 6px; border-radius:999px;
                        border:1px solid rgba(129,140,248,.35); background:rgba(99,102,241,.16); color:#c7d2fe;
                        font-size:9.5px; font-weight:750; line-height:1.55; white-space:nowrap;
                    }
                    @media(max-width:520px) {
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-head { padding:12px 13px 11px; }
                        #m3u8-downloader-pro-container #m3u8-settings-panel .m3u8-settings-nav { width:104px; padding:10px 7px; }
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
                        <div><b>下载设置</b><small>下载与发送 · 记录与清理 · 后端连接</small></div>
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
                        <button type="button" class="m3u8-settings-nav-btn" data-settings-tab="backend" role="tab" aria-selected="false">
                            <span class="m3u8-settings-nav-ico"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.2 18.5h9.6a4.2 4.2 0 0 0 .8-8.3 6 6 0 0 0-11.5 1.6 3.6 3.6 0 0 0 1.1 6.7z"></path></svg></span>
                            <span class="m3u8-settings-nav-copy"><b>后端连接</b><small>Ark-push</small></span>
                            <i class="m3u8-settings-nav-dot" id="m3u8-settings-backend-dot"></i>
                        </button>
                    </aside>
                    <div class="m3u8-settings-main">
                        <section class="m3u8-settings-page" data-settings-page="download">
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
                                <div class="m3u8-settings-card-note">超过保留条数的旧已完成记录会自动清理，不会删除已保存的视频文件。</div>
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
            const next = ['download', 'records', 'backend'].includes(tab) ? tab : 'download';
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

            const authSelect = this.settingsPanel.querySelector('#setting-backend-auth');
            authSelect?.addEventListener('change', () => this.syncBackendAuthFields());
            this.syncBackendAuthFields();

            this.settingsPanel.querySelector('#m3u8-close-settings-btn').addEventListener('click', () => this.closeSettings());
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
                Utils.saveConfig({
                    maxConcurrent: Math.max(1, Math.min(32, parseInt(slider.value, 10) || 8)),
                    fileNamePrefix: this.settingsPanel.querySelector('#setting-prefix')?.value || '',
                    localRecordRetention: localRetention,
                    backendRecordRetention: backendRetention,
                    defaultRecordTab
                });
                this.saveBackendForm();
                this.recordTabTouched = false;
                this.recordTab = defaultRecordTab;
                this.syncRecordTabs();
                this.downloadManager?.scheduleRetentionPrune();
                this.showToast('设置已保存');
                this.closeSettings();
                await this.saveBackendRetentionSettings(backendRetention);
                this.refreshBackendTasks();
                this.syncBackendUi();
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

        renderBackendStatus(text, state = 'idle') {
            const statusEl = this.settingsPanel?.querySelector('#m3u8-backend-status');
            if (!statusEl) return;
            const cls = state === 'on' ? 'm3u8-conn-dot on' : (state === 'err' ? 'm3u8-conn-dot err' : 'm3u8-conn-dot');
            statusEl.innerHTML = '<i class="' + cls + '"></i><span>' + Utils.escapeHTML(text) + '</span>';
            const navDot = this.settingsPanel.querySelector('#m3u8-settings-backend-dot');
            if (navDot) navDot.className = 'm3u8-settings-nav-dot' + (state === 'on' ? ' on' : (state === 'err' ? ' err' : ''));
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
            this.setSettingsTab(this.settingsTab || 'download');
            if (this.panel) this.panel.style.display = '';
            if (this.floatingButton) this.floatingButton.style.display = 'none';
            if (this.subFloatingButton) this.subFloatingButton.style.display = 'none';
            this.isVisible = true;
            const config = Utils.getConfig();
            const defaultRecordEl = this.settingsPanel.querySelector('#setting-default-record-tab');
            if (defaultRecordEl) defaultRecordEl.value = config.defaultRecordTab === 'backend' ? 'backend' : 'local';
            this.settingsPanel.querySelector('#setting-concurrent').value = config.maxConcurrent;
            this.settingsPanel.querySelector('#setting-concurrent-val').textContent = config.maxConcurrent;
            this.backendRetentionEditing = false;
            this.setRetentionInputs('local', config.localRecordRetention);
            const initialBackend = this.backendRecordRetention || config.backendRecordRetention;
            this.setRetentionInputs('backend', initialBackend);
            this.updateBackendRetentionStatus(Backend.isConfigured()
                ? ('后端当前：' + Utils.retentionSummary(initialBackend))
                : '未连接后端：仅保存在本地设置，连接后端后再次保存生效', Backend.isConfigured() ? 'ok' : 'warn');
            this.refreshBackendRetentionSettings(true);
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

        closeSettings() { this.settingsPanel.style.display = 'none'; }

        createPushModal() {
            this.pushModal = document.createElement('div');
            this.pushModal.id = 'm3u8-push-overlay';
            this.pushModal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.68);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);';
            this.pushModal.innerHTML = `
                <div class="m3u8-push-dialog" role="dialog" aria-modal="true" aria-label="后端推送选择保存位置">
                    <div class="m3u8-push-head">
                        <div>
                            <div class="m3u8-push-title">Ark 后端推送 · 选择保存位置</div>
                            <div class="m3u8-push-desc">按网页标题开头前缀自动匹配后端文件夹，选择后推送到对应目录</div>
                        </div>
                        <button type="button" class="m3u8-icon-btn" id="m3u8-push-close" aria-label="关闭">✕</button>
                    </div>
                    <div class="m3u8-push-body">
                        <div class="m3u8-push-titlebox" id="m3u8-push-titlebox"></div>
                        <div class="m3u8-push-sec">
                            <div class="m3u8-push-sec-title">搜索范围 <span id="m3u8-push-scope-desc">固定卷搜索只在所选目录下匹配，全局搜索跨全部存储账号与本地硬盘</span></div>
                            <div class="m3u8-push-row">
                                <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-scope-vol">卷搜索</button>
                                <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-scope-global">全局搜索</button>
                                <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-scope-pick">选择卷…</button>
                                <span class="m3u8-push-hint" id="m3u8-push-scope-label">正在读取后端搜索范围…</span>
                            </div>
                            <div class="m3u8-push-manual" id="m3u8-push-scope-picker" hidden>
                                <div class="m3u8-push-manual-row">
                                    <select id="m3u8-push-scope-account"></select>
                                    <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-scope-up">↩ 上一层</button>
                                </div>
                                <div class="m3u8-push-scope-path" id="m3u8-push-scope-path">当前:根目录</div>
                                <div class="m3u8-push-scope-dirs" id="m3u8-push-scope-dirs"></div>
                                <div class="m3u8-push-row">
                                    <button type="button" class="m3u8-push-btn primary" id="m3u8-push-scope-use">使用当前目录</button>
                                    <button type="button" class="m3u8-push-btn ghost" id="m3u8-push-scope-cancel">取消</button>
                                    <span class="m3u8-push-hint" id="m3u8-push-scope-pick-hint"></span>
                                </div>
                            </div>
                        </div>
                        <div class="m3u8-push-sec">
                            <div class="m3u8-push-sec-title">① 标题前缀候选 <span>点击切换检索关键词</span></div>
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
                                <span class="m3u8-push-hint" id="m3u8-push-manual-hint"></span>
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
                this.matchPushFolders({ auto: true });
            });
            q('#m3u8-push-scope-vol').addEventListener('click', () => this.setPushScopeMode('volume'));
            q('#m3u8-push-scope-global').addEventListener('click', () => this.setPushScopeMode('global'));
            q('#m3u8-push-scope-pick').addEventListener('click', () => {
                const box = q('#m3u8-push-scope-picker');
                if (!box.hidden) { box.hidden = true; return; }
                this.openPushScopePicker();
            });
            q('#m3u8-push-scope-up').addEventListener('click', () => this.pushScopeUp());
            q('#m3u8-push-scope-account').addEventListener('change', (e) => {
                const p = this.pushState;
                if (!p || !p.scopePicker) return;
                const aid = Number(e.target.value) || 0;
                if (!aid) return;
                p.scopePicker.accountId = aid;
                p.scopePicker.stack = [];
                p.scopePicker.path = '';
                p.scopePicker.seq = (p.scopePicker.seq || 0) + 1;
                this.pushScopeNav('', []);
            });
            q('#m3u8-push-scope-use').addEventListener('click', () => this.selectPushScopeCurrent());
            q('#m3u8-push-scope-cancel').addEventListener('click', () => { q('#m3u8-push-scope-picker').hidden = true; });
            q('#m3u8-push-manual-toggle').addEventListener('click', async () => {
                const box = q('#m3u8-push-manual');
                box.hidden = !box.hidden;
                if (!box.hidden) await this.loadPushManualAccounts();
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

        createSubscriptionModal() {
            if (!document.getElementById('m3u8-sub-compact-style')) {
                const st = document.createElement('style');
                st.id = 'm3u8-sub-compact-style';
                st.textContent = '#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-push-dialog{width:min(760px,94vw);max-height:94vh}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-modes{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:8px}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice{display:flex;flex-direction:column;align-items:flex-start;gap:3px;padding:9px 11px;border:1px solid rgba(148,163,184,.2);border-radius:11px;background:rgba(255,255,255,.035);color:#cbd5e1;text-align:left;cursor:pointer;font-family:inherit;transition:border-color .15s,background .15s,box-shadow .15s}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice b{font-size:12px;font-weight:700;color:#e2e8f0;line-height:1.35}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice span{font-size:10.5px;line-height:1.45;color:#8492a8}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice:hover{border-color:rgba(129,140,248,.45);background:rgba(99,102,241,.1)}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on{border-color:rgba(129,140,248,.82);background:linear-gradient(135deg,rgba(99,102,241,.3),rgba(79,70,229,.18));box-shadow:inset 0 0 0 1px rgba(129,140,248,.25)}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on b{color:#fff}'
                    + '\n#m3u8-downloader-pro-container #m3u8-sub-overlay .m3u8-sub-choice.on span{color:#c7d2fe}';
                (document.head || document.documentElement).appendChild(st);
            }
            this.subModal = document.createElement('div');
            this.subModal.id = 'm3u8-sub-overlay';
            this.subModal.style.cssText = 'position:fixed;inset:0;z-index:2147483647;display:none;align-items:center;justify-content:center;padding:16px;background:rgba(2,6,16,.68);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);';
            this.subModal.innerHTML = [
                '<div class="m3u8-push-dialog" role="dialog" aria-modal="true" aria-label="添加订阅下载">',
                '  <div class="m3u8-push-head">',
                '    <div>',
                '      <div class="m3u8-push-title">Ark 后端订阅 · 自动追更下载</div>',
                '      <div class="m3u8-push-desc">订阅当前作者主页，后台检测到新作品后自动匹配文件夹并推送到 Ark-push 下载；添加后默认未启用，点击「启用」后才开始下载</div>',
                '    </div>',
                '    <button type="button" class="m3u8-icon-btn" id="m3u8-sub-close" aria-label="关闭">✕</button>',
                '  </div>',
                '  <div class="m3u8-push-body">',
                '    <div class="m3u8-push-titlebox" id="m3u8-sub-authorbox">正在识别当前作者主页…</div>',
                '    <div class="m3u8-push-sec">',
                '      <div class="m3u8-push-sec-title">订阅模式 <span>与后端订阅窗口一致，读取作者后按当前爬虫模式显示</span></div>',
                '      <div class="m3u8-sub-modes" id="m3u8-sub-modes"></div>',
                '      <div class="m3u8-push-hint" id="m3u8-sub-mode-hint"></div>',
                '    </div>',
                '    <div class="m3u8-push-sec">',
                '      <div class="m3u8-push-sec-title">自动匹配文件夹 <span>优先作者名；匹配不到再按作品标题前 2~5 字</span></div>',
                '      <div class="m3u8-push-hint">匹配关键词（作者名优先，点击切换检索关键词）</div>',
                '      <div class="m3u8-push-prefixes" id="m3u8-sub-prefixes"></div>',
                '      <div class="m3u8-push-match" id="m3u8-sub-match">读取作者后自动匹配后端文件夹…</div>',
                '      <div class="m3u8-push-cands" id="m3u8-sub-cands"></div>',
                '      <div class="m3u8-push-row">',
                '        <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-match-refresh">🔄 刷新匹配</button>',
                '        <span class="m3u8-push-hint" id="m3u8-sub-match-hint"></span>',
                '      </div>',
                '      <div class="m3u8-push-hint" id="m3u8-sub-scope-hint">正在读取自动文件夹匹配搜索范围…</div>',
                '      <div class="m3u8-push-hint" id="m3u8-sub-default-hint">正在读取默认订阅下载文件夹…</div>',
                '      <div class="m3u8-push-targetbox" id="m3u8-sub-targetbox">读取作者后显示保存位置。</div>',
                '      <div class="m3u8-push-row">',
                '        <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-manual-toggle">📁 手动选择文件夹</button>',
                '        <span class="m3u8-push-hint">弹窗选择存储账号与文件夹，支持新建文件夹</span>',
                '      </div>',
                '      <div class="m3u8-push-manual" id="m3u8-sub-manual-opts" hidden>',
                '        <div class="m3u8-push-hint" id="m3u8-sub-manual-label"></div>',
                '        <div class="m3u8-push-row">',
                '          <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-manual-repick">📁 重新选择文件夹</button>',
                '          <button type="button" class="m3u8-push-btn ghost" id="m3u8-sub-manual-clear">改回自动匹配</button>',
                '          <span class="m3u8-push-hint">手动指定后，该订阅所有作品保存到此目录</span>',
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
            q('#m3u8-sub-modes').addEventListener('click', (e) => {
                const btn = e.target.closest('[data-sub-mode]');
                const st = this.subState;
                if (!btn || !st) return;
                const allowed = (st.modes && st.modes.length ? st.modes : this.defaultSubModes()).map(m => m.value);
                if (allowed.length && !allowed.includes(btn.dataset.subMode)) return;
                this.setSubMode(btn.dataset.subMode);
            });
            q('#m3u8-sub-match-refresh').addEventListener('click', () => this.subAutoMatch());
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
                const t = this.subNormalizeTarget((st.candidates || [])[Number(btn.dataset.candIdx)]);
                if (!t) return;
                st.folderMode = 'auto';
                st.manualTarget = null;
                st.preferred = this.subSameTarget(st.preferred, t) ? null : t;
                this.subRenderCandidates();
                this.subRenderTargetBox();
            });
            q('#m3u8-sub-manual-toggle').addEventListener('click', () => this.openManualFolderPicker());
            q('#m3u8-sub-manual-repick').addEventListener('click', () => this.openManualFolderPicker());
            q('#m3u8-sub-manual-clear').addEventListener('click', () => {
                const st = this.subState;
                if (!st) return;
                st.folderMode = 'auto';
                st.manualTarget = null;
                this.subRenderTargetBox();
                this.subRenderCandidates();
            });
            q('#m3u8-sub-submit').addEventListener('click', () => this.submitSubscriptionModal());
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && this.subModal && this.subModal.style.display === 'flex'
                    && !(this.folderPicker && this.folderPicker.style.display === 'flex')) this.closeSubModal();
            });
        }

        closeSubModal() {
            if (!this.subModal) return;
            if (this.subState) this.subState.matchSeq = (this.subState.matchSeq || 0) + 1;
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
                this.subSettings = { configured: !!d.configured, default_target: d.default_target || null };
            } catch (_) {
                this.subSettings = { configured: false, default_target: null };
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

        subPrefixesForPreview(pv) {
            const kw = pv && Array.isArray(pv.match_keywords)
                ? pv.match_keywords.filter(x => typeof x === 'string' && x.trim())
                : [];
            if (kw.length) return kw.slice(0, 16);
            const title = (pv && pv.latest && pv.latest.length && pv.latest[0].title)
                || (pv && pv.first && pv.first.title) || '';
            const author = String((pv && pv.author_name) || '').trim();
            const out = [];
            if (author) out.push(author);
            for (const p of Utils.buildTitlePrefixes(title)) {
                if (!out.includes(p)) out.push(p);
            }
            return out.slice(0, 8);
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
            box.innerHTML = list.map((pref, i) =>
                '<button type="button" class="m3u8-push-prefix' + (pref === st.activePrefix ? ' on' : '') + '" data-prefix-idx="' + i + '">' + Utils.escapeHTML(pref) + '</button>'
            ).join('');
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
                const pref = it.matched_prefix ? '<span class="m3u8-push-tag">' + Utils.escapeHTML(it.matched_prefix) + '</span>' : '';
                const label = it.name || t.path.split('/').pop() || t.path || '文件夹';
                return '<button type="button" class="m3u8-push-cand' + (on ? ' on' : '') + '" data-cand-idx="' + i + '">'
                    + '<span class="m3u8-push-radio"></span>'
                    + '<span class="m3u8-push-cand-body">'
                    + '<span class="m3u8-push-cand-name">' + Utils.escapeHTML(label) + pref + '</span>'
                    + '<span class="m3u8-push-cand-path">' + Utils.escapeHTML(t.account_name + ' · ' + (t.path || '根目录')) + '</span>'
                    + '</span></button>';
            }).join('');
            if (hintEl) hintEl.textContent = '点击候选可固定保存到该文件夹；不选则优先按作者名匹配，作者名匹配不到再按标题前缀匹配';
        }

        subRenderTargetBox() {
            const st = this.subState;
            if (!st || !this.subModal) return;
            const box = this.subModal.querySelector('#m3u8-sub-targetbox');
            if (!box) return;
            this.subRenderManualBox();
            if (st.folderMode === 'manual' && st.manualTarget && st.manualTarget.account_id) {
                box.className = 'm3u8-push-targetbox on';
                box.innerHTML = '已手动选择保存文件夹<b>' + Utils.escapeHTML((st.manualTarget.account_name || ('账号 #' + st.manualTarget.account_id)) + ' / ' + (st.manualTarget.path || '根目录')) + '</b>';
                return;
            }
            if (st.preferred) {
                box.className = 'm3u8-push-targetbox on';
                box.innerHTML = '已选择候选文件夹（固定保存）<b>' + Utils.escapeHTML(st.preferred.account_name + ' / ' + (st.preferred.path || '根目录')) + '</b>';
                return;
            }
            const first = (st.candidates || []).map(it => this.subNormalizeTarget(it)).find(Boolean);
            if (first) {
                box.className = 'm3u8-push-targetbox';
                box.innerHTML = '自动匹配文件夹<b>' + Utils.escapeHTML(first.account_name + ' / ' + (first.path || '根目录')) + '</b><span class="m3u8-push-hint">不固定候选：优先按作者名匹配，作者名匹配不到再按标题前缀匹配，均未命中时使用默认订阅下载文件夹。</span>';
            } else {
                box.className = 'm3u8-push-targetbox';
                box.innerHTML = '匹配不到文件夹时使用默认订阅下载文件夹<b>' + Utils.escapeHTML(this.subDefaultLabel()) + '</b>';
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
                    this.subRenderTargetBox();
                    this.subRenderCandidates();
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
            const groups = (Array.isArray(st.matchGroups) && st.matchGroups.length)
                ? st.matchGroups
                : (st.prefixes || []).map(x => [x]);
            if (!groups.length) {
                st.candidates = [];
                if (matchEl) { matchEl.className = 'm3u8-push-match warn'; matchEl.textContent = '没有可用的匹配关键词；将自动使用默认订阅下载文件夹。'; }
                this.subRenderCandidates();
                this.subRenderTargetBox();
                if (btn) btn.disabled = false;
                return;
            }
            const authorName = String((st.preview && st.preview.author_name) || '').trim();
            const authorFirst = !!(authorName && groups[0] && groups[0].length === 1 && groups[0][0] === authorName);
            const ruleDesc = st.crawler && st.crawler.folder_match && st.crawler.folder_match.description
                ? String(st.crawler.folder_match.description)
                : '优先按作者名匹配文件夹；作者名匹配不到时，按作品标题前 2~5 字的前缀匹配';
            if (matchEl) {
                matchEl.className = 'm3u8-push-match';
                matchEl.textContent = (authorFirst ? '正在按作者名优先自动匹配后端文件夹…' : '正在按匹配规则自动匹配后端文件夹…');
            }
            if (cands) cands.innerHTML = '<div class="m3u8-push-hint">正在匹配…</div>';
            try {
                let found = [];
                let foundPrefix = '';
                for (const grp of groups) {
                    if (this.subState !== st || seq !== st.matchSeq) return;
                    const res = await Backend.matchFolders(grp);
                    if (this.subState !== st || seq !== st.matchSeq) return;
                    const items = Array.isArray(res.items) ? res.items : [];
                    if (items.length) {
                        found = items;
                        foundPrefix = (items[0] && items[0].matched_prefix) || grp[0] || '';
                        break;
                    }
                }
                if (this.subState !== st || seq !== st.matchSeq) return;
                if (foundPrefix) st.activePrefix = foundPrefix;
                st.candidates = found;
                this.subRenderPrefixes();
                this.subRenderCandidates();
                this.subRenderTargetBox();
                if (matchEl) {
                    if (found.length) {
                        matchEl.className = 'm3u8-push-match ok';
                        matchEl.textContent = '已按「' + (foundPrefix || st.activePrefix) + '」匹配 ' + found.length + ' 个候选文件夹，请选择保存位置（不选则按规则自动匹配，匹配不到时使用默认文件夹）：';
                    } else {
                        matchEl.className = 'm3u8-push-match warn';
                        matchEl.textContent = '当前匹配规则均未命中后端文件夹（' + ruleDesc + '），将自动使用默认订阅下载文件夹；可切换关键词或手动选择文件夹。';
                    }
                }
            } catch (err) {
                if (this.subState !== st || seq !== st.matchSeq) return;
                st.candidates = [];
                this.subRenderCandidates();
                this.subRenderPrefixes();
                this.subRenderTargetBox();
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
            if (matchEl) { matchEl.className = 'm3u8-push-match'; matchEl.textContent = '正在检索「' + pref + '」匹配的后端文件夹…'; }
            if (cands) cands.innerHTML = '<div class="m3u8-push-hint">正在匹配…</div>';
            try {
                const res = await Backend.matchFolders([pref]);
                if (this.subState !== st || seq !== st.matchSeq) return;
                const items = Array.isArray(res.items) ? res.items : [];
                st.candidates = items;
                this.subRenderCandidates();
                this.subRenderTargetBox();
                if (matchEl) {
                    if (items.length) {
                        matchEl.className = 'm3u8-push-match ok';
                        matchEl.textContent = '已匹配「' + pref + '」' + items.length + ' 个候选文件夹，请选择保存位置（不选则自动匹配，匹配不到时使用默认文件夹）：';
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
            const visible = [this.subModal, this.folderPicker, this.defaultModal, this.pushModal, this.playerModal]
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
                    this.subSettings = { configured: !!d.configured, default_target: d.default_target || null };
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
            await this.loadSubSettings();
            if (!this.subSettings.configured) {
                if (this.subModal && this.subModal.style.display === 'flex') this.subModal.style.display = 'none';
                this.openDefaultFolderDialog('add');
                return;
            }
            const st = {
                authorUrl: author.url,
                authorId: author.id,
                preview: null,
                mode: 'resume',
                crawler: null,
                crawlerId: '',
                modes: this.defaultSubModes(),
                matchGroups: [],
                folderMode: 'auto',
                preferred: null,
                prefixes: [],
                activePrefix: '',
                candidates: [],
                matchSeq: 0,
                accounts: [],
                accountsLoaded: false,
                manualAccount: 0,
                manualAccountName: '',
                manualTarget: null,
                submitting: false
            };
            this.subState = st;
            const q = sel => this.subModal.querySelector(sel);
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
            q('#m3u8-sub-scope-hint').textContent = '正在读取自动文件夹匹配搜索范围…';
            q('#m3u8-sub-default-hint').textContent = '默认订阅下载文件夹：' + this.subDefaultLabel() + '（匹配不到时自动保存到这里）';
            q('#m3u8-sub-submit').disabled = false;
            q('#m3u8-sub-submit').textContent = '添加订阅';
            this.renderSubModalModes();
            this.subRenderTargetBox();
            this.ensureOverlayHost();
            this.subModal.style.display = 'flex';
            try {
                const res = await Backend.previewSubscription(author.url);
                if (this.subState !== st) return;
                const pv = res.preview || {};
                st.preview = pv;
                st.crawler = pv.crawler || null;
                st.crawlerId = (st.crawler && st.crawler.id) || '';
                st.matchGroups = Array.isArray(pv.match_groups)
                    ? pv.match_groups.map(g => (Array.isArray(g) ? g : [g]).map(x => String(x || '').trim()).filter(Boolean)).filter(g => g.length)
                    : [];
                st.modes = this.subModesForPreview(pv);
                if (!st.modes.some(m => m.value === st.mode)) st.mode = st.modes[0].value;
                const latest = Array.isArray(pv.latest) && pv.latest.length ? pv.latest[0].title : '';
                const existing = pv.existing;
                q('#m3u8-sub-authorbox').innerHTML =
                    '<b>作者：</b>' + Utils.escapeHTML(pv.author_name || ('作者 #' + author.id)) +
                    ' · 共 ' + (Number(pv.posts_count) || 0) + ' 篇作品' +
                    (latest ? '<br><span style="color:#8fa0bb">最新：</span>' + Utils.escapeHTML(latest) : '') +
                    (existing ? '<br><span style="color:#fbbf24">该作者已有订阅（' + (existing.mode === 'full' ? '全新订阅' : '续接订阅') + '），可先在面板或后端删除后再重新添加</span>' : '');
                if (existing) {
                    q('#m3u8-sub-submit').disabled = true;
                    q('#m3u8-sub-submit').textContent = '该作者已订阅';
                }
                if (this.subState !== st) return;
                st.prefixes = this.subPrefixesForPreview(pv);
                st.activePrefix = st.prefixes.length ? st.prefixes[0] : '';
                this.renderSubModalModes();
                this.subRenderPrefixes();
                await this.subAutoMatch();
            } catch (err) {
                if (this.subState !== st) return;
                q('#m3u8-sub-authorbox').innerHTML = '<b>作者主页：</b>' + Utils.escapeHTML(author.url) +
                    '<br><span style="color:#fbbf24">读取作者主页失败：' + Utils.escapeHTML(err.message || String(err)) + '</span>';
            }
            try {
                const s = await Backend.getSettings();
                if (this.subState !== st) return;
                const scope = s.match_scope || { mode: 'global', volume: null };
                const vol = scope.volume;
                const scopeTxt = scope.mode === 'volume' && vol
                    ? ('卷搜索 · ' + (vol.account_name || ('账号 ' + vol.account_id)) + ' / ' + (vol.path || '根目录'))
                    : '全局搜索（跨全部存储账号与本地硬盘）';
                q('#m3u8-sub-scope-hint').textContent = '自动文件夹匹配搜索范围：' + scopeTxt;
            } catch (_) {
                if (this.subState === st) q('#m3u8-sub-scope-hint').textContent = '自动匹配沿用后端 M3U8 推送设置中的自动文件夹匹配搜索范围';
            }
            this.renderSubModalModes();
        }

        defaultSubModes() {
            return [
                { value: 'full', label: '全新订阅', description: '从最早的作品开始按顺序下载全部历史作品，之后持续跟踪新作品。' },
                { value: 'resume', label: '续接订阅', description: '跳过已有的历史作品，只下载订阅后新发布的作品。' }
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
                const crawlerName = st.crawler && st.crawler.name ? ('订阅模式由爬虫「' + st.crawler.name + '」定义，与后端订阅窗口一致，可点击切换') : '与后端订阅窗口一致，可点击切换订阅模式';
                hint.textContent = (active.description || '') + (active.description ? ' · ' : '') + crawlerName;
            }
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
            const manualMode = st.folderMode === 'manual';
            const payload = {
                url: st.authorUrl,
                crawler_id: st.crawlerId || '',
                mode: st.mode,
                folder_mode: manualMode ? 'manual' : 'auto',
                auto_create_folder: false,
                folder_name: ''
            };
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
                this.showToast('已添加订阅：' + (it.author_name || '作者') + '（默认未启用，请点击「启用」开始自动下载）', 3800);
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
                        <button type="button" class="m3u8-icon-btn" id="m3u8-player-close" aria-label="关闭播放器">✕</button>
                    </div>
                    <div class="m3u8-player-stage">
                        <video id="m3u8-player-video" controls playsinline preload="metadata"></video>
                        <div class="m3u8-player-msg" id="m3u8-player-msg"></div>
                    </div>
                    <div class="m3u8-player-foot" id="m3u8-player-foot"></div>
                </div>`;
            this.container.appendChild(this.playerModal);
            this.playerModal.querySelector('#m3u8-player-close').addEventListener('click', () => this.closePlayer());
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
            const video = this.playerModal?.querySelector('#m3u8-player-video');
            if (video) {
                try { video.pause(); } catch (_) {}
                video.onerror = null;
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
        }

        openPlayerModal(title) {
            if (!this.playerModal) this.createPlayerModal();
            this.closePlayer();
            if (!this.playerModal) return null;
            const titleEl = this.playerModal.querySelector('#m3u8-player-title');
            if (titleEl) titleEl.textContent = title || '播放';
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            if (foot) foot.textContent = '';
            this.playerModal.style.display = 'flex';
            return this.playerModal.querySelector('#m3u8-player-video');
        }

        showPlayerMessage(text) {
            const msg = this.playerModal?.querySelector('#m3u8-player-msg');
            if (!msg) { this.showToast(text, 3200); return; }
            msg.textContent = text;
            msg.style.display = 'flex';
        }

        getMpegtsLib() {
            try {
                if (typeof mpegts !== 'undefined' && mpegts) return mpegts;
                if (typeof unsafeWindow !== 'undefined' && unsafeWindow && unsafeWindow.mpegts) return unsafeWindow.mpegts;
            } catch (_) {}
            return null;
        }

        playMediaBlob(blob, title, ext, mime) {
            const video = this.openPlayerModal(title);
            if (!video) return;
            const url = URL.createObjectURL(blob);
            this.playerObjectUrl = url;
            const foot = this.playerModal.querySelector('#m3u8-player-foot');
            if (foot) foot.textContent = `${title}${blob.size ? ' · ' + Utils.formatSize(blob.size) : ''}`;
            const normalizedExt = String(ext || '').toLowerCase();
            const isTs = normalizedExt === 'ts' || /mp2t/i.test(mime || '');
            const lib = isTs ? this.getMpegtsLib() : null;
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
            video.src = url;
            video.onerror = () => this.showPlayerMessage(isTs
                ? '浏览器无法直接播放 .ts 文件，且 mpegts.js 不可用；请使用本地播放器'
                : '浏览器无法直接播放该视频格式，请改用本地播放器');
            const p = video.play();
            if (p && p.catch) p.catch(() => {});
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
                this.playMediaBlob(file, download.title || fileName, ext, file.type || download.outputMime || '');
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
            const p = video.play();
            if (p && p.catch) p.catch(() => {});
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

        async openPushDialog(url, title, extra) {
            if (!Backend.isConfigured()) {
                this.showToast('请先在设置中填写后端地址，并配置 API Key 或登录账号', 3000);
                this.openSettings();
                return;
            }
            const prefixes = Utils.buildTitlePrefixes(title);
            const meta = extra && typeof extra === 'object' ? extra : {};
            const resolution = Utils.normalizeResolutionLabel(meta.resolution || this.getKnownResolution(url) || Utils.guessResolutionFromText((title || '') + ' ' + (url || '')) || '');
            this.pushState = {
                url,
                title,
                resolution,
                prefixes,
                activePrefix: prefixes.length ? prefixes[prefixes.length - 1] : '',
                candidates: [],
                manualCandidates: [],
                accounts: [],
                selected: null,
                searchSeq: 0,
                scope: { mode: 'global', volume: null },
                scopeLoaded: false,
                scopePicker: { accounts: [], accountId: 0, stack: [], path: '', seq: 0 }
            };
            const p = this.pushState;
            const q = sel => this.pushModal.querySelector(sel);
            q('#m3u8-push-titlebox').innerHTML =
                '<b>网页标题：</b>' + Utils.escapeHTML(title) +
                (resolution ? '<br><span style="color:#8fa0bb">分辨率：</span>' + Utils.escapeHTML(resolution) : '') +
                (prefixes.length ? '<br><span style="color:#8fa0bb">标题前缀候选：</span>' + Utils.escapeHTML(prefixes.join(' / ')) : '');
            q('#m3u8-push-cands').innerHTML = '';
            q('#m3u8-push-manual-cands').innerHTML = '';
            q('#m3u8-push-manual').hidden = true;
            q('#m3u8-push-manual-hint').textContent = '';
            q('#m3u8-push-scope-picker').hidden = true;
            q('#m3u8-push-scope-pick-hint').textContent = '';
            q('#m3u8-push-folder-kw').value = '';
            q('#m3u8-push-folder-path').value = '';
            q('#m3u8-push-match-hint').textContent = '';
            const manualAccSel = q('#m3u8-push-account');
            manualAccSel.innerHTML = '<option value="0">全部存储账号</option>';
            delete manualAccSel.dataset.filled;
            this.renderPushPrefixes();
            this.renderPushScope();
            this.renderPushTargetBox();
            this.ensureOverlayHost();
            this.pushModal.style.display = 'flex';
            try {
                const d = await Backend.getSettings();
                if (this.pushState !== p) return;
                p.scope = this.normalizeMatchScope(d && d.match_scope);
            } catch (_) {}
            if (this.pushState !== p) return;
            p.scopeLoaded = true;
            this.renderPushScope();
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
                return '<button type="button" class="m3u8-push-prefix' + (pref === p.activePrefix ? ' on' : '') + '" data-prefix-idx="' + i + '">' + Utils.escapeHTML(pref) + '</button>';
            }).join('');
            box.querySelectorAll('[data-prefix-idx]').forEach(btn => btn.addEventListener('click', () => {
                const pref = p.prefixes[Number(btn.dataset.prefixIdx)];
                if (!pref || pref === p.activePrefix) return;
                p.activePrefix = pref;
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
                const prefix = it.matched_prefix ? '<span class="m3u8-push-tag">' + Utils.escapeHTML(it.matched_prefix) + '</span>' : '';
                const label = it.name || t.path.split('/').pop() || t.path || '文件夹';
                return '<button type="button" class="m3u8-push-cand' + (on ? ' on' : '') + '" data-cand-idx="' + i + '">'
                    + '<span class="m3u8-push-radio"></span>'
                    + '<span class="m3u8-push-cand-body">'
                    + '<span class="m3u8-push-cand-name">' + Utils.escapeHTML(label) + prefix + '</span>'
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
            const list = opts.auto ? p.prefixes.slice().reverse() : [p.activePrefix].filter(Boolean);
            if (!list.length) {
                matchEl.className = 'm3u8-push-match warn';
                matchEl.textContent = '没有可用的标题前缀，可手动选择文件夹或使用默认目录';
                this.renderPushPrefixes();
                return;
            }
            matchEl.className = 'm3u8-push-match';
            matchEl.textContent = opts.auto ? '正在按标题前缀自动匹配后端文件夹…' : ('正在检索「' + p.activePrefix + '」匹配的后端文件夹…');
            hintEl.textContent = '正在请求后端…';
            try {
                let items = [];
                let foundPrefix = '';
                let matchErrors = [];
                for (const prefix of list) {
                    if (seq !== p.searchSeq) return;
                    const res = await Backend.matchFolders([prefix]);
                    if (seq !== p.searchSeq) return;
                    if (Array.isArray(res.errors) && res.errors.length) matchErrors = res.errors;
                    const got = Array.isArray(res.items) ? res.items : [];
                    if (got.length) { items = got; foundPrefix = prefix; break; }
                }
                if (seq !== p.searchSeq) return;
                if (foundPrefix) p.activePrefix = foundPrefix;
                else if (!p.activePrefix && p.prefixes.length) p.activePrefix = p.prefixes[p.prefixes.length - 1];
                p.candidates = items;
                if (items.length) p.selected = this.normalizePushTarget(items[0]);
                this.renderPushPrefixes();
                this.renderPushCandidatesInto(candsEl, items, false);
                if (items.length) {
                    matchEl.className = 'm3u8-push-match ok';
                    matchEl.textContent = '已匹配「' + p.activePrefix + '」' + items.length + ' 个候选文件夹，请选择保存位置：';
                    hintEl.textContent = '点击候选可切换；也可用下方「手动选择文件夹」';
                } else {
                    matchEl.className = 'm3u8-push-match warn';
                    matchEl.textContent = '没找到匹配「' + (p.activePrefix || p.title) + '」的文件夹，可换一个前缀候选、手动选择或使用默认目录'
                        + (matchErrors.length ? '（' + matchErrors[0] + '）' : '');
                    hintEl.textContent = matchErrors.length ? matchErrors[0] : '';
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

        addDetectedVideo(url, type = 'm3u8') {
            if (this.detectedVideos.has(url)) return;
            const title = Utils.extractTitle();
            this.detectedVideos.set(url, { id: Utils.generateId(), url, type, title });
            // 只记录并显示悬浮窗角标，绝不自动下载/推送；必须用户打开面板、进入推送弹窗选择目录并确认后才开始下载。
            this.updateVideosList();
            this.updateBadge();
            this.probeDetectedMediaResolutions();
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
            this.detectedVideos.forEach((video, url) => {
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
                        <button type="button" class="m3u8-download-btn" data-url="${safeUrl}">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10m-4-4 4 4 4-4"></path><path d="M5 19h14"></path></svg><span>下载到本地</span>
                        </button>${pushButton}
                    </div>
                `;
                list.appendChild(item);
            });

            list.querySelectorAll('.m3u8-pin-last-btn[data-pin-url]').forEach(btn => btn.addEventListener('click', () => this.togglePinLastFolder()));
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
                    return `<div class="m3u8-fold-group${open ? ' open' : ''}" data-backend-fold-group="${Utils.escapeHTML(g.key)}">
                        <div class="m3u8-fold-head" data-backend-fold-toggle="${Utils.escapeHTML(g.key)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
                            <span class="m3u8-fold-arrow">▸</span>
                            <span class="m3u8-fold-name">📁 ${Utils.escapeHTML(g.name)}</span>
                            <span class="m3u8-fold-latest"><span class="m3u8-fold-tag">最近下载</span><b title="${Utils.escapeHTML(latestName)}">${Utils.escapeHTML(latestName)}</b><span class="m3u8-status-pill" style="color:${lst.color};"><i></i>${Utils.escapeHTML(latestState)}</span>${latestResBadge}${latestDurBadge}${latestTime ? `<span class="m3u8-fold-time">${Utils.escapeHTML(latestTime)}</span>` : ''}</span>
                            <span class="m3u8-fold-count">共 ${g.items.length} 条</span>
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

        resolveMediaResolution(url, title) {
            const known = this.getKnownResolution(url);
            if (known) return known;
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
            if (!changed) return;
            if (this.detectedVideos && this.detectedVideos.size) this.updateVideosList();
            if (this.recordTab === 'backend' && this.backendTasks && this.backendTasks.length) this.renderBackendTasks();
            if (this.panel) this.updateDownloads();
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
                if (this.getKnownResolution(url)) continue;
                if (this._mediaProbeTried.has(url)) continue;
                if (!/^https?:\/\//i.test(url) || !/\.m3u8?(?:$|[?#])/i.test(url)) continue;
                pending.push({ url, title: (video && video.title) || '' });
                if (pending.length >= 6) break;
            }
            for (const item of pending) {
                this._mediaProbeTried.add(item.url);
                try {
                    const meta = await Utils.probeM3u8(item.url, 8000);
                    let changed = this.trackResolutionMeta(item.url, meta);
                    if (!changed && !(meta && meta.resolution)) {
                        const guess = Utils.guessResolutionFromText((item.title || '') + ' ' + item.url);
                        if (guess && !this.getKnownResolution(item.url)) {
                            this.rememberResolutionForUrl(item.url, guess);
                            changed = true;
                        }
                    }
                    if (changed && this.detectedVideos.size) this.updateVideosList();
                } catch (_) {}
            }
        }

        getVisibleDownloads() {
            if (!this.downloadManager) return [];
            const q = this.taskSearchQuery || '';
            return this.downloadManager.getDownloads().filter(d => this.recordFilterMatchesLocal(d) && (!q || `${d.title || ''} ${d.url || ''} ${d.status || ''} ${d.error || ''} ${this.localAuthorLabel(d)}`.toLowerCase().includes(q)));
        }

        updateDownloads() {
            if (!this.downloadManager) return;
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
                    return `<div class="m3u8-fold-group${open ? ' open' : ''}" data-local-author-group="${Utils.escapeHTML(g.author)}">
                        <div class="m3u8-fold-head" data-local-group-toggle="${Utils.escapeHTML(g.author)}" role="button" tabindex="0" aria-expanded="${open ? 'true' : 'false'}">
                            <span class="m3u8-fold-arrow">▸</span>
                            <span class="m3u8-fold-name">👤 ${Utils.escapeHTML(g.author)}</span>
                            <span class="m3u8-fold-latest"><span class="m3u8-fold-tag">最近下载</span><b title="${Utils.escapeHTML(latest.title || '')}">${Utils.escapeHTML(latest.title || '未命名')}</b><span class="m3u8-status-pill" style="color:${latestStatus.color};"><i></i>${Utils.escapeHTML(latestState)}</span>${latestResBadge}${latestDurBadge}<span class="m3u8-fold-time">${Utils.escapeHTML(latestTime)}</span></span>
                            <span class="m3u8-fold-count">共 ${g.items.length} 条</span>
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
    class VideoSniffer {
        constructor(ui) {
            this.ui = ui;
            this.detectedUrls = new Set();
            this.interceptXHR();
            this.interceptFetch();
            setInterval(() => {
                document.querySelectorAll('video').forEach(v => {
                    const rawUrl = v.currentSrc || v.src;
                    if (rawUrl && /\.m3u8?(?:$|[?#])/i.test(rawUrl) && !this.detectedUrls.has(rawUrl)) {
                        this.detectedUrls.add(rawUrl);
                        this.ui.addDetectedVideo(rawUrl);
                    }
                });
            }, 2000);
        }
        interceptXHR() {
            const origOpen = XMLHttpRequest.prototype.open;
            const origSend = XMLHttpRequest.prototype.send;
            XMLHttpRequest.prototype.open = function(method, url) { this._url = url; return origOpen.apply(this, arguments); };
            XMLHttpRequest.prototype.send = function() {
                this.addEventListener('load', () => {
                    let isManifest = false;
                    try {
                        isManifest = typeof this.responseText === 'string' && this.responseText.trimStart().startsWith('#EXTM3U');
                    } catch (_) {
                        // responseType 为 arraybuffer/blob 时读取 responseText 可能抛错。
                    }
                    const requestUrl = typeof this._url === 'string' ? this._url : '';
                    if ((/\.m3u8?(?:$|[?#])/i.test(requestUrl) || isManifest) && !/\.js(?:$|[?#])/i.test(requestUrl)) {
                        VideoSniffer._detect?.(requestUrl);
                    }
                });
                return origSend.apply(this, arguments);
            };
            VideoSniffer._detect = (url) => {
                if (!this.detectedUrls.has(url)) { this.detectedUrls.add(url); this.ui.addDetectedVideo(url); }
            };
        }
        interceptFetch() {
            const origFetch = window.fetch;
            window.fetch = async (...args) => {
                const rawUrl = typeof args[0] === 'string' ? args[0] : args[0]?.url;
                let url = '';
                try { url = rawUrl ? new URL(rawUrl, window.location.href).href : ''; } catch (_) {}
                if (url && /\.m3u8?(?:$|[?#])/i.test(url) && !this.detectedUrls.has(url)) {
                    this.detectedUrls.add(url);
                    this.ui.addDetectedVideo(url);
                }
                return origFetch.apply(window, args);
            };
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
                    background:linear-gradient(135deg,rgba(15,23,42,.96),rgba(30,41,59,.96)); color:#f8fafc;
                    font-family:inherit; font-size:12px; font-weight:700; line-height:1; letter-spacing:.1px;
                    cursor:pointer; white-space:nowrap; user-select:none;
                    box-shadow:0 8px 22px rgba(2,6,23,.46),inset 0 1px 0 rgba(255,255,255,.13);
                    transition:transform .15s ease,background .15s ease,border-color .15s ease,box-shadow .15s ease;
                }
                #m3u8-magnet-layer .m3u8-magnet-bar:hover,
                #m3u8-magnet-layer .m3u8-magnet-bar.open {
                    background:linear-gradient(135deg,#4f46e5,#2563eb); border-color:rgba(165,180,252,.72);
                    box-shadow:0 10px 26px rgba(37,99,235,.42),inset 0 1px 0 rgba(255,255,255,.24);
                    transform:translateY(-1px);
                }
                #m3u8-magnet-layer .m3u8-magnet-ico { display:inline-flex; font-size:13px; line-height:1; }
                #m3u8-magnet-layer .m3u8-magnet-count {
                    display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 5px;
                    border-radius:999px; background:rgba(255,255,255,.2); color:#fff; font-size:10px; font-weight:800; line-height:1;
                }
                #m3u8-magnet-layer .m3u8-magnet-count[hidden] { display:none !important; }
                #m3u8-magnet-layer .m3u8-magnet-pop {
                    pointer-events:auto; position:absolute; top:calc(100% + 8px); right:0;
                    width:min(330px, calc(100vw - 20px)); padding:12px;
                    border:1px solid rgba(148,163,184,.2); border-radius:16px;
                    background:linear-gradient(165deg,#131c30 0%,#0b1222 58%,#070c17 100%); color:#e8edf7;
                    box-shadow:0 22px 54px rgba(0,0,0,.65),0 0 0 1px rgba(15,23,42,.6),inset 0 1px 0 rgba(255,255,255,.07);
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
                #m3u8-magnet-layer .m3u8-magnet-card-head { display:flex; align-items:center; justify-content:space-between; gap:8px; color:#e4e9ff; font-size:11.5px; font-weight:750; padding:0 1px 1px; }
                #m3u8-magnet-layer .m3u8-magnet-card-head > span:first-child { display:inline-flex; align-items:center; gap:6px; }
                #m3u8-magnet-layer .m3u8-magnet-meta { display:flex; align-items:center; gap:6px; flex-wrap:wrap; }
                #m3u8-magnet-layer .m3u8-magnet-badge {
                    display:inline-flex; align-items:center; justify-content:center; padding:2px 8px; border-radius:999px;
                    border:1px solid rgba(129,140,248,.45); background:linear-gradient(135deg,rgba(99,102,241,.28),rgba(79,70,229,.18)); color:#dbe2ff;
                    font-size:10px; font-weight:800; line-height:1.45; letter-spacing:.2px; white-space:nowrap;
                }
                #m3u8-magnet-layer .m3u8-magnet-dur {
                    display:inline-flex; align-items:center; gap:3px; color:#93a4bf; font-size:10px; font-weight:600; white-space:nowrap;
                    padding:2px 7px; border-radius:999px; background:rgba(148,163,184,.09); border:1px solid rgba(148,163,184,.14);
                }
                #m3u8-magnet-layer .m3u8-magnet-actions { display:flex; gap:8px; margin-top:1px; }
                #m3u8-magnet-layer .m3u8-magnet-btn {
                    all:unset; box-sizing:border-box; flex:1; min-width:0; display:inline-flex; align-items:center; justify-content:center; gap:5px;
                    height:36px; padding:0 10px; border-radius:10px; font-family:inherit; font-size:11.5px; font-weight:750; line-height:1;
                    color:#fff; cursor:pointer; white-space:nowrap; transition:filter .15s,transform .15s,box-shadow .15s;
                }
                #m3u8-magnet-layer .m3u8-magnet-btn.local { background:linear-gradient(135deg,#6366f1,#7c3aed); box-shadow:0 6px 16px rgba(99,102,241,.3),inset 0 1px 0 rgba(255,255,255,.2); }
                #m3u8-magnet-layer .m3u8-magnet-btn.push { background:linear-gradient(135deg,#0ea5e9,#2563eb); box-shadow:0 6px 16px rgba(37,99,235,.3),inset 0 1px 0 rgba(255,255,255,.2); }
                #m3u8-magnet-layer .m3u8-magnet-btn:hover { filter:brightness(1.1); transform:translateY(-1px); }
                #m3u8-magnet-layer .m3u8-magnet-btn:active { transform:translateY(0); }
                #m3u8-magnet-layer .m3u8-magnet-list { display:flex; flex-direction:column; gap:7px; max-height:280px; overflow-y:auto; scrollbar-width:thin; scrollbar-color:#36435d transparent; padding-right:1px; }
                #m3u8-magnet-layer .m3u8-magnet-item {
                    display:flex; flex-direction:column; gap:7px; padding:9px 10px; border:1px solid rgba(148,163,184,.15);
                    border-radius:11px; background:linear-gradient(150deg,rgba(255,255,255,.045),rgba(255,255,255,.018));
                    transition:border-color .15s,background .15s;
                }
                #m3u8-magnet-layer .m3u8-magnet-item:hover { border-color:rgba(129,140,248,.38); background:rgba(99,102,241,.09); }
                #m3u8-magnet-layer .m3u8-magnet-item-main { display:flex; align-items:center; gap:7px; min-width:0; }
                #m3u8-magnet-layer .m3u8-magnet-item-title {
                    flex:1; min-width:0; color:#e2e9f7; font-size:11px; font-weight:600; line-height:1.4;
                    white-space:nowrap; overflow:hidden; text-overflow:ellipsis;
                }
                #m3u8-magnet-layer .m3u8-magnet-item-actions { display:flex; gap:6px; justify-content:flex-end; }
                #m3u8-magnet-layer .m3u8-magnet-mini {
                    all:unset; box-sizing:border-box; display:inline-flex; align-items:center; justify-content:center; gap:4px;
                    height:26px; padding:0 11px; border-radius:8px; font-family:inherit; font-size:10px; font-weight:700; line-height:1;
                    color:#dbe2ff; background:rgba(99,102,241,.2); border:1px solid rgba(129,140,248,.36); cursor:pointer;
                    transition:filter .15s,background .15s,transform .15s; white-space:nowrap;
                }
                #m3u8-magnet-layer .m3u8-magnet-mini.push { color:#bae6fd; background:rgba(14,165,233,.16); border-color:rgba(56,189,248,.36); }
                #m3u8-magnet-layer .m3u8-magnet-mini:hover { filter:brightness(1.12); background:rgba(99,102,241,.32); transform:translateY(-1px); }
                #m3u8-magnet-layer .m3u8-magnet-mini.push:hover { background:rgba(14,165,233,.28); }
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
            return urls;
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
                if (info) this.ui.noteVideoStreamInfo(info);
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
            let duration = 0;
            try { if (Number.isFinite(video.duration) && video.duration > 0) duration = video.duration; } catch (_) {}
            const filenameTitle = Utils.extractTitle();
            const rawTitle = String(document.title || '').trim().replace(/\s+/g, ' ') || filenameTitle;
            if (bestMaster && bestMaster.variants && bestMaster.variants.length) {
                const variants = bestMaster.variants.slice().sort((a, b) =>
                    (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0));
                if (!duration && !bestMaster.duration && variants.length) {
                    try {
                        const vmeta = await Utils.probeM3u8(variants[0].url, 6000);
                        if (vmeta && vmeta.duration) duration = vmeta.duration;
                    } catch (_) {}
                }
                const streams = variants.map(v => ({
                    url: v.url,
                    label: Utils.resolutionLabelFromDimensions(v.width, v.height) || (v.name ? Utils.normalizeResolutionLabel(v.name) : ''),
                    height: Number(v.height) || 0,
                    width: Number(v.width) || 0,
                    bandwidth: Number(v.bandwidth) || 0
                }));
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
                streams: [{ url: mediaUrl, label, height: width > 0 && height > 0 ? Math.min(width, height) : height, width, bandwidth: 0 }],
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
            entry.bar.title = (info.title || '下载视频') + (info.streams.length > 1 ? ' · ' + info.streams.length + ' 个分辨率' : '');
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
            if (info.streams.length <= 1) {
                const s = info.streams[0] || {};
                const label = Utils.normalizeResolutionLabel(s.label || '');
                pop.innerHTML =
                    '<div class="m3u8-magnet-card">'
                    + '<div class="m3u8-magnet-top">'
                    + (label ? '<span class="m3u8-magnet-badge">' + esc(label) + '</span>' : '<span class="m3u8-magnet-badge">视频</span>')
                    + (dur ? '<span class="m3u8-magnet-dur">⏱ ' + esc(dur) + '</span>' : '')
                    + '</div>'
                    + '<div class="m3u8-magnet-card-title" title="' + esc(title) + '">' + esc(title) + '</div>'
                    + '<div class="m3u8-magnet-actions">'
                    + '<button type="button" class="m3u8-magnet-btn local" data-magnet-local="0">⬇ 本地下载</button>'
                    + '<button type="button" class="m3u8-magnet-btn push" data-magnet-push="0">☁ 推送到后端</button>'
                    + '</div></div>';
            } else {
                const durText = dur ? '⏱ ' + esc(dur) : '';
                pop.innerHTML =
                    '<div class="m3u8-magnet-card">'
                    + '<div class="m3u8-magnet-card-head"><span>选择清晰度</span>' + (durText ? '<span class="m3u8-magnet-dur">' + durText + '</span>' : '') + '</div>'
                    + '<div class="m3u8-magnet-list">'
                    + info.streams.map((s, i) =>
                        '<div class="m3u8-magnet-item">'
                        + '<div class="m3u8-magnet-item-main">'
                        + '<span class="m3u8-magnet-badge">' + esc(Utils.normalizeResolutionLabel(s.label || '') || s.label || '清晰度') + '</span>'
                        + '<span class="m3u8-magnet-item-title" title="' + esc(title) + '">' + esc(title) + '</span>'
                        + (dur ? '<span class="m3u8-magnet-dur">⏱ ' + esc(dur) + '</span>' : '')
                        + '</div>'
                        + '<div class="m3u8-magnet-item-actions">'
                        + '<button type="button" class="m3u8-magnet-mini" data-magnet-local="' + i + '">⬇ 本地下载</button>'
                        + '<button type="button" class="m3u8-magnet-mini push" data-magnet-push="' + i + '">☁ 推送到后端</button>'
                        + '</div></div>'
                    ).join('')
                    + '</div></div>';
            }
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
        }

        startLocal(video, entry, idx) {
            const info = entry && entry.info;
            const stream = info && info.streams ? info.streams[idx] : null;
            if (!stream || !stream.url) return;
            const title = info.filenameTitle || info.title || Utils.extractTitle();
            const url = info.isMaster && info.sourceUrl ? info.sourceUrl : stream.url;
            if (stream.label) this.ui.rememberResolutionForUrl(stream.url, stream.label);
            if (info.sourceUrl && stream.label) {
                const topLabel = info.isMaster && info.streams && info.streams[0] ? info.streams[0].label : stream.label;
                this.ui.rememberResolutionForUrl(info.sourceUrl, topLabel || stream.label);
            }
            try {
                if (this.ui.downloadManager) {
                    this.ui.downloadManager.addDownload(url, title, {
                        resolution: stream.label || '',
                        qualityHeight: Number(stream.height) || 0,
                        duration: this.effectiveDuration(video, info),
                        authorName: Utils.extractAuthorName() || ''
                    });
                }
            } catch (_) {}
            this.ui.showToast('已添加本地下载：' + (stream.label ? stream.label + ' · ' : '') + title, 3000);
            this.closePopover();
        }

        startPush(video, entry, idx, btn) {
            const info = entry && entry.info;
            const stream = info && info.streams ? info.streams[idx] : null;
            if (!stream || !stream.url) return;
            const title = info.filenameTitle || info.title || Utils.extractTitle();
            const label = Utils.normalizeResolutionLabel(stream.label || '');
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
        console.log('M3U8 超级下载器 Pro v6.8.9 已启动（视频磁吸下载、下载记录分辨率、后端连接门控、设置页面优化与默认记录页）');
    }

    document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', init) : init();
})();