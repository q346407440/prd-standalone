import {
  Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
} from 'react';
import '../../../shared/styles/prd-table.css';
import '../../../shared/styles/prd-section.css';
import './styles/prd.css';
import './styles/prd-annotations.css';
import './styles/prd-overview.css';
import './styles/prd-page-edit.css';
import { loadPrdBlocks } from './prd-preserve.js';
import { createDocSession, saveDocSession } from './prd-persist.js';
import { normalizePrdMdForLoad } from './prd-md-normalize.js';
import { buildChapterIndex } from './prd-chapter-anchor.js';
import {
  extractPrdSnippetForCopy,
  formatPrdCopyPathAndSnippet,
} from './prd-md-cursor-ref.js';
import { PrdCopyPathSnippetContext } from './prd-copy-path-snippet-context.jsx';
import { emitPrdToast, PRD_TOAST_EVENT } from './prd-toast.js';
import {
  buildStandalonePrdExport,
  buildNativeMdPrdExport,
  buildNativeMdFileTree,
  downloadStandalonePrdExport,
  saveStandalonePrdExportToDirectory,
} from './prd-export.js';
import { isEmptyOrderedListMd } from './prd-list-utils.js';
import { buildCropBase64, buildFocusBase64, loadImageElement } from './prd-annotation-images.js';
import { measurePrdTask, recordPrdInteraction } from './prd-performance.js';
import {
  buildDerivedAssetNames,
  buildTableBindings,
  createEmptyAnnotationsDoc,
  getUsageRegions,
  markCellSource,
  mergeAnnotationSettingsWithLocalStorage,
  normalizeAnnotationsDoc,
  persistRegionFormDefaultsFromRegions,
  reconcileAnnotationsWithBlocks,
  setCellChangeIntent,
  setCellPendingConfirm,
  setCellPendingConfirmNote,
  updateAssetMetadata,
  updateUsageMetadata,
  upsertDerivedAsset,
  upsertUsageRegions,
} from './prd-annotations.js';
import {
  DEFAULT_PRD_SLUG,
  PRD_CURSOR_REF_REPO_FOLDER,
  TOC_OPEN_STORAGE_KEY,
  PERSIST_DEBOUNCE_MS,
  TOAST_EXIT_MS,
  ACTIONBAR_OPEN_DELAY_MS,
  ACTIONBAR_SWITCH_DELAY_MS,
  ACTIONBAR_CLOSE_DELAY_MS,
  PRD_EVENTS_API,
  ENABLE_IMAGE_ANNOTATION_UI,
  ENABLE_TABLE_CELL_ANNOTATION_UI,
} from './prd-constants.js';
import {
  slugToMdPath,
  genId,
  stripInlineMarkdownForTocDisplay,
} from './prd-utils.js';
import { ActiveSlugProvider } from './active-slug-context.jsx';
import {
  fetchPrdMd,
  savePrdMd,
  fetchPrdMeta,
  savePrdMeta,
  fetchPrdAnnotations,
  savePrdAnnotations,
  saveAnnotationAsset,
  deleteAnnotationAsset,
  deletePrdImage,
  keepPrdConflictCopy,
  fetchActiveDoc,
  fetchDocList,
  exportPrdPdf,
  syncNativeMdToDirectory,
} from './prd-api.js';
import {
  SOURCE_TREE_SYNC_ASSET_DIR_NAME,
  SOURCE_TREE_SYNC_MD_FILE_NAME,
} from './components/modals/source-tree-sync-shared.js';
import {
  readPersistedViewportSnapshot,
  persistViewportSnapshot,
  reconcileLoadedBlockIds,
  captureViewportSnapshot,
  restoreViewportSnapshot,
} from './prd-viewport-snapshot.js';
import {
  makeDefaultBlock,
  cloneBlockWithNewId,
  globalSelectionForDuplicatedBlock,
  makePrdSectionTemplateBlocks,
  reconcileTightJoinPrevForParagraphRuns,
  getBlockMd,
  setBlockMd,
  isMainDocTextListBlock,
  renumberMainDocTextListAt,
  renumberMainDocTextListFrom,
  maybeRenumberMainDocTextListAt,
} from './prd-block-operations.js';
import {
  getBlockSelectionPerfKey,
  getRowBindingsPerfKey,
  getBlockImageMetaPerfKey,
  getBlockMermaidMetaPerfKey,
  getBlockMindmapMetaPerfKey,
  getTableAnnotationsPerfKey,
} from './prd-perf-keys.js';
import { renderMermaidSvgForExport } from './components/renderers/mermaid-renderer-utils.js';
import { renderMindmapSvgForExport } from './components/renderers/mindmap-renderer-utils.js';
import {
  getEnterCurrentMarkdown,
  getEnterNextMarkdown,
  hasExplicitEnterNextMarkdown,
} from './components/renderers/element-renderer-utils.js';
import { BlockCanvas } from './components/BlockCanvas.jsx';
import { OutlineSidebar } from './components/OutlineSidebar.jsx';
import { PrdToolbar } from './components/PrdToolbar.jsx';
import { DeleteConfirmModal } from './components/modals/DeleteConfirmModal.jsx';
import { ToastViewport } from './components/ToastViewport.jsx';

const EMPTY_ANNOTATIONS_DOC = createEmptyAnnotationsDoc();
const EMPTY_MERMAID_META = { mermaidViewModes: {}, mermaidWidths: {} };
const EMPTY_MINDMAP_META = { mindmapViewModes: {}, mindmapWidths: {} };

const PrdAnnotationModalLazy = lazy(() => import('./PrdAnnotationModal.jsx').then((mod) => ({
  default: mod.PrdAnnotationModal,
})));

const EMPTY_ROW_BINDINGS = [];

let _toastSeq = 0;


// ─── 主頁面 ──────────────────────────────────────────────────────────────────

export function PrdPage() {
  const [activeSlug, setActiveSlug] = useState(DEFAULT_PRD_SLUG);
  const activeSlugRef = useRef(DEFAULT_PRD_SLUG);
  const activeMdPathRef = useRef(slugToMdPath(DEFAULT_PRD_SLUG));
  const [blocks, setBlocks] = useState(null);
  const [loadErr, setLoadErr] = useState('');
  const [toasts, setToasts] = useState([]);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [activeActionBlockId, setActiveActionBlockId] = useState(null);
  const [activeInsertMenuOwnerId, setActiveInsertMenuOwnerId] = useState(null);
  const activeActionBlockIdRef = useRef(null);
  const activeInsertMenuOwnerIdRef = useRef(null);
  const actionbarOpenTimerRef = useRef(null);
  const actionbarCloseTimerRef = useRef(null);
  const pendingActionbarBlockIdRef = useRef(null);
  const hoveredActionBlockIdRef = useRef(null);
  /** 全局唯一 UI 选中（文本 / 表格 / 链接等）；与 Block 操作条互斥 */
  const [globalSelection, setGlobalSelection] = useState(null);
  const globalSelectionRef = useRef(null);
  /** Enter 新增 Block 後要聚焦的 blockId */
  const [focusBlockId, setFocusBlockId] = useState(null);
  const [isTocOpen, setIsTocOpen] = useState(() => {
    if (typeof window === 'undefined') return false;
    return window.localStorage.getItem(TOC_OPEN_STORAGE_KEY) === '1';
  });
  const [activeTocId, setActiveTocId] = useState(null);
  const [isExporting, setIsExporting] = useState(false);
  const [isExportingNativeMd, setIsExportingNativeMd] = useState(false);
  const [isExportingPdf, setIsExportingPdf] = useState(false);
  const [isSyncingSourceTree, setIsSyncingSourceTree] = useState(false);
  const isPdfExportMode = useMemo(() => {
    if (typeof window === 'undefined') return false;
    return new URLSearchParams(window.location.search).get('pdf') === '1';
  }, []);
  /** 按 slug 关闭自动备份（仅内存；刷新页面后清空，全部恢复为开启） */
  const [autoBackupOffBySlug, setAutoBackupOffBySlug] = useState({});
  /** 外部更新 annotations 或 public/prd 图片时递增，用于 /<prd>/ 图 URL 缓存穿透 */
  const [prdAssetCacheBust, setPrdAssetCacheBust] = useState(0);
  /** 图片宽度 sidecar：{ [imgSrc]: widthPx }，存 prd.meta.json */
  const [imageMeta, setImageMeta] = useState({});
  const imageMetaRef = useRef({});
  const metaDebounceRef = useRef(null);
  const [mermaidMeta, setMermaidMeta] = useState({ mermaidViewModes: {}, mermaidWidths: {} });
  const mermaidMetaRef = useRef({ mermaidViewModes: {}, mermaidWidths: {} });
  const [mindmapMeta, setMindmapMeta] = useState({ mindmapViewModes: {}, mindmapWidths: {} });
  const mindmapMetaRef = useRef({ mindmapViewModes: {}, mindmapWidths: {} });
  const [annotationsDoc, setAnnotationsDoc] = useState(createEmptyAnnotationsDoc());
  const annotationsRef = useRef(createEmptyAnnotationsDoc());
  const annotationsReadyRef = useRef(false);
  const [annotationModalState, setAnnotationModalState] = useState(null);
  /** 现在打开的这篇文档，见 prd-persist.js */
  const docSessionRef = useRef(null);
  const blocksRef = useRef(null);
  const persistDebounceRef = useRef(null);
  const persistRunningRef = useRef(false);
  /** 排队等保存的 { session, blocks } */
  const persistQueueRef = useRef(null);
  const runPersistAsyncRef = useRef(null);
  const hasPendingLocalChangesRef = useRef(false);
  /** 磁盘上有新内容，但正在打字，等光标离开再载入 */
  const reloadWhenIdleRef = useRef(false);
  const viewportPersistTimerRef = useRef(null);
  const toastTimersRef = useRef(new Map());
  const blockRefs = useRef({});
  const contentScrollRef = useRef(null);
  const pendingViewportRestoreRef = useRef(null);
  const tocScrollFrameRef = useRef(null);
  const tocUpdateStampRef = useRef(0);
  const pendingTocTargetRef = useRef(null);
  const autoCreatedOrderedSeedIdsRef = useRef(new Set());
  const clearFocusBlockId = useCallback(() => setFocusBlockId(null), []);
  const clearAutoCreatedOrderedSeed = useCallback((blockId) => {
    if (!blockId) return;
    autoCreatedOrderedSeedIdsRef.current.delete(blockId);
  }, []);

  const clearPendingActionbarOpen = useCallback((blockId = null) => {
    if (blockId != null && pendingActionbarBlockIdRef.current !== blockId) return;
    if (actionbarOpenTimerRef.current) clearTimeout(actionbarOpenTimerRef.current);
    actionbarOpenTimerRef.current = null;
    if (blockId == null || pendingActionbarBlockIdRef.current === blockId) {
      pendingActionbarBlockIdRef.current = null;
    }
  }, []);

  const clearPendingActionbarClose = useCallback(() => {
    if (actionbarCloseTimerRef.current) clearTimeout(actionbarCloseTimerRef.current);
    actionbarCloseTimerRef.current = null;
  }, []);

  const setHoveredActionBlockId = useCallback((blockId) => {
    hoveredActionBlockIdRef.current = blockId || null;
  }, []);

  const clearHoveredActionBlockId = useCallback((blockId) => {
    if (!blockId || hoveredActionBlockIdRef.current !== blockId) return;
    hoveredActionBlockIdRef.current = null;
  }, []);

  const clearActionbarState = useCallback(() => {
    clearPendingActionbarOpen();
    clearPendingActionbarClose();
    setActiveActionBlockId(null);
  }, [clearPendingActionbarOpen, clearPendingActionbarClose]);

  const closeInsertMenu = useCallback((ownerId = null) => {
    if (ownerId != null && activeInsertMenuOwnerIdRef.current !== ownerId) return;
    setActiveInsertMenuOwnerId(null);
  }, []);

  const openInsertMenu = useCallback((ownerId, { preserveActionbarBlockId = null } = {}) => {
    clearPendingActionbarOpen();
    clearPendingActionbarClose();
    setGlobalSelection(null);
    setActiveInsertMenuOwnerId(ownerId);
    if (preserveActionbarBlockId != null) setActiveActionBlockId(preserveActionbarBlockId);
    else setActiveActionBlockId(null);
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && activeEl !== document.body) {
      activeEl.blur();
    }
  }, [clearPendingActionbarClose, clearPendingActionbarOpen]);

  const requestActionbarOpen = useCallback((blockId, { immediate = false } = {}) => {
    if (!blockId) return;
    if (activeInsertMenuOwnerIdRef.current != null && activeActionBlockIdRef.current !== blockId) return;
    clearPendingActionbarClose();
    const activeId = activeActionBlockIdRef.current;
    if (activeId === blockId) {
      clearPendingActionbarOpen(blockId);
      return;
    }
    const delay = immediate ? 0 : activeId ? ACTIONBAR_SWITCH_DELAY_MS : ACTIONBAR_OPEN_DELAY_MS;
    clearPendingActionbarOpen();
    pendingActionbarBlockIdRef.current = blockId;
    const activate = () => {
      if (pendingActionbarBlockIdRef.current !== blockId) return;
      const sel = globalSelectionRef.current;
      const selectionInThisBlock = Boolean(sel && sel.blockId === blockId);
      const hoverIntentInThisBlock = hoveredActionBlockIdRef.current === blockId;
      if (!hoverIntentInThisBlock && activeInsertMenuOwnerIdRef.current !== blockId && !selectionInThisBlock) {
        pendingActionbarBlockIdRef.current = null;
        actionbarOpenTimerRef.current = null;
        return;
      }
      pendingActionbarBlockIdRef.current = null;
      actionbarOpenTimerRef.current = null;
      recordPrdInteraction('hover-actionbar-open', { blockId, delay });
      setActiveActionBlockId(blockId);
    };
    if (delay === 0) {
      activate();
      return;
    }
    actionbarOpenTimerRef.current = setTimeout(activate, delay);
  }, [clearPendingActionbarClose, clearPendingActionbarOpen]);

  /** 寫入選區後下一個 microtask 再開操作欄，避免與 ref / 子元件 effect 順序競態 */
  const setGlobalSelectionWithActionbar = useCallback((sel) => {
    setGlobalSelection(sel);
    if (sel && sel.blockId) {
      queueMicrotask(() => {
        requestActionbarOpen(sel.blockId, { immediate: true });
      });
    }
  }, [requestActionbarOpen]);

  const requestActionbarClose = useCallback((blockId, { immediate = false } = {}) => {
    if (!blockId) return;
    clearPendingActionbarOpen(blockId);
    clearPendingActionbarClose();
    const close = () => {
      actionbarCloseTimerRef.current = null;
      setActiveActionBlockId((curr) => (curr === blockId ? null : curr));
    };
    if (immediate) {
      close();
      return;
    }
    actionbarCloseTimerRef.current = setTimeout(close, ACTIONBAR_CLOSE_DELAY_MS);
  }, [clearPendingActionbarClose, clearPendingActionbarOpen]);

  const keepActionbarOpen = useCallback((blockId) => {
    if (!blockId) return;
    if (activeInsertMenuOwnerIdRef.current != null && activeActionBlockIdRef.current !== blockId) return;
    clearPendingActionbarOpen();
    clearPendingActionbarClose();
    if (activeActionBlockIdRef.current !== blockId) {
      setActiveActionBlockId(blockId);
    }
  }, [clearPendingActionbarClose, clearPendingActionbarOpen]);

  const clearUiSelection = useCallback(() => {
    setGlobalSelection(null);
    closeInsertMenu();
    clearActionbarState();
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && activeEl !== document.body) {
      activeEl.blur();
    }
  }, [clearActionbarState, closeInsertMenu]);

  useEffect(() => {
    blocksRef.current = blocks;
  }, [blocks]);

  /** 與 globalSelection 同步；須在 render 內更新，避免子元件 useEffect 早於父層 effect 而讀到舊值 */
  globalSelectionRef.current = globalSelection;

  const saveViewportSnapshot = useCallback(() => {
    const snapshot = captureViewportSnapshot(
      blocksRef.current,
      blockRefs.current,
      contentScrollRef.current,
    );
    persistViewportSnapshot(snapshot, activeSlugRef.current);
  }, []);

  const scheduleViewportSnapshotPersist = useCallback(() => {
    if (viewportPersistTimerRef.current) clearTimeout(viewportPersistTimerRef.current);
    viewportPersistTimerRef.current = setTimeout(() => {
      viewportPersistTimerRef.current = null;
      saveViewportSnapshot();
    }, 140);
  }, [saveViewportSnapshot]);

  useLayoutEffect(() => {
    if (!blocks?.length) return;
    const snapshot = pendingViewportRestoreRef.current;
    if (!snapshot) return;
    const container = contentScrollRef.current;
    if (!container) return;
    restoreViewportSnapshot(snapshot, blocks, blockRefs.current, container);
    pendingViewportRestoreRef.current = null;
  }, [blocks]);

  useEffect(() => () => {
    if (viewportPersistTimerRef.current) clearTimeout(viewportPersistTimerRef.current);
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const handlePageHide = () => {
      if (viewportPersistTimerRef.current) {
        clearTimeout(viewportPersistTimerRef.current);
        viewportPersistTimerRef.current = null;
      }
      saveViewportSnapshot();
    };
    window.addEventListener('pagehide', handlePageHide);
    return () => {
      window.removeEventListener('pagehide', handlePageHide);
    };
  }, [saveViewportSnapshot]);

  useEffect(() => {
    activeActionBlockIdRef.current = activeActionBlockId;
  }, [activeActionBlockId]);

  useEffect(() => {
    activeInsertMenuOwnerIdRef.current = activeInsertMenuOwnerId;
  }, [activeInsertMenuOwnerId]);

  useEffect(() => () => {
    clearPendingActionbarOpen();
    clearPendingActionbarClose();
  }, [clearPendingActionbarClose, clearPendingActionbarOpen]);

  const tableBindings = useMemo(
    () => (blocks ? buildTableBindings(blocks) : { rows: [], usages: [] }),
    [blocks],
  );
  const rowBindingsByBlock = useMemo(() => {
    const grouped = new Map();
    const usageMap = new Map(
      annotationsDoc.usages.map((usage) => [usage.usageId, usage])
    );
    tableBindings.rows.forEach((row) => {
      const current = grouped.get(row.blockId) || [];
      current[row.rowIndex] = {
        ...row,
        usages: tableBindings.usages
          .filter((usage) => usage.rowKey === row.rowKey)
          .map((usage) => ({ ...usage, ...(usageMap.get(usage.usageId) || {}) })),
      };
      grouped.set(row.blockId, current);
    });
    return grouped;
  }, [annotationsDoc.usages, tableBindings.rows, tableBindings.usages]);

  const blockPerfKeysById = useMemo(() => measurePrdTask('build-block-perf-keys', () => {
    const grouped = new Map();
    const nextBlocks = blocks || [];
    for (const block of nextBlocks) {
      const rowBindings = rowBindingsByBlock.get(block.id) || EMPTY_ROW_BINDINGS;
      grouped.set(block.id, {
        selectionKey: getBlockSelectionPerfKey(block, globalSelection),
        rowBindingsKey: block.type === 'table' ? getRowBindingsPerfKey(rowBindings) : '',
        imageMetaKey: `${getBlockImageMetaPerfKey(block, imageMeta)}|bust:${prdAssetCacheBust}`,
        annotationsKey: block.type === 'table' ? getTableAnnotationsPerfKey(rowBindings, annotationsDoc) : '',
        mermaidMetaKey: getBlockMermaidMetaPerfKey(block, mermaidMeta),
        mindmapMetaKey: getBlockMindmapMetaPerfKey(block, mindmapMeta),
      });
    }
    return grouped;
  }, { blockCount: blocks?.length || 0 }), [blocks, rowBindingsByBlock, globalSelection, imageMeta, prdAssetCacheBust, annotationsDoc, mermaidMeta, mindmapMeta]);

  const commitAnnotationsDoc = useCallback(async (nextDoc, cleanupPaths = []) => {
    annotationsRef.current = nextDoc;
    setAnnotationsDoc(nextDoc);
    if (cleanupPaths.length) {
      await Promise.all(cleanupPaths.map((path) => deleteAnnotationAsset(path).catch(() => {})));
    }
    await savePrdAnnotations(nextDoc, activeSlugRef.current);
  }, []);

  useEffect(() => {
    if (!blocks || !annotationsReadyRef.current) return;
    const prevSerialized = JSON.stringify(annotationsRef.current);
    const { doc: reconciled, removedDerivedPaths } = reconcileAnnotationsWithBlocks(annotationsRef.current, blocks);
    const nextSerialized = JSON.stringify(reconciled);
    if (prevSerialized === nextSerialized && removedDerivedPaths.length === 0) return;
    void commitAnnotationsDoc(reconciled, removedDerivedPaths);
  }, [blocks, commitAnnotationsDoc]);

  const handleOpenAnnotationModal = useCallback((usage) => {
    if (!usage?.sourceImageSrc) return;
    setAnnotationModalState({ usage });
  }, []);

  const handleSaveUsageAnnotations = useCallback(async (usage, regions, imageInfo, usagePatch = {}) => {
    let nextDoc = updateAssetMetadata(annotationsRef.current, usage.sourceImageSrc, {
      width: imageInfo?.naturalWidth || 0,
      height: imageInfo?.naturalHeight || 0,
      mimeType: imageInfo?.mimeType || 'image/png',
      status: 'active',
    });
    nextDoc = updateUsageMetadata(nextDoc, usage.usageId, usagePatch);
    const previousDerived = nextDoc.derivedAssets.filter((item) => item.usageId === usage.usageId);
    const nextRegionIds = new Set(regions.map((region) => region.regionId));
    const cleanupPaths = previousDerived
      .filter((item) => !nextRegionIds.has(item.regionId))
      .flatMap((item) => [item.focusSrc, item.cropSrc].filter(Boolean));

    nextDoc = upsertUsageRegions(nextDoc, usage.usageId, regions);
    if (regions.length) {
      const image = await loadImageElement(usage.sourceImageSrc);
      for (const region of regions) {
        const names = buildDerivedAssetNames(usage.usageId, region.regionId);
        const focusBase64 = buildFocusBase64(image, region.bbox, region.label || region.title || region.regionId);
        const cropBase64 = buildCropBase64(image, region.bbox);
        await saveAnnotationAsset(names.focusFileName, focusBase64);
        await saveAnnotationAsset(names.cropFileName, cropBase64);
        nextDoc = upsertDerivedAsset(nextDoc, {
          derivedId: `derived-${region.regionId}`,
          usageId: usage.usageId,
          regionId: region.regionId,
          focusSrc: names.focusSrc,
          cropSrc: names.cropSrc,
          status: 'active',
        });
      }
    }
    await commitAnnotationsDoc(nextDoc, cleanupPaths);
    persistRegionFormDefaultsFromRegions(
      regions,
      normalizeAnnotationsDoc(nextDoc).settings,
    );
    setAnnotationModalState(null);
  }, [commitAnnotationsDoc]);

  const handleSetCellChangeIntent = useCallback((rowKey, usageId, columnKey, changeIntent) => {
    const nextDoc = setCellChangeIntent(
      annotationsRef.current,
      rowKey,
      usageId,
      columnKey,
      changeIntent,
    );
    void commitAnnotationsDoc(nextDoc);
  }, [commitAnnotationsDoc]);

  const handleSetCellPendingConfirm = useCallback((rowKey, usageId, columnKey, pendingConfirm) => {
    const nextDoc = setCellPendingConfirm(
      annotationsRef.current,
      rowKey,
      usageId,
      columnKey,
      pendingConfirm,
    );
    void commitAnnotationsDoc(nextDoc);
  }, [commitAnnotationsDoc]);

  const handleSetCellPendingConfirmNote = useCallback((rowKey, usageId, columnKey, note) => {
    const nextDoc = setCellPendingConfirmNote(
      annotationsRef.current,
      rowKey,
      usageId,
      columnKey,
      note,
    );
    void commitAnnotationsDoc(nextDoc);
  }, [commitAnnotationsDoc]);

  const handleMarkCellManual = useCallback((rowKey, usageId, columnKey) => {
    const nextDoc = markCellSource(annotationsRef.current, rowKey, usageId, columnKey, 'manual');
    annotationsRef.current = nextDoc;
    setAnnotationsDoc(nextDoc);
    void savePrdAnnotations(nextDoc, activeSlugRef.current);
  }, []);

  /** 有全域選區時僅關閉「插入 Block」選單；勿清 activeActionBlockId（會與 setGlobalSelectionWithActionbar 的 microtask 競爭，造成底部操作欄閃爍） */
  useEffect(() => {
    if (globalSelection == null) return;
    closeInsertMenu();
  }, [closeInsertMenu, globalSelection]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.localStorage.setItem(TOC_OPEN_STORAGE_KEY, isTocOpen ? '1' : '0');
  }, [isTocOpen]);

  const toggleToc = useCallback(() => setIsTocOpen((prev) => !prev), []);

  const clearToastTimers = useCallback((id) => {
    const timers = toastTimersRef.current.get(id);
    if (!timers) return;
    if (timers.dismissTimer) clearTimeout(timers.dismissTimer);
    if (timers.removeTimer) clearTimeout(timers.removeTimer);
    if (timers.enterFrame) cancelAnimationFrame(timers.enterFrame);
    toastTimersRef.current.delete(id);
  }, []);

  const dismissToast = useCallback((id) => {
    setToasts((prev) => prev.map((toast) => (
      toast.id === id ? { ...toast, visible: false } : toast
    )));
    const timers = toastTimersRef.current.get(id) || {};
    if (timers.removeTimer) clearTimeout(timers.removeTimer);
    timers.removeTimer = setTimeout(() => {
      setToasts((prev) => prev.filter((toast) => toast.id !== id));
      clearToastTimers(id);
    }, TOAST_EXIT_MS);
    toastTimersRef.current.set(id, timers);
  }, [clearToastTimers]);

  const showToast = useCallback(({
    id,
    message,
    tone = 'success',
    duration = 1800,
  }) => {
    if (!message) return;
    const toastId = id || `prd-toast-${Date.now()}-${++_toastSeq}`;
    clearToastTimers(toastId);
    setToasts((prev) => {
      const nextToast = { id: toastId, message, tone, visible: false };
      const existingIndex = prev.findIndex((toast) => toast.id === toastId);
      if (existingIndex >= 0) {
        const next = [...prev];
        next[existingIndex] = nextToast;
        return next;
      }
      return [...prev, nextToast];
    });
    const timers = {};
    timers.enterFrame = requestAnimationFrame(() => {
      setToasts((prev) => prev.map((toast) => (
        toast.id === toastId ? { ...toast, visible: true } : toast
      )));
    });
    if (duration != null) {
      timers.dismissTimer = setTimeout(() => dismissToast(toastId), duration);
    }
    toastTimersRef.current.set(toastId, timers);
  }, [clearToastTimers, dismissToast]);

  useEffect(() => {
    const activeToastTimers = toastTimersRef.current;
    const onToast = (e) => {
      const nextMessage = e.detail?.message;
      if (!nextMessage) return;
      showToast({
        id: e.detail?.id,
        message: nextMessage,
        tone: e.detail?.tone ?? 'success',
        duration: e.detail?.duration ?? 1800,
      });
    };
    window.addEventListener(PRD_TOAST_EVENT, onToast);
    return () => {
      window.removeEventListener(PRD_TOAST_EVENT, onToast);
      for (const id of activeToastTimers.keys()) {
        clearToastTimers(id);
      }
    };
  }, [clearToastTimers, showToast]);

  const applyLoadedPrdMd = useCallback((mdText, { preserveViewport = false, restoreSnapshot = null } = {}) => {
    if (preserveViewport) {
      pendingViewportRestoreRef.current = captureViewportSnapshot(
        blocksRef.current,
        blockRefs.current,
        contentScrollRef.current,
      );
    } else if (restoreSnapshot) {
      pendingViewportRestoreRef.current = restoreSnapshot;
    } else {
      pendingViewportRestoreRef.current = null;
    }
    const normalizedMd = normalizePrdMdForLoad(mdText);
    docSessionRef.current = createDocSession({
      slug: activeSlugRef.current,
      mdPath: activeMdPathRef.current,
      md: mdText,
    });
    hasPendingLocalChangesRef.current = false;
    setLoadErr('');
    const parsedBlocks = loadPrdBlocks(mdText);
    const reconciled = reconcileLoadedBlockIds(blocksRef.current, parsedBlocks);
    setBlocks(reconciled);
    if (normalizedMd !== mdText) {
      queueMicrotask(() => {
        runPersistAsyncRef.current?.(reconciled);
      });
    }
  }, []);

  const refreshPrdMdFromDisk = useCallback(async ({ showSyncedToast = false } = {}) => {
    const session = docSessionRef.current;
    if (!session) return false;
    const md = await fetchPrdMd(session.mdPath);
    if (docSessionRef.current !== session || md === session.diskMd) return false;
    applyLoadedPrdMd(md, { preserveViewport: true });
    if (showSyncedToast) {
      showToast({
        id: 'prd-live-sync',
        message: '检测到文档已更新，已自动同步到编辑器',
        tone: 'success',
        duration: 1800,
      });
    }
    return true;
  }, [applyLoadedPrdMd, showToast]);

  /** 光标还在编辑框里：框里的字没交出来，这时载入新内容会把它冲掉 */
  const isTypingInDoc = useCallback(() => {
    const el = document.activeElement;
    return Boolean(el && contentScrollRef.current?.contains(el)
      && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'));
  }, []);

  // 實際寫盤（可排隊，避免並發覆蓋）
  const runPersistAsync = useCallback(async (nextBlocks) => {
    const session = docSessionRef.current;
    if (!session) return;
    if (persistRunningRef.current) {
      persistQueueRef.current = [
        ...(persistQueueRef.current || []).filter((job) => job.session !== session),
        { session, blocks: nextBlocks },
      ];
      return;
    }
    persistRunningRef.current = true;
    const api = {
      fetchMd: fetchPrdMd,
      saveMd: savePrdMd,
      deleteImage: deletePrdImage,
      keepConflictCopy: keepPrdConflictCopy,
    };
    let job = { session, blocks: nextBlocks };
    let needsReload = false;
    try {
      while (job) {
        const isCurrent = () => docSessionRef.current === job.session;
        showToast({
          id: 'persist-status',
          message: '保存中…',
          tone: 'warning',
          duration: null,
        });
        try {
          const result = await saveDocSession(job.session, job.blocks, api);
          const next = persistQueueRef.current?.shift() || null;
          const editing = Boolean(persistDebounceRef.current) || next?.session === job.session;
          if (isCurrent()) {
            needsReload = needsReload || result.external;
            if (!editing) hasPendingLocalChangesRef.current = false;
          }
          showToast({
            id: 'persist-status',
            message: result.conflicts
              ? `已保存。有 ${result.conflicts} 处两边都改了，留的是页面上的；另一份存在 pages-backup/冲突/`
              : '已保存',
            tone: result.conflicts ? 'warning' : 'success',
            duration: result.conflicts ? 8000 : 1800,
          });
          job = next;
        } catch {
          // 没存上：改动留着不算已保存，下次编辑会再存
          showToast({
            id: 'persist-status',
            message: '保存失败（请确认 dev server 正在运行），改动还在页面上，先别刷新',
            tone: 'error',
            duration: 6000,
          });
          job = persistQueueRef.current?.shift() || null;
        }
      }
    } finally {
      persistRunningRef.current = false;
    }
    if (needsReload && (hasPendingLocalChangesRef.current || isTypingInDoc())) {
      reloadWhenIdleRef.current = true;
    } else if (needsReload && docSessionRef.current) {
      reloadWhenIdleRef.current = false;
      applyLoadedPrdMd(docSessionRef.current.diskMd, { preserveViewport: true });
      showToast({
        id: 'prd-live-sync',
        message: '文档在别处也改过，已合并到页面上',
        tone: 'success',
        duration: 2400,
      });
    }
  }, [applyLoadedPrdMd, isTypingInDoc, showToast]);
  runPersistAsyncRef.current = runPersistAsync;

  const schedulePersist = useCallback(() => {
    hasPendingLocalChangesRef.current = true;
    if (persistDebounceRef.current) clearTimeout(persistDebounceRef.current);
    persistDebounceRef.current = setTimeout(() => {
      persistDebounceRef.current = null;
      const toSave = blocksRef.current;
      if (toSave) void runPersistAsync(toSave);
    }, PERSIST_DEBOUNCE_MS);
  }, [runPersistAsync]);

  useEffect(() => () => {
    if (persistDebounceRef.current) clearTimeout(persistDebounceRef.current);
  }, []);

  /** 切走之前，把还没存的改动存到原来那篇 */
  const leaveCurrentDoc = useCallback(() => {
    if (persistDebounceRef.current) {
      clearTimeout(persistDebounceRef.current);
      persistDebounceRef.current = null;
      if (blocksRef.current) void runPersistAsync(blocksRef.current);
    }
    docSessionRef.current = null;
    hasPendingLocalChangesRef.current = false;
    reloadWhenIdleRef.current = false;
  }, [runPersistAsync]);

  // 初次載入（先获取 active-doc，再并行加载 md/meta/annotations）
  // ?pdf=1&slug=doc-xxx：后端导出专用，按 slug 加载且不改写 active-doc
  useEffect(() => {
    const params = typeof window !== 'undefined'
      ? new URLSearchParams(window.location.search)
      : null;
    const pdfMode = params?.get('pdf') === '1';
    const forcedSlug = String(params?.get('slug') || '').trim();

    const boot = async () => {
      let slug;
      let mdPath;
      if (pdfMode && forcedSlug) {
        const docs = await fetchDocList();
        const hit = docs.find((d) => d.slug === forcedSlug);
        if (!hit) throw new Error(`文档不存在：${forcedSlug}`);
        slug = forcedSlug;
        mdPath = `/pages/${forcedSlug}/${hit.title}.md`;
      } else {
        ({ slug, mdPath } = await fetchActiveDoc());
      }

      activeSlugRef.current = slug;
      activeMdPathRef.current = mdPath;
      setActiveSlug(slug);
      fetchPrdMd(mdPath)
        .then((md) => applyLoadedPrdMd(md, {
          restoreSnapshot: pdfMode ? null : readPersistedViewportSnapshot(slug),
        }))
        .catch((e) => setLoadErr(e.message));
      fetchPrdMeta(slug)
        .then((meta) => {
          imageMetaRef.current = meta;
          setImageMeta(meta);
          const mm = {
            mermaidViewModes: meta.mermaidViewModes || {},
            mermaidWidths: meta.mermaidWidths || {},
          };
          mermaidMetaRef.current = mm;
          setMermaidMeta(mm);
          const mindmapM = {
            mindmapViewModes: meta.mindmapViewModes || {},
            mindmapWidths: meta.mindmapWidths || {},
          };
          mindmapMetaRef.current = mindmapM;
          setMindmapMeta(mindmapM);
        });
      fetchPrdAnnotations(slug)
        .then((doc) => {
          const normalized = normalizeAnnotationsDoc(doc);
          annotationsRef.current = normalized;
          annotationsReadyRef.current = true;
          setAnnotationsDoc(normalized);
        });
    };

    boot().catch((e) => setLoadErr(e.message || String(e)));
  }, [applyLoadedPrdMd]);

  // 后端 PDF 导出页：挂上打印壳，图片就绪后打 data-prd-pdf-ready=1
  useEffect(() => {
    if (!isPdfExportMode || typeof document === 'undefined') return undefined;
    document.documentElement.classList.add('prd-pdf-export');
    document.documentElement.dataset.prdPdfReady = '0';
    return () => {
      document.documentElement.classList.remove('prd-pdf-export');
      delete document.documentElement.dataset.prdPdfReady;
    };
  }, [isPdfExportMode]);

  useEffect(() => {
    if (!isPdfExportMode || !blocks || typeof document === 'undefined') return undefined;
    let cancelled = false;
    const markReady = async () => {
      const waitImg = (img) => {
        if (img.complete && img.naturalWidth > 0) return Promise.resolve();
        return new Promise((resolve) => {
          const done = () => resolve();
          img.addEventListener('load', done, { once: true });
          img.addEventListener('error', done, { once: true });
        });
      };
      // 等一帧让 BlockCanvas 挂上 img
      await new Promise((r) => window.requestAnimationFrame(() => r()));
      await Promise.all(Array.from(document.images || []).map(waitImg));
      await new Promise((r) => window.setTimeout(r, 280));
      if (!cancelled) document.documentElement.dataset.prdPdfReady = '1';
    };
    void markReady();
    return () => {
      cancelled = true;
    };
  }, [isPdfExportMode, blocks]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.EventSource === 'undefined') return undefined;
    const source = new window.EventSource(PRD_EVENTS_API);
    const handleMdChanged = () => {
      if (hasPendingLocalChangesRef.current || persistRunningRef.current || isTypingInDoc()) {
        reloadWhenIdleRef.current = true;
        showToast({
          id: 'prd-live-sync',
          message: '检测到文档已被外部更新，保存时会和你的改动合并',
          tone: 'warning',
          duration: 2400,
        });
        return;
      }
      void refreshPrdMdFromDisk({ showSyncedToast: true }).catch((e) => {
        showToast({
          id: 'prd-live-sync',
          message: `同步文档失败：${e?.message || e}`,
          tone: 'error',
          duration: 2600,
        });
      });
    };
    const handleSidecarChanged = () => {
      if (hasPendingLocalChangesRef.current || persistRunningRef.current) {
        showToast({
          id: 'prd-sidecar-sync',
          message: '检测到标注或图片已被外部更新，保存后将覆盖本地；可刷新页面后再编辑',
          tone: 'warning',
          duration: 2600,
        });
        return;
      }
      const slug = activeSlugRef.current;
      if (!slug) return;
      void fetchPrdAnnotations(slug)
        .then((doc) => {
          const normalized = normalizeAnnotationsDoc(doc);
          annotationsRef.current = normalized;
          setAnnotationsDoc(normalized);
          setPrdAssetCacheBust((n) => n + 1);
          showToast({
            id: 'prd-sidecar-sync',
            message: '已同步外部更新的标注或 /prd 图片',
            tone: 'success',
            duration: 2000,
          });
        })
        .catch((e) => {
          showToast({
            id: 'prd-sidecar-sync',
            message: `同步标注失败：${e?.message || e}`,
            tone: 'error',
            duration: 2600,
          });
        });
    };
    // 光标离开编辑框：有改动的走保存（会合并再载入），没改动的直接载入
    let idleTimer = null;
    const handleFocusOut = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!reloadWhenIdleRef.current || isTypingInDoc()) return;
        if (hasPendingLocalChangesRef.current || persistRunningRef.current) return;
        reloadWhenIdleRef.current = false;
        handleMdChanged();
      }, PERSIST_DEBOUNCE_MS);
    };
    document.addEventListener('focusout', handleFocusOut);
    source.addEventListener('md-changed', handleMdChanged);
    source.addEventListener('prd-sidecar-changed', handleSidecarChanged);
    return () => {
      clearTimeout(idleTimer);
      document.removeEventListener('focusout', handleFocusOut);
      source.removeEventListener('md-changed', handleMdChanged);
      source.removeEventListener('prd-sidecar-changed', handleSidecarChanged);
      source.close();
    };
  }, [isTypingInDoc, refreshPrdMdFromDisk, showToast]);

  const saveMergedMetaNow = useCallback((opts) => {
    void savePrdMeta(
      {
        ...imageMetaRef.current,
        ...mermaidMetaRef.current,
        ...mindmapMetaRef.current,
      },
      activeSlugRef.current,
      opts,
    );
  }, []);

  const debounceSaveMeta = useCallback(() => {
    if (metaDebounceRef.current) clearTimeout(metaDebounceRef.current);
    metaDebounceRef.current = setTimeout(() => {
      metaDebounceRef.current = null;
      saveMergedMetaNow();
    }, 800);
  }, [saveMergedMetaNow]);

  // 刷新 / 关页前若仍有待写入的 meta debounce，立即落盘（宽度等）；视图模式已即时保存
  useEffect(() => {
    const flushMetaDebounce = () => {
      if (!metaDebounceRef.current) return;
      clearTimeout(metaDebounceRef.current);
      metaDebounceRef.current = null;
      saveMergedMetaNow({ keepalive: true });
    };
    window.addEventListener('pagehide', flushMetaDebounce);
    window.addEventListener('beforeunload', flushMetaDebounce);
    return () => {
      window.removeEventListener('pagehide', flushMetaDebounce);
      window.removeEventListener('beforeunload', flushMetaDebounce);
    };
  }, [saveMergedMetaNow]);

  // 图片宽度变更：更新 state + debounce 写盘
  const handleImageWidthChange = useCallback((src, widthPx) => {
    const next = { ...imageMetaRef.current, [src]: widthPx };
    imageMetaRef.current = next;
    setImageMeta(next);
    debounceSaveMeta();
  }, [debounceSaveMeta]);

  const handleMermaidMetaChange = useCallback((section, key, value) => {
    const nextMm = {
      ...mermaidMetaRef.current,
      [section]: { ...mermaidMetaRef.current[section], [key]: value },
    };
    mermaidMetaRef.current = nextMm;
    setMermaidMeta(nextMm);
    if (section === 'mermaidViewModes') {
      if (metaDebounceRef.current) {
        clearTimeout(metaDebounceRef.current);
        metaDebounceRef.current = null;
      }
      saveMergedMetaNow();
    } else {
      debounceSaveMeta();
    }
  }, [debounceSaveMeta, saveMergedMetaNow]);

  const handleMindmapMetaChange = useCallback((section, key, value) => {
    const nextMm = {
      ...mindmapMetaRef.current,
      [section]: { ...mindmapMetaRef.current[section], [key]: value },
    };
    mindmapMetaRef.current = nextMm;
    setMindmapMeta(nextMm);
    if (section === 'mindmapViewModes') {
      if (metaDebounceRef.current) {
        clearTimeout(metaDebounceRef.current);
        metaDebounceRef.current = null;
      }
      saveMergedMetaNow();
    } else {
      debounceSaveMeta();
    }
  }, [debounceSaveMeta, saveMergedMetaNow]);

  // 更新單個 Block；有序列表時自動重新編號
  const handleUpdate = useCallback((updatedBlock) => {
    setBlocks((prev) => {
      let next = prev.map((b) => (b.id === updatedBlock.id ? updatedBlock : b));
      autoCreatedOrderedSeedIdsRef.current.delete(updatedBlock.id);

      if (isMainDocTextListBlock(updatedBlock)) {
        const idx = next.findIndex((b) => b.id === updatedBlock.id);
        if (idx >= 0) next = maybeRenumberMainDocTextListAt(next, idx);
      }
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    schedulePersist();
  }, [schedulePersist]);

  // 刪除（先彈確認）
  const handleDeleteRequest = useCallback((id) => {
    setDeleteTarget(id);
  }, []);

  const handleDeleteConfirm = useCallback(() => {
    if (!deleteTarget) return;
    const removedId = deleteTarget;
    clearAutoCreatedOrderedSeed(removedId);
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === removedId);
      if (idx < 0) return prev;
      let next = prev.filter((b) => b.id !== removedId);
      const neighborIdx = Math.min(idx, next.length - 1);
      if (neighborIdx >= 0) next = maybeRenumberMainDocTextListAt(next, neighborIdx);
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    setDeleteTarget(null);
    setGlobalSelection((sel) => (sel?.blockId === removedId ? null : sel));
    clearActionbarState();
    clearFocusBlockId();
    closeInsertMenu();
    setTimeout(() => {
      const ae = document.activeElement;
      if (ae instanceof HTMLElement && ae !== document.body) ae.blur();
    }, 0);
    schedulePersist();
  }, [clearActionbarState, clearAutoCreatedOrderedSeed, clearFocusBlockId, closeInsertMenu, deleteTarget, schedulePersist]);

  // 在某 Block 後插入新 Block
  const handleInsertAfter = useCallback((afterId, type) => {
    const newBlocks = type === 'prd-section-template' ? makePrdSectionTemplateBlocks() : [makeDefaultBlock(type)];
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === afterId);
      const next = [...prev.slice(0, idx + 1), ...newBlocks, ...prev.slice(idx + 1)];
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    schedulePersist();
  }, [schedulePersist]);

  const handleDuplicateBlock = useCallback((blockId) => {
    let duplicatedBlockId = null;
    let duplicated = null;
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === blockId);
      if (idx < 0) return prev;
      const dup = cloneBlockWithNewId(prev[idx]);
      duplicatedBlockId = dup.id;
      duplicated = dup;
      let next = [...prev.slice(0, idx + 1), dup, ...prev.slice(idx + 1)];
      next = maybeRenumberMainDocTextListAt(next, idx + 1);
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    if (duplicatedBlockId && duplicated) {
      const sel = globalSelectionForDuplicatedBlock(duplicated);
      if (sel) setGlobalSelectionWithActionbar(sel);
      else {
        setGlobalSelection(null);
        setActiveActionBlockId(duplicatedBlockId);
      }
      setFocusBlockId(duplicatedBlockId);
    }
    schedulePersist();
  }, [schedulePersist, setGlobalSelectionWithActionbar, setGlobalSelection, setFocusBlockId, setActiveActionBlockId]);

  // 在某 Block 前插入新 Block
  const handleInsertBefore = useCallback((beforeId, type) => {
    const newBlocks = type === 'prd-section-template' ? makePrdSectionTemplateBlocks() : [makeDefaultBlock(type)];
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === beforeId);
      const insertAt = Math.max(0, idx);
      const next = [...prev.slice(0, insertAt), ...newBlocks, ...prev.slice(insertAt)];
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    schedulePersist();
  }, [schedulePersist]);

  // 在頁面末尾插入新 Block
  const handleAddAtEnd = useCallback((type) => {
    const newBlocks = type === 'prd-section-template' ? makePrdSectionTemplateBlocks() : [makeDefaultBlock(type)];
    setBlocks((prev) => reconcileTightJoinPrevForParagraphRuns([...prev, ...newBlocks]));
    schedulePersist();
  }, [schedulePersist]);

  // Enter 鍵：文本 block 繼承自身類型；列表前綴則按當前項推導下一項序號。
  const handleEnterBlock = useCallback((afterId, enterPayload, sourceType = 'paragraph') => {
    const currentMarkdown = getEnterCurrentMarkdown(enterPayload);
    const nextMarkdown = getEnterNextMarkdown(enterPayload);
    const shouldUseExplicitNextMarkdown = hasExplicitEnterNextMarkdown(enterPayload) || !!nextMarkdown;
    const shouldInheritType = /^h[1-7]$/.test(sourceType) || sourceType === 'paragraph';
    const newBlock = makeDefaultBlock(shouldInheritType ? sourceType : 'paragraph');
    if (shouldUseExplicitNextMarkdown && newBlock.content?.type === 'text') {
      newBlock.content = { type: 'text', markdown: nextMarkdown };
    }
    if (isEmptyOrderedListMd(nextMarkdown)) {
      autoCreatedOrderedSeedIdsRef.current.add(newBlock.id);
    } else {
      clearAutoCreatedOrderedSeed(newBlock.id);
    }
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === afterId);
      if (idx < 0) return prev;
      let next = [...prev];
      if (currentMarkdown !== undefined && isMainDocTextListBlock(next[idx])) {
        next[idx] = setBlockMd(next[idx], currentMarkdown);
      }
      next.splice(idx + 1, 0, newBlock);
      next = renumberMainDocTextListAt(next, idx + 1);
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    setFocusBlockId(newBlock.id);
    const sel = globalSelectionForDuplicatedBlock(newBlock);
    if (sel) setGlobalSelectionWithActionbar(sel);
    schedulePersist();
  }, [clearAutoCreatedOrderedSeed, schedulePersist, setGlobalSelectionWithActionbar]);

  // 在 afterId block 後插入 image block（段落貼圖時觸發）
  const handlePasteImageAsBlock = useCallback((afterId, imageSrc) => {
    const newBlock = { id: genId(), type: 'paragraph', content: { type: 'image', src: imageSrc } };
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === afterId);
      const next = [...prev.slice(0, idx + 1), newBlock, ...prev.slice(idx + 1)];
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    schedulePersist();
  }, [schedulePersist]);

  // Backspace 空 Block：刪除並重編號（不自動聚焦上一個 block）
  const handleBackspaceEmpty = useCallback((id) => {
    clearAutoCreatedOrderedSeed(id);
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === id);
      if (idx <= 0) return prev;
      let next = prev.filter((b) => b.id !== id);
      const neighborIdx = Math.min(idx, next.length - 1);
      if (neighborIdx >= 0) next = maybeRenumberMainDocTextListAt(next, neighborIdx);
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    setGlobalSelection((sel) => (sel?.blockId === id ? null : sel));
    clearActionbarState();
    clearFocusBlockId();
    setTimeout(() => {
      const ae = document.activeElement;
      if (ae instanceof HTMLElement && ae !== document.body) ae.blur();
    }, 0);
    schedulePersist();
  }, [clearActionbarState, clearAutoCreatedOrderedSeed, clearFocusBlockId, schedulePersist]);

  const handleBackspaceMerge = useCallback((id, currentMd) => {
    let targetId = null;
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === id);
      if (idx <= 0) return prev;
      const prevBlock = prev[idx - 1];
      if (prevBlock.type !== 'paragraph' || prevBlock.content?.type !== 'text') return prev;
      const prevMd = getBlockMd(prevBlock);
      const merged = prevMd ? prevMd + currentMd : currentMd;
      targetId = prevBlock.id;
      const mergedList = prev
        .map((b, i) => {
          if (i !== idx - 1) return b;
          const mergedBlock = setBlockMd(b, merged);
          if (mergedBlock.content?.type !== 'text') return mergedBlock;
          const { tightJoinPrev, ...rest } = mergedBlock.content;
          return tightJoinPrev !== undefined
            ? { ...mergedBlock, content: rest }
            : mergedBlock;
        })
        .filter((b) => b.id !== id);
      return reconcileTightJoinPrevForParagraphRuns(mergedList);
    });
    if (targetId) setFocusBlockId(targetId);
    schedulePersist();
  }, [schedulePersist]);

  const handleResetOrderedStart = useCallback((blockId, newMd, startNum) => {
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === blockId);
      if (idx < 0) return prev;
      const block = prev[idx];
      const updatedBlock = { ...block, content: { ...block.content, markdown: newMd } };
      let next = prev.map((b, i) => i === idx ? updatedBlock : b);
      next = renumberMainDocTextListFrom(next, idx, startNum);
      return reconcileTightJoinPrevForParagraphRuns(next);
    });
    schedulePersist();
  }, [schedulePersist]);

  const renumberAroundIndex = (blocks, idx) => {
    return maybeRenumberMainDocTextListAt(blocks, idx);
  };

  const handleMoveUp = useCallback((id) => {
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === id);
      if (idx <= 0) return prev;
      const next = [...prev];
      [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
      return reconcileTightJoinPrevForParagraphRuns(
        renumberAroundIndex(renumberAroundIndex(next, idx - 1), idx),
      );
    });
    schedulePersist();
  }, [schedulePersist]);

  const handleMoveDown = useCallback((id) => {
    setBlocks((prev) => {
      const idx = prev.findIndex((b) => b.id === id);
      if (idx < 0 || idx >= prev.length - 1) return prev;
      const next = [...prev];
      [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
      return reconcileTightJoinPrevForParagraphRuns(
        renumberAroundIndex(renumberAroundIndex(next, idx), idx + 1),
      );
    });
    schedulePersist();
  }, [schedulePersist]);

  const tocItems = useMemo(() => (
    (blocks || [])
      .filter((block) => /^h[1-7]$/.test(block.type))
      .map((block) => {
        const raw = (block.content?.markdown || block.content?.text || '').trim();
        const plain = stripInlineMarkdownForTocDisplay(raw);
        return {
          id: block.id,
          level: Number(block.type.slice(1)),
          title: plain || raw || '未命名标题',
        };
      })
  ), [blocks]);

  const registerBlockRef = useCallback((blockId, node) => {
    if (node) blockRefs.current[blockId] = node;
    else delete blockRefs.current[blockId];
  }, []);

  const updateActiveTocByScroll = useCallback(() => {
    const container = contentScrollRef.current;
    if (!container || !tocItems.length) return;
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - tocUpdateStampRef.current < 72) return;
    tocUpdateStampRef.current = now;
    measurePrdTask('toc-scroll-sync', () => {
      const activationLine = container.scrollTop + Math.min(Math.max(container.clientHeight * 0.22, 96), 180);
      const pendingTarget = pendingTocTargetRef.current;
      if (pendingTarget) {
        const targetNode = blockRefs.current[pendingTarget.id];
        const isExpired = (
          typeof performance !== 'undefined'
          && performance.now() > pendingTarget.expiresAt
        );
        const nodeTop = targetNode?.offsetTop ?? null;
        const isReached = nodeTop != null
          ? Math.abs(nodeTop - activationLine) <= 18 || nodeTop <= activationLine
          : false;
        if (!targetNode || isExpired || isReached) {
          pendingTocTargetRef.current = null;
        } else {
          setActiveTocId((prev) => (prev === pendingTarget.id ? prev : pendingTarget.id));
          return;
        }
      }
      let nextActiveId = tocItems[0]?.id ?? null;
      for (const item of tocItems) {
        const node = blockRefs.current[item.id];
        if (!node) continue;
        if (node.offsetTop <= activationLine) nextActiveId = item.id;
        else break;
      }
      setActiveTocId((prev) => (prev === nextActiveId ? prev : nextActiveId));
    }, { headingCount: tocItems.length });
  }, [tocItems]);

  useEffect(() => {
    setActiveTocId((prev) => {
      if (!tocItems.length) return null;
      if (prev && tocItems.some((item) => item.id === prev)) return prev;
      return tocItems[0].id;
    });
    updateActiveTocByScroll();
  }, [tocItems, updateActiveTocByScroll]);

  useEffect(() => {
    const container = contentScrollRef.current;
    if (!container) return undefined;
    const onScroll = () => {
      if (tocScrollFrameRef.current != null) return;
      tocScrollFrameRef.current = requestAnimationFrame(() => {
        tocScrollFrameRef.current = null;
        updateActiveTocByScroll();
        scheduleViewportSnapshotPersist();
      });
    };
    container.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
    return () => {
      container.removeEventListener('scroll', onScroll);
      if (tocScrollFrameRef.current != null) {
        cancelAnimationFrame(tocScrollFrameRef.current);
        tocScrollFrameRef.current = null;
      }
    };
  }, [updateActiveTocByScroll, scheduleViewportSnapshotPersist]);

  const handleTocItemClick = useCallback((blockId) => {
    const node = blockRefs.current[blockId];
    if (!node) return;
    pendingTocTargetRef.current = {
      id: blockId,
      expiresAt: (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 1400,
    };
    setActiveTocId(blockId);
    node.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' });
  }, []);

  // 章节号锚点：根据当前 blocks 即时建索引；blocks 变化（含 heading 文本编辑）自动重算。
  const chapterIndex = useMemo(() => buildChapterIndex(blocks || []), [blocks]);

  // 扫描非编辑态预览里的 `**2.1.5**` 候选 strong：能 resolve 到目标的挂上 prd-chapter-link
  // class 启用可点样式；resolve 失败的清掉 class，保持普通加粗（按用户选定的兜底策略）。
  // 注意：blocks 不变但 DOM 会变的场景必须覆盖——例如 paragraph 进入编辑态时 TiptapPreview 卸载、
  // 退出编辑态时重新挂载的 strong 候选节点是「全新 DOM 节点」，没有 class；若只在 blocks 变化时
  // 重扫，这些新节点会永远拿不到 prd-chapter-link，下划线与跳转就丢了。下方 MutationObserver
  // 兜住这种 DOM 重挂载的情况。
  const scanChapterCandidates = useCallback(() => {
    const container = contentScrollRef.current;
    if (!container) return;
    const candidates = container.querySelectorAll('strong[data-prd-chapter-candidate]');
    candidates.forEach((node) => {
      const chapter = node.getAttribute('data-prd-chapter-candidate');
      const ownerBlock = node.closest('[data-prd-block-id]');
      const contextBlockId = ownerBlock?.getAttribute('data-prd-block-id') ?? null;
      const targetBlockId = chapterIndex.resolve(chapter, contextBlockId);
      if (targetBlockId) {
        node.classList.add('prd-chapter-link');
        node.setAttribute('data-prd-chapter-target', targetBlockId);
      } else {
        node.classList.remove('prd-chapter-link');
        node.removeAttribute('data-prd-chapter-target');
      }
    });
  }, [chapterIndex]);

  // 用 useLayoutEffect 是为了在用户看到首屏前就完成可点状态判定，避免视觉抖动。
  useLayoutEffect(() => {
    scanChapterCandidates();
  }, [blocks, scanChapterCandidates]);

  // DOM 重挂载兜底：监听 contentScrollRef 容器内的 childList 变化（编辑态切换会卸载/重挂载
  // TiptapPreview，从而插入全新的 strong[data-prd-chapter-candidate] 节点）。只观察 childList，
  // 不观察 attributes——我们自己加 class 也是属性变化，避免触发死循环。
  useEffect(() => {
    const container = contentScrollRef.current;
    if (!container || typeof MutationObserver === 'undefined') return undefined;
    let scheduled = 0;
    const schedule = () => {
      if (scheduled) return;
      scheduled = requestAnimationFrame(() => {
        scheduled = 0;
        scanChapterCandidates();
      });
    };
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (
            node.matches?.('strong[data-prd-chapter-candidate]')
            || node.querySelector?.('strong[data-prd-chapter-candidate]')
          ) {
            schedule();
            return;
          }
        }
      }
    });
    observer.observe(container, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (scheduled) cancelAnimationFrame(scheduled);
    };
  }, [scanChapterCandidates]);

  const handleContentScrollClick = useCallback((e) => {
    const link = e.target.closest('strong.prd-chapter-link[data-prd-chapter-target]');
    if (!link) return;
    const targetBlockId = link.getAttribute('data-prd-chapter-target');
    const node = targetBlockId ? blockRefs.current[targetBlockId] : null;
    if (!node) return;
    e.preventDefault();
    e.stopPropagation();
    pendingTocTargetRef.current = {
      id: targetBlockId,
      expiresAt: (typeof performance !== 'undefined' ? performance.now() : Date.now()) + 1400,
    };
    setActiveTocId(targetBlockId);
    node.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'nearest' });
    recordPrdInteraction('chapter-anchor-jump', {
      from: link.closest('[data-prd-block-id]')?.getAttribute('data-prd-block-id') ?? null,
      to: targetBlockId,
      chapter: link.getAttribute('data-prd-chapter-candidate') || '',
    });
  }, []);

  const handleExportStandalone = useCallback(async ({ currentTitle = '', archiveName = '' } = {}) => {
    if (!blocks?.length || isExporting) return;
    setIsExporting(true);
    emitPrdToast('正在导出离线包…', {
      id: 'prd-export',
      tone: 'warning',
      duration: null,
    });
    try {
      const exported = await buildStandalonePrdExport({
        title: currentTitle || activeSlugRef.current,
        archiveName,
        blocks,
        activeSlug: activeSlugRef.current,
        mdPath: activeMdPathRef.current,
        imageMeta,
        mermaidMeta,
        mindmapMeta,
        annotationsDoc,
        renderMermaidSvg: renderMermaidSvgForExport,
        renderMindmapSvg: renderMindmapSvgForExport,
      });
      if (typeof window.showSaveFilePicker === 'function') {
        await saveStandalonePrdExportToDirectory(exported);
        emitPrdToast(`导出成功：${exported.fileName}`, {
          id: 'prd-export',
          tone: 'success',
          duration: 2400,
        });
      } else {
        downloadStandalonePrdExport(exported);
        emitPrdToast('当前浏览器不支持保存对话框，已改为直接下载 ZIP 包', {
          id: 'prd-export',
          tone: 'warning',
          duration: 3200,
        });
      }
    } catch (error) {
      if (error?.name === 'AbortError') {
        emitPrdToast('已取消导出', {
          id: 'prd-export',
          tone: 'warning',
          duration: 1800,
        });
      } else {
        emitPrdToast(`导出失败：${error?.message || error}`, {
          id: 'prd-export',
          tone: 'error',
          duration: 3600,
        });
      }
    } finally {
      setIsExporting(false);
    }
  }, [annotationsDoc, blocks, imageMeta, isExporting, mermaidMeta, mindmapMeta]);

  const handleExportNativeMd = useCallback(async ({ currentTitle = '', archiveName = '' } = {}) => {
    if (!blocks?.length || isExportingNativeMd) return;
    setIsExportingNativeMd(true);
    emitPrdToast('正在导出原生 MD…', {
      id: 'prd-export-native-md',
      tone: 'warning',
      duration: null,
    });
    try {
      const exported = await buildNativeMdPrdExport({
        title: currentTitle || activeSlugRef.current,
        archiveName,
        blocks,
        activeSlug: activeSlugRef.current,
        mdPath: activeMdPathRef.current,
      });
      if (typeof window.showSaveFilePicker === 'function') {
        await saveStandalonePrdExportToDirectory(exported);
        emitPrdToast(`导出成功：${exported.fileName}`, {
          id: 'prd-export-native-md',
          tone: 'success',
          duration: 2400,
        });
      } else {
        downloadStandalonePrdExport(exported);
        emitPrdToast('当前浏览器不支持保存对话框，已改为直接下载 ZIP 包', {
          id: 'prd-export-native-md',
          tone: 'warning',
          duration: 3200,
        });
      }
    } catch (error) {
      if (error?.name === 'AbortError') {
        emitPrdToast('已取消导出', {
          id: 'prd-export-native-md',
          tone: 'warning',
          duration: 1800,
        });
      } else {
        emitPrdToast(`导出失败：${error?.message || error}`, {
          id: 'prd-export-native-md',
          tone: 'error',
          duration: 3600,
        });
      }
    } finally {
      setIsExportingNativeMd(false);
    }
  }, [blocks, isExportingNativeMd]);

  const handleExportPdf = useCallback(async () => {
    if (isExportingPdf) return;
    setIsExportingPdf(true);
    emitPrdToast('正在导出 PDF…', {
      id: 'prd-export-pdf',
      tone: 'warning',
      duration: null,
    });
    try {
      const exported = await exportPrdPdf(activeSlugRef.current);
      emitPrdToast(`导出成功：${exported.fileName}`, {
        id: 'prd-export-pdf',
        tone: 'success',
        duration: 2400,
      });
    } catch (error) {
      emitPrdToast(`导出 PDF 失败：${error?.message || error}`, {
        id: 'prd-export-pdf',
        tone: 'error',
        duration: 4200,
      });
    } finally {
      setIsExportingPdf(false);
    }
  }, [isExportingPdf]);

  const handleSyncSourceTree = useCallback(async ({
    currentTitle = '',
    targetDir = '',
    mode = 'files-only',
    commitMessage = '',
    silent = false,
    onProgress,
  } = {}) => {
    if (!blocks?.length || isSyncingSourceTree) {
      return { ok: false, error: '当前 PRD 还未加载完成' };
    }
    if (!targetDir) {
      if (!silent) {
        emitPrdToast('缺少目标目录', {
          id: 'prd-sync-sourcetree',
          tone: 'error',
          duration: 2600,
        });
      }
      return { ok: false, error: '缺少目标目录' };
    }
    setIsSyncingSourceTree(true);
    const progressLabel = mode === 'commit-and-push'
      ? '正在同步并推送到远端…'
      : mode === 'commit'
        ? '正在同步并 commit…'
        : '正在同步到本地工作区…';
    if (!silent) {
      emitPrdToast(progressLabel, {
        id: 'prd-sync-sourcetree',
        tone: 'warning',
        duration: null,
      });
    }
    try {
      onProgress?.({
        status: 'running',
        phase: 'prepare',
        percent: 12,
        message: '正在整理原生 Markdown 内容…',
      });
      const tree = await buildNativeMdFileTree({
        title: currentTitle || activeSlugRef.current,
        blocks,
        activeSlug: activeSlugRef.current,
        mdPath: activeMdPathRef.current,
        mdFileNameOverride: SOURCE_TREE_SYNC_MD_FILE_NAME,
        assetDirName: SOURCE_TREE_SYNC_ASSET_DIR_NAME,
      });
      const entries = [];
      entries.push({
        relPath: tree.mdFileName,
        contentBase64: btoa(unescape(encodeURIComponent(tree.nativeMdText))),
      });
      const totalAssets = tree.assets.length;
      if (!totalAssets) {
        onProgress?.({
          status: 'running',
          phase: 'assets',
          percent: 36,
          message: '无需处理附件，准备写入目标目录…',
        });
      }
      for (const asset of tree.assets) {
        const buf = await asset.blob.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
        }
        entries.push({
          relPath: asset.exportPath,
          contentBase64: btoa(binary),
        });
        onProgress?.({
          status: 'running',
          phase: 'assets',
          percent: Math.min(48, 18 + Math.round((entries.length - 1) / totalAssets * 30)),
          message: `正在处理附件（${entries.length - 1}/${totalAssets}）…`,
        });
      }
      onProgress?.({
        status: 'running',
        phase: 'sync',
        percent: 64,
        message: progressLabel,
      });
      const result = await syncNativeMdToDirectory({
        targetDir, entries, mode, commitMessage,
      });
      const syncRootLabel = result.syncRoot || targetDir;
      const git = result.git || {};
      if (git.error) {
        const message = `已同步到 ${syncRootLabel}，但 ${git.error}`;
        onProgress?.({
          status: 'failed',
          phase: 'done',
          percent: 100,
          message,
        });
        if (!silent) {
          emitPrdToast(
            message,
            { id: 'prd-sync-sourcetree', tone: 'warning', duration: 5000 },
          );
        }
        return { ok: false, error: git.error, message, syncRoot: syncRootLabel, git };
      }
      if (git.skipped === 'no-change') {
        const message = git.message || `已同步到 ${syncRootLabel}，但仓库内无实质变更，未产生 commit`;
        onProgress?.({
          status: 'succeeded',
          phase: 'done',
          percent: 100,
          message,
        });
        if (!silent) {
          emitPrdToast(
            message,
            { id: 'prd-sync-sourcetree', tone: 'success', duration: 3600 },
          );
        }
        return { ok: true, message, syncRoot: syncRootLabel, git };
      }
      if (git.pushed) {
        const mrUrl = git.mergeRequestUrl || git.mergeRequest?.url || '';
        const message = mrUrl
          ? `已同步并开 MR（${git.commitHash || ''} → ${git.branch || ''}）`
          : `已同步并 push 成功（${git.commitHash || ''} → ${git.branch || ''}）`;
        onProgress?.({
          status: 'succeeded',
          phase: 'done',
          percent: 100,
          message,
          mergeRequestUrl: mrUrl || undefined,
        });
        if (!silent) {
          emitPrdToast(
            mrUrl ? `${message}；可在弹窗内复制 MR 链接` : message,
            { id: 'prd-sync-sourcetree', tone: 'success', duration: mrUrl ? 5000 : 3600 },
          );
        }
        return { ok: true, message, syncRoot: syncRootLabel, git, mergeRequestUrl: mrUrl || undefined };
      }
      if (git.committed) {
        const message = `已同步并 commit（${git.commitHash || ''}），请到 SourceTree 中推送`;
        onProgress?.({
          status: 'succeeded',
          phase: 'done',
          percent: 100,
          message,
        });
        if (!silent) {
          emitPrdToast(
            message,
            { id: 'prd-sync-sourcetree', tone: 'success', duration: 3600 },
          );
        }
        return { ok: true, message, syncRoot: syncRootLabel, git };
      }
      const message = `已同步到 ${syncRootLabel}，请到 SourceTree 中提交并推送`;
      onProgress?.({
        status: 'succeeded',
        phase: 'done',
        percent: 100,
        message,
      });
      if (!silent) {
        emitPrdToast(
          message,
          { id: 'prd-sync-sourcetree', tone: 'success', duration: 3600 },
        );
      }
      return { ok: true, message, syncRoot: syncRootLabel, git };
    } catch (error) {
      const message = `同步失败：${error?.message || error}`;
      onProgress?.({
        status: 'failed',
        phase: 'done',
        percent: 100,
        message,
      });
      if (!silent) {
        emitPrdToast(message, {
          id: 'prd-sync-sourcetree',
          tone: 'error',
          duration: 3600,
        });
      }
      return { ok: false, error: error?.message || error, message };
    } finally {
      setIsSyncingSourceTree(false);
    }
  }, [blocks, isSyncingSourceTree]);

  const handleSyncPrototypeHtml = useCallback(async ({
    currentTitle = '',
    targetDir = '',
    mode = 'files-only',
    commitMessage = '',
    silent = false,
    onProgress,
    entries = [],
    sourceLabel = '',
  } = {}) => {
    if (isSyncingSourceTree) {
      return { ok: false, error: '当前同步任务尚未完成' };
    }
    if (!targetDir) {
      if (!silent) {
        emitPrdToast('缺少目标目录', {
          id: 'prd-sync-sourcetree',
          tone: 'error',
          duration: 2600,
        });
      }
      return { ok: false, error: '缺少目标目录' };
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      if (!silent) {
        emitPrdToast('缺少可同步的原型 HTML 文件', {
          id: 'prd-sync-sourcetree',
          tone: 'error',
          duration: 2600,
        });
      }
      return { ok: false, error: '缺少可同步的原型 HTML 文件' };
    }
    setIsSyncingSourceTree(true);
    const progressLabel = mode === 'commit-and-push'
      ? '正在同步原型 HTML 并推送到远端…'
      : mode === 'commit'
        ? '正在同步原型 HTML 并 commit…'
        : '正在同步原型 HTML 到本地工作区…';
    if (!silent) {
      emitPrdToast(progressLabel, {
        id: 'prd-sync-sourcetree',
        tone: 'warning',
        duration: null,
      });
    }
    try {
      onProgress?.({
        status: 'running',
        phase: 'sync',
        percent: 36,
        message: progressLabel,
      });
      const result = await syncNativeMdToDirectory({
        targetDir, entries, mode, commitMessage,
      });
      const syncRootLabel = result.syncRoot || targetDir;
      const git = result.git || {};
      if (git.error) {
        const message = `已同步原型 HTML 到 ${syncRootLabel}，但 ${git.error}`;
        onProgress?.({
          status: 'failed',
          phase: 'done',
          percent: 100,
          message,
        });
        if (!silent) {
          emitPrdToast(
            message,
            { id: 'prd-sync-sourcetree', tone: 'warning', duration: 5000 },
          );
        }
        return { ok: false, error: git.error, message, syncRoot: syncRootLabel, git };
      }
      if (git.skipped === 'no-change') {
        const message = git.message || `已同步原型 HTML 到 ${syncRootLabel}，但仓库内无实质变更，未产生 commit`;
        onProgress?.({
          status: 'succeeded',
          phase: 'done',
          percent: 100,
          message,
        });
        if (!silent) {
          emitPrdToast(
            message,
            { id: 'prd-sync-sourcetree', tone: 'success', duration: 4200 },
          );
        }
        return { ok: true, message, syncRoot: syncRootLabel, git };
      }
      if (git.pushed) {
        const sourceName = sourceLabel || currentTitle || '原型 HTML';
        const mrUrl = git.mergeRequestUrl || git.mergeRequest?.url || '';
        const message = mrUrl
          ? `已同步 ${sourceName} 并开 MR（${git.commitHash || ''} → ${git.branch || ''}）`
          : `已同步 ${sourceName} 并 push 成功（${git.commitHash || ''} → ${git.branch || ''}）`;
        onProgress?.({
          status: 'succeeded',
          phase: 'done',
          percent: 100,
          message,
          mergeRequestUrl: mrUrl || undefined,
        });
        if (!silent) {
          emitPrdToast(
            mrUrl ? `${message}；可在弹窗内复制 MR 链接` : message,
            { id: 'prd-sync-sourcetree', tone: 'success', duration: mrUrl ? 5000 : 3600 },
          );
        }
        return { ok: true, message, syncRoot: syncRootLabel, git, mergeRequestUrl: mrUrl || undefined };
      }
      if (git.committed) {
        const message = `已同步原型 HTML 并 commit（${git.commitHash || ''}），请到 SourceTree 中推送`;
        onProgress?.({
          status: 'succeeded',
          phase: 'done',
          percent: 100,
          message,
        });
        if (!silent) {
          emitPrdToast(
            message,
            { id: 'prd-sync-sourcetree', tone: 'success', duration: 3600 },
          );
        }
        return { ok: true, message, syncRoot: syncRootLabel, git };
      }
      const message = `已同步原型 HTML 到 ${syncRootLabel}，请到 SourceTree 中提交并推送`;
      onProgress?.({
        status: 'succeeded',
        phase: 'done',
        percent: 100,
        message,
      });
      if (!silent) {
        emitPrdToast(
          message,
          { id: 'prd-sync-sourcetree', tone: 'success', duration: 3600 },
        );
      }
      return { ok: true, message, syncRoot: syncRootLabel, git };
    } catch (error) {
      const message = `同步原型 HTML 失败：${error?.message || error}`;
      onProgress?.({
        status: 'failed',
        phase: 'done',
        percent: 100,
        message,
      });
      if (!silent) {
        emitPrdToast(message, {
          id: 'prd-sync-sourcetree',
          tone: 'error',
          duration: 3600,
        });
      }
      return { ok: false, error: error?.message || error, message };
    } finally {
      setIsSyncingSourceTree(false);
    }
  }, [isSyncingSourceTree]);

  const COPY_PATH_SNIPPET_TOAST =
    '已复制文档路径与当前片段。粘贴到 Cursor 等工具后，可按路径打开文件、按正文搜索定位。';
  const COPY_PATH_ONLY_TOAST =
    '已复制文档路径（该处暂无可复制正文片段）。';

  const performCopyPathAndSnippet = useCallback((snippet) => {
    const mdPath = activeMdPathRef.current || '';
    if (!mdPath) {
      emitPrdToast('缺少文档路径', { tone: 'warning' });
      return;
    }
    const text = formatPrdCopyPathAndSnippet(mdPath, PRD_CURSOR_REF_REPO_FOLDER, snippet);
    const finishOk = () => {
      emitPrdToast(
        String(snippet || '').trim() ? COPY_PATH_SNIPPET_TOAST : COPY_PATH_ONLY_TOAST,
        { duration: 4200 },
      );
    };
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).then(finishOk).catch(() => {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
          finishOk();
        } catch {
          emitPrdToast('复制失败，请检查浏览器权限', { tone: 'error' });
        }
      });
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      finishOk();
    } catch {
      emitPrdToast('复制失败，请检查浏览器权限', { tone: 'error' });
    }
  }, []);

  const handleCopyPathSnippet = useCallback(({ blockId, cellPath, contentBodyLineOffset = 0 }) => {
    const list = blocksRef.current;
    if (!list?.length) {
      emitPrdToast('文档未就绪', { tone: 'warning' });
      return;
    }
    const snippet = extractPrdSnippetForCopy(list, blockId, cellPath ?? null, {
      contentBodyLineOffset,
    });
    performCopyPathAndSnippet(snippet);
  }, [performCopyPathAndSnippet]);

  const copyPathSnippetApi = useMemo(
    () => ({ copyPathAndSnippet: performCopyPathAndSnippet }),
    [performCopyPathAndSnippet],
  );

  const blockUiState = useMemo(() => ({
    activeActionBlockId,
    activeInsertMenuOwnerId,
    focusBlockId,
    requestActionbarOpen,
    requestActionbarClose,
    keepActionbarOpen,
    clearActionbarState,
    openInsertMenu,
    closeInsertMenu,
    setFocusBlockId,
    registerBlockRef,
    setHoveredActionBlockId,
    clearHoveredActionBlockId,
    clearFocusBlockId,
    onEditingFinishedBlock: clearAutoCreatedOrderedSeed,
  }), [
    activeActionBlockId,
    activeInsertMenuOwnerId,
    focusBlockId,
    requestActionbarOpen,
    requestActionbarClose,
    keepActionbarOpen,
    clearActionbarState,
    openInsertMenu,
    closeInsertMenu,
    registerBlockRef,
    setHoveredActionBlockId,
    clearHoveredActionBlockId,
    clearFocusBlockId,
    clearAutoCreatedOrderedSeed,
  ]);

  const selectionState = useMemo(() => ({
    globalSelection,
    setGlobalSelection: setGlobalSelectionWithActionbar,
  }), [globalSelection, setGlobalSelectionWithActionbar]);

  const sidecarState = useMemo(() => ({
    imageMeta,
    onImageWidthChange: handleImageWidthChange,
    mermaidMeta,
    onMermaidMetaChange: handleMermaidMetaChange,
    mindmapMeta,
    onMindmapMetaChange: handleMindmapMetaChange,
    prdAssetCacheBust,
  }), [
    imageMeta,
    handleImageWidthChange,
    mermaidMeta,
    handleMermaidMetaChange,
    mindmapMeta,
    handleMindmapMetaChange,
    prdAssetCacheBust,
  ]);

  const annotationState = useMemo(() => ({
    annotationsDoc,
    onAnnotateUsage: ENABLE_IMAGE_ANNOTATION_UI ? handleOpenAnnotationModal : undefined,
    onSetCellChangeIntent: ENABLE_TABLE_CELL_ANNOTATION_UI ? handleSetCellChangeIntent : undefined,
    onSetCellPendingConfirm: ENABLE_TABLE_CELL_ANNOTATION_UI ? handleSetCellPendingConfirm : undefined,
    onSetCellPendingConfirmNote: ENABLE_TABLE_CELL_ANNOTATION_UI ? handleSetCellPendingConfirmNote : undefined,
    onCellEdited: handleMarkCellManual,
    onResetOrderedStartBlock: handleResetOrderedStart,
  }), [
    annotationsDoc,
    handleOpenAnnotationModal,
    handleSetCellChangeIntent,
    handleSetCellPendingConfirm,
    handleSetCellPendingConfirmNote,
    handleMarkCellManual,
    handleResetOrderedStart,
  ]);

  const blockCanvasCallbacks = useMemo(() => ({
    onUpdate: handleUpdate,
    onDelete: handleDeleteRequest,
    onDuplicate: handleDuplicateBlock,
    onInsertBefore: handleInsertBefore,
    onInsertAfter: handleInsertAfter,
    onMoveUp: handleMoveUp,
    onMoveDown: handleMoveDown,
    onEnterBlock: handleEnterBlock,
    onBackspaceEmptyBlock: handleBackspaceEmpty,
    onBackspaceMergeBlock: handleBackspaceMerge,
    onPasteImageAsBlockBlock: handlePasteImageAsBlock,
    onAddAtEnd: handleAddAtEnd,
    onCopyPathSnippet: handleCopyPathSnippet,
  }), [
    handleUpdate,
    handleDeleteRequest,
    handleDuplicateBlock,
    handleInsertBefore,
    handleInsertAfter,
    handleMoveUp,
    handleMoveDown,
    handleEnterBlock,
    handleBackspaceEmpty,
    handleBackspaceMerge,
    handlePasteImageAsBlock,
    handleAddAtEnd,
    handleCopyPathSnippet,
  ]);

  // ── 渲染 ────────────────────────────────────────────────────────────────────

  if (loadErr) {
    return (
      <ActiveSlugProvider value={activeSlug}>
      <div className="prd-page">
        <ToastViewport toasts={toasts} />
        <div className="prd-page__layout">
          <div className="prd-page__content-pane">
            <PrdToolbar
              activeSlug={activeSlug}
              blocks={null}
              exporting={false}
              exportingNativeMd={false}
              syncingSourceTree={false}
              autoBackupOff={!!autoBackupOffBySlug[activeSlug]}
              onAutoBackupOffChange={(off) => {
                setAutoBackupOffBySlug((prev) => {
                  const next = { ...prev };
                  if (off) next[activeSlug] = true;
                  else delete next[activeSlug];
                  return next;
                });
              }}
              onExport={() => {}}
              onExportNativeMd={() => {}}
              onSyncSourceTree={() => false}
              onSyncPrototypeHtml={() => false}
              onSwitch={(slug) => {
                leaveCurrentDoc();
                activeSlugRef.current = slug;
                setActiveSlug(slug);
                setBlocks(null);
                setLoadErr('');
                fetchActiveDoc().then(({ mdPath }) => {
                  activeMdPathRef.current = mdPath;
                  fetchPrdMd(mdPath)
                    .then((md) => {
                      if (activeSlugRef.current !== slug) return;
                      applyLoadedPrdMd(md, { restoreSnapshot: readPersistedViewportSnapshot(slug) });
                    })
                    .catch((e) => setLoadErr(e.message));
                });
              }}
            />
            <div className="prd-page__error">
              暂无文档，请在左上角文档选择器中点击「新建文档」创建你的第一个 PRD。
            </div>
          </div>
        </div>
      </div>
      </ActiveSlugProvider>
    );
  }

  if (!blocks) {
    return (
      <ActiveSlugProvider value={activeSlug}>
      <div className="prd-page">
        <div className="prd-page__loading">加载中…</div>
      </div>
      </ActiveSlugProvider>
    );
  }

  const deleteBlock = blocks.find((b) => b.id === deleteTarget);

  return (
    <ActiveSlugProvider value={activeSlug}>
    <PrdCopyPathSnippetContext.Provider value={copyPathSnippetApi}>
    <div className={`prd-page${isPdfExportMode ? ' prd-page--pdf-export' : ''}`}>
        <ToastViewport toasts={toasts} />

        {/* 刪除確認彈窗 */}
        {deleteTarget && deleteBlock && (
          <DeleteConfirmModal
            block={deleteBlock}
            onConfirm={handleDeleteConfirm}
            onCancel={() => setDeleteTarget(null)}
          />
        )}

        <div className="prd-page__layout">
          <OutlineSidebar
            open={isTocOpen}
            items={tocItems}
            activeId={activeTocId}
            onInteract={clearUiSelection}
            onToggle={toggleToc}
            onItemClick={handleTocItemClick}
          />
          <div className="prd-page__content-pane">
            <PrdToolbar
              activeSlug={activeSlug}
              blocks={blocks}
              exporting={isExporting}
              exportingNativeMd={isExportingNativeMd}
              exportingPdf={isExportingPdf}
              syncingSourceTree={isSyncingSourceTree}
              autoBackupOff={!!autoBackupOffBySlug[activeSlug]}
              onAutoBackupOffChange={(off) => {
                setAutoBackupOffBySlug((prev) => {
                  const next = { ...prev };
                  if (off) next[activeSlug] = true;
                  else delete next[activeSlug];
                  return next;
                });
              }}
              onExport={handleExportStandalone}
              onExportNativeMd={handleExportNativeMd}
              onExportPdf={handleExportPdf}
              onSyncSourceTree={handleSyncSourceTree}
              onSyncPrototypeHtml={handleSyncPrototypeHtml}
              onSwitch={(slug) => {
                leaveCurrentDoc();
                activeSlugRef.current = slug;
                setActiveSlug(slug);
                setBlocks(null);
                setLoadErr('');
                fetchActiveDoc().then(({ mdPath }) => {
                  activeMdPathRef.current = mdPath;
                  fetchPrdMd(mdPath)
                    .then((md) => {
                      if (activeSlugRef.current !== slug) return;
                      applyLoadedPrdMd(md, { restoreSnapshot: readPersistedViewportSnapshot(slug) });
                    })
                    .catch((e) => setLoadErr(e.message));
                });
                fetchPrdMeta(slug).then((meta) => {
                  imageMetaRef.current = meta;
                  setImageMeta(meta);
                  const mm = { mermaidViewModes: meta.mermaidViewModes || {}, mermaidWidths: meta.mermaidWidths || {} };
                  mermaidMetaRef.current = mm;
                  setMermaidMeta(mm);
                  const mindmapM = { mindmapViewModes: meta.mindmapViewModes || {}, mindmapWidths: meta.mindmapWidths || {} };
                  mindmapMetaRef.current = mindmapM;
                  setMindmapMeta(mindmapM);
                });
                fetchPrdAnnotations(slug).then((doc) => {
                  const normalized = normalizeAnnotationsDoc(doc);
                  annotationsRef.current = normalized;
                  annotationsReadyRef.current = true;
                  setAnnotationsDoc(normalized);
                });
              }}
            />
            <div
              ref={contentScrollRef}
              className="prd-page__content-scroll"
              onMouseDownCapture={(e) => {
                // 章节锚点链接：必须在捕获阶段先吞掉；若等到冒泡阶段，子层预览已先切进编辑态。
                if (e.target.closest('strong.prd-chapter-link[data-prd-chapter-target]')) {
                  e.preventDefault();
                  e.stopPropagation();
                  return;
                }
                // 點擊 block 內容區域（有 data-prd-no-block-select）不清除
                if (e.defaultPrevented || e.target.closest('[data-prd-no-block-select]')) return;
                clearUiSelection();
              }}
              onClick={handleContentScrollClick}
            >
              <BlockCanvas
                blocks={blocks}
                blockUiState={blockUiState}
                selectionState={selectionState}
                sidecarState={sidecarState}
                annotationState={annotationState}
                rowBindingsByBlock={rowBindingsByBlock}
                blockPerfKeysById={blockPerfKeysById}
                callbacks={blockCanvasCallbacks}
              />
            </div>
          </div>
        </div>
        {ENABLE_IMAGE_ANNOTATION_UI && annotationModalState?.usage && (
          <Suspense fallback={null}>
            <PrdAnnotationModalLazy
              open
              usage={annotationModalState.usage}
              imageSrc={annotationModalState.usage.sourceImageSrc || ''}
              regions={getUsageRegions(annotationsDoc, annotationModalState.usage.usageId)}
              settings={mergeAnnotationSettingsWithLocalStorage(annotationsDoc.settings)}
              onClose={() => setAnnotationModalState(null)}
              onSave={(regions, imageInfo, usagePatch) => handleSaveUsageAnnotations(
                annotationModalState.usage,
                regions,
                imageInfo,
                usagePatch,
              )}
            />
          </Suspense>
        )}
      </div>
    </PrdCopyPathSnippetContext.Provider>
    </ActiveSlugProvider>
  );
}
