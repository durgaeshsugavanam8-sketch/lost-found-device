(() => {
  'use strict';

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const state = { user: null, csrf: null, page: 'overview', reports: [], matches: [], summary: null, notifications: [], unread: 0, reportFilter: 'all', reportSearch: '' };
  const modalBackdrop = $('#modalBackdrop');
  const modal = $('#modal');
  let authMode = 'login';
  let returnFocus = null;
  let pendingPhoto = null;
  let previewUrl = null;

  const escapeHtml = (value = '') => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const relativeTime = (value) => {
    const hours = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 3600000));
    if (hours < 1) return 'Just now';
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return days < 7 ? `${days}d ago` : new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(new Date(value));
  };
  const dateLabel = (value) => new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(value));
  const localDateTime = () => { const now = new Date(); return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };
  const emojiFor = (category) => ({ 'Wallets & cards': '👛', Electronics: '🎧', 'Books & stationery': '📘', 'Bottles & drinkware': '🧴', 'Clothing & accessories': '🧣', 'Keys & access cards': '🔑', Other: '📦' })[category] || '📦';
  const toneFor = (category) => ({ 'Wallets & cards': 'thumb-tan', Electronics: 'thumb-lilac', 'Books & stationery': 'thumb-blue', 'Bottles & drinkware': 'thumb-mint', 'Clothing & accessories': 'thumb-rose', 'Keys & access cards': 'thumb-yellow', Other: 'thumb-mint' })[category] || 'thumb-mint';

  async function request(path, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      if (state.csrf) headers['X-CSRF-Token'] = state.csrf;
      options.body = JSON.stringify(options.body);
    }
    const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
    const payload = response.headers.get('content-type')?.includes('application/json') ? await response.json() : {};
    if (!response.ok) {
      if (response.status === 401 && state.user) {
        state.user = null; state.csrf = null;
        showAuth();
      }
      throw new Error(payload.error || 'The server could not complete that request.');
    }
    return payload;
  }
  function toast(message, kind = 'good') {
    const node = document.createElement('div');
    node.className = `toast ${kind === 'error' ? 'toast-error' : ''}`;
    node.innerHTML = `<span aria-hidden="true">${kind === 'error' ? '!' : '✳'}</span>${escapeHtml(message)}`;
    $('#toastRegion').append(node);
    window.setTimeout(() => node.remove(), 4000);
  }
  function showAuth(message = '') {
    $('#appShell').hidden = true;
    $('#authScreen').hidden = false;
    setAuthMode(authMode);
    if (message) showAuthError(message);
  }
  function showAuthError(message) {
    const box = $('#authError');
    box.textContent = message;
    box.hidden = false;
  }
  function setAuthMode(mode) {
    authMode = mode;
    const registering = mode === 'register';
    $('#authTitle').textContent = registering ? 'Join your campus.' : 'Welcome back.';
    $('#authSubtitle').textContent = registering ? 'Create an account to report an item and follow a recovery.' : 'Sign in to look for a lost item or help someone find theirs.';
    $('#nameField').hidden = !registering;
    $('#authName').required = registering;
    $('#inviteField').hidden = !registering;
    $('#authInvite').required = false;
    $('#authPassword').autocomplete = registering ? 'new-password' : 'current-password';
    $('#authSubmit').innerHTML = registering ? 'Create account <span>→</span>' : 'Sign in <span>→</span>';
    $('#authSwitchText').textContent = registering ? 'Already a member?' : 'New to Loop?';
    $('#authSwitch').textContent = registering ? 'Sign in' : 'Create an account';
    $('#authError').hidden = true;
  }
  function showApp(user, csrf) {
    state.user = user;
    state.csrf = csrf;
    $('#authScreen').hidden = true;
    $('#appShell').hidden = false;
    $('#profileName').textContent = user.display_name;
    $('#profileRole').textContent = user.role === 'desk' ? 'Campus desk helper' : 'Campus member';
    $('#profileAvatar').textContent = user.display_name.trim().split(/\s+/).map((part) => part[0]).slice(0, 2).join('').toUpperCase();
    setPage('overview');
  }
  async function loadData() {
    const [summary, reports, matches, notices] = await Promise.all([
      request('/api/summary'), request('/api/reports'), request('/api/matches'), request('/api/notifications'),
    ]);
    state.summary = summary;
    state.reports = reports.reports || [];
    state.matches = matches.matches || [];
    state.notifications = notices.notifications || [];
    state.unread = notices.unread || 0;
    updateShellCounts();
    renderPage();
  }
  function updateShellCounts() {
    $('#navReportCount').textContent = String(state.summary?.open_reports ?? 0);
    $('#matchNavDot').hidden = !(state.matches || []).some((match) => match.status === 'claim_submitted' && match.viewer.can_review);
    $('#notificationDot').hidden = state.unread === 0;
  }
  function setPage(page) {
    state.page = page;
    const labels = { overview: 'Overview', items: 'All reports', matches: 'Match review', recovery: 'Recovery desk' };
    $$('.nav-link').forEach((button) => button.classList.toggle('active', button.dataset.page === page));
    $('#breadcrumbCurrent').textContent = labels[page] || 'Overview';
    $('#sidebar').classList.remove('open');
    loadData().catch((error) => toast(error.message, 'error'));
  }
  function renderPage() {
    if (!state.user) return;
    if (state.page === 'items') renderItems();
    else if (state.page === 'matches') renderMatches();
    else if (state.page === 'recovery') renderRecovery();
    else renderOverview();
  }
  function heading(kicker, title, subtitle, button = true) {
    return `<div class="page-view-heading"><div><p class="section-kicker">${escapeHtml(kicker)}</p><h1>${title}</h1><p>${escapeHtml(subtitle)}</p></div>${button ? '<button class="button button-primary" data-new-report><span>＋</span> New report</button>' : ''}</div>`;
  }
  function reportThumb(report, large = false) {
    const cls = `${large ? 'item-thumb item-thumb-large' : 'recent-thumb'} ${toneFor(report.category)}`;
    return `<span class="${cls}">${report.image_url ? `<img src="${escapeHtml(report.image_url)}" alt="" loading="lazy" />` : escapeHtml(emojiFor(report.category))}</span>`;
  }
  function itemPair(report, label) {
    return `<div class="pair-item">${reportThumb(report)}<span class="pair-copy"><small>${label}</small><strong title="${escapeHtml(report.title)}">${escapeHtml(report.title)}</strong></span></div>`;
  }
  function matchCard(match) {
    const status = {
      suggested: 'Possible match', claim_submitted: 'Answer ready to review', verified: 'Owner verified', returned: 'Returned', claim_closed: 'Needs desk help', dismissed: 'Dismissed',
    }[match.status] || 'Possible match';
    const statusTone = match.status === 'verified' || match.status === 'returned' ? 'status-green' : match.status === 'claim_submitted' ? 'status-gold' : '';
    let action = '';
    if (match.status === 'suggested' && match.viewer.can_answer) action = `<button class="review-button" data-action="open-match" data-id="${match.id}">Answer private question</button>`;
    else if (match.status === 'suggested' && match.viewer.can_review) action = `<button class="review-button" data-action="dismiss-match" data-id="${match.id}">Not a match</button>`;
    else if (match.status === 'claim_submitted' && match.viewer.can_review) action = `<button class="review-button" data-action="open-match" data-id="${match.id}">Review answer</button>`;
    else if (match.status === 'claim_submitted' && match.viewer.can_answer) action = '<span class="match-waiting">Waiting for private review</span>';
    else if (match.status === 'verified' && match.viewer.can_complete) action = `<button class="review-button" data-action="complete-match" data-id="${match.id}">Mark returned</button>`;
    else if (match.status === 'claim_closed' && match.viewer.can_review) action = `<button class="review-button" data-action="dismiss-match" data-id="${match.id}">Close suggestion</button>`;
    else action = `<button class="review-button" data-action="open-match" data-id="${match.id}">View details</button>`;
    return `<article class="match-card"><div class="match-card-top"><span class="match-status ${statusTone}">${status}</span><span class="match-confidence ${match.confidence < 65 ? 'medium' : ''}">${match.confidence}% fit</span></div><div class="match-pair">${itemPair(match.lost, 'LOST REPORT')}<span class="pair-arrow">↔</span>${itemPair(match.found, 'FOUND ITEM')}</div><p class="match-reason">${escapeHtml(match.lost.location)} <span>·</span> ${relativeTime(match.lost.occurred_at)} <span>·</span> ${escapeHtml(match.lost.category.toLowerCase())}</p><div class="match-card-footer"><span class="match-meta">Reported by ${escapeHtml(match.lost.reporter_name)} and ${escapeHtml(match.found.reporter_name)}</span>${action}</div></article>`;
  }
  function recentReport(report) {
    const reportType = report.type === 'lost' ? 'Lost item' : 'Found item';
    return `<div class="recent-item">${reportThumb(report)}<span class="recent-info"><strong>${escapeHtml(report.title)}</strong><small>${escapeHtml(report.location)} · ${relativeTime(report.created_at)}</small></span><span class="recent-type ${report.type === 'lost' ? 'type-lost' : 'type-found'}">${reportType}</span></div>`;
  }
  function emptyState(title, copy, icon = '✳') {
    return `<div class="empty-state"><span>${icon}</span><strong>${escapeHtml(title)}</strong><p>${escapeHtml(copy)}</p></div>`;
  }
  function renderOverview() {
    const summary = state.summary || {};
    const review = state.matches.filter((match) => match.status !== 'dismissed' && match.status !== 'returned').slice(0, 3);
    const latest = state.reports.slice(0, 4);
    $('#pageContent').innerHTML = `<section class="hero"><div class="hero-copy"><p class="eyebrow"><span class="eyebrow-line"></span> ${escapeHtml(dateLabel(new Date()))}</p><h1>A little less lost.<br /><span>A lot more found.</span></h1><p class="heading-description">Welcome, ${escapeHtml(state.user.display_name.split(' ')[0])}. Here’s what’s happening around campus.</p></div><div class="hero-art" aria-hidden="true"><div class="sun-disc"></div><div class="hero-hill hill-back"></div><div class="hero-hill hill-front"></div><div class="hero-building"><i></i><i></i><i></i><b></b></div><div class="illus-star">✳</div><div class="illus-flower">✿</div></div></section>
      <section class="stats-grid" aria-label="Live campus summary"><button class="stat-card" data-page="items"><span class="stat-top"><span>Open reports</span><span class="stat-icon stat-icon-green">▤</span></span><strong>${summary.open_reports || 0}</strong><span class="stat-foot">Across this workspace</span></button><button class="stat-card" data-page="matches"><span class="stat-top"><span>Possible matches</span><span class="stat-icon stat-icon-lilac">✳</span></span><strong>${summary.suggested_matches || 0}</strong><span class="stat-foot">Need a thoughtful review</span></button><button class="stat-card" data-page="recovery"><span class="stat-top"><span>Ownership checks</span><span class="stat-icon stat-icon-gold">♡</span></span><strong>${summary.pending_claims || 0}</strong><span class="stat-foot">Private answers to review</span></button><button class="stat-card stat-card-emphasis" data-page="recovery"><span class="stat-top"><span>Returned this week</span><span class="stat-icon stat-icon-white">↗</span></span><strong>${summary.returned_this_week || 0}</strong><span class="stat-foot"><span class="emphasis-foot-dot"></span> Small wins, together</span><span class="stat-decoration">✳</span></button></section>
      <section class="agent-banner"><div class="agent-avatar">✳</div><div class="agent-copy"><strong>Loop is looking for a connection <span class="agent-live"></span></strong><p>New reports are compared by category, details, place, time, and optional photo color.</p></div><span class="agent-stats"><b>${summary.your_open_reports || 0}</b> of your reports open</span><button class="agent-link" data-page="matches">Review matches <span>→</span></button></section>
      <div class="section-heading"><div><p class="section-kicker">A GOOD PLACE TO START</p><h2>Match review <span class="heading-count">${review.length}</span></h2></div><button class="subtle-link" data-page="matches">All match suggestions <span>→</span></button></div>
      <section class="match-grid" aria-label="Possible matches">${review.length ? review.map(matchCard).join('') : emptyState('No possible matches yet', 'When a report is close to another item, Loop will surface it here. You can add the first report now.', '♡')}</section>
      <section class="bottom-grid"><div class="panel recent-panel"><div class="panel-heading"><div><p class="section-kicker">THE LATEST</p><h2>Recently reported</h2></div><button class="subtle-link" data-page="items">All reports <span>→</span></button></div><div class="recent-list">${latest.length ? latest.map(recentReport).join('') : emptyState('A fresh start', 'New lost and found reports will appear here.')}</div></div><div class="panel activity-panel"><div class="panel-heading"><div><p class="section-kicker">RECOVERY FLOW</p><h2>From found to home</h2></div><span class="activity-icon">♡</span></div><div class="activity-highlight"><span class="win-icon">✳</span><div><strong>One private detail protects every handoff</strong><p>Ask a question that only the owner can answer. Share a staffed pickup point after a person reviews the response.</p></div></div><div class="activity-progress"><div class="progress-label"><span>Your open reports</span><strong>${summary.your_open_reports || 0}</strong></div><div class="progress-track"><span style="width:${Math.min(100, (summary.your_open_reports || 0) * 16)}%"></span></div><small>Submit a report and Loop will start looking for a possible match.</small></div><div class="volunteer-row"><span class="avatar-mini">${escapeHtml((state.user.display_name[0] || 'L').toUpperCase())}</span><span>Signed in as <strong>${escapeHtml(state.user.display_name)}</strong></span><span class="volunteer-flower">✿</span></div></div></section>
      <footer class="page-footer"><span>Made for a campus that looks out for one another.</span><span>Loop <b>·</b> Northstar University <b>·</b> <button data-info="privacy">Privacy and safety</button></span></footer>`;
  }
  function reportRow(report) {
    const status = report.match_status === 'returned' ? 'Returned' : report.match_status && report.match_status !== 'dismissed' ? 'Possible match' : 'Open';
    const cls = status === 'Returned' ? 'reunited' : status === 'Possible match' ? 'matched' : '';
    return `<div class="report-row"><span class="report-name">${reportThumb(report)}<span><strong>${escapeHtml(report.title)}</strong><small>${escapeHtml(report.category)}</small></span></span><span><span class="recent-type ${report.type === 'lost' ? 'type-lost' : 'type-found'}">${report.type === 'lost' ? 'Lost item' : 'Found item'}</span></span><span title="${escapeHtml(report.location)}">${escapeHtml(report.location)}</span><span>${relativeTime(report.created_at)}</span><span><span class="status-pill ${cls}">${status}</span></span></div>`;
  }
  function renderItems() {
    const query = state.reportSearch.trim().toLowerCase();
    const list = state.reports.filter((report) => (state.reportFilter === 'all' || report.type === state.reportFilter) && (!query || `${report.title} ${report.category} ${report.location} ${report.public_description} ${report.reporter_name}`.toLowerCase().includes(query)));
    $('#pageContent').innerHTML = `${heading('NORTHSTAR UNIVERSITY · REPORTS', 'Every report, in one place.', 'Browse campus reports. Public descriptions and locations never include private ownership clues.')}
      <div class="report-toolbar"><div class="filter-row"><button class="filter-chip ${state.reportFilter === 'all' ? 'active' : ''}" data-item-filter="all">All reports</button><button class="filter-chip ${state.reportFilter === 'lost' ? 'active' : ''}" data-item-filter="lost">Lost</button><button class="filter-chip ${state.reportFilter === 'found' ? 'active' : ''}" data-item-filter="found">Found</button></div><label class="search-box"><span aria-hidden="true">⌕</span><input id="reportSearch" type="search" placeholder="Search item, place, detail…" value="${escapeHtml(state.reportSearch)}" aria-label="Search reports" /></label></div>
      <div class="reports-table"><div class="report-row table-head"><span>ITEM</span><span>REPORT TYPE</span><span>LOCATION</span><span>REPORTED</span><span>STATUS</span></div>${list.length ? list.map(reportRow).join('') : `<div class="table-empty">${state.reports.length ? 'No reports match that search.' : 'No campus reports yet. Create the first one to start matching.'}</div>`}</div><p class="helper-text page-helper">Reports are visible to signed-in members of this workspace. Hidden clues and contact email are never included in this list.</p>`;
    const search = $('#reportSearch');
    if (search) search.addEventListener('input', (event) => { const start = event.target.selectionStart; state.reportSearch = event.target.value; renderItems(); const next = $('#reportSearch'); next.focus(); next.setSelectionRange(start, start); });
  }
  function renderMatches() {
    const matches = state.matches.filter((match) => !['dismissed', 'returned'].includes(match.status));
    const waiting = matches.filter((match) => match.status === 'claim_submitted' && match.viewer.can_review).length;
    $('#pageContent').innerHTML = `${heading('LOOP MATCH ASSISTANT', 'A few things may have found each other.', 'Loop compares item details. A person decides whether a match is real.')}
      <div class="agent-banner"><div class="agent-avatar">✳</div><div class="agent-copy"><strong>Transparent match suggestions</strong><p>Category, description overlap, campus area, time, and broad image-color similarity contribute to each score.</p></div><span class="agent-stats"><b>${matches.length}</b> active suggestions</span><button class="agent-link" data-info="scoring">How scoring works <span>→</span></button></div>
      ${waiting ? `<div class="callout callout-gold">${waiting} private ownership answer${waiting === 1 ? '' : 's'} ready for your review.</div>` : ''}<section class="match-grid match-grid-all">${matches.length ? matches.map(matchCard).join('') : emptyState('No match suggestions yet', 'Add a lost or found report. Loop will compare it with other open reports in this campus workspace.')}</section>`;
  }
  function workflow(active) {
    const steps = [['suggested', 'Suggested'], ['claim_submitted', 'Owner check'], ['verified', 'Pickup'], ['returned', 'Returned']];
    const idx = Math.max(0, steps.findIndex(([key]) => key === active));
    return `<div class="workflow-steps">${steps.map(([key, label], i) => `<div class="workflow-step ${i < idx ? 'done' : ''} ${i === idx ? 'current' : ''}"><i>${i < idx ? '✓' : i + 1}</i><span>${label}</span></div>`).join('')}</div>`;
  }
  function renderRecovery() {
    const active = state.matches.filter((match) => ['claim_submitted', 'verified'].includes(match.status));
    $('#pageContent').innerHTML = `${heading('CAMPUS RECOVERY DESK', 'The last mile, made easier.', 'A private check, a staffed pickup, and one happy return.')}
      <div class="agent-banner"><div class="agent-avatar">♡</div><div class="agent-copy"><strong>Keep each handoff simple</strong><p>Review one private identifying detail. Coordinate pickup at a staffed location.</p></div><span class="agent-stats"><b>${active.length}</b> active handoffs</span></div>
      ${active.length ? active.map((match) => `<article class="recovery-card"><div class="recovery-copy"><h3>${escapeHtml(match.lost.title)} <span>↔</span> ${escapeHtml(match.found.title)}</h3><p>${match.status === 'claim_submitted' ? 'A private ownership answer is ready to review.' : `Owner verified · Pickup at ${escapeHtml(match.pickup_location || match.found.location)}`}</p></div><span class="recovery-status">${match.status === 'claim_submitted' ? 'Needs review' : 'Ready for pickup'}</span>${workflow(match.status)}<button class="review-button recovery-action" data-action="open-match" data-id="${match.id}">${match.status === 'claim_submitted' ? 'Review answer' : 'Review handoff'}</button>${match.status === 'verified' && match.viewer.can_complete ? `<button class="subtle-link recovery-complete" data-action="complete-match" data-id="${match.id}">Mark returned →</button>` : ''}</article>`).join('') : emptyState('No handoffs need attention', 'Ownership checks and pickup coordination will appear here when a match is ready.', '♡')}
      <section class="panel recovery-guide"><div class="panel-heading"><div><p class="section-kicker">A KINDER HANDOFF</p><h2>Three steps, one thoughtful return</h2></div></div>${workflow('verified')}<p class="helper-text">Meet at a staffed campus point. Do not share passwords, full ID numbers, or payment information as proof of ownership.</p></section>`;
  }
  function openModal(content) {
    returnFocus = document.activeElement;
    modal.innerHTML = content;
    modalBackdrop.hidden = false;
    document.body.style.overflow = 'hidden';
    $('.modal-close', modal)?.focus();
  }
  function closeModal() {
    modalBackdrop.hidden = true;
    document.body.style.overflow = '';
    modal.innerHTML = '';
    pendingPhoto = null;
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    previewUrl = null;
    returnFocus?.focus?.();
  }
  function signalList(signals) {
    return [['Details', signals.details], ['Place', signals.place], ['Timing', signals.time], ['Photo color', signals.visual]].map(([label, value]) => `<div class="signal"><small>${label}</small><strong>${value == null ? 'No photo' : `${value}% similar`}</strong></div>`).join('');
  }
  function openMatch(matchId) {
    const match = state.matches.find((item) => item.id === matchId);
    if (!match) return;
    const statusCopy = match.status === 'claim_submitted' ? match.viewer.can_review ? 'A campus member answered the private question. Review the answer and decide whether it confirms ownership.' : 'Your answer is with the person who reported this found item.' : match.status === 'verified' ? 'Ownership was verified. Coordinate pickup at a staffed campus point.' : match.status === 'returned' ? 'This item was recorded as returned.' : 'A similarity score is a suggestion, not proof of ownership.';
    let actionPanel = '';
    if (match.status === 'suggested' && match.viewer.can_answer) {
      actionPanel = `<div class="question-card"><label>Private ownership question</label><p>${escapeHtml(match.question)}</p><label for="claimAnswer">Your answer</label><textarea id="claimAnswer" rows="3" maxlength="300" placeholder="Share one identifying detail. Don’t include passwords or full ID numbers."></textarea><span class="helper-text">This answer is shared only with the item holder and campus desk helpers.</span><div class="field-actions"><button class="button button-primary modal-primary" data-action="submit-claim" data-id="${match.id}">Submit private answer <span>→</span></button></div></div>`;
    } else if (match.status === 'suggested') {
      actionPanel = `<div class="privacy-note">The item holder keeps their identifying clue private. The person who reported the lost item can answer the question when they sign in.</div>`;
    } else if (match.status === 'claim_submitted' && match.viewer.can_review) {
      actionPanel = `<div class="question-card"><label>Ownership answer · visible only to you and campus desk helpers</label><p class="claim-answer">${escapeHtml(match.claim_answer || '')}</p><div class="alignment-row"><span>Detail overlap</span><strong>${match.answer_alignment ?? 0}%</strong></div><p class="helper-text">Overlap is only a hint. Please use your judgment and confirm the answer does not reveal sensitive information.</p><label for="pickupLocation">Staffed pickup point</label><input id="pickupLocation" maxlength="120" value="${escapeHtml(match.found.location)}" /></div><div class="field-actions split-actions"><button class="button button-quiet" data-action="reject-claim" data-id="${match.id}">Doesn’t confirm</button><button class="button button-primary modal-primary" data-action="accept-claim" data-id="${match.id}">Verify owner <span>→</span></button></div>`;
    } else if (match.status === 'claim_submitted') {
      actionPanel = '<div class="privacy-note">Your answer is being reviewed privately by the person who reported the found item.</div>';
    } else if (match.status === 'verified') {
      actionPanel = `<div class="pickup-box"><span>♡</span><div><strong>Owner verified</strong><p>Meet at <b>${escapeHtml(match.pickup_location || match.found.location)}</b></p></div></div>${match.viewer.can_complete ? `<div class="field-actions"><button class="button button-primary modal-primary" data-action="complete-match" data-id="${match.id}">Mark item returned <span>→</span></button></div>` : ''}`;
    } else if (match.status === 'claim_closed') {
      actionPanel = '<div class="privacy-note">The answer limit was reached. A campus desk helper can help with this report in person.</div>';
    } else if (match.status === 'returned') {
      actionPanel = '<div class="pickup-box"><span>♡</span><div><strong>Handoff complete</strong><p>This recovery is closed.</p></div></div>';
    }
    const canDismiss = ['suggested', 'claim_closed'].includes(match.status) && (match.viewer.can_answer || match.viewer.can_review);
    openModal(`<div class="modal-head"><div><span class="modal-eyebrow">LOOP MATCH ASSISTANT · ${match.confidence}% FIT</span><h2 id="modalTitle">A possible way home.</h2><p>${escapeHtml(statusCopy)}</p></div><button class="modal-close" aria-label="Close dialog">×</button></div>
      <div class="item-pair-large">${largeReport(match.lost, 'LOST REPORT')}<div class="pair-heart">↔</div>${largeReport(match.found, 'FOUND ITEM')}</div><div class="confidence-row"><span>Match confidence</span><span class="confidence-meter"><i style="width:${match.confidence}%"></i></span><b>${match.confidence}%</b></div><div class="signal-list">${signalList(match.signals)}</div>
      <div class="privacy-note"><b>Privacy first.</b> Descriptions and photos help find a candidate. Ownership is confirmed by a private detail and human review, never by a similarity score alone.</div>${actionPanel}<div class="form-actions">${canDismiss ? `<button class="cancel-button" data-action="dismiss-match" data-id="${match.id}">Not a match</button>` : '<span></span>'}<button class="cancel-button" data-modal-close>Close</button></div>`);
  }
  function largeReport(report, label) {
    return `<div class="large-item">${reportThumb(report, true)}<span><small>${label} · ${escapeHtml(report.category)}</small><strong>${escapeHtml(report.title)}</strong><small>${escapeHtml(report.location)} · ${relativeTime(report.occurred_at)}</small></span></div>`;
  }
  function openReport() {
    pendingPhoto = null;
    openModal(`<div class="modal-head"><div><span class="modal-eyebrow">NORTHSTAR UNIVERSITY · COMMUNITY CARE</span><h2 id="modalTitle">Let’s help it find its way.</h2><p>Share useful details. Loop will compare your report with open items.</p></div><button class="modal-close" aria-label="Close dialog">×</button></div>
      <form id="reportForm"><div class="report-kind"><label class="kind-option selected"><input type="radio" name="type" value="lost" checked />I lost something</label><label class="kind-option"><input type="radio" name="type" value="found" />I found something</label></div><div class="form-grid">
      <div class="field"><label for="itemTitle">What is it called?</label><input id="itemTitle" name="title" required maxlength="80" placeholder="e.g. Green water bottle" /></div><div class="field"><label for="itemCategory">Category</label><select id="itemCategory" name="category" required><option value="">Choose a category</option><option>Wallets &amp; cards</option><option>Electronics</option><option>Books &amp; stationery</option><option>Bottles &amp; drinkware</option><option>Clothing &amp; accessories</option><option>Keys &amp; access cards</option><option>Other</option></select></div>
      <div class="field"><label for="itemLocation">Campus location</label><input id="itemLocation" name="location" required maxlength="100" placeholder="Building, floor, or staffed desk" /></div><div class="field"><label for="itemTime">When was it lost or found?</label><input id="itemTime" name="occurred_at" type="datetime-local" required value="${localDateTime()}" /></div>
      <div class="field field-full"><label for="itemDescription">Public description</label><textarea id="itemDescription" name="public_description" required maxlength="600" minlength="10" placeholder="Color, type, and where it was seen…"></textarea><span class="helper-text">Leave one identifying detail out. Signed-in campus members can see this description.</span></div>
      <div class="field field-full" id="foundFields" hidden><div class="private-heading"><span class="private-icon">⌑</span><span><strong>Found-item ownership check</strong><small>Only the finder and desk helpers can see the answer clue.</small></span></div><label for="verificationQuestion">Question the owner should answer</label><input id="verificationQuestion" name="verification_question" maxlength="240" placeholder="What is drawn on the case?" /><label for="privateClue">Expected answer clue · private</label><textarea id="privateClue" name="private_clue" maxlength="300" placeholder="The small silver moon sticker near the hinge"></textarea><span class="helper-text">Don’t use a password, full ID number, or payment information.</span></div>
      <div class="field field-full"><label>Photo <span class="optional">· optional</span></label><label class="upload-zone" for="itemImage"><span class="upload-icon">↥</span><span class="upload-copy" id="uploadCopy">Add a photo <small>Loop uses a broad color cue; the image stays on this server.</small></span><img class="image-preview hide" id="imagePreview" alt="Selected item preview" /></label><input id="itemImage" type="file" accept="image/jpeg,image/png,image/webp" class="hide" /></div></div>
      <div class="form-actions"><button type="button" class="cancel-button" data-modal-close>Cancel</button><button type="submit" class="button button-primary modal-primary">Submit report <span>→</span></button></div></form>`);
    updateReportKind('lost');
  }
  function updateReportKind(type) {
    const found = type === 'found';
    $$('.kind-option', modal).forEach((label) => label.classList.toggle('selected', $('input', label).value === type));
    $('#foundFields', modal).hidden = !found;
    $('#verificationQuestion', modal).required = found;
    $('#privateClue', modal).required = found;
  }
  function openClaim(matchId) {
    openMatch(matchId);
  }
  function openReview(matchId) {
    openMatch(matchId);
  }
  function openNotifications() {
    const host = $('#notificationHost');
    if (host.hasChildNodes()) { host.replaceChildren(); return; }
    const rows = state.notifications.slice(0, 8).map((notification) => `<div class="notification-row"><span class="notification-bubble">${notification.kind === 'claim' ? '♡' : '✳'}</span><span>${escapeHtml(notification.message)}<small>${relativeTime(notification.created_at)}</small></span></div>`).join('');
    host.innerHTML = `<div class="notification-panel"><div class="notification-heading"><h3>Recent updates</h3>${state.unread ? '<button class="text-button" data-action="read-notifications">Mark read</button>' : ''}</div>${rows || '<div class="notification-row"><span class="notification-bubble">♡</span><span>All quiet for now.<small>New match updates will appear here.</small></span></div>'}</div>`;
    setTimeout(() => document.addEventListener('click', closeNotificationOutside, { once: true }), 0);
  }
  function closeNotificationOutside(event) {
    if (!$('#notificationHost').contains(event.target) && !$('#notificationButton').contains(event.target)) $('#notificationHost').replaceChildren();
  }
  function showInfo(kind) {
    const contents = kind === 'scoring' ? ['A clear starting point.', 'Loop combines category agreement, shared words and related terms in descriptions, campus-area overlap, time proximity, and a small average-photo-color signal. It explains the signals so a person can review each suggestion. This build does not send reports to an external AI service.'] : ['Privacy and safe recovery.', 'Only signed-in members of this workspace can see reports. Private finder clues and email addresses are never included in public report listings. A found-item clue is revealed only to the finder reviewing a claim. Meet at a staffed campus location, and never use passwords, full ID numbers, or payment details as proof.'];
    openModal(`<div class="modal-head"><div><span class="modal-eyebrow">LOOP · CAMPUS CARE</span><h2 id="modalTitle">${contents[0]}</h2><p>${contents[1]}</p></div><button class="modal-close" aria-label="Close dialog">×</button></div><div class="form-actions"><span></span><button class="button button-primary modal-primary" data-modal-close>Got it</button></div>`);
  }
  async function processPhoto(file) {
    if (!file.type.startsWith('image/')) throw new Error('Choose an image file.');
    if (file.size > 8 * 1024 * 1024) throw new Error('Choose an image smaller than 8 MB.');
    const objectUrl = URL.createObjectURL(file);
    try {
      const image = await new Promise((resolve, reject) => { const img = new Image(); img.onload = () => resolve(img); img.onerror = () => reject(new Error('That image could not be opened.')); img.src = objectUrl; });
      if (image.width > 16000 || image.height > 16000) throw new Error('That image is too large to process.');
      const scale = Math.min(1, 420 / Math.max(image.width, image.height));
      const canvas = document.createElement('canvas'); canvas.width = Math.max(1, Math.round(image.width * scale)); canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d', { willReadFrequently: true }); context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data; let r = 0; let g = 0; let b = 0; let count = 0;
      for (let i = 0; i < pixels.length; i += 32) { if (pixels[i + 3] > 100) { r += pixels[i]; g += pixels[i + 1]; b += pixels[i + 2]; count++; } }
      return { data: canvas.toDataURL('image/jpeg', 0.66), color: count ? [Math.round(r / count), Math.round(g / count), Math.round(b / count)] : null };
    } finally { URL.revokeObjectURL(objectUrl); }
  }
  async function submitReport(form) {
    const data = new FormData(form); let photo = null;
    if (pendingPhoto) {
      try { photo = await processPhoto(pendingPhoto); }
      catch (error) { toast(error.message, 'error'); return; }
    }
    const type = data.get('type');
    const payload = { type, title: data.get('title'), category: data.get('category'), location: data.get('location'), occurred_at: new Date(data.get('occurred_at')).toISOString(), public_description: data.get('public_description'), verification_question: data.get('verification_question') || '', private_clue: data.get('private_clue') || '', image_data: photo?.data || null, color: photo?.color || null };
    try {
      const result = await request('/api/reports', { method: 'POST', body: payload });
      closeModal(); toast(result.message); state.page = result.suggestions.length ? 'matches' : 'items'; await loadData();
    } catch (error) { toast(error.message, 'error'); }
  }
  async function matchAction(action, id) {
    try {
      let payload = {};
      let route = '';
      if (action === 'submit-claim') { route = 'claim'; payload.answer = $('#claimAnswer', modal)?.value.trim() || ''; }
      if (action === 'accept-claim') { route = 'review'; payload.decision = 'accept'; payload.pickup_location = $('#pickupLocation', modal)?.value.trim() || ''; }
      if (action === 'reject-claim') { route = 'review'; payload.decision = 'reject'; }
      if (action === 'complete-match') route = 'complete';
      if (action === 'dismiss-match') route = 'dismiss';
      if (route === 'dismiss') {
        const yes = window.confirm('Remove this suggestion from the match review?');
        if (!yes) return;
      }
      const response = await request(`/api/matches/${id}/${route}`, { method: 'POST', body: payload });
      closeModal(); toast(response.message); await loadData();
    } catch (error) { toast(error.message, 'error'); }
  }
  async function authSubmit(form) {
    const data = new FormData(form);
    const registering = authMode === 'register';
    const payload = { email: data.get('email'), password: data.get('password') };
    const endpoint = registering ? '/api/register' : '/api/login';
    if (registering) {
      payload.display_name = data.get('display_name');
      payload.invite_code = data.get('invite_code');
      payload.desk_invite = data.get('desk_invite');
    }
    $('#authSubmit').disabled = true;
    $('#authSubmit').textContent = registering ? 'Creating account…' : 'Signing in…';
    $('#authError').hidden = true;
    try {
      const response = await request(endpoint, { method: 'POST', body: payload });
      showApp(response.user, response.csrf);
    } catch (error) { showAuthError(error.message); }
    finally {
      $('#authSubmit').disabled = false;
      $('#authSubmit').innerHTML = authMode === 'register' ? 'Create account <span>→</span>' : 'Sign in <span>→</span>';
    }
  }
  async function signOut() {
    try { await request('/api/logout', { method: 'POST', body: {} }); } catch (_) { /* The session may already have expired. */ }
    state.user = null; state.csrf = null; state.reports = []; state.matches = []; state.summary = null;
    showAuth();
  }

  document.addEventListener('click', async (event) => {
    const pageButton = event.target.closest('[data-page]');
    if (pageButton) { event.preventDefault(); setPage(pageButton.dataset.page); return; }
    if (event.target.closest('[data-new-report]')) { openReport(); return; }
    const kind = event.target.closest('.kind-option');
    if (kind) { updateReportKind($('input', kind).value); return; }
    const filter = event.target.closest('[data-item-filter]');
    if (filter) { state.reportFilter = filter.dataset.itemFilter; renderItems(); return; }
    const info = event.target.closest('[data-info]');
    if (info) { showInfo(info.dataset.info); return; }
    const action = event.target.closest('[data-action]');
    if (action) {
      if (action.dataset.action === 'open-match') { openMatch(action.dataset.id); return; }
      if (action.dataset.action === 'submit-claim' || action.dataset.action === 'accept-claim' || action.dataset.action === 'reject-claim' || action.dataset.action === 'complete-match' || action.dataset.action === 'dismiss-match') { await matchAction(action.dataset.action, action.dataset.id); return; }
      if (action.dataset.action === 'read-notifications') { try { await request('/api/notifications/read-all', { method: 'POST', body: {} }); state.unread = 0; $('#notificationHost').replaceChildren(); updateShellCounts(); } catch (error) { toast(error.message, 'error'); } return; }
    }
    if (event.target.closest('#notificationButton')) { openNotifications(); return; }
    if (event.target.closest('#mobileMenu')) { $('#sidebar').classList.toggle('open'); return; }
    if (event.target.closest('#signoutButton')) { await signOut(); return; }
    if (event.target.closest('#authSwitch')) { setAuthMode(authMode === 'login' ? 'register' : 'login'); return; }
    if (event.target.closest('[data-modal-close]') || event.target.closest('.modal-close')) { closeModal(); return; }
    if (event.target === modalBackdrop) closeModal();
  });
  document.addEventListener('submit', async (event) => {
    if (event.target?.id === 'authForm') { event.preventDefault(); if (!event.target.reportValidity()) return; await authSubmit(event.target); }
    if (event.target?.id === 'reportForm') { event.preventDefault(); if (!event.target.reportValidity()) return; await submitReport(event.target); }
  });
  document.addEventListener('change', (event) => {
    if (event.target?.name === 'type' && event.target.closest('#reportForm')) updateReportKind(event.target.value);
    if (event.target?.id === 'itemImage') {
      const file = event.target.files?.[0];
      if (!file) return;
      if (file.size > 8 * 1024 * 1024) { toast('Choose an image smaller than 8 MB.', 'error'); event.target.value = ''; return; }
      pendingPhoto = file;
      $('#uploadCopy', modal).innerHTML = `${escapeHtml(file.name)} <small>Photo selected. It will be stored with this report.</small>`;
      const preview = $('#imagePreview', modal); if (previewUrl) URL.revokeObjectURL(previewUrl); previewUrl = URL.createObjectURL(file); preview.src = previewUrl; preview.classList.remove('hide');
    }
  });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !modalBackdrop.hidden) closeModal(); });

  (async function start() {
    try {
      const session = await request('/api/session');
      if (session.user) showApp(session.user, session.csrf);
      else showAuth();
    } catch (_) {
      showAuth('Loop cannot reach its local server. Start it in VS Code with `python server.py`, then refresh this page.');
    }
  })();
})();
