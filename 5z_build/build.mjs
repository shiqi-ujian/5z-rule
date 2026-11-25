// 5z CHM → 现代静态网站 构建器 v2
// 输入: 5z_src/ (hh.exe 反编译输出)
// 输出: 5z_web/
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync as _spawnSync } from 'node:child_process';
import { computeArchiveVersions } from './archive-versions.mjs';
import { createContentTransformer, DEFAULT_CONFIG as DEFAULT_KEYWORD_CONFIG } from './lib/linkify.mjs';

const SRC = path.resolve('5z_src');
const OUT = path.resolve('5z_web');
// 构建戳（UTC 前 14 位）：壳资源/正文页 CSS 的 ?v=、旧版归档与上线指纹都用它
const buildTs = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
// 自动发现 5z_src 下的 .hhc 目录文件（CHM 每版文件名不同，如 5z规则1.60版.hhc）
const hhcFiles = fs.readdirSync(SRC).filter(f => /\.hhc$/i.test(f));
if (!hhcFiles.length) {
  console.error('[build] 5z_src 下未找到 .hhc 目录文件，请先反编译 CHM');
  process.exit(1);
}
const HHC = path.join(SRC, hhcFiles[0]);
// 从 hhc 文件名提取版本号（如 "5z规则1.59版.hhc" → "1.59"），用于页面标题
const VERSION = /(\d+(?:\.\d+)+)/.exec(hhcFiles[0])?.[1] || '';
const GB18030 = new TextDecoder('gb18030'); // 参考 5echm_web 项目：gb18030 兜底解码，覆盖更全的中文编码

// 输出目录每次全量重建：先清空 5z_web。
// 起因（1.67）：源 CHM 删了 5 个页面（狗头人/灵约师牵绊/龙兽守卫/奥法/奇物（交通用品）），
// 而 build 只写不清、sync-web 又按 .site-manifest.json「上轮写过、本轮不存在」才删 ⇒
// 已删页面会永久留在站点上（只是从目录树里消失）。清空后清单自然收缩，发布源随之删除。
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

const warnings = [];
const log = (...a) => console.log(...a);

// ---------- 工具 ----------
function decodeEntities(s) {
  return String(s)
    .replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}
function readText(file) {
  const buf = fs.readFileSync(file);
  const head = buf.subarray(0, 2000).toString('latin1');
  return /charset\s*=\s*["']?utf-?8/i.test(head) ? buf.toString('utf8') : GB18030.decode(buf);
}
function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
function relPath(fromDir, to) {
  const f = fromDir.split('/').filter(Boolean);
  const t = to.split('/');
  let i = 0;
  while (i < f.length && i < t.length - 1 && f[i] === t[i]) i++;
  return '../'.repeat(f.length - i) + t.slice(i).join('/');
}
// 块级/换行标签替换为空格（保留词边界），行内标签（font/span/b…）删除（空串），
// 否则 Word 生成的 <b>刺剑</b><b>大师</b> 会在 tag 边界处拆断 CJK bigram「剑大」，
// 导致搜索「刺剑大师」匹配不到该页。行内标签删除后 CJK run 连续，bigram 正确生成。
const BLOCK_TAG_RE = /<(?:br|hr)\s*\/?>|<\/(?:p|div|tr|td|th|li|ul|ol|h[1-6]|table|section|article|header|footer|blockquote|pre|address|figure|figcaption|dt|dd|dl|tbody|thead|tfoot|caption|fieldset|legend|nav|aside|main|math|ml)\s*>|<(?:p|div|tr|td|th|li|ul|ol|h[1-6]|table|section|article|header|footer|blockquote|pre|address|figure|figcaption|dt|dd|dl|tbody|thead|tfoot|caption|fieldset|legend|nav|aside|main|math|ml)(?:\s[^>]*)?\s*\/?>/gi;
function extractText(html) {
  let t = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(BLOCK_TAG_RE, ' ')
    .replace(/<[^>]+>/g, '');
  t = t.replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/&ldquo;/g, '“').replace(/&rdquo;/g, '”').replace(/&middot;/g, '·')
    .replace(/&mdash;/g, '—').replace(/&ndash;/g, '–');
  t = t.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
  return t.replace(/\s+/g, ' ').trim();
}
function tokenize(text) {
  const tokens = [];
  const cjk = text.match(/[\u4e00-\u9fff]+/g) || [];
  for (const seg of cjk) {
    if (seg.length === 1) tokens.push(seg);
    else for (let i = 0; i < seg.length - 1; i++) tokens.push(seg.slice(i, i + 2));
  }
  const en = text.toLowerCase().match(/[a-z0-9]+/g) || [];
  tokens.push(...en);
  return tokens;
}
// 找出页面文本中"命中密度最高"的 120 字窗口，作为搜索结果片段
function bestWindow(text, windowLen = 120) {
  if (!text) return '';
  if (text.length <= windowLen) return text;
  const posW = []; // [字符偏移, 权重]
  const cjkRe = /[\u4e00-\u9fff]+/g;
  let m;
  while ((m = cjkRe.exec(text))) {
    const seg = m[0], base = m.index;
    if (seg.length === 1) posW.push([base, 1]);
    else for (let i = 0; i < seg.length - 1; i++) posW.push([base + i, 1]);
  }
  const enRe = /[a-z0-9]+/gi;
  while ((m = enRe.exec(text))) posW.push([m.index, 1]);
  if (!posW.length) return text.slice(0, windowLen);
  let bestScore = -1, bestStart = 0;
  let l = 0, score = 0;
  for (let r = 0; r < posW.length; r++) {
    score += posW[r][1];
    while (posW[r][0] - posW[l][0] >= windowLen) { score -= posW[l][1]; l++; }
    if (score > bestScore) { bestScore = score; bestStart = posW[l][0]; }
  }
  let snip = text.slice(bestStart, bestStart + windowLen);
  snip = snip.replace(/^\s+|\s+$/g, '');
  return snip;
}

// ---------- 1. 解析 hhc 目录树 ----------
function parseHhc(text) {
  const root = { name: '', local: '', children: [] };
  const stack = [root.children];
  let cur = null;
  const re = /<UL>|<\/UL>|<LI>|<OBJECT[\s\S]*?<\/OBJECT>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const t = m[0];
    if (t === '<UL>') {
      stack.push(cur ? cur.children : stack[stack.length - 1]);
    } else if (t === '</UL>') {
      stack.pop();
    } else if (t === '<LI>') {
      cur = { name: '', local: '', children: [] };
      stack[stack.length - 1].push(cur);
    } else {
      const nm = /name="Name" value="([^"]*)"/i.exec(t);
      const lc = /name="Local" value="([^"]*)"/i.exec(t);
      if (nm) cur.name = decodeEntities(nm[1]);
      if (lc) cur.local = decodeEntities(lc[1]).replace(/\\/g, '/');
    }
  }
  return root.children;
}
const tree = parseHhc(readText(HHC));

// ---------- 2. 存在性检查 + 坏路径节点生成聚合索引页 ----------
// 磁盘文件清单（站点相对路径）
const diskFiles = new Set();
(function collect(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) collect(full);
    else diskFiles.add(path.relative(SRC, full).split(path.sep).join('/'));
  }
})(SRC);
const isHtm = (p) => /\.(htm|html)$/i.test(p);
const exists = (p) => diskFiles.has(p);

const aggPages = new Map(); // siteRel -> html 字符串（坏路径节点的聚合索引页）
function makeAggPage(node) {
  const kids = [];
  (function flat(nodes) {
    for (const n of nodes) {
      if (n.local && exists(n.local)) kids.push(n);
      else if (n.children.length) flat(n.children);
    }
  })(node.children);
  const items = kids.map((k) => {
    const href = relPath(path.posix.dirname(node.local), k.local);
    return `<li><a href="${esc(href)}">${esc(k.name)}</a></li>`;
  }).join('\n');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>${esc(node.name)}</title></head>
<body>
<h1>${esc(node.name)}</h1>
<p>本章包含以下条目：</p>
<ul>
${items}
</ul>
</body></html>`;
}
(function checkTree(nodes) {
  for (const n of nodes) {
    if (n.local && !exists(n.local)) {
      if (isHtm(n.local) && n.children.length) {
        aggPages.set(n.local, makeAggPage(n));
        warnings.push(`坏路径已修复（生成聚合页）: ${n.local}`);
      } else {
        n.local = '';
        warnings.push(`坏路径节点无子页，降级为纯目录: ${n.name}`);
      }
    }
    if (n.children.length) checkTree(n.children);
  }
})(tree);

// ---------- 3. 前序遍历 → 页面顺序 + 面包屑 ----------
const pages = []; // {url, title, parents, idx}
const seen = new Set();
function walk(nodes, parentChain) {
  for (const node of nodes) {
    const chain = parentChain.concat(node);
    if (node.local && !seen.has(node.local)) {
      seen.add(node.local);
      pages.push({
        url: node.local,
        title: node.name,
        parents: chain.slice(0, -1).map(n => n.name),
      });
    }
    if (node.children.length) walk(node.children, chain);
  }
}
walk(tree, []);
log(`目录树节点: ${countNodes(tree)} | 唯一页面: ${pages.length} | 聚合页: ${aggPages.size}`);

// ---------- 3.5 规则书数据（提前到正文生成之前：关键词互链需要 card-data 的锚点/词条） ----------
// 原先在 7.5 步调用；「超链接索引」需要在生成正文时把关键词包成 <a href="目标页#锚点">，
// 所以把 parse-card-data 前移。JSON 同时供 7.5 步合并成 card-data.js。
const CARD_DATA_FILES = ['rules', 'races', 'classes', 'feats', 'spells', 'class-spells', 'maneuvers', 'programs', 'magic-items'];
const cardData = {};
{
  const r = _spawnSync(process.execPath,
    [path.resolve('5z_build/parse-card-data.mjs'), OUT],
    { encoding: 'utf8', timeout: 5 * 60 * 1000 });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stdout.write(r.stderr);
  if (r.status !== 0) {
    console.error('[build] 规则书数据解析失败，中止构建');
    process.exit(1);
  }
  for (const f of CARD_DATA_FILES) {
    const key = f === 'magic-items' ? 'magicItems' : f;
    cardData[key] = JSON.parse(fs.readFileSync(path.join(OUT, 'assets/card-data', f + '.json'), 'utf8'));
  }
}
// 关键词互链配置（缺失/字段不全时用默认值兜底）
let keywordConfig = DEFAULT_KEYWORD_CONFIG;
try {
  const userCfg = JSON.parse(fs.readFileSync(new URL('./keyword-config.json', import.meta.url), 'utf8'));
  keywordConfig = { ...DEFAULT_KEYWORD_CONFIG, ...userCfg };
} catch (e) {
  warnings.push(`keyword-config.json 读取失败，使用默认配置: ${e.message}`);
}
// 怪物数据单独成文件（card-data.js 由车卡器加载，不能把 2MB 怪物数据塞进去），
// 但锚点注入/互链的注册表需要它 → 用一份额外视图，不污染 cardData。
const linkifierData = { ...cardData };
try {
  linkifierData.monsters = JSON.parse(fs.readFileSync(path.join(OUT, 'assets/card-data/monsters.json'), 'utf8'));
} catch (e) {
  warnings.push(`monsters.json 读取失败（怪物锚点将不注入）: ${e.message}`);
}
const linkifier = createContentTransformer({ cardData: linkifierData, config: keywordConfig });

// 注入正文页的页内搜索脚本（照抄 5echm 方案：高亮全部命中 + 浮动导航器 + Alt+↑↓）
const HL_SCRIPT = `<script>
(function () {
  // 在壳 iframe 内时隐藏页内面包屑（壳顶栏已显示路径），独立打开页面时保留
  if (window.self !== window.top) document.documentElement.classList.add('wz-in-frame');
  var state = { marks: [], index: -1, terms: [] };
  var NAV_CSS = '#wz-hl-nav{position:fixed;bottom:14px;right:14px;z-index:2147483647;display:flex;align-items:center;gap:6px;padding:6px 8px;border:1px solid rgba(148,163,184,.55);border-radius:10px;background:rgba(255,255,255,.97);color:#1e293b;box-shadow:0 4px 14px rgba(15,23,42,.2);font:13px/1.3 system-ui,"Microsoft YaHei","PingFang SC",sans-serif}' +
    '#wz-hl-nav button{border:0;border-radius:6px;padding:7px 10px;cursor:pointer;background:#e0e7ff;color:#1e3a8a;font:inherit;font-size:13px;touch-action:manipulation}' +
    '#wz-hl-nav button:hover{background:#c7d2fe}' +
    '#wz-hl-nav .wz-hl-count{min-width:54px;text-align:center;font-weight:600;font-size:13px}' +
    'mark[data-wz-hl]{background:#fde68a;color:inherit;padding:1px 2px;border-radius:2px}' +
    'mark[data-wz-active]{background:#f59e0b;color:#111827;outline:2px solid rgba(245,158,11,.45)}' +
    '@media (prefers-color-scheme: dark){#wz-hl-nav{background:rgba(30,41,59,.97);color:#e2e8f0;border-color:#475569}#wz-hl-nav button{background:#312e81;color:#c7d2fe}}';
  function escRe(s) { return String(s).replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&'); }
  function injectStyle() {
    if (document.getElementById('wz-hl-style')) return;
    var st = document.createElement('style');
    st.id = 'wz-hl-style';
    st.textContent = NAV_CSS;
    (document.head || document.documentElement).appendChild(st);
  }
  function reportCount() {
    try { parent.postMessage({ type: 'wz-hl-count', count: state.marks.length, index: state.index }, '*'); } catch (e) {}
  }
  function clearHighlights() {
    if (state.nav && state.nav.parentNode) state.nav.parentNode.removeChild(state.nav);
    state.nav = null;
    var marks = document.querySelectorAll('mark[data-wz-hl]');
    for (var i = 0; i < marks.length; i++) {
      var m = marks[i];
      if (m.parentNode) m.parentNode.replaceChild(document.createTextNode(m.textContent), m);
    }
    // 合并相邻文本节点：高亮清除后原本连续的词组被拆成多个 text node（如"掷"+"骰"），
    // 不合并会导致之后再也搜不到该词组（如搜过"掷"后搜"掷骰"永远 0 命中）。
    document.body.normalize();
    state.marks = []; state.index = -1;
    reportCount();
  }
  function jump(dir) {
    if (!state.marks.length) return;
    if (state.index >= 0 && state.marks[state.index]) {
      state.marks[state.index].removeAttribute('data-wz-active');
      state.marks[state.index].style.background = '';
      state.marks[state.index].style.outline = '';
    }
    state.index = (state.index + dir + state.marks.length) % state.marks.length;
    var mark = state.marks[state.index];
    mark.setAttribute('data-wz-active', 'true');
    mark.style.background = '#f59e0b';
    mark.style.outline = '2px solid rgba(245,158,11,.5)';
    try { mark.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) { mark.scrollIntoView(true); }
    if (state.nav && state.navCount) state.navCount.textContent = (state.index + 1) + ' / ' + state.marks.length;
    reportCount();
  }
  function highlightAll(terms) {
    terms = (terms || []).filter(function (t) { return t && String(t).trim(); })
      .sort(function (a, b) { return String(b).length - String(a).length; });
    clearHighlights();
    if (!terms.length) return;
    injectStyle();
    var re;
    try { re = new RegExp('(' + terms.map(escRe).join('|') + ')', 'gi'); } catch (e) { return; }
    var walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null, false);
    var nodes = [], node;
    while ((node = walker.nextNode())) {
      var tag = node.parentNode && node.parentNode.tagName;
      if (tag !== 'SCRIPT' && tag !== 'STYLE' && tag !== 'NOSCRIPT' && tag !== 'MARK') nodes.push(node);
    }
    for (var i = 0; i < nodes.length; i++) {
      var text = nodes[i].nodeValue || '';
      if (!text) continue;
      re.lastIndex = 0;
      var m, last = 0, frag = null, found = false;
      while ((m = re.exec(text)) !== null) {
        found = true;
        if (!frag) frag = document.createDocumentFragment();
        if (m.index > last) frag.appendChild(document.createTextNode(text.slice(last, m.index)));
        var mk = document.createElement('mark');
        mk.setAttribute('data-wz-hl', '1');
        mk.textContent = m[0];
        frag.appendChild(mk);
        last = m.index + m[0].length;
        if (m[0].length === 0) re.lastIndex++;
      }
      if (found) {
        if (last < text.length) frag.appendChild(document.createTextNode(text.slice(last)));
        nodes[i].parentNode.replaceChild(frag, nodes[i]);
      }
    }
    state.marks = Array.prototype.slice.call(document.querySelectorAll('mark[data-wz-hl]'));
    if (state.marks.length) {
      var nav = document.createElement('div');
      nav.id = 'wz-hl-nav';
      var prev = document.createElement('button');
      prev.type = 'button'; prev.textContent = '↑ 上一个';
      var count = document.createElement('span');
      count.className = 'wz-hl-count';
      var next = document.createElement('button');
      next.type = 'button'; next.textContent = '下一个 ↓';
      var close = document.createElement('button');
      close.type = 'button'; close.textContent = '✕';
      nav.appendChild(prev); nav.appendChild(count); nav.appendChild(next); nav.appendChild(close);
      document.body.appendChild(nav);
      state.nav = nav; state.navCount = count;
      prev.onclick = function () { jump(-1); };
      next.onclick = function () { jump(1); };
      close.onclick = function () { clearHighlights(); };
      jump(0);
    }
    reportCount();
  }
  document.addEventListener('keydown', function (e) {
    if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      jump(e.key === 'ArrowUp' ? -1 : 1);
    }
  });
  window.addEventListener('message', function (ev) {
    var d = ev.data || {};
    if (d.type === 'wz-highlight' || d.type === 'wz-search') highlightAll(d.terms);
    else if (d.type === 'wz-nav') jump(d.dir);
    else if (d.type === 'wz-clear') clearHighlights();
  });
})();
<\/script>`;

// 关键词互链跳转落点闪烁：锚点本身是空 <a id>，闪它所在的段落/标题。
// 跨页跳转在 load 后触发、同页跳转在 hashchange 时触发（点击同页 #kw-... 不会重新加载）。
const WZ_FLASH_SCRIPT = `<script>
(function () {
  function flash() {
    var h = location.hash;
    if (!h || h.indexOf('#kw-') !== 0) return;
    var el = null;
    try { el = document.getElementById(decodeURIComponent(h.slice(1))); } catch (e) { return; }
    if (!el || !el.closest) return;
    var box = el.closest('p,h1,h2,h3,h4,h5,h6,li,td');
    if (!box) return;
    box.classList.remove('wz-jump-flash');
    void box.offsetWidth;
    box.classList.add('wz-jump-flash');
    setTimeout(function () { box.classList.remove('wz-jump-flash'); }, 1500);
  }
  window.addEventListener('hashchange', flash);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { setTimeout(flash, 30); });
  } else {
    setTimeout(flash, 30);
  }
})();
<\/script>`;

// ---------- 4. 生成正文页（转码 + 注入导航条） ----------
function navHtml(page, depth, fromDir) {
  const rel = '../'.repeat(depth);
  const crumbs = page
    ? [...page.parents.map(p => `<span>${esc(p)}</span>`), `<b>${esc(page.title)}</b>`]
    : [];
  let btns = `<a class="wz-btn" href="${rel}index.html" target="_top">☰ 目录</a>`;
  if (page) {
    const idx = page.idx;
    if (idx > 0) {
      const p = pages[idx - 1];
      btns += `<a class="wz-btn" href="${relPath(fromDir, p.url)}">← ${esc(p.title)}</a>`;
    }
    if (idx < pages.length - 1) {
      const n = pages[idx + 1];
      btns += `<a class="wz-btn" href="${relPath(fromDir, n.url)}">${esc(n.title)} →</a>`;
    }
  }
  return `<div class="wz-nav"><span class="wz-crumbs">${crumbs.join('<i>›</i>')}</span><span class="wz-btns">${btns}</span></div>`;
}

const pageByUrl = new Map(pages.map((p, i) => [p.url, { ...p, idx: i }]));

function processHtml(html, siteRel, page) {
  let out = html;
  const depth = siteRel.split('/').length - 1;
  if (page) {
    const nav = navHtml(page, depth, path.posix.dirname(siteRel));
    out = out.replace(/(<body[^>]*>)/i, (m) => `${m}\n${nav}\n`);
  }
  // 注入壳样式（导航条 wz-* 样式）：此前 body.css 从未被链接，页面内导航条完全无样式
  // ⚠️ 必须带 ?v=<构建戳>：_headers 给 /assets/* 配了 1 年缓存，不带版本号时新增的
  //    .wz-kw 链接样式对回访用户不会生效（2026-10-24 加互链时发现）。
  const cssHref = '../'.repeat(depth) + 'assets/body.css?v=' + buildTs;
  out = out.replace(/(<head[^>]*>)/i, (m) => `${m}\n<link rel="stylesheet" href="${cssHref}">`);
  // 修复 WinCHM/Word 导出的残缺 Content-Type meta（属性值缺闭合引号）：
  // 解析器会把后续整段 HTML 吞进该属性值，导致 <style>、<body>、注入的导航条 div
  // 全部消失、字符集声明失效（WinCHM 页尤甚——下一对引号远在正文里）。
  out = out.replace(/<meta[^>]*?http-equiv\s*=\s*["']?\s*content-type["']?[^>]*>/gi,
    '<meta charset="utf-8">');
  out = out.replace(/charset\s*=\s*["']?gb2312["']?/i, 'charset=utf-8')
    .replace(/charset\s*=\s*["']?gbk["']?/i, 'charset=utf-8');
  // 清理 Word 导出的 File-List / themeData / colorSchemeMapping 残留
  // （指向未复制的 filelist.xml / colorschememapping.xml / themedata.thmx Word 辅助文件）。
  // ⚠️ 必须兼容带引号写法：1.65 源页是 rel=File-List（652 处无引号），1.66 有 48 页被
  //    Word 重存为 rel="File-List"，旧的「无引号」正则会漏掉它们，导致 check-links 报 49 条坏链。
  out = out.replace(/<link\b[^>]*\brel\s*=\s*["']?(?:File-List|themeData|colorSchemeMapping)["']?[^>]*>/gi, '');
  // 注入高亮定位脚本（接收壳的 postMessage，滚动到首个命中词并高亮）+ 互链落点闪烁
  out = out.replace(/<\/body>/i, (m) => HL_SCRIPT + '\n' + WZ_FLASH_SCRIPT + '\n' + m);
  return out;
}

// 4a. 磁盘正文文件
let htmCount = 0, injected = 0;
for (const rel of diskFiles) {
  const ext = path.extname(rel).toLowerCase();
  if (ext === '.hhc' || ext === '.hhk' || ext === '.xml') continue;
  const srcFile = path.join(SRC, rel.split('/').join(path.sep));
  const dest = path.join(OUT, rel.split('/').join(path.sep));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (isHtm(rel)) {
    htmCount++;
    const page = pageByUrl.get(rel);
    let html = readText(srcFile);
    // 「超链接索引」：锚点注入 + 关键词互链（只处理正文；排除页在 linkify 内部跳过）
    try {
      html = linkifier.transform(html, rel).html;
    } catch (e) {
      warnings.push(`关键词互链处理失败: ${rel} (${e.message})`);
    }
    html = processHtml(html, rel, page);
    if (page) injected++;
    fs.writeFileSync(dest, html, 'utf8');
  } else {
    fs.copyFileSync(srcFile, dest);
  }
}
// 4b. 聚合页（坏路径修复）
for (const [siteRel, html] of aggPages) {
  const page = pageByUrl.get(siteRel);
  let out = processHtml(html, siteRel, page);
  if (page) injected++;
  const dest = path.join(OUT, siteRel.split('/').join(path.sep));
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, out, 'utf8');
}
log(`正文页: ${htmCount} | 注入导航: ${injected} | 附件/图片已复制`);

// ---------- 4c. 附件补图 overlay：CHM 丢了、但我们还留着的图片 ----------
// 1.67 的 怪物/元素生物/元素（CR0-7）.htm 仍引用「燃烧之墙蔓延示意图」PNG，但 CHM 自 1.66 起
// 就没收录该文件；此前靠发布源里的历史残留文件「看起来正常」，清空 5z_web 后暴露为坏图。
// 约定：5z_build/overlay/<站点相对路径> 放补丁文件，**只补目标缺失的**，绝不覆盖 CHM 自带的新文件。
{
  const OV = path.resolve('5z_build/overlay');
  if (fs.existsSync(OV)) {
    let added = 0;
    const files = [];
    (function walkOv(dir, rel) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) walkOv(full, r);
        else files.push([full, r]);
      }
    })(OV, '');
    for (const [full, rel] of files) {
      const dest = path.join(OUT, rel.split('/').join(path.sep));
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(full, dest);
      added++;
    }
    if (added) log(`[build] overlay 补回 CHM 缺失附件 ${added} 个`);
  }
}

// ---------- 4b-2. 清理指向「已删除词条」的悬空 #kw- 链接 ----------
// CHM 源本身会残留旧链接：1.65 删除了约 30 个法术（舞光术/援助术/防护毒素/物质重塑/授予技能…），
// 但 法术/职业法术列表/奇械师机关术.htm 仍链接到这些词条。锚点已不可能存在，
// 这里统一把「目标页不存在该锚点」的内部 #kw- 链接降级为纯文字，避免 404 与链接检查失败。
{
  const walkHtml = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(d, e.name);
    if (e.isDirectory()) return walkHtml(full);
    return /\.html?$/i.test(e.name) ? [full] : [];
  });
  const files = walkHtml(OUT);
  const anchorsOf = new Map();
  for (const f of files) {
    const t = fs.readFileSync(f, 'utf8');
    const ids = new Set();
    for (const m of t.matchAll(/\sid="(kw-[^"]*)"/g)) ids.add(m[1]);
    anchorsOf.set(path.resolve(f), ids);
  }
  let dropped = 0;
  for (const f of files) {
    let t = fs.readFileSync(f, 'utf8');
    if (!t.includes('#kw-')) continue;
    const next = t.replace(/<a\b([^>]*?)href="([^"]*?)#(kw-[^"]*)"([^>]*)>([\s\S]*?)<\/a>/gi,
      (whole, pre, hrefPath, anchorRaw, post, inner) => {
        let anchorId = anchorRaw;
        try { anchorId = decodeURIComponent(anchorRaw); } catch (e) { /* 保留原样 */ }
        const target = hrefPath && !/^[a-z]+:/i.test(hrefPath) ? hrefPath : '';
        const targetPath = target
          ? path.resolve(path.dirname(f), target.split('/').join(path.sep))
          : path.resolve(f);
        const ids = anchorsOf.get(targetPath);
        if (ids && ids.has(anchorId)) return whole;   // 有效链接，保留
        dropped++;
        return inner;                                  // 降级为纯文字
      });
    if (next !== t) fs.writeFileSync(f, next, 'utf8');
  }
  if (dropped) log(`悬空 #kw- 链接已降级为文字: ${dropped} 处`);
}

// ---------- 4c. 关键词互链统计 + 门禁 ----------
// 数字大幅低于基线 ⇒ 关键词注册表/锚点/页面结构出问题（例如 CHM 改版），必须让构建失败，
// 否则网站会静默退化成「没有任何互链」。基线为 2026-10-24 首次上线实测值。
{
  const s = linkifier.stats;
  const catStr = Object.entries(s.byCat).map(([k, v]) => `${k} ${v}`).join(' / ');
  log(`关键词互链: ${s.links} 处 / ${s.pagesWithLinks} 页 | ${catStr} | 注册词条 ${linkifier.registry.length} | 注入锚点 ${s.anchors} | HTML +${(s.htmlBytes / 1048576).toFixed(2)} MB`);
  const errs = [];
  // 基线 = 2026-10-24 首次上线实测（15,065 链 / 4,571 锚点 / 2,070 注册词条）
  const MIN_LINKS = 12000, MIN_ANCHORS = 4200, MIN_REGISTRY = 1800, MAX_PAGE_LINKS = 800;
  if (s.links < MIN_LINKS) errs.push(`互链数 ${s.links} < 下限 ${MIN_LINKS}`);
  if (s.anchors < MIN_ANCHORS) errs.push(`注入锚点数 ${s.anchors} < 下限 ${MIN_ANCHORS}`);
  if (linkifier.registry.length < MIN_REGISTRY) errs.push(`关键词注册表 ${linkifier.registry.length} < 下限 ${MIN_REGISTRY}`);
  const topPages = [...s.pageLinks.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (topPages.length) log(`  链接最多的页面: ${topPages.map(([u, n]) => `${u}(${n})`).join(' | ')}`);
  if (topPages.length && topPages[0][1] > MAX_PAGE_LINKS) {
    errs.push(`单页链接数 ${topPages[0][1]} > 上限 ${MAX_PAGE_LINKS}（${topPages[0][0]}，可能是排除页遗漏）`);
  }
  if (errs.length) {
    console.error('[build] 关键词互链自检失败：');
    for (const e of errs) console.error('  ✗ ' + e);
    process.exit(1);
  }
}

// ---------- 5. 搜索倒排索引 ----------
for (const p of pages) {
  if (aggPages.has(p.url)) {
    p.searchTitle = p.title;
    p.text = extractText(aggPages.get(p.url)) + ' ' + p.title;
    p.snippet = bestWindow(p.text);
    continue;
  }
  try {
    const html = readText(path.join(SRC, p.url.split('/').join(path.sep)));
    const t = /<title>([\s\S]*?)<\/title>/i.exec(html);
    const title = (t && t[1].trim()) ? t[1].trim() : p.title;
    p.searchTitle = title;
    p.text = extractText(html);
    p.snippet = bestWindow(p.text);
  } catch (e) {
    warnings.push(`页面缺失: ${p.url} (${e.message})`);
    p.text = '';
    p.searchTitle = p.title;
    p.snippet = '';
  }
}
log(`搜索文本提取完成，总字数: ${pages.reduce((s, p) => s + p.text.length, 0)}`);

// 第一遍：统计词频（正文 tf 与标题 tf 分开，标题命中独立加权）
const inv = new Map(); // term -> Map(idx -> {b: 正文词频, t: 标题词频})
for (let i = 0; i < pages.length; i++) {
  const p = pages[i];
  const tm = new Map();
  for (const tk of tokenize(p.searchTitle)) {
    const e = tm.get(tk) || { b: 0, t: 0 };
    e.t++;
    tm.set(tk, e);
  }
  for (const tk of tokenize(p.text)) {
    const e = tm.get(tk) || { b: 0, t: 0 };
    e.b++;
    tm.set(tk, e);
  }
  for (const [tk, e] of tm) {
    let m = inv.get(tk);
    if (!m) inv.set(tk, (m = new Map()));
    m.set(i, e);
  }
}
// 第二遍：BM25 相关性加权（tf 饱和 + 文档长度归一化 + 标题 ×8）
const N = pages.length;
const avgdl = pages.reduce((s, p) => s + p.text.length, 0) / Math.max(1, N);
const K1 = 1.2, B = 0.75;
const invArr = {};
for (const [term, m] of inv) {
  const df = m.size;
  const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
  const a = [];
  for (const [idx, e] of m) {
    const dl = pages[idx].text.length || 1;
    const norm = K1 * (1 - B + B * dl / avgdl);
    const bm25 = (e.b * (K1 + 1)) / (e.b + norm);
    const w = Math.round(10 * idf * (bm25 + 8 * e.t));
    a.push(idx, Math.max(1, w));
  }
  invArr[term] = a;
}
const pageArr = [];
for (const p of pages) pageArr.push(p.url, p.searchTitle, p.snippet);
// 标题倒排索引（支持"只匹配标题"选项）
const titleInv = {};
for (let i = 0; i < pages.length; i++) {
  const seenT = new Set(tokenize(pages[i].searchTitle));
  for (const tk of seenT) {
    (titleInv[tk] = titleInv[tk] || []).push(i);
  }
}
const indexJson = JSON.stringify({ p: pageArr, inv: invArr, ti: titleInv });
const idxBytes = Buffer.byteLength(indexJson, 'utf8');
fs.mkdirSync(path.join(OUT, 'assets'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'assets', 'search-index.json'), indexJson);
// 预压缩 gzip 版本（手机端加载更快；前端优先使用并自动解压）
fs.writeFileSync(path.join(OUT, 'assets', 'search-index.json.gz'),
  zlib.gzipSync(Buffer.from(indexJson, 'utf8'), { level: 9 }));
// 索引版本号（前端用它判断本地 IndexedDB 缓存是否过期）
fs.writeFileSync(path.join(OUT, 'assets', 'idx-version.txt'),
  new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14));
log(`搜索索引: ${inv.size} 词条, ${(idxBytes / 1048576).toFixed(2)} MB (gzip ${(fs.statSync(path.join(OUT, 'assets', 'search-index.json.gz')).size / 1048576).toFixed(2)} MB)`);

// ---------- 6. 生成应用壳 index.html ----------
function minifyNode(n) {
  const o = { i: n._id, n: n.name };
  if (n.local) o.u = n.local;
  if (n.children.length) o.c = n.children.map(minifyNode);
  return o;
}
let idc = 0;
(function assignId(nodes) {
  for (const n of nodes) { n._id = idc++; if (n.children.length) assignId(n.children); }
})(tree);
const tocJson = JSON.stringify(tree.map(minifyNode));
const defaultPage = pages.length ? encodeURI(pages[0].url) : '';

let shell = fs.readFileSync(new URL('./shell.html', import.meta.url), 'utf8');
// 占位符替换（split/join 全量替换，占位符可能出现多次）
const shellRepl = [
  ['__TITLE__', VERSION ? `5z 规则 ${VERSION} 版` : '5z 规则网页版'],
  ['__VERSION__', VERSION],
  ['__PAGE_COUNT__', String(pages.length)],
  ['__DEFAULT_PAGE__', defaultPage],
  ['__TOC_JSON__', tocJson],
  ['__BUILD_TS__', buildTs],
];
for (const [ph, val] of shellRepl) shell = shell.split(ph).join(val);
fs.writeFileSync(path.join(OUT, 'index.html'), shell, 'utf8');

// ---------- 7. 复制壳资源 ----------
for (const f of ['site.css', 'app.js', 'body.css', 'favicon.svg', 'car.js', 'car.css', 'picker.js', 'picker.css', 'fflate.min.js', 'dict.js', 'dict.css', 'calculator.js', 'calculator.css']) {
  fs.copyFileSync(new URL('./assets/' + f, import.meta.url), path.join(OUT, 'assets', f));
}

// ---------- 7.5 车卡数据（3.5 步已解析并前移；这里只合并成单个 js + 怪物数据） ----------
{
  // 合并为 script 可加载的单文件（file:// 直开时 fetch 被浏览器禁止，script 标签不受限）
  const dataJs = 'window.__CAR_DATA__ = ' + JSON.stringify(cardData).replace(/</g, '\\u003c') + ';\n';
  fs.writeFileSync(path.join(OUT, 'assets', 'card-data.js'), dataJs, 'utf8');
  // 魔法物品 id 迁移表（升版时物品页内插删条目会让 "页.htm#序号" 形式的 id 整体位移，
  // 旧存档只按 id 精确匹配会静默指向别的物品）。源表 5z_build/mi-id-migrations.json 按
  // 「旧规则版本 → {to, ids}」维护，车卡器 load() 会按存档里的 rulesVersion 套用。
  try {
    const migr = fs.readFileSync(new URL('./mi-id-migrations.json', import.meta.url), 'utf8').trim();
    fs.appendFileSync(path.join(OUT, 'assets', 'card-data.js'),
      'window.__MI_ID_MIGRATIONS__ = ' + migr + ';\n', 'utf8');
  } catch (e) { /* 无迁移表（首次建站/无升版）时跳过 */ }
  // 改名表（旧名 → 新名）：规则书改名/清理英文别称时，旧存档按名回退也能找回同一件物品
  try {
    const ren = fs.readFileSync(new URL('./mi-renames.json', import.meta.url), 'utf8').trim();
    fs.appendFileSync(path.join(OUT, 'assets', 'card-data.js'),
      'window.__MI_RENAMES__ = ' + ren + ';\n', 'utf8');
  } catch (e) { /* 无改名表时跳过 */ }

  // 怪物词典数据单独成文件：card-data.js 会被车卡器（car.html）加载，4.6MB 已不小；
  // 679 只怪的结构化数据约 1.4MB，只在词典页（dict.html）加载，避免拖慢车卡器。
  // 同时保留 assets/card-data/monsters.json 供骰子机器人构建脚本直接读取（同源单一数据源）。
  const monsters = JSON.parse(fs.readFileSync(path.join(OUT, 'assets/card-data', 'monsters.json'), 'utf8'));
  const monsterJs = 'window.__MONSTER_DATA__ = ' + JSON.stringify({ version: (cardData.rules || {}).version || '', monsters }).replace(/</g, '\\u003c') + ';\n';
  fs.writeFileSync(path.join(OUT, 'assets', 'monster-data.js'), monsterJs, 'utf8');
  log(`[build] 怪物词典: ${monsters.length} 只 → assets/monster-data.js (${(monsterJs.length / 1024 / 1024).toFixed(2)} MB)`);

  // Excel 导出：自研模板（car.js 纯 JS 生成，数据来自 card-data，无需外部模板文件）
  // 旧版基于官方模板 dnd5z人物卡模板改.xlsx 的 car-tpl.js 已废弃移除
}

// ---------- 7.6 车卡页面（小页面，数据走独立 script；静态资源带构建版本防缓存） ----------
{
  let carHtml = fs.readFileSync(new URL('./car.html', import.meta.url), 'utf8');
  carHtml = carHtml.split('__BUILD_TS__').join(buildTs);
  fs.writeFileSync(path.join(OUT, 'car.html'), carHtml, 'utf8');
}

// ---------- 7.7 词典页面（法术/战技/程序） ----------
{
  let dictHtml = fs.readFileSync(new URL('./dict.html', import.meta.url), 'utf8');
  dictHtml = dictHtml.split('__BUILD_TS__').join(buildTs);
  fs.writeFileSync(path.join(OUT, 'dict.html'), dictHtml, 'utf8');
}

// ---------- 7.8 辅助计算器页面 ----------
{
  let calcHtml = fs.readFileSync(new URL('./calculator.html', import.meta.url), 'utf8');
  calcHtml = calcHtml.split('__BUILD_TS__').join(buildTs);
  fs.writeFileSync(path.join(OUT, 'calculator.html'), calcHtml, 'utf8');
}

// ---------- 8. 部署辅助文件 ----------
fs.writeFileSync(path.join(OUT, '404.html'), `<!DOCTYPE html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>页面不存在 - 5z 规则</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,"Microsoft YaHei",sans-serif;background:#f6f7fb;color:#1e293b}
.card{text-align:center;padding:40px}
h1{font-size:48px;margin:0 0 12px;color:#7c3aed}
p{color:#64748b;margin:0 0 24px}
a{color:#7c3aed;font-weight:600;text-decoration:none;padding:10px 22px;border:1px solid #ddd6fe;border-radius:10px;background:#fff}
</style></head>
<body><div class="card"><h1>404</h1><p>你要找的页面不存在，或已被移动。</p><a href="index.html">← 返回目录</a></div></body></html>
`);
fs.writeFileSync(path.join(OUT, 'robots.txt'), 'User-agent: *\nAllow: /\n# 旧版规则书为历史存档，避免搜索引擎收录重复内容\nDisallow: /v/\n');

// ---------- 8.4 Cloudflare 缓存策略 ----------
// 背景：Pages 默认给 HTML 发 `public, max-age=14400, must-revalidate`（4 小时）。
// 发布新版本时，边缘缓存的旧 index.html 仍会在 TTL 内被直接命中，表现为
// 「源站已是新版、不同 Cloudflare 节点看到不同版本」（1.62 发布时实际踩到过）。
//
// 分两层，缺一不可：
//   1) `_headers`——只管静态资源。官方文档明确它「applied to static asset responses」，
//      对 HTML 文档不生效（实测：/assets/* 的长缓存生效，/* 与 /index.html 都不生效）。
//      所以这里只声明资源长缓存；HTML 交给下面的 Function。
//   2) `functions/[[path]].js`——Pages Functions 生成的响应不受 `_headers` 影响，
//      正好用来给 HTML 补上「不缓存、每次回源校验」，换版本立即生效。
fs.writeFileSync(path.join(OUT, '_headers'),
  [
    '# 由 5z_build/build.mjs 自动生成，请勿手改',
    '# 注意：_headers 只作用于静态资源；HTML 的缓存策略见 functions/[[path]].js',
    '',
    '# 带构建戳的资源（?v=__BUILD_TS__）长缓存；改内容必换 URL',
    '/assets/*',
    '  Cache-Control: public, max-age=31536000',
    '',
  ].join('\n'));

// ---------- 8.4.1 旧版规则书存档（git 历史 + Pages Function 反向代理） ----------
// 需求：群友希望查看旧版规则书，而站点只展示最新版。
// 做法：旧版内容不复制进仓库——构建时从 git 历史算出「每个历史版本最后发布时的提交号」，
//       由 Cloudflare Pages Function 把这些提交里的站点文件反向代理到 /v/<版本>/ 下，
//       旧版站点自身的相对链接 / CSS / 图片 / 当时的搜索索引都能自然工作（见 function-template.js）。
// 归档提交的推算规则见 5z_build/archive-versions.mjs 顶部注释。
const archive = computeArchiveVersions({ cwd: path.resolve('.'), currentVersion: VERSION });
const archiveJson = {
  generatedAt: archive.generatedAt,
  source: archive.source,
  repo: archive.repo,
  versions: archive.versions,
  ...(archive.error ? { error: archive.error } : {}),
};
fs.mkdirSync(path.join(OUT, 'assets', 'archive'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'assets', 'archive', 'versions.json'),
  JSON.stringify(archiveJson, null, 2) + '\n', 'utf8');
log(`旧版存档: ${archive.versions.length} 个历史版本` +
  (archive.versions.length ? ` (${archive.versions.map(v => 'v' + v.version).join(' / ')})` : '') +
  (archive.error ? `（git 信息不可用: ${archive.error}）` : ''));

// 落地页「旧版规则书」：版本卡片在这里服务端渲染，前端只探测代理是否可用
{
  const cards = [];
  cards.push(`<a class="card latest" href="index.html">
    <div class="v">v${esc(VERSION)}<span class="tag">最新</span></div>
    <div class="meta">共 ${pages.length} 页 · 当前线上版本</div>
    <div class="open">进入最新版 →</div>
  </a>`);
  for (const v of archive.versions) {
    const meta = [v.date ? `${esc(v.date)} 最后更新` : '', v.pages ? `共 ${v.pages} 页` : '']
      .filter(Boolean).join(' · ');
    cards.push(`<a class="card" href="v/${esc(v.version)}/" title="${esc(v.label)} · 快照 ${esc(v.commit.slice(0, 7))}">
    <div class="v">v${esc(v.version)}<span class="tag">旧版</span></div>
    <div class="meta">${meta}</div>
    <div class="open">进入浏览 →</div>
  </a>`);
  }
  const emptyNotice = archive.versions.length ? '' : `
  <div class="empty">未检测到历史版本存档：当前构建环境缺少 git 历史或未配置 GitHub remote。旧版规则书需要从仓库历史读取，请在本仓库的完整克隆中运行构建。</div>`;
  let page = fs.readFileSync(new URL('./archive.html', import.meta.url), 'utf8');
  page = page
    .split('__VERSION_CARDS__').join(cards.join('\n  '))
    .split('__ARCHIVE_EMPTY__').join(emptyNotice)
    .split('__CURRENT_VERSION__').join(esc(VERSION))
    .split('__CURRENT_PAGES__').join(String(pages.length));
  fs.writeFileSync(path.join(OUT, '旧版规则.html'), page, 'utf8');
}

// Pages Function：旧版代理 + 原「HTML 不缓存」逻辑，存档清单在构建时注入
fs.mkdirSync(path.join(OUT, 'functions'), { recursive: true });
{
  const fnManifest = {
    generatedAt: archiveJson.generatedAt,
    repo: archiveJson.repo,
    versions: archiveJson.versions.map(v => ({
      version: v.version, commit: v.commit, date: v.date, pages: v.pages,
    })),
  };
  let fn = fs.readFileSync(new URL('./function-template.js', import.meta.url), 'utf8');
  fn = fn.split('__ARCHIVE_MANIFEST__').join(JSON.stringify(fnManifest));
  fs.writeFileSync(path.join(OUT, 'functions', '[[path]].js'), fn, 'utf8');
}

// _routes.json：Functions 只处理文档路径与 /v/* 旧版代理，静态资源目录排除在外，
// 避免给 4.5MB 的 card-data.js / 搜索索引白白套一层 Function 调用。
// 注意：Pages 会把 /x.html 308 到 /x，所以这里必须用无扩展名的规范路径。
fs.writeFileSync(path.join(OUT, '_routes.json'), JSON.stringify({
  version: 1,
  include: ['/', '/index.html', '/car', '/dict', '/calculator', '/404.html', '/更新日志', '/v', '/v/*'],
  exclude: ['/assets/*', '/favicon.ico', '/robots.txt', '/_headers', '/_routes.json'],
}, null, 2) + '\n');


// ---------- 8.5 更新日志页（由 5z_build/changelog.json 渲染，随构建发布） ----------
{
  const r = _spawnSync(process.execPath,
    [path.resolve('5z_build/gen-changelog.mjs'), OUT],
    { encoding: 'utf8', timeout: 60 * 1000 });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stdout.write(r.stderr);
  if (r.status !== 0) {
    console.error('[build] 更新日志页生成失败，中止构建');
    process.exit(1);
  }
}

log('--- 构建完成 ---');
log(`输出: ${OUT}`);
if (warnings.length) {
  log(`警告 (${warnings.length}):`);
  warnings.slice(0, 30).forEach(w => log('  ! ' + w));
}

function countNodes(nodes) {
  let n = 0;
  for (const x of nodes) { n += 1 + (x.children.length ? countNodes(x.children) : 0); }
  return n;
}
