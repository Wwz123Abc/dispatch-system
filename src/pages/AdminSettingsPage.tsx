import React, { useEffect, useRef, useState } from 'react';
import { Shield, Plus, Save, Trash2, Download, Edit3, KeyRound, Search, X, Database, Clock, AlertTriangle, Copy, ChevronDown, ChevronUp } from 'lucide-react';
import { apiFetch, downloadCsv } from '../api';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import { WecomDeptTreePicker } from '../components/WecomDeptTreePicker';
import { WecomPendingImportTable } from '../components/WecomPendingImportTable';
import {
  ROLE_LABELS,
  PROJECT_CATEGORIES,
  JOB_ROLES,
  EXP_LEVELS,
  calcStandardRate,
  getLocalDateStr,
  type UserRole,
} from '../shared/domain';

export const AdminSettingsPage: React.FC = () => {
  const [tab, setTab] = useState<'users' | 'benchmarks' | 'templates' | 'business-lines' | 'stage-templates' | 'logs' | 'error-logs' | 'backups' | 'wecom' | 'ai-llm'>('users');
  const [aiForm, setAiForm] = useState({
    enabled: false,
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    hasApiKey: false,
    apiKeyMasked: '',
    modelName: 'deepseek-chat',
    timeoutMs: 15000,
  });
  const [aiSaving, setAiSaving] = useState(false);
  const [aiTesting, setAiTesting] = useState(false);
  const [aiTestResult, setAiTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [aiLogs, setAiLogs] = useState<any[]>([]);
  const [aiLogsTotal, setAiLogsTotal] = useState(0);
  const [aiLogsStats, setAiLogsStats] = useState<{ totalQuestions: number; uniqueUsers: number }>({
    totalQuestions: 0,
    uniqueUsers: 0,
  });
  const [aiLogRole, setAiLogRole] = useState('');
  const [aiLogMode, setAiLogMode] = useState('');
  const [aiLogKw, setAiLogKw] = useState('');
  const [aiLogPage, setAiLogPage] = useState(0);
  const [aiLogsLoading, setAiLogsLoading] = useState(false);
  const [backups, setBackups] = useState<any[]>([]);
  const [backupConfig, setBackupConfig] = useState<any>(null);
  const [creatingBackup, setCreatingBackup] = useState(false);
  const [wecomForm, setWecomForm] = useState({
    enabled: false,
    corpId: '',
    agentId: '',
    appSecret: '',
    hasSecret: false,
    baseUrl: 'https://dispatch.colibri.com.cn:15081',
    verifyFilename: '',
    verifyContent: '',
    syncDeptIds: [] as number[],
    notifyEnabled: true,
    remindFridayEnabled: true,
    remindFridayHour: 16,
    remindMonthendEnabled: true,
    remindMonthendHour: 10,
  });
  const [wecomLogs, setWecomLogs] = useState<any[]>([]);
  const [wecomDepts, setWecomDepts] = useState<any[]>([]);
  const [wecomPreview, setWecomPreview] = useState<any>(null);
  const [resignedCheckedIds, setResignedCheckedIds] = useState<number[]>([]);
  const [wecomBusy, setWecomBusy] = useState(false);
  const [users, setUsers] = useState<any[]>([]);
  const [engineers, setEngineers] = useState<any[]>([]);
  const [benchmarks, setBenchmarks] = useState<any[]>([]);
  const [templates, setTemplates] = useState<any[]>([]);
  const [templateSets, setTemplateSets] = useState<any[]>([]);
  const [newSetForm, setNewSetForm] = useState({
    name: '',
    description: '',
    defaultProjectCategory: '技术研发类',
    copyFrom: '',
  });
  const [businessLines, setBusinessLines] = useState<any[]>([]);
  const [newBiz, setNewBiz] = useState({ name: '', description: '' });
  const [stageCat, setStageCat] = useState<string>('技术研发类');
  const [stageCategories, setStageCategories] = useState<
    { name: string; stageCount: number; projectCount: number; templateSetCount: number; isBuiltin: boolean }[]
  >(
    PROJECT_CATEGORIES.map((name) => ({
      name,
      stageCount: 0,
      projectCount: 0,
      templateSetCount: 0,
      isBuiltin: true,
    }))
  );
  const [newStageCatForm, setNewStageCatForm] = useState({ name: '', copyFrom: '' });
  const [allStageTemplates, setAllStageTemplates] = useState<any[]>([]);
  const [editingStages, setEditingStages] = useState<{ stageName: string; notes: string }[]>([]);
  const [newStageName, setNewStageName] = useState('');
  const [tplFilter, setTplFilter] = useState<string>('ALL');
  const [newTpl, setNewTpl] = useState({
    templateCategory: 'A类-全新研发',
    jobRole: '机械',
    expLevel: '工程师',
    standardHeadcount: 1,
    perPersonHours: 40,
  });
  const [logs, setLogs] = useState<any[]>([]);
  const [logTotal, setLogTotal] = useState(0);
  const [logModules, setLogModules] = useState<string[]>([]);
  const [logModule, setLogModule] = useState('');
  const [logKeyword, setLogKeyword] = useState('');
  const [logPage, setLogPage] = useState(0);
  const [errLogs, setErrLogs] = useState<any[]>([]);
  const [errLogTotal, setErrLogTotal] = useState(0);
  const [errLogModules, setErrLogModules] = useState<string[]>([]);
  const [errLogTypes, setErrLogTypes] = useState<string[]>([]);
  const [errLogSummary, setErrLogSummary] = useState({
    total24h: 0,
    businessBlocked24h: 0,
    authDenied24h: 0,
    serverErrors24h: 0,
  });
  const [errFilterType, setErrFilterType] = useState('');
  const [errFilterMod, setErrFilterMod] = useState('');
  const [errFilterStatus, setErrFilterStatus] = useState('');
  const [errFilterKw, setErrFilterKw] = useState('');
  const [errFilterFrom, setErrFilterFrom] = useState('');
  const [errFilterTo, setErrFilterTo] = useState('');
  const [errLogPage, setErrLogPage] = useState(0);
  const [errExpandedId, setErrExpandedId] = useState<number | null>(null);
  const [errLoading, setErrLoading] = useState(false);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [editUserTarget, setEditUserTarget] = useState<any>(null);
  const [editUserBusy, setEditUserBusy] = useState(false);
  const [editUserForm, setEditUserForm] = useState({
    displayName: '',
    department: '',
    role: 'engineer' as UserRole,
    engineerId: '',
    wecomUserid: '',
    resetPassword: '',
  });
  const [msg, setMsg] = useState('');
  const [deleteUserTarget, setDeleteUserTarget] = useState<any>(null);
  const [deleteUserBusy, setDeleteUserBusy] = useState(false);
  const [deleteUserErr, setDeleteUserErr] = useState('');
  const [deleteUserCanDeactivate, setDeleteUserCanDeactivate] = useState(false);
  const [deleteUserBlockers, setDeleteUserBlockers] = useState<{ label: string; count: number }[]>([]);

  useEffect(() => {
    if (!editUserTarget && !deleteUserTarget) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editUserTarget && !editUserBusy) setEditUserTarget(null);
      if (deleteUserTarget && !deleteUserBusy) setDeleteUserTarget(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editUserTarget, editUserBusy, deleteUserTarget, deleteUserBusy]);

  const [newUser, setNewUser] = useState({
    username: '',
    password: '',
    displayName: '',
    role: 'engineer' as UserRole,
    engineerId: '',
    department: '',
    wecomUserid: '',
  });
  const [userSearch, setUserSearch] = useState('');
  const [userRoleFilter, setUserRoleFilter] = useState<'all' | 'pm_engineer' | 'pm' | 'engineer' | 'admin' | 'dispatcher' | 'hr'>('all');

  const LOG_PAGE_SIZE = 30;
  const loadSeqRef = useRef(0);
  const logSeqRef = useRef(0);
  const errLogSeqRef = useRef(0);
  const aiLogSeqRef = useRef(0);

  const loadLogs = async (page = logPage, mod = logModule, kw = logKeyword) => {
    const seq = ++logSeqRef.current;
    try {
      const params = new URLSearchParams({
        limit: String(LOG_PAGE_SIZE),
        offset: String(page * LOG_PAGE_SIZE),
      });
      if (mod) params.set('module', mod);
      if (kw.trim()) params.set('keyword', kw.trim());
      const lRes = await apiFetch(`/api/audit-logs?${params.toString()}`);
      if (seq !== logSeqRef.current) return;
      setLogs(lRes.logs || []);
      setLogTotal(Number(lRes.total || 0));
      if (Array.isArray(lRes.modules)) setLogModules(lRes.modules);
    } catch (err: any) {
      if (seq !== logSeqRef.current) return;
      setMsg(err?.message || '加载审计日志失败');
    }
  };

  const buildErrorLogParams = (
    page = errLogPage,
    overrides?: {
      eventType?: string;
      module?: string;
      status?: string;
      keyword?: string;
      dateFrom?: string;
      dateTo?: string;
    }
  ) => {
    const params = new URLSearchParams({
      limit: String(LOG_PAGE_SIZE),
      offset: String(page * LOG_PAGE_SIZE),
    });
    const et = overrides?.eventType ?? errFilterType;
    const md = overrides?.module ?? errFilterMod;
    const st = overrides?.status ?? errFilterStatus;
    const kw = (overrides?.keyword ?? errFilterKw).trim();
    const df = overrides?.dateFrom ?? errFilterFrom;
    const dt = overrides?.dateTo ?? errFilterTo;
    if (et) params.set('eventType', et);
    if (md) params.set('module', md);
    if (st) params.set('status', st);
    if (kw) params.set('keyword', kw);
    if (df) params.set('dateFrom', df);
    if (dt) params.set('dateTo', dt);
    return params;
  };

  const loadErrorLogs = async (
    page = errLogPage,
    overrides?: {
      eventType?: string;
      module?: string;
      status?: string;
      keyword?: string;
      dateFrom?: string;
      dateTo?: string;
    }
  ) => {
    setErrLoading(true);
    const seq = ++errLogSeqRef.current;
    try {
      const params = buildErrorLogParams(page, overrides);
      const res = await apiFetch(`/api/error-logs?${params.toString()}`);
      if (seq !== errLogSeqRef.current) return;
      setErrLogs(res.logs || []);
      setErrLogTotal(Number(res.total || 0));
      if (Array.isArray(res.modules)) setErrLogModules(res.modules);
      if (Array.isArray(res.eventTypes)) setErrLogTypes(res.eventTypes);
      if (res.summary) setErrLogSummary(res.summary);
    } catch (err: any) {
      if (seq !== errLogSeqRef.current) return;
      setMsg(err?.message || '加载异常与拦截日志失败');
    } finally {
      if (seq === errLogSeqRef.current) setErrLoading(false);
    }
  };

  const loadWecomConfig = async () => {
    const wxRes = await apiFetch('/api/wecom/config').catch(() => ({ config: null }));
    if (wxRes?.config) {
      setWecomForm((prev) => ({
        ...prev,
        ...wxRes.config,
        appSecret: '',
      }));
    }
  };

  const load = async (targetStageCat?: string) => {
    const seq = ++loadSeqRef.current;
    try {
      const [uRes, eRes, bRes, tRes, tsRes, lRes, blRes, stRes, bkRes, wxLogRes] = await Promise.all([
        apiFetch('/api/users'),
        apiFetch('/api/engineers?scope=basic'),
        apiFetch('/api/benchmarks'),
        apiFetch('/api/templates'),
        apiFetch('/api/template-sets'),
        apiFetch(`/api/audit-logs?limit=${LOG_PAGE_SIZE}&offset=${logPage * LOG_PAGE_SIZE}${logModule ? `&module=${encodeURIComponent(logModule)}` : ''}${logKeyword.trim() ? `&keyword=${encodeURIComponent(logKeyword.trim())}` : ''}`),
        apiFetch('/api/business-lines'),
        apiFetch('/api/stage-templates'),
        apiFetch('/api/admin/backups'),
        apiFetch('/api/wecom/notify-logs?limit=30').catch(() => ({ logs: [] })),
      ]);
      if (seq !== loadSeqRef.current) return;
      setWecomLogs(wxLogRes?.logs || []);
      setBackups(bkRes.backups || []);
      setErrLogPage(0);
      loadErrorLogs(0);
      setBackupConfig(bkRes.config || null);
      setUsers(uRes.users || []);
      setEngineers(eRes.engineers || []);
      setBenchmarks(bRes.benchmarks || []);
      setTemplates(tRes.templates || []);
      const sets = tsRes.templateSets || [];
      setTemplateSets(sets);
      if (sets.length > 0) {
        setNewTpl((prev) =>
          sets.some((s: any) => s.name === prev.templateCategory)
            ? prev
            : { ...prev, templateCategory: sets[0].name }
        );
      }
      setLogs(lRes.logs || []);
      setLogTotal(Number(lRes.total || 0));
      if (Array.isArray(lRes.modules)) setLogModules(lRes.modules);
      setBusinessLines(blRes.businessLines || []);
      const stRows = stRes.stageTemplates || [];
      setAllStageTemplates(stRows);
      const cats = Array.isArray(stRes.categories) && stRes.categories.length > 0
        ? stRes.categories
        : PROJECT_CATEGORIES.map((name) => ({
            name,
            stageCount: stRows.filter((s: any) => s.project_category === name).length,
            projectCount: 0,
            templateSetCount: 0,
            isBuiltin: true,
          }));
      setStageCategories(cats);
      const candidateCat = targetStageCat || stageCat;
      const activeCat = cats.some((c: any) => c.name === candidateCat)
        ? candidateCat
        : cats[0]?.name || '技术研发类';
      if (activeCat !== stageCat) {
        setStageCat(activeCat);
      }
      setEditingStages(
        stRows
          .filter((s: any) => s.project_category === activeCat)
          .map((s: any) => ({ stageName: s.stage_name, notes: s.notes || '' }))
      );
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setMsg(err?.message || '加载系统配置失败');
    }
  };

  const handleCreateStageCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    const catName = newStageCatForm.name.trim();
    if (!catName) return;
    setMsg('');
    try {
      const res = await apiFetch('/api/stage-templates/categories', {
        method: 'POST',
        body: JSON.stringify({
          name: catName,
          copyFrom: newStageCatForm.copyFrom || undefined,
        }),
      });
      setNewStageCatForm({ name: '', copyFrom: '' });
      setStageCat(catName);
      await load(catName);
      setMsg(`已新增阶段模板分类「${catName}」（初始 ${res.count} 个阶段）`);
    } catch (err: any) {
      setMsg(err?.message || '新增阶段模板分类失败');
    }
  };

  const handleRenameStageCategory = (catName: string) => {
    setDialogConfig({
      title: `重命名阶段模板分类「${catName}」`,
      description: '重命名后将同步更新所有关联项目与岗位模板中的大类引用。',
      confirmText: '确认重命名',
      fields: [
        {
          key: 'newName',
          label: '新分类名称',
          type: 'text',
          required: true,
          defaultValue: catName,
        },
      ],
      onConfirm: async (vals) => {
        const nextName = String(vals.newName || '').trim();
        if (!nextName || nextName === catName) return;
        setMsg('');
        try {
          await apiFetch(`/api/stage-templates/${encodeURIComponent(catName)}/rename`, {
            method: 'PATCH',
            body: JSON.stringify({ newName: nextName }),
          });
          setStageCat(nextName);
          await load(nextName);
          setMsg(`已将阶段模板分类「${catName}」重命名为「${nextName}」`);
        } catch (err: any) {
          setMsg(err?.message || '重命名失败');
          throw err;
        }
      },
    });
  };

  const handleDeleteStageCategory = (cat: { name: string; stageCount: number }) => {
    setDialogConfig({
      title: `删除阶段模板分类「${cat.name}」`,
      description: `确认删除自定义阶段模板分类「${cat.name}」（共 ${cat.stageCount} 个阶段）？若已有项目或岗位模板引用将被拦截。`,
      confirmText: '确认删除',
      tone: 'rose',
      onConfirm: async () => {
        setMsg('');
        try {
          await apiFetch(`/api/stage-templates/${encodeURIComponent(cat.name)}`, {
            method: 'DELETE',
          });
          const nextCat = stageCat === cat.name ? '技术研发类' : stageCat;
          setStageCat(nextCat);
          await load(nextCat);
          setMsg(`已删除阶段模板分类「${cat.name}」`);
        } catch (err: any) {
          setMsg(err?.message || '删除阶段模板分类失败');
          throw err;
        }
      },
    });
  };

  const handleCreateTemplateSet = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      const res = await apiFetch('/api/template-sets', {
        method: 'POST',
        body: JSON.stringify(newSetForm),
      });
      const createdName = res.name;
      setNewSetForm({
        name: '',
        description: '',
        defaultProjectCategory: '技术研发类',
        copyFrom: '',
      });
      setTplFilter(createdName);
      setNewTpl((prev) => ({ ...prev, templateCategory: createdName }));
      await load();
      setMsg(
        `整套模板「${createdName}」创建成功${
          res.copiedRows > 0 ? `（已复制 ${res.copiedRows} 条岗位明细）` : ''
        }`
      );
    } catch (err: any) {
      setMsg(err?.message || '新建模板失败');
    }
  };

  const loadAiLogs = async (
    page = aiLogPage,
    overrideRole = aiLogRole,
    overrideMode = aiLogMode
  ) => {
    const seq = ++aiLogSeqRef.current;
    setAiLogsLoading(true);
    try {
      const qs = new URLSearchParams({
        limit: '20',
        offset: String(page * 20),
        ...(overrideRole ? { role: overrideRole } : {}),
        ...(overrideMode ? { sourceMode: overrideMode } : {}),
        ...(aiLogKw.trim() ? { keyword: aiLogKw.trim() } : {}),
      });
      const res = await apiFetch<{ total: number; stats: any; logs: any[] }>(
        `/api/ai-assistant/admin/logs?${qs.toString()}`
      );
      if (seq !== aiLogSeqRef.current) return;
      setAiLogs(res.logs || []);
      setAiLogsTotal(Number(res.total || 0));
      if (res.stats) setAiLogsStats(res.stats);
    } catch (err: any) {
      if (seq !== aiLogSeqRef.current) return;
      setMsg(err?.message || '查询 AI 对话日志失败');
    } finally {
      if (seq === aiLogSeqRef.current) setAiLogsLoading(false);
    }
  };

  const handleRenameTemplateSet = (s: any) => {
    setDialogConfig({
      title: `编辑岗位模板「${s.name}」`,
      description: '可修改模板名称与默认关联项目大类（将同步更新关联岗位明细）。',
      confirmText: '保存修改',
      fields: [
        {
          key: 'name',
          label: '模板名称',
          type: 'text',
          required: true,
          defaultValue: s.name,
        },
        {
          key: 'defaultProjectCategory',
          label: '默认项目大类',
          type: 'select',
          required: true,
          defaultValue: s.default_project_category || '技术研发类',
          options: Array.from(
            new Set([
              ...PROJECT_CATEGORIES,
              ...allStageTemplates.map((st: any) => st.project_category).filter(Boolean),
            ])
          ).map((c: string) => ({ value: c, label: c })),
        },
      ],
      onConfirm: async (vals) => {
        const nextName = (vals.name || '').trim();
        const nextCat = vals.defaultProjectCategory || s.default_project_category || '技术研发类';
        if (!nextName) return;
        setMsg('');
        try {
          await apiFetch(`/api/template-sets/${s.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ name: nextName, defaultProjectCategory: nextCat }),
          });
          if (tplFilter === s.name) setTplFilter(nextName);
          if (newTpl.templateCategory === s.name) {
            setNewTpl((prev) => ({ ...prev, templateCategory: nextName }));
          }
          await load();
          setMsg(`模板「${nextName}」已更新`);
        } catch (err: any) {
          setMsg(err?.message || '更新失败');
          throw err;
        }
      },
    });
  };

  const handleDeleteTemplateSet = (s: any) => {
    setDialogConfig({
      title: `删除整套模板「${s.name}」`,
      description: `确认删除整套模板「${s.name}」及其全部 ${s.row_count} 条明细行？若已有项目引用将被自动拦截。`,
      confirmText: '确认删除',
      tone: 'rose',
      onConfirm: async () => {
        setMsg('');
        try {
          await apiFetch(`/api/template-sets/${s.id}`, { method: 'DELETE' });
          if (tplFilter === s.name) setTplFilter('ALL');
          await load();
          setMsg(`整套模板「${s.name}」已删除`);
        } catch (err: any) {
          setMsg(err?.message || '删除整套模板失败');
          throw err;
        }
      },
    });
  };

  const handleAddTemplate = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    const hc = Math.max(1, Number(newTpl.standardHeadcount || 1));
    const pph = Math.max(0, Number(newTpl.perPersonHours || 0));
    const totalHours = Math.round(hc * pph * 10) / 10;
    try {
      await apiFetch('/api/templates', {
        method: 'POST',
        body: JSON.stringify({
          templateCategory: newTpl.templateCategory,
          jobRole: newTpl.jobRole,
          expLevel: newTpl.expLevel,
          standardHeadcount: hc,
          standardHours: totalHours,
        }),
      });
      await load();
      setMsg('模板明细行已添加');
    } catch (err: any) {
      setMsg(err?.message || '添加模板明细失败');
    }
  };

  const handleEditTemplate = (t: any) => {
    const curHc = Math.max(1, Number(t.standard_headcount || 1));
    const curPph =
      t.per_person_hours !== undefined
        ? Number(t.per_person_hours)
        : Math.round((Number(t.standard_hours || 0) / curHc) * 10) / 10;
    setDialogConfig({
      title: `编辑模板明细 · ${t.template_category}`,
      description: `${t.job_role} · ${t.exp_level}（修改人数与人均工时后自动重算总工时与估算成本）`,
      confirmText: '保存修改',
      fields: [
        {
          key: 'standardHeadcount',
          label: '标准人数 *',
          type: 'number',
          required: true,
          defaultValue: String(curHc),
        },
        {
          key: 'perPersonHours',
          label: '人均工时 (h) *',
          type: 'number',
          required: true,
          defaultValue: String(curPph),
        },
      ],
      onConfirm: async (vals) => {
        setMsg('');
        const hc = Math.max(1, Number(vals.standardHeadcount || 1));
        const pph = Math.max(0, Number(vals.perPersonHours || 0));
        const totalHours = Math.round(hc * pph * 10) / 10;
        try {
          await apiFetch(`/api/templates/${t.id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              standardHeadcount: hc,
              standardHours: totalHours,
            }),
          });
          await load();
          setMsg(`已更新 ${t.job_role}-${t.exp_level}（${hc}人 / ${totalHours}h）`);
        } catch (err: any) {
          setMsg(err?.message || '修改模板明细失败');
          throw err;
        }
      },
    });
  };

  const handleDeleteTemplate = (id: number) => {
    setDialogConfig({
      title: '删除岗位模板明细',
      description: '确认删除该条岗位模板明细行？此操作不可撤销。',
      confirmText: '确认删除',
      tone: 'rose',
      onConfirm: async () => {
        setMsg('');
        try {
          await apiFetch(`/api/templates/${id}`, { method: 'DELETE' });
          await load();
          setMsg('模板明细行已删除');
        } catch (err: any) {
          setMsg(err?.message || '删除模板明细失败');
          throw err;
        }
      },
    });
  };

  useEffect(() => {
    void loadWecomConfig();
    apiFetch('/api/ai-llm/config')
      .then((res) => {
        if (res?.config) {
          setAiForm({
            enabled: Boolean(res.config.enabled),
            apiBaseUrl: res.config.apiBaseUrl || 'https://api.deepseek.com/v1',
            apiKey: '',
            hasApiKey: Boolean(res.config.hasApiKey),
            apiKeyMasked: res.config.apiKeyMasked || '',
            modelName: res.config.modelName || 'deepseek-chat',
            timeoutMs: Number(res.config.timeoutMs || 15000),
          });
        }
      })
      .catch(() => {});
    void load();
  }, []);

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setMsg('');
    try {
      await apiFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          ...newUser,
          engineerId: newUser.engineerId ? Number(newUser.engineerId) : null,
        }),
      });
      setNewUser({
        username: '',
        password: '',
        displayName: '',
        role: 'engineer',
        engineerId: '',
        department: '',
        wecomUserid: '',
      });
      await load();
      setMsg('账号创建成功');
    } catch (err: any) {
      setMsg(err?.message || '创建失败');
    }
  };

  const handleToggleUser = async (u: any) => {
    setMsg('');
    try {
      await apiFetch(`/api/users/${u.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !u.is_active }),
      });
      await load();
      setMsg(`账号 ${u.username} 已${u.is_active ? '停用' : '启用'}`);
    } catch (err: any) {
      setMsg(err?.message || '切换账号状态失败');
    }
  };

  const openEditUser = (u: any) => {
    setEditUserTarget(u);
    setEditUserForm({
      displayName: u.display_name || '',
      department: u.department || '',
      role: u.role as UserRole,
      engineerId: u.engineer_id ? String(u.engineer_id) : '',
      wecomUserid: u.wecom_userid || '',
      resetPassword: '',
    });
  };

  const handleSaveEditUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editUserTarget || editUserBusy) return;
    setMsg('');
    setEditUserBusy(true);
    try {
      await apiFetch(`/api/users/${editUserTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          displayName: editUserForm.displayName,
          department: editUserForm.department,
          role: editUserForm.role,
          engineerId: editUserForm.engineerId ? Number(editUserForm.engineerId) : null,
          wecomUserid: editUserForm.wecomUserid.trim(),
          resetPassword: editUserForm.resetPassword.trim() || undefined,
        }),
      });
      setEditUserTarget(null);
      await load();
      setMsg(
        `账号 ${editUserTarget.username} 已更新${
          editUserForm.resetPassword.trim() ? '（含密码重置）' : ''
        }`
      );
    } catch (err: any) {
      setMsg(err?.message || '更新账号失败');
    } finally {
      setEditUserBusy(false);
    }
  };

  const handleSaveBenchmarks = async () => {
    setMsg('');
    try {
      await apiFetch('/api/benchmarks', {
        method: 'PUT',
        body: JSON.stringify({ items: benchmarks }),
      });
      await load();
      setMsg('等级基准工价与目标利用率已保存');
    } catch (err: any) {
      setMsg(err?.message || '保存基准配置失败');
    }
  };

  return (
    <>
      {msg && (
        <div className="m-0! fixed top-4 right-4 z-[60] max-w-md shadow-lg flex items-center justify-between gap-3 p-3.5 bg-indigo-50 border border-indigo-200 text-indigo-800 rounded-xl text-xs">
          <span>{msg}</span>
          <button onClick={() => setMsg('')} className="underline cursor-pointer shrink-0">
            关闭
          </button>
        </div>
      )}
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900 flex items-center gap-2">
            <Shield className="w-5 h-5 text-indigo-600" />
            系统管理与 RBAC 权限中心
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            仅系统管理员可见：维护企业登录账号、角色权限绑定、等级基准配置、模板库与全链路审计日志
          </p>
        </div>
        <button
          onClick={() =>
            downloadCsv(
              '/api/admin/backup-db',
              `ers_backup_${getLocalDateStr()}.sqlite`
            ).catch((err: any) => setMsg(err?.message || '备份下载失败'))
          }
          className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-slate-800 hover:bg-slate-900 text-white text-xs font-medium rounded-lg cursor-pointer"
        >
          <Download className="w-3.5 h-3.5" />
          一键备份数据库 (.sqlite)
        </button>
      </div>

      <div className="flex gap-1.5 sm:gap-2 overflow-x-auto whitespace-nowrap no-scrollbar border-b border-slate-200 text-xs sm:text-sm">
        {[
          { key: 'users', label: `账号与 RBAC (${users.length})` },
          { key: 'benchmarks', label: '等级工价与利用率基准' },
          { key: 'templates', label: `岗位模板库 (${templates.length})` },
          { key: 'business-lines', label: `业务线字典 (${businessLines.length})` },
          { key: 'stage-templates', label: '默认阶段模板' },
          { key: 'logs', label: `全链路审计日志 (${logTotal || logs.length})` },
          {
            key: 'error-logs',
            label: `异常与拦截日志 (${errLogSummary.total24h > 0 ? `24h:${errLogSummary.total24h}` : errLogTotal})`,
          },
          { key: 'backups', label: `数据库备份 (${backups.length})` },
          { key: 'wecom', label: `企业微信集成${wecomForm.enabled ? ' (已启用)' : ''}` },
          { key: 'ai-llm', label: `AI 大模型解释${aiForm.enabled ? ' (已启用)' : ''}` },
        ].map((t) => (
          <button
            key={t.key}
            onClick={() => setTab(t.key as any)}
            className={`px-4 py-2.5 font-medium border-b-2 -mb-px cursor-pointer ${
              tab === t.key
                ? 'border-indigo-600 text-indigo-700'
                : 'border-transparent text-slate-500'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === 'users' && (() => {
        const boundEngUserMap = new Map<number, any>();
        for (const u of users) {
          if (u.engineer_id && Number(u.is_active) === 1) {
            boundEngUserMap.set(Number(u.engineer_id), u);
          }
        }
        const filteredUsers = users.filter((u) => {
          if (userRoleFilter === 'pm_engineer' && !(u.role === 'pm' && u.engineer_id)) return false;
          if (userRoleFilter === 'pm' && !(u.role === 'pm' && !u.engineer_id)) return false;
          if (
            ['engineer', 'admin', 'dispatcher', 'hr'].includes(userRoleFilter) &&
            u.role !== userRoleFilter
          ) {
            return false;
          }
          const q = userSearch.trim().toLowerCase();
          if (!q) return true;
          return (
            String(u.username || '').toLowerCase().includes(q) ||
            String(u.display_name || '').toLowerCase().includes(q) ||
            String(u.department || '').toLowerCase().includes(q) ||
            String(u.engineer_code || '').toLowerCase().includes(q) ||
            String(u.wecom_userid || '').toLowerCase().includes(q)
          );
        });
        const handleQuickPromotePm = (u: any) => {
          setDialogConfig({
            title: `将「${u.display_name} (${u.username})」升为 PM 兼工程师？`,
            description:
              '升级后将保留原工号登录账号、工程师档案单价与企业微信绑定，不产生任何重复账号；该用户重新登录后即可行使项目经理审批权与本人报工。',
            confirmText: '确认升为 PM',
            tone: 'indigo',
            onConfirm: async () => {
              await apiFetch(`/api/users/${u.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ role: 'pm', engineerId: u.engineer_id }),
              });
              await load();
              setMsg(`已将「${u.display_name} (${u.username})」升级为 PM 兼工程师（零重复账号）`);
            },
          });
        };
        return (
        <div className="space-y-4">
          <div className="px-3.5 py-2.5 rounded-xl bg-amber-50/80 border border-amber-200 text-xs text-amber-900">
            <strong>新建「PM 兼工程师」防双号规范：</strong>
            方式一：在「资源档案 → 新增工程师」勾选「一步创建为 PM 兼工程师」；方式二（标准两步法）：先在工程师档案建档（自动生成工号账号），再在下表点击该账号右侧{' '}
            <strong className="text-amber-950">「升为 PM」</strong>，全程仅保留 1 个工号账号。
          </div>
          <form
            onSubmit={handleCreateUser}
            className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-2 sm:grid-cols-6 gap-2.5 text-xs"
          >
            <input
              required
              value={newUser.username}
              onChange={(e) => setNewUser({ ...newUser, username: e.target.value })}
              placeholder="登录账号（填工号，自动关联企微）"
              className="px-2.5 py-2 border border-slate-300 rounded-lg"
            />
            <input
              type="password"
              minLength={6}
              value={newUser.password}
              onChange={(e) => setNewUser({ ...newUser, password: e.target.value })}
              placeholder="初始密码（留空默认 123456）"
              className="px-2.5 py-2 border border-slate-300 rounded-lg"
            />
            <input
              required
              value={newUser.displayName}
              onChange={(e) => setNewUser({ ...newUser, displayName: e.target.value })}
              placeholder="显示姓名"
              className="px-2.5 py-2 border border-slate-300 rounded-lg"
            />
            <select
              value={newUser.role}
              onChange={(e) => setNewUser({ ...newUser, role: e.target.value as UserRole })}
              className="px-2.5 py-2 border border-slate-300 rounded-lg"
            >
              {Object.entries(ROLE_LABELS).map(([k, v]) => (
                <option key={k} value={k}>{v}</option>
              ))}
            </select>
            <select
              value={newUser.engineerId}
              onChange={(e) => {
                const engId = e.target.value;
                const matchedEng = engineers.find((item) => String(item.id) === String(engId));
                setNewUser((prev) => ({
                  ...prev,
                  engineerId: engId,
                  username: prev.username.trim() ? prev.username : matchedEng?.engineer_code || '',
                  displayName: prev.displayName.trim() ? prev.displayName : matchedEng?.name || '',
                }));
              }}
              className="px-2.5 py-2 border border-slate-300 rounded-lg"
            >
              <option value="">关联工程师档案(工程师必填)</option>
              {engineers.map((e) => {
                const boundUser = boundEngUserMap.get(Number(e.id));
                return (
                  <option key={e.id} value={e.id} disabled={Boolean(boundUser)}>
                    {e.name} ({e.engineer_code} · {e.job_role}){boundUser ? ` [已绑定: ${boundUser.username}]` : ''}
                  </option>
                );
              })}
            </select>
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-indigo-600 text-white rounded-lg font-medium cursor-pointer whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5 shrink-0" /> 新建账号
            </button>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-2 bg-white px-4 py-2.5 rounded-xl border border-slate-200 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={userSearch}
                onChange={(e) => setUserSearch(e.target.value)}
                placeholder="搜索账号 / 姓名 / 工号 / 部门 / 企微"
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg w-60"
              />
              <select
                value={userRoleFilter}
                onChange={(e) => setUserRoleFilter(e.target.value as any)}
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
              >
                <option value="all">全部角色 ({users.length})</option>
                <option value="pm_engineer">PM 兼工程师</option>
                <option value="pm">项目经理 (纯管理)</option>
                <option value="engineer">工程师</option>
                <option value="dispatcher">资源调度岗</option>
                <option value="hr">HR / 考勤</option>
                <option value="admin">系统管理员</option>
              </select>
            </div>
            <span className="text-slate-500">显示 {filteredUsers.length} / {users.length} 个账号</span>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[680px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-4 py-3">用户名</th>
                  <th className="px-4 py-3">姓名 / 部门</th>
                  <th className="px-4 py-3">RBAC 角色</th>
                  <th className="px-4 py-3">绑定工程师档案</th>
                  <th className="px-4 py-3">企微账号</th>
                  <th className="px-4 py-3">状态</th>
                  <th className="px-4 py-3 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredUsers.map((u) => (
                  <tr key={u.id}>
                    <td className="px-4 py-2.5 font-mono font-semibold">{u.username}</td>
                    <td className="px-4 py-2.5">
                      {u.display_name}{' '}
                      <span className="text-slate-400">({u.department || '-'})</span>
                    </td>
                    <td className="px-4 py-2.5">
                      {u.role === 'pm' && u.engineer_id ? (
                        <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-300 font-semibold">
                          PM 兼工程师
                        </span>
                      ) : u.role === 'pm' ? (
                        <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 font-medium">
                          项目经理 (纯管理)
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 font-medium">
                          {ROLE_LABELS[u.role as UserRole] || u.role}
                        </span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {u.engineer_name ? `${u.engineer_name} (${u.engineer_code})` : '-'}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[11px] text-slate-600">
                      {u.wecom_userid ? (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                          {u.wecom_userid}
                        </span>
                      ) : (
                        <span className="text-slate-400">未绑定</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5">
                      {u.is_active ? (
                        <span className="text-emerald-600 font-medium">启用</span>
                      ) : (
                        <span className="text-rose-600 font-medium">停用</span>
                      )}
                    </td>
                    <td className="px-4 py-2.5 text-right space-x-1.5 whitespace-nowrap">
                      {Number(u.is_active) === 1 && u.role === 'engineer' && u.engineer_id && (
                        <button
                          type="button"
                          onClick={() => handleQuickPromotePm(u)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 rounded font-medium cursor-pointer"
                          title="标准两步法：保留原工号与工程师档案，一键升级为 PM 兼工程师"
                        >
                          升为 PM
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openEditUser(u)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded cursor-pointer"
                      >
                        <KeyRound className="w-3 h-3" />
                        编辑 / 重置密码
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleUser(u)}
                        className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 rounded cursor-pointer"
                      >
                        {u.is_active ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDeleteUserTarget(u);
                          setDeleteUserErr('');
                          setDeleteUserCanDeactivate(false);
                          setDeleteUserBlockers([]);
                        }}
                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 rounded cursor-pointer"
                        title="安全物理删除无业务数据账号（不影响企业微信）"
                      >
                        <Trash2 className="w-3 h-3" />
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        );
      })()}

      {tab === 'benchmarks' && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 max-w-3xl">
          <div className="space-y-2.5">
            {benchmarks.map((b, idx) => {
              const stdRate = calcStandardRate(b.benchmark_rate, b.target_utilization);
              return (
                <div key={b.exp_level} className="grid grid-cols-1 sm:grid-cols-4 gap-2.5 sm:gap-4 items-center text-sm">
                  <span className="font-semibold text-slate-800">{b.exp_level}</span>
                  <div>
                    <label className="block text-[11px] text-slate-500">等级工价(元/h)</label>
                    <input
                      type="number"
                      value={b.benchmark_rate}
                      onChange={(e) => {
                        const next = [...benchmarks];
                        next[idx] = { ...b, benchmark_rate: Number(e.target.value) };
                        setBenchmarks(next);
                      }}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] text-slate-500">利用率基准(0~1)</label>
                    <input
                      type="number"
                      step="0.05"
                      value={b.target_utilization}
                      onChange={(e) => {
                        const next = [...benchmarks];
                        next[idx] = { ...b, target_utilization: Number(e.target.value) };
                        setBenchmarks(next);
                      }}
                      className="w-full px-3 py-1.5 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-1.5">
                    <div className="text-[11px] text-slate-500">标准单价(元/h)</div>
                    <div className="font-semibold text-indigo-700 tabular-nums">¥{stdRate}/h</div>
                    <div className="text-[10px] text-slate-400">= 等级工价 ÷ 利用率基准</div>
                  </div>
                </div>
              );
            })}
          </div>
          <button
            onClick={handleSaveBenchmarks}
            className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 text-white text-sm font-medium rounded-lg cursor-pointer"
          >
            <Save className="w-4 h-4" /> 保存基准配置
          </button>
        </div>
      )}

      {tab === 'templates' && (
        <div className="space-y-4">
          {/* 1. 新建整套岗位模板 */}
          <form
            onSubmit={handleCreateTemplateSet}
            className="bg-slate-50 p-4 rounded-xl border border-slate-200 grid grid-cols-1 sm:grid-cols-6 gap-2.5 text-xs items-end"
          >
            <div className="sm:col-span-1">
              <label className="block font-medium text-slate-700 mb-1">新模板名称 *</label>
              <input
                required
                value={newSetForm.name}
                onChange={(e) => setNewSetForm({ ...newSetForm, name: e.target.value })}
                placeholder="如：D类-售前快反"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block font-medium text-slate-700 mb-1">模板说明</label>
              <input
                value={newSetForm.description}
                onChange={(e) => setNewSetForm({ ...newSetForm, description: e.target.value })}
                placeholder="适用项目场景简述"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">默认项目大类</label>
              <select
                value={newSetForm.defaultProjectCategory}
                onChange={(e) =>
                  setNewSetForm({ ...newSetForm, defaultProjectCategory: e.target.value })
                }
                className="w-full px-2 py-2 border border-slate-300 rounded-lg bg-white"
              >
                {(stageCategories.length > 0
                  ? stageCategories.map((c) => c.name)
                  : [...PROJECT_CATEGORIES]
                ).map((pc) => (
                  <option key={pc} value={pc}>{pc}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">复制已有模板明细</label>
              <select
                value={newSetForm.copyFrom}
                onChange={(e) => setNewSetForm({ ...newSetForm, copyFrom: e.target.value })}
                className="w-full px-2 py-2 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">空白模板（不复制）</option>
                {templateSets.map((s) => (
                  <option key={s.id} value={s.name}>
                    复制：{s.name} ({s.row_count}行)
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-medium cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> 新建整套模板
            </button>
          </form>

          {/* 2. 整套模板列表（切换筛选 / 重命名 / 删除整套） */}
          <div className="flex flex-wrap gap-2 text-xs">
            <button
              type="button"
              onClick={() => setTplFilter('ALL')}
              className={`px-3 py-2 rounded-lg cursor-pointer ${
                tplFilter === 'ALL'
                  ? 'bg-indigo-600 text-white'
                  : 'bg-white border border-slate-200 text-slate-700'
              }`}
            >
              全部模板 ({templateSets.length}套)
            </button>
            {templateSets.map((s) => (
              <div
                key={s.id}
                className={`inline-flex items-center gap-2 px-3 py-1.5 rounded-lg border ${
                  tplFilter === s.name
                    ? 'bg-indigo-50 border-indigo-400 text-indigo-900'
                    : 'bg-white border-slate-200 text-slate-700'
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setTplFilter(s.name);
                    setNewTpl((prev) => ({
                      ...prev,
                      templateCategory: s.name,
                    }));
                  }}
                  className="text-left cursor-pointer"
                >
                  <span className="font-semibold">{s.name}</span>
                  <span className="ml-1.5 text-[11px] text-slate-500 tabular-nums">
                    {s.row_count}行 / {s.total_headcount}人 / {s.total_hours}h
                    {s.estimated_cost ? ` / 约¥${Number(s.estimated_cost).toLocaleString()}` : ''}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => handleRenameTemplateSet(s)}
                  className="text-slate-400 hover:text-indigo-600 cursor-pointer"
                  title="重命名整套模板"
                >
                  <Edit3 className="w-3.5 h-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteTemplateSet(s)}
                  className="text-slate-400 hover:text-rose-600 cursor-pointer"
                  title="删除整套模板"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>

          {/* 3. 为选中模板添加明细行（项目级扁平化：岗位 × 职级 × 人数 × 人均工时） */}
          <form
            onSubmit={handleAddTemplate}
            className="bg-white p-4 rounded-xl border border-slate-200 grid grid-cols-2 sm:grid-cols-7 gap-2 text-xs items-center"
          >
            <select
              value={newTpl.templateCategory}
              onChange={(e) => setNewTpl({ ...newTpl, templateCategory: e.target.value })}
              className="px-2 py-2 border border-slate-300 rounded-lg"
            >
              {templateSets.map((s) => (
                <option key={s.id} value={s.name}>{s.name}</option>
              ))}
            </select>
            <select
              value={newTpl.jobRole}
              onChange={(e) => setNewTpl({ ...newTpl, jobRole: e.target.value })}
              className="px-2 py-2 border border-slate-300 rounded-lg"
            >
              {JOB_ROLES.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
            <select
              value={newTpl.expLevel}
              onChange={(e) => setNewTpl({ ...newTpl, expLevel: e.target.value })}
              className="px-2 py-2 border border-slate-300 rounded-lg"
            >
              {EXP_LEVELS.map((l) => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
            <input
              type="number"
              min="1"
              value={newTpl.standardHeadcount}
              onChange={(e) =>
                setNewTpl({
                  ...newTpl,
                  standardHeadcount: Math.max(1, Number(e.target.value || 1)),
                })
              }
              placeholder="人数"
              className="px-2 py-2 border border-slate-300 rounded-lg"
            />
            <input
              type="number"
              min="0"
              step="0.5"
              value={newTpl.perPersonHours}
              onChange={(e) =>
                setNewTpl({
                  ...newTpl,
                  perPersonHours: Math.max(0, Number(e.target.value || 0)),
                })
              }
              placeholder="人均工时(h)"
              className="px-2 py-2 border border-slate-300 rounded-lg"
            />
            <div className="text-[11px] text-slate-600 tabular-nums">
              小计 {Math.round(newTpl.standardHeadcount * newTpl.perPersonHours * 10) / 10}h
            </div>
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-indigo-600 text-white rounded-lg font-medium cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> 添加行
            </button>
          </form>

          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[680px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">模板类别</th>
                  <th className="px-3 py-2.5">岗位 / 职级</th>
                  <th className="px-3 py-2.5">标准人数</th>
                  <th className="px-3 py-2.5">人均工时</th>
                  <th className="px-3 py-2.5">小计工时</th>
                  <th className="px-3 py-2.5 text-right">基准估算成本</th>
                  <th className="px-3 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {templates
                  .filter((t) => tplFilter === 'ALL' || t.template_category === tplFilter)
                  .map((t) => (
                    <tr key={t.id}>
                      <td className="px-3 py-2 font-medium">{t.template_category}</td>
                      <td className="px-3 py-2">
                        {t.job_role} · {t.exp_level}
                      </td>
                      <td className="px-3 py-2 tabular-nums">{t.standard_headcount} 人</td>
                      <td className="px-3 py-2 tabular-nums">
                        {t.per_person_hours ?? Math.round((Number(t.standard_hours || 0) / Math.max(1, Number(t.standard_headcount || 1))) * 10) / 10} h
                      </td>
                      <td className="px-3 py-2 tabular-nums font-medium">{t.standard_hours} h</td>
                      <td className="px-3 py-2 text-right tabular-nums text-indigo-700 font-medium">
                        {t.estimated_cost !== undefined
                          ? `¥${Number(t.estimated_cost).toLocaleString()}`
                          : '-'}
                      </td>
                      <td className="px-3 py-2 text-right space-x-3 whitespace-nowrap">
                        <button
                          onClick={() => handleEditTemplate(t)}
                          className="inline-flex items-center gap-0.5 text-indigo-600 hover:underline cursor-pointer"
                        >
                          <Edit3 className="w-3.5 h-3.5" /> 编辑
                        </button>
                        <button
                          onClick={() => handleDeleteTemplate(t.id)}
                          className="inline-flex items-center gap-0.5 text-rose-600 hover:underline cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> 删除
                        </button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'business-lines' && (
        <div className="space-y-4">
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              setMsg('');
              try {
                await apiFetch('/api/business-lines', {
                  method: 'POST',
                  body: JSON.stringify(newBiz),
                });
                setNewBiz({ name: '', description: '' });
                await load();
                setMsg('业务线已新增');
              } catch (err: any) {
                setMsg(err?.message || '新增失败');
              }
            }}
            className="bg-white rounded-xl border border-slate-200 p-4 grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs items-end"
          >
            <div>
              <label className="block font-medium text-slate-700 mb-1">业务线名称 *</label>
              <input
                required
                value={newBiz.name}
                onChange={(e) => setNewBiz({ ...newBiz, name: e.target.value })}
                placeholder="如：光伏组件自动化线"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">说明备注</label>
              <input
                value={newBiz.description}
                onChange={(e) => setNewBiz({ ...newBiz, description: e.target.value })}
                placeholder="选填"
                className="w-full px-3 py-2 border border-slate-300 rounded-lg"
              />
            </div>
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              新增业务线
            </button>
          </form>

          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[680px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-4 py-2.5">业务线名称</th>
                  <th className="px-4 py-2.5">说明备注</th>
                  <th className="px-4 py-2.5">状态</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {businessLines.map((b) => (
                  <tr key={b.id}>
                    <td className="px-4 py-2.5 font-medium text-slate-900">{b.name}</td>
                    <td className="px-4 py-2.5 text-slate-500">{b.description || '-'}</td>
                    <td className="px-4 py-2.5">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] ${
                          b.is_active
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {b.is_active ? '启用' : '已停用'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right space-x-2">
                      <button
                        type="button"
                        onClick={async () => {
                          setMsg('');
                          try {
                            await apiFetch(`/api/business-lines/${b.id}`, {
                              method: 'PATCH',
                              body: JSON.stringify({ isActive: !b.is_active }),
                            });
                            await load();
                          } catch (err: any) {
                            setMsg(err?.message || '更新业务线状态失败');
                          }
                        }}
                        className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 rounded cursor-pointer"
                      >
                        {b.is_active ? '停用' : '启用'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setDialogConfig({
                            title: `删除业务线「${b.name}」`,
                            description: '确认删除该业务线字典项？若已被项目引用可能会被拦截。',
                            confirmText: '确认删除',
                            tone: 'rose',
                            onConfirm: async () => {
                              setMsg('');
                              try {
                                await apiFetch(`/api/business-lines/${b.id}`, { method: 'DELETE' });
                                await load();
                                setMsg('业务线已删除');
                              } catch (err: any) {
                                setMsg(err?.message || '删除失败');
                                throw err;
                              }
                            },
                          });
                        }}
                        className="px-2.5 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded cursor-pointer"
                      >
                        删除
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'stage-templates' && (
        <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 text-xs">
          <form
            onSubmit={handleCreateStageCategory}
            className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 grid grid-cols-1 sm:grid-cols-4 gap-2.5 items-end"
          >
            <div>
              <label className="block font-medium text-slate-700 mb-1">新阶段模板分类名称 *</label>
              <input
                required
                value={newStageCatForm.name}
                onChange={(e) => setNewStageCatForm({ ...newStageCatForm, name: e.target.value })}
                placeholder="如：产线改造类 / 售后维保类"
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
              />
            </div>
            <div className="sm:col-span-2">
              <label className="block font-medium text-slate-700 mb-1">初始化阶段来源</label>
              <select
                value={newStageCatForm.copyFrom}
                onChange={(e) => setNewStageCatForm({ ...newStageCatForm, copyFrom: e.target.value })}
                className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">默认 4 阶段（方案与立项 / 设计与研发 / 调试与验证 / 验收与归档）</option>
                {stageCategories.map((c) => (
                  <option key={c.name} value={c.name}>
                    复制：{c.name}（{c.stageCount} 阶段）
                  </option>
                ))}
              </select>
            </div>
            <button
              type="submit"
              className="inline-flex items-center justify-center gap-1 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-medium cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> 新增阶段模板分类
            </button>
          </form>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {stageCategories.map((cat) => (
                <div key={cat.name} className="inline-flex items-center rounded-lg overflow-hidden border border-slate-200">
                  <button
                    type="button"
                    onClick={() => {
                      setStageCat(cat.name);
                      setEditingStages(
                        allStageTemplates
                          .filter((s: any) => s.project_category === cat.name)
                          .map((s: any) => ({ stageName: s.stage_name, notes: s.notes || '' }))
                      );
                    }}
                    className={`px-3 py-1.5 font-medium cursor-pointer ${
                      stageCat === cat.name
                        ? 'bg-indigo-600 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {cat.name} ({cat.stageCount})
                    {cat.isBuiltin && (
                      <span className="ml-1 text-[10px] opacity-75">·内置</span>
                    )}
                  </button>
                  {!cat.isBuiltin && (
                    <div className="flex items-center bg-white border-l border-slate-200">
                      <button
                        type="button"
                        title="重命名分类"
                        onClick={() => handleRenameStageCategory(cat.name)}
                        className="px-1.5 py-1.5 text-slate-500 hover:text-indigo-600 cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        title="删除分类"
                        onClick={() => handleDeleteStageCategory(cat)}
                        className="px-1.5 py-1.5 text-slate-500 hover:text-rose-600 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={async () => {
                setMsg('');
                try {
                  await apiFetch(
                    `/api/stage-templates/${encodeURIComponent(stageCat)}`,
                    {
                      method: 'PUT',
                      body: JSON.stringify({ stages: editingStages }),
                    }
                  );
                  await load(stageCat);
                  setMsg(`已保存「${stageCat}」默认阶段模板`);
                } catch (err: any) {
                  setMsg(err?.message || '保存失败');
                }
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
            >
              <Save className="w-3.5 h-3.5" />
              保存阶段模板
            </button>
          </div>

          <div className="space-y-2">
            {editingStages.map((st, idx) => (
              <div
                key={idx}
                className="flex items-center gap-2 p-2.5 bg-slate-50 rounded-lg border border-slate-200"
              >
                <span className="w-6 text-center font-mono text-slate-500">{idx + 1}.</span>
                <input
                  value={st.stageName}
                  onChange={(e) => {
                    const next = [...editingStages];
                    next[idx] = { ...next[idx], stageName: e.target.value };
                    setEditingStages(next);
                  }}
                  className="flex-1 px-2.5 py-1.5 border border-slate-300 rounded-md bg-white"
                />
                <button
                  type="button"
                  disabled={idx === 0}
                  onClick={() => {
                    const next = [...editingStages];
                    [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
                    setEditingStages(next);
                  }}
                  className="px-2 py-1 bg-white border border-slate-200 rounded disabled:opacity-40 cursor-pointer"
                >
                  上移
                </button>
                <button
                  type="button"
                  disabled={idx === editingStages.length - 1}
                  onClick={() => {
                    const next = [...editingStages];
                    [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
                    setEditingStages(next);
                  }}
                  className="px-2 py-1 bg-white border border-slate-200 rounded disabled:opacity-40 cursor-pointer"
                >
                  下移
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setEditingStages(editingStages.filter((_, i) => i !== idx))
                  }
                  className="px-2 py-1 bg-rose-50 text-rose-700 rounded cursor-pointer"
                >
                  删除
                </button>
              </div>
            ))}
          </div>

          <div className="flex items-center gap-2 pt-2 border-t border-slate-100">
            <input
              value={newStageName}
              onChange={(e) => setNewStageName(e.target.value)}
              placeholder="输入新阶段名称..."
              className="flex-1 px-3 py-1.5 border border-slate-300 rounded-lg"
            />
            <button
              type="button"
              onClick={() => {
                if (!newStageName.trim()) return;
                setEditingStages([
                  ...editingStages,
                  { stageName: newStageName.trim(), notes: '管理员新增' },
                ]);
                setNewStageName('');
              }}
              className="px-3 py-1.5 bg-slate-800 text-white rounded-lg cursor-pointer"
            >
              + 追加阶段
            </button>
          </div>
        </div>
      )}

      {tab === 'logs' && (
        <div className="space-y-3">
          <div className="bg-white p-3.5 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
                <input
                  value={logKeyword}
                  onChange={(e) => setLogKeyword(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                      setLogPage(0);
                      loadLogs(0, logModule, logKeyword);
                    }
                  }}
                  placeholder="搜索操作人 / 对象编号 / 变更详情..."
                  className="pl-8 pr-3 py-1.5 border border-slate-300 rounded-lg w-60"
                />
              </div>
              <select
                value={logModule}
                onChange={(e) => {
                  const m = e.target.value;
                  setLogModule(m);
                  setLogPage(0);
                  loadLogs(0, m, logKeyword);
                }}
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部模块</option>
                {logModules.map((m) => (
                  <option key={m} value={m}>{m}</option>
                ))}
              </select>
              <button
                type="button"
                onClick={() => {
                  setLogPage(0);
                  loadLogs(0, logModule, logKeyword);
                }}
                className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg cursor-pointer"
              >
                查询
              </button>
            </div>
            <div className="text-slate-500 tabular-nums">共 {logTotal} 条日志</div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[680px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">时间</th>
                  <th className="px-3 py-2.5">操作人 / 角色</th>
                  <th className="px-3 py-2.5">模块 / 动作</th>
                  <th className="px-3 py-2.5">对象编号</th>
                  <th className="px-3 py-2.5">变更详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="px-3 py-2 text-slate-500 whitespace-nowrap">{l.created_at}</td>
                    <td className="px-3 py-2 font-medium">
                      {l.operator_name} ({l.operator_role})
                    </td>
                    <td className="px-3 py-2">
                      {l.module} · {l.action}
                    </td>
                    <td className="px-3 py-2 font-mono">{l.target_code || '-'}</td>
                    <td className="px-3 py-2 text-slate-600">{l.detail}</td>
                  </tr>
                ))}
                {logs.length === 0 && (
                  <tr>
                    <td colSpan={5} className="px-3 py-8 text-center text-slate-400">
                      暂无匹配的审计日志
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {logTotal > LOG_PAGE_SIZE && (
            <div className="flex items-center justify-end gap-2 text-xs">
              <button
                type="button"
                disabled={logPage === 0}
                onClick={() => {
                  const p = Math.max(0, logPage - 1);
                  setLogPage(p);
                  loadLogs(p, logModule, logKeyword);
                }}
                className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
              >
                上一页
              </button>
              <span className="text-slate-600 tabular-nums">
                第 {logPage + 1} / {Math.ceil(logTotal / LOG_PAGE_SIZE)} 页
              </span>
              <button
                type="button"
                disabled={(logPage + 1) * LOG_PAGE_SIZE >= logTotal}
                onClick={() => {
                  const p = logPage + 1;
                  setLogPage(p);
                  loadLogs(p, logModule, logKeyword);
                }}
                className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
              >
                下一页
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'error-logs' && (
        <div className="space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white p-3.5 rounded-xl border border-slate-200">
              <div className="text-[11px] text-slate-500">近 24h 总拦截与异常</div>
              <div className="text-xl font-bold text-slate-900 tabular-nums mt-0.5">
                {errLogSummary.total24h}
              </div>
            </div>
            <div className="bg-white p-3.5 rounded-xl border border-amber-200">
              <div className="text-[11px] text-amber-700">业务规则拦截（400 / 部分拦截）</div>
              <div className="text-xl font-bold text-amber-700 tabular-nums mt-0.5">
                {errLogSummary.businessBlocked24h}
              </div>
            </div>
            <div className="bg-white p-3.5 rounded-xl border border-indigo-200">
              <div className="text-[11px] text-indigo-700">认证与权限拒绝（401 / 403）</div>
              <div className="text-xl font-bold text-indigo-700 tabular-nums mt-0.5">
                {errLogSummary.authDenied24h}
              </div>
            </div>
            <div
              className={`bg-white p-3.5 rounded-xl border ${
                errLogSummary.serverErrors24h > 0 ? 'border-rose-300 bg-rose-50/40' : 'border-slate-200'
              }`}
            >
              <div className="text-[11px] text-rose-700">系统内部异常（5xx）</div>
              <div className="text-xl font-bold text-rose-600 tabular-nums mt-0.5">
                {errLogSummary.serverErrors24h}
              </div>
            </div>
          </div>

          <div className="bg-white p-3.5 rounded-xl border border-slate-200 space-y-2.5 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-2.5" />
                  <input
                    value={errFilterKw}
                    onChange={(e) => setErrFilterKw(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        setErrLogPage(0);
                        loadErrorLogs(0);
                      }
                    }}
                    placeholder="搜索人名/工号/拦截提示/项目/接口/IP..."
                    className="pl-8 pr-3 py-1.5 border border-slate-300 rounded-lg w-64"
                  />
                </div>
                <select
                  value={errFilterType}
                  onChange={(e) => {
                    const v = e.target.value;
                    setErrFilterType(v);
                    setErrLogPage(0);
                    loadErrorLogs(0, { eventType: v });
                  }}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">全部事件类型</option>
                  {Array.from(
                    new Set([
                      '业务拦截',
                      '部分拦截',
                      '权限拒绝',
                      '认证失败',
                      '资源不存在',
                      '限流拦截',
                      '系统异常',
                      ...errLogTypes,
                    ])
                  ).map((t) => (
                    <option key={t} value={t}>
                      {t}
                    </option>
                  ))}
                </select>
                <select
                  value={errFilterMod}
                  onChange={(e) => {
                    const v = e.target.value;
                    setErrFilterMod(v);
                    setErrLogPage(0);
                    loadErrorLogs(0, { module: v });
                  }}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">全部业务模块</option>
                  {errLogModules.map((m) => (
                    <option key={m} value={m}>
                      {m}
                    </option>
                  ))}
                </select>
                <select
                  value={errFilterStatus}
                  onChange={(e) => {
                    const v = e.target.value;
                    setErrFilterStatus(v);
                    setErrLogPage(0);
                    loadErrorLogs(0, { status: v });
                  }}
                  className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">全部状态码</option>
                  <option value="400">400 业务校验拦截</option>
                  <option value="401">401 认证失败</option>
                  <option value="403">403 权限拒绝</option>
                  <option value="404">404 资源不存在</option>
                  <option value="4xx">全部 4xx</option>
                  <option value="5xx">全部 5xx 异常</option>
                  <option value="200">200 批量部分拦截</option>
                </select>
                <input
                  type="date"
                  value={errFilterFrom}
                  onChange={(e) => setErrFilterFrom(e.target.value)}
                  className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                  title="开始日期"
                />
                <span className="text-slate-400">~</span>
                <input
                  type="date"
                  value={errFilterTo}
                  onChange={(e) => setErrFilterTo(e.target.value)}
                  className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                  title="结束日期"
                />
                <button
                  type="button"
                  onClick={() => {
                    setErrLogPage(0);
                    loadErrorLogs(0);
                  }}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer"
                >
                  查询
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setErrFilterType('');
                    setErrFilterMod('');
                    setErrFilterStatus('');
                    setErrFilterKw('');
                    setErrFilterFrom('');
                    setErrFilterTo('');
                    setErrLogPage(0);
                    loadErrorLogs(0, {
                      eventType: '',
                      module: '',
                      status: '',
                      keyword: '',
                      dateFrom: '',
                      dateTo: '',
                    });
                  }}
                  className="px-2.5 py-1.5 border border-slate-300 hover:bg-slate-50 text-slate-600 rounded-lg cursor-pointer"
                >
                  重置
                </button>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const params = buildErrorLogParams(0);
                    params.delete('limit');
                    params.delete('offset');
                    downloadCsv(
                      `/api/error-logs/export?${params.toString()}`,
                      `error_event_logs_${getLocalDateStr()}.csv`
                    ).catch((err: any) => setMsg(err?.message || '导出失败'));
                  }}
                  className="px-3 py-1.5 border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  导出 CSV
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDialogConfig({
                      title: '清理历史异常与拦截日志',
                      description: '将删除早于指定天数的异常/拦截日志（默认保留近 30 天），此操作会写入操作审计日志。',
                      confirmText: '确认清理',
                      tone: 'rose',
                      fields: [
                        {
                          key: 'retainDays',
                          label: '保留最近天数（0~365）',
                          type: 'number',
                          required: true,
                          defaultValue: '30',
                        },
                      ],
                      onConfirm: async (vals) => {
                        const days = Math.min(365, Math.max(0, Number(vals.retainDays ?? 30)));
                        const res = await apiFetch(`/api/error-logs/cleanup?retainDays=${days}`, {
                          method: 'DELETE',
                        });
                        setMsg(`已清理 ${res.deleted} 条早于 ${res.retainDays} 天的异常与拦截日志`);
                        setErrLogPage(0);
                        await loadErrorLogs(0);
                      },
                    });
                  }}
                  className="px-3 py-1.5 border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded-lg inline-flex items-center gap-1 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  清理历史日志
                </button>
              </div>
            </div>
            <div className="text-slate-500 flex items-center justify-between text-[11px]">
              <span>
                自动捕获全站所有 API 业务规则拦截（400）、部分拦截、越权/认证拒绝（401/403）与系统异常（5xx），密码与密钥已自动脱敏为 [REDACTED]。
              </span>
              <span className="tabular-nums shrink-0">
                {errLoading ? '加载中...' : `命中 ${errLogTotal} 条`}
              </span>
            </div>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[820px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2.5">时间</th>
                  <th className="px-3 py-2.5">触发人 / 账号 / IP</th>
                  <th className="px-3 py-2.5">事件类型 / 状态</th>
                  <th className="px-3 py-2.5">模块与接口</th>
                  <th className="px-3 py-2.5">拦截 / 报错内容</th>
                  <th className="px-3 py-2.5 text-right">排查详情</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {errLogs.map((row) => {
                  const isExp = errExpandedId === row.id;
                  const badgeCls =
                    row.http_status >= 500
                      ? 'bg-rose-100 text-rose-800 border-rose-200'
                      : row.http_status === 401 || row.http_status === 403
                      ? 'bg-indigo-100 text-indigo-800 border-indigo-200'
                      : row.event_type === '部分拦截'
                      ? 'bg-sky-100 text-sky-800 border-sky-200'
                      : 'bg-amber-100 text-amber-800 border-amber-200';
                  return (
                    <React.Fragment key={row.id}>
                      <tr className="hover:bg-slate-50/70 align-top">
                        <td className="px-3 py-2.5 text-slate-500 whitespace-nowrap tabular-nums">
                          {row.created_at}
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <div className="font-medium text-slate-900">
                            {row.operator_name || '未登录/匿名'}
                            {row.operator_role ? ` (${row.operator_role})` : ''}
                          </div>
                          <div className="text-[11px] text-slate-500 font-mono">
                            {row.operator_username || '-'}
                            {row.client_ip ? ` · ${row.client_ip}` : ''}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 whitespace-nowrap">
                          <span
                            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full border text-[11px] font-medium ${badgeCls}`}
                          >
                            <AlertTriangle className="w-3 h-3" />
                            {row.event_type} · {row.http_status}
                          </span>
                        </td>
                        <td className="px-3 py-2.5">
                          <div className="font-medium text-slate-800">{row.module}</div>
                          <div className="text-[11px] font-mono text-slate-500">
                            {row.http_method} {row.route_path}
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-slate-700 max-w-[360px] break-words">
                          {row.error_message}
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={() => setErrExpandedId(isExp ? null : row.id)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-slate-200 hover:bg-slate-100 text-slate-600 cursor-pointer"
                          >
                            {isExp ? (
                              <>
                                收起 <ChevronUp className="w-3 h-3" />
                              </>
                            ) : (
                              <>
                                详情 <ChevronDown className="w-3 h-3" />
                              </>
                            )}
                          </button>
                        </td>
                      </tr>
                      {isExp && (
                        <tr className="bg-slate-50">
                          <td colSpan={6} className="px-4 py-3 text-[11px] space-y-2">
                            <div className="flex items-center justify-between">
                              <span className="font-semibold text-slate-700">
                                排查上下文（#{row.id}）
                              </span>
                              <button
                                type="button"
                                onClick={async () => {
                                  const txt = [
                                    `时间: ${row.created_at}`,
                                    `操作人: ${row.operator_name} (${row.operator_username || '-'} / ${row.operator_role || '-'}) IP=${row.client_ip || '-'}`,
                                    `接口: ${row.http_method} ${row.route_path} [${row.event_type} ${row.http_status}]`,
                                    `提示: ${row.error_message}`,
                                    `参数: ${row.request_summary || '(无)'}`,
                                    row.internal_detail ? `内部异常: ${row.internal_detail}` : '',
                                  ]
                                    .filter(Boolean)
                                    .join('\n');
                                  try {
                                    if (!navigator.clipboard?.writeText) throw new Error('no clipboard');
                                    await navigator.clipboard.writeText(txt);
                                    setMsg('已复制该条拦截排查信息到剪贴板');
                                  } catch {
                                    setMsg('浏览器不支持或无剪贴板权限，请手动复制');
                                  }
                                }}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 cursor-pointer"
                              >
                                <Copy className="w-3 h-3" />
                                复制排查信息
                              </button>
                            </div>
                            <div>
                              <div className="text-slate-500 mb-0.5">脱敏请求参数：</div>
                              <pre className="p-2 rounded bg-white border border-slate-200 font-mono text-[11px] text-slate-700 overflow-x-auto whitespace-pre-wrap break-all">
                                {row.request_summary || '（无请求体/查询参数）'}
                              </pre>
                            </div>
                            {row.internal_detail && (
                              <div>
                                <div className="text-rose-700 mb-0.5">内部异常详情：</div>
                                <pre className="p-2 rounded bg-rose-50 border border-rose-200 font-mono text-[11px] text-rose-800 overflow-x-auto whitespace-pre-wrap break-all">
                                  {row.internal_detail}
                                </pre>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
                {errLogs.length === 0 && (
                  <tr>
                    <td colSpan={6} className="px-3 py-8 text-center text-slate-400">
                      暂无匹配的异常与拦截日志
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {errLogTotal > LOG_PAGE_SIZE && (
            <div className="flex items-center justify-end gap-2 text-xs">
              <button
                type="button"
                disabled={errLogPage === 0}
                onClick={() => {
                  const p = Math.max(0, errLogPage - 1);
                  setErrLogPage(p);
                  loadErrorLogs(p);
                }}
                className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
              >
                上一页
              </button>
              <span className="text-slate-600 tabular-nums">
                第 {errLogPage + 1} / {Math.ceil(errLogTotal / LOG_PAGE_SIZE)} 页
              </span>
              <button
                type="button"
                disabled={(errLogPage + 1) * LOG_PAGE_SIZE >= errLogTotal}
                onClick={() => {
                  const p = errLogPage + 1;
                  setErrLogPage(p);
                  loadErrorLogs(p);
                }}
                className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
              >
                下一页
              </button>
            </div>
          )}
        </div>
      )}

      {tab === 'backups' && (
        <div className="space-y-4">
          <div className="bg-white p-5 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-1">
              <div className="text-sm font-semibold text-slate-900 flex items-center gap-2">
                <Database className="w-4 h-4 text-indigo-600" />
                <span>SQLite 在线一致性热备与定时留存</span>
              </div>
              <div className="text-xs text-slate-500 flex flex-wrap items-center gap-3">
                <span className="inline-flex items-center gap-1">
                  <Clock className="w-3.5 h-3.5 text-slate-400" />
                  定时策略：{backupConfig?.enabled ? `${backupConfig.scheduleText} 自动备份` : '定时备份已关闭'}
                </span>
                <span>保留周期：最近 {backupConfig?.retentionDays ?? 30} 天</span>
                <span>
                  当前留存：{backups.length} 份（合计{' '}
                  {(
                    backups.reduce((s, b) => s + Number(b.sizeBytes || 0), 0) /
                    (1024 * 1024)
                  ).toFixed(2)}{' '}
                  MB）
                </span>
              </div>
            </div>
            <button
              type="button"
              disabled={creatingBackup}
              onClick={async () => {
                setCreatingBackup(true);
                setMsg('');
                try {
                  const res = await apiFetch('/api/admin/backups', { method: 'POST' });
                  setBackups(res.backups || []);
                  if (res.config) setBackupConfig(res.config);
                  setMsg(`✅ 已立即创建热备份：${res.backup?.filename}`);
                } catch (err: any) {
                  setMsg(`❌ 创建备份失败：${err?.message || '未知错误'}`);
                } finally {
                  setCreatingBackup(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-medium rounded-lg cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" />
              {creatingBackup ? '正在生成热备...' : '立即创建备份'}
            </button>
          </div>

          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4 text-xs text-amber-900 space-y-1">
            <div className="font-semibold">安全恢复边界说明</div>
            <p className="text-amber-800 leading-relaxed">
              为防止误操作覆盖线上运行数据，页面仅提供备份列表查看、手动触发备份与历史文件下载；如需从历史备份回滚恢复，请在服务器通过运维脚本执行：
              <code className="ml-1 px-1.5 py-0.5 rounded bg-amber-100 font-mono text-[11px]">
                cd /opt/dispatch-system && ./scripts/restore_backup.sh &lt;备份文件名&gt;
              </code>
            </p>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <table className="w-full min-w-[680px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-4 py-2.5">备份文件名</th>
                  <th className="px-4 py-2.5">备份来源</th>
                  <th className="px-4 py-2.5">文件大小</th>
                  <th className="px-4 py-2.5">生成时间</th>
                  <th className="px-4 py-2.5 text-right">操作</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {backups.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-slate-400">
                      暂无持久化备份记录，可点击上方「立即创建备份」生成首个快照
                    </td>
                  </tr>
                ) : (
                  backups.map((b) => (
                    <tr key={b.filename}>
                      <td className="px-4 py-2.5 font-mono text-slate-800">{b.filename}</td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                            b.source === 'auto' || b.source === 'cron'
                              ? 'bg-sky-50 text-sky-700'
                              : b.source === 'pre_deploy' || b.source === 'pre_restore' || b.source === 'pre_initprod'
                                ? 'bg-amber-50 text-amber-700'
                                : 'bg-indigo-50 text-indigo-700'
                          }`}
                        >
                          {b.source === 'auto'
                            ? '定时自动'
                            : b.source === 'cron'
                              ? '宿主机定时'
                              : b.source === 'pre_deploy'
                                ? '发布前快照'
                                : b.source === 'pre_restore'
                                  ? '恢复前快照'
                                  : b.source === 'pre_initprod'
                                    ? '初始化前快照'
                                    : '人工触发'}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 tabular-nums text-slate-600">
                        {b.sizeBytes >= 1024 * 1024
                          ? `${(b.sizeBytes / (1024 * 1024)).toFixed(2)} MB`
                          : `${Math.max(1, Math.round(b.sizeBytes / 1024))} KB`}
                      </td>
                      <td className="px-4 py-2.5 tabular-nums text-slate-500">{b.createdAt}</td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            downloadCsv(`/api/admin/backups/${encodeURIComponent(b.filename)}`, b.filename).catch((err: any) => setMsg(err?.message || '备份下载失败'))
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded cursor-pointer"
                        >
                          <Download className="w-3 h-3" />
                          下载 .sqlite
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'wecom' && (
        <div className="space-y-5">
          {/* 卡片 1：应用凭证与域名校验托管 */}
          <div className="bg-white rounded-xl border border-slate-200 p-4 sm:p-5 space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  企业微信自建应用对接配置
                </h3>
                <p className="text-slate-500 mt-0.5">
                  开启后支持工作台静默免登、PC 扫码登录、审批/派工消息推送与研发部门通讯录同步
                </p>
              </div>
              <label className="inline-flex items-center gap-2 cursor-pointer px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200">
                <input
                  type="checkbox"
                  checked={wecomForm.enabled}
                  onChange={(e) => setWecomForm({ ...wecomForm, enabled: e.target.checked })}
                />
                <span className="font-semibold text-slate-800">启用企业微信集成</span>
              </label>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">CorpID（企业 ID）</label>
                <input
                  value={wecomForm.corpId}
                  onChange={(e) => setWecomForm({ ...wecomForm, corpId: e.target.value })}
                  placeholder="在企微后台「我的企业」获取"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">AgentId（自建应用 ID）</label>
                <input
                  value={wecomForm.agentId}
                  onChange={(e) => setWecomForm({ ...wecomForm, agentId: e.target.value })}
                  placeholder="如：1000012"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  AppSecret（应用密钥{wecomForm.hasSecret ? ' · 已配置，留空则保持不变' : ''}）
                </label>
                <input
                  type="password"
                  value={wecomForm.appSecret}
                  onChange={(e) => setWecomForm({ ...wecomForm, appSecret: e.target.value })}
                  placeholder={wecomForm.hasSecret ? '••••••••（留空不改）' : '粘贴应用 Secret'}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">系统外网/回调访问地址</label>
                <input
                  value={wecomForm.baseUrl}
                  onChange={(e) => setWecomForm({ ...wecomForm, baseUrl: e.target.value })}
                  placeholder="https://dispatch.colibri.com.cn:15081"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  域名归属校验文件名（系统自动在根目录托管）
                </label>
                <input
                  value={wecomForm.verifyFilename}
                  onChange={(e) => setWecomForm({ ...wecomForm, verifyFilename: e.target.value })}
                  placeholder="如：WW_verify_xxxxxx.txt"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">域名校验文件内容</label>
                <input
                  value={wecomForm.verifyContent}
                  onChange={(e) => setWecomForm({ ...wecomForm, verifyContent: e.target.value })}
                  placeholder="粘贴 .txt 文件内的校验字符串"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={wecomForm.notifyEnabled}
                  onChange={(e) => setWecomForm({ ...wecomForm, notifyEnabled: e.target.checked })}
                />
                <span>开启业务消息推送（报工/派工/借用）</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={wecomForm.remindFridayEnabled}
                  onChange={(e) =>
                    setWecomForm({ ...wecomForm, remindFridayEnabled: e.target.checked })
                  }
                />
                <span>周五 {wecomForm.remindFridayHour}:00 催补报工</span>
              </label>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={wecomForm.remindMonthendEnabled}
                  onChange={(e) =>
                    setWecomForm({ ...wecomForm, remindMonthendEnabled: e.target.checked })
                  }
                />
                <span>月底 {wecomForm.remindMonthendHour}:00 催 PM 清审</span>
              </label>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <span className="text-[11px] text-slate-500">
                企微可信域名请填：<code className="font-mono text-indigo-700">dispatch.colibri.com.cn:15081</code>
              </span>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={wecomBusy}
                  onClick={async () => {
                    setMsg('');
                    setWecomBusy(true);
                    try {
                      await apiFetch('/api/wecom/config', {
                        method: 'PUT',
                        body: JSON.stringify(wecomForm),
                      });
                      await Promise.all([loadWecomConfig(), load()]);
                      setMsg('企业微信配置已保存');
                    } catch (err: any) {
                      setMsg(err?.message || '保存失败');
                    } finally {
                      setWecomBusy(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg font-medium cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" /> 保存企微配置
                </button>
                <button
                  type="button"
                  disabled={wecomBusy}
                  onClick={async () => {
                    setMsg('');
                    setWecomBusy(true);
                    try {
                      const r = await apiFetch<{ message: string }>('/api/wecom/test-connection', {
                        method: 'POST',
                      });
                      await load();
                      setMsg(r.message);
                    } catch (err: any) {
                      setMsg(err?.message || '连通性测试失败');
                    } finally {
                      setWecomBusy(false);
                    }
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg font-medium cursor-pointer"
                >
                  测试连通性
                </button>
              </div>
            </div>
          </div>

          {/* 卡片 2：研发指定部门通讯录同步向导 */}
          <div className="bg-white rounded-xl border border-slate-200 p-4 sm:p-5 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  研发部门通讯录同步（限定部门 + 人工确认入库）
                </h3>
                <p className="text-slate-500 mt-0.5">
                  只读拉取指定部门成员，自动匹配绑定已有账号，新成员需人工确认后建档，绝不覆盖已有工价
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={wecomBusy}
                  onClick={async () => {
                    setMsg('');
                    setWecomBusy(true);
                    try {
                      const r = await apiFetch<{ departments: any[] }>('/api/wecom/departments');
                      setWecomDepts(r.departments || []);
                      setMsg(`已加载 ${r.departments?.length || 0} 个企微部门（已按树状组织架构整理）`);
                    } catch (err: any) {
                      setMsg(err?.message || '拉取部门失败');
                    } finally {
                      setWecomBusy(false);
                    }
                  }}
                  className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg font-medium cursor-pointer"
                >
                  1. 加载企微部门
                </button>
                <button
                  type="button"
                  disabled={wecomBusy}
                  onClick={async () => {
                    setMsg('');
                    setWecomBusy(true);
                    try {
                      await apiFetch('/api/wecom/config', {
                        method: 'PUT',
                        body: JSON.stringify({ syncDeptIds: wecomForm.syncDeptIds }),
                      });
                      setMsg(`已保存同步部门范围（共 ${wecomForm.syncDeptIds.length} 项）`);
                    } catch (err: any) {
                      setMsg(err?.message || '保存同步部门范围失败');
                    } finally {
                      setWecomBusy(false);
                    }
                  }}
                  className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg font-medium cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5" /> 保存勾选范围
                </button>
                <button
                  type="button"
                  disabled={wecomBusy || wecomForm.syncDeptIds.length === 0}
                  onClick={async () => {
                    setMsg('');
                    setWecomBusy(true);
                    try {
                      const r = await apiFetch('/api/wecom/sync/preview', {
                        method: 'POST',
                        body: JSON.stringify({ deptIds: wecomForm.syncDeptIds }),
                      });
                      setWecomPreview(r);
                      setResignedCheckedIds([]);
                    } catch (err: any) {
                      setMsg(err?.message || '预览同步差异失败');
                    } finally {
                      setWecomBusy(false);
                    }
                  }}
                  className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:bg-indigo-300 text-white rounded-lg font-medium cursor-pointer"
                >
                  2. 拉取差异预览 ({wecomForm.syncDeptIds.length})
                </button>
              </div>
            </div>

            {wecomDepts.length > 0 ? (
              <WecomDeptTreePicker
                departments={wecomDepts}
                selectedIds={wecomForm.syncDeptIds}
                onChange={(nextIds) => setWecomForm({ ...wecomForm, syncDeptIds: nextIds })}
              />
            ) : (
              <div className="rounded-lg border border-dashed border-slate-300 bg-slate-50/70 px-4 py-6 text-center text-xs text-slate-500">
                点击右上角 <strong>「1. 加载企微部门」</strong>，将以树状组织架构展示公司部门层级，支持搜索与折叠勾选。
                {wecomForm.syncDeptIds.length > 0 && (
                  <span className="ml-1 text-indigo-600">
                    （当前已保存 {wecomForm.syncDeptIds.length} 个默认同步部门 ID：{wecomForm.syncDeptIds.join(', ')}）
                  </span>
                )}
              </div>
            )}

            {wecomPreview && (
              <div className="space-y-3 p-3.5 rounded-lg bg-slate-50 border border-slate-200">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="bg-white rounded-md border border-slate-200 px-3 py-2">
                    <div className="text-[11px] text-slate-500">共拉取企微成员</div>
                    <div className="text-base font-semibold text-slate-900 tabular-nums mt-0.5">
                      {wecomPreview.totalFetched} 人
                    </div>
                  </div>
                  <div className="bg-white rounded-md border border-slate-200 px-3 py-2">
                    <div className="text-[11px] text-slate-500">已绑定系统账号</div>
                    <div className="text-base font-semibold text-emerald-700 tabular-nums mt-0.5">
                      {wecomPreview.alreadyBoundCount} 人
                    </div>
                  </div>
                  <div className="bg-white rounded-md border border-slate-200 px-3 py-2">
                    <div className="text-[11px] text-slate-500">可自动匹配绑定</div>
                    <div className="text-base font-semibold text-indigo-700 tabular-nums mt-0.5">
                      {wecomPreview.autoBindable.length} 人
                    </div>
                  </div>
                  <div className="bg-white rounded-md border border-slate-200 px-3 py-2">
                    <div className="text-[11px] text-slate-500">待建档 / 疑似移出</div>
                    <div className="text-base font-semibold text-amber-700 tabular-nums mt-0.5">
                      {wecomPreview.pendingImport.length} / {wecomPreview.possiblyResigned.length} 人
                    </div>
                  </div>
                </div>

                {wecomPreview.autoBindable.length > 0 && (
                  <div className="bg-white rounded-md border border-emerald-200 p-2.5 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-emerald-800">
                        可自动匹配绑定已有系统账号（{wecomPreview.autoBindable.length} 人）
                      </span>
                      <button
                        type="button"
                        disabled={wecomBusy}
                        onClick={async () => {
                          setMsg('');
                          setWecomBusy(true);
                          try {
                            const r = await apiFetch<{ boundCount: number }>('/api/wecom/sync/apply', {
                              method: 'POST',
                              body: JSON.stringify({ bindings: wecomPreview.autoBindable }),
                            });
                            setMsg(`已自动绑定 ${r.boundCount} 名已有系统账号`);
                            setWecomPreview(null);
                            setResignedCheckedIds([]);
                            await load();
                          } catch (err: any) {
                            setMsg(err?.message || '自动绑定失败');
                          } finally {
                            setWecomBusy(false);
                          }
                        }}
                        className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-emerald-300 text-white rounded-lg cursor-pointer"
                      >
                        一键绑定这 {wecomPreview.autoBindable.length} 个已有账号
                      </button>
                    </div>
                    <div className="max-h-44 overflow-y-auto flex flex-wrap gap-1.5 text-[11px]">
                      {wecomPreview.autoBindable.map((x: any) => (
                        <span
                          key={x.userId}
                          className="px-2 py-1 rounded bg-emerald-50 text-emerald-800 border border-emerald-200"
                        >
                          {x.displayName} ({x.username}) ← {x.userid} · {x.matchBy}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {wecomPreview.pendingImport.length > 0 && (
                  <WecomPendingImportTable
                    members={wecomPreview.pendingImport}
                    departments={wecomDepts}
                    businessLines={businessLines}
                    benchmarks={benchmarks}
                    busy={wecomBusy}
                    onImport={async (items) => {
                      setWecomBusy(true);
                      try {
                        const r = await apiFetch<{
                          importedCount: number;
                          skipped?: { userid: string; name: string; reason: string }[];
                        }>('/api/wecom/sync/apply', {
                          method: 'POST',
                          body: JSON.stringify({ imports: items }),
                        });
                        const skipHint =
                          Array.isArray(r.skipped) && r.skipped.length > 0
                            ? `；跳过 ${r.skipped.length} 人（${r.skipped
                                .slice(0, 2)
                                .map((s) => `${s.name}: ${s.reason}`)
                                .join('；')}）`
                            : '';
                        setMsg(
                          `已成功导入建档并绑定企微 ${r.importedCount} 名成员${skipHint}`
                        );
                        await load();
                        if (wecomForm.syncDeptIds.length > 0) {
                          try {
                            const refreshed = await apiFetch('/api/wecom/sync/preview', {
                              method: 'POST',
                              body: JSON.stringify({ deptIds: wecomForm.syncDeptIds }),
                            });
                            setWecomPreview(refreshed);
                            setResignedCheckedIds([]);
                          } catch {
                            setWecomPreview(null);
                            setResignedCheckedIds([]);
                          }
                        } else {
                          setWecomPreview(null);
                          setResignedCheckedIds([]);
                        }
                      } finally {
                        setWecomBusy(false);
                      }
                    }}
                  />
                )}

                {wecomPreview.possiblyResigned.length > 0 && (
                  <div className="bg-rose-50 rounded-md border border-rose-200 p-2.5 space-y-2 text-[11px] text-rose-700">
                    {wecomPreview.isPartialScope && (
                      <div className="px-2.5 py-1.5 rounded bg-amber-50 border border-amber-200 text-amber-800">
                        提示：当前仅拉取部分部门，不在所选部门中的其他正常同事也会出现在此处，请核实确认后再勾选停用。
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">
                        以下已绑定账号不在当前所选同步部门中（{wecomPreview.possiblyResigned.length} 人，已勾选 {resignedCheckedIds.length} 人）：
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setResignedCheckedIds(
                              wecomPreview.possiblyResigned.map((x: any) => Number(x.userId))
                            )
                          }
                          className="px-2 py-1 bg-white hover:bg-rose-100 text-rose-700 border border-rose-200 rounded cursor-pointer"
                        >
                          全选
                        </button>
                        <button
                          type="button"
                          onClick={() => setResignedCheckedIds([])}
                          className="px-2 py-1 bg-white hover:bg-slate-100 text-slate-600 border border-slate-200 rounded cursor-pointer"
                        >
                          清空
                        </button>
                        <button
                          type="button"
                          disabled={wecomBusy || resignedCheckedIds.length === 0}
                          onClick={() => {
                            const selectedTargets = wecomPreview.possiblyResigned.filter((x: any) =>
                              resignedCheckedIds.includes(Number(x.userId))
                            );
                            const namesPreview = selectedTargets
                              .slice(0, 5)
                              .map((x: any) => `${x.displayName}(${x.wecomUserid})`)
                              .join('、');
                            setDialogConfig({
                              title: `确认停用 ${selectedTargets.length} 个登录账号？`,
                              description: `将停用：${namesPreview}${selectedTargets.length > 5 ? ' 等' : ''}。停用后其登录会话将立即失效。`,
                              confirmText: '确认停用',
                              tone: 'rose',
                              onConfirm: async () => {
                                setWecomBusy(true);
                                try {
                                  const r = await apiFetch<{ deactivatedCount: number }>(
                                    '/api/wecom/sync/apply',
                                    {
                                      method: 'POST',
                                      body: JSON.stringify({
                                        deactivations: resignedCheckedIds,
                                      }),
                                    }
                                  );
                                  setMsg(`已停用 ${r.deactivatedCount} 个离职/移出账号`);
                                  setWecomPreview(null);
                                  setResignedCheckedIds([]);
                                  await load();
                                } finally {
                                  setWecomBusy(false);
                                }
                              },
                            });
                          }}
                          className="px-2.5 py-1 bg-rose-600 hover:bg-rose-700 disabled:bg-rose-300 text-white rounded cursor-pointer"
                        >
                          停用已勾选的 {resignedCheckedIds.length} 个账号
                        </button>
                      </div>
                    </div>
                    <div className="max-h-44 overflow-y-auto flex flex-wrap gap-1.5">
                      {wecomPreview.possiblyResigned.map((x: any) => {
                        const uid = Number(x.userId);
                        const checked = resignedCheckedIds.includes(uid);
                        return (
                          <label
                            key={x.userId}
                            className={`inline-flex items-center gap-1.5 px-2 py-1 rounded border cursor-pointer select-none ${
                              checked
                                ? 'bg-rose-100 text-rose-900 border-rose-400 font-medium'
                                : 'bg-white text-rose-700 border-rose-200 hover:bg-rose-50/70'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setResignedCheckedIds((prev) =>
                                    prev.includes(uid) ? prev : [...prev, uid]
                                  );
                                } else {
                                  setResignedCheckedIds((prev) => prev.filter((id) => id !== uid));
                                }
                              }}
                              className="rounded border-rose-300 text-rose-600"
                            />
                            <span>
                              {x.displayName} ({x.wecomUserid})
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 卡片 3：最近消息投递日志 */}
          <div className="bg-white rounded-xl border border-slate-200 overflow-x-auto">
            <div className="px-4 py-3 border-b border-slate-100 text-xs font-semibold text-slate-800">
              最近企业微信消息投递记录（{wecomLogs.length}）
            </div>
            <table className="w-full min-w-[640px] text-xs text-left">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  <th className="px-3 py-2">时间</th>
                  <th className="px-3 py-2">接收人</th>
                  <th className="px-3 py-2">消息标题</th>
                  <th className="px-3 py-2">状态</th>
                  <th className="px-3 py-2">说明</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {wecomLogs.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-3 py-6 text-center text-slate-400">
                      暂无企业微信消息投递记录
                    </td>
                  </tr>
                ) : (
                  wecomLogs.map((l) => (
                    <tr key={l.id}>
                      <td className="px-3 py-2 text-slate-500 tabular-nums">{l.created_at}</td>
                      <td className="px-3 py-2">{l.receiver_name || l.wecom_userid}</td>
                      <td className="px-3 py-2 font-medium text-slate-800">{l.title}</td>
                      <td className="px-3 py-2">
                        <span
                          className={`px-1.5 py-0.5 rounded text-[11px] ${
                            l.status === '成功'
                              ? 'bg-emerald-50 text-emerald-700'
                              : 'bg-rose-50 text-rose-700'
                          }`}
                        >
                          {l.status}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-slate-500">{l.error_msg || '已送达'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'ai-llm' && (
        <div className="space-y-5">
          <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 text-xs max-w-2xl">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                AI 大模型配置（同时驱动「全员 AI 智能助手」与「主计划 AI 平衡建议」）
              </h3>
              <p className="text-slate-500 mt-0.5">
                启用并填写兼容 OpenAI 格式的大模型密钥后，全站右下角「AI 助手」与主计划解释均自动升级为大模型智能问答；未启用或超时时自动无缝降级为「本地系统智能诊断 + 内置规则引擎」。
              </p>
            </div>
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setAiSaving(true);
                setMsg('');
                try {
                  await apiFetch('/api/ai-llm/config', {
                    method: 'PUT',
                    body: JSON.stringify({
                      enabled: aiForm.enabled,
                      apiBaseUrl: aiForm.apiBaseUrl,
                      apiKey: aiForm.apiKey,
                      modelName: aiForm.modelName,
                      timeoutMs: aiForm.timeoutMs,
                    }),
                  });
                  const refreshed = await apiFetch('/api/ai-llm/config');
                  if (refreshed?.config) {
                    setAiForm((prev) => ({
                      ...prev,
                      enabled: Boolean(refreshed.config.enabled),
                      hasApiKey: Boolean(refreshed.config.hasApiKey),
                      apiKeyMasked: refreshed.config.apiKeyMasked || '',
                      apiKey: '',
                    }));
                  }
                  setMsg('AI 大模型配置已保存');
                } catch (err: any) {
                  setMsg(err?.message || '保存 AI 配置失败');
                } finally {
                  setAiSaving(false);
                }
              }}
              className="space-y-3"
            >
              <label className="flex items-center gap-2 cursor-pointer font-medium text-slate-800">
                <input
                  type="checkbox"
                  checked={aiForm.enabled}
                  onChange={(e) => setAiForm({ ...aiForm, enabled: e.target.checked })}
                />
                <span>启用 OpenAI 兼容大模型（主计划解释 + 全员 AI 对话助手）</span>
              </label>
              <div>
                <label className="block text-slate-700 font-medium mb-1">API Base URL（OpenAI 兼容格式）</label>
                <input
                  value={aiForm.apiBaseUrl}
                  onChange={(e) => setAiForm({ ...aiForm, apiBaseUrl: e.target.value })}
                  placeholder="如 https://api.deepseek.com/v1"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-slate-700 font-medium mb-1">
                  API Key {aiForm.hasApiKey && <span className="text-emerald-700 font-normal">（已配置：{aiForm.apiKeyMasked}）</span>}
                </label>
                <input
                  type="password"
                  value={aiForm.apiKey}
                  onChange={(e) => setAiForm({ ...aiForm, apiKey: e.target.value })}
                  placeholder={aiForm.hasApiKey ? '留空保持当前密钥不变' : '请输入 API Key'}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-700 font-medium mb-1">模型名称</label>
                  <input
                    value={aiForm.modelName}
                    onChange={(e) => setAiForm({ ...aiForm, modelName: e.target.value })}
                    placeholder="deepseek-chat / gpt-4o-mini / qwen-plus"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-700 font-medium mb-1">请求超时 (ms)</label>
                  <input
                    type="number"
                    min={3000}
                    max={60000}
                    value={aiForm.timeoutMs}
                    onChange={(e) => setAiForm({ ...aiForm, timeoutMs: Number(e.target.value || 15000) })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg tabular-nums"
                  />
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={aiSaving}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
                >
                  {aiSaving ? '正在保存...' : '保存 AI 配置'}
                </button>
                <button
                  type="button"
                  disabled={aiTesting}
                  onClick={async () => {
                    setAiTesting(true);
                    setAiTestResult(null);
                    try {
                      const res = await apiFetch<{ ok: boolean; latencyMs: number; model: string; replyPreview: string }>(
                        '/api/ai-llm/test',
                        {
                          method: 'POST',
                          body: JSON.stringify({
                            apiBaseUrl: aiForm.apiBaseUrl,
                            apiKey: aiForm.apiKey,
                            modelName: aiForm.modelName,
                            timeoutMs: aiForm.timeoutMs,
                          }),
                        }
                      );
                      setAiTestResult({
                        ok: true,
                        text: `连通正常（模型 ${res.model} · 耗时 ${res.latencyMs}ms · 返回：${res.replyPreview}）`,
                      });
                    } catch (err: any) {
                      setAiTestResult({ ok: false, text: err?.message || '连接测试失败' });
                    } finally {
                      setAiTesting(false);
                    }
                  }}
                  className="px-4 py-2 bg-slate-100 hover:bg-slate-200 disabled:opacity-50 text-slate-800 font-medium rounded-lg cursor-pointer"
                >
                  {aiTesting ? '测试中...' : '测试连通性'}
                </button>
              </div>
              {aiTestResult && (
                <div
                  className={`p-2.5 rounded-lg border text-xs ${
                    aiTestResult.ok
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : 'bg-rose-50 border-rose-200 text-rose-700'
                  }`}
                >
                  {aiTestResult.text}
                </div>
              )}
            </form>
          </div>

          {/* 全员 AI 提问记录与热点洞察 */}
          <div className="bg-white rounded-xl border border-slate-200 p-5 space-y-4 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">全员 AI 提问记录与热点洞察</h3>
                <p className="text-slate-500 mt-0.5">
                  累计提问 <strong>{aiLogsStats.totalQuestions}</strong> 次 · 涉及用户 <strong>{aiLogsStats.uniqueUsers}</strong> 人，可协助管理员发现新人高频卡点与完善培训手册。
                </p>
              </div>
              <button
                type="button"
                disabled={aiLogsLoading}
                onClick={() => {
                  setAiLogPage(0);
                  loadAiLogs(0);
                }}
                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium cursor-pointer"
              >
                {aiLogsLoading ? '加载中...' : '刷新 / 查询提问记录'}
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={aiLogRole}
                onChange={(e) => {
                  const nextRole = e.target.value;
                  setAiLogRole(nextRole);
                  setAiLogPage(0);
                  void loadAiLogs(0, nextRole, aiLogMode);
                }}
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部角色</option>
                {Object.entries(ROLE_LABELS).map(([k, v]) => (
                  <option key={k} value={k}>{v}</option>
                ))}
              </select>
              <select
                value={aiLogMode}
                onChange={(e) => {
                  const nextMode = e.target.value;
                  setAiLogMode(nextMode);
                  setAiLogPage(0);
                  void loadAiLogs(0, aiLogRole, nextMode);
                }}
                className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部模式</option>
                <option value="llm">外部大模型</option>
                <option value="local_fallback">本地智能诊断</option>
              </select>
              <input
                value={aiLogKw}
                onChange={(e) => setAiLogKw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    setAiLogPage(0);
                    void loadAiLogs(0);
                  }
                }}
                placeholder="搜索提问内容或姓名/工号（回车查询）..."
                className="px-3 py-1.5 border border-slate-300 rounded-lg flex-1 min-w-[200px]"
              />
            </div>

            {aiLogs.length === 0 ? (
              <div className="py-8 text-center text-slate-400 border border-dashed border-slate-200 rounded-lg">
                点击右上角「刷新 / 查询提问记录」查看员工提问与诊断详情
              </div>
            ) : (
              <div className="space-y-2.5">
                {aiLogs.map((item) => (
                  <div key={item.id} className="p-3 rounded-xl border border-slate-200 bg-slate-50/60 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-slate-800">{item.displayName}</span>
                        <span className="font-mono text-slate-400">({item.username})</span>
                        <span className="px-1.5 py-0.2 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                          {ROLE_LABELS[item.role as UserRole] || item.role}
                        </span>
                        <span
                          className={`px-1.5 py-0.2 rounded ${
                            item.sourceMode === 'llm'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : 'bg-amber-50 text-amber-700 border border-amber-200'
                          }`}
                        >
                          {item.sourceMode === 'llm' ? '大模型' : '本地诊断'}
                        </span>
                        {Array.isArray(item.toolsUsed) && item.toolsUsed.length > 0 && (
                          <span className="text-slate-400">工具：{item.toolsUsed.join(', ')}</span>
                        )}
                      </div>
                      <span>{item.createdAt}</span>
                    </div>
                    <div className="font-medium text-slate-900">问：{item.question}</div>
                    {item.answer && (
                      <div className="text-slate-600 line-clamp-3 whitespace-pre-wrap">
                        答：{item.answer}
                      </div>
                    )}
                  </div>
                ))}
                {aiLogsTotal > 20 && (
                  <div className="flex items-center justify-between pt-2">
                    <span className="text-slate-500">共 {aiLogsTotal} 条</span>
                    <div className="flex gap-2">
                      <button
                        type="button"
                        disabled={aiLogPage === 0 || aiLogsLoading}
                        onClick={() => {
                          const next = Math.max(0, aiLogPage - 1);
                          setAiLogPage(next);
                          loadAiLogs(next);
                        }}
                        className="px-2.5 py-1 border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
                      >
                        上一页
                      </button>
                      <button
                        type="button"
                        disabled={(aiLogPage + 1) * 20 >= aiLogsTotal || aiLogsLoading}
                        onClick={() => {
                          const next = aiLogPage + 1;
                          setAiLogPage(next);
                          loadAiLogs(next);
                        }}
                        className="px-2.5 py-1 border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
                      >
                        下一页
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>

      {deleteUserTarget && (
        <div
          className="fixed inset-0 m-0! bg-slate-900/50 z-50 flex items-center justify-center p-4"
          onClick={() => {
            if (!deleteUserBusy) setDeleteUserTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl max-w-md w-full p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                <Trash2 className="w-4 h-4 text-rose-600" />
                安全物理删除系统账号
              </h3>
              <button
                type="button"
                disabled={deleteUserBusy}
                onClick={() => setDeleteUserTarget(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-2 text-slate-600 leading-relaxed">
              <p>
                确定要物理删除账号 <strong className="text-slate-900">{deleteUserTarget.display_name}</strong>（登录名{' '}
                <code className="font-mono text-slate-800">{deleteUserTarget.username}</code>）吗？
              </p>
              <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] space-y-1">
                <div>• 本操作仅清理<strong>本系统内部</strong>账号数据（若为工程师角色且无业务记录，将同步清理其工程师档案）。</div>
                <div>• <strong>绝对不会</strong>修改或删除企业微信通讯录中的任何人员或部门数据。</div>
                <div>• 若账号担任项目 PM 或存在历史业务数据，系统将自动拦截并提示改用「停用」。</div>
              </div>
            </div>

            {deleteUserErr && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 space-y-2">
                <div className="font-medium">{deleteUserErr}</div>
                {deleteUserBlockers.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {deleteUserBlockers.map((b) => (
                      <span
                        key={b.label}
                        className="px-2 py-0.5 rounded bg-white border border-rose-200 text-[11px] text-rose-700"
                      >
                        {b.label}：{b.count} 条
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={deleteUserBusy}
                onClick={() => setDeleteUserTarget(null)}
                className="px-3.5 py-2 border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                取消
              </button>
              {deleteUserErr && deleteUserCanDeactivate && Number(deleteUserTarget.is_active) === 1 && (
                <button
                  type="button"
                  disabled={deleteUserBusy}
                  onClick={async () => {
                    setDeleteUserBusy(true);
                    try {
                      await apiFetch(`/api/users/${deleteUserTarget.id}`, {
                        method: 'PATCH',
                        body: JSON.stringify({ isActive: false }),
                      });
                      const uName = deleteUserTarget.username;
                      setDeleteUserTarget(null);
                      setMsg(`账号「${uName}」已停用，历史数据已完整保留。`);
                      await load();
                    } catch (err: any) {
                      setDeleteUserErr(err?.message || '停用失败');
                    } finally {
                      setDeleteUserBusy(false);
                    }
                  }}
                  className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
                >
                  改为停用
                </button>
              )}
              <button
                type="button"
                disabled={deleteUserBusy}
                onClick={async () => {
                  setDeleteUserBusy(true);
                  setDeleteUserErr('');
                  setDeleteUserCanDeactivate(false);
                  setDeleteUserBlockers([]);
                  try {
                    const res = await apiFetch<{
                      deletedUsername: string;
                      deletedEngineerToo?: boolean;
                    }>(`/api/users/${deleteUserTarget.id}`, { method: 'DELETE' });
                    setDeleteUserTarget(null);
                    setMsg(
                      `已安全物理删除账号「${res.deletedUsername}」${
                        res.deletedEngineerToo ? '及关联空工程师档案' : ''
                      }，企业微信数据不受影响。`
                    );
                    await load();
                  } catch (err: any) {
                    setDeleteUserErr(err?.message || '物理删除账号失败');
                    setDeleteUserCanDeactivate(Boolean(err?.data?.canDeactivate));
                    if (Array.isArray(err?.data?.blockers)) {
                      setDeleteUserBlockers(err.data.blockers);
                    }
                  } finally {
                    setDeleteUserBusy(false);
                  }
                }}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
              >
                {deleteUserBusy ? '校验并删除中...' : '确认安全物理删除'}
              </button>
            </div>
          </div>
        </div>
      )}

      {editUserTarget && (
        <div
          className="fixed inset-0 m-0! z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!editUserBusy) setEditUserTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="font-semibold text-slate-900">
                编辑账号 / 重置密码（{editUserTarget.username}）
              </h3>
              <button
                type="button"
                disabled={editUserBusy}
                onClick={() => { if (!editUserBusy) setEditUserTarget(null); }}
                className="text-slate-400 hover:text-slate-600 cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleSaveEditUser} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">显示姓名 *</label>
                <input
                  required
                  value={editUserForm.displayName}
                  onChange={(e) =>
                    setEditUserForm({ ...editUserForm, displayName: e.target.value })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">所属部门</label>
                <input
                  value={editUserForm.department}
                  onChange={(e) =>
                    setEditUserForm({ ...editUserForm, department: e.target.value })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">RBAC 角色 *</label>
                  <select
                    value={editUserForm.role}
                    onChange={(e) =>
                      setEditUserForm({ ...editUserForm, role: e.target.value as UserRole })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {Object.entries(ROLE_LABELS).map(([k, v]) => (
                      <option key={k} value={k}>{v}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-700 mb-1">关联工程师档案</label>
                  <select
                    value={editUserForm.engineerId}
                    onChange={(e) =>
                      setEditUserForm({ ...editUserForm, engineerId: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">不绑定</option>
                    {engineers.map((e) => {
                      const boundOther = users.find(
                        (u) =>
                          u.engineer_id &&
                          Number(u.engineer_id) === Number(e.id) &&
                          Number(u.is_active) === 1 &&
                          Number(u.id) !== Number(editUserTarget?.id)
                      );
                      return (
                        <option key={e.id} value={e.id} disabled={Boolean(boundOther)}>
                          {e.name} ({e.engineer_code} · {e.job_role}){boundOther ? ` [已绑定: ${boundOther.username}]` : ''}
                        </option>
                      );
                    })}
                  </select>
                </div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  企业微信账号 (userid，留空则解绑)
                </label>
                <input
                  value={editUserForm.wecomUserid}
                  onChange={(e) =>
                    setEditUserForm({ ...editUserForm, wecomUserid: e.target.value })
                  }
                  placeholder="例如：ZhangSan（需与企微通讯录账号一致）"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">
                  重置登录密码（留空则不修改，至少 6 位）
                </label>
                <input
                  type="password"
                  minLength={6}
                  value={editUserForm.resetPassword}
                  onChange={(e) =>
                    setEditUserForm({ ...editUserForm, resetPassword: e.target.value })
                  }
                  placeholder="输入新密码以重置"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={editUserBusy}
                  onClick={() => setEditUserTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={editUserBusy}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {editUserBusy ? '保存中...' : '保存修改'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
