// tiny local server, only needed so anilist has somewhere to redirect after login
const http = require('http');
const fs = require('fs');
const path = require('path');

// settings are in .env
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);
const PORT = process.env.PORT || 4321;
const HOST = process.env.HOST || 'localhost';
const CLIENT_ID = process.env.CLIENT_ID || '';
// works with or without https:// and the slash at the end
const SITE_URL = 'https://' + (process.env.SITE_URL || 'anifeed.luckyc.dev').replace(/^https?:\/\//, '').replace(/\/+$/, '');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

// the base makes files load from the right place on people's pages, and tells app.js it can use /user/name links
function makePage(html, user) {
  html = html.replace('<head>', '<head>\n  <base href="/">');
  // the user is from the address, so only put it in the page if it looks like a real name
  if (/^\w{1,30}$/.test(user || '')) {
    html = html.replace('<title>AniFeed<', `<title>${user} · AniFeed<`)
      .replace('og:title" content="AniFeed"', `og:title" content="${user} · AniFeed"`)
      .replace('og:url" content="https://anifeed.luckyc.dev/"', `og:url" content="https://anifeed.luckyc.dev/user/${user}"`);
  }
  // link embeds need the full address of the site
  return html.replaceAll('https://anifeed.luckyc.dev', SITE_URL);
}

const server = http.createServer((req, res) => {
  let name = req.url.split('?')[0];
  // people's pages are the same file, the browser works out who it is from the address
  const user = name.match(/^\/user\/([^/]+)\/?$/)?.[1];
  if (name === '/' || user) name = '/index.html';

  // the browser gets the client id from here, if it isn't set the normal config.js is used
  if (name === '/config.js' && CLIENT_ID) {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
    return res.end(`const CLIENT_ID = ${JSON.stringify(CLIENT_ID)};`);
  }

  const file = path.join(PUBLIC, name);
  if (!file.startsWith(PUBLIC + path.sep)) {
    res.writeHead(404);
    return res.end('Not found');
  }

  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    if (name === '/index.html') data = makePage(data.toString(), user);
    const type = TYPES[path.extname(file)] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') console.log(`Port ${PORT} is already in use. Is AniFeed already running?`);
  else console.log(err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`AniFeed is running at http://localhost:${PORT}`);
});
