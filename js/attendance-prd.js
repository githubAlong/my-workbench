import { api, classPicker, esc, toast, confirmDialog, saveBlob } from './core.js';
import { icon } from './ui.js';
import { createSlot } from './attday.js';
import { makeXlsx } from './attendance.js';
import { voiceSheet } from './attvoice.js';
import { cleanPeriodTime, getCanonicalPeriodNumber, normalizeTimetablePeriods } from './timetable-periods.mjs';
import { parseRosterFile, parseRosterText } from './roster-batch.mjs';
import { ROSTER_SUBJECTS } from './roster-structure.mjs';
import {
  DEFAULT_PERIODS, LEAVE_TYPES, ATTENDANCE_COLUMNS, buildAttendanceExportGrid, parseLeaveDuration, formatLeaveDuration,
  nextTriState, activeLeavesFor, deriveRosterState, calculateDailySummary,
  matchesAttendancePeriod, deriveTableGridState, updateTeacherGrid, mergeTeacherGridRows, matchesGridTeacher, paginateExportGrid,
  splitAttendanceExportGrid,
} from './attendance-prd-domain.mjs';

const TABS = [
  ['roster','花名册'],['seat','坐班表'],['class','上课表'],
  ['research','教研表'],['leave','请假表'],['summary','汇总表'],
];
const ATTENDANCE_STATE_KEYS = ['sit','class','listen','research'];
const WORKSHEET_KEYS = {
  seat:[...ATTENDANCE_STATE_KEYS,'leave'], class:['class','listen'], research:['research'], leave:['leave'],
};
const GRID_STATE_LABELS = { sit:'坐班', class:'上课', listen:'听课', research:'教研', leave:'请假' };
/* 「生成班表」下拉的四个目标表；按钮文字跟着当前选择走，
   否则一直写「生成班表」，用户看不出到底会生成哪一张。 */
const GENERATE_LABELS = { seat:'坐班表', class:'上课表', research:'教研表', leave:'请假表' };
const TODAY = () => new Date().toLocaleDateString('en-CA',{timeZone:'Asia/Shanghai'});
const rowData = (r) => r?.data && typeof r.data === 'object' ? r.data : {};
const objectValue = (value) => {
  if (value && typeof value === 'object') return value;
  try { const parsed = JSON.parse(String(value || '')); return parsed && typeof parsed === 'object' ? parsed : {}; }
  catch { return {}; }
};
/* 按键名排序后再序列化：判断「云端这行和本地这行内容是否一模一样」用，
   顺序不同不能算不同，否则每次都会误判成真冲突。 */
const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => { out[key] = stableValue(value[key]); return out; }, {});
  }
  return value;
};
const SUMMER_SCHEDULE = '夏令时课表';
const WINTER_SCHEDULE = '冬令时课表';
const FALLBACK_PERIOD_TIMES = {
  [SUMMER_SCHEDULE]: {
    0:['07:00','07:50'],1:['08:00','08:45'],2:['08:55','09:40'],3:['09:50','10:35'],
    4:['10:55','11:40'],5:['14:10','14:55'],6:['15:05','15:50'],7:['16:00','16:45'],
    8:['16:55','17:40'],9:['17:50','18:35'],10:['19:00','19:45'],
  },
  [WINTER_SCHEDULE]: {
    0:['07:20','08:00'],1:['08:00','08:40'],2:['08:50','09:30'],3:['10:00','10:40'],
    4:['10:50','11:30'],5:['11:40','12:20'],6:['14:10','14:50'],7:['15:20','16:00'],
    8:['16:15','16:55'],9:['17:05','17:45'],10:['19:10','19:55'],
  },
};
const escAttr = esc;

async function chooseResearchAttendees(members, selected = members){
  return new Promise(resolve=>{
    const chosen=new Set(selected);
    const dialog=document.createElement('div');dialog.className='aprd-dialog';
    dialog.innerHTML='<div class="aprd-editor"><h3>教研签到 · 勾选到场教师</h3><div class="aprd-check-list">'+members.map(name=>'<label style="display:flex;grid-template-columns:auto 1fr;align-items:center"><input type="checkbox" value="'+esc(name)+'" '+(chosen.has(name)?'checked':'')+'> '+esc(name)+'</label>').join('')+'</div><div class="aprd-foot"><button data-cancel>取消</button><button class="primary" data-ok>确定登记</button></div></div>';
    document.body.append(dialog);
    dialog.querySelector('[data-cancel]').onclick=()=>{dialog.remove();resolve(null);};
    dialog.querySelector('[data-ok]').onclick=()=>{const picked=[...dialog.querySelectorAll('input:checked')].map(x=>x.value);dialog.remove();resolve(picked);};
  });
}


export async function renderAttendancePRD(root, { grade: initialGrade = '' } = {}) {
  let grades = [], grade = initialGrade;
  let date = TODAY(), period = 0, tab = 'roster', search = '', subject = '', department = '', employment = '';
  let allGrades = !initialGrade;
  let rosterTeachers = [];
  let isComposingSearch = false;
  let teachers = [], allTeachers = [], tables = [], details = {}, leaveRecords = [], prefs = {};
  let timetableSettings = {}, timetableCourses = [], timetablePeriods = [], periodTimeEdits = {};
  let showAddTeacher = false;
  /* 「生成班表」下拉里选中的表类型：确认生成时用它，不再用原生 select。 */
  let generateType = 'seat', generating = false;
  let showLeaveRecords = false;
  const draftViews = new Set();
  /* 坐班表默认只读；进入编辑后才开启表内操作。 */
  let seatEditing = false;
  let seatEditSnapshot = null;
  let watermarkOn = false, watermarkText = '';
  const draftCache = new Map();
  const currentScheduleType = () => {
    try {
      const saved = objectValue(typeof window !== 'undefined' ? window.localStorage?.getItem('wb_timetable_view_v1') : '');
      return saved.type === WINTER_SCHEDULE ? WINTER_SCHEDULE : SUMMER_SCHEDULE;
    } catch { return SUMMER_SCHEDULE; }
  };
  const resolvePeriodRange = (number) => {
    const periodNo = Number(number);
    if (periodNo === 0) return ['00:00','23:59'];
    const scheduleType = currentScheduleType();
    const periodTimes = objectValue(timetableSettings.periodTimes);
    const periodDefinitions = objectValue(timetableSettings.periodDefinitions);
    const courseTypes = objectValue(timetableSettings.courseTypes);
    const definitionRows = [
      ...(Array.isArray(periodDefinitions[scheduleType + '|' + grade]) ? periodDefinitions[scheduleType + '|' + grade] : []),
      ...(Array.isArray(periodDefinitions[scheduleType + '|全部']) ? periodDefinitions[scheduleType + '|全部'] : []),
    ];
    const configuredPeriod = definitionRows.find(item => Number(item.period_no) === periodNo);
    const normalizedPeriods = normalizeTimetablePeriods(timetablePeriods, {periodTimes,scheduleType});
    const sharedPeriod = normalizedPeriods.find(item =>
      Number(getCanonicalPeriodNumber(item,{periodTimes,scheduleType}) ?? item.period_no) === periodNo
    );
    const course = timetableCourses.find(item => {
      const itemGrade = String(item.grade || '').trim();
      const active = (!item.start_date || date >= String(item.start_date).slice(0,10))
        && (!item.end_date || date <= String(item.end_date).slice(0,10));
      const itemType = courseTypes[String(item.id)] || SUMMER_SCHEDULE;
      const itemPeriod = getCanonicalPeriodNumber(item,{periodTimes,scheduleType});
      return active && itemType === scheduleType
        && (!itemGrade || itemGrade === '全部' || itemGrade === '全体' || itemGrade === grade)
        && Number(itemPeriod) === periodNo
        && cleanPeriodTime(item.start_time) && cleanPeriodTime(item.end_time);
    });
    const override = objectValue(periodTimes[scheduleType])?.[String(periodNo)] || {};
    const fallback = FALLBACK_PERIOD_TIMES[scheduleType]?.[periodNo] || [];
    const defaultPeriod = DEFAULT_PERIODS.find(item => Number(item.no) === periodNo) || {};
    const start = cleanPeriodTime(override.start_time) || cleanPeriodTime(course?.start_time)
      || cleanPeriodTime(configuredPeriod?.start_time) || cleanPeriodTime(sharedPeriod?.start_time)
      || fallback[0] || cleanPeriodTime(defaultPeriod.start) || '08:00';
    const end = cleanPeriodTime(override.end_time) || cleanPeriodTime(course?.end_time)
      || cleanPeriodTime(configuredPeriod?.end_time) || cleanPeriodTime(sharedPeriod?.end_time)
      || fallback[1] || cleanPeriodTime(defaultPeriod.end) || '08:45';
    const editKey = [date,scheduleType,grade,periodNo].join('|');
    const edited = periodTimeEdits[editKey];
    return edited ? [edited.start || start, edited.end || end] : [start,end];
  };
  let busy = false;
  const load = async () => {
    if (busy) return; busy = true;
    try {
      const [g, roster, me, courses, periods] = await Promise.all([
        api.get('/grades'), api.get('/teachers',{active:'all'}),
        api.get('/me').catch(()=>({user:{settings:{}},settings:{}})),
        api.get('/courses').catch(()=>[]), api.get('/periods').catch(()=>[]),
      ]);
      rosterTeachers = roster.list || [];
      grades = [...new Set([...(g.grades || []),...rosterTeachers.map(teacher=>teacher.grade).filter(Boolean)])];
      if(!grades.includes(grade)){grade=grades[0] || '';allGrades=true;}
      allTeachers = rosterTeachers.filter(teacher=>teacher.grade===grade);
      teachers = allTeachers.filter(t => Number(t.active ?? 1) === 1);
      tables = grade ? await api.get('/attendance',{grade,sheet_date:date}) || [] : [];
      const userSettings = objectValue(me.user?.settings ?? me.settings);
      timetableSettings = objectValue(userSettings.timetable);
      timetableCourses = Array.isArray(courses) ? courses : [];
      timetablePeriods = Array.isArray(periods) ? periods : [];
      prefs = objectValue(userSettings.attendanceWorkspace);
      leaveRecords = Array.isArray(prefs.leaves) ? prefs.leaves : [];
      details = {};
      for (const type of ['seat','class','research']) {
        const t = tables.find(x => (x.sheet_type || x.kind) === type && !x.deleted_at);
        if (t) details[type] = await api.get('/attendance/'+t.id);
      }
      paint();
    } catch(e) {
      root.innerHTML = '<div class="att-work-error">'+esc(e.message || '考勤数据加载失败')+'</div>';
    } finally { busy = false; }
  };
  const savePrefs = async (patch) => {
    const next = {...prefs,...patch};
    const result = await api.patch('/me',{settings:{attendanceWorkspace:next}});
    prefs = result?.user?.settings?.attendanceWorkspace || next;
  };
  const getTable = async (type, { seedClass = true } = {}) => {
    let t = details[type];
    if (!t) {
      t = await createSlot({date,grade,type,period:String(period)});
      t = await api.get('/attendance/'+t.id);
      details[type] = t;
    }
    if (type === 'class' && seedClass) {
      const rows = Array.isArray(t.rows) ? t.rows.slice() : [];
      let changed = false;
      for (const teacher of teachers) {
        const hasPeriodRow = rows.some(row => {
          const data = rowData(row), record = data.__classRecord || {};
          return !data.__deleted && row.teacher === teacher.name
            && Number(record.period ?? period) === Number(period);
        });
        if (hasPeriodRow) continue;
        let row = rows.find(item => item.teacher === teacher.name
          && !rowData(item).__classRecord && !rowData(item).__deleted);
        if (!row) {
          row = {teacher:teacher.name,subject:teacher.subject||'',data:{}};
          rows.push(row);
        }
        row.data = {...rowData(row),__classRecord:{
          class_name:'',period:Number(period),status:'u',listeners:[],remark:'',
        }};
        changed = true;
      }
      if (changed) {
        await saveRows('class',t,rows);
        t = await api.get('/attendance/'+t.id);
        details[type] = t;
      }
    }
    return t;
  };
  /* 表头版本就地同步：PATCH 表头、写明细（表上有 touch 触发器，已确认的表还会改
     meta.confirm_dirty）都会推进云端的 updated_at。本地 details 里的版本号不跟着换，
     下一次保存就拿过期版本去比对，云端匹配 0 行，于是单人单机也弹
     「表头已被另一台设备修改」——自动保存一开就必撞。 */
  const syncHeader = (type, table, header) => {
    if (!header || !header.id) return table;
    Object.assign(table, header);
    if(typeof table.meta==='string')table.meta=objectValue(table.meta);
    if (type) details[type] = table;
    return table;
  };
  /* 保存串行化：自动保存的 350ms 防抖回调和「切页签/节次前落盘」会撞在一起，
     两个请求拿同一个表头版本，后一个必然被判成冲突。排队执行，谁都不用抢。 */
  let saveQueue = Promise.resolve();
  const queueSave = (task) => {
    const run = saveQueue.then(task, task);
    saveQueue = run.then(() => null, () => null);
    return run;
  };
  /* 云端冲突原文（WB_ATTENDANCE_CONFLICT: …）不该直接怼到用户脸上：
     表头版本对不上属内部时序问题，下面已自动重试；只有明细行真被别的设备改过
     才需要用户核对，那时候也必须说清「这次没保存」。 */
  const attendanceErrorText = (error) => {
    const text = String(error?.message || error || '');
    if (error?.conflictScope === 'rows') {
      return '这张考勤表刚在另一台设备上改过。为避免覆盖，本次未保存；请刷新后核对再改。';
    }
    if (/WB_ATTENDANCE_CONFLICT/.test(text)) {
      return '表头版本刚被更新过，已自动重新同步；如果反复出现，请刷新页面后再试。';
    }
    return text || '保存失败，请检查网络后重试';
  };
  const saveRows = async (type, table, rows, { alignPeriod = true } = {}) => {
    /* 保存成功后把云端的最新版本回填到本地缓存。
       表头、每一行都有自己的 updated_at，写入一次就全变；不回填的话，
       下一次点击（或切回别的节次草稿）还拿旧版本去比对，
       刚被自己保存过的行会被判成「另一台设备改过」，与表头那条同源。 */
    const refreshSavedVersions = async () => {
      const fresh = await api.get('/attendance/'+table.id).catch(() => null);
      if (!fresh?.id) return;
      const header = {...fresh};
      delete header.rows;
      syncHeader(type, table, header);
      const byId = new Map((fresh.rows||[]).map(row=>[String(row.id), row]));
      const stamp = row => {
        const saved = row?.id ? byId.get(String(row.id)) : null;
        if (saved?.updated_at) row.updated_at = saved.updated_at;
      };
      (rows||[]).forEach(stamp);
      draftCache.forEach(cached=>(cached||[]).forEach(stamp));
      (details[type]?.rows||[]).forEach(stamp);
    };
    /* 写明细会让表头版本前进，所以表头节次要在写明细之前对齐，
       并且一律用云端最新版本号去比对。 */
    if (alignPeriod && String(table.periods || '') !== String(period)) {
      const patchHeader = (expected) => api.patch('/attendance/'+table.id,
        {expected_updated_at:expected || '',periods:String(period)});
      let header;
      try {
        header = await patchHeader(table.updated_at);
      } catch (error) {
        /* 版本号过期多半是刚被自己上一次保存推进的：表头只存节次这类元数据，
           不该因此打断录入 —— 取最新版本重试一次，仍失败才算真冲突。 */
        if (!/WB_ATTENDANCE_CONFLICT/.test(String(error?.message || error || ''))) throw error;
        const latest = await api.get('/attendance/'+table.id).catch(() => null);
        header = await patchHeader(latest?.updated_at || '');
      }
      /* 这一步不能省：PATCH 成功后云端 updated_at 已经变了，
         本地还留旧值的话，下一次保存必定再被判成冲突。 */
      syncHeader(type, table, header);
    }
    const payload = rows.map(r => ({id:r.id,teacher:r.teacher,subject:r.subject,data:rowData(r),expected_updated_at:r.updated_at || ''}));
    try {
      const res = await api.post('/attendance/'+table.id+'/rows',{rows:payload,dirty:true});
      if (Array.isArray(res?.ids)) rows.forEach((r,i)=>{ if(!r.id && res.ids[i]) r.id=res.ids[i]; });
      await refreshSavedVersions();
      return res;
    } catch (error) {
      if (!/WB_ATTENDANCE_CONFLICT/.test(String(error?.message || error || ''))) throw error;
      /* 版本冲突先比内容：如果云端每一行都和这次要写的一模一样，说明只是自己
         上一次保存把版本推进了（重复写同样的值），回填最新版本重发一次就行；
         内容真的不同才算「另一台设备改过」，那种才必须让用户核对。 */
      const latest = await api.get('/attendance/'+table.id).catch(() => null);
      if (latest?.id) {
        const byId = new Map((latest.rows||[]).map(row=>[String(row.id), row]));
        const identical = rows.every(row=>{
          if (!row.id) return true;
          const current = byId.get(String(row.id));
          if (!current) return false;
          return String(current.teacher||'')===String(row.teacher||'')
            && String(current.subject||'')===String(row.subject||'')
            && JSON.stringify(stableValue(current.data||{}))===JSON.stringify(stableValue(rowData(row)));
        });
        if (identical) {
          rows.forEach(row=>{
            const current = row.id ? byId.get(String(row.id)) : null;
            if (current?.updated_at) row.updated_at = current.updated_at;
          });
          const latestHeader = {...latest};
          delete latestHeader.rows;
          syncHeader(type, table, latestHeader);
          const retry = rows.map(r => ({id:r.id,teacher:r.teacher,subject:r.subject,data:rowData(r),expected_updated_at:r.updated_at || ''}));
          const res = await api.post('/attendance/'+table.id+'/rows',{rows:retry,dirty:true});
          if (Array.isArray(res?.ids)) rows.forEach((r,i)=>{ if(!r.id && res.ids[i]) r.id=res.ids[i]; });
          await refreshSavedVersions();
          return res;
        }
      }
      /* 明细行版本冲突才是真的「另一台设备改过」：留给用户核对，不能被自动重试掩盖。 */
      error.conflictScope = 'rows';
      throw error;
    }
  };
  const persistAndReload = async (type, rows, message='已保存') => queueSave(async () => {
    const t = await getTable(type);
    await saveRows(type,t,rows);
    toast(message,'ok'); await load();
  });
  const deptOf = t => prefs.teacherMeta?.[String(t.id)]?.department || t.department || '高中部';
  const employmentOf = t => Number(t.active ?? 1) !== 1 ? '离职'
    : prefs.teacherMeta?.[String(t.id)]?.employmentStatus === '休假' ? '休假' : '在职';
  const rosterScope = () => allGrades ? rosterTeachers : allTeachers;
  const matchesDepartment = t => !department || deptOf(t) === department;
  const matchesTeacherFilter = t =>
    matchesDepartment(t)
    && (!employment || employmentOf(t) === employment)
    && (!search || [t.name,t.subject,deptOf(t)].join(' ').toLowerCase().includes(search.trim().toLowerCase()))
    && (!subject || (t.subject || '未填学科') === subject);
  const visibleTeachers = () => teachers.filter(matchesTeacherFilter);
  const matchesLeave = record => {
    const name = record.name || record.teacher;
    const teacher = allTeachers.find(t=>t.name===name && (!record.subject || t.subject===record.subject));
    return teacher ? matchesTeacherFilter(teacher) : !department
      && (!subject || record.subject===subject)
      && (!search || [name,record.subject].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  };
  const noteOf = (t) => prefs.teacherMeta?.[String(t.id)]?.remark || '';
  const setTeacherMeta = async (t, patch) => {
    const teacherMeta = {...(prefs.teacherMeta || {}),[String(t.id)]:{...(prefs.teacherMeta?.[String(t.id)] || {}),...patch}};
    await savePrefs({teacherMeta});
  };

  const draftKey = type => [grade,date,period,type].join('|');
  const forgetTableDrafts = (type,keep) => {
    const prefix=[grade,date,''].join('|');
    for(const key of draftCache.keys())if(key!==keep&&key.startsWith(prefix)&&key.endsWith('|'+type))draftCache.delete(key);
  };
  const cloneAttendanceRow = row => ({...row,data:{...rowData(row)}});
  const getDraftRows = type => {
    const key=draftKey(type);
    if(!draftCache.has(key)){
      const source=(details[type]?.rows||[]).map(cloneAttendanceRow);
      let rows=[];
      if(type==='seat')rows=source;
      else if(type==='class')rows=source.filter(row=>(!!rowData(row).__classRecord
        && Number(rowData(row).__classRecord.period??period)===Number(period)) || rowData(row).__teacherGrid?.[String(period)]);
      else if(type==='research')rows=source.filter(row=>(!!rowData(row).__research
        && matchesAttendancePeriod(rowData(row).__research.period_time,period)) || rowData(row).__teacherGrid?.[String(period)]);
      draftCache.set(key,rows);
    }
    const rows=draftCache.get(key);
    if(type==='seat'){
      for(const teacher of teachers)if(!rows.some(row=>row.teacher===teacher.name))
        rows.push({teacher:teacher.name,subject:teacher.subject||'',data:{__periods:{}}});
    }else if(type==='class'){
      for(const teacher of teachers){
        const exists=rows.some(row=>!rowData(row).__deleted&&row.teacher===teacher.name
          && Number(rowData(row).__classRecord?.period??period)===Number(period));
        if(!exists)rows.push({teacher:teacher.name,subject:teacher.subject||'',data:{__classRecord:{
          class_name:'',period:Number(period),status:'u',listeners:[],remark:'',
        }}});
      }
    }else if(type==='research'){
      const subjects=[...new Set(teachers.map(item=>String(item.subject||'').trim()).filter(Boolean))];
      for(const subjectName of subjects){
        const exists=rows.some(row=>!rowData(row).__deleted
          && String(rowData(row).__research?.subject||row.subject||row.teacher||'').trim()===subjectName
          && matchesAttendancePeriod(rowData(row).__research?.period_time,period));
        if(!exists){
          const members=teachers.filter(item=>String(item.subject||'').trim()===subjectName).map(item=>item.name);
          rows.push({teacher:subjectName,subject:subjectName,data:{__research:{
            subject:subjectName,period_time:(period===0?'全天':'第'+period+'节'),location:'',host:'',
            expected:members.length,attendees:[],absent:members,status:'待登记',remark:'',
          }}});
        }
      }
    }
    return rows;
  };
  const mergeDraftRows = (type,table,draftRows) => {
    const rows=(table.rows||[]).map(cloneAttendanceRow);
    if(type==='seat'){
      for(const draft of draftRows){
        let target=rows.find(row=>row.teacher===draft.teacher);
        if(!target){target=cloneAttendanceRow(draft);rows.push(target);}
        const data=rowData(target),draftData=rowData(draft),periods={...(data.__periods||{})};
        const periodValue=draftData.__periods?.[String(period)]||{};
        periods[String(period)]={...(periods[String(period)]||{}),...periodValue};
        target.data={...data,__periods:periods};
      }
    }else if(type==='class'){
      for(const draft of draftRows){
        const draftData=rowData(draft),record=draftData.__classRecord;
        if(!record)continue;
        let target=draft.id?rows.find(row=>String(row.id)===String(draft.id)):null;
        if(!target&&!draft.__draftNew)target=rows.find(row=>row.teacher===draft.teacher
          && Number(rowData(row).__classRecord?.period??period)===Number(period)
          && String(rowData(row).__classRecord?.class_name||'')===String(record.class_name||''));
        if(draftData.__deleted){
          if(target)target.data={...rowData(target),__deleted:true};
          else if(draft.id)rows.push(cloneAttendanceRow(draft));
          continue;
        }
        if(!target&&!draft.__draftNew)target=rows.find(row=>row.teacher===draft.teacher
          && !rowData(row).__classRecord&&!rowData(row).__deleted);
        if(target)target.data={...rowData(target),__classRecord:{...record}};
        else{
          const added=cloneAttendanceRow(draft);delete added.__draftNew;rows.push(added);
        }
      }
    }else if(type==='research'){
      for(const draft of draftRows){
        const draftData=rowData(draft),record=draftData.__research;
        if(!record)continue;
        let target=draft.id?rows.find(row=>String(row.id)===String(draft.id)):null;
        if(!target)target=rows.find(row=>!!rowData(row).__research
          && String(rowData(row).__research.subject||row.subject||row.teacher||'').trim()===String(record.subject||'').trim()
          && matchesAttendancePeriod(rowData(row).__research.period_time,period));
        if(draftData.__deleted){if(target)target.data={...rowData(target),__deleted:true};continue;}
        if(target)target.data={...rowData(target),__research:{...record}};
        else rows.push(cloneAttendanceRow(draft));
      }
    }
    return mergeTeacherGridRows(rows,draftRows,period);
  };
  /* 表内登记的请假自动进请假总表：一个格子对应一条可追溯记录。
     清空格子删掉对应记录，手写的请假记录不受影响；同一个格子重复登记只更新不新增。 */
  const gridLeaveId = (tableId, person, atPeriod) => ['grid', tableId, atPeriod, String(person||'').trim()].join(':');
  const leavesForSelection = (selectedDate = date) => activeLeavesFor(leaveRecords,selectedDate,grade).filter(record=>
    period===0 || record.source!=='grid' || Number(record.source_period)===0 || Number(record.source_period)===period);
  const syncGridLeaves = async (types) => {
    const next = new Map(leaveRecords.map(record => [String(record.id),record]));
    const seen = new Set(), sources = new Set();
    let changed = false;
    for(const type of types){
      const table=details[type];
      if(!table?.id)continue;
      sources.add(String(table.id));
      for(const row of table.rows||[]){
        const data=rowData(row);
        if(data.__deleted)continue;
        const teacher=allTeachers.find(item=>matchesGridTeacher(row,item));
        if(!teacher)continue;
        for(const [key,mark] of Object.entries(data.__teacherGrid||{})){
          const atPeriod=Number(key), leaveType=String(mark?.leave||'').trim();
          if(!Number.isInteger(atPeriod)||atPeriod<0||(period!==0&&atPeriod!==period)||!leaveType)continue;
          const id=gridLeaveId(table.id,teacher.name,atPeriod);
          const existing=next.get(id);
          seen.add(id);
          if(existing?.type===leaveType)continue;
          next.set(id,existing ? {...existing,type:leaveType} : {
            id,grade,name:teacher.name,subject:teacher.subject||'',type:leaveType,
            start_date:date,end_date:date,days:1,duration_unit:'day',status:'已批',remark:mark?.remark||'',
            source:'grid',source_table:table.id,source_period:atPeriod,
          });
          changed=true;
        }
      }
    }
    for (const [id,record] of next) {
      if (record.source!=='grid' || (period!==0 && Number(record.source_period)!==period) || !sources.has(String(record.source_table)) || seen.has(id)) continue;
      next.delete(id);
      changed = true;
    }
    if(changed){
      const leaves=[...next.values()];
      await savePrefs({leaves});
      leaveRecords=leaves;
    }
  };
  /* 在请假总表里改/删同步记录时，把表格格子一起改掉，避免下次回填又冒出来。 */
  const setGridLeaveMark = (record, leaveType) => queueSave(async () => {
    if(record?.source!=='grid')return;
    const type=['seat','class','research'].find(item=>String(details[item]?.id)===String(record.source_table));
    const atPeriod=String(record.source_period??'');
    if(!record.source_table||!atPeriod)return;
    const table=details[type] || await api.get('/attendance/'+record.source_table);
    const rows=(table.rows||[]).map(row=>({...row,data:{...rowData(row)}}));
    const row=rows.find(item=>!rowData(item).__deleted&&String(item.teacher||'').trim()===String(record.name||'').trim());
    if(!row)return;
    const grid={...(rowData(row).__teacherGrid||{})};
    grid[atPeriod]={...(grid[atPeriod]||{}),leave:leaveType||''};
    row.data={...rowData(row),__teacherGrid:grid};
    await saveRows(type,table,rows,{alignPeriod:false});
    if(type){
      details[type]={...table,rows};
      forgetTableDrafts(type);
    }
  });
  const persistDraft = async (type,{reload=true,key:overrideKey=null}={}) => queueSave(async () => {
    /* overrideKey：自动保存可能在用户切了日期/节次之后才触发，必须写回点击时
       那张草稿，否则会把改动写进新节次的空草稿里、旧改动丢掉。 */
    const key=overrideKey||draftKey(type),draftRows=draftCache.get(key)||getDraftRows(type),table=await getTable(type);
    const rows=mergeDraftRows(type,table,draftRows);
    await saveRows(type,table,rows);
    forgetTableDrafts(type,key);
    if(reload){
      draftCache.delete(key);
      await load();
    }else{
      /* 自动保存：不重载页面（每点一次都闪一下没法用），但要把刚写入的行同步回
         details 和草稿缓存，否则切页签回来会从旧数据重建草稿、刚点的状态丢掉。 */
      if(details[type])details[type]={...details[type],rows};
      draftCache.set(key,draftRows);
    }
  });
  /* 用户 11-12 裁决：去掉「保存本表」，点一下单元格就自动落盘。成功静默，
     只在失败时提示，避免每点一次弹一次「已保存」。 */
  let autoSaveTimer=null,pendingAutoSave=null,autoSaveInFlight=null;
  const flushAutoSave = async () => {
    clearTimeout(autoSaveTimer);
    while(autoSaveInFlight || pendingAutoSave){
      if(!autoSaveInFlight){
        const pending=pendingAutoSave;
        autoSaveInFlight=persistDraft(pending.type,{reload:false,key:pending.key})
          .then(()=>{if(pendingAutoSave===pending)pendingAutoSave=null;})
          .finally(()=>{autoSaveInFlight=null;});
      }
      await autoSaveInFlight;
    }
  };
  const flushBeforeSwitch = async () => {
    try{await flushAutoSave();return true;}
    catch(error){toast(attendanceErrorText(error),'err',4000);return false;}
  };
  const scheduleAutoSave = type => {
    clearTimeout(autoSaveTimer);
    pendingAutoSave={type,key:draftKey(type)};
    autoSaveTimer=setTimeout(()=>{void flushBeforeSwitch();},350);
  };
  const resultFor = type => {
    const result = objectValue(details.seat?.meta).workspace_results?.[type]?.[String(period)];
    return Array.isArray(result?.rows) ? result : null;
  };
  const shownResult = type => draftViews.has(draftKey(type)) ? null : resultFor(type);
  const reportKeys = (type, result) => result ? WORKSHEET_KEYS[type] : WORKSHEET_KEYS.seat;
  const shownState = state => state.leave
    ? {...state, sit:'u', class:'u', listen:'u', research:'u'} : state;
  const containsRecord = (state,type) => type==='leave' ? !!state.leave
    : WORKSHEET_KEYS[type].some(key=>key==='leave' ? !!state.leave : ['y','n'].includes(state[key]))
      || (type==='seat' && !!state.remark);
  const generateTable = async type => {
    await flushAutoSave();
    const table = await queueSave(()=>getTable('seat',{seedClass:false}));
    const rows = attendanceEntries(type,{result:null,filtered:false})
      .filter(({state})=>containsRecord(state,type))
      .map(({teacher,state})=>({teacher:teacherSnapshot(teacher),state}));
    const body = {expected_updated_at:table.updated_at||'',workspace_result:{type,period,rows}};
    if(type==='seat') {
      body.workspace_snapshot={period,rows:rows.map(({teacher,state})=>({id:String(teacher.id),...state}))};
    }
    await queueSave(async()=>{
      syncHeader('seat',table,await api.post('/attendance/'+table.id+'/confirm',body));
    });
    draftViews.delete(draftKey(type));
    tab=type; showLeaveRecords=false; search=''; subject='';
    paint();
    if(type==='seat'||type==='leave') {
      try { await queueSave(()=>syncGridLeaves(['seat','research'])); }
      catch(error) { toast('确认结果已保存，请假明细同步失败：'+attendanceErrorText(error),'warn'); return; }
    }
    toast(GENERATE_LABELS[type]+'已确认生成 · '+rows.length+' 条记录','ok',4000);
  };
  const changeResult = async (type, result, rows) => {
    if(generating || resultFor(type)!==result) throw new Error('确认结果已更新，请重新打开编辑');
    generating=true;
    try {
      await flushAutoSave();
      await queueSave(async()=>{
        const table=details.seat, meta=objectValue(table.meta);
        if(JSON.stringify(resultFor(type))!==JSON.stringify(result))throw new Error('确认结果已更新，请重新打开编辑');
        const results=meta.workspace_results || {};
        const nextMeta={...meta,workspace_results:{...results,[type]:{
          ...results[type],[String(period)]:{...result,rows},
        }}};
        if(type==='seat'){
          nextMeta.workspace_confirmed={...meta.workspace_confirmed,[String(period)]:rows.map(({teacher,state})=>({id:String(teacher.id),...state}))};
        }
        syncHeader('seat',table,await api.patch('/attendance/'+table.id,{expected_updated_at:table.updated_at||'',meta:nextMeta}));
      });
      paint();
    } finally { generating=false; }
  };
  const subjectCatalog = () => Array.isArray(prefs.subjectsByGrade?.[grade]) ? prefs.subjectsByGrade[grade] : [];
  const teacherSubjects = () => [...new Set([...subjectCatalog(),...teachers.map(item=>String(item.subject||'').trim()).filter(Boolean)])]
    .sort((a,b)=>a.localeCompare(b,'zh-CN'));
  const subjectFilterHtml = () => {
    const scope = (tab==='roster' ? rosterScope() : teachers).filter(matchesDepartment);
    const counts = new Map();
    scope.forEach(item=>{const name=item.subject || '未填学科';counts.set(name,(counts.get(name)||0)+1);});
    const subjects = [...new Set([
      ...counts.keys(), ...subjectCatalog(),
      ...(shownResult(tab)?.rows||[]).map(({teacher})=>teacher.subject), subject,
    ].filter(Boolean))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
    const countLabel = count => tab==='roster' || count===undefined ? '' : '（'+count+'）';
    return '<label>学科 <select id="aprd-subject"><option value="">全部学科'+countLabel(scope.length)+'</option>'
      +subjects.map(item=>'<option value="'+esc(item)+'" '+(subject===item?'selected':'')+'>'+esc(item)+countLabel(counts.get(item))+'</option>').join('')
      +'</select></label>';
  };
  const teacherAddCardHtml = () => {
    if(!showAddTeacher)return '';
    const subjects=teacherSubjects();
    const gradeOptions = tab==='roster' ? grades : grades.filter(item=>item===grade);
    const gradeField = gradeOptions.length
      ? '<select name="grade" required>'+gradeOptions.map(item=>'<option value="'+esc(item)+'"'+(item===grade?' selected':'')+'>'+esc(item)+'</option>').join('')+'</select>'
      : '<input name="grade" type="text" maxlength="12" required>';
    return '<section class="aprd-roster-add-card" aria-label="新增教师">'
      +'<div class="aprd-roster-add-head"><div><h3>新增教师</h3><p>在当前年级新增人员，花名册及已生成的工作表将同步显示</p></div>'
      +'<span>当前年级：'+esc(grade)+'</span></div>'
      +'<form class="aprd-roster-add-form" id="aprd-roster-add-form">'
      +'<label>姓名 <em>*</em><input name="name" type="text" placeholder="请输入教师姓名" autocomplete="off" required></label>'
      /* 学科和「全部学科」筛选同一份列表，统一用下拉，不再用浏览器自带候选浮层。 */
      +'<label>学科 <em>*</em><select name="subject" required><option value="">请选择学科</option>'
      +(subjects.length?subjects:ROSTER_SUBJECTS).map(item=>'<option value="'+esc(item)+'">'+esc(item)+'</option>').join('')
      +'</select></label>'
       +'<label>归属年级 <em>*</em>'+gradeField+'</label>'
      +'<label>归属部门<input name="department" type="text" value="'+esc(department||'高中部')+'" placeholder="请输入归属部门"></label>'
      +'<div class="aprd-roster-add-actions"><button type="button" data-roster-add-cancel>取消</button><button type="submit" class="primary">保存教师</button></div>'
      +'</form></section>';
  };
  const saveDraftButton = (type,label) => '<button '+(details[type]?'':'disabled')+' data-save-'+type+'>'+(details[type]?label:'生成后可保存修改')+'</button>';
  const rosterKey = (row) => String(row.name || '').trim().replace(/\s+/g,'').toLowerCase() + '\u0000' + String(row.subject || '').trim().replace(/\s+/g,'').toLowerCase();
  const downloadRosterTemplate = () => {
    const grid=[['教师花名册导入模板'],['序号','归属部门','归属年级','姓名','学科'],['1','高中部',grade,'','']];
    saveBlob(makeXlsx({title:'花名册导入模板',grid}),'教师花名册导入模板.xlsx');
  };
  /* 水印：斜向平铺的浅色文字，压在最上层但不遮挡内容（透明度很低）。
     只有导出时打开了「带水印」才会画。 */
  const paintWatermark = (ctx, width, height, text) => {
    const label = String(text || '').trim();
    if (!label) return;
    ctx.save();
    ctx.globalAlpha = 0.08;
    ctx.fillStyle = '#172744';
    ctx.font = 'bold 20px "Microsoft YaHei",sans-serif';
    ctx.textAlign = 'center';
    ctx.translate(width / 2, height / 2);
    ctx.rotate(-Math.PI / 9);
    const step = Math.max(200, label.length * 22 + 90);
    const halfW = Math.max(width, height), halfH = halfW;
    for (let y = -halfH; y <= halfH; y += 116) {
      for (let x = -halfW; x <= halfW; x += step) ctx.fillText(label, x, y);
    }
    ctx.restore();
  };
  /* 把导出网格切成图片：三级标题居中（表名 / 日期节次时段 / 人数统计），
     底部左侧写条数和页码、右下角写导出时间（用户 11-15 要求）。
     常规年级（120 行以内）就是一张图，只有超大名单才分页。 */
  const buildPngPages = (grid, fileBase, rowCount, watermark = '', exportTime = '') => {
    const {headings, headers, rows: bodyRows} = splitAttendanceExportGrid(grid);
    const title=String(headings[0]||fileBase),subtitle=String(headings[1]||''),stats=String(headings[2]||'');
    const widths=headers.map((header,index)=>{
      const max=Math.max(String(header).length,...bodyRows.map(row=>String(row[index]??'').length));
      return Math.max(96,Math.min(280,76+max*15));
    });
    const totalWidth=widths.reduce((sum,value)=>sum+value,0);
    const headingBlocks=[];
    if(title)headingBlocks.push({text:title,font:'bold 24px "Microsoft YaHei",sans-serif',color:'#10203a',gap:28,rule:true});
    if(subtitle)headingBlocks.push({text:subtitle,font:'600 14px "Microsoft YaHei",sans-serif',color:'#16263c',gap:26});
    if(stats)headingBlocks.push({text:stats,font:'12.5px "Microsoft YaHei",sans-serif',color:'#2b3b53',gap:26});
    /* 抬头区高度按实际标题行数算：标题 46 起步，行距 28/26/26，底部留 6 */
    const rowH=48,titleH=headingBlocks.length?46+headingBlocks.reduce((sum,block)=>sum+block.gap,0)+6:26,footH=44,rowsPerPage=60;
    /* 表格字体：楷体 18 号（用户 11-19 要求），行高同步放大保证不挤压 */
    const tableFont='18px KaiTi,"KaiTi_GB2312","楷体",serif';
    const pages=[];
    for(const page of paginateExportGrid(grid, rowsPerPage)){
      const slice=page.rows, pageCount=page.pageCount, pageIndex=page.index;
      const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
      /* 以 2 倍像素渲染：导出图放大查看时文字仍清晰（用户 11-19 反馈放大后模糊） */
      const pixelScale=2;
      const W=Math.max(totalWidth,520);
      const H=titleH+(slice.length+1)*rowH+footH;
      canvas.width=Math.round(W*pixelScale);
      canvas.height=Math.round(H*pixelScale);
      ctx.scale(pixelScale,pixelScale);
      ctx.fillStyle='#fff';ctx.fillRect(0,0,W,H);
      ctx.textAlign='center';
      let lineY=46;
      headingBlocks.forEach(block=>{
        ctx.fillStyle=block.color;ctx.font=block.font;
        ctx.fillText(block.text,W/2,lineY);
        if(block.rule){ctx.fillStyle='#2a6bf2';ctx.fillRect(W/2-58,lineY+13,116,2.5);}
        lineY+=block.gap;
      });
      if(headingBlocks.length){
        ctx.strokeStyle='#dfe7f2';ctx.lineWidth=1;
        ctx.beginPath();ctx.moveTo(0,titleH-1.5);ctx.lineTo(W,titleH-1.5);ctx.stroke();
      }
      ctx.textAlign='left';
      let y=titleH,x=0;
      headers.forEach((label,index)=>{
        ctx.fillStyle='#eef3fa';ctx.fillRect(x,y,widths[index],rowH);
        ctx.strokeStyle='#b7c6db';ctx.lineWidth=1.4;
        ctx.strokeRect(x+0.7,y+0.7,widths[index]-1.4,rowH-1.4);
        ctx.fillStyle='#34445d';ctx.font='bold '+tableFont;
        ctx.textAlign='center';
        ctx.fillText(String(label),x+widths[index]/2,y+31);x+=widths[index];
      });
      slice.forEach((row,rowIndex)=>{
        y+=rowH;x=0;
        row.forEach((value,index)=>{
          ctx.fillStyle=rowIndex%2?'#f9fbfe':'#fff';ctx.fillRect(x,y,widths[index],rowH);
          ctx.strokeStyle='#cbd7e7';ctx.lineWidth=1.2;
          ctx.strokeRect(x+0.6,y+0.6,widths[index]-1.2,rowH-1.2);
          ctx.fillStyle='#34445d';ctx.font=tableFont;
          ctx.textAlign='center';
          ctx.fillText(String(value??'').slice(0,32),x+widths[index]/2,y+31);x+=widths[index];
        });
      });
      ctx.strokeStyle='#9fb1ca';ctx.lineWidth=2;
      ctx.strokeRect(1,titleH+1,Math.min(totalWidth,W)-2,(slice.length+1)*rowH-2);
      ctx.fillStyle='#8290a5';ctx.font='11px "Microsoft YaHei",sans-serif';ctx.textAlign='left';
      ctx.fillText((pageCount>1?'第 '+(pageIndex+1)+' / '+pageCount+' 页 · ':'')+'共 '+rowCount+' 条',20,H-16);
      if(exportTime){
        ctx.textAlign='right';
        ctx.fillText('导出时间：'+exportTime,W-20,H-16);
      }
      paintWatermark(ctx,W,H,watermark);
      pages.push(canvas.toDataURL('image/png'));
    }
    return pages;
  };
  const openPngPreview = (pages, fileBase, rowCount, stats = '', exportTime = '') => {
    const dialog=document.createElement('div');
    dialog.className='attendance-prd aprd-dialog aprd-png-dialog';
    const chips=[
      '<span class="aprd-chip"><b>'+rowCount+'</b> 条记录</span>',
      stats?'<span class="aprd-chip">'+esc(stats)+'</span>':'',
      exportTime?'<span class="aprd-chip muted">导出时间 '+esc(exportTime)+'</span>':'',
      pages.length>1?'<span class="aprd-chip">共 '+pages.length+' 张图片</span>':'',
    ].filter(Boolean).join('');
    dialog.innerHTML='<section class="aprd-png-preview">'
      +'<header><div class="aprd-png-head"><span class="aprd-png-badge">PNG</span>'
      +'<div><h3>导出预览</h3><p>'+esc(fileBase)+'</p></div></div>'
      +'<button type="button" data-png-close aria-label="关闭">×</button></header>'
      +'<div class="aprd-png-meta">'+chips
      +'<span class="aprd-png-hint">滑动查看，确认无误后保存图片</span>'
      +'<div class="aprd-png-zoom"><button type="button" data-png-zoom="-1" aria-label="缩小">−</button>'
      +'<span data-png-zoom-label>适应宽度</span>'
      +'<button type="button" data-png-zoom="1" aria-label="放大">＋</button></div></div>'
      +'<div class="aprd-png-scroll">'+pages.map((src,index)=>'<figure><img src="'+src+'" alt="第 '+(index+1)+' 页" draggable="false">'+(pages.length>1?'<figcaption>第 '+(index+1)+' / '+pages.length+' 页</figcaption>':'')+'</figure>').join('')+'</div>'
      +'<footer><button type="button" data-png-close>关闭</button>'
      +'<button type="button" class="primary" data-png-download>'+(pages.length>1?'下载全部图片（'+pages.length+' 张）':'保存图片')+'</button></footer></section>';
    document.body.append(dialog);
    const close=()=>{dialog.remove();document.removeEventListener('keydown',onKey);};
    const onKey=event=>{if(event.key==='Escape')close();};
    document.addEventListener('keydown',onKey);
    /* 放大后要能逐格核对数据：缩放只作用于图片本身，
       容器负责横向/纵向滚动，按住图片可直接拖动平移，便于查看某一行的具体状态。 */
    const scroll=dialog.querySelector('.aprd-png-scroll');
    const zoomLabel=dialog.querySelector('[data-png-zoom-label]');
    const zoomOutButton=dialog.querySelector('[data-png-zoom="-1"]');
    const zoomInButton=dialog.querySelector('[data-png-zoom="1"]');
    const zoomSteps=[1,1.5,2,2.5,3];
    let zoom=1;
    const syncZoom=()=>{
      scroll.style.setProperty('--png-zoom',String(zoom));
      zoomLabel.textContent=zoom===1?'适应宽度':Math.round(zoom*100)+'%';
      zoomOutButton.disabled=zoom===1;
      zoomInButton.disabled=zoom===zoomSteps[zoomSteps.length-1];
      scroll.classList.toggle('is-zoomed',zoom>1);
    };
    const stepZoom=direction=>{
      const index=zoomSteps.indexOf(zoom);
      zoom=zoomSteps[Math.max(0,Math.min(zoomSteps.length-1,index+direction))];
      syncZoom();
    };
    zoomOutButton.addEventListener('click',()=>stepZoom(-1));
    zoomInButton.addEventListener('click',()=>stepZoom(1));
    syncZoom();
    let panning=null;
    scroll.addEventListener('pointerdown',event=>{
      if(zoom===1||event.button!==0)return;
      panning={x:event.clientX,y:event.clientY,left:scroll.scrollLeft,top:scroll.scrollTop};
      scroll.classList.add('is-panning');
      scroll.setPointerCapture(event.pointerId);
    });
    scroll.addEventListener('pointermove',event=>{
      if(!panning)return;
      scroll.scrollLeft=panning.left-(event.clientX-panning.x);
      scroll.scrollTop=panning.top-(event.clientY-panning.y);
    });
    const endPan=()=>{panning=null;scroll.classList.remove('is-panning');};
    scroll.addEventListener('pointerup',endPan);
    scroll.addEventListener('pointercancel',endPan);
    dialog.querySelectorAll('[data-png-close]').forEach(button=>button.addEventListener('click',close));
    dialog.addEventListener('click',event=>{if(event.target===dialog)close();});
    dialog.querySelector('[data-png-download]').addEventListener('click',async()=>{
      const button=dialog.querySelector('[data-png-download]');
      button.disabled=true;
      try{
        for(let index=0;index<pages.length;index+=1){
          const blob=await (await fetch(pages[index])).blob();
          saveBlob(blob,fileBase+(pages.length>1?'（第'+(index+1)+'页）':'')+'.png');
          if(index<pages.length-1)await new Promise(resolve=>setTimeout(resolve,400));
        }
        toast(pages.length>1?'已导出 '+pages.length+' 张图片':'图片已保存','ok');
      }catch(error){toast(error.message||'图片下载失败','err');}
      finally{button.disabled=false;}
    });
  };
  const exportRoster = (format) => {
    /* 导出包含当前样例己戌的完整名单。搜索和学科筛选仅影响页面浏览。 */
    const exportType = currentExportType();
    const list = exportType==='roster' ? rosterScope().filter(matchesDepartment) : teachers.slice();
    const typeLabel = ({roster:'花名册',seat:'坐班表',class:'上课表',research:'教研表',leave:'请假总表',summary:'汇总表'})[exportType];
    const periodText = period===0?'全天':'第'+period+'节';
    const fileBase=((exportType==='roster' && allGrades ? '全部年级' : grade)||'教师')+typeLabel+'-'+date+'-'+periodText;
    const watermarkBox=root.querySelector('#aprd-export-watermark');
    const watermarkInput=root.querySelector('#aprd-export-watermark-text');
    watermarkOn=!!watermarkBox?.checked;
    watermarkText=String(watermarkInput?.value||'').trim();
    const watermark=watermarkOn?(watermarkText||((grade||'')+typeLabel)):'';
    const result=shownResult(exportType);
    const workspace=Boolean(WORKSHEET_KEYS[exportType]) && !(exportType==='leave' && showLeaveRecords);
    const worksheetEntries=workspace ? attendanceEntries(exportType,{result,filtered:false}) : null;
    const grid=buildAttendanceExportGrid({
      type: exportType, grade: exportType==='roster' && allGrades ? '' : grade, date, period, teachers: list,
      seatRows: tab === 'seat' ? getDraftRows('seat') : details.seat?.rows || [],
      classRows: tab === 'class' ? getDraftRows('class') : details.class?.rows || [],
      researchRows: tab === 'research' ? getDraftRows('research') : details.research?.rows || [],
      leaveRecords: exportType==='leave' ? leavesForSelection() : activeLeavesFor(leaveRecords,date),
      teacherMeta: prefs.teacherMeta || {},
      resolvePeriodRange,
      includeUnlisted: true,
      worksheetEntries, worksheetKeys:workspace ? reportKeys(exportType,result) : null,
    });
    const {headings, headers, rows} = splitAttendanceExportGrid(grid);
    const rowCount = rows.length;
    if(!rowCount){toast('当前表格没有符合条件的记录','warn');return;}
    /* 导出时间放右下角（用户 11-15 要求）：
       Excel/CSV 追加一行写在最右列，PNG 画在图片右下角，PDF 放在表格末尾右对齐。 */
    const now=new Date(),pad=value=>String(value).padStart(2,'0');
    const exportTime=now.getFullYear()+'-'+pad(now.getMonth()+1)+'-'+pad(now.getDate())
      +' '+pad(now.getHours())+':'+pad(now.getMinutes())+':'+pad(now.getSeconds());
    const timeText='导出时间：'+exportTime;
    const withFooter=()=>{
      const footer=Array.from({length:Math.max(1,headers.length)},()=>'');
      footer[footer.length-1]=timeText;
      return [...grid,footer];
    };
    if(format==='xlsx'){
      saveBlob(makeXlsx({title:fileBase,grid:withFooter()}),fileBase+'.xlsx');
      toast('已导出 '+fileBase+'.xlsx','ok');
    }else if(format==='csv'){
      const csv='\uFEFF'+withFooter().map(row=>row.map(value=>'"'+String(value??'').replace(/"/g,'""')+'"').join(',')).join('\r\n');
      saveBlob(new Blob([csv],{type:'text/csv;charset=utf-8'}),fileBase+'.csv');
      toast('已导出 '+fileBase+'.csv','ok');
    }else if(format==='pdf'){
      const win=window.open('','_blank');
      if(!win){toast('浏览器拦截了打印窗口，请允许本站弹出窗口后重试','warn');return;}
      const headingHtml='<h1>'+esc(headings[0]||fileBase)+'</h1>'
        +(headings[1]?'<p class="aprd-print-sub">'+esc(headings[1])+'</p>':'')
        +(headings[2]?'<p class="aprd-print-stats">'+esc(headings[2])+'</p>':'');
      const body=rows.map(row=>'<tr>'+row.map(cell=>'<td>'+esc(cell)+'</td>').join('')+'</tr>').join('');
      const watermarkHtml=watermark?'<div class="aprd-print-watermark">'+esc(watermark)+'</div>':'';
      win.document.write('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>'+esc(fileBase)+'</title><style>'
        +'body{font-family:"Microsoft YaHei",Arial,sans-serif;padding:26px 28px;color:#1d2939}'
        +'h1{font-size:22px;text-align:center;margin:0 0 10px;letter-spacing:.5px;color:#10203a}'
        +'h1::after{content:"";display:block;width:116px;height:2.5px;background:#2a6bf2;margin:9px auto 0}'
        +'.aprd-print-sub{color:#1f3550;font-size:13.5px;font-weight:600;text-align:center;margin:0 0 6px}'
        +'.aprd-print-stats{color:#40536e;font-size:12.5px;text-align:center;margin:0 0 14px;padding-top:2px;border-top:0}'
        +'table{width:100%;border-collapse:collapse;font-size:12px;border:2px solid #9fb1ca}'
        +'th,td{border:1px solid #b7c6db;padding:7px 8px;text-align:center}'
        +'th{background:#f2f4f7;color:#344054;border-color:#a9bad2}'
        +'.aprd-print-foot{margin-top:14px;text-align:right;color:#667085;font-size:11.5px}'
        +'.aprd-print-watermark{position:fixed;inset:0;display:grid;place-items:center;font-size:64px;font-weight:800;color:rgba(23,39,68,.09);transform:rotate(-24deg);pointer-events:none;white-space:nowrap;z-index:99}'
        +'@media print{body{padding:0}}</style>'+watermarkHtml
        +headingHtml+'<table><thead><tr>'+headers.map(cell=>'<th>'+esc(cell)+'</th>').join('')+'</tr></thead><tbody>'+body+'</tbody></table>'
        +'<div class="aprd-print-foot">'+esc(timeText)+'</div>'
        +'<script>window.onload=function(){window.print()}<\\/script></html>');
      win.document.close();
      toast('已打开打印预览，可在弹窗里另存为 PDF','ok');
    }else if(format==='png'){
      /* 默认一个年级就是一张图（120 行以内不分页），先给可滚动的预览，
         确认后再下载，内容和页面表格逐格一致。 */
      const pages=buildPngPages(grid, fileBase, rowCount, watermark, exportTime);
      toast('图片已生成'+(pages.length>1?'，共 '+pages.length+' 张':''),'ok');
      openPngPreview(pages, fileBase, rowCount, headings[2]||'', exportTime);
    }
    const menu=root.querySelector('[data-roster-export-menu]');if(menu)menu.hidden=true;
  };
  const openRosterImport = () => {
    if(!grade){toast('请先新建或选择归属年级','warn');return;}
    const dialog=document.createElement('div');dialog.className='attendance-prd aprd-dialog aprd-roster-dialog';
    dialog.innerHTML='<section class="aprd-roster-import">'
      +'<header><div class="aprd-import-head"><span class="aprd-import-badge">批量导入</span>'
      +'<div><h3>导入教师名单</h3><p>目标年级 <b>'+esc(grade)+'</b> · 先识别预览，确认后才写入花名册，原有考勤记录不会被覆盖</p></div></div>'
      +'<button type="button" data-import-close aria-label="关闭">×</button></header>'
      +'<div class="aprd-import-body">'
      +'<ol class="aprd-import-steps"><li class="on"><i>1</i>选择名单</li><li><i>2</i>核对预览</li><li><i>3</i>确认导入</li></ol>'
      +'<div class="aprd-import-sources">'
      +'<section class="aprd-import-card aprd-upload-zone">'
      +'<div class="aprd-import-card-head"><span class="aprd-import-num">1</span><div><b>上传名单文件</b><small>XLSX / XLS / CSV / PDF / JPG / PNG / WebP</small></div></div>'
      +'<input id="aprd-import-file" type="file" accept=".xlsx,.xls,.xlsm,.csv,.tsv,.txt,.pdf,.png,.jpg,.jpeg,.webp">'
      +'<span class="aprd-upload-icon">↑</span>'
      +'<p class="aprd-upload-title">把文件拖到这里，或点击选择文件</p>'
      +'<button type="button" data-import-browse>选择文件</button>'
      +'<small class="aprd-upload-note">上传后自动识别姓名、学科等列，识别结果可逐项修改</small>'
      +'</section>'
      +'<section class="aprd-import-card aprd-import-paste">'
      +'<div class="aprd-import-card-head"><span class="aprd-import-num">2</span><div><b>粘贴 Excel 表格</b><small>从表格里直接复制姓名、学科等列</small></div></div>'
      +'<label class="aprd-visually-hidden" for="aprd-import-text">粘贴 Excel 表格内容</label>'
      +'<textarea id="aprd-import-text" rows="4" placeholder="复制 Excel 中的姓名、学科等列，然后粘贴到这里…"></textarea>'
      +'<div class="aprd-import-paste-actions"><button type="button" data-import-template>下载 Excel 模板</button><button type="button" class="primary" data-import-paste>解析粘贴内容</button></div>'
      +'</section></div>'
      +'<div class="aprd-import-status" id="aprd-import-status" role="status">上传后会先识别并显示预览，只有点击「确认导入」才会写入花名册。</div>'
      +'<div class="aprd-import-warnings" id="aprd-import-warnings" hidden></div>'
      +'<div class="aprd-import-preview" id="aprd-import-preview" hidden>'
      +'<div class="aprd-import-preview-head"><b>名单预览</b><span>核对姓名、学科与处理方式后确认导入</span></div>'
      +'<div class="aprd-import-summary" id="aprd-import-summary"></div>'
      +'<div class="aprd-import-table-wrap"><table><thead><tr><th>序号</th><th>姓名</th><th>学科</th><th>归属部门</th><th>来源年级</th><th>处理方式</th></tr></thead><tbody id="aprd-import-rows"></tbody></table></div>'
      +'</div></div>'
      +'<footer><span class="aprd-import-foot-note">导入后可在花名册继续维护</span>'
      +'<div class="aprd-import-foot-actions"><button type="button" data-import-close>取消</button><button type="button" class="primary" data-import-confirm disabled>确认导入</button></div></footer>'
      +'</section>';
    document.body.append(dialog);
    let importRows=[];
    const $=(selector)=>dialog.querySelector(selector);
    const close=()=>{dialog.remove();document.removeEventListener('keydown',onDialogKeydown);};
    const onDialogKeydown=(event)=>{if(event.key==='Escape')close();};
    document.addEventListener('keydown',onDialogKeydown);
    dialog.addEventListener('click',(event)=>{if(event.target===dialog)close();});
    dialog.querySelectorAll('[data-import-close]').forEach(button=>button.onclick=close);
    $('[data-import-template]').onclick=downloadRosterTemplate;
    const updateStatus=(message)=>{$('#aprd-import-status').textContent=message;};
    const refreshDuplicates=()=>{
      const seen=new Set();
      importRows=importRows.map((row)=>{
        const key=rosterKey(row);
        const inFile=!!key&&seen.has(key);
        if(key)seen.add(key);
        const existing=allTeachers.find(t=>!t.deleted_at&&rosterKey(t)===key);
        let duplicateKind=inFile?'file':existing?'existing':'';
        let action=row.action||(key?'add':'skip');
        if(inFile)action='skip';
        else if(existing){if(action==='add')action='skip';}
        else if(!key)action='skip';
        else if(action!=='skip')action='add';
        return {...row,duplicateKind,duplicateId:existing?.id||null,action};
      });
    };
    const renderPreview=()=>{
      refreshDuplicates();
      const preview=$('#aprd-import-preview');
      preview.hidden=false;
      const completeRow=row=>String(row.name||'').trim()&&String(row.subject||'').trim();
      const incomplete=importRows.filter(row=>!completeRow(row)).length;
      const invalid=importRows.filter(row=>row.action!=='skip'&&!completeRow(row)).length;
      const additions=importRows.filter(row=>row.action==='add'&&completeRow(row)).length;
      const updates=importRows.filter(row=>row.action==='update'&&completeRow(row)).length;
      const skipped=importRows.filter(row=>row.action==='skip').length;
      $('#aprd-import-summary').innerHTML='<span class="aprd-chip total">识别 <b>'+importRows.length+'</b> 条</span>'
        +'<span class="aprd-chip add">新增 <b>'+additions+'</b></span>'
        +'<span class="aprd-chip update">更新 <b>'+updates+'</b></span>'
        +'<span class="aprd-chip skip">跳过 <b>'+skipped+'</b></span>'
        +(incomplete?'<span class="aprd-chip warn">'+incomplete+' 条待补全</span>':'');
      const steps=dialog.querySelectorAll('.aprd-import-steps li');
      if(steps[1])steps[1].classList.add('on');
      $('#aprd-import-warnings').hidden=!importWarnings.length;
      $('#aprd-import-warnings').textContent=importWarnings.join('；');
      $('#aprd-import-rows').innerHTML=importRows.map((row,index)=>{
        const status=row.duplicateKind==='file'?'文件内重复':row.duplicateKind==='existing'?'名册已存在':(!row.name||!row.subject?'信息不完整':'可导入');
        const options=row.duplicateKind==='file'?'<option value="skip" selected>跳过重复行</option>':row.duplicateKind==='existing'?'<option value="skip" '+(row.action==='skip'?'selected':'')+'>跳过已存在</option><option value="update" '+(row.action==='update'?'selected':'')+'>更新已有人员</option>':'<option value="add" '+(row.action==='add'?'selected':'')+'>新增人员</option><option value="skip" '+(row.action==='skip'?'selected':'')+'>跳过此行</option>';
        return '<tr><td>'+esc(row.serial||index+1)+'</td><td><input data-import-field="name" data-index="'+index+'" value="'+esc(row.name||'')+'" aria-label="姓名"></td><td><input data-import-field="subject" data-index="'+index+'" value="'+esc(row.subject||'')+'" aria-label="学科"></td><td><input data-import-field="department" data-index="'+index+'" value="'+esc(row.department||'')+'" aria-label="归属部门" placeholder="高中部"></td><td>'+esc(row.grade||grade)+'</td><td><select data-import-action="'+index+'">'+options+'</select><small class="aprd-import-row-status">'+status+'</small></td></tr>';
      }).join('');
      $('[data-import-confirm]').disabled=!importRows.some(row=>row.action!=='skip'&&String(row.name||'').trim()&&String(row.subject||'').trim());
    };
    let importWarnings=[];
    const acceptParsed=(result)=>{
      importRows=(result.rows||[]).map((row,index)=>({...row,serial:row.serial||index+1,action:row.name&&row.subject?'add':'skip'}));
      importWarnings=[...(result.warnings||[])];
      if(result.grade&&result.grade!==grade)importWarnings.unshift('文件标题识别到'+result.grade+'，当前导入目标为'+grade+'；请确认名单属于当前年级。');
      renderPreview();
    };
    const parseFile=async(file)=>{
      if(!file)return;
      updateStatus('正在解析 '+file.name+'…');
      $('[data-import-confirm]').disabled=true;
      try{
        const result=await parseRosterFile(file,grade,updateStatus);
        acceptParsed(result);
        const recognizedCount=Number.isFinite(Number(result.recognizedCount))?Number(result.recognizedCount):result.rows.length;
        const expectedCount=Number(result.expectedCount)||result.rows.length;
        updateStatus(recognizedCount<expectedCount
          ? '识别完成：有效识别 '+recognizedCount+' / '+expectedCount+' 条，缺失项已保留，请逐项补全或跳过。'
          : '识别完成：'+recognizedCount+' 条，请逐项核对后确认导入。');
      }catch(error){updateStatus(error.message||'文件解析失败');toast(error.message||'文件解析失败','err');}
    };
    const fileInput=$('#aprd-import-file');
    $('[data-import-browse]').addEventListener('click',(event)=>{event.preventDefault();fileInput.click();});
    $('.aprd-upload-zone').addEventListener('click',(event)=>{if(!event.target.closest('[data-import-browse]'))fileInput.click();});
    fileInput.onchange=()=>{const file=fileInput.files?.[0];fileInput.value='';if(file)parseFile(file);};
    $('[data-import-paste]').onclick=async()=>{
      const text=$('#aprd-import-text').value.trim();
      if(!text){toast('请先粘贴 Excel 表格内容','warn');return;}
      updateStatus('正在解析粘贴的表格…');
      try{acceptParsed(await parseRosterText(text,grade));updateStatus('解析完成，请检查预览后确认导入。');}
      catch(error){updateStatus(error.message||'粘贴内容解析失败');toast(error.message||'解析失败','err');}
    };
    $('#aprd-import-rows').addEventListener('input',(event)=>{
      const input=event.target.closest('[data-import-field]');
      if(!input)return;
      const index=Number(input.dataset.index),field=input.dataset.importField;
      if(importRows[index])importRows[index][field]=input.value;
    });
    $('#aprd-import-rows').addEventListener('change',(event)=>{
      const action=event.target.closest('[data-import-action]');
      if(action){const row=importRows[Number(action.dataset.importAction)];if(row)row.action=action.value;renderPreview();return;}
      const field=event.target.closest('[data-import-field]');
      if(field&&['name','subject'].includes(field.dataset.importField))renderPreview();
    });
    $('[data-import-confirm]').onclick=async()=>{
      refreshDuplicates();
      const selected=importRows.filter(row=>row.action!=='skip');
      const invalid=selected.filter(row=>!String(row.name||'').trim()||!String(row.subject||'').trim());
      if(invalid.length){toast('请先补全 '+invalid.length+' 条记录的姓名和学科，或将其设为跳过','warn');return;}
      const additions=selected.filter(row=>row.action==='add');
      const updates=selected.filter(row=>row.action==='update'&&row.duplicateId);
      try{
        $('[data-import-confirm]').disabled=true;
        updateStatus('正在写入教师名单…');
        const steps=dialog.querySelectorAll('.aprd-import-steps li');
        if(steps[2])steps[2].classList.add('on');
        let addedIds=[];
        if(additions.length){
          const result=await api.post('/teachers',{grade,items:additions.map(row=>({name:row.name,subject:row.subject}))});
          addedIds=Array.isArray(result?.ids)?result.ids:[];
        }
        for(const row of updates){
          await api.patch('/teachers/'+row.duplicateId,{name:row.name,subject:row.subject,active:1});
        }
        const teacherMeta={...(prefs.teacherMeta||{})};
        additions.forEach((row,index)=>{
          const id=addedIds[index];
          if(id&&(row.department||''))teacherMeta[String(id)]={...(teacherMeta[String(id)]||{}),department:row.department};
        });
        updates.forEach(row=>{
          if(row.department)teacherMeta[String(row.duplicateId)]={...(teacherMeta[String(row.duplicateId)]||{}),department:row.department};
        });
        if(JSON.stringify(teacherMeta)!==JSON.stringify(prefs.teacherMeta||{}))await savePrefs({teacherMeta});
        close();
        await load();
        toast('导入完成：新增 '+additions.length+' 人，更新 '+updates.length+' 人，跳过 '+(importRows.length-additions.length-updates.length)+' 人','ok',3600);
      }catch(error){
        $('[data-import-confirm]').disabled=false;
        updateStatus(error.message||'导入失败，请检查名单后重试');
        toast(error.message||'导入失败','err');
      }
    };
  };

  const openEditor = (title, fields, initial, onSave) => {
    const dialog = document.createElement('div'); dialog.className='aprd-dialog';
    dialog.innerHTML = '<form class="aprd-editor"><h3>'+esc(title)+'</h3>'+
      fields.map(f=>{
        const value=initial[f.key]??'';
        const required=f.required?' required':'';
        const input=f.type==='select'?'<select name="'+escAttr(f.key)+'"'+required+'>'+f.options.map(o=>'<option '+(String(value)===String(o.value)?'selected':'')+' value="'+escAttr(o.value)+'">'+esc(o.label)+'</option>').join('')+'</select>'
          :f.type==='textarea'?'<textarea name="'+escAttr(f.key)+'">'+esc(value)+'</textarea>'
          :'<input name="'+escAttr(f.key)+'" type="'+(f.type||'text')+'" value="'+escAttr(value)+'"'+required+(f.min!==undefined?' min="'+f.min+'"':'')+(f.step?' step="'+f.step+'"':'')+'>';
        return '<label>'+esc(f.label)+input+'</label>';
      }).join('')+
      '<div class="aprd-foot"><button type="button" data-cancel>取消</button><button class="primary" type="submit">保存</button></div></form>';
    (root.querySelector('.attendance-prd') || root).append(dialog); const form=dialog.querySelector('form');
    classPicker(form.elements.namedItem('class_name'), { courses: timetableCourses, qualified: true });
    /* 时长单位=天 时，时长换成「上午/下午/1天」选择；小时/月仍用数字（用户 11-15 要求） */
    const durationUnit=form.querySelector('[name="duration_unit"]');
    const durationInput=form.querySelector('[name="days"]');
    if(durationUnit&&durationInput){
      const dayPart=document.createElement('select');
      dayPart.name='day_part';dayPart.hidden=true;
      dayPart.innerHTML=['上午','下午','1天'].map(v=>'<option value="'+v+'">'+v+'</option>').join('');
      if(initial.day_part)dayPart.value=initial.day_part;
      durationInput.after(dayPart);
      const syncDurationMode=()=>{
        const byDay=durationUnit.value==='day';
        durationInput.hidden=byDay;durationInput.disabled=byDay;
        dayPart.hidden=!byDay;dayPart.disabled=!byDay;
      };
      durationUnit.addEventListener('change',syncDurationMode);
      syncDurationMode();
    }
    dialog.querySelector('[data-cancel]').onclick=()=>dialog.remove();
    form.onsubmit=async e=>{
      e.preventDefault();
      const submit=form.querySelector('[type="submit"]');
      if(submit.disabled)return;
      submit.disabled=true;
      try{await onSave(Object.fromEntries(new FormData(form)));dialog.remove();}
      catch(err){toast(attendanceErrorText(err),'err');}
      finally{submit.disabled=false;}
    };
  };

  const editWorkspaceEntry = (type,result,{teacher,state}) => {
    const key=draftKey(type), keys=reportKeys(type,result);
    const statuses=keys.filter(field=>ATTENDANCE_STATE_KEYS.includes(field));
    const selected=statuses.find(field=>['y','n'].includes(state[field]));
    const choices=statuses.flatMap(field=>[
      {value:field+':y',label:GRID_STATE_LABELS[field]+' · 正常'},
      {value:field+':n',label:GRID_STATE_LABELS[field]+' · 异常'},
    ]);
    const fields=[
      ...(statuses.length?[{key:'mark',label:'考勤状态',type:'select',options:[{value:'',label:'未登记'},...choices]}]:[]),
      ...(keys.includes('leave')?[{key:'leave',label:'请假',type:'select',options:[
        {value:'',label:'无'},...[...new Set([...LEAVE_TYPES,state.leave].filter(Boolean))].map(value=>({value,label:value})),
      ]}]:[]),
      {key:'remark',label:'备注'},
    ];
    const initial={mark:selected?selected+':'+state[selected]:'',leave:state.leave||'',remark:state.remark||''};
    openEditor('编辑考勤记录 · '+teacher.name,fields,initial,async data=>{
      if(tab!==type||draftKey(type)!==key||generating)throw new Error('工作表已切换，请重新打开编辑');
      const [field,value]=String(data.mark||'').split(':');
      const changes={};
      if(statuses.length&&data.mark!==initial.mark){
        if(field)changes[field]=value;
        else if(selected)changes[selected]='u';
      }
      for(const name of ['leave','remark']){
        if(data[name]!==undefined&&data[name].trim()!==initial[name])changes[name]=data[name].trim();
      }
      if(!Object.keys(changes).length)return;
      if(result){
        const updated={...state,...changes};
        if(field && changes[field])for(const other of ATTENDANCE_STATE_KEYS)if(other!==field)updated[other]='u';
        const next=result.rows.map(entry=>String(entry.teacher.id)===String(teacher.id)
          ? {...entry,state:shownState(updated)} : entry);
        await changeResult(type,result,next);
      }else{
        for(const [name,value] of Object.entries(changes))updateDraft(teacher,name,value);
        scheduleAutoSave('seat');
        await flushAutoSave();
        paint();
      }
    });
  };

  const openSubjectManager = () => {
    if(!grade){toast('请先新建或选择归属年级','warn');return;}
    const selectedGrade=grade;
    const dialog=document.createElement('div');
    dialog.className='aprd-dialog';
    dialog.innerHTML='<form class="aprd-editor" role="dialog" aria-modal="true" aria-labelledby="aprd-subject-title">'
      +'<h3 id="aprd-subject-title">学科管理 · '+esc(grade)+'</h3><div class="aprd-subject-list" data-subject-list></div>'
      +'<label>新增学科<input name="subject" maxlength="20" required placeholder="输入学科名称"></label>'
      +'<div class="aprd-foot"><button type="button" data-close-subjects>完成</button><button class="primary" type="submit">新增学科</button></div></form>';
    (root.querySelector('.attendance-prd')||root).append(dialog);
    const form=dialog.querySelector('form'), list=dialog.querySelector('[data-subject-list]');
    let savingSubjects=false;
    const updateCatalog=async next=>{
      if(savingSubjects||grade!==selectedGrade)return false;
      savingSubjects=true;
      form.querySelector('[type="submit"]').disabled=true;
      try{
        await flushAutoSave();
        await queueSave(()=>savePrefs({subjectsByGrade:{...prefs.subjectsByGrade,[selectedGrade]:next}}));
        return true;
      }catch(error){toast(attendanceErrorText(error),'err');return false;}
      finally{savingSubjects=false;form.querySelector('[type="submit"]').disabled=false;}
    };
    const draw=()=>{
      const counts=subjectTeacherCounts();
      list.innerHTML=teacherSubjects().map(name=>{
        const count=counts.get(name)||0;
        return '<div><span>'+esc(name)+' · '+count+' 位教师</span>'
          +'<button type="button" class="aprd-op danger" aria-label="删除'+esc(name)+'" data-remove-subject="'+esc(name)+'">删除</button></div>';
      }).join('')||'<p>当前没有学科</p>';
    };
    list.onclick=async event=>{
      const button=event.target.closest('[data-remove-subject]');
      if(!button||savingSubjects)return;
      const name=button.dataset.removeSubject, count=subjectTeacherCounts().get(name)||0;
      if(count){toast('还有 '+count+' 位在岗教师使用「'+name+'」，请在花名册更换学科后再删除','warn');return;}
      if(subjectCatalog().includes(name)&&await updateCatalog(subjectCatalog().filter(item=>item!==name))){
        if(subject===name)subject='';
        draw();
      }
    };
    form.onsubmit=async event=>{
      event.preventDefault();
      const input=form.elements.namedItem('subject'), name=input.value.trim();
      if(!name)return;
      if(teacherSubjects().includes(name)){toast('该学科已存在','warn');return;}
      if(await updateCatalog([...subjectCatalog(),name])){input.value='';draw();input.focus();}
    };
    dialog.querySelector('[data-close-subjects]').onclick=()=>{if(!savingSubjects)paint();};
    draw();
    form.elements.namedItem('subject').focus();
  };

  const editLeaveRecord = (record = null, defaultTeacher = null) => {
    const recordName=record?.name||record?.teacher||'';
    const unitOf=record?.duration_unit==='month'?'month':record?.duration_unit==='hour'?'hour':'day';
    /* 历史数据的「整天」编辑时统一回显为「1天」（用户 11-15 要求） */
    const dayPartOf=(record?.day_part==='整天'?'1天':record?.day_part)||(['morning','afternoon'].includes(record?.duration_unit)
      ?(record.duration_unit==='morning'?'上午':'下午')
      :(Number(record?.days??record?.duration??1)>=1?'1天':'上午'));
    const amountOf=unitOf==='day'?dayPartOf:(record?.months??record?.hours??record?.duration??1);
    openEditor(record?'修改请假记录':'登记请假',[
      /* 教师直接手输：全校名单太长，下拉翻半天反而慢 */
      {key:'teacher',label:'教师姓名',type:'text',required:true},
      {key:'type',label:'类型',type:'select',options:[{value:'',label:'无（取消请假）'},...LEAVE_TYPES.map(x=>({value:x,label:x}))]},
      {key:'start_date',label:'开始日期',type:'date'},
      {key:'end_date',label:'结束日期',type:'date'},
      /* 时长单位放在时长上方，支持 小时/天/月；天用 上午/下午/1天（用户 11-15 要求），状态不再让用户选 */
      {key:'duration_unit',label:'时长单位',type:'select',options:[
        {value:'hour',label:'小时'},
        {value:'day',label:'天'},
        {value:'month',label:'月'},
      ]},
      {key:'days',label:'请假时长',type:'number',min:'0.01',step:'any'},
      {key:'remark',label:'备注',type:'textarea'},
    ],{
      teacher:recordName||defaultTeacher?.name||'',
      type:record?.type||'',start_date:record?.start_date||date,end_date:record?.end_date||date,
      days:amountOf,duration_unit:unitOf,day_part:dayPartOf,remark:record?.remark||'',
    },async data=>{
      const teacherName=String(data.teacher||'').trim();
      if(data.type && !teacherName)throw new Error('请填写教师姓名');
      const who=teachers.find(x=>x.name===teacherName);
      const duration = data.type ? parseLeaveDuration(data.duration_unit==='day'?data.day_part:data.days,data.duration_unit) : null;
      if(data.type && data.end_date < data.start_date)throw new Error('结束日期不能早于开始日期');
      const next=record
        ? leaveRecords.filter(x=>x!==record&&String(x.id)!==String(record.id))
        : leaveRecords.slice();
      if(data.type){
        next.push({
          ...(record||{}),id:record?.id||Date.now(),grade:record?.grade||grade,
          name:teacherName||recordName||'',subject:who?.subject||record?.subject||'',type:data.type,
          start_date:data.start_date||date,end_date:data.end_date||data.start_date||date,
          ...duration,status:record?.status||'已批',remark:data.remark||'',
        });
      }
      await setGridLeaveMark(record,data.type||'');
      await savePrefs({leaves:next});
      await load();
    });
  };
  const handleClassStatus = async teacher => {
    const table=await getTable('class');
    const records=(table.rows||[]).filter(row=>{
      const data=rowData(row), record=data.__classRecord||{};
      return !data.__deleted && row.teacher===teacher.name && Number(record.period??period)===Number(period);
    });
    const current=deriveRosterState(teacher,{seatRows:details.seat?.rows||[],classRows:table.rows||[],researchRows:details.research?.rows||[],leaveRecords,date,period}).class;
    const existing=records.find(row=>String(rowData(row).__classRecord?.class_name||'').trim())||records[0];
    const existingData=existing?{...rowData(existing).__classRecord}:{};
    const hasClassName=!!String(existingData.class_name||'').trim();
    if(records.length&&hasClassName&&(current==='y'||current==='n')){
      const next=nextTriState(current);
      records.forEach(row=>{
        const data={...rowData(row)},record={...data.__classRecord,status:next};
        row.data={...data,__classRecord:record};
      });
      await saveRows('class',table,table.rows||[]);
      await load();
      return;
    }
    openEditor('登记上课情况',[
      {key:'class_name',label:'班级',required:true},
      {key:'period',label:'节次',type:'select',options:DEFAULT_PERIODS.map(p=>({value:p.no,label:p.label}))},
      {key:'status',label:'上课状态',type:'select',options:[{value:'u',label:'未登记'},{value:'y',label:'已上课'},{value:'n',label:'未上课'}]},
      {key:'listeners',label:'听课教师'},
      {key:'remark',label:'备注',type:'textarea'},
    ],{
      class_name:existingData.class_name||'',period:String(existingData.period??period),
      status:existingData.status==='n'?'n':'y',
      listeners:Array.isArray(existingData.listeners)?existingData.listeners.join('、'):'',
      remark:existingData.remark||'',
    },async data=>{
      let row=existing;
      if(!row){
        row=(table.rows||[]).find(item=>item.teacher===teacher.name&&!rowData(item).__classRecord&&!rowData(item).__deleted);
        if(!row){row={teacher:teacher.name,subject:teacher.subject||'',data:{}};table.rows.push(row);}
      }
      const record={
        ...existingData,class_name:String(data.class_name||'').trim(),period:Number(data.period??period),
        status:data.status||'u',
        listeners:String(data.listeners||'').split(/[、,，]/).map(x=>x.trim()).filter(Boolean),
        remark:data.remark||'',
      };
      row.data={...rowData(row),__classRecord:record};
      await saveRows('class',table,table.rows||[]);
      await load();
    });
  };
  const handleResearchStatus = async teacher => {
    const table=await getTable('research');
    const subjectName=String(teacher.subject||'').trim();
    const members=teachers.filter(item=>String(item.subject||'').trim()===subjectName).map(item=>item.name);
    const existing=(table.rows||[]).find(row=>{
      const data=rowData(row),record=data.__research||{};
      return !data.__deleted && !!data.__research
        && String(record.subject||row.subject||'').trim()===subjectName
        && matchesAttendancePeriod(record.period_time,period);
    });
    const updateAttendance=async(row,record,formData=null)=>{
      const attendees=new Set(Array.isArray(record.attendees)?record.attendees:[]);
      attendees.add(teacher.name);
      const present=members.filter(name=>attendees.has(name));
      const nextRecord={
        ...record,...(formData||{}),subject:subjectName,expected:members.length,
        attendees:present,absent:members.filter(name=>!present.includes(name)),
        status:present.length?'已登记':'待登记',
      };
      row.data={...rowData(row),__research:nextRecord};
      await saveRows('research',table,table.rows||[]);
      await load();
    };
    if(existing){
      const record={...rowData(existing).__research};
      if(!String(record.period_time||'').trim()||!String(record.host||'').trim()){
        openEditor('完善教研登记',[
          {key:'period_time',label:'节次/时间',required:true},
          {key:'location',label:'地点'},
          {key:'host',label:'主持人',required:true},
        ],{period_time:record.period_time||(period===0?'全天':'第'+period+'节'),location:record.location||'',host:record.host||teacher.name},
        async data=>updateAttendance(existing,record,data));
        return;
      }
      const attendees=new Set(Array.isArray(record.attendees)?record.attendees:[]);
      if(attendees.has(teacher.name))attendees.delete(teacher.name);else attendees.add(teacher.name);
      const present=members.filter(name=>attendees.has(name));
      existing.data={...rowData(existing),__research:{
        ...record,subject:subjectName,expected:members.length,attendees:present,
        absent:members.filter(name=>!present.includes(name)),status:present.length?'已登记':'待登记',
      }};
      await saveRows('research',table,table.rows||[]);
      await load();
      return;
    }
    openEditor('登记教研签到',[
      {key:'period_time',label:'节次/时间',required:true},
      {key:'location',label:'地点'},
      {key:'host',label:'主持人',required:true},
    ],{period_time:(period===0?'全天':'第'+period+'节'),location:'',host:teacher.name},async data=>{
      const attendees=[teacher.name];
      table.rows.push({
        teacher:subjectName||teacher.name,subject:subjectName,
        data:{__research:{
          ...data,subject:subjectName,expected:members.length,attendees,
          absent:members.filter(name=>!attendees.includes(name)),status:'已登记',
        }},
      });
      await saveRows('research',table,table.rows);
      await load();
    });
  };
  const toggle = async (teacher,key) => {
    const t=await getTable('seat');
    let row=t.rows.find(r=>r.teacher===teacher.name);
    if(!row){row={teacher:teacher.name,subject:teacher.subject||'',data:{}};t.rows.push(row);}
    const d={...rowData(row)}, periods={...(d.__periods||{})}, cur={...(periods[String(period)]||{})};
    if(key==='listen'){
      cur.listen_class=cur.listen_class?'':'未指定班级';
    } else cur[key]=nextTriState(cur[key]||'u');
    periods[String(period)]=cur; d.__periods=periods; row.data=d;
    await persistAndReload('seat',t.rows);
  };
  /* 六张表共用同一个批量导出面板，避免各页签样式、水印状态不一致。 */
  const exportMenuHtml = (count) => '<div class="aprd-export-wrap"><button type="button" class="aprd-op aprd-export-toggle" data-roster-export-toggle>导出<i class="aprd-caret" aria-hidden="true"></i></button>'
    + '<div class="aprd-export-menu aprd-export-sheet" data-roster-export-menu hidden>'
    + '<div class="aprd-export-sheet-head"><b>导出当前工作表</b><span>' + esc(tab==='roster' && allGrades ? '全部年级' : grade || '全部年级') + ' · 共 ' + count + ' 人</span></div>'
    + '<div class="aprd-export-formats">'
    + '<button type="button" data-roster-export="xlsx"><i class="aprd-export-ico xlsx">X</i><span><b>Excel 表格</b><small>.xlsx 可编辑</small></span></button>'
    + '<button type="button" data-roster-export="csv"><i class="aprd-export-ico csv">C</i><span><b>CSV 文件</b><small>.csv 通用格式</small></span></button>'
    + '<button type="button" data-roster-export="pdf"><i class="aprd-export-ico pdf">P</i><span><b>PDF 文档</b><small>打印另存 PDF</small></span></button>'
    + '<button type="button" data-roster-export="png"><i class="aprd-export-ico png">图</i><span><b>PNG 图片</b><small>先预览再保存</small></span></button>'
    + '</div><div class="aprd-export-divider"></div>'
    + '<div class="aprd-export-sheet-foot">'
    + '<label class="aprd-export-switch"><input type="checkbox" id="aprd-export-watermark" ' + (watermarkOn ? 'checked' : '') + '><span>导出带水印</span></label>'
    + '<label class="aprd-export-field"><span>水印文案</span><input type="text" id="aprd-export-watermark-text" value="' + esc(watermarkText) + '" placeholder="留空默认：年级＋表名" ' + (watermarkOn ? '' : 'disabled') + '></label>'
    + '</div></div></div>';
  const currentExportType = () => ['seat', 'class', 'research', 'leave', 'summary'].includes(tab) ? tab : 'roster';
  const teacherSnapshot = teacher => ({
    id:String(teacher.id), name:teacher.name, subject:teacher.subject||'', grade:teacher.grade||grade,
    department:deptOf(teacher),
  });
  const draftContext = rows => ({
    leaveRecords:leavesForSelection(), date, period, seatRows:rows,
    classRows:details.class?.rows||[], researchRows:details.research?.rows||[],
  });
  const recordedPeriods = context => {
    if(context.period!==0)return [];
    const collect = row => {
      const data=rowData(row);
      if(data.__deleted)return [];
      return [...Object.keys(data.__teacherGrid||{}),...Object.keys(data.__periods||{}),data.__classRecord?.period,
        ...(data.__research ? DEFAULT_PERIODS.filter(p=>matchesAttendancePeriod(data.__research.period_time,p.no)).map(p=>p.no) : [])];
    };
    const values=[...context.seatRows,...context.classRows,...context.researchRows].flatMap(collect)
      .concat(context.leaveRecords.filter(record=>record.source==='grid').map(record=>record.source_period));
    return [...new Set(values.map(value=>Number(String(value??'').replace(/^第|节$/g,''))).filter(value=>Number.isInteger(value)&&value>0))]
      .sort((a,b)=>a-b);
  };
  const draftState = (teacher,context,periods=recordedPeriods(context)) => {
    const seatRows=context.seatRows;
    const stateAt = atPeriod => {
      const at={...context,period:atPeriod};
      const merged=deriveRosterState(teacher,at), own=deriveTableGridState(teacher,'seat',seatRows,at);
      const saved=seatRows.find(row=>!rowData(row).__deleted && matchesGridTeacher(row,teacher)
        && rowData(row).__teacherGrid?.[String(atPeriod)]);
      const fields=rowData(saved).__teacherGrid?.[String(atPeriod)]?.workspaceFields || [];
      const useOwnStatus=fields.some(key=>ATTENDANCE_STATE_KEYS.includes(key));
      const listeners=[...new Set(context.classRows.flatMap(row=>{
        const data=rowData(row), record=data.__classRecord;
        return !data.__deleted && record && Number(record.period??atPeriod)===atPeriod && matchesGridTeacher(row,teacher)
          ? record.listeners || [] : [];
      }))];
      const legacyRemark=()=>{
        for(const row of [...context.classRows,...context.researchRows]){
          const data=rowData(row);
          if(data.__deleted)continue;
          if(data.__classRecord&&matchesGridTeacher(row,teacher)&&Number(data.__classRecord.period??atPeriod)===atPeriod&&data.__classRecord.remark)return data.__classRecord.remark;
          if(data.__research?.attendees?.includes(teacher.name)&&matchesAttendancePeriod(data.__research.period_time,atPeriod)&&data.__research.remark)return data.__research.remark;
        }
        return '';
      };
      return {fields, state:shownState({
        ...(useOwnStatus ? {sit:own.sit,class:own.class,listen:own.listen,research:own.research}
          : {sit:merged.sit,class:merged.class,listen:merged.listenStatus,research:merged.researchStatus}),
        leave:fields.includes('leave') ? own.leave || '' : merged.leave || own.leave || '',
        remark:fields.includes('remark') ? own.remark : own.remark || merged.seatRecord?.remark || legacyRemark(),
        listeners,
      })};
    };
    const {fields,state}=stateAt(context.period);
    if(!periods.length)return state;
    const other=periods.map(atPeriod=>stateAt(atPeriod).state);
    const priority=['class','sit','listen','research'];
    const markOf=value=>priority.find(key=>state[key]===value||other.some(item=>item[key]===value));
    const explicit=fields.some(key=>priority.includes(key));
    const winner=explicit ? priority.find(key=>['y','n'].includes(state[key])) : markOf('y')||markOf('n');
    const status=winner && (state[winner]==='y'||(!explicit&&other.some(item=>item[winner]==='y'))?'y':'n');
    return shownState({
      ...Object.fromEntries(ATTENDANCE_STATE_KEYS.map(key=>[key,key===winner?status:'u'])),
      leave:fields.includes('leave') ? state.leave : state.leave || other.find(item=>item.leave)?.leave || '',
      remark:fields.includes('remark') ? state.remark : [...new Set([state,...other].map(item=>item.remark).filter(Boolean))].join('；'),
      listeners:[...new Set([state,...other].flatMap(item=>item.listeners))],
    });
  };
  const attendanceEntries = (type,{result=shownResult(type),filtered=true}={}) => {
    if(result) return result.rows.filter(({teacher})=>!filtered||matchesTeacherFilter(teacher));
    const context=draftContext(getDraftRows('seat'));
    const periods=recordedPeriods(context), list=filtered ? visibleTeachers() : teachers;
    return list.map(teacher=>({teacher,state:draftState(teacher,context,periods)}));
  };
  const updateDraft = (teacher,key,value) => {
    const row=updateTeacherGrid(getDraftRows('seat'),teacher,'seat',period,key,value,{leaveRecords:leavesForSelection(),date});
    row.workspaceFields=[...new Set([...(row.workspaceFields||[]),key])];
  };
  const workspaceTools = (type, result) => {
    const isWorksheet=Boolean(WORKSHEET_KEYS[type]);
    const generateMenu='<div class="aprd-export-wrap"><button type="button" class="aprd-generate-btn" data-generate-toggle>生成'
      +(GENERATE_LABELS[generateType]||'班表')+'<i class="aprd-caret"></i></button>'
      +'<div class="aprd-export-menu aprd-generate-menu" data-generate-menu hidden>'
      +Object.keys(GENERATE_LABELS).map(t=>'<button type="button" data-generate-type="'+t+'" class="'+(generateType===t?'on':'')+'">生成'+GENERATE_LABELS[t]+'</button>').join('')
      +'</div></div>';
    if(type==='seat') return '<button type="button" class="aprd-op '+(seatEditing?'on':'')+'" data-seat-edit-toggle>'+(seatEditing?'编辑中':'编辑')+'</button>'
      +(seatEditing ? '<button type="button" class="aprd-op primary" data-seat-confirm>确定</button><button type="button" class="aprd-op" data-seat-cancel>取消（重置）</button>'+generateMenu : '');
    return '<button type="button" class="aprd-op" data-subject-manage>学科管理</button>'
      +(isWorksheet ? '<button type="button" class="aprd-op" data-workspace-edit>编辑</button>'+generateMenu : '')
      +(isWorksheet && resultFor(type) ? '<button type="button" class="aprd-op" data-workspace-mode>'+(result?'返回登记':'查看确认结果')+'</button>' : '')
      +(type==='leave' ? '<button type="button" class="aprd-op" data-leave-records>'+(showLeaveRecords?'返回工作表':'请假明细')+'</button>' : '');
  };
  const rosterHtml = (type = 'roster') => {
    const isRoster=type==='roster';
    const result=isRoster ? null : shownResult(type);
    const editable=!isRoster && !result && (type!=='seat' || seatEditing);
    const entries=isRoster ? rosterScope().filter(matchesTeacherFilter).map(teacher=>({teacher})) : attendanceEntries(type,{result});
    const activeStateKeys=isRoster ? [] : reportKeys(type,result);
    const columns = type === 'roster'
      ? ['序号','归属部门','归属年级','姓名','学科','在职状态','备注','操作']
      : ['序号','归属部门','归属年级','姓名','学科',...activeStateKeys.map(key=>result&&type==='class'&&key==='listen'?'听课人':GRID_STATE_LABELS[key]),'备注','操作'];
    const actionsOf = teacher => !isRoster
      ? (type==='seat' && !seatEditing ? '' : '<div class="aprd-actions"><button type="button" class="aprd-op" data-edit-work-record="'+esc(teacher.id)+'">编辑</button>'
        +(result?'<button type="button" class="aprd-op danger" data-delete-work-record="'+esc(teacher.id)+'">删除</button>':type==='seat'&&seatEditing?'<button type="button" class="aprd-op danger" data-disable="'+esc(teacher.id)+'">删除</button>':'')+'</div>')
      : '<div class="aprd-actions"><button type="button" class="aprd-op" data-edit="'+esc(teacher.id)+'">编辑</button>'
      +'<button type="button" class="aprd-op danger" data-disable="'+esc(teacher.id)+'">删除</button></div>';
    const rows = entries.map(({teacher,state},index) => {
      if (type === 'roster') {
        const employment=employmentOf(teacher);
        return '<tr><td>'+(index+1)+'</td><td>'+esc(deptOf(teacher))+'</td><td>'+esc(teacher.grade||grade)+'</td>'
          +'<td><b>'+esc(teacher.name)+'</b></td><td>'+esc(teacher.subject||'')+'</td>'
          +'<td><span class="aprd-employment" data-employment="'+employment+'">'+employment+'</span></td>'
          +'<td><input type="text" class="aprd-note-input" data-roster-note="'+esc(teacher.id)+'" value="'+escAttr(noteOf(teacher))+'" aria-label="'+escAttr(teacher.name+' 备注')+'"></td>'
          +'<td>'+actionsOf(teacher)+'</td></tr>';
      }
      const shown = state;
      /* 状态格做成下拉样式（设计稿）：点一下按 空白→√→×→空白 循环。
         未登记统一写「空白」，可编辑时右侧带一个小箭头。 */
      const mark = (key,value) => {
        value = value === 'y' || value === 'n' ? value : 'u';
        const label = value === 'y' ? '√' : value === 'n' ? '×' : '空白';
        const stateText = value === 'y' ? '正常' : value === 'n' ? '异常' : '未登记';
        const aria = 'aria-label="'+esc(teacher.name+' '+({class:'上课',sit:'坐班',listen:'听课',research:'教研'}[key])+'：'+stateText)+'"';
        if (!editable) return '<span class="aprd-mark '+value+(value==='u'?' ap-placeholder':'')+'" '+aria+'>'+(value==='u'?'—':label)+'</span>';
        return '<button type="button" class="aprd-select '+value+'" data-grid-person="'+esc(teacher.id)+'" data-grid-key="'+key+'" '+aria
          +'><span>'+label+'</span><i class="aprd-caret"></i></button>';
      };
      const {listen,research}=shown;
      const leave = editable ? '<span class="aprd-leave-wrap'+(state.leave?' on':'')+'"><select class="aprd-leave-select '+(state.leave?'on':'')+'" data-grid-person="'+esc(teacher.id)+'" data-grid-key="leave" aria-label="'+esc(teacher.name+' 请假')+'">'
        +['',...new Set([...LEAVE_TYPES,state.leave].filter(Boolean))].map(value=>'<option value="'+esc(value)+'" '+(state.leave===value?'selected':'')+'>'+esc(value||'无')+'</option>').join('')+'</select><i class="aprd-caret" aria-hidden="true"></i></span>'
        : (state.leave?'<span class="aprd-mark leave">'+esc(state.leave)+'</span>':'<span class="aprd-mark ap-placeholder">—</span>');
      /* 备注列直接用行内输入框，默认空白，点进去就能写（用户 11-15 要求）。 */
      const remark = editable
        ? '<input type="text" class="aprd-note-input" data-grid-person="'+esc(teacher.id)+'" data-grid-key="remark" value="'+escAttr(state.remark||'')+'" placeholder="备注" aria-label="'+escAttr(teacher.name+' 备注')+'">'
        : '<span class="aprd-remark" title="'+escAttr((state.remark||''))+'">'+esc(state.remark||'')+'</span>';
      const stateCells = activeStateKeys.map(key => {
        if (key === 'leave') return '<td>'+leave+'</td>';
        if (key === 'listen') return '<td>'+mark('listen',listen)
          +(result && type==='class' && shown.listeners?.length ? ' '+esc(shown.listeners.join('、')) : '')+'</td>';
        if (key === 'research') return '<td>'+mark('research',research)+'</td>';
        return '<td>'+mark(key,shown[key])+'</td>';
      }).join('');
      return '<tr><td>'+(index+1)+'</td><td>'+esc(deptOf(teacher))+'</td><td>'+esc(teacher.grade||grade)+'</td>'
        +'<td><b>'+esc(teacher.name)+'</b></td><td>'+esc(teacher.subject||'')+'</td>'
        +stateCells+'<td>'+remark+'</td>'
        +'<td>'+actionsOf(teacher)+'</td></tr>';
    }).join('');
    const currentStates = entries.map(({state})=>state);
    /* 列表和计数共用同一份筛选结果。 */
    const kpiOf = {
      sit:['正在坐班',state=>state.sit==='y'],
      class:['正在上课',state=>state.class==='y'],
      listen:['听课教师',state=>state.listen===true || state.listen==='y'],
      research:['教研教师',state=>state.research===true || state.research==='y'],
      leave:['请假教师',state=>!!state.leave],
    };
    const summaryItems = [
      ['当前筛选教师',entries.length],
      ...(activeStateKeys||[]).map(key=>{
        const [label,match]=kpiOf[key];
        return [label,currentStates.filter(match).length];
      }),
    ];
    const summaryStrip = !isRoster
      ? '<div class="aprd-kpis aprd-grid-summary">'+summaryItems.map(([label,value])=>
        '<div class="aprd-kpi'+(label==='请假教师'?' leave':'')+'"><b>'+value+'</b><span>'+label+'</span></div>').join('')+'</div>'
      : '';
    return teacherAddCardHtml()
      +(isRoster||type==='seat'?'':'<div class="aprd-toolbar"><div class="aprd-toolbar-main">'+workspaceTools(type,result)+'</div></div>')
      +(result?'<p class="aprd-result-state" role="status">已确认结果 · '+esc(date)+' · '+(period===0?'全天':'第'+period+'节')+'</p>':'')+summaryStrip
      +'<div class="aprd-table-wrap"><table><thead><tr>'+columns.map(column=>'<th>'+column+'</th>').join('')
      +'</tr></thead><tbody>'+(rows||'<tr><td colspan="'+columns.length+'" class="aprd-empty">'+(result?'当前没有符合条件的确认记录':'当前筛选下暂无教师')+'</td></tr>')+'</tbody></table></div>';
  };
  const leaveHtml = () => {
    const scope = leaveRecords.filter(record=>!record.grade||record.grade===grade);
    const shown=scope.filter(matchesLeave);
    return '<div class="aprd-toolbar"><div class="aprd-toolbar-main">'+workspaceTools('leave',shownResult('leave'))+'</div></div>'
      +'<div class="aprd-table-wrap"><table><thead><tr>'+ATTENDANCE_COLUMNS.leave.map(c=>'<th>'+c+'</th>').join('')+'<th>操作</th></tr></thead><tbody>'+shown.map((x)=>'<tr><td>'+esc(x.name)+'</td><td>'+esc(x.subject)+'</td><td>'+esc(x.type)+'</td><td>'+esc(x.start_date)+'</td><td>'+esc(x.end_date)+'</td><td>'+esc(formatLeaveDuration(x))+'</td><td><input type="text" class="aprd-note-input" data-leave-note="'+esc(x.id)+'" value="'+escAttr(x.remark||'')+'" placeholder="备注" aria-label="'+escAttr(x.name+' 备注')+'"></td><td><button data-edit-leave="'+esc(x.id)+'">编辑</button> <button data-delete-leave="'+esc(x.id)+'">删除</button></td></tr>').join('')+'</tbody></table></div>';
  };
  const summaryHtml = () => {
    const filteredTeachers=visibleTeachers();
    const filteredLeaves=leaveRecords.filter(item=>(!item.grade||item.grade===grade)&&matchesLeave(item));
    const s=calculateDailySummary({teachers:filteredTeachers,seatRows:details.seat?.rows||[],classRows:details.class?.rows||[],researchRows:details.research?.rows||[],leaveRecords:filteredLeaves,date});
    const kpis=[['应到教师',s.expectedTeachers+'人'],['坐班次数',s.seatPresent],['上课次数',s.classes],['听课人次',s.listens],['请假人数',s.leavePeople+'人']];
    return '<div class="aprd-kpis">'+kpis.map(([a,b],i)=>'<div class="aprd-kpi"><span>'+a+'</span><b style="'+''+'">'+b+'</b></div>').join('')+'</div>'
      +'<div class="aprd-table-wrap"><table><thead><tr>'+ATTENDANCE_COLUMNS.summary.map(c=>'<th>'+c+'</th>').join('')+'</tr></thead><tbody>'+s.rows.map(r=>'<tr><td>'+r.serial+'</td><td>'+esc(r.name)+'</td><td>'+esc(r.subject)+'</td><td>'+r.seatPresent+'</td><td>'+r.classes+'</td><td>'+r.listens+'</td><td>'+r.research+'</td><td>'+esc(formatLeaveDuration({days:r.leaveDays,hours:r.leaveHours}))+'</td><td>'+esc(r.overall)+'</td></tr>').join('')+'</tbody></table></div>';
  };
  const renderPage = () => {
    const content = tab==='summary'?summaryHtml():tab==='leave'&&showLeaveRecords?leaveHtml():rosterHtml(tab);
    const periodRange = resolvePeriodRange(period);
    const isRoster=tab==='roster';
    const isLeaveDetail=tab==='leave' && showLeaveRecords;
    const title=TABS.find(([id])=>tab===id)[1];
    const departments=[...new Set(rosterTeachers.map(deptOf))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
    const employmentOptions=[...new Set(rosterTeachers.map(employmentOf))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
    const options=(values,selected)=>values.map(([value,label])=>'<option value="'+esc(value)+'"'
      +(value===selected?' selected':'')+'>'+esc(label)+'</option>').join('');
    const exportCount=isRoster ? rosterScope().filter(matchesTeacherFilter).length : visibleTeachers().length;
    const topWorkspaceTools = tab==='seat' ? workspaceTools('seat',shownResult('seat')) : '';
    const filterHtml = '<div class="aprd-filter aprd-top-filter"><div class="aprd-filter-fields">'
      +'<label>时间 <input type="date" id="aprd-date" value="'+date+'"></label>'
      +'<label>节次 <select id="aprd-period">'+options([['0','全天'],...DEFAULT_PERIODS.map(p=>[String(p.no),p.label])],String(period))+'</select></label>'
      +'<div class="aprd-time-range" role="group" aria-label="时段"><span>时段</span><input type="time" aria-label="开始时间" id="aprd-start" value="'+periodRange[0]+'"><span class="aprd-time-sep">—</span><input type="time" aria-label="结束时间" id="aprd-end" value="'+periodRange[1]+'"></div>'
      +subjectFilterHtml()+'</div><div class="aprd-filter-actions">'
      +(WORKSHEET_KEYS[tab] && (tab!=='seat' || seatEditing)?'<button type="button" class="primary" data-generate'+(grade?'':' disabled')+'>确认生成</button>'
        :'<button type="button" class="primary" data-apply-filters>✓ 确定</button>')
      +'<button type="button" data-reset-filters>↺ 重置</button></div></div>';
    root.innerHTML='<div class="attendance-prd aprd-unified">'
      +'<header class="aprd-head"><div class="aprd-head-title"><h2>考勤管理</h2><p>各类考勤表共用一份教师花名册</p></div>'
      +'<span class="aprd-live"><i></i>实时</span></header>'
      +'<div class="aprd-body"><section class="aprd-controls" aria-label="考勤操作与样例己戌">'
      +'<div class="aprd-topbar aprd-toolbar-main"><form class="aprd-search-form" id="aprd-search-form">'
      +'<input type="search" id="aprd-search" aria-label="搜索姓名、学科或部门" placeholder="搜索姓名 / 学科 / 部门" value="'+esc(search)+'">'
      +'<button type="submit" class="primary">搜索</button></form>'
      +'<button type="button" class="aprd-op aprd-voice" data-workspace-voice>'+icon('speak',15)+'语音速记</button>'
      +'<div class="aprd-top-actions">'
      +topWorkspaceTools
      +(tab==='summary'?'':isLeaveDetail?'<button type="button" class="primary" data-add-leave>＋ 新增请假</button>'
        :'<button type="button" class="primary aprd-add-btn" data-add '+(tab==='seat'&&!seatEditing?'hidden':'')+'>'+(showAddTeacher?'收起表单':'＋ 新建')+'</button>'
          +'<button type="button" class="aprd-op" data-roster-import>导入</button>')
      +exportMenuHtml(exportCount)+'</div></div>'
      +'<div class="aprd-scope">'
      +'<label>部门 <select id="aprd-department">'+options([['','全部部门'],...departments.map(d=>[d,d])],department)+'</select></label>'
      +'<label>年级 <select id="aprd-grade">'+options([...(isRoster?[['','全部年级']]:[]),...grades.map(g=>[g,g])],isRoster&&allGrades?'':grade)+'</select></label>'
       +'<label>在职状态 <select id="aprd-employment">'+options([['','全部状态'],...employmentOptions.map(s=>[s,s])],employment)+'</select></label>'
       +'<label>表的类型 <select id="aprd-table-type">'+options(TABS,tab)+'</select></label>'
       +filterHtml+'</section>'
      +'<section class="aprd-panel'+(isRoster?' aprd-roster-panel':'')+'" aria-labelledby="aprd-table-title"><h3 id="aprd-table-title">'+title+'</h3>'
       +content+'</section>'
      +'<footer class="aprd-maintenance">'+(isRoster?'<button type="button" data-subject-manage>学科管理</button>':'')
      +'<a href="#/work/attendance/maintenance">年级与数据维护</a></footer></div></div>';
    const generateToggle = root.querySelector('[data-generate-toggle]');
    const generateMenu = root.querySelector('[data-generate-menu]');
    if(generateToggle)generateToggle.onclick = () => { generateMenu.hidden = !generateMenu.hidden; };
    root.querySelectorAll('[data-generate-type]').forEach(button => button.onclick = () => {
      generateType = button.dataset.generateType;
      generateMenu.hidden = true;
      generateToggle.innerHTML = '生成'+(GENERATE_LABELS[generateType]||'班表')+'<i class="aprd-caret"></i>';
      root.querySelectorAll('[data-generate-type]').forEach(item => {
        if (item.classList) item.classList.toggle('on', item === button);
      });
    });
    const changeScope = async (control, action) => {
      if(busy || generating || !await flushBeforeSwitch() || busy || generating)return;
      if(control && root.querySelector('#'+control.id)!==control)return;
      await action();
    };
    root.querySelector('#aprd-table-type').onchange=async e=>{
      const target=e.target.value;
      e.target.value=tab;
      await changeScope(e.target,()=>{
        if(tab==='seat' && target!=='seat'){seatEditing=false;seatEditSnapshot=null;}
        tab=target;showLeaveRecords=false;showAddTeacher=false;
        if(GENERATE_LABELS[tab])generateType=tab;
        paint();
      });
    };
    root.querySelector('#aprd-grade').onchange=async e=>{
      const target=e.target.value;
      e.target.value=isRoster&&allGrades?'':grade;
      await changeScope(e.target,async()=>{
        allGrades=!target;
        subject='';showLeaveRecords=false;showAddTeacher=false;
        if(target && target!==grade){grade=target;await load();}
        else paint();
      });
    };
    root.querySelector('#aprd-department').onchange=e=>{department=e.target.value;subject='';paint();};
    root.querySelector('#aprd-employment').onchange=e=>{employment=e.target.value;paint();};
    root.querySelector('#aprd-date').onchange=async e=>{
      const target=e.target.value;
      e.target.value=date;
      if(target)await changeScope(e.target,async()=>{date=target;await load();});
    };
    root.querySelector('#aprd-period').onchange=async e=>{
      const target=Number(e.target.value);
      e.target.value=String(period);
      await changeScope(e.target,()=>{period=target;paint();});
    };
    root.querySelector('[data-apply-filters]')?.addEventListener('click',()=>changeScope(null,load));
    root.querySelector('[data-reset-filters]')?.addEventListener('click',()=>changeScope(null,async()=>{
      const today=TODAY();
      delete periodTimeEdits[[date,currentScheduleType(),grade,period].join('|')];
      search='';subject='';department='';employment='';period=0;
      if(date!==today){date=today;await load();}
      else paint();
    }));
    const rememberPeriodTime = () => {
      const start=root.querySelector('#aprd-start')?.value||'';
      const end=root.querySelector('#aprd-end')?.value||'';
      if(start&&end&&start>=end){toast('结束时间必须晚于开始时间','warn');paint();return;}
      periodTimeEdits[[date,currentScheduleType(),grade,period].join('|')]={start,end};
    };
    root.querySelector('#aprd-start')?.addEventListener('change',rememberPeriodTime);
    root.querySelector('#aprd-end')?.addEventListener('change',rememberPeriodTime);
    root.querySelector('[data-generate]')?.addEventListener('click',async()=>{
      const button=root.querySelector('[data-generate]');
      if(generating||!grade)return;
      const type=generateType;
      const label=button.textContent;
      generating=true;button.disabled=true;button.textContent='生成中…';
      try{
        if(resultFor(type)&&!await confirmDialog('重新生成会用当前登记覆盖这张确认结果。继续吗？'))return;
        await generateTable(type);
      }
      catch(e){toast(attendanceErrorText(e),'err');}
      finally{generating=false;if(button.isConnected){button.disabled=false;button.textContent=label;}}
    });
    root.querySelector('[data-workspace-voice]')?.addEventListener('click',()=>{
      if(tab==='roster' && allGrades && grades.length>1){
        toast('请先选择语音登记所属的年级','warn');
        root.querySelector('#aprd-grade').focus();
        return;
      }
      const startingTab=tab;
      const type=WORKSHEET_KEYS[tab] ? tab : 'seat';
      const selectedPeriod=period,selectedDate=date,selectedGrade=grade;
      const cols=[{key:'class',label:'上课',type:'check'},{key:'sit',label:'坐班',type:'check'},{key:'listen',label:'听课',type:'check'},{key:'research',label:'教研',type:'check'}];
      voiceSheet({rows:visibleTeachers().map(t=>({teacher:t.name,subject:t.subject})),cols,onApply:items=>{
        if(generating||tab!==startingTab||period!==selectedPeriod||date!==selectedDate||grade!==selectedGrade){toast('日期、年级或节次已切换，请重新语音登记','warn');return;}
        let count=0;
        for(const item of items){
          const matches=visibleTeachers().filter(t=>t.name===item.name&&(!item.subject||t.subject===item.subject));
          if(matches.length!==1)continue;
          const teacher=matches[0],key=item.leave?'leave':item.absent?({seat:'sit',class:'class',research:'research',leave:'sit'}[type]):item.statusKey;
          if(!['leave','class','sit','listen','research'].includes(key))continue;
          updateDraft(teacher,key,item.leave?(item.leaveType||'事假'):item.absent?'n':'y');count++;
        }
        if(!count){toast('没有可登记的语音记录','warn');return;}
        tab=type;generateType=type;showLeaveRecords=false;showAddTeacher=false;draftViews.add(draftKey(type));
        paint();toast('已应用 '+count+' 条语音记录'+(count<items.length?'，未匹配或同名记录请核对':''),'ok',5000);
        scheduleAutoSave('seat');
      }});
    });
    const searchInput = root.querySelector('#aprd-search');
    root.querySelector('#aprd-search-form')?.addEventListener('submit', event=>{
      event.preventDefault();
      if(isComposingSearch)return;
      search=searchInput.value;paint();
    });
    const restoreSearchFocus = target => {
      const position = target.selectionStart ?? target.value.length;
      paint();
      const next = root.querySelector('#aprd-search');
      next?.focus();
      next?.setSelectionRange(position,position);
    };
    searchInput?.addEventListener('compositionstart',()=>{isComposingSearch=true;});
    searchInput?.addEventListener('compositionend',event=>{
      isComposingSearch=false;
      search=event.target.value;
      restoreSearchFocus(event.target);
    });
    searchInput?.addEventListener('input',event=>{
      if(isComposingSearch || event.isComposing) return;
      search=event.target.value;
      restoreSearchFocus(event.target);
    });
    root.querySelector('#aprd-subject')?.addEventListener('change',e=>{subject=e.target.value;paint();});
    root.querySelector('[data-leave-records]')?.addEventListener('click',()=>{showLeaveRecords=!showLeaveRecords;paint();});
    root.querySelector('[data-seat-edit-toggle]')?.addEventListener('click',async()=>{
      if(generating)return;
      if(!seatEditing){
        await flushBeforeSwitch();
        const rows=getDraftRows('seat');
        seatEditSnapshot=JSON.parse(JSON.stringify(rows));
        seatEditing=true;
      } else {
        await flushBeforeSwitch();
      }
      paint();
    });
    root.querySelector('[data-seat-confirm]')?.addEventListener('click',async()=>{
      if(generating||!seatEditing)return;
      if(!await flushBeforeSwitch())return;
      seatEditSnapshot=null;seatEditing=false;paint();
    });
    root.querySelector('[data-seat-cancel]')?.addEventListener('click',async()=>{
      if(generating||!seatEditing)return;
      clearTimeout(autoSaveTimer);pendingAutoSave=null;
      const key=draftKey('seat');
      if(seatEditSnapshot){
        draftCache.set(key,JSON.parse(JSON.stringify(seatEditSnapshot)));
        try{await persistDraft('seat',{reload:false,key});}catch(error){toast(attendanceErrorText(error),'err');return;}
      }
      seatEditSnapshot=null;seatEditing=false;await load();
    });
    root.querySelector('[data-workspace-mode]')?.addEventListener('click',async()=>{
      if(generating||!await flushBeforeSwitch())return;
      const key=draftKey(tab);
      if(draftViews.has(key))draftViews.delete(key);
      else draftViews.add(key);
      showLeaveRecords=false;paint();
    });
    root.querySelector('[data-subject-manage]')?.addEventListener('click',openSubjectManager);
    root.querySelector('[data-workspace-edit]')?.addEventListener('click',()=>{
      const type=tab, result=shownResult(type);
      const entries=attendanceEntries(type,{result});
      if(!entries.length){toast('当前没有可编辑的考勤记录','warn');return;}
      openEditor('选择要编辑的教师',[{key:'id',label:'教师',type:'select',required:true,
        options:entries.map(({teacher})=>({value:teacher.id,label:teacher.name+' · '+teacher.subject}))}],{},async data=>{
        const entry=entries.find(({teacher})=>String(teacher.id)===data.id);
        if(entry)editWorkspaceEntry(type,result,entry);
      });
    });
    root.querySelectorAll('[data-grid-person]').forEach(control=>{
      const teacher=teachers.find(item=>String(item.id)===control.dataset.gridPerson);
      if(!teacher)return;
      const key=control.dataset.gridKey;
      const update=value=>{
        if(generating)return;
        updateDraft(teacher,key,value);
        scheduleAutoSave('seat');
        if(key!=='remark')paint();
      };
      if(ATTENDANCE_STATE_KEYS.includes(key))control.onclick=()=>{
        update(nextTriState(draftState(teacher,draftContext(getDraftRows('seat')))[key]));
      };
      else control.addEventListener('change',()=>update(String(control.value??'').trim()));
    });
    root.querySelectorAll('[data-edit-work-record]').forEach(button=>button.onclick=()=>{
      if(generating)return;
      const result=shownResult(tab);
      const entry=attendanceEntries(tab,{result}).find(({teacher})=>String(teacher.id)===button.dataset.editWorkRecord);
      if(entry)editWorkspaceEntry(tab,result,entry);
    });
    root.querySelectorAll('[data-delete-work-record]').forEach(button=>button.onclick=async()=>{
      const type=tab, result=shownResult(type), key=draftKey(type);
      if(!result||generating||!await confirmDialog('删除这条确认结果？原始登记和教师名单会保留。'))return;
      if(tab!==type||draftKey(type)!==key)return;
      try{
        await changeResult(type,result,result.rows.filter(({teacher})=>String(teacher.id)!==button.dataset.deleteWorkRecord));
      }catch(error){toast(attendanceErrorText(error),'err');}
    });
    root.querySelectorAll('[data-person]').forEach(b=>b.onclick=async()=>{
      const teacher=teachers.find(x=>String(x.id)===b.dataset.person);
      if(!teacher)return;
      try{
        if(b.dataset.key==='class')await handleClassStatus(teacher);
        else if(b.dataset.key==='research')await handleResearchStatus(teacher);
        else await toggle(teacher,b.dataset.key==='sit'?'status':'listen');
      }catch(error){toast(error.message||'状态保存失败','err');}
    });
    root.querySelectorAll('[data-leave]').forEach(b=>b.onclick=()=>{
      const teacher=teachers.find(x=>String(x.id)===b.dataset.leave);
      if(!teacher)return;
      const existing=activeLeavesFor(leaveRecords,date,grade).find(x=>String(x.name||x.teacher||'').trim()===teacher.name);
      editLeaveRecord(existing,teacher);
    });
    root.querySelector('[data-add]')?.addEventListener('click',()=>{showAddTeacher=!showAddTeacher;paint();});
    root.querySelector('[data-roster-add-cancel]')?.addEventListener('click',()=>{showAddTeacher=false;paint();});
    root.querySelector('#aprd-roster-add-form')?.addEventListener('submit',async event=>{
      event.preventDefault();
      const form=event.currentTarget;
      const submit=form.querySelector('[type="submit"]');
      const values=Object.fromEntries(new FormData(form));
      const name=String(values.name||'').trim();
      const subjectName=String(values.subject||'').trim();
      const department=String(values.department||'').trim()||'高中部';
      const teacherGrade=String(values.grade||'').trim();
      if(!teacherGrade||teacherGrade.length>12){toast('请填写1至12字的归属年级','warn');return;}
      if(!name){toast('请填写教师姓名','warn');form.querySelector('[name="name"]')?.focus();return;}
      if(!subjectName){toast('请填写教师学科','warn');form.querySelector('[name="subject"]')?.focus();return;}
      submit.disabled=true;
      submit.textContent='保存中…';
      try{
        if(!grades.includes(teacherGrade))await api.post('/grades',{name:teacherGrade});
        await api.post('/teachers',{grade:teacherGrade,name,subject:subjectName});
        grade=teacherGrade;
        const updated=await api.get('/teachers',{grade,active:'all'});
        const created=(updated.list||[]).find(item=>item.name===name&&item.subject===subjectName);
        if(created)await setTeacherMeta(created,{department});
        showAddTeacher=false;
        toast('教师已新增','ok');
        await load();
      }catch(error){
        submit.disabled=false;
        submit.textContent='保存教师';
        toast(error.message||'新增教师失败','err');
      }
    });
    const rosterImportButton=root.querySelector('[data-roster-import]');
    if(rosterImportButton){
      rosterImportButton.type='button';
      rosterImportButton.addEventListener('click',(event)=>{event.preventDefault();openRosterImport();});
    }
    root.querySelector('[data-roster-export-toggle]')?.addEventListener('click',()=>{
      const menu=root.querySelector('[data-roster-export-menu]');
      if(menu)menu.hidden=!menu.hidden;
    });
    root.querySelectorAll('[data-roster-export]').forEach(button=>button.addEventListener('click',()=>exportRoster(button.dataset.rosterExport)));
    const watermarkToggle=root.querySelector('#aprd-export-watermark');
    const watermarkInput=root.querySelector('#aprd-export-watermark-text');
    watermarkToggle?.addEventListener('change',()=>{
      watermarkOn=watermarkToggle.checked;
      if(!watermarkInput)return;
      watermarkInput.disabled=!watermarkOn;
      if(watermarkOn)watermarkInput.focus();
    });
    watermarkInput?.addEventListener('input',()=>{watermarkText=watermarkInput.value;});
    root.querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>{
      const t=rosterTeachers.find(x=>String(x.id)===b.dataset.edit);if(!t)return;
      /* 候选统一用下拉：与新增教师一致，避免浏览器自带候选浮层各弹各的。 */
      const subjectOptions=[...new Set([...teacherSubjects(),String(t.subject||'').trim()].filter(Boolean))];
      const gradeOptions=[...new Set([...grades,String(t.grade||grade).trim()].filter(Boolean))];
      openEditor('编辑教师',[{key:'name',label:'姓名',required:true},{key:'subject',label:'学科',type:'select',required:true,options:subjectOptions.map(value=>({value,label:value}))},{key:'grade',label:'归属年级',type:'select',required:true,options:gradeOptions.map(value=>({value,label:value}))},{key:'department',label:'归属部门'},{key:'employmentStatus',label:'在职状态',type:'select',options:['在职','休假','离职'].map(value=>({value,label:value}))},{key:'remark',label:'备注'}],{employmentStatus:employmentOf(t),name:t.name,subject:t.subject,grade:t.grade||grade,department:deptOf(t),remark:noteOf(t)},async d=>{
        const target=String(d.grade||'').trim();if(!target||target.length>12)throw new Error('归属年级必须为1至12字');
        await api.patch('/teachers/'+t.id,{name:d.name,subject:d.subject,grade:target,active:d.employmentStatus!=='离职'});
        if(!grades.includes(target))await api.post('/grades',{name:target});
        await setTeacherMeta(t,{department:d.department,remark:d.remark,employmentStatus:d.employmentStatus});
        if(!allGrades)grade=target;
        await load();
      });
    });
    root.querySelectorAll('[data-disable]').forEach(b=>b.onclick=async()=>{if(await confirmDialog('删除该教师？历史考勤记录将保留，教师可从回收站恢复。')){try{await api.del('/teachers/'+b.dataset.disable);await load();}catch(error){toast(error.message||'删除失败','err');}}});
    root.querySelector('[data-add-leave]')?.addEventListener('click',()=>editLeaveRecord(null,teachers[0]));
    root.querySelectorAll('[data-delete-leave]').forEach(b=>b.onclick=async()=>{
      if(!await confirmDialog('删除这条请假记录？'))return;
      const record=leaveRecords.find(x=>String(x.id)===b.dataset.deleteLeave);
      try{
        await setGridLeaveMark(record,'');
        leaveRecords=leaveRecords.filter(x=>String(x.id)!==b.dataset.deleteLeave);
        await savePrefs({leaves:leaveRecords});await load();
      }catch(error){toast(error.message||'删除失败','err');}
    });
    root.querySelectorAll('[data-edit-leave]').forEach(b=>b.onclick=()=>{
      const record=leaveRecords.find(x=>String(x.id)===b.dataset.editLeave);
      if(record)editLeaveRecord(record);
    });
    /* 备注列行内输入：花名册写教师级备注，请假表写请假记录备注（用户 11-15 要求）。 */
    root.querySelectorAll('[data-roster-note]').forEach(input=>input.addEventListener('change',async()=>{
      const teacher=rosterTeachers.find(item=>String(item.id)===input.dataset.rosterNote);
      if(!teacher)return;
      try{await setTeacherMeta(teacher,{remark:String(input.value??'').trim()});}
      catch(error){toast(error.message||'备注保存失败','err');}
    }));
    root.querySelectorAll('[data-leave-note]').forEach(input=>input.addEventListener('change',async()=>{
      const record=leaveRecords.find(item=>String(item.id)===input.dataset.leaveNote);
      if(!record)return;
      const next=leaveRecords.map(item=>String(item.id)===input.dataset.leaveNote
        ?{...item,remark:String(input.value??'').trim()}:item);
      leaveRecords=next;
      try{await savePrefs({leaves:next});}
      catch(error){toast(error.message||'备注保存失败','err');}
    }));

    root.querySelector('[data-add-class]')?.addEventListener('click',()=>openEditor('新增班级上课记录',[
      {key:'class_name',label:'班级',required:true},
      {key:'teacher',label:'任课教师',type:'select',options:teachers.map(item=>({value:item.name,label:item.name}))},
      {key:'period',label:'节次',type:'select',options:DEFAULT_PERIODS.map(item=>({value:item.no,label:item.label}))},
      {key:'status',label:'上课状态',type:'select',options:[{value:'u',label:'未登记'},{value:'y',label:'已上课'},{value:'n',label:'未上课'}]},
      {key:'listeners',label:'听课教师'},{key:'remark',label:'备注',type:'textarea'},
    ],{period:String(period),status:'u'},async data=>{
      const teacher=teachers.find(item=>item.name===data.teacher);
      if(!teacher)throw new Error('请先选择任课教师');
      getDraftRows('class').push({teacher:teacher.name,subject:teacher.subject||'',__draftNew:true,data:{__classRecord:{
        class_name:String(data.class_name||'').trim(),period:Number(data.period??period),status:data.status||'u',
        listeners:String(data.listeners||'').split(/[、,，]/).map(item=>item.trim()).filter(Boolean),remark:data.remark||'',
      }}});
      paint();
    }));
    root.querySelectorAll('[data-class-index]').forEach(el=>el.addEventListener('change',()=>{
      const row=getDraftRows('class')[Number(el.dataset.classIndex)];
      if(!row)return;
      const data={...rowData(row)},record={...(data.__classRecord||{period:Number(period),status:'u',listeners:[],remark:''})};
      if(el.dataset.k==='listeners')record.listeners=el.value.split(/[、,，]/).map(item=>item.trim()).filter(Boolean);
      else if(el.dataset.k==='period')record.period=Number(el.value);
      else record[el.dataset.k]=el.value;
      row.data={...data,__classRecord:record};
    }));
    root.querySelectorAll('[data-delete-class]').forEach(button=>button.addEventListener('click',()=>{
      const row=getDraftRows('class')[Number(button.dataset.deleteClass)];
      if(!row)return;
      row.data={...rowData(row),__deleted:true};paint();
    }));
    root.querySelector('[data-save-class]')?.addEventListener('click',async()=>{try{await persistDraft('class');toast('上课表修改已保存','ok');}catch(error){toast(attendanceErrorText(error),'err');}});




    root.querySelectorAll('[data-seat]').forEach(el=>el.addEventListener('change',()=>{
      const teacher=teachers.find(item=>String(item.id)===String(el.dataset.seat));
      if(!teacher)return;
      const row=getDraftRows('seat').find(item=>item.teacher===teacher.name);
      if(!row)return;
      const data={...rowData(row)},periods={...(data.__periods||{})},record={...(periods[String(period)]||{})};
      record[el.dataset.k]=el.value;periods[String(period)]=record;row.data={...data,__periods:periods};
    }));
    root.querySelector('[data-save-seat]')?.addEventListener('click',async()=>{try{await persistDraft('seat');toast('坐班表修改已保存','ok');}catch(error){toast(attendanceErrorText(error),'err');}});


    root.querySelector('[data-add-research]')?.addEventListener('click',()=>{
      const subjects=teacherSubjects();
      openEditor('新增教研安排',[
        {key:'subject',label:'学科',type:'select',options:subjects.map(item=>({value:item,label:item}))},
        {key:'period_time',label:'节次/时间',required:true},
        {key:'location',label:'地点'},
        {key:'host',label:'主持人',type:'select',options:teachers.map(item=>({value:item.name,label:item.name}))},
        {key:'remark',label:'备注',type:'textarea'},
      ],{subject:subjects[0]||'',period_time:(period===0?'全天':'第'+period+'节'),location:'',host:teachers[0]?.name||'',remark:''},async data=>{
        const subjectName=String(data.subject||'').trim();
        const members=teachers.filter(item=>String(item.subject||'').trim()===subjectName).map(item=>item.name);
        const draftRows=getDraftRows('research');
        let row=draftRows.find(item=>String(rowData(item).__research?.subject||item.subject||item.teacher||'').trim()===subjectName
          && matchesAttendancePeriod(rowData(item).__research?.period_time,period));
        if(!row){row={teacher:subjectName,subject:subjectName,data:{}};draftRows.push(row);}
        const old=rowData(row).__research||{};
        const picked=await chooseResearchAttendees(members,Array.isArray(old.attendees)?old.attendees:members);
        if(picked===null)return;
        row.data={...rowData(row),__research:{...old,...data,subject:subjectName,expected:members.length,
          attendees:picked,absent:members.filter(name=>!picked.includes(name)),status:picked.length?'已登记':'待登记'}};
        paint();
      });
    });
    root.querySelectorAll('[data-research-toggle]').forEach(button=>button.addEventListener('click',()=>{
      const teacher=teachers.find(item=>String(item.id)===String(button.dataset.researchToggle));
      if(!teacher)return;
      const row=getDraftRows('research').find(item=>String(rowData(item).__research?.subject||item.subject||item.teacher||'').trim()===String(teacher.subject||'').trim()
        && matchesAttendancePeriod(rowData(item).__research?.period_time,period));
      if(!row)return;
      const record={...(rowData(row).__research||{})},members=teachers.filter(item=>String(item.subject||'').trim()===String(teacher.subject||'').trim()).map(item=>item.name);
      const attendees=new Set(Array.isArray(record.attendees)?record.attendees:[]);
      if(attendees.has(teacher.name))attendees.delete(teacher.name);else attendees.add(teacher.name);
      const present=members.filter(name=>attendees.has(name));
      row.data={...rowData(row),__research:{...record,subject:teacher.subject,expected:members.length,attendees:present,
        absent:members.filter(name=>!present.includes(name)),status:present.length?'已登记':'待登记'}};
      paint();
    }));
    root.querySelectorAll('[data-research-edit]').forEach(button=>button.addEventListener('click',()=>{
      const teacher=teachers.find(item=>String(item.id)===String(button.dataset.researchEdit));
      if(!teacher)return;
      const subjectName=String(teacher.subject||'').trim(),members=teachers.filter(item=>String(item.subject||'').trim()===subjectName).map(item=>item.name);
      const row=getDraftRows('research').find(item=>String(rowData(item).__research?.subject||item.subject||item.teacher||'').trim()===subjectName
        && matchesAttendancePeriod(rowData(item).__research?.period_time,period));
      if(!row)return;
      const old={...(rowData(row).__research||{})};
      openEditor('修改教研安排',[
        {key:'period_time',label:'节次/时间',required:true},
        {key:'location',label:'地点'},
        {key:'host',label:'主持人',type:'select',options:teachers.map(item=>({value:item.name,label:item.name}))},
        {key:'remark',label:'备注',type:'textarea'},
      ],{period_time:old.period_time||(period===0?'全天':'第'+period+'节'),location:old.location||'',host:old.host||teacher.name,remark:old.remark||''},async data=>{
        const picked=await chooseResearchAttendees(members,Array.isArray(old.attendees)?old.attendees:[]);
        if(picked===null)return;
        row.data={...rowData(row),__research:{...old,...data,subject:subjectName,expected:members.length,
          attendees:picked,absent:members.filter(name=>!picked.includes(name)),status:picked.length?'已登记':'待登记'}};
        paint();
      });
    }));
    root.querySelector('[data-save-research]')?.addEventListener('click',async()=>{try{await persistDraft('research');toast('教研表修改已保存','ok');}catch(error){toast(attendanceErrorText(error),'err');}});
  };
  /* 勾选/编辑后是整块重绘（root.innerHTML 全换），浏览器会把滚动位置归零：
     勾第 12 行就跳回表格顶部，没法连续登记。这里在重绘前后记住窗口和表格的
     滚动位置再还原，勾在哪里就还停在哪个位置。 */
  const paint = () => {
    const table = root.querySelector('.aprd-table-wrap');
    const tableTop = table ? table.scrollTop : 0;
    let winTop = 0;
    if (typeof window !== 'undefined') winTop = window.scrollY || document.documentElement.scrollTop || 0;
    renderPage();
    const nextTable = root.querySelector('.aprd-table-wrap');
    if (nextTable && tableTop) nextTable.scrollTop = tableTop;
    if (winTop) window.scrollTo(0, winTop);
  };
  await load();
}
