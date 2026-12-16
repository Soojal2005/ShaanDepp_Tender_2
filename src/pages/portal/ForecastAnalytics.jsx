import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Area, Bar, BarChart, CartesianGrid, Cell, ComposedChart, Line,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';
import {
  CalendarClock, Clock, Layers, Repeat, RotateCcw, TrendingUp,
} from 'lucide-react';
import { Badge, Card, Empty, ErrorNote, Loading } from '../../components/ui.jsx';
import { useI18n } from '../../i18n/index.jsx';
import { api } from '../../lib/api.js';
import { formatDate, formatInr, formatNumber } from '../../lib/format.js';
import { useAsync } from '../../lib/hooks.js';

const PALETTE = {
  actual: '#086C65',
  projected: '#35A28B',
  projectedFill: 'rgba(53, 162, 139, 0.15)',
  high: '#086C65',
  medium: '#F2A600',
  low: '#BCD8CB',
};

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

function ConfidenceBadge({ confidence, t }) {
  const tones = { high: 'green', medium: 'amber', low: 'gray' };
  return <Badge tone={tones[confidence] ?? 'gray'}>{t(`forecast.confidence_${confidence}`)}</Badge>;
}

function ScopeToggle({ scope, setScope, t }) {
  return (
    <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', margin: '0 0 12px' }}>
      <div role="tablist" aria-label={t('forecast.tabForecast')} style={{ display: 'inline-flex', gap: 6 }}>
        {[
          ['market', t('analytics.scopeMarket')],
          ['interest', t('analytics.scopeInterest')],
          ['renewals', t('forecast.scopeRenewals')],
        ].map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={scope === key}
            className={`btn btn-sm ${scope === key ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setScope(key)}>{label}</button>
        ))}
      </div>
      <span className="cell-sub">
        {scope === 'interest' ? t('analytics.scopeHintInterest')
          : scope === 'renewals' ? t('forecast.scopeRenewalsHint')
          : t('analytics.scopeHintMarket')}
      </span>
    </div>
  );
}

function RenewalLeadsView({ t, lang }) {
  const data = useAsync(() => api.get('/reports/analytics/renewals'), []);
  const d = data.data;

  if (data.loading && !d) return <Loading label={t('common.loading')} />;
  if (data.error) return <ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} />;
  if (!d?.leads?.length) return <Card><Empty title={t('forecast.renewalsEmpty')} /></Card>;

  const k = d.kpi || {};
  return (
    <>
      <div className="kpi-cards-grid">
        <Kpi icon={RotateCcw} tone="blue" value={formatNumber(k.totalLeads, lang)}
          label={t('forecast.renewalKpiTotal')} />
        <Kpi icon={Clock} tone="amber" value={formatNumber(k.expiringNext30d, lang)}
          label={t('forecast.renewalKpi30d')} />
        <Kpi icon={CalendarClock} tone="green" value={formatNumber(k.expiringNext60d, lang)}
          label={t('forecast.renewalKpi60d')} />
        <Kpi icon={Layers} tone="purple" value={formatInr(k.totalValue, '-')}
          label={t('forecast.renewalKpiValue')} />
      </div>

      <Card title={t('forecast.renewalLeadsTitle')} flush>
        <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('forecast.renewalLeadsSub')}</p>
        <div className="table-wrap"><table className="table">
          <thead><tr>
            <th>{t('forecast.colDept')}</th>
            <th>{t('results.title')}</th>
            <th>{t('forecast.colWinner')}</th>
            <th className="num">{t('forecast.colAwardValue')}</th>
            <th>{t('forecast.colExpiry')}</th>
            <th>{t('forecast.colConfidence')}</th>
          </tr></thead>
          <tbody>{d.leads.map((lead) => (
            <tr key={lead.id}>
              <td className="cell-title" style={{ maxWidth: 200 }}>{lead.department || '-'}</td>
              <td className="cell-title" style={{ maxWidth: 300 }}>{lead.title}</td>
              <td>{lead.winnerName || '-'}</td>
              <td className="num">{lead.awardedValue ? formatInr(lead.awardedValue) : '-'}</td>
              <td style={{ whiteSpace: 'nowrap' }}>
                {lead.isOverdue
                  ? <Badge tone="red">{t('forecast.expired')}</Badge>
                  : lead.daysUntilExpiry <= 30
                    ? <Badge tone="amber">{t('forecast.daysAway', { n: lead.daysUntilExpiry })}</Badge>
                    : formatDate(lead.expiryDate, lang)}
              </td>
              <td><ConfidenceBadge confidence={lead.confidence} t={t} /></td>
            </tr>
          ))}</tbody>
        </table></div>
      </Card>

      {d.topDepartments?.length > 0 && (
        <Card title={t('forecast.renewalDeptTitle')} flush>
          <div className="table-wrap"><table className="table">
            <thead><tr>
              <th>{t('forecast.colDept')}</th>
              <th className="num">{t('forecast.colExpiring')}</th>
            </tr></thead>
            <tbody>{d.topDepartments.map((dept) => (
              <tr key={dept.department}>
                <td className="cell-title">{dept.department}</td>
                <td className="num">{dept.count}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      )}
    </>
  );
}

function TimelineChart({ data, t }) {
  if (!data?.length) return <Empty title={t('forecast.empty')} />;

  return (
    <div className="chart-box" style={{ height: 320 }} role="img" aria-label={t('forecast.timelineTitle')}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={data} margin={{ top: 8, right: 8, left: -8, bottom: 0 }}>
          <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#dce7e1" />
          <XAxis dataKey="month" tick={{ fontSize: 10 }} axisLine={false} tickLine={false} />
          <YAxis tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
          <Tooltip
            formatter={(v, name) => [formatNumber(v), name]}
            labelFormatter={(l) => l}
            cursor={{ fill: '#eef5f1' }}
          />
          <Bar dataKey="count" name={t('forecast.actual')} radius={[3, 3, 0, 0]}>
            {data.map((d, i) => (
              <Cell key={i} fill={d.type === 'projected' ? PALETTE.projected : PALETTE.actual}
                fillOpacity={d.type === 'projected' ? 0.6 : 1}
                stroke={d.type === 'projected' ? PALETTE.projected : 'none'}
                strokeDasharray={d.type === 'projected' ? '4 2' : 'none'} />
            ))}
          </Bar>
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  );
}

function CadenceChart({ data, t }) {
  if (!data?.length) return null;
  const rows = data.map((d) => ({
    name: t(`forecast.cadence_${d.cadence}`),
    count: d.count,
  }));
  return (
    <div className="chart-box" style={{ height: 40 + rows.length * 30 }} role="img" aria-label={t('forecast.cadenceTitle')}>
      <ResponsiveContainer width="100%" height="100%">
        <BarChart data={rows} layout="vertical" margin={{ left: 12, right: 20, top: 4, bottom: 4 }}>
          <XAxis type="number" tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
          <YAxis type="category" dataKey="name" width={120} tick={{ fontSize: 11 }} axisLine={false} tickLine={false} />
          <Tooltip formatter={(v) => formatNumber(v)} cursor={{ fill: '#eef5f1' }} />
          <Bar dataKey="count" radius={[0, 3, 3, 0]}>
            {rows.map((_, i) => <Cell key={i} fill={PALETTE.actual} />)}
          </Bar>
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

export default function ForecastAnalytics() {
  const { t, lang } = useI18n();
  const [scope, setScope] = useState('market');
  const data = useAsync(
    () => scope === 'renewals' ? null : api.get(`/reports/analytics/forecast${scope === 'interest' ? '?scope=interest' : ''}`),
    [scope],
  );
  const d = data.data;
  const toggle = <ScopeToggle scope={scope} setScope={setScope} t={t} />;

  if (scope === 'renewals') return <>{toggle}<RenewalLeadsView t={t} lang={lang} /></>;

  if (data.loading && !d) return <>{toggle}<Loading label={t('common.loading')} /></>;
  if (data.error) return <>{toggle}<ErrorNote error={data.error} onRetry={data.reload} retryLabel={t('common.retry')} /></>;
  if (!d) return toggle;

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
  const noData = !k || (k.recurringCycles === 0 && k.totalExpected === 0);

  if (noData) {
    return (
      <>
        {toggle}
        <Card><Empty title={t('forecast.empty')} /></Card>
      </>
    );
  }

  return (
    <>
      {toggle}

      {/* Headline KPIs */}
      <div className="kpi-cards-grid">
        <Kpi icon={Repeat} tone="blue" value={formatNumber(k.recurringCycles, lang)}
          label={t('forecast.kpiCycles')} note={t('forecast.kpiCyclesNote', { n: formatNumber(k.currentlyActive, lang) })} />
        <Kpi icon={TrendingUp} tone="green" value={formatNumber(k.predictedNext90d, lang)}
          label={t('forecast.kpiPredicted')} note={t('forecast.kpiPredictedNote')} />
        <Kpi icon={Layers} tone="purple" value={formatInr(k.predictedValue90d, '-')}
          label={t('forecast.kpiValue')} note={t('forecast.kpiValueNote')} />
        <Kpi icon={CalendarClock} tone="amber" value={formatNumber(k.totalExpected, lang)}
          label={t('forecast.kpiExpected')} note={t('forecast.kpiExpectedNote')} />
      </div>

      {/* Procurement timeline: actual + projected */}
      <Card title={t('forecast.timelineTitle')}>
        <p className="cell-sub" style={{ marginTop: -4, marginBottom: 10 }}>{t('forecast.timelineSub')}</p>
        <TimelineChart data={d.timeline} t={t} />
      </Card>

      {/* Upcoming predicted tenders table */}
      {d.expected?.length > 0 && (
        <Card title={t('forecast.expectedTitle')} flush>
          <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('forecast.expectedSub')}</p>
          <div className="table-wrap"><table className="table">
            <thead><tr>
              <th>{t('forecast.colDept')}</th>
              <th>{t('forecast.colCategory')}</th>
              <th>{t('forecast.colCadence')}</th>
              <th>{t('forecast.colLast')}</th>
              <th>{t('forecast.colExpected')}</th>
              <th>{t('forecast.colConfidence')}</th>
              <th className="num">{t('forecast.colAvgValue')}</th>
            </tr></thead>
            <tbody>{d.expected.slice(0, 20).map((g, i) => (
              <tr key={i}>
                <td className="cell-title" style={{ maxWidth: 220 }}>{g.department}</td>
                <td>{g.category}</td>
                <td>{t(`forecast.cadence_${g.cadence}`)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{formatDate(g.lastPublished, lang)}</td>
                <td style={{ whiteSpace: 'nowrap' }}>
                  {g.liveNow > 0
                    ? <Badge tone="green">{t('forecast.liveNow')}</Badge>
                    : g.expectedNext?.overdue
                      ? <Badge tone="amber">{t('forecast.overdue')}</Badge>
                      : t('forecast.daysAway', { n: g.expectedNext?.daysAway ?? '?' })}
                </td>
                <td><ConfidenceBadge confidence={g.confidence} t={t} /></td>
                <td className="num">{g.avgValue ? formatInr(g.avgValue) : '-'}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      )}

      <div className="grid-2">
        {/* Cadence breakdown chart */}
        {d.cadenceBreakdown?.length > 0 && (
          <Card title={t('forecast.cadenceTitle')}>
            <p className="cell-sub" style={{ marginTop: -4, marginBottom: 6 }}>{t('forecast.cadenceSub')}</p>
            <CadenceChart data={d.cadenceBreakdown} t={t} />
          </Card>
        )}

        {/* Trending categories */}
        {d.topCategories?.length > 0 && (
          <Card title={t('forecast.catTitle')} flush>
            <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('forecast.catSub')}</p>
            <div className="table-wrap"><table className="table">
              <thead><tr>
                <th>{t('forecast.colCategory')}</th>
                <th className="num">{t('forecast.colTotal')}</th>
                <th className="num">{t('forecast.colRecent')}</th>
                <th className="num">{t('forecast.colValue')}</th>
              </tr></thead>
              <tbody>{d.topCategories.map((c) => (
                <tr key={c.category}>
                  <td className="cell-title">{c.category}</td>
                  <td className="num">{formatNumber(c.total, lang)}</td>
                  <td className="num">{formatNumber(c.recent3m, lang)}</td>
                  <td className="num">{c.totalValue ? formatInr(c.totalValue) : '-'}</td>
                </tr>
              ))}</tbody>
            </table></div>
          </Card>
        )}
      </div>

      {/* Top recurring buyers */}
      {d.topDepartments?.length > 0 && (
        <Card title={t('forecast.deptTitle')} flush>
          <p className="cell-sub" style={{ padding: '2px 20px 0' }}>{t('forecast.deptSub')}</p>
          <div className="table-wrap"><table className="table">
            <thead><tr>
              <th>{t('forecast.colDept')}</th>
              <th className="num">{t('forecast.colTenders')}</th>
              <th className="num">{t('forecast.colCategories')}</th>
              <th className="num">{t('forecast.colValue')}</th>
              <th>{t('forecast.colLast')}</th>
            </tr></thead>
            <tbody>{d.topDepartments.map((dept) => (
              <tr key={dept.department}>
                <td className="cell-title" style={{ maxWidth: 300 }}>{dept.department}</td>
                <td className="num">{formatNumber(dept.totalTenders, lang)}</td>
                <td className="num">{dept.categories}</td>
                <td className="num">{dept.totalValue ? formatInr(dept.totalValue) : '-'}</td>
                <td style={{ whiteSpace: 'nowrap' }}>{formatDate(dept.lastPublished, lang)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        </Card>
      )}
    </>
  );
}
