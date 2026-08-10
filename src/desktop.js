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

// プロジェクト単位のマイルストーン(最大4組、date+labelのペア)。個々の
// タスクの予定/実績日とは無関係の、プロジェクトマスタ側の目印を表示する
// ための項目で、すべて任意。日付が入力されている組だけ◆形で表示する
// (0〜4個、可変)。getResolvedConfig()/buildFieldsParam()/buildTasks()
// の3箇所で同じ4組を扱うため、slot定義をここに集約する。
var PROJECT_MILESTONE_SLOTS = [1, 2, 3, 4].map(function(n) {
  return { dateKey: 'milestone' + n + '_date', labelKey: 'milestone' + n + '_label' };
});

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
  fieldCodes.project_planned_start_date = resolveOptionalField(savedConfig, 'project_planned_start_date');
  fieldCodes.project_planned_end_date = resolveOptionalField(savedConfig, 'project_planned_end_date');
  fieldCodes.project_id = resolveOptionalField(savedConfig, 'project_id');
  PROJECT_MILESTONE_SLOTS.forEach(function(slot) {
    fieldCodes[slot.dateKey] = resolveOptionalField(savedConfig, slot.dateKey);
    fieldCodes[slot.labelKey] = resolveOptionalField(savedConfig, slot.labelKey);
  });
  // project_master_app_id isn't a field code (there is no per-app default
  // to guess) - it's the literal kintone app ID of a separate "プロジェクト
  // マスタ" app, typed directly into the config screen. See on_click in
  // renderChart() for where this is used.
  fieldCodes.project_master_app_id = savedConfig.project_master_app_id || '';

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

function buildFieldsParam(fieldCodes, includeActualFields, includeProjectFields) {
  var fields = ['$id', fieldCodes.title, fieldCodes.start, fieldCodes.end, fieldCodes.progress];
  if (includeActualFields) {
    fields.push(fieldCodes.actual_start, fieldCodes.actual_end);
  }
  if (includeProjectFields) {
    // プロジェクト帯(project_planned_start/end_date)がなければマイルスト
    // ーン・project_idはそもそも描画されない(◆はプロジェクト帯の行に
    // 重ねて描画するため、帯自体が無ければ描く場所が無い) - まとめて1つの
    // バケットとして扱う。
    fields.push(fieldCodes.project_planned_start_date, fieldCodes.project_planned_end_date);
    if (fieldCodes.project_id) {
      fields.push(fieldCodes.project_id);
    }
    PROJECT_MILESTONE_SLOTS.forEach(function(slot) {
      if (fieldCodes[slot.dateKey]) {
        fields.push(fieldCodes[slot.dateKey]);
      }
      if (fieldCodes[slot.labelKey]) {
        fields.push(fieldCodes[slot.labelKey]);
      }
    });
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

function fetchAllRecords(appId, fieldCodes, includeActualFields, includeProjectFields) {
  var fields = buildFieldsParam(fieldCodes, includeActualFields, includeProjectFields);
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
// v1 -> v2 plugin upgrade: project_planned_start_date/project_planned_end_
// date/project_id/milestone1_date..milestone4_label are brand-new optional
// keys, so an app whose config was saved under v1 (and never re-opened)
// has no saved value for them at all - getResolvedConfig() then falls back
// to their hardcoded DEFAULT_FIELD_CODES guesses, which very likely don't
// exist on that app. Without this fallback, every v1 app would fail to
// fetch records at all the moment desktop.js is upgraded, even though
// nothing about its actual (v1) configuration changed. Each stage drops
// one more optional group and retries, converging on whichever fields
// really exist:
//   A. everything the config wants (actual + project bucket)
//   B. drop the project bucket, keep actual (an app that already had
//      actual_start/actual_end working under v1 keeps working under v2)
//   C. drop actual too (the original, pre-v2 fallback level)
// project_id/milestone1-4 are bundled into the same "project bucket" as
// project_planned_start/end_date (rather than their own tier) because
// they're only ever used together with the project band (see
// maybeInsertProjectHeadRows in buildTasks) - none of them do anything
// without it. The trade-off: if only one of these several fields has a
// bad field code, this whole bucket drops together rather than degrading
// field-by-field - accepted for simplicity; the resulting notice tells the
// admin to check the config, which is where a bad code needs fixing anyway.
function fetchAllRecordsWithFallback(appId, fieldCodes) {
  var wantsActualFields = !!(fieldCodes.actual_start && fieldCodes.actual_end);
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
    return fetchAllRecords(appId, fieldCodes, false, false).then(function(records) {
      return {
        records: records,
        actualFieldsUnavailable: true,
        projectFieldsUnavailable: wantsProjectFields
      };
    });
  }

  function dropProject(err) {
    if (!wantsProjectFields) {
      return dropActualToo(err);
    }
    console.error(
      '[GanttChartPlugin] Failed to fetch records with project fields, retrying without them.',
      err
    );
    return fetchAllRecords(appId, fieldCodes, wantsActualFields, false)
      .then(function(records) {
        return {
          records: records,
          actualFieldsUnavailable: false,
          projectFieldsUnavailable: true
        };
      })
      .catch(dropActualToo);
  }

  return fetchAllRecords(appId, fieldCodes, wantsActualFields, wantsProjectFields)
    .then(function(records) {
      return {
        records: records,
        actualFieldsUnavailable: false,
        projectFieldsUnavailable: false
      };
    })
    .catch(dropProject);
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

// One row spanning a whole project's planned period, drawn once at the top
// of each run of consecutive same-P-ID records (see
// maybeInsertProjectHeadRows in buildTasks). This row is project-only - no
// task-specific fields (taskNoLabel/taskName are always blank, progress is
// always 0) are shown on it. Not tied to a single task record
// (recordId: null); on_click in renderChart() instead navigates to the
// project master app/record via projectMasterAppId/projectRecordId, when
// both are configured and present.
function makeProjectBandTask(noLabel, displayName, startValue, endValue, projectRecordId, projectMasterAppId) {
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
    projectRecordId: projectRecordId,
    projectMasterAppId: projectMasterAppId,
    recordId: null
  };
}

// A dedicated row (separate from, and drawn directly below, the project
// band row - see maybeInsertProjectHeadRows) that exists only to host the
// group's ◆ milestone markers, so the band and the milestones each get
// their own row instead of sharing one. Spans the same start/end as the
// project band so the ratio-based X positions drawProjectMilestoneOverlays
// computes from THIS row's own rendered <rect> line up with what the band
// above shows for the same dates. The row's own bar is invisible (see
// .gantt-task-project-milestones-row in desktop.css) - only the overlaid
// ◆ markers are meant to be seen on it.
//
// milestones is an array of up to 4 { date, label } entries (only the
// slots with a valid date - see maybeInsertProjectHeadRows). renderChart()
// draws them as a plain SVG overlay on top of this row's own rendered bar
// after Frappe finishes rendering (see drawProjectMilestoneOverlays).
function makeProjectMilestonesRowTask(noLabel, startValue, endValue, milestones) {
  return {
    id: 'project-milestones-row-' + noLabel,
    name: 'マイルストーン',
    cardTitle: '',
    noLabel: noLabel,
    taskNoLabel: '',
    taskName: '',
    start: startValue,
    end: endValue,
    progress: 0,
    custom_class: 'gantt-task-project-milestones-row',
    kind: 'project-milestones-row',
    milestones: milestones,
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
  var actualConfigured = !!(fieldCodes.actual_start && fieldCodes.actual_end);
  var projectBandConfigured = !!(fieldCodes.project_planned_start_date && fieldCodes.project_planned_end_date);

  // Tracks the P-ID (noLabel) of the most recently seen row, exactly like
  // buildLabelsColumn()'s own previousPrintedNoLabel - reused here so the
  // project band/milestones row is inserted only once per run of
  // consecutive same-P-ID records, immediately before the first one.
  // Records are sorted into P-ID-consecutive order by
  // sortRecordsForDisplay() above, so this grouping always holds. Updated
  // for every record (not just ones that go on to render a task row) so a
  // later, genuinely different P-ID is still recognized as a new group.
  var previousRenderedNoLabel;

  // タスク行(予定・実績)を非表示にすべきかどうか。マイルストーン行が
  // ある間だけtrueになる、現在処理中のグループについての状態 - 新しい
  // グループに入るたびmaybeInsertProjectHeadRows()内でリセットされる。
  var currentGroupHidesTasks = false;

  // プロジェクト帯・プロジェクトマイルストーン行は、いずれも
  // 「プロジェクトグループの先頭」にだけ挿入する、個々のタスクの予定/
  // 実績日とは無関係な独立した行。帯とマイルストーンは重ねず、それぞれ
  // 別行として描画する(帯の直後にマイルストーン行を追加する)。
  // マイルストーン行を追加した場合は、そのグループの配下にあるタスク行
  // (予定・実績)を非表示にする - currentGroupHidesTasksで後続の処理に
  // 伝える。
  function maybeInsertProjectHeadRows(record, noLabel, displayName) {
    if (noLabel === previousRenderedNoLabel) {
      return;
    }
    currentGroupHidesTasks = false;
    if (!projectBandConfigured) {
      return;
    }
    var projectStartValue = getFieldValue(record, fieldCodes.project_planned_start_date);
    var projectEndValue = getFieldValue(record, fieldCodes.project_planned_end_date);
    if (!isValidDateRange(projectStartValue, projectEndValue)) {
      // Missing/invalid project dates for this particular group - skip the
      // band (and therefore the milestones row that would follow it)
      // silently rather than blocking the group's own task rows from
      // rendering. (Not counted in any notice; this is expected to be rare
      // since project_planned_start/end_date are meant to be duplicated
      // from a project master via a lookup field.)
      return;
    }

    var projectRecordIdValue = fieldCodes.project_id ? getFieldValue(record, fieldCodes.project_id) : undefined;
    var projectRecordId = projectRecordIdValue !== undefined && projectRecordIdValue !== null && projectRecordIdValue !== '' ? String(projectRecordIdValue) : '';

    tasks.push(makeProjectBandTask(
      noLabel,
      displayName,
      projectStartValue,
      projectEndValue,
      projectRecordId,
      fieldCodes.project_master_app_id
    ));

    var milestones = [];
    PROJECT_MILESTONE_SLOTS.forEach(function(slot) {
      var dateValue = getFieldValue(record, fieldCodes[slot.dateKey]);
      if (!isValidDateString(dateValue)) {
        // 日付が未入力(またはこの組自体が未設定)の組はスキップ - 0〜4個、
        // 可変で表示するための仕様どおりの挙動なので、これも通知はしない。
        return;
      }
      var labelValue = getFieldValue(record, fieldCodes[slot.labelKey]);
      milestones.push({ date: dateValue, label: labelValue ? String(labelValue) : '' });
    });

    if (milestones.length > 0) {
      tasks.push(makeProjectMilestonesRowTask(noLabel, projectStartValue, projectEndValue, milestones));
      currentGroupHidesTasks = true;
    }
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

    maybeInsertProjectHeadRows(record, noLabel, displayName);
    previousRenderedNoLabel = noLabel;

    if (currentGroupHidesTasks) {
      // このプロジェクトはマイルストーン行を表示しているため、配下の
      // タスク行(予定・実績)は表示しない。開始日・終了日の妥当性チェック
      // 自体を行わないので、開始日・終了日が未入力/不正でもここでは
      // 「対象外」として集計しない。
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

    tasks.push(makeTask('plan', recordId, noLabel, displayName, taskNoLabel, taskName, startValue, endValue, progress));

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
    actualSkippedCount: actualSkippedCount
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

    // 'plan' is a record's own leading row; 'project' (帯) はP-ID
    // グループの先頭に挿入される見出し的な行(see maybeInsertProjectHeadRows()
    // in buildTasks) - こちらがNo/プロジェクトを表示する。
    // 'project-milestones-row'(帯の直後、◆を重ねるための別行)と
    // 'actual'(レコードの2行目)は、いずれも先頭行の続きとして扱い、
    // 意図的にここでは対象外にしている(空欄のまま)。
    if (task.kind === 'plan' || task.kind === 'project') {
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

var SVG_NS = 'http://www.w3.org/2000/svg';

// Whole calendar days between two "YYYY-MM-DD" date strings (positive when
// toDateStr is later). Both are parsed via `new Date(str)`, which the spec
// defines as UTC midnight for this exact date-only string format - so,
// unlike Frappe Gantt's own internal date-diff helper (which works in
// local time and has to correct for DST shifts between the two dates),
// this is already exact with no adjustment needed.
function daysBetween(fromDateStr, toDateStr) {
  return (new Date(toDateStr).getTime() - new Date(fromDateStr).getTime()) / 86400000;
}

// Locates a task's own rendered <rect class="bar"> inside svgHost by
// task id. Doesn't use a CSS attribute-selector (e.g. '[data-id="' + id +
// '"]') because task ids are built from admin-editable field values (P-ID)
// that could contain characters meaningful to CSS selector syntax.
function findBarElementByTaskId(svgHost, taskId) {
  var wrappers = svgHost.querySelectorAll('.bar-wrapper');
  for (var i = 0; i < wrappers.length; i++) {
    if (wrappers[i].getAttribute('data-id') === taskId) {
      return wrappers[i].querySelector('.bar');
    }
  }
  return null;
}

// Draws a project's up-to-4 milestone markers as a plain SVG overlay on
// top of its own dedicated milestones row's already-rendered (invisible)
// bar - see makeProjectMilestonesRowTask and .gantt-task-project-
// milestones-row in desktop.css. Not turned into separate Frappe Gantt
// tasks itself (the row as a whole already is one; these are the ◆ marks
// within it). Mirrors this plugin's established buildLabelsColumn()
// approach of measuring Frappe's actual rendered output instead of
// predicting it: Y comes directly from the row's own <rect> y/height
// attributes (exactly what Frappe just drew, not a recomputed guess), and
// X is interpolated along that SAME rect's x/width using the ratio of
// (milestone date - row start) to (row end - row start) in calendar days
// - since the rect's pixel width already reflects whatever per-day scale
// Frappe is using for the current view mode (Day/Week/Month/Year), this
// sidesteps having to reimplement Frappe's own (fairly involved, view-
// mode-dependent) date-to-pixel math to get an exactly matching X.
function drawProjectMilestoneOverlays(ganttInstance, tasks, svgHost) {
  var svgEl = svgHost.querySelector('svg.gantt');
  if (!svgEl) {
    return;
  }

  tasks.forEach(function(task) {
    if (!task.milestones || !task.milestones.length) {
      return;
    }
    var barEl = findBarElementByTaskId(svgHost, task.id);
    if (!barEl) {
      return;
    }
    var barX = parseFloat(barEl.getAttribute('x'));
    var barY = parseFloat(barEl.getAttribute('y'));
    var barWidth = parseFloat(barEl.getAttribute('width'));
    var barHeight = parseFloat(barEl.getAttribute('height'));
    var cy = barY + barHeight / 2;
    var totalDays = daysBetween(task.start, task.end);

    var overlayLayer = document.createElementNS(SVG_NS, 'g');
    overlayLayer.setAttribute('class', 'gantt-plugin-milestone-overlay-layer');
    svgEl.appendChild(overlayLayer);

    task.milestones.forEach(function(milestone) {
      var ratio = totalDays !== 0 ? daysBetween(task.start, milestone.date) / totalDays : 0;
      var cx = barX + ratio * barWidth;
      var r = 8;
      var marker = document.createElementNS(SVG_NS, 'polygon');
      marker.setAttribute(
        'points',
        cx + ',' + (cy - r) + ' ' + (cx + r) + ',' + cy + ' ' + cx + ',' + (cy + r) + ' ' + (cx - r) + ',' + cy
      );
      marker.setAttribute('class', 'gantt-plugin-project-milestone-marker');
      overlayLayer.appendChild(marker);

      // ◆にマウスを重ねるとmilestone1_label等のラベルをポップアップ
      // 表示する。マーカーはFrappeのタスク/bar-wrapperの仕組みの外で
      // 手動描画しているため、既存のpopup()コールバックをそのまま
      // 呼び出す(show_popup)ことで見た目だけ揃え、独自のツールチップ
      // 実装は増やさない。クリック操作はここでは扱わない(仕様どおり
      // ホバーのみ)。
      var milestoneTaskLike = {
        isProjectMilestone: true,
        name: milestone.label ? milestone.label : milestone.date,
        milestoneDate: milestone.date
      };
      marker.addEventListener('mouseenter', function(event) {
        ganttInstance.show_popup({
          x: event.offsetX || event.layerX,
          y: event.offsetY || event.layerY,
          task: milestoneTaskLike,
          target: marker
        });
      });
      marker.addEventListener('mouseleave', function() {
        ganttInstance.hide_popup();
      });
    });
  });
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

  var ganttInstance = new Gantt(svgHost, tasks, {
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
      if (task.isProjectBand) {
        // プロジェクト帯の行はタスクレコードに紐づかない(recordId: null)
        // ので、通常の遷移先の代わりにプロジェクトマスタのレコード
        // (project_idに対応するレコード)の明細画面に遷移する。どちらか
        // 未設定の場合は何もしない。
        if (task.projectMasterAppId && task.projectRecordId) {
          openRecordDetail(task.projectMasterAppId, task.projectRecordId);
        }
        return;
      }
      if (task.recordId) {
        openRecordDetail(appId, task.recordId);
      }
    },
    popup: function(ctx) {
      var task = ctx.task;
      if (task.kind === 'project-milestones-row') {
        // このタスク自身のバーは非表示(CSS)で、見えているのは
        // drawProjectMilestoneOverlays()が重ねて描いた◆だけ。◆側は
        // 自前のmouseenterからshow_popup()を直接呼んでいるので、この
        // 行本体へのFrappe標準のホバーでは何も表示しない(falseを返すと
        // ポップアップ自体が出ない)。
        return false;
      }
      if (task.isProjectMilestone) {
        // タスクの予定・実績とは無関係の、プロジェクト単位の日付＋任意
        // ラベルの目印。進捗・実績の概念は適用しないため、期間や進捗の
        // 行は出さず日付1行のみ。
        return (
          '<div class="gantt-popup-title">' + escapeHtml(task.name) + '</div>' +
          '<div class="gantt-popup-row"><span class="gantt-popup-label">日付:</span> ' +
          escapeHtml(task.milestoneDate) +
          '</div>'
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

  // Also runs after new Gantt() so each project band's own .bar is already
  // in the DOM to measure/overlay onto - see drawProjectMilestoneOverlays().
  drawProjectMilestoneOverlays(ganttInstance, tasks, svgHost);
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
      if (fetchResult.projectFieldsUnavailable) {
        var clearedProjectFields = {
          project_planned_start_date: '',
          project_planned_end_date: '',
          project_id: ''
        };
        PROJECT_MILESTONE_SLOTS.forEach(function(slot) {
          clearedProjectFields[slot.dateKey] = '';
          clearedProjectFields[slot.labelKey] = '';
        });
        buildFieldCodes = Object.assign({}, buildFieldCodes, clearedProjectFields);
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
      if (fetchResult.projectFieldsUnavailable) {
        noticeLines.push(
          'プロジェクト予定開始日(' +
            fieldCodes.project_planned_start_date +
            ')・プロジェクト予定終了日(' +
            fieldCodes.project_planned_end_date +
            ')のフィールドがこのアプリに見つからないため、プロジェクト帯・プロジェクトマイルストーン表示は無効です。プラグインの設定を確認してください。'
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
