// ledger.js — 记账 tab（方案 B：大数字仪表盘 + 底部展开表单）
// 纯函数 buildRecord / formatAmount 可在 Node.js 测试；浏览器端逻辑在 document 检测块内。
'use strict';

// ── 纯函数（可测试） ──

function buildRecord(form) {
  var type = form.type;
  var record = { type: type, date: form.date };
  if (type === 'installment') {
    record.total = parseFloat(form.total);
    record.periods = parseInt(form.periods, 10);
    if (form.item) record.item = form.item;
    if (form.paidMonths) {
      record.paidMonths = String(form.paidMonths).split(',').map(function(s) { return s.trim(); }).filter(Boolean);
    }
  } else {
    record.amount = parseFloat(form.amount);
    if (form.item) record.item = form.item;
  }
  if (form.category) record.category = form.category;
  if (form.note) record.note = form.note;
  return record;
}

function formatAmount(n) {
  return '¥' + Number(n).toFixed(2);
}

// ── 浏览器端逻辑 ──

if (typeof document !== 'undefined') {
  var _ledgerEl = document.getElementById('ledger');
  var _cssInjected = false;
  var _selType = 'expense'; // 默认选中"消费"

  // 自包含工具函数（不依赖 app.js 的 const 作用域变量）
  function lUrl() { return document.getElementById('url').value.replace(/\/+$/, ''); }
  function lTok() { return document.getElementById('tok').value; }
  function lHdr() { return { 'Authorization': 'Bearer ' + lTok(), 'Content-Type': 'application/json' }; }

  var TYPE_META = {
    income:      { icon: '🟢', label: '收入', cls: 'l-income' },
    expense:     { icon: '🔴', label: '消费', cls: 'l-expense' },
    purchase:    { icon: '🟡', label: '购买', cls: 'l-purchase' },
    installment: { icon: '🔵', label: '分期', cls: 'l-installment' }
  };

  // ── CSS 注入（只一次） ──
  function injectCss() {
    if (_cssInjected) return;
    _cssInjected = true;
    var s = document.createElement('style');
    s.textContent = [
      '.l-hero{text-align:center;padding:20px 0 16px}',
      '.l-hero-label{font-size:13px;color:#9aa;margin-bottom:4px}',
      '.l-hero-amount{font-size:36px;font-weight:700}',
      '.l-hero-amount.pos{color:#8ee09c}',
      '.l-hero-amount.neg{color:#e85555}',
      '.l-stats{display:flex;gap:8px;margin-bottom:16px}',
      '.l-stat{flex:1;background:#1a1a2a;border:1px solid #333;border-radius:8px;padding:10px;text-align:center}',
      '.ls-l{display:block;font-size:11px;color:#9aa;margin-bottom:4px}',
      '.ls-v{display:block;font-size:15px;font-weight:600}',
      '.ls-v.l-income{color:#5ad676}',
      '.ls-v.l-expense{color:#e85555}',
      '.ls-v.l-installment{color:#e8b442}',
      '.l-section-title{font-size:14px;font-weight:600;margin:16px 0 8px;color:#cde}',
      '.l-card{background:#1a1a2a;border:1px solid #333;border-radius:8px;padding:10px 12px;margin:8px 0}',
      '.l-card-top{display:flex;align-items:center;gap:6px}',
      '.l-card-icon{font-size:14px}',
      '.l-card-type{font-size:12px;color:#9aa;flex:1}',
      '.l-card-amount{font-size:16px;font-weight:600}',
      '.l-card-amount.l-income{color:#5ad676}',
      '.l-card-amount.l-expense{color:#e85555}',
      '.l-card-amount.l-purchase{color:#e8b442}',
      '.l-card-amount.l-installment{color:#6c9ce8}',
      '.l-card-meta{font-size:12px;color:#9aa;margin-top:4px}',
      '.l-card-bar{height:4px;background:#333;border-radius:2px;margin-top:6px;overflow:hidden}',
      '.l-card-bar-fill{height:100%;background:#6c9ce8}',
      '.l-add-btn{width:100%;padding:12px;border:none;border-radius:8px;background:#3a5;color:#fff;font-size:15px;font-weight:600;margin:16px 0 8px}',
      '.l-add-btn:active{background:#2d8f49}',
      '.l-form{background:#1a1a2a;border:1px solid #444;border-radius:10px;padding:14px;margin:8px 0}',
      '.l-pills{display:flex;gap:6px;margin-bottom:12px}',
      '.l-pill{flex:1;padding:9px 4px;border:1px solid #444;border-radius:8px;background:#222236;color:#9aa;font-size:13px;cursor:pointer;text-align:center}',
      '.l-pill.on{font-weight:600}',
      '.l-pill.on[data-type="income"]{background:#2a4;color:#5ad676;border-color:#3a5}',
      '.l-pill.on[data-type="expense"]{background:#422;color:#e85555;border-color:#633}',
      '.l-pill.on[data-type="purchase"]{background:#442;color:#e8b442;border-color:#663}',
      '.l-pill.on[data-type="installment"]{background:#234;color:#6c9ce8;border-color:#346}',
      '.l-field{width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#222236;color:#eee;box-sizing:border-box;margin-bottom:8px}',
      '.l-field[hidden]{display:none}',
      '.l-submit{width:100%;padding:11px;border:none;border-radius:6px;background:#3a5;color:#fff;font-size:15px;font-weight:600}',
      '.l-submit:disabled{background:#455}',
      '.l-msg{font-size:12px;margin-top:8px;min-height:16px}',
      '.l-empty{text-align:center;color:#9aa;padding:20px 0;font-size:13px}'
    ].join('\n');
    document.head.appendChild(s);
  }

  // ── 初始化 tab ──
  function initLedgerTab() {
    injectCss();
    _selType = 'expense';
    _ledgerEl.innerHTML =
      '<div class="l-hero">'
      + '<div class="l-hero-label">本月可用余额</div>'
      + '<div class="l-hero-amount" id="lHero">—</div>'
      + '</div>'
      + '<div class="l-stats" id="lStats"></div>'
      + '<div class="l-section-title">📋 最近记录</div>'
      + '<div id="lRecent"><div class="l-empty">加载中…</div></div>'
      + '<button class="l-add-btn" id="lAddBtn">✏️ 记一笔</button>'
      + '<div class="l-form" id="lForm" hidden></div>';

    document.getElementById('lAddBtn').addEventListener('click', toggleForm);
    loadResults();
    loadRecent();
  }

  // ── 展开/收起表单 ──
  function toggleForm() {
    var form = document.getElementById('lForm');
    var btn = document.getElementById('lAddBtn');
    if (form.hidden) {
      renderForm(form);
      form.hidden = false;
      btn.textContent = '收起表单';
    } else {
      form.hidden = true;
      btn.textContent = '✏️ 记一笔';
    }
  }

  function renderForm(container) {
    var pills = Object.keys(TYPE_META).map(function(t) {
      var m = TYPE_META[t];
      return '<button class="l-pill' + (t === _selType ? ' on' : '') + '" data-type="' + t + '">'
        + m.icon + ' ' + m.label + '</button>';
    }).join('');

    container.innerHTML = pills
      + '<input type="date" class="l-field" id="lDate">'
      + '<input type="number" class="l-field" id="lAmount" placeholder="金额" step="0.01">'
      + '<input type="text" class="l-field" id="lItem" placeholder="物品名称">'
      + '<input type="text" class="l-field" id="lCategory" placeholder="分类（如餐饮/交通/工资）">'
      + '<input type="text" class="l-field" id="lNote" placeholder="备注">'
      + '<div id="lInstFields" hidden>'
      + '<input type="number" class="l-field" id="lTotal" placeholder="分期总额" step="0.01">'
      + '<input type="number" class="l-field" id="lPeriods" placeholder="期数（如12）">'
      + '<input type="text" class="l-field" id="lPaidMonths" placeholder="已还月份（逗号分隔，如2026-10,2026-11）">'
      + '</div>'
      + '<button class="l-submit" id="lSubmit">提交记录</button>'
      + '<div class="l-msg" id="lMsg"></div>';

    // pill 切换
    var nodes = container.querySelectorAll('.l-pill');
    for (var i = 0; i < nodes.length; i++) {
      nodes[i].addEventListener('click', function() {
        _selType = this.getAttribute('data-type');
        for (var j = 0; j < nodes.length; j++) nodes[j].classList.remove('on');
        this.classList.add('on');
        syncFields();
      });
    }
    // 提交
    document.getElementById('lSubmit').addEventListener('click', submit);
    // 默认日期=今天
    document.getElementById('lDate').value = new Date().toISOString().slice(0, 10);
    syncFields();
  }

  // 按类型显示/隐藏字段
  function syncFields() {
    var t = _selType;
    var amt = document.getElementById('lAmount');
    var item = document.getElementById('lItem');
    var inst = document.getElementById('lInstFields');
    if (amt) {
      amt.hidden = (t === 'installment');
      if (t !== 'installment') amt.placeholder = '金额';
    }
    if (inst) inst.hidden = (t !== 'installment');
    if (item) {
      item.placeholder = (t === 'purchase' || t === 'installment') ? '物品名称（必填）' : '物品名称（选填）';
    }
  }

  // ── 提交 ──
  function submit() {
    var msg = document.getElementById('lMsg');
    var form = {
      type: _selType,
      date: document.getElementById('lDate').value,
      amount: document.getElementById('lAmount').value,
      item: document.getElementById('lItem').value,
      category: document.getElementById('lCategory').value,
      note: document.getElementById('lNote').value
    };
    if (_selType === 'installment') {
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
        var m = TYPE_META[j.record.type] || {};
        var val = j.record.amount || j.record.total || 0;
        msg.style.color = '#5ad676';
        msg.textContent = '✓ 已保存 ' + m.icon + ' ' + m.label + ' ' + formatAmount(val);
        // 清空输入
        document.getElementById('lAmount').value = '';
        document.getElementById('lItem').value = '';
        document.getElementById('lNote').value = '';
        // 刷新仪表盘
        loadResults();
        loadRecent();
      } else {
        msg.style.color = '#e85555';
        msg.textContent = '✖ ' + (j.errors ? j.errors.join('；') : '提交失败');
      }
    }).catch(function(e) {
      msg.style.color = '#e85555';
      msg.textContent = '✖ 网络错误：' + e.message;
    });
  }

  // ── 加载汇总（仪表盘） ──
  function loadResults() {
    fetch(lUrl() + '/ledger/results', { headers: lHdr() })
      .then(function(r) { return r.json(); })
      .then(function(j) { renderDashboard(j); })
      .catch(function() {
        var hero = document.getElementById('lHero');
        if (hero) { hero.textContent = '—'; hero.className = 'l-hero-amount'; }
      });
  }

  function renderDashboard(j) {
    var c = j.current || {};
    var avail = c.available || 0;
    var hero = document.getElementById('lHero');
    if (hero) {
      hero.textContent = formatAmount(avail);
      hero.className = 'l-hero-amount ' + (avail >= 0 ? 'pos' : 'neg');
    }
    var stats = document.getElementById('lStats');
    if (stats) {
      stats.innerHTML =
        statCell('收入', c.income || 0, 'l-income')
        + statCell('支出', c.expense || 0, 'l-expense')
        + statCell('分期待还', c.installmentDue || 0, 'l-installment');
    }
  }

  function statCell(label, val, cls) {
    return '<div class="l-stat"><span class="ls-l">' + label + '</span><span class="ls-v ' + cls + '">'
      + formatAmount(val) + '</span></div>';
  }

  // ── 加载最近记录 ──
  function loadRecent() {
    var el = document.getElementById('lRecent');
    if (!el) return;
    fetch(lUrl() + '/ledger/records', { headers: lHdr() })
      .then(function(r) { return r.json(); })
      .then(function(records) { renderRecent(records, el); })
      .catch(function() { el.innerHTML = '<div class="l-empty">无法加载记录</div>'; });
  }

  function renderRecent(records, el) {
    if (!records || !records.length) {
      el.innerHTML = '<div class="l-empty">还没有记录，点「记一笔」开始</div>';
      return;
    }
    records.sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); });
    var recent = records.slice(0, 5);
    el.innerHTML = recent.map(function(r) { return cardHtml(r); }).join('');
  }

  function cardHtml(r) {
    var m = TYPE_META[r.type] || { icon: '⚪', label: r.type, cls: '' };
    var amount = r.amount;
    var meta = '';
    var extra = '';

    if (r.type === 'installment') {
      amount = r.total;
      var paid = (r.paidMonths || []).length;
      var pct = r.periods > 0 ? Math.round(paid / r.periods * 100) : 0;
      meta = (r.item || '') + ' · ' + paid + '/' + r.periods + '期';
      extra = '<div class="l-card-bar"><div class="l-card-bar-fill" style="width:' + pct + '%"></div></div>';
    } else if (r.type === 'purchase') {
      meta = (r.item || '') + ' · ' + (r.category || '');
    } else {
      meta = (r.category || '') + ' · ' + (r.date || '').slice(5);
    }

    return '<div class="l-card">'
      + '<div class="l-card-top">'
      + '<span class="l-card-icon">' + m.icon + '</span>'
      + '<span class="l-card-type">' + m.label + '</span>'
      + '<span class="l-card-amount ' + m.cls + '">' + formatAmount(amount || 0) + '</span>'
      + '</div>'
      + '<div class="l-card-meta">' + meta + '</div>'
      + extra
      + '</div>';
  }

  // 暴露给 app.js
  window.initLedgerTab = initLedgerTab;
  window.loadLedgerResults = loadResults;
}

// ── Node.js 导出（测试用） ──
if (typeof module !== 'undefined') module.exports = { buildRecord: buildRecord, formatAmount: formatAmount };
