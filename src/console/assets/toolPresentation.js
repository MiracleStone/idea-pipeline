(function () {
  'use strict';
  const own = (value, key) => value != null && Object.prototype.hasOwnProperty.call(value, key);
  const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const clip = (value, size = 180) => String(value).length > size ? String(value).slice(0, size) + '…' : String(value);
  const fingerprints = new WeakMap();
  // Only valid JSON is decoded. Ordinary paths, shell text and escape sequences are untouched.
  function decode(value) {
    for (let depth = 0; depth < 4 && typeof value === 'string'; depth++) {
      const text = value.trim();
      if (!/^[\[{\"]/.test(text)) break;
      try { const next = JSON.parse(text); if (next === value) break; value = next; } catch { break; }
    }
    return value;
  }
  function shortValue(value) {
    value = decode(value);
    if (Array.isArray(value)) return clip(JSON.stringify(value));
    if (value && typeof value === 'object') {
      return clip(Object.entries(value).slice(0, 5).map(([key, field]) => `${key}: ${typeof field === 'string' ? field : JSON.stringify(field)}`).join(' · '));
    }
    return clip(String(value));
  }
  function basename(path) { return String(path).replace(/["']/g, '').split(/[\\/]/).filter(Boolean).pop() || String(path); }
  function argument(command, option) {
    const match = command.match(new RegExp('(?:' + option + ')\\s+(?:"([^"]+)"|\'([^\']+)\'|([^\\s;|]+))', 'i'));
    return match && (match[1] || match[2] || match[3]);
  }
  // Read command words without evaluating them; quoted script bodies are opaque arguments.
  function words(command) {
    const result = []; let start = -1, value = '', quote = '';
    const finish = end => { if (start >= 0) result.push({ value, start, end }); start = -1; value = ''; };
    for (let index = 0; index < command.length; index++) {
      const character = command[index];
      if (start < 0 && /\s/.test(character)) continue;
      if (start < 0) start = index;
      if ((character === '`' || character === '\\' && quote === '"') && index + 1 < command.length && /["'`\\]/.test(command[index + 1])) { value += command[++index]; continue; }
      if (quote) {
        if (character === quote) {
          if (command[index + 1] === quote) { value += character; index++; } else quote = '';
        } else value += character;
      } else if (character === '"' || character === "'") quote = character;
      else if (/\s/.test(character)) finish(index);
      else value += character;
    }
    finish(command.length); return result;
  }
  function unwrapPowerShell(command) {
    const tokens = words(command), first = tokens[0];
    if (!first || !/^(?:powershell|pwsh)(?:\.exe)?$/i.test(basename(first.value))) return command;
    for (let index = 1; index < tokens.length; index++) {
      const option = tokens[index].value.toLowerCase();
      if (option === '-command') {
        let body = command.slice(tokens[index].end).trim();
        if ((body.startsWith("'") && body.endsWith("'")) || (body.startsWith('"') && body.endsWith('"'))) body = body.slice(1, -1);
        return body;
      }
      if (['-noprofile', '-noninteractive', '-nologo', '-noexit', '-sta', '-mta'].includes(option)) continue;
      if (['-executionpolicy', '-windowstyle', '-inputformat', '-outputformat'].includes(option) && tokens[index + 1]) { index++; continue; }
      // Unknown switches, -File and encoded commands retain their complete literal invocation.
      return command;
    }
    return command;
  }
  function shellSeparator(command) {
    let quote = '';
    for (let index = 0; index < command.length; index++) {
      const character = command[index];
      if ((character === '`' || character === '\\' && quote === '"') && index + 1 < command.length) { index++; continue; }
      if (quote) { if (character === quote) { if (command[index + 1] === quote) index++; else quote = ''; } continue; }
      if (character === '"' || character === "'") { quote = character; continue; }
      if (character === ';' || command.slice(index, index + 2) === '&&' || command.slice(index, index + 2) === '||') return true;
    }
    return false;
  }
  // describe returns actual command/input/output plus bounded previews for conversation cards.
  function describe(item) {
    const input = decode(item.input), args = object(input), name = String(item.name || '');
    let command = args.command ?? args.cmd;
    if (typeof command !== 'string' && typeof input === 'string' && /bash|shell|exec|command/i.test(name)) command = input;
    if (typeof command !== 'string' && /(?:-Command\b|^(?:rg|git|node|python|npm|cat|ls)\s)/i.test(name)) command = name;
    const preview = unwrapPowerShell(command || ''), tokens = words(preview);
    const executableIndex = tokens[0]?.value === '&' ? 1 : 0, executable = tokens[executableIndex];
    const program = executable ? basename(executable.value) : '';
    const node = /^(?:node|nodejs)(?:\.exe)?$/i.test(program), python = /^python(?:\d+(?:\.\d+)?)?(?:\.exe)?$/i.test(program);
    const programArguments = tokens.slice(executableIndex + 1), inline = (node || python) && programArguments.some(token => (node ? ['-e', '--eval', '-p', '--print'] : ['-c']).includes(token.value));
    const script = (node || python) ? programArguments.find(token => /\.(?:cjs|mjs|js|py)$/i.test(token.value)) : undefined;
    const client = script && /(?:^|[\\/])agent-coordination[\\/].*[\\/]client\.cjs$/i.test(script.value);
    const operation = client ? tokens[tokens.indexOf(script) + 1] : undefined;
    let display = preview;
    if (executable && (node || python)) {
      const replacements = [{ ...executable, value: program }, ...(script ? [{ ...script, value: basename(script.value) }] : [])];
      for (const replacement of replacements.sort((a, b) => b.start - a.start)) display = display.slice(0, replacement.start) + replacement.value + display.slice(replacement.end);
    }
    const path = args.path ?? args.file_path ?? args.filePath;
    let title;
    if (inline) title = node ? '执行 Node.js 脚本' : '执行 Python 脚本';
    else if (shellSeparator(preview)) title = '执行复合命令';
    else if (operation?.value === 'send') title = `发送消息给 ${tokens[tokens.indexOf(operation) + 1]?.value || '协作 Agent'}`;
    else if (operation?.value === 'status') title = '查看协作任务状态';
    else if (operation?.value === 'inbox') title = '读取协作消息';
    else if (script) title = `执行 ${basename(script.value)}`;
    else if (/Get-Content\b/i.test(preview)) {
      const file = argument(preview, '-LiteralPath|-Path') || preview.match(/Get-Content\s+([^\s]+)/i)?.[1];
      title = file ? `读取 ${basename(file)}` : '读取文件内容';
    } else if (/\brg\s+--files\b/.test(preview)) title = '列出工作目录文件';
    else if (/Get-ChildItem\b/i.test(preview)) {
      const file = argument(preview, '-LiteralPath|-Path'); title = file ? `查看 ${basename(file)} 的文件信息` : '查看目录文件信息';
    } else if (/read/i.test(name) && path) title = `读取 ${basename(path)}`;
    else if (/write|edit|patch/i.test(name) && path) title = `修改 ${basename(path)}`;
    else if (preview) {
      const first = preview.match(/^(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
      title = `执行 ${basename(first ? first[1] || first[2] || first[3] : preview)}`;
    } else title = name ? `调用 ${name}` : '调用工具';
    const output = own(item, 'output') ? decode(item.output) : undefined;
    const lines = typeof output === 'string' ? output.trim().split(/\r?\n/).filter(Boolean) : [];
    let summary = output === undefined ? (item.status === 'running' ? '等待工具输出' : '未记录输出')
      : output === '' ? '无文本输出' : shortValue(output);
    if (lines.length > 1 && !lines.some(line => /[{}]/.test(line))) summary = clip(lines.slice(0, 3).join(' · ')) + (lines.length > 3 ? `（共 ${lines.length} 行）` : '');
    return { title: clip(title, 140), commandPreview: clip(display, 240), commandText: preview, command, parameters: input, output, summary,
      ...(own(item, 'exitCode') ? { exitCode: item.exitCode } : own(args, 'exit_code') ? { exitCode: args.exit_code } : {}) };
  }
  function element(tag, className, text) {
    const node = document.createElement(tag); node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  // Render a decoded, expandable explorer using textContent only; full values remain accessible.
  function renderValue(container, value) {
    const fingerprint = JSON.stringify(value);
    if (fingerprints.has(container) && fingerprints.get(container) === fingerprint) return;
    const active = container.ownerDocument.activeElement;
    const focusedPath = active?.tagName === 'SUMMARY' && container.contains(active)
      ? active.parentElement.dataset.valuePath : undefined;
    const open = new Set(Array.from(container.querySelectorAll('details[open]')).map(node => node.dataset.valuePath));
    const initialized = fingerprints.has(container);
    fingerprints.set(container, fingerprint);
    container.replaceChildren();
    function append(parent, raw, path, depth) {
      const field = decode(raw);
      if (Array.isArray(field) && field.every(item => item === null || ['number', 'boolean'].includes(typeof item))) {
        parent.append(element('pre', 'value-text', JSON.stringify(field))); return;
      }
      if (field && typeof field === 'object' && depth < 24) {
        const entries = Object.entries(field), list = element('div', 'value-fields');
        if (!entries.length) { parent.append(element('pre', 'value-text', Array.isArray(field) ? '[]' : '{}')); return; }
        for (const [key, child] of entries) {
          const childPath = path + '/' + key, decoded = decode(child);
          const complex = decoded && typeof decoded === 'object' || typeof decoded === 'string' && decoded.length > 500;
          if (complex) {
            const details = element('details', 'value-field'); details.dataset.valuePath = childPath;
            details.open = initialized ? open.has(childPath) : depth < 1;
            details.append(element('summary', 'value-key', `${key} · ${Array.isArray(decoded) ? `数组 (${decoded.length})` : typeof decoded === 'object' ? `对象 (${Object.keys(decoded).length})` : `${decoded.length} 字符`}`));
            const body = element('div', 'value-body'); append(body, decoded, childPath, depth + 1); details.append(body); list.append(details);
          } else {
            const row = element('div', 'value-field'); row.append(element('div', 'value-key', key)); append(row, decoded, childPath, depth + 1); list.append(row);
          }
        }
        parent.append(list);
      } else parent.append(element('pre', 'value-text', field === undefined ? '未记录' : typeof field === 'string' ? field : JSON.stringify(field, null, 2)));
    }
    append(container, value, '$', 0);
    if (focusedPath !== undefined) {
      const replacement = Array.from(container.querySelectorAll('details')).find(node => node.dataset.valuePath === focusedPath);
      replacement?.querySelector('summary')?.focus({ preventScroll: true });
    }
  }
  window.WorkflowToolView = { describe, renderValue };
})();
