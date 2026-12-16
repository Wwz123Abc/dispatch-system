import React, { useEffect, useState } from 'react';
import {
  Lock,
  User,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  ArrowRight,
  Eye,
  EyeOff,
  Shield,
  Layers,
  Clock,
  CheckCircle2,
} from 'lucide-react';
import { apiFetch, setToken, type CurrentUser } from '../api';

interface LoginPageProps {
  onLoginSuccess: (user: CurrentUser) => void;
  envLabel?: string;
  demoMode?: boolean;
  wecomError?: string;
}

const DEMO_ACCOUNTS = [
  { username: 'admin', role: '系统管理员', desc: '全局配置、账号RBAC、解锁重刷考勤快照、审计日志' },
  { username: 'dispatcher', role: '资源调度岗', desc: '全员负荷、Core借用审批、跨项目超派工协调' },
  { username: 'pm_chen', role: '项目经理 / 主管', desc: '立项建组、模板套用、派工登记、报工一审与批量代报' },
  { username: 'hr', role: 'HR', desc: '考勤CSV导入、钉钉核对、锁定快照、月度盈亏与绩效确认' },
  { username: 'eng_lin', role: 'Core 工程师（林致远）', desc: '专家级、绑定新能源锂电，仅看本人项目与报工' },
  { username: 'eng_zhou', role: '浮动工程师（周浩然）', desc: '中级机械，含跨项目超派工待协调示例，仅看本人数据' },
];

const HERO_SLIDES = [
  {
    title: '成就智造典范',
    subtitle: 'COLIBRI, AUTOMATION AND BEYOND.',
    desc: '聚焦非标自动化与智能制造工程团队，构建项目立项、资源调度、工时核对与绩效结算一体化数字底座。',
  },
  {
    title: '精准调度 · 敏捷交付',
    subtitle: 'INTELLIGENT RESOURCE & DISPATCH ORCHESTRATION.',
    desc: 'Core 核心与浮动弹性双轨配置，滚动预测未来人岗供需缺口，跨项目超派工冲突实时预警协调。',
  },
  {
    title: '工时闭环 · 精益结算',
    subtitle: 'ATTENDANCE RECONCILIATION & PERFORMANCE INSIGHT.',
    desc: '合理工时免审直通，钉钉考勤逐日自动核对，全员月度产值、人力成本与 A/B/C/D 绩效精准核算。',
  },
];

const ColibriWingMark: React.FC<{ variant?: 'color' | 'white'; className?: string }> = ({
  variant = 'color',
  className = 'w-9 h-9',
}) => {
  const outerColor = variant === 'white' ? '#FFFFFF' : '#005BAC';
  const innerAccent = variant === 'white' ? '#FFFFFF' : '#E8831A';
  return (
    <svg viewBox="0 0 48 48" fill="none" className={className} aria-hidden="true">
      <path
        d="M36.5 11.8A18 18 0 1 0 40.5 31.2"
        stroke={outerColor}
        strokeWidth="3.6"
        strokeLinecap="round"
      />
      <path
        d="M15.5 29.5C21.5 24.5 26.5 18.5 32.5 11.5C28.8 18.8 25.2 24.8 19.5 31.2L15.5 29.5Z"
        fill={outerColor}
      />
      <path
        d="M22.5 33.2C27.2 28.6 31.4 23.6 36.2 17.8C33.4 24.1 29.9 29.3 25.4 34.4L22.5 33.2Z"
        fill={innerAccent}
      />
    </svg>
  );
};

export const LoginPage: React.FC<LoginPageProps> = ({
  onLoginSuccess,
  envLabel = '',
  demoMode = false,
  wecomError = '',
}) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [wecomLoading, setWecomLoading] = useState(false);
  const [wecomReady, setWecomReady] = useState(false);
  const [error, setError] = useState(wecomError);
  const [showDemo, setShowDemo] = useState(false);
  const [slideIdx, setSlideIdx] = useState(0);

  useEffect(() => {
    if (wecomError) setError(wecomError);
  }, [wecomError]);

  useEffect(() => {
    fetch('/api/wecom/public-status')
      .then((r) => (r.ok ? r.json() : null))
      .then((st) => {
        if (st?.ready) setWecomReady(true);
      })
      .catch(() => {});
  }, []);

  const handleWecomLogin = async () => {
    setError('');
    setWecomLoading(true);
    try {
      const targetTab = sessionStorage.getItem('ers_active_tab') || 'dashboard';
      const isWxWork = /wxwork/i.test(navigator.userAgent || '');
      const mode = isWxWork ? 'oauth' : 'qr';
      const res = await fetch(
        `/api/wecom/auth/url?mode=${mode}&redirectTab=${encodeURIComponent(targetTab)}`
      );
      const data = await res.json();
      if (!res.ok || !data?.authUrl) {
        throw new Error(data?.error || '获取企业微信登录链接失败');
      }
      window.location.href = data.authUrl;
    } catch (err: any) {
      setError(err?.message || '企业微信登录暂不可用');
      setWecomLoading(false);
    }
  };

  useEffect(() => {
    const timer = setInterval(() => {
      setSlideIdx((prev) => (prev + 1) % HERO_SLIDES.length);
    }, 6000);
    return () => clearInterval(timer);
  }, []);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch<{ token: string; user: CurrentUser }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      });
      setToken(res.token);
      onLoginSuccess(res.user);
    } catch (err: any) {
      setError(err?.message || '登录失败，请检查账号和密码');
    } finally {
      setLoading(false);
    }
  };

  const activeSlide = HERO_SLIDES[slideIdx];

  return (
    <div className="min-h-screen flex flex-col bg-[#F4F6F9] text-slate-900">
      {/* 顶部科瑞风格企业导航条 */}
      <header className="h-14 sm:h-16 bg-white border-b border-slate-200/90 flex items-center justify-between pl-4 sm:pl-10 pr-0 shrink-0 z-20">
        <div className="flex items-center gap-2.5 sm:gap-3.5 min-w-0">
          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            <ColibriWingMark variant="color" className="w-7 h-7 sm:w-8 sm:h-8" />
            <div className="leading-none">
              <div className="text-[15px] sm:text-[17px] font-bold tracking-wide text-[#005BAC]">
                科瑞技术
              </div>
              <div className="text-[8px] sm:text-[9px] tracking-[0.22em] text-slate-400 uppercase mt-0.5">
                COLIBRI TECHNOLOGIES
              </div>
            </div>
          </div>
          <span className="hidden sm:inline-block h-5 w-px bg-slate-200 mx-1" />
          <span className="hidden sm:inline-block text-sm font-medium text-slate-700">
            工程师资源调度与工时绩效结算系统
          </span>
        </div>

        <div className="flex items-center gap-2 sm:gap-5 h-full shrink-0">
          {envLabel && (
            <span className="md:hidden px-1.5 py-0.5 rounded-[2px] bg-amber-50 text-amber-700 border border-amber-300 text-[10px] font-semibold">
              {envLabel}
            </span>
          )}
          <div className="hidden md:flex items-center gap-4 text-xs text-slate-500">
            {envLabel && (
              <span className="px-2 py-0.5 rounded-[2px] bg-amber-50 text-amber-700 border border-amber-300 font-semibold">
                {envLabel}
              </span>
            )}
            <span>智能制造工程交付平台</span>
            <span className="h-3.5 w-px bg-slate-200" />
            <span className="font-mono text-slate-600">RBAC · 5 ROLES</span>
          </div>
          {/* 科瑞官网标志性右上角实心钴蓝方块 */}
          <div
            className="w-14 h-14 sm:w-16 sm:h-16 bg-[#005BAC] flex flex-col items-center justify-center gap-1.5 shrink-0"
            title="科瑞智能制造工程数字平台"
          >
            <span className="w-5 h-[2px] bg-white block" />
            <span className="w-5 h-[2px] bg-white block" />
            <span className="w-5 h-[2px] bg-white block" />
          </div>
        </div>
      </header>

      {/* 主体左右分栏：移动端登录表单优先首屏展示，桌面端保持左视觉右表单 */}
      <main className="flex-1 grid grid-cols-1 lg:grid-cols-12">
        {/* 左侧：仿科瑞首页紫-靛-钴蓝弧形流光视觉区 */}
        <section className="order-2 lg:order-1 lg:col-span-7 relative overflow-hidden bg-gradient-to-br from-[#5B2A86] via-[#171859] to-[#041B4E] text-white flex flex-col justify-between px-5 py-7 sm:px-14 sm:py-12 min-h-0 lg:min-h-[380px]">
          {/* 精密弧线波纹 + 科技透视网格 SVG */}
          <svg
            className="absolute inset-0 w-full h-full pointer-events-none opacity-45"
            viewBox="0 0 900 700"
            preserveAspectRatio="xMidYMid slice"
            aria-hidden="true"
          >
            <defs>
              <radialGradient id="colibriGlow" cx="25%" cy="45%" r="65%">
                <stop offset="0%" stopColor="#9333EA" stopOpacity="0.45" />
                <stop offset="55%" stopColor="#005BAC" stopOpacity="0.22" />
                <stop offset="100%" stopColor="#031836" stopOpacity="0" />
              </radialGradient>
              <linearGradient id="arcStroke" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#C084FC" stopOpacity="0.55" />
                <stop offset="50%" stopColor="#38BDF8" stopOpacity="0.35" />
                <stop offset="100%" stopColor="#005BAC" stopOpacity="0.08" />
              </linearGradient>
            </defs>
            <rect width="900" height="700" fill="url(#colibriGlow)" />
            {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
              <circle
                key={i}
                cx={540 + i * 14}
                cy={320 + i * 6}
                r={360 + i * 24}
                fill="none"
                stroke="url(#arcStroke)"
                strokeWidth="1.2"
              />
            ))}
            {/* 底部透视科技网格线 */}
            {[-4, -3, -2, -1, 0, 1, 2, 3, 4].map((idx) => (
              <line
                key={`v-${idx}`}
                x1={450 + idx * 55}
                y1={490}
                x2={450 + idx * 145}
                y2={700}
                stroke="#38BDF8"
                strokeOpacity="0.16"
                strokeWidth="1"
              />
            ))}
            {[520, 560, 610, 665].map((y, idx) => (
              <line
                key={`h-${idx}`}
                x1={0}
                y1={y}
                x2={900}
                y2={y}
                stroke="#38BDF8"
                strokeOpacity={0.08 + idx * 0.04}
                strokeWidth="1"
              />
            ))}
          </svg>

          {/* 顶部微标 */}
          <div className="relative z-10 flex items-center justify-between text-xs text-slate-300/80">
            <span className="inline-flex items-center gap-2 tracking-[0.18em] uppercase font-mono">
              <span className="w-2 h-2 bg-[#00A8FF] inline-block" />
              DIGITAL ENGINEERING WORKSPACE
            </span>
            <span className="hidden sm:inline font-mono text-slate-300/70">
              V1.9 · ENTERPRISE EDITION
            </span>
          </div>

          {/* 中心品牌主视觉（仿科瑞首页居中标志 + 中英双语标语 + 3点圆环切换器） */}
          <div className="relative z-10 my-auto py-5 sm:py-8 max-w-xl">
            <div className="flex items-center gap-3 sm:gap-3.5 mb-4 sm:mb-5">
              <ColibriWingMark variant="white" className="w-9 h-9 sm:w-12 sm:h-12 shrink-0" />
              <span className="text-2xl sm:text-4xl font-bold tracking-wider">
                科瑞技术
              </span>
            </div>

            <h1 className="text-2xl sm:text-4xl font-bold tracking-tight leading-snug">
              {activeSlide.title}
            </h1>
            <p className="mt-2 text-xs sm:text-sm font-semibold tracking-[0.22em] text-sky-200/95 uppercase">
              {activeSlide.subtitle}
            </p>
            <p className="mt-4 text-sm text-slate-200/85 leading-relaxed max-w-lg">
              {activeSlide.desc}
            </p>

            {/* 科瑞官网同款 3 点式轮播指示器（当前项亮蓝空心环） */}
            <div className="mt-7 flex items-center gap-3.5">
              {HERO_SLIDES.map((s, idx) => {
                const active = idx === slideIdx;
                return (
                  <button
                    key={s.title}
                    type="button"
                    onClick={() => setSlideIdx(idx)}
                    aria-label={s.title}
                    className={`transition-all cursor-pointer rounded-full ${
                      active
                        ? 'w-3.5 h-3.5 border-2 border-[#00A8FF] bg-transparent'
                        : 'w-2 h-2 bg-white/80 hover:bg-white'
                    }`}
                  />
                );
              })}
            </div>
          </div>

          {/* 底部 4 项极简核心能力栏（呼应科瑞四大核心技术块） */}
          <div className="relative z-10 grid grid-cols-2 sm:grid-cols-4 gap-3 pt-6 border-t border-white/15 text-xs">
            <div className="flex items-start gap-2">
              <Shield className="w-4 h-4 text-[#38BDF8] shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-white">严格 RBAC</div>
                <div className="text-[11px] text-slate-300/75">5 角色数据隔离</div>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Layers className="w-4 h-4 text-[#38BDF8] shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-white">主计划调度</div>
                <div className="text-[11px] text-slate-300/75">模板自定义与缺口</div>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <Clock className="w-4 h-4 text-[#38BDF8] shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-white">报工免审直通</div>
                <div className="text-[11px] text-slate-300/75">多报加班 PM 一审</div>
              </div>
            </div>
            <div className="flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-[#38BDF8] shrink-0 mt-0.5" />
              <div>
                <div className="font-semibold text-white">钉钉考勤核对</div>
                <div className="text-[11px] text-slate-300/75">逐日异常自动标红</div>
              </div>
            </div>
          </div>
        </section>

        {/* 右侧：纯白工业精密风格登录表单 */}
        <section className="order-1 lg:order-2 lg:col-span-5 bg-white flex flex-col justify-center px-5 py-7 sm:px-12 sm:py-10 relative">
          <div className="w-full max-w-md mx-auto">
            {/* 科瑞官网标志性“淡灰大号英文水印 + 居中/左对齐标题 + 钴蓝短横线” */}
            <div className="relative mb-8">
              <div
                className="text-5xl font-extrabold tracking-widest text-slate-100 select-none leading-none uppercase"
                aria-hidden="true"
              >
                SIGN IN
              </div>
              <div className="-mt-6 relative z-10">
                <h2 className="text-2xl font-bold text-[#222222] tracking-tight">
                  企业账号登录
                </h2>
                <div className="w-9 h-[3px] bg-[#005BAC] mt-2" />
                <p className="text-xs text-slate-500 mt-2.5">
                  请使用企业分配账号登录工程师资源调度与绩效结算工作台
                </p>
              </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-5">
              {error && (
                <div className="flex items-start gap-2.5 p-3 rounded-[2px] bg-rose-50 border-l-4 border-rose-600 text-rose-700 text-xs">
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5 tracking-wide">
                  登录账号 / USERNAME
                </label>
                <div className="relative">
                  <User className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    required
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    placeholder="请输入企业账号（如 admin / pm_chen / hr）"
                    className="w-full pl-10 pr-3.5 py-2.5 text-sm bg-[#F8FAFC] border border-slate-300 rounded-[2px] focus:outline-none focus:bg-white focus:border-[#005BAC] focus:ring-1 focus:ring-[#005BAC] transition-colors"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1.5 tracking-wide">
                  登录密码 / PASSWORD
                </label>
                <div className="relative">
                  <Lock className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="请输入密码"
                    className="w-full pl-10 pr-10 py-2.5 text-sm bg-[#F8FAFC] border border-slate-300 rounded-[2px] focus:outline-none focus:bg-white focus:border-[#005BAC] focus:ring-1 focus:ring-[#005BAC] transition-colors"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 cursor-pointer"
                    title={showPassword ? '隐藏密码' : '显示密码'}
                  >
                    {showPassword ? (
                      <EyeOff className="w-4 h-4" />
                    ) : (
                      <Eye className="w-4 h-4" />
                    )}
                  </button>
                </div>
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 px-4 bg-[#005BAC] hover:bg-[#004488] disabled:bg-[#005BAC]/60 text-white font-semibold text-sm rounded-[2px] transition-colors flex items-center justify-center gap-2 cursor-pointer shadow-sm"
              >
                <span>{loading ? '正在验证身份...' : '安全登录'}</span>
                {!loading && <ArrowRight className="w-4 h-4" />}
              </button>

              {wecomReady && (
                <button
                  type="button"
                  disabled={wecomLoading}
                  onClick={handleWecomLogin}
                  className="w-full py-2.5 px-4 bg-[#07C160]/10 hover:bg-[#07C160]/15 border border-[#07C160]/40 text-[#068E46] font-medium text-sm rounded-[2px] transition-colors flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>{wecomLoading ? '正在跳转企业微信...' : '企业微信扫码 / 免登'}</span>
                </button>
              )}
            </form>

            {/* 可折叠预置测试账号面板（仅 demoMode 启用时展示） */}
            {demoMode && (
              <div className="mt-6 pt-4 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setShowDemo(!showDemo)}
                  className="w-full flex items-center justify-between text-xs text-slate-500 hover:text-[#005BAC] py-1 cursor-pointer transition-colors"
                >
                  <span>查看预置验收测试账号（统一初始密码：Erp@2026）</span>
                  {showDemo ? (
                    <ChevronUp className="w-4 h-4" />
                  ) : (
                    <ChevronDown className="w-4 h-4" />
                  )}
                </button>
                {showDemo && (
                  <div className="mt-2.5 space-y-1.5 bg-[#F4F6F9] rounded-[2px] p-2.5 border border-slate-200 text-xs max-h-60 overflow-y-auto">
                    {DEMO_ACCOUNTS.map((acc) => (
                      <div
                        key={acc.username}
                        onClick={() => {
                          setUsername(acc.username);
                          setPassword('Erp@2026');
                        }}
                        className="flex flex-col p-2 rounded-[2px] hover:bg-white cursor-pointer border border-transparent hover:border-[#005BAC]/40 transition-colors"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold text-[#005BAC]">
                            {acc.username}
                          </span>
                          <span className="px-1.5 py-0.5 rounded-[2px] bg-[#005BAC]/10 text-[#005BAC] text-[11px] font-medium">
                            {acc.role}
                          </span>
                        </div>
                        <span className="text-slate-500 mt-0.5 text-[11px]">{acc.desc}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </main>

      {/* 底部深海蓝企业页脚条（呼应科瑞官网 #031836 页脚） */}
      <footer className="bg-[#031836] text-slate-400 px-4 sm:px-10 py-3 text-[11px] flex flex-wrap items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 text-slate-300">
          <ColibriWingMark variant="white" className="w-4 h-4 opacity-80" />
          <span>深圳科瑞技术股份有限公司 · 工程师资源调度与工时绩效结算系统</span>
        </div>
        <div className="font-mono text-slate-400/80">
          INTERNAL MANAGEMENT SYSTEM · STRICT RBAC & AUDIT LOGGING
        </div>
      </footer>
    </div>
  );
};
