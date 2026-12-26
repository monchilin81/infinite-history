// tools/fake-idb.mjs — IndexedDB falso en memoria para las pruebas con node (antes dentro de test-compact.mjs).
// Lo usan tools/test-compact.mjs y tools/test-crypto.mjs.
// ───────────────────────── IndexedDB falso ─────────────────────────
// Lo justo para store.js: open/onupgradeneeded, transacciones con varios stores (en serie, en orden de
// creación), put/add/get/delete/count/openCursor con rangos, oncomplete/onerror/onabort y abort().
// Cada transacción de escritura trabaja sobre una copia y solo la vuelca al confirmar: si aborta, no cambia nada.
export const ktype = (k) => (typeof k === 'number' ? 0 : 1);
export const cmp = (a, b) => (ktype(a) - ktype(b)) || (a < b ? -1 : a > b ? 1 : 0);

export class FakeKeyRange {
  constructor(lower, upper, lowerOpen = false, upperOpen = false) { Object.assign(this, { lower, upper, lowerOpen, upperOpen }); }
  includes(k) {
    if (this.lower !== undefined) { const c = cmp(k, this.lower); if (c < 0 || (c === 0 && this.lowerOpen)) return false; }
    if (this.upper !== undefined) { const c = cmp(k, this.upper); if (c > 0 || (c === 0 && this.upperOpen)) return false; }
    return true;
  }
  static lowerBound(x, open = false) { return new FakeKeyRange(x, undefined, open, false); }
  static upperBound(x, open = false) { return new FakeKeyRange(undefined, x, false, open); }
  static bound(l, u, lo = false, uo = false) { return new FakeKeyRange(l, u, lo, uo); }
  static only(x) { return new FakeKeyRange(x, x); }
}
const inRange = (range, k) => (range == null ? true : range instanceof FakeKeyRange ? range.includes(k) : cmp(range, k) === 0);
const err = (name, msg) => Object.assign(new Error(msg || name), { name });

class FakeRequest { constructor(tx, run) { this.tx = tx; this.run = run; this.result = undefined; this.error = null; this.onsuccess = null; this.onerror = null; } }

class FakeStoreHandle {
  constructor(tx, name) { this.tx = tx; this.name = name; }
  _req(op, fn) { return this.tx._push(new FakeRequest(this.tx, (ws) => fn(ws)), this.name, op); }
  put(value, key) { return this._req('put', (ws) => ws.write(value, key, false)); }
  add(value, key) { return this._req('add', (ws) => ws.write(value, key, true)); }
  get(key) { return this._req('get', (ws) => (ws.data.has(key) ? structuredClone(ws.data.get(key)) : undefined)); }
  delete(q) { return this._req('delete', (ws) => { for (const k of [...ws.data.keys()]) if (inRange(q, k)) ws.data.delete(k); ws.sorted = null; }); }
  count(range) { return this._req('count', (ws) => { let n = 0; for (const k of ws.data.keys()) if (inRange(range, k)) n++; return n; }); }
  openCursor(range) {
    let last; let req;
    const step = (ws) => {
      const keys = ws.keys();
      let lo = 0, hi = keys.length;                       // primera clave > last
      if (last !== undefined) { while (lo < hi) { const m = (lo + hi) >> 1; if (cmp(keys[m], last) <= 0) lo = m + 1; else hi = m; } }
      else lo = 0;
      for (let i = lo; i < keys.length; i++) {
        const k = keys[i];
        if (!inRange(range, k)) { if (range && range.upper !== undefined && cmp(k, range.upper) > 0) break; continue; }
        last = k;
        return { key: k, value: structuredClone(ws.data.get(k)), continue: () => this.tx._push(req, this.name, 'cursor') };
      }
      return null;
    };
    req = this._req('cursor', step);
    req.run = step;
    return req;
  }
}

class WorkStore {
  constructor(def, copy) { this.def = def; this.data = copy ? new Map(def.data) : def.data; this.next = def.next; this.sorted = null; }
  keys() { if (!this.sorted) this.sorted = [...this.data.keys()].sort(cmp); return this.sorted; }
  write(value, key, isAdd) {
    let k = this.def.keyPath ? value[this.def.keyPath] : key;
    if (k === undefined) { if (!this.def.autoIncrement) throw err('DataError'); k = this.next++; }
    else if (this.def.autoIncrement && typeof k === 'number' && k >= this.next) this.next = Math.floor(k) + 1;
    if (isAdd && this.data.has(k)) throw err('ConstraintError', 'clave repetida');
    if (!this.data.has(k)) this.sorted = null;
    this.data.set(k, structuredClone(value));
    return k;
  }
}

class FakeTx {
  constructor(factory, rec, names, mode) {
    Object.assign(this, { factory, rec, names, mode, queue: [], state: 'waiting', error: null, oncomplete: null, onerror: null, onabort: null });
  }
  objectStore(n) { if (!this.names.includes(n)) throw err('NotFoundError', n); return new FakeStoreHandle(this, n); }
  _push(req, store, op) { if (this.state === 'done') throw err('TransactionInactiveError'); req.store = store; req.op = op; this.queue.push(req); return req; }
  _begin() {
    this.state = 'running';
    this.ws = {};
    for (const n of this.names) this.ws[n] = new WorkStore(this.rec.stores.get(n), this.mode === 'readwrite');
    this._step();
  }
  _step() {
    setImmediate(() => {
      if (this.state !== 'running') return;
      const req = this.queue.shift();
      if (!req) return this._commit();
      try {
        if (this.mode !== 'readwrite' && ['put', 'add', 'delete'].includes(req.op)) throw err('ReadOnlyError');
        const f = this.factory.failOn && this.factory.failOn(req.store, req.op, this);
        if (f) throw err('UnknownError', `fallo simulado en ${req.store}.${req.op}`);
        req.result = req.run(this.ws[req.store]);
      } catch (e) {
        req.error = e;
        if (req.onerror) req.onerror({ target: req });
        this.error = e;
        if (this.onerror) this.onerror({ target: req });
        return this._rollback();
      }
      if (req.onsuccess) req.onsuccess({ target: req });
      this._step();
    });
  }
  abort() {
    if (this.state === 'done') throw err('InvalidStateError');
    for (const req of this.queue.splice(0)) {         // las peticiones pendientes fallan con AbortError
      req.error = err('AbortError');
      if (req.onerror) req.onerror({ target: req });
      if (this.onerror) this.onerror({ target: req });
    }
    this._rollback();
  }
  _rollback() {
    this.state = 'done';
    setImmediate(() => { if (this.onabort) this.onabort({ target: this }); this.factory._finished(this); });
  }
  _commit() {
    this.state = 'done';
    if (this.mode === 'readwrite') for (const n of this.names) { const d = this.rec.stores.get(n); d.data = this.ws[n].data; d.next = this.ws[n].next; }
    this.factory.committed.push({ names: this.names, mode: this.mode });
    if (this.oncomplete) this.oncomplete({ target: this });
    this.factory._finished(this);
  }
}

class FakeDB {
  constructor(factory, rec) { this.factory = factory; this.rec = rec; }
  get objectStoreNames() { const s = this.rec.stores; return { contains: (n) => s.has(n) }; }
  createObjectStore(name, { keyPath = null, autoIncrement = false } = {}) {
    this.rec.stores.set(name, { keyPath, autoIncrement, data: new Map(), next: 1 });
  }
  close() {}
  transaction(names, mode = 'readonly') {
    names = Array.isArray(names) ? names : [names];
    const tx = new FakeTx(this.factory, this.rec, names, mode);
    if (this.factory.onTxCreate && !this.factory._inHook) {
      this.factory._inHook = true;
      try { this.factory.onTxCreate(names, mode, this); } finally { this.factory._inHook = false; }
    }
    this.factory._enqueue(tx);
    return tx;
  }
}

export class FakeFactory {
  constructor() { this.dbs = new Map(); this.waiting = []; this.running = null; this.committed = []; this.failOn = null; this.onTxCreate = null; }
  open(name, version) {
    const req = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    setImmediate(() => {
      let rec = this.dbs.get(name);
      const upgrade = !rec || version > rec.version;
      if (!rec) { rec = { version, stores: new Map() }; this.dbs.set(name, rec); }
      req.result = new FakeDB(this, rec);
      if (upgrade) { rec.version = version; if (req.onupgradeneeded) req.onupgradeneeded({ target: req }); }
      if (req.onsuccess) req.onsuccess({ target: req });
    });
    return req;
  }
  // F4: listar y borrar bases (deleteDatabase no crea nada; onblocked si se pide con blocked = true).
  async databases() { return [...this.dbs.keys()].map((name) => ({ name, version: this.dbs.get(name).version })); }
  deleteDatabase(name) {
    const req = { result: undefined, error: null, onsuccess: null, onerror: null, onblocked: null };
    setImmediate(() => {
      if (this.blockDelete && req.onblocked) req.onblocked({ target: req });
      const finish = () => { this.dbs.delete(name); if (req.onsuccess) req.onsuccess({ target: req }); };
      if (this.blockDelete) this.unblock = finish; else finish();
    });
    return req;
  }
  _enqueue(tx) { this.waiting.push(tx); this._pump(); }
  _pump() { if (this.running || !this.waiting.length) return; this.running = this.waiting.shift(); this.running._begin(); }
  _finished(tx) { if (this.running === tx) this.running = null; this._pump(); }
  // Utilidades de la prueba (acceso directo, sin transacciones)
  store(name) { return this.dbs.get('ih3').stores.get(name); }
  dump() { const o = {}; for (const [n, s] of this.dbs.get('ih3').stores) o[n] = { next: s.next, data: JSON.stringify([...s.data]) }; return JSON.stringify(o); }
}

export class FakeLocks {
  constructor() { this.held = new Set(); this.queue = new Map(); }
  async request(name, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    if (this.held.has(name)) {
      if (opts && opts.ifAvailable) return cb(null);
      await new Promise((res) => { const q = this.queue.get(name) || []; q.push(res); this.queue.set(name, q); });   // espera su turno
    }
    this.held.add(name);
    try { return await cb({ name, mode: 'exclusive' }); }
    finally {
      const q = this.queue.get(name);
      if (q && q.length) q.shift()(); else this.held.delete(name);
    }
  }
}

