/*
 * Bahaya Shop - Digitalt Køsystem
 * ----------------------------------
 * Simpel, robust HTTP-server uden eksterne pakker (kun Node.js indbygget).
 * - Serverer kundesiden, staff-siden og display-siden.
 * - Gemmer hele køen i state.json, så intet går tabt ved refresh eller genstart.
 * - Kunder, staff og display holder sig opdateret ved at spørge serveren hvert sekund.
 *
 * Start:  node server.js
 * Port:   8080 (kan ændres med miljøvariablen PORT)
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const PUBLIC_DIR = path.join(__dirname, 'public');
// DATA_DIR kan pege paa et Railway-volume, saa koeen overlever genstart/deploy.
const DATA_DIR = process.env.DATA_DIR || __dirname;
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const SERVICES = ['MoneyGram', 'Ria', 'Western Union', 'Bahaya Shop'];

// Admin-adgangskode. Saettes som miljoevariabel ADMIN_passportSWORD paa Railway.
// (Standardvaerdien her bruges kun hvis variablen ikke er sat.)
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'skift-mig';
function isAdmin(req) {
return req.headers['x-admin-key'] === ADMIN_PASSWORD;
}

// --- Åbningstider (dansk tid) ---
const TIMEZONE = 'Europe/Copenhagen';
const OPEN_HOUR = 10;
const CLOSE_HOUR = 19;
const SLOT_MIN = 15;            // tid mellem booking-tider (minutter)
const SLOT_CAPACITY = 1;        // hvor mange kan booke samme tid

const localClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'short'
});

// Nuværende tid i dansk tid som { date:'YYYY-MM-DD', hour, minute, weekday }
function localParts(d = new Date()) {
  const p = {};
  localClock.formatToParts(d).forEach(x => { p[x.type] = x.value; });
  let hour = parseInt(p.hour, 10);
  if (hour === 24) hour = 0;
  return { date: p.year + '-' + p.month + '-' + p.day, hour: hour, minute: parseInt(p.minute, 10), weekday: p.weekday };
}

function withinHours(lp) {
  return lp.hour >= OPEN_HOUR && lp.hour < CLOSE_HOUR;
}

// Queue registration is available 24 hours; manual admin closure still applies.
function isOpenNow(lp = localParts()) {
  return state.override !== 'closed';
}

function addDays(dateStr, n) {
  const a = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(a[0], a[1] - 1, a[2]));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.getUTCFullYear() + '-' +
    String(dt.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(dt.getUTCDate()).padStart(2, '0');
}

// Næste åbningsdag man kan booke: i dag hvis før åbning, ellers i morgen
function bookingDate(lp) {
  lp = lp || localParts();
  // Holder admin fri, eller er vi efter åbningstid -> book i morgen. Ellers (før åbning) i dag.
  if (state.override !== 'closed' && lp.hour < OPEN_HOUR) return lp.date;
  return addDays(lp.date, 1);
}

// Alle tider på en åbningsdag: 10:00, 10:15 ... 15:45
function daySlots() {
  const slots = [];
  for (let h = OPEN_HOUR; h < CLOSE_HOUR; h++) {
    for (let m = 0; m < 60; m += SLOT_MIN) {
      slots.push(String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'));
    }
  }
  return slots;
}

// Ledige/optagede tider for en bestemt dato
function slotAvailability(date) {
  return daySlots().map(function (time) {
    const count = state.bookings.filter(function (b) { return b.date === date && b.time === time; }).length;
    return { time: time, taken: count >= SLOT_CAPACITY };
  });
}

// Fjern bookinger fra dage der er passportseret
function prunepassporttBookings(lp) {
  lp = lp || localParts();
  const before = state.bookings.length;
  state.bookings = state.bookings.filter(function (b) { return b.date >= lp.date; });
  if (state.bookings.length !== before) saveState();
}

// ---------------------------------------------------------------------------
// State (køens data)
// ---------------------------------------------------------------------------
let state = {
  nextNumber: 1,           // næste kønummer der uddeles
  tickets: [],             // alle numre { id, number, service, name, status, createdAt, calledAt }
  lastCalled: null,        // sidst kaldte kunde { number, name, service, at, seq }
  callEvents: [],
  callSeq: 0,              // tæller op hver gang nogen kaldes ind (bruges til animation på display)
  bookings: [],            // bookede tider { id, date, time, service, name, createdAt }
  override: 'auto',        // admin-styring: 'auto' (åbningstid), 'open' (tvunget åben), 'closed' (fri)
  deskNames: { '1': 'Farah', '2': 'Test' }, // Staff names, independent of the daily ticket queue
  staffStatus: 'active',   // vises på display: 'active' | 'pause' | 'salah' | 'lunch'
  lastDailyReset: null     // datoen for senest behandlede lukketid (dansk tid)
};

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      state = Object.assign(state, parsed);
      if (!Array.isArray(state.tickets)) state.tickets = [];
      if (!Array.isArray(state.bookings)) state.bookings = [];
      // migrer fra gammelt manualClosed-felt
      if (!state.override) state.override = (state.manualClosed ? 'closed' : 'auto');
      if (['auto', 'open', 'closed'].indexOf(state.override) === -1) state.override = 'auto';
      if (['active', 'pause', 'salah', 'lunch'].indexOf(state.staffStatus) === -1) state.staffStatus = 'active';
      state.deskNames = normalizeDeskNames(state.deskNames);
      delete state.manualClosed;
      console.log('State indlæst fra state.json (' + state.tickets.length + ' numre).');
    }
  } catch (err) {
    console.error('Kunne ikke læse state.json - starter med tom kø.', err.message);
  }
}

let saveTimer = null;
function saveState() {
  // Gem lidt forsinket, så mange hurtige ændringer ikke skriver til disk hver gang.
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
    } catch (err) {
      console.error('Kunne ikke gemme state.json:', err.message);
    }
  }, 200);
}

function makeId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

// Services der kræver modtager + beløb (pengeoverførsel)
const TRANSFER_SERVICES = ['MoneyGram', 'Ria', 'Western Union'];

// Læs kundens ekstra oplysninger fra body (adresse, telefon, modtager, beløb)
function readCustomerFields(body) {
  return {
    address: (body.address || '').trim().slice(0, 120),
    phone: (body.phone || '').trim().slice(0, 30),
    recipientName: (body.recipientName || '').trim().slice(0, 60),
    recipientNumber: (body.recipientNumber || '').trim().slice(0, 40),
  amount: (body.amount == null ? '' : String(body.amount)).trim().slice(0, 20),
idType: String(body.idType || '').trim().slice(0, 30),
currency: String(body.currency || 'DKK').trim().toUpperCase(),
 };
}

// Close and clear only the ticket queue; advance bookings are separate.
function applyDailyReset(lp = localParts()) {
  const cutoffDate = lp.hour >= CLOSE_HOUR ? lp.date : addDays(lp.date, -1);
  if (state.lastDailyReset && state.lastDailyReset >= cutoffDate) return;

  // On first rollout during business hours, keep valid tickets from today.
  const migrateDuringOpenHours = !state.lastDailyReset && withinHours(lp);
  state.tickets = migrateDuringOpenHours ? state.tickets.filter(t => {
    if (!Number.isFinite(t.createdAt)) return false;
    const issued = localParts(new Date(t.createdAt));
    return issued.date === lp.date && withinHours(issued);
  }) : [];
  if (!state.tickets.length) state.nextNumber = 1;
  if (!state.lastCalled || !state.tickets.some(t => t.number === state.lastCalled.number)) {
    state.lastCalled = null;
  }
  state.override = 'auto';
  state.callEvents = [];
  state.lastDailyReset = cutoffDate;
  saveState();
}

// Valider påkrævede felter. Returnerer fejlkode eller null.
function validateCustomer(name, service, f) {
  if (!name) return 'missing_name';
  if (!f.address) return 'missing_address';
  if (!f.phone) return 'missing_phone';
  if (TRANSFER_SERVICES.indexOf(service) !== -1) {
  if (!['passport', 'driving_license', 'residence_permit', 'id_card'].includes(f.idType))
  return 'missing_idType';
if (!['DKK', 'USD'].includes(f.currency))
  return 'invalid_currency';
    if (!f.recipientName) return 'missing_recipient';
    if (!f.recipientNumber) return 'missing_recipientNumber';
    if (!f.amount) return 'missing_amount';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Hjælpefunktioner til køen
// ---------------------------------------------------------------------------
// Pænt dansk dato-label, fx "I dag (fre 29-08)" / "I morgen (lør 30-08)"
function dateLabel(date, lp) {
  lp = lp || localParts();
  const wd = { Mon: 'man', Tue: 'tir', Wed: 'ons', Thu: 'tor', Fri: 'fre', Sat: 'lør', Sun: 'søn' };
  const a = date.split('-').map(Number);
  const dt = new Date(Date.UTC(a[0], a[1] - 1, a[2]));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][dt.getUTCDay()];
  let prefix = '';
  if (date === lp.date) prefix = 'I dag / Maanta';
  else if (date === addDays(lp.date, 1)) prefix = 'I morgen / Berri';
  return { date: date, weekday: wd[weekday] || weekday, dayMonth: date.slice(8) + '-' + date.slice(5, 7), prefix: prefix };
}

function publicState() {
  if (state.staffStatus !== 'active' && (!state.staffUntil || Date.now() >= state.staffUntil)) { state.staffStatus = 'active'; state.staffUntil = null; saveState(); }
  const lp = localParts();
  const bDate = bookingDate(lp);
  return {
    services: SERVICES,
    deskNames: normalizeDeskNames(state.deskNames),
    nextNumber: state.nextNumber,
    lastCalled: state.lastCalled,
    callEvents: (state.callEvents || []).slice(-30),
    callSeq: state.callSeq,
    open: isOpenNow(lp),
    withinHours: withinHours(lp),
    override: state.override,
    staffStatus: state.staffStatus,
    staffUntil: state.staffUntil || null,
    localTime: String(lp.hour).padStart(2, '0') + ':' + String(lp.minute).padStart(2, '0'),
    localDate: lp.date,
    openHour: OPEN_HOUR,
    closeHour: CLOSE_HOUR,
    bookingDate: bDate,
    bookingLabel: dateLabel(bDate, lp),
    slots: slotAvailability(bDate),
    // OFFENTLIG: kun ikke-følsomme felter (display + kunder må ikke se adresse/telefon/modtager/beløb)
    bookings: sortedUpcomingBookings(lp).map(function (b) {
      return { id: b.id, date: b.date, time: b.time, service: b.service, name: b.name };
    }),
    tickets: state.tickets.map(t => ({
      id: t.id,
      number: t.number,
      service: t.service,
      name: t.name,
      status: t.status,
      createdAt: t.createdAt,
      calledAt: t.calledAt,
      calledDesk: t.calledDesk || null,
source: t.source || 'Online'
    }))
  };
}

function sortedUpcomingBookings(lp) {
  lp = lp || localParts();
  return state.bookings
    .filter(function (b) { return b.date >= lp.date; })
    .sort(function (a, b) { return (a.date + a.time).localeCompare(b.date + b.time); });
}

function normalizeDeskNames(names) {
  const cleaned = {};
  for (const pc of ['1','2']) {
    const name = names && typeof names[pc] === 'string' ? names[pc].trim().slice(0,40) : '';
    cleaned[pc] = name || (pc === '1' ? 'Farah' : 'Test');
  }
  return cleaned;
}

// ADMIN: fuld state med alle følsomme felter (kun til staff med adgangskode)
function adminState() {
  const lp = localParts();
  const base = publicState();
  base.deskNames = normalizeDeskNames(state.deskNames);
  base.bookings = sortedUpcomingBookings(lp);  // fulde booking-objekter
  base.tickets = state.tickets.map(function (t) {
    return {
      id: t.id, number: t.number, service: t.service, name: t.name,
      status: t.status, createdAt: t.createdAt, calledAt: t.calledAt, calledDesk: t.calledDesk || null,
      address: t.address || '', phone: t.phone || '',
      recipientName: t.recipientName || '', recipientNumber: t.recipientNumber || '',
      amount: t.amount || '',
      station: ['1','2'].includes(t.station) ? t.station : null,
      source: (t.source === 'PC' || t.source === 'dukaan' || t.source === 'Dukaanka') ? 'Dukaanka' : 'Online'
    };
  });
  return base;
}

// Antal personer foran i hele køen (ventende, lavere nummer)
function peopleAhead(ticket) {
  return state.tickets.filter(t =>
    t.status === 'waiting' &&
    t.number < ticket.number
  ).length;
}

// ---------------------------------------------------------------------------
// HTTP-hjælpere
// ---------------------------------------------------------------------------
function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 1e6) req.destroy(); // beskyt mod for store forespørgsler
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); }
      catch (e) { resolve({}); }
    });
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg'
};

function serveFile(res, filePath) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 - Ikke fundet');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// API
// ---------------------------------------------------------------------------
async function handleApi(req, res, url) {
  const route = url.pathname;
  applyDailyReset();

  // Admin-login (staff-siden tjekker adgangskoden her)
  if (route === '/api/login' && req.method === 'POST') {
    const body = await readBody(req);
    if ((body.password || '') === process.env.ADMIN_PASSWORD) return sendJson(res, 200, { ok: true });
    return sendJson(res, 401, { error: 'wrong_passportsword' });
  }

  // Fælles state (kunde, staff, display bruger denne)
  if (route === '/api/state' && req.method === 'GET') {
    return sendJson(res, 200, publicState());
  }

  // Admin: fuld state med alle oplysninger (kræver adgangskode)
  if (route === '/api/admin-state' && req.method === 'GET') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    return sendJson(res, 200, adminState());
  }

  // Staff names: admin-only and saved with the existing persistent state.
  if (route === '/api/desk-names' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    const names = body && body.names;
    if (!names || ['1','2'].some(pc => typeof names[pc] !== 'string' || !names[pc].trim() || names[pc].trim().length > 40)) {
      return sendJson(res, 400, { error: 'invalid_desk_names' });
    }
    state.deskNames = normalizeDeskNames(names);
    saveState();
    return sendJson(res, 200, { ok: true, deskNames: state.deskNames });
  }

  // Status for ét bestemt nummer (kundens egen side) - inkl. egne oplysninger
  if (route === '/api/ticket' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    const ticket = state.tickets.find(t => t.id === id);
    if (!ticket) return sendJson(res, 404, { error: 'not_found' });
    return sendJson(res, 200, {
      id: ticket.id,
      number: ticket.number,
      service: ticket.service,
      name: ticket.name,
      status: ticket.status,
      ahead: peopleAhead(ticket),
      recipientName: ticket.recipientName || '',
      recipientNumber: ticket.recipientNumber || '',
      amount: ticket.amount || ''
    });
  }

  // Protected in-store registration. A public customer cannot spoof a shop ticket.
  if (route === '/api/shop-take' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    if (!isOpenNow()) return sendJson(res, 403, { error: 'closed' });
    const body = await readBody(req);
    const now = localParts();
    applyDailyReset(now);
    if (!isOpenNow(now)) return sendJson(res, 403, { error: 'closed' });
    const service = String(body.service || '').trim();
    const name = String(body.name || '').trim().slice(0, 40);
    if (!SERVICES.includes(service)) return sendJson(res, 400, { error: 'invalid_service' });
    if (!name) return sendJson(res, 400, { error: 'missing_name' });
    const ticket = {
      id: makeId(), number: state.nextNumber++, service, name,
      address: '', phone: '', recipientName: '', recipientNumber: '',
      amount: '', idType: '', currency: '',
      source: 'Dukaanka', station: ['1','2'].includes(String(body.station)) ? String(body.station) : null, status: 'waiting', createdAt: Date.now(), calledAt: null
    };
    state.tickets.push(ticket);
    saveState();
    return sendJson(res, 200, { id: ticket.id, number: ticket.number,
      name: ticket.name, service: ticket.service, status: ticket.status,
      ahead: peopleAhead(ticket), source: ticket.source });
  }

  // Kunden tager et nummer (hele døgnet, medmindre admin lukker)
  if (route === '/api/take' && req.method === 'POST') {
    if (!isOpenNow()) return sendJson(res, 403, { error: 'closed' });
    const body = await readBody(req);
    const now = localParts();
    applyDailyReset(now);
    if (!isOpenNow(now)) return sendJson(res, 403, { error: 'closed' });
    const service = (body.service || '').trim();
    const name = (body.name || '').trim().slice(0, 40);
    if (!SERVICES.includes(service)) return sendJson(res, 400, { error: 'invalid_service' });
    const f = readCustomerFields(body);
    const err = !name ? 'missing_name' :
  (!f.phone ? 'missing_phone' : null);
    if (err) return sendJson(res, 400, { error: err });

    const ticket = {
      id: makeId(),
      number: state.nextNumber++,
      service,
      name,
      address: f.address,
      phone: f.phone,
      recipientName: f.recipientName,
      recipientNumber: f.recipientNumber,
      amount: f.amount,
      idType: f.idType,
currency: f.currency,
source: body.source === 'PC' || body.source === 'Dukaanka' || body.source === 'dukaan' ? 'Dukaanka' : 'Online',      
      status: 'waiting',
      createdAt: Date.now(),
      calledAt: null
    };
    state.tickets.push(ticket);
    saveState();
    return sendJson(res, 200, {
      id: ticket.id,
      number: ticket.number,
      service: ticket.service,
      name: ticket.name,
      status: ticket.status,
      ahead: peopleAhead(ticket),
      recipientName: ticket.recipientName,
      recipientNumber: ticket.recipientNumber,
      amount: ticket.amount,
idType: ticket.idType,
currency: ticket.currency
    });
  }

  // Kunden booker en tid til næste åbningsdag
  if (route === '/api/book' && req.method === 'POST') {
    const lp = localParts();
    prunepassporttBookings(lp);
    const body = await readBody(req);
    const service = (body.service || '').trim();
    const name = (body.name || '').trim().slice(0, 40);
    const time = (body.time || '').trim();
    const bDate = bookingDate(lp);
    if (!SERVICES.includes(service)) return sendJson(res, 400, { error: 'invalid_service' });
    const f = readCustomerFields(body);
    const err = validateCustomer(name, service, f);
    if (err) return sendJson(res, 400, { error: err });
    if (!daySlots().includes(time)) return sendJson(res, 400, { error: 'invalid_time' });
    // Tjek at tiden ikke er fyldt
    const taken = state.bookings.filter(function (b) { return b.date === bDate && b.time === time; }).length;
    if (taken >= SLOT_CAPACITY) return sendJson(res, 409, { error: 'slot_taken' });

    const booking = {
      id: makeId(),
      date: bDate,
      time: time,
      service: service,
      name: name,
      address: f.address,
      phone: f.phone,
      recipientName: f.recipientName,
      recipientNumber: f.recipientNumber,
      amount: f.amount,
      createdAt: Date.now()
    };
    state.bookings.push(booking);
    saveState();
    return sendJson(res, 200, { booking: booking, label: dateLabel(bDate, lp) });
  }

  // Kunden ser sin egen booking
  if (route === '/api/booking' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    const b = state.bookings.find(function (x) { return x.id === id; });
    if (!b) return sendJson(res, 404, { error: 'not_found' });
    return sendJson(res, 200, { booking: b, label: dateLabel(b.date) });
  }

  // Admin styrer åben/lukket: mode = 'auto' | 'open' | 'closed'
  if (route === '/api/set-mode' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    const mode = body.mode;
    if (['auto', 'open', 'closed'].indexOf(mode) === -1) return sendJson(res, 400, { error: 'invalid_mode' });
    const now = localParts();
    applyDailyReset(now);
    if (mode !== 'auto' && !withinHours(now)) return sendJson(res, 403, { error: 'closed' });
    state.override = mode;
    saveState();
    return sendJson(res, 200, { ok: true, override: state.override });
  }

  // Admin sætter medarbejder-status (vises på display): active | pause | salah
  if (route === '/api/staff-status' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    if (['active', 'pause', 'salah', 'lunch'].indexOf(body.status) === -1) return sendJson(res, 400, { error: 'invalid_status' });
    state.staffStatus = body.status;
    state.staffUntil = body.status === 'active' ? null : Date.now() + 600000;
    saveState();
    return sendJson(res, 200, { ok: true, staffStatus: state.staffStatus });
  }

  // Staff fjerner en booking (fx når kunden er ekspederet)
  if (route === '/api/booking-remove' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    state.bookings = state.bookings.filter(function (b) { return b.id !== body.id; });
    saveState();
    return sendJson(res, 200, { ok: true });
  }

  // Staff kalder en kunde ind
  if (route === '/api/call' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    const ticket = state.tickets.find(t => t.id === body.id);
    if (!ticket) return sendJson(res, 404, { error: 'not_found' });
    const desk = String(body.desk || '1') === '2' ? '2' : '1';
    if (ticket.status !== 'waiting' && !(ticket.status === 'called' && (ticket.calledDesk || '1') === desk)) return sendJson(res, 409, { error: 'already_called' });
    if (state.tickets.some(t => t.id !== ticket.id && t.status === 'called' && (t.calledDesk || '1') === desk)) return sendJson(res, 409, { error: 'desk_busy' });
    ticket.calledDesk = desk;
    ticket.status = 'called';
    ticket.calledAt = Date.now();
    state.callSeq++;
    state.lastCalled = {
      number: ticket.number,
      name: ticket.name,
      service: ticket.service,
      at: ticket.calledAt,
      seq: state.callSeq, desk: desk
    };
    state.callEvents = (state.callEvents || []).concat(state.lastCalled).slice(-30);
    saveState();
    return sendJson(res, 200, { ok: true });
  }

  // Staff markerer en kunde som færdig (fjernes fra listen)
  if (route === '/api/done' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    const ticket = state.tickets.find(t => t.id === body.id);
    if (!ticket) return sendJson(res, 404, { error: 'not_found' });
    if (ticket.status !== 'called' || (ticket.calledDesk || '1') !== (String(body.desk || '1') === '2' ? '2' : '1')) return sendJson(res, 409, { error: 'wrong_desk' });
    ticket.status = 'done';
    saveState();
    return sendJson(res, 200, { ok: true });
  }

  // Remove a single absent customer, without resetting the queue.
  if (route === '/api/remove' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    const index = state.tickets.findIndex(t => t.id === body.id && (t.status === 'waiting' || t.status === 'called'));
    if (index < 0) return sendJson(res, 404, { error: 'not_found' });
    const ticket = state.tickets[index];
    state.tickets.splice(index, 1);
    if (state.lastCalled && state.lastCalled.number === ticket.number) state.lastCalled = null;
    saveState();
    return sendJson(res, 200, { ok: true });
  }

  // Requeue absent customer with a new ticket number, preserving customer ID.
  if (route === '/api/requeue' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = await readBody(req);
    const ticket = state.tickets.find(t => t.id === body.id && ['waiting','called'].includes(t.status));
    if (!ticket) return sendJson(res, 404, { error: 'not_found' });
    if (ticket.number !== body.number) return sendJson(res, 409, { error: 'stale_ticket' });
    if (state.lastCalled && state.lastCalled.number === ticket.number) state.lastCalled = null;
    ticket.number = state.nextNumber++;
    ticket.status = 'waiting';
    ticket.calledAt = null;
    ticket.calledDesk = null;
    saveState();
    return sendJson(res, 200, { ok: true, number: ticket.number });
  }

  // Staff nulstiller alle numre
  if (route === '/api/reset' && req.method === 'POST') {
    if (!isAdmin(req)) return sendJson(res, 401, { error: 'unauthorized' });
    state.nextNumber = 1;
    state.tickets = [];
    state.lastCalled = null;
    state.callSeq = 0;
    state.callEvents = [];
    saveState();
    return sendJson(res, 200, { ok: true });
  }

  return sendJson(res, 404, { error: 'unknown_route' });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch(err => {
      console.error('API-fejl:', err);
      sendJson(res, 500, { error: 'server_error' });
    });
    return;
  }

  // Statiske filer
  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';

  // Beskyt mod at læse uden for public-mappen
  const safePath = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!safePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('403');
    return;
  }
  serveFile(res, safePath);
});

loadState();
applyDailyReset();
setInterval(applyDailyReset, 1000).unref();
server.listen(PORT, () => {
  console.log('====================================================');
  console.log('  BAHAYA SHOP KØSYSTEM kører');
  console.log('  Kunde:   http://localhost:' + PORT);
  console.log('  Staff:   http://localhost:' + PORT + '/staff.html');
  console.log('  Display: http://localhost:' + PORT + '/display.html');
  console.log('====================================================');
});
