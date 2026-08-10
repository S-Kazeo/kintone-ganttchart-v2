(function(global) {
  'use strict';

  var DEFAULT_FIELD_CODES = {
    number: 'number',
    title: 'title',
    task_number: 'task_number',
    task_name: 'task_name',
    start: 'start',
    end: 'end',
    actual_start: 'actual_start',
    actual_end: 'actual_end',
    progress: 'progress',
    is_milestone: 'is_milestone',
    project_planned_start_date: 'project_planned_start_date',
    project_planned_end_date: 'project_planned_end_date'
  };

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, function(ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }

  function formatApiError(err) {
    return err && err.message ? ' (' + err.message + ')' : '';
  }

  global.GanttChartPluginShared = {
    DEFAULT_FIELD_CODES: DEFAULT_FIELD_CODES,
    escapeHtml: escapeHtml,
    formatApiError: formatApiError
  };
})(window);
