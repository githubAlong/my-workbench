import { isPrepType } from './prep-domain.mjs';
import { normGrade, inferGrade, normClass, gradeRank } from './grade-class.mjs';
import { prepareStudyImport, studyPayload, studyView } from './study-records-domain.mjs';
/* ============================================================================
   localapi.js —— 把服务端 126 个 /api/* 接口，在浏览器里逐个实现一遍。

   与 localdb.js 的分工：
     localdb.js  —— 存储 + 通用 CRUD（表结构、排序、软删除、seq）
     localapi.js —— 业务计算（课时汇总、监考结算、出差报销、考勤统计、点名…）

   为什么逐个对着 server/index.mjs 抄：
   这些计算是对账用的，金额算错一位、排序差一条，用户当场就会发现。
   「照着原逻辑重写」比「自己设计一套更优雅的」安全得多。
   凡是原代码里有注释解释过原因的坑（比如课时只归一个人、补贴填了就用手填的），
   这里都原样保留了同样的判断顺序。

   存储限制：浏览器 localStorage 通常只有 5MB 左右，所以附件只存元数据，
   文件内容按需读取，不整坨塞进 localStorage。
   ========================================================================== */

import {
  TABLES, load, save, blank, replaceAll, exportJSON,
  listTable, createRow, updateRow, deleteRow,
  randomCode, nowISO, pad2, ymd, hydrate,
} from './localdb.js';
import { accountIdentifierFromPhone } from './auth-identifier.mjs';
import { resolveEnvironmentProfile } from './environment-config.mjs';
import { reconcileTaskLinks } from './todo-item-sync.mjs';
import { reconcileTaskMessages } from './task-messages.mjs';
import { attRowState } from './att-parse.js';
import { buildInvigSummary as buildInvigSummaryV2 } from './invigilation-domain.mjs';
import {
  dedupeAttendanceRows,
  dayKeyOf as attendanceDayKey,
  normalizeAttendanceType,
  prepareRosterEntries,
  tableTypeOf,
} from './attendance-domain.mjs';
import { cleanPeriodTime, normalizeTimetablePeriods, completeTimetablePeriods } from './timetable-periods.mjs';
import { AUTUMN_2026_SCHEDULE, resolveDefinitions } from './timetable-schedule.mjs';

/* ============================ 基础工具 ============================ */

/* 服务端抛错是 { code, message }，前端 api.req 会读 data.error。
   这里用同样的形状，页面代码不用改。 */
class ApiError extends Error {
  constructor(code, message, extra) {
    super(message);
    this.code = code;
    this.extra = extra;
  }
}
const fail = (code, msg, extra) => { throw new ApiError(code, msg, extra); };

const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const pad2s = (n) => String(n).padStart(2, '0');
const attendanceType = (...values) => {
  for (const value of values) {
    const type = normalizeAttendanceType(value);
    if (type) return type;
  }
  return 'seat';
};
const todayStr = () => ymd(new Date());

/* 北京时区日期：与原服务端 cnDate() 口径一致。
   不能用 toISOString().slice(0,10)——那是 UTC，凌晨 0~8 点会差一天。 */
export function cnDate(d = new Date()) {
  const shifted = new Date(d.getTime() + 8 * 3600 * 1000);
  return `${shifted.getUTCFullYear()}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
}
function isoToCnDate(iso) {
  if (!iso) return '';
  const t = Date.parse(String(iso).length === 10 ? iso + 'T00:00:00Z' : iso);
  return Number.isNaN(t) ? String(iso).slice(0, 10) : cnDate(new Date(t));
}

/* 取当前用户名的所有行（已排除软删除） */
function rowsOf(t) {
  return (load()[t] || []).filter((r) => !r.deleted_at);
}
/* 取表：本地库是 JSON，老版本/手工改过的数据可能缺某张表。
   每次都写 (db.x || []) 太啰嗦，而且漏一处就炸「reading 'reduce' of undefined」，
   统一走这个函数，缺表当场补一个空数组。 */
function T(t) {
  const db = load();
  if (!Array.isArray(db[t])) db[t] = [];
  return db[t];
}
function byId(t, id) {
  return (load()[t] || []).find((r) => String(r.id) === String(id) && !r.deleted_at);
}

/* 序号：与服务端 seqs 表同语义，按 scope 递增 */
function nextSeq(scope) {
  const db = load();
  const cur = Number(db.seqs[scope] || 0) + 1;
  db.seqs[scope] = cur;
  return cur;
}
function bumpSeq(table) {
  const scope = { lessons: 'lesson', invigilations: 'invig', trips: 'trip', materials: 'material', notes: 'note', studies: 'study', preps: 'prep', selfstudy: 'selfstudy', repairs: 'repair' }[table];
  if (!scope) return nextSeq(table);
  return nextSeq(scope);
}

/* ============================ 用户 & 设置 ============================ */
const DEFAULT_USER = () => ({
  id: 1,
  account: '',
  /* 只是本地口令，不是真加密：静态版没有服务端，数据全在这台设备的 localStorage 里。
     真正要防的是「别人拿到你手机后随手打开」，这里存一个不可逆的摘要就够，
     而且 publicUser() 绝不下发这个字段。 */
  pwd: '',
  phone: '',
  nickname: '老师',
  avatar: '',
  gender: '',
  contact_phone: '',
  email: '',
  school: '',
  subject: '',
  title: '',
  grade_group: '',
  settings: {},
});

/* 口令摘要：加盐 SHA-256，避免明文躺在 localStorage 里被一眼看光。
   crypto.subtle 只在 https / localhost 可用，file:// 打开时降级成明文，
   否则本地双击打开 html 会直接抛错进不去。 */
const PWD_SALT = 'myworkbench:v1:';
async function hashPwd(pwd) {
  const s = PWD_SALT + String(pwd);
  if (globalThis.crypto?.subtle) {
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
      return 's:' + [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch { /* 非安全上下文，走降级 */ }
  }
  return 'p:' + s;
}

function currentUser() {
  const db = load();
  if (!db.meta.user) db.meta.user = DEFAULT_USER();
  return db.meta.user;
}
/* 【为什么不在这里检查 save() 的返回值】
   这个函数有十几处调用，其中好几处在 /auth/* 里。如果它写失败就抛错，
   「注册成功但没落盘」会被前端当成「注册失败」，用户被锁在门外 —— 比丢一条设置严重得多。
   所以这里维持「尽力写、不抛错」，需要严格语义的接口（PATCH /me、POST/DELETE /me/avatar）
   自己调 load()+save() 并检查返回值。 */
function saveUser(u) {
  const db = load();
  db.meta.user = u;
  save();
}
function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, account: u.account || '', phone: u.phone || '', nickname: u.nickname, avatar: u.avatar,
    school: u.school, subject: u.subject, title: u.title,
    gender: u.gender || '', contact_phone: u.contact_phone || '', email: u.email || '', grade_group: u.grade_group || '',
    bindings: { phone: false, wechat: false, qq: false, workbuddy: false },
    /* settings 必须带上：前端 state.user 来自 /auth/me 的返回值，
       这里不含 settings 的话，课时单价永远读回默认值 30 元。 */
    settings: u.settings || {},
  };
}

/* ============================ 课程实例 ============================ */
/* 与 helpers.mjs 的 courseInstancesForRange 完全一致：
   按周课表推算某段日期里每一天的每一节课，并处理停课/调课例外。 */
const WD = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function courseInstancesForRange(fromDate, toDate) {
  const courses = rowsOf('courses');
  const periods = listTable('periods');
  const pmap = new Map(periods.map((p) => [Number(p.period_no), p]));
  const exceptions = new Map();
  for (const r of rowsOf('exceptions')) {
    if (r.type === 'course') exceptions.set(`${r.date}#${r.ref_id}`, r);
  }
  const start = new Date(fromDate + 'T00:00:00');
  const end = new Date(toDate + 'T00:00:00');
  const out = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const iso = ymd(d);
    const wd = d.getDay();
    for (const c of courses) {
      if (Number(c.weekday) !== wd) continue;
      if (c.start_date && iso < c.start_date) continue;
      if (c.end_date && iso > c.end_date) continue;
      const ex = exceptions.get(`${iso}#${c.id}`);
      if (ex && ex.action === 'cancel') continue;
      const p = pmap.get(Number(c.period_no)) || {};
      out.push({
        id: `c${c.id}-${iso}`,
        course_id: c.id,
        date: iso,
        weekday: wd,
        weekday_label: WD[wd],
        period_no: c.period_no,
        period_name: p.name || '',
        start_time: (ex && ex.start_time) || c.start_time || p.start_time || '',
        end_time: (ex && ex.end_time) || c.end_time || p.end_time || '',
        subject: c.subject,
        grade: c.grade,
        class_name: ex && ex.class_name ? ex.class_name : c.class_name,
        room: c.room,
        color: c.color,
        remark: c.remark,
        rescheduled: !!(ex && ex.rescheduled),
      });
    }
  }
  out.sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time));
  return out;
}

/* 监考时间兜底：新记录写 start_time，老记录只有 start_at */
function fillInvigTime(r) {
  if (!r) return r;
  const d = String(r.date || '').slice(0, 10);
  const st = String(r.start_time || '').slice(0, 5);
  const et = String(r.end_time || '').slice(0, 5);
  if (!r.start_at && d && st) r.start_at = `${d}T${st}`;
  if (!r.end_at && d && et) r.end_at = `${d}T${et}`;
  if (!r.start_time && r.start_at) r.start_time = String(r.start_at).slice(11, 16);
  if (!r.end_time && r.end_at) r.end_time = String(r.end_at).slice(11, 16);
  return r;
}

/* ============================ 今日聚合 ============================ */
function todayDigest(dateISO) {
  const items = rowsOf('items')
    .filter((it) => (it.start_at ? String(it.start_at).slice(0, 10) : isoToCnDate(it.created_at)) === dateISO)
    .sort((a, b) => String(a.start_at || a.created_at || '').localeCompare(String(b.start_at || b.created_at || '')));
  const lessons = rowsOf('lessons').filter((r) => r.date === dateISO)
    .sort((a, b) => num(a.period_no) - num(b.period_no));
  const courses = courseInstancesForRange(dateISO, dateISO);
  const todos = rowsOf('todos')
    .sort((a, b) => (num(b.pin) - num(a.pin)) || (b.id - a.id)).slice(0, 60);
  const invig = rowsOf('invigilations').filter((r) => r.date === dateISO)
    .sort((a, b) => String(a.start_time || '').localeCompare(String(b.start_time || '')))
    .map(fillInvigTime);
  return { items, lessons, courses, todos, invigilations: invig };
}

/* ============================ 名言库 ============================ */
/* 与服务端 seed.mjs 同一份数据，抽签逻辑也一样：当天没抽过就随机抽一条不重复的 */
const QUOTES = [
  ['Education is not the filling of a pail, but the lighting of a fire.', '教育不是灌满一桶水，而是点燃一把火。', 'W. B. Yeats'],
  ['Tell me and I forget. Teach me and I remember. Involve me and I learn.', '告诉我，我会忘记；教我，我会记住；让我参与，我才能真正学会。', 'Benjamin Franklin'],
  ['The mediocre teacher tells. The good teacher explains. The superior teacher demonstrates. The great teacher inspires.', '平庸的老师讲述，好的老师解释，优秀的老师示范，伟大的老师启发。', 'William Arthur Ward'],
  ['It is the supreme art of the teacher to awaken joy in creative expression and knowledge.', '教师的最高艺术，是唤起学生在创造与知识中的喜悦。', 'Albert Einstein'],
  ['The beautiful thing about learning is that no one can take it away from you.', '学习最美的地方在于，没有人能把它从你手中拿走。', 'B.B. King'],
  ['A teacher affects eternity; he can never tell where his influence stops.', '教师的影响是永恒的，他永远不知道自己的影响止于何处。', 'Henry Adams'],
  ['The roots of education are bitter, but the fruit is sweet.', '教育的根是苦的，但果实是甜的。', 'Aristotle'],
  ['Live as if you were to die tomorrow. Learn as if you were to live forever.', '像明天就要死去一样生活，像永远活着一样学习。', 'Mahatma Gandhi'],
  ['The mind is not a vessel to be filled, but a fire to be kindled.', '头脑不是需要填满的容器，而是需要点燃的火焰。', 'Plutarch'],
  ['Success is the sum of small efforts, repeated day in and day out.', '成功是日复一日微小努力的总和。', 'Robert Collier'],
  ['Knowing is not enough; we must apply. Willing is not enough; we must do.', '知道还不够，我们必须应用；愿意还不够，我们必须行动。', 'Johann Wolfgang von Goethe'],
  ['The best way to predict the future is to create it.', '预测未来最好的方式，就是去创造它。', 'Peter Drucker'],
  ['Education is the most powerful weapon which you can use to change the world.', '教育是你用来改变世界最强大的武器。', 'Nelson Mandela'],
  ['Discipline is the bridge between goals and accomplishment.', '自律是目标与成就之间的桥梁。', 'Jim Rohn'],
  ['What we learn with pleasure we never forget.', '带着愉悦学到的，我们永远不会忘记。', 'Alfred Mercier'],
  ['Genius is one percent inspiration and ninety-nine percent perspiration.', '天才是百分之一的灵感加百分之九十九的汗水。', 'Thomas Edison'],
  ['The only way to do great work is to love what you do.', '做出伟大工作的唯一方法，就是热爱你所做的事。', 'Steve Jobs'],
  ['Patience is bitter, but its fruit is sweet.', '忍耐是苦的，但它的果实是甜的。', 'Jean-Jacques Rousseau'],
  ['Teaching is the one profession that creates all other professions.', '教师是创造出所有其他职业的那一个职业。', 'Unknown'],
  ['Small steps every day, lead to big changes every year.', '每天一小步，一年一大步。', 'Unknown'],
  ['The journey of a thousand miles begins with a single step.', '千里之行，始于足下。', 'Lao Tzu'],
  ['Curiosity is the wick in the candle of learning.', '好奇心是学习之烛的灯芯。', 'William Arthur Ward'],
  ['To teach is to learn twice.', '教，就是学两遍。', 'Joseph Joubert'],
  ['Every child is a different kind of flower, and all together make this world a beautiful garden.', '每个孩子都是不同的花，他们一起成就了这世界美丽的花园。', 'Unknown'],
  ['Do not wait for the perfect moment; take the moment and make it perfect.', '不要等待完美的时刻，抓住此刻并让它变得完美。', 'Unknown'],
  ['Great things are done by a series of small things brought together.', '伟大的事，是由一连串小事汇聚而成的。', 'Vincent van Gogh'],
  ['Learning never exhausts the mind.', '学习永远不会令头脑疲惫。', 'Leonardo da Vinci'],
  ['Courage is not the absence of fear, but the triumph over it.', '勇气不是没有恐惧，而是战胜恐惧。', 'Nelson Mandela'],
  ['The future belongs to those who believe in the beauty of their dreams.', '未来属于那些相信梦想之美的人。', 'Eleanor Roosevelt'],
  ['A calm sea never made a skilled sailor.', '平静的海面练不出熟练的水手。', 'Unknown'],
  ['You are never too old to set another goal or to dream a new dream.', '设立新目标、拥有新梦想，永远不嫌晚。', 'C. S. Lewis'],
  ['Excellence is not an act, but a habit.', '卓越不是一种行为，而是一种习惯。', 'Aristotle'],
  ['The more that you read, the more things you will know.', '你读得越多，知道的就越多。', 'Dr. Seuss'],
  ['Energy and persistence conquer all things.', '精力与坚持能征服一切。', 'Benjamin Franklin'],
  ['Where there is a will, there is a way.', '有志者，事竟成。', 'Proverb'],
  ['Slow and steady wins the race.', '稳扎稳打，方能取胜。', 'Aesop'],
].map((q, i) => ({ id: i + 1, en: q[0], zh: q[1], author: q[2] }));

function pickQuote(dateISO) {
  const db = load();
  if (!db.meta.quoteUsed) db.meta.quoteUsed = {};
  const used = db.meta.quoteUsed;
  if (used[dateISO]) {
    const hit = QUOTES.find((q) => q.id === used[dateISO]);
    if (hit) return hit;
  }
  const unused = QUOTES.filter((q) => !Object.values(used).includes(q.id));
  const pool = unused.length ? unused : QUOTES;
  const q = pool[Math.floor(Math.random() * pool.length)];
  // 只留最近 60 天的记录，别无限膨胀
  const keys = Object.keys(used).sort();
  while (keys.length > 60) delete used[keys.shift()];
  used[dateISO] = q.id;
  save();
  return q;
}

/* ============================ 本机 PIN ============================
   静态版没有服务端，「重置登录密码」这件事本身不成立——没有密码可改。
   但用户真正想解决的是「别人拿到我手机/电脑，点开就能看到全部工作台数据」。
   所以这里做的是**本机 PIN 锁**：四到六位数字，不动数据、不联网，
   只在本机验证一次，决定要不要把界面显示出来。

   存的是哈希不是明文：localStorage 是明文的，直接存 '1234' 等于把密码写在便签上。
   用 SHA-256(pin + 每台设备独有的盐 + 账号 id)，只在本地算。

   说清楚它挡不住什么，比吹它能挡什么重要：
   懂技术的人打开开发者工具就能读到同名 localStorage 里的整库数据。
   所以面板文案写的是「防止顺手翻看」，不是「加密」。 */
const PIN_KEY = 'pin';

function bytesToHex(buf) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function pinHash(pin, salt) {
  const data = new TextEncoder().encode(`wb-pin|${salt}|${pin}`);
  if (globalThis.crypto?.subtle) {
    const buf = await crypto.subtle.digest('SHA-256', data);
    return bytesToHex(buf);
  }
  /* 非安全上下文（http 访问局域网 IP）没有 crypto.subtle，退一个简单的混算。
     强度弱一些，但这种场景本来就是内网自用，够挡住顺手翻看。 */
  let h1 = 0x811c9dc5; let h2 = 5381;
  for (const b of data) { h1 = (h1 ^ b) * 16777619 >>> 0; h2 = ((h2 << 5) + h2 + b) >>> 0; }
  return (h1.toString(16) + h2.toString(16)).padStart(16, '0');
}

function pinInfo(u) {
  const p = u?.settings?.[PIN_KEY];
  return p && p.hash ? p : null;
}

/* 当前是否已经在本机解锁过。会话级（sessionStorage），关掉标签页就重新锁上。 */
const PIN_SESSION = 'wb_pin_ok';
function pinUnlocked() {
  try { return sessionStorage.getItem(PIN_SESSION) === '1'; } catch { return true; }
}
function setPinUnlocked(v) {
  try { v ? sessionStorage.setItem(PIN_SESSION, '1') : sessionStorage.removeItem(PIN_SESSION); } catch { }
}

/* ============================ 消息 ============================ */
function pushMessage({ type = 'system', title, body = '', link = '', refType = null, refId = null, dedupe = '', skipIfSameTitleToday = false }) {
  const db = load();
  db.messages = db.messages || [];
  if (dedupe && T('messages').some((m) => m.dedupe_key === dedupe)) return null;
  if (skipIfSameTitleToday) {
    const day = new Date().toISOString().slice(0, 10);
    if (T('messages').some((m) => m.title === String(title || '') && String(m.created_at || '').slice(0, 10) === day)) return null;
  }
  const id = T('messages').reduce((mx, m) => Math.max(mx, num(m.id)), 0) + 1;
  T('messages').push({
    id, type, title: String(title || ''), body: String(body || ''),
    ref_type: refType, ref_id: refId, read: 0, link: String(link || ''),
    dedupe_key: String(dedupe || ''), created_at: nowISO(),
  });
  save();
  return id;
}

/* 把「今天到期的事项 / 待办」变成任务提醒消息。
   打开消息中心时触发，够用且不用起定时器。 */
function syncTaskMessages() {
  const db = load();
  const linked = reconcileTaskLinks(db);
  const messages = reconcileTaskMessages(db, { today: cnDate() });
  if (linked || messages) save();
}

/* 到点提醒：替代服务端的 setInterval(tick)。
   每次打开页面 / 拉消息时跑一遍，把已经到点的 scheduled 转成消息。 */
function tickReminders() {
  const db = load();
  const now = Date.now();
  let changed = false;
  for (const r of T('reminders') || []) {
    if (r.status !== 'scheduled' || !r.fire_at) continue;
    if (Number(r.fire_at) > now + 1000) continue;
    /* 【不能再把 status 改成 'fired'】
       早先这里直接置 fired，而 GET /reminders 会先调 tickReminders 再返回列表，
       于是前端 alarm.js 拿到的已经是 'fired'，它的 `status === 'scheduled'`
       永远不成立 —— 弹层永远不出现。用户的体验就是「设了提醒，到点不提醒」。

       现在改成：到点只推一条站内消息（消息中心能看到），
       status 保持 scheduled，由前端弹层在用户点「知道了」时再 ack。
       这样关掉页面再回来，没确认的提醒还会补弹一次，不会悄悄消失。 */
    if (r.notified_at) continue;   // 同一条只推一次消息，避免每次 GET 都堆一条
    r.notified_at = now;
    changed = true;
    pushMessage({
      type: 'remind', title: r.title,
      body: r.body || ('提醒时间：' + String(r.due_at || '').replace('T', ' ')),
      refType: 'reminder', refId: r.id,
    });
  }
  if (changed) save();
}

function addReminder({ title, body = '', due_at, advance_min = 0, repeat = 'none', ring = 'chime', kind = 'item', item_id = null }) {
  const db = load();
  const fire = new Date(due_at).getTime() - (num(advance_min) || 0) * 60000;
  const id = (T('reminders') || []).reduce((mx, r) => Math.max(mx, num(r.id)), 0) + 1;
  T('reminders').push({
    id, item_id, kind, title, body, due_at, fire_at: fire, repeat,
    advance_min: num(advance_min) || 0, ring, status: 'scheduled', created_at: nowISO(),
  });
  save();
  return id;
}

/* ============================ 便签 ↔ 事项 同源 ============================ */
function syncItemToTodo(itemId, changed) {
  reconcileTaskLinks(load(), { sourceTable: 'items', sourceId: itemId, fields: Object.keys(changed || {}) });
  save();
}

/* ============================ 回收站 ============================ */
const RECYCLE_KEEP_DAYS = 30;
const RECYCLE_TITLE = {
  items: (r) => r.title, todos: (r) => r.title,
  class_records: (r) => `${r.class_time || ''} ${r.subject || ''} ${r.class_name || ''}`.trim(),
  lessons: (r) => `${r.date} ${r.class_name || ''} ${r.content || ''}`.trim(),
  invigilations: (r) => `${r.date} ${r.subject || ''} 监考`,
  trips: (r) => `${r.to_place || ''} 出差`,
  materials: (r) => r.title, notes: (r) => r.title, homework: (r) => r.title,
  studies: (r) => r.title, selfstudy_tasks: (r) => r.title,
  preps: (r) => `${r.date || ''} ${r.class_name || ''} ${r.topic || ''}`.trim(),
  courses: (r) => `周${r.weekday} 第${r.period_no}节 ${r.class_name || ''}`,
  categories: (r) => r.name, students: (r) => r.name,
  attendance_tables: (r) => r.name, attendance_rows: (r) => r.teacher,
  punishments: (r) => r.text, exceptions: (r) => `${r.date} 课表调整`,
  reminders: (r) => r.title,
  teachers: (r) => `${r.name || ''}${r.subject ? '（' + r.subject + '）' : ''}`,
  periods: (r) => `第${r.period_no}节${r.start_time ? ' ' + r.start_time + '-' + (r.end_time || '') : ''}`,
  trip_items: (r) => `${r.kind || '明细'} ${r.amount ? '¥' + r.amount : ''} ${r.note || ''}`.trim(),
  attachments: (r) => r.name,
  rosters: (r) => r.class_name || r.grade,
  students_att: (r) => r.name,
  punish_records: (r) => r.text,
  misconduct_records: (r) => r.content,
  bulletin_records: (r) => r.content,
};
const RECYCLE_GROUP = {
  items: { group: 'task', at: '首页 → 今日事项' },
  todos: { group: 'task', at: '日常 → 便签' },
  studies: { group: 'study', at: '学习 → 记录' },
  notes: { group: 'study', at: '学习 / 工作 → 笔记' },
  class_records: { group: 'work', at: '工作 → 上课' },
  courses: { group: 'work', at: '工作 → 课表' },
  periods: { group: 'work', at: '工作 → 课表 → 节次' },
  invigilations: { group: 'work', at: '工作 → 监考' },
  trips: { group: 'work', at: '工作 → 出差' },
  trip_items: { group: 'work', at: '工作 → 出差 → 明细发票' },
  materials: { group: 'work', at: '工作 → 课件' },
  attachments: { group: 'work', at: '工作 → 附件 / 原件' },
  homework: { group: 'work', at: '日常 → 作业' },
  attendance_tables: { group: 'work', at: '工作 → 考勤表' },
  attendance_rows: { group: 'work', at: '工作 → 考勤表 → 人员' },
  teachers: { group: 'work', at: '工作 → 教师名册' },
  students: { group: 'other', at: '班级 → 学生名册' },
  categories: { group: 'other', at: '分类管理' },
  punishments: { group: 'other', at: '课堂 → 惩罚盲盒' },
  exceptions: { group: 'other', at: '课表调整' },
  reminders: { group: 'other', at: '提醒' },
  rosters: { group: 'other', at: '班级 → 点名名单' },
  punish_records: { group: 'other', at: '课堂 → 惩罚记录' },
  misconduct_records: { group: 'work', at: '小助手 → 违纪' },
  bulletin_records: { group: 'work', at: '小助手 → 留言板' },
};

function recyclePut(table, id, extraTitle = '') {
  const db = load();
  db.recycle = db.recycle || [];
  const row = (db[table] || []).find((r) => String(r.id) === String(id));
  if (!row) return null;
  const ts = nowISO();
  row.deleted_at = ts;
  const gen = RECYCLE_TITLE[table];
  const title = String((gen ? gen(row) : '') || row.title || row.name || '(无标题)').slice(0, 120);
  const rid = T('recycle').reduce((mx, r) => Math.max(mx, num(r.id)), 0) + 1;
  T('recycle').push({
    id: rid, entity: table, entity_id: Number(row.id),
    title: title + (extraTitle || ''), payload: JSON.stringify(row), deleted_at: ts,
  });
  // 主表删了，从表跟着进回收站（否则还原后表回来了、格子全空）
  if (table === 'attendance_tables') {
    for (const k of (T('attendance_rows') || []).filter((r) => String(r.table_id) === String(id) && !r.deleted_at)) {
      k.deleted_at = ts;
      const kid = T('recycle').reduce((mx, r) => Math.max(mx, num(r.id)), 0) + 1;
      T('recycle').push({
        id: kid, entity: 'attendance_rows', entity_id: Number(k.id),
        title: String(k.teacher || '(明细)').slice(0, 120), payload: JSON.stringify(k), deleted_at: ts,
      });
    }
  }
  save();
  return rid;
}

/* 首页事项和便签是同一件事的两份投影，删除必须成对。
   只删一边会出现「首页删了便签还在」「消息删了任务还在」的割裂状态。 */
function linkedTaskRow(table, row) {
  if (!row) return null;
  if (table === 'items') {
    return (T('todos') || []).find((note) => !note.deleted_at
      && (String(note.ref_item_id) === String(row.id)
        || (row.source === '便签' && String(row.ref_id) === String(note.id))));
  }
  if (table === 'todos') {
    return (T('items') || []).find((item) => !item.deleted_at
      && (String(item.ref_id) === String(row.id) || String(row.ref_item_id) === String(item.id)));
  }
  return null;
}

/* 把事项 / 便签成对放进回收站，两边都能单独还原 */
function recycleTaskPair(table, row) {
  if (!row || (table !== 'items' && table !== 'todos')) return;
  const other = linkedTaskRow(table, row);
  if (other) recyclePut(table === 'items' ? 'todos' : 'items', other.id);
  recyclePut(table, row.id);
}

function purgeExpiredRecycle() {
  const db = load();
  db.recycle = db.recycle || [];
  const cutoff = new Date(Date.now() - RECYCLE_KEEP_DAYS * 86400e3).toISOString();
  const dead = T('recycle').filter((r) => r.deleted_at < cutoff);
  for (const r of dead) {
    const arr = db[r.entity] || [];
    const i = arr.findIndex((x) => String(x.id) === String(r.entity_id));
    if (i >= 0) arr.splice(i, 1);
  }
  db.recycle = db.recycle.filter((r) => r.deleted_at >= cutoff);
  if (dead.length) save();
  return dead.length;
}

/* ============================ 课时汇总 ============================ */
/* 核心规则：课时只归一个人。
   normal     正常上课      hours 归我，计入课时
   替他人上   我代别人      hours 归我（额外），月底应收对方
   他人替我上 别人代我      hours = 0（归代课人），月底应付对方
   换课       互换          hours 归我（课时没变），不计账，只备查 */
function buildLessonSummary(rows, pricePerHour = 30) {
  const out = {
    total_hours: 0, lesson_count: 0, normal_count: 0,
    sub_out: { count: 0, hours: 0, amount: 0 },
    sub_in: { count: 0, hours: 0, amount: 0 },
    swap: { count: 0 },
    net: { hours: 0, amount: 0, direction: 'even' },
    people: [], by_subject: {},
  };
  const peopleMap = new Map();

  for (const r of rows) {
    const h = num(r.hours, 1);
    const ph = num(r.pay_hours, h);
    const pa = num(r.pay_amount, 0);
    out.lesson_count += 1;
    out.total_hours += h;

    const sj = r.subject || '未填科目';
    out.by_subject[sj] = (out.by_subject[sj] || 0) + h;

    const t = r.sub_type || 'normal';
    if (t === 'normal') { out.normal_count += 1; continue; }
    if (t === '换课') { out.swap.count += 1; continue; }

    const isOut = t === '替他人上';
    const bucket = isOut ? out.sub_out : out.sub_in;
    bucket.count += 1;
    bucket.hours += ph;
    bucket.amount += pa;

    const name = String(r.peer_name || r.orig_teacher || '').trim() || '(未填对方)';
    const key = name + '|' + (isOut ? 'out' : 'in');
    if (!peopleMap.has(key)) {
      peopleMap.set(key, {
        name, direction: isOut ? 'out' : 'in',
        count: 0, hours: 0, amount: 0,
        open_hours: 0, open_amount: 0,
        settled: false, settled_count: 0, ids: [], subjects: [],
        open_ids: [], open_items: [],
      });
    }
    const p = peopleMap.get(key);
    p.count += 1;
    p.hours += ph;
    p.amount += pa;
    p.ids.push(r.id);
    if (r.subject && !p.subjects.includes(r.subject)) p.subjects.push(r.subject);
    if (r.settled_at) {
      p.settled_count += 1;
    } else {
      p.open_hours += ph;
      p.open_amount += pa;
      p.open_ids.push(r.id);
      p.open_items.push({
        id: r.id, date: r.date, period_no: r.period_no || 0,
        class_name: r.class_name || '', content: r.content || '',
        hours: ph, amount: pa,
      });
    }
  }

  for (const p of peopleMap.values()) {
    p.settled = p.count > 0 && p.settled_count === p.count;
    p.partial = p.settled_count > 0 && !p.settled;
    p.open_items.sort((a, b) => (a.date === b.date ? a.period_no - b.period_no : a.date < b.date ? -1 : 1));
    out.people.push(p);
  }
  out.people.sort((a, b) => (a.direction === b.direction ? b.amount - a.amount : a.direction === 'out' ? -1 : 1));

  let netHours = 0; let netAmount = 0;
  for (const p of out.people) {
    const sign = p.direction === 'out' ? 1 : -1;
    netHours += sign * p.open_hours;
    netAmount += sign * p.open_amount;
  }
  out.net.hours = Math.round(netHours * 10) / 10;
  out.net.amount = n2(netAmount);
  out.net.direction = netAmount > 0 ? 'receivable' : netAmount < 0 ? 'payable' : 'even';
  out.price_per_hour = pricePerHour;
  return out;
}

/* 课时页需要的整包数据（汇总卡片 + 排课进度 + 当前月已过天数）。
   本地版和云端版共用同一份计算：云端只是把 rows 换成 Supabase 里的行，
   金额口径必须完全一致，否则同一批记录在两台设备上会算出不同的数。 */
function lessonSummaryPayload(month, rows) {
  const st = currentUser().settings || {};
  const price = Number(st?.lesson?.pricePerHour) || 30;
  const summary = buildLessonSummary(rows, price);

  const [y, m] = month.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  let scheduled = 0;
  for (const c of rowsOf('courses')) {
    for (let d = 1; d <= lastDay; d += 1) {
      const dt = new Date(y, m - 1, d);
      if (dt.getDay() !== Number(c.weekday)) continue;
      const ds = `${y}-${pad2(m)}-${pad2(d)}`;
      if (c.start_date && ds < c.start_date) continue;
      if (c.end_date && ds > c.end_date) continue;
      scheduled += 1;
    }
  }
  const today = new Date();
  const isCurrentMonth = month === `${today.getFullYear()}-${pad2(today.getMonth() + 1)}`;
  return {
    month, summary, price_per_hour: price,
    partial: isCurrentMonth ? { passed: today.getDate(), total: lastDay } : null,
    scheduled: { total: scheduled, actual: summary.total_hours, substitute_out: summary.sub_in.hours },
  };
}

/* ============================ 监考汇总 ============================ */
const DEFAULT_INVIG_RULES = {
  mode: '分钟',
  perMinute: 0.4,
  perSession: 60,
  perHour: 30,
  peerPerSession: 50,
  tiers: [
    { max: 90, amount: 50 },
    { max: 150, amount: 70 },
    { max: 999, amount: 90 },
  ],
};
function getInvigRules() {
  const st = currentUser().settings || {};
  return { ...DEFAULT_INVIG_RULES, ...(st.invig || {}) };
}

function buildInvSummary(rows, rules = {}) {
  return buildInvigSummaryV2(rows, rules);
}

/* 旧版汇总算法保留在 Git 历史中；当前统一使用支持分次收付的纯规则模块。 */
/* ============================ 出差报销 ============================ */
const TRIP_DEFAULT = { foodPerDay: 100, localPerDay: 40, kmRate: 1 };
const KIND_TXT = { transport: '交通', hotel: '住宿', taxi: '打车', meal: '餐饮', toll: '过路费', parking: '停车费', other: '其他' };
const moneyFmt = (v) => n2(v).toFixed(2).replace(/\.00$/, '');

function tripRules() {
  const t = (currentUser().settings || {}).trip || {};
  return {
    foodPerDay: (t.foodPerDay != null && t.foodPerDay !== '' && Number.isFinite(Number(t.foodPerDay))) ? Number(t.foodPerDay) : TRIP_DEFAULT.foodPerDay,
    localPerDay: (t.localPerDay != null && t.localPerDay !== '' && Number.isFinite(Number(t.localPerDay))) ? Number(t.localPerDay) : TRIP_DEFAULT.localPerDay,
  };
}

/* 天数：优先手填，否则按起止日期算（首尾都算，差 0 天算 1 天） */
function tripDays(t) {
  if (t.days != null && t.days !== '' && Number(t.days) > 0) return Number(t.days);
  const s = String(t.start_date || '').slice(0, 10);
  const e = String(t.end_date || '').slice(0, 10) || s;
  if (!s) return 1;
  const d = Math.round((new Date(e + 'T00:00:00').getTime() - new Date(s + 'T00:00:00').getTime()) / 86400000);
  return d >= 0 ? d + 1 : 1;
}

function calcTrip(t, rules, items = []) {
  const days = tripDays(t);
  const real = {
    transport: n2(t.transport), hotel: n2(t.hotel), taxi: n2(t.taxi),
    toll: n2(t.toll), parking: n2(t.parking), other: n2(t.other),
  };
  const byKind = {};
  for (const it of items) {
    const k = ['transport', 'hotel', 'taxi', 'toll', 'parking'].includes(it.kind) ? it.kind : 'other';
    byKind[k] = n2((byKind[k] || 0) + n2(it.amount));
  }
  for (const k of Object.keys(byKind)) if (byKind[k] > real[k]) real[k] = byKind[k];
  const realTotal = n2(Object.values(real).reduce((a, b) => a + b, 0));
  const food = (t.subsidy_food != null && Number(t.subsidy_food) > 0) ? n2(t.subsidy_food) : n2(rules.foodPerDay * days);
  const local = (t.subsidy_local != null && Number(t.subsidy_local) > 0) ? n2(t.subsidy_local) : n2(rules.localPerDay * days);
  const subsidyTotal = n2(food + local);
  const total = n2(realTotal + subsidyTotal);
  const advance = n2(t.advance);
  const net = n2(total - advance);
  /* 车辆里程费用单独核算，绝不加入报销合计；旧记录没有 km_rate 时按 1 元/公里兼容。 */
  const km = Math.max(0, n2(t.km));
  const kmRate = t.km_rate != null && t.km_rate !== '' && Number.isFinite(Number(t.km_rate))
    ? Math.max(0, Number(t.km_rate)) : TRIP_DEFAULT.kmRate;
  const vehicleFee = n2(km * kmRate);
  const missing = items.filter((it) => !it.has_invoice);
  const bigMissing = missing.filter((it) => Number(it.amount) >= 100 && ['transport', 'hotel', 'taxi'].includes(it.kind));
  return {
    days, real, byKind, realTotal, food, local, subsidyTotal, total, advance, net,
    km, kmRate, vehicleFee,
    itemCount: items.length, missingCount: missing.length,
    bigMissingCount: bigMissing.length, noInvoice: missing.length,
  };
}

function tripWithCalc(t, rules) {
  const storedItems = load().trip_items;
  /* 旧备份或旧版本可能没有 trip_items，异常结构不能让整张出差列表一起加载失败。 */
  const items = (Array.isArray(storedItems) ? storedItems : [])
    .filter((r) => r && typeof r === 'object' && !r.deleted_at && String(r.trip_id) === String(t.id))
    .sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || num(a.id) - num(b.id));
  return { ...t, items, calc: calcTrip(t, rules, items) };
}

function tripText(t, user) {
  const c = t.calc;
  const L = [];
  const who = user?.nickname || '';
  const span = t.end_date && t.end_date !== t.start_date ? t.start_date + ' 至 ' + t.end_date : t.start_date;
  L.push('【差旅报销单】' + who + (who ? '　' : '') + span + '　共 ' + c.days + ' 天');
  L.push('事由：' + (t.reason || '未填写'));
  L.push('行程：' + (t.from_place || '学校') + ' → ' + (t.to_place || '未填写'));
  L.push('驾驶人员：' + (t.driver || '未填写'));
  L.push('随行人员：' + (t.companions || '无'));
  L.push('');
  L.push('一、实报实销');
  const realLines = [
    ['交通费', c.real.transport], ['住宿费', c.real.hotel], ['市内打车', c.real.taxi],
    ['过路费', c.real.toll], ['停车费', c.real.parking], ['其他', c.real.other],
  ].filter(([, v]) => Number(v) > 0);
  if (realLines.length) {
    for (const [k, v] of realLines) L.push('　' + k + '：¥' + moneyFmt(v));
    const detail = (t.items || []).filter((it) => Number(it.amount) > 0);
    if (detail.length) {
      L.push('　明细：');
      for (const it of detail.slice(0, 12)) {
        L.push('　　· ' + (it.date || '') + ' ' + (KIND_TXT[it.kind] || '其他') + ' ¥' + moneyFmt(it.amount)
          + (it.note ? ' ' + it.note : '') + (it.has_invoice ? '' : '（无票）'));
      }
      if (detail.length > 12) L.push('　　· 其余 ' + (detail.length - 12) + ' 笔略');
    }
    L.push('　小计：¥' + moneyFmt(c.realTotal));
  } else {
    L.push('　（无）');
  }
  L.push('');
  L.push('二、定额补贴（无需发票）');
  L.push('　伙食补助：¥' + moneyFmt(c.food) + '（' + moneyFmt(c.food / (c.days || 1)) + '/天 × ' + c.days + ' 天）');
  L.push('　市内交通补助：¥' + moneyFmt(c.local) + '（' + moneyFmt(c.local / (c.days || 1)) + '/天 × ' + c.days + ' 天）');
  L.push('　小计：¥' + moneyFmt(c.subsidyTotal));
  L.push('');
  if (c.advance > 0) { L.push('三、预借/垫付：¥' + moneyFmt(c.advance)); L.push(''); }
  L.push('合计应报：¥' + moneyFmt(c.total) + (c.advance > 0 ? '　扣除预借后应补：¥' + moneyFmt(c.net) : ''));
  L.push('');
  L.push('车辆里程费用（单独统计，不计入报销金额）');
  L.push('　驾驶人员：' + (t.driver || '未填写'));
  L.push('　里程：' + moneyFmt(c.km) + ' km × ¥' + moneyFmt(c.kmRate) + '/km = ¥' + moneyFmt(c.vehicleFee));
  if (c.missingCount) {
    L.push('备注：有 ' + c.missingCount + ' 笔无发票'
      + (c.bigMissingCount ? '（其中 ' + c.bigMissingCount + ' 笔为大额，建议补票）' : '')
      + '——' + (t.items || []).filter((i) => !i.has_invoice)
        .map((i) => (KIND_TXT[i.kind] || '其他') + '¥' + moneyFmt(i.amount)).slice(0, 5).join('、'));
  }
  if (t.remark) L.push('补充说明：' + t.remark);
  return L.join('\n');
}

/* ============================ 考勤表 ============================ */
function defaultCols(kind) {
  /* 列名照老师手上的纸表来：
       教师坐班表     序号 姓名 学科 上课 坐班 听课 教研 请假 备注
       教师教研签到表 序号 姓名 学科 签到 备注
     教研表以前硬加了一列「请假」，纸上并没有这一格 —— 没签到的人在备注里
     写一句「病假」就够了；真要按假别单独统计，界面上能自己加一列。
     PRD FR-TABLE-3 的请假细化（假别/时段/时长）仍然在：勾了「请假」会弹细化框，
     细节数据存在行 data.__leave 里。 */
  if (kind === 'research') {
    return [
      { key: 'k_签到', label: '签到', type: 'check', w: 62 },
      { key: 'k_remark', label: '备注', type: 'text', w: 160 },
    ];
  }
  if (kind === 'class') {
    return defaultCols('seat');
  }
  return [
    { key: 'k_上课', label: '上课', type: 'check', w: 62 },
    { key: 'k_坐班', label: '坐班', type: 'check', w: 62 },
    { key: 'k_听课', label: '听课', type: 'check', w: 62 },
    { key: 'k_教研', label: '教研', type: 'check', w: 62 },
    { key: 'k_请假', label: '请假', type: 'check', w: 62 },
    { key: 'k_remark', label: '备注', type: 'text', w: 130 },
  ];
}

function attTablesList(q = {}) {
  const out = rowsOf('attendance_tables')
    .filter((t) => (!q.kind || tableTypeOf(t) === q.kind)
      && (!q.sheet_type || tableTypeOf(t) === q.sheet_type)
      && (!q.sheet_date || String(t.sheet_date || '') === String(q.sheet_date))
      && (!q.grade || t.grade === q.grade))
    .sort((a, b) => String(b.sheet_date || '').localeCompare(String(a.sheet_date || '')) || b.id - a.id);
  return out.map((t) => {
    const rows = (load().attendance_rows || []).filter((r) => !r.deleted_at && String(r.table_id) === String(t.id));
    /* 这里早先是裸 JSON.parse：导入过别人的备份、或早期版本留下一条坏 JSON，
       整个 GET /attendance 就抛 500，考勤页整页白屏。统一走 safeJSON + 数组校验。 */
    const cols = attCols(t);
    let leaveCount = 0; let unchecked = 0; const leaveNames = [];
    for (const r of rows) {
      const d = safeJSON(r.data, {});
      const isLeave = Object.entries(d).some(([k, v]) => /请假/.test(k) && v === '1');
      if (isLeave) { leaveCount++; leaveNames.push(r.teacher); }
      const anyChecked = cols.some((c) => c.type === 'check' && /上课|坐班|签到|教研|听课/.test(c.label) && d[c.key] === '1');
      if (!anyChecked && !isLeave) unchecked++;
    }
    const subjects = [...new Set(rows.map((r) => r.subject).filter(Boolean))];
    /* 确认状态（PRD FR-TABLE-4/5）：
       none＝没确认过；confirmed＝确认过且没动过；modified＝确认后又改了，等重新确认 */
    const confirm_state = t.confirmed_at ? (num(t.confirm_dirty) ? 'modified' : 'confirmed') : 'none';
    return {
      ...t,
      sheet_type: tableTypeOf(t),
      confirm_state,
      columns: cols,
      meta: safeJSON(t.meta, {}),
      row_count: rows.length,
      subjects,
      summary: { leave: leaveCount, leave_names: leaveNames.slice(0, 6), none: unchecked },
    };
  });
}

/* 考勤表的列定义可能来自三处：数据库字符串、对象、或者坏数据。
   统一在这里收敛成一个「一定是数组、每项一定有 key/label/type」的形状，
   免得每个调用点各写一遍 JSON.parse 然后各崩一次。 */
function attCols(t) {
  const raw = safeJSON(t?.columns, []);
  const arr = Array.isArray(raw) ? raw : [];
  return arr.filter((c) => c && typeof c === 'object' && c.key).map((c) => ({
    key: String(c.key),
    label: String(c.label ?? c.key),
    type: c.type === 'check' ? 'check' : (c.type || 'text'),
  }));
}

function attTableDetail(id) {
  const t = byId('attendance_tables', id);
  if (!t) fail(404, '考勤表不存在');
  const rows = (load().attendance_rows || [])
    .filter((r) => !r.deleted_at && String(r.table_id) === String(t.id))
    .sort((a, b) => (num(a.sort) - num(b.sort)) || a.id - b.id)
    .map((r) => ({ ...r, data: safeJSON(r.data, {}) }));
  const photoCount = (load().attachments || []).filter((a) => !a.deleted_at && a.owner_type === 'attendance' && String(a.owner_id) === String(t.id)).length;
  return {
    ...t,
    sheet_type: tableTypeOf(t),
    columns: attCols(t),
    meta: safeJSON(t.meta, {}),
    confirm_state: t.confirmed_at ? (num(t.confirm_dirty) ? 'modified' : 'confirmed') : 'none',
    confirmed_at: t.confirmed_at || '',
    photo_count: photoCount,
    rows,
  };
}

/* 统计只做计算，不碰库。所以拆成"先拿详情，再算"两步：
   本地版给 attTableDetail，云端版把详情直接递进来。
   这样一份算法两边共用，不会出现「云端算出来的数字和本地不一样」。 */
function attStats(id, presetDetail) {
  const d = presetDetail || attTableDetail(id);
  const cols = d.columns;
  const keyOf = (re) => cols.find((c) => re.test(c.label))?.key;
  const kReason = keyOf(/原因|备注/) || 'remark';
  const kStatus = keyOf(/状态|坐班/);
  const kHours = keyOf(/时长/);
  const teachers = [...new Set(d.rows.map((r) => r.teacher))];
  const stats = teachers.map((name) => {
    const rs = d.rows.filter((r) => r.teacher === name);
    const absent = []; const leave = []; const pub = [];
    let hours = 0;
    for (const r of rs) {
      const vals = cols.map((c) => String(r.data[c.key] ?? ''));
      const reason = String(r.data[kReason] || '');
      const statusText = kStatus ? String(r.data[kStatus] || '') : vals.join(' ');
      hours += Number(r.data[kHours] || 0) || 0;
      if (/缺席|未到/.test(statusText) || /(^|\|)否($|\|)/.test(statusText)) absent.push(`${r.data[cols[0].key] || ''} ${reason}`.trim());
      else if (/请假/.test(statusText) || /请假/.test(reason)) leave.push(`${r.data[cols[0].key] || ''} ${reason || '请假'}`.trim());
      else if (/公出/.test(statusText)) pub.push(`${r.data[cols[0].key] || ''} ${reason || '公出'}`.trim());
    }
    return {
      teacher: name, total: rs.length,
      absent: absent.length, leave: leave.length, public: pub.length,
      hours: Math.round(hours * 10) / 10,
      reasons: [...absent.map((x) => '缺勤 ' + x), ...leave.map((x) => '请假 ' + x), ...pub.map((x) => '公出 ' + x)].slice(0, 8),
    };
  });
  return { table: { ...d, columns: cols }, stats };
}

/* 粘贴板表格：Tab 分隔优先，否则两个以上空格或逗号 */
function parseClipboardTable(text) {
  const lines = String(text).replace(/\r/g, '').split('\n').filter((l) => l.trim() !== '');
  return lines.map((l) => (l.includes('\t') ? l.split('\t') : l.split(/\s{2,}|,/)).map((s) => s.trim()));
}

/* ---------- 上传文件解码（第 26 条的真因就在这儿） ----------
   【必须自己判编码】
   formDataToObject 给过来的是 ArrayBuffer，原先直接 TextDecoder('utf-8') 解。
   中文 Windows 的 Excel「另存为 CSV」默认是 GBK，UTF-8 强解出来是
   「�հ�У��У��」这种乱码，接着 parseClipboardTable 一行都认不出，
   detectStudents 抛 400 —— 用户看到的正是「点了导入没反应」。
   所以：先看 BOM，再看 UTF-8 是否合法，不合法就退回 GBK。 */
function decodeBytes(data) {
  if (typeof data === 'string') return data;
  const buf = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xFF && buf[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xFE && buf[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  const off = (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) ? 3 : 0;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(off));
  } catch {
    for (const enc of ['gb18030', 'big5']) {
      try { return new TextDecoder(enc).decode(buf); } catch { /* 继续试下一个 */ }
    }
    return new TextDecoder('utf-8').decode(buf.subarray(off));
  }
}

/* 真正的 CSV 解析：带引号的单元格里可能有逗号、换行、双写转义 ""
   （「张三,（转学）」这种一拆就错位）。Tab 分隔的按 Tab 直切即可。 */
function parseDelimited(text) {
  const s = String(text).replace(/^\uFEFF/, '');
  const tab = (s.match(/\t/g) || []).length;
  const comma = (s.match(/,/g) || []).length;
  const sep = tab > comma ? '\t' : (comma > 0 ? ',' : /\s{2,}/);
  if (sep !== ',' && sep !== '\t') return parseClipboardTable(s);
  const rows = []; let row = []; let cur = ''; let q = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) {
      if (ch === '"') {
        if (s[i + 1] === '"') { cur += '"'; i += 1; } else q = false;
      } else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cur.trim()); cur = ''; }
    else if (ch === '\n') { row.push(cur.trim()); rows.push(row); row = []; cur = ''; }
    else if (ch === '\r') { /* 忽略 */ } else cur += ch;
  }
  row.push(cur.trim());
  rows.push(row);
  return rows.filter((r) => r.some((c) => c !== ''));
}

/* ============================ 点名 ============================ */
function stuKey(s) {
  return String(s || '')
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
    .replace(/\s+/g, '')
    .toLowerCase()
    .slice(0, 40);
}
const ROLL_STATUS = ['present', 'late', 'leave', 'absent'];

function rollSessions(date) {
  const db = load();
  db.roll_sessions = db.roll_sessions || [];
  db.roll_records = db.roll_records || [];
  return T('roll_sessions')
    .filter((s) => !s.deleted_at && s.date === date)
    .sort((a, b) => (num(a.period_no) - num(b.period_no)) || a.id - b.id);
}
function rollCount(sessionId) {
  const recs = (load().roll_records || []).filter((r) => String(r.session_id) === String(sessionId));
  const c = { total: recs.length, present: 0, late: 0, leave: 0, absent: 0 };
  for (const r of recs) if (r.status in c) c[r.status] += 1;
  return c;
}

/* ============================ 导出（CSV / JSON / HTML） ============================ */
async function buildExport(kind, month) {
  const M = (col) => (month ? (r) => String(r[col] || '').startsWith(month) : () => true);
  let title = '导出'; let headers = []; let rows = []; let extraHtml = '';
  if (kind === 'lessons') {
    title = `课时统计${month ? ' ' + month : ''}`;
    headers = ['序号', '日期', '节次', '时间', '年级', '班级', '科目', '任课', '代课人', '代课类型', '课时', '上课内容', '教学进度', '下节课内容', '违纪情况', '备注'];
    rows = rowsOf('lessons').filter(M('date')).sort((a, b) => String(a.date).localeCompare(String(b.date)) || num(a.period_no) - num(b.period_no))
      .map((r) => [r.seq, r.date, r.period_no, r.start_time ? `${r.start_time}-${r.end_time}` : r.time_range, r.grade, r.class_name, r.subject, r.teacher, r.substitute, r.sub_type === 'none' ? '' : r.sub_type, r.hours, r.content, r.progress, r.next_content, r.discipline, r.remark]);
    const hours = rows.reduce((s, r) => s + (Number(r[10]) || 0), 0);
    extraHtml = `<div class="sum">本月合计：${rows.length} 节，${hours} 课时；其中代课 ${rows.filter((r) => r[9]).length} 节</div>`;
  } else if (kind === 'invigilations') {
    title = `监考统计${month ? ' ' + month : ''}`;
    headers = ['序号', '日期', '类型', '相关人', '科目', '年级', '开始', '结束', '时长(分钟)', '金额(元)', '已支付', '地点', '领卷', '领卷地点', '备注'];
    rows = rowsOf('invigilations').filter(M('date')).sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((r) => [r.seq, r.date, r.type, r.person, r.subject, r.grade, r.start_at, r.end_at, r.minutes, r.amount, r.paid ? '是' : '否', r.place, r.need_paper ? '是' : '否', r.paper_place, r.remark]);
    const mins = rows.reduce((s, r) => s + (Number(r[8]) || 0), 0);
    extraHtml = `<div class="sum">本月合计：${rows.length} 场，共 ${mins} 分钟</div>`;
  } else if (kind === 'trips') {
    title = '出差统计' + (month ? ' ' + month : '');
    headers = ['序号', '开始日期', '结束日期', '出发地', '目的地', '出差事由', '驾驶人员', '随行人员', '公里数', '里程费率(元/km)', '车辆里程费用（单独统计）', '交通费', '住宿费', '市内打车', '过路费', '停车费', '其他费用', '实报小计', '伙食补助', '市内交通补助', '预借', '应报合计（不含里程费）', '审批状态', '报销状态', '备注'];
    const rules = tripRules();
    rows = rowsOf('trips').filter(M('start_date')).sort((a, b) => String(a.start_date).localeCompare(String(b.start_date)))
      .map((r) => {
        const c = tripWithCalc(r, rules).calc;
        return [r.seq, r.start_date, r.end_date, r.from_place, r.to_place, r.reason, r.driver, r.companions,
          c.km, c.kmRate, c.vehicleFee, c.real.transport, c.real.hotel, c.real.taxi, c.real.toll, c.real.parking,
          c.real.other, c.realTotal, c.food, c.local, c.advance, c.total, r.status, r.reimb_status, r.remark];
      });
    const reimbursementTotal = rows.reduce((s, r) => s + (Number(r[21]) || 0), 0);
    const vehicleTotal = rows.reduce((s, r) => s + (Number(r[10]) || 0), 0);
    extraHtml = '<div class="sum">本月合计：' + rows.length + ' 次；报销金额 ' + moneyFmt(reimbursementTotal)
      + ' 元（不含里程费）；车辆里程费用单独统计 ' + moneyFmt(vehicleTotal) + ' 元</div>';
  } else if (kind === 'studies') {
    title = '学习记录';
    headers = ['序号', '日期', '标题', '内容', '时长(分钟)', '来源', '标签'];
    rows = rowsOf('studies').filter(M('date')).sort((a, b) => String(a.date).localeCompare(String(b.date)))
      .map((r) => [r.seq, r.date, r.title, r.content, r.minutes, r.source, r.tags]);
  } else if (kind === 'homework') {
    title = '作业完成情况';
    headers = ['序号', '作业', '班级', '布置日期', '截止', '学生', '状态', '得分', '备注'];
    rows = [];
    const recs = load().homework_records || [];
    for (const h of rowsOf('homework')) {
      for (const r of recs.filter((x) => String(x.homework_id) === String(h.id) && !x.deleted_at)) {
        rows.push([h.seq, h.title, h.class_name, h.assign_date, h.due_date, r.student_name, r.status, r.score, r.remark]);
      }
    }
  } else if (kind === 'attendance') {
    /* 考勤表的 id 是从前端传进来的（month 参数复用成了 table id）。
       云端模式下本地库是空的，所以先问云端，问不到再退回本地。 */
    const tid = Number(month) || 0;
    let d = null;
    if (tid && await cloudReady()) d = await cloudAttendanceDetail(tid);
    if (!d) {
      const t = byId('attendance_tables', tid);
      if (t) d = attTableDetail(t.id);
    }
    if (!d) { headers = ['提示']; rows = [['未找到考勤表，请传 month 参数为表 id']]; }
    else colsPush(d, (title2, headers2, rows2) => { title = title2; headers = headers2; rows = rows2; });
  } else if (kind === 'students') {
    title = '学生名单'; headers = ['序号', '年级', '班级', '姓名', '编号'];
    rows = rowsOf('students').sort((a, b) => String(a.grade).localeCompare(String(b.grade)) || String(a.class_name).localeCompare(String(b.class_name)) || num(a.no) - num(b.no))
      .map((s) => [s.no, s.grade, s.class_name, s.name, s.no]);
  } else {
    title = '事项'; headers = ['序号', '类型', '标题', '详情', '开始', '结束', '状态'];
    rows = rowsOf('items').sort((a, b) => a.id - b.id)
      .map((r) => [r.seq, r.kind, r.title, r.detail, r.start_at, r.end_at, r.status]);
  }

  function colsPush(d) {
    title = d.name;
    headers = ['序号', '姓名', '学科', ...d.columns.map((c) => c.label)];
    rows = d.rows.map((r, i) => [
      i + 1, r.teacher || '', r.subject || '',
      ...d.columns.map((c) => (c.type === 'check' ? (r.data[c.key] === '1' ? '√' : r.data[c.key] === '0' ? '×' : '') : (r.data[c.key] ?? ''))),
    ]);
  }

  const html = exportHtml(title, headers, rows, extraHtml);
  return { title, headers, rows, html };
}

function exportHtml(title, headers, rows, extra) {
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const u = currentUser();
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
@page{size:A4 landscape;margin:12mm}
body{font-family:-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;color:#1b2333;margin:0}
h1{font-size:19px;margin:0 0 4px}
.meta{color:#667085;font-size:12px;margin-bottom:10px}
table{width:100%;border-collapse:collapse;font-size:12px}
th,td{border:1px solid #c8d0dd;padding:5px 7px;text-align:left;vertical-align:top}
th{background:#eff3fa;font-weight:600}
tr:nth-child(even) td{background:#fafbfd}
.sum{margin-top:10px;font-size:13px;font-weight:600}
.sign{margin-top:26px;display:flex;justify-content:space-between;font-size:13px;color:#344054}
@media print{.no-print{display:none}}
</style></head><body>
<h1>${esc(title)}</h1>
<div class="meta">${esc(u.nickname || '')}　${esc(u.school || '')}　导出时间：${new Date().toLocaleString('zh-CN')}</div>
<table><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>
${extra || ''}
<div class="sign"><span>制表人：${esc(u.nickname || '')}</span><span>审核人：____________</span><span>日期：${new Date().toLocaleDateString('zh-CN')}</span></div>
<script>if(location.search.includes('print'))window.print()</script>
</body></html>`;
}

/* ============================ 种子数据 ============================ */
/* 对应 server/seed.mjs。新用户第一次进来是空工作台很容易被当成「坏了」，
   所以灌一份可用的示例数据，用户可以直接改、可以删。 */
const PUNISH = [
  ['表演才艺', '唱歌、朗诵或讲个笑话，30 秒', 'light'],
  ['背诵一句名言', '说出今天黑板上的每日名言英文', 'light'],
  ['领读课文', '带全班朗读今天的课文段落', 'average'],
  ['当小老师', '为大家讲解一道题', 'average'],
  ['总结知识点', '用一句话总结本节课重点', 'average'],
  ['回答加分题', '回答老师提出的拓展问题', 'average'],
  ['帮同学解答', '给同桌讲一遍刚才的题目', 'average'],
  ['下节课开头复盘', '下次课用 1 分钟回顾今天内容', 'heavy'],
  ['整理板书', '值日整理今天的板书与讲台', 'light'],
  ['英语自我介绍', '30 秒英文自我介绍', 'heavy'],
];

/* 测试环境不灌示例数据：用户要自己导入真实数据或自己添加测试数据。
   环境按 hostname 固定分流，URL 参数/localStorage 改不了。
   识别失败（例如非浏览器环境）时保持原行为。 */
function demoSeedAllowed() {
  try {
    return resolveEnvironmentProfile(globalThis.location)?.autoSeedDemo !== false;
  } catch {
    return true;
  }
}

export function seedIfEmpty() {
  const db = load();
  if (db.meta.seeded) return false;
  if (!demoSeedAllowed()) { db.meta.seeded = true; save(); return false; }
  /* 判断「是不是空库」要看得宽一点：
     早先只探 periods/courses/students/categories 四张表，
     于是从搬家链接导入一份只有笔记/事项的数据后，这四张表仍然为空，
     刷新一次就被判成「新用户」，又灌了一整套示例课表进来和真数据混在一起。
     现在再加一条「任何一张表有东西就不灌」，以及「有没有导入过」的标记。 */
  if (db.meta.importedAt) { db.meta.seeded = true; save(); return false; }
  const anyData = Object.keys(db).some((t) => t !== 'meta' && t !== 'seqs' && Array.isArray(db[t]) && db[t].length);
  const probe = ['periods', 'courses', 'students', 'categories'].some((t) => (db[t] || []).length);
  if (probe || anyData) { db.meta.seeded = true; save(); return false; }

  const now = nowISO();
  let idC = {};

  // 节次
  const periods = [
    [1, '第一节', '07:40', '08:25'], [2, '第二节', '08:35', '09:20'],
    [3, '第三节', '09:35', '10:20'], [4, '第四节', '10:30', '11:15'],
    [5, '第五节', '11:25', '12:10'], [6, '第六节', '14:20', '15:05'],
    [7, '第七节', '15:15', '16:00'], [8, '第八节', '16:10', '16:55'],
    [9, '晚自习一', '19:00', '19:45'], [10, '晚自习二', '19:55', '20:40'],
  ];
  let pid = 0;
  for (const p of periods) {
    pid += 1;
    T('periods').push({ id: pid, period_no: p[0], name: p[1], start_time: p[2], end_time: p[3], created_at: now, updated_at: now, deleted_at: null });
  }

  // 课表（高二 · 语文）
  const plan = {
    1: [[1, '高二(3)班'], [2, '高二(3)班'], [3, '高二(5)班'], [6, '高二(5)班']],
    2: [[1, '高二(5)班'], [4, '高二(3)班'], [7, '高二(3)班']],
    3: [[2, '高二(3)班'], [3, '高二(5)班'], [6, '高二(3)班'], [9, '高二(5)班']],
    4: [[1, '高二(5)班'], [5, '高二(3)班'], [7, '高二(5)班']],
    5: [[2, '高二(3)班'], [4, '高二(5)班'], [8, '高二(3)班']],
  };
  let cid = 0;
  for (const [wd, list] of Object.entries(plan)) {
    for (const [pn, cls] of list) {
      const p = periods.find((x) => x[0] === pn);
      cid += 1;
      T('courses').push({
        id: cid, weekday: Number(wd), period_no: pn, start_time: p[2], end_time: p[3],
        grade: '高二', class_name: cls, subject: '语文', room: `教学楼${wd}0${(pn % 5) + 1}`,
        created_at: now, updated_at: now, deleted_at: null,
      });
    }
  }

  const today = new Date();
  const t = todayStr();
  const nextDay = new Date(today.getTime() + 864e5);
  const addItem = (kind, title, detail, start_at, end_at, priority) => {
    const id = T('items').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('items').push({
      id, seq: nextSeq('item'), kind, title, detail, start_at, end_at: end_at || null,
      status: 'todo', priority, source: '', created_at: now, updated_at: now, deleted_at: null,
    });
  };
  addItem('事项', '高二语文备课组会', '讨论下周《劝学》教学进度', `${t}T16:10`, `${t}T17:00`, 'high');
  addItem('任务', '提交十月课时统计表', '月底与财务核对课时', `${ymd(nextDay)}T09:00`, null, 'urgent');
  addItem('倒计时', '期中考试命题截止', '完成试卷与答题卡', `${ymd(new Date(today.getTime() + 5 * 864e5))}T18:00`, null, 'high');

  // 便签
  const addTodo = (title, status) => {
    const id = T('todos').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('todos').push({ id, seq: nextSeq('todo'), title, content: '', status, color: '', due_at: null, created_at: now, updated_at: now, deleted_at: null });
  };
  addTodo('把月考答题卡交到教务处', 'todo');
  addTodo('给(3)班准备《劝学》课件', 'doing');
  addTodo('联系家长沟通作业情况', 'done');

  // 学生名单
  const names = ['张一诺', '李晨阳', '王思远', '赵梦琪', '陈嘉禾', '刘子涵', '杨博文', '黄雨桐', '周轩宇', '吴可欣',
    '徐若彤', '样例乙酉然', '马睿哲', '朱怡然', '胡佳隽', '郭欣怡', '何俊熙', '高子昂', '林书瑶', '罗嘉颖',
    '郑亦航', '梁泽宇', '谢可儿', '唐语晨', '许亦辰', '邓沐阳', '冯婧仪', '曹梓萱', '彭一鸣', '苏念安',
    '蒋若冰', '韩子墨', '沈知远', '程嘉懿', '陆星野', '任以宁', '袁清和', '于书言', '董晨曦', '余乐彤'];
  let sid = 0;
  names.forEach((name, i) => {
    sid += 1;
    T('students').push({ id: sid, grade: '高二', class_name: '高二(3)班', name, no: i + 1, created_at: now, updated_at: now, deleted_at: null });
  });
  names.slice(0, 38).forEach((name, i) => {
    sid += 1;
    T('students').push({ id: sid, grade: '高二', class_name: '高二(5)班', name, no: i + 1, created_at: now, updated_at: now, deleted_at: null });
  });

  // 分类
  const addCat = (scope, nm, sort) => {
    const id = T('categories').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('categories').push({ id, scope, name: nm, sort, created_at: now, updated_at: now, deleted_at: null });
    return id;
  };
  const matCat = {};
  ['必修上册', '必修下册', '选择性必修', '作文素材', '试卷'].forEach((nm, i) => { matCat[nm] = addCat('material', nm, i); });
  const noteCat = {};
  ['教学资料', '课文解读', '教研记录', '学生问题'].forEach((nm, i) => { noteCat[nm] = addCat('note', nm, i); });
  ['专业阅读', '通识', '英语提升', '教研培训'].forEach((nm, i) => addCat('study', nm, i));

  // 笔记
  const notes = [
    ['《劝学》教学设计', '## 教学目标\n1. 掌握"劝、学、青、中、疾、致、假、绝、兴、功、强、用"等重点实词\n2. 理解比喻论证、对比论证的方法\n3. 体会荀子"学不可以已"的思想\n\n## 教学重点\n比喻论证的内在逻辑：青出于蓝、冰寒于水……\n\n## 板书设计\n学不可以已 → 为什么学 → 怎么学 → 态度'],
    ['学生常见病句类型汇总', '1. 语序不当\n2. 搭配不当\n3. 成分残缺或赘余\n4. 结构混乱\n5. 表意不明\n6. 不合逻辑'],
    ['十月教研会记录', '时间：10 月 15 日\n地点：高二语文组办公室\n议题：期中考试样例己戌与命题分工'],
  ];
  notes.forEach(([title, content], i) => {
    const id = T('notes').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('notes').push({
      id, seq: nextSeq('note'), category_id: noteCat[Object.keys(noteCat)[i]] || null,
      title, content, tags: '', pinned: i === 0 ? 1 : 0,
      created_at: now, updated_at: now, deleted_at: null,
    });
  });

  // 学习记录
  for (let i = 0; i < 10; i += 1) {
    const d = new Date(today.getTime() - ((i * 2 + 1) % 20) * 864e5);
    const id = T('studies').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('studies').push({
      id, seq: nextSeq('study'), date: ymd(d), category_id: null,
      title: i % 2 ? '读《语文学习任务设计》' : '《红楼梦》整本书阅读指导',
      content: '记录要点若干', minutes: 30 + (i % 4) * 15,
      source: '', tags: '', created_at: now, updated_at: now, deleted_at: null,
    });
  }

  // 惩罚库
  for (const p of PUNISH) {
    const id = T('punishments').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('punishments').push({ id, text: p[0] + '：' + p[1], level: p[2], active: 1, created_at: now, updated_at: now, deleted_at: null });
  }

  // 学生短链
  const linkCode = randomCode(6);
  T('links').push({ id: 1, code: linkCode, title: '高二语文资料站', grades: JSON.stringify(['高二']), enabled: 1, created_at: now, updated_at: now, deleted_at: null });

  // 点名名单
  T('rosters').push({ id: 1, grade: '高二', class_name: '高二(3)班', count: 45, names: JSON.stringify(names), created_at: now, updated_at: now, deleted_at: null });
  T('rosters').push({ id: 2, grade: '高二', class_name: '高二(5)班', count: 38, names: JSON.stringify(names.slice(0, 38)), created_at: now, updated_at: now, deleted_at: null });

  // 课件（示例文件内容直接内联，学生端打开就能看）
  const mats = [
    [matCat['必修上册'], '《劝学》第一课时课件', '高二', '高二(3)班', '导学案 + 课堂任务单，共 3 个附件', '劝学-导学案.md', '# 《劝学》导学案\n\n## 一、通假字\n- 輮以为轮（輮，通“煣”）\n- 虽有槁暴（有，通“又”；暴，通“曝”）\n\n## 二、词类活用\n- 木直中绳，輮以为轮（輮：动词的使动用法）\n\n## 三、思考题\n1. 作者为什么用“青出于蓝”开头？\n2. 与《师说》的说理方式有什么不同？\n'],
    [matCat['选择性必修'], '《红楼梦》整本书阅读任务单', '高二', '高二(5)班', '四周阅读计划与章节任务', '红楼梦任务单.md', '# 《红楼梦》整本书阅读任务单\n\n| 周次 | 回目 | 任务 |\n| --- | --- | --- |\n| 第 1 周 | 1-5 回 | 梳理贾府人物关系图 |\n| 第 2 周 | 6-20 回 | 摘抄 3 处细节描写并批注 |\n| 第 3 周 | 21-50 回 | 分析“黛玉进府”的叙事视角 |\n| 第 4 周 | 51-80 回 | 完成一篇 800 字读书笔记 |\n'],
    [matCat['作文素材'], '议论文素材积累（十月）', '高二', '', '分“家国”“坚持”“创新”三类，可直接背诵', '作文素材-十月.md', '# 议论文素材（十月）\n\n## 家国\n- 樊锦诗：半个世纪守护敦煌\n\n## 坚持\n- 苏炳添：32 岁跑出 9 秒 83\n\n## 创新\n- 屠呦呦：190 次失败后提取青蒿素\n'],
  ];
  let mid = 0;
  let aid = 0;
  for (const [catId, title, grade, cls, descr, fname, content] of mats) {
    mid += 1;
    T('materials').push({
      id: mid, seq: nextSeq('material'), category_id: catId, title, grade,
      class_name: cls, descr, public: 1, views: 0, downloads: 0,
      created_at: now, updated_at: now, deleted_at: null,
    });
    aid += 1;
    /* 附件：真实文件内容存 localStorage 塞不下（5MB 上限），
       这里把示例文本存进 meta.seedFiles，按需取出当下载内容用。 */
    db.meta.seedFiles = db.meta.seedFiles || {};
    db.meta.seedFiles[`seed-${mid}-${fname}`] = content;
    T('attachments').push({
      id: aid, owner_type: 'material', owner_id: mid, name: fname,
      mime: 'text/markdown; charset=utf-8', size: content.length,
      path: `seed-${mid}-${fname}`, created_at: now, updated_at: now, deleted_at: null,
    });
  }

  /* 考勤：不再塞假的「张老师/李老师」考勤表。
     那些示例表的列结构（签到时间/教研地点/上午坐班…）跟老师真实用的纸表对不上，
     打开一看全是别人编的数据，反而碍事。
     真正有用的是名册：高一 46 人、高二 54 人，是老师那四张纸表上的人。 */
  /* 年级和教师名册由用户显式创建，不再自动注入示例年级或名单。 */

  // 出差 & 监考示例
  const inv1 = db.invigilations.reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  db.invigilations.push({
    id: inv1, seq: nextSeq('invig'), date: t, type: '学校分配', duty_type: 'school',
    person: '本人', subject: '语文', grade: '高二', start_at: `${t}T09:00`, end_at: `${t}T11:30`,
    start_time: '09:00', end_time: '11:30', minutes: 150, duration_min: 150,
    amount: 0, pay_amount: 70, pay_rule: '学校分配 · 150 分钟档', paid: 1, place: '实验楼 301', room: '实验楼 301',
    need_paper: 1, paper_place: '教务处资料室', status: 'done', school_paid: 0,
    created_at: now, updated_at: now, deleted_at: null,
  });
  const d3 = ymd(new Date(today.getTime() - 3 * 864e5));
  const inv2 = db.invigilations.reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  db.invigilations.push({
    id: inv2, seq: nextSeq('invig'), date: d3, type: '我代他人', duty_type: '替他人',
    person: '王老师', peer_name: '王老师', subject: '数学', grade: '高二',
    start_at: `${d3}T14:30`, end_at: `${d3}T16:00`, start_time: '14:30', end_time: '16:00',
    minutes: 90, duration_min: 90, amount: 100, pay_amount: 50, paid: 0,
    place: '教学楼 205', room: '教学楼 205', need_paper: 0, paper_place: '', status: 'done',
    created_at: now, updated_at: now, deleted_at: null,
  });
  const d10 = ymd(new Date(today.getTime() - 10 * 864e5));
  const d9 = ymd(new Date(today.getTime() - 9 * 864e5));
  T('trips').push({
    id: 1, seq: nextSeq('trip'), start_date: d10, end_date: d9,
    from_place: '学校', to_place: '市教研室（江城区）', reason: '高二语文命题培训',
    driver: '李老师', companions: '陈老师、王老师', km: 86, km_rate: 1, toll: 40, parking: 15, other: 0,
    status: 'approved', reimb_status: 'paid', remark: '已完成报销',
    created_at: now, updated_at: now, deleted_at: null,
  });

  db.meta.seeded = true;
  db.meta.linkCode = linkCode;
  save();
  return true;
}

/* 教师名册：来自老师给的四张纸表（高一坐班表 / 高一教研签到表 /
   高二坐班表 / 高二教研签到表）。数组顺序 = 纸表上的「序号」顺序，
   这样新建表带出来的名单跟纸表一模一样，照着勾就行。

   为什么放在代码里而不是让老师手打：一共 102 个人名，
   手打一遍要半小时还容易错字；而这些人名本来就是固定的，
   一学期最多调进调出一两个，用「名册」页面改就行。

   【两张纸表打架时怎么取数，别再反复改】
   高二坐班表 54 人。教研表条数更多，但：
     · 样例戊子写了两遍（语文 1、4），样例甲丙写了两遍（语文 4、7）→ 重人，算 1 个；
     · 样例乙癸在教研表语文 11，坐班表语文 9 已有 → 也是同一个人；
     · 样例辛庚（地理 5）、样例辛亥（政治 4，挤在「政治/历史」格里最下面）只在教研表上有。
   取并集去重 = 54 + 2 = 56。宁可多列两个人现场划掉，也不能漏人——
   漏掉的人当天等于「没查」，这是查班最怕的事。

   seedRoster 只在首次初始化时跑（看 db.meta.rosterSeeded）。
   已经自己导入过名册的老师：同年级同名同科的跳过，不覆盖他改过的学科。 */
const SEED_ROSTER = {
  高一: [
    ['样例丁午', '语文'], ['样例己寅', '数学'], ['样例辛未', '英语'], ['样例丁甲', '物理'],
    ['样例辛乙', '生物'], ['样例戊辰', '化学'], ['样例庚巳', '政治'], ['样例甲己', '政治'],
    ['样例乙丙', '政治'], ['样例丁春', '信息'], ['样例庚酉', '数学'], ['样例丙丑', '俄语'],
    ['样例戊壬', '英语'], ['样例辛子', '英语'], ['样例己卯', '英语'], ['样例甲壬', '英语'],
    ['样例戊癸', '英语'], ['样例己戊', '英语'], ['样例乙子', '英语'], ['样例甲夏', '日语'],
    ['样例戊辛', '语文'], ['样例己辛', '语文'], ['样例甲丁', '语文'], ['样例丙亥', '语文'],
    ['样例庚丙', '语文'], ['样例丙己', '语文'], ['样例辛巳', '历史'], ['样例戊庚', '历史'],
    ['样例丁辰', '历史'], ['样例乙寅', '物理'], ['样例丙夏', '物理'], ['样例乙酉', '体育'],
    ['样例庚辛', '体育'], ['样例丁丙', '数学'], ['样例丁辛', '数学'], ['样例己丙', '数学'],
    ['样例庚卯', '数学'], ['样例己乙', '数学'], ['样例戊酉', '生物'], ['样例辛戊', '生物'],
    ['样例戊甲', '化学'], ['样例庚丑', '化学'], ['样例辛寅', '地理'], ['样例辛午', '地理'],
    ['样例戊午', '地理'], ['样例戊冬', '音乐'],
  ],
  高二: [
    /* 高二语文 9 人，按「2026年高二老师坐班表」左栏 1~9。
       教研表那张纸上语文列写成
       样例戊子/样例己丑/样例乙未/样例戊子/样例甲丙/样例甲秋/样例甲丙/样例己壬/样例己未/样例戊春/样例乙癸,
       第 4 个重复了样例戊子、第 7 个重复了样例甲丙，是排版重人，不是新人。 */
    ['样例戊子', '语文'], ['样例己丑', '语文'], ['样例乙未', '语文'], ['样例甲丙', '语文'],
    ['样例甲秋', '语文'], ['样例己壬', '语文'], ['样例己未', '语文'], ['样例戊春', '语文'],
    ['样例乙癸', '语文'], ['样例甲庚', '数学'], ['样例乙午', '数学'], ['样例丙午', '数学'],
    ['样例丙庚', '数学'], ['样例丁子', '数学'], ['样例甲辰', '数学'], ['样例甲卯', '数学'],
    ['样例丙辛', '数学'], ['样例甲申', '数学'], ['样例辛戌', '英语'], ['样例戊亥', '英语'],
    ['样例辛辛', '英语'], ['样例己巳', '英语'], ['样例乙春', '英语'], ['样例甲酉', '英语'],
    ['样例己春', '英语'], ['样例戊戊', '英语'], ['样例己秋', '英语'], ['样例辛壬', '物理'],
    ['样例己夏', '物理'], ['样例乙乙', '物理'], ['样例庚未', '物理'], ['样例甲巳', '化学'],
    ['样例丁卯', '化学'], ['样例丁戊', '化学'], ['样例辛丑', '化学'], ['样例庚戊', '生物'],
    ['样例甲午', '生物'], ['样例丙戊', '生物'], ['样例庚寅', '历史'], ['样例甲子', '历史'],
    ['样例戊丑', '历史'], ['样例庚庚', '历史'], ['样例乙丁', '政治'], ['样例乙壬', '政治'],
    /* 样例辛亥：只在教研表政治 4（那一格印在「政治/历史」框最下面，容易看漏）。 */
    ['样例甲戊', '政治'], ['样例辛亥', '政治'],
    /* 样例辛庚：只在教研表地理 5。 */
    ['样例丙寅', '地理'], ['样例丙辰', '地理'], ['样例庚午', '地理'], ['样例乙秋', '地理'],
    ['样例辛庚', '地理'],
    ['样例乙夏', '体育'], ['样例甲辛', '体育'], ['样例甲戌', '美术'],
    ['样例庚戌', '音乐'], ['样例丙乙', '日语'],
  ],
};

function seedRoster(db, now) {
  db.meta = db.meta || {};
  if (db.meta.rosterSeeded) return;
  db.teachers = db.teachers || [];
  /* 已经有人名册了就不动（老用户升级上来的情况） */
  if (db.teachers.some((t) => !t.deleted_at)) { db.meta.rosterSeeded = 1; return; }
  let id = db.teachers.reduce((mx, t) => Math.max(mx, num(t.id)), 0);
  for (const [grade, people] of Object.entries(SEED_ROSTER)) {
    let sort = 0;
    for (const [name, subject] of people) {
      sort += 1;
      id += 1;
      db.teachers.push({
        id, grade, name, subject, sort, active: 1,
        created_at: now, updated_at: now, deleted_at: null,
      });
    }
  }
  db.meta.rosterSeeded = 1;
}

/* ============================ 路由表 ============================ */
/* 每条：[方法, 正则, 处理函数]
   处理函数签名 (ctx) => 返回值，ctx = { params, query, body }
   顺序重要：具体路径要排在通配前面（/api/me/avatar 不能被 /api/:table/:id 抢走）。 */

const R = [];
const on = (method, pattern, fn) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  R.push({ method, re, keys, fn });
};

/* ---- 账号 ---- */
on('GET', '/auth/config', () => ({
  allowRegister: true,
  demoMode: false,
  smsEnabled: false,
  testPasscode: false,
  qrEnabled: false,
  siteQrLogin: false,
  wbEnabled: false,
  prodHttps: location.protocol === 'https:',
  siteName: '我的工作台',
  staticMode: true,
}));

/* 【没账号就返回 null，不能回一个「默认用户」】
   以前这里无条件给一个「老师」，于是 render() 的 `if (!state.user) renderAuth()`
   永远不成立 —— 打开页面直接进工作台，登录页从来没出现过。
   现在账号是否存在就是登录态本身：没有 account 就是没登录。 */
/* 【登录态 = 有账号 且 本次没主动退出】
   只判「有没有账号」是不够的：点「退出登录」后账号还在库里（不然密码就丢了），
   刷新一次又被判成已登录，人会以为退出没生效。
   所以用 sessionStorage 记一个「这一次已经退出」的标记 —— 关掉标签页就没了，
   下次打开还是要输密码，这才是「退出登录」该有的样子。 */
const LOGOUT_FLAG = 'wb_logged_out';
function loggedOut() {
  try { return sessionStorage.getItem(LOGOUT_FLAG) === '1'; } catch { return false; }
}
function setLoggedOut(v) {
  try { v ? sessionStorage.setItem(LOGOUT_FLAG, '1') : sessionStorage.removeItem(LOGOUT_FLAG); } catch {}
}

on('GET', '/auth/me', () => {
  const u = currentUser();
  if (!u.account || loggedOut()) return { user: null };
  return { user: publicUser(u) };
});

/* 【登录：只有账号 + 密码】
   用户明确要求「只支持账号和密码登录和注册，不需要发送短信，自己设置账号密码就行，
   只要账号和密码正确就可以登录成功」。所以这里没有验证码、没有手机号、没有扫码。

   静态版没有服务端，「数据库」就是这台设备的 localStorage：
   注册 = 把账号和口令摘要写进 db.meta.user；登录 = 拿输入和它比对。
   这意味着数据跟着浏览器走 —— 换设备 / 清缓存就没了，界面上要和用户说清楚。 */
/* 【账号形态：短名 或 邮箱】
   原来只认 ^[A-Za-z0-9_]{3,20}$，于是 516796162@qq.com 这种正常的邮箱
   被前端正则直接拦下、连提交都到不了 —— 用户明明有一组邮箱密码却"登不进去"。
   而云端 Supabase 只认邮箱，短名又必须留（很多人不想用邮箱当账号）。
   两边都得能过，所以这里放宽成「两者之一」。
   长度上限 64：邮箱里常见的长串到不了 64，但要防有人贴一整段进来。 */
const ACCT_RE = /^[A-Za-z0-9_]{3,20}$/;
const MAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
function checkAccount(v) {
  const a = String(v || '').trim();
  if (MAIL_RE.test(a)) return a.length <= 64 ? '' : '邮箱太长了';
  if (ACCT_RE.test(a)) return '';
  return '账号要 3~20 位字母、数字或下划线，或者直接填邮箱';
}

on('POST', '/auth/register', async ({ body }) => {
  /* 【注册入口已经重新打开】
     2026-10 一度在这里 403 挡住，理由是「账号由教师在 Supabase 后台自己建」。
     结果是没有后台权限的人一个号都没有，登录页永远进不去 —— 门关得太死了。
     现在改成：注册就建本机账号，云端那边由前端先试 /auth/v1/signup，
     云端能建就两边一起有，不能建（后台开关关着）就只建本机并在界面上说清楚。
     所以这里不再拦，只做校验。 */
  const account = String(body?.account || '').trim();
  const password = String(body?.password || '');
  const bad = checkAccount(account);
  if (bad) fail(400, bad);
  if (password.length < 6) fail(400, '密码至少 6 位');

  const u = currentUser();
  /* 已经有账号了就不许再「注册」覆盖 —— 否则谁打开页面都能把别人的号顶掉。
     但「同名同密码」视为同一个人重登（清过 sessionStorage 又点回注册页的常见情况），
     直接放行，不让人卡在「这台设备已经注册过」这句话上出不去。 */
  if (u.account) {
    if (u.account === account && u.pwd === await hashPwd(password)) {
      setLoggedOut(false);
      seedIfEmpty();
      return { user: publicUser(u), token: 'static', created: false, existed: true };
    }
    fail(409, '这台设备已经有账号「' + u.account + '」了，请直接登录；要用新账号请先在「我的」里退出');
  }

  u.account = account;
  u.pwd = await hashPwd(password);
  u.nickname = account.includes('@') ? account.split('@')[0] : account;
  saveUser(u);
  setLoggedOut(false);
  seedIfEmpty();
  return { user: publicUser(u), token: 'static', created: true };
});

/* 【云端已注册成功，把本机账号对上】
   前端注册的顺序是「先云端、再本机」：云端建号拿到 token 之后，
   本机必须也有一个同名账号，否则下一次打开页面 meta.user.account 为空，
   又会回到登录页 —— 用户会觉得「我明明注册过」。
   这里**保留真实的密码摘要**（不像 login-cloud 那样写空），
   这样「退出 → 用同一组账号密码再登」走得通。 */
on('POST', '/auth/register-cloud', async ({ body }) => {
  const account = String(body?.account || '').trim();
  const password = String(body?.password || '');
  const email = String(body?.email || '').trim().toLowerCase();
  const uid = String(body?.uid || '');
  if (!account) fail(400, '缺少账号');

  const u = currentUser();
  /* 本机已有别的账号：不覆盖，免得把上一个账号的本机数据挂到新人头上。
     但如果是同一个账号（重装、换设备），只补云端标记即可。 */
  if (u.account && u.account !== account) {
    fail(409, '这台设备已经有账号「' + u.account + '」了');
  }
  if (!u.account) {
    const bad = checkAccount(account);
    if (bad) fail(400, bad);
    if (password.length < 6) fail(400, '密码至少 6 位');
    u.account = account;
    u.pwd = await hashPwd(password);
    u.nickname = account.includes('@') ? account.split('@')[0] : account;
  }
  u.cloudUid = uid;
  u.cloudEmail = email;
  saveUser(u);
  setLoggedOut(false);
  seedIfEmpty();
  return { user: publicUser(u), token: 'cloud', cloud: true };
});

/* 【换设备链接自动登录之后，把本机账号也对齐】
   场景：手机上第一次点开 #k=… 一次性链接，云端 token 已经换到手了，
   但这台手机的 localStorage 里没有工作台账号，界面还卡在登录页。

   这里按云端邮箱建一个本机账号（已存在就直接放行）。
   它只解决「界面能不能进去」，真正的数据访问权限仍然由 Supabase 的
   RLS + 云端 token 控制 —— 所以就算有人伪造这个请求，
   拿到的也只是个空的本地主题设置，读不到任何云端数据。 */
on('POST', '/auth/login-cloud', async ({ body }) => {
  const account = String(body?.account || '').trim();
  const email = String(body?.email || '').trim().toLowerCase();
  const phone = String(body?.phone || '').trim();
  const uid = String(body?.uid || '');
  const password = String(body?.password || '');
  if (!account && !email && !phone) fail(400, '缺少账号或邮箱');

  const u = currentUser();
  /* 用户看到和输入的是11位账号；Supabase 内部的 E.164 标识只用于兼容旧认证记录。 */
  const local = (email.split('@')[0] || '').replace(/[^A-Za-z0-9_]/g, '');
  const acct = /^\d{11}$/.test(account)
    ? account
    : (phone ? accountIdentifierFromPhone(phone) : (local.length >= 3 ? local.slice(0, 20) : email));

  /* 已经用过别的账号：不再改账号名，避免把本机历史数据挂到新人头上 */
  if (!u.account) {
    /* 首次切换到云端账号时，优先恢复同账号的旧本机资料。
       账号库现在按 Supabase UID 隔离，旧版资料仍留在 legacy 库；只在账号标识完全一致时迁移资料，避免把别人的昵称/学校带给新账号。 */
    try {
      const legacy = JSON.parse(localStorage.getItem(LEGACY_DB_KEY) || 'null');
      const legacyUser = legacy?.meta?.user;
      if (legacyUser?.account === acct && legacyUser.nickname && legacyUser.nickname !== '老师') {
        for (const key of ['nickname', 'avatar', 'gender', 'contact_phone', 'email', 'school', 'subject', 'title', 'grade_group', 'settings']) {
          if (legacyUser[key] !== undefined) u[key] = legacyUser[key];
        }
      }
    } catch { }
    u.account = acct;
    /* 【以前这里写的是 u.pwd = ''，结果是"退出登录"变成单向门】
       云端登录之后本机没有密码摘要，用户在「我的」里点退出，
       再想用同一组账号密码登回来 —— /auth/login 比对空摘要，永远失败，
       只能重新去点云同步那个弹层。这是很容易踩到、又极难排查的坑。
       现在只要前端把密码带过来，就存下真实摘要；没带（老版本 / #k= 链接）
       才退回空值，此时 /auth/login 会给出"该去云同步登录"的明确提示。 */
    u.pwd = password.length >= 6 ? await hashPwd(password) : '';
    u.nickname = u.nickname && u.nickname !== '老师'
      ? u.nickname
      : (phone ? '用户' + phone.slice(-4) : (local || email));
  } else if (uid && u.cloudUid && uid === u.cloudUid) {
    /* 同一 Supabase UID 修改登录账号时，只更新账号标识；不重建用户、不改密码摘要，
       因此本地用户 ID、权限和该 UID 对应的数据命名空间全部保持不变。 */
    u.account = acct;
  } else if (u.account === phone && /^\d{11}$/.test(account)) {
    /* 只把同一 Supabase 用户原先保存的 +86 标识改为可见的11位账号，不改变 UID 或数据命名空间。 */
    u.account = account;
  } else if (u.account === acct && password.length >= 6 && !u.pwd) {
    /* 本机有账号但没密码摘要（正是上面那种历史遗留），顺手补上 */
    u.pwd = await hashPwd(password);
  }
  u.phone = phone || u.phone || '';
  u.cloudUid = uid;
  u.cloudEmail = email;
  saveUser(u);
  setLoggedOut(false);
  seedIfEmpty();
  return { user: publicUser(u), token: 'cloud', cloud: true };
});

on('POST', '/auth/login', async ({ body }) => {
  const account = String(body?.account || '').trim();
  const password = String(body?.password || '');
  if (!account || !password) fail(400, '请填写账号和密码');

  const u = currentUser();
  /* 本机从没建过号时，别只说"没登录过"——得告诉他现在能自己注册了，
     否则人会以为这网站需要找人开权限。 */
  if (!u.account) fail(400, '这台设备还没有账号。点登录框下面的「注册一个」，自己设个账号密码就能用');
  /* 账号不对和密码不对回同一句话，不告诉试探者「账号是存在的」 */
  if (u.account !== account || u.pwd !== await hashPwd(password)) {
    /* 云端账号（密码由 Supabase 管）在本机存的是空摘要，
       这时候"账号或密码不对"是句误导 —— 得说清楚该走哪条路。 */
    if (u.account === account && !u.pwd) {
      fail(401, '这个账号的密码由云端管理，请在「我的 → 云同步」里登录，或改用注册时设的密码');
    }
    fail(401, '账号或密码不对');
  }
  setLoggedOut(false);
  seedIfEmpty();
  return { user: publicUser(u), token: 'static' };
});

on('GET', '/auth/status', () => {
  const u = currentUser();
  return { registered: !!u.account, account: u.account || '' };
});

on('POST', '/auth/password', async ({ body }) => {
  const u = currentUser();
  if (!u.account) fail(400, '这台设备还没有账号');
  /* 云端账号（注册时走的是 Supabase）在本机没存密码摘要，
     "原密码不对"会让人反复怀疑自己输错了。直接说明该去哪改。 */
  if (!u.pwd) fail(400, '这个账号的密码由云端管理，请到 Supabase 后台 → Authentication → Users 重置');
  if (u.pwd !== await hashPwd(String(body?.oldPassword || ''))) fail(400, '原密码不对');
  const np = String(body?.newPassword || '');
  if (np.length < 6) fail(400, '新密码至少 6 位');
  u.pwd = await hashPwd(np);
  saveUser(u);
  return { ok: true };
});

on('POST', '/auth/logout', () => { setLoggedOut(true); return { ok: true }; });
/* 忘记密码：静态版没有服务端，也没配短信，不能真的「找回」。
   但也不能只说「去找管理员」——现在能自己注册了，最省事的出路是
   换一个账号名重新注册（本机数据会跟着新账号的空白状态走，旧数据留在浏览器里但看不到）。
   如果是云端账号，则只能去 Supabase 后台重置。两条路都写清楚，让人能自己选。 */
on('POST', '/auth/forgot', () => fail(400,
  '本机账号的密码找不回来（没有服务端，也没有短信）。最简单的办法：换个账号名重新注册，马上就能用。'
  + '如果你用的是云端账号，请到 Supabase 后台 → Authentication → Users 重置密码。'));

on('POST', '/auth/qr', () => fail(400, '静态版没有服务端，扫码登录不可用'));
on('GET', '/auth/qr/:id', () => fail(400, '静态版没有服务端，扫码登录不可用'));
on('GET', '/auth/qr/:id/peek', () => fail(400, '静态版没有服务端，扫码登录不可用'));
on('POST', '/auth/qr/exchange', () => fail(400, '静态版没有服务端，扫码登录不可用'));
on('POST', '/auth/qr/:id/confirm', () => fail(400, '静态版没有服务端，扫码登录不可用'));
on('GET', '/auth/workbuddy/start', () => fail(400, '静态版不支持 WorkBuddy 授权'));

/* ---- 我的 ---- */
on('GET', '/me', () => ({ user: publicUser(currentUser()), settings: currentUser().settings || {} }));
on('PATCH', '/me', ({ body }) => {
  const u = currentUser();
  /* 【先拍快照，写失败要能退回原样】
     save() 在 localStorage 满了（QuotaExceeded）时会返回 false 而不是抛错，
     原来的写法直接忽略返回值 —— 于是「保存成功」的 toast 照弹，界面显示新值，
     一刷新全没了。用户看到的是「明明保存了，怎么又变回去」。
     这里改完先试写，写不进去就把内存对象还原，再明确告诉用户存不下。 */
  const prev = {};
  for (const k of ['nickname', 'school', 'subject', 'title', 'avatar', 'gender', 'contact_phone', 'email', 'grade_group']) prev[k] = u[k];
  const prevSettings = u.settings;

  /* 【昵称是硬性非空】前端已经拦了一道，这里再兜一道：
     昵称一旦存成空串，"我的"页、头像首字、成员列表全都会退化成「未设置昵称」。
     万一以后有别的入口（或脚本）直接调这个接口，也不能把名字清掉。
     校验放在前面，不碰任何字段，也不用还原快照。 */
  if ('nickname' in (body || {}) && !String(body.nickname ?? '').trim()) {
    fail(422, '昵称不能为空');
  }

  for (const k of ['nickname', 'school', 'subject', 'title', 'avatar', 'gender', 'contact_phone', 'email', 'grade_group']) {
    if (k in (body || {})) u[k] = String(body[k] ?? '');
  }
  /* settings 按顶层键浅合并，不整块覆盖。
     原因：首页拖拽布局是「防抖 600ms 后提交整份 settings」，
     如果同一时间用户在个人信息页改了别的设置，后到的整块覆盖会把先到的改动抹掉。
     合并之后两边各改各的都不会互相踩。 */
  if (body?.settings && typeof body.settings === 'object') {
    u.settings = { ...(u.settings || {}), ...body.settings };
  }
  const db = load();
  db.meta.user = u;
  if (!save()) {
    Object.assign(u, prev);
    u.settings = prevSettings;
    fail(507, '本机存储空间不足，这次修改没保存下来。删掉几个附件或旧记录再试。');
  }
  return { user: publicUser(u) };
});
/* 【原来是 fail(400, '静态版没有服务端密码，不需要修改')】—— 按钮点了永远弹这句，
   等于死按钮。现在这一条改成「改本机 PIN」，语义仍然对：都是「换掉进门的凭证」。
   没设过 PIN 时，老密码填什么都行；设过了就必须输对旧的。 */
on('POST', '/me/password', async ({ body }) => {
  const u = currentUser();
  const next = String(body?.newPassword || '').trim();
  if (!/^\d{4,6}$/.test(next)) fail(400, '本机 PIN 请设 4~6 位数字');
  const p = pinInfo(u);
  if (p) {
    const old = String(body?.oldPassword || '').trim();
    if (!old) fail(400, '原 PIN 不能为空');
    const h = await pinHash(old, p.salt);
    if (h !== p.hash) fail(400, '原 PIN 不对');
  }
  const salt = randomCode(12);
  const hash = await pinHash(next, salt);
  u.settings = { ...(u.settings || {}), [PIN_KEY]: { hash, salt, at: nowISO() } };
  saveUser(u);
  setPinUnlocked(true);   // 刚设完的自己不用再输一遍
  return { ok: true, pin: true };
});

/* 本机 PIN 的查询 / 设置 / 校验 / 关闭。
   GET 只回「有没有设」，绝不回哈希和盐 —— 回出去就等于把锁的钥匙也交了。 */
on('GET', '/me/pin', () => {
  const p = pinInfo(currentUser());
  return { enabled: !!p, at: p?.at || '', unlocked: pinUnlocked() };
});
on('POST', '/me/pin', async ({ body }) => {
  const u = currentUser();
  const pin = String(body?.pin || '').trim();
  if (!/^\d{4,6}$/.test(pin)) fail(400, '请设 4~6 位数字，别用生日以外太简单的（比如 1234）');
  if (/^(\d)\1+$/.test(pin)) fail(400, '不要用全部相同的数字');
  const p = pinInfo(u);
  if (p) {
    const h = await pinHash(String(body?.oldPin || '').trim(), p.salt);
    if (h !== p.hash) fail(400, '原 PIN 不对');
  }
  const salt = randomCode(12);
  u.settings = { ...(u.settings || {}), [PIN_KEY]: { hash: await pinHash(pin, salt), salt, at: nowISO() } };
  saveUser(u);
  setPinUnlocked(true);
  return { ok: true, enabled: true };
});
on('POST', '/me/pin/verify', async ({ body }) => {
  const p = pinInfo(currentUser());
  if (!p) return { ok: true, enabled: false };
  const h = await pinHash(String(body?.pin || '').trim(), p.salt);
  if (h !== p.hash) {
    /* 不做账号级锁定（本机锁锁自己没意义），但连续错太多给个提醒 */
    fail(400, 'PIN 不对，再试一次');
  }
  setPinUnlocked(true);
  return { ok: true, enabled: true };
});
on('POST', '/me/pin/disable', async ({ body }) => {
  const u = currentUser();
  const p = pinInfo(u);
  if (!p) return { ok: true, enabled: false };
  const h = await pinHash(String(body?.pin || '').trim(), p.salt);
  if (h !== p.hash) fail(400, 'PIN 不对，关闭失败');
  const s = { ...(u.settings || {}) };
  delete s[PIN_KEY];
  u.settings = s;
  saveUser(u);
  setPinUnlocked(false);
  return { ok: true, enabled: false };
});
on('GET', '/me/sessions', () => ({ rows: [{ id: 1, device: '当前浏览器', ip: '本机', created_at: nowISO(), last_seen: nowISO(), current: true }] }));
on('POST', '/me/sessions/revoke', () => ({ ok: true }));
on('POST', '/me/avatar', async ({ body }) => {
  const u = currentUser();
  const files = body?.files || [];
  const f = files[0];
  if (!f) fail(400, '没有收到图片');
  if (!/^image\//i.test(String(f.mime || ''))) fail(400, '请选择有效的图片文件');
  /* 头像转成 dataURL 直接存：静态版没有 /files 静态目录，
     一个小图塞进 localStorage 是可以接受的，换设备靠导出备份带走。
     但写入必须检查结果——满了要如实告诉用户，不能让界面显示「已更新」然后刷新就没了。 */
  const dataUrl = await blobToDataURL(f.data, f.mime);
  const prev = u.avatar;
  u.avatar = dataUrl;
  const db = load();
  db.meta.user = u;
  if (!save()) {
    /* 回滚到上一张，避免「内存里是新图、磁盘上是老图」这种更糊涂的状态 */
    u.avatar = prev;
    db.meta.user = u;
    save();
    fail(507, '浏览器本机存储空间不足，头像暂未保存。请清理浏览器存储或导出备份后重试');
  }
  return { url: dataUrl, user: publicUser(u) };
});
on('DELETE', '/me/avatar', () => {
  const u = currentUser();
  /* 和上面 POST 一样要检查写入结果。
     移除头像本身是「减体积」，理论上不会因为满了而失败，
     但 disk 上可能还有别的写失败原因（隐私模式、被别的标签页写坏）。
     失败还返回成功的话，用户会看到头像消失、一刷新又回来了。 */
  const prev = u.avatar;
  u.avatar = '';
  const db = load();
  db.meta.user = u;
  if (!save()) {
    u.avatar = prev;
    db.meta.user = u;
    save();
    fail(507, '本机存储写入失败，头像没能移除。稍后重试或换个浏览器试试。');
  }
  return { user: publicUser(u) };
});

/* ---- 首页 ---- */
on('GET', '/home', ({ query }) => {
  syncTaskMessages();
  const today = query.date || cnDate();
  const digest = todayDigest(today);
  const monthFrom = today.slice(0, 8) + '01';
  const [y, m] = today.split('-').map(Number);
  const monthTo = ymd(new Date(y, m, 0));
  const coursesMonth = courseInstancesForRange(monthFrom, monthTo);
  const now = Date.now();
  const upcoming = (load().reminders || [])
    .filter((r) => r.status === 'scheduled' && Number(r.fire_at) >= now - 60000)
    .sort((a, b) => Number(a.fire_at) - Number(b.fire_at))
    .slice(0, 5);
  const unread = (load().messages || []).filter((x) => !x.deleted_at && !x.read).length;
  const monthStr = today.slice(0, 7);
  const ls = rowsOf('lessons').filter((r) => String(r.date || '').startsWith(monthStr));
  const quote = pickQuote(today);
  return {
    date: today, ...digest,
    courses_month: coursesMonth,
    upcoming, unread, quote,
    stats: {
      lessons_month: ls.length,
      hours_month: ls.reduce((s, r) => s + num(r.hours), 0),
      todo_open: (digest.todos || []).filter((t) => t.status !== 'done').length,
      items_open: (digest.items || []).filter((t) => t.status !== 'done').length,
    },
  };
});
on('GET', '/home/quote', ({ query }) => {
  const notId = Number(query.not) || 0;
  const pool = QUOTES.filter((q) => q.id !== notId);
  if (!pool.length) return QUOTES[0];
  return pool[Math.floor(Math.random() * pool.length)];
});

/* ---- 日历 ---- */
on('GET', '/calendar', ({ query }) => {
  const month = String(query.month || cnDate().slice(0, 7));
  const [y, m] = month.split('-').map(Number);
  const from = ymd(new Date(y, m - 1, 1));
  const to = ymd(new Date(y, m, 0));
  const inRange = (v) => v && String(v).slice(0, 10) >= from && String(v).slice(0, 10) <= to;
  return {
    month, from, to,
    courses: courseInstancesForRange(from, to),
    items: rowsOf('items')
      .filter((x) => inRange(x.start_at || x.created_at))
      .sort((a, b) => String(a.start_at || a.created_at).localeCompare(String(b.start_at || b.created_at))),
    lessons: rowsOf('lessons').filter((x) => x.date >= from && x.date <= to),
    invigilations: rowsOf('invigilations').filter((x) => x.date >= from && x.date <= to).map(fillInvigTime),
    trips: rowsOf('trips').filter((x) => String(x.start_date || '') <= to && String(x.end_date || x.start_date || '') >= from),
    reminders: (load().reminders || []).filter((x) => x.status !== 'canceled' && inRange(x.due_at)),
  };
});
on('GET', '/calendar/day', ({ query }) => todayDigest(String(query.date || todayStr())));

/* 导出到系统日历：静态版没法给一次性链接，改成直接吐 dataURL。
   仍然保留「用真实链接而不是 blob」的思路——dataURL 同样带 MIME，
   iOS 上点 <a download> 也能落到「日历」App。 */
on('POST', '/calendar/ics', ({ body }) => {
  const raw = Array.isArray(body?.alarms) ? body.alarms : [];
  const alarms = raw
    .filter((a) => a && a.title && a.due && !Number.isNaN(new Date(a.due).getTime()))
    .slice(0, 20);
  if (!alarms.length) fail(400, '没有可导出的提醒');
  const ics = buildICS(alarms);
  const url = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(ics);
  return { url, expiresIn: 0 };
});

function buildICS(alarms) {
  const p = (n) => String(n).padStart(2, '0');
  const fmt = (t) => {
    const d = new Date(t);
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}00Z`;
  };
  const escI = (t) => String(t || '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  const stamp = fmt(Date.now());
  const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//MyWorkbench//CN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH'];
  for (const a of alarms) {
    L.push('BEGIN:VEVENT');
    L.push(`UID:${Math.random().toString(36).slice(2)}@workbench`);
    L.push(`DTSTAMP:${stamp}`);
    L.push(`DTSTART:${fmt(a.due)}`);
    L.push(`DTEND:${fmt(new Date(new Date(a.due).getTime() + 15 * 60000))}`);
    L.push(`SUMMARY:${escI(a.title)}`);
    if (a.body) L.push(`DESCRIPTION:${escI(a.body)}`);
    L.push('BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${escI(a.title)}`, `TRIGGER:-PT${Number(a.advance || 0)}M`, 'END:VALARM');
    L.push('END:VEVENT');
  }
  L.push('END:VCALENDAR');
  return L.join('\r\n');
}

/* ---- 事项 ---- */
on('GET', '/items', () => {
  syncTaskMessages();
  return rowsOf('items').sort((a, b) => String(a.start_at || a.created_at || '').localeCompare(String(b.start_at || b.created_at || '')));
});
on('POST', '/items', ({ body }) => {
  if (!body?.title) fail(400, '标题不能为空');
  const db = load();
  db.items = db.items || [];
  const id = T('items').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const row = {
    id, seq: nextSeq('item'), kind: body.kind || '事项', title: body.title,
    detail: body.detail || '', start_at: body.start_at || null, end_at: body.end_at || null,
    status: body.status || 'todo', priority: body.priority || 'normal',
    source: body.source || '', remind_at: null,
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  };
  T('items').push(row);
  reconcileTaskLinks(db, { sourceTable: 'items', sourceId: row.id });
  save();
  if (body.remind_min !== undefined && body.remind_min !== null && body.remind_min !== '' && body.start_at) {
    addReminder({
      title: body.title, body: body.detail || '', due_at: body.start_at,
      advance_min: Number(body.remind_min), item_id: id,
      repeat: body.repeat || 'none', ring: body.ring || 'chime',
    });
  }
  return row;
});
on('PATCH', '/items/:id', ({ params, body }) => {
  const row = byId('items', params.id);
  if (!row) fail(404, '事项不存在');
  reconcileTaskLinks(load());
  let changed = false;
  for (const k of ['title', 'detail', 'kind', 'start_at', 'end_at', 'status', 'priority']) {
    if (k in (body || {})) {
      const value = body[k] === '' ? null : body[k];
      if (row[k] !== value) { row[k] = value; changed = true; }
    }
  }
  if (body?.remind_min !== undefined) {
    const db = load();
    for (const r of T('reminders') || []) if (String(r.item_id) === String(row.id)) r.status = 'canceled';
    if (body.remind_min !== null && body.remind_min !== '' && (body.start_at || row.start_at)) {
      addReminder({ title: body.title || row.title, due_at: body.start_at || row.start_at, advance_min: Number(body.remind_min), item_id: row.id });
    }
    save();
  }
  if (changed) row.updated_at = nowISO();
  syncItemToTodo(row.id, body || {});
  return row;
});

/* ---- 提醒 ---- */
on('GET', '/reminders', () => {
  tickReminders();
  const items = load().items || [];
  return (load().reminders || [])
    .filter((r) => r.status !== 'canceled')
    .sort((a, b) => num(a.fire_at) - num(b.fire_at))
    .map((r) => ({ ...r, item_title: items.find((i) => String(i.id) === String(r.item_id))?.title || null }));
});
on('POST', '/reminders', ({ body }) => {
  if (!body?.title || !body?.due_at) fail(400, '标题和时间必填');
  const id = addReminder({
    title: body.title, body: body.body || '', due_at: body.due_at,
    advance_min: body.advance_min || 0, repeat: body.repeat || 'none',
    ring: body.ring || 'chime', kind: body.kind || 'alarm',
  });
  return (load().reminders || []).find((r) => r.id === id);
});
on('POST', '/reminders/:id/ack', ({ params }) => {
  const db = load();
  const r = (T('reminders') || []).find((x) => String(x.id) === String(params.id));
  if (!r) fail(404, '提醒不存在');
  r.status = 'acked';
  r.acked_at = nowISO();
  // 重复提醒：下次自动往后推
  if (r.repeat && r.repeat !== 'none') {
    const d = new Date(r.fire_at);
    const step = { daily: 1, workday: 1, weekly: 7, monthly: 30 }[r.repeat] || 0;
    if (step) {
      d.setDate(d.getDate() + step);
      if (r.repeat === 'workday' && [0, 6].includes(d.getDay())) d.setDate(d.getDate() + (d.getDay() === 6 ? 2 : 1));
    }
    addReminder({
      title: r.title, body: r.body, due_at: new Date(Number(r.due_at) || d.getTime()).toISOString(),
      advance_min: r.advance_min, repeat: r.repeat, ring: r.ring, kind: r.kind, item_id: r.item_id,
    });
    const nr = (load().reminders || []).slice(-1)[0];
    if (nr) nr.fire_at = d.getTime();
  }
  save();
  return { ok: true };
});
on('DELETE', '/reminders/:id', ({ params }) => {
  const db = load();
  const r = (T('reminders') || []).find((x) => String(x.id) === String(params.id));
  if (r) { r.status = 'canceled'; save(); }
  return { ok: true };
});
on('POST', '/reminders/:id/snooze', ({ params, body }) => {
  const db = load();
  const r = (T('reminders') || []).find((x) => String(x.id) === String(params.id));
  if (!r) fail(404, '提醒不存在');
  const mins = Number(body?.minutes || 10);
  r.status = 'acked';
  const nid = addReminder({
    title: r.title, body: r.body, due_at: r.due_at, advance_min: 0,
    repeat: 'none', ring: r.ring, kind: r.kind, item_id: r.item_id,
  });
  const nr = (load().reminders || []).find((x) => x.id === nid);
  if (nr) { nr.fire_at = Date.now() + mins * 60000; save(); }
  return { ok: true };
});

/* ---- 消息 ---- */
on('GET', '/messages', ({ query }) => {
  syncTaskMessages();
  tickReminders();
  const all = (load().messages || []).filter(m => !m.deleted_at).sort((a, b) => b.id - a.id);
  const type = query.type;
  const rows = type && type !== 'all' ? all.filter((m) => m.type === type).slice(0, 200) : all.slice(0, 200);
  const counts = { all: 0 };
  for (const m of all) if (!m.read) { counts[m.type] = (counts[m.type] || 0) + 1; counts.all += 1; }
  return { rows, unread: counts.all, counts };
});
on('POST', '/messages/read', ({ body }) => {
  const db = load();
  for (const m of T('messages') || []) {
    if (m.deleted_at) continue;
    if (body?.all || (body?.type && m.type === body.type) || (Array.isArray(body?.ids) && body.ids.map(String).includes(String(m.id)))) {
      m.read = 1;
      if (m.task_auto_read) m.task_auto_read = false;
    }
  }
  save();
  return { ok: true };
});
on('DELETE', '/messages/:id', ({ params }) => {
  const db = load();
  const message = (db.messages || []).find(m => String(m.id) === String(params.id));
  if (message && !message.deleted_at) {
    /* 任务提醒本身就是任务的投影：删提醒等于删任务，
       否则消息中心删掉了，首页和便签里同一条还留着。
       事项提醒 / 系统通知只清消息，不动业务数据。 */
    if (message.type === 'task' && ['items', 'todos'].includes(message.ref_type)) {
      const source = (T(message.ref_type) || []).find(row => String(row.id) === String(message.ref_id) && !row.deleted_at);
      if (source) recycleTaskPair(message.ref_type, source);
    }
    message.deleted_at = nowISO();
  }
  save();
  return { ok: true };
});
on('POST', '/messages/clear', ({ body }) => {
  const db = load();
  const readOnly = body?.readOnly !== false;
  for (const message of db.messages || []) if (!message.deleted_at && (!readOnly || message.read)) message.deleted_at = nowISO();
  save();
  return { ok: true };
});

/* ---- 便签 ---- */
on('GET', '/todos', () => {
  syncTaskMessages();
  const items = load().items || [];
  return rowsOf('todos')
    .sort((a, b) => (num(b.pin) - num(a.pin)) || (b.id - a.id))
    .map((t) => {
      const it = items.find((i) => !i.deleted_at && String(i.ref_id) === String(t.id) && i.source === '便签');
      return { ...t, source: it?.source || '', item_status: it?.status || null, item_id: it?.id || null };
    });
});
on('POST', '/todos', ({ body }) => {
  if (!body?.title) fail(400, '内容不能为空');
  const db = load();
  db.todos = db.todos || [];
  const id = T('todos').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const row = {
    id, seq: nextSeq('todo'), title: body.title, content: body.content || '',
    status: body.status || 'todo', color: body.color || '', due_at: body.due_at || null,
    pin: 0, ref_item_id: null, created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  };
  T('todos').push(row);
  reconcileTaskLinks(db, { sourceTable: 'todos', sourceId: row.id });
  save();
  return row;
});
on('PATCH', '/todos/:id', ({ params, body }) => {
  const row = byId('todos', params.id);
  if (!row) fail(404, '便签不存在');
  reconcileTaskLinks(load());
  let changed = false;
  for (const k of ['title', 'content', 'status', 'color', 'pin', 'due_at']) {
    if (k in (body || {}) && row[k] !== body[k]) { row[k] = body[k]; changed = true; }
  }
  if (changed) row.updated_at = nowISO();
  reconcileTaskLinks(load(), { sourceTable: 'todos', sourceId: row.id, fields: Object.keys(body || {}) });
  save();
  return row;
});

/* ---- 学习计时器 ---- */
function timerState() {
  const r = (load().studies || [])
    .filter((x) => !x.deleted_at && x.source === 'running')
    .sort((a, b) => b.id - a.id)[0];
  if (!r) return null;
  const start = Date.parse(r.started_at) || Date.now();
  const pausedMs = num(r.paused_ms);
  const now = r.paused_at ? Date.parse(r.paused_at) : Date.now();
  const elapsed = Math.max(0, now - start - pausedMs);
  return {
    id: r.id, title: r.title || '', category_id: r.category_id || null,
    started_at: r.started_at, elapsed_ms: elapsed,
    paused: !!r.paused_at, paused_ms: pausedMs,
    seconds: Math.floor(elapsed / 1000),
  };
}
on('GET', '/study/timer', () => timerState());
on('POST', '/study/timer/start', ({ body }) => {
  const cur = timerState();
  if (cur) return cur;
  const db = load();
  db.studies = db.studies || [];
  const id = T('studies').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const now = nowISO();
  T('studies').push({
    id, date: cnDate(), title: String(body?.title || ''), content: '', minutes: 0,
    source: 'running', category_id: body?.category_id ?? null, started_at: now,
    paused_ms: 0, paused_at: null, created_at: now, updated_at: now, deleted_at: null,
  });
  save();
  return timerState();
});
on('POST', '/study/timer/pause', () => {
  const db = load();
  const r = (T('studies') || []).filter((x) => !x.deleted_at && x.source === 'running').sort((a, b) => b.id - a.id)[0];
  if (!r) fail(400, '当前没有在计时');
  const now = nowISO();
  if (r.paused_at) {
    r.paused_ms = num(r.paused_ms) + Math.max(0, Date.now() - Date.parse(r.paused_at));
    r.paused_at = null;
  } else {
    r.paused_at = now;
  }
  r.updated_at = now;
  save();
  return timerState();
});
on('POST', '/study/timer/stop', ({ body }) => {
  const t = timerState();
  if (!t) fail(400, '当前没有在计时');
  const db = load();
  const r = (T('studies') || []).find((x) => x.id === t.id);
  const mins = body?.minutes != null ? Math.max(0, Math.min(24 * 60, Number(body.minutes) || 0)) : Math.max(1, Math.round(t.elapsed_ms / 60000));
  const now = nowISO();
  r.title = String(body?.title ?? t.title ?? '').trim() || '未命名学习';
  r.content = String(body?.content || '');
  r.minutes = mins;
  r.category_id = body?.category_id ?? t.category_id ?? null;
  r.source = 'timer';
  r.end_at = now;
  r.paused_at = null;
  r.updated_at = now;
  r.seq = r.seq || nextSeq('study');
  save();
  return { id: t.id, minutes: mins, title: r.title };
});
on('DELETE', '/study/timer', () => {
  const db = load();
  for (const r of T('studies') || []) if (!r.deleted_at && r.source === 'running') r.deleted_at = nowISO();
  save();
  return { ok: true };
});

/* ---- 学习统计 ---- */
on('GET', '/study/stats', ({ query }) => {
  const year = String(query.year || cnDate().slice(0, 4));
  const month = String(query.month || cnDate().slice(0, 7));
  const valid = rowsOf('studies').filter((s) => s.source !== 'running');
  const cats = rowsOf('categories');
  const catName = (id) => cats.find((c) => String(c.id) === String(id))?.name || '未分类';

  const byMonthMap = {};
  for (const s of valid.filter((x) => String(x.date).slice(0, 4) === year)) {
    const m = String(s.date).slice(0, 7);
    byMonthMap[m] = byMonthMap[m] || { m, c: 0, mins: 0 };
    byMonthMap[m].c += 1;
    byMonthMap[m].mins += num(s.minutes);
  }
  const byMonth = Object.values(byMonthMap).sort((a, b) => a.m.localeCompare(b.m));

  const yRows = valid.filter((x) => String(x.date).slice(0, 4) === year);
  const total = [{ c: yRows.length, mins: yRows.reduce((s, r) => s + num(r.minutes), 0) }];

  const catAgg = (list) => {
    const map = {};
    for (const s of list) {
      const nm = catName(s.category_id);
      map[nm] = map[nm] || { name: nm, c: 0, mins: 0 };
      map[nm].c += 1;
      map[nm].mins += num(s.minutes);
    }
    return Object.values(map).sort((a, b) => b.mins - a.mins);
  };
  const byCat = catAgg(yRows);

  const mRows = valid.filter((x) => String(x.date).slice(0, 7) === month);
  const dayMap = {};
  for (const s of mRows) {
    dayMap[s.date] = dayMap[s.date] || { d: s.date, mins: 0, c: 0 };
    dayMap[s.date].mins += num(s.minutes);
    dayMap[s.date].c += 1;
  }
  const byDay = Object.values(dayMap).sort((a, b) => a.d.localeCompare(b.d));
  const monthTotal = [{ c: mRows.length, mins: mRows.reduce((s, r) => s + num(r.minutes), 0) }];
  const monthByCat = catAgg(mRows);
  const years = [...new Set(valid.map((x) => String(x.date).slice(0, 4)))].sort().reverse();

  return { year, month, byMonth, total, byCat, byDay, monthTotal, monthByCat, years };
});

/* ---- 回收站 ---- */
on('GET', '/recycle', () => {
  const purged = purgeExpiredRecycle();
  const db = load();
  const now = Date.now();
  const list = (T('recycle') || []).slice().sort((a, b) => b.id - a.id).map((r) => {
    const g = RECYCLE_GROUP[r.entity] || { group: 'other', at: '未知位置' };
    const ageDays = Math.floor((now - (Date.parse(r.deleted_at) || now)) / 86400e3);
    let payload = {};
    try { payload = JSON.parse(r.payload || '{}'); } catch { /* 忽略 */ }
    return {
      id: r.id, entity: r.entity, entity_id: r.entity_id, title: r.title,
      deleted_at: r.deleted_at, group: g.group, location: g.at,
      daysLeft: Math.max(0, RECYCLE_KEEP_DAYS - ageDays),
      size: new Blob([r.payload || '']).size,
      fileSize: num(payload.size),
      fileName: payload.name || payload.title || '',
    };
  });
  const counts = { all: list.length };
  for (const x of list) counts[x.group] = (counts[x.group] || 0) + 1;
  return { list, counts, keepDays: RECYCLE_KEEP_DAYS, purged };
});
on('POST', '/recycle/restore', ({ body }) => {
  const db = load();
  const ids = body?.all ? (T('recycle') || []).map((x) => x.id) : (body?.ids || []).map(Number).filter(Boolean);
  let n = 0;
  for (const id of ids) {
    const i = (T('recycle') || []).findIndex((r) => r.id === id);
    if (i < 0) continue;
    const r = T('recycle')[i];
    const row = (db[r.entity] || []).find((x) => String(x.id) === String(r.entity_id));
    /* 【还原必须核对「是不是同一条」】
       光按 entity_id 找行是不够的：如果那行已被物理删除（彻底删除 / 导入覆盖 /
       云同步合并），id 可能被新记录复用，直接把 deleted_at 置空就成了
       「还原出一条不相干的新数据」。所以比对删除时间戳，对不上就按 payload 插一条新的。 */
    if (row) {
      const same = String(row.deleted_at || '') === String(r.deleted_at || '');
      if (same) row.deleted_at = null;
      else {
        const snap = safeJSON(r.payload, null);
        if (snap && typeof snap === 'object') {
          const nid = nextFreeId(db, r.entity);
          db[r.entity] = db[r.entity] || [];
          db[r.entity].push({ ...snap, id: nid, deleted_at: null, updated_at: nowISO() });
        } else {
          row.deleted_at = null;   /* 没快照只能就地复活，总比什么都不做强 */
        }
      }
    } else {
      const snap = safeJSON(r.payload, null);
      if (snap && typeof snap === 'object') {
        const nid = nextFreeId(db, r.entity);
        db[r.entity] = db[r.entity] || [];
        db[r.entity].push({ ...snap, id: nid, deleted_at: null, updated_at: nowISO() });
      }
    }
    if (r.entity === 'attendance_tables') {
      for (const k of T('attendance_rows') || []) if (String(k.table_id) === String(r.entity_id)) k.deleted_at = null;
    }
    T('recycle').splice(i, 1);
    n += 1;
  }
  save();
  return { restored: n };
});
on('POST', '/recycle/purge', ({ body }) => {
  const db = load();
  let rows;
  if (body?.all) rows = (T('recycle') || []).slice();
  else if (body?.olderThan) {
    const cutoff = new Date(Date.now() - Number(body.olderThan) * 86400e3).toISOString();
    rows = (T('recycle') || []).filter((r) => r.deleted_at < cutoff);
  } else {
    const ids = (body?.ids || []).map(Number);
    rows = (T('recycle') || []).filter((r) => ids.includes(r.id));
  }
  for (const r of rows) {
    const arr = db[r.entity] || [];
    const i = arr.findIndex((x) => String(x.id) === String(r.entity_id));
    if (i >= 0) arr.splice(i, 1);
    if (r.entity === 'attendance_tables') {
      db.attendance_rows = (db.attendance_rows || []).filter((k) => String(k.table_id) !== String(r.entity_id));
    }
    db.recycle = (db.recycle || []).filter((x) => x.id !== r.id);
  }
  save();
  const undo = rows.map((r) => ({ entity: r.entity, entity_id: r.entity_id, title: r.title, payload: r.payload, deleted_at: r.deleted_at }));
  return { purged: rows.length, undo };
});
on('POST', '/recycle/undo', ({ body }) => {
  const db = load();
  const items = Array.isArray(body?.items) ? body.items : [];
  let back = 0;
  for (const it of items) {
    if (!it?.entity || !it?.entity_id) continue;
    try {
      const row = safeJSON(it.payload, {});
      db[it.entity] = db[it.entity] || [];
      const ex = db[it.entity].find((x) => String(x.id) === String(it.entity_id));
      if (ex) ex.deleted_at = it.deleted_at || nowISO();
      else { row.deleted_at = it.deleted_at || nowISO(); db[it.entity].push(row); }
      const dup = (T('recycle') || []).some((r) => r.entity === it.entity && String(r.entity_id) === String(it.entity_id) && r.deleted_at === (it.deleted_at || ''));
      if (!dup) {
        db.recycle = db.recycle || [];
        const id = T('recycle').reduce((mx, r) => Math.max(mx, num(r.id)), 0) + 1;
        T('recycle').push({
          id, entity: it.entity, entity_id: Number(it.entity_id),
          title: String(it.title || ''), payload: it.payload || '{}', deleted_at: it.deleted_at || nowISO(),
        });
      }
      back += 1;
    } catch { /* 单条失败不影响其它 */ }
  }
  save();
  return { restored: back };
});

/* ---- 考勤表 ---- */
on('GET', '/attendance/stats', ({ query }) => {
  const grade = String(query.grade || '');
  const year = String(query.year || String(new Date().getFullYear()));
  if (!/^\d{4}$/.test(year)) fail(400, '年份不对');
  if (!grade) fail(400, '要指定年级');
  return attMonthlyStats(grade, year);
});
on('GET', '/attendance', ({ query }) => attTablesList(query));
on('GET', '/attendance/:id', ({ params }) => attTableDetail(params.id));
on('POST', '/attendance', ({ body }) => {
  const db = load();
  db.attendance_tables = db.attendance_tables || [];
  const sheetType = attendanceType(body?.sheet_type, body?.kind);
  const cols = body?.columns || defaultCols(sheetType);
  const month = body?.month || String(body?.sheet_date || todayStr()).slice(0, 7);
  const dateValue = String(body?.sheet_date || '');
  const meta = {
    periods: body?.periods || '',
    year: dateValue.slice(0, 4) || String(new Date().getFullYear()),
    weekday: body?.weekday || '',
    ...(body?.meta || {}),
    ...(dateValue ? { day_key: attendanceDayKey(dateValue, String(body?.grade || '').trim(), sheetType) } : {}),
  };
  const id = T('attendance_tables').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const grade = String(body?.grade || '').trim();
  if (!grade) fail(400, '请先创建年级');
  const existing = dateValue && T('attendance_tables').find((table) => !table.deleted_at
    && String(table.grade || '') === grade
    && String(table.sheet_date || '') === dateValue
    && tableTypeOf(table) === sheetType);
  if (existing) {
    return { ...existing, columns: attCols(existing), meta: safeJSON(existing.meta, {}) };
  }
  const row = {
    id, kind: sheetType, name: body?.name || '新建考勤表', month,
    columns: JSON.stringify(cols), meta: JSON.stringify(meta),
    grade, sheet_type: sheetType,
    sheet_date: body?.sheet_date || '', weekday: body?.weekday || '',
    periods: body?.periods || '', subject: body?.subject || '',
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  };
  T('attendance_tables').push(row);
  save();
  return row;
});
on('PATCH', '/attendance/:id', ({ params, body }) => {
  const t = byId('attendance_tables', params.id);
  if (!t) fail(404, '考勤表不存在');
  if (body?.expected_updated_at !== undefined
    && String(t.updated_at || '') !== String(body.expected_updated_at || '')) {
    fail(409, 'WB_ATTENDANCE_CONFLICT: 表头已被另一台设备修改');
  }
  /* 哪些字段的内容真的变了？只看"传没传"会把「保存时顺手带上 columns」
     当成改表头，确认完点个保存就跳成待确认。 */
  const before = { ...t };
  for (const k of ['name', 'month', 'kind', 'grade', 'sheet_date', 'weekday', 'periods', 'sheet_type', 'subject']) {
    if (k in (body || {})) t[k] = body[k];
  }
  if ('sheet_type' in (body || {})) {
    const normalized = attendanceType(body.sheet_type, body.kind);
    t.sheet_type = normalized;
    t.kind = normalized;
  }
  if (body?.columns) t.columns = JSON.stringify(body.columns);
  if (body?.meta) t.meta = JSON.stringify(body.meta);
  /* 确认过又改了表头（日期/节次/列），状态回「已修改·待确认」 */
  if (t.confirmed_at && !body?.migration) {
    const same = (k) => {
      if (k === 'columns') return JSON.stringify(attCols(before)) === JSON.stringify(attCols(t));
      return String(before[k] ?? '') === String(t[k] ?? '');
    };
    if (['columns', 'sheet_date', 'weekday', 'periods', 'grade', 'name'].some((k) => k in (body || {}) && !same(k))) {
      t.confirm_dirty = 1;
    }
  }
  t.updated_at = nowISO();
  save();
  return t;
});
/* 确认生成：点一下才算正式生效（PRD FR-TABLE-4）。
   确认之后仍然可以改，改完再点一次「重新确认」覆盖（FR-TABLE-5）。 */
const validWorkspaceSnapshot = record => record && /^\d+$/.test(String(record.period)) && Array.isArray(record.rows);
const isChildWorkspaceConfirmation = body => validWorkspaceSnapshot(body?.workspace_result)
  && ['class','research','leave'].includes(body.workspace_result.type);

function workspaceConfirmation(meta, body) {
  const snapshot = body?.workspace_snapshot;
  const result = body?.workspace_result;
  let next = meta;
  if (validWorkspaceSnapshot(snapshot)) {
    next = { ...next, workspace_confirmed: { ...next.workspace_confirmed, [String(snapshot.period)]: snapshot.rows } };
  }
  if (validWorkspaceSnapshot(result) && ['seat','class','research','leave'].includes(result.type)) {
    const sheets = safeJSON(next.workspace_results, {});
    next = { ...next, workspace_results: { ...sheets, [result.type]: {
      ...sheets[result.type], [String(result.period)]: { rows: result.rows },
    } } };
  }
  return next;
}
on('POST', '/attendance/:id/confirm', ({ params, body }) => {
  const t = byId('attendance_tables', params.id);
  if (!t) fail(404, '考勤表不存在');
  if (body?.expected_updated_at !== undefined && String(t.updated_at || '') !== String(body.expected_updated_at || '')) {
    fail(409, 'WB_ATTENDANCE_CONFLICT: 表头已被另一台设备修改');
  }
  const meta = workspaceConfirmation(safeJSON(t.meta, {}), body);
  if (isChildWorkspaceConfirmation(body)) {
    t.meta = JSON.stringify(meta);
    t.updated_at = nowISO();
    save();
    return t;
  }
  /* 留痕：确认过几次、每次是不是在改完以后重认的。
     老师最常问的就是「这张表什么时候认的、认完又动没动」，
     以前只有最新一个时间戳，问起来只能靠回忆。 */
  const audit = Array.isArray(meta.audit) ? meta.audit.slice(-19) : [];
  audit.push({ at: nowISO(), action: t.confirmed_at ? 'reconfirm' : 'confirm', dirty: num(t.confirm_dirty) ? 1 : 0 });
  t.confirmed_at = nowISO();
  t.confirm_dirty = 0;
  t.meta = JSON.stringify({ ...meta, audit });
  t.updated_at = nowISO();
  save();
  return t;
});
on('POST', '/attendance/:id/rows', ({ params, body }) => {
  const t = byId('attendance_tables', params.id);
  if (!t) fail(404, '考勤表不存在');
  const db = load();
  db.attendance_rows = db.attendance_rows || [];
  const list = Array.isArray(body?.rows) ? body.rows : [body];
  const ids = [];
  /* Optimistic concurrency: verify every row version before changing any row.
     This makes the local save atomic and prevents one device from silently
     overwriting another device's newer value. */
  for (const row of list) {
    if (!row?.id || row.expected_updated_at === undefined) continue;
    const currentRow = T('attendance_rows').find((item) => (
      String(item.id) === String(row.id)
      && String(item.table_id) === String(t.id)
      && !item.deleted_at
    ));
    if (!currentRow) fail(409, `WB_ATTENDANCE_CONFLICT: 第${ids.length + 1}行已被另一台设备删除`);
    if (String(currentRow.updated_at || '') !== String(row.expected_updated_at || '')) {
      fail(409, 'WB_ATTENDANCE_CONFLICT: 这张考勤表已被另一台设备修改');
    }
  }
  /* 【快照，不能边算边看】
     T('attendance_rows') 是 load() 里的活数组，循环里 push 之后
     再 reduce 求最大 id，每一行算出来都是「当前最大值 + 1」，
     于是整批插入的行 id 全部撞在一起（例如 1,2,3… 后面全是 46）。
     表现是：新建一张 46 人的表，界面上 46 行名字全变成第 1 个人的名字；
     再保存一次，满表都是「样例丙丑」。
     所以最大 sort 和最大 id 都先取成数字快照，循环里只做自增。 */
  let sort = (T('attendance_rows').filter((r) => String(r.table_id) === String(t.id)).reduce((mx, r) => Math.max(mx, num(r.sort)), 0));
  let maxId = T('attendance_rows').reduce((mx, r) => Math.max(mx, num(r.id)), 0);
  for (const row of list) {
    if (!row) continue;
    if (row.id) {
      const ex = T('attendance_rows').find((r) => String(r.id) === String(row.id) && String(r.table_id) === String(t.id));
      if (ex) {
        ex.data = JSON.stringify(row.data || {});
        ex.teacher = row.teacher || '';
        ex.subject = String(row.subject ?? '');
        ex.updated_at = nowISO();
        ids.push(ex.id);
      } else {
        /* 这一行在别的设备上被删了。这里必须占一个 null 位，
           否则返回的 ids 和前端提交的 rows 下标就错位了 ——
           前端按位置回填 id，一错位后面每行都挂着别人的 id。 */
        ids.push(null);
      }
    } else {
      sort += 1;
      maxId += 1;
      const id = maxId;
      T('attendance_rows').push({
        id, table_id: t.id, teacher: row.teacher || '', subject: String(row.subject ?? ''),
        data: JSON.stringify(row.data || {}), sort,
        created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
      });
      ids.push(id);
    }
  }
  /* 保存过行之后，如果这张表确认过，标记「已修改·待重新确认」 */
  /* 确认过的表又被改动 → 回到「已修改·待确认」。
     前端改过格子会带 dirty:true；只点了一次保存（没动任何格子）带 dirty:false，
     这时不该把状态弄脏 —— 否则「确认完随手点个保存」就显示成待确认，很吓人。 */
  if (t.confirmed_at && body?.dirty !== false) t.confirm_dirty = 1;
  t.updated_at = nowISO();
  save();
  return { ids };
});
on('POST', '/attendance/:id/import', ({ params, body }) => {
  const t = byId('attendance_tables', params.id);
  if (!t) fail(404, '考勤表不存在');
  const text = String(body?.text || '');
  const grid = body?.grid || parseClipboardTable(text);
  const columns = Array.isArray(body?.columns) && body.columns.length ? body.columns : attCols(t);
  const db = load();
  db.attendance_rows = db.attendance_rows || [];
  let added = 0;
  let sort = T('attendance_rows').filter((r) => String(r.table_id) === String(t.id)).reduce((mx, r) => Math.max(mx, num(r.sort)), 0);
  const header = grid[0] || [];
  const isHeader = header.some((h) => /日期|姓名|老师|星期|签到|时间|状态|备注/.test(String(h)));
  const bodyRows = isHeader ? grid.slice(1) : grid;
  const mapName = isHeader ? header.findIndex((h) => /姓名|老师|教师/.test(String(h))) : 0;
  /* 同上：id 要先取快照，否则整批插入的行 id 会撞在一起 */
  let maxRowId = T('attendance_rows').reduce((mx, r) => Math.max(mx, num(r.id)), 0);
  for (const line of bodyRows) {
    if (!line.length || line.every((c) => !String(c).trim())) continue;
    const teacher = String(line[mapName] ?? line[0] ?? '').trim();
    if (!teacher) continue;
    const data = {};
    if (isHeader) {
      columns.forEach((c) => {
        const idx = header.findIndex((h) => String(h).replace(/\s/g, '') === c.label.replace(/\s/g, ''));
        if (idx >= 0) data[c.key] = String(line[idx] ?? '').trim();
      });
    } else {
      columns.forEach((c, i) => { if (i + 1 < line.length) data[c.key] = String(line[i + 1]).trim(); });
    }
    sort += 1;
    maxRowId += 1;
    const id = maxRowId;
    T('attendance_rows').push({ id, table_id: t.id, teacher, subject: '', data: JSON.stringify(data), sort, created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
    added += 1;
  }
  save();
  return { added, detected_header: isHeader, columns };
});
/* 统计：云端模式下详情来自 Supabase，本地模式下来自本地库。
   先在这里把详情取好再交给 attStats，算法只有一份。 */
on('GET', '/attendance/:id/stats', async ({ params }) => {
  if (await cloudReady()) {
    const d = await cloudAttendanceDetail(params.id);
    if (d) return attStats(params.id, d);
  }
  return attStats(params.id);
});
/* 单文件上限：1.5MB。放在最前面，因为它被 /attendance/:id/photos 和 /upload 两处用，
   而 const 不像函数声明那样会提升 —— 顺序一错就是 ReferenceError。 */
const ATT_MAX = 1.5 * 1024 * 1024;

/* 【文件有多大：不能直接读 .length】
   FormData 传过来的 f.data 是 ArrayBuffer（见 core.js 的 formDataToObject：
   `data: await v.arrayBuffer()`）。ArrayBuffer 没有 length 属性，
   读出来是 undefined —— 而 `undefined > 1.5MB` 永远是 false，
   于是**大小上限一次都没生效过**。原来那条 12MB/1.5MB 判断形同虚设，
   只是没人传过大文件所以没暴露。现在云端要按大小卡 413，必须算准。
   三种形态都兜住：ArrayBuffer / TypedArray / Blob，字符串按 UTF-8 估。 */
function byteLen(data) {
  if (data == null) return 0;
  if (typeof data === 'string') return new TextEncoder().encode(data).length;
  if (typeof data.byteLength === 'number') return data.byteLength;   // ArrayBuffer / TypedArray / Blob
  if (typeof data.size === 'number') return data.size;                // Blob
  if (typeof data.length === 'number') return data.length;            // 数组兜底
  return 0;
}

/* 报错文案要说清三件事：哪个文件、多大、怎么办。只说「文件太大」等于没说。
   【为什么本地和云端用同一个数】
   localStorage 总共才 5MB，所以本地必须卡在 1.5MB；
   云端其实能存更大，但要是本地 1.5、云端 12，就会出现
   「家里电脑传不上、学校电脑传得上」—— 这种"看设备下菜"的毛病最难解释。 */
function checkAttachSize(name, bytes) {
  if (bytes <= ATT_MAX) return;
  fail(400, `「${name}」有 ${(bytes / 1024 / 1024).toFixed(1)}MB，超过 1.5MB 上限。`
    + '压缩一下再传：Excel 可以「另存为」去掉多余工作表；图片可以先在相册里裁小。');
}

/* 两个照片接口都是 attachments 的视图。云端模式下由 cloudRoute 接住
   （见那边 /attendance/:id/photos 分支），这里只在「未登录 / 离线」时跑。
   所以这里的实现只管本地那一份，不再需要判断云端表存不存在。 */
on('GET', '/attendance/:id/photos', async ({ params }) => {
  if (!byId('attendance_tables', params.id)) {
    /* 云端模式下本地确实没有这张表 —— 那不是"表不存在"，
       而是"这次请求走了本地兜底"。返回空列表，让界面显示"还没传照片"，
       比甩一个红字"表不存在"要好：照片可能确实在云上，只是这次没连上。 */
    const onCloud = await cloudReady();
    if (onCloud) return [];
    fail(404, '表不存在');
  }
  return (load().attachments || [])
    .filter((a) => !a.deleted_at && a.owner_type === 'attendance' && String(a.owner_id) === String(params.id))
    /* 和 /attachments 一样：考勤走两段式，列表不带正文 */
    .map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size, created_at: a.created_at, url: '' }));
});
on('POST', '/attendance/:id/photos', async ({ params, body }) => {
  const files = body?.files || [];
  if (!files.length) fail(400, '没有收到图片');
  /* 校验先全跑一遍再写，理由同 /upload */
  for (const f of files) {
    if (!/^image\//i.test(f.mime || '')) fail(400, '只能是图片（jpg / png / heic）');
    checkAttachSize(f.filename, byteLen(f.data));
  }
  const exists = byId('attendance_tables', params.id);
  if (!exists && await cloudReady()) {
    /* 表在云上，照片也该进云 —— 交给云端分支（cloudRoute 里那条 POST）。
       这里 return null 让 handle 继续往下走会再次进到这个本地函数，形成死循环，
       所以直接抛一个能看懂的错。正常情况下不会走到这：cloudRoute 已经拦下了。 */
    fail(502, '这张表在云端，照片也要存云端，但这次没连上。检查一下网络再传。');
  }
  const saved = [];
  for (const f of files) {
    const url = await blobToDataURL(f.data, f.mime);
    const id = saveAttachment('attendance', params.id, f.filename, f.mime, byteLen(f.data), url);
    saved.push({ id, url, name: f.filename, mime: f.mime, size: byteLen(f.data) });
  }
  return saved;
});

/* ---- 上传识别 ---- */
on('POST', '/students/detect', ({ body }) => detectStudents(body));
on('POST', '/attendance/detect', async ({ body }) => detectAttendanceSheet(body, await cloudReady()));
on('POST', '/attendance/commit', ({ body }) => commitAttendanceSheet(body));

/* 学生名单识别：读 CSV / 文本，抽姓名 + 年级 + 班级 + 学号。
   静态版不能解析 .xlsx 二进制（需要额外解压库），所以提示用户另存为 CSV。 */
function detectStudents(body) {
  /* core.js 的 formDataToObject 给的是扁平 { files, fields }，
     早先这里写成 body.multipart.files，于是永远取不到文件，
     一律报「没有收到文件」—— 用户的体验就是「点了导入没反应」。 */
  const mp = body?.multipart || body || {};
  const file = (mp.files || []).find((f) => f.field === 'file' || f.field === 'files') || (mp.files || [])[0];
  if (!file) fail(400, '没有收到文件');
  const text = decodeBytes(file.data);
  if (/\.xlsx?m?$/i.test(file.filename || '')) {
    fail(400, '这是 Excel 文件，浏览器里打不开它。请在 Excel / WPS 里「另存为 → CSV」，再把 CSV 拖进来');
  }
  const grid = parseDelimited(text);
  if (!grid.length) fail(400, '文件是空的');
  const HEAD_NAME = /^(姓名|名字|学生|学生姓名|name)$/i;
  const HEAD_GRADE = /^(年级|级部|grade)$/i;
  const HEAD_CLASS = /^(班级|班|class)$/i;
  const HEAD_NO = /^(学号|序号|编号|no|number)$/i;
  let headRow = -1; let cols = {};
  for (let i = 0; i < Math.min(5, grid.length); i += 1) {
    const cells = grid[i].map((c) => String(c ?? '').trim());
    const hit = {};
    cells.forEach((c, j) => {
      if (HEAD_NAME.test(c)) hit.name = j;
      else if (HEAD_GRADE.test(c)) hit.grade = j;
      else if (HEAD_CLASS.test(c)) hit.class = j;
      else if (HEAD_NO.test(c)) hit.no = j;
    });
    if (hit.name !== undefined) { headRow = i; cols = hit; break; }
  }
  if (headRow < 0) { headRow = -1; cols = { name: 0 }; }
  const out = [];
  for (let i = headRow + 1; i < grid.length; i += 1) {
    const r = grid[i];
    const name = String(r[cols.name] ?? '').trim();
    if (!name) continue;
    if (/^(合计|小计|总计|备注|说明)$/.test(name) || name.length > 20) continue;
    out.push({
      name,
      grade: cols.grade !== undefined ? String(r[cols.grade] ?? '').trim() : '',
      class_name: cols.class !== undefined ? String(r[cols.class] ?? '').trim() : '',
      no: cols.no !== undefined ? Number(String(r[cols.no] ?? '').replace(/\D/g, '')) || (out.length + 1) : out.length + 1,
    });
  }
  if (!out.length) fail(400, '这个文件里没找到姓名列，确认一下表头是不是写着「姓名」');
  const exist = new Set(rowsOf('students').map((x) => `${x.grade}|${x.class_name}|${x.name}`));
  return {
    ok: true, filename: file.filename, sheet: 'CSV', sheets: ['CSV'],
    hasHeader: headRow >= 0,
    rows: out.slice(0, 500), total: out.length,
    dup: out.filter((r) => exist.has(`${r.grade}|${r.class_name}|${r.name}`)).length,
    grades: [...new Set(out.map((r) => r.grade).filter(Boolean))],
    classes: [...new Set(out.map((r) => r.class_name).filter(Boolean))],
  };
}

/* 考勤表识别：同样只支持 CSV / 文本。第一行是表头，第一列是姓名。
   useCloud=true 时，跟教师名册的比对改读云端 ——
   否则云端模式下本地 teachers 是空的，"和名册对上几个"永远显示 0，
   用户会以为导入的人一个都没认出来。 */
async function detectAttendanceSheet(body, useCloud = false) {
  /* core.js 的 formDataToObject 给的是扁平 { files, fields }，
     早先这里写成 body.multipart.files，于是永远取不到文件，
     一律报「没有收到文件」—— 用户的体验就是「点了导入没反应」。 */
  const mp = body?.multipart || body || {};
  const file = (mp.files || []).find((f) => f.field === 'file' || f.field === 'files') || (mp.files || [])[0];
  if (!file) fail(400, '没有收到文件');
  const text = decodeBytes(file.data);
  const grid = parseDelimited(text).filter((r) => r && r.some((c) => String(c ?? '').trim()));
  if (!grid.length) return { ok: false, reason: '文件是空的', filename: file.filename, sheets: [] };
  const header = grid[0].map((c) => String(c ?? '').trim());
  const nameIdx = header.findIndex((h) => /姓名|名字|老师|教师/.test(h));
  if (nameIdx < 0) return { ok: false, reason: '第一行没找到「姓名」列', filename: file.filename, sheets: ['CSV'] };
  const columns = [
    { key: 'k_上课', label: '上课', type: 'check', w: 62 },
    { key: 'k_坐班', label: '坐班', type: 'check', w: 62 },
    { key: 'k_听课', label: '听课', type: 'check', w: 62 },
    { key: 'k_教研', label: '教研', type: 'check', w: 62 },
    { key: 'k_请假', label: '请假', type: 'check', w: 62 },
    { key: 'k_remark', label: '备注', type: 'text', w: 130 },
  ];
  const rows = [];
  for (let i = 1; i < grid.length; i += 1) {
    const teacher = String(grid[i][nameIdx] ?? '').trim();
    if (!teacher) continue;
    const data = {};
    columns.forEach((c) => {
      const idx = header.findIndex((h) => h === c.label);
      if (idx >= 0) {
        const v = String(grid[i][idx] ?? '').trim();
        if (c.type === 'check') { if (/[√✓1是]/.test(v)) data[c.key] = '1'; else if (/[×✗0否]/.test(v)) data[c.key] = '0'; }
        else if (v) data[c.key] = v;
      }
    });
    rows.push({ teacher, subject: '', data });
  }
  if (!rows.length) return { ok: false, reason: '表里没有姓名数据', filename: file.filename, sheets: ['CSV'] };
  /* teachers（教师名册）这张表还没上云，所以 useCloud 时读不到人。
     这不影响导入本身 —— 名册比对只是"顺手提醒有没有漏人"，
     比对不上就不显示这一栏，比给个错的 0/0 更诚实。 */
  let roster = rowsOf('teachers');
  if (useCloud) roster = [];
  const rosterNames = new Set(roster.map((r) => r.name));
  const sheetNames = new Set(rows.map((r) => r.teacher));
  return {
    ok: true, filename: file.filename, sheet: 'CSV', sheets: ['CSV'],
    detected: { grade: '', columns }, columns, rows,
    roster: {
      known: roster.length,
      matched: rows.filter((r) => rosterNames.has(r.teacher)).length,
      missing: roster.filter((r) => !sheetNames.has(r.name)).map((r) => r.name),
      extra: rows.filter((r) => !rosterNames.has(r.teacher)).map((r) => r.teacher),
    },
  };
}

function commitAttendanceSheet(body) {
  const incomingRows = Array.isArray(body?.rows) ? body.rows : [];
  const rows = dedupeAttendanceRows(incomingRows).rows;
  if (!rows.length) fail(400, '没有可导入的数据');
  const db = load();
  db.attendance_tables = db.attendance_tables || [];
  db.attendance_rows = db.attendance_rows || [];
  const sheetType = attendanceType(body?.sheet_type, body?.kind);
  const grade = String(body?.grade || '').trim();
  if (!grade) fail(400, '请先创建年级');
  const year = body?.year || String(new Date().getFullYear());
  const month = String(body?.month || '').padStart(2, '0') || pad2(new Date().getMonth() + 1);
  const day = String(body?.day || '').padStart(2, '0') || pad2(new Date().getDate());
  const dateStr = body?.sheet_date || `${year}-${month}-${day}`;
  const periods = String(body?.periods || '');
  const typeName = sheetType === 'research' ? '老师教研签到表' : sheetType === 'class' ? '老师上课检查表' : '老师坐班表';
  const name = String(body?.name || '').trim() || `${year}年${grade}${typeName}`;
  const columns = Array.isArray(body?.columns) && body.columns.length ? body.columns : defaultCols(sheetType);
  const meta = {
    periods, year, weekday: body?.weekday || '', source: body?.source || 'upload',
    filename: body?.filename || '', imported_at: nowISO(), imported_rows: rows.length,
    day_key: attendanceDayKey(dateStr, grade, sheetType),
  };

  let tableId = Number(body?.table_id) || 0;
  if (!tableId) {
    const existing = T('attendance_tables').find((table) => !table.deleted_at
      && String(table.grade || '') === grade
      && String(table.sheet_date || '') === dateStr
      && tableTypeOf(table) === sheetType);
    if (existing) tableId = Number(existing.id) || 0;
  }
  let sortBase = 0;
  if (tableId) {
    const t = byId('attendance_tables', tableId);
    if (!t) fail(404, '目标表不存在');
    const exist = T('attendance_rows').filter((r) => !r.deleted_at && String(r.table_id) === String(tableId));
    const byName = new Map(exist.map((r) => [`${String(r.teacher || '').trim()}\u0000${String(r.subject || '').trim()}`, r]));
    let updated = 0; let added = 0;
    let sort = exist.reduce((mx, r) => Math.max(mx, num(r.sort)), 0);
    let maxRowId2 = T('attendance_rows').reduce((mx, r) => Math.max(mx, num(r.id)), 0);
    for (const row of rows) {
      const nm = String(row.teacher || '').trim();
      if (!nm) continue;
      const old = byName.get(`${nm}\u0000${String(row.subject || '').trim()}`);
      if (old) {
        const merged = { ...safeJSON(old.data, {}), ...(row.data || {}) };
        old.data = JSON.stringify(merged);
        old.subject = String(row.subject || old.subject || '');
        old.updated_at = nowISO();
        updated += 1;
      } else {
        sort += 1;
        maxRowId2 += 1;
        const id = maxRowId2;
        T('attendance_rows').push({ id, table_id: tableId, teacher: nm, subject: String(row.subject || ''), data: JSON.stringify(row.data || {}), sort, created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
        added += 1;
      }
    }
    t.columns = JSON.stringify(columns);
    t.meta = JSON.stringify(meta);
    t.updated_at = nowISO();
    save();
    return { table_id: tableId, added, updated, merged: true };
  }

  tableId = T('attendance_tables').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('attendance_tables').push({
    id: tableId, kind: sheetType, name, month: `${year}-${month}`,
    columns: JSON.stringify(columns), meta: JSON.stringify(meta), grade, sheet_type: sheetType,
    sheet_date: dateStr, weekday: body?.weekday || '', periods, subject: body?.subject || '',
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  });
  db.teachers = db.teachers || [];
  const inRoster = new Set(T('teachers').filter((x) => !x.deleted_at && x.grade === grade).map((x) => {
    return `${x.name}\u0000${String(x.subject || '').trim()}`;
  }));
  let tSort = T('teachers').filter((x) => x.grade === grade).reduce((mx, x) => Math.max(mx, num(x.sort)), 0);
  const tSort0 = tSort;
  /* 插入循环里的两个 id 也先取快照，理由同 /teachers：活数组边 push 边取最大会撞号 */
  let maxRowId3 = T('attendance_rows').reduce((mx, r) => Math.max(mx, num(r.id)), 0);
  let maxTid = T('teachers').reduce((mx, x) => Math.max(mx, num(x.id)), 0);
  for (const row of rows) {
    const nm = String(row.teacher || '').trim();
    if (!nm) continue;
    sortBase += 1;
    maxRowId3 += 1;
    const id = maxRowId3;
    T('attendance_rows').push({ id, table_id: tableId, teacher: nm, subject: String(row.subject || ''), data: JSON.stringify(row.data || {}), sort: sortBase, created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
    /* Class sheets may legitimately contain temporary / cross-grade teachers.
       A class import must never promote them into the permanent roster. */
    const nmSubject = `${nm}\u0000${String(row.subject || '').trim()}`;
    if (sheetType !== 'class' && !inRoster.has(nmSubject) && String(row.subject || '').trim()) {
      inRoster.add(nmSubject);
      tSort += 1;
      maxTid += 1;
      const tid = maxTid;
      T('teachers').push({ id: tid, grade, name: nm, subject: String(row.subject || ''), sort: tSort, active: 1, created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
    }
  }
  save();
  return { table_id: tableId, added: rows.length, updated: 0, merged: false, roster_added: tSort - tSort0 };
}

/* ---- 课时汇总 ---- */
on('GET', '/lessons/summary', ({ query }) => {
  const month = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : cnDate().slice(0, 7);
  const rows = rowsOf('lessons')
    .filter((r) => String(r.date || '').startsWith(month))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || num(a.period_no) - num(b.period_no));
  return lessonSummaryPayload(month, rows);
});
on('POST', '/lessons/settle', ({ body }) => {
  const month = String(body?.month || '');
  const name = String(body?.name || '').trim();
  const direction = body?.direction === 'in' ? 'in' : 'out';
  const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
  if (!/^\d{4}-\d{2}$/.test(month)) fail(400, '月份格式不对');
  if (!name && !ids.length) fail(400, '缺少结算对象');
  const targetType = direction === 'out' ? '替他人上' : '他人替我上';
  const now = nowISO();
  let n = 0;
  for (const r of rowsOf('lessons')) {
    if (r.sub_type !== targetType || r.settled_at) continue;
    const hit = ids.length
      ? ids.includes(Number(r.id))
      : (String(r.date || '').startsWith(month + '-') && (String(r.peer_name || '') === name || String(r.orig_teacher || '') === name));
    if (!hit) continue;
    r.settled_at = now;
    r.settle_key = (name || '') + '|' + month;
    r.updated_at = now;
    n += 1;
  }
  save();
  return { settled: n, name, month, direction, scope: ids.length ? 'ids' : 'month' };
});
on('POST', '/lessons/unsettle', ({ body }) => {
  const month = String(body?.month || '');
  const name = String(body?.name || '').trim();
  const direction = body?.direction === 'in' ? 'in' : 'out';
  const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
  const targetType = direction === 'out' ? '替他人上' : '他人替我上';
  let n = 0;
  for (const r of rowsOf('lessons')) {
    if (r.sub_type !== targetType || !r.settled_at) continue;
    const hit = ids.length
      ? ids.includes(Number(r.id))
      : (String(r.date || '').startsWith(month + '-') && (String(r.peer_name || '') === name || String(r.orig_teacher || '') === name));
    if (!hit) continue;
    r.settled_at = null;
    r.settle_key = '';
    r.updated_at = nowISO();
    n += 1;
  }
  save();
  return { unsettled: n, scope: ids.length ? 'ids' : 'month' };
});
on('GET', '/lessons/statement', ({ query }) => {
  const month = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : cnDate().slice(0, 7);
  const rows = rowsOf('lessons').filter((r) => String(r.date || '').startsWith(month))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || num(a.period_no) - num(b.period_no));
  const price = Number(currentUser().settings?.lesson?.pricePerHour) || 30;
  const summary = buildLessonSummary(rows, price);
  return { month, price, summary, rows };
});

/* ---- 监考 ---- */
on('GET', '/invig/rules', () => ({ rules: getInvigRules(), defaults: DEFAULT_INVIG_RULES }));
on('PATCH', '/invig/rules', ({ body }) => {
  const u = currentUser();
  const cur = getInvigRules();
  const next = {
    mode: body?.mode === '时长' ? '时长' : body?.mode === '分钟' ? '分钟' : '场次',
    perMinute: Number(body?.perMinute ?? cur.perMinute) || 0,
    perSession: Number(body?.perSession ?? cur.perSession) || 0,
    perHour: Number(body?.perHour ?? cur.perHour) || 0,
    peerPerSession: Number(body?.peerPerSession ?? cur.peerPerSession) || 0,
    tiers: Array.isArray(body?.tiers) ? body.tiers.slice(0, 6).map((t) => ({ max: Number(t.max) || 0, amount: Number(t.amount) || 0 })) : cur.tiers,
  };
  u.settings = u.settings || {};
  u.settings.invig = next;
  saveUser(u);
  return { rules: next };
});
on('GET', '/invig/summary', async ({ query }) => {
  const month = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : cnDate().slice(0, 7);
  let sourceRows = rowsOf('invigilations');
  let source = 'local';
  const requireCloud = globalThis.location?.hostname === 'githubalong.github.io';

  /* 监考 CRUD 已走云端 invigilations 表；列表汇总也必须读取同一数据源。
     否则云端删除成功后，本地 /invig/summary 仍会把旧副本显示出来。 */
  const connected = await cloudReady();
  if (!connected && requireCloud) fail(503, '监考云端会话未就绪，请重新登录后重试');
  if (connected) {
    try {
      const cloud = await import('./cloud.js');
      sourceRows = await cloud.listRows('invigilations', { month });
      source = 'cloud';
    } catch (error) {
      /* 测试库尚未迁移该表时，沿用本地数据；其他云端错误必须明确报出，
         不能静默回退到旧数据并误报删除成功。 */
      if (requireCloud || !isCloudSchemaUnavailable(error)) throw error;
    }
  }

  const rows = sourceRows
    .filter((r) => String(r.date || '').startsWith(month))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(b.start_time || '').localeCompare(String(a.start_time || '')))
    .map(fillInvigTime);
  const rules = getInvigRules();
  return { month, summary: buildInvSummary(rows, rules), rules, rows, source };
});
on('POST', '/invig/settle', ({ body }) => {
  const month = String(body?.month || '');
  const name = String(body?.name || '').trim();
  const direction = body?.direction === 'in' ? 'in' : 'out';
  const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
  if (!name && !ids.length) fail(400, '缺少结算对象');
  const targetType = direction === 'out' ? '替他人' : '他人替我';
  const now = nowISO();
  let n = 0;
  for (const r of rowsOf('invigilations')) {
    if ((r.duty_type || 'school') !== targetType || r.settled_at) continue;
    const hit = ids.length ? ids.includes(Number(r.id))
      : (String(r.date || '').startsWith(month + '-') && (String(r.peer_name || '') === name || String(r.person || '') === name));
    if (!hit) continue;
    r.settled_at = now;
    r.settle_key = (name || '') + '|' + month;
    r.updated_at = now;
    n += 1;
  }
  save();
  return { settled: n, scope: ids.length ? 'ids' : 'month' };
});
on('POST', '/invig/unsettle', ({ body }) => {
  const month = String(body?.month || '');
  const name = String(body?.name || '').trim();
  const direction = body?.direction === 'in' ? 'in' : 'out';
  const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
  const targetType = direction === 'out' ? '替他人' : '他人替我';
  let n = 0;
  for (const r of rowsOf('invigilations')) {
    if ((r.duty_type || 'school') !== targetType || !r.settled_at) continue;
    const hit = ids.length ? ids.includes(Number(r.id))
      : (String(r.date || '').startsWith(month + '-') && (String(r.peer_name || '') === name || String(r.person || '') === name));
    if (!hit) continue;
    r.settled_at = null;
    r.settle_key = '';
    r.updated_at = nowISO();
    n += 1;
  }
  save();
  return { unsettled: n, scope: ids.length ? 'ids' : 'month' };
});
on('POST', '/invig/school-paid', ({ body }) => {
  const month = String(body?.month || '');
  const on2 = body?.paid ? 1 : 0;
  const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length && !/^\d{4}-\d{2}$/.test(month)) fail(400, '月份格式不对');
  let n = 0;
  for (const r of rowsOf('invigilations')) {
    if ((r.duty_type || 'school') !== 'school') continue;
    const hit = ids.length ? ids.includes(Number(r.id)) : String(r.date || '').startsWith(month + '-');
    if (!hit) continue;
    r.school_paid = on2;
    r.updated_at = nowISO();
    n += 1;
  }
  save();
  return { updated: n };
});

/* ---- 年级 & 教师名册 ---- */
const DEFAULT_GRADES = [];
on('GET', '/grades', () => {
  /* GET 只读取已创建的年级；不得在读取时自动创建年级或教师名单。 */
  /* gradeOff：内置年级被删除/改名后要藏起来的名字。
     内置名单不能真的从代码里删，只能「关掉」，否则刷新一下又回来了。 */
  const u = currentUser();
  const off = (u.settings?.gradeOff || []).filter(Boolean);
  const extra = (u.settings?.grades || []).filter(Boolean);
  const set = [...new Set([...DEFAULT_GRADES.filter((g) => !off.includes(g)), ...extra])];
  const counts = {};
  for (const g of set) counts[g] = rowsOf('teachers').filter((t) => t.grade === g && num(t.active) === 1).length;
  return { grades: set, builtin: DEFAULT_GRADES, counts };
});
on('POST', '/grades', ({ body }) => {
  const name = String(body?.name || '').trim();
  if (!name) fail(400, '年级名不能为空');
  if (name.length > 12) fail(400, '年级名太长');
  const u = currentUser();
  u.settings = u.settings || {};
  u.settings.grades = [...new Set([...(u.settings.grades || []), name])];
  saveUser(u);
  return { grades: [...new Set([...DEFAULT_GRADES, ...u.settings.grades])] };
});
/* 年级改名（PRD FR-GRADE-2）：名册、考勤表的归属一起迁过去 */
on('PATCH', '/grades/:name', async ({ params, body }) => {
  const old = decodeURIComponent(params.name);
  const name = String(body?.name || '').trim();
  if (!name || name.length > 12) fail(400, '年级名不能为空且不超过 12 个字');
  const u = currentUser();
  u.settings = u.settings || {};
  const off = u.settings.gradeOff = u.settings.gradeOff || [];
  const extra = u.settings.grades = u.settings.grades || [];
  const visible = [...new Set([...DEFAULT_GRADES.filter((g) => !off.includes(g)), ...extra])];
  if (!visible.includes(old)) fail(404, '没有这个年级');
  if (name !== old && visible.includes(name)) fail(400, '已经有叫这个名字的年级了');
  let cloudTables = 0;
  if (name !== old && await cloudReady()) {
    const m = await import('./cloud.js');
    cloudTables = await m.renameAttendanceGrade(old, name);
  }
  let teachers = 0;
  for (const r of rowsOf('teachers')) {
    if (r.grade === old) { r.grade = name; r.updated_at = nowISO(); teachers++; }
  }
  let tables = 0;
  for (const r of T('attendance_tables')) {
    if (r.grade === old) {
      r.grade = name;
      const meta = safeJSON(r.meta, {});
      if (r.sheet_date) meta.day_key = attendanceDayKey(r.sheet_date, name, tableTypeOf(r));
      r.meta = JSON.stringify(meta);
      r.updated_at = nowISO();
      tables++;
    }
  }
  if (name !== old) {
    u.settings.grades = [...new Set(extra.map((g) => (g === old ? name : g)).concat(extra.includes(old) ? [] : [name]))];
    if (DEFAULT_GRADES.includes(old) && !off.includes(old)) off.push(old);
  }
  saveUser(u);
  save();
  return { ok: true, migrated: { teachers, tables: tables + cloudTables } };
});
/* 年级删除（PRD FR-GRADE-3）：花名册软删；考勤表软删（回收站可找回）；
   行跟着表一起软删。删除后在年级列表里消失。 */
on('DELETE', '/grades/:name', async ({ params }) => {
  const name = decodeURIComponent(params.name);
  const u = currentUser();
  u.settings = u.settings || {};
  const off = u.settings.gradeOff = u.settings.gradeOff || [];
  const extra = u.settings.grades = u.settings.grades || [];
  const visible = [...new Set([...DEFAULT_GRADES.filter((g) => !off.includes(g)), ...extra])];
  if (!visible.includes(name)) fail(404, '没有这个年级');
  let cloudDeleted = { tables: 0, rows: 0 };
  if (await cloudReady()) {
    const m = await import('./cloud.js');
    cloudDeleted = await m.deleteAttendanceGrade(name);
  }
  let teachers = 0;
  for (const r of rowsOf('teachers')) {
    if (r.grade === name && !r.deleted_at) { r.deleted_at = nowISO(); teachers++; }
  }
  const tabIds = new Set(T('attendance_tables').filter((t) => t.grade === name).map((t) => String(t.id)));
  let tables = 0;
  for (const r of rowsOf('attendance_tables')) {
    if (r.grade === name && !r.deleted_at) { r.deleted_at = nowISO(); tables++; tabIds.add(String(r.id)); }
  }
  let attRows = 0;
  for (const r of rowsOf('attendance_rows')) {
    if (tabIds.has(String(r.table_id)) && !r.deleted_at) { r.deleted_at = nowISO(); attRows++; }
  }
  u.settings.grades = extra.filter((g) => g !== name);
  if (DEFAULT_GRADES.includes(name) && !off.includes(name)) off.push(name);
  saveUser(u);
  save();
  return {
    ok: true,
    deleted: {
      teachers,
      tables: tables + (Number(cloudDeleted.tables) || 0),
      rows: attRows + (Number(cloudDeleted.rows) || 0),
    },
  };
});

/* ============================ 学科管理 ============================ */
/* 学科不是独立的表，是老师身上的一段文本。列表 = 该年级名册里实际用到的学科。 */
on('GET', '/subjects', ({ query }) => {
  const grade = query.grade || '';
  const rows = rowsOf('teachers').filter((t) => (!grade || t.grade === grade) && num(t.active) === 1);
  const map = {};
  for (const t of rows) {
    const s = String(t.subject || '').trim();
    if (s) map[s] = (map[s] || 0) + 1;
  }
  const list = Object.entries(map)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
  return { list };
});
/* 学科改名：名册和历史考勤行里的学科文本一起迁，统计才不会断成两截 */
on('POST', '/subjects/rename', ({ body }) => {
  const grade = String(body?.grade || '');
  const from = String(body?.from || '').trim();
  const to = String(body?.to || '').trim();
  if (!grade || !from || !to) fail(400, '参数不完整');
  if (from === to) return { ok: true, teachers: 0, rows: 0 };
  let teachers = 0;
  for (const r of rowsOf('teachers')) {
    if (r.grade === grade && r.subject === from) { r.subject = to; r.updated_at = nowISO(); teachers++; }
  }
  const tabIds = new Set(T('attendance_tables').filter((t) => t.grade === grade).map((t) => String(t.id)));
  let attRows = 0;
  for (const r of rowsOf('attendance_rows')) {
    if (tabIds.has(String(r.table_id)) && r.subject === from) { r.subject = to; r.updated_at = nowISO(); attRows++; }
  }
  save();
  return { ok: true, teachers, rows: attRows };
});
/* 删除学科：还有老师引用就拒绝（PRD FR-ROSTER-5 建议的处理方式） */
on('POST', '/subjects/delete', ({ body }) => {
  const grade = String(body?.grade || '');
  const name = String(body?.name || '').trim();
  const used = rowsOf('teachers').filter((t) => t.grade === grade && t.subject === name && num(t.active) === 1).length;
  if (used) fail(400, `还有 ${used} 位老师挂着「${name}」，先把他们改到别的学科再删`);
  return { ok: true };
});

/* ============================ 考勤统计（月/年） ============================ */
/* PRD FR-STAT：按年级独立，按老师汇总；请假拆病假/事假/上午/下午/时长；
   临时老师（不在名册里 / 行上打了 __temp）单独一行，保证总数对得上三张表。 */
function emptyPerson(name, subject, temp) {
  return { name, subject: subject || '', temp: temp ? 1 : 0, classes: 0, research: 0, days: 0, borrow: '', leaves: 0, absent: 0, sick: 0, personal: 0, unknown: 0, hours: 0, am: 0, pm: 0, full: 0 };
}

function attMonthlyStats(grade, year) {
  const roster = rowsOf('teachers').filter((t) => t.grade === grade && num(t.active) === 1);
  const tabs = T('attendance_tables').filter((t) => t.grade === grade)
    .filter((t) => String(t.sheet_date || '').startsWith(year) || String(t.month || '').startsWith(year));
  return attAggregate(grade, year, roster, tabs, (t) => attTableDetail(t.id));
}

/* 统计的实际算法。跟「数据从哪来」解耦了一层，因为本地版和云端版
   取数的路径不一样（本地读 localdb，云端走 REST），但统计算法必须只有一份 ——
   两份算法迟早会算出两个不同的数，交财务的时候就说不清了。 */
function attAggregate(grade, year, roster, tabs, detailOf) {
  const rosterNames = new Set(roster.map((t) => t.name));
  const subjOf = {};
  roster.forEach((t) => { subjOf[t.name] = t.subject || ''; });
  const months = {};
  const yearMap = {};
  /* 坐班天数：按日期去重。坐班表一天可能好几张（按节次），
     直接数张数会把一个人算成三四次，交财务时对不上。 */
  const seatDaysY = new Map();
  const seatDaysM = new Map();
  const addDay = (map, key, date) => {
    if (!date) return;
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(date);
  };
  const person = (map, name, subject) => {
    if (!map[name]) map[name] = emptyPerson(name, subject, !rosterNames.has(name));
    return map[name];
  };
  for (const t of tabs) {
    const monthKey = String(t.sheet_date || t.month || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(monthKey)) continue;
    const detail = detailOf(t) || { columns: [], rows: [] };
    const type = t.sheet_type || t.kind;
    const cols = detail.columns.filter((c) => c.type === 'check');
    /* 到岗/教研/请假三类的认列方式跟纸表一致：
       坐班表里「上课」是到岗，「教研」是去教研组；教研签到表里「签到」算一次教研。 */
    const kClass = type === 'class' ? cols.filter((c) => /上课|准时|按时/.test(c.label)) : [];
    const kResearch = cols.filter((c) => (type === 'research' ? /签到|出席/ : /^教研$/).test(c.label));
    /* 缺勤只认两种：老师在格子上明确划了 ×，或者这张表已经确认过却仍然全空。
       刚建出来还没填的表不能算缺勤，否则统计一亮全是"未到"，没人敢用。 */
    const confirmed = !!t.confirmed_at;
    months[monthKey] = months[monthKey] || {};
    for (const r of detail.rows) {
      const name = String(r.teacher || '').trim();
      if (!name) continue;
      const data = r.data || {};
      const subject = subjOf[name] || r.subject || '';
      const m = person(months[monthKey], name, subject);
      const y = person(yearMap, name, subject);
      const temp = !rosterNames.has(name) || num(data.__temp) === 1;
      m.temp = y.temp = temp ? 1 : 0;
      const st = attRowState(data, detail.columns, type);
      /* 坐班天数：这张坐班表里这个人有实际记载（在岗或请假）就算来过一天。
         划了 × 和整格空白的都不算 —— 那是「没来」，不是「来过」。 */
      if (type === 'seat' && (st === 'on' || st === 'leave')) {
        const dk = String(t.sheet_date || '').slice(0, 10);
        addDay(seatDaysY, name, dk);
        addDay(seatDaysM, `${monthKey}|${name}`, dk);
      }
      /* 跨年级借调来的临时老师，记下从哪个年级借的（PRD FR-CLASS-2） */
      if (data.borrow_grade) m.borrow = y.borrow = String(data.borrow_grade);
      for (const target of [m, y]) {
        if (kClass.some((c) => data[c.key] === '1')) target.classes++;
        if (kResearch.some((c) => data[c.key] === '1')) target.research++;
        if (st === 'absent' || (confirmed && st === 'blank')) target.absent++;
        /* 请假按「状态」算，不再只看请假列有没有打勾：
           教研签到表没有请假列，假别写在备注里的那些人也要算进请假次数。 */
        if (st === 'leave') {
          target.leaves++;
          const lv = data.__leave && typeof data.__leave === 'object' ? data.__leave : null;
          if (lv) {
            target.hours += Number(lv.duration) || 0;
            if (lv.type === '病假') target.sick++;
            else if (lv.type === '事假') target.personal++;
            else target.unknown++;
            if (lv.period === '上午') target.am++;
            else if (lv.period === '下午') target.pm++;
            else if (lv.period === '全天') target.full++;
          } else target.unknown++;
        }
      }
    }
  }
  /* 把去重后的天数写回到人头上 */
  for (const [name, set] of seatDaysY) if (yearMap[name]) yearMap[name].days = set.size;
  for (const [key, set] of seatDaysM) {
    const i = key.indexOf('|');
    const mk = key.slice(0, i); const nm = key.slice(i + 1);
    if (months[mk]?.[nm]) months[mk][nm].days = set.size;
  }
  const fix = (map) => {
    /* 有表的月份，把名册里零记录的老师也补成 0 行（交财务要的是全名单） */
    for (const key of Object.keys(months)) {
      const mm = months[key];
      for (const t of roster) if (!mm[t.name]) mm[t.name] = emptyPerson(t.name, t.subject || '', 0);
    }
    const arr = Object.values(map);
    arr.sort((a, b) => (a.temp - b.temp) || String(a.subject).localeCompare(String(b.subject), 'zh-Hans-CN') || String(a.name).localeCompare(String(b.name), 'zh-Hans-CN'));
    return arr;
  };
  const monthList = Object.keys(months).sort().map((k) => ({ month: k, rows: fix(months[k]) }));
  /* 年视图：把名册全部补齐（含全年没出现过的人） */
  for (const t of roster) if (!yearMap[t.name]) yearMap[t.name] = emptyPerson(t.name, t.subject || '', 0);
  const yearRows = fix(yearMap);
  /* 临时老师合计行 */
  const tempAgg = (rows) => {
    const temps = rows.filter((r) => r.temp);
    if (!temps.length) return null;
    const agg = emptyPerson(`临时老师（${temps.length} 人）`, '—', 1);
    for (const r of temps) {
      for (const k of ['classes', 'research', 'days', 'leaves', 'absent', 'sick', 'personal', 'unknown', 'am', 'pm', 'full']) agg[k] += r[k];
      agg.hours += r.hours;
    }
    return agg;
  };
  return {
    grade, year,
    months: monthList.map((m) => ({ month: m.month, rows: m.rows, temp_agg: tempAgg(m.rows) })),
    year_rows: yearRows,
    year_temp_agg: tempAgg(yearRows),
  };
}
on('GET', '/teachers', ({ query }) => {
  const grade = query.grade || '';
  let list = rowsOf('teachers').filter((t) => !grade || t.grade === grade);
  if (query.active !== 'all') list = list.filter((t) => num(t.active) === 1);
  list.sort((a, b) => String(a.grade).localeCompare(String(b.grade)) || (num(a.sort) - num(b.sort)) || a.id - b.id);
  const byGrade = {};
  for (const t of list) (byGrade[t.grade] = byGrade[t.grade] || []).push(t);
  return { list, byGrade };
});
on('POST', '/teachers', ({ body }) => {
  const grade = String(body?.grade || '').trim();
  if (!grade) fail(400, '请先选择年级');
  const db = load();
  db.teachers = db.teachers || [];
  let items = Array.isArray(body?.items) ? body.items : [{ name: body?.name, subject: body?.subject }];
  const existingTeachers = T('teachers').filter((teacher) => !teacher.deleted_at && teacher.grade === grade);
  const prepared = prepareRosterEntries(items, { existing: existingTeachers });
  if (prepared.invalid.length || prepared.duplicates.length) {
    const detail = [
      ...prepared.invalid.map((item) => `第${item.index + 1}条${item.reason}`),
      ...prepared.duplicates.map((item) => `第${item.index + 1}条${item.reason}`),
    ].slice(0, 8).join('；');
    fail(400, `名册校验未通过：${detail}`);
  }
  items = prepared.accepted;
  /* 【为什么用快照算 sort，不用 T('teachers')】
     load() 返回的是同一个缓存对象，T('teachers') 拿到的是「活的」数组，
     所以循环里每 push 一条，reduce 就多看到一条，sort 一路水涨船高：
     整批导入时序号会算成 1,1,2,3,5,8…（近似翻倍）。
     单个添加看不出来（每次只有一条），一粘一整班名单就全乱：
     名册按 sort 排，导进来的 46 个人会被打散成 样例丁午/样例戊辛/样例己辛…
     新建表带出来的顺序也就跟纸表对不上了。
     所以先把已有的最大 sort 取成快照，循环里只对这个变量做 +1。 */
  const startSort = T('teachers').filter((t) => t.grade === grade).reduce((mx, t) => Math.max(mx, num(t.sort)), 0);
  let sort = startSort;
  const ids = []; let skipped = 0;
  for (const it of items) {
    const name = String(it?.name || '').trim();
    if (!name) continue;
    /* 【判重必须「同年级 + 同姓名 + 同学科」三条一起看】
       早先只比姓名：老师手工导入名册或上传 Excel 时，
       只要有个同名的（哪怕学科完全不同）就被当成「已存在」，
       然后把这个人的学科改成新的——等于把原来那个人改没了。
       典型：高二有「样例甲戌/美术」，某张表里有个「样例甲戌/语文」，
       导入后美术的样例甲戌变成语文，地理组的样例辛庚也就这样被「吃掉」过。
       现在同学科才算同一个人；同名不同科视为两个人，都留下。 */
    const subj = String(it.subject || '').trim();
    const dup = T('teachers').find((t) => !t.deleted_at && t.grade === grade
      && t.name === name && String(t.subject || '').trim() === subj);
    if (dup) {
      ids.push(dup.id);
      skipped += 1;
      continue;
    }
    sort += 1;
    const id = T('teachers').reduce((mx, t) => Math.max(mx, num(t.id)), 0) + 1;
    T('teachers').push({ id, grade, name, subject: String(it.subject || '').trim(), sort, active: 1, created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
    ids.push(id);
  }
  save();
  return { ids, skipped };
});
on('PATCH', '/teachers/:id', ({ params, body }) => {
  const t = byId('teachers', params.id);
  if (!t) fail(404, '教师不存在');
  const next = { ...t };
  for (const k of ['name', 'subject', 'grade']) if (k in (body || {})) next[k] = String(body[k]).trim();
  if (['name', 'subject', 'grade'].some((key) => key in (body || {}))) {
    const sameGrade = T('teachers').filter((teacher) => !teacher.deleted_at
      && String(teacher.id) !== String(t.id)
      && String(teacher.grade || '') === String(next.grade || ''));
    const validation = prepareRosterEntries([next], { existing: sameGrade });
    if (!validation.ok) fail(400, validation.invalid[0]?.reason || validation.duplicates[0]?.reason || '教师信息不完整');
  }
  for (const k of ['name', 'subject', 'grade']) if (k in (body || {})) t[k] = next[k];
  if ('active' in (body || {})) t.active = body.active ? 1 : 0;
  if ('sort' in (body || {})) t.sort = Number(body.sort) || 0;
  t.updated_at = nowISO();
  save();
  return t;
});
on('DELETE', '/teachers/:id', ({ params }) => {
  if (!recyclePut('teachers', params.id)) fail(404, '记录不存在');
  return { ok: true };
});

/* ---- 出差 ---- */
on('GET', '/trip/rules', () => tripRules());
on('PATCH', '/trip/rules', ({ body }) => {
  const u = currentUser();
  u.settings = u.settings || {};
  u.settings.trip = {
    ...(u.settings.trip || {}),
    ...(body?.foodPerDay != null ? { foodPerDay: Number(body.foodPerDay) || 0 } : {}),
    ...(body?.localPerDay != null ? { localPerDay: Number(body.localPerDay) || 0 } : {}),
  };
  saveUser(u);
  return tripRules();
});
on('GET', '/trip/list', ({ query }) => {
  const rules = tripRules();
  const month = String(query.month || '');
  /* 直接读取主表并过滤异常空行，避免一条损坏数据令整个列表接口失败。 */
  const source = Array.isArray(load().trips) ? load().trips : [];
  let rows = source.filter((r) => r && typeof r === 'object' && !r.deleted_at);
  if (/^\d{4}-\d{2}$/.test(month)) {
    rows = rows.filter((r) => String(r.start_date || '').slice(0, 10).startsWith(month + '-'));
  }
  rows.sort((a, b) => String(b.start_date || '').localeCompare(String(a.start_date || '')) || num(b.id) - num(a.id));
  return { rules, rows: rows.map((r) => tripWithCalc(r, rules)) };
});;
on('GET', '/trip/stats', ({ query }) => {
  const rules = tripRules();
  const year = String(query.year || new Date().getFullYear());
  const list = rowsOf('trips').filter((r) => String(r.start_date || '').startsWith(year + '-'))
    .sort((a, b) => String(b.start_date).localeCompare(String(a.start_date)))
    .map((r) => tripWithCalc(r, rules));
  const months = {};
  for (let i = 1; i <= 12; i += 1) {
    const month = year + '-' + pad2(i);
    months[month] = { month, count: 0, km: 0, vehicleFee: 0, real: 0, subsidy: 0, total: 0 };
  }
  const byKind = { transport: 0, hotel: 0, taxi: 0, toll: 0, parking: 0, other: 0 };
  const byDestination = Object.create(null);
  const byDriver = Object.create(null);
  const byCompanion = Object.create(null);
  const addAggregate = (target, rawName, trip) => {
    const name = String(rawName || '').trim();
    if (!name) return;
    const item = target[name] || (target[name] = { name, count: 0, km: 0, vehicleFee: 0 });
    item.count += 1;
    item.km = n2(item.km + trip.calc.km);
    item.vehicleFee = n2(item.vehicleFee + trip.calc.vehicleFee);
  };
  let km = 0; let vehicleFee = 0; let total = 0; let real = 0; let subsidy = 0; let net = 0; let advance = 0;
  for (const t of list) {
    const m = String(t.start_date || '').slice(0, 7);
    if (months[m]) {
      months[m].count += 1;
      months[m].km = n2(months[m].km + t.calc.km);
      months[m].vehicleFee = n2(months[m].vehicleFee + t.calc.vehicleFee);
      months[m].real = n2(months[m].real + t.calc.realTotal);
      months[m].subsidy = n2(months[m].subsidy + t.calc.subsidyTotal);
      months[m].total = n2(months[m].total + t.calc.total);
    }
    km = n2(km + t.calc.km);
    vehicleFee = n2(vehicleFee + t.calc.vehicleFee);
    real = n2(real + t.calc.realTotal);
    subsidy = n2(subsidy + t.calc.subsidyTotal);
    total = n2(total + t.calc.total);
    net = n2(net + t.calc.net);
    advance = n2(advance + t.calc.advance);
    for (const k of Object.keys(byKind)) byKind[k] = n2(byKind[k] + num(t.calc.real[k]));
    addAggregate(byDestination, t.to_place, t);
    addAggregate(byDriver, t.driver, t);
    const companions = [...new Set(String(t.companions || '').split(/[,，、;；|]+/).map((x) => x.trim()).filter(Boolean))];
    for (const person of companions) addAggregate(byCompanion, person, t);
  }
  const rank = (map) => Object.values(map).sort((a, b) => b.count - a.count || b.km - a.km || a.name.localeCompare(b.name, 'zh-CN'));
  return {
    year, rules,
    summary: {
      count: list.length, km, vehicleFee, real, subsidy, total, net, advance,
      pending: n2(list.filter((t) => t.reimb_status !== 'paid').reduce((s, t) => s + t.calc.net, 0)),
    },
    months: Object.values(months), byKind,
    byDestination: rank(byDestination), byDriver: rank(byDriver), byCompanion: rank(byCompanion),
    rows: list,
  };
});
on('GET', '/trip/:id', ({ params }) => {
  const t = byId('trips', params.id);
  if (!t) fail(404, '出差记录不存在');
  return tripWithCalc(t, tripRules());
});
on('GET', '/trip/:id/text', ({ params }) => {
  const t = byId('trips', params.id);
  if (!t) fail(404, '出差记录不存在');
  return { text: tripText(tripWithCalc(t, tripRules()), currentUser()) };
});
on('POST', '/trip/:id/items', ({ params, body }) => {
  const t = byId('trips', params.id);
  if (!t) fail(404, '出差记录不存在');
  const db = load();
  db.trip_items = db.trip_items || [];
  const id = T('trip_items').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const row = {
    id, trip_id: t.id, kind: String(body?.kind || 'other'),
    date: String(body?.date || t.start_date || ''), amount: n2(body?.amount),
    note: String(body?.note || ''), invoice_no: String(body?.invoice_no || ''),
    has_invoice: body?.has_invoice === 0 || body?.has_invoice === false ? 0 : 1,
    attach_id: body?.attach_id ? Number(body.attach_id) : null,
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  };
  T('trip_items').push(row);
  save();
  return row;
});
on('PATCH', '/trip/items/:id', ({ params, body }) => {
  const it = byId('trip_items', params.id);
  if (!it) fail(404, '明细不存在');
  for (const k of ['kind', 'date', 'note', 'invoice_no']) if (k in (body || {})) it[k] = String(body[k] ?? '');
  if ('amount' in (body || {})) it.amount = n2(body.amount);
  if ('has_invoice' in (body || {})) it.has_invoice = body.has_invoice ? 1 : 0;
  if ('attach_id' in (body || {})) it.attach_id = body.attach_id ? Number(body.attach_id) : null;
  it.updated_at = nowISO();
  save();
  return it;
});
on('DELETE', '/trip/items/:id', ({ params }) => {
  if (!recyclePut('trip_items', params.id)) fail(404, '明细不存在');
  return { ok: true };
});

/* ---- 惩罚记录 ---- */
on('GET', '/punish/records', ({ query }) => {
  const date = query.date ? String(query.date) : '';
  const rows = rowsOf('punish_records').sort((a, b) => b.id - a.id);
  return date ? rows.filter((r) => r.date === date) : rows.slice(0, 100);
});
on('POST', '/punish/records', ({ body }) => {
  const text = String(body?.text || '').trim();
  if (!text) fail(400, '缺少任务内容');
  const db = load();
  db.punish_records = db.punish_records || [];
  const id = T('punish_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const row = {
    id, roster_id: body?.roster_id || null, grade: String(body?.grade || ''),
    class_name: String(body?.class_name || ''), stu_name: String(body?.stu_name || ''),
    text, source: body?.source === 'teacher' ? 'teacher' : 'student',
    date: String(body?.date || todayStr()), note: String(body?.note || ''), created_at: nowISO(),
  };
  T('punish_records').push(row);
  save();
  return row;
});
on('DELETE', '/punish/records/:id', ({ params }) => {
  const db = load();
  db.punish_records = (db.punish_records || []).filter((r) => String(r.id) !== String(params.id));
  save();
  return { ok: true };
});

/* ---- 导出 / 导入 ---- */
on('GET', '/export/:kind', async ({ params, query }) => {
  const data = await buildExport(params.kind, query.month || '');
  return { format: query.format || 'csv', ...data };
});
on('POST', '/import/:kind', ({ params, body }) => {
  const kind = params.kind;
  const text = String(body?.text || '');
  const grid = parseClipboardTable(text);
  if (!grid.length) fail(400, '没有可导入的内容');
  const header = grid[0];
  const bodyRows = /^\s*(序号|日期|姓名|标题|类型)/.test(header.join('')) ? grid.slice(1) : grid;
  const map = {
    序号: 'seq', 日期: 'date', 开始: 'start_date', 结束: 'end_date', 节次: 'period_no',
    时间: 'time_range', 年级: 'grade', 班级: 'class_name', 科目: 'subject', 任课: 'teacher',
    代课人: 'substitute', 课时: 'hours', 上课内容: 'content', 教学进度: 'progress',
    下节课内容: 'next_content', 违纪情况: 'discipline', 备注: 'remark', 标题: 'title',
    内容: 'content', 时长分钟: 'minutes', 出发点: 'from_place', 目的地: 'to_place',
    事由: 'reason', 驾驶人员: 'driver', 驾驶人: 'driver', 司机: 'driver', 随行人员: 'companions', 公里数: 'km', 里程费率: 'km_rate', '里程费率(元/km)': 'km_rate', 过路费: 'toll', 停车费: 'parking',
  };
  const table = { lessons: 'lessons', invigilations: 'invigilations', trips: 'trips', studies: 'studies', students: 'students', items: 'items', todos: 'todos' }[kind];
  if (!table) fail(400, '该类型暂不支持导入');
  const db = load();
  db[table] = db[table] || [];
  let n = 0;
  const fields = TABLES[table] || [];
  for (const line of bodyRows) {
    const obj = {};
    header.forEach((h, i) => {
      const key = map[String(h).replace(/\s/g, '')] || String(h);
      if (fields.includes(key)) obj[key] = line[i];
    });
    if (table === 'todos') {
      const id = T('todos').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
      T('todos').push({ id, seq: nextSeq('todo'), title: obj.title || line[0], content: '', status: 'todo', color: '', due_at: null, created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
      n += 1;
      continue;
    }
    if (table === 'items') {
      const id = T('items').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
      T('items').push({ id, seq: nextSeq('item'), kind: '事项', title: obj.title || line[0], detail: '', start_at: null, end_at: null, status: 'todo', priority: 'normal', source: '', created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
      n += 1;
      continue;
    }
    if (!Object.keys(obj).length) continue;
    const id = db[table].reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    db[table].push({ id, ...obj, seq: bumpSeq(table), created_at: nowISO(), updated_at: nowISO(), deleted_at: null });
    n += 1;
  }
  save();
  return { imported: n, headers: header };
});

/* ---- 作业记录 ---- */
on('GET', '/homework/:id/records', ({ params }) => {
  const h = byId('homework', params.id);
  if (!h) fail(404, '作业不存在');
  return (load().homework_records || []).filter((r) => !r.deleted_at && String(r.homework_id) === String(h.id));
});
on('GET', '/homework_records', ({ query }) => {
  if (!query.homework_id) return [];
  const h = byId('homework', query.homework_id);
  if (!h) return [];
  return (load().homework_records || []).filter((r) => !r.deleted_at && String(r.homework_id) === String(h.id));
});
on('POST', '/homework/:id/records', ({ params, body }) => {
  const h = byId('homework', params.id);
  if (!h) fail(404, '作业不存在');
  const db = load();
  db.homework_records = db.homework_records || [];
  const list = body?.rows || [];
  for (const r of list) {
    const ex = T('homework_records').find((x) => !x.deleted_at && String(x.homework_id) === String(h.id) && x.student_name === r.student_name);
    if (ex) {
      ex.status = r.status || 'pending';
      ex.score = r.score ?? null;
      ex.remark = r.remark || '';
      ex.updated_at = nowISO();
    } else {
      const id = T('homework_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
      T('homework_records').push({
        id, homework_id: h.id, student_name: r.student_name, status: r.status || 'pending',
        score: r.score ?? null, remark: r.remark || '', created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
      });
    }
  }
  save();
  return { saved: list.length };
});

/* ---- 附件 & 上传 ---- */

function saveAttachment(ownerType, ownerId, name, mime, size, dataUrl) {
  const db = load();
  db.attachments = db.attachments || [];
  const id = T('attachments').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('attachments').push({
    id, owner_type: ownerType, owner_id: Number(ownerId) || 0,
    name, mime, size, path: `inline-${id}`, url: dataUrl || '',
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  });
  save();
  return id;
}
on('POST', '/upload', async ({ body, opts }) => {
  const files = body?.files || [];
  if (!files.length) fail(400, '没有收到文件');
  const ownerType = body?.fields?.owner_type || 'misc';
  const ownerId = Number(body?.fields?.owner_id || 0);

  if (ownerType === 'material' && await cloudReady()) {
    const cloud = await import('./cloud.js');
    let result;
    /* 云端教材服务（Edge Function）没部署或连不上时，错误要以云端服务不可用的口径报出来，
       不能掉进 handle() 的兜底拼成「本地处理失败：Failed to fetch」——
       那样既怪错了地方，也没告诉用户文件其实没传。 */
    try {
      result = await cloud.uploadMaterialFiles(files, ownerId, opts?.onProgress, opts?.onFileDone, opts?.onStage);
    } catch (e) {
      fail(502, (e && e.message) || '教材上传服务暂时不可用，请稍后重试');
    }
    const uploaded = result?.uploaded || [];
    const saved = uploaded.map(file => ({ ...file, id: saveAttachment(ownerType, ownerId, file.name, file.mime, file.size, file.url) }));
    /* 部分成功也如实回：已经进了 storage 的文件必须落库。
       老实现是一个文件失败就整批抛错，成功的那些前端不知道，重试时又全传一遍 ——
       32 个文件重传一遍就是好几分钟，用户看到的就是「卡在正在上传」。
       现在把 { files, failed } 一起回，前端只补失败的那几个。 */
    return { files: saved, failed: result?.failed || [] };
  }

  /* 先把所有文件都量一遍再动手写。
     原来是一个个循环里校验、边校验边写：第 3 个超限时，前 2 个已经落库了，
     用户看到的是"报错了"，但库里其实多了两个 —— 重试就变成四个。
     先全量校验，再全量写。 */
  for (const f of files) checkAttachSize(f.filename, byteLen(f.data));

  /* 云端优先：attachments 已经是云表，登录了就存云端，手机才看得到。
     这里**只处理 attendance**：课件的附件、报销发票对应的主表还没上云，
     它们继续落本地（在下面本地分支里）。 */
  if (ownerType === 'attendance' && CLOUD_TABLES.has('attachments') && await cloudReady()) {
    const m = await import('./cloud.js');
    const out = [];
    for (const f of files) {
      const dataUrl = await blobToDataURL(f.data, f.mime);
      let row;
      try {
        row = await m.createAttachment({
          owner_type: ownerType, owner_id: ownerId,
          name: f.filename, mime: f.mime, size: byteLen(f.data), url: dataUrl,
        });
      } catch (e) {
        /* 云端失败就明确报错，不静默改存本地。
           静默落本地的后果是：用户以为传上去了，换台手机看不到；
           而且这些本地数据不会再被迁移扫到，等于悄悄丢了。
           文案要说清"是没传上去"，而不是让人以为文件没了。 */
        fail(502, `「${f.filename}」没传上云端：${e.message || e}。网络恢复后再传一次就行，本机数据没受影响。`);
      }
      /* 把 id 带回去 —— 上层靠它才能后续按 id 取正文。
         加 c 前缀，见上面 CLOUD_ID 那段说明。 */
      out.push({ id: asCloudId(row.id), url: '', name: f.filename, mime: f.mime, size: byteLen(f.data) });
    }
    return out;
  }

  const out = [];
  for (const f of files) {
    const dataUrl = await blobToDataURL(f.data, f.mime);
    const id = saveAttachment(ownerType, ownerId, f.filename, f.mime, byteLen(f.data), dataUrl);
    out.push({ id, url: dataUrl, name: f.filename, mime: f.mime, size: byteLen(f.data) });
  }
  return out;
});
on('GET', '/attachments', ({ query }) => {
  let list = (load().attachments || []).filter((a) => !a.deleted_at);
  if (query.owner_type) list = list.filter((a) => a.owner_type === query.owner_type);
  if (query.owner_id) list = list.filter((a) => String(a.owner_id) === String(Number(query.owner_id)));

  /* 【按 owner_type 分叉，是临时状态，别当成设计】
     attendance 走新的两段式：列表不带正文，要下载时再按 id 取（见下面的 /file）。
       理由：一张表挂 10 张 1.5MB 的照片，带正文就是一次 15MB。
     material / trip 继续带正文：它们对应的主表（课件、出差）还没上云，
       请求一定落在这里，改成两段式前端就得跟着改两处 —— 等那两张表上云时
       一起改，那时才是一次完整的改动。
     ⚠️ 以后谁要把 material / trip 上云，必须把这里也改成不带 url，
        否则前端会同时拿到「有 url」和「没 url」两种形状，很难查。 */
  const withUrl = !['attendance', 'prep'].includes(query.owner_type);
  return list.sort((a, b) => a.id - b.id)
    .map((a) => (withUrl ? { ...a, url: a.url || '' } : { ...a, url: '' }));
});

/* 按 id 取一个文件的正文（data URL）。两段式的第二段。
   只返回 url，不返回别的 —— 文件名、大小列表里已经有了。 */
on('GET', '/attachments/:id/file', ({ params }) => {
  const a = (load().attachments || []).find((x) => String(x.id) === String(params.id) && !x.deleted_at);
  if (!a) fail(404, '这个附件不存在，或者已经被删了');
  return { id: a.id, url: a.url || '' };
});
on('DELETE', '/attachments/:id', ({ params }) => {
  const a = (load().attachments || []).find((x) => String(x.id) === String(params.id));
  if (!a) fail(404, '附件不存在');
  if (a.owner_type === 'avatar') {
    a.deleted_at = nowISO();
    save();
    return { ok: true };
  }
  recyclePut('attachments', params.id);
  return { ok: true };
});

/* ---- 学生短链 ---- */
/* 学生页「教材 / 点名 / 盲盒」三个模块的可见开关，存在 links.modules 上。
   默认全开：老链接没有这个字段时，学生看到的还是原来的样子。 */
const LINK_MODULE_KEYS = ['material', 'roll', 'punish', 'misconduct', 'bulletin'];
function linkModules(l) {
  let raw = {};
  try { raw = JSON.parse(l?.modules || '{}') || {}; } catch { raw = {}; }
  const out = {};
  for (const k of LINK_MODULE_KEYS) out[k] = Number(raw[k]) === 0 ? 0 : 1;
  return out;
}
on('GET', '/links', () => (load().links || [])
  .filter((l) => !l.deleted_at)
  .sort((a, b) => a.id - b.id)
  .map((l) => ({ ...l, grades: safeJSON(l.grades, []), modules: linkModules(l) })));
on('POST', '/links', ({ body }) => {
  const db = load();
  db.links = db.links || [];
  const code = body?.code && /^[a-z0-9]{12,64}$/.test(body.code) ? body.code : crypto.randomUUID().replace(/-/g, '');
  const id = T('links').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const row = {
    id, code, title: body?.title || '班级资料站',
    grades: JSON.stringify(body?.grades || []),
    modules: JSON.stringify({ material: 1, roll: 1, punish: 1 }),
    enabled: 1,
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  };
  T('links').push(row);
  save();
  return row;
});
on('PATCH', '/links/:id', ({ params, body }) => {
  const l = byId('links', params.id);
  if (!l) fail(404, '链接不存在');
  for (const k of ['title', 'enabled']) if (k in (body || {})) l[k] = body[k];
  if (body?.grades) l.grades = JSON.stringify(body.grades);
  if (body?.modules && typeof body.modules === 'object') {
    l.modules = JSON.stringify(linkModules({ modules: JSON.stringify(body.modules) }));
  }
  l.updated_at = nowISO();
  save();
  return l;
});

/* ---- 点名 ---- */
on('POST', '/roll/open', ({ body }) => {
  if (body?.roster_id) {
    const roster = byId('rosters', body.roster_id);
    if (!roster) fail(404, '班级不存在');
    return openRollSession(roster, body);
  }
  const className = String(body?.class_name || '').trim();
  if (!className) fail(400, '请选择或填写班级');
  return openRollSession({ id: null, class_name: className }, body);
});
function openRollSession(roster, b = {}) {
  const db = load();
  db.roll_sessions = db.roll_sessions || [];
  const date = String(b.date || todayStr());
  const period = Number(b.period_no) || 0;
  const sameClass = (s) => roster.id
    ? String(s.roster_id) === String(roster.id)
    : !s.roster_id && s.class_name === roster.class_name;
  const exist = T('roll_sessions').find((s) => !s.deleted_at && sameClass(s) && s.date === date && num(s.period_no) === period);
  if (exist) {
    if (exist.status === 'closed' && b.reopen) {
      exist.status = 'open';
      exist.updated_at = nowISO();
      save();
    }
    return exist;
  }
  const id = T('roll_sessions').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  const row = {
    id, link_id: b.link_id || null, roster_id: roster.id,
    grade: roster.grade || '', class_name: roster.class_name || '',
    date, period_no: period, subject: String(b.subject || ''),
    expect: num(roster.count), status: 'open', note: String(b.note || ''),
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  };
  T('roll_sessions').push(row);
  save();
  return row;
}
on('GET', '/roll/sessions', ({ query }) => {
  const date = String(query.date || todayStr());
  return rollSessions(date).map((s) => ({ ...s, stats: rollCount(s.id) }));
});
on('GET', '/roll/sessions/:id', ({ params }) => {
  const db = load();
  const s = (T('roll_sessions') || []).find((x) => String(x.id) === String(params.id) && !x.deleted_at);
  if (!s) fail(404, '点名不存在');
  const records = (T('roll_records') || []).filter((r) => String(r.session_id) === String(s.id))
    .sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')));
  const roster = (T('rosters') || []).find((r) => String(r.id) === String(s.roster_id));
  const names = roster ? safeJSON(roster.names, []) : [];
  const seen = new Set(records.map((r) => stuKey(r.stu_name)));
  const missing = names.filter((n) => n && !seen.has(stuKey(n)));
  return { session: s, records, roster: roster ? { ...roster, names } : null, missing };
});
on('PATCH', '/roll/sessions/:id', ({ params, body }) => {
  const db = load();
  const s = (T('roll_sessions') || []).find((x) => String(x.id) === String(params.id) && !x.deleted_at);
  if (!s) fail(404, '点名不存在');
  for (const k of ['status', 'note', 'subject']) if (k in (body || {})) s[k] = body[k];
  s.updated_at = nowISO();
  save();
  return s;
});
on('POST', '/roll/sessions/:id/mark', ({ params, body }) => {
  const db = load();
  db.roll_records = db.roll_records || [];
  const s = (T('roll_sessions') || []).find((x) => String(x.id) === String(params.id) && !x.deleted_at);
  if (!s) fail(404, '点名不存在');
  const name = String(body?.stu_name || '').trim();
  const key = stuKey(body?.stu_no || name);
  if (!key) fail(400, '缺少学生姓名');
  const status = ROLL_STATUS.includes(body?.status) ? body.status : 'present';
  const old = T('roll_records').find((r) => String(r.session_id) === String(s.id) && r.stu_key === key);
  if (old) {
    old.status = status;
    old.source = 'teacher';
    old.stu_name = name || old.stu_name;
    old.updated_at = nowISO();
  } else {
    const id = T('roll_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('roll_records').push({
      id, session_id: s.id, stu_key: key, stu_name: name, stu_no: String(body?.stu_no || ''),
      status, source: 'teacher', ip: '', created_at: nowISO(), updated_at: nowISO(),
    });
  }
  save();
  return { ok: true };
});
on('DELETE', '/roll/sessions/:id', ({ params }) => {
  const db = load();
  const s = (T('roll_sessions') || []).find((x) => String(x.id) === String(params.id));
  if (s) { s.deleted_at = nowISO(); save(); }
  return { ok: true };
});

/* ---- 学生端（免登录） ---- */
/* 学生端「年级 / 班级」候选：以老师课表为准 —— 课表里排过的班就是手上的班，
   老师不用再单独去建一遍年级和班级。输出统一归一（grade=高二、class_name=5班），
   所以学生端下拉里只有「5班」这一种写法，不会再和「高二5班」并排出现。
   课表一堂课都没排时退回班级名单，免得学生端一个班都选不到。 */
function publicClassOptions(grades) {
  const out = new Map();
  const add = (row) => {
    const grade = normGrade(row?.grade) || inferGrade(row?.class_name);
    const class_name = normClass(row?.class_name, row?.grade);
    if (!grade && !class_name) return;
    if (grades.length && grade && !grades.includes(grade)) return;
    out.set(`${grade}\u0000${class_name}`, { grade, class_name });
  };
  rowsOf('courses').forEach(add);
  if (!out.size) rowsOf('rosters').forEach(add);
  return [...out.values()].sort((a, b) => gradeRank(a.grade) - gradeRank(b.grade)
    || a.class_name.localeCompare(b.class_name, 'zh-Hans-CN', { numeric: true }));
}

/* 资料口令：老师给某个班单独设的短码，空 = 不设口令。
   比对时去掉首尾空格并忽略大小写 —— 学生在手机上打字，多一个空格或多按一次 Shift
   不该被当成「口令不对」。 */
const materialPasscode = (m) => String(m?.passcode || '').trim();
function passcodeAccepted(m, input) {
  const want = materialPasscode(m);
  return !want || want.toLowerCase() === String(input || '').trim().toLowerCase();
}
/* 口令没过就别往下走：这一句同时挡住资料详情和文件内容。 */
function requireMaterialPasscode(m, input) {
  if (passcodeAccepted(m, input)) return;
  fail(401, '这份资料需要口令，请输入老师给的班级口令', { need_passcode: true });
}
/* 下发给学生端的资料字段：白名单写法，passcode 不在里面，永远不会跟着列表跑出去。 */
const studentMaterialRow = (m) => ({
  id: m.id, seq: m.seq, title: m.title, grade: m.grade, class_name: m.class_name,
  descr: m.descr, created_at: m.created_at, locked: !!materialPasscode(m),
});

on('GET', '/public/link/:code', ({ params, query }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在或已关闭');
  const db = load();
  const u = currentUser();
  const grades = safeJSON(l.grades, []);
  const mats = rowsOf('materials').filter((m) => num(m.public) === 1)
    .sort((a, b) => b.id - a.id)
    .map(studentMaterialRow);
  const cats = rowsOf('categories').filter((c) => c.scope === 'material')
    .sort((a, b) => num(a.sort) - num(b.sort))
    .map((c) => ({ id: c.id, name: c.name }));
  const rosters = rowsOf('rosters')
    .map((r) => ({ id: r.id, grade: r.grade, class_name: r.class_name, count: r.count, names: safeJSON(r.names, []) }))
    .filter((r) => !grades.length || grades.includes(r.grade));
  const punish = rowsOf('punishments').filter((p) => num(p.active) === 1)
    .map((p) => ({ id: p.id, text: p.text, level: p.level }));
  const date = String(query.date || todayStr());
  const roll = rollSessions(date).filter((s) => s.status === 'open')
    .map((s) => {
      const roster = (T('rosters') || []).find((r) => String(r.id) === String(s.roster_id));
      return {
        id: s.id, grade: s.grade, class_name: s.class_name, period_no: s.period_no,
        subject: s.subject, expect: num(s.expect) || num(roster?.count),
      };
    });
  /* 违纪和留言：只下发年级班级匹配或年级为空（=全部可见）的记录，
     学生端按自己选的年级/班级过滤，这里下发时先按短链绑定的年级做第一层筛选。 */
  const misconduct = rowsOf('misconduct_records')
    .filter((m) => !grades.length || !m.grade || grades.includes(m.grade))
    .map((m) => ({ id: m.id, grade: m.grade, class_name: m.class_name, student_name: m.student_name, student_no: m.student_no, content: m.content, created_at: m.created_at }));
  const bulletin = rowsOf('bulletin_records')
    .filter((b) => !grades.length || !b.grade || grades.includes(b.grade))
    .map((b) => ({ id: b.id, grade: b.grade, class_name: b.class_name, content: b.content, created_at: b.created_at }));
  return {
    link: { code: l.code, title: l.title, grades, modules: linkModules(l) },
    teacher: { nickname: u.nickname, subject: u.subject, school: u.school },
    materials: mats, categories: cats, rosters, classes: publicClassOptions(grades), punishments: punish, roll, date,
    selfstudyTasks: publicSelfstudyTasks(),
    misconduct, bulletin,
  };
});
/* 课表第六节的结束时间：与教师端自习页同一套解析顺序
   （用户作息设置 → 节次表 → 2026 秋季默认作息），再按当前作息类型取时间覆盖。 */
function sixthPeriodEnd() {
  const parse = (value) => {
    if (value && typeof value === 'object') return value;
    try { return JSON.parse(value || '{}'); } catch { return {}; }
  };
  let preference = {};
  try { preference = parse(localStorage.getItem('wb_timetable_view_v1')); } catch { /* 无 localStorage */ }
  const scheduleType = preference.type === '冬令时课表' ? '冬令时课表' : '夏令时课表';
  const timetable = parse(parse(currentUser()?.settings).timetable);
  const periodTimes = parse(timetable.periodTimes);
  const periodDefinitions = parse(timetable.periodDefinitions);
  const options = { periodTimes, scheduleType };
  const configured = resolveDefinitions(periodDefinitions, scheduleType, '全部');
  const normalized = normalizeTimetablePeriods(rowsOf('periods'), options);
  const base = Array.isArray(configured) && configured.length
    ? configured
    : (normalized.length ? normalized : AUTUMN_2026_SCHEDULE);
  const resolved = completeTimetablePeriods(base, rowsOf('courses'), options);
  const period = resolved.find((row) => Number(row.period_no) === 6);
  const override = periodTimes[scheduleType]?.['6'] || {};
  return cleanPeriodTime(override.end_time) || cleanPeriodTime(period?.end_time) || '';
}

/* 学生端可见的自习任务：只下发已发布的，其余（班级匹配、PC 开关）由学生端判定。
   这样总开关一关，下一次轮询拿到的就是空数组，学生端立即进入空态。 */
function publicSelfstudyTasks() {
  const periods = rowsOf('periods');
  const endTimeOf = (period) => {
    const no = String(period || '').replace(/[^\d]/g, '');
    const hit = periods.find((p) => String(p.period_no) === no);
    return cleanPeriodTime(hit?.end_time);
  };
  /* 自习任务的截止时间统一取课表第六节的结束时间，精确到分 */
  const sixthEnd = sixthPeriodEnd();
  const u = currentUser();
  return rowsOf('selfstudy_tasks')
    .filter((t) => t.status === 'published')
    .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')) || (b.id - a.id))
    .map((t) => ({
      id: t.id, title: t.title, class_scope: t.class_scope, class_label: t.class_label,
      date: t.date, period: t.period, content: t.content,
      task_image: t.task_image || '', generated_image: t.generated_image || '',
      pc_visible: num(t.pc_visible), creator: t.creator || u.nickname,
      end_time: endTimeOf(t.period), deadline_time: sixthEnd || endTimeOf(t.period),
      updated_at: t.updated_at,
    }));
}
on('GET', '/public/link/:code/selfstudy', ({ params }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在或已关闭');
  return { tasks: publicSelfstudyTasks() };
});
on('GET', '/public/link/:code/file/:id', ({ params, query }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在');
  const a = (load().attachments || []).find((x) => String(x.id) === String(params.id) && x.owner_type === 'material' && !x.deleted_at);
  if (!a) fail(404, '文件不存在');
  const m = byId('materials', a.owner_id);
  requireMaterialPasscode(m, query.passcode);
  if (m) { m.views = num(m.views) + 1; save(); }
  return { file: a };
});
on('GET', '/public/link/:code/materials/:id', ({ params, query }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在');
  const m = byId('materials', params.id);
  if (!m) fail(404, '资料不存在');
  /* 口令没过不计数、不给文件，也不把整行原样发出去（整行里现在带着 passcode）。 */
  requireMaterialPasscode(m, query.passcode);
  m.views = num(m.views) + 1;
  save();
  const files = (load().attachments || [])
    .filter((a) => !a.deleted_at && a.owner_type === 'material' && String(a.owner_id) === String(m.id))
    .map((a) => ({ id: a.id, name: a.name, mime: a.mime, size: a.size, url: a.url || '' }));
  return { material: studentMaterialRow(m), files };
});
on('GET', '/public/link/:code/roll', ({ params, query }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在或已关闭');
  const date = String(query.date || todayStr());
  const db = load();
  const sessions = rollSessions(date).filter((s) => s.status === 'open').map((s) => {
    const roster = (T('rosters') || []).find((r) => String(r.id) === String(s.roster_id));
    return {
      id: s.id, grade: s.grade, class_name: s.class_name, period_no: s.period_no,
      subject: s.subject, expect: num(s.expect) || num(roster?.count),
    };
  });
  return { date, sessions };
});
on('POST', '/public/link/:code/roll/:id', ({ params, body }) => {
  const db = load();
  db.roll_records = db.roll_records || [];
  const s = (T('roll_sessions') || []).find((x) => String(x.id) === String(params.id) && !x.deleted_at);
  if (!s) fail(404, '这场点名不存在');
  if (s.status !== 'open') fail(400, '这场点名已经结束了');
  const status = ROLL_STATUS.includes(body?.status) ? body.status : 'present';
  const name = String(body?.name || '').trim().slice(0, 20);
  const no = String(body?.stu_no || '').trim().slice(0, 20);
  const key = stuKey(no || name);
  if (!key) fail(400, '请先填写你的学号或姓名');
  const roster = s.roster_id ? (T('rosters') || []).find((r) => String(r.id) === String(s.roster_id)) : null;
  const names = roster ? safeJSON(roster.names, []).filter(Boolean) : [];
  let matched = '';
  if (names.length) {
    const hit = names.find((n) => stuKey(n) === key);
    if (!hit) {
      const fuzzy = names.filter((n) => stuKey(n).includes(key) || key.includes(stuKey(n)));
      if (!fuzzy.length) fail(400, '名单里没有「' + (name || no) + '」，请核对姓名或学号');
      if (fuzzy.length > 1) fail(400, '有 ' + fuzzy.length + ' 个相近的名字（' + fuzzy.slice(0, 3).join('、') + '），请填学号区分');
      matched = fuzzy[0];
    } else matched = hit;
  }
  const finalKey = matched ? stuKey(matched) : key;
  const old = T('roll_records').find((r) => String(r.session_id) === String(s.id) && r.stu_key === finalKey);
  if (old) {
    old.status = status;
    old.stu_name = matched || name || old.stu_name;
    old.stu_no = no || old.stu_no;
    old.updated_at = nowISO();
  } else {
    const id = T('roll_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
    T('roll_records').push({
      id, session_id: s.id, stu_key: finalKey, stu_name: matched || name, stu_no: no,
      status, source: 'student', ip: '', created_at: nowISO(), updated_at: nowISO(),
    });
  }
  save();
  const c = rollCount(s.id);
  return { ok: true, status, mine: status, total: c.total, present: c.present, late: c.late, leave: c.leave };
});
on('POST', '/public/link/:code/punish', ({ params, body }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在或已关闭');
  const text = String(body?.text || '').trim().slice(0, 200);
  if (!text) fail(400, '缺少任务内容');
  const db = load();
  db.punish_records = db.punish_records || [];
  const id = T('punish_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('punish_records').push({
    id, roster_id: body?.roster_id || null, grade: String(body?.grade || ''),
    class_name: String(body?.class_name || ''), stu_name: String(body?.stu_name || '').slice(0, 20),
    text, source: 'student', date: todayStr(), note: '', created_at: nowISO(),
  });
  save();
  return { id };
});

/* ---- 学生提交违纪 / 留言 ---- */
on('POST', '/public/link/:code/misconduct', ({ params, body }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在或已关闭');
  const grade = String(body?.grade || '').trim().slice(0, 20);
  const class_name = String(body?.class_name || '').trim().slice(0, 20);
  const content = String(body?.content || '').trim().slice(0, 500);
  if (!content) fail(400, '请填写违纪内容');
  if (!grade && !class_name) fail(400, '请选择年级和班级');
  const id = T('misconduct_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('misconduct_records').push({
    id, grade, class_name,
    student_name: String(body?.student_name || '').trim().slice(0, 20),
    student_no: String(body?.student_no || '').trim().slice(0, 20),
    content, source: 'student', created_at: nowISO(),
  });
  save();
  return { id };
});

on('POST', '/public/link/:code/bulletin', ({ params, body }) => {
  const l = (load().links || []).find((x) => x.code === params.code && num(x.enabled) === 1 && !x.deleted_at);
  if (!l) fail(404, '链接不存在或已关闭');
  const grade = String(body?.grade || '').trim().slice(0, 20);
  const class_name = String(body?.class_name || '').trim().slice(0, 20);
  const content = String(body?.content || '').trim().slice(0, 500);
  if (!content) fail(400, '请填写留言内容');
  if (!grade && !class_name) fail(400, '请填写年级或班级');
  const id = T('bulletin_records').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('bulletin_records').push({
    id, grade, class_name,
    student_name: String(body?.student_name || '').trim().slice(0, 20),
    content, source: 'student', created_at: nowISO(),
  });
  save();
  return { id };
});

/* ---- 点名名单 ---- */
on('PATCH', '/rosters/:id', ({ params, body }) => {
  const r = byId('rosters', params.id);
  if (!r) fail(404, '班级不存在');
  for (const k of ['grade', 'class_name', 'count']) if (k in (body || {})) r[k] = body[k];
  if (body?.names) {
    r.names = JSON.stringify(body.names);
    if (!('count' in (body || {}))) r.count = body.names.length;
  }
  r.updated_at = nowISO();
  save();
  return r;
});

/* ---- 快速添加 ---- */
on('POST', '/quick', ({ body }) => {
  const text = String(body?.text || '').trim();
  if (!text) fail(400, '内容不能为空');
  const db = load();
  db.todos = db.todos || [];
  db.items = db.items || [];
  const tid = T('todos').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('todos').push({
    id: tid, seq: nextSeq('todo'), title: text, content: '', status: 'todo',
    color: body?.color || '', due_at: null, pin: 0, ref_item_id: null,
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  });
  const iid = T('items').reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
  T('items').push({
    id: iid, seq: nextSeq('item'), kind: '事项', title: text, detail: '',
    start_at: body?.at || null, end_at: null, status: 'todo',
    priority: body?.priority || 'normal', source: '便签', ref_id: tid,
    created_at: nowISO(), updated_at: nowISO(), deleted_at: null,
  });
  // 回填双向关联，让「状态同源」真的生效
  T('todos').find((t) => t.id === tid).ref_item_id = iid;
  save();
  if (body?.at && body?.remind_min !== undefined) {
    addReminder({ title: text, due_at: body.at, advance_min: Number(body.remind_min) || 0, item_id: iid });
  }
  return { todo: T('todos').find((t) => t.id === tid), item: T('items').find((i) => i.id === iid) };
});

/* ---- 搜索 ---- */
on('GET', '/search', ({ query }) => searchAll(String(query.q || '').trim(), String(query.mode || '')));

function searchAll(q, mode) {
  if (!q) return { groups: [], total: 0, mode, q };
  const hit = (s) => String(s || '').toLowerCase().includes(q.toLowerCase());
  const groups = [];
  const push = (name, cat, rows, mapper) => {
    const hits = rows.filter((r) => mapper(r).some(hit));
    if (hits.length) groups.push({ name, cat, rows: hits.slice(0, 20), hits: hits.length });
  };
  push('上课记录', 'lessons', rowsOf('lessons'), (r) => [r.date, r.class_name, r.subject, r.content, r.progress]);
  push('笔记', 'notes', rowsOf('notes'), (r) => [r.title, r.content]);
  push('课件', 'materials', rowsOf('materials'), (r) => [r.title, r.descr]);
  push('学生', 'students', rowsOf('students'), (r) => [r.name, r.class_name]);
  push('便签', 'todos', rowsOf('todos'), (r) => [r.title, r.content]);
  push('事项', 'items', rowsOf('items'), (r) => [r.title, r.detail]);
  push('学习记录', 'studies', rowsOf('studies'), (r) => [r.title, r.content]);
  push('出差', 'trips', rowsOf('trips'), (r) => [r.to_place, r.reason, r.driver, r.companions]);
  push('监考', 'invigilations', rowsOf('invigilations'), (r) => [r.subject, r.exam_name, r.place, r.peer_name]);
  push('考勤表', 'attendance_tables', rowsOf('attendance_tables'), (r) => [r.name, r.grade]);
  groups.sort((a, b) => b.hits - a.hits);
  return { groups, total: groups.reduce((s, g) => s + g.rows.length, 0), mode, q };
}

/* ---- 备份 ---- */
on('GET', '/backup', () => ({ version: 1, exported_at: nowISO(), data: exportJSON() }));
on('POST', '/backup/restore', ({ body }) => {
  // 兼容两种形状：{data:{...}} 与直接 {...}
  const data = body?.data?.data ? body.data.data : (body?.data && body.data.items ? body.data : (body?.items ? body : null));
  if (!data) fail(400, '备份文件格式不正确');
  const db = load();
  let n = 0;
  for (const [t, rows] of Object.entries(data)) {
    if (!Array.isArray(rows)) continue;
    if (t === 'seqs' || t === 'meta') continue;
    db[t] = db[t] || [];
    for (const row of rows) {
      const r = { ...row };
      delete r.id;
      // 追加模式：不覆盖现有数据，重复内容用户自己清理
      const id = db[t].reduce((mx, x) => Math.max(mx, num(x.id)), 0) + 1;
      db[t].push({ ...r, id });
      n += 1;
    }
  }
  save();
  return { imported: n };
});

on('POST', '/study/records/import', ({ body }) => {
  // Validate the whole file before changing data; invalid rows cannot partially import.
  let records;
  try { records = prepareStudyImport(body?.rows); } catch (error) { fail(422, error.message); }
  const db = load();
  const max = Math.max(Number(db.seqs['id:studies']) || 0, 0, ...db.studies.map(row=>Number(row.id)||0));
  const created_at = nowISO();
  const rows = records.map((record,index)=>({...record,id:max+index+1,seq:nextSeq('study'),source:'manual',created_at,updated_at:created_at,deleted_at:null}));
  db.studies.push(...rows);db.seqs['id:studies']=max+rows.length;save();
  return {imported:rows.length};
});

/* ---- 通用 CRUD（必须放在最后，避免抢走具体路由） ---- */
/* 服务端的自动路由表：/api/{table} 的 GET / POST / PATCH / bulk。
   表名来自 localdb.TABLES 里与服务端 CRUD 对齐的那 18 张。 */
const CRUD_TABLES = [
  'periods', 'courses', 'class_records', 'invigilations', 'trips', 'materials', 'notes', 'preps',
  'categories', 'homework', 'studies', 'students', 'rosters', 'punishments', 'exceptions',
  'selfstudy', 'selfstudy_tasks', 'repairs', 'teachers',
  'misconduct_records', 'bulletin_records',
];

for (const table of CRUD_TABLES) {
  on('GET', '/' + table, ({ query }) => listTable(table, query));
  on('POST', '/' + table, ({ body }) => {
    const b = { ...(body || {}) };
    if (table === 'studies') {
      try { Object.assign(b, studyPayload({...studyView(b),status:b.status ?? (b.minutes != null ? 'done' : 'todo')})); }
      catch (error) { fail(422, error.message); }
    }
    /* 【表级必填，服务端兜底】
       前端各表单已经拦了，这里再拦一道 —— 接口是可以被"导入""批量"等
       别的入口调到的，只在界面拦等于没拦。
       挑的都是「空着这条记录就没意义」的字段，不做格式校验，不打扰正常录入。 */
    const REQUIRED = {
      /* 上课记录：只有「上课日期 / 上课年级 / 上课班级」必填，其余都允许留空。 */
      class_records: [['class_month', '请填写上课日期'], ['grade', '请填写上课年级'], ['class_name', '请填写上课班级']],
      preps: [['topic', '请填写标题']],
      trips: [['to_place', '目的地不能为空']],
      invigilations: [['__atLeastOne', '考试名称 / 考场 / 开始时间至少填一个']],
    }[table];
    if (REQUIRED) {
      for (const [k, msg] of REQUIRED) {
        if (k === '__atLeastOne') {
          const any = ['exam_name', 'room', 'start_time'].some((f) => String(b[f] ?? '').trim());
          if (!any) fail(422, msg);
        } else if (!String(b[k] ?? '').trim()) {
          fail(422, msg);
        }
      }
    }
    /* 备课记录已移除「备课类型」字段：新建不再强制 prep_type，旧记录的类型值原样保留。 */
    // 监考表旧列 type 是 NOT NULL，新逻辑用 duty_type，这里补一份映射
    if (table === 'invigilations' && !b.type) {
      const m = { school: '学校分配', '替他人': '我代他人', '他人替我': '他人代我' };
      b.type = m[b.duty_type] || '学校分配';
    }
    if (table === 'teachers') {
      // 教师名册要记录年级内排序，否则新加的人排最前
      const db = load();
      const sort = (T('teachers') || []).filter((t) => t.grade === b.grade).reduce((mx, t) => Math.max(mx, num(t.sort)), 0) + 1;
      b.sort = b.sort ?? sort;
      b.active = b.active ?? 1;
    }
    if (table === 'materials') { b.views = b.views ?? 0; b.downloads = b.downloads ?? 0; }
    if (table === 'selfstudy_tasks') {
      /* 新建默认是草稿；PC 端默认可见（总开关未发布时二级开关不生效）。 */
      b.status = b.status || 'draft';
      b.pc_visible = b.pc_visible ?? 1;
    }
    return createRow(table, normalizeBody(b));
  });
  on('PATCH', `/${table}/:id`, ({ params, body }) => {
    const b = normalizeBody(body || {});
    if (table === 'studies') {
      const existing = byId('studies', params.id);
      if (!existing) fail(404, '学习记录不存在');
      const merged = studyView({...existing,...b});
      if (b.status !== undefined) merged.status = b.status;
      if (b.minutes !== undefined && b.actual_duration === undefined) merged.actual_duration = b.minutes+'分钟';
      try { Object.assign(b, studyPayload(merged)); }
      catch (error) { fail(422, error.message); }
    }
    if (table === 'preps' && b.prep_type !== undefined
      && !(isPrepType(b.prep_type) || b.prep_type === 'unclassified')) {
      fail(422, '备课类型不正确');
    }
    return updateRow(table, params.id, b);
  });
  on('POST', `/${table}/bulk`, ({ body }) => {
    const rows = Array.isArray(body?.rows) ? body.rows : [];
    const ids = [];
    for (const item of rows) {
      if (table === 'preps' && !item?.id) {
        if (!String(item?.topic || '').trim()) fail(422, '请填写标题');
      }
      if (item && item.id) { updateRow(table, item.id, normalizeBody(item)); ids.push(item.id); }
      else { ids.push(createRow(table, normalizeBody(item || {})).id); }
    }
    return { ids };
  });
}

/* 对象/布尔值要按服务端的规矩落库：布尔→0/1，对象→JSON 字符串 */
function normalizeBody(b) {
  const out = {};
  for (const [k, v] of Object.entries(b)) {
    if (typeof v === 'boolean') out[k] = v ? 1 : 0;
    else if (v !== null && typeof v === 'object') out[k] = JSON.stringify(v);
    else out[k] = v;
  }
  return out;
}

/* 通用删除：/api/:table/:id（放在所有具体路由之后） */
on('DELETE', '/:table/:id', ({ params }) => {
  const table = params.table;
  if (!RECYCLE_TITLE[table]) fail(400, '不支持的删除类型');
  const row = (load()[table] || []).find((r) => String(r.id) === String(params.id) && !r.deleted_at);
  if (!row) fail(404, '记录不存在');
  if (table === 'categories') {
    const t = row.scope === 'material' ? 'materials' : row.scope === 'note' ? 'notes' : 'studies';
    const refs = rowsOf(t).filter((x) => String(x.category_id) === String(row.id)).length;
    if (refs) fail(400, '该分类下还有内容，请先移动或删除内容');
  }
  if (table === 'items' || table === 'todos') recycleTaskPair(table, row);
  else recyclePut(table, params.id);
  return { ok: true };
});

/* ============================ 统一入口 ============================ */
/* 返回 { ok:true, data } 或抛 { code, error }，与 api.req 的期望一致。 */
export async function handle(method, path, query = {}, body = undefined, opts = {}) {
  const clean = path.split('?')[0];

  /* ================= 【云端优先：已上云的表走 Supabase】 =================
     CLOUD_TABLES 里的表族接口转发到 Supabase，其余 140 多个接口
     继续走下面的本地逻辑。这样做的理由：
       · 一次全改风险太高，改坏一处整个工作台都用不了
       · 每张表先在真机上跑通「登录→看到→改→另一设备看到」再往上加
     开关：只有配置了 Supabase 且已登录时才走云端。
     没配置 / 没登录时，这些表仍然用本地数据 —— 保证随时可用，
     不会因为网络或配置问题把已有功能拖死。

     【云端返回 null 的含义】cloudRoute 里有些接口（考勤统计、原件照片）
     还在本地实现，此时它返回 null。绝不能把这个 null 当成数据交给前端，
     否则点「学科统计」会看到一片空白。null 一律视为「没接云端」，
     掉到下面的本地循环里处理 —— 这也是本地数据还能救急的地方。 */
  const table = clean.split('/')[1];
  const requireInvigCloud = table === 'invigilations' && globalThis.location?.hostname === 'githubalong.github.io';
  const cloudConnected = CLOUD_TABLES.has(table) && await cloudReady();
  if (requireInvigCloud && !cloudConnected) {
    return { ok: false, code: 503, error: '监考云端会话未就绪，请重新登录后重试' };
  }
  if (cloudConnected) {
    let data;
    try {
      data = await cloudRoute(method, clean, query, body);
    } catch (e) {
      /* 测试库尚未执行迁移时，PostgREST 会报 schema cache / relation not found。
         这类错误不应阻断整张考勤工作台：先回退到本地实现，让用户继续验证界面和交互；
         真实云端数据仍由迁移完成后自动接管。权限、网络和其他云端错误继续明确提示。 */
      // A cloud-only table must never be looked up in the local database after
      // an RPC failure: that masks the real error as "table does not exist".
      if (method === 'POST' && /^\/attendance\/[^/]+\/rows$/.test(clean)) {
        const message = String(e.message || e);
        const missingRpc = /wb_save_attendance_rows/i.test(message)
          && /could not find|schema cache|does not exist/i.test(message);
        return { ok: false, error: missingRpc
          ? '云端考勤保存服务尚未就绪，请联系管理员补齐保存函数；当前勾选仍保留，请勿刷新页面'
          : '云端：' + message, code: 502, cloud: true };
      }
      if (requireInvigCloud || !isCloudSchemaUnavailable(e)) {
        return { ok: false, error: '云端：' + (e.message || e), code: 502, cloud: true };
      }
      /* 【诊断留痕】云端写入失败后静默退回本机会骗人：界面提示"已新增成功"，
         刷新后列表读的是云端，仍然是空的（2026-11-14 class_records 缺
         grade/teacher 列，POST 报 PGRST204 就是这么表现的）。
         写操作退回本机一律留一条警告，下次排查不用再猜。 */
      if (method !== 'GET') console.warn('[cloud] 云端写入失败，已退回本机数据：', method, clean, e);
      data = null;
    }
    /* null = 这个接口还没上云（统计 / 原件照片），继续往下走本地实现。
       其他值一律当云端结果返回，包括空数组 —— 空数组是"真的没有数据"，
       和 null 的"不归我管"必须分开，否则统计页会拿到空壳白屏。 */
    if (data !== null && data !== undefined) return { ok: true, data };
  }

  for (const r of R) {
    if (r.method !== method) continue;
    const m = r.re.exec(clean);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    try {
      const data = await r.fn({ params, query, body, opts });
      return { ok: true, data: data === undefined ? null : data };
    } catch (e) {
      if (e instanceof ApiError) return { ok: false, error: e.message, code: e.code, extra: e.extra };
      console.error('[localapi]', method, clean, e);
      return { ok: false, error: '本地处理失败：' + e.message, code: 500 };
    }
  }
  return { ok: false, error: '接口不存在（静态版）：' + method + ' ' + clean, code: 404 };
}

/* 哪些表已经迁到云端。推进时往这里加表名即可。

   【为什么 'attendance' 也要写进去】
   前端调的路径是 /attendance、/attendance/:id，而云端表叫 attendance_tables /
   attendance_rows。cloudRoute 里用 'attendance' 作为这一族的路由前缀。
   漏写它不会报错，只会安静地走本地逻辑 —— 表现为「云端有数据但页面是空的」，
   这种 bug 最难查，所以这里单独写一句提醒。 */
const CLOUD_TABLES = new Set([
  'class_records', 'invigilations',
  'attendance',        // 路由前缀：/attendance、/attendance/:id、/attendance/:id/rows
  'attendance_tables', // 前端删表走 /attendance_tables/:id
  'attendance_rows',
  'attachments',       // 路由前缀：/upload、/attachments、/attachments/:id/file
                       // 以及 /attendance/:id/photos（也走这张表）
]);

function isCloudSchemaUnavailable(error) {
  const msg = String(error?.message || error || '');
  return /schema\s+cache|could not query the database|relation .* does not exist|PGRST\d{3}/i.test(msg);
}

/* 云端是否可用。判断本身是同步的（读 localStorage），但 import 是异步的 ——
   如果网络抖动导致模块加载卡住，每个请求都会先停在这里。
   加一个 3 秒上限：超时就当"云端不可用"，掉回本地实现。
   宁可这一次走本地，也不要整个页面转圈。 */
async function cloudReady() {
  try {
    const m = await Promise.race([
      import('./cloud.js'),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 3000)),
    ]);
    return !!(m.cfg() && m.session());
  } catch { return false; }
}

/* 云端模式下取一张考勤表的完整详情（含 columns/meta/rows）。
   给统计、截图、导出这些"只读整表"的功能用 —— 它们原本读本地库，
   上云之后本地库是空的，直接调会报「考勤表不存在」。
   取不到就返回 null，调用方自己决定是报错还是给空结果。 */
/* ============ 附件 id 的「云前缀」约定 ============
   【为什么非要一个前缀】
   附件同时有本地流水号和云端自增 id，两套 id 都从 1 开始数。
   种子数据里本来就有 1/2/3（三个课件的附件），云端照片很容易也是 2 —— 撞上之后：
     · 删除：前端只知道一个 "2"，按 id 找本地能找到（是课件那条），
       于是走了本地删除，云端那张照片纹丝不动，界面却提示"已删除"。
     · 取正文：同上，会拿到另一个文件的内容。
   这类 bug 只在"本机恰好有一条同 id 的别的东西"时出现，
   开发机上大概率永远复现不了，到用户手里才炸。

   【做法】
   云端 id 一进前端就加前缀 "c"（cloud）：列表、上传返回值、迁移都用这个形式。
   这样 `c2` 和 `2` 永远分得开，判断归谁只要看有没有前缀，不用再猜。
   发送给 PostgREST 之前把前缀去掉 —— 云端的 id 列是 bigint，带 c 会报类型错误。 */
const CLOUD_ID = 'c';
const isCloudId = (v) => typeof v === 'string' && v.startsWith(CLOUD_ID);
const cloudNum = (v) => String(v).replace(/^c/i, '');
const asCloudId = (v) => CLOUD_ID + String(v).replace(/^c/i, '');

/* 这个附件 id 是本机的还是云端的？
   【为什么需要判断】删除接口只有 id，不带 owner_type。
   课件、发票的附件在本机；考勤的原表/照片已经在云上。
   判错方向的后果是实打实的：云端 id 拿到本地删（删不掉，界面却提示"已删除"），
   或者本地 id 发去云端删（可能删掉别人的一条）。

   【判据：本地有没有这条 + 它的 owner_type】
   只看「本地有没有」是不够的 —— 导入表格时，前端会先把这条附件的元数据
   写进本机库（那一刻云端还没建完），于是本地也有一条 owner_type=attendance、
   id 恰好等于云端 id 的记录。这时必须按 owner_type 判：考勤一律归云端。

   本机没有这条 → 肯定是云端（本地流水号不会凭空出现）。
   本机有这条 → 看 owner_type：attendance 走云端，其余（material/trip/avatar）走本地。 */
async function attachmentIsCloud(id) {
  if (!id) return false;
  /* 带前缀 = 一定是云端。这是主判据，不再需要猜。 */
  if (isCloudId(id)) return true;
  /* 老数据兜底：迁移前存下的考勤附件没有前缀，靠 owner_type 认。
     这段是给"还没迁移完"的过渡期用的，迁移完成后自然走不到。 */
  let local = null;
  try {
    const db = load();
    local = (db.attachments || []).find((a) => String(a.id) === String(id) && !a.deleted_at) || null;
  } catch { return false; }
  if (!local) return true;
  return local.owner_type === 'attendance';
}

async function cloudAttendanceDetail(id) {
  try {
    return await cloudRoute('GET', '/attendance/' + encodeURIComponent(id), {}, undefined) || null;
  } catch { return null; }
}

/* 云端版的整月/整年统计（PRD FR-STAT）。
   名册还在本机（teachers 没上云），所以名册照旧读本地，
   考勤表和明细从云端一次性取回来，再交给同一个 attAggregate 算。
   注意别退化成「一张表算一次」——一次请求循环几十次 REST 会慢到转圈。 */
async function cloudAttendanceStats(m, grade, year) {
  const { tables, rows } = await m.listAttendance({ grade, year });
  const byTable = new Map();
  for (const r of rows || []) {
    const k = String(r.table_id);
    if (!byTable.has(k)) byTable.set(k, []);
    byTable.get(k).push(attRowShape(r));
  }
  /* 确认状态存在 meta 里（线上表结构没加列），统计要靠它判断
     「已确认但格子还空着 = 未到」。不搬过来的话，云端统计的未到永远是 0。 */
  const tabs = (tables || [])
    .filter((t) => String(t.sheet_date || t.month || '').startsWith(year))
    .map((t) => ({ ...t, confirmed_at: safeJSON(t.meta, {}).confirmed_at || '' }));
  const roster = rowsOf('teachers').filter((t) => t.grade === grade && num(t.active) === 1);
  return attAggregate(grade, year, roster, tabs, (t) => ({
    columns: attCols(t),
    rows: byTable.get(String(t.id)) || [],
  }));
}


/* 云端路由。
   ────────────────────────────────────────────────────────────────────────────
   原来这里写死了 lessons，加一张表就要加一串 if。现在改成通用映射：
   「接口路径 → 云端表名」，路由本身不再关心具体是哪张表。

   为什么不直接把 /xxx 当表名用：
   有几处名字对不上 —— 比如前端调 /attendance/:id，云端表却叫 attendance_tables；
   /attendance/:id/rows 是 attendance_rows 且要带 table_id 过滤；
   删表前端走的是 /attendance_tables/:id，改表走的却是 /attendance/:id。
   这些差异放在映射表里最清楚，比散在 if 里好维护。

   【另一件必须在这里做的事：把云端行整成本地行的形状】
   本地版返回的考勤详情是「已经加工过的」：columns 是数组、meta 是对象、
   rows[].data 是对象，还多一个 photo_count。云端返回的是裸行。
   如果直接把裸行丢给前端，attendance.js 里 t.columns.slice() / r.data?.xx
   就会因为拿到字符串或 undefined 而崩 —— 而这类崩溃只有打开某张表时才出现，
   跑一遍首页根本发现不了。所以整形统一放在路由这一层，前端一行都不用改。 */
async function cloudRoute(method, clean, query, body) {
  const m = await import('./cloud.js');
  const seg = clean.split('/').filter(Boolean);   // ['lessons'] 或 ['lessons','12']
  const head = seg[0];
  const second = seg[1];
  const third = seg[2];

  /* ================= 附件 =================
     【为什么必须放在最前面】
     下面考勤那段是按 head 匹配的，`/attendance/9/photos` 的 second 是 '9'，
     会被「详情」分支抢先接走，然后**静默返回整张考勤表** —— 前端拿到一个
     对象当照片列表用，表现是「原件」面板空白但不报错。这类顺序错位的坑
     代码里已经踩过一次（见上面 rows 分支的注释），所以这里放最前。

     【两段式】
     列表只给元数据（文件名/大小/时间），不含 base64 正文；
     真要下载/看图时再走 /attachments/:id/file 单取这一条。
     一张表挂 10 张 1.5MB 的照片，旧写法一次列表就是 15MB。 */
  if (head === 'attachments') {
    /* 【只有 attendance 归云端，其他一律 return null 交给本地】
       这一条是必须的：attachments 这张表里同时躺着三类东西 ——
       考勤的原表/照片（已上云）、课件的附件、出差的报销发票（都还在本机）。
       要是这里不区分、一律转发云端，那么「课件 → 附件列表」会去云上按
       owner_type=material 查，查出来永远是空 —— 用户看到的是
       「我明明传过课件，一刷新就没了」，而本地那份其实一直好好躺着。

       【为什么看 query 而不是看 id】
       删除（DELETE /attachments/:id）只有 id，没有 owner_type。
       这时不能直接转发云端：id 是本地流水号时，云上可能压根没这条，
       或者（更糟）撞上别人的附件被删掉。所以先查本地这份，
       本地有就说明是本地的，走本地；本地没有才认为是云端的。
       两边 id 理论上会撞，但同一台设备上"先查本地"这个顺序是安全的：
       本机存过就一定是本机那条。 */
    const wantCloud = method === 'GET' && !second
      ? query.owner_type === 'attendance'
      : (method === 'POST' ? false : await attachmentIsCloud(second));
    if (!wantCloud) return null;

    /* 取正文：/attachments/:id/file —— 路径里的 id 带 c 前缀，发给云端前去掉 */
    if (method === 'GET' && second && third === 'file') {
      const url = await m.getAttachmentUrl(cloudNum(decodeURIComponent(second)));
      return { id: decodeURIComponent(second), url };
    }
    /* 列表：只元数据。url 统一补空串，保证「有 url 字段但为空」
       和本地版的形状一致 —— 前端到处是 esc(f.url)，拿到 undefined 会渲染成 'undefined' */
    if (method === 'GET' && !second) {
      const rows = await m.listAttachmentMeta('attendance', query.owner_id);
      return rows.map((r) => ({ ...r, id: asCloudId(r.id), url: '' }));
    }
    if (method === 'DELETE' && second) {
      return m.deleteAttachment(cloudNum(decodeURIComponent(second)));
    }
    throw new Error(`云端暂不支持：${method} ${clean}`);
  }

  /* ================= 考勤 ================= */
  if (head === 'attendance' || head === 'attendance_tables') {
    /* ---- 明细：/attendance/:id/rows ---- */
    if (head === 'attendance' && second && third === 'rows') {
      const tid = decodeURIComponent(second);
      if (method === 'GET') {
        const rows = await m.listRows('attendance_rows', { table_id: tid });
        return rows.map(attRowShape);
      }
      if (method === 'POST') {
        if (typeof m.saveAttendanceRows === 'function') {
          return m.saveAttendanceRows(tid, body?.rows || [], { dirty: body?.dirty !== false });
        }
        /* 前端只用批量形式 { rows: [...] }，单条也兼容一下 */
        const list = Array.isArray(body?.rows) ? body.rows : [body || {}];
        const ids = [];
        /* 【sort 必须在服务端算，不能让前端传】
           本地版是在写入时算「当前最大值 + 1」。云端这里同理：
           先读一次现有明细，拿到最大 sort，之后每插入一条自增。
           不这么做的话新行 sort 全是 undefined，
           数据库按 sort 排序时它们会排到最前面，
           表现是「新加的人跑到名单第一行去了」。 */
        let sortSeq = 0;
        let needSort = false;
        for (const r of list) {
          if (r && (r.id === undefined || r.id === null || String(r.id) === '')) { needSort = true; break; }
        }
        if (needSort) {
          const exist = await m.listRows('attendance_rows', { table_id: tid });
          sortSeq = exist.reduce((mx, x) => Math.max(mx, num(x.sort)), 0);
        }
        for (const r of list) {
          if (!r) continue;
          const row = { ...r, table_id: tid };
          const isNew = r.id === undefined || r.id === null || String(r.id) === '';
          if (isNew) {
            sortSeq += 1;
            row.sort = sortSeq;
          }
          if (!isNew) {
            let u = null;
            try {
              u = await m.updateRow('attendance_rows', r.id, row);
            } catch (e) {
              /* 这条明细已经在另一台设备上被删了。
                 不能因为一行找不到，就让整次「保存」失败 ——
                 老师在手机上勾完一保存就弹红字，只会以为数据坏了。
                 当成新行插进去，勾的内容照样留住。 */
              if (!/不存在|不属于|0 rows|PGRST116|no rows/i.test(e.message || '')) throw e;
            }
            if (u) { ids.push(u.id); continue; }
            /* 删了又原地复活：sort 也要补上，否则它排到队首 */
            sortSeq += 1;
            row.sort = sortSeq;
          }
          const c = await m.createRow('attendance_rows', row);
          ids.push(c.id);
        }
        /* 确认过的表又被改动 → 回「已修改·待确认」。dirty:false 表示
           用户只是点了个保存、一个格子都没动，不该把状态弄脏。 */
        if (body?.dirty !== false) {
          const t0 = await m.getRow('attendance_tables', tid).catch(() => null);
          const m0 = t0 ? safeJSON(t0.meta, {}) : null;
          if (m0 && m0.confirmed_at && !num(m0.confirm_dirty)) {
            await m.updateRow('attendance_tables', tid, { meta: { ...m0, confirm_dirty: 1 } }).catch(() => {});
          }
        }
        return { ids, saved: ids.length };
      }
      throw new Error(`云端暂不支持：${method} ${clean}`);
    }

    /* ---- 删表：前端走 /attendance_tables/:id ---- */
    if (head === 'attendance_tables' && method === 'DELETE' && second) {
      return m.deleteAttendanceTable(decodeURIComponent(second));
    }

    /* ---- 年级统计：GET /attendance/stats?grade=高一&year=2026 ----
       【必须排在「统计：/attendance/:id/stats」和「详情」之前】
       这两条一个判断 third==='stats'、一个只看 second，而这里的 second 恰好是
       字符串 'stats' —— 放到后面就会被当成"表 id 叫 stats"，返回「考勤表不存在」。 */
    if (head === 'attendance' && method === 'GET' && second === 'stats') {
      const grade = String(query.grade || '');
      const year = String(query.year || String(new Date().getFullYear()));
      if (!grade) throw new Error('要指定年级');
      if (!/^\d{4}$/.test(year)) throw new Error('年份不对');
      return cloudAttendanceStats(m, grade, year);
    }

    /* ---- 统计：必须在「详情」之前判断 ----
       纯计算，详情从云端取，算完直接返回。
       为什么放最前面：下面那个「详情」分支只判断 `second`，
       /attendance/9/stats 的 second 就是 9，会被它先拦下来，
       于是统计接口返回的是整张表。这种顺序错位不会报错，只会静默返回错数据。 */
    if (head === 'attendance' && method === 'GET' && second && third === 'stats') {
      const d = await cloudAttendanceDetail(decodeURIComponent(second));
      if (!d) throw new Error('考勤表不存在');
      return attStats(d.id, d);
    }

    /* ---- 原件照片：/attendance/:id/photos ----
       【必须放在「详情」分支之前】详情只判断 second，会把 /attendance/9/photos
       当成 /attendance/9 返回整张表。放这里之前先看清顺序。 */
    if (head === 'attendance' && second && third === 'photos') {
      const tid = decodeURIComponent(second);
      if (method === 'GET') {
        const list = await m.listAttachmentMeta('attendance', tid);
        /* url 补空串：前端仍按老形状读，只是正文要另外取。
           id 加 c 前缀：和本地附件（1/2/3…）彻底分开，删除/取正文才不会认错人。 */
        return list.map((a) => ({
          id: asCloudId(a.id), name: a.name, mime: a.mime, size: a.size,
          created_at: a.created_at, url: '',
        }));
      }
      if (method === 'POST') {
        const files = body?.files || [];
        if (!files.length) fail(400, '没有收到图片');
        const saved = [];
        for (const f of files) {
          if (!/^image\//i.test(f.mime || '')) fail(400, '只能是图片（jpg / png / heic）');
          checkAttachSize(f.filename, byteLen(f.data));
          const dataUrl = await blobToDataURL(f.data, f.mime);
          const row = await m.createAttachment({
            owner_type: 'attendance', owner_id: Number(tid),
            name: f.filename, mime: f.mime, size: byteLen(f.data), url: dataUrl,
          });
          saved.push({ id: asCloudId(row.id), url: '', name: f.filename, mime: f.mime, size: byteLen(f.data) });
        }
        return saved;
      }
    }

    /* ---- 详情：/attendance/:id ---- */
    if (method === 'GET' && second) {
      const id = decodeURIComponent(second);
      const t = await m.getRow('attendance_tables', id);
      if (!t) throw new Error('考勤表不存在（可能已在另一台设备上删除）');
      const rows = await m.listRows('attendance_rows', { table_id: id });
      /* 照片张数：卡片上那个「原件 N」以前写死 0，用户明明存了照片却显示 0，
         只好点进去才发现有。这里顺手数一下（只取元数据，很轻）。 */
      const photos = await m.listAttachmentMeta('attendance', id).catch(() => []);
      return attDetailShape(t, rows.map(attRowShape), photos.length);
    }

    /* ---- 列表：/attendance ---- */
    if (method === 'GET' && !second) {
      const { tables, rows } = await m.listAttendance(query);
      return attListShape(tables, rows);
    }

    /* ---- 新建：/attendance ---- */
    if (method === 'POST' && !second) {
      const sheetType = attendanceType(body?.sheet_type, body?.kind);
      const cols = Array.isArray(body?.columns) && body.columns.length
        ? body.columns : defaultCols(sheetType);
      const meta = {
        periods: body?.periods || '',
        year: String(body?.sheet_date || '').slice(0, 4) || String(new Date().getFullYear()),
        weekday: body?.weekday || '',
        ...(body?.meta || {}),
        ...(body?.sheet_date && String(body?.grade || '').trim()
          ? { day_key: attendanceDayKey(body.sheet_date, String(body.grade).trim(), sheetType) }
          : {}),
      };
      const grade = String(body?.grade || '').trim();
      if (!grade) throw new Error('请先创建年级');
      const row = await m.createRow('attendance_tables', {
        ...body,
        kind: sheetType,
        sheet_type: sheetType,
        name: body?.name || '新建考勤表',
        month: body?.month || String(body?.sheet_date || todayStr()).slice(0, 7),
        grade,
        sheet_date: body?.sheet_date || '',
        weekday: body?.weekday || '',
        periods: body?.periods || '',
        subject: body?.subject || '',
        columns: cols,
        meta,
      });
      /* 返回也整成本地形状：前端紧接着就会用 r.columns / r.meta */
      return { ...row, columns: cols, meta };
    }

    /* ---- 改表：/attendance/:id ---- */
    if ((method === 'PATCH' || method === 'PUT') && second) {
      const patch = { ...(body || {}) };
      const expectedUpdatedAt = patch.expected_updated_at;
      delete patch.expected_updated_at;
      /* 前端改类型时只送 sheet_type，DB 里的 kind 要跟着变：
         列表页按 sheet_type 分组、统计页按 kind 分支，不同步就会打架。 */
      if ('sheet_type' in patch || 'kind' in patch) {
        const normalized = attendanceType(patch.sheet_type, patch.kind);
        patch.sheet_type = normalized;
        patch.kind = normalized;
      }
      /* 确认过的表改了表头（日期/节次/列）→ 回到「已修改·待确认」。
         【必须比较内容而不是"有没有传这个字段"】
         前端每次保存都会顺手 PATCH 一次 {columns}（列定义随保存一起落库），
         按"传了就算改"判断的话，确认完随便点个保存就变成待重新确认了。 */
      const prev = await m.getRow('attendance_tables', decodeURIComponent(second));
      const migration = patch.migration === true;
      delete patch.migration;
      if (prev) {
        const pm = safeJSON(prev.meta, {});
        const norm = (k, v) => (k === 'columns' ? JSON.stringify(attCols({ columns: v })) : String(v ?? ''));
        const touchedKeys = ['columns', 'sheet_date', 'weekday', 'periods', 'grade', 'name']
          .filter((k) => k in patch && norm(k, patch[k]) !== norm(k, prev[k]));
        if (!migration && pm.confirmed_at && touchedKeys.length) {
          patch.meta = { ...pm, confirm_dirty: 1 };
        }
      }
      const id = decodeURIComponent(second);
      const row = expectedUpdatedAt !== undefined
        ? await m.updateAttendanceTable(id, patch, expectedUpdatedAt)
        : await m.updateRow('attendance_tables', id, patch);
      return { ...row, columns: attCols(row), meta: safeJSON(row.meta, {}) };
    }

    /* ---- 确认生成：/attendance/:id/confirm（PRD FR-TABLE-4/5）----
       确认之后仍然可以改，改完再确认一次即可覆盖。 */
    if (head === 'attendance' && method === 'POST' && second && third === 'confirm') {
      const id = decodeURIComponent(second);
      const t = await m.getRow('attendance_tables', id);
      if (!t) throw new Error('考勤表不存在');
      const prevM = safeJSON(t.meta, {});
      const meta = workspaceConfirmation(prevM, body);
      if (!isChildWorkspaceConfirmation(body)) {
        const audit = Array.isArray(prevM.audit) ? prevM.audit.slice(-19) : [];
        audit.push({ at: nowISO(), action: prevM.confirmed_at ? 'reconfirm' : 'confirm', dirty: num(prevM.confirm_dirty) ? 1 : 0 });
        Object.assign(meta, { confirmed_at: nowISO(), confirm_dirty: 0, audit });
      }
      const row = body?.expected_updated_at === undefined
        ? await m.updateRow('attendance_tables', id, { meta })
        : await m.updateAttendanceTable(id, { meta }, body.expected_updated_at);
      return { ...row, columns: attCols(row), meta, confirm_state: attConfirmState(meta) };
    }

    /* ---- 粘贴导入：/attendance/:id/import ---- */
    if (head === 'attendance' && second && third === 'import') {
      /* 解析逻辑原样复用本地版，只在落库前换成云端写入 ——
         表头识别、列对齐这些规则改一次就够，不该有第二个版本。 */
      const t = await m.getRow('attendance_tables', decodeURIComponent(second));
      if (!t) throw new Error('考勤表不存在');
      const text = String(body?.text || '');
      const grid = Array.isArray(body?.grid) && body.grid.length ? body.grid : parseClipboardTable(text);
      const columns = Array.isArray(body?.columns) && body.columns.length ? body.columns : attCols(t);
      const header = grid[0] || [];
      const isHeader = header.some((h) => /日期|姓名|老师|星期|签到|时间|状态|备注/.test(String(h)));
      const bodyRows = isHeader ? grid.slice(1) : grid;
      const mapName = isHeader ? header.findIndex((h) => /姓名|老师|教师/.test(String(h))) : 0;
      const exist = await m.listRows('attendance_rows', { table_id: t.id });
      let sort = exist.reduce((mx, r) => Math.max(mx, num(r.sort)), 0);
      const batch = [];
      for (const line of bodyRows) {
        if (!line.length || line.every((c) => !String(c).trim())) continue;
        const teacher = String(line[mapName] ?? line[0] ?? '').trim();
        if (!teacher) continue;
        const data = {};
        if (isHeader) {
          columns.forEach((c) => {
            const idx = header.findIndex((h) => String(h).replace(/\s/g, '') === String(c.label).replace(/\s/g, ''));
            if (idx >= 0) data[c.key] = String(line[idx] ?? '').trim();
          });
        } else {
          columns.forEach((c, i) => { if (i + 1 < line.length) data[c.key] = String(line[i + 1]).trim(); });
        }
        sort += 1;
        batch.push({ table_id: t.id, teacher, subject: '', data, sort });
      }
      if (batch.length) await m.createRows('attendance_rows', batch);
      return { added: batch.length, detected_header: isHeader, columns };
    }

    /* ---- 粘贴表格批量建表：/attendance/commit ---- */
    if (head === 'attendance' && method === 'POST' && second === 'commit') {
      return commitAttendanceCloud(m, body);
    }

    /* ---- 原件照片：走上面 /attendance/:id/photos 分支，这里不再 return null ---- */

    throw new Error(`云端暂不支持：${method} ${clean}`);
  }

  /* ================= 课时：汇总 / 对账单 / 结算 =================
     【为什么必须单独一段】
     这几条路径的第二段是 summary / statement / settle / unsettle，
     落到下面的「单表通用」时会被当成「id = summary 的那条记录」，
     于是 GET /lessons/summary 直接抛「云端暂不支持」——
     上课记录页拿不到汇总，整页只剩「加载失败，请刷新重试」。
     汇总的算法仍然复用本地那份 buildLessonSummary，只是把数据源换成云端行。 */
  if (head === 'lessons') {
    const monthOk = /^\d{4}-\d{2}$/.test(String(query.month || body?.month || ''));
    const month = monthOk ? String(query.month || body?.month) : cnDate().slice(0, 7);

    if (method === 'GET' && (second === 'summary' || second === 'statement')) {
      const rows = (await m.listLessons({ month }))
        .filter((r) => String(r.date || '').startsWith(month))
        .sort((a, b) => String(a.date).localeCompare(String(b.date)) || num(a.period_no) - num(b.period_no));
      if (second === 'summary') return lessonSummaryPayload(month, rows);
      const price = Number(currentUser().settings?.lesson?.pricePerHour) || 30;
      return { month, price, summary: buildLessonSummary(rows, price), rows };
    }

    if (method === 'POST' && (second === 'settle' || second === 'unsettle')) {
      const isSettle = second === 'settle';
      const mth = String(body?.month || '');
      const name = String(body?.name || '').trim();
      const direction = body?.direction === 'in' ? 'in' : 'out';
      const ids = Array.isArray(body?.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
      if (!/^\d{4}-\d{2}$/.test(mth)) fail(400, '月份格式不对');
      if (isSettle && !name && !ids.length) fail(400, '缺少结算对象');
      const targetType = direction === 'out' ? '替他人上' : '他人替我上';
      const now = nowISO();
      let n = 0;
      for (const r of (await m.listLessons({ month: mth }))) {
        if (r.sub_type !== targetType) continue;
        if (isSettle ? !!r.settled_at : !r.settled_at) continue;
        const hit = ids.length
          ? ids.includes(Number(r.id))
          : (String(r.date || '').startsWith(mth + '-') && (String(r.peer_name || '') === name || String(r.orig_teacher || '') === name));
        if (!hit) continue;
        await m.updateRow('lessons', r.id, isSettle
          ? { settled_at: now, settle_key: (name || '') + '|' + mth }
          : { settled_at: null, settle_key: '' });
        n += 1;
      }
      return isSettle
        ? { settled: n, name, month: mth, direction, scope: ids.length ? 'ids' : 'month' }
        : { unsettled: n, scope: ids.length ? 'ids' : 'month' };
    }
  }

  /* ================= 单表通用：/invigilations、/invigilations/:id ================= */
  const table = head;
  if (!CLOUD_TABLES.has(table)) throw new Error('该表还没接云端：' + table);

  if (method === 'GET' && !second) return m.listRows(table, query);
  if (method === 'POST' && !second) {
    if (Array.isArray(body)) return m.createRows(table, body);
    return m.createRow(table, body || {});
  }
  if ((method === 'PATCH' || method === 'PUT') && second) {
    return m.updateRow(table, decodeURIComponent(second), body || {});
  }
  if (method === 'DELETE' && second) return m.deleteRow(table, decodeURIComponent(second));
  throw new Error(`云端暂不支持：${method} ${clean}`);
}

/* ---------- 云端行 → 本地行形状 ----------
   下面三个函数是「接口契约」的唯一落点：本地版的 attTablesList /
   attTableDetail / attCols 吐什么形状，这里就得吐什么形状。
   改其中任何一个，都要顺手回去看一眼对应的本地实现。 */
function attRowShape(r) {
  return { ...r, data: safeJSON(r.data, {}) };
}

/* 确认状态（PRD FR-TABLE-4/5）。云端 attendance_tables 是线上已有的表，
   加列要改数据库 schema，所以状态存在 meta（jsonb）里：
   meta.confirmed_at = 确认时间，meta.confirm_dirty = 确认后又改过。 */
function attConfirmState(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  if (!m.confirmed_at) return 'none';
  return num(m.confirm_dirty) ? 'modified' : 'confirmed';
}

function attListShape(tables, rows) {
  const byTable = new Map();
  for (const r of rows) {
    const k = String(r.table_id);
    if (!byTable.has(k)) byTable.set(k, []);
    byTable.get(k).push(r);
  }
  return (tables || []).map((t) => {
    const mine = byTable.get(String(t.id)) || [];
    const cols = attCols(t);
    let leaveCount = 0; let unchecked = 0; const leaveNames = [];
    for (const r of mine) {
      const d = safeJSON(r.data, {});
      const isLeave = Object.entries(d).some(([k, v]) => /请假/.test(k) && v === '1');
      if (isLeave) { leaveCount += 1; leaveNames.push(r.teacher); }
      const anyChecked = cols.some((c) => c.type === 'check' && /上课|坐班|签到|教研|听课/.test(c.label) && d[c.key] === '1');
      if (!anyChecked && !isLeave) unchecked += 1;
    }
    const subjects = [...new Set(mine.map((r) => r.subject).filter(Boolean))];
    const meta = safeJSON(t.meta, {});
    return {
      ...t,
      sheet_type: tableTypeOf(t),
      columns: cols,
      meta,
      confirm_state: attConfirmState(meta),
      confirmed_at: meta.confirmed_at || '',
      row_count: mine.length,
      subjects,
      summary: { leave: leaveCount, leave_names: leaveNames.slice(0, 6), none: unchecked },
    };
  }).sort((a, b) => String(b.sheet_date || '').localeCompare(String(a.sheet_date || ''))
    || Number(b.id) - Number(a.id));
}

function attDetailShape(t, rows, photoCount) {
  const meta = safeJSON(t.meta, {});
  return {
    ...t,
    sheet_type: tableTypeOf(t),
    columns: attCols(t),
    meta,
    confirm_state: attConfirmState(meta),
    confirmed_at: meta.confirmed_at || '',
    /* 原件照片张数。以前写死 0，卡片上的「原件 N」永远是 0，
       明明存了照片也不显示，只能点进去才发现。现在由调用方数好传进来。
       传不进来（老调用点）就退回 0，不会崩。 */
    photo_count: Number(photoCount) || 0,
    rows: rows.slice().sort((a, b) => (num(a.sort) - num(b.sort)) || Number(a.id) - Number(b.id)),
  };
}

/* 粘贴表格 → 建表 + 铺明细，全在云端。
   【为什么不能直接用本地 commitAttendanceSheet】
   它一半逻辑是"算 id"（找 max(id)+1、维护 sort 快照），那是本地版的生存方式；
   云端 id 由数据库发，算 id 反而会撞。所以这里只保留业务规则：
   同名教师合并、新建表时顺手补教师名册、meta 记来源文件名。 */
async function commitAttendanceCloud(m, body) {
  const rows = dedupeAttendanceRows(Array.isArray(body?.rows) ? body.rows : []).rows;
  if (!rows.length) throw new Error('没有可导入的数据');
  const sheetType = attendanceType(body?.sheet_type, body?.kind);
  const grade = String(body?.grade || '').trim();
  if (!grade) throw new Error('请先创建年级');
  const year = String(body?.year || new Date().getFullYear());
  const month = String(body?.month || '').padStart(2, '0') || String(new Date().getMonth() + 1).padStart(2, '0');
  const day = String(body?.day || '').padStart(2, '0') || String(new Date().getDate()).padStart(2, '0');
  const dateStr = body?.sheet_date || `${year}-${month}-${day}`;
  const periods = String(body?.periods || '');
  const typeName = sheetType === 'research' ? '老师教研签到表' : sheetType === 'class' ? '老师上课检查表' : '老师坐班表';
  const name = String(body?.name || '').trim() || `${year}年${grade}${typeName}`;
  const columns = Array.isArray(body?.columns) && body.columns.length ? body.columns : defaultCols(sheetType);
  const meta = {
    periods, year, weekday: body?.weekday || '', source: body?.source || 'upload',
    filename: body?.filename || '', imported_at: nowISO(), imported_rows: rows.length,
    day_key: attendanceDayKey(dateStr, grade, sheetType),
  };

  let tableId = Number(body?.table_id) || 0;
  if (!tableId) {
    const current = await m.listAttendance({ grade, sheet_date: dateStr });
    const existing = current.tables.find((table) => tableTypeOf(table) === sheetType);
    if (existing) tableId = Number(existing.id) || 0;
  }

  if (tableId) {
    /* ---- 往已有表里追加 / 覆盖 ---- */
    const t = await m.getRow('attendance_tables', tableId);
    if (!t) throw new Error('目标表不存在');
    const exist = await m.listRows('attendance_rows', { table_id: tableId });
    const byName = new Map(exist.map((r) => [`${String(r.teacher || '').trim()}\u0000${String(r.subject || '').trim()}`, r]));
    let sort = exist.reduce((mx, r) => Math.max(mx, num(r.sort)), 0);
    let updated = 0; let added = 0;
    for (const row of rows) {
      const nm = String(row.teacher || '').trim();
      if (!nm) continue;
      const old = byName.get(`${nm}\u0000${String(row.subject || '').trim()}`);
      if (old) {
        /* 合并而不是覆盖：老表里已经勾过的格子要留住，
           新导入只补它带来的那几列。 */
        const merged = { ...safeJSON(old.data, {}), ...(row.data || {}) };
        await m.updateRow('attendance_rows', old.id, {
          data: merged,
          subject: String(row.subject || old.subject || ''),
        });
        updated += 1;
      } else {
        sort += 1;
        await m.createRow('attendance_rows', {
          table_id: tableId, teacher: nm, subject: String(row.subject || ''),
          data: row.data || {}, sort,
        });
        added += 1;
      }
    }
    await m.updateRow('attendance_tables', tableId, { columns, meta });
    return { table_id: tableId, added, updated, merged: true };
  }

  /* ---- 新建整张表 ---- */
  const t = await m.createRow('attendance_tables', {
    kind: sheetType, sheet_type: sheetType, name, grade,
    month: `${year}-${month}`, sheet_date: dateStr,
    weekday: body?.weekday || '', periods, subject: body?.subject || '',
    columns, meta,
  });
  const newId = t.id;

  /* 名册补齐：老师上传一张表，往往名册还是空的。
     顺手把他表里的人补进当前年级名册，下次建表就能一键铺名单。 */
  let rosterAdded = 0;
  try {
    const teachers = sheetType === 'class' ? [] : await m.listRows('teachers', { grade }).catch(() => []);
    if (Array.isArray(teachers) && teachers.length >= 0 && m.TABLES?.teachers) {
      const have = new Set(teachers.map((x) => `${String(x.name || '').trim()}\u0000${String(x.subject || '').trim()}`));
      let sort = teachers.reduce((mx, x) => Math.max(mx, num(x.sort)), 0);
      const add = [];
      for (const row of rows) {
        const nm = String(row.teacher || '').trim();
        const subject = String(row.subject || '').trim();
        const identity = `${nm}\u0000${subject}`;
        if (!nm || !subject || have.has(identity)) continue;
        have.add(identity); sort += 1;
        add.push({ grade, name: nm, subject, sort, active: 1 });
      }
      if (add.length) { await m.createRows('teachers', add); rosterAdded = add.length; }
    }
  } catch { /* 名册补不上不影响导入本身 */ }

  /* 明细批量一次写：一张表四五十行，逐条就是四五十次往返 */
  const batch = [];
  let sort = 0;
  for (const row of rows) {
    const nm = String(row.teacher || '').trim();
    if (!nm) continue;
    sort += 1;
    batch.push({ table_id: newId, teacher: nm, subject: String(row.subject || ''), data: row.data || {}, sort });
  }
  if (batch.length) {
    /* PostgREST 单次请求有限制，按 200 条一批切开 */
    for (let i = 0; i < batch.length; i += 200) {
      await m.createRows('attendance_rows', batch.slice(i, i + 200));
    }
  }

  return { table_id: newId, added: batch.length, updated: 0, merged: false, roster_added: rosterAdded };
}

/* ============================ 小工具 ============================ */
function safeJSON(s, dflt) {
  if (Array.isArray(s)) return s;
  if (typeof s === 'object') return s || dflt;
  try { return JSON.parse(s || 'null') ?? dflt; } catch { return dflt; }
}

/* 给「复活一条已删记录」找一个不冲突的 id。
   直接用 max(id)+1 会跟 db.seqs 里的计数器脱节，后续新建又可能撞上，
   所以这里同时把计数器推高。 */
function nextFreeId(db, table) {
  const arr = Array.isArray(db[table]) ? db[table] : [];
  const key = 'id:' + table;
  const max = arr.reduce((m, x) => Math.max(m, num(x.id)), 0);
  const seq = Math.max(num(db.seqs?.[key]), max) + 1;
  db.seqs = db.seqs || {};
  db.seqs[key] = seq;
  return seq;
}

function blobToDataURL(data, mime) {
  return new Promise((resolve) => {
    /* f.data 可能是 ArrayBuffer / Uint8Array / Blob / 字符串 */
    const blob = data instanceof Blob ? data : new Blob([data], { type: mime || 'application/octet-stream' });
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result || ''));
    fr.onerror = () => resolve('');
    fr.readAsDataURL(blob);
  });
}

/* 拿一个示例课件的文本内容（学生端「下载」用，没有真实文件时兜底） */
export function getSeedFileText(path) {
  const db = load();
  return (db.meta.seedFiles || {})[path] || '';
}

/* 给前端读的「当前是不是静态版」标记 */
export const STATIC_MODE = true;
