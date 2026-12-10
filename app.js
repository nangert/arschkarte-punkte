'use strict';
// Arschkarte-Punktezähler. Die Spielleitung hält den Spielstand in ihrem Browser (localStorage);
// die Handys der Mitspieler verbinden sich über PeerJS (WebRTC) direkt mit ihr.
(function () {
  const ID_PREFIX = 'arschkarte-punkte-';
  const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const HOST_PID = 'host';
  const PING_MS = 5000;
  const STALE_MS = 16000;

  // ---------- Helfer ----------
  const $ = (id) => document.getElementById(id);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  function el(tag, props, ...kids) {
    const e = document.createElement(tag);
    for (const k in props || {}) {
      const v = props[k];
      if (v == null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), v);
      else e.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) e.append(kid instanceof Node ? kid : String(kid));
    return e;
  }

  function randomString(n, chars) {
    const a = new Uint32Array(n);
    crypto.getRandomValues(a);
    let s = '';
    for (const x of a) s += chars[x % chars.length];
    return s;
  }

  // Accepts German and English notation: "1,72", "1.72", "7.000", "7 000".
  function parseNum(raw) {
    let s = String(raw).replace(/[\s  ']/g, '').replace(/^−/, '-');
    if (!s) return null;
    if (s.indexOf(',') >= 0) s = s.replace(/\./g, '').replace(',', '.');
    else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
    return /^-?(\d+(\.\d*)?|\.\d+)$/.test(s) ? Number(s) : NaN;
  }

  const nfPlain = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 6, useGrouping: false });
  const nfGroup = new Intl.NumberFormat('de-DE', { maximumFractionDigits: 6 });
  const fmt = (n) => (n == null ? '–' : Math.abs(n) >= 10000 ? nfGroup.format(n) : nfPlain.format(n));

  let toastTimer;
  function toast(msg) {
    const t = $('toast');
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 3500);
  }

  function setConn(text, bad) {
    const c = $('conn');
    c.textContent = text;
    c.classList.toggle('bad', !!bad);
  }

  let PID = localStorage.getItem('ak-pid');
  if (!PID) {
    PID = randomString(16, 'abcdefghijklmnopqrstuvwxyz0123456789');
    localStorage.setItem('ak-pid', PID);
  }

  const hostKey = (code) => 'ak-host-' + code;
  const inviteUrl = (code) => location.origin + location.pathname + '#' + code;

  let isHost = false;
  let view = null; // what this device shows; produced by the host's viewFor()
  let act; // sends a player action (join, answer, card) to the host

  // ---------- Spielleitung: Spielstand und Regeln ----------
  let S = null;
  let hostConns = null; // pid -> { conn, seen }

  const newRound = (n) => ({ n, phase: 'answering', answers: {}, cards: {}, solution: null, result: null });
  const playerById = (id) => S.players.find((p) => p.id === id);
  const cardsOpen = () => (S.variant === 1 ? S.round.phase === 'answering' : S.round.phase === 'revealed');

  // Rules on the box: exactly right 3, closest 2 (ties: each), 1 for an Arschkarte on whoever is
  // furthest off (ties: on any of them).
  function scoreRound(r, solution) {
    const ids = Object.keys(r.answers).filter(playerById);
    const dist = {};
    for (const id of ids) dist[id] = Number(Math.abs(r.answers[id] - solution).toFixed(9));
    const ds = ids.map((id) => dist[id]);
    const min = Math.min(...ds);
    const max = Math.max(...ds);
    const closest = ids.filter((id) => dist[id] === min);
    const furthest = ids.filter((id) => dist[id] === max);
    const points = {};
    for (const p of S.players) {
      const exact = has(dist, p.id) && dist[p.id] === 0 ? 3 : 0;
      const near = !exact && closest.indexOf(p.id) >= 0 ? 2 : 0;
      const card = has(r.cards, p.id) && furthest.indexOf(r.cards[p.id]) >= 0 ? 1 : 0;
      if (exact + near + card) points[p.id] = { exact, near, card, total: exact + near + card };
    }
    return { solution, dist, closest, furthest, points };
  }

  function applyPoints(result, sign) {
    for (const id in result.points) {
      const p = playerById(id);
      if (p) p.score += sign * result.points[id].total;
    }
  }

  function viewFor(pid) {
    const r = S.round;
    const meId = S.devices[pid] || null;
    const answersShown = r.phase !== 'answering';
    const cardsShown = S.variant === 1 ? r.phase !== 'answering' : r.phase === 'scored';
    return {
      code: S.code,
      variant: S.variant,
      meId,
      round: { n: r.n, phase: r.phase, result: r.phase === 'scored' ? r.result : null },
      players: S.players.map((p) => {
        const mine = p.id === meId;
        return {
          id: p.id,
          name: p.name,
          score: p.score,
          answered: has(r.answers, p.id),
          answer: (answersShown || mine) && has(r.answers, p.id) ? r.answers[p.id] : null,
          hasCard: has(r.cards, p.id),
          cardOn: (cardsShown || mine) && has(r.cards, p.id) ? r.cards[p.id] : null,
        };
      }),
    };
  }

  function changed() {
    localStorage.setItem(hostKey(S.code), JSON.stringify(S));
    for (const [pid, c] of hostConns) if (c.conn.open) c.conn.send({ t: 'state', view: viewFor(pid) });
    view = viewFor(HOST_PID);
    render();
  }

  // Handles join/answer/card from a device; returns a reply for that device only, or null.
  function handlePlayerMsg(pid, m) {
    const r = S.round;
    const me = S.devices[pid] ? playerById(S.devices[pid]) : null;
    const fail = (msg) => ({ t: 'error', msg });
    if (m.t === 'join') {
      const name = String(m.name || '').trim().replace(/\s+/g, ' ').slice(0, 30);
      if (!name) return fail('Bitte einen Namen eingeben.');
      const existing = S.players.find((p) => p.name.toLocaleLowerCase('de') === name.toLocaleLowerCase('de'));
      if (existing) {
        if (!m.same && (!me || me.id !== existing.id)) return { t: 'join-exists', name: existing.name };
        S.devices[pid] = existing.id;
      } else {
        const p = { id: randomString(8, 'abcdefghijklmnopqrstuvwxyz0123456789'), name, score: 0 };
        S.players.push(p);
        S.devices[pid] = p.id;
      }
      changed();
      return null;
    }
    if (m.t === 'answer') {
      if (!me) return fail('Bitte zuerst einen Namen eingeben.');
      if (m.round !== r.n || r.phase !== 'answering') return fail('Die Antworten sind schon aufgedeckt.');
      if (m.value === null) delete r.answers[me.id];
      else if (typeof m.value === 'number' && isFinite(m.value)) r.answers[me.id] = m.value;
      else return fail('Bitte eine Zahl eingeben.');
      changed();
      return null;
    }
    if (m.t === 'card') {
      if (!me) return fail('Bitte zuerst einen Namen eingeben.');
      if (m.round !== r.n || !cardsOpen()) return fail('Die Arschkarte kann gerade nicht gesetzt werden.');
      if (m.target == null) delete r.cards[me.id];
      else if (!playerById(m.target)) return fail('Diesen Mitspieler gibt es nicht mehr.');
      else if (S.variant === 1 && m.target === me.id) return fail('In Variante 1 darfst du die Karte nicht auf dich selbst setzen.');
      else r.cards[me.id] = m.target;
      changed();
      return null;
    }
    return null;
  }

  const host = {
    reveal() {
      if (S.round.phase !== 'answering') return;
      S.round.phase = 'revealed';
      changed();
    },
    score(solution) {
      const r = S.round;
      if (r.phase !== 'revealed') return;
      r.solution = solution;
      r.result = scoreRound(r, solution);
      applyPoints(r.result, 1);
      r.phase = 'scored';
      changed();
    },
    back() {
      const r = S.round;
      if (r.phase === 'scored') {
        applyPoints(r.result, -1);
        r.result = null;
        r.phase = 'revealed';
      } else if (r.phase === 'revealed') {
        r.phase = 'answering';
      } else return;
      changed();
    },
    next() {
      if (S.round.phase !== 'scored') return;
      S.round = newRound(S.round.n + 1);
      changed();
    },
    variant(v) {
      if (S.round.phase !== 'answering' || S.variant === v) return;
      S.variant = v;
      S.round.cards = {};
      changed();
    },
    remove(id) {
      S.players = S.players.filter((p) => p.id !== id);
      for (const pid in S.devices) if (S.devices[pid] === id) delete S.devices[pid];
      const r = S.round;
      delete r.answers[id];
      delete r.cards[id];
      for (const k in r.cards) if (r.cards[k] === id) delete r.cards[k];
      changed();
    },
    reset() {
      for (const p of S.players) p.score = 0;
      S.round = newRound(1);
      changed();
    },
  };

  function keepAwake() {
    if (navigator.wakeLock && document.visibilityState === 'visible') navigator.wakeLock.request('screen').catch(() => {});
  }

  function startHost(code) {
    isHost = true;
    S = JSON.parse(localStorage.getItem(hostKey(code)));
    localStorage.setItem('ak-host-last', code);
    hostConns = new Map();
    act = (m) => {
      const reply = handlePlayerMsg(HOST_PID, m);
      if (reply) onHostMsg(reply);
    };
    view = viewFor(HOST_PID);
    render();
    keepAwake();
    document.addEventListener('visibilitychange', keepAwake);

    let peer = null;
    let status = 'Verbinde …';
    const showStatus = () => {
      if (!peer || !peer.open) return setConn(status, status !== 'Verbinde …');
      const n = [...hostConns.values()].filter((c) => c.conn.open).length;
      setConn('Spiel ' + code + ' ist offen · ' + n + (n === 1 ? ' Handy' : ' Handys') + ' verbunden');
    };

    function openPeer() {
      status = 'Verbinde …';
      peer = new Peer(ID_PREFIX + code, { debug: 1 });
      showStatus();
      peer.on('open', showStatus);
      peer.on('connection', (conn) => {
        conn.on('open', () => {
          const pid = conn.metadata && conn.metadata.pid;
          if (typeof pid !== 'string' || !pid || pid === HOST_PID) return conn.close();
          const old = hostConns.get(pid);
          if (old && old.conn !== conn) old.conn.close();
          const entry = { conn, seen: Date.now() };
          hostConns.set(pid, entry);
          conn.send({ t: 'state', view: viewFor(pid) });
          showStatus();
          conn.on('data', (m) => {
            entry.seen = Date.now();
            if (!m || typeof m !== 'object' || m.t === 'ping') return;
            if (m.t === 'hello') return conn.send({ t: 'state', view: viewFor(pid) });
            const reply = handlePlayerMsg(pid, m);
            if (reply) conn.send(reply);
          });
          const drop = () => {
            if (hostConns.get(pid) === entry) hostConns.delete(pid);
            showStatus();
          };
          conn.on('close', drop);
          conn.on('error', drop);
        });
      });
      peer.on('error', (e) => {
        status = e.type === 'unavailable-id'
          ? 'Dieses Spiel ist noch in einem anderen Tab oder auf einem anderen Gerät offen – versuche erneut …'
          : 'Keine Verbindung zum Vermittlungsserver – versuche erneut …';
        if (e.type === 'unavailable-id') peer.destroy();
        showStatus();
      });
    }

    openPeer();
    setInterval(() => {
      for (const [pid, c] of hostConns) {
        if (!c.conn.open || Date.now() - c.seen > STALE_MS) {
          c.conn.close();
          hostConns.delete(pid);
        } else c.conn.send({ t: 'ping' });
      }
      if (peer.destroyed) openPeer();
      else if (peer.disconnected) peer.reconnect();
      showStatus();
    }, PING_MS);
  }

  // ---------- Mitspieler: Verbindung zur Spielleitung ----------
  function startPlayer(code) {
    let peer = null;
    let conn = null;
    let connStarted = 0;
    let lastMsg = 0;
    let ever = false;
    setConn('Verbinde mit Spiel ' + code + ' …');

    act = (m) => {
      if (conn && conn.open) return conn.send(m);
      toast('Keine Verbindung zur Spielleitung – gleich nochmal versuchen.');
    };

    function connect() {
      const old = conn;
      conn = null;
      if (old) old.close();
      connStarted = Date.now();
      const c = peer.connect(ID_PREFIX + code, { reliable: true, serialization: 'json', metadata: { pid: PID } });
      conn = c;
      c.on('open', () => {
        lastMsg = Date.now();
        ever = true;
        setConn('Verbunden mit Spiel ' + code);
        c.send({ t: 'hello' });
      });
      c.on('data', (m) => {
        lastMsg = Date.now();
        onHostMsg(m);
      });
      c.on('close', () => {
        if (conn !== c) return;
        conn = null;
        setConn('Verbindung zur Spielleitung unterbrochen – verbinde neu …', true);
      });
    }

    function openPeer() {
      peer = new Peer({ debug: 1 });
      peer.on('open', connect);
      peer.on('error', (e) => {
        if (e.type === 'peer-unavailable') {
          setConn(ever ? 'Spielleitung gerade nicht erreichbar – versuche erneut …' : 'Spiel ' + code + ' nicht gefunden. Ist das Spiel bei der Spielleitung offen? Versuche erneut …', true);
        } else setConn('Keine Internetverbindung – versuche erneut …', true);
      });
    }

    function check() {
      if (!peer || peer.destroyed) return openPeer();
      if (peer.disconnected) return peer.reconnect();
      if (!peer.open) return;
      if (conn && conn.open) {
        if (Date.now() - lastMsg > STALE_MS) connect();
        else conn.send({ t: 'ping' });
      } else if (!conn || Date.now() - connStarted > 8000) connect();
    }

    openPeer();
    setInterval(check, 3000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check();
    });
  }

  function onHostMsg(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'state') {
      view = m.view;
      render();
    } else if (m.t === 'error') toast(m.msg);
    else if (m.t === 'join-exists') {
      if (confirm('„' + m.name + '“ spielt schon mit. Bist du das, oder seid ihr ein Team? Dann spielt dieses Handy als „' + m.name + '“ mit.')) {
        act({ t: 'join', name: m.name, same: true });
      }
    }
  }

  // ---------- Anzeige ----------
  let shownRound = null;
  let shownMyAnswer;

  const phaseText = (v) => {
    const p = v.round.phase;
    if (p === 'answering') return v.variant === 1 ? 'Antworten abgeben und Arschkarte setzen' : 'Antworten abgeben';
    if (p === 'revealed') return v.variant === 2 ? 'Aufgedeckt – jetzt Arschkarte setzen' : 'Aufgedeckt – gleich kommt die Lösung';
    return 'Auswertung';
  };

  function render() {
    if (!view) return;
    const v = view;
    const r = v.round;
    const byId = {};
    for (const p of v.players) byId[p.id] = p;
    const me = v.meId ? byId[v.meId] : null;

    $('landing').hidden = true;
    $('game').hidden = false;
    $('phaseBar').textContent = 'Runde ' + r.n + ' · ' + phaseText(v);

    if (shownRound !== r.n) {
      shownRound = r.n;
      $('answerInput').value = '';
      $('solutionInput').value = '';
      shownMyAnswer = undefined;
    }

    $('join').hidden = !!me;
    $('play').hidden = !me;
    if (me) renderPlay(v, me);
    $('host').hidden = !isHost;
    if (isHost) renderHost(v);
    renderRound(v, byId);
    renderScores(v);
  }

  function renderPlay(v, me) {
    const r = v.round;
    $('meName').textContent = me.name;
    const canAnswer = r.phase === 'answering';
    const input = $('answerInput');
    input.disabled = !canAnswer;
    $('answerBtn').disabled = !canAnswer;
    if (me.answer !== shownMyAnswer) {
      shownMyAnswer = me.answer;
      if (document.activeElement !== input || me.answer != null) input.value = me.answer == null ? '' : fmt(me.answer);
    }
    $('answerStatus').textContent = canAnswer
      ? me.answered ? 'Abgegeben: ' + fmt(me.answer) + ' – bis zum Aufdecken noch änderbar.' : 'Noch keine Antwort abgegeben.'
      : me.answered ? 'Deine Antwort: ' + fmt(me.answer) : 'Diese Runde hast du keine Antwort abgegeben.';

    const open = v.variant === 1 ? r.phase === 'answering' : r.phase === 'revealed';
    const target = me.cardOn ? v.players.find((p) => p.id === me.cardOn) : null;
    let hint;
    let candidates = [];
    if (open) {
      candidates = v.variant === 1 ? v.players.filter((p) => p.id !== me.id) : v.players.filter((p) => p.answer != null);
      hint = v.variant === 1
        ? 'Wer liegt am weitesten daneben? Setzen bis zum Aufdecken, nicht auf dich selbst.'
        : 'Wer liegt am weitesten daneben? Du darfst die Karte auch auf dich selbst setzen.';
      if (!candidates.length) hint = 'Noch niemand da, auf den du setzen kannst.';
      else if (target) hint = 'Gesetzt auf ' + target.name + '. Antippen zum Ändern.';
    } else if (v.variant === 2 && r.phase === 'answering') {
      hint = 'Die Arschkarte setzt du, sobald die Antworten aufgedeckt sind.';
    } else {
      hint = target ? 'Gesetzt auf ' + target.name + '.' : 'Diese Runde keine Karte gesetzt.';
    }
    $('cardHint').textContent = hint;
    const chips = $('cardChips');
    chips.replaceChildren(
      ...candidates.map((p) => {
        const on = p.id === me.cardOn;
        const label = p.name + (p.id === me.id ? ' (du)' : '') + (v.variant === 2 && p.answer != null ? ' · ' + fmt(p.answer) : '');
        return el('button', { type: 'button', class: 'chip' + (on ? ' on' : ''), onclick: () => act({ t: 'card', round: r.n, target: on ? null : p.id }) }, label);
      })
    );
  }

  function renderHost(v) {
    const r = v.round;
    const total = v.players.length;
    const answered = v.players.filter((p) => p.answered).length;
    const cards = v.players.filter((p) => p.hasCard).length;
    let status = answered + ' von ' + total + ' haben geantwortet';
    if (v.variant === 1 || r.phase !== 'answering') status += ' · ' + cards + ' Arschkarten gesetzt';
    $('hostStatus').textContent = r.phase === 'scored' ? 'Runde ' + r.n + ' ist ausgewertet.' : status;

    $('solutionForm').hidden = r.phase !== 'revealed';
    const buttons = [];
    if (r.phase === 'answering') {
      buttons.push(el('button', { type: 'button', class: 'big', onclick: host.reveal }, 'Antworten aufdecken'));
    } else if (r.phase === 'revealed') {
      buttons.push(el('button', { type: 'button', class: 'secondary', onclick: host.back }, 'Zurück: Antworten wieder öffnen'));
    } else {
      buttons.push(el('button', { type: 'button', class: 'big', onclick: host.next }, 'Nächste Runde'));
      buttons.push(el('button', { type: 'button', class: 'secondary', onclick: host.back }, 'Zurück: Lösung korrigieren'));
    }
    $('hostButtons').replaceChildren(...buttons);

    $('inviteLink').textContent = inviteUrl(v.code);
    for (const radio of document.querySelectorAll('input[name="variant"]')) {
      radio.checked = Number(radio.value) === v.variant;
      radio.disabled = r.phase !== 'answering';
    }
    $('variantHint').textContent = r.phase === 'answering' ? '' : 'Änderbar, solange Antworten abgegeben werden.';
  }

  function renderRound(v, byId) {
    const r = v.round;
    const res = r.result;
    $('roundTitle').textContent = 'Runde ' + r.n;
    $('solutionBanner').hidden = !res;
    if (res) $('solutionBanner').textContent = 'Lösung: ' + fmt(res.solution);

    const cardsPublic = v.variant === 1 ? r.phase !== 'answering' : r.phase === 'scored';
    const cardsFrom = {};
    if (cardsPublic) for (const p of v.players) if (p.cardOn) (cardsFrom[p.cardOn] = cardsFrom[p.cardOn] || []).push(p.name);

    let list = v.players.slice();
    const last = Number.POSITIVE_INFINITY;
    if (res) list.sort((a, b) => (has(res.dist, a.id) ? res.dist[a.id] : last) - (has(res.dist, b.id) ? res.dist[b.id] : last));
    else if (r.phase === 'revealed') list.sort((a, b) => (a.answer == null ? last : a.answer) - (b.answer == null ? last : b.answer));

    if (!list.length) return $('roundList').replaceChildren(el('li', { class: 'empty' }, 'Noch niemand dabei – teilt den Link!'));

    $('roundList').replaceChildren(
      ...list.map((p) => {
        const details = [];
        const tags = [];
        let value = null;
        if (r.phase === 'answering') {
          details.push(p.answered ? '✓ hat geantwortet' : 'denkt noch …');
          if (v.variant === 1 && p.hasCard) details.push('Karte gesetzt');
          if (p.id === v.meId && p.answer != null) value = fmt(p.answer);
          else value = p.answered ? '✓' : '…';
        } else {
          value = p.answer == null ? '–' : fmt(p.answer);
          if (p.answer == null) details.push('keine Antwort');
          if (v.variant === 2 && r.phase === 'revealed' && p.hasCard) details.push('Karte gesetzt');
          if (res && has(res.dist, p.id)) details.push(res.dist[p.id] === 0 ? 'genau richtig' : fmt(res.dist[p.id]) + ' daneben');
        }
        if (cardsFrom[p.id]) details.push('Arschkarten von: ' + cardsFrom[p.id].join(', '));
        let plus = null;
        if (res) {
          const pts = res.points[p.id];
          if (pts && pts.exact) tags.push(el('span', { class: 'tag good' }, '+3 genau richtig'));
          if (pts && pts.near) tags.push(el('span', { class: 'tag good' }, '+2 am nächsten dran'));
          if (pts && pts.card) tags.push(el('span', { class: 'tag good' }, '+1 Arschkarte richtig gesetzt'));
          if (res.furthest.indexOf(p.id) >= 0) tags.push(el('span', { class: 'tag bad' }, 'am weitesten daneben'));
          if (pts) plus = el('span', { class: 'plus' }, '+' + pts.total);
        }
        return el('li', { class: p.id === v.meId ? 'mine' : null },
          el('div', { class: 'grow' },
            el('div', { class: 'name' }, p.name),
            details.length ? el('div', { class: 'detail' }, details.join(' · ')) : null,
            tags.length ? el('div', { class: 'tags' }, tags) : null),
          plus,
          el('span', { class: 'value' }, value));
      })
    );
  }

  function renderScores(v) {
    const res = v.round.result;
    const list = v.players.slice().sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'de'));
    if (!list.length) return $('scoreboard').replaceChildren(el('li', { class: 'empty' }, 'Noch keine Punkte.'));
    let rank = 0;
    let prev = null;
    $('scoreboard').replaceChildren(
      ...list.map((p, i) => {
        if (p.score !== prev) rank = i + 1;
        prev = p.score;
        const pts = res && res.points[p.id];
        return el('li', { class: p.id === v.meId ? 'mine' : null },
          el('span', { class: 'rank' }, rank + '.'),
          el('div', { class: 'grow' }, el('div', { class: 'name' }, p.name)),
          pts ? el('span', { class: 'plus' }, '+' + pts.total) : null,
          el('span', { class: 'value' }, p.score),
          isHost ? el('button', {
            type: 'button', class: 'x', title: p.name + ' entfernen', 'aria-label': p.name + ' entfernen',
            onclick: () => confirm(p.name + ' aus dem Spiel entfernen? Die Punkte gehen verloren.') && host.remove(p.id),
          }, '✕') : null);
      })
    );
  }

  // ---------- Eingaben ----------
  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = $('nameInput').value.trim();
    if (!name) return toast('Bitte einen Namen eingeben.');
    act({ t: 'join', name });
  });

  $('answerForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = parseNum($('answerInput').value);
    if (value !== null && isNaN(value)) return toast('Bitte nur eine Zahl eingeben, z. B. 1886 oder 1,72.');
    act({ t: 'answer', round: view.round.n, value });
    $('answerInput').blur();
  });

  $('solutionForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = parseNum($('solutionInput').value);
    if (value === null || isNaN(value)) return toast('Bitte die Lösung als Zahl eingeben.');
    $('solutionInput').blur();
    host.score(value);
  });

  for (const radio of document.querySelectorAll('input[name="variant"]')) {
    radio.addEventListener('change', () => host.variant(Number(radio.value)));
  }

  $('shareBtn').addEventListener('click', () => {
    const url = inviteUrl(view.code);
    if (navigator.share) navigator.share({ title: 'Arschkarte', text: 'Spiel mit bei Arschkarte:', url }).catch(() => {});
    else toast('Teilen geht hier nicht – bitte den Link kopieren.');
  });
  $('copyBtn').addEventListener('click', () => {
    const url = inviteUrl(view.code);
    if (navigator.clipboard) navigator.clipboard.writeText(url).then(() => toast('Link kopiert.'), () => toast('Kopieren ging nicht – Link bitte markieren.'));
    else toast('Kopieren ging nicht – Link bitte markieren.');
  });
  $('resetBtn').addEventListener('click', () => {
    if (confirm('Alle Punkte auf 0 setzen und mit Runde 1 neu anfangen? Die Mitspieler bleiben dabei.')) host.reset();
  });
  $('endBtn').addEventListener('click', () => {
    if (!confirm('Spiel beenden? Der Spielstand wird auf diesem Gerät gelöscht, und alle Mitspieler werden getrennt.')) return;
    localStorage.removeItem(hostKey(S.code));
    localStorage.removeItem('ak-host-last');
    location.replace(location.pathname);
  });

  // ---------- Start ----------
  function showLanding() {
    $('landing').hidden = false;
    setConn('');
    const last = localStorage.getItem('ak-host-last');
    if (last && localStorage.getItem(hostKey(last))) {
      $('resumeBtn').hidden = false;
      $('resumeBtn').textContent = 'Spiel ' + last + ' fortsetzen (Spielleitung)';
      $('resumeBtn').addEventListener('click', () => (location.hash = last));
    }
    $('newGameBtn').addEventListener('click', () => {
      const code = randomString(4, CODE_CHARS);
      const state = { code, variant: 1, players: [], devices: {}, round: newRound(1) };
      localStorage.setItem(hostKey(code), JSON.stringify(state));
      location.hash = code;
    });
    $('codeForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const code = $('codeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (code.length !== 4) return toast('Der Spielcode hat 4 Zeichen.');
      location.hash = code;
    });
  }

  window.addEventListener('hashchange', () => location.reload());

  const code = location.hash.slice(1).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!code) showLanding();
  else if (typeof Peer === 'undefined') setConn('PeerJS konnte nicht geladen werden – bitte Internetverbindung prüfen und neu laden.', true);
  else if (localStorage.getItem(hostKey(code))) startHost(code);
  else startPlayer(code);
})();
