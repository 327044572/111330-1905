/**
 * 1905 的请求层。
 *
 * 为什么不用 Node 的 fetch：1905 的 CDN 按 TLS 指纹拦截，非浏览器指纹会直接返回 403。
 * 这里统一走 Electron 的 session.fetch（Chromium 网络栈），顺便共用插件登录窗口的 Cookie。
 */

'use strict';

const { session } = require('electron');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT = 20000;
const MAX_BODY = 40 * 1024 * 1024;

function codeError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function abortError() {
  return codeError('ABORTED', '已取消');
}

function splitHost(url) {
  try {
    return new URL(url).hostname;
  } catch (e) {
    return String(url || '');
  }
}

/** 把底层网络错误翻成中文，别把 ERR_ 码直接扔给用户 */
function networkError(url, err) {
  const raw = String((err && err.message) || err || '');
  if (err && (err.code === 'ABORTED' || raw === '已取消')) return abortError();
  const code = (raw.match(/ERR_[A-Z_]+/) || [''])[0];
  const extra = code ? `（${code}）` : '';
  return codeError('NETWORK_ERROR', `连不上 ${splitHost(url)}${extra}，请检查网络或代理后重试`);
}

function request(app, url, opts) {
  const o = opts || {};
  if (o.signal && o.signal.aborted) throw abortError();
  const headers = Object.assign(
    {
      'User-Agent': o.ua || UA,
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      Accept: o.accept || '*/*'
    },
    o.headers || {}
  );
  // 注意：Referer 在 Fetch 规范里是禁用头，直接写进 headers 会被 Chromium 整条拦掉
  // （ERR_BLOCKED_BY_CLIENT）。要用 fetch 的 referrer 选项，1905 的 CDN 认这个。

  const timeout = o.timeout || DEFAULT_TIMEOUT;
  const controller = new AbortController();
  const onAbort = () => {
    try { controller.abort(); } catch (e) { /* ignore */ }
  };
  let timer = setTimeout(onAbort, timeout);
  const cleanup = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (o.signal) {
      try { o.signal.removeEventListener('abort', onAbort); } catch (e) { /* ignore */ }
    }
  };
  if (o.signal) {
    if (o.signal.aborted) onAbort();
    else o.signal.addEventListener('abort', onAbort);
  }

  const ses = session.fromPartition(app.ctx.partition);
  const job = Promise.resolve()
    .then(() => ses.fetch(String(url), {
      method: o.method || 'GET',
      headers,
      body: o.body,
      credentials: 'include',
      redirect: 'follow',
      referrer: o.referer || undefined,
      referrerPolicy: o.referer ? 'no-referrer-when-downgrade' : undefined,
      signal: controller.signal
    }))
    .then(async (res) => {
      const declared = Number(res.headers.get('content-length') || 0);
      if (declared > MAX_BODY) {
        try { await res.body.cancel(); } catch (e) { /* ignore */ }
        throw codeError('TOO_LARGE', '服务器返回的内容太大');
      }
      const binary = !!o.binary;
      const payload = binary ? Buffer.from(await res.arrayBuffer()) : await res.text();
      if (payload.length > MAX_BODY) throw codeError('TOO_LARGE', '服务器返回的内容太大');
      const out = {
        status: res.status,
        url: String(res.url || url),
        contentType: String(res.headers.get('content-type') || ''),
        text: binary ? '' : payload,
        buffer: binary ? payload : null
      };
      if (!res.ok) {
        const err = codeError(httpCode(res.status), httpMessage(res.status, url), { status: res.status });
        err.detail = out.text.slice(0, 300);
        throw err;
      }
      return out;
    })
    .then((v) => { cleanup(); return v; }, (err) => {
      cleanup();
      throw err && err.code ? err : networkError(url, err);
    });
  return job;
}

function httpCode(status) {
  if (status === 401) return 'NEED_LOGIN';
  if (status === 403) return 'FORBIDDEN';
  if (status === 404) return 'NOT_FOUND';
  return 'HTTP_ERROR';
}

function httpMessage(status, url) {
  if (status === 401) return '这个内容需要登录 1905 账号，请点右上角「登录」后再试';
  if (status === 403) return `1905 拒绝了这次请求（403，${splitHost(url)}），换网络或关掉代理后重试`;
  if (status === 404) return '页面或视频不存在（404），请检查链接';
  return `1905 返回异常状态 ${status}`;
}

/** 请求文本，失败重试 attempts 次（默认 2 次） */
async function text(app, url, opts) {
  const o = opts || {};
  const attempts = o.attempts || 3;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    if (o.signal && o.signal.aborted) throw abortError();
    try {
      return await request(app, url, o);
    } catch (err) {
      lastErr = err;
      if (!err || !err.code || ['ABORTED', 'NEED_LOGIN', 'NOT_FOUND', 'FORBIDDEN'].includes(err.code)) break;
      await new Promise((r) => setTimeout(r, 300 * (i + 1)));
    }
  }
  throw lastErr;
}

/** 请求二进制（视频分片）；分片不做大体重试，失败交给上层重排 */
async function buffer(app, url, opts) {
  const o = Object.assign({}, opts || {}, { binary: true });
  return request(app, url, o);
}

/** 读当前插件会话里的 Cookie 头（只在本进程内用，不写日志、不落盘） */
async function cookieHeader(app, url) {
  try {
    const list = await session.fromPartition(app.ctx.partition).cookies.get({ url: String(url) });
    return (list || []).map((c) => `${c.name}=${c.value}`).join('; ');
  } catch (e) {
    return '';
  }
}

/** 清掉插件会话里的 Cookie（退出登录） */
async function clearCookies(app) {
  try {
    await session.fromPartition(app.ctx.partition).cookies.clear();
  } catch (e) { /* ignore */ }
}

module.exports = { UA, request, text, buffer, cookieHeader, clearCookies, codeError, abortError };
