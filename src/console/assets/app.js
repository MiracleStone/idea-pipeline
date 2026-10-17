'use strict';

(() => {
  const root = document.getElementById('workflow-console');
  const token = location.hash.slice(1);
  const stateLabels = { pending: '等待启动', running: '进行中', completed: '已完成', failed: '失败', cancelled: '已取消', skipped: '已跳过', succeeded: '成功', planning: '正在规划', 'planning-failed': '规划失败', 'planning-cancelled': '规划已取消' };
  const state = { snapshot: null, selected: null, view: 'workspace', outputView: 'conversation', ref: null, attempts: [], autoLatest: true, generation: 0, loading: false };
  const caches = new Map();
  stateLabels['awaiting-approval'] = '等待用户批准';
  Object.assign(stateLabels, { ready: '可审阅', approved: '已批准', executing: '执行中' });
  let workflowSource = null, workflowDirty = false, workflowBusy = false, workflowObservedState = null, workflowSelectedFile = null;
  const picks = new Map(), graphNodes = new Map(), messageNodes = new Map(), eventNodes = new Map(), lanes = new Map();
  let streamController, reconnectTimer, pollTimer, stopped = false, denied = false;
  const get = id => document.getElementById(id);
  const toolView = window.WorkflowToolView;
  const text = (element, value) => { const next = value == null ? '' : String(value); if (element.textContent !== next) element.textContent = next; };
  const make = (tag, className, content) => { const element = document.createElement(tag); if (className) element.className = className; if (content != null) text(element, content); return element; };
  // Render public agent prose with DOM nodes; HTML and image syntax never execute.
  const markdownSources = new WeakMap();
  function markdownInline(parent, source, depth = 0) {
    if (depth > 20) { parent.append(document.createTextNode(source)); return; }
    let plain = '';
    const flush = () => { if (plain) { parent.append(document.createTextNode(plain)); plain = ''; } };
    for (let index = 0; index < source.length;) {
      const rest = source.slice(index);
      const escape = /^\\([\\`*_{}\[\]()#+\-.!>~|])/.exec(rest);
      if (escape) { plain += escape[1]; index += escape[0].length; continue; }
      const ticks = /^`+/.exec(rest);
      if (ticks) {
        const end = source.indexOf(ticks[0], index + ticks[0].length);
        if (end >= 0 && source[end - 1] !== '`' && source[end + ticks[0].length] !== '`') {
          flush(); let value = source.slice(index + ticks[0].length, end).replace(/\n/g, ' ');
          if (/^ .* $/.test(value) && /[^ ]/.test(value)) value = value.slice(1, -1);
          parent.append(make('code', '', value)); index = end + ticks[0].length; continue;
        }
        plain += ticks[0]; index += ticks[0].length; continue;
      }
      const link = /^(!?)\[([^\]\n]*)\]\(([^\s()]+)(?:\s+"[^"\n]*")?\)/.exec(rest);
      if (link) {
        let url;
        try { if (!link[1] && /^https?:\/\//i.test(link[3])) { const parsed = new URL(link[3]); if (!parsed.username && !parsed.password) url = parsed.href; } } catch { /* Invalid links stay literal. */ }
        if (url) { flush(); const anchor = make('a'); anchor.href = url; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; markdownInline(anchor, link[2], depth + 1); parent.append(anchor); }
        else plain += link[0];
        index += link[0].length; continue;
      }
      const delimiter = /^(\*\*\*|___|\*\*|__|~~|\*|_)/.exec(rest)?.[0];
      if (delimiter && !(delimiter.includes('_') && /[\p{L}\p{N}]/u.test(source[index - 1] || ''))) {
        const end = source.indexOf(delimiter, index + delimiter.length);
        const inside = end < 0 ? '' : source.slice(index + delimiter.length, end);
        if (inside && !/^\s|\s$/.test(inside) && !(delimiter.includes('_') && /[\p{L}\p{N}]/u.test(source[end + delimiter.length] || ''))) {
          flush(); const element = make(delimiter === '~~' ? 'del' : delimiter.length === 1 ? 'em' : 'strong');
          if (delimiter.length === 3) { const emphasis = make('em'); markdownInline(emphasis, inside, depth + 1); element.append(emphasis); }
          else markdownInline(element, inside, depth + 1);
          parent.append(element); index = end + delimiter.length; continue;
        }
      }
      plain += source[index++];
    }
    flush();
  }
  function markdownBlocks(parent, lines, depth = 0) {
    if (depth > 20) { parent.append(make('p', '', lines.join('\n'))); return; }
    const listMatch = line => /^( *)([-+*]|\d+[.)])\s+(.+)$/.exec(line);
    const startsBlock = line => /^\s*$|^ {0,3}(?:#{1,6}\s|>|`{3,}|~{3,})/.test(line) || listMatch(line);
    for (let index = 0; index < lines.length;) {
      const line = lines[index];
      if (!line.trim()) { index++; continue; }
      const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence) {
        const content = []; index++;
        const close = new RegExp(`^ {0,3}${fence[1][0]}{${fence[1].length},}\\s*$`);
        while (index < lines.length && !close.test(lines[index])) content.push(lines[index++]);
        if (index < lines.length) index++;
        const pre = make('pre'), code = make('code', '', content.join('\n'));
        const language = fence[2].trim().split(/\s/)[0]; if (/^[\w+-]{1,40}$/.test(language)) code.dataset.language = language;
        pre.append(code); parent.append(pre); continue;
      }
      const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) { const element = make(`h${heading[1].length}`); markdownInline(element, heading[2]); parent.append(element); index++; continue; }
      if (/^ {0,3}>/.test(line)) {
        const quoted = [];
        while (index < lines.length && /^ {0,3}>/.test(lines[index])) quoted.push(lines[index++].replace(/^ {0,3}> ?/, ''));
        const quote = make('blockquote'); markdownBlocks(quote, quoted, depth + 1); parent.append(quote); continue;
      }
      const first = listMatch(line);
      if (first) {
        const indent = first[1].length, ordered = /^\d/.test(first[2]), list = make(ordered ? 'ol' : 'ul');
        if (ordered && parseInt(first[2], 10) !== 1) list.start = parseInt(first[2], 10);
        while (index < lines.length) {
          const match = listMatch(lines[index]);
          if (!match || match[1].length !== indent || /^\d/.test(match[2]) !== ordered) break;
          const itemLines = [match[3]], contentIndent = match[1].length + match[2].length + 1; index++;
          while (index < lines.length) {
            const next = lines[index], nextMatch = listMatch(next), spaces = /^ */.exec(next)[0].length;
            if (nextMatch && nextMatch[1].length <= indent || next.trim() && spaces <= indent) break;
            if (!next.trim() && (index + 1 >= lines.length || /^ */.exec(lines[index + 1])[0].length <= indent)) break;
            itemLines.push(next.slice(Math.min(spaces, contentIndent))); index++;
          }
          const item = make('li'); markdownBlocks(item, itemLines, depth + 1); list.append(item);
        }
        parent.append(list); continue;
      }
      const paragraph = [line]; index++;
      while (index < lines.length && !startsBlock(lines[index])) paragraph.push(lines[index++]);
      const element = make('p'); markdownInline(element, paragraph.join('\n')); parent.append(element);
    }
  }
  function renderMarkdown(container, value) {
    const source = value == null ? '' : String(value);
    if (markdownSources.get(container) === source) return;
    markdownSources.set(container, source);
    const active = document.activeElement;
    const focusedHref = container.contains(active) && active?.tagName === 'A' ? active.href : null;
    const fragment = document.createDocumentFragment(); markdownBlocks(fragment, source.replace(/\r\n?/g, '\n').split('\n'));
    container.replaceChildren(fragment);
    if (focusedHref) Array.from(container.querySelectorAll('a')).find(anchor => anchor.href === focusedHref)?.focus({ preventScroll: true });
  }
  const json = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
  const compact = (value, maximum = 220) => { const valueText = json(value); return valueText.length > maximum ? `${valueText.slice(0, maximum)}…` : valueText; };
  const node = () => state.snapshot?.nodes.find(item => item.path === state.selected);
  const label = value => stateLabels[value] || value || '状态未知';
  const date = value => value ? new Date(value).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
  const cacheKey = (path, ref) => JSON.stringify([path, ref]);
  const selectedCache = () => caches.get(cacheKey(state.selected, state.ref));
  const isCurrent = (generation, path, ref) => !stopped && generation === state.generation && path === state.selected && ref === state.ref;

  function connection(message, kind = 'online') { text(get('connection'), message); get('connection').dataset.state = kind; }
  function outputStatus(message, error = false) { text(get('output-status'), message); get('output-status').classList.toggle('error', error); }
  const nearBottom = () => window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 100;
  function followLatest(cache) {
    if (selectedCache() !== cache || state.view !== 'workspace') return;
    cache.unseen = false; get('jump-latest').hidden = true;
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'auto' });
  }
  function stopStream() { clearTimeout(reconnectTimer); streamController?.abort(); streamController = null; }
  async function api(route, signal) {
    const response = await fetch(route, { headers: { Authorization: `Bearer ${token}` }, signal, redirect: 'error', credentials: 'omit', cache: 'no-store' });
    if (response.status === 401 || response.status === 403) {
      denied = true;
      connection('访问凭据无效或已失效。请从 CLI 重新打开控制台链接；已显示的记录保留。', 'denied');
      throw new Error('访问被拒绝');
    }
    if (!response.ok) throw new Error(`读取失败（HTTP ${response.status}）`);
    return response;
  }
  function query(route, fields) {
    const params = new URLSearchParams();
    Object.entries(fields).forEach(([key, value]) => { if (value != null) params.set(key, String(value)); });
    return `${route}?${params}`;
  }
  function showViews() {
    root.querySelectorAll('[data-view][role="tab"]').forEach(button => {
      const active = button.dataset.view === state.view;
      button.setAttribute('aria-selected', String(active));
      get(`panel-${button.dataset.view}`).hidden = !active;
    });
    root.querySelectorAll('[data-output-view]').forEach(button => button.setAttribute('aria-selected', String(button.dataset.outputView === state.outputView)));
    get('output-conversation').hidden = state.outputView !== 'conversation';
    get('output-trace').hidden = state.outputView !== 'trace';
    if (state.view === 'graph') requestAnimationFrame(drawEdges);
  }
  function renderWorkflowSource() {
    const select = get('workflow-file'), selected = workflowSource?.sources.find(source => source.name === select.value);
    const editor = get('workflow-yaml'), review = workflowSource?.review;
    editor.readOnly = !workflowSource?.canSave || selected?.name !== workflowSource.root;
    get('workflow-download').disabled = !selected || workflowBusy;
    get('workflow-save').disabled = editor.readOnly || !workflowDirty || workflowBusy;
    get('workflow-approval').hidden = !workflowSource?.canApprove;
    get('workflow-approve').disabled = !workflowSource?.canApprove || !get('workflow-consent').checked || workflowDirty || workflowBusy;
    text(get('workflow-source-meta'), selected ? `${selected.name}${review ? ` · 修订 ${review.revision} · ${label(review.state)}` : ''} · ${selected.hash}` : 'Workflow 尚未生成。');
    get('workflow-retrospective').hidden = !workflowSource?.retrospective;
    if (workflowSource?.retrospective) toolView.renderValue(get('workflow-retrospective-body'), workflowSource.retrospective);
  }
  async function loadWorkflowSource(discard = false) {
    if (workflowBusy || (workflowDirty && !discard)) return;
    workflowBusy = true; renderWorkflowSource();
    try {
      const previousRevision = workflowSource?.review?.revision, previousHash = workflowSource?.review?.sourceHash, consent = get('workflow-consent').checked;
      const response = await api('/api/workflow-source'); workflowSource = await response.json();
      workflowObservedState = state.snapshot?.runStatus;
      const select = get('workflow-file'), previous = select.value; select.replaceChildren();
      workflowSource.sources.forEach(source => { const option = make('option', '', source.name === 'next-revision' ? '优化后的下一版本' : source.name); option.value = source.name; select.append(option); });
      select.value = workflowSource.sources.some(source => source.name === previous) ? previous : workflowSource.root;
      workflowSelectedFile = select.value;
      get('workflow-yaml').value = workflowSource.sources.find(source => source.name === select.value)?.yaml || '';
      workflowDirty = false; get('workflow-consent').checked = consent && previousRevision === workflowSource.review?.revision && previousHash === workflowSource.review?.sourceHash;
      text(get('workflow-source-status'), workflowSource.canSave ? '修改后先验证并保存，再批准保存版本。' : '源文件已保留，可保存到本机文件后复用。');
    } catch (error) { text(get('workflow-source-status'), `读取源文件失败：${error.message}`); }
    finally { workflowBusy = false; renderWorkflowSource(); }
  }
  async function workflowAction(route, method, body) {
    workflowBusy = true; renderWorkflowSource();
    try {
      const response = await fetch(route, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', credentials: 'omit', cache: 'no-store' });
      const result = await response.json(); if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);
      workflowSource = result; workflowDirty = false; get('workflow-consent').checked = false;
      const select = get('workflow-file'); select.value = result.root;
      get('workflow-yaml').value = result.sources.find(source => source.name === result.root).yaml;
      text(get('workflow-source-status'), method === 'PUT' ? '修改已验证并保存。此保存版本尚未批准。' : '此版本已明确批准，执行器将使用保存的 Workflow。');
    } catch (error) { text(get('workflow-source-status'), `操作未完成：${error.message}`); }
    finally { workflowBusy = false; renderWorkflowSource(); }
  }
  function updateSelection() {
    root.querySelectorAll('[data-node]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.node === state.selected)));
  }
  function updateNodeHeader() {
    const current = node();
    text(get('node-title'), current?.title || current?.path || '选择任务');
    const selectedAttempt = state.attempts.find(attempt => attempt.ref === state.ref);
    const agent = selectedAttempt ? selectedAttempt.agent : current?.agent;
    const model = selectedAttempt ? selectedAttempt.model : current?.model;
    text(get('node-meta'), [agent, model, current?.path].filter(Boolean).join(' / '));
    const cache = selectedCache();
    const end = cache && [...cache.entries.values()].reverse().find(entry => ['task.completed', 'task.failed', 'task.cancelled'].includes(entry.event.type));
    const attemptState = end ? label(end.event.type.split('.')[1]) : cache?.ended ? '采集停止，记录不完整' : cache?.complete ? '输出已结束' : selectedAttempt ? '输出记录中' : null;
    text(get('node-state'), current ? `${label(current.state)}${current.error ? ` · ${current.error}` : ''}${selectedAttempt ? ` · 正在查看 attempt ${selectedAttempt.attempt}：${attemptState}` : ''}` : '');
    get('task-prompt').hidden = !current?.task;
    text(get('task-text'), current?.task);
    const select = get('attempt-select');
    const focus = document.activeElement === select;
    const old = new Map([...select.options].map(option => [option.value, option]));
    state.attempts.forEach(attempt => {
      let option = old.get(attempt.ref);
      if (!option) { option = make('option'); option.value = attempt.ref; select.append(option); }
      text(option, `attempt ${attempt.attempt} · ${date(attempt.openedAt)}`);
      old.delete(attempt.ref);
    });
    old.forEach(option => option.remove());
    if (state.ref) select.value = state.ref;
    get('attempt-label').hidden = !state.attempts.length;
    if (focus) select.focus({ preventScroll: true });
  }
  function createPick(current, graph = false) {
    const button = make('button', graph ? 'graph-node' : 'agent-pick'); button.type = 'button'; button.dataset.node = current.path;
    const dot = make('i', 'dot'); dot.setAttribute('aria-hidden', 'true');
    const content = make('span');
    content.append(make('strong'), make('small', 'pick-agent'), make('small', 'pick-state'));
    if (graph) { button.append(content); content.append(make('small', '', '打开 Agent 对话 →')); }
    else button.append(dot, content);
    return button;
  }
  function updatePick(button, current) {
    button.dataset.state = current.state;
    button.dataset.stage = current.type === 'planning' ? 'planning' : 'execution';
    const dot = button.querySelector('.dot'); if (dot) dot.dataset.state = current.state;
    text(button.querySelector('strong'), current.title || current.path);
    text(button.querySelector('.pick-agent'), [current.agent || current.capability || current.type, current.model].filter(Boolean).join(' · '));
    text(button.querySelector('.pick-state'), `${current.type === 'planning' ? '规划阶段 · ' : ''}${label(current.state)}${current.attempt ? ` · attempt ${current.attempt}` : ''}`);
  }
  function reconcileNodes() {
    const currentNodes = state.snapshot.nodes;
    const present = new Set(currentNodes.map(item => item.path));
    for (const map of [picks, graphNodes, lanes]) for (const [key, element] of map) if (!present.has(key)) { element.remove(); map.delete(key); }
    const depths = new Map(), byPath = new Map(currentNodes.map(item => [item.path, item]));
    function depth(path, visited = new Set()) {
      if (depths.has(path)) return depths.get(path);
      if (visited.has(path)) return 0;
      visited.add(path);
      const dependencies = byPath.get(path)?.dependencies || [];
      const value = Math.min(8, dependencies.length ? 1 + Math.max(...dependencies.filter(id => byPath.has(id)).map(id => depth(id, new Set(visited))), -1) : 0);
      depths.set(path, value); return value;
    }
    const rows = new Map();
    currentNodes.forEach(current => {
      if (!picks.has(current.path)) { const button = createPick(current); picks.set(current.path, button); get('agents').append(button); }
      updatePick(picks.get(current.path), current);
      if (!graphNodes.has(current.path)) { const button = createPick(current, true); graphNodes.set(current.path, button); get('graph-nodes').append(button); }
      const button = graphNodes.get(current.path); updatePick(button, current);
      const column = depth(current.path), row = (rows.get(column) || 0) + 1;
      if (current.type !== 'planning') rows.set(column, row);
      const hasPlanner = currentNodes.some(item => item.type === 'planning');
      button.style.gridColumn = current.type === 'planning' ? '1 / -1' : String(column + 1);
      button.style.gridRow = current.type === 'planning' ? '1' : String(row + (hasPlanner ? 1 : 0));
    });
    get('graph-nodes').style.setProperty('--graph-columns', String(Math.max(0, ...depths.values()) + 1));
    get('graph-empty').hidden = currentNodes.length > 0;
    updateSelection();
    if (state.view === 'graph') requestAnimationFrame(drawEdges);
  }
  function drawEdges() {
    if (!state.snapshot || state.view !== 'graph') return;
    const bounds = get('graph').getBoundingClientRect(), svg = get('graph-edges');
    if (!bounds.width || !bounds.height) return;
    svg.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);
    const paths = [];
    state.snapshot.nodes.forEach(current => current.dependencies.forEach(parent => {
      const start = graphNodes.get(parent), end = graphNodes.get(current.path); if (!start || !end) return;
      const a = start.getBoundingClientRect(), b = end.getBoundingClientRect();
      const y1 = a.top + a.height / 2 - bounds.top, y2 = b.top + b.height / 2 - bounds.top;
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      let d;
      if (bounds.width < 480) d = `M ${a.left - bounds.left} ${y1} H 8 V ${y2} H ${b.left - bounds.left}`;
      else { const x1 = a.right - bounds.left, x2 = b.left - bounds.left, mid = (x1 + x2) / 2; d = `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`; }
      path.setAttribute('d', d); path.setAttribute('fill', 'none'); path.setAttribute('stroke', 'var(--line)'); path.setAttribute('stroke-width', '1'); paths.push(path);
    }));
    svg.replaceChildren(...paths);
  }
  function renderTimeline() {
    const currentNodes = state.snapshot.nodes;
    const started = currentNodes.filter(item => item.startedAt).map(item => item.startedAt);
    const origin = started.length ? Math.min(...started) : Date.now();
    const end = Math.max(origin + 1, ...currentNodes.map(item => item.finishedAt || (item.state === 'running' ? Date.now() : item.startedAt || origin)));
    currentNodes.forEach(current => {
      let lane = lanes.get(current.path);
      if (!lane) {
        lane = make('div', 'lane');
        const button = make('button', 'lane-label'); button.type = 'button'; button.dataset.node = current.path; button.append(make('span'), make('small'));
        const content = make('div'); const range = make('div', 'lane-range'); range.append(make('span', 'lane-bar')); content.append(range, make('span', 'lane-meta'));
        lane.append(button, content); get('timeline').append(lane); lanes.set(current.path, lane);
      }
      text(lane.querySelector('.lane-label span'), current.title || current.path);
      text(lane.querySelector('.lane-label small'), label(current.state));
      const range = lane.querySelector('.lane-range'), bar = lane.querySelector('.lane-bar');
      range.hidden = !current.startedAt;
      if (current.startedAt) {
        bar.dataset.state = current.state;
        const left = Math.min(100, Math.max(0, (current.startedAt - origin) / (end - origin) * 100));
        bar.style.left = `${left}%`;
        bar.style.width = `${Math.min(100 - left, Math.max(.5, ((current.finishedAt || (current.state === 'running' ? Date.now() : current.startedAt)) - current.startedAt) / (end - origin) * 100))}%`;
      }
      text(lane.querySelector('.lane-meta'), current.startedAt ? `${date(current.startedAt)} → ${current.finishedAt ? date(current.finishedAt) : current.state === 'running' ? '进行中' : '未记录结束时刻'}` : '尚未记录启动时刻');
    });
    state.snapshot.events.forEach(event => {
      const key = String(event.sequence);
      if (eventNodes.has(key)) return;
      const detail = make('details', 'trace-entry'); detail.append(make('summary', '', `${date(event.at)} · #${event.sequence} · ${event.nodePath || '运行'} · ${event.type}`), make('pre', '', json(event)));
      eventNodes.set(key, detail); get('lifecycle-events').append(detail);
    });
  }
  function renderMessages() {
    state.snapshot.messages.forEach(message => {
      if (messageNodes.has(message.sequence)) return;
      const article = make('article', 'message'), head = make('div', 'message-head');
      head.append(make('span', '', `${date(message.at)} · #${message.sequence}`));
      [message.from, message.to].forEach((path, index) => {
        if (index) head.append(make('span', '', '→'));
        const current = state.snapshot.nodes.find(item => item.path === path);
        const button = make('button', '', current?.title || path); button.type = 'button'; button.dataset.node = path; button.disabled = !current; head.append(button);
      });
      if (message.type) head.append(make('span', '', message.type));
      article.append(head, make('p', '', message.body)); get('messages').append(article); messageNodes.set(message.sequence, article);
    });
    get('messages-empty').hidden = messageNodes.size > 0;
  }
  function showEmpty(reason) {
    const message = reason === 'not-started' ? '尚无输出。任务尚未启动。' : reason === 'not-recorded' ? '此任务没有保存 Agent 输出。可在时间线查看真实生命周期事件。' : reason || '正在读取任务输出…';
    text(get('conversation-empty'), message); text(get('trace-empty'), message);
    get('conversation-empty').hidden = false; get('trace-empty').hidden = false;
  }
  function renderNodeLifecycle() {
    if (state.ref || !state.snapshot) return;
    let holder = get('trace-list').querySelector('.node-lifecycle');
    if (!holder) { holder = make('div', 'node-lifecycle'); get('trace-list').append(holder); }
    const existing = new Map([...holder.children].map(detail => [detail.dataset.lifecycle, detail]));
    const events = state.snapshot.events.filter(event => event.nodePath === state.selected);
    events.forEach(event => {
      if (existing.has(String(event.sequence))) return;
      const detail = make('details', 'trace-entry'); detail.dataset.lifecycle = String(event.sequence);
      detail.append(make('summary', '', `${date(event.at)} · 生命周期 #${event.sequence} · ${event.type}`), make('pre', 'raw-event', json(event))); holder.append(detail);
    });
    let result = holder.querySelector('[data-node-result]');
    const current = node();
    get('raw-trace').open = true;
    if (current && Object.hasOwn(current, 'output')) {
      if (!result) { result = make('details', 'trace-entry'); result.dataset.nodeResult = 'true'; result.append(make('summary', '', '任务结果 · 运行记录'), make('pre')); holder.append(result); }
      text(result.querySelector('pre'), json(current.output));
    }
    text(get('trace-count'), `${events.length} 条节点生命周期事件${result ? ' · 包含运行结果' : ''} · 未保存完整 Agent 输出`);
  }
  function cacheFor(path, ref) {
    const key = cacheKey(path, ref);
    if (!caches.has(key)) caches.set(key, { path, ref, entries: new Map(), items: new Map(), traceElements: new Map(), toolTraceElements: new Map(), readableElements: new Map(), conversationElements: new Map(), cursor: 0, complete: false, ended: false, unseen: false });
    return caches.get(key);
  }
  function mergeOutput(cache, page) {
    if (!page || page.identity.nodePath !== cache.path) return;
    page.entries.forEach(entry => { if (!cache.entries.has(entry.sequence)) cache.entries.set(entry.sequence, entry); });
    cache.cursor = Math.max(cache.cursor, page.nextSequence);
    cache.complete = page.complete && !page.hasMore;
  }
  function createConversationEntry(item) {
    const entry = make(item.kind === 'thinking' ? 'details' : 'article', `conversation-entry ${item.kind === 'thinking' ? 'thinking' : ''}`); entry.dataset.item = item.id; entry.dataset.kind = item.kind;
    if (item.kind === 'thinking') entry.append(make('summary', '', '公开思考摘要'), make('div', 'item-text markdown-body'));
    else if (item.kind === 'tool') {
      const button = make('button', 'tool-compact'); button.type = 'button'; button.dataset.itemTrace = item.id;
      const head = make('span', 'tool-head'); head.append(make('span', 'tool-target'), make('span', 'tool-state'));
      const command = make('span', 'tool-preview'); command.append(make('span', 'tool-field-label', '命令'), make('code'));
      const result = make('span', 'tool-result'); result.append(make('span', 'tool-field-label', '结果'), make('span', 'tool-result-text'));
      button.append(head, command, result); entry.append(button);
    } else entry.append(make('span', 'speaker', item.kind === 'status' ? '运行状态' : node()?.agent || 'Agent'), make('div', `item-text${item.kind === 'status' ? '' : ' markdown-body'}`));
    return entry;
  }
  function updateConversationEntry(entry, item) {
    if (item.kind === 'tool') {
      const info = toolView.describe(item), action = info.title;
      text(entry.querySelector('.tool-target'), action);
      text(entry.querySelector('.tool-state'), `${label(item.status)} · 轨迹 →`);
      const preview = entry.querySelector('.tool-preview'); preview.hidden = !info.commandPreview;
      text(preview.querySelector('code'), info.commandPreview);
      text(entry.querySelector('.tool-result-text'), info.summary);
      entry.querySelector('.tool-compact').setAttribute('aria-label', `${action}，${label(item.status)}，查看完整轨迹`);
    } else {
      if (item.kind === 'status') text(entry.querySelector('.item-text'), item.text);
      else renderMarkdown(entry.querySelector('.item-text'), item.text);
      if (item.kind === 'thinking') text(entry.querySelector('summary'), `公开思考摘要${item.text ? ` · ${compact(item.text, 100)}` : ''}`);
    }
    entry.dataset.status = item.status || '';
  }
  function createToolTrace(item) {
    const detail = make('details', 'tool-trace'); detail.dataset.tool = item.id;
    const summary = make('summary'); summary.append(make('span', 'tool-trace-title'), make('span', 'tool-trace-state'));
    const body = make('div', 'tool-trace-body'); body.append(make('p', 'tool-trace-meta'));
    for (const [key, heading] of [['command', '执行命令'], ['parameters', '参数'], ['output', '输出']]) {
      const section = make('section', 'tool-section'); section.dataset.section = key;
      section.append(make('h3', '', heading), make('div', 'tool-value')); body.append(section);
    }
    const launcher = make('details', 'tool-launcher'); launcher.append(make('summary', '', '完整启动命令'), make('div', 'tool-launcher-value'));
    body.querySelector('[data-section="command"]').append(launcher);
    detail.append(summary, body); return detail;
  }
  function updateToolTrace(detail, item, cache) {
    const info = toolView.describe(item);
    text(detail.querySelector('.tool-trace-title'), info.title);
    text(detail.querySelector('.tool-trace-state'), label(item.status)); detail.dataset.status = item.status || '';
    const entries = (item.traceSequences || []).map(sequence => cache.entries.get(sequence)).filter(Boolean);
    const at = entry => entry.event.capturedAt ?? entry.time;
    const timing = entries.length ? `${date(at(entries[0]))}${entries.length > 1 ? ` → ${date(at(entries.at(-1)))}` : ''}` : '';
    text(detail.querySelector('.tool-trace-meta'), [timing, info.exitCode != null ? `退出码 ${info.exitCode}` : '', `${entries.length} 条关联原始记录`].filter(Boolean).join(' · '));
    let parameters = info.parameters;
    if (parameters && typeof parameters === 'object' && !Array.isArray(parameters) && info.command) {
      parameters = Object.fromEntries(Object.entries(parameters).filter(([key]) => !['command', 'cmd'].includes(key)));
      if (!Object.keys(parameters).length) parameters = undefined;
    } else if (parameters === info.command) parameters = undefined;
    for (const [key, value] of [['command', info.commandText || info.command], ['parameters', parameters], ['output', info.output]]) {
      const section = detail.querySelector(`[data-section="${key}"]`);
      section.hidden = key !== 'output' && value === undefined;
      toolView.renderValue(section.querySelector('.tool-value'), value);
    }
    const launcher = detail.querySelector('.tool-launcher'); launcher.hidden = !info.command || info.command === info.commandText;
    toolView.renderValue(launcher.querySelector('.tool-launcher-value'), info.command);
  }
  function readableEvent(entry) {
    const event = entry.event;
    const names = { 'transport.stderr': '诊断输出', 'agent.result': 'Agent 执行结果', 'task.report': '任务报告', 'task.failed': '任务失败', 'task.cancelled': '任务已取消', 'task.completed': '任务完成' };
    if (names[event.type]) return { title: names[event.type], value: event.text ?? event.result ?? event.report ?? event.error ?? event.summary ?? event };
    if (event.type === 'agent.log' && typeof event.text === 'string' && !/^\[[^\]]+\]\s*[\[{]/.test(event.text)) return { title: '运行日志', value: event.text };
    return null;
  }
  function createTraceEntry(entry, cache) {
    const detail = make('details', 'trace-entry'); detail.dataset.sequence = String(entry.sequence);
    const summary = make('summary'); summary.append(make('span', 'trace-meta', `${date(entry.time)} · #${entry.sequence}`), make('span', '', entry.event.type));
    detail.append(summary);
    if (typeof entry.event.text === 'string') detail.append(make('p', 'muted', '输出原文'), make('pre', 'raw-text', entry.event.text));
    detail.append(make('p', 'muted', '完整事件'), make('pre', 'raw-event', json(entry.event)));
    if (entry.event.type === 'artifact.changes' && Array.isArray(entry.event.files)) entry.event.files.forEach(file => {
      if (typeof file.path !== 'string') return;
      const artifact = make('details', 'artifact'); artifact.dataset.artifact = file.path;
      artifact.append(make('summary', '', `${file.path} · ${file.action || '产物'}`), make('p', 'muted artifact-state', '展开读取记录中的文件内容'), make('pre', 'artifact-content'));
      artifact.addEventListener('toggle', () => { if (artifact.open && !artifact.dataset.loaded) readArtifact(cache, artifact); });
      detail.append(artifact);
    });
    return detail;
  }
  async function readArtifact(cache, artifact) {
    if (artifact.dataset.loaded) return;
    artifact.dataset.loaded = 'loading'; text(artifact.querySelector('.artifact-state'), '正在读取已记录产物…');
    try {
      const response = await api(query('/api/node-artifact', { node: cache.path, ref: cache.ref, path: artifact.dataset.artifact }));
      const file = await response.json();
      text(artifact.querySelector('.artifact-state'), file.action === 'deleted' ? '文件已删除，没有内容。' : `${file.encoding === 'base64' ? '二进制内容（Base64）' : 'UTF-8 内容'}${file.size != null ? ` · ${file.size} 字节` : ''}`);
      text(artifact.querySelector('.artifact-content'), file.content || ''); artifact.dataset.loaded = 'true';
    } catch (error) { delete artifact.dataset.loaded; text(artifact.querySelector('.artifact-state'), `无法读取产物：${error.message}`); }
  }
  function syncOutput(cache) {
    if (cache.path !== state.selected || cache.ref !== state.ref) return;
    const conversation = get('conversation-list'), trace = get('trace-list'), tools = get('trace-tools'), readable = get('trace-readable');
    for (const item of cache.items.values()) {
      let entry = cache.conversationElements.get(item.id);
      if (!entry) { entry = createConversationEntry(item); cache.conversationElements.set(item.id, entry); }
      updateConversationEntry(entry, item); if (entry.parentElement !== conversation) conversation.append(entry);
      if (item.kind === 'tool') {
        let detail = cache.toolTraceElements.get(item.id);
        if (!detail) { detail = createToolTrace(item); cache.toolTraceElements.set(item.id, detail); }
        updateToolTrace(detail, item, cache); if (detail.parentElement !== tools) tools.append(detail);
      }
    }
    for (const entry of cache.entries.values()) {
      let element = cache.traceElements.get(entry.sequence);
      if (!element) { element = createTraceEntry(entry, cache); cache.traceElements.set(entry.sequence, element); }
      if (element.parentElement !== trace) trace.append(element);
      const decoded = readableEvent(entry);
      if (decoded && !cache.readableElements.has(entry.sequence)) {
        const log = make('details', 'readable-event');
        log.append(make('summary', '', `${date(entry.event.capturedAt ?? entry.time)} · ${decoded.title}`), make('div', 'readable-value'));
        toolView.renderValue(log.querySelector('.readable-value'), decoded.value);
        cache.readableElements.set(entry.sequence, log);
      }
      const log = cache.readableElements.get(entry.sequence); if (log && log.parentElement !== readable) readable.append(log);
    }
    get('conversation-empty').hidden = cache.items.size > 0;
    if (!cache.items.size) text(get('conversation-empty'), cache.ended ? '未采集到结构化 Agent 对话。输出采集已停止，原始记录保留在轨迹中。' : cache.complete ? '没有可展示的结构化 Agent 对话。原始输出保留在轨迹中。' : '等待 Agent 公开输出；原始运行事件可在轨迹中查看。');
    get('trace-empty').hidden = cache.entries.size > 0;
    text(get('trace-count'), `${cache.toolTraceElements.size} 次工具调用 · ${cache.readableElements.size} 条运行记录 · ${cache.entries.size} 条原始事件`);
    get('jump-latest').hidden = !cache.unseen;
    updateNodeHeader();
  }
  async function loadNode(path, ref = null) {
    stopStream();
    const generation = ++state.generation;
    state.loading = true;
    state.ref = ref;
    const controller = new AbortController(); streamController = controller;
    get('conversation-list').replaceChildren(); get('trace-tools').replaceChildren(); get('trace-readable').replaceChildren(); get('trace-list').replaceChildren(); get('raw-trace').open = false; text(get('trace-count'), ''); get('jump-latest').hidden = true;
    const cached = ref && caches.get(cacheKey(path, ref));
    if (cached) syncOutput(cached); else showEmpty();
    updateNodeHeader(); outputStatus('正在读取任务记录…');
    try {
      const response = await api(query('/api/node-output', { node: path, ref, after: 0, limit: 1000 }), controller.signal);
      const result = await response.json();
      if (generation !== state.generation || path !== state.selected || stopped) return;
      state.attempts = result.attempts || [];
      if (!result.output) {
        state.ref = null; updateNodeHeader(); showEmpty(node()?.state === 'pending' ? 'not-started' : result.unavailable);
        renderNodeLifecycle();
        outputStatus(''); return;
      }
      const attempt = state.attempts.find(item => item.ref === ref) || state.attempts.find(item => item.attempt === result.output.identity.attempt) || state.attempts.at(-1);
      if (!attempt) throw new Error('输出缺少匹配的执行尝试');
      state.ref = attempt.ref;
      const cache = cacheFor(path, attempt.ref); cache.ended = false; mergeOutput(cache, result.output); syncOutput(cache); updateNodeHeader();
      // Even a completed invocation needs one stream snapshot for normalized conversation.
      streamOutput(path, attempt.ref, generation);
    } catch (error) {
      if (generation !== state.generation || controller.signal.aborted) return;
      outputStatus(`${error.message}；已显示的内容保留。`, true);
      if (!denied) reconnectTimer = setTimeout(() => { if (generation === state.generation) loadNode(path, ref); }, 1500);
    } finally { if (generation === state.generation) state.loading = false; }
  }
  function applyPacket(packet, cache) {
    if (packet.type === 'error') throw new Error(typeof packet.error === 'string' ? packet.error.slice(0, 240) : '输出流暂时不可用');
    if (packet.type === 'stream-ended' && packet.nodePath === cache.path && packet.ref === cache.ref) {
      cache.ended = true;
      cache.complete = false;
      syncOutput(cache);
      outputStatus('输出采集已停止，记录不完整。已采集内容保留；可重新选择此任务或尝试以再次读取。', true);
      return;
    }
    if (packet.type !== 'output' || packet.nodePath !== cache.path || packet.ref !== cache.ref) return;
    const atBottom = nearBottom();
    let changed = packet.output?.nextSequence > cache.cursor;
    mergeOutput(cache, packet.output);
    (packet.conversation || []).forEach(item => {
      if (typeof item.id !== 'string') return;
      const previous = cache.items.get(item.id);
      if (!previous || (item.updatedSequence ?? item.sequence) > (previous.updatedSequence ?? previous.sequence)) changed = true;
      if (!previous || (item.updatedSequence ?? item.sequence) >= (previous.updatedSequence ?? previous.sequence)) cache.items.set(item.id, item);
    });
    syncOutput(cache);
    outputStatus(cache.complete ? '此尝试的输出已结束。' : '正在接收 Agent 输出…');
    if (changed && state.view === 'workspace') {
      if (atBottom) requestAnimationFrame(() => followLatest(cache));
      else { cache.unseen = true; get('jump-latest').hidden = false; }
    }
  }
  async function streamOutput(path, ref, generation) {
    if (!isCurrent(generation, path, ref) || denied) return;
    const cache = cacheFor(path, ref), controller = new AbortController(); streamController = controller;
    try {
      const response = await api(query('/api/stream', { node: path, ref, after: cache.cursor }), controller.signal);
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let buffer = '';
      const parseLines = () => {
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
          if (line && isCurrent(generation, path, ref)) applyPacket(JSON.parse(line), cache);
        }
      };
      try {
        while (isCurrent(generation, path, ref)) {
          const chunk = await reader.read(); if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true }); parseLines();
        }
        buffer += decoder.decode(); parseLines();
        if (buffer.trim() && isCurrent(generation, path, ref)) applyPacket(JSON.parse(buffer), cache);
      } finally { if (!cache.complete) await reader.cancel().catch(() => {}); reader.releaseLock(); }
      if (isCurrent(generation, path, ref) && !cache.complete && !cache.ended && !denied) {
        outputStatus('输出连接已断开，正在从已读取位置恢复…');
        reconnectTimer = setTimeout(() => streamOutput(path, ref, generation), 1000);
      }
    } catch (error) {
      if (!isCurrent(generation, path, ref) || controller.signal.aborted) return;
      outputStatus(`${error.message}；正在从已读取位置重连。`, true);
      if (!denied && !cache.ended) reconnectTimer = setTimeout(() => streamOutput(path, ref, generation), 1500);
    }
  }
  function selectNode(path) {
    if (!state.snapshot?.nodes.some(current => current.path === path)) return;
    state.selected = path; state.autoLatest = true; state.attempts = []; state.ref = null;
    state.view = 'workspace'; state.outputView = 'conversation';
    updateSelection(); showViews(); loadNode(path);
  }
  async function poll() {
    if (stopped || denied) return;
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await api('/api/run', controller.signal), snapshot = await response.json();
      if (stopped) return;
      const previous = node();
      state.snapshot = snapshot;
      text(get('run-title'), snapshot.title || snapshot.runId);
      document.title = `${snapshot.title || snapshot.runId} · Workflow`;
      const workers = snapshot.nodes.filter(current => current.type !== 'planning');
      const awaitingPlan = snapshot.kind === 'goal' && !snapshot.rootWorkflow;
      text(get('run-identity'), `${snapshot.runId} · ${snapshot.rootWorkflow || (awaitingPlan ? '目标规划' : snapshot.kind)}`);
      text(get('run-progress'), awaitingPlan ? 'Workflow 尚未生成并验证' : `已完成 ${workers.filter(current => current.state === 'completed').length} / ${workers.length} 个任务`);
      text(get('run-status'), label(snapshot.runStatus)); text(get('footer-identity'), `${snapshot.runId} · ${workers.length} 个执行任务`);
      get('workflow-gate').hidden = snapshot.runStatus !== 'awaiting-approval';
      if (state.view === 'source' && !workflowDirty && (workflowSource?.planHash !== snapshot.planId || workflowObservedState !== snapshot.runStatus || workflowSource?.retrospective?.runHash !== snapshot.retrospectiveHash)) loadWorkflowSource();
      get('planning-notice').hidden = !snapshot.nodes.some(current => current.type === 'planning');
      const planningStopped = snapshot.runStatus === 'planning-failed' || snapshot.runStatus === 'planning-cancelled';
      text(get('planning-notice'), awaitingPlan ? `${label(snapshot.runStatus)}：${planningStopped ? '尚无可执行任务图；失败或取消详情保留在规划记录中。' : '规划 Agent 正在拆解目标并撰写 Workflow；通过验证后将在依赖图中显示执行任务。'} 下方可查看其实际输出与轨迹。` : '规划记录保留在工作区中；依赖图中的执行任务来自已验证的 Workflow。');
      connection('已连接本机控制台 · 每秒同步运行状态');
      reconcileNodes(); renderTimeline(); renderMessages();
      if (!state.selected || !node()) {
        const first = snapshot.nodes.find(current => current.state === 'running') || snapshot.nodes[0];
        if (first) selectNode(first.path); else { state.selected = null; updateNodeHeader(); showEmpty('尚无任务计划。'); }
      } else {
        updateNodeHeader();
        if (!state.ref && !state.loading) renderNodeLifecycle();
        const current = node();
        if (!state.loading && state.autoLatest && previous && (previous.attempt !== current.attempt || (!state.ref && (previous.state !== current.state || (state.snapshot.kind === 'goal' && current.state === 'running' && current.attempt > 0))))) loadNode(current.path);
      }
    } catch (error) { if (!denied) connection(`运行状态暂时无法读取：${error.message}。保留上次记录，稍后重试。`, 'offline'); }
    finally { clearTimeout(timeout); if (!stopped && !denied) pollTimer = setTimeout(poll, 1000); }
  }
  root.addEventListener('click', event => {
    const button = event.target.closest('button'); if (!button || !root.contains(button)) return;
    if (button.dataset.node) { selectNode(button.dataset.node); return; }
    if (button.dataset.view) { state.view = button.dataset.view; showViews(); if (state.view === 'source') loadWorkflowSource(); return; }
    if (button.dataset.outputView) { state.outputView = button.dataset.outputView; showViews(); return; }
    if (button.dataset.itemTrace) {
      const item = selectedCache()?.items.get(button.dataset.itemTrace); if (!item) return;
      state.outputView = 'trace'; showViews();
      const cache = selectedCache();
      const tool = cache.toolTraceElements.get(item.id);
      if (tool) { tool.open = true; tool.scrollIntoView({ block: 'nearest' }); tool.querySelector('summary').focus({ preventScroll: true }); return; }
      get('raw-trace').open = true;
      (item.traceSequences || []).forEach(sequence => { const detail = cache.traceElements.get(sequence); if (detail) detail.open = true; });
      const first = (item.traceSequences || []).map(sequence => cache.traceElements.get(sequence)).find(Boolean);
      if (first) { first.scrollIntoView({ block: 'nearest' }); first.querySelector('summary').focus({ preventScroll: true }); }
    }
  });
  get('workflow-yaml').addEventListener('input', () => { workflowDirty = true; get('workflow-consent').checked = false; renderWorkflowSource(); text(get('workflow-source-status'), '有未保存修改。验证并保存后，才能批准该版本。'); });
  get('workflow-consent').addEventListener('change', renderWorkflowSource);
  get('workflow-file').addEventListener('change', () => {
    if (workflowDirty && !window.confirm('切换源文件会丢弃未保存修改，继续吗？')) { get('workflow-file').value = workflowSelectedFile; return; }
    workflowSelectedFile = get('workflow-file').value;
    get('workflow-yaml').value = workflowSource?.sources.find(source => source.name === get('workflow-file').value)?.yaml || '';
    workflowDirty = false; get('workflow-consent').checked = false; renderWorkflowSource();
  });
  get('workflow-refresh').addEventListener('click', () => { if (!workflowDirty || window.confirm('重新读取会丢弃未保存修改，继续吗？')) loadWorkflowSource(true); });
  get('workflow-save').addEventListener('click', () => { if (workflowSource?.review && workflowDirty) workflowAction('/api/workflow-source', 'PUT', { expectedRevision: workflowSource.review.revision, yaml: get('workflow-yaml').value }); });
  get('workflow-approve').addEventListener('click', () => {
    if (!workflowSource?.canApprove || workflowDirty || !get('workflow-consent').checked) return;
    const review = workflowSource.review; workflowAction('/api/workflow-approval', 'POST', { expectedRevision: review.revision, sourceHash: review.sourceHash, planHash: review.planHash, decision: 'approve' });
  });
  get('workflow-download').addEventListener('click', () => {
    const source = workflowSource?.sources.find(source => source.name === get('workflow-file').value); if (!source) return;
    const url = URL.createObjectURL(new Blob([source.yaml], { type: 'text/yaml;charset=utf-8' })), link = make('a');
    link.href = url; link.download = `${source.name.replace(/[^A-Za-z0-9._-]/g, '-')}.yaml`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  get('attempt-select').addEventListener('change', () => {
    state.autoLatest = false; loadNode(state.selected, get('attempt-select').value);
  });
  get('jump-latest').addEventListener('click', () => { const cache = selectedCache(); if (cache) followLatest(cache); });
  window.addEventListener('scroll', () => { const cache = selectedCache(); if (cache && nearBottom()) { cache.unseen = false; get('jump-latest').hidden = true; } }, { passive: true });
  root.addEventListener('keydown', event => {
    const target = event.target.closest('[role="tab"]'); if (!target || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    const tabs = [...target.parentElement.querySelectorAll('[role="tab"]')], index = tabs.indexOf(target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length;
    event.preventDefault(); tabs[next].click(); tabs[next].focus();
  });
  window.addEventListener('pagehide', () => { stopped = true; clearTimeout(pollTimer); stopStream(); });
  if (window.ResizeObserver) new ResizeObserver(drawEdges).observe(get('graph-nodes')); else window.addEventListener('resize', drawEdges);
  if (!token) connection('此链接缺少访问凭据。请使用 CLI 打开的完整控制台链接。', 'denied');
  else poll();
})();
