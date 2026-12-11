/**
 * Бесплатный коннектор рекламных данных для Google Таблиц (аналог Adveronix).
 * v2.1: накопление истории по датам (вместо полной перезаписи) и вход через OAuth для Яндекса, Meta и TikTok.
 * Командная версия: замок от гонок, дедлайн внутри циклов, авто-докачка с защитой
 * от вечных повторов, ретраи по кодам площадок, Telegram-алерты, защита листов.
 *
 * Источники: META, TIKTOK, GA4, GSC, YANDEX_DIRECT, YANDEX_METRIKA, APPSFLYER, ADJUST, CALLRAIL, AIRTABLE, TYPEFORM,
 *            SA360, BIGQUERY, JDBC, DV360, CM360.
 * Google Ads — отдельный скрипт GoogleAds.js (запускается внутри кабинета).
 */

// ===================== НАСТРОЙКИ =====================

const VERSION = '2.23';

const CONFIG_SHEET = 'Отчёты';
// Как показывать даты на листах с данными (значения остаются датами — сортировка и формулы работают).
// Для отдельной строки можно задать date_format=yyyy-mm-dd в «Доп. параметрах».
const DATE_FORMAT = 'dd-mm-yyyy';
// Базовая валюта: суммы строк с fx_from=… переводятся в неё по листу «Курсы» (или fx_rate=…).
const BASE_CURRENCY = 'USD';
const RATES_SHEET = 'Курсы';
const EMAIL_SHEET = 'Рассылка';
const COMPARE_SHEET = 'Сравнение';
const LOG_SHEET = 'Журнал';               // журнал запусков: строка на каждое выполнение строки «Отчётов»
const LOG_MAX_ROWS = 5000;                // старые записи журнала удаляются
const STALE_HOURS = 36;                   // алерт, если данные строки не обновлялись дольше
const ROW_DROP_PCT = 50;                  // алерт, если строк стало меньше на столько процентов…
const ROW_DROP_MIN = 20;                  // …и в прошлый раз было хотя бы столько строк
// true — строки META, TIKTOK и YANDEX_DIRECT переводятся в BASE_CURRENCY сами: валюта кабинета берётся из API
// (fx_from вписывать не нужно; fx_from=none — не переводить строку). false — только строки с fx_from=… .
// Включая, перезагрузите историю большим периодом: иначе на листе смешаются старые суммы и новые в USD.
const AUTO_FX = false;
const FX_AUTO_SOURCES = ['META', 'TIKTOK', 'YANDEX_DIRECT'];
const META_API_VERSION = 'v26.0';
const TIKTOK_API = 'https://business-api.tiktok.com/open_api/v1.3';
const YANDEX_DIRECT_REPORTS_URL = 'https://api.direct.yandex.com/json/v5/reports';
// Песочницы площадок: sandbox=1 в «Доп. параметрах» строки (TikTok, Директ). Данные условные, для проверки подключения.
const TIKTOK_SANDBOX_API = 'https://sandbox-ads.tiktok.com/open_api/v1.3';
const YANDEX_DIRECT_SANDBOX_REPORTS_URL = 'https://api-sandbox.direct.yandex.com/json/v5/reports';
const DIRECT_SANDBOX_CLIENTS_URL = 'https://api-sandbox.direct.yandex.com/json/v5/clients';

/** sandbox=1 / true / yes в «Доп. параметрах» — запросы идут в песочницу площадки. */
function isSandbox_(extra) { return /^(1|true|yes|да)$/i.test(String((extra && extra.sandbox) || '').trim()); }
/** Доп. параметры без служебных ключей (sandbox, campaign_id), чтобы они не ушли в API площадки. */
function apiExtra_(extra) { const e = Object.assign({}, extra || {}); delete e.sandbox; delete e.campaign_id; return e; }
const YANDEX_METRIKA_URL = 'https://api-metrika.yandex.net/stat/v1/data';

const MAX_RUNTIME_MS = 4.5 * 60 * 1000;   // бюджет на прогон (лимит Google — 6 мин)
const ROW_TIME_RESERVE_MS = 60 * 1000;    // не начинать строку, если осталось меньше
const CHECK_MARGIN_MS = 30 * 1000;        // запас до дедлайна внутри циклов
const MAX_ROW_ATTEMPTS = 2;               // попыток на строку, потом ❌ и дальше
const WATCHDOG_MS = 10 * 60 * 1000;       // «сторож» на случай жёсткого обрыва
const PROTECT_DATA_SHEETS = true;         // защита листов-выгрузок (warning-only)

// Meta отдаёт rate-limit как HTTP 400 с этими error.code — их надо ретраить
const META_RETRY_CODES = [1, 2, 4, 17, 32, 613, 80000, 80001, 80002, 80003, 80004];

let RUN_DEADLINE = 0;                     // ставится на каждый прогон
let RUN_ID = '';                          // метка прогона: одинакова у докачки, новая у каждого нового обновления

const HEADERS = [
  'Вкл', 'Источник', 'ID аккаунта / ресурса', 'Лист для данных', 'Период',
  'Уровень / тип отчёта', 'Разбивки (через запятую)', 'Метрики / поля (через запятую)',
  'Доп. параметры (key=value; ...)', 'Статус', 'Обновлено', 'Строк', 'Чьи доступы (email; пусто — общие)'
];
const COL = { ON: 1, SOURCE: 2, ACCOUNT: 3, SHEET: 4, PERIOD: 5, LEVEL: 6, DIMS: 7, METRICS: 8, EXTRA: 9, STATUS: 10, UPDATED: 11, ROWS: 12, OWNER: 13 };

const TOKEN_KEYS = {
  META_TOKEN: 'Meta (Facebook / Instagram) — токен доступа',
  TIKTOK_TOKEN: 'TikTok — Access Token',
  YANDEX_TOKEN: 'Яндекс — OAuth-токен (общий для Директа и Метрики)',
  APPSFLYER_TOKEN: 'AppsFlyer — API token V2 (Pull API)',
  ADJUST_TOKEN: 'Adjust — API token (Report Service)',
  CALLRAIL_TOKEN: 'CallRail — API key (v3)',
  AIRTABLE_TOKEN: 'Airtable — Personal Access Token',
  TYPEFORM_TOKEN: 'Typeform — Personal Access Token'
};

// Токен-ключ → OAuth-провайдер. OAuth-токен имеет приоритет над введённым вручную.
const TOKEN_PROVIDER = { META_TOKEN: 'meta', TIKTOK_TOKEN: 'tiktok', YANDEX_TOKEN: 'yandex' };

// Колонка даты, по которой выгрузка дописывается в историю. Нет такой колонки — лист перезаписывается целиком.
const DATE_HEADER = /^(date|date_start|stat_time_day|segments\.date)$/i;

// Колонка-ключ на листе, куда пишут несколько строк настроек: каждая строка заменяет только свои данные.
const ACCOUNT_HEADER = 'source_account';

const PERIODS = ['YESTERDAY', 'TODAY', 'LAST_7_DAYS', 'LAST_14_DAYS', 'LAST_30_DAYS', 'LAST_90_DAYS',
  'THIS_MONTH', 'LAST_MONTH', 'THIS_YEAR'];

const CONNECTORS = {
  META: metaAds_,
  TIKTOK: tiktokAds_,
  GA4: ga4_,
  GSC: searchConsole_,
  YANDEX_DIRECT: yandexDirect_,
  YANDEX_METRIKA: yandexMetrika_,
  APPSFLYER: appsFlyer_,
  ADJUST: adjust_,
  CALLRAIL: callRail_,
  AIRTABLE: airtable_,
  TYPEFORM: typeform_,
  SA360: sa360_,
  BIGQUERY: bigQuery_,
  JDBC: jdbc_,
  DV360: dv360_,
  CM360: cm360_
};

// Источники, где колонка «Метрики / поля» — запрос целиком (SQL / язык запросов SA360), запятые не разбираются
// BigQuery: сколько ГБ (ГиБ) может прочитать один запрос, если в строке не задан max_gb=… (A-05).
const BQ_MAX_GB = 10;
// JDBC: тайм-аут запроса, секунд (timeout_s=… в строке, 5–30) (A-06).
// Apps Script принимает setQueryTimeout не больше 30 с — больше даёт «Invalid argument» (проверено вживую, v2.21).
const JDBC_TIMEOUT_S = 30;
const JDBC_TIMEOUT_MAX_S = 30;

const SQL_SOURCES = { SA360: true, BIGQUERY: true, JDBC: true };

// ===================== МЕНЮ =====================

function onOpen() {
  SpreadsheetApp.getUi().createMenu('📊 Коннектор')
    .addItem('Обновить все отчёты', 'refreshAll')
    .addItem('Обновить выбранную строку', 'refreshSelected')
    .addSeparator()
    .addItem('Создать / восстановить лист настроек', 'setupConfigSheet')
    .addItem('Ввести токены доступа', 'setTokens')
    .addItem('TikTok: получить токен по auth_code', 'tiktokExchangeCode')
    .addSubMenu(SpreadsheetApp.getUi().createMenu('🔐 Вход через OAuth')
      .addItem('Яндекс (Директ и Метрика)', 'oauthLoginYandex')
      .addItem('Meta (Facebook / Instagram)', 'oauthLoginMeta')
      .addItem('TikTok', 'oauthLoginTiktok')
      .addSeparator()
      .addItem('Статус подключений', 'oauthShowStatus')
      .addItem('Отключить…', 'oauthDisconnect'))
    .addSubMenu(SpreadsheetApp.getUi().createMenu('👥 Команда')
      .addItem('Назначить выделенные строки мне (мои доступы)', 'assignRowsToMe')
      .addItem('Сделать выделенные строки общими', 'makeRowsShared')
      .addItem('Кто я и чьи строки', 'showTeam'))
    .addItem('Настроить подключение к базе (JDBC)', 'setupJdbcProfile')
    .addItem('Курсы валют (перевод в ' + BASE_CURRENCY + ')', 'setupRatesSheet')
    .addItem('Настроить Telegram-алерты', 'setupTelegramAlerts')
    .addItem('🗒 Журнал запусков', 'openRunLog')
    .addSubMenu(SpreadsheetApp.getUi().createMenu('📧 Email-рассылка')
      .addItem('Создать / восстановить лист «Рассылка»', 'setupEmailSheet')
      .addItem('Отправить сейчас (мои и общие строки)', 'sendEmailsNow')
      .addItem('Тестовое письмо мне', 'sendTestEmail'))
    .addSubMenu(SpreadsheetApp.getUi().createMenu('📈 Сравнение периодов')
      .addItem('Создать / восстановить лист «Сравнение»', 'setupCompareSheet')
      .addItem('Пересчитать сейчас', 'compareNow'))
    .addSeparator()
    .addItem('Включить ежедневное обновление', 'enableDailyTrigger')
    .addItem('Выключить автообновление', 'disableTriggers')
    .addSeparator()
    .addItem('О версии', 'showVersion')
    .addToUi();
}

function showVersion() {
  SpreadsheetApp.getUi().alert('Коннектор v' + VERSION +
    '\nScript ID: ' + ScriptApp.getScriptId() +
    '\nЧасовой пояс проекта: ' + Session.getScriptTimeZone() +
    '\nЧасовой пояс таблицы: ' + SpreadsheetApp.getActive().getSpreadsheetTimeZone() +
    '\n\nRedirect URI для OAuth:\n' + oauthRedirectUri_());
}

function setupConfigSheet() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(CONFIG_SHEET);
  const isNew = !sh;
  if (isNew) sh = ss.insertSheet(CONFIG_SHEET, 0);

  sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS])
    .setFontWeight('bold').setBackground('#1f2937').setFontColor('#ffffff').setWrap(true);
  sh.setFrozenRows(1);

  // ID — текст до записи значений: иначе Sheets превращает длинный ID (TikTok, 19 цифр) в число 7E+18 и теряет цифры
  if (sh.getMaxRows() < 51) sh.insertRowsAfter(sh.getMaxRows(), 51 - sh.getMaxRows());
  sh.getRange(2, COL.ACCOUNT, sh.getMaxRows() - 1, 1).setNumberFormat('@');

  if (isNew || sh.getLastRow() < 2) {
    const examples = [
      [false, 'META', 'act_1234567890', 'Meta', 'LAST_30_DAYS', 'campaign', 'publisher_platform', 'campaign_name,impressions,clicks,spend,ctr,cpc,actions', ''],
      [false, 'TIKTOK', '7000000000000000000', 'TikTok', 'LAST_30_DAYS', 'AUCTION_CAMPAIGN', 'campaign_id,stat_time_day', 'campaign_name,spend,impressions,clicks,ctr,cpc,conversion', ''],
      [false, 'GA4', '123456789', 'GA4', 'LAST_30_DAYS', '', 'date,sessionDefaultChannelGroup', 'sessions,totalUsers,newUsers,keyEvents,totalRevenue', ''],
      [false, 'GSC', 'sc-domain:example.com', 'Search Console', 'LAST_30_DAYS', 'web', 'date,query', '', 'max_rows=50000'],
      [false, 'YANDEX_DIRECT', '', 'Директ', 'LAST_30_DAYS', 'CAMPAIGN_PERFORMANCE_REPORT', 'Date,CampaignName', 'Impressions,Clicks,Cost,Ctr,AvgCpc,Conversions', 'vat=NO'],
      [false, 'YANDEX_METRIKA', '12345678', 'Метрика', 'LAST_30_DAYS', '', 'date,lastsignTrafficSource', 'visits,users,pageviews,bounceRate,avgVisitDurationSeconds', '']
    ];
    sh.getRange(2, 1, examples.length, examples[0].length).setValues(examples);
  }

  const rows = sh.getMaxRows() - 1;
  sh.getRange(2, COL.ON, rows, 1).insertCheckboxes();
  sh.getRange(2, COL.SOURCE, rows, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(Object.keys(CONNECTORS), true).setAllowInvalid(false).build());
  sh.getRange(2, COL.PERIOD, rows, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(PERIODS, true).setAllowInvalid(true)
      .setHelpText('Можно выбрать из списка, указать LAST_N_DAYS (например LAST_60_DAYS), дату 09-12-2026 или диапазон 01-12-2026:09-12-2026 (01-12-2026: — по вчера)').build());

  const widths = [50, 140, 190, 130, 120, 200, 220, 330, 220, 260, 140, 70, 220];
  widths.forEach((w, i) => sh.setColumnWidth(i + 1, w));
  ss.setActiveSheet(sh);
  toast_('Лист «' + CONFIG_SHEET + '» готов. Заполните строки и отметьте «Вкл».');
}

// ===================== КОМАНДА: личные и общие доступы =====================
// Строка «Отчётов» с email в колонке «Чьи доступы» — личная: выполняется только от имени этого человека
// (его триггером или его нажатием) и берёт его личные токены, затем общие. Пустая колонка — общая строка, как раньше.
// Личные токены и входы OAuth лежат в свойствах пользователя — другие участники их не видят.
// Ключи приложений OAuth (Client ID/Secret), Telegram и подключения JDBC — общие для команды.

let TOKEN_SCOPE = 'shared';   // 'personal' — пока выполняется личная строка

/** Email того, от чьего имени выполняется скрипт (при автообновлении — владелец триггера). */
function me_() {
  let e = '';
  try { e = String(Session.getEffectiveUser().getEmail() || ''); } catch (ignore) {}
  e = e.trim().toLowerCase();
  if (!e) throw new Error('Не удалось узнать ваш email: подтвердите разрешения скрипта (меню «📊 Коннектор» → любой пункт).');
  return e;
}

function rowOwner_(row) { return String(row[COL.OWNER - 1] || '').trim().toLowerCase(); }

/** Хранилище токенов: личное (только для текущего пользователя) или общее для команды. */
function store_(scope) {
  return scope === 'personal' ? PropertiesService.getUserProperties() : PropertiesService.getScriptProperties();
}

/** Состояние прогона (докачка, ожидание отчётов, ошибки) — своё у каждого пользователя и его триггеров. */
function runProps_() { return PropertiesService.getUserProperties(); }

/** Спрашивает, куда сохранить: лично для себя или общий для команды. null — отмена. */
function askScope_(what) {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt(what + ': для кого?',
    '1 — только для меня (личный: работает в строках с моим email в «Чьи доступы», другие его не видят)\n' +
    '2 — общий для команды (строки без email в «Чьи доступы»)', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return null;
  const v = r.getResponseText().trim();
  if (v === '1') return 'personal';
  if (v === '2') return 'shared';
  ui.alert('Введите 1 или 2.');
  return null;
}

function scopeTitle_(scope) { return scope === 'personal' ? 'личный' : 'общий'; }

/** Меню: назначить выделенные строки «Отчётов» себе (личные доступы) или сделать общими. */
function assignRowsToMe() { setRowsOwner_(me_()); }
function makeRowsShared() { setRowsOwner_(''); }
function setRowsOwner_(email) {
  const sh = getConfigSheet_();
  const active = SpreadsheetApp.getActiveSheet();
  if (active.getName() !== CONFIG_SHEET) throw new Error('Выделите строки на листе «' + CONFIG_SHEET + '»');
  const rg = active.getActiveRange();
  const from = Math.max(2, rg.getRow()), to = rg.getRow() + rg.getNumRows() - 1;
  if (to < from) throw new Error('Выделите строки с отчётами (не заголовок)');
  sh.getRange(from, COL.OWNER, to - from + 1, 1).setValue(email);
  toast_('Строки ' + from + '–' + to + ': ' + (email ? 'личные доступы ' + email : 'общие доступы'));
}

/** Меню: кто я, чьи строки и кто запускает общие строки по расписанию. */
function showTeam() {
  const sh = getConfigSheet_();
  const last = sh.getLastRow();
  const owners = {};
  if (last >= 2) sh.getRange(2, 1, last - 1, HEADERS.length).getValues().forEach(r => {
    if (!String(r[COL.SOURCE - 1]).trim()) return;
    const o = rowOwner_(r) || '(общие)';
    owners[o] = (owners[o] || 0) + 1;
  });
  const runner = PropertiesService.getScriptProperties().getProperty('SHARED_RUNNER') || '— (общие строки запускает любое автообновление)';
  const mine = Object.keys(TOKEN_KEYS).filter(k => store_('personal').getProperty(k) || (TOKEN_PROVIDER[k] && loadOauthToken_(TOKEN_PROVIDER[k], 'personal')));
  SpreadsheetApp.getUi().alert('Вы: ' + me_() + '\n\nСтрок по доступам:\n' +
    Object.keys(owners).map(o => '  ' + o + ': ' + owners[o]).join('\n') +
    '\n\nОбщие строки по расписанию запускает: ' + runner +
    '\nВаши личные доступы: ' + (mine.length ? mine.map(k => TOKEN_KEYS[k].split(' — ')[0]).join(', ') : 'нет'));
}

function setTokens() {
  const ui = SpreadsheetApp.getUi();
  const scope = askScope_('Токены доступа');
  if (!scope) return;
  const props = store_(scope);
  const keys = Object.keys(TOKEN_KEYS);
  const list = keys.map((k, i) => (i + 1) + '. ' + TOKEN_KEYS[k] +
    (props.getProperty(k) ? '  [задан …' + props.getProperty(k).slice(-4) + ']' : '  [не задан]')).join('\n');
  const pick = ui.prompt('Токены доступа (' + scopeTitle_(scope) + ')',
    'Какой токен задать? Введите номер (0 — все по очереди).\n\n' + list, ui.ButtonSet.OK_CANCEL);
  if (pick.getSelectedButton() !== ui.Button.OK) return;
  const n = parseInt(pick.getResponseText(), 10);
  const chosen = n === 0 ? keys : (n >= 1 && n <= keys.length ? [keys[n - 1]] : null);
  if (!chosen) { ui.alert('Не понял номер. Введите 1–' + keys.length + ' или 0.'); return; }
  for (const key of chosen) {
    const current = props.getProperty(key);
    const status = current ? 'сейчас задан (…' + current.slice(-4) + ')' : 'сейчас не задан';
    const r = ui.prompt(TOKEN_KEYS[key],
      status + '\n\nВставьте новый токен. Пусто — оставить как есть, «-» — удалить.', ui.ButtonSet.OK_CANCEL);
    if (r.getSelectedButton() !== ui.Button.OK) return;
    const val = r.getResponseText().trim();
    if (val === '-') props.deleteProperty(key);
    else if (val) props.setProperty(key, val);
  }
  ui.alert(scope === 'personal'
    ? 'Готово. Личные токены видите только вы; они работают в строках с вашим email в «Чьи доступы».'
    : 'Готово. Общие токены хранятся в свойствах скрипта (в ячейках их не видно) и работают в строках без email.');
}

function tiktokExchangeCode() {
  const ui = SpreadsheetApp.getUi();
  const ask = (title) => {
    const r = ui.prompt(title, ui.ButtonSet.OK_CANCEL);
    return r.getSelectedButton() === ui.Button.OK ? r.getResponseText().trim() : null;
  };
  const scope = askScope_('TikTok'); if (!scope) return;
  const appId = ask('TikTok: App ID приложения'); if (appId === null) return;
  const secret = ask('TikTok: Secret приложения'); if (secret === null) return;
  const authCode = ask('TikTok: auth_code (параметр из адреса после авторизации)'); if (authCode === null) return;
  const j = fetchJson_(TIKTOK_API + '/oauth2/access_token/', {
    method: 'post', contentType: 'application/json',
    payload: JSON.stringify({ app_id: appId, secret: secret, auth_code: authCode })
  });
  if (j.code !== 0) throw new Error('TikTok: ' + j.message + ' (code ' + j.code + ')');
  store_(scope).setProperty('TIKTOK_TOKEN', j.data.access_token);
  ui.alert('Токен TikTok сохранён (' + scopeTitle_(scope) + ').\n\nДоступные рекламные кабинеты (advertiser_id):\n' +
    ((j.data.advertiser_ids || []).join('\n') || '—'));
}

/** Подключение к внешней базе для источника JDBC. Хранится в свойствах скрипта под именем JDBC_<ИМЯ>. */
function setupJdbcProfile() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getScriptProperties();
  const nameR = ui.prompt('JDBC: имя подключения',
    'Короткое имя латиницей, например PROD_PG.\nЕго указывают в колонке «ID аккаунта / ресурса».', ui.ButtonSet.OK_CANCEL);
  if (nameR.getSelectedButton() !== ui.Button.OK) return;
  const name = nameR.getResponseText().trim().toUpperCase();
  if (!/^[A-Z0-9_]{2,40}$/.test(name)) { ui.alert('Имя: 2–40 символов — латиница, цифры, подчёркивание.'); return; }
  const key = 'JDBC_' + name;
  const cur = props.getProperty(key);
  const urlR = ui.prompt('JDBC: строка подключения',
    (cur ? 'Подключение уже задано. Пусто — оставить прежнюю строку, «-» — удалить подключение.\n\n' : '') +
    'Примеры:\njdbc:postgresql://host:5432/db\njdbc:mysql://host:3306/db\njdbc:sqlserver://host:1433;databaseName=db\n\n' +
    'Cloud SQL — по публичному IP инстанса, как обычный MySQL / PostgreSQL.', ui.ButtonSet.OK_CANCEL);
  if (urlR.getSelectedButton() !== ui.Button.OK) return;
  const url = urlR.getResponseText().trim();
  if (url === '-') { props.deleteProperty(key); ui.alert('Удалено подключение: ' + name); return; }
  let prof = {};
  try { prof = cur ? JSON.parse(cur) : {}; } catch (ignore) {}
  if (url) {
    if (/^jdbc:google:/i.test(url)) { ui.alert('Строки jdbc:google:… не поддерживаются. Подключитесь к Cloud SQL по публичному IP: jdbc:mysql://IP:3306/db или jdbc:postgresql://IP:5432/db.'); return; }
    if (!JDBC_URL.test(url)) { ui.alert('Строка должна начинаться с jdbc:mysql://, jdbc:postgresql://, jdbc:sqlserver:// или jdbc:oracle:thin:'); return; }
    prof.url = url;
  }
  if (!prof.url) { ui.alert('Строка подключения обязательна.'); return; }
  const userR = ui.prompt('JDBC: пользователь', 'Лучше отдельный пользователь только на чтение. Пусто — оставить прежнего.', ui.ButtonSet.OK_CANCEL);
  if (userR.getSelectedButton() !== ui.Button.OK) return;
  if (userR.getResponseText().trim()) prof.user = userR.getResponseText().trim();
  const passR = ui.prompt('JDBC: пароль', 'Пусто — оставить прежний, «-» — очистить.', ui.ButtonSet.OK_CANCEL);
  if (passR.getSelectedButton() !== ui.Button.OK) return;
  const pv = passR.getResponseText().trim();
  if (pv === '-') prof.password = ''; else if (pv) prof.password = pv;
  props.setProperty(key, JSON.stringify(prof));
  ui.alert('Сохранено подключение ' + name + '.\n\nПароль хранится в свойствах скрипта — его видит любой редактор таблицы. ' +
    'Используйте пользователя базы только на чтение.\nБаза должна принимать подключения с адресов Google (см. README).');
}

function setupTelegramAlerts() {
  const ui = SpreadsheetApp.getUi();
  const props = PropertiesService.getScriptProperties();
  const ask = (title, cur) => {
    const r = ui.prompt(title, (cur ? 'Сейчас задано. ' : '') + 'Пусто — оставить, «-» — удалить.', ui.ButtonSet.OK_CANCEL);
    return r.getSelectedButton() === ui.Button.OK ? r.getResponseText().trim() : null;
  };
  const bot = ask('Telegram: токен бота (от @BotFather)', props.getProperty('TG_BOT_TOKEN')); if (bot === null) return;
  const chat = ask('Telegram: chat_id группы (например -1001234567890)', props.getProperty('TG_CHAT_ID')); if (chat === null) return;
  if (bot === '-') props.deleteProperty('TG_BOT_TOKEN'); else if (bot) props.setProperty('TG_BOT_TOKEN', bot);
  if (chat === '-') props.deleteProperty('TG_CHAT_ID'); else if (chat) props.setProperty('TG_CHAT_ID', chat);
  const b = props.getProperty('TG_BOT_TOKEN'), c = props.getProperty('TG_CHAT_ID');
  if (b && c) {
    notify_('✅ Коннектор: алерты подключены к этому чату.');
    ui.alert('Готово. Если бот добавлен в чат — там появилось тестовое сообщение.');
  } else {
    ui.alert('Сохранено. Алерты выключены, пока не заданы оба поля.');
  }
}

// ===================== ЗАПУСК =====================

function refreshAll(e) {
  runFrom_(2, !!(e && e.triggerUid));   // e — событие триггера: автообновление
}

function runFrom_(startRow, auto) {
  const props = runProps_();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    if (!auto) { toast_('Уже идёт обновление — дождитесь окончания.'); return; }
    // автообновление другого участника ещё идёт — не пропускаем свой прогон, а пробуем позже
    props.setProperty('RUN_AUTO', '1'); props.setProperty('RESUME_ROW', String(startRow));
    deleteTriggersFor_('continueRefresh');
    ScriptApp.newTrigger('continueRefresh').timeBased().after(5 * 60 * 1000).create();
    return;
  }
  try {
    startRun_(true);
    props.setProperty('RUN_AUTO', auto ? '1' : '0');
    props.deleteProperty('PENDING_ROWS');   // новый прогон — с чистого листа
    runLocked_(startRow);
  } finally { lock.releaseLock(); }
}

/** Продолжение после паузы или жёсткого обрыва (вызывается временным триггером). */
function continueRefresh() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {   // занято (например, прогоном другого участника) — продолжим свой чуть позже
    deleteTriggersFor_('continueRefresh');
    ScriptApp.newTrigger('continueRefresh').timeBased().after(2 * 60 * 1000).create();
    return;
  }
  try {
    deleteTriggersFor_('continueRefresh');
    startRun_(false);   // докачка продолжает тот же прогон
    const props = runProps_();
    const resume = props.getProperty('RESUME_ROW');
    if (resume) runLocked_(Number(resume));
    else runLocked_(2, pendingRows_());   // перепроверка строк, ждущих отчёт площадки (⏳)
  } finally { lock.releaseLock(); }
}

function pendingRows_() {
  try { return JSON.parse(runProps_().getProperty('PENDING_ROWS') || '[]'); } catch (e) { return []; }
}

/** onlyRows — перепроверить только эти строки (ждущие отчёт); иначе все строки начиная со startRow. */
/** Чьи строки выполняет этот прогон: свои личные + общие (общие по расписанию — только у SHARED_RUNNER). */
function rowIsMine_(row, me, auto) {
  const owner = rowOwner_(row);
  if (owner) return owner === me;
  if (!auto) return true;
  const runner = PropertiesService.getScriptProperties().getProperty('SHARED_RUNNER');
  return !runner || runner === me;
}

function runLocked_(startRow, onlyRows) {
  RUN_DEADLINE = Date.now() + MAX_RUNTIME_MS;
  const props = runProps_();
  const me = me_();
  const auto = props.getProperty('RUN_AUTO') === '1';
  restoreAllWrites_();
  let pending = pendingRows_();

  // «Сторож»: если Google убьёт выполнение жёстко, триггер поднимет цепочку
  deleteTriggersFor_('continueRefresh');
  ScriptApp.newTrigger('continueRefresh').timeBased().after(WATCHDOG_MS).create();

  const sh = getConfigSheet_();
  const last = sh.getLastRow();
  const rows = [];
  for (let r = Math.max(2, startRow); r <= last; r++) if (!onlyRows || onlyRows.indexOf(r) >= 0) rows.push(r);
  pending = pending.filter(r => rows.indexOf(r) < 0);   // эти строки сейчас выполнятся заново
  const savePending = () => { if (pending.length) props.setProperty('PENDING_ROWS', JSON.stringify(pending)); else props.deleteProperty('PENDING_ROWS'); };
  // нехватка времени: обычный прогон продолжится со строки r; перепроверка «⏳» — вернёт оставшиеся строки в ожидание,
  // чтобы не перезапускать строки, которые уже выполнились в основном прогоне
  const pause = k => {
    if (onlyRows) {
      pending = pending.concat(rows.slice(k));
      savePending();
      props.deleteProperty('RESUME_ROW');
      deleteTriggersFor_('continueRefresh');
      ScriptApp.newTrigger('continueRefresh').timeBased().after(60 * 1000).create();
    } else { savePending(); scheduleResume_(rows[k]); }
  };

  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    const row = sh.getRange(r, 1, 1, HEADERS.length).getValues()[0];
    if (row[COL.ON - 1] !== true || !String(row[COL.SOURCE - 1]).trim()) continue;
    if (!rowIsMine_(row, me, auto)) continue;   // чужая личная строка — её выполнит владелец
    if (RUN_DEADLINE - Date.now() < ROW_TIME_RESERVE_MS) { pause(k); return; }
    props.setProperty('RESUME_ROW', String(r));   // маркер ДО запуска строки
    const res = runRow_(sh, r, row);
    if (res === 'RESUME') { pause(k); return; }
    if (res === 'PENDING') { pending.push(r); continue; }
    if (res && res.error) pushError_('Строка ' + r + ' [' + row[COL.SOURCE - 1] + ' → ' + row[COL.SHEET - 1] + ']: ' + res.error);
  }

  // пока есть время — перепроверяем ждущие строки сами (площадки готовят отчёты параллельно), не дожидаясь триггера
  while (pending.length && RUN_DEADLINE - Date.now() > ROW_TIME_RESERVE_MS + ASYNC_POLL_MS) {
    Utilities.sleep(ASYNC_POLL_MS);
    const still = [];
    for (const r of pending) {
      const row = sh.getRange(r, 1, 1, HEADERS.length).getValues()[0];
      if (row[COL.ON - 1] !== true || !String(row[COL.SOURCE - 1]).trim()) continue;
      const res = runRow_(sh, r, row);
      if (res === 'PENDING' || res === 'RESUME') still.push(r);
      else if (res && res.error) pushError_('Строка ' + r + ' [' + row[COL.SOURCE - 1] + ' → ' + row[COL.SHEET - 1] + ']: ' + res.error);
    }
    pending = still;
  }

  props.deleteProperty('RESUME_ROW');
  savePending();
  if (pending.length) {   // остались отчёты, которые площадка ещё формирует — перепроверим только их
    deleteTriggersFor_('continueRefresh');
    ScriptApp.newTrigger('continueRefresh').timeBased().after(PENDING_RECHECK_MS).create();
    toast_('Ждём отчёты площадок (строки ' + pending.join(', ') + ') — перепроверю через минуту.');
    return;
  }
  deleteTriggersFor_('continueRefresh');
  clearAttempts_();
  try { checkStale_(); } catch (e) { console.error(e); }
  try { buildComparisons_(); } catch (e) { pushError_('📈 Сравнение: ' + String(e && e.message || e).slice(0, 300)); }
  try { sendEmails_(auto); } catch (e) { pushError_('📧 Рассылка: ' + String(e && e.message || e).slice(0, 300)); }
  flushErrors_();   // ошибки рассылки попадут в ту же Telegram-сводку
  toast_('Обновление завершено.');
}

/** Новая метка прогона (fresh) или продолжение прежней. */
function startRun_(fresh) {
  const props = runProps_();
  RUN_ID = (!fresh && props.getProperty('RUN_ID')) || Utilities.getUuid();
  props.setProperty('RUN_ID', RUN_ID);
  if (fresh) {   // забытые задания асинхронных отчётов (параметры строки поменялись) — удаляем через сутки
    const up = PropertiesService.getUserProperties();
    up.getKeys().forEach(k => {
      if (k.indexOf('ASYNC_') !== 0) return;
      let job = null;
      try { job = JSON.parse(up.getProperty(k)); } catch (ignore) {}
      if (!job || Date.now() - (job.created || 0) > 864e5) up.deleteProperty(k);
    });
  }
}

function scheduleResume_(r) {
  const props = runProps_();
  props.setProperty('RESUME_ROW', String(r));
  deleteTriggersFor_('continueRefresh');
  ScriptApp.newTrigger('continueRefresh').timeBased().after(60 * 1000).create();
  toast_('Лимит времени близко — продолжу со строки ' + r + ' примерно через минуту.');
}

function refreshSelected() {
  const sh = getConfigSheet_();
  const active = SpreadsheetApp.getActiveSheet();
  if (active.getName() !== CONFIG_SHEET) throw new Error('Выделите строку на листе «' + CONFIG_SHEET + '»');
  const r = active.getActiveCell().getRow();
  if (r < 2) throw new Error('Выделите строку с отчётом (не заголовок)');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('Сейчас идёт другое обновление — попробуйте через минуту.');
  try {
    RUN_DEADLINE = Date.now() + MAX_RUNTIME_MS;
    // повтор после ⏸ продолжает прежний прогон (тот же офлайн-отчёт Директа), иначе — новый
    startRun_(!runProps_().getProperty('ATT_' + r));
    const row = sh.getRange(r, 1, 1, HEADERS.length).getValues()[0];
    const owner = rowOwner_(row);
    if (owner && owner !== me_()) throw new Error('Это личная строка ' + owner + ' — её обновляет владелец (его доступы). Чтобы сделать её общей, очистите «Чьи доступы».');
    let res = runRow_(sh, r, row, true);   // при нехватке времени статус ⏸ попросит повторить вручную
    // отчёт DV360/CM360 ещё формируется — подождём его в этом же запуске, пока есть время
    while (res === 'PENDING' && RUN_DEADLINE - Date.now() > ROW_TIME_RESERVE_MS + ASYNC_POLL_MS) {
      Utilities.sleep(ASYNC_POLL_MS);
      res = runRow_(sh, r, sh.getRange(r, 1, 1, HEADERS.length).getValues()[0], true);
    }
  } finally { lock.releaseLock(); }
}

/** Возвращает null (ок), 'RESUME' (нужна докачка) или {error}. */
function runRow_(sh, r, row, manual) {
  const props = runProps_();
  TOKEN_SCOPE = rowOwner_(row) ? 'personal' : 'shared';   // личная строка — сначала личные токены
  const attKey = 'ATT_' + r;
  const attempts = Number(props.getProperty(attKey) || 0) + 1;
  props.setProperty(attKey, String(attempts));
  const t0 = Date.now(), prevStatus = String(row[COL.STATUS - 1] || '');
  let cfg = null;
  sh.getRange(r, COL.STATUS).setValue('⏳ Загрузка…');
  SpreadsheetApp.flush();
  try {
    cfg = parseRow_(row);
    if (sheetUsers_(sh, cfg.sheet) > 1) cfg.sharedKey = cfg.account ? cfg.source + ':' + cfg.account : cfg.source;
    // суммы → BASE_CURRENCY (если задан fx_from), затем расчётные метрики calc=…
    const table = applyCalc_(convertCurrency_(cfg.connector(cfg), cfg), cfg.calc);
    const written = writeTable_(cfg.sheet, table, { from: cfg.from, to: cfg.to }, cfg);
    const note = written === 'EMPTY' ? ' (данных нет — лист не менялся)' : '';
    const drop = rowDrop_(row, cfg, table.rows.length);   // резкое падение числа строк — повод проверить источник
    sh.getRange(r, COL.STATUS, 1, 3).setValues([[(table.warning ? '⚠ ' + table.warning + '  ' : '✅ OK  ') +
      showDate_(cfg.from, cfg.dateFormat) + ' → ' + showDate_(cfg.to, cfg.dateFormat) + note + (drop ? '  ⚠ ' + drop : ''), new Date(), table.rows.length]]);
    props.deleteProperty(attKey);
    const problem = [table.warning, drop].filter(Boolean).join('; ');
    logRun_(r, row, cfg, written === 'EMPTY' ? 'EMPTY' : table.warning ? 'PARTIAL' : 'SUCCESS', table.rows.length, t0, problem);
    return problem ? { error: '⚠ ' + problem } : null;
  } catch (e) {
    const msg = String(e && e.message || e);
    if (msg === 'ASYNC_PENDING') {   // площадка ещё формирует отчёт — это не попытка, а ожидание
      if (attempts > 1) props.setProperty(attKey, String(attempts - 1)); else props.deleteProperty(attKey);
      if (prevStatus.indexOf('⏳ Площадка') !== 0) logRun_(r, row, cfg, 'WAITING', '', t0, 'площадка формирует отчёт');   // одна запись на ожидание, не на каждую проверку
      sh.getRange(r, COL.STATUS).setValue(manual
        ? '⏳ Площадка формирует отчёт — нажмите «Обновить выбранную строку» ещё раз через пару минут'
        : '⏳ Площадка формирует отчёт — проверю через минуту (до ' + Math.round(ASYNC_MAX_MS / 60000) + ' мин)');
      SpreadsheetApp.flush();
      return 'PENDING';
    }
    if (msg === 'TIME_BUDGET') {
      if (attempts >= MAX_ROW_ATTEMPTS) {
        props.deleteProperty(attKey);
        const err = 'Не уложился в лимит времени за ' + MAX_ROW_ATTEMPTS + ' попытки — сузьте период или уберите разбивки';
        sh.getRange(r, COL.STATUS, 1, 3).setValues([['❌ ' + err, new Date(), '']]);
        logRun_(r, row, cfg, 'FAILED', '', t0, err);
        return { error: err };
      }
      sh.getRange(r, COL.STATUS).setValue(manual
        ? '⏸ Не хватило времени — нажмите «Обновить выбранную строку» ещё раз (попытка ' + (attempts + 1) + ' из ' + MAX_ROW_ATTEMPTS + ')'
        : '⏸ Не хватило времени — продолжу через минуту (попытка ' + (attempts + 1) + ')');
      SpreadsheetApp.flush();
      logRun_(r, row, cfg, 'PAUSED', '', t0, 'не хватило времени, попытка ' + attempts + ' из ' + MAX_ROW_ATTEMPTS);
      return 'RESUME';
    }
    props.deleteProperty(attKey);
    console.error(e);
    const err = msg.slice(0, 500);
    sh.getRange(r, COL.STATUS, 1, 3).setValues([['❌ ' + err, new Date(), '']]);
    logRun_(r, row, cfg, 'FAILED', '', t0, err);
    return { error: err };
  }
}

// ===================== ЖУРНАЛ ЗАПУСКОВ =====================
const LOG_HEADERS = ['Начало', 'Прогон', 'Кто запускал', 'Строка', 'Источник', 'Аккаунт', 'Лист', 'Период', 'Статус', 'Строк', 'Секунд', 'Сообщение'];

function isServiceSheet_(name) {
  return [CONFIG_SHEET, RATES_SHEET, EMAIL_SHEET, COMPARE_SHEET, LOG_SHEET].indexOf(name) >= 0 || String(name).indexOf('⟲ копия ') === 0;
}

function logSheet_() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(LOG_SHEET);
  if (!sh) {
    sh = ss.insertSheet(LOG_SHEET);
    sh.getRange(1, 1, 1, LOG_HEADERS.length).setValues([LOG_HEADERS]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function openRunLog() {
  const sh = logSheet_();
  SpreadsheetApp.getActive().setActiveSheet(sh);
  toast_('Журнал: SUCCESS — данные записаны, PARTIAL — с предупреждением (обрезка по max_rows и т.п.), EMPTY — площадка не вернула данных, ' +
    'WAITING — площадка готовит отчёт, PAUSED — не хватило времени, продолжу, FAILED — ошибка. Хранятся последние ' + LOG_MAX_ROWS + ' записей.');
}

/** Запись в журнал. Сбой журнала не должен ломать выгрузку — только в консоль. */
function logRun_(r, row, cfg, status, rows, t0, msg) {
  try {
    const sh = logSheet_();
    const last = Math.max(1, sh.getLastRow());
    const period = cfg ? showDate_(cfg.from, cfg.dateFormat) + ' → ' + showDate_(cfg.to, cfg.dateFormat) : String(row[COL.PERIOD - 1] || '');
    sh.getRange(last + 1, 1, 1, LOG_HEADERS.length).setValues([[new Date(t0), String(RUN_ID || '').slice(0, 8), me_(), r,
      String(row[COL.SOURCE - 1] || '').trim().toUpperCase(), safeCell_(String(row[COL.ACCOUNT - 1] || '').trim()),
      safeCell_(cfg ? cfg.sheet : String(row[COL.SHEET - 1] || '')), period, status, rows,
      Math.round((Date.now() - t0) / 100) / 10, safeCell_(String(msg || '').slice(0, 500))]]);
    const extra = last - LOG_MAX_ROWS;   // last+1 — новая строка; записей last, держим не больше LOG_MAX_ROWS
    if (extra >= 100) sh.deleteRows(2, extra);   // удаляем пачкой, а не по одной
  } catch (e) { console.error('Журнал: ' + e); }
}

/** Ключ строки «Отчётов» для истории успехов: владелец + источник + аккаунт + лист (номер строки может смениться). */
function okKey_(row) {
  return 'OK_' + hash_([rowOwner_(row), String(row[COL.SOURCE - 1] || '').trim().toUpperCase(),
    String(row[COL.ACCOUNT - 1] || '').trim(), String(row[COL.SHEET - 1] || '').trim()].join('|'));
}

function okRecord_(row) {
  try { return JSON.parse(PropertiesService.getScriptProperties().getProperty(okKey_(row)) || 'null'); } catch (e) { return null; }
}

/** Запоминает успех строки; возвращает текст предупреждения, если строк резко меньше, чем в прошлый раз за тот же период. */
function rowDrop_(row, cfg, n) {
  const prev = okRecord_(row);
  PropertiesService.getScriptProperties().setProperty(okKey_(row), JSON.stringify({ t: Date.now(), rows: n, period: cfg.period }));
  if (!prev || prev.period !== cfg.period || !(prev.rows >= ROW_DROP_MIN)) return '';
  if (n >= prev.rows * (1 - ROW_DROP_PCT / 100)) return '';
  return 'строк ' + n + ' вместо ' + prev.rows + ' в прошлый раз (−' + Math.round((1 - n / prev.rows) * 100) + '%) — проверьте фильтры и доступы';
}

/** Конец прогона: включённые строки, которые давно не обновлялись успешно (у любого участника), — в Telegram-сводку, раз в сутки на строку. */
function checkStale_() {
  const sh = getConfigSheet_();
  const last = sh.getLastRow();
  if (last < 2) return;
  const props = PropertiesService.getScriptProperties();
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  sh.getRange(2, 1, last - 1, HEADERS.length).getValues().forEach((row, i) => {
    if (row[COL.ON - 1] !== true || !String(row[COL.SOURCE - 1]).trim()) return;
    const rec = okRecord_(row);
    if (!rec || !rec.t) return;   // ещё ни разу не было успеха (или до v2.18) — сравнивать не с чем
    const hours = (Date.now() - rec.t) / 36e5;
    if (hours < STALE_HOURS || (rec.alerted && Date.now() - rec.alerted < 864e5)) return;
    rec.alerted = Date.now();
    props.setProperty(okKey_(row), JSON.stringify(rec));
    const owner = rowOwner_(row);
    pushError_('⏰ Строка ' + (i + 2) + ' [' + row[COL.SOURCE - 1] + ' → ' + (row[COL.SHEET - 1] || row[COL.SOURCE - 1]) + ']: данные не обновлялись ' +
      (hours >= 48 ? Math.floor(hours / 24) + ' дн.' : Math.floor(hours) + ' ч') + ' (последний успех ' + Utilities.formatDate(new Date(rec.t), tz, 'dd.MM.yyyy HH:mm') + ')' +
      (owner ? ' — личная строка ' + owner + ', проверьте её автообновление' : ''));
  });
}

/** Сколько строк настроек пишут в этот лист (включённые и выключенные — чтобы ключ не «прыгал»). */
function sheetUsers_(sh, sheetName) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  return sh.getRange(2, COL.SOURCE, last - 1, COL.SHEET - COL.SOURCE + 1).getValues().filter(v => {
    const src = String(v[0]).trim().toUpperCase();
    return src && (String(v[COL.SHEET - COL.SOURCE]).trim() || src) === sheetName;
  }).length;
}

function parseRow_(row) {
  const source = String(row[COL.SOURCE - 1]).trim().toUpperCase();
  const connector = CONNECTORS[source];
  if (!connector) throw new Error('Неизвестный источник «' + source + '». Допустимо: ' + Object.keys(CONNECTORS).join(', '));
  const rawPeriod = row[COL.PERIOD - 1];
  const period = resolvePeriod_(typeof rawPeriod === 'string' ? rawPeriod.trim() : rawPeriod);
  const extra = parseExtra_(row[COL.EXTRA - 1]);
  const mode = String(extra.mode || '').toLowerCase();
  delete extra.mode;   // служебный параметр (upsert / replace), в API не передаётся
  // перевод валюты (служебные, в API не передаются): fx_from=KZT, fx_rate=470, fx_columns=spend,cpc
  const fx = { from: String(extra.fx_from || '').trim().toUpperCase(), rate: 0, columns: splitList_(extra.fx_columns) };
  if (!fx.from && AUTO_FX && FX_AUTO_SOURCES.indexOf(source) >= 0) fx.from = 'AUTO';   // валюта — из API кабинета
  if (fx.from === 'NONE') fx.from = '';
  if (fx.from === 'AUTO' && FX_AUTO_SOURCES.indexOf(source) < 0) {
    throw new Error('fx_from=auto: валюту кабинета умею узнавать у ' + FX_AUTO_SOURCES.join(', ') + '; для ' + source + ' укажите её, например fx_from=KZT');
  }
  if (fx.from && fx.from !== 'AUTO' && !/^[A-Z]{3}$/.test(fx.from)) throw new Error('fx_from=' + extra.fx_from + ': код валюты из 3 букв (например KZT), auto или none');
  if (extra.fx_rate !== undefined) {
    fx.rate = Number(String(extra.fx_rate).replace(',', '.'));
    if (!(fx.rate > 0)) throw new Error('fx_rate=' + extra.fx_rate + ': сколько единиц валюты за 1 ' + BASE_CURRENCY + ', например 470');
    if (!fx.from) throw new Error('fx_rate задан без fx_from — укажите валюту кабинета, например fx_from=KZT');
  }
  delete extra.fx_from; delete extra.fx_rate; delete extra.fx_columns;
  const calc = extra.calc ? parseCalc_(extra.calc) : [];   // расчётные метрики: calc=cpc=spend/clicks, roas=revenue/spend
  delete extra.calc;
  const dateFormat = extra.date_format || '';
  delete extra.date_format;   // служебный: формат дат на листе, в API не передаётся
  if (dateFormat && !/^[dmy]+([-.\/ ][dmy]+)*$/i.test(dateFormat)) throw new Error('date_format=' + dateFormat + ': например dd-mm-yyyy или yyyy-mm-dd');
  if (['', 'upsert', 'replace'].indexOf(mode) < 0) throw new Error('mode=' + mode + ': допустимо upsert или replace');
  return {
    source: source,
    connector: connector,
    account: String(row[COL.ACCOUNT - 1] || '').trim(),
    sheet: String(row[COL.SHEET - 1] || '').trim() || source,
    from: period.from,
    to: period.to,
    period: (typeof rawPeriod === 'string' && rawPeriod.trim() ? rawPeriod.trim() : 'LAST_30_DAYS').toUpperCase().replace(/\s+/g, ''),
    dateFormat: dateFormat,
    fx: fx,
    calc: calc,
    level: String(row[COL.LEVEL - 1] || '').trim(),
    dims: splitList_(row[COL.DIMS - 1]),
    metrics: SQL_SOURCES[source] ? [] : splitList_(row[COL.METRICS - 1]),
    raw: String(row[COL.METRICS - 1] || '').trim(),   // для SA360 / BigQuery / JDBC — запрос целиком
    extra: extra,
    mode: mode
  };
}

// ===================== META ADS =====================

function metaAds_(c) {
  const token = getToken_('META_TOKEN');
  const acc = 'act_' + c.account.replace(/^act_/, '');
  if (!/^act_\d+$/.test(acc)) throw new Error('ID кабинета Meta должен быть вида act_123456 или 123456');

  const fields = c.metrics.length ? c.metrics : ['campaign_name', 'impressions', 'clicks', 'spend', 'ctr', 'cpc', 'actions'];
  const params = Object.assign({
    level: c.level || 'campaign',
    fields: fields.join(','),
    time_range: JSON.stringify({ since: c.from, until: c.to }),
    time_increment: '1',
    limit: '500'
  }, c.extra);
  if (c.dims.length) params.breakdowns = c.dims.join(',');

  const daily = String(params.time_increment) === '1';
  const opts = { headers: { Authorization: 'Bearer ' + token } };   // токен — в заголовке, не в URL
  const objs = [];
  // Meta ограничивает объём данных на запрос (ошибка 100/1487534): дневную разбивку берём кусками по 30 дней.
  // Свои time_range / time_ranges / date_preset в доп. параметрах и недневная разбивка — одним запросом, как задано.
  const ownRange = ['time_range', 'time_ranges', 'date_preset'].some(k => c.extra[k] !== undefined);
  const chunks = daily && !ownRange ? splitRange_(c.from, c.to, 30) : [null];
  chunks.forEach(range => {
    const p = range ? Object.assign({}, params, { time_range: JSON.stringify({ since: range[0], until: range[1] }) }) : params;
    let url = 'https://graph.facebook.com/' + META_API_VERSION + '/' + acc + '/insights?' + qs_(p);
    while (url) {
      checkTime_();
      const j = fetchJson_(url, opts);
      (j.data || []).forEach(rec => objs.push(flattenMeta_(rec, daily)));
      url = j.paging && j.paging.next ? j.paging.next : null;
      // токен уходит в заголовке — не отправляем его на чужой хост, если в ответе подменена ссылка
      if (url && url.indexOf('https://graph.facebook.com/') !== 0) throw new Error('Meta вернула недопустимую ссылку следующей страницы — выгрузка остановлена.');
    }
  });
  return recordsToTable_(objs, ['date_start'].concat(c.dims, fields));
}

/** Разворачивает массивы вида actions: [{action_type, value}] в колонки actions:purchase и т.п. */
function flattenMeta_(rec, daily) {
  const out = { date_start: rec.date_start };
  Object.keys(rec).forEach(k => {
    if (k === 'date_start' || (daily && k === 'date_stop')) return;
    const v = rec[k];
    if (Array.isArray(v)) {
      let expanded = false;
      v.forEach(item => {
        if (item && item.action_type !== undefined) { out[k + ':' + item.action_type] = item.value; expanded = true; }
      });
      if (!expanded) out[k] = JSON.stringify(v);
    } else if (v !== null && typeof v === 'object') {
      out[k] = JSON.stringify(v);
    } else {
      out[k] = v;
    }
  });
  return out;
}

// ===================== TIKTOK ADS =====================

function tiktokAds_(c) {
  const token = getToken_('TIKTOK_TOKEN');
  if (!/^\d+$/.test(c.account)) throw new Error('Укажите advertiser_id TikTok (только цифры)');
  const dims = c.dims.length ? c.dims : ['campaign_id', 'stat_time_day'];
  const metrics = c.metrics.length ? c.metrics : ['campaign_name', 'spend', 'impressions', 'clicks', 'ctr', 'cpc', 'conversion'];

  const objs = [];
  const chunks = splitRange_(c.from, c.to, 30);
  for (let ci = 0; ci < chunks.length; ci++) {
    checkTime_();
    const range = chunks[ci];
    let page = 1;
    let totalPages = 1;
    do {
      checkTime_();
      const params = Object.assign({
        advertiser_id: c.account,
        report_type: 'BASIC',
        data_level: c.level || 'AUCTION_CAMPAIGN',
        dimensions: JSON.stringify(dims),
        metrics: JSON.stringify(metrics),
        start_date: range[0],
        end_date: range[1],
        page: String(page),
        page_size: '1000'
      }, apiExtra_(c.extra));
      const j = fetchJson_((isSandbox_(c.extra) ? TIKTOK_SANDBOX_API : TIKTOK_API) + '/report/integrated/get/?' + qs_(params), { headers: { 'Access-Token': token } });
      if (j.code !== 0) throw new Error('TikTok: ' + j.message + ' (code ' + j.code + ')');
      (j.data.list || []).forEach(it => {
        const o = Object.assign({}, it.dimensions, it.metrics);
        if (o.stat_time_day) o.stat_time_day = String(o.stat_time_day).slice(0, 10);
        if (o.stat_time_hour) o.stat_time_hour = String(o.stat_time_hour).slice(0, 16);
        objs.push(o);
      });
      totalPages = (j.data.page_info && j.data.page_info.total_page) || 1;
      page++;
    } while (page <= totalPages);
  }
  return recordsToTable_(objs, dims.concat(metrics));
}

// ===================== GOOGLE ANALYTICS 4 =====================

function ga4_(c) {
  if (typeof AnalyticsData === 'undefined') {
    throw new Error('Не подключён сервис AnalyticsData. Редактор скриптов → «Сервисы» (+) → Google Analytics Data API');
  }
  const property = 'properties/' + c.account.replace(/^properties\//, '');
  const dims = c.dims.length ? c.dims : ['date', 'sessionDefaultChannelGroup'];
  const metrics = c.metrics.length ? c.metrics : ['sessions', 'totalUsers', 'newUsers', 'keyEvents', 'totalRevenue'];
  const headers = dims.concat(metrics);
  const rows = [];
  const limit = 100000;
  let offset = 0;
  while (true) {
    checkTime_();
    const req = {
      dateRanges: [{ startDate: c.from, endDate: c.to }],
      dimensions: dims.map(name => ({ name: name })),
      metrics: metrics.map(name => ({ name: name })),
      limit: limit,
      offset: offset
    };
    const res = AnalyticsData.Properties.runReport(req, property);
    (res.rows || []).forEach(r => {
      const d = (r.dimensionValues || []).map((v, i) => dims[i] === 'date' ? ymd_(v.value) : v.value);
      const m = (r.metricValues || []).map(v => v.value);
      rows.push(d.concat(m).map((v, i) => normalize_(headers[i], v)));
    });
    offset += limit;
    if (!res.rows || offset >= (res.rowCount || 0)) break;
  }
  return { headers: headers, rows: rows };
}

// ===================== GOOGLE SEARCH CONSOLE =====================

function searchConsole_(c) {
  if (!c.account) throw new Error('Укажите ресурс: sc-domain:example.com или https://example.com/');
  const dims = c.dims.length ? c.dims : ['date', 'query'];
  const maxRows = numParam_(c.extra, 'max_rows', 100000, 1, 1000000, true);
  const url = 'https://searchconsole.googleapis.com/webmasters/v3/sites/' + encodeURIComponent(c.account) + '/searchAnalytics/query';
  const pageSize = 25000;
  const rows = [];
  let startRow = 0;
  let truncated = false;
  while (true) {
    checkTime_();
    const body = {
      startDate: c.from,
      endDate: c.to,
      dimensions: dims,
      type: c.level || 'web',
      dataState: c.extra.dataState || 'final',
      rowLimit: pageSize,
      startRow: startRow
    };
    const j = fetchJson_(url, {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify(body),
      headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() }
    });
    const part = j.rows || [];
    part.forEach(r => rows.push(r.keys.concat([r.clicks, r.impressions, r.ctr, r.position])));
    if (part.length < pageSize) break;
    if (rows.length >= maxRows) { truncated = true; break; }   // дальше есть ещё строки
    startRow += pageSize;
  }
  if (rows.length > maxRows) truncated = true;
  return {
    headers: dims.concat(['clicks', 'impressions', 'ctr', 'position']),
    rows: rows.slice(0, maxRows),
    // GSC сортирует по кликам, не по дате: обрезка теряет «хвостовые» запросы во всех днях периода
    warning: truncated ? 'Search Console: обрезано до ' + maxRows + ' строк (max_rows) — данные неполные. ' +
      'Увеличьте max_rows, сократите период или уберите разбивки' : ''
  };
}

// ===================== ЯНДЕКС ДИРЕКТ =====================

/**
 * Имя отчёта Директа: gs_ + 16 hex-символов SHA-256 от параметров и метки прогона.
 * Докачка внутри прогона (201/202 → продолжение через минуту) попадает в тот же офлайн-отчёт,
 * а новый прогон (в том числе повторный в тот же день) получает свежие данные, а не сохранённый отчёт.
 */
function directReportName_(params) {
  const copy = Object.assign({}, params);
  delete copy.ReportName;
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(copy) + '|' + RUN_ID, Utilities.Charset.UTF_8);
  return 'gs_' + bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('').slice(0, 16);
}

function yandexDirect_(c) {
  const token = getToken_('YANDEX_TOKEN');
  const fields = uniq_(c.dims.concat(c.metrics.length ? c.metrics
    : (c.dims.length ? [] : ['Date', 'CampaignName']).concat(['Impressions', 'Clicks', 'Cost', 'Ctr', 'AvgCpc', 'Conversions'])));

  const params = {
    SelectionCriteria: { DateFrom: c.from, DateTo: c.to },
    FieldNames: fields,
    ReportName: '',   // заполняется ниже хэшем параметров
    ReportType: c.level || 'CAMPAIGN_PERFORMANCE_REPORT',
    DateRangeType: 'CUSTOM_DATE',
    Format: 'TSV',
    IncludeVAT: String(c.extra.vat || 'NO').toUpperCase(),
    IncludeDiscount: 'NO'
  };
  if (c.extra.goals) params.Goals = splitList_(c.extra.goals).map(Number).filter(n => !isNaN(n));
  if (c.extra.attribution) params.AttributionModels = splitList_(c.extra.attribution);
  // campaign_id=123,456 — только эти кампании (в песочнице Директа отчёт возможен только по одной кампании)
  if (c.extra.campaign_id) {
    const ids = splitList_(c.extra.campaign_id).map(s => String(s).trim()).filter(Boolean);
    if (!ids.length || ids.some(s => !/^\d+$/.test(s))) throw new Error('campaign_id: номера кампаний Директа через запятую, только цифры');
    params.SelectionCriteria.Filter = [{ Field: 'CampaignId', Operator: 'IN', Values: ids }];
  }
  params.ReportName = directReportName_(params);

  const headers = {
    Authorization: 'Bearer ' + token,
    'Accept-Language': 'ru',
    processingMode: 'auto',
    returnMoneyInMicros: 'false',
    skipReportHeader: 'true',
    skipReportSummary: 'true'
  };
  if (c.account) headers['Client-Login'] = c.account;   // нужно только агентским аккаунтам

  const opt = {
    method: 'post',
    contentType: 'application/json; charset=utf-8',
    payload: JSON.stringify({ params: params }),
    headers: headers,
    muteHttpExceptions: true
  };

  // дедлайн привязан к общему бюджету прогона
  const deadline = Math.min(Date.now() + 3 * 60 * 1000, RUN_DEADLINE ? RUN_DEADLINE - CHECK_MARGIN_MS : Infinity);
  while (true) {
    checkTime_();
    const resp = UrlFetchApp.fetch(isSandbox_(c.extra) ? YANDEX_DIRECT_SANDBOX_REPORTS_URL : YANDEX_DIRECT_REPORTS_URL, opt);
    const code = resp.getResponseCode();
    if (code === 200) {
      const lines = resp.getContentText().split('\n').filter(l => l.trim() !== '');
      if (!lines.length) return { headers: fields, rows: [] };
      const head = lines[0].split('\t');
      const rows = lines.slice(1).map(l => l.split('\t').map((v, i) => v === '--' ? '' : normalize_(head[i], v)));
      return { headers: head, rows: rows };
    }
    if (code === 201 || code === 202) {   // отчёт формируется в офлайне — ждём
      const h = lowerKeys_(resp.getHeaders());
      const wait = Math.min(Number(h.retryin || 10), 60);
      if (Date.now() + wait * 1000 > deadline) throw new Error('TIME_BUDGET');   // авто-докачка через минуту
      Utilities.sleep(wait * 1000);
      continue;
    }
    let msg = resp.getContentText();
    try {
      const e = JSON.parse(msg).error;
      msg = e.error_string + (e.error_detail ? ': ' + e.error_detail : '') + ' (код ' + e.error_code + ')';
    } catch (ignore) { msg = msg.slice(0, 300); }
    throw new Error('Директ: ' + msg);
  }
}

// ===================== ЯНДЕКС МЕТРИКА =====================

function yandexMetrika_(c) {
  const token = getToken_('YANDEX_TOKEN');
  if (!/^\d+$/.test(c.account)) throw new Error('Укажите номер счётчика Метрики (только цифры)');
  const pre = s => s.indexOf(':') >= 0 ? s : 'ym:s:' + s;
  const dims = (c.dims.length ? c.dims : ['date', 'lastsignTrafficSource']).map(pre);
  const metrics = (c.metrics.length ? c.metrics : ['visits', 'users', 'pageviews', 'bounceRate', 'avgVisitDurationSeconds']).map(pre);
  const headers = dims.concat(metrics).map(h => h.replace(/^ym:[a-z]+:/, ''));

  const rows = [];
  const limit = 100000;
  let offset = 1;
  while (true) {
    checkTime_();
    const params = Object.assign({
      ids: c.account,
      dimensions: dims.join(','),
      metrics: metrics.join(','),
      date1: c.from,
      date2: c.to,
      accuracy: 'full',
      limit: String(limit),
      offset: String(offset)
    }, c.extra);
    const j = fetchJson_(YANDEX_METRIKA_URL + '?' + qs_(params), { headers: { Authorization: 'OAuth ' + token } });
    (j.data || []).forEach(d => {
      const row = d.dimensions.map(x => x.name).concat(d.metrics);
      rows.push(row.map((v, i) => normalize_(headers[i], v)));
    });
    offset += limit;
    if (!j.data || !j.data.length || offset > (j.total_rows || 0)) break;
  }
  return { headers: headers, rows: rows };
}

// ===================== APPSFLYER (Pull API, агрегированные отчёты, CSV) =====================

const APPSFLYER_API = 'https://hq1.appsflyer.com/api/agg-data/export/app/';

function appsFlyer_(c) {
  const token = getToken_('APPSFLYER_TOKEN');
  if (!c.account) throw new Error('Укажите app id AppsFlyer: id123456789 (iOS) или com.company.app (Android)');
  const report = c.level || 'partners_by_date_report';
  if (!/^[a-z_]+$/.test(report)) throw new Error('Тип отчёта AppsFlyer: partners_by_date_report, geo_by_date_report, daily_report…');
  const params = Object.assign({ from: c.from, to: c.to }, c.extra);
  const url = APPSFLYER_API + encodeURIComponent(c.account) + '/' + report + '/v5?' + qs_(params);
  const rows = Utilities.parseCsv(fetchText_(url, { headers: { Authorization: 'Bearer ' + token } }));
  if (rows.length < 2) return { headers: ['date'], rows: [] };   // пусто или «No data available»
  const headers = rows[0].map(snake_);                         // «Media Source (pid)» → media_source_pid
  return {
    headers: headers,
    rows: rows.slice(1).filter(r => r.some(v => v !== ''))
      .map(r => headers.map((h, i) => normalize_(h, r[i] === undefined ? '' : r[i])))
  };
}

/** «Media Source (pid)» → media_source_pid, «Date» → date. */
function snake_(h) {
  return String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

/** GET с повторами при лимитах, возвращает текст ответа (CSV). */
function fetchText_(url, options) {
  const opt = Object.assign({ muteHttpExceptions: true }, options || {});
  for (let attempt = 0; attempt < 4; attempt++) {
    checkTime_();
    const resp = UrlFetchApp.fetch(url, opt);
    const code = resp.getResponseCode();
    const text = resp.getContentText();
    if (code === 429 || code >= 500) {
      if (attempt < 3) Utilities.sleep(2000 * Math.pow(2, attempt));
      continue;
    }
    if (code >= 400) throw new Error('HTTP ' + code + ': ' + text.slice(0, 300));
    return text;
  }
  throw new Error('Сервис перегружен или недоступен (несколько повторов подряд). Попробуйте позже.');
}

// ===================== ADJUST (Report Service API) =====================

const ADJUST_API = 'https://automate.adjust.com/reports-service/report';

function adjust_(c) {
  const token = getToken_('ADJUST_TOKEN');
  // дата в Adjust — измерение day; в таблице она становится колонкой date (история по датам)
  const dims = (c.dims.length ? c.dims : ['day', 'partner_name', 'campaign']).map(d => d === 'date' ? 'day' : d);
  const metrics = c.metrics.length ? c.metrics : ['installs', 'clicks', 'impressions', 'sessions'];
  const params = Object.assign({
    dimensions: dims.join(','),
    metrics: metrics.join(','),
    date_period: c.from + ':' + c.to,
    format_dates: 'false'   // даты в ISO: 2026-10-01
  }, c.extra);
  if (c.account) params.app_token__in = c.account.replace(/\s+/g, '');
  const j = fetchJson_(ADJUST_API + '?' + qs_(params), { headers: { Authorization: 'Bearer ' + token } });
  const list = j.rows || [];
  const headers = uniq_(dims.concat(metrics)).map(h => h === 'day' ? 'date' : h);
  const keys = uniq_(dims.concat(metrics));
  return { headers: headers, rows: list.map(r => keys.map((k, i) => normalize_(headers[i], r[k] === undefined || r[k] === null ? '' : String(r[k])))) };
}

// ===================== CALLRAIL (звонки) =====================

const CALLRAIL_API = 'https://api.callrail.com/v3/a/';

function callRail_(c) {
  const token = getToken_('CALLRAIL_TOKEN');
  if (!/^[A-Za-z0-9]+$/.test(c.account)) throw new Error('Укажите ID аккаунта CallRail (вида ACC… или числовой)');
  const objs = [];
  let page = 1, totalPages = 1;
  do {
    checkTime_();
    const params = Object.assign({ start_date: c.from, end_date: c.to, page: String(page), per_page: '250' }, c.extra);
    const j = fetchJson_(CALLRAIL_API + c.account + '/calls.json?' + qs_(params),
      { headers: { Authorization: 'Token token=' + token } });
    (j.calls || []).forEach(call => {
      // дата звонка — из start_time (в поясе аккаунта CallRail, как и фильтр start_date/end_date)
      const o = { date: String(call.start_time || '').slice(0, 10) };
      Object.keys(call).forEach(k => {
        const v = call[k];
        o[k] = (v !== null && typeof v === 'object') ? JSON.stringify(v) : (v === null || v === undefined ? '' : v);
      });
      objs.push(o);
    });
    totalPages = Number(j.total_pages || 1);
    page++;
  } while (page <= totalPages);
  return recordsToTable_(objs, ['date', 'id', 'start_time', 'source', 'customer_name', 'customer_phone_number',
    'tracking_phone_number', 'direction', 'answered', 'duration']);
}

// ===================== AIRTABLE (снимок таблицы) =====================

const AIRTABLE_API = 'https://api.airtable.com/v0/';

/** Airtable — база данных, а не статистика: каждый прогон выгружает таблицу целиком (период не используется). */
function airtable_(c) {
  const token = getToken_('AIRTABLE_TOKEN');
  if (!/^app[A-Za-z0-9]+$/.test(c.account)) throw new Error('Укажите base id Airtable (app…)');
  if (!c.level) throw new Error('Укажите имя или id таблицы Airtable в колонке «Уровень / тип отчёта»');
  const extra = Object.assign({}, c.extra);
  const dateField = extra.date_field;   // служебный параметр — в API не передаётся
  delete extra.date_field;
  const objs = [];
  let offset = '';
  do {
    checkTime_();
    const params = Object.assign({ pageSize: '100' }, extra);
    if (offset) params.offset = offset;
    // список полей Airtable принимает только как повторяющийся параметр fields[]
    const fields = c.dims.map(f => '&' + encodeURIComponent('fields[]') + '=' + encodeURIComponent(f)).join('');
    const j = fetchJson_(AIRTABLE_API + c.account + '/' + encodeURIComponent(c.level) + '?' + qs_(params) + fields,
      { headers: { Authorization: 'Bearer ' + token } });
    (j.records || []).forEach(rec => {
      const f = rec.fields || {};
      const dv = dateField ? f[dateField] : rec.createdTime;
      const o = { date: dv ? String(dv).slice(0, 10) : '', id: rec.id };
      Object.keys(f).forEach(k => {
        let v = f[k];
        // ИИ-поля Airtable приходят объектом {state, value, isStale, …} — берём сам текст (value)
        if (v && typeof v === 'object' && !Array.isArray(v) && 'state' in v && 'value' in v) v = v.value;
        o[k] = (v !== null && typeof v === 'object') ? JSON.stringify(v) : (v === null || v === undefined ? '' : v);
      });
      objs.push(o);
    });
    offset = j.offset || '';
  } while (offset);
  const t = recordsToTableRaw_(objs, ['date', 'id']);
  t.replace = true;   // снимок: записи меняются задним числом, накопление по датам задвоило бы их
  return t;
}

// ===================== TYPEFORM (ответы форм) =====================

const TYPEFORM_API = 'https://api.typeform.com/forms/';

function typeform_(c) {
  const token = getToken_('TYPEFORM_TOKEN');
  if (!c.account) throw new Error('Укажите form id Typeform');
  const objs = [];
  let before = '';
  for (let guard = 0; guard < 200; guard++) {
    checkTime_();
    const params = Object.assign({
      page_size: '1000',
      since: c.from + 'T00:00:00Z',
      until: c.to + 'T23:59:59Z'
    }, c.extra);
    if (before) params.before = before;   // ответы идут от новых к старым: следующая страница — старше последнего токена
    const j = fetchJson_(TYPEFORM_API + encodeURIComponent(c.account) + '/responses?' + qs_(params),
      { headers: { Authorization: 'Bearer ' + token } });
    const items = j.items || [];
    items.forEach(it => {
      const o = {
        date: String(it.submitted_at || it.landed_at || '').slice(0, 10),
        token: it.token,
        submitted_at: it.submitted_at || ''
      };
      (it.answers || []).forEach(a => {
        const key = (a.field && (a.field.ref || a.field.id)) || 'field';
        let v = '';
        if (a.type === 'choice') v = a.choice && (a.choice.label || a.choice.other);
        else if (a.type === 'choices') v = ((a.choices && a.choices.labels) || []).join(', ');
        else if (a.type === 'date') v = a.date ? String(a.date).slice(0, 10) : '';
        else if (a[a.type] !== undefined) v = (typeof a[a.type] === 'object') ? JSON.stringify(a[a.type]) : a[a.type];
        o[key] = (v === undefined || v === null) ? '' : v;
      });
      objs.push(o);
    });
    if (items.length < 1000) break;
    before = items[items.length - 1].token;
  }
  return recordsToTableRaw_(objs, ['date', 'token', 'submitted_at']);
}

/** Как recordsToTable_, но без приведения типов: строки остаются текстом («007» не станет числом). */
function recordsToTableRaw_(objs, preferred) {
  const headers = [];
  const seen = {};
  const add = k => { if (!seen[k]) { seen[k] = true; headers.push(k); } };
  (preferred || []).forEach(add);
  objs.forEach(o => Object.keys(o).forEach(add));
  return {
    headers: headers,
    rows: objs.map(o => headers.map(h => (o[h] === undefined || o[h] === null) ? '' : o[h])),
    textAll: true
  };
}

// ===================== SEARCH ADS 360 (Reporting API) =====================

const SA360_API = 'https://searchads360.googleapis.com/v0/customers/';

/**
 * Запрос на языке SA360 (как GAQL) — в колонке «Метрики / поля» целиком; {DATES} подставляет период.
 * Авторизация — ваш Google-аккаунт; Search Ads 360 Reporting API должен быть включён в проекте Google Cloud скрипта.
 */
function sa360_(c) {
  const id = c.account.replace(/-/g, '');
  if (!/^\d+$/.test(id)) throw new Error('Укажите customer id Search Ads 360 (цифры, можно с дефисами)');
  if (!c.raw) throw new Error('Впишите запрос в колонку «Метрики / поля» целиком, например: SELECT segments.date, campaign.name, metrics.clicks FROM campaign WHERE {DATES}');
  const query = c.raw.replace(/\{DATES\}/g, "segments.date BETWEEN '" + c.from + "' AND '" + c.to + "'");
  const fields = parseSelect_(query);
  const headers = fields.map(f => f.replace(/_micros$/, ''));
  const rows = [];
  let pageToken = '';
  do {
    checkTime_();
    const body = { query: query };
    if (pageToken) body.pageToken = pageToken;
    const headersHttp = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
    if (c.extra.login_customer_id) headersHttp['login-customer-id'] = String(c.extra.login_customer_id).replace(/-/g, '');
    const j = fetchJson_(SA360_API + id + '/searchAds360:search', {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(body), headers: headersHttp });
    (j.results || []).forEach(r => {
      rows.push(fields.map(f => {
        const v = getPath_(r, f);
        if (v === undefined || v === null) return '';
        if (/micros$/.test(f)) return Number(v) / 1e6;
        if (typeof v === 'object') return JSON.stringify(v);
        return normalize_(f, String(v));
      }));
    });
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  const t = { headers: headers, rows: rows };
  if (!/\{DATES\}/.test(c.raw)) t.replace = true;   // период не подставлен — снимок, без накопления по датам
  return t;
}

function parseSelect_(q) {
  const m = q.match(/select([\s\S]+?)\sfrom\s/i);
  if (!m) throw new Error('Не найден SELECT … FROM в запросе');
  return m[1].split(',').map(s => s.trim()).filter(Boolean);
}

function camel_(s) {
  return s.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
}

/** campaign.bidding_strategy_type → r.campaign.biddingStrategyType (ответ API в camelCase). */
function getPath_(row, field) {
  return field.split('.').reduce((o, k) => (o === null || o === undefined) ? undefined : o[camel_(k)], row);
}

/**
 * Период в SQL (BigQuery, JDBC): {FROM} и {TO} заменяются на '2026-10-01' (в кавычках).
 * Без них запрос не знает о периоде — тогда выгрузка считается снимком и лист перезаписывается целиком,
 * иначе накопление по датам задвоило бы строки вне периода.
 */
function sqlWithPeriod_(sql, c) {
  const has = /\{(FROM|TO)\}/.test(sql);
  return {
    sql: sql.replace(/\{FROM\}/g, "'" + c.from + "'").replace(/\{TO\}/g, "'" + c.to + "'"),
    snapshot: !has
  };
}

// ===================== BIGQUERY =====================

/** SQL — в колонке «Метрики / поля», ID — project id (в нём запускается и оплачивается запрос). */
function bigQuery_(c) {
  if (typeof BigQuery === 'undefined') {
    throw new Error('Не подключён сервис BigQuery. Замените appsscript.json или: редактор скриптов → «Сервисы» (+) → BigQuery API');
  }
  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(c.account)) throw new Error('Укажите project id Google Cloud (например my-project-123)');
  if (!c.raw) throw new Error('Впишите SQL в колонку «Метрики / поля» целиком');
  const q = sqlWithPeriod_(c.raw, c);
  const maxRows = numParam_(c.extra, 'max_rows', 100000, 1, 1000000, true);
  const maxGb = numParam_(c.extra, 'max_gb', BQ_MAX_GB, 0.01, 100000, false);
  const limitBytes = Math.floor(maxGb * Math.pow(1024, 3));
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();

  // A-05: max_rows ограничивает строки в таблице, но не объём, который BigQuery прочитает и выставит в счёт.
  // Сначала бесплатный пробный запуск (dry run) — сколько данных прочитает запрос; больше лимита — не запускаем.
  const dry = BigQuery.Jobs.query({ query: q.sql, useLegacySql: false, dryRun: true }, c.account);
  const bytes = Number(dry.totalBytesProcessed || 0);
  if (bytes > limitBytes) {
    throw new Error('BigQuery: запрос прочитает ~' + gb_(bytes) + ' ГБ — больше лимита ' + gb_(limitBytes) + ' ГБ. ' +
      'Отфильтруйте по колонке партиции/дате ({FROM}/{TO}), выберите меньше колонок или поднимите max_gb=… в «Доп. параметрах».');
  }
  // и жёсткий предел на стороне BigQuery: если оценка ошиблась, запрос завершится ошибкой, а не большим счётом
  let res = BigQuery.Jobs.query({ query: q.sql, useLegacySql: false, maxResults: 10000, timeoutMs: 30000, maximumBytesBilled: String(limitBytes) }, c.account);
  const ref = res.jobReference || {};
  const opt = extraOpt => Object.assign({ maxResults: 10000, timeoutMs: 30000 }, ref.location ? { location: ref.location } : {}, extraOpt);
  while (!res.jobComplete) {   // долгий запрос: ждём; не уложились в бюджет — строка продолжится через минуту
    checkTime_();
    Utilities.sleep(2000);
    res = BigQuery.Jobs.getQueryResults(c.account, ref.jobId, opt({}));
  }

  const schema = (res.schema && res.schema.fields) || [];
  const headers = schema.map(f => f.name);
  const types = schema.map(f => f.type);
  const rows = [];
  const take = page => (page.rows || []).forEach(r => rows.push((r.f || []).map((cell, i) => bqCell_(cell.v, types[i], tz))));
  take(res);
  let pageToken = res.pageToken;
  while (pageToken && rows.length < maxRows) {
    checkTime_();
    const p = BigQuery.Jobs.getQueryResults(c.account, ref.jobId, opt({ pageToken: pageToken }));
    take(p);
    pageToken = p.pageToken;
  }
  const t = { headers: headers, rows: rows.slice(0, maxRows), info: { bytes: bytes } };
  if (rows.length > maxRows || pageToken) t.warning = 'BigQuery: обрезано до ' + maxRows + ' строк (max_rows) — данные неполные';
  if (q.snapshot) t.replace = true;
  return t;
}

/** Байты → гигабайты (ГиБ, как в счёте BigQuery), два знака. */
function gb_(bytes) { return String(Math.round(bytes / Math.pow(1024, 3) * 100) / 100).replace('.', ','); }

/** Значение BigQuery → ячейка. Целые длиннее 15 цифр остаются строкой (иначе Sheets потеряет точность). */
function bqCell_(v, type, tz) {
  if (v === null || v === undefined) return '';
  const t = String(type || '').toUpperCase();
  if (/^(INTEGER|INT64)$/.test(t)) return String(v).replace(/^-/, '').length > 15 ? String(v) : Number(v);
  if (/^(FLOAT|FLOAT64|NUMERIC|BIGNUMERIC)$/.test(t)) return Number(v);
  if (/^(BOOLEAN|BOOL)$/.test(t)) return v === true || v === 'true';
  if (t === 'TIMESTAMP') return Utilities.formatDate(new Date(Number(v) * 1000), tz, 'yyyy-MM-dd HH:mm:ss');
  if (t === 'DATETIME') return String(v).replace('T', ' ').slice(0, 19);
  if (/^(RECORD|STRUCT)$/.test(t) || typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// ===================== JDBC (MySQL, PostgreSQL, SQL Server, Oracle) =====================

const JDBC_URL = /^jdbc:(mysql|postgresql|sqlserver|oracle:thin):\/?\/?[^\s]+$/;
// java.sql.Types: целые, дробные, логические, даты
const JDBC_INT = [-6, -5, 4, 5], JDBC_NUM = [2, 3, 6, 7, 8], JDBC_BOOL = [-7, 16], JDBC_DATE = [91], JDBC_TS = [93, 2014];

/** ID — имя подключения из меню «Настроить подключение к базе (JDBC)», SQL — в колонке «Метрики / поля». */
function jdbc_(c) {
  if (typeof Jdbc === 'undefined') throw new Error('Сервис Jdbc недоступен в этом окружении');
  const name = c.account.toUpperCase();
  if (!/^[A-Z0-9_]{2,40}$/.test(name)) throw new Error('Укажите имя подключения JDBC (меню «📊 Коннектор» → «Настроить подключение к базе»)');
  const raw = PropertiesService.getScriptProperties().getProperty('JDBC_' + name);
  if (!raw) throw new Error('Не задано подключение ' + name + '. Меню «📊 Коннектор» → «Настроить подключение к базе».');
  if (!c.raw) throw new Error('Впишите SQL в колонку «Метрики / поля» целиком');
  // защита от случайного изменения данных; надёжная защита — пользователь базы только на чтение
  if (!/^\s*(select|with)\b/i.test(c.raw)) throw new Error('JDBC: разрешены только запросы SELECT / WITH');
  let prof;
  try { prof = JSON.parse(raw); } catch (ignore) { throw new Error('Подключение ' + name + ' повреждено — задайте его заново.'); }
  const q = sqlWithPeriod_(c.raw, c);
  const maxRows = numParam_(c.extra, 'max_rows', 100000, 1, 1000000, true);
  // A-06: тайм-аут запроса — не дольше оставшегося времени прогона (иначе долгий запрос съест лимит Apps Script)
  const left = RUN_DEADLINE ? Math.floor((RUN_DEADLINE - Date.now() - CHECK_MARGIN_MS) / 1000) : JDBC_TIMEOUT_S;
  const timeout = Math.max(5, Math.min(numParam_(c.extra, 'timeout_s', JDBC_TIMEOUT_S, 5, JDBC_TIMEOUT_MAX_S, true), left));

  const conn = Jdbc.getConnection(prof.url, prof.user || '', prof.password || '');
  try {
    // соединение только для чтения: драйвер (PostgreSQL, MySQL) запрещает изменения на своей стороне.
    // Это дополнительная мера — основная по-прежнему пользователь базы только с правом SELECT.
    try { conn.setReadOnly(true); } catch (e) { console.warn('JDBC: драйвер не поддерживает режим только для чтения: ' + e.message); }
    const stmt = conn.createStatement();
    stmt.setQueryTimeout(timeout);
    stmt.setMaxRows(maxRows + 1);   // +1 — чтобы заметить обрезку
    const rs = stmt.executeQuery(q.sql);
    const meta = rs.getMetaData();
    const n = meta.getColumnCount();
    const headers = [], types = [];
    for (let i = 1; i <= n; i++) { headers.push(String(meta.getColumnLabel(i))); types.push(meta.getColumnType(i)); }
    const rows = [];
    let truncated = false;
    while (rs.next()) {
      if (rows.length >= maxRows) { truncated = true; break; }
      if (rows.length % 1000 === 0) checkTime_();
      const row = [];
      for (let i = 1; i <= n; i++) row.push(jdbcCell_(rs.getString(i), types[i - 1]));
      rows.push(row);
    }
    rs.close();
    stmt.close();
    const t = { headers: headers, rows: rows, textAll: true };
    if (truncated) t.warning = 'JDBC: обрезано до ' + maxRows + ' строк (max_rows) — данные неполные';
    if (q.snapshot) t.replace = true;
    return t;
  } finally {
    try { conn.close(); } catch (ignore) {}
  }
}

/** Значение из базы (строкой) → ячейка по типу колонки. Длинные целые и идентификаторы остаются строкой. */
function jdbcCell_(s, type) {
  if (s === null || s === undefined) return '';
  s = String(s);
  if (JDBC_INT.indexOf(type) >= 0) return s.replace(/^-/, '').length > 15 ? s : Number(s);
  if (JDBC_NUM.indexOf(type) >= 0) return s.replace(/^-/, '').replace('.', '').length > 15 ? s : Number(s);
  if (JDBC_BOOL.indexOf(type) >= 0) return /^(t|true|1)$/i.test(s);
  if (JDBC_DATE.indexOf(type) >= 0) return s.slice(0, 10);
  if (JDBC_TS.indexOf(type) >= 0) return s.replace('T', ' ').slice(0, 19);
  return s;
}

// ===================== АСИНХРОННЫЕ ОТЧЁТЫ (DV360, CM360) =====================
// Площадка формирует отчёт от минут до часа. Чтобы не ждать отчёты по очереди, строка только заказывает отчёт
// и сразу уступает ход следующей (статус «⏳»): площадка готовит все отчёты параллельно. В конце прогона
// скрипт, пока есть время, перепроверяет ждущие строки каждые ~15 с, затем — триггером через минуту, до 90 минут.
// Режим schedule=daily: отчёт с ежедневным расписанием на площадке — к утреннему обновлению он уже готов.
// Задания, расписания и профиль CM360 хранятся в свойствах ПОЛЬЗОВАТЕЛЯ: отчёт на площадке принадлежит тому
// аккаунту Google, который его создал, и у участников команды могут быть разные доступы и профили.

const ASYNC_POLL_MS = 15 * 1000;           // пауза между перепроверками ждущих строк внутри запуска
const ASYNC_MAX_MS = 90 * 60 * 1000;       // предел ожидания одного отчёта
const PENDING_RECHECK_MS = 60 * 1000;      // через сколько перепроверять строки «⏳» следующим запуском
const SCHEDULE_RENEW_MS = 330 * 864e5;     // расписание на площадке создаётся на год и обновляется заранее

/** Короткий хэш строки (16 hex-символов SHA-256). */
function hash_(s) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s), Utilities.Charset.UTF_8);
  return bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('').slice(0, 16);
}

/**
 * Разовый отчёт: создаётся один раз и запоминается по хэшу параметров, каждый вызов проверяет его один раз.
 * Готов — текст файла; не готов — исключение ASYNC_PENDING (строка «⏳», прогон идёт дальше).
 * api = { name, create() → job, poll(job) → 'DONE' | 'RUNNING' | 'FAILED', fetch(job) → текст, cleanup(job) }
 */
function asyncReport_(api, params) {
  const props = PropertiesService.getUserProperties();
  const key = 'ASYNC_' + api.name + '_' + hash_(JSON.stringify(params));
  let job = null;
  try { job = JSON.parse(props.getProperty(key) || 'null'); } catch (ignore) {}
  if (job && Date.now() - job.created > ASYNC_MAX_MS) {
    props.deleteProperty(key);
    try { api.cleanup(job); } catch (ignore) {}
    throw new Error(api.name + ': отчёт не сформировался за ' + Math.round(ASYNC_MAX_MS / 60000) + ' мин — сузьте период или разбивки');
  }
  if (!job) {
    job = api.create();
    job.created = Date.now();
    props.setProperty(key, JSON.stringify(job));
  }
  checkTime_();
  const state = api.poll(job);
  if (state === 'DONE') {
    const text = api.fetch(job);
    props.deleteProperty(key);
    try { api.cleanup(job); } catch (ignore) {}
    return text;
  }
  if (state === 'FAILED') {
    props.deleteProperty(key);
    try { api.cleanup(job); } catch (ignore) {}
    throw new Error(api.name + ': площадка не смогла сформировать отчёт — проверьте совместимость разбивок и метрик');
  }
  props.setProperty(key, JSON.stringify(job));   // poll мог дописать в job идентификаторы
  throw new Error('ASYNC_PENDING');
}

/**
 * Отчёт по расписанию (schedule=daily): создаётся на площадке один раз на «место» (источник, аккаунт, лист, тип)
 * и формируется площадкой каждый день сам. Скрипт берёт последний готовый файл; если он за другой период
 * (расписание ещё не сработало сегодня) — запускает отчёт сам и ждёт как обычно.
 * api = { name, create() → st, run(st), latest(st) → { state, fresh, ... }, fetch(st, latest) → текст, remove(st) }
 */
function scheduledReport_(api, slot, def) {
  const props = PropertiesService.getUserProperties();
  const key = 'SCHED_' + api.name + '_' + hash_(slot);
  let st = null;
  try { st = JSON.parse(props.getProperty(key) || 'null'); } catch (ignore) {}
  if (st && (st.def !== def || Date.now() - st.created > SCHEDULE_RENEW_MS)) {   // поменяли разбивки / истекает год
    try { api.remove(st); } catch (ignore) {}
    st = null;
  }
  const save = () => props.setProperty(key, JSON.stringify(st));
  if (!st) {
    st = api.create();   // создаёт отчёт с расписанием и сразу запускает его, чтобы данные были уже сегодня
    st.def = def; st.created = Date.now(); st.runAt = Date.now(); st.waitAt = Date.now();
    save();
  }
  checkTime_();
  const last = api.latest(st);
  const done = () => { st.runAt = 0; st.waitAt = 0; save(); };
  if (last.state === 'DONE' && last.fresh) { done(); return api.fetch(st, last); }
  if (last.state === 'FAILED' && last.fresh) {
    done();
    throw new Error(api.name + ': площадка не смогла сформировать отчёт — проверьте совместимость разбивок и метрик');
  }
  if (!st.waitAt) st.waitAt = Date.now();   // начало ожидания — для предела в 90 минут
  if (Date.now() - st.waitAt > ASYNC_MAX_MS) {
    done();
    throw new Error(api.name + ': отчёт не сформировался за ' + Math.round(ASYNC_MAX_MS / 60000) + ' мин — сузьте период или разбивки');
  }
  // сегодняшнего файла нет и площадка его не формирует — запускаем сами (один раз за ожидание)
  if (!st.runAt && last.state !== 'RUNNING') { api.run(st); st.runAt = Date.now(); }
  save();
  throw new Error('ASYNC_PENDING');
}

/** Период строки → относительный период площадки для schedule=daily. */
const SCHEDULE_RANGES = {
  YESTERDAY: { DV360: 'PREVIOUS_DAY', CM360: 'YESTERDAY' },
  LAST_7_DAYS: 'LAST_7_DAYS', LAST_14_DAYS: 'LAST_14_DAYS', LAST_30_DAYS: 'LAST_30_DAYS', LAST_60_DAYS: 'LAST_60_DAYS',
  LAST_90_DAYS: 'LAST_90_DAYS', LAST_365_DAYS: 'LAST_365_DAYS',
  THIS_MONTH: 'MONTH_TO_DATE', LAST_MONTH: 'PREVIOUS_MONTH', THIS_YEAR: 'YEAR_TO_DATE'
};

/** null — разовый отчёт за свои даты; иначе относительный период площадки (для schedule=daily). */
function scheduleRange_(c, platform) {
  const mode = String(c.extra.schedule || '').toLowerCase();
  if (!mode) return null;
  if (mode !== 'daily') throw new Error(platform + ': schedule — только daily');
  const r = SCHEDULE_RANGES[c.period];
  if (!r) throw new Error(platform + ': для schedule=daily период должен быть одним из: ' + Object.keys(SCHEDULE_RANGES).join(', '));
  return typeof r === 'string' ? r : r[platform];
}

function dateObj_(s) { const p = s.split('-').map(Number); return { year: p[0], month: p[1], day: p[2] }; }
function dateStr_(d) { return d ? d.year + '-' + ('0' + d.month).slice(-2) + '-' + ('0' + d.day).slice(-2) : ''; }

/** Запрос к Google API без разбора ответа (удаление временных отчётов). */
function googleDelete_(url) {
  UrlFetchApp.fetch(url, { method: 'delete', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } });
}

/** Строки CSV-отчёта → таблица: заголовки snake_case, даты 2026/10/01 → 2026-10-01, без пустых и итоговых строк. */
function reportRows_(header, body) {
  const headers = header.map(snake_);
  const rows = [];
  for (const cells of body) {
    if (cells.length !== header.length || cells.every(v => String(v).trim() === '')) break;   // конец блока данных
    if (String(cells[0]).trim() === '' || /^grand total/i.test(String(cells[0]))) continue;   // строка итогов
    rows.push(headers.map((h, i) => {
      let v = cells[i] === undefined ? '' : String(cells[i]);
      if (/^\d{4}\/\d{2}\/\d{2}$/.test(v)) v = v.replace(/\//g, '-');
      return normalize_(h, v);
    }));
  }
  return { headers: headers, rows: rows };
}

// ===================== DISPLAY & VIDEO 360 (Bid Manager API v2) =====================

const DV360_API = 'https://doubleclickbidmanager.googleapis.com/v2/';

/** ID — advertiser id (несколько — через запятую). Разбивки — FILTER_*, метрики — METRIC_*, тип отчёта — в «Уровне». */
function dv360_(c) {
  const dims = c.dims.length ? c.dims : ['FILTER_DATE', 'FILTER_ADVERTISER', 'FILTER_INSERTION_ORDER'];
  const metrics = c.metrics.length ? c.metrics : ['METRIC_IMPRESSIONS', 'METRIC_CLICKS', 'METRIC_MEDIA_COST_ADVERTISER'];
  let filters = splitList_(c.account).map(id => {
    if (!/^\d+$/.test(id)) throw new Error('DV360: ID рекламодателя — только цифры (несколько — через запятую)');
    return { type: 'FILTER_ADVERTISER', value: id };
  });
  if (c.extra.filters) {
    try { filters = JSON.parse(c.extra.filters); } catch (ignore) { throw new Error('DV360: filters должен быть JSON-массивом [{"type":"FILTER_PARTNER","value":"123"}]'); }
  }
  if (!filters.length) throw new Error('DV360: укажите ID рекламодателя или filters в «Доп. параметрах»');
  const rel = scheduleRange_(c, 'DV360');
  const auth = () => ({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() });
  // создание и запуск — без слепых повторов 5xx (once): повтор мог бы создать дубль запроса или отчёта
  const post = (url, body) => fetchJson_(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify(body || {}), headers: auth(), once: true });
  const params = { type: c.level || 'STANDARD', groupBys: dims, filters: filters, metrics: metrics };
  // запрос с таким названием (названия уникальны: хэш параметров) — если он уже создан, например ответ на создание потерялся
  const findQuery = title => {
    let token = '';
    for (let page = 0; page < 10; page++) {
      const j = fetchJson_(DV360_API + 'queries?pageSize=100' + (token ? '&pageToken=' + encodeURIComponent(token) : ''), { headers: auth() });
      const hit = (j.queries || []).find(q => q.metadata && q.metadata.title === title);
      if (hit) return hit;
      token = j.nextPageToken || '';
      if (!token) return null;
    }
    return null;
  };
  const createQuery = body => {
    let q = findQuery(body.metadata.title);
    if (q) return q;
    try { q = post(DV360_API + 'queries', body); }
    catch (e) { if (!isAmbiguous_(e) || !(q = findQuery(body.metadata.title))) throw e; }   // ответ потерялся — запрос мог создаться
    if (!q.queryId) throw new Error('DV360: площадка не вернула queryId');
    return q;
  };
  // запуск: при сбое ответа не повторяем — отчёт найдём по списку отчётов запроса
  const runQuery = queryId => {
    try { return post(DV360_API + 'queries/' + queryId + ':run', {}); }
    catch (e) { if (!isAmbiguous_(e)) throw e; console.warn('DV360 run: нет ответа (' + e.message + ') — найду отчёт по списку'); return null; }
  };
  const latestReport = queryId => (fetchJson_(DV360_API + 'queries/' + queryId + '/reports?orderBy=' + encodeURIComponent('key.reportId desc') + '&pageSize=1', { headers: auth() }).reports || [])[0];
  // ссылка на файл в Cloud Storage уже подписана — токен туда не отправляем
  const download = url => {
    if (!/^https:\/\/storage\.googleapis\.com\//.test(url || '')) throw new Error('DV360: неожиданная ссылка на файл отчёта');
    return fetchText_(url, {});
  };
  const stateOf = rep => { const s = rep && rep.metadata && rep.metadata.status && rep.metadata.status.state; return s === 'DONE' ? 'DONE' : s === 'FAILED' ? 'FAILED' : 'RUNNING'; };

  let text;
  if (rel) {
    const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
    const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
    const def = JSON.stringify([params, rel]);
    text = scheduledReport_({
      name: 'DV360',
      create: () => {
        const q = createQuery({
          metadata: { title: 'gs_daily_' + hash_(def), dataRange: { range: rel }, format: 'CSV' },
          params: params,
          schedule: { frequency: 'DAILY', startDate: dateObj_(today), endDate: dateObj_(addDays_(today, 365)), nextRunTimezoneCode: tz }
        });
        runQuery(q.queryId);
        return { queryId: String(q.queryId) };
      },
      run: st => runQuery(st.queryId),
      latest: st => {
        const rep = latestReport(st.queryId);
        if (!rep) return { state: 'NONE' };
        const m = rep.metadata || {};
        return { state: stateOf(rep), fresh: dateStr_(m.reportDataStartDate) === c.from && dateStr_(m.reportDataEndDate) === c.to, url: m.googleCloudStoragePath };
      },
      fetch: (st, last) => download(last.url),
      remove: st => googleDelete_(DV360_API + 'queries/' + st.queryId)
    }, JSON.stringify(['DV360', c.account, c.sheet, c.level]), def);
  } else {
    const query = {
      metadata: {
        title: 'gs_' + hash_(JSON.stringify([filters, dims, metrics, c.from, c.to])),
        dataRange: { range: 'CUSTOM_DATES', customStartDate: dateObj_(c.from), customEndDate: dateObj_(c.to) },
        format: 'CSV'
      },
      params: params,
      schedule: { frequency: 'ONE_TIME' }
    };
    text = asyncReport_({
      name: 'DV360',
      create: () => {
        const q = createQuery(query);
        const rep = runQuery(q.queryId);
        return { queryId: String(q.queryId), reportId: String((rep && rep.key && rep.key.reportId) || '') };
      },
      poll: job => {
        if (!job.reportId) {   // ответ на запуск потерялся — берём последний отчёт запроса
          const last = latestReport(job.queryId);
          if (!last) {
            // отчёта нет и через 5 минут — значит, запуск не дошёл: запускаем ещё раз (один раз)
            if (!job.rerun && Date.now() - job.created > 5 * 60 * 1000) { runQuery(job.queryId); job.rerun = true; }
            return 'RUNNING';
          }
          job.reportId = String(last.key.reportId);
        }
        const rep = fetchJson_(DV360_API + 'queries/' + job.queryId + '/reports/' + job.reportId, { headers: auth() });
        if (stateOf(rep) === 'DONE') job.url = rep.metadata.googleCloudStoragePath;
        return stateOf(rep);
      },
      fetch: job => download(job.url),
      cleanup: job => googleDelete_(DV360_API + 'queries/' + job.queryId)   // не копим временные запросы в DV360
    }, query);
  }

  const all = Utilities.parseCsv(text);
  if (!all.length) return { headers: ['date'], rows: [] };
  return reportRows_(all[0], all.slice(1));
}

function addDays_(ymd, n) {
  return new Date(Date.parse(ymd + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
}

// ===================== CAMPAIGN MANAGER 360 (API v5) =====================

const CM360_API = 'https://dfareporting.googleapis.com/dfareporting/v5/';

/** ID — profile id (пусто — первый профиль аккаунта Google). Разбивки и метрики — имена из Report Builder API. */
function cm360_(c) {
  const auth = () => ({ Authorization: 'Bearer ' + ScriptApp.getOAuthToken() });
  // создание отчёта — без слепых повторов 5xx (once): повтор создал бы второй отчёт
  const post = (url, body) => fetchJson_(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify(body || {}), headers: auth(), once: true });
  const props = PropertiesService.getUserProperties();   // у каждого участника — свой профиль CM360
  let profileId = c.account.replace(/\s+/g, '');
  if (profileId && !/^\d+$/.test(profileId)) throw new Error('CM360: profile id — только цифры');
  if (!profileId) {   // профиль по умолчанию запоминаем (для этого пользователя), чтобы не запрашивать список каждый раз
    profileId = props.getProperty('CM360_PROFILE') || '';
    if (!profileId) {
      const items = fetchJson_(CM360_API + 'userprofiles', { headers: auth() }).items || [];
      if (!items.length) throw new Error('CM360: у этого аккаунта Google нет профилей Campaign Manager 360');
      profileId = String(items[0].profileId);
      props.setProperty('CM360_PROFILE', profileId);
    }
  }
  const dims = c.dims.length ? c.dims : ['date', 'campaign'];
  const metrics = c.metrics.length ? c.metrics : ['impressions', 'clicks', 'mediaCost'];
  const rel = scheduleRange_(c, 'CM360');
  const base = CM360_API + 'userprofiles/' + profileId + '/reports';
  // synchronous=true: небольшой отчёт площадка отдаёт сразу, большой — продолжает формировать как обычно.
  // Один запрос без повторов (повтор POST /run запустил бы отчёт ещё раз). Обрыв соединения или 5xx — не ошибка:
  // отчёт, скорее всего, уже запущен, файл найдём по списку файлов. Ошибки 4xx (неверные разбивки) показываем сразу.
  const run = reportId => {
    let resp;
    try {
      resp = UrlFetchApp.fetch(base + '/' + reportId + '/run?synchronous=true',
        { method: 'post', contentType: 'application/json', payload: '{}', headers: auth(), muteHttpExceptions: true });
    } catch (e) {
      console.warn('CM360 run: нет ответа (' + e.message + ') — проверю файл по списку');
      return { id: '' };
    }
    const code = resp.getResponseCode(), text = resp.getContentText();
    if (code >= 500 || code === 429) { console.warn('CM360 run: HTTP ' + code + ' — проверю файл по списку'); return { id: '' }; }
    let j = null;
    try { j = JSON.parse(text); } catch (ignore) {}
    if (code >= 400 || !j) throw new Error('CM360: HTTP ' + code + ': ' + (j ? errorText_(j, text) : text.slice(0, 300)));
    return j;
  };
  // последний файл отчёта (если run не вернул id файла)
  const latestFile = reportId => (fetchJson_(base + '/' + reportId + '/files?sortField=LAST_MODIFIED_TIME&sortOrder=DESCENDING&maxResults=1', { headers: auth() }).items || [])[0];
  const download = (reportId, fileId) => fetchText_(CM360_API + 'reports/' + reportId + '/files/' + fileId + '?alt=media', { headers: auth() });
  const stateOf = f => f.status === 'REPORT_AVAILABLE' ? 'DONE' : f.status === 'PROCESSING' || f.status === 'QUEUED' ? 'RUNNING' : 'FAILED';
  const criteria = dr => ({ dateRange: dr, dimensions: dims.map(n => ({ name: n })), metricNames: metrics });
  // отчёт с таким именем (имена уникальны: хэш параметров), если он уже создан — например, ответ на создание потерялся
  const findReport = name => {
    let token = '';
    for (let page = 0; page < 10; page++) {
      const j = fetchJson_(base + '?scope=MINE&maxResults=100' + (token ? '&pageToken=' + encodeURIComponent(token) : ''), { headers: auth() });
      const hit = (j.items || []).find(r => r.name === name);
      if (hit) return hit;
      token = j.nextPageToken || '';
      if (!token) return null;
    }
    return null;
  };
  const createReport = body => {
    let rep = findReport(body.name);
    if (rep) return rep;
    try { rep = post(base, body); }
    catch (e) { if (!isAmbiguous_(e) || !(rep = findReport(body.name))) throw e; }
    if (!rep.id) throw new Error('CM360: площадка не вернула id отчёта');
    return rep;
  };

  let text;
  if (rel) {
    const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
    const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
    const def = JSON.stringify([profileId, c.level || 'STANDARD', dims, metrics, rel]);
    text = scheduledReport_({
      name: 'CM360',
      create: () => {
        const rep = createReport({
          name: 'gs_daily_' + hash_(def), type: c.level || 'STANDARD', format: 'CSV',
          criteria: criteria({ relativeDateRange: rel }),
          schedule: { active: true, repeats: 'DAILY', every: 1, startDate: today, expirationDate: addDays_(today, 365), timezone: tz }
        });
        run(rep.id);
        return { profileId: profileId, reportId: String(rep.id) };
      },
      run: st => run(st.reportId),
      latest: st => {
        const f = latestFile(st.reportId);
        if (!f) return { state: 'NONE' };
        const dr = f.dateRange || {};
        return { state: stateOf(f), fresh: dr.startDate === c.from && dr.endDate === c.to, fileId: String(f.id) };
      },
      fetch: (st, last) => download(st.reportId, last.fileId),
      remove: st => googleDelete_(CM360_API + 'userprofiles/' + st.profileId + '/reports/' + st.reportId)
    }, JSON.stringify(['CM360', c.account, c.sheet, c.level]), def);
  } else {
    const report = {
      name: 'gs_' + hash_(JSON.stringify([profileId, dims, metrics, c.from, c.to])),
      type: c.level || 'STANDARD',
      format: 'CSV',
      criteria: criteria({ startDate: c.from, endDate: c.to })
    };
    text = asyncReport_({
      name: 'CM360',
      create: () => {
        const rep = createReport(report);
        const file = run(rep.id);
        return { profileId: profileId, reportId: String(rep.id), fileId: String(file.id || '') };
      },
      poll: job => {
        if (!job.fileId) {   // run оборвался — ищем запущенный файл по списку
          const f = latestFile(job.reportId);
          if (!f) return 'RUNNING';
          job.fileId = String(f.id);
        }
        return stateOf(fetchJson_(CM360_API + 'reports/' + job.reportId + '/files/' + job.fileId, { headers: auth() }));
      },
      fetch: job => download(job.reportId, job.fileId),
      cleanup: job => googleDelete_(CM360_API + 'userprofiles/' + job.profileId + '/reports/' + job.reportId)
    }, report);
  }

  // CSV CM360: сначала сведения об отчёте, затем строка «Report Fields», заголовки, данные и «Grand Total»
  const all = Utilities.parseCsv(text);
  const at = all.findIndex(r => String(r[0]).trim() === 'Report Fields');
  if (at < 0 || !all[at + 1]) return { headers: ['date'], rows: [] };
  return reportRows_(all[at + 1], all.slice(at + 2));
}

// ===================== ВАЛЮТА: перевод в базовую (BASE_CURRENCY) =====================
// Курсы задаёт пользователь на листе «Курсы»: Дата | Валюта | За 1 USD (например 470 для KZT).
// Строки с датой — исторические курсы (для строки отчёта берётся последний курс на её дату);
// строка без даты — один курс для всех дат. Курс можно вписать руками или формулой (GOOGLEFINANCE и т.п.).
// В строке настроек: fx_from=KZT (валюта кабинета), fx_rate=470 (свой курс вместо листа), fx_columns=spend,cpc.

let FX_RATES = null;   // курсы с листа, читаются один раз за запуск

function setupRatesSheet() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(RATES_SHEET);
  if (!sh) {
    sh = ss.insertSheet(RATES_SHEET);
    sh.getRange(1, 1, 1, 3).setValues([['Дата', 'Валюта', 'За 1 ' + BASE_CURRENCY]])
      .setFontWeight('bold').setBackground('#1f2937').setFontColor('#ffffff');
    sh.getRange(2, 1, 2, 3).setValues([
      ['', 'KZT', '=GOOGLEFINANCE("CURRENCY:' + BASE_CURRENCY + 'KZT")'],
      ['', 'RUB', '=GOOGLEFINANCE("CURRENCY:' + BASE_CURRENCY + 'RUB")']]);
    sh.getRange(2, 1, sh.getMaxRows() - 1, 1).setNumberFormat(DATE_FORMAT);
    sh.setFrozenRows(1);
    sh.getRange(1, 5).setValue('Пустая дата — курс для всех дат. С датой — курс с этого дня (до следующей даты). ' +
      'Курс — сколько единиц валюты за 1 ' + BASE_CURRENCY + '. В строке «Отчётов»: fx_from=KZT.');
  }
  ss.setActiveSheet(sh);
  toast_('Лист «' + RATES_SHEET + '»: курсы к ' + BASE_CURRENCY + '. Строки «Отчётов» с fx_from=… будут переведены в ' + BASE_CURRENCY + '.');
}

function loadRates_() {
  if (FX_RATES) return FX_RATES;
  const sh = SpreadsheetApp.getActive().getSheetByName(RATES_SHEET);
  if (!sh) throw new Error('Нет листа «' + RATES_SHEET + '» с курсами. Меню «📊 Коннектор» → «Курсы валют» или fx_rate=… в «Доп. параметрах».');
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  const last = sh.getLastRow();
  const vals = last >= 2 ? sh.getRange(2, 1, last - 1, 3).getValues() : [];
  FX_RATES = {};
  vals.forEach(r => {
    const cur = String(r[1] || '').trim().toUpperCase();
    const rate = typeof r[2] === 'number' ? r[2] : Number(String(r[2]).replace(',', '.'));
    if (!/^[A-Z]{3}$/.test(cur) || !(rate > 0)) return;   // пустые строки, «#N/A» от формулы и т.п.
    let date = '';
    if (Object.prototype.toString.call(r[0]) === '[object Date]') date = Utilities.formatDate(r[0], tz, 'yyyy-MM-dd');
    else if (String(r[0]).trim()) date = parseUserDate_(r[0]);
    (FX_RATES[cur] = FX_RATES[cur] || []).push({ date: date, rate: rate });
  });
  Object.keys(FX_RATES).forEach(c => FX_RATES[c].sort((a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  return FX_RATES;
}

/** Курс валюты на дату: последний курс с датой ≤ дня, иначе курс без даты. */
function rateFor_(cur, day) {
  const list = loadRates_()[cur] || [];
  let best = null, undated = null;
  list.forEach(x => { if (!x.date) undated = x; else if (x.date <= day) best = x; });
  const hit = best || undated;
  if (!hit) {
    throw new Error('Нет курса ' + cur + ' → ' + BASE_CURRENCY + ' на ' + showDate_(day) +
      ': добавьте строку на лист «' + RATES_SHEET + '» (дату можно оставить пустой) или fx_rate=… в «Доп. параметрах»');
  }
  return hit.rate;
}

const DIRECT_CLIENTS_URL = 'https://api.direct.yandex.com/json/v5/clients';

/** Валюта рекламного кабинета из API площадки (fx_from=auto). Запоминается на 7 дней — меняется она редко. */
function accountCurrency_(c) {
  const props = PropertiesService.getScriptProperties();
  const key = 'FXCUR_' + c.source + '_' + c.account;
  try {
    const hit = JSON.parse(props.getProperty(key) || 'null');
    if (hit && Date.now() - hit.at < 7 * 864e5) return hit.cur;
  } catch (ignore) {}
  let cur = '';
  if (c.source === 'META') {
    const acc = 'act_' + c.account.replace(/^act_/, '');
    cur = fetchJson_('https://graph.facebook.com/' + META_API_VERSION + '/' + acc + '?fields=currency',
      { headers: { Authorization: 'Bearer ' + getToken_('META_TOKEN') } }).currency;
  } else if (c.source === 'TIKTOK') {
    const j = fetchJson_((isSandbox_(c.extra) ? TIKTOK_SANDBOX_API : TIKTOK_API) + '/advertiser/info/?' + qs_({ advertiser_ids: JSON.stringify([c.account]), fields: JSON.stringify(['currency']) }),
      { headers: { 'Access-Token': getToken_('TIKTOK_TOKEN') } });
    if (j.code !== 0) throw new Error('TikTok: ' + j.message + ' (code ' + j.code + ')');
    cur = ((j.data && j.data.list) || [])[0] && j.data.list[0].currency;
  } else if (c.source === 'YANDEX_DIRECT') {
    const headers = { Authorization: 'Bearer ' + getToken_('YANDEX_TOKEN'), 'Accept-Language': 'ru' };
    if (c.account) headers['Client-Login'] = c.account;
    const j = fetchJson_(isSandbox_(c.extra) ? DIRECT_SANDBOX_CLIENTS_URL : DIRECT_CLIENTS_URL, { method: 'post', contentType: 'application/json; charset=utf-8',
      payload: JSON.stringify({ method: 'get', params: { FieldNames: ['Currency'] } }), headers: headers });
    if (j.error) throw new Error('Директ: ' + j.error.error_string + (j.error.error_detail ? ': ' + j.error.error_detail : '') + ' (код ' + j.error.error_code + ')');
    cur = ((j.result && j.result.Clients) || [])[0] && j.result.Clients[0].Currency;
    if (cur === 'YND_FIXED') throw new Error('Директ ведётся в условных единицах (у.е.) — задайте валюту и курс сами: fx_from=…; fx_rate=…');
  }
  cur = String(cur || '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) throw new Error(c.source + ': не удалось узнать валюту кабинета — укажите её в fx_from=…');
  props.setProperty(key, JSON.stringify({ cur: cur, at: Date.now() }));
  return cur;
}

/** Денежная колонка: расходы, выручка, цена за действие. Доли и коэффициенты (CTR, ROAS) — нет. */
function isMoneyField_(h) {
  const words = String(h).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (isIdField_(h) || words.some(w => /^(roas|rate|ratio|ctr|share|percent|percentage)$/.test(w))) return false;
  return words.some(w => /^(spend|cost|costs|revenue|revenues|cpc|cpm|cpa|cpv|cpi|cpe|cpp|ecpa|ecpi|ecpm|ecpc|budget|value|values)$/.test(w));
}

/** Перевод денежных колонок таблицы в BASE_CURRENCY; добавляет колонки fx_currency и fx_rate. */
function convertCurrency_(table, c) {
  const fx = Object.assign({}, c.fx || {});
  if (!fx.from || !table.rows.length) return table;
  if (fx.from === 'AUTO') fx.from = accountCurrency_(c);
  if (fx.from === BASE_CURRENCY) return table;
  const headers = table.headers.slice();
  let money;
  if (fx.columns.length) {
    money = fx.columns.map(name => {
      const i = headers.indexOf(name);
      if (i < 0) throw new Error('fx_columns: в отчёте нет колонки «' + name + '». Есть: ' + headers.join(', '));
      return i;
    });
  } else {
    money = headers.map((h, i) => isMoneyField_(h) ? i : -1).filter(i => i >= 0);
  }
  if (!money.length) {
    table.warning = table.warning || 'fx_from=' + fx.from + ': в отчёте нет денежных колонок — укажите их в fx_columns=…';
    return table;
  }
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  const di = headers.findIndex(h => DATE_HEADER.test(String(h)));
  const dayOf = row => {
    const v = di >= 0 ? row[di] : '';
    if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
    const s = String(v || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : c.to;   // без даты в строке — курс на конец периода
  };
  let ci = headers.indexOf('fx_currency'), ri = headers.indexOf('fx_rate');
  if (ci < 0) { headers.push('fx_currency'); ci = headers.length - 1; }
  if (ri < 0) { headers.push('fx_rate'); ri = headers.length - 1; }
  const rows = table.rows.map(r => {
    const out = r.slice();
    while (out.length < headers.length) out.push('');
    const rate = fx.rate || rateFor_(fx.from, dayOf(r));
    money.forEach(i => {
      const v = typeof out[i] === 'number' ? out[i] : (String(out[i]).trim() === '' ? NaN : Number(out[i]));
      if (isFinite(v)) out[i] = Math.round(v / rate * 1e6) / 1e6;
    });
    out[ci] = fx.from; out[ri] = rate;
    return out;
  });
  return Object.assign({}, table, { headers: headers, rows: rows });
}

// ===================== РАСЧЁТНЫЕ МЕТРИКИ (calc=…) =====================
// calc=cpc=spend/clicks, roas=revenue/spend — новые колонки из уже выгруженных. Разрешены только числа, имена
// колонок, + - * / и скобки: формула разбирается своим разборщиком и НЕ исполняется как код. Имя с пробелами
// или скобками — в квадратных скобках: [Media Cost (Advertiser Currency)]. Деление на ноль — пустая ячейка.
// Считается по свежим строкам, после перевода валюты; метрика может ссылаться на метрики левее неё.

/** 'cpc=spend/clicks, roas=revenue/spend' → [{ name, ast }]. Ошибка синтаксиса — понятное сообщение. */
function parseCalc_(s) {
  return splitCalc_(s).map(part => {
    const i = part.indexOf('=');
    if (i <= 0) throw new Error('calc: «' + part + '» — нужно имя=формула, например cpc=spend/clicks');
    const name = part.slice(0, i).trim();
    if (!/^[A-Za-z_][\w.:]*$/.test(name)) throw new Error('calc: имя «' + name + '» — латиница, цифры, _ . :');
    return { name: name, ast: parseFormula_(part.slice(i + 1)) };
  });
}

/** Делит по запятым вне квадратных скобок. */
function splitCalc_(s) {
  const out = [];
  let cur = '', depth = 0;
  for (const ch of String(s)) {
    if (ch === '[') depth++;
    if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === ',' && !depth) { if (cur.trim()) out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** Формула → дерево: числа, колонки, + - * /, скобки, унарный минус. */
function parseFormula_(src) {
  const toks = [];
  const re = /\s*(?:(\d+(?:\.\d+)?)|(\[[^\]]+\])|([A-Za-z_][\w.:]*)|([-+*/()]))/y;
  let pos = 0;
  const text = String(src).trim();
  while (pos < text.length) {
    re.lastIndex = pos;
    const m = re.exec(text);
    if (!m || m[0].length === 0) throw new Error('calc: не понял «' + text.slice(pos).trim() + '» в формуле «' + text + '»');
    pos = re.lastIndex;
    if (m[1]) toks.push({ t: 'num', v: Number(m[1]) });
    else if (m[2]) toks.push({ t: 'col', v: m[2].slice(1, -1).trim() });
    else if (m[3]) toks.push({ t: 'col', v: m[3] });
    else toks.push({ t: 'op', v: m[4] });
  }
  let k = 0;
  const peek = () => toks[k], take = () => toks[k++];
  const isOp = (tok, ops) => tok && tok.t === 'op' && ops.indexOf(tok.v) >= 0;
  const expr = () => {
    let n = term();
    while (isOp(peek(), '+-')) n = { op: take().v, a: n, b: term() };
    return n;
  };
  const term = () => {
    let n = factor();
    while (isOp(peek(), '*/')) n = { op: take().v, a: n, b: factor() };
    return n;
  };
  const factor = () => {
    const tok = take();
    if (!tok) throw new Error('calc: формула «' + text + '» обрывается');
    if (isOp(tok, '-')) return { op: 'neg', a: factor() };
    if (isOp(tok, '+')) return factor();
    if (tok.t === 'num') return { num: tok.v };
    if (tok.t === 'col') return { col: tok.v };
    if (isOp(tok, '(')) {
      const n = expr();
      if (!isOp(take(), ')')) throw new Error('calc: не хватает «)» в формуле «' + text + '»');
      return n;
    }
    throw new Error('calc: лишний «' + tok.v + '» в формуле «' + text + '»');
  };
  if (!toks.length) throw new Error('calc: пустая формула');
  const ast = expr();
  if (k < toks.length) throw new Error('calc: лишнее «' + toks[k].v + '» в формуле «' + text + '»');
  return ast;
}

/** Значение ячейки как число: «50,5» → 50.5, пусто/текст → 0. */
function calcNum_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const n = Number(String(v === null || v === undefined ? '' : v).trim().replace(',', '.'));
  return isFinite(n) ? n : 0;
}

/** Добавляет расчётные колонки к таблице (по строкам выгрузки). */
function applyCalc_(table, calc) {
  if (!calc || !calc.length) return table;
  const headers = table.headers.slice();
  const idx = name => headers.indexOf(name);
  // проверяем имена заранее: неизвестная колонка — ошибка с подсказкой, а не тихий 0
  const check = (ast, upto) => {
    if (ast.col !== undefined) {
      const i = idx(ast.col);
      if (i < 0 || i >= upto) throw new Error('calc: в отчёте нет колонки «' + ast.col + '». Есть: ' + headers.slice(0, upto).join(', '));
    }
    if (ast.a) check(ast.a, upto);
    if (ast.b) check(ast.b, upto);
  };
  calc.forEach(m => {
    if (idx(m.name) >= 0) throw new Error('calc: колонка «' + m.name + '» уже есть в отчёте — назовите метрику иначе');
    check(m.ast, headers.length);
    headers.push(m.name);
  });
  // got — уже посчитанные метрики строки: пустой результат (деление на ноль) остаётся пустым и дальше по цепочке
  const ev = (ast, row, got) => {
    if (ast.num !== undefined) return ast.num;
    if (ast.col !== undefined) return ast.col in got ? got[ast.col] : calcNum_(row[idx(ast.col)]);
    if (ast.op === 'neg') return -ev(ast.a, row, got);
    const a = ev(ast.a, row, got), b = ev(ast.b, row, got);
    return ast.op === '+' ? a + b : ast.op === '-' ? a - b : ast.op === '*' ? a * b : a / b;
  };
  const base = table.headers.length;
  const rows = table.rows.map(r => {
    const out = r.slice();
    while (out.length < base) out.push('');
    const got = {};
    calc.forEach(m => {
      const v = ev(m.ast, out, got);
      got[m.name] = isFinite(v) ? v : NaN;
      out.push(isFinite(v) ? Math.round(v * 1e6) / 1e6 : '');   // деление на ноль — пустая ячейка
    });
    return out;
  });
  return Object.assign({}, table, { headers: headers, rows: rows });
}

// ===================== АВТООБНОВЛЕНИЕ =====================

function enableDailyTrigger() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Ежедневное обновление', 'В котором часу запускать (0–23)? По умолчанию 6.', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  let hour = parseInt(r.getResponseText(), 10);
  if (isNaN(hour) || hour < 0 || hour > 23) hour = 6;
  deleteTriggersFor_('refreshAll');
  ScriptApp.newTrigger('refreshAll').timeBased().everyDays(1).atHour(hour).create();
  // общие строки по расписанию запускает один участник — первый включивший автообновление
  const sp = PropertiesService.getScriptProperties();
  const me = me_();
  if (!sp.getProperty('SHARED_RUNNER')) sp.setProperty('SHARED_RUNNER', me);
  const runner = sp.getProperty('SHARED_RUNNER');
  ui.alert('Готово: ваше автообновление — каждый день около ' + hour + ':00.\n\n' +
    'Оно выполняет строки с вашим email в «Чьи доступы»' + (runner === me ? ' и общие строки (без email).' : '. Общие строки запускает ' + runner + '.') + '\n\n' +
    'Час — в часовом поясе ПРОЕКТА Apps Script (манифест). Проверьте, что он совпадает с поясом таблицы.');
}

function disableTriggers() {
  deleteTriggersFor_('refreshAll');
  deleteTriggersFor_('continueRefresh');
  const sp = PropertiesService.getScriptProperties();
  if (sp.getProperty('SHARED_RUNNER') === me_()) sp.deleteProperty('SHARED_RUNNER');   // общие строки теперь запустит другой
  const props = runProps_();
  props.deleteProperty('RESUME_ROW');
  props.deleteProperty('PENDING_ROWS');
  props.deleteProperty('RUN_ERRORS');
  clearAttempts_();
  SpreadsheetApp.getUi().alert('Ваше автообновление выключено (триггеры других участников не затронуты).');
}

function deleteTriggersFor_(fn) {
  ScriptApp.getProjectTriggers().forEach(t => {
    if (t.getHandlerFunction() === fn) ScriptApp.deleteTrigger(t);
  });
}

// ===================== ДЕДЛАЙН, ОШИБКИ, АЛЕРТЫ =====================

function checkTime_() {
  if (RUN_DEADLINE && Date.now() > RUN_DEADLINE - CHECK_MARGIN_MS) throw new Error('TIME_BUDGET');
}

function pushError_(msg) {
  const props = runProps_();
  let arr = [];
  try { arr = JSON.parse(props.getProperty('RUN_ERRORS') || '[]'); } catch (ignore) {}
  arr.push(String(msg).slice(0, 400));
  props.setProperty('RUN_ERRORS', JSON.stringify(arr.slice(-12)));   // лимит свойства ~9 КБ
}

function flushErrors_() {
  const props = runProps_();
  const raw = props.getProperty('RUN_ERRORS');
  props.deleteProperty('RUN_ERRORS');
  if (!raw) return;
  let arr = [];
  try { arr = JSON.parse(raw); } catch (ignore) { return; }
  if (!arr.length) return;
  notify_('❌ Коннектор: проблем ' + arr.length + '\n' + SpreadsheetApp.getActive().getUrl() + '\n\n' + arr.join('\n'));
}

function clearAttempts_() {
  const props = runProps_();
  props.getKeys().forEach(k => { if (k.indexOf('ATT_') === 0) props.deleteProperty(k); });
}

function notify_(text) {
  const props = PropertiesService.getScriptProperties();
  const bot = props.getProperty('TG_BOT_TOKEN');
  const chat = props.getProperty('TG_CHAT_ID');
  if (!bot || !chat) { console.log('Алерт (Telegram не настроен): ' + text); return; }
  try {
    UrlFetchApp.fetch('https://api.telegram.org/bot' + bot + '/sendMessage', {
      method: 'post',
      payload: { chat_id: chat, text: String(text).slice(0, 4000) },
      muteHttpExceptions: true
    });
  } catch (e) { console.error(e); }
}

// ===================== OAUTH (Яндекс, Meta, TikTok) =====================
// Вход через окно провайдера вместо копирования токена. Redirect URI — один для всех платформ:
//   https://script.google.com/macros/d/<ID_СКРИПТА>/usercallback
// Ключи приложения и токены лежат в свойствах скрипта, как и ручные токены: токен общий для команды,
// достаточно войти один раз (любым участником с доступом к таблице). Срок действия продлевается сам, где платформа позволяет.

const OAUTH = {
  yandex: {
    title: 'Яндекс (Директ и Метрика)', codeParam: 'code', refreshBeforeMs: 30 * 864e5,
    appHelp: 'oauth.yandex.ru → «Создать приложение» → платформа «Веб-сервисы». Права: Яндекс Директ API и Метрика (чтение статистики). Нужны ID и пароль приложения.',
    authorizeUrl: (app, redirect, state) => 'https://oauth.yandex.ru/authorize?' + qs_({
      response_type: 'code', client_id: app.id, redirect_uri: redirect, state: state }),
    exchange: (app, redirect, code) => oauthYandexToken_(fetchJson_('https://oauth.yandex.ru/token', {
      method: 'post', payload: { grant_type: 'authorization_code', code: code, client_id: app.id, client_secret: app.secret } })),
    refresh: (app, tok) => tok.refreshToken ? oauthYandexToken_(fetchJson_('https://oauth.yandex.ru/token', {
      method: 'post', payload: { grant_type: 'refresh_token', refresh_token: tok.refreshToken, client_id: app.id, client_secret: app.secret } })) : null
  },
  meta: {
    title: 'Meta (Facebook / Instagram)', codeParam: 'code', refreshBeforeMs: 7 * 864e5,
    appHelp: 'developers.facebook.com → приложение → продукты Facebook Login и Marketing API; в Facebook Login добавьте Redirect URI. Нужны App ID и App Secret. Запрашивается только право ads_read.',
    authorizeUrl: (app, redirect, state) => 'https://www.facebook.com/' + META_API_VERSION + '/dialog/oauth?' + qs_({
      client_id: app.id, redirect_uri: redirect, state: state, scope: 'ads_read', response_type: 'code' }),
    exchange: (app, redirect, code) => {
      const base = 'https://graph.facebook.com/' + META_API_VERSION + '/oauth/access_token?';
      const short = fetchJson_(base + qs_({ client_id: app.id, redirect_uri: redirect, client_secret: app.secret, code: code }));
      if (!short.access_token) throw new Error('Meta не вернула токен');
      // короткоживущий токен (1–2 ч) меняем на долгоживущий (~60 дней)
      return oauthMetaToken_(fetchJson_(base + qs_({
        grant_type: 'fb_exchange_token', client_id: app.id, client_secret: app.secret, fb_exchange_token: short.access_token })));
    },
    // refresh_token у Meta нет: продлеваем повторным обменом действующего токена (best effort)
    refresh: (app, tok) => oauthMetaToken_(fetchJson_('https://graph.facebook.com/' + META_API_VERSION + '/oauth/access_token?' + qs_({
      grant_type: 'fb_exchange_token', client_id: app.id, client_secret: app.secret, fb_exchange_token: tok.accessToken })))
  },
  tiktok: {
    title: 'TikTok Ads', codeParam: 'auth_code', refreshBeforeMs: 0,
    appHelp: 'business-api.tiktok.com → My Apps → приложение Marketing API; Advertiser authorization redirect URL = Redirect URI. Нужны App ID и Secret.',
    authorizeUrl: (app, redirect, state) => 'https://business-api.tiktok.com/portal/auth?' + qs_({
      app_id: app.id, state: state, redirect_uri: redirect }),
    exchange: (app, redirect, code) => {
      const j = fetchJson_(TIKTOK_API + '/oauth2/access_token/', {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({ app_id: app.id, secret: app.secret, auth_code: code }) });
      if (j.code !== 0 || !j.data || !j.data.access_token) throw new Error('TikTok: ' + (j.message || 'нет токена') + ' (code ' + j.code + ')');
      // токен Marketing API не истекает; список кабинетов сохраняем как подсказку для колонки «ID аккаунта»
      return { accessToken: j.data.access_token, refreshToken: '', expiresAt: 0, advertiserIds: j.data.advertiser_ids || [] };
    },
    refresh: null
  }
};

function oauthYandexToken_(j) {
  if (!j.access_token) throw new Error('Яндекс не вернул токен');
  return { accessToken: j.access_token, refreshToken: j.refresh_token || '', expiresAt: j.expires_in ? Date.now() + j.expires_in * 1000 : 0 };
}

function oauthMetaToken_(j) {
  if (!j.access_token) throw new Error('Meta не вернула долгоживущий токен');
  return { accessToken: j.access_token, refreshToken: '', expiresAt: j.expires_in ? Date.now() + j.expires_in * 1000 : 0 };
}

function oauthRedirectUri_() {
  return 'https://script.google.com/macros/d/' + ScriptApp.getScriptId() + '/usercallback';
}

function oauthEscape_(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function getOauthApp_(pid) {
  const raw = PropertiesService.getScriptProperties().getProperty('OAUTH_' + pid.toUpperCase() + '_APP');
  try { const a = raw ? JSON.parse(raw) : null; return a && a.id && a.secret ? a : null; } catch (e) { return null; }
}

function loadOauthToken_(pid, scope) {
  const raw = store_(scope || 'shared').getProperty('OAUTH_' + pid.toUpperCase());
  try { return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
}

function saveOauthToken_(pid, tok, scope) {
  store_(scope || 'shared').setProperty('OAUTH_' + pid.toUpperCase(), JSON.stringify(tok));
}

/** Актуальный токен провайдера или null, если вход через OAuth не выполнялся. Продлевает заранее. */
const OAUTH_WARNED = {};

function getOauthToken_(pid, scope) {
  scope = scope || 'shared';
  const p = OAUTH[pid];
  let tok = loadOauthToken_(pid, scope);
  if (!p || !tok || !tok.accessToken) return null;
  const left = tok.expiresAt ? tok.expiresAt - Date.now() : Infinity;
  if (left < p.refreshBeforeMs) {
    const app = getOauthApp_(pid);
    let fresh = null;
    if (p.refresh && app) {
      try { fresh = p.refresh(app, tok); } catch (e) { console.warn('OAuth refresh ' + pid + ': ' + e.message); }
    }
    if (fresh) {
      fresh.refreshToken = fresh.refreshToken || tok.refreshToken;
      saveOauthToken_(pid, fresh, scope);
      tok = fresh;
    } else if (left <= 0) {
      throw new Error('Вход через OAuth («' + p.title + '», ' + scopeTitle_(scope) + ') истёк. Меню «📊 Коннектор» → «Вход через OAuth» → войдите заново.');
    } else if (!OAUTH_WARNED[pid + scope]) {
      // токен ещё работает, но продлить не удалось — предупреждаем заранее (один раз за запуск)
      OAUTH_WARNED[pid + scope] = true;
      pushError_('⚠ OAuth «' + p.title + '» (' + scopeTitle_(scope) + '): продление не удалось, токен истекает через ' +
        Math.ceil(left / 864e5) + ' дн. — войдите заново: «📊 Коннектор» → «Вход через OAuth».');
    }
  }
  return tok.accessToken;
}

function oauthLoginYandex() { oauthLogin_('yandex'); }
function oauthLoginMeta() { oauthLogin_('meta'); }
function oauthLoginTiktok() { oauthLogin_('tiktok'); }

function oauthLogin_(pid) {
  const ui = SpreadsheetApp.getUi();
  const p = OAUTH[pid];
  const scope = askScope_('Вход ' + p.title);
  if (!scope) return;
  let app = getOauthApp_(pid);
  if (!app) {
    const a = ui.prompt(p.title + ': Client ID', p.appHelp + '\n\nRedirect URI, который нужно указать в приложении:\n' +
      oauthRedirectUri_() + '\n\nВведите Client ID / App ID:', ui.ButtonSet.OK_CANCEL);
    if (a.getSelectedButton() !== ui.Button.OK) return;
    const b = ui.prompt(p.title + ': Client Secret', 'Секрет сохранится в свойствах скрипта (в ячейках его не видно).', ui.ButtonSet.OK_CANCEL);
    if (b.getSelectedButton() !== ui.Button.OK) return;
    const id = a.getResponseText().trim(), secret = b.getResponseText().trim();
    if (!/^[A-Za-z0-9_.\-]{3,100}$/.test(id) || !/^\S{8,200}$/.test(secret)) { ui.alert('Неверный формат Client ID или Secret.'); return; }
    PropertiesService.getScriptProperties().setProperty('OAUTH_' + pid.toUpperCase() + '_APP', JSON.stringify({ id: id, secret: secret }));
    app = { id: id, secret: secret };
  }
  const state = ScriptApp.newStateToken().withMethod('oauthCallback').withArgument('provider', pid)
    .withArgument('scope', scope).withTimeout(900).createToken();
  const url = p.authorizeUrl(app, oauthRedirectUri_(), state);
  const html = HtmlService.createHtmlOutput(
    '<div style="font:14px Arial,sans-serif;padding:8px"><p>1. Откройте окно авторизации и подтвердите доступ.</p>' +
    '<p><a href="' + oauthEscape_(url) + '" target="_blank">Открыть окно авторизации</a></p>' +
    '<p>2. Когда появится «Готово», закройте его и это окно. Проверить: «Статус подключений».</p></div>')
    .setWidth(420).setHeight(190);
  ui.showModalDialog(html, p.title);
}

/** Вызывается Apps Script по state-токену после редиректа провайдера. Имя функции менять нельзя. */
function oauthCallback(e) {
  const prm = (e && e.parameter) || {};
  const p = OAUTH[prm.provider];
  const page = (title, text) => HtmlService.createHtmlOutput(
    '<div style="font:14px Arial,sans-serif;padding:24px"><h3>' + oauthEscape_(title) + '</h3><p>' + oauthEscape_(text) + '</p></div>');
  const secrets = [];   // маскируем в тексте ошибки: ключ приложения и одноразовый код
  try {
    if (!p) throw new Error('Неизвестный провайдер');
    if (prm.error) throw new Error(String(prm.error_description || prm.error).slice(0, 300));
    const code = prm[p.codeParam];
    if (!code) throw new Error('Провайдер не вернул код авторизации');
    const app = getOauthApp_(prm.provider);
    if (!app) throw new Error('Не заданы Client ID / Secret приложения');
    secrets.push(app.secret, code);
    // callback выполняется от имени того, кто вошёл, — личный токен попадает в его свойства
    const scope = prm.scope === 'personal' ? 'personal' : 'shared';
    saveOauthToken_(prm.provider, p.exchange(app, oauthRedirectUri_(), code), scope);
    return page('Готово', 'Подключено (' + scopeTitle_(scope) + '): ' + p.title + '. Закройте это окно и вернитесь в таблицу.');
  } catch (err) {
    let msg = String(err && err.message || err);
    secrets.forEach(x => { if (x) msg = msg.split(x).join('***'); });
    return page('Ошибка авторизации', msg);
  }
}

function oauthShowStatus() {
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  const one = tok => tok ? '✓' + (tok.expiresAt ? ' до ' + showDate_(Utilities.formatDate(new Date(tok.expiresAt), tz, 'yyyy-MM-dd')) : '') +
    (tok.advertiserIds && tok.advertiserIds.length ? ' (кабинеты: ' + tok.advertiserIds.join(', ') + ')' : '') : '—';
  const lines = Object.keys(OAUTH).map(pid => {
    const app = getOauthApp_(pid);
    return OAUTH[pid].title + (app ? '' : ' (ключи приложения не заданы)') +
      '\n    лично вы: ' + one(loadOauthToken_(pid, 'personal')) + '   общий: ' + one(loadOauthToken_(pid, 'shared'));
  });
  SpreadsheetApp.getUi().alert('Вход через OAuth\n\n' + lines.join('\n') + '\n\nRedirect URI:\n' + oauthRedirectUri_());
}

function oauthDisconnect() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Отключить OAuth', 'Введите: yandex, meta или tiktok', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  const pid = r.getResponseText().trim().toLowerCase();
  if (!OAUTH[pid]) { ui.alert('Неизвестный провайдер: ' + pid); return; }
  const scope = askScope_('Отключить ' + OAUTH[pid].title);
  if (!scope) return;
  store_(scope).deleteProperty('OAUTH_' + pid.toUpperCase());
  if (scope === 'shared' && ui.alert('Также удалить ключи приложения (Client ID / Secret)?', ui.ButtonSet.YES_NO) === ui.Button.YES) {
    PropertiesService.getScriptProperties().deleteProperty('OAUTH_' + pid.toUpperCase() + '_APP');
  }
  ui.alert('Отключено (' + scopeTitle_(scope) + '): ' + OAUTH[pid].title);
}

// ===================== СРАВНЕНИЕ ПЕРИОДОВ =====================
// Лист «Сравнение»: строка = лист с данными + период + режим. Считается ИЗ ИСТОРИИ на листе —
// второго запроса к API нет. PREV — предыдущий отрезок той же длины; MOM/QOQ/YOY — календарный
// сдвиг окна на 1/3/12 мес (день прижимается к концу месяца: 31-03 → 28-02).
// THIS_MONTH даёт «месяц-к-дате» против «месяца-к-дате». Пересчёт в конце прогона (до рассылки)
// и вручную из меню. Токены не нужны: данные уже в таблице, результат общий для команды.

const COMPARE_HEADERS = ['Вкл', 'Лист с данными', 'Период', 'Сравнить с', 'Разбивки (через запятую; пусто — итог)', 'Метрики (через запятую; пусто — авто)', 'Лист результата', 'Статус', 'Обновлено', 'Строк'];
const CCOL = { ON: 1, SHEET: 2, PERIOD: 3, MODE: 4, DIMS: 5, METRICS: 6, TARGET: 7, STATUS: 8, UPDATED: 9, ROWS: 10 };
const COMPARE_MODES = ['PREV', 'MOM', 'QOQ', 'YOY'];
// Коэффициенты, доли и уникальные охваты суммировать по дням нельзя — авто-подбор метрик их исключает
// (явный список в «Метриках» можно задать). Имена в CamelCase (AvgCpc, bounceRate) разбираются на слова.
function isRatioField_(h) {
  const w = String(h).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (w.indexOf('per') >= 0 || /_delta(_pct)?$/.test(String(h))) return true;   // cost_per_conversion, value_per_…
  if (w.indexOf('users') >= 0 && w.indexOf('new') < 0) return true;              // уникальные пользователи не складываются
  return w.some(x => /^(ctr|cpc|cpm|cpv|cpe|cpa|cpp|cpi|ecpm|ecpc|ecpa|ecpi|roas|roi|cvr|rate|ratio|pct|percent|percentage|share|avg|average|bounce|frequency|position|reach|fx)$/.test(x));
}

function setupCompareSheet() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(COMPARE_SHEET);
  const isNew = !sh;
  if (isNew) sh = ss.insertSheet(COMPARE_SHEET);
  sh.getRange(1, 1, 1, COMPARE_HEADERS.length).setValues([COMPARE_HEADERS])
    .setFontWeight('bold').setBackground('#1f2937').setFontColor('#ffffff').setWrap(true);
  sh.setFrozenRows(1);
  if (isNew || sh.getLastRow() < 2) {
    sh.getRange(2, 1, 1, COMPARE_HEADERS.length).setValues([[false, 'Meta', 'THIS_MONTH', 'MOM', 'campaign_name', 'spend,clicks', 'Сравнение — Meta', '', '', '']]);
  }
  if (sh.getMaxRows() < 31) sh.insertRowsAfter(sh.getMaxRows(), 31 - sh.getMaxRows());
  const rows = sh.getMaxRows() - 1;
  sh.getRange(2, CCOL.ON, rows, 1).insertCheckboxes();
  sh.getRange(2, CCOL.MODE, rows, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(COMPARE_MODES, true).setAllowInvalid(false)
      .setHelpText('PREV — предыдущий отрезок той же длины; MOM/QOQ/YOY — сдвиг на 1/3/12 мес. Окно сравнения должно быть в истории листа.').build());
  const widths = [50, 180, 160, 120, 240, 260, 200, 320, 140, 70];
  widths.forEach((w, i) => sh.setColumnWidth(i + 1, w));
  ss.setActiveSheet(sh);
  toast_('Лист «' + COMPARE_SHEET + '» готов. История листа должна покрывать окно сравнения (первая выгрузка — большим периодом).');
}

/** Меню: пересчитать сейчас, не дожидаясь конца прогона. */
function compareNow() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('Сейчас идёт обновление — попробуйте через минуту.');
  try {
    RUN_DEADLINE = Date.now() + MAX_RUNTIME_MS;
    buildComparisons_();
    flushErrors_();
  } finally { lock.releaseLock(); }
}

/** Календарный сдвиг yyyy-MM-dd на n месяцев; день прижимается к концу целевого месяца. */
function shiftMonths_(iso, n) {
  const p = String(iso).split('-').map(Number);
  const t = p[1] - 1 + n;
  const y = p[0] + Math.floor(t / 12);
  const m = ((t % 12) + 12) % 12;
  const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  const d = Math.min(p[2], dim);
  return y + '-' + ('0' + (m + 1)).slice(-2) + '-' + ('0' + d).slice(-2);
}

/** Окно сравнения для текущего [from..to]. */
function compareWindow_(from, to, mode) {
  if (mode === 'PREV') {
    const len = Math.round((Date.parse(to) - Date.parse(from)) / 864e5) + 1;
    const pTo = new Date(Date.parse(from) - 864e5).toISOString().slice(0, 10);
    const pFrom = new Date(Date.parse(pTo) - (len - 1) * 864e5).toISOString().slice(0, 10);
    return { from: pFrom, to: pTo };
  }
  const n = mode === 'MOM' ? -1 : mode === 'QOQ' ? -3 : -12;
  return { from: shiftMonths_(from, n), to: shiftMonths_(to, n) };
}

/** Пересчёт всех включённых строк «Сравнения». Ошибка строки не мешает остальным и не роняет прогон. */
function buildComparisons_() {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(COMPARE_SHEET);
  if (!sh || sh.getLastRow() < 2) return;
  const tz = ss.getSpreadsheetTimeZone();
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, COMPARE_HEADERS.length).getValues();
  const sources = {};   // лист результата не может быть источником ни одной включённой строки
  rows.forEach((row, i) => { if (row[CCOL.ON - 1] === true) sources[String(row[CCOL.SHEET - 1] || '').trim()] = i + 2; });
  const targets = {};
  let done = 0;
  const num = v => typeof v === 'number' ? v : (typeof v === 'string' && /^-?\d+([.,]\d+)?$/.test(v.trim()) ? Number(v.trim().replace(',', '.')) : null);
  // листы, куда пишут строки «Отчётов», — накопленная история: сравнение в них писать не должно
  const reportSheets = {};
  const cfgSh = ss.getSheetByName(CONFIG_SHEET);
  if (cfgSh && cfgSh.getLastRow() >= 2) cfgSh.getRange(2, 1, cfgSh.getLastRow() - 1, COL.SHEET).getValues().forEach((v, i) => {
    const src = String(v[COL.SOURCE - 1] || '').trim().toUpperCase();
    if (src) reportSheets[String(v[COL.SHEET - 1] || '').trim() || src] = i + 2;
  });
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], r = i + 2;
    if (row[CCOL.ON - 1] !== true) continue;
    const name = String(row[CCOL.SHEET - 1] || '').trim();
    const target = String(row[CCOL.TARGET - 1] || '').trim() || ('Сравнение — ' + name);
    try {
      if (RUN_DEADLINE && Date.now() > RUN_DEADLINE - 20 * 1000) {
        sh.getRange(r, CCOL.STATUS).setValue('⏸ Не хватило времени — пересчитаю в следующий прогон');
        continue;
      }
      if (!name) throw new Error('Укажите лист с данными');
      const mode = String(row[CCOL.MODE - 1] || 'PREV').trim().toUpperCase();
      if (COMPARE_MODES.indexOf(mode) < 0) throw new Error('Сравнить с: ' + COMPARE_MODES.join(', '));
      if (sources[target]) throw new Error('Лист результата «' + target + '» — источник данных строки ' + sources[target] + ': история была бы перезаписана');
      if (reportSheets[target]) throw new Error('В лист «' + target + '» пишет строка ' + reportSheets[target] + ' «Отчётов» — это история, выберите другой лист результата');
      if (targets[target]) throw new Error('В лист «' + target + '» уже пишет строка ' + targets[target]);
      const data = ss.getSheetByName(name);
      if (!data || data.getLastRow() < 2) throw new Error('Лист «' + name + '» не найден или пуст');
      if (data.getLastRow() * data.getLastColumn() > EMAIL_MAX_CELLS) throw new Error('Лист слишком большой — сделайте лист-сводку');
      const cur = resolvePeriod_(row[CCOL.PERIOD - 1]);
      const prev = compareWindow_(cur.from, cur.to, mode);
      const vals = data.getRange(1, 1, data.getLastRow(), data.getLastColumn()).getValues();   // один проход на оба окна
      const headers = vals[0].map(String);
      const di = headers.findIndex(h => DATE_HEADER.test(h));
      if (di < 0) throw new Error('На листе «' + name + '» нет колонки даты — сравнение по истории невозможно');
      const dims = splitList_(row[CCOL.DIMS - 1]);
      const dimIdx = dims.map(h => { const k = headers.indexOf(h); if (k < 0) throw new Error('Разбивки: нет колонки «' + h + '»'); return k; });
      let metrics = splitList_(row[CCOL.METRICS - 1]);
      if (!metrics.length) {
        const numAt = {};
        for (let k = 1; k < vals.length; k++) for (let j = 0; j < headers.length; j++) if (num(vals[k][j]) !== null) numAt[j] = true;
        metrics = headers.filter((h, j) => j !== di && numAt[j] && !isIdField_(h) && !isRatioField_(h) && h !== ACCOUNT_HEADER);
        if (!metrics.length) throw new Error('Не нашёл суммируемых метрик — задайте список явно');
      }
      const metIdx = metrics.map(h => { const k = headers.indexOf(h); if (k < 0) throw new Error('Метрики: нет колонки «' + h + '»'); return k; });
      const A = {}, B = {};
      for (let k = 1; k < vals.length; k++) {
        const d = cellDate_(vals[k][di], tz);
        if (!d) continue;   // заметки без даты — не данные
        const inA = d >= cur.from && d <= cur.to, inB = d >= prev.from && d <= prev.to;
        if (!inA && !inB) continue;
        const key = dimIdx.length ? dimIdx.map(j => String(vals[k][j] === '' || vals[k][j] === null ? '(пусто)' : vals[k][j])).join('\u0001') : '(всего)';
        const acc = inA ? A : B;
        const sums = acc[key] || (acc[key] = metIdx.map(() => 0));
        metIdx.forEach((j, t) => { const v = num(vals[k][j]); if (v !== null) sums[t] += v; });
      }
      const keys = uniq_(Object.keys(A).concat(Object.keys(B)));
      if (!keys.length) throw new Error('Нет данных ни за ' + showDate_(cur.from) + '–' + showDate_(cur.to) + ', ни за ' + showDate_(prev.from) + '–' + showDate_(prev.to) + ' — дополните историю большим периодом');
      const round6 = v => Math.round(v * 1e6) / 1e6;   // шум плавающей точки
      const outHeaders = dims.length ? dims.slice() : ['Итог'];
      metrics.forEach(h => outHeaders.push(h, h + '_prev', h + '_delta', h + '_delta_pct'));
      const zero = metIdx.map(() => 0);
      const first = dims.length || 1;   // индекс текущей первой метрики в строке результата
      const outRows = keys.map(key => {
        const a = (A[key] || zero).map(round6), b = (B[key] || zero).map(round6);
        const o = dims.length ? key.split('\u0001') : ['(всего)'];
        metrics.forEach((h, t) => {
          const delta = round6(a[t] - b[t]);
          o.push(a[t], b[t], delta, b[t] !== 0 ? Math.round(delta / b[t] * 10000) / 100 : '');
        });
        return o;
      }).sort((x, y) => (y[first] || 0) - (x[first] || 0));
      writeTable_(target, { headers: outHeaders, rows: outRows }, { from: cur.from, to: cur.to }, { mode: 'replace' });
      targets[target] = r;
      sh.getRange(r, CCOL.STATUS, 1, 3).setValues([['✅ ' + showDate_(cur.from) + '–' + showDate_(cur.to) + ' vs ' + showDate_(prev.from) + '–' + showDate_(prev.to), new Date(), outRows.length]]);
      done++;
    } catch (e) {
      const msg = String(e && e.message || e).slice(0, 300);
      sh.getRange(r, CCOL.STATUS).setValue('❌ ' + msg);
      pushError_('📈 Сравнение, строка ' + r + ' [' + name + ']: ' + msg);
    }
  }
  if (done) toast_('📈 Сравнение: листов пересчитано ' + done);
}

// ===================== EMAIL-РАССЫЛКА =====================
// Лист «Рассылка»: строка = лист с данными + получатели. Письмо с CSV-вложением уходит в конце
// успешного прогона (или вручную из меню). DAILY — не чаще раза в день, WEEKLY — раза в 7 дней,
// EVERY_RUN — каждый прогон. «Чьи доступы»: email — только в прогоне этого участника;
// пусто — общая (при автообновлении отправляет SHARED_RUNNER, как общие строки «Отчётов»).
// Отметка «отправлено» общей рассылки — общая для команды, личной — у владельца: повторов нет, кто бы ни запускал.
// Квота MailApp: 100 получателей/день (обычный аккаунт), 1500 (Workspace).

const EMAIL_HEADERS = ['Вкл', 'Лист с данными', 'Получатели (email через запятую)', 'Частота', 'Тема (пусто — по умолчанию)', 'Чьи доступы (email; пусто — общие)', 'Статус', 'Отправлено'];
const ECOL = { ON: 1, SHEET: 2, TO: 3, FREQ: 4, SUBJECT: 5, OWNER: 6, STATUS: 7, SENT: 8 };
const EMAIL_FREQS = ['DAILY', 'WEEKLY', 'EVERY_RUN'];
const EMAIL_MAX_RECIPIENTS = 10;       // защита от случайной рассылки «всем»
const EMAIL_MAX_CELLS = 500000;        // лист больше — не собираем (время/память прогона)
const EMAIL_MAX_CSV = 5 * 1024 * 1024; // ~5 МБ текста; лимит письма Gmail — 25 МБ
// Разделитель CSV: «;» и запятая в дробях — так файл сразу открывается по колонкам в Excel с русской локалью.
// Для английской локали поставьте ',' (тогда дроби будут с точкой).
const CSV_DELIMITER = ';';

function setupEmailSheet() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(EMAIL_SHEET);
  const isNew = !sh;
  if (isNew) sh = ss.insertSheet(EMAIL_SHEET);
  sh.getRange(1, 1, 1, EMAIL_HEADERS.length).setValues([EMAIL_HEADERS])
    .setFontWeight('bold').setBackground('#1f2937').setFontColor('#ffffff').setWrap(true);
  sh.setFrozenRows(1);
  if (isNew || sh.getLastRow() < 2) {
    sh.getRange(2, 1, 1, EMAIL_HEADERS.length).setValues([[false, 'Meta', 'team@example.com', 'DAILY', '', '', '', '']]);
  }
  if (sh.getMaxRows() < 31) sh.insertRowsAfter(sh.getMaxRows(), 31 - sh.getMaxRows());
  const rows = sh.getMaxRows() - 1;
  sh.getRange(2, ECOL.ON, rows, 1).insertCheckboxes();
  sh.getRange(2, ECOL.FREQ, rows, 1).setDataValidation(
    SpreadsheetApp.newDataValidation().requireValueInList(EMAIL_FREQS, true).setAllowInvalid(false)
      .setHelpText('DAILY — раз в день, WEEKLY — раз в 7 дней, EVERY_RUN — каждый прогон').build());
  const widths = [50, 180, 320, 120, 260, 220, 300, 140];
  widths.forEach((w, i) => sh.setColumnWidth(i + 1, w));
  ss.setActiveSheet(sh);
  toast_('Лист «' + EMAIL_SHEET + '» готов: укажите лист с данными и получателей, отметьте «Вкл».');
}

function sendTestEmail() {
  MailApp.sendEmail(me_(), '✅ Коннектор: тест email-рассылки',
    'Письма работают. Настройте получателей на листе «' + EMAIL_SHEET + '».\n\n' + SpreadsheetApp.getActive().getUrl());
  SpreadsheetApp.getUi().alert('Тестовое письмо отправлено на ' + me_() + '. Проверьте почту (и папку «Спам»).');
}

/** Меню: отправить рассылку сейчас, не дожидаясь конца прогона. */
function sendEmailsNow() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) throw new Error('Сейчас идёт обновление — попробуйте через минуту.');
  try {
    RUN_DEADLINE = Date.now() + MAX_RUNTIME_MS;
    RUN_ID = Utilities.getUuid();
    sendEmails_(false);
    flushErrors_();
  } finally { lock.releaseLock(); }
}

/**
 * CSV листа для Excel: BOM (кириллица), даты в DATE_FORMAT, кавычки по RFC 4180.
 * Защита от CSV-инъекции: текст, начинающийся с = + - @, Excel не примет за формулу.
 */
function sheetCsv_(sh, tz) {
  const vals = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues();
  const d = CSV_DELIMITER;
  const cell = v => {
    let s;
    if (Object.prototype.toString.call(v) === '[object Date]') s = Utilities.formatDate(v, tz, DATE_FORMAT.replace(/m/g, 'M'));
    else if (typeof v === 'number') s = d === ';' ? String(v).replace('.', ',') : String(v);
    else {
      s = String(v === null || v === undefined ? '' : v);
      if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+([.,]\d+)?$/.test(s)) s = "'" + s;   // CSV-инъекция
    }
    return s.indexOf(d) >= 0 || /["\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return '﻿' + vals.map(r => r.map(cell).join(d)).join('\r\n');
}

/** Рассылки по листу «Рассылка». Ошибка одной строки не мешает остальным и не роняет прогон. */
function sendEmails_(auto) {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(EMAIL_SHEET);
  if (!sh || sh.getLastRow() < 2) return;
  const me = me_();
  const tz = ss.getSpreadsheetTimeZone();
  const today = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const runner = PropertiesService.getScriptProperties().getProperty('SHARED_RUNNER');
  const rows = sh.getRange(2, 1, sh.getLastRow() - 1, EMAIL_HEADERS.length).getValues();
  let sent = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i], r = i + 2;
    if (row[ECOL.ON - 1] !== true) continue;
    const owner = String(row[ECOL.OWNER - 1] || '').trim().toLowerCase();
    if (owner ? owner !== me : (auto && runner && runner !== me)) continue;   // как rowIsMine_
    const name = String(row[ECOL.SHEET - 1] || '').trim();
    try {
      if (RUN_DEADLINE && Date.now() > RUN_DEADLINE - 15 * 1000) {
        sh.getRange(r, ECOL.STATUS).setValue('⏸ Не хватило времени — отправлю в следующий прогон');
        continue;   // отметку не ставим — письмо уйдёт в следующий прогон
      }
      if (!name || isServiceSheet_(name)) throw new Error('Укажите лист с данными (не служебный)');
      const freq = String(row[ECOL.FREQ - 1] || 'DAILY').trim().toUpperCase();
      if (EMAIL_FREQS.indexOf(freq) < 0) throw new Error('Частота: ' + EMAIL_FREQS.join(', '));
      const to = uniq_(splitList_(row[ECOL.TO - 1]).map(x => x.toLowerCase()));
      if (!to.length) throw new Error('Не заданы получатели');
      if (to.some(x => !/^[^\s@;,]+@[^\s@;,]+\.[^\s@;,]+$/.test(x))) throw new Error('Неверный email получателя');
      if (to.length > EMAIL_MAX_RECIPIENTS) throw new Error('Больше ' + EMAIL_MAX_RECIPIENTS + ' получателей — разделите рассылку');
      // отметка «отправлено»: у общей рассылки — общая, у личной — у владельца; ключ — сама рассылка, а не номер строки
      const store = owner ? runProps_() : PropertiesService.getScriptProperties();
      const key = 'EMAIL_SENT_' + hash_([name, to.join(','), owner].join('|'));   // смена частоты не шлёт повторно
      const last = store.getProperty(key) || '';
      if (freq === 'DAILY' && last >= today) continue;
      if (freq === 'WEEKLY' && last && Date.parse(today) - Date.parse(last) < 7 * 864e5) continue;
      if (freq === 'EVERY_RUN' && store.getProperty(key + '_RUN') === RUN_ID) continue;
      const data = ss.getSheetByName(name);
      if (!data || data.getLastRow() < 1) throw new Error('Лист «' + name + '» не найден или пуст');
      if (data.getLastRow() * data.getLastColumn() > EMAIL_MAX_CELLS) throw new Error('Лист слишком большой для письма — сделайте отдельный лист-сводку');
      if (MailApp.getRemainingDailyQuota() < to.length) throw new Error('Квота MailApp на сегодня исчерпана (осталось ' + MailApp.getRemainingDailyQuota() + ')');
      const csv = sheetCsv_(data, tz);
      if (csv.length > EMAIL_MAX_CSV) throw new Error('CSV больше 5 МБ — сузьте лист или период');
      const subject = String(row[ECOL.SUBJECT - 1] || '').trim() || ('📊 ' + name + ' — ' + showDate_(today));
      MailApp.sendEmail({
        to: to.join(','),
        subject: subject,
        body: 'Отчёт «' + name + '» (CSV во вложении, ' + (data.getLastRow() - 1) + ' строк).\nТаблица: ' + ss.getUrl() + '\n\nПисьмо отправлено коннектором автоматически.',
        attachments: [Utilities.newBlob(csv, 'text/csv', name + '_' + showDate_(today) + '.csv')]
      });
      store.setProperty(key, today);
      store.setProperty(key + '_RUN', RUN_ID);
      sh.getRange(r, ECOL.STATUS, 1, 2).setValues([['✅ отправлено: ' + to.join(', '), new Date()]]);
      sent++;
    } catch (e) {
      const msg = String(e && e.message || e).slice(0, 300);
      sh.getRange(r, ECOL.STATUS).setValue('❌ ' + msg);
      pushError_('📧 Рассылка, строка ' + r + ' [' + name + ']: ' + msg);
    }
  }
  if (sent) toast_('📧 Рассылка: писем отправлено ' + sent);
}

// ===================== ВСПОМОГАТЕЛЬНОЕ =====================

function getConfigSheet_() {
  const sh = SpreadsheetApp.getActive().getSheetByName(CONFIG_SHEET);
  if (!sh) throw new Error('Нет листа «' + CONFIG_SHEET + '». Меню «📊 Коннектор» → «Создать / восстановить лист настроек».');
  return sh;
}

/** Токен площадки: личная строка — личный (OAuth, затем ручной), потом общий; общая строка — только общий. */
function getToken_(key) {
  const provider = TOKEN_PROVIDER[key];
  const scopes = TOKEN_SCOPE === 'personal' ? ['personal', 'shared'] : ['shared'];
  for (const scope of scopes) {
    const viaOauth = provider ? getOauthToken_(provider, scope) : null;   // OAuth приоритетнее ручного токена
    if (viaOauth) return viaOauth;
    const t = store_(scope).getProperty(key);
    if (t) return t;
  }
  throw new Error('Не задан ' + TOKEN_KEYS[key] + (TOKEN_SCOPE === 'personal' ? ' (ни личный, ни общий)' : ' (общий)') +
    '. Меню «📊 Коннектор» → ' + (provider ? '«Вход через OAuth» или ' : '') + '«Ввести токены доступа».');
}

/**
 * GET/POST с повторами при лимитах и сбоях площадки. options.once = true — для запросов, которые что-то создают
 * или запускают (новый отчёт, запуск): 5xx не повторяется вслепую — площадка могла уже выполнить запрос,
 * и повтор создал бы дубль. 429 повторяется всегда: при нём площадка запрос не выполняет.
 */
function fetchJson_(url, options) {
  const opt = Object.assign({ muteHttpExceptions: true }, options || {});
  const once = !!opt.once;
  delete opt.once;
  for (let attempt = 0; attempt < 4; attempt++) {
    checkTime_();
    const resp = UrlFetchApp.fetch(url, opt);
    const code = resp.getResponseCode();
    const text = resp.getContentText();
    let json = null;
    try { json = JSON.parse(text); } catch (ignore) {}
    const metaErr = json && json.error && typeof json.error === 'object' ? json.error : null;
    const metaCode = metaErr ? metaErr.code : undefined;
    // Meta отвечает кодом 1 и на «слишком большой запрос» — повтор того же запроса бесполезен
    // и кодом 100 / подкодом 1487534 — лимит данных на один запрос Insights
    const tooBig = (metaCode === 1 && /reduce the amount of data/i.test(String(metaErr.message || ''))) ||
      (metaCode === 100 && metaErr.error_subcode === 1487534);
    const retry = code === 429 || (code >= 500 && !once) ||
      (metaCode !== undefined && !tooBig && META_RETRY_CODES.indexOf(metaCode) >= 0) ||   // Meta: лимит как HTTP 400
      (json && json.code === 40100);                                                     // TikTok: лимит как HTTP 200
    if (retry) {
      if (attempt < 3) Utilities.sleep(2000 * Math.pow(2, attempt));   // после последней попытки не ждём
      continue;
    }
    if (!json) throw new Error('HTTP ' + code + ': ' + text.slice(0, 300));
    if (tooBig) throw new Error('Meta: слишком большой запрос — сократите период, уберите разбивки или часть полей.');
    if (code >= 400) throw new Error('HTTP ' + code + ': ' + errorText_(json, text));
    return json;
  }
  throw new Error('Сервис перегружен или недоступен (несколько повторов подряд). Попробуйте позже.');
}

/** Ошибка, после которой неизвестно, выполнила ли площадка запрос (5xx, обрыв): не 4xx-отказ. */
function isAmbiguous_(e) {
  return !/^HTTP 4\d\d/.test(String(e && e.message || e)) && !/^HTTP 429/.test(String(e && e.message || e));
}

/**
 * Числовой параметр из «Доп. параметров» с проверкой до запроса к площадке (A-12):
 * max_rows=abc или max_rows=-5 — понятная ошибка, а не NaN в запросе.
 */
function numParam_(extra, key, def, min, max, integer) {
  const raw = extra[key];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(String(raw).trim().replace(',', '.'));
  if (!isFinite(n) || n < min || n > max || (integer && Math.floor(n) !== n)) {
    throw new Error(key + '=' + raw + ': ' + (integer ? 'целое ' : '') + 'число от ' + min + ' до ' + max);
  }
  return n;
}

function errorText_(json, text) {
  if (json.error) {
    if (typeof json.error === 'string') return json.error;
    return json.error.error_user_msg || json.error.message || JSON.stringify(json.error).slice(0, 300);
  }
  if (json.errors && json.errors.length) return json.errors.map(e => e.message).join('; ');
  return json.message || text.slice(0, 300);
}

/**
 * Запись выгрузки в лист.
 *  - Есть колонка даты (date / date_start / stat_time_day / segments.date) → история накапливается:
 *    строки за период [from..to] заменяются, всё остальное остаётся. Режим можно задать явно в «Доп. параметрах»:
 *    mode=upsert или mode=replace (полная перезапись, как в v2.0).
 *  - Лист общий для нескольких строк настроек (cfg.sharedKey) → добавляется колонка source_account,
 *    и каждая строка заменяет только свои данные; данные других кабинетов на листе не трогаются.
 *  - Начало листа (строки старше периода, уже отсортированные по дате) не перечитывается и не переписывается:
 *    время записи зависит от размера периода, а не от всей накопленной истории.
 *  - Новые колонки (например, actions:purchase появились в Meta) дописываются справа, старые данные сохраняются.
 *  - Пустой ответ API не стирает накопленное. Лист не очищается до записи: при сбое старые данные остаются.
 * @return {'OK'|'EMPTY'}
 */
function writeTable_(name, table, range, cfg) {
  checkTime_();
  const ss = SpreadsheetApp.getActive();
  if (isServiceSheet_(name)) throw new Error('Нельзя писать данные в лист «' + name + '»');
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  restoreWrite_(sh);   // прошлая запись в этот лист оборвалась — сначала возвращаем лист в исходное состояние
  const tz = ss.getSpreadsheetTimeZone();
  const mode = (cfg && cfg.mode) || (table.replace ? 'replace' : '');   // источник-снимок (Airtable) — перезапись
  const key = (cfg && cfg.sharedKey) || '';   // непусто → лист общий для нескольких строк настроек

  let headers = table.headers.slice();
  let fresh = table.rows.map(r => headers.map((_, i) => (r[i] === undefined || r[i] === null) ? '' : r[i]));
  if (key) {
    headers = [ACCOUNT_HEADER].concat(headers);
    fresh = fresh.map(r => [key].concat(r));
  }
  const oldRows = sh.getLastRow(), oldCols = sh.getLastColumn();
  const hasData = oldRows > 0 && oldCols > 0;
  if (!fresh.length && hasData) return 'EMPTY';

  const dailyMeta = cfg && cfg.source === 'META' && cfg.extra && cfg.extra.time_increment &&
    String(cfg.extra.time_increment) !== '1';   // не посуточная разбивка — даты не уникальны
  const dateName = mode !== 'replace' && !dailyMeta ? headers.filter(h => DATE_HEADER.test(String(h)))[0] : undefined;
  if (mode === 'upsert' && !dateName) throw new Error('mode=upsert: в отчёте нет колонки даты');
  const merge = !!dateName || !!key;   // дописываем/заменяем часть строк, а не весь лист

  let data = fresh;
  let skip = 0;   // строк в начале листа (после заголовка), которые остаются как есть
  if (merge && hasData) {
    const oldHeaders = sh.getRange(1, 1, 1, oldCols).getValues()[0].map(String);
    const oldDateIdx = dateName ? oldHeaders.indexOf(dateName) : -1;
    if (dateName && oldDateIdx < 0) {
      throw new Error('На листе «' + name + '» нет колонки «' + dateName + '» — это не выгрузка коннектора. ' +
        'Укажите mode=replace один раз, чтобы перезаписать лист.');
    }
    const oldKeyIdx = key ? oldHeaders.indexOf(ACCOUNT_HEADER) : -1;
    // объединяем заголовки: порядок старых колонок сохраняется, новые дописываются справа
    const merged = oldHeaders.slice();
    headers.forEach(h => { if (merged.indexOf(h) < 0) merged.push(h); });
    const body = oldRows - 1;

    // неизменное начало: строки до начала периода, идущие по возрастанию даты
    let prefixLast = '';
    if (dateName && merged.length === oldHeaders.length && body > 0) {
      const dates = sh.getRange(2, oldDateIdx + 1, body, 1).getValues();
      while (skip < body) {
        const d = cellDate_(dates[skip][0], tz);
        if (!d || d >= range.from) break;                   // период или строка без даты — дальше переписываем
        if (d < prefixLast) { skip = 0; break; }            // нарушен порядок — переписываем всё
        prefixLast = d; skip++;
      }
      if (!skip) prefixLast = '';
    }

    const collect = from => {
      const rest = body - from > 0 ? sh.getRange(2 + from, 1, body - from, oldCols).getValues() : [];
      const out = [];
      rest.forEach(row => {
        if (row.every(v => v === '' || v === null || v === undefined)) return;   // пустые строки
        const d = dateName ? cellDate_(row[oldDateIdx], tz) : '';
        // строки без даты (заметки, итоги) сохраняются и уходят в конец листа
        const inRange = !dateName || (!!d && d >= range.from && d <= range.to);
        const own = !key || oldKeyIdx < 0 || row[oldKeyIdx] === '' || String(row[oldKeyIdx]) === key;
        if (inRange && own) return;                                              // заменится свежими данными
        const o = merged.map((_, j) => (j < row.length && row[j] !== undefined) ? row[j] : '');
        if (dateName) o[oldDateIdx] = d;
        out.push(o);
      });
      return out;
    };
    let kept = collect(skip);
    // хвост содержит даты раньше неизменного начала (лист сортировали вручную) — переписываем всё
    if (skip && kept.some(o => o[oldDateIdx] && o[oldDateIdx] < prefixLast)) { skip = 0; kept = collect(0); }
    const map = merged.map(h => headers.indexOf(h));
    data = kept.concat(fresh.map(r => map.map(i => i < 0 ? '' : r[i])));
    headers = merged;
  }
  if (dateName) {
    const di = headers.indexOf(dateName);
    const k = v => String(v) || '\uffff';   // строки без даты — в конец
    data = data.map((r, i) => ({ r: r, i: i })).sort((x, y) => {
      const a = k(x.r[di]), b = k(y.r[di]);
      return a < b ? -1 : a > b ? 1 : x.i - y.i;
    }).map(o => o.r);
  }

  const width = headers.length, total = 1 + skip + data.length;
  if (total * Math.max(width, oldCols) > 9500000) throw new Error('Лист упрётся в лимит 10 млн ячеек — сузьте период/разбивки или используйте mode=replace.');
  if (sh.getMaxRows() < total) sh.insertRowsAfter(sh.getMaxRows(), total - sh.getMaxRows());
  if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());

  const idCol = headers.map(h => h === ACCOUNT_HEADER || isIdField_(h));
  // textAll — записи Airtable/Typeform: все строки как текст, кроме даты (остаётся датой для истории)
  const textCol = headers.map(h => (table.textAll && !DATE_HEADER.test(String(h))) || isTextField_(h));

  // запись в несколько шагов не атомарна: сначала копия перезаписываемой части, при сбое — возврат к ней
  beginWrite_(sh, skip, oldRows, oldCols);
  try {
    idCol.forEach((isId, i) => { if (isId) sh.getRange(1, i + 1, total, 1).setNumberFormat('@'); });
    sh.getRange(1, 1, 1, width).setValues([headers]);
    const CHUNK = 20000;
    for (let s0 = 0; s0 < data.length; s0 += CHUNK) {
      const chunk = data.slice(s0, s0 + CHUNK).map(r => r.map((v, i) => idCol[i] ? v
        : textCol[i] && typeof v === 'string' && v !== '' ? "'" + v   // апостроф: Sheets не превратит в число/дату/формулу
        : safeCell_(v)));
      sh.getRange(2 + skip + s0, 1, chunk.length, width).setValues(chunk);
    }
    // хвост от прежней, более длинной выгрузки
    if (oldRows > total) sh.getRange(total + 1, 1, oldRows - total, Math.max(oldCols, width)).clearContent();
    if (oldCols > width) sh.getRange(1, width + 1, Math.max(total, oldRows), oldCols - width).clearContent();

    // колонка даты — в формате DATE_FORMAT (или date_format строки); значения остаются датами
    const dateCol = dateName ? headers.indexOf(dateName) : headers.findIndex(h => DATE_HEADER.test(String(h)));
    if (dateCol >= 0 && data.length) sh.getRange(2 + skip, dateCol + 1, data.length, 1).setNumberFormat((cfg && cfg.dateFormat) || DATE_FORMAT);
  } catch (e) {
    restoreWrite_(sh);   // лист как до записи; историю не портим
    throw e;
  }
  endWrite_(sh);
  sh.getRange(1, 1, 1, width).setFontWeight('bold').setBackground('#f3f4f6');
  sh.setFrozenRows(1);

  if (PROTECT_DATA_SHEETS && sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).length === 0) {
    const p = sh.protect();
    p.setDescription('Сырые данные коннектора. Формулы и дашборды — на отдельных листах.');
    p.setWarningOnly(true);
  }
  return 'OK';
}

// ---------- журнал записи: восстановление листа после оборванной записи ----------
// Перед записью перезаписываемая часть листа (заголовок и строки от первой изменяемой) копируется на скрытый
// лист-копию, в свойствах скрипта — отметка. Запись прошла — отметка снимается. Упала с ошибкой — лист сразу
// возвращается из копии. Оборвалась (Google остановил выполнение) — возврат при следующей записи в этот лист
// или в начале следующего прогона. Так полузаписанный лист не становится «историей» с дублями строк.

function writeKey_(name) { return 'WRITEJ_' + hash_(name); }
function backupName_(name) { return ('⟲ копия ' + name).slice(0, 99); }

function beginWrite_(sh, skip, oldRows, oldCols) {
  const ss = SpreadsheetApp.getActive();
  const name = sh.getName();
  const j = { name: name, skip: skip, oldRows: oldRows, oldCols: oldCols, at: Date.now() };
  if (oldRows > 0 && oldCols > 0) {
    let bs = ss.getSheetByName(backupName_(name));
    if (!bs) { bs = ss.insertSheet(backupName_(name)); bs.hideSheet(); }
    bs.clear();
    const need = 1 + Math.max(0, oldRows - 1 - skip);
    if (bs.getMaxRows() < need) bs.insertRowsAfter(bs.getMaxRows(), need - bs.getMaxRows());
    if (bs.getMaxColumns() < oldCols) bs.insertColumnsAfter(bs.getMaxColumns(), oldCols - bs.getMaxColumns());
    sh.getRange(1, 1, 1, oldCols).copyTo(bs.getRange(1, 1));
    if (oldRows - 1 - skip > 0) sh.getRange(2 + skip, 1, oldRows - 1 - skip, oldCols).copyTo(bs.getRange(2, 1));
  }
  PropertiesService.getScriptProperties().setProperty(writeKey_(name), JSON.stringify(j));
}

function endWrite_(sh) {
  const name = sh.getName();
  PropertiesService.getScriptProperties().deleteProperty(writeKey_(name));
  const bs = SpreadsheetApp.getActive().getSheetByName(backupName_(name));
  if (bs) bs.clear();   // копия больше не нужна; сам скрытый лист остаётся для следующих записей
}

/** Возвращает лист к состоянию до оборванной записи. true — был что восстанавливать. */
function restoreWrite_(sh) {
  const props = PropertiesService.getScriptProperties();
  const name = sh.getName();
  let j = null;
  try { j = JSON.parse(props.getProperty(writeKey_(name)) || 'null'); } catch (ignore) {}
  if (!j) return false;
  const lastRow = sh.getLastRow(), lastCol = sh.getLastColumn();
  const cols = Math.max(lastCol, j.oldCols, 1);
  // всё, что могла изменить запись: заголовок и строки начиная с первой изменяемой
  if (lastRow >= 1) sh.getRange(1, 1, 1, cols).clearContent();
  if (lastRow >= 2 + j.skip) sh.getRange(2 + j.skip, 1, lastRow - 1 - j.skip, cols).clearContent();
  if (j.skip > 0 && lastCol > j.oldCols) sh.getRange(2, j.oldCols + 1, j.skip, lastCol - j.oldCols).clearContent();
  const bs = SpreadsheetApp.getActive().getSheetByName(backupName_(name));
  if (j.oldRows > 0 && bs) {
    bs.getRange(1, 1, 1, j.oldCols).copyTo(sh.getRange(1, 1));
    if (j.oldRows - 1 - j.skip > 0) bs.getRange(2, 1, j.oldRows - 1 - j.skip, j.oldCols).copyTo(sh.getRange(2 + j.skip, 1));
    bs.clear();
  }
  props.deleteProperty(writeKey_(name));
  console.warn('Лист «' + name + '» восстановлен после оборванной записи');
  return true;
}

/** В начале прогона: восстановить все листы, запись в которые оборвалась (даже если их больше не обновляют). */
function restoreAllWrites_() {
  const props = PropertiesService.getScriptProperties();
  const ss = SpreadsheetApp.getActive();
  props.getKeys().filter(k => k.indexOf('WRITEJ_') === 0).forEach(k => {
    let j = null;
    try { j = JSON.parse(props.getProperty(k)); } catch (ignore) {}
    const sh = j && ss.getSheetByName(j.name);
    if (!sh) { props.deleteProperty(k); return; }
    if (restoreWrite_(sh)) pushError_('⚠ Лист «' + j.name + '»: прошлая запись оборвалась — лист восстановлен, данные за её период загрузятся заново');
  });
}

/** Дата ячейки в формате yyyy-MM-dd (Sheets возвращает Date для строк вида 2026-01-31). */
function cellDate_(v, tz) {
  if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  return String(v === null || v === undefined ? '' : v).slice(0, 10);
}

/**
 * Защита от формул: значение из API (название кампании, поисковый запрос), начинающееся с = + @ или -буква,
 * Sheets трактует как формулу. Ведущий апостроф делает его обычным текстом. Длинные числовые строки
 * (≥16 цифр) тоже экранируются — иначе Sheets обрежет точность.
 */
function safeCell_(v) {
  if (typeof v !== 'string') return v;
  if (/^[=+@]/.test(v) || /^-(?![\d.])/.test(v) || /^\d{16,}$/.test(v)) return "'" + v;
  return v;
}

function recordsToTable_(objs, preferred) {
  const headers = [];
  const seen = {};
  const add = k => { if (!seen[k]) { seen[k] = true; headers.push(k); } };
  const present = {};
  objs.forEach(o => Object.keys(o).forEach(k => { present[k] = true; }));
  (preferred || []).forEach(k => { if (present[k] || !objs.length) add(k); });
  objs.forEach(o => Object.keys(o).forEach(add));
  const rows = objs.map(o => headers.map(h => normalize_(h, o[h])));
  return { headers: headers, rows: rows };
}

function isIdField_(h) {
  return /(^id$|_id$|\.id$|Id$|ID$|advertiser_ids?$)/.test(String(h));
}

/** Текстовые разбивки (названия, запросы, страницы): не превращаем в числа — «007» и «2024» остаются как есть. */
function isTextField_(h) {
  return /(^|[._:a-z])(query|page|keyword|search_?term|criterion|name|url|path|title|landing_?page|campaign|source|medium|term|content|agency|partner|partner_name|geo|tracker|network|adgroup|creative|country|phone|phone_number|direction|status|platform|channel)$/i.test(String(h));
}

function normalize_(header, v) {
  if (typeof v !== 'string' || isIdField_(header) || isTextField_(header)) return v;
  if (v.length < 16 && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(v)) return Number(v);
  return v;
}

/**
 * Дата, введённая пользователем: dd-mm-yyyy, dd.mm.yyyy, dd/mm/yyyy или yyyy-mm-dd → yyyy-MM-dd.
 * Американский порядок mm-dd не угадываем: 03-04-2026 — это 3 апреля. Несуществующая дата — ошибка.
 */
function parseUserDate_(s) {
  const t = String(s).trim();
  let y, mo, d, m;
  if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
  else if ((m = t.match(/^(\d{1,2})[-.\/](\d{1,2})[-.\/](\d{4})$/))) { d = +m[1]; mo = +m[2]; y = +m[3]; }
  else throw new Error('Не понял дату «' + t + '». Пишите дд-мм-гггг, например 09-12-2026');
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new Error('Такой даты нет: «' + t + '» (формат дд-мм-гггг)');
  }
  return dt.toISOString().slice(0, 10);
}

/** yyyy-MM-dd → как в DATE_FORMAT (для статусов и сообщений). */
function showDate_(iso, fmt) {
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(iso);
  return String(fmt || DATE_FORMAT).replace(/yyyy/i, m[1]).replace(/mm/i, m[2]).replace(/dd/i, m[3]);
}

/**
 * Период строки. p — текст ячейки или дата (если Sheets сам превратил введённое «09.12.2026» в дату).
 * Текст: TODAY, YESTERDAY, LAST_N_DAYS, THIS_MONTH, LAST_MONTH, THIS_YEAR, дата 09-12-2026,
 * диапазон 01-12-2026:09-12-2026, открытый диапазон 01-12-2026: (по вчера). Даты — дд-мм-гггг или гггг-мм-дд.
 */
function resolvePeriod_(p) {
  const tz = SpreadsheetApp.getActive().getSpreadsheetTimeZone();
  const todayStr = Utilities.formatDate(new Date(), tz, 'yyyy-MM-dd');
  const parts = todayStr.split('-').map(Number);
  const y = parts[0], m = parts[1], d = parts[2];
  const base = Date.UTC(y, m - 1, d);
  const iso = ms => new Date(ms).toISOString().slice(0, 10);
  const daysAgo = n => iso(base - n * 864e5);

  let out;
  if (Object.prototype.toString.call(p) === '[object Date]') {   // ячейка-дата → один день
    if (isNaN(p.getTime())) throw new Error('В колонке «Период» неверная дата');
    const one = Utilities.formatDate(p, tz, 'yyyy-MM-dd');
    out = { from: one, to: one };
  } else {
    const P = String(p === null || p === undefined || p === '' ? 'LAST_30_DAYS' : p).toUpperCase().replace(/\s+/g, '');
    let mm;
    if (P === 'TODAY') out = { from: daysAgo(0), to: daysAgo(0) };
    else if (P === 'YESTERDAY') out = { from: daysAgo(1), to: daysAgo(1) };
    else if ((mm = P.match(/^LAST_(\d+)_DAYS$/)) && Number(mm[1]) > 0) out = { from: daysAgo(Number(mm[1])), to: daysAgo(1) };
    else if (P === 'THIS_MONTH') out = { from: iso(Date.UTC(y, m - 1, 1)), to: daysAgo(0) };
    else if (P === 'LAST_MONTH') out = { from: iso(Date.UTC(y, m - 2, 1)), to: iso(Date.UTC(y, m - 1, 0)) };
    else if (P === 'THIS_YEAR') out = { from: iso(Date.UTC(y, 0, 1)), to: daysAgo(0) };
    else if ((mm = P.match(/^([\d.\/-]+):([\d.\/-]*)$/))) out = { from: parseUserDate_(mm[1]), to: mm[2] ? parseUserDate_(mm[2]) : daysAgo(1) };
    else if (/^[\d.\/-]+$/.test(P)) { const one = parseUserDate_(P); out = { from: one, to: one }; }
    else throw new Error('Не понял период «' + p + '». Примеры: LAST_30_DAYS, LAST_MONTH, 09-12-2026, 01-12-2026:09-12-2026, 01-12-2026:');
  }
  if (out.from > out.to) throw new Error('Начало периода позже конца: ' + showDate_(out.from) + ' → ' + showDate_(out.to));
  return out;
}

function splitRange_(from, to, maxDays) {
  const out = [];
  let start = Date.parse(from + 'T00:00:00Z');
  const end = Date.parse(to + 'T00:00:00Z');
  while (start <= end) {
    const chunkEnd = Math.min(start + (maxDays - 1) * 864e5, end);
    out.push([new Date(start).toISOString().slice(0, 10), new Date(chunkEnd).toISOString().slice(0, 10)]);
    start = chunkEnd + 864e5;
  }
  return out;
}

function splitList_(s) {
  return String(s || '').split(/[,\n]/).map(x => x.trim()).filter(Boolean);
}

function parseExtra_(s) {
  const out = {};
  String(s || '').split(/[;\n]/).forEach(pair => {
    const i = pair.indexOf('=');
    if (i > 0) out[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  });
  return out;
}

function qs_(o) {
  return Object.keys(o)
    .filter(k => o[k] !== undefined && o[k] !== null && o[k] !== '')
    .map(k => encodeURIComponent(k) + '=' + encodeURIComponent(o[k]))
    .join('&');
}

function uniq_(arr) {
  return arr.filter((x, i) => arr.indexOf(x) === i);
}

function lowerKeys_(o) {
  const out = {};
  Object.keys(o || {}).forEach(k => { out[k.toLowerCase()] = o[k]; });
  return out;
}

function ymd_(s) {
  return /^\d{8}$/.test(s) ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : s;
}

function toast_(msg) {
  try { SpreadsheetApp.getActive().toast(msg, 'Коннектор', 8); } catch (e) { console.log(msg); }
}