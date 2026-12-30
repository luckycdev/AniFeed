// AniList flavored markdown -> html
// custom syntax is swapped for placeholders like ⸨3⸩ so marked leaves it alone,
// then the placeholders get replaced afterwards

// urls can have one level of brackets in them, like image-(1).png
const URL_PART = '(https?:(?:[^()\\s]|\\([^()\\s]*\\))+)';
// anilist allows a space before the brackets, like img (url)
const IMG = new RegExp(`img\\s?(\\d+%?)?\\s?\\(\\s*${URL_PART}\\s*\\)`, 'gi');
const WEBM = new RegExp(`webm\\s?\\(\\s*${URL_PART}\\s*\\)`, 'gi');
const YOUTUBE = /youtube\s?\(\s*([^()\s]+)\s*\)/gi;
const SPOILER = /~!([\s\S]*?)!~/g;

marked.use({
  gfm: true,
  breaks: true,
  // anilist still formats markdown that is inside html tags, so skip html blocks
  tokenizer: { html() {} },
  extensions: [looseBold()],
});

// anilist allows spaces inside the bold markers, like __ this __
function looseBold() {
  return {
    name: 'strong',
    level: 'inline',
    start: src => src.search(/__|\*\*/),
    tokenizer(src) {
      const match = src.match(/^__([\s\S]+?)__(?!_)/) || src.match(/^\*\*([\s\S]+?)\*\*(?!\*)/);
      if (!match) return;
      return { type: 'strong', raw: match[0], tokens: this.lexer.inlineTokens(match[1]) };
    },
    renderer(token) {
      return `<strong>${this.parser.parseInline(token.tokens)}</strong>`;
    },
  };
}

function escapeAttr(text) {
  return text.replace(/&(?!amp;)/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function youtubeHtml(value) {
  const match = value.match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([\w-]{11})/) || value.match(/^([\w-]{11})$/);
  if (!match) return `<a href="${escapeAttr(value)}">${escapeAttr(value)}</a>`;
  const id = match[1];
  return `<a class="youtube" href="https://www.youtube.com/watch?v=${id}">` +
    `<img src="https://img.youtube.com/vi/${id}/hqdefault.jpg" alt="YouTube video" loading="lazy"></a>`;
}

function renderMarkdown(text) {
  const html = [];
  const spoilers = [];
  const hold = value => `⸨${html.push(value) - 1}⸩`;

  // a url right before a placeholder would swallow it
  const endUrl = str => str.replace(/(https?:\S+)$/, '$1 ');

  text = text.replace(SPOILER, (_, inner) => `⸨s${spoilers.push(inner) - 1}⸩`);
  text = text.replace(IMG, (_, width, url) =>
    hold(`<img${width ? ` width="${width}"` : ''} src="${escapeAttr(url)}" loading="lazy">`));
  text = text.replace(WEBM, (_, url) =>
    hold(`<video src="${escapeAttr(url)}" muted loop controls playsinline preload="none"></video>`));
  text = text.replace(YOUTUBE, (_, value) => hold(youtubeHtml(value)));

  // ~~~center~~~, can be on its own line or inside something like a heading
  text = text.replace(/(^[ \t]*)?~~~([\s\S]*?)(?:~~~|$(?![\s\S]))/gm, (_, lineStart, inner) => {
    const open = hold('<center>');
    const close = hold('</center>');
    inner = endUrl(inner);
    if (lineStart === undefined) return open + inner + close;
    return `\n\n${open}\n\n${inner}\n\n${close}\n\n`;
  });

  // anilist allows headings without the space
  text = text.replace(/^(#{1,6})(?=[^#\s])/gm, '$1 ');

  let out = marked.parse(text);
  out = out.replace(/<p>(⸨\d+⸩)<\/p>/g, '$1');
  out = out.replace(/⸨(\d+)⸩/g, (all, i) => html[i] || all);

  const box = document.createElement('div');
  box.append(DOMPurify.sanitize(out, {
    RETURN_DOM_FRAGMENT: true,
    ALLOWED_TAGS: ['a', 'b', 'blockquote', 'br', 'center', 'code', 'del', 'div', 'em', 'h1', 'h2', 'h3',
      'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 's', 'span', 'strike', 'strong', 'sub',
      'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul', 'video'],
    ALLOWED_ATTR: ['href', 'src', 'width', 'height', 'align', 'alt', 'title', 'class', 'loading',
      'controls', 'loop', 'muted', 'playsinline', 'preload', 'start'],
    ALLOW_DATA_ATTR: false,
  }));

  // posts can't use the site's own classes to look like a part of it. youtube is from youtubeHtml
  box.querySelectorAll('[class]').forEach(node => {
    if (node.matches('a.youtube')) node.className = 'youtube';
    else node.removeAttribute('class');
  });

  addSpoilers(box, spoilers);
  addMentions(box);
  box.querySelectorAll('a.youtube').forEach(makePlayable);
  box.querySelectorAll('a[href]').forEach(styleMediaLink);
  box.querySelectorAll('a[href]').forEach(a => {
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
  });
  return box;
}

// shows the picture until you click it, so a feed full of videos doesn't load a player for each one
function makePlayable(a) {
  const id = a.href.match(/^https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})$/)?.[1];
  if (!id) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'youtube';
  button.title = 'Play video';
  button.append(...a.childNodes);
  button.onclick = () => {
    const player = document.createElement('iframe');
    player.className = 'youtube';
    player.src = `https://www.youtube-nocookie.com/embed/${id}?autoplay=1`;
    player.title = 'YouTube video';
    player.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
    player.allowFullscreen = true;
    player.referrerPolicy = 'strict-origin-when-cross-origin'; // youtube won't play without it
    button.replaceWith(player);
  };
  a.replaceWith(button);
}

function textNodes(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  return nodes;
}

// replaces every match in a text node with the element that make() returns
function replaceInText(node, regex, make) {
  const parts = [];
  let last = 0;
  for (const match of node.data.matchAll(regex)) {
    parts.push(node.data.slice(last, match.index), make(match));
    last = match.index + match[0].length;
  }
  if (parts.length) node.replaceWith(...parts, node.data.slice(last));
}

function addSpoilers(box, spoilers) {
  for (const node of textNodes(box)) {
    replaceInText(node, /⸨s(\d+)⸩/g, match => {
      const inner = spoilers[match[1]];
      return inner === undefined ? match[0] : makeSpoiler(inner);
    });
  }
}

function makeSpoiler(text) {
  const spoiler = document.createElement('span');
  const button = document.createElement('button');
  const content = renderMarkdown(text);
  spoiler.className = 'spoiler';
  button.type = 'button';
  button.textContent = 'Spoiler, click to view';
  content.hidden = true;
  button.onclick = () => {
    content.hidden = !content.hidden;
    button.textContent = content.hidden ? 'Spoiler, click to view' : 'Hide spoiler';
  };
  spoiler.append(button, content);
  return spoiler;
}

// makes anime/manga links look like the ones on anilist, without asking the api.
// the title comes from the link, the picture is anilist's own link preview image
function styleMediaLink(a) {
  const media = /^https?:\/\/(?:www\.)?anilist\.co\/(anime|manga)\/(\d+)(?:\/([^/?#]*))?/;
  const match = a.href.match(media);
  if (!match) return;
  const [, type, id, slug] = match;
  if (type === 'manga') a.classList.add('manga');
  if (!media.test(a.textContent.trim())) return; // has its own text, like [this](link)

  const typeName = type === 'manga' ? 'Manga' : 'Anime';
  let title = `${typeName} ${id}`;
  try {
    title = decodeURIComponent(slug || '').replace(/-+/g, ' ').trim() || title;
  } catch {}

  const cover = document.createElement('span');
  const img = document.createElement('img');
  const info = document.createElement('span');
  const name = document.createElement('strong');
  const small = document.createElement('small');
  cover.className = 'media-cover';
  img.loading = 'lazy';
  img.alt = '';
  img.src = `https://img.anili.st/media/${id}`;
  img.onerror = () => cover.remove();
  cover.append(img);
  name.textContent = title;
  small.textContent = typeName;
  info.append(name, small);
  a.classList.add('media-card');
  a.replaceChildren(cover, info);
}

function addMentions(box) {
  for (const node of textNodes(box)) {
    if (node.parentElement.closest('a[href], code, pre, button')) continue;
    replaceInText(node, /(?<![\w@/])@([a-z0-9]+)/gi, match => {
      const link = document.createElement('a');
      link.href = 'https://anilist.co/user/' + match[1];
      link.textContent = match[0];
      return link;
    });
  }
}
