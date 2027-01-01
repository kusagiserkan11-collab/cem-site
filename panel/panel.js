// Cew moderasyon paneli. Yetki kontrolü sunucudadır: panel yalnızca moderatör olarak tanımlı hesaplarda veri alır
// (supabase/schema.sql, mod_* işlevleri). Kullanıcıdan gelen hiçbir metin HTML olarak yorumlanmaz (yalnızca textContent).
(function () {
  'use strict';
  // Başka bir sayfanın içine gömülmüşse hiç açılmaz (tıklama tuzağına karşı)
  if (window.top !== window.self) { document.body.replaceChildren(); return; }
  const cfg = window.CEW_CONFIG;
  const sb = window.supabase.createClient(cfg.url, cfg.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } });
  const $ = (id) => document.getElementById(id);

  const CONTEXT = { profil: 'Profil', mesaj: 'Mesaj', story: 'Hikâye', arama: 'Arama' };
  const REASON = { sahte_profil: 'Sahte profil', taciz: 'Taciz', uygunsuz_icerik: 'Uygunsuz içerik', yas_alti_supheli: '18 yaş altı şüphesi', diger: 'Diğer' };
  const STATUS = { open: 'Açık', reviewing: 'İncelemede', actioned: 'İşlem yapıldı', dismissed: 'Haksız bulundu' };
  const PHOTO = { pending: 'Beklemede', approved: 'Onaylı', rejected: 'Reddedildi' };
  const VERIFY_REASON = { farkli_kisi: 'Farklı kişi', yuz_gorunmuyor: 'Yüz görünmüyor', hareket_yok: 'Hareket yapılmamış' };
  const CATEGORY = { kufur: 'Küfür', nefret: 'Nefret', cinsel: 'Cinsel', siddet: 'Şiddet', cocuk: 'Çocuk güvenliği' };

  // Güvenli DOM üretici: metinler textContent ile yazılır
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === false || v == null) continue;
      if (k === 'class') el.className = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    return el;
  }
  const pill = (text, cls) => h('span', { class: 'pill' + (cls ? ' ' + cls : '') }, text);

  let toastTimer;
  function toast(msg, bad) {
    const t = $('toast');
    if (waiting) flush(); // bekleyen karar varsa mesajın altında kalmasın, hemen yazılır
    t.textContent = msg; t.className = 'toast' + (bad ? ' bad' : ''); t.hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, bad ? 6000 : 3000);
  }
  // Geri alınabilir karar: 6 saniye beklenir, sonra sunucuya yazılır. Başka işe geçilirse ya da sayfa arka plana düşerse hemen yazılır.
  let waiting = null;
  async function flush() {
    const w = waiting; if (!w) return;
    waiting = null; clearTimeout(w.timer); $('toast').hidden = true;
    try { await w.run(); if (w.done) w.done(); } catch (e) { w.undo(); toast(e.message, true); }
  }
  async function later(msg, run, undo, done) {
    await flush();
    const w = { run, undo, done, timer: setTimeout(flush, 6000) };
    waiting = w;
    clearTimeout(toastTimer);
    const t = $('toast');
    t.className = 'toast'; t.hidden = false;
    t.replaceChildren(h('span', {}, msg), h('button', { class: 'undo', onclick: () => { if (waiting !== w) return; waiting = null; clearTimeout(w.timer); undo(); toast('Geri alındı, hiçbir şey değişmedi.'); } }, 'Geri al'));
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });

  // Önce güvenlik: 18 yaş altı, sonra tehdit ve ifşa. Uygulama bu ikisini "diger" sebebiyle, adı açıklamanın başında gönderir.
  const NAMED = /^(Tehdit veya şantaj|Nefret söylemi|Kimliğimi ya da inancımı ifşa etti)(?::\s*|$)/;
  function urgency(reason, details) {
    if (reason === 'yas_alti_supheli') return 0;
    return /^(Tehdit|Kimliğimi)/.test(details || '') ? 1 : 2;
  }
  function reasonText(reason, details) {
    const m = reason === 'diger' && NAMED.exec(details || '');
    return m ? m[1] : REASON[reason] || reason;
  }

  async function rpc(name, args) {
    const { data, error } = await sb.rpc(name, args);
    if (error) throw new Error(error.message || 'İşlem başarısız');
    return data;
  }
  function ageOf(ts) {
    const min = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 60000));
    if (min < 60) return { text: `${min} dk`, old: false };
    if (min < 1440) return { text: `${Math.floor(min / 60)} sa`, old: false };
    return { text: `${Math.floor(min / 1440)} gün`, old: true };
  }
  const fmt = (ts) => new Date(ts).toLocaleString('tr-TR', { dateStyle: 'short', timeStyle: 'short' });
  function zoom(url) { if (!url) return; $('lightboxImg').src = url; $('lightbox').hidden = false; }
  $('lightbox').addEventListener('click', () => { $('lightbox').hidden = true; $('lightboxImg').removeAttribute('src'); });

  // İmzalı fotoğraf adresleri (moderatör her fotoğrafı okuyabilir)
  async function signed(paths) {
    const out = {};
    if (!paths.length) return out;
    const { data } = await sb.storage.from('photos').createSignedUrls(paths, 3600);
    (data || []).forEach((x) => { if (x.signedUrl) out[x.path] = x.signedUrl; });
    return out;
  }
  // Sesli mesaj kayıtları: moderatör yalnızca "mesaj" şikayeti olan sohbetin kayıtlarını açabilir (sunucu kuralı, can_hear_voice)
  async function signedVoice(paths, bucket = 'voice') {
    const out = {};
    if (!paths.length) return out;
    const { data } = await sb.storage.from(bucket).createSignedUrls(paths, bucket === 'verify' ? 3600 : 600);
    (data || []).forEach((x) => { if (x.signedUrl) out[x.path] = x.signedUrl; });
    return out;
  }
  function voiceBox(url) {
    return url ? h('audio', { controls: true, preload: 'none', src: url }) : h('span', { class: 'muted' }, '(sesli mesaj, dosya açılamadı)');
  }
  // Tek seferlik fotoğraf: yalnızca açık "mesaj" şikayeti varken görünür (sunucu kuralı, can_view_once). Alıcı kapattıysa dosya silinmiştir.
  function onceBox(url) {
    return url
      ? h('div', {}, h('div', { class: 'muted' }, 'Tek seferlik fotoğraf'), h('img', { src: url, alt: 'Tek seferlik fotoğraf', class: 'once' }))
      : h('span', { class: 'muted' }, '(tek seferlik fotoğraf; açılıp kapatıldığı için silinmiş ya da şikayet kapanmış)');
  }
  function photoBox(url, status, label) {
    const box = h('div', { class: 'photo ' + (status || ''), onclick: () => zoom(url) });
    if (url) box.append(h('img', { src: url, alt: '' }));
    if (label) box.append(h('span', { class: 'st pill' + (status === 'rejected' ? ' red' : status === 'approved' ? ' green' : ' orange') }, label));
    return box;
  }

  // ---------- Giriş ----------
  // Giriş e-posta koduyla (24 Aralık 2026'dan beri uygulamayla aynı). Geçiş döneminde eski moderatör hesabı bir test
  // telefon numarası olduğu için "@" içermeyen giriş telefon olarak denenir (test listesindeki numaraya mesaj gitmez).
  // Panel yeni kullanıcı açmaz: yalnızca var olan hesaplara kod gönderilir.
  const toE164 = (raw) => { const d = String(raw).replace(/\D/g, '').replace(/^90/, '').replace(/^0/, ''); return d.length === 10 ? '+90' + d : null; };
  const toEmail = (raw) => { const e = String(raw).trim().toLowerCase(); return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) ? e : null; };
  let login = null; // { email } ya da { phone }
  $('sendCode').addEventListener('click', async () => {
    const raw = $('phone').value;
    const email = toEmail(raw);
    const phone = email ? null : toE164(raw);
    $('loginMsg').textContent = '';
    if (!email && !phone) { $('loginMsg').textContent = 'E-posta adresinizi yazın.'; return; }
    $('sendCode').disabled = true;
    const { error } = email
      ? await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } })
      : await sb.auth.signInWithOtp({ phone });
    $('sendCode').disabled = false;
    if (error) { $('loginMsg').textContent = /rate|seconds/i.test(error.message) ? 'Çok sık kod istediniz, biraz bekleyin.' : 'Kod gönderilemedi.'; return; }
    login = email ? { email } : { phone };
    $('codeBox').hidden = false; $('code').focus();
  });
  $('verify').addEventListener('click', async () => {
    $('loginMsg').textContent = '';
    if (!login) return;
    $('verify').disabled = true;
    const token = $('code').value.replace(/\D/g, '');
    const { error } = login.email
      ? await sb.auth.verifyOtp({ email: login.email, token, type: 'email' })
      : await sb.auth.verifyOtp({ phone: login.phone, token, type: 'sms' });
    $('verify').disabled = false;
    if (error) { $('loginMsg').textContent = 'Kod hatalı.'; return; }
    start();
  });
  $('logout').addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); });

  // ---------- Açılış ----------
  let state = { tab: 'reports', filter: 'open', selected: null };
  async function start() {
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { $('login').hidden = false; $('app').hidden = true; $('logout').hidden = true; return; }
    $('login').hidden = true;
    let isMod = false;
    try { isMod = await rpc('is_moderator'); } catch (_e) { isMod = false; }
    if (!isMod) {
      await sb.auth.signOut();
      $('login').hidden = false; $('app').hidden = true; $('logout').hidden = true; $('codeBox').hidden = true;
      $('loginMsg').textContent = 'Bu hesap moderatör olarak tanımlı değil.';
      return;
    }
    $('who').textContent = session.user.email || (session.user.phone ? '+' + session.user.phone.replace(/^\+/, '') : '');
    $('logout').hidden = false; $('app').hidden = false;
    await refresh();
    setInterval(() => { if (document.visibilityState === 'visible') refreshCounts(); }, 60000);
  }

  let counts = { reports: 0, photos: 0, stories: 0, verify: 0, oldReports: 0 };
  async function refreshCounts() {
    try {
      const open = await rpc('mod_reports', { p_status: 'open', p_limit: 200 });
      const photos = await rpc('mod_pending_photos', { p_limit: 100 });
      const stories = await rpc('mod_pending_stories', { p_limit: 100 });
      const verify = await rpc('mod_pending_verifications', { p_limit: 100 });
      counts = { verify: verify.length, reports: open.length, photos: photos.length, stories: stories.length, oldReports: open.filter((r) => ageOf(r.report_created_at).old).length };
      renderTabs();
    } catch (e) { toast(e.message, true); }
  }
  function renderTabs() {
    const tabs = [['reports', 'Şikayetler', counts.reports], ['photos', 'Fotoğraflar', counts.photos], ['stories', 'Hikâyeler', counts.stories], ['verify', 'Onaylı profil', counts.verify], ['suspended', 'Askıdaki hesaplar', 0], ['terms', 'Yasaklı terimler', 0], ['quiz', 'Üyelik sınavı', 0]];
    const nav = $('tabs'); nav.replaceChildren();
    for (const [id, label, n] of tabs) {
      nav.append(h('button', { class: 'tab' + (state.tab === id ? ' on' : ''), onclick: () => { state.tab = id; state.selected = null; refresh(); } }, label, n ? h('span', { class: 'badge' }, n) : null));
    }
    const a = $('alert');
    if (counts.oldReports > 0) { a.hidden = false; a.textContent = `${counts.oldReports} şikayet 24 saatten eski. Mağaza kuralları şikayetlere zamanında yanıt verilmesini ister.`; } else a.hidden = true;
  }
  async function refresh() {
    await flush();
    await refreshCounts();
    const view = $('view'); view.replaceChildren(h('p', { class: 'muted' }, 'Yükleniyor...'));
    try {
      if (state.tab === 'reports') await viewReports();
      else if (state.tab === 'photos') await viewPhotos();
      else if (state.tab === 'stories') await viewStories();
      else if (state.tab === 'verify') await viewVerify();
      else if (state.tab === 'suspended') await viewSuspended();
      else if (state.tab === 'quiz') await viewQuiz();
      else await viewTerms();
    } catch (e) { view.replaceChildren(h('p', { class: 'error' }, e.message)); }
  }

  // ---------- Şikayetler ----------
  async function viewReports() {
    const rows = await rpc('mod_reports', { p_status: state.filter, p_limit: 100 });
    if (state.filter === 'open') rows.sort((a, b) => urgency(a.report_reason, a.report_details) - urgency(b.report_reason, b.report_details)); // eşitlikte en eski üstte kalır
    const view = $('view');
    const filter = h('select', { onchange: (e) => { state.filter = e.target.value; state.selected = null; refresh(); } },
      ['open', 'closed', 'all'].map((v) => h('option', { value: v, selected: state.filter === v }, { open: 'Açık ve incelemede', closed: 'Kapanmış', all: 'Hepsi' }[v])));
    const bar = h('div', { class: 'row' }, h('strong', {}, 'Durum:'), filter, h('button', { class: 'small', onclick: refresh }, 'Yenile'), h('span', { class: 'muted' }, state.filter === 'open' ? 'Önce 18 yaş altı ve tehdit, sonra en eskiler.' : 'En eski şikayet en üstte.'));
    if (!rows.length) { view.replaceChildren(bar, h('p', { class: 'empty' }, 'Bu listede şikayet yok.')); return; }
    const body = h('tbody', {}, rows.map((r) => {
      const age = ageOf(r.report_created_at);
      const open = r.report_status === 'open' || r.report_status === 'reviewing';
      const hot = open && urgency(r.report_reason, r.report_details) < 2;
      const detail = String(r.report_details || '').replace(NAMED, '');
      return h('tr', { 'data-id': r.report_id, class: 'click' + (hot ? ' hot' : '') + (String(state.selected) === String(r.report_id) ? ' sel' : ''), onclick: () => openDetail(r.report_id) },
        h('td', { class: age.old ? 'old' : '' }, age.text),
        h('td', { class: 'wide' }, CONTEXT[r.report_context] || r.report_context),
        h('td', {}, h('strong', { class: hot ? 'old' : '' }, reasonText(r.report_reason, r.report_details)), detail ? h('div', { class: 'kv' }, detail.length > 70 ? detail.slice(0, 70) + '…' : detail) : null),
        h('td', {}, r.reported_name || '(silinmiş)', r.reported_suspended ? pill('askıda', 'red') : null, r.total_against > 1 ? pill(`${r.total_against} şikayet`, 'orange') : null),
        h('td', { class: 'wide' }, r.reporter_name || '(silinmiş)'),
        h('td', {}, STATUS[r.report_status] || r.report_status));
    }));
    const table = h('table', {}, h('thead', {}, h('tr', {}, ['Yaş', 'Bağlam', 'Sebep', 'Şikayet edilen', 'Şikayet eden', 'Durum'].map((t, i) => h('th', { class: i === 1 || i === 4 ? 'wide' : '' }, t)))), body);
    view.replaceChildren(bar, table, h('div', { id: 'detailBox' }));
    if (state.selected) openDetail(state.selected);
  }

  // Yazılmış not ve seçimler, başka şikayete bakıp dönünce kaybolmaz (sayfa kapanana kadar)
  const drafts = {};
  async function openDetail(id) {
    await flush();
    state.selected = id;
    document.querySelectorAll('tr.click').forEach((tr) => tr.classList.toggle('sel', tr.dataset.id === String(id)));
    const box = $('detailBox'); if (!box) return;
    box.replaceChildren(h('p', { class: 'muted' }, 'Ayrıntı yükleniyor...'));
    let d;
    try { d = await rpc('mod_report_detail', { p_report: id }); } catch (e) { box.replaceChildren(h('p', { class: 'error' }, e.message)); return; }
    const urls = await signed([...(d.photos || []).map((p) => p.path), ...(d.stories || []).map((s) => s.photo_path).filter(Boolean)]);
    const vurls = await signedVoice((d.messages || []).filter((m) => m.kind === 'voice' && m.media_path).map((m) => m.media_path));
    const ourls = await signedVoice((d.messages || []).filter((m) => m.kind === 'once' && m.media_path).map((m) => m.media_path), 'once');
    const rep = d.report, who = d.reported;
    const closed = rep.status === 'actioned' || rep.status === 'dismissed';

    const profile = h('div', { class: 'card' },
      h('h3', {}, who ? who.name : '(hesap silinmiş)', who && who.suspended ? pill('askıda', 'red') : null),
      who ? h('div', { class: 'kv' }, `${who.age} yaş · ${{ kadin: 'Kadın', erkek: 'Erkek', diger: 'Diğer' }[who.gender] || who.gender} · üyelik ${fmt(who.joined)}`) : null,
      who ? h('p', {}, who.bio ? who.bio : h('span', { class: 'muted' }, '(bio boş)')) : null,
      who && who.interests && who.interests.length ? h('div', {}, who.interests.map((t) => pill(t))) : null,
      (d.prompts || []).length ? [h('h3', {}, 'Soru-cevap kartları'),
        h('div', {}, d.prompts.map((x) => h('p', {}, h('span', { class: 'kv' }, x.question), h('br', {}), '“', x.answer, '”')))] : null,
      h('h3', {}, 'Fotoğraflar'),
      (d.photos || []).length ? h('div', { class: 'photos' }, d.photos.map((p) => photoBox(urls[p.path], p.status, PHOTO[p.status]))) : h('p', { class: 'muted' }, 'Fotoğraf yok.'),
      h('h3', {}, 'Hikâyeler'),
      (d.stories || []).length
        ? h('div', {}, d.stories.map((s) => h('div', {},
            s.photo_path ? h('div', { class: 'photos' }, photoBox(urls[s.photo_path], s.status, PHOTO[s.status])) : null,
            h('p', {}, s.body ? ['“', s.body, '” '] : null, h('span', { class: 'kv' }, fmt(s.at)), s.expired ? pill('süresi doldu, kanıt olarak tutuluyor', 'orange') : null),
            s.photo_path && s.status === 'approved' && !s.expired ? h('button', { class: 'small danger', onclick: async () => {
              if (!confirm('Bu hikâye herkesten kaldırılsın mı?')) return;
              try { await rpc('mod_review_story', { p_story: s.id, p_status: 'rejected' }); toast('Hikâye kaldırıldı, artık kimse göremez.'); openDetail(id); } catch (e) { toast(e.message, true); }
            } }, 'Hikâyeyi kaldır') : null)))
        : h('p', { class: 'muted' }, 'Hikâye yok.'));

    const info = h('div', { class: 'card' },
      h('h3', {}, `Şikayet #${rep.id}`),
      h('div', {}, pill(CONTEXT[rep.context] || rep.context), pill(reasonText(rep.reason, rep.details), urgency(rep.reason, rep.details) < 2 ? 'red' : 'orange'), pill(STATUS[rep.status] || rep.status, closed ? 'green' : 'red')),
      who ? h('p', {}, 'Şikayet edilen: ', h('strong', {}, `${who.name}, ${who.age} yaş`), who.suspended ? pill('askıda', 'red') : null) : null,
      h('p', { class: 'kv' }, `Şikayet eden: ${d.reporter ? d.reporter.name : '(silinmiş)'} · ${fmt(rep.created_at)}`),
      rep.details ? h('p', {}, '“', rep.details, '”') : h('p', { class: 'muted' }, '(açıklama yazılmamış)'),
      rep.context === 'mesaj' ? [h('h3', {}, 'Son mesajlar'), (d.messages || []).length
        ? h('div', { class: 'msgs' }, d.messages.map((m) => h('div', { class: 'msg ' + m.from }, m.kind === 'voice' ? voiceBox(vurls[m.media_path]) : m.kind === 'once' ? onceBox(ourls[m.media_path]) : m.body, h('small', {}, `${m.from === 'reported' ? 'Şikayet edilen' : 'Şikayet eden'} · ${fmt(m.at)}`))))
        : h('p', { class: 'muted' }, 'Mesaj bulunamadı.')] : null,
      rep.context === 'arama' ? [h('h3', {}, 'Son aramalar (ses ve görüntü kaydedilmez)'), (d.calls || []).length
        ? h('div', { class: 'msgs' }, d.calls.map((cl) => h('div', { class: 'msg ' + cl.from },
            `${cl.kind === 'video' ? 'Görüntülü' : 'Sesli'} · ${{ ringing: 'çalıyor', accepted: 'açık', declined: 'reddedildi', missed: 'cevapsız', canceled: 'iptal', ended: 'bitti' }[cl.status] || cl.status}`
              + (cl.answered_at && cl.ended_at ? ` · ${Math.max(1, Math.round((new Date(cl.ended_at) - new Date(cl.answered_at)) / 60000))} dk` : ''),
            h('small', {}, `${cl.from === 'reported' ? 'Arayan: şikayet edilen' : 'Arayan: şikayet eden'} · ${fmt(cl.at)}`))))
        : h('p', { class: 'muted' }, 'Arama kaydı bulunamadı.')] : null,
      (d.other_reports || []).length ? [h('h3', {}, 'Bu kişiye ait diğer şikayetler'), h('div', {}, d.other_reports.map((o) => h('button', { class: 'small', onclick: () => openDetail(o.id) }, `#${o.id} ${REASON[o.reason] || o.reason}, ${STATUS[o.status] || o.status}`)))] : null,
      closed
        ? h('p', { class: 'kv' }, `Kapatıldı: ${rep.resolved_at ? fmt(rep.resolved_at) : ''}${rep.resolution_note ? ' · Not: ' + rep.resolution_note : ''}`)
        : actionForm(rep, who));
    box.replaceChildren(h('div', { class: 'detail' }, info, profile)); // telefonda önce şikayet ve karar, sonra profil
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function actionForm(rep, who) {
    const note = h('textarea', { placeholder: 'Karar notu (isteğe bağlı, kayda geçer)', maxlength: '500' });
    const suspend = h('input', { type: 'checkbox' });
    const photos = h('input', { type: 'checkbox' });
    const bio = h('input', { type: 'checkbox' });
    const draft = drafts[rep.id] || {};
    note.value = draft.note || ''; suspend.checked = !!draft.suspend; photos.checked = !!draft.photos; bio.checked = !!draft.bio;
    const keep = () => { drafts[rep.id] = { note: note.value, suspend: suspend.checked, photos: photos.checked, bio: bio.checked }; };
    for (const el of [note, suspend, photos, bio]) el.addEventListener('input', keep);
    const checks = h('div', { class: 'checks' },
      h('label', {}, suspend, 'Hesabı askıya al (profil, eşleşme ve sohbet kapanır)'),
      h('label', {}, photos, 'Fotoğraflarını ve hikâyelerini reddet'),
      h('label', {}, bio, 'Bio\'yu ve soru-cevap kartlarını temizle'));
    async function resolve(decision) {
      const anyAction = suspend.checked || photos.checked || bio.checked;
      if (decision === 'dismissed' && anyAction) { toast('Haksız bulunan şikayette işlem seçilemez.', true); return; }
      if (decision === 'actioned' && !anyAction && !confirm('Hiçbir işlem seçilmedi. Şikayet yine de "ihlal var" olarak kapatılsın mı?')) return;
      const name = who ? who.name : 'Bu kişi';
      const what = [suspend.checked && 'hesabı askıya alınacak', photos.checked && 'bütün fotoğrafları ve hikâyeleri reddedilecek', bio.checked && "bio'su ve kartları silinecek"].filter(Boolean);
      if (what.length && !confirm(`${name}:\n- ${what.join('\n- ')}\n\nDevam edilsin mi?`)) return;
      if (decision === 'dismissed') {
        const risk = urgency(rep.reason, rep.details) < 2 ? `Bu bir "${reasonText(rep.reason, rep.details)}" şikayeti. ` : '';
        if (!confirm(`${risk}${name} için hiçbir işlem yapılmadan "haksız" olarak kapatılacak. Emin misiniz?`)) return;
        const val = note.value;
        state.selected = null; $('detailBox').replaceChildren();
        const tr = document.querySelector('tr.sel'); if (tr) tr.hidden = true;
        later('Haksız olarak kapatıldı.', () => rpc('mod_resolve', { p_report: rep.id, p_decision: decision, p_note: val, p_suspend: false, p_reject_photos: false, p_clear_bio: false }),
          () => { if (tr) tr.hidden = false; openDetail(rep.id); }, () => { delete drafts[rep.id]; if (tr) tr.remove(); refreshCounts(); });
        return;
      }
      try {
        await rpc('mod_resolve', { p_report: rep.id, p_decision: decision, p_note: note.value, p_suspend: suspend.checked, p_reject_photos: photos.checked, p_clear_bio: bio.checked });
        delete drafts[rep.id]; state.selected = null; await refresh();
        toast(what.length ? `Şikayet kapatıldı. ${name}: ${what.join(', ').replace(/alınacak/g, 'alındı').replace(/reddedilecek/g, 'reddedildi').replace(/silinecek/g, 'silindi')}.` : 'Şikayet kapatıldı, işlem yapılmadı.');
      } catch (e) { toast(e.message, true); }
    }
    return h('div', {}, h('h3', {}, 'Karar'), note, checks,
      h('div', { class: 'actions' },
        rep.status === 'open' ? h('button', { onclick: async () => { try { await rpc('mod_claim', { p_report: rep.id }); const chosen = suspend.checked || photos.checked || bio.checked; await refresh(); toast(chosen ? 'İncelemeye alındı. Seçtiğin işlemler HENÜZ uygulanmadı, uygulamak için "İhlal var"a bas.' : 'İncelemeye alındı.', chosen); } catch (e) { toast(e.message, true); } } }, 'İncelemeye al') : null,
        h('button', { onclick: () => resolve('dismissed') }, 'Haksız, kapat'),
        h('button', { class: 'danger full', onclick: () => resolve('actioned') }, 'İhlal var, kapat')));
  }

  // ---------- Fotoğraflar ----------
  async function viewPhotos() {
    const rows = await rpc('mod_pending_photos', { p_limit: 60 });
    // Onaylı profilin yeni fotoğrafı, işaretin verildiği fotoğraflarla yan yana gösterilir
    const refs = Object.fromEntries((rows.length ? await rpc('mod_verified_profiles', { p_users: rows.map((r) => r.photo_user) }) : []).map((x) => [x.v_user, x.v_photos]));
    const view = $('view');
    const bar = h('div', { class: 'row' }, h('strong', {}, 'Onay bekleyen fotoğraflar'), h('button', { class: 'small', onclick: refresh }, 'Yenile'), h('span', { class: 'muted' }, 'Onaylanana kadar başkaları göremez.'));
    if (!rows.length) { view.replaceChildren(bar, h('p', { class: 'empty' }, 'Onay bekleyen fotoğraf yok.')); return; }
    const urls = await signed([...rows.map((r) => r.photo_path), ...rows.flatMap((r) => refs[r.photo_user] || [])]);
    const grid = h('div', { class: 'grid' }, rows.map((r) => {
      const card = h('div', { class: 'pcard' }, photoBox(urls[r.photo_path], 'pending', null), h('div', { class: 'kv' }, `${r.user_name} · ${ageOf(r.photo_created_at).text} önce`),
        refs[r.photo_user] ? [h('p', { class: 'kv' }, 'Onaylı profil. Aynı kişi mi? Değilse reddet.'), h('div', { class: 'photos refs' }, refs[r.photo_user].map((p) => photoBox(urls[p], 'approved', null)))] : null);
      const act = (status) => async () => {
        card.hidden = true;
        later(`${r.user_name}: fotoğraf ${status === 'approved' ? 'onaylandı' : 'reddedildi'}.`, () => rpc('mod_review_photo', { p_photo: r.photo_id, p_status: status }), () => { card.hidden = false; }, () => { card.remove(); refreshCounts(); });
      };
      card.append(h('div', { class: 'btns' }, h('button', { class: 'ok small', onclick: act('approved') }, 'Onayla'), h('button', { class: 'danger small', onclick: act('rejected') }, 'Reddet')));
      return card;
    }));
    view.replaceChildren(bar, grid);
  }

  // ---------- Hikâyeler (onaylanınca 24 saat bütün üyelere görünür) ----------
  async function viewStories() {
    const rows = await rpc('mod_pending_stories', { p_limit: 60 });
    const view = $('view');
    const bar = h('div', { class: 'row' }, h('strong', {}, 'Onay bekleyen hikâyeler'), h('button', { class: 'small', onclick: refresh }, 'Yenile'), h('span', { class: 'muted' }, 'Onaylayınca 24 saat boyunca bütün üyelere görünür. 3 gün incelenmeyen hikâye kendiliğinden silinir.'));
    if (!rows.length) { view.replaceChildren(bar, h('p', { class: 'empty' }, 'Onay bekleyen hikâye yok.')); return; }
    const urls = await signed(rows.map((r) => r.story_path));
    const grid = h('div', { class: 'grid' }, rows.map((r) => {
      const card = h('div', { class: 'pcard' }, photoBox(urls[r.story_path], 'pending', null), h('div', { class: 'kv' }, `${r.user_name} · ${ageOf(r.story_created_at).text} önce`), r.story_body ? h('p', {}, '“', r.story_body, '”') : null);
      const act = (status) => async () => {
        card.hidden = true;
        later(`${r.user_name}: hikâye ${status === 'approved' ? 'yayına alınıyor' : 'reddedildi'}.`, () => rpc('mod_review_story', { p_story: r.story_id, p_status: status }), () => { card.hidden = false; }, () => { card.remove(); refreshCounts(); });
      };
      card.append(h('div', { class: 'btns' }, h('button', { class: 'ok small', onclick: act('approved') }, 'Onayla'), h('button', { class: 'danger small', onclick: act('rejected') }, 'Reddet')));
      return card;
    }));
    view.replaceChildren(bar, grid);
  }

  // ---------- Onaylı profil (video ile fotoğrafları karşılaştırma) ----------
  async function viewVerify() {
    const [rows, done] = await Promise.all([rpc('mod_pending_verifications', { p_limit: 40 }), rpc('mod_verified_profiles')]);
    const view = $('view');
    const bar = h('div', { class: 'row' }, h('strong', {}, 'Onay bekleyen videolar'), h('button', { class: 'small', onclick: refresh }, 'Yenile'),
      h('span', { class: 'muted' }, 'Videodaki kişi fotoğraflardakiyle aynı mı ve istenen hareketi yapıyor mu? Karar verince video silinir. 7 gün incelenmeyen video kendiliğinden silinir.'));
    const urls = await signed(rows.flatMap((r) => r.v_photos.map((p) => p.path)));
    const vurls = await signedVoice(rows.map((r) => r.v_path), 'verify');
    const cards = rows.map((r) => {
      const card = h('div', { class: 'card vcard' });
      const reason = h('select', { 'aria-label': 'Red sebebi' }, h('option', { value: '' }, 'Red sebebi seç'), Object.entries(VERIFY_REASON).map(([k, t]) => h('option', { value: k }, t)));
      const act = (status) => async () => {
        if (status === 'rejected' && !reason.value) { toast('Önce red sebebini seç.', true); return; }
        try {
          await rpc('mod_review_verification', { p_user: r.v_user, p_path: r.v_path, p_status: status, p_reason: status === 'rejected' ? reason.value : null, p_photos: r.v_photos.map((p) => p.path) });
          // Silinemezse depolama süpürgesi siler
          const { error } = await sb.storage.from('verify').remove([r.v_path]);
          toast((status === 'approved' ? 'Profil onaylandı, ' : 'Reddedildi, ') + (error ? 'video birazdan silinecek.' : 'video silindi.')); refresh();
        } catch (e) { toast(e.message, true); }
      };
      const url = vurls[r.v_path];
      card.append(
        h('h3', {}, `${r.v_name}, ${r.v_age}`),
        h('p', {}, 'İstenen hareket: ', h('strong', {}, r.v_task)),
        h('p', { class: 'kv' }, `${{ kadin: 'Kadın', erkek: 'Erkek', diger: 'Diğer' }[r.v_gender] || r.v_gender} · ${ageOf(r.v_at).text} önce gönderildi`),
        h('div', { class: 'compare' },
          h('div', {}, h('div', { class: 'kv' }, 'Video'),
            url ? h('video', { src: url, controls: true, playsinline: true, preload: 'metadata' }) : h('p', { class: 'error' }, 'Video dosyası açılamadı.'),
            url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'Video oynamıyorsa yeni sekmede aç') : null),
          h('div', {}, h('div', { class: 'kv' }, 'Fotoğrafları (büyütmek için dokun)'),
            h('div', { class: 'photos' }, r.v_photos.map((p) => photoBox(urls[p.path], p.status, PHOTO[p.status]))))),
        h('div', { class: 'actions' }, h('button', { class: 'ok', onclick: act('approved') }, 'Aynı kişi, onayla'), reason, h('button', { class: 'danger', onclick: act('rejected') }, 'Reddet')));
      return card;
    });
    const table = done.length ? h('table', {}, h('thead', {}, h('tr', {}, ['Hesap', 'Onaylandı', ''].map((t) => h('th', {}, t)))),
      h('tbody', {}, done.map((r) => h('tr', {}, h('td', {}, r.v_name), h('td', {}, fmt(r.v_since)),
        h('td', {}, h('button', { class: 'small danger', onclick: async () => {
          if (!confirm(`${r.v_name} için onay işareti kaldırılsın mı?`)) return;
          try { await rpc('mod_unverify', { p_user: r.v_user }); toast('Onay kaldırıldı.'); refresh(); } catch (e) { toast(e.message, true); }
        } }, 'Onayı kaldır')))))) : h('p', { class: 'empty' }, 'Henüz onaylı profil yok.');
    view.replaceChildren(bar, ...(cards.length ? cards : [h('p', { class: 'empty' }, 'Bekleyen video yok.')]), h('h3', {}, `Onaylı profiller (${done.length})`), table);
  }

  // ---------- Askıdaki hesaplar ----------
  async function viewSuspended() {
    const rows = await rpc('mod_suspended_users');
    const view = $('view');
    const bar = h('div', { class: 'row' }, h('strong', {}, 'Askıdaki hesaplar'), h('button', { class: 'small', onclick: refresh }, 'Yenile'));
    if (!rows.length) { view.replaceChildren(bar, h('p', { class: 'empty' }, 'Askıda hesap yok.')); return; }
    const body = h('tbody', {}, rows.map((r) => h('tr', {},
      h('td', {}, r.user_name), h('td', {}, r.since ? fmt(r.since) : '-'),
      h('td', {}, h('button', { class: 'small', onclick: async () => {
        const note = prompt(`${r.user_name} için askısı kaldırılacak: profili ve sohbetleri yeniden açılır.\n\nNot (isteğe bağlı):`, '');
        if (note === null) return;
        try { await rpc('mod_set_suspended', { p_user: r.user_id, p_suspended: false, p_note: note }); toast('Askı kaldırıldı.'); refresh(); } catch (e) { toast(e.message, true); }
      } }, 'Askıyı kaldır')))));
    view.replaceChildren(bar, h('table', {}, h('thead', {}, h('tr', {}, ['Hesap', 'Askıya alındı', ''].map((t) => h('th', {}, t)))), body));
  }

  // ---------- Yasaklı terimler ----------
  const COMMON = new Set('ama ben sen biz siz onlar bir bana sana için çok var yok evet hayır tamam selam merhaba nasılsın iyi iyiyim güzel seni beni kahve çay bugün yarın şimdi sonra gibi kadar daha olur olmaz değil neden nasıl nerede zaman teşekkürler lütfen canım alevi dede cem semah deyiş türkü'.split(' '));
  async function viewTerms() {
    const rows = await rpc('mod_terms');
    const view = $('view');
    const search = h('input', { type: 'search', placeholder: 'Terimlerde ara' });
    const term = h('input', { placeholder: 'Yeni terim', maxlength: '60' });
    const mode = h('select', {}, h('option', { value: 'word' }, 'Sözcük olarak (önerilir)'), h('option', { value: 'sub' }, 'Birleşik metinde (en az 6 harf)'));
    const cat = h('select', {}, Object.entries(CATEGORY).map(([k, v]) => h('option', { value: k }, v)));
    const add = h('button', { class: 'primary', onclick: async () => {
      const word = term.value.trim(); const plain = word.toLocaleLowerCase('tr');
      if (!word) return;
      if (rows.some((r) => r.term_text.toLocaleLowerCase('tr') === plain)) { toast('Bu terim zaten listede.', true); return; }
      if (plain.replace(/[^\p{L}]/gu, '').length < (mode.value === 'sub' ? 6 : 3)) { toast(mode.value === 'sub' ? 'Birleşik türde en az 6 harf gerekir.' : 'En az 3 harf gerekir: kısa terim normal mesajları da engeller.', true); return; }
      if (COMMON.has(plain)) { toast(`"${word}" günlük konuşmada geçen bir sözcük. Eklenirse üyeler yazışamaz.`, true); return; }
      if (!confirm(`Bundan sonra içinde "${word}" geçen mesaj, bio, kart ve hikâye ${mode.value === 'sub' ? '(başka sözcüğün içinde geçse bile) ' : ''}reddedilecek. Eklensin mi?`)) return;
      try { await rpc('mod_term_add', { p_term: term.value, p_mode: mode.value, p_category: cat.value }); toast('Terim eklendi, filtre hemen uyguluyor.'); refresh(); } catch (e) { toast(/unique|duplicate/i.test(e.message) ? 'Bu terim zaten listede.' : /check/i.test(e.message) ? 'Terim geçersiz (sub türü için en az 6 harf gerekir).' : e.message, true); }
    } }, 'Ekle');
    const bar = h('div', { class: 'row' }, search, term, mode, cat, add);
    const note = h('p', { class: 'muted' }, 'Filtre profil adı, bio, ilgi alanları, soru-cevap kartları, mesaj ve hikâyede çalışır. İki türde de büyük/küçük harf, Türkçe harfler, noktalama ve s1ktir gibi rakamlı yazımlar normalleştirilir. Harf harf ya da boşluklu (s.i.k.t.i.r) ve tekrarlı harfli (siiiktir) yazımları yalnızca "birleşik" türü yakalar; ama bu tür başka sözcüklerin içinde de eşleşebilir, bu yüzden yalnızca uzun ve çok özel terimlerde kullanın. Diğerlerinde "sözcük" türünü tercih edin.');
    const tbody = h('tbody');
    function paint() {
      const q = search.value.trim().toLowerCase();
      tbody.replaceChildren(...rows.filter((r) => !q || r.term_text.toLowerCase().includes(q)).map((r) => h('tr', {},
        h('td', {}, r.term_text), h('td', {}, r.term_mode === 'sub' ? 'birleşik' : 'sözcük'), h('td', {}, CATEGORY[r.term_category] || r.term_category),
        h('td', {}, h('button', { class: 'small', onclick: async () => {
          if (!confirm(`"${r.term_text}" listeden silinsin mi?`)) return;
          try { await rpc('mod_term_delete', { p_id: r.term_id }); toast('Silindi.'); refresh(); } catch (e) { toast(e.message, true); }
        } }, 'Sil')))));
    }
    search.addEventListener('input', paint); paint();
    view.replaceChildren(h('div', { class: 'row' }, h('strong', {}, `Yasaklı terimler (${rows.length})`)), note, bar,
      h('table', {}, h('thead', {}, h('tr', {}, ['Terim', 'Tür', 'Kategori', ''].map((t) => h('th', {}, t)))), tbody));
  }

  // ---------- Üyelik sınavı (soru havuzu, cevap anahtarı, ayarlar) ----------
  async function viewQuiz() {
    const [st, rows] = await Promise.all([rpc('mod_quiz_settings'), rpc('mod_quiz_questions')]);
    const view = $('view');
    const num = (val, min, max) => { const x = h('input', { type: 'number', min: String(min), max: String(max), class: 'num' }); x.value = String(val); return x; };
    const fPer = num(st.questions_per_attempt, 3, 30), fPass = num(st.pass_percent, 50, 100), fAtt = num(st.max_attempts_per_day, 1, 20);
    const fCool = num(st.cooldown_minutes, 0, 1440), fValid = num(st.pass_valid_days, 1, 90), fTime = num(st.time_limit_minutes, 5, 180);
    const activeCount = rows.filter((r) => r.q_active).length;
    async function saveSettings(enabled) {
      const per = Number(fPer.value);
      const limits = [[fPer, 'Deneme başına soru', 3, 30], [fPass, 'Geçme yüzdesi', 50, 100], [fAtt, 'Günlük deneme', 1, 20], [fCool, 'Bekleme', 0, 1440], [fValid, 'Geçme geçerliliği', 1, 90], [fTime, 'Süre', 5, 180]];
      for (const [el, name, min, max] of limits) {
        const v = el.value.trim();
        if (v === '' || !Number.isInteger(Number(v)) || Number(v) < min || Number(v) > max) { el.focus(); toast(`${name}: ${min} ile ${max} arasında bir sayı yaz.`, true); return; }
      }
      if (enabled && per > activeCount) { fPer.focus(); toast(`Havuzda ${activeCount} etkin soru var, denemede ${per} soru sorulamaz.`, true); return; }
      if (!enabled && st.enabled && !confirm('Sınav kapanınca topluluktan olmayanlar da sınavsız kaydolabilir. Kapatılsın mı?')) return;
      if (enabled && !st.enabled && !confirm(`Sınav açılınca yeni kayıtlar önce bu sınavı geçmek zorunda olacak (${per} soru, en az %${fPass.value} doğru). Soruları ve yanlış şıkları gözden geçirdiniz mi?`)) return;
      try {
        await rpc('mod_quiz_set', { p_enabled: enabled, p_per: per, p_pass: Number(fPass.value), p_attempts: Number(fAtt.value), p_cooldown: Number(fCool.value), p_valid_days: Number(fValid.value), p_time_limit: Number(fTime.value) });
        await refresh(); toast(enabled === st.enabled ? 'Ayarlar kaydedildi.' : enabled ? 'Sınav açıldı: yeni kayıtlar önce sınava girer.' : 'Sınav KAPANDI: yeni kayıtlar sınavsız yapılır.');
      } catch (e) { toast(/check/i.test(e.message) ? 'Ayar aralık dışında (soru 3-30, geçme %50-100, deneme 1-20, bekleme 0-1440 dk, geçerlilik 1-90 gün, süre 5-180 dk).' : e.message, true); }
    }
    const lbl = (text, input) => h('label', { class: 'inline' }, text, input);
    const settings = h('div', { class: 'card' },
      h('h3', {}, 'Sınav ', st.enabled ? pill('AÇIK', 'green') : pill('KAPALI', 'red')),
      h('p', { class: 'muted' }, st.enabled ? 'Yeni kayıtlar önce bu sınavı geçmek zorunda.' : 'Kapalıyken kayıt sınavsız yapılır. Açmadan önce soruları ve yanlış şıkları gözden geçirin.'),
      h('p', { class: 'kv' }, `Havuzda ${st.pool} etkin soru. Her denemede ${st.questions_per_attempt} soru sorulur; açmak için en az bu kadar etkin soru gerekir. Havuz büyüdükçe sorular ezberlenmesi zorlaşır.`),
      h('div', { class: 'row' }, lbl('Deneme başına soru', fPer), lbl('Geçme yüzdesi', fPass), lbl('Günlük deneme', fAtt)),
      h('div', { class: 'row' }, lbl('Kaldıktan sonra bekleme (dk)', fCool), lbl('Geçme geçerliliği (gün)', fValid), lbl('Süre (dk)', fTime)),
      h('div', { class: 'actions' },
        h('button', { onclick: () => saveSettings(st.enabled) }, 'Ayarları kaydet'),
        st.enabled ? h('button', { class: 'danger', onclick: () => saveSettings(false) }, 'Sınavı kapat') : h('button', { class: 'primary', onclick: () => saveSettings(true) }, 'Sınavı aç')));

    // Soru formu: ekle ya da düzenle. Boş şıklar atılır, doğru şıkkın sırası buna göre yeniden hesaplanır.
    const form = h('div', { class: 'card' });
    function paintForm(qq) {
      const prompt = h('textarea', { maxlength: '300', placeholder: 'Soru metni (5 ila 300 karakter)' }); prompt.value = qq ? qq.q_prompt : '';
      const opts = Array.from({ length: 6 }, (_, i) => { const x = h('input', { maxlength: '120', placeholder: `${i + 1}. şık${i < 2 ? ' (zorunlu)' : ''}` }); x.value = qq && qq.q_options[i] ? qq.q_options[i] : ''; return x; });
      const correct = h('select', {}, opts.map((_, i) => h('option', { value: String(i + 1), selected: qq ? qq.q_correct === i + 1 : i === 0 }, `${i + 1}. şık doğru`)));
      const act = h('input', { type: 'checkbox' }); act.checked = qq ? qq.q_active : true;
      const saveBtn = h('button', { class: 'primary', onclick: async () => {
        const list = opts.map((x) => x.value.trim());
        const ci = Number(correct.value);
        if (!list[ci - 1]) { toast('Doğru olarak işaretlenen şık boş olamaz.', true); return; }
        const filled = list.filter(Boolean);
        const newCorrect = list.slice(0, ci).filter(Boolean).length;
        try {
          await rpc('mod_quiz_save', { p_id: qq ? qq.q_id : null, p_prompt: prompt.value, p_options: filled, p_correct: newCorrect, p_active: act.checked });
          toast(qq ? 'Soru güncellendi.' : 'Soru eklendi.'); refresh();
        } catch (e) { toast(/check|quiz_options_ok/i.test(e.message) ? 'Soru geçersiz: 5 ila 300 karakterlik soru metni ve en az 2, en çok 6 farklı şık gerekir.' : e.message, true); }
      } }, qq ? 'Değişikliği kaydet' : 'Soruyu ekle');
      form.replaceChildren(h('h3', {}, qq ? `Soru #${qq.q_id} düzenle` : 'Yeni soru'), prompt,
        h('div', { class: 'opts' }, opts),
        h('div', { class: 'row' }, correct, h('label', { class: 'inline' }, act, ' Etkin')),
        h('div', { class: 'actions' }, saveBtn, qq ? h('button', { onclick: () => paintForm(null) }, 'Vazgeç') : null));
      if (qq) form.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    paintForm(null);

    const list = h('div', {}, rows.length ? rows.map((r) => h('div', { class: 'card qcard' + (r.q_active ? '' : ' off') },
      h('div', { class: 'row' }, h('strong', {}, `#${r.q_id}`), r.q_active ? pill('etkin', 'green') : pill('pasif')),
      h('p', {}, r.q_prompt),
      h('ol', {}, r.q_options.map((o, i) => h('li', { class: i + 1 === r.q_correct ? 'right' : '' }, o, i + 1 === r.q_correct ? '  (doğru)' : ''))),
      h('div', { class: 'actions' },
        h('button', { class: 'small', onclick: () => paintForm(r) }, 'Düzenle'),
        h('button', { class: 'small', onclick: async () => {
          try { await rpc('mod_quiz_save', { p_id: r.q_id, p_prompt: r.q_prompt, p_options: r.q_options, p_correct: r.q_correct, p_active: !r.q_active }); toast(r.q_active ? 'Pasifleştirildi.' : 'Etkinleştirildi.'); refresh(); } catch (e) { toast(e.message, true); }
        } }, r.q_active ? 'Pasifleştir' : 'Etkinleştir'),
        h('button', { class: 'small danger', onclick: async () => {
          if (!confirm(`#${r.q_id} numaralı soru silinsin mi?`)) return;
          try { await rpc('mod_quiz_delete', { p_id: r.q_id }); toast('Silindi.'); refresh(); } catch (e) { toast(e.message, true); }
        } }, 'Sil'))))
      : h('p', { class: 'empty' }, 'Havuzda soru yok.'));

    view.replaceChildren(
      h('div', { class: 'row' }, h('strong', {}, `Üyelik sınavı (${rows.length} soru, ${activeCount} etkin)`)),
      h('p', { class: 'muted' }, 'Cevap anahtarı yalnızca burada ve sunucuda görünür, uygulamaya hiç gönderilmez. Sunucu her denemede soruları ve şıkların sırasını karıştırır. Değişiklikler günlüğe yazılır ama soru metni ve cevaplar günlüğe girmez.'),
      settings, form, list);
  }

  start();
})();
