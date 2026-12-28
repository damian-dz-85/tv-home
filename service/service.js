// TV Home service (TizenBrew "serviceFile").
// TizenBrew evaluates this file on the TV with an old Node (4.x) inside a vm that
// has the `tizen` object. The page (served by TizenBrew on 127.0.0.1:8081) has no
// `tizen`, so it calls this service for everything that needs the TV or a
// token: apps, Samsung's Continue Watching feed, Home Assistant, Jellyfin,
// live TV lists and stream checks. ES5 only, built-in modules only.
//
// Security:
// - Everything except the phone setup page answers 127.0.0.1 only, and only
//   requests with the X-TVHome header (browsers allow that header only from
//   the launcher page, after a CORS preflight).
// - The page never sends URLs or payloads to open: it sends a key, and this
//   service looks up what that key stands for from data it fetched itself.
// - Home Assistant actions are limited to the one entity set as "control".
// - The phone setup page needs the 6-digit code shown on the TV; 5 wrong codes
//   lock saving until the service restarts. Tokens are never sent back out.
// - Every outgoing request has a timeout and a response size cap.

var http = require('http');
var https = require('https');
var url = require('url');
var qs = require('querystring');
var os = require('os');
var fs = require('fs');
var net = require('net');
var crypto = require('crypto');

var PORT = 8197; // TizenBrew uses 8081, TizenTube 8085/8095
var PAGE_ORIGINS = ['http://127.0.0.1:8081'];
// WHY: lets the page be tried on a computer against this service; never set on the TV
if (typeof process !== 'undefined' && process.env && process.env.TVHOME_DEV_ORIGIN) PAGE_ORIGINS.push(process.env.TVHOME_DEV_ORIGIN);
var MAX_BODY = 32768;
var MAX_RESPONSE = 3000000;
var CODE = String(Math.floor(100000 + Math.random() * 900000));
var badCodes = 0;
var config = {};
var configVersion = 0;
var targets = {}; // key -> what it stands for; see remember()
var targetCount = 0;

// Store IDs key Samsung's feed; app IDs are what we launch. 2018-era TVs carry
// older store IDs, so each app lists both.
var APPS = {
  // The built-in apps come first: the store copies on a 2018 TV are older and
  // either aren't signed in (YouTube) or crash (Netflix).
  youtube: { name: 'YouTube', ids: ['com.samsung.tv.cobalt-yt', '9Ur5IzDKqV.TizenYouTube'], store: ['111299001912'] },
  netflix: { name: 'Netflix', ids: ['org.tizen.netflix-app', 'RN1MCdNq8t.Netflix'], store: ['3201907018807', '11101200001'] },
  prime: { name: 'Prime Video', ids: ['evKhCgZelL.AmazonIgnitionLauncher2', 'org.tizen.primevideo'], store: ['3201512006785', '3201910019365'] },
  disney: { name: 'Disney+', ids: ['MCmYXNxgcu.DisneyPlus', '3201901017640'], store: ['3201901017640'] },
  skyshowtime: { name: 'SkyShowtime', ids: ['3202208028071'], store: ['3202208028071'] },
  canal: { name: 'CANAL+', ids: ['3202010022094'], store: ['3202010022094'] }
};
var FEED = 'http://127.0.0.1:9013/?module=EBHelper&func=GetItems';
var PLAYLISTS = { tam: 'https://raw.githubusercontent.com/iptv-org/iptv/gh-pages/languages/tam.m3u', eng: 'https://raw.githubusercontent.com/iptv-org/iptv/gh-pages/languages/eng.m3u' };
var LANG_NAME = { tam: 'Tamil', eng: 'English' };

// --- helpers ----------------------------------------------------------------

function rand() { return Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10); }

function remember(value) {
  // Keys are random and the map is capped, so stale keys simply expire.
  if (++targetCount > 20000) { targets = {}; targetCount = 1; }
  var key = rand();
  targets[key] = value;
  return key;
}

var BASE_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

function send(res, status, body, origin) {
  var h = { 'Content-Type': 'application/json; charset=utf-8' };
  for (var k in BASE_HEADERS) h[k] = BASE_HEADERS[k];
  if (origin) h['Access-Control-Allow-Origin'] = origin;
  res.writeHead(status, h);
  res.end(JSON.stringify(body));
}

function sendHtml(res, status, html) {
  var h = { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'" };
  for (var k in BASE_HEADERS) h[k] = BASE_HEADERS[k];
  res.writeHead(status, h);
  res.end(html);
}

function isLocal(req) {
  var a = (req.socket && req.socket.remoteAddress) || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function lanIp() {
  var ifs = os.networkInterfaces();
  for (var name in ifs) for (var i = 0; i < ifs[name].length; i++) {
    var a = ifs[name][i];
    if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return null;
}

function str(v, max) { return typeof v === 'string' ? v.slice(0, max) : ''; }
function num(v) { v = typeof v === 'string' ? parseFloat(v) : v; return typeof v === 'number' && isFinite(v) && v >= 0 ? v : 0; }
function webUrl(v) { return typeof v === 'string' && /^https?:\/\/[^\s"'<>\\]+$/i.test(v) && v.length < 2000 ? v : ''; }
function baseUrl(v) { v = String(v || '').replace(/\s+/g, '').replace(/\/+$/, ''); return /^https?:\/\/[A-Za-z0-9.\-:\[\]]+$/.test(v) ? v : ''; }
function isId(v) { return /^[0-9a-fA-F-]{32,36}$/.test(String(v || '')); }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function readBody(req, cb) {
  var d = '', over = false;
  req.on('data', function (c) { if (over) return; d += c; if (d.length > MAX_BODY) { over = true; req.destroy(); } });
  req.on('end', function () { if (!over) cb(d); });
}

// GET/POST with timeout, redirect following and a size cap. raw=true returns text.
// insecure=true skips certificate checks: only for public, credential-free data
// (channel lists, stream checks, Internet Archive), because the TV's 2018 Node
// doesn't trust today's certificate authorities.
function request(method, target, headers, body, cb, opts) {
  opts = opts || {};
  var done = false, redirects = opts.redirects || 0;
  function finish(err, data, status) { if (!done) { done = true; cb(err, data, status); } }
  var u = url.parse(target);
  var mod = u.protocol === 'https:' ? https : http;
  var h = { 'User-Agent': 'Mozilla/5.0 (SMART-TV; Tizen 4.0) TVHome' };
  for (var k in (headers || {})) h[k] = headers[k];
  var payload = body == null ? null : JSON.stringify(body);
  if (payload) { h['Content-Type'] = 'application/json'; h['Content-Length'] = Buffer.byteLength(payload); }
  var r = mod.request({ hostname: u.hostname, port: u.port, path: u.path, method: method, headers: h, rejectUnauthorized: !opts.insecure }, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects < 4) {
      res.resume(); done = true;
      return request(method, url.resolve(target, res.headers.location), headers, body, cb, { raw: opts.raw, peek: opts.peek, timeout: opts.timeout, insecure: opts.insecure, redirects: redirects + 1 });
    }
    var d = '';
    res.setEncoding('utf8');
    res.on('data', function (c) {
      d += c;
      if (opts.peek && d.length >= opts.peek) { r.abort(); return finish(null, d, res.statusCode); }
      if (d.length > MAX_RESPONSE) { r.abort(); finish(new Error('response too large')); }
    });
    res.on('end', function () {
      if (res.statusCode >= 400) return finish(new Error('HTTP ' + res.statusCode), null, res.statusCode);
      if (opts.raw) return finish(null, d, res.statusCode);
      if (!d) return finish(null, null, res.statusCode);
      try { finish(null, JSON.parse(d), res.statusCode); } catch (e) { finish(new Error('bad JSON')); }
    });
  });
  r.on('error', function (e) { finish(e); });
  r.setTimeout(opts.timeout || 7000, function () { r.abort(); finish(new Error('timeout')); });
  if (payload) r.write(payload);
  r.end();
}

function getJson(target, headers, cb) { request('GET', target, headers, null, cb); }

// Runs fn(item, done) for every item, at most `limit` at a time, then all(results).
function pool(items, limit, fn, all) {
  var out = [], next = 0, running = 0, finished = 0;
  if (!items.length) return all(out);
  function launch() {
    while (running < limit && next < items.length) {
      (function (i) {
        running++;
        fn(items[i], function (v) { out[i] = v; running--; finished++; if (finished === items.length) all(out); else launch(); });
      })(next++);
    }
  }
  launch();
}

function hasTizen() { return typeof tizen !== 'undefined' && tizen && tizen.application; }

// --- Home Assistant ---------------------------------------------------------

var haCache = null, haAt = 0;
var haKind = {}; // entity id -> 'toggle' | 'press' | 'reading', from the last answer
var MAX_ENTITIES = 24;
var PRESS = { scene: 'turn_on', script: 'turn_on', button: 'press', input_button: 'press' };

// Locks, alarms, doors and gates are shown but can't be operated from the TV,
// because anyone with the remote could.
function kindOf(s) {
  var d = s.entity_id.split('.')[0], cls = (s.attributes || {}).device_class;
  if (d === 'light' || d === 'switch' || d === 'input_boolean' || d === 'fan') return 'toggle';
  if (d === 'cover') return cls === 'garage' || cls === 'gate' || cls === 'door' ? 'reading' : 'toggle';
  return PRESS[d] ? 'press' : 'reading';
}

var PL = { on: 'Wł.', off: 'Wył.', open: 'Otwarte', closed: 'Zamknięte', opening: 'Otwieranie', closing: 'Zamykanie', unavailable: 'Niedostępne', unknown: 'Nieznane',
  home: 'W domu', not_home: 'Poza domem', locked: 'Zamknięty', unlocked: 'Otwarty', playing: 'Odtwarza', paused: 'Pauza', idle: 'Bezczynny', standby: 'Czuwanie',
  heat: 'Grzanie', cool: 'Chłodzenie', auto: 'Auto', disarmed: 'Rozbrojony', armed_home: 'Uzbrojony', armed_away: 'Uzbrojony', armed_night: 'Uzbrojony', triggered: 'ALARM' };
var PL_BIN = { door: ['Otwarte', 'Zamknięte'], window: ['Otwarte', 'Zamknięte'], opening: ['Otwarte', 'Zamknięte'], garage_door: ['Otwarte', 'Zamknięte'],
  motion: ['Ruch', 'Brak ruchu'], occupancy: ['Ktoś jest', 'Pusto'], presence: ['Ktoś jest', 'Pusto'], moisture: ['Zalanie!', 'Sucho'], smoke: ['Dym!', 'OK'], gas: ['Gaz!', 'OK'],
  battery: ['Słaba', 'OK'], connectivity: ['Połączono', 'Rozłączono'], problem: ['Problem', 'OK'], lock: ['Otwarty', 'Zamknięty'] };

function stateText(s) {
  var d = s.entity_id.split('.')[0], a = s.attributes || {}, v = String(s.state);
  if (v === 'unavailable' || v === 'unknown') return PRESS[d] && v === 'unknown' ? 'Uruchom' : PL[v];
  if (PRESS[d]) return 'Uruchom';
  if (d === 'climate' && a.current_temperature != null) return round1(a.current_temperature) + '°';
  if (d === 'binary_sensor' && PL_BIN[a.device_class]) return PL_BIN[a.device_class][v === 'on' ? 0 : 1];
  if (/^-?[0-9]+(\.[0-9]+)?$/.test(v)) return round1(v);
  return PL[v] || v.slice(0, 40);
}

function haHeaders() { return { Authorization: 'Bearer ' + config.haToken }; }
function round1(v) { return String(Math.round(parseFloat(v) * 10) / 10); }

function haValues(cb) {
  if (config.haOff || !config.haUrl || !config.haToken) return cb(null, { values: [], control: null, notice: null });
  if (haCache && Date.now() - haAt < 8000) return cb(null, haCache);
  getJson(config.haUrl + '/api/states', haHeaders(), function (err, list) {
    if (err) return cb(err);
    if (!Array.isArray(list)) return cb(new Error('unexpected reply'));
    var byId = {};
    list.forEach(function (s) { if (s && s.entity_id) byId[s.entity_id] = s; });
    haKind = {};
    var values = (config.haEntities || []).map(function (e) {
      var s = byId[e.id];
      if (!s) return { id: e.id, label: e.label, value: 'Brak encji', kind: 'reading' };
      var kind = kindOf(s), off = s.state === 'unavailable';
      haKind[e.id] = kind;
      return { id: e.id, label: e.label, value: stateText(s), unit: off ? '' : (s.attributes || {}).unit_of_measurement || '', kind: off ? 'reading' : kind,
        on: kind === 'toggle' && (s.state === 'on' || s.state === 'open' || s.state === 'opening') };
    });
    var control = null, c = config.haControl && byId[config.haControl];
    if (c) {
      var ca = c.attributes || {};
      control = { name: config.haControlLabel || ca.friendly_name || 'AC', on: c.state !== 'off' && c.state !== 'unavailable', mode: c.state,
        target: ca.temperature != null ? num(ca.temperature) : null, now: ca.current_temperature != null ? num(ca.current_temperature) : null,
        min: num(ca.min_temp) || 16, max: num(ca.max_temp) || 30, step: num(ca.target_temp_step) || 1 };
    }
    var notice = null, n = config.haNotice && byId[config.haNotice];
    if (n && n.state && n.state !== 'unknown' && n.state !== 'unavailable') notice = { text: str(n.state, 255), at: str(n.last_changed, 40) };
    haCache = { values: values, control: control, notice: notice };
    haAt = Date.now();
    cb(null, haCache);
  });
}

// Switches or starts one of the entities the user picked, nothing else.
function haEntity(id, cb) {
  var mine = (config.haEntities || []).some(function (e) { return e.id === id; }), d = id.split('.')[0];
  if (config.haOff || !mine) return cb(new Error('encja nie jest na liście'));
  if (!haKind[id]) return haValues(function (err) { err ? cb(err) : haKind[id] ? haEntity(id, cb) : cb(new Error('brak encji w Home Assistant')); });
  if (haKind[id] === 'reading') return cb(new Error('tej encji nie można przełączać z TV'));
  request('POST', config.haUrl + '/api/services/' + d + '/' + (haKind[id] === 'press' ? PRESS[d] : 'toggle'), haHeaders(), { entity_id: id }, function (err) { haAt = 0; cb(err); });
}

// Only the control entity, only these actions.
function haAction(what, value, cb) {
  if (config.haOff || !config.haControl || !/^climate\.[a-z0-9_]+$/.test(config.haControl)) return cb(new Error('no control entity set'));
  var body = { entity_id: config.haControl }, service;
  if (what === 'on') service = 'turn_on';
  else if (what === 'off') service = 'turn_off';
  else if (what === 'temp') {
    var t = parseFloat(value);
    if (!isFinite(t) || t < 16 || t > 30) return cb(new Error('temperature out of range'));
    service = 'set_temperature'; body.temperature = t;
  } else return cb(new Error('unknown action'));
  request('POST', config.haUrl + '/api/services/climate/' + service, haHeaders(), body, function (err) { haAt = 0; cb(err); });
}

// --- Samsung Continue Watching feed ------------------------------------------
// Apps that support it publish records to a TV-local helper on port 9013. One
// request per app store ID with an `app_id` header. Each record carries a
// `payload` the app understands when opened with a PAYLOAD app-control.
// Method learned from AeroTizen (MIT), createSamsungContinueWatchingProvider.ts.

var feedDiag = {};

function samsungFeed(appKey, cb) {
  var app = APPS[appKey], tried = 0;
  function next() {
    if (tried >= app.store.length) return cb([]);
    var storeId = app.store[tried++];
    request('GET', FEED + '&_k=' + rand(), { app_id: storeId }, null, function (err, records) {
      feedDiag[app.name + ' ' + storeId] = err ? err.message : Array.isArray(records) ? records.length + ' records' : 'not a list';
      if (err || !Array.isArray(records)) return next();
      var seen = {}, out = [];
      records.slice(0, 100).forEach(function (r) {
        if (!r || typeof r !== 'object' || String(r.app_id) !== storeId) return;
        var title = str(r.content_title, 200), cid = str(r.content_id, 300), payload = str(r.payload, 16000);
        if (!title || !cid || !payload || seen[cid]) return;
        seen[cid] = true;
        var dur = num(r.duration), pos = num(r.playback), ts = num(r.timestamp);
        if (ts > 1e11) ts = ts / 1000;
        out.push({
          key: remember({ kind: 'samsung', app: appKey, payload: payload }), source: app.name, title: title,
          sub: num(r.season) && num(r.episode) ? 'Season ' + num(r.season) + ' · Episode ' + num(r.episode) : '',
          pct: dur > 0 ? Math.min(100, Math.round(pos / dur * 100)) : 0,
          left: dur > pos ? Math.round((dur - pos) / (dur > 100000 ? 60000 : 60)) : 0,
          ts: ts, img: webUrl(r.background_url) || webUrl(r.thumbnail_url) || webUrl(r.image_url), action: 'open'
        });
      });
      if (!out.length && tried < app.store.length) return next();
      cb(out);
    }, { timeout: 4000 });
  }
  next();
}

// --- Jellyfin ---------------------------------------------------------------

var jfUserId = null;
var LIBS = { tamil: 'Tamil Movies', english: 'English Movies', hindi: 'Hindi Movies', shows: 'Shows' };
var libIds = null;

// Jellyfin 10.11+ only accepts this header (X-Emby-Token and api_key are refused).
function jfHeaders() { return { Authorization: 'MediaBrowser Client="TV Home", Device="Samsung TV", DeviceId="tvhome", Version="0.1.0", Token="' + config.jfKey + '"' }; }
function jfOn() { return config.jfUrl && config.jfKey; }

function jfUser(cb) {
  if (jfUserId) return cb(null, jfUserId);
  getJson(config.jfUrl + '/Users', jfHeaders(), function (err, users) {
    if (err) return cb(err);
    if (!Array.isArray(users)) return cb(new Error('unexpected reply'));
    var want = String(config.jfUser || '').toLowerCase();
    var u = users.filter(function (x) { return String(x.Name).toLowerCase() === want; })[0] || users[0];
    if (!u || !isId(u.Id)) return cb(new Error('no Jellyfin user'));
    jfUserId = u.Id;
    cb(null, jfUserId);
  });
}

// File names like "www.Site.com - Film (2015)[720p HD - AVC]" -> "Film (2015)"
function cleanTitle(t) {
  t = String(t || '').replace(/^www\.[^\s]+\s*-\s*/i, '').replace(/\[[^\]]*\]/g, '').replace(/\b(720p|1080p|480p|HDRip|WEB-?DL|BluRay|x264|x265|HEVC|AAC|ESubs|Untouched)\b.*$/i, '');
  return t.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Untitled';
}

function jfImage(it, wide) {
  var tag = it.ImageTags || {};
  if (wide) {
    if (it.BackdropImageTags && it.BackdropImageTags.length) return it.Id + '/Images/Backdrop';
    if (it.ParentBackdropItemId) return it.ParentBackdropItemId + '/Images/Backdrop';
    if (tag.Thumb) return it.Id + '/Images/Thumb';
  }
  if (tag.Primary) return it.Id + '/Images/Primary';
  if (it.SeriesId && it.SeriesPrimaryImageTag) return it.SeriesId + '/Images/Primary';
  return null;
}

function jfCard(it, forget) {
  if (!it || !isId(it.Id)) return null;
  var ep = it.Type === 'Episode', ud = it.UserData || {};
  var ticks = num(it.RunTimeTicks), pos = num(ud.PlaybackPositionTicks);
  var wide = jfImage(it, true), poster = jfImage(it, false);
  return {
    key: remember({ kind: 'jf', id: it.Id, type: it.Type, pos: pos, runtime: ticks }), source: 'Jellyfin',
    title: cleanTitle(ep ? it.SeriesName : it.Name),
    sub: ep ? 'Season ' + (it.ParentIndexNumber || '?') + ' · Episode ' + (it.IndexNumber || '?') : String(it.ProductionYear || ''),
    pct: ud.PlayedPercentage ? Math.round(ud.PlayedPercentage) : 0,
    left: ticks > pos && pos > 0 ? Math.round((ticks - pos) / 600000000) : 0,
    ts: ud.LastPlayedDate ? Date.parse(ud.LastPlayedDate) / 1000 : 0,
    img: wide ? config.jfUrl + '/Items/' + wide + '?maxWidth=640&quality=70' : '',
    poster: poster ? config.jfUrl + '/Items/' + poster + '?maxHeight=360&quality=70' : '',
    backdrop: wide ? config.jfUrl + '/Items/' + wide + '?maxWidth=1280&quality=60' : '',
    action: it.Type === 'Series' ? 'browse' : 'play', forget: !!forget
  };
}

var FIELDS = '&Fields=PrimaryImageAspectRatio,ProductionYear&EnableImageTypes=Primary,Backdrop,Thumb&ImageTypeLimit=1';

function jfLists(cb) {
  if (!jfOn()) return cb({ resume: [], next: [], latest: [] });
  jfUser(function (err, uid) {
    if (err) return cb({ resume: [], next: [], latest: [], error: err.message });
    getJson(config.jfUrl + '/UserItems/Resume?userId=' + uid + '&MediaTypes=Video&Limit=12' + FIELDS, jfHeaders(), function (e1, resume) {
      getJson(config.jfUrl + '/Shows/NextUp?userId=' + uid + '&Limit=12' + FIELDS, jfHeaders(), function (e2, next) {
        getJson(config.jfUrl + '/Items/Latest?userId=' + uid + '&Limit=16' + FIELDS, jfHeaders(), function (e3, latest) {
          cb({
            resume: (resume && resume.Items || []).map(function (it) { return jfCard(it, true); }).filter(Boolean),
            next: (next && next.Items || []).map(function (it) { return jfCard(it); }).filter(Boolean),
            latest: (Array.isArray(latest) ? latest : []).map(function (it) { return jfCard(it); }).filter(Boolean),
            error: e1 && e2 && e3 ? e1.message : ''
          });
        });
      });
    });
  });
}

function jfLibraryIds(uid, cb) {
  if (libIds) return cb(null, libIds);
  getJson(config.jfUrl + '/UserViews?userId=' + uid, jfHeaders(), function (err, v) {
    if (err) return cb(err);
    var out = {};
    (v && v.Items || []).forEach(function (lib) {
      for (var k in LIBS) if (LIBS[k].toLowerCase() === String(lib.Name).toLowerCase()) out[k] = lib.Id;
      if (!out[lib.Id]) out['lib:' + lib.Id] = lib.Name;
    });
    libIds = out;
    cb(null, out);
  });
}

// One page of a library, or the episodes of a series.
function jfBrowse(cat, start, cb) {
  if (!jfOn()) return cb(new Error('Jellyfin not set up'));
  jfUser(function (err, uid) {
    if (err) return cb(err);
    var parent = null;
    if (cat.indexOf('series:') === 0) {
      var t = targets[cat.slice(7)];
      if (!t || t.kind !== 'jf') return cb(new Error('series expired'));
      return getJson(config.jfUrl + '/Shows/' + t.id + '/Episodes?userId=' + uid + FIELDS, jfHeaders(), function (e, eps) {
        if (e) return cb(e);
        cb(null, { total: eps.TotalRecordCount || 0, items: (eps.Items || []).map(function (it) { return jfCard(it); }).filter(Boolean) });
      });
    }
    jfLibraryIds(uid, function (e, ids) {
      if (e) return cb(e);
      parent = ids[cat];
      if (!parent) return cb(new Error('library not found: ' + (LIBS[cat] || cat)));
      var type = cat === 'shows' ? 'Series' : 'Movie';
      getJson(config.jfUrl + '/Items?userId=' + uid + '&ParentId=' + parent + '&IncludeItemTypes=' + type + '&Recursive=true&SortBy=DateCreated&SortOrder=Descending&StartIndex=' + (start | 0) + '&Limit=60' + FIELDS,
        jfHeaders(), function (e2, page) {
          if (e2) return cb(e2);
          cb(null, { total: page.TotalRecordCount || 0, items: (page.Items || []).map(function (it) { return jfCard(it); }).filter(Boolean) });
        });
    });
  });
}

var sessions = {}; // key -> { id, sid }

function jfPlay(t, cb) {
  jfUser(function (err, uid) {
    if (err) return cb(err);
    var sid = rand();
    var src = config.jfUrl + '/Videos/' + t.id + '/master.m3u8?MediaSourceId=' + t.id + '&VideoCodec=h264&AudioCodec=aac,mp3,ac3&MaxStreamingBitrate=40000000&AllowVideoStreamCopy=true&AllowAudioStreamCopy=true&EnableAutoStreamCopy=true' +
      '&PlaySessionId=' + sid + '&DeviceId=tvhome&ApiKey=' + encodeURIComponent(config.jfKey) + (t.pos ? '&StartTimeTicks=' + t.pos : '');
    var key = remember({ kind: 'jfsession', id: t.id, sid: sid, runtime: t.runtime || 0 });
    request('POST', config.jfUrl + '/Sessions/Playing', jfHeaders(), { ItemId: t.id, MediaSourceId: t.id, PlaySessionId: sid, PositionTicks: t.pos || 0, CanSeek: true, PlayMethod: 'Transcode' }, function () {});
    cb(null, { url: src, live: false, start: t.pos ? t.pos / 1e7 : 0, session: key, uid: uid });
  });
}

// Progress goes two ways: the session report (so Jellyfin shows "now playing")
// and the user's own item data, because a session opened with an API key
// belongs to no user and Jellyfin would otherwise save no resume position.
function jfReport(key, event, seconds, paused, cb) {
  var s = targets[key];
  if (!s || s.kind !== 'jfsession') return cb(new Error('no session'));
  var ticks = Math.round(num(seconds) * 1e7);
  request('POST', config.jfUrl + (event === 'stop' ? '/Sessions/Playing/Stopped' : '/Sessions/Playing/Progress'), jfHeaders(),
    { ItemId: s.id, MediaSourceId: s.id, PlaySessionId: s.sid, PositionTicks: ticks, IsPaused: !!paused }, function () {});
  jfUser(function (err, uid) {
    if (err) return cb(err);
    var body = { PlaybackPositionTicks: ticks, LastPlayedDate: new Date().toISOString() };
    if (s.runtime && ticks > s.runtime * 0.92) { body.Played = true; body.PlaybackPositionTicks = 0; }
    if (ticks < 600000000 && !body.Played) return cb(null); // under a minute: don't add it to Continue
    request('POST', config.jfUrl + '/UserItems/' + s.id + '/UserData?userId=' + uid, jfHeaders(), body, function (e) {
      if (event === 'stop') mediaAt = 0;
      cb(e);
    });
  });
}

// "Remove from Continue watching": reset the saved position (item stays unwatched).
function jfForget(t, cb) {
  jfUser(function (err, uid) {
    if (err) return cb(err);
    request('POST', config.jfUrl + '/UserItems/' + t.id + '/UserData?userId=' + uid, jfHeaders(), { PlaybackPositionTicks: 0 }, function (e) { mediaAt = 0; cb(e); });
  });
}

// --- Free classics (Internet Archive, public domain) -------------------------

function archiveBrowse(start, cb) {
  var page = Math.floor((start | 0) / 60) + 1;
  request('GET', 'https://archive.org/advancedsearch.php?q=collection%3Afeature_films+AND+mediatype%3Amovies&fl%5B%5D=identifier&fl%5B%5D=title&fl%5B%5D=year&sort%5B%5D=downloads+desc&rows=60&page=' + page + '&output=json', {}, null, function (err, j) {
    if (err) return cb(err);
    var docs = j && j.response && j.response.docs || [];
    cb(null, { total: Math.min(600, j.response.numFound || 0), items: docs.filter(function (d) { return /^[A-Za-z0-9._-]{1,120}$/.test(d.identifier); }).map(function (d) {
      return { key: remember({ kind: 'archive', id: d.identifier }), source: 'Free classic', title: str(String(d.title || d.identifier), 120), sub: d.year ? String(d.year) : 'Public domain',
        poster: 'https://archive.org/services/img/' + d.identifier, img: 'https://archive.org/services/img/' + d.identifier, action: 'play' };
    }) });
  }, { insecure: true });
}

function archivePlay(t, cb) {
  request('GET', 'https://archive.org/metadata/' + t.id + '/files', {}, null, function (err, j) {
    if (err) return cb(err);
    var files = j && j.result || [];
    // The largest MP4 is the best copy; "_512kb.mp4" is the archive's small preview.
    var mp4 = files.filter(function (f) { return /\.mp4$/i.test(f.name); }).sort(function (a, b) { return num(b.size) - num(a.size); })[0];
    if (!mp4) return cb(new Error('no playable file'));
    cb(null, { url: 'https://archive.org/download/' + t.id + '/' + encodeURIComponent(mp4.name), live: false, start: 0 });
  }, { insecure: true });
}

// --- Live TV ----------------------------------------------------------------

var live = {};          // lang -> { at, channels: [{ name, logo, group, url, id }] }
var health = {};        // stream url -> { ok, at }
var HEALTH_TTL = 6 * 3600 * 1000;
var checking = {};      // category id -> true while checking

function parseM3u(text, lang) {
  var out = [], lines = text.split(/\r?\n/), meta = null;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i].trim();
    if (l.indexOf('#EXTINF') === 0) {
      var title = l.slice(l.lastIndexOf(',') + 1);
      var res = parseInt((title.match(/\((\d{3,4})p\)/) || [])[1], 10) || 0;
      var name = title.replace(/\s*\(\d+p\)/g, '').replace(/\s*\[[^\]]*\]/g, '').trim();
      var logo = (l.match(/tvg-logo="([^"]*)"/) || [])[1] || '';
      var groups = ((l.match(/group-title="([^"]*)"/) || [])[1] || 'General').split(';').map(function (g) { g = g.trim(); return !g || g === 'Undefined' ? 'General' : str(g, 40); });
      meta = { name: str(name, 80) || 'Channel', logo: webUrl(logo), group: groups[0], groups: groups, lang: lang, res: res };
    } else if (meta && /^https?:\/\//i.test(l)) {
      meta.url = l; meta.id = lang + out.length; out.push(meta); meta = null;
    } else if (l && l.charAt(0) !== '#') meta = null;
  }
  return out;
}

function liveList(lang, cb) {
  var c = live[lang];
  if (c && Date.now() - c.at < HEALTH_TTL) return cb(null, c.channels);
  request('GET', PLAYLISTS[lang], {}, null, function (err, text) {
    if (err) return c ? cb(null, c.channels) : cb(err);
    live[lang] = { at: Date.now(), channels: parseM3u(text, lang) };
    cb(null, live[lang].channels);
  }, { raw: true, timeout: 20000, insecure: true });
}

function liveCategories(cb) {
  var cats = [], left = 2, failed = '';
  ['tam', 'eng'].forEach(function (lang) {
    liveList(lang, function (err, chs) {
      if (err) failed = err.message;
      else {
        var counts = {};
        chs.forEach(function (ch) { ch.groups.forEach(function (g) { counts[g] = (counts[g] || 0) + 1; }); });
        var groups = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
        if (lang === 'tam') cats.push({ id: 'tam:*', lang: 'Tamil', name: 'All Tamil', count: chs.length });
        groups.forEach(function (g) { cats.push({ id: lang + ':' + g, lang: LANG_NAME[lang], name: g, count: counts[g] }); });
      }
      if (--left === 0) {
        cats.sort(function (a, b) { return a.lang === b.lang ? 0 : a.lang === 'Tamil' ? -1 : 1; });
        cb(cats.length ? null : new Error(failed || 'no channels'), cats);
      }
    });
  });
}

// Does the stream answer with a playlist or media right now?
function probe(ch, done) {
  var h = health[ch.url];
  if (h && Date.now() - h.at < HEALTH_TTL) return done(h.ok);
  request('GET', ch.url, {}, null, function (err, text, status) {
    var ok = !err && status < 400 && (/#EXTM3U/.test(text || '') || !/^\s*</.test(text || ''));
    health[ch.url] = { ok: ok, at: Date.now() };
    done(ok);
  }, { raw: true, peek: 512, timeout: 5000, insecure: true });
}

function cardForChannel(ch) {
  // One key per channel, so repeated guide polls don't grow the key map.
  if (!ch.key || !targets[ch.key]) ch.key = remember({ kind: 'live', url: ch.url, name: ch.name, group: ch.group, lang: ch.lang });
  return { key: ch.key, title: ch.name, res: ch.res ? (ch.res >= 2000 ? '4K' : ch.res >= 1000 ? '1080p' : ch.res + 'p') : '',
    sub: LANG_NAME[ch.lang] + ' · ' + ch.group, logo: ch.logo, source: 'Live', action: 'play', live: true };
}

// Channels in a category that answered. Starts checks in the background and
// reports progress, so the guide can fill in while the rest are still checked.
function liveCategory(id, cb) {
  var lang = id.slice(0, 3), group = id.slice(4);
  if (!PLAYLISTS[lang]) return cb(new Error('unknown category'));
  liveList(lang, function (err, chs) {
    if (err) return cb(err);
    var list = chs.filter(function (ch) { return group === '*' || ch.groups.indexOf(group) >= 0; }).slice(0, 400);
    var pending = list.filter(function (ch) { var h = health[ch.url]; return !h || Date.now() - h.at >= HEALTH_TTL; });
    if (pending.length && !checking[id]) {
      checking[id] = true;
      pool(pending, 12, probe, function () { checking[id] = false; });
    }
    var ok = list.filter(function (ch) { var h = health[ch.url]; return h && h.ok && Date.now() - h.at < HEALTH_TTL; });
    // Sharpest first; channels without a label sit with the 720p ones.
    ok.sort(function (a, b) { return (b.res || 720) - (a.res || 720) || (a.id < b.id ? -1 : 1); });
    cb(null, { total: list.length, checked: list.length - pending.length, done: !pending.length, items: ok.map(cardForChannel) });
  });
}

function markDead(t) { if (t && t.kind === 'live') health[t.url] = { ok: false, at: Date.now() }; }

// --- media rows ------------------------------------------------------------

var mediaCache = null, mediaAt = 0;

function media(force, cb) {
  if (!force && mediaCache && Date.now() - mediaAt < 60000) return cb(mediaCache);
  var feeds = config.samsungFeed === false ? ['', '', ''] : ['netflix', 'prime', 'youtube'];
  pool(feeds, 3, function (k, done) { k ? samsungFeed(k, done) : done([]); }, function (fs) {
    jfLists(function (jf) {
      var cw = [].concat(fs[0], fs[1], fs[2], jf.resume);
      cw.sort(function (a, b) { return b.ts - a.ts; });
      mediaCache = { cw: cw.slice(0, 12), next: jf.next.slice(0, 12), latest: jf.latest, samsung: fs[0].length + fs[1].length + fs[2].length, jfError: jf.error || '' };
      mediaAt = Date.now();
      cb(mediaCache);
    });
  });
}

// --- the TV: apps, inputs ---------------------------------------------------

function launchFirst(ids, control, cb) {
  var i = 0;
  function next() {
    if (i >= ids.length) return cb(new Error('app not installed or did not open'));
    var id = ids[i++];
    try {
      if (control) tizen.application.launchAppControl(control, id, function () { cb(null); }, next);
      else tizen.application.launch(id, function () { cb(null); }, next);
    } catch (e) { next(); }
  }
  next();
}

// Apps installed on this TV that Samsung marks as visible to the user.
function normName(v) { return String(v || '').toLowerCase().replace(/[^a-z0-9]/g, ''); }

function installedApps(cb) {
  var done = false;
  function finish(err, list) { if (!done) { done = true; clearTimeout(timer); cb(err, list); } }
  var timer = setTimeout(function () { finish(new Error('the TV did not return its app list')); }, 20000);
  try {
    tizen.application.getAppsInfo(function (infos) {
      var out = [];
      for (var i = 0; i < infos.length; i++) {
        if (infos[i].name) out.push({ id: String(infos[i].id), name: String(infos[i].name).slice(0, 60), show: infos[i].show !== false });
      }
      finish(null, out);
    }, function (e) { finish(new Error(e && e.message || 'app list unavailable')); });
  } catch (e) { finish(e); }
}

// Known IDs first; if none opens, look the app up by its exact name.
function launchApp(app, cb) {
  launchFirst(app.ids, null, function (err) {
    if (!err) return cb(null);
    installedApps(function (listErr, list) {
      if (listErr) return cb(err);
      var ids = list.filter(function (a) { return normName(a.name) === normName(app.name); }).map(function (a) { return a.id; });
      launchFirst(ids, null, cb);
    });
  });
}

// The apps' own icons, read from this TV: first Samsung's store artwork, then the
// icon the app was installed with. None are stored in this module.
// Folder layout learned from AeroTizen (MIT), appArtwork.ts.
var ICON_DIR = (typeof process !== 'undefined' && process.env && process.env.TVHOME_DEV_ICONS) || '/opt/share/webappservice/apps_icon';
var iconCache = {}, iconInfos = null, iconWait = null, iconDiag = '';

function imageType(b) {
  if (!b || b.length < 100) return '';
  if (b[0] === 0x89 && b[1] === 0x50) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  return b.toString('binary', 0, 4) === 'RIFF' && b.toString('binary', 8, 12) === 'WEBP' ? 'image/webp' : '';
}

function appInfos(cb) {
  if (iconInfos) return cb(iconInfos);
  if (iconWait) return iconWait.push(cb);
  iconWait = [cb];
  function done(l) { if (!iconWait) return; var w = iconWait; iconWait = null; if (l.length) iconInfos = l; w.forEach(function (f) { f(l); }); }
  setTimeout(function () { done([]); }, 20000);
  try {
    tizen.application.getAppsInfo(function (infos) {
      var l = [];
      for (var i = 0; i < infos.length; i++) l.push({ id: String(infos[i].id), name: String(infos[i].name || ''), icon: String(infos[i].iconPath || '') });
      done(l);
    }, function () { done([]); });
  } catch (e) { done([]); }
}

function firstImage(paths, cb) {
  var i = 0;
  (function next() {
    if (i >= paths.length) return cb(null);
    var p = paths[i++];
    fs.stat(p, function (err, st) {
      if (err) iconDiag = err.code || 'error';
      if (err || !st.isFile() || st.size > 2000000) return next();
      fs.readFile(p, function (e, b) { var t = e ? '' : imageType(b); if (e) iconDiag = e.code || 'error'; t ? cb({ type: t, data: b }) : next(); });
    });
  })();
}

function appIcon(ids, name, cb) {
  var key = ids[0];
  if (iconCache[key]) return cb(iconCache[key]);
  function store(l) {
    var out = [];
    l.forEach(function (id) { if (/^[0-9]{6,20}$/.test(id)) out.push(ICON_DIR + '/all/' + id + '/304x304.png', ICON_DIR + '/FirstScreen/' + id + '/250x250.png'); });
    return out;
  }
  function keep(img) { if (img) iconCache[key] = img; cb(img); }
  firstImage(store(ids), function (img) {
    if (img) return keep(img);
    appInfos(function (infos) {
      var mine = infos.filter(function (a) { return ids.indexOf(a.id) >= 0; });
      if (!mine.length && name) mine = infos.filter(function (a) { return normName(a.name) === normName(name); });
      firstImage(mine.map(function (a) { return a.icon.replace(/^file:\/\//, ''); }).filter(function (p) { return /^\/.+\.(png|jpe?g|webp)$/i.test(p); }), keep);
    });
  });
}

// /icon/a/<known app> or /icon/i/<app id>
function iconRequest(p, res) {
  var m = /^\/icon\/([ai])\/([A-Za-z0-9._-]{1,100})$/.exec(p), app = m && m[1] === 'a' && APPS.hasOwnProperty(m[2]) ? APPS[m[2]] : null;
  function miss() { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end(); }
  if (!m || (m[1] === 'a' && !app)) return miss();
  appIcon(app ? app.store.concat(app.ids) : [m[2]], app ? app.name : '', function (img) {
    if (!img) return miss();
    res.writeHead(200, { 'Content-Type': img.type, 'Content-Length': img.data.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
    res.end(img.data);
  });
}

function appsBrowse(cb) {
  installedApps(function (err, list) {
    if (err) return cb(err);
    var seen = {};
    var items = list.filter(function (a) {
      var n = normName(a.name) || a.name;
      if (!a.show || seen[n]) return false;
      seen[n] = true;
      return true;
    }).sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; }).map(function (a) {
      return { key: remember({ kind: 'app', id: a.id }), id: a.id, title: a.name, action: 'launch' };
    });
    cb(null, { items: items, total: items.length });
  });
}

function openSamsung(t, cb) {
  var data = [new tizen.ApplicationControlData('PAYLOAD', [JSON.stringify({ values: t.payload })])];
  var control = new tizen.ApplicationControl('http://tizen.org/appcontrol/operation/view', null, null, null, data);
  launchFirst(APPS[t.app].ids, control, cb);
}

function inputs(cb) {
  var out = [1, 2, 3].map(function (n) { return { name: 'HDMI ' + n, connected: null }; });
  try {
    tizen.systeminfo.getPropertyValue('VIDEOSOURCE', function (vs) {
      (vs.connected || []).forEach(function (s) { if (s.type === 'HDMI' && out[s.number - 1]) out[s.number - 1].connected = true; });
      (vs.disconnected || []).forEach(function (s) { if (s.type === 'HDMI' && out[s.number - 1]) out[s.number - 1].connected = false; });
      cb(out);
    }, function () { cb(out); });
  } catch (e) { cb(out); }
}

// --- phone setup page -------------------------------------------------------

function setupPage(msg) {
  var ents = (config.haEntities || []).map(function (e) { return e.id + ' | ' + e.label; }).join('\n');
  function field(name, label, value, type, hint) {
    return '<label>' + label + '<input name="' + name + '" type="' + (type || 'text') + '" value="' + esc(value) + '"' +
      (hint ? ' placeholder="' + esc(hint) + '"' : '') + ' autocomplete="off" autocapitalize="off" spellcheck="false"></label>';
  }
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>TV Home setup</title><style>body{font-family:-apple-system,sans-serif;max-width:560px;margin:0 auto;padding:16px;background:#07080c;color:#f4f5f8}' +
    'label{display:block;margin:14px 0 4px;font-size:15px}input,textarea{width:100%;box-sizing:border-box;padding:10px;font-size:16px;border-radius:8px;border:1px solid #2a2f3d;background:#121520;color:#f4f5f8}' +
    'textarea{height:110px}h2{margin-top:28px;font-size:13px;letter-spacing:.16em;text-transform:uppercase;color:#ff5a3c}button{margin-top:22px;width:100%;padding:14px;font-size:17px;border:0;border-radius:10px;background:#ff5a3c;color:#fff;font-weight:700}' +
    '.msg{padding:10px;border-radius:8px;background:#1b2030;margin:10px 0}small{color:#8c93a3}</style></head><body>' +
    '<h1>TV Home</h1>' + (msg ? '<div class="msg">' + esc(msg) + '</div>' : '') +
    '<form method="post" action="/setup">' +
    field('code', 'Code shown on the TV (Settings)', '', 'tel', '6 digits') +
    '<h2>Home Assistant</h2>' +
    field('haUrl', 'Address', config.haUrl, 'url', 'http://192.168.1.x:8123') +
    field('haToken', 'Long-lived access token', '', 'password', config.haToken ? 'saved (leave empty to keep)' : 'paste token') +
    '<label>Entities (up to ' + MAX_ENTITIES + '), one per line: entity_id | label. Easier: save the address and token, then open <a style="color:#ff5a3c" href="/encje">/encje</a><textarea name="haEntities" placeholder="sensor.bedroom_humidity | Humidity">' + esc(ents) + '</textarea></label>' +
    field('haControl', 'AC the TV may control (climate entity, optional)', config.haControl, 'text', 'climate.bedroom') +
    field('haControlLabel', 'Its name on screen', config.haControlLabel, 'text', 'Guest room') +
    field('haNotice', 'Notification entity (optional, e.g. an input_text)', config.haNotice, 'text', 'input_text.tv_home_notice') +
    '<h2>Jellyfin</h2>' +
    field('jfUrl', 'Address', config.jfUrl, 'url', 'http://192.168.1.x:8096') +
    field('jfKey', 'API key', '', 'password', config.jfKey ? 'saved (leave empty to keep)' : 'paste API key') +
    field('jfUser', 'User name', config.jfUser, 'text', 'your Jellyfin user') +
    '<h2>Weather</h2>' +
    field('city', 'Place name shown on screen', config.city, 'text', 'Dubai') +
    field('lat', 'Latitude', config.lat, 'text', '25.2') +
    field('lon', 'Longitude', config.lon, 'text', '55.27') +
    '<button type="submit">Save to TV</button></form>' +
    '<p><small>Sent over your home Wi-Fi without encryption. Tokens are stored on the TV only and never shown again here.</small></p></body></html>';
}

function coord(v, max) { var n = parseFloat(v); return isFinite(n) && Math.abs(n) <= max ? String(Math.round(n * 1000) / 1000) : ''; }
function entityId(v, domain) { v = String(v || '').trim(); return (domain ? new RegExp('^' + domain + '\\.[a-z0-9_]+$') : /^[a-z_]+\.[a-z0-9_]+$/).test(v) ? v : ''; }

function saveSetup(body, res) {
  var f = qs.parse(body);
  if (badCodes >= 5) return sendHtml(res, 429, setupPage('Too many wrong codes. Restart TV Home on the TV.'));
  if (String(f.code || '').replace(/\s+/g, '') !== CODE) { badCodes++; return sendHtml(res, 403, setupPage('Wrong code. Check Settings on the TV.')); }
  var next = {};
  for (var k in config) next[k] = config[k];
  next.haUrl = baseUrl(f.haUrl);
  if (f.haToken) next.haToken = String(f.haToken).trim().slice(0, 1000);
  next.haEntities = String(f.haEntities || '').split(/\r?\n/).map(function (line) {
    var p = line.split('|'), id = entityId(p[0]);
    return id ? { id: id, label: String(p[1] || id).trim().slice(0, 40) } : null;
  }).filter(Boolean).slice(0, MAX_ENTITIES);
  next.haControl = entityId(f.haControl, 'climate');
  next.haControlLabel = String(f.haControlLabel || '').trim().slice(0, 30);
  next.haNotice = entityId(f.haNotice);
  next.jfUrl = baseUrl(f.jfUrl);
  if (f.jfKey) next.jfKey = String(f.jfKey).trim().slice(0, 200);
  next.jfUser = String(f.jfUser || '').trim().slice(0, 100);
  next.city = String(f.city || '').trim().slice(0, 40);
  next.lat = coord(f.lat, 90);
  next.lon = coord(f.lon, 180);
  if (next.jfUrl !== config.jfUrl || f.jfKey || next.jfUser !== config.jfUser) { jfUserId = null; libIds = null; }
  config = next;
  // WHY: a timestamp, not a counter, so a service restart can't make an older
  // copy saved on the TV look newer than a fresh phone save
  configVersion = Date.now();
  haCache = null; mediaAt = 0;
  sendHtml(res, 200, setupPage('Saved. The TV picks it up within a few seconds.'));
}

// --- background pictures ----------------------------------------------------
// Own photos are sent from a phone (page /photos, same code as /setup) and kept
// in TizenBrew's shared folder. The online gallery is picsum.photos.

var PHOTO_DIR = (typeof process !== 'undefined' && process.env && process.env.TVHOME_DEV_DIR) || '/home/owner/share';
var PHOTO_RE = /^tvhome-photo-[0-9]{10,16}$/;
var MAX_PHOTOS = 24, MAX_UPLOAD = 6000000, WEB_PAGE = 30;

function isJpeg(b) { return b && b.length > 100 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff; }
function photoFile(id, size) { return PHOTO_DIR + '/' + id + (size === 's' ? '-s' : '') + '.jpg'; }

function ownPhotos() {
  try {
    return fs.readdirSync(PHOTO_DIR).map(function (f) { return f.slice(-4) === '.jpg' ? f.slice(0, -4) : ''; })
      .filter(function (id) { return PHOTO_RE.test(id); }).sort().reverse();
  } catch (e) { return []; }
}

function sendJpeg(res, buf, age) {
  res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=' + age });
  res.end(buf);
}

// Public pictures only, so certificate checks are skipped as for the channel lists.
function fetchJpeg(target, hops, cb) {
  var done = false, u = url.parse(target), chunks = [], size = 0;
  function finish(err, b) { if (!done) { done = true; cb(err, b); } }
  if (u.protocol !== 'https:' || !/(^|\.)picsum\.photos$/.test(u.hostname || '')) return finish(new Error('unexpected address'));
  var r = https.request({ hostname: u.hostname, path: u.path, method: 'GET', headers: { 'User-Agent': 'Mozilla/5.0 (SMART-TV; Tizen 4.0) TVHome' }, rejectUnauthorized: false }, function (res) {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && hops < 4) {
      res.resume(); done = true;
      return fetchJpeg(url.resolve(target, res.headers.location), hops + 1, cb);
    }
    if (res.statusCode !== 200) { res.resume(); return finish(new Error('HTTP ' + res.statusCode)); }
    res.on('data', function (c) { size += c.length; if (size > MAX_UPLOAD) { r.abort(); return finish(new Error('picture too large')); } chunks.push(c); });
    res.on('end', function () { var b = Buffer.concat(chunks); finish(isJpeg(b) ? null : new Error('not a picture'), b); });
  });
  r.on('error', function (e) { finish(e); });
  r.setTimeout(15000, function () { r.abort(); finish(new Error('timeout')); });
  r.end();
}

// /wall/own/<id>/<s|l> and /wall/web/<number>/<s|l>
function wallPicture(p, res) {
  var m = /^\/wall\/(own|web)\/([a-z0-9-]{1,40})\/([sl])$/.exec(p);
  function miss() { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end(); }
  if (!m) return miss();
  if (m[1] === 'own') {
    if (!PHOTO_RE.test(m[2])) return miss();
    return fs.readFile(photoFile(m[2], m[3]), function (err, b) { err || !isJpeg(b) ? miss() : sendJpeg(res, b, 86400); });
  }
  if (!/^[0-9]{1,5}$/.test(m[2])) return miss();
  fetchJpeg('https://picsum.photos/id/' + m[2] + (m[3] === 's' ? '/480/270.jpg' : '/1920/1080.jpg'), 0, function (err, b) { err ? miss() : sendJpeg(res, b, 2592000); });
}

function wallBrowse(kind, start, cb) {
  function item(src, id, title) { return { title: title, img: 'http://127.0.0.1:' + PORT + '/wall/' + src + '/' + id + '/s', action: 'wall', wall: { src: src, id: String(id) } }; }
  if (kind === 'own') {
    var own = ownPhotos().map(function (id, i, all) { return item('own', id, 'Zdjęcie ' + (all.length - i)); });
    return cb(null, { items: own, total: own.length });
  }
  if (kind !== 'web') return cb(new Error('unknown list'));
  start = Math.max(0, parseInt(start, 10) || 0);
  request('GET', 'https://picsum.photos/v2/list?page=' + (Math.floor(start / WEB_PAGE) + 1) + '&limit=' + WEB_PAGE, {}, null, function (err, list) {
    if (err) return cb(err);
    if (!Array.isArray(list)) return cb(new Error('gallery unavailable'));
    var items = list.filter(function (x) { return x && /^[0-9]{1,5}$/.test(String(x.id)); }).map(function (x) { return item('web', x.id, 'fot. ' + str(x.author, 40)); });
    cb(null, { items: items, total: start + items.length + (list.length === WEB_PAGE ? 1 : 0) });
  }, { insecure: true, timeout: 15000 });
}

// Shared by the phone pages: one inline script allowed by a nonce, nothing external.
function phonePage(res, title, body, script) {
  var nonce = rand();
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; connect-src 'self'; frame-ancestors 'none'" });
  res.end('<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + '</title><style>' +
    'body{font-family:-apple-system,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:16px 16px 110px;background:#07080c;color:#f4f5f8}label{display:block;margin:14px 0 6px}' +
    'input{box-sizing:border-box;padding:12px;font-size:16px;border-radius:8px;border:1px solid #2a2f3d;background:#121520;color:#f4f5f8}input.w{width:100%}' +
    'button{margin-top:14px;width:100%;padding:14px;font-size:17px;border:0;border-radius:10px;background:#ff5a3c;color:#fff;font-weight:700}#msg{margin:14px 0}small{color:#8c93a3}' +
    '.e{display:flex;align-items:center;padding:10px 0;border-top:1px solid #1c2130}.e input[type=checkbox]{width:24px;height:24px;margin-right:12px;flex:none}.e div{flex:1;min-width:0;overflow-wrap:anywhere}.e input.n{width:100%;margin-top:8px}' +
    '#bar{position:fixed;left:0;right:0;bottom:0;padding:0 16px 16px;background:#07080c}</style></head><body>' + body + '<script nonce="' + nonce + '">' + script + '</script></body></html>');
}

// Runs in the phone's browser; sent as text, so it uses only what it defines itself.
function entitiesScript() {
  var $ = function (i) { return document.getElementById(i); }, all = [], picked = [];
  function say(t) { $('msg').textContent = t; }
  function post(path, body, cb) {
    var x = new XMLHttpRequest();
    x.open('POST', path); x.setRequestHeader('X-TVHome-Code', $('code').value.replace(/[^0-9]/g, ''));
    x.onload = function () { var j = {}; try { j = JSON.parse(x.responseText); } catch (e) { /* not JSON */ } cb(x.status === 200 ? null : j.error || 'Błąd ' + x.status, j); };
    x.onerror = function () { cb('Brak połączenia z TV'); };
    x.send(body);
  }
  function find(id) { for (var i = 0; i < picked.length; i++) if (picked[i].id === id) return i; return -1; }
  function draw() {
    var box = $('list'), q = $('q').value.toLowerCase(), n = 0;
    while (box.firstChild) box.removeChild(box.firstChild);
    function row(e) {
      var d = document.createElement('div'), c = document.createElement('input'), t = document.createElement('div'), b = document.createElement('b'), s = document.createElement('small');
      d.className = 'e'; c.type = 'checkbox'; c.checked = find(e.id) >= 0;
      b.textContent = e.name; s.textContent = e.id + ' · ' + e.state;
      t.appendChild(b); t.appendChild(document.createElement('br')); t.appendChild(s);
      if (c.checked) {
        var l = document.createElement('input'); l.className = 'n'; l.maxLength = 40; l.value = picked[find(e.id)].label;
        l.oninput = function () { picked[find(e.id)].label = l.value; }; t.appendChild(l);
      }
      c.onchange = function () {
        var i = find(e.id);
        if (i >= 0) picked.splice(i, 1); else if (picked.length >= $('list').getAttribute('data-max')) say('Limit to ' + picked.length + ' encji.'); else picked.push({ id: e.id, label: e.name.slice(0, 40) });
        draw();
      };
      d.appendChild(c); d.appendChild(t); box.appendChild(d);
    }
    if (!q) picked.forEach(function (p) { row(all.filter(function (e) { return e.id === p.id; })[0] || { id: p.id, name: p.label, state: 'brak w Home Assistant' }); });
    all.forEach(function (e) {
      if (!q && find(e.id) >= 0) return;
      if (q && (e.name + ' ' + e.id).toLowerCase().indexOf(q) < 0) return;
      if (n++ < 150) row(e);
    });
    $('save').textContent = 'Zapisz na TV (' + picked.length + ')';
  }
  $('load').onclick = function () {
    say('Pobieram encje…');
    post('/encje/list', '', function (err, j) { if (err) return say(err); all = j.all; picked = j.picked; say('Zaznacz, co ma być na TV. Kolejność zaznaczania to kolejność na ekranie.'); $('rest').style.display = 'block'; draw(); });
  };
  $('q').oninput = draw;
  $('save').onclick = function () { post('/encje/save', JSON.stringify(picked), function (err) { say(err || 'Zapisano. Na TV pojawi się po kilku sekundach.'); window.scrollTo(0, 0); }); };
}

function entitiesPage(res) {
  phonePage(res, 'Encje na TV', '<h1>Home Assistant na TV</h1><label>Kod z ekranu TV (APPS → Settings)<input id="code" class="w" type="tel" autocomplete="off"></label><button id="load">Pokaż encje</button><div id="msg"></div>' +
    '<div id="rest" style="display:none"><input id="q" class="w" placeholder="Szukaj, np. światło, temperatura"><div id="list" data-max="' + MAX_ENTITIES + '"></div><div id="bar"><button id="save">Zapisz na TV</button></div></div>' +
    '<p><small>Zamki, alarmy, bramy i drzwi są na TV tylko do podglądu.</small></p>', '(' + entitiesScript.toString() + ')();');
}

function codeOk(req, res) {
  if (badCodes >= 5) { req.resume(); send(res, 429, { error: 'Za dużo błędnych kodów. Uruchom ponownie telewizor.' }); return false; }
  if (String(req.headers['x-tvhome-code'] || '') !== CODE) { badCodes++; req.resume(); send(res, 403, { error: 'Zły kod. Sprawdź go na TV: APPS → Settings.' }); return false; }
  return true;
}

function entitiesPost(p, req, res) {
  if (!codeOk(req, res)) return;
  if (p === '/encje/list') {
    req.resume();
    if (!config.haUrl || !config.haToken) return send(res, 409, { error: 'Najpierw podaj adres i token Home Assistant na stronie /setup.' });
    return getJson(config.haUrl + '/api/states', haHeaders(), function (err, list) {
      if (err || !Array.isArray(list)) return send(res, 502, { error: 'Home Assistant nie odpowiada poprawnie: ' + (err ? err.message : 'nieznana odpowiedź') });
      var all = list.filter(function (s) { return s && entityId(s.entity_id); }).map(function (s) {
        var a = s.attributes || {};
        return { id: s.entity_id, name: str(a.friendly_name, 80) || s.entity_id, state: stateText(s) + (a.unit_of_measurement ? ' ' + a.unit_of_measurement : '') };
      }).sort(function (a, b) { return a.name.toLowerCase() < b.name.toLowerCase() ? -1 : 1; });
      send(res, 200, { all: all, picked: config.haEntities || [] });
    });
  }
  readBody(req, function (b) {
    var j;
    try { j = JSON.parse(b); } catch (e) { return send(res, 400, { error: 'Błędne dane.' }); }
    if (!Array.isArray(j)) return send(res, 400, { error: 'Błędne dane.' });
    var next = {};
    for (var k in config) next[k] = config[k];
    next.haEntities = j.map(function (e) { var id = entityId(e && e.id); return id ? { id: id, label: str(e.label, 40).trim() || id } : null; }).filter(Boolean).slice(0, MAX_ENTITIES);
    config = next; configVersion = Date.now(); haCache = null; haKind = {};
    send(res, 200, { ok: true });
  });
}

function photosPage(res) {
  var nonce = rand();
  var html = '<!doctype html><html lang="pl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Zdjęcia na TV</title><style>' +
    'body{font-family:-apple-system,Roboto,sans-serif;max-width:560px;margin:0 auto;padding:16px;background:#07080c;color:#f4f5f8}label{display:block;margin:18px 0 6px}' +
    'input{width:100%;box-sizing:border-box;padding:12px;font-size:16px;border-radius:8px;border:1px solid #2a2f3d;background:#121520;color:#f4f5f8}' +
    'button{margin-top:18px;width:100%;padding:14px;font-size:17px;border:0;border-radius:10px;background:#ff5a3c;color:#fff;font-weight:700}#del{background:#2a2f3d}#msg{margin-top:18px;white-space:pre-line}small{color:#8c93a3}</style></head><body>' +
    '<h1>Zdjęcia na TV</h1><label>Kod z ekranu TV (APPS → Settings)<input id="code" type="tel" autocomplete="off"></label>' +
    '<label>Zdjęcia<input id="files" type="file" accept="image/*" multiple></label><button id="send">Wyślij na TV</button><div id="msg"></div>' +
    '<button id="del">Usuń wszystkie moje zdjęcia z TV</button><p><small>Zdjęcia są przycinane do proporcji 16:9 i zapisywane tylko na telewizorze (maks. ' + MAX_PHOTOS + '). Przesyłanie przez domowe Wi-Fi nie jest szyfrowane.</small></p>' +
    '<script nonce="' + nonce + '">(function(){var $=function(i){return document.getElementById(i)},busy=false;function say(t){$("msg").textContent=t}' +
    'function post(path,body,cb){var x=new XMLHttpRequest();x.open("POST",path);x.setRequestHeader("X-TVHome-Code",$("code").value.replace(/\\D/g,""));x.onload=function(){var j={};try{j=JSON.parse(x.responseText)}catch(e){}cb(x.status===200?null:(j.error||"Błąd "+x.status))};x.onerror=function(){cb("Brak połączenia z TV")};x.send(body)}' +
    'function crop(im,w,h,q){var c=document.createElement("canvas"),s=Math.max(w/im.width,h/im.height);c.width=w;c.height=h;c.getContext("2d").drawImage(im,(w-im.width*s)/2,(h-im.height*s)/2,im.width*s,im.height*s);return c.toDataURL("image/jpeg",q).split(",")[1]}' +
    '$("send").onclick=function(){if(busy)return;var f=[].slice.call($("files").files),n=0;if(!f.length)return say("Wybierz zdjęcie.");busy=true;(function next(){if(n>=f.length){busy=false;$("files").value="";return say("Gotowe. Wysłano: "+n+".\\nNa TV wybierz: APPS → Zmień tło → Moje zdjęcia.")}say("Wysyłam "+(n+1)+" z "+f.length+"…");' +
    'var u=URL.createObjectURL(f[n]),im=new Image();im.onload=function(){var b=JSON.stringify({full:crop(im,1920,1080,.85),thumb:crop(im,480,270,.8)});URL.revokeObjectURL(u);post("/photos",b,function(e){if(e){busy=false;return say(e)}n++;next()})};im.onerror=function(){busy=false;say("Nie można odczytać pliku: "+f[n].name)};im.src=u})()};' +
    '$("del").onclick=function(){if(busy||!confirm("Usunąć wszystkie Twoje zdjęcia z telewizora?"))return;post("/photos/clear","",function(e){say(e||"Usunięto zdjęcia z TV.")})}})()</script></body></html>';
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-" + nonce + "'; img-src blob:; connect-src 'self'; frame-ancestors 'none'" });
  res.end(html);
}

// The code travels in a custom header, so other websites can't send it (no CORS here).
function photosPost(p, req, res) {
  if (!codeOk(req, res)) return;
  if (p === '/photos/clear') {
    req.resume();
    ownPhotos().forEach(function (id) { ['s', 'l'].forEach(function (z) { try { fs.unlinkSync(photoFile(id, z)); } catch (e) { /* already gone */ } }); });
    return send(res, 200, { ok: true });
  }
  var chunks = [], size = 0, over = false;
  req.on('data', function (c) { if (over) return; size += c.length; if (size > MAX_UPLOAD) { over = true; chunks = []; return send(res, 413, { error: 'Zdjęcie jest za duże.' }); } chunks.push(c); });
  req.on('end', function () {
    if (over) return;
    try {
      if (ownPhotos().length >= MAX_PHOTOS) return send(res, 409, { error: 'Na TV jest już ' + MAX_PHOTOS + ' zdjęć. Najpierw usuń stare.' });
      var j = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      // WHY: new Buffer, because Buffer.from(string) doesn't exist in the TV's Node 4.4
      var full = new Buffer(String(j.full || ''), 'base64'), thumb = new Buffer(String(j.thumb || ''), 'base64');
      if (!isJpeg(full) || !isJpeg(thumb)) return send(res, 400, { error: 'To nie jest zdjęcie JPEG.' });
      var id = 'tvhome-photo-' + Date.now();
      fs.writeFileSync(photoFile(id, 's'), thumb);
      fs.writeFileSync(photoFile(id, 'l'), full);
      send(res, 200, { ok: true });
    } catch (e) { send(res, 500, { error: 'TV nie zapisał zdjęcia: ' + (e && (e.code || e.message)) }); }
  });
}

// --- cameras ----------------------------------------------------------------
// The TV's browser can't speak RTSP. This client reads the camera's H.264 over
// TCP and wraps each frame, without transcoding, as fragmented MP4 for the page.

var MAX_CAMS = 12, liveCams = 0;

function parseRtsp(u) {
  // WHY: by hand, because passwords often contain characters url.parse trips over
  var m = /^rtsp:\/\/(?:(.*)@)?([A-Za-z0-9.\-]+)(?::([0-9]{1,5}))?(\/[^\s]*)?$/i.exec(String(u || '').trim());
  if (!m) return null;
  function dec(v) { try { return decodeURIComponent(v); } catch (e) { return v; } }
  var a = m[1] || '', i = a.indexOf(':');
  return { user: dec(i < 0 ? a : a.slice(0, i)), pass: dec(i < 0 ? '' : a.slice(i + 1)), host: m[2], port: parseInt(m[3], 10) || 554,
    url: 'rtsp://' + m[2] + (m[3] ? ':' + m[3] : '') + (m[4] || '/') };
}

function md5(s) { return crypto.createHash('md5').update(s, 'utf8').digest('hex'); }

// Calls on.track(sps, pps) once, on.frame(nals, ticks, isKey) per picture, on.end(error) once.
function openRtsp(address, on) {
  var cam = parseRtsp(address);
  if (!cam) { on.end(new Error('niepoprawny adres RTSP')); return { close: function () {} }; }
  var buf = new Buffer(0), cseq = 0, session = '', auth = null, tried = false, state = '', step = null, ended = false, keep = null, base = cam.url, control = '', last = Date.now();
  var pt = -1, sps = null, pps = null, told = false, unit = [], unitTs = null, unitKey = false, fu = null;
  var sock = net.connect(cam.port, cam.host);
  sock.setNoDelay(true);
  var watchdog = setInterval(function () { if (Date.now() - last > 12000) end(new Error(told ? 'kamera przestała wysyłać obraz' : 'kamera nie odpowiada')); }, 2000);

  function end(err) {
    if (ended) return;
    ended = true; clearInterval(watchdog); clearInterval(keep);
    try { if (session && !sock.destroyed) sock.write(line('TEARDOWN', base, {})); } catch (e) { /* closing anyway */ }
    sock.destroy();
    // WHY: an error thrown from a socket event would take TizenBrew down
    try { on.end(err || null); } catch (e) { serviceError = e && e.message || String(e); }
  }
  function line(method, uri, headers) {
    var s = method + ' ' + uri + ' RTSP/1.0\r\nCSeq: ' + (++cseq) + '\r\nUser-Agent: TVHome\r\n';
    if (session) s += 'Session: ' + session + '\r\n';
    if (auth) {
      if (auth.basic) s += 'Authorization: Basic ' + new Buffer(cam.user + ':' + cam.pass, 'utf8').toString('base64') + '\r\n';
      else {
        var h1 = md5(cam.user + ':' + auth.realm + ':' + cam.pass), h2 = md5(method + ':' + uri), d;
        s += 'Authorization: Digest username="' + cam.user + '", realm="' + auth.realm + '", nonce="' + auth.nonce + '", uri="' + uri + '"';
        if (auth.qop) { auth.nc = (auth.nc || 0) + 1; var nc = ('0000000' + auth.nc.toString(16)).slice(-8), cn = rand().slice(0, 8); d = md5(h1 + ':' + auth.nonce + ':' + nc + ':' + cn + ':auth:' + h2); s += ', qop=auth, nc=' + nc + ', cnonce="' + cn + '"'; }
        else d = md5(h1 + ':' + auth.nonce + ':' + h2);
        s += ', response="' + d + '"' + (auth.opaque ? ', opaque="' + auth.opaque + '"' : '') + '\r\n';
      }
    }
    for (var k in headers) s += k + ': ' + headers[k] + '\r\n';
    return s + '\r\n';
  }
  function ask(method, uri, headers) { state = method; step = function () { sock.write(line(method, uri, headers)); }; step(); }

  function challenge(list) {
    var dig = '', bas = '';
    list.forEach(function (v) { if (/^digest/i.test(v) && !/algorithm="?sha/i.test(v)) dig = dig || v; else if (/^basic/i.test(v)) bas = v; });
    function f(n) { var m = new RegExp('(?:^|[ ,])' + n + '="?([^",]*)"?', 'i').exec(dig); return m ? m[1] : ''; }
    return dig ? { realm: (/realm="([^"]*)"/i.exec(dig) || [])[1] || '', nonce: f('nonce'), opaque: f('opaque'), qop: /qop=/i.test(dig) } : bas ? { basic: true } : null;
  }

  function reply(code, head, list, body) {
    if (code === 401) {
      var stale = list.some(function (v) { return /stale="?true/i.test(v); });
      if (!cam.user) return end(new Error('kamera wymaga loginu i hasła'));
      if (tried && !stale) return end(new Error('zły login lub hasło kamery'));
      auth = challenge(list); tried = true;
      return auth ? step() : end(new Error('nieobsługiwany sposób logowania kamery'));
    }
    if (state === 'KEEP') return;
    if (code !== 200) return end(new Error(code === 404 ? 'kamera nie zna tej ścieżki (404)' : 'kamera odmówiła: ' + state + ' ' + code));
    tried = false;
    if (state === 'DESCRIBE') {
      base = head['content-base'] || head['content-location'] || cam.url;
      var err = sdp(body);
      if (err) return end(err);
      var uri = /^rtsp:/i.test(control) ? control : !control || control === '*' ? base : base.replace(/\/$/, '') + '/' + control;
      return ask('SETUP', uri, { Transport: 'RTP/AVP/TCP;unicast;interleaved=0-1' });
    }
    if (state === 'SETUP') {
      session = String(head.session || '').split(';')[0].trim();
      var t = /timeout=([0-9]+)/.exec(head.session || ''), every = Math.max(5, Math.min(25, (t ? parseInt(t[1], 10) : 60) / 2));
      keep = setInterval(function () { state = 'KEEP'; try { sock.write(line('OPTIONS', base, {})); } catch (e) { end(e); } }, every * 1000);
      return ask('PLAY', base, { Range: 'npt=0.000-' });
    }
  }

  function sdp(text) {
    var parts = text.split(/\r?\nm=/), video = null;
    for (var i = 1; i < parts.length && !video; i++) if (/^video/.test(parts[i])) video = parts[i];
    if (!video) return new Error('strumień nie zawiera obrazu');
    var map = /a=rtpmap:([0-9]+) +([A-Za-z0-9\-]+)\/([0-9]+)/.exec(video);
    var codec = map ? map[2].toUpperCase() : '';
    if (codec !== 'H264') return new Error(/^(H265|HEVC)$/.test(codec) ? 'kamera wysyła H.265 – użyj strumienia dodatkowego (substream) albo ustaw w kamerze H.264' : 'nieobsługiwany format obrazu: ' + (codec || '?'));
    pt = parseInt(map[1], 10);
    control = (/a=control:([^\r\n]+)/.exec(video) || [])[1] || '';
    var sets = /sprop-parameter-sets=([^;\s]+)/.exec(video);
    if (sets) sets[1].split(',').forEach(function (b) { param(new Buffer(b, 'base64')); });
    return null;
  }

  function param(n) { if (!n.length) return; var t = n[0] & 31; if (t === 7 && n.length > 4) sps = n; else if (t === 8) pps = n; }

  function flush() {
    if (unit.length && sps && pps && (told || unitKey)) {
      if (!told) { told = true; on.track(sps, pps); }
      if (!ended) on.frame(unit, unitTs, unitKey);
    }
    unit = []; unitKey = false;
  }
  function nal(n) {
    if (!n.length) return;
    var t = n[0] & 31;
    if (t === 7 || t === 8) { if (!told) param(n); return; }
    if (t < 1 || t > 5) return;
    if (t === 5) unitKey = true;
    unit.push(n);
  }
  function rtp(p) {
    if (p.length < 13 || (p[1] & 127) !== pt) return;
    var off = 12 + (p[0] & 15) * 4, endAt = p.length;
    if (p[0] & 16) { if (off + 4 > p.length) return; off += 4 + p.readUInt16BE(off + 2) * 4; }
    if (p[0] & 32) endAt -= p[p.length - 1];
    if (off >= endAt) return;
    var ts = p.readUInt32BE(4), d = p.slice(off, endAt), t = d[0] & 31;
    if (unitTs !== null && ts !== unitTs) flush();
    unitTs = ts;
    if (t >= 1 && t <= 23) nal(d);
    else if (t === 24) { for (var i = 1; i + 2 <= d.length;) { var l = d.readUInt16BE(i); i += 2; if (!l || i + l > d.length) break; nal(d.slice(i, i + l)); i += l; } }
    else if (t === 28 && d.length > 2) {
      if (d[1] & 128) { var h = new Buffer(1); h[0] = (d[0] & 224) | (d[1] & 31); fu = [h]; }
      if (fu) { fu.push(d.slice(2)); if (d[1] & 64) { nal(Buffer.concat(fu)); fu = null; } }
    }
    if (p[1] & 128) flush();
  }

  function pump() {
    var o = 0;
    while (!ended && o < buf.length) {
      if (buf[o] === 0x24) {
        if (buf.length - o < 4) break;
        var len = buf.readUInt16BE(o + 2);
        if (buf.length - o < 4 + len) break;
        if (buf[o + 1] === 0) { last = Date.now(); rtp(buf.slice(o + 4, o + 4 + len)); }
        o += 4 + len;
      } else if (buf[o] === 0x52 || buf[o] === 0x4f || buf[o] === 0x47 || buf[o] === 0x41) { // RTSP reply, or a request from the camera
        var text = buf.toString('binary', o, Math.min(buf.length, o + 16384)), e = text.indexOf('\r\n\r\n');
        if (e < 0) { if (text.length >= 16384) return end(new Error('niezrozumiała odpowiedź kamery')); break; }
        var lines = text.slice(0, e).split('\r\n'), head = {}, list = [];
        lines.slice(1).forEach(function (x) { var c = x.indexOf(':'); if (c < 0) return; var k = x.slice(0, c).trim().toLowerCase(), v = x.slice(c + 1).trim(); if (k === 'www-authenticate') list.push(v); else head[k] = v; });
        var cl = parseInt(head['content-length'], 10) || 0;
        if (cl > 65536) return end(new Error('niezrozumiała odpowiedź kamery'));
        if (buf.length - o < e + 4 + cl) break;
        var body = buf.toString('utf8', o + e + 4, o + e + 4 + cl), code = /^RTSP\/1\.[01] ([0-9]{3})/.exec(lines[0]);
        o += e + 4 + cl; last = Date.now();
        if (code) reply(parseInt(code[1], 10), head, list, body);
      } else o++;
    }
    buf = o >= buf.length ? new Buffer(0) : buf.slice(o);
    if (buf.length > 4000000) end(new Error('niezrozumiałe dane z kamery'));
  }

  sock.on('connect', function () { ask('DESCRIBE', cam.url, { Accept: 'application/sdp' }); });
  sock.on('data', function (d) { if (ended) return; buf = buf.length ? Buffer.concat([buf, d]) : d; try { pump(); } catch (e) { end(e); } });
  sock.on('error', function (e) { end(new Error(e.code === 'ECONNREFUSED' ? 'kamera odrzuciła połączenie (zły port albo wyłączony RTSP)' : e.code === 'EHOSTUNREACH' || e.code === 'ETIMEDOUT' ? 'nie widać kamery w sieci' : e.code === 'ENOTFOUND' ? 'nie znaleziono takiego adresu' : e.message)); });
  sock.on('close', function () { end(new Error('kamera zamknęła połączenie')); });
  return { close: function () { end(null); } };
}

// Picture size from the H.264 SPS.
function spsSize(sps) {
  var b = [], i;
  for (i = 1; i < sps.length; i++) { if (i > 2 && sps[i] === 3 && sps[i - 1] === 0 && sps[i - 2] === 0) continue; b.push(sps[i]); }
  var pos = 24, p = b[0];
  function bit() { var v = (b[pos >> 3] >> (7 - (pos & 7))) & 1; pos++; return v || 0; }
  function ue() { var z = 0, v = 0; while (!bit() && z < 32) z++; for (var j = 0; j < z; j++) v = v * 2 + bit(); return Math.pow(2, z) - 1 + v; }
  function se() { var v = ue(); return v & 1 ? (v + 1) / 2 : -v / 2; }
  ue();
  var chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128].indexOf(p) >= 0) {
    chroma = ue(); if (chroma === 3) bit(); ue(); ue(); bit();
    if (bit()) for (i = 0; i < (chroma === 3 ? 12 : 8); i++) if (bit()) { var lastS = 8, next = 8; for (var j = 0; j < (i < 6 ? 16 : 64); j++) { if (next) next = (lastS + se() + 256) % 256; lastS = next || lastS; } }
  }
  ue();
  var poc = ue();
  if (poc === 0) ue(); else if (poc === 1) { bit(); se(); se(); var n = ue(); for (i = 0; i < n; i++) se(); }
  ue(); bit();
  var w = (ue() + 1) * 16, h = ue() + 1, frame = bit();
  h = h * 16 * (2 - frame); if (!frame) bit(); bit();
  if (bit()) { var l = ue(), r = ue(), t = ue(), bo = ue(), cx = chroma === 1 || chroma === 2 ? 2 : 1, cy = (chroma === 1 ? 2 : 1) * (2 - frame); w -= (l + r) * cx; h -= (t + bo) * cy; }
  return w > 15 && h > 15 && w < 8193 && h < 8193 ? { w: w, h: h } : { w: 1280, h: 720 };
}

function u8(a) { return new Buffer(a); }
function u32(v) { var b = new Buffer(4); b.writeUInt32BE(v >>> 0, 0); return b; }
function u16(v) { var b = new Buffer(2); b.writeUInt16BE(v, 0); return b; }
function zeros(n) { var b = new Buffer(n); b.fill(0); return b; }
function box(type) {
  var parts = [u32(0), new Buffer(type, 'binary')].concat([].slice.call(arguments, 1)), b = Buffer.concat(parts);
  b.writeUInt32BE(b.length, 0);
  return b;
}
var MATRIX = [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000];

function mp4Init(sps, pps) {
  var s = spsSize(sps), matrix = Buffer.concat(MATRIX.map(u32));
  var avcC = box('avcC', u8([1, sps[1], sps[2], sps[3], 0xff, 0xe1]), u16(sps.length), sps, u8([1]), u16(pps.length), pps);
  var avc1 = box('avc1', zeros(6), u16(1), zeros(16), u16(s.w), u16(s.h), u32(0x480000), u32(0x480000), u32(0), u16(1), zeros(32), u16(24), u16(0xffff), avcC);
  var stbl = box('stbl', box('stsd', u32(0), u32(1), avc1), box('stts', zeros(8)), box('stsc', zeros(8)), box('stsz', zeros(12)), box('stco', zeros(8)));
  var minf = box('minf', box('vmhd', u32(1), zeros(8)), box('dinf', box('dref', u32(0), u32(1), box('url ', u32(1)))), stbl);
  var mdia = box('mdia', box('mdhd', zeros(12), u32(90000), u32(0), u16(0x55c4), u16(0)), box('hdlr', zeros(8), new Buffer('vide', 'binary'), zeros(12), new Buffer('video\0', 'binary')), minf);
  var trak = box('trak', box('tkhd', u32(3), zeros(8), u32(1), zeros(4), u32(0), zeros(8), zeros(8), matrix, u32(s.w * 65536), u32(s.h * 65536)), mdia);
  return Buffer.concat([box('ftyp', new Buffer('isom', 'binary'), u32(512), new Buffer('isomiso5avc1mp41', 'binary')),
    box('moov', box('mvhd', zeros(12), u32(1000), u32(0), u32(0x10000), u16(0x100), zeros(10), matrix, zeros(24), u32(2)), trak, box('mvex', box('trex', u32(0), u32(1), u32(1), u32(0), u32(0), u32(0))))]);
}

function mp4Frame(seq, dts, dur, nals, key) {
  var parts = [], size = 0;
  nals.forEach(function (n) { parts.push(u32(n.length), n); size += 4 + n.length; });
  function moof(offset) {
    return box('moof', box('mfhd', u32(0), u32(seq)), box('traf', box('tfhd', u32(0x020000), u32(1)), box('tfdt', u32(0x01000000), u32(Math.floor(dts / 4294967296)), u32(dts % 4294967296)),
      box('trun', u32(0x000701), u32(1), u32(offset), u32(dur), u32(size), u32(key ? 0x02000000 : 0x01010000))));
  }
  var m = moof(moof(0).length + 8);
  return Buffer.concat([m, u32(size + 8), new Buffer('mdat', 'binary')].concat(parts));
}

function camById(id) { return (config.cameras || []).filter(function (c) { return c.id === id; })[0]; }

function camLive(cam, req, res, origin) {
  if (liveCams >= 3) return send(res, 503, { error: 'za dużo otwartych kamer' }, origin);
  liveCams++;
  var seq = 0, dts = 0, prev = null, started = false, finished = false;
  function finish(err) {
    if (finished) return;
    finished = true; liveCams--; clearTimeout(slow);
    if (!started) return send(res, 502, { error: err ? err.message : 'przerwano' }, origin);
    try { res.end(); } catch (e) { /* page went away */ }
  }
  function push(f, dur) { res.write(mp4Frame(++seq, dts, dur, f.nals, f.key)); dts += dur; }
  var rtsp = openRtsp(cam.url, {
    track: function (sps, pps) {
      var h = { 'Content-Type': 'video/mp4', 'X-Codec': 'avc1.' + sps.toString('hex', 1, 4), 'Access-Control-Expose-Headers': 'X-Codec' };
      for (var k in BASE_HEADERS) h[k] = BASE_HEADERS[k];
      if (origin) h['Access-Control-Allow-Origin'] = origin;
      started = true; res.writeHead(200, h); res.write(mp4Init(sps, pps));
    },
    frame: function (nals, ts, key) {
      if (finished) return;
      // WHY: a page that stopped reading must not fill the TV's small memory
      if (res.socket && res.socket.bufferSize > 6000000) return rtsp && rtsp.close();
      // Each frame lasts until the next one arrives, so one frame is held back.
      if (prev) { var d = (ts - prev.ts) | 0; push(prev, d > 0 && d < 900000 ? d : 3000); }
      prev = { nals: nals, ts: ts, key: key };
    },
    end: finish
  });
  var slow = setTimeout(function () { if (!started) { finish(new Error('kamera nie przysłała obrazu')); rtsp.close(); } }, 15000);
  res.on('close', function () { rtsp.close(); });
  res.on('error', function () { rtsp.close(); });
}

// A Home Assistant camera entity: its MJPEG stream, with the token added here.
function camHa(cam, res) {
  function miss() { try { res.writeHead(502, { 'Cache-Control': 'no-store' }); } catch (e) { /* already sent */ } res.end(); }
  if (!config.haUrl || !config.haToken) return miss();
  var u = url.parse(config.haUrl + '/api/camera_proxy_stream/' + cam.ha);
  var r = (u.protocol === 'https:' ? https : http).request({ hostname: u.hostname, port: u.port, path: u.path, headers: haHeaders() }, function (up) {
    if (up.statusCode !== 200) { up.resume(); return miss(); }
    res.writeHead(200, { 'Content-Type': up.headers['content-type'] || 'multipart/x-mixed-replace', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    up.on('error', function () { res.end(); });
    up.pipe(res);
  });
  r.on('error', miss);
  res.on('close', function () { r.abort(); });
  res.on('error', function () { r.abort(); });
  r.end();
}

// Looks for cameras on the TV's own /24 network: who answers on the RTSP port or
// on Dahua's service port (37777). It only connects and asks; it tries no passwords.
var scanning = false;
function tryPort(ip, port, talk, cb) {
  var done = false, text = '', s = net.connect(port, ip);
  function finish(open) { if (done) return; done = true; clearTimeout(t); s.destroy(); cb(open, text); }
  var t = setTimeout(function () { finish(false); }, 1200);
  s.on('connect', function () {
    if (!talk) return finish(true);
    clearTimeout(t); t = setTimeout(function () { finish(true); }, 2000);
    s.write('DESCRIBE rtsp://' + ip + ':' + port + '/cam/realmonitor?channel=1&subtype=1 RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: TVHome\r\nAccept: application/sdp\r\n\r\n');
  });
  s.on('data', function (d) { text += d.toString('binary'); if (text.length > 4000 || text.indexOf('\r\n\r\n') >= 0) finish(true); });
  s.on('error', function () { finish(false); });
  s.on('close', function () { finish(text.length > 0); });
}
function scanCameras(cb) {
  var me = process.env && process.env.TVHOME_DEV_NET || lanIp(), found = {}, jobs = [];
  if (!me) return cb(new Error('telewizor nie zna swojego adresu w sieci'));
  if (scanning) return cb(new Error('szukanie już trwa'));
  scanning = true;
  var net24 = me.replace(/[0-9]+$/, '');
  for (var i = 1; i < 255; i++) if (net24 + i !== me || process.env.TVHOME_DEV_NET) jobs.push({ ip: net24 + i, port: 554 }, { ip: net24 + i, port: 37777 });
  pool(jobs, 48, function (j, done) {
    tryPort(j.ip, j.port, j.port === 554, function (open, text) {
      if (open) {
        var f = found[j.ip] || (found[j.ip] = { ip: j.ip, rtsp: false, dahua: false });
        if (j.port === 554) { f.rtsp = /^RTSP\/1/.test(text); if (/realm="Login to /i.test(text) || /Server: *Dahua/i.test(text)) f.dahua = true; if (/realm="(IP Camera|DS-|HikvisionDS)/i.test(text)) f.hik = true; } else f.dahua = true;
      }
      done();
    });
  }, function () {
    scanning = false;
    cb(null, Object.keys(found).map(function (k) { return found[k]; }).sort(function (a, b) { return parseInt(a.ip.split('.')[3], 10) - parseInt(b.ip.split('.')[3], 10); }));
  });
}

function camerasScript() {
  var $ = function (i) { return document.getElementById(i); };
  function say(t) { $('msg').textContent = t; }
  function post(path, body, cb) {
    var x = new XMLHttpRequest();
    x.open('POST', path); x.setRequestHeader('X-TVHome-Code', $('code').value.replace(/[^0-9]/g, ''));
    x.onload = function () { var j = {}; try { j = JSON.parse(x.responseText); } catch (e) { /* not JSON */ } cb(x.status === 200 ? null : j.error || 'Błąd ' + x.status, j); };
    x.onerror = function () { cb('Brak połączenia z TV'); };
    x.send(body ? JSON.stringify(body) : '');
  }
  function btn(t, fn) { var b = document.createElement('button'); b.className = 's'; b.textContent = t; b.onclick = fn; return b; }
  function show(j) {
    $('rest').style.display = 'block';
    var box = $('list'), sel = $('ha'); box.textContent = ''; sel.textContent = '';
    if (!j.cams.length) box.textContent = 'Nie ma jeszcze żadnej kamery.';
    j.cams.forEach(function (c) {
      var d = document.createElement('div'), t = document.createElement('div'), b = document.createElement('b'), s = document.createElement('small');
      d.className = 'e'; b.textContent = c.name; s.textContent = c.where;
      t.appendChild(b); t.appendChild(document.createElement('br')); t.appendChild(s); t.appendChild(document.createElement('br'));
      if (c.rtsp) t.appendChild(btn('Sprawdź', function () { say('Łączę z „' + c.name + '”…'); post('/kamery/test', { id: c.id }, function (e, r) { say(c.name + ': ' + (e || 'działa, obraz ' + r.size)); window.scrollTo(0, 0); }); }));
      t.appendChild(btn('Usuń', function () { if (confirm('Usunąć kamerę „' + c.name + '”?')) post('/kamery/del', { id: c.id }, done('Usunięto.')); }));
      d.appendChild(t); box.appendChild(d);
    });
    var o = document.createElement('option'); o.value = ''; o.textContent = j.ha.length ? 'Wybierz kamerę' : 'Brak kamer lub połączenia z Home Assistant'; sel.appendChild(o);
    j.ha.forEach(function (h) { var p = document.createElement('option'); p.value = h.id; p.textContent = h.name; sel.appendChild(p); });
  }
  function done(t) { return function (e, j) { if (e) return say(e); say(t); show(j); }; }
  $('load').onclick = function () { say('Łączę…'); post('/kamery/list', null, done('')); };
  $('add').onclick = function () { post('/kamery/add', { name: $('name').value, url: $('url').value }, function (e, j) { if (!e) { $('name').value = ''; $('url').value = ''; } done('Dodano. Naciśnij „Sprawdź” przy kamerze.')(e, j); window.scrollTo(0, 0); }); };
  $('scan').onclick = function () {
    say('Szukam kamer w sieci, to potrwa do minuty…'); $('found').textContent = '';
    post('/kamery/szukaj', null, function (e, j) {
      if (e) return say(e);
      say(j.found.length ? 'Znaleziono urządzeń: ' + j.found.length : 'Nie znaleziono kamer z włączonym RTSP w tej sieci.');
      j.found.forEach(function (f) {
        var d = document.createElement('div'), t = document.createElement('div'), b = document.createElement('b'), s = document.createElement('small');
        d.className = 'e'; b.textContent = f.ip; s.textContent = (f.dahua ? 'Dahua lub Imou' : f.hik ? 'prawdopodobnie Hikvision' : 'inne urządzenie') + (f.rtsp ? ' · RTSP działa' : ' · RTSP nie odpowiada, włącz go w urządzeniu');
        t.appendChild(b); t.appendChild(document.createElement('br')); t.appendChild(s); t.appendChild(document.createElement('br'));
        if (f.rtsp) t.appendChild(btn('Wpisz adres', function () {
          $('url').value = 'rtsp://admin:HASLO@' + f.ip + ':554' + (f.dahua ? '/cam/realmonitor?channel=1&subtype=1' : f.hik ? '/Streaming/Channels/102' : '/');
          $('url').scrollIntoView(); say('Zamień HASLO na hasło kamery i naciśnij Dodaj.');
        }));
        d.appendChild(t); $('found').appendChild(d);
      });
    });
  };
  $('addha').onclick = function () { var s = $('ha'); if (!s.value) return say('Wybierz kamerę z listy.'); post('/kamery/add', { ha: s.value, name: s.options[s.selectedIndex].textContent }, done('Dodano kamerę z Home Assistant.')); };
}

function camerasPage(res) {
  phonePage(res, 'Kamery na TV', '<style>button.s{width:auto;margin:10px 10px 0 0;padding:9px 16px;font-size:15px;background:#2a2f3d}select{width:100%;padding:12px;font-size:16px;border-radius:8px;border:1px solid #2a2f3d;background:#121520;color:#f4f5f8}h2{margin-top:30px;font-size:19px}</style>' +
    '<h1>Kamery na TV</h1><label>Kod z ekranu TV (APPS → Settings)<input id="code" class="w" type="tel" autocomplete="off"></label><button id="load">Pokaż kamery</button><div id="msg"></div>' +
    '<div id="rest" style="display:none"><div id="list"></div><h2>Znajdź kamery w sieci</h2><button id="scan">Szukaj kamer</button><div id="found"></div><h2>Dodaj kamerę RTSP</h2><label>Nazwa<input id="name" class="w" maxlength="40" placeholder="np. Podjazd"></label>' +
    '<label>Adres<input id="url" class="w" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="rtsp://login:haslo@192.168.0.50:554/sciezka"></label><button id="add">Dodaj</button>' +
    '<p><small>Obraz musi być w H.264. Najlepiej podaj strumień dodatkowy (substream) kamery.</small></p><h2>Albo kamera z Home Assistant</h2><select id="ha"></select><button id="addha">Dodaj</button></div>' +
    '<p><small>Hasła kamer są zapisane tylko na telewizorze. Ta strona nie jest szyfrowana, używaj jej tylko w domowej sieci.</small></p>', '(' + camerasScript.toString() + ')();');
}

function camerasPost(p, req, res) {
  if (!codeOk(req, res)) return;
  function save(list) {
    var next = {};
    for (var k in config) next[k] = config[k];
    next.cameras = list; config = next; configVersion = Date.now();
  }
  function list() {
    var cams = (config.cameras || []).map(function (c) { var r = c.url && parseRtsp(c.url); return { id: c.id, name: c.name, rtsp: !!c.url, where: r ? r.host + ':' + r.port : c.ha }; });
    if (config.haOff || !config.haUrl || !config.haToken) return send(res, 200, { cams: cams, ha: [] });
    getJson(config.haUrl + '/api/states', haHeaders(), function (err, l) {
      var ha = err || !Array.isArray(l) ? [] : l.filter(function (s) { return s && entityId(s.entity_id, 'camera'); }).map(function (s) { return { id: s.entity_id, name: str((s.attributes || {}).friendly_name, 40) || s.entity_id }; });
      send(res, 200, { cams: cams, ha: ha });
    });
  }
  readBody(req, function (b) {
    var j = {};
    if (b) try { j = JSON.parse(b) || {}; } catch (e) { return send(res, 400, { error: 'Błędne dane.' }); }
    var cams = (config.cameras || []).slice();
    if (p === '/kamery/list') return list();
    if (p === '/kamery/szukaj') return scanCameras(function (e, f) { e ? send(res, 409, { error: e.message }) : send(res, 200, { found: f }); });
    if (p === '/kamery/del') { save(cams.filter(function (c) { return c.id !== j.id; })); return list(); }
    if (p === '/kamery/add') {
      if (cams.length >= MAX_CAMS) return send(res, 409, { error: 'Limit to ' + MAX_CAMS + ' kamer.' });
      var ha = entityId(j.ha, 'camera'), u = str(j.url, 500).trim(), name = str(j.name, 40).trim();
      if (!ha && !parseRtsp(u)) return send(res, 400, { error: 'Adres musi wyglądać tak: rtsp://login:haslo@192.168.0.50:554/sciezka' });
      cams.push(ha ? { id: rand(), name: name || ha, ha: ha } : { id: rand(), name: name || 'Kamera ' + (cams.length + 1), url: u });
      save(cams); return list();
    }
    var cam = camById(j.id), size = null;
    if (!cam || !cam.url) return send(res, 404, { error: 'Nie ma takiej kamery.' });
    var over = false, t = setTimeout(function () { answer(new Error('kamera nie przysłała obrazu')); }, 15000), c = openRtsp(cam.url, {
      track: function (sps) { var s = spsSize(sps); size = s.w + '×' + s.h; }, frame: function () { answer(null); }, end: function (e) { answer(e || new Error('przerwano')); } });
    function answer(e) { if (over) return; over = true; clearTimeout(t); e ? send(res, 502, { error: e.message }) : send(res, 200, { size: size }); if (c) c.close(); }
  });
}

// --- server -----------------------------------------------------------------

var serviceError = '';

var server = http.createServer(function (req, res) {
  // WHY: this code runs inside TizenBrew's own background process, so an
  // uncaught error here would take TizenBrew down with it ("unable to load page")
  try { handle(req, res); } catch (e) {
    serviceError = e && e.message || String(e);
    try { send(res, 500, { error: 'internal error' }); } catch (e2) { /* response already sent */ }
  }
});
server.on('error', function (e) { serviceError = e && (e.code || e.message) || 'server error'; });
server.listen(PORT, '0.0.0.0');

function handle(req, res) {
  var u = url.parse(req.url, true), p = u.pathname, q = u.query;

  if (p === '/setup' && req.method === 'GET') return sendHtml(res, 200, setupPage(''));
  if (p === '/setup' && req.method === 'POST') return readBody(req, function (b) { saveSetup(b, res); });

  if (p === '/encje' && req.method === 'GET') return entitiesPage(res);
  if ((p === '/encje/list' || p === '/encje/save') && req.method === 'POST') return entitiesPost(p, req, res);
  if (p === '/kamery' && req.method === 'GET') return camerasPage(res);
  if (/^\/kamery\/(list|add|del|test|szukaj)$/.test(p) && req.method === 'POST') return camerasPost(p, req, res);
  if (p === '/photos' && req.method === 'GET') return photosPage(res);
  if ((p === '/photos' || p === '/photos/clear') && req.method === 'POST') return photosPost(p, req, res);

  if (!isLocal(req)) return send(res, 403, { error: 'local only' });
  // Pictures are loaded by CSS, which can't send the custom header; they hold no tokens.
  if (p.indexOf('/wall/') === 0 && req.method === 'GET') return wallPicture(p, res);
  if (p.indexOf('/icon/') === 0 && req.method === 'GET') return iconRequest(p, res);
  // An <img> can't send the header either; the camera's id is random.
  if (p.indexOf('/camha/') === 0 && req.method === 'GET') { var hc = camById(p.slice(7)); if (hc && hc.ha) return camHa(hc, res); res.writeHead(404); return res.end(); }
  var origin = PAGE_ORIGINS.indexOf(req.headers.origin) >= 0 ? req.headers.origin : null;
  // WHY: a custom header can only be sent cross-origin after a CORS preflight,
  // and the preflight is only approved for the launcher page's origin. That
  // stops other web pages on the TV from firing blind requests at this service.
  if (req.method === 'OPTIONS') {
    if (!origin) { res.writeHead(403); return res.end(); }
    res.writeHead(204, { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'X-TVHome, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600' });
    return res.end();
  }
  if (req.headers['x-tvhome'] !== '1') return send(res, 403, { error: 'missing header' });
  function ok(v) { send(res, 200, v || { ok: true }, origin); }
  function fail(e) { send(res, 502, { error: e && e.message || String(e) }, origin); }
  function reply(err, v) { err ? fail(err) : ok(v); }
  var t = q.key ? targets[String(q.key)] : null;

  if (p === '/ping') return ok({ ok: true, code: CODE, ip: lanIp(), port: PORT, version: configVersion, tizen: !!hasTizen() });
  if (p === '/config' && req.method === 'GET') return ok({ version: configVersion, config: config });
  if (p === '/config' && req.method === 'POST') {
    // The page restores its saved copy after a TV restart (this service keeps config in memory only).
    return readBody(req, function (b) {
      try {
        var saved = JSON.parse(b);
        if (saved && typeof saved.config === 'object' && saved.version >= configVersion) {
          var keep = { samsungFeed: config.samsungFeed, haOff: config.haOff };
          config = saved.config; configVersion = saved.version;
          if (keep.samsungFeed === false) config.samsungFeed = false;
          if (keep.haOff) config.haOff = true;
          haCache = null; mediaAt = 0; jfUserId = null; libIds = null;
        }
        ok({ ok: true, version: configVersion });
      } catch (e) { send(res, 400, { error: 'bad json' }, origin); }
    });
  }
  if (p === '/switches') { config.samsungFeed = q.feed !== '0'; config.haOff = q.ha === '0'; mediaAt = 0; haCache = null; return ok(); }
  if (p === '/diag') return ok({ error: serviceError, feed: feedDiag, icons: Object.keys(iconCache).length, iconError: iconDiag, node: typeof process !== 'undefined' ? process.version : '', tizen: !!hasTizen() });
  if (p === '/ha') return haValues(reply);
  if (p === '/cam/live') { var lc = camById(String(q.id || '')); return lc && lc.url ? camLive(lc, req, res, origin) : fail(new Error('nie ma takiej kamery')); }
  if (p === '/ha/entity') return haEntity(String(q.id || ''), reply);
  if (p === '/ha/action') return haAction(String(q.do || ''), q.value, reply);
  if (p === '/media') return media(q.force === '1', ok);
  if (p === '/browse') {
    var cat = String(q.cat || '');
    if (cat.indexOf('wall:') === 0) return wallBrowse(cat.slice(5), q.start, reply);
    if (cat === 'apps') return hasTizen() ? appsBrowse(reply) : fail(new Error('tizen API not available'));
    if (cat === 'archive') return archiveBrowse(q.start, reply);
    if (cat.indexOf('live:') === 0) return liveCategory(cat.slice(5), reply);
    return jfBrowse(cat, q.start, reply);
  }
  if (p === '/live/categories') return liveCategories(reply);
  if (p === '/live/find') {
    var want = String(q.url || ''), lang = String(q.lang || '');
    if (!PLAYLISTS[lang]) return fail(new Error('unknown list'));
    return liveList(lang, function (err, chs) {
      if (err) return fail(err);
      var ch = chs.filter(function (c) { return c.url === want; })[0];
      ch ? ok(cardForChannel(ch)) : fail(new Error('channel no longer listed'));
    });
  }
  if (p === '/play') {
    if (!t) return fail(new Error('item expired, try again'));
    if (t.kind === 'live') return ok({ url: t.url, live: true, lang: t.lang, title: t.name, sub: LANG_NAME[t.lang] + ' · ' + t.group });
    if (t.kind === 'jf') return jfPlay(t, reply);
    if (t.kind === 'archive') return archivePlay(t, reply);
    return fail(new Error('not playable here'));
  }
  if (p === '/report') return jfReport(String(q.key || ''), String(q.event || ''), q.pos, q.paused === '1', reply);
  if (p === '/dead') { markDead(t); return ok(); }
  if (p === '/forget') return t && t.kind === 'jf' ? jfForget(t, reply) : fail(new Error('only Jellyfin items can be removed here'));
  if (!hasTizen() && /^\/(launch|open|inputs)$/.test(p)) return send(res, 503, { error: 'tizen API not available' }, origin);
  // An app the user pinned: the id came from this TV's own list earlier.
  if (p === '/launch' && q.id) return /^[A-Za-z0-9._-]{3,100}$/.test(String(q.id)) ? launchApp({ ids: [String(q.id)], name: str(q.name, 60) }, reply) : fail(new Error('bad app id'));
  if (p === '/launch') { var app = APPS[q.app]; return app ? launchApp(app, reply) : fail(new Error('unknown app')); }
  if (p === '/open' && t && t.kind === 'app') return launchFirst([t.id], null, reply);
  if (p === '/open') return t && t.kind === 'samsung' ? openSamsung(t, reply) : fail(new Error('item expired, try again'));
  if (p === '/inputs') return inputs(ok);
  send(res, 404, { error: 'not found' }, origin);
}
