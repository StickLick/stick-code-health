function fmtDelta(diff, invertGood = true) {
  if (typeof diff !== 'number' || diff === 0) return '';
  const sign = diff > 0 ? `+${diff}` : `${diff}`;
  const improved = invertGood ? diff < 0 : diff > 0;
  return ` (${sign}${improved ? ' better' : ' worse'})`;
}

function fmtToolStatus(val, tool) {
  if (tool && tool.parseError) return 'parse error';
  if (tool && tool.skipped) return 'skipped';
  if (tool && tool.available === false) return 'skipped';
  if (val === null || val === undefined) return 'skipped';
  return String(val);
}

function cleanCell(text, maxLen = 120) {
  const flat = String(text || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 3)}...` : flat;
}

function fmtToolDetail(tool, normalText) {
  if (tool && tool.parseError) return cleanCell(tool.error || 'parse error');
  if (tool && tool.skipped) return cleanCell(tool.reason || 'skipped');
  if (tool && tool.available === false) return 'not installed';
  return normalText;
}

function mergeProvidersData(report) {
  const providers = Array.isArray(report.providers) ? report.providers : [];
  const sec = { secrets: [], trackedEnv: [], sinks: [], depAudit: null };
  const heur = { godFiles: [], dataFiles: [], godFunctions: [], deepNesting: [], leaks: [] };
  const reuse = { clusters: [], duplicateExports: [] };
  const tools = {};
  for (const p of providers) {
    if (!p || typeof p !== 'object') continue;
    const ps = p.security || {};
    sec.secrets.push(...(ps.secrets || []));
    sec.trackedEnv.push(...(ps.trackedEnv || []));
    sec.sinks.push(...(ps.sinks || []));
    if (!sec.depAudit || (sec.depAudit.skipped && ps.depAudit && !ps.depAudit.skipped)) sec.depAudit = ps.depAudit || sec.depAudit;
    const ph = p.heuristics || {};
    heur.godFiles.push(...(ph.godFiles || []));
    heur.dataFiles.push(...(ph.dataFiles || []));
    heur.godFunctions.push(...(ph.godFunctions || []));
    heur.deepNesting.push(...(ph.deepNesting || []));
    heur.leaks.push(...(ph.leaks || []));
    const pr = p.reuse || {};
    reuse.clusters.push(...(pr.clusters || []));
    reuse.duplicateExports.push(...(pr.duplicateExports || []));
    for (const [k, v] of Object.entries(p.tools || {})) {
      if (!tools[k]) {
        tools[k] = { ...v, samples: [...(v && v.samples ? v.samples : [])] };
      } else if (v) {
        tools[k].parseError = Boolean(tools[k].parseError || v.parseError);
        tools[k].skipped = Boolean(tools[k].skipped && v.skipped);
        tools[k].available = tools[k].available !== false || v.available !== false;
        if (v.samples) tools[k].samples.push(...v.samples);
      }
    }
  }
  return { sec, heur, tools, reuse };
}

function collectTopHotspots(report, limit = 5) {
  const items = [];
  const { sec, heur, tools, reuse } = mergeProvidersData(report);

  for (const s of sec.secrets) items.push(`[secret] \`${s.file}:${s.line}\` - ${s.rule} (${s.masked})`);
  for (const envFile of sec.trackedEnv) items.push(`[secret] \`${envFile}\` - tracked .env file in git`);
  for (const c of (tools.depcruise && tools.depcruise.samples) || []) items.push(`[arch] \`${c.from}\` -> \`${c.to}\` (${c.rule})`);
  for (const sink of sec.sinks) items.push(`[security] \`${sink.file}:${sink.line}\` - ${sink.rule}`);
  for (const leak of heur.leaks) items.push(`[leak] \`${leak.file}\` - ${leak.kind} (${leak.alloc} alloc / ${leak.clean} cleanup)`);
  for (const gf of heur.godFiles) items.push(`[size] \`${gf.file}\` - ${gf.lines} lines`);
  for (const fn of heur.godFunctions) items.push(`[fn] \`${fn.file}:${fn.line}\` - \`${fn.name}\` (${fn.lines} lines, depth ${fn.maxDepth})`);
  for (const cl of reuse.clusters.slice(0, 2)) items.push(`[reuse] semantic cluster \`${cl.root}\` across ${cl.files.length} files`);
  return limit > 0 ? items.slice(0, limit) : items;
}

export function formatCompactMarkdown(report) {
  const m = report.metrics;
  const d = report.delta || {};
  const { sec, tools } = mergeProvidersData(report);
  const lines = [];

  lines.push(`# Code Health - ${report.packageName} (${report.profile})`);
  lines.push(`- **Score:** ${m.score}/100 (**${m.grade}**)${fmtDelta(d.score, false)} | **Files:** ${m.files} | **LOC:** ${m.loc} | **Roots:** ${report.roots.join(', ')}`);
  if (report.empty || m.files === 0) {
    lines.push(`- **Warning:** No supported source files found under roots (${report.roots.join(', ')}). Pass --roots or run inside the code subfolder.`);
  }
  if (tools.oxlint && tools.oxlint.configWarning) {
    lines.push(`- **Config Warning:** ${tools.oxlint.configWarning}`);
  }

  if (report.previousTimestamp && Object.keys(d).length > 0) {
    const bits = [];
    if (d.oxlintErrors) bits.push(`oxlintErr${fmtDelta(d.oxlintErrors)}`);
    if (d.tscErrors) bits.push(`tscErr${fmtDelta(d.tscErrors)}`);
    if (d.cycles) bits.push(`cycles${fmtDelta(d.cycles)}`);
    if (d.criticalSecrets) bits.push(`secrets${fmtDelta(d.criticalSecrets)}`);
    if (d.godFileExcessLoc) bits.push(`godExcessLoc${fmtDelta(d.godFileExcessLoc)}`);
    else if (d.godFiles) bits.push(`godFiles${fmtDelta(d.godFiles)}`);
    if (d.leaks) bits.push(`leaks${fmtDelta(d.leaks)}`);
    if (bits.length > 0) lines.push(`- **Delta:** ${bits.join(' | ')}`);
  } else if (report.previousTimestamp) {
    lines.push('- **Delta:** unchanged from cached baseline');
  }

  lines.push('');
  lines.push('| Check | Status | Details |');
  lines.push('| :--- | :--- | :--- |');
  lines.push(`| TypeScript | ${fmtToolStatus(m.tscErrors, tools.tsc)} | ${fmtToolDetail(tools.tsc, `${m.tscErrors} errors`)} |`);
  lines.push(`| Oxlint | ${fmtToolStatus(m.oxlintErrors, tools.oxlint)} | ${fmtToolDetail(tools.oxlint, `${m.oxlintErrors} err / ${m.oxlintWarns} warn`)} |`);
  lines.push(`| Architecture | ${fmtToolStatus(m.depcruiseErrors, tools.depcruise)} | ${fmtToolDetail(tools.depcruise, `${m.depcruiseErrors} err / ${m.cycles} cycles / ${m.orphans} orphans`)} |`);
  lines.push(`| Dead Code | ${fmtToolStatus(m.unusedFiles, tools.knip)} | ${fmtToolDetail(tools.knip, `${m.unusedFiles} files / ${m.unusedExports} exports / ${m.unusedDeps} deps`)} |`);
  lines.push(`| Duplicates | ${tools.jscpd && (tools.jscpd.available === false || tools.jscpd.parseError || tools.jscpd.skipped) ? fmtToolStatus(null, tools.jscpd) : `${m.dupPercent}%`} | ${fmtToolDetail(tools.jscpd, `${m.dupClones} clones (${m.dupLines} lines)`)} |`);
  lines.push(`| Security | ${m.criticalSecrets + m.trackedEnv + m.securitySinks} | ${m.criticalSecrets} secrets / ${m.trackedEnv} .env / ${m.securitySinks} sinks |`);
  lines.push(`| Prod CVEs | ${sec.depAudit && sec.depAudit.skipped ? 'skipped' : m.auditCritical + m.auditHigh} | ${sec.depAudit && sec.depAudit.skipped ? `skipped (${sec.depAudit.reason})` : `${m.auditCritical} critical / ${m.auditHigh} high`} |`);
  const dataNote = (m.dataFiles || 0) > 0 ? ` (+${m.dataFiles} data)` : '';
  lines.push(`| Complexity | ${m.godFiles + m.godFunctions + m.deepNesting} | ${m.godFiles} god-files${dataNote} / ${m.godFunctions} god-fns / ${m.deepNesting} deep / ${m.leaks} leaks |`);

  const hotspots = collectTopHotspots(report, 5);
  if (hotspots.length > 0) {
    lines.push('', '## Top Hotspots');
    for (const h of hotspots) lines.push(`- ${h}`);
  }
  if (report.regression && report.regression.regressed) {
    lines.push('', `**Regression detected:** ${report.regression.reasons.join('; ')}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatFullMarkdown(report) {
  const sections = [formatCompactMarkdown(report).trimEnd()];
  const { sec, heur, tools, reuse } = mergeProvidersData(report);

  if ((sec.secrets || []).length > 0 || (sec.trackedEnv || []).length > 0 || (sec.sinks || []).length > 0) {
    sections.push('\n## Security Findings');
    for (const s of sec.secrets || []) sections.push(`- [secret] \`${s.file}:${s.line}\` - ${s.rule} (${s.masked})`);
    for (const env of sec.trackedEnv || []) sections.push(`- [env] \`${env}\` - tracked in git`);
    for (const k of sec.sinks || []) sections.push(`- [sink] \`${k.file}:${k.line}\` - ${k.rule}`);
  }
  if (tools.oxlint && tools.oxlint.samples && tools.oxlint.samples.length > 0) {
    sections.push('\n## Oxlint Diagnostics');
    for (const d of tools.oxlint.samples) sections.push(`- [${d.severity}] \`${d.file}:${d.line}\` (${d.code}) - ${d.message}`);
  }
  if (tools.tsc && tools.tsc.samples && tools.tsc.samples.length > 0) {
    sections.push('\n## TypeScript Errors');
    for (const line of tools.tsc.samples) sections.push(`- \`${line}\``);
  }
  if (tools.depcruise && tools.depcruise.samples && tools.depcruise.samples.length > 0) {
    sections.push('\n## Architecture Violations');
    for (const v of tools.depcruise.samples) sections.push(`- [${v.severity}] \`${v.rule}\`: \`${v.from}\` -> \`${v.to}\``);
  }
  if ((heur.godFiles || []).length > 0 || (heur.dataFiles || []).length > 0 || (heur.godFunctions || []).length > 0 || (heur.deepNesting || []).length > 0) {
    sections.push('\n## Complexity & Size');
    for (const g of heur.godFiles || []) sections.push(`- [file] \`${g.file}\` (${g.lines} lines)`);
    for (const d of heur.dataFiles || []) sections.push(`- [data] \`${d.file}\` (${d.lines} lines)`);
    for (const fn of heur.godFunctions || []) sections.push(`- [fn] \`${fn.file}:${fn.line}\` \`${fn.name}\` (${fn.lines} lines, depth ${fn.maxDepth})`);
    for (const dn of heur.deepNesting || []) sections.push(`- [nesting] \`${dn.file}:${dn.line}\` \`${dn.name}\` (depth ${dn.maxDepth})`);
  }
  if ((heur.leaks || []).length > 0) {
    sections.push('\n## Potential Resource Leaks');
    for (const l of heur.leaks) sections.push(`- \`${l.file}\` - ${l.kind} (${l.alloc} alloc / ${l.clean} cleanup)`);
  }
  if ((reuse.clusters || []).length > 0) {
    sections.push('\n## Reuse & Semantic Helper Clusters');
    for (const c of reuse.clusters) sections.push(`- \`${c.root}\`: ${c.files.map((f) => `\`${f}\``).join(', ')}`);
  }
  if ((reuse.duplicateExports || []).length > 0) {
    sections.push('\n## Duplicate Export Names');
    for (const d of reuse.duplicateExports.slice(0, 20)) sections.push(`- \`${d.name}\`: ${d.files.map((f) => `\`${f}\``).join(', ')}`);
  }
  if (tools.jscpd && tools.jscpd.samples && tools.jscpd.samples.length > 0) {
    sections.push('\n## Duplicate Code (JSCPD)');
    for (const s of tools.jscpd.samples.slice(0, 15)) sections.push(`- \`${s.first}\` <-> \`${s.second}\` (${s.lines} lines)`);
  }
  if (tools.knip && ((tools.knip.unusedFileList || []).length > 0 || (tools.knip.unusedExportList || []).length > 0 || (tools.knip.unusedDepList || []).length > 0)) {
    sections.push('\n## Dead Code (Knip)');
    for (const f of (tools.knip.unusedFileList || []).slice(0, 20)) sections.push(`- [unused-file] \`${f}\``);
    for (const e of (tools.knip.unusedExportList || []).slice(0, 30)) sections.push(`- [unused-export] \`${e.file}${e.line ? `:${e.line}` : ''}\` - \`${e.name}\``);
    for (const d of (tools.knip.unusedDepList || []).slice(0, 15)) sections.push(`- [unused-dep] \`${d.name}\` (${d.file || 'package.json'})`);
  }
  return `${sections.join('\n')}\n`;
}

export function formatCacheCheckMarkdown(result) {
  const lines = [
    `# Cache Check - ${result.packageName} (${result.status})`,
    `- **Status:** ${result.status} | **Files:** ${result.totalFiles} | **Diff:** +${result.added.length} / ~${result.modified.length} / -${result.removed.length}`,
  ];
  if (result.cachedScore !== null) lines.push(`- **Cached Score:** ${result.cachedScore}/100 | **Updated:** ${result.cachedAt || 'unknown'} | **HEAD:** ${result.gitHead || 'n/a'}`);
  if (result.lastReportPath) lines.push(`- **Last Report:** \`${result.lastReportPath}\``);
  return `${lines.join('\n')}\n`;
}

export function formatDiffAuditMarkdown(report) {
  const lines = [`# Diff Audit - ${report.packageName} (${report.status})`];
  if (report.status === 'UNCHANGED') {
    lines.push('- No changed files detected since baseline.');
    return `${lines.join('\n')}\n`;
  }
  const r = report.summary;
  lines.push(`- **Changed Files:** ${r.files} | **LOC:** ${r.loc} | **Source:** ${report.source}`);
  lines.push(`- **Oxlint:** ${r.oxlintErrors} err / ${r.oxlintWarns} warn | **Security:** ${r.secrets} secrets / ${r.sinks} sinks | **Complexity:** ${r.godFiles} god-files / ${r.godFunctions} god-fns / ${r.deepNesting} deep / ${r.leaks} leaks`);
  if (r.strict) {
    lines.push(`- **Strict Gate:** TypeScript ${r.tscErrors} err | Architecture ${r.depcruiseErrors} err / ${r.cycles} cycles`);
  }
  if (report.hotspots.length > 0) {
    lines.push('', '## Findings');
    for (const h of report.hotspots.slice(0, 15)) lines.push(`- ${h}`);
  }
  return `${lines.join('\n')}\n`;
}

export function formatCrossAuditMarkdown(report) {
  const j = report.jscpd || {};
  const r = report.reuse || {};
  const lines = [
    `# Cross-Project Audit (${report.dirs.length} dirs)`,
    `- **Files:** ${report.files} | **Duplicates:** ${j.available === false ? 'skipped' : `${j.percent}% (${j.clones} clones, ${j.duplicatedLines} lines)`} | **Exports:** ${r.exportCount || 0}`,
  ];
  if ((r.duplicateExports || []).length > 0) {
    lines.push('', '## Duplicate Export Names');
    for (const d of r.duplicateExports.slice(0, 10)) lines.push(`- \`${d.name}\`: ${d.files.map((f) => `\`${f}\``).join(', ')}`);
  }
  if ((r.clusters || []).length > 0) {
    lines.push('', '## Semantic Helper Clusters');
    for (const c of r.clusters.slice(0, 10)) lines.push(`- \`${c.root}\`: ${c.files.length} files`);
  }
  if ((j.samples || []).length > 0) {
    lines.push('', '## Top Clones');
    for (const s of j.samples.slice(0, 8)) lines.push(`- \`${s.first}\` <-> \`${s.second}\` (${s.lines} lines)`);
  }
  return `${lines.join('\n')}\n`;
}
