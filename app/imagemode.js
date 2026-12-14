// Image mode: frame a still and generate images from it.
// The timeline folds into one dock under the frame: the camera (lens, f-stop, roll, aspect, thirds grid, Match
// shot, Capture) and a scrub bar for the video; the prompt with Generate is in the chat, and the takes under it. A take opens in the frame with a wipe against the blockout.
// The still is the free camera, seen through a frame at the image's aspect; image mode keeps its own pose
// (doc.image.camera) apart from video's free view. Generate renders the frame, opens the takes and sends one
// request to the agent, which runs the image model (blockout-render skill) and fills each take with
// `canvas take <id> --file`. Takes live in <scene folder>/images/ (core/takes.js), outside undo.

import { h, button, segmented, number, affix, icon, toast } from './ui/kit.js';
import { store } from './store.js';
import { IMAGE_ASPECTS, IMAGE_MODELS, IMAGE_SIZES, imageOf, aspectOf, normStill, shotList } from '/core/doc.js';
import { sampleCamera, lensToFov, fovToLens, FSTOP } from '/core/curves.js';
import { RENDER_REQUEST } from './prompt.js';

// What the agent gets in front of the user's prompt (bin/canvas.mjs adds the take ids and the next steps).
export const IMAGE_REQUEST = 'Generate images with ComfyUI (blockout-render skill, image mode). ';
const IN = 420, OUT = 340;                    // the switch, in and out (docs/DESIGN.md: the one exception to 160 ms)
const EASE = 'cubic-bezier(0.2, 0, 0, 1)';    // --cc-ease
const REF_MAX = 4; // images in the prompt: the first one sets the layout
const PROMPT_KEY = 'cc-image-prompt', VIDEO_KEY = 'cc-video-pose', WIPE_KEY = 'cc-take-view';
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const ago = (at) => {
  const s = Math.max(0, (Date.now() - at) / 1000);
  return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : new Date(at).toLocaleDateString();
};
const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
const takeNo = (t) => +(/^take-(\d+)$/.exec(t.id)?.[1] || 0) || t.id;

export function mountImageMode({ viewport, beside, compare, chat }) {
  const isImage = () => store.state.mode === 'image';
  const settings = () => imageOf(store.doc || {});
  const setImage = (patch, amend = false) => store.op({ op: 'image', ...patch }, 'image settings', { amend }).catch(() => {});

  // ---------- the switch: icons in the timeline bar, labelled in the dock ----------
  const MODES = (labels) => [
    { value: 'video', icon: 'film', label: labels ? 'Video' : undefined, title: 'Video mode: the timeline (I)' },
    { value: 'image', icon: 'image', label: labels ? 'Image' : undefined, title: 'Image mode: frame a still and generate images (I)' },
  ];
  const barSeg = segmented({ options: MODES(false), value: store.state.mode, onChange: (v) => setMode(v) });
  barSeg.classList.add('mode-seg');
  const dockSeg = segmented({ options: MODES(true), value: store.state.mode, onChange: (v) => setMode(v) });
  dockSeg.classList.add('mode-seg');

  // ---------- camera: the same fields as the timeline bar, on the still camera ----------
  const lensNum = number({ step: 1, min: 8, max: 300, precision: 0, width: 34, title: 'Lens (mm, full-frame equivalent). Ctrl/⌘ + scroll changes it too',
    onInput: (v) => viewport.setFreeFov(lensToFov(v)), onChange: (v) => { viewport.setFreeFov(+lensToFov(v).toFixed(3)); keepStill(); } });
  const lensField = affix(lensNum, 'mm');
  const fstopNum = number({ step: 0.1, min: FSTOP.min, max: FSTOP.max, precision: 1, empty: 'off', emptyFrom: 8, width: 30,
    title: 'Depth of field: the f-stop. Lower blurs more; empty is off. Focus is on the aim point (click to focus). Shift + scroll changes it',
    onInput: (v) => { viewport.freeFstop = v; }, onChange: (v) => { viewport.freeFstop = v; keepStill(); } });
  const fstopField = h('label.cc-affix.tl-fstop', {}, h('span.cc-affix__unit', {}, 'f/'), fstopNum);
  const rollNum = number({ step: 1, min: -180, max: 180, precision: 0, width: 30, title: 'Roll (Dutch tilt), degrees. Z / X roll by hand',
    onInput: (v) => viewport.setRoll(v), onChange: (v) => { viewport.setRoll(v); keepStill(); } });
  const rollField = affix(rollNum, '°');
  function syncCamera() {
    lensNum.set(Math.round(fovToLens(viewport.freeCam.fov)));
    fstopNum.set(viewport.freeFstop ?? null);
    rollNum.set(Math.round(viewport.freeRoll || 0));
  }

  // aspect, thirds grid, Match shot
  const aspectLabel = h('span.cc-mono');
  const aspectBtn = h('button.cc-field.imgd-aspect', { type: 'button', title: 'Aspect ratio of the image', onClick: () => toggleMenu(aspectMenu, aspectBtn) }, aspectGlyph('16:9'), aspectLabel, icon('chevronDown'));
  const gridBtn = button({ icon: 'thirds', kind: 'ghost', title: 'Thirds grid over the frame (not in the image)', onClick: () => setImage({ grid: !settings().grid }) });
  const matchLabel = h('span.cc-btn__label');
  const matchBtn = h('button.cc-btn.cc-btn--ghost.imgd-match', { type: 'button', onClick: () => matchShot() }, icon('camera'), matchLabel);
  // one button takes the frame as it is and puts it in the image prompt, where it sets the layout
  const captureBtn = button({ icon: 'shutter', label: 'Capture', kind: 'primary', title: 'Capture the frame into the image prompt, as the layout (C). Again swaps in the new frame', onClick: () => capture() });
  captureBtn.classList.add('imgd-capture');
  // a split button: its chevron offers to download the frame (or the capture in the prompt) as a PNG
  const captureMore = h('button.cc-btn.cc-btn--primary.imgd-capture-more', { type: 'button', title: 'More capture options', 'aria-label': 'More capture options', 'aria-haspopup': 'menu', onClick: () => toggleMenu(captureMenu, captureSplit) }, icon('chevronDown'));
  const captureSplit = h('span.imgd-capture-split', {}, captureBtn, captureMore);
  const camRow = h('div.imgd-row.imgd-cam', {}, dockSeg, h('span.cc-divider'), lensField, fstopField, rollField, h('span.cc-divider'), aspectBtn, gridBtn, matchBtn, h('span.cc-spacer'), captureSplit);

  // ---------- scrub the video: the shots end to end, as the export plays them ----------
  // Dragging moves the playhead and puts the camera where the shot camera is at that moment, as in the shot
  // view. Let go and the camera is free again, from there.
  // the timeline's language, small: a ruler in seconds, the shots as quiet bars with their keys as ticks (the
  // active one tinted), and the accent playhead with its flag. Hover shows where a click would land.
  const scrubRuler = h('div.imgd-scrub-ruler');
  const scrubSegs = h('div.imgd-scrub-segs');
  const scrubHover = h('div.imgd-scrub-hover', { hidden: true });
  const scrubTime = h('span.imgd-scrub-time.cc-mono');
  const scrubHead = h('div.imgd-scrub-head', {}, scrubTime);
  const scrubTrack = h('div.imgd-scrub-track', { tabindex: 0, role: 'slider', 'aria-label': 'Scrub the video', 'aria-valuemin': 0, title: 'Drag to scrub the video: the camera follows the shot camera. Let go to move it freely' }, scrubRuler, scrubSegs, scrubHover, scrubHead);
  const scrubRow = h('div.imgd-row.imgd-scrub', {}, scrubTrack);
  const seq = () => { let at = 0; return shotList(store.doc || {}).map((x, i) => { const d = x.timeline.duration, o = { ...x, i, at, d }; at += d; return o; }); };
  const seqTotal = (q) => q.reduce((n, x) => n + x.d, 0) || 1;
  const pct = (v) => `${(v * 100).toFixed(3)}%`;
  function paintScrub() {
    if (!store.doc) return;
    const q = seq(), T = seqTotal(q), cur = q.find((x) => x.active) || q[0];
    const g = (cur ? cur.at : 0) + Math.min(store.state.time, cur?.d ?? 0);
    const W = scrubTrack.clientWidth || 600;
    const key = `${W}|${cur?.id}|` + q.map((x) => `${x.id}:${x.d}:${x.name}:${x.timeline.keys.map((k) => k.t).join('/')}`).join(',');
    if (scrubTrack.dataset.key !== key) {
      scrubTrack.dataset.key = key;
      // second labels about 56 px apart at least
      const step = [0.5, 1, 2, 5, 10, 15, 30, 60].find((st) => (st / T) * W >= 56) || 60;
      const ticks = [];
      for (let t = 0; t <= T - (28 / W) * T; t += step) ticks.push(h('span.imgd-scrub-tick', { style: { left: pct(t / T) } }, h('span', {}, `${+t.toFixed(1)}s`)));
      scrubRuler.replaceChildren(...ticks);
      scrubSegs.replaceChildren(...q.map((x) => h(`span.imgd-scrub-seg${x.active ? '.is-active' : ''}`, { style: { left: pct(x.at / T), width: x.i < q.length - 1 ? `calc(${pct(x.d / T)} - 2px)` : pct(x.d / T) } },
        ...x.timeline.keys.map((k) => h('i', { style: { left: pct(k.t / (x.d || 1)) } })),
        q.length > 1 ? h('span.imgd-scrub-name', {}, x.name || `Shot ${x.i + 1}`) : null)));
    }
    scrubHead.style.left = pct(Math.max(0, Math.min(1, g / T)));
    scrubTime.textContent = `${store.state.time.toFixed(2)}s`;
    const label = `${q.length > 1 ? `${cur?.name || `Shot ${(cur?.i ?? 0) + 1}`} · ` : ''}${store.state.time.toFixed(2)}s`;
    scrubTrack.setAttribute('aria-valuemax', T.toFixed(2));
    scrubTrack.setAttribute('aria-valuenow', g.toFixed(2));
    scrubTrack.setAttribute('aria-valuetext', label);
  }
  new ResizeObserver(() => paintScrub()).observe(scrubTrack);
  scrubTrack.addEventListener('pointermove', (e) => {
    if (scrubTrack.hasPointerCapture(e.pointerId)) { scrubHover.hidden = true; return; }
    const r = scrubTrack.getBoundingClientRect();
    scrubHover.hidden = false; scrubHover.style.left = `${Math.max(0, Math.min(r.width, e.clientX - r.left))}px`;
  });
  scrubTrack.addEventListener('pointerleave', () => { scrubHover.hidden = true; });
  // put the playhead at g seconds into the video: switch shot if needed, and the camera to that shot's camera
  let scrubSwitch = null, scrubPending = null;
  function scrubTo(g) {
    const q = seq(); if (!q.length) return;
    const T = seqTotal(q); g = Math.max(0, Math.min(T, g));
    const x = q.find((y) => g < y.at + y.d) || q[q.length - 1];
    const F = x.timeline.fps || 24, t = Math.round(Math.min(x.d, g - x.at) * F) / F;
    const s = sampleCamera(x.timeline, t);
    if (s) viewport.glideTo({ position: s.position, target: s.target, fov: s.fov, roll: s.roll || 0, fstop: s.fstop || null }, 0);
    if (x.active) { store.set({ time: t, playing: false }); return; }
    if (scrubSwitch) { scrubPending = g; return; } // crossing a cut: catch up once the switch lands
    store.set({ playing: false, key: null });
    scrubSwitch = store.op({ op: 'shot.use', id: x.id }, 'switch shot', { amend: true }).catch(() => null)
      .then(() => store.set({ camDirty: false, time: t }))
      .finally(() => { scrubSwitch = null; const p = scrubPending; scrubPending = null; if (p != null) scrubTo(p); });
  }
  const gAt = (e) => { const r = scrubTrack.getBoundingClientRect(); return ((e.clientX - r.left) / r.width) * seqTotal(seq()); };
  scrubTrack.addEventListener('pointerdown', (e) => {
    if (e.button) return;
    e.preventDefault();
    scrubTrack.setPointerCapture(e.pointerId); scrubTrack.classList.add('is-scrubbing'); scrubHover.hidden = true;
    scrubTo(gAt(e));
  });
  scrubTrack.addEventListener('pointermove', (e) => { if (scrubTrack.hasPointerCapture(e.pointerId)) scrubTo(gAt(e)); });
  const scrubEnd = (e) => { if (!scrubTrack.hasPointerCapture(e.pointerId)) return; scrubTrack.releasePointerCapture(e.pointerId); scrubTrack.classList.remove('is-scrubbing'); keepStill(); };
  scrubTrack.addEventListener('pointerup', scrubEnd);
  scrubTrack.addEventListener('pointercancel', scrubEnd);
  scrubTrack.addEventListener('keydown', (e) => {
    const q = seq(), cur = q.find((x) => x.active); if (!cur) return;
    const g = cur.at + store.state.time, F = cur.timeline.fps || 24, step = e.shiftKey ? 1 : 1 / F;
    const to = { ArrowLeft: g - step, ArrowRight: g + step, Home: 0, End: seqTotal(q) }[e.key];
    if (to == null) return;
    e.preventDefault(); e.stopPropagation(); scrubTo(to); keepStill();
  });


  // ---------- prompt ----------
  const refsEl = h('span.imgc-refs');
  const refInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp', multiple: true, hidden: true });
  const addRefBtn = h('button.cc-btn.cc-btn--ghost.imgc-add', { type: 'button', title: `Upload an image (up to ${REF_MAX}): a face, a place, a look` }, icon('plus'), h('span', {}, 'Photo'));
  const input = h('textarea.chat-input.imgc-input', { rows: 1, placeholder: 'Describe the image: the look, the light, who is in it…', spellcheck: true, 'aria-label': 'Image prompt' });
  const modelLabel = h('span.cc-btn__label');
  const modelBtn = h('button.cc-btn.imgc-chip', { type: 'button', title: 'Image model and size', onClick: () => toggleMenu(modelMenu, modelBtn) }, modelLabel, icon('chevronDown'));
  const countLabel = h('span.cc-mono');
  const countBtn = h('button.cc-btn.imgc-chip', { type: 'button', title: 'Takes per Generate. Each take costs credits', onClick: () => toggleMenu(countMenu, countBtn) }, countLabel, icon('chevronDown'));
  const genLabel = h('span.cc-btn__label', {}, 'Generate');
  const genBtn = h('button.cc-btn.cc-btn--primary.imgc-go', { type: 'button', onClick: () => generate() }, icon('aperture'), genLabel, h('span.imgc-enter', {}, '⏎'));
  // the image prompt lives in the chat panel, in place of the chat input while the composer is on Image
  // (prompt.js: Chat | Image switch). The frame and the references sit on top, settings and Generate below.
  const composer = h('div.imgc', {},
    h('div.imgc-refs-row', {}, refsEl, addRefBtn, h('span.imgc-frame-note', {}, 'Capture (C) adds the frame as the layout'), refInput),
    input,
    h('div.imgc-foot', {}, modelBtn, countBtn, h('span.cc-spacer'), genBtn));
  chat?.setImageComposer(composer);

  const dock = h('div.cc-panel.imgdock', { id: 'imagedock', hidden: true, role: 'region', 'aria-label': 'Image mode' }, camRow, scrubRow);
  document.body.append(dock);

  // ---------- menus (they open upward from the dock) ----------
  const menuItem = (content, onClick, on) => h(`button.imgm-item${on ? '.is-on' : ''}`, { type: 'button', role: 'menuitemradio', 'aria-checked': !!on, onClick }, ...content, on ? h('span.imgm-check', {}, icon('check')) : null);
  const aspectMenu = h('div.cc-panel.imgm', { hidden: true, role: 'menu' });
  const modelMenu = h('div.cc-panel.imgm.imgm--model', { hidden: true, role: 'menu' });
  const countMenu = h('div.cc-panel.imgm', { hidden: true, role: 'menu' });
  const takeMenu = h('div.cc-panel.imgm.imgm--take', { hidden: true, role: 'menu' });
  const captureMenu = h('div.cc-panel.imgm', { hidden: true, role: 'menu' });
  document.body.append(aspectMenu, modelMenu, countMenu, takeMenu, captureMenu);
  const menus = [aspectMenu, modelMenu, countMenu, takeMenu, captureMenu];
  let menuAnchor = null;
  function toggleMenu(menu, anchor, on = menu.hidden) {
    for (const m of menus) if (m !== menu) m.hidden = true;
    menu.hidden = !on;
    menuAnchor = on ? anchor : null;
    if (!on) return;
    if (menu === aspectMenu) fillAspectMenu(); else if (menu === modelMenu) fillModelMenu(); else if (menu === countMenu) fillCountMenu(); else if (menu === captureMenu) fillCaptureMenu();
    const r = anchor.getBoundingClientRect();
    const right = menu === takeMenu || menu === captureMenu; // these hang from their button's right edge
    menu.style.left = `${Math.max(12, Math.min(innerWidth - menu.offsetWidth - 12, right ? r.right - menu.offsetWidth : r.left))}px`;
    menu.style.top = `${r.top - menu.offsetHeight - 6}px`;
  }
  const closeMenus = () => { for (const m of menus) m.hidden = true; menuAnchor = null; };
  addEventListener('pointerdown', (e) => { if (menuAnchor && !menus.some((m) => m.contains(e.target)) && !menuAnchor.contains(e.target)) closeMenus(); }, true);
  addEventListener('resize', closeMenus);
  for (const m of menus) m.addEventListener('click', (e) => { if (e.target.closest('.imgm-item')) closeMenus(); });

  function aspectGlyph(a) {
    const [w, hh] = aspectOf(a), k = 12 / Math.max(w, hh);
    return h('span.imgm-glyph', { style: { width: `${Math.max(5, w * k)}px`, height: `${Math.max(5, hh * k)}px` } });
  }
  function fillAspectMenu() {
    const cur = settings().aspect;
    aspectMenu.replaceChildren(...IMAGE_ASPECTS.map((a) => menuItem([h('span.imgm-glyph-box', {}, aspectGlyph(a)), h('span.cc-mono', {}, a)], () => setImage({ aspect: a }), a === cur)));
  }
  function fillModelMenu() {
    const s = settings();
    const size = segmented({ options: IMAGE_SIZES.map((v) => ({ value: v, label: v })), value: s.size, onChange: (v) => { setImage({ size: v }, true); } });
    modelMenu.replaceChildren(
      ...Object.entries(IMAGE_MODELS).map(([id, m]) => menuItem([h('span.imgm-two', {}, h('span', {}, m.label), h('span.imgm-about', {}, m.about))], () => setImage({ model: id }, true), id === s.model)),
      h('div.imgm-sep'), h('div.imgm-row', {}, h('span.cc-label', {}, 'Size'), h('span.cc-spacer'), size));
  }
  function fillCountMenu() {
    const n = settings().count;
    countMenu.replaceChildren(h('div.imgm-row', {}, h('span.cc-label', {}, 'Takes'), segmented({ options: [1, 2, 4].map((v) => ({ value: v, label: String(v) })), value: n, onChange: (v) => { setImage({ count: +v }, true); closeMenus(); } })),
      h('div.imgm-note', {}, 'Each take is one image, and costs its own credits.'));
  }

  // ---------- reflect the settings ----------
  function refreshSettings() {
    const s = settings();
    aspectLabel.textContent = s.aspect;
    aspectBtn.firstChild.replaceWith(aspectGlyph(s.aspect));
    gridBtn.setActive(s.grid);
    modelLabel.replaceChildren(IMAGE_MODELS[s.model]?.label || s.model, h('span.imgc-dim', {}, ` · ${s.size}`));
    countLabel.textContent = `×${s.count}`;
    genLabel.textContent = s.count > 1 ? `Generate ${s.count}` : 'Generate';
    const shots = store.doc?.shots || [];
    const i = shots.findIndex((x) => x.id === store.doc?.shot);
    matchLabel.textContent = `Match ${shots.length > 1 ? `shot ${i + 1}` : 'shot'} · ${store.state.time.toFixed(2)}s`;
    matchBtn.title = 'Put the camera where the shot camera is at the playhead';
    paintScrub();
    viewport.frameEl.classList.toggle('has-thirds', isImage() && s.grid && !openId);
    placeCaption();
    refreshGenerate();
  }

  // ---------- the still camera ----------
  let stillTimer = 0;
  let savedStill = ''; // the still camera as we last saved it, to tell our own saves from other changes
  // compare poses the way the doc stores them (no zero roll, no empty f-stop), so our own save's echo matches
  const poseKey = (c) => { try { return c ? JSON.stringify(normStill(c)) : ''; } catch { return ''; } };
  function saveStill() { const p = viewport.freePose(); savedStill = poseKey(p); setImage({ camera: p }, true); }
  function keepStill() {
    clearTimeout(stillTimer);
    stillTimer = setTimeout(() => { if (isImage() && store.doc) saveStill(); }, 600);
  }
  const shotPoseNow = () => {
    const s = store.doc && sampleCamera(store.doc.timeline, store.state.time);
    return s ? { position: s.position, target: s.target, fov: s.fov, roll: s.roll || 0, fstop: s.fstop || null } : null;
  };
  function matchShot() { const p = shotPoseNow(); if (p) { viewport.glideTo(p); setTimeout(keepStill, IN); } }
  // the still camera moves by orbit, fly, lens wheel and click-to-aim: keep it once it settles
  // The still camera changed by someone else (the agent, an undo): go there. Our own saves come back equal.
  // Called on every doc and by the poll below, so a change that lands mid-switch or mid-glide is applied after.
  function reconcileStill() {
    if (!isImage() || !store.doc || morph || viewport.glide || viewport.frameTween) return;
    const cam = settings().camera, key = poseKey(cam);
    if (!key || key === savedStill) return;
    savedStill = key;
    if (key !== poseKey(viewport.freePose())) { clearTimeout(stillTimer); viewport.glideTo(cam, reduced() ? 0 : 240); reconciling = viewport.glide && { cam, key, glide: viewport.glide }; }
  }
  // a still camera set by someone else that hasn't been applied yet (it landed mid-switch or mid-glide)
  let reconciling = null; // the camera reconcileStill is gliding to: still pending until the glide ends
  function pendingStill() {
    // the doc's camera first: one that changed again mid-glide replaces the glide's target
    const cam = settings().camera, key = poseKey(cam);
    if (key && key !== savedStill) return { cam, key };
    if (reconciling && viewport.glide === reconciling.glide) return reconciling;
    reconciling = null;
    return null;
  }
  // apply it now, without a glide: Generate must capture that camera, not the pose it is gliding from
  function settleStill() {
    const p = pendingStill();
    if (!p) return;
    savedStill = p.key; clearTimeout(stillTimer); reconciling = null;
    viewport.glideTo(p.cam, 0);
  }
  let lastPose = '';
  setInterval(() => {
    if (!isImage() || !store.doc) return;
    reconcileStill();
    const p = JSON.stringify(viewport.freePose());
    if (p !== lastPose) { lastPose = p; keepStill(); }
    syncCamera();
  }, 250);

  // ---------- references ----------
  let refs = []; // { id, preview, file?, pending, error? }
  async function toPng(f) {
    const url = URL.createObjectURL(f);
    try {
      const img = await new Promise((ok, bad) => { const i = new Image(); i.onload = () => ok(i); i.onerror = bad; i.src = url; });
      const k = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = h('canvas', { width: Math.round(img.naturalWidth * k), height: Math.round(img.naturalHeight * k) });
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      return c.toDataURL(f.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.92);
    } finally { URL.revokeObjectURL(url); }
  }
  async function addRefs(files) {
    // reserve every slot before the first await, so a capture added meanwhile can't push the prompt past REF_MAX
    const all = [...files].filter((x) => /^image\/(png|jpeg|webp)$/.test(x.type));
    const batch = all.slice(0, Math.max(0, REF_MAX - refs.length))
      .map((f) => ({ f, r: { id: Math.random().toString(36).slice(2), preview: URL.createObjectURL(f), pending: true } }));
    const left = all.length - batch.length;
    if (left) toast(`The image prompt holds ${REF_MAX} images. ${batch.length ? `Added ${batch.length}, left` : 'Left'} out ${left}.`, { ms: 3200 });
    if (!batch.length) return;
    refs.push(...batch.map((b) => b.r)); renderRefs();
    for (const { f, r } of batch) {
      if (!refs.includes(r)) continue; // removed while waiting
      try {
        const res = await store.post('/api/image/file', { data: await toPng(f), name: f.name || 'reference' });
        if (!res.ok) throw new Error(res.error);
        r.file = res.file;
      } catch (e) { r.error = e.message || 'upload failed'; }
      r.pending = false; renderRefs();
    }
  }
  // take references out, releasing an upload's local preview (blob:) once nothing shows it
  function dropRefs(gone) {
    for (const r of refs) if (gone(r) && r.preview.startsWith('blob:')) URL.revokeObjectURL(r.preview);
    refs = refs.filter((r) => !gone(r)); renderRefs();
  }
  const inPrompt = (t) => refs.some((r) => r.file === t.file);
  // a take or capture from the dock, into the image prompt (or out again); the first image sets the layout
  function togglePrompt(t, { show = true } = {}) {
    if (t.status !== 'done') return;
    if (inPrompt(t)) { dropRefs((r) => r.file === t.file); renderTakes(); return; }
    if (refs.length >= REF_MAX) { toast(`The image prompt holds ${REF_MAX} images. Remove one first.`, { ms: 2600 }); return; }
    const ref = { id: t.file, preview: `/images/${t.file}`, file: t.file, camera: t.camera, aspect: t.aspect, capture: !!t.capture, pending: false };
    // blockout captures go ahead of every other image (after any captures already in): the first image sets the
    // layout and is what a take's Compare wipes against, so a photo added earlier never takes that place
    if (ref.capture) refs.splice(refs.filter((r) => r.capture).length, 0, ref); else refs.push(ref);
    renderRefs(); renderTakes();
    if (show) chat?.showImage();
  }
  // a reference is as tall as the Photo button; a frame keeps its shape, so a 16:9 layout reads as one
  const refWidth = (r) => { if (!r.aspect) return 72; const [a, b] = aspectOf(r.aspect); return Math.round(Math.max(48, Math.min(128, 72 * a / b))); };
  function renderRefs() {
    refsEl.replaceChildren(...refs.map((r, i) => h(`span.imgc-ref${r.pending ? '.is-pending' : ''}${r.error ? '.is-error' : ''}`, { title: r.error ? `Upload failed: ${r.error}` : 'Reference image', 'data-file': r.file || '',
      style: { width: `${refWidth(r)}px` } },
      h('img', { src: r.preview, alt: '' }), r.pending ? h('span.cc-spin') : null,
      i === 0 && r.capture ? h('span.imgc-layout', {}, 'Layout') : null,
      h('button.imgc-ref-x', { type: 'button', 'aria-label': 'Remove image', title: 'Remove', onClick: () => { dropRefs((x) => x === r); renderTakes(); } }, icon('close')))));
    refsEl.firstChild?.setAttribute('title', 'Sets the layout of the image');
    addRefBtn.hidden = refs.length >= REF_MAX;
    refreshGenerate();
  }
  addRefBtn.addEventListener('click', () => refInput.click());
  refInput.addEventListener('change', () => { addRefs(refInput.files); refInput.value = ''; });
  composer.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); composer.classList.add('is-drop'); } });
  composer.addEventListener('dragleave', (e) => { if (!composer.contains(e.relatedTarget)) composer.classList.remove('is-drop'); });
  composer.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); composer.classList.remove('is-drop'); if (e.dataTransfer?.files?.length) addRefs(e.dataTransfer.files); });
  input.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/')); if (fs.length) { e.preventDefault(); addRefs(fs); } });

  // ---------- prompt field ----------
  try { input.value = localStorage.getItem(PROMPT_KEY) || ''; } catch {}
  function autosize() {
    input.style.height = 'auto';
    // hidden (chat on Chat, or not in image mode) it has no height to measure: leave it at its natural size
    if (input.scrollHeight) input.style.height = `${Math.min(160, input.scrollHeight)}px`;
    input.classList.toggle('is-capped', input.scrollHeight > 160);
    try { localStorage.setItem(PROMPT_KEY, input.value); } catch {}
    refreshGenerate();
  }
  input.addEventListener('input', autosize);
  // size it again whenever its width changes, and when it first shows (hidden, it has no height to measure), so a
  // restored or wrapped prompt never sits clipped until you type
  let inputW = 0;
  new ResizeObserver(([e]) => { const w = Math.round(e.contentRect.width); if (w && w !== inputW) { inputW = w; autosize(); } }).observe(input);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep scene shortcuts out of typing
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); generate(); }
    if (e.key === 'Escape') input.blur();
  });
  let sending = false;
  function refreshGenerate() {
    const bad = refs.some((r) => r.error);
    const ready = !!input.value.trim() && !refs.some((r) => r.pending) && !bad && !sending;
    genBtn.disabled = !ready;
    genBtn.title = !input.value.trim() ? 'Describe the image first' : bad ? 'An image failed to upload: remove it first' : `Generate ${settings().count} take${settings().count === 1 ? '' : 's'} (Enter). Each take costs credits`;
  }

  // ---------- Generate ----------
  // Generate sends the prompt and the images the user put in it (from the dock or uploaded): nothing is added
  // on its own. The first image sets the layout (the take's "frame", wiped against when the take opens).
  async function generate({ prompt = input.value.trim(), camera, frame, refFiles, aspect, model, size, count } = {}) {
    if (!prompt || sending || (!refFiles && refs.some((r) => r.pending || r.error))) return;
    sending = true; refreshGenerate();
    const s = settings();
    if (frame === undefined && !refFiles) {
      const imgs = refs.filter((r) => r.file);
      frame = imgs[0]?.file || null;
      refFiles = imgs.slice(1).map((r) => r.file);
      camera = imgs[0]?.camera || null;
      aspect ||= imgs[0]?.aspect; // a capture keeps its own aspect, so the layout isn't stretched
    }
    aspect ||= s.aspect; model ||= s.model; size ||= s.size; count ||= s.count;
    refFiles ||= [];
    const ids = [];
    try {
      for (let i = 0; i < count; i++) {
        const r = await store.post('/api/takes', { op: 'add', prompt, model, size, aspect, ...(camera ? { camera } : {}), ...(frame ? { frame } : {}), refs: refFiles, source: 'ui' });
        if (!r.ok) throw new Error(r.error);
        ids.push(r.result.id);
      }
      // the takes are removed only when the server says it did not queue the request. When the answer is lost
      // the server may still have queued it, or may queue it later: the takes are marked failed as "unsent",
      // which the server ignores for a take its request reached and undoes if the request arrives after
      let res;
      try { res = await store.post('/api/prompt', {
        text: IMAGE_REQUEST + prompt,
        context: { view: 'image', time: +store.state.time.toFixed(3), ...(camera ? { camera: { ...camera, view: 'image' } } : {}) },
        image: { takes: ids, frame, refs: refFiles, prompt, model, size, aspect },
      }); } catch (e) {
        for (const id of ids) store.post('/api/takes', { op: 'update', id, error: 'The request may not have reached your agent', unsent: true, source: 'ui' }).catch(() => {});
        ids.length = 0;
        throw e;
      }
      if (!res.ok) throw new Error(res.error || 'could not send');
      if (!res.agent) toast('Queued. Your agent picks it up when it is listening.', { ms: 4000 });
    } catch (e) {
      for (const id of ids) store.post('/api/takes', { op: 'remove', id, source: 'ui' }).catch(() => {});
      toast(`Could not generate: ${e.message}`, { kind: 'error' });
    } finally { sending = false; refreshGenerate(); }
  }

  // ---------- Capture: the frame as it is, saved to the takes ----------
  const CAPTURE_LONG = { '1K': 1024, '2K': 2048, '4K': 4096 };
  let capturing = false;
  async function capture() {
    if (capturing || !store.doc) return;
    capturing = true; captureBtn.disabled = true;
    try {
      settleStill();
      await viewport.loaded();
      if (!isImage()) return; // left image mode while a model loaded: the free camera is the video one again
      const s = settings(), { c, w, hh, camera } = renderFrame();
      shutter();
      const up = await store.post('/api/image/file', { data: c.toDataURL('image/png'), name: 'capture' });
      if (!up.ok) throw new Error(up.error || 'could not save the frame');
      const r = await store.post('/api/takes', { op: 'add', capture: true, file: up.file, aspect: s.aspect, camera, width: w, height: hh, source: 'ui' });
      if (!r.ok) throw new Error(r.error);
      await store.post('/api/takes', { op: 'update', id: r.result.id, seen: true, source: 'ui' });
      if (!isImage()) return;
      // into the image prompt as the layout: a new frame takes the place of the one already there
      const old = refs.filter((x) => x.capture).map((x) => x.file);
      if (old.length) dropRefs((x) => x.capture);
      togglePrompt({ status: 'done', file: up.file, camera, aspect: s.aspect, capture: true });
      fly(c, up.file, old.length > 0);
    } catch (e) {
      toast(`Could not capture: ${e.message}`, { kind: 'error' });
    } finally { capturing = false; captureBtn.disabled = false; }
  }
  // the frame as Capture takes it: the free camera, at the image's aspect and size, without the thirds grid
  function renderFrame() {
    const s = settings(), [a, b] = aspectOf(s.aspect), long = CAPTURE_LONG[s.size] || 2048;
    const w = a >= b ? long : Math.round(long * a / b), hh = a >= b ? Math.round(long * b / a) : long;
    return { c: viewport.renderShot(store.state.time, w, hh, { view: 'free', grid: false }), w, hh, camera: viewport.freePose() };
  }
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  function saveAs(href, name) { const a = h('a', { href, download: name }); document.body.append(a); a.click(); a.remove(); }
  // Download frame: the same image Capture would take, saved as a PNG; the image prompt is left as it is
  async function downloadFrame() {
    if (capturing || !store.doc) return;
    capturing = true;
    try {
      settleStill();
      await viewport.loaded();
      if (!isImage()) return;
      const { c } = renderFrame();
      shutter();
      const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
      if (!blob) throw new Error('could not encode the frame');
      const url = URL.createObjectURL(blob);
      saveAs(url, `${store.doc.meta.name || 'blockout'}-frame-${stamp()}.png`);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (e) {
      toast(`Could not download the frame: ${e.message}`, { kind: 'error' });
    } finally { capturing = false; }
  }
  function fillCaptureMenu() {
    const cap = refs.find((r) => r.capture && r.file);
    const item = (ic, label, fn, extra) => h('button.imgm-item', { type: 'button', role: 'menuitem', onClick: fn }, icon(ic), h('span', {}, label), extra ? h('span.imgm-about.imgm-right', {}, extra) : null);
    captureMenu.replaceChildren(
      item('shutter', 'Capture into the image prompt', () => capture(), 'C'),
      item('download', 'Download frame', () => downloadFrame(), 'PNG'),
      ...(cap ? [item('download', 'Download the capture in the prompt', () => saveAs(`/images/${cap.file}`, `${store.doc?.meta.name || 'blockout'}-capture${cap.file.slice(cap.file.lastIndexOf('.'))}`))] : []));
  }
  // the frame flies from the viewport into its place in the image prompt
  function fly(canvas, file, swapped) {
    const f = viewport.shotFrame, to = [...refsEl.querySelectorAll('.imgc-ref')].find((x) => x.dataset.file === file);
    if (!f || !to || reduced()) return;
    requestAnimationFrame(() => {
      const r = to.getBoundingClientRect();
      if (!r.width) return;
      const el = h('img.imgc-fly', { src: canvas.toDataURL('image/jpeg', 0.7), alt: '', style: { left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` } });
      document.body.append(el);
      to.style.visibility = 'hidden';
      const sx = r.width / f.w, sy = r.height / f.h;
      el.animate([{ transform: 'none', borderRadius: '0px', opacity: 1 }, { transform: `translate(${r.left - f.x}px, ${r.top - f.y}px) scale(${sx}, ${sy})`, borderRadius: `${6 / sx}px / ${6 / sy}px`, opacity: 1 }],
        { duration: 520, easing: 'cubic-bezier(.3,.7,.2,1)', fill: 'forwards' }).finished.finally(() => { el.remove(); to.style.visibility = ''; });
      if (swapped) toast('Swapped in the new frame', { ms: 1600 });
    });
  }
  // a quick white flash over the frame, like a shutter
  function shutter() {
    const f = viewport.shotFrame;
    if (!f || reduced()) return;
    const el = h('div.capture-flash', { style: { left: `${f.x}px`, top: `${f.y}px`, width: `${f.w}px`, height: `${f.h}px` } });
    document.body.append(el);
    el.animate([{ opacity: 0.85 }, { opacity: 0 }], { duration: 260, easing: 'cubic-bezier(.2,.7,.3,1)' }).finished.then(() => el.remove(), () => el.remove());
  }

  // ---------- takes: in the chat, under the image request that made them ----------
  // One tile, the same in both places: click opens it, + puts it in the image prompt (✓ while it is there).
  function tileOf(t, height) {
    const [a, b] = aspectOf(t.aspect);
    // in the chat a portrait take is as wide as a landscape one is tall, so it isn't a sliver
    if (height > 60 && a < b) height = Math.round(126 * b / a);
    const w = height > 60 ? (a < b ? 126 : Math.round(height * a / b)) : Math.round(Math.max(30, Math.min(104, 48 * a / b)));
    const done = t.status === 'done', used = done && inPrompt(t);
    const cls = `${t.id === openId ? '.is-open' : ''}${t.status === 'pending' ? '.is-pending' : ''}${t.status === 'failed' ? '.is-failed' : ''}${done && !t.seen ? '.is-new' : ''}${used ? '.is-used' : ''}`;
    const name = t.capture ? `Capture ${takeNo(t)}` : `Take ${takeNo(t)}`;
    const open = h('button.imgd-open', { type: 'button', title: t.capture ? `${name}: open` : `${name}: ${t.prompt}`, onClick: (e) => openTake(t.id === openId ? null : t.id, e.currentTarget.querySelector('img')) },
      done ? h('img', { src: `/images/${t.file}`, alt: name, loading: 'lazy', draggable: false })
        : t.frame ? h('img.imgd-ghost', { src: `/images/${t.frame}`, alt: '', draggable: false }) : null,
      t.status === 'pending' ? h('span.imgd-clock.cc-mono', { 'data-at': t.at }, clock(Date.now() - t.at)) : null,
      t.status === 'pending' ? h('span.imgd-bar') : null,
      t.status === 'failed' ? h('span.imgd-fail', { title: t.error || 'Failed' }, '!') : null,
      t.capture ? h('span.imgd-kind', { title: 'Capture' }, icon('aperture')) : null);
    const add = done ? h('button.imgd-add', { type: 'button', 'aria-pressed': used, title: used ? 'In the image prompt: click to remove' : 'Add to the image prompt', onClick: (e) => { e.stopPropagation(); togglePrompt(t); } },
      icon(used ? 'check' : 'plus'), height > 60 ? h('span', {}, w >= 140 ? (used ? 'In prompt' : 'Add to prompt') : (used ? 'Added' : 'Add')) : null) : null;
    return h(`div.imgd-take${cls}`, { role: 'listitem', 'data-take': t.id, style: { width: `${w}px`, ...(height > 60 ? { height: `${height}px` } : {}) } }, open, add);
  }
  const findTile = (id) => id && [...document.querySelectorAll('.imgd-take')].find((x) => x.dataset.take === id);

  // the chat's blocks of takes, one under each image request (live chat and past chats), repainted on every change
  const blocks = new Set();
  function paintBlock(el) {
    const list = el._ids.map((id) => store.takes.find((t) => t.id === id)).filter(Boolean);
    el.hidden = !list.length;
    el.replaceChildren(...list.map((t) => tileOf(t, 112)));
  }
  function takesBlock(ids) {
    const el = h('div.chat-msg.chat-takes', { role: 'list', 'aria-label': 'Generated images' });
    el._ids = ids;
    blocks.add(el);
    paintBlock(el);
    return el;
  }

  let tickTimer = 0;
  function renderTakes() {
    // focus on a tile survives the re-render: the same take's new button
    const had = document.activeElement?.closest?.('.imgd-take') ? document.activeElement : null;
    const hadTake = had?.closest('.imgd-take')?.dataset.take, hadAdd = !!had?.classList.contains('imgd-add');
    for (const b of blocks) if (b.isConnected) paintBlock(b); else blocks.delete(b);
    if (had && !openId) findTile(hadTake)?.querySelector(hadAdd ? '.imgd-add' : '.imgd-open')?.focus({ preventScroll: true });
    clearInterval(tickTimer);
    if (store.takes.some((t) => t.status === 'pending')) tickTimer = setInterval(() => {
      for (const c of document.querySelectorAll('.imgd-clock')) c.textContent = clock(Date.now() - +c.dataset.at);
      if (openId) paintCaption();
    }, 1000);
  }

  // ---------- a take, opened: centered over the dimmed app ----------
  let openId = null;
  let view = 'wipe'; try { view = localStorage.getItem(WIPE_KEY) || 'wipe'; } catch {}
  let wipe = 0.5, peek = false;
  const tvImg = h('img.tv-take', { alt: '', draggable: false });
  // a plain image whose thumbnail hadn't loaded yet (lazy, off screen) learns its real shape once it shows here
  tvImg.addEventListener('load', () => {
    const t = openId && takeById(openId);
    if (!t?.plain || t.width || !tvImg.naturalWidth) return;
    Object.assign(t, { width: tvImg.naturalWidth, height: tvImg.naturalHeight, aspect: `${tvImg.naturalWidth}:${tvImg.naturalHeight}` });
    reelKey = ''; placeTake(); paintCaption(); paintReel();
  });
  const tvFrame = h('img.tv-frame', { alt: 'Blockout', draggable: false });
  const tvBefore = h('div.tv-before', {}, tvFrame);
  const tvGrip = h('div.tv-grip', { title: 'Drag to compare (or ← →)', tabindex: 0, role: 'slider', 'aria-label': 'Compare: blockout to take', 'aria-valuemin': 0, 'aria-valuemax': 100 }, icon('chevronLeft'), icon('chevronRight'));
  tvGrip.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 0.2 : 0.05;
    const to = { ArrowLeft: wipe - step, ArrowDown: wipe - step, ArrowRight: wipe + step, ArrowUp: wipe + step, Home: 0, End: 1 }[e.key];
    if (to == null) return;
    e.preventDefault(); e.stopPropagation(); wipe = Math.max(0, Math.min(1, to)); paintTake(); // the split only: the playhead stays
  });
  const tvLine = h('div.tv-line', {}, tvGrip);
  const tvLabA = h('span.tv-lab.tv-lab--a', {}, 'Blockout');
  const tvLabB = h('span.tv-lab.tv-lab--b', {}, 'Take');
  const tvWait = h('div.tv-wait', {}, h('span.tv-wait-t'), h('span.tv-wait-bar'));
  const tvFail = h('div.tv-fail');
  const tvBox = h('div.tv-box', {}, tvImg, tvBefore, tvLine, tvLabA, tvLabB, tvWait, tvFail);
  const tvSeg = segmented({ options: [{ value: 'take', label: 'Take' }, { value: 'wipe', label: 'Compare', icon: 'wipe' }], value: view, onChange: (v) => { view = v; try { localStorage.setItem(WIPE_KEY, v); } catch {} paintTake(); } });
  const tvTitle = h('span.tv-title');
  const tvMeta = h('span.tv-meta');
  const useBtn = button({ icon: 'plus', label: 'Add to image prompt', kind: 'primary', onClick: () => { const t = takeById(openId); if (t) { togglePrompt(t); paintTake(); } } });
  useBtn.classList.add('tv-use');
  const dlBtn = h('a.cc-btn.cc-btn--ghost.tv-dl', { title: 'Download', 'aria-label': 'Download' }, icon('download'));
  const moreBtn = button({ icon: 'more', kind: 'ghost', title: 'More: use this camera, use as a video reference, delete', onClick: () => { fillTakeMenu(); toggleMenu(takeMenu, moreBtn); } });
  const closeBtn = button({ icon: 'close', kind: 'ghost', title: 'Close (Esc)', onClick: () => openTake(null) });
  const tvHead = h('div.tv-head', {}, h('span.tv-names', {}, tvTitle, tvMeta), h('span.cc-spacer'), closeBtn);
  // one floating toolbar under the image: view switch | download, more | add to the image prompt
  tvSeg.classList.add('tv-seg');
  const tvFoot = h('div.tv-foot', {}, h('div.tv-bar', {}, tvSeg, h('span.tv-sep'), dlBtn, moreBtn, h('span.tv-sep.tv-sep--use'), useBtn));
  const tvCard = h('div.tv-card', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Take' }, tvHead, tvBox, tvFoot);
  // the reel: every generated image, oldest first, the open one in the middle; arrows step through it
  const tvReel = h('div.tv-reel', { role: 'listbox', 'aria-label': 'Generated images' });
  const tvReelWrap = h('div.tv-reel-wrap', {}, tvReel);
  const tvPrev = h('button.tv-nav.tv-nav--prev', { type: 'button', 'aria-label': 'Previous image', title: 'Previous (←)', onClick: () => stepTake(-1) }, icon('chevronLeft'));
  const tvNext = h('button.tv-nav.tv-nav--next', { type: 'button', 'aria-label': 'Next image', title: 'Next (→)', onClick: () => stepTake(1) }, icon('chevronRight'));
  const tv = h('div.take-view', { hidden: true }, tvCard, tvPrev, tvNext, tvReelWrap);
  tv.addEventListener('pointerdown', (e) => { if (e.target === tv) openTake(null); }); // click the dimmed backdrop to close
  const capL = h('span.frame-cap.frame-cap--l');
  document.body.append(tv, capL);

  // a request's input images (its layout capture and photos) browse as their own set: real takes where they are
  // captures, else plain images ({ plain: true, src })
  let inputs = null, inputEls = [], inputsChat = false; // inputsChat: the set is the images the agent sent in the chat
  const takeById = (id) => store.takes.find((t) => t.id === id) || inputs?.find((t) => t.id === id);
  const srcOf = (t) => t.src || `/images/${t.file}`;
  // what the gallery steps through: the generated images (and the open capture, if a capture is open)
  const gallery = () => inputs || store.takes.filter((t) => !t.capture && t.status !== 'failed' || t.id === openId);
  let reelKey = '';
  function paintReel() {
    const list = gallery();
    const key = list.map((t) => `${t.id}:${t.status}:${t.file || ''}`).join(',');
    if (key !== reelKey) {
      reelKey = key;
      tvReel.replaceChildren(...list.map((t) => {
        const [a, b] = aspectOf(t.aspect);
        return h('button.tv-reel-item', { type: 'button', role: 'option', 'data-take': t.id, title: t.plain ? t.name : t.capture ? `Capture ${takeNo(t)}` : `Take ${takeNo(t)}`, style: { width: `${Math.round(52 * a / b)}px` },
          onClick: () => goTake(t.id) },
          t.status === 'done' ? h('img', { src: srcOf(t), alt: '', loading: 'lazy', draggable: false })
            : t.frame ? h('img.is-ghost', { src: `/images/${t.frame}`, alt: '', draggable: false }) : null,
          t.status === 'pending' ? h('span.tv-reel-bar') : null);
      }));
    }
    let on = null;
    for (const b of tvReel.children) { const is = b.dataset.take === openId; b.classList.toggle('is-on', is); b.setAttribute('aria-selected', is); if (is) on = b; }
    tvReelWrap.hidden = list.length < 2;
    const i = list.findIndex((t) => t.id === openId);
    tvPrev.hidden = i <= 0; tvNext.hidden = i < 0 || i >= list.length - 1;
    if (on) requestAnimationFrame(() => tvReel.scrollTo({ left: on.offsetLeft + on.offsetWidth / 2 - tvReel.clientWidth / 2, behavior: reduced() || !reelShown ? 'auto' : 'smooth' }));
    reelShown = true;
  }
  let reelShown = false;
  // step to another image: the new one slides in from the side it comes from
  function goTake(id, dir) {
    if (!id || id === openId) return;
    const list = gallery(), from = list.findIndex((t) => t.id === openId), to = list.findIndex((t) => t.id === id);
    const d = dir || (to > from ? 1 : -1);
    openTake(id);
    if (!reduced()) {
      tvBox.animate([{ transform: `translateX(${d * 48}px) scale(.985)`, opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 300, easing: EASE });
      tvHead.animate([{ opacity: .3 }, { opacity: 1 }], { duration: 240, easing: EASE });
    }
  }
  let lastFocus = null, lastFocusTake = null;
  let origin = null, closing = null; // the thumbnail the take opened from: it zooms out of it and back into it
  function openTake(id, from) {
    closeMenus();
    if (!id && openId && !closing && !reduced()) {
      // close: back into its thumbnail when one is on screen, else a quick fade
      const back = inputs ? inputEls[inputs.findIndex((x) => x.id === openId)] : findTile(openId)?.querySelector('img');
      const r = (back?.isConnected && back.getBoundingClientRect()) || origin;
      const box = tvBox.getBoundingClientRect();
      const seen = r && r.width && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
      closing = Promise.all([
        tv.animate([{ backgroundColor: getComputedStyle(tv).backgroundColor }, { backgroundColor: 'rgba(14,14,13,0)' }], { duration: 220, easing: EASE, fill: 'forwards' }).finished,
        tv.animate([{ backdropFilter: 'blur(8px)' }, { backdropFilter: 'blur(0px)' }], { duration: 220, easing: EASE, fill: 'forwards' }).finished,
        tvBox.animate(seen ? [{ transform: 'none' }, { transform: zoomFrom(box, r) }] : [{ transform: 'none', opacity: 1 }, { transform: 'scale(.96)', opacity: 0 }], { duration: seen ? 260 : 180, easing: EASE, fill: 'forwards' }).finished,
        ...[tvHead, tvFoot, tvReelWrap, tvPrev, tvNext].map((el) => el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, easing: EASE, fill: 'forwards' }).finished),
      ]).catch(() => {}).finally(() => {
        for (const el of [tv, tvBox, tvHead, tvFoot, tvReelWrap, tvPrev, tvNext]) el.getAnimations().forEach((a) => a.cancel());
        closing = 'done'; openTake(null); closing = null;
      });
      return;
    }
    if (closing && id) return;
    const was = openId;
    if (!id) { inputs = null; inputsChat = false; }
    if (id && !was) { const o = from || findTile(id)?.querySelector('img'); origin = o?.getBoundingClientRect?.() || null; } // measured now: the tiles re-render below
    openId = id && takeById(id) ? id : null;
    peek = false;
    const t = openId && takeById(openId);
    if (t?.status === 'done' && !t.seen) store.post('/api/takes', { op: 'update', id: t.id, seen: true, source: 'ui' });
    tv.hidden = !openId;
    document.body.classList.toggle('take-open', !!openId);
    if (openId && !was) {
      lastFocus = document.activeElement;
      lastFocusTake = lastFocus?.closest?.('.imgd-take')?.dataset.take || null;
      reelShown = false;
      closeBtn.focus({ preventScroll: true });
    }
    paintTake(); renderTakes(); refreshSettings();
    if (openId) paintReel();
    if (openId && !was && !reduced()) {
      // open: the image grows out of the thumbnail that was clicked, the rest fades in around it
      const r = origin, box = tvBox.getBoundingClientRect();
      tv.animate([{ backgroundColor: 'rgba(14,14,13,0)', backdropFilter: 'blur(0px)' }, { backgroundColor: getComputedStyle(tv).backgroundColor, backdropFilter: 'blur(8px)' }], { duration: 260, easing: EASE });
      if (r?.width) tvBox.animate([{ transform: zoomFrom(box, r), borderRadius: '8px' }, { transform: 'none', borderRadius: '6px' }], { duration: 380, easing: 'cubic-bezier(.2,.8,.2,1)' });
      else tvBox.animate([{ transform: 'scale(.96)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 240, easing: EASE });
      for (const [el, delay] of [[tvHead, 120], [tvFoot, 160], [tvPrev, 200], [tvNext, 200]]) el.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], { duration: 260, delay, easing: EASE, fill: 'backwards' });
      tvReelWrap.animate([{ opacity: 0, transform: 'translate(-50%, 16px)' }, { opacity: 1, transform: 'translate(-50%, 0)' }], { duration: 320, delay: 140, easing: EASE, fill: 'backwards' });
    }
    if (!openId && was) {
      // the tiles re-render, so the opener is a new button: focus its replacement, else Capture
      const tile = findTile(lastFocusTake);
      const to = tile?.querySelector('.imgd-open') || (lastFocus?.isConnected ? lastFocus : captureBtn);
      to?.focus?.({ preventScroll: true });
      lastFocus = lastFocusTake = null;
    }
  }
  // the transform that puts a box (its rect now) over another rect, from its top-left corner
  const zoomFrom = (box, r) => `translate(${r.left - box.left}px, ${r.top - box.top}px) scale(${r.width / box.width}, ${r.height / box.height})`;
  function paintTake() {
    const t = openId && takeById(openId);
    if (!t) { if (openId) openTake(null); return; }
    const done = t.status === 'done';
    const cap = !!t.capture || !!t.plain; // a capture is the blockout itself, a photo has no blockout: nothing to compare
    const canWipe = done && !cap && !!t.frame;
    tvImg.hidden = !done;
    if (done && tvImg.getAttribute('src') !== srcOf(t)) tvImg.src = srcOf(t);
    if (t.frame && tvFrame.getAttribute('src') !== `/images/${t.frame}`) tvFrame.src = `/images/${t.frame}`;
    const w = cap ? 0 : !done ? 1 : !canWipe ? 0 : peek ? 1 : view === 'wipe' ? wipe : 0;
    tvBefore.style.width = `${w * 100}%`;
    tvBefore.hidden = !t.frame || cap;
    tvBefore.classList.toggle('is-dim', !done);
    tvLine.hidden = !canWipe || peek || view !== 'wipe';
    tvLine.style.left = `${wipe * 100}%`;
    tvGrip.setAttribute('aria-valuenow', Math.round(wipe * 100));
    tvLabA.hidden = !canWipe || (view !== 'wipe' && !peek);
    tvLabB.hidden = !canWipe || peek || view !== 'wipe';
    tvWait.hidden = t.status !== 'pending';
    tvFail.hidden = t.status !== 'failed';
    if (t.status === 'failed') tvFail.replaceChildren(h('b', {}, 'Couldn’t generate this take'), h('span', {}, t.error || 'The job failed.'),
      button({ icon: 'retry', label: 'Try again', title: 'Generate this take again, same images and prompt', onClick: () => retry(t) }));
    tvSeg.value = view;
    tvSeg.hidden = !canWipe;
    // Add to image prompt is an image mode action: in video mode the viewer is just for looking (and download)
    dlBtn.hidden = !done; useBtn.hidden = !done || (t.plain && !t.file) || !isImage();
    tvFoot.querySelector('.tv-sep--use').hidden = useBtn.hidden;
    moreBtn.hidden = !!t.plain;
    const used = done && inPrompt(t);
    useBtn.querySelector('.cc-btn__label').textContent = used ? 'In the image prompt' : 'Add to image prompt';
    useBtn.firstChild.replaceWith(icon(used ? 'check' : 'plus'));
    useBtn.classList.toggle('cc-btn--primary', !used);
    useBtn.title = used ? 'Click to take it out of the image prompt' : 'Put this image in the image prompt in the chat';
    if (done) { dlBtn.href = srcOf(t); dlBtn.download = t.plain ? t.name : `${store.doc?.meta.name || 'blockout'}-${t.capture ? 'capture' : 'take'}-${takeNo(t)}${t.file.slice(t.file.lastIndexOf('.'))}`; }
    placeTake(); paintCaption();
  }
  // the card fits the take inside the window, leaving room for its header and footer
  function placeTake() {
    const t = openId && takeById(openId);
    if (!t) return;
    const [a, b] = aspectOf(t.aspect);
    const maxW = Math.max(200, innerWidth - 200), maxH = Math.max(150, innerHeight - (gallery().length > 1 ? 300 : 200));
    const k = Math.min(maxW / a, maxH / b), bw = Math.round(a * k), bh = Math.round(b * k);
    Object.assign(tvBox.style, { width: `${bw}px`, height: `${bh}px` });
    tvFrame.style.width = `${bw}px`; tvFrame.style.height = `${bh}px`;
  }
  function paintCaption() {
    const t = openId && takeById(openId);
    if (!t) return;
    if (inputs && inputsChat) {
      // an image from the chat: its name and size
      tvTitle.textContent = t.plain ? t.name : t.capture ? `Capture ${takeNo(t)}` : `Take ${takeNo(t)}`;
      tvMeta.textContent = [t.plain ? '' : t.capture ? 'Blockout' : IMAGE_MODELS[t.model]?.label || t.model, t.width && t.height ? `${t.width} × ${t.height}` : ''].filter(Boolean).join(' · ');
      tvMeta.title = t.plain ? '' : t.prompt || '';
      return;
    }
    if (inputs) {
      // an input image: what it does in the request (the first sets the layout)
      const i = inputs.findIndex((x) => x.id === t.id);
      tvTitle.textContent = i === 0 && t.capture ? 'Layout' : `Reference ${t.capture || !inputs[0]?.capture ? i + 1 : i}`;
      tvMeta.textContent = [t.capture ? `Capture ${takeNo(t)} · Blockout` : t.name, t.width && t.height ? `${t.width} × ${t.height}` : ''].filter(Boolean).join(' · ');
      tvMeta.title = '';
      return;
    }
    tvTitle.textContent = t.capture ? `Capture ${takeNo(t)}` : `Take ${takeNo(t)}`;
    const px = t.width && t.height ? `${t.width} × ${t.height}` : '';
    const when = t.status === 'pending' ? `Generating ${clock(Date.now() - t.at)}` : t.status === 'failed' ? 'Failed' : ago(t.doneAt || t.at);
    tvMeta.textContent = [t.capture ? 'Blockout' : `${IMAGE_MODELS[t.model]?.label || t.model} · ${t.size}`, px, when].filter(Boolean).join(' · ');
    tvMeta.title = t.capture ? '' : t.prompt;
    tvWait.firstChild.textContent = `Generating · ${clock(Date.now() - t.at)}`;
  }
  // the live caption over the frame (image mode, nothing open)
  function placeCaption() {
    const f = viewport.shotFrame;
    const show = isImage() && !!f && !viewport.frameTween;
    capL.hidden = !show;
    if (!show) return;
    const s = settings();
    capL.textContent = `Image · ${s.aspect} · ${s.size}`;
    capL.style.left = `${f.x}px`; capL.style.top = `${f.y - 22}px`;
  }
  // drag the line (its grip) to move the wipe; the image itself keeps the normal cursor
  tvLine.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    tvLine.setPointerCapture(e.pointerId);
    const move = (ev) => { const r = tvBox.getBoundingClientRect(); wipe = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)); paintTake(); };
    const up = () => { tvLine.removeEventListener('pointermove', move); tvLine.removeEventListener('pointerup', up); };
    tvLine.addEventListener('pointermove', move);
    tvLine.addEventListener('pointerup', up);
  });
  let delArmed = 0;
  function fillTakeMenu() {
    const t = takeById(openId);
    if (!t) return;
    const lens = t.camera ? `${Math.round(fovToLens(t.camera.fov))} mm${t.camera.fstop ? ` · f/${t.camera.fstop}` : ''}` : '';
    const item = (ic, label, fn, extra) => h('button.imgm-item', { type: 'button', role: 'menuitem', onClick: fn }, icon(ic), h('span', {}, label), extra ? h('span.imgm-about.imgm-right', {}, extra) : null);
    delArmed = 0;
    const del = item('trash', t.capture ? 'Delete capture' : 'Delete take', (e) => {
      if (!delArmed) { e.stopPropagation(); delArmed = 1; del.querySelector('span').textContent = 'Click again to delete'; return; }
      if (inPrompt(t)) togglePrompt(t, { show: false });
      store.post('/api/takes', { op: 'remove', id: t.id, source: 'ui' }); openTake(null);
    });
    del.classList.add('is-danger');
    takeMenu.replaceChildren(
      ...(t.camera ? [item('camera', 'Use this camera', () => useCamera(t), lens)] : []),
      item('film', 'Use as a video reference', () => useForVideo(t)),
      ...(t.capture ? [] : [item('retry', 'More like this', () => moreLike(t)), item('copy', 'Copy prompt', () => navigator.clipboard?.writeText(t.prompt).then(() => toast('Prompt copied', { ms: 1400 }), () => {}))]),
      h('div.imgm-sep'),
      del);
  }
  function useCamera(t) {
    openTake(null);
    if (t.aspect !== settings().aspect) setImage({ aspect: t.aspect });
    viewport.glideTo(t.camera);
    setTimeout(keepStill, IN);
  }
  async function useForVideo(t) {
    const dir = (await fetch('/api/takes').then((r) => r.json()).catch(() => ({}))).dir || '';
    openTake(null);
    setMode('video');
    store.emit('compose', { text: `${RENDER_REQUEST}Use the image mode ${t.capture ? 'capture' : 'take'} ${t.id} (${dir}/${t.file}) as a reference image. `, hint: 'Send to start. Nothing costs credits until you confirm.' });
  }
  function moreLike(t) {
    openTake(null);
    input.value = t.prompt; autosize();
    if (t.file && !inPrompt(t)) togglePrompt(t);
    chat?.showImage();
  }
  const retry = (t) => generate({ prompt: t.prompt, camera: t.camera, frame: t.frame || null, refFiles: t.refs || [], aspect: t.aspect, model: t.model, size: t.size, count: 1 });
  function stepTake(d) {
    const list = gallery();
    if (!list.length) return;
    const i = list.findIndex((t) => t.id === openId);
    const next = i < 0 ? (d < 0 ? list.length - 1 : 0) : Math.max(0, Math.min(list.length - 1, i + d));
    if (!openId) return openTake(list[next].id);
    goTake(list[next].id, d);
    document.querySelector('.imgd-take.is-open')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  // ---------- keys in image mode ----------
  const VIDEO_ONLY = new Set(['k', 'c', 'home', 'end', 'arrowleft', 'arrowright']);
  addEventListener('keydown', (e) => {
    if ((!isImage() && !openId) || e.target.closest?.('input, select, textarea, [contenteditable]') || e.metaKey || e.ctrlKey) return;
    const k = e.key.toLowerCase();
    const stop = () => { e.preventDefault(); e.stopImmediatePropagation(); };
    if (k === 'escape') {
      if (menuAnchor) { stop(); return closeMenus(); }
      if (openId) { stop(); return openTake(null); }
      return;
    }
    if (openId && (k === 'arrowleft' || k === 'arrowright') && e.target !== tvGrip) { stop(); return stepTake(k === 'arrowleft' ? -1 : 1); }
    if (!isImage() && openId) { if (k === 'tab' || k === 'enter' || k === ' ') { /* handled below */ } else return stop(); }
    if (k === 'c' && !e.shiftKey && !e.altKey) { stop(); if (!e.repeat && isImage()) capture(); return; }
    if (k === '[' || k === ']') { stop(); return e.shiftKey ? null : stepTake(k === '[' ? -1 : 1); }
    if (k === ' ') { stop(); if (openId && !e.repeat) { peek = true; paintTake(); } return; }
    if (k === 'n' && e.shiftKey) return stop();
    if (openId && k === 'tab') { // keep focus inside the open take (and its menu)
      const scope = [...tv.querySelectorAll('button, a[href], [tabindex="0"]'), ...(takeMenu.hidden ? [] : takeMenu.querySelectorAll('button'))]
        .filter((x) => !x.disabled && x.getClientRects().length);
      if (!scope.length) return stop();
      // move focus ourselves on every Tab: the menu is mounted elsewhere in the DOM, so native order would leave
      const i = scope.indexOf(document.activeElement);
      stop(); scope[i < 0 ? (e.shiftKey ? scope.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + scope.length) % scope.length].focus();
      return;
    }
    if (openId && e.target === tvGrip && ['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'home', 'end'].includes(k)) return; // the compare slider
    if (openId && k !== 'enter') return stop(); // the open take holds the keys: nothing moves behind it
    if (VIDEO_ONLY.has(k)) return stop();
  }, true);
  addEventListener('keyup', (e) => { if (e.key === ' ' && peek) { peek = false; paintTake(); } }, true);

  // ---------- switching modes ----------
  const tlEl = () => document.getElementById('timeline');
  // the fields both modes share, in the timeline bar: they glide into the dock and back
  const tlShared = () => {
    const bar = tlEl()?.querySelector('.tl-bar');
    if (!bar) return [];
    const plain = [...bar.querySelectorAll(':scope > .cc-affix:not(.tl-fstop)')];
    return [bar.querySelector(':scope > .mode-seg'), plain[0], bar.querySelector(':scope > .tl-fstop'), plain[1]];
  };
  const dockShared = () => [dockSeg, lensField, fstopField, rollField];
  let videoPose = null, videoView = 'free';
  try { const v = JSON.parse(sessionStorage.getItem(VIDEO_KEY) || 'null'); if (v) ({ pose: videoPose, view: videoView } = v); } catch {}
  let morph = null;

  let returning = null; // a glide back to the shot camera still in flight (exitCamera)
  function enterCamera(animate, restoring = false) {
    const s = store.state;
    if (returning) { // back to image before the glide to the shot landed: video was on the shot view
      const back = returning.back; returning = null;
      if (!restoring) { videoView = 'shot'; videoPose = back; try { sessionStorage.setItem(VIDEO_KEY, JSON.stringify({ pose: videoPose, view: videoView })); } catch {} }
      beside?.hide?.(); compare?.hide?.();
      store.set({ playing: false, key: null, view: 'free' });
      viewport.glideTo(settings().camera || shotPoseNow() || videoPose, animate ? IN : 0);
      return;
    }
    const fromShot = !restoring && s.view === 'shot';
    const shotNow = fromShot ? viewport.getPose() : null;
    // a reload in image mode keeps the video camera saved before it (the free camera now holds the still)
    if (!restoring || !videoPose) {
      videoView = s.view;
      videoPose = viewport.freePose();
      try { sessionStorage.setItem(VIDEO_KEY, JSON.stringify({ pose: videoPose, view: videoView })); } catch {}
    }
    beside?.hide?.(); compare?.hide?.();
    store.set({ playing: false, key: null, view: 'free' });
    const still = settings().camera || shotPoseNow() || videoPose;
    if (shotNow) viewport.glideTo(shotNow, 0); // pick up exactly where the shot camera is, so nothing jumps
    viewport.glideTo(still, animate ? IN : 0);
  }
  function exitCamera(animate) {
    clearTimeout(stillTimer);
    // a still camera someone else set and we haven't applied yet stays as they set it
    const pend = pendingStill();
    if (pend) savedStill = pend.key;
    else if (store.doc) saveStill();
    if (videoView === 'shot') {
      // glide the still camera to where the shot camera is at the playhead, then hand over to the shot view
      // (same pose, so nothing jumps); the free camera goes back to where video left it, unseen
      const to = animate ? shotPoseNow() : null;
      if (!to) { if (videoPose) viewport.glideTo(videoPose, 0); store.set({ view: 'shot' }); return; }
      const back = videoPose;
      viewport.glideTo(to, OUT);
      const token = returning = { back };
      setTimeout(() => {
        if (returning !== token) return;
        returning = null;
        if (isImage()) return;
        store.set({ view: 'shot' });
        if (back) viewport.glideTo(back, 0);
      }, OUT + 20);
    } else if (videoPose) viewport.glideTo(videoPose, animate ? OUT : 0);
  }

  /** Switch between video and image mode, with the fold (see the design canvas's motion spec). */
  function setMode(next, { animate = !reduced(), restoring = false } = {}) {
    if (next !== 'image' && next !== 'video') return;
    barSeg.value = dockSeg.value = store.state.mode;
    if (next === store.state.mode || !store.doc) return;
    morph?.finish();
    closeMenus();
    if (next === 'video' && openId) openTake(null);
    const tl = tlEl();
    const toImage = next === 'image';
    // where things are before the switch
    const fromPanel = (toImage ? tl : dock).getBoundingClientRect();
    const fromShared = (toImage ? tlShared() : dockShared()).map((el) => el?.getBoundingClientRect());
    viewport.animateFrame(animate ? (toImage ? IN : OUT) : 0);
    if (!animate) viewport.frameTween = null;
    if (toImage) enterCamera(animate, restoring); else exitCamera(animate);
    // the new layout
    dock.hidden = false; tl.hidden = false;
    document.body.classList.toggle('mode-image', toImage);
    store.set({ mode: next });
    barSeg.value = dockSeg.value = next;
    refreshSettings(); renderTakes(); syncCamera();
    if (!animate) { dock.hidden = !toImage; tl.hidden = toImage; return reducedSwap(toImage); }
    const into = toImage ? dock : tl, outOf = toImage ? tl : dock;
    const toPanel = into.getBoundingClientRect();
    const toShared = (toImage ? dockShared() : tlShared());
    const dur = toImage ? IN : OUT;
    // one panel folds from the old shape to the new; the old content fades out under it, the new fades in
    const ghost = h('div.cc-panel.mode-ghost');
    document.body.append(ghost);
    document.body.classList.add('is-morphing');
    into.classList.add('is-arriving'); outOf.classList.add('is-leaving');
    const anims = [];
    const R = (r) => ({ left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
    anims.push(ghost.animate([R(fromPanel), R(toPanel)], { duration: dur - 30, delay: 30, easing: EASE, fill: 'both' }));
    const outKids = [...outOf.children].flatMap((c) => (c.classList.contains('tl-bar') || c.classList.contains('imgd-cam') ? [...c.children] : [c]));
    const shared = new Set(toImage ? tlShared() : dockShared());
    for (const c of outKids) if (!shared.has(c)) anims.push(c.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(3px)' }], { duration: 140, easing: 'ease-out', fill: 'both' }));
    for (const c of outKids) if (shared.has(c)) c.style.visibility = 'hidden';
    const inKids = [...into.children].flatMap((c) => (c.classList.contains('tl-bar') || c.classList.contains('imgd-cam') ? [...c.children] : [c]));
    const inShared = new Set(toShared);
    let i = 0;
    for (const c of inKids) {
      if (inShared.has(c)) continue;
      anims.push(c.animate([{ opacity: 0, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: dur - 220 + 60, delay: Math.min(dur - 120, (toImage ? 220 : 160) + 30 * Math.min(i++, 4)), easing: EASE, fill: 'both' }));
    }
    // the shared fields glide from where they were to where they live now
    toShared.forEach((el, j) => {
      const a = fromShared[j], b = el?.getBoundingClientRect();
      if (!a || !b || !el) return;
      anims.push(el.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: 'none' }], { duration: dur - 30, delay: 30, easing: EASE, fill: 'both' }));
    });
    let done = false;
    const finish = () => {
      if (done) return; done = true;
      for (const a of anims) a.cancel();
      ghost.remove();
      for (const c of outKids) c.style.visibility = '';
      document.body.classList.remove('is-morphing');
      into.classList.remove('is-arriving'); outOf.classList.remove('is-leaving');
      outOf.hidden = true; into.hidden = false;
      morph = null;
      viewport.layout();
      refreshSettings();
    };
    morph = { finish };
    setTimeout(finish, dur + 40);
  }
  function reducedSwap(toImage) {
    if (reduced()) (toImage ? dock : tlEl()).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
    viewport.layout(); refreshSettings();
  }

  // ---------- wiring ----------
  viewport.capture ||= () => { viewport.tick(); return viewport.renderer.domElement.toDataURL('image/jpeg', 0.85); };
  store.on('state', (c) => {
    if (c.lens) syncCamera();
    if (c.time && isImage()) refreshSettings();
    if (c.mode) { barSeg.value = dockSeg.value = store.state.mode; }
  });
  store.on('doc', () => {
    refreshSettings();
    if (!isImage()) return;
    viewport.layout();
    reconcileStill();
  });
  store.on('takes', () => { renderTakes(); if (openId) { paintTake(); paintReel(); } });
  let first = true;
  store.on('doc', () => {
    if (!first) return;
    first = false;
    // a reload in image mode: come straight back into it
    if (isImage()) {
      store.state.mode = 'video';
      setMode('image', { animate: false, restoring: true });
    }
  });
  const onLayout = () => { if (openId) placeTake(); placeCaption(); };
  autosize(); renderRefs(); renderTakes();
  chat?.setTakesView?.(takesBlock);
  // a frame or reference in an image request opens as its take (Use this camera and the rest are in its ⋯)
  // (an image the agent attached to a reply is a copy: it matches its take by the name it was sent with)
  chat?.setImageOpen?.((file, from, name, group, { chat: fromChat = false } = {}) => {
    const match = (f, n) => store.takes.find((x) => x.file && (x.file === f || x.file === n));
    if (!group) { const t = match(file, name); if (!t) return false; inputs = null; inputsChat = false; openTake(t.id, from); return true; }
    // a request's input images: the set it was sent with, in order, captures as their takes
    if (openId) return true;
    const near = [...(from?.closest('.chat-imgs')?.querySelectorAll('img') || [])];
    const imgs = group.map((g, i) => g.el || near[i]);
    inputsChat = fromChat;
    const all = group.map((g, i) => {
      const t = match(g.file, g.name);
      if (t) return t;
      const el = imgs[i], w = el?.naturalWidth, hh = el?.naturalHeight;
      return { id: `input:${g.file || g.url}`, plain: true, status: 'done', seen: true, src: g.url, name: g.name || g.file || 'image',
        file: g.url?.startsWith('/images/') ? g.file : null, aspect: w && hh ? `${w}:${hh}` : '1:1', width: w, height: hh };
    });
    // the same take sent in two replies is one stop in the set (its first place), so stepping never stalls on it
    const at = Math.max(0, imgs.indexOf(from) >= 0 ? imgs.indexOf(from) : group.findIndex((g) => g.file === file));
    const first = all.map((t, i) => all.findIndex((x) => x.id === t.id) === i);
    inputs = all.filter((_, i) => first[i]); inputEls = imgs.filter((_, i) => first[i]);
    openTake(all[at].id, from); return true;
  });

  return { barSeg, setMode, onLayout, toggle: () => setMode(isImage() ? 'video' : 'image'), dock, openTake };
}
