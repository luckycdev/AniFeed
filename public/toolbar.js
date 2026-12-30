// markdown buttons above the reply box
// text is a letter to show, icon is an svg path. before/after go around the selected text,
// line goes at the start of every selected line
const TOOLS = [
  { name: 'Bold', text: 'B', before: '__', after: '__' },
  { name: 'Italic', text: 'I', before: '_', after: '_' },
  { name: 'Underline', text: 'U', before: '<u>', after: '</u>' },
  { name: 'Strikethrough', text: 'S', before: '~~', after: '~~' },
  { name: 'Spoiler', icon: 'M3 3l18 18M10.6 6.1A10 10 0 0 1 22 12a14 14 0 0 1-3 3.6M6.6 6.6A14 14 0 0 0 2 12s3.6 6 10 6a10 10 0 0 0 4-.8M9.9 9.9a3 3 0 0 0 4.2 4.2', before: '~!', after: '!~' },
  { name: 'Heading', text: 'H', line: '# ' },
  { name: 'Link', color: 'blue', icon: 'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7', before: '[', after: '](url)' },
  { name: 'Image', color: 'red', icon: 'M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 5M15.5 9h.01', before: 'img220(', after: ')' },
  { name: 'YouTube', color: 'red', icon: 'M5 5h14a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3H5a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3zM10 9l5 3-5 3z', before: 'youtube(', after: ')' },
  { name: 'Video (webm)', color: 'red', icon: 'M2 6h13v12H2zM15 11l7-4v10l-7-4', before: 'webm(', after: ')' },
  { name: 'Numbered list', icon: 'M10 6h11M10 12h11M10 18h11M4 4v4M3 4h1M3 14h3v2l-3 3h3', line: '1. ' },
  { name: 'List', icon: 'M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01', line: '- ' },
  { name: 'Center', icon: 'M3 5h18M7 10h10M3 15h18M7 20h10', before: '~~~', after: '~~~' },
  { name: 'Quote', icon: 'M10 7H4v6h6zM10 13q0 4-4 5M20 7h-6v6h6zM20 13q0 4-4 5', line: '> ' },
  { name: 'Code', icon: 'M8 6l-6 6 6 6M16 6l6 6-6 6M14 4l-4 16', before: '`', after: '`' },
];

function icon(path) {
  const span = document.createElement('span');
  span.className = 'icon';
  span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
  return span;
}

function makeToolbar(input) {
  const bar = document.createElement('div');
  bar.className = 'toolbar';
  for (const tool of TOOLS) {
    const button = document.createElement('button');
    button.type = 'button';
    button.title = tool.name;
    button.setAttribute('aria-label', tool.name);
    if (tool.color) button.classList.add(tool.color);
    if (tool.text) button.classList.add('letter-' + tool.text);
    button.append(tool.icon ? icon(tool.icon) : tool.text);
    button.onclick = () => useTool(input, tool);
    bar.append(button);
  }
  return bar;
}

function useTool(input, tool) {
  let start = input.selectionStart;
  const end = input.selectionEnd;
  if (tool.line) start = input.value.lastIndexOf('\n', start - 1) + 1;
  const selected = input.value.slice(start, end);

  let text;
  if (tool.line) {
    text = selected.split('\n').map((line, i) => (tool.line === '1. ' ? `${i + 1}. ` : tool.line) + line).join('\n');
  } else {
    text = tool.before + selected + tool.after;
  }

  input.focus();
  input.setSelectionRange(start, end);
  // insertText keeps ctrl+z working
  if (!document.execCommand('insertText', false, text)) {
    input.setRangeText(text, start, end, 'end');
    input.dispatchEvent(new Event('input')); // so the preview updates
  }

  if (tool.line) return;
  const inner = start + tool.before.length;
  if (tool.name === 'Link' && selected) {
    // the text is already there, so select "url" next
    const url = inner + selected.length + 2;
    input.setSelectionRange(url, url + 3);
  } else {
    input.setSelectionRange(inner, inner + selected.length);
  }
}
