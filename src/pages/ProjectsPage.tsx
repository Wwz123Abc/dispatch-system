import React, { useEffect, useMemo, useRef, useState } from 'react';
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
  Trash2,
  Upload,
  Download,
} from 'lucide-react';
import { apiFetch, downloadCsv, fmtMoney, fmtPct, readCsvFileWithEncoding, type CurrentUser } from '../api';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import { EngineerTreePicker } from '../components/EngineerTreePicker';
import type { WecomDeptItem } from '../components/WecomDeptTreePicker';
import {
  DEFAULT_LEVEL_CONFIG,
  EXP_LEVEL_ORDER,
  PROJECT_CATEGORIES,
  PROJECT_CYCLE_TAGS,
  PROJECT_IMPORTANCE_TAGS,
  STAGE_CHAINS,
  STAGE_DISTRIBUTION_CURVES,
  JOB_ROLES,
  EXP_LEVELS,
  MEMBER_ROLES,
  buildDefaultStageAllocations,
  calcStandardRate,
  getDefaultStandardRate,
  getKeyRoleLabel,
  getLocalDateStr,
  getLocalDateOffsetStr,
  getRoleSeries,
  isDefaultKeyRole,
  type ExpLevel,
  type ProjectCategory,
  type StageAllocationItem,
} from '../shared/domain';

interface ProjectsPageProps {
  user: CurrentUser;
  initialViewMode?: 'FORMAL' | 'PRESALES';
}

export const ProjectsPage: React.FC<ProjectsPageProps> = ({ user, initialViewMode }) => {
  const [projects, setProjects] = useState<any[]>([]);
  const [engineers, setEngineers] = useState<any[]>([]);
  const [orgTree, setOrgTree] = useState<{
    departments: WecomDeptItem[];
    engineerDeptMap: Record<number, number[]>;
    source: string;
  }>({ departments: [], engineerDeptMap: {}, source: 'empty' });
  const [refreshingOrg, setRefreshingOrg] = useState(false);
  const [businessLines, setBusinessLines] = useState<any[]>([]);
  const [templateSets, setTemplateSets] = useState<any[]>([]);
  const [allTemplates, setAllTemplates] = useState<any[]>([]);
  const [benchmarkMap, setBenchmarkMap] = useState<Record<string, number>>({
    助理工程师: getDefaultStandardRate('助理工程师'),
    工程师: getDefaultStandardRate('工程师'),
    高级工程师: getDefaultStandardRate('高级工程师'),
    资深工程师: getDefaultStandardRate('资深工程师'),
  });
  const [levelUtilMap, setLevelUtilMap] = useState<Record<string, number>>({
    助理工程师: DEFAULT_LEVEL_CONFIG.助理工程师.targetUtilization,
    工程师: DEFAULT_LEVEL_CONFIG.工程师.targetUtilization,
    高级工程师: DEFAULT_LEVEL_CONFIG.高级工程师.targetUtilization,
    资深工程师: DEFAULT_LEVEL_CONFIG.资深工程师.targetUtilization,
  });
  const [stageTemplates, setStageTemplates] = useState<any[]>([]);
  const [pmOptions, setPmOptions] = useState<any[]>([]);
  const [projSearch, setProjSearch] = useState('');
  const [projBizFilter, setProjBizFilter] = useState('');
  const [projCustomerFilter, setProjCustomerFilter] = useState('');
  const [projDeptFilter, setProjDeptFilter] = useState('');
  const [projProductFilter, setProjProductFilter] = useState('');
  const [projBdFilter, setProjBdFilter] = useState('');
  const [projBuFilter, setProjBuFilter] = useState('');
  const [projPage, setProjPage] = useState(0);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);
  const [showNewBizInline, setShowNewBizInline] = useState(false);
  const [newBizName, setNewBizName] = useState('');
  const [newStageForm, setNewStageForm] = useState({ stageName: '', plannedHours: 0 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const detailReqSeqRef = useRef(0);
  const promoteReqSeqRef = useRef(0);
  const promoteStageEditedRef = useRef(false);
  const userClearedDemandsRef = useRef(false);
  const [viewMode, setViewMode] = useState<
    'FORMAL' | 'PRESALES' | 'OPEN_POOL' | 'BOARD' | 'TERMINATED'
  >(() => (initialViewMode === 'PRESALES' && user.role !== 'engineer' ? 'PRESALES' : 'FORMAL'));
  const [boardFilter, setBoardFilter] = useState<'ALL' | 'FORMAL' | 'PRESALES'>('ALL');
  useEffect(() => {
    if (initialViewMode && user.role !== 'engineer') {
      setViewMode(initialViewMode);
    }
  }, [initialViewMode, user.role]);
  const [terminateTarget, setTerminateTarget] = useState<any>(null);
  const [terminateReason, setTerminateReason] = useState('');
  const [restartTarget, setRestartTarget] = useState<any>(null);
  const [restartForm, setRestartForm] = useState({
    reason: '',
    newPlanD3Date: '',
    restoreMembers: true,
  });
  const [showCreate, setShowCreate] = useState(false);
  const [createIsPresales, setCreateIsPresales] = useState(false);
  const [presalesBudgetHours, setPresalesBudgetHours] = useState(40);
  const [promoteTarget, setPromoteTarget] = useState<any>(null);
  const [promoteDetailStats, setPromoteDetailStats] = useState<{
    membersCount: number;
    dispatchesHours: number;
    reportedHours: number;
  }>({ membersCount: 0, dispatchesHours: 0, reportedHours: 0 });
  const [promoteForm, setPromoteForm] = useState({
    projectCode: '',
    templateCategory: 'A类-全新研发',
    planD3Date: getLocalDateOffsetStr(45),
    baselineQuote: 500000,
    notes: '',
  });
  const [promoteDemands, setPromoteDemands] = useState<CreateDemandRow[]>([]);
  const [promoteStageAllocs, setPromoteStageAllocs] = useState<StageBudgetRow[]>([]);
  const [promoteStageNames, setPromoteStageNames] = useState<string[]>([]);
  const [promoteCompletedStages, setPromoteCompletedStages] = useState<string[]>([]);
  const [promoteCompletedStageMap, setPromoteCompletedStageMap] = useState<
    Record<string, { plannedHours: number; plannedCost: number }>
  >({});

  const buildPromoteStageAllocs = (
    stageNames: string[],
    totalHours: number,
    totalCost: number,
    completedMap: Record<string, { plannedHours: number; plannedCost: number }>
  ): StageBudgetRow[] => {
    const remainingNames = stageNames.filter((n) => !completedMap[n]);
    let doneHours = 0;
    let doneCost = 0;
    for (const n of stageNames) {
      if (completedMap[n]) {
        doneHours += Number(completedMap[n].plannedHours || 0);
        doneCost += Number(completedMap[n].plannedCost || 0);
      }
    }
    const remHours = Math.max(0, Math.round((totalHours - doneHours) * 10) / 10);
    const remCost = Math.max(0, Math.round(totalCost - doneCost));
    const remAllocs =
      remainingNames.length > 0
        ? distributeStageBudgets(remainingNames, remHours, remCost, 'default')
        : [];
    const remMap = new Map(remAllocs.map((a) => [a.stageName, a]));
    const effectiveTotalH = stageNames.reduce(
      (s, n) => s + (completedMap[n] ? Number(completedMap[n].plannedHours || 0) : Number(remMap.get(n)?.plannedHours || 0)),
      0
    );
    const effectiveTotalC = stageNames.reduce(
      (s, n) => s + (completedMap[n] ? Number(completedMap[n].plannedCost || 0) : Number(remMap.get(n)?.plannedCost || 0)),
      0
    );
    return stageNames.map((n) => {
      const done = completedMap[n];
      const plannedHours = done ? Number(done.plannedHours || 0) : Number(remMap.get(n)?.plannedHours || 0);
      const plannedCost = done ? Number(done.plannedCost || 0) : Number(remMap.get(n)?.plannedCost || 0);
      return {
        stageName: n,
        plannedHours,
        plannedCost,
        hoursRatio:
          effectiveTotalH > 0 ? Math.round((plannedHours / effectiveTotalH) * 1000) / 10 : 0,
        costRatio:
          effectiveTotalC > 0 ? Math.round((plannedCost / effectiveTotalC) * 1000) / 10 : 0,
      };
    });
  };
  const [promoteStageEdited, setPromoteStageEdited] = useState(false);
  const [promoteSubmitting, setPromoteSubmitting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [detail, setDetail] = useState<any>(null);
  const [detailTab, setDetailTab] = useState<'stages' | 'members' | 'demands' | 'settings'>('members');
  const [projEditForm, setProjEditForm] = useState({
    status: '进行中',
    isOpenPool: false,
    actualAcceptDate: '',
    acceptScore: '',
    planD3Date: '',
    budgetHours: 0,
    baselineQuote: 0,
    cbbMaterialAmount: 0,
    totalMaterialAmount: 0,
    pmUserId: '',
    leadEngineerId: '',
    cycleTag: '标准',
    importanceTag: '标准',
    customerName: '',
    departmentName: '',
    productName: '',
    bdName: '',
    buName: '',
    notes: '',
  });
  const [stageScheduleEditId, setStageScheduleEditId] = useState<number | null>(null);
  const [stageScheduleForm, setStageScheduleForm] = useState({
    planStartDate: '',
    planEndDate: '',
    distributionCurve: '均布',
    manualOverridesText: '{}',
  });
  const [editMemberTarget, setEditMemberTarget] = useState<any>(null);
  const [editMemberForm, setEditMemberForm] = useState({
    memberRole: '协助工程师',
    assignedJobRole: '机械',
    demandId: '',
    estimatedHours: '',
    changeReason: '',
  });
  const [memberAddMode, setMemberAddMode] = useState<'single' | 'batch'>('single');
  const [batchMemberIds, setBatchMemberIds] = useState<number[]>([]);
  const [batchMemberRole, setBatchMemberRole] = useState<string>('协助工程师');
  const [batchAutoMatch, setBatchAutoMatch] = useState<boolean>(true);
  const [batchChangeReason, setBatchChangeReason] = useState<string>('');
  const [batchNotes, setBatchNotes] = useState<string>('');
  const [batchResult, setBatchResult] = useState<any | null>(null);
  const [showMemberImportModal, setShowMemberImportModal] = useState<boolean>(false);
  const [memberImportCsvText, setMemberImportCsvText] = useState<string>('');
  const [memberImportFileName, setMemberImportFileName] = useState<string>('');
  const [memberImportReason, setMemberImportReason] = useState<string>('CSV批量导入入组');
  const [memberImportAutoMatch, setMemberImportAutoMatch] = useState<boolean>(true);
  const [memberImportResult, setMemberImportResult] = useState<any | null>(null);
  const [toast, setToast] = useState<{ type: 'ok' | 'warn' | 'err'; text: string } | null>(
    null
  );

  const canManage =
    user.role === 'admin' || user.role === 'pm' || user.role === 'dispatcher';
  const canEditProject = (p: any) =>
    user.role === 'admin' ||
    user.role === 'dispatcher' ||
    (user.role === 'pm' && Number(p?.pm_user_id || 0) === Number(user.id));
  const canMutateProject = (p: any) =>
    canEditProject(p) && !['暂停', '已终止', '归档'].includes(String(p?.status || ''));
  const canSeeProjectFinancials = (p: any) =>
    user.role !== 'engineer' &&
    (user.role !== 'pm' || Number(p?.pm_user_id || 0) === Number(user.id));

  const [createForm, setCreateForm] = useState({
    projectCode: '',
    name: '',
    customerBusiness: '',
    customerName: '',
    departmentName: '',
    productName: '',
    bdName: '',
    buName: '',
    projectCategory: '技术研发类' as ProjectCategory,
    templateCategory: 'A类-全新研发',
    planStartDate: getLocalDateStr(),
    planD3Date: getLocalDateOffsetStr(45),
    baselineQuote: 500000,
    leadEngineerId: '',
    pmUserId: '',
    autoAddPmAsMember: true,
    isOpenPool: false,
    cycleTag: '标准',
    importanceTag: '标准',
    notes: '',
  });

  type CreateDemandRow = {
    key: string;
    jobRole: string;
    expLevel: string;
    demandHeadcount: number;
    perPersonHours: number;
  };
  type StageBudgetRow = {
    stageId?: number;
    stageName: string;
    plannedHours: number;
    plannedCost: number;
  };
  const [createDemands, setCreateDemands] = useState<CreateDemandRow[]>([]);
  const [createStageAllocations, setCreateStageAllocations] = useState<StageBudgetRow[]>([]);
  const [stageAllocEdited, setStageAllocEdited] = useState(false);
  const [showEditStageAlloc, setShowEditStageAlloc] = useState(false);
  const [editStageAllocs, setEditStageAllocs] = useState<StageBudgetRow[]>([]);

  const projectCategories = useMemo(() => {
    const out: string[] = [...PROJECT_CATEGORIES];
    for (const s of stageTemplates) {
      const c = String(s.project_category || '').trim();
      if (c && !out.includes(c)) out.push(c);
    }
    for (const p of projects) {
      const c = String(p.project_category || '').trim();
      if (c && !out.includes(c)) out.push(c);
    }
    return out;
  }, [stageTemplates, projects]);

  const getStageNamesForCategory = (cat: ProjectCategory, stList: any[]): string[] => {
    const matched = (stList || [])
      .filter((s: any) => s.project_category === cat)
      .map((s: any) => String(s.stage_name));
    return matched.length > 0 ? matched : [...(STAGE_CHAINS[cat] || [])];
  };

  const distributeStageBudgets = (
    stageNames: string[],
    totalHours: number,
    totalCost: number,
    mode: 'default' | 'even' = 'default'
  ): StageBudgetRow[] => {
    if (stageNames.length === 0) return [];
    const ratios =
      mode === 'even'
        ? stageNames.map(() => 100 / stageNames.length)
        : buildDefaultStageAllocations(stageNames).map((a) => a.hoursRatio);
    const sumR = ratios.reduce((s, r) => s + r, 0) || 1;
    let usedH = 0;
    let usedC = 0;
    const lastActiveIdx = ratios.reduce((best, r, i) => (r > 0 ? i : best), stageNames.length - 1);
    return stageNames.map((stageName, i) => {
      if (i === lastActiveIdx) {
        return {
          stageName,
          plannedHours: Math.max(0, Math.round((totalHours - usedH) * 10) / 10),
          plannedCost: Math.max(0, Math.round(totalCost - usedC)),
        };
      }
      const h = Math.round(((totalHours * ratios[i]) / sumR) * 10) / 10;
      const c = Math.round((totalCost * ratios[i]) / sumR);
      usedH += h;
      usedC += c;
      return { stageName, plannedHours: h, plannedCost: c };
    });
  };

  const buildDemandRowsForTemplate = (tplName: string, tpls: any[]): CreateDemandRow[] => {
    if (!tplName || tplName === '自定义') return [];
    return tpls
      .filter((t) => t.template_category === tplName)
      .map((t, idx) => {
        const hc = Math.max(1, Number(t.standard_headcount || 1));
        const hrs = Number(t.standard_hours || 0);
        return {
          key: `${tplName}-${t.id || idx}-${idx}`,
          jobRole: t.job_role,
          expLevel: t.exp_level,
          demandHeadcount: hc,
          perPersonHours: Math.round((hrs / hc) * 10) / 10,
        };
      });
  };

  const [memberForm, setMemberForm] = useState({
    engineerId: '',
    memberRole: '协助工程师',
    assignedJobRole: '机械',
    demandId: '',
    estimatedHours: '40',
    changeReason: '项目阶段推进增补人员',
    notes: '',
  });

  const [demandForm, setDemandForm] = useState({
    stageName: '全周期',
    jobRole: '机械',
    expLevel: '工程师',
    demandHeadcount: 1,
    perPersonHours: 40,
    planStartDate: '',
    planEndDate: '',
  });

  const formatEngStdRate = (eng: any): number => {
    const raw = Number(eng?.standard_rate || 0);
    if (!raw) return 0;
    const util = levelUtilMap[eng?.exp_level] ?? 1;
    return calcStandardRate(raw, util);
  };

  const load = async (opts?: { silent?: boolean }) => {
    if (!opts?.silent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const canReadOrgTree = ['admin', 'dispatcher', 'pm', 'hr'].includes(user.role);
      const canReadAdminMaster = user.role !== 'engineer';
      const [pRes, eRes, blRes, stRes, tsRes, tplRes, bmRes, pmRes, orgRes] = await Promise.all([
        apiFetch('/api/projects'),
        apiFetch('/api/engineers?scope=basic'),
        canReadAdminMaster ? apiFetch('/api/business-lines?activeOnly=1') : Promise.resolve({ businessLines: [] }),
        apiFetch('/api/stage-templates'),
        canReadAdminMaster ? apiFetch('/api/template-sets') : Promise.resolve({ templateSets: [] }),
        canReadAdminMaster ? apiFetch('/api/templates') : Promise.resolve({ templates: [] }),
        canManage ? apiFetch('/api/benchmarks') : Promise.resolve({ benchmarks: [] }),
        canManage ? apiFetch('/api/users/pm-options').catch(() => ({ pms: [] })) : Promise.resolve({ pms: [] }),
        canReadOrgTree
          ? apiFetch('/api/wecom/org-tree').catch(() => ({
              departments: [],
              engineerDeptMap: {},
              source: 'empty',
            }))
          : Promise.resolve({ departments: [], engineerDeptMap: {}, source: 'empty' }),
      ]);
      setProjects(pRes.projects || []);
      setEngineers(eRes.engineers || []);
      setOrgTree({
        departments: orgRes.departments || [],
        engineerDeptMap: orgRes.engineerDeptMap || {},
        source: orgRes.source || 'empty',
      });
      const bls = blRes.businessLines || [];
      setBusinessLines(bls);
      const stList = stRes.stageTemplates || [];
      setStageTemplates(stList);
      const pms = pmRes.pms || [];
      setPmOptions(pms);
      const sets = tsRes.templateSets || [];
      setTemplateSets(sets);
      const tpls = tplRes.templates || [];
      setAllTemplates(tpls);
      const bms = bmRes.benchmarks || [];
      if (bms.length > 0) {
        const nextBm: Record<string, number> = {
          助理工程师: getDefaultStandardRate('助理工程师'),
          工程师: getDefaultStandardRate('工程师'),
          高级工程师: getDefaultStandardRate('高级工程师'),
          资深工程师: getDefaultStandardRate('资深工程师'),
        };
        const nextUtil: Record<string, number> = {
          助理工程师: DEFAULT_LEVEL_CONFIG.助理工程师.targetUtilization,
          工程师: DEFAULT_LEVEL_CONFIG.工程师.targetUtilization,
          高级工程师: DEFAULT_LEVEL_CONFIG.高级工程师.targetUtilization,
          资深工程师: DEFAULT_LEVEL_CONFIG.资深工程师.targetUtilization,
        };
        for (const b of bms) {
          if (Number(b.target_utilization) > 0 && Number(b.target_utilization) <= 1) {
            nextUtil[b.exp_level] = Number(b.target_utilization);
          }
          if (Number(b.standard_rate) > 0) {
            nextBm[b.exp_level] = Number(b.standard_rate);
          } else if (Number(b.benchmark_rate) > 0) {
            nextBm[b.exp_level] = calcStandardRate(
              Number(b.benchmark_rate),
              nextUtil[b.exp_level] ?? 1
            );
          }
        }
        setBenchmarkMap(nextBm);
        setLevelUtilMap(nextUtil);
      }
      const defaultTplName =
        sets.find((s: any) => s.name === createForm.templateCategory)?.name ||
        sets[0]?.name ||
        'A类-全新研发';
      const defaultPm = pms.find((u: any) => Number(u.id) === Number(user.id)) || pms[0];
      const shouldInitDemands =
        !userClearedDemandsRef.current &&
        createDemands.length === 0 &&
        !createForm.name &&
        createForm.templateCategory !== '自定义';

      if (shouldInitDemands) {
        setCreateDemands(buildDemandRowsForTemplate(defaultTplName, tpls));
      }

      setCreateForm((prev) => {
        const nextTplName =
          prev.templateCategory === '自定义'
            ? '自定义'
            : sets.find((s: any) => s.name === prev.templateCategory)?.name ||
              sets[0]?.name ||
              prev.templateCategory;
        const activeEngList = (eRes.engineers || []).filter(
          (e: any) => Number(e.is_active ?? 1) !== 0 && e.status !== '休假'
        );
        const firstLeadId = activeEngList[0]?.id || (eRes.engineers || []).find((e: any) => Number(e.is_active ?? 1) !== 0)?.id;
        return {
          ...prev,
          leadEngineerId:
            !prev.leadEngineerId && firstLeadId
              ? String(firstLeadId)
              : prev.leadEngineerId,
          pmUserId: !prev.pmUserId && defaultPm ? String(defaultPm.id) : prev.pmUserId,
          customerBusiness:
            !prev.customerBusiness && bls.length > 0 ? bls[0].name : prev.customerBusiness,
          templateCategory: nextTplName,
        };
      });
    } catch (err: any) {
      const msg = err?.message || '加载项目数据失败，请检查网络连接';
      if (!opts?.silent) {
        setLoadError(msg);
      }
      throw err;
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  };

  const refreshListsQuietly = async () => {
    try {
      await load({ silent: true });
    } catch {
      setToast({ type: 'warn', text: '操作已保存，但刷新列表时网络异常，请手动刷新页面确认' });
    }
  };

  const refreshOrgTree = async () => {
    setRefreshingOrg(true);
    try {
      const [orgRes, eRes] = await Promise.all([
        apiFetch('/api/wecom/org-tree?refresh=1'),
        apiFetch('/api/engineers?scope=basic'),
      ]);
      setOrgTree({
        departments: orgRes.departments || [],
        engineerDeptMap: orgRes.engineerDeptMap || {},
        source: orgRes.source || 'empty',
      });
      setEngineers(eRes.engineers || []);
      if (orgRes.warning) {
        setToast({ type: 'err', text: orgRes.warning });
      } else {
        setToast({ type: 'ok', text: '企业微信组织架构已刷新' });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '刷新企微组织架构失败' });
    } finally {
      setRefreshingOrg(false);
    }
  };

  useEffect(() => {
    load().catch(() => {});
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 6000);
    return () => window.clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || submitting || promoteSubmitting || dialogConfig) return;
      if (showMemberImportModal) {
        setShowMemberImportModal(false);
      } else if (editMemberTarget) {
        setEditMemberTarget(null);
      } else if (terminateTarget) {
        setTerminateTarget(null);
      } else if (restartTarget) {
        setRestartTarget(null);
      } else if (promoteTarget) {
        setPromoteTarget(null);
      } else if (detail) {
        setDetail(null);
      } else if (showCreate) {
        setShowCreate(false);
        setShowNewBizInline(false);
        setNewBizName('');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    submitting,
    promoteSubmitting,
    dialogConfig,
    showMemberImportModal,
    editMemberTarget,
    terminateTarget,
    restartTarget,
    promoteTarget,
    detail,
    showCreate,
  ]);

  const openDetail = async (id: number, opts?: { preserveTransientFeedback?: boolean; rethrow?: boolean }) => {
    const seq = ++detailReqSeqRef.current;
    const sameProj = Boolean(opts?.preserveTransientFeedback) && Number(detail?.project?.id) === Number(id);
    try {
      const res = await apiFetch(`/api/projects/${id}`);
      if (seq !== detailReqSeqRef.current) return;
      setDetail(res);
      setShowEditStageAlloc(false);
      setEditStageAllocs([]);
      setStageScheduleEditId(null);
      setBatchMemberIds([]);
      setBatchChangeReason('');
      setBatchNotes('');
      if (!sameProj) {
        setBatchResult(null);
        setShowMemberImportModal(false);
        setMemberImportCsvText('');
        setMemberImportFileName('');
        setMemberImportResult(null);
        setNewStageForm({ stageName: '', plannedHours: 0 });
        setDemandForm({
          stageName: '全周期',
          jobRole: '机械',
          expLevel: '工程师',
          demandHeadcount: 1,
          perPersonHours: 40,
          planStartDate: '',
          planEndDate: '',
        });
        setMemberAddMode('single');
      }
      setMemberForm({
        engineerId: '',
        memberRole: '协助工程师',
        assignedJobRole: '机械',
        demandId: '',
        estimatedHours: '40',
        changeReason: '项目阶段推进增补人员',
        notes: '',
      });
      setEditMemberTarget(null);
      const p = res.project;
      if (!canEditProject(p) && detailTab === 'settings') {
        setDetailTab('members');
      }
      setProjEditForm({
        status: p.status || '进行中',
        isOpenPool: p.is_open_pool === 1,
        actualAcceptDate: p.actual_accept_date || '',
        acceptScore: p.accept_score !== null && p.accept_score !== undefined ? String(p.accept_score) : '',
        planD3Date: p.plan_d3_date || '',
        budgetHours: Number(p.budget_hours || 0),
        baselineQuote: Number(p.baseline_quote || 0),
        cbbMaterialAmount: Number(p.cbb_material_amount || 0),
        totalMaterialAmount: Number(p.total_material_amount || 0),
        pmUserId: p.pm_user_id ? String(p.pm_user_id) : '',
        leadEngineerId: p.lead_engineer_id ? String(p.lead_engineer_id) : '',
        cycleTag: p.cycle_tag || '标准',
        importanceTag: p.importance_tag || '标准',
        customerName: p.customer_name || '',
        departmentName: p.department_name || '',
        productName: p.product_name || '',
        bdName: p.bd_name || '',
        buName: p.bu_name || '',
        notes: p.notes || '',
      });
    } catch (err: any) {
      if (seq !== detailReqSeqRef.current) return;
      if (opts?.rethrow) throw err;
      setToast({ type: 'err', text: err?.message || '加载项目详情失败' });
    }
  };

  const handleSaveProjectSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || submitting) return;
    if (['归档', '已终止'].includes(detail.project.status)) {
      setToast({ type: 'err', text: `项目已处于终态「${detail.project.status}」，不可再修改配置` });
      return;
    }
    if (projEditForm.status === '已验收' && !String(projEditForm.actualAcceptDate || '').trim()) {
      setToast({ type: 'err', text: '项目状态设为「已验收」时必须填写实际验收日期' });
      return;
    }
    if (detail.project.plan_start_date && projEditForm.planD3Date && projEditForm.planD3Date < detail.project.plan_start_date) {
      setToast({ type: 'err', text: `计划交付日 (D3) 不能早于项目启动日 (${detail.project.plan_start_date})` });
      return;
    }
    if (Number(projEditForm.cbbMaterialAmount || 0) > Number(projEditForm.totalMaterialAmount || 0)) {
      setToast({ type: 'err', text: 'CBB 复用物料金额不可大于项目物料总金额' });
      return;
    }
    setSubmitting(true);
    try {
      await apiFetch(`/api/projects/${detail.project.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          status: projEditForm.status,
          isOpenPool: projEditForm.isOpenPool,
          actualAcceptDate: projEditForm.actualAcceptDate,
          acceptScore: projEditForm.acceptScore === '' ? null : Number(projEditForm.acceptScore),
          planD3Date: projEditForm.planD3Date,
          budgetHours: projEditForm.budgetHours,
          baselineQuote: projEditForm.baselineQuote,
          cbbMaterialAmount: projEditForm.cbbMaterialAmount,
          totalMaterialAmount: projEditForm.totalMaterialAmount,
          pmUserId: projEditForm.pmUserId ? Number(projEditForm.pmUserId) : undefined,
          leadEngineerId: projEditForm.leadEngineerId ? Number(projEditForm.leadEngineerId) : undefined,
          cycleTag: projEditForm.cycleTag,
          importanceTag: projEditForm.importanceTag,
          customerName: projEditForm.customerName,
          departmentName: projEditForm.departmentName,
          productName: projEditForm.productName,
          bdName: projEditForm.bdName,
          buName: projEditForm.buName,
          notes: projEditForm.notes,
        }),
      });
      try {
        await openDetail(detail.project.id, { rethrow: true });
      } catch (detailErr: any) {
        if (detailErr?.status === 403 || String(detailErr?.message || '').includes('无权')) {
          setDetail(null);
        } else {
          throw detailErr;
        }
      }
      await refreshListsQuietly();
      setToast({ type: 'ok', text: '项目验收、CBB 物料与状态配置已保存' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '保存失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const resetCreateModalState = (defaultPresales = false) => {
    const firstTplName = templateSets[0]?.name || 'A类-全新研发';
    const derivedCat =
      ((templateSets[0]?.default_project_category || templateSets[0]?.project_category) as ProjectCategory | undefined) ||
      '技术研发类';
    const defaultCat: ProjectCategory = derivedCat;
    const defaultPm = pmOptions.find((u: any) => Number(u.id) === Number(user.id)) || pmOptions[0];
    const initBiz = businessLines[0]?.name || '';
    setCreateForm({
      projectCode: '',
      name: '',
      customerBusiness: initBiz,
      customerName: '',
      departmentName: '',
      productName: '',
      bdName: '',
      buName: '',
      projectCategory: defaultCat,
      templateCategory: firstTplName,
      planStartDate: getLocalDateStr(),
      planD3Date: getLocalDateOffsetStr(45),
      baselineQuote: 500000,
      leadEngineerId: (() => {
        const isEligibleBiz = (e: any) =>
          e.resource_type !== 'CORE' ||
          !initBiz ||
          String(e.home_business || '').trim() === String(initBiz).trim();
        const activeLead =
          engineers.find((e) => Number(e.is_active ?? 1) !== 0 && e.status !== '休假' && isEligibleBiz(e)) ||
          engineers.find((e) => Number(e.is_active ?? 1) !== 0 && isEligibleBiz(e)) ||
          engineers.find((e) => Number(e.is_active ?? 1) !== 0);
        return activeLead ? String(activeLead.id) : '';
      })(),
      pmUserId: defaultPm ? String(defaultPm.id) : '',
      autoAddPmAsMember: true,
      isOpenPool: false,
      cycleTag: '标准',
      importanceTag: '标准',
      notes: '',
    });
    const initDemands = buildDemandRowsForTemplate(firstTplName, allTemplates);
    setCreateDemands(initDemands);
    const initHours = initDemands.reduce(
      (s, r) => s + Math.round(Math.max(1, r.demandHeadcount) * Math.max(0, r.perPersonHours) * 10) / 10,
      0
    );
    const initCost = initDemands.reduce((s, r) => {
      const subH = Math.round(Math.max(1, r.demandHeadcount) * Math.max(0, r.perPersonHours) * 10) / 10;
      const rate = benchmarkMap[r.expLevel] ?? getDefaultStandardRate('工程师');
      return s + Math.round(subH * rate);
    }, 0);
    setCreateStageAllocations(
      distributeStageBudgets(getStageNamesForCategory(defaultCat, stageTemplates), initHours, initCost, 'default')
    );
    setStageAllocEdited(false);
    setCreateIsPresales(defaultPresales);
    setPresalesBudgetHours(40);
    setShowNewBizInline(false);
    setNewBizName('');
    userClearedDemandsRef.current = false;
  };

  const openPromoteModal = async (p: any) => {
    const seq = ++promoteReqSeqRef.current;
    promoteStageEditedRef.current = false;
    setToast(null);
    const firstTplName =
      p.template_category && p.template_category !== '售前暂定'
        ? p.template_category
        : templateSets[0]?.name || 'A类-全新研发';
    const cat = (p.project_category || '技术研发类') as ProjectCategory;
    const initDemands = buildDemandRowsForTemplate(firstTplName, allTemplates);
    const initHours = initDemands.reduce(
      (s, r) => s + Math.round(Math.max(1, r.demandHeadcount) * Math.max(0, r.perPersonHours) * 10) / 10,
      0
    );
    const initCost = initDemands.reduce((s, r) => {
      const subH = Math.round(Math.max(1, r.demandHeadcount) * Math.max(0, r.perPersonHours) * 10) / 10;
      const rate = benchmarkMap[r.expLevel] ?? getDefaultStandardRate('工程师');
      return s + Math.round(subH * rate);
    }, 0);
    const suggestedCode = String(p.project_code || '').startsWith('PRE-')
      ? String(p.project_code).replace(/^PRE-/, 'PRJ-')
      : String(p.project_code || '');
    const minD3 = p.plan_start_date || getLocalDateStr();
    const candidateD3 =
      p.plan_d3_date && p.plan_d3_date > getLocalDateStr()
        ? p.plan_d3_date
        : getLocalDateOffsetStr(45);
    const defaultD3 = candidateD3 < minD3 ? minD3 : candidateD3;
    const initialStageNames = getStageNamesForCategory(cat, stageTemplates);

    setPromoteForm({
      projectCode: suggestedCode,
      templateCategory: firstTplName,
      planD3Date: defaultD3,
      baselineQuote: Number(p.baseline_quote || 500000),
      notes: p.notes || '',
    });
    setPromoteDemands(initDemands);
    setPromoteStageNames(initialStageNames);
    setPromoteCompletedStages([]);
    setPromoteCompletedStageMap({});
    setPromoteStageAllocs(
      distributeStageBudgets(
        initialStageNames,
        initHours || Number(p.budget_hours || 40),
        initCost,
        'default'
      )
    );
    setPromoteStageEdited(false);
    setPromoteDetailStats({
      membersCount: Number(p.active_member_count || 1),
      dispatchesHours: Number(p.dispatched_hours || 0),
      reportedHours: Number(p.reported_hours || 0),
    });
    setPromoteTarget(p);

    try {
      const dRes = await apiFetch(`/api/projects/${p.id}`);
      if (seq !== promoteReqSeqRef.current) return;
      const activeCnt = (dRes.members || []).filter((m: any) => m.member_status === '在组').length;
      const dispH = (dRes.stages || []).reduce((s: number, st: any) => s + Number(st.dispatched_hours || 0), 0);
      const repH = (dRes.stages || []).reduce((s: number, st: any) => s + Number(st.reported_hours || 0), 0);
      if (Array.isArray(dRes.stages) && dRes.stages.length > 0) {
        const actualNames = dRes.stages.map((st: any) => String(st.stage_name));
        setPromoteStageNames(actualNames);
        const completed = dRes.stages
          .filter((st: any) => st.stage_status === '已完成')
          .map((st: any) => String(st.stage_name));
        setPromoteCompletedStages(completed);
        const completedMap: Record<string, { plannedHours: number; plannedCost: number }> = {};
        for (const st of dRes.stages) {
          if (st.stage_status === '已完成') {
            completedMap[String(st.stage_name)] = {
              plannedHours: Number(st.planned_hours || 0),
              plannedCost: Number(st.planned_cost || 0),
            };
          }
        }
        setPromoteCompletedStageMap(completedMap);
        if (!promoteStageEditedRef.current) {
          setPromoteStageAllocs(
            buildPromoteStageAllocs(
              actualNames,
              initHours || Number(p.budget_hours || 40),
              initCost,
              completedMap
            )
          );
        }
      }
      setPromoteDetailStats({
        membersCount: activeCnt,
        dispatchesHours: Math.round(dispH * 10) / 10,
        reportedHours: Math.round(repH * 10) / 10,
      });
    } catch {
      // ignore non-critical preview stat fetch failure
    }
  };

  const handlePromoteProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!promoteTarget || promoteSubmitting) return;
    setToast(null);
    if (promoteTarget.plan_start_date && promoteForm.planD3Date < promoteTarget.plan_start_date) {
      setToast({
        type: 'err',
        text: `正式计划交付日 (D3) 不能早于项目启动日 (${promoteTarget.plan_start_date})`,
      });
      return;
    }
    if (promoteDemands.length === 0) {
      setToast({ type: 'err', text: '请至少配置一条正式项目岗位人力需求行' });
      return;
    }
    const payloadDemands = promoteDemands.map((d) => ({
      jobRole: d.jobRole,
      expLevel: d.expLevel,
      demandHeadcount: Math.max(1, Number(d.demandHeadcount || 1)),
      demandHours:
        Math.round(
          Math.max(1, Number(d.demandHeadcount || 1)) * Math.max(0, Number(d.perPersonHours || 0)) * 10
        ) / 10,
    }));
    const totalHours = payloadDemands.reduce((s, d) => s + d.demandHours, 0);
    const stageSumH = promoteStageAllocs.reduce((s, a) => s + Number(a.plannedHours || 0), 0);
    const stageSumC = promoteStageAllocs.reduce((s, a) => s + Number(a.plannedCost || 0), 0);
    const payloadStageAllocations = promoteStageEdited
      ? promoteStageAllocs.map((a) => ({
          stageName: a.stageName,
          plannedHours: Math.round(Number(a.plannedHours || 0) * 10) / 10,
          plannedCost: Math.round(Number(a.plannedCost || 0)),
          hoursRatio: stageSumH > 0 ? Math.round((Number(a.plannedHours || 0) / stageSumH) * 1000) / 10 : 0,
          costRatio: stageSumC > 0 ? Math.round((Number(a.plannedCost || 0) / stageSumC) * 1000) / 10 : 0,
        }))
      : promoteStageAllocs.map((a, idx) => {
          const fallbackHr = idx === 0 ? 100 : 0;
          return {
            stageName: a.stageName,
            hoursRatio: stageSumH > 0 ? Math.round((Number(a.plannedHours || 0) / stageSumH) * 1000) / 10 : fallbackHr,
            costRatio: stageSumC > 0 ? Math.round((Number(a.plannedCost || 0) / stageSumC) * 1000) / 10 : fallbackHr,
          };
        });

    setPromoteSubmitting(true);
    try {
      const res = await apiFetch(`/api/projects/${promoteTarget.id}/promote`, {
        method: 'POST',
        body: JSON.stringify({
          projectCode: promoteForm.projectCode.trim(),
          templateCategory: promoteForm.templateCategory,
          planD3Date: promoteForm.planD3Date,
          budgetHours: promoteStageEdited && stageSumH > 0 ? Math.round(stageSumH * 10) / 10 : totalHours,
          baselineQuote: Number(promoteForm.baselineQuote || 0),
          demands: payloadDemands,
          stageAllocations: payloadStageAllocations,
          notes: promoteForm.notes,
        }),
      });
      const promotedId = promoteTarget.id;
      setPromoteTarget(null);
      if (viewMode === 'PRESALES') setViewMode('FORMAL');
      await load();
      if (detail && detail.project?.id === promotedId) {
        await openDetail(promotedId);
      }
      setToast({
        type: 'ok',
        text: `已成功转为正式项目（${res.projectCode}），完整保留售前成员 ${res.inherited?.membersCount ?? 0} 人与历史工时 ${res.inherited?.approvedHours ?? 0}h！`,
      });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '转为正式项目失败' });
    } finally {
      setPromoteSubmitting(false);
    }
  };

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setToast(null);
    if (!createForm.leadEngineerId) {
      setToast({ type: 'err', text: '请选择主责工程师' });
      return;
    }
    if (createForm.planStartDate && createForm.planD3Date && createForm.planD3Date < createForm.planStartDate) {
      setToast({
        type: 'err',
        text: `计划交付日 (D3: ${createForm.planD3Date}) 不能早于计划启动日 (${createForm.planStartDate})`,
      });
      return;
    }
    if (createIsPresales) {
      setSubmitting(true);
      try {
        const res = await apiFetch('/api/projects', {
          method: 'POST',
          body: JSON.stringify({
            projectCode: createForm.projectCode,
            name: createForm.name,
            customerBusiness: createForm.customerBusiness,
            customerName: createForm.customerName,
            departmentName: createForm.departmentName,
            productName: createForm.productName,
            bdName: createForm.bdName,
            buName: createForm.buName,
            projectCategory: createForm.projectCategory,
            templateCategory: '售前暂定',
            planStartDate: createForm.planStartDate,
            planD3Date: createForm.planD3Date,
            budgetHours: Math.max(0, Number(presalesBudgetHours || 0)),
            baselineQuote: 0,
            applyTemplate: false,
            isPresales: true,
            demands: [],
            isOpenPool: createForm.isOpenPool,
            cycleTag: createForm.cycleTag,
            importanceTag: createForm.importanceTag,
            leadEngineerId: Number(createForm.leadEngineerId),
            pmUserId: createForm.pmUserId ? Number(createForm.pmUserId) : undefined,
            autoAddPmAsMember: (() => {
              const selPm = pmOptions.find((pm) => String(pm.id) === String(createForm.pmUserId));
              const isCross =
                Boolean(selPm?.engineer_id) &&
                selPm?.engineer_resource_type === 'CORE' &&
                String(selPm?.engineer_home_business || '').trim() !==
                  String(createForm.customerBusiness || '').trim();
              return !isCross && Boolean(createForm.autoAddPmAsMember);
            })(),
            notes: createForm.notes,
          }),
        });
        setShowCreate(false);
        resetCreateModalState();
        if (!isEngineer) setViewMode('PRESALES');
        await refreshListsQuietly();
        setToast({
          type: 'ok',
          text: `售前项目登记成功！编号 ${res.projectCode} · 项目组 ${res.teamCode}`,
        });
      } catch (err: any) {
        setToast({ type: 'err', text: err?.message || '售前立项失败' });
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (createDemands.length === 0) {
      setToast({ type: 'err', text: '请至少配置一条项目岗位人力需求行' });
      return;
    }
    const payloadDemands = createDemands.map((d) => ({
      jobRole: d.jobRole,
      expLevel: d.expLevel,
      demandHeadcount: Math.max(1, Number(d.demandHeadcount || 1)),
      demandHours: Math.round(Math.max(1, Number(d.demandHeadcount || 1)) * Math.max(0, Number(d.perPersonHours || 0)) * 10) / 10,
    }));
    const totalHours = payloadDemands.reduce((s, d) => s + d.demandHours, 0);
    const totalHeadcount = payloadDemands.reduce((s, d) => s + d.demandHeadcount, 0);
    const overviewRoles = Array.from(new Set(payloadDemands.map((d) => d.jobRole)));
    for (const st of createStageAllocations) {
      if (!Number.isFinite(Number(st.plannedHours)) || Number(st.plannedHours) < 0 || !Number.isFinite(Number(st.plannedCost)) || Number(st.plannedCost) < 0) {
        setToast({ type: 'err', text: '各阶段预计工时与预计成本须为非负数字' });
        return;
      }
    }
    const stageSumH = createStageAllocations.reduce((s, a) => s + Number(a.plannedHours || 0), 0);
    const stageSumC = createStageAllocations.reduce((s, a) => s + Number(a.plannedCost || 0), 0);
    const payloadStageAllocations = stageAllocEdited
      ? createStageAllocations.map((a) => ({
          stageName: a.stageName,
          plannedHours: Math.round(Number(a.plannedHours || 0) * 10) / 10,
          plannedCost: Math.round(Number(a.plannedCost || 0)),
          hoursRatio: stageSumH > 0 ? Math.round((Number(a.plannedHours || 0) / stageSumH) * 1000) / 10 : 0,
          costRatio: stageSumC > 0 ? Math.round((Number(a.plannedCost || 0) / stageSumC) * 1000) / 10 : 0,
        }))
      : createStageAllocations.map((a, idx) => {
          const fallbackHr = idx === 0 ? 100 : 0;
          return {
            stageName: a.stageName,
            hoursRatio: stageSumH > 0 ? Math.round((Number(a.plannedHours || 0) / stageSumH) * 1000) / 10 : fallbackHr,
            costRatio: stageSumC > 0 ? Math.round((Number(a.plannedCost || 0) / stageSumC) * 1000) / 10 : fallbackHr,
          };
        });
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/projects', {
        method: 'POST',
        body: JSON.stringify({
          ...createForm,
          budgetHours: stageAllocEdited && stageSumH > 0 ? Math.round(stageSumH * 10) / 10 : totalHours,
          overviewHeadcount: totalHeadcount,
          overviewRoles,
          demands: payloadDemands,
          stageAllocations: payloadStageAllocations,
          leadEngineerId: Number(createForm.leadEngineerId),
          pmUserId: createForm.pmUserId ? Number(createForm.pmUserId) : undefined,
          autoAddPmAsMember: (() => {
            const selPm = pmOptions.find((pm) => String(pm.id) === String(createForm.pmUserId));
            const isCross =
              Boolean(selPm?.engineer_id) &&
              selPm?.engineer_resource_type === 'CORE' &&
              String(selPm?.engineer_home_business || '').trim() !==
                String(createForm.customerBusiness || '').trim();
            return !isCross && Boolean(createForm.autoAddPmAsMember);
          })(),
        }),
      });
      setShowCreate(false);
      resetCreateModalState();
      if (!isEngineer) setViewMode('FORMAL');
      await refreshListsQuietly();
      if (res.borrowWarning?.triggered) {
        setToast({ type: 'warn', text: res.borrowWarning.message });
      } else {
        setToast({
          type: 'ok',
          text: `立项成功！已同步生成项目组 ${res.teamCode} 并写入 ${payloadDemands.length} 条岗位需求`,
        });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '立项失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAddMember = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || submitting) return;
    setSubmitting(true);
    try {
      const res = await apiFetch(`/api/projects/${detail.project.id}/members`, {
        method: 'POST',
        body: JSON.stringify({
          ...memberForm,
          engineerId: Number(memberForm.engineerId),
          demandId: memberForm.demandId ? Number(memberForm.demandId) : null,
          estimatedHours:
            !memberForm.demandId || isSelectedSlotOverQuota
              ? Number(memberForm.estimatedHours || 0)
              : null,
        }),
      });
      await openDetail(detail.project.id);
      await refreshListsQuietly();
      setMemberForm((prev) => ({ ...prev, engineerId: '', demandId: '', notes: '' }));
      if (res.borrowWarning?.triggered) {
        setToast({ type: 'warn', text: res.borrowWarning.message });
      } else {
        setToast({ type: 'ok', text: '成员已加入项目组' });
      }
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '添加成员失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleBatchAddMembers = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || submitting) return;
    if (batchMemberIds.length === 0) {
      setToast({ type: 'err', text: '请先在企微组织架构树中勾选至少 1 名工程师' });
      return;
    }
    if (!batchChangeReason.trim()) {
      setToast({ type: 'err', text: '请填写统一的入组原因' });
      return;
    }
    setSubmitting(true);
    setBatchResult(null);
    try {
      const res = await apiFetch(`/api/projects/${detail.project.id}/members/batch`, {
        method: 'POST',
        body: JSON.stringify({
          engineerIds: batchMemberIds,
          defaultMemberRole: batchMemberRole,
          changeReason: batchChangeReason.trim(),
          notes: batchNotes.trim(),
          autoMatchDemand: batchAutoMatch,
        }),
      });
      setBatchResult(res);
      setBatchMemberIds([]);
      await openDetail(detail.project.id, { preserveTransientFeedback: true });
      await refreshListsQuietly();
      if (Number(res.failedCount || 0) > 0) {
        setToast({
          type: 'warn',
          text: `批量入组完成：成功 ${res.addedCount} 人，跳过 ${res.failedCount} 人（请查看下方明细）`,
        });
      } else {
        setToast({ type: 'ok', text: `批量入组成功！共加入 ${res.addedCount} 名工程师` });
      }
    } catch (err: any) {
      if (err?.data && (Array.isArray(err.data.failed) || err.data.failedCount !== undefined)) {
        setBatchResult(err.data);
      }
      setToast({ type: 'err', text: err?.message || '批量加入项目组失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleImportMembersCsv = async () => {
    if (!detail || submitting || !memberImportCsvText.trim()) return;
    setSubmitting(true);
    setMemberImportResult(null);
    try {
      const res = await apiFetch(`/api/projects/${detail.project.id}/members/import-csv`, {
        method: 'POST',
        body: JSON.stringify({
          csvText: memberImportCsvText,
          defaultChangeReason: memberImportReason.trim() || 'CSV批量导入入组',
          autoMatchDemand: memberImportAutoMatch,
        }),
      });
      setMemberImportResult(res);
      await openDetail(detail.project.id, { preserveTransientFeedback: true });
      await refreshListsQuietly();
      setToast({
        type: Number(res.failedCount || 0) > 0 ? 'warn' : 'ok',
        text: `CSV 批量导入完成：成功 ${res.addedCount} 人${
          Number(res.failedCount || 0) > 0 ? `，跳过异常 ${res.failedCount} 行` : ''
        }`,
      });
    } catch (err: any) {
      if (err?.data && Array.isArray(err.data.failed) && err.data.failed.length > 0) {
        setMemberImportResult({
          error: err?.message || 'CSV 导入成员失败',
          failed: err.data.failed,
        });
      } else {
        setMemberImportResult({ error: err?.message || 'CSV 导入成员失败' });
      }
    } finally {
      setSubmitting(false);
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
        await apiFetch(`/api/projects/${targetProjectId}/members/${memberId}`, {
          method: 'PATCH',
          body: JSON.stringify({ memberStatus: '已退出', changeReason: vals.reason }),
        });
        await openDetail(targetProjectId);
        await refreshListsQuietly();
        setToast({ type: 'ok', text: '已办理成员退出，历史记录保留不改写' });
      },
    });
  };

  const handleUpdateMemberRole = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || !editMemberTarget || submitting) return;
    setSubmitting(true);
    try {
      await apiFetch(`/api/projects/${detail.project.id}/members/${editMemberTarget.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          memberRole: editMemberForm.memberRole,
          assignedJobRole: editMemberForm.assignedJobRole,
          demandId: editMemberForm.demandId ? Number(editMemberForm.demandId) : null,
          estimatedHours:
            editMemberForm.estimatedHours !== '' ? Number(editMemberForm.estimatedHours) : null,
          changeReason: editMemberForm.changeReason,
        }),
      });
      setEditMemberTarget(null);
      await openDetail(detail.project.id);
      setToast({ type: 'ok', text: '成员组内角色/岗位已调整并留痕' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '调整失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleTransitionStage = (toStage: string) => {
    if (!detail) return;
    const targetProjectId = detail.project.id;
    const isArchiveTarget = toStage.includes('归档') || toStage.includes('结项');
    setDialogConfig({
      title: `推进项目阶段至「${toStage}」`,
      description: isArchiveTarget
        ? '警告：流转至归档/结项阶段将自动把项目置为「已归档」终态，自动收口派工、退出全员并关闭开放认领池，操作不可逆！'
        : '系统将自动完结当前阶段并记录阶段流转审计日志。',
      confirmText: isArchiveTarget ? '确认流转并归档' : '确认推进',
      tone: isArchiveTarget ? 'rose' : 'indigo',
      fields: [
        {
          key: 'note',
          label: '阶段交付物说明',
          type: 'textarea',
          defaultValue: '阶段评审通过',
        },
      ],
      onConfirm: async (vals) => {
        await apiFetch(`/api/projects/${targetProjectId}/transition-stage`, {
          method: 'POST',
          body: JSON.stringify({ toStage, deliverableNote: vals.note || '' }),
        });
        await openDetail(targetProjectId);
        await refreshListsQuietly();
        setToast({ type: 'ok', text: `项目阶段已流转至 ${toStage}` });
      },
    });
  };

  const handleAddDemand = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || submitting) return;
    if (
      (demandForm.planStartDate && !demandForm.planEndDate) ||
      (!demandForm.planStartDate && demandForm.planEndDate)
    ) {
      setToast({ type: 'err', text: '独立起止日期必须成对填写或同时留空' });
      return;
    }
    if (demandForm.planStartDate && demandForm.planEndDate && demandForm.planEndDate < demandForm.planStartDate) {
      setToast({ type: 'err', text: '需求计划结束日不能早于开始日' });
      return;
    }
    const hc = Math.max(1, Math.round(Number(demandForm.demandHeadcount || 1)));
    const hrs = Math.round(hc * Math.max(0, Number(demandForm.perPersonHours || 0)) * 10) / 10;
    setSubmitting(true);
    try {
      await apiFetch(`/api/projects/${detail.project.id}/demands`, {
        method: 'POST',
        body: JSON.stringify({
          stageName: demandForm.stageName || '全周期',
          jobRole: demandForm.jobRole,
          expLevel: demandForm.expLevel,
          demandHeadcount: hc,
          demandHours: hrs,
          ...(demandForm.planStartDate && demandForm.planEndDate
            ? { planStartDate: demandForm.planStartDate, planEndDate: demandForm.planEndDate }
            : {}),
        }),
      });
      await openDetail(detail.project.id);
      await refreshListsQuietly();
      setToast({ type: 'ok', text: '已新增岗位需求行' });
    } catch (err: any) {
      setToast({ type: 'err', text: err?.message || '新增需求失败' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleApplyTemplate = async () => {
    if (!detail || submitting) return;
    const executeApply = async (force: boolean) => {
      setSubmitting(true);
      try {
        const res = await apiFetch(`/api/projects/${detail.project.id}/apply-template`, {
          method: 'POST',
          body: JSON.stringify({ templateCategory: detail.project.template_category, force }),
        });
        await openDetail(detail.project.id);
        await refreshListsQuietly();
        setToast({
          type: 'ok',
          text: `已套用 ${detail.project.template_category} 标准模板（新增 ${res.insertedCount} 条岗位需求，合计 ${res.totalHours}h）`,
        });
      } catch (err: any) {
        setToast({ type: 'err', text: err?.message || '套用模板失败' });
      } finally {
        setSubmitting(false);
      }
    };
    if ((detail.demands || []).length > 0) {
      setDialogConfig({
        title: '覆盖套用标准模板明细',
        description: `当前项目已有 ${detail.demands.length} 条岗位需求。确认覆盖套用「${detail.project.template_category}」将重置需求列表并重新匹配在组成员槽位。`,
        confirmText: '确认覆盖套用',
        tone: 'rose',
        onConfirm: async () => {
          await apiFetch(`/api/projects/${detail.project.id}/apply-template`, {
            method: 'POST',
            body: JSON.stringify({ templateCategory: detail.project.template_category, force: true }),
          });
          await openDetail(detail.project.id);
          await refreshListsQuietly();
          setToast({ type: 'ok', text: `已覆盖套用 ${detail.project.template_category} 标准模板` });
        },
      });
      return;
    }
    await executeApply(false);
  };

  const handleClaimOpenProject = (projectId: number) => {
    setDialogConfig({
      title: '自主报名认领开放项目',
      description: '提交认领申请后，由 PM 或调度岗审核通过即可自动加入该项目组。',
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
        await apiFetch(`/api/open-pool/${projectId}/claim`, {
          method: 'POST',
          body: JSON.stringify({
            applyJobRole: user.jobRole || '软件',
            availableHoursPerWeek: Number(vals.hours || 24),
            applyNote: vals.note || '',
          }),
        });
        await refreshListsQuietly();
        setToast({ type: 'ok', text: '已提交认领申请，等待 PM / 调度岗确认入组' });
      },
    });
  };

  const handleTerminateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!terminateTarget || submitting) return;
    setSubmitting(true);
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
    } finally {
      setSubmitting(false);
    }
  };

  const handleRestartProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!restartTarget || submitting) return;
    setSubmitting(true);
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
    } finally {
      setSubmitting(false);
    }
  };

  useEffect(() => {
    setProjBizFilter('');
    setProjCustomerFilter('');
    setProjDeptFilter('');
    setProjProductFilter('');
    setProjBdFilter('');
    setProjBuFilter('');
  }, [viewMode]);

  const isEngineer = user.role === 'engineer';
  const myActiveProjects = projects.filter(
    (p) => Number(p.is_current_member) === 1 && p.status !== '已终止'
  );
  const openClaimProjects = projects.filter(
    (p) => Number(p.is_open_pool) === 1 && Number(p.is_current_member) !== 1 && p.status === '进行中'
  );

  const formalProjects = projects.filter(
    (p) => Number(p.is_presales || 0) === 0 && p.status !== '已终止'
  );
  const presalesProjects = projects.filter(
    (p) => Number(p.is_presales || 0) === 1 && p.status !== '已终止'
  );

  const baseProjects =
    viewMode === 'TERMINATED'
      ? projects.filter((p) => p.status === '已终止')
      : viewMode === 'OPEN_POOL'
        ? isEngineer
          ? openClaimProjects
          : projects.filter((p) => p.is_open_pool && p.status !== '已终止')
        : viewMode === 'PRESALES'
          ? presalesProjects
          : isEngineer
            ? myActiveProjects
            : formalProjects;

  const distinctDim = (field: string) =>
    Array.from(
      new Set(baseProjects.map((p) => String(p[field] || '').trim()).filter(Boolean))
    ).sort();
  const customerOptions = distinctDim('customer_name');
  const deptOptions = distinctDim('department_name');
  const productOptions = distinctDim('product_name');
  const bdOptions = distinctDim('bd_name');
  const buOptions = distinctDim('bu_name');

  const kwProj = projSearch.trim().toLowerCase();
  const visibleProjects = baseProjects.filter((p) => {
    if (projBizFilter && p.customer_business !== projBizFilter) return false;
    if (projCustomerFilter && String(p.customer_name || '') !== projCustomerFilter) return false;
    if (projDeptFilter && String(p.department_name || '') !== projDeptFilter) return false;
    if (projProductFilter && String(p.product_name || '') !== projProductFilter) return false;
    if (projBdFilter && String(p.bd_name || '') !== projBdFilter) return false;
    if (projBuFilter && String(p.bu_name || '') !== projBuFilter) return false;
    if (!kwProj) return true;
    return (
      String(p.project_code || '').toLowerCase().includes(kwProj) ||
      String(p.name || '').toLowerCase().includes(kwProj) ||
      String(p.pm_name || '').toLowerCase().includes(kwProj) ||
      String(p.lead_engineer_name || '').toLowerCase().includes(kwProj) ||
      String(p.customer_name || '').toLowerCase().includes(kwProj) ||
      String(p.department_name || '').toLowerCase().includes(kwProj) ||
      String(p.product_name || '').toLowerCase().includes(kwProj) ||
      String(p.customer_business || '').toLowerCase().includes(kwProj) ||
      String(p.bd_name || '').toLowerCase().includes(kwProj) ||
      String(p.bu_name || '').toLowerCase().includes(kwProj)
    );
  });
  const PROJ_PAGE_SIZE = 12;
  const projMaxPage = Math.max(0, Math.ceil(visibleProjects.length / PROJ_PAGE_SIZE) - 1);
  const projSafePage = Math.min(projPage, projMaxPage);
  const pagedProjects = visibleProjects.slice(
    projSafePage * PROJ_PAGE_SIZE,
    (projSafePage + 1) * PROJ_PAGE_SIZE
  );

  const EXP_ORDER = EXP_LEVEL_ORDER;

  const createSummary = createDemands.reduce(
    (acc, row) => {
      const hc = Math.max(1, Number(row.demandHeadcount || 1));
      const pph = Math.max(0, Number(row.perPersonHours || 0));
      const subHours = Math.round(hc * pph * 10) / 10;
      const rate = benchmarkMap[row.expLevel] ?? getDefaultStandardRate('工程师');
      const subCost = Math.round(subHours * rate);
      return {
        headcount: acc.headcount + hc,
        hours: Math.round((acc.hours + subHours) * 10) / 10,
        cost: acc.cost + subCost,
      };
    },
    { headcount: 0, hours: 0, cost: 0 }
  );

  useEffect(() => {
    if (!showCreate || stageAllocEdited) return;
    setCreateStageAllocations(
      distributeStageBudgets(
        getStageNamesForCategory(createForm.projectCategory, stageTemplates),
        createSummary.hours,
        createSummary.cost,
        'default'
      )
    );
  }, [showCreate, stageAllocEdited, createForm.projectCategory, createSummary.hours, createSummary.cost, stageTemplates]);

  const promoteSummary = promoteDemands.reduce(
    (acc, row) => {
      const hc = Math.max(1, Number(row.demandHeadcount || 1));
      const pph = Math.max(0, Number(row.perPersonHours || 0));
      const subHours = Math.round(hc * pph * 10) / 10;
      const rate = benchmarkMap[row.expLevel] ?? getDefaultStandardRate('工程师');
      const subCost = Math.round(subHours * rate);
      return {
        headcount: acc.headcount + hc,
        hours: Math.round((acc.hours + subHours) * 10) / 10,
        cost: acc.cost + subCost,
      };
    },
    { headcount: 0, hours: 0, cost: 0 }
  );

  useEffect(() => {
    if (!promoteTarget || promoteStageEdited) return;
    const cat = (promoteTarget.project_category || '技术研发类') as ProjectCategory;
    const stageNames =
      promoteStageNames.length > 0
        ? promoteStageNames
        : getStageNamesForCategory(cat, stageTemplates);
    setPromoteStageAllocs(
      buildPromoteStageAllocs(
        stageNames,
        promoteSummary.hours,
        promoteSummary.cost,
        promoteCompletedStageMap
      )
    );
  }, [promoteTarget, promoteStageEdited, promoteSummary.hours, promoteSummary.cost, stageTemplates, promoteStageNames, promoteCompletedStageMap]);

  const findBestDemandSlotForEngineer = (eng: any, demandsList: any[]) => {
    if (!eng || !Array.isArray(demandsList) || demandsList.length === 0) return '';
    const notFull = demandsList.filter(
      (d) => Number(d.assigned_count || 0) < Number(d.demand_headcount || 1)
    );
    const pool = notFull.length > 0 ? notFull : demandsList;
    const exact = pool.find(
      (d) => d.job_role === eng.job_role && d.exp_level === eng.exp_level
    );
    if (exact) return String(exact.id);
    const sameRole = pool.find((d) => d.job_role === eng.job_role);
    if (sameRole) return String(sameRole.id);
    return '';
  };

  const selectedMemberEng = engineers.find(
    (e) => String(e.id) === String(memberForm.engineerId)
  );
  const selectedMemberDemand = detail?.demands?.find(
    (d: any) => String(d.id) === String(memberForm.demandId)
  );
  const isSelectedSlotOverQuota = Boolean(
    selectedMemberDemand &&
      Number(selectedMemberDemand.assigned_count || 0) >=
        Number(selectedMemberDemand.demand_headcount || 1)
  );

  const memberPreview = (() => {
    if (!selectedMemberEng) return null;
    const engRole = String(selectedMemberEng.job_role || '');
    const engLevel = String(selectedMemberEng.exp_level || '工程师');
    const rawEngRate = Number(
      selectedMemberEng.standard_rate ||
        DEFAULT_LEVEL_CONFIG[engLevel as ExpLevel]?.benchmarkRate ||
        DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate
    );
    const engUtil =
      levelUtilMap[engLevel] ??
      DEFAULT_LEVEL_CONFIG[engLevel as ExpLevel]?.targetUtilization ??
      DEFAULT_LEVEL_CONFIG.工程师.targetUtilization;
    const actualRate = calcStandardRate(rawEngRate, engUtil);

    if (!selectedMemberDemand) {
      const estHrs = Math.max(0, Number(memberForm.estimatedHours || 0));
      const addCost = Math.round(actualRate * estHrs);
      return {
        tone: 'amber' as const,
        badge: '计划外增补',
        detail: `未绑定需求槽位（${engRole}·${engLevel}），按预估 ${estHrs}h 计入新增成本`,
        costDiff: addCost,
        isUnplanned: true,
      };
    }

    const reqHc = Math.max(1, Number(selectedMemberDemand.demand_headcount || 1));
    const reqRole = String(selectedMemberDemand.job_role);
    const reqLevel = String(selectedMemberDemand.exp_level);
    const perPersonHrs =
      Number(selectedMemberDemand.per_person_hours) ||
      Number(selectedMemberDemand.demand_hours || 0) / reqHc;
    const reqRate =
      Number(selectedMemberDemand.standard_rate || selectedMemberDemand.benchmark_rate) ||
      benchmarkMap[reqLevel] ||
      getDefaultStandardRate('工程师');

    if (isSelectedSlotOverQuota) {
      const estHrs = Math.max(0, Number(memberForm.estimatedHours || 0));
      const addCost = Math.round(actualRate * estHrs);
      return {
        tone: 'amber' as const,
        badge: '超编增补',
        detail: `槽位 ${reqRole}·${reqLevel} 已满 (${selectedMemberDemand.assigned_count}/${reqHc}人)，按预估 ${estHrs}h 计入新增成本`,
        costDiff: addCost,
        isUnplanned: true,
      };
    }

    const diff = Math.round((actualRate - reqRate) * perPersonHrs);
    if (engRole !== reqRole) {
      return {
        tone: 'amber' as const,
        badge: '跨岗配置',
        detail: `需求要求 ${reqRole}·${reqLevel}，实选工程师为 ${engRole}·${engLevel}（按人均 ${perPersonHrs}h 估算）`,
        costDiff: diff,
        isUnplanned: false,
      };
    }
    const eOrd = EXP_ORDER[engLevel] ?? 2;
    const rOrd = EXP_ORDER[reqLevel] ?? 2;
    if (eOrd === rOrd) {
      return {
        tone: 'emerald' as const,
        badge: '完全匹配',
        detail: `符合需求 ${reqRole}·${reqLevel}（人均 ${perPersonHrs}h）`,
        costDiff: diff,
        isUnplanned: false,
      };
    }
    if (eOrd > rOrd) {
      return {
        tone: 'amber' as const,
        badge: '高配',
        detail: `需求要求 ${reqRole}·${reqLevel} → 实选 ${engRole}·${engLevel}（高配，按人均 ${perPersonHrs}h 估算）`,
        costDiff: diff,
        isUnplanned: false,
      };
    }
    return {
      tone: 'sky' as const,
      badge: '低配',
      detail: `需求要求 ${reqRole}·${reqLevel} → 实选 ${engRole}·${engLevel}（低配，按人均 ${perPersonHrs}h 估算）`,
      costDiff: diff,
      isUnplanned: false,
    };
  })();

  return (
    <>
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
          <div className="flex flex-wrap items-center bg-slate-100 p-1 rounded-lg text-xs font-medium">
            <button
              onClick={() => {
                setViewMode('FORMAL');
                setProjPage(0);
              }}
              className={`px-3 py-1.5 rounded-md cursor-pointer ${
                viewMode === 'FORMAL' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
              }`}
            >
              {isEngineer
                ? `我所在的项目 (${myActiveProjects.length})`
                : `正式项目 (${formalProjects.length})`}
            </button>
            {!isEngineer && (
              <button
                onClick={() => {
                  setViewMode('PRESALES');
                  setProjPage(0);
                }}
                className={`px-3 py-1.5 rounded-md cursor-pointer ${
                  viewMode === 'PRESALES'
                    ? 'bg-amber-50 text-amber-800 border border-amber-200 shadow-sm'
                    : 'text-slate-600'
                }`}
              >
                售前项目 ({presalesProjects.length})
              </button>
            )}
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
              onClick={() => {
                resetCreateModalState(viewMode === 'PRESALES');
                setShowCreate(true);
              }}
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
          className={`m-0! fixed top-4 right-4 z-[80] max-w-md shadow-lg flex items-center justify-between gap-3 p-3.5 rounded-xl border text-sm ${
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
                placeholder="搜编号 / 名称 / 客户 / PM..."
                className="pl-7 pr-3 py-1.5 border border-slate-300 rounded-lg w-full"
              />
            </div>
            <select
              value={projBizFilter}
              onChange={(e) => {
                setProjBizFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[148px] truncate"
            >
              <option value="">全部业务线</option>
              {businessLines.map((b) => (
                <option key={b.id} value={b.name}>{b.name}</option>
              ))}
            </select>
            <select
              value={projCustomerFilter}
              onChange={(e) => {
                setProjCustomerFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[148px] truncate"
            >
              <option value="">全部客户</option>
              {customerOptions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
            <select
              value={projDeptFilter}
              onChange={(e) => {
                setProjDeptFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[148px] truncate"
            >
              <option value="">全部部门</option>
              {deptOptions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
            <select
              value={projProductFilter}
              onChange={(e) => {
                setProjProductFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[148px] truncate"
            >
              <option value="">全部产品</option>
              {productOptions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
            <select
              value={projBdFilter}
              onChange={(e) => {
                setProjBdFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[148px] truncate"
            >
              <option value="">全部BD</option>
              {bdOptions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
            <select
              value={projBuFilter}
              onChange={(e) => {
                setProjBuFilter(e.target.value);
                setProjPage(0);
              }}
              className="px-2.5 py-1.5 border border-slate-300 rounded-lg bg-white max-w-[148px] truncate"
            >
              <option value="">全部BU</option>
              {buOptions.map((v) => (
                <option key={v} value={v}>{v}</option>
              ))}
            </select>
            {(projSearch || projBizFilter || projCustomerFilter || projDeptFilter || projProductFilter || projBdFilter || projBuFilter) && (
              <button
                type="button"
                onClick={() => {
                  setProjSearch('');
                  setProjBizFilter('');
                  setProjCustomerFilter('');
                  setProjDeptFilter('');
                  setProjProductFilter('');
                  setProjBdFilter('');
                  setProjBuFilter('');
                  setProjPage(0);
                }}
                className="px-2.5 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 cursor-pointer"
              >
                清空筛选
              </button>
            )}
          </div>
          <span className="text-slate-500">共 {visibleProjects.length} 个项目</span>
        </div>
      )}

      {viewMode === 'BOARD' ? (
        <div className="space-y-6 pb-16">
          {!isEngineer && (
            <div className="bg-white rounded-xl border border-slate-200 p-3 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-slate-500 mr-1">看板范围筛选：</span>
                {(
                  [
                    { k: 'ALL', label: `全部项目 (${formalProjects.length + presalesProjects.length})` },
                    { k: 'FORMAL', label: `仅正式项目 (${formalProjects.length})` },
                    { k: 'PRESALES', label: `仅售前项目 (${presalesProjects.length})` },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.k}
                    type="button"
                    onClick={() => setBoardFilter(opt.k)}
                    className={`px-3 py-1.5 rounded-lg font-medium cursor-pointer transition-colors ${
                      boardFilter === opt.k
                        ? opt.k === 'PRESALES'
                          ? 'bg-amber-500 text-white'
                          : 'bg-indigo-600 text-white'
                        : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
              <span className="text-slate-500">
                售前项目独立于上方专区跟踪，转正后自动进入下方正式交付阶段泳道
              </span>
            </div>
          )}

          {!isEngineer && (boardFilter === 'ALL' || boardFilter === 'PRESALES') && (
            <div className="bg-amber-50/60 rounded-xl border border-amber-200 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="px-2 py-0.5 rounded-full bg-amber-500 text-white text-xs font-semibold">
                    售前专区
                  </span>
                  <h3 className="text-sm font-semibold text-amber-950">
                    售前跟进项目（不混入正式交付泳道）
                  </h3>
                </div>
                <span className="text-xs text-amber-800">共 {presalesProjects.length} 个售前项目</span>
              </div>
              {presalesProjects.length === 0 ? (
                <div className="text-xs text-amber-700/80 bg-white/70 rounded-lg border border-amber-200/70 py-4 text-center">
                  暂无售前项目
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {presalesProjects.map((p) => (
                    <div
                      key={p.id}
                      className="bg-white rounded-xl border border-amber-300 p-3.5 shadow-sm flex flex-col justify-between gap-2.5"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-1.5">
                          <span className="text-[11px] font-mono text-amber-700">{p.project_code}</span>
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 font-semibold shrink-0">
                            售前 · {p.status}
                          </span>
                        </div>
                        <div className="text-sm font-semibold text-slate-900 line-clamp-1">{p.name}</div>
                        <div className="text-xs text-slate-500">
                          {p.customer_business} · 主责：{p.lead_engineer_name} · PM：{p.pm_name}
                        </div>
                        <div className="text-[11px] text-amber-800 tabular-nums">
                          预估 {p.budget_hours}h · 已派 {p.dispatched_hours || 0}h · 已报 {p.reported_hours || 0}h
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-end gap-1.5 pt-2 border-t border-amber-100">
                        {canEditProject(p) && p.status !== '暂停' && p.status !== '已终止' && (
                          <button
                            type="button"
                            onClick={() => openPromoteModal(p)}
                            className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-medium rounded-lg cursor-pointer"
                          >
                            转为正式项目
                          </button>
                        )}
                        {canEditProject(p) && p.status === '暂停' && (
                          <button
                            type="button"
                            onClick={() => {
                              setRestartTarget(p);
                              setRestartForm({
                                reason: '',
                                newPlanD3Date: p.plan_d3_date || getLocalDateOffsetStr(30),
                                restoreMembers: true,
                              });
                            }}
                            className="px-2.5 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-[11px] font-medium rounded-lg cursor-pointer"
                          >
                            重新启动
                          </button>
                        )}
                        {canEditProject(p) && p.status !== '已终止' && (
                          <button
                            type="button"
                            onClick={() => {
                              setTerminateTarget(p);
                              setTerminateReason('');
                            }}
                            className="px-2 py-1 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] rounded-lg cursor-pointer"
                          >
                            中止
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openDetail(p.id)}
                          className="px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] rounded-lg cursor-pointer"
                        >
                          详情
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {(isEngineer || boardFilter === 'ALL' || boardFilter === 'FORMAL') &&
            projectCategories.map((cat) => {
              const tplCols = stageTemplates
                .filter((s) => s.project_category === cat)
                .map((s) => s.stage_name);
              const baseStages = tplCols.length > 0 ? tplCols : STAGE_CHAINS[cat] || [];
              const boardFormalPool = isEngineer
                ? myActiveProjects.filter((p) => Number(p.is_presales || 0) === 0 && p.status !== '已终止')
                : formalProjects;
              const catProjects = boardFormalPool.filter((p) => p.project_category === cat);
              if (catProjects.length === 0 && !stageTemplates.some((s) => s.project_category === cat) && !STAGE_CHAINS[cat]) {
                return null;
              }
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
                                <span className="text-[10px] font-mono text-slate-400 truncate">{p.project_code}</span>
                                <span
                                  className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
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
          <div className="col-span-full text-center py-8 text-sm text-slate-400">加载中...</div>
        ) : loadError ? (
          <div className="col-span-full text-center py-8 text-sm text-rose-700 bg-rose-50 rounded-xl border border-rose-200 space-y-2">
            <div>加载项目列表失败：{loadError}</div>
            <button
              type="button"
              onClick={() => load().catch(() => {})}
              className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-medium cursor-pointer"
            >
              重新加载
            </button>
          </div>
        ) : pagedProjects.length === 0 ? (
          <div className="col-span-full text-center py-8 text-sm text-slate-400 bg-white rounded-xl border border-slate-200">
            暂无匹配的项目
          </div>
        ) : (
          pagedProjects.map((p) => {
            const isPresalesProj = Number(p.is_presales || 0) === 1;
            return (
            <div
              key={p.id}
              className={`bg-white rounded-xl border shadow-sm p-5 flex flex-col justify-between space-y-4 transition-colors ${
                isPresalesProj
                  ? 'border-amber-300 bg-amber-50/20 hover:border-amber-400'
                  : 'border-slate-200 hover:border-indigo-300'
              }`}
            >
              <div className="space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-mono text-slate-500">{p.project_code}</span>
                      {isPresalesProj && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full font-semibold bg-amber-100 text-amber-800 border border-amber-300">
                          {p.status === '已终止' ? '售前中止' : '售前'}
                        </span>
                      )}
                      <span
                        className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
                          p.project_category === '技术研发类'
                            ? 'bg-violet-50 text-violet-700 border border-violet-200'
                            : p.project_category === '产品设计类'
                              ? 'bg-sky-50 text-sky-700 border border-sky-200'
                              : 'bg-teal-50 text-teal-700 border border-teal-200'
                        }`}
                      >
                        {p.project_category}
                      </span>
                      <span className="text-[11px] px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                        {p.template_category}
                      </span>
                      {p.cycle_tag && p.cycle_tag !== '标准' && (
                        <span
                          className={`text-[11px] px-2 py-0.5 rounded-full font-semibold ${
                            p.cycle_tag === '紧急'
                              ? 'bg-rose-100 text-rose-700 border border-rose-200'
                              : 'bg-sky-100 text-sky-700 border border-sky-200'
                          }`}
                        >
                          {p.cycle_tag}
                        </span>
                      )}
                      {p.importance_tag === '重要' && (
                        <span className="text-[11px] px-2 py-0.5 rounded-full font-semibold bg-violet-100 text-violet-700 border border-violet-200">
                          重要项目
                        </span>
                      )}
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
                    <h3 className="text-base font-semibold text-slate-900 mt-1 truncate">{p.name}</h3>
                    <p className="text-xs text-slate-500">
                      业务线：{p.customer_business} · 项目组：{p.team_code}（{p.active_member_count}人在组）·{' '}
                      <span className="whitespace-nowrap">主责：{p.lead_engineer_name}</span>
                    </p>
                    {(p.customer_name || p.department_name || p.product_name || p.bd_name || p.bu_name) && (
                      <div className="flex flex-wrap items-center gap-1.5 mt-1 text-[11px] text-slate-600">
                        {p.customer_name && <span className="px-1.5 py-0.5 rounded bg-slate-100 max-w-[140px] truncate" title={p.customer_name}>客户：{p.customer_name}</span>}
                        {p.bu_name && <span className="px-1.5 py-0.5 rounded bg-slate-100 max-w-[140px] truncate" title={p.bu_name}>BU：{p.bu_name}</span>}
                        {p.department_name && <span className="px-1.5 py-0.5 rounded bg-slate-100 max-w-[140px] truncate" title={p.department_name}>部门：{p.department_name}</span>}
                        {p.product_name && <span className="px-1.5 py-0.5 rounded bg-slate-100 max-w-[140px] truncate" title={p.product_name}>产品：{p.product_name}</span>}
                        {p.bd_name && <span className="px-1.5 py-0.5 rounded bg-slate-100 max-w-[140px] truncate" title={p.bd_name}>BD：{p.bd_name}</span>}
                      </div>
                    )}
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
                      <span className="text-slate-400 block">
                        {isPresalesProj ? '预计售前截止日' : 'D3 交付日 / 返工统计'}
                      </span>
                      <span className={`font-medium ${p.is_d3_overdue ? 'text-rose-600' : 'text-slate-700'}`}>
                        {p.plan_d3_date}
                      </span>
                      <span className="text-[11px] text-slate-400 block">
                        {isPresalesProj
                          ? p.status === '已终止'
                            ? '售前已中止'
                            : '售前跟进中'
                          : p.delivery_cycle_deviation_days !== null && p.delivery_cycle_deviation_days !== undefined
                          ? `偏差 ${p.delivery_cycle_deviation_days > 0 ? `+${p.delivery_cycle_deviation_days}` : p.delivery_cycle_deviation_days}天 · 返工 ${p.rework_count ?? 0}次`
                          : `返工 ${p.rework_count ?? 0}次`}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-slate-100 text-xs">
                    <div className="min-w-0">
                      <span className="text-slate-400 block whitespace-nowrap">预算工时 / 偏差率</span>
                      <span className="font-semibold text-slate-800 tabular-nums">{p.budget_hours}h</span>
                      <span className="text-[11px] text-slate-400 block tabular-nums">
                        <span className="whitespace-nowrap">偏差 {p.hour_variance_rate > 0 ? `+${fmtPct(p.hour_variance_rate)}` : fmtPct(p.hour_variance_rate || 0)}</span>{' '}
                        <span className="whitespace-nowrap">· 覆盖 {fmtPct(p.report_coverage_rate || 0)}</span>
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-slate-400 block whitespace-nowrap">已派工 / 已报</span>
                      <span className="font-semibold text-indigo-600 tabular-nums whitespace-nowrap">
                        {p.dispatched_hours} / {p.reported_hours}h
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-slate-400 block whitespace-nowrap">
                        {isPresalesProj ? '售前截止日' : 'D3 交付 / 周期'}
                      </span>
                      <span className={`font-medium tabular-nums ${p.is_d3_overdue ? 'text-rose-600' : 'text-slate-700'}`}>
                        {p.plan_d3_date}
                      </span>
                      <span className="text-[11px] text-slate-400 block">
                        {isPresalesProj
                          ? p.status === '已终止'
                            ? '售前已中止'
                            : `售前跟进 · 返工 ${p.rework_count ?? 0}次`
                          : p.delivery_cycle_deviation_days !== null && p.delivery_cycle_deviation_days !== undefined
                          ? `偏差 ${p.delivery_cycle_deviation_days > 0 ? `+${p.delivery_cycle_deviation_days}` : p.delivery_cycle_deviation_days}天 · 返工 ${p.rework_count ?? 0}次`
                          : `未验收 · 返工 ${p.rework_count ?? 0}次`}
                      </span>
                    </div>
                    <div className="min-w-0">
                      <span className="text-slate-400 block whitespace-nowrap">DCN质量成本 / CBB</span>
                      {p.quality_total_cost !== undefined ? (
                        <>
                          <span className="font-medium text-slate-700 tabular-nums whitespace-nowrap">
                            {fmtMoney(p.quality_total_cost)} / {fmtPct(p.cbb_ratio)}
                          </span>
                          {Number(p.dispatched_hours || 0) > 0 && (
                            <span className="text-[11px] text-slate-400 block tabular-nums whitespace-nowrap">
                              综合单价 {fmtMoney(p.composite_unit_rate || 0)}/h
                            </span>
                          )}
                        </>
                      ) : (
                        <span className="text-slate-400 text-[11px]">非本人项目已脱敏</span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
                <div className="text-xs text-slate-500">
                  {p.is_stage_stagnant && (
                    <span className="text-amber-700 font-medium">
                      ⚠ 阶段停留已达 {p.stage_stagnant_days} 天
                    </span>
                  )}
                  {viewMode === 'OPEN_POOL' && isEngineer && user.resourceType !== 'FLOAT' && !p.is_current_member && (
                    <span className="text-[11px] text-amber-700">
                      仅浮动资源可自主认领（Core 请由 PM 发起借用审批）
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 flex-wrap justify-end">
                  {canEditProject(p) && isPresalesProj && p.status !== '已终止' && p.status !== '暂停' && (
                    <button
                      onClick={() => openPromoteModal(p)}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium rounded-lg cursor-pointer"
                    >
                      转为正式项目
                    </button>
                  )}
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
            );
          })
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
    </div>

      {/* 立项同步建组弹窗 */}
      {showCreate && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submitting) {
              setShowCreate(false);
              setShowNewBizInline(false);
              setNewBizName('');
            }
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200 bg-white">
              <h3 className="text-base font-semibold text-slate-900">
                项目立项登记（立项即同步建立项目组）
              </h3>
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setShowCreate(false);
                  setShowNewBizInline(false);
                  setNewBizName('');
                }}
                className="text-slate-400 hover:text-slate-600 cursor-pointer disabled:opacity-40"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleCreateProject} className="flex-1 min-h-0 flex flex-col text-sm">
              <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl bg-slate-50 border border-slate-200">
                <div className="flex items-center gap-1.5 text-xs font-medium">
                  <button
                    type="button"
                    onClick={() => setCreateIsPresales(false)}
                    className={`px-3.5 py-1.5 rounded-lg cursor-pointer transition-colors ${
                      !createIsPresales
                        ? 'bg-indigo-600 text-white shadow-sm'
                        : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    正式项目立项
                  </button>
                  <button
                    type="button"
                    onClick={() => setCreateIsPresales(true)}
                    className={`px-3.5 py-1.5 rounded-lg cursor-pointer transition-colors ${
                      createIsPresales
                        ? 'bg-amber-500 text-white shadow-sm'
                        : 'bg-white text-slate-600 border border-slate-200 hover:bg-amber-50'
                    }`}
                  >
                    售前项目登记
                  </button>
                </div>
                <span className="text-[11px] text-slate-500">
                  {createIsPresales
                    ? '售前项目免填岗位模板与正式报价，可正常派工报工，后续可一键转为正式项目'
                    : '正式立项需配置岗位需求、报价、D3 交付日及各阶段预算'}
                </span>
              </div>

              {createIsPresales && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-900">
                  售前项目编号将自动以 <code className="font-mono font-semibold">PRE-</code> 开头（也可手动指定）；处于售前阶段时可正常拉人进组、周派工与报工，确定推进后点「转为正式项目」补全模板、报价与阶段预算即可。
                </div>
              )}

              {/* 多维检索与项目归属定位（客户 / 部门 / 产品 / BD / BU） */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
                <div className="text-xs font-semibold text-slate-800">
                  项目归属与检索维度（客户 / 部门 / 产品 / BD / BU · 选填，便于检索定位）
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">客户</label>
                    <input
                      list="dl-customer"
                      value={createForm.customerName}
                      onChange={(e) => setCreateForm({ ...createForm, customerName: e.target.value })}
                      placeholder="如：宁德时代 / 比亚迪"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">部门</label>
                    <input
                      list="dl-dept"
                      value={createForm.departmentName}
                      onChange={(e) => setCreateForm({ ...createForm, departmentName: e.target.value })}
                      placeholder="如：研发一部 / 视觉部"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">产品</label>
                    <input
                      list="dl-product"
                      value={createForm.productName}
                      onChange={(e) => setCreateForm({ ...createForm, productName: e.target.value })}
                      placeholder="如：高速叠片机 / AOI设备"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">BD（商务拓展）</label>
                    <input
                      list="dl-bd"
                      value={createForm.bdName}
                      onChange={(e) => setCreateForm({ ...createForm, bdName: e.target.value })}
                      placeholder="如：华南BD / 张三"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-medium text-slate-600 mb-1">BU（事业部）</label>
                    <input
                      list="dl-bu"
                      value={createForm.buName}
                      onChange={(e) => setCreateForm({ ...createForm, buName: e.target.value })}
                      placeholder="如：新能源BU / 半导体BU"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                    />
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {createIsPresales ? '售前编号（留空自动生成 PRE-）' : '项目唯一号（留空自动生成）'}
                  </label>
                  <input
                    value={createForm.projectCode}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, projectCode: e.target.value })
                    }
                    placeholder={createIsPresales ? '如：PRE-2026-001（留空自动生成）' : '如：HT-2026-008（全库唯一）'}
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
                      所属业务线 *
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
                    onChange={(e) => {
                      const nextBiz = e.target.value;
                      const curLead = engineers.find((x: any) => String(x.id) === String(createForm.leadEngineerId));
                      const isConflict =
                        curLead &&
                        curLead.resource_type === 'CORE' &&
                        String(curLead.home_business || '').trim() !== String(nextBiz || '').trim();
                      setCreateForm({
                        ...createForm,
                        customerBusiness: nextBiz,
                        leadEngineerId: isConflict ? '' : createForm.leadEngineerId,
                      });
                      if (isConflict) {
                        setToast({
                          type: 'warn',
                          text: `原主责「${curLead.name}」为 ${curLead.home_business} Core 资源，已自动清空，请重新选择本业务线主责工程师`,
                        });
                      }
                    }}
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
                        disabled={submitting}
                        onClick={async () => {
                          if (submitting || !newBizName.trim()) return;
                          setSubmitting(true);
                          try {
                            const r = await apiFetch('/api/business-lines', {
                              method: 'POST',
                              body: JSON.stringify({ name: newBizName.trim() }),
                            });
                            setNewBizName('');
                            setShowNewBizInline(false);
                            setCreateForm((prev) => ({ ...prev, customerBusiness: r.name }));
                            await load({ silent: true }).catch(() => {});
                          } catch (err: any) {
                            setToast({ type: 'err', text: err?.message || '新增业务线失败' });
                          } finally {
                            setSubmitting(false);
                          }
                        }}
                        className="px-2.5 py-1 bg-indigo-600 disabled:opacity-60 text-white text-xs rounded-md cursor-pointer"
                      >
                        添加
                      </button>
                    </div>
                  )}
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">主责工程师（同步担任组长） *</label>
                  <EngineerTreePicker
                    required
                    engineers={engineers}
                    departments={orgTree.departments}
                    engineerDeptMap={orgTree.engineerDeptMap}
                    value={createForm.leadEngineerId}
                    rateFormatter={formatEngStdRate}
                    onChange={(nextId) =>
                      setCreateForm({ ...createForm, leadEngineerId: nextId })
                    }
                    placeholder="按企微部门树或姓名/工号选择主责工程师..."
                    projectBusiness={createForm.customerBusiness}
                    onRefreshOrgTree={refreshOrgTree}
                    refreshingOrg={refreshingOrg}
                    orgSource={orgTree.source}
                    showRate={user.role !== 'engineer'}
                  />
                </div>
                {pmOptions.length > 0 && (() => {
                  const selectedPm = pmOptions.find((pm) => String(pm.id) === String(createForm.pmUserId));
                  const pmEngId = selectedPm?.engineer_id ? Number(selectedPm.engineer_id) : 0;
                  const pmIsLead = pmEngId > 0 && String(pmEngId) === String(createForm.leadEngineerId);
                  const pmIsCrossCore =
                    pmEngId > 0 &&
                    selectedPm?.engineer_resource_type === 'CORE' &&
                    String(selectedPm?.engineer_home_business || '').trim() !==
                      String(createForm.customerBusiness || '').trim();
                  return (
                    <div className="space-y-1.5">
                      <label className="block text-xs font-medium text-slate-700 mb-1">
                        负责 PM（拥有审批权） *
                      </label>
                      <select
                        value={createForm.pmUserId}
                        disabled={user.role === 'pm'}
                        onChange={(e) =>
                          setCreateForm({ ...createForm, pmUserId: e.target.value })
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-600"
                      >
                        {pmOptions.map((pm) => (
                          <option key={pm.id} value={pm.id}>
                            {pm.display_name} ({pm.username}){pm.engineer_id ? ' · PM兼工程师' : ''}
                          </option>
                        ))}
                      </select>
                      {pmEngId > 0 && (
                        pmIsLead && !pmIsCrossCore ? (
                          <div className="px-2.5 py-1.5 rounded-md bg-emerald-50 border border-emerald-200 text-[11px] text-emerald-800">
                            该 PM 已设为主责工程师，立项后将自动入组，可直接派工与报工。
                          </div>
                        ) : pmIsLead && pmIsCrossCore ? (
                          <div className="px-2.5 py-1.5 rounded-md bg-amber-50 border border-amber-200 text-[11px] text-amber-800">
                            告警：该 PM 为跨业务 CORE 核心资源（归属：{selectedPm.engineer_home_business}），与本项目业务线不同，不可直接担任主责工程师；请先更换本业务线或 FLOAT 工程师为主责完成立项后再发起「Core 借用审批单」。
                          </div>
                        ) : (
                          <div className="px-2.5 py-1.5 rounded-md bg-indigo-50/70 border border-indigo-200 text-[11px] text-indigo-900 space-y-1">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <label className={`inline-flex items-center gap-1.5 ${pmIsCrossCore ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}>
                                <input
                                  type="checkbox"
                                  disabled={pmIsCrossCore}
                                  checked={!pmIsCrossCore && createForm.autoAddPmAsMember}
                                  onChange={(e) =>
                                    setCreateForm({ ...createForm, autoAddPmAsMember: e.target.checked })
                                  }
                                  className="rounded border-indigo-400 text-indigo-600 cursor-pointer disabled:cursor-not-allowed"
                                />
                                <span>
                                  同步将负责 PM（<strong>{selectedPm.display_name}</strong>）加入项目组成员（可直接派工与报工）
                                </span>
                              </label>
                              <button
                                type="button"
                                disabled={pmIsCrossCore}
                                title={pmIsCrossCore ? '跨业务 CORE 须立项后走借用审批，不可直接设为主责' : undefined}
                                onClick={() =>
                                  setCreateForm({ ...createForm, leadEngineerId: String(pmEngId) })
                                }
                                className="px-2 py-0.5 rounded bg-white hover:bg-indigo-100 disabled:opacity-50 disabled:cursor-not-allowed text-indigo-700 border border-indigo-300 font-medium cursor-pointer shrink-0"
                              >
                                同步设为主责
                              </button>
                            </div>
                            {pmIsCrossCore && (
                              <div className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
                                提示：该 PM 为 CORE 核心资源（归属：{selectedPm.engineer_home_business}），与本项目业务线不同；已自动取消同步入组，请先完成立项后再走「Core 借用审批单」。
                              </div>
                            )}
                          </div>
                        )
                      )}
                    </div>
                  );
                })()}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">项目大类 *</label>
                  <select
                    value={createForm.projectCategory}
                    onChange={(e) => {
                      const nextCat = e.target.value as ProjectCategory;
                      setCreateForm({
                        ...createForm,
                        projectCategory: nextCat,
                      });
                      setStageAllocEdited(false);
                      setCreateStageAllocations(
                        distributeStageBudgets(
                          getStageNamesForCategory(nextCat, stageTemplates),
                          createSummary.hours,
                          createSummary.cost,
                          'default'
                        )
                      );
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {projectCategories.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">周期标记（主计划调度优先级）</label>
                  <select
                    value={createForm.cycleTag}
                    onChange={(e) => setCreateForm({ ...createForm, cycleTag: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {PROJECT_CYCLE_TAGS.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">重要度标记</label>
                  <select
                    value={createForm.importanceTag}
                    onChange={(e) => setCreateForm({ ...createForm, importanceTag: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {PROJECT_IMPORTANCE_TAGS.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>
                {!createIsPresales && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">套用岗位模板 *</label>
                    <select
                      value={createForm.templateCategory}
                      onChange={(e) => {
                        const tc = e.target.value;
                        const matchedSet = templateSets.find((s) => s.name === tc);
                        const nextCat = (matchedSet?.default_project_category || createForm.projectCategory) as ProjectCategory;
                        const nextDems = buildDemandRowsForTemplate(tc, allTemplates);
                        setCreateForm({
                          ...createForm,
                          templateCategory: tc,
                          projectCategory: nextCat,
                        });
                        setCreateDemands(nextDems);
                        setStageAllocEdited(false);
                        const totH = nextDems.reduce(
                          (s, r) => s + Math.round(Math.max(1, r.demandHeadcount) * Math.max(0, r.perPersonHours) * 10) / 10,
                          0
                        );
                        const totC = nextDems.reduce((s, r) => {
                          const subH = Math.round(Math.max(1, r.demandHeadcount) * Math.max(0, r.perPersonHours) * 10) / 10;
                          const rate = benchmarkMap[r.expLevel] ?? getDefaultStandardRate('工程师');
                          return s + Math.round(subH * rate);
                        }, 0);
                        setCreateStageAllocations(
                          distributeStageBudgets(
                            getStageNamesForCategory(nextCat, stageTemplates),
                            totH,
                            totC,
                            'default'
                          )
                        );
                      }}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                    >
                      {templateSets.map((s) => (
                        <option key={s.id} value={s.name}>
                          {s.name}（{s.total_headcount}人 / {s.total_hours}h
                          {s.estimated_cost ? ` / 约 ¥${Number(s.estimated_cost).toLocaleString()}` : ''}）
                        </option>
                      ))}
                      <option value="自定义">空白手工配置（不套用模板）</option>
                    </select>
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {createIsPresales ? '预计启动日 *' : '计划启动日 *'}
                  </label>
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
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    {createIsPresales ? '预计售前节点/截止日 *' : '计划交付日 (D3) *'}
                  </label>
                  <input
                    type="date"
                    required
                    min={createForm.planStartDate || undefined}
                    value={createForm.planD3Date}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, planD3Date: e.target.value })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                {createIsPresales ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      售前预估总工时 (h)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="1"
                      value={presalesBudgetHours}
                      onChange={(e) => setPresalesBudgetHours(Math.max(0, Number(e.target.value || 0)))}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                ) : (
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
                )}
                {!createIsPresales && (
                <>
                <div className="sm:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <div>
                      <span className="text-xs font-semibold text-slate-800">
                        项目岗位人力与预算成本配置 *
                      </span>
                      <span className="ml-2 text-[11px] text-slate-500">
                        已自动展开模板明细，可直接修改岗位、职级、人数和人均工时并实时估算成本
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setCreateDemands((prev) => [
                          ...prev,
                          {
                            key: `custom-${Date.now()}-${prev.length}`,
                            jobRole: '机械',
                            expLevel: '工程师',
                            demandHeadcount: 1,
                            perPersonHours: 40,
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium rounded-lg border border-indigo-200 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> 新增岗位行
                    </button>
                  </div>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto bg-slate-50/40">
                    <table className="w-full min-w-[660px] text-xs text-left">
                      <thead className="bg-slate-100/80 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-2.5 py-2">岗位</th>
                          <th className="px-2.5 py-2">职级</th>
                          <th className="px-2.5 py-2 w-20">人数</th>
                          <th className="px-2.5 py-2 w-24">人均工时(h)</th>
                          <th className="px-2.5 py-2 text-right">小计工时</th>
                          <th className="px-2.5 py-2 text-right" title="标准单价 = 等级工价 ÷ 利用率基准">标准单价</th>
                          <th className="px-2.5 py-2 text-right">估算成本</th>
                          <th className="px-2.5 py-2 text-center w-14">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 bg-white">
                        {createDemands.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="px-3 py-6 text-center text-slate-400">
                              暂无岗位配置行，请点击右上角「+ 新增岗位行」或选择上方岗位模板
                            </td>
                          </tr>
                        ) : (
                          createDemands.map((row, idx) => {
                            const hc = Math.max(1, Number(row.demandHeadcount || 1));
                            const pph = Math.max(0, Number(row.perPersonHours || 0));
                            const subH = Math.round(hc * pph * 10) / 10;
                            const rate =
                              benchmarkMap[row.expLevel] ?? getDefaultStandardRate('工程师');
                            const subCost = Math.round(subH * rate);
                            return (
                              <tr key={row.key}>
                                <td className="px-2 py-1.5">
                                  <select
                                    value={row.jobRole}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setCreateDemands((prev) =>
                                        prev.map((r, i) => (i === idx ? { ...r, jobRole: val } : r))
                                      );
                                    }}
                                    className="w-full px-2 py-1 border border-slate-300 rounded bg-white"
                                  >
                                    {JOB_ROLES.map((r) => (
                                      <option key={r} value={r}>{r}</option>
                                    ))}
                                  </select>
                                </td>
                                <td className="px-2 py-1.5">
                                  <select
                                    value={row.expLevel}
                                    onChange={(e) => {
                                      const val = e.target.value as ExpLevel;
                                      setCreateDemands((prev) =>
                                        prev.map((r, i) => (i === idx ? { ...r, expLevel: val } : r))
                                      );
                                    }}
                                    className="w-full px-2 py-1 border border-slate-300 rounded bg-white"
                                  >
                                    {EXP_LEVELS.map((l) => (
                                      <option key={l} value={l}>{l}</option>
                                    ))}
                                  </select>
                                </td>
                                <td className="px-2 py-1.5">
                                  <input
                                    type="number"
                                    min={1}
                                    value={row.demandHeadcount}
                                    onChange={(e) => {
                                      const val = Math.max(1, Number(e.target.value || 1));
                                      setCreateDemands((prev) =>
                                        prev.map((r, i) =>
                                          i === idx ? { ...r, demandHeadcount: val } : r
                                        )
                                      );
                                    }}
                                    className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums"
                                  />
                                </td>
                                <td className="px-2 py-1.5">
                                  <input
                                    type="number"
                                    min={0}
                                    step="0.5"
                                    value={row.perPersonHours}
                                    onChange={(e) => {
                                      const val = Math.max(0, Number(e.target.value || 0));
                                      setCreateDemands((prev) =>
                                        prev.map((r, i) =>
                                          i === idx ? { ...r, perPersonHours: val } : r
                                        )
                                      );
                                    }}
                                    className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums"
                                  />
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-slate-800">
                                  {subH} h
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-500">
                                  ¥{rate}/h
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold text-indigo-700">
                                  {fmtMoney(subCost)}
                                </td>
                                <td className="px-2 py-1.5 text-center">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setCreateDemands((prev) => {
                                        const next = prev.filter((_, i) => i !== idx);
                                        if (next.length === 0) userClearedDemandsRef.current = true;
                                        return next;
                                      })
                                    }
                                    className="text-slate-400 hover:text-rose-600 cursor-pointer p-1"
                                    title="删除此行"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                    <div className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5 bg-indigo-50/80 border-t border-indigo-100 text-xs">
                      <div className="flex flex-wrap items-center gap-4 text-slate-700">
                        <span>
                          总需求人数：<strong className="text-slate-900 tabular-nums">{createSummary.headcount}</strong> 人
                        </span>
                        <span>
                          标准预算总工时：<strong className="text-slate-900 tabular-nums">{createSummary.hours}</strong> h
                        </span>
                        <span>
                          预计总人力成本：<strong className="text-indigo-700 text-sm tabular-nums">{fmtMoney(createSummary.cost)}</strong>
                        </span>
                      </div>
                      {Number(createForm.baselineQuote || 0) > 0 && (
                        <span
                          className={`font-medium tabular-nums ${
                            createSummary.cost / Number(createForm.baselineQuote) > 0.6
                              ? 'text-amber-700'
                              : 'text-emerald-700'
                          }`}
                        >
                          占基准报价{' '}
                          {((createSummary.cost / Number(createForm.baselineQuote)) * 100).toFixed(1)}%
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                {/* 阶段节点预计工时与成本配置（紧邻备注上方） */}
                <div className="sm:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                    <label className="block text-xs font-medium text-slate-700">
                      阶段节点预计工时与成本（{createStageAllocations.length} 阶段 · 自动反算占比，用于派工阶段匹配对比）
                    </label>
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          setStageAllocEdited(true);
                          setCreateStageAllocations((prev) => {
                            const sumH = prev.reduce((s, r) => s + Number(r.plannedHours || 0), 0);
                            if (sumH <= 0) return prev;
                            let usedC = 0;
                            const lastIdx = prev.reduce((best, r, i) => (Number(r.plannedHours || 0) > 0 ? i : best), prev.length - 1);
                            return prev.map((r, i) => {
                              if (i === lastIdx) {
                                return { ...r, plannedCost: Math.max(0, Math.round(createSummary.cost - usedC)) };
                              }
                              const c = Math.round((createSummary.cost * Number(r.plannedHours || 0)) / sumH);
                              usedC += c;
                              return { ...r, plannedCost: c };
                            });
                          });
                        }}
                        className="px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                      >
                        成本按工时比例折算
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setStageAllocEdited(true);
                          setCreateStageAllocations(
                            distributeStageBudgets(
                              getStageNamesForCategory(createForm.projectCategory, stageTemplates),
                              createSummary.hours,
                              createSummary.cost,
                              'even'
                            )
                          );
                        }}
                        className="px-2 py-0.5 rounded bg-slate-100 hover:bg-slate-200 text-slate-700 cursor-pointer"
                      >
                        均分总预算
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setStageAllocEdited(false);
                          setCreateStageAllocations(
                            distributeStageBudgets(
                              getStageNamesForCategory(createForm.projectCategory, stageTemplates),
                              createSummary.hours,
                              createSummary.cost,
                              'default'
                            )
                          );
                        }}
                        className="px-2 py-0.5 rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 cursor-pointer"
                      >
                        按默认比例填充
                      </button>
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto bg-slate-50/40">
                    {(() => {
                      const sumH = Math.round(
                        createStageAllocations.reduce((s, a) => s + Number(a.plannedHours || 0), 0) * 10
                      ) / 10;
                      const sumC = Math.round(
                        createStageAllocations.reduce((s, a) => s + Number(a.plannedCost || 0), 0)
                      );
                      const diffH = Math.round((sumH - createSummary.hours) * 10) / 10;
                      const diffC = Math.round(sumC - createSummary.cost);
                      return (
                        <>
                          <table className="w-full min-w-[540px] text-xs text-left">
                            <thead className="bg-slate-100/80 text-slate-600 border-b border-slate-200">
                              <tr>
                                <th className="px-2.5 py-2">阶段节点</th>
                                <th className="px-2 py-2 w-28">预计工时 (h)</th>
                                <th className="px-2.5 py-2 text-right">工时占比 (%)</th>
                                <th className="px-2 py-2 w-32">预计成本 (元)</th>
                                <th className="px-2.5 py-2 text-right">成本占比 (%)</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 bg-white">
                              {createStageAllocations.map((st, idx) => {
                                const hr = sumH > 0 ? Math.round((Number(st.plannedHours || 0) / sumH) * 1000) / 10 : 0;
                                const cr = sumC > 0 ? Math.round((Number(st.plannedCost || 0) / sumC) * 1000) / 10 : 0;
                                return (
                                  <tr key={st.stageName}>
                                    <td className="px-2.5 py-1.5 font-medium text-slate-800">
                                      <span className="text-slate-400 mr-1.5">{idx + 1}.</span>
                                      {st.stageName}
                                    </td>
                                    <td className="px-2 py-1">
                                      <input
                                        type="number"
                                        min={0}
                                        step="1"
                                        value={st.plannedHours}
                                        onChange={(e) => {
                                          const val = Math.max(0, Number(e.target.value || 0));
                                          setStageAllocEdited(true);
                                          setCreateStageAllocations((prev) =>
                                            prev.map((r, i) => (i === idx ? { ...r, plannedHours: val } : r))
                                          );
                                        }}
                                        className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums bg-white"
                                      />
                                    </td>
                                    <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-700">
                                      {hr.toFixed(1)}%
                                    </td>
                                    <td className="px-2 py-1">
                                      <input
                                        type="number"
                                        min={0}
                                        step="100"
                                        value={st.plannedCost}
                                        onChange={(e) => {
                                          const val = Math.max(0, Number(e.target.value || 0));
                                          setStageAllocEdited(true);
                                          setCreateStageAllocations((prev) =>
                                            prev.map((r, i) => (i === idx ? { ...r, plannedCost: val } : r))
                                          );
                                        }}
                                        className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums bg-white"
                                      />
                                    </td>
                                    <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-indigo-700">
                                      {cr.toFixed(1)}%
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                          <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border-t border-slate-200 text-[11px]">
                            <div className="flex flex-wrap items-center gap-3 tabular-nums">
                              <span className="font-medium text-slate-800">
                                预计工时合计：{sumH} h
                                <span className={`ml-1.5 ${Math.abs(diffH) <= 0.5 ? 'text-emerald-700' : 'text-amber-700'}`}>
                                  {Math.abs(diffH) <= 0.5 ? '✓ 与需求工时一致' : `（与需求差额 ${diffH > 0 ? '+' : ''}${diffH} h）`}
                                </span>
                              </span>
                              <span className="font-medium text-slate-800">
                                预计成本合计：{fmtMoney(sumC)}
                                <span className={`ml-1.5 ${Math.abs(diffC) <= 50 ? 'text-emerald-700' : 'text-amber-700'}`}>
                                  {Math.abs(diffC) <= 50 ? '✓ 与需求成本一致' : `（与需求差额 ${diffC > 0 ? '+' : ''}${fmtMoney(diffC)}）`}
                                </span>
                              </span>
                            </div>
                            <span className="text-slate-500 tabular-nums">
                              岗位需求参考：{createSummary.hours} h · {fmtMoney(createSummary.cost)}
                            </span>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>
                </>
                )}
                <div className="sm:col-span-2">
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
                    checked={createForm.isOpenPool}
                    onChange={(e) =>
                      setCreateForm({ ...createForm, isOpenPool: e.target.checked })
                    }
                  />
                  <span>同步开放至“浮动工程师认领池”</span>
                </label>
              </div>
              </div>

              <div className="shrink-0 flex justify-end gap-2 px-4 sm:px-6 py-3 bg-slate-50 border-t border-slate-200">
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => {
                    setShowCreate(false);
                    setShowNewBizInline(false);
                    setNewBizName('');
                  }}
                  className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-200/60 rounded-lg cursor-pointer disabled:opacity-40"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className={`px-4 py-2 text-sm font-medium text-white rounded-lg cursor-pointer disabled:opacity-60 ${
                    createIsPresales
                      ? 'bg-amber-500 hover:bg-amber-600'
                      : 'bg-indigo-600 hover:bg-indigo-700'
                  }`}
                >
                  {submitting ? '提交中...' : createIsPresales ? '确认登记售前项目' : '确认立项并建组'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 售前转正式项目弹窗（z-[60] 确保覆盖在详情抽屉之上） */}
      {promoteTarget && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!promoteSubmitting) setPromoteTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200 bg-white">
              <div>
                <h3 className="text-base font-semibold text-slate-900">
                  转为正式项目 · {promoteTarget.name}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  原售前编号 <span className="font-mono">{promoteTarget.project_code}</span> · 所属业务：{promoteTarget.customer_business}
                </p>
              </div>
              <button
                type="button"
                disabled={promoteSubmitting}
                onClick={() => setPromoteTarget(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer disabled:opacity-40"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handlePromoteProject} className="flex-1 min-h-0 flex flex-col text-sm">
              <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-4">
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-900">
                数据无缝继承保障：转正后将 <strong>100% 保留</strong>售前期间已有在组成员{' '}
                <strong>{promoteDetailStats.membersCount} 人</strong>、历史派工{' '}
                <strong>{promoteDetailStats.dispatchesHours}h</strong>、已通过报工{' '}
                <strong>{promoteDetailStats.reportedHours}h</strong>，并自动流转至「正式项目」列表与阶段泳道看板。
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    正式项目编号 *
                  </label>
                  <input
                    required
                    value={promoteForm.projectCode}
                    onChange={(e) => setPromoteForm({ ...promoteForm, projectCode: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    套用正式岗位模板 *
                  </label>
                  <select
                    value={promoteForm.templateCategory}
                    onChange={(e) => {
                      const tc = e.target.value;
                      setPromoteForm({ ...promoteForm, templateCategory: tc });
                      setPromoteDemands(buildDemandRowsForTemplate(tc, allTemplates));
                      setPromoteStageEdited(false);
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                  >
                    {templateSets.map((s) => (
                      <option key={s.id} value={s.name}>
                        {s.name}（{s.total_headcount}人 / {s.total_hours}h
                        {s.estimated_cost ? ` / 约 ¥${Number(s.estimated_cost).toLocaleString()}` : ''}）
                      </option>
                    ))}
                    <option value="自定义">空白手工配置（不套用模板）</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    正式计划交付日 (D3) *
                  </label>
                  <input
                    type="date"
                    required
                    min={promoteTarget.plan_start_date || undefined}
                    value={promoteForm.planD3Date}
                    onChange={(e) => setPromoteForm({ ...promoteForm, planD3Date: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    正式项目基准报价 (元)
                  </label>
                  <input
                    type="number"
                    min="0"
                    value={promoteForm.baselineQuote}
                    onChange={(e) =>
                      setPromoteForm({ ...promoteForm, baselineQuote: Number(e.target.value) })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>

                {/* 正式岗位人力配置表 */}
                <div className="sm:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                    <span className="text-xs font-semibold text-slate-800">
                      正式岗位人力与预算成本配置 *
                    </span>
                    <button
                      type="button"
                      onClick={() =>
                        setPromoteDemands((prev) => [
                          ...prev,
                          {
                            key: `promote-${Date.now()}-${prev.length}`,
                            jobRole: '机械',
                            expLevel: '工程师',
                            demandHeadcount: 1,
                            perPersonHours: 40,
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-medium rounded-lg border border-indigo-200 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> 新增岗位行
                    </button>
                  </div>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto bg-slate-50/40">
                    <table className="w-full min-w-[660px] text-xs text-left">
                      <thead className="bg-slate-100/80 border-b border-slate-200 text-slate-600">
                        <tr>
                          <th className="px-2.5 py-2">岗位</th>
                          <th className="px-2.5 py-2">职级</th>
                          <th className="px-2.5 py-2 w-20">人数</th>
                          <th className="px-2.5 py-2 w-24">人均工时(h)</th>
                          <th className="px-2.5 py-2 text-right">小计工时</th>
                          <th className="px-2.5 py-2 text-right">标准单价</th>
                          <th className="px-2.5 py-2 text-right">估算成本</th>
                          <th className="px-2.5 py-2 text-center w-14">操作</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 bg-white">
                        {promoteDemands.map((row, idx) => {
                          const hc = Math.max(1, Number(row.demandHeadcount || 1));
                          const pph = Math.max(0, Number(row.perPersonHours || 0));
                          const subH = Math.round(hc * pph * 10) / 10;
                          const rate = benchmarkMap[row.expLevel] ?? getDefaultStandardRate('工程师');
                          const subC = Math.round(subH * rate);
                          return (
                            <tr key={row.key}>
                              <td className="px-2 py-1.5">
                                <select
                                  value={row.jobRole}
                                  onChange={(e) =>
                                    setPromoteDemands((prev) =>
                                      prev.map((r, i) => (i === idx ? { ...r, jobRole: e.target.value } : r))
                                    )
                                  }
                                  className="px-2 py-1 border border-slate-300 rounded bg-white"
                                >
                                  {JOB_ROLES.map((jr) => (
                                    <option key={jr} value={jr}>{jr}</option>
                                  ))}
                                </select>
                              </td>
                              <td className="px-2 py-1.5">
                                <select
                                  value={row.expLevel}
                                  onChange={(e) =>
                                    setPromoteDemands((prev) =>
                                      prev.map((r, i) => (i === idx ? { ...r, expLevel: e.target.value } : r))
                                    )
                                  }
                                  className="px-2 py-1 border border-slate-300 rounded bg-white"
                                >
                                  {EXP_LEVELS.map((lvl) => (
                                    <option key={lvl} value={lvl}>{lvl}</option>
                                  ))}
                                </select>
                              </td>
                              <td className="px-2 py-1.5">
                                <input
                                  type="number"
                                  min={1}
                                  value={row.demandHeadcount}
                                  onChange={(e) =>
                                    setPromoteDemands((prev) =>
                                      prev.map((r, i) =>
                                        i === idx ? { ...r, demandHeadcount: Math.max(1, Number(e.target.value || 1)) } : r
                                      )
                                    )
                                  }
                                  className="w-16 px-2 py-1 border border-slate-300 rounded tabular-nums"
                                />
                              </td>
                              <td className="px-2 py-1.5">
                                <input
                                  type="number"
                                  min={0}
                                  step="0.5"
                                  value={row.perPersonHours}
                                  onChange={(e) =>
                                    setPromoteDemands((prev) =>
                                      prev.map((r, i) =>
                                        i === idx ? { ...r, perPersonHours: Math.max(0, Number(e.target.value || 0)) } : r
                                      )
                                    )
                                  }
                                  className="w-20 px-2 py-1 border border-slate-300 rounded tabular-nums"
                                />
                              </td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums">{subH} h</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-500">¥{rate}/h</td>
                              <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-indigo-700">{fmtMoney(subC)}</td>
                              <td className="px-2 py-1.5 text-center">
                                <button
                                  type="button"
                                  onClick={() => setPromoteDemands((prev) => prev.filter((_, i) => i !== idx))}
                                  className="text-rose-600 hover:underline cursor-pointer"
                                >
                                  删除
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-slate-50 border-t border-slate-200 text-xs">
                      <span className="text-slate-600">
                        总需求人数：<strong>{promoteSummary.headcount} 人</strong> · 总预算工时：<strong>{promoteSummary.hours} h</strong>
                      </span>
                      <span className="text-indigo-700 font-semibold tabular-nums">
                        标准估算人力成本：{fmtMoney(promoteSummary.cost)}
                        {promoteForm.baselineQuote > 0 && (
                          <span className="ml-2 text-slate-500 font-normal">
                            （占报价 {((promoteSummary.cost / promoteForm.baselineQuote) * 100).toFixed(1)}%）
                          </span>
                        )}
                      </span>
                    </div>
                  </div>
                </div>

                {/* 阶段预计工时与成本配置 */}
                <div className="sm:col-span-2">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                    <label className="block text-xs font-medium text-slate-700">
                      阶段节点预计工时与成本（{promoteStageAllocs.length} 阶段 · 自动反算占比）
                    </label>
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                      <button
                        type="button"
                        onClick={() => {
                          setPromoteStageEdited(false);
                          const cat = (promoteTarget.project_category || '技术研发类') as ProjectCategory;
                          const stageNames =
                            promoteStageNames.length > 0
                              ? promoteStageNames
                              : getStageNamesForCategory(cat, stageTemplates);
                          setPromoteStageAllocs(
                            buildPromoteStageAllocs(
                              stageNames,
                              promoteSummary.hours,
                              promoteSummary.cost,
                              promoteCompletedStageMap
                            )
                          );
                        }}
                        className="px-2 py-0.5 rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 cursor-pointer"
                      >
                        按默认比例填充
                      </button>
                    </div>
                  </div>
                  <div className="border border-slate-200 rounded-xl overflow-x-auto bg-slate-50/40">
                    {(() => {
                      const sumH = Math.round(promoteStageAllocs.reduce((s, a) => s + Number(a.plannedHours || 0), 0) * 10) / 10;
                      const sumC = Math.round(promoteStageAllocs.reduce((s, a) => s + Number(a.plannedCost || 0), 0));
                      return (
                        <table className="w-full min-w-[540px] text-xs text-left">
                          <thead className="bg-slate-100/80 text-slate-600 border-b border-slate-200">
                            <tr>
                              <th className="px-2.5 py-2">阶段节点</th>
                              <th className="px-2 py-2 w-28">预计工时 (h)</th>
                              <th className="px-2.5 py-2 text-right">工时占比</th>
                              <th className="px-2 py-2 w-32">预计成本 (元)</th>
                              <th className="px-2.5 py-2 text-right">成本占比</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 bg-white">
                            {promoteStageAllocs.map((st, idx) => {
                              const hr = sumH > 0 ? (Number(st.plannedHours || 0) / sumH) * 100 : 0;
                              const cr = sumC > 0 ? (Number(st.plannedCost || 0) / sumC) * 100 : 0;
                              const isCompletedSt = promoteCompletedStages.includes(st.stageName);
                              return (
                                <tr key={st.stageName} className={isCompletedSt ? 'bg-slate-50/80' : ''}>
                                  <td className="px-2.5 py-1.5 font-medium text-slate-800">
                                    {idx + 1}. {st.stageName}
                                    {isCompletedSt && (
                                      <span className="ml-1.5 text-[10px] text-slate-500 font-normal">
                                        (已完成锁定)
                                      </span>
                                    )}
                                  </td>
                                  <td className="px-2 py-1">
                                    <input
                                      type="number"
                                      min={0}
                                      step="1"
                                      disabled={isCompletedSt}
                                      value={st.plannedHours}
                                      onChange={(e) => {
                                        const val = Math.max(0, Number(e.target.value || 0));
                                        promoteStageEditedRef.current = true;
                                        setPromoteStageEdited(true);
                                        setPromoteStageAllocs((prev) =>
                                          prev.map((r, i) => (i === idx ? { ...r, plannedHours: val } : r))
                                        );
                                      }}
                                      className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums disabled:bg-slate-100 disabled:text-slate-400"
                                    />
                                  </td>
                                  <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-600">{hr.toFixed(1)}%</td>
                                  <td className="px-2 py-1">
                                    <input
                                      type="number"
                                      min={0}
                                      step="100"
                                      disabled={isCompletedSt}
                                      value={st.plannedCost}
                                      onChange={(e) => {
                                        const val = Math.max(0, Number(e.target.value || 0));
                                        promoteStageEditedRef.current = true;
                                        setPromoteStageEdited(true);
                                        setPromoteStageAllocs((prev) =>
                                          prev.map((r, i) => (i === idx ? { ...r, plannedCost: val } : r))
                                        );
                                      }}
                                      className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums disabled:bg-slate-100 disabled:text-slate-400"
                                    />
                                  </td>
                                  <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-indigo-700">{cr.toFixed(1)}%</td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      );
                    })()}
                  </div>
                </div>

                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">正式立项备注</label>
                  <textarea
                    rows={2}
                    value={promoteForm.notes}
                    onChange={(e) => setPromoteForm({ ...promoteForm, notes: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
              </div>
              </div>

              <div className="shrink-0 flex justify-end gap-2 px-4 sm:px-6 py-3 bg-slate-50 border-t border-slate-200">
                <button
                  type="button"
                  disabled={promoteSubmitting}
                  onClick={() => setPromoteTarget(null)}
                  className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-200/60 rounded-lg cursor-pointer disabled:opacity-40"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={promoteSubmitting}
                  className="px-4 py-2 text-sm font-medium bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-lg cursor-pointer"
                >
                  {promoteSubmitting ? '正在转正...' : '确认转为正式项目'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 项目详情抽屉：项目组成员 / 阶段链流转 / 岗位需求与模板套用 */}
      {detail && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex justify-end"
          onClick={() => {
            if (!submitting) setDetail(null);
          }}
        >
          <div
            className="bg-white w-full max-w-4xl h-full shadow-2xl flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 px-4 sm:px-6 pt-4 sm:pt-5 pb-0 border-b border-slate-200 bg-white space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-xs font-mono text-slate-500">
                  {detail.project.project_code} · 项目组 {detail.project.team_code}（建组日：
                  {detail.project.team_created_date}）
                </div>
                <h3 className="text-lg font-semibold text-slate-900 mt-0.5 flex flex-wrap items-center gap-2">
                  <span className="truncate">{detail.project.name}</span>
                  {Number(detail.project.is_presales || 0) === 1 ? (
                    <span className="text-xs px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300 font-semibold shrink-0">
                      售前项目
                    </span>
                  ) : detail.project.promoted_at ? (
                    <span className="text-xs px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 font-normal shrink-0">
                      售前转正于 {String(detail.project.promoted_at).slice(0, 10)}
                    </span>
                  ) : null}
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  {detail.project.project_category} · 当前阶段：
                  <strong className="text-indigo-700">{detail.project.current_stage}</strong>
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {canEditProject(detail.project) &&
                  Number(detail.project.is_presales || 0) === 1 &&
                  detail.project.status !== '已终止' &&
                  detail.project.status !== '暂停' && (
                    <button
                      type="button"
                      onClick={() => openPromoteModal(detail.project)}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      转为正式项目
                    </button>
                  )}
                <button
                  type="button"
                  onClick={() => setDetail(null)}
                  className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
            </div>

            {/* 项目资源详情：6维归属与定位信息 */}
            <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 bg-slate-50 border border-slate-200 rounded-xl p-2.5 text-xs">
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">客户</span>
                <span className="font-medium text-slate-800 truncate block">{detail.project.customer_name || '—'}</span>
              </div>
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">部门</span>
                <span className="font-medium text-slate-800 truncate block">{detail.project.department_name || '—'}</span>
              </div>
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">产品</span>
                <span className="font-medium text-slate-800 truncate block">{detail.project.product_name || '—'}</span>
              </div>
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">业务线</span>
                <span className="font-medium text-slate-800 truncate block">{detail.project.customer_business || '—'}</span>
              </div>
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">BD</span>
                <span className="font-medium text-slate-800 truncate block">{detail.project.bd_name || '—'}</span>
              </div>
              <div className="min-w-0">
                <span className="text-[10px] text-slate-400 block">BU</span>
                <span className="font-medium text-slate-800 truncate block">{detail.project.bu_name || '—'}</span>
              </div>
            </div>

            <div className="flex gap-1.5 sm:gap-2 overflow-x-auto whitespace-nowrap no-scrollbar text-xs sm:text-sm">
              {[
                { key: 'members', label: `项目组成员 (${detail.members.length})` },
                { key: 'stages', label: `阶段流转管控 (${detail.stages.length})` },
                { key: 'demands', label: `岗位等级需求 (${detail.demands.length})` },
                ...(canEditProject(detail.project) ? [{ key: 'settings', label: '项目设置、移交与验收' }] : []),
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
            </div>

            <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5">
            {/* Tab 1: 项目组成员（岗位需求到位对照 + 成本差异估算 + 严禁绕过） */}
            {detailTab === 'members' && (
              <div className="space-y-4">
                {isEngineer && detail.members.length === 0 && Number(detail.project.is_open_pool || 0) === 1 && (
                  <div className="p-3 rounded-xl bg-sky-50 border border-sky-200 text-xs text-sky-900">
                    您尚未加入该开放认领项目，加入项目组后可查看成员名单与岗位需求明细；浮动工程师可直接在项目卡片点击「我要认领」。
                  </div>
                )}
                {/* 岗位需求到位对照看板 */}
                {detail.demands && detail.demands.length > 0 && (
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-3 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-semibold text-slate-800">
                        {user.role !== 'engineer' &&
                        (user.role !== 'pm' || Number(detail.project.pm_user_id) === Number(user.id))
                          ? '岗位需求到位与成本对照看板'
                          : '岗位需求到位看板'}
                      </span>
                      {detail.staffingSummary && (
                        <div className="flex flex-wrap items-center gap-3 text-[11px]">
                          <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700 tabular-nums">
                            编制到位：{detail.staffingSummary.filled_headcount} /{' '}
                            {detail.staffingSummary.total_demand_headcount} 人
                            {detail.staffingSummary.unplanned_headcount > 0 &&
                              `（+计划外 ${detail.staffingSummary.unplanned_headcount} 人）`}
                          </span>
                          {canSeeProjectFinancials(detail.project) &&
                            detail.staffingSummary.budget_labor_cost !== undefined && (
                              <>
                                <span className="text-slate-600 tabular-nums">
                                  立项预算：
                                  <strong className="text-slate-900">
                                    {fmtMoney(detail.staffingSummary.budget_labor_cost)}
                                  </strong>
                                </span>
                                <span className="text-slate-600 tabular-nums">
                                  最新预估：
                                  <strong className="text-indigo-700">
                                    {fmtMoney(detail.staffingSummary.projected_labor_cost)}
                                  </strong>
                                </span>
                                <span
                                  className={`px-2 py-0.5 rounded font-semibold tabular-nums ${
                                    Number(detail.staffingSummary.labor_cost_diff) > 0
                                      ? 'bg-rose-50 text-rose-700 border border-rose-200'
                                      : Number(detail.staffingSummary.labor_cost_diff) < 0
                                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                      : 'bg-slate-100 text-slate-600'
                                  }`}
                                >
                                  {Number(detail.staffingSummary.labor_cost_diff) > 0
                                    ? `预计超支 +${fmtMoney(detail.staffingSummary.labor_cost_diff)}`
                                    : Number(detail.staffingSummary.labor_cost_diff) < 0
                                    ? `预计节省 ${fmtMoney(Math.abs(Number(detail.staffingSummary.labor_cost_diff)))}`
                                    : '与预算持平'}
                                </span>
                              </>
                            )}
                        </div>
                      )}
                    </div>
                    <div className="overflow-x-auto bg-white rounded-lg border border-slate-200">
                      <table className="w-full min-w-[520px] text-[11px] text-left">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                          <tr>
                            <th className="px-2.5 py-1.5">需求岗位 / 职级</th>
                            <th className="px-2.5 py-1.5">已配 / 需配</th>
                            <th className="px-2.5 py-1.5 text-right">人均工时</th>
                            {canSeeProjectFinancials(detail.project) && (
                              <>
                                <th className="px-2.5 py-1.5 text-right">预算成本</th>
                                <th className="px-2.5 py-1.5 text-right">预估成本</th>
                                <th className="px-2.5 py-1.5 text-right">成本差异</th>
                              </>
                            )}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {detail.demands.map((d: any) => {
                            const assigned = Number(d.assigned_count || 0);
                            const reqHc = Number(d.demand_headcount || 1);
                            const diff = Number(d.cost_diff || 0);
                            return (
                              <tr key={d.id}>
                                <td className="px-2.5 py-1.5 font-medium text-slate-800">
                                  {d.job_role} · {d.exp_level}
                                </td>
                                <td className="px-2.5 py-1.5 tabular-nums">
                                  <span
                                    className={`px-1.5 py-0.5 rounded font-medium ${
                                      assigned === reqHc
                                        ? 'bg-emerald-50 text-emerald-700'
                                        : assigned > reqHc
                                        ? 'bg-amber-50 text-amber-700'
                                        : 'bg-slate-100 text-slate-700'
                                    }`}
                                  >
                                    {assigned} / {reqHc} 人
                                  </span>
                                </td>
                                <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-600">
                                  {d.per_person_hours ?? d.demand_hours} h
                                </td>
                                {canSeeProjectFinancials(detail.project) && (
                                  <>
                                    <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-600">
                                      {fmtMoney(d.budget_cost || 0)}
                                    </td>
                                    <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-slate-900">
                                      {fmtMoney(d.projected_cost || 0)}
                                    </td>
                                    <td
                                      className={`px-2.5 py-1.5 text-right tabular-nums font-semibold ${
                                        diff > 0
                                          ? 'text-rose-600'
                                          : diff < 0
                                          ? 'text-emerald-600'
                                          : 'text-slate-500'
                                      }`}
                                    >
                                      {diff > 0
                                        ? `+${fmtMoney(diff)}`
                                        : diff < 0
                                        ? fmtMoney(diff)
                                        : '¥0'}
                                    </td>
                                  </>
                                )}
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {canMutateProject(detail.project) && (
                  <div className="space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs">
                        <button
                          type="button"
                          onClick={() => {
                            setMemberAddMode('single');
                            setBatchResult(null);
                          }}
                          className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer ${
                            memberAddMode === 'single'
                              ? 'bg-white text-indigo-700 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          单人选人入组
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setMemberAddMode('batch');
                            setBatchResult(null);
                          }}
                          className={`px-3 py-1.5 rounded-md font-medium transition-colors cursor-pointer inline-flex items-center gap-1 ${
                            memberAddMode === 'batch'
                              ? 'bg-white text-indigo-700 shadow-xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          <Users className="w-3.5 h-3.5" />
                          企微树批量拉人
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setMemberImportResult(null);
                          setMemberImportCsvText('');
                          setMemberImportFileName('');
                          setShowMemberImportModal(true);
                        }}
                        className="px-3 py-1.5 rounded-lg border border-emerald-300 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-medium inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Upload className="w-3.5 h-3.5" />
                        CSV 批量导入成员
                      </button>
                    </div>

                    {memberAddMode === 'single' ? (
                      <form
                        onSubmit={handleAddMember}
                        className="bg-slate-50 p-4 rounded-xl border border-slate-200 grid grid-cols-1 sm:grid-cols-6 gap-2.5 text-xs"
                      >
                    <EngineerTreePicker
                      required
                      className="sm:col-span-2"
                      engineers={engineers}
                      departments={orgTree.departments}
                      engineerDeptMap={orgTree.engineerDeptMap}
                      value={memberForm.engineerId}
                      onChange={(nextId, eng) => {
                        const autoSlot = findBestDemandSlotForEngineer(eng, detail.demands || []);
                        setMemberForm((prev) => ({
                          ...prev,
                          engineerId: nextId,
                          assignedJobRole: eng ? eng.job_role : prev.assignedJobRole,
                          demandId: autoSlot,
                        }));
                      }}
                      placeholder="按部门树或姓名/工号选人"
                      projectBusiness={detail.project.customer_business}
                      existingMemberIds={(detail.members || [])
                        .filter((m: any) => m.member_status === '在组')
                        .map((m: any) => Number(m.engineer_id))}
                      preferredJobRole={
                        (detail.demands || []).find((d: any) => String(d.id) === String(memberForm.demandId))
                          ?.job_role || ''
                      }
                      onRefreshOrgTree={refreshOrgTree}
                      refreshingOrg={refreshingOrg}
                      orgSource={orgTree.source}
                      showRate={user.role !== 'engineer'}
                      rateFormatter={formatEngStdRate}
                    />
                    <select
                      value={memberForm.demandId}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, demandId: e.target.value })
                      }
                      className="sm:col-span-2 px-2.5 py-2 border border-slate-300 rounded-lg bg-white max-w-full truncate"
                    >
                      <option value="">计划外/超编（不绑定槽位）</option>
                      {(detail.demands || []).map((d: any) => (
                        <option key={d.id} value={d.id}>
                          槽位：{d.job_role}·{d.exp_level}（已配 {d.assigned_count || 0}/{d.demand_headcount}人，人均{d.per_person_hours ?? d.demand_hours}h）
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
                    {(!memberForm.demandId || isSelectedSlotOverQuota) && (
                      <div className="sm:col-span-2 flex items-center gap-2">
                        <label className="text-slate-600 whitespace-nowrap">预估工时(h):</label>
                        <input
                          type="number"
                          min={0}
                          step="1"
                          value={memberForm.estimatedHours}
                          onChange={(e) =>
                            setMemberForm({ ...memberForm, estimatedHours: e.target.value })
                          }
                          placeholder="计划外预估工时"
                          className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                        />
                      </div>
                    )}
                    <input
                      required
                      value={memberForm.changeReason}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, changeReason: e.target.value })
                      }
                      placeholder="入组原因（必填）"
                      className={`${
                        !memberForm.demandId || isSelectedSlotOverQuota
                          ? 'sm:col-span-4'
                          : 'sm:col-span-3'
                      } px-2.5 py-2 border border-slate-300 rounded-lg bg-white`}
                    />
                    <input
                      value={memberForm.notes}
                      onChange={(e) =>
                        setMemberForm({ ...memberForm, notes: e.target.value })
                      }
                      placeholder="成员备注（选填）"
                      className={`${
                        !memberForm.demandId || isSelectedSlotOverQuota
                          ? 'sm:col-span-4'
                          : 'sm:col-span-1'
                      } px-2.5 py-2 border border-slate-300 rounded-lg bg-white`}
                    />
                    <button
                      type="submit"
                      disabled={submitting}
                      className="sm:col-span-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                    >
                      {submitting ? '添加中...' : '+ 加入项目组'}
                    </button>

                    {memberPreview && (
                      <div
                        className={`sm:col-span-6 flex flex-wrap items-center justify-between gap-2 px-3 py-2 rounded-lg border text-xs ${
                          memberPreview.tone === 'emerald'
                            ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            : memberPreview.tone === 'sky'
                            ? 'bg-sky-50 border-sky-200 text-sky-800'
                            : 'bg-amber-50 border-amber-200 text-amber-800'
                        }`}
                      >
                        <div className="flex items-center gap-2">
                          <span className="px-2 py-0.5 rounded font-semibold bg-white/80 border border-current/20">
                            {memberPreview.badge}
                          </span>
                          <span>{memberPreview.detail}</span>
                        </div>
                        {user.role !== 'engineer' && (
                          <span className="font-semibold tabular-nums">
                            {memberPreview.isUnplanned
                              ? `计划外新增成本 +${fmtMoney(memberPreview.costDiff)}`
                              : memberPreview.costDiff > 0
                              ? `预计超预算 +${fmtMoney(memberPreview.costDiff)}`
                              : memberPreview.costDiff < 0
                              ? `预计节省 ${fmtMoney(Math.abs(memberPreview.costDiff))}`
                              : '与标准单价一致（差异 ¥0）'}
                          </span>
                        )}
                      </div>
                    )}
                      </form>
                    ) : (
                      <form
                        onSubmit={handleBatchAddMembers}
                        className="bg-slate-50 p-4 rounded-xl border border-slate-200 space-y-3 text-xs"
                      >
                        <div className="grid grid-cols-1 sm:grid-cols-6 gap-2.5">
                          <EngineerTreePicker
                            multiple
                            required
                            className="sm:col-span-4"
                            engineers={engineers}
                            departments={orgTree.departments}
                            engineerDeptMap={orgTree.engineerDeptMap}
                            selectedIds={batchMemberIds}
                            onChangeMultiple={(ids) => setBatchMemberIds(ids)}
                            placeholder="点击按企微部门树或姓名/工号多选勾选工程师..."
                            projectBusiness={detail.project.customer_business}
                            existingMemberIds={(detail.members || [])
                              .filter((m: any) => m.member_status === '在组')
                              .map((m: any) => Number(m.engineer_id))}
                            onRefreshOrgTree={refreshOrgTree}
                            refreshingOrg={refreshingOrg}
                            orgSource={orgTree.source}
                            showRate={user.role !== 'engineer'}
                            rateFormatter={formatEngStdRate}
                          />
                          <select
                            value={batchMemberRole}
                            onChange={(e) => setBatchMemberRole(e.target.value)}
                            className="sm:col-span-2 px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                          >
                            {MEMBER_ROLES.map((r) => (
                              <option key={r} value={r}>
                                默认角色：{r}
                              </option>
                            ))}
                          </select>
                          <input
                            required
                            value={batchChangeReason}
                            onChange={(e) => setBatchChangeReason(e.target.value)}
                            placeholder="统一入组原因（必填，如：项目启动批量配员）"
                            className="sm:col-span-3 px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                          />
                          <input
                            value={batchNotes}
                            onChange={(e) => setBatchNotes(e.target.value)}
                            placeholder="统一备注（选填）"
                            className="sm:col-span-1 px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                          />
                          <button
                            type="submit"
                            disabled={submitting || batchMemberIds.length === 0}
                            className="sm:col-span-2 px-3 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer whitespace-nowrap"
                          >
                            {submitting ? '提交中...' : `批量入组 (${batchMemberIds.length})`}
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-600">
                          <label className="inline-flex items-center gap-1.5 cursor-pointer">
                            <input
                              type="checkbox"
                              checked={batchAutoMatch}
                              onChange={(e) => setBatchAutoMatch(e.target.checked)}
                              className="rounded border-slate-300 text-indigo-600"
                            />
                            <span>按各工程师档案主岗位/职级自动匹配未满需求槽位（承担岗位默认取档案主岗位）</span>
                          </label>
                          <span className="text-amber-700">
                            跨业务 Core 未审批时将被自动跳过并在下方提示
                          </span>
                        </div>

                        {batchResult && (
                          <div
                            className={`p-3 rounded-lg border text-[11px] space-y-1 ${
                              Number(batchResult.failedCount || 0) > 0
                                ? 'bg-amber-50 border-amber-200 text-amber-900'
                                : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                            }`}
                          >
                            <div className="font-semibold">
                              本次批量处理完成：成功入组 {batchResult.addedCount} 人，跳过{' '}
                              {batchResult.failedCount} 人
                            </div>
                            {Array.isArray(batchResult.failed) && batchResult.failed.length > 0 && (
                              <div className="space-y-0.5 text-rose-700">
                                {batchResult.failed.map((f: any, idx: number) => (
                                  <div key={idx}>
                                    • {f.engineerName || f.engineerCode || `#${f.engineerId}`}：{f.reason}
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </form>
                    )}
                  </div>
                )}

                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-2.5 py-2 whitespace-nowrap">成员</th>
                        <th className="px-2.5 py-2 whitespace-nowrap">资源类型</th>
                        <th className="px-2.5 py-2 whitespace-nowrap">角色 / 岗位</th>
                        <th className="px-2.5 py-2 whitespace-nowrap">槽位匹配</th>
                        {canSeeProjectFinancials(detail.project) && <th className="px-2.5 py-2 text-right whitespace-nowrap">预估成本差</th>}
                        <th className="px-2.5 py-2 whitespace-nowrap">加入日期 / 状态</th>
                        <th className="px-2.5 py-2">变更留痕</th>
                        {canMutateProject(detail.project) && <th className="px-2.5 py-2 text-right whitespace-nowrap">操作</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detail.members.map((m: any) => {
                        const ms = m.match_status || '';
                        const msBadge =
                          ms === '完全匹配'
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                            : ms === '低配'
                            ? 'bg-sky-50 text-sky-700 border-sky-200'
                            : ms === '已退出'
                            ? 'bg-slate-100 text-slate-500 border-slate-200'
                            : 'bg-amber-50 text-amber-700 border-amber-200';
                        const diff = Number(m.cost_diff || 0);
                        return (
                          <tr key={m.id}>
                            <td className="px-2.5 py-2 font-medium text-slate-900 whitespace-nowrap">
                              {m.engineer_name}
                            </td>
                            <td className="px-2.5 py-2 whitespace-nowrap">
                              {m.resource_type === 'CORE'
                                ? `Core (${m.home_business})`
                                : '浮动资源'}
                            </td>
                            <td className="px-2.5 py-2">
                              {m.member_role} · {m.assigned_job_role} ({m.exp_level})
                            </td>
                            <td className="px-2.5 py-2">
                              <span className={`inline-block whitespace-nowrap px-1.5 py-0.5 rounded border text-[11px] font-medium ${msBadge}`}>
                                {ms || '-'}
                              </span>
                              {m.match_detail && (
                                <div className="text-[11px] text-slate-500 mt-0.5">{m.match_detail}</div>
                              )}
                            </td>
                            {canSeeProjectFinancials(detail.project) && (
                              <td className="px-2.5 py-2 text-right tabular-nums whitespace-nowrap">
                                {m.member_status !== '在组' ? (
                                  <span className="text-slate-400">-</span>
                                ) : (
                                  <span
                                    className={`font-medium ${
                                      diff > 0
                                        ? 'text-rose-600'
                                        : diff < 0
                                        ? 'text-emerald-600'
                                        : 'text-slate-600'
                                    }`}
                                  >
                                    {diff > 0 ? `+${fmtMoney(diff)}` : diff < 0 ? fmtMoney(diff) : '¥0'}
                                  </span>
                                )}
                              </td>
                            )}
                            <td className="px-2.5 py-2 whitespace-nowrap">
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
                            <td className="px-2.5 py-2 text-slate-500 max-w-[140px] truncate" title={m.change_reason}>
                              {m.change_reason}
                            </td>
                            {canMutateProject(detail.project) && (
                              <td className="px-2.5 py-2 text-right space-x-2 whitespace-nowrap">
                                {m.member_status === '在组' ? (
                                  <>
                                    <button
                                      onClick={() => {
                                        setEditMemberTarget(m);
                                        setEditMemberForm({
                                          memberRole: m.member_role,
                                          assignedJobRole: m.assigned_job_role,
                                          demandId: m.demand_id ? String(m.demand_id) : '',
                                          estimatedHours:
                                            m.estimated_hours !== null && m.estimated_hours !== undefined
                                              ? String(m.estimated_hours)
                                              : '',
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
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const targetProjectId = detail.project.id;
                                      setDialogConfig({
                                        title: `恢复成员入组 · ${m.engineer_name}`,
                                        description: '将原记录恢复为「在组」状态（跨业务 Core 需有有效借用审批）。',
                                        confirmText: '确认恢复入组',
                                        tone: 'emerald',
                                        fields: [
                                          {
                                            key: 'reason',
                                            label: '恢复入组原因（留痕必填）',
                                            type: 'text',
                                            required: true,
                                            defaultValue: '项目阶段需求恢复入组',
                                          },
                                        ],
                                        onConfirm: async (vals) => {
                                          await apiFetch(`/api/projects/${targetProjectId}/members/${m.id}`, {
                                            method: 'PATCH',
                                            body: JSON.stringify({
                                              memberStatus: '在组',
                                              changeReason: vals.reason,
                                            }),
                                          });
                                          await openDetail(targetProjectId);
                                          await refreshListsQuietly();
                                          setToast({ type: 'ok', text: `${m.engineer_name} 已恢复入组` });
                                        },
                                      });
                                    }}
                                    className="text-emerald-600 hover:underline cursor-pointer"
                                  >
                                    恢复入组
                                  </button>
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Tab 2: 阶段流转管控（支持本项目自定义增删改排序 + 节点工时/成本占比对比） */}
            {detailTab === 'stages' && (
              <div className="space-y-4">
                {canMutateProject(detail.project) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 px-3 py-2 rounded-xl border border-slate-200 text-xs">
                    <span className="text-slate-600">
                      按各阶段节点工时与成本占比自动分摊项目需求预算，并与派工/报工实时对照。
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        if (!showEditStageAlloc) {
                          setEditStageAllocs(
                            (detail.stages || []).map((st: any) => ({
                              stageId: st.id,
                              stageName: st.stage_name,
                              plannedHours: Number(st.planned_hours || 0),
                              plannedCost: Number(st.planned_cost || 0),
                            }))
                          );
                        }
                        setShowEditStageAlloc((v) => !v);
                      }}
                      className="px-2.5 py-1 bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-lg font-medium cursor-pointer"
                    >
                      {showEditStageAlloc ? '收起预算设置' : '调整阶段预计工时/成本'}
                    </button>
                  </div>
                )}

                {showEditStageAlloc && canMutateProject(detail.project) && (
                  <div className="bg-indigo-50/40 border border-indigo-200 rounded-xl p-3 space-y-2 text-xs">
                    {(() => {
                      const sumH = Math.round(
                        editStageAllocs.reduce((s, a) => s + Number(a.plannedHours || 0), 0) * 10
                      ) / 10;
                      const sumC = Math.round(
                        editStageAllocs.reduce((s, a) => s + Number(a.plannedCost || 0), 0)
                      );
                      return (
                        <>
                          <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
                            <table className="w-full min-w-[540px] text-xs text-left">
                              <thead className="bg-slate-50 text-slate-600 border-b border-slate-200">
                                <tr>
                                  <th className="px-2.5 py-1.5">阶段节点</th>
                                  <th className="px-2 py-1.5 w-28">预计工时 (h)</th>
                                  <th className="px-2.5 py-1.5 text-right">工时占比</th>
                                  <th className="px-2 py-1.5 w-32">预计成本 (元)</th>
                                  <th className="px-2.5 py-1.5 text-right">成本占比</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {editStageAllocs.map((a, idx) => {
                                  const hr = sumH > 0 ? Math.round((Number(a.plannedHours || 0) / sumH) * 1000) / 10 : 0;
                                  const cr = sumC > 0 ? Math.round((Number(a.plannedCost || 0) / sumC) * 1000) / 10 : 0;
                                  const stRow = (detail.stages || []).find((st: any) => st.id === a.stageId || st.stage_name === a.stageName);
                                  const isCompleted = stRow?.stage_status === '已完成';
                                  return (
                                    <tr key={a.stageName} className={isCompleted ? 'bg-slate-50/70' : ''}>
                                      <td className="px-2.5 py-1.5 font-medium text-slate-800">
                                        {idx + 1}. {a.stageName}
                                        {isCompleted && (
                                          <span className="ml-1.5 text-[10px] px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-700 font-normal">
                                            已完成锁定
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-2 py-1">
                                        <input
                                          type="number"
                                          min={0}
                                          step="1"
                                          disabled={isCompleted}
                                          value={a.plannedHours}
                                          onChange={(e) => {
                                            const val = Math.max(0, Number(e.target.value || 0));
                                            setEditStageAllocs((prev) =>
                                              prev.map((r, i) => (i === idx ? { ...r, plannedHours: val } : r))
                                            );
                                          }}
                                          className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums disabled:bg-slate-100 disabled:text-slate-400"
                                        />
                                      </td>
                                      <td className="px-2.5 py-1.5 text-right tabular-nums text-slate-600">
                                        {hr.toFixed(1)}%
                                      </td>
                                      <td className="px-2 py-1">
                                        <input
                                          type="number"
                                          min={0}
                                          step="100"
                                          disabled={isCompleted}
                                          value={a.plannedCost}
                                          onChange={(e) => {
                                            const val = Math.max(0, Number(e.target.value || 0));
                                            setEditStageAllocs((prev) =>
                                              prev.map((r, i) => (i === idx ? { ...r, plannedCost: val } : r))
                                            );
                                          }}
                                          className="w-full px-2 py-1 border border-slate-300 rounded tabular-nums disabled:bg-slate-100 disabled:text-slate-400"
                                        />
                                      </td>
                                      <td className="px-2.5 py-1.5 text-right tabular-nums font-medium text-indigo-700">
                                        {cr.toFixed(1)}%
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                            <span className="text-[11px] text-slate-600 tabular-nums">
                              预计工时合计：<strong>{sumH} h</strong> · 预计成本合计：<strong>{fmtMoney(sumC)}</strong>
                            </span>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={async () => {
                                  if (submitting) return;
                                  setSubmitting(true);
                                  try {
                                    await apiFetch(
                                      `/api/projects/${detail.project.id}/stages/allocations`,
                                      {
                                        method: 'PATCH',
                                        body: JSON.stringify({ unlockAllStages: true }),
                                      }
                                    );
                                    setShowEditStageAlloc(false);
                                    await openDetail(detail.project.id);
                                    setToast({ type: 'ok', text: '已解锁未完成阶段并按比例自动重算' });
                                  } catch (err: any) {
                                    setToast({ type: 'err', text: err?.message || '解锁重算失败' });
                                  } finally {
                                    setSubmitting(false);
                                  }
                                }}
                                className="px-3 py-1.5 bg-white hover:bg-slate-50 disabled:opacity-60 border border-slate-300 text-slate-700 rounded-lg font-medium cursor-pointer"
                              >
                                解锁并按比例自动重算
                              </button>
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={async () => {
                                  if (submitting) return;
                                  setSubmitting(true);
                                  try {
                                    await apiFetch(
                                      `/api/projects/${detail.project.id}/stages/allocations`,
                                      {
                                        method: 'PATCH',
                                        body: JSON.stringify({ allocations: editStageAllocs }),
                                      }
                                    );
                                    setShowEditStageAlloc(false);
                                    await openDetail(detail.project.id);
                                    setToast({ type: 'ok', text: '阶段预计工时与成本已保存，占比已自动重算' });
                                  } catch (err: any) {
                                    setToast({ type: 'err', text: err?.message || '保存失败' });
                                  } finally {
                                    setSubmitting(false);
                                  }
                                }}
                                className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-lg font-medium cursor-pointer"
                              >
                                保存并重算占比
                              </button>
                            </div>
                          </div>
                        </>
                      );
                    })()}
                  </div>
                )}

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
                        <div className="font-semibold text-slate-900 flex flex-wrap items-center gap-2">
                          <span>
                            {s.stage_order}. {s.stage_name}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-white border border-slate-200 font-normal">
                            {s.stage_status}
                          </span>
                          {Number(s.hours_ratio || 0) > 0 && (
                            <span className="px-2 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 font-normal text-[11px]">
                              工时 {s.hours_ratio}%
                              {user.role !== 'engineer' && s.cost_ratio !== undefined
                                ? ` / 成本 ${s.cost_ratio}%`
                                : ''}
                            </span>
                          )}
                        </div>
                        <div className="text-slate-500 mt-1 tabular-nums">
                          计划工时 {s.planned_hours}h · 已派工 {s.dispatched_hours}h · 已报工{' '}
                          {s.reported_hours}h
                          {s.entered_at && ` · 进入日：${s.entered_at}`}
                        </div>
                        <div className="text-slate-500 mt-0.5 tabular-nums text-[11px] flex flex-wrap items-center gap-2">
                          <span>
                            排期窗口：{s.plan_start_date && s.plan_end_date ? `${s.plan_start_date} ~ ${s.plan_end_date}` : '自动按启动日~D3顺排'}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600">
                            曲线：{s.distribution_curve || '均布'}
                          </span>
                          {s.manual_weekly_overrides && s.manual_weekly_overrides !== '{}' && (
                            <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-medium">
                              含手工周覆盖
                            </span>
                          )}
                          {s.stage_status === '已完成' ? (
                            <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 text-[10px]">
                              已完成锁定
                            </span>
                          ) : (
                            canEditProject(detail.project) &&
                            !['暂停', '已验收', '已终止', '归档'].includes(detail.project.status) && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (stageScheduleEditId === s.id) {
                                    setStageScheduleEditId(null);
                                  } else {
                                    setStageScheduleEditId(s.id);
                                    setStageScheduleForm({
                                      planStartDate: s.plan_start_date || '',
                                      planEndDate: s.plan_end_date || '',
                                      distributionCurve: s.distribution_curve || '均布',
                                      manualOverridesText: s.manual_weekly_overrides || '{}',
                                    });
                                  }
                                }}
                                className="text-indigo-600 hover:underline cursor-pointer"
                              >
                                {stageScheduleEditId === s.id ? '收起排期' : '设置排期/曲线'}
                              </button>
                            )
                          )}
                        </div>
                        {stageScheduleEditId === s.id && (
                          <div className="mt-2 p-2.5 rounded-lg bg-slate-50 border border-slate-200 space-y-2">
                            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                              <div>
                                <label className="block text-[11px] text-slate-600 mb-0.5">计划开始日</label>
                                <input
                                  type="date"
                                  min={detail.project.plan_start_date || undefined}
                                  max={detail.project.plan_d3_date || undefined}
                                  value={stageScheduleForm.planStartDate}
                                  onChange={(e) =>
                                    setStageScheduleForm({ ...stageScheduleForm, planStartDate: e.target.value })
                                  }
                                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] text-slate-600 mb-0.5">计划结束日</label>
                                <input
                                  type="date"
                                  max={detail.project.plan_d3_date || undefined}
                                  value={stageScheduleForm.planEndDate}
                                  onChange={(e) =>
                                    setStageScheduleForm({ ...stageScheduleForm, planEndDate: e.target.value })
                                  }
                                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white"
                                />
                              </div>
                              <div>
                                <label className="block text-[11px] text-slate-600 mb-0.5">摊分权重曲线</label>
                                <select
                                  value={stageScheduleForm.distributionCurve}
                                  onChange={(e) =>
                                    setStageScheduleForm({ ...stageScheduleForm, distributionCurve: e.target.value })
                                  }
                                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white"
                                >
                                  {STAGE_DISTRIBUTION_CURVES.map((c) => (
                                    <option key={c} value={c}>{c}</option>
                                  ))}
                                </select>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-end justify-between gap-2">
                              <div className="flex-1 min-w-[220px]">
                                <label className="block text-[10px] text-slate-500 mb-0.5">
                                  手工周工时覆盖 JSON（格式：{'{"2026-W51": 24}'}）
                                </label>
                                <input
                                  value={stageScheduleForm.manualOverridesText}
                                  onChange={(e) =>
                                    setStageScheduleForm({ ...stageScheduleForm, manualOverridesText: e.target.value })
                                  }
                                  placeholder='如 {"2026-W51": 24}'
                                  className="w-full px-2 py-1 border border-slate-300 rounded bg-white font-mono text-[11px]"
                                />
                              </div>
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={async () => {
                                  if (submitting) return;
                                  setSubmitting(true);
                                  try {
                                    const parsedOv = JSON.parse(stageScheduleForm.manualOverridesText || '{}');
                                    await apiFetch(
                                      `/api/projects/${detail.project.id}/stages/${s.id}/schedule`,
                                      {
                                        method: 'PATCH',
                                        body: JSON.stringify({
                                          planStartDate: stageScheduleForm.planStartDate,
                                          planEndDate: stageScheduleForm.planEndDate,
                                          distributionCurve: stageScheduleForm.distributionCurve,
                                          manualWeeklyOverrides: parsedOv,
                                        }),
                                      }
                                    );
                                    setStageScheduleEditId(null);
                                    await openDetail(detail.project.id);
                                    await refreshListsQuietly();
                                    setToast({ type: 'ok', text: '阶段排期与摊分曲线已保存' });
                                  } catch (err: any) {
                                    setToast({ type: 'err', text: err?.message || '排期格式或 JSON 无效' });
                                  } finally {
                                    setSubmitting(false);
                                  }
                                }}
                                className="px-2.5 py-1 bg-indigo-600 disabled:opacity-60 text-white rounded text-[11px] font-medium cursor-pointer whitespace-nowrap"
                              >
                                {submitting ? '保存中...' : '保存排期'}
                              </button>
                            </div>
                          </div>
                        )}
                        {user.role !== 'engineer' && s.planned_cost !== undefined && (
                          <div className="text-slate-600 mt-0.5 tabular-nums text-[11px]">
                            阶段预算 {fmtMoney(s.planned_cost)} · 已派工成本{' '}
                            {fmtMoney(s.dispatched_cost || 0)} · 已报工成本{' '}
                            {fmtMoney(s.reported_cost || 0)}
                            {Number(s.planned_cost || 0) > 0 && (
                              <span
                                className={`ml-2 font-medium ${
                                  Number(s.cost_variance || 0) > 0
                                    ? 'text-rose-600'
                                    : 'text-emerald-700'
                                }`}
                              >
                                {Number(s.cost_variance || 0) > 0
                                  ? `（超支 +${fmtMoney(s.cost_variance)}）`
                                  : `（结余 ${fmtMoney(Math.abs(Number(s.cost_variance || 0)))}）`}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                      {canMutateProject(detail.project) && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            disabled={idx === 0 || submitting}
                            onClick={async () => {
                              if (submitting) return;
                              setSubmitting(true);
                              try {
                                const ids = detail.stages.map((x: any) => x.id);
                                [ids[idx - 1], ids[idx]] = [ids[idx], ids[idx - 1]];
                                await apiFetch(`/api/projects/${detail.project.id}/stages/reorder`, {
                                  method: 'PUT',
                                  body: JSON.stringify({ stageIds: ids }),
                                });
                                await openDetail(detail.project.id);
                              } catch (err: any) {
                                setToast({ type: 'err', text: err?.message || '调整阶段顺序失败' });
                              } finally {
                                setSubmitting(false);
                              }
                            }}
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded text-[11px] cursor-pointer"
                          >
                            上移
                          </button>
                          <button
                            type="button"
                            disabled={idx === detail.stages.length - 1 || submitting}
                            onClick={async () => {
                              if (submitting) return;
                              setSubmitting(true);
                              try {
                                const ids = detail.stages.map((x: any) => x.id);
                                [ids[idx], ids[idx + 1]] = [ids[idx + 1], ids[idx]];
                                await apiFetch(`/api/projects/${detail.project.id}/stages/reorder`, {
                                  method: 'PUT',
                                  body: JSON.stringify({ stageIds: ids }),
                                });
                                await openDetail(detail.project.id);
                              } catch (err: any) {
                                setToast({ type: 'err', text: err?.message || '调整阶段顺序失败' });
                              } finally {
                                setSubmitting(false);
                              }
                            }}
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 rounded text-[11px] cursor-pointer"
                          >
                            下移
                          </button>
                          {s.stage_status !== '已完成' && (
                            <button
                              type="button"
                              disabled={submitting}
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
                                    await apiFetch(
                                      `/api/projects/${projId}/stages/${s.id}`,
                                      {
                                        method: 'PATCH',
                                        body: JSON.stringify({ stageName: nextName }),
                                      }
                                    );
                                    await openDetail(projId);
                                    await refreshListsQuietly();
                                  },
                                });
                              }}
                              className="px-2 py-1 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 text-slate-700 rounded text-[11px] cursor-pointer"
                            >
                              重命名
                            </button>
                          )}
                          {s.stage_name !== detail.project.current_stage && (
                            <>
                              {s.stage_status !== '已完成' && (
                                <button
                                  type="button"
                                  disabled={submitting}
                                  onClick={() => {
                                    const projId = detail.project.id;
                                    setDialogConfig({
                                      title: `删除阶段「${s.stage_name}」`,
                                      description: '确认删除该阶段？已有需求、派工或报工关联的阶段将自动拦截。',
                                      confirmText: '确认删除',
                                      tone: 'rose',
                                      onConfirm: async () => {
                                        await apiFetch(
                                          `/api/projects/${projId}/stages/${s.id}`,
                                          { method: 'DELETE' }
                                        );
                                        await openDetail(projId);
                                        await refreshListsQuietly();
                                        setToast({ type: 'ok', text: `已删除阶段「${s.stage_name}」` });
                                      },
                                    });
                                  }}
                                  className="px-2 py-1 bg-rose-50 hover:bg-rose-100 disabled:opacity-40 text-rose-700 rounded text-[11px] cursor-pointer"
                                >
                                  删除
                                </button>
                              )}
                              {(() => {
                                const isBlockedForPresales =
                                  Number(detail.project.is_presales || 0) === 1 &&
                                  (s.stage_name.includes('归档') ||
                                    s.stage_name.includes('结项') ||
                                    s.stage_name.includes('验收') ||
                                    s.stage_name.includes('维保'));
                                const isCompletedStage = s.stage_status === '已完成';
                                return (
                                  <button
                                    disabled={isBlockedForPresales || isCompletedStage || submitting}
                                    title={
                                      isCompletedStage
                                        ? '已完成阶段不可逆向流转'
                                        : isBlockedForPresales
                                        ? '售前项目请先转为正式项目'
                                        : undefined
                                    }
                                    onClick={() => handleTransitionStage(s.stage_name)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-indigo-600 hover:text-white disabled:opacity-40 disabled:hover:bg-white disabled:hover:text-indigo-700 disabled:cursor-not-allowed border border-indigo-300 text-indigo-700 rounded-lg cursor-pointer transition-colors"
                                  >
                                    <ArrowRightCircle className="w-3.5 h-3.5" />
                                    流转至此阶段
                                  </button>
                                );
                              })()}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>

                {canMutateProject(detail.project) && (
                  <form
                    onSubmit={async (e) => {
                      e.preventDefault();
                      if (!newStageForm.stageName.trim() || submitting) return;
                      setSubmitting(true);
                      try {
                        await apiFetch(`/api/projects/${detail.project.id}/stages`, {
                          method: 'POST',
                          body: JSON.stringify(newStageForm),
                        });
                        setNewStageForm({ stageName: '', plannedHours: 0 });
                        await openDetail(detail.project.id);
                        await refreshListsQuietly();
                        setToast({ type: 'ok', text: '已新增自定义阶段' });
                      } catch (err: any) {
                        setToast({ type: 'err', text: err?.message || '新增阶段失败' });
                      } finally {
                        setSubmitting(false);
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
                      disabled={submitting}
                      className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer whitespace-nowrap"
                    >
                      {submitting ? '提交中...' : '+ 新增阶段'}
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

            {/* Tab 3: 岗位等级需求（项目级扁平配置 + 成本估算） */}
            {detailTab === 'demands' && (
              <div className="space-y-4">
                {canMutateProject(detail.project) && (
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-indigo-50 p-3 rounded-xl border border-indigo-200 text-xs">
                    <span className="text-indigo-900">
                      参考基线：{detail.project.template_category}（仅作基线参考，支持随时增删）
                    </span>
                    {allTemplates.some((t: any) => t.template_category === detail.project.template_category) && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleApplyTemplate}
                        className="inline-flex items-center gap-1 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        {(detail.demands || []).length > 0 ? '覆盖套用标准模板' : '一键套用标准模板明细'}
                      </button>
                    )}
                  </div>
                )}

                {canMutateProject(detail.project) && (
                  <form
                    onSubmit={handleAddDemand}
                    className="grid grid-cols-2 sm:grid-cols-6 gap-2.5 bg-slate-50 p-3 rounded-xl border border-slate-200 text-xs items-end"
                  >
                    <div>
                      <label className="block text-[10px] text-slate-500 mb-1">所属阶段</label>
                      <select
                        value={demandForm.stageName}
                        onChange={(e) => setDemandForm({ ...demandForm, stageName: e.target.value })}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                      >
                        <option value="全周期">全周期</option>
                        {(detail.stages || [])
                          .filter((st: any) => st.stage_status !== '已完成')
                          .map((st: any) => (
                            <option key={st.id} value={st.stage_name}>
                              {st.stage_name}
                            </option>
                          ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] text-slate-500 mb-1">岗位 *</label>
                      <select
                        value={demandForm.jobRole}
                        onChange={(e) => setDemandForm({ ...demandForm, jobRole: e.target.value })}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                      >
                        {JOB_ROLES.map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] text-slate-500 mb-1">职级 *</label>
                      <select
                        value={demandForm.expLevel}
                        onChange={(e) => setDemandForm({ ...demandForm, expLevel: e.target.value })}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                      >
                        {EXP_LEVELS.map((l) => (
                          <option key={l} value={l}>{l}</option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] text-slate-500 mb-1">人数 *</label>
                      <input
                        type="number"
                        min={1}
                        step={1}
                        value={demandForm.demandHeadcount}
                        onChange={(e) =>
                          setDemandForm({
                            ...demandForm,
                            demandHeadcount: Math.max(1, Math.round(Number(e.target.value || 1))),
                          })
                        }
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] text-slate-500 mb-1">人均工时 (h) *</label>
                      <input
                        type="number"
                        min={0}
                        step="0.5"
                        value={demandForm.perPersonHours}
                        onChange={(e) =>
                          setDemandForm({
                            ...demandForm,
                            perPersonHours: Math.max(0, Number(e.target.value || 0)),
                          })
                        }
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white tabular-nums"
                      />
                    </div>
                    <div className="text-[11px] text-slate-600 tabular-nums pb-1.5">
                      小计 {Math.round(demandForm.demandHeadcount * demandForm.perPersonHours * 10) / 10}h
                      {user.role !== 'engineer' &&
                        ` / ${fmtMoney(
                          Math.round(
                            demandForm.demandHeadcount *
                              demandForm.perPersonHours *
                              (benchmarkMap[demandForm.expLevel] ??
                                getDefaultStandardRate('工程师'))
                          )
                        )}`}
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-[10px] text-slate-500 mb-1">独立开始日（选填，成对填写）</label>
                      <input
                        type="date"
                        value={demandForm.planStartDate}
                        onChange={(e) => setDemandForm({ ...demandForm, planStartDate: e.target.value })}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                    <div className="sm:col-span-2">
                      <label className="block text-[10px] text-slate-500 mb-1">独立结束日（选填，成对填写）</label>
                      <input
                        type="date"
                        min={demandForm.planStartDate || undefined}
                        value={demandForm.planEndDate}
                        onChange={(e) => setDemandForm({ ...demandForm, planEndDate: e.target.value })}
                        className="w-full px-2 py-1.5 border border-slate-300 rounded-lg bg-white"
                      />
                    </div>
                    <div className="sm:col-span-2 flex justify-end">
                      <button
                        type="submit"
                        disabled={submitting}
                        className="w-full sm:w-auto px-4 py-1.5 bg-slate-800 hover:bg-slate-900 disabled:opacity-60 text-white rounded-lg cursor-pointer whitespace-nowrap"
                      >
                        {submitting ? '添加中...' : '+ 添加需求行'}
                      </button>
                    </div>
                  </form>
                )}

                <div className="border border-slate-200 rounded-xl overflow-x-auto">
                  <table className="w-full min-w-[640px] text-xs text-left">
                    <thead className="bg-slate-50 border-b border-slate-200">
                      <tr>
                        <th className="px-3 py-2">岗位 / 职级 / 系列</th>
                        <th className="px-3 py-2 text-center">关键岗位</th>
                        <th className="px-3 py-2">需求人数</th>
                        <th className="px-3 py-2">人均工时</th>
                        <th className="px-3 py-2">小计工时</th>
                        {canSeeProjectFinancials(detail.project) && <th className="px-3 py-2 text-right" title="标准单价 = 等级工价 ÷ 利用率基准">标准单价 & 预算成本</th>}
                        <th className="px-3 py-2">到位进度</th>
                        {canMutateProject(detail.project) && <th className="px-3 py-2 text-right">操作</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {detail.demands.map((d: any) => {
                        const rowSeries = d.series || getRoleSeries(d.job_role);
                        const rowIsKey =
                          d.is_key_role !== undefined
                            ? Number(d.is_key_role) === 1
                            : isDefaultKeyRole(d.job_role, d.exp_level);
                        const keyLbl = getKeyRoleLabel(d.job_role, d.exp_level, rowIsKey);
                        return (
                        <tr key={d.id}>
                          <td className="px-3 py-2 font-medium text-slate-900">
                            <div>{d.job_role} · {d.exp_level}</div>
                            <div className="flex flex-wrap items-center gap-1 mt-0.5">
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 font-normal">
                                {rowSeries}
                              </span>
                              {d.stage_name && d.stage_name !== '全周期' && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 font-normal">
                                  {d.stage_name}
                                </span>
                              )}
                              {d.plan_start_date && d.plan_end_date && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 font-normal tabular-nums">
                                  {d.plan_start_date}~{d.plan_end_date}
                                </span>
                              )}
                              {rowIsKey && keyLbl && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 font-semibold">
                                  {keyLbl}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-center">
                            {canMutateProject(detail.project) ? (
                              <input
                                type="checkbox"
                                checked={rowIsKey}
                                disabled={submitting}
                                title="默认按高工/系统/项目管理自动标记，可手工覆盖"
                                onChange={async (e) => {
                                  if (submitting) return;
                                  setSubmitting(true);
                                  try {
                                    await apiFetch(`/api/projects/${detail.project.id}/demands/${d.id}`, {
                                      method: 'PATCH',
                                      body: JSON.stringify({ isKeyRole: e.target.checked }),
                                    });
                                    await openDetail(detail.project.id);
                                  } catch (err: any) {
                                    setToast({ type: 'err', text: err?.message || '更新关键岗位标记失败' });
                                  } finally {
                                    setSubmitting(false);
                                  }
                                }}
                              />
                            ) : rowIsKey ? (
                              <span className="text-amber-700 font-semibold">是</span>
                            ) : (
                              <span className="text-slate-400">否</span>
                            )}
                          </td>
                          <td className="px-3 py-2 tabular-nums">{d.demand_headcount} 人</td>
                          <td className="px-3 py-2 tabular-nums">{d.per_person_hours ?? d.demand_hours} h</td>
                          <td className="px-3 py-2 tabular-nums font-medium">{d.demand_hours} h</td>
                          {canSeeProjectFinancials(detail.project) && (
                            <td className="px-3 py-2 text-right tabular-nums text-slate-700">
                              ¥{d.standard_rate || d.benchmark_rate || benchmarkMap[d.exp_level] || getDefaultStandardRate('工程师')}/h ·{' '}
                              <strong className="text-indigo-700">{fmtMoney(d.budget_cost || 0)}</strong>
                            </td>
                          )}
                          <td className="px-3 py-2 tabular-nums">
                            {d.assigned_count || 0} / {d.demand_headcount} 人
                          </td>
                          {canMutateProject(detail.project) && (
                            <td className="px-3 py-2 text-right">
                              <button
                                type="button"
                                disabled={submitting}
                                onClick={() => {
                                  const projId = detail.project.id;
                                  setDialogConfig({
                                    title: `删除岗位需求「${d.job_role} · ${d.exp_level}」`,
                                    description: '确认删除该岗位需求行？已关联的在组成员将转为计划外增补。',
                                    confirmText: '确认删除',
                                    tone: 'rose',
                                    onConfirm: async () => {
                                      await apiFetch(
                                        `/api/projects/${projId}/demands/${d.id}`,
                                        { method: 'DELETE' }
                                      );
                                      await openDetail(projId);
                                      await refreshListsQuietly();
                                      setToast({ type: 'ok', text: '已删除岗位需求行' });
                                    },
                                  });
                                }}
                                className="text-rose-600 hover:underline disabled:opacity-40 cursor-pointer whitespace-nowrap"
                              >
                                删除
                              </button>
                            </td>
                          )}
                        </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Tab 4: 项目验收、CBB 物料与开放认领池配置 */}
            {detailTab === 'settings' && canEditProject(detail.project) && (() => {
              const isTerminal = ['已终止', '归档'].includes(detail.project.status);
              const isPresalesProj = Number(detail.project.is_presales || 0) === 1;
              return (
              <form onSubmit={handleSaveProjectSettings} className="space-y-4 text-xs">
                {isTerminal && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900">
                    当前项目已处于终态「{detail.project.status}」，所有财务报价、验收与配置已锁定为只读
                    {detail.project.status === '已终止' ? '（可通过顶部/卡片「重新启动」恢复）' : '（终态归档不可恢复）'}。
                  </div>
                )}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目状态</label>
                    <select
                      value={projEditForm.status}
                      disabled={isTerminal}
                      onChange={(e) => setProjEditForm({ ...projEditForm, status: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-500"
                    >
                      <option value="进行中">进行中</option>
                      <option value="暂停">暂停</option>
                      <option value="已验收" disabled={isPresalesProj}>
                        已验收{isPresalesProj ? '（请先转为正式项目）' : ''}
                      </option>
                      <option value="归档" disabled={isPresalesProj}>
                        已归档{isPresalesProj ? '（请先转为正式项目）' : ''}
                      </option>
                      {detail.project.status === '已终止' && (
                        <option value="已终止">已终止</option>
                      )}
                    </select>
                    <p className="text-[11px] text-slate-400 mt-1">
                      中止或重启项目请使用顶部「一键中止 / 重新启动」按钮，确保自动收口派工与成员。
                    </p>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      实际验收日期{projEditForm.status === '已验收' ? ' *' : ''}
                    </label>
                    <input
                      type="date"
                      required={projEditForm.status === '已验收'}
                      disabled={isTerminal || isPresalesProj}
                      value={projEditForm.actualAcceptDate}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, actualAcceptDate: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                    {isPresalesProj && (
                      <p className="text-[11px] text-amber-700 mt-1">售前项目转正后可填写验收信息</p>
                    )}
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">客户验收评分 (1–10)</label>
                    <input
                      type="number"
                      step="0.1"
                      min="1"
                      max="10"
                      disabled={isTerminal || isPresalesProj}
                      value={projEditForm.acceptScore}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, acceptScore: e.target.value })
                      }
                      placeholder="如 9.5"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">计划交付日（D3 上限）</label>
                    <input
                      type="date"
                      disabled={isTerminal}
                      min={detail.project.plan_start_date || undefined}
                      value={projEditForm.planD3Date}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, planD3Date: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">标准预算工时 (h)</label>
                    <input
                      type="number"
                      min="0"
                      step="0.5"
                      disabled={isTerminal}
                      value={projEditForm.budgetHours}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, budgetHours: Math.max(0, Number(e.target.value || 0)) })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">CBB 物料金额 (元)</label>
                    <input
                      type="number"
                      min="0"
                      disabled={isTerminal || isPresalesProj}
                      value={projEditForm.cbbMaterialAmount}
                      onChange={(e) =>
                        setProjEditForm({
                          ...projEditForm,
                          cbbMaterialAmount: Math.max(0, Number(e.target.value || 0)),
                        })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目物料总金额 (元)</label>
                    <input
                      type="number"
                      min="0"
                      disabled={isTerminal || isPresalesProj}
                      value={projEditForm.totalMaterialAmount}
                      onChange={(e) =>
                        setProjEditForm({
                          ...projEditForm,
                          totalMaterialAmount: Math.max(0, Number(e.target.value || 0)),
                        })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目基准报价 (元)</label>
                    <input
                      type="number"
                      min="0"
                      disabled={isTerminal || isPresalesProj}
                      value={projEditForm.baselineQuote}
                      onChange={(e) =>
                        setProjEditForm({
                          ...projEditForm,
                          baselineQuote: Math.max(0, Number(e.target.value || 0)),
                        })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">周期标记（主计划调度）</label>
                    <select
                      disabled={isTerminal}
                      value={projEditForm.cycleTag}
                      onChange={(e) => setProjEditForm({ ...projEditForm, cycleTag: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    >
                      {PROJECT_CYCLE_TAGS.map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">重要度标记</label>
                    <select
                      disabled={isTerminal}
                      value={projEditForm.importanceTag}
                      onChange={(e) => setProjEditForm({ ...projEditForm, importanceTag: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    >
                      {PROJECT_IMPORTANCE_TAGS.map((t) => (
                        <option key={t} value={t}>{t}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">客户</label>
                    <input
                      disabled={isTerminal}
                      list="dl-customer"
                      value={projEditForm.customerName}
                      onChange={(e) => setProjEditForm({ ...projEditForm, customerName: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">部门</label>
                    <input
                      disabled={isTerminal}
                      list="dl-dept"
                      value={projEditForm.departmentName}
                      onChange={(e) => setProjEditForm({ ...projEditForm, departmentName: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">产品</label>
                    <input
                      disabled={isTerminal}
                      list="dl-product"
                      value={projEditForm.productName}
                      onChange={(e) => setProjEditForm({ ...projEditForm, productName: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">BD</label>
                    <input
                      disabled={isTerminal}
                      list="dl-bd"
                      value={projEditForm.bdName}
                      onChange={(e) => setProjEditForm({ ...projEditForm, bdName: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">BU</label>
                    <input
                      disabled={isTerminal}
                      list="dl-bu"
                      value={projEditForm.buName}
                      onChange={(e) => setProjEditForm({ ...projEditForm, buName: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                  {pmOptions.length > 0 && (
                    <div>
                      <label className="block font-medium text-slate-700 mb-1">
                        负责 PM（支持移交）
                      </label>
                      <select
                        disabled={isTerminal}
                        value={projEditForm.pmUserId}
                        onChange={(e) =>
                          setProjEditForm({ ...projEditForm, pmUserId: e.target.value })
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white disabled:bg-slate-100 disabled:text-slate-400"
                      >
                        <option value="">保持原负责人 ({detail.project.pm_name})</option>
                        {pmOptions.map((pm) => (
                          <option key={pm.id} value={pm.id}>
                            {pm.display_name} ({pm.username}){pm.engineer_id ? ' · PM兼工程师' : ''}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      项目主责工程师（支持移交）
                    </label>
                    {isTerminal || ['暂停', '已终止', '归档'].includes(projEditForm.status) ? (
                      <div className="px-3 py-2 border border-slate-200 rounded-lg bg-slate-100 text-slate-400">
                        {detail.project.lead_engineer_name || '未指定'}（当前状态不可移交主责）
                      </div>
                    ) : (
                      <EngineerTreePicker
                        engineers={engineers}
                        departments={orgTree.departments}
                        engineerDeptMap={orgTree.engineerDeptMap}
                        value={projEditForm.leadEngineerId}
                        onChange={(nextId) =>
                          setProjEditForm({ ...projEditForm, leadEngineerId: nextId })
                        }
                        placeholder={`保持原主责 (${detail.project.lead_engineer_name || '未指定'})`}
                        projectBusiness={detail.project.customer_business}
                        onRefreshOrgTree={refreshOrgTree}
                        refreshingOrg={refreshingOrg}
                        orgSource={orgTree.source}
                        showRate={user.role !== 'engineer'}
                        rateFormatter={formatEngStdRate}
                      />
                    )}
                  </div>
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">项目备注</label>
                    <input
                      disabled={isTerminal}
                      value={projEditForm.notes}
                      onChange={(e) =>
                        setProjEditForm({ ...projEditForm, notes: e.target.value })
                      }
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-400"
                    />
                  </div>
                </div>
                <label className={`inline-flex items-center gap-2 ${isTerminal || projEditForm.status !== '进行中' ? 'text-slate-400 cursor-not-allowed' : 'text-slate-700 cursor-pointer'}`}>
                  <input
                    type="checkbox"
                    disabled={isTerminal || projEditForm.status !== '进行中'}
                    checked={projEditForm.status === '进行中' && projEditForm.isOpenPool}
                    onChange={(e) =>
                      setProjEditForm({ ...projEditForm, isOpenPool: e.target.checked })
                    }
                  />
                  <span>开放至“浮动工程师认领池”（仅进行中项目可开放认领）</span>
                </label>
                <div className="flex justify-end pt-2 border-t border-slate-100">
                  <button
                    type="submit"
                    disabled={submitting || isTerminal}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-medium rounded-lg cursor-pointer"
                  >
                    {submitting ? '保存中...' : isTerminal ? '终态已锁定' : '保存项目验收与配置'}
                  </button>
                </div>
              </form>
              );
            })()}
            </div>
          </div>
        </div>
      )}

      {/* 调整项目组成员角色/岗位弹窗 */}
      {editMemberTarget && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submitting) setEditMemberTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto p-4 sm:p-6 space-y-4 text-sm"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-semibold text-slate-900">
                调整成员角色与岗位 · {editMemberTarget.engineer_name}
              </h3>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setEditMemberTarget(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer disabled:opacity-40"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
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
                <label className="block font-medium text-slate-700 mb-1">对应岗位需求槽位</label>
                <select
                  value={editMemberForm.demandId}
                  onChange={(e) => {
                    const nextDemId = e.target.value;
                    const dem = (detail?.demands || []).find(
                      (x: any) => String(x.id) === nextDemId
                    );
                    const isSameSlot =
                      editMemberTarget && String(editMemberTarget.demand_id || '') === nextDemId;
                    const targetIsFull =
                      dem && Number(dem.assigned_count || 0) >= Number(dem.demand_headcount || 1);
                    const needsEst =
                      !nextDemId ||
                      (isSameSlot
                        ? editMemberTarget?.match_status === '超编'
                        : Boolean(targetIsFull));
                    setEditMemberForm({
                      ...editMemberForm,
                      demandId: nextDemId,
                      estimatedHours: needsEst ? editMemberForm.estimatedHours : '',
                    });
                  }}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg bg-white"
                >
                  <option value="">计划外 / 超编增补（不绑定需求槽位）</option>
                  {(detail?.demands || []).map((d: any) => (
                    <option key={d.id} value={d.id}>
                      {d.job_role}·{d.exp_level}（已配 {d.assigned_count || 0}/{d.demand_headcount}人，人均{d.per_person_hours ?? d.demand_hours}h）
                    </option>
                  ))}
                </select>
              </div>
              {(() => {
                const chosenDem = (detail?.demands || []).find(
                  (x: any) => String(x.id) === editMemberForm.demandId
                );
                const isSameSlot =
                  editMemberTarget &&
                  String(editMemberTarget.demand_id || '') === editMemberForm.demandId;
                const targetIsFull =
                  chosenDem &&
                  Number(chosenDem.assigned_count || 0) >= Number(chosenDem.demand_headcount || 1);
                const showEstHours =
                  !editMemberForm.demandId ||
                  (isSameSlot ? editMemberTarget?.match_status === '超编' : Boolean(targetIsFull));
                if (!showEstHours) return null;
                return (
                  <div>
                    <label className="block font-medium text-slate-700 mb-1">
                      计划外 / 超编预估工时 (h)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={editMemberForm.estimatedHours}
                      onChange={(e) =>
                        setEditMemberForm({ ...editMemberForm, estimatedHours: e.target.value })
                      }
                      placeholder="如：40（填 0 表示仅挂名不计工时）"
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    />
                  </div>
                );
              })()}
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
                  disabled={submitting}
                  className="px-4 py-2 bg-indigo-600 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submitting ? '提交中...' : '确认调整'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* 一键中止 / 关闭项目弹窗 */}
      {terminateTarget && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submitting) setTerminateTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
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
                  disabled={submitting}
                  className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submitting ? '处理中...' : '确认一键中止'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 重新启动项目弹窗 */}
      {restartTarget && (
        <div
          className="m-0! fixed inset-0 z-[60] bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submitting) setRestartTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-md max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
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
                <label className="block font-medium text-slate-700 mb-1">
                  {Number(restartTarget.is_presales || 0) === 1 ? '调整预计售前截止日' : '调整计划交付日（D3）'}
                </label>
                <input
                  type="date"
                  min={restartTarget.plan_start_date || undefined}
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
                <span className="text-slate-700">
                  {restartTarget.status === '暂停'
                    ? '自动检查并恢复因中止退出的项目组成员（在组成员保持不变）'
                    : '自动恢复中止前退出的项目组成员（跨业务 Core 需有有效借用单）'}
                </span>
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
                  disabled={submitting}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white font-medium rounded-lg cursor-pointer"
                >
                  {submitting ? '重启中...' : '确认重新启动'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <datalist id="dl-customer">
        {customerOptions.map((v) => <option key={v} value={v} />)}
      </datalist>
      <datalist id="dl-dept">
        {deptOptions.map((v) => <option key={v} value={v} />)}
      </datalist>
      <datalist id="dl-product">
        {productOptions.map((v) => <option key={v} value={v} />)}
      </datalist>
      <datalist id="dl-bd">
        {bdOptions.map((v) => <option key={v} value={v} />)}
      </datalist>
      <datalist id="dl-bu">
        {buOptions.map((v) => <option key={v} value={v} />)}
      </datalist>
      {showMemberImportModal && detail && (
        <div
          className="m-0! fixed inset-0 bg-slate-900/50 z-[60] flex items-center justify-center p-4"
          onClick={() => {
            if (!submitting) setShowMemberImportModal(false);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl max-w-lg w-full max-h-[90vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="shrink-0 px-6 py-4 border-b border-slate-100 flex items-center justify-between bg-white">
              <h3 className="text-base font-semibold text-slate-900 flex items-center gap-2">
                <Upload className="w-4 h-4 text-emerald-600" />
                CSV 批量导入项目成员（{detail.project.project_code}）
              </h3>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setShowMemberImportModal(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer disabled:opacity-40"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-6 space-y-4 text-xs">
              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 text-slate-600 leading-relaxed space-y-1">
                <div>
                  1. 请先点击下方 <strong>「下载项目成员导入模板」</strong>，按表头填写{' '}
                  <strong>工程师工号*</strong>（其余列可选，留空按默认规则处理）。
                </div>
                <div>
                  2. 模板内置的 <code className="font-mono">EXAMPLE-*</code> 示例行导入时会自动跳过。
                </div>
                <div>
                  3. <strong>Core 跨业务红线</strong>：未获批借用审批的跨业务 Core 成员会被自动拦截跳过，绝不绕过。
                </div>
              </div>

              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() =>
                    downloadCsv(
                      `/api/projects/${detail.project.id}/members/import-template`,
                      `project_${detail.project.project_code}_members_template.csv`
                    ).catch((err: any) =>
                      setToast({ type: 'err', text: err?.message || '下载项目成员模板失败' })
                    )
                  }
                  className="px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5 text-indigo-600" />
                  下载项目成员导入模板
                </button>
                {memberImportFileName && (
                  <span className="text-[11px] text-emerald-700 truncate max-w-[220px]">
                    已载入：{memberImportFileName}
                  </span>
                )}
              </div>

              <div>
                <label className="block font-medium text-slate-700 mb-1.5">选择 CSV 文件 *</label>
                <input
                  type="file"
                  accept=".csv"
                  onChange={async (e) => {
                    const f = e.target.files?.[0];
                    if (!f) return;
                    setMemberImportFileName(f.name);
                    setMemberImportCsvText(await readCsvFileWithEncoding(f));
                  }}
                  className="w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-emerald-50 file:text-emerald-700 file:font-medium hover:file:bg-emerald-100 cursor-pointer"
                />
              </div>

              <div className="grid grid-cols-1 gap-2.5">
                <div>
                  <label className="block font-medium text-slate-700 mb-1">
                    默认入组原因（CSV 行未填时使用）
                  </label>
                  <input
                    value={memberImportReason}
                    onChange={(e) => setMemberImportReason(e.target.value)}
                    placeholder="CSV批量导入入组"
                    className="w-full px-2.5 py-2 border border-slate-300 rounded-lg bg-white"
                  />
                </div>
                <label className="inline-flex items-center gap-1.5 text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={memberImportAutoMatch}
                    onChange={(e) => setMemberImportAutoMatch(e.target.checked)}
                    className="rounded border-slate-300 text-indigo-600"
                  />
                  <span>自动按主岗位/职级匹配未满需求槽位</span>
                </label>
              </div>

              {memberImportResult && (
                <div
                  className={`p-3 rounded-lg border ${
                    memberImportResult.error
                      ? 'bg-rose-50 border-rose-200 text-rose-700'
                      : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  }`}
                >
                  {memberImportResult.error ? (
                    <div>{memberImportResult.error}</div>
                  ) : (
                    <div className="space-y-1">
                      <div className="font-semibold">
                        导入完成：成功入组 {memberImportResult.addedCount} 人
                        {Number(memberImportResult.skippedExamples || 0) > 0
                          ? `（已自动跳过 ${memberImportResult.skippedExamples} 行模板示例）`
                          : ''}
                      </div>
                      {Array.isArray(memberImportResult.failed) &&
                        memberImportResult.failed.length > 0 && (
                          <div className="text-amber-800 space-y-0.5 mt-1">
                            <div>跳过异常行（{memberImportResult.failed.length} 行）：</div>
                            {memberImportResult.failed.map((f: any, idx: number) => (
                              <div key={idx}>• {f.reason}</div>
                            ))}
                          </div>
                        )}
                    </div>
                  )}
                </div>
              )}

            </div>

            <div className="shrink-0 flex justify-end gap-2 px-6 py-3 bg-slate-50 border-t border-slate-200 text-xs">
              <button
                type="button"
                disabled={submitting}
                onClick={() => setShowMemberImportModal(false)}
                className="px-4 py-2 text-slate-600 hover:bg-slate-200/60 rounded-lg cursor-pointer disabled:opacity-40"
              >
                关闭
              </button>
              <button
                type="button"
                disabled={submitting || !memberImportCsvText.trim()}
                onClick={handleImportMembersCsv}
                className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
              >
                {submitting ? '导入中...' : '开始批量导入成员'}
              </button>
            </div>
          </div>
        </div>
      )}

      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
