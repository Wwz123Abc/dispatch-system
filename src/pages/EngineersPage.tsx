import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search, UserCheck, AlertTriangle, X, FileText, Download, Upload, Building2, Trash2, Tag, Pencil, Check } from 'lucide-react';
import { apiFetch, downloadCsv, fmtMoney, fmtPct, readCsvFileWithEncoding, type CurrentUser } from '../api';
import { ActionDialog, type ActionDialogConfig } from '../components/ActionDialog';
import { EngineerDeptTreeSidebar, resolveEngineerDeptInfo } from '../components/EngineerDeptTreeSidebar';
import type { WecomDeptItem } from '../components/WecomDeptTreePicker';
import {
  JOB_ROLES,
  EXP_LEVELS,
  ENGINEER_STATUSES,
  ENGINEER_ATTENDANCE_STATUSES,
  DEFAULT_LEVEL_CONFIG,
  calcStandardRate,
  getLocalDateStr,
  type ExpLevel,
} from '../shared/domain';

interface EngineerTagItem {
  id: number;
  group_id?: number | null;
  category: string;
  name: string;
  sort_order: number;
  is_active: number;
  inUseCount?: number;
}

interface EngineerTagGroupItem {
  id: number;
  name: string;
  sort_order: number;
  tags: EngineerTagItem[];
}

interface EngineersPageProps {
  user: CurrentUser;
}

export const EngineersPage: React.FC<EngineersPageProps> = ({ user }) => {
  const [engineers, setEngineers] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [typeFilter, setTypeFilter] = useState<'ALL' | 'CORE' | 'FLOAT'>('ALL');
  const [roleFilter, setRoleFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [selectedDept, setSelectedDept] = useState<'ALL' | 'UNBOUND' | number>('ALL');
  const [showDeptTree, setShowDeptTree] = useState<boolean>(
    () => localStorage.getItem('ers_eng_dept_tree_open') !== '0'
  );
  const [orgDepts, setOrgDepts] = useState<WecomDeptItem[]>([]);
  const [orgEngineerDeptMap, setOrgEngineerDeptMap] = useState<Record<number, number[]>>({});
  const [orgSource, setOrgSource] = useState('');
  const [orgUpdatedAt, setOrgUpdatedAt] = useState('');
  const [refreshingOrg, setRefreshingOrg] = useState(false);
  const [engPage, setEngPage] = useState(0);
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [dossier, setDossier] = useState<any>(null);
  const [errMsg, setErrMsg] = useState('');
  const [businessLines, setBusinessLines] = useState<any[]>([]);
  const [showImportModal, setShowImportModal] = useState(false);
  const [importCsvText, setImportCsvText] = useState('');
  const [importFileName, setImportFileName] = useState('');
  const [importResult, setImportResult] = useState<any>(null);

  const [form, setForm] = useState({
    engineerCode: '',
    name: '',
    jobRole: '机械',
    expLevel: '工程师' as ExpLevel,
    resourceType: 'FLOAT' as 'CORE' | 'FLOAT',
    homeBusiness: '',
    coreWarningThreshold: 0.3,
    skillTags: ['非标机械'] as string[],
    standardRate: 350,
    status: '在岗',
    hireDate: getLocalDateStr(),
    contact: '',
    notes: '',
    accountMode: 'engineer' as 'engineer' | 'pm' | 'none',
  });

  const [submitting, setSubmitting] = useState(false);
  const [pageErr, setPageErr] = useState('');
  const [pageNotice, setPageNotice] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<any>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteErr, setDeleteErr] = useState('');
  const [deleteBlockers, setDeleteBlockers] = useState<{ label: string; count: number }[]>([]);
  const [deleteCanDeactivate, setDeleteCanDeactivate] = useState(false);
  const [dialogConfig, setDialogConfig] = useState<ActionDialogConfig | null>(null);

  const [tagGroups, setTagGroups] = useState<EngineerTagGroupItem[]>([]);
  const [engineerTags, setEngineerTags] = useState<EngineerTagItem[]>([]);
  const [tagCategories, setTagCategories] = useState<string[]>([]);
  const [showTagModal, setShowTagModal] = useState(false);
  const [inlineTagCat, setInlineTagCat] = useState('');
  const [inlineTagName, setInlineTagName] = useState('');
  const [inlineTagBusy, setInlineTagBusy] = useState(false);
  const [inlineTagErr, setInlineTagErr] = useState('');
  const [newGroupName, setNewGroupName] = useState('');
  const [groupTagDrafts, setGroupTagDrafts] = useState<Record<number, string>>({});
  const [tagLibBusy, setTagLibBusy] = useState(false);
  const [tagLibErr, setTagLibErr] = useState('');
  const [editingGroupId, setEditingGroupId] = useState<number | null>(null);
  const [editingGroupName, setEditingGroupName] = useState('');
  const [editingTagId, setEditingTagId] = useState<number | null>(null);
  const [editingTagGroupId, setEditingTagGroupId] = useState<number>(0);
  const [editingTagName, setEditingTagName] = useState('');

  const canCreate = user.role !== 'engineer';
  const canEdit = user.role === 'admin' || user.role === 'dispatcher' || user.role === 'hr';
  const [benchmarkMap, setBenchmarkMap] = useState<Record<string, number>>({
    助理工程师: DEFAULT_LEVEL_CONFIG.助理工程师.benchmarkRate,
    工程师: DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate,
    高级工程师: DEFAULT_LEVEL_CONFIG.高级工程师.benchmarkRate,
    资深工程师: DEFAULT_LEVEL_CONFIG.资深工程师.benchmarkRate,
  });
  const [standardRateMap, setStandardRateMap] = useState<Record<string, number>>({
    助理工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.助理工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.助理工程师.targetUtilization),
    工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.工程师.targetUtilization),
    高级工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.高级工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.高级工程师.targetUtilization),
    资深工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.资深工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.资深工程师.targetUtilization),
  });

  const loadSeqRef = useRef(0);
  const dossierSeqRef = useRef(0);
  const [togglingId, setTogglingId] = useState<number | null>(null);

  const load = async () => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    try {
      const [res, blRes, bmRes, orgRes, tagRes] = await Promise.all([
        apiFetch('/api/engineers'),
        apiFetch('/api/business-lines?activeOnly=1'),
        canCreate ? apiFetch('/api/benchmarks').catch(() => ({ benchmarks: [] })) : Promise.resolve({ benchmarks: [] }),
        canCreate
          ? apiFetch('/api/wecom/org-tree').catch(() => ({ departments: [], engineerDeptMap: {}, source: 'empty', updatedAt: '' }))
          : Promise.resolve({ departments: [], engineerDeptMap: {}, source: '', updatedAt: '' }),
        apiFetch('/api/engineer-tags').catch(() => ({ groups: [], tags: [], categories: [] })),
      ]);
      if (seq !== loadSeqRef.current) return;
      setEngineers(res.engineers || []);
      setBusinessLines(blRes.businessLines || []);
      setTagGroups(Array.isArray(tagRes.groups) ? tagRes.groups : []);
      setEngineerTags(Array.isArray(tagRes.tags) ? tagRes.tags : []);
      setTagCategories(Array.isArray(tagRes.categories) ? tagRes.categories : []);
      if (canCreate) {
        setOrgDepts(orgRes.departments || []);
        setOrgEngineerDeptMap(orgRes.engineerDeptMap || {});
        setOrgSource(orgRes.source || '');
        setOrgUpdatedAt(orgRes.syncedAt || orgRes.updatedAt || '');
      }
      const bms = bmRes.benchmarks || [];
      if (bms.length > 0) {
        const nextBm: Record<string, number> = {
          助理工程师: DEFAULT_LEVEL_CONFIG.助理工程师.benchmarkRate,
          工程师: DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate,
          高级工程师: DEFAULT_LEVEL_CONFIG.高级工程师.benchmarkRate,
          资深工程师: DEFAULT_LEVEL_CONFIG.资深工程师.benchmarkRate,
        };
        const nextStd: Record<string, number> = {
          助理工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.助理工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.助理工程师.targetUtilization),
          工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.工程师.targetUtilization),
          高级工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.高级工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.高级工程师.targetUtilization),
          资深工程师: calcStandardRate(DEFAULT_LEVEL_CONFIG.资深工程师.benchmarkRate, DEFAULT_LEVEL_CONFIG.资深工程师.targetUtilization),
        };
        for (const b of bms) {
          if (Number(b.benchmark_rate) > 0) nextBm[b.exp_level] = Number(b.benchmark_rate);
          if (Number(b.standard_rate) > 0) nextStd[b.exp_level] = Number(b.standard_rate);
        }
        setBenchmarkMap(nextBm);
        setStandardRateMap(nextStd);
      }
      if (user.role === 'engineer' && user.engineerId) {
        const dRes = await apiFetch(`/api/engineers/${user.engineerId}/dossier`);
        if (seq !== loadSeqRef.current) return;
        setDossier(dRes);
      }
    } catch (err: any) {
      if (seq !== loadSeqRef.current) return;
      setPageErr(err?.message || '加载工程师档案失败');
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  };

  const [importing, setImporting] = useState(false);

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (dialogConfig || (!showModal && !showImportModal && !showTagModal && !deleteTarget && !(user.role !== 'engineer' && dossier))) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (deleteTarget && !deleteBusy) setDeleteTarget(null);
      else if (showTagModal && !tagLibBusy) setShowTagModal(false);
      else if (showImportModal && !importing) setShowImportModal(false);
      else if (showModal && !submitting) setShowModal(false);
      else if (user.role !== 'engineer' && dossier) setDossier(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dialogConfig, showModal, showImportModal, showTagModal, deleteTarget, dossier, user.role, deleteBusy, tagLibBusy, importing, submitting]);

  const reloadTags = async () => {
    try {
      const tagRes = await apiFetch('/api/engineer-tags');
      setTagGroups(tagRes.groups || []);
      setEngineerTags(tagRes.tags || []);
      setTagCategories(tagRes.categories || []);
    } catch {
      // ignore
    }
  };

  const tagCategoryMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const t of engineerTags) m.set(t.name, t.category);
    return m;
  }, [engineerTags]);

  const handleQuickCreateTag = async () => {
    const cat = inlineTagCat.trim();
    const nm = inlineTagName.trim();
    if (!cat || !nm) {
      setInlineTagErr('请填写标签组名称和标签名称');
      return;
    }
    setInlineTagBusy(true);
    setInlineTagErr('');
    try {
      await apiFetch('/api/engineer-tags', {
        method: 'POST',
        body: JSON.stringify({ category: cat, name: nm }),
      });
      await reloadTags();
      setForm((prev) => ({
        ...prev,
        skillTags: prev.skillTags.includes(nm) ? prev.skillTags : [...prev.skillTags, nm],
      }));
      setInlineTagName('');
    } catch (err: any) {
      setInlineTagErr(err?.message || '新增标签失败');
    } finally {
      setInlineTagBusy(false);
    }
  };

  const handleCreateTagGroup = async (e: React.FormEvent) => {
    e.preventDefault();
    const nm = newGroupName.trim();
    if (!nm) {
      setTagLibErr('请填写标签组名称');
      return;
    }
    setTagLibBusy(true);
    setTagLibErr('');
    try {
      await apiFetch('/api/engineer-tag-groups', {
        method: 'POST',
        body: JSON.stringify({ name: nm }),
      });
      setNewGroupName('');
      await reloadTags();
    } catch (err: any) {
      setTagLibErr(err?.message || '新增标签组失败');
    } finally {
      setTagLibBusy(false);
    }
  };

  const handleSaveEditGroup = async (groupId: number) => {
    const nm = editingGroupName.trim();
    if (!nm) {
      setTagLibErr('标签组名称不能为空');
      return;
    }
    const oldGroupName = tagGroups.find((g) => g.id === groupId)?.name || '';
    setTagLibBusy(true);
    setTagLibErr('');
    try {
      await apiFetch(`/api/engineer-tag-groups/${groupId}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: nm }),
      });
      if (oldGroupName && oldGroupName !== nm) {
        setTagFilter((prev) => (prev === `GROUP:${oldGroupName}` ? `GROUP:${nm}` : prev));
      }
      setEditingGroupId(null);
      await load();
    } catch (err: any) {
      setTagLibErr(err?.message || '更新标签组失败');
    } finally {
      setTagLibBusy(false);
    }
  };

  const handleDeleteGroup = (g: EngineerTagGroupItem) => {
    if (tagLibBusy) return;
    setDialogConfig({
      title: `删除标签组「${g.name}」`,
      description: `确认删除标签组「${g.name}」吗？组内标签也将一并移除。`,
      confirmText: '确认删除',
      tone: 'rose',
      onConfirm: async () => {
        setTagLibBusy(true);
        setTagLibErr('');
        try {
          await apiFetch(`/api/engineer-tag-groups/${g.id}`, { method: 'DELETE' });
          await reloadTags();
        } catch (err: any) {
          setTagLibErr(err?.message || '删除标签组失败');
          throw err;
        } finally {
          setTagLibBusy(false);
        }
      },
    });
  };

  const handleAddTagUnderGroup = async (groupId: number) => {
    const nm = (groupTagDrafts[groupId] || '').trim();
    if (!nm) {
      setTagLibErr('请填写标签名称');
      return;
    }
    setTagLibBusy(true);
    setTagLibErr('');
    try {
      await apiFetch('/api/engineer-tags', {
        method: 'POST',
        body: JSON.stringify({ groupId, name: nm }),
      });
      setGroupTagDrafts((prev) => ({ ...prev, [groupId]: '' }));
      await reloadTags();
    } catch (err: any) {
      setTagLibErr(err?.message || '新增标签失败');
    } finally {
      setTagLibBusy(false);
    }
  };

  const handleSaveEditTag = async (id: number) => {
    const nm = editingTagName.trim();
    if (!nm) {
      setTagLibErr('标签名称不能为空');
      return;
    }
    const oldTagName = engineerTags.find((t) => t.id === id)?.name || '';
    setTagLibBusy(true);
    setTagLibErr('');
    try {
      await apiFetch(`/api/engineer-tags/${id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          groupId: editingTagGroupId > 0 ? editingTagGroupId : undefined,
          name: nm,
        }),
      });
      if (oldTagName && oldTagName !== nm) {
        setForm((prev) => ({
          ...prev,
          skillTags: prev.skillTags.map((t) => (t === oldTagName ? nm : t)),
        }));
        setTagFilter((prev) => (prev === `TAG:${oldTagName}` ? `TAG:${nm}` : prev));
      }
      setEditingTagId(null);
      await load();
    } catch (err: any) {
      setTagLibErr(err?.message || '修改标签失败');
    } finally {
      setTagLibBusy(false);
    }
  };

  const handleDeleteTagInLib = (t: EngineerTagItem) => {
    if (tagLibBusy) return;
    setDialogConfig({
      title: `删除标签「${t.name}」`,
      description: `确认删除标签「${t.name}」吗？`,
      confirmText: '确认删除',
      tone: 'rose',
      onConfirm: async () => {
        setTagLibBusy(true);
        setTagLibErr('');
        try {
          await apiFetch(`/api/engineer-tags/${t.id}`, { method: 'DELETE' });
          await reloadTags();
        } catch (err: any) {
          setTagLibErr(err?.message || '删除标签失败');
          throw err;
        } finally {
          setTagLibBusy(false);
        }
      },
    });
  };

  const openCreate = () => {
    setEditing(null);
    setErrMsg('');
    setInlineTagErr('');
    setInlineTagCat(tagCategories[0] || '');
    setInlineTagName('');
    setForm({
      engineerCode: '',
      name: '',
      jobRole: '机械',
      expLevel: '工程师',
      resourceType: 'FLOAT',
      homeBusiness: '',
      coreWarningThreshold: 0.3,
      skillTags: [],
      standardRate: benchmarkMap['工程师'] ?? DEFAULT_LEVEL_CONFIG['工程师'].benchmarkRate,
      status: '在岗',
      hireDate: getLocalDateStr(),
      contact: '',
      notes: '',
      accountMode: 'engineer',
    });
    setShowModal(true);
  };

  const openEdit = (eng: any) => {
    setEditing(eng);
    setErrMsg('');
    setInlineTagErr('');
    setInlineTagCat(tagCategories[0] || '');
    setInlineTagName('');
    setForm({
      engineerCode: eng.engineer_code || '',
      name: eng.name,
      jobRole: eng.job_role,
      expLevel: eng.exp_level,
      resourceType: eng.resource_type,
      homeBusiness: eng.home_business || '',
      coreWarningThreshold: eng.core_warning_threshold ?? 0.3,
      skillTags: eng.skill_tags || [],
      standardRate: eng.standard_rate,
      status: eng.status === '出差' || eng.status === '休假' ? eng.status : '在岗',
      hireDate: eng.hire_date,
      contact: eng.contact || '',
      notes: eng.notes || '',
      accountMode: eng.account_role === 'pm' ? 'pm' : 'engineer',
    });
    setShowModal(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!editing && !form.engineerCode.trim()) {
      setErrMsg('请填写工程师工号');
      return;
    }
    setSubmitting(true);
    setErrMsg('');
    try {
      if (editing) {
        await apiFetch(`/api/engineers/${editing.id}`, {
          method: 'PUT',
          body: JSON.stringify(form),
        });
      } else {
        const { status: _omitStatus, accountMode: rawAccountMode, ...createPayload } = form;
        const shouldCreateAcc = user.role === 'admin' ? rawAccountMode !== 'none' : true;
        const resolvedAccRole = user.role === 'admin' && rawAccountMode === 'pm' ? 'pm' : 'engineer';
        await apiFetch('/api/engineers', {
          method: 'POST',
          body: JSON.stringify({
            ...createPayload,
            createAccount: shouldCreateAcc,
            accountRole: resolvedAccRole,
          }),
        });
      }
      setShowModal(false);
      await load();
    } catch (err: any) {
      setErrMsg(err?.message || '保存失败');
    } finally {
      setSubmitting(false);
    }
  };

  const openDossier = async (id: number) => {
    const seq = ++dossierSeqRef.current;
    setPageErr('');
    try {
      const res = await apiFetch(`/api/engineers/${id}/dossier`);
      if (seq !== dossierSeqRef.current) return;
      setDossier(res);
    } catch (err: any) {
      if (seq !== dossierSeqRef.current) return;
      setPageErr(err?.message || '加载工程师能力档案失败');
    }
  };

  const resolveEngineerLiveStatus = (e: any) => {
    const isActive = Number(e.is_active ?? 1) !== 0;
    const attendance =
      e.attendanceStatus ||
      (!isActive ? '已停用' : e.status === '休假' ? '休假' : e.status === '出差' ? '出差' : '在岗');
    const hasOccupancy =
      (Array.isArray(e.activeProjects) && e.activeProjects.length > 0) ||
      Number(e.currentWeekDispatchHours || 0) > 0;
    const occupancy =
      e.occupancyStatus ||
      (!isActive ? '已停用' : attendance === '休假' ? '休假' : hasOccupancy ? '项目占用中' : '待派中');
    return { isActive, attendance, occupancy };
  };

  const matchesStatusFilter = (e: any, sf: string) => {
    if (!sf) return true;
    const { attendance, occupancy } = resolveEngineerLiveStatus(e);
    if (sf === '已停用') return attendance === '已停用';
    if (sf === '在岗') return attendance === '在岗';
    if (sf === '出差') return attendance === '出差';
    if (sf === '休假') return attendance === '休假';
    if (sf === '待派中') return attendance === '在岗' && occupancy === '待派中';
    if (sf === '项目占用中') {
      return attendance !== '休假' && attendance !== '已停用' && occupancy === '项目占用中';
    }
    return e.status === sf;
  };

  const handleRefreshOrgTree = async () => {
    setRefreshingOrg(true);
    try {
      const [orgRes, engRes] = await Promise.all([
        apiFetch('/api/wecom/org-tree?refresh=1'),
        apiFetch('/api/engineers'),
      ]);
      setOrgDepts(orgRes.departments || []);
      setOrgEngineerDeptMap(orgRes.engineerDeptMap || {});
      setOrgSource(orgRes.source || '');
      setOrgUpdatedAt(orgRes.syncedAt || orgRes.updatedAt || '');
      setEngineers(engRes.engineers || []);
    } catch (err: any) {
      setPageErr(err?.message || '同步企微组织架构失败');
    } finally {
      setRefreshingOrg(false);
    }
  };

  const deptInfo = useMemo(
    () => resolveEngineerDeptInfo(engineers, orgDepts, orgEngineerDeptMap),
    [engineers, orgDepts, orgEngineerDeptMap]
  );

  const matchesSearchAndAttrs = (e: any) => {
    if (typeFilter !== 'ALL' && e.resource_type !== typeFilter) return false;
    if (roleFilter && e.job_role !== roleFilter) return false;
    if (tagFilter) {
      const engTags: string[] = Array.isArray(e.skill_tags) ? e.skill_tags : [];
      if (tagFilter.startsWith('GROUP:')) {
        const gName = tagFilter.slice(6);
        const hasInGroup = engTags.some((t) => (tagCategoryMap.get(t) || '') === gName);
        if (!hasInGroup) return false;
      } else if (tagFilter.startsWith('TAG:')) {
        const tName = tagFilter.slice(4);
        if (!engTags.includes(tName)) return false;
      }
    }
    if (search.trim()) {
      const q = search.trim().toLowerCase();
      const dPath = deptInfo.engDeptPathMap.get(Number(e.id)) || '';
      return (
        e.name.toLowerCase().includes(q) ||
        e.engineer_code.toLowerCase().includes(q) ||
        (e.wecom_userid || '').toLowerCase().includes(q) ||
        (e.home_business || '').toLowerCase().includes(q) ||
        (e.department || '').toLowerCase().includes(q) ||
        dPath.toLowerCase().includes(q) ||
        e.job_role.toLowerCase().includes(q) ||
        (Array.isArray(e.skill_tags) &&
          e.skill_tags.some(
            (t: string) =>
              t.toLowerCase().includes(q) ||
              (tagCategoryMap.get(t) || '').toLowerCase().includes(q)
          ))
      );
    }
    return true;
  };

  const matchesDeptFilter = (e: any) => {
    if (selectedDept === 'ALL') return true;
    const ids = deptInfo.engDeptIdsMap.get(Number(e.id)) || [];
    if (selectedDept === 'UNBOUND') return ids.length === 0;
    const node = deptInfo.nodeMap.get(selectedDept);
    if (!node) return true;
    return ids.some((did) => node.subtreeIds.has(did));
  };

  const sidebarEngineers = engineers.filter(
    (e) => matchesSearchAndAttrs(e) && matchesStatusFilter(e, statusFilter)
  );

  const baseFiltered = engineers.filter((e) => matchesSearchAndAttrs(e) && matchesDeptFilter(e));

  const statusCounts = [...ENGINEER_STATUSES, '已停用'].reduce<Record<string, number>>((acc, st) => {
    acc[st] = baseFiltered.filter((e) => matchesStatusFilter(e, st)).length;
    return acc;
  }, {});

  const filtered = baseFiltered.filter((e) => matchesStatusFilter(e, statusFilter));
  const ENG_PAGE_SIZE = 15;
  const engMaxPage = Math.max(0, Math.ceil(filtered.length / ENG_PAGE_SIZE) - 1);
  const engSafePage = Math.min(engPage, engMaxPage);
  const pagedEngineers = filtered.slice(
    engSafePage * ENG_PAGE_SIZE,
    (engSafePage + 1) * ENG_PAGE_SIZE
  );

  return (
    <>
      <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold text-slate-900">
            {user.role === 'engineer' ? '我的能力与绩效档案' : '工程师资源档案与能力画像'}
          </h2>
          <p className="text-sm text-slate-500 mt-0.5">
            全员皆可调配：Core 核心资源优先保障归属业务（跨业务触发软预警），浮动资源按需灵活指派与自主认领
          </p>
        </div>
        {canCreate && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() =>
                downloadCsv('/api/engineers/import-template', 'engineers_import_template.csv').catch(
                  (err: any) => setPageErr(err?.message || '下载导入模板失败')
                )
              }
              className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-xs font-medium rounded-lg cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" />
              <span>下载导入模板</span>
            </button>
            <button
              onClick={() => {
                setImportResult(null);
                setImportCsvText('');
                setImportFileName('');
                setShowImportModal(true);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium rounded-lg cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>一键导入档案</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setTagLibErr('');
                setNewGroupName('');
                setEditingGroupId(null);
                setEditingTagId(null);
                setShowTagModal(true);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-xs font-medium rounded-lg cursor-pointer"
            >
              <Tag className="w-3.5 h-3.5 text-indigo-600" />
              <span>标签库管理</span>
            </button>
            <button
              onClick={openCreate}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium rounded-lg cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>新增工程师档案</span>
            </button>
          </div>
        )}
      </div>

      {pageErr && (
        <div className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs">
          <span>{pageErr}</span>
          <button type="button" onClick={() => setPageErr('')} className="underline cursor-pointer shrink-0">
            关闭
          </button>
        </div>
      )}
      {pageNotice && (
        <div className="flex items-center justify-between gap-3 p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs">
          <span>{pageNotice}</span>
          <button type="button" onClick={() => setPageNotice('')} className="underline cursor-pointer shrink-0">
            关闭
          </button>
        </div>
      )}

      {user.role === 'engineer' ? (
        loading ? (
          <div className="bg-white rounded-xl border border-slate-200 p-8 text-center text-sm text-slate-400">
            正在加载个人能力画像与终身交付档案...
          </div>
        ) : !dossier ? (
          <div className="bg-white rounded-xl border border-slate-200 p-8 text-center space-y-3">
            <div className="text-sm text-slate-600">
              {pageErr || '暂未关联个人工程师档案或档案加载失败'}
            </div>
            <button
              type="button"
              onClick={() => void load()}
              className="px-4 py-1.5 text-xs font-medium bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg cursor-pointer"
            >
              重新加载
            </button>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4">
                <div>
                  <h3 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
                    <UserCheck className="w-5 h-5 text-indigo-600" />
                    <span>{dossier.engineer.name} · 个人能力与终身交付档案</span>
                  </h3>
                  <p className="text-xs text-slate-500 mt-1">
                    {dossier.engineer.engineer_code} · {dossier.engineer.job_role}（{dossier.engineer.exp_level}）·
                    单价 {fmtMoney(dossier.engineer.standard_rate)}/h ·{' '}
                    {dossier.engineer.resource_type === 'CORE'
                      ? `Core 核心（${dossier.engineer.home_business}）`
                      : '浮动弹性资源'} · {dossier.engineer.attendanceStatus || dossier.engineer.status}
                    {dossier.engineer.occupancyStatus &&
                    dossier.engineer.occupancyStatus !== '休假' &&
                    dossier.engineer.occupancyStatus !== '已停用'
                      ? ` · ${dossier.engineer.occupancyStatus}`
                      : ''}
                  </p>
                  <p className="text-xs text-slate-400 mt-1">
                    入职日期：{dossier.engineer.hire_date} · 联系信息：{dossier.engineer.contact || '-'}
                    {dossier.engineer.notes ? ` · 备注：${dossier.engineer.notes}` : ''}
                  </p>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {(dossier.engineer.skill_tags || []).map((tag: string) => (
                    <span
                      key={tag}
                      className="text-xs px-2 py-0.5 bg-indigo-50 text-indigo-700 border border-indigo-200 rounded-full"
                    >
                      {tag}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-center">
                <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                  <div className="text-[11px] text-slate-500">累计有效工时</div>
                  <div className="text-base font-bold text-slate-900 mt-0.5 tabular-nums">
                    {dossier.engineer.effectiveHoursTotal} h
                  </div>
                </div>
                <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                  <div className="text-[11px] text-slate-500">阶段节点准时率</div>
                  <div className="text-base font-bold text-teal-600 mt-0.5 tabular-nums">
                    {dossier.engineer.stageNodeOnTimeRate === null || dossier.engineer.stageNodeOnTimeRate === undefined
                      ? '-'
                      : fmtPct(dossier.engineer.stageNodeOnTimeRate)}
                  </div>
                  <div className="text-[10px] text-slate-400">
                    准时 {dossier.engineer.stageNodeOnTimeCount ?? 0} · 逾期 {dossier.engineer.stageNodeOverdueCount ?? 0}
                  </div>
                </div>
                <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                  <div className="text-[11px] text-slate-500">D3 准时率</div>
                  <div className="text-base font-bold text-emerald-600 mt-0.5 tabular-nums">
                    {dossier.engineer.d3AchievementRate === null || dossier.engineer.d3AchievementRate === undefined
                      ? '-'
                      : fmtPct(dossier.engineer.d3AchievementRate)}
                  </div>
                </div>
                <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                  <div className="text-[11px] text-slate-500">近3月盈亏</div>
                  <div className="text-base font-bold text-indigo-600 mt-0.5 tabular-nums">
                    {dossier.engineer.recentThreeMonthProfit === undefined
                      ? '—'
                      : fmtMoney(dossier.engineer.recentThreeMonthProfit)}
                  </div>
                </div>
                <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                  <div className="text-[11px] text-slate-500">DCN 质量成本</div>
                  <div className="text-base font-bold text-rose-600 mt-0.5 tabular-nums">
                    {dossier.engineer.dcnTotalCost === undefined
                      ? '—'
                      : fmtMoney(dossier.engineer.dcnTotalCost)}
                  </div>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-3">
                <h4 className="text-sm font-semibold text-slate-800">
                  参与项目履历 ({dossier.projects.length})
                </h4>
                {dossier.projects.length === 0 ? (
                  <div className="text-xs text-slate-400">暂无参与项目记录</div>
                ) : (
                  <div className="space-y-2">
                    {dossier.projects.map((p: any) => (
                      <div
                        key={p.id}
                        className="flex flex-wrap items-center justify-between gap-2 p-3 bg-slate-50 rounded-lg border border-slate-200 text-xs"
                      >
                        <div>
                          <div className="font-medium text-slate-900">
                            {p.project_name}（{p.project_category}）
                          </div>
                          <div className="text-slate-500 mt-0.5">
                            组内角色：{p.member_role} · 承担岗位：{p.assigned_job_role} · 状态：{p.member_status}
                          </div>
                        </div>
                        <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700 shrink-0">
                          {p.current_stage}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-3">
                <h4 className="text-sm font-semibold text-slate-800">
                  月度结算记录 ({dossier.settlements.length})
                </h4>
                {dossier.settlements.length === 0 ? (
                  <div className="text-xs text-slate-400">暂无月度结算记录</div>
                ) : (
                  <div className="overflow-x-auto border border-slate-200 rounded-lg">
                    <table className="w-full min-w-[540px] text-xs text-left">
                      <thead className="bg-slate-50 border-b border-slate-200">
                        <tr>
                          <th className="px-3 py-2">月份</th>
                          <th className="px-3 py-2">有效/考勤</th>
                          <th className="px-3 py-2">利用率</th>
                          <th className="px-3 py-2">月度盈亏</th>
                          <th className="px-3 py-2">等级</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {dossier.settlements.map((s: any) => (
                          <tr key={s.id}>
                            <td className="px-3 py-2 font-mono">{s.month_code}</td>
                            <td className="px-3 py-2 tabular-nums">
                              {s.effective_project_hours} / {s.attendance_available_hours}h
                            </td>
                            <td className="px-3 py-2 tabular-nums">{fmtPct(s.utilization_rate)}</td>
                            <td
                              className={`px-3 py-2 font-semibold tabular-nums ${
                                s.monthly_profit >= 0 ? 'text-emerald-600' : 'text-rose-600'
                              }`}
                            >
                              {fmtMoney(s.monthly_profit)}
                            </td>
                            <td className="px-3 py-2 font-bold">{s.grade}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-3">
              <h4 className="text-sm font-semibold text-slate-800">
                投诉、LOP 与 DCN 质量归档 ({dossier.qualityRecords.length})
              </h4>
              {dossier.qualityRecords.length === 0 ? (
                <div className="text-xs text-slate-400">暂无质量异常记录</div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  {dossier.qualityRecords.map((q: any) => (
                    <div key={q.id} className="p-3 bg-rose-50/50 border border-rose-200 rounded-lg text-xs">
                      <div className="flex justify-between font-medium text-rose-900">
                        <span>
                          [{q.record_type}] {q.project_name}
                        </span>
                        <span>{q.occur_date}</span>
                      </div>
                      <p className="text-slate-700 mt-1">{q.description}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )
      ) : (
      <div className={showDeptTree ? 'grid grid-cols-1 xl:grid-cols-[276px_minmax(0,1fr)] gap-4 items-start' : 'space-y-4'}>
        {showDeptTree && (
          <EngineerDeptTreeSidebar
            engineers={sidebarEngineers}
            departments={orgDepts}
            engineerDeptMap={orgEngineerDeptMap}
            selectedDept={selectedDept}
            onSelectDept={(val) => {
              setSelectedDept(val);
              setEngPage(0);
            }}
            onRefreshOrgTree={handleRefreshOrgTree}
            refreshingOrg={refreshingOrg}
            orgSource={orgSource}
            orgUpdatedAt={orgUpdatedAt}
          />
        )}
        <div className="min-w-0 space-y-4">
          <div className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="relative flex-1 min-w-[200px]">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setEngPage(0);
                  }}
                  placeholder="搜索姓名、工号、部门、岗位、业务线或标签..."
                  className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-300 rounded-lg"
                />
              </div>
              <select
                value={roleFilter}
                onChange={(e) => {
                  setRoleFilter(e.target.value);
                  setEngPage(0);
                }}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部岗位</option>
                {JOB_ROLES.map((r) => (
                  <option key={r} value={r}>{r}</option>
                ))}
              </select>
              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setEngPage(0);
                }}
                className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
              >
                <option value="">全部状态 ({baseFiltered.length})</option>
                {ENGINEER_STATUSES.map((s) => (
                  <option key={s} value={s}>
                    {s} ({statusCounts[s] ?? 0})
                  </option>
                ))}
                <option value="已停用">已停用 ({statusCounts['已停用'] ?? 0})</option>
              </select>
              {(tagGroups.length > 0 || engineerTags.length > 0) && (
                <select
                  value={tagFilter}
                  onChange={(e) => {
                    setTagFilter(e.target.value);
                    setEngPage(0);
                  }}
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white max-w-[180px]"
                >
                  <option value="">全部标签</option>
                  {tagGroups.map((g) => (
                    <optgroup key={g.id} label={g.name}>
                      <option value={`GROUP:${g.name}`}>【全组】{g.name}</option>
                      {g.tags.map((t) => (
                        <option key={t.id} value={`TAG:${t.name}`}>
                          {t.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              )}
              <button
                type="button"
                onClick={() =>
                  setShowDeptTree((prev) => {
                    const next = !prev;
                    localStorage.setItem('ers_eng_dept_tree_open', next ? '1' : '0');
                    return next;
                  })
                }
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border cursor-pointer ${
                  showDeptTree
                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                    : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                }`}
                title="展开或收起左侧企微组织架构部门树"
              >
                <Building2 className="w-3.5 h-3.5" />
                <span>企微部门树</span>
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-lg text-xs font-medium">
                  {(['ALL', 'CORE', 'FLOAT'] as const).map((t) => (
                    <button
                      key={t}
                      onClick={() => {
                        setTypeFilter(t);
                        setEngPage(0);
                      }}
                      className={`px-2.5 py-1 rounded-md cursor-pointer ${
                        typeFilter === t
                          ? 'bg-white text-slate-900 shadow-sm'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {t === 'ALL' ? '全部人员' : t === 'CORE' ? 'Core 核心' : '浮动弹性'}
                    </button>
                  ))}
                </div>
                <span className="text-xs text-slate-500 tabular-nums">
                  共 <strong className="text-slate-800">{filtered.length}</strong> 人
                </span>
              </div>

              {(selectedDept !== 'ALL' || tagFilter || search || roleFilter || statusFilter || typeFilter !== 'ALL') && (
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {selectedDept !== 'ALL' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 border border-indigo-200">
                      <Building2 className="w-3 h-3 text-indigo-600" />
                      <span className="max-w-[180px] truncate">
                        {selectedDept === 'UNBOUND'
                          ? '未关联企微部门'
                          : deptInfo.nodeMap.get(selectedDept)?.name || `部门 #${selectedDept}`}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedDept('ALL');
                          setEngPage(0);
                        }}
                        className="hover:text-indigo-500 cursor-pointer"
                        title="清除部门筛选"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  {tagFilter && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-sky-50 text-sky-800 border border-sky-200">
                      <Tag className="w-3 h-3 text-sky-600" />
                      <span>
                        {tagFilter.startsWith('GROUP:') ? `组:${tagFilter.slice(6)}` : tagFilter.slice(4)}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setTagFilter('');
                          setEngPage(0);
                        }}
                        className="hover:text-sky-500 cursor-pointer"
                        title="清除标签筛选"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setSearch('');
                      setRoleFilter('');
                      setStatusFilter('');
                      setTagFilter('');
                      setTypeFilter('ALL');
                      setSelectedDept('ALL');
                      setEngPage(0);
                    }}
                    className="px-2 py-0.5 text-slate-500 hover:text-slate-800 hover:underline cursor-pointer"
                  >
                    重置筛选
                  </button>
                </div>
              )}
            </div>
          </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm divide-y divide-slate-100">
        {loading ? (
          <div className="px-5 py-10 text-center text-sm text-slate-400">加载中...</div>
        ) : pagedEngineers.length === 0 ? (
          <div className="px-5 py-10 text-center text-sm text-slate-400">暂无匹配的工程师档案</div>
        ) : (
          pagedEngineers.map((e) => {
            const live = resolveEngineerLiveStatus(e);
            const weekDispatchH = Number(e.currentWeekDispatchHours || 0);
            const deptPathFull = deptInfo.engDeptPathMap.get(Number(e.id)) || e.department || '';
            const deptPathShort = deptInfo.engDeptShortPathMap.get(Number(e.id)) || e.department || '';
            const engTags: string[] = Array.isArray(e.skill_tags) ? e.skill_tags : [];

            return (
              <div key={e.id} className="p-4 sm:px-5 sm:py-4 hover:bg-slate-50/60 transition-colors space-y-3">
                {/* 第一行：核心档案、状态、指标与操作 */}
                <div
                  className={`flex flex-col ${
                    showDeptTree ? '2xl:flex-row 2xl:items-center' : 'xl:flex-row xl:items-center'
                  } justify-between gap-3`}
                >
                  <div className="min-w-0 flex-1 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-semibold text-slate-900">{e.name}</span>
                      <span className="text-xs font-mono px-2 py-0.5 rounded bg-slate-100 text-slate-600">
                        {e.engineer_code}
                      </span>
                      {Number(e.is_active ?? 1) === 0 && (
                        <span className="px-2 py-0.5 rounded text-[11px] bg-rose-100 text-rose-700 font-medium">
                          已停用
                        </span>
                      )}
                      {e.account_role === 'pm' && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-300">
                          PM 兼工程师
                        </span>
                      )}
                      {e.account_role === 'admin' && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-100 text-slate-700 border border-slate-300">
                          管理员兼工
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                          e.resource_type === 'CORE'
                            ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                            : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                        }`}
                      >
                        {e.resource_type === 'CORE' ? 'Core 核心' : '浮动资源'}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[11px] ${
                          live.attendance === '出差'
                            ? 'bg-sky-50 text-sky-700 border border-sky-200'
                            : live.attendance === '休假'
                              ? 'bg-amber-50 text-amber-700 border border-amber-200'
                              : live.attendance === '已停用'
                                ? 'bg-rose-50 text-rose-700 border border-rose-200'
                                : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {live.attendance}
                      </span>
                      {live.isActive && live.attendance !== '休假' && (
                        <span
                          className={`px-2 py-0.5 rounded-full text-[11px] font-medium ${
                            live.occupancy === '项目占用中'
                              ? 'bg-violet-50 text-violet-700 border border-violet-200'
                              : 'bg-teal-50 text-teal-700 border border-teal-200'
                          }`}
                        >
                          {live.occupancy}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-xs text-slate-500">
                      <span className="font-medium text-slate-700">
                        {e.job_role} · {e.exp_level}
                      </span>
                      <span className="tabular-nums font-medium text-slate-700">
                        {fmtMoney(e.standard_rate)}/h
                      </span>
                      {e.home_business && (
                        <span>
                          归属：<strong className="font-medium text-slate-700">{e.home_business}</strong>
                          {e.isCoreCrossOverWarning && (
                            <span className="ml-1.5 inline-flex items-center gap-0.5 text-rose-600 font-medium">
                              <AlertTriangle className="w-3 h-3" /> 越界 {fmtPct(e.nonHomeRatio)}
                            </span>
                          )}
                        </span>
                      )}
                      {deptPathShort && (
                        <span className="truncate max-w-[240px]" title={deptPathFull}>
                          部门：{deptPathShort}
                        </span>
                      )}
                      <span>
                        在手：
                        {(e.activeProjects || []).length > 0 ? (
                          <span className="text-slate-700 font-medium">
                            {e.activeProjects.map((p: any) => p.project_name).join('、')}
                            {weekDispatchH > 0 ? `（本周 ${weekDispatchH}h）` : ''}
                          </span>
                        ) : weekDispatchH > 0 ? (
                          <span className="text-indigo-600 font-medium">本周已派工 {weekDispatchH}h</span>
                        ) : live.attendance === '已停用' ? (
                          <span className="text-rose-500">已停用</span>
                        ) : live.attendance === '休假' ? (
                          <span className="text-amber-600">休假中</span>
                        ) : live.attendance === '出差' ? (
                          <span className="text-sky-600">出差中（暂无在组项目）</span>
                        ) : (
                          <span className="text-slate-400">待派空闲</span>
                        )}
                      </span>
                    </div>
                  </div>

                  {/* 右侧：经营/质量指标与操作按钮 */}
                  <div className="flex flex-wrap items-center justify-between gap-3 shrink-0">
                    <div
                      className={`flex flex-wrap items-center gap-4 text-xs border-slate-200 ${
                        showDeptTree ? '2xl:border-l 2xl:pl-4' : 'xl:border-l xl:pl-4'
                      }`}
                    >
                      <div className="tabular-nums min-w-[92px]">
                        <div className="text-[11px] text-slate-400">近3月盈亏 / 利用率</div>
                        {e.recentThreeMonthProfit === undefined && e.avgUtilization === undefined ? (
                          <div className="text-slate-400 mt-0.5">权限已脱敏</div>
                        ) : (
                          <div className="mt-0.5 flex items-baseline gap-1.5">
                            <span
                              className={`font-semibold ${
                                (e.recentThreeMonthProfit ?? 0) >= 0 ? 'text-emerald-600' : 'text-rose-600'
                              }`}
                            >
                              {e.recentThreeMonthProfit === undefined ? '—' : fmtMoney(e.recentThreeMonthProfit)}
                            </span>
                            <span className="text-slate-500">
                              {e.avgUtilization === undefined ? '—' : fmtPct(e.avgUtilization)}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="tabular-nums min-w-[155px]">
                        <div className="text-[11px] text-slate-400">
                          D3 {e.d3AchievementRate === null || e.d3AchievementRate === undefined ? '-' : fmtPct(e.d3AchievementRate)} · 节点{' '}
                          {e.stageNodeTotalCount > 0
                            ? `${fmtPct(e.stageNodeOnTimeRate ?? 0)}(${e.stageNodeOnTimeCount}/${e.stageNodeTotalCount})`
                            : '-'}
                        </div>
                        <div className="text-slate-500 mt-0.5">
                          投诉 {e.complaintCount} · LOP {e.repeatLopCount + e.lowLopCount} · DCN {e.dcnCount} · 返工 {e.reworkCount ?? 0}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        onClick={() => openDossier(e.id)}
                        className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg cursor-pointer"
                      >
                        <FileText className="w-3.5 h-3.5" />
                        能力履历
                      </button>
                      {canEdit && (
                        <button
                          onClick={() => openEdit(e)}
                          className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg cursor-pointer"
                        >
                          编辑
                        </button>
                      )}
                      {(user.role === 'admin' || user.role === 'hr') && Number(e.is_active ?? 1) === 1 && (
                        <button
                          type="button"
                          disabled={togglingId === e.id}
                          onClick={() => {
                            if (togglingId === e.id) return;
                            setDialogConfig({
                              title: `停用工程师「${e.name}」`,
                              description: `确认停用工程师「${e.name}（${e.engineer_code}）」吗？停用后将冻结登录账号，历史项目/工时/结算完整保留。`,
                              confirmText: '确认停用',
                              tone: 'rose',
                              onConfirm: async () => {
                                setTogglingId(e.id);
                                setPageErr('');
                                try {
                                  await apiFetch(`/api/engineers/${e.id}`, {
                                    method: 'PUT',
                                    body: JSON.stringify({ isActive: false }),
                                  });
                                  setPageNotice(`已停用工程师「${e.name}（${e.engineer_code}）」及其关联账号。`);
                                  await load();
                                } catch (err: any) {
                                  setPageErr(err?.message || '停用失败');
                                  throw err;
                                } finally {
                                  setTogglingId(null);
                                }
                              },
                            });
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium text-amber-700 bg-amber-50 hover:bg-amber-100 rounded-lg cursor-pointer disabled:opacity-50"
                        >
                          停用
                        </button>
                      )}
                      {(user.role === 'admin' || user.role === 'hr') && Number(e.is_active ?? 1) === 0 && (
                        <button
                          type="button"
                          disabled={togglingId === e.id}
                          onClick={async () => {
                            if (togglingId === e.id) return;
                            setTogglingId(e.id);
                            setPageErr('');
                            try {
                              await apiFetch(`/api/engineers/${e.id}`, {
                                method: 'PUT',
                                body: JSON.stringify({ isActive: true }),
                              });
                              setPageNotice(`已恢复启用工程师「${e.name}（${e.engineer_code}）」及其关联账号。`);
                              await load();
                            } catch (err: any) {
                              setPageErr(err?.message || '恢复启用失败');
                            } finally {
                              setTogglingId(null);
                            }
                          }}
                          className="px-2.5 py-1.5 text-xs font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 rounded-lg cursor-pointer disabled:opacity-50"
                        >
                          恢复启用
                        </button>
                      )}
                      {user.role === 'admin' && (
                        <button
                          type="button"
                          onClick={() => {
                            setDeleteTarget(e);
                            setDeleteErr('');
                            setDeleteBlockers([]);
                            setDeleteCanDeactivate(false);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-rose-700 bg-rose-50 hover:bg-rose-100 border border-rose-200 rounded-lg cursor-pointer"
                          title="仅管理员可用：若无历史业务数据可安全物理删除（不影响企微）"
                        >
                          <Trash2 className="w-3 h-3" />
                          删除
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* 第二行：独立宽幅「标签」栏 */}
                <div className="flex flex-wrap items-center gap-2 pt-2.5 border-t border-slate-100">
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 shrink-0">
                    <Tag className="w-3.5 h-3.5 text-slate-400" />
                    标签：
                  </span>
                  {engTags.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      {engTags.map((tag: string) => {
                        const cat = tagCategoryMap.get(tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            onClick={() => {
                              setTagFilter(`TAG:${tag}`);
                              setEngPage(0);
                            }}
                            title="点击按此标签筛选"
                            className="inline-flex items-center gap-1 text-xs px-2.5 py-0.5 bg-indigo-50/70 hover:bg-indigo-100 text-indigo-800 border border-indigo-200/80 rounded-full cursor-pointer transition-colors"
                          >
                            {cat && <span className="text-indigo-400">{cat}:</span>}
                            <span>{tag}</span>
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="flex items-center gap-2">
                      <span className="text-xs text-slate-400">暂无标签</span>
                      {canEdit && (
                        <button
                          type="button"
                          onClick={() => openEdit(e)}
                          className="text-xs text-indigo-600 hover:underline font-medium cursor-pointer"
                        >
                          + 添加标签
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            );
          })
        )}
        {filtered.length > ENG_PAGE_SIZE && (
          <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 border-t border-slate-100 text-xs">
            <span className="text-slate-500">共 {filtered.length} 名工程师</span>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={engSafePage === 0}
                onClick={() => setEngPage(Math.max(0, engSafePage - 1))}
                className="px-3 py-1 bg-white border border-slate-300 rounded disabled:opacity-40 cursor-pointer"
              >
                上一页
              </button>
              <span className="text-slate-600 tabular-nums">
                第 {engSafePage + 1} / {engMaxPage + 1} 页
              </span>
              <button
                type="button"
                disabled={engSafePage >= engMaxPage}
                onClick={() => setEngPage(engSafePage + 1)}
                className="px-3 py-1 bg-white border border-slate-300 rounded disabled:opacity-40 cursor-pointer"
              >
                下一页
              </button>
            </div>
          </div>
        )}
      </div>
        </div>
      </div>
      )}
      </div>

      {/* 新增/编辑弹窗 */}
      {showModal && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!submitting) setShowModal(false);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-xl max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <h3 className="text-base font-semibold text-slate-900">
                {editing ? `编辑工程师档案 · ${editing.name}` : '新增工程师资源档案'}
              </h3>
              <button onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-600 cursor-pointer">
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSave} className="p-4 sm:p-6 space-y-4 text-sm">
              {errMsg && (
                <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 rounded-lg text-xs">
                  {errMsg}
                </div>
              )}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    工程师工号 *
                  </label>
                  <input
                    required
                    value={form.engineerCode}
                    disabled={Boolean(editing)}
                    onChange={(e) => setForm({ ...form, engineerCode: e.target.value })}
                    placeholder="必填，如 800476（同时作为登录账号与企微匹配键）"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg disabled:bg-slate-100 disabled:text-slate-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">姓名 *</label>
                  <input
                    required
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                {editing && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">考勤 / 出勤状态</label>
                    <select
                      value={form.status}
                      onChange={(e) => setForm({ ...form, status: e.target.value })}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                    >
                      {ENGINEER_ATTENDANCE_STATUSES.map((s) => (
                        <option key={s} value={s}>{s}</option>
                      ))}
                    </select>
                    <p className="text-[11px] text-slate-400 mt-1">
                      「待派中 / 项目占用中」由系统按在组进行中项目与本周有效派工实时联动
                    </p>
                  </div>
                )}
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">入职日期 *</label>
                  <input
                    type="date"
                    required
                    value={form.hireDate}
                    onChange={(e) => setForm({ ...form, hireDate: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">主岗位 *</label>
                  <select
                    value={form.jobRole}
                    onChange={(e) => setForm({ ...form, jobRole: e.target.value })}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {JOB_ROLES.map((r) => (
                      <option key={r} value={r}>{r}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">职级 *</label>
                  <select
                    value={form.expLevel}
                    onChange={(e) => {
                      const lvl = e.target.value as ExpLevel;
                      setForm({
                        ...form,
                        expLevel: lvl,
                        standardRate: benchmarkMap[lvl] ?? DEFAULT_LEVEL_CONFIG[lvl].benchmarkRate,
                      });
                    }}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    {EXP_LEVELS.map((l) => (
                      <option key={l} value={l}>{l}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">资源类型 *</label>
                  <select
                    value={form.resourceType}
                    onChange={(e) =>
                      setForm({ ...form, resourceType: e.target.value as 'CORE' | 'FLOAT' })
                    }
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  >
                    <option value="CORE">Core 核心资源（定向）</option>
                    <option value="FLOAT">浮动资源（弹性）</option>
                  </select>
                </div>
                <div className={editing ? '' : 'sm:col-span-2'}>
                  <label className="block text-xs font-medium text-slate-700 mb-1">
                    等级工价 (元/h · 按职级统一)
                  </label>
                  <div className="w-full px-3 py-2 border border-slate-200 rounded-lg bg-slate-50 text-slate-700 font-semibold tabular-nums flex items-center justify-between gap-2">
                    <span>¥{benchmarkMap[form.expLevel] ?? DEFAULT_LEVEL_CONFIG[form.expLevel].benchmarkRate}/h</span>
                    <span className="text-[11px] font-normal text-slate-500">
                      折算标准单价 ¥{standardRateMap[form.expLevel] ?? calcStandardRate(DEFAULT_LEVEL_CONFIG[form.expLevel].benchmarkRate, DEFAULT_LEVEL_CONFIG[form.expLevel].targetUtilization)}/h
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400 mt-1">
                    统一按职级取值（含目标利用率折算），可在「系统设置 → 等级工价基准」调整
                  </p>
                </div>
              </div>

              {form.resourceType === 'CORE' && (
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 bg-indigo-50/60 p-3 rounded-lg border border-indigo-100">
                  <div>
                    <label className="block text-xs font-medium text-indigo-900 mb-1">
                      归属业务 / 核心客户 *
                    </label>
                    <select
                      required
                      value={form.homeBusiness}
                      onChange={(e) => setForm({ ...form, homeBusiness: e.target.value })}
                      className="w-full px-3 py-2 border border-indigo-200 rounded-lg bg-white"
                    >
                      <option value="">请选择业务线...</option>
                      {businessLines.map((b) => (
                        <option key={b.id} value={b.name}>
                          {b.name}
                        </option>
                      ))}
                      {form.homeBusiness &&
                        !businessLines.some((b) => b.name === form.homeBusiness) && (
                          <option value={form.homeBusiness}>{form.homeBusiness}</option>
                        )}
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-indigo-900 mb-1">
                      越界预警阈值（默认 0.30）
                    </label>
                    <input
                      type="number"
                      step="0.05"
                      min="0"
                      max="1"
                      value={form.coreWarningThreshold}
                      onChange={(e) =>
                        setForm({ ...form, coreWarningThreshold: Number(e.target.value) })
                      }
                      className="w-full px-3 py-2 border border-indigo-200 rounded-lg bg-white"
                    />
                  </div>
                </div>
              )}

              <div className="space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-xs font-medium text-slate-700">
                    技能标签（已选 {form.skillTags.length} 个）
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setTagLibErr('');
                      setNewGroupName('');
                      setEditingGroupId(null);
                      setEditingTagId(null);
                      setShowTagModal(true);
                    }}
                    className="inline-flex items-center gap-1 text-[11px] text-indigo-600 hover:underline font-medium cursor-pointer"
                  >
                    <Tag className="w-3 h-3" />
                    管理标签组与标签
                  </button>
                </div>

                {form.skillTags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 p-2 rounded-lg bg-indigo-50/50 border border-indigo-100">
                    {form.skillTags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] bg-indigo-600 text-white"
                      >
                        <span>{tag}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setForm({
                              ...form,
                              skillTags: form.skillTags.filter((t) => t !== tag),
                            })
                          }
                          className="hover:text-indigo-200 cursor-pointer"
                          title="移除标签"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                <div className="space-y-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50/60 max-h-52 overflow-y-auto">
                  {tagGroups.length === 0 ? (
                    <div className="text-center py-3 text-xs text-slate-400">
                      当前暂无标签组，请在下方直接输入标签组与标签名称添加，或点击右上角「管理标签组与标签」创建。
                    </div>
                  ) : (
                    tagGroups.map((g) => (
                      <div key={g.id} className="space-y-1">
                        <div className="text-[11px] font-semibold text-slate-500">{g.name}</div>
                        {g.tags.length === 0 ? (
                          <div className="text-[11px] text-slate-400 italic">（该组暂无标签，可在标签库或下方添加）</div>
                        ) : (
                          <div className="flex flex-wrap gap-1.5">
                            {g.tags
                              .filter((t) => Number(t.is_active ?? 1) !== 0)
                              .map((t) => {
                                const active = form.skillTags.includes(t.name);
                                return (
                                  <button
                                    key={t.id}
                                    type="button"
                                    onClick={() =>
                                      setForm({
                                        ...form,
                                        skillTags: active
                                          ? form.skillTags.filter((x) => x !== t.name)
                                          : [...form.skillTags, t.name],
                                      })
                                    }
                                    className={`px-2.5 py-0.5 rounded-full text-xs border cursor-pointer transition-colors ${
                                      active
                                        ? 'bg-indigo-600 text-white border-indigo-600'
                                        : 'bg-white text-slate-600 border-slate-300 hover:border-indigo-300'
                                    }`}
                                  >
                                    {t.name}
                                  </button>
                                );
                              })}
                          </div>
                        )}
                      </div>
                    ))
                  )}
                  {(() => {
                    const extraTags = form.skillTags.filter((t) => !tagCategoryMap.has(t));
                    if (extraTags.length === 0) return null;
                    return (
                      <div className="space-y-1">
                        <div className="text-[11px] font-semibold text-slate-500">其他 / 历史标签</div>
                        <div className="flex flex-wrap gap-1.5">
                          {extraTags.map((tag) => (
                            <button
                              key={tag}
                              type="button"
                              onClick={() =>
                                setForm({
                                  ...form,
                                  skillTags: form.skillTags.filter((x) => x !== tag),
                                })
                              }
                              className="px-2.5 py-0.5 rounded-full text-xs border bg-indigo-600 text-white border-indigo-600 cursor-pointer"
                            >
                              {tag}
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
                </div>

                {/* 内联快速新建标签 */}
                <div className="p-2.5 rounded-lg border border-dashed border-slate-300 bg-white space-y-1.5">
                  <div className="text-[11px] font-medium text-slate-600">+ 快速新建标签（选已有标签组或直接输入新标签组）</div>
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      list="eng-tag-groups-inline"
                      value={inlineTagCat}
                      onChange={(e) => setInlineTagCat(e.target.value)}
                      placeholder="标签组名称（如 软件技能）"
                      className="flex-1 min-w-[130px] px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                    />
                    <datalist id="eng-tag-groups-inline">
                      {tagCategories.map((c) => (
                        <option key={c} value={c} />
                      ))}
                    </datalist>
                    <input
                      type="text"
                      value={inlineTagName}
                      onChange={(e) => setInlineTagName(e.target.value)}
                      placeholder="标签名称（如 3D点云）"
                      className="flex-1 min-w-[130px] px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                    />
                    <button
                      type="button"
                      disabled={inlineTagBusy}
                      onClick={() => void handleQuickCreateTag()}
                      className="px-3 py-1.5 text-xs font-medium bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-lg cursor-pointer disabled:opacity-50 shrink-0"
                    >
                      {inlineTagBusy ? '添加中...' : '添加并选中'}
                    </button>
                  </div>
                  {inlineTagErr && <div className="text-[11px] text-rose-600">{inlineTagErr}</div>}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">联系信息</label>
                  <input
                    value={form.contact}
                    onChange={(e) => setForm({ ...form, contact: e.target.value })}
                    placeholder="手机号 / 企业微信 / 邮箱"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">备注</label>
                  <textarea
                    rows={2}
                    value={form.notes}
                    onChange={(e) => setForm({ ...form, notes: e.target.value })}
                    placeholder="专长说明、出差限制或其他补充信息"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg"
                  />
                </div>
                {!editing && (
                  <div className="space-y-2">
                    {user.role === 'admin' && (
                      <div className="p-2.5 rounded-lg border border-amber-200 bg-amber-50/70 space-y-1.5 text-xs">
                        <div className="font-semibold text-amber-900">账号开通方式（防双号选择）</div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                          <label className="flex items-center gap-1.5 px-2 py-1.5 rounded bg-white border border-amber-200 cursor-pointer">
                            <input
                              type="radio"
                              name="engAccountMode"
                              checked={form.accountMode === 'engineer'}
                              onChange={() => setForm((prev) => ({ ...prev, accountMode: 'engineer' }))}
                            />
                            <span>自动建工程师号</span>
                          </label>
                          <label className="flex items-center gap-1.5 px-2 py-1.5 rounded bg-white border border-amber-200 cursor-pointer">
                            <input
                              type="radio"
                              name="engAccountMode"
                              checked={form.accountMode === 'pm'}
                              onChange={() => setForm((prev) => ({ ...prev, accountMode: 'pm' }))}
                            />
                            <span className="font-semibold text-amber-900">一步建 PM 兼工程师</span>
                          </label>
                          <label className="flex items-center gap-1.5 px-2 py-1.5 rounded bg-white border border-amber-200 cursor-pointer">
                            <input
                              type="radio"
                              name="engAccountMode"
                              checked={form.accountMode === 'none'}
                              onChange={() => setForm((prev) => ({ ...prev, accountMode: 'none' }))}
                            />
                            <span>仅建档案(绑已有纯PM号)</span>
                          </label>
                        </div>
                        {form.accountMode === 'pm' && form.jobRole === '机械' && (
                          <div className="text-[11px] text-amber-900 font-medium">
                            提示：若以项目管理为主，建议将上方「主岗位」选为「项目工程师」。
                          </div>
                        )}
                      </div>
                    )}
                    <div className="px-3 py-2.5 rounded-lg bg-indigo-50/70 border border-indigo-200 text-xs text-indigo-900">
                      {user.role === 'admin' && form.accountMode === 'none' ? (
                        <>
                          新录入人员默认状态为<strong>「在岗 · 待派中」</strong>，本次将<strong>仅创建工程师档案（不新建登录账号）</strong>；建档后请在「系统管理 → 账号与 RBAC」编辑已有纯管理/纯 PM 账号并关联本档案。
                        </>
                      ) : (
                        <>
                          新录入人员默认状态为<strong>「在岗 · 待派中」</strong>，保存后将
                          <strong>
                            自动开通{form.accountMode === 'pm' && user.role === 'admin' ? ' PM 兼工程师' : '工程师'}登录账号
                          </strong>
                          ：登录账号 = <strong>工号</strong>，默认初始密码{' '}
                          <code className="font-mono font-semibold">123456</code>，并自动按工号/姓名关联企业微信与组织部门树。
                          {user.role !== 'admin' && (
                            <span className="block mt-1 text-[11px] text-indigo-700">
                              如需设为「PM 兼工程师」，建档后请由系统管理员在「系统管理 → 账号与 RBAC」点击该账号的「升为 PM」一键完成，不会产生重复账号。
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="flex justify-end gap-2 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 text-sm font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-60 text-white rounded-lg cursor-pointer"
                >
                  {submitting ? '保存中...' : '保存档案'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 能力画像与终身履历抽屉 */}
      {user.role !== 'engineer' && dossier && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex justify-end"
          onClick={() => setDossier(null)}
        >
          <div
            className="bg-white w-full max-w-2xl h-full overflow-y-auto shadow-2xl p-4 sm:p-6 space-y-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-4">
              <div>
                <h3 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
                  <UserCheck className="w-5 h-5 text-indigo-600" />
                  <span>
                    {dossier.engineer.name} · 个人能力与终身交付档案
                  </span>
                </h3>
                <p className="text-xs text-slate-500 mt-1">
                  {dossier.engineer.engineer_code} · {dossier.engineer.job_role}（
                  {dossier.engineer.exp_level}） · 单价 {fmtMoney(dossier.engineer.standard_rate)}/h
                </p>
                <p className="text-xs text-slate-400 mt-0.5">
                  入职日期：{dossier.engineer.hire_date} · 联系信息：{dossier.engineer.contact || '-'}
                  {dossier.engineer.notes ? ` · 备注：${dossier.engineer.notes}` : ''}
                </p>
                {Array.isArray(dossier.engineer.skill_tags) && dossier.engineer.skill_tags.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 mt-2">
                    {dossier.engineer.skill_tags.map((tag: string) => {
                      const cat = tagCategoryMap.get(tag);
                      return (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 text-[11px] px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800 border border-indigo-200"
                        >
                          {cat && <span className="text-indigo-400">{cat}:</span>}
                          <span>{tag}</span>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
              <button
                onClick={() => setDossier(null)}
                className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-center">
              <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                <div className="text-[11px] text-slate-500">累计有效工时</div>
                <div className="text-base font-bold text-slate-900 mt-0.5">
                  {dossier.engineer.effectiveHoursTotal} h
                </div>
              </div>
              <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                <div className="text-[11px] text-slate-500">D3 准时率</div>
                <div className="text-base font-bold text-emerald-600 mt-0.5">
                  {dossier.engineer.d3AchievementRate === null || dossier.engineer.d3AchievementRate === undefined ? '-' : fmtPct(dossier.engineer.d3AchievementRate)}
                </div>
              </div>
              <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                <div className="text-[11px] text-slate-500">近3月盈亏</div>
                <div className="text-base font-bold text-indigo-600 mt-0.5">
                  {dossier.engineer.recentThreeMonthProfit === undefined
                    ? '—'
                    : fmtMoney(dossier.engineer.recentThreeMonthProfit)}
                </div>
              </div>
              <div className="bg-slate-50 p-3 rounded-lg border border-slate-200">
                <div className="text-[11px] text-slate-500">DCN 质量成本</div>
                <div className="text-base font-bold text-rose-600 mt-0.5">
                  {dossier.engineer.dcnTotalCost === undefined
                    ? '—'
                    : fmtMoney(dossier.engineer.dcnTotalCost)}
                </div>
              </div>
            </div>

            <div>
              <h4 className="text-sm font-semibold text-slate-800 mb-2">参与项目履历</h4>
              <div className="space-y-2">
                {dossier.projects.map((p: any) => (
                  <div
                    key={p.id}
                    className="flex flex-wrap items-center justify-between gap-2 p-3 bg-slate-50 rounded-lg border border-slate-200 text-xs"
                  >
                    <div>
                      <div className="font-medium text-slate-900">
                        {p.project_name}（{p.project_category}）
                      </div>
                      <div className="text-slate-500 mt-0.5">
                        组内角色：{p.member_role} · 承担岗位：{p.assigned_job_role} · 状态：{p.member_status}
                      </div>
                    </div>
                    <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-700">
                      {p.current_stage}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div>
              <h4 className="text-sm font-semibold text-slate-800 mb-2">月度结算记录</h4>
              <div className="overflow-x-auto border border-slate-200 rounded-lg">
                <table className="w-full min-w-[540px] text-xs text-left">
                  <thead className="bg-slate-50 border-b border-slate-200">
                    <tr>
                      <th className="px-3 py-2">月份</th>
                      <th className="px-3 py-2">有效/考勤</th>
                      <th className="px-3 py-2">利用率</th>
                      <th className="px-3 py-2">月度盈亏</th>
                      <th className="px-3 py-2">等级</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {dossier.settlements.map((s: any) => (
                      <tr key={s.id}>
                        <td className="px-3 py-2 font-mono">{s.month_code}</td>
                        <td className="px-3 py-2">
                          {s.effective_project_hours} / {s.attendance_available_hours}h
                        </td>
                        <td className="px-3 py-2">{fmtPct(s.utilization_rate)}</td>
                        <td
                          className={`px-3 py-2 font-semibold ${
                            s.monthly_profit >= 0 ? 'text-emerald-600' : 'text-rose-600'
                          }`}
                        >
                          {fmtMoney(s.monthly_profit)}
                        </td>
                        <td className="px-3 py-2 font-bold">{s.grade}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div>
              <h4 className="text-sm font-semibold text-slate-800 mb-2">
                投诉、LOP 与 DCN 质量归档 ({dossier.qualityRecords.length})
              </h4>
              {dossier.qualityRecords.length === 0 ? (
                <div className="text-xs text-slate-400">暂无质量异常记录</div>
              ) : (
                <div className="space-y-2">
                  {dossier.qualityRecords.map((q: any) => (
                    <div key={q.id} className="p-3 bg-rose-50/50 border border-rose-200 rounded-lg text-xs">
                      <div className="flex justify-between font-medium text-rose-900">
                        <span>
                          [{q.record_type}] {q.project_name}
                        </span>
                        <span>{q.occur_date}</span>
                      </div>
                      <p className="text-slate-700 mt-1">{q.description}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 一键导入工程师档案弹窗 */}
      {showImportModal && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!importing) setShowImportModal(false);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200">
              <h3 className="text-base font-semibold text-slate-900">
                一键导入工程师资源档案（CSV）
              </h3>
              <button
                onClick={() => setShowImportModal(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4 text-xs">
              <div className="p-3 bg-slate-50 rounded-lg border border-slate-200 text-slate-600 leading-relaxed space-y-1">
                <div>1. 建议先在 <strong>「标签库管理」</strong> 建好标签组，再点 <strong>「下载导入模板」</strong>——系统会自动为每个标签组生成独立列（<code className="font-mono">标签-组名</code>）；若未建组则自动生成单列「标签」（支持 <code className="font-mono">标签组:标签名</code>）。</div>
                <div>2. <strong>工程师工号为必填项</strong>；工号已存在时更新档案，新工号自动新增入库（默认「在岗 · 待派中」）并开通账号。</div>
                <div>3. 模板中的 <code className="font-mono">EXAMPLE-*</code> 示例行会自动跳过；兼容 Excel <code className="font-mono">YYYY/M/D</code> 日期格式，也可在 Excel 中直接新增 <code className="font-mono">标签-新组名</code> 列批量建组。</div>
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1.5">选择 CSV 文件 *</label>
                <input
                  type="file"
                  accept=".csv"
                  onChange={async (e) => {
                    const inputEl = e.currentTarget;
                    const f = inputEl.files?.[0];
                    if (!f) return;
                    try {
                      setImportFileName(f.name);
                      setImportCsvText(await readCsvFileWithEncoding(f));
                    } catch (err: any) {
                      setImportResult({ error: err?.message || '读取 CSV 文件失败' });
                    } finally {
                      inputEl.value = '';
                    }
                  }}
                  className="w-full text-xs text-slate-600 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-indigo-50 file:text-indigo-700 file:font-medium hover:file:bg-indigo-100 cursor-pointer"
                />
                {importFileName && (
                  <p className="text-[11px] text-emerald-700 mt-1">已载入文件：{importFileName}</p>
                )}
              </div>
              <div className="px-3 py-2 rounded-lg bg-indigo-50/70 border border-indigo-200 text-indigo-900 text-[11px]">
                导入后将<strong>自动为新工程师开通登录账号</strong>：账号 = <strong>工号</strong>，默认初始密码{' '}
                <code className="font-mono font-semibold">123456</code>，并自动按工号/姓名匹配企业微信与部门树。
              </div>
              {user.role === 'pm' && (
                <div className="px-3 py-2 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px]">
                  PM 仅支持批量新增工程师档案及同步建号；CSV 中已存在的工程师编号将自动跳过，不覆盖原档案。
                </div>
              )}

              {importResult && (
                <div
                  className={`p-3 rounded-lg border ${
                    importResult.error
                      ? 'bg-rose-50 border-rose-200 text-rose-700'
                      : 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  }`}
                >
                  {importResult.error ? (
                    <div>{importResult.error}</div>
                  ) : (
                    <div className="space-y-1">
                      <div className="font-semibold">
                        导入完成：新增 {importResult.inserted} 人、更新 {importResult.updated} 人、自动开户{' '}
                        {importResult.accountsCreated} 个
                        {Number(importResult.wecomBoundCount || 0) > 0
                          ? `、自动关联企微 ${importResult.wecomBoundCount} 人`
                          : ''}
                        {Number(importResult.skippedExamples || 0) > 0
                          ? `（已自动跳过 ${importResult.skippedExamples} 行模板示例）`
                          : ''}
                      </div>
                      {importResult.wecomUnmatchedNames?.length > 0 && (
                        <div className="text-amber-700 text-[11px]">
                          未匹配到企微通讯录的成员（可后续在企微同步中补绑）：
                          {importResult.wecomUnmatchedNames.join('、')}
                        </div>
                      )}
                      {importResult.errors?.length > 0 && (
                        <div className="text-amber-800 mt-1">
                          跳过异常行：
                          {importResult.errors.map((err: string, idx: number) => (
                            <div key={idx}>• {err}</div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setShowImportModal(false)}
                  className="px-4 py-2 text-slate-600 hover:bg-slate-100 rounded-lg cursor-pointer"
                >
                  关闭
                </button>
                <button
                  type="button"
                  disabled={!importCsvText || importing}
                  onClick={async () => {
                    if (importing) return;
                    setImporting(true);
                    setImportResult(null);
                    try {
                      const res = await apiFetch('/api/engineers/import-csv', {
                        method: 'POST',
                        body: JSON.stringify({
                          csvText: importCsvText,
                          autoCreateAccount: true,
                        }),
                      });
                      setImportResult(res);
                      await load();
                    } catch (err: any) {
                      setImportResult({ error: err?.message || '导入失败' });
                    } finally {
                      setImporting(false);
                    }
                  }}
                  className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
                >
                  {importing ? '导入中...' : '开始一键导入'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div
          className="m-0! fixed inset-0 bg-slate-900/50 z-50 flex items-center justify-center p-4"
          onClick={() => {
            if (!deleteBusy) setDeleteTarget(null);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl max-w-md w-full p-5 space-y-4 text-xs"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h3 className="text-sm font-semibold text-slate-900 flex items-center gap-1.5">
                <Trash2 className="w-4 h-4 text-rose-600" />
                安全物理删除工程师档案
              </h3>
              <button
                type="button"
                disabled={deleteBusy}
                onClick={() => setDeleteTarget(null)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="space-y-2 text-slate-600 leading-relaxed">
              <p>
                确定要物理删除工程师 <strong className="text-slate-900">{deleteTarget.name}</strong>（工号{' '}
                <code className="font-mono text-slate-800">{deleteTarget.engineer_code}</code>）吗？
              </p>
              <div className="p-2.5 rounded-lg bg-slate-50 border border-slate-200 text-[11px] space-y-1">
                <div>• 本操作仅清理<strong>本系统内部</strong>的工程师档案及关联工程师登录账号。</div>
                <div>• <strong>绝对不会</strong>修改或删除企业微信通讯录中的任何人员或部门数据。</div>
                <div>• 若该工程师存在任何项目、派工、报工、考勤或结算历史数据，系统将自动拦截并提示改用「停用」。</div>
              </div>
            </div>

            {deleteErr && (
              <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 space-y-2">
                <div className="font-medium">{deleteErr}</div>
                {deleteBlockers.length > 0 && (
                  <div className="flex flex-wrap gap-1.5">
                    {deleteBlockers.map((b) => (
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
                disabled={deleteBusy}
                onClick={() => setDeleteTarget(null)}
                className="px-3.5 py-2 border border-slate-300 rounded-lg text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                取消
              </button>
              {(deleteBlockers.length > 0 || deleteCanDeactivate) && Number(deleteTarget.is_active ?? 1) !== 0 && (
                <button
                  type="button"
                  disabled={deleteBusy}
                  onClick={async () => {
                    setDeleteBusy(true);
                    try {
                      await apiFetch(`/api/engineers/${deleteTarget.id}`, {
                        method: 'PUT',
                        body: JSON.stringify({ isActive: false }),
                      });
                      const nm = deleteTarget.name;
                      const cd = deleteTarget.engineer_code;
                      setDeleteTarget(null);
                      setPageNotice(`已将工程师「${nm}（${cd}）」设为停用状态，历史数据已完整保留。`);
                      await load();
                    } catch (err: any) {
                      setDeleteErr(err?.message || '停用失败');
                    } finally {
                      setDeleteBusy(false);
                    }
                  }}
                  className="px-3.5 py-2 bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
                >
                  改为直接停用
                </button>
              )}
              <button
                type="button"
                disabled={deleteBusy}
                onClick={async () => {
                  setDeleteBusy(true);
                    setDeleteErr('');
                    setDeleteBlockers([]);
                    setDeleteCanDeactivate(false);
                    try {
                      const res = await apiFetch<{
                        deletedEngineerCode: string;
                        deletedEngineerName: string;
                        deletedUsernames?: string[];
                      }>(`/api/engineers/${deleteTarget.id}`, { method: 'DELETE' });
                      setDeleteTarget(null);
                      const accHint =
                        res.deletedUsernames && res.deletedUsernames.length > 0
                          ? `（同步清理关联账号：${res.deletedUsernames.join('、')}）`
                          : '';
                      setPageNotice(
                        `已安全物理删除工程师「${res.deletedEngineerName}（${res.deletedEngineerCode}）」${accHint}，企业微信数据不受影响。`
                      );
                      await load();
                    } catch (err: any) {
                      setDeleteErr(err?.message || '物理删除失败');
                      if (Array.isArray(err?.data?.blockers)) {
                        setDeleteBlockers(err.data.blockers);
                      }
                      if (err?.data?.canDeactivate) {
                        setDeleteCanDeactivate(true);
                      }
                    } finally {
                    setDeleteBusy(false);
                  }
                }}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white font-medium rounded-lg cursor-pointer"
              >
                {deleteBusy ? '校验并删除中...' : '确认安全物理删除'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 标签库管理弹窗 */}
      {showTagModal && (
        <div
          className="m-0! fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
          onClick={() => {
            if (!tagLibBusy) setShowTagModal(false);
          }}
        >
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[88vh] flex flex-col overflow-hidden"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
              <div className="flex items-center gap-2">
                <Tag className="w-4 h-4 text-indigo-600" />
                <h3 className="text-base font-semibold text-slate-900">工程师技能标签库管理</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowTagModal(false)}
                className="text-slate-400 hover:text-slate-600 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto text-xs">
              {tagLibErr && (
                <div className="p-3 rounded-lg bg-rose-50 border border-rose-200 text-rose-700">
                  {tagLibErr}
                </div>
              )}

              <form
                onSubmit={handleCreateTagGroup}
                className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-2"
              >
                <div className="font-semibold text-slate-700">第一步：创建标签组（零预置数据，按团队需要自由分组）</div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={newGroupName}
                    onChange={(e) => setNewGroupName(e.target.value)}
                    placeholder="输入新标签组名称（如：工艺专长 / 软件能力 / 行业经验）"
                    className="flex-1 min-w-[200px] px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  />
                  <button
                    type="submit"
                    disabled={tagLibBusy}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {tagLibBusy ? '创建中...' : '+ 新建标签组'}
                  </button>
                </div>
              </form>

              <div className="space-y-3">
                {tagGroups.length === 0 ? (
                  <div className="text-center py-8 rounded-xl border border-dashed border-slate-200 text-slate-400">
                    当前暂无任何标签组与标签，请先在上方创建一个「标签组」，再在组下添加标签名称。
                  </div>
                ) : (
                  tagGroups.map((g) => {
                    const isEditingGrp = editingGroupId === g.id;
                    return (
                      <div key={g.id} className="border border-slate-200 rounded-xl overflow-hidden">
                        <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                          {isEditingGrp ? (
                            <div className="flex items-center gap-2 flex-1">
                              <input
                                type="text"
                                value={editingGroupName}
                                onChange={(e) => setEditingGroupName(e.target.value)}
                                className="flex-1 max-w-xs px-2.5 py-1 bg-white border border-indigo-300 rounded-md"
                                placeholder="标签组名称"
                              />
                              <button
                                type="button"
                                disabled={tagLibBusy}
                                onClick={() => void handleSaveEditGroup(g.id)}
                                className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-600 text-white rounded-md cursor-pointer"
                              >
                                <Check className="w-3 h-3" />
                                保存
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingGroupId(null)}
                                className="px-2.5 py-1 text-slate-600 hover:bg-slate-200/70 rounded-md cursor-pointer"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <>
                              <div className="flex items-center gap-2">
                                <span className="font-semibold text-slate-800">{g.name}</span>
                                <span className="text-[11px] text-slate-500">({g.tags.length} 个标签)</span>
                              </div>
                              {canEdit && (
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setTagLibErr('');
                                      setEditingGroupId(g.id);
                                      setEditingGroupName(g.name);
                                    }}
                                    className="inline-flex items-center gap-1 px-2 py-1 text-slate-600 hover:bg-slate-200/60 rounded cursor-pointer"
                                  >
                                    <Pencil className="w-3 h-3" />
                                    重命名组
                                  </button>
                                  <button
                                    type="button"
                                    disabled={tagLibBusy}
                                    onClick={() => void handleDeleteGroup(g)}
                                    className="inline-flex items-center gap-1 px-2 py-1 text-rose-600 hover:bg-rose-50 rounded cursor-pointer disabled:opacity-50"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                    删除组
                                  </button>
                                </div>
                              )}
                            </>
                          )}
                        </div>

                        <div className="divide-y divide-slate-100">
                          {g.tags.length === 0 ? (
                            <div className="px-3.5 py-3 text-slate-400 text-[11px]">
                              该标签组下暂无标签，请在下方输入标签名称添加
                            </div>
                          ) : (
                            g.tags.map((t) => {
                              const isEditingRow = editingTagId === t.id;
                              return (
                                <div
                                  key={t.id}
                                  className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2"
                                >
                                  {isEditingRow ? (
                                    <div className="flex flex-wrap items-center gap-2 flex-1">
                                      <select
                                        value={editingTagGroupId}
                                        onChange={(e) => setEditingTagGroupId(Number(e.target.value))}
                                        className="px-2.5 py-1 border border-indigo-300 rounded-md bg-white"
                                      >
                                        {tagGroups.map((opt) => (
                                          <option key={opt.id} value={opt.id}>{opt.name}</option>
                                        ))}
                                      </select>
                                      <input
                                        type="text"
                                        value={editingTagName}
                                        onChange={(e) => setEditingTagName(e.target.value)}
                                        className="w-40 px-2.5 py-1 border border-indigo-300 rounded-md"
                                        placeholder="标签名称"
                                      />
                                      <button
                                        type="button"
                                        disabled={tagLibBusy}
                                        onClick={() => void handleSaveEditTag(t.id)}
                                        className="inline-flex items-center gap-1 px-2.5 py-1 bg-indigo-600 text-white rounded-md cursor-pointer"
                                      >
                                        <Check className="w-3 h-3" />
                                        保存
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => setEditingTagId(null)}
                                        className="px-2.5 py-1 text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
                                      >
                                        取消
                                      </button>
                                    </div>
                                  ) : (
                                    <>
                                      <div className="flex items-center gap-2">
                                        <span className="px-2.5 py-0.5 rounded-full bg-indigo-50 text-indigo-800 border border-indigo-200 font-medium">
                                          {t.name}
                                        </span>
                                        <span className="text-[11px] text-slate-400 tabular-nums">
                                          {t.inUseCount ?? 0} 人使用
                                        </span>
                                      </div>
                                      {canEdit && (
                                        <div className="flex items-center gap-2">
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setTagLibErr('');
                                              setEditingTagId(t.id);
                                              setEditingTagGroupId(g.id);
                                              setEditingTagName(t.name);
                                            }}
                                            className="inline-flex items-center gap-1 px-2 py-1 text-slate-600 hover:bg-slate-100 rounded cursor-pointer"
                                          >
                                            <Pencil className="w-3 h-3" />
                                            编辑
                                          </button>
                                          <button
                                            type="button"
                                            disabled={tagLibBusy}
                                            onClick={() => void handleDeleteTagInLib(t)}
                                            className="inline-flex items-center gap-1 px-2 py-1 text-rose-600 hover:bg-rose-50 rounded cursor-pointer disabled:opacity-50"
                                          >
                                            <Trash2 className="w-3 h-3" />
                                            删除
                                          </button>
                                        </div>
                                      )}
                                    </>
                                  )}
                                </div>
                              );
                            })
                          )}
                        </div>

                        <div className="px-3.5 py-2 bg-slate-50/70 border-t border-slate-100 flex items-center gap-2">
                          <input
                            type="text"
                            value={groupTagDrafts[g.id] || ''}
                            onChange={(e) =>
                              setGroupTagDrafts((prev) => ({ ...prev, [g.id]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                void handleAddTagUnderGroup(g.id);
                              }
                            }}
                            placeholder={`在「${g.name}」下新增标签名称...`}
                            className="flex-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-md"
                          />
                          <button
                            type="button"
                            disabled={tagLibBusy}
                            onClick={() => void handleAddTagUnderGroup(g.id)}
                            className="px-3 py-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-medium rounded-md cursor-pointer disabled:opacity-50 shrink-0"
                          >
                            + 添加标签
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div className="px-5 py-3 border-t border-slate-200 flex justify-end bg-slate-50">
              <button
                type="button"
                disabled={tagLibBusy}
                onClick={() => { if (!tagLibBusy) setShowTagModal(false); }}
                className="px-4 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer disabled:opacity-40"
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
      <ActionDialog config={dialogConfig} onClose={() => setDialogConfig(null)} />
    </>
  );
};
