'use client';
/**
 * CRM webhooks (admins). One card per website event that is sent to a GoHighLevel "Inbound Webhook"
 * workflow: when it fires, whether its URL is set, every field it sends (with an example), recent
 * deliveries, a test button, an on/off switch and custom values picked from a dropdown.
 * URLs themselves are managed in System settings → CRM webhooks (super admins).
 */
import {useCallback, useEffect, useMemo, useState} from 'react';
import {AlertTriangle, CheckCircle2, ChevronDown, Clock, Plus, RefreshCw, Save, Send, Trash2, Webhook, XCircle} from 'lucide-react';
import {ApiError, request} from './api';
import {useToast} from './ui';
import './system-settings.css';
import './crm-webhooks.css';

type Field = {name: string; description: string; example: unknown};
type Custom = {key: string; source: string; value?: string};
type Delivery = {id: string; at: string; status?: string; attempts: number; error: string | null; test: boolean; email: string; body: Record<string, unknown>};
type EventInfo = {
  event: string; label: string; help: string; settingKey: string; configured: boolean; urlPreview: string | null;
  config: {enabled: boolean; custom: Custom[]; updatedAt?: string; updatedBy?: string};
  fields: Field[]; stats: {sent7d: number; failed7d: number; retrying: number; lastSentAt: string | null}; recent: Delivery[];
};
type Overview = {siteValues: Array<{value: string; label: string; example: string}>; events: EventInfo[]};
type Draft = {enabled: boolean; custom: Custom[]};

const msg = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';
const when = (v: string | null | undefined) => v ? new Date(v).toLocaleString(undefined, {month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}) : 'never';
const show = (v: unknown) => v === '' || v === null || v === undefined ? '—' : Array.isArray(v) ? v.join(', ') : String(v);
/** Exact workflow names in the GoHighLevel "Webhooks From Website" folder. */
const WORKFLOW: Record<string, string> = {'payment.succeeded': 'Payment Received', 'account.created': 'Account Created', 'account.activated': 'Account Activated', 'checkout.started': 'Checkout Started', 'checkout.abandoned': 'Checkout Abandoned', 'payment.failed': 'Payment Failed', 'subscription.renewed': 'Subscription Renewed', 'subscription.cancelled': 'Subscription Cancelled', 'refund.issued': 'Refund Issued', 'inquiry.submitted': 'Contact Form Inquiry', 'newsletter.subscribed': 'Newsletter Subscribed', 'support.requested': 'Support Request'};
const STATUS: Record<string, {label: string; cls: string}> = {DELIVERED: {label: 'Delivered', cls: 'crm-ok'}, RETRYING: {label: 'Retrying', cls: 'crm-warn'}, PENDING: {label: 'Sending', cls: 'crm-warn'}, DEAD: {label: 'Failed', cls: 'crm-bad'}};

export default function CrmWebhooksPanel({onUnauthorized}: {onUnauthorized: () => void}) {
  const toast = useToast();
  const [data, setData] = useState<Overview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [busy, setBusy] = useState('');
  const [open, setOpen] = useState<string | null>(null);

  const fail = useCallback((e: unknown) => { if (e instanceof ApiError && e.status === 401) onUnauthorized(); else toast.push({tone: 'error', text: msg(e), ms: 8000}); }, [onUnauthorized, toast]);
  const load = useCallback(async () => {
    setLoading(true); setError('');
    try { setData(await request<Overview>('/admin/crm-webhooks')); }
    catch (e) { if (e instanceof ApiError && e.status === 401) onUnauthorized(); else setError(msg(e)); }
    finally { setLoading(false); }
  }, [onUnauthorized]);
  useEffect(() => { const t = setTimeout(() => void load(), 0); return () => clearTimeout(t); }, [load]);

  const totals = useMemo(() => (data?.events || []).reduce((a, e) => ({connected: a.connected + (e.configured && e.config.enabled ? 1 : 0), sent: a.sent + e.stats.sent7d, failed: a.failed + e.stats.failed7d}), {connected: 0, sent: 0, failed: 0}), [data]);

  const draftOf = (e: EventInfo): Draft => drafts[e.event] ?? {enabled: e.config.enabled, custom: e.config.custom};
  const setDraft = (e: EventInfo, next: Draft) => setDrafts(d => ({...d, [e.event]: next}));
  const dirty = (e: EventInfo) => !!drafts[e.event] && JSON.stringify(drafts[e.event]) !== JSON.stringify({enabled: e.config.enabled, custom: e.config.custom});

  async function save(e: EventInfo) {
    const d = draftOf(e);
    setBusy('save:' + e.event);
    try {
      await request('/admin/crm-webhooks/' + e.event, {method: 'PUT', body: JSON.stringify(d)});
      setDrafts(x => { const n = {...x}; delete n[e.event]; return n; });
      toast.push({tone: 'success', text: e.label + ' saved. New events use it straight away.'});
      await load();
    } catch (err) { fail(err); } finally { setBusy(''); }
  }
  async function test(e: EventInfo) {
    if (dirty(e)) { toast.push({tone: 'error', text: 'Save your changes first, then send a test.'}); return; }
    setBusy('test:' + e.event);
    try {
      const r = await request<{status: string; error: string | null}>('/admin/crm-webhooks/' + e.event + '/test', {method: 'POST'});
      toast.push(r.status === 'DELIVERED' ? {tone: 'success', text: 'Test delivered to GoHighLevel. Check the workflow’s Execution logs.', ms: 8000} : {tone: 'error', text: 'Test not delivered (' + (r.error || r.status) + '). It will be retried automatically.', ms: 9000});
      await load();
    } catch (err) { fail(err); } finally { setBusy(''); }
  }

  if (loading && !data) return <section className="sys-panel" aria-busy="true"><div className="adm-empty" role="status"><RefreshCw className="adm-spin" size={22}/><strong>Loading CRM webhooks…</strong></div></section>;
  if (error) return <section className="sys-panel"><div className="sys-alert sys-bad" role="alert"><AlertTriangle size={18}/><div><strong>CRM webhooks are unavailable</strong><p>{error}</p></div></div><button className="adm-button adm-secondary" onClick={() => void load()}><RefreshCw size={16}/>Try again</button></section>;
  if (!data) return null;

  return <section className="sys-panel crm-panel" aria-labelledby="crm-title">
    <header className="sys-head">
      <div>
        <div id="crm-title" className="crm-h2" role="heading" aria-level={2}><Webhook size={18}/>How it works</div>
        <p>When something happens on the website, the details are sent to its own GoHighLevel workflow in the <strong>Webhooks From Website</strong> folder. Each workflow creates or updates the contact. Events are sent once, in the background, and retried for 48 hours if GoHighLevel is down. Webhook URLs are changed in System settings → CRM webhooks.</p>
      </div>
      <button className="adm-button adm-secondary" onClick={() => void load()} disabled={loading}><RefreshCw size={16} className={loading ? 'adm-spin' : ''}/>Refresh</button>
    </header>

    <div className="crm-summary">
      <div><strong>{totals.connected}/{data.events.length}</strong><span>events connected and on</span></div>
      <div><strong>{totals.sent}</strong><span>delivered in the last 7 days</span></div>
      <div className={totals.failed ? 'crm-sum-bad' : ''}><strong>{totals.failed}</strong><span>failed in the last 7 days</span></div>
    </div>

    {data.events.map(e => {
      const d = draftOf(e), isOpen = open === e.event, state = !e.configured ? {label: 'No URL', cls: 'crm-warn'} : !e.config.enabled ? {label: 'Off', cls: 'crm-off'} : {label: 'Connected', cls: 'crm-ok'};
      const preview = buildPreview(e, d.custom, data.siteValues);
      return <article key={e.event} className={'sys-group crm-card' + (dirty(e) ? ' is-dirty' : '')}>
        <button type="button" className="crm-card-head" aria-expanded={isOpen} aria-controls={'crm-' + e.event} onClick={() => setOpen(isOpen ? null : e.event)}>
          <div className="crm-title"><h3>{e.label}</h3><code>{e.event}</code></div>
          <span className={'crm-chip ' + state.cls}>{state.label}</span>
          <span className="crm-stat" title="Delivered / failed in the last 7 days"><CheckCircle2 size={14}/>{e.stats.sent7d}{e.stats.failed7d > 0 && <><XCircle size={14} className="crm-x"/>{e.stats.failed7d}</>}</span>
          <span className="crm-stat crm-last"><Clock size={14}/>{when(e.stats.lastSentAt)}</span>
          <ChevronDown size={18} className={'crm-caret' + (isOpen ? ' is-open' : '')}/>
        </button>

        {isOpen && <div id={'crm-' + e.event} className="crm-body">
          <div className="crm-info">
            <div><span>When it is sent</span><p>{e.help}</p></div>
            <div><span>Webhook URL</span><p>{e.configured ? <code>{e.urlPreview}</code> : <em>Not set. Add it in System settings → CRM webhooks ({e.settingKey}).</em>}</p></div>
            <div><span>GoHighLevel workflow</span><p>Website: {WORKFLOW[e.event] || e.label}</p></div>
            {e.config.updatedAt && <div><span>Last changed</span><p>{when(e.config.updatedAt)} by {e.config.updatedBy}</p></div>}
          </div>

          <label className="crm-toggle"><input type="checkbox" checked={d.enabled} onChange={x => setDraft(e, {...d, enabled: x.target.checked})}/><span>Send this event to GoHighLevel</span></label>

          <section aria-label="Fields sent">
            <h4>Fields sent every time ({e.fields.length})</h4>
            <p className="crm-note">In GoHighLevel these are available as <code>{'{{inboundWebhookRequest.field_name}}'}</code>.</p>
            <div className="crm-table-wrap"><table className="crm-table"><thead><tr><th>Field</th><th>What it is</th><th>Example</th></tr></thead>
              <tbody>{e.fields.map(f => <tr key={f.name}><td><code>{f.name}</code></td><td>{f.description}</td><td className="crm-ex">{show(f.example)}</td></tr>)}</tbody></table></div>
          </section>

          <section aria-label="Custom values">
            <h4>Custom values</h4>
            <p className="crm-note">Add your own fields to this webhook. Give each a name, then pick its value from the dropdown: data from this event, business info, or fixed text you type.</p>
            {d.custom.length === 0 && <p className="crm-empty">No custom values yet.</p>}
            <div className="crm-custom">{d.custom.map((c, i) => {
              const update = (patch: Partial<Custom>) => setDraft(e, {...d, custom: d.custom.map((x, j) => j === i ? {...x, ...patch} : x)});
              return <div key={i} className="crm-custom-row sys-input">
                <input aria-label="Field name" placeholder="field_name e.g. lead_source" value={c.key} spellCheck={false} onChange={x => update({key: x.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_')})}/>
                <select aria-label="Value" value={c.source} onChange={x => update({source: x.target.value, value: x.target.value === 'static' ? (c.value ?? '') : undefined})}>
                  <option value="">Choose a value…</option>
                  <option value="static">Fixed text…</option>
                  <optgroup label="Business info">{data.siteValues.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}</optgroup>
                  <optgroup label={'From this event (' + e.label + ')'}>{e.fields.map(f => <option key={f.name} value={'field:' + f.name}>{f.name}{f.description ? ' — ' + f.description : ''}</option>)}</optgroup>
                </select>
                {c.source === 'static' ? <input aria-label="Fixed text" placeholder="Text to send" value={c.value ?? ''} maxLength={500} onChange={x => update({value: x.target.value})}/> : <span className="crm-sample">{c.source ? 'e.g. ' + show(preview[c.key]) : ''}</span>}
                <button type="button" className="adm-icon" aria-label="Remove custom value" onClick={() => setDraft(e, {...d, custom: d.custom.filter((_, j) => j !== i)})}><Trash2 size={16}/></button>
              </div>;
            })}</div>
            <button type="button" className="adm-button adm-secondary crm-add" disabled={d.custom.length >= 25} onClick={() => setDraft(e, {...d, custom: [...d.custom, {key: '', source: ''}]})}><Plus size={16}/>Add custom value</button>
          </section>

          <details className="crm-preview"><summary>Preview the data GoHighLevel receives</summary><pre>{JSON.stringify(preview, null, 2)}</pre></details>

          <div className="crm-actions">
            <button type="button" className="adm-button adm-primary" disabled={!dirty(e) || busy !== ''} onClick={() => void save(e)}>{busy === 'save:' + e.event ? <RefreshCw size={16} className="adm-spin"/> : <Save size={16}/>}Save</button>
            {dirty(e) && <button type="button" className="adm-button adm-secondary" onClick={() => setDrafts(x => { const n = {...x}; delete n[e.event]; return n; })}>Discard</button>}
            <button type="button" className="adm-button adm-secondary" disabled={!e.configured || busy !== ''} title={e.configured ? 'Sends example data marked test: true' : 'Set the webhook URL first'} onClick={() => void test(e)}>{busy === 'test:' + e.event ? <RefreshCw size={16} className="adm-spin"/> : <Send size={16}/>}Send test</button>
          </div>

          <section aria-label="Recent deliveries">
            <h4>Recent deliveries</h4>
            {e.recent.length === 0 ? <p className="crm-empty">Nothing sent yet. Deliveries are kept for 30 days.</p>
              : <div className="crm-table-wrap"><table className="crm-table"><thead><tr><th>When</th><th>Result</th><th>Contact</th><th>Tries</th><th>Data</th></tr></thead>
                <tbody>{e.recent.map(r => { const s = STATUS[r.status || ''] || {label: r.status || '—', cls: 'crm-off'}; return <tr key={r.id}>
                  <td>{when(r.at)}{r.test && <span className="crm-chip crm-test">test</span>}</td>
                  <td><span className={'crm-chip ' + s.cls}>{s.label}</span>{r.error && <small className="crm-err">{r.error}</small>}</td>
                  <td>{r.email || '—'}</td><td>{r.attempts}</td>
                  <td><details><summary>View</summary><pre>{JSON.stringify(r.body, null, 2)}</pre></details></td>
                </tr>; })}</tbody></table></div>}
          </section>
        </div>}
      </article>;
    })}
  </section>;
}

/** What the next webhook will look like, using the example values. */
function buildPreview(e: EventInfo, custom: Custom[], site: Overview['siteValues']) {
  const base: Record<string, unknown> = Object.fromEntries(e.fields.map(f => [f.name, f.example]));
  for (const c of custom) {
    if (!c.key || !c.source) continue;
    if (c.source === 'static') base[c.key] = c.value ?? '';
    else if (c.source.startsWith('field:')) base[c.key] = base[c.source.slice(6)] ?? '';
    else base[c.key] = site.find(s => s.value === c.source)?.example ?? '';
  }
  return base;
}
