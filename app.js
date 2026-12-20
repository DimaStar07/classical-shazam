// app.js — клиент: запись/файл → PCM → WASM-отпечаток → /api/recognize → 4 поля.
// Вся логика композитора — в db.js, сеть — только к своему /api/recognize.

const mic = document.getElementById("mic");
const bars = document.getElementById("bars");
const stateEl = document.getElementById("state");
const card = document.getElementById("card");
const fileInput = document.getElementById("file");

const BARS = 18;
const BAR_EL = [];
for (let i = 0; i < BARS; i++) {
  const b = document.createElement("i");
  bars.appendChild(b);
  BAR_EL.push(b);
}

let busy = false;
let cancelled = false;
let gen = 0;
let ac = null;
let stream = null;
let proc = null;
let analyser = null;
let rafId = 0;
let wasmReady = null;
let shazamio = null;
let stopTimer = 0;
let watchdog = 0;
let tickTimer = 0;
let hideCleanupFn = null;
let chunks = [];

// Прокси к Shazam: Google Apps Script (script.google.com) — из школы и с
// телефона доступен стабильно, отвечает CORS-заголовком *.
const PROXY_URL = "https://script.google.com/macros/s/AKfycbxuON9Pm51TUtLxjmfU8XDNro4lvqNPQPwKcAV7olEd39nPRA2c-myGbT_I4aQAWdVCSg/exec";

const SAMPLE_RATE = 48000;
const SECONDS = 13;

function setState(t, bad) {
  stateEl.textContent = t || "";
  stateEl.className = "state" + (bad ? " err" : "");
}
function setBusy(on) {
  busy = on;
  mic.classList.toggle("on", on);
  bars.classList.toggle("show", on);
}

/* Загрузка WASM один раз: модуль 1.5 МБ идёт параллельно нажатию кнопки.
   Отклонённый промис не кэшируем навсегда — иначе одна сетевая осечка
   ломает все следующие попытки до перезагрузки страницы. */
function withTimeout(p, ms, msg) {
  let t;
  const timeout = new Promise((_, rej) => {
    t = setTimeout(() => rej(new Error(msg)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

function loadWasm() {
  if (wasmReady) return wasmReady;
  wasmReady = (async () => {
    const mod = await withTimeout(
      import("./wasm/shazamio-core.js"),
      25000,
      "модуль распознавания не загрузился за 25 с",
    );
    await withTimeout(mod.default(), 25000, "модуль распознавания не запустился");
    shazamio = mod;
    return mod;
  })().catch((e) => {
    wasmReady = null;
    throw e;
  });
  return wasmReady;
}

/* Рисуем живые столбики — видно, что микрофон слышит. */
function animate() {
  if (!analyser) return;
  const buf = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(buf);
  const step = Math.floor(buf.length / BARS) || 1;
  for (let i = 0; i < BARS; i++) {
    let sum = 0;
    for (let j = 0; j < step; j++) sum += buf[i * step + j] || 0;
    const v = sum / step / 255;
    BAR_EL[i].style.height = Math.max(4, Math.round(v * 26)) + "px";
  }
  rafId = requestAnimationFrame(animate);
}

/* Файл → PCM моно. Возвращает фактическую частоту контекста:
   Safari/Android иногда игнорируют sampleRate:48000, и подпись с неверным
   шагом времени не находится никогда. */
async function blobToPcm(blob) {
  const ab = await blob.arrayBuffer();
  const Ctx = window.AudioContext || window.webkitAudioContext;
  const ctx = new Ctx({ sampleRate: SAMPLE_RATE });
  try {
    const buf = await ctx.decodeAudioData(ab);
    const sr = ctx.sampleRate || SAMPLE_RATE;
    const n = Math.min(buf.length, Math.round(sr * (SECONDS + 1)));
    const ch = buf.numberOfChannels;
    const out = new Float32Array(n);
    if (ch === 1) {
      out.set(buf.getChannelData(0).subarray(0, n));
    } else {
      const l = buf.getChannelData(0);
      const r = buf.getChannelData(1);
      for (let i = 0; i < n; i++) out[i] = (l[i] + r[i]) / 2;
    }
    return { pcm: out, sr };
  } finally {
    ctx.close().catch(() => {});
  }
}

async function fetchWithTimeout(url, opts, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } catch (e) {
    if (e && e.name === "AbortError") throw new Error("сервер не ответил за " + Math.round(ms / 1000) + " с");
    throw new Error("нет связи с сервером — проверь интернет и попробуй ещё раз");
  } finally {
    clearTimeout(timer);
  }
}

/* PCM → подпись Shazam через WASM → ответ Shazam через прокси.
   Основной путь — Google Apps Script (script.google.com): POST с
   Content-Type text/plain (без preflight), GAS отвечает 302 на
   script.googleusercontent.com с Access-Control-Allow-Origin: *.
   Запасной — свой же origin /api/recognize (если он есть на хостинге). */
async function recognizePcm(pcm, sr) {
  await loadWasm();
  const sig = shazamio.DecodedSignature.new(pcm, sr, 1);
  const body = JSON.stringify({
    timezone: "Europe/Moscow",
    signature: { uri: sig.uri, samplems: sig.samplems },
    timestamp: Date.now(),
    context: {},
    geolocation: {},
  });
  try {
    let j = null;
    try {
      const r = await fetchWithTimeout(
        PROXY_URL,
        { method: "POST", headers: { "Content-Type": "text/plain;charset=utf-8" }, body },
        30000,
      );
      const txt = await r.text();
      try { j = JSON.parse(txt); } catch { j = null; }
      // GAS при ошибке отдаёт HTML (не JSON) — тогда пробуем запасной путь
    } catch (e) {
      j = null;
    }
    if (!j) {
      try {
        const r2 = await fetchWithTimeout(
          "/api/recognize",
          { method: "POST", headers: { "Content-Type": "application/json" }, body },
          30000,
        );
        j = await r2.json().catch(() => null);
      } catch (e) {
        j = null;
      }
    }
    if (!j) throw new Error("сервер не ответил");
    if (j.ok === false) throw new Error(j.reason || "сервер не смог спросить Shazam");
    if (Array.isArray(j.matches) && j.matches.length === 0) {
      throw new Error("Shazam не узнал — попробуй громче или 10–12 секунд без пауз");
    }
    if (j.track) return j.track;
    throw new Error("Shazam не узнал — попробуй громче или 10–12 секунд без пауз");
  } finally {
    sig.free();
  }
}

function describe(track) {
  const title = (track.title || "").trim();
  const subtitle = (track.subtitle || "").trim();
  const genres = track.genres || {};
  const genre = (genres.primary || "").trim();
  let album = "";
  for (const s of track.sections || []) {
    for (const m of s.metadata || []) {
      if ((m.title || "").toLowerCase() === "album") album = (m.text || "").trim();
    }
  }

  const CLASSICAL = [
    "classical", "baroque", "romantic", "opera", "symphony", "chamber",
    "impressionism", "modern classical", "contemporary classical",
    "orchestral", "baroque era", "classical era", "romantic era", "opera & vocal",
  ];
  // Пустой жанр — не повод обвинять запись в «не классике»: часто Shazam
  // просто не присылает жанр. Считаем классикой, если жанра нет.
  const isClassical = genre ? CLASSICAL.some(g => genre.toLowerCase().includes(g)) : true;

  let comp = DB.findComposer(title, album) || DB.findComposer(title, subtitle, album);
  if (!comp) comp = DB.findWork(title, subtitle, album, genre);

  const out = { ok: true, title, performer: subtitle, genre_tag: genre, album, is_classical: isClassical };
  if (comp) {
    out.composer = comp.title;
    out.style = comp.style;
    out.century = comp.century;
    out.composer_found = true;
  } else {
    out.composer = "";
    out.style = "";
    out.century = "";
    out.composer_found = false;
  }
  return out;
}

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function render(j) {
  // Жанр от Shazam — ненадёжный признак: Бетховену-5 он ставит «Soundtrack»
  // (запись из фильма). Если композитор уже найден в справочнике — это классика,
  // показываем 4 поля всегда.
  if (!j.composer_found && j.is_classical === false) {
    card.innerHTML =
      '<div class="work">' + esc(j.title || "—") + "</div>" +
      '<div class="who">' + esc(j.performer || "") + "</div>" +
      '<div class="hint">Shazam нашёл не классическую запись, а песню на классическую тему ' +
      "(жанр: " + esc(j.genre_tag || "не классика") + "). " +
      "Скорее всего, рядом играет современная обработка. Поднеси телефон ближе " +
      "или включи оригинал.</div>";
    card.className = "card show";
    return;
  }
  // Ровно четыре поля: произведение, композитор, стиль, век. Если композитор
  // не нашёлся — поля остаются, но с прочерком и подсказкой, а не пустая карточка.
  const rows = [
    ["Произведение", esc(j.title || "—")],
    ["Композитор", esc(j.composer || "—")],
    ["Стиль", j.style ? '<span class="badge">' + esc(j.style) + "</span>" : "—"],
    ["Век", j.century ? esc(j.century) : "—"],
  ];
  let html = "";
  if (j.performer) html += '<div class="perf">' + esc(j.performer) + "</div>";
  html += rows.map(([k, v]) => '<div class="row"><b>' + k + "</b><span>" + v + "</span></div>").join("");
  if (!j.composer_found) {
    html += '<div class="hint">Shazam узнал запись, но композитора нет в справочнике. ' +
      "Если это классика — сообщи название, добавим.</div>";
  }
  card.innerHTML = html;
  card.className = "card show";
}

function emptyHint(msg) {
  card.innerHTML = '<div class="hint">' + esc(msg || "Не получилось. Что помогает:") + "<br>" +
    "• 10–12 секунд звука без пауз" +
    "<br>• убрать шум вокруг" +
    "<br>• если запись с телефона — поднеси ближе или включи погромче" +
    "<br>• и попробуй ещё раз — первый запрос после простоя иногда долгий</div>";
  card.className = "card show";
}

/* Сессия (gen) растёт при каждом новом запуске и отмене. Хвост старого
   запроса видит gen !== myGen и молчит — иначе он мог бы перетереть
   результат новой записи и сбросить busy. */
async function sendBlob(blob) {
  const myGen = ++gen;
  const stale = () => gen !== myGen;
  setState("считаю отпечаток…");
  try {
    const { pcm, sr } = await blobToPcm(blob);
    if (stale()) return;
    setState("сравниваю с базой…");
    const track = await recognizePcm(pcm, sr);
    if (stale()) return;
    const j = describe(track || {});
    setBusy(false);
    setState("готово");
    render(j);
  } catch (e) {
    if (stale()) return;
    setBusy(false);
    setState(String(e.message || e).slice(0, 120), true);
    emptyHint("Не получилось: " + String(e.message || e).slice(0, 120));
  }
}

function stopMic() {
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = 0; }
  if (watchdog) { clearTimeout(watchdog); watchdog = 0; }
  if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  if (hideCleanupFn) { hideCleanupFn(); hideCleanupFn = null; }
  cancelAnimationFrame(rafId);
  try { if (proc) { proc.onaudioprocess = null; proc.disconnect(); } } catch {}
  try { if (stream) stream.getTracks().forEach(t => t.stop()); } catch {}
  try { if (ac) ac.close().catch(() => {}); } catch {}
  proc = null;
  stream = null;
  ac = null;
  analyser = null;
  BAR_EL.forEach(b => b.style.height = "4px");
}

/* Повторный тап во время записи/поиска — отмена. Иначе «зависло» не вылечить. */
function cancelCurrent() {
  cancelled = true;
  gen++;
  if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
  stopMic();
  chunks.length = 0;
  setBusy(false);
  setState("отменил — нажми ещё раз");
}

function micErrorText(e) {
  const name = e && e.name;
  if (name === "NotAllowedError" || name === "SecurityError") {
    return "микрофон запрещён — разреши доступ к микрофону в настройках браузера";
  }
  if (name === "NotFoundError") return "микрофон не найден";
  if (name === "NotReadableError") return "микрофон занят другим приложением";
  return "нет доступа к микрофону: " + String((e && e.message) || e).slice(0, 80);
}

async function start() {
  if (busy) { cancelCurrent(); return; }
  card.className = "card";

  // Внутри Telegram/VK/WhatsApp и прочих встроенных браузеров микрофона обычно нет.
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setState("открой ссылку в Chrome или Safari — во встроенном браузере микрофона нет", true);
    emptyHint("Во встроенном браузере (Telegram, VK, Instagram) микрофон недоступен. Открой ссылку в Chrome или Safari.");
    return;
  }

  const myGen = ++gen;
  cancelled = false;
  mic.classList.add("on");
  bars.classList.add("show");
  setState("слушаю…");
  chunks.length = 0;

  // Ограничение по памяти: огромный файл декодируется целиком и валит вкладку.
  // Он проверяется в обработчике файла; здесь — запись с микрофона.
  try {
    // AudioContext создаём ДО await getUserMedia: на iOS Safari resume() вне
    // пользовательского жеста молча не срабатывает, и запись зависает.
    const AC = window.AudioContext || window.webkitAudioContext;
    ac = new AC({ sampleRate: SAMPLE_RATE });
    if (ac.state === "suspended") ac.resume().catch(() => {});
    const earlyAc = ac;
    let s;
    try {
      s = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: { ideal: false },
          noiseSuppression: { ideal: false },
          autoGainControl: { ideal: false },
        },
      });
    } catch (e) {
      if (e && e.name === "OverconstrainedError") {
        s = await navigator.mediaDevices.getUserMedia({ audio: true });
      } else {
        throw e;
      }
    }
    if (gen !== myGen) {
      // отменили, пока висело разрешение на микрофон
      try { s.getTracks().forEach(t => t.stop()); } catch {}
      try { earlyAc.close().catch(() => {}); } catch {}
      if (ac === earlyAc) ac = null;
      return;
    }
    busy = true;
    stream = s;
    ac = earlyAc;
    if (ac.state === "suspended") await ac.resume().catch(() => {});
    const sr = ac.sampleRate || SAMPLE_RATE;
    const src = ac.createMediaStreamSource(stream);
    analyser = ac.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    animate();

    // Пишем PCM напрямую (ScriptProcessor): без MediaRecorder, opus/mp4 и
    // decodeAudioData — они ломаются на части iPhone и Android WebView.
    proc = ac.createScriptProcessor(4096, 1, 1);
    const zero = ac.createGain();
    zero.gain.value = 0;
    proc.onaudioprocess = (e) => {
      if (cancelled || !busy) return;
      const inp = e.inputBuffer.getChannelData(0);
      const copy = new Float32Array(inp.length);
      copy.set(inp);
      chunks.push(copy);
    };
    src.connect(proc);
    proc.connect(zero);
    zero.connect(ac.destination);

    const total = SECONDS;
    let left = total;
    setState("слушаю… ещё " + left + " с");
    tickTimer = setInterval(() => {
      left -= 1;
      if (left > 0 && busy && !cancelled) setState("слушаю… ещё " + left + " с");
    }, 1000);
    stopTimer = setTimeout(() => finishRecord(sr), total * 1000);
    // Сторож: если onaudioprocess не пришёл вовсе (микрофон отобрали, вкладка
    // уснула) — через 30 с всё равно освобождаем кнопку и пишем что случилось.
    watchdog = setTimeout(() => {
      if (!busy || gen !== myGen) return;
      cancelled = true;
      gen++;
      stopMic();
      setBusy(false);
      setState("запись не получилась — попробуй ещё раз", true);
    }, (total + 17) * 1000);
    // При сворачивании вкладки таймеры режутся — добиваем запись по факту.
    const onHide = () => {
      if (document.visibilityState === "hidden" && busy && !cancelled) finishRecord(sr);
    };
    hideCleanupFn = () => { document.removeEventListener("visibilitychange", onHide); };
    document.addEventListener("visibilitychange", onHide);

    function finishRecord(rate) {
      stopMic();
      if (!busy || cancelled || gen !== myGen) return;
      // склеиваем куски в один Float32Array
      let totalLen = 0;
      for (const c of chunks) totalLen += c.length;
      const pcm = new Float32Array(totalLen);
      let off = 0;
      for (const c of chunks) { pcm.set(c, off); off += c.length; }
      chunks.length = 0;
      if (pcm.length < rate * 1) {
        setBusy(false);
        setState("запись не получилась — попробуй ещё раз", true);
        emptyHint("Запись получилась слишком короткой — поднеси телефон ближе к музыке и нажми ещё раз.");
        return;
      }
      // дальше — отпечаток + запрос; сессия та же (myGen), чтобы отмена работала
      (async () => {
        try {
          setState("считаю отпечаток…");
          const track = await recognizePcm(pcm, rate);
          if (gen !== myGen) return;
          const j = describe(track || {});
          setBusy(false);
          setState("готово");
          render(j);
        } catch (e) {
          if (gen !== myGen) return;
          setBusy(false);
          setState(String(e.message || e).slice(0, 120), true);
          emptyHint("Не получилось: " + String(e.message || e).slice(0, 120));
        }
      })();
    }
  } catch (e) {
    stopMic();
    setBusy(false);
    setState(micErrorText(e), true);
    emptyHint(micErrorText(e));
  }
}

mic.addEventListener("click", start);
// <label for="file"> открывает выбор файла сам, без JS-клика
fileInput.addEventListener("change", async () => {
  const f = fileInput.files && fileInput.files[0];
  if (!f) return;
  if (busy) cancelCurrent(); // выбор файла во время записи — отменяем запись
  if (f.size > 40 * 1024 * 1024) {
    setState("файл слишком большой", true);
    emptyHint("Файл больше 40 МБ — обрежь первые 20–30 секунд или запиши с микрофона.");
    fileInput.value = "";
    return;
  }
  setBusy(true);
  setState("читаю файл…");
  await sendBlob(f);
  fileInput.value = "";
});

// Прогреваем WASM заранее — к моменту нажатия кнопки модуль уже в памяти.
loadWasm().catch(() => {});
