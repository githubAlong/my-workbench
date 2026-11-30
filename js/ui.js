import { api, el, esc, toast, ls, sheet } from './core.js';
import { setActiveAccount, load as loadLocalDB } from './localdb.js';
import { DEFAULT_PLACE } from './weather-view.mjs';

/* ---------------- 图标 ---------------- */
const I = {
  home: '<path d="M3 10.6 12 3.5l9 7.1V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>',
  work: '<rect x="3" y="7.5" width="18" height="13" rx="2.5"/><path d="M8.5 7.5V6a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v1.5M3 12.5h18"/>',
  daily: '<rect x="4" y="3.5" width="16" height="17" rx="3"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4"/>',
  study: '<path d="M4 5.5A2 2 0 0 1 6 3.5h13v15H6a2 2 0 0 0-2 2z"/><path d="M4 20.5V5.5"/>',
  me: '<circle cx="12" cy="8.5" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  /* 「我的」页里单独出现的「账号」图标。I 表原本只有 me，icon('user') 会
     落到兜底的 clock，页面上显示成一只时钟，看着像加载中。 */
  user: '<circle cx="12" cy="8.5" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  trash: '<path d="M4 7h16M9.5 7V5.2a1.2 1.2 0 0 1 1.2-1.2h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l.8 12.1a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9L17.5 7"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  bell: '<path d="M18 15.5V11a6 6 0 1 0-12 0v4.5L4.5 18h15z"/><path d="M10 21h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  cal: '<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 9.5h17M8 3.5v3M16 3.5v3"/>',
  speak: '<path d="M4 9.5h3l4-3.5v12l-4-3.5H4z"/><path d="M15 8.5a5 5 0 0 1 0 7M17.6 6a8.5 8.5 0 0 1 0 12"/>',
  loc: '<path d="M12 21s6.5-6.2 6.5-11A6.5 6.5 0 0 0 5.5 10c0 4.8 6.5 11 6.5 11z"/><circle cx="12" cy="10" r="2.3"/>',
  left: '<path d="m14.5 6-6 6 6 6"/>',
  right: '<path d="m9.5 6 6 6-6 6"/>',
  down: '<path d="m6 9.5 6 6 6-6"/>',
  up: '<path d="m6 14.5 6-6 6 6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  edit: '<path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z"/>',
  download: '<path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19.5h14"/>',
  upload: '<path d="M12 20V9m0 0 4 4m-4-4-4 4M5 4.5h14"/>',
  file: '<path d="M6 3.5h7l5 5v12H6z"/><path d="M13 3.5v5h5"/>',
  play: '<path d="M8 5.5 19 12 8 18.5z"/>',
  dice: '<rect x="4" y="4" width="16" height="16" rx="4"/><circle cx="9" cy="9" r="1.2"/><circle cx="15" cy="15" r="1.2"/><circle cx="12" cy="12" r="1.2"/>',
  users: '<circle cx="9" cy="8.5" r="3.4"/><path d="M3 20a6 6 0 0 1 12 0"/><path d="M16 5.5a3.4 3.4 0 0 1 0 6M17.5 20a6.4 6.4 0 0 0-1.4-4"/>',
  book: '<path d="M5 4.5h9a3 3 0 0 1 3 3v12H8a3 3 0 0 0-3 3z"/><path d="M17 19.5h2v-15h-2"/>',
  zap: '<path d="M13 2 4.5 13.5H11l-1 8.5 8.5-11.5H12z"/>',
  alert: '<path d="M12 3.5 21 20H3z"/><path d="M12 9v5"/><circle cx="12" cy="17" r=".9" fill="currentColor" stroke="none"/>',
  briefcase: '<rect x="3" y="7.5" width="18" height="12" rx="2.5"/><path d="M9 7.5V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v1.5"/>',
  car: '<path d="M4 16.5V12l2-5h12l2 5v4.5"/><path d="M4 16.5h16M7 16.5v2M17 16.5v2"/><circle cx="7.5" cy="12.8" r="1"/><circle cx="16.5" cy="12.8" r="1"/>',
  wallet: '<rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18"/><circle cx="17" cy="14" r="1.2" fill="currentColor" stroke="none"/>',
  folder: '<path d="M3.5 6.5A1.5 1.5 0 0 1 5 5h4l2 2.5h8a1.5 1.5 0 0 1 1.5 1.5v9A1.5 1.5 0 0 1 19 19.5H5A1.5 1.5 0 0 1 3.5 18z"/>',
  drop: '<path d="M12 3.5s5.5 6 5.5 9.8A5.5 5.5 0 0 1 12 19a5.5 5.5 0 0 1-5.5-5.7C6.5 9.5 12 3.5 12 3.5z"/>',
  wind: '<path d="M3 8h9a3 3 0 1 0-3-3"/><path d="M3 12h13a3 3 0 1 1-3 3"/><path d="M3 16h6"/>',
  rain: '<path d="M7 15a4 4 0 0 1 .6-8 5.5 5.5 0 0 1 10.6 1.3A3.4 3.4 0 0 1 17.6 15z"/><path d="M8.5 18.5 7.5 21M12.5 18.5 11.5 21M16.5 18.5 15.5 21"/>',
  uv: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.2 5.2l1.4 1.4M17.4 17.4l1.4 1.4M18.8 5.2l-1.4 1.4M6.6 17.4l-1.4 1.4"/>',
  sunrise: '<path d="M12 3.5v5M9.5 6 12 3.5 14.5 6"/><path d="M3 18h18M6.5 18a5.5 5.5 0 0 1 11 0"/><path d="M2.5 14 4 15.5M21.5 14 20 15.5"/>',
  sunset: '<path d="M12 8.5v-5M9.5 6 12 8.5 14.5 6"/><path d="M3 18h18M6.5 18a5.5 5.5 0 0 1 11 0"/><path d="M2.5 14 4 15.5M21.5 14 20 15.5"/>',
  refresh: '<path d="M20 11.5a8 8 0 1 0-2.3 5.6"/><path d="M20 4.5v6h-6"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  shield: '<path d="M12 3.5 20 6v6c0 5-4 7.6-8 8.5-4-.9-8-3.5-8-8.5V6z"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.8a4 4 0 0 1 8 0v2.7"/>',
  logout: '<path d="M15 8V5.5H4v13h11V16M9.5 12h11m0 0-3.5-3.5M20.5 12 17 15.5"/>',
  moon: '<path d="M20 14.5A8.6 8.6 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5z"/>',
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.2 5.2l1.6 1.6M17.2 17.2l1.6 1.6M18.8 5.2l-1.6 1.6M6.8 17.2l-1.6 1.6"/>',
  qr: '<rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><path d="M14 14h2v2h-2zM18 14h2v2M14 18h2v2h-2M18 20h2"/>',
  pin: '<path d="M9 3.5h6l-1 5 3 3v2H7v-2l3-3z"/><path d="M12 13.5v7"/>',
  undo: '<path d="M9 8H5V4"/><path d="M5 8a8 8 0 1 1-1 9"/>',
  chart: '<path d="M4 20V9M10 20V4M16 20v-7M22 20H2"/>',
  camera: '<rect x="3" y="7" width="18" height="13" rx="3"/><circle cx="12" cy="13.5" r="3.6"/><path d="M8.5 7l1.2-2h4.6L15.5 7"/>',
  /* 扫一扫：四角取景框 + 中间一条扫描线。比用 camera 图标更准确——
     camera 表示「拍照片」，这里要做的事是「读一个码」。 */
  scan: '<path d="M4 8.5V6a2 2 0 0 1 2-2h2.5M15.5 4H18a2 2 0 0 1 2 2v2.5M20 15.5V18a2 2 0 0 1-2 2h-2.5M8.5 20H6a2 2 0 0 1-2-2v-2.5"/><path d="M4.5 12h15"/>',
  wrench: '<path d="M14.7 6.3a4 4 0 0 0 5 5l-9.4 9.4a2.8 2.8 0 0 1-4-4z"/><path d="M14.7 6.3 17.4 3.6a4.6 4.6 0 0 1 3 3l-2.7 2.7"/>',
  book: '<path d="M4 5.5A2 2 0 0 1 6 3.5h6v17H6a2 2 0 0 0-2 2z"/><path d="M20 5.5a2 2 0 0 0-2-2h-6v17h6a2 2 0 0 1 2 2z"/>',
  expand: '<path d="M4 9V5.5A1.5 1.5 0 0 1 5.5 4H9M15 4h3.5A1.5 1.5 0 0 1 20 5.5V9M20 15v3.5a1.5 1.5 0 0 1-1.5 1.5H15M9 20H5.5A1.5 1.5 0 0 1 4 18.5V15"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  /* 云端相关：登录、换设备、云端存储 —— 加在同一张表里，避免再出现「图标名写错变成时钟」 */
  cloud: '<path d="M7 18a4.5 4.5 0 0 1 .7-8.9 6 6 0 0 1 11.6 1.4A3.8 3.8 0 0 1 17.7 18z"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M10.5 5.5h3"/><circle cx="12" cy="18" r="1" fill="currentColor" stroke="none"/>',
  link: '<path d="M10 13.5a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1.4 1.4"/><path d="M14 10.5a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1.4-1.4"/>',
  grid: '<rect x="4" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.6"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.6"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.6"/>',
  gift: '<rect x="4" y="10" width="16" height="10.5" rx="2"/><path d="M3 10h18v3.5H3z"/><path d="M12 10v10.5"/><path d="M12 10c-1.2 0-4-1-4-3a2 2 0 0 1 4 0c0 2-2.8 3-4 3z"/><path d="M12 10c1.2 0 4-1 4-3a2 2 0 0 0-4 0c0 2 2.8 3 4 3z"/>',
  dice: '<rect x="4" y="4" width="16" height="16" rx="3.5"/><circle cx="9" cy="9" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="15" r="1.3" fill="currentColor" stroke="none"/><circle cx="15" cy="9" r="1.3" fill="currentColor" stroke="none"/><circle cx="9" cy="15" r="1.3" fill="currentColor" stroke="none"/>',
  /* 在现有的图标里加上这一行 */
  sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h9M17 18h3"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="15" cy="18" r="2"/>',
  star: '<path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2-6.2 3.2 1.2-6.8-5-4.9 6.9-1z"/>',
};
export function icon(name, size = 20, cls = '') {
  const p = I[name] || I.clock;
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
}

/* ---------------- 应用状态 ---------------- */
export const state = {
  user: null,
  route: 'home',
  theme: (() => { try { return document.documentElement.dataset.theme || 'light'; } catch { return 'light'; } })(),
  unread: 0,
  weather: ls.get('weather', null),
  city: ls.get('city', { ...DEFAULT_PLACE }),
  /* auto = 进入首页时尝试更新当前位置；拒绝权限后自动切回 manual。 */
  geoMode: ls.get('geoMode', 'auto'),
};

const navGroupOverrides = new Map();

export const NAV = [
  { id: 'home', label: '首页', icon: 'home' },

      { id: 'lessons', label: '上课', icon: 'zap' },
      /* 上课之后紧跟课表：先知道今天上什么，再记上没上。 */
      { id: 'timetable', label: '课表', icon: 'cal' },
      /* 备课紧接课表：课前看图、课后备课，动线是连着的。 */
      { id: 'prep', label: '备课', icon: 'book' },
      { id: 'repairs', label: '维修', icon: 'wrench' },
      { id: 'attendance', label: '考勤', icon: 'users' },
      { id: 'invigilation', label: '监考', icon: 'shield' },
      { id: 'trips', label: '出差', icon: 'car' },
      { id: 'notes', label: '笔记', icon: 'edit' },
  { id: 'daily', label: '便签', icon: 'daily' },
  { id: 'study', label: '学习', icon: 'study' },
  { id: 'selfstudy', label: '自习', icon: 'clock' },
  { id: 'textbook', label: '教材', icon: 'book' },
  { id: 'pick', label: '点名', icon: 'dice' },
  { id: 'mystery', label: '盲盒', icon: 'gift' },
  { id: 'misconduct', label: '违纪', icon: 'alert' },
  { id: 'bulletin', label: '留言', icon: 'chat' },
  { id: 'recycle', label: '回收站', icon: 'trash' },
  { id: 'me', label: '我的', icon: 'me' },
];

/* 旧的「工作页页签」列表由上面的 NAV 派生，不再单独维护一份，
   否则改一处漏一处（以前 WORK_TABS 和页面里的 if 链就是两份清单）。 */
export const WORK_TABS = NAV.filter(n => ['lessons','timetable','prep','repairs','attendance','invigilation','trips','notes'].includes(n.id)).map(({id,label}) => ({id,label}));
export const DAILY_TABS = [
  { id: 'notes', label: '便签' },
  { id: 'homework', label: '作业' },
];

/* ---------------- 导航层级工具 ----------------
   parentOf('work','materials') → 'work'
   parentOf('work','lessons')   → 'work'
   parentOf('home')             → null
   路由形如 work/materials/textbook，第三段是「课件」内部的视图 key。 */
const SUB_OF = {};
for (const n of NAV) for (const s of (n.sub || [])) SUB_OF[s.id] = n.id;
const THIRD_OF = {};
for (const n of NAV) for (const s of (n.sub || [])) for (const t of (s.sub || [])) THIRD_OF[t.id] = s.id;

export function navNode(id) {
  for (const n of NAV) {
    if (n.id === id) return n;
    for (const s of (n.sub || [])) {
      if (s.id === id) return s;
      for (const t of (s.sub || [])) if (t.id === id) return t;
    }
  }
  return null;
}
/* 某个一级导航当前展开的二级项（用于侧栏高亮与缩进列表） */
export function subCurrentOf(rootId, route) {
  const [seg, tab, third] = String(route || '').split('/');
  if (seg !== rootId) return null;
  if (rootId === 'work') {
    /* 旧地址 #/selfstudy、#/repairs 已经不存在了，但收藏夹里可能还有；
       它们的二级归属仍然报出来，让侧栏高亮落在正确的位置。 */
    if (!tab) return 'lessons';
    if (THIRD_OF[tab]) return THIRD_OF[tab];
    if (SUB_OF[tab] === 'work') return tab;
    return 'lessons';
  }
  if (rootId === 'daily') return tab || 'notes';
  return tab || null;
}

/* ---------------- 主题 ---------------- */
/* 每套主题的元信息 + 色卡预览用到的真实颜色（与 css 中 html[data-theme=x] 保持一致） */
export const THEMES = [
  {
    id: 'light', name: '晴空白', desc: '苹果原生浅色 · iOS 系统蓝', tag: '默认',
    sw: { bg: '#f2f2f7', card: '#ffffff', pri: '#007aff', line: '#e5e5ea', text: '#1c1c1e' },
    meta: '#f2f2f7',
  },
  {
    id: 'ocean', name: '海洋蓝', desc: '比默认更清透的蓝绿调',
    sw: { bg: '#eaf3f8', card: '#fcfdfe', pri: '#1478a8', line: '#d3e5ee', text: '#142b38' },
    meta: '#eaf3f8',
  },
  {
    id: 'green', name: '护眼绿', desc: '低饱和，久看不累',
    sw: { bg: '#eaf2ea', card: '#fdfefd', pri: '#257a40', line: '#d7e4d6', text: '#1b2b1f' },
    meta: '#eaf2ea',
  },
  {
    id: 'warm', name: '暖阳米', desc: '偏暖的纸感底色',
    sw: { bg: '#f7f1e6', card: '#fffdf8', pri: '#a9660f', line: '#e8ddc9', text: '#33291c' },
    meta: '#f7f1e6',
  },
  {
    id: 'pink', name: '樱花粉', desc: '淡粉柔和，一眼温柔',
    sw: { bg: '#fbf0f4', card: '#fffcfd', pri: '#c03a6b', line: '#f0dde5', text: '#33202a' },
    meta: '#fbf0f4',
  },
  {
    id: 'dark', name: '深色模式', desc: '纯黑底，夜里护眼省电',
    sw: { bg: '#000000', card: '#1c1c1e', pri: '#0a84ff', line: '#38383a', text: '#ffffff' },
    meta: '#000000',
  },
];
export const THEME_MAP = Object.fromEntries(THEMES.map((t) => [t.id, t]));
export function themeName(id) { return THEME_MAP[id]?.name || '晴空白'; }

export function setTheme(name, { silent = false } = {}) {
  if (!THEME_MAP[name]) name = 'light';
  state.theme = name;
  document.documentElement.dataset.theme = name;
  ls.set('theme', name);
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = THEME_MAP[name].meta;
  if (!silent) toast(`已切换为「${themeName(name)}」`);
  document.dispatchEvent(new CustomEvent('wb:theme', { detail: { theme: name } }));
}
/* 兼容旧调用：在浅色 / 深色之间切换 */
export function toggleTheme() {
  setTheme(state.theme === 'dark' ? 'light' : 'dark');
}

/* 主题选择面板：从侧边栏底部或「我的 - 主题外观」打开同一个 */
export function openThemeSheet() {
  const body = el('<div></div>');
  body.innerHTML = `
    <div class="theme-grid">
      ${THEMES.map((t) => `
        <button class="theme-row${t.id === state.theme ? ' on' : ''}" data-theme-id="${t.id}">
          <span class="theme-swatch" style="background:${t.sw.bg}">
            <i class="sw-top" style="background:${t.sw.bg}">
              <span class="sw-dot" style="background:${t.sw.pri}"></span>
              <span class="sw-bar" style="background:${t.sw.text}"></span>
            </i>
            <i class="sw-mid" style="background:${t.sw.bg}">
              <span class="sw-card" style="background:${t.sw.card};box-shadow:0 0 0 1px ${t.sw.line}"></span>
              <span class="sw-pri" style="background:${t.sw.pri}"></span>
            </i>
            <i class="sw-bot" style="background:${t.sw.card}">
              <span class="sw-nav" style="background:${t.sw.pri}"></span>
            </i>
          </span>
          <span class="theme-meta">
            <span class="theme-name">${esc(t.name)}${t.tag ? `<span class="theme-tag">${esc(t.tag)}</span>` : ''}</span>
            <span class="theme-desc">${esc(t.desc)}</span>
          </span>
          <span class="theme-check">${icon('check', 14)}</span>
        </button>`).join('')}
    </div>`;
  const s = sheetRaw('主题外观', body);
  body.querySelectorAll('[data-theme-id]').forEach((b) => {
    b.onclick = () => {
      const id = b.dataset.themeId;
      setTheme(id);
      body.querySelectorAll('[data-theme-id]').forEach((x) => x.classList.toggle('on', x.dataset.themeId === id));
      // 侧边栏按钮上的文字与色点即时同步（不整页重绘，避免丢失滚动位置）
      syncThemeButton();
    };
  });
  return s;
}
function syncThemeButton() {
  const value = document.getElementById('me-theme-value');
  if (!value) return;
  value.textContent = themeName(state.theme);
}

/* 平铺整页是设备级显示偏好，由「我的」页面统一管理。 */
export function isWideMode() {
  try { return localStorage.getItem('wb.wide') === '1'; } catch { return false; }
}
export function setWideMode(on) {
  const enabled = !!on;
  document.body.classList.toggle('is-wide', enabled);
  try { localStorage.setItem('wb.wide', enabled ? '1' : '0'); } catch { }
  return enabled;
}

/* ---------------- 注册 / 订阅 ---------------- */
export function registerView(fn) { views[fn.name] = fn; }
const views = {};

/* ---------------- 导航 ---------------- */
function navHTML(n, cls) {
  const active = isActive(n.id) ? 'active' : '';
  const badge = n.id === 'me' && state.unread ? `<span class="badge-dot">${state.unread > 99 ? '99+' : state.unread}</span>` : '';
  const isGroup = !!n.sub && cls === 'nav-item';
  const caret = isGroup ? `<span class="nav-caret">${icon(isOpen(n.id) ? 'down' : 'right', 13)}</span>` : '';
  const action = isGroup
    ? `data-nav-toggle="${n.id}" aria-expanded="${isOpen(n.id)}"`
    : `data-nav="${n.id}"`;
  return `<button class="${cls} ${active}" ${action}>
    ${cls === 'bn-item' ? icon(n.icon, 22) : `<span class="ni">${icon(n.icon, 20)}</span>`}
    <span class="nav-label">${n.label}</span>${caret}${badge}</button>`;
}

/* 折叠状态优先于路由默认值：
   当前页面即使仍在「工作 / 小助手」中，用户也可以主动收起菜单；
   页面路由变化时会清除临时覆盖，再按新路由展开对应分组。 */
function routeIsInNavGroup(groupKey, route = state.route) {
  const current = String(route || '');
  return current === groupKey || current.startsWith(groupKey + '/');
}
function isNavGroupOpen(groupKey) {
  if (navGroupOverrides.has(groupKey)) return navGroupOverrides.get(groupKey);
  return routeIsInNavGroup(groupKey);
}
function setNavGroupOpen(groupKey, open) {
  const expanded = !!open;
  navGroupOverrides.set(groupKey, expanded);
  const nested = groupKey.includes('/');
  const box = document.querySelector(nested
    ? `[data-sub3-of="${groupKey}"]`
    : `[data-sub-of="${groupKey}"]`);
  if (box) {
    box.hidden = !expanded;
    box.classList.toggle('open', expanded);
  }
  const button = document.querySelector(`[data-nav-toggle="${groupKey}"]`);
  if (button) {
    button.setAttribute('aria-expanded', String(expanded));
    const caret = button.querySelector('.nav-caret');
    if (caret) caret.innerHTML = icon(expanded ? 'down' : 'right', nested ? 12 : 13);
  }
}
function isOpen(rootId) {
  return isNavGroupOpen(rootId);
}
function subNavHTML(n) {
  if (!n.sub) return '';
  const cur = subCurrentOf(n.id, state.route);
  const open = isOpen(n.id);
  return `<div class="nav-sub${open ? ' open' : ''}" data-sub-of="${n.id}"${open ? '' : ' hidden'}>
    ${n.sub.map((s) => {
    const on = cur === s.id ? 'on' : '';
    const hasThird = Array.isArray(s.sub) && s.sub.length > 0;
    const groupKey = `${n.id}/${s.id}`;
    const nestedOpen = hasThird && isNavGroupOpen(groupKey);
    const action = hasThird
      ? `data-nav-toggle="${groupKey}" aria-expanded="${nestedOpen}"`
      : `data-nav="${n.id}/${s.id}"`;
    return `<button class="nav-subitem ${on}" ${action}>
        ${icon(s.icon, 15)}<span class="nav-label">${s.label}</span>${hasThird ? `<span class="nav-caret">${icon(nestedOpen ? 'down' : 'right', 12)}</span>` : ''}
      </button>
      ${hasThird ? `<div class="nav-sub3" data-sub3-of="${groupKey}"${nestedOpen ? '' : ' hidden'}>${s.sub.map((t) => `
        <button class="nav-subitem lv3 ${String(state.route || '').endsWith('/' + t.id) ? 'on' : ''}" data-nav="${n.id}/${s.id}/${t.id}">
          ${icon(t.icon, 14)}<span class="nav-label">${t.label}</span></button>`).join('')}</div>` : ''}`;
  }).join('')}
  </div>`;
}
function isActive(id) {
  const r = state.route;
  if (id === 'home') return r === 'home' || r === '';
  if (WORK_TABS.some(item => item.id === id)) return r === id || r.startsWith(id + '/');
  if (['selfstudy', 'textbook', 'pick', 'mystery'].includes(id)) return r === id || r.startsWith(id + '/');
  if (id === 'materials') return r === 'materials' || r.startsWith('materials/');
  if (id === 'daily') return r.startsWith('daily');
  if (id === 'study') return r.startsWith('study');
  if (id === 'me') return r === 'me' || r === 'messages' || r === 'profile' || r.startsWith('me/');
  if (id === 'recycle') return r === 'recycle';
  return false;
}

function bindShell() {
  /* 只有真正的页面入口才走路由；分组按钮只负责展开/收起，
     避免一次点击同时触发 go() 和折叠事件，导致菜单刚收起又被路由重绘打开。 */
  document.querySelectorAll('[data-nav]').forEach((b) => { b.onclick = () => go(b.dataset.nav); });
  document.querySelectorAll('.sidebar [data-nav-toggle]').forEach((b) => {
    b.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      const key = b.dataset.navToggle;
      /* 分组标题本身也是一级/二级页面入口：
         点文字进入该分组默认页；只有点右侧箭头才单独折叠/展开。
         之前整行都只执行 toggle，用户点「工作」时页面不切换，
         容易误以为一级导航失效。 */
      if (!e.target.closest('.nav-caret')) {
        setNavGroupOpen(key, true);
        go(key === 'work' ? 'work/lessons' : key);
        return;
      }

      const willOpen = !isNavGroupOpen(key);
      setNavGroupOpen(key, willOpen);

      if (willOpen && !key.includes('/')) {
        document.querySelectorAll('.sidebar [data-nav-toggle]').forEach((other) => {
          const otherKey = other.dataset.navToggle;
          if (other !== b && otherKey && !otherKey.includes('/')) setNavGroupOpen(otherKey, false);
        });
      }

      /* 点击箭头只负责折叠/展开，不改变当前页面。 */
    };
  });
  const su = document.getElementById('side-user');
  if (su) su.onclick = () => go('me');
  /* 拖拽一定要配一个「恢复默认」。
     没有退路的功能用户不敢用——尤其手机上拖到一半松手，卡片落在奇怪的位置，
     找不回来的话下次就不拖了。这里延后导入，避免 home.js ↔ ui.js 循环依赖。 */
  /* 在应用壳层恢复用户保存的整页宽度偏好；开关入口统一放在「我的」。 */
  setWideMode(isWideMode());
}

/* ---------------- 路由 ---------------- */
export function parseHash() {
  const h = (location.hash || '#/home').replace(/^#\/?/, '');
  const [path, qs] = h.split('?');
  return { path: path || 'home', query: Object.fromEntries(new URLSearchParams(qs || '')) };
}
export function go(path) {
  if (location.hash === '#/' + path) render();
  else location.hash = '#/' + path;
}
/* 渲染序号：并发 render（登录后手动 render + hashchange 各触发一次）时，
   只让最后一次渲染的结果落地，避免把内容写进已被替换掉的旧 #main。 */
let renderSeq = 0;
/* 视图卸载钩子：视图里开了轮询/定时器，注册一个清理函数，
   下次换页时自动调用，防止离开页面后还在偷偷请求。 */
let viewCleanup = null;
export function onViewLeave(fn) { viewCleanup = fn; }
export async function render() {
  /* 扫码确认页必须在「是否登录」判断之前拦下来：
     它既要给已登录的人看（确认/拒绝），也要给未登录的人看（先去登录再回来）。
     走常规 render 的话，未登录会直接被踢回登录页，扫码场景就断了。 */
  {
    const h = parseHash();
    if (h.path === 'qr') {
      /* 进确认页之前先把上一个视图的定时器停掉。
         扫码登录的轮询是挂在登录页上的，如果不清理，人在手机上点着确认，
         电脑那边还在偷偷每 2 秒问一次——不是安全问题，但是白白耗电耗流量。 */
      if (viewCleanup) { try { viewCleanup(); } catch {} viewCleanup = null; }
      renderQrConfirm(h.query.id || '');
      return;
    }
  }
  if (!state.user) { renderAuth(); return; }
  const mySeq = ++renderSeq;
  if (viewCleanup) { try { viewCleanup(); } catch {} viewCleanup = null; }
  let { path, query } = parseHash();
  const previousRoute = state.route;
  state.route = path;
  if (previousRoute !== path) navGroupOverrides.clear();
  let [seg, tab, third] = path.split('/');

  if (seg === 'materials' && ['selfstudy', 'textbook', 'pick', 'mystery', 'misconduct', 'bulletin'].includes(tab)) {
    path = path.split('/').slice(1).join('/'); location.replace('#/' + path); return render();
  }
  if (seg === 'work' && tab === 'materials') {
    path = third ? path.split('/').slice(2).join('/') : 'materials';
    location.replace('#/' + path); return render();
  }
  if (seg === 'work' && ['selfstudy', 'textbook', 'pick', 'mystery', 'misconduct', 'bulletin'].includes(tab)) {
    path = path.split('/').slice(1).join('/'); location.replace('#/' + path); return render();
  }
  // Keep bookmarks and in-app links working after promoting work modules.
  if (seg === 'work') {
    path = (tab || 'lessons') + (third ? '/' + third : '');
    location.replace('#/' + path); return render();
  }
  if (seg === 'daily' && !tab) { path = 'daily/notes'; location.replace('#/' + path); return render(); }
  [seg, tab, third] = path.split('/');

  let viewName = seg;
  const isWorkModule = WORK_TABS.some(item => item.id === seg);
  /* 自习管理是独立的一级页面（见 selfstudy.js），不再落到「课件」工具页 */
  /* 违纪、留言板和教材/点名/盲盒一样，走「小助手」视图的 renderStudentModule。
     漏进这个名单会落到下面的兜底：navNode 能找到节点但没有注册视图，
     path 被重写成自身再 return render()，无限递归栈溢出（Maximum call stack size exceeded）。 */
  const isToolModule = ['textbook', 'pick', 'mystery', 'misconduct', 'bulletin'].includes(seg);
  if (isWorkModule) viewName = 'work';
  if (isToolModule) viewName = 'materials';
  if (seg === 'daily') viewName = 'daily';
  if (seg === 'study') viewName = 'study';
  if (seg === 'messages' || seg === 'profile') viewName = 'me';
  /* 【兜底：认不出的地址不再静默退首页】
     以前 views[viewName] 找不到就直接 render 首页 —— 地址栏还写着 #/timetable，
     屏幕上却是首页，看起来像「页面没变」。现在先试一级 id，再试二级 id，
     都不认识才落首页，并且用一次性的 toast 说明，而不是默默换页。 */
  if (!views[viewName]) {
    const hit = navNode(seg);
    if (hit) {
      const root = SUB_OF[seg];
      path = root ? `${root}/${seg}` : seg;
      location.replace('#/' + path); return render();
    }
    viewName = 'home';
    if (!render.__fallbackHinted) {
      render.__fallbackHinted = true;
      setTimeout(() => toast('这个地址打不开，已回到首页', 'warn', 4000), 400);
    }
  }
  const fn = views[viewName];
  const app = document.getElementById('app');
  // 所有页面统一读取后台工作台设计；没有配置的字段分别使用系统默认值。
  // 不依赖 enabled 标记，兼容此前已经保存的品牌配置。
  const brandData = loadLocalDB()?.meta?.workbenchBrand || {};
  const brandTitle = String(brandData.title || '').trim() || '我的工作台';
  const brandSubtitle = String(brandData.subtitle || '').trim() || 'Workbench';
  const brandImage = typeof brandData.image === 'string'
    && /^data:image\/(png|jpeg|webp);base64,/i.test(brandData.image) ? brandData.image : '';
  const defaultBrandLogo = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="4.5" y="4.5" width="15" height="15" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 8v8M8 12h8" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const brandLogo = brandImage
    ? '<img src="' + esc(brandImage) + '" alt="" loading="eager">'
    : defaultBrandLogo;
  const pageShell = `<div class="app">
    <aside class="sidebar">
      <div class="brand brand-static" id="side-brand" aria-label="${esc(brandTitle)}">
        <div class="brand-logo">${brandLogo}</div>
        <div class="brand-copy"><div class="brand-name">${esc(brandTitle)}</div><div class="brand-sub">${esc(brandSubtitle)}</div></div>
      </div>
      <div class="side-nav">${NAV.filter((n) => n.id !== 'me').map((n) => navHTML(n, 'nav-item') + subNavHTML(n)).join('')}</div>
      <div class="sidebar-foot">
        <button class="nav-item side-user-entry${isActive('me') ? ' active' : ''}" id="side-user" data-nav="me" title="打开个人中心" aria-label="我的，${esc(state.user?.nickname || '用户')}"><span class="ni side-user-avatar">${esc((state.user?.nickname || '师').slice(0, 1))}</span><span class="side-user-label"><strong>我的</strong></span></button>
      </div>
    </aside>
    <main class="main" id="main"></main>
    <nav class="bottom-nav"><div class="bn-inner">${NAV.map((n) => navHTML(n, 'bn-item')).join('')}</div></nav>
  </div>`;
  app.innerHTML = pageShell;
  bindShell();
  const main = document.getElementById('main');
  /* 手机端顶部二级条：底部导航只有 6 格一级，二级必须另给一个入口，
     否则手机上根本点不到「维修」「考勤」这些。只在 ≤1100px 显示（CSS 控制）。 */
  const rootId = String(state.route || '').split('/')[0];
  const rootNode = NAV.find((n) => n.id === rootId);
  if (rootNode?.sub) {
    const cur = subCurrentOf(rootId, state.route);
    /* 这条 bar 是 #app 的直接孩子，不在 .main 里。
       .app 是 display:flex，直接塞进去会变成 flex item 横着排在侧栏右边；
       手机上侧栏是抽屉（position:fixed），它就会被撑到「屏幕宽度 + 抽屉宽度」，
       整页横向溢出。所以外层包一个 width:100% 的壳，里面再 position:fixed。 */
    const bar = el(`<div class="sub-nav-wrap"><div class="sub-nav-bar">
      <div class="snb-title">${icon(rootNode.icon, 15)} ${esc(rootNode.label)}</div>
      <div class="snb-list">${rootNode.sub.map((s) => `<button class="snb-item${cur === s.id ? ' on' : ''}" data-nav="${rootId}/${s.id}">${esc(s.label)}</button>`).join('')}</div>
    </div></div>`);
    bar.querySelectorAll('[data-nav]').forEach((b) => { b.onclick = () => go(b.dataset.nav); });
    /* 【滑到头就收掉渐隐】
       每个二级项都是 nowrap，一屏放不下就横向滚动。滚动条已经藏掉，
       所以右边必须留个"还能滑"的视觉暗示（CSS 的 ::after 渐隐）。
       但滑到最后一项时，渐隐还在 → 看起来永远有内容没露出来，很别扭。
       这里按 scrollLeft 实时加/去类名，三种状态：
         · 完全不需要滚动 → no-scroll（两边都不渐隐）
         · 在最左边       → 只右边渐隐
         · 在中间         → 两边都渐隐
         · 在最右边       → 只左边渐隐（at-end）
       用户一进工作页时，同步滚动到当前选中项，避免"选中的那个在屏幕外"。 */
    const barEl = bar.querySelector('.sub-nav-bar');
    const listEl = bar.querySelector('.snb-list');
    const syncEdge = () => {
      const max = listEl.scrollWidth - listEl.clientWidth;
      const x = listEl.scrollLeft;
      barEl.classList.toggle('no-scroll', max <= 2);
      barEl.classList.toggle('at-end', max > 2 && x >= max - 2);
      barEl.classList.toggle('at-start-off', max > 2 && x > 2 && x < max - 2);
    };
    listEl.addEventListener('scroll', syncEdge, { passive: true });
    // 字体/图标加载完宽度会变，resize 时重算
    window.addEventListener('resize', syncEdge, { passive: true });
    /* 【滚到当前选中项 + 算边缘状态，都要等挂进 DOM 之后】
       未挂载的元素 clientWidth / scrollWidth 恒为 0，
       在这里算会把「其实要滚」判成「不用滚」（no-scroll），右侧渐隐反而被关掉 ——
       手机上右边明明还有 5 个二级看不见，边缘却一点暗示都没有。
       所以统一放到插入之后做，再补一帧等字体/图标把宽度撑开。 */
    const initEdge = () => {
      const onItem = listEl.querySelector('.snb-item.on');
      if (onItem && listEl.scrollWidth > listEl.clientWidth) {
        // 用 scrollLeft 手算而不是 scrollIntoView：后者会把整页一起滚下去
        const want = onItem.offsetLeft - listEl.clientWidth / 2 + onItem.offsetWidth / 2;
        listEl.scrollLeft = Math.max(0, Math.min(want, listEl.scrollWidth - listEl.clientWidth));
      }
      syncEdge();
    };
    /* app 里此时只有 .app 一个孩子，main 是 .app 里更深一层的节点，
       所以必须插到 .app 的第一个子节点前面，不能直接拿 main 当参照
       （insertBefore 的参照点必须是 app 的直接子节点）。 */
    app.firstElementChild.insertBefore(bar, app.firstElementChild.firstChild);
    initEdge();
    requestAnimationFrame(initEdge);
  }
  try {
    await fn(main, { tab: isWorkModule || isToolModule ? seg : tab || defaultTab(seg), third: isWorkModule || isToolModule ? tab || '' : third || '', query });
    // 期间又发生了一次 render：本次结果作废（DOM 已被新一次接管）
    if (mySeq !== renderSeq) return;
  } catch (e) {
    if (mySeq !== renderSeq) return;
    console.error(e);
    main.innerHTML = `<div class="empty"><div class="em">${icon('alert', 34)}</div>${esc(e.message || '页面加载失败')}</div>`;
  }
}
const defaultTab = (seg) => (seg === 'work' ? 'lessons' : seg === 'daily' ? 'notes' : '');

/* ---------------- 页面头部 ---------------- */
export function pageHead(title, sub, actions = '') {
  return `<div class="page-head"><div><h1 class="page-title">${esc(title)}</h1>${sub ? `<div class="page-sub">${esc(sub)}</div>` : ''}</div><div class="spacer"></div>${actions}</div>`;
}
export function tabsBar(tabs, base, current) {
  return `<div class="seg" style="margin-bottom:16px">${tabs.map((t) => `<button class="${t.id === current ? 'on' : ''}" data-goto="${base}/${t.id}">${esc(t.label)}</button>`).join('')}</div>`;
}
export function bindTabs(root) {
  root.querySelectorAll('[data-goto]').forEach((b) => { b.onclick = () => go(b.dataset.goto); });
}

/* ---------------- 登录页 ---------------- */
const CHAT_G = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M9.2 3.5C5 3.5 1.7 6.3 1.7 9.8c0 2 1.1 3.8 2.9 5l-.7 2.2 2.5-1.3c.9.3 1.8.4 2.8.4h.6a5.6 5.6 0 0 1-.2-1.5c0-3.3 3.1-5.9 6.9-5.9h.6C17 5.6 13.5 3.5 9.2 3.5Zm-2.6 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2Zm5.2 0a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z"/><path d="M22.3 14.6c0-2.8-2.7-5.1-6-5.1s-6 2.3-6 5.1 2.7 5.1 6 5.1c.7 0 1.4-.1 2-.3l2 1-.6-1.7c1.6-1 2.6-2.5 2.6-4.1Zm-8-1.4a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7Zm4 0a.85.85 0 1 1 0-1.7.85.85 0 0 1 0 1.7Z"/></svg>';
const QQ_G = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.5c-3.2 0-5.2 2.3-5.2 5.4 0 .8-.1 1.6-.4 2.3-.5-.6-.9-1.4-1.1-2-.1-.4-.5-.6-.8-.4-.3.1-.5.5-.4.9.3 1.2.8 2.3 1.5 3.2-.8 1.3-1.6 3-1.6 4.4 0 1 .5 1.7 1.3 1.7.6 0 1.1-.4 1.5-1 1 1.4 2.9 2.3 5.2 2.3s4.2-.9 5.2-2.3c.4.6.9 1 1.5 1 .8 0 1.3-.7 1.3-1.7 0-1.4-.8-3.1-1.6-4.4.7-.9 1.2-2 1.5-3.2.1-.4-.1-.8-.4-.9-.3-.2-.7 0-.8.4-.2.6-.6 1.4-1.1 2-.3-.7-.4-1.5-.4-2.3 0-3.1-2-5.4-5.2-5.4Z"/></svg>';
/* 站点能力（登录页据此显示哪些入口），由 /auth/config 填充。
   注意 qrEnabled 与 siteQrLogin 是两件事，别混用：
     qrEnabled   —— 微信 / QQ 第三方扫码通道（需要企业资质 + AppID，本站没有）；
     siteQrLogin —— 本站自己的扫码登录（自己的二维码 + 手机确认）。
   以前只有一个 qrEnabled，看到 false 就以为「扫码登录不能用」，
   于是界面上真能用的扫码 tab 被一行「未开通」误导了很久。 */
/* 登录页在「账号登录」和「账号注册」之间切换。 */
let authMode = 'login';

export const AUTH_CFG = { allowRegister: true, demoMode: false, smsEnabled: false, qrEnabled: false, siteQrLogin: true, wbEnabled: false, testPasscode: false };

export async function loadAuthConfig() {
  try {
    const c = await api.get('/auth/config', null, { silent: true });
    Object.assign(AUTH_CFG, c);
  } catch { /* 取不到就用默认值，保持密码登录可用 */ }
  return AUTH_CFG;
}

/* 11位数字账号 + 密码是工作台统一登录方式。Supabase 内部沿用既有 Phone Auth
   标识字段，但只把它当账号键使用；不验证号码归属、不发送短信、不使用 OTP。 */
const ALLOW_SIGNUP = true;

function authTabsHTML() {
  return `<button type="button" class="${authMode === 'login' ? 'on' : ''}" data-auth-mode="login">登录</button>` +
    (ALLOW_SIGNUP ? `<button type="button" class="${authMode === 'register' ? 'on' : ''}" data-auth-mode="register">注册</button>` : '');
}

/* 从扫码确认页跳去登录的用户，登录完要回到那一次确认。
   只在「确实有未完成的扫码请求」时才回跳，否则正常登录还是进首页——
   不能因为 sessionStorage 里残留过一个 id 就把人莫名其妙带到确认页。 */
function takeQrReturn() {
  let id = '';
  try { id = sessionStorage.getItem('wb_qr_return') || ''; } catch { return ''; }
  if (!id) return '';
  try { sessionStorage.removeItem('wb_qr_return'); } catch {}
  return id;
}

function renderAuth() {
  const app = document.getElementById('app');
  app.innerHTML = `<div class="auth">
    <section class="auth-side" aria-label="教师个人工作台介绍">
      <div class="auth-brand">
        <div class="auth-brand-mark" aria-hidden="true">
          <svg viewBox="0 0 48 48" role="img">
            <path d="M4 18.2 24 8l20 10.2L24 28.5 4 18.2Z" fill="currentColor"/>
            <path d="M12 23.1v9.2c6.7 6.3 17.3 6.3 24 0v-9.2L24 29.2 12 23.1Z" fill="currentColor" opacity=".92"/>
            <path d="M43 19v13" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
            <circle cx="43" cy="34.5" r="2.2" fill="currentColor"/>
          </svg>
        </div>
        <div class="auth-brand-name">教师个人工作台</div>
      </div>
      <div class="auth-hero">
        <h1>一站式教师工作平台</h1>
        <p class="auth-slogan">备课 · 授课 · 考勤 · 教研 · 任务 · 数据</p>
        <div class="auth-feats">
          <div class="auth-feat"><i>${icon('calendar-days', 20)}</i><span>课时管理</span></div>
          <div class="auth-feat"><i>${icon('check-circle', 20)}</i><span>考勤统计</span></div>
          <div class="auth-feat"><i>${icon('book-open', 20)}</i><span>教学记录</span></div>
          <div class="auth-feat"><i>${icon('chart-no-axes-column-increasing', 20)}</i><span>数据报表</span></div>
        </div>
      </div>
      <div class="auth-copy">© ${new Date().getFullYear()} 教师个人工作台</div>
    </section>
    <main class="auth-main">
      <div class="auth-card" id="auth-card"></div>
    </main>
  </div>`;
  authLogin();
}

function authLogin() {
  const card = document.getElementById('auth-card');
  const tabInfo = authTabsHTML();
  card.innerHTML = `
    <div class="auth-tabs">${tabInfo}</div>
    <div id="auth-body"></div>
    <div class="auth-legal">
      <label><input type="checkbox" id="agree" checked><span>我已阅读并同意《服务协议》与《隐私政策》。登录即表示你同意我们按隐私政策处理你的数据。</span></label>
    </div>`;
  card.querySelectorAll('[data-auth-mode]').forEach((tab) => {
    tab.addEventListener('click', () => {
      const nextMode = tab.dataset.authMode;
      if (nextMode !== 'login' && nextMode !== 'register') return;
      authMode = nextMode;
      authLogin();
    });
  });
  authPassword();
}

function checkAgree() {
  const a = document.getElementById('agree');
  if (a && !a.checked) { toast('请先勾选同意服务协议', 'warn'); return false; }
  return true;
}

/* 【已删除】loginQR() + drawQR()
   这两个函数是一套「看起来能用」的假扫码：drawQR 用伪随机数画了一张像二维码的图案，
   手机扫上去不会有任何反应；loginQR 里还有一个「点此模拟手机已确认」的按钮，
   点下去会直接调 /auth/qr/:id/confirm，而那个接口要求调用者已登录——
   也就是自己给自己发授权，等于没有验证。

   真正的扫码登录现在走 authQr()：服务端编码真二维码，手机上打开确认页，
   由已登录的另一台设备点「确认登录」。绑定微信/QQ 必须走开放平台 OAuth，
   本站没接入就明确拒绝（见 /api/auth/bind），不再提供任何「模拟绑定」的旁路。 */

function sheetRaw(title, bodyEl) {
  const mask = el(`<div class="sheet-mask"><div class="sheet">
    <div class="sheet-head"><div class="sheet-title">${esc(title)}</div><button class="icon-btn sheet-close" aria-label="关闭"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div>
  </div></div>`);
  mask.querySelector('.sheet').appendChild(bodyEl);
  document.body.appendChild(mask);
  requestAnimationFrame(() => mask.classList.add('in'));
  const h = { onClose: null };
  let closed = false;
  let onKey = null;
  const close = () => {
    if (closed) return; closed = true;
    if (onKey) document.removeEventListener('keydown', onKey);
    mask.classList.remove('in'); setTimeout(() => mask.remove(), 220); h.onClose?.();
  };
  onKey = (e) => {
    if (e.key !== 'Escape') return;
    const masks = document.querySelectorAll('.sheet-mask');
    if (masks[masks.length - 1] !== mask) return;
    e.stopPropagation(); close();
  };
  document.addEventListener('keydown', onKey);
  mask.querySelector('.sheet-close').onclick = close;
  /* 【点遮罩关闭 —— 必须「按下和松开都在遮罩上」才算】
     原来的写法只判断 click 的 e.target === mask，有两个致命副作用：
       1) 在输入框里拖选文字，鼠标/手指滑出弹层再松开，浏览器把这次点击归到
          mask 上（按下和松开不在同一元素时，click 派发到共同祖先），弹层直接关掉。
          用户视角就是「我点科目想全选/想改字，页面自己关了，白填了」。
       2) 手机上手指稍微滑出弹层就被关，比电脑更容易误触。
     现在记录 pointerdown 的落点，只有落点也在遮罩空白处才关，
     从输入框里拖出去的松手一律不关。 */
  let downOnMask = false;
  mask.addEventListener('pointerdown', (e) => { downOnMask = e.target === mask; });
  mask.addEventListener('click', (e) => {
    if (e.target === mask && downOnMask) close();
    downOnMask = false;
  });
  return { mask, close, set onClose(fn) { h.onClose = fn; } };
}

/* One form handles phone/password sign-in and public registration. */
function authPassword() {
  const isReg = authMode === 'register';
  const body = document.getElementById('auth-body');
  body.innerHTML = `
    <div class="auth-input"><input id="acct" type="text" inputmode="numeric" autocomplete="username"
      placeholder="账号（11位数字）" maxlength="11"></div>
    <div class="auth-input"><input id="pwd" type="password" autocomplete="${isReg ? 'new-password' : 'current-password'}"
      placeholder="${isReg ? '设置密码（至少 8 位）' : '密码'}" maxlength="72"></div>
    <button class="auth-btn" id="do-login" style="margin-top:6px">${isReg ? '注册并登录' : '登录'}</button>
    <div class="small" id="auth-hint" role="alert" aria-live="assertive" style="margin-top:10px;line-height:1.6;color:var(--red)"></div>
    <div class="small muted" style="margin-top:6px;line-height:1.6">
      ${isReg
      ? '使用11位数字作为账号，设置密码后即可登录。不发送短信，也不验证号码归属。'
      : '使用11位数字账号和密码登录。忘记密码请联系管理员重置；数据按账号隔离。'}
    </div>`;

  const hint = document.getElementById('auth-hint');
  const say = (t) => { if (hint) hint.textContent = t || ''; };

  const submit = async () => {
    if (!checkAgree()) return;
    const account = document.getElementById('acct').value.trim();
    const pwd = document.getElementById('pwd').value;
    if (!/^\d{11}$/.test(account)) return toast('请输入11位数字账号', 'warn');
    if (!pwd || (isReg && pwd.length < 8)) return toast(isReg ? '密码至少 8 位' : '请填写密码', 'warn');
    const btn = document.getElementById('do-login');
    say('');
    btn.disabled = true; btn.textContent = isReg ? '注册中…' : '登录中…';

    let cloudAuthed = false;
    try {
      const cloud = await import('./cloud.js');
      cloud.reclaimStorageSpace?.();
      const session = isReg
        ? await cloud.signUpPhone(account, pwd)
        : await cloud.loginPhone(account, pwd);
      if (!session?.uid) throw new Error('Supabase 未返回有效账号，请检查账号密码认证配置');
      cloudAuthed = true;
      setActiveAccount(session.uid);
      if (location.hash.includes('#import=')) {
        try {
          const transfer = await import('./cloudsync.js');
          await transfer.tryImportFromHash();
        } catch (e) {
          toast(e.message || '导入链接处理失败', 'err', 6000);
        }
      }
      let localUser = null;
      let storageTight = false;
      try {
        const local = await api.post('/auth/login-cloud', {
          account,
          phone: session.phone || cloud.normalizePhone(account),
          uid: session.uid,
          email: session.email || '',
        }, { silent: true });
        localUser = local?.user;
      } catch (localErr) {
        const errText = String(localErr?.message || localErr?.name || '');
        if (/QuotaExceeded|storage.*(full|\u4e0d\u8db3)|[\u672c\u673a\u5b58\u50a8\u7a7a\u95f4]/i.test(errText)) {
          storageTight = true;
          localUser = {
            id: 1,
            phone: session.phone || cloud.normalizePhone(account),
            nickname: '\u8001\u5e08' + account.slice(-4),
            avatar: '', school: '', subject: '', title: '',
            bindings: { phone: true, wechat: false, qq: false, workbuddy: false },
            settings: {},
          };
        } else throw localErr;
      }
      try { window.dispatchEvent(new Event('wb:auth-changed')); } catch { }
      await done(localUser, isReg);
      if (storageTight) toast('\u6d4f\u89c8\u5668\u672c\u5730\u5b58\u50a8\u5df2\u63a5\u8fd1\u4e0a\u9650\uff0c\u5df2\u4e3a\u60a8\u4e34\u65f6\u767b\u5f55\u3002\u8bf7\u5c3d\u5feb\u5230\u201c\u6211\u7684 \u2192 \u6570\u636e\u5bfc\u51fa\u4e0e\u5907\u4efd\u201d\u5bfc\u51fa\u5907\u4efd\u5e76\u6e05\u7406\u7a7a\u95f4\u3002', 'warn', 8000);
    } catch (e) {
      if (!cloudAuthed) {
        try { const cloud = await import('./cloud.js'); await cloud.logout(); } catch { }
        setActiveAccount('');
      }
      btn.disabled = false; btn.textContent = isReg ? '注册并登录' : '登录';
      let message = e.message || (isReg ? '注册失败，请稍后重试。' : '登录失败，请稍后重试。');
      if (isReg) {
        console.warn('[auth] 账号注册失败', e);
        try {
          const cloud = await import('./cloud.js');
          message = cloud.registrationError(e);
        } catch {
          message = '注册未能完成，请检查网络和 Supabase 配置后重试。';
        }
      }
      say(message);
      toast(message, 'err');
    }
  };

  /* 登录/注册成功后的共同收尾：写 state、跳页面、给提示 */
  async function done(user, isReg) {
    state.user = user;
    try { await loadMe(); } catch { }
    const back = takeQrReturn();
    location.hash = back ? `#/qr?id=${back}` : '#/home';
    render();
    toast(isReg ? '账号已创建，开始使用吧' : '欢迎回来', 'ok');
  }

  document.getElementById('do-login').onclick = submit;
  /* 回车直接提交，不用去点按钮 */
  body.querySelectorAll('input').forEach((el) => {
    el.onkeydown = (ev) => { if (ev.key === 'Enter') submit(); };
  });
  document.getElementById('acct').focus();
}

/* ================= 扫一扫（移动端入口 + 摄像头解码） =================

   【为什么需要这个】
   上一个版本「扫码登录」只在电脑上成立：电脑出码，手机用系统相机或微信扫。
   可用户的原话是「移动端要有扫一扫入口」——因为手机上装个扫一扫，
   恰恰是大家对二维码最习惯的用法，而系统相机/微信扫码之后会跳浏览器，
   多一层、还容易跳出登录态。应用自己带一个扫一扫，路径最短。

   【能力分两层，别混】
     1) 摄像头扫码 —— 需要 getUserMedia + 解码器。
        · 解码优先用原生 BarcodeDetector（Chrome/Android 上有，快且准）；
        · 没有就退到 jsQR —— 但项目是零依赖，所以这里**不打包 jsQR**，
          而是先看有没有 BarcodeDetector，没有就如实告诉用户「这个浏览器不支持」，
          并给一条一定能用的替代路径（相册选图 / 直接输码）。
        · 摄像头还要求 HTTPS 或 localhost，线上是 HTTPS，满足。
     2) 手动输入 / 相册选图 —— 永远可用，不依赖任何 API。

   【为什么不干脆引入 jsQR】
   零依赖是这套部署的前提（拷过去就能跑，不需要 npm install 也能起来）。
   为了一个「扫一扫」往 bundle 里塞 30KB 的第三方解码器，代价和收益不成比例。
   原生 API 覆盖不到的浏览器，用「相册选图」兜住即可——那条路本质上也要一个解码器，
   所以只有原生解码可用时才显示入口，不做假按钮。 */

/* 判断当前环境能不能用摄像头扫码。
   解码有两条路，任一可用即可：
     · 原生 BarcodeDetector（Chrome 品牌版、部分 Android、Safari 16+）
     · 自制解码器 qrdecode.js（无依赖，任何现代浏览器都能跑）
   实测 Chromium 全平台都没有 BarcodeDetector —— 所以自制解码器不是备选，是主力。 */
export function scanSupport() {
  const hasNative = typeof window !== 'undefined' && 'BarcodeDetector' in window;
  const hasCamera = !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
  let secure = true;
  try {
    secure = window.isSecureContext || ['localhost', '127.0.0.1'].includes(location.hostname);
  } catch { secure = false; }
  return { hasNative, hasDecoder: true, hasCamera, secure, camera: hasCamera && secure };
}

/* 把扫到的内容归一化成票据 id。
   别处的扫码工具可能扫到完整链接、也可能只扫到 id，两种都得认；
   认不出来就返回空串，交给调用方提示「这不是本站的码」。 */
export function parseQrTicket(text) {
  const s = String(text || '').trim();
  if (/^[0-9a-f]{32}$/i.test(s)) return s;
  const m = s.match(/[#?&/]qr(?:\?|&)?.*?id=([0-9a-f]{32})/i) || s.match(/[?&]id=([0-9a-f]{32})/i);
  return m ? m[1] : '';
}

/* 用一张图片/视频帧去解码。
   先走原生（快、准），原生不存在就退回自制解码器。
   自制解码器是同步的，包成 Promise 让两条路接口一致。 */
async function decodeFromSource(src) {
  if (typeof window !== 'undefined' && 'BarcodeDetector' in window) {
    try {
      const det = new window.BarcodeDetector({ formats: ['qr_code'] });
      const codes = await det.detect(src);
      if (codes && codes.length && codes[0].rawValue) return codes[0].rawValue;
    } catch {
      /* 原生这条挂了（比如格式不支持）就往下走自制解码器，不直接失败 */
    }
  }
  try {
    const { decodeQR } = await import('./qrdecode.js');
    return decodeQR(src) || '';
  } catch {
    return '';
  }
}

/* 扫一扫面板：全屏、摄像头预览 + 四角取景框。
   扫到之后不直接登录——只是把 id 交给调用方，让用户看到「这是哪一次的请求」。 */
export function openScanner({ onResult, title = '扫一扫', hint = '对准电脑上的二维码' } = {}) {
  const sup = scanSupport();
  /* 用一个全屏 div 而不是 <dialog>：后面要高 z-index 盖住底部导航，
     dialog 的 top-layer 在部分安卓浏览器里和 fixed 定位配合有问题。 */
  const box = el(`<div class="scan-full" id="scan-full">
    <div class="scan-bar">
      <button class="scan-x" id="scan-x" aria-label="关闭">${icon('close', 22)}</button>
      <div class="scan-title">${esc(title)}</div>
      <div style="width:40px"></div>
    </div>
    <div class="scan-stage">
      <video id="scan-video" playsinline muted autoplay></video>
      <div class="scan-mask">
        <div class="scan-frame"><span></span><span></span><span></span><span></span><i class="scan-line"></i></div>
      </div>
      <div class="scan-msg" id="scan-msg">${esc(hint)}</div>
    </div>
    <div class="scan-foot">
      <label class="scan-alt">
        ${icon('camera', 18)}<span>从相册选图</span>
        <input type="file" accept="image/*" id="scan-file" hidden>
      </label>
      <button class="scan-alt" id="scan-manual">${icon('edit', 18)}<span>手动输入</span></button>
    </div>
  </div>`);
  document.body.appendChild(box);

  let stream = null;
  let raf = null;
  let closed = false;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (raf) { cancelAnimationFrame(raf); raf = null; }
    if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
    try { box.remove(); } catch {}
  };
  box.querySelector('#scan-x').onclick = () => { cleanup(); };

  const msg = (t, cls = '') => {
    const m = box.querySelector('#scan-msg');
    if (!m) return;
    m.textContent = t;
    m.className = 'scan-msg ' + cls;
  };

  const finish = (text) => {
    const id = parseQrTicket(text);
    if (!id) { msg('这不是本站的登录二维码，换个码试试', 'warn'); return; }
    cleanup();
    onResult && onResult(id);
  };

  /* 相册选图：不依赖摄像头，任何现代浏览器都能走（自制解码器兜底）。
     它的价值在于「摄像头打不开 / 权限被拒 / 摄像头拍不清屏幕」时还有一条路，
     而这几种情况在真实使用里一点都不罕见。 */
  const fileInput = box.querySelector('#scan-file');
  const fileLabel = box.querySelector('.scan-alt');
  if (!fileLabel) {
    /* 结构不对就直接跳过，不让一个可选的入口把整个扫一扫搞崩 */
  } else {
    fileInput.onchange = async () => {
      const f = fileInput.files && fileInput.files[0];
      if (!f) return;
      msg('正在识别…');
      try {
        const bmp = await createImageBitmap(f);
        const text = await decodeFromSource(bmp);
        if (bmp.close) bmp.close();
        if (!text) { msg('这张图里没找到二维码，换一张或裁掉多余部分', 'warn'); return; }
        finish(text);
      } catch (e) {
        msg(e.message || '识别失败', 'warn');
      }
    };
  }

  box.querySelector('#scan-manual').onclick = () => {
    cleanup();
    manualTicketEntry({ onResult });
  };

  /* 起摄像头。权限被拒、设备没有、非 HTTPS —— 三种情况话术不同，
     不能统一说「摄像头不可用」，那等于让用户自己猜。
     注意末尾都指向「相册选图」而不是「手动输入」：前者更接近用户的直觉。 */
  (async () => {
    if (!sup.hasCamera) {
      msg('这台设备没有可用的摄像头，可以用「从相册选图」', 'warn');
      return;
    }
    if (!sup.secure) {
      msg('摄像头只在 HTTPS 下可用，可以用「从相册选图」', 'warn');
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (e) {
      const n = e && e.name;
      msg(n === 'NotAllowedError'
        ? '你拒绝了摄像头权限，可以在浏览器设置里重新允许，或用「从相册选图」'
        : n === 'NotFoundError'
          ? '没找到可用的摄像头，可以用「从相册选图」'
          : '摄像头打不开，可以用「从相册选图」', 'warn');
      return;
    }
    if (closed) { stream.getTracks().forEach((t) => t.stop()); return; }
    const video = box.querySelector('#scan-video');
    video.srcObject = stream;
    try { await video.play(); } catch {}

    /* 逐帧解码。用 requestAnimationFrame 而不是 setInterval：
       页面切到后台时 rAF 自动停，不会在后台一直跑着烧电。 */
    let busy = false;
    const tick = async () => {
      if (closed) return;
      if (!busy && video.readyState >= 2) {
        busy = true;
        try {
          const text = await decodeFromSource(video);
          if (text) { finish(text); return; }
        } catch {
          /* 单帧识别失败很正常（糊了、角度不对），不打扰用户，下一帧继续 */
        } finally { busy = false; }
      }
      raf = requestAnimationFrame(tick);
    };
    tick();
  })();

  /* 页面切走（换 hash / 路由重渲染）时也要关摄像头，否则指示灯常亮。
     这里监听 hashchange 而不是复用 onViewLeave：扫一扫是浮层，不属于某个视图。 */
  const onHash = () => cleanup();
  window.addEventListener('hashchange', onHash, { once: true });
  box.addEventListener('click', (e) => { if (e.target === box) cleanup(); });

  return { close: cleanup };
}

/* 手动输入票据：扫不到时唯一的兜底，也方便在电脑上测试。
   让用户直接输 32 位十六进制不现实，所以同时支持粘贴整条链接。 */
export function manualTicketEntry({ onResult } = {}) {
  const box = el(`<div class="scan-full manual-full">
    <div class="scan-bar">
      <button class="scan-x" id="m-x" aria-label="关闭">${icon('close', 22)}</button>
      <div class="scan-title">手动输入</div>
      <div style="width:40px"></div>
    </div>
    <div class="manual-body">
      <p class="manual-p">把扫码后打开的那条链接整段粘贴进来，或者直接填 32 位的票据编号。</p>
      <textarea id="m-input" class="manual-input" rows="3" placeholder="https://…/#/qr?id=xxxxxxxx…"></textarea>
      <div class="manual-err" id="m-err"></div>
      <button class="btn primary" id="m-ok" style="width:100%;height:46px;border-radius:13px">确定</button>
    </div>
  </div>`);
  document.body.appendChild(box);
  const close = () => { try { box.remove(); } catch {} };
  box.querySelector('#m-x').onclick = close;

  const ok = () => {
    const v = box.querySelector('#m-input').value;
    const id = parseQrTicket(v);
    const err = box.querySelector('#m-err');
    if (!id) { err.textContent = '没认出票据编号。请粘贴完整链接，或 32 位编号。'; return; }
    close();
    onResult && onResult(id);
  };
  box.querySelector('#m-ok').onclick = ok;
  box.querySelector('#m-input').oninput = () => { box.querySelector('#m-err').textContent = ''; };
  setTimeout(() => box.querySelector('#m-input')?.focus(), 60);
  return { close };
}

/* 登录页二维码下方那块位置：手机端放「扫一扫」，电脑端放一行提示。
   为什么按设备分：手机上看不到自己的屏幕，出码给自己扫没有意义；
   反过来电脑上有摄像头，但实用场景是「手机已经登录，用手机扫电脑」，不是电脑扫手机。 */
function fillScanSlot() {
  const slot = document.getElementById('qr-scan-slot');
  if (!slot) return;
  const isPhone = isMobileUA();
  if (!isPhone) {
    slot.innerHTML = `<div class="small muted" style="margin-top:2px">
      也可以在手机上打开本站 → 登录页 → 点「扫一扫」来扫这张码</div>`;
    return;
  }
  const sup = scanSupport();
  slot.innerHTML = `<button class="btn primary scan-entry" id="qr-scan-open">
      ${icon('scan', 18)}<span>扫一扫</span>
    </button>
    <div class="small muted" style="margin-top:8px;line-height:1.6">
      ${sup.hasCamera && sup.secure
        ? '扫一下另一台设备上的二维码，就能登录这台手机'
        : '这台设备打不开摄像头，可以用「从相册选图」或「手动输入」'}</div>`;
  const btn = document.getElementById('qr-scan-open');
  if (btn) {
    btn.onclick = () => {
      /* 保持当前网址的 hash 不变地把 id 填进去：
         扫到的是「另一台设备」的票据，所以不能拿本页那张。
         扫到后直接跳到确认页，由用户本人决定确认还是拒绝。 */
      openScanner({
        title: '扫一扫登录',
        hint: '对准另一台设备上的二维码',
        onResult: (id) => { location.hash = `#/qr?id=${id}`; render(); },
      });
    };
  }
}

/* UA 判断只用来决定「显示哪个入口」，不承担任何安全职责。
   真正的权限判断在服务端，前端猜错了最多是少显示一个按钮。 */
function isMobileUA() {
  try {
    const ua = navigator.userAgent || '';
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    /* iPadOS 13+ 默认伪装成 macOS 的 UA，靠触摸点数区分 */
    if (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) return true;
    return /Android|Mobile|HarmonyOS/i.test(ua) && !/Windows NT/i.test(ua);
  } catch { return false; }
}

/* WorkBuddy 统一登录：整页跳转到 workbuddy.cn 授权，回来由服务端种 Cookie。
   失败时不再悄悄弹出假二维码，而是把原因说清楚——用户需要知道是「没配置」还是「配错了」。 */
export async function startWorkBuddyLogin(purpose = 'login') {
  try {
    const d = await api.get(`/auth/workbuddy/start${purpose !== 'login' ? '?purpose=' + encodeURIComponent(purpose) : ''}`);
    location.href = d.url;
  } catch (e) {
    if (e.extra?.notConfigured) {
      toast('WorkBuddy 登录未开通：需要先在开放平台注册应用并填写客户端凭证', 'warn');
    } else {
      toast(e.message || 'WorkBuddy 登录暂时不可用', 'err');
    }
  }
}

/* ---------------- 扫码确认页（#/qr?id=xxx） ----------------
   手机扫到二维码后打开的就是这一页。它是整条扫码登录里唯一由「人」做决定的地方：
   屏幕上必须让用户看清「哪台设备、什么时候、从哪儿」在请求登录，
   然后由他点确认或拒绝。没有这一步，拿着一张被转发的二维码就能登进来。 */
function renderQrConfirm(id) {
  const app = document.getElementById('app');
  const head = `<div class="qrc-head">
      <div class="brand-logo" style="background:var(--primary)">台</div>
      <div class="qrc-title">扫码登录</div>
    </div>`;

  if (!id) {
    app.innerHTML = `<div class="qrc-page">${head}
      <div class="qrc-card"><div class="qrc-empty">${icon('alert', 30)}<p>链接里没有票据编号，无法确认。</p>
      <button class="btn primary" id="qrc-go">去工作台</button></div></div></div>`;
    document.getElementById('qrc-go').onclick = () => { location.hash = '#/home'; };
    return;
  }

  /* 未登录：先把来龙去脉说清楚，登录完再回到这一页。
     注意要把 id 记住（sessionStorage），登录成功后自动跳回来，
     否则用户登录完落到首页，还得重新扫一次码。 */
  if (!state.user) {
    app.innerHTML = `<div class="qrc-page">${head}
      <div class="qrc-card">
        <div class="qrc-ico">${icon('bell', 30)}</div>
        <div class="qrc-h">需要先登录这台手机</div>
        <p class="qrc-p">扫码登录是「用一台已登录的设备，授权另一台设备登录」。
          你现在这台手机还没登录，所以先登录一下自己，然后再回来确认这次请求。</p>
        <button class="btn primary" id="qrc-login">去登录</button>
      </div></div>`;
    document.getElementById('qrc-login').onclick = () => {
      try { sessionStorage.setItem('wb_qr_return', id); } catch {}
      location.hash = '#/home';
    };
    return;
  }

  app.innerHTML = `<div class="qrc-page">${head}
    <div class="qrc-card" id="qrc-card">
      <div class="qrc-loading">正在获取这次登录请求…</div>
    </div></div>`;
  const card = document.getElementById('qrc-card');

  const fail = (msg, showRetry = false) => {
    card.innerHTML = `<div class="qrc-ico warn">${icon('alert', 28)}</div>
      <div class="qrc-h">${esc(msg)}</div>
      <p class="qrc-p">为安全起见，二维码 3 分钟内有效、且只能用一次。请回到要登录的设备上刷新后重新扫码。</p>
      <button class="btn primary" id="qrc-home">回到工作台</button>`;
    document.getElementById('qrc-home').onclick = () => { location.hash = '#/home'; };
  };

  (async () => {
    let info;
    try {
      info = await api.get(`/auth/qr/${encodeURIComponent(id)}/peek`, null, { silent: true });
    } catch (e) {
      fail(e.message || '这次登录请求已失效');
      return;
    }
    /* peek 是一个网络往返。回来的时候，用户可能已经点了「回到工作台」、
       或者被别的地方的 render() 换掉了整个 #app —— 这时 card 已经不是文档里的节点了。
       继续往下写，轻则把内容写进一段没人看的空壳，重则 getElementById 拿到 null 报错。
       所以每次 await 回来都重新确认一次「锚点还在页面上」。 */
    if (!card.isConnected) return;
    if (info.status === 'expired') return fail('二维码已过期');
    if (info.status === 'confirmed') return fail('这次登录已经被确认过了');
    if (info.status === 'rejected') return fail('这次登录已被拒绝');

    const when = info.created_at ? new Date(Number(info.created_at)) : null;
    const hhmm = when ? `${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}` : '';
    card.innerHTML = `
      <div class="qrc-ico">${icon('zap', 30)}</div>
      <div class="qrc-h">有设备请求登录</div>
      <div class="qrc-info">
        <div class="qrc-row"><span>设备</span><b>${esc(info.device || '未知设备')}</b></div>
        <div class="qrc-row"><span>时间</span><b>${esc(hhmm || '刚刚')}</b></div>
        <div class="qrc-row"><span>账号</span><b>${esc(state.user.nickname || state.user.phone || '我')}</b></div>
      </div>
      <p class="qrc-p">如果不是你在操作，请点「不是我」——这台设备不会登进来。</p>
      <div class="qrc-acts">
        <button class="btn" id="qrc-reject">不是我</button>
        <button class="btn primary" id="qrc-accept">确认登录</button>
      </div>`;

    const act = async (action) => {
      card.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      try {
        await api.post(`/auth/qr/${encodeURIComponent(id)}/confirm`, { action });
      } catch (e) {
        if (card.isConnected) fail(e.message || '操作失败');
        return;
      }
      /* 同样要再确认一次：confirm 也是一个往返，回来时页面可能已经被换掉了。
         原来这里直接 getElementById('qrc-home2').onclick = ...，
         一旦节点不在就抛 TypeError，用户那边表现为「点了没反应、控制台报红」。 */
      if (!card.isConnected) return;
      if (action === 'reject') {
        card.innerHTML = `<div class="qrc-ico ok">${icon('check', 30)}</div>
          <div class="qrc-h">已拒绝</div>
          <p class="qrc-p">那台设备不会登录进来。如果是你自己在换设备，回去重新扫一次码即可。</p>
          <button class="btn primary" id="qrc-home2">回到工作台</button>`;
      } else {
        card.innerHTML = `<div class="qrc-ico ok">${icon('check', 30)}</div>
          <div class="qrc-h">已确认，那台设备正在登录</div>
          <p class="qrc-p">可以关掉这一页了。你随时能在「我的 → 登录设备」里把不认识的设备踢出去。</p>
          <button class="btn primary" id="qrc-home2">回到工作台</button>`;
      }
      const home2 = document.getElementById('qrc-home2');
      if (home2) home2.onclick = () => { location.hash = '#/home'; };
    };
    document.getElementById('qrc-accept').onclick = () => act('accept');
    document.getElementById('qrc-reject').onclick = () => act('reject');
  })();
}

/* ---------------- 用户态 ---------------- */
export async function loadMe() {
  try {
    const r = await api.get('/auth/me', null);
    state.user = r.user;
    if (state.user?.settings?.theme) { /* 账号主题优先 */ }
    refreshUnread();
  } catch { state.user = null; }
  return state.user;
}
export async function refreshUnread() {
  if (!state.user) return; // 未登录不发请求，避免登录页出现 401
  try {
    const m = await api.get('/messages', null, { silent: true });
    state.unread = m.unread;
    paintUnread();
  } catch {}
}

/* 把未读数刷到导航上。
   这里有个必须说清楚的坑：navHTML 渲染时是 `state.unread ? '<span class=badge-dot>' : ''`，
   也就是说未读数从 0 变成有新消息时，**页面上根本没有这个节点**，只改 textContent 是改空气。
   之前只处理了「有→无」（隐藏）这一半，所以「点全部已读角标不消失」和
   「来了新消息角标不出现」是两个方向同一个 bug。
   现在两种方向都兜住：没有节点就建一个，有了就改文字，归零就隐藏。 */
/* 未读红点。
   【第 1 条：点「全部已读」后左侧导航红点不消失】
   真因是侧栏底部的用户按钮（#side-user）早先没有 data-nav="me"，
   而这里只认 [data-nav=me] —— 于是「我的」那一项的红点永远刷不到，
   点完已读它还挂在那儿。现在补上属性，同时把「只创建不更新」的写法改掉：
   数字变了要跟着变，不然从 3 变成 1 还显示 3。 */
export function paintUnread() {
  const n = Number(state.unread) || 0;
  const messageStatus = document.getElementById('me-message-status');
  if (messageStatus) messageStatus.textContent = n ? n + ' 条未读' : '无未读';
  document.querySelectorAll('.msg-bell').forEach(bell => {
    let dot = bell.querySelector('.msg-bell-dot');
    if (n <= 0) { dot?.remove(); return; }
    if (!dot) { dot = document.createElement('span'); dot.className = 'badge-dot msg-bell-dot'; bell.appendChild(dot); }
    dot.textContent = n > 99 ? '99+' : String(n);
  });
  document.querySelectorAll('[data-me-accordion="messages"] > summary').forEach(summary => {
    const subtitle = summary.querySelector('small');
    if (subtitle) subtitle.textContent = n ? n + ' 条未读消息' : '暂无未读消息';
    let badge = summary.querySelector('.me-accordion-badge');
    if (!n) { badge?.remove(); return; }
    if (!badge) { badge = document.createElement('span'); badge.className = 'me-accordion-badge'; summary.insertBefore(badge, summary.querySelector('.me-accordion-chevron')); }
    badge.textContent = n > 99 ? '99+' : String(n);
  });
  document.querySelectorAll('[data-nav=me]').forEach((nav) => {
    let dot = nav.querySelector('.badge-dot');
    if (n <= 0) { if (dot) dot.hidden = true; return; }
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'badge-dot';
      nav.appendChild(dot);
    }
    dot.textContent = n > 99 ? '99+' : String(n);
    dot.hidden = false;
  });
  /* 底部导航的手机端也要同步：手机上根本没有侧栏 */
  document.querySelectorAll('.bn-item[data-nav=me]').forEach((nav) => {
    let dot = nav.querySelector('.badge-dot');
    if (n <= 0) { if (dot) dot.hidden = true; return; }
    if (!dot) {
      dot = document.createElement('span');
      dot.className = 'badge-dot';
      nav.appendChild(dot);
    }
    dot.textContent = n > 99 ? '99+' : String(n);
    dot.hidden = false;
  });
}

export function setUser(u) { state.user = u; }
export { authLogin };

window.addEventListener('wb:unauth', () => { if (state.user) { state.user = null; renderAuth(); } });

