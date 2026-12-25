/**
 * 1905电影网：解析 1905 的播放页，选剧集和清晰度，直接下载。
 *
 * - 普通视频走 1905 自己的 getVideoinfo 接口（插件里自己算签名），VIP 剧集走 vip 播放接口。
 * - 所有请求都走插件自己的 Electron 会话（1905 的 CDN 会拦非浏览器请求），登录窗口也用同一个会话，
 *   登录一次之后 VIP 剧集就能下。
 * - 下载是 m3u8 分片并发拉取后按顺序拼接，有 FFmpeg 就顺便转成 MP4，没有就保留 .ts（播放器都能放）。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const util = require('./kit/main/util');
const { createApp } = require('./kit/main/app');
const net = require('./lib/net');
const m1905 = require('./lib/m1905');
const hls = require('./lib/hls');
const site = require('./lib/site');

const SETTINGS = {
  mp4: true
};

const PASSPORT_HOME = 'https://passport.1905.com/v2/?m=manage&a=home';
const DOWNLOAD_LIMIT = 2;
const MAX_EPISODES = 200;

const state = {
  limit: util.createLimiter(DOWNLOAD_LIMIT),
  parseAbort: null
};

/* --------------------------------- 登录状态 --------------------------------- */

function accountName(html) {
  const patterns = [
    /id=["']userName["'][^>]*>([^<]{1,40})</i,
    /class=["'][^"']*(?:user-name|userName|nick-name|nickname)[^"']*["'][^>]*>([^<]{1,40})</i,
    /"nickname"\s*:\s*"([^"\\]{1,40})"/i,
    /"userName"\s*:\s*"([^"\\]{1,40})"/i,
    /"username"\s*:\s*"([^"\\]{1,40})"/i
  ];
  for (const re of patterns) {
    const m = String(html || '').match(re);
    if (!m) continue;
    const name = m[1]
      .replace(/&nbsp;/g, ' ')
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();
    if (name && name.length <= 40 && !/^(登录|注册|退出|个人中心|首页)$/.test(name)) return name;
  }
  return '';
}

/** 登录检测：没有 Cookie 就没登录；有 Cookie 再去账号页确认，避免过期 Cookie 被当成登录 */
async function accountInfo(app) {
  const cookie = await net.cookieHeader(app, 'https://passport.1905.com/');
  if (!cookie) return { loggedIn: false, name: '' };
  try {
    const res = await net.text(app, PASSPORT_HOME, {
      referer: 'https://passport.1905.com/',
      accept: 'text/html,application/xhtml+xml',
      timeout: 15000,
      attempts: 1
    });
    if (/id=["']nologged["']/i.test(res.text)) return { loggedIn: false, name: '' };
    return { loggedIn: true, name: accountName(res.text) };
  } catch (err) {
    if (err && err.code === 'ABORTED') throw err;
    // 账号页暂时打不开时，有 Cookie 就先按登录处理，下载时再按真实结果提示
    return { loggedIn: true, name: '', uncertain: true };
  }
}

/* ---------------------------------- 工具函数 --------------------------------- */

function normalizeEp(raw, kind) {
  const r = raw || {};
  const vid = String(r.vid || '').replace(/\D/g, '').slice(0, 20);
  const ep = Math.max(1, Math.min(99999, Number(r.ep) || 1));
  const title = String(r.title || ('第' + ep + '集')).slice(0, 60);
  const fallbackUrl = kind === 'vip'
    ? 'https://vip.1905.com/play/' + vid + '.shtml'
    : 'https://www.1905.com/vod/play/' + vid + '.shtml';
  const url = /1905\.com/i.test(String(r.url || '')) ? String(r.url).split('?')[0] : fallbackUrl;
  return { vid, ep, free: !!r.free, title, url };
}

function exists(file) {
  try { return fs.existsSync(file); } catch (e) { return false; }
}

/** 同名文件换个名字：片名 - 1080P → 片名 - 1080P (2) */
function uniqueBase(dir, stem) {
  for (let i = 1; i < 10000; i++) {
    const candidate = path.join(dir, i === 1 ? stem : `${stem} (${i})`);
    if (!['.part', '.ts', '.mp4'].some((ext) => exists(candidate + ext))) return candidate;
  }
  return path.join(dir, stem);
}

/* ----------------------------------- 解析 ----------------------------------- */

async function parseLink(app, payload) {
  const p = payload || {};
  const text = String(p.url || '').slice(0, 4000).trim();
  if (!text) throw util.userError('先粘贴一个 1905 的播放页链接');
  if (!m1905.is1905(text)) throw util.userError('只支持 1905 的链接：www.1905.com/vod/play/…、mdb/film/…、vip.1905.com/play/…');

  if (state.parseAbort) state.parseAbort.abort();
  const controller = new AbortController();
  state.parseAbort = controller;
  try {
    const info = await m1905.inspect(app, text, { signal: controller.signal });
    const login = await accountInfo(app);
    return Object.assign({}, info, {
      loggedIn: login.loggedIn,
      accountName: login.name,
      total: info.episodes.length,
      freeCount: info.episodes.filter((e) => e.free).length
    });
  } finally {
    if (state.parseAbort === controller) state.parseAbort = null;
  }
}

async function episodeQualities(app, payload) {
  const p = payload || {};
  const kind = p.kind === 'vip' ? 'vip' : 'sd';
  const ep = normalizeEp(p.ep, kind);
  if (!ep.vid) throw util.userError('这一集没有视频编号');
  const detail = await m1905.resolveEpisode(app, { kind }, ep, {});
  const alive = await m1905.probe(app, detail.qualities, { ep });
  return {
    qualities: (alive.length ? alive : detail.qualities).map((q) => ({ key: q.key, label: q.label })),
    notice: alive.length ? '' : '这些清晰度暂时取不到播放列表，下载时会再试一次'
  };
}

/* ----------------------------------- 下载 ----------------------------------- */

async function runDownload(app, job, task) {
  if (job.signal.aborted) throw util.abortError();
  job.update({ percent: 0, text: '获取播放地址…', speed: 0 });

  const detail = await m1905.resolveEpisode(app, { kind: task.kind }, task.ep, { signal: job.signal });
  let chosen = detail.qualities.find((q) => q.key === task.quality);
  let fallback = false;
  if (!chosen) {
    chosen = detail.qualities[0];
    fallback = !!task.quality;
  }
  if (!chosen) throw util.userError('这集没有可用的清晰度，可能还没上线或需要更高等级会员');
  if (fallback) job.update({ text: `这个清晰度不可用，改用 ${chosen.label}` });

  const dir = task.type === 'series'
    ? app.subDir(util.sanitizeFilename(task.title, '1905剧集'))
    : app.downloadDir();
  fs.mkdirSync(dir, { recursive: true });
  const base = uniqueBase(dir, task.fileName);

  const result = await hls.download(app, {
    playlistUrl: chosen.url,
    outputBase: base,
    referer: task.ep.url,
    job,
    signal: job.signal
  });

  let finalPath = result.path;
  let remuxed = false;
  if (app.settings.get('mp4') !== false && result.container === 'ts') {
    job.update({ text: '转成 MP4…' });
    const conv = await hls.remuxIfPossible(app, result.path, { job, signal: job.signal });
    finalPath = conv.path;
    remuxed = conv.converted;
  }

  let size = result.size;
  try { size = fs.statSync(finalPath).size; } catch (e) { /* ignore */ }
  const ext = path.extname(finalPath).slice(1).toLowerCase();
  job.update({ percent: 100, speed: 0, text: '下载完成' });
  return {
    path: finalPath,
    size,
    container: ext || result.container,
    quality: chosen.key,
    qualityLabel: chosen.label,
    fallback,
    remuxed,
    segments: result.segments,
    seconds: result.seconds,
    video: detail.title || ''
  };
}

function startDownloads(app, payload) {
  const p = payload || {};
  const kind = p.kind === 'vip' ? 'vip' : 'sd';
  const type = p.type === 'series' ? 'series' : 'movie';
  const title = util.sanitizeFilename(String(p.title || '').trim(), '1905视频', 80);
  const cover = /^https:\/\//i.test(String(p.cover || '')) ? String(p.cover) : '';
  const quality = String(p.quality || '');
  const qualityLabel = String(p.qualityLabel || '') || '默认清晰度';

  // 重试按钮会把 job.retry.payload 原样再发一次，而宿主转发任务事件时对数据有层数上限，
  // 嵌在 episodes 数组里的字段会被清成空值，所以重试载荷是摊平的单集字段。
  const rawList = Array.isArray(p.episodes)
    ? p.episodes.slice(0, MAX_EPISODES)
    : (p.vid ? [{ vid: p.vid, ep: p.epNo, free: p.epFree, title: p.epTitle, url: p.epUrl }] : []);
  if (!rawList.length) throw util.userError('先选好要下载的集数');
  const episodes = rawList.map((raw) => normalizeEp(raw, kind)).filter((ep) => ep.vid);
  if (!episodes.length) throw util.userError('选中的集数没有可下载的视频编号');

  const started = [];
  for (const ep of episodes) {
    const name = type === 'series' ? `${title} ${ep.title}` : title;
    const fileName = util.sanitizeFilename(`${name} - ${qualityLabel}`, '1905视频');
    const retryPayload = {
      kind, type, title, cover, quality, qualityLabel,
      vid: ep.vid, epNo: ep.ep, epFree: ep.free, epTitle: ep.title, epUrl: ep.url
    };
    started.push(app.jobs.start({
      title: `${name}（${qualityLabel}）`,
      kind: 'video',
      source: ep.url,
      cover,
      meta: { vid: ep.vid, ep: ep.ep, quality },
      retry: { name: 'download', payload: retryPayload }
    }, (job) => state.limit(() => runDownload(app, job, {
      kind, type, title, quality, ep, fileName
    }))));
  }
  return { started: started.length };
}

/* ---------------------------------- 插件入口 --------------------------------- */

module.exports = createApp({
  title: '1905电影网',
  page: 'ui/index.html',
  width: 1080,
  height: 720,
  // FFmpeg 只用来把已经下好的 .ts 转成 MP4，未安装也能正常下载
  tools: ['ffmpeg'],
  settings: SETTINGS,
  login: {
    url: 'https://passport.1905.com/v2/?m=user&a=login&callback_url=https%3A%2F%2Fvip.1905.com%2F',
    cookieUrl: 'https://passport.1905.com/',
    doneMatch: '^https?://vip\\.1905\\.com/',
    check: (app) => accountInfo(app),
    width: 1000,
    height: 720
  },
  setup(app) {
    app.handle('parse', (p) => parseLink(app, p));
    app.handle('qualities', (p) => episodeQualities(app, p));
    app.handle('download', (p) => startDownloads(app, p));
    // 官网浏览：在插件自己的会话里开一个带地址栏的 1905 窗口，登录和下载共用同一份 Cookie
    app.handle('browse.open', (p) => site.open(app, p));
    app.handle('browse.take', () => site.take());
    app.handle('browse.status', () => site.status());
    app.handle('logout', async () => {
      await net.clearCookies(app);
      const login = await accountInfo(app);
      try { app.emit('accounts', await app.accountState()); } catch (e) { /* ignore */ }
      return { loggedIn: login.loggedIn, name: login.name };
    });
  },
  teardown() {
    if (state.parseAbort) state.parseAbort.abort();
    state.parseAbort = null;
    site.dispose();
  }
});
