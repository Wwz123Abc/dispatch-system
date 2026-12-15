import React, { useEffect, useState } from 'react';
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
} from 'lucide-react';
import { apiFetch, getToken, setToken, type CurrentUser } from './api';
import { ROLE_LABELS, type UserRole } from './shared/domain';
import { LoginPage } from './pages/LoginPage';
import { DashboardPage } from './pages/DashboardPage';
import { EngineersPage } from './pages/EngineersPage';
import { ProjectsPage } from './pages/ProjectsPage';
import { MasterPlanPage } from './pages/MasterPlanPage';
import { DispatchPage } from './pages/DispatchPage';
import { TimesheetsPage } from './pages/TimesheetsPage';
import { MaintenanceQualityPage } from './pages/MaintenanceQualityPage';
import { SettlementPage } from './pages/SettlementPage';
import { ReportsPage } from './pages/ReportsPage';
import { AdminSettingsPage } from './pages/AdminSettingsPage';

interface NavItem {
  key: string;
  label: string;
  icon: React.FC<{ className?: string }>;
  roles: UserRole[];
}

const NAV_ITEMS: NavItem[] = [
  {
    key: 'dashboard',
    label: '工作台总览',
    icon: LayoutDashboard,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'engineers',
    label: '资源档案与画像',
    icon: Users,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'projects',
    label: '项目与项目组',
    icon: FolderKanban,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'master-plan',
    label: '人力资源主计划',
    icon: CalendarRange,
    roles: ['admin', 'dispatcher', 'pm', 'hr'],
  },
  {
    key: 'dispatch',
    label: '周派工与借用审批',
    icon: CalendarClock,
    roles: ['admin', 'dispatcher', 'pm'],
  },
  {
    key: 'timesheets',
    label: '工时报工与审核',
    icon: Clock,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'maintenance',
    label: '维保与质量归档',
    icon: Wrench,
    roles: ['admin', 'dispatcher', 'pm', 'hr', 'engineer'],
  },
  {
    key: 'settlement',
    label: '考勤与月度结算',
    icon: Calculator,
    roles: ['admin', 'hr', 'pm', 'engineer'],
  },
  {
    key: 'reports',
    label: '四段差异与异常',
    icon: BarChart3,
    roles: ['admin', 'dispatcher', 'pm', 'hr'],
  },
  {
    key: 'admin',
    label: 'RBAC 与系统配置',
    icon: Shield,
    roles: ['admin'],
  },
];

export default function App() {
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [checking, setChecking] = useState(true);
  const [activeTab, setActiveTabState] = useState<string>(
    () => sessionStorage.getItem('ers_active_tab') || 'dashboard'
  );
  const setActiveTab = (tab: string) => {
    setActiveTabState(tab);
    sessionStorage.setItem('ers_active_tab', tab);
  };
  const [showPwdModal, setShowPwdModal] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [sysInfo, setSysInfo] = useState<{ envLabel: string; demoMode: boolean; version: string }>({
    envLabel: '',
    demoMode: false,
    version: 'v2.1.0',
  });
  const [pwdForm, setPwdForm] = useState({ oldPassword: '', newPassword: '' });
  const [pwdMsg, setPwdMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    fetch('/api/system/info')
      .then((r) => (r.ok ? r.json() : null))
      .then((info) => {
        if (info) setSysInfo(info);
      })
      .catch(() => {});

    const onUnauthorized = () => {
      setUser(null);
    };
    window.addEventListener('ers:unauthorized', onUnauthorized);

    const token = getToken();
    if (!token) {
      setChecking(false);
    } else {
      apiFetch<{ user: CurrentUser }>('/api/auth/me')
        .then((res) => setUser(res.user))
        .catch(() => setToken(null))
        .finally(() => setChecking(false));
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
        onLoginSuccess={(u) => {
          setUser(u);
          setActiveTab('dashboard');
        }}
      />
    );
  }

  const allowedNavs = NAV_ITEMS.filter((n) => n.roles.includes(user.role));
  const currentTab = allowedNavs.some((n) => n.key === activeTab)
    ? activeTab
    : allowedNavs[0]?.key || 'dashboard';

  const handleLogout = () => {
    setToken(null);
    setUser(null);
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdMsg(null);
    try {
      const res = await apiFetch('/api/auth/change-password', {
        method: 'POST',
        body: JSON.stringify(pwdForm),
      });
      if (res?.token) {
        setToken(res.token);
      }
      setPwdMsg({ type: 'ok', text: '密码修改成功' });
      setPwdForm({ oldPassword: '', newPassword: '' });
      setTimeout(() => {
        setShowPwdModal(false);
        setPwdMsg(null);
      }, 900);
    } catch (err: any) {
      setPwdMsg({ type: 'err', text: err?.message || '密码修改失败' });
    }
  };

  return (
    <div className="min-h-screen flex flex-col lg:flex-row bg-slate-50 text-slate-900">
      {/* 移动端/窄屏顶部导航栏 */}
      <header className="lg:hidden sticky top-0 z-30 bg-slate-900 text-white px-4 py-3 flex items-center justify-between border-b border-slate-800 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={() => setMobileMenuOpen(true)}
            className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
            aria-label="打开菜单"
          >
            <Menu className="w-5 h-5" />
          </button>
          <span className="text-sm font-semibold truncate">工程资源结算平台</span>
          {sysInfo.envLabel && (
            <span className="px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-300 border border-amber-400/30 text-[10px] font-medium shrink-0">
              {sysInfo.envLabel}
            </span>
          )}
        </div>
        <span className="text-xs text-slate-300 truncate max-w-[110px]">{user.displayName}</span>
      </header>

      {/* 移动端抽屉遮罩 */}
      {mobileMenuOpen && (
        <div
          className="fixed inset-0 z-40 bg-slate-900/60 lg:hidden"
          onClick={() => setMobileMenuOpen(false)}
        />
      )}

      {/* 左侧导航栏（桌面端常驻 + 移动端滑出抽屉） */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 lg:w-60 lg:static bg-slate-900 text-slate-200 flex flex-col shrink-0 transition-transform duration-200 ${
          mobileMenuOpen ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'
        }`}
      >
        <div className="px-5 py-5 border-b border-slate-800 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-indigo-500/20 border border-indigo-400/30 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5 text-indigo-300" />
            </div>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-white truncate">
                工程资源结算平台
              </div>
              <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                <span>{sysInfo.version || 'v2.0.0'}</span>
                {sysInfo.envLabel && (
                  <span className="px-1.5 py-0.2 rounded bg-amber-500/20 text-amber-300 text-[10px]">
                    {sysInfo.envLabel}
                  </span>
                )}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileMenuOpen(false)}
            className="lg:hidden text-slate-400 hover:text-white cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 p-3 space-y-1 overflow-y-auto">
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
                className={`w-full flex items-center gap-2.5 px-3 py-2.5 rounded-lg text-sm font-medium transition-colors cursor-pointer ${
                  active
                    ? 'bg-indigo-600 text-white shadow-sm'
                    : 'text-slate-300 hover:bg-slate-800 hover:text-white'
                }`}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="p-4 border-t border-slate-800 space-y-3">
          <div className="text-xs">
            <div className="font-medium text-white truncate">{user.displayName}</div>
            <div className="text-slate-400 mt-0.5 flex items-center justify-between">
              <span>{ROLE_LABELS[user.role]}</span>
              <span className="font-mono text-[11px]">{user.username}</span>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={() => {
                setPwdMsg(null);
                setShowPwdModal(true);
              }}
              className="flex items-center justify-center gap-1 py-2 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors"
            >
              <KeyRound className="w-3.5 h-3.5" />
              改密码
            </button>
            <button
              onClick={handleLogout}
              className="flex items-center justify-center gap-1 py-2 px-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium cursor-pointer transition-colors"
            >
              <LogOut className="w-3.5 h-3.5" />
              退出
            </button>
          </div>
        </div>
      </aside>

      {/* 主内容区 */}
      <main className="flex-1 min-w-0 overflow-y-auto p-6 lg:p-8">
        <div className="max-w-7xl mx-auto">
          {currentTab === 'dashboard' && (
            <DashboardPage user={user} onNavigate={setActiveTab} />
          )}
          {currentTab === 'engineers' && <EngineersPage user={user} />}
          {currentTab === 'projects' && <ProjectsPage user={user} />}
          {currentTab === 'master-plan' && (
            <MasterPlanPage user={user} onNavigate={setActiveTab} />
          )}
          {currentTab === 'dispatch' && <DispatchPage user={user} />}
          {currentTab === 'timesheets' && <TimesheetsPage user={user} />}
          {currentTab === 'maintenance' && <MaintenanceQualityPage user={user} />}
          {currentTab === 'settlement' && <SettlementPage user={user} />}
          {currentTab === 'reports' && <ReportsPage />}
          {currentTab === 'admin' && user.role === 'admin' && <AdminSettingsPage />}
        </div>
      </main>

      {showPwdModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-sm p-6 space-y-4 text-sm">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-slate-900">修改登录密码</h3>
              <button
                onClick={() => setShowPwdModal(false)}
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
                  新密码（至少 6 位） *
                </label>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={pwdForm.newPassword}
                  onChange={(e) => setPwdForm({ ...pwdForm, newPassword: e.target.value })}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowPwdModal(false)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
                >
                  确认修改
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
