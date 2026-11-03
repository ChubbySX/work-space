// ledger.js — 记账 tab 逻辑（PWA 手机端）
// 纯函数 buildRecord / formatAmount 可在 Node.js 测试；浏览器端逻辑在 document 检测块内。
'use strict';

// ── 纯函数（可测试） ──

function buildRecord(form) {
  var type = form.type;
  var record = { type: type, date: form.date, amount: parseFloat(form.amount) };
  if (form.item) record.item = form.item;
  if (form.category) record.category = form.category;
  if (form.note) record.note = form.note;
  if (type === 'installment') {
    record.total = parseFloat(form.total);
    record.periods = parseInt(form.periods, 10);
    if (form.paidMonths) {
      record.paidMonths = form.paidMonths.split(',').map(function(s) { return s.trim(); }).filter(function(s) { return s; });
    }
  }
  return record;
}

function formatAmount(n) {
  return '¥' + Number(n).toFixed(2);
}

// ── 浏览器端逻辑 ──

if (typeof document !== 'undefined') {
  var $ledger = document.getElementById('ledger');

  // 自包含工具函数（不依赖 app.js 的 const 作用域变量）
  function lUrl() { return document.getElementById('url').value.replace(/\/+$/, ''); }
  function lTok() { return document.getElementById('tok').value; }
  function lHdr() { return { 'Authorization': 'Bearer ' + lTok(), 'Content-Type': 'application/json' }; }

  function initLedgerTab() {
    $ledger.innerHTML =
      '<div style="margin-bottom:12px">'
      + '<select id="lType" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<option value="income">收入</option>'
      + '<option value="expense">支出</option>'
      + '<option value="purchase">物品购买</option>'
      + '<option value="installment">分期消费</option>'
      + '</select>'
      + '<input type="date" id="lDate" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<input type="number" id="lAmount" placeholder="金额" step="0.01" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<input type="text" id="lItem" placeholder="物品名称（物品/分期必填）" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<input type="text" id="lCategory" placeholder="分类（如：餐饮/交通/工资）" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<input type="text" id="lNote" placeholder="备注" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<div id="lInstFields" hidden>'
      + '<input type="number" id="lTotal" placeholder="分期总额" step="0.01" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<input type="number" id="lPeriods" placeholder="期数（如12）" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '<input type="text" id="lPaidMonths" placeholder="已还月份（逗号分隔，如 2026-10,2026-11）" style="width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#1a1a2a;color:#eee;box-sizing:border-box;margin-bottom:8px">'
      + '</div>'
      + '<button id="lSubmit" style="width:100%;padding:11px;border:none;border-radius:6px;background:#3a5;color:#fff;font-size:15px;font-weight:600">提交记录</button>'
      + '<div id="lMsg" style="font-size:12px;margin-top:8px;min-height:16px"></div>'
      + '</div>'
      + '<div id="lResults" style="margin-top:12px"></div>'
      + '<div id="lRecords" style="margin-top:12px"></div>';

    // 类型切换：分期显示额外字段
    document.getElementById('lType').addEventListener('change', function() {
      document.getElementById('lInstFields').hidden = (this.value !== 'installment');
    });

    // 提交
    document.getElementById('lSubmit').addEventListener('click', submitLedger);

    // 默认日期=今天
    document.getElementById('lDate').value = new Date().toISOString().slice(0, 10);

    // 加载结果
    loadLedgerResults();
  }

  function submitLedger() {
    var msg = document.getElementById('lMsg');
    var type = document.getElementById('lType').value;
    var form = {
      type: type,
      date: document.getElementById('lDate').value,
      amount: document.getElementById('lAmount').value,
      item: document.getElementById('lItem').value,
      category: document.getElementById('lCategory').value,
      note: document.getElementById('lNote').value
    };
    if (type === 'installment') {
      form.total = document.getElementById('lTotal').value;
      form.periods = document.getElementById('lPeriods').value;
      form.paidMonths = document.getElementById('lPaidMonths').value;
    }
    var record = buildRecord(form);
    msg.style.color = '#e8b442';
    msg.textContent = '提交中…';
    fetch(lUrl() + '/upload', {
      method: 'POST',
      headers: lHdr(),
      body: JSON.stringify({ type: 'ledger', record: record })
    }).then(function(r) { return r.json(); }).then(function(j) {
      if (j.ok) {
        msg.style.color = '#5ad676';
        msg.textContent = '✓ 已保存（' + j.record.type + ' ¥' + j.record.amount + '）';
        // 清空金额和备注
        document.getElementById('lAmount').value = '';
        document.getElementById('lNote').value = '';
        loadLedgerResults();
      } else {
        msg.style.color = '#e85555';
        msg.textContent = '✖ ' + (j.errors ? j.errors.join('；') : '提交失败');
      }
    }).catch(function(e) {
      msg.style.color = '#e85555';
      msg.textContent = '✖ 网络错误：' + e.message;
    });
  }

  function loadLedgerResults() {
    var el = document.getElementById('lResults');
    if (!el) return;
    el.innerHTML = '<div class="empty">加载中…</div>';
    fetch(lUrl() + '/ledger/results', { headers: lHdr() })
      .then(function(r) { return r.json(); })
      .then(function(j) { renderResults(j, el); })
      .catch(function() { el.innerHTML = '<div class="empty">无法连接服务器</div>'; });
  }

  function renderResults(j, el) {
    var c = j.current || {};
    var html = '<div class="row" style="border-color:#3a5">'
      + '<div style="font-weight:600;font-size:15px;margin-bottom:6px">📊 ' + (j.month || '') + ' 月概览</div>'
      + '<div style="display:flex;gap:12px;flex-wrap:wrap">'
      + '<span style="color:#5ad676">收入 ' + formatAmount(c.income || 0) + '</span>'
      + '<span style="color:#e85555">支出 ' + formatAmount(c.expense || 0) + '</span>'
      + '<span style="color:#e8b442">分期待还 ' + formatAmount(c.installmentDue || 0) + '</span>'
      + '<span style="color:#8ee09c;font-weight:600">可用 ' + formatAmount(c.available || 0) + '</span>'
      + '</div></div>';

    // 近6月余额
    if (j.monthly && j.monthly.length) {
      html += '<div class="row"><div style="font-weight:600;margin-bottom:6px">📅 近 6 月余额</div>';
      j.monthly.forEach(function(m) {
        html += '<div style="display:flex;justify-content:space-between;font-size:13px;padding:3px 0;border-bottom:1px solid #2a2a3a">'
          + '<span>' + m.month + '</span>'
          + '<span style="color:' + (m.available >= 0 ? '#8ee09c' : '#e85555') + '">' + formatAmount(m.available || 0) + '</span>'
          + '</div>';
      });
      html += '</div>';
    }

    // 物品均摊
    if (j.amortizations && j.amortizations.length) {
      html += '<div class="row"><div style="font-weight:600;margin-bottom:6px">📱 物品日均摊</div>';
      j.amortizations.forEach(function(a) {
        html += '<div style="font-size:13px;padding:4px 0;border-bottom:1px solid #2a2a3a">'
          + '<div>' + (a.item || '未命名') + ' — ' + formatAmount(a.amount) + '</div>'
          + '<div style="color:#9aa">' + (a.days || 0) + ' 天 → ' + (a.daily ? formatAmount(a.daily) + '/天' : '-') + '</div>'
          + '</div>';
      });
      html += '</div>';
    }

    // 分期消费
    if (j.installments && j.installments.length) {
      html += '<div class="row"><div style="font-weight:600;margin-bottom:6px">💳 分期消费</div>';
      j.installments.forEach(function(i) {
        var f = i.future || {};
        html += '<div style="font-size:13px;padding:4px 0;border-bottom:1px solid #2a2a3a">'
          + '<div>' + (i.item || '未命名') + ' — ' + formatAmount(i.total) + ' / ' + i.periods + ' 期</div>'
          + '<div style="color:#9aa">已还 ' + (i.paidMonths ? i.paidMonths.length : 0) + ' 期，待还 ' + formatAmount(f.totalFuture || 0) + '</div>'
          + '</div>';
      });
      html += '</div>';
    }

    el.innerHTML = html;
  }

  // 暴露给 app.js tab 切换调用
  window.initLedgerTab = initLedgerTab;
  window.loadLedgerResults = loadLedgerResults;
}

// ── Node.js 导出（测试用） ──
if (typeof module !== 'undefined') module.exports = { buildRecord: buildRecord, formatAmount: formatAmount };
