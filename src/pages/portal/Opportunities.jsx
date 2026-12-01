/**
 * Upcoming Projects & Live Tenders — the bidding-pipeline report.
 *
 * Answers, for what this subscriber sells: how much is on the table, which
 * departments are issuing it, where, at what scale, how often they buy, and what
 * is expected next. Live tenders and upcoming projects are never mixed: live is
 * something to bid on today, upcoming is either announced-but-not-open or a
 * forecast from the department's own buying rhythm, and a forecast always says so.
 *
 * Charts: one colour means one thing across the page — teal is a real tender,
 * amber is an upcoming project. Charts with a single measure use teal alone and
 * are directly labelled; every chart has a figures table behind a toggle, so no
 * value is reachable only by hovering.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Bar, BarChart, CartesianGrid, Cell, LabelList, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import {
  Building2, CalendarClock, Clock, FileSpreadsheet, IndianRupee, Layers, Package, RefreshCw,
  Repeat, Search, Table2, TrendingUp,
} from 'lucide-react';
import TenderCard from '../../components/tender/TenderCard.jsx';
import TenderDrawer from '../../components/tender/TenderDrawer.jsx';
import { TagInput, MultiPick } from '../../components/forms.jsx';
import { Badge, Button, Card, Empty, ErrorNote, Field, Loading, PageHeader } from '../../components/ui.jsx';
import { useI18n } from '../../i18n/index.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatDateTime, formatInr, formatNumber } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

// One colour, one meaning, everywhere on this page. Validated for contrast on the
// card surface and for colour-vision separation from each other.
const TENDER = '#008F84';   // a real tender: live, or published history
const UPCOMING = '#B06000'; // an upcoming project: announced, or expected
const UNPUBLISHED = '#B7B1A4'; // "the department published no figure" — never a value
const GRID = '#EFEBE2';
const AXIS_INK = '#6B665C';

const LEVELS = ['Central', 'State', 'PSU', 'Municipal', 'Other'];
const WINDOWS = [6, 12, 24];
const LEVEL_TONE = { Central: 'blue', State: 'green', PSU: 'purple', Municipal: 'amber', Other: 'slate' };
const CONFIDENCE_TONE = { high: 'green', medium: 'amber', low: 'slate' };
// Why a cycle carries no date. An unknown value falls back to the honest
// "not enough history" rather than printing a translation key on the screen.
const FORECAST_KEYS = new Set(['lapsed', 'beyond_horizon', 'no_rhythm']);

const monthLabel = (ym, lang) => {
  const [y, m] = ym.split('-').map(Number);
  return new Intl.DateTimeFormat(lang === 'HI' ? 'hi-IN' : 'en-IN', { month: 'short', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, m - 1, 1)));
};
const shorten = (text, max = 64) =>
  !text ? '' : text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

/** A headline figure. The number is the chart; no one-bar bar charts. */
function Stat({ icon: Icon, tone, value, label, note }) {
  return (
    <div className="kpi-metric-card">
      <div className="kpi-card-left">
        <div className={`kpi-icon-square ${tone}`}><Icon size={22} /></div>
        <div className="kpi-numbers-wrap">
          <div className="kpi-big-value">{value}</div>
          <div className="kpi-label-text">{label}</div>
          {note && <div className="kpi-delta-positive" style={{ color: 'var(--slate-500)' }}>{note}</div>}
        </div>
      </div>
    </div>
  );
}

/**
 * A chart with its figures one click away. The toggle is the table-view twin:
 * every value the chart draws is also readable as text, which hovering alone
 * could never give a keyboard or screen-reader user.
 */
function ChartCard({ title, hint, aria, height = 260, table, children }) {
  const { t } = useI18n();
  const [figures, setFigures] = useState(false);
  return (
    <div className="analytics-widget-card">
      <div className="widget-card-header">
        <h3>{title}</h3>
        {table && (
          <button type="button" className="link-btn" aria-pressed={figures} onClick={() => setFigures(!figures)}>
            <Table2 size={13} /> {figures ? t('opp.showChart') : t('opp.showFigures')}
          </button>
        )}
      </div>
      {hint && <p className="cell-sub" style={{ margin: '-8px 0 12px' }}>{hint}</p>}
      {figures
        ? <div className="table-wrap">{table}</div>
        : <div style={{ height }} role="img" aria-label={aria ?? title}>
            <ResponsiveContainer width="100%" height="100%">{children}</ResponsiveContainer>
          </div>}
    </div>
  );
}

/** Ranked horizontal bars with the value written at each bar end. */
function RankedBars({ data, nameKey = 'name', valueKey = 'value', labelWidth = 150, height, formatter }) {
  return (
    <BarChart data={data} layout="vertical" margin={{ top: 4, right: 44, left: 4, bottom: 4 }} barCategoryGap={6}>
      <CartesianGrid horizontal={false} stroke={GRID} />
      <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
      <YAxis type="category" dataKey={nameKey} width={labelWidth} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
      <Tooltip formatter={(v) => (formatter ? formatter(v) : v)} cursor={{ fill: 'rgba(0,143,132,0.06)' }} />
      <Bar dataKey={valueKey} fill={TENDER} radius={[0, 4, 4, 0]} maxBarSize={18} isAnimationActive={false}>
        <LabelList dataKey={valueKey} position="right" style={{ fontSize: 11, fill: AXIS_INK }}
          formatter={(v) => (formatter ? formatter(v) : v)} />
      </Bar>
    </BarChart>
  );
}

const Th = ({ children, right }) => <th style={right ? { textAlign: 'right' } : undefined}>{children}</th>;
const Td = ({ children, right }) => <td style={right ? { textAlign: 'right' } : undefined} className={right ? 'tabular-nums' : undefined}>{children}</td>;

export default function Opportunities() {
  const { t, lang } = useI18n();
  const masters = useAsync(() => api.get('/masters'), []);

  // The scope the screen is showing, and the scope being edited. One filter row
  // above everything: nothing re-runs until Update is pressed, because the report
  // is a whole-table scan and must not fire on every keystroke.
  const [applied, setApplied] = useState({ keywords: null, levels: [], stateIds: [], months: 12 });
  const [draft, setDraft] = useState({ keywords: null, levels: [], stateIds: [], months: 12 });
  const [openId, setOpenId] = useState(null);

  const query = useMemo(() => {
    const q = { months: applied.months };
    if (applied.keywords !== null) q.keywords = applied.keywords.join(',') || ' ';
    if (applied.levels.length) q.levels = applied.levels.join(',');
    if (applied.stateIds.length) q.stateIds = applied.stateIds.join(',');
    return q;
  }, [applied]);

  const data = useAsync(() => api.get('/opportunities', { query }), [query]);
  const d = data.data;

  // Once the report has loaded we know the keywords it used, so the box can show
  // them even though the first request let the server pick them.
  const draftKeywords = draft.keywords ?? d?.scope.keywords ?? [];
  const dirty = JSON.stringify({ ...draft, keywords: draftKeywords })
    !== JSON.stringify({ ...applied, keywords: applied.keywords ?? d?.scope.keywords ?? [] });

  const toggleWatch = async (x) => {
    try {
      await (x.watchlisted ? api.delete(`/tenders/${x.id}/watch`) : api.put(`/tenders/${x.id}/watch`, {}));
      data.reload();
    } catch { /* shown on the next load */ }
  };

  const crumbs = [{ label: t('nav.home'), to: '/app' }, { label: t('nav.opportunities') }];

  if (data.loading && !d) {
    return (
      <>
        <PageHeader title={t('opp.title')} subtitle={t('opp.subtitle')} crumbs={crumbs} />
        <Loading label={t('opp.loading')} />
      </>
    );
  }
  if (data.error && !d) {
    return (
      <>
        <PageHeader title={t('opp.title')} subtitle={t('opp.subtitle')} crumbs={crumbs} />
        <ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} />
      </>
    );
  }

  const s = d.summary;
  const months = d.scope.lookbackMonths;

  // ---- Chart data ----------------------------------------------------------
  const keywordBars = d.byKeyword.map((k) => ({ ...k, name: shorten(k.keyword, 26) }));

  // Upcoming per government level: announced tenders plus forecast cycles.
  const expectedByLevel = d.expected.reduce((acc, g) => {
    acc[g.level] = (acc[g.level] ?? 0) + 1;
    return acc;
  }, {});
  const levelBars = d.byLevel.map((l) => ({
    name: t(`opp.level.${l.level}`),
    live: l.live,
    upcoming: l.announced + (expectedByLevel[l.level] ?? 0),
    announced: l.announced,
    expected: expectedByLevel[l.level] ?? 0,
    history: l.history,
    liveValue: l.liveValue,
  }));

  const deptBars = d.byDepartment.slice(0, 10).map((x) => ({ ...x, name: shorten(x.department, 30) }));
  const stateBars = d.byState.map((x) => ({
    ...x,
    name: x.isOther ? t('opp.otherStates', { n: x.otherCount }) : x.state,
  }));
  const trend = d.monthly.map((m) => ({ ...m, name: monthLabel(m.month, lang) }));
  const bandBars = [
    { name: t('opp.band.under10l'), count: d.valueBands.under10Lakh, published: true },
    { name: t('opp.band.to1cr'), count: d.valueBands.tenLakhTo1Crore, published: true },
    { name: t('opp.band.to10cr'), count: d.valueBands.oneToTenCrore, published: true },
    { name: t('opp.band.over10cr'), count: d.valueBands.over10Crore, published: true },
    { name: t('opp.band.none'), count: d.valueBands.undisclosed, published: false },
  ];

  const peak = trend.reduce((best, m) => (m.count > (best?.count ?? -1) ? m : best), null);
  const cadenceLabel = (key) => t(`opp.cadence.${key}`);

  return (
    <>
      <PageHeader
        title={t('opp.title')}
        subtitle={t('opp.subtitle')}
        crumbs={crumbs}
        actions={
          <>
            <a className="btn btn-outline" href={api.url('/opportunities/export.xlsx', query)} download>
              <FileSpreadsheet size={14} />{t('opp.export')}
            </a>
            <Button variant="outline" onClick={data.reload} pending={data.loading}>
              <RefreshCw size={14} />{t('opp.refresh')}
            </Button>
          </>
        }
      />

      {/* ---------------- One filter row, above everything it scopes ---------------- */}
      <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Search size={15} />{t('opp.scopeTitle')}</span>}>
        <div className="form-grid">
          <Field label={t('opp.keywords')} hint={t('opp.keywordsHint')}>
            {({ id }) => (
              <TagInput id={id} value={draftKeywords} max={20} ariaLabel={t('opp.keywords')}
                placeholder={t('opp.keywordsPlaceholder')}
                onChange={(keywords) => setDraft({ ...draft, keywords })} />
            )}
          </Field>
          <Field label={t('opp.level.label')} hint={t('opp.levelHint')}>
            <div className="chip-row">
              {LEVELS.map((level) => {
                const on = draft.levels.includes(level);
                return (
                  <button key={level} type="button" aria-pressed={on}
                    className={`opp-chip ${on ? 'on' : ''}`}
                    onClick={() => setDraft({
                      ...draft,
                      levels: on ? draft.levels.filter((l) => l !== level) : [...draft.levels, level],
                    })}>
                    {t(`opp.level.${level}`)}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label={t('opp.states')}>
            {({ id }) => (
              <MultiPick id={id} options={masters.data?.states ?? []} value={draft.stateIds}
                anyLabel={t('opp.allStates')} ariaLabel={t('opp.states')}
                onChange={(stateIds) => setDraft({ ...draft, stateIds })} />
            )}
          </Field>
          <Field label={t('opp.window')} hint={t('opp.windowHint')}>
            {({ id }) => (
              <select id={id} className="input" value={draft.months}
                onChange={(e) => setDraft({ ...draft, months: Number(e.target.value) })}>
                {WINDOWS.map((m) => <option key={m} value={m}>{t('opp.windowMonths', { n: m })}</option>)}
              </select>
            )}
          </Field>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap', alignItems: 'center' }}>
          <Button onClick={() => setApplied({ ...draft, keywords: draftKeywords })} disabled={!dirty} pending={data.loading}>
            {t('opp.update')}
          </Button>
          <Button variant="ghost" onClick={() => {
            setDraft({ keywords: null, levels: [], stateIds: [], months: 12 });
            setApplied({ keywords: null, levels: [], stateIds: [], months: 12 });
          }}>
            {t('opp.useMyKeywords')}
          </Button>
          {d.scope.keywordSource === 'profile' && <span className="cell-sub">{t('opp.fromProfile')}</span>}
          {d.scope.keywordSource === 'none' && <span className="cell-sub">{t('opp.noKeywords')}</span>}
        </div>
      </Card>

      {d.scope.keywordSource === 'none' && (
        <div className="note note-info">
          {t('opp.noKeywordsNote')} <Link to="/app/alerts">{t('nav.alerts')}</Link>
        </div>
      )}
      <ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} />

      {/* Hold the previous figures at reduced opacity while refetching: no skeleton flash. */}
      <div style={{ opacity: data.loading ? 0.55 : 1, transition: 'opacity .15s' }}>

        <div className="kpi-cards-grid">
          <Stat icon={Clock} tone="blue" value={formatNumber(s.liveTenders, lang)} label={t('opp.kpiLive')}
            note={t('opp.kpiLiveNote', { n: formatNumber(s.closingIn7Days, lang) })} />
          <Stat icon={CalendarClock} tone="amber" value={formatNumber(s.upcomingAnnounced + s.upcomingExpected, lang)}
            label={t('opp.kpiUpcoming')}
            note={t('opp.kpiUpcomingNote', { announced: s.upcomingAnnounced, expected: s.upcomingExpected })} />
          <Stat icon={IndianRupee} tone="green" value={formatInr(s.liveValue, '-')} label={t('opp.kpiValue')}
            note={s.liveValueUndisclosed > 0 ? t('opp.kpiValueNote', { n: s.liveValueUndisclosed }) : null} />
          <Stat icon={Building2} tone="purple" value={formatNumber(s.departments, lang)} label={t('opp.kpiDepartments')}
            note={t('opp.kpiDepartmentsNote', { states: s.states, n: formatNumber(s.publishedInWindow, lang), months })} />
        </div>

        {s.liveTenders === 0 && s.publishedInWindow === 0 && (
          <div className="note note-warn">{t('opp.nothingFound')}</div>
        )}

        {/* ---------------- How much is on the table ---------------- */}
        <h3 className="dash-section-heading" style={{ margin: '22px 0 10px', fontSize: 16, color: 'var(--slate-800)' }}>
          {t('opp.sectionDemand')}
        </h3>
        <div className="grid-2">
          {d.byKeyword.length > 0 && (
            <ChartCard
              title={t('opp.keywordChart')}
              hint={t('opp.keywordChartHint')}
              height={Math.min(420, Math.max(180, keywordBars.length * 32 + 40))}
              table={
                <table className="table">
                  <thead><tr>
                    <Th>{t('opp.keyword')}</Th><Th right>{t('opp.live')}</Th>
                    <Th right>{t('opp.announcedShort')}</Th><Th right>{t('opp.publishedIn', { months })}</Th>
                    <Th right>{t('opp.liveValue')}</Th>
                  </tr></thead>
                  <tbody>
                    {d.byKeyword.map((k) => (
                      <tr key={k.keyword}>
                        <td>{k.keyword}</td><Td right>{formatNumber(k.live, lang)}</Td>
                        <Td right>{formatNumber(k.announced, lang)}</Td><Td right>{formatNumber(k.history, lang)}</Td>
                        <Td right>{formatInr(k.liveValue || null, '-')}</Td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              }>
              <RankedBars data={keywordBars} valueKey="live" labelWidth={130} />
            </ChartCard>
          )}

          <ChartCard
            title={t('opp.levelChart')}
            hint={t('opp.levelChartHint')}
            height={Math.max(200, levelBars.length * 46 + 60)}
            table={
              <table className="table">
                <thead><tr>
                  <Th>{t('opp.level.label')}</Th><Th right>{t('opp.live')}</Th>
                  <Th right>{t('opp.announcedShort')}</Th><Th right>{t('opp.expectedShort')}</Th>
                  <Th right>{t('opp.publishedIn', { months })}</Th><Th right>{t('opp.liveValue')}</Th>
                </tr></thead>
                <tbody>
                  {levelBars.map((l) => (
                    <tr key={l.name}>
                      <td>{l.name}</td><Td right>{formatNumber(l.live, lang)}</Td>
                      <Td right>{formatNumber(l.announced, lang)}</Td><Td right>{formatNumber(l.expected, lang)}</Td>
                      <Td right>{formatNumber(l.history, lang)}</Td><Td right>{formatInr(l.liveValue || null, '-')}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }>
            <BarChart data={levelBars} layout="vertical" margin={{ top: 4, right: 40, left: 4, bottom: 4 }} barCategoryGap={10}>
              <CartesianGrid horizontal={false} stroke={GRID} />
              <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
              <YAxis type="category" dataKey="name" width={122} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
              <Tooltip cursor={{ fill: 'rgba(0,143,132,0.06)' }}
                formatter={(v, name, item) => (name === t('opp.upcoming')
                  ? [`${v} (${t('opp.announcedShort')} ${item.payload.announced} · ${t('opp.expectedShort')} ${item.payload.expected})`, name]
                  : [v, name])} />
              <Legend wrapperStyle={{ fontSize: 11 }} />
              <Bar dataKey="live" stackId="a" name={t('opp.live')} fill={TENDER} stroke="#fff" strokeWidth={2} maxBarSize={22} isAnimationActive={false} />
              <Bar dataKey="upcoming" stackId="a" name={t('opp.upcoming')} fill={UPCOMING} stroke="#fff" strokeWidth={2} maxBarSize={22} radius={[0, 4, 4, 0]} isAnimationActive={false} />
            </BarChart>
          </ChartCard>
        </div>

        {/* ---------------- Who is buying ---------------- */}
        <h3 className="dash-section-heading" style={{ margin: '22px 0 10px', fontSize: 16, color: 'var(--slate-800)' }}>
          {t('opp.sectionDepartments')}
        </h3>
        <div className="grid-2">
          <ChartCard
            title={t('opp.deptChart')}
            hint={t('opp.deptChartHint')}
            height={Math.min(420, Math.max(200, deptBars.length * 30 + 40))}
            table={
              <table className="table">
                <thead><tr><Th>{t('opp.department')}</Th><Th right>{t('opp.live')}</Th><Th right>{t('opp.liveValue')}</Th></tr></thead>
                <tbody>
                  {d.byDepartment.map((x) => (
                    <tr key={x.department}>
                      <td>{x.department}</td><Td right>{formatNumber(x.live, lang)}</Td><Td right>{formatInr(x.liveValue || null, '-')}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }>
            <RankedBars data={deptBars} valueKey="live" labelWidth={190} />
          </ChartCard>

          <ChartCard
            title={t('opp.stateChart')}
            hint={t('opp.stateChartHint')}
            height={Math.min(420, Math.max(200, stateBars.length * 30 + 40))}
            table={
              <table className="table">
                <thead><tr><Th>{t('opp.state')}</Th><Th right>{t('opp.live')}</Th><Th right>{t('opp.share')}</Th><Th right>{t('opp.liveValue')}</Th></tr></thead>
                <tbody>
                  {stateBars.map((x) => (
                    <tr key={x.name}>
                      <td>{x.name}</td><Td right>{formatNumber(x.live, lang)}</Td>
                      <Td right>{x.share}%</Td><Td right>{formatInr(x.liveValue || null, '-')}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }>
            <RankedBars data={stateBars} valueKey="live" labelWidth={140} />
          </ChartCard>
        </div>

        {/* The full department table: who buys, how much, how often, how recently. */}
        <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Layers size={15} />{t('opp.deptTableTitle')}</span>}>
          {d.byDepartment.length === 0 ? <Empty title={t('opp.noDepartments')} /> : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <Th>{t('opp.department')}</Th>
                    <Th right>{t('opp.live')}</Th>
                    <Th right>{t('opp.announcedShort')}</Th>
                    <Th right>{t('opp.liveValue')}</Th>
                    <Th right>{t('opp.largestSeen')}</Th>
                    <Th right>{t('opp.publishedIn', { months })}</Th>
                    <Th>{t('opp.cadenceLabel')}</Th>
                    <Th right>{t('opp.lastPublished')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {d.byDepartment.map((x) => (
                    <tr key={x.department}>
                      <td>
                        <div className="cell-title">{x.department}</div>
                        <div className="cell-sub" style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3 }}>
                          <Badge tone={LEVEL_TONE[x.level]}>{t(`opp.level.${x.level}`)}</Badge>
                          {x.live > x.liveWithValue && <span>{t('opp.someNoValue', { n: x.live - x.liveWithValue })}</span>}
                        </div>
                      </td>
                      <Td right>{formatNumber(x.live, lang)}</Td>
                      <Td right>{formatNumber(x.announced, lang)}</Td>
                      <Td right>{formatInr(x.liveValue || null, '-')}</Td>
                      <Td right>{formatInr(x.largest, t('common.notDisclosed'))}</Td>
                      <Td right>{formatNumber(x.history, lang)}</Td>
                      <td>
                        {cadenceLabel(x.cadence)}
                        {x.perMonth > 0 && <div className="cell-sub">{t('opp.perMonth', { n: x.perMonth })}</div>}
                      </td>
                      <Td right>{formatDate(x.lastPublished, lang, t('common.notDisclosed'))}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {/* ---------------- Live now vs coming next ---------------- */}
        <h3 className="dash-section-heading" style={{ margin: '22px 0 10px', fontSize: 16, color: 'var(--slate-800)' }}>
          {t('opp.sectionPipeline')}
        </h3>
        <div className="grid-2">
          <Card
            title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="donut-dot" style={{ background: TENDER }} />{t('opp.liveListTitle')}
            </span>}
            actions={<Link className="link-btn" to="/app/search">{t('opp.seeAllInSearch')}</Link>}
            flush>
            {d.closingSoon.length === 0 ? (
              <div style={{ padding: 18 }}><Empty title={t('opp.noClosingSoon')}>{t('opp.noClosingSoonHint')}</Empty></div>
            ) : (
              <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {d.closingSoon.map((item) => (
                  <TenderCard key={item.id} compact tender={item} onOpen={(x) => setOpenId(x.id)} onToggleWatch={toggleWatch} />
                ))}
              </div>
            )}
          </Card>

          <Card
            title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="donut-dot" style={{ background: UPCOMING }} />{t('opp.upcomingListTitle')}
            </span>}
            flush>
            <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
              <p className="cell-sub" style={{ margin: 0 }}>{t('opp.upcomingExplain')}</p>

              {d.announced.length > 0 && (
                <>
                  <div className="cell-title" style={{ fontSize: 12.5 }}>{t('opp.announcedHeading', { n: d.announced.length })}</div>
                  {d.announced.map((item) => (
                    <TenderCard key={item.id} compact tender={item} onOpen={(x) => setOpenId(x.id)} onToggleWatch={toggleWatch} />
                  ))}
                </>
              )}

              <div className="cell-title" style={{ fontSize: 12.5 }}>{t('opp.expectedHeading', { n: d.expected.length })}</div>
              {d.expected.length === 0 ? (
                <Empty title={t('opp.noExpected')}>{t('opp.noExpectedHint', { months })}</Empty>
              ) : (
                <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {d.expected.slice(0, 8).map((g) => (
                    <li key={`${g.department}|${g.category}`} className="opp-forecast">
                      <div className="opp-forecast-head">
                        <div style={{ minWidth: 0 }}>
                          <div className="cell-title">{g.category}</div>
                          <div className="cell-sub">{g.department}{g.state ? ` · ${g.state}` : ''}</div>
                        </div>
                        <div className="opp-forecast-when">
                          <b>{g.expectedNext.overdue ? t('opp.dueNow') : t('opp.inDays', { n: g.expectedNext.daysAway })}</b>
                          <span className="cell-sub">{formatDate(g.expectedNext.from, lang)} – {formatDate(g.expectedNext.to, lang)}</span>
                        </div>
                      </div>
                      <div className="opp-forecast-meta">
                        <Badge tone={CONFIDENCE_TONE[g.confidence]}>{t(`opp.confidence.${g.confidence}`)}</Badge>
                        <Badge tone="slate">{cadenceLabel(g.cadence)}</Badge>
                        <span className="cell-sub">{t('opp.timesInWindow', { n: g.occurrences, months })}</span>
                        {g.liveNow > 0 && <span className="cell-sub">{t('opp.openNow', { n: g.liveNow })}</span>}
                        {g.avgValue != null && <span className="cell-sub">{t('opp.typicalValue', { v: formatInr(g.avgValue) })}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>
        </div>

        {/* ---------------- How often, and at what scale ---------------- */}
        <h3 className="dash-section-heading" style={{ margin: '22px 0 10px', fontSize: 16, color: 'var(--slate-800)' }}>
          {t('opp.sectionFrequency')}
        </h3>
        <div className="grid-2">
          <ChartCard
            title={t('opp.trendChart', { months })}
            hint={peak && peak.count > 0 ? t('opp.trendHint', { month: peak.name, n: peak.count }) : t('opp.trendHintEmpty')}
            table={
              <table className="table">
                <thead><tr><Th>{t('opp.month')}</Th><Th right>{t('opp.published')}</Th><Th right>{t('opp.stillLive')}</Th><Th right>{t('opp.publishedValue')}</Th></tr></thead>
                <tbody>
                  {trend.map((m) => (
                    <tr key={m.month}>
                      <td>{m.month}</td><Td right>{formatNumber(m.count, lang)}</Td>
                      <Td right>{formatNumber(m.live, lang)}</Td><Td right>{formatInr(m.value || null, '-')}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            }>
            <BarChart data={trend} margin={{ top: 8, right: 8, left: -18, bottom: 0 }}>
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="name" tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} interval="preserveStartEnd" />
              <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
              <Tooltip cursor={{ fill: 'rgba(0,143,132,0.06)' }}
                labelFormatter={(label, items) => items?.[0]?.payload.month ?? label}
                formatter={(v, n, item) => [`${v} ${t('opp.published').toLowerCase()} · ${item.payload.live} ${t('opp.stillLive').toLowerCase()}`, t('opp.tenders')]} />
              <Bar dataKey="count" name={t('opp.tenders')} fill={TENDER} radius={[4, 4, 0, 0]} maxBarSize={26} isAnimationActive={false} />
            </BarChart>
          </ChartCard>

          <ChartCard
            title={t('opp.bandsChart')}
            hint={t('opp.bandsHint')}
            height={220}
            table={
              <table className="table">
                <thead><tr><Th>{t('opp.band.label')}</Th><Th right>{t('opp.live')}</Th></tr></thead>
                <tbody>
                  {bandBars.map((b) => <tr key={b.name}><td>{b.name}</td><Td right>{formatNumber(b.count, lang)}</Td></tr>)}
                </tbody>
              </table>
            }>
            <BarChart data={bandBars} layout="vertical" margin={{ top: 4, right: 40, left: 4, bottom: 4 }} barCategoryGap={8}>
              <CartesianGrid horizontal={false} stroke={GRID} />
              <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
              <YAxis type="category" dataKey="name" width={150} tick={{ fontSize: 11, fill: AXIS_INK }} axisLine={false} tickLine={false} />
              <Tooltip cursor={{ fill: 'rgba(0,143,132,0.06)' }} />
              <Bar dataKey="count" name={t('opp.live')} radius={[0, 4, 4, 0]} maxBarSize={20} isAnimationActive={false}>
                {bandBars.map((b) => <Cell key={b.name} fill={b.published ? TENDER : UNPUBLISHED} />)}
                <LabelList dataKey="count" position="right" style={{ fontSize: 11, fill: AXIS_INK }} />
              </Bar>
            </BarChart>
          </ChartCard>
        </div>

        {/* Recurring cycles: the evidence behind every forecast above. */}
        <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Repeat size={15} />{t('opp.recurringTitle')}</span>}>
          <p className="cell-sub" style={{ marginTop: -6, marginBottom: 12 }}>{t('opp.recurringHint', { months })}</p>
          {d.recurring.length === 0 ? <Empty title={t('opp.noRecurring')}>{t('opp.noRecurringHint')}</Empty> : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <Th>{t('opp.department')}</Th>
                    <Th>{t('opp.what')}</Th>
                    <Th right>{t('opp.times')}</Th>
                    <Th>{t('opp.cadenceLabel')}</Th>
                    <Th right>{t('opp.typicalGap')}</Th>
                    <Th right>{t('opp.lastPublished')}</Th>
                    <Th>{t('opp.nextExpected')}</Th>
                    <Th right>{t('opp.typicalValueShort')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {d.recurring.slice(0, 20).map((g) => (
                    <tr key={`${g.department}|${g.category}`}>
                      <td>
                        <div className="cell-title">{g.department}</div>
                        <div className="cell-sub">
                          <Badge tone={LEVEL_TONE[g.level]}>{t(`opp.level.${g.level}`)}</Badge>
                          {g.state ? ` ${g.state}` : ''}
                        </div>
                      </td>
                      <td>{g.category}</td>
                      <Td right>{formatNumber(g.occurrences, lang)}</Td>
                      <td>{cadenceLabel(g.cadence)}</td>
                      <Td right>{g.medianGapDays == null ? t('opp.notEnough') : t('opp.days', { n: g.medianGapDays })}</Td>
                      <Td right>{formatDate(g.lastPublished, lang)}</Td>
                      <td>
                        {g.expectedNext ? (
                          <>
                            <span style={{ color: UPCOMING, fontWeight: 600 }}>
                              {g.expectedNext.overdue ? t('opp.dueNow') : t('opp.inDays', { n: g.expectedNext.daysAway })}
                            </span>
                            <div className="cell-sub">{formatDate(g.expectedNext.from, lang)} – {formatDate(g.expectedNext.to, lang)}</div>
                          </>
                        ) : (
                          <span className="cell-sub">
                            {g.forecastStatus === 'lapsed' && g.overdueByDays != null
                              ? t('opp.overdueBy', { n: g.overdueByDays })
                              : t(`opp.forecast.${FORECAST_KEYS.has(g.forecastStatus) ? g.forecastStatus : 'no_rhythm'}`)}
                          </span>
                        )}
                      </td>
                      <Td right>{formatInr(g.avgValue, t('common.notDisclosed'))}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>

        {/* ---------------- Biggest live tenders ---------------- */}
        {d.largestLive.length > 0 && (
          <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><TrendingUp size={15} />{t('opp.largestTitle')}</span>} flush>
            <div style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
              {d.largestLive.map((item) => (
                <TenderCard key={item.id} compact tender={item} onOpen={(x) => setOpenId(x.id)} onToggleWatch={toggleWatch} />
              ))}
            </div>
          </Card>
        )}

        {/* ---------------- Quantities, only when the source published any ---------------- */}
        {d.quantities.length > 0 && (
          <Card title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><Package size={15} />{t('opp.quantityTitle')}</span>}>
            <p className="cell-sub" style={{ marginTop: -6, marginBottom: 12 }}>
              {t('opp.quantityHint', { with: d.quantityCoverage.tendersWithQuantity, total: s.matchedTotal })}
            </p>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <Th>{t('opp.item')}</Th><Th>{t('opp.unit')}</Th><Th right>{t('opp.quantity')}</Th>
                    <Th right>{t('opp.tenders')}</Th><Th right>{t('opp.avgRate')}</Th><Th right>{t('opp.lastPublished')}</Th>
                  </tr>
                </thead>
                <tbody>
                  {d.quantities.map((x) => (
                    <tr key={`${x.item}|${x.unit}`}>
                      <td title={x.item}>{shorten(x.item, 90)}</td>
                      <td>{x.unit ?? t('common.notDisclosed')}</td>
                      <Td right>{formatNumber(x.quantity, lang)}</Td>
                      <Td right>{formatNumber(x.tenders, lang)}</Td>
                      <Td right>{formatInr(x.avgRate, t('common.notDisclosed'))}</Td>
                      <Td right>{formatDate(x.lastPublished, lang)}</Td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}

        <p className="cell-sub" style={{ marginTop: 16 }}>
          {s.dataAsOf && t('opp.dataAsOf', { when: formatDateTime(s.dataAsOf, lang) })}
          {d.computedAt && ` · ${t('opp.computedAt', { when: formatDateTime(d.computedAt, lang) })}`}
        </p>
      </div>

      {openId && <TenderDrawer key={openId} tenderId={openId} onClose={() => setOpenId(null)} onWatchChange={() => data.reload()} />}
    </>
  );
}
