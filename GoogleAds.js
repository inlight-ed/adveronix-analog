/**
 * Выгрузка Google Ads в Google Таблицу — бесплатно, через встроенные «Скрипты Google Ads». v2.12
 * История накапливается: в запросе вместо периода пишите {DATES}, а `days` задаёт, сколько последних дней
 * перезагружать при каждом запуске; остальная история на листе сохраняется.
 * Запрос без {DATES} работает как раньше (полная перезапись).
 * Куда вставлять: Google Ads → Инструменты → Массовые действия → Скрипты → «+».
 * Затем «Авторизовать», «Просмотр» (тест) и задать «Частоту» — например, ежедневно в 6:00.
 * Работает в обычном аккаунте и в MCC (для MCC перечислите аккаунты в ACCOUNT_IDS).
 * Для очень большого MCC замените последовательный select на AdsManagerApp.executeInParallel.
 */

const VERSION = '2.12';

// ===== НАСТРОЙКИ =====
const SPREADSHEET_URL = 'https://docs.google.com/spreadsheets/d/ВАШ_ID_ТАБЛИЦЫ/edit';
const DATE_FORMAT = 'dd-mm-yyyy';   // как показывать даты на листе (значения остаются датами)
// Перевод сумм в базовую валюту (необязательно): например 'USD'. Валюта кабинета определяется сама,
// курсы — с листа «Курсы» той же таблицы (Дата | Валюта | За 1 USD; пустая дата — курс для всех дат).
const BASE_CURRENCY = '';
const RATES_SHEET = 'Курсы';
const ACCOUNT_IDS = [];   // для MCC: ['123-456-7890', '987-654-3210']; для обычного — пусто

// Оповещения об ошибках (необязательно). При ошибке запуск в Google Ads также помечается как неудачный.
const ALERT_EMAIL = '';        // например 'team@example.com' (несколько — через запятую)
const TG_BOT_TOKEN = '';       // токен бота: виден всем, у кого есть доступ к скриптам аккаунта
const TG_CHAT_ID = '';         // например '-1001234567890'

const REPORTS = [
  {
    sheet: 'Google Ads',
    query:
      'SELECT segments.date, campaign.id, campaign.name, campaign.advertising_channel_type, ' +
      'metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.ctr, metrics.average_cpc, ' +
      'metrics.conversions, metrics.conversions_value ' +
      'FROM campaign ' +
      'WHERE {DATES}',
    days: 30   // перезагружать последние 30 дней (по вчера включительно)
  }
  // {
  //   sheet: 'Google Ads — запросы',
  //   query: 'SELECT segments.date, campaign.name, search_term_view.search_term, metrics.impressions, ' +
  //          'metrics.clicks, metrics.cost_micros, metrics.conversions FROM search_term_view ' +
  //          'WHERE {DATES}',
  //   days: 7
  // }
];

// ===== КОД =====
const MONEY_IN_MICROS = [
  'metrics.average_cpc', 'metrics.average_cpm', 'metrics.average_cpv', 'metrics.average_cpe',
  'metrics.average_cost', 'metrics.cost_per_conversion', 'metrics.cost_per_all_conversions'
];

function main() {
  const ss = SpreadsheetApp.openByUrl(SPREADSHEET_URL);
  const multi = ACCOUNT_IDS.length > 0 && typeof AdsManagerApp !== 'undefined';
  const started = Date.now();
  const errors = [];

  REPORTS.forEach(function (rep) {
    try {
      const range = rep.query.indexOf('{DATES}') >= 0 ? dateRange_(ss, rep.days || 30) : null;
      const query = range
        ? rep.query.replace('{DATES}', "segments.date BETWEEN '" + range.from + "' AND '" + range.to + "'")
        : rep.query;
      const fields = parseSelect_(query);
      const headers = (multi ? ['account'] : []).concat(fields.map(function (f) {
        return f.replace(/_micros$/, '');
      }), BASE_CURRENCY ? ['fx_currency', 'fx_rate'] : []);
      const rows = [];
      const fxDay = range ? range.to : dateRange_(ss, 1).to;   // для отчёта без segments.date — курс на вчера

      if (multi) {
        const it = AdsManagerApp.accounts().withIds(ACCOUNT_IDS).get();
        while (it.hasNext()) {
          const acc = it.next();
          AdsManagerApp.select(acc);
          collect_(query, fields, rows, acc.getName() + ' (' + acc.getCustomerId() + ')', fx_(ss, function () { return acc.getCurrencyCode(); }, fxDay));
        }
      } else {
        collect_(query, fields, rows, null, fx_(ss, function () { return AdsApp.currentAccount().getCurrencyCode(); }, fxDay));
      }

      const res = write_(ss, rep.sheet, headers, rows, range);
      Logger.log(rep.sheet + ': ' + rows.length + ' строк' + (res === 'EMPTY' ? ' (данных нет — лист не менялся)' : ''));
    } catch (e) {
      // ошибка одного отчёта не валит остальные
      Logger.log('ОШИБКА [' + rep.sheet + ']: ' + e.message);
      errors.push(rep.sheet + ': ' + e.message);
    }
  });

  Logger.log('Готово за ' + Math.round((Date.now() - started) / 1000) + ' сек.');
  if (errors.length) {
    alert_('❌ Google Ads → Таблица: ошибок ' + errors.length + '\n' + SPREADSHEET_URL + '\n\n' + errors.join('\n'));
    // запуск помечается в Google Ads как неудачный — видно в истории скриптов
    throw new Error('Отчётов с ошибкой: ' + errors.length + '. ' + errors.join(' | ').slice(0, 500));
  }
}

function alert_(text) {
  text = String(text).slice(0, 4000);
  if (ALERT_EMAIL) {
    try { MailApp.sendEmail(ALERT_EMAIL, 'Google Ads → Таблица: ошибка выгрузки', text); }
    catch (e) { Logger.log('Не удалось отправить письмо: ' + e.message); }
  }
  if (TG_BOT_TOKEN && TG_CHAT_ID) {
    try {
      UrlFetchApp.fetch('https://api.telegram.org/bot' + TG_BOT_TOKEN + '/sendMessage', {
        method: 'post', payload: { chat_id: TG_CHAT_ID, text: text }, muteHttpExceptions: true });
    } catch (e) { Logger.log('Не удалось отправить в Telegram: ' + e.message); }
  }
}

function parseSelect_(q) {
  const m = q.match(/select([\s\S]+?)\sfrom\s/i);
  if (!m) throw new Error('Не найден SELECT … FROM в запросе: ' + q);
  return m[1].split(',').map(function (s) { return s.trim(); }).filter(Boolean);
}

function camel_(s) {
  return s.replace(/_([a-z0-9])/g, function (_, c) { return c.toUpperCase(); });
}

function getPath_(row, field) {
  return field.split('.').reduce(function (o, k) {
    return (o === null || o === undefined) ? undefined : o[camel_(k)];
  }, row);
}

function isId_(f) {
  return /(^|\.)id$|_id$/.test(f);
}

/** Текстовые поля (названия, запросы, ключевые слова): не превращаем в числа, пишем как текст. */
function isText_(f) {
  return /(^|[._])(name|search_term|text|query|keyword|url|final_urls)$/.test(f);
}

/** Денежное поле Google Ads: суммы в микро-единицах, средние цены и ценность конверсий. */
function isMoney_(f) {
  return /micros$/.test(f) || MONEY_IN_MICROS.indexOf(f) >= 0 || /^metrics\.[a-z_]*value[a-z_]*$/.test(f);
}

/** null — перевод выключен; иначе { cur, rate(day) } для валюты кабинета (getCur спрашивается, только если перевод включён). */
function fx_(ss, getCur, fxDay) {
  if (!BASE_CURRENCY) return null;
  const cur = String(getCur() || '').toUpperCase();
  if (cur === BASE_CURRENCY) return { cur: cur, fxDay: fxDay, rate: function () { return 1; } };
  const rates = loadRates_(ss);
  return {
    cur: cur, fxDay: fxDay,
    rate: function (day) {
      let best = null, undated = null;
      (rates[cur] || []).forEach(function (x) { if (!x.date) undated = x; else if (x.date <= day) best = x; });
      const hit = best || undated;
      if (!hit) throw new Error('Нет курса ' + cur + ' → ' + BASE_CURRENCY + ' на ' + day + ' на листе «' + RATES_SHEET + '»');
      return hit.rate;
    }
  };
}

let RATES_CACHE = null;
function loadRates_(ss) {
  if (RATES_CACHE) return RATES_CACHE;
  const sh = ss.getSheetByName(RATES_SHEET);
  if (!sh) throw new Error('Нет листа «' + RATES_SHEET + '» с курсами (Дата | Валюта | За 1 ' + BASE_CURRENCY + ')');
  const tz = ss.getSpreadsheetTimeZone();
  const last = sh.getLastRow();
  const vals = last >= 2 ? sh.getRange(2, 1, last - 1, 3).getValues() : [];
  RATES_CACHE = {};
  vals.forEach(function (r) {
    const cur = String(r[1] || '').trim().toUpperCase();
    const rate = typeof r[2] === 'number' ? r[2] : Number(String(r[2]).replace(',', '.'));
    if (!/^[A-Z]{3}$/.test(cur) || !(rate > 0)) return;
    let date = '';
    if (Object.prototype.toString.call(r[0]) === '[object Date]') date = Utilities.formatDate(r[0], tz, 'yyyy-MM-dd');
    else if (String(r[0]).trim()) {
      const m = String(r[0]).trim().match(/^(\d{1,2})[-.\/](\d{1,2})[-.\/](\d{4})$/);
      date = m ? m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2) : String(r[0]).trim().slice(0, 10);
    }
    (RATES_CACHE[cur] = RATES_CACHE[cur] || []).push({ date: date, rate: rate });
  });
  Object.keys(RATES_CACHE).forEach(function (c) { RATES_CACHE[c].sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; }); });
  return RATES_CACHE;
}

function collect_(query, fields, rows, accountName, fx) {
  const it = AdsApp.search(query);
  const di = fields.indexOf('segments.date');
  while (it.hasNext()) {
    const r = it.next();
    const vals = fields.map(function (f) {
      let v = getPath_(r, f);
      if (v === undefined || v === null) return '';
      if (/micros$/.test(f) || MONEY_IN_MICROS.indexOf(f) >= 0) return Number(v) / 1e6;
      if (typeof v === 'object') return JSON.stringify(v);
      if (!isId_(f) && !isText_(f) && typeof v === 'string' && v.length < 16 && /^-?\d+(\.\d+)?$/.test(v)) return Number(v);
      return v;
    });
    if (fx) {   // перевод сумм в BASE_CURRENCY по курсу на дату строки
      const rate = fx.rate(di >= 0 && vals[di] ? String(vals[di]) : fx.fxDay);
      fields.forEach(function (f, i) {
        if (isMoney_(f) && typeof vals[i] === 'number') vals[i] = Math.round(vals[i] / rate * 1e6) / 1e6;
      });
      vals.push(fx.cur, rate);
    }
    rows.push(accountName !== null ? [accountName].concat(vals) : vals);
  }
}

/** Период [вчера − (days−1) … вчера] по часовому поясу таблицы. */
function dateRange_(ss, days) {
  const today = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone(), 'yyyy-MM-dd').split('-').map(Number);
  const base = Date.UTC(today[0], today[1] - 1, today[2]);
  const iso = function (ms) { return new Date(ms).toISOString().slice(0, 10); };
  return { from: iso(base - days * 864e5), to: iso(base - 864e5) };
}

function cellDate_(v, tz) {
  if (Object.prototype.toString.call(v) === '[object Date]') return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  return String(v === null || v === undefined ? '' : v).slice(0, 10);
}

/** Значение, начинающееся с = + @ или -буква, Sheets считает формулой; апостроф делает его текстом. */
function safeCell_(v) {
  if (typeof v !== 'string') return v;
  if (/^[=+@]/.test(v) || /^-(?![\d.])/.test(v) || /^\d{16,}$/.test(v)) return "'" + v;
  return v;
}

/**
 * Запись в лист. Если задан период (range) и в отчёте есть колонка segments.date — строки за период заменяются,
 * остальная история остаётся. Начало листа (строки старше периода) не перечитывается и не переписывается.
 * Строки без даты (заметки, итоги) сохраняются и уходят в конец. Пустой ответ не стирает лист.
 * @return {'OK'|'EMPTY'}
 */
function write_(ss, name, headers, rows, range) {
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  const tz = ss.getSpreadsheetTimeZone();
  const oldRows = sh.getLastRow(), oldCols = sh.getLastColumn();
  const hasData = oldRows > 0 && oldCols > 0;
  if (!rows.length && hasData) return 'EMPTY';

  const dateName = 'segments.date';
  const upsert = !!range && headers.indexOf(dateName) >= 0;
  let hdr = headers.slice();
  let data = rows.map(function (r) { return hdr.map(function (_, i) { return r[i] === undefined || r[i] === null ? '' : r[i]; }); });
  let skip = 0;   // строк в начале листа, которые остаются как есть

  if (upsert && hasData) {
    const oldHeaders = sh.getRange(1, 1, 1, oldCols).getValues()[0].map(String);
    const di = oldHeaders.indexOf(dateName);
    if (di < 0) throw new Error('На листе «' + name + '» нет колонки ' + dateName + ' — это не выгрузка скрипта. Уберите {DATES} из запроса или очистите лист.');
    const merged = oldHeaders.slice();
    hdr.forEach(function (h) { if (merged.indexOf(h) < 0) merged.push(h); });
    const body = oldRows - 1;
    let prefixLast = '';
    if (merged.length === oldHeaders.length && body > 0) {
      const dates = sh.getRange(2, di + 1, body, 1).getValues();
      while (skip < body) {
        const d = cellDate_(dates[skip][0], tz);
        if (!d || d >= range.from) break;                   // период или строка без даты — дальше переписываем
        if (d < prefixLast) { skip = 0; break; }            // нарушен порядок — переписываем всё
        prefixLast = d; skip++;
      }
      if (!skip) prefixLast = '';
    }
    const collect = function (from) {
      const rest = body - from > 0 ? sh.getRange(2 + from, 1, body - from, oldCols).getValues() : [];
      const out = [];
      rest.forEach(function (row) {
        if (row.every(function (v) { return v === '' || v === null || v === undefined; })) return;   // пустые строки
        const d = cellDate_(row[di], tz);
        if (d && d >= range.from && d <= range.to) return;   // заменится свежими данными
        // строки без даты (заметки, итоги) сохраняются и уходят в конец листа
        const o = merged.map(function (_, j) { return j < row.length && row[j] !== undefined ? row[j] : ''; });
        o[di] = d;
        out.push(o);
      });
      return out;
    };
    let kept = collect(skip);
    // хвост содержит даты раньше неизменного начала (лист сортировали вручную) — переписываем всё
    if (skip && kept.some(function (o) { return o[di] && o[di] < prefixLast; })) { skip = 0; kept = collect(0); }
    const map = merged.map(function (h) { return hdr.indexOf(h); });
    data = kept.concat(data.map(function (r) { return map.map(function (i) { return i < 0 ? '' : r[i]; }); }));
    hdr = merged;
  }
  if (upsert) {
    const di2 = hdr.indexOf(dateName);
    const k = function (v) { return String(v) || '\uffff'; };   // строки без даты — в конец
    data = data.map(function (r, i) { return { r: r, i: i }; }).sort(function (x, y) {
      const a = k(x.r[di2]), b = k(y.r[di2]);
      return a < b ? -1 : a > b ? 1 : x.i - y.i;
    }).map(function (o) { return o.r; });
  }

  const width = hdr.length, total = 1 + skip + data.length;
  if (total * Math.max(width, oldCols) > 9500000) throw new Error('Лист «' + name + '» упрётся в лимит 10 млн ячеек — уменьшите days или уберите поля.');
  if (sh.getMaxRows() < total) sh.insertRowsAfter(sh.getMaxRows(), total - sh.getMaxRows());
  if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
  const idCol = hdr.map(isId_);
  const textCol = hdr.map(isText_);
  idCol.forEach(function (isId, i) { if (isId) sh.getRange(1, i + 1, total, 1).setNumberFormat('@'); });

  sh.getRange(1, 1, 1, width).setValues([hdr]);
  const CHUNK = 20000;
  for (let s0 = 0; s0 < data.length; s0 += CHUNK) {
    const chunk = data.slice(s0, s0 + CHUNK).map(function (r) {
      return r.map(function (v, i) {
        if (idCol[i]) return v;
        return textCol[i] && typeof v === 'string' && v !== '' ? "'" + v : safeCell_(v);
      });
    });
    sh.getRange(2 + skip + s0, 1, chunk.length, width).setValues(chunk);
  }
  if (oldRows > total) sh.getRange(total + 1, 1, oldRows - total, Math.max(oldCols, width)).clearContent();
  if (oldCols > width) sh.getRange(1, width + 1, Math.max(total, oldRows), oldCols - width).clearContent();
  const dateCol = hdr.indexOf(dateName);
  if (dateCol >= 0 && data.length) sh.getRange(2 + skip, dateCol + 1, data.length, 1).setNumberFormat(DATE_FORMAT);
  sh.getRange(1, 1, 1, width).setFontWeight('bold').setBackground('#f3f4f6');
  sh.setFrozenRows(1);
  if (sh.getProtections(SpreadsheetApp.ProtectionType.SHEET).length === 0) {
    const p = sh.protect();
    p.setDescription('Сырые данные Google Ads. Формулы и дашборды — на отдельных листах.');
    p.setWarningOnly(true);
  }
  return 'OK';
}
