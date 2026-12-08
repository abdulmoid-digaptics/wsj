'use client';
/**
 * "Today": the admin home. Built around one question per area (dashboard-designer F-pattern):
 *   1. Hero: date, greeting, what needs you right now, one-click shortcuts.
 *   2. Headline numbers with a 14-day trend and the change against the 14 days before.
 *   3. Money/orders/inquiries chart (14 or 28 days) next to the "Needs your attention" list.
 *   4. Coming up (bookings timeline) and content & marketing.
 * Works the same for Admin, Editor and Viewer (shortcuts that change things are hidden for Viewers).
 */
import {useCallback, useEffect, useMemo, useState, type ComponentType} from 'react';
import {AlertTriangle, ArrowDownRight, ArrowRight, ArrowUpRight, BookOpen, CalendarDays, CheckCircle2, CircleDollarSign, Clock, CreditCard, ExternalLink, LifeBuoy, Mail, MailWarning, Megaphone, MessageSquare, Minus, PenLine, RefreshCw, Repeat, Send, Sparkles, Tag, UserPlus} from 'lucide-react';
import './admin-simple.css';
import './admin-today-v2.css';
import {ApiError, request} from './api';
import {Drawer, EmptyState, SkeletonCards, useToast} from './ui';

type Trend = {days: string[]; revenueCents: number[]; paidOrders: number[]; inquiries: number[]; newCustomers: number[]; newSubscribers: number[]};
type Overview = {
  generatedAt: string;
  trend?: Trend;
  attention: {newInquiries: number; openSupport: number; pendingOrders: number; failedOrders: number; failedEmails: number};
  content: {scheduledPosts: number; draftPosts: number};
  business: {revenueMonthCents: number; paidOrdersMonth: number; activeSubscriptions: number; newCustomers30: number; subscribers: number; currency: string};
  today: {coworkingDays: number};
  upcoming: Array<{orderId: string; startAt: string; service: string; customer: string}>;
};
type Icon = ComponentType<{size?: number; className?: string}>;

const greeting = () => { const h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening'; };
const money = (cents: number, currency = 'usd') => new Intl.NumberFormat('en-US', {style: 'currency', currency: currency.toUpperCase(), maximumFractionDigits: 0}).format(cents / 100);
const compactMoney = (cents: number) => new Intl.NumberFormat('en-US', {style: 'currency', currency: 'USD', notation: 'compact', maximumFractionDigits: 1}).format(cents / 100);
const when = (iso: string) => new Intl.DateTimeFormat('en-US', {timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}).format(new Date(iso));
const dayParts = (iso: string) => {
  const d = new Date(iso);
  const f = (o: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', {timeZone: 'America/Chicago', ...o}).format(d);
  return {wd: f({weekday: 'short'}), day: f({day: 'numeric'}), time: f({hour: 'numeric', minute: '2-digit'})};
};
const shortDay = (ymd: string) => new Date(ymd + 'T12:00:00Z').toLocaleDateString('en-US', {month: 'short', day: 'numeric', timeZone: 'UTC'});
const sum = (a: number[]) => a.reduce((s, v) => s + v, 0);
/* last N vs the N before */
const split = (series: number[] | undefined, n = 14) => {
  const s = series || [];
  return {cur: s.slice(-n), now: sum(s.slice(-n)), prev: sum(s.slice(-2 * n, -n))};
};

function Sparkline({data, tone}: {data: number[]; tone: string}) {
  const max = Math.max(1, ...data);
  const pts = data.map((v, i) => `${(i / Math.max(1, data.length - 1)) * 100},${30 - (v / max) * 26}`).join(' ');
  return (
    <svg viewBox="0 0 100 32" preserveAspectRatio="none" className={'tdy-spark tone-' + tone} aria-hidden="true">
      <polygon points={`0,32 ${pts} 100,32`} className="tdy-spark-fill" />
      <polyline points={pts} className="tdy-spark-line" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Delta({now, prev, what}: {now: number; prev: number; what?: string}) {
  const diff = now - prev;
  if (!now && !prev) return <span className="tdy-delta is-flat"><Minus size={12} />No activity in 28 days</span>;
  const pct = prev ? Math.round((diff / prev) * 100) : null;
  const Arrow = diff > 0 ? ArrowUpRight : diff < 0 ? ArrowDownRight : Minus;
  return (
    <span className={'tdy-delta ' + (diff > 0 ? 'is-up' : diff < 0 ? 'is-down' : 'is-flat')}>
      <Arrow size={12} />{pct === null ? (diff > 0 ? 'New' : '0%') : (pct > 0 ? '+' : '') + pct + '%'}<em>{what ? what + ' ' : ''}vs previous 14 days</em>
    </span>
  );
}

type Metric = 'revenue' | 'orders' | 'inquiries' | 'customers';
const METRICS: Array<{id: Metric; label: string; key: keyof Trend; fmt: (v: number) => string}> = [
  {id: 'revenue', label: 'Money in', key: 'revenueCents', fmt: v => compactMoney(v)},
  {id: 'orders', label: 'Paid orders', key: 'paidOrders', fmt: v => String(v)},
  {id: 'inquiries', label: 'Inquiries', key: 'inquiries', fmt: v => String(v)},
  {id: 'customers', label: 'New customers', key: 'newCustomers', fmt: v => String(v)},
];

function TrendChart({trend}: {trend: Trend}) {
  const [metric, setMetric] = useState<Metric>('revenue');
  const [range, setRange] = useState<14 | 28>(14);
  const m = METRICS.find(x => x.id === metric)!;
  const series = ((trend[m.key] as number[]) || []).slice(-range);
  const days = trend.days.slice(-range);
  const max = Math.max(1, ...series);
  const total = sum(series);
  const peakIdx = series.indexOf(Math.max(...series));
  const ticks = [max, max / 2, 0];
  return (
    <div className="tdy-chart">
      <div className="tdy-chart-bar">
        <div className="tdy-seg" role="tablist" aria-label="Chart metric">
          {METRICS.map(x => <button key={x.id} type="button" role="tab" aria-selected={metric === x.id} className={metric === x.id ? 'is-on' : ''} onClick={() => setMetric(x.id)}>{x.label}</button>)}
        </div>
        <div className="tdy-seg tdy-seg-sm" role="group" aria-label="Range">
          {[14, 28].map(r => <button key={r} type="button" aria-pressed={range === r} className={range === r ? 'is-on' : ''} onClick={() => setRange(r as 14 | 28)}>{r}d</button>)}
        </div>
      </div>
      <div className="tdy-chart-sum">
        <strong>{metric === 'revenue' ? money(total) : total}</strong>
        <span>{metric === 'revenue' ? 'received' : m.label.toLowerCase()} in the last {range} days{total > 0 && peakIdx >= 0 ? ` · best day ${shortDay(days[peakIdx])}` : ''}</span>
      </div>
      <div className="tdy-plot">
        <div className="tdy-axis" aria-hidden="true">{total > 0 && ticks.map((t, i) => <span key={i}>{m.fmt(Math.round(t))}</span>)}</div>
        <div className="tdy-bars" style={{gridTemplateColumns: `repeat(${series.length}, 1fr)`}}>
          {series.map((v, i) => (
            <div key={days[i]} className="tdy-bar-col" tabIndex={0} aria-label={`${shortDay(days[i])}: ${m.fmt(v)}`}>
              <span className="tdy-tip">{shortDay(days[i])}<b>{metric === 'revenue' ? money(v) : v}</b></span>
              <span className={'tdy-bar' + (v === 0 ? ' is-zero' : '') + (i === peakIdx && v > 0 ? ' is-peak' : '')} style={{height: v === 0 ? undefined : `${Math.max(4, (v / max) * 100)}%`}} />
              <span className="tdy-bar-x">{(range === 14 ? i % 2 === 0 : i % 4 === 0) ? shortDay(days[i]) : ''}</span>
            </div>
          ))}
        </div>
        {total === 0 && <div className="tdy-chart-empty">Nothing yet in this period. Switch to 28 days or another metric.</div>}
      </div>
    </div>
  );
}

export function TodayDashboard({name, canWrite, onNavigate, onUnauthorized, onNewPost, onOpenInquiry}: {name: string; canWrite: boolean; onNavigate: (key: string) => void; onUnauthorized: () => void; onNewPost: () => void; onOpenInquiry?: (item: never) => void}) {
  const [tray, setTray] = useState<'inquiries' | 'failed' | null>(null);
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setData(await request<Overview>('/admin/overview?fresh=1')); }
    catch (e) { if (e instanceof ApiError && e.status === 401) onUnauthorized(); setError(e instanceof Error ? e.message : 'Could not load today’s summary.'); }
    finally { setLoading(false); }
  }, [onUnauthorized]);
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [load]);

  const a = data?.attention;
  const tasks = a ? [
    {key: 'inquiries', n: a.newInquiries, icon: MessageSquare, one: 'new website inquiry', many: 'new website inquiries', hint: 'Reply, mark contacted or close', action: 'Triage', tone: 'amber', tray: 'inquiries' as const},
    {key: 'support', n: a.openSupport, icon: LifeBuoy, one: 'open support request', many: 'open support requests', hint: 'Customers waiting for an answer', action: 'Answer', tone: 'forest'},
    {key: 'billing/orders', n: a.pendingOrders, icon: CreditCard, one: 'checkout waiting for payment', many: 'checkouts waiting for payment', hint: 'Started but not paid yet', action: 'Review', tone: 'sky'},
    {key: 'billing/orders', n: a.failedOrders, icon: AlertTriangle, one: 'failed payment this week', many: 'failed payments this week', hint: 'Nothing was charged', action: 'Resolve', tone: 'bad', tray: 'failed' as const},
    {key: 'support', n: a.failedEmails, icon: MailWarning, one: 'email that could not be delivered', many: 'emails that could not be delivered', hint: 'Check the address or resend', action: 'See support', tone: 'bad'},
  ].filter(t => t.n > 0) : [];
  const waiting = tasks.reduce((s, t) => s + t.n, 0);
  const date = new Intl.DateTimeFormat('en-US', {weekday: 'long', month: 'long', day: 'numeric', year: 'numeric'}).format(new Date());
  const t = data?.trend;
  const rev = useMemo(() => split(t?.revenueCents), [t]);
  const ord = useMemo(() => split(t?.paidOrders), [t]);
  const cus = useMemo(() => split(t?.newCustomers), [t]);
  const sub = useMemo(() => split(t?.newSubscribers), [t]);
  const insight = loading && !data ? 'Checking what needs you today…'
    : waiting ? `${waiting} thing${waiting === 1 ? '' : 's'} need${waiting === 1 ? 's' : ''} your attention`
    : 'You are all caught up. Nothing is waiting for you.';

  const quick: Array<{icon: Icon; label: string; run: () => void; show: boolean; href?: string}> = [
    {icon: PenLine, label: 'Write a post', run: onNewPost, show: canWrite},
    {icon: MessageSquare, label: 'Read inquiries', run: () => onNavigate('inquiries'), show: true},
    {icon: Tag, label: 'Discount code', run: () => onNavigate('marketing/coupons'), show: canWrite},
    {icon: Send, label: 'Email subscribers', run: () => onNavigate('marketing/campaigns'), show: canWrite},
    {icon: CircleDollarSign, label: 'Change a price', run: () => onNavigate('catalog/plans'), show: canWrite},
    {icon: ExternalLink, label: 'Open website', run: () => window.open('/', '_blank', 'noopener'), show: true},
  ];

  return (
    <div className="adm-today tdy">
      <header className="tdy-hero">
        <div className="tdy-hero-text">
          <div className="tdy-date"><CalendarDays size={14} />{date}</div>
          <div role="heading" aria-level={1} className="tdy-h1">{greeting()}, {name.split(' ')[0] || 'there'}.</div>
          <div className={'tdy-insight' + (waiting ? ' is-busy' : '')}>{waiting ? <Sparkles size={15} /> : <CheckCircle2 size={15} />}{insight}</div>
          <button type="button" className="tdy-refresh" onClick={() => void load()} disabled={loading}><RefreshCw size={14} className={loading ? 'adm-spin' : ''} />{loading ? 'Refreshing…' : 'Refresh'}</button>
        </div>
        <div className="tdy-quick" aria-label="Quick actions">
          {quick.filter(q => q.show).map(q => (
            <button key={q.label} type="button" className="tdy-quick-tile" onClick={q.run}><q.icon size={19} /><span>{q.label}</span></button>
          ))}
        </div>
      </header>

      {error && <div className="adm-alert" role="alert">{error}<button className="adm-text-button" onClick={() => void load()}>Try again</button></div>}

      <section aria-labelledby="tdy-num" className="tdy-block">
        <div className="tdy-head"><div role="heading" aria-level={2} className="tdy-h2" id="tdy-num">This month at a glance</div><span className="tdy-head-note">Trends cover the last 14 days</span></div>
        {loading && !data ? <SkeletonCards count={4} /> : (
          <div className="tdy-kpis">
            <button type="button" className="tdy-kpi tone-forest" onClick={() => onNavigate('billing/orders')}>
              <span className="tdy-kpi-top"><span className="tdy-kpi-icon"><CircleDollarSign size={18} /></span>Money in</span>
              <span className="tdy-kpi-mid"><strong>{data ? money(data.business.revenueMonthCents, data.business.currency) : '…'}</strong><Sparkline data={rev.cur} tone="forest" /></span>
              <small>{data ? `${data.business.paidOrdersMonth} paid order${data.business.paidOrdersMonth === 1 ? '' : 's'} this month` : ''}</small>
              <Delta now={rev.now} prev={rev.prev} />
            </button>
            <button type="button" className="tdy-kpi tone-amber" onClick={() => onNavigate('billing/subscriptions')}>
              <span className="tdy-kpi-top"><span className="tdy-kpi-icon"><Repeat size={18} /></span>Active memberships</span>
              <span className="tdy-kpi-mid"><strong>{data?.business.activeSubscriptions ?? '…'}</strong><Sparkline data={ord.cur} tone="amber" /></span>
              <small>Renewing subscriptions · trend shows paid orders</small>
              <Delta now={ord.now} prev={ord.prev} what="paid orders" />
            </button>
            <button type="button" className="tdy-kpi tone-sky" onClick={() => onNavigate('billing/orders')}>
              <span className="tdy-kpi-top"><span className="tdy-kpi-icon"><UserPlus size={18} /></span>New customers</span>
              <span className="tdy-kpi-mid"><strong>{data?.business.newCustomers30 ?? '…'}</strong><Sparkline data={cus.cur} tone="sky" /></span>
              <small>Last 30 days</small>
              <Delta now={cus.now} prev={cus.prev} />
            </button>
            <button type="button" className="tdy-kpi tone-rose" onClick={() => onNavigate('marketing/subscribers')}>
              <span className="tdy-kpi-top"><span className="tdy-kpi-icon"><Mail size={18} /></span>Newsletter subscribers</span>
              <span className="tdy-kpi-mid"><strong>{data?.business.subscribers ?? '…'}</strong><Sparkline data={sub.cur} tone="rose" /></span>
              <small>Confirmed</small>
              <Delta now={sub.now} prev={sub.prev} />
            </button>
          </div>
        )}
      </section>

      <div className="tdy-grid">
        <section aria-labelledby="tdy-chart" className="tdy-card tdy-card-chart">
          <div className="tdy-card-head">
            <div><div role="heading" aria-level={2} className="tdy-h2" id="tdy-chart">Business activity</div><div>Daily totals, venue time (Chicago)</div></div>
            <button type="button" className="tdy-link" onClick={() => onNavigate('billing/orders')}>Orders & payments<ArrowRight size={14} /></button>
          </div>
          {t ? <TrendChart trend={t} /> : loading ? <SkeletonCards count={1} /> : <div className="adm-muted">Charts appear once the API provides daily totals.</div>}
        </section>

        <section aria-labelledby="tdy-todo" className="tdy-card">
          <div className="tdy-card-head">
            <div><div role="heading" aria-level={2} className="tdy-h2" id="tdy-todo">Needs your attention</div><div>{waiting ? `${tasks.length} area${tasks.length === 1 ? '' : 's'} · ${waiting} item${waiting === 1 ? '' : 's'}` : 'All clear'}</div></div>
          </div>
          {tasks.length ? (
            <ul className="tdy-todo">
              {tasks.map((task, i) => (
                <li key={task.key + i}>
                  <button type="button" className={'tdy-todo-item tone-' + task.tone} onClick={() => (task.tray ? setTray(task.tray) : onNavigate(task.key))}>
                    <span className="tdy-todo-icon"><task.icon size={18} /></span>
                    <span className="tdy-todo-text"><strong><b>{task.n}</b> {task.n === 1 ? task.one : task.many}</strong><small>{task.hint}</small></span>
                    <span className="tdy-todo-action">{task.action}<ArrowUpRight size={14} /></span>
                  </button>
                </li>
              ))}
            </ul>
          ) : !loading && <div className="tdy-allclear"><span><CheckCircle2 size={26} /></span><strong>Nothing needs you right now</strong><div>New inquiries, support requests and payment problems will show up here.</div></div>}
        </section>
      </div>

      <div className="tdy-grid tdy-grid-b">
        <section aria-labelledby="tdy-up" className="tdy-card">
          <div className="tdy-card-head">
            <div><div role="heading" aria-level={2} className="tdy-h2" id="tdy-up">Coming up</div><div>Room and studio bookings, next 7 days</div></div>
            <button type="button" className="tdy-link" onClick={() => onNavigate('bookings')}>All bookings<ArrowRight size={14} /></button>
          </div>
          <div className="tdy-today-chip"><CalendarDays size={15} />{data ? <><b>{data.today.coworkingDays}</b> coworking {data.today.coworkingDays === 1 ? 'member' : 'members'} booked in today</> : '…'}</div>
          {data?.upcoming.length ? (
            <ol className="tdy-timeline">
              {data.upcoming.map(u => {
                const p = dayParts(u.startAt);
                return (
                  <li key={u.orderId + u.startAt} title={when(u.startAt)}>
                    <span className="tdy-date-block"><small>{p.wd}</small><b>{p.day}</b></span>
                    <span className="tdy-tl-text"><strong>{u.service}</strong><small><Clock size={12} />{p.time} · {u.customer}</small></span>
                  </li>
                );
              })}
            </ol>
          ) : data && <div className="tdy-empty-mini"><CalendarDays size={20} /><span>No room or studio bookings in the next 7 days.</span></div>}
        </section>

        <section aria-labelledby="tdy-content" className="tdy-card">
          <div className="tdy-card-head">
            <div><div role="heading" aria-level={2} className="tdy-h2" id="tdy-content">Content & marketing</div><div>What is going out next</div></div>
          </div>
          <div className="tdy-tiles">
            <button type="button" className="tdy-tile" onClick={() => onNavigate('blog')}><BookOpen size={18} /><b>{data?.content.scheduledPosts ?? '…'}</b><span>Scheduled posts</span></button>
            <button type="button" className="tdy-tile" onClick={() => onNavigate('blog')}><PenLine size={18} /><b>{data?.content.draftPosts ?? '…'}</b><span>Drafts in progress</span></button>
            <button type="button" className="tdy-tile" onClick={() => onNavigate('marketing/subscribers')}><Mail size={18} /><b>{data?.business.subscribers ?? '…'}</b><span>Subscribers</span></button>
            <button type="button" className="tdy-tile" onClick={() => onNavigate('inquiries')}><MessageSquare size={18} /><b>{t ? sum(t.inquiries.slice(-14)) : '…'}</b><span>Inquiries, 14 days</span></button>
          </div>
          {canWrite && (
            <div className="tdy-cta-row">
              <button type="button" className="adm-button adm-primary" onClick={onNewPost}><PenLine size={16} />Write a post</button>
              <button type="button" className="adm-button adm-secondary" onClick={() => onNavigate('marketing/campaigns')}><Megaphone size={16} />New campaign</button>
            </div>
          )}
        </section>
      </div>

      {tray === 'inquiries' && <InquiryTray canWrite={canWrite} onClose={() => { setTray(null); void load(); }} onOpen={onOpenInquiry} onAll={() => { setTray(null); onNavigate('inquiries'); }} />}
      {tray === 'failed' && <FailedTray onClose={() => setTray(null)} onAll={() => { setTray(null); onNavigate('billing/orders'); }} />}

      <p className="adm-today-tip tdy-tip"><BookOpen size={15} /> Tip: press <kbd>Ctrl</kbd> + <kbd>K</kbd> anywhere to jump to any screen. Turn on <strong>Advanced menu</strong> at the bottom of the sidebar for technical screens.</p>
    </div>
  );
}

type Inq = {id: string; name: string; email: string; message: string; status: string; service?: string | null; createdAt: string};
/** New inquiries with one-click triage; "Open" shows the full triage drawer. */
function InquiryTray({canWrite, onClose, onOpen, onAll}: {canWrite: boolean; onClose: () => void; onOpen?: (item: never) => void; onAll: () => void}) {
  const toast = useToast();
  const [rows, setRows] = useState<Inq[] | null>(null);
  useEffect(() => { request<{items: Inq[]}>('/admin/inquiries?status=NEW&limit=20').then(r => setRows(r.items)).catch(() => setRows([])); }, []);
  async function set(row: Inq, status: string, label: string) {
    setRows(list => (list || []).filter(r => r.id !== row.id));
    try {
      await request('/admin/inquiries/' + row.id, {method: 'PATCH', body: JSON.stringify({status})});
      toast.push({tone: 'success', text: row.name + ': ' + label, undo: async () => { await request('/admin/inquiries/' + row.id, {method: 'PATCH', body: JSON.stringify({status: 'NEW'})}); setRows(list => [row, ...(list || [])]); }});
    } catch (e) { setRows(list => [row, ...(list || [])]); toast.push({tone: 'error', text: e instanceof Error ? e.message : 'Could not update.'}); }
  }
  return (
    <Drawer open title="New website inquiries" subtitle="Reply, mark contacted or close each one." onClose={onClose} footer={<button type="button" className="adm-button adm-secondary" onClick={onAll}>Open the full list</button>}>
      {!rows ? <SkeletonCards count={3} /> : !rows.length ? <EmptyState icon={<CheckCircle2 size={26} />} title="All inquiries handled" text="New messages from the contact form will appear here." /> : (
        <ul className="adm-tray">
          {rows.map(r => (
            <li key={r.id} className="adm-tray-item">
              <div className="adm-tray-head"><strong>{r.name || r.email}</strong><small>{new Date(r.createdAt).toLocaleDateString(undefined, {month: 'short', day: 'numeric'})}{r.service ? ' · ' + r.service : ''}</small></div>
              <div className="adm-tray-msg">{r.message}</div>
              <div className="adm-tray-actions">
                <a className="adm-button adm-secondary" href={'mailto:' + r.email + '?subject=' + encodeURIComponent('Re: your message to Workspace Junction')} onClick={() => canWrite && void set(r, 'CONTACTED', 'marked contacted')}><Mail size={15} />Reply</a>
                {canWrite && <button type="button" className="adm-button adm-secondary" onClick={() => void set(r, 'CONTACTED', 'marked contacted')}>Mark contacted</button>}
                {canWrite && <button type="button" className="adm-button adm-secondary" onClick={() => void set(r, 'CLOSED', 'closed')}>Close</button>}
                {onOpen && <button type="button" className="adm-text-button" onClick={() => onOpen(r as never)}>Open</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Drawer>
  );
}

type FailedOrder = {id: string; title: string; excerpt: string; customerEmail: string; dueNowAmount: number; currency: string; stripePaymentIntentId?: string | null; updatedAt: string};
/** Failed payments: what failed, who to contact, and where to look in Stripe. */
function FailedTray({onClose, onAll}: {onClose: () => void; onAll: () => void}) {
  const [rows, setRows] = useState<FailedOrder[] | null>(null);
  useEffect(() => { request<{items: FailedOrder[]}>('/admin/billing/orders?status=FAILED&limit=20').then(r => setRows(r.items)).catch(() => setRows([])); }, []);
  const stripeBase = 'https://dashboard.stripe.com' + (typeof window !== 'undefined' && /localhost|127\.0\.0\.1/.test(window.location.hostname) ? '/test' : '');
  return (
    <Drawer open title="Failed payments" subtitle="The card was declined or the checkout failed. Nothing was charged." onClose={onClose} footer={<button type="button" className="adm-button adm-secondary" onClick={onAll}>Open all orders</button>}>
      {!rows ? <SkeletonCards count={2} /> : !rows.length ? <EmptyState icon={<CheckCircle2 size={26} />} title="No failed payments" text="Failed checkouts from the last week will show here." /> : (
        <ul className="adm-tray">
          {rows.map(o => (
            <li key={o.id} className="adm-tray-item">
              <div className="adm-tray-head"><strong>{o.title}</strong><small>{money(o.dueNowAmount, o.currency)} · {new Date(o.updatedAt).toLocaleDateString(undefined, {month: 'short', day: 'numeric'})}</small></div>
              <div className="adm-tray-msg">{o.excerpt}</div>
              <div className="adm-tray-actions">
                <a className="adm-button adm-secondary" href={'mailto:' + o.customerEmail + '?subject=' + encodeURIComponent('Your Workspace Junction payment did not go through') + '&body=' + encodeURIComponent('Hi,\n\nYour recent payment to Workspace Junction did not go through, so nothing was charged. You can try again here: https://workspacejunction.com/pricing/\n\nIf you prefer, reply to this email and we will help.\n\nWorkspace Junction · (773) 986-1908')}><Mail size={15} />Email customer</a>
                {o.stripePaymentIntentId && <a className="adm-button adm-secondary" href={stripeBase + '/payments/' + o.stripePaymentIntentId} target="_blank" rel="noreferrer"><ExternalLink size={15} />View in Stripe</a>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Drawer>
  );
}
