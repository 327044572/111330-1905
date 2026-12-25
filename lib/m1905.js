/**
 * 1905 的解析逻辑：页面 -> 剧集 -> 各清晰度的播放地址。
 *
 * 全部照 1905 自己的网页接口走：
 *  - 普通视频：profile.m1905.com/mvod/getVideoinfo.php（sha1 签名，返回 null({...})）
 *  - VIP 视频：vip.1905.com/playerhtml5/formal（返回 fnCallback0({...})，锁定的集要有登录 Cookie）
 */

'use strict';

const crypto = require('crypto');
const net = require('./net');

const APP_ID = 'dde3d61a0411511d';
const PROFILE_URL = 'https://profile.m1905.com/mvod/getVideoinfo.php';
const VIP_URL = 'https://vip.1905.com/playerhtml5/formal';
const MAX_EPISODES = 800;

const FREE_QUALITIES = [
  { key: 'uhd', label: '超清' },
  { key: 'hd', label: '高清' },
  { key: 'sd', label: '标清' }
];

const VIP_QUALITIES = [
  { key: 'v1080pm3u8', label: '1080P' },
  { key: 'ipad800kbm3u8', label: '超清' },
  { key: 'm3u8ipad', label: '高清' },
  { key: 'm3u8iphone', label: '标清' }
];

/** 和 Python 的 quote(str, safe='') 一致：encodeURIComponent 不转 !'()* ，这里补上 */
function pyQuote(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function query(params) {
  return Object.keys(params).map((k) => k + '=' + pyQuote(params[k])).join('&');
}

function randomUuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const n = Math.floor(Math.random() * 16);
    if (c === 'y') return ((n & 3) | 8).toString(16);
    return n.toString(16);
  });
}

function randomPlayerId() {
  return randomUuid().replace(/-/g, '').slice(5, 20);
}

function signature(params) {
  const keys = Object.keys(params).filter((k) => k !== 'signature').sort();
  const raw = keys.map((k) => k + '=' + pyQuote(params[k])).join('&');
  return crypto.createHash('sha1').update(raw + '.' + APP_ID).digest('hex');
}

/** 从形如 null({...}) / fnCallback0({...}) 的响应里抠出 JSON 对象 */
function unwrapJson(text, hint) {
  const src = String(text || '').trim();
  const open = src.indexOf('{');
  const close = src.lastIndexOf('}');
  if (open < 0 || close <= open) {
    throw net.codeError('PARSE_FAILED', '1905 返回的内容看不懂（' + (hint || '接口') + '），可能接口变了');
  }
  const body = src.slice(open, close + 1);
  try {
    return JSON.parse(body);
  } catch (e) {
    try {
      return JSON.parse(body.replace(/,\s*([}\]])/g, '$1').replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":'));
    } catch (e2) {
      throw net.codeError('PARSE_FAILED', '1905 返回的数据格式不对（' + (hint || '接口') + '），可能接口变了');
    }
  }
}

function textOf(value) {
  return typeof value === 'string' ? value : '';
}

/* ---------------------------------- 链接识别 ---------------------------------- */

const PATTERNS = [
  { kind: 'sd', re: /^https?:\/\/www\.1905\.com\/(?:vod|video)\/play\/(\d+)\.shtml/i },
  { kind: 'mdb', re: /^https?:\/\/www\.1905\.com\/mdb\/film\/(\d+)/i },
  { kind: 'vip', re: /^https?:\/\/(?:vip\.1905\.com\/play\/(\d+)\.shtml|www\.1905\.com\/vip\/play\/(\d+)\.shtml)/i }
];

/** 从输入（可能是一段文字）里找出 1905 播放链接 */
function matchUrl(input) {
  const raw = String(input || '').replace(/\\/g, '/').trim();
  if (!raw) return null;
  const picked = raw.match(/https?:\/\/[^\s"'<>）)]+/i);
  const url = (picked ? picked[0] : raw).replace(/&amp;/g, '&');
  for (const p of PATTERNS) {
    const m = url.match(p.re);
    if (!m) continue;
    const id = m[1] || m[2];
    if (!id) continue;
    if (p.kind === 'vip') return { kind: 'vip', id, url: 'https://vip.1905.com/play/' + id + '.shtml' };
    return { kind: p.kind, id, url: url.split('?')[0] };
  }
  return null;
}

function is1905(input) {
  return /1905\.com/i.test(String(input || ''));
}

/* --------------------------------- 页面解析 --------------------------------- */

function metaCover(html) {
  const m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
  return m ? m[1] : '';
}

function cleanTitle(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#\d+;/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^《|》$/g, '')
    .replace(/[\\/:*?"<>|]/g, ' ');
}

function pageYear(html) {
  const m = html.match(/playerBox-info-year(?:[\s\S]{0,200}?)\(\s*(\d{4})\s*\)/i) ||
    html.match(/年份[^\d]{0,30}(\d{4})/) ||
    html.match(/header-wrapper-h1(?:[\s\S]{0,200}?)\(\s*(\d{4})\s*\)/i);
  return m ? m[1] : '';
}

/** 取 JS 配置里的字符串字段，兼容 `vid: "x"` 和 `"vid": "x"` 两种写法 */
function jsField(block, name) {
  const re = new RegExp('(?:^|[,{\\s])(?:"' + name + '"|' + name + ')\\s*:\\s*"([^"]*)"', 'i');
  const m = String(block || '').match(re);
  return m ? m[1] : '';
}

/** 截出某个 id 的 <div> 内部（数嵌套层数找配对的收尾标签），避免把后面的推荐列表也算进来 */
function htmlSection(html, id) {
  const src = String(html || '');
  const open = src.match(new RegExp('<div[^>]*id=["\']' + id + '["\'][^>]*>', 'i'));
  if (!open) return '';
  const start = open.index + open[0].length;
  const re = /<div\b[^>]*>|<\/div>/gi;
  re.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = re.exec(src))) {
    if (m.index - start > 400000) break;
    if (m[0].charAt(1) === '/') depth--;
    else depth++;
    if (depth === 0) return src.slice(start, m.index);
  }
  return src.slice(start, start + 400000);
}

function parseSdPage(html, url) {
  const cfg = html.match(/(?:VODCONFIG|VIDEOCONFIG)[\s\S]{0,3000}/i);
  const block = cfg ? cfg[0] : html;
  const vid = jsField(block, 'vid') || jsField(html, 'vid');
  if (!vid || !/^\d+$/.test(vid)) {
    throw net.codeError('NOT_SUPPORTED', '这个页面里找不到视频编号，可能是 1905 的专题或失效页面');
  }
  const title = cleanTitle(jsField(block, 'title') || jsField(html, 'title'));
  return {
    kind: 'sd',
    type: 'movie',
    title: title || ('1905视频 ' + vid),
    year: pageYear(html),
    cover: metaCover(html),
    sourceUrl: url,
    seriesId: '',
    episodes: [{ vid, ep: 1, free: true, title: '正片', url }]
  };
}

function parseVipPage(html, url, id) {
  const cover = metaCover(html);
  const year = pageYear(html);
  const seriesIdMatch = html.match(/CONFIG\s*\[\s*'vipid'\s*\]\s*=\s*['"](\d+)['"]/i) ||
    html.match(/vipid\s*[:=]\s*['"]?(\d+)['"]?/i);

  // dramaList 在页面里嵌了好几层 div，只取它自己的范围再逐个扫 <li>
  let listHtml = htmlSection(html, 'dramaList');
  if (!listHtml) {
    const at = html.search(/id=["']dramaList["']/i);
    if (at >= 0) listHtml = html.slice(at, at + 300000);
  }
  if (listHtml) {
    const titleMatch = html.match(/<h4[^>]+class=["']tv_title["'][^>]*>([^<]+)</i) ||
      html.match(/\btitle\s*:\s*"([^"]+)"/i);
    const episodes = [];
    const seen = new Set();
    const liRe = /<li([^>]*)>([\s\S]*?)<\/li>/gi;
    let m;
    while ((m = liRe.exec(listHtml)) && episodes.length < MAX_EPISODES) {
      const attrs = m[1] || '';
      const inner = m[2] || '';
      const link = inner.match(/vip\.1905\.com\/play\/(\d+)\.shtml/i) || inner.match(/\/play\/(\d+)\.shtml/i);
      if (!link) continue;
      const vid = link[1];
      if (seen.has(vid)) continue;
      seen.add(vid);
      const freeMatch = attrs.match(/is_free=["'](\d)["']/i);
      const epMatch = inner.match(/<span>(\d+)<\/span>/i);
      const ep = epMatch ? Number(epMatch[1]) : episodes.length + 1;
      episodes.push({
        vid,
        ep,
        free: freeMatch ? freeMatch[1] === '1' : false,
        title: '第' + ep + '集',
        url: 'https://vip.1905.com/play/' + vid + '.shtml'
      });
    }
    if (episodes.length) {
      const sorted = episodes.slice().sort((a, b) => a.ep - b.ep);
      return {
        kind: 'vip',
        type: 'series',
        title: cleanTitle(titleMatch ? titleMatch[1] : '') || ('1905剧集 ' + (seriesIdMatch ? seriesIdMatch[1] : id)),
        year,
        cover,
        sourceUrl: url,
        seriesId: seriesIdMatch ? seriesIdMatch[1] : '',
        episodes: sorted
      };
    }
  }

  // 不是剧集页：单集 / VIP 电影
  // VIP 电影页里有好几个 <h1>，第一个常常只是播放器浮层「试看已经结束，开通会员…」，
  // 直接取 h1 会把提示语当片名。优先用 <title> 标签（「刀尖—最新电影-高清在线-电影网」），再退回 h1。
  const pageTitle = html.match(/<title[^>]*>([^<]+)</i);
  const tagTitle = cleanTitle((pageTitle ? pageTitle[1] : '').split(/[—|｜]/)[0]);
  const h1List = Array.from(html.matchAll(/<h1[^>]*>([^<]+)</gi)).map((m) => cleanTitle(m[1]));
  const h1Title = h1List.filter((t) => t && !/试看|会员|登录|开通|1905电影网/i.test(t)).pop() || '';
  const movieTitle = html.match(/class=["']movie-title["'][\s\S]{0,80}?>([^<]+)/i);
  const usable = (t) => (t && !/试看|会员|登录|开通/i.test(t) ? t : '');
  const title = usable(tagTitle) || usable(cleanTitle(movieTitle ? movieTitle[1] : '')) || h1Title
    || ('1905 VIP ' + id);
  return {
    kind: 'vip',
    type: 'movie',
    title: cleanTitle(title) || ('1905 VIP ' + id),
    year,
    cover,
    sourceUrl: url,
    seriesId: seriesIdMatch ? seriesIdMatch[1] : '',
    episodes: [{ vid: id, ep: 1, free: false, title: '正片', url }]
  };
}

/** mdb 影片页：从「在线观看」里挑一个播放页 */
async function resolveMdb(app, id) {
  const coverUrl = 'https://www.1905.com/mdb/film/' + id + '/video';
  const res = await net.text(app, coverUrl, { referer: 'https://www.1905.com/', accept: 'text/html' });
  const html = res.text;
  const sdLinks = [];
  const vipLinks = [];
  const re = /(?:https?:)?\/\/([a-z.]*1905\.com)\/(?:vod|vip)?\/?(play|video\/play)\/(\d+)\.shtml/gi;
  let m;
  while ((m = re.exec(html))) {
    const host = m[1].toLowerCase();
    const playUrl = host.indexOf('vip.') === 0
      ? 'https://vip.1905.com/play/' + m[3] + '.shtml'
      : 'https://www.1905.com/vod/play/' + m[3] + '.shtml';
    const bucket = host.indexOf('vip.') === 0 ? vipLinks : sdLinks;
    if (bucket.indexOf(playUrl) < 0) bucket.push(playUrl);
  }
  if (!sdLinks.length && !vipLinks.length) {
    throw net.codeError('NOT_SUPPORTED', '这个影片页里没找到在线播放的入口，换一个播放页链接试试');
  }
  return (vipLinks[0] || sdLinks[0]).replace('vip.1905.com/play', 'vip.1905.com/play');
}

/** 解析一个链接，拿到剧集列表 */
async function parse(app, input, opts) {
  const o = opts || {};
  const match = matchUrl(input);
  if (!match) {
    throw net.codeError('NOT_SUPPORTED', '这不像是 1905 的播放链接，支持 www.1905.com/vod/play/…、mdb/film/… 和 vip.1905.com/play/…');
  }
  if (o.signal && o.signal.aborted) throw net.abortError();

  let target = match;
  if (match.kind === 'mdb') {
    const playUrl = await resolveMdb(app, match.id);
    target = matchUrl(playUrl);
    if (!target) throw net.codeError('NOT_SUPPORTED', '没找到可用的播放页');
  }

  const res = await net.text(app, target.url, {
    referer: 'https://www.1905.com/',
    accept: 'text/html,application/xhtml+xml',
    signal: o.signal
  });
  if (target.kind === 'vip') return parseVipPage(res.text, target.url, target.id);
  return parseSdPage(res.text, target.url);
}

/* -------------------------------- 清晰度地址 -------------------------------- */

function freeQualitiesFrom(data) {
  const out = [];
  for (const q of FREE_QUALITIES) {
    const host = textOf(data && data.quality && data.quality[q.key] && data.quality[q.key].host);
    const path = textOf(data && data.path && data.path[q.key] && data.path[q.key].path);
    const sign = textOf(data && data.sign && data.sign[q.key] && data.sign[q.key].sign);
    if (!host || !path) continue;
    let url;
    if (sign) url = host + sign + path;
    else if (path.indexOf('sign=') >= 0) url = host + path;
    else continue;
    url = url.replace(/\\/g, '').replace(/\\\//g, '/');
    if (!/^https?:/i.test(url)) continue;
    out.push({ key: q.key, label: q.label, url });
  }
  return out;
}

function vipQualitiesFrom(data) {
  const out = [];
  for (const q of VIP_QUALITIES) {
    const raw = textOf(data && data.path && data.path[q.key]);
    if (!raw) continue;
    const url = raw.replace(/\\/g, '').replace(/\\\//g, '/');
    if (!/^https?:/i.test(url)) continue;
    out.push({ key: q.key, label: q.label, url });
  }
  return out;
}

function playPageUrl(ep) {
  return ep && ep.url ? ep.url : 'https://www.1905.com/vod/play/' + ep.vid + '.shtml';
}

/** 普通视频接口：cid + 签名 -> 各清晰度 m3u8 */
async function freeInfo(app, ep, opts) {
  const o = opts || {};
  const now = Math.floor(Date.now() / 1000);
  const params = {
    cid: String(ep.vid),
    expiretime: now + 600,
    nonce: now,
    page: playPageUrl(ep),
    playerid: randomPlayerId(),
    type: 'hls',
    uuid: randomUuid()
  };
  params.signature = signature(params);
  const res = await net.text(app, PROFILE_URL + '?' + query(params), {
    referer: playPageUrl(ep),
    signal: o.signal,
    attempts: 2
  });
  const json = unwrapJson(res.text, '普通视频接口');
  const data = json.data || json;
  const qualities = freeQualitiesFrom(data);
  if (!qualities.length) {
    throw net.codeError('NO_PLAY_URL', '这个视频没拿到可用的播放地址，可能已下线或不支持下载');
  }
  return { title: cleanTitle(textOf(data.title)), qualities };
}

/** VIP 接口：vipid -> 各清晰度 m3u8；锁定的集需要登录 */
async function vipInfo(app, ep, opts) {
  const o = opts || {};
  const params = { vipid: String(ep.vid), playerid: randomPlayerId(), uuid: randomUuid(), callback: 'fnCallback0' };
  const res = await net.text(app, VIP_URL + '?' + query(params), {
    referer: playPageUrl(ep),
    signal: o.signal,
    attempts: 2
  });
  const json = unwrapJson(res.text, 'VIP 接口');
  const data = (json.data && typeof json.data === 'object') ? json.data : {};

  const statuses = [json.status, data.status].map((v) => Number(v) || 0);
  const blocked = statuses.indexOf(401) >= 0 || statuses.indexOf(402) >= 0 || statuses.indexOf(403) >= 0;
  const qualities = vipQualitiesFrom(data);
  if (!qualities.length) {
    if (blocked || /请登录|登录|会员|VIP/i.test(textOf(json.info) + textOf(data.info))) {
      throw net.codeError('NEED_LOGIN', '这集是 VIP 内容，要用 VIP 账号登录后才能下载。点右上角「登录」，登录完成会自动保存');
    }
    throw net.codeError('NO_PLAY_URL', '这集没拿到可用的播放地址，可能还未上线或需要更高等级会员');
  }
  return { title: cleanTitle(textOf(data.title)), qualities };
}

/** 解析某一集的所有清晰度（VIP 集先走 VIP 接口，失败的再退回普通接口） */
async function resolveEpisode(app, info, ep, opts) {
  const o = opts || {};
  if (info.kind === 'vip') {
    if (!ep.free) {
      return vipInfo(app, ep, o);
    }
    try {
      return await vipInfo(app, ep, o);
    } catch (err) {
      if (!err || err.code === 'ABORTED') throw err;
      return freeInfo(app, ep, o);
    }
  }
  return freeInfo(app, ep, o);
}

/** 探测哪些清晰度真的能下（有的清晰度没文件，提前剔掉比下到一半失败好） */
async function probe(app, qualities, opts) {
  const o = opts || {};
  const alive = [];
  for (const q of qualities) {
    if (o.signal && o.signal.aborted) throw net.abortError();
    try {
      const res = await net.text(app, q.url, { referer: playPageUrl(o.ep || { vid: '' }), signal: o.signal, attempts: 1, timeout: 12000 });
      if (/#EXTM3U/i.test(res.text)) alive.push(q);
    } catch (e) {
      if (e && e.code === 'ABORTED') throw e;
      // 这个清晰度不可用，跳过
    }
  }
  return alive;
}

/**
 * 一步到位：链接 -> 剧集信息 + 第一集的清晰度。
 * 取清晰度失败（比如第一集要 VIP）不算整体失败：剧集列表先给用户看，提示他登录或换集。
 */
async function inspect(app, input, opts) {
  const info = await parse(app, input, opts);
  const o = opts || {};
  const first = info.episodes[0];
  let qualities = [];
  let notice = '';
  let needLogin = false;
  try {
    const detail = await resolveEpisode(app, info, first, o);
    const alive = await probe(app, detail.qualities, { signal: o.signal, ep: first });
    qualities = (alive.length ? alive : detail.qualities).map((q) => ({ key: q.key, label: q.label }));
    if (!alive.length) notice = '这个清晰度暂时取不到播放列表，下载时会再试一次';
  } catch (err) {
    if (err && err.code === 'ABORTED') throw err;
    notice = (err && err.message) || '取清晰度失败';
    needLogin = !!(err && err.code === 'NEED_LOGIN');
  }
  return Object.assign({}, info, { qualities, notice, needLogin });
}

module.exports = {
  APP_ID,
  FREE_QUALITIES,
  VIP_QUALITIES,
  matchUrl,
  is1905,
  parse,
  parseSdPage,
  parseVipPage,
  resolveEpisode,
  probe,
  inspect,
  freeInfo,
  vipInfo,
  signature,
  pyQuote,
  randomUuid,
  randomPlayerId
};
