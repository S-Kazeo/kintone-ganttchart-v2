(function(PLUGIN_ID, shared) {
  'use strict';

  var DEFAULT_FIELD_CODES = shared.DEFAULT_FIELD_CODES;
  var escapeHtml = shared.escapeHtml;
  var formatApiError = shared.formatApiError;

  // key: config key stored via setConfig / element id / kintone field types eligible for the select
  var FIELD_SELECTORS = [
    { key: 'number', elementId: 'number_field', types: ['RECORD_NUMBER', 'NUMBER', 'SINGLE_LINE_TEXT'], required: false },
    { key: 'title', elementId: 'title_field', types: ['SINGLE_LINE_TEXT'], required: true },
    { key: 'task_number', elementId: 'task_number_field', types: ['RECORD_NUMBER', 'NUMBER', 'SINGLE_LINE_TEXT'], required: false },
    { key: 'task_name', elementId: 'task_name_field', types: ['SINGLE_LINE_TEXT'], required: false },
    { key: 'start', elementId: 'start_field', types: ['DATE'], required: true },
    { key: 'end', elementId: 'end_field', types: ['DATE'], required: true },
    { key: 'actual_start', elementId: 'actual_start_field', types: ['DATE'], required: false },
    { key: 'actual_end', elementId: 'actual_end_field', types: ['DATE'], required: false },
    { key: 'progress', elementId: 'progress_field', types: ['NUMBER'], required: true },
    { key: 'project_planned_start_date', elementId: 'project_planned_start_date_field', types: ['DATE'], required: false },
    { key: 'project_planned_end_date', elementId: 'project_planned_end_date_field', types: ['DATE'], required: false },
    { key: 'project_id', elementId: 'project_id_field', types: ['RECORD_NUMBER', 'NUMBER', 'SINGLE_LINE_TEXT'], required: false },
    { key: 'milestone1_date', elementId: 'milestone1_date_field', types: ['DATE'], required: false },
    { key: 'milestone1_label', elementId: 'milestone1_label_field', types: ['SINGLE_LINE_TEXT'], required: false },
    { key: 'milestone2_date', elementId: 'milestone2_date_field', types: ['DATE'], required: false },
    { key: 'milestone2_label', elementId: 'milestone2_label_field', types: ['SINGLE_LINE_TEXT'], required: false },
    { key: 'milestone3_date', elementId: 'milestone3_date_field', types: ['DATE'], required: false },
    { key: 'milestone3_label', elementId: 'milestone3_label_field', types: ['SINGLE_LINE_TEXT'], required: false },
    { key: 'milestone4_date', elementId: 'milestone4_date_field', types: ['DATE'], required: false },
    { key: 'milestone4_label', elementId: 'milestone4_label_field', types: ['SINGLE_LINE_TEXT'], required: false }
  ];

  function showMessage(text, type) {
    var messageEl = document.getElementById('message');
    messageEl.textContent = text;
    messageEl.className = type || 'error';
  }

  function clearMessage() {
    var messageEl = document.getElementById('message');
    messageEl.textContent = '';
    messageEl.className = '';
  }

  function buildOptionsHtml(fields, allowBlank) {
    var html = allowBlank ? '<option value="">(使用しない)</option>' : '';
    fields.forEach(function(field) {
      html += '<option value="' + escapeHtml(field.code) + '">' +
        escapeHtml(field.label) + ' (' + escapeHtml(field.code) + ')</option>';
    });
    return html;
  }

  function groupFieldsByType(properties) {
    var fieldsByType = {};
    Object.keys(properties).forEach(function(code) {
      var prop = properties[code];
      if (!prop || !prop.type) {
        return;
      }
      if (!fieldsByType[prop.type]) {
        fieldsByType[prop.type] = [];
      }
      fieldsByType[prop.type].push({ code: code, label: prop.label || code });
    });
    return fieldsByType;
  }

  function populateSelect(selectorConfig, fieldsByType, savedConfig) {
    var selectEl = document.getElementById(selectorConfig.elementId);
    var candidateFields = [];

    selectorConfig.types.forEach(function(type) {
      (fieldsByType[type] || []).forEach(function(field) {
        candidateFields.push(field);
      });
    });
    candidateFields.sort(function(a, b) {
      return a.label.localeCompare(b.label, 'ja');
    });

    selectEl.innerHTML = buildOptionsHtml(candidateFields, !selectorConfig.required);

    var candidateCodes = candidateFields.map(function(field) {
      return field.code;
    });
    var savedValue = savedConfig[selectorConfig.key + '_field'];
    var defaultValue = DEFAULT_FIELD_CODES[selectorConfig.key];

    var isFirstTimeConfig = !Object.prototype.hasOwnProperty.call(savedConfig, selectorConfig.key + '_field');

    var valueToSelect = '';
    if (savedValue && candidateCodes.indexOf(savedValue) !== -1) {
      valueToSelect = savedValue;
    } else if (candidateCodes.indexOf(defaultValue) !== -1) {
      valueToSelect = defaultValue;
    } else if (candidateFields.length > 0 && (selectorConfig.required || isFirstTimeConfig)) {
      // Optional fields (like task_number) whose literal default field
      // code (e.g. "task_number") doesn't exist on this app used to fall
      // back to "(使用しない)" even when the app clearly has exactly one
      // field of the right type - forcing the admin to notice and pick it
      // manually every time. Only do this on first-time setup (the key
      // has never been saved before) so an admin's earlier, explicit
      // "(使用しない)" choice (saved as an empty string) is never
      // silently overridden.
      valueToSelect = candidateFields[0].code;
    }
    selectEl.value = valueToSelect;

    // A saved value that no longer matches any candidate field (e.g. the
    // field was deleted or renamed) is silently dropped above; report it so
    // the admin notices before re-saving over the previous mapping.
    var wasReset = !!savedValue && savedValue !== valueToSelect;

    return { count: candidateFields.length, wasReset: wasReset, resetFrom: savedValue };
  }

  // project_master_app_id isn't a field of THIS app (unlike everything in
  // FIELD_SELECTORS above) - it's the kintone app ID of a separate
  // "プロジェクトマスタ" app, entered directly rather than picked from a
  // field list, so it's handled outside the FIELD_SELECTORS loop.
  var PROJECT_MASTER_APP_ID_ELEMENT_ID = 'project_master_app_id';

  function isValidAppIdInput(value) {
    return /^[1-9][0-9]*$/.test(value);
  }

  function fetchFormFields(appId, callback) {
    kintone.api(
      kintone.api.url('/k/v1/app/form/fields.json', true),
      'GET',
      { app: appId },
      function(resp) {
        callback(null, resp.properties);
      },
      function(err) {
        callback(err);
      }
    );
  }

  function init() {
    var appId = kintone.app.getId();
    var savedConfig = kintone.plugin.app.getConfig(PLUGIN_ID) || {};

    document.getElementById(PROJECT_MASTER_APP_ID_ELEMENT_ID).value = savedConfig.project_master_app_id || '';

    fetchFormFields(appId, function(err, properties) {
      if (err) {
        showMessage(
          'フィールド情報の取得に失敗しました。画面を再読み込みするか、しばらく経ってから再度お試しください。' + formatApiError(err),
          'error'
        );
        return;
      }

      var fieldsByType = groupFieldsByType(properties);
      var hasAllRequiredCandidates = true;
      var resetLabels = [];

      FIELD_SELECTORS.forEach(function(selectorConfig) {
        var result = populateSelect(selectorConfig, fieldsByType, savedConfig);
        if (selectorConfig.required && result.count === 0) {
          hasAllRequiredCandidates = false;
        }
        if (result.wasReset) {
          var labelEl = document.querySelector('label[for="' + selectorConfig.elementId + '"]');
          resetLabels.push((labelEl ? labelEl.textContent : selectorConfig.key) + '(' + result.resetFrom + ')');
        }
      });

      if (!hasAllRequiredCandidates) {
        showMessage(
          '必須フィールド(文字列1行/日付/数値)のいずれかがこのアプリに見つかりません。フィールドを追加してから設定してください。',
          'error'
        );
      } else if (resetLabels.length > 0) {
        showMessage(
          '以前保存されていた次のフィールド設定が現在のアプリ構成に見つからなかったため、自動的に選び直されました。内容を確認のうえ保存してください: ' +
            resetLabels.join(', '),
          'warning'
        );
      }
    });

    document.getElementById('config_form').addEventListener('submit', function(event) {
      event.preventDefault();
      clearMessage();

      var config = {};
      var missingLabels = [];

      FIELD_SELECTORS.forEach(function(selectorConfig) {
        var selectEl = document.getElementById(selectorConfig.elementId);
        var value = selectEl.value;
        if (selectorConfig.required && !value) {
          var labelEl = document.querySelector('label[for="' + selectorConfig.elementId + '"]');
          missingLabels.push(labelEl ? labelEl.textContent : selectorConfig.key);
        }
        config[selectorConfig.key + '_field'] = value;
      });

      if (missingLabels.length > 0) {
        showMessage('必須項目が未選択です: ' + missingLabels.join(', '), 'error');
        return;
      }

      var projectMasterAppIdValue = document.getElementById(PROJECT_MASTER_APP_ID_ELEMENT_ID).value.trim();
      if (projectMasterAppIdValue && !isValidAppIdInput(projectMasterAppIdValue)) {
        showMessage('プロジェクトマスタ アプリIDは1以上の整数で入力してください。', 'error');
        return;
      }
      config.project_master_app_id = projectMasterAppIdValue;

      kintone.plugin.app.setConfig(config, function() {
        showMessage('設定を保存しました。', 'info');
        window.location.href = '../../flow?app=' + appId;
      });
    });

    document.getElementById('cancel_button').addEventListener('click', function() {
      history.back();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(kintone.$PLUGIN_ID, window.GanttChartPluginShared);
