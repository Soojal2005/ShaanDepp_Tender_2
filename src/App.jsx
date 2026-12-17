import { Suspense, lazy } from 'react';
import { Navigate, Route, Routes } from 'react-router-dom';
import { RequireAnyPermission, RequireAuth, RequirePermission } from './auth/guards.jsx';
import { Loading } from './components/ui.jsx';
import AuthLayout from './layouts/AuthLayout.jsx';
import PortalLayout from './layouts/PortalLayout.jsx';
import PublicLayout from './layouts/PublicLayout.jsx';
import NotFound from './pages/NotFound.jsx';
import ForgotPassword from './pages/auth/ForgotPassword.jsx';
import Login from './pages/auth/Login.jsx';
import ResetPassword from './pages/auth/ResetPassword.jsx';
import Help from './pages/portal/Help.jsx';
import Profile from './pages/portal/Profile.jsx';

// Heavier screens (charts, tables, admin) load on demand so the sign-in page stays light.
const Dashboard = lazy(() => import('./pages/portal/Dashboard.jsx'));
const Search = lazy(() => import('./pages/portal/Search.jsx'));
const Watchlist = lazy(() => import('./pages/portal/Watchlist.jsx'));
const Opportunities = lazy(() => import('./pages/portal/Opportunities.jsx'));
const Subscriptions = lazy(() => import('./pages/portal/Subscriptions.jsx'));
const BuildDocument = lazy(() => import('./pages/portal/BuildDocument.jsx'));
const AdminSubscriptions = lazy(() => import('./pages/admin/Subscriptions.jsx'));
const DocumentRequests = lazy(() => import('./pages/admin/DocumentRequests.jsx'));
const Organizations = lazy(() => import('./pages/admin/Organizations.jsx'));
const OrganizationDetail = lazy(() => import('./pages/admin/OrganizationDetail.jsx'));
const Plans = lazy(() => import('./pages/admin/Plans.jsx'));
const Masters = lazy(() => import('./pages/admin/Masters.jsx'));
const Ingestion = lazy(() => import('./pages/admin/Ingestion.jsx'));
const MailQueue = lazy(() => import('./pages/admin/MailQueue.jsx'));
const Jobs = lazy(() => import('./pages/admin/Jobs.jsx'));
const Alerts = lazy(() => import('./pages/portal/Alerts.jsx'));
const Enquiries = lazy(() => import('./pages/admin/Enquiries.jsx'));
const AuditLog = lazy(() => import('./pages/admin/AuditLog.jsx'));
const Desk = lazy(() => import('./pages/portal/Desk.jsx'));
const CaseDetail = lazy(() => import('./pages/portal/CaseDetail.jsx'));
const Results = lazy(() => import('./pages/portal/Results.jsx'));
const Reports = lazy(() => import('./pages/portal/Reports.jsx'));
const ReportDetail = lazy(() => import('./pages/portal/Reports.jsx').then((m) => ({ default: m.ReportDetail })));
const Home = lazy(() => import('./pages/public/Home.jsx'));
const ServicesIndex = lazy(() => import('./pages/public/Services.jsx').then((m) => ({ default: m.ServicesIndex })));
const GroupPage = lazy(() => import('./pages/public/Services.jsx').then((m) => ({ default: m.GroupPage })));
const ServicePage = lazy(() => import('./pages/public/Services.jsx').then((m) => ({ default: m.ServicePage })));
const About = lazy(() => import('./pages/public/Info.jsx').then((m) => ({ default: m.About })));
const Contact = lazy(() => import('./pages/public/Info.jsx').then((m) => ({ default: m.Contact })));
const RequestAccess = lazy(() => import('./pages/public/Info.jsx').then((m) => ({ default: m.RequestAccess })));
const GetStarted = lazy(() => import('./pages/public/Info.jsx').then((m) => ({ default: m.GetStarted })));
const Privacy = lazy(() => import('./pages/public/Legal.jsx').then((m) => ({ default: m.Privacy })));
const Terms = lazy(() => import('./pages/public/Legal.jsx').then((m) => ({ default: m.Terms })));
const Disclaimer = lazy(() => import('./pages/public/Legal.jsx').then((m) => ({ default: m.Disclaimer })));
const SiteNotFound = lazy(() => import('./pages/public/Info.jsx').then((m) => ({ default: m.SiteNotFound })));
const WeeklyReports = lazy(() => import('./pages/admin/WeeklyReports.jsx'));
const AdminUsers = lazy(() => import('./pages/admin/Users.jsx'));
const UserActivity = lazy(() => import('./pages/admin/UserActivity.jsx'));

export default function App() {
  return (
    <Suspense fallback={<div style={{ padding: 60 }}><Loading /></div>}>
      <Routes>
        <Route element={<AuthLayout />}>
          <Route path="/login" element={<Login />} />
          <Route path="/forgot-password" element={<ForgotPassword />} />
          <Route path="/reset-password" element={<ResetPassword />} />
        </Route>

        <Route path="/app" element={<RequireAuth><PortalLayout /></RequireAuth>}>
          <Route index element={<Navigate to="dashboard" replace />} />
          <Route path="dashboard" element={<Dashboard />} />
          <Route path="search" element={<Search />} />
          <Route path="watchlist" element={<Watchlist />} />
          <Route path="opportunities" element={<Opportunities />} />
          <Route path="alerts" element={<Alerts />} />
          <Route path="desk" element={<Desk />} />
          <Route path="desk/:caseId" element={<CaseDetail />} />
          <Route path="results" element={<Results />} />
          <Route path="reports" element={<Reports />} />
          <Route path="reports/:bundleId" element={<ReportDetail />} />
          <Route path="subscriptions" element={<Subscriptions />} />
          <Route path="documents" element={<BuildDocument />} />
          <Route path="profile" element={<Profile />} />
          <Route path="help" element={<Help />} />

          <Route path="admin">
            <Route element={<RequirePermission permission="orgs:manage" />}>
              <Route path="organizations" element={<Organizations />} />
              <Route path="organizations/:orgId" element={<OrganizationDetail />} />
            </Route>
            <Route element={<RequirePermission permission="users:manage" />}>
              <Route path="users" element={<AdminUsers />} />
              <Route path="users/:userId" element={<UserActivity />} />
            </Route>
            <Route element={<RequirePermission permission="plans:manage" />}>
              <Route path="plans" element={<Plans />} />
            </Route>
            <Route element={<RequirePermission permission="subscriptions:manage" />}>
              <Route path="subscriptions" element={<AdminSubscriptions />} />
            </Route>
            <Route element={<RequirePermission permission="documents:manage" />}>
              <Route path="documents" element={<DocumentRequests />} />
            </Route>
            <Route element={<RequirePermission permission="masters:manage" />}>
              <Route path="masters" element={<Masters />} />
            </Route>
            <Route element={<RequirePermission permission="ingestion:manage" />}>
              <Route path="ingestion" element={<Ingestion />} />
            </Route>
            <Route element={<RequirePermission permission="queue:manage" />}>
              <Route path="mail" element={<MailQueue />} />
            </Route>
            <Route element={<RequirePermission permission="jobs:manage" />}>
              <Route path="jobs" element={<Jobs />} />
            </Route>
            <Route element={<RequireAnyPermission permissions={['enquiries:view']} />}>
              <Route path="enquiries" element={<Enquiries key="general" />} />
              <Route path="access-requests" element={<Enquiries key="access_request" kind="access_request" />} />
            </Route>
            <Route element={<RequirePermission permission="reports:release" />}>
              <Route path="reports" element={<WeeklyReports />} />
            </Route>
            <Route element={<RequirePermission permission="audit:view" />}>
              <Route path="audit" element={<AuditLog />} />
            </Route>
          </Route>
          <Route path="*" element={<NotFound />} />
        </Route>

        {/* The public company website. */}
        <Route element={<PublicLayout />}>
          <Route path="/" element={<Home />} />
          <Route path="/services" element={<ServicesIndex />} />
          <Route path="/services/:group" element={<GroupPage />} />
          <Route path="/services/:group/:item" element={<ServicePage />} />
          <Route path="/about" element={<About />} />
          <Route path="/contact" element={<Contact />} />
          <Route path="/request-access" element={<RequestAccess />} />
          <Route path="/get-started" element={<GetStarted />} />
          <Route path="/privacy" element={<Privacy />} />
          <Route path="/terms" element={<Terms />} />
          <Route path="/disclaimer" element={<Disclaimer />} />
          <Route path="*" element={<SiteNotFound />} />
        </Route>
      </Routes>
    </Suspense>
  );
}
