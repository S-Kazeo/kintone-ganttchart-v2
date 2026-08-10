import Gantt from 'frappe-gantt';
// frappe-gantt's package.json "exports" only exposes "." (JS), not a CSS
// subpath, so its CSS can't be pulled in via `import` here - the build
// script concatenates node_modules/frappe-gantt/dist/frappe-gantt.css and
// ./desktop.css into plugin/css/desktop.css directly instead (see
// package.json's "bundle" script).

var PLUGIN_ID = kintone.$PLUGIN_ID;
var shared = window.GanttChartPluginShared;

var ROOT_ID = 'gantt-chart-plugin-root';
var NOTICE_ID = 'gantt-chart-plugin-notice';
var CONTAINER_ID = 'gantt-chart-plugin-container';
var PAGE_SIZE = 500;

// Row-sizing options passed to Frappe Gantt, pinned explicitly (rather than
// left as its library defaults) because the fixed left-hand label column
// built in renderChart() below has to line its own rows up with these same
// numbers using plain CSS heights - Frappe Gantt has no built-in left-side
// label column, so this is the one place this plugin does its own layout
// arithmetic instead of leaving it entirely to the library. If any of these
// change, GANTT_ROW_HEIGHT/GANTT_LABELS_HEADER_HEIGHT below still hold,
// since they're derived from the same constants.
var GANTT_BAR_HEIGHT = 30;
var GANTT_ROW_PADDING = 26;
var GANTT_LOWER_HEADER_HEIGHT = 30;
var GANTT_UPPER_HEADER_HEIGHT = 45;
// Matches Frappe's own header_height formula (update_view_scale() in
// frappe-gantt): lower + upper + a fixed 10px it adds internally.
var GANTT_HEADER_HEIGHT = GANTT_LOWER_HEADER_HEIGHT + GANTT_UPPER_HEADER_HEIGHT + 10;
var GANTT_ROW_HEIGHT = GANTT_BAR_HEIGHT + GANTT_ROW_PADDING;
// Matches Frappe's own first-bar-top formula (compute_y() in frappe-gantt):
// header_height + padding/2. Every row after the first is exactly
// GANTT_ROW_HEIGHT further down, so a fixed row height from here on lines
// up on its own.
var GANTT_LABELS_HEADER_HEIGHT = GANTT_HEADER_HEIGHT + GANTT_ROW_PADDING / 2;

var DEFAULT_FIELD_CODES = shared.DEFAULT_FIELD_CODES;
var escapeHtml = shared.escapeHtml;
var formatApiError = shared.formatApiError;

var currentRenderToken = 0;

var DEFAULT_VIEW_MODE = 'Week';
var VIEW_MODE_STORAGE_KEY_PREFIX = 'ganttChartPlugin.viewMode.';

// The view mode (Day/Week/Month/Year) the user last picked from Frappe
// Gantt's own dropdown. renderChart() re-creates the Gantt instance from
// scratch on every render (e.g. a stray duplicate app.record.index.show
// firing) - without remembering this, each rebuild would silently reset
// to a hardcoded default, which looks like the view mode "changing
// itself". null means "not loaded from localStorage yet for this app" -
// it's lazily filled in by loadViewMode() the first time renderChart()
// runs, since appId isn't known any earlier than that.
var lastViewMode = null;

function loadViewMode(appId) {
  try {
    return localStorage.getItem(VIEW_MODE_STORAGE_KEY_PREFIX + appId) || DEFAULT_VIEW_MODE;
  } catch (e) {
    // Storage disabled (private browsing, cookies blocked, etc.) - fall
    // back to the hardcoded default rather than breaking the chart.
    return DEFAULT_VIEW_MODE;
  }
}

function saveViewMode(appId, viewMode) {
  try {
    localStorage.setItem(VIEW_MODE_STORAGE_KEY_PREFIX + appId, viewMode);
  } catch (e) {
    // Ignore - just means the choice won't survive a reload this time.
  }
}

// Only defaults to DEFAULT_FIELD_CODES when the plugin has never been
// configured at all (key entirely absent). Once saved, an explicit ''
// (e.g. "(使用しない)") is respected instead of being coerced back to the
// default - otherwise there'd be no way to turn an optional field off.
function resolveOptionalField(savedConfig, key) {
  return Object.prototype.hasOwnProperty.call(savedConfig, key + '_field')
    ? savedConfig[key + '_field']
    : DEFAULT_FIELD_CODES[key];
}

function getResolvedConfig() {
  var savedConfig = kintone.plugin.app.getConfig(PLUGIN_ID) || {};
  var fieldCodes = {};

  ['title', 'start', 'end', 'progress'].forEach(function(key) {
    fieldCodes[key] = savedConfig[key + '_field'] || DEFAULT_FIELD_CODES[key];
  });

  fieldCodes.number = resolveOptionalField(savedConfig, 'number');
  fieldCodes.task_number = resolveOptionalField(savedConfig, 'task_number');
  fieldCodes.task_name = resolveOptionalField(savedConfig, 'task_name');
  fieldCodes.actual_start = resolveOptionalField(savedConfig, 'actual_start');
  fieldCodes.actual_end = resolveOptionalField(savedConfig, 'actual_end');
  fieldCodes.is_milestone = resolveOptionalField(savedConfig, 'is_milestone');
  fieldCodes.project_planned_start_date = resolveOptionalField(savedConfig, 'project_planned_start_date');
  fieldCodes.project_planned_end_date = resolveOptionalField(savedConfig, 'project_planned_end_date');

  return fieldCodes;
}

function isValidDateString(value) {
  var match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  var year = parseInt(match[1], 10);
  var month = parseInt(match[2], 10);
  var day = parseInt(match[3], 10);
  if (month < 1 || month > 12) {
    return false;
  }
  // Days in `month` for `year`, computed without relying on JS Date's
  // lenient day-of-month rollover (e.g. new Date('2024-02-30') silently
  // becomes March 1 instead of failing).
  var daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day >= 1 && day <= daysInMonth;
}

function isValidDateRange(startValue, endValue) {
  if (!startValue || !endValue || !isValidDateString(startValue) || !isValidDateString(endValue)) {
    return false;
  }
  var start = new Date(startValue);
  var end = new Date(endValue);
  if (end < start) {
    return false;
  }
  // Frappe Gantt itself silently drops (logging only a console.error, so
  // nothing a user would ever see) any task whose span exceeds 10 years -
  // see setup_tasks() in frappe-gantt. Matching that limit here means a
  // record can never end up in the left label column with no bar to show
  // for it in the chart, which is exactly what happened without this:
  // the record was accepted here, then rejected by Frappe with no visible
  // explanation.
  var months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
  if (end.getDate() < start.getDate()) {
    months--;
  }
  return months / 12 <= 10;
}

function parseProgress(value) {
  var num = parseFloat(value);
  if (isNaN(num)) {
    return 0;
  }
  return Math.min(100, Math.max(0, num));
}

function getFieldValue(record, fieldCode) {
  if (!fieldCode || !record[fieldCode]) {
    return undefined;
  }
  return record[fieldCode].value;
}

// is_milestone is a kintone CHECK_BOX field (the standard kintone idiom for
// a single on/off flag - there is no dedicated boolean field type), whose
// value comes back as an array of the selected option labels. "ON" means
// at least one option is selected; an empty array (or the field being
// unconfigured/absent on this record) means "OFF".
function isCheckboxOn(record, fieldCode) {
  if (!fieldCode || !record[fieldCode]) {
    return false;
  }
  var value = record[fieldCode].value;
  return Array.isArray(value) ? value.length > 0 : !!value;
}

function buildFieldsParam(fieldCodes, includeActualFields, includeMilestoneField, includeProjectFields) {
  var fields = ['$id', fieldCodes.title, fieldCodes.start, fieldCodes.end, fieldCodes.progress];
  if (includeActualFields) {
    fields.push(fieldCodes.actual_start, fieldCodes.actual_end);
  }
  if (includeMilestoneField) {
    fields.push(fieldCodes.is_milestone);
  }
  if (includeProjectFields) {
    fields.push(fieldCodes.project_planned_start_date, fieldCodes.project_planned_end_date);
  }
  if (fieldCodes.number) {
    fields.push(fieldCodes.number);
  }
  if (fieldCodes.task_number) {
    fields.push(fieldCodes.task_number);
  }
  if (fieldCodes.task_name) {
    fields.push(fieldCodes.task_name);
  }
  var unique = [];
  fields.forEach(function(f) {
    if (f && unique.indexOf(f) === -1) {
      unique.push(f);
    }
  });
  return unique;
}

function fetchAllRecords(appId, fieldCodes, includeActualFields, includeMilestoneField, includeProjectFields) {
  var fields = buildFieldsParam(fieldCodes, includeActualFields, includeMilestoneField, includeProjectFields);
  var allRecords = [];

  // Page by "$id > lastId" rather than offset/limit: kintone's REST API
  // rejects offset + limit beyond 10000, which an offset-based loop would
  // hit (and abort the whole fetch) on apps with more than ~10000 records.
  function fetchPage(lastId) {
    var query = (lastId === null ? '' : '$id > ' + lastId + ' ') + 'order by $id asc limit ' + PAGE_SIZE;
    return new Promise(function(resolve, reject) {
      kintone.api(
        kintone.api.url('/k/v1/records.json', true),
        'GET',
        { app: appId, query: query, fields: fields },
        function(resp) {
          resolve(resp.records);
        },
        function(err) {
          reject(err);
        }
      );
    }).then(function(records) {
      allRecords = allRecords.concat(records);
      if (records.length === PAGE_SIZE) {
        return fetchPage(records[records.length - 1].$id.value);
      }
      return allRecords;
    });
  }

  return fetchPage(null);
}

// Degrades in stages when the REST fetch fails because a configured field
// code doesn't actually exist on this app. This matters most right after a
// v1 -> v2 plugin upgrade: is_milestone / project_planned_start_date /
// project_planned_end_date are brand-new optional keys, so an app whose
// config was saved under v1 (and never re-opened) has no saved value for
// them at all - getResolvedConfig() then falls back to their hardcoded
// DEFAULT_FIELD_CODES guesses, which very likely don't exist on that app.
// Without this fallback, every v1 app would fail to fetch records at all
// the moment desktop.js is upgraded, even though nothing about its actual
// (v1) configuration changed. Each stage drops one more optional group and
// retries, converging on whichever fields really exist:
//   A. everything the config wants (actual + milestone + project)
//   B. drop milestone + project, keep actual (an app that already had
//      actual_start/actual_end working under v1 keeps working under v2)
//   C. drop actual too (the original, pre-v2 fallback level)
function fetchAllRecordsWithFallback(appId, fieldCodes) {
  var wantsActualFields = !!(fieldCodes.actual_start && fieldCodes.actual_end);
  var wantsMilestoneField = !!fieldCodes.is_milestone;
  var wantsProjectFields = !!(fieldCodes.project_planned_start_date && fieldCodes.project_planned_end_date);

  function dropActualToo(err) {
    if (!wantsActualFields) {
      // Nothing left to drop - let the outer .catch() show the generic
      // fetch-failure notice.
      return Promise.reject(err);
    }
    console.error(
      '[GanttChartPlugin] Failed to fetch records with actual-date fields, retrying without them.',
      err
    );
    return fetchAllRecords(appId, fieldCodes, false, false, false).then(function(records) {
      return {
        records: records,
        actualFieldsUnavailable: true,
        milestoneFieldUnavailable: wantsMilestoneField,
        projectFieldsUnavailable: wantsProjectFields
      };
    });
  }

  function dropMilestoneAndProject(err) {
    if (!wantsMilestoneField && !wantsProjectFields) {
      return dropActualToo(err);
    }
    console.error(
      '[GanttChartPlugin] Failed to fetch records with milestone/project fields, retrying without them.',
      err
    );
    return fetchAllRecords(appId, fieldCodes, wantsActualFields, false, false)
      .then(function(records) {
        return {
          records: records,
          actualFieldsUnavailable: false,
          milestoneFieldUnavailable: wantsMilestoneField,
          projectFieldsUnavailable: wantsProjectFields
        };
      })
      .catch(dropActualToo);
  }

  return fetchAllRecords(appId, fieldCodes, wantsActualFields, wantsMilestoneField, wantsProjectFields)
    .then(function(records) {
      return {
        records: records,
        actualFieldsUnavailable: false,
        milestoneFieldUnavailable: false,
        projectFieldsUnavailable: false
      };
    })
    .catch(dropMilestoneAndProject);
}

// One record can put up to two adjacent rows on the chart: a "plan" bar
// (start/end) and, when actual_start/actual_end are configured and valid,
// an "actual" bar right below it.
function makeTask(kind, recordId, noLabel, displayName, taskNoLabel, taskName, startValue, endValue, progress) {
  var kindLabel = kind === 'actual' ? '実績' : '予定';
  return {
    id: 'record-' + recordId + '-' + kind,
    name: kindLabel + ': ' + displayName,
    // Unprefixed title/task fields - for the left-side label column (see
    // renderChart), only shown for 'plan' rows, but kept on both so the
    // two rows for one record always agree.
    cardTitle: displayName,
    noLabel: noLabel,
    taskNoLabel: taskNoLabel,
    taskName: taskName,
    start: startValue,
    end: endValue,
    progress: progress,
    custom_class: 'gantt-task-' + kind,
    kind: kind,
    recordId: recordId
  };
}

// A milestone record produces up to two ◆ markers instead of a plan/actual
// bar pair: always one from `start` (the target date - drawn as an outline
// per prepare_values() below since it isn't necessarily reached yet), and,
// only when actual_start is present and valid, a second filled one from
// actual_start (the date it was actually reached). kind is 'milestone-
// planned' or 'milestone-actual' - distinct from the plain 'milestone'
// name so it can be told apart from the (unrelated) 'plan'/'actual' kinds
// used for normal tasks.
function makeMilestoneTask(variant, recordId, noLabel, displayName, taskNoLabel, taskName, dateValue) {
  var variantLabel = variant === 'actual' ? '実績マイルストーン' : '予定マイルストーン';
  // バー本体のラベル/ポップアップ見出し(このオブジェクトのnameプロパティ)
  // は、同じプロジェクト内の複数マイルストーンを見分けられるよう、
  // カードタイトル(プロジェクト名)ではなくタスク名を表示する。タスク名
  // (task_name)は任意項目なので、未設定・未入力の場合はレコードIDを
  // 添えたプレースホルダーで代用する(displayNameの「(タイトル未設定
  // #ID)」フォールバックと同じ考え方)。
  var milestoneLabel = taskName ? taskName : '(タスク名未設定 #' + recordId + ')';
  return {
    id: 'record-' + recordId + '-milestone-' + variant,
    name: variantLabel + ': ' + milestoneLabel,
    cardTitle: displayName,
    noLabel: noLabel,
    taskNoLabel: taskNoLabel,
    taskName: taskName,
    // Same date for start/end: Gantt.setup_tasks() already treats an end
    // date with no time component as "end of that same day" (bumps it by
    // 24h), which is exactly how every other single-day bar in this chart
    // already renders - no special-casing needed there. The visible ◆
    // shape itself comes entirely from CSS (see .gantt-task-milestone-*
    // in desktop.css), not from this 1-day span.
    start: dateValue,
    end: dateValue,
    // 進捗率は使用しない(達成/未達成は日付の有無だけで表現する)。0にして
    // おけば bar-progress の幅は0になり、CSSのdisplay:noneと合わせて
    // 二重に隠れる。
    progress: 0,
    custom_class: 'gantt-task-milestone-' + variant,
    kind: 'milestone-' + variant,
    isMilestone: true,
    recordId: recordId
  };
}

// One row spanning a whole project's planned period, drawn once at the top
// of each run of consecutive same-P-ID records (see maybeInsertProjectBand
// below). Not tied to a single record (recordId: null), so on_click in
// renderChart() must skip navigation for it.
function makeProjectBandTask(noLabel, displayName, startValue, endValue) {
  return {
    id: 'project-band-' + noLabel,
    name: 'プロジェクト: ' + displayName,
    cardTitle: displayName,
    noLabel: noLabel,
    taskNoLabel: '',
    taskName: '',
    start: startValue,
    end: endValue,
    progress: 0,
    custom_class: 'gantt-task-project',
    kind: 'project',
    isProjectBand: true,
    recordId: null
  };
}

// Compares two field values for sortRecordsForDisplay() below. Numeric-
// aware (falls back to a plain string compare otherwise) because the P-ID
// (fieldCodes.number) and タスクNo (fieldCodes.task_number) fields can be
// RECORD_NUMBER/NUMBER *or* SINGLE_LINE_TEXT (all three are allowed field
// types for them - see FIELD_SELECTORS in config.js) - a plain string
// compare would sort "10" before "2".
function compareSortValues(a, b) {
  var aStr = a === undefined || a === null ? '' : String(a);
  var bStr = b === undefined || b === null ? '' : String(b);
  var aNum = aStr !== '' && !isNaN(Number(aStr)) ? Number(aStr) : null;
  var bNum = bStr !== '' && !isNaN(Number(bStr)) ? Number(bStr) : null;
  if (aNum !== null && bNum !== null) {
    return aNum - bNum;
  }
  return aStr.localeCompare(bStr, 'ja');
}

// The chart must always display in P-ID(プロジェクトID) ascending, then
// タスクNo ascending order - this also makes the P-ID grouping that
// buildLabelsColumn() (左固定列の空欄化) and maybeInsertProjectBand()
// (プロジェクト帯) both rely on hold unconditionally, instead of merely
// happening to hold whenever kintone's $id fetch order already matched it.
// Sorted client-side (rather than via the REST API's own "order by") so
// fetchAllRecords()'s existing $id-cursor pagination - which every app
// size (including >10,000 records) already depends on - never has to
// change; also sidesteps kintone's query "order by" not supporting
// relational operators on SINGLE_LINE_TEXT fields, which P-ID/タスクNo are
// allowed to be.
function sortRecordsForDisplay(records, fieldCodes) {
  var withKeys = records.map(function(record, index) {
    var numberValue = fieldCodes.number ? getFieldValue(record, fieldCodes.number) : undefined;
    var pid = numberValue !== undefined && numberValue !== null && numberValue !== '' ? numberValue : record.$id.value;
    var taskNo = fieldCodes.task_number ? getFieldValue(record, fieldCodes.task_number) : undefined;
    return { record: record, pid: pid, taskNo: taskNo, index: index };
  });
  withKeys.sort(function(a, b) {
    var pidCompare = compareSortValues(a.pid, b.pid);
    if (pidCompare !== 0) {
      return pidCompare;
    }
    var taskNoCompare = compareSortValues(a.taskNo, b.taskNo);
    if (taskNoCompare !== 0) {
      return taskNoCompare;
    }
    // Ties (same P-ID and same/blank タスクNo) keep their original fetch
    // ($id ascending) order - Array.prototype.sort is stable, so returning
    // the original index difference here is only needed because withKeys
    // is a new array of wrapper objects, not the records themselves.
    return a.index - b.index;
  });
  return withKeys.map(function(item) {
    return item.record;
  });
}

// Converts a kintone record list into Frappe Gantt's tasks array format.
function buildTasks(records, fieldCodes) {
  records = sortRecordsForDisplay(records, fieldCodes);

  var tasks = [];
  var skippedCount = 0;
  var actualSkippedCount = 0;
  var milestoneSkippedCount = 0;
  var milestoneActualSkippedCount = 0;
  var actualConfigured = !!(fieldCodes.actual_start && fieldCodes.actual_end);
  var milestoneConfigured = !!fieldCodes.is_milestone;
  var projectBandConfigured = !!(fieldCodes.project_planned_start_date && fieldCodes.project_planned_end_date);

  // Tracks the P-ID (noLabel) of the most recently rendered row, exactly
  // like buildLabelsColumn()'s own previousPrintedNoLabel - reused here so
  // a project band is inserted only once per run of consecutive same-P-ID
  // records, immediately before the first one. Records are only grouped by
  // arriving consecutively with the same P-ID in $id fetch order (there is
  // no explicit "group by" pass) - the same order-dependent assumption the
  // existing 左固定列 P-ID dedup already relies on.
  var previousRenderedNoLabel;

  function maybeInsertProjectBand(record, noLabel, displayName) {
    if (!projectBandConfigured || noLabel === previousRenderedNoLabel) {
      return;
    }
    var projectStartValue = getFieldValue(record, fieldCodes.project_planned_start_date);
    var projectEndValue = getFieldValue(record, fieldCodes.project_planned_end_date);
    if (!isValidDateRange(projectStartValue, projectEndValue)) {
      // Missing/invalid project dates for this particular group - skip the
      // band silently rather than blocking the group's own task rows from
      // rendering. (Not counted in any notice; this is expected to be rare
      // since project_planned_start/end_date are meant to be duplicated
      // from a project master via a lookup field.)
      return;
    }
    tasks.push(makeProjectBandTask(noLabel, displayName, projectStartValue, projectEndValue));
  }

  records.forEach(function(record) {
    var recordId = record.$id.value;
    var titleValue = getFieldValue(record, fieldCodes.title);
    var displayName = titleValue ? String(titleValue) : '(タイトル未設定 #' + recordId + ')';
    var numberValue = fieldCodes.number ? getFieldValue(record, fieldCodes.number) : undefined;
    // Falls back to the record ID both when the "No" field isn't
    // configured at all and when this particular record just has no
    // value in it (e.g. a NUMBER field left blank).
    var noLabel = numberValue !== undefined && numberValue !== null && numberValue !== '' ? String(numberValue) : String(recordId);
    // Unlike "No" above, タスクNo/タスク名 have no fallback - they're
    // distinct, optional identifiers for the task itself (as opposed to
    // the record/card), so an unconfigured or blank value just shows
    // as an empty cell rather than substituting the record ID or title.
    var taskNumberValue = fieldCodes.task_number ? getFieldValue(record, fieldCodes.task_number) : undefined;
    var taskNoLabel = taskNumberValue !== undefined && taskNumberValue !== null ? String(taskNumberValue) : '';
    var taskNameValue = fieldCodes.task_name ? getFieldValue(record, fieldCodes.task_name) : undefined;
    var taskName = taskNameValue !== undefined && taskNameValue !== null ? String(taskNameValue) : '';

    if (milestoneConfigured && isCheckboxOn(record, fieldCodes.is_milestone)) {
      // is_milestone が ON のレコードは、通常の予定・実績バー生成を完全に
      // スキップする。
      var milestoneStartValue = getFieldValue(record, fieldCodes.start);
      if (!isValidDateString(milestoneStartValue)) {
        milestoneSkippedCount++;
        return;
      }

      maybeInsertProjectBand(record, noLabel, displayName);
      tasks.push(makeMilestoneTask('planned', recordId, noLabel, displayName, taskNoLabel, taskName, milestoneStartValue));
      previousRenderedNoLabel = noLabel;

      var milestoneActualStartValue = getFieldValue(record, fieldCodes.actual_start);
      if (milestoneActualStartValue) {
        if (isValidDateString(milestoneActualStartValue)) {
          tasks.push(makeMilestoneTask('actual', recordId, noLabel, displayName, taskNoLabel, taskName, milestoneActualStartValue));
        } else {
          milestoneActualSkippedCount++;
        }
      }
      return;
    }

    var startValue = getFieldValue(record, fieldCodes.start);
    var endValue = getFieldValue(record, fieldCodes.end);

    // The plan bar is the primary schedule for the row; without it
    // there's nothing meaningful to chart, so the whole record is skipped.
    if (!isValidDateRange(startValue, endValue)) {
      skippedCount++;
      return;
    }

    var progress = parseProgress(getFieldValue(record, fieldCodes.progress));

    maybeInsertProjectBand(record, noLabel, displayName);
    tasks.push(makeTask('plan', recordId, noLabel, displayName, taskNoLabel, taskName, startValue, endValue, progress));
    previousRenderedNoLabel = noLabel;

    if (!actualConfigured) {
      // Actual-date tracking isn't set up for this app at all (config left
      // blank, or the fields don't exist) - there's nothing to report
      // per-record, so don't count these as "skipped".
      return;
    }

    var actualStartValue = getFieldValue(record, fieldCodes.actual_start);
    var actualEndValue = getFieldValue(record, fieldCodes.actual_end);

    if (actualStartValue && !actualEndValue) {
      // 実績終了日が未入力でも実績開始日があれば帯を出す。終了日は予定終了日で代用する。
      actualEndValue = endValue;
    }

    if (isValidDateRange(actualStartValue, actualEndValue)) {
      tasks.push(makeTask('actual', recordId, noLabel, displayName, taskNoLabel, taskName, actualStartValue, actualEndValue, progress));
    } else {
      actualSkippedCount++;
    }
  });

  return {
    tasks: tasks,
    skippedCount: skippedCount,
    actualSkippedCount: actualSkippedCount,
    milestoneSkippedCount: milestoneSkippedCount,
    milestoneActualSkippedCount: milestoneActualSkippedCount
  };
}

function setNotice(noticeEl, text, type) {
  if (!text) {
    noticeEl.style.display = 'none';
    noticeEl.textContent = '';
    noticeEl.className = 'gantt-plugin-notice';
    return;
  }
  noticeEl.textContent = text;
  noticeEl.className = 'gantt-plugin-notice gantt-plugin-notice--' + (type || 'info');
  noticeEl.style.display = 'block';
}

function getHeaderSpace() {
  try {
    return kintone.app.getHeaderSpace();
  } catch (e) {
    return null;
  }
}

function findRecordListTable() {
  // kintone.app.getHeaderSpace() is not reliably positioned above the
  // native record list in every kintone view (empirically it can render
  // *below* the list table/pager). The list itself, however, is always a
  // real <table> element, so anchor on that directly instead of guessing
  // about kintone's header layout.
  return document.querySelector('table');
}

function removeExistingRoot() {
  var existing = document.getElementById(ROOT_ID);
  if (existing && existing.parentNode) {
    existing.parentNode.removeChild(existing);
  }
}

function mountRoot() {
  removeExistingRoot();

  var root = document.createElement('div');
  root.id = ROOT_ID;

  var notice = document.createElement('div');
  notice.id = NOTICE_ID;
  notice.className = 'gantt-plugin-notice';
  notice.style.display = 'none';

  var container = document.createElement('div');
  container.id = CONTAINER_ID;
  container.className = 'gantt-plugin-container';

  root.appendChild(notice);
  root.appendChild(container);

  var mounted = false;

  // Preferred: insert directly above the real list <table>, so the chart
  // ends up above it and the table stays below, regardless of where
  // kintone positions the header space relative to the list.
  var table = findRecordListTable();
  if (table && table.parentNode) {
    try {
      table.parentNode.insertBefore(root, table);
      mounted = true;
    } catch (e) {
      console.error('[GanttChartPlugin] Failed to mount before the record list table.', e);
    }
  }

  if (!mounted) {
    var headerSpace = getHeaderSpace();
    if (headerSpace) {
      try {
        headerSpace.appendChild(root);
        mounted = true;
      } catch (e) {
        console.error('[GanttChartPlugin] Failed to mount into the header space.', e);
      }
    }
  }

  if (!mounted) {
    document.body.appendChild(root);
  }

  return root;
}

function openRecordDetail(appId, recordId) {
  location.href = '/k/' + appId + '/show#record=' + recordId;
}

// Fixed left-hand column listing No/カードタイトル/タスクNo/タスク名 for
// each plan row (actual rows are left blank, per spec). Frappe Gantt has
// no such column itself, so this is a plain, separate HTML block placed
// outside
// the chart's own horizontally-scrolling area.
//
// Row heights are NOT predicted from the GANTT_* constants passed into
// Frappe - they're measured directly from Frappe's own just-rendered DOM
// (svgHost, already attached to the document by the time this runs) via
// getBoundingClientRect(). Predicting them from the constants alone
// assumes this plugin's own CSS (font, line-height, box-sizing, browser
// zoom, whatever kintone's page itself contributes) produces pixel values
// that agree with Frappe's - which held up in headless-browser checks but
// still came out visibly off on the real site. Measuring the real chart
// and matching to it sidesteps needing that assumption to hold at all.
function buildLabelsColumn(tasks, svgHost) {
  var svgHostTop = svgHost.getBoundingClientRect().top;
  var gridHeaderEl = svgHost.querySelector('.grid-header');
  var gridRowEl = svgHost.querySelector('.grid-row');
  var barEls = svgHost.querySelectorAll('.bar-wrapper');
  var headerHeightPx = gridHeaderEl ? gridHeaderEl.getBoundingClientRect().height : GANTT_HEADER_HEIGHT;
  var rowHeightPx = gridRowEl ? gridRowEl.getBoundingClientRect().height : GANTT_ROW_HEIGHT;

  var labelsEl = document.createElement('div');
  labelsEl.className = 'gantt-plugin-labels';

  var headerRow = document.createElement('div');
  headerRow.className = 'gantt-plugin-labels-row gantt-plugin-labels-row--header';
  headerRow.style.top = '0px';
  headerRow.style.height = headerHeightPx + 'px';
  headerRow.innerHTML =
    '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--no">P-ID</span>' +
    '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--title">プロジェクト</span>' +
    '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--task-no">タスクNo</span>' +
    '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--task-name">タスク名</span>';
  labelsEl.appendChild(headerRow);

  var maxBottomPx = headerHeightPx;
  // Tracks the P-ID of the last plan row that actually printed P-ID/
  // プロジェクト, so consecutive plan rows sharing the same P-ID only show
  // it once (blank on repeats) until it changes. Starts at a sentinel no
  // real noLabel value can equal, so the very first plan row always prints.
  var previousPrintedNoLabel;

  tasks.forEach(function(task, i) {
    var row = document.createElement('div');
    row.className = 'gantt-plugin-labels-row';

    // Each row is positioned from ITS OWN bar's just-measured location,
    // centered on it - not stacked below the row before it. A single row
    // (e.g. the first, with an unusually short/label-heavy bar) landing
    // at an unexpected position used to drag every row after it out of
    // alignment too, because they were all stacked as an unbroken flow
    // starting from a shared, single measured offset. Positioning each
    // one independently means a quirk in one row's measurement can only
    // ever affect that one row.
    var barEl = barEls[i];
    var rowTopPx;
    if (barEl) {
      var barRect = barEl.getBoundingClientRect();
      var barCenterPx = barRect.top + barRect.height / 2 - svgHostTop;
      rowTopPx = barCenterPx - rowHeightPx / 2;
    } else {
      // No bar rendered for this task (shouldn't normally happen - see
      // isValidDateRange()'s 10-year cap - but fall back to simple
      // stacking rather than leaving the row with no position at all).
      rowTopPx = headerHeightPx + i * rowHeightPx;
    }

    row.style.top = rowTopPx + 'px';
    row.style.height = rowHeightPx + 'px';
    maxBottomPx = Math.max(maxBottomPx, rowTopPx + rowHeightPx);

    // 'plan'/'milestone-planned' are a record's own leading row; 'project'
    // is the aggregate band inserted ahead of a P-ID group (see
    // maybeInsertProjectBand() in buildTasks) - whichever of these actually
    // comes first for a given P-ID is the one that shows No/プロジェクト,
    // via the same previousPrintedNoLabel comparison used for the plain
    // P-ID dedup. 'actual'/'milestone-actual' (a record's second row) are
    // intentionally left out here, same as before.
    if (task.kind === 'plan' || task.kind === 'milestone-planned' || task.kind === 'project') {
      var showNoAndTitle = task.noLabel !== previousPrintedNoLabel;
      previousPrintedNoLabel = task.noLabel;
      row.innerHTML =
        '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--no">' +
        (showNoAndTitle ? escapeHtml(task.noLabel) : '') +
        '</span>' +
        '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--title">' +
        (showNoAndTitle ? escapeHtml(task.cardTitle) : '') +
        '</span>' +
        '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--task-no">' +
        escapeHtml(task.taskNoLabel) +
        '</span>' +
        '<span class="gantt-plugin-labels-cell gantt-plugin-labels-cell--task-name">' +
        escapeHtml(task.taskName) +
        '</span>';
    }
    labelsEl.appendChild(row);
  });

  // Rows are position:absolute (see .gantt-plugin-labels-row CSS), which
  // like Frappe's own position:absolute SVG (see CLAUDE.md's pitfalls
  // log) doesn't contribute to the parent's height on its own - set it
  // explicitly from the furthest row bottom actually placed above.
  labelsEl.style.height = maxBottomPx + 'px';

  return labelsEl;
}

function renderChart(containerEl, tasks, appId) {
  containerEl.innerHTML = '';

  if (tasks.length === 0) {
    var emptyMessage = document.createElement('div');
    emptyMessage.className = 'gantt-plugin-empty';
    emptyMessage.textContent = '表示できるタスクがありません。';
    containerEl.appendChild(emptyMessage);
    return;
  }

  var scrollEl = document.createElement('div');
  scrollEl.className = 'gantt-plugin-scroll';
  containerEl.appendChild(scrollEl);

  var svgHost = document.createElement('div');
  scrollEl.appendChild(svgHost);

  if (lastViewMode === null) {
    lastViewMode = loadViewMode(appId);
  }

  new Gantt(svgHost, tasks, {
    view_mode: lastViewMode,
    view_mode_select: true,
    readonly: true,
    popup_on: 'hover',
    // Frappe formats month names via Intl.DateTimeFormat(language, {month:
    // ...}), so 'ja' alone is enough to get "8月" instead of "August" in
    // the Month/Week view headers - no custom date formatting needed.
    language: 'ja',
    // Pinned explicitly so the left label column built above can match
    // these rows with plain CSS heights - see the GANTT_* comment above.
    // The padding bump (default is 18) also gives Frappe's own
    // self-computed container height enough room to reliably clear the
    // last row's bar - with the default, the last row was sometimes
    // clipped by Frappe's own inner container. Padding feeds both that
    // height calculation and the row spacing, so bumping it (rather than
    // fighting Frappe's CSS, which broke the chart entirely - its SVG is
    // position:absolute, so forcing the container to height:auto
    // collapsed it to nothing) keeps the two consistent.
    bar_height: GANTT_BAR_HEIGHT,
    padding: GANTT_ROW_PADDING,
    lower_header_height: GANTT_LOWER_HEADER_HEIGHT,
    upper_header_height: GANTT_UPPER_HEADER_HEIGHT,
    on_view_change: function(viewMode) {
      lastViewMode = viewMode.name;
      saveViewMode(appId, lastViewMode);
    },
    on_click: function(task) {
      // The project band isn't tied to one record (recordId: null) - there
      // is no detail screen to open for it.
      if (task.recordId) {
        openRecordDetail(appId, task.recordId);
      }
    },
    popup: function(ctx) {
      var task = ctx.task;
      if (task.isMilestone) {
        // 期間ではなく日付1行のみ。達成/未達成(実績日の有無)はタイトル
        // (予定マイルストーン/実績マイルストーン)と◆の塗りつぶし有無
        // (CSS)で表現済みなので、ここでは繰り返さない。
        return (
          '<div class="gantt-popup-title">' + escapeHtml(task.name) + '</div>' +
          '<div class="gantt-popup-row"><span class="gantt-popup-label">日付:</span> ' +
          escapeHtml(task.start) +
          '</div>' +
          '<div class="gantt-popup-hint">クリックで明細画面を開けます</div>'
        );
      }
      if (task.isProjectBand) {
        return (
          '<div class="gantt-popup-title">' + escapeHtml(task.name) + '</div>' +
          '<div class="gantt-popup-row"><span class="gantt-popup-label">プロジェクト期間:</span> ' +
          escapeHtml(task.start) +
          ' 〜 ' +
          escapeHtml(task.end) +
          '</div>'
        );
      }
      var periodLabel = task.kind === 'actual' ? '実績期間:' : '予定期間:';
      return (
        '<div class="gantt-popup-title">' + escapeHtml(task.name) + '</div>' +
        '<div class="gantt-popup-row"><span class="gantt-popup-label">' +
        periodLabel +
        '</span> ' +
        escapeHtml(task.start) +
        ' 〜 ' +
        escapeHtml(task.end) +
        '</div>' +
        '<div class="gantt-popup-row"><span class="gantt-popup-label">進捗:</span> ' +
        task.progress +
        '%</div>' +
        '<div class="gantt-popup-hint">クリックで明細画面を開けます</div>'
      );
    }
  });

  // Built after new Gantt() above so it can measure the chart's own
  // just-rendered header/row heights instead of predicting them - see the
  // comment on buildLabelsColumn(). containerEl is already attached to the
  // document (mountRoot() ran before renderChart() was called), so
  // getBoundingClientRect() inside it returns real, final values here.
  containerEl.insertBefore(buildLabelsColumn(tasks, svgHost), scrollEl);
}

function renderGanttView(appId, fieldCodes) {
  var token = ++currentRenderToken;

  var root;
  try {
    root = mountRoot();
  } catch (e) {
    console.error('[GanttChartPlugin] Failed to mount the gantt chart root.', e);
    return;
  }

  var noticeEl = document.getElementById(NOTICE_ID);
  var containerEl = document.getElementById(CONTAINER_ID);

  setNotice(noticeEl, 'ガントチャートを読み込み中です...', 'info');

  fetchAllRecordsWithFallback(appId, fieldCodes)
    .then(function(fetchResult) {
      if (token !== currentRenderToken) {
        return;
      }

      var records = fetchResult.records;
      // When a field got dropped from the fetch (it doesn't exist on this
      // app), buildTasks() must not try to read it off the fetched records
      // either - clearing just that field code makes it treat the
      // corresponding feature as unconfigured, the same as when the admin
      // leaves the config field blank.
      var buildFieldCodes = fieldCodes;
      if (fetchResult.actualFieldsUnavailable) {
        buildFieldCodes = Object.assign({}, buildFieldCodes, { actual_start: '', actual_end: '' });
      }
      if (fetchResult.milestoneFieldUnavailable) {
        buildFieldCodes = Object.assign({}, buildFieldCodes, { is_milestone: '' });
      }
      if (fetchResult.projectFieldsUnavailable) {
        buildFieldCodes = Object.assign({}, buildFieldCodes, {
          project_planned_start_date: '',
          project_planned_end_date: ''
        });
      }
      var result = buildTasks(records, buildFieldCodes);

      try {
        renderChart(containerEl, result.tasks, appId);
      } catch (e) {
        console.error('[GanttChartPlugin] Failed to render the gantt chart.', e);
        setNotice(
          noticeEl,
          'ガントチャートの描画に失敗しました。設定画面のフィールド指定をご確認ください。',
          'error'
        );
        return;
      }

      var noticeLines = [];
      if (result.skippedCount > 0) {
        noticeLines.push(
          '開始日・終了日が未入力(または不正な日付形式)のため、' +
            result.skippedCount +
            '件のレコードをガントチャートに表示していません。'
        );
      }
      if (fetchResult.actualFieldsUnavailable) {
        noticeLines.push(
          '実績開始日(' +
            fieldCodes.actual_start +
            ')・実績終了日(' +
            fieldCodes.actual_end +
            ')のフィールドがこのアプリに見つからないため、実績の帯は表示していません。プラグインの設定を確認してください。'
        );
      } else if (result.actualSkippedCount > 0) {
        noticeLines.push(
          '実績開始日・実績終了日が未入力(または不正な日付形式)のため、' +
            result.actualSkippedCount +
            '件は実績の帯を表示していません。'
        );
      }
      if (result.milestoneSkippedCount > 0) {
        noticeLines.push(
          'マイルストーン対象レコードの開始日(' +
            fieldCodes.start +
            ')が未入力(または不正な日付形式)のため、' +
            result.milestoneSkippedCount +
            '件のレコードをガントチャートに表示していません。'
        );
      }
      if (result.milestoneActualSkippedCount > 0) {
        noticeLines.push(
          'マイルストーン対象レコードの実績開始日(' +
            fieldCodes.actual_start +
            ')が不正な日付形式のため、' +
            result.milestoneActualSkippedCount +
            '件は実績マイルストーンを表示していません。'
        );
      }
      if (fetchResult.milestoneFieldUnavailable) {
        noticeLines.push(
          'マイルストーンフラグ(' +
            fieldCodes.is_milestone +
            ')のフィールドがこのアプリに見つからないため、マイルストーン表示は無効です。プラグインの設定を確認してください。'
        );
      }
      if (fetchResult.projectFieldsUnavailable) {
        noticeLines.push(
          'プロジェクト予定開始日(' +
            fieldCodes.project_planned_start_date +
            ')・プロジェクト予定終了日(' +
            fieldCodes.project_planned_end_date +
            ')のフィールドがこのアプリに見つからないため、プロジェクト帯表示は無効です。プラグインの設定を確認してください。'
        );
      }
      setNotice(noticeEl, noticeLines.join(' '), noticeLines.length > 0 ? 'warning' : 'info');
    })
    .catch(function(err) {
      if (token !== currentRenderToken) {
        return;
      }
      console.error('[GanttChartPlugin] Failed to fetch records.', err);
      setNotice(
        noticeEl,
        'レコードの取得に失敗しました。アクセス権限やネットワーク状況をご確認のうえ、画面を再読み込みしてください。' + formatApiError(err),
        'error'
      );
    });
}

kintone.events.on('app.record.index.show', function(event) {
  try {
    var fieldCodes = getResolvedConfig();
    var appId = event.appId || kintone.app.getId();
    renderGanttView(appId, fieldCodes);
  } catch (e) {
    console.error('[GanttChartPlugin] Unexpected error while initializing the gantt chart.', e);
  }
  return event;
});
