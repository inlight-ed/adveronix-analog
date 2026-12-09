// node tests/run.test.js — проверка Code.gs и GoogleAds.js с заглушками сервисов Google
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const json = (v) => JSON.stringify(v);
const isDate = (v) => Object.prototype.toString.call(v) === '[object Date]';

// ---------- фейковый Sheets ----------
class Sheet {
  constructor(name) { this.name = name; this.data = []; this.maxR = 1000; this.maxC = 26; this.fmt = {}; this.protections = []; }
  _cell(r, c) { return (this.data[r - 1] || [])[c - 1]; }
  getLastRow() { let n = 0; this.data.forEach((row, i) => { if (row && row.some((v) => v !== '' && v !== undefined)) n = i + 1; }); return n; }
  getLastColumn() { let n = 0; this.data.forEach((row) => (row || []).forEach((v, j) => { if (v !== '' && v !== undefined) n = Math.max(n, j + 1); })); return n; }
  getMaxRows() { return this.maxR; } getMaxColumns() { return this.maxC; }
  insertRowsAfter(_, n) { this.maxR += n; } insertColumnsAfter(_, n) { this.maxC += n; }
  setFrozenRows() {}
  setColumnWidth() {}
  getName() { return this.name; }
  hideSheet() { this.hidden = true; }
  clear() { this.data = []; this.fmt = {}; }
  deleteRows(r, n) { this.data.splice(r - 1, n); }
  getProtections() { return this.protections; }
  protect() { const p = { setDescription() { return p; }, setWarningOnly() { return p; } }; this.protections.push(p); return p; }
  getRange(r, c, nr = 1, nc = 1) {
    const sh = this;
    let self;
    const rg = {
      _ref: { sh, r, c, nr, nc },
      // копирование значений и форматов (как Range.copyTo): в фейке формат хранится по колонкам
      copyTo(dst) {
        const d = dst._ref;
        for (let i = 0; i < nr; i++) {
          const row = (d.sh.data[d.r - 1 + i] = d.sh.data[d.r - 1 + i] || []);
          for (let j = 0; j < nc; j++) { const v = sh._cell(r + i, c + j); row[d.c - 1 + j] = v === undefined ? '' : v; }
        }
        for (let j = 0; j < nc; j++) if (sh.fmt[c + j] !== undefined) d.sh.fmt[d.c + j] = sh.fmt[c + j];
        return self;
      },
      getValues() { const out = []; for (let i = 0; i < nr; i++) { const row = []; for (let j = 0; j < nc; j++) { const v = sh._cell(r + i, c + j); row.push(v === undefined ? '' : v); } out.push(row); } return out; },
      setValues(vals) {
        if (sh.failAt && sh.failAt('set', r)) throw new Error('Сбой Sheets (тест)');   // внедрённый сбой записи
        (sh.writes = sh.writes || []).push([r, vals.length]);   // журнал записей: с какой строки и сколько
        vals.forEach((row, i) => {
          const t = (sh.data[r - 1 + i] = sh.data[r - 1 + i] || []);
          row.forEach((v, j) => {
            const textCol = sh.fmt[c + j] === '@';
            // эмуляция ввода пользователем: в текстовой колонке значение остаётся строкой как есть,
            // иначе 'YYYY-MM-DD' → Date, ведущий апостроф → скрытый маркер текста
            if (!textCol && typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) v = new Date(v + 'T00:00:00Z');
            else if (!textCol && typeof v === 'string' && v[0] === "'") v = v.slice(1);
            // как Sheets: длинная строка из цифр вне текстовой колонки становится числом и теряет точность (7E+18)
            else if (!textCol && typeof v === 'string' && /^\d{16,}$/.test(v)) v = Number(v);
            t[c - 1 + j] = v;
          });
        });
        return self;
      },
      setValue(v) { return rg.setValues(Array.from({ length: nr }, () => Array(nc).fill(v))); },
      clearContent() {
        if (sh.failAt && sh.failAt('clear', r)) throw new Error('Сбой Sheets (тест)'); for (let i = 0; i < nr; i++) for (let j = 0; j < nc; j++) if (sh.data[r - 1 + i]) sh.data[r - 1 + i][c - 1 + j] = ''; return self; },
      setNumberFormat(f) { for (let j = 0; j < nc; j++) sh.fmt[c + j] = f; return self; }
    };
    const proxy = new Proxy(rg, { get: (t, k) => (k in t ? t[k] : () => proxy) });
    self = proxy;
    return proxy;
  }
}

function makeEnv(extraGlobals = {}) {
  const props = { script: {}, user: {}, doc: {}, users: {} };
  const mkProps = (store) => ({
    getProperty: (k) => (k in store ? store[k] : null),
    setProperty: (k, v) => { store[k] = String(v); },
    deleteProperty: (k) => { delete store[k]; },
    getProperties: () => Object.assign({}, store),
    getKeys: () => Object.keys(store)
  });
  const sheets = {};
  const ui = { prompts: [], alerts: [], dialogs: [] };
  const ss = {
    getSpreadsheetTimeZone: () => 'UTC',
    getSheetByName: (n) => sheets[n] || null,
    insertSheet: (n) => (sheets[n] = new Sheet(n)),
    setActiveSheet: () => {},
    getUrl: () => 'https://sheet.example/1'
  };
  const env = {
    sheets, props, ui, routes: [], fetchLog: [], triggers: [], stateTokens: [], console,
    Utilities: {
      // как Java SimpleDateFormat (в UTC): yyyy MM dd HH mm ss — mm здесь минуты, а не месяц
      formatDate: (d, tz, fmt) => { const i = d.toISOString(); return fmt.replace('yyyy', i.slice(0, 4)).replace('MM', i.slice(5, 7)).replace('dd', i.slice(8, 10)).replace('HH', i.slice(11, 13)).replace('mm', i.slice(14, 16)).replace('ss', i.slice(17, 19)); },
      newBlob: (data, type, name) => ({ data, type, name }),
      sleep: () => {}, getUuid: () => crypto.randomUUID(),
      parseCsv: (text) => text.split(/\r?\n/).filter((l) => l !== '').map((l) => {
        const out = []; let cur = '', q = false;
        for (let i = 0; i < l.length; i++) {
          const ch = l[i];
          if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
          else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
        }
        out.push(cur); return out;
      }),
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (alg, str) => Array.from(crypto.createHash(alg).update(str, 'utf8').digest()).map((b) => (b > 127 ? b - 256 : b))
    },
    PropertiesService: { getScriptProperties: () => mkProps(props.script), getUserProperties: () => mkProps(props.user) },
    userEmail: 'owner@example.com',
    Session: { getEffectiveUser: () => ({ getEmail: () => env.userEmail }), getScriptTimeZone: () => 'UTC' },
    SpreadsheetApp: {
      getActive: () => Object.assign(ss, { toast() {} }),
      newDataValidation: () => { const b = new Proxy({}, { get: () => () => b }); return b; },
      ProtectionType: { SHEET: 'SHEET' },
      flush() {},
      getUi: () => ({
        prompt: (title, text) => { ui.prompts.push({ title, text }); const a = ui.answers.shift(); return { getSelectedButton: () => (a === null ? 'CANCEL' : 'OK'), getResponseText: () => a || '' }; },
        alert: (t) => { ui.alerts.push(t); return 'YES'; },
        showModalDialog: (html, title) => ui.dialogs.push({ html: html.content, title }),
        ButtonSet: { OK_CANCEL: 1, YES_NO: 2 }, Button: { OK: 'OK', YES: 'YES' }
      })
    },
    HtmlService: { createHtmlOutput: (content) => ({ content, setWidth() { return this; }, setHeight() { return this; } }) },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
    ScriptApp: {
      getScriptId: () => 'SCRIPT123', getOAuthToken: () => 'GOOGLE_TOKEN',
      getProjectTriggers: () => env.triggers.slice(),
      deleteTrigger: (t) => { env.triggers = env.triggers.filter((x) => x !== t); },
      newTrigger: (fn) => { const t = { getHandlerFunction: () => fn }; const b = { timeBased: () => b, after: () => b, everyDays: () => b, atHour: () => b, create: () => { env.triggers.push(t); return t; } }; return b; },
      newStateToken: () => {
        const st = { args: {} };
        const b = { withMethod: (m) => { st.method = m; return b; }, withArgument: (k, v) => { st.args[k] = v; return b; }, withTimeout: (t) => { st.timeout = t; return b; },
          createToken: () => { env.stateTokens.push(st); return 'STATE_' + env.stateTokens.length; } };
        return b;
      }
    },
    UrlFetchApp: {
      fetch(url, opts) {
        env.fetchLog.push({ url, opts: opts || {} });
        for (const r of env.routes) {
          if (r.match(url, opts || {})) {
            const res = typeof r.reply === 'function' ? r.reply(url, opts || {}) : r.reply;
            return { getResponseCode: () => res.code || 200, getContentText: () => (typeof res.body === 'string' ? res.body : json(res.body)), getHeaders: () => res.headers || {} };
          }
        }
        // списки «уже созданных» запросов DV360 и отчётов CM360 — по умолчанию пустые (тест может задать свои)
        if (/doubleclickbidmanager\.googleapis\.com\/v2\/queries\?/.test(url)) return { getResponseCode: () => 200, getContentText: () => '{}', getHeaders: () => ({}) };
        if (/dfareporting\/v5\/userprofiles\/\d+\/reports\?scope=MINE/.test(url)) return { getResponseCode: () => 200, getContentText: () => '{"items":[]}', getHeaders: () => ({}) };
        throw new Error('нет маршрута для ' + url);
      }
    },
    AnalyticsData: undefined
  };
  ui.answers = [];
  // другой участник команды: свои свойства пользователя и свой email (а также свои триггеры)
  props.users['owner@example.com'] = props.user;
  env.asUser = (email) => { env.userEmail = email; props.user = props.users[email] = props.users[email] || {}; env.props = props; };
  Object.assign(env, extraGlobals);
  const ctx = vm.createContext(env);
  env.load = (file) => vm.runInContext(fs.readFileSync(path.join(ROOT, file), 'utf8'), ctx, { filename: file });
  env.run = (code) => vm.runInContext(code, ctx);
  return env;
}

let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  ok  ' + name); }
  catch (e) { console.error('FAIL  ' + name + '\n      ' + (e.stack || e)); process.exitCode = 1; }
}
const iso = (offset) => { const d = new Date(); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
const dayRows = (fromIso, toIso, mult) => {
  const rows = []; for (let d = fromIso; d <= toIso; d = new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10)) rows.push([d, 'organic', String((Number(d.slice(8)) || 1) * mult)]);
  return rows;
};

function ga4Env() {
  const env = makeEnv();
  env.AnalyticsData = { Properties: { runReport: (req) => ({ rowCount: 1e9, rows: [] }) } };
  env.load('Code.gs');
  // ручной конфиг: лист «Отчёты» с одной включённой строкой GA4
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты');
  cfg.data[0] = ['Вкл', 'Источник', 'ID', 'Лист', 'Период', 'Уровень', 'Разбивки', 'Метрики', 'Доп', 'Статус', 'Обновлено', 'Строк'];
  return { env, cfg };
}
function setGa4(env, mult) {
  env.AnalyticsData.Properties.runReport = (req) => {
    const rows = dayRows(req.dateRanges[0].startDate.replace(/-/g, '-'), req.dateRanges[0].endDate, mult).map((r) => ({
      dimensionValues: [{ value: r[0].replace(/-/g, '') }, { value: r[1] }], metricValues: [{ value: r[2] }] }));
    return { rows, rowCount: rows.length };
  };
}

// ---------- история ----------
test('История: второй прогон заменяет только свой период, остальное сохраняется', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '123456', 'GA4', 'LAST_5_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  setGa4(env, 1);
  env.run('refreshAll()');
  const sh = env.sheets.GA4;
  assert.strictEqual(sh.getLastRow(), 6); // заголовок + 5 дней
  assert.ok(/OK/.test(cfg.data[1][9]));
  // позже: период сдвинулся на 2 дня вперёд (имитируем: меняем период и значения)
  cfg.data[1][4] = 'LAST_2_DAYS';
  setGa4(env, 100);
  env.run('refreshAll()');
  const rows = sh.data.slice(1).map((r) => [isDate(r[0]) ? r[0].toISOString().slice(0, 10) : r[0], r[2]]);
  assert.strictEqual(rows.length, 5);                               // ничего не потеряли
  const d1 = iso(-1), d2 = iso(-2), d5 = iso(-5);
  const val = (d) => rows.find((r) => r[0] === d)[1];
  assert.strictEqual(val(d1), Number(d1.slice(8)) * 100);         // свежие дни заменены
  assert.strictEqual(val(d2), Number(d2.slice(8)) * 100);
  assert.strictEqual(val(d5), Number(d5.slice(8)) * 1);           // старый день остался прежним
  assert.deepStrictEqual(rows.map((r) => r[0]), rows.map((r) => r[0]).slice().sort()); // порядок по дате
});

test('mode=replace возвращает полную перезапись; служебный mode не уходит в API', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '123456', 'GA4', 'LAST_5_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  setGa4(env, 1); env.run('refreshAll()');
  cfg.data[1][4] = 'LAST_2_DAYS'; cfg.data[1][8] = 'mode=replace'; setGa4(env, 1);
  env.run('refreshAll()');
  assert.strictEqual(env.sheets.GA4.getLastRow(), 3);              // остались только 2 дня
  const parsed = env.run(`parseRow_(['', 'META', 'act_1', 'M', 'LAST_7_DAYS', 'campaign', '', 'impressions', 'mode=replace; limit=10'])`);
  assert.deepStrictEqual(JSON.parse(json(parsed.extra)), { limit: '10' });
  assert.strictEqual(parsed.mode, 'replace');
  assert.throws(() => env.run(`parseRow_(['', 'META', 'act_1', 'M', 'LAST_7_DAYS', '', '', '', 'mode=oops'])`), /mode=oops/);
});

test('Новые колонки дописываются справа без потери старых данных (Meta actions:*)', () => {
  const env = makeEnv(); env.load('Code.gs');
  const cfg = { source: 'META', mode: '', extra: {} };
  env.run(`writeTable_('M', {headers:['date_start','impressions'], rows:[['2026-10-01',10],['2026-10-02',20]]}, {from:'2026-10-01',to:'2026-10-02'}, ${json(cfg)})`);
  env.run(`writeTable_('M', {headers:['date_start','impressions','actions:purchase'], rows:[['2026-10-02',25,3],['2026-10-03',30,4]]}, {from:'2026-10-02',to:'2026-10-03'}, ${json(cfg)})`);
  const d = env.sheets.M.data;
  assert.deepStrictEqual(d[0], ['date_start', 'impressions', 'actions:purchase']);
  const body = d.slice(1).map((r) => [isDate(r[0]) ? r[0].toISOString().slice(0, 10) : r[0], r[1], r[2]]);
  assert.deepStrictEqual(body, [['2026-10-01', 10, ''], ['2026-10-02', 25, 3], ['2026-10-03', 30, 4]]);
});

test('Пустой ответ не стирает данные; сбой записи не оставляет пустой лист; без даты — перезапись', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.run(`writeTable_('T', {headers:['date','x'], rows:[['2026-10-01',1]]}, {from:'2026-10-01',to:'2026-10-01'}, {mode:''})`);
  assert.strictEqual(env.run(`writeTable_('T', {headers:['date','x'], rows:[]}, {from:'2026-10-01',to:'2026-10-01'}, {mode:''})`), 'EMPTY');
  assert.strictEqual(env.sheets.T.getLastRow(), 2);
  env.run(`writeTable_('N', {headers:['k','v'], rows:[['a',1],['b',2],['c',3]]}, {from:'x',to:'y'}, {mode:''})`);
  env.run(`writeTable_('N', {headers:['k','v'], rows:[['z',9]]}, {from:'x',to:'y'}, {mode:''})`);
  assert.strictEqual(env.sheets.N.getLastRow(), 2);                 // хвост старой выгрузки очищен
  assert.throws(() => env.run(`writeTable_('N', {headers:['k','v'], rows:[['z',9]]}, {from:'x',to:'y'}, {mode:'upsert'})`), /нет колонки даты/);
  // чужой лист без колонки даты в режиме накопления — понятная ошибка, данные целы
  env.sheets.Foreign = new Sheet('Foreign'); env.sheets.Foreign.data = [['a', 'b'], [1, 2]];
  assert.throws(() => env.run(`writeTable_('Foreign', {headers:['date','x'], rows:[['2026-10-01',1]]}, {from:'2026-10-01',to:'2026-10-01'}, {mode:''})`), /не выгрузка коннектора/);
  assert.deepStrictEqual(env.sheets.Foreign.data, [['a', 'b'], [1, 2]]);
});

test('Защита от формул: = + @ -текст экранируются; ID-колонки — текст без апострофа', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.run(`writeTable_('S', {headers:['date','campaign_id','campaign_name','clicks'], rows:[
    ['2026-10-01','123456789012345678','=HYPERLINK("http://x")',1], ['2026-10-01','2','+7 акция',2], ['2026-10-01','3','-abc',3], ['2026-10-01','4','-5',4]]}, {from:'2026-10-01',to:'2026-10-01'}, {mode:''})`);
  const r = env.sheets.S.data;
  assert.strictEqual(r[1][1], '123456789012345678');               // ID — текстовая колонка, значение цело
  assert.strictEqual(r[1][2], '=HYPERLINK("http://x")');            // записано как текст
  assert.strictEqual(r[2][2], '+7 акция'); assert.strictEqual(r[3][2], '-abc');
  assert.strictEqual(r[4][2], '-5');                                // обычное отрицательное число не экранируется
  // без экранирования строка осталась бы формулой: проверяем сам предикат
  assert.strictEqual(env.run(`safeCell_('=1+1')`), "'=1+1");
  assert.strictEqual(env.run(`safeCell_('обычный текст')`), 'обычный текст');
});

// ---------- OAuth ----------
const q = (u) => new URL(u).searchParams;
function setApp(env, pid, id, secret) { env.props.script['OAUTH_' + pid.toUpperCase() + '_APP'] = json({ id, secret }); }

test('OAuth: вход запрашивает ключи, показывает Redirect URI, создаёт state-токен и диалог со ссылкой', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.ui.answers.push('2', 'yid123', 'ysecret12345');                      // 2 — общий для команды
  env.run('oauthLoginYandex()');
  assert.ok(/для кого/.test(env.ui.prompts[0].title));
  assert.ok(env.ui.prompts[1].text.includes('https://script.google.com/macros/d/SCRIPT123/usercallback'));
  assert.deepStrictEqual(JSON.parse(env.props.script.OAUTH_YANDEX_APP), { id: 'yid123', secret: 'ysecret12345' });
  const dlg = env.ui.dialogs[0].html;
  assert.ok(dlg.includes('https://oauth.yandex.ru/authorize?') && dlg.includes('client_id=yid123') && dlg.includes('state=STATE_1'));
  assert.deepStrictEqual([env.stateTokens[0].method, env.stateTokens[0].args.provider, env.stateTokens[0].args.scope, env.stateTokens[0].timeout], ['oauthCallback', 'yandex', 'shared', 900]);
  // повторный вход ключи уже не спрашивает; Meta и TikTok строят свои URL
  setApp(env, 'meta', 'mid', 'msecret1234'); setApp(env, 'tiktok', 'ttid', 'ttsecret1234');
  env.ui.answers.push('2', '1'); env.run('oauthLoginMeta()'); env.run('oauthLoginTiktok()');
  assert.strictEqual(env.ui.prompts.length, 5);                               // только вопросы «для кого», ключи уже есть
  assert.strictEqual(env.stateTokens[2].args.scope, 'personal');
  assert.ok(env.ui.dialogs[1].html.includes('facebook.com') && env.ui.dialogs[1].html.includes('scope=ads_read'));
  assert.ok(env.ui.dialogs[2].html.includes('business-api.tiktok.com%2Fportal') === false && env.ui.dialogs[2].html.includes('/portal/auth?app_id=ttid'));
  // отмена и неверный формат ключей ничего не сохраняют
  const env2 = makeEnv(); env2.load('Code.gs');
  env2.ui.answers.push('2', 'bad id!', 'ysecret12345'); env2.run('oauthLoginYandex()');
  assert.strictEqual(env2.props.script.OAUTH_YANDEX_APP, undefined);
  env2.ui.answers.push(null); env2.run('oauthLoginYandex()');
  assert.strictEqual(env2.ui.dialogs.length, 0);
});

test('OAuth Яндекс: обмен кода, токен приоритетнее ручного, продление по refresh_token', () => {
  const env = makeEnv(); env.load('Code.gs');
  setApp(env, 'yandex', 'yid', 'YA_SECRET_1');
  env.props.script.YANDEX_TOKEN = 'MANUAL_TOKEN';
  env.routes.push({ match: (u) => u === 'https://oauth.yandex.ru/token', reply: (u, o) => {
    if (o.payload.grant_type === 'authorization_code') { assert.strictEqual(o.payload.code, 'CODE_Y'); return { body: { access_token: 'YA_ACCESS', refresh_token: 'YA_REFRESH', expires_in: 31536000 } }; }
    assert.strictEqual(o.payload.refresh_token, 'YA_REFRESH'); return { body: { access_token: 'YA_ACCESS_2', expires_in: 31536000 } };
  } });
  const page = env.run(`oauthCallback({parameter:{provider:'yandex', code:'CODE_Y', state:'s'}})`);
  assert.ok(page.content.includes('Готово'));
  assert.strictEqual(env.run(`getToken_('YANDEX_TOKEN')`), 'YA_ACCESS');   // OAuth > ручной
  const tok = JSON.parse(env.props.script.OAUTH_YANDEX); tok.expiresAt = Date.now() + 5 * 864e5; env.props.script.OAUTH_YANDEX = json(tok);
  assert.strictEqual(env.run(`getToken_('YANDEX_TOKEN')`), 'YA_ACCESS_2');  // продлён
  assert.strictEqual(JSON.parse(env.props.script.OAUTH_YANDEX).refreshToken, 'YA_REFRESH');
  // без OAuth работает ручной токен; без обоих — понятная ошибка
  env.run(`PropertiesService.getScriptProperties().deleteProperty('OAUTH_YANDEX')`);
  assert.strictEqual(env.run(`getToken_('YANDEX_TOKEN')`), 'MANUAL_TOKEN');
  env.run(`PropertiesService.getScriptProperties().deleteProperty('YANDEX_TOKEN')`);
  assert.throws(() => env.run(`getToken_('YANDEX_TOKEN')`), /Вход через OAuth/);
});

test('OAuth Яндекс: истёкший токен без возможности продления → ошибка с инструкцией', () => {
  const env = makeEnv(); env.load('Code.gs');
  setApp(env, 'yandex', 'yid', 'YA_SECRET_1');
  env.props.script.OAUTH_YANDEX = json({ accessToken: 'DEAD', refreshToken: 'R', expiresAt: Date.now() - 1000 });
  env.routes.push({ match: () => true, reply: { code: 400, body: { error: 'invalid_grant' } } });
  assert.throws(() => env.run(`getToken_('YANDEX_TOKEN')`), /истёк.*войдите заново/);
});

test('OAuth Meta: код → короткий токен → долгоживущий; продление при <7 дней; scope ads_read', () => {
  const env = makeEnv(); env.load('Code.gs');
  setApp(env, 'meta', 'mid', 'META_SECRET_1');
  let n = 0;
  env.routes.push({ match: (u) => u.includes('graph.facebook.com') && u.includes('/oauth/access_token'), reply: (u) => {
    n++; const p = q(u);
    if (p.get('code')) return { body: { access_token: 'SHORT', expires_in: 3600 } };
    assert.strictEqual(p.get('grant_type'), 'fb_exchange_token');
    return { body: { access_token: 'LONG_' + n, expires_in: 5184000 } };
  } });
  env.run(`oauthCallback({parameter:{provider:'meta', code:'MC'}})`);
  assert.strictEqual(env.run(`getToken_('META_TOKEN')`), 'LONG_2'); assert.strictEqual(n, 2);
  const tok = JSON.parse(env.props.script.OAUTH_META); tok.expiresAt = Date.now() + 2 * 864e5; env.props.script.OAUTH_META = json(tok);
  assert.strictEqual(env.run(`getToken_('META_TOKEN')`), 'LONG_3');
  assert.ok(env.run('OAUTH.meta.authorizeUrl({id:"x"}, "r", "s")').includes('scope=ads_read'));
});

test('OAuth TikTok: auth_code → токен и список кабинетов; ошибки провайдера безопасны', () => {
  const env = makeEnv(); env.load('Code.gs');
  setApp(env, 'tiktok', 'ttid', 'TT_SECRET_1');
  env.routes.push({ match: (u) => u.includes('oauth2/access_token'), reply: (u, o) => {
    const b = JSON.parse(o.payload); assert.deepStrictEqual([b.app_id, b.secret, b.auth_code], ['ttid', 'TT_SECRET_1', 'AC']);
    return { body: { code: 0, data: { access_token: 'TT_TOKEN', advertiser_ids: ['111', '222'] } } };
  } });
  env.run(`oauthCallback({parameter:{provider:'tiktok', auth_code:'AC'}})`);
  assert.strictEqual(env.run(`getToken_('TIKTOK_TOKEN')`), 'TT_TOKEN');
  assert.deepStrictEqual(JSON.parse(env.props.script.OAUTH_TIKTOK).advertiserIds, ['111', '222']);
  // колбэк: чужой провайдер, ошибка от провайдера (с HTML), отсутствие кода
  assert.ok(env.run(`oauthCallback({parameter:{provider:'evil', code:'x'}})`).content.includes('Неизвестный провайдер'));
  const esc = env.run(`oauthCallback({parameter:{provider:'tiktok', error:'denied', error_description:'<script>alert(1)</script>'}})`).content;
  assert.ok(!esc.includes('<script>') && esc.includes('&lt;script&gt;'));
  assert.ok(env.run(`oauthCallback({parameter:{provider:'tiktok'}})`).content.includes('не вернул код'));
  env.routes.length = 0;
  env.routes.push({ match: () => true, reply: { body: { code: 40002, message: 'bad secret TT_SECRET_1 and code AC' } } });
  const leak = env.run(`oauthCallback({parameter:{provider:'tiktok', auth_code:'AC'}})`).content;
  assert.ok(leak.includes('Ошибка авторизации') && !leak.includes('TT_SECRET_1'));
});

test('Источники используют OAuth-токены: Meta и TikTok отправляют их в запросах', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.OAUTH_META = json({ accessToken: 'META_OAUTH', refreshToken: '', expiresAt: 0 });
  env.props.script.OAUTH_TIKTOK = json({ accessToken: 'TT_OAUTH', refreshToken: '', expiresAt: 0 });
  env.routes.push({ match: (u) => u.includes('graph.facebook.com') && u.includes('/insights'), reply: { body: { data: [{ date_start: '2026-10-01', impressions: '5' }] } } });
  env.routes.push({ match: (u) => u.includes('report/integrated/get'), reply: { body: { code: 0, data: { list: [{ dimensions: { campaign_id: '1', stat_time_day: '2026-10-01 00:00:00' }, metrics: { spend: '1' } }], page_info: { total_page: 1 } } } } });
  env.run(`metaAds_({account:'123456', from:'2026-10-01', to:'2026-10-01', metrics:['impressions'], dims:[], level:'campaign', extra:{}})`);
  env.run(`tiktokAds_({account:'12345678', from:'2026-10-01', to:'2026-10-01', metrics:['spend'], dims:['campaign_id','stat_time_day'], level:'', extra:{}})`);
  assert.ok(env.fetchLog.some((f) => f.opts.headers && f.opts.headers.Authorization === 'Bearer META_OAUTH'));
  assert.ok(env.fetchLog.some((f) => f.opts.headers && f.opts.headers['Access-Token'] === 'TT_OAUTH'));
});

test('Статус и отключение OAuth', () => {
  const env = makeEnv(); env.load('Code.gs');
  setApp(env, 'yandex', 'yid', 'YA_SECRET_1');
  env.props.script.OAUTH_YANDEX = json({ accessToken: 'AT', refreshToken: 'RT', expiresAt: Date.now() + 864e5 });
  env.run('oauthShowStatus()');
  const text = env.ui.alerts[0];
  assert.ok(text.includes('общий: ✓') && text.includes('лично вы: —') && text.includes('usercallback') && !text.includes('YA_SECRET_1') && !text.includes('AT'.repeat(3)));
  env.ui.answers.push('yandex', '2'); env.run('oauthDisconnect()');
  assert.strictEqual(env.props.script.OAUTH_YANDEX, undefined); assert.strictEqual(env.props.script.OAUTH_YANDEX_APP, undefined);
  env.ui.answers.push('nope'); env.run('oauthDisconnect()');
  assert.ok(env.ui.alerts.some((a) => a.includes('Неизвестный провайдер')));
});

// ---------- скрипт Google Ads ----------
test('Google Ads: {DATES} → период по вчера, история накапливается, формулы экранируются', () => {
  const env = makeEnv();
  const queries = [];
  let mult = 1;
  env.SpreadsheetApp.openByUrl = () => env.SpreadsheetApp.getActive();
  env.Logger = { log() {} };
  env.AdsApp = { search: (query) => {
    queries.push(query);
    const m = query.match(/BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/);
    const rows = []; for (let d = m[1]; d <= m[2]; d = new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10)) {
      rows.push({ segments: { date: d }, campaign: { id: '123456789012345678', name: d === m[2] ? '=SUM(1)' : 'Brand' }, metrics: { impressions: String(mult), clicks: '1', costMicros: '2500000', ctr: 0.1, averageCpc: '1500000', conversions: 1.5, conversionsValue: 3 } });
    }
    let i = 0; return { hasNext: () => i < rows.length, next: () => rows[i++] };
  } };
  env.load('GoogleAds.js');
  env.run('REPORTS[0].days = 5; main()');
  assert.ok(queries[0].includes(`BETWEEN '${iso(-5)}' AND '${iso(-1)}'`));
  const sh = env.sheets['Google Ads'];
  assert.strictEqual(sh.getLastRow(), 6);
  assert.strictEqual(sh.data[1][1], '123456789012345678');                // ID не потерял точность
  assert.strictEqual(sh.data[5][2], '=SUM(1)');                           // записано как текст
  assert.strictEqual(sh.data[1][6], 2.5);                                 // cost_micros / 1e6
  mult = 7; env.run('REPORTS[0].days = 2; main()');
  const imp = sh.data.slice(1).map((r) => r[4]);
  assert.deepStrictEqual(imp, [1, 1, 1, 7, 7]);                           // старые дни целы, последние 2 заменены
  assert.strictEqual(sh.getLastRow(), 6);
});

test('Google Ads: запрос без {DATES} работает как раньше (перезапись)', () => {
  const env = makeEnv();
  env.SpreadsheetApp.openByUrl = () => env.SpreadsheetApp.getActive(); env.Logger = { log() {} };
  env.AdsApp = { search: () => { const rows = [{ segments: { date: '2026-10-01' }, campaign: { id: '1', name: 'A' }, metrics: { impressions: '3' } }]; let i = 0; return { hasNext: () => i < rows.length, next: () => rows[i++] }; } };
  env.load('GoogleAds.js');
  env.run(`REPORTS.length = 0; REPORTS.push({sheet:'Old', query:'SELECT segments.date, campaign.id, campaign.name, metrics.impressions FROM campaign WHERE segments.date DURING LAST_7_DAYS'}); main(); main();`);
  assert.strictEqual(env.sheets.Old.getLastRow(), 2);
});

test('Песочницы: sandbox=1 — Директ и TikTok идут на адреса песочниц; campaign_id — фильтр Директа; служебные ключи не уходят в API (v2.23)', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.YANDEX_TOKEN = 'Y'; env.props.script.TIKTOK_TOKEN = 'T';
  env.routes.push({ match: (u) => u.includes('direct.yandex.com'), reply: { code: 200, body: 'Date\tClicks\n2026-10-01\t5\n' } });
  env.routes.push({ match: (u) => u.includes('report/integrated/get'), reply: { body: { code: 0, data: { list: [{ dimensions: { campaign_id: '1', stat_time_day: '2026-10-01 00:00:00' }, metrics: { spend: '1' } }], page_info: { total_page: 1 } } } } });
  const direct = (extra) => env.run(`yandexDirect_({account:'', from:'2026-10-01', to:'2026-10-01', metrics:['Date','Clicks'], dims:[], level:'', extra:${json(extra)}})`);
  const tiktok = (extra) => env.run(`tiktokAds_({account:'123', from:'2026-10-01', to:'2026-10-01', metrics:['spend'], dims:['campaign_id','stat_time_day'], level:'', extra:${json(extra)}})`);
  direct({});
  assert.ok(env.fetchLog.pop().url.startsWith('https://api.direct.yandex.com/json/v5/reports'));
  direct({ sandbox: '1', campaign_id: '111, 222' });
  const f = env.fetchLog.pop();
  assert.ok(f.url.startsWith('https://api-sandbox.direct.yandex.com/json/v5/reports'), f.url);
  assert.deepStrictEqual(JSON.parse(f.opts.payload).params.SelectionCriteria.Filter, [{ Field: 'CampaignId', Operator: 'IN', Values: ['111', '222'] }]);
  assert.throws(() => direct({ campaign_id: 'abc' }), /campaign_id: номера кампаний/);
  tiktok({});
  assert.ok(env.fetchLog.pop().url.startsWith('https://business-api.tiktok.com/open_api/v1.3/report/integrated/get/'));
  tiktok({ sandbox: 'true' });
  const t = env.fetchLog.pop();
  assert.ok(t.url.startsWith('https://sandbox-ads.tiktok.com/open_api/v1.3/report/integrated/get/'), t.url);
  assert.ok(!/[?&]sandbox=/.test(t.url));                                   // служебный ключ не уходит в API
  // в манифесте разрешены оба адреса песочниц
  const m = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '..', 'appsscript.json'), 'utf8'));
  ['https://api-sandbox.direct.yandex.com/', 'https://sandbox-ads.tiktok.com/'].forEach((h) => assert.ok(m.urlFetchWhitelist.includes(h), h));
});

test('Директ: ReportName детерминирован (хэш параметров), разные параметры — разные имена', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.YANDEX_TOKEN = 'Y_TOKEN';
  env.routes.push({ match: (u) => u.includes('api.direct.yandex.com'), reply: { code: 200, body: 'Date\tClicks\n2026-10-01\t5\n' } });
  const call = (to) => env.run(`yandexDirect_({account:'', from:'2026-10-01', to:'${to}', metrics:['Date','Clicks'], dims:[], level:'', extra:{}})`);
  call('2026-10-02'); call('2026-10-02'); call('2026-10-03');
  const names = env.fetchLog.filter((f) => f.url.includes('api.direct.yandex.com')).map((f) => JSON.parse(f.opts.payload).params.ReportName);
  assert.strictEqual(names.length, 3);
  assert.ok(/^gs_[0-9a-f]{16}$/.test(names[0]));
  assert.strictEqual(names[0], names[1]);
  assert.notStrictEqual(names[0], names[2]);
});

test('Meta: paging.next на чужой хост → ошибка, токен туда не уходит', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.OAUTH_META = json({ accessToken: 'META_OAUTH', refreshToken: '', expiresAt: 0 });
  env.routes.push({ match: (u) => u.includes('graph.facebook.com'), reply: { body: { data: [{ date_start: '2026-10-01', impressions: '5' }], paging: { next: 'https://evil.example/steal' } } } });
  assert.throws(() => env.run(`metaAds_({account:'123456', from:'2026-10-01', to:'2026-10-01', metrics:['impressions'], dims:[], level:'campaign', extra:{}})`), /недопустим/);
  assert.ok(!env.fetchLog.some((f) => f.url.includes('evil.example')));
});

test('Манифест: urlFetchWhitelist покрывает все хосты, к которым обращается код', () => {
  const fs = require('fs'); const path = require('path');
  const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'appsscript.json'), 'utf8'));
  const code = fs.readFileSync(path.join(__dirname, '..', 'Code.gs'), 'utf8');
  const hosts = new Set((code.match(/https:\/\/[a-z0-9.-]+\//g) || []).filter((h) => !/script\.google\.com|www\.facebook\.com|docs\.google|example\.com/.test(h)));
  hosts.forEach((h) => assert.ok(m.urlFetchWhitelist.includes(h), 'нет в whitelist: ' + h));
});

// ---------- v2.2 ----------
const ymd = (v) => (isDate(v) ? v.toISOString().slice(0, 10) : v);

test('Общий лист: две строки настроек пишут в один лист и не затирают друг друга', () => {
  const { env, cfg } = ga4Env();
  env.AnalyticsData.Properties.runReport = (req, property) => {
    const mult = property === 'properties/111' ? 1 : 1000;
    const rows = dayRows(req.dateRanges[0].startDate, req.dateRanges[0].endDate, mult).map((r) => ({
      dimensionValues: [{ value: r[0].replace(/-/g, '') }, { value: r[1] }], metricValues: [{ value: r[2] }] }));
    return { rows, rowCount: rows.length };
  };
  cfg.data[1] = [true, 'GA4', '111', 'Сайты', 'LAST_3_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  cfg.data[2] = [true, 'GA4', '222', 'Сайты', 'LAST_3_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  env.run('refreshAll()');
  const sh = env.sheets['Сайты'];
  assert.strictEqual(sh.data[0][0], 'source_account');
  const count = (k) => sh.data.slice(1).filter((r) => r[0] === k).length;
  assert.strictEqual(count('GA4:111'), 3); assert.strictEqual(count('GA4:222'), 3);
  cfg.data[1][4] = 'LAST_1_DAYS';   // повторный прогон первой строки за 1 день
  env.run('refreshAll()');
  assert.strictEqual(count('GA4:111'), 3); assert.strictEqual(count('GA4:222'), 3);
  assert.strictEqual(sh.getLastRow(), 7);
  const dates = sh.data.slice(1).map((r) => ymd(r[1]));
  assert.deepStrictEqual(dates, dates.slice().sort());
});

test('Запись: строки старше периода не перечитываются и не переписываются', () => {
  const env = makeEnv(); env.load('Code.gs');
  const rows = (from, to, v) => dayRows(from, to, 1).map((r) => [r[0], v]);
  env.run(`writeTable_('H', {headers:['date','x'], rows:${json(rows('2026-10-01', '2026-10-10', 1))}}, {from:'2026-10-01',to:'2026-10-10'}, {mode:''})`);
  const sh = env.sheets.H; sh.writes = [];
  env.run(`writeTable_('H', {headers:['date','x'], rows:${json(rows('2026-10-09', '2026-10-11', 2))}}, {from:'2026-10-09',to:'2026-10-11'}, {mode:''})`);
  const body = sh.writes.filter((w) => w[0] > 1);
  assert.deepStrictEqual(body, [[10, 3]]);                        // переписаны только 3 строки с 10-й
  assert.strictEqual(sh.getLastRow(), 12);
  assert.deepStrictEqual(sh.data.slice(1).map((r) => [ymd(r[0]), r[1]]).slice(7),
    [['2026-10-08', 1], ['2026-10-09', 2], ['2026-10-10', 2], ['2026-10-11', 2]]);
  // нарушен порядок дат → лист переписывается целиком и сортируется
  const tmp = sh.data[2]; sh.data[2] = sh.data[3]; sh.data[3] = tmp; sh.writes = [];
  env.run(`writeTable_('H', {headers:['date','x'], rows:${json(rows('2026-10-11', '2026-10-11', 3))}}, {from:'2026-10-11',to:'2026-10-11'}, {mode:''})`);
  assert.deepStrictEqual(sh.writes.filter((w) => w[0] > 1), [[2, 11]]);
  const d = sh.data.slice(1).map((r) => ymd(r[0]));
  assert.deepStrictEqual(d, d.slice().sort());
});

test('GSC: обрезка по max_rows → статус ⚠ и сообщение в алертах', () => {
  const env = makeEnv(); env.load('Code.gs');
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты');
  cfg.data[0] = ['Вкл'];
  cfg.data[1] = [true, 'GSC', 'sc-domain:x.kz', 'GSC', 'LAST_3_DAYS', 'web', 'date,query', '', 'max_rows=2', '', '', ''];
  const d = iso(-1);
  env.routes.push({ match: (u) => u.includes('searchconsole'), reply: { body: { rows: [1, 2, 3].map((i) => ({ keys: [d, 'q' + i], clicks: i, impressions: 1, ctr: 1, position: 1 })) } } });
  const logs = []; env.console = { log: (m) => logs.push(m), error() {}, warn() {} };
  env.run('refreshAll()');
  assert.ok(/^⚠ Search Console: обрезано до 2 строк/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.strictEqual(env.sheets.GSC.getLastRow(), 3);
  assert.ok(logs.some((m) => /обрезано/.test(m)));
  // без обрезки — обычный ✅
  cfg.data[1][8] = 'max_rows=10'; env.run('refreshAll()');
  assert.ok(/^✅ OK/.test(cfg.data[1][9]));
});

test('Директ: новый прогон — новое имя отчёта, докачка — то же', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.YANDEX_TOKEN = 'Y';
  env.routes.push({ match: (u) => u.includes('api.direct.yandex.com'), reply: { code: 200, body: 'Date\tClicks\n2026-10-01\t5\n' } });
  const call = `yandexDirect_({account:'', from:'2026-10-01', to:'2026-10-02', metrics:['Date','Clicks'], dims:[], level:'', extra:{}})`;
  env.run(`startRun_(true); ${call}`);
  env.run(`startRun_(false); ${call}`);   // continueRefresh
  env.run(`startRun_(true); ${call}`);    // следующее обновление (в т.ч. в тот же день)
  const n = env.fetchLog.map((f) => JSON.parse(f.opts.payload).params.ReportName);
  assert.strictEqual(n[0], n[1]);
  assert.notStrictEqual(n[1], n[2]);
});

test('Google Ads: ошибка отчёта → письмо, Telegram и неудачный запуск; хвост переписывается частично', () => {
  const env = makeEnv();
  const mails = [];
  env.SpreadsheetApp.openByUrl = () => env.SpreadsheetApp.getActive(); env.Logger = { log() {} };
  env.MailApp = { sendEmail: (to, subj, body) => mails.push({ to, subj, body }) };
  env.routes.push({ match: (u) => u.includes('api.telegram.org'), reply: { body: { ok: true } } });
  let days = 0;
  env.AdsApp = { search: (query) => {
    if (/FROM broken/.test(query)) throw new Error('Unrecognized field');
    const m = query.match(/BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/);
    const rows = []; for (let d = m[1]; d <= m[2]; d = new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10)) rows.push({ segments: { date: d }, metrics: { clicks: '1' } });
    days = rows.length; let i = 0; return { hasNext: () => i < rows.length, next: () => rows[i++] };
  } };
  let src = fs.readFileSync(path.join(ROOT, 'GoogleAds.js'), 'utf8')
    .replace("const ALERT_EMAIL = '';", "const ALERT_EMAIL = 'team@example.com';")
    .replace("const TG_BOT_TOKEN = '';", "const TG_BOT_TOKEN = 'BOT';").replace("const TG_CHAT_ID = '';", "const TG_CHAT_ID = '-100';");
  vm.runInContext(src, vm.createContext(env));
  env.run = (code) => vm.runInContext(code, vm.createContext(env));
  vm.runInContext(`REPORTS.length = 0; REPORTS.push({sheet:'Ads', query:'SELECT segments.date, metrics.clicks FROM campaign WHERE {DATES}', days: 10}); main();`, env);
  const sh = env.sheets.Ads; sh.writes = [];
  vm.runInContext(`REPORTS[0].days = 2; main();`, env);
  assert.deepStrictEqual(sh.writes.filter((w) => w[0] > 1), [[10, 2]]);
  assert.throws(() => vm.runInContext(`REPORTS.push({sheet:'Bad', query:'SELECT segments.date FROM broken WHERE {DATES}'}); main();`, env), /Отчётов с ошибкой: 1/);
  assert.strictEqual(mails.length, 1); assert.ok(/Unrecognized field/.test(mails[0].body));
  assert.ok(env.fetchLog.some((f) => f.url.includes('api.telegram.org/botBOT')));
});

// ---------- v2.3 ----------
test('Ручное обновление строки при нехватке времени просит повторить вручную', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '1', 'GA4', 'LAST_3_DAYS', '', 'date', 'sessions', '', '', '', ''];
  env.AnalyticsData.Properties.runReport = () => { throw new Error('TIME_BUDGET'); };
  env.SpreadsheetApp.getActiveSheet = () => ({ getName: () => 'Отчёты', getActiveCell: () => ({ getRow: () => 2 }) });
  env.run('refreshSelected()');
  assert.ok(/нажмите «Обновить выбранную строку» ещё раз \(попытка 2 из 2\)/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.strictEqual(env.triggers.length, 0);                       // продолжение не планируется
});

test('Meta «reduce the amount of data» не повторяется; после последнего повтора нет лишнего ожидания', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.META_TOKEN = 'M';
  env.routes.push({ match: (u) => u.includes('graph.facebook.com'), reply: { code: 400, body: { error: { code: 1, message: 'Please reduce the amount of data you\'re asking for, then retry your request' } } } });
  assert.throws(() => env.run(`metaAds_({account:'1', from:'2026-10-01', to:'2026-10-01', metrics:[], dims:[], level:'', extra:{}})`), /слишком большой запрос/);
  assert.strictEqual(env.fetchLog.length, 1);
  const sleeps = []; env.Utilities.sleep = (ms) => sleeps.push(ms);
  env.routes.unshift({ match: (u) => u.includes('busy.example'), reply: { code: 429, body: {} } });
  assert.throws(() => env.run(`fetchJson_('https://busy.example/x')`), /перегружен/);
  assert.deepStrictEqual(sleeps, [2000, 4000, 8000]);
});

test('Meta: дневная разбивка — период кусками по 30 дней; monthly и свой time_range — одним запросом; 100/1487534 не повторяется', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.META_TOKEN = 'M';
  const ranges = [];
  env.routes.push({ match: (u) => u.includes('/insights'), reply: (u) => {
    const tr = JSON.parse(decodeURIComponent(/time_range=([^&]+)/.exec(u)[1]));
    ranges.push(tr.since + ':' + tr.until);
    return { body: { data: [{ date_start: tr.since, impressions: '1' }] } };
  } });
  const t = env.run(`metaAds_({account:'1', from:'2026-01-01', to:'2026-03-16', metrics:['impressions'], dims:[], level:'', extra:{}})`);
  assert.deepStrictEqual(ranges, ['2026-01-01:2026-01-30', '2026-01-31:2026-03-01', '2026-03-02:2026-03-16']);
  assert.strictEqual(t.rows.length, 3);
  ranges.length = 0;
  env.run(`metaAds_({account:'1', from:'2026-01-01', to:'2026-03-16', metrics:['impressions'], dims:[], level:'', extra:{time_increment:'monthly'}})`);
  assert.deepStrictEqual(ranges, ['2026-01-01:2026-03-16']);
  ranges.length = 0;
  env.run(`metaAds_({account:'1', from:'2026-01-01', to:'2026-03-16', metrics:['impressions'], dims:[], level:'', extra:{time_range:'{"since":"2026-02-01","until":"2026-02-02"}'}})`);
  assert.deepStrictEqual(ranges, ['2026-02-01:2026-02-02']);

  const env2 = makeEnv(); env2.load('Code.gs');
  env2.props.script.META_TOKEN = 'M';
  env2.routes.push({ match: (u) => u.includes('graph.facebook.com'), reply: { code: 400, body: { error: { code: 100, error_subcode: 1487534, message: 'Please reduce the amount of data' } } } });
  assert.throws(() => env2.run(`metaAds_({account:'1', from:'2026-10-01', to:'2026-10-01', metrics:[], dims:[], level:'', extra:{}})`), /слишком большой запрос/);
  assert.strictEqual(env2.fetchLog.length, 1);
});

test('Текстовые разбивки не превращаются в числа: запрос «007», кампания «2024»', () => {
  const env = makeEnv(); env.load('Code.gs');
  const t = env.run(`recordsToTable_([{date:'2026-10-01', campaign_name:'2024', query:'007', clicks:'5'}], [])`);
  assert.deepStrictEqual(JSON.parse(json(t.rows[0])), ['2026-10-01', '2024', '007', 5]);
  env.run(`writeTable_('Q', ${json(t)}, {from:'2026-10-01',to:'2026-10-01'}, {mode:''})`);
  const row = env.sheets.Q.data[1];
  assert.strictEqual(row[1], '2024'); assert.strictEqual(row[2], '007'); assert.strictEqual(row[3], 5);
});

test('Строки без даты (заметки) сохраняются и уходят в конец; пустые строки удаляются', () => {
  const env = makeEnv(); env.load('Code.gs');
  const rows = (from, to, v) => dayRows(from, to, 1).map((r) => [r[0], v]);
  env.run(`writeTable_('Z', {headers:['date','x'], rows:${json(rows('2026-10-01', '2026-10-05', 1))}}, {from:'2026-10-01',to:'2026-10-05'}, {mode:''})`);
  const sh = env.sheets.Z;
  sh.data.splice(3, 0, ['', 'заметка'], ['', '']);                // заметка и пустая строка в середине
  env.run(`writeTable_('Z', {headers:['date','x'], rows:${json(rows('2026-10-05', '2026-10-06', 2))}}, {from:'2026-10-05',to:'2026-10-06'}, {mode:''})`);
  const body = sh.data.slice(1, sh.getLastRow()).map((r) => [ymd(r[0]), r[1]]);
  assert.deepStrictEqual(body, [['2026-10-01', 1], ['2026-10-02', 1], ['2026-10-03', 1], ['2026-10-04', 1],
    ['2026-10-05', 2], ['2026-10-06', 2], ['', 'заметка']]);
});

// ---------- v2.4 ----------
test('Докачка: TIME_BUDGET → продолжение через триггер → ❌ после 2 попыток, следующая строка выполняется', () => {
  const { env, cfg } = ga4Env();
  env.AnalyticsData.Properties.runReport = (req, property) => {
    if (property === 'properties/1') throw new Error('TIME_BUDGET');
    return { rows: [{ dimensionValues: [{ value: '20261001' }], metricValues: [{ value: '5' }] }], rowCount: 1 };
  };
  cfg.data[1] = [true, 'GA4', '1', 'A', 'LAST_3_DAYS', '', 'date', 'sessions', '', '', '', ''];
  cfg.data[2] = [true, 'GA4', '2', 'B', 'LAST_3_DAYS', '', 'date', 'sessions', '', '', '', ''];
  env.run('refreshAll()');
  assert.ok(/^⏸ .*попытка 2/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.strictEqual(env.props.user.RESUME_ROW, '2');
  assert.deepStrictEqual(env.triggers.map((t) => t.getHandlerFunction()), ['continueRefresh']);
  assert.strictEqual(cfg.data[2][9], '');                                     // до строки 3 не дошли
  const runId = env.props.user.RUN_ID;
  env.run('continueRefresh()');
  assert.strictEqual(env.props.user.RUN_ID, runId);                        // тот же прогон
  assert.ok(/^❌ Не уложился в лимит времени за 2 попытки/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.ok(/^✅ OK/.test(cfg.data[2][9]));
  assert.strictEqual(env.triggers.length, 0);
  assert.ok(!('RESUME_ROW' in env.props.user));
  assert.ok(!Object.keys(env.props.user).some((k) => k.startsWith('ATT_')));
});

test('TikTok: период режется на куски по 30 дней, страницы перебираются', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.TIKTOK_TOKEN = 'T';
  env.routes.push({ match: (u) => u.includes('report/integrated/get'), reply: (u) => {
    const p = new URL(u).searchParams;
    const page = Number(p.get('page'));
    return { body: { code: 0, data: { list: [{ dimensions: { campaign_id: '1', stat_time_day: p.get('start_date') + ' 00:00:00' }, metrics: { spend: String(page) } }], page_info: { total_page: 2 } } } };
  } });
  const t = env.run(`tiktokAds_({account:'123', from:'2026-01-01', to:'2026-03-01', metrics:['spend'], dims:['campaign_id','stat_time_day'], level:'', extra:{}})`);
  const ranges = env.fetchLog.map((f) => { const p = new URL(f.url).searchParams; return [p.get('start_date'), p.get('end_date'), p.get('page')]; });
  assert.deepStrictEqual(ranges, [
    ['2026-01-01', '2026-01-30', '1'], ['2026-01-01', '2026-01-30', '2'],
    ['2026-01-31', '2026-03-01', '1'], ['2026-01-31', '2026-03-01', '2']]);
  assert.strictEqual(t.rows.length, 4);
  assert.strictEqual(t.rows[0][1], '2026-01-01');                            // stat_time_day без времени
});

test('Директ: 201/202 → ожидание retryIn и повтор с тем же ReportName', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.YANDEX_TOKEN = 'Y';
  const sleeps = []; env.Utilities.sleep = (ms) => sleeps.push(ms);
  let n = 0;
  env.routes.push({ match: (u) => u.includes('api.direct.yandex.com'), reply: () => (++n < 3
    ? { code: n === 1 ? 201 : 202, body: '', headers: { retryIn: '7' } }
    : { code: 200, body: 'Date\tClicks\n2026-10-01\t5\n' }) });
  env.run('startRun_(true)');
  const t = env.run(`yandexDirect_({account:'', from:'2026-10-01', to:'2026-10-01', metrics:['Date','Clicks'], dims:[], level:'', extra:{}})`);
  const names = env.fetchLog.map((f) => JSON.parse(f.opts.payload).params.ReportName);
  assert.strictEqual(names.length, 3);
  assert.ok(names.every((x) => x === names[0]));
  assert.deepStrictEqual(sleeps, [7000, 7000]);
  assert.deepStrictEqual(JSON.parse(json(t.rows)), [['2026-10-01', 5]]);
});

test('Ошибки прогона уходят одной сводкой в Telegram', () => {
  const { env, cfg } = ga4Env();
  env.props.script.TG_BOT_TOKEN = 'BOT'; env.props.script.TG_CHAT_ID = '-100';
  env.routes.push({ match: (u) => u.includes('api.telegram.org'), reply: { body: { ok: true } } });
  env.AnalyticsData.Properties.runReport = () => { throw new Error('PERMISSION_DENIED'); };
  cfg.data[1] = [true, 'GA4', '1', 'A', 'LAST_3_DAYS', '', 'date', 'sessions', '', '', '', ''];
  cfg.data[2] = [true, 'GA4', '2', 'B', 'LAST_3_DAYS', '', 'date', 'sessions', '', '', '', ''];
  env.run('refreshAll()');
  const tg = env.fetchLog.filter((f) => f.url === 'https://api.telegram.org/botBOT/sendMessage');
  assert.strictEqual(tg.length, 1);
  assert.strictEqual(tg[0].opts.payload.chat_id, '-100');
  assert.ok(/проблем 2/.test(tg[0].opts.payload.text) && /Строка 2 \[GA4 → A\]: PERMISSION_DENIED/.test(tg[0].opts.payload.text));
  assert.ok(!('RUN_ERRORS' in env.props.user));
});

test('OAuth: продление не удалось, но токен ещё жив → работает и предупреждает один раз', () => {
  const env = makeEnv(); env.load('Code.gs');
  setApp(env, 'yandex', 'app', 'secret12345');
  env.props.script.OAUTH_YANDEX = json({ accessToken: 'OLD', refreshToken: 'R', expiresAt: Date.now() + 10 * 864e5 });
  env.routes.push({ match: (u) => u.includes('oauth.yandex.ru/token'), reply: { code: 400, body: { error: 'invalid_grant' } } });
  env.console = { log() {}, error() {}, warn() {} };
  assert.strictEqual(env.run(`getToken_('YANDEX_TOKEN')`), 'OLD');
  assert.strictEqual(env.run(`getToken_('YANDEX_TOKEN')`), 'OLD');
  const errs = JSON.parse(env.props.user.RUN_ERRORS);
  assert.strictEqual(errs.length, 1);
  assert.ok(/истекает через 10 дн/.test(errs[0]));
});

test('UTM Метрики и источники GA4 остаются текстом («2024»)', () => {
  const env = makeEnv(); env.load('Code.gs');
  ['UTMCampaign', 'UTMSource', 'UTMMedium', 'UTMTerm', 'UTMContent', 'sessionSource', 'sessionCampaignName'].forEach((h) =>
    assert.strictEqual(env.run(`normalize_('${h}', '2024')`), '2024', h));
  assert.strictEqual(env.run(`normalize_('visits', '2024')`), 2024);
  assert.strictEqual(env.run(`normalize_('media_cost_advertiser_currency', '5.5')`), 5.5);   // метрика «… (Advertiser Currency)» — число
  env.run(`writeTable_('U', {headers:['date','UTMCampaign','visits'], rows:[['2026-10-01','2024',3]]}, {from:'2026-10-01',to:'2026-10-01'}, {mode:''})`);
  assert.strictEqual(env.sheets.U.data[1][1], '2024');
});

test('О версии: версия, Script ID, часовые пояса и Redirect URI', () => {
  const env = makeEnv(); env.Session = { getScriptTimeZone: () => 'Asia/Almaty' }; env.load('Code.gs');
  env.run('showVersion()');
  const a = env.ui.alerts[0];
  assert.ok(/Коннектор v\d+\.\d+/.test(a) && /SCRIPT123/.test(a) && /Asia\/Almaty/.test(a) && /usercallback/.test(a), a);
  const ads = fs.readFileSync(path.join(ROOT, 'GoogleAds.js'), 'utf8').match(/const VERSION = '([\d.]+)'/)[1];
  assert.strictEqual(env.run('VERSION'), ads);                                // версии файлов совпадают
});

test('Google Ads: заметка без даты переживает прогон и уходит в конец; лист защищён', () => {
  const env = makeEnv();
  env.SpreadsheetApp.openByUrl = () => env.SpreadsheetApp.getActive(); env.Logger = { log() {} };
  env.AdsApp = { search: (query) => {
    const m = query.match(/BETWEEN '(\d{4}-\d{2}-\d{2})' AND '(\d{4}-\d{2}-\d{2})'/);
    const rows = []; for (let d = m[1]; d <= m[2]; d = new Date(Date.parse(d + 'T00:00:00Z') + 864e5).toISOString().slice(0, 10)) rows.push({ segments: { date: d }, metrics: { clicks: '1' } });
    let i = 0; return { hasNext: () => i < rows.length, next: () => rows[i++] };
  } };
  env.load('GoogleAds.js');
  env.run(`REPORTS.length = 0; REPORTS.push({sheet:'Ads', query:'SELECT segments.date, metrics.clicks FROM campaign WHERE {DATES}', days: 5}); main();`);
  const sh = env.sheets.Ads;
  assert.strictEqual(sh.protections.length, 1);
  sh.data.splice(3, 0, ['', 'заметка'], ['', '']);
  env.run(`REPORTS[0].days = 2; main();`);
  const body = sh.data.slice(1, sh.getLastRow());
  assert.strictEqual(body.length, 6);                                         // 5 дней + заметка, пустая строка убрана
  assert.deepStrictEqual(body[5], ['', 'заметка']);
  const d = body.slice(0, 5).map((r) => ymd(r[0]));
  assert.deepStrictEqual(d, d.slice().sort());
  assert.strictEqual(sh.protections.length, 1);                               // защита не дублируется
});

test('.claspignore исключает файлы, которые сломают проект Apps Script', () => {
  const ign = fs.readFileSync(path.join(ROOT, '.claspignore'), 'utf8').split('\n').map((x) => x.trim());
  ['GoogleAds.js', 'tests/**', '.github/**'].forEach((x) => assert.ok(ign.includes(x), x));
  assert.ok(!ign.includes('Code.gs') && !ign.includes('appsscript.json'));
});

// ---------- v2.5 ----------
test('AppsFlyer: CSV → snake_case, Bearer-токен, история по date, ID без потери точности', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.APPSFLYER_TOKEN = 'AF';
  env.routes.push({ match: (u) => u.includes('hq1.appsflyer.com'), reply: { body: 'Date,Media Source (pid),Campaign ID,Installs,Clicks\n2026-10-01,Facebook Ads,123456789012345678,10,5\n2026-10-02,"googleadwords_int",2,7,3\n' } });
  const t = env.run(`appsFlyer_({account:'id123456789', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.deepStrictEqual(JSON.parse(json(t.headers)), ['date', 'media_source_pid', 'campaign_id', 'installs', 'clicks']);
  assert.deepStrictEqual(JSON.parse(json(t.rows[0])), ['2026-10-01', 'Facebook Ads', '123456789012345678', 10, 5]);
  const f = env.fetchLog[0];
  assert.ok(f.url.startsWith('https://hq1.appsflyer.com/api/agg-data/export/app/id123456789/partners_by_date_report/v5?'));
  assert.ok(f.url.includes('from=2026-10-01') && f.url.includes('to=2026-10-02'));
  assert.strictEqual(f.opts.headers.Authorization, 'Bearer AF');
  assert.throws(() => env.run(`appsFlyer_({account:'id1', from:'2026-10-01', to:'2026-10-01', level:'../x', dims:[], metrics:[], extra:{}})`), /Тип отчёта/);
});

test('AppsFlyer: пустой ответ → пустая таблица, лист не меняется', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.APPSFLYER_TOKEN = 'AF';
  env.routes.push({ match: () => true, reply: { body: 'No data available' } });
  const t = env.run(`appsFlyer_({account:'com.app', from:'2026-10-01', to:'2026-10-01', level:'geo_by_date_report', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(t.rows.length, 0);
});

test('Adjust: date_period, day → date, app_token__in, Bearer-токен', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.ADJUST_TOKEN = 'AJ';
  env.routes.push({ match: (u) => u.includes('automate.adjust.com'), reply: { body: { rows: [{ day: '2026-10-01', partner_name: 'Facebook', installs: '12', clicks: 30 }], totals: {} } } });
  const t = env.run(`adjust_({account:'abc123, def456', from:'2026-10-01', to:'2026-10-02', level:'', dims:['date','partner_name'], metrics:['installs','clicks'], extra:{ad_spend_mode:'network'}})`);
  const p = new URL(env.fetchLog[0].url).searchParams;
  assert.strictEqual(p.get('date_period'), '2026-10-01:2026-10-02');
  assert.strictEqual(p.get('dimensions'), 'day,partner_name');
  assert.strictEqual(p.get('metrics'), 'installs,clicks');
  assert.strictEqual(p.get('app_token__in'), 'abc123,def456');
  assert.strictEqual(p.get('format_dates'), 'false');
  assert.strictEqual(p.get('ad_spend_mode'), 'network');
  assert.ok(!p.has('start_date'));
  assert.strictEqual(env.fetchLog[0].opts.headers.Authorization, 'Bearer AJ');
  assert.deepStrictEqual(JSON.parse(json(t.headers)), ['date', 'partner_name', 'installs', 'clicks']);
  assert.deepStrictEqual(JSON.parse(json(t.rows[0])), ['2026-10-01', 'Facebook', 12, 30]);
});

test('CallRail: ID вида ACC…, страницы, Token-авторизация, start_time → date', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.CALLRAIL_TOKEN = 'CR';
  env.routes.push({ match: (u) => u.includes('api.callrail.com'), reply: (u) => {
    const page = Number(new URL(u).searchParams.get('page'));
    return { body: { page, total_pages: 2, calls: [{ id: 'CAL' + page, source: 'Google Ads', customer_phone_number: '+77001234567', duration: 42, answered: true, start_time: '2026-10-0' + page + 'T10:00:00.000+05:00', tags: ['lead'] }] } };
  } });
  const t = env.run(`callRail_({account:'ACC8154748ae6bd4e278a7cddd38a662f4f', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(env.fetchLog.length, 2);
  assert.ok(env.fetchLog[0].url.startsWith('https://api.callrail.com/v3/a/ACC8154748ae6bd4e278a7cddd38a662f4f/calls.json?'));
  assert.strictEqual(env.fetchLog[0].opts.headers.Authorization, 'Token token=CR');
  assert.strictEqual(t.rows.length, 2);
  const col = (h) => t.rows[0][t.headers.indexOf(h)];
  assert.strictEqual(col('date'), '2026-10-01');
  assert.strictEqual(col('customer_phone_number'), '+77001234567');
  assert.strictEqual(col('tags'), '["lead"]');
  assert.throws(() => env.run(`callRail_({account:'ACC/../x', from:'2026-10-01', to:'2026-10-01', level:'', dims:[], metrics:[], extra:{}})`), /ID аккаунта CallRail/);
  // телефон с + записывается текстом, а не формулой/числом
  env.run(`writeTable_('Calls', ${json(t)}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  assert.strictEqual(env.sheets.Calls.data[1][t.headers.indexOf('customer_phone_number')], '+77001234567');
});

test('Airtable: offset, fields[], date_field не уходит в API, «007» — текст, снимок перезаписывает лист', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.AIRTABLE_TOKEN = 'AT';
  let records = [[{ id: 'rec1', createdTime: '2026-01-01T00:00:00Z', fields: { SKU: '007', Qty: 1, Created: '2025-12-31' } }],
    [{ id: 'rec2', createdTime: '2026-10-02T00:00:00Z', fields: { SKU: '008', Qty: 2, Created: '2026-10-02' } }]];
  env.routes.push({ match: (u) => u.includes('api.airtable.com'), reply: (u) => {
    const off = new URL(u).searchParams.get('offset');
    return off ? { body: { records: records[1] } } : { body: { records: records[0], offset: 'itr1/rec1' } };
  } });
  const cfgRow = `{account:'appBASE', from:'2026-10-01', to:'2026-10-02', level:'Orders', dims:['SKU','Qty'], metrics:[], extra:{date_field:'Created', view:'Grid view'}}`;
  const t = env.run(`airtable_(${cfgRow})`);
  assert.strictEqual(env.fetchLog.length, 2);
  const u = new URL(env.fetchLog[0].url);
  assert.deepStrictEqual(u.searchParams.getAll('fields[]'), ['SKU', 'Qty']);
  assert.ok(!u.searchParams.has('date_field') && !u.searchParams.has('fields'));
  assert.strictEqual(u.searchParams.get('view'), 'Grid view');
  assert.strictEqual(new URL(env.fetchLog[1].url).searchParams.get('offset'), 'itr1/rec1');
  assert.deepStrictEqual(JSON.parse(json(t.headers.slice(0, 2))), ['date', 'id']);
  assert.strictEqual(t.rows[0][0], '2025-12-31');                             // дата из date_field
  env.run(`writeTable_('A', ${json(t)}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  const sh = env.sheets.A, si = t.headers.indexOf('SKU');
  assert.strictEqual(sh.data[1][si], '007'); assert.strictEqual(sh.data[2][si], '008');
  assert.strictEqual(sh.data[1][t.headers.indexOf('Qty')], 1);
  // запись удалили в Airtable → после прогона её нет и на листе (снимок, без задвоения)
  records = [[records[1][0]], []];
  env.fetchLog.length = 0;
  env.routes[0].reply = () => ({ body: { records: records[0] } });
  env.run(`writeTable_('A', airtable_(${cfgRow}), {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  assert.strictEqual(sh.getLastRow(), 2);
});

test('Airtable: ИИ-поле {state, value} — в ячейку идёт текст value; без токена — подсказка без OAuth (v2.22)', () => {
  const env = makeEnv(); env.load('Code.gs');
  assert.throws(() => env.run(`airtable_({account:'appBASE', from:'2026-10-01', to:'2026-10-02', level:'T', dims:[], metrics:[], extra:{}})`),
    (e) => /Не задан Airtable/.test(e.message) && !/OAuth/.test(e.message));
  assert.throws(() => env.run(`metaAds_({account:'1', from:'2026-10-01', to:'2026-10-01', metrics:[], dims:[], level:'', extra:{}})`),
    /«Вход через OAuth» или «Ввести токены доступа»/);                     // у Meta OAuth есть — подсказка остаётся
  env.props.script.AIRTABLE_TOKEN = 'AT';
  env.routes.push({ match: (u) => u.includes('api.airtable.com'), reply: { body: { records: [
    { id: 'rec1', createdTime: '2026-10-01T00:00:00Z', fields: { Name: 'A', Summary: { state: 'generated', value: 'Кратко', isStale: false }, Tags: ['x'] } },
    { id: 'rec2', createdTime: '2026-10-01T00:00:00Z', fields: { Name: 'B', Summary: { state: 'error', errorType: 'emptyDependency', value: null, isStale: false } } }] } } });
  const t = env.run(`airtable_({account:'appBASE', from:'2026-10-01', to:'2026-10-02', level:'T', dims:[], metrics:[], extra:{}})`);
  const col = (r, h) => t.rows[r][t.headers.indexOf(h)];
  assert.strictEqual(col(0, 'Summary'), 'Кратко');
  assert.strictEqual(col(1, 'Summary'), '');
  assert.strictEqual(col(0, 'Tags'), '["x"]');                               // обычные массивы — как раньше, JSON
});

test('Лист «Отчёты»: колонка ID — текст, пример TikTok с 19 цифрами не превращается в число (v2.22)', () => {
  const env = makeEnv(); env.load('Code.gs');
  delete env.sheets['Отчёты'];
  env.run('setupConfigSheet()');
  const sh = env.sheets['Отчёты'];
  assert.strictEqual(sh.fmt[3], '@');                                        // колонка C (ID) — текстовый формат
  const tiktok = sh.data.find((r) => r && r[1] === 'TIKTOK');
  assert.strictEqual(tiktok[2], '7000000000000000000');
});

test('Typeform: ответы по ref, since/until, пагинация before, текстовые ответы не становятся числами', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.TYPEFORM_TOKEN = 'TF';
  let call = 0;
  env.routes.push({ match: (u) => u.includes('api.typeform.com'), reply: (u) => {
    call++;
    const p = new URL(u).searchParams;
    if (call === 1) {
      assert.strictEqual(p.get('since'), '2026-10-01T00:00:00Z');
      assert.strictEqual(p.get('until'), '2026-10-02T23:59:59Z');
      assert.ok(!p.has('before'));
      const items = [];
      for (let i = 0; i < 1000; i++) items.push({ token: 't' + i, submitted_at: '2026-10-02T12:00:00Z', answers: [{ field: { ref: 'zip' }, type: 'text', text: '050000' }] });
      return { body: { items } };
    }
    assert.strictEqual(p.get('before'), 't999');
    return { body: { items: [{ token: 'last', submitted_at: '2026-10-01T09:00:00Z', answers: [
      { field: { ref: 'q1' }, type: 'choice', choice: { label: 'Да' } },
      { field: { ref: 'q2' }, type: 'number', number: 5 },
      { field: { ref: 'q3' }, type: 'choices', choices: { labels: ['A', 'B'] } }] }] } };
  } });
  const t = env.run(`typeform_({account:'FORM', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(t.rows.length, 1001);
  const last = t.rows[t.rows.length - 1], col = (h) => last[t.headers.indexOf(h)];
  assert.strictEqual(col('q1'), 'Да'); assert.strictEqual(col('q2'), 5); assert.strictEqual(col('q3'), 'A, B');
  assert.strictEqual(col('date'), '2026-10-01');
  env.run(`writeTable_('TF', ${json(t)}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  const sh = env.sheets.TF;
  assert.strictEqual(sh.data[sh.getLastRow() - 1][t.headers.indexOf('zip')], '050000');   // индекс не потерял ноль
  assert.ok(isDate(sh.data[1][0]));                                          // дата осталась датой
});

test('Токены: меню спрашивает номер и меняет только выбранный токен', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.META_TOKEN = 'KEEP';
  env.ui.answers.push('2', '4', 'AF_TOKEN');   // 2 — общий, 4 = APPSFLYER_TOKEN
  env.run('setTokens()');
  assert.strictEqual(env.props.script.APPSFLYER_TOKEN, 'AF_TOKEN');
  assert.strictEqual(env.props.script.META_TOKEN, 'KEEP');
  assert.ok(/4\. AppsFlyer/.test(env.ui.prompts[1].text) && /\[задан …KEEP\]/.test(env.ui.prompts[1].text));
  env.ui.answers.push('2', '99');
  env.run('setTokens()');
  assert.ok(/Не понял номер/.test(env.ui.alerts[env.ui.alerts.length - 1]));
});

test('Новые источники доступны в листе настроек и в parseRow_', () => {
  const env = makeEnv(); env.load('Code.gs');
  ['APPSFLYER', 'ADJUST', 'CALLRAIL', 'AIRTABLE', 'TYPEFORM'].forEach((src) =>
    assert.strictEqual(env.run(`parseRow_(['', '${src}', 'x', '', 'LAST_7_DAYS', '', '', '', '']).source`), src));
});

// ---------- v2.6 ----------
test('SA360: запрос из ячейки с запятыми, {DATES}, страницы, micros, login-customer-id, токен Google', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.routes.push({ match: (u) => u.includes('searchads360.googleapis.com'), reply: (u, o) => {
    const b = JSON.parse(o.payload);
    return { body: b.pageToken
      ? { results: [{ segments: { date: '2026-10-02' }, campaign: { id: '2', name: 'B' }, metrics: { clicks: '7', costMicros: '1500000' } }] }
      : { results: [{ segments: { date: '2026-10-01' }, campaign: { id: '123456789012345678', name: '=SUM(1)' }, metrics: { clicks: '5', costMicros: '2500000' } }], nextPageToken: 'P2' } };
  } });
  const q = 'SELECT segments.date, campaign.id, campaign.name, metrics.clicks, metrics.cost_micros FROM campaign WHERE {DATES}';
  const c = env.run(`parseRow_(['', 'SA360', '123-456-7890', '', '2026-10-01:2026-10-02', '', '', ${json(q)}, 'login_customer_id=111-222-3333'])`);
  assert.strictEqual(c.raw, q); assert.strictEqual(c.metrics.length, 0);
  const t = env.run(`sa360_(${json(JSON.parse(json(c)))})`.replace('"connector":{},', ''));
  const f = env.fetchLog[0];
  assert.strictEqual(f.url, 'https://searchads360.googleapis.com/v0/customers/1234567890/searchAds360:search');
  assert.strictEqual(f.opts.headers.Authorization, 'Bearer GOOGLE_TOKEN');
  assert.strictEqual(f.opts.headers['login-customer-id'], '1112223333');
  assert.ok(JSON.parse(f.opts.payload).query.includes("segments.date BETWEEN '2026-10-01' AND '2026-10-02'"));
  assert.ok(!('pageSize' in JSON.parse(f.opts.payload)));
  assert.deepStrictEqual(JSON.parse(json(t.headers)), ['segments.date', 'campaign.id', 'campaign.name', 'metrics.clicks', 'metrics.cost']);
  assert.deepStrictEqual(JSON.parse(json(t.rows)), [['2026-10-01', '123456789012345678', '=SUM(1)', 5, 2.5], ['2026-10-02', '2', 'B', 7, 1.5]]);
  assert.ok(!t.replace);
  env.run(`writeTable_('SA', ${json(t)}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  assert.strictEqual(env.sheets.SA.data[1][2], '=SUM(1)');                  // формула записана текстом
});

function bqEnv() {
  const env = makeEnv();
  const calls = [];
  env.BigQuery = { Jobs: {
    query: (req, project) => {
      if (req.dryRun) { calls.dry = (calls.dry || []).concat([req]); return { totalBytesProcessed: String(env.bqBytes || 1024) }; }
      calls.push(['query', project, req]); return { jobComplete: false, jobReference: { jobId: 'J1', location: 'asia-southeast1' } };
    },
    getQueryResults: (project, jobId, opt) => {
      calls.push(['get', project, jobId, opt]);
      const schema = { fields: [{ name: 'date', type: 'DATE' }, { name: 'order_id', type: 'INT64' }, { name: 'revenue', type: 'NUMERIC' }, { name: 'paid', type: 'BOOL' }, { name: 'ts', type: 'TIMESTAMP' }, { name: 'sku', type: 'STRING' }] };
      if (!opt.pageToken) return { jobComplete: true, schema, rows: [{ f: [{ v: '2026-10-01' }, { v: '1234567890123456789' }, { v: '10.5' }, { v: 'true' }, { v: '1.7912448E9' }, { v: '007' }] }], pageToken: 'N' };
      return { jobComplete: true, schema, rows: [{ f: [{ v: '2026-10-02' }, { v: '42' }, { v: '3' }, { v: 'false' }, { v: null }, { v: '008' }] }] };
    } } };
  env.load('Code.gs');
  return { env, calls };
}

test('BigQuery: {FROM}/{TO}, ожидание задания, location, страницы, типы, «007» — текст', () => {
  const { env, calls } = bqEnv();
  const sql = 'SELECT date, order_id, revenue, paid, ts, sku FROM `ds.orders` WHERE date BETWEEN {FROM} AND {TO}';
  const t = env.run(`bigQuery_({account:'my-project-1', from:'2026-10-01', to:'2026-10-02', raw:${json(sql)}, extra:{}, dims:[], metrics:[]})`);
  assert.strictEqual(calls[0][1], 'my-project-1');
  assert.ok(calls[0][2].query.endsWith("BETWEEN '2026-10-01' AND '2026-10-02'"));
  assert.strictEqual(calls[0][2].useLegacySql, false);
  assert.ok(calls.slice(1).every((x) => x[0] === 'get' && x[2] === 'J1' && x[3].location === 'asia-southeast1'));
  assert.strictEqual(calls[2][3].pageToken, 'N');
  assert.deepStrictEqual(JSON.parse(json(t.rows[0])), ['2026-10-01', '1234567890123456789', 10.5, true, '2026-10-06 00:00:00', '007']);
  assert.deepStrictEqual(JSON.parse(json(t.rows[1])), ['2026-10-02', 42, 3, false, '', '008']);
  assert.ok(!t.replace && !t.warning);
  env.run(`writeTable_('BQ', ${json(t)}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  assert.strictEqual(env.sheets.BQ.data[1][5], '007');
});

test('BigQuery: без {FROM}/{TO} — снимок (перезапись), обрезка по max_rows — ⚠, неверный project id', () => {
  const { env } = bqEnv();
  const t = env.run(`bigQuery_({account:'my-project-1', from:'2026-10-01', to:'2026-10-02', raw:'SELECT * FROM t', extra:{max_rows:'1'}, dims:[], metrics:[]})`);
  assert.strictEqual(t.replace, true);
  assert.strictEqual(t.rows.length, 1);
  assert.ok(/обрезано до 1/.test(t.warning));
  assert.throws(() => env.run(`bigQuery_({account:'bad project', from:'2026-10-01', to:'2026-10-02', raw:'SELECT 1', extra:{}, dims:[], metrics:[]})`), /project id/);
  // снимок: старые строки вне периода не остаются на листе
  env.run(`writeTable_('S', {headers:['date','x'], rows:[['2026-01-01',1],['2026-10-01',2]]}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  env.run(`writeTable_('S', ${json({ headers: ['date', 'x'], rows: [['2026-10-01', 3]], replace: true })}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  assert.strictEqual(env.sheets.S.getLastRow(), 2);
});

function jdbcEnv(rowsData, types) {
  const env = makeEnv();
  const log = { closed: [] };
  env.Jdbc = { getConnection: (url, user, pass) => {
    log.conn = [url, user, pass];
    return {
      setReadOnly: (v) => { log.readOnly = v; },
      createStatement: () => ({
        // как в Apps Script: больше 30 с — Invalid argument
        setQueryTimeout: (sec) => { if (sec > 30) throw new Error('Invalid argument'); log.timeout = sec; },
        setMaxRows: (n) => { log.maxRows = n; },
        executeQuery: (sql) => {
          log.sql = sql; let i = -1;
          return {
            getMetaData: () => ({ getColumnCount: () => types.length, getColumnLabel: (k) => types[k - 1][0], getColumnType: (k) => types[k - 1][1] }),
            next: () => ++i < rowsData.length, getString: (k) => rowsData[i][k - 1], close: () => log.closed.push('rs')
          };
        },
        close: () => log.closed.push('stmt')
      }),
      close: () => log.closed.push('conn')
    };
  } };
  env.load('Code.gs');
  return { env, log };
}

test('JDBC: настройка подключения через меню, проверка строки, jdbc:google отклоняется', () => {
  const { env } = jdbcEnv([], []);
  env.ui.answers.push('prod_pg', 'jdbc:postgresql://10.0.0.1:5432/shop', 'reader', 'S3cret!');
  env.run('setupJdbcProfile()');
  assert.deepStrictEqual(JSON.parse(env.props.script.JDBC_PROD_PG), { url: 'jdbc:postgresql://10.0.0.1:5432/shop', user: 'reader', password: 'S3cret!' });
  env.ui.answers.push('X1', 'jdbc:google:mysql://proj:region:inst/db');
  env.run('setupJdbcProfile()');
  assert.ok(!('JDBC_X1' in env.props.script));
  assert.ok(/jdbc:google/.test(env.ui.alerts[env.ui.alerts.length - 1]));
  env.ui.answers.push('X2', 'http://evil');
  env.run('setupJdbcProfile()');
  assert.ok(!('JDBC_X2' in env.props.script));
  env.ui.answers.push('prod_pg', '-');                                        // удаление
  env.run('setupJdbcProfile()');
  assert.ok(!('JDBC_PROD_PG' in env.props.script));
});

test('JDBC: {FROM}/{TO}, типы колонок, только SELECT, обрезка, соединение закрывается', () => {
  const types = [['date', 91], ['order_id', -5], ['amount', 3], ['paid', 16], ['created', 93], ['sku', 12]];
  const data = [['2026-10-01', '9007199254740993', '10.50', 't', '2026-10-01 10:00:00.123', '007'], ['2026-10-02', '2', '-3', 'f', null, '008']];
  const { env, log } = jdbcEnv(data, types);
  env.props.script.JDBC_PROD = json({ url: 'jdbc:mysql://h:3306/db', user: 'u', password: 'p' });
  const sql = 'SELECT d AS date FROM orders WHERE d BETWEEN {FROM} AND {TO}';
  const t = env.run(`jdbc_({account:'prod', from:'2026-10-01', to:'2026-10-02', raw:${json(sql)}, extra:{}, dims:[], metrics:[]})`);
  assert.deepStrictEqual(log.conn, ['jdbc:mysql://h:3306/db', 'u', 'p']);
  assert.ok(log.sql.endsWith("BETWEEN '2026-10-01' AND '2026-10-02'"));
  assert.deepStrictEqual(JSON.parse(json(t.rows)), [
    ['2026-10-01', '9007199254740993', 10.5, true, '2026-10-01 10:00:00', '007'],
    ['2026-10-02', 2, -3, false, '', '008']]);
  assert.strictEqual(t.textAll, true); assert.ok(!t.replace && !t.warning);
  assert.deepStrictEqual(log.closed, ['rs', 'stmt', 'conn']);
  const t2 = env.run(`jdbc_({account:'prod', from:'2026-10-01', to:'2026-10-02', raw:'WITH x AS (SELECT 1) SELECT * FROM x', extra:{max_rows:'1'}, dims:[], metrics:[]})`);
  assert.strictEqual(t2.rows.length, 1); assert.ok(/обрезано до 1/.test(t2.warning)); assert.strictEqual(t2.replace, true);
  assert.strictEqual(log.maxRows, 2);
  assert.throws(() => env.run(`jdbc_({account:'prod', from:'2026-10-01', to:'2026-10-02', raw:'DELETE FROM orders', extra:{}, dims:[], metrics:[]})`), /только запросы SELECT/);
  assert.throws(() => env.run(`jdbc_({account:'nope', from:'2026-10-01', to:'2026-10-02', raw:'SELECT 1', extra:{}, dims:[], metrics:[]})`), /Не задано подключение NOPE/);
});

test('Манифест: сервис BigQuery и права SA360/BigQuery только на чтение', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'appsscript.json'), 'utf8'));
  assert.ok(m.dependencies.enabledAdvancedServices.some((s) => s.userSymbol === 'BigQuery' && s.version === 'v2'));
  assert.ok(m.oauthScopes.includes('https://www.googleapis.com/auth/bigquery.readonly'));
  assert.ok(m.oauthScopes.includes('https://www.googleapis.com/auth/doubleclicksearch'));
  assert.ok(!m.oauthScopes.includes('https://www.googleapis.com/auth/bigquery'));
});

// ---------- v2.7 ----------
/** Подставные часы: Utilities.sleep продвигает Date.now внутри скрипта, без реального ожидания. */
function fakeClock(env) {
  env.run(`(function () { const real = Date.now; let off = 0; Date.now = () => real() + off; globalThis.__advance = (ms) => { off += ms; }; })()`);
  env.Utilities.sleep = (ms) => env.run(`__advance(${ms})`);
}

/** Вызывать коннектор, пока площадка отвечает «ещё формируется» (как это делают перепроверки прогона). */
function untilReady(env, expr, max = 20) {
  for (let i = 0; i < max; i++) {
    try { return env.run(expr); } catch (e) { if (!/ASYNC_PENDING/.test(String(e && e.message))) throw e; }
  }
  throw new Error('отчёт так и не готов');
}

const DV_CSV = 'Date,Advertiser,Advertiser ID,Insertion Order,Impressions,Clicks,Media Cost (Advertiser Currency)\n' +
  '2026/10/01,Brand,123456,IO-1,1000,10,5.5\n2026/10/02,Brand,123456,"IO, 2",2000,20,7\n,,,,3000,30,12.5\n\n' +
  'Report Time:,2026/10/03 10:00\nDate Range:,2026/10/01 to 2026/10/02\n';

function dvRoutes(env, readyAfter) {
  const st = { polls: 0, created: 0, deleted: 0 };
  env.routes.push({ match: (u, o) => o.method === 'delete' && u.includes('doubleclickbidmanager'), reply: () => { st.deleted++; return { body: '' }; } });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries'), reply: (u, o) => { st.created++; st.body = JSON.parse(o.payload); return { body: { queryId: '777' } }; } });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries/777:run'), reply: { body: { key: { queryId: '777', reportId: '888' } } } });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries/777/reports/888'), reply: () => (++st.polls >= readyAfter
    ? { body: { metadata: { status: { state: 'DONE' }, googleCloudStoragePath: 'https://storage.googleapis.com/dv360/rep.csv?sig=1' } } }
    : { body: { metadata: { status: { state: 'RUNNING' } } } }) });
  env.routes.push({ match: (u) => u.startsWith('https://storage.googleapis.com/'), reply: (u, o) => { st.dlHeaders = o.headers; return { body: DV_CSV }; } });
  return st;
}

test('DV360: groupBys/filters, свои даты, run → reportId, файл из Cloud Storage без токена, запрос удаляется', () => {
  const env = makeEnv(); env.load('Code.gs'); fakeClock(env);
  const st = dvRoutes(env, 2);
  const t = untilReady(env, `dv360_({account:'123456, 654321', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(st.created, 1);                                         // повторные проверки не создают новый запрос
  const b = st.body;
  assert.deepStrictEqual(b.params.groupBys, ['FILTER_DATE', 'FILTER_ADVERTISER', 'FILTER_INSERTION_ORDER']);
  assert.deepStrictEqual(b.params.filters, [{ type: 'FILTER_ADVERTISER', value: '123456' }, { type: 'FILTER_ADVERTISER', value: '654321' }]);
  assert.ok(!('groupBy' in b.params) && !('filterPairs' in b.params));
  assert.deepStrictEqual(b.metadata.dataRange, { range: 'CUSTOM_DATES', customStartDate: { year: 2026, month: 10, day: 1 }, customEndDate: { year: 2026, month: 10, day: 2 } });
  assert.strictEqual(b.metadata.format, 'CSV'); assert.strictEqual(b.schedule.frequency, 'ONE_TIME');
  assert.ok(env.fetchLog.find((f) => f.url.endsWith('/v2/queries')).opts.headers.Authorization === 'Bearer GOOGLE_TOKEN');
  assert.ok(!st.dlHeaders || !st.dlHeaders.Authorization);                  // токен не уходит в Cloud Storage
  assert.strictEqual(st.deleted, 1);
  assert.deepStrictEqual(JSON.parse(json(t.headers)), ['date', 'advertiser', 'advertiser_id', 'insertion_order', 'impressions', 'clicks', 'media_cost_advertiser_currency']);
  assert.deepStrictEqual(JSON.parse(json(t.rows)), [
    ['2026-10-01', 'Brand', '123456', 'IO-1', 1000, 10, 5.5],
    ['2026-10-02', 'Brand', '123456', 'IO, 2', 2000, 20, 7]]);                // итоги и сведения об отчёте отброшены
  assert.ok(!Object.keys(env.props.user).some((k) => k.startsWith('ASYNC_')));
  assert.throws(() => env.run(`dv360_({account:'abc', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`), /только цифры/);
});

test('Ожидание отчёта: строка «⏳» не держит прогон и не тратит попытки, перепроверка через 2 мин находит готовый отчёт', () => {
  const { env, cfg } = ga4Env(); fakeClock(env);
  setGa4(env, 1);
  const st = dvRoutes(env, 1e9);                                             // пока «не готов»
  cfg.data[1] = [true, 'DV360', '123456', 'DV', 'LAST_3_DAYS', '', '', '', '', '', '', ''];
  cfg.data[2] = [true, 'GA4', '1', 'GA4', 'LAST_3_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  env.run('refreshAll()');
  assert.ok(/^⏳ Площадка формирует отчёт/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.ok(/^✅ OK/.test(cfg.data[2][9]));                                   // следующая строка выполнена
  assert.strictEqual(env.props.user.PENDING_ROWS, '[2]');
  assert.ok(!('RESUME_ROW' in env.props.user) && !('ATT_2' in env.props.user));
  assert.deepStrictEqual(env.triggers.map((t) => t.getHandlerFunction()), ['continueRefresh']);
  env.run('continueRefresh()');                                              // всё ещё не готов — ждём дальше
  assert.strictEqual(env.props.user.PENDING_ROWS, '[2]');
  const gaCalls = env.sheets.GA4.writes.length;
  env.routes.find((r) => r.match('https://doubleclickbidmanager.googleapis.com/v2/queries/777/reports/888', {})).reply =
    { body: { metadata: { status: { state: 'DONE' }, googleCloudStoragePath: 'https://storage.googleapis.com/x.csv' } } };
  env.run('continueRefresh()');
  assert.ok(/^✅ OK/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.strictEqual(env.sheets.DV.getLastRow(), 3);
  assert.strictEqual(env.sheets.GA4.writes.length, gaCalls);                // GA4 при перепроверке не перезапускался
  assert.strictEqual(st.created, 1);                                         // задание создано один раз
  assert.ok(!('PENDING_ROWS' in env.props.user));
  assert.strictEqual(env.triggers.length, 0);
});

test('Ожидание отчёта: предел 90 минут → ошибка и удаление задания; перепроверка при нехватке времени не трогает другие строки', () => {
  const env = makeEnv(); env.load('Code.gs'); fakeClock(env);
  const st = dvRoutes(env, 1e9);
  const c = `{account:'123456', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}}`;
  assert.throws(() => env.run(`dv360_(${c})`), /ASYNC_PENDING/);
  const key = Object.keys(env.props.user).find((k) => k.startsWith('ASYNC_DV360_'));
  const job = JSON.parse(env.props.user[key]); job.created -= 91 * 60 * 1000; env.props.user[key] = json(job);
  assert.throws(() => env.run(`dv360_(${c})`), /не сформировался за 90 мин/);
  assert.ok(!(key in env.props.user)); assert.strictEqual(st.deleted, 1);

  const { env: e2, cfg } = ga4Env();
  e2.AnalyticsData.Properties.runReport = () => { throw new Error('TIME_BUDGET'); };
  cfg.data[1] = [true, 'GA4', '1', 'A', 'LAST_3_DAYS', '', 'date', 'sessions', '', 'OLD', '', ''];
  cfg.data[2] = [true, 'GA4', '2', 'B', 'LAST_3_DAYS', '', 'date', 'sessions', '', '', '', ''];
  e2.props.user.PENDING_ROWS = '[3]';
  e2.run('continueRefresh()');                                               // перепроверка только строки 3
  assert.strictEqual(cfg.data[1][9], 'OLD');                                 // строка 2 не запускалась
  assert.strictEqual(e2.props.user.PENDING_ROWS, '[3]');
  assert.ok(!('RESUME_ROW' in e2.props.user));
});

const CM_CSV = 'Campaign Manager 360 Report\nReport Name,gs_x\nDate Range,2026-10-01 - 2026-10-02\n\nReport Fields\n' +
  'Date,Campaign,Campaign ID,Impressions,Clicks,Media Cost\n2026-10-01,Camp A,1234567890123456789,100,1,0.5\n' +
  '2026-10-02,=CMD(),2,200,2,1\nGrand Total:,,,300,3,1.5\n';

test('CM360: профиль по умолчанию, отчёт v5, ожидание файла, alt=media, удаление отчёта, разбор CSV', () => {
  const env = makeEnv(); env.load('Code.gs'); fakeClock(env);
  let polls = 0, del = 0, body;
  const API = 'https://dfareporting.googleapis.com/dfareporting/v5/';
  env.routes.push({ match: (u, o) => o.method === 'delete', reply: () => { del++; return { body: '' }; } });
  env.routes.push({ match: (u) => u === API + 'userprofiles', reply: { body: { items: [{ profileId: '42' }, { profileId: '43' }] } } });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports', reply: (u, o) => { body = JSON.parse(o.payload); return { body: { id: '9' } }; } });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports/9/run?synchronous=true', reply: { body: { id: '5', status: 'PROCESSING' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5', reply: () => ({ body: { status: ++polls < 3 ? 'PROCESSING' : 'REPORT_AVAILABLE' } }) });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5?alt=media', reply: { body: CM_CSV } });
  const t = untilReady(env, `cm360_({account:'', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(env.props.user.CM360_PROFILE, '42');                 // профиль запомнен
  assert.strictEqual(env.fetchLog.filter((f) => f.url === API + 'userprofiles').length, 1);
  assert.deepStrictEqual(body.criteria, { dateRange: { startDate: '2026-10-01', endDate: '2026-10-02' }, dimensions: [{ name: 'date' }, { name: 'campaign' }], metricNames: ['impressions', 'clicks', 'mediaCost'] });
  assert.strictEqual(body.format, 'CSV'); assert.strictEqual(body.type, 'STANDARD');
  assert.strictEqual(polls, 3); assert.strictEqual(del, 1);
  assert.ok(env.fetchLog.find((f) => f.url.endsWith('?alt=media')).opts.headers.Authorization === 'Bearer GOOGLE_TOKEN');
  assert.deepStrictEqual(JSON.parse(json(t.headers)), ['date', 'campaign', 'campaign_id', 'impressions', 'clicks', 'media_cost']);
  assert.deepStrictEqual(JSON.parse(json(t.rows)), [['2026-10-01', 'Camp A', '1234567890123456789', 100, 1, 0.5], ['2026-10-02', '=CMD()', '2', 200, 2, 1]]);
  env.run(`writeTable_('CM', ${json(t)}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  assert.strictEqual(env.sheets.CM.data[2][1], '=CMD()');                   // формула из названия — текстом
  assert.throws(() => env.run(`cm360_({account:'x1', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`), /только цифры/);
});

test('Манифест v2.7: права DV360/CM360 и адрес Cloud Storage для файлов DV360', () => {
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'appsscript.json'), 'utf8'));
  ['https://www.googleapis.com/auth/doubleclickbidmanager', 'https://www.googleapis.com/auth/dfareporting'].forEach((x) => assert.ok(m.oauthScopes.includes(x), x));
  ['https://doubleclickbidmanager.googleapis.com/', 'https://dfareporting.googleapis.com/', 'https://storage.googleapis.com/'].forEach((x) => assert.ok(m.urlFetchWhitelist.includes(x), x));
});

// ---------- v2.8 ----------
test('Параллельно: все отчёты заказываются в первом проходе, готовые забираются в том же запуске без триггера', () => {
  const { env, cfg } = ga4Env(); fakeClock(env);
  setGa4(env, 1);
  const st = dvRoutes(env, 3);                                               // готов на 3-й проверке
  cfg.data[1] = [true, 'DV360', '111', 'DV1', 'LAST_3_DAYS', '', '', '', '', '', '', ''];
  cfg.data[2] = [true, 'DV360', '222', 'DV2', 'LAST_3_DAYS', '', '', '', '', '', '', ''];
  cfg.data[3] = [true, 'GA4', '1', 'GA4', 'LAST_3_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  env.run('refreshAll()');
  const urls = env.fetchLog.map((f) => f.url);
  const created = urls.map((u, i) => (u.endsWith('/v2/queries') ? i : -1)).filter((i) => i >= 0);
  const firstDownload = urls.findIndex((u) => u.startsWith('https://storage.googleapis.com/'));
  assert.strictEqual(created.length, 2);
  assert.ok(created[1] < firstDownload);                                    // второй отчёт заказан до того, как готов первый
  assert.ok(/^✅ OK/.test(cfg.data[1][9]) && /^✅ OK/.test(cfg.data[2][9]) && /^✅ OK/.test(cfg.data[3][9]), cfg.data.map((r) => r[9]).join(' | '));
  assert.strictEqual(env.triggers.length, 0);                               // всё забрано в этом же запуске
  assert.ok(!('PENDING_ROWS' in env.props.user));
});

test('CM360: synchronous=true — небольшой отчёт готов сразу, без ожидания', () => {
  const env = makeEnv(); env.load('Code.gs');
  const API = 'https://dfareporting.googleapis.com/dfareporting/v5/';
  env.routes.push({ match: (u, o) => o.method === 'delete', reply: { body: '' } });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports', reply: { body: { id: '9' } } });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports/9/run?synchronous=true', reply: { body: { id: '5', status: 'REPORT_AVAILABLE' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5', reply: { body: { status: 'REPORT_AVAILABLE' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5?alt=media', reply: { body: CM_CSV } });
  const t = env.run(`cm360_({account:'42', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(t.rows.length, 2);
  assert.ok(!env.fetchLog.some((f) => f.url === API + 'userprofiles'));     // profile id указан — список не нужен
});

test('Ручное обновление строки DV360 ждёт отчёт в том же запуске', () => {
  const { env, cfg } = ga4Env(); fakeClock(env);
  dvRoutes(env, 4);
  cfg.data[1] = [true, 'DV360', '111', 'DV', 'LAST_3_DAYS', '', '', '', '', '', '', ''];
  env.SpreadsheetApp.getActiveSheet = () => ({ getName: () => 'Отчёты', getActiveCell: () => ({ getRow: () => 2 }) });
  env.run('refreshSelected()');
  assert.ok(/^✅ OK/.test(cfg.data[1][9]), cfg.data[1][9]);
});

function dvSchedRoutes(env) {
  const st = { created: 0, runs: 0, deleted: 0, reports: [] };
  env.routes.push({ match: (u, o) => o.method === 'delete', reply: () => { st.deleted++; return { body: '' }; } });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries'), reply: (u, o) => { st.created++; st.body = JSON.parse(o.payload); return { body: { queryId: String(500 + st.created) } }; } });
  env.routes.push({ match: (u) => /\/v2\/queries\/\d+:run$/.test(u), reply: () => { st.runs++; return { body: { key: { reportId: '1' } } }; } });
  env.routes.push({ match: (u) => /\/v2\/queries\/\d+\/reports\?/.test(u), reply: (u) => { st.listUrl = u; return { body: st.reports.length ? { reports: [st.reports[st.reports.length - 1]] } : {} }; } });
  env.routes.push({ match: (u) => u.startsWith('https://storage.googleapis.com/'), reply: { body: DV_CSV } });
  return st;
}
const dvRep = (state, from, to) => {
  const d = (s) => { const p = s.split('-').map(Number); return { year: p[0], month: p[1], day: p[2] }; };
  return { metadata: { status: { state }, reportDataStartDate: d(from), reportDataEndDate: d(to), googleCloudStoragePath: 'https://storage.googleapis.com/daily.csv' } };
};

test('DV360 schedule=daily: отчёт с расписанием создаётся один раз, готовый файл забирается сразу, запрос не удаляется', () => {
  const env = makeEnv(); env.load('Code.gs');
  const st = dvSchedRoutes(env);
  const c = (period, dims) => `dv360_(Object.assign(parseRow_(['', 'DV360', '123', 'DV', '${period}', '', '${dims}', '', 'schedule=daily']), {connector:null}))`;
  const p = env.run(`resolvePeriod_('LAST_7_DAYS')`);
  assert.throws(() => env.run(c('LAST_7_DAYS', '')), /ASYNC_PENDING/);      // первый раз: создан и запущен, файла ещё нет
  assert.strictEqual(st.created, 1); assert.strictEqual(st.runs, 1);
  assert.deepStrictEqual(st.body.metadata.dataRange, { range: 'LAST_7_DAYS' });
  assert.strictEqual(st.body.schedule.frequency, 'DAILY');
  assert.strictEqual(st.body.schedule.nextRunTimezoneCode, 'UTC');
  assert.ok(st.body.schedule.startDate && st.body.schedule.endDate);
  assert.ok(decodeURIComponent(st.listUrl).includes('orderBy=key.reportId desc') && st.listUrl.includes('pageSize=1'));
  st.reports.push(dvRep('DONE', p.from, p.to));                             // площадка сформировала отчёт
  const t = env.run(c('LAST_7_DAYS', ''));
  assert.strictEqual(t.rows.length, 2);
  assert.strictEqual(st.deleted, 0);                                         // отчёт по расписанию остаётся на площадке
  // на следующий день: последний файл за старый период → один запуск и ожидание, без нового запроса
  st.reports[0] = dvRep('DONE', '2020-01-01', '2020-01-07');
  assert.throws(() => env.run(c('LAST_7_DAYS', '')), /ASYNC_PENDING/);
  assert.throws(() => env.run(c('LAST_7_DAYS', '')), /ASYNC_PENDING/);
  assert.strictEqual(st.created, 1); assert.strictEqual(st.runs, 2);        // запущен один раз, не на каждой проверке
  st.reports.push(dvRep('DONE', p.from, p.to));
  assert.strictEqual(env.run(c('LAST_7_DAYS', '')).rows.length, 2);
  // поменяли разбивки → старый запрос удалён, создан новый (у нового запроса отчётов ещё нет)
  st.reports = [];
  assert.throws(() => env.run(c('LAST_7_DAYS', 'FILTER_DATE,FILTER_LINE_ITEM')), /ASYNC_PENDING/);
  assert.strictEqual(st.deleted, 1); assert.strictEqual(st.created, 2);
  assert.throws(() => env.run(c('2026-01-01:2026-01-31', '')), /для schedule=daily период должен быть одним из/);
  assert.deepStrictEqual(env.run(`scheduleRange_({extra:{schedule:'daily'}, period:'YESTERDAY'}, 'DV360')`), 'PREVIOUS_DAY');
  // отчёт площадки «завис» в RUNNING — через 90 минут ожидания понятная ошибка, а не вечное «⏳»
  st.reports = [{ metadata: { status: { state: 'RUNNING' } } }];
  const key = Object.keys(env.props.user).find((k) => k.startsWith('SCHED_DV360_'));
  const sched = JSON.parse(env.props.user[key]); sched.runAt = 0; sched.waitAt = Date.now() - 91 * 60 * 1000; env.props.user[key] = json(sched);
  const runsBefore = st.runs;
  assert.throws(() => env.run(c('LAST_7_DAYS', 'FILTER_DATE,FILTER_LINE_ITEM')), /не сформировался за 90 мин/);
  assert.strictEqual(st.runs, runsBefore);                                   // пока площадка формирует — сами не запускаем
});

test('CM360 schedule=daily: расписание DAILY, относительный период, последний файл по дате изменения', () => {
  const env = makeEnv(); env.load('Code.gs');
  const API = 'https://dfareporting.googleapis.com/dfareporting/v5/';
  const p = env.run(`resolvePeriod_('YESTERDAY')`);
  let body, files = [], runs = 0;
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports', reply: (u, o) => { body = JSON.parse(o.payload); return { body: { id: '9' } }; } });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports/9/run?synchronous=true', reply: () => { runs++; return { body: { id: String(runs), status: 'PROCESSING' } }; } });
  env.routes.push({ match: (u) => u.startsWith(API + 'userprofiles/42/reports/9/files?'), reply: (u) => {
    assert.ok(u.includes('sortField=LAST_MODIFIED_TIME') && u.includes('sortOrder=DESCENDING') && u.includes('maxResults=1'));
    return { body: { items: files.slice(-1) } };
  } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/7?alt=media', reply: { body: CM_CSV } });
  const call = `cm360_(Object.assign(parseRow_(['', 'CM360', '42', 'CM', 'YESTERDAY', '', '', '', 'schedule=daily']), {connector:null}))`;
  assert.throws(() => env.run(call), /ASYNC_PENDING/);
  assert.deepStrictEqual(body.criteria.dateRange, { relativeDateRange: 'YESTERDAY' });
  assert.strictEqual(body.schedule.active, true); assert.strictEqual(body.schedule.repeats, 'DAILY'); assert.strictEqual(body.schedule.every, 1);
  assert.ok(body.schedule.startDate && body.schedule.expirationDate && body.schedule.timezone);
  assert.strictEqual(runs, 1);
  files.push({ id: '7', status: 'REPORT_AVAILABLE', dateRange: { startDate: p.from, endDate: p.to } });
  assert.strictEqual(env.run(call).rows.length, 2);
  assert.strictEqual(runs, 1);
});

// ---------- v2.8.1 ----------
test('Задания и профиль CM360 — у каждого пользователя свои (не общий кэш команды)', () => {
  const env = makeEnv(); env.load('Code.gs');
  const API = 'https://dfareporting.googleapis.com/dfareporting/v5/';
  let profile = '42';
  env.routes.push({ match: (u) => u === API + 'userprofiles', reply: () => ({ body: { items: [{ profileId: profile }] } }) });
  env.routes.push({ match: (u) => /userprofiles\/\d+\/reports$/.test(u), reply: { body: { id: '9' } } });
  env.routes.push({ match: (u) => u.includes('/run?synchronous=true'), reply: { body: { id: '5', status: 'PROCESSING' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5', reply: { body: { status: 'PROCESSING' } } });
  const call = `cm360_({account:'', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`;
  assert.throws(() => env.run(call), /ASYNC_PENDING/);
  assert.strictEqual(env.props.user.CM360_PROFILE, '42');
  assert.ok(!('CM360_PROFILE' in env.props.script));                       // общие свойства скрипта не трогаем
  assert.ok(Object.keys(env.props.user).some((k) => k.startsWith('ASYNC_CM360_')));
  assert.ok(!Object.keys(env.props.script).some((k) => k.startsWith('ASYNC_')));
  // другой участник команды (другие свойства пользователя) — свой профиль и своё задание
  const other = {}; env.PropertiesService.getUserProperties = () => ({
    getProperty: (k) => (k in other ? other[k] : null), setProperty: (k, v) => { other[k] = String(v); },
    deleteProperty: (k) => { delete other[k]; }, getKeys: () => Object.keys(other) });
  profile = '77';
  assert.throws(() => env.run(call), /ASYNC_PENDING/);
  assert.strictEqual(other.CM360_PROFILE, '77');
  assert.ok(env.fetchLog.some((f) => f.url === API + 'userprofiles/77/reports'));
});

test('CM360 synchronous: обрыв/5xx — без повтора запуска, файл находится по списку; 4xx — сразу ошибка', () => {
  const env = makeEnv(); env.load('Code.gs');
  const API = 'https://dfareporting.googleapis.com/dfareporting/v5/';
  let runs = 0, mode = 'throw';
  env.routes.push({ match: (u, o) => o.method === 'delete', reply: { body: '' } });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports', reply: { body: { id: '9' } } });
  env.routes.push({ match: (u) => u.endsWith('/run?synchronous=true'), reply: () => {
    runs++;
    if (mode === 'throw') throw new Error('Timeout: ' + API);
    if (mode === '503') return { code: 503, body: { error: { message: 'backend' } } };
    return { code: 400, body: { error: { message: 'Invalid metric: foo' } } };
  } });
  env.routes.push({ match: (u) => u.startsWith(API + 'userprofiles/42/reports/9/files?'), reply: { body: { items: [{ id: '5', status: 'PROCESSING' }] } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5', reply: { body: { status: 'REPORT_AVAILABLE' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5?alt=media', reply: { body: CM_CSV } });
  const call = (m) => `cm360_({account:'42', from:'2026-10-01', to:'2026-10-0${m}', level:'', dims:[], metrics:[], extra:{}})`;
  const t = env.run(call(2));                                                // обрыв соединения при запуске
  assert.strictEqual(t.rows.length, 2); assert.strictEqual(runs, 1);
  mode = '503';
  assert.strictEqual(env.run(call(3)).rows.length, 2); assert.strictEqual(runs, 2);   // 5xx — тоже один запуск, без повторов
  mode = '400';
  assert.throws(() => env.run(call(4)), /CM360: HTTP 400: Invalid metric: foo/);
});

// ---------- v2.9: даты dd-mm-yyyy ----------
test('Ввод дат: дд-мм-гггг, дд.мм.гггг, дд/мм/гггг и ISO; несуществующие и американские — ошибка', () => {
  const env = makeEnv(); env.load('Code.gs');
  ['09-12-2026', '9-12-2026', '09.12.2026', '09/12/2026', '2026-12-09', '2026-12-9'].forEach((x) =>
    assert.strictEqual(env.run(`parseUserDate_('${x}')`), '2026-12-09', x));
  assert.strictEqual(env.run(`parseUserDate_('03-04-2026')`), '2026-04-03');   // всегда день-месяц
  assert.throws(() => env.run(`parseUserDate_('12-25-2026')`), /Такой даты нет/);   // mm-dd не угадываем
  assert.throws(() => env.run(`parseUserDate_('31-02-2026')`), /Такой даты нет/);
  assert.throws(() => env.run(`parseUserDate_('9 дек')`), /дд-мм-гггг/);
});

test('Период: диапазон и одна дата в дд-мм-гггг, открытый диапазон, ячейка-дата; ошибки — в дд-мм-гггг', () => {
  const env = makeEnv(); env.load('Code.gs');
  const r = (x) => JSON.parse(json(env.run(`resolvePeriod_(${x})`)));
  assert.deepStrictEqual(r(`'01-12-2026:09-12-2026'`), { from: '2026-12-01', to: '2026-12-09' });
  assert.deepStrictEqual(r(`'01.12.2026:09.12.2026'`), { from: '2026-12-01', to: '2026-12-09' });
  assert.deepStrictEqual(r(`'2026-12-01:09-12-2026'`), { from: '2026-12-01', to: '2026-12-09' });
  assert.deepStrictEqual(r(`'09-12-2026'`), { from: '2026-12-09', to: '2026-12-09' });
  assert.strictEqual(r(`'01-01-2026:'`).to, iso(-1));                       // открытый — по вчера
  assert.deepStrictEqual(r(`new Date(Date.UTC(2026, 11, 9))`), { from: '2026-12-09', to: '2026-12-09' });
  assert.deepStrictEqual(r(`'LAST_7_DAYS'`), { from: iso(-7), to: iso(-1) });   // ключевые слова — как раньше
  assert.throws(() => env.run(`resolvePeriod_('09-12-2026:01-12-2026')`), /Начало периода позже конца: 09-12-2026 → 01-12-2026/);
  assert.throws(() => env.run(`resolvePeriod_('вчера')`), /Не понял период/);
});

test('Даты на листе — в формате дд-мм-гггг (значения остаются датами), date_format строки и mode=replace', () => {
  const { env, cfg } = ga4Env();
  setGa4(env, 1);
  cfg.data[1] = [true, 'GA4', '1', 'GA4', new Date(Date.UTC(2026, 9, 5)), '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  env.run('refreshAll()');
  const sh = env.sheets.GA4;
  assert.ok(/^✅ OK  05-10-2026 → 05-10-2026/.test(cfg.data[1][9]), cfg.data[1][9]);   // период из ячейки-даты, статус в дд-мм-гггг
  assert.strictEqual(sh.fmt[1], 'dd-mm-yyyy');
  assert.ok(isDate(sh.data[1][0]));                                          // на листе — дата, не текст
  cfg.data[1][8] = 'date_format=yyyy-mm-dd';
  env.run('refreshAll()');
  assert.strictEqual(sh.fmt[1], 'yyyy-mm-dd');
  assert.ok(/^✅ OK  2026-10-05 → 2026-10-05/.test(cfg.data[1][9]), cfg.data[1][9]);
  // date_format служебный — в API не уходит; неверный — понятная ошибка
  const c = env.run(`parseRow_(['', 'META', 'act_1', 'M', 'LAST_7_DAYS', '', '', '', 'date_format=dd.mm.yyyy; limit=10'])`);
  assert.deepStrictEqual(JSON.parse(json(c.extra)), { limit: '10' }); assert.strictEqual(c.dateFormat, 'dd.mm.yyyy');
  assert.throws(() => env.run(`parseRow_(['', 'META', 'act_1', 'M', 'LAST_7_DAYS', '', '', '', 'date_format=<b>'])`), /date_format=/);
  // mode=replace: история не копится, но дата всё равно в нужном формате
  env.run(`writeTable_('R', {headers:['date','x'], rows:[['2026-10-01',1]]}, {from:'2026-10-01',to:'2026-10-01'}, {mode:'replace'})`);
  assert.strictEqual(env.sheets.R.fmt[1], 'dd-mm-yyyy');
});

test('Google Ads: колонка segments.date — в формате дд-мм-гггг', () => {
  const env = makeEnv();
  env.SpreadsheetApp.openByUrl = () => env.SpreadsheetApp.getActive(); env.Logger = { log() {} };
  env.AdsApp = { search: () => { const rows = [{ segments: { date: iso(-1) }, metrics: { clicks: '1' } }]; let i = 0; return { hasNext: () => i < rows.length, next: () => rows[i++] }; } };
  env.load('GoogleAds.js');
  env.run(`REPORTS.length = 0; REPORTS.push({sheet:'Ads', query:'SELECT segments.date, metrics.clicks FROM campaign WHERE {DATES}', days: 1}); main();`);
  assert.strictEqual(env.sheets.Ads.fmt[1], 'dd-mm-yyyy');
});

// ---------- v2.10: перевод в базовую валюту ----------
function ratesSheet(env, rows) {
  const sh = env.sheets['Курсы'] = new Sheet('Курсы');
  sh.data = [['Дата', 'Валюта', 'За 1 USD']].concat(rows);
  return sh;
}

test('Денежные колонки определяются по имени; доли, коэффициенты и ID — нет', () => {
  const env = makeEnv(); env.load('Code.gs');
  ['spend', 'cpc', 'cpm', 'Cost', 'AvgCpc', 'totalRevenue', 'media_cost_advertiser_currency', 'mediaCost', 'cost_per_conversion',
    'action_values:purchase', 'metrics.cost', 'revenue', 'ecpi', 'CostPerConversion'].forEach((h) => assert.ok(env.run(`isMoneyField_(${json(h)})`), h));
  ['clicks', 'impressions', 'ctr', 'Ctr', 'purchase_roas', 'conversion_rate', 'campaign_id', 'actions:purchase', 'sessions', 'date'].forEach((h) =>
    assert.ok(!env.run(`isMoneyField_(${json(h)})`), h));
});

test('Курс по дате строки: последний курс с датой ≤ дня, иначе курс без даты; ошибки и «#N/A» формулы', () => {
  const env = makeEnv(); env.load('Code.gs');
  ratesSheet(env, [['', 'KZT', 500], [new Date(Date.UTC(2026, 9, 2)), 'kzt', 450], ['05-10-2026', 'KZT', '460,5'], ['', 'RUB', '#N/A'], ['', '', '']]);
  const t = env.run(`convertCurrency_({headers:['date','campaign_name','spend','cpc','clicks','ctr'], rows:[
    ['2026-10-01','A',1000,10,5,0.1], ['2026-10-03','B',900,9,5,0.1], ['2026-10-06','C',921,'',5,0.1]]},
    {fx:{from:'KZT', rate:0, columns:[]}, to:'2026-10-06'})`);
  assert.deepStrictEqual(JSON.parse(json(t.headers)), ['date', 'campaign_name', 'spend', 'cpc', 'clicks', 'ctr', 'fx_currency', 'fx_rate']);
  assert.deepStrictEqual(JSON.parse(json(t.rows)), [
    ['2026-10-01', 'A', 2, 0.02, 5, 0.1, 'KZT', 500],                       // до первого датированного курса — курс без даты
    ['2026-10-03', 'B', 2, 0.02, 5, 0.1, 'KZT', 450],
    ['2026-10-06', 'C', 2, '', 5, 0.1, 'KZT', 460.5]]);                     // запятая в курсе, пустая сумма не трогается
  assert.throws(() => env.run(`convertCurrency_({headers:['date','spend'], rows:[['2026-10-01',1]]}, {fx:{from:'RUB', rate:0, columns:[]}, to:'2026-10-01'})`),
    /Нет курса RUB → USD на 01-10-2026/);                                     // «#N/A» не считается курсом
  // базовая валюта и fx_rate
  const same = env.run(`convertCurrency_({headers:['spend'], rows:[[5]]}, {fx:{from:'USD', rate:0, columns:[]}, to:'2026-10-01'})`);
  assert.deepStrictEqual(JSON.parse(json(same.rows)), [[5]]);
  const fixed = env.run(`convertCurrency_({headers:['Cost','Clicks'], rows:[[940,3]]}, {fx:{from:'KZT', rate:470, columns:[]}, to:'2026-10-01'})`);
  assert.deepStrictEqual(JSON.parse(json(fixed.rows)), [[2, 3, 'KZT', 470]]);
  // fx_columns и отчёт без денежных колонок
  const cols = env.run(`convertCurrency_({headers:['budget_left','x'], rows:[[940,940]]}, {fx:{from:'KZT', rate:470, columns:['x']}, to:'2026-10-01'})`);
  assert.deepStrictEqual(JSON.parse(json(cols.rows)), [[940, 2, 'KZT', 470]]);
  assert.throws(() => env.run(`convertCurrency_({headers:['a'], rows:[[1]]}, {fx:{from:'KZT', rate:470, columns:['b']}, to:'2026-10-01'})`), /в отчёте нет колонки «b»/);
  const none = env.run(`convertCurrency_({headers:['clicks'], rows:[[1]]}, {fx:{from:'KZT', rate:470, columns:[]}, to:'2026-10-01'})`);
  assert.ok(/нет денежных колонок/.test(none.warning));
});

test('fx_* — служебные параметры: не уходят в API, проверяются; без листа «Курсы» — подсказка', () => {
  const env = makeEnv(); env.load('Code.gs');
  const c = env.run(`parseRow_(['', 'APPSFLYER', 'id1', '', 'LAST_7_DAYS', '', '', '', 'fx_from=kzt; fx_columns=cost, revenue; currency=preferred'])`);
  assert.deepStrictEqual(JSON.parse(json(c.extra)), { currency: 'preferred' });   // параметр AppsFlyer currency не путается с нашим
  assert.deepStrictEqual(JSON.parse(json(c.fx)), { from: 'KZT', rate: 0, columns: ['cost', 'revenue'] });
  assert.throws(() => env.run(`parseRow_(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', 'fx_from=тенге'])`), /код валюты из 3 букв/);
  assert.throws(() => env.run(`parseRow_(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', 'fx_from=KZT; fx_rate=0'])`), /fx_rate=0/);
  assert.throws(() => env.run(`parseRow_(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', 'fx_rate=470'])`), /без fx_from/);
  assert.throws(() => env.run(`convertCurrency_({headers:['spend'], rows:[[1]]}, {fx:{from:'KZT', rate:0, columns:[]}, to:'2026-10-01'})`), /Нет листа «Курсы»/);
  assert.throws(() => env.run(`writeTable_('Курсы', {headers:['a'], rows:[[1]]}, {from:'x',to:'y'}, {mode:''})`), /Нельзя писать данные в лист «Курсы»/);
});

test('Прогон: суммы GA4 в тенге переводятся в USD, колонки fx_currency/fx_rate на листе; меню создаёт лист курсов', () => {
  const { env, cfg } = ga4Env();
  env.run('setupRatesSheet()');
  const rs = env.sheets['Курсы'];
  assert.deepStrictEqual(rs.data[0].slice(0, 3), ['Дата', 'Валюта', 'За 1 USD']);
  assert.ok(/fx_from=KZT/.test(rs.data[0][4]));                              // подсказка рядом с таблицей
  assert.strictEqual(rs.data[1][2], '=GOOGLEFINANCE("CURRENCY:USDKZT")');
  rs.data[1][2] = 500; rs.data[2][2] = 90;                                    // так Sheets отдаёт вычисленную формулу
  env.AnalyticsData.Properties.runReport = (req) => ({ rows: [{ dimensionValues: [{ value: req.dateRanges[0].endDate.replace(/-/g, '') }], metricValues: [{ value: '7' }, { value: '25000' }] }], rowCount: 1 });
  cfg.data[1] = [true, 'GA4', '1', 'GA4', 'YESTERDAY', '', 'date', 'sessions,totalRevenue', 'fx_from=KZT', '', '', ''];
  env.run('refreshAll()');
  const sh = env.sheets.GA4;
  assert.ok(/^✅ OK/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.deepStrictEqual(sh.data[0], ['date', 'sessions', 'totalRevenue', 'fx_currency', 'fx_rate']);
  assert.deepStrictEqual(sh.data[1].slice(1), [7, 50, 'KZT', 500]);         // сессии как есть, выручка 25000 ₸ → 50 $
});

test('Google Ads: BASE_CURRENCY — валюта кабинета сама, курс по дате, суммы переведены, клики нет', () => {
  const env = makeEnv();
  env.SpreadsheetApp.openByUrl = () => env.SpreadsheetApp.getActive(); env.Logger = { log() {} };
  ratesSheet(env, [['', 'KZT', 500], ['03-10-2026', 'KZT', 400]]);
  let cur = 'KZT';
  env.AdsApp = {
    currentAccount: () => ({ getCurrencyCode: () => cur }),
    search: () => {
      const rows = ['2026-10-02', '2026-10-03'].map((d) => ({ segments: { date: d }, metrics: { clicks: '10', costMicros: '2000000000', conversionsValue: 4000 } }));
      let i = 0; return { hasNext: () => i < rows.length, next: () => rows[i++] };
    }
  };
  const src = fs.readFileSync(path.join(ROOT, 'GoogleAds.js'), 'utf8').replace("const BASE_CURRENCY = '';", "const BASE_CURRENCY = 'USD';");
  vm.runInContext(src, vm.createContext(env));
  vm.runInContext(`REPORTS.length = 0; REPORTS.push({sheet:'Ads', query:'SELECT segments.date, metrics.clicks, metrics.cost_micros, metrics.conversions_value FROM campaign'}); main();`, env);
  const sh = env.sheets.Ads;
  assert.deepStrictEqual(sh.data[0], ['segments.date', 'metrics.clicks', 'metrics.cost', 'metrics.conversions_value', 'fx_currency', 'fx_rate']);
  assert.deepStrictEqual(sh.data.slice(1).map((r) => r.slice(1)), [[10, 4, 8, 'KZT', 500], [10, 5, 10, 'KZT', 400]]);
  cur = 'USD';                                                               // кабинет в USD — курс 1
  vm.runInContext(`RATES_CACHE = null; main();`, env);
  assert.deepStrictEqual(sh.data[1].slice(1), [10, 2000, 4000, 'USD', 1]);
});

// ---------- v2.11: валюта кабинета из API ----------
test('fx_from=auto: валюта Meta, TikTok и Директа из API, кэш на 7 дней, у.е. и ошибки Директа', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.props.script.META_TOKEN = 'M'; env.props.script.TIKTOK_TOKEN = 'T'; env.props.script.YANDEX_TOKEN = 'Y';
  ratesSheet(env, [['', 'KZT', 500], ['', 'EUR', 0.5], ['', 'RUB', 100]]);
  let directCur = 'RUB';
  env.routes.push({ match: (u) => u.includes('graph.facebook.com') && u.includes('fields=currency'), reply: { body: { currency: 'KZT', id: 'act_1' } } });
  env.routes.push({ match: (u) => u.includes('/advertiser/info/'), reply: { body: { code: 0, data: { list: [{ currency: 'EUR' }] } } } });
  env.routes.push({ match: (u) => u === 'https://api.direct.yandex.com/json/v5/clients', reply: () => (directCur === 'ERR'
    ? { body: { error: { error_code: 53, error_string: 'Authorization error', error_detail: 'token' } } }
    : { body: { result: { Clients: [{ Currency: directCur }] } } }) });
  const conv = (src, acc) => JSON.parse(json(env.run(`convertCurrency_({headers:['date','spend'], rows:[['2026-10-01',1000]]}, {source:'${src}', account:'${acc}', fx:{from:'AUTO', rate:0, columns:[]}, to:'2026-10-01'})`).rows[0]));
  assert.deepStrictEqual(conv('META', '1'), ['2026-10-01', 2, 'KZT', 500]);
  assert.deepStrictEqual(conv('TIKTOK', '777'), ['2026-10-01', 2000, 'EUR', 0.5]);
  const tt = new URL(env.fetchLog.find((f) => f.url.includes('/advertiser/info/')).url).searchParams;
  assert.strictEqual(tt.get('advertiser_ids'), '["777"]'); assert.strictEqual(tt.get('fields'), '["currency"]');
  assert.deepStrictEqual(conv('YANDEX_DIRECT', 'client-login'), ['2026-10-01', 10, 'RUB', 100]);
  const dr = env.fetchLog.find((f) => f.url.endsWith('/json/v5/clients'));
  assert.strictEqual(dr.opts.headers['Client-Login'], 'client-login');
  assert.deepStrictEqual(JSON.parse(dr.opts.payload), { method: 'get', params: { FieldNames: ['Currency'] } });
  // повторно — из кэша, без запроса к API
  const n = env.fetchLog.length; conv('META', '1'); assert.strictEqual(env.fetchLog.length, n);
  directCur = 'YND_FIXED';
  assert.throws(() => conv('YANDEX_DIRECT', 'old'), /условных единицах/);
  directCur = 'ERR';
  assert.throws(() => conv('YANDEX_DIRECT', 'bad'), /Директ: Authorization error: token \(код 53\)/);
  // кабинет уже в USD — без перевода и без колонок fx
  env.routes.unshift({ match: (u) => u.includes('act_2?fields=currency'), reply: { body: { currency: 'USD' } } });
  assert.deepStrictEqual(JSON.parse(json(env.run(`convertCurrency_({headers:['spend'], rows:[[5]]}, {source:'META', account:'2', fx:{from:'AUTO', rate:0, columns:[]}, to:'2026-10-01'})`).headers)), ['spend']);
});

test('AUTO_FX: строки Meta/TikTok/Директа переводятся без fx_from; fx_from=none отключает; auto не для всех источников', () => {
  const env = makeEnv();
  env.run(fs.readFileSync(path.join(ROOT, 'Code.gs'), 'utf8').replace('const AUTO_FX = false;', 'const AUTO_FX = true;'));
  const fx = (row) => JSON.parse(json(env.run(`parseRow_(${json(row)}).fx`)));
  assert.strictEqual(fx(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', '']).from, 'AUTO');
  assert.strictEqual(fx(['', 'YANDEX_DIRECT', '', '', 'LAST_7_DAYS', '', '', '', '']).from, 'AUTO');
  assert.strictEqual(fx(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', 'fx_from=none']).from, '');
  assert.strictEqual(fx(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', 'fx_from=EUR']).from, 'EUR');
  assert.strictEqual(fx(['', 'GA4', '1', '', 'LAST_7_DAYS', '', '', '', '']).from, '');     // GA4 сам не переводится
  assert.throws(() => env.run(`parseRow_(['', 'GA4', '1', '', 'LAST_7_DAYS', '', '', '', 'fx_from=auto'])`), /умею узнавать у META, TIKTOK, YANDEX_DIRECT/);
  // по умолчанию (AUTO_FX = false) — без fx_from ничего не переводится
  const plain = makeEnv(); plain.load('Code.gs');
  assert.strictEqual(JSON.parse(json(plain.run(`parseRow_(['', 'META', 'act_1', '', 'LAST_7_DAYS', '', '', '', '']).fx`))).from, '');
});

// ---------- v2.12: расчётные метрики calc=… ----------
test('calc: формулы с приоритетом, скобками, унарным минусом, [имена со скобками], «50,5», деление на ноль — пусто', () => {
  const env = makeEnv(); env.load('Code.gs');
  const calc = (headers, rows, src) => JSON.parse(json(env.run(`applyCalc_(${json({ headers, rows })}, parseCalc_(${json(src)}))`)));
  const t = calc(['date', 'spend', 'clicks', 'revenue', 'Media Cost (Advertiser Currency)', 'actions:purchase'],
    [['2026-12-09', 100, 10, 300, 40, 4], ['2026-12-10', 0, 0, 0, 0, 0], ['2026-12-11', '50,5', 5, '', 10, 2]],
    'cpc=spend/clicks, roas=revenue/spend, cpa=spend/actions:purchase, mix=(spend+[Media Cost (Advertiser Currency)])*2-clicks/2, neg=-spend+1, margin=roas-1');
  assert.deepStrictEqual(t.headers.slice(6), ['cpc', 'roas', 'cpa', 'mix', 'neg', 'margin']);
  assert.deepStrictEqual(t.rows[0].slice(6), [10, 3, 25, 275, -99, 2]);
  assert.deepStrictEqual(t.rows[1].slice(6), ['', '', '', 0, 1, '']);       // 0/0 — пустая ячейка, а не ложный 0
  assert.deepStrictEqual(t.rows[2].slice(6), [10.1, 0, 25.25, 118.5, -49.5, -1]);
});

test('calc: код в формуле не исполняется; неизвестные колонки и ошибки синтаксиса — понятные сообщения', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.run(`var LEAK = 'секрет'`);
  const bad = (src, re) => assert.throws(() => env.run(`applyCalc_({headers:['spend','clicks'], rows:[[1,2]]}, parseCalc_(${json(src)}))`), re, src);
  bad('x=LEAK.length', /нет колонки «LEAK.length»/);
  bad('x=PropertiesService.getScriptProperties()', /лишнее «\(»/);
  bad('x=spend; UrlFetchApp.fetch(1)', /в отчёте нет колонки|не понял/);
  bad("x=this['constructor']", /лишнее|не понял|нет колонки/);
  bad('x=(spend/clicks', /не хватает «\)»/);
  bad('x=spend clicks', /лишнее «clicks»/);
  bad('x=', /обрывается|пустая/);
  bad('x spend/clicks', /имя=формула/);
  bad('spend=spend*2', /уже есть в отчёте/);
  bad('x=cpc*2, cpc=spend/clicks', /нет колонки «cpc»/);                    // ссылаться можно только на метрики левее
});

test('calc: служебный параметр (в API не уходит), считается после перевода валюты, повторный прогон не дублирует колонку', () => {
  const { env, cfg } = ga4Env();
  ratesSheet(env, [['', 'KZT', 500]]);
  env.AnalyticsData.Properties.runReport = (req) => ({ rows: [{ dimensionValues: [{ value: req.dateRanges[0].endDate.replace(/-/g, '') }], metricValues: [{ value: '10' }, { value: '25000' }] }], rowCount: 1 });
  cfg.data[1] = [true, 'GA4', '1', 'GA4', 'YESTERDAY', '', 'date', 'sessions,totalRevenue', 'fx_from=KZT; calc=rps=totalRevenue/sessions', '', '', ''];
  const c = env.run(`parseRow_(${json(cfg.data[1])})`);
  assert.deepStrictEqual(JSON.parse(json(c.extra)), {});
  env.run('refreshAll()'); env.run('refreshAll()');
  const sh = env.sheets.GA4;
  assert.deepStrictEqual(sh.data[0], ['date', 'sessions', 'totalRevenue', 'fx_currency', 'fx_rate', 'rps']);
  assert.deepStrictEqual(sh.data[1].slice(1), [10, 50, 'KZT', 500, 5]);    // выручка уже в USD: 50 $ / 10 сессий
  assert.strictEqual(sh.getLastRow(), 2);
});

// ---------- v2.13: команда — личные и общие доступы ----------
function teamEnv() {
  const env = makeEnv(); env.load('Code.gs');
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты');
  cfg.data[0] = ['Вкл'];
  const auth = [];
  env.routes.push({ match: (u) => u.includes('graph.facebook.com') && u.includes('/insights'), reply: (u, o) => { auth.push(o.headers.Authorization); return { body: { data: [{ date_start: iso(-1), spend: '5' }] } }; } });
  env.props.script.META_TOKEN = 'SHARED';                                      // общий токен команды
  return { env, cfg, auth };
}
const metaRow = (sheet, owner) => [true, 'META', 'act_1', sheet, 'YESTERDAY', 'campaign', '', 'spend', '', '', '', '', owner];

test('Команда: личная строка выполняется только у владельца и с его токеном; общая — только с общим', () => {
  const { env, cfg, auth } = teamEnv();
  cfg.data[1] = metaRow('Общая', '');
  cfg.data[2] = metaRow('Анна', 'anna@example.com');
  env.asUser('anna@example.com'); env.props.user.META_TOKEN = 'ANNA';       // личный токен Анны
  env.asUser('owner@example.com'); env.props.user.META_TOKEN = 'OWNER';     // у владельца тоже есть личный — в общей строке не используется
  env.run('refreshAll()');
  assert.deepStrictEqual(auth, ['Bearer SHARED']);                           // строку Анны владелец не трогает
  assert.ok(/^✅ OK/.test(cfg.data[1][9]) && cfg.data[2][9] === '');
  env.asUser('anna@example.com');
  env.run('refreshAll()');                                                   // вручную: общие + свои
  assert.deepStrictEqual(auth.slice(1), ['Bearer SHARED', 'Bearer ANNA']);
  assert.ok(/^✅ OK/.test(cfg.data[2][9]));
  // нет личного токена — берётся общий; нет ни того, ни другого — понятная ошибка
  delete env.props.user.META_TOKEN; env.run('refreshAll()');
  assert.strictEqual(auth[auth.length - 1], 'Bearer SHARED');
  delete env.props.script.META_TOKEN; env.run('refreshAll()');
  assert.ok(/ни личный, ни общий/.test(cfg.data[2][9]), cfg.data[2][9]);
  // чужую личную строку вручную не обновить
  env.asUser('owner@example.com');
  env.SpreadsheetApp.getActiveSheet = () => ({ getName: () => 'Отчёты', getActiveCell: () => ({ getRow: () => 3 }) });
  assert.throws(() => env.run('refreshSelected()'), /личная строка anna@example.com/);
});

test('Команда: личные токены и входы OAuth видит только их владелец', () => {
  const { env } = teamEnv();
  env.asUser('anna@example.com');
  env.ui.answers.push('1', '1', 'ANNA_TOKEN');                               // 1 — только для меня, 1 = META_TOKEN
  env.run('setTokens()');
  assert.strictEqual(env.props.user.META_TOKEN, 'ANNA_TOKEN');
  assert.strictEqual(env.props.script.META_TOKEN, 'SHARED');                 // общий не тронут
  env.asUser('owner@example.com');
  assert.strictEqual(env.props.user.META_TOKEN, undefined);                  // другой участник его не видит
  // OAuth: вход «для себя» сохраняется в свойствах того, кто вошёл
  setApp(env, 'yandex', 'yid', 'ysecret12345');
  env.asUser('anna@example.com');
  env.routes.push({ match: (u) => u.includes('oauth.yandex.ru/token'), reply: { body: { access_token: 'YA_ANNA', refresh_token: 'R', expires_in: 3e7 } } });
  env.run(`oauthCallback({parameter:{provider:'yandex', scope:'personal', code:'C1'}})`);
  assert.strictEqual(JSON.parse(env.props.user.OAUTH_YANDEX).accessToken, 'YA_ANNA');
  assert.ok(!('OAUTH_YANDEX' in env.props.script));
  env.run('oauthShowStatus()');
  assert.ok(/лично вы: ✓/.test(env.ui.alerts[env.ui.alerts.length - 1]));
});

test('Команда: общие строки по расписанию запускает один участник; у остальных — только свои', () => {
  const { env, cfg, auth } = teamEnv();
  cfg.data[1] = metaRow('Общая', '');
  cfg.data[2] = metaRow('Анна', 'anna@example.com');
  env.asUser('anna@example.com'); env.props.user.META_TOKEN = 'ANNA';
  env.ui.answers.push('6'); env.run('enableDailyTrigger()');               // Анна включила первой — общие строки её
  assert.strictEqual(env.props.script.SHARED_RUNNER, 'anna@example.com');
  env.asUser('owner@example.com');
  env.ui.answers.push('7'); env.run('enableDailyTrigger()');
  assert.strictEqual(env.props.script.SHARED_RUNNER, 'anna@example.com');
  assert.ok(/Общие строки запускает anna@example.com/.test(env.ui.alerts[env.ui.alerts.length - 1]));
  env.run(`refreshAll({triggerUid: 't-owner'})`);                            // автообновление владельца
  assert.deepStrictEqual(auth, []);                                          // ни общих, ни чужих
  env.asUser('anna@example.com');
  env.run(`refreshAll({triggerUid: 't-anna'})`);
  assert.deepStrictEqual(auth, ['Bearer SHARED', 'Bearer ANNA']);
  env.run('disableTriggers()');                                              // Анна выключила — общие строки освободились
  assert.ok(!('SHARED_RUNNER' in env.props.script));
});

test('Команда: автообновление при занятом замке не пропадает, а повторяется; назначение строк; email в манифесте', () => {
  const { env, cfg } = teamEnv();
  cfg.data[1] = metaRow('Общая', ''); cfg.data[2] = metaRow('Б', ''); cfg.data[3] = metaRow('В', '');
  env.LockService = { getScriptLock: () => ({ tryLock: () => false, releaseLock() {} }) };
  env.run(`refreshAll({triggerUid: 't'})`);
  assert.strictEqual(env.props.user.RESUME_ROW, '2');
  assert.deepStrictEqual(env.triggers.map((t) => t.getHandlerFunction()), ['continueRefresh']);
  env.triggers.length = 0; env.run('continueRefresh()');                    // всё ещё занято — пробует снова
  assert.deepStrictEqual(env.triggers.map((t) => t.getHandlerFunction()), ['continueRefresh']);
  // меню «Команда»: назначить выделенные строки себе / сделать общими
  env.SpreadsheetApp.getActiveSheet = () => ({ getName: () => 'Отчёты', getActiveRange: () => ({ getRow: () => 2, getNumRows: () => 2 }) });
  env.run('assignRowsToMe()');
  assert.deepStrictEqual([cfg.data[1][12], cfg.data[2][12], cfg.data[3] && cfg.data[3][12]], ['owner@example.com', 'owner@example.com', '']);
  env.run('makeRowsShared()');
  assert.deepStrictEqual([cfg.data[1][12], cfg.data[2][12]], ['', '']);
  const m = JSON.parse(fs.readFileSync(path.join(ROOT, 'appsscript.json'), 'utf8'));
  assert.ok(m.oauthScopes.includes('https://www.googleapis.com/auth/userinfo.email'));
});

// ---------- v2.14: email-рассылка ----------
function mailEnv() {
  const env = makeEnv(); env.load('Code.gs');
  env.MailApp = { sent: [], quota: 100, sendEmail(o) { this.sent.push(o); }, getRemainingDailyQuota() { return this.quota; } };
  env.userEmail = 'me@x.com';
  env.run(`writeTable_('Data', {headers:['date','spend','campaign_name'], rows:[['2026-12-08', 10.5, 'A; B'], ['2026-12-09', 3, '=HYPERLINK("http://x")']]}, {from:'2026-12-08', to:'2026-12-09'}, {mode:''})`);
  env.run('setupEmailSheet()');
  env.sheets['Рассылка'].data[1] = [true, 'Data', 'a@x.com, b@x.com', 'DAILY', '', '', '', ''];
  return env;
}

test('Рассылка DAILY: письмо с CSV (BOM, «;», дробь с запятой, даты дд-мм-гггг, защита от CSV-инъекции), повтора в тот же день нет', () => {
  const env = mailEnv();
  assert.deepStrictEqual(env.sheets['Рассылка'].data[0], JSON.parse(json(env.run('EMAIL_HEADERS'))));
  env.run('RUN_ID = "r1"; sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 1);
  const m = env.MailApp.sent[0];
  assert.strictEqual(m.to, 'a@x.com,b@x.com');
  assert.ok(m.subject.includes('Data') && m.subject.includes(env.run(`showDate_(Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd'))`)));
  const csv = m.attachments[0].data;
  assert.ok(csv.startsWith('﻿'));
  const lines = csv.slice(1).split('\r\n');
  assert.deepStrictEqual(lines[0], 'date;spend;campaign_name');
  assert.deepStrictEqual(lines[1], '08-12-2026;10,5;"A; B"');                // дата как в DATE_FORMAT (не минуты!), дробь с запятой
  assert.deepStrictEqual(lines[2], '09-12-2026;3;"\'=HYPERLINK(""http://x"")"');   // формула не выполнится в Excel
  assert.ok(/^✅ отправлено/.test(env.sheets['Рассылка'].data[1][6]));
  env.run('sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 1);
});

test('Рассылка: общую не дублирует другой участник; личная — только у владельца; авто — только SHARED_RUNNER', () => {
  const env = mailEnv();
  env.run('RUN_ID = "r1"; sendEmails_(false)');
  env.asUser('other@x.com');
  env.run('RUN_ID = "r2"; sendEmails_(false)');                               // другой участник жмёт «Отправить сейчас»
  assert.strictEqual(env.MailApp.sent.length, 1);                            // отметка общей рассылки — общая
  env.sheets['Рассылка'].data[1] = [true, 'Data', 'c@x.com', 'DAILY', '', 'me@x.com', '', ''];
  env.run('sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 1);                            // чужая личная — не шлём
  env.asUser('me@x.com');
  env.run('sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 2);
  env.sheets['Рассылка'].data[1] = [true, 'Data', 'd@x.com', 'DAILY', '', '', '', ''];
  env.props.script.SHARED_RUNNER = 'other@x.com';
  env.run('sendEmails_(true)');
  assert.strictEqual(env.MailApp.sent.length, 2);
  env.props.script.SHARED_RUNNER = 'me@x.com';
  env.run('sendEmails_(true)');
  assert.strictEqual(env.MailApp.sent.length, 3);
});

test('Рассылка EVERY_RUN — раз в прогон; WEEKLY — не раньше 7 дней; смена частоты и порядка строк не шлёт повторно', () => {
  const env = mailEnv();
  env.sheets['Рассылка'].data[1][3] = 'EVERY_RUN';
  env.run('RUN_ID = "r1"; sendEmails_(false)'); env.run('sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 1);
  env.run('RUN_ID = "r2"; sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 2);
  env.sheets['Рассылка'].data[1][3] = 'WEEKLY';
  env.run('RUN_ID = "r3"; sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 2);                            // сегодня уже отправляли
  env.sheets['Рассылка'].data[3] = env.sheets['Рассылка'].data[1]; env.sheets['Рассылка'].data[1] = [false, '', '', '', '', '', '', ''];
  env.run('sendEmails_(false)');
  assert.strictEqual(env.MailApp.sent.length, 2);                            // строку передвинули — это та же рассылка
});

test('Рассылка: плохой email, служебный лист, квота, лимит получателей — ❌ и сводка ошибок; рассылка в конце прогона', () => {
  const env = mailEnv();
  const st = () => env.sheets['Рассылка'].data[1][6];
  env.sheets['Рассылка'].data[1][2] = 'не-email'; env.run('sendEmails_(false)');
  assert.ok(/^❌ Неверный email/.test(st()));
  env.sheets['Рассылка'].data[1][2] = Array.from({ length: 11 }, (_, i) => 'u' + i + '@x.com').join(','); env.run('sendEmails_(false)');
  assert.ok(/Больше 10 получателей/.test(st()));
  env.sheets['Рассылка'].data[1][2] = 'a@x.com';
  env.sheets['Рассылка'].data[1][1] = 'Отчёты'; env.run('sendEmails_(false)');
  assert.ok(/не служебный/.test(st()));
  env.sheets['Рассылка'].data[1][1] = 'Data'; env.MailApp.quota = 0; env.run('sendEmails_(false)');
  assert.ok(/Квота/.test(st()));
  assert.strictEqual(env.MailApp.sent.length, 0);
  assert.ok(env.props.user.RUN_ERRORS);
  assert.throws(() => env.run(`writeTable_('Рассылка', {headers:['a'], rows:[[1]]}, {from:'x',to:'y'}, {mode:''})`), /Нельзя писать/);
  // конец обычного прогона → письмо уходит
  env.MailApp.quota = 100;
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты'); cfg.data[0] = ['Вкл'];
  env.run('refreshAll()');
  assert.strictEqual(env.MailApp.sent.length, 1);
  const mf = JSON.parse(fs.readFileSync(path.join(ROOT, 'appsscript.json'), 'utf8'));
  assert.ok(mf.oauthScopes.includes('https://www.googleapis.com/auth/script.send_mail'));
});

// ---------- v2.15: сравнение периодов ----------
function cmpEnv() {
  const env = makeEnv(); env.load('Code.gs');
  env.run(`writeTable_('Data', {headers:['date','campaign_name','spend','clicks','ctr','fx_rate'], rows:[
    ['2026-11-05','A',100,10,0.1,500],['2026-11-06','B',50,5,0.1,500]]}, {from:'2026-11-01',to:'2026-11-30'}, {mode:''})`);
  env.run(`writeTable_('Data', {headers:['date','campaign_name','spend','clicks','ctr','fx_rate'], rows:[
    ['2026-12-05','A',150,15,0.1,500],['2026-12-06','C',30,3,0.1,500]]}, {from:'2026-12-01',to:'2026-12-31'}, {mode:''})`);
  env.run('setupCompareSheet()');
  env.sheets['Сравнение'].data[1] = [true, 'Data', '01-12-2026:31-12-2026', 'MOM', 'campaign_name', 'spend,clicks', 'Cmp', '', '', ''];
  return env;
}

test('Сравнение MOM: суммы, дельты, pct; союз ключей (−100% и пусто); сортировка', () => {
  const env = cmpEnv();
  env.run('buildComparisons_()');
  const t = env.sheets.Cmp;
  assert.deepStrictEqual(t.data[0], ['campaign_name', 'spend', 'spend_prev', 'spend_delta', 'spend_delta_pct', 'clicks', 'clicks_prev', 'clicks_delta', 'clicks_delta_pct']);
  assert.deepStrictEqual(t.data[1].slice(0, 5), ['A', 150, 100, 50, 50]);
  assert.deepStrictEqual(t.data[2].slice(0, 5), ['C', 30, 0, 30, '']);     // новая кампания: prev=0 → pct пусто
  assert.deepStrictEqual(t.data[3].slice(0, 5), ['B', 0, 50, -50, -100]);  // остановленная: −100%
  assert.ok(/^✅ 01-12-2026–31-12-2026 vs 01-11-2026–30-11-2026/.test(env.sheets['Сравнение'].data[1][7]));
});

test('shiftMonths_: прижатие к концу месяца, високосный, обычный сдвиг', () => {
  const env = makeEnv(); env.load('Code.gs');
  assert.strictEqual(env.run(`shiftMonths_('2026-03-31', -1)`), '2026-02-28');
  assert.strictEqual(env.run(`shiftMonths_('2024-02-29', -12)`), '2023-02-28');
  assert.strictEqual(env.run(`shiftMonths_('2026-12-09', -1)`), '2026-11-09');
  assert.strictEqual(env.run(`shiftMonths_('2026-01-15', -3)`), '2025-10-15');
  const w = JSON.parse(json(env.run(`compareWindow_('2026-12-01','2026-12-31','PREV')`)));
  assert.deepStrictEqual(w, { from: '2026-10-31', to: '2026-11-30' });   // та же длина, непосредственно перед
});

test('Авто-метрики: ctr и fx_rate исключены, ID и дата исключены; textAll-строки суммируются', () => {
  const env = cmpEnv();
  env.sheets['Сравнение'].data[1][5] = '';   // авто
  env.run('buildComparisons_()');
  const h = env.sheets.Cmp.data[0];
  assert.ok(h.includes('spend') && h.includes('clicks'));
  assert.ok(!h.some(x => /ctr|fx_rate/.test(x)));
  env.run(`writeTable_('T', {headers:['date','g','v'], rows:[['2026-12-01','x','7'],['2026-11-01','x','3']], textAll:true}, {from:'2026-11-01',to:'2026-12-31'}, {mode:'replace'})`);
  env.sheets['Сравнение'].data[1] = [true, 'T', '01-12-2026:31-12-2026', 'MOM', 'g', '', 'Cmp2', '', '', ''];
  env.run('buildComparisons_()');
  assert.deepStrictEqual(env.sheets.Cmp2.data[1].slice(0, 4), ['x', 7, 3, 4]);
});

test('Сравнение: результат=источник, дубль цели, служебный лист — ❌; история не тронута', () => {
  const env = cmpEnv();
  env.sheets['Сравнение'].data[1][6] = 'Data';
  env.run('buildComparisons_()');
  assert.ok(/источник данных/.test(env.sheets['Сравнение'].data[1][7]));
  assert.strictEqual(env.sheets.Data.data.length, 5);   // история цела
  env.sheets['Сравнение'].data[1][6] = 'Cmp';
  env.sheets['Сравнение'].data[2] = [true, 'Data', 'LAST_7_DAYS', 'PREV', '', 'spend', 'Cmp', '', '', ''];
  env.run('buildComparisons_()');
  assert.ok(/уже пишет строка/.test(env.sheets['Сравнение'].data[2][7]));
  assert.throws(() => env.run(`writeTable_('Сравнение', {headers:['a'], rows:[[1]]}, {from:'x',to:'y'}, {mode:''})`), /Нельзя писать/);
});

test('Сравнение: заметки без даты игнорируются; нет колонки даты / колонки разбивки — понятная ❌', () => {
  const env = cmpEnv();
  env.sheets.Data.data.push(['', 'заметка', 999, 999, '', '']);
  env.run('buildComparisons_()');
  assert.deepStrictEqual(env.sheets.Cmp.data[1].slice(0, 2), ['A', 150]);   // 999 не попал
  env.sheets['Сравнение'].data[1][4] = 'нет_такой';
  env.run('buildComparisons_()');
  assert.ok(/нет колонки «нет_такой»/.test(env.sheets['Сравнение'].data[1][7]));
});

test('Сравнение: лист истории «Отчётов» нельзя сделать листом результата; коэффициенты и охваты не суммируются; «50,5»', () => {
  const env = cmpEnv();
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты');
  cfg.data[0] = ['Вкл']; cfg.data[1] = [true, 'META', 'act_1', 'Meta', 'LAST_7_DAYS'];
  env.sheets.Meta = new Sheet('Meta'); env.sheets.Meta.data = [['date', 'spend'], [new Date(Date.UTC(2026, 11, 5)), 1]];
  env.sheets['Сравнение'].data[1][6] = 'Meta';
  env.run('buildComparisons_()');
  assert.ok(/пишет строка 2 «Отчётов»/.test(env.sheets['Сравнение'].data[1][7]), env.sheets['Сравнение'].data[1][7]);
  assert.strictEqual(env.sheets.Meta.data.length, 2);                        // история цела
  ['cost_per_conversion', 'value_per_conversion', 'position', 'reach', 'totalUsers', 'AvgCpc', 'bounceRate', 'Ctr', 'fx_rate', 'spend_delta_pct']
    .forEach((h) => assert.ok(env.run(`isRatioField_(${json(h)})`), h));
  ['spend', 'clicks', 'newUsers', 'Cost', 'impressions', 'conversions', 'media_cost_advertiser_currency']
    .forEach((h) => assert.ok(!env.run(`isRatioField_(${json(h)})`), h));
  env.run(`writeTable_('C', {headers:['date','g','v'], rows:[['2026-12-01','x','50,5'],['2026-11-01','x','0,5']], textAll:true}, {from:'2026-11-01',to:'2026-12-31'}, {mode:'replace'})`);
  env.sheets['Сравнение'].data[1] = [true, 'C', '01-12-2026:31-12-2026', 'MOM', 'g', 'v', 'Cmp3', '', '', ''];
  env.run('buildComparisons_()');
  assert.deepStrictEqual(env.sheets.Cmp3.data[1].slice(0, 5), ['x', 50.5, 0.5, 50, 10000]);
});

test('Сравнение пересчитывается в конце прогона до рассылки — письмо несёт свежий лист сравнения', () => {
  const env = cmpEnv();
  const order = [];
  env.MailApp = { sendEmail(o) { order.push('mail:' + o.attachments[0].data.split('\r\n')[1]); }, getRemainingDailyQuota: () => 100 };
  env.run('setupEmailSheet()');
  env.sheets['Рассылка'].data[1] = [true, 'Cmp', 'a@x.com', 'EVERY_RUN', '', '', '', ''];
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты'); cfg.data[0] = ['Вкл'];
  env.run('refreshAll()');
  assert.strictEqual(order.length, 1);
  assert.ok(order[0].startsWith('mail:A;150;100;50;50'), order[0]);
});

// ---------- v2.16: надёжная запись (A-03) и создание отчётов без дублей (A-04) ----------
const snap = (sh) => JSON.stringify(sh.data.slice(0, sh.getLastRow()).map((r) => r.slice(0, sh.getLastColumn()).map((v) => (isDate(v) ? ymd(v) : v))));

test('Запись: сбой на любом шаге (заголовок, данные, хвост) — лист сразу возвращается к исходному', () => {
  const rows = (from, to, v) => dayRows(from, to, 1).map((r) => [r[0], 'c', v]);
  const steps = [['set', (r) => r === 1], ['set', (r) => r > 1], ['clear', () => true]];
  steps.forEach(([op, when]) => {
    const env = makeEnv(); env.load('Code.gs');
    env.run(`writeTable_('H', {headers:['date','campaign_name','x'], rows:${json(rows('2026-10-01', '2026-10-10', 1))}}, {from:'2026-10-01',to:'2026-10-10'}, {mode:''})`);
    const sh = env.sheets.H, before = snap(sh);
    let failed = false;                                                        // сбой однократный, как обычно у Sheets
    sh.failAt = (o, r) => { if (!failed && o === op && when(r)) { failed = true; return true; } return false; };
    // replace короче истории — есть хвост для очистки
    assert.throws(() => env.run(`writeTable_('H', {headers:['date','campaign_name','x','y'], rows:${json(rows('2026-10-09', '2026-10-11', 2).map((r) => r.concat(5)))}}, {from:'2026-10-09',to:'2026-10-11'}, {mode:'replace'})`), /Сбой Sheets/, op);
    assert.strictEqual(snap(sh), before, op);                                  // лист как до записи
    assert.ok(!Object.keys(env.props.script).some((k) => k.startsWith('WRITEJ_')));
    sh.failAt = null;                                                          // следующая попытка проходит
    env.run(`writeTable_('H', {headers:['date','campaign_name','x'], rows:${json(rows('2026-10-09', '2026-10-11', 2))}}, {from:'2026-10-09',to:'2026-10-11'}, {mode:''})`);
    assert.strictEqual(sh.getLastRow(), 12);
  });
  // Sheets сбоит и при восстановлении — отметка остаётся, лист вернётся при следующей записи
  const env = makeEnv(); env.load('Code.gs');
  env.run(`writeTable_('H', {headers:['date','x'], rows:[['2026-10-01',1],['2026-10-02',1]]}, {from:'2026-10-01',to:'2026-10-02'}, {mode:''})`);
  const sh = env.sheets.H, before = snap(sh);
  sh.failAt = (o) => o === 'clear';
  assert.throws(() => env.run(`writeTable_('H', {headers:['date','x'], rows:[['2026-10-02',9]]}, {from:'2026-10-02',to:'2026-10-02'}, {mode:'replace'})`), /Сбой Sheets/);
  assert.ok(Object.keys(env.props.script).some((k) => k.startsWith('WRITEJ_')));
  sh.failAt = null;
  env.run(`restoreWrite_(SpreadsheetApp.getActive().getSheetByName('H'))`);
  assert.strictEqual(snap(sh), before);
});

test('Запись: Google оборвал выполнение посреди записи — без восстановления история получила бы дубли; с журналом их нет', () => {
  const env = makeEnv(); env.load('Code.gs');
  const rows = (from, to, v) => dayRows(from, to, 1).map((r) => [r[0], v]);
  env.run(`writeTable_('H', {headers:['date','x'], rows:${json(rows('2026-10-01', '2026-10-10', 1))}}, {from:'2026-10-01',to:'2026-10-10'}, {mode:''})`);
  const sh = env.sheets.H, before = snap(sh);
  // обрыв: исключение без шанса восстановиться (как остановка выполнения Google)
  env.run('var __restore = restoreWrite_; restoreWrite_ = function () { return false; };');
  sh.failAt = (o, r) => o === 'set' && r > 1;
  assert.throws(() => env.run(`writeTable_('H', {headers:['date','x'], rows:${json(rows('2026-09-25', '2026-10-02', 2))}}, {from:'2026-09-25',to:'2026-10-02'}, {mode:''})`), /Сбой Sheets/);
  sh.failAt = null;
  env.run('restoreWrite_ = __restore;');
  assert.ok(Object.keys(env.props.script).some((k) => k.startsWith('WRITEJ_')));   // отметка о незавершённой записи осталась
  // следующий прогон начинается с восстановления оборванных листов
  const cfg = env.sheets['Отчёты'] = new Sheet('Отчёты'); cfg.data[0] = ['Вкл'];
  env.run('refreshAll()');
  assert.strictEqual(snap(sh), before);
  assert.ok(!Object.keys(env.props.script).some((k) => k.startsWith('WRITEJ_')));
  env.run(`writeTable_('H', {headers:['date','x'], rows:${json(rows('2026-10-09', '2026-10-11', 3))}}, {from:'2026-10-09',to:'2026-10-11'}, {mode:''})`);
  const dates = sh.data.slice(1, sh.getLastRow()).map((r) => ymd(r[0]));
  assert.strictEqual(dates.length, new Set(dates).size);                     // ни одной даты дважды
  assert.strictEqual(dates.length, 11);
  assert.strictEqual(env.sheets['⟲ копия H'].hidden, true);                  // копия — скрытый лист
});

test('fetchJson_: создание (once) не повторяет 5xx, но повторяет 429; обычные запросы повторяют 5xx', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.Utilities.sleep = () => {};
  let n = 0, code = 503;
  env.routes.push({ match: (u) => u.includes('api.example'), reply: () => { n++; return n === 1 ? { code, body: { error: 'x' } } : { body: { ok: 1 } }; } });
  assert.throws(() => env.run(`fetchJson_('https://api.example/create', {method:'post', once:true})`), /HTTP 503/);
  assert.strictEqual(n, 1);
  n = 0; code = 429;
  assert.strictEqual(env.run(`fetchJson_('https://api.example/create', {method:'post', once:true}).ok`), 1);
  assert.strictEqual(n, 2);
  n = 0; code = 503;
  assert.strictEqual(env.run(`fetchJson_('https://api.example/list')`).ok, 1);
  assert.ok(!('once' in env.fetchLog[env.fetchLog.length - 1].opts));       // служебный флаг не уходит в UrlFetchApp
  assert.ok(env.run(`isAmbiguous_(new Error('HTTP 503: x'))`) && env.run(`isAmbiguous_(new Error('Timeout'))`));
  assert.ok(!env.run(`isAmbiguous_(new Error('HTTP 400: bad'))`) && !env.run(`isAmbiguous_(new Error('HTTP 429: x'))`));
});

test('DV360: ответ на создание потерялся (503) — запрос находится по названию, второй не создаётся; потерянный запуск — отчёт по списку', () => {
  const env = makeEnv(); env.load('Code.gs'); fakeClock(env);
  let creates = 0, runs = 0, created = null;
  env.routes.push({ match: (u, o) => o.method === 'delete', reply: { body: '' } });
  env.routes.push({ match: (u) => u.includes('/v2/queries?pageSize'), reply: () => ({ body: created ? { queries: [created] } : {} }) });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries'), reply: (u, o) => { creates++; created = { queryId: '900', metadata: JSON.parse(o.payload).metadata }; return { code: 503, body: { error: 'backend' } }; } });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries/900:run'), reply: () => { runs++; return { code: 502, body: { error: 'bad gw' } }; } });
  env.routes.push({ match: (u) => u.includes('/v2/queries/900/reports?'), reply: { body: { reports: [{ key: { queryId: '900', reportId: '77' } }] } } });
  env.routes.push({ match: (u) => u.endsWith('/v2/queries/900/reports/77'), reply: { body: { metadata: { status: { state: 'DONE' }, googleCloudStoragePath: 'https://storage.googleapis.com/x.csv' } } } });
  env.routes.push({ match: (u) => u.startsWith('https://storage.googleapis.com/'), reply: { body: DV_CSV } });
  const t = untilReady(env, `dv360_({account:'123456', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`);
  assert.strictEqual(t.rows.length, 2);
  assert.strictEqual(creates, 1); assert.strictEqual(runs, 1);               // ни создание, ни запуск не повторены вслепую
});

test('CM360: созданный раньше отчёт с тем же именем переиспользуется; потерянный ответ на создание — поиск по имени', () => {
  const env = makeEnv(); env.load('Code.gs'); fakeClock(env);
  const API = 'https://dfareporting.googleapis.com/dfareporting/v5/';
  let creates = 0, existing = [];
  env.routes.push({ match: (u, o) => o.method === 'delete', reply: { body: '' } });
  env.routes.push({ match: (u) => u.startsWith(API + 'userprofiles/42/reports?scope=MINE'), reply: () => ({ body: { items: existing } }) });
  env.routes.push({ match: (u) => u === API + 'userprofiles/42/reports', reply: (u, o) => { creates++; existing = [{ id: '9', name: JSON.parse(o.payload).name }]; return { code: 500, body: { error: { message: 'x' } } }; } });
  env.routes.push({ match: (u) => u.endsWith('/run?synchronous=true'), reply: { body: { id: '5', status: 'REPORT_AVAILABLE' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5', reply: { body: { status: 'REPORT_AVAILABLE' } } });
  env.routes.push({ match: (u) => u === API + 'reports/9/files/5?alt=media', reply: { body: CM_CSV } });
  const call = `cm360_({account:'42', from:'2026-10-01', to:'2026-10-02', level:'', dims:[], metrics:[], extra:{}})`;
  assert.strictEqual(env.run(call).rows.length, 2);
  assert.strictEqual(creates, 1);
  // отчёт с этим именем уже есть (например, остался от оборванного прогона) — новый не создаётся вовсе
  creates = 0;
  assert.strictEqual(env.run(call).rows.length, 2);
  assert.strictEqual(creates, 0);
});

// ---------- v2.17: расходы BigQuery, JDBC, проверка параметров (A-05, A-06, A-12) ----------
test('BigQuery: пробный запуск оценивает объём; больше лимита — запрос не выполняется; лимит передаётся в BigQuery', () => {
  const { env, calls } = bqEnv();
  const run = (extra) => env.run(`bigQuery_({account:'my-project-1', from:'2026-10-01', to:'2026-10-02', raw:'SELECT * FROM t WHERE d BETWEEN {FROM} AND {TO}', extra:${json(extra)}, dims:[], metrics:[]})`);
  env.bqBytes = 25 * Math.pow(1024, 3);                                      // запрос прочитал бы 25 ГБ
  assert.throws(() => run({}), /прочитает ~25 ГБ — больше лимита 10 ГБ/);
  assert.strictEqual(calls.length, 0);                                       // настоящий запрос не запускался
  assert.strictEqual(calls.dry.length, 1); assert.strictEqual(calls.dry[0].dryRun, true);
  run({ max_gb: '30' });                                                     // свой лимит в «Доп. параметрах»
  assert.strictEqual(calls[0][2].maximumBytesBilled, String(30 * Math.pow(1024, 3)));
  env.bqBytes = 1000;
  run({});
  assert.strictEqual(calls[calls.length - 3][2].maximumBytesBilled, String(10 * Math.pow(1024, 3)));   // по умолчанию 10 ГБ
  assert.throws(() => run({ max_gb: 'много' }), /max_gb=много: число от 0.01/);
});

test('JDBC: тайм-аут запроса (не дольше оставшегося времени), соединение только для чтения', () => {
  const { env, log } = jdbcEnv([['1']], [['n', 4]]);
  env.props.script.JDBC_PROD = json({ url: 'jdbc:mysql://h:3306/db', user: 'u', password: 'p' });
  const run = (extra) => env.run(`jdbc_({account:'prod', from:'2026-10-01', to:'2026-10-02', raw:'SELECT 1', extra:${json(extra)}, dims:[], metrics:[]})`);
  run({});
  assert.strictEqual(log.readOnly, true); assert.strictEqual(log.timeout, 30);   // по умолчанию — максимум Apps Script
  run({ timeout_s: '10' }); assert.strictEqual(log.timeout, 10);
  env.run('RUN_DEADLINE = Date.now() + 40 * 1000');                          // до конца прогона 40 с — тайм-аут меньше
  run({}); assert.ok(log.timeout <= 10 && log.timeout >= 5, String(log.timeout));
  env.run('RUN_DEADLINE = 0');
  assert.throws(() => run({ timeout_s: '60' }), /timeout_s=60: целое число от 5 до 30/);   // раньше проходило и падало в Apps Script
  assert.throws(() => run({ timeout_s: '999' }), /timeout_s=999: целое число от 5 до 30/);
});

test('Параметры проверяются до запроса: max_rows=abc / -5 / 1.5 — понятная ошибка (GSC, BigQuery, JDBC)', () => {
  const env = makeEnv(); env.load('Code.gs');
  ['abc', '-5', '1.5', '0', '2000000'].forEach((v) =>
    assert.throws(() => env.run(`searchConsole_({account:'sc-domain:x.kz', from:'2026-10-01', to:'2026-10-01', dims:[], metrics:[], level:'', extra:{max_rows:${json(v)}}})`), /max_rows=.*целое число от 1 до 1000000/, v));
  assert.strictEqual(env.fetchLog.length, 0);                                // до площадки не дошло
  assert.strictEqual(env.run(`numParam_({max_rows:'50 000'.replace(' ', '')}, 'max_rows', 1, 1, 1e6, true)`), 50000);
  assert.strictEqual(env.run(`numParam_({}, 'max_rows', 7, 1, 1e6, true)`), 7);
  assert.strictEqual(env.run(`numParam_({max_gb:'0,5'}, 'max_gb', 10, 0.01, 1e5, false)`), 0.5);
});

// ---------- v2.18: журнал запусков (A-09) ----------
const logRows = (env) => { const sh = env.sheets['Журнал']; return sh ? sh.data.slice(1, sh.getLastRow()) : []; };

test('Журнал: строка на каждое выполнение — SUCCESS / FAILED / EMPTY, кто, период, строк, время', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '123456', 'GA4', 'LAST_5_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  cfg.data[2] = [true, 'НЕТ_ТАКОГО', '1', 'X', 'YESTERDAY', '', '', '', '', '', '', ''];
  setGa4(env, 1);
  env.run('refreshAll()');
  let log = logRows(env);
  assert.strictEqual(env.sheets['Журнал'].data[0][8], 'Статус');
  assert.strictEqual(log.length, 2);
  assert.ok(isDate(log[0][0])); assert.strictEqual(log[0][1].length, 8);        // метка прогона
  assert.deepStrictEqual(log[0].slice(2, 7), ['owner@example.com', 2, 'GA4', '123456', 'GA4']);
  assert.ok(/→/.test(log[0][7])); assert.strictEqual(log[0][8], 'SUCCESS'); assert.strictEqual(log[0][9], 5);
  assert.strictEqual(typeof log[0][10], 'number');
  assert.strictEqual(log[1][8], 'FAILED'); assert.ok(/Неизвестный источник/.test(log[1][11]));
  assert.strictEqual(log[0][1], log[1][1]);                                       // один прогон — одна метка
  env.AnalyticsData.Properties.runReport = () => ({ rows: [], rowCount: 0 });
  cfg.data[2][0] = false;
  env.run('refreshAll()');
  log = logRows(env);
  assert.strictEqual(log[2][8], 'EMPTY'); assert.notStrictEqual(log[2][1], log[0][1]);
  assert.throws(() => env.run(`writeTable_('Журнал', {header:['a'], rows:[[1]]}, {}, {source:'META', extra:{}})`), /Нельзя писать данные в лист «Журнал»/);
});

test('Журнал: PARTIAL при обрезке, WAITING один раз на ожидание, PAUSED при нехватке времени; сбой журнала не ломает выгрузку', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '123456', 'GA4', 'LAST_5_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  setGa4(env, 1);
  env.run(`CONNECTORS.GA4 = function (c) { const t = ga4_(c); t.warning = 'обрезано по max_rows'; return t; }`);
  env.run('refreshAll()');
  assert.strictEqual(logRows(env)[0][8], 'PARTIAL', logRows(env)[0][11]);
  // ожидание отчёта площадки: первая проверка пишется, повторные — нет
  const row = json(cfg.data[1]);
  env.run(`CONNECTORS.GA4 = function () { throw new Error('ASYNC_PENDING'); }`);
  env.run(`runRow_(getConfigSheet_(), 2, ${row})`);
  env.run(`runRow_(getConfigSheet_(), 2, getConfigSheet_().getRange(2, 1, 1, HEADERS.length).getValues()[0])`);
  assert.deepStrictEqual(logRows(env).map((l) => l[8]), ['PARTIAL', 'WAITING']);
  env.run(`CONNECTORS.GA4 = function () { throw new Error('TIME_BUDGET'); }`);
  env.run(`runRow_(getConfigSheet_(), 2, ${row})`);
  assert.strictEqual(logRows(env)[2][8], 'PAUSED');
  // журнал сломан (например, лист защищён) — строка всё равно обновляется
  setGa4(env, 1); env.run(`CONNECTORS.GA4 = ga4_`);
  env.sheets['Журнал'].getRange = () => { throw new Error('нет доступа к журналу'); };
  const res = env.run(`runRow_(getConfigSheet_(), 2, ${json(Object.assign([], cfg.data[1], { 8: '' }))})`);
  assert.strictEqual(res, null); assert.ok(/✅ OK/.test(cfg.data[1][9]));
});

test('Журнал: хранит не больше LOG_MAX_ROWS записей, удаляет старые пачкой', () => {
  const env = makeEnv(); env.load('Code.gs');
  env.run('RUN_ID = "abcdefgh-1"');
  const sh = env.run(`logSheet_()`);
  for (let i = 0; i < 5099; i++) sh.data.push([new Date(), 'old', '', i]);
  env.run(`logRun_(2, [true, 'META', 'act_1', 'M'], null, 'SUCCESS', 1, Date.now(), '=HYPERLINK("x")')`);
  assert.strictEqual(sh.getLastRow() - 1, 5000);
  assert.strictEqual(sh.writes[sh.writes.length - 1][0], 5101);                   // новая запись — после последней, затем чистка
  assert.strictEqual(sh.data[1][3], 100);                                         // самые старые удалены
});

test('Аномалия: строк резко меньше, чем в прошлый раз за тот же период — ⚠ в статусе, журнале и Telegram-сводке', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '123456', 'GA4', 'LAST_30_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  setGa4(env, 1); env.run('refreshAll()');
  assert.strictEqual(logRows(env)[0][9], 30);
  const runReport = env.AnalyticsData.Properties.runReport;
  env.AnalyticsData.Properties.runReport = (req) => { const r = runReport(req); r.rows = r.rows.slice(0, 10); r.rowCount = 10; return r; };
  env.props.script.TG_BOT_TOKEN = 'B'; env.props.script.TG_CHAT_ID = 'C';
  const tg = []; env.routes.push({ match: (u) => u.includes('api.telegram.org'), reply: (u, o) => { tg.push(o.payload.text); return { body: { ok: true } }; } });
  env.run('refreshAll()');
  assert.ok(/✅ OK.*⚠ строк 10 вместо 30 в прошлый раз \(−67%\)/.test(cfg.data[1][9]), cfg.data[1][9]);
  assert.strictEqual(logRows(env)[1][8], 'SUCCESS'); assert.ok(/вместо 30/.test(logRows(env)[1][11]));
  assert.ok(tg.length === 1 && /вместо 30/.test(tg[0]));
  env.run('refreshAll()');                                                        // 10 → 10: уже не аномалия
  assert.ok(!/⚠/.test(cfg.data[1][9]));
  cfg.data[1][4] = 'LAST_5_DAYS'; env.run('refreshAll()');                        // другой период — не сравниваем
  assert.ok(!/⚠/.test(cfg.data[1][9]));
});

test('Застывшие данные: строка не обновлялась дольше STALE_HOURS — ⏰ в Telegram, раз в сутки; чужие строки тоже видны', () => {
  const { env, cfg } = ga4Env();
  cfg.data[1] = [true, 'GA4', '123456', 'GA4', 'LAST_5_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', ''];
  cfg.data[2] = [true, 'GA4', '777', 'GA4b', 'LAST_5_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions', '', '', '', '', 'anna@example.com'];
  setGa4(env, 1); env.run('refreshAll()');
  env.props.script.TG_BOT_TOKEN = 'B'; env.props.script.TG_CHAT_ID = 'C';
  const tg = []; env.routes.push({ match: (u) => u.includes('api.telegram.org'), reply: (u, o) => { tg.push(o.payload.text); return { body: { ok: true } }; } });
  // строка Анны когда-то обновлялась, но её автообновление встало 3 дня назад
  const key = env.run(`okKey_(${json(cfg.data[2])})`);
  env.props.script[key] = json({ t: Date.now() - 3 * 864e5, rows: 5, period: 'LAST_5_DAYS' });
  env.run('refreshAll()');
  assert.strictEqual(tg.length, 1);
  assert.ok(/⏰ Строка 3 \[GA4 → GA4b\]: данные не обновлялись 3 дн\..*личная строка anna@example.com/.test(tg[0]), tg[0]);
  assert.ok(!/Строка 2/.test(tg[0]));                                              // свежая строка — без алерта
  env.run('refreshAll()');
  assert.strictEqual(tg.length, 1);                                                // повтор — не раньше чем через сутки
});

console.log(`\n${passed} тестов пройдено` + (process.exitCode ? ', ЕСТЬ ОШИБКИ' : ''));
