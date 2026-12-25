/**
 * 官网浏览窗口：在插件自己的会话里打开 1905 官网，页面顶部浮一个地址栏。
 *
 * 为什么不在插件页面里用 iframe 嵌官网：1905 的页面回 `X-Frame-Options: DENY`，
 * 嵌进 iframe 只会是空白，而且 iframe 里的 Cookie 算第三方 Cookie，登录状态不一定带得过去。
 * 所以官网开成单独窗口（和登录窗口一样是插件进程的窗口、同一个 Cookie 空间），
 * 地址栏用 Shadow DOM 浮在页面顶上，每跳一次页面就补回去；页面里的链接、window.open
 * 都留在同一个窗口里，不会冒出没有地址栏的裸窗口。
 *
 * 下载走的是 lib/net.js，同一个分区的 session.fetch，所以在这里登录以后，下载直接就是登录态。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { BrowserWindow } = require('electron');
const net = require('./net');
const { userError } = require('../kit/main/util');

const HOME = 'https://www.1905.com/';
const WINDOW_TITLE = '1905电影网 · 官网浏览';
// 地址栏每 600ms 轮询一次：插件进程收不到网页里的事件，只能像登录浮条那样问页面
const POLL_MS = 600;
const MAX_URL = 4000;
const ON1905 = /^https?:\/\/(?:[a-z0-9-]+\.)*1905\.com(?::\d+)?(?:[\/?#]|$)/i;

/**
 * 把用户输入的地址整理成能打开的 URL：
 * 允许省略协议（vip.1905.com/play/1.shtml），允许 // 开头的协议相对地址；
 * 只放行 http / https，javascript:、file:、data: 这些一概不认。
 */
function normalizeUrl(input) {
  let s = String(input == null ? '' : input).trim();
  if (!s || s.length > MAX_URL) return '';
  s = s.replace(/[\s\u0000-\u001f\u007f]+/g, '');
  if (s.startsWith('//')) s = 'https:' + s;
  else if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
  let u;
  try { u = new URL(s); } catch (e) { return ''; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
  if (!u.hostname) return '';
  return u.href;
}

function is1905Url(input) {
  return ON1905.test(String(input || ''));
}

/* ------------------------------- 地址栏脚本 ------------------------------- */

const BAR_ID = 'zc-1905-bar';
const BAR_CSS = [
  ':host{all:initial;}',
  '.bar{display:flex;align-items:center;gap:6px;height:44px;padding:0 10px;background:#0f172a;',
  'box-shadow:0 2px 12px rgba(2,6,23,.4);}',
  '.brand{flex:none;font:700 12px/1 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;',
  'letter-spacing:.5px;color:#fbbf24;padding:0 2px;}',
  '.navbtn{all:unset;box-sizing:border-box;flex:none;width:28px;height:28px;display:flex;align-items:center;',
  'justify-content:center;border-radius:7px;color:#cbd5e1;font:13px/1 system-ui,sans-serif;cursor:pointer;}',
  '.navbtn:hover{background:#1f2937;color:#fff;}',
  'input{flex:1;min-width:120px;box-sizing:border-box;height:30px;padding:0 10px;border:1px solid #334155;',
  'border-radius:8px;background:#0b1220;color:#e2e8f0;',
  'font:12.5px/1 Consolas,"Microsoft YaHei",monospace;outline:none;}',
  'input:focus{border-color:#6366f1;}',
  '.go{all:unset;box-sizing:border-box;flex:none;height:30px;padding:0 12px;border-radius:8px;background:#4f46e5;',
  'color:#fff;font:600 12.5px/1 "Microsoft YaHei",sans-serif;cursor:pointer;}',
  '.go:hover{filter:brightness(1.12);}',
  '.parse{all:unset;box-sizing:border-box;flex:none;height:30px;padding:0 12px;border-radius:8px;background:#f59e0b;',
  'color:#111827;font:700 12.5px/1 "Microsoft YaHei",sans-serif;cursor:pointer;}',
  '.parse[disabled]{opacity:.4;cursor:not-allowed;}',
  '.tip{flex:none;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
  'color:#fca5a5;font:600 12px/1.2 "Microsoft YaHei",sans-serif;}',
  '.fold{all:unset;box-sizing:border-box;flex:none;width:26px;height:26px;display:flex;align-items:center;',
  'justify-content:center;border-radius:7px;color:#94a3b8;font-size:14px;cursor:pointer;}',
  '.fold:hover{background:#1f2937;color:#fff;}',
  '.pill{position:fixed;top:8px;left:8px;}',
  '.pill button{all:unset;box-sizing:border-box;display:flex;align-items:center;gap:5px;height:30px;',
  'padding:0 12px;border-radius:16px;background:rgba(15,23,42,.93);color:#e5e7eb;',
  'font:600 12px/1 "Microsoft YaHei",sans-serif;cursor:pointer;box-shadow:0 3px 12px rgba(2,6,23,.35);}',
  '.pill button:hover{background:#1f2937;}',
  '[hidden]{display:none!important;}'
].join('');

/**
 * 每一轮都执行这段脚本：地址栏不在就建（页面换过就重建），
 * 把用户点/按的结果带回给主进程，主进程负责真正跳转。
 * 后退 / 前进 / 刷新用页面自己的 history 就够了，不用来回问主进程。
 */
function barScript(hidden, tip) {
  return `(() => {
  const ID = ${JSON.stringify(BAR_ID)};
  const START_HIDDEN = ${hidden ? 'true' : 'false'};
  const TIP = ${JSON.stringify(String(tip || ''))};
  const ON1905 = new RegExp(${JSON.stringify(ON1905.source)}, 'i');
  const root = document.body || document.documentElement;
  if (!root) return { ready: false };
  const act = (window.__zc1905Act = window.__zc1905Act || { nav: '', toggles: 0, parse: 0 });
  let fresh = false;
  let host = document.getElementById(ID);
  if (!host) {
    host = document.createElement('div');
    host.id = ID;
    host.style.cssText = 'all:initial;position:fixed;top:0;left:0;right:0;z-index:2147483647;';
    const shadow = host.attachShadow({ mode: 'open' });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(BAR_CSS)});
    shadow.adoptedStyleSheets = [sheet];

    const bar = document.createElement('div');
    bar.className = 'bar';
    bar.id = 'bar';

    const brand = document.createElement('span');
    brand.className = 'brand';
    brand.textContent = '1905';

    const mkNav = (id, glyph, title) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'navbtn';
      b.id = id;
      b.title = title;
      b.textContent = glyph;
      return b;
    };
    const back = mkNav('back', '◀', '后退');
    const fwd = mkNav('fwd', '▶', '前进');
    const reload = mkNav('reload', '⟳', '刷新');

    const url = document.createElement('input');
    url.type = 'text';
    url.id = 'url';
    url.spellcheck = false;
    url.autocomplete = 'off';
    url.placeholder = '输入网址后回车，或点「前往」';

    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'go';
    go.id = 'go';
    go.textContent = '前往';

    const parse = document.createElement('button');
    parse.type = 'button';
    parse.className = 'parse';
    parse.id = 'parse';
    parse.textContent = '解析这一页';

    const tipEl = document.createElement('span');
    tipEl.className = 'tip';
    tipEl.id = 'tip';
    tipEl.hidden = true;

    const fold = document.createElement('button');
    fold.type = 'button';
    fold.className = 'fold';
    fold.id = 'fold';
    fold.title = '收起地址栏';
    fold.textContent = '—';

    bar.append(brand, back, fwd, reload, url, go, parse, tipEl, fold);

    const pill = document.createElement('div');
    pill.className = 'pill';
    pill.id = 'pill';
    const expand = document.createElement('button');
    expand.type = 'button';
    expand.id = 'expand';
    expand.textContent = '🔗 地址栏';
    expand.title = '展开地址栏';
    pill.append(expand);
    shadow.append(bar, pill);

    const navigate = () => {
      const v = String(url.value || '').trim();
      if (!v) return;
      act.nav = v;
      try { url.blur(); } catch (e) { /* ignore */ }
    };
    back.addEventListener('click', () => { try { history.back(); } catch (e) { /* ignore */ } });
    fwd.addEventListener('click', () => { try { history.forward(); } catch (e) { /* ignore */ } });
    reload.addEventListener('click', () => { try { location.reload(); } catch (e) { /* ignore */ } });
    go.addEventListener('click', navigate);
    url.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        navigate();
      }
    });
    url.addEventListener('focus', () => { try { url.select(); } catch (e) { /* ignore */ } });
    parse.addEventListener('click', () => { act.parse = Date.now(); });
    const toggle = () => {
      act.toggles += 1;
      bar.hidden = !bar.hidden;
      pill.hidden = !pill.hidden;
    };
    fold.addEventListener('click', toggle);
    expand.addEventListener('click', toggle);

    root.appendChild(host);
    fresh = true;
  }

  const shadow = host.shadowRoot;
  if (!shadow) return { ready: false };
  const bar = shadow.getElementById('bar');
  const pill = shadow.getElementById('pill');
  const url = shadow.getElementById('url');
  const tipEl = shadow.getElementById('tip');
  const parse = shadow.getElementById('parse');

  // 页面上还有旧版本的浮条就补全（比如页面脚本删掉/重画了 body）
  if (!bar || !pill || !url) {
    host.remove();
    return { ready: false };
  }

  const toggles = act.toggles || 0;
  act.toggles = 0;
  // 刚点过收起/展开：页面已经自己切好了，交给主进程去记状态，这里别再按旧状态盖回去
  if (!toggles) {
    bar.hidden = START_HIDDEN;
    pill.hidden = !START_HIDDEN;
  }

  // 没在输入的时候就跟着页面地址走；用户正在输入时别抢
  if (document.activeElement !== host && url.value !== location.href) url.value = location.href;

  const canParse = ON1905.test(String(location.href));
  parse.disabled = !canParse;
  parse.title = canParse ? '把这一页交给下载界面解析' : '只有 1905 的页面能解析';

  if (TIP) {
    tipEl.textContent = TIP;
    tipEl.hidden = false;
  } else {
    tipEl.hidden = true;
    tipEl.textContent = '';
  }

  // 页面里 window.open / target=_blank 的链接都留在本窗口，免得冒出没有地址栏的裸窗口
  if (!window.__zc1905Patched) {
    window.__zc1905Patched = true;
    window.open = function (u) {
      if (u) {
        try { act.nav = new URL(String(u), location.href).href; } catch (e) { /* ignore */ }
      }
      return window;
    };
    document.addEventListener('click', (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a[target]') : null;
      if (!a) return;
      const target = String(a.target || '').toLowerCase();
      if (target === '_self' || target === '_parent' || target === '_top') return;
      const href = String(a.href || '');
      if (!/^http/i.test(href)) return;
      e.preventDefault();
      e.stopPropagation();
      act.nav = href;
    }, true);
  }

  const out = {
    ready: true,
    fresh,
    nav: act.nav || '',
    parse: act.parse || 0,
    toggles,
    url: String(location.href || ''),
    title: String(document.title || '')
  };
  act.nav = '';
  act.parse = 0;
  return out;
})()`;
}

/* -------------------------------- 窗口管理 -------------------------------- */

const state = {
  win: null,
  url: '',
  hidden: false,
  tip: '',
  timer: null,
  ticking: false,
  pendingPick: null
};

function alive() {
  return state.win && !state.win.isDestroyed();
}

function schedule(app) {
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => { tick(app); }, POLL_MS);
}

async function tick(app) {
  state.timer = null;
  const win = state.win;
  if (!win || win.isDestroyed()) {
    state.win = null;
    state.url = '';
    return;
  }
  if (!state.ticking) {
    state.ticking = true;
    try {
      const r = await win.webContents.executeJavaScript(barScript(state.hidden, state.tip), false);
      if (win.isDestroyed() || !r || !r.ready) {
        // 页面还没 ready / 正在跳转，下一轮再试
      } else {
        if (r.url) state.url = String(r.url);
        if (r.toggles) state.hidden = !state.hidden;
        if (r.nav) navigate(app, r.nav);
        if (r.parse) pick(app, { url: r.url || state.url, title: r.title });
      }
    } catch (e) { /* 页面正在跳转或错误页，协议没就绪 */ }
    finally {
      state.ticking = false;
    }
  }
  if (state.win && !state.win.isDestroyed()) schedule(app);
}

function navigate(app, input) {
  const url = normalizeUrl(input);
  if (!url) {
    state.tip = '网址无效：只支持 http / https 网页地址';
    return false;
  }
  const win = state.win;
  if (!win || win.isDestroyed()) return false;
  state.tip = '';
  state.url = url;
  Promise.resolve()
    .then(() => win.loadURL(url, { userAgent: net.UA }))
    .catch((err) => {
      const code = (String((err && err.message) || err).match(/ERR_[A-Z_]+/) || [''])[0];
      if (code && code !== 'ERR_ABORTED' && !win.isDestroyed()) state.tip = `页面没打开（${code}），换网络或关掉代理后再试`;
    });
  return true;
}

function iconPath() {
  const file = path.join(__dirname, '..', 'icon.png');
  try { return fs.existsSync(file) ? file : undefined; } catch (e) { return undefined; }
}

/**
 * 打开（或聚焦）官网浏览窗口。
 * payload.url 可以带一个地址（插件界面里粘贴的播放页也直接开到这个地址）。
 */
function open(app, payload) {
  const p = payload || {};
  const requested = p.url ? normalizeUrl(p.url) : '';
  if (p.url && !requested) throw userError('网址无效：只支持 http / https 网页地址');

  if (alive()) {
    const win = state.win;
    try { win.show(); win.focus(); } catch (e) { /* ignore */ }
    if (requested) navigate(app, requested);
    return { opened: true, url: state.url || requested || HOME };
  }

  const win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: WINDOW_TITLE,
    show: true,
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    icon: iconPath(),
    webPreferences: {
      // 和下载、登录窗口同一个分区：这里登录得到的 Cookie，下载时直接可用
      partition: app.ctx.partition || undefined,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });
  state.win = win;
  state.url = requested || HOME;
  state.hidden = false;
  state.tip = '';

  const wc = win.webContents;
  for (const ev of ['dom-ready', 'did-finish-load', 'did-navigate']) wc.on(ev, () => { tick(app); });
  win.on('closed', () => {
    if (state.win === win) {
      state.win = null;
      state.url = '';
      state.tip = '';
    }
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    state.ticking = false;
  });

  Promise.resolve()
    .then(() => win.loadURL(state.url, { userAgent: net.UA }))
    .catch((err) => {
      const code = (String((err && err.message) || err).match(/ERR_[A-Z_]+/) || [''])[0];
      if (code && code !== 'ERR_ABORTED' && !win.isDestroyed()) {
        state.tip = `页面没打开（${code}），换网络或关掉代理后再试`;
      }
    });
  schedule(app);
  return { opened: true, url: state.url };
}

/** 地址栏「解析这一页」：把地址交回下载界面解析，优先留在窗口里继续浏览 */
function pick(app, source) {
  const url = normalizeUrl(source && source.url);
  if (!url) return;
  const payload = { url, title: String((source && source.title) || '').slice(0, 80), at: Date.now() };
  state.pendingPick = payload;
  try { app.openWindow(); } catch (e) { /* ignore */ }
  try { app.emit('browse.pick', payload); } catch (e) { /* ignore */ }
}

/**
 * 界面启动时取一次默认上次的「解析这一页」：插件窗口刚被重新打开时页面还没加载好，
 * 事件会丢，取一次补上。
 */
function take() {
  const p = state.pendingPick;
  state.pendingPick = null;
  if (!p || Date.now() - p.at > 2 * 60 * 1000) return null;
  return { url: p.url, title: p.title };
}

/** 页面需要知道浏览窗口是不是开着、在哪一页（界面上用来做按钮状态） */
function status() {
  return { open: !!alive(), url: alive() ? state.url : '' };
}

function dispose() {
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.ticking = false;
  state.pendingPick = null;
  const win = state.win;
  state.win = null;
  state.url = '';
  if (win && !win.isDestroyed()) {
    try { win.close(); } catch (e) { /* ignore */ }
  }
}

module.exports = {
  HOME,
  ON1905,
  normalizeUrl,
  is1905Url,
  barScript,
  open,
  navigate,
  pick,
  take,
  status,
  dispose
};
