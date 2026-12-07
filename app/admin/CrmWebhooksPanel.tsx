'use client';
/**
 * CRM webhooks (admins). Create, edit, duplicate, switch off, test and delete outgoing webhooks.
 * Every webhook listens to one website event (or every event) and controls its URL, method, headers,
 * which fields are sent and under what names, custom values, and conditions. Secret header values
 * are write-only: the server never returns them, so an untouched secret is sent back as __KEEP__.
 */
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {AlertTriangle, CheckCircle2, ChevronDown, Clock, Copy, Eye, EyeOff, Filter, Pencil, Plus, Power, RefreshCw, Save, Search, Send, Trash2, Webhook, XCircle} from 'lucide-react';
import {ApiError, request} from './api';
import {Drawer, useToast} from './ui';
import './system-settings.css';
import './crm-webhooks.css';

type Field = {name: string; description: string; example: unknown};
type EventInfo = {event: string; label: string; help: string; fields: Field[]; group?: string};
type EmailMode = 'off' | 'site' | 'ghl' | 'both';
type EmailRoute = {template: string; event: string; label: string; help: string; group: string; critical: boolean; isNew: boolean; mode: EmailMode; webhooks: Array<{id: string; name: string; enabled: boolean}>; sent30d: number; failed30d: number};
const MODE_LABEL: Record<EmailMode, string> = {site: 'Website sends', ghl: 'GoHighLevel sends', both: 'Both (testing)', off: 'Off'};
type Custom = {key: string; source: string; value?: string};
type Header = {key: string; value: string; secret: boolean; saved?: boolean};
type Cond = {field: string; op: string; value: string};
type Delivery = {id: string; event: string; at: string; status?: string; attempts: number; httpStatus: number | null; error: string | null; test: boolean; email: string; body: Record<string, unknown>};
type Hook = {
  id: string; name: string; description: string; event: string; url: string; method: string; headers: Header[];
  fieldMode: 'all' | 'selected'; fields: string[]; rename: Record<string, string>; custom: Custom[]; filters: Cond[]; filterMatch: 'all' | 'any';
  enabled: boolean; builtIn: string | null; createdAt: string; updatedAt: string; updatedBy: string | null;
  stats: {sent7d: number; failed7d: number; retrying: number; lastSentAt: string | null}; recent: Delivery[];
};
type Overview = {siteValues: Array<{value: string; label: string; example: string}>; operators: Array<{value: string; label: string}>; events: EventInfo[]; webhooks: Hook[]};
type Draft = Omit<Hook, 'id' | 'builtIn' | 'createdAt' | 'updatedAt' | 'updatedBy' | 'stats' | 'recent'>;
type Preview = {error: string | null; event: string | null; body: Record<string, unknown> | null; matched: boolean};

const msg = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';
const when = (v: string | null | undefined) => v ? new Date(v).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}) : 'never';
const show = (v: unknown) => v === '' || v === null || v === undefined ? '—' : Array.isArray(v) ? v.join(', ') : String(v);
const host = (u: string) => { try { return new URL(u).host; } catch { return u || 'no URL'; } };
const STATUS: Record<string, {label: string; cls: string}> = {DELIVERED: {label: 'Delivered', cls: 'crm-ok'}, RETRYING: {label: 'Retrying', cls: 'crm-warn'}, PENDING: {label: 'Sending', cls: 'crm-warn'}, DEAD: {label: 'Failed', cls: 'crm-bad'}, FALLBACK: {label: 'Not accepted: website sent the email', cls: 'crm-warn'}};
const ERRORS: Record<string, string> = {WEBHOOK_DELETED: 'Webhook was deleted', WEBHOOK_OFF: 'Webhook was switched off', BLOCKED_ADDRESS: 'URL points to a private address', TIMEOUT: 'No answer within 10 seconds'};
const NO_VALUE = new Set(['empty', 'not_empty']);
const blank = (event = 'payment.succeeded'): Draft => ({name: '', description: '', event, url: '', method: 'POST', headers: [], fieldMode: 'all', fields: [], rename: {}, custom: [], filters: [], filterMatch: 'all', enabled: true});
const toDraft = (h: Hook): Draft => ({name: h.name, description: h.description, event: h.event, url: h.url, method: h.method, headers: h.headers.map(x => ({...x})), fieldMode: h.fieldMode, fields: [...h.fields], rename: {...h.rename}, custom: h.custom.map(c => ({...c})), filters: h.filters.map(f => ({...f})), filterMatch: h.filterMatch, enabled: h.enabled});
/** Untouched saved secrets go back as __KEEP__ so the server reuses the stored value. */
const payload = (d: Draft) => ({...d, headers: d.headers.map(h => ({key: h.key, secret: h.secret, value: h.saved && h.secret && h.value === '' ? '__KEEP__' : h.value}))});

export default function CrmWebhooksPanel({onUnauthorized}: {onUnauthorized: () => void}) {
  const toast = useToast();
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const [eventFilter, setEventFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [editor, setEditor] = useState<{id: string | null; draft: Draft; original: string} | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<Hook | null>(null);
  const [tab, setTab] = useState<'webhooks' | 'emails'>('webhooks');
  const [routes, setRoutes] = useState<EmailRoute[]>([]);
  const [modeDraft, setModeDraft] = useState<Record<string, EmailMode>>({});

  const fail = useCallback((e: unknown) => { if (e instanceof ApiError && e.status === 401) onUnauthorized(); else toast.push({tone: 'error', text: msg(e), ms: 9000}); }, [onUnauthorized, toast]);
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { const [o, r] = await Promise.all([request<Overview>('/admin/crm-webhooks'), request<EmailRoute[]>('/admin/crm-email-routes')]); setData(o); setRoutes(r); }
    catch (e) { if (e instanceof ApiError && e.status === 401) onUnauthorized(); else setError(msg(e)); }
    finally { setLoading(false); }
  }, [onUnauthorized]);
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [load]);

  const events = useMemo(() => new Map((data?.events || []).map(e => [e.event, e])), [data]);
  const list = useMemo(() => (data?.webhooks || []).filter(h =>
    (!q || (h.name + ' ' + h.description + ' ' + h.url).toLowerCase().includes(q.toLowerCase())) &&
    (!eventFilter || h.event === eventFilter) &&
    (!statusFilter || (statusFilter === 'on' ? h.enabled : statusFilter === 'off' ? !h.enabled : h.stats.failed7d > 0))), [data, q, eventFilter, statusFilter]);
  const totals = useMemo(() => (data?.webhooks || []).reduce((a, h) => ({on: a.on + (h.enabled ? 1 : 0), sent: a.sent + h.stats.sent7d, failed: a.failed + h.stats.failed7d}), {on: 0, sent: 0, failed: 0}), [data]);

  const startNew = (event?: string, name?: string) => { const d = {...blank(event), name: name ?? ''}; setEditor({id: null, draft: d, original: JSON.stringify(d)}); };
  const modeChanges = Object.entries(modeDraft).filter(([t, m]) => routes.find(r => r.template === t)?.mode !== m);
  async function saveModes() {
    setBusy('modes');
    try { setRoutes(await request<EmailRoute[]>('/admin/crm-email-routes', {method: 'PUT', body: JSON.stringify({routes: Object.fromEntries(modeChanges)})})); setModeDraft({}); toast.push({tone: 'success', text: 'Email settings saved. They apply to the next email sent.'}); }
    catch (e) { fail(e); } finally { setBusy(''); }
  }
  const startEdit = (h: Hook) => { const d = toDraft(h); setEditor({id: h.id, draft: d, original: JSON.stringify(d)}); };

  async function act(key: string, fn: () => Promise<unknown>, ok?: string) {
    setBusy(key);
    try { await fn(); if (ok) toast.push({tone: 'success', text: ok}); await load(); return true; }
    catch (e) { fail(e); return false; } finally { setBusy(''); }
  }
  const toggle = (h: Hook) => act('toggle:' + h.id, () => request('/admin/crm-webhooks/' + h.id, {method: 'PUT', body: JSON.stringify(payload({...toDraft(h), enabled: !h.enabled}))}), h.name + (h.enabled ? ' switched off.' : ' switched on.'));
  const duplicate = (h: Hook) => act('dup:' + h.id, () => request('/admin/crm-webhooks/' + h.id + '/duplicate', {method: 'POST'}), 'Copy created. It starts switched off so you can edit it first.');
  async function test(h: Hook) {
    setBusy('test:' + h.id);
    try {
      const r = await request<{status: string; error: string | null; httpStatus: number | null; matched: boolean}>('/admin/crm-webhooks/' + h.id + '/test', {method: 'POST', body: JSON.stringify({})});
      const note = r.matched ? '' : ' Note: real events with this example data would be skipped by your conditions.';
      toast.push(r.status === 'DELIVERED' ? {tone: 'success', text: 'Test delivered (HTTP ' + r.httpStatus + ').' + note, ms: 9000} : {tone: 'error', text: 'Test not delivered: ' + (ERRORS[r.error || ''] || r.error || r.status) + (r.status === 'RETRYING' ? '. It will be retried.' : '.'), ms: 10000});
      setOpen(h.id); await load();
    } catch (e) { fail(e); } finally { setBusy(''); }
  }
  async function remove(h: Hook) {
    const ok = await act('del:' + h.id, () => request('/admin/crm-webhooks/' + h.id, {method: 'DELETE'}), h.name + ' deleted.');
    if (ok) { setConfirmDelete(null); if (editor?.id === h.id) setEditor(null); }
  }
  async function saveEditor() {
    if (!editor) return;
    const ok = await act('save', () => editor.id ? request('/admin/crm-webhooks/' + editor.id, {method: 'PUT', body: JSON.stringify(payload(editor.draft))}) : request('/admin/crm-webhooks', {method: 'POST', body: JSON.stringify(payload(editor.draft))}), editor.id ? 'Webhook saved. New events use it straight away.' : 'Webhook created.');
    if (ok) setEditor(null);
  }
  const closeEditor = () => { if (editor && JSON.stringify(editor.draft) !== editor.original && !window.confirm('Discard your changes to this webhook?')) return; setEditor(null); };

  if (loading && !data) return <section className="sys-panel" aria-busy="true"><div className="adm-empty" role="status"><RefreshCw className="adm-spin" size={22}/><strong>Loading CRM webhooks…</strong></div></section>;
  if (error) return <section className="sys-panel"><div className="sys-alert sys-bad" role="alert"><AlertTriangle size={18}/><div><strong>CRM webhooks are unavailable</strong><p>{error}</p></div></div><button className="adm-button adm-secondary" onClick={() => void load()}><RefreshCw size={16}/>Try again</button></section>;
  if (!data) return null;

  return <section className="sys-panel crm-panel" aria-labelledby="crm-title">
    <header className="sys-head">
      <div>
        <div id="crm-title" className="crm-h2" role="heading" aria-level={2}><Webhook size={18}/>How it works</div>
        <p>When something happens on the website (a payment, a new account, a form…), its details are sent to every webhook that listens to that event. Add as many webhooks as you like: GoHighLevel, Zapier, Make, n8n or any https address. For each one you choose the event, URL, method, headers, which fields to send and under which names, extra custom values and conditions. Sending happens in the background and is retried for 48 hours.</p>
      </div>
      <div className="crm-head-actions">
        <button className="adm-button adm-secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={16} className={loading ? 'adm-spin' : ''}/>Refresh</button>
        <button className="adm-button adm-primary" onClick={() => startNew()}><Plus size={16}/>New webhook</button>
      </div>
    </header>

    <div className="crm-tabs" role="tablist" aria-label="CRM webhooks sections">
      <button type="button" role="tab" aria-selected={tab === 'webhooks'} className={tab === 'webhooks' ? 'is-active' : ''} onClick={() => setTab('webhooks')}>Webhooks ({data.webhooks.length})</button>
      <button type="button" role="tab" aria-selected={tab === 'emails'} className={tab === 'emails' ? 'is-active' : ''} onClick={() => setTab('emails')}>Customer emails ({routes.length})</button>
    </div>

    {tab === 'emails' && <section className="crm-emails" aria-label="Customer emails">
      <div className="sys-alert crm-info-alert"><Webhook size={18}/><div><strong>Who sends each customer email</strong><p>The website always decides when an email is due and writes it (same wording, secure links). Choose <b>GoHighLevel sends</b> to have the email&rsquo;s GoHighLevel workflow deliver it instead. If GoHighLevel does not accept it, the website sends it automatically so nobody misses a sign-in link or receipt. Sign-in emails cannot be switched off. New email types start off.</p></div></div>
      {['Account', 'Billing', 'Bookings', 'Contact'].map(group => <article key={group} className="sys-group crm-email-group"><h3>{group}</h3>
        <div className="crm-table-wrap"><table className="crm-table crm-email-table"><thead><tr><th>Email</th><th>Who sends it</th><th>GoHighLevel workflow</th><th>Last 30 days</th></tr></thead><tbody>
          {routes.filter(r => r.group === group).map(r => { const mode = modeDraft[r.template] ?? r.mode; const live = r.webhooks.filter(w => w.enabled); return <tr key={r.template} className={modeDraft[r.template] && modeDraft[r.template] !== r.mode ? 'is-changed' : ''}>
            <td><strong>{r.label}</strong>{r.critical && <span className="crm-chip crm-warn">sign-in</span>}{r.isNew && <span className="crm-chip crm-test">new</span>}<small className="crm-help">{r.help}</small></td>
            <td className="sys-input"><select aria-label={'Who sends ' + r.label} value={mode} onChange={e => setModeDraft(m => ({...m, [r.template]: e.target.value as EmailMode}))}>{(['site', 'ghl', 'both', 'off'] as EmailMode[]).map(m => <option key={m} value={m} disabled={m === 'off' && r.critical}>{MODE_LABEL[m]}</option>)}</select>
              {mode !== 'site' && mode !== 'off' && !live.length && <small className="crm-err">No GoHighLevel webhook yet: the website keeps sending it.</small>}</td>
            <td>{live.length ? live.map(w => <span key={w.id} className="crm-chip crm-ok">{w.name}</span>) : <button type="button" className="sys-link" onClick={() => startNew(r.event, 'GoHighLevel: Email – ' + r.label)}><Plus size={14}/>Create webhook</button>}</td>
            <td>{r.sent30d} sent{r.failed30d ? ', ' + r.failed30d + ' failed' : ''}</td>
          </tr>; })}
        </tbody></table></div></article>)}
      {modeChanges.length > 0 && <div className="sys-savebar" role="region" aria-label="Unsaved email settings"><span><strong>{modeChanges.length}</strong> unsaved change{modeChanges.length === 1 ? '' : 's'}</span><div><button className="adm-button adm-secondary" onClick={() => setModeDraft({})}>Discard</button><button className="adm-button adm-primary" disabled={busy === 'modes'} onClick={() => void saveModes()}>{busy === 'modes' ? <RefreshCw size={16} className="adm-spin"/> : <Save size={16}/>}Save email settings</button></div></div>}
    </section>}

    {tab === 'webhooks' && <>

    <div className="crm-summary">
      <div><strong>{data.webhooks.length}</strong><span>webhooks ({totals.on} on)</span></div>
      <div><strong>{totals.sent}</strong><span>delivered in the last 7 days</span></div>
      <div className={totals.failed ? 'crm-sum-bad' : ''}><strong>{totals.failed}</strong><span>failed in the last 7 days</span></div>
    </div>

    <div className="crm-toolbar sys-input">
      <label className="crm-search"><Search size={16}/><input placeholder="Search name, description or URL" value={q} onChange={e => setQ(e.target.value)} aria-label="Search webhooks"/></label>
      <label className="crm-filter"><Filter size={15}/><select aria-label="Filter by event" value={eventFilter} onChange={e => setEventFilter(e.target.value)}><option value="">All events</option>{data.events.map(e => <option key={e.event} value={e.event}>{e.label}</option>)}</select></label>
      <select aria-label="Filter by status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}><option value="">Any status</option><option value="on">On</option><option value="off">Off</option><option value="failing">Failed this week</option></select>
    </div>

    {list.length === 0 && <div className="sys-group crm-none"><p>{data.webhooks.length ? 'No webhooks match these filters.' : 'No webhooks yet.'}</p><button className="adm-button adm-primary" onClick={() => startNew()}><Plus size={16}/>New webhook</button></div>}

    {list.map(h => {
      const ev = events.get(h.event), isOpen = open === h.id;
      return <article key={h.id} className={'sys-group crm-card' + (h.enabled ? '' : ' is-off')}>
        <div className="crm-card-head">
          <button type="button" className="crm-card-toggle" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : h.id)}>
            <div className="crm-title"><h3>{h.name}</h3><small>{h.description || <em>No description</em>}</small>
              <div className="crm-tags"><span className="crm-chip crm-off">{ev?.label || h.event}</span><span className="crm-chip crm-method">{h.method}</span><code>{host(h.url)}</code>{h.builtIn && <span className="crm-chip crm-test">original</span>}{h.filters.length > 0 && <span className="crm-chip crm-off">{h.filters.length} condition{h.filters.length > 1 ? 's' : ''}</span>}{h.custom.length > 0 && <span className="crm-chip crm-off">{h.custom.length} custom</span>}</div>
            </div>
          </button>
          <span className={'crm-chip ' + (h.enabled ? 'crm-ok' : 'crm-off')}>{h.enabled ? 'On' : 'Off'}</span>
          <span className="crm-stat" title="Delivered / failed in the last 7 days"><CheckCircle2 size={14}/>{h.stats.sent7d}{h.stats.failed7d > 0 && <><XCircle size={14} className="crm-x"/>{h.stats.failed7d}</>}</span>
          <span className="crm-stat crm-last"><Clock size={14}/>{when(h.stats.lastSentAt)}</span>
          <div className="crm-card-actions">
            <button type="button" className="adm-icon" title="Edit" aria-label={'Edit ' + h.name} onClick={() => startEdit(h)}><Pencil size={16}/></button>
            <button type="button" className="adm-icon" title="Send test" aria-label={'Send test to ' + h.name} disabled={!h.enabled || busy !== ''} onClick={() => void test(h)}>{busy === 'test:' + h.id ? <RefreshCw size={16} className="adm-spin"/> : <Send size={16}/>}</button>
            <button type="button" className="adm-icon" title={h.enabled ? 'Switch off' : 'Switch on'} aria-label={(h.enabled ? 'Switch off ' : 'Switch on ') + h.name} disabled={busy !== ''} onClick={() => void toggle(h)}><Power size={16}/></button>
            <button type="button" className="adm-icon" title="Duplicate" aria-label={'Duplicate ' + h.name} disabled={busy !== ''} onClick={() => void duplicate(h)}><Copy size={16}/></button>
            <button type="button" className="adm-icon crm-danger" title="Delete" aria-label={'Delete ' + h.name} disabled={busy !== ''} onClick={() => setConfirmDelete(h)}><Trash2 size={16}/></button>
            <button type="button" className="adm-icon" aria-label="Show deliveries" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : h.id)}><ChevronDown size={18} className={'crm-caret' + (isOpen ? ' is-open' : '')}/></button>
          </div>
        </div>
        {isOpen && <div className="crm-body">
          <div className="crm-info">
            <div><span>Sent when</span><p>{ev?.help}</p></div>
            <div><span>Destination</span><p><code className="crm-url">{h.method} {h.url}</code></p></div>
            <div><span>Data</span><p>{h.fieldMode === 'all' ? 'All fields' : h.fields.length + ' chosen fields'}{Object.keys(h.rename).length ? ', ' + Object.keys(h.rename).length + ' renamed' : ''}{h.custom.length ? ', ' + h.custom.length + ' custom values' : ''}{h.headers.length ? ', ' + h.headers.length + ' headers' : ''}</p></div>
            <div><span>Last changed</span><p>{when(h.updatedAt)}{h.updatedBy ? ' by ' + h.updatedBy : ''}</p></div>
          </div>
          <h4>Recent deliveries</h4>
          {h.recent.length === 0 ? <p className="crm-empty">Nothing sent yet. Deliveries are kept for 30 days.</p>
            : <div className="crm-table-wrap"><table className="crm-table"><thead><tr><th>When</th><th>Event</th><th>Result</th><th>Contact</th><th>Tries</th><th>Data</th></tr></thead>
              <tbody>{h.recent.map(r => { const s = STATUS[r.status || ''] || {label: r.status || '—', cls: 'crm-off'}; return <tr key={r.id}>
                <td>{when(r.at)}{r.test && <span className="crm-chip crm-test">test</span>}</td><td>{events.get(r.event)?.label || r.event}</td>
                <td><span className={'crm-chip ' + s.cls}>{s.label}{r.httpStatus ? ' · ' + r.httpStatus : ''}</span>{r.error && <small className="crm-err">{ERRORS[r.error] || r.error}</small>}</td>
                <td>{r.email || '—'}</td><td>{r.attempts}</td>
                <td><details><summary>View</summary><pre>{JSON.stringify(r.body, null, 2)}</pre></details></td>
              </tr>; })}</tbody></table></div>}
        </div>}
      </article>;
    })}

    </>}

    <details className="sys-group crm-reference"><summary>Event reference: what each event sends</summary>
      {data.events.filter(e => e.event !== '*').map(e => <details key={e.event} className="crm-ref-event"><summary><strong>{e.label}</strong> <code>{e.event}</code> · {e.fields.length} fields</summary><p className="crm-note">{e.help}</p>
        <div className="crm-table-wrap"><table className="crm-table"><thead><tr><th>Field</th><th>What it is</th><th>Example</th></tr></thead><tbody>{e.fields.map(f => <tr key={f.name}><td><code>{f.name}</code></td><td>{f.description}</td><td className="crm-ex">{show(f.example)}</td></tr>)}</tbody></table></div>
      </details>)}
    </details>

    {editor && <Editor key={editor.id ?? 'new'} data={data} state={editor} setDraft={d => setEditor(x => x ? {...x, draft: d} : x)} onClose={closeEditor} onSave={() => void saveEditor()} saving={busy === 'save'}
      onDelete={editor.id ? () => { const h = data.webhooks.find(x => x.id === editor.id); if (h) setConfirmDelete(h); } : undefined} onUnauthorized={onUnauthorized}/>}

    {confirmDelete && <div className="adm-overlay" onClick={e => { if (e.target === e.currentTarget) setConfirmDelete(null); }}>
      <div className="adm-confirm" role="alertdialog" aria-modal="true" aria-labelledby="crm-del-title">
        <span className="adm-delete-icon"><Trash2 size={24}/></span>
        <h2 id="crm-del-title">Delete “{confirmDelete.name}”?</h2>
        <p>The website stops sending {events.get(confirmDelete.event)?.label.toLowerCase() || 'these'} events to {host(confirmDelete.url)}. Deliveries still waiting to retry are cancelled. {confirmDelete.builtIn ? 'This is one of the original GoHighLevel webhooks; the GoHighLevel workflow itself is not touched.' : ''} You can switch it off instead if you may need it again.</p>
        <div className="adm-actions"><button className="adm-button adm-secondary" onClick={() => setConfirmDelete(null)}>Cancel</button><button className="adm-button adm-danger" disabled={busy !== ''} onClick={() => void remove(confirmDelete)}>{busy.startsWith('del:') ? <RefreshCw size={16} className="adm-spin"/> : <Trash2 size={16}/>}Delete webhook</button></div>
      </div>
    </div>}
  </section>;
}

function Editor({data, state, setDraft, onClose, onSave, saving, onDelete, onUnauthorized}: {data: Overview; state: {id: string | null; draft: Draft; original: string}; setDraft: (d: Draft) => void; onClose: () => void; onSave: () => void; saving: boolean; onDelete?: () => void; onUnauthorized: () => void}) {
  const d = state.draft;
  const set = (patch: Partial<Draft>) => setDraft({...d, ...patch});
  const ev = data.events.find(e => e.event === d.event) ?? data.events[0];
  const [reveal, setReveal] = useState<Record<number, boolean>>({});
  const [sampleEvent, setSampleEvent] = useState('payment.succeeded');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [fieldQ, setFieldQ] = useState('');
  const seq = useRef(0);
  const dirty = JSON.stringify(d) !== state.original;

  useEffect(() => {
    const n = ++seq.current;
    const t = setTimeout(async () => {
      try { const r = await request<Preview>('/admin/crm-webhooks/preview', {method: 'POST', body: JSON.stringify({webhook: payload(d), id: state.id, sampleEvent})}); if (n === seq.current) setPreview(r); }
      catch (e) { if (e instanceof ApiError && e.status === 401) onUnauthorized(); }
    }, 350);
    return () => clearTimeout(t);
  }, [d, sampleEvent, state.id, onUnauthorized]);

  const changeEvent = (event: string) => {
    const allowed = new Set((data.events.find(e => e.event === event)?.fields || []).map(f => f.name));
    set({event, fields: d.fields.filter(f => allowed.has(f)), rename: Object.fromEntries(Object.entries(d.rename).filter(([k]) => allowed.has(k))), filters: d.filters.filter(f => allowed.has(f.field)), custom: d.custom.filter(c => !c.source.startsWith('field:') || allowed.has(c.source.slice(6)))});
  };
  const fields = ev.fields.filter(f => !fieldQ || (f.name + ' ' + f.description).toLowerCase().includes(fieldQ.toLowerCase()));
  const sending = (name: string) => d.fieldMode === 'all' || d.fields.includes(name);
  const toggleField = (name: string, on: boolean) => set({fieldMode: 'selected', fields: on ? [...new Set([...(d.fieldMode === 'all' ? ev.fields.map(f => f.name) : d.fields), name])] : (d.fieldMode === 'all' ? ev.fields.map(f => f.name) : d.fields).filter(x => x !== name)});

  return <Drawer open width={980} onClose={onClose} title={state.id ? 'Edit webhook' : 'New webhook'} subtitle={state.id ? d.name : 'Send a website event to any https address'}
    footer={<div className="crm-foot">
      {onDelete && <button type="button" className="adm-button adm-secondary crm-danger" onClick={onDelete}><Trash2 size={16}/>Delete</button>}
      <span className="crm-foot-gap"/>
      {dirty && <span className="crm-unsaved">Unsaved changes</span>}
      <button type="button" className="adm-button adm-secondary" onClick={onClose}>Cancel</button>
      <button type="button" className="adm-button adm-primary" disabled={saving || (!!state.id && !dirty)} onClick={onSave}>{saving ? <RefreshCw size={16} className="adm-spin"/> : <Save size={16}/>}{state.id ? 'Save changes' : 'Create webhook'}</button>
    </div>}>
    <div className="crm-editor sys-input">
      <section><h4>1. Basics</h4>
        <div className="crm-grid2">
          <label className="crm-lbl">Name<input value={d.name} maxLength={80} placeholder="e.g. GoHighLevel: New paid customer" onChange={e => set({name: e.target.value})}/></label>
          <label className="crm-toggle crm-toggle-box"><input type="checkbox" checked={d.enabled} onChange={e => set({enabled: e.target.checked})}/><span>{d.enabled ? 'On: sending events' : 'Off: not sending'}</span></label>
        </div>
        <label className="crm-lbl">Description <small>(optional, for your team)</small><textarea rows={2} maxLength={300} value={d.description} placeholder="What this webhook is for" onChange={e => set({description: e.target.value})}/></label>
      </section>

      <section><h4>2. When to send</h4>
        <label className="crm-lbl">Website event or email<select value={d.event} onChange={e => changeEvent(e.target.value)}>
          <optgroup label="Website events">{data.events.filter(e => e.group !== 'email').map(e => <option key={e.event} value={e.event}>{e.label}{e.event !== '*' ? ' (' + e.event + ')' : ''}</option>)}</optgroup>
          <optgroup label="Customer emails (GoHighLevel sends them when set to in Customer emails)">{data.events.filter(e => e.group === 'email').map(e => <option key={e.event} value={e.event}>{e.label.replace(/^Email: /, '')} ({e.event})</option>)}</optgroup>
        </select></label>
        {ev.group === 'email' && <p className="crm-note">For an email, map <code>to_email</code> as the contact email and use <code>email_subject</code> and <code>email_html</code> (or <code>email_text</code>) in the GoHighLevel Send Email action.</p>}
        <p className="crm-note">{ev.help}</p>
        <div className="crm-sub"><strong>Conditions</strong> <small>(optional) Only send when…</small>
          {d.filters.length > 1 && <select className="crm-inline" aria-label="Match" value={d.filterMatch} onChange={e => set({filterMatch: e.target.value as 'all' | 'any'})}><option value="all">all conditions match</option><option value="any">any condition matches</option></select>}
        </div>
        {d.filters.map((f, i) => { const upd = (p: Partial<Cond>) => set({filters: d.filters.map((x, j) => j === i ? {...x, ...p} : x)}); return <div key={i} className="crm-cond">
          <select aria-label="Field" value={f.field} onChange={e => upd({field: e.target.value})}><option value="">Field…</option>{ev.fields.map(x => <option key={x.name} value={x.name}>{x.name}</option>)}</select>
          <select aria-label="Rule" value={f.op} onChange={e => upd({op: e.target.value})}>{data.operators.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
          {NO_VALUE.has(f.op) ? <span/> : <input aria-label="Value" value={f.value} placeholder={f.op === 'gt' || f.op === 'lt' ? 'Number' : 'Value'} onChange={e => upd({value: e.target.value})}/>}
          <button type="button" className="adm-icon" aria-label="Remove condition" onClick={() => set({filters: d.filters.filter((_, j) => j !== i)})}><Trash2 size={16}/></button>
        </div>; })}
        <button type="button" className="adm-button adm-secondary crm-add" disabled={d.filters.length >= 10} onClick={() => set({filters: [...d.filters, {field: ev.fields.find(f => f.name === 'amount') ? 'amount' : 'email', op: 'not_empty', value: ''}]})}><Plus size={16}/>Add condition</button>
      </section>

      <section><h4>3. Where to send</h4>
        <div className="crm-url-row">
          <label className="crm-lbl crm-method-lbl">Method<select value={d.method} onChange={e => set({method: e.target.value})}><option>POST</option><option>PUT</option><option>PATCH</option></select></label>
          <label className="crm-lbl">Webhook URL<input type="url" value={d.url} spellCheck={false} placeholder="https://services.leadconnectorhq.com/hooks/…" onChange={e => set({url: e.target.value.trim()})}/></label>
        </div>
        <p className="crm-note">For GoHighLevel: Automation → workflow → Inbound Webhook trigger → copy the URL. Only public https addresses are allowed.</p>
        <div className="crm-sub"><strong>Headers</strong> <small>(optional, e.g. an API key) Content-Type: application/json is always sent.</small></div>
        {d.headers.map((h, i) => { const upd = (p: Partial<Header>) => set({headers: d.headers.map((x, j) => j === i ? {...x, ...p} : x)}); return <div key={i} className="crm-header-row">
          <input aria-label="Header name" placeholder="Header name, e.g. Authorization" value={h.key} spellCheck={false} onChange={e => upd({key: e.target.value})}/>
          <div className="sys-field"><input aria-label="Header value" type={h.secret && !reveal[i] ? 'password' : 'text'} autoComplete="new-password" placeholder={h.saved && h.secret ? 'Saved (hidden). Type to replace' : 'Value'} value={h.value} onChange={e => upd({value: e.target.value})}/>
            {h.secret && <button type="button" className="adm-icon" aria-label={reveal[i] ? 'Hide value' : 'Show value'} onClick={() => setReveal(r => ({...r, [i]: !r[i]}))}>{reveal[i] ? <EyeOff size={16}/> : <Eye size={16}/>}</button>}</div>
          <label className="crm-toggle crm-small"><input type="checkbox" checked={h.secret} onChange={e => upd({secret: e.target.checked})}/>Secret</label>
          <button type="button" className="adm-icon" aria-label="Remove header" onClick={() => set({headers: d.headers.filter((_, j) => j !== i)})}><Trash2 size={16}/></button>
        </div>; })}
        <button type="button" className="adm-button adm-secondary crm-add" disabled={d.headers.length >= 15} onClick={() => set({headers: [...d.headers, {key: '', value: '', secret: true}]})}><Plus size={16}/>Add header</button>
      </section>

      <section><h4>4. What to send</h4>
        <div className="crm-radio">
          <label><input type="radio" name="crm-mode" checked={d.fieldMode === 'all'} onChange={() => set({fieldMode: 'all'})}/>All fields of the event ({ev.fields.length})</label>
          <label><input type="radio" name="crm-mode" checked={d.fieldMode === 'selected'} onChange={() => set({fieldMode: 'selected', fields: d.fields.length ? d.fields : ev.fields.map(f => f.name)})}/>Only the fields I tick</label>
        </div>
        <p className="crm-note">Tick the fields to send and, if the receiving app expects other names, type a new name under “Send as”. In GoHighLevel each field is available as <code>{'{{inboundWebhookRequest.name}}'}</code>.</p>
        <div className="crm-field-tools"><label className="crm-search"><Search size={15}/><input placeholder="Find a field" value={fieldQ} onChange={e => setFieldQ(e.target.value)}/></label>
          {d.fieldMode === 'selected' && <><button type="button" className="sys-link" onClick={() => set({fields: ev.fields.map(f => f.name)})}>Tick all</button><button type="button" className="sys-link" onClick={() => set({fields: []})}>Untick all</button></>}
          <span className="crm-note">{d.fieldMode === 'all' ? ev.fields.length : d.fields.length} of {ev.fields.length} sent</span></div>
        <div className="crm-table-wrap crm-fields"><table className="crm-table"><thead><tr><th>Send</th><th>Field</th><th>What it is</th><th>Example</th><th>Send as</th></tr></thead>
          <tbody>{fields.map(f => <tr key={f.name} className={sending(f.name) ? '' : 'is-skipped'}>
            <td><input type="checkbox" aria-label={'Send ' + f.name} checked={sending(f.name)} onChange={e => toggleField(f.name, e.target.checked)}/></td>
            <td><code>{f.name}</code></td><td>{f.description}</td><td className="crm-ex">{show(f.example)}</td>
            <td><input className="crm-rename" aria-label={'Send ' + f.name + ' as'} placeholder={f.name} value={d.rename[f.name] ?? ''} disabled={!sending(f.name)} spellCheck={false} onChange={e => { const r = {...d.rename}; if (e.target.value) r[f.name] = e.target.value; else delete r[f.name]; set({rename: r}); }}/></td>
          </tr>)}</tbody></table></div>
      </section>

      <section><h4>5. Custom values</h4>
        <p className="crm-note">Add your own fields. Name each one, then pick its value from the dropdown: fixed text, business info, or any field from this event.</p>
        {d.custom.map((c, i) => { const upd = (p: Partial<Custom>) => set({custom: d.custom.map((x, j) => j === i ? {...x, ...p} : x)}); return <div key={i} className="crm-custom-row">
          <input aria-label="Field name" placeholder="field name, e.g. lead_source" value={c.key} spellCheck={false} onChange={e => upd({key: e.target.value.replace(/\s+/g, '_')})}/>
          <select aria-label="Value" value={c.source} onChange={e => upd({source: e.target.value, value: e.target.value === 'static' ? (c.value ?? '') : undefined})}>
            <option value="">Choose a value…</option><option value="static">Fixed text…</option>
            <optgroup label="Business info">{data.siteValues.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}</optgroup>
            <optgroup label={'From the event (' + ev.label + ')'}>{ev.fields.map(f => <option key={f.name} value={'field:' + f.name}>{f.name}{f.description ? ' — ' + f.description : ''}</option>)}</optgroup>
          </select>
          {c.source === 'static' ? <input aria-label="Fixed text" placeholder="Text to send" maxLength={500} value={c.value ?? ''} onChange={e => upd({value: e.target.value})}/> : <span className="crm-sample">{c.source && preview?.body && c.key in preview.body ? 'e.g. ' + show(preview.body[c.key]) : ''}</span>}
          <button type="button" className="adm-icon" aria-label="Remove custom value" onClick={() => set({custom: d.custom.filter((_, j) => j !== i)})}><Trash2 size={16}/></button>
        </div>; })}
        <button type="button" className="adm-button adm-secondary crm-add" disabled={d.custom.length >= 25} onClick={() => set({custom: [...d.custom, {key: '', source: ''}]})}><Plus size={16}/>Add custom value</button>
      </section>

      <section><h4>6. Preview</h4>
        <div className="crm-preview-head">
          {d.event === '*' && <label className="crm-lbl crm-inline-lbl">Example event<select value={sampleEvent} onChange={e => setSampleEvent(e.target.value)}>{data.events.filter(e => e.event !== '*').map(e => <option key={e.event} value={e.event}>{e.label}</option>)}</select></label>}
          {preview && !preview.error && <span className={'crm-chip ' + (preview.matched ? 'crm-ok' : 'crm-warn')}>{preview.matched ? 'Example data passes the conditions' : 'Example data would be skipped by the conditions'}</span>}
        </div>
        {preview?.error ? <p className="sys-error crm-preview-err" role="alert"><AlertTriangle size={14}/> {preview.error}</p>
          : <pre className="crm-pre">{preview?.body ? JSON.stringify(preview.body, null, 2) : 'Building preview…'}</pre>}
        <p className="crm-note">This is what the URL receives for the example data ({d.method} with Content-Type: application/json{d.headers.length ? ' and ' + d.headers.length + ' header' + (d.headers.length > 1 ? 's' : '') : ''}). After saving, use the send-test button on the webhook to deliver it for real (marked test: true).</p>
      </section>
    </div>
  </Drawer>;
}
