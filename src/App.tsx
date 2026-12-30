import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard,
  Users,
  FolderKanban,
  CalendarRange,
  CalendarClock,
  Clock,
  Wrench,
  Calculator,
  BarChart3,
  Shield,
  LogOut,
  ShieldCheck,
  KeyRound,
  X,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  BookOpen,
} from 'lucide-react';
import { apiFetch, getToken, setToken, type CurrentUser } from './api';
import { ROLE_LABELS, type UserRole } from './shared/domain';
import { LoginPage } from './pages/LoginPage';
import { AiAssistantWidget } from './components/AiAssistantWidget';

const DashboardPage = lazy(() =>
  import('./pages/DashboardPage').then((m) => ({ default: m.DashboardPage }))
);
const EngineersPage = lazy(() =>
  import('./pages/EngineersPage').then((m) => ({ default: m.EngineersPage }))
);
const ProjectsPage = lazy(() =>
  import('./pages/ProjectsPage').then((m) => ({ default: m.ProjectsPage }))
);
const MasterPlanPage = lazy(() =>
  import('./pages/MasterPlanPage').then((m) => ({ default: m.MasterPlanPage }))
);
const DispatchPage = lazy(() =>
  import('./pages/DispatchPage').then((m) => ({ default: m.DispatchPage }))
);
const TimesheetsPage = lazy(() =>
  import('./pages/TimesheetsPage').then((m) => ({ default: m.TimesheetsPage }))
);
const MaintenanceQualityPage = lazy(() =>
  import('./pages/MaintenanceQualityPage').then((m) => ({ default: m.MaintenanceQualityPage }))
);
const SettlementPage = lazy(() =>
  import('./pages/SettlementPage').then((m) => ({ default: m.SettlementPage }))
);
const ReportsPage = lazy(() =>
  import('./pages/ReportsPage').then((m) => ({ default: m.ReportsPage }))
);
const AdminSettingsPage = lazy(() =>
  import('./pages/AdminSettingsPage').then((m) => ({ default: m.AdminSettingsPage }))
);
const ManualsPage = lazy(() =>
  import('./pages/ManualsPage').then((m) => ({ default: m.ManualsPage }))
);

interface NavItem {
  key: string;
  label: string;
  shortLabel: string;
  icon: React.FC<{ className?: string }>;
  roles: UserRole[];
}

const NAV_ITEMS: NavItem[] = [
  {
    key: 'dashboard',
    label: '工作台总览',
    shortLabel: '工作台',
    icon: LayoutDashboard,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'engineers',
    label: '资源档案与画像',
    shortLabel: '档案',
    icon: Users,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'projects',
    label: '项目与项目组',
    shortLabel: '项目',
    icon: FolderKanban,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'master-plan',
    label: '人力资源主计划',
    shortLabel: '主计划',
    icon: CalendarRange,
    roles: ['admin', 'dispatcher', 'pm', 'hr'],
  },
  {
    key: 'dispatch',
    label: '周派工与借用审批',
    shortLabel: '派工',
    icon: CalendarClock,
    roles: ['admin', 'dispatcher', 'pm'],
  },
  {
    key: 'timesheets',
    label: '工时报工与审核',
    shortLabel: '报工',
    icon: Clock,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'maintenance',
    label: '维保与质量归档',
    shortLabel: '维保',
    icon: Wrench,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'settlement',
    label: '考勤与月度结算',
    shortLabel: '结算',
    icon: Calculator,
    roles: ['admin', 'hr', 'pm', 'engineer'],
  },
  {
    key: 'reports',
    label: '四段差异与异常',
    shortLabel: '差异',
    icon: BarChart3,
    roles: ['admin', 'dispatcher', 'pm', 'hr'],
  },
  {
    key: 'admin',
    label: 'RBAC 与系统配置',
    shortLabel: '配置',
    icon: Shield,
    roles: ['admin'],
  },
  {
    key: 'manuals',
    label: '帮助与手册',
    shortLabel: '手册',
    icon: BookOpen,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
];

function getMobilePrimaryNavKeys(role: UserRole): string[] {
  switch (role) {
    case 'engineer':
      return ['dashboard', 'projects', 'timesheets', 'settlement'];
    case 'pm':
    case 'dispatcher':
      return ['dashboard', 'projects', 'dispatch', 'timesheets'];
    case 'hr':
      return ['dashboard', 'timesheets', 'settlement', 'reports'];
    case 'admin':
      return ['dashboard', 'projects', 'timesheets', 'admin'];
    default:
      return ['dashboard', 'projects', 'timesheets'];
  }
}

export default function App() {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [activeTab, setActiveTabState] = useState<string>(
    () => sessionStorage.getItem('ers_active_tab') || 'dashboard'
  );
  const [projectsInitialView, setProjectsInitialView] = useState<'FORMAL' | 'PRESALES'>('FORMAL');
  const setActiveTab = (tab: string, projSubView?: 'FORMAL' | 'PRESALES') => {
    if (tab === 'projects') {
      setProjectsInitialView(projSubView || 'FORMAL');
    }
    setActiveTabState(tab);
    sessionStorage.setItem('ers_active_tab', tab);
  };
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [targetManualNav, setTargetManualNav] = useState<{ id: string; tick: number } | null>(null);
  const [aiOpenTick, setAiOpenTick] = useState<number>(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem('ers_sidebar_collapsed') === '1'
  );
  const toggleSidebarCollapsed = () => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('ers_sidebar_collapsed', next ? '1' : '0');
      return next;
    });
  };
  const [wecomError, setWecomError] = useState('');
  const [sysInfo, setSysInfo] = useState<{ envLabel: string; demoMode: boolean; version: string }>({
    envLabel: '',
    demoMode: false,
    version: 'v2.6.3',
  });
  const [pwdForm, setPwdForm] = useState({ oldPassword: '', newPassword: '' });
  const [pwdMsg, setPwdMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [pwdSubmitting, setPwdSubmitting] = useState(false);
  const authInitHandledRef = useRef(false);

  useEffect(() => {
    if (!user || !mobileMenuOpen) {
      document.body.style.overflow = '';
      return;
    }
    document.body.style.overflow = 'hidden';
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = '';
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [user, mobileMenuOpen]);

  useEffect(() => {
    fetch('/api/system/info')
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (info) setSysInfo(info);
      })
      .catch(() => {});

    const onUnauthorized = () => {
      setUser(null);
      setMobileMenuOpen(false);
      setAiOpenTick(0);
      setShowPwdModal(false);
      setPwdForm({ oldPassword: '', newPassword: '' });
      setTargetManualNav(null);
      sessionStorage.removeItem('ers_active_tab');
    };
    window.addEventListener('ers:unauthorized', onUnauthorized);

    if (authInitHandledRef.current) {
      return () => window.removeEventListener('ers:unauthorized', onUnauthorized);
    }
    authInitHandledRef.current = true;

    const params = new URLSearchParams(window.location.search);
    const urlTab = params.get('tab');
    const validTabKeys = new Set(NAV_ITEMS.map((n) => n.key));
    if (urlTab && validTabKeys.has(urlTab)) {
      sessionStorage.setItem('ers_active_tab', urlTab);
      setActiveTabState(urlTab);
      params.delete('tab');
      const nextSearch = params.toString();
      window.history.replaceState({}, '', `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}`);
    }

    const tryWecomSilentLogin = async (targetTab: string): Promise<boolean> => {
      const isWxWork = /wxwork/i.test(navigator.userAgent || '');
      const alreadyTried = sessionStorage.getItem('ers_wecom_auto_tried') === '1';
      if (!isWxWork || alreadyTried) return false;
      try {
        const stRes = await fetch('/api/wecom/public-status');
        const st = stRes.ok ? await stRes.json() : null;
        if (st?.ready) {
          sessionStorage.setItem('ers_wecom_auto_tried', '1');
          const uRes = await fetch(
            `/api/wecom/auth/url?mode=oauth&redirectTab=${encodeURIComponent(targetTab)}`
          );
          if (uRes.ok) {
            const uData = await uRes.json();
            if (uData?.authUrl) {
              window.location.href = uData.authUrl;
              return true;
            }
          }
        }
      } catch {
        // ignore silent login errors
      }
      return false;
    };

    const isWecomCallback = params.get('wecom_callback') === '1';
    const wxCode = params.get('code');
    const wxState = params.get('state');

    if (isWecomCallback) {
      window.history.replaceState({}, '', window.location.pathname);
      if (!wxCode || !wxState) {
        sessionStorage.setItem('ers_wecom_auto_tried', '1');
        setWecomError('已取消企业微信授权登录，可重试或使用账号密码登录');
        setChecking(false);
        return () => window.removeEventListener('ers:unauthorized', onUnauthorized);
      }
      apiFetch<{ token: string; user: CurrentUser; redirectTab?: string }>('/api/wecom/auth/callback', {
        method: 'POST',
        body: JSON.stringify({ code: wxCode, state: wxState }),
      })
        .then((res) => {
          setToken(res.token);
          setUser(res.user);
          if (res.redirectTab && validTabKeys.has(res.redirectTab)) {
            setActiveTab(res.redirectTab);
          }
        })
        .catch((err: any) => {
          sessionStorage.setItem('ers_wecom_auto_tried', '1');
          setWecomError(err?.message || '企业微信登录校验失败，请使用账号密码登录');
        })
        .finally(() => setChecking(false));
      return () => window.removeEventListener('ers:unauthorized', onUnauthorized);
    }

    const fallbackTab =
      urlTab && validTabKeys.has(urlTab)
        ? urlTab
        : sessionStorage.getItem('ers_active_tab') || 'dashboard';
    const token = getToken();
    if (!token) {
      void tryWecomSilentLogin(fallbackTab).then((redirected) => {
        if (!redirected) setChecking(false);
      });
    } else {
      apiFetch<{ user: CurrentUser }>('/api/auth/me')
        .then((res) => {
          setUser(res.user);
          setChecking(false);
        })
        .catch(async () => {
          setToken(null);
          const redirected = await tryWecomSilentLogin(fallbackTab);
          if (!redirected) setChecking(false);
        });
    }

    return () => window.removeEventListener('ers:unauthorized', onUnauthorized);
  }, []);

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500">
        正在校验企业会话...
      </div>
    );
  }

  if (!user) {
    return (
      <LoginPage
        envLabel={sysInfo.envLabel}
        demoMode={sysInfo.demoMode}
        version={sysInfo.version}
        wecomError={wecomError}
        onLoginSuccess={(u) => {
          setWecomError('');
          setUser(u);
          const savedTab = sessionStorage.getItem('ers_active_tab');
          const validTabKeys = new Set(NAV_ITEMS.map((n) => n.key));
          if (savedTab && validTabKeys.has(savedTab)) {
            setActiveTab(savedTab);
          } else {
            setActiveTab('dashboard');
          }
        }}
      />
    );
  }

  const allowedNavs = NAV_ITEMS.filter((n) => n.roles.includes(user.role));
  const currentTab = allowedNavs.some((n) => n.key === activeTab)
    ? activeTab
    : allowedNavs[0]?.key || 'dashboard';
  const currentNavItem = allowedNavs.find((n) => n.key === currentTab) || allowedNavs[0];
  const primaryKeys = getMobilePrimaryNavKeys(user.role);
  const mobileBottomNavs = primaryKeys
    .map((k) => allowedNavs.find((n) => n.key === k))
    .filter((n): n is NavItem => Boolean(n));
  const isOverflowTabActive = !mobileBottomNavs.some((n) => n.key === currentTab);

  const handleLogout = () => {
    setMobileMenuOpen(false);
    setToken(null);
    setUser(null);
    setAiOpenTick(0);
    setShowPwdModal(false);
    setPwdForm({ oldPassword: '', newPassword: '' });
    setTargetManualNav(null);
    sessionStorage.removeItem('ers_active_tab');
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwdSubmitting) return;
    setPwdMsg(null);
    setPwdSubmitting(true);
    try {
      const res = await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify(pwdForm),
      });
      if (res?.token) {
        setToken(res.token);
      }
      setUser((prev) => (prev ? { ...prev, isWeakDefaultPassword: false } : prev));
      setPwdMsg({ type: 'ok', text: '密码修改成功' });
      setPwdForm({ oldPassword: '', newPassword: '' });
      setTimeout(() => {
        setShowPwdModal(false);
        setPwdMsg(null);
      }, 900);
    } catch (err: any) {
      setPwdMsg({ type: 'err', text: err?.message || '密码修改失败' });
    } finally {
      setPwdSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50 text-slate-900">
      {/* 移动端/窄屏顶部导航栏 */}
      <header className="lg:hidden sticky top-0 z-30 bg-slate-900 text-white px-3.5 py-2.5 flex items-center justify-between gap-2 border-b border-slate-800 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer shrink-0"
            aria-label="打开菜单"
          >
            <Menu className="w-5 h-5" />
          </button>
          <span className="text-sm font-semibold truncate">
            {currentNavItem?.label || '工程资源结算平台'}
          </span>
          {sysInfo.envLabel && (
            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-400/30 text-[10px] font-medium shrink-0">
              {sysInfo.envLabel}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => setMobileMenuOpen(true)}
          className="text-xs text-slate-300 hover:text-white truncate max-w-[115px] px-2 py-1 rounded-md bg-slate-800/80 cursor-pointer shrink-0"
          title="查看账号与全部菜单"
        >
          {user.displayName}
        </button>
      </header>

      {/* 移动端抽屉遮罩 */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* 左侧导航栏（桌面端可收起 + 移动端滑出抽屉） */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 ${
          sidebarCollapsed ? 'lg:w-16' : 'lg:w-52'
        } lg:sticky lg:top-0 lg:h-screen bg-slate-900 text-slate-200 flex flex-col shrink-0 transition-all duration-200 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div
          className={`border-b border-slate-800 flex items-center ${
            sidebarCollapsed ? 'lg:justify-center lg:px-2 lg:py-3.5 px-4 py-4' : 'justify-between gap-2 px-3 py-3.5'
          }`}
        >
          <div className={`flex items-center gap-2 min-w-0 ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
            <div className="w-7 h-7 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4 text-indigo-300" />
            </div>
            <div className="min-w-0">
              <div className="text-[13px] font-semibold text-white truncate">
                工程资源结算平台
              </div>
              <div className="text-[10px] text-slate-400 flex flex-wrap items-center gap-1 mt-0.5">
                <span>{sysInfo.version || 'v2.6.3'}</span>
                {sysInfo.envLabel && (
                  <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 text-[10px] leading-tight">
                    {sysInfo.envLabel}
                  </span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={toggleSidebarCollapsed}
            className={`hidden lg:inline-flex items-center justify-center rounded-lg cursor-pointer shrink-0 transition-colors ${
              sidebarCollapsed
                ? 'w-9 h-9 bg-slate-800/90 text-slate-200 hover:text-white hover:bg-slate-700'
                : 'p-1.5 text-slate-400 hover:text-white hover:bg-slate-800'
            }`}
            title={sidebarCollapsed ? '展开导航栏' : '收起侧边栏'}
          >
            {sidebarCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className={`flex-1 space-y-1 overflow-y-auto ${sidebarCollapsed ? 'lg:p-2 p-3' : 'p-2.5'}`}>
          {allowedNavs.map((item) => {
            const Icon = item.icon;
            const active = currentTab === item.key;
            return (
              <button
                key={item.key}
                onClick={() => {
                  setActiveTab(item.key);
                  setMobileMenuOpen(false);
                }}
                title={sidebarCollapsed ? item.label : undefined}
                className={`w-full flex items-center ${
                  sidebarCollapsed
                    ? 'lg:w-10 lg:h-10 lg:mx-auto lg:p-0 lg:justify-center px-3 py-2.5'
                    : 'gap-2.5 px-3 py-2.5'
                } rounded-lg text-[13px] font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className={`truncate ${sidebarCollapsed ? 'lg:hidden' : ''}`}>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className={`pb-safe border-t border-slate-800 space-y-2.5 ${sidebarCollapsed ? 'lg:p-2 p-3.5' : 'p-3.5'}`}>
          {sidebarCollapsed && (
            <div
              className="hidden lg:flex w-9 h-9 mx-auto rounded-full bg-indigo-500/20 border border-indigo-400/30 text-indigo-200 text-[11px] font-semibold items-center justify-center select-none"
              title={`${user.displayName} · ${ROLE_LABELS[user.role]} (${user.username})`}
            >
              {(user.displayName || user.username || '?').slice(0, 2)}
            </div>
          )}
          <div className={`text-xs ${sidebarCollapsed ? 'lg:hidden' : ''}`}>
            <div className="font-medium text-white truncate">{user.displayName}</div>
            <div className="text-slate-400 mt-0.5 flex items-center justify-between">
              <span>{ROLE_LABELS[user.role]}</span>
              <span className="font-mono text-[11px]">{user.username}</span>
            </div>
          </div>
          <div className={sidebarCollapsed ? 'lg:flex lg:flex-col lg:gap-1.5 grid grid-cols-2 gap-2' : 'grid grid-cols-2 gap-2'}>
            <button
              onClick={() => {
                setMobileMenuOpen(false);
                setPwdMsg(null);
                setShowPwdModal(true);
              }}
              title="改密码"
              className={`flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors ${
                sidebarCollapsed ? 'lg:w-10 lg:h-9 lg:mx-auto lg:p-0 py-2 px-2' : 'py-2 px-2'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5 shrink-0" />
              <span className={sidebarCollapsed ? 'lg:hidden' : ''}>改密码</span>
            </button>
            <button
              onClick={handleLogout}
              title="退出"
              className={`flex items-center justify-center gap-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors ${
                sidebarCollapsed ? 'lg:w-10 lg:h-9 lg:mx-auto lg:p-0 py-2 px-2' : 'py-2 px-2'
              }`}
            >
              <LogOut className="w-3.5 h-3.5 shrink-0" />
              <span className={sidebarCollapsed ? 'lg:hidden' : ''}>退出</span>
            </button>
          </div>
        </div>
      </aside>

      {/* 主内容区 */}
      <main className="flex-1 min-w-0 overflow-y-auto p-3.5 pb-24 sm:p-5 sm:pb-24 lg:p-5 xl:px-6 xl:pt-6 lg:pb-24 xl:pb-24">
        <div className={`${sidebarCollapsed ? 'max-w-[1680px]' : 'max-w-[1520px]'} mx-auto transition-all duration-200`}>
          {user.isWeakDefaultPassword && (
            <div className="mb-4 px-4 py-2.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 flex flex-wrap items-center justify-between gap-2 text-xs shadow-sm">
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-amber-600 shrink-0" />
                <span>
                  <strong>安全提醒：</strong>当前账号仍在使用系统默认弱密码，存在安全风险，请尽快修改为至少 8 位且包含字母和数字的强密码。
                </span>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPwdMsg(null);
                  setShowPwdModal(true);
                }}
                className="px-3 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-medium cursor-pointer shrink-0 transition-colors"
              >
                立即修改密码
              </button>
            </div>
          )}
          <Suspense
            fallback={
              <div className="py-16 text-center text-sm text-slate-400">正在加载模块...</div>
            }
          >
            {currentTab === 'dashboard' && (
              <DashboardPage user={user} onNavigate={setActiveTab} />
            )}
            {currentTab === 'engineers' && <EngineersPage user={user} />}
            {currentTab === 'projects' && (
              <ProjectsPage user={user} initialViewMode={projectsInitialView} />
            )}
            {currentTab === 'master-plan' && (
              <MasterPlanPage user={user} onNavigate={setActiveTab} />
            )}
            {currentTab === 'dispatch' && <DispatchPage user={user} />}
            {currentTab === 'timesheets' && <TimesheetsPage user={user} />}
            {currentTab === 'maintenance' && <MaintenanceQualityPage user={user} />}
            {currentTab === 'settlement' && <SettlementPage user={user} />}
            {currentTab === 'reports' && <ReportsPage />}
            {currentTab === 'admin' && user.role === 'admin' && <AdminSettingsPage />}
            {currentTab === 'manuals' && (
              <ManualsPage
                user={user}
                initialManualNav={targetManualNav}
                onOpenAiAssistant={() => setAiOpenTick((t) => t + 1)}
              />
            )}
          </Suspense>
        </div>
      </main>

      <AiAssistantWidget
        user={user}
        currentTab={currentTab}
        onNavigateTab={(tab) => setActiveTab(tab)}
        onOpenManual={(manualId) => {
          setTargetManualNav((prev) => ({ id: manualId, tick: (prev?.tick || 0) + 1 }));
          setActiveTab('manuals');
        }}
        externalOpenTick={aiOpenTick}
      />

      {/* 移动端底部快捷导航栏 */}
      <nav
        aria-label="移动端快捷导航"
        className="lg:hidden fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-slate-200 pb-safe"
      >
        <div className="grid grid-cols-5 h-14">
          {mobileBottomNavs.map((item) => {
            const Icon = item.icon;
            const active = currentTab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setActiveTab(item.key);
                  setMobileMenuOpen(false);
                }}
                className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer transition-colors ${
                  active ? 'text-indigo-600' : 'text-slate-500 hover:text-slate-800'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate max-w-full px-1">{item.shortLabel}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            className={`flex flex-col items-center justify-center gap-0.5 text-[11px] font-medium cursor-pointer transition-colors ${
              isOverflowTabActive ? 'text-indigo-600' : 'text-slate-500 hover:text-slate-800'
            }`}
          >
            <Menu className="w-4 h-4 shrink-0" />
            <span>更多</span>
          </button>
        </div>
      </nav>

      {showPwdModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-slate-900">修改登录密码</h3>
              <button
                onClick={() => {
                  setShowPwdModal(false);
                  setPwdForm({ oldPassword: '', newPassword: '' });
                  setPwdMsg(null);
                }}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            {pwdMsg && (
              <div
                className={`p-2.5 rounded-lg text-xs ${
                  pwdMsg.type === 'ok'
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-rose-50 text-rose-700 border border-rose-200'
                }`}
              >
                {pwdMsg.text}
              </div>
            )}
            <form onSubmit={handleChangePassword} className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">原密码 *</label>
                <input
                  type="password"
                  required
                  value={pwdForm.oldPassword}
                  onChange={(e) => setPwdForm({ ...pwdForm, oldPassword: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  新密码（至少 8 位，需包含字母和数字） *
                </label>
                <input
                  type="password"
                  required
                  minLength={8}
                  value={pwdForm.newPassword}
                  onChange={(e) => setPwdForm({ ...pwdForm, newPassword: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowPwdModal(false);
                    setPwdForm({ oldPassword: '', newPassword: '' });
                    setPwdMsg(null);
                  }}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={pwdSubmitting}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {pwdSubmitting ? '提交中...' : '确认修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
