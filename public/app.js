const API = 'https://graphql.anilist.co';
const $ = id => document.getElementById(id);

// server.js adds the base. without it (when only the files are hosted) links to people are #user/name instead
const REAL_LINKS = Boolean(document.querySelector('base'));
const HOME = REAL_LINKS ? '/' : location.pathname;

let loadId = 0;
let before; // only load posts older than this time
let skip = []; // ids of posts that are already loaded but just inside that time
let seen = new Set(); // ids already in the feed
let cards = []; // every post in the feed, in order
let columns = []; // only used in collage view
// ids of people anilist said can't get likes right now
const unlikeable = new Set(JSON.parse(localStorage.getItem('unlikeable') || '[]'));
let waiting = []; // posts that still need their rating
let fetching = []; // posts whose rating is loading right now
let viewedName = ''; // whose posts are showing, empty on the home page
let follow = null; // if you follow the person you're viewing, and if they follow you
let homeFeed = null; // the home feed while looking at someone's posts
// users by lowercase name, newest last. for search suggestions, and so most searches don't need a lookup
const people = new Map(JSON.parse(localStorage.getItem('people') || '[]').map(user => [user.name.toLowerCase(), user]));
const likeChanges = new Map(); // likes changed since loading, by post id
let limitedUntil = 0;
let likesPausedUntil = 0; // anilist has its own limit for likes, everything else still works
let tooFast = false; // blocked for sending too quickly, not for using all of them
const queue = []; // requests waiting for their turn
const notSent = new Set(); // every request that wasn't sent yet, for the log
let nextAt = 0; // when the next request can be sent, if they are waiting
let loading = 0; // requests that haven't finished yet
let sending = 0; // requests anilist hasn't answered yet
let upcoming = 0; // requests the feed still needs after the current one
let limit = JSON.parse(localStorage.getItem('limit') || 'null');

const settings = {
  scope: 'following',
  type: 'both',
  perPage: '50',
  view: 'list',
  ratings: false,
  cardDetails: false,
  highlight: true,
  outline: true,
  unlikeable: true,
  hideUnlikeable: false,
  hideOwn: false,
  mentions: true,
  countUnliked: true,
  shorten: true,
  disableLinks: false,
  ...JSON.parse(localStorage.getItem('settings') || '{}'),
};

// anilist also blocks you for sending too many at once and doesn't say how many that is.
// 1.5 seconds between them still got blocked, so it's 3 right away and then 1 every 2.5 seconds
const BURST = 3;
const REQUEST_GAP = 2500;
// it might also count the last 60 seconds and not only since the reset,
// so stay this many under the limit in any 60 seconds
const SPARE = 2;
// a minute and a bit, because being slightly too early gets you blocked for another minute
const MINUTE = 62000;
const TEN_MINUTES = 600000;
const DAY = 86400000;

const LIKE_FIELDS = 'isLiked likeCount likes { id name }';

// locked is for private profiles, you have to ask to follow those
const FOLLOW_FIELDS = 'id isFollowing isFollower isFollowRequested isLocked';

const FEED_QUERY = `
query ($perPage: Int, $types: [ActivityType], $following: Boolean, $global: Boolean, $userId: Int, $messengerId: Int, $before: Int, $skip: [Int], $onProfile: Boolean = false) {
  person: User(id: $userId) @include(if: $onProfile) { name siteUrl avatar { medium } ${FOLLOW_FIELDS} }
  Page(perPage: $perPage) {
    pageInfo { hasNextPage }
    activities(sort: ID_DESC, type_in: $types, isFollowing: $following, hasRepliesOrTypeText: $global, userId: $userId, messengerId: $messengerId, createdAt_lesser: $before, id_not_in: $skip) {
      ... on TextActivity {
        id type createdAt siteUrl replyCount isLocked text ${LIKE_FIELDS}
        user { id name siteUrl avatar { medium } }
      }
      ... on MessageActivity {
        id type createdAt siteUrl replyCount isLocked isPrivate text: message ${LIKE_FIELDS}
        user: messenger { id name siteUrl avatar { medium } }
        recipient { id name siteUrl avatar { medium } }
      }
      ... on ListActivity {
        id type createdAt siteUrl replyCount isLocked status progress ${LIKE_FIELDS}
        user { id name siteUrl avatar { medium } }
        media { id siteUrl title { userPreferred } coverImage { medium } }
      }
    }
  }
}`;

const LIKE_QUERY = `
mutation ($id: Int, $type: LikeableType) {
  ToggleLikeV2(id: $id, type: $type) {
    ... on TextActivity { isLiked likeCount }
    ... on ListActivity { isLiked likeCount }
    ... on MessageActivity { isLiked likeCount }
    ... on ActivityReply { isLiked likeCount }
  }
}`;

// score comes back in whatever format that person uses
const RATINGS_QUERY = `
query ($page: Int, $users: [Int], $media: [Int]) {
  Page(page: $page, perPage: 50) {
    pageInfo { hasNextPage }
    mediaList(userId_in: $users, mediaId_in: $media, status_in: [COMPLETED, DROPPED, REPEATING], sort: UPDATED_TIME_DESC) {
      userId mediaId score repeat updatedAt
      user { mediaListOptions { scoreFormat } }
    }
  }
}`;

// info for anime and manga cards. added to other requests, so most of them don't cost any
const CARDS_QUERY = `
  cards: Page(perPage: 50) {
    media(id_in: $cards) {
      id format status season seasonYear averageScore genres
      title { userPreferred }
      startDate { year }
    }
  }
}`;

const ONLY_CARDS_QUERY = `query ($cards: [Int]) {${CARDS_QUERY}`;

const REPLY_FIELDS = `id createdAt text ${LIKE_FIELDS} user { id name siteUrl avatar { medium } }`;

const REPLIES_QUERY = `
query ($id: Int, $page: Int) {
  Page(page: $page, perPage: 50) {
    pageInfo { hasNextPage }
    activityReplies(activityId: $id) { ${REPLY_FIELDS} }
  }
}`;

const SAVE_REPLY_QUERY = `
mutation ($id: Int, $text: String) {
  SaveActivityReply(activityId: $id, text: $text) { ${REPLY_FIELDS} }
}`;

const FOLLOW_QUERY = `
mutation ($id: Int) {
  user: ToggleFollow(userId: $id) { ${FOLLOW_FIELDS} }
}`;

const CANCEL_REQUEST_QUERY = `
mutation ($id: Int) {
  user: CancelFollowRequest(userId: $id) { ${FOLLOW_FIELDS} }
}`;

const TYPES = {
  both: ['TEXT', 'ANIME_LIST', 'MANGA_LIST'],
  list: ['ANIME_LIST', 'MANGA_LIST'],
  text: ['TEXT'],
  messages: ['MESSAGE'], // only to you, or to the person you're viewing
  fromYou: ['MESSAGE'], // to anyone, or only to the person you're viewing
  allMessages: ['MESSAGE'],
};

// ---- api ----

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// sends a request and puts it in the log. info is what the log says it was for.
// keepTrying waits for the limit to be over instead of giving an error
async function api(info, query, variables, keepTrying = false) {
  const isLike = query === LIKE_QUERY;
  const waitingItem = { info, isLike };
  setLoading(1);
  try {
    while (true) {
      notSent.add(waitingItem);
      showQueue();
      while (keepTrying && (Date.now() < blockedUntil() || likesPaused(isLike))) await sleep(500);
      await waitTurn(info, isLike);
      notSent.delete(waitingItem);
      showQueue();
      sending++;
      try {
        return await sendAndLog(info, query, variables, keepTrying);
      } catch (err) {
        if (!keepTrying || !err.limited) throw err;
      } finally {
        sending--;
      }
    }
  } finally {
    notSent.delete(waitingItem);
    setLoading(-1);
  }
}

// blocked, or none left until the reset
function blockedUntil() {
  return Math.max(limitedUntil, limit?.left === 0 ? limit.resetAt : 0);
}

function likesPaused(isLike) {
  return isLike && Date.now() < likesPausedUntil;
}

// the feed was changed or refreshed, so this isn't needed anymore
function isOld(info) {
  return Boolean(info.loadId) && info.loadId !== loadId;
}

// when the requests in the last minute were sent.
// saved so refreshing the page or using another tab doesn't forget them
function recentRequests(time = MINUTE) {
  const now = Date.now();
  return JSON.parse(localStorage.getItem('sent') || '[]').filter(at => at <= now && now - at < time);
}

// how many were sent in the last 10 seconds and so on, to find out what the hidden limit is
function sentCounts() {
  return [[10, '10s'], [60, '1m'], [120, '2m'], [300, '5m'], [600, '10m']]
    .map(([seconds, name]) => ({ seconds, name, count: recentRequests(seconds * 1000).length }));
}

// the first time it starts with the likes that are still in the log
function likeTimes() {
  const saved = JSON.parse(localStorage.getItem('likeTimes') || 'null')
    || readLog().filter(item => item.label === 'Like' && !item.error).map(item => item.time);
  return saved.filter(time => Date.now() - time < DAY);
}

function saveLikeTime() {
  const times = likeTimes();
  if (localStorage.getItem('likeTimes')) times.push(Date.now()); // if not, it's already in there from the log
  localStorage.setItem('likeTimes', JSON.stringify(times));
}

function likeCounts() {
  const times = likeTimes();
  return [[1, '1m'], [10, '10m'], [30, '30m'], [60, '1h'], [180, '3h'], [1440, '24h']]
    .map(([minutes, name]) => ({ name, count: times.filter(time => Date.now() - time < minutes * 60000).length }));
}

function maxPerMinute() {
  return (limit?.max || 30) - SPARE;
}

// every request waits here for its turn, so they aren't sent too fast.
// likes go last, so liking a lot can't use up the requests that loading posts needs
function waitTurn(info, isLike) {
  return new Promise(resolve => {
    queue.push({ info, isLike, resolve });
    if (queue.length === 1) runQueue();
  });
}

async function runQueue() {
  while (queue.length) {
    const next = queue.find(item => !item.isLike) || queue[0];
    const now = Date.now();
    if (!isOld(next.info) && now >= blockedUntil() && !likesPaused(next.isLike)) { // those won't be sent anyway
      if (next.isLike && upcoming) { // the feed is still loading
        nextAt = 0;
        await sleep(100);
        continue;
      }
      const sent = recentRequests();
      // each request moves this 1 gap further, and it can only be a few gaps ahead
      let paceUntil = Number(localStorage.getItem('paceUntil'));
      if (paceUntil > now + BURST * REQUEST_GAP) paceUntil = 0; // the clock was changed
      const oldest = sent[sent.length - maxPerMinute()];
      nextAt = Math.max(paceUntil - (BURST - 1) * REQUEST_GAP, oldest ? oldest + MINUTE : 0);
      if (nextAt > now) {
        await sleep(Math.min(nextAt - now, 250));
        continue; // something more important could be waiting now
      }
      localStorage.setItem('paceUntil', Math.max(paceUntil, now) + REQUEST_GAP);
      localStorage.setItem('sent', JSON.stringify([...recentRequests(TEN_MINUTES), now]));
    }
    next.resolve();
    await sleep(0); // so it's sent before the next one is picked
    queue.splice(queue.indexOf(next), 1);
  }
  nextAt = 0;
}

async function sendAndLog(info, query, variables, keepTrying) {
  const time = Date.now();
  if (isOld(info) || !localStorage.getItem('token')) throw new Error('Not needed anymore');
  if (likesPaused(query === LIKE_QUERY)) throw likeLimitError();
  // none left, so don't send it. going over the limit makes anilist block you for longer
  if (time >= limitedUntil && limit?.left === 0 && time < limit.resetAt) {
    startLimit(Math.ceil((limit.resetAt - time) / 1000));
  }
  if (time < limitedUntil) {
    if (!keepTrying) addLog({ time, ...info, cost: 0, error: tooFast ? 'Not sent, AniList is blocking requests' : 'Not sent, over the API limit' });
    throw limitError();
  }
  const ids = query.startsWith('\nquery (') ? missingCards().filter(id => !notFree.has(id)) : [];
  if (ids.length) {
    query = query.replace('query (', 'query ($cards: [Int], ').replace(/}$/, CARDS_QUERY);
    variables = { ...variables, cards: ids };
  }
  try {
    const data = await sendRequest(query, variables);
    addLog({ time, ...info, cost: 1 });
    if (ids.length) saveCards(ids, data.cards?.media || []);
    return data;
  } catch (err) {
    // in case the cards are why it failed, so trying again works
    if (!err.limited) ids.forEach(id => notFree.add(id));
    const reason = err.tooManyLikes ? 'Too many likes' : tooFast ? 'Sent too many requests too fast' : 'Hit the API limit';
    const list = counts => counts.map(({ count, name }) => `${count} in ${name}`).join(', ');
    let detail;
    if (ids.length) detail = `Also asked for ${ids.length} anime and manga details`;
    if (err.limited) detail = `${err.answer}. Sent ${list(sentCounts())}. Liked ${list(likeCounts())}`;
    addLog({ time, ...info, cost: 1, error: err.limited ? reason : err.message, detail });
    throw err;
  }
}

// spinners next to the requests left and in the log, they show while anything is loading
function setLoading(change) {
  loading += change;
  document.querySelectorAll('.spinner').forEach(spinner => { spinner.hidden = loading === 0; });
  $('limit').hidden = !limit && loading === 0;
  showLimit();
}

function setUpcoming(count) {
  upcoming = count;
  showLimit();
  showQueue();
}

async function sendRequest(query, variables) {
  const now = Date.now();
  let res;
  try {
    res = await fetch(API, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: 'Bearer ' + localStorage.getItem('token'),
      },
      body: JSON.stringify({ query, variables }),
    });
  } catch {
    // the browser can hide a 429 as a network error, so guess from how many we sent
    if (navigator.onLine && recentRequests().length >= 25) {
      startLimit(60, hasSomeLeft());
      throw limitError('No answer from AniList, so this is a guess');
    }
    throw new Error("Couldn't reach AniList. Check your internet, or you might be over the API limit.");
  }

  if (res.status === 429) {
    const reset = Number(res.headers.get('X-RateLimit-Reset'));
    const seconds = Number(res.headers.get('Retry-After')) || Math.ceil(reset - Date.now() / 1000);
    const message = (await res.json().catch(() => null))?.errors?.[0]?.message;
    if (/too many likes/i.test(message)) {
      pauseLikes();
      throw likeLimitError(`AniList said "${message}"`);
    }
    // it only says when to come back if you used all of them
    startLimit(seconds > 0 ? seconds : 60, !(seconds > 0) && hasSomeLeft());
    const headers = `${res.headers.get('X-RateLimit-Remaining') ?? '?'}/${res.headers.get('X-RateLimit-Limit') ?? '?'} left`;
    throw limitError(`AniList answered 429 "${message || 'nothing'}", ${headers}, ${seconds > 0 ? `wait ${seconds}s` : "didn't say how long to wait"}`);
  }

  const left = res.headers.get('X-RateLimit-Remaining');
  if (left !== null) saveLimit(Number(left), Number(res.headers.get('X-RateLimit-Limit')), now);

  const body = await res.json().catch(() => null);
  if (body?.errors || !res.ok || !body?.data) {
    const error = body?.errors?.[0];
    const reasons = Object.values(error?.validation || {}).flat().join(' ');
    const message = reasons || error?.message || `AniList returned an error (${res.status})`;
    if (res.status === 401 || /invalid token|unauthorized/i.test(message)) {
      logout();
      showBanner('AniList says your login is no longer valid, log in again.');
    }
    throw new Error(message);
  }
  return body.data;
}

// anilist doesn't say when the limit resets, but it's a minute after the first request.
// if some were used before this page knew about it then this is a guess
function saveLimit(left, max, sentAt) {
  let { start = 0, resetAt = 0 } = limit || {};
  if (sentAt >= resetAt || left === max - 1) {
    start = sentAt;
    resetAt = sentAt + MINUTE;
  }
  limit = { left, max, start, resetAt };
  localStorage.setItem('limit', JSON.stringify(limit)); // shows once the request is done
}

// adds invisible digits in front, so nothing moves when it goes from 10 to 9
function pad(text, length) {
  return String(text).padStart(length, '\u2007');
}

// how many more you can do right now, not counting the ones still waiting
function available() {
  if (Date.now() < limitedUntil) return 0;
  const free = Math.min(requestsLeft(), maxPerMinute() - recentRequests().length + sending);
  return Math.max(0, free - loading - upcoming);
}

// what anilist says is left
function requestsLeft() {
  if (!limit) return 30;
  return limit.resetAt > Date.now() ? limit.left : limit.max;
}

// like (5) 10/30. the 10/30 is from anilist, and the (5) is how many are available
function showLimit() {
  showRetry();
  if ($('log').open) showStats();
  if (!limit) return;
  $('limit').hidden = false;
  const now = Date.now();
  const blocked = now < limitedUntil;
  const resetAt = blocked ? limitedUntil : limit.resetAt;
  const sent = recentRequests();
  const max = maxPerMinute();

  // when the next one can be sent, if there were too many in the last minute
  const freeAt = sent.length >= max ? sent[sent.length - max] + MINUTE : 0;
  const wait = Math.ceil((Math.max(nextAt, freeAt) - now) / 1000);
  let when = '';
  // the normal wait between requests isn't worth showing
  if (wait * 1000 > REQUEST_GAP + 1000 && !blocked) when = `, next in ${pad(wait, 2)}s`;
  else if (resetAt > now) when = `, resets in ${pad(Math.ceil((resetAt - now) / 1000), 2)}s`;

  const numbers = `(${available()}) ${requestsLeft()}/${limit.max}`;
  $('limit').dataset.space = pad('', 10 - numbers.length); // goes before the spinner
  $('limit-text').replaceChildren(
    numbers + ' ',
    el('span', '', 'API requests '), // hidden on phones
    'left' + when,
  );
}

// ---- request log ----

// changes a line that is already in the log, for adding the result
function updateLog(id, changes) {
  localStorage.setItem('log', JSON.stringify(readLog().map(item => (item.id === id ? { ...item, ...changes } : item))));
  if ($('log').open) showLog();
}

function readLog() {
  return JSON.parse(localStorage.getItem('log') || '[]');
}

// entries are grouped by the reset they belong to, only the newest 10 groups are kept
function addLog(entry) {
  entry.group = limit?.resetAt > entry.time ? limit.start : entry.time;
  entry.left = limit?.left;
  entry.max = limit?.max;
  const log = [...readLog(), entry];
  const groups = [...new Set(log.map(item => item.group))].sort((a, b) => b - a).slice(0, 10);
  localStorage.setItem('log', JSON.stringify(log.filter(item => groups.includes(item.group))));
  if ($('log').open) showLog();
}

// for log lines like "Like bob's post", with links to bob and the post
function logInfo(label, item, what) {
  return { label, user: item.user.name, userUrl: item.user.siteUrl, what, url: item.siteUrl };
}

// a number with a name under it. percent is for the bar at the bottom
function statBox(number, name, className, percent) {
  const box = el('div', 'stat ' + className);
  box.append(el('strong', '', String(number)), el('span', '', name));
  if (percent !== undefined) {
    const bar = el('div', 'stat-bar');
    bar.append(el('div'));
    bar.firstChild.style.width = Math.min(100, percent) + '%';
    box.append(bar);
  }
  return box;
}

function showStats() {
  const perMinute = limit?.max || 30;
  const times = el('div', 'stat-row');
  times.append(...sentCounts().map(({ seconds, name, count }) => {
    const most = Math.round(perMinute * seconds / 60);
    const box = statBox(count, name, '', count / most * 100);
    box.title = `${count} sent in the last ${name}. The bar is full at ${most}, which is ${perMinute} per minute`;
    return box;
  }));
  const now = el('div', 'stat-row');
  now.append(statBox(available(), 'available now', 'big blue'), statBox(notSent.size + upcoming, 'queued', 'big'));
  const likes = el('div', 'stat-row');
  likes.append(...likeCounts().map(({ name, count }) => statBox(count, name, '')));
  $('log-stats').replaceChildren(now, el('h3', '', 'Requests sent in the last'), times, el('h3', '', 'Likes in the last'), likes);
}

// what is still waiting, in the order it will be sent
function showQueue() {
  if (!$('log').open) return;
  showStats();
  $('log-queue').replaceChildren();
  const total = notSent.size + upcoming;
  if (!total) return;
  $('log-queue').append(el('h3', '', `Queued, ${total}`));
  const items = [...notSent];
  const rows = items.filter(item => !item.isLike).map(item => logRow('Waiting', item.info));
  if (upcoming) rows.push(logRow('Waiting', { label: 'Rest of the feed' }, upcoming === 1 ? '1 request' : `${upcoming} requests`));
  rows.push(...items.filter(item => item.isLike).map(item => logRow('Waiting', item.info)));
  $('log-queue').append(...rows.slice(0, 10));
  if (rows.length > 10) $('log-queue').append(el('p', 'log-more', `and ${rows.length - 10} more`));
}

function logRow(time, item, cost = '') {
  const row = el('div', 'log-row');
  const what = el('div', '', item.label);
  if (item.user) what.append(' ', link(item.userUrl, item.user), "'s ", link(item.url, item.what));
  if (item.detail) what.append(el('div', 'log-detail', item.detail));
  if (item.error) what.append(el('div', 'error', item.error));
  row.append(el('span', 'log-time', time), what, el('span', 'log-cost', cost));
  return row;
}

function showLog() {
  showQueue();
  const log = readLog().reverse().sort((a, b) => b.time - a.time);
  const clock = time => new Date(time).toLocaleTimeString();
  $('log-list').replaceChildren();
  if (!log.length) $('log-list').append(el('p', '', 'No requests yet'));

  for (const group of [...new Set(log.map(item => item.group))].sort((a, b) => b - a)) {
    const items = log.filter(item => item.group === group);
    const used = items.reduce((total, item) => total + item.cost, 0);
    const current = limit?.start === group && limit.resetAt > Date.now();
    $('log-list').append(el('h3', '', `${current ? 'Now' : 'Started ' + clock(group)}, ${used} used`));

    for (const item of items) {
      let cost = item.cost === 1 ? '1 request' : item.cost + ' requests';
      if (item.left !== undefined) cost += `, ${item.left}/${item.max || 30} left`;
      $('log-list').append(logRow(clock(item.time), item, cost));
    }
  }
}

$('limit').onclick = () => {
  $('log').showModal();
  showLog();
};
$('log-close').onclick = () => $('log').close();
$('log').onclick = event => {
  if (event.target === $('log')) $('log').close(); // clicked outside of it
};

function hasSomeLeft() {
  return limit?.left > 0 && Date.now() < limit.resetAt;
}

// answer is what anilist said, for the log
function limitError(answer) {
  return Object.assign(new Error(limitMessage()), { limited: true, answer });
}

function likeLimitError(answer) {
  return Object.assign(new Error(likeLimitMessage()), { limited: true, tooManyLikes: true, answer });
}

function likeLimitMessage() {
  const seconds = Math.max(1, Math.ceil((likesPausedUntil - Date.now()) / 1000));
  return `AniList says you liked too many posts recently. Your waiting likes will be sent in ${seconds}s, everything else still works.`;
}

// it's always a minute
function pauseLikes() {
  likesPausedUntil = Date.now() + MINUTE;
  showBanner(likeLimitMessage());
  const timer = setInterval(() => {
    if (Date.now() < limitedUntil) return; // that one is more important
    if (Date.now() < likesPausedUntil) return showBanner(likeLimitMessage());
    clearInterval(timer);
    $('banner').hidden = true;
  }, 1000);
}

function limitMessage() {
  const seconds = Math.max(1, Math.ceil((limitedUntil - Date.now()) / 1000));
  const reason = tooFast ? 'AniList blocked you for sending requests too fast.' : 'You hit the AniList API limit.';
  const likes = document.querySelector('.like:disabled') ? ' Your waiting likes will be sent after that.' : '';
  return `${reason} Try again in ${seconds}s.${likes}`;
}

// without the seconds, for text that stays on screen
function failReason(err) {
  if (Date.now() >= limitedUntil) return err.message;
  return tooFast ? 'AniList blocked you for sending requests too fast.' : 'You ran out of API requests.';
}

function startLimit(seconds, fast = false) {
  limitedUntil = Date.now() + (seconds + 1) * 1000; // 1 more to not be too early
  tooFast = fast;
  if (!fast) {
    const start = limit?.resetAt > Date.now() ? limit.start : Date.now();
    limit = { left: 0, max: limit?.max || 30, start, resetAt: limitedUntil };
    localStorage.setItem('limit', JSON.stringify(limit));
  }
  showLimit();
  showBanner(limitMessage());
  const timer = setInterval(() => {
    if (Date.now() < limitedUntil) return showBanner(limitMessage());
    clearInterval(timer);
    $('banner').hidden = true;
  }, 1000);
}

function showBanner(text) {
  $('banner').textContent = text;
  $('banner').hidden = false;
}

// ---- login ----

function redirectUrl() {
  return location.origin + HOME;
}

// anilist sends you back here with #access_token=...
function readLoginRedirect() {
  const hash = new URLSearchParams(location.hash.slice(1));
  const error = hash.get('error') || new URLSearchParams(location.search).get('error');
  if (hash.get('access_token')) {
    localStorage.setItem('token', hash.get('access_token'));
    localStorage.removeItem('userId');
    localStorage.removeItem('user');
  }
  if (error) showBanner('AniList login failed: ' + error);
  if (hash.get('access_token') || error) {
    const name = sessionStorage.getItem('loginFrom'); // the page you logged in from
    sessionStorage.removeItem('loginFrom');
    history.replaceState(null, '', name ? userUrl(name) : HOME);
  }
}

function login(event) {
  event.preventDefault();
  const clientId = CLIENT_ID || $('client-id').value.trim();
  if (!CLIENT_ID) localStorage.setItem('clientId', clientId);
  sessionStorage.setItem('loginFrom', nameFromUrl());
  location.href = `https://anilist.co/api/v2/oauth/authorize?client_id=${clientId}&response_type=token`;
}

function logout() {
  localStorage.removeItem('token');
  localStorage.removeItem('log');
  localStorage.removeItem('likeTimes');
  localStorage.removeItem('people');
  people.clear();
  localStorage.removeItem('userId');
  localStorage.removeItem('user');
  localStorage.removeItem('unlikeable');
  unlikeable.clear();
  likeChanges.clear();
  homeFeed = null;
  viewedName = '';
  document.title = 'AniFeed';
  history.replaceState(null, '', HOME);
  loadId++;
  setUpcoming(0);
  showCounts();
  showPage();
}

function showPage() {
  const loggedIn = Boolean(localStorage.getItem('token'));
  $('setup').hidden = loggedIn;
  $('feed-page').hidden = !loggedIn;
  $('logout').hidden = !loggedIn;
  $('search').hidden = !loggedIn;
  showUser();
  $('feed').replaceChildren();
  $('ratings-banner').hidden = true;
  $('login-note').hidden = !CLIENT_ID;
  $('own-client').hidden = Boolean(CLIENT_ID);
  $('client-id').hidden = Boolean(CLIENT_ID);
  $('client-id').required = !CLIENT_ID;
  $('redirect').textContent = redirectUrl();
  $('client-id').value = localStorage.getItem('clientId') || '';
}

// ---- feed ----

// start over from the newest post
function loadFeed() {
  showTitle();
  $('shorten').disabled = settings.type === 'list';
  // your messages are the same for both feeds
  $('scope').disabled = ['messages', 'fromYou'].includes(feedType());
  if (cards.length && Date.now() >= limitedUntil && Date.now() >= likesPausedUntil) $('banner').hidden = true;
  loadId++;
  $('check-new').textContent = 'Check new';
  $('check-error').textContent = '';
  seen = new Set();
  waiting = [];
  fetching = [];
  $('ratings-banner').hidden = true;
  cards = [];
  before = undefined;
  skip = [];
  videoObserver.disconnect();
  layoutFeed();
  loadMore();
}

// your name and picture at the top right
function saveUser(user) {
  localStorage.setItem('user', JSON.stringify(user));
  showUser();
}

function showUser() {
  const user = JSON.parse(localStorage.getItem('user') || 'null');
  $('user').hidden = !user;
  if (!user) return;
  $('user').href = user.siteUrl;
  $('user').replaceChildren(image(user.avatar.medium, 'avatar'), el('span', '', user.name));
}

// needed to load your messages and highlight your posts, only asked once
async function getUserId() {
  if (!localStorage.getItem('userId')) {
    const data = await api({ label: 'Get your account' }, '{ Viewer { id name siteUrl avatar { medium } } }');
    localStorage.setItem('userId', data.Viewer.id);
    saveUser(data.Viewer);
  }
  return Number(localStorage.getItem('userId'));
}

// on someone's page all messages are to them, so it's the same thing
function feedType() {
  return viewedName && settings.type === 'allMessages' ? 'messages' : settings.type;
}

// what to ask anilist for with the current filters
function feedFilters(userId, person) {
  const type = feedType();
  const messages = type === 'messages';
  const fromYou = type === 'fromYou';
  const following = !viewedName && !messages && !fromYou && settings.scope === 'following';
  const global = !viewedName && !messages && !fromYou && settings.scope === 'global';
  let types = TYPES[type];
  // the following feed and people's pages on anilist have messages in them too
  if (type === 'both' && !global) types = [...types, 'MESSAGE'];
  return {
    types,
    following: following || undefined,
    global: (global && type !== 'allMessages') || undefined, // this one leaves out messages
    userId: person?.id ?? (messages ? userId : undefined),
    messengerId: fromYou ? userId : undefined,
    onProfile: person ? true : undefined, // also says if you follow each other
  };
}

function setFeedBusy(busy) {
  $('more').disabled = busy;
  $('check-new').disabled = busy;
}

async function loadMore() {
  const id = loadId;
  const amount = Number(settings.perPage);

  setFeedBusy(true);
  $('more').hidden = false;
  $('feed-note').textContent = '';

  const requestsAfter = count => Math.ceil((amount - count) / 50) + (settings.ratings ? 1 : 0);
  setUpcoming(requestsAfter(0));

  const countBefore = cards.length;
  let loaded = 0;
  let hasMore = true;
  try {
    const userId = await getUserId();
    const person = viewedName ? await getPerson(viewedName) : null;
    if (id !== loadId) return;
    if (person) showProfile(person);
    // anilist gives 50 at most, so load them one by one and stop if there are no more posts
    while (loaded < amount && hasMore) {
      if (id !== loadId) return; // feed was changed or refreshed meanwhile
      const next = Math.min(loaded + 50, amount);
      $('more').textContent = amount > 50 ? `Loading ${next}/${amount}...` : 'Loading...';
      setUpcoming(requestsAfter(next));
      const logId = Date.now();
      const data = await api({ label: `Load posts, ${next}/${amount}`, id: logId, loadId: id }, FEED_QUERY, {
        ...feedFilters(userId, person),
        perPage: next - loaded,
        before,
        skip: skip.length ? skip : undefined,
      });
      if (id !== loadId) return;
      if (data.person) updateProfile(data.person);
      hasMore = addPosts(data.Page, userId);
      if (!hasMore) {
        updateLog(logId, { label: `Load posts, ${cards.length - countBefore}/${amount}`, detail: 'No more posts' });
      }
      loaded = next;
    }
    $('more').hidden = !hasMore;
    if (!hasMore) $('feed-note').textContent = seen.size ? 'No more posts' : 'No posts found';
    if (viewedName && !seen.size && follow?.isLocked && !follow.isFollowing) $('feed-note').textContent = 'This profile is private';
    $('more').textContent = 'Show more';
  } catch (err) {
    if (id !== loadId) return;
    const start = loaded ? `Only loaded ${loaded}/${amount} posts. ` : "Couldn't load posts. ";
    $('feed-note').textContent = start + failReason(err);
    $('more').textContent = loaded ? 'Show more' : 'Try again';
    $('more').hidden = Boolean(err.noUser);
    if (err.noUser) $('profile-user').replaceChildren(); // nobody to link to
  }
  setFeedBusy(false);
  setUpcoming(0);
  loadRatings().then(loadCards); // the ratings request can bring some of the cards too
}

// adds posts from after the feed was loaded to the top. it loads 50 at a time until it finds one
// that's already here, so nothing in between gets skipped
async function checkNew() {
  if (!cards.length) return loadFeed();
  const id = loadId;
  const MOST = 4; // requests
  const items = [];
  let next = {};
  let caughtUp = false;
  let result;

  setFeedBusy(true);
  $('check-new').textContent = 'Checking...';
  $('check-error').textContent = '';
  try {
    const userId = await getUserId();
    const person = viewedName ? await getPerson(viewedName) : null;
    for (let i = 0; i < MOST && !caughtUp; i++) {
      const data = await api({ label: 'Check for new posts', loadId: id }, FEED_QUERY, {
        ...feedFilters(userId, person),
        perPage: 50,
        before: next.before,
        skip: next.skip,
      });
      if (id !== loadId) return;
      if (data.person) updateProfile(data.person);
      const page = data.Page.activities.filter(item => item?.id && item.user);
      items.push(...page.filter(item => !items.some(other => other.id === item.id)));
      caughtUp = !data.Page.pageInfo.hasNextPage || page.some(item => seen.has(item.id));
      if (page.length) next = nextPage(page, items);
    }

    items.filter(item => seen.has(item.id)).forEach(updateCard);
    // if the top of the feed is on screen, stay there so you see the new ones
    const atTop = $('feed').getBoundingClientRect().top > 0;
    const top = window.scrollY;
    const newCards = makeCards(items, userId);
    newCards.forEach(removeReplaced);
    cards.unshift(...newCards);
    placeCards(newCards, true);
    if (atTop) window.scrollTo(0, top);
    else if (topCard) keepInPlace(topCard);
    result = newCards.length ? `${newCards.length} new` : 'No new posts';
    if (!caughtUp) showBanner(`More than ${newCards.length} new posts, so there's a gap after them. Refresh to get all of them.`);
  } catch (err) {
    if (id !== loadId) return;
    result = "Couldn't check";
    $('check-error').textContent = `Couldn't check for new posts, try again. (${failReason(err)})`;
  }
  setFeedBusy(false);
  loadRatings().then(loadCards);
  $('check-new').textContent = result;
  clearTimeout(checkTimer);
  checkTimer = setTimeout(() => { $('check-new').textContent = 'Check new'; }, 4000);
}

// "Watched episode 4 - 6" gets replaced by a new "4 - 7" post on anilist when they watch more,
// so take the old one out
function removeReplaced({ list }) {
  if (!list) return;
  const numbers = progress => progress.split(' - ').map(Number);
  const [start, end = start] = numbers(list.progress);
  const old = cards.find(card => {
    if (!card.list || card.list.userId !== list.userId || card.list.mediaId !== list.mediaId || card.list.status !== list.status) return false;
    const [oldStart, oldEnd = oldStart] = numbers(card.list.progress);
    return oldStart === start && oldEnd <= end;
  });
  // keep it if a like is still waiting or you're writing a reply
  if (!old || old.querySelector('.post > .like').disabled || [...old.querySelectorAll('textarea')].some(input => input.value)) return;
  cards.splice(cards.indexOf(old), 1);
  old.remove();
}

// likes that changed on a post that's already in the feed
function updateCard({ id, isLiked, likeCount, likes, replyCount, isLocked, text }) {
  const card = cards.find(item => item.activity.id === id);
  if (!card) return;
  Object.assign(card.activity, { replyCount, isLocked });
  card.syncReplies();
  if (text !== card.activity.text) { // it was edited
    card.activity.text = text;
    card.syncText();
  }
  if (card.querySelector('.post > .like').disabled) return;
  likeChanges.set(id, { isLiked, likeCount, likes });
  card.syncLike();
}

// skips posts that are already in the feed
function makeCards(items, userId) {
  rememberPeople(items.flatMap(item => [item.recipient, item.user]));
  // your own posts have your name and picture too, so this keeps them up to date for free
  const mine = items.find(item => item.user.id === userId);
  if (mine) saveUser(mine.user);
  return items.filter(item => !seen.has(item.id) && seen.add(item.id)).map(makeActivity);
}

// where to start the next page. it's a time instead of a page number, so new or deleted posts can't
// shift anything. it goes back over the last minute in case posts aren't perfectly in order,
// and skips the ones from it that are already loaded so they don't take up a spot
function nextPage(page, loaded) {
  const last = [...page].sort((a, b) => a.id - b.id).slice(0, 5); // a few, in case one has a weird time
  const before = Math.max(...last.map(item => item.createdAt)) + 60;
  return { before, skip: loaded.filter(item => item.createdAt < before).map(item => item.id) };
}

// returns if there are more posts after these
function addPosts({ activities, pageInfo }, userId) {
  const items = activities.filter(item => item?.id && item.user);
  if (!items.length) return false;
  const newCards = makeCards(items, userId);
  cards.push(...newCards);
  placeCards(newCards);

  if (!items.some(item => skip.includes(item.id))) {
    ({ before, skip } = nextPage(items, [...cards.map(card => card.activity), ...items]));
  } else {
    // anilist sent ones it was told to skip, so only go back to the same second
    const oldest = cards.at(-1).activity.createdAt;
    before = newCards.length || before > oldest + 1 ? oldest + 1 : oldest;
  }
  return pageInfo.hasNextPage;
}

// ---- someone's posts ----

// the page is /user/name or #user/name, so the back button and links work
function userUrl(name) {
  return (REAL_LINKS ? '/user/' : '#user/') + encodeURIComponent(name);
}

function openUser(name) {
  history.pushState(null, '', userUrl(name));
  showRoute();
}

function nameFromUrl() {
  const match = location.hash.match(/^#user\/(.+)/) || (REAL_LINKS && location.pathname.match(/^\/user\/([^/]+)/));
  try {
    const name = match ? decodeURIComponent(match[1]) : '';
    return people.get(name.toLowerCase())?.name || name; // with the right capital letters if they're known
  } catch {
    return ''; // broken link
  }
}

// only the newest 3000 are kept
function rememberPeople(users) {
  const savedNames = new Map([...people].map(([key, user]) => [user.id, key]));
  for (const user of users) {
    if (!user?.avatar) continue;
    const { id, name, siteUrl, avatar } = user;
    people.delete(savedNames.get(id)); // they could have a new name now
    people.delete(name.toLowerCase()); // so it goes to the end
    savedNames.set(id, name.toLowerCase());
    people.set(name.toLowerCase(), { id, name, siteUrl, avatar });
  }
  localStorage.setItem('people', JSON.stringify([...people.values()].slice(-3000)));
}

async function getPerson(name) {
  const known = people.get(name.toLowerCase());
  if (known) return known;
  try {
    const query = 'query ($name: String) { User(name: $name) { id name siteUrl avatar { medium } } }';
    const data = await api({ label: `Find user ${name}` }, query, { name });
    rememberPeople([data.User]);
    return data.User;
  } catch (err) {
    if (!/not found/i.test(err.message)) throw err;
    const error = new Error(`There is no AniList user named ${name}.`);
    error.noUser = true;
    throw error;
  }
}

// the name of the browser tab
function showTitle() {
  const messages = TYPES[feedType()][0] === 'MESSAGE';
  let title = '';
  if (viewedName) title = messages ? `${viewedName}'s messages` : viewedName;
  else if (messages) title = 'Messages';
  else if (settings.scope === 'global') title = 'Global';
  document.title = title ? `${title} · AniFeed` : 'AniFeed';
}

// turns #user/name into /user/name, and fixes capital letters
function fixLink() {
  const name = nameFromUrl();
  if (name && !location.href.endsWith(userUrl(name))) history.replaceState(null, '', userUrl(name));
}

// before the person is found this only knows the name that was searched
function showProfile(person = people.get(viewedName.toLowerCase())) {
  $('profile').hidden = !viewedName;
  document.body.classList.toggle('on-profile', Boolean(viewedName));
  $('scope-label').hidden = Boolean(viewedName);
  $('type').querySelector('[value=messages]').textContent = viewedName ? 'Messages to them' : 'Messages to you';
  $('type').querySelector('[value=allMessages]').hidden = Boolean(viewedName);
  $('type').value = feedType();
  $('shorten').disabled = settings.type === 'list'; // no text to shorten
  showTitle();
  $('profile-user').replaceChildren();
  $('profile-user').href = person?.siteUrl || 'https://anilist.co/user/' + encodeURIComponent(viewedName);
  if (person) $('profile-user').append(image(person.avatar.medium, 'avatar'));
  $('profile-user').append(person?.name || viewedName);
  if (!person || follow?.id !== person.id) showFollow(null); // not known yet
}

// their name and picture could have changed since they were saved
function updateProfile(person) {
  rememberPeople([person]);
  if (person.name !== viewedName) {
    viewedName = person.name;
    history.replaceState(null, '', userUrl(person.name));
  }
  showProfile(person);
  showFollow(person);
}

function showFollow(user) {
  follow = user;
  const isYou = String(user?.id) === localStorage.getItem('userId');
  $('follow').hidden = !user || isYou;
  $('follows-you').hidden = !user?.isFollower || isYou;
  $('follow-error').textContent = '';
  if (!user) return;
  let text = 'Follow';
  if (user.isFollowing) text = 'Unfollow';
  else if (user.isFollowRequested) text = 'Cancel request';
  else if (user.isLocked) text = 'Request to follow';
  else if (user.isFollower) text = 'Follow back';
  $('follow').textContent = text;
  $('follow').classList.toggle('blue-button', !user.isFollowing && !user.isFollowRequested);
}

async function toggleFollow() {
  const user = follow;
  const cancel = !user.isFollowing && user.isFollowRequested;
  const action = cancel ? 'Cancel request to' : user.isFollowing ? 'Unfollow' : 'Follow';
  $('follow').disabled = true;
  $('follow-error').textContent = '';
  try {
    const data = await api({ label: `${action} ${$('profile-user').textContent}` }, cancel ? CANCEL_REQUEST_QUERY : FOLLOW_QUERY, { id: user.id });
    if (!data.user) throw new Error('AniList returned an empty response.');
    if (follow?.id === user.id) showFollow(data.user); // still on their page
  } catch (err) {
    if (follow?.id === user.id) $('follow-error').textContent = `That didn't work. ${err.message}`;
  }
  $('follow').disabled = false;
}

// runs when the address changes
function showRoute() {
  fixLink();
  const name = nameFromUrl();
  if (!localStorage.getItem('token') || name === viewedName) return;
  if (!viewedName) saveHome();
  viewedName = name;
  showProfile();
  window.scrollTo(0, 0);
  if (name || !restoreHome()) loadFeed();
}

function goHome(event) {
  event.preventDefault();
  if (!viewedName) return window.scrollTo(0, 0);
  history.pushState(null, '', HOME);
  showRoute();
}

// keeps the home feed, so going back to it doesn't cost any requests
function saveHome() {
  homeFeed = {
    cards, seen, before, skip,
    waiting: [...fetching, ...waiting],
    hasMore: !$('more').hidden,
    filters: settings.scope + settings.type,
    top: window.scrollY > 200 ? cards.find(card => card.getBoundingClientRect().bottom > 100) : null,
  };
}

// returns false if it has to load again
function restoreHome() {
  if (!homeFeed?.cards.length || homeFeed.filters !== settings.scope + settings.type) return false;
  loadId++;
  setUpcoming(0);
  $('check-new').textContent = 'Check new';
  ({ cards, seen, before, skip, waiting } = homeFeed);
  fetching = [];
  $('scope').disabled = ['messages', 'fromYou'].includes(feedType());
  $('ratings-banner').hidden = true;
  $('feed-note').textContent = homeFeed.hasMore ? '' : 'No more posts';
  $('more').hidden = !homeFeed.hasMore;
  setFeedBusy(false);
  $('more').textContent = 'Show more';
  // things that changed while it was away
  cards.forEach(card => {
    card.classList.toggle('unlikeable', unlikeable.has(Number(card.dataset.user)));
    card.syncLike();
    card.querySelectorAll('.markdown video').forEach(video => videoObserver.observe(video));
  });
  layoutFeed();
  homeFeed.top?.scrollIntoView();
  homeFeed = null;
  loadRatings();
  return true;
}

// ---- layout ----

// 1rem in pixels, also the gap between posts
function remSize() {
  return parseFloat(getComputedStyle(document.documentElement).fontSize);
}

// columns are at least 30rem wide
function columnCount() {
  const rem = remSize();
  return Math.max(1, Math.floor(($('feed').clientWidth + rem) / (31 * rem)));
}

// puts every post in again, for when the view or the number of columns changes
function layoutFeed() {
  const collage = settings.view === 'collage';
  document.body.classList.toggle('collage', collage);
  document.body.classList.toggle('grid', settings.view === 'grid');
  document.body.classList.toggle('small-posts', settings.view !== 'list');
  columns = [];
  if (collage) {
    for (let i = columnCount(); i > 0; i--) columns.push(el('div', 'column'));
  }
  $('feed').replaceChildren(...columns);
  placeCards(cards);
}

// by the hide settings, they don't do anything on someone's own page
function isHidden(card) {
  if (viewedName) return false;
  return (settings.hideOwn && card.classList.contains('mine'))
    || (settings.hideUnlikeable && card.classList.contains('unlikeable'));
}

// if you can still like this post. ones where the like is still waiting don't count,
// but they do again if it fails
function isUnliked(card) {
  if (card.classList.contains('unlikeable') || isHidden(card)) return false;
  return !card.isLiked() && !card.querySelector('.post > .like').disabled;
}

// how many posts are loaded and how many of them you haven't liked
function showCounts() {
  const loggedIn = Boolean(localStorage.getItem('token'));
  const shown = cards.filter(card => !isHidden(card)).length;
  const digits = String(cards.length).length;
  $('loaded').textContent = `${shown < cards.length ? pad(`(${shown})`, digits + 2) + ' ' : ''}${cards.length} loaded`;
  $('loaded').hidden = !loggedIn;
  const unliked = String(cards.filter(isUnliked).length);
  $('unliked').textContent = `${unliked} unliked`;
  $('unliked').dataset.space = pad('', digits - unliked.length);
  $('unliked').hidden = !settings.countUnliked || !loggedIn;
}

// goes to the newest unliked post
$('unliked').onclick = () => {
  const card = cards.find(isUnliked);
  if (card) scrollToCard(card);
};

// a few tries because posts only get their real size once they're on screen
function scrollToCard(card, tries = 5) {
  const fits = card.offsetHeight < window.innerHeight - document.querySelector('header').offsetHeight * 2;
  card.scrollIntoView({ block: fits ? 'center' : 'start' }); // the top if it's too tall to center
  if (tries > 1) requestAnimationFrame(() => scrollToCard(card, tries - 1));
}

function placeCards(list, atTop = false) {
  showCounts();
  if (!columns.length) {
    list.forEach(card => { card.style.containIntrinsicHeight = ''; });
    if (atTop) $('feed').prepend(...list);
    else $('feed').append(...list);
    return;
  }

  // measure them all at once, then each one goes in the shortest column
  const gap = remSize();
  const heights = columns.map(column => (atTop ? 0 : column.offsetHeight));
  const added = columns.map(() => []);
  list.forEach(card => card.classList.add('measure'));
  columns[0].append(...list);
  const sizes = list.map(card => card.offsetHeight);
  list.forEach((card, i) => {
    const shortest = heights.indexOf(Math.min(...heights));
    if (sizes[i]) heights[shortest] += sizes[i] + gap; // hidden ones have no height
    added[shortest].push(card);
    card.style.containIntrinsicHeight = sizes[i] ? `auto ${sizes[i]}px` : '';
    card.classList.remove('measure');
  });
  columns.forEach((column, i) => {
    if (atTop) column.prepend(...added[i]);
    else column.append(...added[i]);
  });
}

// remembers which post is at the top of the screen and where, for when the window changes size
let topCard = null;
let scrollTimer;
let checkTimer;
let lastWidth = window.innerWidth;

window.addEventListener('scroll', () => {
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(() => {
    topCard = null;
    if (window.scrollY < 200) return;
    const line = document.querySelector('header').offsetHeight;
    let closest = Infinity;
    for (const card of cards) {
      const { top, height } = card.getBoundingClientRect();
      if (!height || Math.abs(top - line) >= closest) continue;
      closest = Math.abs(top - line);
      topCard = { card, top };
    }
  }, 150);
});

window.addEventListener('resize', () => {
  if (window.innerWidth === lastWidth) return; // phones do this when the address bar hides
  lastWidth = window.innerWidth;
  if (columns.length && columns.length !== columnCount()) layoutFeed();
  if (topCard) keepInPlace(topCard);
});

// without this it jumps to the top of the page. it takes a few tries
// because the posts around it only get their real size once they're on screen
function keepInPlace({ card, top }, tries = 5) {
  if (!card.isConnected) return;
  window.scrollBy(0, card.getBoundingClientRect().top - top);
  if (tries > 1) requestAnimationFrame(() => keepInPlace({ card, top }, tries - 1));
}

// ---- anime and manga cards ----

const CARD_NAMES = { TV: 'TV', OVA: 'OVA', ONA: 'ONA', TV_SHORT: 'TV Short', NOVEL: 'Light Novel' };
const WEEK = 7 * DAY;
const noCardInfo = new Set(); // deleted ones, so they aren't asked for every time
const notFree = new Set(); // were in a request that failed, so they only get asked for separately
let cardInfo = {};
let loadingCards = false;
try {
  const saved = JSON.parse(localStorage.getItem('cardInfo')) || {};
  cardInfo = Object.fromEntries(Object.entries(saved).filter(([, info]) => Date.now() - info.time < WEEK));
} catch {}

function cardId(card) {
  return Number(card.href.match(/\/(?:anime|manga)\/(\d+)/)[1]);
}

// NOT_YET_RELEASED -> Not Yet Released
function cardName(value) {
  return CARD_NAMES[value] || value.toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase());
}

function fillCard(card) {
  const info = cardInfo[cardId(card)];
  if (!info) return;
  const small = card.querySelector('small');
  if (info.title) card.querySelector('strong').textContent = info.title;
  if (info.about) small.textContent = info.about;
  if (info.genres) {
    const box = el('span', 'media-info');
    small.replaceWith(box);
    box.append(small, el('small', 'genres', info.genres));
  }
  card.classList.add('filled');
}

// the ones on the page that have no info yet
function missingCards() {
  const ids = new Set();
  document.querySelectorAll('.media-card:not(.filled)').forEach(card => {
    fillCard(card);
    const id = cardId(card);
    if (!card.classList.contains('filled') && !noCardInfo.has(id)) ids.add(id);
  });
  return [...ids].slice(0, 50);
}

// asks for the ones that are still missing, usually 1 request. only if the setting is on
async function loadCards() {
  if (!settings.cardDetails || loadingCards) return;
  loadingCards = true;
  try {
    for (let ids = missingCards(); ids.length; ids = missingCards()) {
      const data = await api({ label: 'Load anime and manga details', loadId }, ONLY_CARDS_QUERY, { cards: ids });
      saveCards(ids, data.cards.media);
    }
  } catch {} // it's in the log, and they get asked for again with the next request
  loadingCards = false;
}

function saveCards(ids, media) {
  for (const item of media) {
    const when = item.season && item.seasonYear ? `${cardName(item.season)} ${item.seasonYear}` : item.startDate?.year;
    const about = [item.format && cardName(item.format), item.status && cardName(item.status), when,
      item.averageScore && `${item.averageScore}%`];
    cardInfo[item.id] = {
      title: item.title?.userPreferred,
      about: about.filter(Boolean).join(' · '),
      genres: (item.genres || []).join(', '),
      time: Date.now(),
    };
  }
  ids.filter(id => !cardInfo[id]).forEach(id => noCardInfo.add(id));
  document.querySelectorAll('.media-card:not(.filled)').forEach(fillCard);

  // only the newest 1000 are kept, and scores change so ask again after a week
  const newest = Object.entries(cardInfo)
    .filter(([, info]) => Date.now() - info.time < WEEK)
    .sort((a, b) => b[1].time - a[1].time)
    .slice(0, 1000);
  try {
    localStorage.setItem('cardInfo', JSON.stringify(Object.fromEntries(newest)));
  } catch {} // storage is full, they still work until you refresh
}

// ---- ratings ----

const RATED = ['completed', 'rewatched', 'reread', 'dropped'];

// gets the ratings for every post that is waiting for one, usually in 1 request
async function loadRatings() {
  if (!settings.ratings || !waiting.length) return;
  const id = loadId;
  const posts = waiting;
  waiting = [];
  fetching = posts;
  $('ratings-banner').hidden = true;

  const unique = list => [...new Set(list)];
  const users = unique(posts.map(post => post.userId));
  const media = unique(posts.map(post => post.mediaId));
  // an hour of room in case the times don't line up exactly
  const oldest = Math.min(...posts.map(post => post.time)) - 3600;
  let left = posts;
  let unrated = 0;
  try {
    // anilist gives every match between these users and media, not just the ones in the feed.
    // newest first means the ones we need are at the start and it can stop early
    for (let page = 1; left.length; page++) {
      const logId = Date.now();
      const data = await api({ label: 'Load ratings', id: logId }, RATINGS_QUERY, { page, users, media });
      if (id !== loadId) return;
      for (const entry of data.Page.mediaList) {
        const matches = post => post.userId === entry.userId && post.mediaId === entry.mediaId;
        left.filter(matches).forEach(post => {
          if (!entry.score) unrated++;
          setRating(post, entry);
        });
        left = left.filter(post => !matches(post));
      }
      fetching = left;
      const detail = `${posts.length - left.length}/${posts.length} ratings fetched`;
      updateLog(logId, { detail: unrated ? `${detail}, ${unrated} didn't give a score` : detail });

      const last = data.Page.mediaList.at(-1);
      if (!data.Page.pageInfo.hasNextPage || !last || last.updatedAt < oldest) break;
    }
    left.forEach(clearRating); // private or removed from their list
    fetching = [];
  } catch (err) {
    if (id !== loadId) return;
    waiting.push(...left);
    fetching = [];
    $('ratings-error').textContent = `Couldn't load ${left.length} ${left.length === 1 ? 'rating' : 'ratings'}. ${failReason(err)}`;
    $('ratings-banner').hidden = false;
    showRetry();
  }
}

function setRating(post, { score, repeat, user }) {
  clearRating(post);
  if (!score) return;
  const format = user.mediaListOptions.scoreFormat;
  post.node.append(el('span', 'score ' + scoreColor(score, format), scoreText(score, format)));
  // times they rewatched or reread it, the score is the same one
  if (repeat && !post.dropped) {
    post.node.append(' ', el('span', 'repeat', repeat === 1 ? post.again : `${post.again} ${repeat}`));
  }
}

function clearRating(post) {
  post.node.textContent = '';
  post.node.classList.remove('pending');
}

// retry only works once the limit has reset
function showRetry() {
  const seconds = Math.ceil((limitedUntil - Date.now()) / 1000);
  $('ratings-retry').disabled = seconds > 0;
  $('ratings-retry').textContent = seconds > 0 ? `Retry in ${seconds}s` : 'Retry';
}

$('ratings-retry').onclick = loadRatings;
$('ratings-close').onclick = () => {
  waiting.forEach(clearRating); // don't try these again
  waiting = [];
  $('ratings-banner').hidden = true;
};

function scoreColor(score, format) {
  const max = { POINT_100: 100, POINT_5: 5, POINT_3: 3 }[format] || 10;
  if (score / max >= 0.75) return 'good';
  return score / max >= 0.5 ? 'okay' : 'bad';
}

function scoreText(score, format) {
  if (format === 'POINT_100') return score + '/100';
  if (format === 'POINT_5') return score + '★';
  if (format === 'POINT_3') return ['🙁', '😐', '🙂'][score - 1];
  return score + '/10';
}

// videos only load and play while they are on screen
const videoObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting) target.play().catch(() => {});
    else target.pause();
  }
});

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function link(href, text, className) {
  const a = el('a', className, text);
  a.href = href;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

function image(src, className) {
  const img = el('img', className);
  img.src = src;
  img.alt = '';
  img.loading = 'lazy';
  return img;
}

function userPicture(user) {
  const a = link(user.siteUrl, '', 'avatar-link');
  a.title = user.name;
  a.append(image(user.avatar.medium, 'avatar'));
  return a;
}

function makeActivity(activity) {
  const card = el('article', 'activity');
  const post = el('div', 'post');
  const isMine = String(activity.user.id) === localStorage.getItem('userId');
  if (isMine) card.classList.toggle('mine', feedType() !== 'fromYou'); // or they'd all be yellow
  else if (mentionsYou(activity.text)) card.classList.add('mentioned');
  // not when you're only looking at messages to you, same reason
  else if (feedType() !== 'messages' && String(activity.recipient?.id) === localStorage.getItem('userId')) card.classList.add('to-you');
  card.dataset.user = activity.user.id;
  card.classList.toggle('unlikeable', unlikeable.has(activity.user.id));
  const isText = activity.type !== 'ANIME_LIST' && activity.type !== 'MANGA_LIST';
  const body = el('div', 'body');
  const top = el('div', 'top');

  const time = link(activity.siteUrl, timeAgo(activity.createdAt), 'time');
  time.dataset.at = activity.createdAt;
  time.title = new Date(activity.createdAt * 1000).toLocaleString();
  const names = el('div', 'names');
  names.append(link(activity.user.siteUrl, activity.user.name));
  if (activity.recipient) {
    names.append('→', link(activity.recipient.siteUrl, activity.recipient.name));
    if (activity.isPrivate) names.append(el('span', 'private', 'Private'));
  }
  top.append(userPicture(activity.user), names, time);
  body.append(top);

  if (isText) {
    let text = makeText(activity.text);
    let showMore = makeShowMore(text);
    body.append(text, showMore);
    card.syncText = () => {
      const newText = makeText(activity.text);
      const button = makeShowMore(newText);
      if (text.classList.contains('full')) button.click();
      text.replaceWith(newText);
      showMore.replaceWith(button);
      text = newText;
      showMore = button;
    };
  } else {
    const line = el('p', 'progress', listText(activity));
    if (activity.media) {
      const cover = link(activity.media.siteUrl, '', 'cover-link');
      cover.title = activity.media.title.userPreferred;
      cover.append(image(activity.media.coverImage.medium, 'cover'));
      post.append(cover);
      const className = activity.type === 'MANGA_LIST' ? 'manga' : '';
      line.append(link(activity.media.siteUrl, activity.media.title.userPreferred, className));
      if (RATED.includes(activity.status)) {
        const rating = el('span', 'rating pending');
        rating.append(el('span', 'score', 'x/10')); // until the real one loads
        line.append(' ', rating);
        waiting.push({
          userId: activity.user.id,
          mediaId: activity.media.id,
          time: activity.createdAt,
          dropped: activity.status === 'dropped',
          again: activity.type === 'MANGA_LIST' ? 'reread' : 'rewatch',
          node: rating,
        });
      }
    }
    body.append(line);
  }

  const actions = el('div', 'actions');
  const error = el('span', 'error');
  const open = link(activity.siteUrl, '', 'open');
  open.title = 'Open this post on AniList';
  open.append(icon('M14 4h6v6M20 4l-9 9M18 14v6H4V6h6'), 'AniList');
  const replies = makeRepliesButton(activity, card);
  card.syncReplies = replies.sync;
  actions.append(open, replies, error);
  body.append(actions);
  const like = makeLikeButton(activity, 'ACTIVITY', error);
  card.activity = activity;
  if (activity.media && activity.progress) {
    card.list = { userId: activity.user.id, mediaId: activity.media.id, status: activity.status, progress: activity.progress };
  }
  card.syncLike = like.sync;
  card.isLiked = () => activity.isLiked;
  post.append(body, like);
  card.append(post);
  return card;
}

function mentionsYou(text) {
  const name = JSON.parse(localStorage.getItem('user') || 'null')?.name;
  if (!name || !text) return false;
  return new RegExp(`(?<![\\w@/])@${name}(?![a-z0-9])`, 'i').test(text);
}

function makeText(markdown) {
  const text = renderMarkdown(markdown || '');
  text.querySelectorAll('.media-card').forEach(fillCard);
  text.className = 'markdown';
  text.querySelectorAll('video').forEach(video => videoObserver.observe(video));
  return text;
}

// long posts are cut off if the setting is on, this opens them
function makeShowMore(text) {
  const button = el('button', 'show-more', 'Show more');
  button.onclick = () => {
    const full = text.classList.toggle('full');
    button.textContent = full ? 'Show less' : 'Show more';
    // the top of a long post can be way above the screen when it gets short again
    if (!full) button.closest('.activity').scrollIntoView({ block: 'nearest' });
  };
  cutObserver.observe(text);
  return button;
}

const cutObserver = new ResizeObserver(entries => {
  for (const { target } of entries) {
    if (!target.classList.contains('full')) target.classList.toggle('cut', target.scrollHeight > target.clientHeight + 1);
  }
});

// "Watched episode 5 of " or "Plans to read "
function listText({ status, progress }) {
  const text = status[0].toUpperCase() + status.slice(1);
  // finished rewatches have a number too, but it's just the episode count
  return progress && /episode|chapter/.test(status) ? `${text} ${progress} of ` : text + ' ';
}

// remembers if someone can get likes, and updates all of their posts
function setUnlikeable(userId, value) {
  if (unlikeable.has(userId) === value) return;
  if (value) unlikeable.add(userId);
  else unlikeable.delete(userId);
  localStorage.setItem('unlikeable', JSON.stringify([...unlikeable]));
  cards.filter(card => card.dataset.user === String(userId)).forEach(card => {
    card.classList.toggle('unlikeable', value);
  });
  showCounts();
}

// type is ACTIVITY or ACTIVITY_REPLY
function makeLikeButton(item, type, error) {
  const button = el('button', 'like');
  error.setAttribute('role', 'status');

  const update = () => {
    button.replaceChildren(el('span', 'heart', '♥'), String(item.likeCount));
    button.classList.toggle('liked', item.isLiked);
    button.setAttribute('aria-pressed', item.isLiked);
    button.setAttribute('aria-label', `Like, ${item.likeCount} likes`);
    button.title = (item.likes || []).map(user => user.name).join('\n');
  };

  button.onclick = async () => {
    const action = item.isLiked ? 'unlike' : 'like';
    const info = logInfo(item.isLiked ? 'Unlike' : 'Like', item, type === 'ACTIVITY' ? 'post' : 'reply');
    button.disabled = true;
    showCounts();
    error.textContent = '';
    try {
      // only change the button to what anilist says it is now
      const data = await api(info, LIKE_QUERY, { id: item.id, type }, true);
      if (typeof data.ToggleLikeV2?.isLiked !== 'boolean') throw new Error('AniList returned an empty response.');
      item.isLiked = data.ToggleLikeV2.isLiked;
      item.likeCount = data.ToggleLikeV2.likeCount ?? item.likeCount;
      // anilist doesn't send the list of names back here, so change it ourselves
      const userId = Number(localStorage.getItem('userId'));
      item.likes = (item.likes || []).filter(user => user.id !== userId);
      if (item.isLiked) {
        saveLikeTime();
        item.likes.push({ id: userId, name: 'You' });
        setUnlikeable(item.user.id, false);
      }
      if (type === 'ACTIVITY') {
        likeChanges.set(item.id, { isLiked: item.isLiked, likeCount: item.likeCount, likes: item.likes });
      }
      update();
    } catch (err) {
      error.textContent = `Couldn't ${action} this. ${err.message}`;
      if (/cannot currently receive likes/i.test(err.message)) setUnlikeable(item.user.id, true);
    }
    button.disabled = false;
    showCounts();
  };

  // for when the same post was liked somewhere else on the site
  button.sync = () => {
    Object.assign(item, likeChanges.get(item.id));
    update();
  };

  update();
  return button;
}

// ---- replies ----

// opens and closes the replies under a post, they load the first time
function makeRepliesButton(activity, card) {
  const button = el('button', 'show-replies');
  let section;

  const update = () => {
    button.textContent = `${activity.replyCount} ${activity.replyCount === 1 ? 'reply' : 'replies'}`;
    button.classList.toggle('has-replies', activity.replyCount > 0);
    button.setAttribute('aria-expanded', Boolean(section && !section.hidden));
  };

  button.onclick = async () => {
    if (section) {
      section.hidden = !section.hidden;
    } else {
      // wait for the replies before opening, so they don't push the reply box down
      button.disabled = true;
      button.textContent = 'Loading...';
      section = makeReplies(activity, update);
      await section.loaded;
      card.append(section);
      button.disabled = false;
    }
    update();
  };

  button.sync = () => {
    if (!button.disabled) update();
  };

  update();
  return button;
}

function makeReplies(activity, updateCount) {
  const section = el('div', 'replies');
  const list = el('div');
  const note = el('p', 'error');
  const buttons = el('div', 'reply-buttons');
  const more = el('button', '', 'Show more replies');
  const refresh = el('button', '', 'Refresh replies');
  let rows = new Map(); // every reply that is showing, by id
  let page = 1;

  const getPage = async number => {
    const data = await api(logInfo('Load replies on', activity, 'post'), REPLIES_QUERY, { id: activity.id, page: number });
    return data.Page;
  };

  const add = reply => {
    if (!reply?.user || rows.has(reply.id)) return;
    reply.siteUrl = activity.siteUrl; // replies don't have their own link
    rows.set(reply.id, makeReply(reply));
    list.append(rows.get(reply.id));
  };

  const load = async () => {
    more.disabled = refresh.disabled = true;
    more.hidden = false;
    more.textContent = 'Loading...';
    note.textContent = '';
    try {
      const { activityReplies, pageInfo } = await getPage(page);
      rememberPeople(activityReplies.map(reply => reply?.user));
      activityReplies.forEach(add);
      page++;
      more.textContent = 'Show more replies';
      more.hidden = !pageInfo.hasNextPage;
      setTimeout(loadCards); // after they are on the page
    } catch (err) {
      note.textContent = "Couldn't load replies. " + err.message;
      more.textContent = 'Try again';
    }
    more.disabled = refresh.disabled = false;
  };

  // loads the same pages again, and any new ones if all of them were showing
  const reload = async () => {
    const hadAll = more.hidden;
    more.disabled = refresh.disabled = true;
    refresh.textContent = 'Loading...';
    note.textContent = '';
    try {
      const replies = [];
      let next = 1;
      let hasMore = true;
      while (hasMore && (next < page || hadAll || next === 1)) {
        const { activityReplies, pageInfo } = await getPage(next);
        replies.push(...activityReplies);
        hasMore = pageInfo.hasNextPage;
        next++;
      }
      const old = rows;
      rows = new Map();
      list.replaceChildren();
      for (const reply of replies) {
        const row = old.get(reply?.id);
        // a like is still waiting on this one, so keep it how it is
        if (row?.querySelector('.like').disabled) {
          rows.set(reply.id, row);
          list.append(row);
        } else {
          add(reply);
        }
      }
      page = next;
      more.hidden = !hasMore;
      more.textContent = 'Show more replies';
      if (!hasMore) activity.replyCount = rows.size;
      updateCount();
    } catch (err) {
      note.textContent = "Couldn't refresh replies. " + err.message;
    }
    refresh.textContent = 'Refresh replies';
    more.disabled = refresh.disabled = false;
  };

  more.onclick = load;
  refresh.onclick = reload;
  buttons.append(more, refresh);
  section.append(list, note, buttons);
  if (activity.isLocked) {
    section.append(el('p', '', 'Replies are locked on this post.'));
  } else {
    section.append(makeReplyForm(activity, reply => {
      activity.replyCount++;
      updateCount();
      add(reply);
    }));
  }

  if (activity.replyCount > 0) section.loaded = load();
  else more.hidden = true;
  return section;
}

function makeReply(reply) {
  const row = el('div', 'reply');
  const isMine = String(reply.user.id) === localStorage.getItem('userId');
  row.classList.toggle('my-reply', isMine);
  row.classList.toggle('mentioned', !isMine && mentionsYou(reply.text));
  const top = el('div', 'top');
  const error = el('span', 'error');
  const time = link(reply.siteUrl, timeAgo(reply.createdAt), 'time');
  time.dataset.at = reply.createdAt;
  time.title = new Date(reply.createdAt * 1000).toLocaleString();
  top.append(userPicture(reply.user), link(reply.user.siteUrl, reply.user.name, 'name'),
    time, makeLikeButton(reply, 'ACTIVITY_REPLY', error));
  row.append(top, makeText(reply.text), error);
  return row;
}

function makeReplyForm(activity, onSent) {
  const form = el('form', 'reply-form');
  const input = el('textarea');
  const send = el('button', '', 'Reply');
  const error = el('span', 'error');
  input.placeholder = 'Write a reply';
  input.setAttribute('aria-label', 'Write a reply');
  input.required = true;
  input.rows = 2;

  // shows what the reply will look like, waits a bit so it's not redone for every letter
  const preview = el('div', 'preview');
  const showPreview = () => {
    preview.hidden = !input.value.trim();
    if (!preview.hidden) preview.replaceChildren(el('strong', '', 'Preview'), makePreview(input.value.trim()));
  };
  let previewTimer;
  preview.hidden = true;
  input.oninput = () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(showPreview, 200);
  };

  form.onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim()) return;
    send.disabled = true;
    input.disabled = true;
    error.textContent = '';
    try {
      // emojis are sent as html codes since anilist can break on them
      const text = input.value.trim().replace(/[\u{10000}-\u{10FFFF}]/gu, char => `&#${char.codePointAt(0)};`);
      const data = await api(logInfo('Reply to', activity, 'post'), SAVE_REPLY_QUERY, { id: activity.id, text });
      if (!data.SaveActivityReply) throw new Error('AniList returned an empty response.');
      onSent(data.SaveActivityReply);
      input.value = '';
      showPreview();
    } catch (err) {
      // what you typed stays in the box
      error.textContent = "Couldn't send your reply. " + err.message;
    }
    send.disabled = false;
    input.disabled = false;
  };

  form.append(makeToolbar(input), input, preview, send, error);
  return form;
}

function makePreview(text) {
  const box = el('div', 'preview-box');
  const top = el('div', 'top');
  const user = JSON.parse(localStorage.getItem('user') || 'null');
  if (user) top.append(userPicture(user), link(user.siteUrl, user.name));
  box.append(top, makeText(text));
  return box;
}

function timeAgo(seconds) {
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - seconds));
  if (diff < 60) return 'just now';
  if (diff < 3600) return Math.floor(diff / 60) + 'm ago';
  if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
  return Math.floor(diff / 86400) + 'd ago';
}

// so "5m ago" doesn't stay that forever
function updateTimes() {
  document.querySelectorAll('.time[data-at]').forEach(time => {
    const text = timeAgo(Number(time.dataset.at));
    if (time.textContent !== text) time.textContent = text;
  });
}

// ---- media preview ----

// hovering an anime/manga card shows the whole preview image, or only the genres if the details setting is on
function showPreview(event) {
  const card = event.target.closest?.(settings.cardDetails ? '.media-card:not(.filled)' : '.media-card');
  const img = card?.querySelector('img');
  $('preview').hidden = !img;
  if (!img) return;
  $('preview').src = img.src;
  const box = card.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = $('preview');
  const below = box.bottom + 8;
  $('preview').style.left = Math.max(8, Math.min(box.left, innerWidth - width - 8)) + 'px';
  $('preview').style.top = (below + height < innerHeight ? below : box.top - height - 8) + 'px';
}

// ---- start ----

document.addEventListener('mouseover', showPreview);
document.addEventListener('scroll', () => { $('preview').hidden = true; }, { passive: true });

function setupControl(id, key) {
  $(id).value = settings[key];
  $(id).onchange = () => {
    settings[key] = $(id).value;
    localStorage.setItem('settings', JSON.stringify(settings));
    loadFeed();
  };
}

$('view').value = settings.view;
$('view').onchange = () => {
  settings.view = $('view').value;
  localStorage.setItem('settings', JSON.stringify(settings));
  layoutFeed(); // nothing has to load again
};

// these only change how loaded posts look
function setupCheckbox(id, onChange) {
  $(id).checked = settings[id];
  $(id).onchange = () => {
    settings[id] = $(id).checked;
    localStorage.setItem('settings', JSON.stringify(settings));
    onChange();
  };
  onChange();
}

setupCheckbox('highlight', () => document.body.classList.toggle('highlight-own', settings.highlight));
setupCheckbox('mentions', () => document.body.classList.toggle('highlight-mentions', settings.mentions));
setupCheckbox('outline', () => document.body.classList.toggle('outline-unliked', settings.outline));
setupCheckbox('unlikeable', () => document.body.classList.toggle('highlight-unlikeable', settings.unlikeable));
setupCheckbox('hideUnlikeable', () => {
  document.body.classList.toggle('hide-unlikeable', settings.hideUnlikeable);
  $('unlikeable').disabled = settings.hideUnlikeable; // nothing to highlight
  layoutFeed(); // so collage doesn't have gaps
});
setupCheckbox('hideOwn', () => {
  document.body.classList.toggle('hide-own', settings.hideOwn);
  $('highlight').disabled = settings.hideOwn;
  layoutFeed();
});
setupCheckbox('countUnliked', showCounts);
setupCheckbox('shorten', () => {
  document.body.classList.toggle('shorten', settings.shorten);
  layoutFeed(); // the heights changed
});
setupCheckbox('disableLinks', () => {}); // checked when something is clicked
setupCheckbox('ratings', () => {
  // loaded ratings are only hidden, so turning it back on is free
  document.body.classList.toggle('hide-ratings', !settings.ratings);
  $('ratings-banner').hidden = true;
  loadRatings();
});
setupCheckbox('cardDetails', () => {
  document.body.classList.toggle('card-details', settings.cardDetails);
  loadCards();
});

setupControl('scope', 'scope');
setupControl('type', 'type');
setupControl('per-page', 'perPage');
$('login-form').onsubmit = login;
$('logout').onclick = logout;
$('more').onclick = loadMore;
$('refresh').onclick = loadFeed;
$('check-new').onclick = checkNew;
$('follow').onclick = toggleFollow;

// auxclick is the middle mouse button
function blockLink(event) {
  if (settings.disableLinks && event.target.closest('a')) event.preventDefault();
}
$('feed').addEventListener('click', blockLink);
$('feed').addEventListener('auxclick', blockLink);

$('logo').onclick = goHome;
$('home').onclick = goHome;
function searchedName() {
  return $('search-name').value.trim().replace(/^@/, '');
}

// suggests people who are already known, so it's free. what you typed is always first,
// then names that start with it, then the ones that only have it somewhere. both alphabetical
function showSuggestions() {
  const typed = searchedName();
  const search = typed.toLowerCase();
  const matches = [...people.keys()].filter(name => name.includes(search) && name !== search).sort();
  const names = [...matches.filter(name => name.startsWith(search)), ...matches.filter(name => !name.startsWith(search))];
  $('suggestions').hidden = !typed;
  $('suggestions').scrollTop = 0;
  if (!typed) return;
  const users = [people.get(search) || { name: typed }, ...names.map(name => people.get(name))];
  $('suggestions').replaceChildren(...users.map(user => {
    const row = el('a');
    row.href = userUrl(user.name);
    row.append(user.avatar ? image(user.avatar.medium, 'avatar') : el('span', 'avatar'), el('span', '', user.name));
    row.onclick = event => {
      if (event.ctrlKey || event.metaKey || event.shiftKey) return; // new tab or window
      event.preventDefault();
      closeSearch();
      openUser(user.name);
    };
    return row;
  }));
}

function closeSearch() {
  $('search-name').value = '';
  $('search-name').blur();
  $('suggestions').hidden = true;
}

$('search-name').oninput = showSuggestions;
$('search-name').onfocus = showSuggestions;
$('search-name').onblur = () => { $('suggestions').hidden = true; };
$('suggestions').onmousedown = event => event.preventDefault(); // or it closes before the click
$('search-name').onkeydown = event => {
  if (event.key === 'Escape') $('suggestions').hidden = true;
  if (!['ArrowDown', 'ArrowUp'].includes(event.key) || $('suggestions').hidden) return;
  event.preventDefault();
  const rows = [...$('suggestions').children];
  const current = rows.findIndex(row => row.classList.contains('selected'));
  const next = event.key === 'ArrowDown' ? current + 1 : current - 1;
  rows[current]?.classList.remove('selected');
  // going past the end goes back to what you typed
  const selected = rows[next === -2 ? rows.length - 1 : next];
  selected?.classList.add('selected');
  selected?.scrollIntoView({ block: 'nearest' });
};
$('search').onsubmit = event => {
  event.preventDefault();
  const selected = $('suggestions').hidden ? null : $('suggestions').querySelector('.selected');
  const name = searchedName();
  if (selected) return selected.click();
  if (!name) return;
  closeSearch();
  openUser(name);
};
history.scrollRestoration = 'manual'; // going back scrolls by itself, see restoreHome
window.addEventListener('popstate', showRoute);

showLimit();
setInterval(showLimit, 1000);
setInterval(updateTimes, 60000);
// another tab used some requests
window.addEventListener('storage', event => {
  if (event.key !== 'limit' || !event.newValue) return;
  limit = JSON.parse(event.newValue);
  showLimit();
});
readLoginRedirect();
fixLink();
showPage();
if (localStorage.getItem('token')) {
  viewedName = nameFromUrl();
  showProfile();
  loadFeed();
}
