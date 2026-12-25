/** Render alongside the page so the same rules reach standalone and isolated slot roots. */
export const styles = `
.ghr-panel { height:100%; overflow:auto; background:var(--dsw-alias-bg-base); }
.ghr-page { container-type:inline-size; box-sizing:border-box; max-width:920px; margin:auto; padding:clamp(16px,4%,40px); color:var(--dsw-alias-label-primary); font-size:14px; line-height:1.5; overflow-wrap:anywhere; }
.ghr-page * { box-sizing:border-box; }
.ghr-heading h1 { margin:0; font-size:24px; line-height:1.3; }
.ghr-tabs { display:flex; align-items:center; gap:20px; margin:14px 0 20px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.ghr-page .ghr-tabs button { padding:10px 2px; margin-bottom:-1px; border:0; border-bottom:2px solid transparent; background:transparent; border-radius:0; color:var(--dsw-alias-label-secondary); }
.ghr-page .ghr-tabs button[aria-selected=true] { border-color:var(--dsw-alias-brand-primary); color:var(--dsw-alias-brand-primary); font-weight:600; }
.ghr-session-empty { display:grid; justify-items:center; gap:8px; padding:clamp(40px,12%,100px) 16px; text-align:center; }
.ghr-session-empty svg { color:var(--dsw-alias-label-secondary); margin-bottom:6px; }
.ghr-session-empty progress { accent-color:var(--dsw-alias-brand-primary); }
.ghr-sessions { list-style:none; margin:0; padding:0; }
.ghr-sessions li { border-bottom:1px solid var(--dsw-alias-border-l1); content-visibility:auto; contain-intrinsic-size:auto 76px; }
.ghr-page .ghr-sessions button { display:flex; justify-content:space-between; align-items:center; gap:16px; width:100%; padding:14px 12px; text-align:start; border:0; background:transparent; }
.ghr-session-name,.ghr-session-meta { display:grid; gap:4px; min-width:0; }
.ghr-session-name strong { font-weight:550; }
.ghr-session-name strong span { color:var(--dsw-alias-brand-primary); }
.ghr-session-name small,.ghr-session-meta { font-size:12px; color:var(--dsw-alias-label-secondary); }
.ghr-session-meta { text-align:end; flex:none; }
.ghr-session-meta [data-running=true] { color:var(--dsw-alias-state-success-primary); }
.ghr-session-reason { padding:0 12px 10px; }
.ghr-status { display:flex; justify-content:space-between; align-items:center; gap:12px; flex-wrap:wrap; padding:14px 16px; background:var(--dsw-alias-bg-layer-1); border:1px solid var(--dsw-alias-border-l2); border-radius:10px; }
.ghr-status [role=status] { display:flex; align-items:center; gap:6px 12px; flex-wrap:wrap; }
.ghr-status small,.ghr-empty,.ghr-notice,.ghr-hint,.ghr-catalog-status,.ghr-catalog-warning { color:var(--dsw-alias-label-secondary); }
.ghr-status[data-state=running] span { color:var(--dsw-alias-state-success-primary); }
.ghr-status[data-state=error] span,.ghr-invalid,.ghr-warning { color:var(--dsw-alias-state-error-primary); }
.ghr-status[data-state=unconfigured] span,.ghr-pending { color:var(--dsw-alias-state-warn-primary); }
.ghr-notice { margin:10px 0; } .ghr-notice button { margin-inline-start:8px; }
.ghr-body { display:grid; gap:24px; padding-top:24px; }
.ghr-body section { display:grid; gap:12px; min-width:0; padding-bottom:20px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.ghr-page h2 { font-size:16px; margin:0; }
.ghr-field,.ghr-combobox-field,.ghr-row label { display:grid; align-content:start; gap:5px; min-width:0; }
.ghr-field-head,.ghr-actions,.ghr-collection-footer { display:flex; gap:6px 10px; align-items:center; flex-wrap:wrap; }
.ghr-field-head label,.ghr-field-head h2,.ghr-collection-footer p { margin-inline-end:auto; }
.ghr-row label,.ghr-combobox-field { font-size:13px; color:var(--dsw-alias-label-secondary); }
.ghr-badge { font-size:11px; color:var(--dsw-alias-brand-primary); }
.ghr-badge-muted { color:var(--dsw-alias-label-secondary); }
.ghr-page button { max-width:100%; color:inherit; font:inherit; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-layer-1); border-radius:7px; padding:5px 10px; cursor:pointer; }
.ghr-page button:not(:disabled):hover,.ghr-page .ghr-combobox-option-active { background:var(--dsw-alias-bg-layer-2); }
.ghr-page :is(button,input,textarea,select):focus-visible { outline:2px solid var(--dsw-alias-brand-primary); outline-offset:1px; }
.ghr-page :disabled { opacity:.55; cursor:not-allowed; }
.ghr-field-head button { padding:2px 6px; font-size:12px; }
.ghr-page input,.ghr-page textarea,.ghr-page select { min-width:0; width:100%; padding:7px 9px; border:1px solid var(--dsw-alias-border-l2); border-radius:7px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; }
.ghr-page textarea { resize:vertical; }
.ghr-page [aria-invalid=true] { border-color:var(--dsw-alias-state-error-primary); }
.ghr-grid { display:grid; gap:14px 20px; grid-template-columns:repeat(auto-fit,minmax(min(100%,250px),1fr)); }
.ghr-permission-card { padding:14px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-1); }
.ghr-chip { display:inline-flex; align-items:center; gap:4px; padding:3px 8px; border-radius:999px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); font-size:12px; }
.ghr-chip button { padding:0 2px; border:0; background:transparent; color:var(--dsw-alias-label-secondary); line-height:1; }
.ghr-permission-picker { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.ghr-permission-picker select { width:auto; min-width:190px; flex:0 1 260px; }
.ghr-wide,.ghr-catalog-warning { grid-column:1/-1; }
.ghr-rows { display:grid; gap:10px; }
.ghr-row { display:grid; grid-template-columns:minmax(0,1fr) minmax(0,1fr) auto; gap:8px; align-items:end; }
.ghr-model-row { grid-template-columns:auto minmax(0,1fr) minmax(0,1fr) auto; padding:10px; border-radius:8px; border:1px solid var(--dsw-alias-border-l2); }
.ghr-model-row-dragging { opacity:.6; } .ghr-model-row-target { outline:2px solid var(--dsw-alias-brand-primary); }
.ghr-page :is(.ghr-icon-button,.ghr-drag-handle) { width:32px; height:32px; display:grid; place-items:center; padding:0; }
.ghr-page .ghr-drag-handle:not(:disabled) { cursor:grab; }
.ghr-combobox { position:relative; } .ghr-combobox input { padding-inline-end:26px; }
.ghr-combobox-chevron { position:absolute; inset-inline-end:8px; top:50%; transform:translateY(-50%); display:flex; pointer-events:none; }
.ghr-combobox-list { position:absolute; z-index:3; inset-inline:0; top:calc(100% + 3px); max-height:190px; overflow:auto; border-radius:7px; padding:4px; border:1px solid var(--dsw-alias-border-l2); background:var(--dsw-alias-bg-overlay); }
.ghr-page .ghr-combobox-option { display:block; width:100%; border:0; text-align:start; overflow-wrap:anywhere; }
.ghr-empty,.ghr-hint,.ghr-invalid,.ghr-warning,.ghr-catalog-status,.ghr-catalog-warning { font-size:13px; margin:0; }
.ghr-collection-footer { flex-wrap:nowrap; align-items:start; } .ghr-collection-footer button { flex:none; }
.ghr-actions { justify-content:flex-end; } .ghr-pending { margin-inline-end:auto; }
.ghr-saved:not(:empty) { margin-inline-end:auto; color:var(--dsw-alias-state-success-primary); }
.ghr-page .ghr-primary { color:var(--dsw-alias-brand-primary); border-color:currentColor; font-weight:600; }
.ghr-sr-only { position:absolute; width:1px; height:1px; padding:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }
@container (max-width:500px) {
  .ghr-page .ghr-sessions button { display:grid; gap:6px; padding-inline:4px; }
  .ghr-session-meta { display:flex; flex-wrap:wrap; gap:4px 12px; text-align:start; }
  .ghr-row { grid-template-columns:minmax(0,1fr) auto; } .ghr-combobox-field:first-child { grid-column:1/-1; }
  .ghr-model-row { grid-template-columns:auto minmax(0,1fr) auto; align-items:center; }
  .ghr-model-row label { grid-column:2; } .ghr-model-row .ghr-remove { grid-column:3; grid-row:1/3; } .ghr-drag-handle { grid-row:1/3; }
}
`
