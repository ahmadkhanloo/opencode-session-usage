const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Layout = ctx.GetService("Layout");
  const Sessions = ctx.GetService("Sessions");
  const I18n = ctx.GetService("I18n");
  let Tabs = null;
  try {
    Tabs = ctx.GetService("Tabs");
  } catch (_e) {
    // optional: opening a session from the list falls back to the usage panel only
  }
  let Store = null;
  let System = null;
  let Toast = null;
  try {
    Store = ctx.GetService("Store");
  } catch (_e) {
    // optional: budget settings are not saved without Store
  }
  try {
    System = ctx.GetService("System");
  } catch (_e) {
    // optional: clipboard
  }
  try {
    Toast = ctx.GetService("Toast");
  } catch (_e) {
    // optional: notifications
  }

  const budgetStore = Store ? Store.Value("budget", { daily: 0, monthly: 0 }) : null;
  const alertStore = Store ? Store.Value("budgetAlerts", { day: 0, month: "" }) : null;

  function budget() {
    const b = budgetStore ? budgetStore.Get() : null;
    return {
      daily: Math.max(0, Number(b && b.daily) || 0),
      monthly: Math.max(0, Number(b && b.monthly) || 0),
    };
  }

  function parseBudget(text) {
    const n = parseFloat(String(text == null ? "" : text).replace(/[^0-9.]/g, ""));
    return isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0;
  }

  function budgetText(n) {
    return n > 0 ? String(n) : "";
  }

  const searchEditor = ctx.CreateEditor("");
  const dailyBudgetEditor = ctx.CreateEditor(budgetText(budget().daily));
  const monthlyBudgetEditor = ctx.CreateEditor(budgetText(budget().monthly));

  const changed = ctx.CreateSignal();
  const states = new Map();
  const headerTotals = new Map();
  const timers = new Map();

  try {
    searchEditor.Changed.Connect((text) => {
      allState.query = String(text == null ? "" : text);
      changed.Fire();
    });
    dailyBudgetEditor.Changed.Connect((text) => {
      setBudget({ daily: parseBudget(text), monthly: budget().monthly });
    });
    monthlyBudgetEditor.Changed.Connect((text) => {
      setBudget({ daily: budget().daily, monthly: parseBudget(text) });
    });
  } catch (_e) {
    // editors unavailable: search and budget fields stay inert
  }

  // ---------- formatting ----------
  function fmt(n) {
    const v = Math.round(Number(n) || 0);
    return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  }

  function fmtShort(n) {
    const v = Number(n) || 0;
    const abs = Math.abs(v);
    if (abs >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, "") + "B";
    if (abs >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, "") + "M";
    if (abs >= 1e3) return (v / 1e3).toFixed(1).replace(/\.0$/, "") + "K";
    return fmt(v);
  }

  function fmtPct(v, digits) {
    const n = Number(v);
    if (!isFinite(n)) return "0%";
    const d = digits == null ? 1 : digits;
    return n.toFixed(d).replace(/\.0+$/, "") + "%";
  }

  function fmtCost(v) {
    const n = Number(v) || 0;
    return "$" + n.toFixed(4);
  }

  function modelLabel(model) {
    if (!model) return "";
    if (typeof model === "string") return model;
    const provider = model.providerID || "";
    const id = model.id || "";
    const variant = model.variant ? "#" + model.variant : "";
    return (provider ? provider + "/" : "") + id + variant;
  }

  // ---------- API helpers ----------
  function unwrap(res) {
    if (!res) return null;
    const j = res.json;
    if (j && typeof j === "object" && !Array.isArray(j) && j.data !== undefined) return j.data;
    return j;
  }

  async function fetchSession(id) {
    const res = await Server.RequestAsync("GET", "/api/session/" + id);
    if (!res || !res.ok) {
      throw new Error((res && (res.error || res.text || "HTTP " + res.status)) || "Server error");
    }
    const data = unwrap(res);
    if (!data) throw new Error("Empty response from server");
    return data;
  }

  async function fetchMessages(id, previous = []) {
    const out = [];
    const seen = new Set();
    const last = previous[previous.length - 1];
    const incremental = !!(last && last.id);
    const order = incremental ? "desc" : "asc";
    const url = "/api/session/" + encodeURIComponent(id) + "/message?limit=200";
    let path = url + "&order=" + order;
    for (let page = 0; page < 25; page += 1) {
      const res = await Server.RequestAsync("GET", path);
      if (!res || !res.ok) throw new Error("Incomplete messages · HTTP " + (res && res.status || "offline"));
      const body = res.json;
      const arr = Array.isArray(body) ? body : body && body.data;
      if (!Array.isArray(arr)) throw new Error("Invalid message response");
      for (const m of arr) {
        if (!m || (m.id && seen.has(m.id))) throw new Error("Repeated or invalid message");
        if (m.id) seen.add(m.id);
        if (incremental && m.id === last.id) {
          if (m.time && last.time && m.time.updated !== last.time.updated) return fetchMessages(id);
          return previous.slice(0, -1).concat(m, out.reverse());
        }
        out.push(m);
      }
      const next = body.cursor && body.cursor.next;
      if (!next) return incremental ? fetchMessages(id) : out;
      path = url + "&cursor=" + encodeURIComponent(next);
    }
    throw new Error("Incomplete messages · 5,000 message limit");
  }

  function addTokens(target, m) {
    const t = m.tokens;
    if (!t) return false;
    const c = t.cache || {};
    target.input += t.input || 0;
    target.output += t.output || 0;
    target.reasoning += t.reasoning || 0;
    target.cacheRead += c.read || 0;
    target.cacheWrite += c.write || 0;
    target.cost += m.cost || 0;
    return true;
  }

  function buildTurns(messages) {
    const turns = [];
    let cur = null;
    function fresh(text, created) {
      return {
        text,
        created,
        input: 0,
        output: 0,
        reasoning: 0,
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        steps: 0,
        compactions: 0,
      };
    }
    for (const m of messages) {
      if (!m) continue;
      if (m.type === "user") {
        cur = fresh(String(m.text || "").replace(/\s+/g, " ").trim(), (m.time && m.time.created) || 0);
        turns.push(cur);
      } else if (m.type === "assistant" || m.type === "compaction") {
        if (!cur) {
          cur = fresh("(compaction)", (m.time && m.time.created) || 0);
          turns.push(cur);
        }
        if (!addTokens(cur, m)) continue;
        if (m.type === "assistant") cur.steps += 1;
        else cur.compactions += 1;
      }
    }
    return turns;
  }

  function buildModels(messages) {
    const map = new Map();
    for (const m of messages) {
      if (!m || (m.type !== "assistant" && m.type !== "compaction")) continue;
      const t = m.tokens;
      if (!t) continue;
      const label = modelLabel(m.model) || "(unknown model)";
      let row = map.get(label);
      if (!row) {
        row = { label, tokens: 0, cost: 0, calls: 0 };
        map.set(label, row);
      }
      const c = t.cache || {};
      row.tokens += (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (c.read || 0) + (c.write || 0);
      row.cost += m.cost || 0;
      row.calls += 1;
    }
    return Array.from(map.values()).sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
  }

  // ---------- data loading ----------
  function stateFor(id) {
    let st = states.get(id);
    if (!st) {
      st = {
        status: "idle",
        data: null,
        error: null,
        loading: false,
        queued: false,
        queuedMessages: false,
        attempt: 0,

        tab: "summary",
        turnsOpen: false,
        turnsByCost: false,
        detailsOpen: false,
      };
      states.set(id, st);
    }
    return st;
  }

  function refresh(id, opts) {
    if (!id) return;
    const st = stateFor(id);
    const wantMessages = !!(opts && opts.messages);
    if (st.loading) {
      st.queued = true;
      st.queuedMessages = st.queuedMessages || wantMessages;
      return;
    }
    if (!Server.IsLive()) {
      st.status = "error";
      st.error = "Cannot reach the OpenCode server.";
      changed.Fire();
      return;
    }

    st.loading = true;
    const attempt = ++st.attempt;
    st.status = st.data ? "refreshing" : "loading";
    const previous = st.data;

    task.spawn(async () => {
      let messages = previous ? previous.messages : null;
      let turns = previous ? previous.turns : [];
      let models = previous ? previous.models || [] : [];
      try {
        const session = await fetchSession(id);
        headerTotals.set(id, sessionTotal(session));
        if (wantMessages || messages == null) {
          messages = await fetchMessages(id);
          turns = buildTurns(messages);
          models = buildModels(messages);
        }
        if (st.attempt !== attempt) return;
        st.data = {
          session,
          messages: messages || [],
          turns: turns || [],
          models: models || [],
          fetchedAt: Date.now(),
          partial: !!session.tokens && messages.reduce((sum, m) => sum + sessionTotal(m), 0) !== sessionTotal(session),
        };
        st.status = "ready";
        st.error = null;
      } catch (e) {
        if (st.attempt === attempt) {
          st.error = String((e && e.message) || e);
          st.status = previous ? "ready" : "error";
        }
      } finally {
        if (st.attempt === attempt) {
          st.loading = false;
          changed.Fire();
        }
        if (st.queued && st.attempt === attempt) {
          const m = st.queuedMessages;
          st.queued = false;
          st.queuedMessages = false;
          refresh(id, { messages: m });
        }
      }
    });
  }

  function scheduleFor(id, withMessages) {
    if (timers.has(id)) return;
    const handle = task.delay(0.8, () => {
      timers.delete(id);
      if (states.has(id)) refresh(id, { messages: withMessages });
    });
    timers.set(id, handle);
  }

  // ---------- all sessions ----------
  const allState = {
    status: "idle",
    sessions: [],
    error: null,
    loading: false,
    queued: false,
    fetchedAt: 0,
    dailyReady: false,
    dailyAt: 0,
    attempt: 0,
    query: "",
    sort: "recent",
    activityOpen: false,
  };
  const dailyCache = new Map();
  const daily = {
    today: { cost: 0, tokens: 0 },
    week: { cost: 0, tokens: 0 },
    month: { cost: 0, tokens: 0 },
    days: [],
    activity: { tools: [], skills: [], commands: [] },
  };
  let allTimer = null;

  // The plugin runtime can run in UTC while Desktop formats times in the user's zone.
  function localOffset(time) {
    const clock = String(I18n.Date(time, "time")).match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
    if (!clock) return -new Date(time).getTimezoneOffset() * 60000;
    let hour = Number(clock[1]);
    if (clock[3]) hour = hour % 12 + (clock[3].toUpperCase() === "PM" ? 12 : 0);
    const date = new Date(time);
    const minutes = hour * 60 + Number(clock[2]) - date.getUTCHours() * 60 - date.getUTCMinutes();
    return ((minutes + 2160) % 1440 - 720) * 60000;
  }

  function boundary(offset, month = false) {
    const now = Date.now();
    const local = new Date(now + localOffset(now));
    const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), month ? 1 : local.getUTCDate() - offset);
    return midnight - localOffset(midnight);
  }

  function dayStart(offset) {
    return boundary(offset);
  }

  function monthStart() {
    return boundary(0, true);
  }

  function setBudget(next) {
    if (!budgetStore) return;
    budgetStore.Set({ daily: next.daily, monthly: next.monthly });
    onBudgetChanged();
  }

  function onBudgetChanged() {
    changed.Fire();
    if (allState.status !== "idle" || budget().daily || budget().monthly) refreshAll();

  }

  function notify(title, description) {
    try {
      if (!Toast) return;
      if (Toast.Show) {
        Toast.Show({ title, description, variant: "error", icon: "usage", duration: 10 });
      } else if (Toast.Error) {
        Toast.Error(title, description);
      }
    } catch (_e) {
      // notification is best effort
    }
  }

  function checkBudget() {
    const b = budget();
    if (allState.error || !allState.dailyReady) return;
    if (b.daily <= 0 && b.monthly <= 0) return;
    const todayTs = dayStart(0);
    const monthKey = String(monthStart());
    const prev = alertStore ? alertStore.Get() : null;
    const next = { day: (prev && prev.day) || 0, month: (prev && prev.month) || "" };
    let dirty = false;
    if (b.daily > 0 && daily.today.cost > b.daily && next.day !== todayTs) {
      next.day = todayTs;
      dirty = true;
      notify(
        "Daily budget exceeded",
        "Recorded message cost today " + fmtCost(daily.today.cost) + " is above your " + fmtCost(b.daily) + " daily budget."
      );
    }
    if (b.monthly > 0 && daily.month.cost > b.monthly && next.month !== monthKey) {
      next.month = monthKey;
      dirty = true;
      notify(
        "Monthly budget exceeded",
        "Recorded message cost this month " + fmtCost(daily.month.cost) + " is above your " + fmtCost(b.monthly) + " monthly budget."
      );
    }
    if (dirty && alertStore) alertStore.Set(next);
  }

  // First program name of a shell command line (PowerShell/cmd tolerant heuristic).
  function firstProgram(cmd) {
    const segments = String(cmd).split(/[\r\n;|&]+/);
    for (const seg of segments) {
      const s = seg.trim();
      if (!s) continue;
      let tok = (s.split(/\s+/)[0] || "").replace(/^["'(]+|["')]+$/g, "");
      if (!tok || /^[$#@{\-]/.test(tok)) continue;
      if (/^(if|foreach|for|while|function|param|try|else|elseif|switch|return|exit|using|begin|process|end)$/i.test(tok)) {
        continue;
      }
      const base = tok
        .split(/[\\/]/)
        .pop()
        .replace(/\.(exe|cmd|bat|ps1|com)$/i, "")
        .toLowerCase();
      if (/^[a-z0-9_.\-]+$/.test(base)) return base;
    }
    return "";
  }

  function collectEvents(m, events) {
    const t = (m.time && m.time.created) || 0;
    const content = m.content;
    if (!t || !Array.isArray(content)) return;
    for (const c of content) {
      if (!c || c.type !== "tool") continue;
      const name = String(c.name || "").trim();
      if (!name) continue;
      const input = (c.state && c.state.input) || {};
      const ev = { t, tool: name };
      if (name === "skill") {
        const id = input.id || input.name || input.skill;
        if (id) ev.skill = String(id);
      }
      if (name === "shell" || name === "bash") {
        const cmd = input.command || input.cmd;
        if (typeof cmd === "string") {
          const prog = firstProgram(cmd);
          if (prog) ev.cmd = prog;
        }
      }
      events.push(ev);
    }
  }

  function incMap(map, key) {
    map.set(key, (map.get(key) || 0) + 1);
  }

  function topEntries(map, limit) {
    return Array.from(map.entries())
      .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
      .slice(0, limit);
  }

  function sessionTotal(s) {
    const t = (s && s.tokens) || {};
    const c = t.cache || {};
    return (t.input || 0) + (t.output || 0) + (t.reasoning || 0) + (c.read || 0) + (c.write || 0);
  }

  async function fetchSessionList() {
    const out = [];
    const seen = new Set();
    let path = "/api/session?limit=100";
    for (let page = 0; page < 5; page += 1) {
      const res = await Server.RequestAsync("GET", path);
      if (!res || !res.ok) {
        throw new Error((res && (res.error || res.text || "HTTP " + res.status)) || "Server error");
      }
      const body = res.json;
      const arr = body && Array.isArray(body.data) ? body.data : Array.isArray(body) ? body : [];
      let added = 0;
      for (const s of arr) {
        if (s && s.id && !seen.has(s.id)) {
          seen.add(s.id);
          out.push(s);
          added += 1;
        }
      }
      const next = body && body.cursor && body.cursor.next;
      if (!next) return out;
      if (!added) throw new Error("Session pagination stalled");
      path = "/api/session?limit=100&cursor=" + encodeURIComponent(next);
    }
    throw new Error("Incomplete sessions · 500 session limit");
  }

  let modelRates = new Map();
  let ratesAt = 0;

  async function loadModelRates() {
    try {
      const res = await Server.RequestAsync("GET", "/api/model");
      const models = res && res.ok && unwrap(res);
      if (!Array.isArray(models)) return;
      modelRates = new Map(models.map(model => [modelLabel(model), model.cost]));
      ratesAt = Date.now();
    } catch (_e) {
      // The catalog is optional. Unknown rates must never imply free usage.
    }
  }

  function priceStatus(m) {
    if (m.cost > 0) return "recorded";
    if (m.cost !== 0 || !m.model) return "unknown";
    const model = m.model;
    const price = model.cost || model.pricing || modelRates.get(modelLabel(model));
    const tiers = Array.isArray(price) ? price : [price];
    if (!tiers.length || tiers.some(t => !t)) return "unknown";
    const cache = m.tokens && m.tokens.cache || {};
    const rates = [];
    for (const tier of tiers) {
      rates.push(tier.input, tier.output);
      if (cache.read) rates.push(tier.cache ? tier.cache.read : tier.cache_read);
      if (cache.write) rates.push(tier.cache ? tier.cache.write : tier.cache_write);
    }
    if (!rates.every(Number.isFinite)) return "unknown";
    return rates.every(rate => rate === 0) ? "free" : "unpriced";
  }

  function coverage(points) {
    const count = { recorded: 0, unknown: 0, free: 0, unpriced: 0 };
    for (const point of points) count[priceStatus(point)] += 1;
    return "Calls · " + count.recorded + " priced · " + count.free + " free at current rates · " +
      count.unknown + " unknown rates · " + count.unpriced + " missing cost";
  }

  async function dailyPointsFor(s) {
    const cached = dailyCache.get(s.id);
    const updated = (s.time && s.time.updated) || 0;
    if (cached && updated && cached.updated === updated) return cached;
    const previous = cached && cached.last ? [cached.last] : [];
    let messages = await fetchMessages(s.id, previous);
    let incremental = previous.length && messages[0] && messages[0].id === previous[0].id;
    const matches = () => {
      const prior = incremental ? cached.prefixTokens : 0;
      const total = messages.reduce((sum, m) => sum + sessionTotal(m), prior);
      return !s.tokens || total === sessionTotal(s);
    };
    if (incremental && !matches()) {
      messages = await fetchMessages(s.id);
      incremental = false;
    }
    const points = incremental ? cached.points.slice(0, cached.pointCount) : [];
    const events = incremental ? cached.events.slice(0, cached.eventCount) : [];
    let prefixTokens = incremental ? cached.prefixTokens : 0;
    let pointCount = points.length;
    let eventCount = events.length;
    const last = messages[messages.length - 1];
    for (const m of messages) {
      const t = (m.time && m.time.created) || 0;
      const tokens = sessionTotal(m);
      if (!t && (m.cost || tokens)) throw new Error("Missing message timestamp");
      if (m === last) {
        pointCount = points.length;
        eventCount = events.length;
      } else {
        prefixTokens += tokens;
      }
      if (m.cost || tokens) points.push({ t, cost: m.cost, tokens: m.tokens, model: m.model });
      collectEvents(m, events);
    }
    const totalCost = points.reduce((sum, p) => sum + (p.cost || 0), 0);
    const partial = !matches() || Math.abs(totalCost - (s.cost || 0)) > 0.000001;
    const result = { updated, points, events, last, partial, pointCount, eventCount, prefixTokens };
    if (partial) dailyCache.delete(s.id);
    else dailyCache.set(s.id, result);
    return result;
  }

  function recomputeDaily(pointsById) {
    const days = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      days.push({ start: dayStart(offset), cost: 0, tokens: 0 });
    }
    const ms = monthStart();
    const acc = { month: { cost: 0, tokens: 0 }, week: { cost: 0, tokens: 0 } };
    for (const points of pointsById.values()) {
      for (const p of points) {
        if (p.t >= ms) {
          acc.month.cost += p.cost || 0;
          acc.month.tokens += sessionTotal(p);
        }
        for (let i = days.length - 1; i >= 0; i -= 1) {
          if (p.t >= days[i].start) {
            days[i].cost += p.cost || 0;
            days[i].tokens += sessionTotal(p);
            break;
          }
        }
      }
    }
    for (const d of days) {
      acc.week.cost += d.cost;
      acc.week.tokens += d.tokens;
    }
    const last = days[days.length - 1];
    daily.month = acc.month;
    daily.week = acc.week;
    daily.today = { cost: last.cost, tokens: last.tokens };
    daily.days = days;
  }

  function recomputeActivity(list, eventsById, cutoffWeek) {
    const tools = new Map();
    const skills = new Map();
    const commands = new Map();
    for (const s of list) {
      if (((s.time && s.time.updated) || 0) < cutoffWeek) continue;
      const events = eventsById.get(s.id) || [];
      for (const ev of events) {
        if (ev.t < cutoffWeek) continue;
        incMap(tools, ev.tool);
        if (ev.skill) incMap(skills, ev.skill);
        if (ev.cmd) incMap(commands, ev.cmd);
      }
    }
    daily.activity = {
      tools: topEntries(tools, 10),
      skills: topEntries(skills, 6),
      commands: topEntries(commands, 8),
    };
  }

  async function loadDaily(list, attempt) {
    const cutoffWeek = dayStart(6);
    const b = budget();
    const cutoffFetch = b.monthly > 0 ? Math.min(cutoffWeek, monthStart()) : cutoffWeek;
    const recent = list.filter((s) => ((s.time && s.time.updated) || 0) >= cutoffFetch);
    const alive = new Set(recent.map((s) => s.id));
    for (const id of Array.from(dailyCache.keys())) {
      if (!alive.has(id)) dailyCache.delete(id);
    }
    const pointsById = new Map();
    let partial = false;
    const eventsById = new Map();
    let idx = 0;
    async function worker() {
      for (;;) {
        if (allState.attempt !== attempt) return;
        const i = idx;
        idx += 1;
        if (i >= recent.length) return;
        const s = recent[i];
        const res = await dailyPointsFor(s);
        partial = partial || res.partial;
        pointsById.set(s.id, res.points);
        eventsById.set(s.id, res.events);
      }
    }
    const workers = [];
    for (let n = 0; n < Math.min(4, Math.max(1, recent.length)); n += 1) workers.push(worker());
    await Promise.all(workers);
    if (allState.attempt !== attempt) return;
    const points = Array.from(pointsById.values()).flat();
    daily.coverage = (b.monthly > 0 ? "Month and last 7 days · " : "Last 7 days · ") + coverage(points.filter(p => p.t >= cutoffFetch));
    daily.partial = partial;
    recomputeDaily(pointsById);
    recomputeActivity(list, eventsById, cutoffWeek);

  }

  function refreshAll() {
    if (!Server.IsLive()) {
      allState.status = "error";
      allState.error = "Cannot reach the OpenCode server.";
      changed.Fire();
      return;
    }
    if (allState.loading) {
      allState.queued = true;
      return;
    }
    allState.loading = true;
    const attempt = ++allState.attempt;
    const hadSessions = allState.sessions.length > 0;
    allState.status = hadSessions ? "refreshing" : "loading";
    if (!hadSessions) changed.Fire();

    task.spawn(async () => {
      try {
        if (Date.now() - ratesAt > 300000) await loadModelRates();
        const list = await fetchSessionList();
        if (allState.attempt !== attempt) return;
        list.sort((a, b) => ((b.time && b.time.updated) || 0) - ((a.time && a.time.updated) || 0));
        await loadDaily(list, attempt);
        if (allState.attempt === attempt) {
          allState.sessions = list;
          allState.error = null;
          allState.fetchedAt = Date.now();
          allState.status = "ready";
          allState.dailyReady = true;
          allState.dailyAt = Date.now();
          checkBudget();
        }
      } catch (e) {
        if (allState.attempt === attempt) {
          allState.error = String((e && e.message) || e);
          allState.status = hadSessions ? "ready" : "error";
        }
      } finally {
        if (allState.attempt === attempt) {
          allState.loading = false;
          changed.Fire();
        }
        if (allState.queued && allState.attempt === attempt) {
          allState.queued = false;
          refreshAll();
        }
      }
    });
  }

  function scheduleAll() {
    if (allState.status === "idle" && !budget().daily && !budget().monthly) return;
    if (allTimer) return;
    allTimer = task.delay(3, () => {
      allTimer = null;
      refreshAll();
    });
  }

  function onServerEvent(ev) {
    scheduleAll();

    const data = ev && ev.data;
    if (data && typeof data === "object") {
      const cand =
        data.sessionID ||
        (data.info && data.info.sessionID) ||
        (data.info && data.info.id && String(data.info.id).startsWith("ses_") ? data.info.id : null) ||
        (data.session && data.session.id) ||
        (typeof data.id === "string" && data.id.startsWith("ses_") ? data.id : null);
      if (cand && states.has(cand)) scheduleFor(cand, true);
      else if (cand && Sessions.Routed()?.id === cand) updateHeader(cand);
    }
  }

  try {
    Server.OnEvent("session").Connect(onServerEvent);
    Server.OnEvent("message").Connect(onServerEvent);
  } catch (_e) {
    // events are a nicety; manual refresh still works
  }

  function monitorBudget() {
    if (budget().daily || budget().monthly) refreshAll();
    task.delay(300, monitorBudget);
  }
  task.defer(async () => {
    await loadModelRates();
    monitorBudget();
    changed.Fire();
  });

  // ---------- UI helpers ----------
  function cardProps(extra) {
    return Object.assign(
      {
        w: "full",
        pad: 12,
        gap: 8,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        radius: 12,
      },
      extra || {}
    );
  }

  function sectionHeader(title, sub) {
    return ui.row({ w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.text(title, { size: 13, weight: "semibold", color: "text-strong", grow: 1, truncate: true }),
      sub ? ui.text(sub, { size: 10, color: "text-weaker", shrink: false }) : null,
    ].filter(Boolean));
  }

  function tokenMix(parts, total) {
    const bars = parts.filter(p => p.value > 0).map(p =>
      ui.box({ key: p.label, w: (p.value / total * 100) + "%", h: 12, fill: p.color }));
    return ui.col({ w: "full", gap: 9 }, [
      ui.row({ w: "full", h: 12, radius: 6, clip: 6, gap: 0, fill: "surface-3", dir: "ltr" }, bars),
      ...parts.map(p => ui.row({ key: p.label, w: "full", align: "center", gap: 8 }, [
        ui.box({ w: 8, h: 8, radius: 4, fill: p.color, shrink: false }),
        ui.text(p.label, { grow: 1, size: 12, color: "text-weak" }),
        ui.text(fmt(p.value), { size: 12, weight: "medium", mono: true, tabular: true, dir: "ltr" }),
        ui.text(fmtPct(total ? p.value / total * 100 : 0), {
          size: 11, w: 52, textAlign: "end", color: "text-weak", tabular: true, dir: "ltr",
        }),
      ])),
    ]);
  }

  function miniStat(label, value) {
    return ui.row({ key: label, align: "center", gap: 3 }, [
      ui.text(label + ":", { size: 10, color: "text-weaker" }),
      ui.text(value, { size: 10, color: "text-weak", mono: true, tabular: true, dir: "ltr" }),
    ]);
  }

  function turnRow(t, i) {
    const total = t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
    const time = t.created ? I18n.Date(t.created, "time") : "";
    const text = (t.text || "").trim();
    const chips = [
      miniStat("Input", fmt(t.input)),
      miniStat("Output", fmt(t.output)),
      miniStat("Reasoning", fmt(t.reasoning)),
      miniStat("Cache", fmt(t.cacheRead)),
    ];
    if (t.cost > 0) chips.push(miniStat("Cost", fmtCost(t.cost)));
    const children = [
      ui.row({ w: "full", align: "center", gap: 6, wrap: true }, [
        ui.badge({ text: "Turn " + (i + 1), variant: "accent", standard: true }),
        time ? ui.text(time, { size: 10, color: "text-weaker", dir: "ltr" }) : null,
        ui.text(
          t.steps + " steps" + (t.compactions ? " · " + t.compactions + " compactions" : ""),
          { size: 10, color: "text-weaker" }
        ),
        ui.box({ grow: 1 }),
        ui.text(fmt(total), { size: 11, weight: "semibold", color: "text-strong", mono: true, tabular: true, dir: "ltr" }),
      ].filter(Boolean)),
    ];
    if (text) children.push(ui.text(text, { size: 12, color: "text-base", maxLines: 2 }));
    children.push(ui.row({ w: "full", wrap: true, gap: 10 }, chips));
    return ui.col(
      {
        key: "turn-" + i,
        w: "full",
        pad: 10,
        gap: 5,
        fill: "bg-base",
        border: "border-weak",
        borderWidth: 1,
        radius: 10,
      },
      children
    );
  }

  function turnsCard(d, st) {
    const turns = d.turns || [];
    if (!turns.length) {
      return ui.col(cardProps({ key: "turns", pad: 14, gap: 8, radius: 14 }), [
        ui.text("No turns recorded yet.", { size: 12, color: "text-weak" }),
      ]);
    }
    const s = d.session || {};
    const tok = s.tokens || {};
    const cache = tok.cache || {};
    const totalAll =
      (tok.input || 0) + (tok.output || 0) + (tok.reasoning || 0) + (cache.read || 0) + (cache.write || 0);
    const turnSum = turns.reduce(
      (a, t) => a + t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite,
      0
    );
    const procVals = turns.map((t) => t.input + t.cacheRead);
    const turnTotal = (t) => t.input + t.output + t.reasoning + t.cacheRead + t.cacheWrite;
    const ordered = st.turnsByCost
      ? turns.map((t, i) => ({ t, i })).sort((a, b) => turnTotal(b.t) - turnTotal(a.t) || a.i - b.i)
      : turns.map((t, i) => ({ t, i }));
    return ui.col(cardProps({ key: "turns", pad: 14, gap: 10, radius: 14 }), [
      ui.row({ key: "turns-head", w: "full", align: "center", gap: 8 }, [
        ui.col({ grow: 1, gap: 2, minW: 0 }, [
          ui.text("Usage by turn", { size: 13, weight: "semibold", color: "text-strong", truncate: true }),
          ui.text(turns.length + (turns.length === 1 ? " turn" : " turns") + " · processed input shown in the chart", {
            size: 10,
            color: "text-weaker",
            truncate: true,
          }),
        ]),
        ui.button({
          key: "turns-sort",
          text: "By cost",
          variant: "outline",
          size: "small",
          pressed: !!st.turnsByCost,
          label: st.turnsByCost ? "Turn list sorted by cost; switch back to turn order" : "Sort the turn list by cost",
          onPress: () => {
            st.turnsByCost = !st.turnsByCost;
            changed.Fire();
          },
        }),
      ]),
      ui.chart({
        key: "turns-chart",
        w: "full",
        kind: "bar",
        horizontal: true,
        height: Math.max(110, Math.min(300, turns.length * 26)),
        labels: turns.map((_, i) => "#" + (i + 1)),
        series: [{ name: "Processed input", values: procVals, color: "accent" }],
      }),
      ui.collapsible(
        {
          key: "turns-list",
          w: "full",
          title: st.turnsByCost ? "All turns (by cost)" : "All turns",
          open: !!st.turnsOpen,
          badge: String(turns.length),
          onToggle: (ev) => {
            st.turnsOpen = !!(ev && ev.open);
            changed.Fire();
          },
        },
        [
          ui.col({ w: "full", gap: 8 }, ordered.map((x) => turnRow(x.t, x.i))),
          ui.text(
            "Recoverable turn total: " +
              fmt(turnSum) +
              " of " +
              fmt(totalAll) +
              " session tokens. The difference is usage from messages removed by compaction and failed attempts, which stays in the session totals.",
            { size: 10, color: "text-weaker", wrap: true }
          ),
        ]
      ),
    ]);
  }

  function detailRow(label, value, key) {
    return ui.row({ key: key || label, w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.text(label, { size: 11, color: "text-weak", grow: 1, truncate: true }),
      ui.text(value, { size: 11, color: "text-strong", mono: true, tabular: true, dir: "ltr", shrink: false }),
    ]);
  }

  function metaRow(label, value, key) {
    return ui.row({ key: key || label, w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.text(label, { size: 11, color: "text-weak" }),
      ui.text(value, { size: 10, color: "text-weak", mono: label === "Session ID", dir: "ltr", truncate: true }),
    ]);
  }

  function footerRows(d, s) {
    const created = (s.time && s.time.created) || 0;
    const updated = (s.time && s.time.updated) || 0;
    return [
      metaRow("Session ID", s.id || "", "meta-id"),
      metaRow("Created", created ? I18n.Date(created, "dateTime") : "—", "meta-created"),
      metaRow("Last activity", updated ? I18n.Date(updated, "dateTime") : "—", "meta-updated"),
      metaRow("Dashboard updated", I18n.Date(d.fetchedAt, "time"), "meta-fetched"),
    ];
  }

  function copyText(title, text) {
    try {
      if (!System || !System.CopyText) {
        if (Toast && Toast.Error) Toast.Error("Clipboard unavailable", "The System service is not available.");
        return;
      }
      System.CopyText(text);
      if (Toast && Toast.Success) Toast.Success("Copied", title);
      else if (Toast && Toast.Show) {
        Toast.Show({ title: "Copied", description: title, variant: "success", duration: 3 });
      }
    } catch (err) {
      if (Toast && Toast.Error) Toast.Error("Could not copy", String((err && err.message) || err));
    }
  }

  function sessionReportText(d) {
    const s = d.session || {};
    const tok = s.tokens || {};
    const cache = tok.cache || {};
    const input = tok.input || 0;
    const output = tok.output || 0;
    const reasoning = tok.reasoning || 0;
    const cacheRead = cache.read || 0;
    const cacheWrite = cache.write || 0;
    const totalAll = input + output + reasoning + cacheRead + cacheWrite;
    const promptTotal = input + cacheRead;
    const cacheShare = promptTotal > 0 ? (cacheRead / promptTotal) * 100 : 0;
    const turns = d.turns || [];
    const lines = [
      "Token Usage — " + (s.title || "Untitled session"),
      "Session: " + (s.id || ""),
      (d.partial ? "Partial message history · " : "") + "Session totals · recorded cost · " + I18n.Date(d.fetchedAt, "dateTime"),
      coverage(d.messages.filter(m => m.tokens)),
      "Model: " + (modelLabel(s.model) || "—"),
      "Cost: " + fmtCost(s.cost || 0),
      "Total tokens: " + fmt(totalAll),
      "  Fresh input: " + fmt(input),
      "  Output: " + fmt(output),
      "  Reasoning: " + fmt(reasoning),
      "  Cache read: " + fmt(cacheRead),
      "  Cache write: " + fmt(cacheWrite),
      "Cache hit: " + fmtPct(cacheShare),
      "Turns: " + turns.length,
    ];
    const models = d.models || [];
    if (models.length > 0) {
      lines.push("");
      lines.push("Models:");
      for (const m of models) {
        lines.push("  " + m.label + ": " + fmt(m.tokens) + " tokens, " + fmtCost(m.cost) + ", " + m.calls + " calls");
      }
    }
    return lines.join("\n");
  }

  function reportStatus(error, time) {
    let status = "Updated";
    if (daily.partial) status = "Partial · messages differ from session totals";
    if (error) status = "Stale · " + error + (daily.partial ? " · partial history" : "");
    return status + " · " + I18n.Date(time, "dateTime") + " · budgets use recorded message costs";
  }

  function allReportText() {
    const b = budget();
    if (!allState.dailyReady) return "Usage unavailable · " + (allState.error || "loading");
    const lines = [
      "Token Usage — All sessions",
      reportStatus(allState.error, allState.fetchedAt),
      daily.coverage,
      "Today: " + fmtCost(daily.today.cost) + " · " + fmt(daily.today.tokens) + " tokens",
      "Last 7 days: " + fmtCost(daily.week.cost) + " · " + fmt(daily.week.tokens) + " tokens",
    ];
    if (b.daily > 0 || b.monthly > 0) {
      lines.push(
        "This month: " +
          fmtCost(daily.month.cost) +
          " · " +
          fmt(daily.month.tokens) +
          " tokens" +
          (b.daily > 0 ? " · daily budget " + fmtCost(b.daily) : "") +
          (b.monthly > 0 ? " · monthly budget " + fmtCost(b.monthly) : "")
      );
    }
    let allCost = 0;
    let allTokens = 0;
    for (const s of allState.sessions) {
      allCost += s.cost || 0;
      allTokens += sessionTotal(s);
    }
    lines.push("All sessions · session totals: " + fmtCost(allCost) + " · " + fmt(allTokens) + " tokens");
    lines.push("Sessions: " + allState.sessions.length);
    lines.push("");
    lines.push("Title\tLast activity\tCost\tTokens");
    for (const s of allState.sessions) {
      const updated = (s.time && (s.time.updated || s.time.created)) || 0;
      const title = String(s.title || "Untitled session").replace(/[\t\r\n]+/g, " ");
      lines.push(title + "\t" + (updated ? new Date(updated).toISOString() : "") + "\t" + fmtCost(s.cost || 0) + "\t" + sessionTotal(s));
    }
    return lines.join("\n");
  }

  function summaryTab(d, st) {
    const s = d.session || {};
    const tok = s.tokens || {};
    const cache = tok.cache || {};
    const input = tok.input || 0;
    const output = tok.output || 0;
    const reasoning = tok.reasoning || 0;
    const cacheRead = cache.read || 0;
    const cacheWrite = cache.write || 0;
    const totalAll = input + output + reasoning + cacheRead + cacheWrite;
    const promptTotal = input + cacheRead;
    const cacheShare = promptTotal > 0 ? (cacheRead / promptTotal) * 100 : 0;
    const cost = s.cost || 0;
    const parts = [
      { label: "Fresh input", value: input, color: "status-info" },
      { label: "Cache read", value: cacheRead, color: "accent" },
      { label: "Cache write", value: cacheWrite, color: "text-weaker" },
      { label: "Output", value: output, color: "status-success" },
      { label: "Reasoning", value: reasoning, color: "status-warning" },
    ];
    const models = d.models || [];

    const hero = ui.col(
      {
        key: "hero",
        w: "full",
        pad: 16,
        gap: 10,
        fill: "surface-1",
        gradient: ["surface-1", "surface-2"],
        angle: 180,
        border: "border-weak",
        borderWidth: 1,
        radius: 16,
      },
      [
        ui.row({ w: "full", align: "center", gap: 12 }, [
          ui.col({ gap: 4, grow: 1, minW: 0 }, [
            ui.text("Total tokens", { size: 12, color: "text-weak" }),
            ui.metric({ text: fmt(totalAll), value: totalAll, size: 28, weight: "bold", dir: "ltr" }),
          ]),
          ui.col({ gap: 4, align: "end" }, [
            ui.text("Recorded cost", { size: 12, color: "text-weak" }),
            ui.metric({ text: fmtCost(cost), value: cost, size: 21, weight: "semibold", dir: "ltr" }),
          ]),
        ]),
        tokenMix(parts, totalAll),
        ui.divider({ w: "full", color: "border-weak" }),
        ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
          ui.text(fmt(promptTotal) + " input tokens", { size: 11, color: "text-weak", grow: 1 }),
          ui.badge({ text: fmtPct(cacheShare) + " cache hit", variant: "accent", standard: true }),
        ]),
        ui.text(coverage(d.messages.filter(m => m.tokens)), { wrap: true, size: 11, color: "text-weak" }),
      ]
    );

    const details = ui.collapsible(
      {
        key: "summary-details",
        w: "full",
        title: "Details",
        size: "small",
        open: !!st.detailsOpen,
        onToggle: (ev) => {
          st.detailsOpen = !!(ev && ev.open);
          changed.Fire();
        },
      },
      [
        ui.col({ key: "summary-details-body", w: "full", pad: 12, gap: 6 }, [

          detailRow("Cache share of input", fmtPct(cacheShare), "d-cache-share"),
          ...(models.length
            ? [
                ui.divider({ w: "full", color: "border-weak" }),
                ui.text("By model", { size: 10, color: "text-weaker", w: "full" }),
                ...models.map((m, i) =>
                  detailRow(m.label, fmt(m.tokens) + "  ·  " + fmtCost(m.cost), "d-model-" + i)
                ),
              ]
            : []),
          ui.divider({ w: "full", color: "border-weak" }),
          ...footerRows(d, s),
        ]),
      ]
    );

    return [
      hero, details,
    ];
  }

  // ---------- all sessions tab ----------
  function dayLabel(ts) {
    try {
      return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(ts + 43200000).getUTCDay()];
    } catch (_e) {
      return "";
    }
  }

  function legendDot(color, label) {
    return ui.row({ key: "legend-" + label, align: "center", gap: 4, shrink: false }, [
      ui.box({ w: 7, h: 7, radius: 4, fill: color, shrink: false }),
      ui.text(label, { size: 10, color: "text-weaker" }),
    ]);
  }

  function weekChartCard() {
    const header = ui.row({ key: "week-head", w: "full", align: "center", justify: "between", gap: 8 }, [
      ui.text("Last 7 days", { size: 13, weight: "semibold", color: "text-strong", grow: 1, truncate: true }),
      legendDot("accent", "Tokens"),
      legendDot("status-warning", "Cost"),
    ]);
    if (!allState.dailyReady) {
      return ui.col(cardProps({ key: "week-card", pad: 12, gap: 8, radius: 14 }), [
        header,
        ui.row({ w: "full", h: 64, align: "center", justify: "center" }, [
          ui.text("Calculating…", { size: 11, color: "text-weaker" }),
        ]),
      ]);
    }
    const days = daily.days && daily.days.length ? daily.days : [];
    let maxTok = 0;
    let maxCost = 0;
    for (const d of days) {
      if (d.tokens > maxTok) maxTok = d.tokens;
      if (d.cost > maxCost) maxCost = d.cost;
    }
    const BAR_H = 72;
    const cols = days.map(d => {
      const tokH = d.tokens > 0 && maxTok > 0 ? Math.max(2, Math.round((d.tokens / maxTok) * BAR_H)) : 0;
      const costH = d.cost > 0 && maxCost > 0 ? Math.max(2, Math.round((d.cost / maxCost) * BAR_H)) : 0;
      return ui.col(
        {
          key: "week-day-" + d.start,
          grow: 1,
          gap: 4,
          align: "center",
          help: dayLabel(d.start) + " · " + fmtShort(d.tokens) + " tokens · " + fmtCost(d.cost),
          label: dayLabel(d.start) + ": " + fmt(d.tokens) + " tokens, " + fmtCost(d.cost),
        },
        [
          ui.row({ w: "full", h: BAR_H, align: "end", justify: "center", gap: 3 }, [
            ui.box({ key: "t", w: 9, h: tokH, radius: 2, fill: "accent" }),
            ui.box({ key: "c", w: 9, h: costH, radius: 2, fill: "status-warning" }),
          ]),
          ui.text(dayLabel(d.start), { size: 11, color: "text-weak", dir: "ltr" }),
        ]
      );
    });
    return ui.col(cardProps({ key: "week-card", pad: 12, gap: 8, radius: 14 }), [
      header,
      ui.row({ key: "week-bars", w: "full", align: "end", gap: 4 }, cols),
    ]);
  }

  function kpiTile(key, label, cost, tokens, ready) {
    const children = [
      ui.text(label, { size: 11, color: "text-weak", truncate: true }),
      ready
        ? ui.metric({ value: tokens || 0, text: fmtCost(cost), size: 17, weight: "semibold", color: "text-strong", dir: "ltr" })
        : ui.text("…", { size: 17, weight: "semibold", color: "text-weaker", dir: "ltr" }),
      ui.text(ready ? fmtShort(tokens) + " tokens" : "calculating…", { size: 11, color: "text-weak", truncate: true }),
    ];
    return ui.col(cardProps({ key, w: "full", pad: 10, gap: 5, radius: 14 }), children);
  }

  function budgetRow(label, cost, maximum) {
    const ratio = cost / maximum;
    return ui.col({ key: label, gap: 5, w: "full" }, [
      ui.row({ w: "full", align: "center", gap: 8, wrap: true }, [
        ui.text(label, { grow: 1, size: 12, weight: "medium" }),
        ui.text(fmtCost(cost) + " / " + fmtCost(maximum), { size: 11, mono: true, dir: "ltr" }),
        ui.text(fmtPct(ratio * 100, 0), { size: 12, color: ratio > 1 ? "status-danger" : "text-weak" }),
      ]),
      ui.progressBar({ value: Math.min(cost, maximum), max: maximum, height: 6,
        tone: ratio > 1 ? "danger" : ratio >= 0.8 ? "warning" : "accent" }),
    ]);
  }

  function activityGroup(title, entries) {
    return ui.col({ key: "act-" + title, w: "full", gap: 5 }, [
      ui.text(title, { size: 11, weight: "medium", color: "text-weak" }),
      entries.length
        ? ui.row(
            { w: "full", wrap: true, gap: 6 },
            entries.map((e) =>
              ui.badge({
                key: "act-" + title + "-" + e[0],
                text: e[0] + " · " + e[1],
                variant: "subtle",
                standard: true,
              })
            )
          )
        : ui.text("None in the last 7 days.", { size: 10, color: "text-weaker" }),
    ]);
  }

  function activityCard() {
    const act = daily.activity || { tools: [], skills: [], commands: [] };
    const total = act.tools.reduce((s, e) => s + e[1], 0);
    const body = !allState.dailyReady
      ? [ui.text("Calculating…", { size: 11, color: "text-weaker" })]
      : [
          activityGroup("Tools", act.tools),
          activityGroup("Skills loaded", act.skills),
          activityGroup("Commands run", act.commands),
        ];
    return ui.collapsible(
      {
        key: "all-activity",
        w: "full",
        title: "Activity (last 7 days)",
        badge: allState.dailyReady ? String(total) : undefined,
        open: !!allState.activityOpen,
        onToggle: (ev) => {
          allState.activityOpen = !!(ev && ev.open);
          changed.Fire();
        },
      },
      [ui.col({ key: "all-activity-body", w: "full", pad: 12, gap: 10 }, body)]
    );
  }

  function openSession(id) {
    const st = stateFor(id);
    st.tab = "summary";
    try {
      if (Tabs && Tabs.Open) Tabs.Open({ sessionId: id, focus: true });
    } catch (_e) {
      // still open the usage panel for the session
    }
    try {
      Layout.OpenPanel("main", { sessionId: id });
    } catch (_e) {
      // ignore
    }
    changed.Fire();
  }

  function sessionRow(s, isCurrent) {
    const t = s.time || {};
    const when = t.updated || t.created || 0;
    const total = sessionTotal(s);
    const titleRow = [
      ui.text(s.title || "Untitled session", {
        size: 12,
        weight: isCurrent ? "semibold" : "medium",
        color: "text-strong",
        truncate: true,
        grow: 1,
      }),
    ];
    if (isCurrent) titleRow.push(ui.badge({ text: "Current", variant: "accent", standard: true }));
    return ui.row(
      {
        key: "sess-" + s.id,
        w: "full",
        role: "button",
        label: "Open usage for " + (s.title || "session"),
        align: "center",
        gap: 10,
        px: 10,
        py: 8,
        radius: 10,
        hover: "surface-hover",
        hoverTransition: "instant",
        onPress: () => openSession(s.id),
      },
      [
        ui.col({ grow: 1, minW: 0, gap: 2 }, [
          ui.row({ w: "full", align: "center", gap: 6 }, titleRow),
          ui.text(when ? I18n.Date(when, "dateTime") : "", { size: 11, color: "text-weak", dir: "ltr", truncate: true }),
        ]),
        ui.col({ align: "end", gap: 2, shrink: false }, [
          ui.text(fmtCost(s.cost || 0), {
            size: 12,
            weight: "semibold",
            color: "text-strong",
            mono: true,
            tabular: true,
            dir: "ltr",
          }),
          ui.text(fmtShort(total) + " tokens", {
            size: 10,
            color: "text-weaker",
            mono: true,
            tabular: true,
            dir: "ltr",
          }),
        ]),
      ]
    );
  }

  function allSessionsTab(props) {
    const a = allState;
    if (!a.sessions.length) {
      if (a.status === "error") {
        return [
          ui.col(cardProps({ key: "all-error", w: "full", center: true, pad: 24, gap: 10, radius: 14 }), [
            ui.icon("usage", { size: 26, color: "status-danger" }),
            ui.text("Could not load sessions", { size: 13, weight: "semibold", color: "text-strong" }),
            ui.text(a.error || "Unknown error", { size: 11, color: "text-weak", textAlign: "center" }),
            ui.button({ text: "Try again", variant: "outline", size: "small", onPress: () => refreshAll() }),
          ]),
        ];
      }
      if (a.dailyReady) return [ui.text(reportStatus(a.error, a.fetchedAt)), ui.text("No sessions found.")];
      return [
        ui.col(cardProps({ key: "all-loading", w: "full", center: true, pad: 24, gap: 10, radius: 14 }), [
          ui.progressBar({ w: 160, indeterminate: true, tone: "accent" }),
          ui.text("Loading sessions…", { size: 12, color: "text-weak" }),
        ]),
      ];
    }

    let allCost = 0;
    let allTokens = 0;
    for (const s of a.sessions) {
      allCost += s.cost || 0;
      allTokens += sessionTotal(s);
    }
    const ready = !!a.dailyReady;
    const b = budget();
    const meters = [];
    if (ready && b.daily > 0) meters.push(budgetRow("Today", daily.today.cost, b.daily));
    if (ready && b.monthly > 0) meters.push(budgetRow("This month", daily.month.cost, b.monthly));
    const kpis = ui.row({ key: "all-kpis", w: "full", cols: 3, gap: 8 }, [
      kpiTile("kpi-today", "Today", daily.today.cost, daily.today.tokens, ready),
      kpiTile("kpi-week", "Last 7 days", daily.week.cost, daily.week.tokens, ready),
      kpiTile("kpi-all", "Session totals", allCost, allTokens, true),
    ]);

    const q = String(a.query || "").trim().toLowerCase();
    let visible = a.sessions.slice();
    if (q) {
      visible = visible.filter(
        (s) => String(s.title || "").toLowerCase().includes(q) || String(s.id || "").toLowerCase().includes(q)
      );
    }
    if (a.sort === "cost") visible.sort((x, y) => (y.cost || 0) - (x.cost || 0));
    else if (a.sort === "tokens") visible.sort((x, y) => sessionTotal(y) - sessionTotal(x));
    const matched = visible.length;
    visible = visible.slice(0, 100);

    const toolbar = ui.col({ key: "all-toolbar", w: "full", gap: 6 }, [
      ui.field({
        key: "all-search",
        w: "full",
        editor: searchEditor,
        placeholder: "Search sessions…",
        icon: "search",
        clearable: q.length > 0,
        size: "small",
      }),
      ui.segmented({
        key: "all-sort",
        w: "full",
        showLabels: true,
        value: a.sort,
        items: [
          { id: "recent", icon: "clock", label: "Recent" },
          { id: "cost", icon: "usage", label: "Cost" },
          { id: "tokens", icon: "layers", label: "Tokens" },
        ],
        onChange: (ev) => {
          const v = ev && ev.value;
          if (v === "recent" || v === "cost" || v === "tokens") {
            allState.sort = v;
            changed.Fire();
          }
        },
      }),
    ]);

    const listCard = ui.col(cardProps({ key: "all-list", w: "full", pad: 10, gap: 6, radius: 14 }), [
      sectionHeader(
        "Sessions",
        (visible.length < matched ? visible.length + " of " + matched : matched) +
          (a.sessions.length === 1 ? " session" : " sessions")
      ),
      toolbar,
      visible.length
        ? ui.col({ key: "all-rows", w: "full", gap: 2 }, visible.map((s) => sessionRow(s, s.id === props.sessionId)))
        : ui.text("No sessions match your search.", {
            size: 11,
            color: "text-weaker",
            w: "full",
            textAlign: "center",
            py: 12,
          }),
    ]);

    return [
      ui.text(reportStatus(a.error, a.fetchedAt), { wrap: true, color: a.error || daily.partial ? "status-warning" : "text-weak" }),
      ui.text(daily.coverage, { wrap: true, size: 11 }),
      kpis,
      ...(meters.length ? [ui.col(cardProps({ key: "budget-meters", gap: 12 }), meters)] : []),
      weekChartCard(), activityCard(), listCard,
    ];
  }

  function renderPanel(view, props, st, live) {
    const root = { w: "full", h: "full", fill: "bg-base", dir: "ltr", scrollY: true };

    if (!live && !st.data) {
      return ui.col(Object.assign({}, root, { center: true, gap: 10, pad: 24 }), [
        ui.icon("usage", { size: 28, color: "icon-weak" }),
        ui.text("OpenCode server unavailable", { size: 13, weight: "semibold", color: "text-strong" }),
        ui.text("Check the server connection to see usage stats.", { size: 11, color: "text-weak" }),
      ]);
    }

    if (!st.data) {
      if (st.status === "error") {
        return ui.col(Object.assign({}, root, { center: true, gap: 10, pad: 24 }), [
          ui.icon("usage", { size: 28, color: "status-danger" }),
          ui.text("Could not load usage", { size: 13, weight: "semibold", color: "text-strong" }),
          ui.text(st.error || "Unknown error", { size: 11, color: "text-weak", textAlign: "center" }),
          ui.button({
            text: "Try again",
            variant: "outline",
            size: "small",
            onPress: () => refresh(props.sessionId, { messages: true }),
          }),
        ]);
      }
      return ui.col(Object.assign({}, root, { center: true, gap: 10, pad: 24 }), [
        ui.progressBar({ w: 160, indeterminate: true, tone: "accent" }),
        ui.text("Loading usage…", { size: 12, color: "text-weak" }),
      ]);
    }

    const d = st.data;
    const s = d.session || {};
    const isAll = st.tab === "all";

    const header = ui.row({ key: "header", w: "full", align: "center", gap: 10 }, [
      isAll
        ? ui.col({ grow: 1, gap: 2, minW: 0 }, [
            ui.text("All sessions", { size: 15, weight: "semibold", color: "text-strong", truncate: true }),
            ui.text(
              allState.sessions.length
                ? allState.sessions.length +
                    " sessions · " +
                    (allState.sort === "cost"
                      ? "by cost"
                      : allState.sort === "tokens"
                      ? "by tokens"
                      : "by last activity")
                : "Cost and tokens across your sessions",
              { size: 11, color: "text-weak", truncate: true }
            ),
          ])
        : ui.col({ grow: 1, gap: 2, minW: 0 }, [
            ui.text(s.title || "Untitled session", { size: 15, weight: "semibold", color: "text-strong", truncate: true }),
            ui.text(modelLabel(s.model), { size: 11, color: "text-weak", mono: true, dir: "ltr", truncate: true }),
          ]),
      ui.iconButton({
        icon: "copy",
        label: isAll ? "Copy sessions report" : "Copy session report",
        variant: "ghost",
        onPress: () => {
          if (isAll) copyText("Sessions report", allReportText());
          else copyText("Session report", (st.error ? "Stale · " + st.error + "\n" : "") + sessionReportText(d));
        },
      }),
      ui.iconButton({
        icon: "refresh",
        label: isAll ? "Refresh sessions" : "Refresh usage",
        variant: "ghost",
        onPress: () => {
          if (st.tab === "all") refreshAll();
          else refresh(props.sessionId, { messages: true });
        },
      }),
    ]);

    const tabs = ui.tabs({
      key: "usage-tabs",
      w: "full",
      variant: "pill",
      size: "small",
      value: st.tab,
      items: [
        { id: "summary", label: "Summary", icon: "usage" },
        { id: "turns", label: "Turns", icon: "clock" },
        { id: "all", label: "Sessions", icon: "layers" },
      ],
      onChange: (ev) => {
        const v = ev && ev.value;
        if (v === "summary" || v === "turns" || v === "all") {
          st.tab = v;
          if (v === "all" && allState.status === "idle") {
            task.defer(() => {
              if (allState.status === "idle") refreshAll();
            });
          }
          changed.Fire();
        }
      },
    });

    const body =
      st.tab === "turns" ? [turnsCard(d, st)] : st.tab === "all" ? allSessionsTab(props) : summaryTab(d, st);

    const warning = !isAll && (st.error || d.partial)
      ? ui.text((st.error ? "Stale · " + st.error : "Partial message history") + " · " + I18n.Date(d.fetchedAt, "dateTime"), { wrap: true, color: "status-warning" })
      : null;
    return ui.col(Object.assign({}, root, { pad: 14, gap: 12 }), [header, tabs, warning, ...body].filter(Boolean));
  }

  // ---------- session header indicator ----------
  const headerRequests = new Set();

  function updateHeader(id) {
    if (!id || headerRequests.has(id) || !Server.IsLive()) return;
    headerRequests.add(id);
    task.defer(async () => {
      try {
        const session = await fetchSession(id);
        headerTotals.set(id, sessionTotal(session));
      } catch (_e) {
        // Keep the last known cumulative total until the next session event.
      } finally {
        headerRequests.delete(id);
        if (headerTotals.has(id)) changed.Fire();
      }
    });
  }

  function headerIndicator(view, props) {
    const session = Sessions.Routed();
    if (!session) return null;
    const id = session.id;
    const total = headerTotals.get(id);
    if (total === undefined) updateHeader(id);
    let themeKey = "";
    try {
      const Theme = ctx.GetService("Theme");
      const t = Theme.Current();
      if (t) themeKey = t.id + ":" + t.scheme;
    } catch (_e) {
      // optional
    }
    const locale = I18n.Locale().id;
    return view.Memo("usage-indicator", id + ":" + total + ":" + changed.Version() + ":" + themeKey + ":" + locale, () =>
      ui.row(
        {
          key: "usage-indicator",
          role: "button",
          label: "Total session tokens",
          help: total === undefined ? "Loading session usage" : fmt(total) + " total tokens",
          align: "center",
          gap: 5,
          px: 7,
          py: 3,
          radius: 8,
          hover: "surface-hover",
          hoverTransition: "instant",
          onPress: () => Layout.OpenPanel("main"),
        },
        [
          ui.icon("usage", { size: 13, color: "icon-weak" }),
          ui.text(total === undefined ? "…" : fmt(total), {
            size: 11,
            color: "text-weak",
            mono: true,
            tabular: true,
            dir: "ltr",
            shrink: false,
          }),
        ]
      )
    );
  }

  // ---------- contributions ----------
  function budgetSetting(id, title, description, editor) {
    return {
      id,
      title,
      description,
      keywords: "token usage cost budget alert limit daily monthly usd",
      render: (view) =>
        ui.settingsRow(
          { id, title, description },
          ui.field({
            key: id + "-field",
            editor,
            w: 120,
            placeholder: "0",
            size: "normal",
          })
        ),
    };
  }

  ctx.AddSetting(
    budgetSetting(
      "session-usage-budget-daily",
      "Daily budget (USD)",
      "Notify when today's usage cost is above this amount. Leave empty to turn off.",
      dailyBudgetEditor
    )
  );
  ctx.AddSetting(
    budgetSetting(
      "session-usage-budget-monthly",
      "Monthly budget (USD)",
      "Notify when this month's usage cost is above this amount. Leave empty to turn off.",
      monthlyBudgetEditor
    )
  );

  ctx.AddSlot({
    id: "header-indicator",
    at: "session.header",
    order: 10,
    render: (view, props) => headerIndicator(view, props),
  });

  ctx.AddMenuItem({
    menu: "session.row",
    id: "open-usage",
    title: "Show token usage",
    icon: "usage",
    run: (target) => {
      const id = target || (Sessions.Routed() && Sessions.Routed().id);
      if (!id) return;
      Layout.OpenPanel("main", { sessionId: id });
    },
  });

  ctx.AddPanel({
    id: "main",
    title: "Token Usage",
    description: "Token and cost breakdown for this session",
    icon: "usage",
    order: 15,
    wide: true,
    width: 520,
    mobile: { title: "Token Usage", order: 50, kind: "tab", icon: "usage" },
    onFocus: (props) => {
      if (props && props.sessionId) refresh(props.sessionId, { messages: true });
    },
    render: (view, props) => {
      const sid = props.sessionId;
      const live = Server.IsLive();
      const scheme = view.dark ? "dark" : "light";
      const locale = I18n.Locale().id;
      const st = stateFor(sid);
      if (live && st.status === "idle") {
        task.defer(() => {
          const cur = stateFor(sid);
          if (cur.status === "idle") refresh(sid, { messages: true });
        });
      }
      const version =
        sid +
        ":" +
        changed.Version() +
        ":" +
        scheme +
        ":" +
        locale +
        ":" +
        live +
        ":" +
        st.status +
        ":" +
        st.tab +
        ":" +
        (st.turnsOpen ? 1 : 0) +
        ":" +
        (st.detailsOpen ? 1 : 0) +
        ":" +
        (st.turnsByCost ? 1 : 0) +
        ":" +
        allState.status +
        ":" +
        allState.fetchedAt +
        ":" +
        (allState.dailyReady ? 1 : 0) +
        ":" +
        allState.sort +
        ":" +
        (allState.activityOpen ? 1 : 0) +
        ":" +
        allState.query.length +
        ":" +
        (budgetStore ? budgetStore.Version() : 0);
      return view.Memo("session-usage-panel", version, () => renderPanel(view, props, st, live));
    },
  });
});
