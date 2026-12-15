import React, { useEffect, useState } from 'react';
import {
  Plus,
  Users,
  Layers,
  AlertTriangle,
  CheckCircle2,
  X,
  Hand,
  Sparkles,
  ArrowRightCircle,
  Search,
} from 'lucide-react';
import { apiFetch, fmtMoney, fmtPct, type CurrentUser } from '../api';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import {
  PROJECT_CATEGORIES,
  PROJECT_TYPES,
  STAGE_CHAINS,
  JOB_ROLES,
  EXP_LEVELS,
  MEMBER_ROLES,
  getLocalDateStr,
  getLocalDateOffsetStr,
  type ProjectCategory,
} from '../shared/domain';

interface ProjectsPageProps {
  user: CurrentUser;
}

export const ProjectsPage: React.FC<ProjectsPageProps> = ({ user }) => {
  const [projects, setProjects] = useState<any[]>([]);
  const [engineers, setEngineers] = useState<any[]>([]);
  const [businessLines, setBusinessLines] = useState<any[]>([]);
  const [templateSets, setTemplateSets] = useState<any[]>([]);
  const [stageTemplates, setStageTemplates] = useState<any[]>([]);
  const [pmOptions, setPmOptions] = useState<any[]>([]);
  const [projSearch, setProjSearch] = useState('');
  const [projBizFilter, setProjBizFilter] = useState('');
  const [projPage, setProjPage] = useState(0);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [showNewBizInline, setShowNewBizInline] = useState(false);
  const [newBizName, setNewBizName] = useState('');
  const [newStageForm, setNewStageForm] = useState({ stageName: '', plannedHours: 0 });
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState<'ALL' | 'OPEN_POOL' | 'BOARD' | 'TERMINATED'>('ALL');
  const [terminateTarget, setTerminateTarget] = useState<any>(null);
  const [terminateReason, setTerminateReason] = useState('');
  const [restartTarget, setRestartTarget] = useState<any>(null);
  const [restartForm, setRestartForm] = useState({
    reason: '',
    newPlanD3Date: '',
    restoreMembers: true,
  });
  const [showCreate, setShowCreate] = useState(false);
  const [detail, setDetail] = useState<any>(null);
  const [detailTab, setDetailTab] = useState<'stages' | 'members' | 'demands' | 'settings'>('members');
  const [projEditForm, setProjEditForm] = useState({
    status: '进行中',
    isOpenPool: false,
    actualAcceptDate: '',
    acceptScore: '',
    budgetHours: 0,
    baselineQuote: 0,
    cbbMaterialAmount: 0,
    totalMaterialAmount: 0,
    pmUserId: '',
    notes: '',
  });
  const [editMemberTarget, setEditMemberTarget] = useState<any>(null);
  const [editMemberForm, setEditMemberForm] = useState({
    memberRole: '协助工程师',
    assignedJobRole: '机械',
    changeReason: '',
  });
  const [toast, setToast] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(
    null
  );

  const canManage =
    user.role === 'admin' || user.role === 'pm' || user.role === 'dispatcher';
  const canEditProject = (p: any) =>
    user.role === 'admin' ||
    user.role === 'dispatcher' ||
    (user.role === 'pm' && (!p?.pm_user_id || Number(p.pm_user_id) === Number(user.id)));

  const [createForm, setCreateForm] = useState({
    projectCode: '',
    name: '',
    customerBusiness: '',
    projectCategory: '技术研发类' as ProjectCategory,
    projectType: '新方案',
    templateCategory: 'A类-全新研发',
    overviewRoles: ['系统工程师', '机械', '电气'] as string[],
    overviewHeadcount: 14,
    planStartDate: getLocalDateStr(),
    planD3Date: getLocalDateOffsetStr(45),
    budgetHours: 440,
    baselineQuote: 500000,
    leadEngineerId: '',
    pmUserId: '',
    isOpenPool: false,
    applyTemplate: true,
    notes: '',
  });

  const [memberForm, setMemberForm] = useState({
    engineerId: '',
    memberRole: '协助工程师',
    assignedJobRole: '机械',
    changeReason: '项目阶段推进增补人员',
    notes: '',
  });

  const [demandForm, setDemandForm] = useState({
    stageName: '',
    jobRole: '机械',
    expLevel: '中级',
    demandHeadcount: 1,
    demandHours: 40,
  });

  const load = async () => {
    setLoading(true);
    try {
      const [pRes, eRes, blRes, stRes, tsRes, pmRes] = await Promise.all([
        apiFetch('/api/projects'),
        apiFetch('/api/engineers?scope=basic'),
        apiFetch('/api/business-lines?activeOnly=1'),
        apiFetch('/api/stage-templates'),
        apiFetch('/api/template-sets'),
        canManage ? apiFetch('/api/users/pm-options').catch(() => ({ pms: [] })) : Promise.resolve({ pms: [] }),
      ]);
      setProjects(pRes.projects || []);
      setEngineers(eRes.engineers || []);
      const bls = blRes.businessLines || [];
      setBusinessLines(bls);
      setStageTemplates(stRes.stageTemplates || []);
      const pms = pmRes.pms || [];
      setPmOptions(pms);
      const sets = tsRes.templateSets || [];
      setTemplateSets(sets);
      setCreateForm((prev) => {
        const activeTpl = sets.find((s: any) => s.name === prev.templateCategory) || sets[0];
        const defaultPm =
          pms.find((u: any) => Number(u.id) === Number(user.id)) || pms[0];
        return {
          ...prev,
          leadEngineerId:
            !prev.leadEngineerId && (eRes.engineers || []).length > 0
              ? String(eRes.engineers[0].id)
              : prev.leadEngineerId,
          pmUserId: !prev.pmUserId && defaultPm ? String(defaultPm.id) : prev.pmUserId,
          customerBusiness:
            !prev.customerBusiness && bls.length > 0 ? bls[0].name : prev.customerBusiness,
          templateCategory: activeTpl ? activeTpl.name : prev.templateCategory,
          overviewHeadcount: activeTpl && !prev.name ? Number(activeTpl.total_headcount || 1) : prev.overviewHeadcount,
          budgetHours: activeTpl && !prev.name ? Number(activeTpl.total_hours || 0) : prev.budgetHours,
        };
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const openDetail = async (id: number) => {
    const res = await apiFetch(`/api/projects/${id}`);
    setDetail(res);
    const p = res.project;
    setProjEditForm({
      status: p.status || '进行中',
      isOpenPool: p.is_open_pool === 1,
      actualAcceptDate: p.actual_accept_date || '',
      acceptScore: p.accept_score !== null && p.accept_score !== undefined ? String(p.accept_score) : '',
      budgetHours: Number(p.budget_hours || 0),
      baselineQuote: Number(p.baseline_quote || 0),
      cbbMaterialAmount: Number(p.cbb_material_amount || 0),
      totalMaterialAmount: Number(p.total_material_amount || 0),
      pmUserId: p.pm_user_id ? String(p.pm_user_id) : '',
      notes: p.notes || '',
    });
  };

  const handleSaveProjectSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: projEditForm.status,
          isOpenPool: projEditForm.isOpenPool,
          actualAcceptDate: projEditForm.actualAcceptDate,
          acceptScore: projEditForm.acceptScore === '' ? null : Number(projEditForm.acceptScore),
          budgetHours: projEditForm.budgetHours,
          baselineQuote: projEditForm.baselineQuote,
          cbbMaterialAmount: projEditForm.cbbMaterialAmount,
          totalMaterialAmount: projEditForm.totalMaterialAmount,
          pmUserId: projEditForm.pmUserId ? Number(projEditForm.pmUserId) : undefined,
          notes: projEditForm.notes,
        }),
      });
      await openDetail(detail.project.id);
      await load();
      setToast({ type: 'ok', text: '项目验收、CBB 物料与状态配置已保存' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '保存失败' });
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setToast(null);
    try {
      const res = await apiFetch('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          ...createForm,
          leadEngineerId: Number(createForm.leadEngineerId),
          pmUserId: createForm.pmUserId ? Number(createForm.pmUserId) : undefined,
        }),
      });
      setShowCreate(false);
      await load();
      if (res.borrowWarning?.triggered) {
        setToast({ type: 'warn', text: res.borrowWarning.message });
      } else {
        setToast({
          type: 'ok',
          text: `立项成功！已同步生成项目组 ${res.teamCode} 并初始化阶段链`,
        });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '立项失败' });
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    try {
      const res = await apiFetch(`/api/projects/${detail.project.id}/members`, {
        method: 'POST',
        body: JSON.stringify({
          ...memberForm,
          engineerId: Number(memberForm.engineerId),
        }),
      });
      await openDetail(detail.project.id);
      await load();
      if (res.borrowWarning?.triggered) {
        setToast({ type: 'warn', text: res.borrowWarning.message });
      } else {
        setToast({ type: 'ok', text: '成员已加入项目组' });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '添加成员失败' });
    }
  };

  const handleExitMember = (memberId: number) => {
    if (!detail) return;
    const targetProjectId = detail.project.id;
    setDialogConfig({
      title: '办理项目成员退出',
      description: '成员退出后将保留历史派工与报工记录，仅更新退出日期与状态。',
      confirmText: '确认退出',
      tone: 'rose',
      fields: [
        {
          key: 'reason',
          label: '退出原因（留痕必填）',
          type: 'text',
          required: true,
          defaultValue: '阶段任务已完成退出',
        },
      ],
      onConfirm: async (vals) => {
        try {
          await apiFetch(`/api/projects/${targetProjectId}/members/${memberId}`, {
            method: 'PATCH',
            body: JSON.stringify({ memberStatus: '已退出', changeReason: vals.reason }),
          });
          await openDetail(targetProjectId);
          setToast({ type: 'ok', text: '已办理成员退出，历史记录保留不改写' });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '操作失败' });
        }
      },
    });
  };

  const handleUpdateMemberRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !editMemberTarget) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}/members/${editMemberTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify(editMemberForm),
      });
      setEditMemberTarget(null);
      await openDetail(detail.project.id);
      setToast({ type: 'ok', text: '成员组内角色/岗位已调整并留痕' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '调整失败' });
    }
  };

  const handleTransitionStage = (toStage: string) => {
    if (!detail) return;
    const targetProjectId = detail.project.id;
    setDialogConfig({
      title: `推进项目阶段至「${toStage}」`,
      description: '系统将自动完结当前阶段并记录阶段流转审计日志。',
      confirmText: '确认推进',
      fields: [
        {
          key: 'note',
          label: '阶段交付物说明',
          type: 'textarea',
          defaultValue: '阶段评审通过',
        },
      ],
      onConfirm: async (vals) => {
        try {
          await apiFetch(`/api/projects/${targetProjectId}/transition-stage`, {
            method: 'POST',
            body: JSON.stringify({ toStage, deliverableNote: vals.note || '' }),
          });
          await openDetail(targetProjectId);
          await load();
          setToast({ type: 'ok', text: `项目阶段已流转至 ${toStage}` });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '阶段流转失败' });
        }
      },
    });
  };

  const handleAddDemand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail) return;
    try {
      await apiFetch(`/api/projects/${detail.project.id}/demands`, {
        method: 'POST',
        body: JSON.stringify(demandForm),
      });
      await openDetail(detail.project.id);
      await load();
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '新增需求失败' });
    }
  };

  const handleApplyTemplate = async () => {
    if (!detail) return;
    try {
      const res = await apiFetch(`/api/projects/${detail.project.id}/apply-template`, {
        method: 'POST',
        body: JSON.stringify({ templateCategory: detail.project.template_category }),
      });
      await openDetail(detail.project.id);
      await load();
      setToast({
        type: 'ok',
        text: `已套用 ${detail.project.template_category} 标准模板（新增 ${res.insertedCount} 条岗位需求，合计 ${res.totalHours}h）`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '套用模板失败' });
    }
  };

  const handleClaimOpenProject = (projectId: number) => {
    setDialogConfig({
      title: '自主报名认领开放项目',
      description: '提交认领申请后，由项目经理或调度岗审核通过即可自动加入该项目组。',
      confirmText: '提交认领申请',
      tone: 'emerald',
      fields: [
        {
          key: 'hours',
          label: '每周可投入工时 (整小时)',
          type: 'number',
          required: true,
          min: 1,
          step: 1,
          defaultValue: '24',
        },
        {
          key: 'note',
          label: '报名说明与擅长方向',
          type: 'textarea',
          required: true,
          defaultValue: '可每周投入24h支援现场调试与程序联调',
        },
      ],
      onConfirm: async (vals) => {
        try {
          await apiFetch(`/api/open-pool/${projectId}/claim`, {
            method: 'POST',
            body: JSON.stringify({
              applyJobRole: user.jobRole || '软件',
              availableHoursPerWeek: Number(vals.hours || 24),
              applyNote: vals.note || '',
            }),
          });
          await load();
          setToast({ type: 'ok', text: '已提交认领申请，等待项目经理/调度岗确认入组' });
        } catch (err: any) {
          setToast({ type: 'err', text: err?.message || '报名认领失败' });
        }
      },
    });
  };

  const handleTerminateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!terminateTarget) return;
    setToast(null);
    try {
      const res = await apiFetch(`/api/projects/${terminateTarget.id}/terminate`, {
        method: 'POST',
        body: JSON.stringify({ reason: terminateReason }),
      });
      setTerminateTarget(null);
      setTerminateReason('');
      await load();
      setToast({
        type: 'ok',
        text: `已一键中止项目：撤销未报派工 ${res.revokedDispatches} 条、收口已报派工 ${res.settledDispatches} 条、退出成员 ${res.exitedMembers} 人`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '中止项目失败' });
    }
  };

  const handleRestartProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restartTarget) return;
    setToast(null);
    try {
      const res = await apiFetch(`/api/projects/${restartTarget.id}/restart`, {
        method: 'POST',
        body: JSON.stringify(restartForm),
      });
      setRestartTarget(null);
      setRestartForm({ reason: '', newPlanD3Date: '', restoreMembers: true });
      await load();
      const skipNote =
        res.skippedCoreMembers?.length > 0
          ? `（跨业务 Core 需重新审批入组：${res.skippedCoreMembers.join('、')}）`
          : '';
      setToast({
        type: 'ok',
        text: `项目已重新启动，恢复项目组成员 ${res.restoredMembers} 人${skipNote}`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '重新启动项目失败' });
    }
  };

  const isEngineer = user.role === 'engineer';
  const myActiveProjects = projects.filter(
    (p) => Number(p.is_current_member) === 1 && p.status !== '已终止'
  );
  const openClaimProjects = projects.filter(
    (p) => Number(p.is_open_pool) === 1 && Number(p.is_current_member) !== 1 && p.status === '进行中'
  );

  const baseProjects =
    viewMode === 'TERMINATED'
      ? projects.filter((p) => p.status === '已终止')
      : viewMode === 'OPEN_POOL'
        ? isEngineer
          ? openClaimProjects
          : projects.filter((p) => p.is_open_pool && p.status !== '已终止')
        : isEngineer
          ? myActiveProjects
          : projects.filter((p) => p.status !== '已终止');

  const kwProj = projSearch.trim().toLowerCase();
  const visibleProjects = baseProjects.filter((p) => {
    if (projBizFilter && p.customer_business !== projBizFilter) return false;
    if (!kwProj) return true;
    return (
      String(p.project_code || '').toLowerCase().includes(kwProj) ||
      String(p.name || '').toLowerCase().includes(kwProj) ||
      String(p.pm_name || '').toLowerCase().includes(kwProj) ||
      String(p.lead_engineer_name || '').toLowerCase().includes(kwProj)
    );
  });
  const PROJ_PAGE_SIZE = 12;
  const projMaxPage = Math.max(0, Math.ceil(visibleProjects.length / PROJ_PAGE_SIZE) - 1);
  const projSafePage = Math.min(projPage, projMaxPage);
  const pagedProjects = visibleProjects.slice(
    projSafePage * PROJ_PAGE_SIZE,
    (projSafePage + 1) * PROJ_PAGE_SIZE
  );

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">
            项目全生命周期与项目组管理
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            立项即同步建立项目组并初始化阶段链；派工与报工仅限该项目组“在组”成员
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center bg-slate-100 p-1 rounded-lg text-xs font-medium">
            <button
              onClick={() => {
                setViewMode('ALL');
                setProjPage(0);
              }}
              className={`px-3 py-1.5 rounded-md cursor-pointer ${
                viewMode === 'ALL' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              {isEngineer
                ? `我所在的项目 (${myActiveProjects.length})`
                : `在研/已交付 (${projects.filter((p) => p.status !== '已终止').length})`}
            </button>
            <button
              onClick={() => {
                setViewMode('OPEN_POOL');
                setProjPage(0);
              }}
              className={`px-3 py-1.5 rounded-md cursor-pointer ${
                viewMode === 'OPEN_POOL' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              {isEngineer
                ? `开放认领池 (${openClaimProjects.length})`
                : `开放认领池 (${projects.filter((p) => p.is_open_pool && p.status !== '已终止').length})`}
            </button>
            <button
              onClick={() => setViewMode('BOARD')}
              className={`px-3 py-1.5 rounded-md cursor-pointer ${
                viewMode === 'BOARD' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              进度泳道看板
            </button>
            {!isEngineer && (
              <button
                onClick={() => {
                  setViewMode('TERMINATED');
                  setProjPage(0);
                }}
                className={`px-3 py-1.5 rounded-md cursor-pointer ${
                  viewMode === 'TERMINATED' ? 'bg-white text-rose-700 shadow-sm' : 'text-slate-600'
                }`}
              >
                已终止 ({projects.filter((p) => p.status === '已终止').length})
              </button>
            )}
          </div>
          {canManage && (
            <button
              onClick={() => setShowCreate(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>项目立项登记</span>
            </button>
          )}
        </div>
      </div>

      {toast && (
        <div
          className={`flex items-center justify-between p-3.5 rounded-xl border text-sm ${
            toast.type === 'warn'
              ? 'bg-amber-50 border-amber-300 text-amber-900'
              : toast.type === 'err'
              ? 'bg-rose-50 border-rose-200 text-rose-700'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <div className="flex flex-wrap items-center gap-2">
            {toast.type === 'warn' || toast.type === 'err' ? (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            )}
            <span>{toast.text}</span>
          </div>
          <button onClick={() => setToast(null)} className="text-xs underline cursor-pointer">
            关闭
          </button>
        </div>
      )}

      {viewMode !== 'BOARD' && (
        <div className="bg-white p-3.5 rounded-xl border border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto">
            <div className="relative w-full sm:w-64">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2" />
              <input
                value={projSearch}
                onChange={(e) => {
                  setProjSearch(e.target.value);
                  setProjPage(0);
                }}
                placeholder="搜项目编号 / 名称 / PM / 主责工程师..."
                className="pl-7 pr-3 py-1.5 border border-slate-300 rounded-lg w-full"
              />
            </div>
            <select
              value={projBizFilter}
              onChange={(e) => {
                setProjBizFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
            >
              <option value="">全部业务线</option>
              {businessLines.map((b) => (
                <option key={b.id} value={b.name}>{b.name}</option>
              ))}
            </select>
          </div>
          <span className="text-slate-500">共 {visibleProjects.length} 个项目</span>
        </div>
      )}

      {viewMode === 'BOARD' ? (
        <div className="space-y-6">
          {(['技术研发类', '产品设计类'] as const).map((cat) => {
            const tplCols = stageTemplates
              .filter((s) => s.project_category === cat)
              .map((s) => s.stage_name);
            const baseStages = tplCols.length > 0 ? tplCols : STAGE_CHAINS[cat];
            const catProjects = projects.filter(
              (p) => p.project_category === cat && p.status !== '已终止'
            );
            const extraStages = catProjects
              .map((p) => p.current_stage)
              .filter((st) => st && !baseStages.includes(st));
            const stages = Array.from(new Set([...baseStages, ...extraStages]));
            return (
              <div key={cat} className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-slate-900">
                    {cat}（{stages.length} 阶段泳道）
                  </h3>
                  <span className="text-xs text-slate-500">共 {catProjects.length} 个项目</span>
                </div>
                <div className="grid grid-flow-col auto-cols-[minmax(210px,1fr)] gap-3 overflow-x-auto pb-2">
                  {stages.map((st, idx) => {
                    const colProjs = catProjects.filter((p) => p.current_stage === st);
                    return (
                      <div key={st} className="bg-slate-50 rounded-lg border border-slate-200 p-2.5 flex flex-col gap-2 min-h-[150px]">
                        <div className="flex items-center justify-between border-b border-slate-200 pb-1.5">
                          <span className="text-xs font-semibold text-slate-800">
                            {idx + 1}. {st}
                          </span>
                          <span className="text-[11px] px-1.5 py-0.5 rounded bg-white text-slate-600 border border-slate-200">
                            {colProjs.length}
                          </span>
                        </div>
                        {colProjs.length === 0 ? (
                          <div className="text-[11px] text-slate-400 py-4 text-center">暂无项目</div>
                        ) : (
                          colProjs.map((p) => (
                            <button
                              key={p.id}
                              onClick={() => openDetail(p.id)}
                              className="text-left bg-white rounded-lg border border-slate-200 p-2.5 hover:border-indigo-400 transition-colors cursor-pointer space-y-1"
                            >
                              <div className="flex items-center justify-between gap-1">
                                <span className="text-[10px] font-mono text-slate-400">{p.project_code}</span>
                                <span
                                  className={`text-[10px] px-1.5 py-0.5 rounded ${
                                    p.is_d3_overdue
                                      ? 'bg-rose-50 text-rose-700'
                                      : p.is_stage_stagnant
                                        ? 'bg-amber-50 text-amber-700'
                                        : 'bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {p.is_d3_overdue ? 'D3逾期' : p.is_stage_stagnant ? `停滞${p.stage_stagnant_days}天` : p.status}
                                </span>
                              </div>
                              <div className="text-xs font-medium text-slate-900 line-clamp-2">{p.name}</div>
                              <div className="text-[11px] text-slate-500">
                                主责：{p.lead_engineer_name} · D3：{p.plan_d3_date}
                              </div>
                            </button>
                          ))
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
      <div className="space-y-4">
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {loading ? (
          <div className="col-span-2 text-center py-8 text-sm text-slate-400">加载中...</div>
        ) : pagedProjects.length === 0 ? (
          <div className="col-span-2 text-center py-8 text-sm text-slate-400 bg-white rounded-xl border border-slate-200">
            暂无匹配的项目
          </div>
        ) : (
          pagedProjects.map((p) => (
            <div
              key={p.id}
              className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 flex flex-col justify-between space-y-4 hover:border-indigo-300 transition-colors"
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono text-slate-500">{p.project_code}</span>
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
                          p.project_category === '技术研发类'
                            ? 'bg-violet-50 text-violet-700 border border-violet-200'
                            : 'bg-sky-50 text-sky-700 border border-sky-200'
                        }`}
                      >
                        {p.project_category}
                      </span>
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                        {p.template_category}
                      </span>
                      {p.is_open_pool === 1 && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                          开放认领中
                        </span>
                      )}
                      {p.core_borrowed === 1 && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                          含Core跨业务借用
                        </span>
                      )}
                    </div>
                    <h3 className="text-base font-semibold text-slate-900 mt-1">{p.name}</h3>
                    <p className="text-xs text-slate-500">
                      业务线/客户：{p.customer_business} · 项目组：{p.team_code}（{p.active_member_count}人在组）· 主责：{p.lead_engineer_name}
                    </p>
                  </div>
                  <span
                    className={`px-2.5 py-1 rounded-lg text-xs font-medium shrink-0 ${
                      p.status === '已验收' || p.status === '归档'
                        ? 'bg-emerald-50 text-emerald-700'
                        : 'bg-indigo-50 text-indigo-700'
                    }`}
                  >
                    {p.current_stage}
                  </span>
                </div>

                {isEngineer ? (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-slate-100 text-xs">
                    <div>
                      <span className="text-slate-400 block">我的参与状态</span>
                      <span className="font-semibold text-slate-800">
                        {p.is_current_member
                          ? `${p.my_member_role || '在组成员'}${p.my_assigned_job_role ? ` · ${p.my_assigned_job_role}` : ''}`
                          : p.my_claim_status === '待确认'
                            ? '已申请待审核'
                            : '开放认领中'}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">已派工 / 已报</span>
                      <span className="font-semibold text-indigo-600 tabular-nums">
                        {p.dispatched_hours} / {p.reported_hours}h
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">D3 交付日 / 返工统计</span>
                      <span className={`font-medium ${p.is_d3_overdue ? 'text-rose-600' : 'text-slate-700'}`}>
                        {p.plan_d3_date}
                      </span>
                      <span className="text-[11px] text-slate-400 block">
                        {p.delivery_cycle_deviation_days !== null && p.delivery_cycle_deviation_days !== undefined
                          ? `偏差 ${p.delivery_cycle_deviation_days > 0 ? `+${p.delivery_cycle_deviation_days}` : p.delivery_cycle_deviation_days}天 · 返工 ${p.rework_count ?? 0}次`
                          : `返工 ${p.rework_count ?? 0}次`}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100 text-xs">
                    <div>
                      <span className="text-slate-400 block">预算工时 / 偏差率</span>
                      <span className="font-semibold text-slate-800 tabular-nums">{p.budget_hours}h</span>
                      <span className="text-[11px] text-slate-400 block tabular-nums">
                        偏差 {p.hour_variance_rate > 0 ? `+${fmtPct(p.hour_variance_rate)}` : fmtPct(p.hour_variance_rate || 0)} · 覆盖 {fmtPct(p.report_coverage_rate || 0)}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">已派工 / 已报</span>
                      <span className="font-semibold text-indigo-600 tabular-nums">
                        {p.dispatched_hours} / {p.reported_hours}h
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">D3 交付日 / 周期偏差</span>
                      <span className={`font-medium ${p.is_d3_overdue ? 'text-rose-600' : 'text-slate-700'}`}>
                        {p.plan_d3_date}
                      </span>
                      <span className="text-[11px] text-slate-400 block">
                        {p.delivery_cycle_deviation_days !== null && p.delivery_cycle_deviation_days !== undefined
                          ? `偏差 ${p.delivery_cycle_deviation_days > 0 ? `+${p.delivery_cycle_deviation_days}` : p.delivery_cycle_deviation_days}天 · 返工 ${p.rework_count ?? 0}次`
                          : `未验收 · 返工 ${p.rework_count ?? 0}次`}
                      </span>
                    </div>
                    <div>
                      <span className="text-slate-400 block">DCN质量成本 / CBB</span>
                      <span className="font-medium text-slate-700 tabular-nums">
                        {fmtMoney(p.quality_total_cost)} / {fmtPct(p.cbb_ratio)}
                      </span>
                      {Number(p.dispatched_hours || 0) > 0 && (
                        <span className="text-[11px] text-slate-400 block tabular-nums">
                          综合单价 {fmtMoney(p.composite_unit_rate || 0)}/h
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-between pt-2 border-t border-slate-100">
                <div className="text-xs text-slate-500">
                  {p.is_stage_stagnant && (
                    <span className="text-amber-700 font-medium">
                      ⚠ 阶段停留已达 {p.stage_stagnant_days} 天
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 flex-wrap justify-end">
                  {canEditProject(p) && (p.status === '进行中' || p.status === '暂停') && (
                    <button
                      onClick={() => {
                        setTerminateTarget(p);
                        setTerminateReason('');
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-medium rounded-lg cursor-pointer"
                    >
                      一键中止
                    </button>
                  )}
                  {canEditProject(p) && (p.status === '已终止' || p.status === '暂停') && (
                    <button
                      onClick={() => {
                        setRestartTarget(p);
                        setRestartForm({
                          reason: '',
                          newPlanD3Date: p.plan_d3_date || '',
                          restoreMembers: true,
                        });
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-medium rounded-lg cursor-pointer"
                    >
                      重新启动
                    </button>
                  )}
                  {isEngineer &&
                    p.is_open_pool === 1 &&
                    (p.is_current_member ? (
                      <span className="inline-flex items-center px-2.5 py-1.5 bg-slate-100 text-slate-500 text-xs font-medium rounded-lg">
                        已在项目组
                      </span>
                    ) : p.my_claim_status === '待确认' ? (
                      <span className="inline-flex items-center px-2.5 py-1.5 bg-amber-50 text-amber-700 border border-amber-200 text-xs font-medium rounded-lg">
                        已申请待审核
                      </span>
                    ) : user.resourceType === 'FLOAT' && p.status === '进行中' ? (
                      <button
                        onClick={() => handleClaimOpenProject(p.id)}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium rounded-lg cursor-pointer"
                      >
                        <Hand className="w-3.5 h-3.5" />
                        我要认领
                      </button>
                    ) : null)}
                  <button
                    onClick={() => openDetail(p.id)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-medium rounded-lg cursor-pointer"
                  >
                    <Layers className="w-3.5 h-3.5" />
                    项目组 / 阶段 / 需求明细
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
      {visibleProjects.length > PROJ_PAGE_SIZE && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <button
            type="button"
            disabled={projSafePage === 0}
            onClick={() => setProjPage(Math.max(0, projSafePage - 1))}
            className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
          >
            上一页
          </button>
          <span className="text-slate-600 tabular-nums">
            第 {projSafePage + 1} / {projMaxPage + 1} 页
          </span>
          <button
            type="button"
            disabled={projSafePage >= projMaxPage}
            onClick={() => setProjPage(projSafePage + 1)}
            className="px-3 py-1.5 bg-white border border-slate-300 rounded-lg disabled:opacity-40 cursor-pointer"
          >
            下一页
          </button>
        </div>
      )}
      </div>
      )}

      {/* 立项同步建组弹窗 */}
      {showCreate && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <h3 className="text-base font-semibold text-slate-900">
                项目立项登记（立项即同步建立项目组）
              </h3>
              <button onClick={() => setShowCreate(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateProject} className="p-4 sm:p-6 space-y-4 text-sm">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    项目唯一号（留空自动生成）
                  </label>
                  <input
                    value={createForm.projectCode}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, projectCode: e.target.value })
                    }
                    placeholder="如：HT-2026-008（全库唯一）"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">项目唯一名称 *</label>
                  <input
                    required
                    value={createForm.name}
                    onChange={(e) => setCreateForm({ ...createForm, name: e.target.value })}
                    placeholder="如：宁德时代极片视觉检测二期"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-medium text-slate-700">
                      所属客户 / 业务线 *
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowNewBizInline(!showNewBizInline)}
                      className="text-[11px] text-indigo-600 hover:underline cursor-pointer"
                    >
                      {showNewBizInline ? '收起' : '+ 新增业务线'}
                    </button>
                  </div>
                  <select
                    required
                    value={createForm.customerBusiness}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, customerBusiness: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    <option value="">请选择业务线...</option>
                    {businessLines.map((b) => (
                      <option key={b.id} value={b.name}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                  {showNewBizInline && (
                    <div className="flex items-center gap-1.5 mt-1.5">
                      <input
                        value={newBizName}
                        onChange={(e) => setNewBizName(e.target.value)}
                        placeholder="输入新业务线名称"
                        className="flex-1 px-2.5 py-1 text-xs border border-indigo-300 rounded-md"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          if (!newBizName.trim()) return;
                          try {
                            const r = await apiFetch('/api/business-lines', {
                              method: 'POST',
                              body: JSON.stringify({ name: newBizName.trim() }),
                            });
                            setNewBizName('');
                            setShowNewBizInline(false);
                            await load();
                            setCreateForm((prev) => ({ ...prev, customerBusiness: r.name }));
                          } catch (err: any) {
                            setToast({ type: 'err', text: err?.message || '新增业务线失败' });
                          }
                        }}
                        className="px-2.5 py-1 bg-indigo-600 text-white text-xs rounded-md cursor-pointer"
                      >
                        添加
                      </button>
                    </div>
                  )}
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">主责工程师（同步担任组长） *</label>
                  <select
                    value={createForm.leadEngineerId}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, leadEngineerId: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {engineers.map((eng) => (
                      <option key={eng.id} value={eng.id}>
                        {eng.name} ({eng.resource_type === 'CORE' ? `Core·${eng.home_business}` : '浮动'} / {eng.job_role})
                      </option>
                    ))}
                  </select>
                </div>
                {pmOptions.length > 0 && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      负责项目经理（PM，拥有审批权） *
                    </label>
                    <select
                      value={createForm.pmUserId}
                      onChange={(e) =>
                        setCreateForm({ ...createForm, pmUserId: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                    >
                      {pmOptions.map((pm) => (
                        <option key={pm.id} value={pm.id}>
                          {pm.display_name} ({pm.username})
                        </option>
                      ))}
                    </select>
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">项目大类 *</label>
                  <select
                    value={createForm.projectCategory}
                    onChange={(e) =>
                      setCreateForm({
                        ...createForm,
                        projectCategory: e.target.value as ProjectCategory,
                      })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {PROJECT_CATEGORIES.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">项目类型 *</label>
                  <select
                    value={createForm.projectType}
                    onChange={(e) => setCreateForm({ ...createForm, projectType: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {PROJECT_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">套用岗位模板 *</label>
                  <select
                    value={createForm.templateCategory}
                    onChange={(e) => {
                      const tc = e.target.value;
                      const found = templateSets.find((s) => s.name === tc);
                      setCreateForm({
                        ...createForm,
                        templateCategory: tc,
                        overviewHeadcount: Number(found?.total_headcount || 1),
                        budgetHours: Number(found?.total_hours || 0),
                      });
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {templateSets.map((s) => (
                      <option key={s.id} value={s.name}>
                        {s.name}（标准 {s.total_headcount}人 / {s.total_hours}h）
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">标准预算工时 (h) *</label>
                  <input
                    type="number"
                    required
                    value={createForm.budgetHours}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, budgetHours: Number(e.target.value) })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">计划启动日 *</label>
                  <input
                    type="date"
                    required
                    value={createForm.planStartDate}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, planStartDate: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">计划交付日 (D3) *</label>
                  <input
                    type="date"
                    required
                    value={createForm.planD3Date}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, planD3Date: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">概览需求人数 *</label>
                  <input
                    type="number"
                    min="1"
                    required
                    value={createForm.overviewHeadcount}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, overviewHeadcount: Number(e.target.value) })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">项目基准报价 (元)</label>
                  <input
                    type="number"
                    min="0"
                    value={createForm.baselineQuote}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, baselineQuote: Number(e.target.value) })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">所需岗位（多选概览）</label>
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {JOB_ROLES.map((r) => {
                      const active = createForm.overviewRoles.includes(r);
                      return (
                        <button
                          key={r}
                          type="button"
                          onClick={() =>
                            setCreateForm({
                              ...createForm,
                              overviewRoles: active
                                ? createForm.overviewRoles.filter((x) => x !== r)
                                : [...createForm.overviewRoles, r],
                            })
                          }
                          className={`px-2 py-1 rounded text-xs border cursor-pointer ${
                            active
                              ? 'bg-indigo-600 text-white border-indigo-600'
                              : 'bg-white text-slate-600 border-slate-300'
                          }`}
                        >
                          {r}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">备注</label>
                  <textarea
                    rows={2}
                    value={createForm.notes}
                    onChange={(e) => setCreateForm({ ...createForm, notes: e.target.value })}
                    placeholder="补充项目背景、客户特殊要求等"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-6 pt-1">
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createForm.applyTemplate}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, applyTemplate: e.target.checked })
                    }
                  />
                  <span>立项同时套用所选标准岗位需求模板</span>
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={createForm.isOpenPool}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, isOpenPool: e.target.checked })
                    }
                  />
                  <span>同步开放至“浮动工程师认领池”</span>
                </label>
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowCreate(false)}
                  className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer"
                >
                  确认立项并建组
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 项目详情抽屉：项目组成员 / 阶段链流转 / 岗位需求与模板套用 */}
      {detail && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex justify-end">
          <div className="bg-white w-full max-w-3xl h-full overflow-y-auto shadow-2xl p-4 sm:p-6 space-y-5">
            <div className="flex items-start justify-between border-b border-slate-200 pb-4">
              <div>
                <div className="text-xs font-mono text-slate-500">
                  {detail.project.project_code} · 项目组 {detail.project.team_code}（建组日：
                  {detail.project.team_created_date}）
                </div>
                <h3 className="text-lg font-semibold text-slate-900 mt-0.5">
                  {detail.project.name}
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  {detail.project.project_category} · 当前阶段：
                  <strong className="text-indigo-700">{detail.project.current_stage}</strong>
                </p>
              </div>
              <button
                onClick={() => setDetail(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex gap-1.5 sm:gap-2 overflow-x-auto whitespace-nowrap no-scrollbar border-b border-slate-200 text-xs sm:text-sm">
              {[
                { key: 'members', label: `项目组成员 (${detail.members.length})` },
                { key: 'stages', label: `阶段流转管控 (${detail.stages.length})` },
                { key: 'demands', label: `岗位等级需求 (${detail.demands.length})` },
                ...(canEditProject(detail.project) ? [{ key: 'settings', label: '验收与 CBB 配置' }] : []),
              ].map((t) => (
                <button
                  key={t.key}
                  onClick={() => setDetailTab(t.key as any)}
                  className={`px-4 py-2 font-medium border-b-2 -mb-px cursor-pointer ${
                    detailTab === t.key
                      ? 'border-indigo-600 text-indigo-700'
                      : 'border-transparent text-slate-500 hover:text-slate-800'
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Tab 1: 项目组成员（立项建组 + Core 软预警） */}
            {detailTab === 'members' && (
              <div className="space-y-4">
                {canEditProject(detail.project) && (
                  <form
                    onSubmit={handleAddMember}
                    className="bg-slate-50 p-4 rounded-xl border border-slate-200 grid grid-cols-1 sm:grid-cols-6 gap-2.5 text-xs"
                  >
                    <select
                      required
                      value={memberForm.engineerId}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, engineerId: e.target.value })
                      }
                      className="sm:col-span-2 px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="">选择工程师入组...</option>
                      {engineers.map((eng) => (
                        <option key={eng.id} value={eng.id}>
                          {eng.name} ({eng.resource_type === 'CORE' ? `Core·${eng.home_business}` : '浮动'})
                        </option>
                      ))}
                    </select>
                    <select
                      value={memberForm.memberRole}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, memberRole: e.target.value })
                      }
                      className="px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                    >
                      {MEMBER_ROLES.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                    <select
                      value={memberForm.assignedJobRole}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, assignedJobRole: e.target.value })
                      }
                      className="px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                    >
                      {JOB_ROLES.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                    <input
                      required
                      value={memberForm.changeReason}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, changeReason: e.target.value })
                      }
                      placeholder="入组原因（必填）"
                      className="sm:col-span-2 px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                    />
                    <input
                      value={memberForm.notes}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, notes: e.target.value })
                      }
                      placeholder="成员备注（选填）"
                      className="sm:col-span-4 px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                    />
                    <button
                      type="submit"
                      className="sm:col-span-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
                    >
                      + 加入项目组
                    </button>
                  </form>
                )}

                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full min-w-[640px] text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-3 py-2.5">成员</th>
                        <th className="px-3 py-2.5">资源类型</th>
                        <th className="px-3 py-2.5">组内角色 / 承担岗位</th>
                        <th className="px-3 py-2.5">加入日期 / 状态</th>
                        <th className="px-3 py-2.5">变更留痕</th>
                        {canEditProject(detail.project) && <th className="px-3 py-2.5 text-right">操作</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detail.members.map((m: any) => (
                        <tr key={m.id}>
                          <td className="px-3 py-2.5 font-medium text-slate-900">
                            {m.engineer_name}
                          </td>
                          <td className="px-3 py-2.5">
                            {m.resource_type === 'CORE'
                              ? `Core (${m.home_business})`
                              : '浮动资源'}
                          </td>
                          <td className="px-3 py-2.5">
                            {m.member_role} · {m.assigned_job_role} ({m.exp_level})
                          </td>
                          <td className="px-3 py-2.5">
                            <span className="text-slate-600 tabular-nums">{m.join_date}</span>
                            <span
                              className={`ml-1.5 px-2 py-0.5 rounded-full ${
                                m.member_status === '在组'
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-slate-100 text-slate-500'
                              }`}
                            >
                              {m.member_status}
                            </span>
                          </td>
                          <td className="px-3 py-2.5 text-slate-500">{m.change_reason}</td>
                          {canEditProject(detail.project) && (
                            <td className="px-3 py-2.5 text-right space-x-2 whitespace-nowrap">
                              {m.member_status === '在组' && (
                                <>
                                  <button
                                    onClick={() => {
                                      setEditMemberTarget(m);
                                      setEditMemberForm({
                                        memberRole: m.member_role,
                                        assignedJobRole: m.assigned_job_role,
                                        changeReason: '',
                                      });
                                    }}
                                    className="text-indigo-600 hover:underline cursor-pointer"
                                  >
                                    调整角色
                                  </button>
                                  <button
                                    onClick={() => handleExitMember(m.id)}
                                    className="text-rose-600 hover:underline cursor-pointer"
                                  >
                                    退出项目组
                                  </button>
                                </>
                              )}
                            </td>
                          )}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Tab 2: 阶段流转管控（支持本项目自定义增删改排序） */}
            {detailTab === 'stages' && (
              <div className="space-y-4">
                <div className="space-y-2">
                  {detail.stages.map((s: any, idx: number) => (
                    <div
                      key={s.id}
                      className={`flex flex-wrap items-center justify-between gap-2 p-3 rounded-xl border text-xs ${
                        s.stage_name === detail.project.current_stage
                          ? 'bg-indigo-50/70 border-indigo-300'
                          : 'bg-white border-slate-200'
                      }`}
                    >
                      <div>
                        <div className="font-semibold text-slate-900">
                          {s.stage_order}. {s.stage_name}
                          <span className="ml-2 px-2 py-0.5 rounded bg-white border border-slate-200 font-normal">
                            {s.stage_status}
                          </span>
                        </div>
                        <div className="text-slate-500 mt-1">
                          计划需求 {s.planned_hours}h · 已派工 {s.dispatched_hours}h · 已报工{' '}
                          {s.reported_hours}h
                          {s.entered_at && ` · 进入日：${s.entered_at}`}
                        </div>
                      </div>
                      {canManage && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={async () => {
                              const ids = detail.stages.map((x: any) => x.id);
                              [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
                              await apiFetch(`/api/projects/${detail.project.id}/stages/reorder`, {
                                method: 'PUT',
                                body: JSON.stringify({ stageIds: ids }),
                              });
                              await openDetail(detail.project.id);
                            }}
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded text-[11px] cursor-pointer"
                          >
                            上移
                          </button>
                          <button
                            type="button"
                            disabled={idx === detail.stages.length - 1}
                            onClick={async () => {
                              const ids = detail.stages.map((x: any) => x.id);
                              [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
                              await apiFetch(`/api/projects/${detail.project.id}/stages/reorder`, {
                                method: 'PUT',
                                body: JSON.stringify({ stageIds: ids }),
                              });
                              await openDetail(detail.project.id);
                            }}
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded text-[11px] cursor-pointer"
                          >
                            下移
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const projId = detail.project.id;
                              setDialogConfig({
                                title: `重命名阶段「${s.stage_name}」`,
                                description: '重命名后将同步更新该项目下的岗位需求、派工与报工阶段归属。',
                                confirmText: '确认重命名',
                                fields: [
                                  {
                                    key: 'stageName',
                                    label: '新阶段名称',
                                    type: 'text',
                                    required: true,
                                    defaultValue: s.stage_name,
                                  },
                                ],
                                onConfirm: async (vals) => {
                                  const nextName = (vals.stageName || '').trim();
                                  if (!nextName || nextName === s.stage_name) return;
                                  try {
                                    await apiFetch(
                                      `/api/projects/${projId}/stages/${s.id}`,
                                      {
                                        method: 'PATCH',
                                        body: JSON.stringify({ stageName: nextName }),
                                      }
                                    );
                                    await openDetail(projId);
                                    await load();
                                  } catch (err: any) {
                                    setToast({ type: 'err', text: err?.message || '重命名失败' });
                                  }
                                },
                              });
                            }}
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded text-[11px] cursor-pointer"
                          >
                            重命名
                          </button>
                          {s.stage_name !== detail.project.current_stage && (
                            <>
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    await apiFetch(
                                      `/api/projects/${detail.project.id}/stages/${s.id}`,
                                      { method: 'DELETE' }
                                    );
                                    await openDetail(detail.project.id);
                                  } catch (err: any) {
                                    setToast({ type: 'err', text: err?.message || '删除阶段失败' });
                                  }
                                }}
                                className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 rounded text-[11px] cursor-pointer"
                              >
                                删除
                              </button>
                              <button
                                onClick={() => handleTransitionStage(s.stage_name)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-indigo-600 hover:text-white border border-indigo-300 text-indigo-700 rounded-lg cursor-pointer transition-colors"
                              >
                                <ArrowRightCircle className="w-3.5 h-3.5" />
                                流转至此阶段
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {canEditProject(detail.project) && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!newStageForm.stageName.trim()) return;
                      try {
                        await apiFetch(`/api/projects/${detail.project.id}/stages`, {
                          method: 'POST',
                          body: JSON.stringify(newStageForm),
                        });
                        setNewStageForm({ stageName: '', plannedHours: 0 });
                        await openDetail(detail.project.id);
                        setToast({ type: 'ok', text: '已新增自定义阶段' });
                      } catch (err: any) {
                        setToast({ type: 'err', text: err?.message || '新增阶段失败' });
                      }
                    }}
                    className="flex flex-wrap items-end gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs"
                  >
                    <div className="flex-1 min-w-[180px]">
                      <label className="block text-slate-600 mb-1">新增自定义阶段名称 *</label>
                      <input
                        required
                        value={newStageForm.stageName}
                        onChange={(e) =>
                          setNewStageForm({ ...newStageForm, stageName: e.target.value })
                        }
                        placeholder="如：厂内预验收 FAT"
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                    <div className="w-28">
                      <label className="block text-slate-600 mb-1">计划工时 (h)</label>
                      <input
                        type="number"
                        min="0"
                        value={newStageForm.plannedHours}
                        onChange={(e) =>
                          setNewStageForm({
                            ...newStageForm,
                            plannedHours: Number(e.target.value),
                          })
                        }
                        className="w-full px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                    <button
                      type="submit"
                      className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
                    >
                      + 新增阶段
                    </button>
                  </form>
                )}

                {detail.stageLogs.length > 0 && (
                  <div>
                    <h4 className="text-xs font-semibold text-slate-700 mb-2">阶段流转留痕</h4>
                    <div className="space-y-1 text-xs text-slate-600">
                      {detail.stageLogs.map((l: any) => (
                        <div key={l.id} className="bg-slate-50 px-3 py-2 rounded-lg">
                          [{l.changed_at}] {l.operator_name}：{l.from_stage} → {l.to_stage}（
                          {l.deliverable_note}）
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Tab 3: 岗位等级需求（一行一岗一等级 + 套用模板） */}
            {detailTab === 'demands' && (
              <div className="space-y-4">
                {canEditProject(detail.project) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-indigo-50 p-3 rounded-xl border border-indigo-200 text-xs">
                    <span className="text-indigo-900">
                      参考基线：{detail.project.template_category}（仅作基线参考，不作硬拦截）
                    </span>
                    <button
                      onClick={handleApplyTemplate}
                      className="inline-flex items-center gap-1 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
                    >
                      <Sparkles className="w-3.5 h-3.5" />
                      一键套用标准模板明细
                    </button>
                  </div>
                )}

                {canEditProject(detail.project) && (
                  <form
                    onSubmit={handleAddDemand}
                    className="grid grid-cols-2 sm:grid-cols-6 gap-2 bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs"
                  >
                    <select
                      value={demandForm.stageName}
                      onChange={(e) => setDemandForm({ ...demandForm, stageName: e.target.value })}
                      className="col-span-2 px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      <option value="">选择阶段（可选）</option>
                      {(detail.stages && detail.stages.length > 0
                        ? detail.stages.map((st: any) => st.stage_name)
                        : STAGE_CHAINS[detail.project.project_category as ProjectCategory] || []
                      ).map((s: string) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                    <select
                      value={demandForm.jobRole}
                      onChange={(e) => setDemandForm({ ...demandForm, jobRole: e.target.value })}
                      className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      {JOB_ROLES.map((r) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                    <select
                      value={demandForm.expLevel}
                      onChange={(e) => setDemandForm({ ...demandForm, expLevel: e.target.value })}
                      className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                    >
                      {EXP_LEVELS.map((l) => (
                        <option key={l} value={l}>{l}</option>
                      ))}
                    </select>
                    <input
                      type="number"
                      min={1}
                      value={demandForm.demandHours}
                      onChange={(e) =>
                        setDemandForm({ ...demandForm, demandHours: Number(e.target.value) })
                      }
                      placeholder="需求工时"
                      className="px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                    />
                    <button
                      type="submit"
                      className="px-3 py-1.5 bg-slate-800 hover:bg-slate-900 text-white rounded-lg cursor-pointer"
                    >
                      + 添加需求行
                    </button>
                  </form>
                )}

                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full min-w-[640px] text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200">
                      <tr>
                        <th className="px-3 py-2">岗位等级结构（自动生成）</th>
                        <th className="px-3 py-2">对应阶段</th>
                        <th className="px-3 py-2">需求工时</th>
                        <th className="px-3 py-2">到位状态</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detail.demands.map((d: any) => (
                        <tr key={d.id}>
                          <td className="px-3 py-2 font-medium text-slate-900">
                            {d.job_role}-{d.exp_level}×{d.demand_headcount}
                          </td>
                          <td className="px-3 py-2 text-slate-600">{d.stage_name || '-'}</td>
                          <td className="px-3 py-2 tabular-nums">{d.demand_hours} h</td>
                          <td className="px-3 py-2">{d.fulfill_status}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Tab 4: 项目验收、CBB 物料与开放认领池配置 */}
            {detailTab === 'settings' && canEditProject(detail.project) && (
              <form onSubmit={handleSaveProjectSettings} className="space-y-4 text-xs">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目状态</label>
                    <select
                      value={projEditForm.status}
                      disabled={detail.project.status === '已终止'}
                      onChange={(e) => setProjEditForm({ ...projEditForm, status: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-500"
                    >
                      <option value="进行中">进行中</option>
                      <option value="暂停">暂停</option>
                      <option value="已验收">已验收</option>
                      <option value="归档">归档</option>
                      {detail.project.status === '已终止' && (
                        <option value="已终止">已终止</option>
                      )}
                    </select>
                    <p className="text-[11px] text-slate-400 mt-1">
                      中止或重启项目请使用顶部「一键中止 / 重新启动」按钮，确保自动收口派工与成员。
                    </p>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">实际验收日期</label>
                    <input
                      type="date"
                      value={projEditForm.actualAcceptDate}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, actualAcceptDate: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">客户验收评分 (1–10)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="1"
                      max="10"
                      value={projEditForm.acceptScore}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, acceptScore: e.target.value })
                      }
                      placeholder="如 9.5"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">标准预算工时 (h)</label>
                    <input
                      type="number"
                      value={projEditForm.budgetHours}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, budgetHours: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">CBB 物料金额 (元)</label>
                    <input
                      type="number"
                      value={projEditForm.cbbMaterialAmount}
                      onChange={(e) =>
                        setProjEditForm({
                          ...projEditForm,
                          cbbMaterialAmount: Number(e.target.value),
                        })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目物料总金额 (元)</label>
                    <input
                      type="number"
                      value={projEditForm.totalMaterialAmount}
                      onChange={(e) =>
                        setProjEditForm({
                          ...projEditForm,
                          totalMaterialAmount: Number(e.target.value),
                        })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目基准报价 (元)</label>
                    <input
                      type="number"
                      value={projEditForm.baselineQuote}
                      onChange={(e) =>
                        setProjEditForm({
                          ...projEditForm,
                          baselineQuote: Number(e.target.value),
                        })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                  {pmOptions.length > 0 && (
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">
                        负责项目经理（PM · 支持移交）
                      </label>
                      <select
                        value={projEditForm.pmUserId}
                        onChange={(e) =>
                          setProjEditForm({ ...projEditForm, pmUserId: e.target.value })
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="">保持原负责人 ({detail.project.pm_name})</option>
                        {pmOptions.map((pm) => (
                          <option key={pm.id} value={pm.id}>
                            {pm.display_name} ({pm.username})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目备注</label>
                    <input
                      value={projEditForm.notes}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, notes: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                </div>
                <label className="inline-flex items-center gap-2 text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={projEditForm.isOpenPool}
                    onChange={(e) =>
                      setProjEditForm({ ...projEditForm, isOpenPool: e.target.checked })
                    }
                  />
                  <span>开放至“浮动工程师认领池”（允许浮动资源自主报名支援）</span>
                </label>
                <div className="flex justify-end pt-2 border-t border-slate-100">
                  <button
                    type="submit"
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer"
                  >
                    保存项目验收与配置
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {/* 调整项目组成员角色/岗位弹窗 */}
      {editMemberTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm">
            <h3 className="font-semibold text-slate-900">
              调整成员角色与岗位 · {editMemberTarget.engineer_name}
            </h3>
            <form onSubmit={handleUpdateMemberRole} className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">组内角色</label>
                <select
                  value={editMemberForm.memberRole}
                  onChange={(e) =>
                    setEditMemberForm({ ...editMemberForm, memberRole: e.target.value })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {MEMBER_ROLES.map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">承担岗位</label>
                <select
                  value={editMemberForm.assignedJobRole}
                  onChange={(e) =>
                    setEditMemberForm({ ...editMemberForm, assignedJobRole: e.target.value })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                >
                  {JOB_ROLES.map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">变更原因（留痕必填） *</label>
                <input
                  required
                  value={editMemberForm.changeReason}
                  onChange={(e) =>
                    setEditMemberForm({ ...editMemberForm, changeReason: e.target.value })
                  }
                  placeholder="请说明调整角色或岗位的原因"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setEditMemberTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-indigo-600 text-white font-medium rounded-lg cursor-pointer"
                >
                  确认调整
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* 一键中止 / 关闭项目弹窗 */}
      {terminateTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200">
              <h3 className="text-sm font-semibold text-rose-700">
                一键中止 / 关闭项目：{terminateTarget.name}
              </h3>
              <button
                onClick={() => setTerminateTarget(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleTerminateProject} className="p-5 space-y-3 text-xs">
              <div className="p-3 rounded-lg bg-rose-50 text-rose-800 border border-rose-200 leading-relaxed">
                确认后系统将自动执行：
                <br />• 撤销未报工派工单（已有报工单自动收口为「已完成」），立即释放人员周容量；
                <br />• 组内全部成员自动标记「已退出」，历史工时与成本永久保留；
                <br />• 项目状态置为「已终止」，关闭开放认领池，不触发 D3 逾期/阶段停滞预警。
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">中止 / 关闭原因 *</label>
                <input
                  required
                  value={terminateReason}
                  onChange={(e) => setTerminateReason(e.target.value)}
                  placeholder="例如：售前方案未中标 / 客户预算取消"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setTerminateTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white font-medium rounded-lg cursor-pointer"
                >
                  确认一键中止
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 重新启动项目弹窗 */}
      {restartTarget && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200">
              <h3 className="text-sm font-semibold text-emerald-700">
                重新启动项目：{restartTarget.name}
              </h3>
              <button
                onClick={() => setRestartTarget(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <form onSubmit={handleRestartProject} className="p-5 space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-700 mb-1">重启原因 *</label>
                <input
                  required
                  value={restartForm.reason}
                  onChange={(e) => setRestartForm({ ...restartForm, reason: e.target.value })}
                  placeholder="例如：客户重新立项签约，恢复实施"
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">调整计划交付日（D3）</label>
                <input
                  type="date"
                  value={restartForm.newPlanD3Date}
                  onChange={(e) =>
                    setRestartForm({ ...restartForm, newPlanD3Date: e.target.value })
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                />
              </div>
              <label className="flex items-center gap-2 cursor-pointer pt-1">
                <input
                  type="checkbox"
                  checked={restartForm.restoreMembers}
                  onChange={(e) =>
                    setRestartForm({ ...restartForm, restoreMembers: e.target.checked })
                  }
                />
                <span className="text-slate-700">自动恢复中止前退出的项目组成员（跨业务 Core 需有有效借用单）</span>
              </label>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setRestartTarget(null)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-medium rounded-lg cursor-pointer"
                >
                  确认重新启动
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </div>
  );
};
