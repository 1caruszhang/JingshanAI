# HTML Report Format

The visibility diagnostic report is a single self-contained HTML file written to the OS temp directory. Tailwind and Mermaid both come from CDNs. Mermaid handles trend curves and timelines; hand-drawn SVG handles the radar chart and hit-rate gauge (Mermaid has no native radar/gauge). Mix the two.

## Scaffold

```html
<!doctype html>
<html lang="zh">
  <head>
    <meta charset="utf-8" />
    <title>AI 可见性诊断报告 · {{project name}}</title>
    <script src="https://cdn.tailwindcss.com"></script>
    <script type="module">
      import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
      mermaid.initialize({ startOnLoad: true, theme: "neutral", securityLevel: "loose" });
    </script>
    <style>
      /* small custom layer for things Tailwind doesn't cover cleanly */
      .hit { background: #d1fae5; border-color: #10b981; color: #065f46; }
      .miss { background: #fee2e2; border-color: #dc2626; color: #991b1b; }
      .pending { background: #fef3c7; border-color: #f59e0b; color: #92400e; }
      .pin { box-shadow: 0 1px 0 rgba(15,23,42,0.04), 0 1px 6px rgba(15,23,42,0.06); }
      .module-label { font-size: 10px; letter-spacing: 0.12em; text-transform: uppercase; font-weight: 600; }
      details > summary { list-style: none; cursor: pointer; }
      details > summary::-webkit-details-marker { display: none; }
      details[open] .chev { transform: rotate(90deg); }
      .chev { transition: transform .15s ease; }
    </style>
  </head>
  <body class="bg-stone-50 text-slate-900 font-sans antialiased">
    <main class="max-w-6xl mx-auto px-6 py-12 space-y-14">
      <header>...</header>
      <section id="overview">...</section>
      <section id="checks">...</section>
      <section id="dimensions">...</section>
      <section id="suggestions">...</section>
      <footer>...</footer>
    </main>
  </body>
</html>
```

## Header

Project name, generation timestamp, check coverage range (e.g. "最近 10 次检测，2026-07-01 至 2026-07-27"), and a compact legend: green = mentioned/cited hit, red = miss, amber = pending/failed, indigo = dimension score accent. No introduction paragraph — straight into the dashboard.

## Section 1 · Overview dashboard

Four KPI cards in a grid (`grid grid-cols-2 md:grid-cols-4 gap-4`):

- **总检测次数** — total rows
- **命中数 (mentioned)** — count where `mentioned = true`
- **引用数 (cited)** — count where `cited = true`
- **平均综合分** — mean of `overallScore` across diagnosed checks

Below the KPIs, a **hit-rate gauge** (hand-drawn SVG ring) showing the mentioned rate as a percentage. Use a 120×120 SVG with two arcs: a grey background arc and a coloured foreground arc whose length encodes the rate. Emerald if ≥ 60%, amber if 30-60%, red if < 30%.

Then a **trend mini-chart** (Mermaid `xychart-beta`) plotting a hit/miss binary series over `checked_at`:

```html
<pre class="mermaid">
xychart-beta
  title "检测命中趋势"
  x-axis ["07-01", "07-05", "07-10", "07-15", "07-20", "07-27"]
  y-axis "命中 (1) / 未命中 (0)" 0 --> 1
  line [1, 0, 1, 1, 0, 1]
</pre>
```

If there are ≥ 3 checks, also plot the `overallScore` trend (0-100) as a second chart so the user sees whether scores are improving.

## Section 2 · Per-check detail

One `<article>` per check, newest first. Wrap in a vertical stack (`space-y-4`). Each card:

```html
<article class="rounded-xl border border-slate-200 bg-white p-5 pin">
  <div class="flex items-center justify-between mb-3">
    <div class="flex items-center gap-2">
      <span class="module-label text-slate-500">check #{{id}}</span>
      <span class="text-xs text-slate-400 font-mono">{{checked_at}}</span>
    </div>
    <div class="flex gap-2 text-xs">
      <!-- badges -->
      <span class="px-2 py-0.5 rounded hit">命中</span>
      <span class="px-2 py-0.5 rounded hit">已引用</span>
      <span class="px-2 py-0.5 rounded bg-indigo-100 text-indigo-700 border border-indigo-300">{{check_feature}}</span>
      <span class="px-2 py-0.5 rounded bg-slate-100 text-slate-600">置信度 {{confidence}}</span>
    </div>
  </div>
  <p class="text-xs font-mono text-slate-500 mb-2">query: {{query}}</p>
  <details class="mb-2">
    <summary class="text-xs text-indigo-600 flex items-center gap-1">
      <span class="chev">▸</span> 答案原文 ({{length}} 字)
    </summary>
    <p class="text-sm text-slate-700 mt-2 leading-relaxed max-h-48 overflow-y-auto">{{answer_text}}</p>
  </details>
  <div class="text-xs">
    <p class="module-label text-slate-500 mb-1">引用 URL ({{count}})</p>
    <ul class="space-y-0.5 font-mono text-slate-600">
      <li><a href="{{url}}" class="text-indigo-600 hover:underline">{{url}}</a></li>
    </ul>
  </div>
</article>
```

For `status='failed'` rows, replace the answer section with an amber-tinted callout: "该检测执行失败". For empty `answer_text`, a grey callout: "未产出答案文本". Both link to the risk warning in the diagnosis.

## Section 3 · Dimension scoring

The centrepiece. For the **most recent diagnosed check** (or for each, if ≤ 3 checks), render:

### 3a. Radar chart (hand-drawn SVG)

4 axes: `mentionCoverage` / `positionScore` / `sentimentScore` / `citationScore`, all 0-100. Draw a 240×240 SVG:

- 4 concentric polygons at 25/50/75/100 (grid, light grey)
- 4 axis lines from centre to each vertex
- The data polygon (indigo fill at 0.3 opacity, indigo stroke)
- Axis labels at each vertex (`text-xs uppercase tracking-wider`)

```html
<svg viewBox="-130 -130 260 260" class="w-60 h-60 mx-auto">
  <!-- grid polygons -->
  <polygon points="0,-25 25,0 0,25 -25,0" fill="none" stroke="#e2e8f0" stroke-width="1"/>
  <polygon points="0,-50 50,0 0,50 -50,0" fill="none" stroke="#e2e8f0" stroke-width="1"/>
  <polygon points="0,-75 75,0 0,75 -75,0" fill="none" stroke="#e2e8f0" stroke-width="1"/>
  <polygon points="0,-100 100,0 0,100 -100,0" fill="none" stroke="#e2e8f0" stroke-width="1"/>
  <!-- axes -->
  <line x1="0" y1="0" x2="0" y2="-100" stroke="#cbd5e1" stroke-width="1"/>
  <line x1="0" y1="0" x2="100" y2="0" stroke="#cbd5e1" stroke-width="1"/>
  <line x1="0" y1="0" x2="0" y2="100" stroke="#cbd5e1" stroke-width="1"/>
  <line x1="0" y1="0" x2="-100" y2="0" stroke="#cbd5e1" stroke-width="1"/>
  <!-- data polygon: scale each score to 0-100 -->
  <polygon points="0,-{{mention}} {{position}},0 0,{{sentiment}} -{{citation}},0"
           fill="rgba(99,102,241,0.3)" stroke="#6366f1" stroke-width="2"/>
  <!-- labels -->
  <text x="0" y="-115" text-anchor="middle" class="module-label" fill="#475569">命中覆盖</text>
  <text x="115" y="4" text-anchor="middle" class="module-label" fill="#475569">前置位置</text>
  <text x="0" y="120" text-anchor="middle" class="module-label" fill="#475569">情感</text>
  <text x="-115" y="4" text-anchor="middle" class="module-label" fill="#475569">引用质量</text>
</svg>
```

Below the radar, the `overallScore` as a large number with a coloured badge (emerald ≥ 70, amber 40-70, red < 40).

### 3b. Per-keyword table

```html
<table class="w-full text-sm">
  <thead>
    <tr class="text-xs uppercase tracking-wider text-slate-500 border-b border-slate-200">
      <th class="text-left py-2 font-medium">品牌词</th>
      <th class="text-left py-2 font-medium">命中</th>
      <th class="text-left py-2 font-medium">位置</th>
      <th class="text-left py-2 font-medium">情感</th>
      <th class="text-left py-2 font-medium">上下文片段</th>
    </tr>
  </thead>
  <tbody class="divide-y divide-slate-100">
    <!-- one row per keyword -->
  </tbody>
</table>
```

Column rendering:
- **品牌词** — `font-mono`
- **命中** — `hit` badge (green "✓") or `miss` badge (red "✗")
- **位置** — `first_100` → "前 100 字" (emerald), `first_300` → "前 300 字" (indigo), `full` → "全文" (slate), `none` → "未命中" (red)
- **情感** — `positive` (emerald), `neutral` (slate), `negative` (red)
- **上下文片段** — `text-xs text-slate-500 italic`, truncate with ellipsis if > 80 chars

If `coreKeywords` is empty, render a single full-width amber callout: "该项目未配置品牌词 (core_keywords_json 为空)，无法做品牌词维度评分。建议在 kbIngest → 品牌 Tab 配置。"

## Section 4 · Diagnosis suggestions

Two-column grid (`grid grid-cols-1 md:grid-cols-2 gap-4`). Left column = risks, right column = suggestions.

**Risk cards** (from `riskWarnings`):
```html
<div class="rounded-lg border border-amber-200 bg-amber-50 p-4 pin">
  <p class="module-label text-amber-700 mb-1">⚠ 风险</p>
  <p class="text-sm text-slate-700">{{warning text}}</p>
</div>
```

**Suggestion cards** (from `suggestions`):
```html
<div class="rounded-lg border border-emerald-200 bg-emerald-50 p-4 pin">
  <p class="module-label text-emerald-700 mb-1">✓ 建议</p>
  <p class="text-sm text-slate-700">{{suggestion text}}</p>
  <p class="text-xs text-slate-500 mt-1">← 提升 {{dimension}}</p>
</div>
```

If the LLM didn't return suggestions/risks (e.g. empty `answer_text` short-circuit), render a single info card explaining why no diagnosis was possible for that check.

## Footer

Detection engine note ("基于豆包 AI 搜索检测，check_feature = ai_search / reasoning_search"), LLM model note ("维度评分由 chat('visibility_check') 路由产出"), and a disclaimer ("诊断结果基于单平台快照，仅供参考。建议结合多平台检测与长期趋势综合判断。"). Generation timestamp and the ZCode signature.

## Style guidance

- **Lean editorial, not corporate-dashboard.** Generous whitespace. `font-serif` for the main heading works well with stone/slate.
- **Colour sparingly:** stone/slate base, indigo accent (the dimension colour), emerald for hits/positive, red for misses/negative, amber for warnings/pending.
- **Module labels** use `text-xs uppercase tracking-wider` — they should read as schematic, not as UI.
- **Numeric emphasis** (scores, counts) can use `font-mono` to feel data-like.
- Keep each check card self-contained — don't rely on user scrolling back to the legend.
- The only scripts are the Tailwind CDN and the Mermaid ESM import. No interactivity beyond Mermaid's rendering and the `<details>` expand/collapse.

## Tone

Plain English or Chinese. Concise. The labels in the report can be Chinese (this skill is JingShanAI-targeted). The diagrams carry the weight — if a section needs a paragraph to be understood, redraw it.
