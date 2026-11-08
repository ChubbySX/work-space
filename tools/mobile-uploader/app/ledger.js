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
  if (form.image) record.image = form.image;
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
  var _summaryData = null;  // 存储 /ledger/results 的返回，供分期详情查阅
  var _editingId = null;    // 编辑模式时存记录 ID
  var _pendingImage = null; // 待上传图片 {name, data(base64)}
  var _filterFrom = null;   // 日期筛选起点（YYYY-MM-DD，null=不限）
  var _filterTo = null;     // 日期筛选终点（YYYY-MM-DD，null=不限）
  var _monthDrill = null;   // 下钻月份（YYYY-MM，设置后列表只显示该月记录）

  // 自包含工具函数（不依赖 app.js 的 const 作用域变量）
  function lUrl() { return document.getElementById('url').value.replace(/\/+$/, ''); }
  function lTok() { return document.getElementById('tok').value; }
  function lHdr() { return { 'Authorization': 'Bearer ' + lTok(), 'Content-Type': 'application/json' }; }

  var TYPE_META = {
    income:      { icon: '🟢', label: '收入', cls: 'l-income' },
    expense:     { icon: '🔴', label: '消费', cls: 'l-expense' },
    installment: { icon: '🔵', label: '分期', cls: 'l-installment' }
  };

  var INCOME_CATEGORIES = ['生活费', '外快', '工资', '其它'];
  var EXPENSE_CATEGORIES = ['娱乐', '餐饮', '工具', '其它'];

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
      '#lRecent{max-height:360px;overflow-y:auto;-webkit-overflow-scrolling:touch}',
      '.l-card{background:#1a1a2a;border:1px solid #333;border-radius:8px;padding:10px 12px;margin:8px 0}',
      '.l-card-top{display:flex;align-items:center;gap:6px;line-height:1.4}',
      '.l-card-icon{font-size:14px;line-height:1.2;flex:none}',
      '.l-card-type{font-size:12px;color:#9aa;flex:1}',
      '.l-card-amount{font-size:16px;font-weight:600}',
      '.l-card-amount.l-income{color:#5ad676}',
      '.l-card-amount.l-expense{color:#e85555}',
      '.l-card-amount.l-purchase{color:#e8b442}',
      '.l-card-amount.l-installment{color:#6c9ce8}',
      '.l-card-meta{font-size:12px;color:#9aa;margin-top:4px}',
      '.l-card-bar{height:4px;background:#333;border-radius:2px;margin-top:6px;overflow:hidden}',
      '.l-card-bar-fill{height:100%;background:#6c9ce8}',
      '.l-card-actions{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;align-items:stretch}',
      '.l-card-btn{flex:1;min-height:36px;padding:4px 12px;border:1px solid #444;border-radius:4px;background:#222236;color:#9aa;font-size:12px;cursor:pointer;box-sizing:border-box;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.l-card-btn:active{background:#333}',
      '.l-card-btn.danger{color:#e85555;border-color:#633}',
      '.l-inst-detail{font-size:11px;color:#8ad;margin-top:6px;padding:6px 8px;background:#111827;border-radius:4px;line-height:1.6}',
      '.l-inst-detail span{color:#cde}',
      '.l-add-btn{width:100%;padding:12px;border:none;border-radius:8px;background:#3a5;color:#fff;font-size:15px;font-weight:600;margin:16px 0 8px}',
      '.l-add-btn:active{background:#2d8f49}',
      '.l-form{background:#1a1a2a;border:1px solid #444;border-radius:10px;padding:14px;margin:8px 0}',
      '.l-pills{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px;row-gap:8px}',
      '.l-pill{flex:1 1 0;min-width:0;padding:9px 4px;border:1px solid #444;border-radius:8px;background:#222236;color:#9aa;font-size:13px;cursor:pointer;text-align:center;line-height:1.5;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;box-sizing:border-box}',
      '.l-pill.on{font-weight:600}',
      '.l-pill.on[data-type="income"]{background:#2a4;color:#5ad676;border-color:#3a5}',
      '.l-pill.on[data-type="expense"]{background:#422;color:#e85555;border-color:#633}',
      '.l-pill.on[data-type="purchase"]{background:#442;color:#e8b442;border-color:#663}',
      '.l-pill.on[data-type="installment"]{background:#234;color:#6c9ce8;border-color:#346}',
      '.l-field{width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#222236;color:#eee;box-sizing:border-box;margin-bottom:8px}',
      '.l-field[hidden]{display:none}',
      '.l-select{width:100%;padding:9px;border:1px solid #444;border-radius:6px;background:#222236;color:#eee;box-sizing:border-box;margin-bottom:8px;-webkit-appearance:none;appearance:none}',
      '.l-img-row{display:flex;align-items:center;gap:8px;margin-bottom:8px}',
      '.l-img-pick{flex:1;padding:9px;border:1px solid #444;border-radius:6px;background:#222236;color:#9aa;font-size:12px;cursor:pointer;text-align:center}',
      '.l-img-pick.has{border-color:#3a5;color:#5ad676}',
      '.l-card-thumb{width:30px;height:30px;border-radius:6px;object-fit:cover;margin-top:6px;display:block;border:1px solid #444}',
      '.l-card-daily{font-size:11px;color:#8ad;margin-top:4px}',
      '.l-mask{position:fixed;inset:0;background:rgba(0,0,0,.72);z-index:999;display:flex;align-items:center;justify-content:center;padding:16px}',
      '.l-detail{width:100%;max-width:420px;max-height:86vh;overflow-y:auto;background:#1a1a2a;border:1px solid #444;border-radius:12px;padding:18px}',
      '.l-detail-head{display:flex;align-items:center;gap:8px;margin-bottom:12px}',
      '.l-detail-title{font-size:16px;font-weight:700;flex:1}',
      '.l-detail-x{background:none;border:none;color:#9aa;font-size:20px;cursor:pointer;padding:2px 8px}',
      '.l-detail-row{display:flex;margin:6px 0;font-size:13px}',
      '.l-detail-row .k{width:76px;color:#9aa;flex:none}',
      '.l-detail-row .v{flex:1;color:#eee;word-break:break-all}',
      '.l-detail-img{width:100%;border-radius:8px;margin-top:10px;border:1px solid #333}',
      '.l-detail-actions{display:flex;gap:8px;margin-top:14px}',
      '.l-detail-btn{flex:1;padding:10px;border:1px solid #444;border-radius:8px;background:#222236;color:#cde;font-size:14px;cursor:pointer;text-align:center}',
      '.l-detail-btn.primary{border-color:#3a5;color:#5ad676}',
      '.l-uploading{opacity:.55;pointer-events:none}',
      '.l-hero-sub{font-size:12px;color:#8ad;margin-top:6px;cursor:pointer}',
      '.l-filter{display:flex;gap:6px;align-items:center;margin-bottom:8px;flex-wrap:wrap}',
      '.l-filter-date{flex:0 0 110px;padding:6px 8px;border:1px solid #444;border-radius:6px;background:#222236;color:#eee;font-size:12px;box-sizing:border-box}',
      '.l-filter-sep{color:#9aa;font-size:12px}',
      '.l-filter-btn{flex:1;min-width:44px;padding:6px 4px;border:1px solid #444;border-radius:6px;background:#222236;color:#9aa;font-size:12px;cursor:pointer;text-align:center}',
      '.l-filter-btn.on{color:#5ad676;border-color:#3a5}',
      '.l-month-row{display:flex;gap:8px;align-items:center;padding:10px;border:1px solid #333;border-radius:8px;margin:6px 0;background:#111827;font-size:12px;cursor:pointer}',
      '.l-month-row .k{flex:0 0 70px;color:#cde;font-weight:600}',
      '.l-month-row span{flex:1}',
      '.l-wallet-btn{display:inline-block;margin-left:8px;padding:2px 10px;border:1px solid #5a8;border-radius:20px;color:#5ad676;font-size:11px;cursor:pointer;vertical-align:middle}',
      '.l-wallet-btn:active{background:#2a4}',
      '.l-wallet-total{text-align:center;padding:12px 0 4px}',
      '.l-wallet-amount{display:block;font-size:34px;font-weight:700;margin-top:4px}',
      '.l-wallet-amount.pos{color:#5ad676}',
      '.l-wallet-amount.neg{color:#e85555}',
      '.l-wallet-chart-wrap{margin-top:10px;background:#111827;border:1px solid #333;border-radius:8px;padding:8px}',
      'canvas.l-wallet-chart{width:100%;display:block}',
      '.l-wallet-hint{font-size:11px;color:#9aa;text-align:center;margin-top:10px}',
      '.l-submit{width:100%;padding:11px;border:none;border-radius:6px;background:#3a5;color:#fff;font-size:15px;font-weight:600}',
      '.l-submit:disabled{background:#455}',
      '.l-msg{font-size:12px;margin-top:8px;min-height:16px}',
      '.l-empty{text-align:center;color:#9aa;padding:20px 0;font-size:13px}',
      '.l-inst-summary{display:flex;gap:6px;margin-bottom:16px}',
      '.l-inst-summary .l-stat{flex:1}',
      '.l-inst-label{font-size:12px;color:#8ad;margin:12px 0 4px}'
    ].join('\n');
    document.head.appendChild(s);
  }

  // ── 初始化 tab ──
  function initLedgerTab() {
    injectCss();
    _selType = 'expense';
    _editingId = null;
    _summaryData = null;
    _ledgerEl.innerHTML =
      '<div class="l-hero">'
      + '<div class="l-hero-label">本月可用余额 <span class="l-wallet-btn" id="lWalletBtn">💰 钱包</span></div>'
      + '<div class="l-hero-amount" id="lHero">—</div>'
      + '<div class="l-hero-sub" id="lPrevMonth">上月可用余额：—</div>'
      + '</div>'
      + '<div class="l-stats" id="lStats"></div>'
      + '<div class="l-inst-label">🔵 分期还款详情</div>'
      + '<div class="l-inst-summary" id="lInstSummary"></div>'
      + '<div class="l-section-title" id="lRecentTitle">📋 全部记录</div>'
      + '<div class="l-filter" id="lFilter">'
      + '<input type="date" class="l-filter-date" id="lFrom">'
      + '<span class="l-filter-sep">—</span>'
      + '<input type="date" class="l-filter-date" id="lTo">'
      + '<button class="l-filter-btn" data-range="cur">本月</button>'
      + '<button class="l-filter-btn" data-range="prev">上月</button>'
      + '<button class="l-filter-btn" data-range="3m">近3月</button>'
      + '<button class="l-filter-btn" data-range="all">全部</button>'
      + '</div>'
      + '<div id="lRecent"><div class="l-empty">加载中…</div></div>'
      + '<button class="l-add-btn" id="lAddBtn">✏️ 记一笔</button>'
      + '<div class="l-form" id="lForm" hidden></div>';

    document.getElementById('lAddBtn').addEventListener('click', toggleForm);
    // 日期筛选
    var fromEl = document.getElementById('lFrom');
    var toEl = document.getElementById('lTo');
    fromEl.addEventListener('change', function() { _filterFrom = fromEl.value || null; _monthDrill = null; loadRecent(); });
    toEl.addEventListener('change', function() { _filterTo = toEl.value || null; _monthDrill = null; loadRecent(); });
    var rangeBtns = document.querySelectorAll('#lFilter .l-filter-btn');
    for (var rb = 0; rb < rangeBtns.length; rb++) {
      rangeBtns[rb].addEventListener('click', function() {
        applyRange(this.getAttribute('data-range'));
        for (var x = 0; x < rangeBtns.length; x++) rangeBtns[x].classList.remove('on');
        this.classList.add('on');
        loadRecent();
      });
    }
    // 上月可用余额 → 历史月份弹窗
    document.getElementById('lPrevMonth').addEventListener('click', function() {
      if (_summaryData && _summaryData.monthly) showMonthHistory(_summaryData.monthly);
    });
    // 钱包入口
    document.getElementById('lWalletBtn').addEventListener('click', showWallet);
    loadResults();
    loadRecent();
  }

  // 日期范围快捷按钮：本月/上月/近3月/全部
  function applyRange(range) {
    var now = new Date();
    var y = now.getFullYear();
    var m = now.getMonth();
    var fromEl = document.getElementById('lFrom');
    var toEl = document.getElementById('lTo');
    var pad = function(n) { return String(n).padStart(2, '0'); };
    var toStr = function(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
    if (range === 'cur') {
      _filterFrom = y + '-' + pad(m + 1) + '-01';
      _filterTo = toStr(now);
    } else if (range === 'prev') {
      var last = new Date(y, m, 0); // 上月最后一天
      var first = new Date(y, m - 1, 1);
      _filterFrom = toStr(first);
      _filterTo = toStr(last);
    } else if (range === '3m') {
      var three = new Date(y, m - 2, 1);
      _filterFrom = toStr(three);
      _filterTo = toStr(now);
    } else {
      _filterFrom = null;
      _filterTo = null;
    }
    _monthDrill = null;
    fromEl.value = _filterFrom || '';
    toEl.value = _filterTo || '';
    document.getElementById('lRecentTitle').textContent = '📋 全部记录';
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
      cancelEdit();
      form.hidden = true;
      btn.textContent = '✏️ 记一笔';
    }
  }

  function categoryOptions(sel) {
    var cats = (sel === 'income') ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    return cats.map(function(c) {
      return '<option value="' + c + '">' + c + '</option>';
    }).join('');
  }

  // 编辑旧记录时若分类不在固定列表，附加「原值」option 保持不丢
  function fillCategorySelect(sel, value) {
    var selEl = document.getElementById('lCategory');
    if (!selEl) return;
    var cats = (sel === 'income') ? INCOME_CATEGORIES : EXPENSE_CATEGORIES;
    var extra = '';
    if (value && cats.indexOf(value) === -1) {
      extra = '<option value="' + value + '">' + value + '（原值）</option>';
    }
    selEl.innerHTML = categoryOptions(sel) + extra;
    selEl.value = value || cats[0];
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
      + '<select class="l-select" id="lCategory"></select>'
      + '<input type="text" class="l-field" id="lNote" placeholder="备注">'
      + '<div id="lInstFields" hidden>'
      + '<input type="number" class="l-field" id="lTotal" placeholder="分期总额" step="0.01">'
      + '<input type="number" class="l-field" id="lPeriods" placeholder="期数（如12）">'
      + '<input type="text" class="l-field" id="lPaidMonths" placeholder="已还月份（逗号分隔，如2026-10,2026-11）">'
      + '</div>'
      + '<div class="l-img-row">'
      + '<button type="button" class="l-img-pick" id="lImgPick">📷 添加图片</button>'
      + '<img class="l-card-thumb" id="lImgThumb" style="display:none">'
      + '</div>'
      + '<input type="file" class="l-field" id="lImgFile" accept="image/*" style="display:none">'
      + '<button class="l-submit" id="lSubmit">' + (_editingId ? '保存修改' : '提交记录') + '</button>'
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
    // 图片选择
    var pick = document.getElementById('lImgPick');
    var fileEl = document.getElementById('lImgFile');
    var thumb = document.getElementById('lImgThumb');
    if (pick && fileEl) {
      pick.addEventListener('click', function() { fileEl.click(); });
      fileEl.addEventListener('change', function() {
        var f = fileEl.files && fileEl.files[0];
        if (!f) return;
        var reader = new FileReader();
        reader.onload = function() {
          _pendingImage = { name: f.name, data: String(reader.result).split(',')[1] };
          pick.textContent = '🖼 已选 ' + f.name;
          pick.classList.add('has');
          if (thumb) { thumb.style.display = 'block'; thumb.src = String(reader.result); }
        };
        reader.readAsDataURL(f);
      });
    }
    // 默认日期=今天
    document.getElementById('lDate').value = new Date().toISOString().slice(0, 10);
    syncFields();
  }

  // 按类型显示/隐藏字段
  function syncFields() {
    var t = _selType;
    var amt = document.getElementById('lAmount');
    var inst = document.getElementById('lInstFields');
    if (amt) {
      amt.hidden = (t === 'installment');
      if (t !== 'installment') amt.placeholder = '金额';
    }
    if (inst) inst.hidden = (t !== 'installment');
    fillCategorySelect(t, null);
  }

  // ── 编辑模式：填充表单 ──
  function editRecord(id) {
    var rec = null;
    // 从最近渲染的记录中找到
    var cards = document.querySelectorAll('#lRecent .l-card');
    // 直接从 /ledger/records 拿数据更可靠
    fetch(lUrl() + '/ledger/records', { headers: lHdr() })
      .then(function(r) { return r.json(); })
      .then(function(records) {
        rec = records.find(function(r) { return r.id === id; });
        if (!rec) return;
        _editingId = id;
        _selType = rec.type;
        // 展开表单
        var form = document.getElementById('lForm');
        var btn = document.getElementById('lAddBtn');
        if (form.hidden) {
          renderForm(form);
          form.hidden = false;
          btn.textContent = '收起表单';
        } else {
          renderForm(form);
        }
        // 填充数据
        document.getElementById('lDate').value = rec.date || '';
        if (rec.type === 'installment') {
          document.getElementById('lTotal').value = rec.total || '';
          document.getElementById('lPeriods').value = rec.periods || '';
          document.getElementById('lPaidMonths').value = (rec.paidMonths || []).join(',');
        } else {
          document.getElementById('lAmount').value = rec.amount || '';
        }
        document.getElementById('lNote').value = rec.note || '';
        _pendingImage = null;
        var pick = document.getElementById('lImgPick');
        var thumb = document.getElementById('lImgThumb');
        if (rec.image) {
          if (pick) { pick.textContent = '🖼 已有图片（点此更换）'; pick.classList.add('has'); }
          if (thumb) {
            thumb.style.display = 'block';
            thumb.src = lUrl() + '/ledgerimg?f=' + encodeURIComponent(String(rec.image).split('/').pop());
          }
        } else if (pick) { pick.textContent = '📷 添加图片'; pick.classList.remove('has'); }
        syncFields();
        // 最后设置分类（syncFields 会重置为默认项，必须在它之后）
        fillCategorySelect(rec.type, rec.category || null);
      })
      .catch(function(e) {
        var msg = document.getElementById('lMsg');
        if (msg) { msg.style.color = '#e85555'; msg.textContent = '✖ 获取记录失败：' + e.message; }
      });
  }

  function cancelEdit() {
    _editingId = null;
    var submitBtn = document.getElementById('lSubmit');
    if (submitBtn) submitBtn.textContent = '提交记录';
  }

  // ── 删除记录 ──
  function deleteRecord(id) {
    if (!confirm('确定删除这条记录？')) return;
    fetch(lUrl() + '/ledger/records/' + encodeURIComponent(id), {
      method: 'DELETE',
      headers: lHdr()
    }).then(function(r) { return r.json(); }).then(function(j) {
      if (j.ok) {
        loadResults();
        loadRecent();
      } else {
        alert('删除失败');
      }
    }).catch(function(e) { alert('网络错误：' + e.message); });
  }

  // ── 提交（新建或修改） ──
  function submit() {
    var msg = document.getElementById('lMsg');
    var form = {
      type: _selType,
      date: document.getElementById('lDate').value,
      amount: document.getElementById('lAmount').value,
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
    msg.textContent = _editingId ? '保存中…' : '提交中…';

    // 图片：先上传（tag=记账 → ledgerimg/）拿到 file 再写记录 image 字段
    var saveWithImage = function(rec, next) {
      if (!_pendingImage) { next(rec); return; }
      fetch(lUrl() + '/upload', {
        method: 'POST',
        headers: lHdr(),
        body: JSON.stringify({ type: 'ledger', tag: '记账', name: _pendingImage.name, data: _pendingImage.data })
      }).then(function(r) { return r.json(); }).then(function(j) {
        if (j.ok && j.file) { rec.image = j.file; _pendingImage = null; }
        next(rec);
      }).catch(function(e) {
        msg.style.color = '#e85555';
        msg.textContent = '✖ 图片上传失败：' + e.message;
      });
    };

    saveWithImage(record, function(finalRec) {
      if (_editingId) {
        // 修改模式：PATCH
        fetch(lUrl() + '/ledger/records/' + encodeURIComponent(_editingId), {
          method: 'PATCH',
          headers: lHdr(),
          body: JSON.stringify(finalRec)
        }).then(function(r) {
          return r.text().then(function(txt) {
            var j;
            try { j = JSON.parse(txt); } catch { j = { ok: false, error: txt }; }
            j._status = r.status;
            return j;
          });
        }).then(function(j) {
          if (j.ok) {
            var m = TYPE_META[j.record.type] || {};
            var val = j.record.amount || j.record.total || 0;
            msg.style.color = '#5ad676';
            msg.textContent = '✓ 已修改 ' + m.icon + ' ' + m.label + ' ' + formatAmount(val);
            _editingId = null;
            // 收起表单，防止误操作重复提交
            var formEl = document.getElementById('lForm');
            var addBtn = document.getElementById('lAddBtn');
            if (formEl) formEl.hidden = true;
            if (addBtn) addBtn.textContent = '✏️ 记一笔';
            loadResults();
            loadRecent();
          } else {
            msg.style.color = '#e85555';
            var errMsg = j.errors ? j.errors.join('；') : j.error || ('修改失败(HTTP ' + (j._status || 0) + ')');
            msg.textContent = '✖ ' + errMsg;
          }
        }).catch(function(e) {
          msg.style.color = '#e85555';
          msg.textContent = '✖ 网络错误：' + e.message;
        });
      } else {
        // 新建模式：POST
        fetch(lUrl() + '/upload', {
          method: 'POST',
          headers: lHdr(),
          body: JSON.stringify({ type: 'ledger', record: finalRec })
        }).then(function(r) { return r.json(); }).then(function(j) {
          if (j.ok) {
            var m = TYPE_META[j.record.type] || {};
            var val = j.record.amount || j.record.total || 0;
            msg.style.color = '#5ad676';
            msg.textContent = '✓ 已保存 ' + m.icon + ' ' + m.label + ' ' + formatAmount(val);
            // 清空输入
            document.getElementById('lAmount').value = '';
            document.getElementById('lNote').value = '';
            var pick = document.getElementById('lImgPick');
            if (pick) { pick.textContent = '📷 添加图片'; pick.classList.remove('has'); }
            var thumb = document.getElementById('lImgThumb');
            if (thumb) thumb.style.display = 'none';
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
    });
  }

  // ── 详情页 modal ──
  function showLedgerDetail(id) {
    fetch(lUrl() + '/ledger/records', { headers: lHdr() })
      .then(function(r) { return r.json(); })
      .then(function(records) {
        var rec = records.find(function(r) { return r.id === id; });
        if (!rec) return;
        var m = TYPE_META[rec.type] || { icon: '⚪', label: rec.type };
        var am = null;
        if (_summaryData && _summaryData.amortizations) {
          for (var i = 0; i < _summaryData.amortizations.length; i++) {
            if (_summaryData.amortizations[i].id === id) { am = _summaryData.amortizations[i]; break; }
          }
        }
        // 分期明细：从 _summaryData.installments 按 id 查
        var instMine = null;
        if (_summaryData && _summaryData.installments) {
          for (var j = 0; j < _summaryData.installments.length; j++) {
            if (_summaryData.installments[j].id === id) { instMine = _summaryData.installments[j]; break; }
          }
        }
        var mask = document.createElement('div');
        mask.className = 'l-mask';
        mask.id = 'lDetailMask';
        var amount = rec.type === 'installment' ? rec.total : rec.amount;
        var rows =
          '<div class="l-detail-row"><span class="k">类型</span><span class="v">' + m.icon + ' ' + m.label + '</span></div>'
          + '<div class="l-detail-row"><span class="k">分类</span><span class="v">' + (rec.category || '—') + '</span></div>'
          + '<div class="l-detail-row"><span class="k">金额</span><span class="v">' + formatAmount(amount || 0) + '</span></div>'
          + '<div class="l-detail-row"><span class="k">日期</span><span class="v">' + (rec.date || '—') + '</span></div>'
          + '<div class="l-detail-row"><span class="k">日均</span><span class="v">' + (am && am.daily != null ? formatAmount(am.daily) : '—') + '</span></div>'
          + '<div class="l-detail-row"><span class="k">备注</span><span class="v">' + (rec.note || '—') + '</span></div>';
        if (rec.type === 'installment') {
          rows += '<div class="l-detail-row"><span class="k">期数</span><span class="v">' + (rec.periods || 0) + ' 期</span></div>'
            + '<div class="l-detail-row"><span class="k">月还款</span><span class="v">' + formatAmount(instMine && instMine.schedule && instMine.schedule[0] ? instMine.schedule[0].amount : (rec.total && rec.periods ? rec.total / rec.periods : 0)) + '</span></div>'
            + '<div class="l-detail-row"><span class="k">已还期数</span><span class="v">' + (rec.paidMonths || []).length + ' / ' + (rec.periods || 0) + '</span></div>'
            + '<div class="l-detail-row"><span class="k">剩余待还</span><span class="v">' + formatAmount(instMine && instMine.future ? instMine.future.totalFuture : 0) + '</span></div>';
        }
        var imgBlock = '';
        if (rec.image) {
          imgBlock = '<img class="l-detail-img" src="' + lUrl() + '/ledgerimg?f=' + encodeURIComponent(String(rec.image).split('/').pop()) + '" alt="">';
        }
        var addImgBtn = '';
        // 历史项可补图 / 已有图可换
        addImgBtn = '<div class="l-detail-btn" id="lDetailAddImg">' + (rec.image ? '🖼 换图' : '📷 补图') + '</div>';
        mask.innerHTML =
          '<div class="l-detail">'
          + '<div class="l-detail-head"><span class="l-detail-title">' + m.icon + ' ' + m.label + ' 详情</span><button class="l-detail-x" id="lDetailX">✕</button></div>'
          + rows
          + imgBlock
          + '<input type="file" id="lDetailImgFile" accept="image/*" style="display:none">'
          + '<div class="l-detail-actions">'
          + addImgBtn
          + '<div class="l-detail-btn" id="lDetailEdit">✏️ 修改</div>'
          + '</div>'
          + '</div>';
        document.body.appendChild(mask);
        mask.addEventListener('click', function(e) {
          if (e.target === mask) mask.remove();
        });
        document.getElementById('lDetailX').addEventListener('click', function() { mask.remove(); });
        document.getElementById('lDetailEdit').addEventListener('click', function() {
          mask.remove();
          editRecord(id);
        });
        var addImg = document.getElementById('lDetailAddImg');
        var imgFile = document.getElementById('lDetailImgFile');
        if (addImg && imgFile) {
          addImg.addEventListener('click', function() { imgFile.click(); });
          imgFile.addEventListener('change', function() {
            var f = imgFile.files && imgFile.files[0];
            if (!f) return;
            var reader = new FileReader();
            reader.onload = function() {
              var data = String(reader.result).split(',')[1];
              // 上传拿 file 后 PATCH 记录 image
              fetch(lUrl() + '/upload', {
                method: 'POST',
                headers: lHdr(),
                body: JSON.stringify({ type: 'ledger', tag: '记账', name: f.name, data: data })
              }).then(function(r) { return r.json(); }).then(function(j) {
                if (!j.ok || !j.file) { alert('图片上传失败'); return; }
                return fetch(lUrl() + '/ledger/records/' + encodeURIComponent(id), {
                  method: 'PATCH',
                  headers: lHdr(),
                  body: JSON.stringify({ image: j.file })
                }).then(function(r) { return r.json(); });
              }).then(function(j2) {
                if (j2 && j2.ok) {
                  loadResults();
                  loadRecent();
                  mask.remove();
                } else if (j2) {
                  alert('补图失败');
                }
              }).catch(function(e) { alert('网络错误：' + e.message); });
            };
            reader.readAsDataURL(f);
          });
        }
      })
      .catch(function(e) { alert('获取详情失败：' + e.message); });
  }

  // ── 加载汇总（仪表盘） ──
  function loadResults() {
    fetch(lUrl() + '/ledger/results', { headers: lHdr() })
      .then(function(r) { return r.json(); })
      .then(function(j) { _summaryData = j; renderDashboard(j); })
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
        + statCell('支出', c.expense || 0, 'l-expense');
    }
    // 上月可用余额（monthly 倒数第二行）
    var prevEl = document.getElementById('lPrevMonth');
    if (prevEl) {
      var monthly = j.monthly || [];
      var prev = monthly.length >= 2 ? monthly[monthly.length - 2] : null;
      if (prev) {
        prevEl.textContent = '上月可用余额：' + formatAmount(prev.available || 0) + ' ▾';
      } else {
        prevEl.textContent = '上月可用余额：—';
      }
    }
    // 分期还款详情
    var instSum = document.getElementById('lInstSummary');
    if (instSum) {
      var thisMonth = c.installmentUnpaid || 0;
      var nextMonth = 0;
      var remaining = 0;
      // 口径统一：以汇总的 asOf（而非 new Date()）派生的"当前月/下月"
      var asOfKey = (j.asOf || '').slice(0, 7);
      var nextDate = new Date(asOfKey + '-01');
      nextDate.setMonth(nextDate.getMonth() + 1);
      var nextM = nextDate.getFullYear() + '-' + String(nextDate.getMonth() + 1).padStart(2, '0');
      if (j.installments && j.installments.length) {
        for (var i = 0; i < j.installments.length; i++) {
          var inst = j.installments[i];
          if (inst.future) {
            remaining += inst.future.totalFuture || 0;
            var dueArr = inst.future.due || [];
            for (var k = 0; k < dueArr.length; k++) {
              if (dueArr[k].month === nextM) nextMonth += dueArr[k].amount;
            }
          }
        }
      }
      instSum.innerHTML =
        statCell('本月待还', thisMonth, 'l-installment')
        + statCell('下月待还', nextMonth, 'l-installment')
        + statCell('剩余待还', remaining, 'l-installment');
    }
  }

  function statCell(label, val, cls) {
    return '<div class="l-stat"><span class="ls-l">' + label + '</span><span class="ls-v ' + cls + '">'
      + formatAmount(val) + '</span></div>';
  }

  // ── 历史月份弹窗：月份/收入/支出/可用余额，点某月下钻该月记录 ──
  function showMonthHistory(monthly) {
    var mask = document.createElement('div');
    mask.className = 'l-mask';
    mask.innerHTML = '<div class="l-detail">'
      + '<div class="l-detail-head"><span class="l-detail-title">📅 历史月份</span><button class="l-detail-x" id="lMonthX">✕</button></div>'
      + '<div id="lMonthList"></div>'
      + '</div>';
    document.body.appendChild(mask);
    document.getElementById('lMonthX').addEventListener('click', function() { mask.remove(); });
    mask.addEventListener('click', function(e) { if (e.target === mask) mask.remove(); });

    var rows = monthly.slice().reverse().map(function(row) {
      var pos = (row.available || 0) >= 0;
      return '<div class="l-month-row" data-month="' + row.month + '">'
        + '<span class="k">' + row.month + '</span>'
        + '<span>收 ' + formatAmount(row.income || 0) + '</span>'
        + '<span>支 ' + formatAmount(row.expense || 0) + '</span>'
        + '<span style="text-align:right;color:' + (pos ? '#5ad676' : '#e85555') + '">' + formatAmount(row.available || 0) + '</span>'
        + '</div>';
    }).join('');
    var listEl = document.getElementById('lMonthList');
    listEl.innerHTML = rows || '<div class="l-empty">暂无月份数据</div>';

    // 点某月 → 下钻
    var rowsEl = listEl.querySelectorAll('.l-month-row');
    for (var i = 0; i < rowsEl.length; i++) {
      rowsEl[i].addEventListener('click', function() {
        var month = this.getAttribute('data-month');
        _monthDrill = month;
        _filterFrom = null;
        _filterTo = null;
        var fromEl = document.getElementById('lFrom');
        var toEl = document.getElementById('lTo');
        if (fromEl) fromEl.value = '';
        if (toEl) toEl.value = '';
        var title = document.getElementById('lRecentTitle');
        if (title) title.textContent = '📋 ' + month + ' 记录';
        // 关闭历史月份弹窗
        mask.remove();
        loadRecent();
      });
    }
  }

  // ── 钱包：总金额 + 每月结余折线图（负值向下/红色） ──
  function showWallet() {
    if (!_summaryData || !_summaryData.wallet) { alert('钱包数据不可用'); return; }
    var w = _summaryData.wallet;
    var mask = document.createElement('div');
    mask.className = 'l-mask';
    mask.innerHTML = '<div class="l-detail">'
      + '<div class="l-detail-head"><span class="l-detail-title">💰 钱包</span><button class="l-detail-x" id="lWalletX">✕</button></div>'
      + '<div class="l-wallet-total"><span class="ls-l">总金额</span>'
      + '<span class="l-wallet-amount ' + ((w.total || 0) >= 0 ? 'pos' : 'neg') + '" id="lWalletAmount">' + formatAmount(w.total || 0) + '</span></div>'
      + '<div class="l-wallet-chart-wrap"><canvas class="l-wallet-chart" id="lWalletChart" width="400" height="170"></canvas></div>'
      + '<div class="l-wallet-hint">每月结余转入钱包（正加 · 负减）</div>'
      + '</div>';
    document.body.appendChild(mask);
    document.getElementById('lWalletX').addEventListener('click', function() { mask.remove(); });
    mask.addEventListener('click', function(e) { if (e.target === mask) mask.remove(); });
    drawWalletChart(document.getElementById('lWalletChart'), w.months || []);
  }

  function drawWalletChart(canvas, months) {
    var ctx = canvas.getContext('2d');
    var W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#111827';
    ctx.fillRect(0, 0, W, H);
    if (!months || !months.length) {
      ctx.fillStyle = '#9aa';
      ctx.font = '12px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('暂无钱包记录', W / 2, H / 2);
      return;
    }
    var n = months.length;
    var baseY = H - 30;         // 基线（0 线）
    var chartH = H - 45;        // 可用绘图高度
    var maxAbs = 1;
    for (var i = 0; i < n; i++) {
      var av = months[i].available || 0;
      if (Math.abs(av) > maxAbs) maxAbs = Math.abs(av);
    }
    var slot = W / n;
    var barW = Math.max(4, slot * 0.6);
    // 基线
    ctx.strokeStyle = '#444';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, baseY + 0.5);
    ctx.lineTo(W, baseY + 0.5);
    ctx.stroke();
    // 柱子：正值向上（绿），负值向下（红）
    for (var j = 0; j < n; j++) {
      var v = months[j].available || 0;
      var h = Math.round(Math.abs(v) / maxAbs * (chartH / 2 - 6));
      if (h < 1) h = 1;
      var x = j * slot + (slot - barW) / 2;
      if (v >= 0) {
        ctx.fillStyle = '#5ad676';
        ctx.fillRect(x, baseY - h, barW, h);
      } else {
        ctx.fillStyle = '#e85555';
        ctx.fillRect(x, baseY, barW, h);
      }
    }
    // 月标签（最多标 7 个，均分取）
    ctx.fillStyle = '#9aa';
    ctx.font = '10px sans-serif';
    ctx.textAlign = 'center';
    var step = Math.ceil(n / 7);
    for (var k = 0; k < n; k += step) {
      var lab = String(months[k].month).slice(5) || '';
      ctx.fillText(lab, k * slot + slot / 2, H - 12);
    }
  }

  // ── 加载全部记录 ──
  function loadRecent() {
    var el = document.getElementById('lRecent');
    if (!el) return;
    var url = lUrl() + '/ledger/records';
    if (_monthDrill) url += '?month=' + encodeURIComponent(_monthDrill);
    fetch(url, { headers: lHdr() })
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
    // 日期筛选（下钻模式不过滤，服务端已按 month 过滤）
    var shown;
    if (_monthDrill) {
      shown = records;
    } else {
      shown = records.filter(function(r) {
        var d = r.date || '';
        if (_filterFrom && d < _filterFrom) return false;
        if (_filterTo && d > _filterTo) return false;
        return true;
      });
    }
    if (!shown.length) {
      el.innerHTML = '<div class="l-empty">该范围内没有记录</div>';
      return;
    }
    el.innerHTML = shown.map(function(r) { return cardHtml(r); }).join('');
    // 卡片点击 → 详情页；编辑/删除按钮不触发详情
    var cards = el.querySelectorAll('.l-card');
    for (var c = 0; c < cards.length; c++) {
      cards[c].addEventListener('click', function(e) {
        if (e.target.closest('.l-card-btn')) return;
        showLedgerDetail(this.getAttribute('data-id'));
      });
    }
    // 绑定编辑/删除按钮
    var editBtns = el.querySelectorAll('.l-card-btn.edit');
    var delBtns = el.querySelectorAll('.l-card-btn.danger');
    for (var i = 0; i < editBtns.length; i++) {
      editBtns[i].addEventListener('click', function() { editRecord(this.getAttribute('data-id')); });
    }
    for (var j = 0; j < delBtns.length; j++) {
      delBtns[j].addEventListener('click', function() { deleteRecord(this.getAttribute('data-id')); });
    }
  }

  function cardHtml(r) {
    var m = TYPE_META[r.type] || { icon: '⚪', label: r.type, cls: '' };
    var amount = r.amount;
    var meta = '';
    var extra = '';
    var detail = '';

    if (r.type === 'installment') {
      amount = r.total;
      var paid = (r.paidMonths || []).length;
      var pct = r.periods > 0 ? Math.min(100, Math.round(paid / r.periods * 100)) : 0;
      meta = (r.item || '') + ' · ' + paid + '/' + r.periods + '期';
      extra = '<div class="l-card-bar"><div class="l-card-bar-fill" style="width:' + pct + '%"></div></div>';
      // 从 _summaryData 中查找分期详情（口径统一为汇总 asOf，避免查看历史月份时同屏双口径）
      if (_summaryData && _summaryData.installments) {
        var inst = _summaryData.installments.find(function(x) { return x.id === r.id; });
        if (inst && inst.future) {
          var dueArr = inst.future.due || [];
          var thisMonthDue = 0, nextMonthDue = 0;
          var curKey = (_summaryData.asOf || '').slice(0, 7);
          var nextD = new Date(curKey + '-01');
          nextD.setMonth(nextD.getMonth() + 1);
          var nextMk = nextD.getFullYear() + '-' + String(nextD.getMonth() + 1).padStart(2, '0');
          for (var k = 0; k < dueArr.length; k++) {
            if (dueArr[k].month === curKey) thisMonthDue = dueArr[k].amount;
            if (dueArr[k].month === nextMk) nextMonthDue = dueArr[k].amount;
          }
          detail = '<div class="l-inst-detail">'
            + '本月待还：<span>' + formatAmount(thisMonthDue) + '</span> · '
            + '下月待还：<span>' + formatAmount(nextMonthDue) + '</span> · '
            + '剩余总量：<span>' + formatAmount(inst.future.totalFuture) + '</span>'
            + '</div>';
        }
      }
    } else if (r.type === 'purchase') {
      // 旧数据兼容（迁移后不应出现）
      meta = (r.item || '') + ' · ' + (r.category || '');
    } else {
      meta = (r.category || '') + ' · ' + (r.date || '').slice(5);
    }

    // 缩略图（记账图片，经 /ledgerimg 读取）
    var thumb = '';
    if (r.image) {
      thumb = '<img class="l-card-thumb" src="' + lUrl() + '/ledgerimg?f=' + encodeURIComponent(String(r.image).split('/').pop()) + '" alt="">';
    }
    // 日均（从汇总的 amortizations 按 id 查找）
    var daily = '';
    if (_summaryData && _summaryData.amortizations) {
      for (var ai = 0; ai < _summaryData.amortizations.length; ai++) {
        if (_summaryData.amortizations[ai].id === r.id && _summaryData.amortizations[ai].daily != null) {
          daily = '<div class="l-card-daily">日均 ' + formatAmount(_summaryData.amortizations[ai].daily) + '</div>';
          break;
        }
      }
    }

    return '<div class="l-card" data-id="' + r.id + '">'
      + '<div class="l-card-top">'
      + '<span class="l-card-icon">' + m.icon + '</span>'
      + '<span class="l-card-type">' + m.label + '</span>'
      + '<span class="l-card-amount ' + m.cls + '">' + formatAmount(amount || 0) + '</span>'
      + '</div>'
      + '<div class="l-card-meta">' + meta + '</div>'
      + thumb
      + extra
      + detail
      + daily
      + '<div class="l-card-actions">'
      + '<button class="l-card-btn edit" data-id="' + r.id + '">修改</button>'
      + '<button class="l-card-btn danger" data-id="' + r.id + '">删除</button>'
      + '</div>'
      + '</div>';
  }

  // 暴露给 app.js
  window.initLedgerTab = initLedgerTab;
  window.loadLedgerResults = loadResults;
}

// ── Node.js 导出（测试用） ──
if (typeof module !== 'undefined') module.exports = { buildRecord: buildRecord, formatAmount: formatAmount };
