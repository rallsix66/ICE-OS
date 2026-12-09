(() => {
  'use strict';

  function init() {
    const scenario = document.getElementById('scenario');
    const tabs = document.querySelectorAll('[data-view]');
    const panels = document.querySelectorAll('[data-panel]');
    const forms = [...document.querySelectorAll('[data-query-form]')];
    const callSource = '管理页试查';
    const routes = {
      rest: ['REST API', '按标准货号或页码查询商品的国内、海外和在途库存，以及授权可见的货值。'],
      mcp: ['MCP 工具', '通过 Streamable HTTP 连接 ICEOS，调用库存查询工具读取已授权的商品数据。'],
      calls: ['操作记录', '查看本演示中手动发起的接口调用。'],
      'call-detail': ['接口调用详情', '查看本次调用的查询参数、处理结果和请求编号。'],
    };
    const beijingTime = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', fractionalSecondDigits: 3, hourCycle: 'h23',
    });
    function formatTime(isoTime) {
      return beijingTime.format(new Date(isoTime)).replace(',', '.');
    }
    const storageKey = 'iceos-integration-demo-call-log-v1';
    let records = [];
    try {
      const stored = JSON.parse(sessionStorage.getItem(storageKey) || '[]');
      if (Array.isArray(stored)) records = stored;
    } catch { /* 禁用本地存储时，记录仍保留在当前页面。 */ }
    scenario.value = 'full';
    const item = {
      itemId: '24150400-9763-40a6-9a11-2f9871b81246',
      iceCode: 'DEMO001',
      nameCn: '保湿洁面乳（示例）',
    };
    const scopeNotes = {
      unconfigured: '示例接入尚未就绪，可读字段与仓库范围待核实。',
      full: '可读取三类库存的数量和货值。示例海外仓为曼谷一仓、河内一仓，物流市场为泰国、越南。',
      limited: '可读取商品基本资料及曼谷一仓的海外库存数量。当前范围仅用于本地演示。',
    };

    function showRoute() {
      const [, area, path, id] = location.hash.match(/^#(integrations|operations)(?:\/([^/]+))?(?:\/([^/]+))?$/) || [];
      const operations = area === 'operations';
      const view = operations ? (path === 'calls' && id ? 'call-detail' : 'calls')
        : (path === 'mcp' ? 'mcp' : 'rest');
      for (const tab of [...document.querySelectorAll('[data-primary]'), ...tabs]) {
        const selected = tab.dataset.primary ? tab.dataset.primary === (operations ? 'operations' : 'integrations')
          : tab.dataset.view === view;
        tab.classList.toggle('active', selected);
        if (selected) tab.setAttribute('aria-current', 'page');
        else tab.removeAttribute('aria-current');
      }
      for (const panel of panels) {
        const selected = panel.dataset.panel === view;
        panel.hidden = !selected;
        panel.classList.toggle('active', selected);
      }
      document.getElementById('integration-toolbar').hidden = operations;
      document.getElementById('operations-nav').hidden = !operations;
      const [title, description] = routes[view];
      document.getElementById('page-title').textContent = title;
      document.getElementById('page-description').textContent = description;
      const breadcrumb = operations
        ? '操作记录 › 接口调用' + (view === 'call-detail' ? ' › 调用详情' : '')
        : '接口管理 › ' + title;
      document.getElementById('breadcrumb-current').textContent = breadcrumb;
      document.title = title + ' · ICEOS 本地演示';
      if (view === 'call-detail') showRecord(id);
      window.scrollTo(0, 0);
    }

    function showPermissions() {
      const mode = scenario.value;
      for (const note of document.querySelectorAll('[data-scope-note]')) note.textContent = scopeNotes[mode];

      const full = mode === 'full';
      const rows = [
        ['商品库', 'iceCode, nameCn', true, null, '已发布的示例商品'],
        ['国内库存', 'domestic', full, full, full ? '聚水潭冻结快照（示例）' : '—'],
        ['海外库存', 'overseas', true, full, full ? '曼谷一仓、河内一仓（示例）' : '曼谷一仓（示例）'],
        ['物流在途', 'inTransit', full, full, full ? '泰国、越南（示例）' : '—'],
      ];
      const content = document.createDocumentFragment();
      for (const [name, field, quantity, value, scope] of rows) {
        const row = document.createElement('tr');
        content.append(row);
        row.insertCell().textContent = name;
        const code = document.createElement('code');
        code.textContent = field;
        row.insertCell().append(code);
        for (const allowed of [quantity, value]) {
          const cell = row.insertCell();
          if (allowed === null) {
            cell.textContent = '不适用';
            continue;
          }
          const badge = document.createElement('span');
          badge.className = 'permission-state';
          const state = mode === 'unconfigured' ? 'unknown' : allowed ? 'granted' : 'denied';
          badge.dataset.state = state;
          badge.textContent = { granted: '已授权', denied: '未授权', unknown: '待核实' }[state];
          cell.append(badge);
        }
        row.insertCell().textContent = mode === 'unconfigured' ? '待核实' : scope;
      }
      for (const body of document.querySelectorAll('[data-permission-body]')) body.replaceChildren(content.cloneNode(true));
    }

    function showResult(form) {
      const protocol = form.dataset.queryForm;
      const mode = scenario.value;
      const values = new FormData(form);
      const iceCode = String(values.get('iceCode') ?? '').trim();
      const page = String(values.get('page') ?? '').trim() || '1';
      const output = document.querySelector('[data-result="' + protocol + '"]');
      const label = document.querySelector('[data-result-status="' + protocol + '"]');
      const human = document.querySelector('[data-human-result="' + protocol + '"]');
      const receipt = document.querySelector('[data-receipt="' + protocol + '"]');
      const detailLink = document.querySelector('[data-result-link="' + protocol + '"]');
      const time = new Date();
      const id = 'REQ-' + crypto.randomUUID();
      let payload = null, result;
      let status;
      let state;
      let message;
      if (mode === 'unconfigured') {
        status = 'HTTP 503 · 接入未就绪';
        state = 'unavailable';
        result = { error: 'service_unavailable' };
        message = '接入未就绪，此次查询未取得库存数据。';
      } else if (iceCode.length > 50 || !/^[1-9]\d*$/.test(page) || Number(page) > 2147483647) {
        state = 'invalid';
        message = '请检查货号和页码，然后重试。';
        if (protocol === 'rest') {
          status = 'HTTP 400 · 查询参数有误';
          result = { error: 'invalid_query' };
        } else {
          status = 'MCP · 查询参数有误';
          result = { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: '查询参数有误' }] } };
        }
      } else {
        const full = mode === 'full';
        const match = iceCode === '' || iceCode === item.iceCode;
        const products = [];
        if (match && Number(page) === 1) {
          const overseas = {
            quantity: full ? 450 : 300, status: 'known', unit: '件',
            unitConflict: false, observedAt: '2026-12-07T01:00:00Z',
          };
          const product = { ...item, overseas };
          if (full) {
            Object.assign(overseas, { valueCny: '1350', valueStatus: 'known' });
            product.domestic = { quantity: 1200, status: 'known', valueCny: '3600', valueStatus: 'known', fileDates: ['2026-12-05'] };
            product.inTransit = { quantity: 80, status: 'known', valueCny: '232', valueStatus: 'known', observedAt: '2026-12-07T01:05:00Z' };
          }
          products.push(product);
        }
        payload = { page: Number(page), pageSize: 50, total: match ? 1 : 0, products };
        state = 'success';
        status = (protocol === 'rest' ? 'HTTP 200' : 'MCP 工具调用成功') + ' · 本页 ' + products.length + ' 个商品';
        message = match ? '本页没有商品，请查看第 1 页。' : '没有找到这个货号的商品。';
        result = protocol === 'rest' ? payload : {
          jsonrpc: '2.0', id,
          result: { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] },
        };
      }
      output.textContent = JSON.stringify(result, null, 2);
      label.textContent = status;
      label.dataset.state = state;
      human.replaceChildren();
      if (payload?.products.length) {
        const product = payload.products[0];
        const title = document.createElement('p');
        title.className = 'result-product';
        title.textContent = product.nameCn + ' · ' + product.iceCode;
        const stages = document.createElement('div');
        stages.className = 'result-stages';
        for (const [key, name] of [['domestic', '国内库存'], ['overseas', '海外库存'], ['inTransit', '物流在途']]) {
          const stage = product[key];
          if (!stage) continue;
          const card = document.createElement('div');
          card.className = 'result-stage';
          const stageTitle = document.createElement('strong');
          stageTitle.textContent = name;
          const qty = document.createElement('data');
          qty.value = String(stage.quantity);
          qty.textContent = stage.quantity.toLocaleString('zh-CN') + (stage.unit ? ' ' + stage.unit : '');
          card.append(stageTitle, qty);
          if (Object.hasOwn(stage, 'valueCny')) {
            const value = document.createElement('small');
            value.textContent = '货值 ¥' + Number(stage.valueCny).toLocaleString('zh-CN');
            card.append(value);
          }
          const sourceTime = document.createElement('small');
          sourceTime.className = 'source-time';
          sourceTime.textContent = key === 'domestic'
            ? '快照文件日期 ' + stage.fileDates.join('、')
            : (key === 'overseas' ? '库存观测 ' : '物流读取 ') + formatTime(stage.observedAt).slice(0, 16) + '（北京时间）';
          card.append(sourceTime);
          stages.append(card);
        }
        human.append(title, stages);
      } else human.textContent = message;

      // 日志只保存定位本次调用所需的元数据，库存与货值只在当前试查面板展示。
      const record = {
        id, time: time.toISOString(), source: callSource, protocol, method: protocol === 'rest' ? 'GET' : 'POST',
        endpoint: protocol === 'rest' ? '/api/integrations/crm/v1/product-inventory' : '/api/integrations/mcp',
        tool: protocol === 'mcp' ? 'get_product_inventory' : null, iceCode, page,
        result: status, state, matched: payload?.total ?? null, returned: payload?.products.length ?? null,
        elapsed: mode === 'unconfigured' ? 3 : protocol === 'rest' ? 28 : 46,
      };
      records.unshift(record);
      try { sessionStorage.setItem(storageKey, JSON.stringify(records)); }
      catch { /* 当前页面仍可查看刚生成的记录。 */ }
      receipt.textContent = '请求编号 ' + record.id + ' · 模拟耗时 ' + record.elapsed + ' ms';
      detailLink.href = '#operations/calls/' + record.id;
      detailLink.hidden = false;
      showRecords();
    }

    function showRecords() {
      const body = document.getElementById('calls-body');
      body.replaceChildren();
      for (const call of records) {
        const tr = body.insertRow();
        for (const value of [formatTime(call.time), call.source ?? callSource, call.protocol.toUpperCase(),
          (call.iceCode || '全部商品') + ' · 第 ' + call.page + ' 页', call.result]) {
          tr.insertCell().textContent = value;
        }
        const link = document.createElement('a');
        link.textContent = '查看详情';
        link.href = '#operations/calls/' + call.id;
        tr.insertCell().append(link);
      }
      document.getElementById('calls-count').textContent = records.length + ' 条';
      document.getElementById('calls-empty').hidden = records.length > 0;
    }

    function showRecord(id) {
      const call = records.find((record) => record.id === id);
      const title = document.getElementById('record-title');
      const list = document.getElementById('record-detail');
      const back = document.getElementById('return-query');
      list.replaceChildren();
      if (!call) {
        title.textContent = '当前标签页没有这条调用记录';
        back.href = '#operations/calls';
        back.textContent = '返回接口调用';
        return;
      }
      title.textContent = call.protocol.toUpperCase() + ' 调用';
      const fields = [
        ['查询货号', call.iceCode || '全部商品'], ['处理结果', call.result],
        ['调用时间（北京时间）', formatTime(call.time)], ['请求编号', call.id], ['调用来源', call.source ?? callSource],
        ['接入方式', call.protocol.toUpperCase()], ['请求方法', call.method], ['接口路径', call.endpoint],
        ...(call.tool ? [['工具名称', call.tool]] : []), ['页码', call.page], ['命中商品数', call.matched ?? '—'],
        ['本页返回数', call.returned ?? '—'], ['模拟耗时', call.elapsed + ' ms'],
      ];
      for (const [name, value] of fields) {
        const term = document.createElement('dt');
        term.textContent = name;
        const detail = document.createElement('dd');
        detail.textContent = value;
        list.append(term, detail);
      }
      back.href = '#integrations/' + call.protocol;
      back.textContent = '返回 ' + (call.protocol === 'rest' ? 'REST API' : 'MCP 工具') + ' 试查';
    }

    for (const form of forms) {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        showResult(form);
      });
    }
    function renderScenario() {
      showPermissions();
      for (const form of forms) {
        const protocol = form.dataset.queryForm;
        const label = document.querySelector('[data-result-status="' + protocol + '"]');
        label.textContent = '待试查';
        label.dataset.state = 'idle';
        document.querySelector('[data-result="' + protocol + '"]').textContent = '等待查询。';
        document.querySelector('[data-human-result="' + protocol + '"]').textContent = '输入货号并查询，或留空查看商品列表。';
        document.querySelector('[data-receipt="' + protocol + '"]').textContent = '';
        const link = document.querySelector('[data-result-link="' + protocol + '"]');
        link.hidden = true;
        link.removeAttribute('href');
      }
    }
    scenario.addEventListener('change', renderScenario);
    renderScenario();
    showRecords();
    window.addEventListener('hashchange', showRoute);
    showRoute();

    for (const button of document.querySelectorAll('[data-copy]')) {
      const message = document.createElement('span');
      message.className = 'copy-status';
      message.setAttribute('role', 'status');
      button.after(message);
      button.addEventListener('click', async () => {
        const source = document.getElementById(button.dataset.copy.replace(/^#/, ''));
        if (!source) return;
        let copied = false;
        try {
          await navigator.clipboard.writeText(source.textContent.trim());
          copied = true;
        } catch {
          // 本地文件或禁用 Clipboard API 的浏览器也可以通过选区复制。
          const selection = window.getSelection();
          if (selection) {
            const range = document.createRange();
            range.selectNodeContents(source);
            selection.removeAllRanges();
            selection.addRange(range);
            try {
              copied = document.execCommand('copy');
            } catch {
              // 浏览器也可能禁止脚本复制，此时保留选区供用户手动复制。
            }
            if (copied) selection.removeAllRanges();
          }
        }
        message.textContent = copied ? '已复制' : '请选中内容并使用系统复制快捷键';
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
