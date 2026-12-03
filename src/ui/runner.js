// Session runner for every section and mode.
//   practice  untimed, adaptive family choice, hints, full feedback after each item
//   drill     real per-item timing, feedback after each item, fixed length
//   mistakes  families due in spaced repetition, feedback after each item
//   exam      exact replica: timing, navigation and scoring from config, review at the end
import { h, mount } from './dom.js';
import { renderVisual } from './visuals/index.js';
import { mcqView } from './kinds/mcq.js';
import { rankView } from './kinds/rank.js';
import { intervalView } from './kinds/interval.js';
import { orderbookView } from './kinds/orderbook.js';
import { orderbookPrompt, MAX_TRADES } from '../sections/ob/lib.js';
import { feedbackBanner, solutionPanel, hintLadder, intervalCoach } from './solution.js';
import { checkItem, practiceSuccess } from '../core/check.js';
import { composeEvent } from '../scenarios/compose.js';
import { clarifyPrizeRule } from '../scenarios/composite/stopping.js';
import { buildPaper, scenarioShare } from '../scenarios/paper.js';
import { modelCatalog } from '../scenarios/composite/catalog.js';
import { scenarioCatalog } from '../scenarios/catalog.js';
import { activePreset } from '../../config/presets.js';
import { debriefPanel } from './pages/coach.js';
import { questionKey, questionSeen } from '../core/questions.js';
import { makeRng } from '../core/rng.js';
import { practiceItem, examItems, examScore, drawItem, FreshQuestionsUnavailable } from '../core/draw.js';
import { srsRecord, srsDue } from '../core/srs.js';
import { makeCountdown, examClockStatus } from '../core/timer.js';
import { SECTIONS } from '../../config/sections.js';
import { SECTION_MODULES } from '../sections/index.js';
import { PRACTICE_MODULES } from '../practice/index.js';
import { readiness, runMeetsTarget } from '../core/readiness.js';
import { lessonForFamily } from '../study/catalog.js';
import { divNotation, prose } from '../core/format.js';
import { setRail, scanSheet, bubbles, tickTo } from './sheet.js';
import { mistakeRow } from '../core/mistakes.js';
import { timingOf } from '../../config/presets.js';
import { PRACTICE_BLOCK_SIZE, DRILL_COUNT, PRACTICE_VERSION } from '../core/practice.js';
import { skillProgress, skillCheckpoint, checkpointLabel, checkpointText, learningStatus, learningEvidence } from './practice-progress.js';
import { BTO_CHECKPOINT_MS, recognitionProgress } from '../core/recognition.js';
import { structureKey, structureStatus, structureOperations } from '../transfer/profile.js';
import { MIXED_EVIDENCE_VERSION } from '../core/mixed-training.js';
import { xpFor } from '../core/progression.js';
import { mixedEvidence } from './mixed-evidence.js';

const VIEWS = { mcq: mcqView, rank: rankView, interval: intervalView, orderbook: orderbookView };
// Sure/unsure buttons. Not the 80-in-8: one tap answers there, so there is no second button to press.
const CALIBRATED = new Set(['bto', 'nl']);
const EXAM_CHECKPOINT_LABEL = {
  qualifying: 'Mastery credit', passed: 'Checkpoint verified', maintained: 'Already verified',
  pace: 'Over mastery pace', help: 'Outside help', interrupted: 'Interrupted',
  skipped: 'Skipped', incorrect: 'Missed', repeat: 'Previously seen',
};

// notation: 'colon' shows ÷ as : (European), the learner's setting.
let promptSeq = 0;
let sessionSeq = 0;
export function itemBody(item, { onChange, preview = true, notation, keys = true, label } = {}) {
  const pid = `prompt-${++promptSeq}`;
  const marketDecision=item.kind==='orderbook' && (activePreset().id==='kickstarter' || item.tradeOrPass);
  const maxTrades=item.tradeLimit ?? (marketDecision?MAX_TRADES:undefined);
  const question=item.kind==='orderbook' ? orderbookPrompt(maxTrades,marketDecision)
    : item.family==='stopped-process' ? clarifyPrizeRule(item.prompt.text) : item.prompt.text;
  const view = VIEWS[item.kind](item, { onChange, allowPass:marketDecision, maxTrades, showPreview: preview, keys, labelledby: pid });
  let visual = null;
  if (item.prompt.visual) {
    try { visual = renderVisual(item.prompt.visual); } catch (e) { visual = h('p', { class: 'muted' }, `Visual unavailable: ${e.message}`); }
  }
  const el = h('div', {}, h('p', { class: 'prompt', id: pid, tabindex: '-1' }, label ? h('span', { class: 'visually-hidden' }, `${label}. `) : null, divNotation(prose(question), notation)), visual, view.el);
  return { el, view };
}
const notationOf = (store) => store?.settings?.().divNotation;
const keysOf = (store) => store?.settings?.().answerKeys !== false;
// Focus the new question (or result) after each swap so keyboard and screen reader users stay in place.
const focusIn = (root, sel) => { const t = root.querySelector(sel); if (t) { if (!t.hasAttribute('tabindex')) t.tabIndex = -1; t.focus({ preventScroll: false }); } };

function familyTitle(section, id) { return section.families.find((f) => f.id === id)?.title || id; }

function timerEl() { return h('span', { class: 'timer', 'aria-live': 'off' }); }
function paintTimer(el, ms) {
  const s = Math.ceil(ms / 1000);
  el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  el.classList.toggle('low', s <= 10);
}

// ---------------------------------------------------------------- feedback modes
export function runFeedbackSession(root, { sectionId, mode, family, count, store, onDone, items: fixedItems, title, setNumber, diagnose = false, onMiss, noHints = false, scope = 'all' }) {
  const section = PRACTICE_MODULES[sectionId];
  const cfg = SECTIONS[sectionId];
  const practice = mode === 'practice';
  const resumable = practice && !fixedItems && setNumber == null;
  const showTimer = () => !practice || store.settings().showPracticeTimer !== false;
  const options = { sectionId, mode, family, count, store, onDone, title, diagnose, onMiss, noHints, scope };
  const saved = resumable ? store.practiceSession?.(sectionId, family || null, scope) : null;
  if (resumable && !saved && store.rawPracticeSession?.(sectionId, family || null, scope)) {
    let nextCleanup = () => {};
    mount(root, h('h1', {}, `${cfg.title}: Practice`), h('section', { class: 'panel' },
      h('h2', {}, 'This saved block could not be restored'),
      h('p', {}, 'Your other saved topics, mixed practice and progress are preserved. Start a new block to replace only this unreadable session.'),
      h('div', { class: 'row' },
        h('button', { class: 'btn', type: 'button', onclick: () => { store.clearPractice(sectionId, family || null, scope); nextCleanup = runFeedbackSession(root, options); } }, 'Start new 10-question block'))));
    return () => nextCleanup();
  }
  const familyPool = saved?.familyPool || (family ? [family] : section.families.filter((f) => scope !== 'covered' || store.coverage(sectionId, f.id).covered).map((f) => f.id));
  if (!family && scope === 'covered' && familyPool.length < 2) {
    mount(root, h('h1', {}, `${cfg.title}: Mixed practice`), h('section', { class: 'panel' },
      h('p', {}, 'Cover at least two skills before a covered-skills mixed batch. Learn a few topics first, or use all skills for a diagnostic.'),
      h('div', { class: 'row' }, h('a', { class: 'btn primary', href: `#/s/${sectionId}` }, 'Learn skills'), h('a', { class: 'btn', href: `#/run/${sectionId}/practice` }, 'Mix all skills'))));
    return () => {};
  }
  const mixedAttempt = !family && !fixedItems && familyPool.length >= 2 && ['practice', 'drill'].includes(mode);
  const focusedFamily = family && section.families.find((f) => f.id === family);
  const focusedDifficulty = focusedFamily ? saved?.difficulty ?? saved?.current?.item?.difficulty ??
    recognitionProgress(store.recognition()[`${sectionId}:${family}`], focusedFamily.levels).target : undefined;
  const standardTime = !(Number(store.settings().extraTime) > 1);
  const seed = saved?.seed ?? `${sectionId}:${mode}:${family || 'mixed'}:${scope}:${Date.now()}:${++sessionSeq}`;
  const rng = makeRng(seed);
  if (saved) rng.setState(saved.rngState);
  const perItemMs = drillMs(cfg);
  const masteryBudget = mixedAttempt && sectionId === 'bto' ? BTO_CHECKPOINT_MS : null;
  // One-tap sections (the 80-in-8): a pace line against the exam's seconds per question, and in
  // drill a tap on an option submits it, as in the exam. Practice keeps Submit, so you can rethink.
  const paceMs = cfg.exam.autoAdvance ? perItemMs() : 0;
  const tapSubmits = cfg.exam.autoAdvance && mode === 'drill';
  const notation = notationOf(store);
  const log = saved?.log || [];
  const xp0 = saved?.xp0 ?? store.xpTotal();
  const lv0 = saved?.lv0 || structuredClone(store.mastery());
  let idx = saved?.index || 0;
  let current = null;
  let cleanup = () => {};
  let followingCleanup = () => {};
  let restoring = false, disposed = false, finished = false;
  let freshSearchStopped = false;
  let freshSearchError = null;
  let pending = saved?.current || null;
  const limit = fixedItems ? fixedItems.length : (saved?.count || count || (mode === 'practice' ? PRACTICE_BLOCK_SIZE : DRILL_COUNT));
  const dueKeys = mode === 'mistakes' ? srsDue(store.srs).filter((k) => k.startsWith(`${sectionId}:`)).map((k) => k.split(':')[1]) : [];

  function elapsed() { return current?.done ? current.ms : current?.pausedMs ?? Math.max(0, performance.now() - current.start); }
  function snapshot() {
    return { version: PRACTICE_VERSION, section: sectionId, family: family || null, scope, familyPool, difficulty: focusedDifficulty, seed, rngState: rng.getState(),
      index: idx, count: limit, log: structuredClone(log), xp0, lv0, savedAt: Date.now(),
      current: { item: current.item, fresh: current.fresh, hints: current.hints, budgetMs: current.budgetMs, interrupted: !!current.interrupted, aided: !!current.aided,
        structureStatus: current.structureStatus,
        elapsedMs: elapsed(), done: !!current.done, response: current.response || null,
        draft: current.body?.view.draftResponse?.() ?? current.body?.view.response() ?? null } };
  }
  function saveActive() {
    if (!resumable || restoring || disposed || finished || !current?.body) return;
    store.savePractice(snapshot());
    if (current.saveNote) current.saveNote.textContent = store.readOnly || store.storageFull
      ? 'Autosave is unavailable in this browser. Export your progress before closing.'
      : 'Saved automatically · Save & exit keeps this question and your progress.';
  }
  function visibility() {
    if ((!resumable && !mixedAttempt) || !current || finished || disposed) return;
    if (document.hidden) { if (resumable && !current.done) current.pausedMs = elapsed(); pause(); }
    else if (current.pausedMs != null) { current.start = performance.now() - current.pausedMs; current.pausedMs = null; }
  }
  function pause() { if ((resumable || mixedAttempt) && current && !current.done) current.interrupted = true; saveActive(); }
  const pagehide = () => pause();
  if (resumable || mixedAttempt) { document.addEventListener('visibilitychange', visibility); window.addEventListener('pagehide', pagehide); }
  function detach() { document.removeEventListener('visibilitychange', visibility); window.removeEventListener('pagehide', pagehide); }

  function nextItem() {
    if (fixedItems) return fixedItems[idx];
    if (mode === 'mistakes') {
      if (!dueKeys.length) return null;
      return drawItem(section, rng, { family: dueKeys[idx % dueKeys.length] });
    }
    const targets = Object.fromEntries(section.families.map((f) => [f.id, recognitionProgress(store.recognition()[`${sectionId}:${f.id}`], f.levels).target]));
    const round = new Set();
    for (const row of log) { if (round.size === familyPool.length) round.clear(); if (familyPool.includes(row.family)) round.add(row.family); }
    const scenario = scenarioCatalog[sectionId]?.id;
    const share = scenarioShare(sectionId,store.settings().numericalMix);
    const compose = mixedAttempt && activePreset().id==='kickstarter' && sectionId!=='bto' && scope==='all' && familyPool.includes(scenario);
    const scenarioTurn=Math.floor((idx+1)*share)>Math.floor(idx*share);
    const sequenceIndex=idx-Math.floor(idx*share);
    const sequenceTurn=sectionId==='nl' && familyPool.includes('linked-sequences') && !scenarioTurn && sequenceIndex%3===1;
    const newFamilies=(modelCatalog[sectionId] || []).map(f=>f.id).filter(id=>familyPool.includes(id));
    const generalPool=familyPool.filter(id=>id!==scenario && !newFamilies.includes(id) && id!=='linked-sequences');
    if (compose && (scenarioTurn || sequenceTurn)) {
      const slotsTaken=Math.floor((idx+1)*share);
      const preferred=sequenceTurn?['linked-sequences']:(!newFamilies.length || (slotsTaken+makeRng('block-mix:'+seed).int(0,4))%5===0)?[scenario]:newFamilies;
      try {
        // The unseen mixed gate requires a viable alternative outside this slot.
        practiceItem(section,rng.fork('alternate:'+idx),store.stats(),{familyPool:generalPool,
          targets,requireFresh:true,excludeKeys:store.recentQuestionKeys(sectionId)});
        return practiceItem(section,rng,store.stats(),{familyPool:preferred,targets,avoidFamilies:[...round],requireFresh:true,
          excludeKeys:store.recentQuestionKeys(sectionId),preferStructures:store.recentStructureKeys(sectionId),spreadStructures:true,shuffleOptions:true});
      } catch (error) { if (!(error instanceof FreshQuestionsUnavailable)) throw error; }
    }
    const selectedPool=compose ? generalPool : familyPool;
    const settings = { family, familyPool:selectedPool, difficulty: focusedDifficulty, targets, avoidFamilies: [...round],
      excludeKeys: store.recentQuestionKeys?.(sectionId) || [], preferStructures: store.recentStructureKeys?.(sectionId) || [], shuffleOptions: true,
      requireFresh: mixedAttempt || !!family, minFreshFamilies: mixedAttempt ? 2 : 1,
      ...(mixedAttempt ? { mixedTraining: store.mixedTraining?.(sectionId), recognition: store.recognition(), spreadStructures: true } : {}) };
    let selected;
    try { selected = practiceItem(section,rng,store.stats(),settings); }
    catch(error) {
      if(!(error instanceof FreshQuestionsUnavailable) || !compose || share===0) throw error;
      selected=practiceItem(section,rng,store.stats(),{...settings,familyPool});
    }
    if (mixedAttempt && sectionId === 'bto' && selected.difficulty >= 3 && rng.chance(.25)) {
      const composed = composeEvent(selected, rng);
      if (!questionSeen(new Set(settings.excludeKeys), composed)) return composed;
    }
    return selected;
  }

  function show() {
    cleanup();
    if (idx >= limit) return summary();
    const resumed = pending; pending = null;
    let item;
    try { item = resumed?.item || nextItem(); }
    catch (error) {
      if (!(error instanceof FreshQuestionsUnavailable)) throw error;
      freshSearchStopped = true; freshSearchError = error; return summary();
    }
    if (!item) return summary();
    const fresh = resumed ? resumed.fresh : setNumber == null && !questionSeen(store.recentQuestionKeys?.(sectionId) || new Set(), item);
    current = { item, start: performance.now() - (resumed?.elapsedMs || 0), hints: resumed?.hints || 0, fresh,
      structureStatus: resumed?.structureStatus || structureStatus(store.recentStructureKeys?.(sectionId), item),
      budgetMs: resumed?.done ? resumed.budgetMs : masteryBudget ?? resumed?.budgetMs ?? perItemMs(item),
      done: false, interrupted: !!resumed?.interrupted || !!resumed && !resumed.done, aided: !!resumed?.aided };
    if (!resumed) store.rememberQuestion?.(item);
    setRail(log.length / limit, `${log.length} of ${limit} questions answered`);
    const submitBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => submit() }, 'Submit');
    const unsureBtn = CALIBRATED.has(sectionId) ? h('button', { class: 'btn ghost', type: 'button', onclick: () => submit({ confidence: 0.6 }) }, 'Submit, not sure') : null;
    const skipBtn = item.kind === 'mcq' ? h('button', { class: 'btn ghost', type: 'button', onclick: () => submit({ skip: true }) }, 'Skip') : null;
    const hints = mode === 'drill' || noHints ? null : hintLadder(item, (n) => { current.hints = n; saveActive(); }, { initialUsed: current.hints });
    const body = itemBody(item, { preview: mode !== 'drill', notation, keys: keysOf(store), label: `Question ${idx + 1} of ${limit}`,
      onChange: () => { if (restoring) return; if (tapSubmits && item.kind === 'mcq') submit(); else saveActive(); } });
    const t = timerEl();
    const paceEl = (paceMs || mixedAttempt) && mode !== 'drill' ? h('span', { class: 'num pace', 'aria-live': 'off', title: 'Training checkpoint budget; not a verified Optiver per-question limit' }) : null;
    const panel = h('div', { class: showTimer() ? 'panel' : 'panel practice-timer-hidden' });
    const timerToggle = practice ? h('button', { class: 'btn small', type: 'button', 'aria-pressed': String(showTimer()), onclick: () => {
      store.setSetting('showPracticeTimer', !showTimer());
      timerToggle.setAttribute('aria-pressed', String(showTimer()));
      panel.classList.toggle('practice-timer-hidden', !showTimer());
    } }, 'Show timer') : null;
    const questionCount = h('span', {}, `${idx + 1} / ${limit}`, mode === 'drill' ? [' · ', t] : null,
      paceEl ? h('span', { class: 'practice-timing' }, ' · ', paceEl) : null);
    // The family name can give the method away (e.g. "cheap bundle: buy it, sell the parts"),
    // so it is shown only after the answer is in, except when the learner chose the family.
    const famLabel = h('span', {}, family || mode === 'learn' ? ` · ${familyTitle(section, item.family)}` : '');
    const head = h('div', { class: 'qhead' },
      h('span', {}, `${title || cfg.title} · ${resumable ? family ? 'Learn a skill' : 'Mixed practice' : modeLabel(mode)}`, famLabel),
      timerToggle ? h('div', { class: 'practice-question-status' }, questionCount, timerToggle) : questionCount);
    const repeatNote = !fresh && setNumber == null ? h('small', { class: 'practice-repeat-note muted',
      title: 'This question is already in your saved exposure history. It counts as revision and cannot earn a fresh cold checkpoint.' }, 'Previously seen · revision') : null;
    const helpBtn = mixedAttempt && mode === 'practice' ? h('button', { class: 'btn ghost', type: 'button', onclick: () => { current.aided = true; helpBtn.textContent = 'Help recorded · learning only'; helpBtn.disabled = true; saveActive(); } }, 'Used outside help') : null;
    const controls = h('div', { class: 'row' }, submitBtn, unsureBtn, skipBtn, hints?.btn, helpBtn,
      h('span', { style: { flex: 1 } }), resumable ? h('a', { class: 'btn ghost', href: `#/s/${sectionId}` }, 'Save & exit') : null,
      h('button', { class: 'btn ghost', type: 'button', onclick: () => summary() }, 'End session'));
    const after = h('div', { 'aria-live': 'polite' });
    const skillSlot = h('div', {});
    const updateLearningStrip = () => mount(levelStrip, h('strong', {}, 'Learning only · help allowed'), h('span', { class: 'small-note' }, `${learningStatus(store.coverage(sectionId, family))} · question difficulty ${item.difficulty}`));
    const progress = h('progress', { class: 'practice-block-progress', max: limit, value: log.length, 'aria-label': 'Questions answered in this block' });
    const progressText = h('span', { class: 'small-note num' }, `${log.length}/${limit} answered`);
    const saveNote = resumable ? h('p', { class: 'small-note muted practice-save-note' }) : null;
    const levelStrip = h('div', { class: 'practice-level-strip' });
    if (resumable && family) {
      updateLearningStrip();
      mount(skillSlot, skillProgress(store, sectionId, family, { budgetMs: current.budgetMs, learning: true, onCoverage: updateLearningStrip }));
    }
    const checkpointRule = !standardTime ? 'Extra-time practice does not earn checkpoints.'
      : masteryBudget ? ['Fresh, correct, unaided answers at training pace', h('span', { class: 'practice-timing' }, ` (${masteryBudget / 1000} seconds)`), ' count towards mastery.']
        : 'Cold, unaided answers within training pace can verify a checkpoint.';
    mount(panel, head,
      h('div', { class: 'practice-block-status' }, progressText, progress), repeatNote,
      levelStrip,
      resumable && !family ? h('p', { class: 'small-note muted' }, `Mixed ${scope === 'covered' ? 'covered' : 'all'} skills · Topic and difficulty stay hidden until submission. `, checkpointRule) : null,
      tapSubmits && item.kind === 'mcq' ? h('p', { class: 'small-note muted' }, 'Tapping an option submits it.') : null,
      body.el, hints?.box, controls, saveNote, after, skillSlot);
    mount(root, h('h1', { class: 'visually-hidden' }, `${title || cfg.title}: ${modeLabel(mode)}`), panel);
    focusIn(root, '.prompt');
    Object.assign(current, { body, after, controls, famLabel, skillSlot, progress, progressText, saveNote, levelStrip });
    if (resumed) {
      restoring = true;
      body.view.setResponse?.(resumed.draft);
      restoring = false;
      if (resumed.done) {
        current.done = true; current.response = resumed.response; current.ms = resumed.elapsedMs;
        body.view.lock(); renderFeedback(checkItem(item, resumed.response), resumed.response);
      }
      if (resumed.aided && helpBtn) { helpBtn.textContent = 'Help recorded · learning only'; helpBtn.disabled = true; }
    }
    if (item.kind === 'interval') body.view.focus?.();

    const onKey = (e) => {
      if (e.repeat || disposed || finished) return;
      if (current.done) { if (e.key === 'Enter' && !e.target.closest?.('a, button, summary, input, select, textarea')) { e.preventDefault(); idx++; show(); } return; }
      body.view.keyHandler?.(e);
      if (e.key === 'Enter' && !e.target.closest?.('button')) { e.preventDefault(); submit(); }
    };
    document.addEventListener('keydown', onKey);
    let raf = 0;
    if (mode === 'drill') {
      const cd = makeCountdown(perItemMs(item));
      const tick = () => { paintTimer(t, cd.remaining()); if (cd.expired()) submit({ timeout: true }); else raf = requestAnimationFrame(tick); };
      tick();
    } else if (paceEl) {
      const tick = () => {
        const ms = elapsed();
        const budget = current.budgetMs;
        paceEl.textContent = `${current.interrupted || current.aided ? 'Learning only · ' : 'Training pace · '}${(ms / 1000).toFixed(1)} s / ${Number((budget / 1000).toFixed(2))} s`;
        paceEl.classList.toggle('over', ms > budget || current.interrupted || current.aided);
        if (!current.done) raf = requestAnimationFrame(tick);
      };
      tick();
    }
    cleanup = () => { document.removeEventListener('keydown', onKey); cancelAnimationFrame(raf); };
    saveActive();
  }

  function submit(opts = {}) {
    if (current.done) return;
    const { item, body } = current;
    let response = opts.skip ? { skip: true } : body.view.response();
    if (!response) {
      if (!opts.timeout) return flash(current.after, { orderbook: 'Tap a price or choose No opportunity if available.', interval: 'Enter a lower and an upper bound first.', rank: 'Put the statements in order first.' }[item.kind] || 'Choose an answer first, or skip.');
      response = { skip: true };
    }
    current.done = true;
    body.view.lock();
    const result = checkItem(item, response);
    const ms = Math.max(0, performance.now() - current.start);
    current.ms = ms; current.response = response;
    const confidence = opts.confidence ?? (CALIBRATED.has(sectionId) && !response.skip ? 0.9 : undefined);
    const correctNoHelp = practiceSuccess(sectionId, result) && current.hints === 0 && !current.aided;
    log.push({ family: item.family, correct: result.correct, score: result.score, hints: current.hints, skipped: !!response.skip, aided:!!current.aided, interrupted:!!current.interrupted, fresh:current.fresh, ms,
      xp: xpFor({ type: 'answer', mode, correct: practiceSuccess(sectionId, { correct: correctNoHelp, score: item.kind === 'interval' ? result.score : undefined }), hints: current.hints, ms }),
      levelBefore: store.mastery()[`${sectionId}:${item.family}`]?.lv || 0,
      recognitionBefore: [...(store.recognition()[`${sectionId}:${item.family}`]?.passed || [])],
      ...(mixedAttempt ? { evidenceVersion: MIXED_EVIDENCE_VERSION, section: sectionId, key: questionKey(item), difficulty: item.difficulty,
        structure: structureKey(item), operations: structureOperations(item), structureStatus: current.structureStatus,
        fresh: current.fresh, aided: !!current.aided, interrupted: !!current.interrupted, budgetMs: current.budgetMs, standardTime } : {}) });
    store.recordAnswer(sectionId, item.family, {
      correct: correctNoHelp, covered: result.correct, ms, confidence: response.skip ? undefined : confidence, difficulty: item.difficulty, score: item.kind === 'interval' ? result.score : undefined,
      hints: current.hints, skipped: !!response.skip, mode, fresh: current.fresh, budgetMs: current.budgetMs,
      mixed: mixedAttempt, key: questionKey(item), aided: !!current.aided,
      uninterrupted: !current.interrupted, standardTime,
      levels: section.families.find((f) => f.id === item.family)?.levels,
      ...(resumable ? { practiceSnapshot: snapshot(), nextSrs: srsRecord(store.srs, `${sectionId}:${item.family}`, correctNoHelp) } : {}),
      miss: !result.correct && !response.skip ? mistakeRow(item, response, { mode, ms: Math.round(ms) }) : undefined,
    });
    if (!resumable) store.srs = srsRecord(store.srs, `${sectionId}:${item.family}`, correctNoHelp);
    renderFeedback(result, response);
  }

  function renderFeedback(result, response) {
    const { item, body, ms } = current;
    body.view.reveal(result, response);
    current.famLabel.textContent = ` · ${familyTitle(section, item.family)}`;
    const banner = feedbackBanner(item, result, response);
    // Study try-it: after a miss, the learner first locates the break ("correct until here")
    // and names the error type; only then does the stepwise solution open.
    const sol = diagnose && !result.correct && item.solution?.steps?.length
      ? diagnosePanel(item, (d) => onMiss?.({ item, response, ...d }), () => solutionPanel(item, { stepwise: true }))
      : solutionPanel(item, { stepwise: !result.correct });
    const pace = paceMs && !response.skip ? h('p', { class: 'small-note num practice-timing' }, `Answered in ${(ms / 1000).toFixed(1)} s · exam pace ${paceMs / 1000} s${ms > paceMs ? ' · slower than the exam allows' : ''}`) : null;
    mount(current.after, banner, pace, sol,
      h('div', { class: 'row', style: { marginTop: '12px' } }, h('button', { class: 'btn primary', type: 'button', onclick: () => { idx++; show(); } }, idx + 1 >= limit ? 'Finish' : 'Next (Enter)'),
        !result.correct && lessonForFamily(sectionId, item.family) ? h('a', { class: 'btn', href: `#/study/lesson/${lessonForFamily(sectionId, item.family)}` }, `Study: ${familyTitle(section, item.family)}`) : null));
    if (item.kind === 'interval') intervalCoach(item, banner.querySelector('.coach-slot'));
    current.progress.value = log.length;
    current.progressText.textContent = `${log.length}/${limit} answered`;
    setRail(log.length / limit, `${log.length} of ${limit} questions answered`);
    if (mode === 'practice' && !fixedItems) {
      const p = skillCheckpoint(store, sectionId, item.family);
      const record = store.recognition()[`${sectionId}:${item.family}`];
      const reason = record?.keys?.at(-1) === questionKey(item) ? record.lastReason : null;
      const notice = !mixedAttempt ? family && log.length === limit
        ? store.coverage(sectionId, family).covered ? 'Learning block complete · 10/10 saved. Your learning tick is recorded; cold mixed checks are the next stage.'
          : 'Block complete and saved. Work through the skipped questions before ticking learning complete.'
        : 'Learning attempt recorded. Focused practice cannot earn mixed checkpoints.'
        : !current.fresh ? 'Previously seen question: revision only; no cold checkpoint credit.'
          : !standardTime ? 'Extra-time practice: no checkpoint credit.'
            : current.aided || current.hints ? 'Help used: learning only; the cold streak resets.'
              : current.interrupted ? 'Paused or resumed before answering: learning only; the cold streak resets.'
                : !practiceSuccess(sectionId, result) ? 'This cold attempt was unsuccessful. The current checkpoint streak resets.'
                  : ms > current.budgetMs ? 'Correct, but over the training pace budget. Practise efficiency and retry in mixed practice.'
                    : reason === 'passed' ? `Generator difficulty ${item.difficulty} verified by three cold, paced successes. ${p.complete ? 'All supported difficulties are verified.' : `Next target: difficulty ${p.target}.`}`
                      : reason === 'maintained' ? `Correct at pace. Difficulty ${item.difficulty} is already verified.`
                        : 'Cold success recorded. Your checkpoint counter is updated below.';
      mount(current.skillSlot, skillProgress(store, sectionId, item.family, { budgetMs: current.budgetMs, notice, learning: !!family, onCoverage: () => mount(current.levelStrip, h('strong', {}, 'Learning only · help allowed'), h('span', { class: 'small-note' }, learningStatus(store.coverage(sectionId, family)))) }));
      if (family) mount(current.levelStrip, h('strong', {}, 'Learning only · help allowed'), h('span', { class: 'small-note' }, learningStatus(store.coverage(sectionId, family))));
      if (mixedAttempt) mount(current.levelStrip, checkpointLabel(p), h('span', { class: 'small-note' }, checkpointText(p)));
    }
    current.after.querySelector('.btn.primary')?.focus({ preventScroll: true });
    current.controls.querySelectorAll('button').forEach((b) => { if (b.textContent !== 'End session') b.disabled = true; });
  }

  function summary() {
    if (finished) return;
    finished = true; detach();
    cleanup();
    const n = log.length;
    const correct = log.filter((x) => x.correct).length;
    const byFam = new Map();
    for (const x of log) { const f = byFam.get(x.family) || { n: 0, c: 0 }; f.n++; f.c += x.correct ? 1 : 0; byFam.set(x.family, f); }
    const weakest = [...byFam.entries()].sort((a, b) => a[1].c / a[1].n - b[1].c / b[1].n)[0];
    const run = { section: sectionId, mode, score: log.reduce((s, x) => s + x.score, 0), max: n,
      items: log, plannedCount: limit, completed: n === limit,
      ...(resumable ? { family: family || null, difficulty: focusedDifficulty, scope, blockId: String(seed) } : {}) };
    if (mode === 'drill' && n) store.recordRun(run);
    if (resumable) store.finishPractice(sectionId, run);
    const nextSkill = resumable && family && store.coverage(sectionId, family).covered
      ? section.families.find((f) => f.id !== family && !store.coverage(sectionId, f.id).covered) : null;
    const coveredCount = section.families.filter((f) => store.coverage(sectionId, f.id).covered).length;
    const suggestMixed = resumable && family && store.coverage(sectionId, family).covered && coveredCount >= 2;
    if (setNumber != null && n === limit) store.recordSet(sectionId, setNumber, { score: Math.round(log.reduce((s, x) => s + x.score, 0) * 100) / 100, max: n, mode: 'practice' });
    const xpGain = log.reduce((sum, r) => sum + (r.xp ?? xpFor({ type: 'answer', mode, correct: practiceSuccess(sectionId, { correct: r.correct && !r.hints && !r.aided, score: sectionId === 'iv' ? r.score : undefined }), hints: r.hints, ms: r.ms })), 0);
    const spentS = Math.round(log.reduce((t, x) => t + x.ms, 0) / 1000);
    const famRows = [...byFam.entries()].map(([f, v]) => {
      const p = skillCheckpoint(store, sectionId, f);
      const marks = bubbles(p.levels.length, p.verified.length, { label: `${p.verified.length} of ${p.levels.length} difficulties verified` });
      return h('li', { class: 'summary-row' },
        h('span', { class: 'summary-fam' }, familyTitle(section, f)),
        h('span', { class: 'num muted' }, `${v.c}/${v.n}`),
        h('span', {}, family ? h('strong', { class: 'learning-complete' }, learningStatus(store.coverage(sectionId, f))) : [marks, checkpointLabel(p)]),
        h('span', { class: 'small-note muted' }, family ? learningEvidence(store.coverage(sectionId, f)) : learningStatus(store.coverage(sectionId, f))));
    });
    setRail(n / limit, n === limit ? 'Session complete' : `Session ended · ${n} of ${limit} answered`);
    mount(root, h('section', { class: `field session-summary${showTimer() ? '' : ' practice-timer-hidden'}` },
      h('h2', { class: 'field-label' }, `${modeLabel(mode)} summary`),
      h('p', { class: 'small-note muted' }, n === limit ? `Block complete · ${n}/${limit} answered` : `Ended early · ${n}/${limit} answered. Submitted answers still count towards skill progress.`),
      freshSearchStopped ? h('p', { class: 'fresh-questions-status', role: 'status' }, family
        ? freshSearchError?.catalogueExhausted
          ? `All ${freshSearchError.catalogueSize} variants in this skill’s configured difficulty-${focusedDifficulty} pool are in your saved history. Your submitted answers are saved. Choose another skill or review your recorded mistakes.`
          : `The search found no unseen question in this skill at difficulty ${focusedDifficulty}. Your submitted answers are saved. More variants may exist; this is a search limit, not a claim that the topic is exhausted.`
        : 'This mixed batch stopped because the search could not find unseen questions in at least two selected skills at their current difficulties. Your answers are saved. Cover another skill or mix all skills.') : null,
      resumable && family && n === limit ? h('p', { class: 'learning-completion-note', role: 'status' },
        store.coverage(sectionId, family).covered ? 'Learning complete and saved to Progress. This skill is covered; cold mixed checks are still to do.'
          : 'Block saved to Progress. Revisit the skipped questions, then mark the skill covered or finish a block without skips.') : null,
      resumable ? h('p', { class: 'next-training-action' }, h('strong', {}, 'Next: '),
        family && freshSearchStopped ? 'Choose another skill or review your mistakes. Learning completion and cold checkpoints are preserved.'
          : !family ? freshSearchStopped ? 'Learn another skill to broaden your mixed pool, or take a timed section using all available skills.' : weakest && weakest[1].c < weakest[1].n ? `Review your misses, repair ${familyTitle(section,weakest[0])}, then start another fresh mixed batch.` : 'Try another fresh mixed batch, or take a timed section for a full-clock check.'
          : suggestMixed ? 'Test your covered skills together in mixed practice. Return here to repair anything you cannot solve independently.'
            : nextSkill ? 'Learn the next skill. Once two skills are covered, test them together in mixed practice.'
              : n < limit ? 'Your partial learning is saved. Complete a fresh block or mark the skill covered once you understand the method.'
                : 'Review any gaps, then test your covered topics in mixed practice. Use Mark covered only if you have worked through the skipped questions.') : null,
      n ? h('div', { class: 'summary-stats' },
        h('span', {}, h('span', { class: 'num big' }, `${correct}/${n}`), ' right'),
        h('span', {}, h('span', { class: 'num big xp-tick' }, '+0'), ' XP'),
        h('span', { class: 'practice-timing' }, h('span', { class: 'num big' }, `${Math.floor(spentS / 60)}:${String(spentS % 60).padStart(2, '0')}`), ' on questions'))
        : h('p', { class: 'muted' }, mode === 'mistakes' ? 'Nothing is due for review in this task right now.' : 'No questions answered.'),
      n ? h('ol', { class: 'summary-list' }, famRows) : null,
      mixedAttempt && n ? mixedEvidence(log) : null,
      h('div', { class: 'row' },
        suggestMixed ? h('a', { class: 'btn primary', href: `#/run/${sectionId}/mixed/covered` }, 'Test in mixed practice') : null,
        nextSkill ? h('a', { class: `btn${suggestMixed ? '' : ' primary'}`, href: `#/run/${sectionId}/practice/${nextSkill.id}` }, `Next skill: ${nextSkill.title}`) : null,
        resumable && !freshSearchStopped ? h('button', { class: `btn${nextSkill || suggestMixed ? '' : ' primary'}`, type: 'button', onclick: () => { followingCleanup = runFeedbackSession(root, options); } }, `Start another ${PRACTICE_BLOCK_SIZE} questions`) : null,
        freshSearchStopped && scope === 'covered' ? h('a', { class: 'btn primary', href: `#/run/${sectionId}/mixed/all` }, 'Mix all skills') : null,
        resumable && family && !suggestMixed ? h('a', { class: 'btn', href: `#/run/${sectionId}/mixed/${coveredCount >= 2 ? 'covered' : 'all'}` }, 'Test in mixed practice') : null,
        resumable && family && n ? h('a', { class: 'btn', href: '#/progress/skills' }, 'View saved progress') : null,
        weakest && weakest[1].c < weakest[1].n && lessonForFamily(sectionId, weakest[0]) ? h('a', { class: 'btn primary', href: `#/study/lesson/${lessonForFamily(sectionId, weakest[0])}` }, `Study: ${familyTitle(section, weakest[0])}`) : null,
        weakest && weakest[1].c < weakest[1].n ? h('a', { class: 'btn', href: `#/s/${sectionId}/learn/${weakest[0]}` }, `Worked examples: ${familyTitle(section, weakest[0])}`) : null,
        h('a', { class: 'btn ghost', href: `#/s/${sectionId}` }, 'Back to the roadmap'))));
    focusIn(root, '.session-summary .field-label');
    const xpEl = root.querySelector('.xp-tick');
    if (xpEl) tickTo(xpEl, xpGain);
    onDone?.({ n, correct, clean: log.filter((x) => x.correct && !x.hints).length, family: fixedItems?.[0]?.family, ms: log.map((x) => Math.round(x.ms)), budgetMs: perItemMs(fixedItems?.[0] || {}) });
  }

  show();
  return () => { pause(); disposed = true; cleanup(); detach(); followingCleanup(); };
}

// "Correct until here": list the solution's moves; the learner clicks the first one they would
// not have written, then names the error type. Slips get a checking habit, not a re-teach.
const ERROR_TYPES = [['slip', 'Slip: I knew it, made a careless error'], ['idea', 'Missing idea: I did not know this step'], ['method', 'Wrong method: I used a different approach'], ['misread', 'Misread the question']];
function diagnosePanel(item, record, solution) {
  const box = h('div', { class: 'panel diagnose' });
  const steps = item.solution.steps;
  const open = (stepIndex) => {
    box.replaceChildren(h('p', {}, stepIndex == null ? 'You would have written every step: the break is in the execution.' : h('span', {}, stepIndex === 0 ? 'The break is at the first step: ' : `Your reasoning was right up to step ${stepIndex}; the break is step ${stepIndex + 1}: `, h('em', {}, steps[stepIndex].say), h('div', { class: 'muted' }, steps[stepIndex].why))),
      h('p', { class: 'small-note' }, 'What kind of error was it?'),
      h('div', { class: 'check-options' }, ERROR_TYPES.map(([type, label]) => h('button', { class: 'btn small', type: 'button', onclick: () => {
        record({ stepIndex, type, belief: stepIndex == null ? 'Execution slip in a method I knew' : steps[stepIndex].say });
        box.replaceChildren(h('p', { class: 'small-note muted' }, type === 'slip' ? 'Slips need a checking habit, not a re-teach: before submitting, estimate the answer and compare.' : type === 'misread' ? 'Underline the deciding words (at least, exactly, without replacement) before you start.' : 'Here is the full solution; the step you marked is the one to re-learn.'), solution());
      } }, label))));
  };
  box.append(h('p', {}, h('strong', {}, 'Find the break. '), 'Click the first step you would NOT have written:'),
    h('ol', { class: 'steps' }, steps.map((st, i) => h('li', {}, h('span', { class: 'n' }, String(i + 1)), h('button', { class: 'linkish step-pick', type: 'button', onclick: () => open(i) }, st.say)))),
    h('button', { class: 'btn small', type: 'button', onclick: () => open(null) }, 'I would have written all of these'));
  return box;
}

function drillMs(cfg) {
  return () => {
    if (cfg.exam.perItemSeconds) return cfg.exam.perItemSeconds * 1000;
    return Math.round((cfg.exam.totalSeconds / cfg.exam.count) * 1000);
  };
}

function modeLabel(m) { return { practice: 'Practice', drill: 'Drill', mistakes: 'Mistakes', exam: 'Exam', learn: 'Fresh test' }[m] || m; }

function flash(el, msg) {
  const note = h('p', { class: 'muted', role: 'status' }, msg);
  el.replaceChildren(note);
  // Stays until the next action replaces it (WCAG 2.2.1: no timed messages).
}

// ---------------------------------------------------------------- exam replica
export function runExam(root, { sectionId, variant, store, seed = Date.now(), onDone, mock = false, items: fixedItems, setNumber }) {
  const section = SECTION_MODULES[sectionId];
  const base = SECTIONS[sectionId];
  const extra = Number(store?.settings?.().extraTime) || 1;
  const exam0 = { ...base.exam, ...(variant || {}) };
  // Extra time (an accessibility setting) stretches the clock; such runs never count toward readiness.
  const exam = extra > 1 ? { ...exam0, totalSeconds: exam0.totalSeconds && exam0.totalSeconds * extra, perItemSeconds: exam0.perItemSeconds && exam0.perItemSeconds * extra } : exam0;
  const priorQuestions = store.recentQuestionKeys?.(sectionId) || new Set();
  let items;
  const drawPaper = sectionId === 'bto' || (activePreset().id === 'kickstarter' && scenarioCatalog[sectionId]) ? buildPaper : examItems;
  try { items = fixedItems || drawPaper(section, { count: exam.count, ramp: sectionId === 'nl', bankRatio: 0.2,
    excludeKeys: priorQuestions, previousStructures:store.recentStructureKeys?.(sectionId) }, seed, store.settings().numericalMix); }
  catch (error) {
    if (!(error instanceof FreshQuestionsUnavailable)) throw error;
    mount(root, h('section', { class: 'panel fresh-questions-status', role: 'status' },
      h('h2', {}, `${base.title}: no fresh paper available`),
      h('p', {}, 'The search could not build a full paper without questions in your saved exposure history. This section has not started and no score has been recorded.'),
      h('p', { class: 'muted' }, 'Use focused learning for revision, or practise unfamiliar problems from another source. For large generators, a bounded search can miss a remaining variant.'),
      h('a', { class: 'btn primary', href: `#/s/${sectionId}` }, 'Back to skills')));
    return () => {};
  }
  const seenInRun = new Set(priorQuestions);
  const repeatCount = items.reduce((n, item) => {
    const key = questionKey(item), repeat = questionSeen(seenInRun, item);
    seenInRun.add(key);
    if (item.composition?.baseKey) seenInRun.add(item.composition.baseKey);
    return n + Number(repeat);
  }, 0);
  const official = !variant && setNumber == null && extra === 1 && repeatCount === 0;
  const checkpointPaper = sectionId === 'bto' && official && !fixedItems && items.length === exam.count;
  const checkpointLevels = checkpointPaper ? new Map(PRACTICE_MODULES.bto.families.map((f) => [f.id, f.levels])) : null;
  const responses = items.map(() => null);
  const obSolved = items.map(() => false);
  const interrupted = new Set(), aided = new Set();
  const shown = new Set();
  let idx = 0;
  let finished = false;
  let raf = 0;
  const total = exam.totalSeconds ? makeCountdown(exam.totalSeconds * 1000) : null;
  let perItem = null;
  let current = null;
  const t = timerEl();
  const itemTimer = exam.totalSeconds && exam.perItemSeconds ? timerEl() : null;
  const timerDisplay = itemTimer ? h('span', { class: 'num' }, 'Total ', t, ' · Question ', itemTimer) : t;
  // autoAdvance (80-in-8): tapping an option is the answer and the next question appears; no Next
  // button and no Enter. allowSkip false removes the Skip button. Both default to the old behaviour.
  const canSkip = exam.allowSkip !== false;
  const notation = notationOf(store);
  const spent = items.map(() => 0); // ms on screen per question, summed over revisits
  const budgetMs = Math.min(exam.perItemSeconds || Infinity,
    exam.totalSeconds ? exam.totalSeconds / items.length : Infinity) * 1000;
  const leave = () => { if (current?.i != null) { spent[current.i] += performance.now() - current.t; current.i = null; } };
  const interrupt = () => { if (current?.i != null) interrupted.add(current.i); };
  const visibility = () => { if (document.hidden) interrupt(); };
  function detach() {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('visibilitychange', visibility);
    window.removeEventListener('pagehide', interrupt);
  }

  function show() {
    if (finished) return;
    leave();
    if (idx >= items.length) return exam.navigation === 'free' ? endScreen() : finish();
    setRail(idx / items.length, `Question ${idx + 1} of ${items.length}`);
    const item = items[idx];
    shown.add(idx);
    store.rememberQuestion?.(item);
    const tap = exam.autoAdvance && item.kind === 'mcq';
    let live = false; // restoring a saved answer must not advance
    const body = itemBody(item, { preview: false, notation, keys: keysOf(store), label: `Question ${idx + 1} of ${items.length}`, onChange: () => {
      if (!live || current?.body !== body || settleExpiry()) return;
      current.draft = body.view.response();
      if (tap) { save(); idx++; show(); }
    } });
    if (responses[idx] && !responses[idx].skip) body.view.setResponse?.(responses[idx]);
    live = true;
    current = { item, body, i: idx, t: performance.now(), draft: responses[idx] && !responses[idx].skip ? responses[idx] : null };
    if (checkpointPaper && document.hidden) interrupt();
    if (exam.perItemSeconds) perItem = makeCountdown(exam.perItemSeconds * 1000);
    const free = exam.navigation === 'free';
    const palette = free ? h('div', { class: 'palette', role: 'navigation', 'aria-label': 'Questions' }, items.map((_, i) => h('button', {
      class: `btn small${i === idx ? ' primary' : ''}${responses[i] && !responses[i].skip ? ' answered' : ''}`, type: 'button',
      onclick: () => { if (settleExpiry()) return; save(); idx = i; show(); },
    }, String(i + 1)))) : null;
    const note = h('div', { class: 'exam-note', role: 'status' },item.kind === 'orderbook' && (item.tradeOrPass || activePreset().id === 'kickstarter') ? 'Submitting No opportunity is final.' : '');
    const helpBtn = checkpointPaper ? h('button', { class: 'btn ghost', type: 'button', onclick: () => {
      if (settleExpiry()) return;
      aided.add(idx);
      helpBtn.disabled = true;
      helpBtn.textContent = 'Help recorded';
    } }, 'Used outside help') : null;
    const controls = h('div', { class: 'row' },
      free && idx > 0 ? h('button', { class: 'btn', type: 'button', onclick: () => { if (settleExpiry()) return; save(); idx--; show(); } }, 'Previous') : null,
      item.kind === 'orderbook'
        ? h('button', { class: 'btn primary', type: 'button', onclick: () => submitBoard(note) }, 'Submit position')
        : tap ? null : h('button', { class: 'btn primary', type: 'button', onclick: () => { if (settleExpiry()) return; save(); idx++; show(); } }, 'Next'),
      (item.kind === 'mcq' || item.kind === 'orderbook') && canSkip ? h('button', { class: 'btn', type: 'button', onclick: () => { if (settleExpiry()) return; if (!free || !responses[idx]) responses[idx] = { skip: true }; idx++; show(); } }, free ? 'Skip for now' : 'Skip') : null,
      helpBtn,
      h('span', { style: { flex: 1 } }),
      h('button', { class: 'btn', type: 'button', onclick: () => { if (settleExpiry()) return; if (confirm('Finish the exam now? Unanswered questions score 0.') && !settleExpiry()) { save(); finish('manual'); } } }, 'Finish exam'));
    mount(root, h('h1', { class: 'visually-hidden' }, `${base.title}: exam`), h('div', { class: 'panel exam' },
      h('div', { class: 'qhead' }, h('span', {}, `${base.title} · Exam${mock ? ' (mock)' : ''} · Question ${idx + 1} of ${items.length}`), timerDisplay),
      palette, body.el, note, controls));
    focusIn(root, '.prompt');
  }

  // Free navigation (NumberLogic): before finishing, show which questions are still open.
  function endScreen() {
    current = null;
    const open = items.map((_, i) => i).filter((i) => !responses[i] || responses[i].skip);
    mount(root, h('div', { class: 'panel exam' },
      h('div', { class: 'qhead' }, h('span', {}, `${base.title} · Exam · end of questions`), timerDisplay),
      h('p', {}, open.length ? `${open.length} question(s) skipped or unanswered. Go back to any of them, or finish.` : 'Every question has an answer.'),
      h('div', { class: 'palette' }, open.map((i) => h('button', { class: 'btn small', type: 'button', onclick: () => { if (settleExpiry()) return; idx = i; show(); } }, String(i + 1)))),
      h('div', { class: 'row', style: { marginTop: '12px' } }, h('button', { class: 'btn primary', type: 'button', onclick: () => { if (!settleExpiry()) finish('manual'); } }, 'Finish exam'))));
  }

  function save(acceptDisplayed = true) {
    if (!current) return;
    const r = current.draft ?? (acceptDisplayed ? current.body.view.response() : null);
    if (current.item.kind === 'orderbook') return; // boards are scored by submission
    if (r) responses[idx] = r;
    else if (!responses[idx]) responses[idx] = { skip: true };
  }

  function submitBoard(note) {
    if (settleExpiry()) return;
    const r = current.body.view.response();
    if (!r) { note.textContent = 'Tap a price or choose No opportunity if available.'; return; }
    const res = checkItem(current.item, r);
    responses[idx] = r;
    if (res.correct || r.pass) { obSolved[idx] = res.correct; idx++; show(); return; }
    const pen = exam.wrongSubmitPenaltySeconds || 5;
    total?.penalize(pen * 1000);
    note.textContent = `Not a flat, profitable position. −${pen} s. Adjust and resubmit, or skip.`;
  }

  function settleExpiry() {
    if (finished) return true;
    const expired = examClockStatus(total, perItem).expired;
    if (!expired) return false;
    save(false); // only a response entered while both clocks were running
    if (expired === 'total') {
      const live = document.getElementById('live');
      if (live) live.textContent = 'Time is up. Your exam is finished.';
      finish('time');
    } else { idx++; show(); }
    return true;
  }

  function tick() {
    if (finished) return;
    const clock = examClockStatus(total, perItem);
    paintTimer(t, total ? total.remaining() : clock.remaining);
    if (itemTimer) paintTimer(itemTimer, perItem?.remaining() || 0);
    settleExpiry();
    if (!finished) raf = requestAnimationFrame(tick);
  }

  const onKey = (e) => {
    if (!current || finished || settleExpiry()) return;
    const tap = exam.autoAdvance && current.item.kind === 'mcq';
    if (tap && e.repeat) return; // a held key must not answer a run of questions
    current.body.view.keyHandler?.(e);
    // With one-tap answering, Enter would only skip (no answer chosen yet), so it does nothing.
    if (e.key === 'Enter' && !tap && !e.target.closest?.('button') && current.item.kind !== 'orderbook') { e.preventDefault(); save(); idx++; show(); }
  };
  document.addEventListener('keydown', onKey);
  if (checkpointPaper) {
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', interrupt);
  }

  function finish(reason = 'complete') {
    if (finished) return;
    finished = true;
    leave();
    cancelAnimationFrame(raf);
    detach();
    const results = items.map((it, i) => {
      if (it.kind === 'orderbook') return obSolved[i] ? { correct: true, score: 1 } : { correct: false, score: 0, skipped: !responses[i] || !!responses[i].skip };
      return checkItem(it, responses[i] || { skip: true });
    });
    const { score, max } = examScore(sectionId, results.map((r) => r.score));
    items.forEach((it, i) => {
      if (responses[i] && !responses[i].skip) {
        store.recordAnswer(sectionId, it.family, {
          correct: results[i].correct, ms: Math.round(spent[i]), difficulty: it.difficulty, score: it.kind === 'interval' ? results[i].score : undefined,
          mode: 'exam', fresh: setNumber == null && repeatCount === 0, budgetMs,
          miss: !results[i].correct && it.kind !== 'orderbook' ? mistakeRow(it, responses[i], { mode: 'exam', ms: Math.round(spent[i]) }) : undefined,
        });
        store.srs = srsRecord(store.srs, `${sectionId}:${it.family}`, practiceSuccess(sectionId, results[i]));
      }
    });
    const completePaper = reason !== 'manual' || shown.size === items.length;
    const itemDetails = items.map((it,i) => {
      const r = results[i], response = responses[i];
      let outcome = r.correct ? 'right' : 'wrong';
      if (!shown.has(i)) outcome = 'unreached';
      else if (r.skipped) outcome = 'skipped';
      else if (it.kind === 'interval') {
        if (r.correct && !practiceSuccess('iv',r)) outcome = 'wide';
        else if (!r.correct && response?.lower > 0 && response.upper >= response.lower)
          outcome = it.truth > response.upper ? 'above' : 'below';
      }
      return { family:it.family, score:r.score, ...(sectionId === 'bto' ? { difficulty: it.difficulty } : {}),
        ...(it.kind==='interval' && response?.lower>0 && response.upper>=response.lower ? {widthRatio:response.upper/response.lower} : {}),
        ms:Math.round(spent[i]), outcome };
    });
    const run = { section: sectionId, mode: 'exam', mock, completePaper, finishReason:reason, ...(drawPaper===buildPaper && !fixedItems ? {generatorEdition:'2.0',...(sectionId==='nl'?{numericalMix:store.settings().numericalMix || 'balanced'}:{})} : {}), repeatCount, freshnessChecked: true, variant: variant?.label || null, score, max, timing: timingOf(exam), perfect: results.every((r) => r.correct), targetMet: runMeetsTarget({ score, max }, base.target), items: itemDetails };
    const checkpointAttempts = checkpointPaper && completePaper ? items.map((it, i) => {
      if (!shown.has(i)) return null;
      return { key: questionKey(it), difficulty: it.difficulty, levels: checkpointLevels.get(it.family),
        correct: results[i].correct, skipped: results[i].skipped, ms: spent[i],
        uninterrupted: !interrupted.has(i), aided: aided.has(i) };
    }) : undefined;
    // Only fresh full-length replicas count toward readiness; numbered sets and
    // short variants are practice (a set can be memorised on a second attempt).
    let savedRun = run;
    if (setNumber != null) store.recordSet(sectionId, setNumber, { score, max, mode: 'timed' });
    else if (official) savedRun = store.recordRun(run, { checkpointAttempts });
    else store.recordRun({ ...run, mode: 'exam-variant' });
    review(results, score, max, official, savedRun);
    onDone?.({ score, max, repeatCount, completePaper });
  }

  function review(results, score, max, official, run) {
    const target = base.target;
    const meets = runMeetsTarget({ score, max }, target);
    const separateDays = activePreset().id === 'kickstarter';
    const ready = readiness(store.runs(sectionId, 'exam'), target, 3, base.exam, separateDays);
    const rows = items.map((it, i) => {
      const detail = h('tr', { hidden: true }, h('td', { colspan: 5 }, h('div', { class: 'review-item' }, itemBody(it, { preview: false, notation }).el, feedbackBanner(it, results[i], responses[i] || { skip: true }), solutionPanel(it, { stepwise: false }))));
      const toggle = h('button', { class: 'linkish', type: 'button', 'aria-label': `Solution, question ${i + 1}`, 'aria-expanded': 'false', onclick: () => { detail.hidden = !detail.hidden; if (!detail.hidden && !shown.has(i)) { store.rememberQuestion?.(it); shown.add(i); } toggle.textContent = detail.hidden ? 'Solution' : 'Hide'; toggle.setAttribute('aria-expanded', String(!detail.hidden)); } }, 'Solution');
      const r = results[i];
      const entry = run.items[i];
      const checkpointLabel = EXAM_CHECKPOINT_LABEL[entry.checkpoint];
      return [h('tr', { 'data-grade': r.skipped ? 'skip' : r.correct || r.score > 0 ? 'right' : 'wrong' },
        h('td', { class: 'num' }, String(i + 1)),
        h('td', {}, familyTitle(PRACTICE_MODULES[sectionId], it.family), checkpointPaper && shown.has(i)
          ? h('div', { class: 'small-note muted' }, `Difficulty ${it.difficulty} · ${(entry.ms / 1000).toFixed(1)} s`, checkpointLabel ? ` · ${checkpointLabel}` : '') : null),
        h('td', {}, r.skipped ? h('span', { class: 'badge' }, canSkip ? 'Skipped' : 'Not answered') : r.correct || r.score > 0 ? h('span', { class: 'badge ok' }, it.kind === 'interval' ? r.score.toFixed(2) : 'Right') : h('span', { class: 'badge no' }, 'Wrong')),
        h('td', { class: 'num', style: { textAlign: 'right' } }, it.kind === 'interval' ? r.score.toFixed(2) : String(r.score)),
        h('td', { style: { textAlign: 'right' } }, toggle)), detail];
    });
    const iv = sectionId === 'iv';
    const scoreBox = h('div', { class: 'score-box score-print is-pending', tabindex: '-1', 'aria-label': `Score: ${iv ? `${score.toFixed(2)} of ${max}, mean ${(score / max).toFixed(2)}` : `${score} of ${max}`}` },
      h('span', { class: 'score-label', 'aria-hidden': 'true' }, iv ? 'TOTAL' : 'NET SCORE'),
      h('span', { class: 'score-value', 'aria-hidden': 'true' }, iv ? score.toFixed(2) : String(score)),
      h('span', { class: 'score-of', 'aria-hidden': 'true' }, iv ? `of ${max} · mean ${(score / max).toFixed(2)}` : `of ${max}`));
    const sheet = h('div', { class: 'panel exam-review' },
      // Title and target lines on the left; the score box spans them in the corner.
      h('div', { class: 'review-head' }, h('div', { class: 'review-title' },
        h('h1', {}, `${base.title}: result`),
        h('p', {}, h('span', { class: `badge ${meets ? 'ok' : 'no'}` }, meets ? 'Target met' : 'Below target'), ` Target: ${target.label}.`),
        setNumber != null ? h('p', { class: 'muted' }, `Set ${setNumber} is fixed practice: it does not count toward the fresh-exam target.`) : repeatCount ? h('p', { class: 'muted' }, `${repeatCount} repeated question(s): this run is review practice and does not count toward the fresh-exam target.`) : official && !run.completePaper ? h('p', {class:'muted'}, 'Ended early. This result is saved for review and is excluded from your timed baseline and streak.') : official ? h('p', { class: 'muted' }, separateDays ? 'Timed target met on '+ready.streak+' of 3 separate practice days. Today counts once.' : ready.ready ? 'Practice target met on the last three eligible exams.' : `Practice target streak ${ready.streak} of ${ready.needed}. Three fresh exams under these clocks are required.`) : h('p', { class: 'muted' }, 'Modified or extra-time practice: only fresh, full-length exams under the current clocks count toward the practice target.')),
        scoreBox),
      sectionId === 'bto' || (activePreset().id === 'kickstarter' && sectionId !== 'mm') ? debriefPanel(sectionId, run,store) : null,
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, '#'), h('th', {}, 'Family'), h('th', {}, 'Result'), h('th', { style: { textAlign: 'right' } }, 'Points'), h('th', {}, h('span', { class: 'visually-hidden' }, 'Solution')))), h('tbody', {}, rows.flat())),
      h('div', { class: 'row', style: { marginTop: '16px' } },
        h('a', { class: 'btn primary', href: setNumber != null ? `#/s/${sectionId}/sets` : `#/s/${sectionId}` }, setNumber != null ? 'Back to sets' : 'Back to section'),
        h('a', { class: 'btn', href: `#/run/${sectionId}/mistakes` }, 'Review mistakes')));
    mount(root, sheet);
    setRail(1, 'Exam finished');
    // Submit is a scan: the line sweeps the sheet, grading each row as it passes, then the score prints.
    scanSheet(sheet, [...sheet.querySelectorAll('tr[data-grade]')]).then(() => { sheet.querySelector('.score-print')?.classList.remove('is-pending'); focusIn(sheet, '.score-print'); });
  }

  // Start screen: the rules before the clock runs (WCAG 3.2.2, 2.2.1). The mock has its own.
  function begin() { total?.restart?.(); show(); raf = requestAnimationFrame(tick); }
  if (mock) begin();
  else {
    const tapAll = exam.autoAdvance && items.every((it) => it.kind === 'mcq');
    const maxChoices = Math.max(0, ...items.map((it) => it.kind === 'mcq' ? it.options.length : 0));
    const time = [exam.totalSeconds ? `${Math.round(exam.totalSeconds / 60 * 10) / 10} minutes overall` : null,
      exam.perItemSeconds ? `${exam.perItemSeconds} seconds per question` : null].filter(Boolean).join('; ');
    mount(root, h('section', { class: 'field exam-start' },
      h('h1', { tabindex: '-1' }, `${base.title}: timed practice`),
      h('ul', { class: 'steps-plain' },
        h('li', {}, time, extra > 1 ? ` (with your extra time ×${extra}; this run will not count toward the practice target)` : '', '.'),
        tapAll ? h('li', {}, 'Tapping an option is your answer, and the next question appears. There is no going back.') : null,
        !canSkip ? h('li', {}, 'You cannot skip. A wrong answer costs a point.') : null,
        keysOf(store) && maxChoices ? h('li', {}, `Keys 1 to ${maxChoices} (or A to ${String.fromCharCode(64 + maxChoices)}) pick an option.`) : null),
      h('p', { class: 'muted small-note' }, 'This practice uses the configured clocks. Counts and scoring are practice assumptions; follow your assessment instructions. For untimed questions, use ', h('a', { href: `#/run/${sectionId}/practice` }, 'Practice'), '.'),
      checkpointPaper ? h('p', { class: 'small-note' }, `Complete the run to record mastery evidence. Fresh, correct, unaided submissions within ${BTO_CHECKPOINT_MS / 1000} seconds count towards the same checkpoints as mixed practice.`) : null,
      h('div', { class: 'row' }, h('button', { class: 'btn primary', type: 'button', onclick: begin }, 'Start the clock'))));
    focusIn(root, 'h1');
  }
  return () => { finished = true; cancelAnimationFrame(raf); detach(); };
}
