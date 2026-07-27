---
name: visibility-report
description: Generate a self-contained HTML diagnostic report of AI search visibility for a JingShanAI project. Reads visibility_checks rows + brandConfig.coreKeywords, calls the visibility:diagnose IPC to run 4-dimension LLM scoring (brand mention coverage / position / context sentiment / citation quality), and renders a visual report. Use when the user asks about AI visibility / 搜索可见性 / 品牌词覆盖 / 豆包可见性诊断 / GEO visibility / 可见性报告 / AI 搜索命中率.
disable-model-invocation: true
---

# Visibility Report

Generate a self-contained HTML diagnostic report of a JingShanAI project's AI search visibility. The report turns the boolean-level rows in `visibility_checks` (mentioned/cited only) into a 4-dimension scored diagnosis by calling the `visibility:diagnose` IPC, then renders it as a visual snapshot the user can open in a browser.

This command is **project-scoped** — it only works inside the JingShanAI repo. It assumes the IPC seam and `visibilityDiagnosisService` already exist (see the "Prerequisites" section). Do not run it against other repos.

## Process

### 1. Scope

Resolve the diagnosis target from the user's argument:

- `/visibility-report <projectId>` → diagnose the project's most recent N (default 10) `visibility_checks` rows, ordered by `checked_at DESC`.
- `/visibility-report check <checkId>` → diagnose a single check row.
- No argument → ask the user for a `projectId` (or have them pick from `SELECT id, name FROM projects ORDER BY id`).

If the project has zero `visibility_checks` rows, stop and tell the user — there is nothing to diagnose. Suggest they publish an article and wait for the visibility check to fire.

### 2. Gather

The data lives in two places. Read both:

**Visibility rows** — use the IPC `dbApi.query` (or read the `visibility_checks` table directly if running inside the Electron context):

```sql
SELECT id, project_id, artifact_id, publish_record_id, target_engine,
       check_feature, query, published_url, mentioned, cited,
       citation_urls_json, answer_text, status, confidence, checked_at
FROM visibility_checks
WHERE project_id = ?
ORDER BY checked_at DESC
LIMIT 10;
```

**Brand keywords** — read `project_brand_configs.core_keywords_json` for the project (or call `kbApi` / `brandConfigApi`). Parse the JSON array. If empty, the report still renders but the per-keyword section will note "品牌词未配置".

**Per-check diagnosis** — for each row with `status='done'` and non-empty `answer_text`, call `window.electron.invoke('visibility:diagnose', { checkId: <id> })`. Collect the returned `VisibilityDiagnosis` objects. Rows with `status='failed'` or empty `answer_text` get a stub diagnosis (the service already short-circuits those with a risk warning — just surface it).

Run diagnosis calls in parallel (`Promise.all`) — they're independent.

### 3. Render HTML

Write a self-contained HTML file to the OS temp directory so nothing lands in the repo. Resolve the temp dir from `$TMPDIR`, falling back to `/tmp`. Write to `<tmpdir>/visibility-report-<timestamp>.html` so each run gets a fresh file. Open it — `open <path>` on macOS, `xdg-open <path>` on Linux, `start <path>` on Windows — and tell the user the absolute path.

The report uses **Tailwind via CDN** for layout and styling, and **Mermaid via CDN** for trend/timeline charts. The 4-dimension radar chart and the hit-rate gauge are hand-drawn SVG (Mermaid has no native radar/gauge). See [HTML-REPORT.md](HTML-REPORT.md) for the full HTML scaffold, the four section structures (overview / per-check detail / dimension scoring / diagnosis suggestions), color and typography conventions, and the SVG patterns for radar + gauge.

**Report sections** (render all four):

1. **Overview dashboard** — KPI cards (total checks / mentioned count / cited count / average overall score), hit-rate gauge (SVG ring), trend mini-chart (Mermaid `xychart-beta` over `checked_at`).
2. **Per-check detail** — one card per check (newest first): badges (mentioned / cited / check_feature / confidence), query text, answer_text excerpt (truncate 500 chars), citation_urls list.
3. **Dimension scoring** — for the most recent check (or each check if few), render the 4-dimension radar chart (SVG) + a per-keyword table (hit badge / position / sentiment color / snippet).
4. **Diagnosis suggestions** — risk cards (amber/red) + suggestion cards (emerald/indigo), each tagged with the dimension it improves (`← positionScore`).

### 4. Tell the user

After opening the file, give one sentence of summary: total checks, hit rate, most recent check time, and the single most important risk or suggestion from the diagnosis. Do not dump the whole report into chat — the HTML is the artifact.

## Prerequisites

This skill depends on project code that must already exist. If `window.electron.invoke('visibility:diagnose', ...)` fails with "no handler registered", the IPC seam is missing. The seam lives in:

- `electron/services/visibility/visibilityDiagnosisService.ts` — the `diagnoseVisibility(checkId)` function
- `electron/ipc/channels.ts` — `'visibility:diagnose'` signature
- `electron/ipc/schemas.ts` — `VisibilityDiagnoseSchema`
- `electron/ipc/handlers.ts` — the handler that calls `diagnoseVisibility`
- `src/lib/electron-api.ts` — `visibilityApi.diagnose`
- `src/types/domain.ts` — `VisibilityDiagnosis` interface

If any of these are missing, stop and tell the user to add the IPC seam first.

## Tone

Plain English (or Chinese, matching the user). The report itself is bilingual-friendly — labels can be Chinese since this is a JingShanAI-targeted tool. No hedging. If a check failed, say so. If brand keywords aren't configured, say so. The HTML is the deliverable; chat output is just the pointer to it.
