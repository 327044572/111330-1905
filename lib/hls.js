/**
 * m3u8 下载：取播放列表 -> 并发拉分片 -> 按顺序拼成一个文件。
 *
 * 1905 的片源大部分是 MPEG-TS 分片，拼出来就能直接播（.ts）。
 * 遇到 fMP4（带 EXT-X-MAP）就直接拼成 .mp4。
 * 有 FFmpeg 时再把 .ts 转成 .mp4（不重新编码，只换容器），没有也不影响下载。
 */

'use strict';

const fs = require('fs');
const net = require('./net');

const CONCURRENCY = 4;
const MAX_SEGMENTS = 30000;
const SEGMENT_TIMEOUT = 30000;

function openFile(file) {
  return new Promise((resolve, reject) => {
    fs.open(file, 'w', (err, fd) => (err ? reject(err) : resolve(fd)));
  });
}

function writeFile(fd, buffer, position) {
  return new Promise((resolve, reject) => {
    fs.write(fd, buffer, 0, buffer.length, position, (err, written) => {
      if (err) return reject(err);
      let done = written;
      const step = () => {
        if (done >= buffer.length) return resolve();
        fs.write(fd, buffer, done, buffer.length - done, position + done, (e2, w2) => {
          if (e2) return reject(e2);
          done += w2;
          step();
        });
      };
      step();
    });
  });
}

function closeFile(fd) {
  return new Promise((resolve) => fs.close(fd, () => resolve()));
}

function unlinkQuiet(file) {
  return new Promise((resolve) => fs.unlink(file, () => resolve()));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/* -------------------------------- 播放列表解析 -------------------------------- */

function attrValue(line, name) {
  const quoted = new RegExp(name + '="([^"]*)"', 'i').exec(line);
  if (quoted) return quoted[1];
  // 主播放列表的 BANDWIDTH / RESOLUTION、KEY 的 METHOD 都是不带引号的
  const bare = new RegExp(name + '=([^,\\s]+)', 'i').exec(line);
  return bare ? bare[1] : '';
}

function resolveUrl(uri, baseUrl, keepQuery) {
  let u = String(uri || '').trim();
  if (!u) return '';
  // 相对路径才补播放列表的参数；/abs、//host、http 这些带上参数反而会 403
  const relative = !/^\/|^https?:|^data:|^blob:/i.test(u);
  if (relative && u.indexOf('?') < 0 && keepQuery) {
    const q = baseUrl.indexOf('?');
    if (q >= 0) u += baseUrl.slice(q);
  }
  try {
    return new URL(u, new URL(baseUrl)).toString();
  } catch (e) {
    return u;
  }
}

/** 主播放列表选最高码率的那个 */
function pickVariant(masterText, masterUrl) {
  const lines = masterText.split(/\r?\n/);
  let best = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!/^#EXT-X-STREAM-INF/i.test(line)) continue;
    let uri = '';
    for (let j = i + 1; j < lines.length; j++) {
      const cand = lines[j].trim();
      if (!cand || cand.charAt(0) === '#') continue;
      uri = cand;
      break;
    }
    if (!uri) continue;
    const bandwidth = Number(attrValue(line, 'BANDWIDTH')) || 0;
    const heightMatch = attrValue(line, 'RESOLUTION').match(/x(\d+)$/i);
    const height = heightMatch ? Number(heightMatch[1]) : 0;
    const score = height * 1000000 + bandwidth;
    if (!best || score > best.score) best = { score, bandwidth, height, url: resolveUrl(uri, masterUrl, false) };
  }
  return best;
}

function isMaster(text) {
  return /#EXT-X-STREAM-INF/i.test(text);
}

/** 解析媒体播放列表：初始化段 + 分片列表 */
function parseMediaPlaylist(text, playlistUrl) {
  const lines = text.split(/\r?\n/);
  const segments = [];
  let init = null;
  let range = null;
  let duration = 0;
  let lastRangeEnd = 0;
  let lastRangeUrl = '';
  let encrypted = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (line.charAt(0) === '#') {
      if (/^#EXT-X-MAP/i.test(line)) {
        const uri = attrValue(line, 'URI');
        const br = attrValue(line, 'BYTERANGE');
        if (uri) init = { url: resolveUrl(uri, playlistUrl, true), range: br || '' };
      } else if (/^#EXT-X-KEY/i.test(line)) {
        const method = attrValue(line, 'METHOD').toUpperCase();
        if (method && method !== 'NONE') encrypted = method;
      } else if (/^#EXT-X-BYTERANGE/i.test(line)) {
        range = line.split(':')[1] || '';
      } else if (/^#EXTINF/i.test(line)) {
        duration = parseFloat(line.split(':')[1]) || 0;
      }
      continue;
    }

    const url = resolveUrl(line, playlistUrl, true);
    if (!url) continue;
    let part = null;
    if (range) {
      const m = String(range).trim().match(/^(\d+)(?:@(\d+))?$/);
      if (m) {
        const len = Number(m[1]);
        const start = m[2] !== undefined ? Number(m[2]) : (url === lastRangeUrl ? lastRangeEnd : 0);
        part = { start, end: start + len - 1 };
        lastRangeEnd = start + len;
        lastRangeUrl = url;
      }
      range = null;
    }
    segments.push({ url, range: part, duration });
    if (segments.length > MAX_SEGMENTS) break;
  }
  return { segments, init, encrypted };
}

/* ---------------------------------- 下载主体 ---------------------------------- */

function progress(job, patch) {
  if (!job || !job.update) return;
  try { job.update(patch); } catch (e) { /* ignore */ }
}

function sniffContainer(buffer) {
  if (!buffer || !buffer.length) return '';
  if (buffer[0] === 0x47) return 'ts';
  const head = buffer.slice(0, 12).toString('latin1');
  if (/ftyp|styp|moof/i.test(head)) return 'mp4';
  return '';
}

async function fetchSegment(app, seg, opts) {
  const headers = {};
  if (seg.range) headers.Range = `bytes=${seg.range.start}-${seg.range.end}`;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (opts.signal && opts.signal.aborted) throw net.abortError();
    try {
      const res = await net.buffer(app, seg.url, Object.assign({}, opts, {
        headers: Object.assign({}, opts.headers, headers),
        timeout: opts.segmentTimeout || SEGMENT_TIMEOUT,
        referer: opts.referer
      }));
      if (res.buffer && res.buffer.length) return res.buffer;
      lastErr = net.codeError('EMPTY_SEGMENT', '分片是空的');
    } catch (err) {
      if (err && err.code === 'ABORTED') throw err;
      lastErr = err;
    }
    await sleep(400 * (attempt + 1));
  }
  throw lastErr || net.codeError('SEGMENT_FAILED', '分片下载失败');
}

/**
 * 把一条 m3u8 下载成文件。
 * @param {object} app 插件 app
 * @param {object} options
 *   { playlistUrl, outputBase, referer, job, signal, headers, concurrency }
 * @returns {Promise<{path, size, seconds, container, segments}>}
 */
async function download(app, options) {
  const o = options || {};
  if (!o.playlistUrl) throw net.codeError('NO_PLAY_URL', '没有可下载的播放地址');
  if (!o.outputBase) throw net.codeError('NO_OUTPUT', '没有指定保存路径');
  const signal = o.signal || (o.job && o.job.signal) || new AbortController().signal;
  const startedAt = Date.now();

  progress(o.job, { text: '读取播放列表…' });

  let playlist = await net.text(app, o.playlistUrl, {
    referer: o.referer,
    signal,
    accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*'
  });
  let playlistUrl = playlist.url;

  if (!/#EXTM3U/i.test(playlist.text)) {
    throw net.codeError('BAD_PLAYLIST', '播放列表格式不对，可能这个清晰度暂时不可用');
  }

  if (isMaster(playlist.text)) {
    const variant = pickVariant(playlist.text, playlistUrl);
    if (!variant || !variant.url) throw net.codeError('BAD_PLAYLIST', '播放列表里没有可用码率');
    playlist = await net.text(app, variant.url, {
      referer: o.referer,
      signal,
      accept: 'application/vnd.apple.mpegurl,application/x-mpegURL,text/plain,*/*'
    });
    playlistUrl = playlist.url;
  }

  const media = parseMediaPlaylist(playlist.text, playlistUrl);
  if (media.encrypted) {
    throw net.codeError('ENCRYPTED', `这个视频用了 ${media.encrypted} 加密，暂时下载不了`);
  }
  if (!media.segments.length) {
    throw net.codeError('EMPTY_PLAYLIST', '播放列表里没有分片，可能这个清晰度暂时不可用');
  }

  const items = [];
  if (media.init) items.push({ url: media.init.url, range: null, init: true });
  for (const seg of media.segments) items.push(seg);

  const partFile = o.outputBase + '.part';
  const total = items.length;
  let fd;
  try {
    fd = await openFile(partFile);
  } catch (err) {
    throw net.codeError('SAVE_FAILED', '写入文件失败：' + (err && err.message ? err.message : String(err)));
  }

  let writePos = 0;
  let done = 0;
  let received = 0;
  let container = '';
  let lastTick = Date.now();
  let lastBytes = 0;
  let speed = 0;
  let storageError = null;
  const ready = new Map();
  let writeIndex = 0;
  let writing = false;

  async function pump() {
    if (writing) return;
    writing = true;
    while (ready.has(writeIndex)) {
      const chunk = ready.get(writeIndex);
      ready.delete(writeIndex);
      try {
        await writeFile(fd, chunk.buffer, writePos);
        writePos += chunk.buffer.length;
      } catch (err) {
        storageError = net.codeError('SAVE_FAILED', '写入文件失败，可能是磁盘满了：' + (err && err.message ? err.message : ''));
      }
      writeIndex++;
      if (storageError) { ready.clear(); break; }
      progress(o.job, {
        percent: Math.min(99.9, (writeIndex / total) * 100),
        received,
        speed,
        text: `下载分片 ${Math.min(writeIndex, total)}/${total}`
      });
    }
    writing = false;
  }

  async function worker(pool) {
    while (pool.cursor < pool.items.length) {
      if (signal.aborted) throw net.abortError();
      if (storageError) throw storageError;
      const index = pool.cursor++;
      const item = pool.items[index];
      const buffer = await fetchSegment(app, item, { signal, headers: o.headers, referer: o.referer });
      if (!container) container = sniffContainer(buffer);
      const now = Date.now();
      received += buffer.length;
      const span = (now - lastTick) / 1000;
      if (span >= 0.5) {
        speed = Math.round((received - lastBytes) / span);
        lastTick = now;
        lastBytes = received;
      }
      ready.set(index, { buffer });
      done++;
      await pump();
    }
  }

  const pool = { cursor: 0, items };
  const workers = [];
  const concurrency = Math.max(1, Math.min(8, Number(o.concurrency) || CONCURRENCY));
  try {
    for (let i = 0; i < concurrency; i++) workers.push(worker(pool));
    await Promise.all(workers);
    while (writeIndex < total) {
      if (storageError) throw storageError;
      await pump();
      if (writeIndex < total && !ready.has(writeIndex)) {
        if (done >= total) throw net.codeError('SEGMENT_FAILED', '有分片没有下载成功');
        await sleep(50);
      }
    }
  } catch (err) {
    await closeFile(fd);
    await unlinkQuiet(partFile);
    throw err && err.code ? err : net.codeError('DOWNLOAD_FAILED', String((err && err.message) || err));
  }
  await closeFile(fd);

  const ext = container === 'mp4' ? 'mp4' : 'ts';
  const finalFile = o.outputBase + '.' + ext;
  try {
    await unlinkQuiet(finalFile);
    await new Promise((resolve, reject) => fs.rename(partFile, finalFile, (err) => (err ? reject(err) : resolve())));
  } catch (err) {
    await unlinkQuiet(partFile);
    throw net.codeError('SAVE_FAILED', '保存文件失败：' + (err && err.message ? err.message : String(err)));
  }

  const size = writePos;
  if (!size) {
    await unlinkQuiet(finalFile);
    throw net.codeError('EMPTY_FILE', '下载结果是空的，这个清晰度可能暂时不可用');
  }

  progress(o.job, { percent: 100, received, speed: 0, text: '下载完成' });
  return {
    path: finalFile,
    size,
    seconds: (Date.now() - startedAt) / 1000,
    container: ext,
    segments: media.segments.length
  };
}

/** 有 FFmpeg 就把 .ts 转成 .mp4；没有就保留 .ts，不影响使用 */
async function remuxIfPossible(app, file, options) {
  const o = options || {};
  if (!/\.ts$/i.test(file)) return { path: file, converted: false };
  let ready = false;
  try {
    const status = app.toolStatus ? app.toolStatus() : [];
    ready = !!(status || []).find((t) => t.name === 'ffmpeg' && t.ready);
  } catch (e) {
    ready = false;
  }
  if (!ready) return { path: file, converted: false };
  const out = file.replace(/\.ts$/i, '.mp4');
  progress(o.job, { text: '正在转成 MP4…' });
  try {
    await app.media.remux(file, out, { signal: o.signal });
    await unlinkQuiet(file);
    return { path: out, converted: true };
  } catch (err) {
    if (err && err.code === 'ABORTED') throw err;
    // 转换失败不影响已经下好的 .ts
    return { path: file, converted: false, remuxError: String((err && err.message) || err) };
  }
}

module.exports = { download, remuxIfPossible, parseMediaPlaylist, pickVariant, isMaster, resolveUrl };
