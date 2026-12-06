<script lang="ts">
  import SiteNav from '$lib/components/SiteNav.svelte';
  import { onMount, tick } from 'svelte';
  import { replaceState } from '$app/navigation';
  import { api, postJson, getMe } from '$lib/api';
  import Loading from '$lib/components/Loading.svelte';
  import { showToast } from '$lib/toast';
  import { dep } from '$lib/reactive';
  import AdminBanner from '$lib/components/AdminBanner.svelte';
  import AdminActionLog from '$lib/components/AdminActionLog.svelte';
  import type { User } from '$lib/types';

  let loading = true;

  // ── Tabs ──
  type Tab = 'overview' | 'events' | 'users' | 'support' | 'sales' | 'activity';
  const TABS: { id: Tab; label: string }[] = [
    { id: 'overview', label: 'Overview' }, { id: 'events', label: 'Events' }, { id: 'users', label: 'Users' },
    { id: 'support', label: 'Support' }, { id: 'sales', label: 'Sales' }, { id: 'activity', label: 'Admin log' },
  ];
  let tab: Tab = 'overview';
  const isTab = (h: string): h is Tab => TABS.some((t) => t.id === h);
  /** Overview is the bare address; every other tab is a hash, so a link can open it directly. */
  function pick(t: Tab) {
    tab = t;
    const url = location.pathname + location.search + (t === 'overview' ? '' : `#${t}`);
    // SvelteKit's replaceState, not history's — see dashboard/+page.svelte. Cosmetic if it fails.
    try { replaceState(url, {}); } catch { /* ignore */ }
  }
  $: supportOpen = contactUnhandled + errOpenGroups;

  // ── Standby, as a dot on its button. The page itself is /siteadmin/standby. ──
  let standbyState: 'ok' | 'bad' | 'stale' | 'none' = 'none';
  $: standbyTitle = { ok: 'Standby healthy', bad: 'Standby needs attention', stale: 'Standby runner silent', none: 'No standby runner reporting' }[standbyState];
  async function loadStandby() {
    try {
      const v = await api<{ status: { checkedAt: number; healthy: boolean } | null; staleAfterMs: number }>('/api/admin/standby');
      standbyState = !v.status ? 'none' : Date.now() - v.status.checkedAt > v.staleAfterMs ? 'stale' : v.status.healthy ? 'ok' : 'bad';
    } catch { /* the button still works; it just has no dot */ }
  }
  let user: User | null = null;
  let stats: Record<string, number> | null = null;
  let events: any[] = [];
  let users: any[] = [];
  // Users are the one list certain to outgrow any fixed cap, so this panel asks the SERVER for a
  // page rather than filtering whatever arrived. The two status filters are the funnel questions
  // this list exists to answer: who never verified, and who verified but never ran an event.
  let usrTotal = 0;
  let usrStatus: 'all' | 'verified' | 'unverified' | 'admin' = 'all';
  let usrHas: 'all' | 'events' | 'none' = 'all';
  let usrLoading = false;
  let usrDebounce: ReturnType<typeof setTimeout> | undefined;

  async function loadEvents(kind: 'real' | 'demo') {
    evKind = kind; evPage = 1;
    try {
      const r = await api<{ events: any[]; counts: { real: number; demo: number } }>(`/api/admin/events?kind=${kind}`);
      events = r.events ?? [];
      evCounts = r.counts ?? evCounts;
    } catch { /* keep the last good list */ }
  }

  async function loadUsers() {
    usrLoading = true;
    try {
      const p = new URLSearchParams({
        limit: String(PAGE), offset: String((usrPage - 1) * PAGE),
        q: usrQuery.trim(), status: usrStatus, has: usrHas,
      });
      const r = await api<{ users: any[]; total: number }>(`/api/admin/users?${p}`);
      users = r.users ?? [];
      usrTotal = r.total ?? 0;
    } catch { /* leave the last good page on screen */ }
    usrLoading = false;
  }
  // Typing hits the database, so debounce it; changing a filter or page does not need to wait.
  function onUsrQuery() {
    clearTimeout(usrDebounce);
    usrDebounce = setTimeout(() => { usrPage = 1; loadUsers(); }, 250);
  }
  function setUsrFilter() { usrPage = 1; loadUsers(); }
  function usrGo(delta: number) {
    const last = Math.max(1, Math.ceil(usrTotal / PAGE));
    usrPage = Math.min(last, Math.max(1, usrPage + delta));
    loadUsers();
  }
  let error = '';

  // ── Revenue ──
  type RevUser = { userId: string | null; email: string; displayName: string | null; totalCents: number; events: { id: string; name: string; cents: number; createdAt: number; branding: boolean }[] };
  // ── Product analytics ──
  let an: any = null;
  let anDays = 30;
  async function loadAnalytics() {
    try { an = await api(`/api/admin/analytics?days=${anDays}`); } catch { /* keep the last view */ }
  }

  let revenue: { billingEnabled: boolean; currency: string; totals: { all: number; d30: number; d7: number }; users: RevUser[]; total?: number } | null = null;
  let openUser: string | null = null;
  const money = (cents: number, cur = revenue?.currency || 'AUD') =>
    new Intl.NumberFormat(undefined, { style: 'currency', currency: (cur || 'AUD').toUpperCase() }).format((cents || 0) / 100);
  const rowKey = (u: RevUser) => u.userId || u.email;
  // Server groups and pages the customers now; this asks for the top page by spend.
  async function loadRevenue() { try { revenue = await api(`/api/admin/revenue?limit=${PAGE}`); } catch { /* ignore */ } }

  // ── Survey responses ──
  let surveys: any[] = [];
  let surveyTotal = 0;
  let surveyFilter: 'all' | 'testimonial' | 'promoter' | 'detractor' = 'all';
  async function loadSurvey() {
    try {
      const r = await api<{ responses: any[]; total: number }>(`/api/admin/survey-responses?filter=${surveyFilter}&limit=${PAGE}`);
      surveys = r.responses; surveyTotal = r.total ?? r.responses.length;
    } catch { /* ignore */ }
  }
  const parseComments = (c: string | null): [string, string][] => { try { return c ? Object.entries(JSON.parse(c)) : []; } catch { return []; } };

  // ── One-click refund (full refund + lock; a cancellation) ──
  let refundingId: string | null = null;
  async function doRefund(e: any) {
    if (!e.id || e.refunded_at || refundingId) return;
    if (!(e.amount_paid_cents > 0)) return;   // nothing was taken — never call Stripe
    if (!confirm(`Refund ${money(e.amount_paid_cents)} for “${e.name}” and lock the event?\n\nThis issues a FULL Stripe refund to the customer and cannot be undone here.`)) return;
    refundingId = e.id;
    try {
      await postJson(`/api/admin/refund/${e.id}`, {});
      events = events.map((x) => x.id === e.id ? { ...x, refunded_at: Date.now(), paid: false } : x);
      showToast('Refund issued');
    } catch (err) { showToast(err instanceof Error ? err.message : 'Refund failed', true); }
    finally { refundingId = null; }
  }

  // ── Promo codes ──
  let promoBilling = false;
  let promos: any[] = [];
  let promoTotal = 0;
  // Stripe's own "active" only reports the switch. A code can be switched on, fully redeemed and
  // expired at once, so the server derives a real state and this filters on that.
  let promoState: 'all' | 'active' | 'used' | 'expired' | 'off' = 'all';
  let pCode = '';
  let pType: 'percent' | 'amount' = 'percent';
  let pValue: number | '' = '';
  let pMax: number | '' = '';
  let pExpiry = '';      // yyyy-mm-dd
  let pBusy = false;

  // ── Search, status filters + page-number pagination (client-side over the fetched lists) ──
  const PAGE = 25;
  let evQuery = '', usrQuery = '', msgQuery = '';
  let evPage = 1, usrPage = 1, msgPage = 1;
  // Hide "finished" rows by default to keep the page clean: ended/purged events, handled messages.
  // Three tabs, not two. Demo rolls are the majority of rows on a live instance and none of them
  // are anybody's event, so "All" means all REAL events and demos get their own tab.
  let evKind: 'real' | 'demo' = 'real';
  let evCounts = { real: 0, demo: 0 };
  let evShowInactive = false, msgShowDone = false;
  const now = Date.now();
  const match = (hay: (string | number | null | undefined)[], q: string) =>
    !q.trim() || hay.filter(Boolean).join(' ').toLowerCase().includes(q.trim().toLowerCase());
  const eventActive = (e: any) => !e.purged_at && Number(e.expires_at) > now;   // live or upcoming
  const paginate = <T,>(list: T[], page: number) => list.slice((page - 1) * PAGE, page * PAGE);
  const pageCount = (n: number) => Math.max(1, Math.ceil(n / PAGE));

  $: evFiltered = events.filter((e) => match([e.name, e.slug, e.join_code, e.owner], evQuery)
    && (evKind === 'demo' || evShowInactive || eventActive(e)));
  $: msgFiltered = contactMsgs.filter((m) => match([m.name, m.email, m.message], msgQuery) && (msgShowDone || !m.handled));
  // Reset to page 1 whenever a query or filter changes (and clamp if a page goes out of range).
  $: { dep(evQuery, evShowInactive); evPage = 1; }
  $: { dep(msgQuery, msgShowDone); msgPage = 1; }
  $: evPaged = paginate(evFiltered, Math.min(evPage, pageCount(evFiltered.length)));
  $: msgPaged = paginate(msgFiltered, Math.min(msgPage, pageCount(msgFiltered.length)));
  $: activeEventCount = events.filter(eventActive).length;

  // ── Contact mailbox ──
  let contactMsgs: any[] = [];
  let contactUnhandled = 0;

  // ── Client error reports ──
  //
  // ONE ROW PER PROBLEM, not per report. Fifty reports were eleven problems — twelve consecutive
  // lines of one camera failure, then eight of the next — and a queue that takes that long to
  // scroll is one nobody scrolls. The server groups and counts; this list shows the group and the
  // detail hangs off it.
  let errGroups: any[] = [];
  /** Open REPORTS — how many times it happened. */
  let clientErrOpen = 0;
  /** Open PROBLEMS — how many things there are to look at. The number the badge should have been
   *  showing all along: "50 open" and "6 open" describe the same queue and only one of them is
   *  a workload. */
  let errOpenGroups = 0;
  let errShowDone = false;
  let errQuery = '', errPage = 1;
  /** The expanded group, by fingerprint. Survives a reload because the key is the server's and
   *  does not change when the counts do — marking one resolved must not collapse what you are
   *  reading. */
  let openErr: string | null = null;
  // Searching the group searches the things a group is looked up BY: its wording, where it
  // happened, and the events it came from. Not the stack — a search that matched minified frame
  // names would match everything from one build and nothing from the next.
  $: errFiltered = errGroups.filter((g) => match([g.message, g.context, ...(g.eventCodes ?? [])], errQuery)
    && (errShowDone || !g.handled));
  $: { dep(errQuery, errShowDone); errPage = 1; }
  $: errPaged = paginate(errFiltered, Math.min(errPage, pageCount(errFiltered.length)));

  async function loadClientErrors() {
    try {
      const r = await api<{ groups: any[]; open: number; openGroups: number }>('/api/admin/client-errors');
      errGroups = r.groups ?? []; clientErrOpen = r.open ?? 0; errOpenGroups = r.openGroups ?? 0;
    } catch { /* ignore */ }
  }
  // Resolve the WHOLE group, and say which way rather than asking the server to toggle. A group
  // is routinely mixed — resolved last week, recurred this morning — so there is nothing to
  // negate; the button says what it is about to do and then sends exactly that.
  async function toggleErrHandled(g: any) {
    try {
      await postJson(`/api/admin/client-errors/${g.latestId}/handled`, { handled: !g.handled });
      await loadClientErrors();
    } catch (e) { showToast((e as Error).message, true); }
  }
  /** Who to contact, and the three answers are genuinely different. A name; a guest who has since
   *  been deleted (retention purge or an erasure request — the name went with them, which is the
   *  design, see 0071); and a report from a page that never had a session at all. */
  const errGuest = (o: any) => o?.participantName || (o?.participantId ? 'deleted guest' : '—');
  /** The device in one line, for the occurrence table. */
  const errDevice = (o: any) => [o?.displayMode, o?.viewport, o?.connection].filter(Boolean).join(' · ') || '—';

  async function loadContact() {
    try {
      const r = await api<{ messages: any[]; unhandled: number }>('/api/admin/contact');
      contactMsgs = r.messages;
      contactUnhandled = r.unhandled;
    } catch { /* ignore */ }
  }

  async function toggleHandled(id: string) {
    try { await postJson(`/api/admin/contact/${id}/handled`, {}); await loadContact(); }
    catch (e) { showToast((e as Error).message, true); }
  }

  async function refundGuest(id: string, who: string) {

    if (!confirm(`Refund ${who}? Their purchased shots are removed too; photos already taken stay.`)) return;

    refunding = id;

    try {

      await api(`/api/admin/refund-guest/${id}`, { method: 'POST' });

      guestPayments = guestPayments.filter((g) => g.id !== id);

    } catch (e) { alert(e instanceof Error ? e.message : 'Refund failed'); }

    refunding = '';

  }


  // ── Referral funnel ──
  let funnel: any = null;
  let guestPayments: any[] = [];
  let guestFeedbackRows: any[] = [];
  let guestFeedbackAvg: number | null = null;
  let refunding = '';
  async function loadFunnel() {
    try { funnel = await api<any>('/api/admin/referral-funnel'); } catch { funnel = null; }
    try { guestPayments = (await api<any>('/api/admin/guest-payments'))?.payments ?? []; } catch { guestPayments = []; }
    try { const f = await api<any>('/api/admin/guest-feedback'); guestFeedbackRows = f?.feedback ?? []; guestFeedbackAvg = f?.average ?? null; } catch { guestFeedbackRows = []; }
  }

  async function loadPromos() {
    try {
      const r = await api<{ billingEnabled: boolean; promos: any[]; total: number }>(`/api/admin/promos?state=${promoState}`);
      promoBilling = r.billingEnabled;
      promos = r.promos;
      promoTotal = r.total ?? r.promos.length;
    } catch { /* ignore */ }
  }

  async function createPromo() {
    if (!pCode.trim() || pValue === '' || Number(pValue) <= 0) { showToast('Enter a code and a value', true); return; }
    pBusy = true;
    try {
      await postJson('/api/admin/promos', {
        code: pCode.trim(),
        percentOff: pType === 'percent' ? Number(pValue) : undefined,
        amountOff: pType === 'amount' ? Number(pValue) : undefined,
        maxRedemptions: pMax === '' ? undefined : Number(pMax),
        expiresAt: pExpiry ? new Date(pExpiry + 'T23:59:59').getTime() : undefined,
      });
      showToast('Promo code created');
      pCode = ''; pValue = ''; pMax = ''; pExpiry = '';
      await loadPromos();
      await loadFunnel();
    } catch (e) { showToast((e as Error).message, true); }
    finally { pBusy = false; }
  }

  async function deactivatePromo(id: string) {
    try { await postJson(`/api/admin/promos/${id}/deactivate`, {}); await loadPromos(); }
    catch (e) { showToast((e as Error).message, true); }
  }

  const discountLabel = (p: any) =>
    p.percentOff != null ? `${p.percentOff}% off` : `$${(p.amountOff / 100).toFixed(2)} off`;

  const fmtDate = (ms: number | null) => (ms ? new Date(ms).toLocaleString() : '—');
  /* What an event was SET UP to be, not just how it is doing.
     The row answers who owns it, how many guests and how much was paid; the one thing it could not
     answer is what the host actually built — which is the question behind most support mail. Every
     field is already on the row from the list query, so opening this costs no request and no wait:
     it is a disclosure, not a fetch. */
  let openEvent: string | null = null;
  const yn = (v: unknown) => (v ? '✓' : '✗');
  /** The roll, the gallery, and the paperwork. Grouped because that is how a host meets them. */
  const evSetup = (e: any) => [
    { title: 'The roll', items: [
      ['Shots each', e.max_photos ?? '—'],
      ['Video', e.video_seconds ? `${e.video_seconds}s` : 'off'],
      ['Shapes', e.aspect_ratios || 'any'],
      ['Flash', e.no_flash ? 'blocked' : 'allowed'],
      ['Trick list', yn(e.has_challenges)],
      ['Type', e.event_type || '—'],
    ] },
    { title: 'The gallery', items: [
      ['Reveal', `${e.reveal_mode || '—'}${e.reveal_delay_hours ? ` +${e.reveal_delay_hours}h` : ''}`],
      ['Downloads', yn(e.allow_downloads)],
      ['Hearts', `${yn(e.hearts_enabled)} camera / ${yn(e.gallery_hearts_enabled)} gallery`],
      ['Comments', `${yn(e.comments_enabled)} camera / ${yn(e.gallery_comments_enabled)} gallery`],
      ['Moderation', yn(e.moderation_enabled)],
      ['Face matching', yn(e.face_matching_enabled)],
      ['Rating', e.rating_mode || '—'],
    ] },
    { title: 'Set up', items: [
      ['Theme', yn(e.has_theme)],
      ['Poster', yn(e.has_poster)],
      ['Blurb', yn(e.has_blurb)],
      ['Frames removed', yn(e.branding_removal_paid)],
      ['Keeps for', e.retention_days ? `${e.retention_days}d` : '—'],
      ['Timezone', e.timezone || '—'],
      ['Guests may buy', [e.guest_may_buy_shots && 'shots', e.guest_may_buy_video && 'video',
                          e.guest_may_buy_frames && 'frames'].filter(Boolean).join(', ') || 'nothing'],
      ['Guests may ask', yn(e.guest_may_request)],
    ] },
  ];

  /** A span of time, in the coarsest unit that still says something useful. */
  const rel = (ms: number) => {
    const h = Math.round(ms / 3.6e6);
    if (h < 1) return '<1h';
    return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
  };
  /* What the event is DOING, not just when it stops.
     "3d left" answered how long until expiry and left the question actually being asked
     unanswered: is this running, about to run, or over? Three rows reading "3d left", "2d left",
     "5d left" look like three live events, and any of them may not have started yet — the status
     column was the one place that could say so and did not. */
  type EvState = 'upcoming' | 'live' | 'done' | 'purged';
  const evState = (e: any): EvState => {
    if (e.purged_at) return 'purged';
    const now = Date.now();
    const starts = Number(e.starts_at) || 0;
    const ends = Number(e.expires_at) || 0;
    if (starts && now < starts) return 'upcoming';
    if (ends && now >= ends) return 'done';
    return 'live';
  };
  const evStatus = (e: any): string => {
    const now = Date.now();
    switch (evState(e)) {
      case 'purged':   return '🗑️ purged';
      case 'upcoming': return `starts in ${rel(Number(e.starts_at) - now)}`;
      case 'done':     return `ended ${rel(now - Number(e.expires_at))} ago`;
      // An event with no expiry is running with nothing to count down to, which is worth saying
      // plainly rather than as "ends in NaN".
      default:         return e.expires_at ? `ends in ${rel(Number(e.expires_at) - now)}` : 'running';
    }
  };
  // When all of an event's data is (or was) purged.
  const purgeInfo = (e: any): string => {
    if (e.purged_at) return `purged ${fmtDate(e.purged_at)}`;
    if (!e.purge_at) return 'no purge set';
    const d = e.purge_at - Date.now();
    if (d <= 0) return 'purging soon';
    const h = Math.round(d / 3.6e6);
    return h < 48 ? `purges ~${h}h` : `purges ~${Math.round(h / 24)}d`;
  };

  onMount(async () => {
    // Alerts sent before the standby got its own page link to /siteadmin#standby.
    if (location.hash === '#standby') { location.replace('/siteadmin/standby'); return; }
    const h = location.hash.slice(1);
    if (isTab(h)) tab = h;
    try {
      const me = await getMe();
      user = me.user;
      if (!user?.isAdmin) { loading = false; return; }
      const [ov, ev, us] = await Promise.all([
        api<{ stats: Record<string, number> }>('/api/admin/overview'),
        api<{ events: any[]; counts: { real: number; demo: number } }>(`/api/admin/events?kind=${evKind}`),
        api<{ users: any[]; total: number }>('/api/admin/users?limit=' + PAGE),
      ]);
      stats = ov.stats;
      events = ev.events;
      evCounts = ev.counts ?? { real: events.length, demo: 0 };
      users = us.users;
      usrTotal = us.total ?? us.users.length;
    } catch (e) {
      error = (e as Error).message;
      loading = false;
      return;
    }
    loading = false;
    await tick();
    // The rest load side by side and fill their tabs as they arrive; each one keeps its own
    // failure to itself. loadFunnel was never called here before, so guest feedback, guest
    // top-ups and the referral funnel only ever appeared after creating a promo code.
    await Promise.all([loadStandby(), loadPromos(), loadContact(), loadClientErrors(),
                       loadRevenue(), loadSurvey(), loadAnalytics(), loadFunnel()]);
  });

  const STAT_LABELS: [string, string][] = [
    ['users', 'Users'], ['events', 'Events'], ['active_events', 'Active'],
    ['paid_events', 'Paid'], ['demo_events', 'Demos trialled'],
    ['participants', 'Guests'], ['photos', 'Photos'], ['admins', 'Admins'],
  ];
</script>

<svelte:head><title>Site admin · Snapdini</title></svelte:head>

<SiteNav admin />

<main class="wrap">
  {#if loading}
    <Loading />
  {:else if !user}
    <h1>Site admin</h1>
    <p class="muted">You need to <a href="/app">sign in</a> as an admin to view this.</p>
  {:else if !user.isAdmin}
    <h1>Site admin</h1>
    <p class="muted">This area is for site administrators only.</p>
    <a class="btn" href="/dashboard">← Back to my events</a>
  {:else}
    <!-- Distinct top bar so it's unmistakable you're in platform/site-admin mode. The bar lives in
         AdminBanner so the event manager shows the identical one (Svelte scopes CSS per file). It
         carries no links of its own here: the header below has them, once. -->
    <AdminBanner>🎩 SITE ADMIN MODE — platform-wide controls</AdminBanner>
    <header class="head">
      <div>
        <h1>🎩 Site admin</h1>
        <span class="who">{user.email}</span>
      </div>
      <nav class="head-right" aria-label="Site admin pages">
        <!-- Its own page, not a panel here: alerts open it from a phone mid-incident, and it is the
             one screen in the console that can change infrastructure. The dot is the runner's
             verdict, so trouble is visible from here without opening it. -->
        <a class="btn ghost" href="/siteadmin/standby" title={standbyTitle}>
          <span class="dot {standbyState}" aria-hidden="true"></span>Failover standby
        </a>
        <a class="btn" href="/dashboard">← My events</a>
      </nav>
    </header>
    {#if error}<p class="err">{error}</p>{/if}

    {#if stats}
      <section class="stat-grid">
        {#each STAT_LABELS as [key, label]}
          <div class="stat"><div class="n">{stats[key] ?? 0}</div><div class="l">{label}</div></div>
        {/each}
      </section>
    {/if}

    <!-- One section at a time. The console used to be every panel in one 4,700px column, so the
         thing you came for was always a long scroll away. Each tab has its own address
         (/siteadmin#support) so a link can open the right one; the badges say where work is waiting. -->
    <div class="tabs" role="tablist" aria-label="Site admin sections">
      {#each TABS as t}
        <button class="tab" role="tab" aria-selected={tab === t.id} class:on={tab === t.id} on:click={() => pick(t.id)}>
          {t.label}
          {#if t.id === 'support' && supportOpen}<span class="badge">{supportOpen}</span>{/if}
          {#if t.id === 'events' && activeEventCount}<span class="count">{activeEventCount}</span>{/if}
        </button>
      {/each}
    </div>

    {#if tab === 'overview'}
      {#if revenue?.billingEnabled}
        <section class="panel">
          <h2>Revenue</h2>
          <div class="rev-totals">
            <div class="stat"><div class="n">{money(revenue.totals.all)}</div><div class="l">All time</div></div>
            <div class="stat"><div class="n">{money(revenue.totals.d30)}</div><div class="l">Last 30 days</div></div>
            <div class="stat"><div class="n">{money(revenue.totals.d7)}</div><div class="l">Last 7 days</div></div>
          </div>
          {#if revenue.users.length}
            <div class="table-scroll">
              <table>
                <thead><tr><th>Customer</th><th>Events</th><th>Total spent</th><th></th></tr></thead>
                <tbody>
                  {#each revenue.users as u (rowKey(u))}
                    <tr>
                      <td>{u.email}{#if u.displayName}{' '}<span class="muted">({u.displayName})</span>{/if}</td>
                      <td>{u.events.length}</td>
                      <td>{money(u.totalCents)}</td>
                      <td><button class="linklike" on:click={() => (openUser = openUser === rowKey(u) ? null : rowKey(u))}>{openUser === rowKey(u) ? 'Hide' : 'Details'}</button></td>
                    </tr>
                    {#if openUser === rowKey(u)}
                      <tr class="drill"><td colspan="4">
                        <table class="inner">
                          <thead><tr><th>Event</th><th>Created</th><th>Paid</th></tr></thead>
                          <tbody>
                            {#each u.events as ev}
                              <tr><td>{ev.name}{#if ev.branding}{' '}<span class="muted">· no-frames add-on</span>{/if}</td><td>{fmtDate(ev.createdAt)}</td><td>{money(ev.cents)}</td></tr>
                            {/each}
                          </tbody>
                        </table>
                      </td></tr>
                    {/if}
                  {/each}
                </tbody>
              </table>
            </div>
          {:else}
            <p class="muted">No paid events yet.</p>
          {/if}
        </section>
      {/if}
      <!-- Product analytics. Funnels first, because the operator's question is "where do people give
           up", and a wall of event counts does not answer it. -->
      {#if an}
        <section class="panel">
          <h2>How people use the site
            <span class="count">{an.totals.visits} visits · {an.totals.events} events</span>
          </h2>
          <div class="filterbar">
            <select bind:value={anDays} on:change={loadAnalytics} aria-label="Window">
              <option value={7}>Last 7 days</option>
              <option value={30}>Last 30 days</option>
              <option value={90}>Last 90 days</option>
            </select>
            {#if an.cameraGrantRate !== null}
              <span class="an-note">
                Camera allowed <b>{an.cameraGrantRate}%</b>
                <span class="muted">({an.cameraGranted} allowed / {an.cameraDenied} denied)</span>
              </span>
            {/if}
          </div>

          <div class="an-cols">
            {#each [{ t: 'Host journey', f: an.hostFunnel }, { t: 'Guest journey', f: an.guestFunnel }] as fn}
              <div class="an-funnel">
                <h3>{fn.t}</h3>
                {#each fn.f as s}
                  <div class="an-step">
                    <span class="an-label">{s.step}</span>
                    <span class="an-bar">
                      <!-- Width is relative to the FIRST step, so the shape of the drop is visible
                           at a glance rather than needing the numbers read. -->
                      <span class="an-fill" style="width:{fn.f[0].visits ? Math.max(2, (s.visits / fn.f[0].visits) * 100) : 0}%"></span>
                    </span>
                    <span class="an-n">{s.visits}</span>
                    <span class="an-drop">{s.dropFromPrev === null ? '' : `−${s.dropFromPrev}%`}</span>
                  </div>
                {/each}
              </div>
            {/each}
          </div>

          <div class="an-cols">
            {#if an.topPages?.length}
              <div>
                <h3>Most visited</h3>
                <table><tbody>
                  {#each an.topPages.slice(0, 10) as p}<tr><td>{p.path}</td><td class="num">{p.visits}</td></tr>{/each}
                </tbody></table>
              </div>
            {/if}
            {#if an.tierClicks?.length}
              <div>
                <h3>Pricing tier clicked</h3>
                <table><tbody>
                  {#each an.tierClicks as t}<tr><td>{t.tier === 'free' || !t.tier ? 'Free' : t.tier + ' guests'}</td><td class="num">{t.clicks}</td></tr>{/each}
                </tbody></table>
              </div>
            {/if}
            {#if an.faqOpens?.length}
              <div>
                <h3>Questions opened</h3>
                <table><tbody>
                  {#each an.faqOpens as f}<tr><td>{f.q}</td><td class="num">{f.opens}</td></tr>{/each}
                </tbody></table>
              </div>
            {/if}
          </div>
          <p class="hint" style="margin:10px 0 0">
            First-party and cookieless — nothing is stored on a visitor's device and no third party sees
            it. Visits are grouped by a hash that rotates daily, so it cannot follow anyone between days.
            Raw rows are kept {an.days >= 90 ? '90' : an.days} days.
          </p>
        </section>
      {/if}
      {#if !revenue?.billingEnabled && !an}<p class="muted">Nothing to show yet.</p>{/if}
    {:else if tab === 'events'}
      <section class="panel">
        <h2>Events <span class="count">{evFiltered.length}</span></h2>
        <div class="toolbar">
          <input class="search" placeholder="Search events — name, code, owner…" bind:value={evQuery} />
          <div class="seg">
            <button class="seg-btn" class:on={evKind === 'real' && !evShowInactive}
                    on:click={() => { evShowInactive = false; if (evKind !== 'real') loadEvents('real'); }}>Active <small>({activeEventCount})</small></button>
            <button class="seg-btn" class:on={evKind === 'real' && evShowInactive}
                    on:click={() => { evShowInactive = true; if (evKind !== 'real') loadEvents('real'); }}>All <small>({evCounts.real})</small></button>
            <!-- Demo rolls are nobody's event, so they get their own tab rather than padding "All". -->
            <button class="seg-btn" class:on={evKind === 'demo'}
                    on:click={() => loadEvents('demo')}>Demos <small>({evCounts.demo})</small></button>
          </div>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Event</th><th>Details</th><th>Paid</th><th>Status</th><th>Created</th><th></th></tr></thead>
            <tbody>
              {#each evPaged as e}
                <tr>
                  <td>
                    <div class="ev-name">{e.name}</div>
                    <code class="ev-code">{e.slug || e.join_code}</code>
                  </td>
                  <td class="stacked muted">
                    <div>👤 {e.owner || 'anon'}</div>
                    <div>👥 {e.participants}/{e.guest_cap} guests</div>
                    <div>🖼️ {e.photos} photos</div>
                  </td>
                  <!-- `paid` is true for demos too (they bypass billing), so a tick here read as a
                       sale. Show the amount actually taken, and label demos as what they are. -->
                  <td>{#if !e.owner}Demo{:else if e.amount_paid_cents > 0}${(e.amount_paid_cents / 100).toFixed(2)}{e.refunded_at ? ' (refunded)' : ''}{:else if e.amount_due_cents > 0}<span class="unpaid" title="Booked on a paid plan, checkout never finished: guests can't join until it's paid">Unpaid · ${(e.amount_due_cents / 100).toFixed(2)} due</span>{:else}—{/if}</td>
                  <td class="stacked">
                    <div class="ev-status {evState(e)}">{evStatus(e)}</div>
                    <div class="purge-line">{purgeInfo(e)}</div>
                  </td>
                  <td class="muted nowrap">{fmtDate(e.created_at)}</td>
                  <td class="nowrap">
                    <button class="linklike" aria-expanded={openEvent === e.id}
                            on:click={() => (openEvent = openEvent === e.id ? null : e.id)}
                            title="What this event was set up to be">{openEvent === e.id ? 'Hide' : 'Setup'}</button>
                    {#if e.organizer_code}<a class="manage" href={`/admin/${e.join_code}#${encodeURIComponent(e.organizer_code)}`} title="Open the full manager for this event (support override)">Manage →</a>{/if}
                    <!-- `paid` is true for demos and free-tier events (both amount 0), so gating on it
                         offered a Refund button beside 25 events with nothing to refund. Gate on money
                         actually taken, and render nothing at all when there is none. -->
                    {#if e.amount_paid_cents > 0 && !e.refunded_at}<button class="mini-refund" on:click={() => doRefund(e)} disabled={refundingId === e.id} title="Full Stripe refund + lock">{refundingId === e.id ? '…' : 'Refund'}</button>
                    {:else if e.refunded_at}<span class="refunded-tag" title="Refunded">↩ refunded</span>{/if}
                  </td>
                </tr>
                {#if openEvent === e.id}
                  <!-- Same `.drill` row the revenue table uses for its own expansion, so the page has
                       one way of opening something rather than two that look slightly different. -->
                  <tr class="drill"><td colspan="6">
                    <div class="setup">
                      {#each evSetup(e) as group}
                        <div class="setup-g">
                          <div class="setup-h">{group.title}</div>
                          {#each group.items as [k, v]}
                            <div class="setup-r"><span>{k}</span><b>{v}</b></div>
                          {/each}
                        </div>
                      {/each}
                    </div>
                  </td></tr>
                {/if}
              {/each}
              {#if !evFiltered.length}<tr><td colspan="6" class="muted">{events.length ? (evKind === 'demo' || evShowInactive ? 'No matches.' : 'No active events — switch to “All”.') : (evKind === 'demo' ? 'No demo rolls.' : 'No events yet.')}</td></tr>{/if}
            </tbody>
          </table>
        </div>
        {#if pageCount(evFiltered.length) > 1}
          <div class="pager">
            <button class="pg" on:click={() => (evPage = Math.max(1, evPage - 1))} disabled={evPage <= 1}>‹ Prev</button>
            <span>Page {Math.min(evPage, pageCount(evFiltered.length))} / {pageCount(evFiltered.length)}</span>
            <button class="pg" on:click={() => (evPage = Math.min(pageCount(evFiltered.length), evPage + 1))} disabled={evPage >= pageCount(evFiltered.length)}>Next ›</button>
          </div>
        {/if}
      </section>
    {:else if tab === 'users'}
      <section class="panel">
        <h2>Users <span class="count">{usrTotal}</span></h2>
        <div class="filterbar">
          <input class="search" placeholder="Search users — email or name…"
                 bind:value={usrQuery} on:input={onUsrQuery} />
          <select bind:value={usrStatus} on:change={setUsrFilter} aria-label="Filter by account status">
            <option value="all">Any status</option>
            <option value="verified">Verified</option>
            <option value="unverified">Never verified</option>
            <option value="admin">Admins</option>
          </select>
          <select bind:value={usrHas} on:change={setUsrFilter} aria-label="Filter by events created">
            <option value="all">Any activity</option>
            <option value="events">Has created an event</option>
            <option value="none">Never created one</option>
          </select>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Email</th><th>Name</th><th>Events</th><th>Verified</th><th>Admin</th><th>Joined</th></tr></thead>
            <tbody>
              {#each users as u}
                <tr>
                  <td>{u.email}</td>
                  <td class="muted">{u.display_name || '—'}</td>
                  <td>{u.events}</td>
                  <td>{u.email_verified_at ? '✅' : '—'}</td>
                  <td>{u.is_admin ? '🎩' : '—'}</td>
                  <td class="muted">{fmtDate(u.created_at)}</td>
                </tr>
              {/each}
              {#if !users.length}<tr><td colspan="6" class="muted">{usrLoading ? 'Loading…' : (usrQuery || usrStatus !== 'all' || usrHas !== 'all' ? 'No matches.' : 'No users yet.')}</td></tr>{/if}
            </tbody>
          </table>
        </div>
        {#if usrTotal > PAGE}
          <div class="pager">
            <button class="pg" on:click={() => usrGo(-1)} disabled={usrPage <= 1 || usrLoading}>‹ Prev</button>
            <!-- Says what is on screen against the real total, so a growing table can never quietly
                 stop showing rows the way a fixed LIMIT did. -->
            <span>{(usrPage - 1) * PAGE + 1}–{Math.min(usrPage * PAGE, usrTotal)} of {usrTotal}</span>
            <button class="pg" on:click={() => usrGo(1)} disabled={usrPage * PAGE >= usrTotal || usrLoading}>Next ›</button>
          </div>
        {/if}
      </section>
    {:else if tab === 'support'}
      <section class="panel">
        <h2>Contact messages <span class="count">{msgFiltered.length}</span>{#if contactUnhandled}<span class="badge">{contactUnhandled} new</span>{/if}</h2>
        <p class="field-hint">Submissions from the contact form. Every message is stored here even if email forwarding is off or fails — “Emailed” shows whether it also reached the support inbox.</p>
        <div class="toolbar">
          <input class="search" placeholder="Search messages — name, email, text…" bind:value={msgQuery} />
          <div class="seg">
            <button class="seg-btn" class:on={!msgShowDone} on:click={() => (msgShowDone = false)}>Open <small>({contactUnhandled})</small></button>
            <button class="seg-btn" class:on={msgShowDone} on:click={() => (msgShowDone = true)}>All <small>({contactMsgs.length})</small></button>
          </div>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>From</th><th>Type</th><th>Message</th><th>Emailed</th><th>Received</th><th></th></tr></thead>
            <tbody>
              {#each msgPaged as m}
                <tr class={m.handled ? 'done' : ''}>
                  <td>
                    <div>{m.name || 'Anonymous'}</div>
                    {#if m.email}<a class="muted" href={`mailto:${m.email}`}>{m.email}</a>{/if}
                  </td>
                  <td>{m.kind && m.kind !== 'contact' ? m.kind : 'contact'}</td>
                  <td class="msg">{m.message}{#if m.imageFilename}<br><a href={`/api/admin/feedback-image/${m.imageFilename.split('/').pop()}`} target="_blank" rel="noopener">📎 screenshot</a>{/if}</td>
                  <td>{m.emailed ? '✅' : '—'}</td>
                  <td class="muted">{fmtDate(m.created_at)}</td>
                  <td><button class="link-btn" on:click={() => toggleHandled(m.id)}>{m.handled ? 'reopen' : 'mark done'}</button></td>
                </tr>
              {/each}
              {#if !msgFiltered.length}<tr><td colspan="6" class="muted">{contactMsgs.length ? (msgShowDone ? 'No matches.' : 'No open messages — switch to “All”.') : 'No messages yet.'}</td></tr>{/if}
            </tbody>
          </table>
        </div>
        {#if pageCount(msgFiltered.length) > 1}
          <div class="pager">
            <button class="pg" on:click={() => (msgPage = Math.max(1, msgPage - 1))} disabled={msgPage <= 1}>‹ Prev</button>
            <span>Page {Math.min(msgPage, pageCount(msgFiltered.length))} / {pageCount(msgFiltered.length)}</span>
            <button class="pg" on:click={() => (msgPage = Math.min(pageCount(msgFiltered.length), msgPage + 1))} disabled={msgPage >= pageCount(msgFiltered.length)}>Next ›</button>
          </div>
        {/if}
      </section>
      <section class="panel">
        <h2>Client errors <span class="count">{errFiltered.length}</span>{#if errOpenGroups}<span class="badge">{errOpenGroups} open</span>{/if}</h2>
        <p class="field-hint">Diagnostic reports from guests' devices (e.g. failed uploads, camera errors) — technical only, no photos or personal content. One row per problem; open it for the stack, the device and who hit it.</p>
        <div class="toolbar">
          <input class="search" placeholder="Search errors — message, context, code…" bind:value={errQuery} />
          <div class="seg">
            <button class="seg-btn" class:on={!errShowDone} on:click={() => (errShowDone = false)}>Open <small>({errOpenGroups})</small></button>
            <button class="seg-btn" class:on={errShowDone} on:click={() => (errShowDone = true)}>All <small>({errGroups.length})</small></button>
          </div>
        </div>
        <div class="table-scroll">
          <table>
            <thead><tr><th>Problem</th><th>Seen</th><th>Guests</th><th>Event</th><th>Last</th><th></th></tr></thead>
            <tbody>
              {#each errPaged as g}
                <tr class={g.handled ? 'done' : ''}>
                  <td class="msg">
                    <div>{g.message}</div>
                    {#if g.context}<span class="chip">{g.context}</span>{/if}
                  </td>
                  <!-- The count IS the feature. Twelve reports of one thing and one report of
                       another used to occupy twelve rows and one; now they occupy one row each and
                       the twelve says so. The open tally appears only when a group is part-handled,
                       which is what a group that RECURRED after being resolved looks like. -->
                  <td class="num"><b>{g.count}×</b>{#if g.open && g.open !== g.count}<div class="purge-line">{g.open} since resolved</div>{/if}</td>
                  <td class="num">{g.guests || '—'}</td>
                  <td class="muted">{(g.eventCodes ?? []).slice(0, 2).join(', ') || '—'}{#if (g.eventCodes ?? []).length > 2}<span class="muted"> +{g.eventCodes.length - 2}</span>{/if}</td>
                  <td class="muted nowrap">{fmtDate(g.lastSeen)}</td>
                  <td class="nowrap">
                    <button class="linklike" aria-expanded={openErr === g.key}
                            on:click={() => (openErr = openErr === g.key ? null : g.key)}
                            title="Stack, device, connection and who hit it">{openErr === g.key ? 'Hide' : 'Detail'}</button>
                    <button class="link-btn" on:click={() => toggleErrHandled(g)}>{g.handled ? 'reopen' : 'resolve'}</button>
                  </td>
                </tr>
                {#if openErr === g.key}
                  <!-- The same `.drill` row the events and revenue tables open, so the page has one
                       way of opening something rather than three that look slightly different.
                       Costs no request: the group already arrived with its occurrences. -->
                  <tr class="drill"><td colspan="6">
                    <div class="setup">
                      <div class="setup-g">
                        <div class="setup-h">Where</div>
                        <div class="setup-r"><span>Context</span><b>{g.context || '—'}</b></div>
                        <div class="setup-r"><span>Page</span><b>{g.latest?.url || '—'}</b></div>
                        <div class="setup-r"><span>First seen</span><b>{fmtDate(g.firstSeen)}</b></div>
                        <div class="setup-r"><span>Last seen</span><b>{fmtDate(g.lastSeen)}</b></div>
                      </div>
                      <div class="setup-g">
                        <div class="setup-h">Latest device</div>
                        <div class="setup-r"><span>Mode</span><b>{g.latest?.displayMode || '—'}</b></div>
                        <div class="setup-r"><span>Viewport</span><b>{g.latest?.viewport || '—'}</b></div>
                        <div class="setup-r"><span>Connection</span><b>{g.latest?.connection || '—'}</b></div>
                        <div class="setup-r"><span>Outcome</span><b>{g.latest?.outcome || 'not reported'}</b></div>
                      </div>
                      <div class="setup-g">
                        <div class="setup-h">Build</div>
                        <!-- Two versions on purpose: a disagreement means the guest was running a
                             bundle we had already replaced, which is the difference between "the fix
                             did not work" and "the fix never reached them". -->
                        <div class="setup-r"><span>Deployed</span><b>{(g.versions ?? []).join(', ') || '—'}</b></div>
                        <div class="setup-r"><span>Their build</span><b>{g.latest?.clientBuild || '—'}</b></div>
                        <div class="setup-r"><span>Guests hit</span><b>{g.guests || '—'}</b></div>
                        <div class="setup-r"><span>Reports</span><b>{g.count}</b></div>
                      </div>
                    </div>
                    <!-- The one field whose absence made a report unactionable: production holds a
                         row reading `camera: TypeError Type error` and nothing else. Say so out loud
                         when it is missing, rather than rendering an empty box. -->
                    {#if g.latest?.stack}
                      <pre class="stack">{g.latest.stack}</pre>
                    {:else}
                      <p class="field-hint">No stack — reported by a client build older than this field, or from a call site that had no error object to pass.</p>
                    {/if}
                    {#if g.occurrences?.length > 1}
                      <table class="inner">
                        <thead><tr><th>When</th><th>Guest</th><th>Event</th><th>Device</th><th>Outcome</th></tr></thead>
                        <tbody>
                          {#each g.occurrences as o}
                            <tr>
                              <td class="muted nowrap">{fmtDate(o.at)}</td>
                              <td>{errGuest(o)}</td>
                              <td class="muted">{o.eventCode || '—'}</td>
                              <td class="muted">{errDevice(o)}</td>
                              <td class="muted">{o.outcome || '—'}</td>
                            </tr>
                          {/each}
                        </tbody>
                      </table>
                      {#if g.count > g.occurrences.length}
                        <p class="field-hint">Showing the {g.occurrences.length} most recent of {g.count}.</p>
                      {/if}
                    {/if}
                  </td></tr>
                {/if}
              {/each}
              {#if !errFiltered.length}<tr><td colspan="6" class="muted">{errGroups.length ? (errShowDone ? 'No matches.' : 'No open errors — switch to “All”.') : 'No client errors reported. 🎉'}</td></tr>{/if}
            </tbody>
          </table>
        </div>
        {#if pageCount(errFiltered.length) > 1}
          <div class="pager">
            <button class="pg" on:click={() => (errPage = Math.max(1, errPage - 1))} disabled={errPage <= 1}>‹ Prev</button>
            <span>Page {Math.min(errPage, pageCount(errFiltered.length))} / {pageCount(errFiltered.length)}</span>
            <button class="pg" on:click={() => (errPage = Math.min(pageCount(errFiltered.length), errPage + 1))} disabled={errPage >= pageCount(errFiltered.length)}>Next ›</button>
          </div>
        {/if}
      </section>
      <section class="panel">
        <h2>Survey responses <span class="count">{surveyFilter === 'all' ? surveyTotal : `${surveys.length} / ${surveyTotal}`}</span></h2>
        <div class="filterbar">
          <select bind:value={surveyFilter} on:change={loadSurvey} aria-label="Filter survey responses">
            <option value="all">All responses</option>
            <option value="testimonial">Cleared to quote</option>
            <option value="promoter">Promoters (NPS 9+)</option>
            <option value="detractor">Detractors (NPS ≤6)</option>
          </select>
        </div>
        {#if !surveys.length}
          <p class="muted">No responses yet.</p>
        {:else}
          <div class="table-scroll">
            <table>
              <thead><tr><th>Event</th><th>Overall</th><th>Setup</th><th>Guests</th><th>Value</th><th>NPS</th><th>Comments</th><th>Contact?</th><th>When</th></tr></thead>
              <tbody>
                {#each surveys as s}
                  <tr>
                    <td><div class="ev-name">{s.eventName}</div><code class="ev-code">{s.joinCode}</code></td>
                    <td class="score">{s.overall ?? '—'}</td>
                    <td class="score">{s.setup ?? '—'}</td>
                    <td class="score">{s.guestExperience ?? '—'}</td>
                    <td class="score">{s.value ?? '—'}</td>
                    <td class="score">{s.nps ?? '—'}</td>
                    <td class="muted">{#each parseComments(s.comments) as [k, v]}<div class="cmt-line"><b>{k}:</b> {v}</div>{/each}</td>
                    <td>{s.contactOptIn ? '✅' : '—'}</td>
                    <td class="muted nowrap">{fmtDate(s.created_at)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </section>
      <section class="panel">
        <!-- What guests said about USING it — a different respondent from the host survey. -->
        {#if guestFeedbackRows.length}
          <h2>Guest feedback{guestFeedbackAvg ? ` · ${guestFeedbackAvg.toFixed(1)}★ avg` : ''}</h2>
          <div class="table-scroll">
            <table>
              <thead><tr><th>Rating</th><th>Guest</th><th>Event</th><th>Comment</th></tr></thead>
              <tbody>
                {#each guestFeedbackRows as g}
                  <tr>
                    <td>{g.rating ? '★'.repeat(g.rating) : '—'}</td>
                    <td>{g.guest_name || 'anonymised'}</td>
                    <td>{g.event_name}<br /><small class="muted">{g.join_code}</small></td>
                    <td>{g.comment || ''}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </section>
    {:else if tab === 'sales'}
      <section class="panel">
        <h2>Promo codes <span class="count">{promoState === 'all' ? promoTotal : `${promos.length} / ${promoTotal}`}</span></h2>
        <div class="filterbar">
          <select bind:value={promoState} on:change={loadPromos} aria-label="Filter promo codes">
            <option value="all">All codes</option>
            <option value="active">Usable now</option>
            <option value="used">Fully redeemed</option>
            <option value="expired">Expired</option>
            <option value="off">Switched off</option>
          </select>
        </div>
        {#if !promoBilling}
          <p class="muted">Billing isn't enabled on this instance, so promo codes are off.</p>
        {:else}
          <div class="promo-form">
            <input class="in" placeholder="CODE (e.g. LAUNCH20)" bind:value={pCode} maxlength="40" />
            <select class="in" bind:value={pType}>
              <option value="percent">% off</option>
              <option value="amount">$ off</option>
            </select>
            <input class="in sm" type="number" min="1" placeholder={pType === 'percent' ? '20' : '5'} bind:value={pValue} />
            <input class="in sm" type="number" min="1" placeholder="Max uses" bind:value={pMax} />
            <input class="in" type="date" bind:value={pExpiry} title="Expires (optional)" />
            <button class="btn" on:click={createPromo} disabled={pBusy}>{pBusy ? 'Creating…' : 'Create'}</button>
          </div>
          <p class="field-hint">Leave max uses / expiry blank for unlimited. Stripe enforces limits at checkout.</p>
          <div class="table-scroll">
            <table>
              <thead><tr><th>Code</th><th>Discount</th><th>Used</th><th>Max</th><th>Expires</th><th>Active</th><th></th></tr></thead>
              <tbody>
                {#each promos as p}
                  <tr>
                    <td><code>{p.code}</code></td>
                    <td>{discountLabel(p)}</td>
                    <td>{p.timesRedeemed}</td>
                    <td>{p.maxRedemptions ?? '∞'}</td>
                    <td class="muted">{p.expiresAt ? fmtDate(p.expiresAt) : '—'}</td>
                    <td>{p.active ? '✅' : '⛔'}</td>
                    <td>{#if p.active}<button class="link-btn" on:click={() => deactivatePromo(p.id)}>deactivate</button>{/if}</td>
                  </tr>
                {/each}
                {#if !promos.length}<tr><td colspan="7" class="muted">{promoState === 'all' ? 'No promo codes yet.' : 'None in this state.'}</td></tr>{/if}
              </tbody>
            </table>
          </div>
        {/if}
        <!-- Guest top-ups. Participant-level payments were invisible here, so a refund meant the Stripe
             dashboard. Change-of-mind is declined as policy, but a path has to exist for genuine
             failures — Australian Consumer Law does not allow contracting out of that. -->
        {#if guestPayments.length}
          <h2>Guest top-ups</h2>
          <div class="table-scroll">
            <table>
              <thead><tr><th>Guest</th><th>Event</th><th>Shots</th><th>Paid</th><th></th></tr></thead>
              <tbody>
                {#each guestPayments as g}
                  <tr>
                    <td>{g.name}<br /><small class="muted">{g.email || 'no email'}</small></td>
                    <td>{g.event_name}<br /><small class="muted">{g.join_code}</small></td>
                    <td>+{g.extra_photos}</td>
                    <td>{money(g.amount_paid_cents)}</td>
                    <td>
                      <button class="btn ghost sm" disabled={refunding === g.id}
                              on:click={() => refundGuest(g.id, g.name)}>
                        {refunding === g.id ? 'Refunding…' : 'Refund'}
                      </button>
                    </td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}

        <!-- Referral funnel. The step that matters is signups → events created: that is exactly
             where paid traffic dies, so it is the comparison worth watching. -->
        {#if funnel}
          <h2>Referral funnel</h2>
          <div class="stats">
            <div class="stat"><b>{funnel.totals?.gallery_views ?? 0}</b><span>Gallery views</span></div>
            <div class="stat"><b>{funnel.totals?.referral_clicks ?? 0}</b><span>Referral clicks</span></div>
            <div class="stat"><b>{funnel.totals?.referred_signups ?? 0}</b><span>Referred signups</span></div>
            <div class="stat"><b>{funnel.totals?.referred_events ?? 0}</b><span>Events created</span></div>
            <div class="stat"><b>{funnel.totals?.referred_paid ?? 0}</b><span>Paid</span></div>
            <div class="stat"><b>{money(funnel.totals?.referred_cents ?? 0)}</b><span>Revenue</span></div>
            <div class="stat"><b>{funnel.engagement?.photo_views ?? 0}</b><span>Photo views</span></div>
            <div class="stat"><b>{funnel.engagement?.photo_downloads ?? 0}</b><span>Downloads</span></div>
          </div>
          {#if funnel.sources?.length}
            <!-- Every gallery ever viewed is a row, and most are demo rolls with one view. The top
                 ten by views are the ones that can say anything about referrals. -->
            <div class="table-scroll">
              <table>
                <thead><tr><th>Source gallery</th><th class="num">Views</th><th class="num">Clicks</th><th class="num">Signups</th><th class="num">Events</th></tr></thead>
                <tbody>
                  {#each [...funnel.sources].sort((a, b) => b.gallery_views - a.gallery_views).slice(0, 10) as srcRow}
                    <tr>
                      <td>{srcRow.name} <span class="muted">({srcRow.join_code})</span></td>
                      <td class="num">{srcRow.gallery_views}</td><td class="num">{srcRow.referral_clicks}</td>
                      <td class="num">{srcRow.signups}</td><td class="num">{srcRow.events_created}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
            {#if funnel.sources.length > 10}<p class="field-hint">Top 10 of {funnel.sources.length} galleries by views.</p>{/if}
          {:else}
            <p class="muted">No gallery activity yet — this fills in once guests view a gallery.</p>
          {/if}
        {/if}

      </section>
    {:else if tab === 'activity'}
      <!-- Every change a site admin has made to an event they do not own, newest first.
           Read-only by design: there is no revert here and there is not going to be one — see
           AdminActionLog for why the before-value plus the ordinary control beats an undo button. -->
      <section class="panel">
        <AdminActionLog heading="Admin actions on customers' events" />
      </section>
    {/if}
  {/if}
</main>

<style>
  .wrap { max-width: 1100px; margin: 0 auto; padding: 0 16px 64px; }
  /* The "site-admin mode" bar's own styles moved into AdminBanner — including `.exit`, which the
     slotted link still carries: slotted markup keeps the CALLER's scope, so the component styles it
     through a :global() under its own wrapper. Nothing to declare here. */
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding-top: 6px; }
  .head-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .head-right .btn { margin-top: 0; display: inline-flex; align-items: center; gap: 7px; }
  .btn.ghost { border: 1px solid var(--border); }
  .dot { width: 9px; height: 9px; border-radius: 50%; background: var(--text-muted); opacity: .6; flex: none; }
  .dot.ok { background: var(--success, #2e9e5b); opacity: 1; }
  .dot.bad { background: var(--danger, #c0392b); opacity: 1; }
  .dot.stale { background: var(--accent, #b08b08); opacity: 1; }
  /* Pinned under the site nav, so switching section never needs a scroll back up. Scrolls
     sideways on a phone rather than wrapping into two rows of tabs. */
  .tabs { position: sticky; top: var(--nav-h, 62px); z-index: 5; display: flex; gap: 2px; overflow-x: auto;
    margin: 0 -16px 22px; padding: 0 16px; background: var(--bg); border-bottom: 1px solid var(--border, #e5e5e5); scrollbar-width: none; }
  .tab { background: none; border: none; border-bottom: 2px solid transparent; padding: 12px 14px 10px; font: inherit;
    font-size: .9rem; font-weight: 700; color: var(--text-muted); cursor: pointer; white-space: nowrap;
    display: inline-flex; align-items: center; gap: 7px; }
  .tab:hover { color: var(--text); }
  .tab.on { color: var(--text); border-bottom-color: var(--accent, #b08b08); }
  h1 { margin: 0 0 2px; }
  .who { color: var(--text-muted); font-size: 0.86rem; }
  .muted { color: var(--text-muted); }
  .err { color: #c0392b; }
  .stat-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(96px, 1fr)); gap: 10px; margin: 18px 0 18px; }
  .stat { background: var(--surface, #fff); border: 1px solid var(--border, #e5e5e5); border-radius: 12px; padding: 11px 8px; text-align: center; }
  .stat .n { font-size: 1.45rem; font-weight: 800; }
  .stat .l { font-size: 0.78rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: .03em; }
  .panel { margin-bottom: 30px; }
  /* Tabs hold several sections each; give each heading after the first room to start a new one. */
  .panel > h2:not(:first-child) { margin-top: 30px; }
  /* The referral funnel's figures — never styled, because loadFunnel was never called. */
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 10px; margin: 0 0 12px; }
  .stats .stat { display: flex; flex-direction: column; gap: 2px; padding: 10px 8px; }
  .stats .stat b { font-size: 1.25rem; font-weight: 800; }
  .stats .stat span { font-size: 0.72rem; color: var(--text-muted); text-transform: uppercase; letter-spacing: .03em; }
  .panel h2 { font-size: 1.05rem; display: flex; align-items: center; gap: 8px; }
  .count { background: var(--border, #eee); color: var(--text-muted); border-radius: 999px; padding: 1px 9px; font-size: 0.78rem; font-weight: 700; }
  .table-scroll { overflow-x: auto; border: 1px solid var(--border, #e5e5e5); border-radius: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 0.86rem; }
  th, td { text-align: left; padding: 9px 12px; white-space: nowrap; vertical-align: top; }
  .ev-name { font-weight: 700; white-space: normal; max-width: 220px; overflow-wrap: anywhere; }
  .ev-code { display: inline-block; margin-top: 3px; font-size: 0.72rem; background: var(--border, #f0f0f0); padding: 1px 6px; border-radius: 5px; }
  .stacked { font-size: 0.78rem; line-height: 1.6; }
  /* Colour carries the state as well as the words, so a long list can be scanned rather than read.
     The words still say it on their own — this is a second channel, not the only one. */
  /* Three columns that collapse to one — the admin gets opened on a phone as often as not, and a
     fixed three-across turns each value into a two-character column. */
  .setup { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px 22px; padding: 4px 2px 8px; }
  .setup-g { min-width: 0; }
  .setup-h { font-weight: 800; font-size: .74rem; text-transform: uppercase; letter-spacing: .06em;
    color: var(--muted, #8a8578); margin-bottom: 6px; }
  .setup-r { display: flex; justify-content: space-between; gap: 12px; padding: 3px 0;
    border-bottom: 1px solid var(--border, #3a3630); font-size: .82rem; }
  .setup-r:last-child { border-bottom: none; }
  .setup-r span { color: var(--muted, #8a8578); }
  .setup-r b { font-weight: 700; text-align: right; overflow-wrap: anywhere; }

  .ev-status { font-weight: 700; }
  .ev-status.live { color: var(--success, #2e9e5b); }
  .ev-status.upcoming { color: var(--accent, #b08b08); }
  .ev-status.done, .ev-status.purged { color: var(--muted, #8a8578); }
  .purge-line { font-size: 0.7rem; color: var(--text-muted); }
  .nowrap { white-space: nowrap; }
  thead th { background: var(--surface-2, #fafafa); border-bottom: 1px solid var(--border, #e5e5e5); font-size: 0.74rem; text-transform: uppercase; letter-spacing: .03em; color: var(--text-muted); }
  tbody tr:not(:last-child) td { border-bottom: 1px solid var(--border, #f0f0f0); }
  code { background: var(--border, #f0f0f0); padding: 1px 6px; border-radius: 5px; }
  .manage { color: var(--accent); text-decoration: none; font-weight: 700; white-space: nowrap; }
  .manage:hover { text-decoration: underline; }
  .mini-refund { margin-left: 8px; font-size: .74rem; font-weight: 700; padding: 3px 9px; border-radius: 6px;
    border: 1px solid var(--danger, #c0392b); background: transparent; color: var(--danger, #c0392b); cursor: pointer; }
  .mini-refund:disabled { opacity: .5; cursor: default; }
  .refunded-tag { margin-left: 8px; font-size: .72rem; color: var(--text-muted); }
  .score { text-align: center; font-variant-numeric: tabular-nums; font-weight: 700; }
  .cmt-line { margin: 2px 0; }
  .btn { display: inline-block; margin-top: 10px; padding: 8px 14px; border-radius: 10px; background: var(--accent-fill); color: var(--accent-ink, #111); text-decoration: none; border: none; cursor: pointer; font: inherit; font-weight: 700; }
  .promo-form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 6px; }
  /* `.search` already set these; `.in` did not, so the promo-code inputs fell back to the
     browser default (white) and ignored dark mode. */
  .in { padding: 8px 10px; border: 1px solid var(--border, #ddd); border-radius: 9px; font-size: 0.9rem;
        background: var(--bg); color: var(--text); }
  .in::placeholder { color: var(--text-muted); }
  .in.sm { width: 110px; }
  .promo-form .btn { margin-top: 0; }
  .field-hint { font-size: 0.76rem; color: var(--text-muted); margin: 2px 0 12px; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin: 0 0 10px; }
  .search { flex: 1; min-width: 200px; max-width: 360px; margin: 0; padding: 8px 11px; border: 1px solid var(--border, #ddd); border-radius: 9px; font-size: 0.88rem; background: var(--bg); color: var(--text); }
  .seg { display: inline-flex; border: 1px solid var(--border, #ddd); border-radius: 9px; overflow: hidden; }
  .seg-btn { background: transparent; border: none; padding: 8px 14px; font: inherit; font-size: 0.82rem; font-weight: 700; color: var(--text-muted); cursor: pointer; }
  .seg-btn.on { background: var(--accent-fill); color: var(--accent-ink, #111); }
  .seg-btn small { font-weight: 600; opacity: 0.8; }
  .an-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 20px; margin-top: 6px; }
  .an-funnel h3, .an-cols h3 { font-size: .9rem; margin: 0 0 8px; }
  .an-step { display: grid; grid-template-columns: 1fr 90px 46px 52px; align-items: center; gap: 8px; padding: 3px 0; font-size: .84rem; }
  .an-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .an-bar { background: var(--border); border-radius: 999px; height: 8px; overflow: hidden; }
  .an-fill { display: block; height: 100%; background: var(--accent-fill); border-radius: 999px; }
  .an-n { text-align: right; font-variant-numeric: tabular-nums; font-weight: 700; }
  .an-drop { text-align: right; font-variant-numeric: tabular-nums; color: var(--text-muted); font-size: .78rem; }
  .an-note { font-size: .84rem; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .filterbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px; }
  .filterbar .search { flex: 1 1 220px; margin-bottom: 0; }
  .filterbar select {
    padding: 8px 10px; border-radius: 9px; font: inherit;
    background: var(--surface); color: var(--text); border: 1px solid var(--border);
  }
  .btn.ghost { background: transparent; color: var(--text); border-color: var(--border); }
  .pager { display: flex; align-items: center; gap: 14px; justify-content: center; margin-top: 12px; font-size: 0.82rem; color: var(--text-muted); }
  .pg { background: none; border: 1px solid var(--border, #ddd); color: var(--text); border-radius: 9px; padding: 6px 12px; font-size: 0.82rem; cursor: pointer; }
  .pg:hover:not(:disabled) { border-color: var(--accent); }
  .pg:disabled { opacity: 0.4; cursor: default; }
  .link-btn { background: none; border: none; color: #c0392b; cursor: pointer; font-size: 0.82rem; text-decoration: underline; padding: 0; }
  .badge { background: #c0392b; color: #fff; border-radius: 999px; padding: 1px 9px; font-size: 0.72rem; font-weight: 700; }
  td.msg { white-space: normal; max-width: 480px; }
  /* A context label beside a message. `.ev-code` already looks exactly like this and is not
     reused, because the next reader would take a value styled as an event code for one. */
  .chip { display: inline-block; margin-top: 3px; font-size: 0.72rem; background: var(--border, #f0f0f0); padding: 1px 6px; border-radius: 5px; color: var(--text-muted); }
  /* Scrolls rather than grows: a stack is occasionally forty frames, and one long one would push
     every other group off the screen — the defect this whole panel was rebuilt to stop. */
  .stack { margin: 10px 0 0; padding: 10px 12px; background: var(--surface-2, #fafafa); border: 1px solid var(--border, #e5e5e5); border-radius: 8px;
    font-size: 0.72rem; line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 220px; overflow: auto; }
  tbody tr.done { opacity: 0.5; }
  @media (max-width: 560px) {
    /* Four across on a phone: eight tiles were three rows, pushing the tabs below the fold. */
    .stat-grid { grid-template-columns: repeat(4, 1fr); gap: 6px; margin: 14px 0; }
    .stat-grid .stat { padding: 8px 2px; border-radius: 10px; }
    .stat-grid .stat .n { font-size: 1.1rem; }
    .stat-grid .stat .l { font-size: .62rem; letter-spacing: 0; overflow-wrap: anywhere; }
  }
  .rev-totals { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
  .rev-totals .stat { min-width: 130px; }
  table.inner { width: 100%; margin: 2px 0; font-size: 0.82rem; }
  tr.drill > td { background: var(--surface, #faf9f7); padding: 6px 10px; }
  .linklike { background: none; border: none; color: var(--accent, #b8860b); cursor: pointer; font: inherit; text-decoration: underline; padding: 0; }
  .unpaid { color: #b45309; font-weight: 600; white-space: nowrap; }
</style>
