# ICEOS Interface Design System

> Source of truth for UI craft, tokens, layout proportions, and reusable component measurements across ICEOS (B2B Supply Chain / Inventory / Logistics Operate workspace). Paired with [DESIGN.md](../DESIGN.md) and [PRODUCT.md](../PRODUCT.md).

## Direction & Feel

- **Mode**: Operate (high-frequency B2B operations workbench).
- **World**: `japanese-high-density-web` (高密度格子) adapted with a **left sidebar rail** and **1px hairline module mosaic**.
- **Human & Scene**: Equally serves internal ops/leads on 1366–1920px desktop monitors (scanning 7 overseas warehouses, in-transit shipments, pending SKU bindings) and factory/warehouse partners on mobile phones in the warehouse (verifying dispatch revisions, uploading packing marks, confirming outbound).
- **Feel**: Dense, crisp, ledger-honest, zero marketing fluff. Every pixel earns its keep; source and timestamp always accompany numbers; unknown values never impersonate `0`.
- **Anti-reference**: Old ICE v4 shell (heavy dark-navy sidebar, blue-purple accent, loose 46px table rows, rounded padded cards).

## Depth, Grid & Surface Architecture

- **Depth strategy**: **Borders-only** (`1px` crisp hairlines, `0` decorative drop shadows on modules/cards). Only floating overlays (popovers, dialogs, dropdowns) carry a quiet lift (`0 4px 12px rgba(24, 28, 32, 0.08)` in light; `0 0 0 1px rgba(255, 255, 255, 0.14)` in dark).
- **Spacing base unit**: `4px` (multiples only: `4 / 8 / 12 / 16`).
- **Radius scale**: `0px` module frames & grids · `2px` badges/tags/segmented pills · `4px` buttons/inputs/nav items/mobile CTAs · `6px` popovers/dialogs.
- **Single-hue slate surfaces**:
  - Light: `--canvas-ground #F1F3F5` (page + sidebar) → `--sheet-surface #FFFFFF` (module body/rows) → `--header-tint #F7F8FA` (module headers/table headers) → `--inset-control #FAFBFD` (inputs).
  - Dark: `--canvas-ground #101317` → `--sheet-surface #171B21` → `--header-tint #1E232B`; borders `rgba(255,255,255,0.12)` frame / `0.07` cell.
- **Strict color separation & contrast floor**:
  - `--tab-crimson #B9241E` (focal module header tabs & primary actions ONLY) — text on solid crimson MUST be pure `#FFFFFF` (`opacity: 1`, `600`, 6.3:1). **Never gray text on red.**
  - `--tab-ink #232830` (supporting/reference module header tabs so only 1–2 focal modules per screen wear crimson).
  - `--action-cobalt #1D56C4` (clickable `ice_code` / SKU / shipment links & focus ring ONLY).
  - `--signal-danger #991B1B` on `#FEF2F2` with `#F2B8B5` border (7.7:1 AAA; dark `#FFD4D2` on `#4A1818`). **Never gray text inside danger containers.**
  - `--signal-pending #8A5000` on `#FFF7DF` with `#E8C778` border (pending review rows, unit conflicts, stale snapshots).
  - `--signal-inbound #17613E` on `#EAF7F0` (positive stock deltas & confirmed states; normal rows remain silent neutral).

## Hierarchy Decisions

- **Type scale** (fixed px, no fluid `clamp`, all numbers `tabular-nums`, comfortable-dense desktop register):
  - KPI Hero `26px / 700` · Page H1 `18px / 600` · Dialog/Panel `14.5px / 600` · Table Body `14px / 400–500` · Nav/Controls `13.5px / 500` · Code/SKU `12.5px / 500 Mono` · Module Tab & Table Header `12px / 600` · Meta/Timestamp `12px / 400 tertiary`.
- **Four-level ink**: `--ink-primary #181C20` · `--ink-secondary #47505A` · `--ink-tertiary #6E7884` · `--ink-disabled #9AA3AE`.
- **Focal pattern**: On Overview, left `244px` column holds complete **Pending (5 categories) + Authorized Overseas Warehouses (7 warehouses)**; top spans 3 stage KPIs (`国内 / 在途 / 海外`); center holds the risk table; right `300px` holds market distribution + domestic delta feed.

## Key Component Patterns

- **Sidebar (expanded)** — `216px w` · `bg: --canvas-ground` · `border-right: 1px solid --rule-frame` · `pad: 12px 10px` · Group gap `14px` · Nav item `38px h · 0 10px pad · 4px radius · 13.5px/500`. Active item: `bg: #FFF · border: 1px solid --rule-frame · 6×6px crimson square dot · 600 weight` (no one-sided accent bar).
- **Sidebar (collapsed)** — `56px w` · `38×36px` icon button · `5px` amber dot for pending counts · auto-collapses at `901–1365px`.
- **Top Context Bar** — `46px h` (desktop) / `44px h` (mobile) · `bg: #FFF` · `border-bottom: 1px solid --rule-frame` · holds H1 (`18px`), 3-source freshness timestamps, search input, filters, primary CTA.
- **Module Frame** — `0px radius` · `1px solid --rule-frame` · `bg: #FFF` · Header strip `32px h` (`bg: --header-tint`, `border-bottom: 1px solid --rule-frame`) with flush-left solid tab (`--tab-crimson` for focal/action modules, `--tab-ink` for reference modules; `12px/600 #FFF`, `0 12px pad`).
- **Data Table** — Header `34px h · 12px/600 --ink-secondary` on `--header-tint` (`0 12px pad`); Standard row `38px h` (`42px h` with `28×28px` thumbnail); `0 12px` cell pad; right-aligned `tabular-nums` for quantities/days/values; pending row fills full row with `--signal-pending-bg` without shifting columns.
- **Unknown Value (`未提供 / 待核 / 缺进货价`)** — `12.5px --ink-tertiary` + `border-bottom: 1px dashed --ink-tertiary`, never `0`.
- **Button (desktop)** — `34px h` (`28px` in compact toolbars) · `0 12px pad` · `4px radius` · `13.5px/500`. Primary: `--tab-crimson` + `#FFF`. Secondary: `#FFF` + `1px solid --rule-frame`.
- **Input (desktop)** — `34px h` (`28px` in compact toolbars) · `bg: --inset-control` · `1px solid --rule-frame` · `4px radius`; Focus: `--action-cobalt` border + `0 0 0 2px rgba(29,86,196,0.16)`.
- **Prominent View / Filter Segmented Switcher** — Recessed track (`#E4E8EE` light / `#1C2129` dark, `3px pad`, `3px gap`, `1px solid --rule-frame`, `6px radius`); items `32px h · 0 14px pad · 13px/600 · 4px radius`; inactive uses `--ink-primary` (never faint gray) with white+border hover; active uses `--tab-crimson` + `#FFF` (or high-contrast white card) with pill count badge so clickability is unmistakable.
- **Detail / Sub-Page Tabs (`detail-tabs`)** — `36px h · 0 16px pad · 13px/600`, `1px` vertical dividers between inactive tabs, hover tint; active tab uses folder-tab geometry (`bg: --sheet-surface`, `border-top: 2px solid --tab-crimson`, bold `--ink-primary`, seamless bottom join to panel body).
- **Mobile Action Bar (`≤ 900px`)** — sticky bottom bar, `8px` pad, `44px h` buttons (`13px/600`, `4px radius`), wide tables collapse to compact single-document cards.
- **Empty / Loading / Error States** — Loading: `#E9EDF2` skeleton bars (no centered spinner). Error: `#FEF2F2` bar + `1px solid #F2B8B5` + `#991B1B` text + inline Retry button (never `0` or stale cache). Empty: states active filter + inline reset action.
- **Filter Toolbar & Pagination** — Single-line `34px` bar (`bg: --header-tint`, `1px solid --rule-frame`) combining segmented view switch, search input, custom dropdowns, date trigger, quick toggles, amber pending button, and crimson primary CTA. Pagination bar: `34px h`, flush with table bottom border, `24×24px` page number chips.
- **Custom Select / Dropdown (NO native `<select>`)** — Built on `@base-ui/react` / `src/components/ui/select.tsx` & `dropdown-menu.tsx`. Popover `6px radius`, `1px solid --rule-frame`, `0 6px 18px rgba(24,28,32,0.10)`, `4px` pad, items `28px h` (`4px radius`), active `--action-cobalt-tint` + `Check` icon. Trigger chevron rotates `180deg` (`180ms cubic-bezier(0.23, 1, 0.32, 1)`).
- **Date Picker (NO native `<input type="date">`)** — Left preset rail (`92px w`: 今天 / 近 7 天 / 近 30 天 / 本月 / 上月) + single-month calendar (`react-day-picker`) with `24×24px` Lucide `ChevronLeft/Right` icon buttons (never sharp Unicode triangles), inline year/month trigger, `10px` directional slide + fade on month switch (`160ms`), bottom `清空 / 今天` bar.
- **Modal vs Right Drawer vs Inline Row Expand** — Modal (`560px`, `6px radius`, sticky top result banner, `38px` header, `44px` footer) strictly for focused write flows (SKU binding, shipment grouping, procurement picker). Right Drawer (`460px`) for read/detail inspection (product/shipment detail) keeping table context visible. Inline Row Expand (`--row-selected` parent + `--header-tint` inset sub-table) for logistics market breakdown and operation record evidence.
- **Snapshot Diff (`两次对比`)** — Pinned baseline vs target batch header on one baseline; fixed right-aligned columns (`--signal-danger` negative, `--signal-inbound` positive, `--ink-disabled` for `0`).
- **Toast / Dropzone / Dispatch v2 Revision** — Bottom-right compact Toasts (`4px radius`, `1px` semantic border; danger toast uses `#FEF2F2` + `#991B1B`, never gray). Dropzone: `1px dashed --rule-strong` + compact file rows. Dispatch v2 revision callout: `--signal-pending-bg` strip showing `del` old value → bold amber new value + inline confirm button.
- **Icons & Motion** — Strictly `lucide-react` `1.5px` round-cap stroke (`14×14px` default); zero Unicode triangles (`▾ ◂ ▸`) or emoji icons. Easing: `cubic-bezier(0.23, 1, 0.32, 1)` (`140–180ms`), `scale(0.97)` tactile press, `translateY(-4px) scale(0.97) → 1` popover entrance, `prefers-reduced-motion` honored.

## Visual Direction Notes & Reference

- Approved visual specimens:
  - [.impeccable/mocks/design-proposal-v1.html](../.impeccable/mocks/design-proposal-v1.html) (light/dark palette with contrast ratios, type scale, density rulers, expanded/collapsed sidebar, full table states, full-width 1440px Overview with sidebar + left Pending/Warehouses column, and 390px warehouse mobile dispatch screen).
  - [.impeccable/mocks/ui-components-v1.html](../.impeccable/mocks/ui-components-v1.html) (filter toolbar, interactive custom dropdown, preset + animated single calendar, pagination, SKU binding modal, product detail drawer, inline row expand, snapshot diff, toasts, file dropzone, dispatch v2 revision callout).
- All future UI migrations (`globals.css`, `workspace-shell`, `data-surface`, overview, inventory, in-transit, procurement, domestic-dispatch) must adhere to the tokens, heights, contrast rules, and component specs recorded above.
