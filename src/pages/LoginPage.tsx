import React, { useEffect, useRef, useState } from 'react';
import {
  Lock,
  User,
  ChevronDown,
  ChevronUp,
  AlertCircle,
  ArrowRight,
  Eye,
  EyeOff,
} from 'lucide-react';
import { apiFetch, setToken, type CurrentUser } from '../api';
import heroBg from '../assets/smart-mfg-hero.jpg';
import colibriLogoWhite from '../assets/colibri-logo-white.png';
import './LoginPage.css';

interface LoginPageProps {
  onLoginSuccess: (user: CurrentUser) => void;
  envLabel?: string;
  demoMode?: boolean;
  version?: string;
  wecomError?: string;
}

const SAVED_USER_KEY = 'ers_saved_username';

const DEMO_ACCOUNTS = [
  { username: 'admin', role: '系统管理员', desc: '全局配置、账号RBAC、解锁重刷考勤快照、审计日志' },
  { username: 'dispatcher', role: '资源调度岗', desc: '全员负荷、Core借用审批、跨项目超派工协调' },
  { username: 'pm_chen', role: 'PM', desc: '立项建组、模板套用、派工登记、报工一审与批量代报' },
  { username: 'hr', role: 'HR', desc: '考勤CSV导入、钉钉核对、锁定快照、月度盈亏与绩效确认' },
  { username: 'eng_lin', role: 'Core 工程师（林致远）', desc: '资深工程师、绑定新能源锂电，仅看本人项目与报工' },
  { username: 'eng_zhou', role: '浮动工程师（周浩然）', desc: '工程师（机械），含跨项目超派工待协调示例，仅看本人数据' },
];

const HUD_TOPICS = [
  {
    key: 'scheduling',
    label: '主计划调度',
    tag: 'PRECISION SCHEDULING',
    title: '智能人岗主计划与周派工',
    desc: '按项目阶段与技能等级滚动测算供需缺口，超容量自动标红提醒。',
  },
  {
    key: 'attendance',
    label: '钉钉考勤核对',
    tag: 'ATTENDANCE RECONCILIATION',
    title: '钉钉考勤逐日自动比对',
    desc: '支持钉钉原始考勤比对，缺卡、工时偏差自动标红核实。',
  },
  {
    key: 'settlement',
    label: '月度绩效结算',
    tag: 'COST & PERFORMANCE',
    title: '项目成本与个人月度绩效闭环',
    desc: '有效报工、加班倍率与质量归档统一汇总，自动生成月度盈亏表。',
  },
] as const;

type EmblemMode = 'idle' | 'user' | 'pwd' | 'ok';

const EMBLEM_LABELS: Record<EmblemMode, string> = {
  idle: '待命就绪',
  user: '识别账号中',
  pwd: '密钥校验中',
  ok: '认证通过',
};

export const LoginPage: React.FC<LoginPageProps> = ({
  onLoginSuccess,
  envLabel = '',
  demoMode = false,
  version = 'v2.6.3',
  wecomError = '',
}) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [rememberUser, setRememberUser] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [capsLock, setCapsLock] = useState(false);
  const [loading, setLoading] = useState(false);
  const [wecomLoading, setWecomLoading] = useState(false);
  const [wecomReady, setWecomReady] = useState(false);
  const [error, setError] = useState(wecomError);
  const [showDemo, setShowDemo] = useState(false);
  const [activeHudIdx, setActiveHudIdx] = useState(0);
  const [emblemMode, setEmblemMode] = useState<EmblemMode>('idle');
  const [emblemPulse, setEmblemPulse] = useState(false);

  const dockRef = useRef<HTMLDivElement>(null);
  const photoWrapRef = useRef<HTMLDivElement>(null);
  const usernameInputRef = useRef<HTMLInputElement>(null);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const blurTimerRef = useRef<number | null>(null);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(SAVED_USER_KEY);
      if (saved) {
        setUsername(saved);
        setRememberUser(true);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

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

  useEffect(() => {
    const isCoarsePointer = window.matchMedia?.('(pointer: coarse)')?.matches;
    const onMouseMove = (e: MouseEvent) => {
      const dock = dockRef.current;
      if (dock) {
        const rect = dock.getBoundingClientRect();
        dock.style.setProperty('--mx', `${e.clientX - rect.left}px`);
        dock.style.setProperty('--my', `${e.clientY - rect.top}px`);
      }
      const photoWrap = photoWrapRef.current;
      if (photoWrap && !isCoarsePointer) {
        const dx = (e.clientX / (window.innerWidth || 1) - 0.5) * -18;
        const dy = (e.clientY / (window.innerHeight || 1) - 0.5) * -14;
        photoWrap.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
      }
    };
    window.addEventListener('mousemove', onMouseMove);
    return () => {
      window.removeEventListener('mousemove', onMouseMove);
      if (pulseTimerRef.current) window.clearTimeout(pulseTimerRef.current);
      if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
    };
  }, []);

  const triggerPulse = () => {
    setEmblemPulse(true);
    if (pulseTimerRef.current) window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => setEmblemPulse(false), 140);
  };

  const resetEmblemIfIdle = () => {
    if (blurTimerRef.current) window.clearTimeout(blurTimerRef.current);
    blurTimerRef.current = window.setTimeout(() => {
      const active = document.activeElement;
      if (active !== usernameInputRef.current && active !== passwordInputRef.current) {
        setEmblemMode((prev) => (prev === 'ok' ? 'ok' : 'idle'));
      }
    }, 50);
  };

  const handleCapsCheck = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (typeof e.getModifierState === 'function') {
      setCapsLock(e.getModifierState('CapsLock'));
    }
  };

  const moveBtnSheen = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    e.currentTarget.style.setProperty('--bx', `${e.clientX - rect.left}px`);
    e.currentTarget.style.setProperty('--by', `${e.clientY - rect.top}px`);
  };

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
      const rawText = await res.text();
      let data: any = null;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }
      if (!res.ok || !data?.authUrl) {
        throw new Error(data?.error || `获取企业微信登录链接失败 (${res.status})`);
      }
      window.location.href = data.authUrl;
    } catch (err: any) {
      setError(err?.message || '企业微信登录暂不可用');
      setWecomLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const trimmedUser = username.trim();
    if (!trimmedUser || !password) {
      setError('请输入登录账号和密码');
      return;
    }

    try {
      if (rememberUser) localStorage.setItem(SAVED_USER_KEY, trimmedUser);
      else localStorage.removeItem(SAVED_USER_KEY);
    } catch {
      // ignore storage errors
    }

    setLoading(true);
    setEmblemMode('pwd');
    try {
      const res = await apiFetch<{ token: string; user: CurrentUser }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: trimmedUser, password }),
      });
      setEmblemMode('ok');
      setToken(res.token);
      onLoginSuccess(res.user);
    } catch (err: any) {
      setEmblemMode('idle');
      setError(err?.message || '登录失败，请检查账号和密码');
    } finally {
      setLoading(false);
    }
  };

  const activeTopic = HUD_TOPICS[activeHudIdx];

  return (
    <div className="login-holo-page">
      {/* 全屏智造实景背景与视差层 */}
      <div ref={photoWrapRef} className="login-holo-photo-wrap" aria-hidden="true">
        <img
          src={heroBg}
          alt="科瑞智能制造工程交付实景"
          className="login-holo-photo-bg"
        />
      </div>
      <div className="login-holo-photo-scrim" aria-hidden="true" />
      <div className="login-holo-scan-beam" aria-hidden="true" />

      <main className="login-holo-scene-shell">
        {/* 左侧：品牌视觉与核心能力展示 */}
        <section className="login-holo-left">
          <div className="login-holo-logo-ring" aria-hidden="true">
            <div className="login-holo-ring-spin" />
            <div className="login-holo-logo-inner">
              <img src={colibriLogoWhite} alt="科瑞技术" />
            </div>
          </div>

          <div className="login-holo-hero-head">
            <div className="login-holo-hero-eyebrow">COLIBRI · SMART MANUFACTURING</div>
            <h1 className="login-holo-hero-h1">成就智造典范</h1>
            <p className="login-holo-hero-sub">
              工程师资源调度 · 工时核算 · 月度绩效结算一体化平台
            </p>
          </div>

          <div className="login-holo-reticles">
            {HUD_TOPICS.map((topic, idx) => {
              const isActive = idx === activeHudIdx;
              return (
                <button
                  key={topic.key}
                  type="button"
                  onClick={() => setActiveHudIdx(idx)}
                  className={`login-holo-reticle-btn ${isActive ? 'active' : ''}`}
                >
                  <span className="login-holo-reticle-dot" />
                  <span>{topic.label}</span>
                </button>
              );
            })}
          </div>

          <div className="login-holo-hud-card">
            <div className="login-holo-hud-tag">{activeTopic.tag}</div>
            <div className="login-holo-hud-title">{activeTopic.title}</div>
            <div className="login-holo-hud-desc">{activeTopic.desc}</div>
          </div>
        </section>

        {/* 右侧：悬浮玻璃认证舱 */}
        <aside className="login-holo-dock-wrap">
          <div ref={dockRef} className="login-holo-glass-dock">
            <div className="login-holo-dock-beam" aria-hidden="true" />
            <span className="login-holo-corner-tick tl" aria-hidden="true" />
            <span className="login-holo-corner-tick tr" aria-hidden="true" />
            <span className="login-holo-corner-tick bl" aria-hidden="true" />
            <span className="login-holo-corner-tick br" aria-hidden="true" />

            <div className="login-holo-dock-inner">
              {/* 品牌头 + 实时联动状态徽章 */}
              <div className="login-holo-dock-brand">
                <div className="login-holo-logo-lockup">
                  <div className="login-holo-logo-box">
                    <img src={colibriLogoWhite} alt="科瑞技术" />
                  </div>
                  <div>
                    <div className="login-holo-logo-zh">科瑞技术</div>
                    <div className="login-holo-logo-en">COLIBRI TECHNOLOGIES</div>
                  </div>
                </div>

                <div
                  className={`login-holo-status-emblem state-${emblemMode} ${
                    emblemPulse ? 'state-pulse' : ''
                  }`}
                  title="输入状态实时联动"
                >
                  <svg viewBox="0 0 44 44" fill="none" className="login-holo-emblem-svg" aria-hidden="true">
                    <circle
                      cx="22"
                      cy="22"
                      r="19"
                      stroke="rgba(56,189,248,0.32)"
                      strokeWidth="1.5"
                      strokeDasharray="4 4"
                      className="login-holo-emblem-outer"
                    />
                    <circle
                      cx="22"
                      cy="22"
                      r="14"
                      stroke="#38BDF8"
                      strokeWidth="1.7"
                      strokeDasharray="28 18"
                      strokeLinecap="round"
                      className="login-holo-emblem-inner"
                    />
                    <path
                      d="M17.5 21.5v-2.2a4.5 4.5 0 0 1 9 0v2.2"
                      stroke="#38BDF8"
                      strokeWidth="1.7"
                      strokeLinecap="round"
                      className="login-holo-emblem-lock"
                    />
                    <rect
                      x="15.5"
                      y="21.5"
                      width="13"
                      height="9.5"
                      rx="2.5"
                      stroke="#38BDF8"
                      strokeWidth="1.7"
                      className="login-holo-emblem-lock"
                    />
                    <path
                      d="M16 22.5l4 4 8-8"
                      stroke="#10B981"
                      strokeWidth="2.3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="login-holo-emblem-check"
                    />
                  </svg>
                  <span className="login-holo-emblem-label">{EMBLEM_LABELS[emblemMode]}</span>
                </div>
              </div>

              <div className="login-holo-title-row">
                <div>
                  <h2 className="login-holo-title">企业账号登录</h2>
                  <p className="login-holo-sub">工程师资源调度与工时绩效结算系统</p>
                </div>
                {envLabel && <span className="login-holo-env-pill">{envLabel}</span>}
              </div>

              <form onSubmit={handleSubmit} className="login-holo-form">
                {error && (
                  <div className="login-holo-feedback err" role="alert">
                    <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                    <span>{error}</span>
                  </div>
                )}

                <div className="login-holo-field">
                  <label htmlFor="login-username">登录账号</label>
                  <div className="login-holo-input-wrap">
                    <User className="login-holo-field-icon" />
                    <input
                      ref={usernameInputRef}
                      id="login-username"
                      type="text"
                      autoComplete="username"
                      required
                      value={username}
                      onChange={(e) => {
                        setUsername(e.target.value);
                        triggerPulse();
                      }}
                      onFocus={() => setEmblemMode('user')}
                      onBlur={resetEmblemIfIdle}
                      placeholder="请输入企业账号（如工号或拼音账号）"
                    />
                    <span className="login-holo-focus-line" />
                  </div>
                </div>

                <div className="login-holo-field">
                  <div className="login-holo-label-row">
                    <label htmlFor="login-password">登录密码</label>
                    {capsLock && (
                      <span className="login-holo-caps-pill">已开启大写锁定 (Caps Lock)</span>
                    )}
                  </div>
                  <div className="login-holo-input-wrap">
                    <Lock className="login-holo-field-icon" />
                    <input
                      ref={passwordInputRef}
                      id="login-password"
                      type={showPassword ? 'text' : 'password'}
                      autoComplete="current-password"
                      required
                      value={password}
                      onChange={(e) => {
                        setPassword(e.target.value);
                        triggerPulse();
                      }}
                      onFocus={() => setEmblemMode('pwd')}
                      onKeyDown={handleCapsCheck}
                      onKeyUp={handleCapsCheck}
                      onBlur={() => {
                        setCapsLock(false);
                        resetEmblemIfIdle();
                      }}
                      placeholder="请输入密码"
                    />
                    <span className="login-holo-focus-line" />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      className="login-holo-eye-btn"
                      aria-label={showPassword ? '隐藏密码' : '显示密码'}
                      title={showPassword ? '隐藏密码' : '显示密码'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div className="login-holo-options-row">
                  <label className="login-holo-remember-label">
                    <input
                      type="checkbox"
                      checked={rememberUser}
                      onChange={(e) => setRememberUser(e.target.checked)}
                    />
                    <span>记住登录账号</span>
                  </label>
                  <span className="login-holo-version-chip">{version || 'v2.6.3'}</span>
                </div>

                <button
                  type="submit"
                  disabled={loading}
                  onMouseMove={moveBtnSheen}
                  className="login-holo-submit-btn"
                >
                  <span className="login-holo-btn-sheen" />
                  <span className="login-holo-btn-sweep" />
                  <span>{loading ? '正在验证身份...' : '安全登录'}</span>
                  {!loading && <ArrowRight className="login-holo-btn-arrow" />}
                </button>

                {wecomReady && (
                  <>
                    <div className="login-holo-auth-divider" aria-hidden="true">
                      <span>或</span>
                    </div>
                    <button
                      type="button"
                      disabled={wecomLoading}
                      onClick={handleWecomLogin}
                      className="login-holo-wecom-btn"
                    >
                      <span>{wecomLoading ? '正在跳转企业微信...' : '企业微信扫码 / 免登'}</span>
                    </button>
                  </>
                )}

                {demoMode && (
                  <div className="login-holo-demo-box">
                    <button
                      type="button"
                      onClick={() => setShowDemo((prev) => !prev)}
                      className="login-holo-demo-toggle"
                    >
                      <span>查看预置验收测试账号（统一初始密码：Erp@2026）</span>
                      {showDemo ? (
                        <ChevronUp className="w-4 h-4" />
                      ) : (
                        <ChevronDown className="w-4 h-4" />
                      )}
                    </button>
                    {showDemo && (
                      <div className="login-holo-demo-list">
                        {DEMO_ACCOUNTS.map((acc) => (
                          <button
                            key={acc.username}
                            type="button"
                            onClick={() => {
                              setUsername(acc.username);
                              setPassword('Erp@2026');
                              triggerPulse();
                              setEmblemMode('user');
                            }}
                            className="login-holo-demo-item"
                          >
                            <div className="login-holo-demo-head">
                              <span className="login-holo-demo-user">{acc.username}</span>
                              <span className="login-holo-demo-role">{acc.role}</span>
                            </div>
                            <span className="login-holo-demo-desc">{acc.desc}</span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </form>

              <div className="login-holo-dock-foot">
                深圳科瑞技术股份有限公司 · 智能制造工程数字平台
              </div>
            </div>
          </div>
        </aside>
      </main>
    </div>
  );
};
