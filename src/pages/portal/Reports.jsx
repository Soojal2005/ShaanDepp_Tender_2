import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  Bar, BarChart, CartesianGrid, Cell, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import {
  Building2, CalendarClock, Download, FileSpreadsheet, FileText, Landmark, Layers, TrendingUp, Trophy,
} from 'lucide-react';
import { can, useAuth } from '../../auth/AuthContext.jsx';
import BundleView from '../../components/report/BundleView.jsx';
import ForecastAnalytics from './ForecastAnalytics.jsx';
import { Badge, Card, Empty, ErrorNote, Loading, PageHeader } from '../../components/ui.jsx';
import { useI18n } from '../../i18n/index.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatInr, formatNumber } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

const STAFF_ROLES = new Set(['platform_admin']);
const PALETTE = ['#08726B', '#35A28B', '#71BD9D', '#A3D3B0', '#5F9E85', '#C5DCD0', '#2F8F7E', '#9CCBB4'];

/** Rupee axis/tooltip in crore, compact. */
const crore = (v) => (v >= 1e7 ? `${(v / 1e7).toFixed(v >= 1e8 ? 0 : 1)} Cr` : v >= 1e5 ? `${(v / 1e5).toFixed(0)} L` : `${v}`);

function Kpi({ icon: Icon, tone = 'blue', value, label, note }) {
  return (
    <div className="kpi-metric-card">
      <div className="kpi-card-left">
        <div className={`kpi-icon-square ${tone}`}><Icon size={22} /></div>
        <div className="kpi-numbers-wrap">
          <div className="kpi-big-value tabular-nums">{value}</div>
          <div className="kpi-label-text">{label}</div>
          {note && <div className="kpi-delta-positive" style={{ color: 'var(--slate-500)' }}>{note}</div>}
        </div>
      </div>
    </div>
  );
}

function HBar({ rows, labelKey = 'label', valueKey = 'count', fmt, color = '#086C65', aria }) {
  const data = rows.slice(0, 10);
  return (
    <div className="chart-box" style={{ height: 40 + data.length * 30 }} role="img" aria-label={aria}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={data} layout="vertical" margin={{ left: 12, right: 20, top: 4, bottom: 4 }}>
          <XAxis type="number" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={fmt} />
          <YAxis type="category" dataKey={labelKey} width={160} tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
          <Tooltip formatter={(v) => (fmt ? fmt(v) : formatNumber(v))} cursor={{ fill: '#eef5f1' }} />
          <Bar dataKey={valueKey} radius={[0, 3, 3, 0]}>
            {data.map((_, i) => <Cell key={i} fill={color} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Whole-market vs. in-my-interest selector, shown above the analytics body. */
function ScopeToggle({ scope, setScope, t }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', margin: '0 0 12px' }}>
      <div role="tablist" aria-label={t('reports.tabAnalytics')} style={{ display: 'inline-flex', gap: 6 }}>
        {[['market', t('analytics.scopeMarket')], ['interest', t('analytics.scopeInterest')]].map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={scope === key}
            className={`btn btn-sm ${scope === key ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setScope(key)}>{label}</button>
        ))}
      </div>
      <span className="cell-sub">{scope === 'interest' ? t('analytics.scopeHintInterest') : t('analytics.scopeHintMarket')}</span>
    </div>
  );
}

function MarketAnalytics() {
  const { t, lang } = useI18n();
  const [scope, setScope] = useState('market');
  const data = useAsync(() => api.get(`/reports/analytics${scope === 'interest' ? '?scope=interest' : ''}`), [scope]);
  const d = data.data;
  const toggle = <ScopeToggle scope={scope} setScope={setScope} t={t} />;

  if (data.loading && !d) return <>{toggle}<Loading label={t('common.loading')} /></>;
  if (data.error) return <>{toggle}<ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} /></>;
  if (!d) return toggle;

  // Interest scope, but this subscriber has told us nothing to narrow by yet.
  if (scope === 'interest' && d.hasInterest === false) {
    return (
      <>
        {toggle}
        <Card>
          <Empty title={t('analytics.noInterestTitle')}>
            <p style={{ margin: '0 0 12px' }}>{t('analytics.noInterestHint')}</p>
            <Link className="btn btn-primary btn-sm" to="/app/alerts">{t('analytics.setAlerts')}</Link>
          </Empty>
        </Card>
      </>
    );
  }

  const k = d.kpi;
  const bands = [
    ['under10L', d.valueBands.under10L], ['l10to1cr', d.valueBands.l10to1cr],
    ['cr1to10cr', d.valueBands.cr1to10cr], ['over10cr', d.valueBands.over10cr],
    ['undisclosed', d.valueBands.undisclosed],
  ].map(([key, count]) => ({ name: t(`analytics.band_${key}`), count, key }));

  // One line describing what an interest-scoped view is based on.
  let basis = null;
  if (scope === 'interest' && d.interest) {
    const nk = d.interest.keywords?.length ?? 0;
    const ns = d.interest.stateIds?.length ?? 0;
    const kw = t('analytics.interestKeywordsN', { n: nk });
    const st = ns ? t('analytics.interestStatesN', { n: ns }) : t('analytics.interestAllStates');
    basis = nk && ns ? t('analytics.interestBasis', { keywords: kw, states: st })
      : nk ? t('analytics.interestBasisKeywordsOnly', { keywords: kw })
        : t('analytics.interestBasisStatesOnly', { states: st });
  }

  return (
    <>
      {toggle}
      {basis && <p className="note note-info" style={{ margin: '0 0 12px' }}>{basis}</p>}
      {k.dataAsOf && <p className="cell-sub" style={{ margin: '0 0 12px' }}>{t('analytics.dataAsOf', { date: formatDate(k.dataAsOf, lang) })}</p>}

      {/* Headline KPIs */}
      <div className="kpi-cards-grid">
        <Kpi icon={Landmark} tone="blue" value={formatNumber(k.total, lang)} label={t('analytics.kpiTotal')} note={t('analytics.kpiSourcesNote', { n: formatNumber(k.sources, lang) })} />
        <Kpi icon={FileText} tone="green" value={formatNumber(k.open, lang)} label={t('analytics.kpiOpen')} note={t('analytics.kpiClosingNote', { n: formatNumber(k.closingSoon, lang) })} />
        <Kpi icon={Trophy} tone="purple" value={formatInr(k.openValue, '-')} label={t('analytics.kpiOpenValue')} note={t('analytics.valueDisclosed', { pct: k.valueDisclosedPct ?? 0 })} />
        <Kpi icon={CalendarClock} tone="amber" value={formatNumber(k.new30d, lang)} label={t('analytics.kpiNew')} note={t('analytics.kpiReach', { states: k.statesCovered, depts: formatNumber(k.departmentsCovered, lang) })} />
      </div>

      <div className="grid-2">
        <Card title={t('analytics.trendTitle')}>
          <p className="cell-sub" style={{ marginTop: -4, marginBottom: 10 }}>{t('analytics.trendSub')}</p>
          {d.trend.length === 0 ? <Empty title={t('analytics.empty')} /> : (
            <div className="chart-box" role="img" aria-label={t('analytics.trendTitle')}>
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={d.trend} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#dce7e1" />
                  <XAxis dataKey="month" tick={{ fontSize: 10 }} axisLine={false} tickLine={false} />
                  <YAxis yAxisId="n" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                  <YAxis yAxisId="v" orientation="right" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} tickFormatter={crore} />
                  <Tooltip formatter={(v, name) => (name === t('analytics.value') ? `₹ ${crore(v)}` : formatNumber(v))} />
                  <Bar yAxisId="n" dataKey="count" name={t('analytics.count')} fill="#4BA996" radius={[3, 3, 0, 0]} />
                  <Line yAxisId="v" type="monotone" dataKey="value" name={t('analytics.value')} stroke="#0B2545" strokeWidth={2} dot={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </Card>

        <Card title={t('analytics.bandsTitle')}>
          <p className="cell-sub" style={{ marginTop: -4, marginBottom: 10 }}>{t('analytics.bandsSub')}</p>
          <div className="chart-box" style={{ height: 210 }} role="img" aria-label={t('analytics.bandsTitle')}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={bands} layout="vertical" margin={{ left: 30, right: 20 }}>
                <XAxis type="number" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
                <Tooltip formatter={(v) => formatNumber(v)} cursor={{ fill: '#eef5f1' }} />
                <Bar dataKey="count" radius={[0, 3, 3, 0]}>
                  {bands.map((b, i) => <Cell key={i} fill={b.key === 'undisclosed' ? '#BCD8CB' : '#086C65'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
      </div>

      <div className="grid-2">
        <Card title={t('analytics.deptTitle')} flush>
          <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('analytics.deptSub')}</p>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>{t('analytics.colDept')}</th><th className="num">{t('analytics.colCount')}</th><th className="num">{t('analytics.colOpen')}</th><th className="num">{t('analytics.colValue')}</th></tr></thead>
            <tbody>{d.topDepartments.map((x) => (
              <tr key={x.label}><td className="cell-title">{x.label}</td><td className="num">{formatNumber(x.count, lang)}</td><td className="num">{formatNumber(x.open, lang)}</td><td className="num">{x.value ? formatInr(x.value) : '-'}</td></tr>
            ))}</tbody>
          </table></div>
        </Card>

        <Card title={t('analytics.statesTitle')}>
          <p className="cell-sub" style={{ marginTop: -4, marginBottom: 6 }}>{t('analytics.statesSub')}</p>
          {d.topStates.length === 0 ? <Empty title={t('analytics.empty')} /> : <HBar rows={d.topStates} aria={t('analytics.statesTitle')} />}
        </Card>
      </div>

      <div className="grid-2">
        <Card title={t('analytics.categoriesTitle')}>
          <p className="cell-sub" style={{ marginTop: -4, marginBottom: 6 }}>{t('analytics.categoriesSub')}</p>
          {d.categories.length === 0 ? <Empty title={t('analytics.empty')} /> : <HBar rows={d.categories} color="#35A28B" aria={t('analytics.categoriesTitle')} />}
        </Card>

        <Card title={t('analytics.sourcesTitle')} flush>
          <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('analytics.sourcesSub')}</p>
          <div className="table-wrap"><table className="table">
            <thead><tr><th>{t('analytics.colSource')}</th><th className="num">{t('analytics.colCount')}</th><th className="num">{t('analytics.colOpen')}</th></tr></thead>
            <tbody>{d.sources.map((x) => (
              <tr key={x.id}><td className="cell-title">{x.label}</td><td className="num">{formatNumber(x.count, lang)}</td><td className="num">{formatNumber(x.open, lang)}</td></tr>
            ))}</tbody>
          </table></div>
        </Card>
      </div>

      <Card title={t('analytics.oppsTitle')} flush>
        <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('analytics.oppsSub')}</p>
        {d.closingHighValue.length === 0 ? <Empty title={t('analytics.empty')} /> : (
          <div className="table-wrap"><table className="table">
            <thead><tr><th>{t('analytics.colTender')}</th><th className="num">{t('analytics.colEstimate')}</th><th>{t('analytics.colCloses')}</th><th /></tr></thead>
            <tbody>{d.closingHighValue.map((o) => (
              <tr key={o.id}>
                <td style={{ maxWidth: 360 }}><div className="cell-title">{o.title}</div><div className="cell-sub">{[o.department, o.state].filter(Boolean).join(' · ')}</div></td>
                <td className="num">{formatInr(o.estimatedValue)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{formatDate(o.deadline, lang)}</td>
                <td><Link className="btn btn-outline btn-sm" to={`/app/search?q=${encodeURIComponent(o.tenderNo || o.title)}`}>{t('analytics.viewTender')}</Link></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </Card>

      {/* Results (awards) summary */}
      <Card title={t('analytics.resultsTitle')} flush actions={<Link className="btn btn-sm btn-outline" to="/app/results"><Trophy size={13} />{t('analytics.openResults')}</Link>}>
        <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('analytics.resultsSub')}</p>
        {d.results.total === 0 ? (
          <Empty title={t('analytics.resEmpty')}>{t('analytics.resEmptyHint')}</Empty>
        ) : (
          <div style={{ padding: '12px 20px 20px' }}>
            <div className="kpi-cards-grid" style={{ marginBottom: 16, gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }}>
              <Kpi icon={Trophy} tone="green" value={formatNumber(d.results.total, lang)} label={t('analytics.resTotal')} />
              <Kpi icon={Landmark} tone="blue" value={formatInr(d.results.totalAwarded, '-')} label={t('analytics.resAwarded')} />
              <Kpi icon={Layers} tone="amber" value={d.results.medianSpreadPct === null ? '-' : `${d.results.medianSpreadPct > 0 ? '+' : ''}${d.results.medianSpreadPct}%`} label={t('analytics.resSavings')} />
            </div>
            {d.results.topWinners.length > 0 && (
              <div className="table-wrap"><table className="table">
                <thead><tr><th>{t('analytics.colFirm')}</th><th className="num">{t('analytics.colWins')}</th><th className="num">{t('analytics.colWon')}</th></tr></thead>
                <tbody>{d.results.topWinners.map((w) => (
                  <tr key={w.name}><td className="cell-title">{w.name}</td><td className="num">{w.wins}</td><td className="num">{w.wonValue ? formatInr(w.wonValue) : '-'}</td></tr>
                ))}</tbody>
              </table></div>
            )}
          </div>
        )}
      </Card>

      {/* GeM award activity — a login-free market signal: counts of awarded GeM
          bids by category. On GeM the winner and value are not public, so this
          shows counts only. Rendered only when the snapshot has been computed. */}
      {d.gemAwardActivity && (
        <Card title={t('analytics.gemTitle')} flush actions={<Badge tone="green">GeM</Badge>}>
          <p className="cell-sub" style={{ padding: '2px 20px 0' }}>
            {t('analytics.gemSub', { days: d.gemAwardActivity.recentDays, date: formatDate(d.gemAwardActivity.fetchedAt, lang) })}
          </p>
          {d.gemAwardActivity.categories.length === 0 ? (
            <Empty title={t('analytics.gemEmpty')} />
          ) : (
            <div style={{ padding: '10px 20px 20px' }}>
              <p className="note note-info" style={{ margin: '0 0 12px' }}>
                {t('analytics.gemOverall', {
                  recent: formatNumber(d.gemAwardActivity.recentAwarded ?? 0, lang),
                  total: formatNumber(d.gemAwardActivity.awardedTotal ?? 0, lang),
                  days: d.gemAwardActivity.recentDays,
                })}
              </p>
              <div className="table-wrap"><table className="table">
                <thead><tr>
                  <th>{t('analytics.gemColCategory')}</th>
                  <th className="num">{t('analytics.gemColRecent')}</th>
                  <th className="num">{t('analytics.gemColAllTime')}</th>
                </tr></thead>
                <tbody>{d.gemAwardActivity.categories.slice(0, 12).map((cat) => (
                  <tr key={cat.key}>
                    <td className="cell-title">{cat.label}</td>
                    <td className="num">{cat.awardedRecent == null ? '-' : formatNumber(cat.awardedRecent, lang)}</td>
                    <td className="num">{cat.awardedTotal == null ? '-' : formatNumber(cat.awardedTotal, lang)}</td>
                  </tr>
                ))}</tbody>
              </table></div>
            </div>
          )}
        </Card>
      )}
    </>
  );
}

function ReportLocker() {
  const { t, lang } = useI18n();
  const { user } = useAuth();
  const data = useAsync(async () => (await api.get('/reports/bundles')).bundles, []);
  return (
    <>
      {STAFF_ROLES.has(user.role) && <div className="note note-info">{t('reports.staffNote')} {can(user, 'reports:release') && <Link to="/app/admin/reports">{t('nav.weeklyReports')}</Link>}</div>}
      {data.loading && !data.data && <Loading label={t('common.loading')} />}
      <ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} />
      {data.data?.length === 0 && !STAFF_ROLES.has(user.role) && <Card><Empty title={t('reports.lockerEmpty')}>{t('reports.lockerEmptyHint')}</Empty></Card>}
      {data.data?.length > 0 && (
        <div className="report-list">
          {data.data.map((b) => (
            <Card key={b.id} className="report-row">
              <div className="report-row-inner" style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'space-between' }}>
                <div>
                  <div className="cell-title">{b.title}</div>
                  <div className="cell-sub">{t('reports.released', { date: formatDate(b.releasedAt, lang) })}</div>
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <Link className="btn btn-primary btn-sm" to={`/app/reports/${b.id}`}>{t('reports.open')}</Link>
                  <a className="btn btn-outline btn-sm" href={api.url(`/reports/bundles/${b.id}/pdf`)} download><FileText size={13} />{t('reports.pdf')}</a>
                  <a className="btn btn-outline btn-sm" href={api.url(`/reports/bundles/${b.id}/xlsx`)} download><FileSpreadsheet size={13} />{t('reports.xlsx')}</a>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </>
  );
}

export function Reports() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const rawTab = params.get('tab');
  const tab = rawTab === 'reports' ? 'reports' : rawTab === 'forecast' ? 'forecast' : 'analytics';
  const crumbs = [{ label: t('nav.home'), to: '/app' }, { label: t('nav.reports') }];
  const tabs = [
    ['analytics', t('reports.tabAnalytics'), Building2],
    ['forecast', t('forecast.tabForecast'), TrendingUp],
    ['reports', t('reports.tabReports'), FileText],
  ];
  return (
    <>
      <PageHeader title={t('reports.title')} subtitle={t('reports.subtitle')} crumbs={crumbs} />
      <div className="tabs" role="tablist">
        {tabs.map(([key, label, Icon]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={`tab ${tab === key ? 'active' : ''}`}
            onClick={() => setParams((p) => { const n = new URLSearchParams(p); n.set('tab', key); return n; }, { replace: true })}>
            <Icon size={14} style={{ marginRight: 6, verticalAlign: '-2px' }} />{label}
          </button>
        ))}
      </div>
      {tab === 'analytics' ? <MarketAnalytics /> : tab === 'forecast' ? <ForecastAnalytics /> : <ReportLocker />}
    </>
  );
}

export function ReportDetail() {
  const { t } = useI18n();
  const { bundleId } = useParams();
  const data = useAsync(async () => (await api.get(`/reports/bundles/${bundleId}`)).bundle, [bundleId]);
  const b = data.data;
  const crumbs = [{ label: t('nav.home'), to: '/app' }, { label: t('nav.reports'), to: '/app/reports' }, { label: b?.title ?? '...' }];
  return (
    <>
      <PageHeader title={b?.title ?? t('reports.title')} subtitle={t('reports.downloadBoth')} crumbs={crumbs}
        actions={b && (
          <>
            <a className="btn btn-outline" href={api.url(`/reports/bundles/${b.id}/pdf`)} download><Download size={14} />{t('reports.pdf')}</a>
            <a className="btn btn-outline" href={api.url(`/reports/bundles/${b.id}/xlsx`)} download><Download size={14} />{t('reports.xlsx')}</a>
          </>
        )} />
      {data.loading && !b && <Loading label={t('common.loading')} />}
      <ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} />
      {b && <BundleView snapshot={b.snapshot} />}
      <p><Link className="btn btn-outline btn-sm" to="/app/reports">{t('reports.back')}</Link></p>
    </>
  );
}

export default Reports;
