(async () => {
  'use strict';

  await Kit.init();

  const $ = (sel) => document.querySelector(sel);
  const showView = Kit.tabs();

  /* --------------------------------- 基础部件 --------------------------------- */

  const jobs = await Kit.mountJobs($('#jobs'), {
    emptyTitle: '还没有下载任务',
    emptyText: '解析后点「下载」，进度、速度、取消和重试都会显示在这里。'
  });
  await Kit.mountHistory($('#history'), {
    emptyText: '下载完成的视频会记在这里，方便以后找文件。'
  });
  await Kit.bindSettings($('#view-settings'));
  await Kit.mountTools($('#tools'));

  const jobCount = $('#job-count');
  function paintJobCount(active) {
    jobCount.textContent = active > 0 ? Kit.formatCount(active) : '';
    jobCount.classList.toggle('kit-hidden', !(active > 0));
  }
  Kit.on('job', () => paintJobCount(jobs.count().active));
  paintJobCount(jobs.count().active);

  $('#btn-clear-jobs').addEventListener('click', () => {
    Kit.busy($('#btn-clear-jobs'), async () => {
      await jobs.clearFinished();
      paintJobCount(jobs.count().active);
    });
  });

  /* ---------------------------------- 登录区 ---------------------------------- */

  const accountText = $('#account-text');
  const btnLogin = $('#btn-login');
  const btnLogout = $('#btn-logout');
  let loggedIn = false;
  let accountNameText = '';

  function paintAccount() {
    if (loggedIn) {
      accountText.textContent = accountNameText ? `已登录：${accountNameText}` : '已登录 1905 账号';
      accountText.title = 'VIP 会员集可以直接下载';
    } else {
      accountText.textContent = '未登录 1905 账号';
      accountText.title = '登录后可以下载 VIP 剧集';
    }
    btnLogin.classList.toggle('kit-hidden', loggedIn);
    btnLogout.classList.toggle('kit-hidden', !loggedIn);
  }

  function openLogin() {
    Kit.busy(btnLogin, async () => {
      await Kit.invoke('kit:login.open');
      Kit.toast('登录窗口已打开，登录完成后会自动保存', 'ok', 3200);
    });
  }

  async function refreshAccount() {
    try {
      const st = await Kit.invoke('kit:accounts.state');
      const login = (st && st.login) || {};
      loggedIn = !!login.loggedIn;
      accountNameText = String(login.name || '');
      paintAccount();
    } catch (err) {
      accountText.textContent = '登录状态读取失败';
      accountText.title = (err && err.message) || '';
    }
    updateVipHint();
  }

  btnLogin.addEventListener('click', openLogin);
  Kit.on('accounts', (st) => {
    const login = (st && st.login) || {};
    loggedIn = !!login.loggedIn;
    accountNameText = String(login.name || '');
    paintAccount();
    updateVipHint();
  });
  btnLogout.addEventListener('click', () => {
    Kit.busy(btnLogout, async () => {
      if (!(await Kit.confirm({ message: '退出 1905 账号登录？之后要重新登录才能下 VIP 集。', okText: '退出', danger: true }))) return;
      await Kit.invoke('logout');
      await refreshAccount();
      Kit.toast('已退出登录', 'ok');
    });
  });

  /* ----------------------------------- 提示条 ----------------------------------- */

  const alertBox = $('#parse-alert');
  let alertSignature = '';

  function setAlert(tone, text, action) {
    const sig = tone + '|' + text + '|' + (action ? action.text : '');
    if (sig === alertSignature) return;
    alertSignature = sig;
    Kit.clear(alertBox);
    if (!text) return;
    alertBox.append(Kit.h('div', { class: `kit-banner ${tone || 'info'}` },
      Kit.h('div', { class: 'kit-grow', text }),
      action ? Kit.h('button', { class: 'kit-btn sm primary', onClick: action.onClick }, action.text) : null));
  }

  function clearAlert() {
    alertSignature = '';
    Kit.clear(alertBox);
  }

  function showAlert(tone, text, action) {
    alertSignature = '';
    setAlert(tone, text, action);
  }

  /* ----------------------------------- 解析 ----------------------------------- */

  let info = null;
  const selected = [];
  let qualityList = [];
  let quality = null;
  let qualityOwner = '';
  let qToken = 0;

  const input = $('#url');
  const btnParse = $('#btn-parse');
  const btnSite = $('#btn-site');
  const result = $('#result');
  const coverBox = $('#cover-box');
  const epGrid = $('#ep-grid');
  const epCount = $('#ep-count');
  const btnDownload = $('#btn-download');
  const qualityChips = $('#quality-chips');
  const qSpin = $('#q-spin');
  const qHint = $('#q-hint');

  function normalizeCover(url) {
    const s = String(url || '').trim();
    if (!s) return '';
    if (s.startsWith('//')) return 'https:' + s;
    if (/^https?:\/\//i.test(s)) return s;
    return '';
  }

  async function doParse() {
    const url = input.value.trim();
    if (!url) {
      Kit.toast('先粘贴一个 1905 播放页链接', 'warn');
      input.focus();
      return;
    }
    await Kit.busy(btnParse, async () => {
      clearAlert();
      try {
        const data = await Kit.invoke('parse', { url });
        renderResult(data);
      } catch (err) {
        Kit.handleError(err);
        showAlert('warn', (err && err.message) || '解析失败，请换一个链接再试');
      }
    });
  }

  function renderResult(data) {
    info = data;
    selected.length = 0;
    qualityList = [];
    quality = null;
    qualityOwner = '';
    qToken++;

    result.classList.remove('kit-hidden');

    const cover = normalizeCover(data.cover);
    Kit.clear(coverBox);
    if (cover) {
      const img = Kit.h('img', { src: cover, alt: '', loading: 'lazy' });
      img.addEventListener('error', () => {
        Kit.clear(coverBox);
        coverBox.append(Kit.h('span', { class: 'cover-empty' }, '🎬'));
      });
      coverBox.append(img);
    } else {
      coverBox.append(Kit.h('span', { class: 'cover-empty' }, '🎬'));
    }

    $('#r-title').textContent = data.title || '未命名';
    $('#r-type').textContent = data.type === 'series' ? '剧集' : '电影';
    $('#r-vip').classList.toggle('kit-hidden', data.kind !== 'vip');
    $('#r-year').textContent = data.year ? `${data.year} 年` : '';
    const total = data.episodes ? data.episodes.length : 0;
    const freeCount = data.freeCount || 0;
    $('#r-sub').textContent = data.type === 'series'
      ? `共 ${total} 集${data.kind === 'vip' && freeCount ? `，其中 ${freeCount} 集免费` : ''}`
      : '单集';

    // 解析时顺手确认了登录状态：在官网窗口里刚登录过也能马上反映出来
    if (typeof data.loggedIn === 'boolean') {
      loggedIn = data.loggedIn;
      accountNameText = String(data.accountName || '');
      paintAccount();
    }

    // 默认勾选：剧集优先选第一个免费集，没有就选第一集
    if (total) {
      const first = (data.type === 'series' && data.episodes.find((e) => e.free)) || data.episodes[0];
      selected.push(first);
    }
    paintEps();
    updateVipHint();
    loadQualities();
  }

  function paintEps() {
    Kit.clear(epGrid);
    if (!info || !info.episodes) return;
    const series = info.type === 'series';
    info.episodes.forEach((ep) => {
      const on = selected.some((s) => s.vid === ep.vid);
      const label = series ? (ep.title || `第${ep.ep}集`) : '正片';
      const btn = Kit.h('button', {
        class: 'ep' + (on ? ' active' : ''),
        title: label + (ep.free ? '' : '（VIP 会员）'),
        onClick: () => toggleEp(ep)
      }, label);
      if (!ep.free) btn.append(Kit.h('i', { class: 'lock' }, 'VIP'));
      if (!series) btn.disabled = true;
      if (ep.free) btn.dataset.free = '1';
      epGrid.append(btn);
    });
    $('#btn-all').classList.toggle('kit-hidden', !series);
    $('#btn-none').classList.toggle('kit-hidden', !series);
    $('#btn-free').classList.toggle('kit-hidden', !(series && info.kind === 'vip'));
    epCount.textContent = series ? `${selected.length}/${info.episodes.length} 集` : '';
    updateDownloadLabel();
  }

  function toggleEp(ep) {
    if (!info || info.type !== 'series') return;
    const idx = selected.findIndex((s) => s.vid === ep.vid);
    if (idx >= 0) selected.splice(idx, 1);
    else {
      if (selected.length >= 200) {
        Kit.toast('一次最多下 200 集，先少选一些', 'warn');
        return;
      }
      selected.push(ep);
    }
    paintEps();
    updateVipHint();
    const head = selected[0];
    if (!head) {
      qualityList = [];
      quality = null;
      qualityOwner = '';
      qToken++;
      renderQuality();
      qHint.textContent = '还没有选集数。';
      return;
    }
    if (head.vid !== qualityOwner) loadQualities();
  }

  function updateDownloadLabel() {
    const n = selected.length;
    btnDownload.textContent = n > 1 ? `下载 ${n} 集` : '下载';
    const loading = !qSpin.classList.contains('kit-hidden');
    btnDownload.disabled = loading || !n || !quality;
  }

  async function loadQualities() {
    const head = selected[0];
    if (!info || !head) return;
    const token = ++qToken;
    qualityOwner = head.vid;
    qualityList = [];
    quality = null;
    qSpin.classList.remove('kit-hidden');
    renderQuality();
    qHint.textContent = '正在读取这一集的清晰度…';
    try {
      const r = await Kit.invoke('qualities', { kind: info.kind, ep: head });
      if (token !== qToken) return;
      qualityList = (r && r.qualities) || [];
      if (qualityList.length) {
        quality = qualityList[0];
        qHint.textContent = (r && r.notice) || `${head.title || '这一集'}可选 ${qualityList.length} 种清晰度`;
      } else {
        qHint.textContent = (r && r.notice) || '这一集没有可用的清晰度';
      }
      renderQuality();
    } catch (err) {
      if (token !== qToken) return;
      qualityList = [];
      quality = null;
      renderQuality();
      qHint.textContent = (err && err.message) || '读取清晰度失败';
      if (err && err.code === 'NEED_LOGIN') {
        showAlert('warn', err.message, { text: '登录', onClick: openLogin });
      } else if (err && err.code !== 'ABORTED') {
        showAlert('warn', (err && err.message) || '读取清晰度失败，可以换个集试试');
      }
    } finally {
      if (token === qToken) {
        qSpin.classList.add('kit-hidden');
        updateDownloadLabel();
      }
    }
  }

  function renderQuality() {
    Kit.clear(qualityChips);
    for (const q of qualityList) {
      qualityChips.append(Kit.h('button', {
        class: 'chip' + (quality && quality.key === q.key ? ' active' : ''),
        onClick: () => {
          quality = q;
          renderQuality();
        }
      }, q.label));
    }
    if (!qualityList.length) {
      qualityChips.append(Kit.h('span', { class: 'kit-muted' }, '暂无'));
    }
    updateDownloadLabel();
  }

  function updateVipHint() {
    if (!info) return;
    const locked = info.kind === 'vip' && selected.some((e) => !e.free);
    if (locked && !loggedIn) {
      setAlert('warn', '选中的是 VIP 会员集，现在还没登录 1905 账号，下载会失败。点右边「登录」用 VIP 账号登录后就能下。', { text: '登录', onClick: openLogin });
    } else if (info.needLogin && !loggedIn) {
      setAlert('warn', info.notice || '这一集需要登录 1905 账号才能取到播放地址。', { text: '登录', onClick: openLogin });
    } else if (info.notice) {
      setAlert('info', info.notice);
    } else {
      clearAlert();
    }
  }

  $('#btn-all').addEventListener('click', () => {
    if (!info || !info.episodes) return;
    selected.length = 0;
    for (const ep of info.episodes) {
      if (selected.length >= 200) break;
      selected.push(ep);
    }
    if (info.episodes.length > 200) Kit.toast('一次最多下 200 集，已只选前 200 集', 'warn', 3600);
    paintEps();
    updateVipHint();
    loadQualities();
  });

  $('#btn-none').addEventListener('click', () => {
    selected.length = 0;
    qualityList = [];
    quality = null;
    qualityOwner = '';
    qToken++;
    paintEps();
    updateVipHint();
    renderQuality();
    qHint.textContent = '还没有选集数。';
  });

  $('#btn-free').addEventListener('click', () => {
    if (!info || !info.episodes) return;
    selected.length = 0;
    for (const ep of info.episodes) {
      if (ep.free && selected.length < 200) selected.push(ep);
    }
    paintEps();
    updateVipHint();
    loadQualities();
    if (!selected.length) Kit.toast('这部剧没有免费集，需要登录 VIP 账号后全选', 'warn', 3600);
  });

  btnDownload.addEventListener('click', () => {
    if (!info || !selected.length) {
      Kit.toast('先选要下载的集数', 'warn');
      return;
    }
    if (!quality) {
      Kit.toast('先等清晰度读取完成，或换一集试试', 'warn');
      return;
    }
    Kit.busy(btnDownload, async () => {
      try {
        const r = await Kit.invoke('download', {
          kind: info.kind,
          type: info.type,
          title: info.title,
          cover: info.cover,
          quality: quality.key,
          qualityLabel: quality.label,
          episodes: selected.map((ep) => ({ vid: ep.vid, ep: ep.ep, free: ep.free, title: ep.title, url: ep.url }))
        });
        Kit.toast(`已开始下载 ${r.started} 集`, 'ok');
        showView('jobs');
        await jobs.refresh();
      } catch (err) {
        Kit.handleError(err);
        if (err && err.code === 'NEED_LOGIN') showAlert('warn', err.message, { text: '登录', onClick: openLogin });
      }
    });
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      doParse();
    }
  });
  btnParse.addEventListener('click', doParse);

  /* --------------------------------- 官网浏览 --------------------------------- */

  // 官网开在插件自己的窗口里（1905 的页面禁止被 iframe 嵌进插件页面），顶部有地址栏；
  // 窗口里点「解析这一页」会把地址交回来，这里填进输入框直接解析。
  let lastPick = { url: '', at: 0 };

  function adoptPick(p) {
    const url = String((p && p.url) || '').trim();
    if (!url) return;
    const now = Date.now();
    if (lastPick.url === url && now - lastPick.at < 4000) return;
    lastPick = { url, at: now };
    input.value = url;
    showView('parse');
    doParse();
  }

  Kit.on('browse.pick', (p) => {
    adoptPick(p);
    // 取走待处理的，免得下次开窗又弹一次
    Kit.invoke('browse.take').catch(() => {});
  });

  btnSite.addEventListener('click', () => {
    // 输入框里已经有 1905 链接就开那一页，否则开官网首页
    const hint = input.value.trim();
    const payload = /1905\.com/i.test(hint) ? { url: hint } : {};
    Kit.busy(btnSite, async () => {
      const r = await Kit.invoke('browse.open', payload);
      const at = (r && r.url) || '';
      Kit.toast(at ? `官网窗口已打开：${at}` : '官网窗口已打开，顶部地址栏可以输入任意网址', 'ok', 3200);
    });
  });

  await refreshAccount();

  // 上次在官网窗口点了「解析这一页」但插件窗口是关着的：窗口重开后补上
  try {
    const pending = await Kit.invoke('browse.take');
    if (pending) adoptPick(pending);
  } catch (e) { /* ignore */ }

  window.__appReady = true;
})();
